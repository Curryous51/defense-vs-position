/**
 * Pulls the Synergy play-type breakdown the profile can't compute from a box
 * score: how many points a player creates out of pick-and-roll, spot-ups,
 * handoffs and so on, plus where tonight's defense ranks against each of them.
 *
 * Same two gates as the tracking sync: stats.nba.com drops cloud and datacenter
 * IPs, and Akamai rejects the TLS handshake fetch and curl produce, so every
 * request goes out through impit with a real Chrome fingerprint. Run it on a
 * home connection; it needs no key and no server.
 *
 * These are season snapshots, not per-game rows, so a weekly run is plenty.
 *
 * Usage: bun scripts/sync-play-types.ts
 *
 * After it finishes: git add public/play-types.json && git commit && git push.
 */
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { HitRateBoard } from "../src/lib/hit-rate";

const ENDPOINT = "https://stats.nba.com/stats/synergyplaytypes";
const OUT_FILE = path.resolve("public/play-types.json");
const BOARD_FILE = path.resolve("src/data/hit-rate.json");
const DVP_FILE = path.resolve("src/data/dvp.json");
const SHOT_FILE = path.resolve("public/shot-profile.json");

/**
 * Synergy's play-type keys, in the order the profile prefers to show them.
 * Putbacks is left out on purpose: the feed answers HTTP 400 for it this season,
 * so asking for it only makes an otherwise complete run exit non-zero.
 */
const PLAY_TYPES = [
  "Isolation",
  "Transition",
  "PRBallHandler",
  "PRRollman",
  "Postup",
  "Spotup",
  "Handoff",
  "Cut",
  "OffScreen",
  "Misc",
] as const;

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

/** One play type for one player: points per game, points per possession, share. */
export interface PlayTypeLine {
  /** Points per game created from this play type. */
  points: number;
  /** Share of the player's play-type points, 0-1. */
  share: number;
  /** Points per possession. */
  ppp: number;
}

/** What a defense gives up on one play type, and where that ranks league-wide. */
export interface PlayTypeDefense {
  /** Points allowed per game on this play type. */
  points: number;
  /** Points allowed per possession. */
  ppp: number;
  /** 1 = allows the least in the league, 30 = the most. */
  rank: number;
}

export interface PlayTypesFile {
  meta: {
    generatedAt: string;
    season: string;
    /** Play types that came back with rows. */
    playTypes: string[];
    source: string;
  };
  /** playerId -> play type -> line. */
  players: Record<string, Record<string, PlayTypeLine>>;
  /** team abbreviation -> play type -> what they allow. */
  defenses: Record<string, Record<string, PlayTypeDefense>>;
}

/**
 * The board, the DvP snapshot and every panel are keyed the way ESPN spells a
 * club, while the league spells six of them differently: `GSW` is `GS` here,
 * `NOP` is `NO`, `NYK` is `NY`, `SAS` is `SA`, `UTA` is `UTAH` and `WAS` is
 * `WSH`. Filing the defense rows under the league's own abbreviation left the
 * profile showing N/A for those six clubs' opponents.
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

const execFileAsync = promisify(execFile);

let impitClient: { fetch: (url: string, init?: never) => Promise<unknown> } | null;
let impitLoadError: string | undefined;

/**
 * A refused request can leave a flagged browser session behind, and impit keeps
 * its cookies: every later request in the same run is then refused too. Dropping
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

async function requestSet(url: string): Promise<ResultSet> {
  const attempts: Array<[string, () => Promise<unknown>]> = [];
  if (!impitLoadError) attempts.push(["impit", () => impitJson(url)]);
  attempts.push(["fetch", () => fetchJson(url)]);
  attempts.push(["curl", () => curlJson(url)]);

  const errors: string[] = [];
  for (const [via, request] of attempts) {
    try {
      const body = (await request()) as { resultSets?: ResultSet[] };
      const set = body.resultSets?.[0];
      if (!set?.headers?.length) {
        throw new Error(`no resultSets (${via})`);
      }
      return set;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`${via}: ${message}`);
      if (via === "impit") resetImpit();
      if (via === "impit" && /impit|native|binding|load/i.test(message)) {
        impitLoadError = message;
        errors.push("run `bun add impit` so the browser fingerprint is available");
      }
    }
  }
  throw new Error(errors.join(" / "));
}

async function fetchSet(
  playType: string,
  side: "offense" | "defense",
  season: string,
): Promise<ResultSet> {
  /**
   * The feed takes `PlayerOrTeam=Player`/`Team`; the one-letter `P`/`T` now
   * comes back HTTP 400 — the same trap the shot-type request fell into. Ask
   * with the spelled-out value first and only retry the short one, because a
   * refused network would just fail twice and cost a minute of curl timeouts.
   */
  const spellings = side === "offense" ? ["Player", "P"] : ["Team", "T"];
  const failures: string[] = [];
  for (const playerOrTeam of spellings) {
    const params = new URLSearchParams({
      LeagueID: "00",
      PerMode: "PerGame",
      PlayType: playType,
      PlayerOrTeam: playerOrTeam,
      Season: season,
      SeasonType: "Regular Season",
      SeasonYear: season.slice(0, 4),
      TypeGrouping: side === "offense" ? "offensive" : "defensive",
    });
    try {
      return await requestSet(`${ENDPOINT}?${params.toString()}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`PlayerOrTeam=${playerOrTeam}: ${message}`);
      if (!/400/.test(message)) break;
    }
  }
  throw new Error(
    `every client failed for ${playType} (${side}): ${failures.join(" / ")}`,
  );
}

function column(set: ResultSet, ...names: string[]): number {
  for (const name of names) {
    const index = set.headers.indexOf(name);
    if (index >= 0) return index;
  }
  return -1;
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

function text(
  set: ResultSet,
  row: Array<string | number | null>,
  index: number,
): string {
  const value = index >= 0 ? row[index] : null;
  return value === null || value === undefined ? "" : String(value).trim();
}

const board = JSON.parse(await readFile(BOARD_FILE, "utf8")) as HitRateBoard;
const season = board.meta.season;

/** One index entry: the board id, its team, and the normalized name words. */
interface PlayerCandidate {
  playerId: string;
  teamAbbr: string;
  first: string;
  rest: string;
}

/** name -> candidates, so an ambiguous name can be split by team. */
const byName = new Map<string, PlayerCandidate[]>();
/** "n|claxton" -> candidates, so "Nicolas Claxton" still finds Nic. */
const byShort = new Map<string, PlayerCandidate[]>();

/** First word and the rest of a normalized name: "Nic Claxton" -> nic / claxton. */
function nameParts(name: string): { first: string; rest: string } | null {
  const words = nameKey(name).split(" ").filter(Boolean);
  if (words.length < 2) return null;
  return { first: words[0], rest: words.slice(1).join(" ") };
}

/** "Nic" and "Nicolas" are one first name; "Jalen" and "Jaylin" are not. */
function sameFirstName(a: string, b: string): boolean {
  if (a === b) return true;
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  return shorter.length >= 3 && longer.startsWith(shorter);
}

function shortKey(name: string): string | null {
  const parts = nameParts(name);
  return parts ? `${parts.first[0]}|${parts.rest}` : null;
}

function remember(name: string, playerId: string, teamAbbr: string): void {
  if (!name || !playerId) return;
  const parts = nameParts(name);
  const candidate: PlayerCandidate = {
    playerId,
    teamAbbr,
    first: parts?.first ?? "",
    rest: parts?.rest ?? "",
  };
  const entries: Array<[Map<string, PlayerCandidate[]>, string]> = [
    [byName, nameKey(name)],
  ];
  const short = shortKey(name);
  if (short) entries.push([byShort, short]);
  for (const [index, key] of entries) {
    if (!key) continue;
    const list = index.get(key) ?? [];
    if (!list.some((entry) => entry.playerId === playerId)) {
      list.push(candidate);
    }
    index.set(key, list);
  }
}

for (const row of board.rows) remember(row.name, row.playerId, row.teamAbbr);

/** The board only carries tonight's names; the DvP snapshot has every rotation. */
try {
  const dvp = JSON.parse(await readFile(DVP_FILE, "utf8")) as {
    teams?: Array<{ id: string; abbr: string }>;
    lineups?: Record<string, Array<{ id: string; name: string }>>;
    bench?: Record<string, Array<{ id: string; name: string }>>;
  };
  const abbrById = new Map((dvp.teams ?? []).map((team) => [team.id, team.abbr]));
  for (const [teamId, list] of [
    ...Object.entries(dvp.lineups ?? {}),
    ...Object.entries(dvp.bench ?? {}),
  ]) {
    for (const player of list) {
      remember(player.name, player.id, abbrById.get(teamId) ?? "");
    }
  }
} catch {
  // The DvP snapshot is optional; the board alone still maps the slate.
}

// Include players outside today's rotation so later lineup changes retain splits.
try {
  const scoring = JSON.parse(await readFile("src/data/scoring-plays.json", "utf8"));
  if (scoring.season === season) {
    for (const [id, player] of Object.entries<{name: string}>(scoring.players)) {
      remember(player.name, id, "");
    }
  }
} catch {
  // Older snapshots can still use the board and rotation lists.
}

/**
 * The shot sync writes every board player's league (NBA) id, and every Synergy
 * row carries PLAYER_ID, so a player the feed spells differently still lands on
 * his board id. Optional: without the file the name index still works.
 */
const byNbaId = new Map<string, string>();
try {
  const shot = JSON.parse(await readFile(SHOT_FILE, "utf8")) as {
    meta?: { boardIds?: Record<string, string> };
  };
  for (const [nbaId, boardId] of Object.entries(shot.meta?.boardIds ?? {})) {
    if (nbaId && boardId) byNbaId.set(nbaId, boardId);
  }
} catch {
  // The shot profile is optional; matching by name still covers the board.
}

function pickCandidate(
  candidates: PlayerCandidate[] | undefined,
  teamAbbr: string,
): string | null {
  if (!candidates?.length) return null;
  if (candidates.length === 1) return candidates[0].playerId;
  const byTeam = candidates.find((entry) => entry.teamAbbr === teamAbbr);
  return byTeam?.playerId ?? null;
}

function matchPlayer(
  name: string,
  teamAbbr: string,
  nbaId: string,
): string | null {
  const exact = pickCandidate(byName.get(nameKey(name)), teamAbbr);
  if (exact) return exact;
  if (nbaId) {
    const mapped = byNbaId.get(nbaId);
    if (mapped) return mapped;
  }
  // A short name only matches when the first names agree: the league writes
  // "Nicolas Claxton" where ESPN writes "Nic", and "Cam" for "Cameron", but
  // "Jalen Williams" and "Jaylin Williams" are two different players, so the
  // shared first letter must not merge them.
  const parts = nameParts(name);
  const short = shortKey(name);
  if (!parts || !short) return null;
  const candidates = (byShort.get(short) ?? []).filter(
    (entry) =>
      entry.rest === parts.rest && sameFirstName(entry.first, parts.first),
  );
  return pickCandidate(candidates, teamAbbr);
}

const players: Record<string, Record<string, PlayTypeLine>> = {};
const rawDefense: Record<string, Record<string, { points: number; ppp: number }>> = {};
const covered: string[] = [];
const failed: string[] = [];
/** Feed players no index could place, with their points, for the summary. */
const unmatchedFeed = new Map<string, number>();

for (const [index, playType] of PLAY_TYPES.entries()) {
  process.stdout.write(`[${index + 1}/${PLAY_TYPES.length}] ${playType} … `);
  try {
    const offense = await fetchSet(playType, "offense", season);
    const nameIndex = column(offense, "PLAYER_NAME");
    const teamIndex = column(offense, "TEAM_ABBREVIATION");
    const idIndex = column(offense, "PLAYER_ID");
    const pointsIndex = column(offense, "PTS", "POINTS");
    const pppIndex = column(offense, "PPP");

    let matched = 0;
    let unmatched = 0;
    for (const row of offense.rowSet) {
      const name = text(offense, row, nameIndex);
      const teamAbbr = text(offense, row, teamIndex);
      const playerId = matchPlayer(
        name,
        teamAbbr,
        idIndex >= 0 ? text(offense, row, idIndex) : "",
      );
      const points = cell(offense, row, pointsIndex);
      if (!playerId) {
        unmatched += 1;
        if (name && points > 0) {
          const label = teamAbbr ? `${name} (${teamAbbr})` : name;
          unmatchedFeed.set(label, Math.max(unmatchedFeed.get(label) ?? 0, points));
        }
        continue;
      }
      if (points <= 0) continue;
      const bucket = (players[playerId] ??= {});
      bucket[playType] = {
        points: Math.round(points * 100) / 100,
        ppp: Math.round(cell(offense, row, pppIndex) * 1000) / 1000,
        share: 0,
      };
      matched += 1;
    }

    const defense = await fetchSet(playType, "defense", season);
    const teamIndexD = column(defense, "TEAM_ABBREVIATION");
    const pointsIndexD = column(defense, "PTS", "POINTS");
    const pppIndexD = column(defense, "PPP");
    for (const row of defense.rowSet) {
      const abbr = text(defense, row, teamIndexD);
      if (!abbr) continue;
      (rawDefense[appAbbr(abbr)] ??= {})[playType] = {
        points: cell(defense, row, pointsIndexD),
        ppp: cell(defense, row, pppIndexD),
      };
    }

    covered.push(playType);
    console.log(
      `ok · ${offense.rowSet.length} rows · ${matched} mapped${
        unmatched ? ` · ${unmatched} without a board id` : ""
      }`,
    );
  } catch (error) {
    failed.push(playType);
    const reason = error instanceof Error ? error.message : String(error);
    console.log(`failed · ${reason}`);
    if (/403|Access Denied/i.test(reason)) {
      console.log(
        "\nstats.nba.com refused this network (403). It only answers home connections —\nturn off any VPN and try again from your laptop or desktop.",
      );
      break;
    }
  }
}

if (!covered.length) {
  console.log(
    "\nNothing came back, so public/play-types.json was left untouched — nothing empty to commit.",
  );
  process.exit(1);
}

/** Share of the player's own play-type points, so the rows add to 100%. */
for (const bucket of Object.values(players)) {
  const total = Object.values(bucket).reduce((sum, line) => sum + line.points, 0);
  if (!total) continue;
  for (const line of Object.values(bucket)) {
    line.share = Math.round((line.points / total) * 1000) / 1000;
  }
}

/** Rank each defense on points allowed per possession: 1 allows the least. */
const defenses: Record<string, Record<string, PlayTypeDefense>> = {};
for (const playType of covered) {
  const teams = Object.entries(rawDefense)
    .filter(([, bucket]) => bucket[playType])
    .sort((a, b) => a[1][playType].ppp - b[1][playType].ppp);
  for (const [rank, [abbr, bucket]] of teams.entries()) {
    ((defenses[abbr] ??= {})[playType] = {
      points: Math.round(bucket[playType].points * 100) / 100,
      ppp: Math.round(bucket[playType].ppp * 1000) / 1000,
      rank: rank + 1,
    });
  }
}

// A partial run must not shrink the snapshot: carry forward players, play types
// and defense ranks from the same season that today's run did not return, so a
// player who dropped off tonight's board keeps his splits.
try {
  const prior = JSON.parse(await readFile(OUT_FILE, "utf8")) as PlayTypesFile;
  if (prior.meta?.season === season) {
    for (const playType of prior.meta.playTypes ?? []) {
      if (!covered.includes(playType)) covered.push(playType);
    }
    for (const [playerId, bucket] of Object.entries(prior.players ?? {})) {
      if (!players[playerId]) players[playerId] = bucket;
    }
    for (const [abbr, bucket] of Object.entries(prior.defenses ?? {})) {
      for (const [playType, line] of Object.entries(bucket)) {
        if (!defenses[abbr]?.[playType]) {
          (defenses[abbr] ??= {})[playType] = line;
        }
      }
    }
  }
} catch {
  // No earlier snapshot to merge.
}

const output: PlayTypesFile = {
  meta: {
    generatedAt: new Date().toISOString(),
    season,
    playTypes: covered,
    source: "stats.nba.com synergyplaytypes (offense, defense)",
  },
  players,
  defenses,
};

await mkdir(path.dirname(OUT_FILE), { recursive: true });
await writeFile(OUT_FILE, `${JSON.stringify(output)}\n`);

const size = (JSON.stringify(output).length / 1024).toFixed(0);
console.log(
  `\nWrote public/play-types.json · ${Object.keys(players).length} players · ${Object.keys(defenses).length} defenses · ${size} KB`,
);

// Report missing Synergy rows separately from ESPN scoring finishes.
const uncovered = [...new Map(board.rows.map((row) => [row.playerId, row.name])).entries()]
  .filter(([playerId]) => !players[playerId])
  .map(([, name]) => name);
if (uncovered.length) {
  console.log(
    `\n${uncovered.length} board player(s) came back with no Synergy rows: ${uncovered.join(", ")}`,
  );
}

if (unmatchedFeed.size) {
  const named = [...unmatchedFeed.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([label, points]) => `${label} ${points.toFixed(1)} pts`);
  console.log(
    `\n${unmatchedFeed.size} feed player(s) matched no board id: ${named.join(", ")}${
      unmatchedFeed.size > 20 ? " …" : ""
    }`,
  );
}

if (failed.length) {
  console.log(`\n${failed.length} play type(s) failed: ${failed.join(", ")}. Run again to retry them.`);
  process.exit(1);
}

console.log(
  '\nNext: git add public/play-types.json && git commit -m "Add play-type splits" && git push',
);
