import { useShotProfile } from "@/hooks/use-shot-profile";
import { ordinal, rankTone } from "@/lib/dvp";
import { cn } from "@/lib/utils";

/** Zones in the order a shot chart lists them, deep to the arc. */
const ZONES: Array<{ key: string; label: string }> = [
  { key: "rim", label: "Restricted area" },
  { key: "paint", label: "Paint (non-RA)" },
  { key: "mid", label: "Mid-range" },
  { key: "corner3", label: "Corner 3" },
  { key: "arc3", label: "Above the break 3" },
];

/** The three shot types the tracking feed and the shot chart can both answer. */
const TYPES: Array<{ key: string; label: string }> = [
  { key: "catchShoot", label: "C&S" },
  { key: "short", label: "< 10 ft" },
  { key: "pullUp", label: "Pull up" },
];

function pct(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function RankChip({
  rank,
  opponentAbbr,
  what,
}: {
  rank: number | null;
  opponentAbbr: string;
  what: string;
}) {
  if (rank === null) {
    return (
      <span className="text-[10px] uppercase tracking-[0.1em] text-muted-foreground">
        N/A
      </span>
    );
  }
  return (
    <span
      title={`${opponentAbbr} is ${ordinal(rank)} in the league against ${what}`}
      className={cn(
        "inline-flex h-6 min-w-[2.25rem] items-center justify-center rounded-[3px] px-1.5 text-[10px] font-medium tabular-nums",
        rankTone(rank),
        rank <= 6 || rank > 24 ? "text-white" : "text-foreground",
      )}
    >
      #{rank}
    </span>
  );
}

function Empty({ children }: { children: string }) {
  return (
    <p className="mt-5 border border-dashed border-border px-4 py-8 text-center text-[12px] leading-5 text-muted-foreground">
      {children}
    </p>
  );
}

/**
 * Where a player shoots from, and how well tonight's defense defends those
 * same spots — the two halves of a shot chart the box score never shows.
 * Season snapshots pulled by `scripts/sync-shots.ts` on a home connection.
 */
export function ShootingZones({
  playerId,
  opponentAbbr,
}: {
  playerId: string;
  opponentAbbr: string;
}) {
  const { data, loading } = useShotProfile();
  const player = data?.players[playerId];
  const zones = player?.zones ?? {};
  const rows = ZONES.filter((zone) => zones[zone.key]?.fga);
  const defense = data?.defenses[opponentAbbr] ?? {};

  return (
    <section className="mt-6 border border-border p-4 sm:p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-[10px] uppercase tracking-[0.16em] text-muted-foreground">
          Shooting zones
        </p>
        <p className="text-[9px] uppercase tracking-[0.1em] text-muted-foreground">
          {data?.meta.season ? `${data.meta.season} season` : "season splits"}
        </p>
      </div>

      {loading ? (
        <p className="mt-6 px-4 py-8 text-center text-[12px] text-muted-foreground">
          Loading shot zones…
        </p>
      ) : !rows.length ? (
        <Empty>
          {data
            ? "No shot-location splits for this player yet. The panel fills in after the next shot sync."
            : "Shot locations are pulled from stats.nba.com, which only answers a home connection. Run `bun run sync:shots` on your PC, commit public/shot-profile.json, and this panel fills in."}
        </Empty>
      ) : (
        <>
          <div className="mt-5 grid grid-cols-[1fr_5.5rem_4.5rem_auto] items-center gap-x-3 border-b border-border pb-2 text-[9px] uppercase tracking-[0.14em] text-muted-foreground">
            <span>Zone</span>
            <span className="text-right">FG</span>
            <span className="text-right">Share</span>
            <span className="text-right">Opp def rank</span>
          </div>

          {rows.map((zone) => {
            const line = zones[zone.key];
            const rank = defense[zone.key]?.rank ?? null;
            return (
              <div
                key={zone.key}
                className="grid grid-cols-[1fr_5.5rem_4.5rem_auto] items-center gap-x-3 border-b border-border/60 py-2.5 text-[12px] last:border-b-0"
              >
                <span className="truncate">{zone.label}</span>
                <span className="text-right tabular-nums">
                  {pct(line.fgPct)}
                  <span className="ml-1.5 text-[10px] text-muted-foreground">
                    {line.fgm}/{line.fga}
                  </span>
                </span>
                <span className="text-right text-[11px] tabular-nums text-muted-foreground">
                  {pct(line.share)}
                </span>
                <span className="text-right">
                  <RankChip
                    rank={rank}
                    opponentAbbr={opponentAbbr}
                    what={`shots from the ${zone.label.toLowerCase()}`}
                  />
                </span>
              </div>
            );
          })}
        </>
      )}

      <p className="mt-4 border-t border-border pt-3 text-[10px] leading-5 text-muted-foreground">
        Where his shots come from this season, how often they go in, and the share
        of his attempts each zone takes. The rank is where tonight's opponent sits
        league-wide on field-goal percentage allowed from that zone (1 = allows the
        lowest). Corner threes combine both corners.
      </p>
    </section>
  );
}

/**
 * Catch-and-shoot, inside ten feet, and pull-ups: the split that says whether a
 * player needs the ball in his hands to score. Attempts come per game.
 */
export function ShotTypeAnalysis({
  playerId,
  opponentAbbr,
}: {
  playerId: string;
  opponentAbbr: string;
}) {
  const { data, loading } = useShotProfile();
  const player = data?.players[playerId];
  const defense = data?.defenses[opponentAbbr] ?? {};

  // "< 10 ft" is the shot-chart zone, so it has a defensive rank even when the
  // tracking feed has nothing for this player.
  const tiles = TYPES.map((type) => {
    if (type.key === "short") {
      const line = player?.zones.short;
      return {
        ...type,
        fgPct: line?.fgPct ?? null,
        fga: line?.fga ?? null,
        rank: defense.short?.rank ?? null,
        detail: line ? `${line.fgm}/${line.fga} this season` : "no chart",
      };
    }
    const line = player?.types?.[type.key];
    return {
      ...type,
      fgPct: line?.fgPct ?? null,
      fga: line?.fga ?? null,
      rank: null,
      detail: line ? `${line.fga} FGA per game` : "no tracking",
    };
  });

  return (
    <section className="mt-6 border border-border p-4 sm:p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-[10px] uppercase tracking-[0.16em] text-muted-foreground">
          Shot type analysis
        </p>
        <p className="text-[9px] uppercase tracking-[0.1em] text-muted-foreground">
          {data?.meta.season ? `${data.meta.season} season` : "season splits"}
        </p>
      </div>

      {loading ? (
        <p className="mt-6 px-4 py-8 text-center text-[12px] text-muted-foreground">
          Loading shot types…
        </p>
      ) : tiles.every((tile) => tile.fgPct === null) ? (
        <Empty>
          {data
            ? "No shot-type splits for this player yet. The panel fills in after the next shot sync."
            : "Shot types are pulled from stats.nba.com, which only answers a home connection. Run `bun run sync:shots` on your PC, commit public/shot-profile.json, and this panel fills in."}
        </Empty>
      ) : (
        <div className="mt-5 grid grid-cols-1 gap-2 sm:grid-cols-3">
          {tiles.map((tile) => (
            <div key={tile.key} className="border border-border px-3 py-2.5">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-[9px] uppercase tracking-[0.14em] text-muted-foreground">
                  {tile.label}
                </span>
                <RankChip
                  rank={tile.rank}
                  opponentAbbr={opponentAbbr}
                  what={`${tile.label} shots`}
                />
              </div>
              <p className="mt-1.5 text-lg font-medium tabular-nums">
                {tile.fgPct === null ? "—" : pct(tile.fgPct)}
              </p>
              <p className="text-[9px] uppercase tracking-[0.1em] text-muted-foreground">
                {tile.detail}
              </p>
            </div>
          ))}
        </div>
      )}

      <p className="mt-4 border-t border-border pt-3 text-[10px] leading-5 text-muted-foreground">
        Field-goal percentage by shot type, with the defense's rank against it
        where the data supports one. Catch-and-shoot and pull-up splits come from
        the league's shot-type tracking; under ten feet comes from the shot chart.
      </p>
    </section>
  );
}
