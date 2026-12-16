import {
  priceDecimal,
  type GameLine,
  type HitRateBoard,
  type HitRateRow,
  type PropSide,
  type StatKey,
} from "./hit-rate";

/** Legs must be priced under this decimal odds to count as SGP legs. */
export const SGP_MAX_DECIMAL = 1.45;

/** Where each market sits in a {@link GameLine} tuple. */
const STAT_INDEX: Record<StatKey, number> = { pts: 5, reb: 6, ast: 7, tpm: 8 };

interface Sample {
  hits: number;
  n: number;
}

export interface SgpLeg {
  /** Unique within a game: player, stat, line, side. */
  key: string;
  playerId: string;
  name: string;
  teamAbbr: string;
  opponentAbbr: string;
  position: HitRateRow["position"];
  gameId: string;
  tipoff: string;
  stat: StatKey;
  line: number;
  side: PropSide;
  /** American odds. */
  price: number;
  decimal: number;
  /** Estimated chance the leg hits, 0-1. */
  probability: number;
  l5: Sample;
  l10: Sample;
  season?: Sample;
}

export interface SgpParlay {
  key: string;
  legs: SgpLeg[];
  /** Product of the leg probabilities, assuming legs are independent. */
  probability: number;
  /** Decimal odds with no bookmaker margin: 1 / probability. */
  fairDecimal: number;
  /** Product of the leg decimal prices (not a sportsbook SGP price). */
  payoutDecimal: number;
  /** Past games where every leg hit together. */
  joint: Sample;
}

export interface SgpGame {
  gameId: string;
  label: string;
  tipoff: string;
  legs: number;
  parlays: SgpParlay[];
}

/**
 * Each window is shrunk toward 50% first — 5-for-5 is not the same evidence as
 * 40-for-40 — then L10, season and L5 are blended into one leg estimate.
 */
export function legProbability(row: {
  l5?: Sample;
  l10?: Sample;
  season?: Sample;
}): number | null {
  const windows: Array<[Sample | undefined, number]> = [
    [row.l10, 0.4],
    [row.season, 0.35],
    [row.l5, 0.25],
  ];
  let weighted = 0;
  let total = 0;
  for (const [sample, weight] of windows) {
    if (!sample?.n) continue;
    // Beta(2,2) prior: 4-for-4 reads as 67%, 20-for-20 as 92%.
    weighted += weight * ((sample.hits + 2) / (sample.n + 4));
    total += weight;
  }
  return total ? weighted / total : null;
}

function makeLeg(
  row: HitRateRow,
  side: PropSide,
  price: number,
  sources: {
    l5: Sample;
    l10: Sample;
    season?: Sample;
  },
  line: number,
): SgpLeg | null {
  const decimal = priceDecimal(price);
  if (decimal === null || decimal >= SGP_MAX_DECIMAL) return null;
  const probability = legProbability(sources);
  if (probability === null) return null;
  return {
    key: `${row.playerId}|${row.stat}|${line}|${side}`,
    playerId: row.playerId,
    name: row.name,
    teamAbbr: row.teamAbbr,
    opponentAbbr: row.opponentAbbr,
    position: row.position,
    gameId: row.gameId,
    tipoff: row.tipoff,
    stat: row.stat,
    line,
    side,
    price,
    decimal,
    probability,
    l5: sources.l5,
    l10: sources.l10,
    season: sources.season,
  };
}

/**
 * Every short-odds leg on the board: the over and under sides of each main
 * line, plus the alt rungs synced under 1.45. Injured-out players are left off.
 */
export function collectLegs(board: HitRateBoard): SgpLeg[] {
  const legs = new Map<string, SgpLeg>();
  const mainByProp = new Map<string, HitRateRow>();
  for (const row of board.rows) {
    mainByProp.set(`${row.playerId}|${row.stat}`, row);
    if (row.injuryStatus === "Out") continue;
    const over = makeLeg(row, "over", row.overPrice, row, row.line);
    if (over) legs.set(over.key, over);
    if (typeof row.underPrice === "number") {
      const under = makeLeg(row, "under", row.underPrice, row, row.line);
      if (under) legs.set(under.key, under);
    }
  }
  for (const alt of board.alt ?? []) {
    const row = mainByProp.get(`${alt.playerId}|${alt.stat}`);
    if (!row || row.injuryStatus === "Out") continue;
    const leg = makeLeg(row, alt.side, alt.price, alt, alt.line);
    if (leg) legs.set(leg.key, leg);
  }
  return [...legs.values()];
}

/** Games from each player's log where every leg hit, pushes skipped. */
export function jointHit(
  history: Record<string, GameLine[]> | undefined,
  legs: SgpLeg[],
): Sample {
  if (!history || legs.length < 2) return { hits: 0, n: 0 };
  const maps = legs.map((leg) => {
    const byDate = new Map<string, boolean>();
    for (const game of history[leg.playerId] ?? []) {
      const value = Number(game[STAT_INDEX[leg.stat]]);
      if (value === leg.line) continue;
      const date = game[0].slice(0, 10);
      byDate.set(date, leg.side === "over" ? value > leg.line : value < leg.line);
    }
    return byDate;
  });
  if (maps.some((map) => map.size === 0)) return { hits: 0, n: 0 };
  const smallest = maps.reduce((a, b) => (a.size <= b.size ? a : b));
  let hits = 0;
  let n = 0;
  for (const date of smallest.keys()) {
    let allPresent = true;
    let allHit = true;
    for (const map of maps) {
      const outcome = map.get(date);
      if (outcome === undefined) {
        allPresent = false;
        break;
      }
      if (!outcome) allHit = false;
    }
    if (!allPresent) continue;
    n += 1;
    if (allHit) hits += 1;
  }
  return { hits, n };
}

function combinations<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  const pick: T[] = [];
  const walk = (start: number) => {
    if (pick.length === size) {
      out.push([...pick]);
      return;
    }
    for (let index = start; index <= items.length - (size - pick.length); index++) {
      pick.push(items[index]);
      walk(index + 1);
      pick.pop();
    }
  };
  walk(0);
  return out;
}

/** How many legs each game feeds into the combo search. */
const MAX_LEGS_PER_GAME = 12;
/** Parlays shown per game for the chosen leg count. */
const PARLAYS_PER_GAME = 4;

/**
 * Builds each game's best 2-leg or 3-leg parlays from one leg per player, ranked
 * by the combined hit estimate. The game log supplies the joint hit count.
 */
export function buildParlays(
  board: HitRateBoard,
  legs: SgpLeg[],
  size: 2 | 3,
): SgpGame[] {
  const teamsByGame = new Map<string, string[]>();
  for (const row of board.rows) {
    const list = teamsByGame.get(row.gameId) ?? [];
    if (!list.includes(row.teamAbbr)) list.push(row.teamAbbr);
    teamsByGame.set(row.gameId, list);
  }

  const byGame = new Map<string, SgpLeg[]>();
  for (const leg of legs) {
    const list = byGame.get(leg.gameId) ?? [];
    list.push(leg);
    byGame.set(leg.gameId, list);
  }

  const games: SgpGame[] = [];
  for (const [gameId, gameLegs] of byGame) {
    if (gameLegs.length < size) continue;
    const pool = [...gameLegs]
      .sort((a, b) => b.probability - a.probability || a.key.localeCompare(b.key))
      .slice(0, MAX_LEGS_PER_GAME);
    const parlays: SgpParlay[] = [];
    for (const combo of combinations(pool, size)) {
      // One leg per player: no two rungs of the same player in one parlay.
      if (new Set(combo.map((leg) => leg.playerId)).size !== size) continue;
      const probability = combo.reduce((product, leg) => product * leg.probability, 1);
      const joint = jointHit(board.history, combo);
      parlays.push({
        key: combo.map((leg) => leg.key).join("+"),
        legs: combo,
        probability,
        fairDecimal: 1 / probability,
        payoutDecimal: combo.reduce((product, leg) => product * leg.decimal, 1),
        joint,
      });
    }
    parlays.sort((a, b) => {
      const jointRate = (parlay: SgpParlay) =>
        parlay.joint.n ? parlay.joint.hits / parlay.joint.n : 0;
      return (
        b.probability - a.probability ||
        jointRate(b) - jointRate(a) ||
        b.payoutDecimal - a.payoutDecimal
      );
    });
    if (!parlays.length) continue;
    const first = gameLegs[0];
    const teams = teamsByGame.get(gameId) ?? [first.teamAbbr, first.opponentAbbr];
    games.push({
      gameId,
      label: teams.slice(0, 2).join(" vs "),
      tipoff: first.tipoff,
      legs: gameLegs.length,
      parlays: parlays.slice(0, PARLAYS_PER_GAME),
    });
  }
  return games.sort((a, b) => a.tipoff.localeCompare(b.tipoff));
}
