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
 * request per player in `src/data/dvp.json`'s rotation, board players first, and
 * writes every row under the board's own id — DvP already uses those ids, so all
 * ~290 profiles fill even while the league-wide path is down. The NBA ids the
 * fallback needs come from a Synergy play-type table, the one stats.nba.com
 * endpoint that kept answering when the league-wide tables were reset. Budget
 * around ten minutes for that path, and expect the failure-streak guard to stop
 * it early if stats.nba.com starts refusing the per-player charts too.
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
const TYPES_ENDPOINT = "https://stats.nba.com/stats/leaguedashptstats";
const OUT_FILE = path.resolve("public/shot-profile.json");
const BOARD_FILE = path.resolve("src/data/hit-rate.json");
const DVP_FILE = path.resolve("src/data/dvp.json");

/** stats.nba.com's basic zones, folded onto the five the panel shows. */
const ZONE_OF: Record<string, string> = {
  "Restricted Area": "rim",
  "In The Paint (Non-RA)": "paint",
  "Mid-Range": "mid",
  "Left Corner 3": "corner3",
  "Right Corner 3": "corner3",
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

const HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  Referer: "https://www.nba.com/",
  Origin: "https://www.nba.com",
  Accept: "application/json",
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
    groups.reduce((best, group) => (group.length > best.length ? group : best), [])
  );
}

function firstSet(body: unknown, via: string): ResultSet {
  const set = (
    body as { resultSets?: Array<{ headers?: unknown; rowSet?: unknown }> }
  ).resultSets?.[0];
  const headers = columnNames(set?.headers);
  if (!headers.length || !Array.isArray(set?.rowSet)) {
    throw new Error(`no resultSets (${via})`);
  }
  return { headers, rowSet: set.rowSet as Row[] };
}

let impitClient: { fetch: (url: string, init?: never) => Promise<unknown> } | null;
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
    const { Impit } = await import("impit");
    impitClient = new Impit({ browser: "chrome" }) as unknown as {
      fetch: (url: string, init?: never) => Promise<unknown>;
    };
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
    ...Object.entries(HEADERS).flatMap(([name, value]) => ["-H", `${name}: ${value}`]),
    url,
  ];
  const binaries = process.platform === "win32" ? ["curl.exe", "curl"] : ["curl"];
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
        if (/impit|native|binding|load/i.test(message)) {
          impitLoadError = message;
          errors.push("run `bun add impit` so the browser fingerprint is available");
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
function layoutParams(measureType: "Base" | "Opponent"): Record<string, string> {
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
  const start = set.headers.indexOf("FGM");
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

/** One season's shot chart for a single player — the fallback path only. */
async function shotChart(season: string, playerId: string): Promise<ResultSet> {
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
    PlayerID: playerId,
    PlayerPosition: "",
    Season: season,
    SeasonSegment: "",
    SeasonType: "Regular Season",
    TeamID: "0",
    VsConference: "",
    VsDivision: "",
  });
  return fetchSet(`${SHOT_ENDPOINT}?${params.toString()}`, "shotchartdetail");
}

/** Folds a shot chart's rows onto the five zones, plus the under-ten-feet total. */
function countsByZone(set: ResultSet): Record<string, Counts> {
  const zoneIndex = column(set, "SHOT_ZONE_BASIC");
  const madeIndex = column(set, "SHOT_MADE_FLAG");
  if (zoneIndex < 0 || madeIndex < 0) {
    throw new Error(
      `shot chart is missing SHOT_ZONE_BASIC or SHOT_MADE_FLAG · headers: ${set.headers.join(", ")}`,
    );
  }

  const counts: Record<string, Counts> = {};
  for (const row of set.rowSet) {
    const zone = ZONE_OF[text(set, row, zoneIndex)];
    if (!zone) continue;
    const bucket = (counts[zone] ??= { fgm: 0, fga: 0 });
    bucket.fga += 1;
    if (num(row, madeIndex) === 1) bucket.fgm += 1;
  }
  return counts;
}

function withShares(counts: Record<string, Counts>): Record<string, ShotZoneLine> {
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
    (sum, zone) => ({ fgm: sum.fgm + (counts[zone]?.fgm ?? 0), fga: sum.fga + (counts[zone]?.fga ?? 0) }),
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
const boardByName = new Map<string, Array<{ playerId: string; teamAbbr: string }>>();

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

for (const row of board.rows) rememberBoard(row.name, row.playerId, row.teamAbbr);

/**
 * DvP's player ids are the board's own (ESPN) ids, so its rotation is what the
 * fallback widens to, and its teams are what the opponent-zone ranks key on.
 */
const { teams, roster } = await (async () => {
  try {
    const dvp = JSON.parse(await readFile(DVP_FILE, "utf8")) as {
      teams?: Array<{ id: string; abbr: string }>;
      lineups?: Record<string, Array<{ id: string; name: string }>>;
      bench?: Record<string, Array<{ id: string; name: string }>>;
    };
    const teamList = dvp.teams ?? [];
    const abbrById = new Map(teamList.map((team) => [team.id, team.abbr]));
    const roster = [
      ...Object.entries(dvp.lineups ?? {}),
      ...Object.entries(dvp.bench ?? {}),
    ].flatMap(([teamId, list]) =>
      list.map((player) => ({
        playerId: player.id,
        name: player.name,
        teamAbbr: abbrById.get(teamId) ?? "",
      })),
    );
    return { teams: teamList, roster };
  } catch {
    return { teams: [], roster: [] };
  }
})();

const players: ShotProfileFile["players"] = {};
/** Board id (ESPN) by NBA id, so a league table row finds its board entry. */
const boardIdByNba = new Map<string, string>();
/** NBA id → board id, written into meta so the app can still ask by ESPN id. */
const boardIds: Record<string, string> = {};
const missed: string[] = [];

/**
 * The whole league in one request. The table is keyed by NBA player id, so every
 * board player it contains is also mapped to the ESPN id the board uses.
 */
console.log("Player shot locations · every player in the league, one request");

// A refused first request is often a flagged session rather than a permanent
// block, so the table gets one more try from a clean session before the run
// falls back to the far slower per-player charts.
let layout: LayoutRow[] | null = null;
for (let attempt = 1; attempt <= 2 && !layout; attempt += 1) {
  try {
    const params = new URLSearchParams({ ...layoutParams("Base"), Season: season });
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
    if (!zones.rim && !zones.arc3 && !zones.mid) continue;
    players[row.id] = { zones };
    if (!row.name || !row.id) continue;
    const boardId = pickByName(boardByName, row.name, row.teamAbbr);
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
  console.log("Falling back to one shot chart per player in the league …");

  /** NBA stats ids by normalised name, for the fallback's per-player charts. */
  const nbaByName = new Map<string, Array<{ playerId: string; teamAbbr: string }>>();
  const ROSTER_SOURCES: Array<{
    label: string;
    endpoint: string;
    params: Record<string, string>;
    idHeaders: string[];
    nameHeaders: string[];
  }> = [
    // The Synergy table is listed first because it is the endpoint that kept
    // answering while every leaguedash table and the player index were reset,
    // so the fallback usually finds every id in a single request.
    {
      label: "synergyplaytypes",
      endpoint: "https://stats.nba.com/stats/synergyplaytypes",
      params: {
        LeagueID: "00",
        PerMode: "PerGame",
        PlayType: "Transition",
        PlayerOrTeam: "P",
        Season: season,
        SeasonType: "Regular Season",
        SeasonYear: season.slice(0, 4),
        TypeGrouping: "offensive",
      },
      idHeaders: ["PLAYER_ID"],
      nameHeaders: ["PLAYER_NAME"],
    },
    {
      label: "leaguedashplayerstats",
      endpoint: "https://stats.nba.com/stats/leaguedashplayerstats",
      params: {
        LeagueID: "00",
        PerMode: "Totals",
        MeasureType: "Base",
        PlusMinus: "N",
        PaceAdjust: "N",
        Rank: "N",
        Season: season,
        SeasonType: "Regular Season",
        PlayerOrTeam: "P",
        TeamID: "0",
        Month: "0",
        Period: "0",
        LastNGames: "0",
        OpponentTeamID: "0",
      },
      idHeaders: ["PLAYER_ID"],
      nameHeaders: ["PLAYER_NAME"],
    },
    {
      label: "commonallplayers",
      endpoint: "https://stats.nba.com/stats/commonallplayers",
      params: { LeagueID: "00", Season: season, IsOnlyCurrentSeason: "1" },
      idHeaders: ["PERSON_ID"],
      nameHeaders: ["DISPLAY_FIRST_LAST", "DISPLAY_LAST_COMMA_FIRST"],
    },
  ];

  for (const source of ROSTER_SOURCES) {
    process.stdout.write(`Player index · ${source.label} … `);
    try {
      const params = new URLSearchParams(source.params);
      const set = await fetchSet(`${source.endpoint}?${params.toString()}`, source.label);
      const idIndex = column(set, ...source.idHeaders);
      const nameIndex = column(set, ...source.nameHeaders);
      const teamIndex = column(set, "TEAM_ABBREVIATION");
      if (idIndex < 0 || nameIndex < 0) {
        throw new Error(`no player id or name · headers: ${set.headers.join(", ")}`);
      }
      for (const row of set.rowSet) {
        const name = text(set, row, nameIndex);
        const playerId = text(set, row, idIndex);
        if (!name || !playerId) continue;
        const key = nameKey(name);
        const list = nbaByName.get(key) ?? [];
        if (!list.some((entry) => entry.playerId === playerId)) {
          list.push({ playerId, teamAbbr: text(set, row, teamIndex) });
        }
        nbaByName.set(key, list);
      }
      console.log(`${set.rowSet.length} players`);
      break;
    } catch (rosterError) {
      console.log(
        `failed · ${rosterError instanceof Error ? rosterError.message : String(rosterError)}`,
      );
    }
  }

  /**
   * Tonight's board first — it carries tonight's team — then every other player
   * in the DvP rotation, so the fallback fills the whole league's profiles and
   * not just the 29 names on the slate.
   */
  const leaguePlayers = [
    ...board.rows.map((row) => ({
      playerId: row.playerId,
      name: row.name,
      teamAbbr: row.teamAbbr,
    })),
    ...roster,
  ].filter(
    (player, index, all) =>
      all.findIndex((other) => other.playerId === player.playerId) === index,
  );

  /** A run of failures means a block, not a bad player: stop early instead. */
  const FAILURE_STREAK_LIMIT = 5;
  let failureStreak = 0;

  for (const [index, player] of leaguePlayers.entries()) {
    const playerId = player.playerId;
    process.stdout.write(
      `[${index + 1}/${leaguePlayers.length}] ${player.name} … `,
    );
    const nbaId = pickByName(nbaByName, player.name, player.teamAbbr);
    if (!nbaId) {
      missed.push(player.name);
      console.log("no NBA id");
      continue;
    }
    boardIdByNba.set(nbaId, playerId);
    boardIds[nbaId] = playerId;
    try {
      const set = await shotChart(season, nbaId);
      failureStreak = 0;
      const zones = withShares(countsByZone(set));
      if (!zones.arc3 && !zones.rim && !zones.mid) {
        console.log("no shots");
        continue;
      }
      players[playerId] = { zones };
      console.log(`${zones.rim?.fga ?? 0} rim / ${zones.arc3?.fga ?? 0} arc attempts`);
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
}

/** What each defense gives up by zone, ranked 1 = lowest percentage allowed. */
const defenses: ShotProfileFile["defenses"] = {};

if (teams.length) {
  console.log(`\nDefensive shot locations · all ${teams.length} teams, one request`);
  const allowed = new Map<string, Record<string, Counts>>();

  try {
    const abbrById = new Map(teams.map((team) => [team.id, team.abbr]));
    const params = new URLSearchParams({ ...layoutParams("Opponent"), Season: season });
    const set = await fetchSet(
      `${TEAM_LOCATIONS_ENDPOINT}?${params.toString()}`,
      "leaguedashteamshotlocations",
    );
    for (const row of layoutRows(set)) {
      const abbr =
        abbrById.get(row.id) ??
        teams.find((team) => team.abbr === row.teamAbbr)?.abbr;
      if (!abbr) continue;
      const fga = Object.values(row.counts).reduce((sum, zone) => sum + zone.fga, 0);
      if (!fga) continue;
      allowed.set(abbr, row.counts);
    }
    console.log(`${allowed.size} teams with shots faced`);
  } catch (error) {
    console.log(
      `failed · ${error instanceof Error ? error.message : String(error)}`,
    );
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
      .filter((entry): entry is { abbr: string; fgPct: number } => entry !== null)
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
const SHOT_TYPES: Array<[string, string]> = [
  ["CatchShoot", "catchShoot"],
  ["PullUpShot", "pullUp"],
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

console.log("\nShot types · tracking feed");
for (const [measure, key] of SHOT_TYPES) {
  process.stdout.write(`${measure} … `);
  try {
    // The same blank filters the league-wide shot-location tables take, which
    // is the shape of the request that already answers.
    const params = new URLSearchParams({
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
      PlayerOrTeam: "P",
      PtMeasureType: measure,
      Season: season,
      SeasonSegment: "",
      SeasonType: "Regular Season",
      TeamID: "0",
      VsConference: "",
      VsDivision: "",
    });
    const set = await fetchSet(`${TYPES_ENDPOINT}?${params.toString()}`, measure);
    const nameIndex = column(set, "PLAYER_NAME");
    const teamIndex = column(set, "TEAM_ABBREVIATION");
    const idIndex = column(set, "PLAYER_ID");
    const fgaIndex = measureColumn(set, "FGA");
    const pctIndex = measureColumn(set, "FG_PCT");
    if (fgaIndex < 0 || pctIndex < 0) {
      throw new Error(`no FGA/FG_PCT · headers: ${set.headers.join(", ")}`);
    }

    let matched = 0;
    for (const row of set.rowSet) {
      const nbaId = text(set, row, idIndex);
      // The league table is keyed by NBA id; a fallback run is keyed by board id.
      const playerId =
        nbaId && players[nbaId]
          ? nbaId
          : (boardIdByNba.get(nbaId) ??
            pickByName(
              boardByName,
              text(set, row, nameIndex),
              text(set, row, teamIndex),
            ));
      if (!playerId) continue;
      const line: ShotTypeLine = {
        fga: Math.round(num(row, fgaIndex) * 10) / 10,
        fgPct: Math.round(num(row, pctIndex) * 1000) / 1000,
      };
      const bucket = (players[playerId] ??= { zones: {} });
      (bucket.types ??= {})[key] = line;
      matched += 1;
    }
    console.log(`${matched} players`);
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
  if (missed.length) {
    console.log(
      `\n${missed.length} board player(s) had no NBA id: ${missed.slice(0, 10).join(", ")}${missed.length > 10 ? " …" : ""}.`,
    );
  }
  console.log(
    "\nNothing came back, so public/shot-profile.json was left untouched — nothing empty to commit.",
  );
  process.exit(1);
}

const output: ShotProfileFile = {
  meta: {
    generatedAt: new Date().toISOString(),
    season,
    zones: ["rim", "paint", "mid", "corner3", "arc3"],
    source:
      "stats.nba.com leaguedashplayershotlocations (Base) + leaguedashteamshotlocations (Opponent) + leaguedashptstats (CatchShoot, PullUpShot), falling back to shotchartdetail (FGA) per player",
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

if (missed.length) {
  console.log(
    `\n${missed.length} player(s) were not in the NBA player index: ${missed.join(", ")}.`,
  );
}

const boardMatched = Object.keys(boardIds).length;
if (boardMatched) {
  console.log(
    `\n${boardMatched} player(s) also answer to their league (NBA) id.`,
  );
}

console.log(
  '\nNext: git add public/shot-profile.json && git commit -m "Add shot zones and shot types" && git push',
);
