import type { WatchdogJob } from "./watchdog-jobs-repository.js";

/** The latest time a JavaScript Date can hold, in epoch milliseconds (ECMAScript's time value range). */
export const LAST_DATE_MS = 8.64e15;

/** A time in epoch milliseconds as an ISO string, or null when a Date can't hold it (a stored cadence too long to
 *  schedule): a reader shows that due time as unknown rather than throwing. */
export function isoOrNull(ms: number): string | null {
  return Number.isFinite(ms) && Math.abs(ms) <= LAST_DATE_MS ? new Date(ms).toISOString() : null;
}

/**
 * Upgrade bridge (#860): builds predating the first-interval rule marked a
 * pending wake by writing a null lastEvaluationAt. Fresh arms always start
 * with eventPending false (and record an evaluation at registration), so a
 * null evaluation plus a pending event can only be pre-upgrade state — and
 * stays immediately due instead of waiting out a fresh first interval.
 */
export function isQueueWaitEventPending(specYaml: string): boolean {
  try { return JSON.parse(specYaml).context?.queue_wait?.eventPending === true; }
  catch { return false; }
}

/**
 * When the scheduler next evaluates a job, in epoch milliseconds, or null
 * when it is due now. The scheduler's `isDue` and the waiting view's
 * projected wake both read it, so the projection can't drift from the
 * schedule. It has no domain imports, so either can use it.
 */
export function nextDueAt(
  job: Pick<WatchdogJob, "policy" | "specYaml" | "registeredAt" | "intervalSeconds" | "scanIntervalSeconds" | "lastEvaluationAt">,
): number | null {
  const cadenceMs = (job.scanIntervalSeconds ?? job.intervalSeconds) * 1000;
  if (!job.lastEvaluationAt) {
    // #801: a periodic reminder with no evaluation yet measures its first
    // interval from registration, so it waits a full interval instead of
    // firing on the scheduler's first scan. Every other policy keeps the
    // immediate first evaluation.
    if (job.policy !== "periodic-reminder") return null;
    // Upgrade bridge (#860): pre-upgrade builds marked a pending wake with a
    // null evaluation. Fresh arms start unpending, so null plus a pending
    // event is upgrade state and stays immediately due.
    if (isQueueWaitEventPending(job.specYaml)) return null;
    const registered = Date.parse(job.registeredAt);
    return Number.isNaN(registered) ? null : registered + cadenceMs;
  }
  const last = Date.parse(job.lastEvaluationAt);
  // The epoch is #860's wake-now marker (a blocker change or custody move): due now, not 1970.
  if (Number.isNaN(last) || last === 0) return null;
  return last + cadenceMs;
}

/**
 * #5132: when a job next fires, as a reader should show it. Not paused: the schedule's own next due time. Paused with no
 * end: never (it fires only after an operator resumes it). Paused until a time: one cadence after the pause ends, because
 * a resume measures the schedule from the resume, not from the old due time. A wake-now marker set during the pause (the
 * epoch, #860) survives the resume (one wake, not a catch-up), so a timed pause with one fires at the resume pass itself.
 */
export function projectedNextFire(
  job: Pick<WatchdogJob, "policy" | "specYaml" | "registeredAt" | "intervalSeconds" | "scanIntervalSeconds" | "lastEvaluationAt">
    & { pausedAt?: string | null; pausedUntil?: string | null },
  nowMs: number,
): { nextDueAt: string | null; dueNow: boolean } {
  if (job.pausedAt == null) {
    const due = nextDueAt(job);
    return { nextDueAt: due === null ? null : isoOrNull(due), dueNow: due === null || due <= nowMs };
  }
  if (job.pausedUntil == null) return { nextDueAt: null, dueNow: false };
  const until = Date.parse(job.pausedUntil);
  const resumeMs = Number.isNaN(until) ? nowMs : Math.max(until, nowMs);
  const marked = job.lastEvaluationAt != null && Date.parse(job.lastEvaluationAt) === 0;
  return { nextDueAt: isoOrNull(marked ? resumeMs : resumeMs + (job.scanIntervalSeconds ?? job.intervalSeconds) * 1000), dueNow: false };
}
