import { writeFile } from "node:fs/promises";

// ESPN descriptions classify the finish, not the Synergy possession.
function finish(type) {
  if (/Putback|^Tip /.test(type)) return "Putback";
  if (/Alley Oop/.test(type)) return "Alley-oop";
  if (/Cutting/.test(type)) return "Cut";
  if (/Driving/.test(type)) return "Drive";
  if (/Pullup/.test(type)) return "Pull-up";
  if (/Step Back/.test(type)) return "Step-back";
  if (/Running/.test(type)) return "Running shot";
  if (/Hook/.test(type)) return "Hook";
  if (/Floating/.test(type)) return "Floater";
  if (/Fade|Turnaround/.test(type)) return "Fade / turnaround";
  if (/Jump Shot/.test(type)) return "Jump shot";
  if (/Dunk|Layup/.test(type)) return "Layup / dunk";
  return "Other FG";
}
function add(bucket, key, points) {
  bucket[key] = (bucket[key] ?? 0) + points;
}
export function scoringBreakdown() {
  const players = {},
    teams = {};
  function record(summary) {
    if (summary.header?.season?.type !== 2) return;
    const sides = summary.boxscore?.players;
    if (sides?.length !== 2) return;
    const makes = {};
    for (const play of summary.plays ?? []) {
      if (!play.scoringPlay || ![2, 3].includes(play.scoreValue)) continue;
      const id = play.participants?.[0]?.athlete?.id;
      if (id)
        add((makes[id] ??= {}), finish(play.type?.text ?? ""), play.scoreValue);
    }
    for (const [i, side] of sides.entries()) {
      const opponent = sides[1 - i].team.id;
      const block = side.statistics?.[0];
      if (!block?.athletes?.length) continue;
      const def = (teams[opponent] ??= { games: 0, points: {} });
      def.games++;
      for (const row of block.athletes) {
        const id = row.athlete?.id;
        const value = (k) => row.stats?.[block.keys.indexOf(k)];
        if (!id || row.didNotPlay || !row.stats?.length) continue;
        const pts = Number(value("points"));
        const ft = parseInt(value("freeThrowsMade-freeThrowsAttempted"), 10);
        if (!Number.isFinite(pts) || !Number.isFinite(ft) || pts < ft) continue;
        const p = (players[id] ??= { name: row.athlete.displayName, games: 0, points: {} });
        p.games++;
        if (ft) add(p.points, "FreeThrows", ft);
        const scoring = makes[id] ?? {};
        const sum = Object.values(scoring).reduce((a, b) => a + b, 0);
        // Only attribute finishes when the player's made points reconcile.
        const verified = sum === pts - ft ? scoring : { "Other FG": pts - ft };
        for (const [key, n] of Object.entries(verified)) {
          if (!n) continue;
          add(p.points, key, n);
          add(def.points, key, n);
        }
      }
    }
  }
  async function save(snapshot) {
    const all = Object.values(teams);
    if (all.length !== 30 || all.some((t) => !t.games))
      throw Error("Incomplete scoring breakdown");
    const ranks = {};
    for (const [id, t] of Object.entries(teams)) {
      const rank = (ranks[id] = {});
      for (const key of new Set(all.flatMap((x) => Object.keys(x.points)))) {
        if (key === "Other FG") continue;
        rank[key] =
          1 +
          all.filter(
            (x) =>
              (x.points[key] ?? 0) * t.games < (t.points[key] ?? 0) * x.games,
          ).length;
      }
    }
    await writeFile(
      "src/data/scoring-plays.json",
      JSON.stringify({
        season: snapshot.meta.season,
        through: snapshot.meta.throughDate,
        players,
        ranks,
      }) + "\n",
    );
  }
  return { record, save };
}
