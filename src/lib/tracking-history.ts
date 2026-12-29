// Match historical names independently of today's roster and team assignments.
export function trackingName(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\b(jr|sr|ii|iii|iv|v)\b/g, "")
    .replace(/[^a-z]/g, "");
}
export type TrackingPair = [number | null, number | null];
export type HistoricalTracking = Record<string, Record<string, TrackingPair>>;
