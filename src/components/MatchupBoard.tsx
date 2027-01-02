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
        spread={quote && { ...quote, points: -quote.points }}
        defense={home}
        starters={startersFor(data, away.id)}
        bench={benchFor(data, away.id)}
      />
      <MatchupPanel
        offense={home}
        spread={quote}
        defense={away}
        starters={startersFor(data, home.id)}
        bench={benchFor(data, home.id)}
      />
    </div>
  );
}
