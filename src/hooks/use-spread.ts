import { useEffect, useState } from "react";
import { nbaDate } from "@/lib/rest-calendar";
import type { HitRateBoard } from "@/lib/hit-rate";

type Pair = { team?: { id?: string }; favorite?: boolean };
type Odds = {
  homeTeamOdds?: Pair;
  awayTeamOdds?: Pair;
  spread?: number;
  provider?: { name?: string };
};
type Quote = { points: number; source: string };
type Event = { date: string; competitions?: { odds?: Odds[] }[] };

export function scoreboardLines(events: Event[], day: string) {
  const lines: Record<string, Quote> = {};
  for (const event of events) {
    if (nbaDate(event.date) !== day) continue;
    for (const odds of event.competitions?.[0]?.odds ?? []) {
      const home = odds.homeTeamOdds?.team?.id;
      const away = odds.awayTeamOdds?.team?.id;
      if (!home || !away || typeof odds.spread !== "number" || !Number.isFinite(odds.spread)) continue;
      const source = "ESPN · " + (odds.provider?.name ?? "Sportsbook");
      const points = odds.homeTeamOdds?.favorite ? -Math.abs(odds.spread)
        : odds.awayTeamOdds?.favorite ? Math.abs(odds.spread) : odds.spread;
      lines[home + ":" + away] = { points, source };
      lines[away + ":" + home] = { points: -points, source };
      break;
    }
  }
  return lines;
}

export function signedSpread(value: number) {
  return value > 0 ? "+" + value : String(value);
}

export function useSpread(board: HitRateBoard, tip: string | undefined, team: string, opponent?: string) {
  const day = tip ? nbaDate(tip) : "";
  const primary = day === board.meta.slateDate ? board.spreads?.[team] : undefined;
  const [fallback, setFallback] = useState<{day: string; lines: Record<string, Quote>}>();
  useEffect(() => {
    if (!day || primary != null || !opponent) return;
    const controller = new AbortController();
    const url = "https://site.web.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=" + day.replace(/-/g, "");
    fetch(url, { signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then(data => {
        if (data?.events && !controller.signal.aborted) {
          setFallback({ day, lines: scoreboardLines(data.events, day) });
        }
      })
      .catch(() => { /* Leave an unquoted game blank. */ });
    return () => controller.abort();
  }, [day, primary, opponent]);
  if (primary != null) return { points: primary, source: "PropLine" };
  return fallback?.day === day ? fallback.lines[team + ":" + opponent] : undefined;
}
