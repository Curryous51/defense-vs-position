import { useState } from "react";
import { CATEGORY_LABELS, type Snapshot, type StatKey } from "@/lib/dvp";
import { type GameLine, type GameLineFields } from "@/lib/hit-rate";
import { usePlayerGamelog } from "@/hooks/use-player-gamelog";

type Side = "With" | "Without";
const dateKey = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const day = (iso: string) => dateKey.format(new Date(iso));

export function splitGames(
  games: GameLineFields[],
  player: string,
  mate: string,
  boxes: Record<string, string[]> | undefined,
  dates: Set<string> | null,
) {
  const groups: { With: GameLineFields[]; Without: GameLineFields[] } = {
    With: [],
    Without: [],
  };
  for (const game of games) {
    const key = day(game.date);
    const ids = boxes?.[key];
    if (boxes && !ids?.includes(player)) continue;
    if (!ids && !dates) continue;
    const together = ids
      ? ids.includes(mate)
      : dates?.has(key + ":" + game.opponentId);
    groups[together ? "With" : "Without"].push(game);
  }
  return groups;
}

export function useTeammateSplit(
  dvp: Snapshot,
  team: string,
  player: string,
  games: GameLineFields[],
  season: number,
  stat: StatKey,
  line: number | null,
  history?: Record<string, GameLine[]>,
) {
  const [choice, choose] = useState({
    player: "",
    id: "",
    side: null as Side | null,
  });
  const roster = [...(dvp.lineups[team] ?? []), ...(dvp.bench?.[team] ?? [])];
  const options = roster.filter((p) => p.id !== player);
  const mate =
    choice.player === player
      ? options.find((p) => p.id === choice.id)
      : undefined;
  const boxes = dvp.appearances?.[team];
  const inSeason = (date: string) => {
    const d = new Date(date);
    return d.getUTCFullYear() + Number(d.getUTCMonth() >= 8) === season;
  };
  const played = games.filter((g) => inSeason(g.date) && g.minutes > 0);
  const logs = mate ? history?.[mate.id] : undefined;
  const remote = usePlayerGamelog(mate?.id, season, !!mate && !boxes && !logs);
  // Before the first box-score sync, only use logs matching the roster's season totals.
  const dates = new Set(
    logs
      ? logs
          .filter((g) => inSeason(g[0]) && g[4] > 0)
          .map((g) => day(g[0]) + ":" + g[1])
      : remote.games
          .filter((g) => inSeason(g.date) && g.minutes > 0)
          .map((g) => day(g.date) + ":" + g.opponentId),
  );
  const complete =
    mate &&
    dates.size === mate.games &&
    dates.size > 0 &&
    roster.find((p) => p.id === player)?.games === played.length;
  const groups = splitGames(
    played,
    player,
    mate?.id ?? "",
    boxes,
    complete ? dates : null,
  );
  const covered = groups.With.length + groups.Without.length;
  const active = mate && covered ? choice.side : null;
  const controls = options.length ? (
    <section className="mt-4 border border-border p-3">
      <div className="flex flex-wrap items-center gap-3">
        <label
          htmlFor="teammate"
          className="text-[10px] uppercase tracking-[0.14em] text-muted-foreground"
        >
          With / Without
        </label>
        <select
          id="teammate"
          className="max-w-full border border-border bg-background px-2 py-1.5 text-xs"
          value={mate?.id ?? ""}
          onChange={(e) => choose({ player, id: e.target.value, side: null })}
        >
          <option value="">Select teammate</option>
          {options.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
              {p.injuryStatus ? " · " + p.injuryStatus : ""}
            </option>
          ))}
        </select>
        {mate && (
          <button
            type="button"
            className="ml-auto text-xs underline"
            onClick={() => choose({ player, id: "", side: null })}
          >
            Clear
          </button>
        )}
      </div>
      {mate &&
        (covered ? (
          <>
            <p className="mt-3 text-[11px] text-muted-foreground">
              This season · {CATEGORY_LABELS[stat]}
              {line !== null ? " · Over " + line : ""} · {covered} of{" "}
              {played.length} games matched. Select a split to filter the chart
              and hit rates.
            </p>
            <div className="mt-2 grid grid-cols-2 gap-2">
              {(["With", "Without"] as const).map((side) => {
                const list = groups[side];
                const values = list.map((g) => g[stat]);
                const decisions = values.filter((v) => v !== line);
                const hits =
                  line === null ? 0 : decisions.filter((v) => v > line).length;
                return (
                  <button
                    type="button"
                    key={side}
                    disabled={!list.length}
                    aria-pressed={active === side}
                    onClick={() =>
                      choose({ ...choice, side: active === side ? null : side })
                    }
                    className="border border-border p-3 text-left text-xs tabular-nums hover:border-foreground aria-pressed:border-foreground aria-pressed:bg-muted disabled:opacity-60"
                  >
                    <span className="block font-medium">
                      {side} · {list.length}{" "}
                      {list.length === 1 ? "game" : "games"}
                    </span>
                    <span className="mt-1 block">
                      {list.length
                        ? (
                            values.reduce((a, b) => a + b, 0) / list.length
                          ).toFixed(1) + " avg"
                        : "—"}
                      {line !== null && decisions.length > 0
                        ? " · " +
                          Math.round((hits * 100) / decisions.length) +
                          "% over (" +
                          hits +
                          "/" +
                          decisions.length +
                          ")"
                        : ""}
                    </span>
                  </button>
                );
              })}
            </div>
          </>
        ) : (
          <p className="mt-2 text-xs text-muted-foreground">
            {remote.loading
              ? "Loading teammate games…"
              : "No verified games available for this split."}
          </p>
        ))}
    </section>
  ) : null;
  return { controls, active, filtered: active ? groups[active] : games };
}
