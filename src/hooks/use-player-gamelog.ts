import type { GameLineFields } from "@/lib/hit-rate";
import { useEffect, useState } from "react";

const GAMELOG =
  "https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/athletes";

interface EspnEvent {
  id: string;
  gameDate: string;
  atVs?: string;
  homeTeamId?: string;
  awayTeamId?: string;
  homeTeamScore?: string;
  awayTeamScore?: string;
  gameResult?: string;
  opponent?: { id?: string; abbreviation?: string };
  team?: { id?: string };
}

interface EspnGamelog {
  labels?: string[];
  events?: Record<string, EspnEvent>;
  seasonTypes?: Array<{
    categories?: Array<{
      events?: Array<{ eventId?: string; stats?: string[] }>;
    }>;
  }>;
}

/** "19" and "19:35" both mean 19 minutes. */
function minutes(value: string | undefined): number {
  if (!value) return 0;
  const parsed = Number(value.split(":")[0]);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** "2-8" read as made and attempted. */
function pair(value: string | undefined): [number, number] {
  if (!value) return [0, 0];
  const [made, tried] = value.split("-").map(Number);
  return [made || 0, tried || 0];
}

function num(value: string | undefined): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Read an ESPN game log into the same shape the board snapshot carries.
 *
 * Players without a prop tonight are not in the snapshot's history, so this
 * fetches their log straight from ESPN. That endpoint answers the browser
 * directly (CORS is open), so the static build can show the same chart the
 * board players get.
 */
function parse(data: EspnGamelog): GameLineFields[] {
  const labels = data.labels ?? [];
  const at = (name: string) => labels.indexOf(name);
  const iMin = at("MIN");
  const iFg = at("FG");
  const iThree = at("3PT");
  const iFt = at("FT");
  const iReb = at("REB");
  const iAst = at("AST");
  const iPts = at("PTS");
  const events = data.events ?? {};
  const games: GameLineFields[] = [];
  const seen = new Set<string>();

  for (const season of data.seasonTypes ?? []) {
    for (const category of season.categories ?? []) {
      for (const line of category.events ?? []) {
        const id = line.eventId;
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const event = events[id];
        const stats = line.stats;
        if (!event || !stats) continue;

        const teamId = event.team?.id;
        const home = teamId ? teamId === event.homeTeamId : event.atVs === "vs";
        const teamScore = home ? event.homeTeamScore : event.awayTeamScore;
        const otherScore = home ? event.awayTeamScore : event.homeTeamScore;
        const score = [
          event.gameResult ?? "",
          teamScore && otherScore ? `${teamScore}-${otherScore}` : "",
        ]
          .filter(Boolean)
          .join(" ");
        const [fgm, fga] = pair(iFg >= 0 ? stats[iFg] : undefined);
        const [tpm, tpa] = pair(iThree >= 0 ? stats[iThree] : undefined);
        const [ftm, fta] = pair(iFt >= 0 ? stats[iFt] : undefined);
        const pts = iPts >= 0 ? num(stats[iPts]) : 0;
        const reb = iReb >= 0 ? num(stats[iReb]) : 0;
        const ast = iAst >= 0 ? num(stats[iAst]) : 0;

        games.push({
          date: event.gameDate,
          opponentId: event.opponent?.id ?? "",
          opponentAbbr: event.opponent?.abbreviation ?? "",
          home,
          minutes: iMin >= 0 ? minutes(stats[iMin]) : 0,
          pts,
          reb,
          ast,
          tpm,
          pra: pts + reb + ast,
          fgm,
          fga,
          tpa,
          ftm,
          fta,
          score,
        });
      }
    }
  }

  return games.sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * ESPN game log for one player and season. Only fetched when asked for, so
 * board players keep using the snapshot they already have.
 */
export async function fetchPlayerGames(
  playerId: string,
  season: number,
): Promise<GameLineFields[]> {
  const response = await fetch(
    `${GAMELOG}/${encodeURIComponent(playerId)}/gamelog?season=${season}`,
  );
  return response.ok ? parse(await response.json()) : [];
}

export function usePlayerGamelog(
  playerId: string | undefined,
  season: number,
  enabled: boolean,
): { games: GameLineFields[]; loading: boolean } {
  const [games, setGames] = useState<GameLineFields[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!enabled || !playerId) {
      setGames([]);
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    setGames([]);
    fetchPlayerGames(playerId, season)
      .then((data) => {
        if (active) setGames(data);
      })
      .catch(() => {
        if (active) setGames([]);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [enabled, playerId, season]);

  return { games, loading };
}
