import {
  trackingName,
  type HistoricalTracking,
  type TrackingPair,
} from "@/lib/tracking-history";
import { useEffect, useState } from "react";

/** [potential assists, rebound chances] for one player in one game. */
export type TrackingRow = TrackingPair;

export interface TrackingFile {
  meta: {
    generatedAt: string;
    season: string;
    dates: string[];
    games: number;
    source: string;
  };
  /** playerId -> game date (Eastern, YYYY-MM-DD) -> numbers. */
  players: Record<string, Record<string, TrackingRow>>;
}

/**
 * NBA tracking numbers are fetched from stats.nba.com by
 * `scripts/sync-tracking.ts` on a home connection and committed to
 * public/tracking.json, because the NBA blocks every cloud IP we have. The file
 * is optional: if it is missing the profile simply omits those two lines.
 * Games are keyed by their NBA (Eastern) date, which is how the league
 * publishes its nightly tables.
 */
let pending: Promise<TrackingFile | null> | null = null;

function loadTracking(): Promise<TrackingFile | null> {
  pending ??= fetch(`${import.meta.env.BASE_URL}tracking.json`)
    .then((response) =>
      response.ok ? (response.json() as Promise<TrackingFile>) : null,
    )
    .catch(() => null);
  return pending;
}

const archives = new Map<number, Promise<HistoricalTracking>>();
function loadSeason(year: number) {
  let request = archives.get(year);
  if (!request) {
    request = fetch(`${import.meta.env.BASE_URL}tracking-history/${year}.json`)
      .then(async (response) => {
        if (!response.ok) throw new Error("Historical tracking unavailable");
        return (await response.json()) as HistoricalTracking;
      })
      .catch((): HistoricalTracking => {
        archives.delete(year);
        return {};
      });
    archives.set(year, request);
  }
  return request;
}

export function useTracking(
  playerId: string | undefined,
  name: string,
  seasons: string,
) {
  const [data, setData] = useState<TrackingFile | null>(null);

  useEffect(() => {
    let alive = true;
    void loadTracking().then((file) => {
      if (alive) setData(file);
    });
    return () => {
      alive = false;
    };
  }, []);

  const [history, setHistory] = useState<{
    key: string;
    rows: Record<string, TrackingRow>;
  }>();
  const key = trackingName(name);
  useEffect(() => {
    if (!key || !seasons) return;
    let alive = true;
    void Promise.all(
      seasons.split(",").map((year) => loadSeason(Number(year))),
    ).then((files) => {
      if (!alive) return;
      const rows: Record<string, TrackingRow> = {};
      for (const file of files) Object.assign(rows, file[key]);
      setHistory({ key, rows });
    });
    return () => {
      alive = false;
    };
  }, [key, seasons]);
  const live = playerId ? data?.players[playerId] : undefined;
  return history?.key === key ? { ...history.rows, ...live } : live;
}
