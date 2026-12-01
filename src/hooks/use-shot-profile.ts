import { useEffect, useState } from "react";

/** One floor zone for one player: makes, attempts, and the share of his shots. */
export interface ShotZoneLine {
  fgm: number;
  fga: number;
  /** 0-1. */
  fgPct: number;
  /** Share of the player's tracked attempts taken from here, 0-1. */
  share: number;
}

/** What a defense gives up from one zone, and where that ranks league-wide. */
export interface ShotZoneDefense {
  /** 0-1. */
  fgPct: number;
  /** 1 = allows the lowest percentage, 30 = the highest. */
  rank: number;
}

/** One shot type from the tracking feed: attempts per game and the make rate. */
export interface ShotTypeLine {
  fga: number;
  /** 0-1. */
  fgPct: number;
}

export interface ShotProfileFile {
  meta: {
    generatedAt: string;
    season: string;
    zones: string[];
    source: string;
  };
  players: Record<
    string,
    { zones: Record<string, ShotZoneLine>; types?: Record<string, ShotTypeLine> }
  >;
  defenses: Record<string, Record<string, ShotZoneDefense>>;
}

/**
 * Shot locations and shot types come from stats.nba.com, which blocks every
 * cloud IP we have, so `scripts/sync-shots.ts` writes them from a home
 * connection and the file is committed to public/shot-profile.json. Optional:
 * without it the profile omits both panels.
 */
let pending: Promise<ShotProfileFile | null> | null = null;

function loadShotProfile(): Promise<ShotProfileFile | null> {
  pending ??= fetch(`${import.meta.env.BASE_URL}shot-profile.json`)
    .then((response) => (response.ok ? (response.json() as Promise<ShotProfileFile>) : null))
    .catch(() => null);
  return pending;
}

export function useShotProfile(): { data: ShotProfileFile | null; loading: boolean } {
  const [data, setData] = useState<ShotProfileFile | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    void loadShotProfile().then((file) => {
      if (!alive) return;
      setData(file);
      setLoading(false);
    });
    return () => {
      alive = false;
    };
  }, []);

  return { data, loading };
}
