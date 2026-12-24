import { api } from "@/convex/_generated/api";
import { useLiveQuery } from "@/hooks/use-live-query";
import {
  fallbackSnapshot,
  normalizeSnapshot,
  type Snapshot,
} from "@/lib/dvp";
import { useEffect, useMemo, useState } from "react";

/**
 * The live snapshot written by the daily Convex sync. Falls back to the
 * checked-in snapshot so the board renders immediately, even before the first
 * sync or if the deployment is unreachable.
 */
export function useDvpSnapshot(): { data: Snapshot; live: boolean } {
  const stored = useLiveQuery(api.nba.latest);
  const payload = stored?.payload as Snapshot | undefined;
  const data = useMemo(
    () => (payload ? normalizeSnapshot(payload) : fallbackSnapshot),
    [payload],
  );
  if (payload) {
    return { data, live: true };
  }
  return { data, live: false };
}

/** Re-renders on an interval so finished games drop off without a reload. */
export function useNow(intervalMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}
