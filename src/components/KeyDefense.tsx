import { useState } from "react";
import raw from "@/data/defense.json";
import { POSITIONS, type StatKey } from "@/lib/dvp";
import { Info } from "lucide-react";

const labels = {
  pts: "Points allowed",
  fgp: "FG% allowed",
  paint: "Paint points allowed",
  tpm: "3PT made allowed",
  fta: "FTA allowed",
  pace: "Pace (est. poss/48)",
  reb: "Rebounds allowed",
  drb: "Defensive reb allowed",
  orb: "Offensive reb allowed",
  miss: "Opp missed FG / game",
  ast: "Assists allowed",
  created: "Points off assists allowed",
  tpa: "3PT attempts allowed",
  tpp: "3PT% allowed",
  fga: "FGA allowed",
  pra: "PRA allowed",
};
type Metric = keyof typeof labels;
const metrics: Record<StatKey, Metric[]> = {
  pts: ["pts", "fgp", "paint", "tpm", "fta", "pace"],
  reb: ["reb", "drb", "orb", "miss", "pace"],
  ast: ["ast", "created", "fgp", "tpm", "pace"],
  tpm: ["tpm", "tpa", "tpp", "ast", "pace"],
  pra: ["pra", "pts", "reb", "ast", "fgp", "pace"],
};
const tabs = ["Overall", ...POSITIONS] as const;
type Tab = (typeof tabs)[number];
const teams: Record<
  string,
  Record<Tab, Partial<Record<Metric, number>>>
> = raw.teams;
const tones = [
  "bg-red-100 text-red-800",
  "bg-amber-100 text-amber-900",
  "bg-emerald-100 text-emerald-900",
];
const matches = ["Unfavorable", "Neutral", "Favorable"];
export function KeyDefense({
  id,
  abbr,
  stat,
}: {
  id: string;
  abbr: string;
  stat: StatKey;
}) {
  const [tab, setTab] = useState<Tab>("Overall");
  const [info, setInfo] = useState(false);
  const team = teams[id];
  if (!team) return null;
  return (
    <aside className="flex min-w-0 flex-col border border-border p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-[13px] font-medium">
          Key {abbr} {stat === "tpm" ? "3PT" : stat.toUpperCase()} Defense
        </h2>
        <button
          type="button"
          aria-label="How defensive ranks are calculated"
          aria-expanded={info}
          onClick={() => setInfo(!info)}
          className="p-1 text-muted-foreground"
        >
          <Info size={14} />
        </button>
      </div>
      {info && (
        <p className="mt-2 text-[11px] leading-4 text-muted-foreground">
          {raw.season} ESPN regular season. Rank 1 allows the least. Positions
          use roster slots and eligibility, so ranks can differ from the matchup
          board. Pace uses both teams’ estimated possessions, adjusted for
          overtime. Assisted points count verified scoring plays only. Colors
          reflect higher totals for an over.
        </p>
      )}
      <div
        role="group"
        aria-label="Defense by position"
        className="my-3 flex flex-wrap justify-between gap-0.5"
      >
        {tabs.map((t) => (
          <button
            type="button"
            key={t}
            aria-pressed={tab === t}
            onClick={() => setTab(t)}
            className="rounded-[3px] px-1.5 py-1.5 text-[10px] text-muted-foreground hover:bg-muted aria-pressed:bg-foreground aria-pressed:text-background"
          >
            {t === "Overall" ? t : "vs " + t}
          </button>
        ))}
      </div>
      <table className="w-full text-left text-[11px] tabular-nums">
        <thead className="border-y border-border bg-muted/40 text-[9px] uppercase tracking-[0.12em] text-muted-foreground">
          <tr>
            <th className="py-2 pl-1 font-normal">Stats</th>
            <th className="text-right font-normal">Avg</th>
            <th className="pr-1 text-right font-normal">Rank</th>
          </tr>
        </thead>
        <tbody>
          {metrics[stat].map((metric) => {
            const key =
              metric === "paint" && tab !== "Overall" ? "fga" : metric;
            const value = team[tab][key];
            const pool = Object.values(teams)
              .map((t) => t[tab][key])
              .filter((v): v is number => v != null);
            const rank =
              value != null && pool.length === 30
                ? 1 + pool.filter((n) => n < value).length
                : 0;
            const tone = rank <= 10 ? 0 : rank <= 20 ? 1 : 2;
            return (
              <tr key={key} className="border-b border-border/70">
                <th scope="row" className="py-2.5 pl-1 font-normal">
                  {labels[key]}
                </th>
                <td className="pl-1 text-right">
                  {value == null
                    ? "—"
                    : value.toFixed(1) +
                      (["fgp", "tpp"].includes(key) ? "%" : "")}
                </td>
                <td className="pl-2 pr-1 text-right">
                  {rank ? (
                    <span
                      title={matches[tone]}
                      className={
                        "inline-block min-w-8 rounded-[3px] px-1.5 py-1 text-center font-medium " +
                        tones[tone]
                      }
                    >
                      {rank}
                    </span>
                  ) : (
                    "—"
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="mt-auto flex flex-wrap justify-center gap-3 pt-4 text-[10px] text-muted-foreground">
        {[2, 1, 0].map((i) => (
          <span key={i} className="flex items-center gap-1">
            <span
              className={
                "inline-flex size-4 items-center justify-center rounded-full " +
                tones[i]
              }
            >
              {["+", "~", "!"][2 - i]}
            </span>
            {matches[i]}
          </span>
        ))}
      </div>
    </aside>
  );
}
