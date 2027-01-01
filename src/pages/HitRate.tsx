import { TeamBadge } from "@/components/TeamBadge";
import { positionRate } from "@/lib/similar-position";
import { AppShell } from "@/components/AppShell";
import { api } from "@/convex/_generated/api";
import { useHitRateBoard } from "@/hooks/use-hit-rate-board";
import { useLiveAction } from "@/hooks/use-live-query";
import {
  playTypeMatchup,
  usePlayTypes,
  type PlayTypeMatchup,
} from "@/hooks/use-play-types";
import { CATEGORY_LABELS, STATS, gameTime, type StatKey } from "@/lib/dvp";
import {
  gameStat,
  type GameLine,
  gradeTone,
  h2hAverage,
  hitRateLabel,
  hitRateTone,
  l5Average,
  matchupGrade,
  priceDecimal,
  priceLabel,
  similarMatchups,
  type HitRateRow,
  type PropSide,
} from "@/lib/hit-rate";
import { LIVE_MODE } from "@/lib/live-mode";
import {
  TOKEN_URL,
  WORKFLOW_URL,
  clearToken,
  saveToken,
  storedToken,
  triggerRefresh,
  waitForBoard,
} from "@/lib/static-refresh";
import { cn } from "@/lib/utils";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";

type SortKey =
  | "player"
  | "line"
  | "l5"
  | "sm"
  | "spos"
  | "pta"
  | "h2h"
  | "matchup"
  | "dvp";

const COLUMNS: Array<{ key: SortKey; label: string; hint?: string }> = [
  { key: "player", label: "Player" },
  { key: "line", label: "Line" },
  { key: "l5", label: "L5" },
  {
    key: "sm",
    label: "S.M.",
    hint: "Sort by similar matchups",
  },
  {
    key: "pta",
    label: "P.T.A",
    hint: "Play type analysis · good matchups / play types over 17% of scoring",
  },
  { key: "h2h", label: "H2H" },
  {
    key: "spos",
    label: "S.Pos",
    hint: "Same position vs opponent · last 5 games · 18+ min · overs / graded lines",
  },
  { key: "matchup", label: "Matchup" },
  { key: "dvp", label: "DvP" },
];

/** First click on a column shows the most useful end of it. */
const DEFAULT_DIRECTION: Record<SortKey, "asc" | "desc"> = {
  player: "asc",
  line: "desc",
  l5: "desc",
  sm: "desc",
  pta: "desc",
  spos: "desc",
  h2h: "desc",
  matchup: "desc",
  dvp: "desc",
};

const GRADES = ["A+", "A", "A-", "B+", "B", "B-", "C+", "C", "D", "F"] as const;

/** Alt lines mode shows rungs priced below this decimal price. */
const ALT_LINES_MAX_DECIMAL = 1.6;

/**
 * Filter state outlives the page: opening a player's profile and coming back
 * should land on the same board. Kept in sessionStorage so a fresh tab starts
 * clean and the two builds behave the same.
 */
const FILTER_KEY = "dvp.hitRate.filters";

interface SavedFilters {
  stat: StatKey | "all";
  gameId: string;
  query: string;
  sort: SortKey;
  direction: "asc" | "desc";
  l5Min: string;
  l5Max: string;
  h2hMin: string;
  h2hMax: string;
  minOdds: string;
  altLines: boolean;
  wonTen: boolean;
  grades: string[];
}

function loadFilters(): Partial<SavedFilters> | null {
  try {
    const parsed = JSON.parse(
      window.sessionStorage.getItem(FILTER_KEY) ?? "null",
    ) as unknown;
    return parsed && typeof parsed === "object"
      ? (parsed as Partial<SavedFilters>)
      : null;
  } catch {
    return null;
  }
}

function saveFilters(filters: SavedFilters): void {
  try {
    window.sessionStorage.setItem(FILTER_KEY, JSON.stringify(filters));
  } catch {
    // Private browsing: the board just forgets between visits.
  }
}

/** The slate is labelled by the IST date its games tip off on. */
function slateLabel(tipoff: string | null): string {
  if (!tipoff) return "No slate";
  return new Intl.DateTimeFormat("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    timeZone: "Asia/Kolkata",
  }).format(new Date(tipoff));
}

function updatedLabel(iso: string): string {
  const time = new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: "Asia/Kolkata",
  }).format(new Date(iso));
  return `${time} IST`;
}

/** Date the stats run through, in IST. */
function throughLabel(iso: string | null): string {
  if (!iso) return "—";
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "Asia/Kolkata",
  }).format(new Date(iso));
}

/** One table row: a main prop or an alt rung joined to its main prop. */
interface BoardEntry {
  key: string;
  row: HitRateRow;
  line: number;
  /** Null on a main-line row; "over" or "under" on an alt rung. */
  side: PropSide | null;
  price: number;
  l5: { hits: number; n: number };
  h2h: { hits: number; n: number };
  similar: { hits: number; n: number };
  spos: { hits: number; n: number };
  pta: PlayTypeMatchup | null;
}

function sampleRate(sample: { hits: number; n: number }): number {
  return sample.n ? sample.hits / sample.n : -1;
}

function sortValue(entry: BoardEntry, key: SortKey): number | string {
  switch (key) {
    case "player":
      return entry.row.name;
    case "line":
      return entry.line;
    case "matchup":
    case "dvp":
      return entry.row.rank;
    case "sm":
      return sampleRate(entry.similar);
    case "spos":
      return sampleRate(entry.spos);
    case "pta":
      return entry.pta ? entry.pta.good / entry.pta.total : -1;
    case "l5":
      return sampleRate(entry.l5);
    case "h2h":
      return sampleRate(entry.h2h);
  }
}

/** Percentage 0-100, or null when a player has no games in the sample. */
function pct(sample: { hits: number; n: number }): number | null {
  return sample.n ? (sample.hits / sample.n) * 100 : null;
}

function parseBound(value: string, fallback: number): number {
  const trimmed = value.trim();
  if (trimmed === "") return fallback;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Range filter with the defaults the board asks for: empty minimum means 0%,
 * empty maximum means 100%. Rows without a sample only pass the full range.
 */
function inRange(value: number | null, min: string, max: string): boolean {
  const low = parseBound(min, 0);
  const high = parseBound(max, 100);
  if (value === null) return low <= 0 && high >= 100;
  return value >= low && value <= high;
}

function Sample({
  value,
  average,
  line,
}: {
  value: { hits: number; n: number };
  /** When set, the second line shows this stat average instead of hits/n. */
  average?: number | null;
  line?: number;
}) {
  const showAverage = average !== undefined;
  return (
    <div className="flex flex-col">
      <span className={cn("text-[12px] tabular-nums", hitRateTone(value))}>
        {hitRateLabel(value)}
      </span>
      {showAverage ? (
        <span
          className={cn(
            "text-[9px] tabular-nums",
            average === null || line === undefined
              ? "text-muted-foreground"
              : average > line
                ? "text-match-favorable-strong"
                : "text-match-tough-strong",
          )}
        >
          {average === null ? "—" : average.toFixed(1)}
        </span>
      ) : (
        <span className="text-[9px] tabular-nums text-muted-foreground">
          {value.n ? `${value.hits}/${value.n}` : "—"}
        </span>
      )}
    </div>
  );
}

/**
 * Refresh for the backend-free build: starts the GitHub data workflow, then
 * polls until the committed snapshot changes. Dispatching needs a token, which
 * the user pastes once and which stays in this browser.
 */
function StaticRefresh({
  generatedAt,
  onReload,
}: {
  generatedAt: string;
  onReload: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [askToken, setAskToken] = useState(false);
  const [draft, setDraft] = useState("");

  const run = async (token: string) => {
    setBusy(true);
    setError(null);
    setNote(null);
    setStatus("Starting the data refresh…");
    try {
      const since = Date.now();
      await triggerRefresh(token);
      const board = await waitForBoard(generatedAt, token, {
        since,
        onCheck: (seconds) =>
          setStatus(`Refreshing · ${Math.floor(seconds / 60)}m ${seconds % 60}s`),
      });
      await onReload();
      setNote(`Lines updated · ${board.meta.props} props`);
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      setError(message);
      if (/token|401|403|refused/i.test(message)) setAskToken(true);
    } finally {
      setBusy(false);
      setStatus(null);
    }
  };

  return (
    <div className="relative flex items-center gap-3">
      <button
        type="button"
        onClick={() => {
          const token = storedToken();
          if (!token) {
            setAskToken(true);
            return;
          }
          void run(token);
        }}
        disabled={busy}
        className="h-8 rounded-[3px] border border-border px-2.5 text-[10px] uppercase tracking-[0.12em] text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
      >
        {busy ? "Refreshing…" : "Refresh lines"}
      </button>
      {status ? (
        <span className="text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
          {status}
        </span>
      ) : null}
      {note ? (
        <span className="text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
          {note}
        </span>
      ) : null}
      {error ? (
        <span className="max-w-80 text-[10px] leading-4 text-match-tough-strong">
          {error}
        </span>
      ) : null}

      {askToken ? (
        <div className="absolute right-0 top-9 z-30 w-80 border border-border bg-background p-3 shadow-sm">
          <p className="text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
            GitHub token
          </p>
          <p className="mt-1.5 text-[11px] leading-4 text-muted-foreground">
            Refreshing a static site means starting the data workflow on GitHub.
            Create a fine-grained token for this repository with{" "}
            <span className="text-foreground">Actions: read and write</span> and{" "}
            <span className="text-foreground">Contents: read</span>, then paste it
            here. It is stored only in this browser.
          </p>
          <a
            href={TOKEN_URL}
            target="_blank"
            rel="noreferrer"
            className="mt-1.5 inline-block text-[11px] underline underline-offset-4 hover:text-foreground"
          >
            Create a token
          </a>
          <span className="mx-1.5 text-[11px] text-muted-foreground">·</span>
          <a
            href={WORKFLOW_URL}
            target="_blank"
            rel="noreferrer"
            className="mt-1.5 inline-block text-[11px] underline underline-offset-4 hover:text-foreground"
          >
            or run it on GitHub
          </a>
          <input
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            type="password"
            placeholder="github_pat_…"
            autoComplete="off"
            className="mt-2 h-8 w-full rounded-[3px] border border-border bg-transparent px-2 text-[11px] outline-none placeholder:text-muted-foreground/60 focus:border-foreground/40"
          />
          <div className="mt-2 flex items-center gap-3">
            <button
              type="button"
              disabled={!draft.trim() || busy}
              onClick={() => {
                const token = draft.trim();
                saveToken(token);
                setDraft("");
                setAskToken(false);
                void run(token);
              }}
              className="h-7 rounded-[3px] border border-foreground bg-foreground px-2.5 text-[10px] uppercase tracking-[0.12em] text-background disabled:opacity-40"
            >
              Save & refresh
            </button>
            <button
              type="button"
              onClick={() => {
                clearToken();
                setDraft("");
                setAskToken(false);
                setError(null);
              }}
              className="text-[10px] uppercase tracking-[0.12em] text-muted-foreground hover:text-foreground"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function RangeFilter({
  label,
  min,
  max,
  onMin,
  onMax,
}: {
  label: string;
  min: string;
  max: string;
  onMin: (value: string) => void;
  onMax: (value: string) => void;
}) {
  return (
    <div className="flex items-center gap-1.5">
      <span className="text-[9px] uppercase tracking-[0.14em] text-muted-foreground">
        {label}
      </span>
      <input
        value={min}
        onChange={(event) => onMin(event.target.value)}
        inputMode="numeric"
        placeholder="0"
        aria-label={`${label} minimum hit rate`}
        className="h-7 w-10 rounded-[3px] border border-border bg-transparent px-1 text-center text-[10px] tabular-nums outline-none placeholder:text-muted-foreground/60 focus:border-foreground/40"
      />
      <span className="text-[10px] text-muted-foreground">–</span>
      <input
        value={max}
        onChange={(event) => onMax(event.target.value)}
        inputMode="numeric"
        placeholder="100"
        aria-label={`${label} maximum hit rate`}
        className="h-7 w-10 rounded-[3px] border border-border bg-transparent px-1 text-center text-[10px] tabular-nums outline-none placeholder:text-muted-foreground/60 focus:border-foreground/40"
      />
      <span className="text-[10px] text-muted-foreground">%</span>
    </div>
  );
}

function wonByTen(game: GameLine) {
  // ESPN lists the higher score first for both sides.
  const score = /^W\s+(\d+)\s*-\s*(\d+)\b/.exec(game[14] ?? "");
  return !!score && Number(score[1]) - Number(score[2]) >= 10;
}

function winningSamples(games: GameLine[], row: HitRateRow, year: number, line: number, side: PropSide) {
  const count = (sample: GameLine[]) => {
    let hits = 0;
    let n = 0;
    for (const game of sample) {
      const value = gameStat(game, row.stat);
      if (value === line) continue;
      n++;
      if (side === "under" ? value < line : value > line) hits++;
    }
    return { hits, n };
  };
  const season = games.filter(([date]) => {
    const time = Date.parse(date);
    return time >= Date.UTC(year, 6, 1) && time < Date.UTC(year + 1, 6, 1);
  });
  return {
    l5: count(season.slice(0, 5)),
    h2h: count(games.filter((game) => game[1] === row.opponentId)),
  };
}

export default function HitRate() {
  const { data: source, live, reload } = useHitRateBoard();
  // Read once, before the first paint, so the board comes back filtered.
  const [saved] = useState(loadFilters);
  const [stat, setStat] = useState<StatKey | "all">(() => {
    const value = saved?.stat;
    return value === "all" || (value && STATS.includes(value)) ? value : "all";
  });
  const [gameId, setGameId] = useState<string>(saved?.gameId ?? "all");
  const [query, setQuery] = useState(saved?.query ?? "");
  const [sort, setSort] = useState<SortKey>(() => {
    const found = COLUMNS.find((column) => column.key === saved?.sort);
    return found ? found.key : "sm";
  });
  const [direction, setDirection] = useState<"asc" | "desc">(
    saved?.direction === "asc" ? "asc" : "desc",
  );
  const sync = useLiveAction(api.hitRateActions.sync);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshNote, setRefreshNote] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [l5Min, setL5Min] = useState(saved?.l5Min ?? "");
  const [l5Max, setL5Max] = useState(saved?.l5Max ?? "");
  const [h2hMin, setH2hMin] = useState(saved?.h2hMin ?? "");
  const [h2hMax, setH2hMax] = useState(saved?.h2hMax ?? "");
  const [grades, setGrades] = useState<string[]>(
    Array.isArray(saved?.grades) ? saved.grades : [],
  );
  const [minOdds, setMinOdds] = useState(saved?.minOdds ?? "");
  const [wonTen, setWonTen] = useState(saved?.wonTen === true);
  const board = useMemo(() => {
    if (!wonTen) return source;
    const history: Record<string, GameLine[]> = {};
    for (const [id, games] of Object.entries(source.history ?? {})) {
      history[id] = games.filter(wonByTen).sort((a, b) => Date.parse(b[0]) - Date.parse(a[0]));
    }
    return { ...source, history };
  }, [source, wonTen]);
  const [altLines, setAltLines] = useState(saved?.altLines === true);
  // American odds are stored but the board displays decimal odds, so the
  // filter converts before comparing. An empty box means no bound at all.
  const minOddsNumeric = useMemo(() => {
    const trimmed = minOdds.trim();
    if (trimmed === "") return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }, [minOdds]);

  useEffect(() => {
    saveFilters({
      stat,
      gameId,
      query,
      sort,
      direction,
      l5Min,
      l5Max,
      h2hMin,
      h2hMax,
      minOdds,
      altLines,
      wonTen,
      grades,
    });
  }, [
    stat,
    gameId,
    query,
    sort,
    direction,
    l5Min,
    l5Max,
    h2hMin,
    h2hMax,
    minOdds,
    altLines,
    wonTen,
    grades,
  ]);

  const games = useMemo(() => {
    const byId = new Map<string, { id: string; label: string; tipoff: string }>();
    for (const row of board.rows) {
      if (byId.has(row.gameId)) continue;
      byId.set(row.gameId, {
        id: row.gameId,
        label: `${row.teamAbbr} vs ${row.opponentAbbr}`,
        tipoff: row.tipoff,
      });
    }
    return [...byId.values()].sort((a, b) => a.tipoff.localeCompare(b.tipoff));
  }, [board.rows]);

  // Similar matchups are computed per player/stat from the board's game log, so
  // a new slate needs no extra data pull: it reads the same history the profile
  // chart draws, trimmed to this season.
  const similarSamples = useMemo(() => {
    const map = new Map<string, { hits: number; n: number }>();
    for (const row of board.rows) {
      map.set(
        `${row.playerId}|${row.stat}`,
        similarMatchups(
          row,
          board.history?.[row.playerId],
          board.context,
          board.meta.season,
        ),
      );
    }
    return map;
  }, [board.rows, board.history, board.context, board.meta.season]);

  const similarOf = (row: HitRateRow) =>
    similarSamples.get(`${row.playerId}|${row.stat}`) ?? { hits: 0, n: 0 };

  // P.T.A reads the Synergy splits the player profiles use: the actions over
  // 17% of a player's scoring, graded by tonight's opponent rank against them.
  const { data: playTypes } = usePlayTypes();
  const playTypeSamples = useMemo(() => {
    const map = new Map<string, PlayTypeMatchup | null>();
    for (const row of board.rows) {
      const key = `${row.playerId}|${row.opponentAbbr}`;
      if (!map.has(key)) {
        map.set(key, playTypeMatchup(playTypes, row.playerId, row.opponentAbbr));
      }
    }
    return map;
  }, [board.rows, playTypes]);

  const ptaOf = (row: HitRateRow) =>
    playTypeSamples.get(`${row.playerId}|${row.opponentAbbr}`) ?? null;

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const entries: BoardEntry[] = [];
    if (altLines) {
      const mainByProp = new Map<string, HitRateRow>();
      for (const row of board.rows) {
        mainByProp.set(`${row.playerId}|${row.stat}`, row);
      }
      for (const alt of board.alt ?? []) {
        const main = mainByProp.get(`${alt.playerId}|${alt.stat}`);
        if (!main) continue;
        const price = priceDecimal(alt.price);
        if (price === null || price >= ALT_LINES_MAX_DECIMAL) continue;
        entries.push({
          key: `alt|${alt.playerId}|${alt.stat}|${alt.line}|${alt.side}`,
          row: main,
          line: alt.line,
          side: alt.side,
          price: alt.price,
          l5: alt.l5,
          h2h: alt.h2h,
          similar: similarMatchups(
            { ...main, line: alt.line },
            board.history?.[main.playerId],
            board.context,
            board.meta.season,
            alt.side,
          ),
          pta: ptaOf(main),
          spos: positionRate(main),
        });
      }
    } else {
      for (const row of board.rows) {
        entries.push({
          key: `${row.playerId}|${row.stat}`,
          row,
          line: row.line,
          side: null,
          price: row.overPrice,
          l5: row.l5,
          h2h: row.h2h,
          similar: similarOf(row),
          pta: ptaOf(row),
          spos: positionRate(row),
        });
      }
    }
    if (wonTen) {
      const year = Number(board.meta.season.slice(0, 4));
      for (const entry of entries) {
        const games = board.history?.[entry.row.playerId] ?? [];
        Object.assign(entry, winningSamples(games, entry.row, year, entry.line, entry.side ?? "over"));
      }
    }
    const filtered = entries.filter((entry) => {
      const { row } = entry;
      if (wonTen && !entry.l5.n && !entry.h2h.n && !entry.similar.n) return false;
      if (gameId !== "all" && row.gameId !== gameId) return false;
      if (stat !== "all" && row.stat !== stat) return false;
      if (row.injuryStatus === "Out") return false;
      if (!inRange(pct(entry.l5), l5Min, l5Max)) return false;
      if (!inRange(pct(entry.h2h), h2hMin, h2hMax)) return false;
      if (grades.length && !grades.includes(matchupGrade(row.rank))) return false;
      if (minOddsNumeric !== null) {
        const price = priceDecimal(entry.price);
        if (price === null || price < minOddsNumeric) return false;
      }
      if (!needle) return true;
      return [row.name, row.teamAbbr, row.opponentAbbr, row.position].some(
        (value) => value.toLowerCase().includes(needle),
      );
    });
    const factor = direction === "asc" ? 1 : -1;
    return [...filtered].sort((a, b) => {
      const left = sortValue(a, sort);
      const right = sortValue(b, sort);
      if (typeof left === "string" || typeof right === "string") {
        return factor * String(left).localeCompare(String(right));
      }
      return factor * (left - right) || a.row.name.localeCompare(b.row.name);
    });
  }, [
    altLines,
    wonTen,
    board.alt,
    board.context,
    board.history,
    board.meta.season,
    board.rows,
    direction,
    gameId,
    grades,
    h2hMax,
    h2hMin,
    l5Max,
    l5Min,
    minOddsNumeric,
    ptaOf,
    query,
    similarOf,
    sort,
    stat,
  ]);

  const players = new Set(rows.map((entry) => entry.row.playerId)).size;
  const filtered =
    stat !== "all" ||
    gameId !== "all" ||
    query.trim() !== "" ||
    l5Min.trim() !== "" ||
    l5Max.trim() !== "" ||
    h2hMin.trim() !== "" ||
    h2hMax.trim() !== "" ||
    minOdds.trim() !== "" ||
    wonTen ||
    altLines ||
    grades.length > 0;

  const reset = () => {
    setStat("all");
    setGameId("all");
    setQuery("");
    setL5Min("");
    setL5Max("");
    setH2hMin("");
    setH2hMax("");
    setMinOdds("");
    setWonTen(false);
    setAltLines(false);
    setGrades([]);
    setSort("sm");
    setDirection("desc");
  };

  const changeSort = (key: SortKey) => {
    if (key === sort) {
      setDirection((current) => (current === "asc" ? "desc" : "asc"));
      return;
    }
    setSort(key);
    setDirection(DEFAULT_DIRECTION[key]);
  };

  const toggleGrade = (grade: string) => {
    setGrades((current) =>
      current.includes(grade)
        ? current.filter((value) => value !== grade)
        : [...current, grade],
    );
  };

  return (
    <AppShell season={board.meta.season}>
      <main className="mx-auto w-full max-w-[86rem] px-5 py-10 sm:px-8 sm:py-12">
        <div className="flex flex-col gap-6">
          <div>
            <div className="flex items-center gap-3">
              <span className="h-px w-8 bg-foreground/30" />
              <p className="text-[10px] uppercase tracking-[0.2em] text-muted-foreground">
                Slate · {slateLabel(board.rows[0]?.tipoff ?? board.meta.slateDate)}
              </p>
            </div>
            <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
              <h1 className="mt-4 text-3xl font-medium tracking-[-0.02em] sm:text-4xl">
                Hit rate dashboard
              </h1>
              <div className="flex items-center gap-3">
                <span className="text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                  Lines · {updatedLabel(board.meta.generatedAt)}
                </span>
                {LIVE_MODE ? (
                  <button
                    type="button"
                    onClick={async () => {
                      setRefreshing(true);
                      setRefreshError(null);
                      setRefreshNote(null);
                      try {
                        const result = await sync({});
                        setRefreshNote(
                          result.changed
                            ? "Lines updated"
                            : "Checked · no line changes",
                        );
                      } catch (error) {
                        setRefreshError(
                          error instanceof Error ? error.message : String(error),
                        );
                      } finally {
                        setRefreshing(false);
                      }
                    }}
                    disabled={refreshing}
                    className="h-8 rounded-[3px] border border-border px-2.5 text-[10px] uppercase tracking-[0.12em] text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
                  >
                    {refreshing ? "Refreshing…" : "Refresh lines"}
                  </button>
                ) : (
                  <StaticRefresh
                    generatedAt={board.meta.generatedAt}
                    onReload={reload}
                  />
                )}
                {refreshNote ? (
                  <span className="text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                    {refreshNote}
                  </span>
                ) : null}
              </div>
            </div>
            {refreshError ? (
              <p className="mt-3 max-w-2xl border-l-2 border-match-tough-strong pl-2.5 text-[11px] leading-5 text-match-tough-strong">
                Refresh failed: {refreshError}
              </p>
            ) : null}
          </div>

          <div className="flex flex-col gap-3 border-y border-border py-4">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setStat("all")}
                className={cn(
                  "rounded-[3px] border px-2.5 py-1 text-[10px] uppercase tracking-[0.12em] transition-colors",
                  stat === "all"
                    ? "border-foreground bg-foreground text-background"
                    : "border-border text-muted-foreground hover:text-foreground",
                )}
              >
                All
              </button>
              {STATS.map((key) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setStat(key)}
                  className={cn(
                    "rounded-[3px] border px-2.5 py-1 text-[10px] uppercase tracking-[0.12em] transition-colors",
                    stat === key
                      ? "border-foreground bg-foreground text-background"
                      : "border-border text-muted-foreground hover:text-foreground",
                  )}
                >
                  {CATEGORY_LABELS[key]}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <select
                value={gameId}
                onChange={(event) => setGameId(event.target.value)}
                aria-label="Match"
                className="h-7 max-w-[11rem] rounded-[3px] border border-border bg-background px-1.5 text-[10px] uppercase tracking-[0.12em] text-foreground outline-none focus:border-foreground/40"
              >
                <option value="all">All matches</option>
                {games.map((game) => (
                  <option key={game.id} value={game.id}>
                    {game.label}
                  </option>
                ))}
              </select>

              <RangeFilter
                label="L5 hit"
                min={l5Min}
                max={l5Max}
                onMin={setL5Min}
                onMax={setL5Max}
              />
              <RangeFilter
                label="H2H hit"
                min={h2hMin}
                max={h2hMax}
                onMin={setH2hMin}
                onMax={setH2hMax}
              />

              <details className="relative">
                <summary className="flex h-8 cursor-pointer list-none items-center gap-1.5 rounded-[3px] border border-border px-2.5 text-[10px] uppercase tracking-[0.12em] text-muted-foreground transition-colors [&::-webkit-details-marker]:hidden hover:text-foreground">
                  Matchup
                  <span className="text-foreground">
                    {grades.length ? grades.join(", ") : "All"}
                  </span>
                </summary>
                <div className="absolute left-0 z-20 mt-1 w-44 border border-border bg-background p-2 shadow-sm">
                  <div className="grid grid-cols-2 gap-0.5">
                    {GRADES.map((grade) => (
                      <label
                        key={grade}
                        className="flex cursor-pointer items-center gap-1.5 rounded-[2px] px-1 py-1 text-[11px] hover:bg-accent/60"
                      >
                        <input
                          type="checkbox"
                          checked={grades.includes(grade)}
                          onChange={() => toggleGrade(grade)}
                          className="size-3 accent-foreground"
                        />
                        {grade}
                      </label>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={() => setGrades([])}
                    className="mt-1.5 w-full border-t border-border pt-1.5 text-left text-[9px] uppercase tracking-[0.14em] text-muted-foreground hover:text-foreground"
                  >
                    Clear matchups
                  </button>
                </div>
              </details>

              {/* Rows store American odds but display them as decimal, so this filter
                  compares the decimal price; rows with no quoted price drop out when a
                  minimum is set. */}
              <label
                className="flex items-center gap-1"
                title="Minimum decimal odds on the quoted line (e.g. 1.90)"
              >
                <span className="text-[9px] uppercase tracking-[0.14em] text-muted-foreground">
                  Min odds
                </span>
                <input
                  value={minOdds}
                  onChange={(event) => setMinOdds(event.target.value)}
                  inputMode="decimal"
                  placeholder="1.90"
                  aria-label="Minimum decimal odds"
                  className="h-7 w-10 rounded-[3px] border border-border bg-transparent px-1 text-center text-[10px] tabular-nums outline-none placeholder:text-muted-foreground/60 focus:border-foreground/40"
                />
              </label>

              <button
                type="button"
                onClick={() => setAltLines((value) => !value)}
                title="Show alt lines priced below 1.60 decimal odds"
                className={cn(
                  "h-8 rounded-[3px] border px-2.5 text-[10px] uppercase tracking-[0.12em] transition-colors",
                  altLines
                    ? "border-foreground bg-foreground text-background"
                    : "border-border text-muted-foreground hover:text-foreground",
                )}
              >
                Alt lines
              </button>
              <button
                type="button"
                onClick={() => setWonTen((value) => !value)}
                aria-pressed={wonTen}
                title="L5, H2H and similar matchups use only games the player’s team won by 10 or more points"
                className={cn(
                  "h-8 rounded-[3px] border px-2.5 text-[10px] uppercase tracking-[0.12em] transition-colors",
                  wonTen
                    ? "border-foreground bg-foreground text-background"
                    : "border-border text-muted-foreground hover:text-foreground",
                )}
              >
                Won by 10+ pts
              </button>

              <div className="relative">
                <input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Search players or teams"
                  className="h-7 w-36 rounded-[3px] border border-border bg-transparent pl-2 pr-6 text-[10px] outline-none placeholder:text-muted-foreground focus:border-foreground/40"
                />
                {query ? (
                  <button
                    type="button"
                    onClick={() => setQuery("")}
                    aria-label="Clear search"
                    title="Clear search"
                    className="absolute right-1 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded-[2px] text-[12px] leading-none text-muted-foreground hover:text-foreground"
                  >
                    ×
                  </button>
                ) : null}
              </div>
              {filtered ? (
                <button
                  type="button"
                  onClick={reset}
                  className="h-8 rounded-[3px] border border-transparent px-1 text-[10px] uppercase tracking-[0.12em] text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                >
                  Reset
                </button>
              ) : null}
              <span className="ml-auto text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                {rows.length} props · {players} players
              </span>
            </div>
          </div>

          <div className="-mx-5 overflow-x-auto px-5 sm:mx-0 sm:px-0">
            <div className="min-w-[900px]">
              <div className="grid grid-cols-[minmax(0,1fr)_7.5rem_3.5rem_3.5rem_3.5rem_3.5rem_3.5rem_4.5rem_3.5rem] items-center gap-3 border-b border-border pb-2 text-[9px] uppercase tracking-[0.14em] text-muted-foreground">
                {COLUMNS.map((column) => (
                  <button
                    key={column.key}
                    type="button"
                    onClick={() => changeSort(column.key)}
                    title={column.hint ?? `Sort by ${column.label}`}
                    className={cn(
                      "flex items-center gap-1 text-left uppercase tracking-[0.14em] transition-colors hover:text-foreground",
                      sort === column.key && "text-foreground",
                    )}
                  >
                    <span className={column.key === "spos" ? "normal-case" : undefined}>{column.label}</span>
                    <span className="text-[8px] leading-none">
                      {sort === column.key
                        ? direction === "asc"
                          ? "▲"
                          : "▼"
                        : ""}
                    </span>
                  </button>
                ))}
              </div>

              <div className="divide-y divide-border/70">
                {rows.map((entry) => {
                  const { row } = entry;
                  const history = board.history?.[row.playerId];
                  const l5Avg = l5Average(row, history, board.meta.season);
                  const h2hAvg = h2hAverage(row, history);
                  return (
                    <Link
                      key={entry.key}
                      to={`/hit-rate/player/${row.playerId}?stat=${row.stat}`}
                      state={{ from: "/hit-rate" }}
                      title={`Open ${row.name}'s ${CATEGORY_LABELS[row.stat]} profile`}
                      className="group grid grid-cols-[minmax(0,1fr)_7.5rem_3.5rem_3.5rem_3.5rem_3.5rem_3.5rem_4.5rem_3.5rem] items-center gap-3 py-2.5 transition-colors hover:bg-accent/40 focus-visible:bg-accent/40 focus-visible:outline-none"
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <TeamBadge team={{ abbr: row.teamAbbr }} className="size-7 border-0" />
                        <div className="min-w-0">
                          <p className="flex items-center gap-1.5 truncate text-[12px] font-medium leading-tight group-hover:underline group-hover:underline-offset-2">
                            {row.name}
                            {row.injuryStatus ? (
                              <span
                                className={cn(
                                  "rounded-[2px] px-1 py-px text-[8px] uppercase tracking-[0.08em]",
                                  row.injuryStatus === "Out"
                                    ? "bg-match-tough-strong text-white"
                                    : "bg-match-tough/30 text-foreground",
                                )}
                              >
                                {row.injuryStatus === "Day-To-Day"
                                  ? "DTD"
                                  : row.injuryStatus}
                              </span>
                            ) : null}
                          </p>
                          <p className="mt-0.5 truncate text-[9px] uppercase tracking-[0.1em] text-muted-foreground">
                            {row.teamAbbr} vs {row.opponentAbbr} ·{" "}
                            {row.position} · {CATEGORY_LABELS[row.stat]} ·{" "}
                            {gameTime(row.tipoff)}
                          </p>
                        </div>
                      </div>

                      <div className="flex flex-col">
                        <span className="text-[12px] font-medium tabular-nums">
                          {entry.side
                            ? `${entry.side === "over" ? "Over" : "Under"} ${entry.line}`
                            : row.line}
                        </span>
                        <span className="text-[9px] uppercase tracking-[0.1em] text-muted-foreground">
                          {CATEGORY_LABELS[row.stat].slice(0, 3)} ·{" "}
                          {priceLabel(entry.price)}
                        </span>
                      </div>

                      <Sample
                        value={entry.l5}
                        average={l5Avg}
                        line={entry.line}
                      />
                      <Sample value={entry.similar} />
                      {(() => {
                        const pta = entry.pta;
                        if (!pta) {
                          return (
                            <span
                              title="No Synergy play-type rows for this player yet"
                              className="text-[12px] tabular-nums text-muted-foreground"
                            >
                              —
                            </span>
                          );
                        }
                        const mostlyGood = pta.good * 2 > pta.total;
                        const mostlyTough = pta.good * 2 < pta.total;
                        return (
                          <div className="flex flex-col" title={pta.detail}>
                            <span
                              className={cn(
                                "text-[12px] tabular-nums",
                                mostlyGood
                                  ? "text-match-favorable-strong"
                                  : mostlyTough
                                    ? "text-match-tough-strong"
                                    : "text-foreground",
                              )}
                            >
                              {pta.good}/{pta.total}
                            </span>
                            <span className="text-[9px] uppercase tracking-[0.1em] text-muted-foreground">
                              good
                            </span>
                          </div>
                        );
                      })()}
                      <Sample
                        value={entry.h2h}
                        average={h2hAvg}
                        line={entry.line}
                      />
                      <div
                        className="flex flex-col tabular-nums"
                        title={`${row.position} vs ${row.opponentAbbr} · ${CATEGORY_LABELS[row.stat]} · last 5 games · 18+ min`}
                      >
                        <span className={cn("text-[12px]", hitRateTone(entry.spos))}>
                          {entry.spos.n ? `${entry.spos.hits}/${entry.spos.n}` : "—"}
                        </span>
                        {entry.spos.n > 0 && (
                          <span className="text-[9px] text-muted-foreground">
                            {hitRateLabel(entry.spos)}
                          </span>
                        )}
                      </div>

                      <span
                        className={cn(
                          "inline-flex h-6 min-w-6 items-center justify-center rounded-[3px] px-1 text-[10px] font-medium",
                          gradeTone(row.rank) === "soft"
                            ? "bg-match-favorable-strong text-white"
                            : gradeTone(row.rank) === "tough"
                              ? "bg-match-tough-strong text-white"
                              : matchupGrade(row.rank) === "A-"
                                ? "bg-match-favorable text-match-favorable-strong"
                                : "bg-match-neutral text-foreground",
                        )}
                      >
                        {matchupGrade(row.rank)}
                      </span>

                      <span className="text-[10px] tabular-nums text-muted-foreground">
                        #{row.rank}
                      </span>
                    </Link>
                  );
                })}
              </div>

              {!rows.length ? (
                <p className="py-16 text-center text-[12px] text-muted-foreground">
                  {altLines
                    ? "No alt lines below 1.60 odds match those filters."
                    : "No props match those filters."}
                </p>
              ) : null}
            </div>
          </div>

          <div className="border-t border-border pt-5 text-[10px] leading-5 text-muted-foreground">
            {live ? "Live board" : "Snapshot"} · data through{" "}
            {throughLabel(board.meta.throughDate)} · {board.meta.source}.
          </div>
        </div>
      </main>
    </AppShell>
  );
}
