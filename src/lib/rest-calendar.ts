import type { Snapshot } from "./dvp";
import completed from "../data/rest-calendar.json";

export const REST_OPTIONS = ["1 day rest", "2 days rest", "F B2B", "B B2B"] as const;
const eastern = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
});
export const nbaDate = (iso: string) => eastern.format(new Date(iso));
const dayIndex = (date: string) => Date.parse(date) / 86400000;

// Completed ESPN matchups retain the historical team even after a trade.
export function restCalendar(data: Snapshot) {
  const days = new Map<string, Set<number>>();
  const opponents = new Map<string, string>();
  function add(team: string, date: string, opponent?: string) {
    let dates = days.get(team);
    if (!dates) days.set(team, dates = new Set());
    dates.add(dayIndex(date));
    if (opponent) opponents.set(date + ":" + team, opponent);
  }
  for (const [date, pairs] of Object.entries(completed)) {
    for (const pair of pairs) {
      const [a, b] = pair.split("-");
      add(a, date, b);
      add(b, date, a);
    }
  }
  for (const [team, boxes] of Object.entries(data.appearances ?? {})) {
    for (const date of Object.keys(boxes)) add(team, date);
  }
  for (const game of data.matchups) {
    const date = nbaDate(game.date);
    add(game.home, date, game.away);
    add(game.away, date, game.home);
  }
  return (iso: string, team: string, opponent?: string, player?: string) => {
    const date = nbaDate(iso);
    const actual = (opponent && opponents.get(date + ":" + opponent)) ||
      (player && Object.keys(data.appearances ?? {}).find(id =>
        data.appearances?.[id]?.[date]?.includes(player))) || team;
    const schedule = days.get(actual);
    const today = dayIndex(date);
    const labels: string[] = [];
    if (schedule?.has(today - 1)) labels.push("B B2B");
    else if (schedule?.has(today - 2)) labels.push("1 day rest");
    else if (schedule?.has(today - 3)) labels.push("2 days rest");
    else if (schedule && [...schedule].some(d => d < today && d > today - 90)) labels.push("3+ days rest");
    if (schedule?.has(today + 1)) labels.push("F B2B");
    return labels;
  };
}
