import { readFile, writeFile } from "node:fs/promises";

// Box scores supply participation and results independently of prop availability.
// The prop sync separately maintains each player's pregame lines.
export async function savePositionResults(games, snapshot) {
  const file = "src/data/position-games.json";
  const archive = JSON.parse(await readFile(file, "utf8"));
  if (archive.season !== snapshot.meta.season) {
    archive.season = snapshot.meta.season;
    archive.teams = {};
  }
  const day = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const abbr = new Map(snapshot.teams.map((t) => [t.id, t.abbr]));
  const slots = new Map();
  for (const list of [
    ...Object.values(snapshot.lineups),
    ...Object.values(snapshot.bench ?? {}),
  ])
    for (const player of list) slots.set(player.id, player.slot);
  for (const { sides, date } of games) {
    if (!date) continue;
    const key = day.format(new Date(date));
    for (const [i, side] of sides.entries()) {
      const opponent = abbr.get(sides[1 - i].id);
      const team = abbr.get(side.id);
      if (!team || !opponent) continue;
      const dates = (archive.teams[opponent] ??= {});
      const game = (dates[key] ??= { players: {} });
      game.final = true;
      for (const { id, name, pos, minutes, values } of side.players) {
        const existing = game.players[id];
        const position = existing?.position ?? slots.get(id) ?? pos;
        const { pts, reb, ast, tpm } = values;
        if (!position || !name || ![pts, reb, ast, tpm].every(Number.isFinite))
          continue;
        game.players[id] = {
          name,
          team,
          position,
          minutes: Number.isFinite(minutes) ? minutes : existing?.minutes,
          lines: existing?.lines ?? {},
          results: { pts, reb, ast, tpm, pra: pts + reb + ast },
        };
      }
    }
  }
  for (const dates of Object.values(archive.teams)) {
    const completed = Object.keys(dates)
      .filter((d) => dates[d].final)
      .sort()
      .reverse();
    for (const d of completed.slice(5)) delete dates[d];
  }
  await writeFile(file, JSON.stringify(archive) + "\n");
}
