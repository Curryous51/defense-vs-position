import { AppShell } from "@/components/AppShell";
import { useHitRateBoard } from "@/hooks/use-hit-rate-board";
import { CATEGORY_LABELS, gameTime } from "@/lib/dvp";
import { hitRateLabel, priceLabel } from "@/lib/hit-rate";
import {
  buildParlays,
  collectLegs,
  type SgpParlay,
  type SgpSort,
} from "@/lib/sgp";
import type { PropSide } from "@/lib/hit-rate";
import { cn } from "@/lib/utils";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";

function pctLabel(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function parlayHit(parlay: SgpParlay): string {
  return `${pctLabel(parlay.probability)} · fair ${parlay.fairDecimal.toFixed(2)}`;
}

function jointLabel(parlay: SgpParlay): string {
  return parlay.joint.n ? `${parlay.joint.hits}/${parlay.joint.n}` : "—";
}

/**
 * The filters outlive the page: opening a player's profile from a parlay and
 * coming back should land on the same games and legs. Kept in sessionStorage,
 * the same way the hit rate board keeps its filters.
 */
const FILTER_KEY = "dvp.sgps.filters";

interface SavedFilters {
  size: 2 | 3;
  gameId: string;
  sortBy: SgpSort;
  side: "all" | PropSide;
}

function loadFilters(): Partial<SavedFilters> | null {
  try {
    const parsed = JSON.parse(
      window.sessionStorage.getItem(FILTER_KEY) ?? "null",
    ) as unknown;
    return parsed && typeof parsed === "object"
      ? (parsed as Partial<SavedFilters>)
      : null;
  } catch {
    return null;
  }
}

function saveFilters(filters: SavedFilters): void {
  try {
    window.sessionStorage.setItem(FILTER_KEY, JSON.stringify(filters));
  } catch {
    // Private browsing: the page just forgets between visits.
  }
}

export default function Sgps() {
  const { data: board, live } = useHitRateBoard();
  const [saved] = useState(loadFilters);
  const [size, setSize] = useState<2 | 3>(() => (saved?.size === 3 ? 3 : 2));
  const [gameId, setGameId] = useState(() => saved?.gameId ?? "all");
  const [sortBy, setSortBy] = useState<SgpSort>(() =>
    saved?.sortBy === "odds" ? "odds" : "hit",
  );
  const [side, setSide] = useState<"all" | PropSide>(() =>
    saved?.side === "over" || saved?.side === "under" ? saved.side : "all",
  );
  const allLegs = useMemo(() => collectLegs(board), [board]);
  const gameOptions = useMemo(() => {
    const map = new Map<string, { id: string; label: string; tipoff: string }>();
    for (const row of board.rows) {
      if (map.has(row.gameId)) continue;
      map.set(row.gameId, {
        id: row.gameId,
        label: `${row.teamAbbr} vs ${row.opponentAbbr}`,
        tipoff: row.tipoff,
      });
    }
    return [...map.values()].sort((a, b) => a.tipoff.localeCompare(b.tipoff));
  }, [board.rows]);
  const legs = useMemo(
    () =>
      allLegs.filter(
        (leg) =>
          (gameId === "all" || leg.gameId === gameId) &&
          (side === "all" || leg.side === side),
      ),
    [allLegs, gameId, side],
  );
  const games = useMemo(
    () => buildParlays(board, legs, size, sortBy),
    [board, legs, size, sortBy],
  );
  const hasAlt = (board.alt?.length ?? 0) > 0;

  useEffect(() => {
    saveFilters({ size, gameId, sortBy, side });
  }, [size, gameId, sortBy, side]);

  // A saved game can leave the board when the next slate loads.
  useEffect(() => {
    if (gameId !== "all" && !gameOptions.some((game) => game.id === gameId)) {
      setGameId("all");
    }
  }, [gameId, gameOptions]);

  return (
    <AppShell season={board.meta.season}>
      <main className="mx-auto w-full max-w-[86rem] px-5 py-10 sm:px-8 sm:py-12">
        <div className="flex flex-col gap-6">
          <div>
            <div className="flex items-center gap-3">
              <span className="h-px w-8 bg-foreground/30" />
              <p className="text-[10px] uppercase tracking-[0.2em] text-muted-foreground">
                SGP builder
              </p>
            </div>
            <h1 className="mt-4 text-3xl font-medium tracking-[-0.02em] sm:text-4xl">
              Same game parlays
            </h1>
            <p className="mt-3 max-w-3xl text-sm leading-6 text-muted-foreground">
              Legs from tonight&apos;s board, grouped by game. A leg is the Over
              or Under side of a main line, or a synced alt rung, with a quoted
              price. Only legs that pass the SGP rules show: L5 hit rate 40% or
              more, H2H 50% or more, and a matchup of A+, A, A- or B+ for Overs,
              or C+, C, D or F for Unders. Odds do not filter or rank the legs.
              Combined hit rate multiplies the leg estimates and treats each leg
              as independent. Together counts past games in the board&apos;s
              game log where every leg hit.
            </p>
            {!hasAlt ? (
              <p className="mt-3 max-w-3xl border-l-2 border-border pl-2.5 text-[11px] leading-5 text-muted-foreground">
                This snapshot has no alt lines yet, so only main-line legs show
                below. Run a lines refresh on the{" "}
                <Link
                  to="/hit-rate"
                  className="underline underline-offset-4 hover:text-foreground"
                >
                  Hit Rate page
                </Link>{" "}
                to load alt rungs.
              </p>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-3 border-y border-border py-4">
            <div className="flex items-center gap-1.5">
              {([2, 3] as const).map((count) => (
                <button
                  key={count}
                  type="button"
                  onClick={() => setSize(count)}
                  className={cn(
                    "rounded-[3px] border px-2.5 py-1 text-[10px] uppercase tracking-[0.12em] transition-colors",
                    size === count
                      ? "border-foreground bg-foreground text-background"
                      : "border-border text-muted-foreground hover:text-foreground",
                  )}
                >
                  {count} legs
                </button>
              ))}
            </div>
            <label className="flex items-center gap-1.5">
              <span className="text-[9px] uppercase tracking-[0.14em] text-muted-foreground">
                Game
              </span>
              <select
                value={gameId}
                onChange={(event) => setGameId(event.target.value)}
                className="h-8 max-w-[11rem] rounded-[3px] border border-border bg-background px-1.5 text-[10px] uppercase tracking-[0.12em] text-foreground outline-none focus:border-foreground/40"
              >
                <option value="all">All games</option>
                {gameOptions.map((game) => (
                  <option key={game.id} value={game.id}>
                    {game.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-1.5">
              <span className="text-[9px] uppercase tracking-[0.14em] text-muted-foreground">
                Sort
              </span>
              <select
                value={sortBy}
                onChange={(event) =>
                  setSortBy(event.target.value as SgpSort)
                }
                className="h-8 rounded-[3px] border border-border bg-background px-1.5 text-[10px] uppercase tracking-[0.12em] text-foreground outline-none focus:border-foreground/40"
              >
                <option value="hit">Hit rate</option>
                <option value="odds">Highest odds</option>
              </select>
            </label>
            <div className="flex items-center gap-1.5">
              <span className="text-[9px] uppercase tracking-[0.14em] text-muted-foreground">
                Side
              </span>
              {(
                [
                  ["all", "All"],
                  ["over", "Overs"],
                  ["under", "Unders"],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setSide(value)}
                  className={cn(
                    "rounded-[3px] border px-2.5 py-1 text-[10px] uppercase tracking-[0.12em] transition-colors",
                    side === value
                      ? "border-foreground bg-foreground text-background"
                      : "border-border text-muted-foreground hover:text-foreground",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
            <span className="ml-auto text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
              {legs.length} legs · {games.length} games
            </span>
          </div>

          {!games.length ? (
            <p className="py-16 text-center text-[12px] text-muted-foreground">
              No {size}-leg parlay fits the SGP rules right now. Try another leg
              count, game or side, or refresh the lines.
            </p>
          ) : (
            <div className="flex flex-col gap-10">
              {games.map((game) => (
                <section key={game.gameId}>
                  <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border pb-2">
                    <h2 className="text-[13px] font-medium tracking-[0.02em]">
                      {game.label}
                    </h2>
                    <span className="text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                      {gameTime(game.tipoff)} · {game.legs} legs
                    </span>
                  </div>
                  <div className="mt-4 grid gap-4 lg:grid-cols-2">
                    {game.parlays.map((parlay) => (
                      <article key={parlay.key} className="border border-border p-4">
                        <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border pb-2">
                          <span className="text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                            {parlay.legs.length}-leg SGP
                          </span>
                          <span className="text-[11px] tabular-nums text-foreground">
                            Hit {parlayHit(parlay)}
                          </span>
                        </div>
                        <div className="divide-y divide-border/60">
                          {parlay.legs.map((leg) => (
                            <div
                              key={leg.key}
                              className="flex items-center justify-between gap-3 py-2"
                            >
                              <div className="min-w-0">
                                <p className="truncate text-[12px] font-medium leading-tight">
                                  <Link
                                    to={`/hit-rate/player/${leg.playerId}?stat=${leg.stat}`}
                                    state={{ from: "/sgps" }}
                                    title={`Open ${leg.name}'s ${CATEGORY_LABELS[leg.stat]} profile`}
                                    className="hover:underline hover:underline-offset-2"
                                  >
                                    {leg.name}
                                  </Link>{" "}
                                  <span className="text-muted-foreground">
                                    · {leg.teamAbbr}
                                  </span>
                                </p>
                                <p className="mt-0.5 text-[9px] uppercase tracking-[0.1em] text-muted-foreground">
                                  {leg.side === "over" ? "Over" : "Under"}{" "}
                                  {leg.line} {CATEGORY_LABELS[leg.stat]} ·{" "}
                                  {priceLabel(leg.price)}
                                </p>
                              </div>
                              <div className="shrink-0 text-right">
                                <p className="text-[12px] tabular-nums">
                                  {pctLabel(leg.probability)}
                                </p>
                                <p className="text-[9px] uppercase tracking-[0.1em] text-muted-foreground">
                                  L5 {hitRateLabel(leg.l5)} · H2H{" "}
                                  {hitRateLabel(leg.h2h)} · Matchup {leg.grade}
                                </p>
                              </div>
                            </div>
                          ))}
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2 text-[9px] uppercase tracking-[0.1em] text-muted-foreground">
                          <span>Together {jointLabel(parlay)}</span>
                          <span>
                            Leg prices multiply to{" "}
                            {parlay.payoutDecimal.toFixed(2)}
                          </span>
                        </div>
                      </article>
                    ))}
                  </div>
                </section>
              ))}
            </div>
          )}

          <div className="border-t border-border pt-5 text-[10px] leading-5 text-muted-foreground">
            Leg hit rate shrinks each window toward 50% and blends L10 (40%),
            season (35%) and L5 (25%). Hit is the product of the leg rates, so
            it assumes legs are independent; legs in one game can be correlated.
            Fair odds are 1 / Hit. Together is the count of games in the
            players&apos; logs where all legs hit; pushes are skipped. Odds do
            not filter legs; only the L5, H2H and matchup rules do. Alt rungs
            come from any quoted book; the sync keeps
            the four rungs closest to the main line on each side of each prop.
            Leg prices multiply to the payout with no same-game
            correlation adjustment. Highest odds ranks each game&apos;s parlays
            by the product of the leg prices. {live ? "Live board" : "Snapshot"} ·{" "}
            {board.meta.source}.
          </div>
        </div>
      </main>
    </AppShell>
  );
}
