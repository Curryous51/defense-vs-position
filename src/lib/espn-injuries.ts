import { useEffect, useState } from "react";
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
  gameDates?: Record<string, string>;
}

interface EspnInjuries {
  injuries?: Array<{
    injuries?: Array<{
      status?: string;
      shortComment?: string;
      details?: { returnDate?: string };
      athlete?: {
        id?: string;
        headshot?: { href?: string };
        links?: Array<{ href?: string }>;
      };
    }>;
  }>;
}

const order = ["Out", "Doubtful", "Questionable", "Probable", "Available"];
const weekday = new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: "UTC" });

export function designation(status: string, note: string, date?: string, previous?: string) {
  const generic = /^day-to-day$/i.test(status);
  const day = note.match(/\b(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/i)?.[0];
  // Yesterday's absence often remains in the comment for the next game.
  if (day && date && weekday.format(new Date(date)) !== day) return status;
  const match = note.match(/\b(?:(upgraded|downgraded)(?: from \w+)? to|listed as|considered|is|remains|deemed|now|ruled)\s+(probable|questionable|doubtful|out|available)\b/i);
  const exact = match && order.find(s => s.toLowerCase() === match[2].toLowerCase());
  const current = generic && exact ? exact : status;
  if (current !== "Questionable" && current !== "Doubtful") return current;
  const direction = match?.[1]?.toLowerCase();
  if (direction && exact === current) return current + (direction === "upgraded" ? " ↑" : " ↓");
  if (!previous || !date || !day) return current;
  const prior = order.indexOf(previous.split(" ")[0]);
  if (prior < 0) return current;
  const delta = order.indexOf(current) - prior;
  return delta === 0 ? previous : current + (delta > 0 ? " ↑" : " ↓");
}

export function useInjuryReport() {
  const [report, setReport] = useState(loadInjuryReport);
  useEffect(() => {
    if (report && Date.now() - Date.parse(report.fetchedAt) < 60_000) return;
    let active = true;
    fetchInjuryReport().then(next => {
      if (!active) return;
      saveInjuryReport(next);
      setReport(next);
    }).catch(() => { /* Keep the snapshot when ESPN is unavailable. */ });
    return () => { active = false; };
  }, [report]);
  return [report, setReport] as const;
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
  const previous = loadInjuryReport();
  const gameDates: Record<string, string> = {};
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
      if (!id || !entry.status) continue;
      const raw = entry.details?.returnDate;
      const date = raw && Number.isFinite(Date.parse(raw)) ? raw.slice(0, 10) : undefined;
      const note = entry.shortComment ?? "";
      const prior = date && previous?.gameDates?.[id] === date ? previous.statuses[id] : undefined;
      statuses[id] = designation(entry.status, note, date, prior);
      if (date && note.includes(weekday.format(new Date(date)))) gameDates[id] = date;
    }
  }
  if (!Object.keys(statuses).length) throw new Error("ESPN returned an empty report.");
  return { fetchedAt: new Date().toISOString(), statuses, gameDates };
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
