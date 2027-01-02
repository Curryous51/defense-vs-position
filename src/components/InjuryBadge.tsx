export function InjuryBadge({ status }: { status?: string | null }) {
  if (!status) return null;
  const [name, arrow] = status.split(" ");
  const generic = /^day-to-day$/i.test(status);
  const label = generic ? "Questionable*" : arrow === "↑" || arrow === "↓" ? name : status;
  const direction = arrow === "↑" ? "Upgraded" : arrow === "↓" ? "Downgraded" : "";
  return (
    <span
      title={generic ? "ESPN lists day-to-day. Questionable is unconfirmed." : direction || label}
      className={`inline-flex items-center gap-1 whitespace-nowrap rounded-[2px] px-1 py-px text-[9px] font-semibold uppercase tracking-wide ${
        label === "Out" ? "bg-match-tough-strong text-white" :
        label === "Probable" || label === "Available" ? "text-emerald-700" : "text-match-tough-strong"
      }`}
    >
      {label}
      {direction && <span aria-label={direction} className={arrow === "↑" ? "text-sm leading-none text-emerald-700" : "text-sm leading-none text-red-700"}>{arrow}</span>}
    </span>
  );
}
