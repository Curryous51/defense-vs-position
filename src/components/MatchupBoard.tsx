import { useMemo } from "react";
import { restCalendar } from "@/lib/rest-calendar";
import { useHitRateBoard } from "@/hooks/use-hit-rate-board";
import { useSpread } from "@/hooks/use-spread";
import { MatchupPanel } from "@/components/MatchupPanel";
import {
  benchFor,
  startersFor,
  teamById,
  type Matchup,
  type Snapshot,
} from "@/lib/dvp";
import { cn } from "@/lib/utils";

/** The two-team board: away starters vs home defense, and the reverse. */
export function MatchupBoard({
  game,
  data,
  className,
}: {
  game: Matchup;
  data: Snapshot;
  className?: string;
}) {
  const { data: board } = useHitRateBoard();
  const quote = useSpread(board, game.date, game.home, game.away);
  const schedule = useMemo(() => restCalendar(data), [data]);
  const badges = (id: string) => schedule(game.date, id).filter(
    (label): label is "F B2B" | "B B2B" => label === "F B2B" || label === "B B2B",
  );
  const away = teamById(data, game.away);
  const home = teamById(data, game.home);

  if (!away || !home) {
    return (
      <div className="border border-border p-8 text-sm text-muted-foreground">
        Matchup unavailable.
      </div>
    );
  }

  return (
    <div
      className={cn(
        "grid divide-y divide-border border border-border bg-background lg:grid-cols-2 lg:divide-x lg:divide-y-0",
        className,
      )}
    >
      <MatchupPanel
        offense={away}
        badges={badges(away.id)}
        spread={quote && { ...quote, points: -quote.points }}
        defense={home}
        starters={startersFor(data, away.id)}
        bench={benchFor(data, away.id)}
      />
      <MatchupPanel
        offense={home}
        badges={badges(home.id)}
        spread={quote}
        defense={away}
        starters={startersFor(data, home.id)}
        bench={benchFor(data, home.id)}
      />
    </div>
  );
}
