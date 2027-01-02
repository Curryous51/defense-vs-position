import { TeamBadge } from "@/components/TeamBadge";
import { KeyDefense } from "@/components/KeyDefense";
import { useTeammateSplit } from "@/hooks/use-teammate-split";
import { SimilarPosition } from "@/components/SimilarPosition";
import { AppShell } from "@/components/AppShell";
import { PlayTypeBreakdown } from "@/components/PlayTypeBreakdown";
import { ShootingZones, ShotTypeAnalysis } from "@/components/ShotProfile";
import { PlayerHistoryChart } from "@/components/PlayerHistoryChart";
import { useSpread, signedSpread } from "@/hooks/use-spread";
import { REST_OPTIONS, restCalendar } from "@/lib/rest-calendar";
import { useDvpSnapshot } from "@/hooks/use-dvp-snapshot";
import { useHitRateBoard } from "@/hooks/use-hit-rate-board";
import { usePlayerGamelog } from "@/hooks/use-player-gamelog";
import { usePlayerHistory } from "@/hooks/use-player-history";
import { useTracking } from "@/hooks/use-tracking";
import {
  CATEGORY_LABELS,
  STATS,
  formatStat,
  gameTime,
  ordinal,
  rankTone,
  starterStat,
  teamById,
  upcomingMatchups,
  type StatKey,
} from "@/lib/dvp";
import {
  gradeTone,
  hitRateLabel,
  hitRateTone,
  matchupGrade,
  priceLabel,
  SIMILAR_RANK_SPAN,
  type HitRateRow,
} from "@/lib/hit-rate";
import { cn } from "@/lib/utils";
import { useMemo, useState } from "react";
import { Link, useLocation, useParams, useSearchParams } from "react-router";

type Window = "l5" | "l10" | "season" | "h2h";

/**
 * Chart filters. Every field is optional: an empty box means no bound, so the
 * minimum alone or the maximum alone both work.
 */
interface ChartFilters {
  minutesMin: string;
  minutesMax: string;
  fgaMin: string;
  fgaMax: string;
  tpaMin: string;
  tpaMax: string;
  rankMin: string;
  rankMax: string;
  /** Only games against defenses ranked within three of tonight's opponent. */
  similar: boolean;
  rest: string;
  wonTen: boolean;
}

const NO_FILTERS: ChartFilters = {
  minutesMin: "",
  minutesMax: "",
  fgaMin: "",
  fgaMax: "",
  tpaMin: "",
  tpaMax: "",
  rankMin: "",
  rankMax: "",
  similar: false,
  rest: "",
  wonTen: false,
};

function bound(value: string, fallback: number): number {
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Empty min/max mean unbounded; a missing rank only passes an unbounded range. */
function inRange(value: number | null, min: string, max: string): boolean {
  if (value === null) return min.trim() === "" && max.trim() === "";
  return value >= bound(min, -Infinity) && value <= bound(max, Infinity);
}

function filtersActive(filters: ChartFilters): boolean {
  return Object.entries(filters).some(([key, value]) =>
    key === "similar" || key === "wonTen" ? value === true : String(value).trim() !== "",
  );
}

function RangeField({
  label,
  min,
  max,
  onMin,
  onMax,
  hint,
}: {
  label: string;
  min: string;
  max: string;
  onMin: (value: string) => void;
  onMax: (value: string) => void;
  hint: string;
}) {
  const input =
    "h-7 w-12 rounded-[3px] border border-border bg-transparent px-1.5 text-[11px] tabular-nums outline-none placeholder:text-muted-foreground/70 focus:border-foreground/40";
  return (
    <label className="flex items-center gap-1.5">
      <span className="text-[9px] uppercase tracking-[0.14em] text-muted-foreground">
        {label}
      </span>
      <input
        value={min}
        onChange={(event) => onMin(event.target.value)}
        inputMode="decimal"
        placeholder={hint}
        aria-label={`${label} minimum`}
        className={input}
      />
      <span className="text-[9px] text-muted-foreground">–</span>
      <input
        value={max}
        onChange={(event) => onMax(event.target.value)}
        inputMode="decimal"
        placeholder={hint}
        aria-label={`${label} maximum`}
        className={input}
      />
    </label>
  );
}

function LineField({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="inline-flex items-center gap-2">
      <span className="text-[9px] uppercase tracking-[0.14em] text-muted-foreground">
        Line
      </span>
      <input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        inputMode="decimal"
        placeholder="e.g. 2.5"
        aria-label="Line"
        className="h-8 w-16 rounded-[3px] border border-border bg-transparent px-2 text-[11px] tabular-nums outline-none placeholder:text-muted-foreground/70 focus:border-foreground/40"
      />
      {value.trim() ? (
        <button
          type="button"
          onClick={() => onChange("")}
          className="text-[9px] uppercase tracking-[0.14em] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
        >
          Reset
        </button>
      ) : null}
    </label>
  );
}

const WINDOWS: Array<{ key: Window; label: string }> = [
  { key: "l5", label: "Last 5" },
  { key: "l10", label: "Last 10" },
  { key: "season", label: "Season" },
  { key: "h2h", label: "vs opponent" },
];

/** ESPN's season year runs one past the calendar year the season tips off in. */
function seasonOf(iso: string): number {
  const date = new Date(iso);
  const month = date.getUTCMonth();
  return month >= 8 ? date.getUTCFullYear() + 1 : date.getUTCFullYear();
}

function tipoffLabel(iso: string): string {
  return new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "Asia/Kolkata",
  }).format(new Date(iso));
}

function PropTiles({
  options, selected, onPick,
}: {
  options: { stat: StatKey; line?: number }[];
  selected: StatKey;
  onPick: (next: StatKey) => void;
}) {
  return (
    <div role="group" aria-label="Prop" className="flex flex-wrap items-center gap-1.5">
      {options.map(({ stat, line }) => (
        <button
          key={stat}
          type="button"
          aria-pressed={selected === stat}
          onClick={() => { if (stat !== selected) onPick(stat); }}
          className="h-8 rounded-[3px] border border-border px-2.5 text-[11px] tabular-nums transition-colors hover:border-foreground/50 aria-pressed:border-foreground aria-pressed:bg-foreground aria-pressed:text-background"
        >
          {CATEGORY_LABELS[stat]}{line != null && ` · o${line}`}
        </button>
      ))}
    </div>
  );
}

function Sample({
  needsLine = false,
  label,
  sample,
  caption,
  active,
  onClick,
}: {
  label: string;
  needsLine?: boolean;
  sample: { hits: number; n: number };
  caption: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex flex-col gap-1 border px-3 py-2.5 text-left transition-colors",
        active
          ? "border-foreground bg-accent/40"
          : "border-border hover:border-foreground/40",
      )}
    >
      <span className="text-[9px] uppercase tracking-[0.14em] text-muted-foreground">
        {label}
      </span>
      <span
        className={cn("text-lg font-medium tabular-nums", hitRateTone(sample))}
      >
        {hitRateLabel(sample)}
      </span>
      <span className="text-[9px] uppercase tracking-[0.1em] text-muted-foreground">
        {needsLine ? "Enter line below" : sample.n ? `${sample.hits}/${sample.n} · ${caption}` : "no games"}
      </span>
    </button>
  );
}

/**
 * The profile is opened from more than one board, so the back link follows
 * wherever this visit started instead of always pointing at the hit rate page.
 * A direct visit has no origin, and falls back to the hit rate dashboard.
 */
function backTarget(from?: string): { to: string; label: string } {
  if (from?.startsWith("/hit-rate")) {
    return { to: "/hit-rate", label: "Hit rate dashboard" };
  }
  if (from?.startsWith("/dashboard")) {
    return { to: from, label: "Matchup board" };
  }
  if (from === "/") {
    return { to: "/", label: "Home" };
  }
  return { to: "/hit-rate", label: "Hit rate dashboard" };
}

export default function PlayerProfile() {
  const { playerId } = useParams<{ playerId: string }>();
  const location = useLocation();
  const back = backTarget((location.state as { from?: string } | null)?.from);
  const { data: board } = useHitRateBoard();
  const { data: dvp } = useDvpSnapshot();
  const [searchParams, setSearchParams] = useSearchParams();
  // The dashboard links straight to the prop that was clicked, so the assists
  // row opens assists instead of whichever prop happens to sort first.
  const requested = searchParams.get("stat");
  const picked =
    requested && (STATS as readonly string[]).includes(requested)
      ? (requested as StatKey)
      : null;
  const [window, setWindow] = useState<Window>("l10");
  const [filters, setFilters] = useState<ChartFilters>(NO_FILTERS);
  // Players without a quoted line still pick a market and type a line.
  const [ownStat, setOwnStat] = useState<StatKey>(picked ?? "pts");
  const [draft, setDraft] = useState({ key: "", value: "" });

  const rows = useMemo(
    () =>
      board.rows
        .filter((row) => row.playerId === playerId)
        .sort((a, b) => STATS.indexOf(a.stat) - STATS.indexOf(b.stat)),
    [board.rows, playerId],
  );

  const row: HitRateRow | undefined =
    rows.find((candidate) => candidate.stat === picked) ??
    rows.find((candidate) => candidate.stat === "pts") ??
    rows[0];

  /**
   * Players without a prop tonight still have a page: the DvP snapshot carries
   * their season line and tonight's matchup, which is everything the matchup
   * board was showing when the name was clicked.
   */
  const starter = useMemo(() => {
    if (rows.length) return null;
    // Bench players are on the board too, so their profiles resolve as well.
    const lists = [
      ...Object.entries(dvp.lineups),
      ...Object.entries(dvp.bench ?? {}),
    ];
    for (const [teamId, lineup] of lists) {
      const player = lineup.find((entry) => entry.id === playerId);
      if (!player) continue;
      const game = upcomingMatchups(dvp, Date.now()).find(
        (option) => option.home === teamId || option.away === teamId,
      );
      const opponentId = game
        ? game.home === teamId
          ? game.away
          : game.home
        : undefined;
      return {
        player,
        team: teamById(dvp, teamId),
        game,
        opponent: teamById(dvp, opponentId),
      };
    }
    return null;
  }, [dvp, playerId, rows.length]);

  const currentSeason = 2000 + Number(board.meta.season.slice(-2));
  const embedded = playerId ? board.history?.[playerId] : undefined;
  const opponentId = row?.opponentId ?? starter?.opponent?.id;
  const { games: stored, loading: storedLoading } = usePlayerHistory(
    playerId,
    opponentId,
    currentSeason,
    embedded,
  );
  /** No slot in the snapshot: ESPN fills the same chart from its own log. */
  const fetched = usePlayerGamelog(playerId, currentSeason, !embedded);
  const games = stored.length ? stored : fetched.games;
  const loading = stored.length ? storedLoading : fetched.loading;

  const stat: StatKey = row ? picked ?? row.stat : ownStat;
  const quote = rows.find((item) => item.stat === stat && Number.isFinite(item.line));
  const draftKey = JSON.stringify([playerId, stat, row?.gameId ?? starter?.game?.date]);
  const manualLine = !quote && draft.key === draftKey ? draft.value : "";
  const setManualLine = (value: string) => setDraft({ key: draftKey, value });
  const position = row ? row.position : (starter?.player.slot ?? "PG");
  const opponentAbbr = row?.opponentAbbr ?? starter?.opponent?.abbr ?? "";
  const manual =
    manualLine.trim() === "" ? null : Number(manualLine.trim());
  const manualValue =
    manual !== null && Number.isFinite(manual) ? manual : null;
  const line = quote?.line ?? manualValue;
  const chartProp = quote ? CATEGORY_LABELS[stat] : (
    <LineField value={manualLine} onChange={setManualLine} />
  );
  const rankFor = (teamId: string | undefined): number | null =>
    teamId ? (board.context?.ranks[teamId]?.[position]?.[stat] ?? null) : null;
  const tonightRank = quote?.rank ?? rankFor(opponentId);

  // ESPN shows the higher score first, including for losses.
  const schedule = useMemo(() => restCalendar(dvp), [dvp]);
  const team = row?.teamId ?? starter?.team?.id ?? "";
  const tip = row?.tipoff ?? starter?.game?.date;
  const nextRest = tip ? schedule(tip, team).join(" · ") : "";
  const spread = useSpread(board, tip, team, opponentId);
  const matchupInfo = (
    <>
      <div>
        <p className="text-[9px] uppercase tracking-[0.14em] text-muted-foreground">Rest</p>
        <p className="mt-1 text-sm font-medium">{nextRest || "—"}</p>
      </div>
      <div title={spread?.source}>
        <p className="text-[9px] uppercase tracking-[0.14em] text-muted-foreground">Spread</p>
        <p className="mt-1 text-lg font-medium tabular-nums">
          {spread ? signedSpread(spread.points) : "—"}
        </p>
        {spread && <p className="text-[9px] text-muted-foreground">{spread.source}</p>}
      </div>
    </>
  );
  const restMenu = (
    <select
      aria-label="Team rest"
      value={filters.rest}
      onChange={event => setFilters(current => ({ ...current, rest: event.target.value }))}
      className="h-7 rounded-[3px] border border-border bg-background px-2 text-[10px] uppercase tracking-wide"
    >
      <option value="">All rest</option>
      {REST_OPTIONS.map(label => <option key={label} value={label}>{label}</option>)}
    </select>
  );
  const chartGames = useMemo(() => {
    if (!filters.wonTen && !filters.rest) return games;
    return games.filter((game) => {
      if (filters.rest && !schedule(game.date, team, game.opponentId, playerId).includes(filters.rest)) return false;
      if (!filters.wonTen) return true;
      const score = /^W\s+(\d+)\s*-\s*(\d+)\b/i.exec(game.score?.trim() ?? "");
      return !!score && Number(score[1]) - Number(score[2]) >= 10;
    });
  }, [games, filters.wonTen, filters.rest, schedule, team, playerId]);

  const { controls, active, filtered, summary, reset } = useTeammateSplit(
    dvp, row?.teamId ?? starter?.team?.id ?? "", playerId ?? "",
    chartGames, currentSeason, stat, line, board.history,
  );

  const windowed = useMemo(() => {
    const ordered = [...filtered].sort((a, b) => a.date.localeCompare(b.date));
    if (window === "h2h") {
      return ordered.filter((game) => game.opponentId === opponentId);
    }
    if (window === "season") {
      // The log also carries older H2H meetings, so the season view keeps only
      // games from the season the board is built for.
      return ordered.filter((game) => seasonOf(game.date) === currentSeason);
    }
    return ordered.slice(-(window === "l5" ? 5 : 10));
  }, [currentSeason, filtered, opponentId, window]);

  const shown = useMemo(() => {
    /** Today's rank for the defense this game was played against. */
    const rankOf = (id: string): number | null =>
      board.context?.ranks[id]?.[position]?.[stat] ?? null;
    return windowed.filter((game) => {
      if (!inRange(game.minutes, filters.minutesMin, filters.minutesMax))
        return false;
      if (!inRange(game.fga, filters.fgaMin, filters.fgaMax)) return false;
      if (!inRange(game.tpa, filters.tpaMin, filters.tpaMax)) return false;
      const rank = rankOf(game.opponentId);
      if (!inRange(rank, filters.rankMin, filters.rankMax)) return false;
      if (filters.similar) {
        if (rank === null || tonightRank === null) return false;
        if (Math.abs(rank - tonightRank) > SIMILAR_RANK_SPAN) return false;
      }
      return true;
    });
  }, [windowed, filters, position, stat, tonightRank, board.context]);

  /** Box-score averages for this season, the play-type table's denominators. */
  const seasonAverages = useMemo(() => {
    const played = games.filter(
      (game) => seasonOf(game.date) === currentSeason,
    );
    if (!played.length) return { pts: 0, ftm: 0 };
    const average = (pick: (game: (typeof played)[number]) => number) =>
      played.reduce((sum, game) => sum + pick(game), 0) / played.length;
    return {
      pts: average((game) => game.pts),
      ftm: average((game) => game.ftm),
    };
  }, [currentSeason, games]);

  const seasonSample = row?.season ?? { hits: 0, n: 0 };

  /** Samples against the typed line, taken from the whole game log. */
  const samples = useMemo(() => {
    if (line === null) return null;
    const ordered = [...filtered].sort((a, b) => a.date.localeCompare(b.date));
    const sampleOf = (list: typeof ordered) => {
      let hits = 0;
      let n = 0;
      for (const game of list) {
        const value = game[stat];
        if (value === line) continue;
        n += 1;
        if (value > line) hits += 1;
      }
      return { hits, n };
    };
    return {
      l5: sampleOf(ordered.slice(-5)),
      l10: sampleOf(ordered.slice(-10)),
      season: sampleOf(
        ordered.filter((game) => seasonOf(game.date) === currentSeason),
      ),
      h2h: sampleOf(
        ordered.filter((game) => game.opponentId === opponentId),
      ),
    };
  }, [currentSeason, filtered, line, opponentId, stat]);
  const shownSamples = active || filters.rest || filters.wonTen || !quote ? samples : null;
  const sample = (
    key: "l5" | "l10" | "season" | "h2h",
    fallback: { hits: number; n: number },
  ) => shownSamples?.[key] ?? (quote ? fallback : { hits: 0, n: 0 });

  //
  // The chart only draws the games that survived the plot filters, so the
  // header above it counts those same bars: a filtered log that keeps three
  // games must not still read the whole window's 4/7. Pushes stay out of the
  // sample, exactly as they do in the board's own hit rates.
  const chartSample = useMemo(() => {
    let hits = 0;
    let n = 0;
    if (line === null) return { hits, n };
    for (const game of shown) {
      const value = game[stat];
      if (value === line) continue;
      n += 1;
      if (value > line) hits += 1;
    }
    return { hits, n };
  }, [shown, stat, line]);
  // Fetch only the archived seasons represented in this chart.
  const trackingSeasons = stat === "ast" || stat === "reb"
    ? [...new Set(shown.map(game => seasonOf(game.date)))]
        .filter(year => year < currentSeason && year >= 2024)
        .sort().join(",")
    : "";
  const tracking = useTracking(playerId, row?.name ?? starter?.player.name ?? "", trackingSeasons);

  const tonight =
    opponentId && opponentAbbr && tonightRank !== null
      ? { opponentId, opponentAbbr, rank: tonightRank }
      : null;

  return (
    <AppShell season={board.meta.season}>
      <main className="mx-auto w-full max-w-[64rem] px-5 py-10 sm:px-8 sm:py-12">
        <Link
          to={back.to}
          className="inline-flex items-center gap-1.5 text-[10px] uppercase tracking-[0.14em] text-muted-foreground transition-colors hover:text-foreground"
        >
          ← {back.label}
        </Link>

        {!row && starter ? (
          <div className="mt-6">
            <div className="flex flex-col gap-6 border-b border-border pb-6 sm:flex-row sm:items-end sm:justify-between">
              <div>
                <p className="flex items-center gap-2 text-[10px] uppercase tracking-[0.2em] text-muted-foreground">
                  <TeamBadge team={starter.team} className="border-0" />
                  {starter.player.slot}
                  {starter.team ? ` · ${starter.team.abbr}` : ""}
                </p>
                <h1 className="mt-2 text-3xl font-medium tracking-[-0.02em] sm:text-4xl">
                  {starter.player.name}
                </h1>
                <p className="mt-2 text-[11px] text-muted-foreground">
                  {starter.team && starter.opponent && starter.game
                    ? <>{starter.team.abbr} vs <TeamBadge team={starter.opponent} className="mr-1 size-5 border-0 align-middle text-[8px]" />{starter.opponent.abbr} · {tipoffLabel(starter.game.date)} · {gameTime(starter.game.date)}</>
                    : "No game left on the board"}
                </p>
              </div>

              <div className="flex flex-wrap items-start gap-5">
                {matchupInfo}
                <div>
                  <p className="text-[9px] uppercase tracking-[0.14em] text-muted-foreground">
                    Starts
                  </p>
                  <p className="mt-1 text-xl font-medium tabular-nums">
                    {starter.player.starts}
                    <span className="text-[11px] font-normal text-muted-foreground">
                      {" "}
                      of {starter.player.games}
                    </span>
                  </p>
                </div>
                <div>
                  <p className="text-[9px] uppercase tracking-[0.14em] text-muted-foreground">
                    Minutes
                  </p>
                  <p className="mt-1 text-xl font-medium tabular-nums">
                    {starter.player.mpg.toFixed(1)}
                  </p>
                </div>
              </div>
            </div>

            <div className="mt-6 grid grid-cols-2 gap-2 sm:grid-cols-4">
              {STATS.map((stat) => {
                const rank =
                  starter.opponent?.season[starter.player.slot]?.ranks[stat];
                const onDark = rank !== undefined && (rank <= 6 || rank > 24);
                return (
                  <div key={stat} className="border border-border px-3 py-2.5">
                    <p className="text-[9px] uppercase tracking-[0.14em] text-muted-foreground">
                      {CATEGORY_LABELS[stat]}
                    </p>
                    <p className="mt-1 text-lg font-medium tabular-nums">
                      {formatStat(starterStat(starter.player, stat))}
                    </p>
                    <p className="text-[9px] uppercase tracking-[0.1em] text-muted-foreground">
                      season avg
                    </p>
                    {rank !== undefined ? (
                      <span
                        className={cn(
                          "mt-2 inline-flex h-6 items-center rounded-[3px] px-1.5 text-[10px] font-medium tabular-nums",
                          rankTone(rank),
                          onDark ? "text-white" : "text-foreground",
                        )}
                      >
                        {ordinal(rank)} vs {starter.player.slot}s
                      </span>
                    ) : null}
                  </div>
                );
              })}
            </div>

            <div className="mt-6 flex flex-wrap items-center gap-3">
              <PropTiles
                options={STATS.map((stat) => ({ stat }))}
                selected={stat}
                onPick={(next) => {
                  setOwnStat(next);
                  setManualLine("");
                }}
              />
            </div>

            <div className="mt-4 flex flex-wrap gap-2">
              {restMenu}{controls}{summary}
              {filters.rest && <button onClick={() => setFilters(NO_FILTERS)}>Clear</button>}
            </div>
            {line === null ? (
              <>
                <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {WINDOWS.map((option) => (
                    <button key={option.key} type="button" aria-pressed={window === option.key}
                      onClick={() => setWindow(option.key)}
                      className="border border-border px-3 py-2 text-left text-[10px] uppercase tracking-wider aria-pressed:border-foreground aria-pressed:bg-accent/40">
                      {option.label}
                    </button>
                  ))}
                </div>
              <p className="mt-4 border border-dashed border-border px-3 py-2.5 text-[11px] leading-5 text-muted-foreground">
                This prop has no quoted line. Enter one in the chart below to see how often
                he has gone over it.
              </p>
              </>
            ) : (
              <div className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
                {(
                  [
                    { key: "l5", label: "Last 5", caption: "vs line" },
                    { key: "l10", label: "Last 10", caption: "vs line" },
                    { key: "season", label: "Season", caption: "vs line" },
                    {
                      key: "h2h",
                      label: `vs ${opponentAbbr}`,
                      caption: "this season",
                    },
                  ] as const
                ).map((option) => (
                  <Sample
                    key={option.key}
                    label={option.label}
                    sample={sample(option.key, { hits: 0, n: 0 })}
                    caption={option.caption}
                    active={window === option.key}
                    onClick={() => setWindow(option.key)}
                  />
                ))}
              </div>
            )}

            <div className={opponentId ? "mt-6 grid gap-4 lg:grid-cols-[minmax(0,1fr)_19rem]" : "mt-6"}>
              <div className="min-w-0 border border-border p-4 sm:p-5">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <p className="text-[10px] uppercase tracking-[0.16em] text-muted-foreground">
                    {chartProp}
                    {line === null ? "" : ` · over ${line}`} ·{" "}
                    {window === "h2h"
                      ? `vs ${opponentAbbr}`
                      : window === "l5"
                        ? "last 5"
                        : window === "season"
                          ? "this season"
                          : "last 10"}
                    {` · ${shown.length} games`}
                  </p>
                  <p
                    className={cn(
                      "text-sm font-medium tabular-nums",
                      line === null ? "text-muted-foreground" : hitRateTone(chartSample),
                    )}
                  >
                    {line === null ? (
                      "No line"
                    ) : (
                      <>
                        {hitRateLabel(chartSample)}{" "}
                        <span className="text-[10px] font-normal text-muted-foreground">
                          {chartSample.hits}/{chartSample.n}
                        </span>
                      </>
                    )}
                  </p>
                </div>
  
                {loading ? (
                  <p className="mt-6 px-4 py-10 text-center text-[12px] text-muted-foreground">
                    Loading game log…
                  </p>
                ) : active && !filtered.length ? null : games.length ? (
                  <div className="mt-6">
                    <PlayerHistoryChart
                      games={shown}
                      line={line}
                      stat={stat}
                      position={position}
                      context={board.context}
                      tonight={window === "h2h" ? null : tonight}
                      tracking={tracking}
                    />
                  </div>
                ) : (
                  <p className="mt-6 border border-dashed border-border px-4 py-10 text-center text-[12px] leading-5 text-muted-foreground">
                    No game log found for this player yet.
                  </p>
                )}
              </div>
              {opponentId && <KeyDefense key={opponentId} id={opponentId} abbr={opponentAbbr} stat={stat} />}
            </div>

            <div className="grid gap-x-5 lg:grid-cols-[minmax(0,4fr)_minmax(0,5fr)]">
              <PlayTypeBreakdown
                opponentId={opponentId}
                position={position}
                playerId={starter.player.id}
                opponentAbbr={opponentAbbr}
                seasonPoints={seasonAverages.pts}
                freeThrowPoints={seasonAverages.ftm}
              />

              <ShootingZones
                playerId={starter.player.id}
                playerName={starter.player.name}
                teamAbbr={starter.team?.abbr ?? ""}
                opponentAbbr={opponentAbbr}
              />
            </div>
            <div className="grid gap-x-5 lg:grid-cols-[minmax(0,4fr)_minmax(0,5fr)]">
              <ShotTypeAnalysis
                playerId={starter.player.id}
                playerName={starter.player.name}
                teamAbbr={starter.team?.abbr ?? ""}
                opponentAbbr={opponentAbbr}
              />
              <SimilarPosition position={position} opponent={opponentAbbr} stat={stat} />
            </div>
          </div>
        ) : !row ? (
          <div className="mt-10 border-t border-border pt-8">
            <h1 className="text-2xl font-medium tracking-[-0.02em]">
              Not on tonight's board
            </h1>
            <p className="mt-3 max-w-xl text-sm leading-6 text-muted-foreground">
              This player has no prop in the current snapshot. Lines are pulled
              twice a day; check the dashboard again after the next refresh.
            </p>
          </div>
        ) : (
          <>
            <div className="mt-6 flex flex-col gap-6 border-b border-border pb-6 sm:flex-row sm:items-end sm:justify-between">
              <div>
                <p className="flex items-center gap-2 text-[10px] uppercase tracking-[0.2em] text-muted-foreground">
                  <TeamBadge team={{ abbr: row.teamAbbr }} className="border-0" />
                  {row.position} · {row.teamAbbr}
                </p>
                <h1 className="mt-2 text-3xl font-medium tracking-[-0.02em] sm:text-4xl">
                  {row.name}
                </h1>
                <p className="mt-2 flex flex-wrap items-center gap-x-2 text-[11px] text-muted-foreground">
                  <span>
                    {row.teamAbbr} vs <TeamBadge team={{ abbr: row.opponentAbbr }} className="mr-1 size-5 border-0 align-middle text-[8px]" />{row.opponentAbbr} ·{" "}
                    {tipoffLabel(row.tipoff)} · {gameTime(row.tipoff)}
                  </span>
                  {row.injuryStatus ? (
                    <span
                      className={cn(
                        "rounded-[2px] px-1 py-px text-[8px] uppercase tracking-[0.08em]",
                        row.injuryStatus === "Out"
                          ? "bg-match-tough-strong text-white"
                          : "bg-match-tough/30 text-foreground",
                      )}
                    >
                      {row.injuryStatus === "Day-To-Day"
                        ? "DTD"
                        : row.injuryStatus}
                    </span>
                  ) : null}
                </p>
              </div>

              <div className="flex flex-wrap items-start gap-5">
                <div>
                  <p className="text-[9px] uppercase tracking-[0.14em] text-muted-foreground">
                    Line
                  </p>
                  <p className="mt-1 text-xl font-medium tabular-nums">
                    {line === null ? "—" : `o${line}`}
                  </p>
                  <p className="text-[9px] uppercase tracking-[0.1em] text-muted-foreground">
                    {quote ? priceLabel(quote.overPrice) : "Manual"}
                  </p>
                </div>
                {matchupInfo}
                {tonightRank !== null && <div>
                  <p className="text-[9px] uppercase tracking-[0.14em] text-muted-foreground">
                    Matchup
                  </p>
                  <p
                    className={cn(
                      "mt-1 inline-flex h-6 items-center justify-center rounded-[3px] px-1.5 text-[11px] font-medium",
                      gradeTone(tonightRank) === "soft"
                        ? "bg-match-favorable-strong text-white"
                        : gradeTone(tonightRank) === "tough"
                          ? "bg-match-tough-strong text-white"
                          : matchupGrade(tonightRank) === "A-"
                            ? "bg-match-favorable text-match-favorable-strong"
                            : "bg-match-neutral text-foreground",
                    )}
                  >
                    {matchupGrade(tonightRank)}
                  </p>
                  <p className="mt-1 text-[9px] uppercase tracking-[0.1em] text-muted-foreground">
                    rank #{tonightRank}
                  </p>
                </div>}
              </div>
            </div>

            <div className="mt-6 flex flex-wrap items-center gap-3">
              <PropTiles
                options={STATS.map((key) => ({
                  stat: key,
                  line: rows.find((item) => item.stat === key)?.line,
                }))}
                selected={stat}
                onPick={(next) => {
                  setManualLine("");
                  setSearchParams((current) => {
                    const params = new URLSearchParams(current);
                    params.set("stat", next);
                    return params;
                  }, { replace: true, state: location.state });
                }}
              />
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 border border-border px-3 py-2.5">
              <span className="text-[9px] uppercase tracking-[0.14em] text-muted-foreground">
                Plot filters
              </span>
              <RangeField
                label="Minutes"
                min={filters.minutesMin}
                max={filters.minutesMax}
                onMin={(minutesMin) =>
                  setFilters((current) => ({ ...current, minutesMin }))
                }
                onMax={(minutesMax) =>
                  setFilters((current) => ({ ...current, minutesMax }))
                }
                hint="any"
              />
              <RangeField
                label="FGA"
                min={filters.fgaMin}
                max={filters.fgaMax}
                onMin={(fgaMin) =>
                  setFilters((current) => ({ ...current, fgaMin }))
                }
                onMax={(fgaMax) =>
                  setFilters((current) => ({ ...current, fgaMax }))
                }
                hint="any"
              />
              <RangeField
                label="3PA"
                min={filters.tpaMin}
                max={filters.tpaMax}
                onMin={(tpaMin) =>
                  setFilters((current) => ({ ...current, tpaMin }))
                }
                onMax={(tpaMax) =>
                  setFilters((current) => ({ ...current, tpaMax }))
                }
                hint="any"
              />
              <RangeField
                label="Matchup rank"
                min={filters.rankMin}
                max={filters.rankMax}
                onMin={(rankMin) =>
                  setFilters((current) => ({ ...current, rankMin }))
                }
                onMax={(rankMax) =>
                  setFilters((current) => ({ ...current, rankMax }))
                }
                hint="1-30"
              />
              <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() =>
                  setFilters((current) => ({
                    ...current,
                    similar: !current.similar,
                  }))
                }
                disabled={window === "h2h" || tonightRank === null}
                title={
                  window === "h2h"
                    ? "Every game here is already against tonight's opponent"
                    : tonightRank === null ? "No matchup rank available" : `Only defenses ranked ${Math.max(1, tonightRank - SIMILAR_RANK_SPAN)}-${Math.min(30, tonightRank + SIMILAR_RANK_SPAN)}`
                }
                className={cn(
                  "h-7 rounded-[3px] border px-2 text-[9px] uppercase tracking-[0.12em] transition-colors disabled:opacity-40",
                  filters.similar
                    ? "border-foreground bg-foreground text-background"
                    : "border-border text-muted-foreground hover:text-foreground",
                )}
              >
                Similar matchups ±{SIMILAR_RANK_SPAN}
              </button>
                <button
                  type="button"
                  aria-pressed={filters.wonTen}
                  onClick={() => setFilters((current) => ({ ...current, wonTen: !current.wonTen }))}
                  title="Only games the player’s team won by at least 10 points"
                  className={cn(
                    "h-7 rounded-[3px] border px-2 text-[9px] uppercase tracking-[0.12em] transition-colors",
                    filters.wonTen
                      ? "border-foreground bg-foreground text-background"
                      : "border-border text-muted-foreground hover:text-foreground",
                  )}
                >
                  Won by 10+ pts
                </button>
                {restMenu}
                {controls}
              </div>
              {filtersActive(filters) || active ? (
                <button
                  type="button"
                  onClick={() => { setFilters(NO_FILTERS); reset(); }}
                  className="text-[9px] uppercase tracking-[0.14em] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                >
                  Clear
                </button>
              ) : null}
              {summary}
            </div>

            <div className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
              <Sample
                needsLine={line === null}
                label="Last 5"
                sample={sample("l5", row.l5)}
                caption="vs line"
                active={window === "l5"}
                onClick={() => setWindow("l5")}
              />
              <Sample
                needsLine={line === null}
                label="Last 10"
                sample={sample("l10", row.l10)}
                caption="vs line"
                active={window === "l10"}
                onClick={() => setWindow("l10")}
              />
              <Sample
                needsLine={line === null}
                label="Season"
                sample={sample("season", seasonSample)}
                caption="vs line"
                active={window === "season"}
                onClick={() => setWindow("season")}
              />
              <Sample
                needsLine={line === null}
                label={`vs ${row.opponentAbbr}`}
                sample={sample("h2h", row.h2h)}
                caption={active ? "this season" : "3 seasons"}
                active={window === "h2h"}
                onClick={() => setWindow("h2h")}
              />
            </div>

            <div className={opponentId ? "mt-6 grid gap-4 lg:grid-cols-[minmax(0,1fr)_19rem]" : "mt-6"}>
              <div className="min-w-0 border border-border p-4 sm:p-5">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <p className="text-[10px] uppercase tracking-[0.16em] text-muted-foreground">
                    {chartProp}
                    {line === null ? "" : ` · over ${line}`} ·{" "}
                    {window === "h2h"
                      ? `vs ${row.opponentAbbr}`
                      : window === "l5"
                        ? "last 5"
                        : window === "season"
                          ? "this season"
                          : "last 10"}
                    {` · ${shown.length} games`}
                  </p>
                  <p
                    className={cn(
                      "text-sm font-medium tabular-nums",
                      hitRateTone(chartSample),
                    )}
                  >
                    {line === null ? "No line" : <>{hitRateLabel(chartSample)}{" "}
                    <span className="text-[10px] font-normal text-muted-foreground">
                      {chartSample.hits}/{chartSample.n}
                    </span></>}
                  </p>
                </div>
  
                {loading ? (
                  <p className="mt-6 px-4 py-10 text-center text-[12px] text-muted-foreground">
                    Loading game log…
                  </p>
                ) : active && !filtered.length ? null : games.length ? (
                  <div className="mt-6">
                    <PlayerHistoryChart
                      games={shown}
                      line={line}
                      stat={stat}
                      position={position}
                      context={board.context}
                      tonight={window === "h2h" ? null : tonight}
                      tracking={tracking}
                    />
                  </div>
                ) : (
                  <p className="mt-6 border border-dashed border-border px-4 py-10 text-center text-[12px] leading-5 text-muted-foreground">
                    Game logs arrive with the next data refresh. The hit rates
                    above are already final; the game-by-game chart fills in after
                    the board rebuilds.
                  </p>
                )}
              </div>
              {opponentId && <KeyDefense key={opponentId} id={opponentId} abbr={opponentAbbr} stat={stat} />}
            </div>

            <div className="grid gap-x-5 lg:grid-cols-[minmax(0,4fr)_minmax(0,5fr)]">
              <PlayTypeBreakdown
                opponentId={opponentId}
                position={position}
                playerId={row.playerId}
                opponentAbbr={row.opponentAbbr}
                seasonPoints={seasonAverages.pts}
                freeThrowPoints={seasonAverages.ftm}
              />

              <ShootingZones
                playerId={row.playerId}
                playerName={row.name}
                teamAbbr={row.teamAbbr}
                opponentAbbr={row.opponentAbbr}
              />
            </div>
            <div className="grid gap-x-5 lg:grid-cols-[minmax(0,4fr)_minmax(0,5fr)]">
              <ShotTypeAnalysis
                playerId={row.playerId}
                playerName={row.name}
                teamAbbr={row.teamAbbr}
                opponentAbbr={row.opponentAbbr}
              />
              <SimilarPosition position={position} opponent={opponentAbbr} stat={stat} />
            </div>

          </>
        )}
      </main>
    </AppShell>
  );
}
