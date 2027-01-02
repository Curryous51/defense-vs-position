/** Structural copies of the DvP types, so the Convex builder can share this file. */
export type Position = "PG" | "SG" | "SF" | "PF" | "C";
export type StatKey = "pts" | "reb" | "ast" | "tpm" | "pra";

/** One prop on the slate, with the numbers the hit-rate dashboard shows. */
export interface HitRateRow {
  playerId: string;
  name: string;
  teamId: string;
  teamAbbr: string;
  opponentId: string;
  opponentAbbr: string;
  position: Position;
  stat: StatKey;
  /** Consensus line across the quoted books. */
  line: number;
  /** Best available over price at the consensus line. */
  overPrice: number;
  /** Best available under price at the consensus line. Missing on older boards. */
  underPrice?: number;
  gameId: string;
  tipoff: string;
  l5: { hits: number; n: number };
  l10: { hits: number; n: number };
  /** Every completed game this season against today's line. Missing on boards
   *  written before the season sample was added. */
  season?: { hits: number; n: number };
  h2h: { hits: number; n: number };
  /** Hit rates for the Under side of the main line. Missing on older boards. */
  under?: {
    l5: { hits: number; n: number };
    l10: { hits: number; n: number };
    season?: { hits: number; n: number };
    h2h: { hits: number; n: number };
  };
  /** Opponent's defense-vs-position rank (1 = fewest allowed, 30 = most). */
  rank: number;
  injuryStatus: string | null;
}

/**
 * One completed game, packed as a tuple: the board carries a couple of
 * thousand of them, and named keys would triple the payload.
 *
 * [date, opponentId, opponentAbbr, home, minutes, pts, reb, ast, tpm,
 *  fgm, fga, 3pa, ftm, fta, score]
 */
export type GameLine = [
  string,
  string,
  string,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  string,
];

/** Named view of a {@link GameLine}, for rendering. */
export interface GameLineFields {
  date: string;
  opponentId: string;
  opponentAbbr: string;
  home: boolean;
  minutes: number;
  pts: number;
  reb: number;
  ast: number;
  tpm: number;
  /** Points + rebounds + assists, derived from the three counting stats. */
  pra: number;
  fgm: number;
  fga: number;
  tpa: number;
  ftm: number;
  fta: number;
  score: string;
}

export function unpackGame(line: GameLine): GameLineFields {
  const [
    date,
    opponentId,
    opponentAbbr,
    home,
    minutes,
    pts,
    reb,
    ast,
    tpm,
    fgm,
    fga,
    tpa,
    ftm,
    fta,
    score,
  ] = line;
  return {
    date,
    opponentId,
    opponentAbbr,
    home: home === 1,
    minutes,
    pts,
    reb,
    ast,
    tpm,
    pra: pts + reb + ast,
    fgm,
    fga,
    tpa,
    ftm,
    fta,
    score,
  };
}

/**
 * Defense-vs-position numbers for every team, so a profile can rank any
 * opponent a player has already faced, not just tonight's.
 */
export interface HitRateContext {
  ranks: Record<string, Record<Position, Record<StatKey, number>>>;
  allowed: Record<string, Record<Position, Record<StatKey, number>>>;
}

export type PropSide = "over" | "under";

/**
 * One alternate line on the slate. The team, opponent, position and
 * injury details come from the matching main row (same player and stat), so an
 * alt row only carries what changes from rung to rung.
 */
export interface AltLineRow {
  playerId: string;
  stat: StatKey;
  line: number;
  side: PropSide;
  /** Best available American price on this side at this rung. */
  price: number;
  l5: { hits: number; n: number };
  l10: { hits: number; n: number };
  season?: { hits: number; n: number };
  h2h: { hits: number; n: number };
}

export interface HitRateBoard {
  /** Signed PropLine points by ESPN team id for meta.slateDate. */
  spreads?: Record<string, number>;
  meta: {
    generatedAt: string;
    season: string;
    slateDate: string | null;
    games: number;
    props: number;
    source: string;
    throughDate: string | null;
  };
  rows: HitRateRow[];
  /** Alternate rungs quoted by the books. Absent on older snapshots. */
  alt?: AltLineRow[];
  /** Completed games per player, newest first. Absent on older snapshots. */
  history?: Record<string, GameLine[]>;
  /** Whole-league DvP context. Absent on older snapshots. */
  context?: HitRateContext;
}

/**
 * How close another defense's rank has to be to tonight's, in rank places.
 * Three either way is the window the profile's chart filter uses too.
 */
export const SIMILAR_RANK_SPAN = 3;

/** Where each counted stat sits in a {@link GameLine} tuple. */
const STAT_INDEX: Record<Exclude<StatKey, "pra">, number> = {
  pts: 5,
  reb: 6,
  ast: 7,
  tpm: 8,
};

/** One game's value for a stat. PRA is points + rebounds + assists. */
export function gameStat(game: GameLine, stat: StatKey): number {
  if (stat === "pra") return Number(game[5]) + Number(game[6]) + Number(game[7]);
  return Number(game[STAT_INDEX[stat]]);
}

/**
 * The board's season as a stretch of time: July 1 of its opening year to July 1
 * of the next. The history a board carries reaches back two seasons for H2H, so
 * anything that means "this season" has to cut it off rather than trust the
 * feed to have trimmed it.
 */
function seasonWindow(season: string | undefined): { from: number; to: number } | null {
  const startYear = Number(season?.slice(0, 4));
  if (!Number.isInteger(startYear) || startYear < 2000) return null;
  return { from: Date.UTC(startYear, 6, 1), to: Date.UTC(startYear + 1, 6, 1) };
}

function inSeason(
  date: string,
  window: { from: number; to: number } | null,
): boolean {
  if (!window) return true;
  const time = Date.parse(date);
  return Number.isFinite(time) && time >= window.from && time < window.to;
}

/**
 * Tonight's matchup, faced before: the hit rate over this season's games only —
 * last season's games against the same kind of defense are not part of it —
 * against defenses whose rank against this position and stat is within three
 * places of the opponent's. Pushes are dropped, exactly like every other
 * window on the board.
 */
export function similarMatchups(
  row: HitRateRow,
  history: GameLine[] | undefined,
  context: HitRateContext | undefined,
  season?: string,
  side: PropSide = "over",
): { hits: number; n: number } {
  if (!history?.length || !context) return { hits: 0, n: 0 };
  const window = seasonWindow(season);
  let hits = 0;
  let n = 0;
  for (const game of history) {
    if (!inSeason(game[0], window)) continue;
    const rank = context.ranks[game[1]]?.[row.position]?.[row.stat];
    if (typeof rank !== "number") continue;
    if (Math.abs(rank - row.rank) > SIMILAR_RANK_SPAN) continue;
    const value = gameStat(game, row.stat);
    if (value === row.line) continue;
    n += 1;
    if (side === "under" ? value < row.line : value > row.line) hits += 1;
  }
  return { hits, n };
}

/**
 * Defense-vs-position rank turned into a matchup grade. Rank 30 allows the
 * most, so it is the softest matchup for the offense.
 */
export function matchupGrade(rank: number): string {
  if (rank >= 28) return "A+";
  if (rank >= 25) return "A";
  if (rank >= 22) return "A-";
  if (rank >= 19) return "B+";
  if (rank >= 16) return "B";
  if (rank >= 13) return "B-";
  if (rank >= 10) return "C+";
  if (rank >= 7) return "C";
  if (rank >= 4) return "D";
  return "F";
}

export function gradeTone(rank: number): "soft" | "mid" | "tough" {
  if (rank > 24) return "soft";
  if (rank > 6) return "mid";
  return "tough";
}

export function hitRate(sample: { hits: number; n: number }): number | null {
  if (!sample.n) return null;
  return sample.hits / sample.n;
}

export function hitRateLabel(sample: { hits: number; n: number }): string {
  if (!sample.n) return "—";
  return `${Math.round((sample.hits / sample.n) * 100)}%`;
}

/**
 * American odds are stored; the board shows and filters decimal odds. Returns
 * null when there is no usable price, so a filter can tell "no price" apart
 * from a genuine quote.
 */
export function priceDecimal(price: number): number | null {
  if (!Number.isFinite(price) || price === 0) return null;
  return price > 0 ? 1 + price / 100 : 1 + 100 / Math.abs(price);
}

export function priceLabel(price: number): string {
  const decimal = priceDecimal(price);
  return decimal === null ? "—" : decimal.toFixed(2);
}

/**
 * How strong a prop looks, 0-100, so the board can rank 408 rows at a glance.
 *
 * Each hit rate is shrunk toward 50% first — four games at 100% is not the same
 * evidence as ten — then the windows are blended with the last 10 games
 * weighted highest. The opponent's rank shifts the result by up to six points
 * either way, so a soft defense breaks a tie in the offense's favour.
 */
export function edgeScore(row: HitRateRow): number {
  const windows: Array<[{ hits: number; n: number } | undefined, number]> = [
    [row.l10, 0.45],
    [row.season, 0.3],
    [row.h2h, 0.25],
  ];
  let weighted = 0;
  let total = 0;
  for (const [sample, weight] of windows) {
    if (!sample?.n) continue;
    // Beta(2,2) prior: 4-for-4 reads as 67%, 20-for-20 as 92%.
    weighted += weight * ((sample.hits + 2) / (sample.n + 4));
    total += weight;
  }
  const sampleScore = total ? (weighted / total) * 100 : 50;
  // Rank 30 (softest) is +6, rank 1 (stingiest) is -6.
  const matchup = ((row.rank - 15.5) / 14.5) * 6;
  return Math.max(0, Math.min(100, Math.round(sampleScore + matchup)));
}

/** Average stat value across some games, or null when there are none. */
function averageOfGames(games: GameLine[], stat: StatKey): number | null {
  if (!games.length) return null;
  let total = 0;
  for (const game of games) total += gameStat(game, stat);
  return total / games.length;
}

/**
 * Average stat value over the last five games of this season — the same games
 * the L5 hit rate counts.
 */
export function l5Average(
  row: HitRateRow,
  history: GameLine[] | undefined,
  season?: string,
): number | null {
  if (!history?.length) return null;
  const window = seasonWindow(season);
  const games = history
    .filter((game) => inSeason(game[0], window))
    .sort((a, b) => Date.parse(b[0]) - Date.parse(a[0]))
    .slice(0, 5);
  return averageOfGames(games, row.stat);
}

/** Average stat value in the games against tonight's opponent — the H2H games. */
export function h2hAverage(
  row: HitRateRow,
  history: GameLine[] | undefined,
): number | null {
  if (!history?.length) return null;
  const games = history
    .filter((game) => game[1] === row.opponentId)
    .sort((a, b) => Date.parse(b[0]) - Date.parse(a[0]));
  return averageOfGames(games, row.stat);
}

/** Percent colouring: green above 60, red below 40, neutral in between. */
export function hitRateTone(sample: { hits: number; n: number }): string {
  const rate = hitRate(sample);
  if (rate === null) return "text-muted-foreground";
  if (rate >= 0.6) return "text-match-favorable-strong";
  if (rate <= 0.4) return "text-match-tough-strong";
  return "text-foreground";
}

/** Edge colouring: 65 and up reads as a strong play, 40 and below as weak. */
export function edgeTone(score: number): string {
  if (score >= 65) return "text-match-favorable-strong";
  if (score <= 40) return "text-match-tough-strong";
  return "text-foreground";
}
