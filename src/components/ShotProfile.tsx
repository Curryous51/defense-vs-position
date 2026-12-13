import { usePlayTypes } from "@/hooks/use-play-types";
import {
  shotProfilePlayer,
  useShotProfile,
  type ShotZoneDefense,
  type ShotZoneLine,
} from "@/hooks/use-shot-profile";
import { ordinal, rankTone } from "@/lib/dvp";
import { cn } from "@/lib/utils";

/** Zones in the order a shot chart lists them, deep to the arc. */
const ZONES: Array<{ key: string; label: string; short: string }> = [
  { key: "rim", label: "Restricted area", short: "RA" },
  { key: "paint", label: "Paint (non-RA)", short: "Paint" },
  { key: "mid", label: "Mid-range", short: "Mid" },
  { key: "corner3", label: "Corner 3", short: "C3" },
  { key: "arc3", label: "Above the break 3", short: "ATB" },
];

/** The three shot types the tracking feed and the shot chart can both answer. */
const TYPES: Array<{ key: string; label: string }> = [
  { key: "catchShoot", label: "C&S" },
  { key: "short", label: "< 10 ft" },
  { key: "pullUp", label: "Pull up" },
];

/**
 * The two shot-type ranks the shot sync writes from the opponent shooting
 * dashboard, which splits every defense's shots faced by shot range. These are
 * the real numbers the tiles name.
 */
const SHOT_TYPE_OF: Record<string, { key: string; against: string }> = {
  catchShoot: { key: "catchShoot", against: "catch-and-shoot shots" },
  pullUp: { key: "pullUp", against: "pull-up shots" },
};

/**
 * Until a shot sync writes those splits, the tiles fall back to the nearest
 * Synergy play types, which every defense is already ranked on: a spot-up is a
 * catch-and-shoot and a pick-and-roll ball handler's shot is a pull-up.
 */
const PLAY_TYPE_OF: Record<string, { key: string; against: string }> = {
  catchShoot: { key: "Spotup", against: "spot-up shots" },
  pullUp: { key: "PRBallHandler", against: "pick-and-roll ball handler shots" },
};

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
 * The half court the zones are drawn on: ten units to the foot, the baseline at
 * the bottom, the hoop 5.25 ft out on the centre line, the paint 16 ft wide and
 * 19 ft deep, the arc at 23.75 ft. Drawing the league's own zones says more at
 * a glance than a list: where he lives on the floor, and where he is good.
 */
interface CourtZone {
  key: string;
  /** The zone's fill: one or more subpaths, in court units. */
  paths: string[];
  /** The above-the-break zone is the court minus the inside of the arc. */
  evenOdd?: boolean;
  /** Where the zone's numbers sit, and how big they are there. */
  labels: Array<{ x: number; y: number; size: number }>;
  /** Wide enough for the makes and attempts under the percentage. */
  roomy?: boolean;
}

/** Where the corner three's straight line meets the arc, from the baseline in. */
const CORNER_Y = 328;

const COURT_ZONES: CourtZone[] = [
  {
    key: "arc3",
    paths: ["M0 0H500V470H0Z", "M30 470V328A237.5 237.5 0 0 1 470 328V470Z"],
    evenOdd: true,
    labels: [{ x: 250, y: 132, size: 11 }],
    roomy: true,
  },
  {
    key: "corner3",
    paths: [`M0 ${CORNER_Y}H30V470H0Z`, `M470 ${CORNER_Y}H500V470H470Z`],
    labels: [
      { x: 15, y: 400, size: 9 },
      { x: 485, y: 400, size: 9 },
    ],
  },
  {
    key: "mid",
    paths: ["M30 470V328A237.5 237.5 0 0 1 470 328V470Z"],
    labels: [{ x: 100, y: 400, size: 11 }],
    roomy: true,
  },
  {
    key: "paint",
    paths: ["M170 470V280H330V470Z"],
    labels: [{ x: 250, y: 360, size: 11 }],
    roomy: true,
  },
  {
    key: "rim",
    paths: ["M210 417.5A40 40 0 0 1 290 417.5Z"],
    labels: [{ x: 250, y: 396, size: 10 }],
  },
];

/** Green where he beats the league from that spot, clay where he trails it. */
function zoneTone(delta: number | null): { fill: string; text: string } {
  if (delta === null)
    return { fill: "fill-match-neutral", text: "fill-foreground" };
  if (delta >= 0.03)
    return { fill: "fill-match-favorable-strong", text: "fill-white" };
  if (delta >= 0.015)
    return { fill: "fill-match-favorable", text: "fill-foreground" };
  if (delta <= -0.03)
    return { fill: "fill-match-tough-strong", text: "fill-white" };
  if (delta <= -0.015)
    return { fill: "fill-match-tough", text: "fill-foreground" };
  return { fill: "fill-match-neutral", text: "fill-foreground" };
}

/**
 * Clay where tonight's defense is stingy from that spot, sage where it is soft.
 * Rank 1 allows the league's lowest percentage there, so the deepest red is the
 * toughest matchup and the deepest green the one to attack.
 */
function matchupFill(rank: number | null): { fill: string; text: string } {
  if (rank === null)
    return { fill: "fill-match-neutral", text: "fill-foreground" };
  if (rank <= 6) return { fill: "fill-match-tough-strong", text: "fill-white" };
  if (rank <= 12) return { fill: "fill-match-tough", text: "fill-foreground" };
  if (rank <= 18)
    return { fill: "fill-match-neutral", text: "fill-foreground" };
  if (rank <= 24)
    return { fill: "fill-match-favorable", text: "fill-foreground" };
  return { fill: "fill-match-favorable-strong", text: "fill-white" };
}

/** The five shades the court and the legend share, toughest matchup first. */
const MATCHUP_SHADES: Array<{ swatch: string; label: string }> = [
  { swatch: "bg-match-tough-strong", label: "stingy" },
  { swatch: "bg-match-tough", label: "tight" },
  { swatch: "bg-match-neutral border border-border", label: "even" },
  { swatch: "bg-match-favorable", label: "loose" },
  { swatch: "bg-match-favorable-strong", label: "soft" },
];

/** What the league allows from each zone: the mean of the 30 defenses. */
function leagueByZone(
  defenses: Record<string, Record<string, ShotZoneDefense>>,
): Record<string, number> {
  const sums: Record<string, { total: number; teams: number }> = {};
  for (const zones of Object.values(defenses)) {
    for (const [zone, line] of Object.entries(zones)) {
      const bucket = (sums[zone] ??= { total: 0, teams: 0 });
      bucket.total += line.fgPct;
      bucket.teams += 1;
    }
  }
  const averages: Record<string, number> = {};
  for (const [zone, bucket] of Object.entries(sums)) {
    if (bucket.teams) averages[zone] = bucket.total / bucket.teams;
  }
  return averages;
}

/**
 * Before the league-wide defenses land in the file there is no opponent rank,
 * so fall back to the pool the file does have: every tracked player's attempts
 * from each zone, weighted by volume. Without this the baseline is empty and
 * the whole court stays neutral white.
 */
function leagueFromPlayers(
  players: Record<string, { zones: Record<string, ShotZoneLine> }>,
): Record<string, number> {
  const sums: Record<string, { makes: number; attempts: number }> = {};
  for (const player of Object.values(players)) {
    for (const [zone, line] of Object.entries(player.zones ?? {})) {
      if (!line?.fga) continue;
      const bucket = (sums[zone] ??= { makes: 0, attempts: 0 });
      bucket.makes += line.fgm;
      bucket.attempts += line.fga;
    }
  }
  const averages: Record<string, number> = {};
  for (const [zone, bucket] of Object.entries(sums)) {
    if (bucket.attempts) averages[zone] = bucket.makes / bucket.attempts;
  }
  return averages;
}

/**
 * Where a player shoots from, and how well tonight's defense defends those
 * same spots — the two halves of a shot chart the box score never shows.
 * Season snapshots pulled by `scripts/sync-shots.ts` on a home connection.
 */
export function ShootingZones({
  playerId,
  playerName,
  teamAbbr,
  opponentAbbr,
}: {
  playerId: string;
  playerName?: string;
  teamAbbr?: string;
  opponentAbbr: string;
}) {
  const { data, loading } = useShotProfile();
  const player = shotProfilePlayer(data, playerId, playerName, teamAbbr);
  const zones = player?.zones ?? {};
  const rows = ZONES.filter((zone) => zones[zone.key]?.fga);
  const defense = data?.defenses[opponentAbbr] ?? {};
  const hasRanks = Object.keys(defense).length > 0;
  const league = hasRanks
    ? leagueByZone(data?.defenses ?? {})
    : leagueFromPlayers(data?.players ?? {});

  const described = rows.length
    ? rows
        .map((zone) => {
          const line = zones[zone.key];
          return `${zone.label} ${pct(line.fgPct)} on ${line.fgm}/${line.fga}`;
        })
        .join(", ")
    : "no shot locations yet";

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
          <div className="mt-5 flex flex-wrap items-start gap-x-6 gap-y-4">
            {/*
             * The court is turned a half turn, so the hoop sits at the top and
             * the half-court line at the bottom. Every label gets its own half
             * turn about its own anchor, which puts it in the right zone with
             * the numbers still upright.
             */}
            <svg
              viewBox="0 0 500 470"
              role="img"
              aria-label={`Shooting zones, ${data?.meta.season ?? "season"}: ${described}`}
              className="w-full max-w-[23rem]"
            >
              <g transform="rotate(180 250 235)">
                {COURT_ZONES.map((zone) => {
                  const line = zones[zone.key];
                  const average = league[zone.key];
                  const rank = defense[zone.key]?.rank ?? null;
                  const tone = hasRanks
                    ? matchupFill(rank)
                    : zoneTone(
                        line && average !== undefined
                          ? line.fgPct - average
                          : null,
                      );
                  const name =
                    ZONES.find((entry) => entry.key === zone.key)?.label ??
                    zone.key;
                  const title = [
                    line
                      ? `${name} · ${pct(line.fgPct)} (${line.fgm}/${line.fga}) · ${pct(line.share)} of his shots`
                      : `${name} · no attempts`,
                    rank !== null
                      ? `${opponentAbbr} ranks ${ordinal(rank)} against shots from here`
                      : "",
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <g key={zone.key}>
                      {zone.paths.map((d) => (
                        <path
                          key={d}
                          d={d}
                          fillRule={zone.evenOdd ? "evenodd" : undefined}
                          className={tone.fill}
                        >
                          <title>{title}</title>
                        </path>
                      ))}
                      {zone.labels.map((spot) => (
                        <g
                          key={spot.x}
                          transform={`rotate(180 ${spot.x} ${spot.y})`}
                        >
                          <text
                            x={spot.x}
                            y={spot.y}
                            textAnchor="middle"
                            fontSize={spot.size}
                            className={`font-medium ${tone.text}`}
                          >
                            {line ? pct(line.fgPct) : "—"}
                          </text>
                          {zone.roomy && line ? (
                            <text
                              x={spot.x}
                              y={spot.y + 13}
                              textAnchor="middle"
                              fontSize={8}
                              className={tone.text}
                            >
                              {line.fgm}/{line.fga}
                            </text>
                          ) : null}
                        </g>
                      ))}
                    </g>
                  );
                })}

                <g className="fill-none stroke-border" strokeWidth={2.5}>
                  <rect x="0" y="0" width="500" height="470" />
                  <rect x="170" y="280" width="160" height="190" />
                  <circle cx="250" cy="280" r="60" />
                  <path d="M210 417.5A40 40 0 0 1 290 417.5" />
                  <path d="M220 430H280" />
                  <path d="M30 470V328A237.5 237.5 0 0 1 470 328V470" />
                  <circle cx="250" cy="417.5" r="7.5" />
                </g>
              </g>
            </svg>

            <div className="min-w-[10rem] flex-1">
              <p className="text-[9px] uppercase tracking-[0.1em] text-muted-foreground">
                {hasRanks
                  ? `${opponentAbbr} defense by zone`
                  : "His shooting vs league"}
              </p>
              <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1.5 text-[9px] uppercase tracking-[0.1em] text-muted-foreground">
                {hasRanks
                  ? MATCHUP_SHADES.map((shade) => (
                      <span
                        key={shade.label}
                        className="flex items-center gap-1.5"
                      >
                        <span className={`size-2 ${shade.swatch}`} />
                        {shade.label}
                      </span>
                    ))
                  : [
                      { swatch: "bg-match-favorable", label: "above league" },
                      {
                        swatch: "bg-match-neutral border border-border",
                        label: "league average",
                      },
                      { swatch: "bg-match-tough", label: "below league" },
                    ].map((shade) => (
                      <span
                        key={shade.label}
                        className="flex items-center gap-1.5"
                      >
                        <span className={`size-2 ${shade.swatch}`} />
                        {shade.label}
                      </span>
                    ))}
              </div>

              <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-border pt-3">
                <span className="text-[9px] uppercase tracking-[0.1em] text-muted-foreground">
                  Opp def rank
                </span>
                {ZONES.map((zone) => (
                  <span key={zone.key} className="flex items-center gap-1">
                    <span className="text-[9px] uppercase tracking-[0.1em] text-muted-foreground">
                      {zone.short}
                    </span>
                    <RankChip
                      rank={defense[zone.key]?.rank ?? null}
                      opponentAbbr={opponentAbbr}
                      what={`shots from the ${zone.label.toLowerCase()}`}
                    />
                  </span>
                ))}
              </div>
            </div>
          </div>
        </>
      )}

      <p className="mt-4 border-t border-border pt-3 text-[10px] leading-5 text-muted-foreground">
        Where his shots come from this season, drawn on the half court.{" "}
        {hasRanks
          ? `Each zone is shaded by how ${opponentAbbr} ranks league-wide against shots from that spot — clay where the defense is stingy, sage where it is soft — with his own percentage and makes/attempts inside. The rank strip repeats the numbers (1 = allows the fewest).`
          : `Opponent zone ranks are not in the snapshot yet, so each zone is shaded against the tracked pool's average from that spot — clay where he trails it, sage where he beats it. Run the shot sync to fill in ${opponentAbbr}'s ranks.`}{" "}
        Hover or tap a zone for its share of his shots. Corner threes combine
        both corners.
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
  playerName,
  teamAbbr,
  opponentAbbr,
}: {
  playerId: string;
  playerName?: string;
  teamAbbr?: string;
  opponentAbbr: string;
}) {
  const { data, loading } = useShotProfile();
  const { data: playTypes } = usePlayTypes();
  const player = shotProfilePlayer(data, playerId, playerName, teamAbbr);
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
        against: "shots from inside ten feet",
        detail: line ? `${line.fgm}/${line.fga} this season` : "no chart",
      };
    }
    const line = player?.types?.[type.key];
    const shotType = SHOT_TYPE_OF[type.key];
    const playType = PLAY_TYPE_OF[type.key];
    // The shot dashboard's own split when the file carries it, the play-type
    // rank from an older sync when it does not.
    const ownRank = shotType ? (defense[shotType.key]?.rank ?? null) : null;
    const fallbackRank = playType
      ? (playTypes?.defenses[opponentAbbr]?.[playType.key]?.rank ?? null)
      : null;
    return {
      ...type,
      fgPct: line?.fgPct ?? null,
      fga: line?.fga ?? null,
      rank: ownRank ?? fallbackRank,
      against:
        (ownRank !== null ? shotType : playType)?.against ??
        `${type.label} shots`,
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
                  what={tile.against}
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
        where the data supports one. Catch-and-shoot and pull-up splits come
        from the league's shot-type tracking; under ten feet comes from the shot
        chart. The two defensive ranks are the opponent shooting dashboard's own
        splits, 1 = allows the lowest percentage. Until a shot sync writes them,
        they fall back to {opponentAbbr}'s Synergy play-type ranks — spot up for
        the catch-and-shoot, pick-and-roll ball handler for the pull-up.
      </p>
    </section>
  );
}
