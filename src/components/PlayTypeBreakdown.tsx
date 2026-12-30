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
  /** Tonight's opponent's league rank against it; null when we have no data. */
  rank: number | null;
}

// Largest-remainder rounding keeps the displayed whole percentages at 100.
function percentages(rows: PlayTypeRow[]) {
  const total = rows.reduce((sum, row) => sum + row.points, 0);
  const values = new Map<string, number>();
  if (!total) return values;
  let remaining = 100;
  const fractions = rows.map(({ key, points }) => {
    const exact = (100 * points) / total;
    const whole = Math.floor(exact);
    values.set(key, whole);
    remaining -= whole;
    return { key, fraction: exact - whole };
  });
  fractions.sort((a, b) => b.fraction - a.fraction);
  for (const { key } of fractions.slice(0, remaining)) {
    values.set(key, (values.get(key) ?? 0) + 1);
  }
  return values;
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
  freeThrowPoints,
}: {
  playerId: string;
  opponentAbbr: string;
  opponentId?: string;
  position: Position;
  /** Season average supplied by the profile. */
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
      return entries
        .map(([key, points]) => ({
          key,
          label: LABELS[key] ?? key,
          points: points / fallback.games,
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
    const list: PlayTypeRow[] = Object.entries(bucket)
      .filter(([key]) => key !== "FreeThrows")
      .map(([key, line]) => ({
        key,
        label: LABELS[key] ?? key,
        points: line.points,
        rank: data?.defenses[opponentAbbr]?.[key]?.rank ?? null,
      }));

    if (freeThrowPoints > 0) {
      list.push({
        key: "FreeThrows",
        label: LABELS.FreeThrows,
        points: freeThrowPoints,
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
  ]);

  // Synergy credits foul shots to the originating play. ESPN counts them separately.
  const plays = rows.filter((row) => row.key !== "FreeThrows");
  const freeThrows = rows.filter((row) => row.key === "FreeThrows");
  const shares = percentages(fallback ? rows : plays);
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

          {[...plays, ...freeThrows].map((row) => {
            const isFreeThrow = row.key === "FreeThrows";
            const onDark =
              row.rank !== null && (row.rank <= 6 || row.rank > 24);
            return (
              <div
                key={row.key}
                className={cn(
                  "grid grid-cols-[1fr_auto_auto] items-center gap-x-4 border-b border-border/60 py-2.5 text-[12px] last:border-b-0 sm:grid-cols-[1fr_7rem_7rem]",
                  isFreeThrow && "mt-1 border-t-2 border-foreground/30 pt-3",
                )}
              >
                <span className="min-w-0">
                  {row.label}
                  {isFreeThrow && !fallback && plays.length > 0 && (
                    <span className="block text-[10px] text-muted-foreground">
                      Included above
                    </span>
                  )}
                </span>
                <span className="text-right tabular-nums">
                  {row.points.toFixed(1)}
                  {shares.has(row.key) && (
                    <span className="ml-1.5 text-[10px] text-muted-foreground">
                      {shares.get(row.key)}%
                    </span>
                  )}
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
