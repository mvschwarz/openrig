// A recent window by default, more on demand.
// Core's queue list filters by updatedSince (no cursor), so 'Show older' widens the window back in time: 14 days, then 90, then all.
// Open items are never windowed; callers read them separately. 'all' is only ever on demand, and it's still capped at the read's limit.
export const STEPS = [14, 90, "all"];
export const DEFAULT_DAYS = 14;
// 14 days of Done on a busy machine is more than 2,000 items, so the window alone didn't shrink the
// read (5 s for 2,000 rows from Core, then a 2,000-row table; 0.1-0.2 s for 200). Each step also sets how many of the newest closed items it
// reads, so 'Show older' shows more. Open items have their own read and are never limited by this.
export const LIMITS = { 14: 200, 90: 1000, all: 2000 };

/** The window a request asks for (?window=14|90|all; anything else is the default), with when it starts and the next wider step. */
export function windowOf(param, now = Date.now()) {
  const days = param === "all" ? "all" : STEPS.includes(Number(param)) ? Number(param) : DEFAULT_DAYS;
  return { days, since: days === "all" ? null : new Date(now - days * 86_400_000).toISOString(), next: STEPS[STEPS.indexOf(days) + 1] ?? null, limit: LIMITS[days] };
}

/** Add the window's lower bound to a Core list query (nothing for 'all'). */
export function windowed(q, w) {
  const out = new URLSearchParams(q);
  if (w.since) out.set("updatedSince", w.since);
  if (w.limit) out.set("limit", String(w.limit));
  return out;
}
