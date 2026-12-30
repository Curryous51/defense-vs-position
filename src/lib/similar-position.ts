import archive from "@/data/position-games.json";
import { type StatKey } from "@/lib/dvp";

export const MIN_MINUTES = 18;

type Player = {
  minutes?: number;
  name: string;
  team: string;
  position: string;
  lines: Partial<Record<StatKey, number>>;
  results?: Partial<Record<StatKey, number>>;
};
type Game = { final: boolean; players: Record<string, Player> };
const teams = archive.teams as Record<string, Record<string, Game>>;

export function similarRows(position: string, opponent: string, stat: StatKey) {
  const games = teams[opponent] ?? {};
  const dates = Object.keys(games)
    .filter((date) => games[date].final)
    .sort()
    .reverse()
    .slice(0, 5);
  return dates.flatMap((date) =>
    Object.entries(games[date].players).flatMap(([id, p]) => {
      const line = p.lines[stat];
      const result = p.results?.[stat];
      if (p.position !== position || result == null || (p.minutes ?? 0) < MIN_MINUTES) return [];
      return [{ date, id, p, line, result }];
    }),
  );
}

const cache = new Map<string, { hits: number; n: number }>();

export function positionRate(row: { position: string; opponentAbbr: string; stat: StatKey }) {
  const { position, opponentAbbr, stat } = row;
  const key = [position, opponentAbbr, stat].join(":");
  const saved = cache.get(key);
  if (saved) return saved;
  let hits = 0;
  let n = 0;
  for (const { line, result } of similarRows(position, opponentAbbr, stat)) {
    if (line == null || result === line) continue;
    n++;
    if (result > line) hits++;
  }
  const sample = { hits, n };
  cache.set(key, sample);
  return sample;
}
