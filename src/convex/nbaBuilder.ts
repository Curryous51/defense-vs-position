/**
 * Defense-vs-position builder, shared by the Convex sync action and the offline
 * snapshot script.
 *
 * Sources (all free, no key):
 *  - FantasyPros FanDuel defense-vs-position table: stats allowed and 1-30 ranks
 *  - ESPN public NBA API: season schedule + per-game box scores
 *  - Sleeper public player list: PG/SG/SF/PF/C eligibility (ESPN only exposes G/F/C)
 *
 * The table comes from FantasyPros as published, so the ranks match the source
 * (1st allows the most). Lineups and player averages are still built from ESPN
 * box scores.
 */

import { fetchVerifiedLineups, type LineupPosition } from "./lineups";

export const POSITIONS = ["PG", "SG", "SF", "PF", "C"] as const;
export const STATS = ["pts", "reb", "ast", "tpm", "pra"] as const;

export type Position = (typeof POSITIONS)[number];
export type StatKey = (typeof STATS)[number];

const ESPN = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba";
// The web host also answers the injury report; the api host blocks it.
const ESPN_WEB = "https://site.web.api.espn.com/apis/site/v2/sports/basketball/nba";
const FP_TABLE =
  "https://www.fantasypros.com/daily-fantasy/nba/fanduel-defense-vs-position.php?position=PG";
// Games are treated as still relevant for this long after tip-off. The picker
// uses the same window on the client so a finished game disappears right away.
export const LIVE_WINDOW_MS = 3.5 * 60 * 60 * 1000;
// Bench players earn a row on the matchup board at this many minutes a game.
export const BENCH_MIN_MPG = 15;
// ESPN box scores keep a traded player on his old club until he plays for the
// new one, so the daily refresh used to move him back. Name → ESPN team id.
const TRADED_TO: Record<string, [string, string]> = {
  // Keys match normalizeName. Only bridge the gap until the next appearance.
  jalengreen: ["3", "2026-12-03"],
  dejountemurray: ["21", "2026-12-03"],
  michaelporter: ["3", "2026-12-11"],
  terancemann: ["3", "2026-12-11"],
  treymurphy: ["17", "2026-12-11"],
  jordanpoole: ["17", "2026-12-11"],
  ruihachimura: ["7", "2026-12-16"],
  derrickjones: ["7", "2026-12-16"],
  krisdunn: ["7", "2026-12-16"],
  aarongordon: ["12", "2026-12-16"],
  zekennaji: ["12", "2026-12-16"],
  anthonydavis: ["9", "2026-12-31"],
  draymondgreen: ["27", "2026-12-31"],
  kristapsporzingis: ["27", "2026-12-31"],
  mosesmoody: ["27", "2026-12-31"],
};

export interface BuiltTeam {
  id: string;
  abbr: string;
  location: string;
  nickname: string;
  name: string;
  games: number;
  season: Record<Position, Record<StatKey, number> & { ranks: Record<StatKey, number> }>;
}

export interface BuiltStarter {
  slot: Position;
  id: string;
  name: string;
  positions: string[];
  games: number;
  starts: number;
  mpg: number;
  pts: number;
  reb: number;
  ast: number;
  tpm: number;
  pra: number;
  /** ESPN injury report: "Out", "Day-To-Day", "Questionable", … or null. */
  injuryStatus: string | null;
}

export interface BuiltMatchup {
  id: string;
  date: string;
  home: string;
  away: string;
}

export interface BuiltSnapshot {
  appearances?: Record<string, Record<string, string[]>>;
  meta: {
    season: string;
    source: string;
    generatedAt: string;
    gamesSampled: number;
    throughDate: string | null;
  };
  teams: BuiltTeam[];
  lineups: Record<string, BuiltStarter[]>;
  /** The rest of the rotation: bench players above the minutes cutoff. */
  bench: Record<string, BuiltStarter[]>;
  leagueAverage: Record<Position, Record<StatKey, number>>;
  matchups: BuiltMatchup[];
}

interface PlayerLine {
  pts: number;
  reb: number;
  ast: number;
  tpm: number;
  pra: number;
}

interface PlayerAggregate {
  id: string;
  name: string;
  teamId: string;
  coarse: string;
  eligibility: string[];
  games: number;
  starts: number;
  minutes: number;
  totals: PlayerLine;
  perGame: PlayerLine;
}

async function getJson<T>(url: string, attempts = 3): Promise<T> {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          accept: "application/json",
          // Some hosts reject non-browser user agents (Bun's default, for one).
          "user-agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        },
      });
      if (!res.ok) throw new Error(`${res.status} ${url}`);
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

const num = (value: unknown): number => {
  if (typeof value === "number") return value;
  if (typeof value !== "string") return 0;
  const cleaned = value.replace("+", "").trim();
  if (!cleaned || cleaned === "-" || cleaned === "--") return 0;
  if (cleaned.includes("-")) return num(cleaned.split("-")[0]);
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : 0;
};

const round = (value: number, digits = 1) => Number(value.toFixed(digits));

interface FpRow {
  abbr: string;
  name: string;
  games: number;
  stats: Record<StatKey, number>;
}

const nicknameKey = (name: string) =>
  normalizeName(name.trim().split(/\s+/).slice(-1)[0] ?? name);

/**
 * FantasyPros renders every position on one page and hides the ones you did not
 * select, so a single fetch yields the whole table. Only season-to-date rows
 * (GC-0) are kept; the page also carries last-7/15/30-day variants.
 *
 * Row order: GP, PTS, REB, AST, 3PM, STL, BLK, TO, FD PTS.
 */
function parseFantasyPros(html: string): Map<Position, FpRow[]> {
  const byPosition = new Map<Position, FpRow[]>();
  for (const match of html.matchAll(/<tr[^>]*class="([^"]*)"[^>]*>([\s\S]*?)<\/tr>/g)) {
    const position = match[1].match(/\bGC-0 (PG|SG|SF|PF|C)\b/)?.[1] as
      | Position
      | undefined;
    if (!position) continue;
    const body = match[2];
    const abbr = body.match(/<span[^>]*>([^<]+)<\/span>/)?.[1]?.trim() ?? "";
    const name = body.match(/<\/span>([^<]+)<\/td>/)?.[1]?.trim() ?? "";
    const nums = [...body.matchAll(/<b>([\d.]+)<\/b>/g)].map((m) => Number(m[1]));
    if (!abbr || !name || nums.length < 5) continue;
    const rows = byPosition.get(position) ?? [];
    // PRA allowed is the three counting stats this table lists, added together.
    const base = { pts: nums[1], reb: nums[2], ast: nums[3], tpm: nums[4] };
    rows.push({
      abbr,
      name,
      games: nums[0],
      stats: {
        ...base,
        pra: Number((base.pts + base.reb + base.ast).toFixed(2)),
      },
    });
    byPosition.set(position, rows);
  }

  for (const position of POSITIONS) {
    const rows = byPosition.get(position) ?? [];
    if (rows.length !== 30) {
      throw new Error(`FantasyPros ${position}: expected 30 teams, found ${rows.length}`);
    }
  }
  return byPosition;
}

interface RosterPlayer extends PlayerAggregate {
  mpg: number;
}

/** The verified starting five, once every slot is filled from a real box score. */
function pinnedLineup(
  roster: RosterPlayer[],
  verified?: Map<string, LineupPosition>,
): Partial<Record<Position, RosterPlayer>> | null {
  if (!verified?.size) return null;
  const byId = new Map(roster.map((player) => [player.id, player]));
  const chosen: Partial<Record<Position, RosterPlayer>> = {};
  for (const [id, slot] of verified) {
    const player = byId.get(id);
    if (!player || chosen[slot]) continue;
    chosen[slot] = player;
  }
  return POSITIONS.every((slot) => chosen[slot]) ? chosen : null;
}

/**
 * Whether a slot fits ESPN's coarse role for the player. Rosters use G/F/C,
 * sometimes with a second role ("F-C"), so any listed role may match.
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

/** A bench player's natural slot, narrowed by his listed eligibility. */
function benchSlot(player: RosterPlayer): Position {
  const eligible = player.eligibility.filter((slot): slot is Position =>
    (POSITIONS as readonly string[]).includes(slot),
  );
  return (
    eligible.find((slot) => fitsRole(slot, player.coarse)) ??
    eligible[0] ??
    (player.coarse === "C" ? "C" : player.coarse === "G" ? "SG" : "SF")
  );
}

/**
 * Five position slots: the verified starting five when the last two box scores
 * give one, otherwise the max-minutes assignment below.
 */
function buildLineup(
  roster: RosterPlayer[],
  verified?: Map<string, LineupPosition>,
): Partial<Record<Position, RosterPlayer>> {
  const pinned = pinnedLineup(roster, verified);
  if (pinned) return pinned;
  const pool = roster.slice(0, 14);
  const weightOf = (p: RosterPlayer) => p.starts * 100 + p.mpg;
  const memo = new Map<string, number>();

  const dp = (slot: number, usedMask: number): number => {
    if (slot === POSITIONS.length) return 0;
    const key = `${slot}:${usedMask}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let best = -1;
    pool.forEach((player, i) => {
      if (usedMask & (1 << i)) return;
      if (!player.eligibility.includes(POSITIONS[slot])) return;
      best = Math.max(best, weightOf(player) + dp(slot + 1, usedMask | (1 << i)));
    });
    memo.set(key, best);
    return best;
  };

  const chosen: Partial<Record<Position, RosterPlayer>> = {};
  const used = new Set<string>();
  let usedMask = 0;
  for (let slot = 0; slot < POSITIONS.length; slot++) {
    let pick = -1;
    pool.forEach((player, i) => {
      if (pick >= 0 || usedMask & (1 << i)) return;
      if (!player.eligibility.includes(POSITIONS[slot])) return;
      if (weightOf(player) + dp(slot + 1, usedMask | (1 << i)) === dp(slot, usedMask)) {
        pick = i;
      }
    });
    if (pick >= 0) {
      chosen[POSITIONS[slot]] = pool[pick];
      used.add(pool[pick].id);
      usedMask |= 1 << pick;
    }
  }

  for (const pos of POSITIONS) {
    if (chosen[pos]) continue;
    const fallback = roster.find((p) => !used.has(p.id));
    if (fallback) {
      chosen[pos] = fallback;
      used.add(fallback.id);
    }
  }
  return chosen;
}

interface EspnTeam {
  id: string;
  abbreviation: string;
  location?: string;
  name: string;
  displayName: string;
}

interface EspnCompetitor {
  team: { id: string; abbreviation: string };
  score?: string;
  homeAway: "home" | "away";
}

interface EspnEvent {
  id: string;
  date: string;
  competitions?: Array<{
    status?: { type?: { state?: string } };
    competitors?: EspnCompetitor[];
  }>;
}

interface EspnBoxscore {
  boxscore?: {
    players?: Array<{
      team?: { id?: string };
      statistics?: Array<{
        keys?: string[];
        athletes?: Array<{
          athlete?: {
            id?: string;
            displayName?: string;
            position?: { abbreviation?: string };
          };
          starter?: boolean;
          didNotPlay?: boolean;
          stats?: string[];
        }>;
      }>;
    }>;
  };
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

export interface BuildOptions {
  onBox?: (summary: EspnBoxscore, eligibility: Map<string, string[]>) => void;
  /** ESPN season year: 2027 is the 2026-27 season. */
  season?: number;
  /** Clock used to decide which scheduled games are still upcoming. */
  now?: number;
  onProgress?: (message: string) => void;
}

export async function buildSnapshot(options: BuildOptions = {}): Promise<BuiltSnapshot> {
  const season = options.season ?? 2027;
  const now = options.now ?? Date.now();
  const log = options.onProgress ?? (() => {});

  log("Fetching teams, schedule, positions, and the FantasyPros table");
  const [teamsJson, sleeperJson, fpHtml] = await Promise.all([
    getJson<{ sports: Array<{ leagues: Array<{ teams: Array<{ team: EspnTeam }> }> }> }>(
      `${ESPN}/teams`,
    ),
    getJson<Record<string, { full_name?: string; fantasy_positions?: string[] }>>(
      "https://api.sleeper.app/v1/players/nba",
    ),
    getText(FP_TABLE),
  ]);
  const fp = parseFantasyPros(fpHtml);
  log("FantasyPros: 30 defenses at 5 positions");

  const teams = teamsJson.sports[0].leagues[0].teams.map(({ team }) => ({
    id: String(team.id),
    abbr: team.abbreviation,
    location: team.location ?? team.displayName,
    nickname: team.name,
  }));

  const eligibilityByName = new Map<string, string[]>();
  for (const player of Object.values(sleeperJson)) {
    if (!player?.full_name) continue;
    const eligibility = (player.fantasy_positions ?? []).filter((p) =>
      (POSITIONS as readonly string[]).includes(p),
    );
    if (eligibility.length) eligibilityByName.set(normalizeName(player.full_name), eligibility);
  }

  const schedules = await mapLimit(teams, 6, async (team) => {
    const json = await getJson<{ events?: EspnEvent[] }>(
      `${ESPN}/teams/${team.id}/schedule?season=${season}`,
    );
    return json.events ?? [];
  });

  const byId = new Map<
    string,
    { id: string; date: string; completed: boolean; teams: Array<{ id: string; homeAway: string }> }
  >();
  for (const event of schedules.flat()) {
    const competition = event.competitions?.[0];
    const state = competition?.status?.type?.state;
    if (!competition || !state || !["post", "in", "pre"].includes(state)) continue;
    const competitors = competition.competitors ?? [];
    if (competitors.length !== 2) continue;
    byId.set(String(event.id), {
      id: String(event.id),
      date: event.date,
      completed: state === "post",
      teams: competitors.map((c) => ({ id: String(c.team.id), homeAway: c.homeAway })),
    });
  }

  const games = [...byId.values()].sort((a, b) => a.date.localeCompare(b.date));
  const completedGames = games.filter((g) => g.completed);
  log(`Schedule: ${games.length} games, ${completedGames.length} completed`);

  const lastPlayed = new Map<string, number>();
  const players = new Map<string, PlayerAggregate>();

  let processed = 0;
  const appearances: NonNullable<BuiltSnapshot["appearances"]> = {};
  const day = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  });
  await mapLimit(completedGames, 5, async (game) => {
    let summary: EspnBoxscore;
    try {
      summary = await getJson<EspnBoxscore>(`${ESPN}/summary?event=${game.id}`);
    } catch (err) {
      log(`box score failed for ${game.id}: ${(err as Error).message}`);
      return;
    }
    options.onBox?.(summary, eligibilityByName);
    for (const group of summary.boxscore?.players ?? []) {
      const teamId = String(group.team?.id ?? "");
      if (!teamId) continue;
      const block = group.statistics?.[0];
      if (!block?.athletes) continue;
      const keys = block.keys ?? [];
      const index = (key: string) => keys.indexOf(key);
      const iMin = index("minutes");
      const iPts = index("points");
      const iTpm = index("threePointFieldGoalsMade-threePointFieldGoalsAttempted");
      const iReb = index("rebounds");
      const iAst = index("assists");

      const activeIds: string[] = [];
      for (const row of block.athletes) {
        const athlete = row.athlete;
        if (!athlete?.id) continue;
        const minutes = iMin >= 0 ? num(row.stats?.[iMin]) : 0;
        if (row.didNotPlay === true || minutes <= 0) continue;

        const id = String(athlete.id);
        activeIds.push(id);
        let entry = players.get(id);
        if (!entry) {
          entry = {
            id,
            name: athlete.displayName ?? "",
            teamId,
            coarse: athlete.position?.abbreviation ?? "",
            eligibility: [],
            games: 0,
            starts: 0,
            minutes: 0,
            totals: { pts: 0, reb: 0, ast: 0, tpm: 0, pra: 0 },
            perGame: { pts: 0, reb: 0, ast: 0, tpm: 0, pra: 0 },
          };
          players.set(id, entry);
        }
        // Concurrent box scores can finish out of order.
        const tip = Date.parse(game.date);
        if (tip > (lastPlayed.get(id) ?? 0)) {
          lastPlayed.set(id, tip);
          entry.teamId = teamId;
        }
        const eligibility = eligibilityByName.get(normalizeName(entry.name)) ?? [];
        if (eligibility.length) entry.eligibility = eligibility;
        entry.games += 1;
        entry.starts += row.starter ? 1 : 0;
        entry.minutes += minutes;

        const pts = iPts >= 0 ? num(row.stats?.[iPts]) : 0;
        const reb = iReb >= 0 ? num(row.stats?.[iReb]) : 0;
        const ast = iAst >= 0 ? num(row.stats?.[iAst]) : 0;
        const line: PlayerLine = {
          pts,
          reb,
          ast,
          tpm: iTpm >= 0 ? num(row.stats?.[iTpm]) : 0,
          pra: pts + reb + ast,
        };
        STATS.forEach((stat) => (entry!.totals[stat] += line[stat]));
      }
      if (activeIds.length >= 5) {
        const dates = appearances[teamId] ??= {};
        dates[day.format(new Date(game.date))] = activeIds;
      }
    }
    processed += 1;
    if (processed % 40 === 0) log(`Box scores: ${processed}/${completedGames.length}`);
  });
  log(`Players with minutes: ${players.size}`);

  for (const player of players.values()) {
    const trade = TRADED_TO[normalizeName(player.name)];
    const last = lastPlayed.get(player.id);
    if (season === 2027 && trade && last && day.format(new Date(last)) <= trade[1]) {
      player.teamId = trade[0];
    }
  }

  // Player season averages for the starters.
  for (const player of players.values()) {
    player.perGame = {
      pts: player.totals.pts / player.games,
      reb: player.totals.reb / player.games,
      ast: player.totals.ast / player.games,
      tpm: player.totals.tpm / player.games,
      pra: player.totals.pra / player.games,
    };
    if (!player.eligibility.length) {
      player.eligibility = [
        player.coarse === "C" ? "C" : player.coarse === "G" ? "SG" : "SF",
      ];
    }
  }

  // Defense-vs-position values and ranks, straight from FantasyPros. Their table
  // ranks by most allowed, so reverse it: 1st allows the fewest, 30th the most.
  const fpRows = new Map<Position, Map<string, FpRow>>();
  for (const position of POSITIONS) {
    const index = new Map<string, FpRow>();
    for (const row of fp.get(position)!) {
      index.set(nicknameKey(row.name), row);
    }
    fpRows.set(position, index);
  }

  const dvp = new Map<string, Record<Position, Record<StatKey, number>>>();
  const gamesById = new Map<string, number>();
  for (const team of teams) {
    const byPosition = {} as Record<Position, Record<StatKey, number>>;
    for (const pos of POSITIONS) {
      const row = fpRows.get(pos)!.get(nicknameKey(team.nickname));
      if (!row) {
        throw new Error(`FantasyPros ${pos}: no row for ${team.location} ${team.nickname}`);
      }
      byPosition[pos] = row.stats;
      gamesById.set(team.id, row.games);
    }
    dvp.set(team.id, byPosition);
  }

  const ranks = new Map<string, Record<Position, Record<StatKey, number>>>();
  for (const stat of STATS) {
    for (const pos of POSITIONS) {
      const ordered = teams
        .map((t) => ({ id: t.id, value: dvp.get(t.id)![pos][stat] }))
        .sort((a, b) => b.value - a.value);
      ordered.forEach((row, i) => {
        const teamRanks = ranks.get(row.id) ?? ({} as Record<Position, Record<StatKey, number>>);
        teamRanks[pos] = {
          ...(teamRanks[pos] ?? {}),
          [stat]: teams.length - i,
        } as Record<StatKey, number>;
        ranks.set(row.id, teamRanks);
      });
    }
  }

  const leagueAverage = {} as Record<Position, Record<StatKey, number>>;
  for (const pos of POSITIONS) {
    leagueAverage[pos] = {} as Record<StatKey, number>;
    for (const stat of STATS) {
      const values = teams.map((t) => dvp.get(t.id)![pos][stat]);
      leagueAverage[pos][stat] = round(
        values.reduce((a, b) => a + b, 0) / values.length,
        2,
      );
    }
  }

  log("Reading the last two starting lineups");
  const verifiedByTeam = await fetchVerifiedLineups(
    teams.map((team) => team.id),
    { season, before: now, onProgress: log },
  );

  // ESPN's injury report: one status per athlete id ("Out", "Day-To-Day", …).
  // A failed fetch leaves every status empty instead of failing the snapshot.
  const injuries = new Map<string, string>();
  try {
    const json = await getJson<EspnInjuries>(`${ESPN_WEB}/injuries`);
    for (const group of json.injuries ?? []) {
      for (const entry of group.injuries ?? []) {
        // The record `id` is the injury, not the athlete; the athlete id lives
        // in the headshot and player-card links.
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

  const toStarter = (slot: Position, player: RosterPlayer): BuiltStarter => ({
    slot,
    id: player.id,
    name: player.name,
    positions: player.eligibility,
    games: player.games,
    starts: player.starts,
    mpg: round(player.mpg),
    pts: round(player.perGame.pts),
    reb: round(player.perGame.reb),
    ast: round(player.perGame.ast),
    tpm: round(player.perGame.tpm),
    pra: round(player.perGame.pra),
    injuryStatus: injuries.get(player.id) ?? null,
  });

  const lineups: Record<string, BuiltStarter[]> = {};
  const bench: Record<string, BuiltStarter[]> = {};
  for (const team of teams) {
    const roster: RosterPlayer[] = [...players.values()]
      .filter((p) => p.teamId === team.id && p.games > 0)
      .map((p) => ({ ...p, mpg: p.minutes / p.games }))
      .sort((a, b) => b.starts - a.starts || b.mpg - a.mpg);
    const lineup = buildLineup(roster, verifiedByTeam.get(team.id));
    const starters = POSITIONS.flatMap((pos) => {
      const player = lineup[pos];
      return player ? [toStarter(pos, player)] : [];
    });
    lineups[team.id] = starters;
    const starterIds = new Set(starters.map((player) => player.id));
    // The rest of the rotation, most minutes first, at each player's own slot.
    // Include early returns with three appearances in the last five games.
    const dates = appearances[team.id] ?? {};
    const recent = Object.keys(dates).sort().slice(-5).map((date) => dates[date]);
    bench[team.id] = roster
      .filter(
        (player) =>
          !starterIds.has(player.id) &&
          (player.games >= 5 || recent.filter((ids) => ids.includes(player.id)).length >= 3) &&
          player.mpg > BENCH_MIN_MPG,
      )
      .sort((a, b) => b.mpg - a.mpg)
      .map((player) => toStarter(benchSlot(player), player));
  }

  const matchups = games
    .filter((g) => !g.completed && new Date(g.date).getTime() + LIVE_WINDOW_MS > now)
    .slice(0, 120)
    .map((g) => ({
      id: g.id,
      date: g.date,
      home: g.teams.find((t) => t.homeAway === "home")?.id,
      away: g.teams.find((t) => t.homeAway === "away")?.id,
    }))
    .filter((g): g is BuiltMatchup => Boolean(g.home && g.away));

  const latestGame = completedGames[completedGames.length - 1];
  return {
    meta: {
      season: season === 2027 ? "2026-27" : String(season),
      source: "FantasyPros defense vs position",
      generatedAt: new Date().toISOString(),
      gamesSampled: completedGames.length,
      throughDate: latestGame?.date ?? null,
    },
    teams: teams.map((t) => {
      const season = {} as BuiltTeam["season"];
      for (const pos of POSITIONS) {
        const row = dvp.get(t.id)![pos];
        season[pos] = {
          pts: round(row.pts, 2),
          reb: round(row.reb, 2),
          ast: round(row.ast, 2),
          tpm: round(row.tpm, 2),
          pra: round(row.pra, 2),
          ranks: ranks.get(t.id)![pos],
        };
      }
      return {
        ...t,
        name: `${t.location} ${t.nickname}`,
        games: gamesById.get(t.id) ?? 0,
        season,
      };
    }),
    appearances,
    lineups,
    bench,
    leagueAverage,
    matchups,
  };
}
