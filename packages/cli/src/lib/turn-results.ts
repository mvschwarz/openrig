import type { RecentTurnResults } from "@openrig/daemon/health-detectors";

export function turnResultLine(seat: string, result: RecentTurnResults): string {
  const { state, source, observedAt, counts, history, episode } = result;
  const prefix = `Turn results (${seat}):`;
  if (state === "no-sample") return `${prefix} no sample`;
  const failure = episode !== null && state !== "failed" ? "; failure episode not yet recovered" : "";
  return `${prefix} ${state} (${source} at ${observedAt}); ${counts.failed} failed, ${counts.succeeded} succeeded, ${counts.stopped} stopped; ${history.sampled}/${history.limit} sampled since ${history.oldestAt}${failure}`;
}
