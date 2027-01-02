/**
 * Pulls the two shot charts a box score never shows: where on the floor each
 * player shoots from (and how well), and how well tonight's defense defends
 * those same spots — plus the catch-and-shoot / pull-up split from the league's
 * shot-type tracking.
 *
 * Same gate as the tracking and play-type syncs: stats.nba.com drops cloud and
 * datacenter IPs and Akamai rejects the TLS handshake fetch and curl produce, so
 * every request goes out through impit with a real Chrome fingerprint. Run it on
 * a home connection; it needs no key and no server.
 *
 * Coverage is the whole league, not just tonight's board: the shot locations come
 * from two league-wide tables (`leaguedashplayershotlocations` for offense,
 * `leaguedashteamshotlocations` with MeasureType=Opponent for defense), so it is
 * about four requests in total.
 *
 * When those tables are refused, the run falls back to one `shotchartdetail`
 * request per club — 30 requests for the whole league. A club's chart carries
 * every shot taken by everyone on it, and each shot row names its shooter's own
 * PLAYER_ID, so the fallback needs no player index and never skips a player
 * for a missing id; the club ids come from the tracking table, the one endpoint
 * that has kept answering while the league-wide tables were reset. Every shooter
 * is written under the board's own id, which DvP already uses, so all ~290
 * profiles fill even while the league-wide path is down. Budget a couple of
 * minutes for that path, and expect the failure-streak guard to stop it early if
 * stats.nba.com starts refusing the club charts too.
 *
 * These are season snapshots, not per-game rows, so a weekly run is plenty.
 *
 * Usage: bun scripts/sync-shots.ts
 *
 * After it finishes: git add public/shot-profile.json && git commit && git push.
 */
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { HitRateBoard } from "../src/lib/hit-rate";
import type {
  ShotProfileFile,
  ShotTypeLine,
  ShotZoneLine,
} from "../src/hooks/use-shot-profile";

const SHOT_ENDPOINT = "https://stats.nba.com/stats/shotchartdetail";
const PLAYER_LOCATIONS_ENDPOINT =
  "https://stats.nba.com/stats/leaguedashplayershotlocations";
const TEAM_LOCATIONS_ENDPOINT =
  "https://stats.nba.com/stats/leaguedashteamshotlocations";
const OPP_SHOT_ENDPOINT = "https://stats.nba.com/stats/leaguedashoppptshot";
const TYPES_ENDPOINT = "https://stats.nba.com/stats/leaguedashptstats";
const SHOT_TABLE_ENDPOINT =
  "https://stats.nba.com/stats/leaguedashplayerptshot";
const OUT_FILE = path.resolve("public/shot-profile.json");
const BOARD_FILE = path.resolve("src/data/hit-rate.json");
const DVP_FILE = path.resolve("src/data/dvp.json");

/** stats.nba.com's basic zones, mapped to the six the panel shows. */
const ZONE_OF: Record<string, string> = {
  "Restricted Area": "rim",
  "In The Paint (Non-RA)": "paint",
  "Mid-Range": "mid",
  "Left Corner 3": "leftCorner3",
  "Right Corner 3": "rightCorner3",
  "Above the Break 3": "arc3",
};

/**
 * The zone blocks every shot-location row carries, in the order the feed lays
 * them out: three columns each (FGM, FGA, FG_PCT). Backcourt is left out.
 */
const LAYOUT_ZONES = [
  "Restricted Area",
  "In The Paint (Non-RA)",
  "Mid-Range",
  "Left Corner 3",
  "Right Corner 3",
  "Above the Break 3",
];

/** Everything inside the paint counts as a shot from under ten feet. */
const SHORT_ZONES = ["rim", "paint"];

/**
 * The board, the DvP snapshot and every panel are keyed the way ESPN spells a
 * club, while the league spells six of them differently: `GSW` is `GS` here,
 * `NOP` is `NO`, `NYK` is `NY`, `SAS` is `SA`, `UTA` is `UTAH` and `WAS` is
 * `WSH`. Looking a club up by the league's own abbreviation missed those six
 * outright — only 24 of 30 charts were ever asked for — and filed the other
 * rows under keys no panel reads.
 */
const APP_ABBR: Record<string, string> = {
  GSW: "GS",
  NOP: "NO",
  NYK: "NY",
  SAS: "SA",
  UTA: "UTAH",
  WAS: "WSH",
};

/** A club's abbreviation as the board, the DvP snapshot and the app write it. */
function appAbbr(abbr: string): string {
  const key = abbr.trim().toUpperCase();
  return APP_ABBR[key] ?? key;
}

/**
 * The league's WAF checks the whole set, and its published documentation
 * lists it exactly: a bare `application/json` accept, or no
 * `Accept-Language` at all, is enough for an answer to come back empty.
 */
const HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  Origin: "https://www.nba.com",
  Referer: "https://www.nba.com/",
  "x-nba-stats-origin": "stats",
  "x-nba-stats-token": "true",
};

type Row = Array<string | number | null>;

interface ResultSet {
  headers: string[];
  rowSet: Row[];
}

/** Raw makes and attempts per zone, before the shares and percentages. */
interface Counts {
  fgm: number;
  fga: number;
}

/** One row of a league-wide shot-location table: a player, or a team. */
interface LayoutRow {
  id: string;
  name: string;
  teamAbbr: string;
  counts: Record<string, Counts>;
}

const execFileAsync = promisify(execFile);

/** stats.nba.com throttles bursts: past a few dozen quick calls it answers 500. */
const REQUEST_GAP_MS = 800;
/** Waits before retrying the same request — long enough to outlast a throttle. */
const RETRY_WAITS_MS = [2_500, 6_000];

/** An HTTP answer, kept apart from a transport failure so the code can tell them apart. */
class HttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * impit itself did not load: no package, or no native bindings for this Bun.
 * Kept apart from an answer that arrived without resultSets, which is only a
 * bad payload — treating that as a missing impit used to switch the one client
 * that works off for the rest of the run, and the run then fell to fetch and
 * curl, which stats.nba.com always refuses.
 */
class ImpitLoadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImpitLoadError";
  }
}

/** A short single-line copy of an answer, so the log says what came back. */
function clipped(body: unknown): string {
  let text: string;
  try {
    text = typeof body === "string" ? body : JSON.stringify(body);
  } catch {
    text = String(body);
  }
  if (!text) return "empty";
  // The league's own note is the part worth reading. It sits after the
  // envelope's `resource` and `parameters`, which are long enough on their own
  // to fill the old 160-character quote, so that quote used to hide the one
  // sentence that says what is wrong.
  let note = "";
  if (typeof body === "object" && body) {
    const fields = body as Record<string, unknown>;
    for (const key of ["message", "Message", "error", "Error"]) {
      const value = fields[key];
      if (typeof value === "string" && value.trim()) {
        note = value.trim();
        break;
      }
    }
  }
  const shown = note ? `note: ${note}` : text;
  return shown.length > 400 ? `${shown.slice(0, 400)} …` : shown;
}

/** 5xx and 429 mean "slow down"; a 4xx means the request itself is wrong. */
function retryable(error: unknown): boolean {
  return error instanceof HttpError
    ? error.status === 429 || error.status >= 500
    : true;
}

/**
 * The shot-location tables send one header group per table — the zone labels
 * first, then the column names — while the other endpoints send a flat list.
 * Reading the first group turned the zone labels into "columns", so the zone
 * lookup found no FGM and both league-wide tables were thrown away: no player
 * zones from the table, and no opponent ranks at all. Pick the group that
 * actually names the columns instead.
 */
function columnNames(headers: unknown): string[] {
  if (!Array.isArray(headers) || !headers.length) return [];
  if (headers.every((entry) => typeof entry === "string")) {
    return headers as string[];
  }
  const groups = headers
    .map((entry): string[] => {
      if (Array.isArray(entry)) return entry.map(String);
      const names = (entry as { columnNames?: unknown } | null)?.columnNames;
      return Array.isArray(names) ? names.map(String) : [];
    })
    .filter((group) => group.length);
  return (
    groups.find(
      (group) => group.includes("FGM") || group.includes("TEAM_ID"),
    ) ??
    groups.reduce(
      (best, group) => (group.length > best.length ? group : best),
      [],
    )
  );
}

function firstSet(body: unknown, via: string): ResultSet {
  type Table = { headers?: unknown; rowSet?: unknown };
  const tables = (body as { resultSets?: Table | Table[] }).resultSets;
  const set = Array.isArray(tables) ? tables[0] : tables;
  const headers = columnNames(set?.headers);
  if (!headers.length || !Array.isArray(set?.rowSet)) {
    // The answer is quoted whole: a refusal is a small JSON note, and only its
    // own words say what the league wants changed.
    throw new Error(`no resultSets (${via}) · body: ${clipped(body)}`);
  }
  return { headers, rowSet: set.rowSet as Row[] };
}

let impitClient: {
  fetch: (url: string, init?: never) => Promise<unknown>;
} | null;
let impitLoadError: string | undefined;

/**
 * A refused request can leave a flagged browser session behind, and impit keeps
 * its cookies: every later request in the same run is then refused too, so one
 * endpoint that answers 403 used to take the whole run down with it. Dropping
 * the client makes the next request start from a clean session instead.
 */
function resetImpit(): void {
  impitClient = null;
}

/** "Nikola Jokić Jr." and "nikola jokic" have to land on the same key. */
function nameKey(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[.'’]/g, "")
    .replace(/\b(jr|sr|ii|iii|iv|v)\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** The only client that gets past Akamai: impit speaks Chrome's TLS fingerprint. */
async function impitJson(url: string): Promise<unknown> {
  if (!impitClient) {
    try {
      const { Impit } = await import("impit");
      impitClient = new Impit({ browser: "chrome" }) as unknown as {
        fetch: (url: string, init?: never) => Promise<unknown>;
      };
    } catch (error) {
      throw new ImpitLoadError(
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  const response = (await impitClient.fetch(url, {
    timeout: 30_000,
    headers: HEADERS,
  } as never)) as { ok: boolean; status: number; json: () => Promise<unknown> };
  if (!response.ok) throw new HttpError(response.status);
  return await response.json();
}

/** Plain fetch — kept only for the day stats.nba.com relaxes its fingerprinting. */
async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: HEADERS,
    signal: AbortSignal.timeout(25_000),
  });
  if (!response.ok) throw new HttpError(response.status);
  return (await response.json()) as unknown;
}

/** System curl, the last resort when the native impit bindings cannot load. */
async function curlJson(url: string): Promise<unknown> {
  const args = [
    "-sS",
    "--max-time",
    "60",
    "--compressed",
    ...Object.entries(HEADERS).flatMap(([name, value]) => [
      "-H",
      `${name}: ${value}`,
    ]),
    url,
  ];
  const binaries =
    process.platform === "win32" ? ["curl.exe", "curl"] : ["curl"];
  let lastError: unknown;
  for (const binary of binaries) {
    try {
      const { stdout } = await execFileAsync(binary, args, {
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
      });
      return JSON.parse(stdout) as unknown;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

async function fetchSet(url: string, label: string): Promise<ResultSet> {
  const errors: string[] = [];

  // impit is the only client that gets past Akamai, so it carries the retries:
  // a throttled run recovers on the next call instead of losing the section.
  if (!impitLoadError) {
    for (let attempt = 0; attempt <= RETRY_WAITS_MS.length; attempt += 1) {
      await sleep(attempt === 0 ? REQUEST_GAP_MS : RETRY_WAITS_MS[attempt - 1]);
      try {
        return firstSet(await impitJson(url), "impit");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors.push(`impit: ${message}`);
        // Whatever went wrong, the next request gets a fresh session: a
        // refusal poisons every later request in this one.
        resetImpit();
        if (error instanceof ImpitLoadError) {
          impitLoadError = message;
          errors.push(
            "run `bun add impit` so the browser fingerprint is available",
          );
          break;
        }
        if (!retryable(error)) break;
      }
    }

    // An HTTP answer proves the request reached stats.nba.com and was turned
    // away there; fetch and curl hit the same wall, so retrying through them
    // only adds a minute of timeouts per call to the same failure.
    if (errors.some((line) => /^impit: HTTP \d/.test(line))) {
      throw new Error(
        `every client failed for ${label}: ${[...new Set(errors)].join(" / ")}`,
      );
    }
  }

  for (const [via, request] of [
    ["fetch", () => fetchJson(url)],
    ["curl", () => curlJson(url)],
  ] as const) {
    try {
      return firstSet(await request(), via);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`${via}: ${message}`);
    }
  }
  throw new Error(
    `every client failed for ${label}: ${[...new Set(errors)].join(" / ")}`,
  );
}

function column(set: ResultSet, ...names: string[]): number {
  for (const name of names) {
    const index = set.headers.indexOf(name);
    if (index >= 0) return index;
  }
  return -1;
}

function text(set: ResultSet, row: Row, index: number): string {
  const value = index >= 0 ? row[index] : null;
  return value === null || value === undefined ? "" : String(value).trim();
}

function num(row: Row, index: number): number {
  const value = index >= 0 ? row[index] : null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * The two league-wide shot-location tables take the same filters. Totals keeps
 * the make counts exact, so percentages are computed here rather than trusted.
 */
function layoutParams(
  measureType: "Base" | "Opponent",
): Record<string, string> {
  return {
    College: "",
    Conference: "",
    Country: "",
    DateFrom: "",
    DateTo: "",
    DistanceRange: "By Zone",
    Division: "",
    DraftPick: "",
    DraftYear: "",
    GameScope: "",
    GameSegment: "",
    Height: "",
    LastNGames: "0",
    LeagueID: "00",
    Location: "",
    MeasureType: measureType,
    Month: "0",
    OpponentTeamID: "0",
    Outcome: "",
    PORound: "0",
    PaceAdjust: "N",
    PerMode: "Totals",
    Period: "0",
    PlayerExperience: "",
    PlayerPosition: "",
    PlusMinus: "N",
    Rank: "N",
    SeasonType: "Regular Season",
    SeasonSegment: "",
    ShotClockRange: "",
    StarterBench: "",
    TeamID: "0",
    VsConference: "",
    VsDivision: "",
    Weight: "",
  };
}

/** Folds the zone blocks of a league-wide table onto the five panel zones. */
function layoutRows(set: ResultSet): LayoutRow[] {
  const start = column(set, "FGM", "OPP_FGM");
  if (start < 0) {
    throw new Error(
      `shot locations are missing the zone columns · headers: ${set.headers.join(", ")}`,
    );
  }
  const idIndex = column(set, "PLAYER_ID", "TEAM_ID");
  const nameIndex = column(set, "PLAYER_NAME", "TEAM_NAME");
  const teamIndex = column(set, "TEAM_ABBREVIATION");

  return set.rowSet.map((row) => {
    const counts: Record<string, Counts> = {};
    LAYOUT_ZONES.forEach((label, index) => {
      const zone = ZONE_OF[label];
      if (!zone) return;
      const bucket = (counts[zone] ??= { fgm: 0, fga: 0 });
      bucket.fgm += num(row, start + index * 3);
      bucket.fga += num(row, start + index * 3 + 1);
    });
    return {
      id: text(set, row, idIndex),
      name: text(set, row, nameIndex),
      teamAbbr: text(set, row, teamIndex),
      counts,
    };
  });
}

/** One season of shots for a single club: every shooter on it, one request. */
async function teamShotChart(
  season: string,
  teamId: string,
): Promise<ResultSet> {
  const params = new URLSearchParams({
    ContextMeasure: "FGA",
    DateFrom: "",
    DateTo: "",
    GameID: "",
    GameSegment: "",
    LastNGames: "0",
    LeagueID: "00",
    Location: "",
    Month: "0",
    OpponentTeamID: "0",
    Outcome: "",
    Period: "0",
    // 0 means every shooter on the club instead of a single player.
    PlayerID: "0",
    PlayerPosition: "",
    Season: season,
    SeasonSegment: "",
    SeasonType: "Regular Season",
    TeamID: teamId,
    VsConference: "",
    VsDivision: "",
  });
  return fetchSet(
    `${SHOT_ENDPOINT}?${params.toString()}`,
    `club ${teamId} shot chart`,
  );
}

/**
 * One chart per club, fetched once however many sections ask for it: the
 * player fallback and the defensive fallback read the same answer.
 */
const chartCache = new Map<string, Promise<ResultSet>>();

function clubChart(season: string, teamId: string): Promise<ResultSet> {
  const started = chartCache.get(teamId);
  if (started) return started;
  const pending = teamShotChart(season, teamId).catch((error) => {
    // A failed chart must not stay cached: a later section can retry it.
    chartCache.delete(teamId);
    throw error;
  });
  chartCache.set(teamId, pending);
  return pending;
}

/** A shooter's season shots, split across the six zones the panel draws. */
interface Shooter {
  name: string;
  teamAbbr: string;
  counts: Record<string, Counts>;
}

/**
 * The NBA ids of the 30 clubs, by abbreviation. Only the tracking table is
 * asked, because it is the one that has kept answering while the league-wide
 * shot tables were reset — and because a club chart needs the league's own club
 * id, not the ESPN id the board and the DvP snapshot carry.
 */
let clubIds: Map<string, string> | null = null;

async function nbaTeamIds(season: string): Promise<Map<string, string>> {
  // The defensive table is saved by the same map, so one answer serves both.
  if (clubIds?.size) return clubIds;
  for (const measure of ["Passing", "Rebounding"]) {
    const params = new URLSearchParams({
      LeagueID: "00",
      LastNGames: "0",
      Month: "0",
      OpponentTeamID: "0",
      PerMode: "Totals",
      PlayerOrTeam: "Player",
      PtMeasureType: measure,
      Season: season,
      SeasonType: "Regular Season",
      TeamID: "0",
    });
    try {
      const set = await fetchSet(
        `${TYPES_ENDPOINT}?${params.toString()}`,
        `${measure} club ids`,
      );
      const abbrIndex = column(set, "TEAM_ABBREVIATION");
      const teamIndex = column(set, "TEAM_ID");
      if (abbrIndex < 0 || teamIndex < 0) continue;
      const ids = new Map<string, string>();
      for (const row of set.rowSet) {
        const abbr = text(set, row, abbrIndex);
        const id = text(set, row, teamIndex);
        if (abbr && id) ids.set(appAbbr(abbr), id);
      }
      if (ids.size) {
        clubIds = ids;
        return ids;
      }
    } catch (error) {
      console.log(
        `${measure} club ids failed · ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return new Map();
}

function withShares(
  counts: Record<string, Counts>,
): Record<string, ShotZoneLine> {
  const total = Object.values(counts).reduce((sum, zone) => sum + zone.fga, 0);
  const out: Record<string, ShotZoneLine> = {};
  for (const [zone, value] of Object.entries(counts)) {
    if (!value.fga) continue;
    out[zone] = {
      fgm: value.fgm,
      fga: value.fga,
      fgPct: Math.round((value.fgm / value.fga) * 1000) / 1000,
      share: total ? Math.round((value.fga / total) * 1000) / 1000 : 0,
    };
  }

  // Under ten feet is the rim plus the rest of the paint, so the shot-type tile
  // and its defensive rank come from the same chart as everything else.
  const short = SHORT_ZONES.reduce(
    (sum, zone) => ({
      fgm: sum.fgm + (counts[zone]?.fgm ?? 0),
      fga: sum.fga + (counts[zone]?.fga ?? 0),
    }),
    { fgm: 0, fga: 0 },
  );
  if (short.fga) {
    out.short = {
      fgm: short.fgm,
      fga: short.fga,
      fgPct: Math.round((short.fgm / short.fga) * 1000) / 1000,
      share: total ? Math.round((short.fga / total) * 1000) / 1000 : 0,
    };
  }
  return out;
}

/** The board's own names, so the league tables still land on the board's id. */
const boardByName = new Map<
  string,
  Array<{ playerId: string; teamAbbr: string }>
>();

function rememberBoard(name: string, playerId: string, teamAbbr: string): void {
  if (!name || !playerId) return;
  const key = nameKey(name);
  const list = boardByName.get(key) ?? [];
  if (!list.some((entry) => entry.playerId === playerId)) {
    list.push({ playerId, teamAbbr });
  }
  boardByName.set(key, list);
}

/** One name, two candidates: the team breaks the tie, otherwise no match. */
function pickByName(
  index: Map<string, Array<{ playerId: string; teamAbbr: string }>>,
  name: string,
  teamAbbr: string,
): string | null {
  const candidates = index.get(nameKey(name));
  if (!candidates?.length) return null;
  if (candidates.length === 1) return candidates[0].playerId;
  const byTeam = candidates.find((entry) => entry.teamAbbr === teamAbbr);
  return byTeam?.playerId ?? null;
}

const board = JSON.parse(await readFile(BOARD_FILE, "utf8")) as HitRateBoard;
const season = board.meta.season;

for (const row of board.rows)
  rememberBoard(row.name, row.playerId, row.teamAbbr);

/**
 * DvP's player ids are the board's own (ESPN) ids, so its teams are what the
 * opponent-zone ranks key on, and its roster is a second place a player can be
 * named from.
 */
/** A board club: the id its pages ask with, and the name the league uses. */
interface BoardTeam {
  id: string;
  abbr: string;
  name?: string;
  location?: string;
  nickname?: string;
}

const { teams } = await (async (): Promise<{ teams: BoardTeam[] }> => {
  try {
    const dvp = JSON.parse(await readFile(DVP_FILE, "utf8")) as {
      teams?: BoardTeam[];
    };
    return { teams: dvp.teams ?? [] };
  } catch {
    return { teams: [] };
  }
})();

const players: ShotProfileFile["players"] = {};
/** Board id (ESPN) by NBA id, so a league table row finds its board entry. */
const boardIdByNba = new Map<string, string>();
/** NBA id → board id, written into meta so the app can still ask by ESPN id. */
const boardIds: Record<string, string> = {};

/**
 * The whole league in one request. The table is keyed by NBA player id, so every
 * board player it contains is also mapped to the ESPN id the board uses.
 */
console.log("Player shot locations · every player in the league, one request");

// A refused first request is often a flagged session rather than a permanent
// block, so the table gets one more try from a clean session before the run
// falls back to a chart per club.
let layout: LayoutRow[] | null = null;
for (let attempt = 1; attempt <= 2 && !layout; attempt += 1) {
  try {
    const params = new URLSearchParams({
      ...layoutParams("Base"),
      Season: season,
    });
    const set = await fetchSet(
      `${PLAYER_LOCATIONS_ENDPOINT}?${params.toString()}`,
      "leaguedashplayershotlocations",
    );
    layout = layoutRows(set);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.log(`attempt ${attempt} failed · ${reason}`);
    if (attempt === 1) {
      resetImpit();
      await sleep(5_000);
    }
  }
}

if (layout) {
  for (const row of layout) {
    const zones = withShares(row.counts);
    if (!Object.keys(zones).length) continue;
    players[row.id] = {
      name: row.name,
      teamAbbr: appAbbr(row.teamAbbr),
      zones,
    };
    if (!row.name || !row.id) continue;
    const boardId = pickByName(boardByName, row.name, appAbbr(row.teamAbbr));
    if (!boardId) continue;
    boardIdByNba.set(row.id, boardId);
    boardIds[row.id] = boardId;
  }
  if (!Object.keys(players).length) {
    console.log("the league table came back with no shot attempts");
  } else {
    console.log(`${Object.keys(players).length} players`);
  }
}

if (!Object.keys(players).length) {
  console.log(
    "Falling back to one shot chart per club, which names its own shooters …",
  );

  /**
   * A club's chart answers with every shot taken by everyone on it, and each
   * shot row carries the shooter's own PLAYER_ID and PLAYER_NAME. That is the
   * whole point of this path: the id comes from the same answer as the shots,
   * so no separate player index is asked for at all — the index was thin, and
   * every player it did not list was skipped with "no NBA id" and left both of
   * his panels empty. The club ids come from the tracking table, the one table
   * that has kept answering while the league-wide ones were reset.
   */
  const teamsById = await nbaTeamIds(season);
  if (!teamsById.size) {
    console.log(
      "No NBA club id answered either, so no club chart could be asked for. Run `bun run sync:shots` again from your home connection.",
    );
  }

  /** One row per shooter, however many clubs he took his shots for. */
  const shooters = new Map<string, Shooter>();

  /** A run of failures means a block, not a bad club: stop early instead. */
  const FAILURE_STREAK_LIMIT = 5;
  let failureStreak = 0;

  const charts = teams
    .map((team) => ({ abbr: team.abbr, id: teamsById.get(team.abbr) }))
    .filter((team): team is { abbr: string; id: string } => Boolean(team.id));

  for (const [index, team] of charts.entries()) {
    process.stdout.write(`[${index + 1}/${charts.length}] ${team.abbr} … `);
    try {
      const set = await clubChart(season, team.id);
      failureStreak = 0;
      const idIndex = column(set, "PLAYER_ID");
      const nameIndex = column(set, "PLAYER_NAME");
      const zoneIndex = column(set, "SHOT_ZONE_BASIC");
      const madeIndex = column(set, "SHOT_MADE_FLAG");
      if (idIndex < 0 || nameIndex < 0 || zoneIndex < 0 || madeIndex < 0) {
        throw new Error(
          `no shooter columns · headers: ${set.headers.join(", ")}`,
        );
      }
      let shots = 0;
      for (const row of set.rowSet) {
        const nbaId = text(set, row, idIndex);
        const zone = ZONE_OF[text(set, row, zoneIndex)];
        if (!nbaId || !zone) continue;
        const shooter = shooters.get(nbaId) ?? {
          name: text(set, row, nameIndex),
          teamAbbr: team.abbr,
          counts: {},
        };
        const bucket = (shooter.counts[zone] ??= { fgm: 0, fga: 0 });
        bucket.fga += 1;
        if (num(row, madeIndex) === 1) bucket.fgm += 1;
        shooters.set(nbaId, shooter);
        shots += 1;
      }
      console.log(`${shots} shot(s)`);
    } catch (chartError) {
      failureStreak += 1;
      console.log(
        `failed · ${chartError instanceof Error ? chartError.message : String(chartError)}`,
      );
      if (
        /403|Access Denied/i.test(String(chartError)) ||
        failureStreak >= FAILURE_STREAK_LIMIT
      ) {
        console.log(
          `\nstats.nba.com stopped answering after ${failureStreak} failed call(s) in a row:\nit throttles long runs and only answers home connections. Turn off any VPN and\nrun \`bun run sync:shots\` again.`,
        );
        break;
      }
    }
  }

  // Written last, so a club whose chart was refused still has every shooter
  // the other 29 named: each player is written once, whichever chart listed him.
  // Every shooter is stored under his NBA id, not only tonight's board players,
  // so a player who first appears on a later slate already has a panel.
  for (const [nbaId, shooter] of shooters) {
    const zones = withShares(shooter.counts);
    if (!zones.arc3 && !zones.rim && !zones.mid) continue;
    players[nbaId] = {
      name: shooter.name,
      teamAbbr: appAbbr(shooter.teamAbbr),
      zones,
    };
    const boardId = pickByName(boardByName, shooter.name, shooter.teamAbbr);
    if (!boardId) continue;
    boardIdByNba.set(nbaId, boardId);
    boardIds[nbaId] = boardId;
  }
}

/**
 * A club's abbreviation, worked out from a defensive-table row. The table
 * names a club only by the league's own TEAM_ID and its full TEAM_NAME — it
 * has no TEAM_ABBREVIATION column — while `defenses`, the app and the board
 * are all keyed by abbreviation. Reading the abbreviation column that is not
 * there dropped every row, so the opponent-zone ranks were never written even
 * when the request answered: try the league id, then the abbreviation if a
 * season does send one, then the full name.
 */
function clubAbbr(
  row: LayoutRow,
  abbrByNba: Map<string, string>,
  clubs: BoardTeam[],
): string | null {
  const byId = abbrByNba.get(row.id);
  if (byId) return byId;
  if (row.teamAbbr) {
    const wanted = appAbbr(row.teamAbbr);
    const byAbbr = clubs.find((club) => club.abbr === wanted)?.abbr;
    if (byAbbr) return byAbbr;
  }
  const wanted = nameKey(row.name);
  if (!wanted) return null;
  const byName = clubs.find(
    (club) =>
      nameKey(club.name ?? `${club.location ?? ""} ${club.nickname ?? ""}`) ===
      wanted,
  );
  return byName?.abbr ?? null;
}

/**
 * What each club gave up, read off the club charts themselves. The opponent
 * table is the league's own answer, but it has been coming back as an envelope
 * with no rows in it at all, while the club charts keep answering: every shot
 * row names the shooter's club (`TEAM_ID`) and both clubs in the game (`HTM`
 * and `VTM`), so the club that gave the shot up is the one that is not the
 * shooter's. It is the same arithmetic the opponent table does, from the one
 * answer that arrives.
 */
async function chartDefenses(): Promise<Map<string, Record<string, Counts>>> {
  const allowed = new Map<string, Record<string, Counts>>();
  const ids = await nbaTeamIds(season);
  if (!ids.size) {
    console.log("no club id answered, so no chart could be asked for");
    return allowed;
  }

  // The league's club id is what a chart is asked with; the abbreviation is
  // what the panels are keyed by, in the board's own spelling.
  const abbrById = new Map([...ids].map(([abbr, id]) => [id, abbr] as const));
  const clubs = teams
    .map((club) => ({ abbr: club.abbr, id: ids.get(club.abbr) }))
    .filter((club): club is { abbr: string; id: string } => Boolean(club.id));
  console.log(
    `${clubs.length} of ${teams.length} club(s) have an id to ask with`,
  );

  let failureStreak = 0;
  for (const [index, club] of clubs.entries()) {
    process.stdout.write(`[${index + 1}/${clubs.length}] ${club.abbr} … `);
    try {
      const set = await clubChart(season, club.id);
      failureStreak = 0;
      const shooterIndex = column(set, "TEAM_ID");
      const homeIndex = column(set, "HTM");
      const awayIndex = column(set, "VTM");
      const zoneIndex = column(set, "SHOT_ZONE_BASIC");
      const madeIndex = column(set, "SHOT_MADE_FLAG");
      if (zoneIndex < 0 || madeIndex < 0) {
        throw new Error(
          `no shot zone columns · headers: ${set.headers.join(", ")}`,
        );
      }
      if (shooterIndex < 0 || homeIndex < 0 || awayIndex < 0) {
        throw new Error(
          `no TEAM_ID/HTM/VTM columns · headers: ${set.headers.join(", ")}`,
        );
      }
      let shots = 0;
      for (const row of set.rowSet) {
        const zone = ZONE_OF[text(set, row, zoneIndex)];
        if (!zone) continue;
        const shooter = abbrById.get(text(set, row, shooterIndex));
        const home = appAbbr(text(set, row, homeIndex));
        const away = appAbbr(text(set, row, awayIndex));
        if (!shooter || !home || !away) continue;
        const defense = shooter === home ? away : home;
        let counts = allowed.get(defense);
        if (!counts) {
          counts = {};
          allowed.set(defense, counts);
        }
        const bucket = (counts[zone] ??= {
          fgm: 0,
          fga: 0,
        });
        bucket.fga += 1;
        if (num(row, madeIndex) === 1) bucket.fgm += 1;
        shots += 1;
      }
      console.log(`${shots} shot(s) faced`);
    } catch (error) {
      failureStreak += 1;
      console.log(
        `failed · ${error instanceof Error ? error.message : String(error)}`,
      );
      if (failureStreak >= 5) {
        console.log("stopped after five failed charts in a row");
        break;
      }
    }
  }
  return allowed;
}

/** What each defense gives up by zone, ranked 1 = lowest percentage allowed. */
const defenses: ShotProfileFile["defenses"] = {};

if (teams.length) {
  console.log(
    `\nDefensive shot locations · all ${teams.length} teams, one request`,
  );
  const allowed = new Map<string, Record<string, Counts>>();

  // A refused first request is usually a flagged session, so the same table
  // gets one more try from a clean one before the section gives up.
  let defensive: ResultSet | null = null;
  for (let attempt = 1; attempt <= 2 && !defensive; attempt += 1) {
    try {
      const params = new URLSearchParams({
        ...layoutParams("Opponent"),
        Season: season,
      });
      defensive = await fetchSet(
        `${TEAM_LOCATIONS_ENDPOINT}?${params.toString()}`,
        "leaguedashteamshotlocations",
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.log(`attempt ${attempt} failed · ${reason}`);
      if (attempt === 1) {
        resetImpit();
        await sleep(5_000);
      }
    }
  }

  if (!defensive) {
    console.log(
      "No defensive table answered, so each club's own shot chart is read for what it gave up instead …",
    );
    for (const [abbr, counts] of await chartDefenses()) {
      allowed.set(abbr, counts);
    }
    console.log(`${allowed.size} teams with shots faced`);
  } else {
    const abbrByNba = new Map(
      [...(await nbaTeamIds(season))].map(([abbr, id]) => [id, abbr]),
    );
    let rows = 0;
    for (const row of layoutRows(defensive)) {
      rows += 1;
      const abbr = clubAbbr(row, abbrByNba, teams);
      if (!abbr) continue;
      const fga = Object.values(row.counts).reduce(
        (sum, zone) => sum + zone.fga,
        0,
      );
      if (!fga) continue;
      allowed.set(abbr, row.counts);
    }
    console.log(`${allowed.size} teams with shots faced`);
    if (!allowed.size) {
      console.log(
        `none of the ${rows} row(s) matched a club · headers: ${defensive.headers.join(", ")}`,
      );
    }
  }

  const zones = new Set<string>([...Object.values(ZONE_OF), "short"]);
  for (const zone of zones) {
    const ranked = [...allowed.entries()]
      .map(([abbr, counts]) => {
        const value =
          zone === "short"
            ? SHORT_ZONES.reduce(
                (sum, key) => ({
                  fgm: sum.fgm + (counts[key]?.fgm ?? 0),
                  fga: sum.fga + (counts[key]?.fga ?? 0),
                }),
                { fgm: 0, fga: 0 },
              )
            : counts[zone];
        if (!value?.fga) return null;
        return { abbr, fgPct: value.fgm / value.fga };
      })
      .filter(
        (entry): entry is { abbr: string; fgPct: number } => entry !== null,
      )
      .sort((a, b) => a.fgPct - b.fgPct);

    for (const [rank, entry] of ranked.entries()) {
      (defenses[entry.abbr] ??= {})[zone] = {
        fgPct: Math.round(entry.fgPct * 1000) / 1000,
        rank: rank + 1,
      };
    }
  }

  if (!Object.keys(defenses).length) {
    console.log(
      "\nNo opponent-zone ranks were written, so the Shooting zones column stays N/A.",
    );
  }

  /**
   * Catch-and-shoot and pull-up, defended: the opponent shooting dashboard
   * splits every club's shots faced by shot range, and two of its ranges are
   * the exact pair the shot-type tiles name. One request per range, 30 rows
   * each, Totals so the percentage is made here rather than trusted. This is
   * the real number, not the play-type stand-in those tiles used before.
   */
  // The dashboard's own spellings. `Pullup` is not one of them, so that range
  // came back rejected and its tile kept the play-type stand-in; `Pullups` is
  // the value the endpoint answers.
  const SHOT_TYPE_RANGES: Array<[range: string, key: string]> = [
    ["Catch and Shoot", "catchShoot"],
    ["Pullups", "pullUp"],
  ];

  console.log("\nDefensive shot types · what each club allows");
  for (const [range, key] of SHOT_TYPE_RANGES) {
    process.stdout.write(`${range} … `);
    try {
      const params = new URLSearchParams({
        CloseDefDistRange: "",
        Conference: "",
        DateFrom: "",
        DateTo: "",
        Division: "",
        DribbleRange: "",
        GameSegment: "",
        GeneralRange: range,
        LastNGames: "0",
        LeagueID: "00",
        Location: "",
        Month: "0",
        OpponentTeamID: "0",
        Outcome: "",
        PORound: "0",
        PerMode: "Totals",
        Period: "0",
        Season: season,
        SeasonSegment: "",
        SeasonType: "Regular Season",
        ShotClockRange: "",
        ShotDistRange: "",
        TeamID: "0",
        TouchTimeRange: "",
        VsConference: "",
        VsDivision: "",
      });
      const set = await fetchSet(
        `${OPP_SHOT_ENDPOINT}?${params.toString()}`,
        `leaguedashoppptshot · ${range}`,
      );
      const abbrIndex = column(set, "TEAM_ABBREVIATION");
      const madeIndex = column(set, "FGM");
      const attemptIndex = column(set, "FGA");
      if (abbrIndex < 0 || madeIndex < 0 || attemptIndex < 0) {
        throw new Error(`no FGM/FGA · headers: ${set.headers.join(", ")}`);
      }
      const ranked: Array<{ abbr: string; fgPct: number }> = [];
      for (const row of set.rowSet) {
        const abbr = appAbbr(text(set, row, abbrIndex));
        const attempts = num(row, attemptIndex);
        if (!abbr || !attempts) continue;
        ranked.push({ abbr, fgPct: num(row, madeIndex) / attempts });
      }
      ranked.sort((a, b) => a.fgPct - b.fgPct);
      for (const [rank, entry] of ranked.entries()) {
        (defenses[entry.abbr] ??= {})[key] = {
          fgPct: Math.round(entry.fgPct * 1000) / 1000,
          rank: rank + 1,
        };
      }
      console.log(`${ranked.length} team(s)`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.log(`failed · ${reason}`);
    }
    await sleep(700);
  }
} else {
  console.log(
    "\nNo teams in src/data/dvp.json, so the opponent-zone ranks were skipped.",
  );
}

/**
 * Catch-and-shoot and pull-up splits: the only shot types the feed tracks.
 * The measure names are the endpoint's own, and `PullUpShot` is the one that
 * answers — `PullUp` is rejected outright, so that tile never had a chance.
 */
const SHOT_TYPES: Array<[string, string, string]> = [
  ["CatchShoot", "catchShoot", "Catch and Shoot"],
  ["PullUpShot", "pullUp", "Pullups"],
];

/**
 * The tracking table prefixes every column with its measure — `CATCH_SHOOT_FGA`,
 * `PULL_UP_FG_PCT` — so asking for a plain `FGA` or `FG_PCT` never matches and
 * both tiles used to fail with "no FG_PCT" even though the request answered.
 * The suffix match takes the prefixed columns and still works if the league
 * ever drops the prefix; the three-point columns are a different measure and
 * never end the name that way, so they cannot be picked by mistake.
 */
function measureColumn(set: ResultSet, suffix: string): number {
  const exact = set.headers.indexOf(suffix);
  if (exact >= 0) return exact;
  return set.headers.findIndex((header) => header.endsWith(`_${suffix}`));
}

/**
 * One shot type, whichever endpoint will answer it. The tracking feed splits
 * catch-and-shoot and pull-up attempts per player, and it turns both measures
 * away with a 400 — it wants `PlayerOrTeam=Player`, not `P` — so the league's
 * shot table is asked for the same range instead. Both answers carry
 * `PLAYER_ID`, `PLAYER_NAME`, `FGA` and `FG_PCT`, so one reader takes either.
 */
async function shotTypeSet(measure: string, range: string): Promise<ResultSet> {
  const tracking = new URLSearchParams({
    DateFrom: "",
    DateTo: "",
    GameScope: "",
    GameSegment: "",
    LastNGames: "0",
    LeagueID: "00",
    Location: "",
    Month: "0",
    OpponentTeamID: "0",
    Outcome: "",
    PerMode: "PerGame",
    Period: "0",
    PlayerOrTeam: "Player",
    PtMeasureType: measure,
    Season: season,
    SeasonSegment: "",
    SeasonType: "Regular Season",
    TeamID: "0",
    VsConference: "",
    VsDivision: "",
  });
  try {
    return await fetchSet(`${TYPES_ENDPOINT}?${tracking.toString()}`, measure);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.log(`\ntracking feed refused (${reason}), asking the shot table`);
  }
  const shotTable = new URLSearchParams({
    GeneralRange: range,
    LeagueID: "00",
    PerMode: "PerGame",
    Season: season,
    SeasonType: "Regular Season",
    TeamID: "0",
  });
  return fetchSet(
    `${SHOT_TABLE_ENDPOINT}?${shotTable.toString()}`,
    `${measure} shot table`,
  );
}

// This banner names the build, so an old checkout is easy to spot: a run that
// does not print "every league row" is not this version of the script.
console.log(
  "\nShot types · tracking feed · every league row stored by its league id",
);
for (const [measure, key, range] of SHOT_TYPES) {
  process.stdout.write(`${measure} … `);
  try {
    const set = await shotTypeSet(measure, range);
    const nameIndex = column(set, "PLAYER_NAME");
    // The shot table names a player's club `PLAYER_LAST_TEAM_ABBREVIATION` and
    // has no plain `TEAM_ABBREVIATION`, so reading only the short name left the
    // club empty and a name shared by two players could not be split.
    const teamIndex = column(
      set,
      "TEAM_ABBREVIATION",
      "PLAYER_LAST_TEAM_ABBREVIATION",
    );
    const idIndex = column(set, "PLAYER_ID");
    const fgaIndex = measureColumn(set, "FGA");
    const pctIndex = measureColumn(set, "FG_PCT");
    if (fgaIndex < 0 || pctIndex < 0) {
      throw new Error(`no FGA/FG_PCT · headers: ${set.headers.join(", ")}`);
    }

    if (idIndex < 0) {
      console.log("(no PLAYER_ID column — matching by name)");
    }
    let matched = 0;
    /** Board players whose page can read this line without a name match. */
    let onBoard = 0;
    for (const row of set.rowSet) {
      const nbaId = text(set, row, idIndex);
      const name = text(set, row, nameIndex);
      const teamAbbr = appAbbr(text(set, row, teamIndex));
      // Every row is stored under its league (NBA) id, whether or not the
      // player is on tonight's board or the zone section wrote him. Keeping
      // only board and zone-section players dropped every other league player,
      // so a full 498-row answer reported only 109 matched rows.
      const boardId = pickByName(boardByName, name, teamAbbr);
      const playerId = nbaId || boardId;
      if (!playerId) continue;
      // Alias a board player to this league id even when he has no zone line,
      // so his profile finds the split by id, not only by name.
      if (nbaId && boardId) {
        boardIdByNba.set(nbaId, boardId);
        boardIds[nbaId] = boardId;
        onBoard += 1;
      }
      const line: ShotTypeLine = {
        fga: Math.round(num(row, fgaIndex) * 10) / 10,
        fgPct: Math.round(num(row, pctIndex) * 1000) / 1000,
      };
      const bucket = (players[playerId] ??= { zones: {} });
      bucket.name ??= name;
      bucket.teamAbbr ??= teamAbbr;
      (bucket.types ??= {})[key] = line;
      matched += 1;
    }
    console.log(
      `${matched} row(s) stored of ${set.rowSet.length} · ${onBoard} on tonight's board`,
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.log(`failed · ${reason}`);
  }
}

if (!Object.values(players).some((player) => player.types)) {
  console.log(
    "\nNo catch-and-shoot or pull-up splits were written, so those two tiles stay empty.",
  );
}

if (!Object.keys(players).length) {
  console.log(
    "\nNothing came back, so public/shot-profile.json was left untouched — nothing empty to commit.",
  );
  process.exit(1);
}

// A partial run must not shrink the snapshot: carry forward players and ids
// from the same season that today's run did not return.
try {
  const prior = JSON.parse(await readFile(OUT_FILE, "utf8")) as ShotProfileFile;
  if (prior.meta?.season === season) {
    for (const [id, line] of Object.entries(prior.players ?? {})) {
      if (!players[id]) players[id] = line;
    }
    for (const [nbaId, boardId] of Object.entries(prior.meta.boardIds ?? {})) {
      if (!boardIds[nbaId]) boardIds[nbaId] = boardId;
    }
  }
} catch {
  // No earlier snapshot to merge.
}

const output: ShotProfileFile = {
  meta: {
    generatedAt: new Date().toISOString(),
    season,
    zones: ["rim", "paint", "mid", "leftCorner3", "rightCorner3", "arc3"],
    source:
      "stats.nba.com leaguedashplayershotlocations (Base) + leaguedashteamshotlocations (Opponent) + leaguedashoppptshot (Catch and Shoot, Pullups) + leaguedashptstats or leaguedashplayerptshot (CatchShoot, PullUpShot), falling back to shotchartdetail (FGA) per club, whose HTM/VTM name the defense",
    boardIds,
  },
  players,
  defenses,
};

await mkdir(path.dirname(OUT_FILE), { recursive: true });
await writeFile(OUT_FILE, `${JSON.stringify(output)}\n`);

const size = (JSON.stringify(output).length / 1024).toFixed(0);
console.log(
  `\nWrote public/shot-profile.json · ${Object.keys(players).length} players · ${Object.keys(defenses).length} defenses · ${size} KB`,
);

const boardMatched = Object.keys(boardIds).length;
if (boardMatched) {
  console.log(
    `\n${boardMatched} player(s) also answer to their league (NBA) id.`,
  );
}

// Coverage check against tonight's board: every player should have a panel.
const boardPlayers = new Map<string, { name: string; teamAbbr: string }>();
for (const row of board.rows) {
  if (!boardPlayers.has(row.playerId)) {
    boardPlayers.set(row.playerId, { name: row.name, teamAbbr: row.teamAbbr });
  }
}
const aliasByBoard = new Map<string, string>();
for (const [nbaId, boardId] of Object.entries(boardIds)) {
  aliasByBoard.set(boardId, nbaId);
}
function playerLine(playerId: string, name: string, teamAbbr: string) {
  const direct = players[playerId];
  if (direct) return direct;
  const alias = aliasByBoard.get(playerId);
  if (alias && players[alias]) return players[alias];
  const key = nameKey(name);
  const matches = Object.values(players).filter(
    (line) => line.name && nameKey(line.name) === key,
  );
  if (matches.length === 1) return matches[0];
  return matches.find((line) => line.teamAbbr === teamAbbr);
}
const missingZones: string[] = [];
const missingTypes: string[] = [];
for (const [playerId, player] of boardPlayers) {
  const line = playerLine(playerId, player.name, player.teamAbbr);
  if (!line) missingZones.push(`${player.name} (${player.teamAbbr})`);
  else if (!line.types || !Object.keys(line.types).length) {
    missingTypes.push(`${player.name} (${player.teamAbbr})`);
  }
}
console.log(
  `\nBoard coverage: ${boardPlayers.size - missingZones.length}/${boardPlayers.size} players have shot zones, ${boardPlayers.size - missingTypes.length}/${boardPlayers.size} have shot types.`,
);
if (missingZones.length) {
  console.log(
    `Missing shot zones: ${missingZones.slice(0, 15).join(", ")}${missingZones.length > 15 ? " …" : ""}`,
  );
}
if (missingTypes.length) {
  console.log(
    `Missing shot types: ${missingTypes.slice(0, 15).join(", ")}${missingTypes.length > 15 ? " …" : ""}`,
  );
}

console.log(
  '\nNext: git add public/shot-profile.json && git commit -m "Add shot zones and shot types" && git push',
);
