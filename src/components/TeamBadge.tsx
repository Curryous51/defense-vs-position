import type { Team } from "@/lib/dvp";
import { cn } from "@/lib/utils";

export function TeamBadge({
  team,
  className,
}: {
  team: Pick<Team, "abbr"> | undefined;
  className?: string;
}) {
  if (!team) return null;
  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-flex size-8 shrink-0 items-center justify-center rounded-[3px] border border-border text-[10px] font-semibold tracking-[0.06em] text-foreground",
        className,
      )}
    >
      {team.abbr}
      <img
        key={team.abbr}
        alt=""
        src={`https://a.espncdn.com/i/teamlogos/nba/500/${team.abbr.toLowerCase()}.png`}
        className="absolute inset-0 size-full rounded-[3px] bg-white object-contain p-0.5"
        onError={(event) => { event.currentTarget.hidden = true; }}
      />
    </span>
  );
}
