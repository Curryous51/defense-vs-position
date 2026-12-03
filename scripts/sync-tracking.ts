/**
 * Pulls the two tracking numbers the player profile can't compute from a box
 * score: potential assists and rebound chances.
 *
 * Two gates stand in the way of the download: stats.nba.com drops cloud and
 * datacenter IPs, and its Akamai bot protection rejects the TLS handshake that
 * fetch and curl both produce — headers alone never get through, so every
 * request goes out through impit with a real Chrome fingerprint. Running it
 * needs a home connection, but no key and no server; the script writes
 * public/tracking.json and the site reads that file at runtime.
 *
 * Names are matched against the whole-league DvP rosters, not just today's prop
 * board: the board only carries the players in tonight's games, so a board-only
 * registry left every other slate untracked. Dates already in the file are
 * refetched whenever the registry can now name more of their games, which
 * backfills those gaps without needing --force.
 *
 * Usage: bun scripts/sync-tracking.ts [--force] [--limit=N]
 *
 *   --force    refetch every date, including ones already in public/tracking.json
 *   --limit=N  fetch at most N missing dates, newest first (default 7)
 *
 * A plain run stays near today: it takes the newest 7 missing dates, so the
 * season's older gaps fill in over the following runs instead of one long walk.
 *
 * When nothing is missing the script exits without writing, so a quiet run
 * leaves nothing to commit.
 *
 * After it finishes: git add public/tracking.json && git commit && git push.
 */
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { GameLine, HitRateBoard } from "../src/lib/hit-rate";

const ENDPOINT = "https://stats.nba.com/stats/leaguedashptstats";
const OUT_FILE = path.resolve("public/tracking.json");
const SOURCE_FILE = path.resolve("src/data/hit-rate.json");
/** Whole-league rosters, so a player can be named on any slate, not just today's. */
const DVP_FILE = path.resolve("src/data/dvp.json");
/** A plain run never re-walks the season; --force and --limit= opt out. */
const DEFAULT_LIMIT = 7;
const FORCE = process.argv.includes("--force");
const REQUESTED_LIMIT = (() => {
  const arg = process.argv.find((value) => value.startsWith("--limit="));
  const parsed = arg ? Number(arg.slice("--limit=".length)) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
})();
const LIMIT = REQUESTED_LIMIT ?? (FORCE ? Infinity : DEFAULT_LIMIT);

const HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  Referer: "https://www.nba.com/",
  Origin: "https://www.nba.com",
  Accept: "application/json",
  "x-nba-stats-origin": "stats",
  "x-nba-stats-token": "true",
};

/** [potential assists, rebound chances] for one player in one game. */
export type TrackingRow = [number, number];

export interface TrackingFile {
  meta: {
    generatedAt: string;
    season: string;
    dates: string[];
    games: number;
    source: string;
    /**
     * Eastern date -> how many logged games we could name when it was fetched.
     * A date is refetched once the registry can name more of its games than
     * that, so tracking fills in as players come onto the board.
     */
    known?: Record<string, number>;
  };
  /** playerId -> game start (ISO, as it appears in the game log) -> numbers. */
  players: Record<string, Record<string, TrackingRow>>;
}

interface ResultSet {
  headers: string[];
  rowSet: Array<Array<string | number | null>>;
}

const execFileAsync = promisify(execFile);

interface PlayerRow {
  playerId: string;
  teamAbbr: string;
}

interface DvpFile {
  teams?: Record<string, { abbr?: string }>;
  lineups?: Record<string, Array<{ id?: string; name?: string }>>;
  bench?: Record<string, Array<{ id?: string; name?: string }>>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let curlUsed = false;
let impitUsed = false;
let impitClient: { fetch: (url: string, init?: never) => Promise<unknown> } | null;
let impitLoadError: string | undefined;

/** NBA schedules games by US Eastern date; our log carries UTC tip-off times. */
function easternDate(iso: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(iso));
}

function nbaDateParam(date: string): string {
  const [year, month, day] = date.split("-");
  return `${month}/${day}/${year}`;
}

function seasonOf(date: string): string {
  const [year, month] = date.split("-").map(Number);
  const start = month >= 8 ? year : year - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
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

/**
 * The only client that gets past Akamai: impit speaks Chrome's TLS fingerprint.
 * It ships prebuilt binaries for every platform, so there is nothing to build.
 */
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
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return await response.json();
}

/** Plain fetch — kept only for the day stats.nba.com relaxes its fingerprinting. */
async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: HEADERS,
    signal: AbortSignal.timeout(25_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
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

async function fetchMeasure(
  measure: "Passing" | "Rebounding",
  date: string,
  season: string,
): Promise<ResultSet> {
  const params = new URLSearchParams({
    LeagueID: "00",
    PerMode: "Totals",
    PlayerOrTeam: "Player",
    PtMeasureType: measure,
    Season: season,
    SeasonType: "Regular Season",
    DateFrom: nbaDateParam(date),
    DateTo: nbaDateParam(date),
    LastNGames: "0",
    Month: "0",
    TeamID: "0",
    OpponentTeamID: "0",
    Period: "0",
    GameScope: "",
    PlayerExperience: "",
    PlayerPosition: "",
    StarterBench: "",
    DraftYear: "",
    DraftPick: "",
    College: "",
    Country: "",
    Height: "",
    Weight: "",
    PORound: "",
    Outcome: "",
    Location: "",
    SeasonSegment: "",
    VsConference: "",
    VsDivision: "",
    GameSegment: "",
    ShotClockRange: "",
  });
  const url = `${ENDPOINT}?${params.toString()}`;

  const accept = (body: unknown, via: string): ResultSet => {
    const set = (body as { resultSets?: ResultSet[] }).resultSets?.[0];
    if (!set) throw new Error(`no resultSets for ${measure} on ${date}`);
    if (via === "curl") curlUsed = true;
    if (via === "impit") impitUsed = true;
    return set;
  };

  const attempts: Array<[string, () => Promise<unknown>]> = [];
  if (!impitLoadError) attempts.push(["impit", () => impitJson(url)]);
  attempts.push(["fetch", () => fetchJson(url)]);
  attempts.push(["curl", () => curlJson(url)]);

  const errors: string[] = [];
  for (const [via, request] of attempts) {
    try {
      return accept(await request(), via);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`${via}: ${message}`);
      if (via === "impit" && /impit|native|binding|load/i.test(message)) {
        impitLoadError = message;
        errors.push("run `bun add impit` so the browser fingerprint is available");
      }
    }
  }
  throw new Error(
    `every client failed for ${measure} on ${date} (${errors.join(" / ")})`,
  );
}

function column(set: ResultSet, name: string): number {
  return set.headers.indexOf(name);
}

function cell(
  set: ResultSet,
  row: Array<string | number | null>,
  index: number,
): number {
  const value = index >= 0 ? row[index] : null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

const board = JSON.parse(await readFile(SOURCE_FILE, "utf8")) as HitRateBoard;
const history = board.history ?? {};
const season = board.meta.season;

if (!Object.keys(history).length) {
  console.error(
    `${path.relative(process.cwd(), SOURCE_FILE)} has no game logs yet — run the hit-rate refresh first.`,
  );
  process.exit(1);
}

/** name -> candidates, so an ambiguous name can be split by team. */
const byName = new Map<string, PlayerRow[]>();

function remember(playerId: string, name: string, teamAbbr: string): void {
  const key = nameKey(name);
  if (!key || !playerId) return;
  const list = byName.get(key) ?? [];
  if (!list.some((entry) => entry.playerId === playerId)) {
    list.push({ playerId, teamAbbr });
    byName.set(key, list);
  }
}

// Today's board first: it carries the freshest team for anyone who moved.
for (const row of board.rows) remember(row.playerId, row.name, row.teamAbbr);

// Then every roster in the DvP snapshot, which is what makes players outside
// tonight's slate matchable at all.
try {
  const dvp = JSON.parse(await readFile(DVP_FILE, "utf8")) as DvpFile;
  const rosters = [
    ...Object.entries(dvp.lineups ?? {}),
    ...Object.entries(dvp.bench ?? {}),
  ];
  for (const [teamId, roster] of rosters) {
    const abbr = dvp.teams?.[teamId]?.abbr ?? "";
    for (const player of roster) {
      remember(String(player.id ?? ""), String(player.name ?? ""), abbr);
    }
  }
} catch {
  console.log(
    `No DvP snapshot at ${path.relative(process.cwd(), DVP_FILE)} — matching today's board only.`,
  );
}

function matchPlayer(name: string, teamAbbr: string): string | null {
  const candidates = byName.get(nameKey(name));
  if (!candidates?.length) return null;
  if (candidates.length === 1) return candidates[0].playerId;
  const byTeam = candidates.find((entry) => entry.teamAbbr === teamAbbr);
  return byTeam?.playerId ?? null;
}

/** Every logged game in the current season, keyed by its NBA (Eastern) date. */
const gamesByDate = new Map<
  string,
  Array<{ playerId: string; iso: string }>
>();
for (const [playerId, games] of Object.entries(history)) {
  for (const game of games as GameLine[]) {
    const iso = game[0];
    const date = easternDate(iso);
    if (seasonOf(date) !== season) continue;
    const list = gamesByDate.get(date) ?? [];
    list.push({ playerId, iso });
    gamesByDate.set(date, list);
  }
}

let existing: TrackingFile | undefined;
try {
  existing = JSON.parse(await readFile(OUT_FILE, "utf8")) as TrackingFile;
} catch {
  existing = undefined;
}

/** Player ids the registry can name, and so the games a date could cover. */
const knownIds = new Set<string>();
for (const list of byName.values()) {
  for (const entry of list) knownIds.add(entry.playerId);
}

function expectedOn(date: string): number {
  return (gamesByDate.get(date) ?? []).filter((game) => knownIds.has(game.playerId))
    .length;
}

const covered = new Set<string>(FORCE ? [] : (existing?.meta.dates ?? []));
const recorded: Record<string, number> = FORCE
  ? {}
  : { ...(existing?.meta.known ?? {}) };
const todo = [...gamesByDate.keys()]
  // A date already fetched is only worth another call once the registry can
  // name games it did not cover, so gaps backfill themselves.
  .filter((date) => !covered.has(date) || (recorded[date] ?? 0) < expectedOn(date))
  .sort()
  .slice(-LIMIT);

if (LIMIT !== Infinity && todo.length) {
  console.log(
    `Capped at the newest ${LIMIT} missing date(s) — older ones fill in on later runs; pass --limit=N to raise it.`,
  );
}

const players: Record<string, Record<string, TrackingRow>> = FORCE
  ? {}
  : { ...(existing?.players ?? {}) };
const failed: string[] = [];
let timeouts = 0;

if (!todo.length) {
  // Nothing new to fetch, so leave the file exactly as it is: a rewrite would
  // only bump meta.generatedAt and turn a quiet run into a commit.
  console.log(
    `All ${gamesByDate.size} dates are already in public/tracking.json — nothing to fetch, so the file was left untouched. Pass --force to refetch anyway.`,
  );
  process.exit(0);
}

let matched = 0;
let expected = 0;

for (const [index, date] of todo.entries()) {
  const games = gamesByDate.get(date) ?? [];
  expected += games.length;
  process.stdout.write(
    `[${index + 1}/${todo.length}] ${date} · ${games.length} games … `,
  );

  try {
    const passing = await fetchMeasure("Passing", date, season);
    await sleep(700);
    const rebounding = await fetchMeasure("Rebounding", date, season);

    const potentialAst = column(passing, "POTENTIAL_AST");
    const rebChances = column(rebounding, "REB_CHANCES");
    const nameIndex = column(passing, "PLAYER_NAME");
    const teamIndex = column(passing, "TEAM_ABBREVIATION");

    const values = new Map<string, TrackingRow>();
    for (const row of passing.rowSet) {
      const playerId = matchPlayer(
        String(row[nameIndex] ?? ""),
        String(row[teamIndex] ?? ""),
      );
      if (!playerId) continue;
      values.set(playerId, [cell(passing, row, potentialAst), 0]);
    }
    for (const row of rebounding.rowSet) {
      const playerId = matchPlayer(
        String(row[nameIndex] ?? ""),
        String(row[teamIndex] ?? ""),
      );
      if (!playerId) continue;
      const entry = values.get(playerId) ?? [0, 0];
      entry[1] = cell(rebounding, row, rebChances);
      values.set(playerId, entry);
    }

    let hits = 0;
    for (const game of games) {
      const numbers = values.get(game.playerId);
      if (!numbers) continue;
      const bucket = (players[game.playerId] ??= {});
      bucket[game.iso] = numbers;
      hits += 1;
    }
    matched += hits;
    covered.add(date);
    recorded[date] = expectedOn(date);
    console.log(`ok · ${hits}/${games.length} matched`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    failed.push(date);
    if (/timed out|\(28\)/i.test(reason)) timeouts += 1;
    console.log(`failed · ${reason}`);
    if (/403|Access Denied/i.test(reason)) {
      console.log(
        "\nstats.nba.com refused this network (403). It only answers home connections —\nturn off any VPN and try again from your laptop or desktop.",
      );
      break;
    }
  }
  await sleep(700);
}

if (!Object.keys(players).length) {
  console.log(
    "\nNothing came back, so public/tracking.json was left untouched — nothing empty to commit.",
  );
  process.exit(1);
}

const output: TrackingFile = {
  meta: {
    generatedAt: new Date().toISOString(),
    season,
    dates: [...covered].sort(),
    games: Object.values(players).reduce(
      (total, bucket) => total + Object.keys(bucket).length,
      0,
    ),
    source: "stats.nba.com leaguedashptstats (Passing, Rebounding)",
    known: Object.fromEntries(
      [...covered].sort().map((date) => [date, recorded[date] ?? 0]),
    ),
  },
  players,
};

await mkdir(path.dirname(OUT_FILE), { recursive: true });
await writeFile(OUT_FILE, `${JSON.stringify(output)}\n`);

if (impitUsed && curlUsed) {
  console.log(
    "\nSome dates needed the system curl fallback; harmless, just slower.",
  );
}

const size = (JSON.stringify(output).length / 1024).toFixed(0);
console.log(
  `\nWrote public/tracking.json · ${Object.keys(players).length} players · ${output.meta.games} game rows · ${size} KB`,
);
if (expected) console.log(`Matched ${matched}/${expected} games this run.`);

if (failed.length) {
  console.log(
    `\n${failed.length} date(s) failed: ${failed.join(", ")}. Run the script again to retry just those.`,
  );
  if (timeouts === failed.length) {
    console.log(
      `\nEvery request timed out. stats.nba.com drops cloud, VPN and datacenter IPs, so run\nthis on your home internet. If you are already at home, check that the fingerprint\nclient is installed:\n\n  bun add impit\n`,
    );
  }
  process.exit(1);
}

console.log(
  "\nNext: git add public/tracking.json && git commit -m \"Add tracking stats\" && git push",
);
