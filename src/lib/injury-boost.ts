import type { Snapshot } from "./dvp";
import { gameStat, type HitRateBoard, type GameLine } from "./hit-rate";
import { nbaDate } from "./rest-calendar";

export interface InjuryBoost {
    names: string; delta: number; hits: number; n: number;
    withAvg: number; withoutAvg: number; withCount: number; withoutCount: number;
  }

export function injuryBoosts(board: HitRateBoard, data: Snapshot, statuses?: Record<string, string>) {
  const results = new Map<string, InjuryBoost>();
  const teams = new Set(board.rows.map(row => row.teamId));
  for (const team of teams) {
    const boxes = data.appearances?.[team];
    if (!boxes) continue;
    const dates = Object.keys(boxes).sort();
    const out = [...(data.lineups[team] ?? []), ...(data.bench?.[team] ?? [])]
      .filter(p => (statuses ? statuses[p.id] : p.injuryStatus) === "Out")
      .map(p => ({ ...p, first: dates.find(date => boxes[date].includes(p.id)) }))
      .filter(p => p.first);
    if (!out.length) continue;
    // Do not count games before an absent teammate joined the rotation.
    const first = out.map(p => p.first!).sort()[out.length - 1];
    const split = new Map<string, boolean>();
    for (const date of dates) {
      if (date < first) continue;
      const count = out.filter(p => boxes[date].includes(p.id)).length;
      if (count === 0 || count === out.length) split.set(date, count === 0);
    }
    const names = out.map(p => p.name).join(", ");
    const samples = new Map<string, { withTeam: GameLine[]; without: GameLine[] }>();
    for (const row of board.rows) {
      if (row.teamId !== team || out.some(p => p.id === row.playerId)) continue;
      let sample = samples.get(row.playerId);
      if (!sample) {
        sample = { withTeam: [], without: [] };
        for (const game of board.history?.[row.playerId] ?? []) {
          const date = nbaDate(game[0]);
          const absent = split.get(date);
          if (absent === undefined || !boxes[date].includes(row.playerId) || game[4] <= 0) continue;
          (absent ? sample.without : sample.withTeam).push(game);
        }
        samples.set(row.playerId, sample);
      }
      const { withTeam, without } = sample;
      if (withTeam.length < 5 || without.length < 5) continue;
      const average = (games: GameLine[]) => games.reduce((sum, g) => sum + gameStat(g, row.stat), 0) / games.length;
      const withAvg = average(withTeam);
      const withoutAvg = average(without);
      const decisions = without.map(g => gameStat(g, row.stat)).filter(v => v !== row.line);
      results.set(row.playerId + "|" + row.stat, {
        names, delta: Number((withoutAvg - withAvg).toFixed(1)), withAvg, withoutAvg,
        withCount: withTeam.length, withoutCount: without.length,
        hits: decisions.filter(v => v > row.line).length, n: decisions.length,
      });
    }
  }
  return results;
}
