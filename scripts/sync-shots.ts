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
 * These are season snapshots, not per-game rows, so a weekly run is plenty.
 * Expect roughly 90 requests: one shot chart per player on the board, one per
 * defense, and two league-wide shot-type pulls. They are paced about a second
 * apart because stats.nba.com starts answering HTTP 500 once a burst gets long.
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

interface ResultSet {
  headers: string[];
  rowSet: Array<Array<string | number | null>>;
}

/** Raw makes and attempts per zone, before the shares and percentages. */
interface Counts {
  fgm: number;
  fga: number;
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

function firstSet(body: unknown, via: string): ResultSet {
  const set = (body as { resultSets?: ResultSet[] }).resultSets?.[0];
  if (!set?.headers?.length) throw new Error(`no resultSets (${via})`);
  return set;
}

let impitClient: { fetch: (url: string, init?: never) => Promise<unknown> } | null;
let impitLoadError: string | undefined;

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

function text(
  set: ResultSet,
  row: Array<string | number | null>,
  index: number,
): string {
  const value = index >= 0 ? row[index] : null;
  return value === null || value === undefined ? "" : String(value).trim();
}

function num(row: Array<string | number | null>, index: number): number {
  const value = index >= 0 ? row[index] : null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** One season's shot chart: a player's, or every shot taken against a team. */
async function shotChart(
  season: string,
  filter: { playerId?: string; opponentTeamId?: string },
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
    OpponentTeamID: filter.opponentTeamId ?? "0",
    Outcome: "",
    Period: "0",
    PlayerID: filter.playerId ?? "0",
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

const board = JSON.parse(await readFile(BOARD_FILE, "utf8")) as HitRateBoard;
const season = board.meta.season;

const teams = await (async () => {
  try {
    const dvp = JSON.parse(await readFile(DVP_FILE, "utf8")) as {
      teams?: Array<{ id: string; abbr: string }>;
    };
    return dvp.teams ?? [];
  } catch {
    return [];
  }
})();

/**
 * NBA stats ids by normalised name. The board's player ids come from ESPN, so
 * they must never reach stats.nba.com: a shot chart asked for ESPN's id for
 * Haliburton answers with an empty set, not an error.
 */
const nbaByName = new Map<string, Array<{ playerId: string; teamAbbr: string }>>();

function rememberNba(name: string, playerId: string, teamAbbr: string): void {
  if (!name || !playerId) return;
  const key = nameKey(name);
  const list = nbaByName.get(key) ?? [];
  if (!list.some((entry) => entry.playerId === playerId)) {
    list.push({ playerId, teamAbbr });
  }
  nbaByName.set(key, list);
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

const ROSTER_SOURCES: Array<{
  label: string;
  endpoint: string;
  params: Record<string, string>;
  idHeaders: string[];
  nameHeaders: string[];
}> = [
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

let rosterError: string | undefined;
for (const source of ROSTER_SOURCES) {
  process.stdout.write(`Player index · ${source.label} … `);
  try {
    const params = new URLSearchParams(source.params);
    const set = await fetchSet(
      `${source.endpoint}?${params.toString()}`,
      source.label,
    );
    const idIndex = column(set, ...source.idHeaders);
    const nameIndex = column(set, ...source.nameHeaders);
    const teamIndex = column(set, "TEAM_ABBREVIATION");
    if (idIndex < 0 || nameIndex < 0) {
      throw new Error(`no player id or name · headers: ${set.headers.join(", ")}`);
    }
    for (const row of set.rowSet) {
      rememberNba(
        text(set, row, nameIndex),
        text(set, row, idIndex),
        text(set, row, teamIndex),
      );
    }
    console.log(`${set.rowSet.length} players`);
    rosterError = undefined;
    break;
  } catch (error) {
    rosterError = error instanceof Error ? error.message : String(error);
    console.log(`failed · ${rosterError}`);
  }
}

if (!nbaByName.size) {
  console.log(
    `\nCould not load the NBA player index (${rosterError ?? "empty"}), and every shot chart\nneeds an NBA player id. Nothing was written.`,
  );
  process.exit(1);
}

/** The slate's own names, so the tracking feed still lands on the board's id. */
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

for (const row of board.rows) rememberBoard(row.name, row.playerId, row.teamAbbr);

/** Board id (ESPN) by NBA id, so both feeds write the same key. */
const boardIdByNba = new Map<string, string>();

function matchPlayer(
  name: string,
  teamAbbr: string,
  nbaId: string | null,
): string | null {
  if (nbaId) {
    const mapped = boardIdByNba.get(nbaId);
    if (mapped) return mapped;
  }
  return pickByName(boardByName, name, teamAbbr);
}

const players: ShotProfileFile["players"] = {};
const failed: string[] = [];
const missed: string[] = [];

/** Tonight's board, one shot chart per player, newest props first. */
const boardPlayers = [
  ...new Map(
    board.rows.map((row) => [
      row.playerId,
      { name: row.name, teamAbbr: row.teamAbbr },
    ]),
  ).entries(),
];

console.log(`Shot charts · ${boardPlayers.length} players on the board`);

/** A run of failures means a block, not a bad player: stop early instead. */
const FAILURE_STREAK_LIMIT = 5;
let failureStreak = 0;

for (const [index, [playerId, player]] of boardPlayers.entries()) {
  process.stdout.write(
    `[${index + 1}/${boardPlayers.length}] ${player.name} … `,
  );
  const nbaId = pickByName(nbaByName, player.name, player.teamAbbr);
  if (!nbaId) {
    missed.push(player.name);
    console.log("no NBA id");
    continue;
  }
  boardIdByNba.set(nbaId, playerId);
  try {
    const set = await shotChart(season, { playerId: nbaId });
    failureStreak = 0;
    const zones = withShares(countsByZone(set));
    if (!zones.arc3 && !zones.rim && !zones.mid) {
      console.log("no shots");
      continue;
    }
    players[playerId] = { zones };
    console.log(`${zones.rim?.fga ?? 0} rim / ${zones.arc3?.fga ?? 0} arc attempts`);
  } catch (error) {
    failed.push(player.name);
    failureStreak += 1;
    const reason = error instanceof Error ? error.message : String(error);
    console.log(`failed · ${reason}`);
    if (
      /403|Access Denied/i.test(reason) ||
      failureStreak >= FAILURE_STREAK_LIMIT
    ) {
      console.log(
        `\nstats.nba.com stopped answering after ${failureStreak} failed call(s) in a row:\nit throttles long runs and only answers home connections. Turn off any VPN and\nrun \`bun run sync:shots\` again — it now paces each call and retries it.`,
      );
      break;
    }
  }
}

if (!Object.keys(players).length) {
  if (missed.length) {
    console.log(
      `\n${missed.length} board player(s) had no NBA id: ${missed.slice(0, 10).join(", ")}${missed.length > 10 ? " …" : ""}.`,
    );
  }
  if (!failed.length) {
    console.log(
      "\nEvery shot chart came back empty. That is the signature of player ids that do\nnot exist on stats.nba.com — nothing was written.",
    );
  }
  console.log(
    "\nNothing came back, so public/shot-profile.json was left untouched — nothing empty to commit.",
  );
  process.exit(1);
}

/** What each defense gives up by zone, ranked 1 = lowest percentage allowed. */
const defenses: ShotProfileFile["defenses"] = {};

if (teams.length) {
  console.log(`\nDefensive shot charts · ${teams.length} teams`);
  const allowed = new Map<string, Record<string, Counts>>();
  const empty: string[] = [];
  const broken: string[] = [];
  let defensiveStreak = 0;

  for (const [index, team] of teams.entries()) {
    process.stdout.write(`[${index + 1}/${teams.length}] ${team.abbr} … `);
    try {
      const set = await shotChart(season, { opponentTeamId: team.id });
      const counts = countsByZone(set);
      const fga = Object.values(counts).reduce((sum, zone) => sum + zone.fga, 0);
      if (!fga) {
        empty.push(team.abbr);
        console.log("no shots");
        continue;
      }
      allowed.set(team.abbr, counts);
      defensiveStreak = 0;
      console.log(`${fga} attempts faced`);
    } catch (error) {
      broken.push(team.abbr);
      defensiveStreak += 1;
      const reason = error instanceof Error ? error.message : String(error);
      console.log(`failed · ${reason}`);
      if (defensiveStreak >= FAILURE_STREAK_LIMIT) {
        console.log(
          `\nstats.nba.com stopped answering; skipped the last ${teams.length - index - 1} defensive chart(s).`,
        );
        break;
      }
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
      .filter((entry): entry is { abbr: string; fgPct: number } => entry !== null)
      .sort((a, b) => a.fgPct - b.fgPct);

    for (const [rank, entry] of ranked.entries()) {
      ((defenses[entry.abbr] ??= {})[zone] = {
        fgPct: Math.round(entry.fgPct * 1000) / 1000,
        rank: rank + 1,
      });
    }
  }

  if (broken.length) {
    console.log(
      `\n${broken.length} defensive chart(s) failed: ${broken.join(", ")}.`,
    );
  }
  if (empty.length) {
    console.log(
      `\n${empty.length} defensive chart(s) came back with no shots: ${empty.join(", ")}.`,
    );
  }
  if (!Object.keys(defenses).length) {
    console.log(
      "\nNo opponent-zone ranks were written, so the Shooting zones column stays N/A.\nRun `bun run sync:shots` again — the script now paces and retries each call.",
    );
  }
} else {
  console.log(
    "\nNo teams in src/data/dvp.json, so the opponent-zone ranks were skipped.",
  );
}

/** Catch-and-shoot and pull-up splits: the only shot types the feed tracks. */
const SHOT_TYPES: Array<[string, string]> = [
  ["CatchShoot", "catchShoot"],
  ["PullUp", "pullUp"],
];

console.log("\nShot types · tracking feed");
for (const [measure, key] of SHOT_TYPES) {
  process.stdout.write(`${measure} … `);
  try {
    const params = new URLSearchParams({
      LeagueID: "00",
      PerMode: "PerGame",
      PlayerOrTeam: "P",
      PtMeasureType: measure,
      Season: season,
      SeasonType: "Regular Season",
      SeasonYear: season.slice(0, 4),
    });
    const set = await fetchSet(`${TYPES_ENDPOINT}?${params.toString()}`, measure);
    const nameIndex = column(set, "PLAYER_NAME");
    const teamIndex = column(set, "TEAM_ABBREVIATION");
    const idIndex = column(set, "PLAYER_ID");
    const fgaIndex = column(set, "FGA");
    const pctIndex = column(set, "FG_PCT");
    if (pctIndex < 0) {
      throw new Error(`no FG_PCT · headers: ${set.headers.join(", ")}`);
    }

    let matched = 0;
    for (const row of set.rowSet) {
      const playerId = matchPlayer(
        text(set, row, nameIndex),
        text(set, row, teamIndex),
        text(set, row, idIndex) || null,
      );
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

const output: ShotProfileFile = {
  meta: {
    generatedAt: new Date().toISOString(),
    season,
    zones: ["rim", "paint", "mid", "corner3", "arc3"],
    source: "stats.nba.com shotchartdetail (FGA) + leaguedashptstats (CatchShoot, PullUp)",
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

if (failed.length) {
  console.log(`\n${failed.length} player(s) failed: ${failed.join(", ")}. Run again to retry them.`);
  process.exit(1);
}

console.log(
  '\nNext: git add public/shot-profile.json && git commit -m "Add shot zones and shot types" && git push',
);
