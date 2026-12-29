import { AppShell } from "@/components/AppShell";
import { MatchupBoard } from "@/components/MatchupBoard";
import { TeamBadge } from "@/components/TeamBadge";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useDvpSnapshot, useNow } from "@/hooks/use-dvp-snapshot";
import {
  applyInjuryReport,
  fetchInjuryReport,
  loadInjuryReport,
  saveInjuryReport,
  type InjuryReport,
} from "@/lib/espn-injuries";
import {
  dataThroughLabel,
  gameLongDate,
  gameTime,
  groupedMatchups,
  matchupShort,
  teamById,
  upcomingMatchups,
} from "@/lib/dvp";
import { useMemo, useState } from "react";
import { useSearchParams } from "react-router";

const LEGEND = [
  { className: "bg-match-tough-strong", label: "Toughest" },
  { className: "bg-match-tough", label: "" },
  { className: "bg-match-neutral", label: "Neutral" },
  { className: "bg-match-favorable", label: "" },
  { className: "bg-match-favorable-strong", label: "Softest" },
];

/** "11:02 IST": when the live injury report was fetched in this browser. */
function injuryTimeLabel(iso: string): string {
  const time = new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: "Asia/Kolkata",
  }).format(new Date(iso));
  return `${time} IST`;
}

export default function Dashboard() {
  // Injury tags come from the snapshot; the button pulls the live report straight
  // from ESPN in the browser, so tags change without waiting for the daily sync.
  const [injuryReport, setInjuryReport] = useState<InjuryReport | null>(() =>
    loadInjuryReport(),
  );
  const [updatingInjuries, setUpdatingInjuries] = useState(false);
  const [injuryError, setInjuryError] = useState<string | null>(null);
  const { data: snapshot } = useDvpSnapshot();
  const data = useMemo(
    () => applyInjuryReport(snapshot, injuryReport),
    [snapshot, injuryReport],
  );
  const updateInjuries = async () => {
    setUpdatingInjuries(true);
    setInjuryError(null);
    try {
      const report = await fetchInjuryReport();
      setInjuryReport(report);
      saveInjuryReport(report);
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      setInjuryError(`Could not load the ESPN injury report. ${message}`);
    } finally {
      setUpdatingInjuries(false);
    }
  };
  const now = useNow();
  const matchups = useMemo(() => upcomingMatchups(data, now), [data, now]);
  const groups = useMemo(() => groupedMatchups(matchups), [matchups]);
  // The chosen game lives in the URL, so a profile opened from this board comes
  // back to the same matchup — from the back link or the browser's back button.
  const [searchParams, setSearchParams] = useSearchParams();
  const gameId = searchParams.get("game");
  const game = useMemo(
    () => matchups.find((g) => g.id === gameId) ?? matchups[0],
    [matchups, gameId],
  );
  const selectGame = (id: string) => {
    setSearchParams(
      (current) => {
        const params = new URLSearchParams(current);
        params.set("game", id);
        return params;
      },
      { replace: true },
    );
  };

  if (!game) {
    return (
      <AppShell season={data.meta.season}>
        <main className="flex min-h-[70vh] flex-col items-center justify-center gap-3 px-6 text-center">
          <p className="text-[10px] uppercase tracking-[0.2em] text-muted-foreground">
            Season {data.meta.season}
          </p>
          <h1 className="text-xl font-medium tracking-[-0.01em]">
            No games left on the board
          </h1>
          <p className="max-w-sm text-sm leading-6 text-muted-foreground">
            Games leave the board at tip-off. The next slate appears after the
            daily sync.
          </p>
        </main>
      </AppShell>
    );
  }

  const away = teamById(data, game.away);
  const home = teamById(data, game.home);

  return (
    <AppShell season={data.meta.season}>
      <main className="mx-auto w-full max-w-6xl px-5 py-10 sm:px-8 sm:py-14">
        <div className="flex flex-col gap-8">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
            <div>
              <p className="text-[10px] uppercase tracking-[0.2em] text-muted-foreground">
                Defense vs position
              </p>
              <h1 className="mt-3 text-3xl font-medium tracking-[-0.02em] sm:text-4xl">
                Matchup board
              </h1>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              {injuryReport ? (
                <span className="text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                  Injuries · {injuryTimeLabel(injuryReport.fetchedAt)}
                </span>
              ) : null}
              <button
                type="button"
                onClick={() => void updateInjuries()}
                disabled={updatingInjuries}
                className="h-8 rounded-[3px] border border-border px-2.5 text-[10px] uppercase tracking-[0.12em] text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
              >
                {updatingInjuries ? "Updating…" : "Update injuries"}
              </button>
            </div>
          </div>
          {injuryError ? (
            <p className="max-w-2xl border-l-2 border-match-tough-strong pl-2.5 text-[11px] leading-5 text-match-tough-strong">
              {injuryError}
            </p>
          ) : null}

          <div className="flex flex-col gap-4 border-y border-border py-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-4">
              {away && home ? (
                <div className="flex items-center gap-2">
                  <TeamBadge team={away} className="size-7" />
                  <span className="text-[11px] text-muted-foreground">at</span>
                  <TeamBadge team={home} className="size-7" />
                </div>
              ) : null}
              <div>
                <p className="text-[13px] font-medium leading-tight">
                  {gameLongDate(game.date)}
                </p>
                <p className="mt-1 text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                  {gameTime(game.date)} · {data.meta.gamesSampled} games read ·
                  synced daily
                </p>
              </div>
            </div>

            <label className="flex w-full flex-col gap-1.5 sm:w-[19rem]">
              <span className="text-[9px] uppercase tracking-[0.18em] text-muted-foreground">
                Upcoming games
              </span>
              <Select value={game.id} onValueChange={selectGame}>
                <SelectTrigger className="h-9 w-full rounded-[3px] border-border bg-background text-[13px] shadow-none focus-visible:ring-1">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent
                  align="end"
                  position="popper"
                  className="max-h-[22rem] rounded-[3px]"
                >
                  {groups.map((group) => (
                    <SelectGroup key={group.day}>
                      <SelectLabel className="text-[9px] uppercase tracking-[0.16em]">
                        {group.day}
                      </SelectLabel>
                      {group.games.map((option) => (
                        <SelectItem
                          key={option.id}
                          value={option.id}
                          className="text-[13px]"
                        >
                          {matchupShort(data, option)} · {gameTime(option.date)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  ))}
                </SelectContent>
              </Select>
            </label>
          </div>

          <MatchupBoard game={game} data={data} />

          <div className="flex flex-col gap-6 border-t border-border pt-6 sm:flex-row sm:items-start sm:justify-between">
            <div className="max-w-md text-[11px] leading-5 text-muted-foreground">
              Data through {dataThroughLabel(data)} ({data.meta.gamesSampled}{" "}
              completed games).
            </div>
            <div className="flex items-center gap-3">
              <div className="flex items-center gap-1">
                {LEGEND.map((tone) => (
                  <span
                    key={tone.className}
                    className={`h-4 w-7 rounded-[2px] ${tone.className}`}
                    title={tone.label || undefined}
                  />
                ))}
              </div>
              <span className="text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                Tough → soft matchup
              </span>
            </div>
          </div>
        </div>
      </main>

      <footer className="border-t border-border">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-2 px-5 py-6 text-[10px] uppercase tracking-[0.14em] text-muted-foreground sm:flex-row sm:items-center sm:justify-between sm:px-8">
          <span>Source · {data.meta.source}</span>
          <span>Season {data.meta.season}</span>
        </div>
      </footer>
    </AppShell>
  );
}
