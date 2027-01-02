import { eligibleFrom } from "@/lib/trades";
import { InjuryBadge } from "@/components/InjuryBadge";
import { useState, useEffect } from "react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { CATEGORY_LABELS, type Snapshot, type StatKey } from "@/lib/dvp";
import { type GameLine, type GameLineFields } from "@/lib/hit-rate";
import { fetchPlayerGames } from "@/hooks/use-player-gamelog";

type Side = "With" | "Without";
const dateKey = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const day = (iso: string) => dateKey.format(new Date(iso));
type Dates = Record<string, Set<string>>;

export function filterTeammates(
  games: GameLineFields[],
  player: string,
  selected: string[],
  sides: Record<string, Side>,
  boxes: Record<string, string[]> | undefined,
  dates: Dates,
  withoutFrom = "",
) {
  if (!selected.length) return games;
  return games.filter((game) => {
    const key = day(game.date);
    if (key < withoutFrom) return false;
    const ids = boxes?.[key];
    if (boxes && !ids?.includes(player)) return false;
    return selected.every((id) => {
      const appeared = ids
        ? ids.includes(id)
        : dates[id]?.has(key + ":" + game.opponentId);
      return appeared === (sides[id] === "With");
    });
  });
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
  statuses?: Record<string, string>,
) {
  const initial = { player, sides: {} as Record<string, Side> };
  const [choice, setChoice] = useState(initial);
  const roster = [...(dvp.lineups[team] ?? []), ...(dvp.bench?.[team] ?? [])];
  const options = roster.filter((p) => p.id !== player);
  const { sides } = choice.player === player ? choice : initial;
  const selected = options.filter((p) => sides[p.id]);
  const active = selected.length > 0;
  // Every absent teammate must already have joined this team.
  const withoutFrom = selected
    .filter(p => sides[p.id] === "Without")
    .map(p => eligibleFrom(team, p, dvp.appearances))
    .sort().pop() ?? "";
  const boxes = dvp.appearances?.[team];
  const inSeason = (iso: string) => {
    const d = new Date(iso);
    return d.getUTCFullYear() + Number(d.getUTCMonth() >= 8) === season;
  };
  const played = games.filter((g) => inSeason(g.date) && g.minutes > 0);
  const dates: Dates = {};
  const [remote, setRemote] = useState<Record<string, string[]>>({});
  const needed: string[] = [];
  if (!boxes)
    for (const mate of selected) {
      const local = new Set(
        (history?.[mate.id] ?? [])
          .filter((g) => inSeason(g[0]) && g[4] > 0)
          .map((g) => day(g[0]) + ":" + g[1]),
      );
      const key = season + ":" + mate.id;
      if (local.size !== mate.games && !remote[key]) needed.push(mate.id);
      const verified = local.size === mate.games ? local : new Set(remote[key]);
      if (verified.size && verified.size === mate.games)
        dates[mate.id] = verified;
    }
  const missing = needed.join(",");
  useEffect(() => {
    if (!missing) return;
    let cancelled = false;
    void Promise.all(
      missing.split(",").map(async (id) => {
        const rows = await fetchPlayerGames(id, season).catch(() => []);
        return [
          season + ":" + id,
          rows
            .filter((g) => g.minutes > 0)
            .map((g) => day(g.date) + ":" + g.opponentId),
        ] as const;
      }),
    ).then((entries) => {
      if (!cancelled)
        setRemote((prev) => ({ ...prev, ...Object.fromEntries(entries) }));
    });
    return () => {
      cancelled = true;
    };
  }, [missing, season]);
  const ready = boxes
    ? played.some((g) => boxes[day(g.date)]?.includes(player))
    : roster.find((p) => p.id === player)?.games === played.length &&
      selected.every((p) => dates[p.id]);
  const filtered = !active
    ? games
    : ready
      ? filterTeammates(
          played,
          player,
          selected.map((p) => p.id),
          sides,
          boxes,
          dates,
          withoutFrom,
        )
      : [];
  const reset = () => setChoice(initial);
  const select = (id: string, mode: Side) => {
    const next = { ...sides };
    if (next[id] === mode) delete next[id];
    else next[id] = mode;
    setChoice({ player, sides: next });
  };
  const controls = options.length ? (
    <div
      role="group"
      aria-label="Teammate availability"
      className="inline-flex gap-1.5"
    >
      {(["With", "Without"] as const).map((mode) => {
        const picks = selected.filter((p) => sides[p.id] === mode);
        return (
          <Popover key={mode}>
            <PopoverTrigger
              data-active={picks.length > 0}
              className="h-7 rounded-[3px] border border-border px-2 text-[9px] uppercase tracking-[0.12em] hover:border-foreground data-[active=true]:border-foreground data-[active=true]:bg-foreground data-[active=true]:text-background"
            >
              {mode}
              {picks.length ? " (" + picks.length + ")" : ""}{" "}
              <span aria-hidden="true">▾</span>
            </PopoverTrigger>
            <PopoverContent align="start" className="max-w-[90vw] p-3 text-xs">
              <div className="mb-2 flex justify-between gap-2">
                <span>
                  {mode === "With"
                    ? "All selected players played"
                    : "None of the selected players played"}
                </span>
                <button
                  type="button"
                  disabled={!picks.length}
                  className="underline disabled:opacity-40"
                  onClick={() => {
                    const next = { ...sides };
                    for (const p of picks) delete next[p.id];
                    setChoice({ player, sides: next });
                  }}
                >
                  Clear
                </button>
              </div>
              <div className="max-h-64 overflow-y-auto">
                {options.map((p) => (
                  <label
                    key={p.id}
                    className="flex cursor-pointer items-center gap-2 py-1.5"
                  >
                    <input
                      type="checkbox"
                      checked={sides[p.id] === mode}
                      onChange={() => select(p.id, mode)}
                    />
                    <span className="min-w-0">{p.name}</span>
                    <span className="ml-auto flex shrink-0 flex-col items-end text-[10px] text-muted-foreground">
                      <InjuryBadge status={statuses ? statuses[p.id] : p.injuryStatus} />
                      {sides[p.id] && sides[p.id] !== mode && (
                        <span>Move from {sides[p.id]}</span>
                      )}
                    </span>
                  </label>
                ))}
              </div>
            </PopoverContent>
          </Popover>
        );
      })}
    </div>
  ) : null;
  const decisions =
    line === null ? [] : filtered.filter((g) => g[stat] !== line);
  const hits =
    line === null ? 0 : decisions.filter((g) => g[stat] > line).length;
  const summary = active ? (
    <div className="flex w-full flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
      {selected.map((p) => (
        <button
          key={p.id}
          type="button"
          onClick={() => select(p.id, sides[p.id])}
          aria-label={"Remove " + p.name}
          className="rounded-sm bg-muted px-2 py-1"
        >
          {sides[p.id]} {p.name} ×
        </button>
      ))}
      {missing
        ? "Loading teammate games…"
        : !ready
          ? "Teammate game records unavailable"
          : filtered.length
            ? "Season · " +
              filtered.length +
              " games · " +
              (
                filtered.reduce((sum, g) => sum + g[stat], 0) / filtered.length
              ).toFixed(1) +
              " " +
              CATEGORY_LABELS[stat] +
              " avg" +
              (decisions.length
                ? " · " +
                  Math.round((100 * hits) / decisions.length) +
                  "% over (" +
                  hits +
                  "/" +
                  decisions.length +
                  ")"
                : "")
            : "No matching games this season"}
    </div>
  ) : null;
  return { controls, active, filtered, summary, reset };
}
