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
    /** NBA player id → board id, so a league-wide snapshot answers the board. */
    boardIds?: Record<string, string>;
  };
  players: Record<
    string,
    {
      /** The league's name and club, so a board id can still find him. */
      name?: string;
      teamAbbr?: string;
      zones: Record<string, ShotZoneLine>;
      types?: Record<string, ShotTypeLine>;
    }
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

/**
 * The sync stores every player in the league under his NBA id, but the board
 * asks with its own (ESPN) ids, so each board player is aliased to his row here.
 */
function withBoardIds(file: ShotProfileFile): ShotProfileFile {
  for (const [nbaId, boardId] of Object.entries(file.meta.boardIds ?? {})) {
    const line = file.players[nbaId];
    if (line && !file.players[boardId]) file.players[boardId] = line;
  }
  return file;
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
 * One player's line. The board changes every day, and a snapshot is a few days
 * old, so a board player the sync never saw has no alias and his panels came up
 * empty. His name is stable, so it finds him anyway; the club breaks a tie
 * between two players of the same name.
 */
export function shotProfilePlayer(
  file: ShotProfileFile | null,
  playerId: string,
  name?: string,
  teamAbbr?: string,
): ShotProfileFile["players"][string] | undefined {
  if (!file) return undefined;
  const exact = file.players[playerId];
  if (exact) return exact;
  if (!name) return undefined;
  const key = nameKey(name);
  const matches = Object.values(file.players).filter(
    (line) => line.name && nameKey(line.name) === key,
  );
  if (matches.length === 1) return matches[0];
  return matches.find((line) => teamAbbr && line.teamAbbr === teamAbbr);
}

function loadShotProfile(): Promise<ShotProfileFile | null> {
  pending ??= fetch(`${import.meta.env.BASE_URL}shot-profile.json`)
    .then((response) =>
      response.ok ? (response.json() as Promise<ShotProfileFile>) : null,
    )
    .then((file) => (file ? withBoardIds(file) : null))
    .catch(() => null);
  return pending;
}

export function useShotProfile(): {
  data: ShotProfileFile | null;
  loading: boolean;
} {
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
