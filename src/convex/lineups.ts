/**
 * Starting-lineup positions, read from verified box scores.
 *
 * ESPN only labels players G/F/C, and its depth chart is a projection of who
 * *might* start. The five players who actually started a team's last two games
 * are the reliable signal, so each lineup is rebuilt from those box scores: the
 * center takes C, the guards split PG/SG by assists, and the forwards split
 * PF/SF by rebounds.
 */

const ESPN = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba";
const ESPN_CORE =
  "https://sports.core.api.espn.com/v2/sports/basketball/leagues/nba";

export const LINEUP_POSITIONS = ["PG", "SG", "SF", "PF", "C"] as const;
export type LineupPosition = (typeof LINEUP_POSITIONS)[number];

/** One player from a verified starting five. */
export interface VerifiedStarter {
  id: string;
  /** ESPN's coarse role: G, F or C. */
  role: string;
  minutes: number;
  reb: number;
  ast: number;
}

interface EspnSummary {
  boxscore?: {
    players?: Array<{
      team?: { id?: string };
      statistics?: Array<{
        names?: string[];
        keys?: string[];
        athletes?: Array<{
          athlete?: { id?: string; position?: { abbreviation?: string } };
          starter?: boolean;
          didNotPlay?: boolean;
          stats?: string[];
        }>;
      }>;
    }>;
  };
}

interface EspnSchedule {
  events?: Array<{
    id?: string;
    date?: string;
    competitions?: Array<{ status?: { type?: { completed?: boolean } } }>;
  }>;
}

async function getJson<T>(url: string, attempts = 3): Promise<T> {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, {
        headers: { "user-agent": "Mozilla/5.0 (compatible; dvp-board/1.0)" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as T;
    } catch (err) {
      if (i === attempts - 1) throw err;
      await new Promise((resolve) => setTimeout(resolve, 400 * (i + 1)));
    }
  }
  throw new Error(`GET failed: ${url}`);
}

function startersFrom(summary: EspnSummary, teamId: string): VerifiedStarter[] {
  const block = (summary.boxscore?.players ?? []).find(
    (entry) => String(entry.team?.id) === String(teamId),
  );
  const stats = block?.statistics?.[0];
  if (!stats) return [];
  const names = stats.names ?? stats.keys ?? [];
  const value = (row: { stats?: string[] }, key: string) => {
    const index = names.indexOf(key);
    if (index < 0) return 0;
    return Number(String(row.stats?.[index] ?? "0").split("-")[0]) || 0;
  };
  const starters: VerifiedStarter[] = [];
  for (const row of stats.athletes ?? []) {
    if (!row.starter || row.didNotPlay) continue;
    const id = row.athlete?.id;
    if (!id) continue;
    const minutes = value(row, "MIN") || value(row, "minutes");
    if (minutes <= 0) continue;
    starters.push({
      id: String(id),
      role: (row.athlete?.position?.abbreviation ?? "").toUpperCase(),
      minutes,
      reb: value(row, "REB") || value(row, "rebounds"),
      ast: value(row, "AST") || value(row, "assists"),
    });
  }
  return starters;
}

interface EspnDepthChart {
  items?: Array<{
    positions?: Record<
      string,
      {
        position?: { abbreviation?: string };
        athletes?: Array<{ athlete?: { $ref?: string }; rank?: number }>;
      }
    >;
  }>;
}

/** Each player's best slot on the club depth chart, used to order a lineup. */
async function depthPreference(
  teamId: string,
  season: number,
): Promise<Map<string, LineupPosition>> {
  const preferred = new Map<string, LineupPosition>();
  try {
    const json = await getJson<EspnDepthChart>(
      `${ESPN_CORE}/seasons/${season}/teams/${teamId}/depthcharts`,
    );
    const bestRank = new Map<string, number>();
    for (const group of Object.values(json.items?.[0]?.positions ?? {})) {
      const label = (group.position?.abbreviation ?? "").toUpperCase();
      if (!(LINEUP_POSITIONS as readonly string[]).includes(label)) continue;
      for (const entry of group.athletes ?? []) {
        const id = entry.athlete?.$ref?.match(/\/athletes\/(\d+)/)?.[1];
        if (!id) continue;
        const rank = entry.rank ?? 99;
        if ((bestRank.get(id) ?? 99) <= rank) continue;
        bestRank.set(id, rank);
        preferred.set(id, label as LineupPosition);
      }
    }
  } catch {
    // Only used to order the five; the box score still picks them.
  }
  return preferred;
}

/**
 * Five verified starters to five slots. Centers keep C when one started, the
 * two guards are ordered by assists, then the two forwards by rebounds. A slot
 * the roster does not cover falls to the next best player instead.
 */
export function assignLineup(
  starters: VerifiedStarter[],
  preferred?: Map<string, LineupPosition>,
): Map<string, LineupPosition> {
  const slots = new Map<string, LineupPosition>();
  const rest = starters.filter((player) => player.id);
  const take = (
    match: (player: VerifiedStarter) => boolean,
    metric: (player: VerifiedStarter) => number,
  ): VerifiedStarter | undefined => {
    let best = -1;
    rest.forEach((player, index) => {
      if (!match(player)) return;
      if (best < 0 || metric(player) > metric(rest[best])) best = index;
    });
    return best < 0 ? undefined : rest.splice(best, 1)[0];
  };

  // The club depth chart settles the order a box score cannot: which of two
  // guards runs the point, and which of two forwards plays the four. Only slots
  // the player's own role can cover count, so a guard never lands at power
  // forward just because a chart lists him deep there.
  const covers = (role: string, slot: LineupPosition): boolean => {
    const coarse = role.toUpperCase();
    if (slot === "C") return coarse === "C" || coarse === "F";
    if (slot === "PG" || slot === "SG") return coarse === "G" || coarse === "F";
    if (slot === "PF") return coarse === "F" || coarse === "C";
    return coarse === "F" || coarse === "G";
  };
  for (const slot of LINEUP_POSITIONS) {
    const player = take(
      (candidate) =>
        preferred?.get(candidate.id) === slot && covers(candidate.role, slot),
      (candidate) => candidate.minutes,
    );
    if (player) slots.set(player.id, slot);
  }

  const held = (slot: LineupPosition) => [...slots.values()].includes(slot);
  const fill = (slot: LineupPosition, player: VerifiedStarter | undefined) => {
    if (player && !held(slot)) slots.set(player.id, slot);
  };
  const guards = (player: VerifiedStarter) => player.role === "G";
  const forwards = (player: VerifiedStarter) => player.role === "F";
  const assists = (player: VerifiedStarter) => player.ast * 1000 + player.minutes;
  const boards = (player: VerifiedStarter) => player.reb * 1000 + player.minutes;

  // A real center keeps C; a small lineup hands it to its best rebounding
  // forward, never to a guard.
  if (!held("C")) {
    fill(
      "C",
      take((player) => player.role === "C", (player) => player.minutes) ??
        take(forwards, boards) ??
        take(() => true, boards),
    );
  }
  if (!held("PG")) {
    fill("PG", take(guards, assists) ?? take(() => true, assists));
  }
  if (!held("SG")) {
    fill("SG", take(guards, assists) ?? take(() => true, assists));
  }
  if (!held("PF")) {
    fill("PF", take(forwards, boards) ?? take(() => true, boards));
  }
  if (!held("SF")) {
    fill(
      "SF",
      take(forwards, (player) => player.minutes) ??
        take(() => true, (player) => player.minutes),
    );
  }

  // Four-guard lineups have no listed forward for the four, so the better
  // rebounder of the two wings takes PF and the smaller one slides to SF.
  const slotOf = (slot: LineupPosition) =>
    [...slots].find(([, assigned]) => assigned === slot)?.[0];
  const four = slotOf("PF");
  const three = slotOf("SF");
  const fourPlayer = starters.find((player) => player.id === four);
  const threePlayer = starters.find((player) => player.id === three);
  if (
    four &&
    three &&
    threePlayer &&
    fourPlayer &&
    fourPlayer.role === "G" &&
    threePlayer.reb > fourPlayer.reb
  ) {
    slots.set(threePlayer.id, "PF");
    slots.set(fourPlayer.id, "SF");
  }

  return slots;
}

export interface VerifiedLineupOptions {
  /** ESPN season year: 2027 is the 2026-27 season. */
  season: number;
  /** Only games that tipped off before this timestamp count. */
  before: number;
  /** How many recent games form the sample (default 2). */
  games?: number;
  onProgress?: (message: string) => void;
}

/**
 * Player id -> slot for every team, from the starting fives of each team's last
 * `games` completed games. The most recent start wins when a player appears in
 * more than one.
 */
export async function fetchVerifiedLineups(
  teamIds: string[],
  options: VerifiedLineupOptions,
): Promise<Map<string, Map<string, LineupPosition>>> {
  const { season, before, games = 2, onProgress } = options;
  const byTeam = new Map<string, Map<string, LineupPosition>>();
  const queue = [...teamIds];
  let done = 0;

  const worker = async () => {
    while (queue.length) {
      const teamId = queue.shift()!;
      try {
        const schedule = await getJson<EspnSchedule>(
          `${ESPN}/teams/${teamId}/schedule?season=${season}`,
        );
        const recent = (schedule.events ?? [])
          .filter(
            (event) =>
              event.id &&
              event.date &&
              event.competitions?.[0]?.status?.type?.completed &&
              new Date(event.date).getTime() < before,
          )
          .sort((a, b) => String(b.date).localeCompare(String(a.date)))
          .slice(0, games);
        // Both games count as one sample, so a starter who played only one of
        // them still ranks by what he did in it.
        const totals = new Map<string, VerifiedStarter>();
        for (const event of recent) {
          const summary = await getJson<EspnSummary>(
            `${ESPN}/summary?event=${event.id}`,
          );
          for (const starter of startersFrom(summary, teamId)) {
            const existing = totals.get(starter.id);
            totals.set(
              starter.id,
              existing
                ? {
                    ...existing,
                    minutes: existing.minutes + starter.minutes,
                    reb: existing.reb + starter.reb,
                    ast: existing.ast + starter.ast,
                  }
                : starter,
            );
          }
        }
        byTeam.set(teamId, assignLineup([...totals.values()], await depthPreference(teamId, season)));
      } catch {
        byTeam.set(teamId, new Map());
      }
      done += 1;
      if (done % 10 === 0) onProgress?.(`Lineups: ${done}/${teamIds.length} teams`);
    }
  };

  await Promise.all(Array.from({ length: 6 }, worker));
  const found = [...byTeam.values()].filter((slots) => slots.size > 0).length;
  onProgress?.(`Lineups: ${found}/${teamIds.length} teams from verified box scores`);
  return byTeam;
}
