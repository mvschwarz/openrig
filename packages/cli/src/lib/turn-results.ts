import type { RecentTurnResults } from "@openrig/daemon/health-detectors";

export function turnResultLine(seat: string, result: RecentTurnResults): string {
  const { state, source, observedAt, counts, history, episode, failureNotices } = result;
  const prefix = `Turn results (${seat}):`;
  const notices = failureNotices && failureNotices.owed > 0
    ? `; ${failureNotices.owed} failure notice${failureNotices.owed === 1 ? "" : "s"} owed${failureNotices.reasons.length ? ` (${failureNotices.reasons.join(", ")})` : ""}`
    : "";
  if (state === "no-sample") return `${prefix} no sample${notices}`;
  const failure = episode !== null && state !== "failed" ? "; failure episode not yet recovered" : "";
  return `${prefix} ${state} (${source} at ${observedAt}); ${counts.failed} failed, ${counts.succeeded} succeeded, ${counts.stopped} stopped; ${history.sampled}/${history.limit} sampled since ${history.oldestAt}${failure}${notices}`;
}
