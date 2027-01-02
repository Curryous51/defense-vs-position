import { signedSpread } from "@/hooks/use-spread";
import { TeamBadge } from "@/components/TeamBadge";
import {
  STATS,
  STAT_LABELS,
  formatStat,
  ordinal,
  rankTone,
  starterStat,
  type Starter,
  type Team,
} from "@/lib/dvp";
import { cn } from "@/lib/utils";
import { Link, useLocation } from "react-router";

/**
 * Injury tag under the player name. A ruled-out player gets a solid red tag
 * with white text; a player listed as questionable, doubtful or day-to-day
 * gets plain red text with no background.
 */
function injuryTag(
  status: string | null | undefined,
): { label: string; className: string } | null {
  if (!status) return null;
  const key = status.toLowerCase();
  if (key === "out") {
    return { label: "OUT", className: "rounded-[2px] bg-match-tough-strong text-white" };
  }
  if (key === "questionable" || key === "doubtful" || key === "day-to-day") {
    return { label: status, className: "text-match-tough-strong" };
  }
  return null;
}

/**
 * One half of the board: a team's rotation on the left, the opposing defense's
 * ranks for each stat across the top. Values are the player's season average;
 * the small number below is where the opponent ranks at defending that position.
 *
 * The five starters come first, then every bench player averaging more than 15
 * minutes, so the whole rotation is on the board.
 */
export function MatchupPanel({
  offense,
  defense,
  starters,
  bench,
  spread,
  badges = [],
  className,
}: {
  offense: Team;
  defense: Team;
  starters: Starter[];
  bench: Starter[];
  badges?: ("F B2B" | "B B2B")[];
  spread?: { points: number; source: string };
  className?: string;
}) {
  // Handed to the profile so its back link returns to this exact board.
  const location = useLocation();
  const from = `${location.pathname}${location.search}`;

  const playerRow = (player: Starter) => {
    const defenseRow = defense.season[player.slot];
    const injury = injuryTag(player.injuryStatus);
    return (
      <tr key={`${player.slot}-${player.id}`}>
        <td className="border-t border-border/80 py-2 align-middle text-[10px] font-medium tracking-[0.08em] text-muted-foreground">
          {player.slot}
        </td>
        <td className="max-w-0 border-t border-border/80 py-2 pl-1 pr-2 align-middle">
          <Link
            to={`/hit-rate/player/${player.id}`}
            state={{ from }}
            title={`Open ${player.name}'s profile`}
            className="block truncate text-sm leading-tight font-medium text-foreground underline-offset-2 hover:underline focus-visible:underline focus-visible:outline-none"
          >
            {player.name}
          </Link>
          {injury ? (
            <span
              className={cn(
                "mt-1 inline-block px-1 py-px text-[8px] font-semibold uppercase tracking-[0.08em] leading-none",
                injury.className,
              )}
            >
              {injury.label}
            </span>
          ) : null}
        </td>
        {STATS.map((stat) => {
          const rank = defenseRow.ranks[stat];
          // The extreme tiers are dark red / dark green, so they need light text.
          const onDark = rank <= 6 || rank > 24;
          return (
            <td
              key={stat}
              className="border-t border-border/80 py-1.5 pl-1 align-middle"
            >
              <div
                className={cn(
                  "rounded-[3px] px-1.5 py-1.5 text-right sm:px-2",
                  rankTone(rank),
                )}
              >
                <div
                  className={cn(
                    "text-[13px] leading-none font-medium tabular-nums",
                    onDark ? "text-white" : "text-foreground",
                  )}
                >
                  {formatStat(starterStat(player, stat))}
                </div>
                <div
                  className={cn(
                    "mt-1 text-[10px] leading-none tabular-nums",
                    onDark ? "text-white/75" : "text-muted-foreground",
                  )}
                >
                  {ordinal(rank)}
                </div>
              </div>
            </td>
          );
        })}
      </tr>
    );
  };

  return (
    <section className={cn("px-4 py-6 sm:px-7 sm:py-7", className)}>
      <header className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <TeamBadge team={offense} />
          <div>
            <h3 className="text-[13px] font-medium leading-tight text-foreground">
              {offense.nickname} rotation
            </h3>
            <p className="mt-1.5 text-[10px] uppercase tracking-[0.16em] text-muted-foreground">
              vs {defense.nickname} D
            </p>
          </div>
        </div>
        <div className="text-right text-[13px] font-medium tabular-nums">
          Spread {spread ? signedSpread(spread.points) : "—"}
          {badges.map(label => (
            <span
              key={label}
              title={label === "F B2B" ? "First night of a back-to-back" : "Second night of a back-to-back"}
              className={cn(
                "mt-1 ml-auto block w-fit rounded-[3px] px-1.5 py-0.5 text-[10px] font-semibold tracking-wide",
                label === "F B2B" ? "bg-sky-100 text-sky-900" : "bg-amber-100 text-amber-900",
              )}
            >
              {label}
            </span>
          ))}
        </div>
      </header>

      <div className="mt-6 overflow-x-auto">
        <table className="w-full min-w-[480px] table-fixed border-separate border-spacing-0">
          <colgroup>
            <col className="w-8" />
            <col />
            {STATS.map((stat) => (
              <col key={stat} className="w-[3.5rem] sm:w-[4.25rem]" />
            ))}
          </colgroup>
          <thead>
            <tr className="text-[10px] uppercase tracking-[0.16em] text-muted-foreground">
              <th scope="col" className="pb-2.5 text-left font-medium">
                Pos
              </th>
              <th scope="col" className="pb-2.5 pl-1 text-left font-medium">
                Player
              </th>
              {STATS.map((stat) => (
                <th
                  key={stat}
                  scope="col"
                  className="pb-2.5 pr-2 text-right font-medium"
                >
                  {STAT_LABELS[stat]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {starters.map(playerRow)}
            {bench.length ? (
              <>
                <tr>
                  <th
                    scope="colgroup"
                    colSpan={2 + STATS.length}
                    className="border-t border-border pb-1 pt-4 text-left text-[10px] font-medium uppercase tracking-[0.16em] text-muted-foreground"
                  >
                    Bench · 15+ MPG
                  </th>
                </tr>
                {bench.map(playerRow)}
              </>
            ) : null}
          </tbody>
        </table>
      </div>
    </section>
  );
}
