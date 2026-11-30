import { useEffect, useState } from "react";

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
    playTypes: string[];
    source: string;
  };
  players: Record<string, Record<string, PlayTypeLine>>;
  defenses: Record<string, Record<string, PlayTypeDefense>>;
}

/**
 * Synergy play types come from stats.nba.com, which blocks every cloud IP we
 * have, so `scripts/sync-play-types.ts` writes them from a home connection and
 * the file is committed to public/play-types.json. Optional: without it the
 * profile simply omits the play-type table.
 */
let pending: Promise<PlayTypesFile | null> | null = null;

function loadPlayTypes(): Promise<PlayTypesFile | null> {
  pending ??= fetch(`${import.meta.env.BASE_URL}play-types.json`)
    .then((response) => (response.ok ? (response.json() as Promise<PlayTypesFile>) : null))
    .catch(() => null);
  return pending;
}

export function usePlayTypes(): { data: PlayTypesFile | null; loading: boolean } {
  const [data, setData] = useState<PlayTypesFile | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    void loadPlayTypes().then((file) => {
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
