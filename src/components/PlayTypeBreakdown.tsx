import { usePlayTypes } from "@/hooks/use-play-types";
import { ordinal, rankTone } from "@/lib/dvp";
import { cn } from "@/lib/utils";
import { useMemo } from "react";

/** Synergy keys are squeezed; the table spells them out. */
const LABELS: Record<string, string> = {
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
  seasonPoints,
  freeThrowPoints,
}: {
  playerId: string;
  opponentAbbr: string;
  /** Player's points per game this season, the denominator for the share. */
  seasonPoints: number;
  /** Player's made free throws per game this season. */
  freeThrowPoints: number;
}) {
  const { data, loading } = usePlayTypes();

  const hasSynergyRows = Boolean(data && Object.keys(data.players[playerId] ?? {}).length);

  const rows = useMemo<PlayTypeRow[]>(() => {
    const bucket = data?.players[playerId] ?? {};
    const tracked = Object.values(bucket).reduce((sum, line) => sum + line.points, 0);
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
        rank: null,
      });
    }

    return list.sort((a, b) => b.points - a.points);
  }, [data, freeThrowPoints, opponentAbbr, playerId, seasonPoints]);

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
          {season ? `${season} season` : "season splits"}
          {syncedAt ? ` · synced ${syncedAt}` : ""}
        </p>
      </div>

      {loading ? (
        <p className="mt-6 px-4 py-8 text-center text-[12px] text-muted-foreground">
          Loading play types…
        </p>
      ) : !rows.length ? (
        <p className="mt-6 border border-dashed border-border px-4 py-8 text-center text-[12px] leading-5 text-muted-foreground">
          {data
            ? "No play-type splits for this player yet. The table fills in after the next play-type sync."
            : "Play-type splits are pulled from stats.nba.com, which only answers a home connection. Run `bun run sync:play-types` on your PC, commit public/play-types.json, and this table fills in."}
        </p>
      ) : (
        <>
          <div className="mt-5 grid grid-cols-[1fr_auto_auto] items-center gap-x-4 border-b border-border pb-2 text-[9px] uppercase tracking-[0.14em] text-muted-foreground sm:grid-cols-[1fr_7rem_7rem]">
            <span>Play type</span>
            <span className="text-right">Player points</span>
            <span className="text-right">Opp def rank</span>
          </div>

          {!hasSynergyRows && (
            <p className="border-b border-border/60 py-2.5 text-[11px] leading-5 text-muted-foreground">
              No Synergy play-type splits for this player in the {syncedAt || "last"}{" "}
              sync. They arrive with the next play-type sync.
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
                      title={`${opponentAbbr} is ${ordinal(row.rank)} in the league against ${row.label.toLowerCase()}`}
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

      <p className="mt-4 border-t border-border pt-3 text-[10px] leading-5 text-muted-foreground">
        Points per game created out of each action, the share of his scoring it
        accounts for, and where tonight's opponent ranks league-wide defending
        it (1 = allows the least, 30 = the most). Free throws come from the box
        score; the rest are Synergy season splits, refreshed weekly.
      </p>
    </section>
  );
}
