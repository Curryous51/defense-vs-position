/**
 * Hit-rate builder: pairs tonight's prop lines with each player's game log.
 *
 * Sources:
 *  - PropLine (key required): consensus over/under lines for points, rebounds,
 *    assists and threes on tonight's slate. One bulk call covers every game.
 *  - ESPN public API: team rosters, per-player game logs, injury report.
 *  - nbadepthcharts.com and ESPN's club depth charts: the lineups teams have
 *    actually been running, in PG/SG/SF/PF/C order.
 *  - ESPN box scores: who actually started each team's last two games.
 *  - Sleeper player list: PG/SG/SF/PF/C eligibility (ESPN only exposes G/F/C).
 *
 * A player's position follows the verified starting five first, then his recent
 * lineup slot, with ESPN's coarse G/F/C role deciding between the
 * multi-position slots a chart lists for him; stale season-long listings are
 * only the last resort.
 *
 * L5 and L10 are over-rates against today's line; H2H is the same against the
 * opponent this player faces tonight. Pushes are dropped from the denominator.
 */
import {
  priceDecimal,
  type AltLineRow,
  type GameLine,
  type HitRateBoard,
  type HitRateContext,
  type HitRateRow,
  type PropSide,
} from "../lib/hit-rate";
import type { BuiltSnapshot, Position, StatKey } from "./nbaBuilder";
import { fetchVerifiedLineups, type LineupPosition } from "./lineups";

const ESPN = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba";
const ESPN_WEB =
  "https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba";
// The web host also answers the injury report; the api host blocks it.
const ESPN_SITE_WEB =
  "https://site.web.api.espn.com/apis/site/v2/sports/basketball/nba";
const ESPN_CORE =
  "https://sports.core.api.espn.com/v2/sports/basketball/leagues/nba";
const PROPS = "https://api.prop-line.com/v1/sports/basketball_nba/odds";
const DEPTH_URL = "https://www.nbadepthcharts.com/";

const POSITIONS: Position[] = ["PG", "SG", "SF", "PF", "C"];
const MARKET_STAT: Record<string, StatKey> = {
  player_points: "pts",
  player_rebounds: "reb",
  player_assists: "ast",
  player_threes: "tpm",
  player_points_rebounds_assists: "pra",
};
const PROP_MARKETS =
  "player_points,player_rebounds,player_assists,player_threes,player_points_rebounds_assists";

/** Identifies a game whatever order the books list its teams in. */
function gamePair(a: string, b: string): string {
  return [a, b].sort((left, right) => left.localeCompare(right)).join("|");
}

async function getJson<T>(url: string, attempts = 3): Promise<T> {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          accept: "application/json",
          "user-agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        },
      });
      if (!res.ok) throw new Error(`${res.status} ${url.split("?")[0]}`);
      return (await res.json()) as T;
    } catch (err) {
      if (i === attempts - 1) throw err;
      await new Promise((r) => setTimeout(r, 500 * (i + 1)));
    }
  }
  throw new Error(`unreachable: ${url}`);
}

async function getText(url: string, attempts = 3): Promise<string> {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          accept: "text/html",
          "user-agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        },
      });
      if (!res.ok) throw new Error(`${res.status} ${url}`);
      return await res.text();
    } catch (err) {
      if (i === attempts - 1) throw err;
      await new Promise((r) => setTimeout(r, 500 * (i + 1)));
    }
  }
  throw new Error(`unreachable: ${url}`);
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return out;
}

const normalizeName = (name: string) =>
  name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\b(jr|sr|ii|iii|iv)\b/g, "")
    .replace(/[^a-z]/g, "");

/**
 * ESPN and PropLine shorten a few team names differently: ESPN calls the
 * Clippers "LA Clippers", PropLine calls them "Los Angeles Clippers".
 */
const TEAM_NAME_ALIASES: Record<string, string> = {
  losangelesclippers: "laclippers",
};

/** Team lookup key: the normalized name with known aliases folded together. */
const teamKey = (name: string): string => {
  const key = normalizeName(name);
  return TEAM_NAME_ALIASES[key] ?? key;
};

/** First word and the rest of a name, normalized: "Cam Johnson" -> cam / johnson. */
function nameParts(name: string): { first: string; rest: string } | null {
  const tokens = name.trim().split(/\s+/);
  if (tokens.length < 2) return null;
  const first = normalizeName(tokens[0]);
  const rest = normalizeName(tokens.slice(1).join(" "));
  return first && rest ? { first, rest } : null;
}

/** "Alex" and "Alexandre" are one first name; "Al" and "Alexander" are not. */
function sameFirstName(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 3 && long.startsWith(short);
}

const num = (value: unknown): number => {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value !== "string") return 0;
  const cleaned = value.trim();
  if (!cleaned || cleaned === "-" || cleaned === "--") return 0;
  if (cleaned.includes("-")) return num(cleaned.split("-")[0]);
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : 0;
};

const EASTERN = "America/New_York";
const EASTERN_DAY = new Intl.DateTimeFormat("en-CA", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  timeZone: EASTERN,
});

function easternDay(iso: string): string {
  return EASTERN_DAY.format(new Date(iso));
}

interface PropOutcome {
  name?: string;
  description?: string;
  price?: number;
  point?: number | null;
  player_team?: string | null;
}

interface PropMarket {
  key?: string;
  outcomes?: PropOutcome[];
}

interface PropBook {
  key?: string;
  markets?: PropMarket[];
}

interface PropEvent {
  id?: string;
  home_team?: string;
  away_team?: string;
  commence_time?: string;
  bookmakers?: PropBook[];
}

// Use the most widely quoted home line. Never average two posted lines.
export function homeSpread(event: PropEvent): number | undefined {
  const votes = new Map<number, number>();
  for (const book of event.bookmakers ?? []) {
    const outcomes = book.markets?.find(m => m.key === "spreads")?.outcomes;
    const home = outcomes?.find(o => o.name && teamKey(o.name) === teamKey(event.home_team ?? ""));
    const away = outcomes?.find(o => o.name && teamKey(o.name) === teamKey(event.away_team ?? ""));
    const point = home?.point ?? (away?.point != null ? -away.point : undefined);
    if (typeof point === "number" && Number.isFinite(point)) {
      votes.set(point, (votes.get(point) ?? 0) + 1);
    }
  }
  return [...votes.keys()].sort((a, b) =>
    votes.get(b)! - votes.get(a)! || Math.abs(a) - Math.abs(b) || a - b
  )[0];
}

interface PropLine {
  name: string;
  teamName: string | null;
  stat: StatKey;
  line: number;
  overPrice: number;
  underPrice: number;
  books: number;
  gameId: string;
  tipoff: string;
  homeId: string;
  awayId: string;
}

interface PropAltLine {
  name: string;
  teamName: string | null;
  stat: StatKey;
  line: number;
  side: PropSide;
  /** Best available American price on this side at this rung. */
  price: number;
  books: number;
  gameId: string;
  tipoff: string;
  homeId: string;
  awayId: string;
}

/** Keeps the board small: the rungs closest to the main line on each side. */
const ALT_MAX_PER_SIDE = 4;

interface RosterPlayer {
  id: string;
  name: string;
  teamId: string;
  coarse: string;
}

export interface GameLog {
  date: string;
  season: number;
  opponentId: string;
  /** Absent on logs cached before the profile page needed box scores. */
  opponentAbbr?: string;
  home?: boolean;
  minutes: number;
  pts: number;
  reb: number;
  ast: number;
  tpm: number;
  fgm?: number;
  fga?: number;
  tpa?: number;
  ftm?: number;
  fta?: number;
  score?: string | null;
}

/** How many seasons the head-to-head sample reaches back, including this one. */
const H2H_SEASONS = 3;

interface DepthEntry {
  positions: Position[];
  depth: number;
  /**
   * The chart's position row for this player. One row per position, so the
   * first column of a row is that team's starter at that position.
   */
  slot?: Position;
}

/** Position rows run center first, then out to the point guard. */
const DEPTH_SLOTS: Position[] = ["C", "PF", "SF", "SG", "PG"];

/**
 * The depth page renders every team as a `team-card`: five position rows, each
 * with four columns (Starters, 2nd string, 3rd string, Other).
 */
function parseDepthCharts(html: string): Map<string, Map<string, DepthEntry>> {
  const byTeam = new Map<string, Map<string, DepthEntry>>();
  const chunks = html.split('<div class="team-card"');
  const group =
    /<td class="dc-pos">([^<]*)<\/td><td class="dc-pgroup-name[^"]*">([\s\S]*?)<\/td><td class="dc-pgroup-mpg">([^<]*)<\/td><td class="dc-pgroup-gp">([^<]*)<\/td>/g;

  for (const chunk of chunks.slice(1)) {
    const teamName = chunk
      .match(/<span class="th-name">([\s\S]*?)<\/span>/)?.[1]
      ?.replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!teamName) continue;
    const players = new Map<string, DepthEntry>();
    let slotIndex = 0;
    for (const line of chunk.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
      const cells = [...line[1].matchAll(group)];
      // Header rows carry no player cells and do not advance the slots.
      if (!cells.length) continue;
      const slot = DEPTH_SLOTS[slotIndex];
      slotIndex += 1;
      cells.forEach((match, column) => {
        const name = match[2].replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
        const positions = match[1]
          .split("/")
          .map((p) => p.trim().toUpperCase())
          .filter((p): p is Position => POSITIONS.includes(p as Position));
        if (!name || name === "--") return;
        const key = normalizeName(name);
        const existing = players.get(key);
        if (!existing || column < existing.depth) {
          players.set(key, { positions, depth: column, slot });
        }
      });
    }
    byTeam.set(normalizeName(teamName), players);
  }
  return byTeam;
}

/**
 * ESPN's club depth chart for one team: a ranked list of athletes under each
 * PG/SG/SF/PF/C slot, which tracks the lineups that team has been using.
 */
async function fetchDepthChart(
  teamId: string,
  seasonYear: number,
): Promise<Map<string, Array<{ position: Position; rank: number }>>> {
  const json = await getJson<{
    items?: Array<{
      positions?: Record<
        string,
        {
          position?: { abbreviation?: string };
          athletes?: Array<{ athlete?: { $ref?: string }; rank?: number }>;
        }
      >;
    }>;
  }>(`${ESPN_CORE}/seasons/${seasonYear}/teams/${teamId}/depthcharts`, 2);

  const byAthlete = new Map<string, Array<{ position: Position; rank: number }>>();
  for (const slot of Object.values(json.items?.[0]?.positions ?? {})) {
    const label = (slot.position?.abbreviation ?? "").toUpperCase();
    if (!(POSITIONS as string[]).includes(label)) continue;
    for (const entry of slot.athletes ?? []) {
      const id = entry.athlete?.$ref?.match(/\/athletes\/(\d+)/)?.[1];
      if (!id) continue;
      const list = byAthlete.get(id) ?? [];
      list.push({ position: label as Position, rank: entry.rank ?? 99 });
      byAthlete.set(id, list);
    }
  }
  return byAthlete;
}

/**
 * Whether a specific slot fits ESPN's coarse role for the player. Rosters use
 * G/F/C, sometimes with a second role ("F-C"), so any listed role may match.
 */
function fitsRole(position: Position, coarse: string): boolean {
  return coarse
    .toUpperCase()
    .split("-")
    .some((role) =>
      role === "G"
        ? position === "PG" || position === "SG"
        : role === "F"
          ? position === "SF" || position === "PF"
          : role === "C"
            ? position === "C"
            : false,
    );
}

/** First candidate that fits the player's coarse role, else the first one. */
function pickSlot(slots: Position[], coarse: string): Position | undefined {
  return slots.find((slot) => fitsRole(slot, coarse)) ?? slots[0];
}

interface EspnRoster {
  athletes?: Array<{
    id?: string;
    displayName?: string;
    position?: { abbreviation?: string };
    items?: Array<{
      id?: string;
      displayName?: string;
      position?: { abbreviation?: string };
    }>;
  }>;
}

interface EspnGamelog {
  names?: string[];
  events?: Record<
    string,
    {
      gameDate?: string;
      opponent?: { id?: string; abbreviation?: string };
      /** "vs" at home, "@" on the road. */
      atVs?: string;
      score?: string;
      gameResult?: string;
    }
  >;
  seasonTypes?: Array<{
    displayName?: string;
    categories?: Array<{
      events?: Array<{ eventId?: string; stats?: string[] }>;
    }>;
  }>;
}

interface EspnInjuries {
  injuries?: Array<{
    team?: { id?: string };
    injuries?: Array<{
      id?: string;
      status?: string;
      athlete?: {
        id?: string;
        headshot?: { href?: string };
        links?: Array<{ href?: string }>;
      };
    }>;
  }>;
}

function parseGamelog(json: EspnGamelog, season: number): GameLog[] {
  const names = json.names ?? [];
  const index = (key: string) => names.indexOf(key);
  const iPts = index("points");
  const iReb = index("totalRebounds");
  const iAst = index("assists");
  const iTpm = index("threePointFieldGoalsMade-threePointFieldGoalsAttempted");
  const iFg = index("fieldGoalsMade-fieldGoalsAttempted");
  const iFt = index("freeThrowsMade-freeThrowsAttempted");
  const iMin = index("minutes");
  /** ESPN packs makes and attempts as "4-5". */
  const split = (value: string | undefined): [number, number] => {
    const [made, attempted] = String(value ?? "0-0").split("-");
    return [num(made), num(attempted)];
  };

  const seen = new Set<string>();
  const logs: GameLog[] = [];
  for (const type of json.seasonTypes ?? []) {
    if (!type.displayName?.includes("Regular Season")) continue;
    for (const category of type.categories ?? []) {
      for (const entry of category.events ?? []) {
        const id = entry.eventId;
        if (!id || seen.has(id) || !entry.stats) continue;
        seen.add(id);
        const meta = json.events?.[id];
        if (!meta?.gameDate || !meta.opponent?.id) continue;
        const minutes = iMin >= 0 ? num(entry.stats[iMin]) : 0;
        if (minutes <= 0) continue;
        const threes = split(iTpm >= 0 ? entry.stats[iTpm] : undefined);
        const field = split(iFg >= 0 ? entry.stats[iFg] : undefined);
        const free = split(iFt >= 0 ? entry.stats[iFt] : undefined);
        logs.push({
          date: meta.gameDate,
          season,
          opponentId: String(meta.opponent.id),
          opponentAbbr: meta.opponent.abbreviation,
          home: meta.atVs !== "@",
          minutes,
          pts: iPts >= 0 ? num(entry.stats[iPts]) : 0,
          reb: iReb >= 0 ? num(entry.stats[iReb]) : 0,
          ast: iAst >= 0 ? num(entry.stats[iAst]) : 0,
          tpm: threes[0],
          fgm: field[0],
          fga: field[1],
          tpa: threes[1],
          ftm: free[0],
          fta: free[1],
          score: meta.score && (meta.gameResult === "W" || meta.gameResult === "L")
            ? `${meta.gameResult} ${meta.score}`
            : meta.score ?? null,
        });
      }
    }
  }
  return logs;
}

function summarize(outcomes: Array<boolean | null>): { hits: number; n: number } {
  let hits = 0;
  let n = 0;
  for (const outcome of outcomes) {
    if (outcome === null) continue;
    n += 1;
    if (outcome) hits += 1;
  }
  return { hits, n };
}

/**
 * Collapses every book into one line per player/stat: the point the most books
 * quote, with the best available price on each side at that number.
 */
function consensusLines(
  events: PropEvent[],
  teamIdByName: Map<string, string>,
  espnName: (rawName: string, teamName: string | null, teamIds: string[]) => string,
): { lines: PropLine[]; alts: PropAltLine[]; altPoints: number; singleBookAltPoints: number } {
  interface Bucket {
    over: number[];
    under: number[];
    books: Set<string>;
  }
  const grouped = new Map<
    string,
    {
      name: string;
      teamName: string | null;
      stat: StatKey;
      event: PropEvent;
      homeId: string;
      awayId: string;
      points: Map<number, Bucket>;
    }
  >();

  for (const event of events) {
    const homeId = teamIdByName.get(teamKey(event.home_team ?? ""));
    const awayId = teamIdByName.get(teamKey(event.away_team ?? ""));
    if (!homeId || !awayId || !event.id || !event.commence_time) continue;

    for (const book of event.bookmakers ?? []) {
      const bookKey = book.key ?? "book";
      for (const market of book.markets ?? []) {
        const stat = MARKET_STAT[market.key ?? ""];
        if (!stat) continue;

        // One book, one market row per player: gather its point and prices.
        const perPlayer = new Map<string, { name: string; team: string | null; over: number[]; under: number[] }>();
        for (const outcome of market.outcomes ?? []) {
          const rawName = outcome.description?.trim();
          const point = outcome.point;
          const price = outcome.price;
          if (!rawName || typeof point !== "number" || typeof price !== "number") continue;
          const team = outcome.player_team ?? null;
          // Books spell the same player differently ("Cam" vs "Cameron");
          // fold each spelling onto the ESPN roster name before grouping.
          const name = espnName(rawName, team, [homeId, awayId]);
          const entry =
            perPlayer.get(`${normalizeName(name)}|${point}`) ?? {
              name,
              team,
              over: [],
              under: [],
            };
          if (outcome.name === "Over") entry.over.push(price);
          if (outcome.name === "Under") entry.under.push(price);
          perPlayer.set(`${normalizeName(name)}|${point}`, entry);
        }

        for (const [key, entry] of perPlayer) {
          // Milestone outcomes (not named Over/Under) leave no prices behind.
          if (!entry.over.length && !entry.under.length) continue;
          const point = Number(key.split("|")[1]);
          const groupKey = `${normalizeName(entry.name)}|${stat}`;
          const row = grouped.get(groupKey) ?? {
            name: entry.name,
            teamName: entry.team,
            stat,
            event,
            homeId,
            awayId,
            points: new Map<number, Bucket>(),
          };
          const bucket = row.points.get(point) ?? { over: [], under: [], books: new Set<string>() };
          bucket.over.push(...entry.over);
          bucket.under.push(...entry.under);
          bucket.books.add(bookKey);
          row.points.set(point, bucket);
          grouped.set(groupKey, row);
        }
      }
    }
  }

  const lines: PropLine[] = [];
  const altCandidates: PropAltLine[] = [];
  let altPoints = 0;
  let singleBookAltPoints = 0;
  for (const row of grouped.values()) {
    const quoted = [...row.points.entries()].filter(
      ([, bucket]) => bucket.over.length || bucket.under.length,
    );
    const chosen = quoted.sort(
      (a, b) =>
        b[1].books.size - a[1].books.size ||
        b[1].over.length - a[1].over.length ||
        b[0] - a[0],
    )[0];
    if (!chosen) continue;
    const [line, bucket] = chosen;
    const meta = {
      name: row.name,
      teamName: row.teamName,
      stat: row.stat,
      gameId: row.event.id ?? "",
      tipoff: row.event.commence_time ?? "",
      homeId: row.homeId,
      awayId: row.awayId,
    };
    lines.push({
      ...meta,
      line,
      overPrice: bucket.over.length ? Math.max(...bucket.over) : 0,
      underPrice: bucket.under.length ? Math.max(...bucket.under) : 0,
      books: bucket.books.size,
    });

    for (const [point, other] of quoted) {
      if (point === line) continue;
      altPoints += 1;
      if (other.books.size === 1) singleBookAltPoints += 1;
      const overPrice = other.over.length ? Math.max(...other.over) : 0;
      const underPrice = other.under.length ? Math.max(...other.under) : 0;
      const overDec = priceDecimal(overPrice);
      const underDec = priceDecimal(underPrice);
      if (overDec !== null) {
        altCandidates.push({
          ...meta,
          line: point,
          side: "over",
          price: overPrice,
          books: other.books.size,
        });
      }
      if (underDec !== null) {
        altCandidates.push({
          ...meta,
          line: point,
          side: "under",
          price: underPrice,
          books: other.books.size,
        });
      }
    }
  }

  // Keep only the rungs closest to the main line on each side, so a deep
  // ladder cannot flood the board.
  const bySide = new Map<string, PropAltLine[]>();
  for (const alt of altCandidates) {
    const key = `${normalizeName(alt.name)}|${alt.stat}|${alt.side}`;
    const list = bySide.get(key) ?? [];
    list.push(alt);
    bySide.set(key, list);
  }
  const alts: PropAltLine[] = [];
  for (const list of bySide.values()) {
    list.sort(
      (a, b) =>
        (priceDecimal(b.price) ?? 0) - (priceDecimal(a.price) ?? 0) ||
        b.books - a.books ||
        a.line - b.line,
    );
    alts.push(...list.slice(0, ALT_MAX_PER_SIDE));
  }
  return { lines, alts, altPoints, singleBookAltPoints };
}

/**
 * The profile page's game log: every game of this season plus every game
 * against the opponent, packed as tuples.
 *
 * Shared by the snapshot builder (the backend-free build ships the log inside
 * the board) and by the per-player query the live app uses, so the Convex board
 * document stays small.
 */
export function packPlayerGames(
  logs: GameLog[],
  options: { opponentId: string; currentSeason?: number; before?: number },
): GameLine[] {
  const tipoff = options.before ?? Number.POSITIVE_INFINITY;
  const played = logs
    .filter((entry) => new Date(entry.date).getTime() < tipoff)
    .sort((a, b) => b.date.localeCompare(a.date));
  // The Season window on the profile draws the whole season, so the log is not
  // trimmed to the last dozen games: every game this season is kept.
  const recent = played.filter((entry) => entry.season === options.currentSeason);
  const vsOpponent = played
    .filter((entry) => entry.opponentId === options.opponentId)
    .slice(0, 8);

  // A game can be both recent and one of the head-to-head meetings, so the two
  // lists have to be merged on the game, not concatenated.
  const seen = new Set<string>();
  const merged: GameLog[] = [];
  for (const entry of [...recent, ...vsOpponent].sort((a, b) =>
    b.date.localeCompare(a.date),
  )) {
    const key = `${entry.date}|${entry.opponentId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }

  return merged.map((entry): GameLine => [
      entry.date,
      entry.opponentId,
      entry.opponentAbbr ?? "—",
      entry.home === false ? 0 : 1,
      entry.minutes,
      entry.pts,
      entry.reb,
      entry.ast,
      entry.tpm,
      entry.fgm ?? 0,
      entry.fga ?? 0,
      entry.tpa ?? 0,
      entry.ftm ?? 0,
      entry.fta ?? 0,
      entry.score ?? "",
    ]);
}

/** Every player on the slate, packed for the backend-free build. */
function packHistory(
  rows: HitRateRow[],
  logsByPlayer: Map<string, GameLog[]>,
  currentSeason: number,
): Record<string, GameLine[]> {
  const history: Record<string, GameLine[]> = {};
  for (const row of rows) {
    if (history[row.playerId]) continue;
    history[row.playerId] = packPlayerGames(logsByPlayer.get(row.playerId) ?? [], {
      opponentId: row.opponentId,
      currentSeason,
      before: new Date(row.tipoff).getTime(),
    });
  }
  return history;
}

/** One game's value for a prop stat. PRA is points + rebounds + assists. */
function logStat(entry: GameLog, stat: StatKey): number {
  if (stat === "pra") return entry.pts + entry.reb + entry.ast;
  return entry[stat];
}

/**
 * PRA rank for a snapshot built before PRA was a stat: add each defense's
 * points, rebounds and assists allowed to this position and rank the sums the
 * same way (1 allows the fewest, 30 the most). Null when the row is missing.
 */
function praRank(
  snapshot: BuiltSnapshot,
  opponentId: string,
  position: Position,
): number | null {
  const allowedOf = (teamId: string): number | null => {
    const row = snapshot.teams.find((team) => team.id === teamId)?.season?.[
      position
    ] as Record<string, number> | undefined;
    if (!row) return null;
    if (typeof row.pra === "number") return row.pra;
    if (
      typeof row.pts !== "number" ||
      typeof row.reb !== "number" ||
      typeof row.ast !== "number"
    ) {
      return null;
    }
    return row.pts + row.reb + row.ast;
  };
  const mine = allowedOf(opponentId);
  if (mine === null) return null;
  const others = snapshot.teams
    .filter((team) => team.id !== opponentId)
    .map((team) => allowedOf(team.id))
    .filter((value): value is number => value !== null);
  if (!others.length) return null;
  return others.filter((value) => value > mine).length + 1;
}

/** Whole-league DvP ranks and averages, so any opponent on a profile is graded. */
function packContext(snapshot: BuiltSnapshot): HitRateContext {
  const ranks: HitRateContext["ranks"] = {};
  const allowed: HitRateContext["allowed"] = {};
  for (const team of snapshot.teams) {
    ranks[team.id] = {} as HitRateContext["ranks"][string];
    allowed[team.id] = {} as HitRateContext["allowed"][string];
    for (const position of POSITIONS) {
      const season = team.season[position];
      if (!season) continue;
      ranks[team.id][position] = { ...season.ranks };
      allowed[team.id][position] = {
        pts: season.pts,
        reb: season.reb,
        ast: season.ast,
        tpm: season.tpm,
        pra:
          typeof season.pra === "number"
            ? season.pra
            : season.pts + season.reb + season.ast,
      };
      if (typeof ranks[team.id][position].pra !== "number") {
        const rank = praRank(snapshot, team.id, position);
        if (rank !== null) ranks[team.id][position].pra = rank;
      }
    }
  }
  return { ranks, allowed };
}

export interface BuildHitRateOptions {
  snapshot: BuiltSnapshot;
  apiKey: string;
  now?: number;
  onProgress?: (message: string) => void;
  /** Cached logs, so a line refresh does not re-pull every player's history. */
  loadLogs?: (
    playerId: string,
  ) => Promise<{ updatedAt: number; logs: GameLog[] } | null>;
  saveLogs?: (playerId: string, logs: GameLog[]) => Promise<void>;
  /** How long a cached history stays fresh (default 20 hours). */
  logTtlMs?: number;
}

export async function buildHitRateBoard(
  options: BuildHitRateOptions,
): Promise<HitRateBoard> {
  const { snapshot, apiKey } = options;
  const now = options.now ?? Date.now();
  const log = options.onProgress ?? (() => {});

  const upcoming = snapshot.matchups
    .filter((game) => new Date(game.date).getTime() > now)
    .sort((a, b) => a.date.localeCompare(b.date));
  const slateKey = upcoming[0] ? easternDay(upcoming[0].date) : null;
  const games = slateKey
    ? upcoming.filter((game) => easternDay(game.date) === slateKey)
    : [];
  if (!games.length) {
    return {
      meta: {
        generatedAt: new Date().toISOString(),
        season: snapshot.meta.season,
        slateDate: null,
        games: 0,
        props: 0,
        source: "PropLine · ESPN",
        throughDate: snapshot.meta.throughDate,
      },
      rows: [],
      alt: [],
    };
  }

  const teamById = new Map(snapshot.teams.map((team) => [team.id, team]));
  const teamIdByName = new Map(
    snapshot.teams.map((team) => [teamKey(team.name), team.id]),
  );
  const slateTeamIds = new Set(games.flatMap((game) => [game.home, game.away]));
  // Tonight's pairings and day, so a later meeting between two of these teams
  // (for example a Christmas Day game) cannot leak onto this slate.
  const slateKeys = new Set(
    games.map((game) => `${gamePair(game.home, game.away)}|${easternDay(game.date)}`),
  );
  const seasonEnd = snapshot.meta.season.split("-")[1] ?? "27";
  const currentSeason = 2000 + Number(seasonEnd.slice(-2));

  log(`Slate: ${games.length} games, ${slateTeamIds.size} teams`);

  // No `bookmakers` filter: the feed then answers with every book it carries.
  // The big US books skip most bench players, and a bench player that only an
  // offshore book prices is exactly the line a deep-board reader wants, so the
  // merge has to see every book from the first pull.
  const propsUrl = `${PROPS}?markets=${PROP_MARKETS}&apiKey=${apiKey}`;

  const eventTeams = (event: PropEvent) => ({
    home: teamIdByName.get(teamKey(event.home_team ?? "")),
    away: teamIdByName.get(teamKey(event.away_team ?? "")),
  });
  // A game leaves the board at tip-off, so a refresh never resurrects one.
  const onSlate = (event: PropEvent): boolean => {
    const { home, away } = eventTeams(event);
    if (!home || !away) return false;
    if (!event.commence_time) return false;
    if (new Date(event.commence_time).getTime() <= now) return false;
    return slateKeys.has(
      `${gamePair(home, away)}|${easternDay(event.commence_time)}`,
    );
  };

  /** Books with actual markets, per game. */
  const booksFor = (list: PropEvent[]) => {
    const map = new Map<string, Set<string>>();
    for (const event of list) {
      const { home, away } = eventTeams(event);
      if (!home || !away) continue;
      const key = gamePair(home, away);
      const books = map.get(key) ?? new Set<string>();
      for (const book of event.bookmakers ?? []) {
        if (book.key && book.markets?.some(m => m.key && MARKET_STAT[m.key])) books.add(book.key);
      }
      map.set(key, books);
    }
    return map;
  };
  /** How many of the slate's games have at least one book quoting them. */
  const gamesQuoted = (map: Map<string, Set<string>>) =>
    games.filter((game) => map.get(gamePair(game.home, game.away))?.size).length;

  const spreads: Record<string, number> = {};
  let slateEvents: PropEvent[] = [];
  let coverage = new Map<string, Set<string>>();
  let quotedGames = 0;

  // The feed only lists a game once one of its books has posted props, and the
  // books do that through the day — an early pull can see two games of a seven
  // game slate. Each pass asks again, so a gap that closes within a few minutes
  // does not cost the board a game.
  const PROPS_PASSES = 3;
  const PASS_WAIT_MS = 60_000;

  for (let pass = 1; pass <= PROPS_PASSES; pass++) {
    log(`Fetching prop lines (PropLine, pass ${pass}/${PROPS_PASSES})`);
    const propEvents = await getJson<PropEvent[] | { data?: PropEvent[] }>(propsUrl);
    const events = Array.isArray(propEvents) ? propEvents : propEvents.data ?? [];
    const passEvents = events.filter(onSlate);
    const passCoverage = booksFor(passEvents);

    const quoted = gamesQuoted(passCoverage);
    log(
      `PropLine pass ${pass}: ${events.length} events, ${passEvents.length} on this slate, ${quoted}/${games.length} games quoted`,
    );
    // A thin reply never replaces a fuller one.
    if (quoted >= quotedGames) {
      quotedGames = quoted;
      slateEvents = passEvents;
      coverage = passCoverage;
    }
    if (quoted >= games.length) break;
    if (pass < PROPS_PASSES) {
      log(
        `${games.length - quoted} game(s) still unquoted — waiting ${Math.round(PASS_WAIT_MS / 1000)}s and asking again`,
      );
      await new Promise((resolve) => setTimeout(resolve, PASS_WAIT_MS));
    }
  }

  if (quotedGames < games.length) {
    log(
      `Only ${quotedGames} of ${games.length} games are quoted by the feed. Books post player props through the day, so a later refresh fills the rest — nothing in the code can force a game the books have not priced.`,
    );
  }

  // Request game odds independently so a player-only response or an
  // unsupported combination of markets cannot suppress the spreads.
  try {
    const response = await getJson<PropEvent[] | { data?: PropEvent[] }>(
      `${PROPS}?markets=spreads&apiKey=${apiKey}`,
    );
    const passEvents = (Array.isArray(response) ? response : response.data ?? []).filter(onSlate);
    for (const event of passEvents) {
      const { home, away } = eventTeams(event);
      const point = homeSpread(event);
      if (home && away && point !== undefined) {
        spreads[home] = point;
        spreads[away] = -point;
      }
    }
    log(`PropLine spreads: ${Object.keys(spreads).length / 2}/${games.length} games`);
  } catch {
    log("PropLine spreads unavailable. Keeping player props.");
  }

  // Says, per game, which books actually had lines — so an empty game is
  // obvious in the run log instead of just missing from the board.
  for (const game of games) {
    const home = teamById.get(game.home)?.abbr ?? game.home;
    const away = teamById.get(game.away)?.abbr ?? game.away;
    const books = [...(coverage.get(gamePair(game.home, game.away)) ?? [])];
    log(`Lines ${away} @ ${home}: ${books.length ? books.join(", ") : "no book quoted it"}`);
  }

  log("Fetching rosters and depth charts");
  const rosterEntries = await mapLimit([...slateTeamIds], 6, async (teamId) => {
    try {
      const json = await getJson<EspnRoster>(`${ESPN}/teams/${teamId}/roster`);
      const players: RosterPlayer[] = [];
      for (const entry of json.athletes ?? []) {
        const list = entry.items ?? [entry];
        for (const athlete of list) {
          if (!athlete.id || !athlete.displayName) continue;
          players.push({
            id: String(athlete.id),
            name: athlete.displayName,
            teamId,
            coarse: athlete.position?.abbreviation ?? "",
          });
        }
      }
      return players;
    } catch (err) {
      log(`roster failed for ${teamId}: ${(err as Error).message}`);
      return [];
    }
  });
  const roster = new Map(rosterEntries.flat().map((player) => [player.id, player]));

  // Match each prop to an ESPN athlete id.
  const rosterByName = new Map<string, RosterPlayer[]>();
  for (const player of roster.values()) {
    const key = normalizeName(player.name);
    rosterByName.set(key, [...(rosterByName.get(key) ?? []), player]);
  }

  // Books disagree on a player's first name: one writes "Cam Johnson",
  // another "Cameron Johnson", and ESPN may use either ("Alex Sarr" vs
  // "Alexandre Sarr"). Resolve every spelling to the ESPN roster name for the
  // same team, so all books share one consensus line and the player matches.
  const resolvedNames = new Map<string, string>();
  const espnName = (
    rawName: string,
    teamName: string | null,
    teamIds: string[],
  ): string => {
    const cacheKey = `${rawName}|${teamName ?? ""}|${teamIds.join(",")}`;
    const cached = resolvedNames.get(cacheKey);
    if (cached) return cached;
    let resolved = rawName;
    const key = normalizeName(rawName);
    const teamId = teamName ? teamIdByName.get(teamKey(teamName)) : null;
    const exact = rosterByName.get(key);
    if (exact?.length) {
      resolved =
        exact.find((player) => player.teamId === teamId)?.name ??
        exact.find((player) => teamIds.includes(player.teamId))?.name ??
        exact[0].name;
    } else {
      const parts = nameParts(rawName);
      if (parts) {
        const allowed = new Set(
          teamId && teamIds.includes(teamId) ? [teamId] : teamIds,
        );
        const matches = [...roster.values()].filter((player) => {
          if (!allowed.has(player.teamId)) return false;
          const candidate = nameParts(player.name);
          return (
            !!candidate &&
            candidate.rest === parts.rest &&
            sameFirstName(candidate.first, parts.first)
          );
        });
        if (matches.length === 1) resolved = matches[0].name;
      }
    }
    resolvedNames.set(cacheKey, resolved);
    return resolved;
  };

  const { lines, alts, altPoints, singleBookAltPoints } = consensusLines(
    slateEvents,
    teamIdByName,
    espnName,
  );
  log(
    `Consensus lines: ${lines.length} player/stat props, ${alts.length} alt rungs (${altPoints} alt points seen, ${singleBookAltPoints} from one book)`,
  );

  let depth: Map<string, Map<string, DepthEntry>> = new Map();
  try {
    depth = parseDepthCharts(await getText(DEPTH_URL));
    log(`Depth charts: ${depth.size} teams`);
  } catch (err) {
    log(`depth charts failed: ${(err as Error).message}`);
  }

  // ESPN's own depth charts carry the same PG/SG/SF/PF/C slots, so a player
  // missing from one list still gets a lineup-based position from the other.
  const espnDepth = new Map<
    string,
    Map<string, Array<{ position: Position; rank: number }>>
  >();
  await mapLimit([...slateTeamIds], 6, async (teamId) => {
    try {
      espnDepth.set(teamId, await fetchDepthChart(teamId, currentSeason));
    } catch (err) {
      log(`ESPN depth chart failed for ${teamId}: ${(err as Error).message}`);
    }
  });
  log(`ESPN depth charts: ${espnDepth.size} teams`);

  // Who actually started the last two games beats any projection, so the
  // verified box scores decide a player's slot before the depth charts do.
  let verifiedLineups = new Map<string, Map<string, LineupPosition>>();
  try {
    verifiedLineups = await fetchVerifiedLineups([...slateTeamIds], {
      season: currentSeason,
      before: now,
      onProgress: log,
    });
  } catch (err) {
    log(`verified lineups failed: ${(err as Error).message}`);
  }

  let eligibilityByName = new Map<string, string[]>();
  try {
    const sleeper = await getJson<
      Record<string, { full_name?: string; fantasy_positions?: string[] }>
    >("https://api.sleeper.app/v1/players/nba");
    eligibilityByName = new Map(
      Object.values(sleeper)
        .filter((player) => player?.full_name)
        .map((player) => [
          normalizeName(player.full_name!),
          (player.fantasy_positions ?? []).filter((p) =>
            POSITIONS.includes(p as Position),
          ),
        ])
        .filter(([, positions]) => positions.length > 0) as Array<
        [string, string[]]
      >,
    );
  } catch (err) {
    log(`Sleeper positions failed: ${(err as Error).message}`);
  }

  const injuries = new Map<string, string>();
  try {
    const json = await getJson<EspnInjuries>(`${ESPN_SITE_WEB}/injuries`);
    for (const group of json.injuries ?? []) {
      for (const entry of group.injuries ?? []) {
        // The entry `id` is the injury record; the athlete id only appears in
        // the headshot/player-card URLs.
        const athlete = entry.athlete;
        const id =
          athlete?.id ??
          athlete?.headshot?.href?.match(/\/id\/(\d+)\./)?.[1] ??
          athlete?.links?.find((link) => link.href?.includes("/id/"))?.href?.match(/\/id\/(\d+)/)?.[1];
        if (id && entry.status) injuries.set(String(id), entry.status);
      }
    }
    log(`Injuries: ${injuries.size} players`);
  } catch (err) {
    log(`injuries failed: ${(err as Error).message}`);
  }

  const matchLine = <T extends { name: string; teamName: string | null; homeId: string; awayId: string }>(
    line: T,
  ): { line: T; player: RosterPlayer; teamId: string; opponentId: string } | null => {
    const key = normalizeName(line.name);
    const candidates = rosterByName.get(key) ?? [];
    const teamName = line.teamName ? teamIdByName.get(teamKey(line.teamName)) : null;
    const player =
      candidates.find((candidate) => candidate.teamId === teamName) ?? candidates[0];
    if (!player) return null;
    const teamId = player.teamId;
    const opponentId = line.homeId === teamId ? line.awayId : line.homeId;
    if (!slateTeamIds.has(teamId) || !teamById.has(opponentId)) return null;
    return { line, player, teamId, opponentId };
  };
  const matched: Array<{
    line: PropLine;
    player: RosterPlayer;
    teamId: string;
    opponentId: string;
  }> = [];
  let unmatched = 0;
  for (const line of lines) {
    const hit = matchLine(line);
    if (!hit) {
      unmatched += 1;
      continue;
    }
    matched.push(hit);
  }
  const matchedAlts: Array<{
    line: PropAltLine;
    player: RosterPlayer;
    teamId: string;
    opponentId: string;
  }> = [];
  for (const line of alts) {
    const hit = matchLine(line);
    if (hit) matchedAlts.push(hit);
  }
  log(
    `Matched ${matched.length} props to ESPN players (${unmatched} unmatched), ${matchedAlts.length} alt rungs`,
  );

  const playerIds = [...new Set(matched.map((row) => row.player.id))];
  const seasons = Array.from(
    { length: H2H_SEASONS },
    (_, index) => currentSeason - index,
  );
  log(
    `Fetching ${playerIds.length} game logs across ${seasons.join(", ")}`,
  );

  const ttl = options.logTtlMs ?? 20 * 60 * 60 * 1000;
  let fetched = 0;
  let reused = 0;
  const logsByPlayer = new Map<string, GameLog[]>();
  await mapLimit(playerIds, 6, async (playerId) => {
    const cached = options.loadLogs ? await options.loadLogs(playerId) : null;
    if (
      cached &&
      now - cached.updatedAt < ttl &&
      Array.isArray(cached.logs) &&
      cached.logs.length > 0
    ) {
      logsByPlayer.set(playerId, cached.logs as GameLog[]);
      reused += 1;
      return;
    }

    const logs: GameLog[] = [];
    for (const season of seasons) {
      try {
        const json = await getJson<EspnGamelog>(
          `${ESPN_WEB}/athletes/${playerId}/gamelog?season=${season}`,
        );
        logs.push(...parseGamelog(json, season));
      } catch {
        // Older seasons are optional; a miss just shortens the H2H sample.
      }
    }
    logsByPlayer.set(playerId, logs);
    if (options.saveLogs) await options.saveLogs(playerId, logs);
    fetched += 1;
    if (fetched % 50 === 0) log(`Game logs: ${fetched} fetched, ${reused} cached`);
  });
  log(`Game logs: ${fetched} fetched, ${reused} reused from cache`);

  const rows: HitRateRow[] = [];
  for (const { line, player, teamId, opponentId } of matched) {
    const history = (logsByPlayer.get(player.id) ?? [])
      .filter((entry) => new Date(entry.date).getTime() < new Date(line.tipoff).getTime())
      .sort((a, b) => b.date.localeCompare(a.date));
    // Recent form is this season only; H2H reaches back through the archive.
    const logs = history.filter((entry) => entry.season === currentSeason);
    if (logs.length < 3) continue;
    const minutes = logs.reduce((sum, entry) => sum + entry.minutes, 0) / logs.length;
    if (minutes < 8) continue;

    const team = teamById.get(teamId);
    const opponent = teamById.get(opponentId);
    if (!team || !opponent) continue;

    const depthEntry = depth.get(normalizeName(team.name))?.get(normalizeName(player.name));
    const eligibility = eligibilityByName.get(normalizeName(player.name)) ?? [];
    // Starters come straight off the lineup chart's position row, so a starting
    // five always reads one player per position in the order the team runs it.
    // Bench players fall back to their listed slots, narrowed to ESPN's G/F/C
    // role, then to the season-long eligibility lists.
    const chartSlots = (espnDepth.get(teamId)?.get(player.id) ?? [])
      .sort((a, b) => a.rank - b.rank)
      .map((entry) => entry.position);
    const starterSlot =
      depthEntry?.depth === 0 ? depthEntry.slot : undefined;
    const position =
      verifiedLineups.get(teamId)?.get(player.id) ??
      starterSlot ??
      pickSlot(depthEntry?.positions ?? [], player.coarse) ??
      pickSlot(chartSlots, player.coarse) ??
      pickSlot(
        eligibility.filter((slot): slot is Position =>
          POSITIONS.includes(slot as Position),
        ),
        player.coarse,
      ) ??
      (player.coarse === "C" ? "C" : player.coarse === "G" ? "SG" : "SF");

    const ranks = opponent.season[position]?.ranks as
      | Record<string, number>
      | undefined;
    const rank =
      ranks?.[line.stat] ??
      (line.stat === "pra" ? praRank(snapshot, opponentId, position) : null);
    if (typeof rank !== "number") continue;

    const outcomeFor = (value: number): boolean | null =>
      value > line.line ? true : value === line.line ? null : false;
    const outcomeUnder = (value: number): boolean | null =>
      value < line.line ? true : value === line.line ? null : false;
    const outcomes = logs.map((entry) => outcomeFor(logStat(entry, line.stat)));
    const againstOpponent = history
      .filter((entry) => entry.opponentId === opponentId)
      .map((entry) => outcomeFor(logStat(entry, line.stat)));
    const underOutcomes = logs.map((entry) => outcomeUnder(logStat(entry, line.stat)));
    const againstOpponentUnder = history
      .filter((entry) => entry.opponentId === opponentId)
      .map((entry) => outcomeUnder(logStat(entry, line.stat)));

    rows.push({
      playerId: player.id,
      name: player.name,
      teamId,
      teamAbbr: team.abbr,
      opponentId,
      opponentAbbr: opponent.abbr,
      position,
      stat: line.stat,
      line: line.line,
      overPrice: line.overPrice,
      underPrice: line.underPrice,
      gameId: line.gameId,
      tipoff: line.tipoff,
      l5: summarize(outcomes.slice(0, 5)),
      l10: summarize(outcomes.slice(0, 10)),
      season: summarize(outcomes),
      h2h: summarize(againstOpponent),
      under: {
        l5: summarize(underOutcomes.slice(0, 5)),
        l10: summarize(underOutcomes.slice(0, 10)),
        season: summarize(underOutcomes),
        h2h: summarize(againstOpponentUnder),
      },
      rank,
      injuryStatus: injuries.get(player.id) ?? null,
    });
  }

  const rate = (sample: { hits: number; n: number }) =>
    sample.n ? sample.hits / sample.n : -1;
  rows.sort(
    (a, b) =>
      rate(b.l10) - rate(a.l10) ||
      rate(b.l5) - rate(a.l5) ||
      b.l10.n - a.l10.n ||
      a.name.localeCompare(b.name),
  );

  // Alt rungs ride on the same game log as the main row, so the SGPs page can
  // read a hit rate for every rung without another data pull.
  const mainKeys = new Set(rows.map((row) => `${row.playerId}|${row.stat}`));
  const altRows: AltLineRow[] = [];
  for (const { line, player, opponentId } of matchedAlts) {
    if (!mainKeys.has(`${player.id}|${line.stat}`)) continue;
    const history = (logsByPlayer.get(player.id) ?? [])
      .filter((entry) => new Date(entry.date).getTime() < new Date(line.tipoff).getTime())
      .sort((a, b) => b.date.localeCompare(a.date));
    const logs = history.filter((entry) => entry.season === currentSeason);
    if (logs.length < 3) continue;
    const outcomeFor = (value: number): boolean | null =>
      value === line.line ? null : line.side === "over" ? value > line.line : value < line.line;
    const outcomes = logs.map((entry) => outcomeFor(logStat(entry, line.stat)));
    const againstOpponent = history
      .filter((entry) => entry.opponentId === opponentId)
      .map((entry) => outcomeFor(logStat(entry, line.stat)));
    altRows.push({
      playerId: player.id,
      stat: line.stat,
      line: line.line,
      side: line.side,
      price: line.price,
      l5: summarize(outcomes.slice(0, 5)),
      l10: summarize(outcomes.slice(0, 10)),
      season: summarize(outcomes),
      h2h: summarize(againstOpponent),
    });
  }

  log(`Built ${rows.length} rows, ${altRows.length} alt rungs`);

  return {
    meta: {
      generatedAt: new Date().toISOString(),
      season: snapshot.meta.season,
      slateDate: slateKey,
      games: games.length,
      props: rows.length,
      source: "PropLine · ESPN",
      throughDate: snapshot.meta.throughDate,
    },
    rows,
    spreads,
    alt: altRows,
    history: packHistory(rows, logsByPlayer, currentSeason),
    context: packContext(snapshot),
  };
}
