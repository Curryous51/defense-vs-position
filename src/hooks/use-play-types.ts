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

/** Synergy keys are squeezed; the UI spells them out. */
export const PLAY_TYPE_LABELS: Record<string, string> = {
  Isolation: "Isolation",
  Transition: "Transition",
  PRBallHandler: "PnR Ball Handler",
  PRRollman: "PnR Roll Man",
  Postup: "Post Up",
  Spotup: "Spot Up",
  Handoff: "Handoff",
  Cut: "Cut",
  OffScreen: "Off Screen",
  Putbacks: "Putbacks",
  Misc: "Misc",
  FreeThrows: "Free Throws",
};

/** A play type must be more than this share of a player's scoring to count. */
export const PTA_MIN_SHARE = 0.2;

/** Rank 1 allows the least, so any rank above this is a good matchup. */
export const PTA_GOOD_RANK = 15;

/** The play-type read for one player against tonight's defense. */
export interface PlayTypeMatchup {
  /** Counted play types tonight's defense ranks above #15 against. */
  good: number;
  /** Play types over the share cut with an opponent rank. */
  total: number;
  /** One line per counted play type, for the cell tooltip. */
  detail: string;
}

/**
 * P.T.A looks at the actions that make up more than 20% of a player's scoring,
 * free throws aside, and asks how good tonight's defense is against each one: a
 * rank above #15 is a good matchup, #15 or better is a tough one. Some players
 * spread their scoring so evenly that no action clears the 20% cut (Sengun's
 * top action is 19.4%); then the top action(s) count instead of a dash.
 */
export function playTypeMatchup(
  data: PlayTypesFile | null,
  playerId: string,
  opponentAbbr: string,
): PlayTypeMatchup | null {
  const bucket = data?.players[playerId];
  if (!bucket) return null;
  const defense = data?.defenses[opponentAbbr];

  const ranked: Array<{ label: string; rank: number; share: number }> = [];
  for (const [key, line] of Object.entries(bucket)) {
    if (key === "FreeThrows") continue;
    const rank = defense?.[key]?.rank;
    if (!rank) continue;
    ranked.push({ label: PLAY_TYPE_LABELS[key] ?? key, rank, share: line.share });
  }
  let counted = ranked.filter((row) => row.share > PTA_MIN_SHARE);
  if (!counted.length && ranked.length) {
    const top = Math.max(...ranked.map((row) => row.share));
    counted = ranked.filter((row) => row.share === top);
  }
  if (!counted.length) return null;

  counted.sort((a, b) => b.rank - a.rank);
  const good = counted.filter((row) => row.rank > PTA_GOOD_RANK).length;
  return {
    good,
    total: counted.length,
    detail: counted
      .map(
        (row) =>
          `${row.label} #${row.rank} ${row.rank > PTA_GOOD_RANK ? "good" : "tough"}`,
      )
      .join(" · "),
  };
}

/**
 * Synergy play types come from stats.nba.com, which blocks every cloud IP we
 * have, so `scripts/sync-play-types.ts` writes them from a home connection and
 * the file is committed to public/play-types.json. Optional: without it the
 * profile simply omits the play-type table.
 */
let pending: Promise<PlayTypesFile | null> | null = null;

function loadPlayTypes(): Promise<PlayTypesFile | null> {
  pending ??= fetch(`${import.meta.env.BASE_URL}play-types.json`, { cache: "no-cache" })
    .then((response) => (response.ok ? (response.json() as Promise<PlayTypesFile>) : null))
    .catch(() => null)
    .finally(() => { pending = null; });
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
