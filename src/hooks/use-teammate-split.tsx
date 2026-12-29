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
  side: Side,
  boxes: Record<string, string[]> | undefined,
  dates: Dates,
) {
  if (!selected.length) return games;
  return games.filter((game) => {
    const key = day(game.date);
    const ids = boxes?.[key];
    if (boxes && !ids?.includes(player)) return false;
    return selected.every((id) => {
      const appeared = ids
        ? ids.includes(id)
        : dates[id]?.has(key + ":" + game.opponentId);
      return appeared === (side === "With");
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
) {
  const initial = { player, side: "With" as Side, ids: [] as string[] };
  const [choice, setChoice] = useState(initial);
  const roster = [...(dvp.lineups[team] ?? []), ...(dvp.bench?.[team] ?? [])];
  const options = roster.filter((p) => p.id !== player);
  const { ids, side } = choice.player === player ? choice : initial;
  const selected = options.filter((p) => ids.includes(p.id));
  const active = selected.length > 0;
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
          side,
          boxes,
          dates,
        )
      : [];
  const reset = () => setChoice(initial);
  const select = (id: string) =>
    setChoice({
      player,
      side,
      ids: ids.includes(id) ? ids.filter((i) => i !== id) : [...ids, id],
    });
  const controls = options.length ? (
    <div className="flex flex-wrap items-center gap-2">
      <div
        role="group"
        aria-label="Teammate availability"
        className="inline-flex"
      >
        {(["With", "Without"] as const).map((mode) => (
          <button
            type="button"
            key={mode}
            aria-pressed={side === mode}
            onClick={() => setChoice({ player, side: mode, ids })}
            className="h-7 border border-border px-2 text-[9px] uppercase tracking-[0.12em] first:rounded-l-[3px] last:rounded-r-[3px] aria-pressed:border-foreground aria-pressed:bg-foreground aria-pressed:text-background"
          >
            {mode}
          </button>
        ))}
      </div>
      <Popover>
        <PopoverTrigger
          className="h-7 max-w-48 truncate rounded-[3px] border border-border px-2 text-[11px]"
          title={selected.map((p) => p.name).join(", ")}
        >
          {selected.length === 1
            ? selected[0].name
            : active
              ? selected.length + " teammates"
              : "Select teammates"}{" "}
          ▾
        </PopoverTrigger>
        <PopoverContent align="start" className="max-w-[90vw] p-3 text-xs">
          <div className="mb-2 flex justify-between gap-2">
            <span>
              {side === "With"
                ? "All selected players played"
                : "None of the selected players played"}
            </span>
            <button
              type="button"
              onClick={() => setChoice({ player, side, ids: [] })}
              className="underline"
            >
              Clear
            </button>
          </div>
          {options.map((p) => (
            <label
              key={p.id}
              className="flex cursor-pointer items-center gap-2 py-1.5"
            >
              <input
                type="checkbox"
                checked={ids.includes(p.id)}
                onChange={() => select(p.id)}
              />
              {p.name}
              <span className="ml-auto text-[10px] text-muted-foreground">
                {p.injuryStatus}
              </span>
            </label>
          ))}
        </PopoverContent>
      </Popover>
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
          onClick={() => select(p.id)}
          aria-label={"Remove " + p.name}
          className="rounded-sm bg-muted px-2 py-1"
        >
          {p.name} ×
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
