import {
  trackingName,
  type HistoricalTracking,
} from "../src/lib/tracking-history";
import { mkdir, writeFile } from "node:fs/promises";

export type FeedRow = [number, string, string, number | null];
type FetchRows = (
  day: string,
  measure: "Passing" | "Rebounding",
) => Promise<FeedRow[]>;

// Write separately so a normal tracking refresh (including --force) never drops prior seasons.
export async function archiveSeason(
  year: number,
  days: string[],
  get: FetchRows,
) {
  const players: HistoricalTracking = {};
  const identities = new Map<string, number>();
  let covered = 0;
  for (const day of days.sort()) {
    const passing = await get(day, "Passing");
    const rebounding = await get(day, "Rebounding");
    if (!passing.length && !rebounding.length) {
      console.warn("No regular-season tracking on", day);
      continue;
    }
    if (!passing.length || !rebounding.length)
      throw Error("Incomplete feed for " + day);
    for (const [index, rows] of [passing, rebounding].entries()) {
      for (const [id, name, , value] of rows) {
        const key = trackingName(name);
        if (!key || !Number.isFinite(value)) continue;
        if (identities.has(key) && identities.get(key) !== id)
          throw Error("Ambiguous NBA player name: " + name);
        identities.set(key, id);
        const log = (players[key] ??= {});
        const pair = (log[day] ??= [null, null]);
        pair[index] = value;
      }
    }
    covered++;
  }
  if (covered < 150)
    throw Error("Incomplete regular season: " + covered + " dates");
  await mkdir("public/tracking-history", { recursive: true });
  const file = "public/tracking-history/" + year + ".json";
  await writeFile(file, JSON.stringify(players) + "\n");
  console.log(
    file,
    covered,
    "dates",
    identities.size,
    "players",
    Object.values(players).reduce((n, log) => n + Object.keys(log).length, 0),
    "player games",
  );
}
