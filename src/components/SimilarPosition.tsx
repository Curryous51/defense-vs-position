import { TeamBadge } from "@/components/TeamBadge";
import { CATEGORY_LABELS, type StatKey } from "@/lib/dvp";
import { MIN_MINUTES, similarRows } from "@/lib/similar-position";

export function SimilarPosition({
  position,
  opponent,
  stat,
}: {
  position: string;
  opponent: string;
  stat: StatKey;
}) {
  const rows = similarRows(position, opponent, stat);
  return (
    <section className="mt-6 min-w-0 border border-border p-4 sm:p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2 uppercase text-muted-foreground">
        <h2 className="text-[10px] tracking-[0.16em]">
          Similar position{opponent && " · " + position + " vs " + opponent}
        </h2>
        <span className="text-[9px] tracking-[0.1em]">
          {CATEGORY_LABELS[stat]} · Last 5 games · {MIN_MINUTES}+ min
        </span>
      </div>
      {rows.length ? (
        <div className="mt-5 max-h-80 overflow-y-auto">
          <table className="w-full text-left text-[12px] tabular-nums">
            <thead className="sticky top-0 bg-background text-[9px] uppercase tracking-[0.14em] text-muted-foreground">
              <tr className="border-b border-border">
                <th className="pb-2 font-normal">Player</th>
                <th className="pb-2 pl-2 pr-4 text-right font-normal">Line</th>
                <th
                  className="pb-2 pl-5 pr-4 text-right font-normal"
                  aria-label="Result"
                >
                  Res
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ date, id, p, line, result }) => (
                <tr
                  key={date + id}
                  title={date + " (ET) · " + p.minutes + " min"}
                  className="border-b border-border/60 last:border-0"
                >
                  <td className="py-2.5">
                    <TeamBadge team={{ abbr: p.team }} className="mr-1 size-5 border-0 align-middle text-[8px]" />
                    {p.name}{" "}
                    <span className="ml-1 text-[10px] text-muted-foreground">
                      {p.team}
                    </span>
                  </td>
                  <td className="pl-2 pr-4 text-right">{line ?? "—"}</td>
                  <td
                    className={
                      "pl-5 pr-4 text-right font-semibold " +
                      (line == null
                        ? "text-foreground"
                        : result > line
                          ? "text-emerald-700"
                          : result < line
                            ? "text-red-700"
                            : "")
                    }
                  >
                    {result}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="mt-6 text-xs text-muted-foreground">
          No matching player results available.
        </p>
      )}
    </section>
  );
}
