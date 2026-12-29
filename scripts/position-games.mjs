import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const file = "src/data/position-games.json";
const boardPath = "src/data/hit-rate.json";
const current = JSON.parse(readFileSync(boardPath, "utf8"));
const rebuild = process.argv.includes("--backfill");
let archive =
  !rebuild && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
if (archive.season !== current.meta.season)
  archive = { season: current.meta.season, teams: {} };

// A single NBA slate can span two UTC dates. Use Eastern dates for both feeds.
const day = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const dates = new Map();
function date(time) {
  if (!dates.has(time)) dates.set(time, day.format(new Date(time)));
  return dates.get(time);
}
function game(team, time) {
  const games = (archive.teams[team] ??= {});
  return (games[date(time)] ??= { final: false, players: {} });
}
function merge(board) {
  if (board.meta.season !== archive.season) return;
  for (const r of board.rows) {
    if (!r.teamAbbr || !r.opponentAbbr || !r.position) continue;
    if (
      !(Date.parse(board.meta.generatedAt) < Date.parse(r.tipoff)) ||
      !Number.isFinite(r.line)
    )
      continue;
    const players = game(r.opponentAbbr, r.tipoff).players;
    const player = (players[r.playerId] ??= {
      name: r.name,
      team: r.teamAbbr,
      lines: {},
    });
    player.position = r.position;
    player.lines[r.stat] = r.line;
  }
  // Record completed dates even when no props were offered at this position.
  for (const [id, logs] of Object.entries(board.history ?? {})) {
    for (const [time, , opp, , minutes, pts, reb, ast, tpm] of logs) {
      if (!opp || !time || minutes <= 0 || !Number.isFinite(Date.parse(time)))
        continue;
      const g = game(opp, time);
      g.final = true;
      const p = g.players[id];
      if (p) {
        p.minutes ??= minutes;
        p.results = { pts, reb, ast, tpm, pra: pts + reb + ast };
      }
    }
  }
}
if (rebuild) {
  const git = (...args) =>
    execFileSync("git", args, { encoding: "utf8", maxBuffer: 64000000 });
  const refs = git(
    "log",
    "--first-parent",
    "--reverse",
    "--format=%H",
    "--",
    boardPath,
  )
    .trim()
    .split(/\s+/);
  for (const ref of refs) merge(JSON.parse(git("show", ref + ":" + boardPath)));
}
merge(current);
for (const games of Object.values(archive.teams)) {
  const completed = Object.keys(games)
    .filter((d) => games[d].final)
    .sort()
    .reverse();
  for (const d of Object.keys(games)) if (d < completed[4]) delete games[d];
}
writeFileSync(file, JSON.stringify(archive) + "\n");

