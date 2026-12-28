import type { Snapshot } from "@/lib/dvp";

/**
 * Live ESPN injury report for the matchup board's "Update injuries" button.
 *
 * The backend-free build has no server, and the browser can call ESPN's web
 * host directly (it sends `Access-Control-Allow-Origin: *`). The same host is
 * used by the data sync, so the button and the snapshot read the same report.
 */
const INJURIES_URL =
  "https://site.web.api.espn.com/apis/site/v2/sports/basketball/nba/injuries";
const STORAGE_KEY = "dvp.injury-report";

export interface InjuryReport {
  /** When this browser fetched the report (ISO). */
  fetchedAt: string;
  /** ESPN athlete id → status, for every listed player. */
  statuses: Record<string, string>;
}

interface EspnInjuries {
  injuries?: Array<{
    injuries?: Array<{
      status?: string;
      athlete?: {
        id?: string;
        headshot?: { href?: string };
        links?: Array<{ href?: string }>;
      };
    }>;
  }>;
}

/** Pulls the injury report and indexes it by ESPN athlete id. */
export async function fetchInjuryReport(): Promise<InjuryReport> {
  const response = await fetch(INJURIES_URL, {
    headers: { accept: "application/json" },
    cache: "no-store",
  });
  if (!response.ok) {
    throw new Error(`ESPN returned ${response.status}.`);
  }
  const json = (await response.json()) as EspnInjuries;
  const statuses: Record<string, string> = {};
  for (const group of json.injuries ?? []) {
    for (const entry of group.injuries ?? []) {
      // The record `id` is the injury, not the athlete; the athlete id lives
      // in the headshot and player-card links.
      const athlete = entry.athlete;
      const id =
        athlete?.id ??
        athlete?.headshot?.href?.match(/\/id\/(\d+)\./)?.[1] ??
        athlete?.links
          ?.find((link) => link.href?.includes("/id/"))
          ?.href?.match(/\/id\/(\d+)/)?.[1];
      if (id && entry.status) statuses[String(id)] = entry.status;
    }
  }
  return { fetchedAt: new Date().toISOString(), statuses };
}

/** The last report fetched in this tab, so it survives opening a profile. */
export function loadInjuryReport(): InjuryReport | null {
  try {
    const saved = window.sessionStorage.getItem(STORAGE_KEY);
    if (!saved) return null;
    const parsed = JSON.parse(saved) as InjuryReport;
    if (!parsed || typeof parsed.statuses !== "object" || !parsed.fetchedAt) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function saveInjuryReport(report: InjuryReport): void {
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(report));
  } catch {
    // Private browsing: the report just won't survive a reload.
  }
}

/**
 * A copy of the snapshot with every player's injury status replaced by the
 * live report. A player who is no longer listed loses the old tag. Without a
 * report the snapshot passes through untouched.
 */
export function applyInjuryReport(
  data: Snapshot,
  report: InjuryReport | null,
): Snapshot {
  if (!report) return data;
  const withStatuses = (players: Snapshot["lineups"][string]) =>
    players.map((player) => ({
      ...player,
      injuryStatus: report.statuses[player.id] ?? null,
    }));
  const lineups: Snapshot["lineups"] = {};
  for (const [teamId, players] of Object.entries(data.lineups)) {
    lineups[teamId] = withStatuses(players);
  }
  let bench = data.bench;
  if (data.bench) {
    bench = {};
    for (const [teamId, players] of Object.entries(data.bench)) {
      bench[teamId] = withStatuses(players);
    }
  }
  return { ...data, lineups, bench };
}
