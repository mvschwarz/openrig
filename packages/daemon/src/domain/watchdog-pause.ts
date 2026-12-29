import type Database from "better-sqlite3";
import { QuietWindowError, resolveUntil } from "./gateway/human-quiet-windows.js";
import { isQueueWait } from "./queue-wait-backoff.js";
import { QueueWakeRepository } from "./queue-wake-repository.js";
import { RigDeliveryDrainStore } from "./rig-delivery-drain.js";
import { projectedNextFire } from "./watchdog-due.js";
import { WatchdogJobsError, type WatchdogJob, type WatchdogJobsRepository } from "./watchdog-jobs-repository.js";
import { parseWatchdogSpec, watchdogJobTarget } from "./watchdog-policy-engine.js";

/**
 * Pausing a watchdog job (#5132): `rig watchdog pause` / `resume`. A paused job stays `active` with its id, history, target
 * and queue attachments; the scheduler leaves it out until it is resumed, by hand or at its --until time. A resume measures
 * the schedule from the resume, so it never fires at once and never replays the runs it missed.
 */

/** The latest time ISO text holds in its four-digit-year form, so stored pause end times compare as text. */
const LAST_PAUSE_MS = Date.parse("9999-12-31T23:59:59.999Z");

/** The daemon-registered session; a rig's own `watchdogs:` declarations are registered as it, with a declaration id. */
const DAEMON_REGISTRANT = "daemon@kernel";

export interface WatchdogPauseResult {
  job: WatchdogJob;
  alreadyPaused: boolean;
  pausedUntil: string | null;
  nextDueAt: string | null;
  /** What this job does, in a few words, so a pause of a recovery or delivery job reads as that when it happens. */
  role: string;
  effect: string;
}

export interface WatchdogResumeResult {
  job: WatchdogJob;
  resumed: boolean;
  nextDueAt: string | null;
  dueNow: boolean;
  effect: string;
}

export interface WatchdogSelector { rig?: string; session?: string }

export interface WatchdogPausedBySelector {
  jobId: string;
  policy: string;
  recipient: string;
  pausedUntil: string | null;
  nextDueAt: string | null;
}

export interface WatchdogPauseSelectorResult {
  selector: WatchdogSelector;
  matched: number;
  pausedUntil: string | null;
  paused: WatchdogPausedBySelector[];
  skipped: Array<{ jobId: string; policy: string; recipient: string; reason: string }>;
}

export interface WatchdogResumeSelectorResult {
  selector: WatchdogSelector;
  matched: number;
  resumed: Array<{ jobId: string; policy: string; recipient: string; pausedAt: string | null; nextDueAt: string | null }>;
  /** Paused jobs that wake the same seats but that this selector wouldn't have paused (paused by id): left paused. */
  stillPaused: Array<{ jobId: string; policy: string; recipient: string; reason: string }>;
}

function invalid(message: string, details?: Record<string, unknown>): WatchdogJobsError {
  return new WatchdogJobsError("until_invalid", message, details);
}

/**
 * The end time of a pause, as ISO UTC text, or null when the caller gave none (a pause with no end). One of `until` (an ISO
 * time with an offset, or HH:MM, its next occurrence in `timezone`) or `forSeconds`. It must be in the future.
 */
export function resolvePauseUntil(
  input: { until?: unknown; timezone?: unknown; forSeconds?: unknown },
  now: Date,
): string | null {
  const { until, timezone, forSeconds } = input;
  if (until === undefined && forSeconds === undefined) return null;
  if (until !== undefined && forSeconds !== undefined) {
    throw invalid("give either until or forSeconds, not both", { fields: ["until", "forSeconds"] });
  }
  let endMs: number;
  if (forSeconds !== undefined) {
    if (typeof forSeconds !== "number" || !Number.isSafeInteger(forSeconds) || forSeconds <= 0) {
      throw invalid(`forSeconds must be a positive whole number of seconds (got ${String(forSeconds)})`, { field: "forSeconds" });
    }
    endMs = now.getTime() + forSeconds * 1000;
  } else {
    if (typeof until !== "string" || !until.trim()) throw invalid("until must be a non-empty string", { field: "until" });
    if (timezone !== undefined && typeof timezone !== "string") throw invalid("timezone must be a string", { field: "timezone" });
    try {
      endMs = resolveUntil(until, (timezone as string | undefined) ?? "UTC", now).getTime();
    } catch (err) {
      if (err instanceof QuietWindowError) throw invalid(err.message, { until });
      throw err;
    }
  }
  if (!Number.isFinite(endMs) || endMs > LAST_PAUSE_MS) {
    throw invalid("the end time is too far ahead to store; the latest is 9999-12-31T23:59:59.999Z", { field: forSeconds !== undefined ? "forSeconds" : "until" });
  }
  if (endMs <= now.getTime()) {
    throw new WatchdogJobsError("until_passed", `the end time ${new Date(endMs).toISOString()} has already passed; give a time after now`, { until: new Date(endMs).toISOString() });
  }
  return new Date(endMs).toISOString();
}

/** A pause request's body, checked: only the named keys, and a text reason. */
export function pauseInput(body: unknown, options: { selector?: boolean } = {}): Record<string, unknown> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new WatchdogJobsError("field_unknown", "body must be a JSON object");
  }
  const allowed = ["until", "timezone", "forSeconds", "reason", ...(options.selector ? ["rig", "session"] : [])];
  const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new WatchdogJobsError("field_unknown", `${unknown.join(", ")} cannot be set on a pause; the fields are ${allowed.join(", ")}`, { fields: unknown });
  }
  const record = body as Record<string, unknown>;
  if (record.reason !== undefined && typeof record.reason !== "string") {
    throw new WatchdogJobsError("field_unknown", "reason must be a string", { field: "reason" });
  }
  return record;
}

function cadenceSeconds(job: WatchdogJob): number {
  return job.scanIntervalSeconds ?? job.intervalSeconds;
}

export function pauseWatchdogJob(
  jobs: WatchdogJobsRepository,
  jobId: string,
  body: unknown,
  now: () => Date = () => new Date(),
): WatchdogPauseResult {
  const input = pauseInput(body);
  const at = now();
  const pausedUntil = resolvePauseUntil(input, at);
  const reason = typeof input.reason === "string" && input.reason.trim() ? input.reason : null;
  const { job, alreadyPaused } = jobs.pause(jobId, at.toISOString(), pausedUntil, reason);
  const next = projectedNextFire(job, at.getTime()).nextDueAt;
  const cadence = cadenceSeconds(job);
  const missed = "the runs it misses while paused are not replayed";
  const marked = job.lastEvaluationAt !== null && Date.parse(job.lastEvaluationAt) === 0;
  let effect = pausedUntil && marked
    ? `Paused until ${pausedUntil}. It resumes on its own then. A wake is already marked on it, so it wakes its owner once at that resume, at ${next}, and follows its ${cadence}s interval after; ${missed}.`
    : pausedUntil && next === null
    ? `Paused until ${pausedUntil}. It resumes on its own then; its next fire after that is too far ahead to show a date (its ${cadence}s cadence is longer than a date can hold); ${missed}.`
    : pausedUntil
    ? `Paused until ${pausedUntil}. It resumes on its own then and next fires at ${next}, one ${cadence}s interval later; ${missed}.`
    : marked
    ? `Paused with no end time. A wake is already marked on it, so after rig watchdog resume ${jobId} it wakes its owner once, then follows its ${cadence}s interval; ${missed}.`
    : `Paused with no end time. It fires again only after rig watchdog resume ${jobId}, one ${cadence}s interval after the resume; ${missed}.`;
  if (alreadyPaused) effect = `It was already paused (since ${job.pausedAt}); ${effect.charAt(0).toLowerCase()}${effect.slice(1)}`;
  const role = jobRole(job);
  return { job, alreadyPaused, pausedUntil, nextDueAt: next, role, effect: `${effect} This is a ${job.policy} job: it ${role}.` };
}

export function resumeWatchdogJob(
  jobs: WatchdogJobsRepository,
  jobId: string,
  now: () => Date = () => new Date(),
): WatchdogResumeResult {
  const before = jobs.getByIdOrThrow(jobId);
  if (before.state === "terminal") {
    throw new WatchdogJobsError("job_terminal", `cannot resume watchdog job ${jobId}: state is terminal`, { jobId, state: before.state });
  }
  if (before.state === "stopped") {
    throw new WatchdogJobsError("job_stopped",
      `cannot resume watchdog job ${jobId}: it is stopped; resume lifts a pause, and doesn't restart a stopped job`, { jobId, state: before.state });
  }
  const at = now();
  const resumed = before.pausedAt !== null && jobs.resume(jobId, at.toISOString());
  const job = jobs.getByIdOrThrow(jobId);
  const projected = projectedNextFire(job, at.getTime());
  if (!resumed) {
    return {
      job, resumed: false, nextDueAt: projected.nextDueAt, dueNow: projected.dueNow,
      effect: projected.dueNow
        ? "It wasn't paused, so nothing changed; it is due now."
        : projected.nextDueAt
          ? `It wasn't paused, so nothing changed. Next fire at ${projected.nextDueAt}.`
          : `It wasn't paused, so nothing changed. Its next fire is too far ahead to show a date (its ${cadenceSeconds(job)}s cadence is longer than a date can hold).`,
    };
  }
  if (projected.nextDueAt === null && !projected.dueNow) {
    return {
      job, resumed: true, nextDueAt: null, dueNow: false,
      effect: `Resumed. Its next fire is too far ahead to show a date (its ${cadenceSeconds(job)}s cadence is longer than a date can hold); the runs it missed since ${before.pausedAt} are not replayed.`,
    };
  }
  if (projected.nextDueAt === null) {
    return {
      job, resumed: true, nextDueAt: null, dueNow: true,
      effect: `Resumed. A wake was already marked on it, so it wakes its owner once at the next pass (not a catch-up of the runs it missed since ${before.pausedAt}); after that it follows its ${cadenceSeconds(job)}s interval.`,
    };
  }
  return {
    job, resumed: true, nextDueAt: projected.nextDueAt, dueNow: projected.dueNow,
    effect: `Resumed. Next fire at ${projected.nextDueAt}, one ${cadenceSeconds(job)}s interval from now; the runs it missed while paused (since ${before.pausedAt}) are not replayed.`,
  };
}

/** The seat a job's reminders are delivered to: the spec's `target:` where it names one, else the stored target. */
export function jobRecipient(job: WatchdogJob): string {
  try { return watchdogJobTarget(job, parseWatchdogSpec(job.specYaml).target).session; }
  catch { return job.targetSession; }
}

export function parseSelector(body: Record<string, unknown>): WatchdogSelector {
  const rig = body.rig;
  const session = body.session;
  const givenRig = rig !== undefined;
  const givenSession = session !== undefined;
  if (givenRig === givenSession) {
    throw new WatchdogJobsError("selector_invalid", "give exactly one of rig or session");
  }
  const value = givenRig ? rig : session;
  if (typeof value !== "string" || !value.trim()) {
    throw new WatchdogJobsError("selector_invalid", `${givenRig ? "rig" : "session"} must be a non-empty string`);
  }
  return givenRig ? { rig: value.trim() } : { session: value.trim() };
}

/** `--rig` matches a recipient written member@rig exactly; a host-qualified member@rig@host belongs to another host's
 *  rig, so it isn't matched (select it by --session or id). `--session` matches the whole recipient. */
function selects(selector: WatchdogSelector, recipient: string): boolean {
  if (selector.rig === undefined) return recipient === selector.session;
  const parts = recipient.split("@");
  return parts.length === 2 && parts[0] !== "" && parts[1] === selector.rig;
}

/** What each policy other than a plain reminder does, for the reason a shortcut leaves it running. */
const POLICY_ROLES: Record<string, string> = {
  "context-usage-threshold": "watches the seat's context use (a recovery job)",
  "parked-owner-consumer": "wakes owners of parked work (a recovery job)",
  "idle-gate-qitem": "wakes an idle seat that has queued work (a recovery job)",
  "workflow-keepalive": "keeps a workflow moving (a recovery job)",
  "seat-pool": "runs the rig's seat pool",
  "delivery-deferral": "delivers a person's held escalation",
  "delivery-digest-flush": "sends a person's digest",
  "quiet-release": "releases what quiet hours held for a person",
  "mode-scheduled-end": "ends a person's mode on time",
  "artifact-pool-ready": "wakes a seat when work is ready in an artifact pool",
  "edge-artifact-required": "wakes a producer when a required artifact is missing",
};

/** What a job does, in a few words, for a pause's effect line. */
export function jobRole(job: WatchdogJob): string {
  if (job.policy === "periodic-reminder") return `sends a periodic reminder to ${jobRecipient(job)}`;
  return POLICY_ROLES[job.policy] ?? "runs on its own policy";
}

/**
 * Why a --rig/--session pause leaves this job running, or null when it pauses it. The first reason that applies.
 * With `ignorePaused`, whether the job is already paused isn't a reason: a resume asks what the selector would pause.
 */
export function selectorSkipReason(db: Database.Database, job: WatchdogJob, options: { ignorePaused?: boolean } = {}): string | null {
  const byId = `rig watchdog pause ${job.jobId} pauses it on its own`;
  if (job.pausedAt !== null && !options.ignorePaused) {
    return `already paused ${job.pausedUntil ? `until ${job.pausedUntil}` : "with no end"}; rig watchdog pause ${job.jobId} --until <time> changes its end`;
  }
  if (job.policy !== "periodic-reminder") return `${job.policy}: ${POLICY_ROLES[job.policy] ?? "not a plain reminder"}; ${byId}`;
  if (job.registeredBySession === DAEMON_REGISTRANT && job.declarationId === null) return `daemon-managed job; ${byId}`;
  if (isQueueWait(job.specYaml)) return `queue-controlled repeating wait (rig queue block); ${byId}`;
  const wakes = new QueueWakeRepository(db);
  if (wakes.hasTimerArm(job.jobId)) return `queue park timer (rig queue block --wake-after); ${byId}`;
  const blocked = wakes.findCurrentBlockedQitemsByAttachedWatchdog(job.jobId);
  if (blocked.length > 0) return `the wake of blocked row(s) ${blocked.map((row) => row.qitemId).join(", ")}; ${byId}`;
  if (new RigDeliveryDrainStore(db).isReviewJob(job.jobId)) return `a delivery drain's review reminder; ${byId}`;
  return null;
}

/** Pause every active plain reminder that wakes a rig's seats or one seat, listing what was left running and why. */
export function pauseBySelector(
  db: Database.Database,
  jobs: WatchdogJobsRepository,
  body: unknown,
  now: () => Date = () => new Date(),
): WatchdogPauseSelectorResult {
  const input = pauseInput(body, { selector: true });
  const selector = parseSelector(input);
  const at = now();
  const pausedUntil = resolvePauseUntil(input, at);
  const reason = typeof input.reason === "string" && input.reason.trim() ? input.reason : null;
  const result: WatchdogPauseSelectorResult = { selector, matched: 0, pausedUntil, paused: [], skipped: [] };
  db.transaction(() => {
    for (const job of jobs.listActive()) {
      const recipient = jobRecipient(job);
      if (!selects(selector, recipient)) continue;
      result.matched += 1;
      const skip = selectorSkipReason(db, job);
      if (skip !== null) {
        result.skipped.push({ jobId: job.jobId, policy: job.policy, recipient, reason: skip });
        continue;
      }
      const { job: paused } = jobs.pause(job.jobId, at.toISOString(), pausedUntil, reason);
      result.paused.push({ jobId: job.jobId, policy: job.policy, recipient, pausedUntil,
        nextDueAt: projectedNextFire(paused, at.getTime()).nextDueAt });
    }
  })();
  return result;
}

/**
 * Resume what the same selector would pause: the paused plain reminders that wake a rig's seats or one seat. Any other
 * matching paused job (a recovery, delivery or queue job paused by its id) is listed as still paused; resume it by id.
 */
export function resumeBySelector(
  db: Database.Database,
  jobs: WatchdogJobsRepository,
  body: unknown,
  now: () => Date = () => new Date(),
): WatchdogResumeSelectorResult {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new WatchdogJobsError("selector_invalid", "body must be a JSON object");
  }
  const extra = Object.keys(body).filter((key) => key !== "rig" && key !== "session");
  if (extra.length > 0) throw new WatchdogJobsError("field_unknown", `${extra.join(", ")} cannot be set on a resume`, { fields: extra });
  const selector = parseSelector(body as Record<string, unknown>);
  const at = now();
  const result: WatchdogResumeSelectorResult = { selector, matched: 0, resumed: [], stillPaused: [] };
  db.transaction(() => {
    for (const job of jobs.listActive()) {
      const recipient = jobRecipient(job);
      if (!selects(selector, recipient) || job.pausedAt === null) continue;
      result.matched += 1;
      const own = selectorSkipReason(db, job, { ignorePaused: true });
      if (own !== null) {
        result.stillPaused.push({ jobId: job.jobId, policy: job.policy, recipient,
          reason: `${own.replace(/; rig watchdog pause .*$/, "")}; still paused. rig watchdog resume ${job.jobId} resumes it` });
        continue;
      }
      if (!jobs.resume(job.jobId, at.toISOString())) continue;
      result.resumed.push({ jobId: job.jobId, policy: job.policy, recipient, pausedAt: job.pausedAt,
        nextDueAt: projectedNextFire(jobs.getByIdOrThrow(job.jobId), at.getTime()).nextDueAt });
    }
  })();
  return result;
}
