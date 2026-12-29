import { writeFile } from "node:fs/promises";
const slots = ["PG", "SG", "SF", "PF", "C"];
const pair = (x) => String(x).split("-").map(Number);
const key = (name) =>
  name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\b(jr|sr|ii|iii|iv)\b/g, "")
    .replace(/[^a-z]/g, "");

// Keep compact game totals rather than retaining a season of play-by-play.
export function compactGame(s, eligibility) {
  const teams = s.boxscore?.teams,
    comp = s.header?.competitions?.[0];
  if (s.header?.season?.type !== 2 || teams?.length !== 2 || !comp) return;
  const periods = comp.competitors[0].linescores?.length;
  if (!periods || periods < 4) return;
  const sides = teams.map((t) => {
    const id = t.team.id;
    const stats = Object.fromEntries(
      t.statistics.map((x) => [x.name, x.displayValue]),
    );
    const [fg, fga] = pair(stats["fieldGoalsMade-fieldGoalsAttempted"]);
    const [tpm, tpa] = pair(
      stats["threePointFieldGoalsMade-threePointFieldGoalsAttempted"],
    );
    const [, fta] = pair(stats["freeThrowsMade-freeThrowsAttempted"]);
    const orb = +stats.offensiveRebounds,
      drb = +stats.defensiveRebounds,
      ast = +stats.assists;
    const pts = Number(comp.competitors.find((c) => c.team.id === id)?.score);
    const total = {
      pts,
      fg,
      fga,
      tpm,
      tpa,
      fta,
      orb,
      drb,
      reb: +stats.totalRebounds,
      ast,
      paint: +stats.pointsInPaint,
    };
    const possessions =
      fga + 0.44 * fta - orb + Number(stats.totalTurnovers ?? stats.turnovers);
    const block = s.boxscore.players?.find((p) => p.team.id === id)
      ?.statistics?.[0];
    if (
      !block?.athletes ||
      !Object.values(total).every(Number.isFinite) ||
      !Number.isFinite(possessions)
    )
      return;
    const assisted = {};
    for (const play of s.plays ?? []) {
      if (
        play.team?.id !== id ||
        !play.scoringPlay ||
        ![2, 3].includes(play.scoreValue) ||
        !play.text?.includes(" assists)")
      )
        continue;
      const passer = play.participants?.[1]?.athlete?.id;
      if (passer) (assisted[passer] ??= []).push(play.scoreValue);
    }
    const players = [];
    for (const row of block.athletes) {
      if (row.didNotPlay || !row.stats?.length) continue;
      const val = (k) => row.stats[block.keys.indexOf(k)];
      const [fg, fga] = pair(val("fieldGoalsMade-fieldGoalsAttempted"));
      const [tpm, tpa] = pair(
        val("threePointFieldGoalsMade-threePointFieldGoalsAttempted"),
      );
      const [, fta] = pair(val("freeThrowsMade-freeThrowsAttempted"));
      const a = row.athlete,
        ast = +val("assists");
      const values = {
        fg,
        fga,
        tpm,
        tpa,
        fta,
        ast,
        pts: +val("points"),
        reb: +val("rebounds"),
        orb: +val("offensiveRebounds"),
        drb: +val("defensiveRebounds"),
      };
      const scores = assisted[a.id] ?? [];
      if (scores.length === ast)
        values.created = scores.reduce((x, y) => x + y, 0);
      const eligible = eligibility.get(key(a.displayName ?? "")) ?? [];
      const role = a.position?.abbreviation;
      const pos =
        eligible.find((p) => p.endsWith(role)) ??
        eligible[0] ??
        (role === "C" ? "C" : null);
      const minutes = Number.parseFloat(val("minutes"));
      players.push({ id: a.id, name: a.displayName, pos, minutes, values });
    }
    if (players.length < 5) return;
    if (
      players.every((p) => p.values.created != null) &&
      players.reduce((n, p) => n + p.values.ast, 0) === ast
    )
      total.created = players.reduce((n, p) => n + p.values.created, 0);
    return { id, total, players, possessions };
  });
  if (sides.some((s) => !s)) return;
  const pace =
    ((sides[0].possessions + sides[1].possessions) * 24) /
    (48 + 5 * (periods - 4));
  return { sides, pace, date: comp.date };
}

export async function saveDefense(games, snapshot) {
  const roster = new Map();
  for (const list of [
    ...Object.values(snapshot.lineups),
    ...Object.values(snapshot.bench),
  ])
    for (const p of list) roster.set(p.id, p.slot);
  const result = {};
  for (const { sides, pace } of games) {
    for (const [i, offense] of sides.entries()) {
      const defense = sides[1 - i];
      const team = (result[defense.id] ??= {});
      const add = (tab, values) => {
        const bucket = (team[tab] ??= {});
        for (const [metric, value] of Object.entries(values)) {
          if (!Number.isFinite(value)) continue;
          const item = (bucket[metric] ??= [0, 0]);
          item[0] += value;
          item[1]++;
        }
      };
      const context = { pace, miss: offense.total.fga - offense.total.fg };
      add("Overall", { ...offense.total, ...context });
      for (const slot of slots) {
        const group = offense.players.filter(
          (p) => (roster.get(p.id) ?? p.pos) === slot,
        );
        const totals = {};
        for (const k of [
          "pts",
          "reb",
          "ast",
          "fg",
          "fga",
          "fta",
          "tpm",
          "tpa",
          "orb",
          "drb",
          "created",
        ]) {
          if (k === "created" && offense.total.created == null) continue;
          totals[k] = group.reduce((n, p) => n + p.values[k], 0);
        }
        add(slot, { ...totals, pace, miss: totals.fga - totals.fg });
      }
    }
  }
  if (Object.keys(result).length !== 30)
    throw Error("Incomplete league defense data");
  for (const team of Object.values(result))
    for (const bucket of Object.values(team)) {
      for (const [k, [sum, count]] of Object.entries(bucket))
        bucket[k] = sum / count;
      if (bucket.fga) bucket.fgp = (100 * bucket.fg) / bucket.fga;
      if (bucket.tpa) bucket.tpp = (100 * bucket.tpm) / bucket.tpa;
      bucket.pra = bucket.pts + bucket.reb + bucket.ast;
      for (const k of Object.keys(bucket)) bucket[k] = +bucket[k].toFixed(5);
    }
  await writeFile(
    "src/data/defense.json",
    JSON.stringify({
      season: snapshot.meta.season,
      games: games.length,
      teams: result,
    }) + "\n",
  );
}
