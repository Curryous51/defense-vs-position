/**
 * Regenerates the checked-in fallback snapshot at src/data/dvp.json.
 *
 * The running app refreshes itself every morning from the Convex cron
 * (convex/crons.ts); this script only exists so the fallback data can be
 * rebuilt offline.
 *
 * Usage: bun scripts/sync-nba.ts
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { buildSnapshot } from "../src/convex/nbaBuilder";

import { savePositionResults } from "./position-results.mjs";
import { compactGame, saveDefense } from "./defense.mjs";
import { scoringBreakdown } from "./scoring-plays.mjs";

const scoring = scoringBreakdown();
const games = [];
const snapshot = await buildSnapshot({
  onBox(summary, eligibility) {
    const game = compactGame(summary, eligibility);
    if (game) {
      games.push(game);
      scoring.record(summary);
    }
  },
  onProgress: (message) => console.log(message),
});

const outFile = path.resolve("src/data/dvp.json");
await mkdir(path.dirname(outFile), { recursive: true });
await writeFile(outFile, `${JSON.stringify(snapshot, null, 2)}\n`);
console.log(`Wrote ${outFile}`);

if (games.length >= snapshot.meta.gamesSampled * 0.95) {
  await scoring.save(snapshot);
  await saveDefense(games, snapshot);
  await savePositionResults(games, snapshot);
  console.log("Updated defense panel from " + games.length + " games");
} else {
  console.warn("Keeping previous defense panel due to incomplete box scores");
}
