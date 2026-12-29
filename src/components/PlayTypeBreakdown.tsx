import scoring from "@/data/scoring-plays.json";
import { defenseRank } from "@/lib/defense-rank";
import {
  PLAY_TYPE_LABELS as LABELS,
  usePlayTypes,
} from "@/hooks/use-play-types";
import { ordinal, rankTone, type Position } from "@/lib/dvp";
import { cn } from "@/lib/utils";
import { useMemo } from "react";

const finishes: Record<
  string,
  { games: number; points: Record<string, number> }
> = scoring.players;
const allowed: Record<string, Record<string, number>> = scoring.ranks;

interface PlayTypeRow {
  key: string;
  label: string;
  /** Points per game created this way. */
  points: number;
  /** Share of the player's total points, 0-1. */
  share: number;
  /** Tonight's opponent's league rank against it; null when we have no data. */
  rank: number | null;
}

/**
 * How a player actually scores, and how tonight's defense defends each of those
 * actions. The splits are Synergy season snapshots pulled from a home
 * connection by `scripts/sync-play-types.ts`; free throws are computed from the
 * box-score log because Synergy does not track them as a play type.
 */
export function PlayTypeBreakdown({
  playerId,
  opponentAbbr,
  opponentId,
  position,
  seasonPoints,
  freeThrowPoints,
}: {
  playerId: string;
  opponentAbbr: string;
  opponentId?: string;
  position: Position;
  /** Player's points per game this season, the denominator for the share. */
  seasonPoints: number;
  /** Player's made free throws per game this season. */
  freeThrowPoints: number;
}) {
  const { data, loading } = usePlayTypes();

  const hasSynergyRows = Boolean(
    data && Object.keys(data.players[playerId] ?? {}).length,
  );

  const fallback =
    !hasSynergyRows && (!data || data.meta.season === scoring.season)
      ? finishes[playerId]
      : undefined;

  const rows = useMemo<PlayTypeRow[]>(() => {
    if (fallback) {
      const entries = Object.entries(fallback.points);
      const total = entries.reduce((sum, [, points]) => sum + points, 0);
      return entries
        .map(([key, points]) => ({
          key,
          label: LABELS[key] ?? key,
          points: points / fallback.games,
          share: total ? points / total : 0,
          rank:
            key === "FreeThrows"
              ? defenseRank(opponentId, position, "fta")
              : opponentId
                ? (allowed[opponentId]?.[key] ?? null)
                : null,
        }))
        .sort((a, b) => b.points - a.points);
    }
    const bucket = data?.players[playerId] ?? {};
    const tracked = Object.values(bucket).reduce(
      (sum, line) => sum + line.points,
      0,
    );
    const total = seasonPoints > 0 ? seasonPoints : tracked;

    const list: PlayTypeRow[] = Object.entries(bucket).map(([key, line]) => ({
      key,
      label: LABELS[key] ?? key,
      points: line.points,
      share: total > 0 ? line.points / total : line.share,
      rank: data?.defenses[opponentAbbr]?.[key]?.rank ?? null,
    }));

    if (freeThrowPoints > 0) {
      list.push({
        key: "FreeThrows",
        label: LABELS.FreeThrows,
        points: freeThrowPoints,
        share: total > 0 ? freeThrowPoints / total : 0,
        rank: defenseRank(opponentId, position, "fta"),
      });
    }

    return list.sort((a, b) => b.points - a.points);
  }, [
    data,
    fallback,
    freeThrowPoints,
    opponentAbbr,
    opponentId,
    position,
    playerId,
    seasonPoints,
  ]);

  const season = data?.meta.season ?? "";
  const syncedAt = data?.meta.generatedAt
    ? new Date(data.meta.generatedAt).toLocaleDateString("en-GB", {
        day: "numeric",
        month: "short",
      })
    : "";

  return (
    <section className="mt-6 border border-border p-4 sm:p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-[10px] uppercase tracking-[0.16em] text-muted-foreground">
          Play type analysis
        </p>
        <p className="text-[9px] uppercase tracking-[0.1em] text-muted-foreground">
          {fallback
            ? scoring.season + " · ESPN · " + fallback.games + " games"
            : season
              ? `${season} season`
              : "season splits"}
          {!fallback && syncedAt ? ` · synced ${syncedAt}` : ""}
        </p>
      </div>

      {loading ? (
        <p className="mt-6 px-4 py-8 text-center text-[12px] text-muted-foreground">
          Loading play types…
        </p>
      ) : !rows.length ? (
        <p className="mt-6 border border-dashed border-border px-4 py-8 text-center text-[12px] leading-5 text-muted-foreground">
          No scoring breakdown available for this player yet.
        </p>
      ) : (
        <>
          <div className="mt-5 grid grid-cols-[1fr_auto_auto] items-center gap-x-4 border-b border-border pb-2 text-[9px] uppercase tracking-[0.14em] text-muted-foreground sm:grid-cols-[1fr_7rem_7rem]">
            <span>Play type</span>
            <span className="text-right">Player points</span>
            <span className="text-right">Opp def rank</span>
          </div>

          {fallback && (
            <p className="border-b border-border/60 py-2.5 text-[11px] leading-5 text-muted-foreground">
              ESPN scoring plays · Opponent ranks by points allowed per game.
              Free throws use FTA allowed by position.
            </p>
          )}

          {rows.map((row) => {
            const onDark =
              row.rank !== null && (row.rank <= 6 || row.rank > 24);
            return (
              <div
                key={row.key}
                className="grid grid-cols-[1fr_auto_auto] items-center gap-x-4 border-b border-border/60 py-2.5 text-[12px] last:border-b-0 sm:grid-cols-[1fr_7rem_7rem]"
              >
                <span className="truncate">{row.label}</span>
                <span className="text-right tabular-nums">
                  {row.points.toFixed(1)}
                  <span className="ml-1.5 text-[10px] text-muted-foreground">
                    {Math.round(row.share * 100)}%
                  </span>
                </span>
                <span className="text-right">
                  {row.rank !== null ? (
                    <span
                      className={cn(
                        "inline-flex h-6 min-w-[2.25rem] items-center justify-center rounded-[3px] px-1.5 text-[10px] font-medium tabular-nums",
                        rankTone(row.rank),
                        onDark ? "text-white" : "text-foreground",
                      )}
                      title={
                        row.key === "FreeThrows"
                          ? `${opponentAbbr} ranks ${ordinal(row.rank)} in free throw attempts allowed to ${position}s`
                          : fallback
                            ? `${opponentAbbr} ranks ${ordinal(row.rank)} in points allowed per game on this finish`
                            : `${opponentAbbr} is ${ordinal(row.rank)} in the league against ${row.label.toLowerCase()}`
                      }
                    >
                      #{row.rank}
                    </span>
                  ) : (
                    <span className="text-[10px] uppercase tracking-[0.1em] text-muted-foreground">
                      N/A
                    </span>
                  )}
                </span>
              </div>
            );
          })}
        </>
      )}
    </section>
  );
}
