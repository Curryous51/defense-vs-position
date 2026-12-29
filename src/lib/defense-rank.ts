import raw from "@/data/defense.json";
import type { Position } from "@/lib/dvp";

type Split = Position | "Overall";
const teams: Record<string, Record<Split, Record<string, number>>> = raw.teams;

export function defenseRank(id: string | undefined, split: Split, metric: string) {
  const value = id ? teams[id]?.[split]?.[metric] : undefined;
  if (value == null) return null;
  const pool = Object.values(teams)
    .map((team) => team[split]?.[metric])
    .filter((n) => Number.isFinite(n));
  return pool.length === 30 ? 1 + pool.filter((n) => n < value).length : null;
}
