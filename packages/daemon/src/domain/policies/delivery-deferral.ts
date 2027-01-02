// OPR.0.5.6.1 AM-F1 — the 30-minute away-escalation deferral as a DEFERRED
// DELIVERY on the EXISTING watchdog substrate (SQLite is the schedule; no
// third timer engine, no setInterval anywhere here). The deferral is recorded
// AS A TRANSITION on the row (the S01 transitions-are-the-state pattern), the
// job is a ONE-SHOT (terminal after its single fire — deliberately not the
// repeating periodic-reminder shape), and a daemon restart mid-window changes
// nothing: a fresh repository over the same DB sees the same armed job and the
// same fire-at arithmetic (AM-F1 tooth: exactly once at T+30, never zero,
// never two).
//
// #5234 — a person's permission-alert delay is the same one-shot deferral, of
// the minutes they chose, with one difference: it posts nothing if the seat's
// prompt was answered first. The ladder's own record decides that (an injected
// check), the delay's end is fixed when it's armed, and anything that can't be
// shown answered posts when it ends.

import type { QueueRepository } from "../queue-repository.js";
import type { WatchdogJobsRepository } from "../watchdog-jobs-repository.js";
import type { Policy, PolicyJob, PolicyEvaluation } from "./types.js";

export const DELIVERY_DEFERRAL_POLICY = "delivery-deferral";
export const DELIVERY_DEFERRAL_ARMED_PREFIX = "delivery-deferral-armed";
export const DELIVERY_DEFERRAL_FIRED_PREFIX = "delivery-deferral-fired";
/** #5234: a permission-alert delay that ended with nothing posted, because the prompt was answered first. */
export const DELIVERY_DEFERRAL_DROPPED_PREFIX = "delivery-deferral-dropped";
/** Recorded once when a deferral's schedule fields can't be parsed and it falls back to firing now. */
export const DELIVERY_DEFERRAL_SCHEDULE_UNREADABLE_PREFIX = "delivery-deferral-schedule-unreadable";
/** The deferral kind a person's permission-alert delay records in its spec and armed note. */
export const PERMISSION_ALERT_DELAY_KIND = "permission-alert-delay";
const PERMISSION_ALERT_ANSWERED_REASON = "permission-alert delay ended: the prompt was answered, so nothing was posted";
/** A delayed post that couldn't be dispatched, or whose receipt isn't seen yet, is tried again after a wait: first this
 *  many minutes, or the delay if that's longer; each wait after is twice the one before. No wait is longer than the max. */
const PERMISSION_ALERT_REDRIVE_MIN_MINUTES = 5;
const PERMISSION_ALERT_REDRIVE_MAX_MINUTES = 60;

/** When a delayed post's next try is due, from its end and the tries already on the row: the first at the end, each one
 *  after it the doubled wait later. Only recorded facts go in, so a restart works out the same time. */
function permissionAlertNextTryAt(fireAt: number, minutes: number, attempts: number): number {
  const maxMs = PERMISSION_ALERT_REDRIVE_MAX_MINUTES * 60_000;
  let waitMs = Math.min(Math.max(PERMISSION_ALERT_REDRIVE_MIN_MINUTES, minutes) * 60_000, maxMs);
  let at = fireAt;
  for (let i = 0; i < attempts; i++) {
    at += waitMs;
    waitMs = Math.min(waitMs * 2, maxMs);
  }
  return at;
}

/** Where a permission-alert delay stands (queue-wake-ladder.ts permissionAlertDelayState): answered posts nothing,
 *  confirming waits a little past the end for the ladder to close the alert, owed posts once the delay ends. */
export type PermissionAlertState = "answered" | "confirming" | "owed";
export interface PermissionAlertCheck {
  qitemId: string;
  jobId: string;
  /** The seat occupants whose prompts the alert carried when the delay began. */
  occupants: readonly string[];
  /** How far past the delay's end it is now; negative before it. */
  overdueMs: number;
}

export interface ArmDeliveryDeferralInput {
  jobsRepo: WatchdogJobsRepository;
  queueRepo: QueueRepository;
  qitemId: string;
  entityId: string;
  minutes: number;
  notificationKey?: string;
  /** #5234: this deferral is the person's permission-alert delay, for the prompts of these seat occupants. */
  permissionAlertDelay?: { occupants: readonly string[] };
  now?: Date;
}

interface DeferralContext {
  qitemId: string;
  entityId: string;
  minutes: number;
  armedAt: string | null;
  scheduleUnreadable: boolean;
  notificationKey: string;
  kind: string | null;
  occupants: string[];
}

/** Arm the one-shot deferral. Idempotent per notification key: an already-armed
 *  live deferral for the same episode is returned, never duplicated (the
 *  exactly-once half of AM-F3 — one delivery at T, never immediate-plus-deferred). */
export function armDeliveryDeferral(input: ArmDeliveryDeferralInput): { jobId: string } {
  const key = input.notificationKey ?? input.qitemId;
  const existing = input.jobsRepo.listActive().find(
    (j) => j.policy === DELIVERY_DEFERRAL_POLICY && j.specYaml.includes(`notificationKey: "${key}"`),
  );
  if (existing) return { jobId: existing.jobId };

  const delay = input.permissionAlertDelay;
  const armedAt = (input.now ?? new Date()).toISOString();
  const specYaml = [
    "context:",
    `  qitemId: "${input.qitemId}"`,
    `  entityId: "${input.entityId}"`,
    `  minutes: ${input.minutes}`,
    `  armedAt: "${armedAt}"`,
    `  notificationKey: "${key}"`,
    ...(delay ? [
      `  kind: "${PERMISSION_ALERT_DELAY_KIND}"`,
      `  occupants: "${delay.occupants.map((o) => encodeURIComponent(o)).join(",")}"`,
    ] : []),
  ].join("\n");
  // Work out the end before registering, so a delay too long to be a date throws here and leaves no job that can never end.
  const fireAt = new Date(Date.parse(armedAt) + input.minutes * 60_000).toISOString();
  const job = input.jobsRepo.register({
    policy: DELIVERY_DEFERRAL_POLICY,
    specYaml,
    targetSession: `${input.entityId}@external`,
    // A permission-alert delay is checked every minute, so an answer ends it early and its end is kept to the minute.
    intervalSeconds: delay ? 60 : Math.max(60, input.minutes * 60),
    registeredBySession: "daemon@kernel",
  });
  // Transitions ARE the state: the deferral is readable off the row after any restart.
  input.queueRepo.update({
    qitemId: input.qitemId,
    actorSession: "daemon@kernel",
    transitionNote: [
      DELIVERY_DEFERRAL_ARMED_PREFIX,
      `job_id=${job.jobId}`,
      `fire_at=${fireAt}`,
      `notification_key=${key}`,
      `who=${input.entityId}`,
      ...(delay ? [`kind=${PERMISSION_ALERT_DELAY_KIND}`] : []),
    ].join(" "),
  });
  return { jobId: job.jobId };
}

/** What a fire's delivery is for: a permission-alert delay's post goes to the person it was armed for, at the loudness
 *  their settings decide when it posts. */
export interface DeferralFireOptions {
  permissionAlertDelay?: { person: string };
}

export interface FireDeliveryDeferralInput {
  jobsRepo: WatchdogJobsRepository;
  queueRepo: QueueRepository;
  jobId: string;
  /** R1 B-3: the EPISODE key rides the fire so the Slice 14 receipt lands
   *  current-episode-exact — never the bare-qitemId fallback. */
  deliverInterrupt: (qitemId: string, notificationKey: string, opts?: DeferralFireOptions) => Promise<{ ok: boolean }>;
  /** #5234: whether a permission-alert delay's prompt was answered. Absent or throwing, the post is owed. */
  permissionAlertState?: (check: PermissionAlertCheck) => PermissionAlertState;
  now?: Date;
}

function decodeOccupant(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function parseContext(specYaml: string): DeferralContext | null {
  const grab = (k: string): string | null => {
    const m = specYaml.match(new RegExp(`${k}:\\s*"?([^"\\n]+)"?`));
    return m ? m[1]! : null;
  };
  const qitemId = grab("qitemId");
  const entityId = grab("entityId");
  const notificationKey = grab("notificationKey");
  if (!qitemId || !entityId || !notificationKey) return null;

  const minutesText = grab("minutes")?.trim() ?? "";
  const parsedMinutes = minutesText ? Number(minutesText) : Number.NaN;
  const armedAt = grab("armedAt");
  const armedAtMs = armedAt ? Date.parse(armedAt) : Number.NaN;
  const fireAtMs = armedAtMs + parsedMinutes * 60_000;
  const scheduleUnreadable = !Number.isFinite(parsedMinutes)
    || !Number.isFinite(armedAtMs)
    || !Number.isFinite(new Date(fireAtMs).getTime());
  const occupants = (grab("occupants") ?? "").split(",").filter(Boolean).map(decodeOccupant);
  return {
    qitemId,
    entityId,
    minutes: scheduleUnreadable ? 0 : parsedMinutes,
    armedAt: scheduleUnreadable ? null : armedAt,
    scheduleUnreadable,
    notificationKey,
    kind: grab("kind"),
    occupants,
  };
}

function recordedUnreadableDueAt(notes: readonly string[], prefix: string): number | null {
  const note = notes.find((n) => n.startsWith(prefix));
  if (!note) return null;
  const dueToken = note.split(/\s+/).find((part) => part.startsWith("due_at="))?.slice("due_at=".length);
  const parsed = dueToken ? Date.parse(dueToken) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

/** Fire the deferral iff due — v3 (dual-rebind repair, R1 76a8cfd1 + R2
 *  003f4786): the LOCKED contract is exactly-once at T+30, never zero, never
 *  two. The job stays ACTIVE (the redrive) until the episode's own posted
 *  receipt is OBSERVED on the row; only that observation writes the fired
 *  transition and the terminal state. Delivery rides a durable episode-stable
 *  decision id (`deferral:<key>`), so a replayed pending decision and a
 *  re-dispatch converge on one post; a death anywhere before the receipt
 *  leaves the ACTIVE job to redrive after reconstruction.
 *
 *  #5234: a permission-alert delay is checked at every evaluation. Answered before any dispatch, it ends with a dropped
 *  record and nothing posted. Otherwise it posts once its end passes, as above, and each dispatch it makes is numbered on
 *  the row (`attempt=N`), with a failed one recorded as such and tried again after a wait that doubles each time, up to
 *  an hour. */
export async function fireDeliveryDeferralIfDue(input: FireDeliveryDeferralInput): Promise<{ fired: boolean; dropped?: boolean; permissionAlertDelay?: boolean }> {
  const job = input.jobsRepo.getById(input.jobId);
  if (!job || job.state !== "active") return { fired: false };
  const ctx = parseContext(job.specYaml);
  if (!ctx) {
    input.jobsRepo.markTerminal(input.jobId, "delivery-deferral spec unparseable (fail closed, loudly terminal)");
    return { fired: false };
  }
  const now = input.now ?? new Date();
  const delay = ctx.kind === PERMISSION_ALERT_DELAY_KIND;
  let fireAt = ctx.scheduleUnreadable ? now.getTime() : Date.parse(ctx.armedAt!) + ctx.minutes * 60_000;
  if (!delay && !ctx.scheduleUnreadable && now.getTime() < fireAt) return { fired: false };

  const transitions = input.queueRepo.listTransitions(ctx.qitemId);
  const notes = transitions.map((t) => t.transitionNote ?? "");
  // The episode's receipt is the ONLY completion evidence: observe -> fired -> terminal. A permission-alert delay also
  // ends on a relay connector's accepted receipt, as the ladder's rung does, so a person reached by relay isn't retried.
  const receipted = notes.some((n) =>
    (n.startsWith("slack-owner-notification-posted ") || (delay && n.startsWith("relay-owner-notification-accepted ")))
    && n.split(/\s+/).includes(`notification_key=${ctx.notificationKey}`));
  if (receipted) {
    if (!notes.some((n) => n.startsWith(DELIVERY_DEFERRAL_FIRED_PREFIX))) {
      input.queueRepo.update({
        qitemId: ctx.qitemId,
        actorSession: "daemon@kernel",
        transitionNote: [
          DELIVERY_DEFERRAL_FIRED_PREFIX,
          `job_id=${input.jobId}`,
          `notification_key=${ctx.notificationKey}`,
          `who=${ctx.entityId}`,
        ].join(" "),
      });
    }
    input.jobsRepo.markTerminal(input.jobId, "delivery-deferral fired (receipt observed)");
    return { fired: true };
  }

  if (ctx.scheduleUnreadable) {
    const scheduleNotePrefix = `${DELIVERY_DEFERRAL_SCHEDULE_UNREADABLE_PREFIX} job_id=${input.jobId} `;
    const recordedDueAt = recordedUnreadableDueAt(notes, scheduleNotePrefix);
    if (recordedDueAt !== null) {
      fireAt = recordedDueAt;
    } else if (!notes.some((n) => n.startsWith(scheduleNotePrefix))) {
      // Anchor due_at on the row once so retries (5-minute minimum on permission-alert delays) stay deterministic across ticks and restarts.
      input.queueRepo.update({
        qitemId: ctx.qitemId,
        actorSession: "daemon@kernel",
        transitionNote: [
          DELIVERY_DEFERRAL_SCHEDULE_UNREADABLE_PREFIX,
          `job_id=${input.jobId}`,
          `notification_key=${ctx.notificationKey}`,
          `due_at=${now.toISOString()}`,
        ].join(" "),
      });
    }
  }

  if (delay) return fireDelayedPermissionAlert(input, ctx, transitions, now, fireAt);

  // Distinct PENDING state (never terminal, never posted): the dispatch attempt
  // is on the record while the job redrives.
  if (!notes.some((n) => n.startsWith("delivery-deferral-dispatching"))) {
    input.queueRepo.update({
      qitemId: ctx.qitemId,
      actorSession: "daemon@kernel",
      transitionNote: `delivery-deferral-dispatching job_id=${input.jobId} notification_key=${ctx.notificationKey}`,
    });
  }
  try {
    const delivery = await input.deliverInterrupt(ctx.qitemId, ctx.notificationKey);
    if (!delivery.ok) {
      input.queueRepo.update({
        qitemId: ctx.qitemId,
        actorSession: "daemon@kernel",
        transitionNote: `delivery-deferral-attempt-failed job_id=${input.jobId} notification_key=${ctx.notificationKey}`,
      });
    }
  } catch (e) {
    // A death/throw mid-delivery: the job stays ACTIVE — reconstruction redrives.
    input.queueRepo.update({
      qitemId: ctx.qitemId,
      actorSession: "daemon@kernel",
      transitionNote: `delivery-deferral-attempt-failed job_id=${input.jobId} notification_key=${ctx.notificationKey} error=${(e as Error).message.slice(0, 120)}`,
    });
  }
  return { fired: false };
}

/** The #5234 leg of a fire: a person's permission-alert delay, with no receipt yet. */
async function fireDelayedPermissionAlert(
  input: FireDeliveryDeferralInput,
  ctx: DeferralContext,
  transitions: ReadonlyArray<{ transitionNote?: string | null }>,
  now: Date,
  fireAt: number,
): Promise<{ fired: boolean; dropped?: boolean; permissionAlertDelay: true }> {
  const dispatching = `delivery-deferral-dispatching job_id=${input.jobId} `;
  const attempts = transitions.filter((t) => (t.transitionNote ?? "").startsWith(dispatching)).length;
  // A dispatch the gateway refused left nothing to deliver; one that went in, or threw, may be on its way.
  const refused = transitions.filter((t) => {
    const note = t.transitionNote ?? "";
    return note.startsWith(`delivery-deferral-attempt-failed job_id=${input.jobId} `) && !note.includes(" error=");
  }).length;
  const sent = attempts > refused;
  let state: PermissionAlertState = "owed";
  try {
    state = input.permissionAlertState?.({ qitemId: ctx.qitemId, jobId: input.jobId, occupants: ctx.occupants, overdueMs: now.getTime() - fireAt }) ?? "owed";
  } catch {
    state = "owed";
  }
  // Answered before anything was sent: nothing posts. Once a post may be on its way, it isn't recalled.
  if (state === "answered" && !sent) {
    input.queueRepo.update({
      qitemId: ctx.qitemId,
      actorSession: "daemon@kernel",
      transitionNote: [
        DELIVERY_DEFERRAL_DROPPED_PREFIX,
        `job_id=${input.jobId}`,
        `notification_key=${ctx.notificationKey}`,
        `who=${ctx.entityId}`,
        "reason=prompt-answered",
      ].join(" "),
    });
    input.jobsRepo.markTerminal(input.jobId, PERMISSION_ALERT_ANSWERED_REASON);
    return { fired: false, dropped: true, permissionAlertDelay: true };
  }
  if (now.getTime() < fireAt || (state === "confirming" && !sent)) return { fired: false, permissionAlertDelay: true };
  // One dispatch per try, each wait between them twice the one before up to an hour, counted from the delay's end: the
  // same decision id each time, so a recorded post stops a repeat (not exactly-once: see slack/outbound-driver.ts), and
  // a failure is on the row each time it happens. It never gives up while no post is recorded.
  if (now.getTime() < permissionAlertNextTryAt(fireAt, ctx.minutes, attempts)) return { fired: false, permissionAlertDelay: true };
  const attempt = attempts + 1;
  input.queueRepo.update({
    qitemId: ctx.qitemId,
    actorSession: "daemon@kernel",
    transitionNote: `${dispatching}notification_key=${ctx.notificationKey} attempt=${attempt}`,
  });
  const failed = (detail: string) => input.queueRepo.update({
    qitemId: ctx.qitemId,
    actorSession: "daemon@kernel",
    transitionNote: `delivery-deferral-attempt-failed job_id=${input.jobId} notification_key=${ctx.notificationKey} attempt=${attempt}${detail}`,
  });
  try {
    const delivery = await input.deliverInterrupt(ctx.qitemId, ctx.notificationKey, { permissionAlertDelay: { person: `${ctx.entityId}@external` } });
    if (!delivery.ok) failed("");
  } catch (e) {
    failed(` error=${(e as Error).message.slice(0, 120)}`);
  }
  return { fired: false, permissionAlertDelay: true };
}

/** Watchdog-engine policy wrapper (additionalPolicies injection, the
 *  parked-owner-consumer wiring precedent). The engine's scheduler cadence
 *  drives evaluation; the due arithmetic above owns the timing. */
export function makeDeliveryDeferralPolicy(deps: {
  jobsRepo: WatchdogJobsRepository;
  queueRepo: QueueRepository;
  deliverInterrupt: (qitemId: string, notificationKey: string, opts?: DeferralFireOptions) => Promise<{ ok: boolean }>;
  permissionAlertState?: (check: PermissionAlertCheck) => PermissionAlertState;
}): Policy {
  return {
    name: DELIVERY_DEFERRAL_POLICY,
    async evaluate(job: PolicyJob): Promise<PolicyEvaluation> {
      const { fired, dropped, permissionAlertDelay } = await fireDeliveryDeferralIfDue({
        jobsRepo: deps.jobsRepo,
        queueRepo: deps.queueRepo,
        jobId: job.jobId,
        deliverInterrupt: deps.deliverInterrupt,
        ...(deps.permissionAlertState ? { permissionAlertState: deps.permissionAlertState } : {}),
      });
      if (fired) return { action: "terminal", reason: "delivery-deferral fired" };
      if (dropped) return { action: "terminal", reason: PERMISSION_ALERT_ANSWERED_REASON };
      // A permission-alert delay is checked every minute: its waits are quiet, as other once-a-minute waits are.
      return { action: "skip", reason: permissionAlertDelay ? "not_due" : "not due" };
    },
  } as Policy;
}
