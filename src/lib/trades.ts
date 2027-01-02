// ESPN box scores keep a traded player on his old club until he plays for the
// new one, so the daily refresh used to move him back. Name → ESPN team id.
export const TRADED_TO: Record<string, [string, string]> = {
  // Keys match normalizeName. Only bridge the gap until the next appearance.
  niqueclifford: ["25", "2026-11-08"],
  jalengreen: ["3", "2026-12-03"],
  dejountemurray: ["21", "2026-12-03"],
  michaelporter: ["3", "2026-12-11"],
  terancemann: ["3", "2026-12-11"],
  treymurphy: ["17", "2026-12-11"],
  jordanpoole: ["17", "2026-12-11"],
  ruihachimura: ["7", "2026-12-16"],
  derrickjones: ["7", "2026-12-16"],
  krisdunn: ["7", "2026-12-16"],
  aarongordon: ["12", "2026-12-16"],
  zekennaji: ["12", "2026-12-16"],
  anthonydavis: ["9", "2026-12-31"],
  draymondgreen: ["27", "2026-12-31"],
  kristapsporzingis: ["27", "2026-12-31"],
  mosesmoody: ["27", "2026-12-31"],
};

export const normalizeName = (name: string) =>
  name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\b(jr|sr|ii|iii|iv)\b/g, "")
    .replace(/[^a-z]/g, "");

export function eligibleFrom(
  team: string,
  player: { id: string; name: string },
  appearances?: Record<string, Record<string, string[]>>,
): string {
  const trade = TRADED_TO[normalizeName(player.name)];
  const known = trade?.[0] === team ? trade[1] : "";
  // For a new trade without a date, start at the first verified appearance
  // after the player's last game for another club.
  let lastOther = "";
  for (const [club, games] of Object.entries(appearances ?? {})) {
    if (club === team) continue;
    for (const [date, ids] of Object.entries(games)) {
      if (date > lastOther && ids.includes(player.id)) lastOther = date;
    }
  }
  if (lastOther <= known) return known;
  return Object.keys(appearances?.[team] ?? {}).sort().find(date =>
    date > lastOther && appearances?.[team]?.[date].includes(player.id)
  ) ?? "9999-12-31";
}
