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
 * Games are keyed by their NBA (Eastern) date, because that is how the league
 * publishes its nightly tables: the profile looks a date up rather than a
 * tip-off time, so a game is found whoever played in it.
 *
 * A date is fetched for the whole league, not just tonight's prop board. The
 * nightly tables name every player in every game that night, and each row is
 * matched by name and team onto the id the site asks with — the board's own
 * (ESPN) id, the only id a profile looks a player up by. The names come from
 * the board plus every roster in the DvP snapshot, so no league id is needed
 * and a player off the top of a rotation still gets his rows. The dates come from
 * the 30 ESPN club schedules, with the board's game logs as the fallback when
 * ESPN cannot be reached.
 *
 * A date written by an older FORMAT is fetched again, so a change in what a
 * date carries backfills this file a few dates per run.
 *
 * Usage: bun scripts/sync-tracking.ts [--force] [--limit=N] [--all]
 *
 *   --archive=2025-26  backfill one completed season into public/tracking-history/2026.json
 *   --force    refetch every date, including ones already in public/tracking.json
 *   --limit=N  fetch at most N missing dates, newest first (default 7)
 *   --all      fetch every missing date in one go, for a one-off backfill
 *   --dates=2026-12-11,2026-12-12  fetch exactly those dates, stored or not
 *
 * A plain run stays near today: it takes the newest 7 dates that still need
 * fetching, so the rest of the season fills in over the following runs.
 *
 * When nothing is missing the script exits without writing, so a quiet run
 * leaves nothing to commit.
 *
 * After it finishes: git add public/tracking.json && git commit && git push.
 */
import { archiveSeason, type FeedRow } from "./archive-tracking";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { GameLine, HitRateBoard } from "../src/lib/hit-rate";

const ENDPOINT = "https://stats.nba.com/stats/leaguedashptstats";
const ESPN = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba";
const OUT_FILE = path.resolve("public/tracking.json");
const SOURCE_FILE = path.resolve("src/data/hit-rate.json");
/** Whole-league rosters, so a player can be named on any slate, not just today's. */
const DVP_FILE = path.resolve("src/data/dvp.json");
/** A plain run never re-walks the season; --force, --all and --limit= opt out. */
const DEFAULT_LIMIT = 7;
/**
 * Bumped whenever the way a date is written changes. A date below this one is
 * fetched again, so an older file upgrades itself instead of staying partial.
 *
 * Format 4 keys every row by the id the site asks with. Earlier files were
 * keyed by the league's own PLAYER_ID, which no page ever asks for, so those
 * rows cannot be carried across and the file starts over instead.
 */
const FORMAT = 4;
const FORCE = process.argv.includes("--force");
const ALL = process.argv.includes("--all");
const REQUESTED_LIMIT = (() => {
  const arg = process.argv.find((value) => value.startsWith("--limit="));
  const parsed = arg ? Number(arg.slice("--limit=".length)) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
})();
/** `--dates=2026-12-12,2026-12-13` fetches exactly those dates, stored or not. */
const FORCED_DATES = (() => {
  const arg = process.argv.find((value) => value.startsWith("--dates="));
  if (!arg) return [] as string[];
  return arg
    .slice("--dates=".length)
    .split(",")
    .map((value) => value.trim())
    .filter((value) => /^\d{4}-\d{2}-\d{2}$/.test(value));
})();
const LIMIT = ALL
  ? Infinity
  : (REQUESTED_LIMIT ?? (FORCE ? Infinity : DEFAULT_LIMIT));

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
    /** The FORMAT the file as a whole was written with. */
    format?: number;
    /**
     * Eastern date -> the FORMAT it was written with. A date below the current
     * FORMAT is fetched again, which is how a change in what a date carries
     * backfills an older file.
     */
    known?: Record<string, number>;
  };
  /** playerId -> game date (Eastern, YYYY-MM-DD) -> numbers. */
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
  meta?: { season?: string };
  /** Older snapshots key teams by id; newer ones carry a list of teams. */
  teams?:
    | Array<{ id?: string | number; abbr?: string }>
    | Record<string, { abbr?: string }>;
  lineups?: Record<string, Array<{ id?: string; name?: string }>>;
  bench?: Record<string, Array<{ id?: string; name?: string }>>;
}

/** team id -> abbreviation, whichever shape the DvP snapshot carries. */
function teamAbbrs(snapshot: DvpFile | undefined): Map<string, string> {
  const map = new Map<string, string>();
  const teams = snapshot?.teams;
  if (!teams) return map;
  if (Array.isArray(teams)) {
    for (const team of teams) {
      if (team.id !== undefined && team.abbr) {
        map.set(String(team.id), team.abbr);
      }
    }
  } else {
    for (const [id, team] of Object.entries(teams)) {
      if (team?.abbr) map.set(String(id), team.abbr);
    }
  }
  return map;
}

interface EspnScheduleEvent {
  date?: string;
  /** Type 2 is the regular season; preseason and postseason carry other types. */
  season?: { type?: number; slug?: string };
  competitions?: Array<{ status?: { type?: { state?: string } } }>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let curlUsed = false;
let impitUsed = false;
let impitClient: {
  fetch: (url: string, init?: never) => Promise<unknown>;
} | null;
let impitLoadError: string | undefined;

/**
 * A refused request can leave a flagged browser session behind, and impit keeps
 * its cookies: every later request in the same run is then refused too, so one
 * date that answers 403 would take the remaining dates down with it. Dropping
 * the client makes the next request start from a clean session instead.
 */
function resetImpit(): void {
  impitClient = null;
}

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
  seasonType = "Regular Season",
): Promise<ResultSet> {
  const params = new URLSearchParams({
    LeagueID: "00",
    PerMode: "Totals",
    PlayerOrTeam: "Player",
    PtMeasureType: measure,
    Season: season,
    SeasonType: seasonType,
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
      if (via === "impit") resetImpit();
      if (via === "impit" && /impit|native|binding|load/i.test(message)) {
        impitLoadError = message;
        errors.push(
          "run `bun add impit` so the browser fingerprint is available",
        );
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

function jsonHeaders(): Record<string, string> {
  return {
    accept: "application/json",
    "user-agent": HEADERS["User-Agent"],
  };
}

/** ESPN answers browsers only, so its requests carry the same user agent. */
async function getJson<T>(url: string, attempts = 3): Promise<T> {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, {
        headers: jsonHeaders(),
        signal: AbortSignal.timeout(25_000),
      });
      if (!res.ok) throw new Error(`${res.status} ${url}`);
      return (await res.json()) as T;
    } catch (err) {
      if (i === attempts - 1) throw err;
      await sleep(500 * (i + 1));
    }
  }
  throw new Error(`unreachable: ${url}`);
}

/**
 * Every completed date this season, from the 30 ESPN club schedules. Returns
 * null when none of them answered, so the caller can fall back to the dates the
 * board's game logs carry.
 */
async function fetchSeasonDates(
  teamIds: string[],
  seasonYear: number,
  targetSeason = season,
): Promise<Set<string> | null> {
  const answers = await Promise.allSettled(
    teamIds.map((teamId) =>
      getJson<{ events?: EspnScheduleEvent[] }>(
        `${ESPN}/teams/${teamId}/schedule?season=${seasonYear}`,
      ),
    ),
  );
  const dates = new Set<string>();
  let answered = 0;
  for (const answer of answers) {
    if (answer.status !== "fulfilled") continue;
    answered += 1;
    for (const event of answer.value.events ?? []) {
      // Only completed regular-season games have tracking numbers. Preseason
      // nights would come back empty and be asked for again on every run.
      if (!event.date) continue;
      if (event.season?.type !== undefined && event.season.type !== 2) continue;
      if (event.competitions?.[0]?.status?.type?.state !== "post") continue;
      const date = easternDate(event.date);
      if (seasonOf(date) === targetSeason) dates.add(date);
    }
  }
  return answered ? dates : null;
}

let board: HitRateBoard | undefined;
try {
  board = JSON.parse(await readFile(SOURCE_FILE, "utf8")) as HitRateBoard;
} catch {
  console.log(
    `No board at ${path.relative(process.cwd(), SOURCE_FILE)} — naming players from the DvP snapshot only.`,
  );
  board = undefined;
}

let dvp: DvpFile | undefined;
try {
  dvp = JSON.parse(await readFile(DVP_FILE, "utf8")) as DvpFile;
} catch {
  console.log(
    `No DvP snapshot at ${path.relative(process.cwd(), DVP_FILE)} — only tonight's board players can be named.`,
  );
  dvp = undefined;
}

const season = board?.meta.season ?? dvp?.meta?.season;
if (!season) {
  console.error(
    "No season to work with — run the hit-rate refresh first so src/data/hit-rate.json exists.",
  );
  process.exit(1);
}

/** name -> candidates, so an ambiguous name can be split by team. */
const byName = new Map<string, PlayerRow[]>();
/** site id -> "Name (TEAM)", only for the end-of-run missing-player report. */
const labels = new Map<string, string>();

function remember(playerId: string, name: string, teamAbbr: string): void {
  const key = nameKey(name);
  if (!key || !playerId) return;
  if (!labels.has(playerId)) {
    labels.set(playerId, teamAbbr ? `${name} (${teamAbbr})` : name);
  }
  const list = byName.get(key) ?? [];
  if (!list.some((entry) => entry.playerId === playerId)) {
    list.push({ playerId, teamAbbr });
    byName.set(key, list);
  }
}

// Today's board first: it carries the freshest team for anyone who moved.
for (const row of board?.rows ?? []) {
  remember(row.playerId, row.name, row.teamAbbr);
}

// Then every roster in the DvP snapshot, which is what makes a player outside
// tonight's slate matchable at all.
// The snapshot's team list is what carries the real ESPN team ids: reading it
// as a map found no abbreviation, and handed ESPN schedule indices instead of
// the 1..30 ids it answers to, so every schedule request missed.
const abbrs = teamAbbrs(dvp);
const rosters = [
  ...Object.entries(dvp?.lineups ?? {}),
  ...Object.entries(dvp?.bench ?? {}),
];
for (const [teamId, roster] of rosters) {
  const abbr = abbrs.get(teamId) ?? "";
  for (const player of roster) {
    remember(String(player.id ?? ""), String(player.name ?? ""), abbr);
  }
}

if (!byName.size) {
  console.error("No players to match — run the DvP or hit-rate refresh first.");
  process.exit(1);
}

function matchPlayer(name: string, teamAbbr: string): string | null {
  const candidates = byName.get(nameKey(name));
  if (!candidates?.length) return null;
  if (candidates.length === 1) return candidates[0].playerId;
  const byTeam = candidates.find((entry) => entry.teamAbbr === teamAbbr);
  return byTeam?.playerId ?? null;
}

const teamIds = [...abbrs.keys()];
const archiveArg = process.argv.find((arg) => arg.startsWith("--archive="));
if (archiveArg) {
  const target = archiveArg.split("=")[1];
  const year = Number(target.slice(0, 4)) + 1;
  if (!/^20\d{2}-\d{2}$/.test(target) || seasonOf(year + "-01-01") !== target || target >= season) {
    throw new Error("Choose a completed season, e.g. --archive=2025-26");
  }
  const days = await fetchSeasonDates(teamIds, year, target);
  if (!days?.size) throw new Error("No historical schedule for " + target);
  await archiveSeason(year, [...days], async (date, measure) => {
    let set = await fetchMeasure(measure, date, target);
    // Cup finals appear in ESPN schedules but use a separate NBA season type.
    if (!set.rowSet.length && date.slice(5, 7) === "12") {
      await sleep(700);
      set = await fetchMeasure(measure, date, target, "IST");
    }
    const cols = ["PLAYER_ID", "PLAYER_NAME", "TEAM_ABBREVIATION",
      measure === "Passing" ? "POTENTIAL_AST" : "REB_CHANCES"].map(k => column(set,k));
    if (cols.includes(-1)) throw new Error("Missing tracking column for " + date);
    await sleep(700);
    return set.rowSet.map(row => cols.map(i => row[i]) as FeedRow);
  });
  process.exit(0);
}
const seasonYear = 2000 + Number(season.slice(-2));
const scheduled = teamIds.length
  ? await fetchSeasonDates(teamIds, seasonYear)
  : null;

const allDates = new Set<string>();
if (scheduled?.size) {
  for (const date of scheduled) allDates.add(date);
  console.log(`ESPN schedule: ${allDates.size} completed date(s) this season`);
} else {
  console.log(
    `${scheduled ? "ESPN returned no completed dates" : "ESPN schedules failed"} — falling back to the board's game logs.`,
  );
}

// The board's game logs name real completed games as well, so they fill any
// night the ESPN schedules leave out. They were only read when ESPN failed,
// which meant a night missing from the feed was never fetched at all — the
// skip looked like a quiet night instead of a gap. Today is left out because
// its games can still be in progress.
const today = easternDate(new Date().toISOString());
const fromBoard = new Set<string>();
for (const games of Object.values(board?.history ?? {})) {
  for (const game of games as GameLine[]) {
    const date = easternDate(game[0]);
    if (seasonOf(date) !== season || date === today) continue;
    if (!allDates.has(date)) fromBoard.add(date);
    allDates.add(date);
  }
}
if (fromBoard.size) {
  const extra = [...fromBoard].sort();
  console.log(
    `Board logs added ${extra.length} date(s) the schedules did not name: ${extra.slice(-8).join(", ")}${extra.length > 8 ? " …" : ""}`,
  );
}

if (!allDates.size) {
  console.error("No completed dates this season — nothing to fetch yet.");
  process.exit(1);
}

let existing: TrackingFile | undefined;
try {
  existing = JSON.parse(await readFile(OUT_FILE, "utf8")) as TrackingFile;
} catch {
  existing = undefined;
}

// A file written before FORMAT 4 keyed its rows by the league's own id, which
// no page asks for: those rows cannot be moved across, so the run starts the
// file over rather than carrying rows nobody can look up.
const legacy = (existing?.meta.format ?? 0) < FORMAT;
const players: Record<string, Record<string, TrackingRow>> = FORCE || legacy
  ? {}
  : { ...(existing?.players ?? {}) };

// Earlier files keyed a game by its tip-off time; the league tables key by the
// NBA date, so those rows move across instead of going dark.
for (const bucket of Object.values(players)) {
  for (const key of Object.keys(bucket)) {
    if (!key.includes("T")) continue;
    bucket[easternDate(key)] = bucket[key];
    delete bucket[key];
  }
}

// Players the board or DvP names who still have no tracking rows at all.
// A row is only written for the dates a run has seen the player in the nightly
// tables. When a player joins the board or a roster after earlier dates were
// fetched, those dates are already marked covered and are not asked for again,
// so the gap closes only with a backfill (--all). Evaluated live because a run
// may fill them.
function unfilledPlayers(): string[] {
  if (FORCE || legacy) return [];
  return [...labels.entries()]
    .filter(([playerId]) => !players[playerId])
    .map(([, label]) => label);
}

function reportUnfilled(): void {
  const missing = unfilledPlayers();
  if (!missing.length) return;
  console.log(
    `\n${missing.length} player(s) named by the board or DvP have no tracking rows yet: ${missing.slice(0, 12).join(", ")}${missing.length > 12 ? " …" : ""}. Their earlier games were fetched before the player was in the board or rosters, so those dates were skipped. Backfill once with:\n\n  bun scripts/sync-tracking.ts --all\n`,
  );
}

const covered = new Set<string>(FORCE ? [] : (existing?.meta.dates ?? []));
const recorded: Record<string, number> = FORCE
  ? {}
  : { ...(existing?.meta.known ?? {}) };
// A date already fetched stays fetched unless it was written by an older
// FORMAT, so a change in what a date carries backfills itself.
const rowsByDate = new Map<string, number>();
for (const bucket of Object.values(players)) {
  for (const date of Object.keys(bucket)) {
    rowsByDate.set(date, (rowsByDate.get(date) ?? 0) + 1);
  }
}
// No stored rows means the date has nothing to show, whatever its marker
// says, so it is asked for again instead of freezing a blank night.
const pending = FORCED_DATES.length
  ? [...FORCED_DATES].sort()
  : [...allDates]
      .filter(
        (date) =>
          !rowsByDate.get(date) ||
          !covered.has(date) ||
          recorded[date] !== FORMAT,
      )
      .sort();
const todo = FORCED_DATES.length ? pending : pending.slice(-LIMIT);

if (FORCED_DATES.length) {
  console.log(`Forcing ${todo.length} date(s): ${todo.join(", ")}`);
}

// Say which dates the file already covers, so a run that fetches two dates out
// of five is easy to read: the other three were stored by an earlier run.
const storedDates = FORCED_DATES.length
  ? []
  : [...allDates].filter((date) => !pending.includes(date)).sort();
if (storedDates.length) {
  console.log(
    `${storedDates.length} completed date(s) already have rows, so they were not fetched: ${storedDates.slice(-5).join(", ")}${storedDates.length > 5 ? " …" : ""}`,
  );
}
if (pending.length) {
  console.log(
    `Missing ${pending.length} date(s): ${pending.slice(0, 10).join(", ")}${pending.length > 10 ? " …" : ""}`,
  );
}

if (LIMIT !== Infinity && pending.length > todo.length) {
  console.log(
    `Capped at the newest ${LIMIT} of ${pending.length} date(s) — the rest fill in on later runs; pass --all to fetch them in one go.`,
  );
}

const failed: string[] = [];
/** Names the tables list that neither the board nor the DvP snapshot lists. */
const unmatched: string[] = [];
let timeouts = 0;

if (!todo.length) {
  // Nothing new to fetch, so leave the file exactly as it is: a rewrite would
  // only bump meta.generatedAt and turn a quiet run into a commit.
  console.log(
    `All ${allDates.size} dates are already in public/tracking.json at format ${FORMAT} — nothing to fetch, so the file was left untouched. Pass --force to refetch anyway.`,
  );
  reportUnfilled();
  process.exit(0);
}

for (const [index, date] of todo.entries()) {
  process.stdout.write(`[${index + 1}/${todo.length}] ${date} … `);

  try {
    const passing = await fetchMeasure("Passing", date, season);
    await sleep(700);
    const rebounding = await fetchMeasure("Rebounding", date, season);

    const potentialAst = column(passing, "POTENTIAL_AST");
    const rebChances = column(rebounding, "REB_CHANCES");
    const passName = column(passing, "PLAYER_NAME");
    const passTeam = column(passing, "TEAM_ABBREVIATION");
    const rebName = column(rebounding, "PLAYER_NAME");
    const rebTeam = column(rebounding, "TEAM_ABBREVIATION");

    const values = new Map<string, TrackingRow>();
    // Every row is stored under the id the site asks with, never the league's
    // own PLAYER_ID: a profile looks a player up by the board's (ESPN) id, so a
    // row under PLAYER_ID is a row no page can show. That mismatch is why the
    // nightly tables filled while most players still had nothing on their page.
    const rowId = (name: string, team: string): string | null => {
      const playerId = matchPlayer(name, team);
      if (!playerId && name.trim()) unmatched.push(name.trim());
      return playerId;
    };
    for (const row of passing.rowSet) {
      const playerId = rowId(
        String(row[passName] ?? ""),
        String(row[passTeam] ?? ""),
      );
      if (!playerId) continue;
      values.set(playerId, [cell(passing, row, potentialAst), 0]);
    }
    for (const row of rebounding.rowSet) {
      const playerId = rowId(
        String(row[rebName] ?? ""),
        String(row[rebTeam] ?? ""),
      );
      if (!playerId) continue;
      const entry = values.get(playerId) ?? [0, 0];
      entry[1] = cell(rebounding, row, rebChances);
      values.set(playerId, entry);
    }

    // Every player the tables list gets a row, not just tonight's prop board:
    // the profile has no other way to show potential assists or rebound
    // chances for anyone off the top of a rotation.
    for (const [playerId, numbers] of values) {
      (players[playerId] ??= {})[date] = numbers;
    }
    // A night the tables know nothing about is only the league having no
    // games, so an empty answer stays pending: it is asked again next run
    // instead of freezing a blank date into the file for good.
    if (values.size) {
      covered.add(date);
      recorded[date] = FORMAT;
    }
    const answered = passing.rowSet.length + rebounding.rowSet.length;
    console.log(
      values.size
        ? `ok · ${values.size} player row(s)`
        : answered
          ? `${answered} row(s) answered but none matched a page — left for the next run`
          : "no rows — left for the next run",
    );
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
    known: recorded,
    format: FORMAT,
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

if (unmatched.length) {
  const names = [...new Set(unmatched)];
  console.log(
    `\n${names.length} player(s) had no page id: ${names.slice(0, 10).join(", ")}${names.length > 10 ? " …" : ""}. Neither the board nor the DvP snapshot lists them, so no page asks for them; refetch the DvP snapshot if one of them should.`,
  );
}

const stale = [...allDates].filter((date) => recorded[date] !== FORMAT);
if (stale.length) {
  console.log(
    `\n${stale.length} date(s) were still written by an older format. A plain run refetches the newest ${DEFAULT_LIMIT}; pass --all once to backfill the whole season.`,
  );
}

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

reportUnfilled();

console.log(
  '\nNext: git add public/tracking.json && git commit -m "Add tracking stats" && git push',
);
