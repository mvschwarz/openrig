import { createHash } from "node:crypto";
import { parse as parseYaml } from "yaml";
import type { EventBus } from "./event-bus.js";
import type { readSendOutcome } from "./connection-contract.js";
import type { Policy, PolicyEvaluation, PolicyJob } from "./policies/types.js";
import { artifactPoolReadyPolicy } from "./policies/artifact-pool-ready.js";
import { edgeArtifactRequiredPolicy } from "./policies/edge-artifact-required.js";
import { periodicReminderPolicy } from "./policies/periodic-reminder.js";
import { contextUsageThresholdPolicy } from "./policies/context-usage-threshold.js";
import { PARK_WAKE_GUIDANCE, parkContinuationPreview, withContinuationPreview } from "./park-wake-text.js";
import { isRefusedInteractive, PARKED_OWNER_POLICY_NAME } from "./policies/parked-owner-consumer.js";
import {
  isGeneratedContinuityWatch,
  sameSpecApartFromRecipient,
  WatchdogJobsError,
  type WatchdogJob,
  type WatchdogJobsRepository,
} from "./watchdog-jobs-repository.js";
import { isQueueOnlyDeliveryCode, type QueueOnlyDeliveryCode, type WatchdogHistoryEntry, type WatchdogHistoryLog } from "./watchdog-history-log.js";
import { resolveWakeRetryIntervalSeconds } from "./queue-wake-ladder.js";
import type { CompactionCondition } from "./compaction-observations.js";
import { isQueueWait } from "./queue-wait-backoff.js";

/**
 * Watchdog policy engine (PL-004 Phase C R1).
 *
 * Owns the per-evaluation state machine that mirrors POC engine
 * `lib/engine.mjs`:
 *   1. Resolve policy by name from registry. Unknown policy → terminal.
 *   2. Parse spec_yaml into top-level `target:` + top-level `message?:` +
 *      nested `context:` block, then build a PolicyJob with the
 *      resolved target object (falls back to registered targetSession
 *      when spec lacks an explicit `target:`).
 *   3. Dispatch policy.evaluate(policyJob).
 *   4. Action handling:
 *      - skip: clear actionable=false; record history + emit event
 *        ONLY if reason is "loud" (not in QUIET_SKIP_REASONS).
 *      - send: enforce active-wake throttle. If state.actionable was
 *        already true AND active_wake_interval_seconds is set AND not
 *        elapsed since last_fire_at → emit/record `active_wake_not_due`
 *        (quiet skip per POC). Otherwise call delivery, record history
 *        with sent outcome, emit evaluation_fired, set actionable=true.
 *      - terminal: mark job terminal, record history, emit terminal.
 *
 * `not_due` polls are filtered upstream by the scheduler and never
 * reach this engine.
 */

export interface DeliveryRequest {
  targetSession: string;
  message: string;
  continuityAction?: {
    type: "create-cutover-baton";
    jobId: string;
    occupantGeneration: string;
    /** Set for count and floor watches: the launch the action belongs to (see ContinuityCutoverAction). */
    launchKey?: string;
    sourceSession: string;
    destination: string;
    body: string;
  };
  /** Re-read the recipient after any delivery-side wait, immediately before queue-only or terminal input begins. */
  refreshTarget?: () => string | null;
  /** Internal synchronous receipt writer, invoked inside the queue effect's transaction. */
  recordQueueDelivery?: (delivery: { code: QueueOnlyDeliveryCode; targetSession: string; queuedQitemId?: string }) => void;
}

export interface DeliveryOutcome {
  status: "ok" | "failed" | "retained";
  /** Typed admission refusal, kept independently of human-readable error text. On an `ok` at a queue-only seat, what
   *  the reminder became instead of typed input (watchdog-history-log.ts, #3076). */
  code?: "retained_quota_full" | "terminal_seat" | QueueOnlyDeliveryCode;
  /** With `queued_as_row` or `noted_on_queued_row`: the queue row the reminder became, or was noted on. */
  queuedQitemId?: string;
  outboxIds?: string[];
  /** The existing transport's actual input boundary; failure never means no input by itself. */
  inputPhase?: "not_reached" | "attempted" | "written";
  error?: string;
  /** Structured continuity custody was durably created or identified. */
  continuityActionCompleted?: boolean;
  /** The text reported by a delivery implementation, without its scheduler header. */
  sentMessage?: string;
  /** Durable custody of this scheduled occurrence, separate from its recurrence. */
  occurrenceTracked?: boolean;
  sent?: boolean;
  /** Failed occurrence is finished; a recurring job can start its next normal cycle. */
  occurrenceComplete?: boolean;
  /** The occurrence's duty was done elsewhere, as an operator recorded: complete and accounted once, never a delivery. */
  fulfilledElsewhere?: boolean;
  /** A retained receipt or retry time was checked; no new input attempt happened. */
  deferred?: boolean;
  reconciled?: boolean;
  transportReason?: string;
  retryAt?: string;
  nextAction?: string;
  terminalReason?: string;
  /** The recipient actually used after the dispatch re-check. */
  targetSession?: string;
  /** The transport's own attempt id on the send's delivery evidence, so the wake attempt's record names it. */
  transportAttemptId?: string;
  /** A seat move changed the recipient before any input (#4420): nothing was written, and the occurrence is still owed
   *  to the current recipient without spending an attempt. */
  recipientChanged?: boolean;
  /** The recipient couldn't be resolved before any input (#4420): the job is gone or no longer active, its policy, spec
   *  or occupant changed, or its seat's delivery drains. Nothing was written, and the occurrence stays owed without
   *  spending an attempt. */
  recipientUnresolved?: boolean;
  memberOutcomes?: Record<string, DeliveryOutcome>;
  /** What the attempt's own send result says happened, in the shared words (member-connection.v1); `ok` beside it is
   *  the status, not the fact, so `ok` with `unknown` is unknown. Absent where no send result was read (an exception, or a
   *  reconciled receipt): that's no claim of delivery or verification. */
  fact?: ReturnType<typeof readSendOutcome>;
  /** A scheduled duty's occurrence, for its person's notice (watchdog-missed-duty.ts): `owed` while it's kept owed for the
   *  rest of its service day after its regular tries, `missed` when it ended without reaching the seat, and `delivered`
   *  whenever one reached it, which closes an open notice. Its receipt keeps it owed until a notice records it, so a report
   *  that didn't land is completed later (missedDutyNoticeRetry). */
  missedDuty?: MissedDutyPhase;
  /** The occurrence's own due time, recorded as the job's evaluation time when it finishes after its first try, so the
   *  next regular occurrence keeps the service's schedule instead of moving to the late finish. */
  scheduleAnchor?: string;
}

export interface MissedDutyPhase {
  occurrenceId: string;
  phase: "owed" | "delivered" | "missed";
  dueAt: string;
  owedUntil: string;
  /** How often it's tried until then. */
  retryEverySeconds: number;
  /** Why its tries didn't reach the seat, as the transport said. */
  reason?: string;
  /** For `delivered`: it missed its regular tries first, so the person is told about it once even if nothing was open. */
  late?: boolean;
  /** For `missed`: its last try may have typed it into the seat (that input is unconfirmed), so it isn't "nothing typed". */
  unconfirmed?: boolean;
  /** When this happened (the try that reached the seat, or the occurrence's end). A report told later says this time. */
  at?: string;
}

export interface WatchdogDeliverySource {
  occurrenceId?: string;
  jobId: string;
  policy: string;
  /** The occurrence id that names this wake's row at a queue-only seat, when it differs from `occurrenceId` (the artifact
   *  policies keep main's message-based id there, #4420). */
  queueRowOccurrenceId?: string;
  /** A digest's members, when one send carries several reminders: each job and the occurrence it was due for. */
  members?: Array<{ jobId: string; occurrenceId: string }>;
  /** A digest's parked rows, one per member's park timer. A queue-only seat gets the digest as a note on each. */
  parkedRows?: Array<{ jobId: string; qitemId: string }>;
  /** Current recipient(s) for the move-eligible recipient policies; null means do not start an obsolete send. */
  resolveTarget?: () => string | null;
}

/** The status a delivery is recorded under: at a queue-only seat, what the reminder became, never a typed `ok`. */
/** The history's skip reason for an occurrence an operator recorded as fulfilled elsewhere (no reminder delivered). */
export const OCCURRENCE_FULFILLED_ELSEWHERE = "occurrence_fulfilled_elsewhere";

export function deliveryStatusLabel(delivery: Pick<DeliveryOutcome, "status" | "code">): string {
  return delivery.status === "ok" && isQueueOnlyDeliveryCode(delivery.code) ? delivery.code : delivery.status;
}

export type DeliveryFn = ((
  req: DeliveryRequest,
  source: WatchdogDeliverySource,
) => Promise<DeliveryOutcome>) & {
  /** Resolve existing occurrence custody before grouping it with new reminders. */
  reconcile?: (source: WatchdogDeliverySource) => DeliveryOutcome | null;
};

export function formatWatchdogDeliveryMessage(
  source: WatchdogDeliverySource,
  message: string,
): string {
  if (source.members) {
    return `[OpenRig watchdog scheduler · policy: ${source.policy} · ${source.members.length} jobs · digest: ${source.jobId}]\n${message}`;
  }
  return `[OpenRig watchdog scheduler · policy: ${source.policy} · job: ${source.jobId}]\n${message}`;
}

export interface PolicyContextParser {
  /**
   * Parse the operator-supplied spec_yaml into the structured fields the
   * engine needs. Returns the top-level `target` (object), top-level
   * `message` (string), and the `context:` block (Record).
   */
  (specYaml: string): {
    target: { session: string } | null;
    message: string | null;
    context: Record<string, unknown>;
  };
}

interface WatchdogPolicyEngineDeps {
  /** Opt-in per-rig maintenance: leave held jobs due, before evaluation and accounting. */
  deliveryDeferred?: (jobId: string, targetSession: string) => boolean;
  jobsRepo: WatchdogJobsRepository;
  historyLog: WatchdogHistoryLog;
  eventBus: EventBus;
  deliver: DeliveryFn;
  parseSpec?: PolicyContextParser;
  now?: () => Date;
  /**
   * PL-004 Phase D extension point (orch-ratified per slice IMPL):
   * additional policies to register alongside the Phase C built-in
   * three. Used to register `workflow-keepalive` (which depends on
   * the Phase D workflow_instances DB and so must be constructed at
   * daemon startup with a db handle injected).
   */
  additionalPolicies?: Policy[];
  /**
   * (i-c) FIRE-TIME target-generation gate. Resolve a target session's LIVE occupant-generation (P12
   * `occupant_tenures`) so a GENERATION-bound wake (job.targetGeneration set) can be refused when the
   * target has been handed over to a different generation since the job was armed. Absent → gate off
   * (jobs fire unchanged). A null return = UNKNOWN → fail-open unless separate recorded mismatch evidence exists: the protective act is
   * SKIPPING, so an unknown target-generation must never skip a legitimate wake (note-2 inversion).
   * Also rechecks a policy's sampled target.occupantGeneration at input: a known selection must still match;
   * unreadable identity leaves that attempt unsent so a fresh evaluation can select the current occupant.
   */
  resolveTargetGeneration?: (sessionName: string) => string | null;
  /** Historical mismatch evidence for generation-bound jobs when current identity is unknown; never occupant credit. */
  resolveLastRecordedTargetGeneration?: (sessionName: string) => string | null;
  /** Whether an unarchived node carries this name or the generation resolver selects a node, archived included. When resolveTargetGeneration is
   *  unknown, a carried name is unresolved (a context watch skips and measures again); one carried by
   *  nothing is a seat that's gone (the watch ends). Absent → gone, as before. */
  targetNameCarried?: (sessionName: string) => boolean;
  /**
   * Issue #1180 — the target seat's latest context-usage sample under its live
   * occupant generation (generation-guarded by the jobs repository). Null = no
   * usable sample; token/percent context jobs then tell their target once instead of firing.
   */
  resolveContextUsage?: (
    sessionName: string,
    occupantGeneration: string | null,
  ) => {
    usedTokens: number | null;
    usedPercentage: number | null;
    contextWindowSize: number | null;
    sampledAt: string | null;
    fresh: boolean;
  } | null;
  /**
   * Issue #4219 — the seat's compaction reading for a count or floor job: its current occupant's own compactions since
   * launch, with the as-of of the reading, from the cached reader. Null = none available (a job says so once, and never fires).
   */
  resolveCompactionReading?: (sessionName: string) => CompactionCondition | null;
  /** Last defense before transport for persisted jobs whose owning domain can
   *  prove they are no longer actionable. A reason terminals the job without
   *  delivering; null preserves the existing send path. */
  resolvePreDeliveryTerminalReason?: (input: { jobId: string }) => string | null;
  /** A due timer whose owning domain fires it with no recipient (a usage-limit blocker's expiry, #3704): the hook
   *  performs the fire and returns the job's terminal reason, and nothing is sent. Null keeps the send path. */
  fireWithoutDelivery?: (input: { jobId: string }) => string | null;
  /** Queue-side observer for a wake attempt. It appends resume evidence to
   *  every HELD row armed to this job; delivery outcome is preserved. */
  resolveQueueWait?: (input: { jobId: string }) => PolicyEvaluation | null | undefined;
  /** At a queue-only seat (#3076): `queuedQitemId`, the row the reminder became or was noted on, and `targetSession`,
   *  the seat whose parked rows the delivery itself already noted. */
  onWakeAttempt?: (attempt: { jobId: string; deliveryStatus: string; retryAt?: string; queuedQitemId?: string; targetSession?: string }) => void;
  /** A scheduled duty's missed occurrence (`DeliveryOutcome.missedDuty`), with the reminder's seat, who registered it and
   *  what it says, for the person's notice. Called after the wake's accounting commits: the notice is the person's own
   *  row, with its own wake, and never part of that transaction. */
  onMissedDuty?: (input: { jobId: string; duty: MissedDutyPhase; seat: string; registeredBy?: string; message?: string }) => void;
  /** The parked row a due reminder is about, when it may share one message with other reminders due for the same
   *  seat in the same scheduler pass. Null, or absent, keeps the reminder's own send. */
  resolveDigestEntry?: (input: { jobId: string; message: string }) => ParkReminderEntry | null;
  /** Seconds between tries to record a delivered wake whose recording failed (#3479). Absent → the wake retry
   *  interval setting, as the watchdog's delivery receipts use it. */
  accountingRetryIntervalSeconds?: () => number;
}

/** The parked row an ordinary park reminder is about, with the current park's recorded continuation for its preview. */
export interface ParkReminderEntry {
  qitemId: string;
  summary: string | null;
  continuation?: string | null;
}

/** A due reminder whose send waits for the end of its scheduler pass, so reminders for one seat go as one message. */
interface HeldReminder {
  job: WatchdogJob;
  outcome: Extract<PolicyEvaluation, { action: "send" }>;
  evaluatedAt: string;
  occurrenceId: string;
  entry: ParkReminderEntry;
}

/** The reminders held during one scheduler pass; `deliverHeldReminders` sends them when the pass ends. */
export interface ReminderPass {
  held: HeldReminder[];
}

const PHASE_C_BUILTIN_POLICIES: ReadonlyArray<Policy> = [
  periodicReminderPolicy,
  artifactPoolReadyPolicy,
  edgeArtifactRequiredPolicy,
  contextUsageThresholdPolicy,
];

/**
 * Quiet skip reasons — POC `shouldAppendHistory` (engine.mjs:99-112)
 * suppresses these from history. Same set must NOT emit watchdog.*
 * events for parity with POC SSE behavior; agents never see scheduler
 * polls just because the pool was empty or the wake throttle was active.
 */
const QUIET_SKIP_REASONS = new Set<string>([
  "not_due",
  // An idle lead notice job's pass with nothing new to tell (no idle seat past its threshold, or each already told).
  "idle_lead_nothing_new",
  // Quiet hours: the window's release job while quiet is still on. Nothing changed, so no history row or event per minute.
  "quiet_hours_still_on",
  // A person's mode before its scheduled end (mode-scheduled-end): the same, for every minute it waits.
  "mode_end_not_yet",
  "queue_wait_already_presented",
  "queue_wait_owner_working",
  "workflow_healthy_deadline_gated",
  "workflow_recovery_owns_notice",
  "workflow_deadline_already_presented",
  "no_actionable_artifacts",
  "no_missing_edge_artifacts",
  "active_wake_not_due",
  "context_usage_below_threshold",
  // A count or floor watch whose floor is not known yet: nothing changed since the last scan, so no history row per interval.
  "compaction_floor_not_known",
  "compaction_floor_newer_unresolved",
  "threshold_receipt_stable",
  // A context watch that already told its target it can't read the sample, and still can't: told once, not every scan.
  "context_sample_unreadable_notified",
  // OPR.0.4.3.16 idle-gate-qitem routine no-ops — analogues of
  // no_actionable_artifacts. Suppressed from history/SSE so a per-second
  // scan does not spam when there is simply nothing to wake about. The
  // audited signal is the WAKE (fired) path.
  "no_pending_gate",
  "seat_active",
  // OPR.0.5.8.1 S2 — the gated condition has not materially changed since the
  // wake that was already delivered for it. Quiet for the same reason as its
  // siblings: a 60s scan must not write a history row every minute. The
  // suppression stays derivable without one — the row itself remains visible in
  // the held/escalations views (this suppresses the WAKE, never the record),
  // and the job carries `last_fired_condition`, the exact condition it fired
  // for. Adding this string changes no throttle semantics and no other policy
  // emits it.
  "gate_condition_unchanged",
  // #3076: a queue-only seat's pending gate row (idle-gate-qitem) or open rows (parked-owner consumer) are its own
  // reminder; the hold is recorded once, not every scan.
  "queue_only_seat_unchanged",
  // #5289: an idle seat whose only work waits on another open task already received its one reminder for that wait;
  // mixed quiet skips across seats stay quiet too.
  "dependency_wait_unchanged",
  "all-parked-owners-quiet",
  // OPR.0.5.6.24 — the parked-owner consumer's clean-scan no-op: nothing
  // parked, nothing closed, nothing deferred. Suppressed so a routine rig
  // scan writes no history (the loud, audited signals are the SENT wake,
  // episode-ended, and all-parked-owners-deferred).
  "no-parked-owner",
  // #3315 — every parked owner sits on a tmux server the daemon cannot reach. The loss is recorded once
  // (tmux.server_gone); a history row per scan for as long as it lasts is the volume the issue measured.
  "terminal-server-unreachable",
  // OPR.0.4.3.16 rev1-r1 fixback (advisor ruling 2026-07-03): seat_needs_input
  // and activity_stale_unknown are the COMMON recurring states for this
  // policy's own target scenario — a gate qitem pending on a seat that has
  // gone stale/needs-input. Such a seat never becomes fresh-idle, so it never
  // hits the send throttle; left LOUD it emitted one history row + one SSE per
  // scan, UNBOUNDED, for as long as the gate stayed pending — contradicting the
  // slice's bounded/no-spam ACs (BR6/AC2). Quiet here suppresses the per-scan
  // history+SSE for these routine unwakeable states while the WAKE (send) path
  // — the signal operators actually need — stays LOUD/audited. Stuck-seat
  // visibility is served on-demand (pending gate qitems mapped to unwakeable
  // seats), NOT via a per-scan log.
  "seat_needs_input",
  "activity_stale_unknown",
]);

/** A job's quiet decisions since this daemon started (#3643): how many, by reason, and the last one. Kept in memory
 *  only, so `since` says when counting began. It counts evaluations, not loud outcomes, and on its own it says nothing
 *  about the scheduler's cadence or health. */
export interface WatchdogQuietCount {
  since: string;
  total: number;
  byReason: Record<string, number>;
  lastReason: string | null;
}

export interface EvaluationResult {
  job: WatchdogJob;
  outcome: PolicyEvaluation | { action: "skip"; reason: "active_wake_not_due" };
  history: WatchdogHistoryEntry | null;
  delivery: DeliveryOutcome | null;
  /** True if this evaluation produced a history record + event. */
  meaningful: boolean;
}

export class WatchdogPolicyEngine {
  private readonly jobsRepo: WatchdogJobsRepository;
  private readonly historyLog: WatchdogHistoryLog;
  private readonly eventBus: EventBus;
  private readonly deliver: DeliveryFn;
  private readonly parseSpec: PolicyContextParser;
  private readonly now: () => Date;
  private readonly deliveryDeferred?: WatchdogPolicyEngineDeps["deliveryDeferred"];
  private readonly policies: Map<string, Policy>;
  private readonly resolveTargetGeneration?: (sessionName: string) => string | null;
  private readonly resolveLastRecordedTargetGeneration?: WatchdogPolicyEngineDeps["resolveLastRecordedTargetGeneration"];
  private readonly targetNameCarried?: (sessionName: string) => boolean;
  private readonly resolveContextUsage?: WatchdogPolicyEngineDeps["resolveContextUsage"];
  private readonly resolveCompactionReading?: WatchdogPolicyEngineDeps["resolveCompactionReading"];
  private readonly resolvePreDeliveryTerminalReason?: (input: { jobId: string }) => string | null;
  private readonly fireWithoutDelivery?: WatchdogPolicyEngineDeps["fireWithoutDelivery"];
  private readonly resolveQueueWait?: WatchdogPolicyEngineDeps["resolveQueueWait"];
  private readonly onWakeAttempt?: WatchdogPolicyEngineDeps["onWakeAttempt"];
  private readonly onMissedDuty?: WatchdogPolicyEngineDeps["onMissedDuty"];
  private readonly resolveDigestEntry?: WatchdogPolicyEngineDeps["resolveDigestEntry"];
  private readonly accountingRetryIntervalSeconds: () => number;
  /** Jobs whose delivered wake couldn't be recorded: consecutive failures, and when to try recording it again. In memory:
   *  a database that can't record the wake may not record this either, and a restart simply tries once more. */
  private readonly accountingBackoff = new Map<string, { failures: number; retryAtMs: number }>();
  /** #3643: the quiet decisions per job since this engine started. They write no history row or event. */
  private readonly quietCounts = new Map<string, { total: number; byReason: Record<string, number>; lastReason: string }>();
  private readonly quietSince: string;
  /** Jobs whose stored spec can't be read or used, with the spec it was found in. In memory, like the quiet counts: a
   *  restart reports each one once more. */
  private readonly invalidSpecs = new Map<string, WatchdogInvalidSpec & { specYaml: string }>();

  constructor(deps: WatchdogPolicyEngineDeps) {
    this.jobsRepo = deps.jobsRepo;
    this.historyLog = deps.historyLog;
    this.eventBus = deps.eventBus;
    this.deliver = deps.deliver;
    this.resolveTargetGeneration = deps.resolveTargetGeneration;
    this.resolveLastRecordedTargetGeneration = deps.resolveLastRecordedTargetGeneration;
    this.targetNameCarried = deps.targetNameCarried;
    this.resolveContextUsage = deps.resolveContextUsage;
    this.resolveCompactionReading = deps.resolveCompactionReading;
    this.resolvePreDeliveryTerminalReason = deps.resolvePreDeliveryTerminalReason;
    this.fireWithoutDelivery = deps.fireWithoutDelivery;
    this.onWakeAttempt = deps.onWakeAttempt;
    this.onMissedDuty = deps.onMissedDuty;
    this.resolveQueueWait = deps.resolveQueueWait;
    this.resolveDigestEntry = deps.resolveDigestEntry;
    this.parseSpec = deps.parseSpec ?? parseWatchdogSpec;
    this.now = deps.now ?? (() => new Date());
    this.quietSince = this.now().toISOString();
    this.deliveryDeferred = deps.deliveryDeferred;
    this.accountingRetryIntervalSeconds = deps.accountingRetryIntervalSeconds ?? resolveWakeRetryIntervalSeconds;
    this.policies = new Map();
    for (const p of PHASE_C_BUILTIN_POLICIES) this.policies.set(p.name, p);
    if (deps.additionalPolicies) {
      for (const p of deps.additionalPolicies) this.policies.set(p.name, p);
    }
  }

  resolvePolicy(name: string): Policy | undefined {
    return this.policies.get(name);
  }

  /** #3643: the job's quiet count since this engine started; a job with no quiet decision yet reads zero. */
  quietCount(jobId: string): WatchdogQuietCount {
    const count = this.quietCounts.get(jobId);
    return {
      since: this.quietSince,
      total: count?.total ?? 0,
      byReason: { ...count?.byReason },
      lastReason: count?.lastReason ?? null,
    };
  }

  /** Note that this job's stored spec failed to parse or evaluate. "new" the first time for this spec (the caller reports
   *  it), "known" after that, and null when the error isn't a spec problem. Nothing is stopped or changed: the scheduler
   *  passes over the job until its spec changes (invalidSpecPassOver). */
  noteInvalidSpec(job: Pick<WatchdogJob, "jobId" | "specYaml">, err: unknown): "new" | "known" | null {
    const problem = watchdogSpecProblem(err);
    if (!problem) return null;
    const known = this.invalidSpecs.get(job.jobId);
    if (known && known.specYaml === job.specYaml && known.code === problem.code && known.field === problem.field) {
      known.count += 1;
      return "known";
    }
    this.invalidSpecs.set(job.jobId, { ...problem, since: this.now().toISOString(), count: 1, specYaml: job.specYaml });
    return "new";
  }

  /** The job's spec problem, while its stored spec is still the one it was found in. */
  invalidSpec(job: Pick<WatchdogJob, "jobId" | "specYaml">): WatchdogInvalidSpec | null {
    const known = this.knownInvalidSpec(job);
    if (!known) return null;
    return { code: known.code, field: known.field, message: known.message, since: known.since, count: known.count };
  }

  /** Whether a scheduler pass can leave this job out, read from the in-memory record alone (a map lookup). Its stored spec
   *  is unchanged since it was found unusable, so an evaluation would fail the same way again.
   *  - "skip": its spec doesn't parse; only a changed spec can make it usable.
   *  - "check": its policy refused a spec that parsed. One thing its evaluation could still do needs no spec: it reached
   *    the owning domain's check and was retired once that domain proved it no longer actionable (a park timer whose every
   *    row was transferred). So before it's left out it gets that check (passOverInvalidSpec), which reads that domain, and
   *    the pass takes an event-loop turn first, as before an evaluation.
   *  - null: evaluate it. That's any job with no known problem or a changed spec, one whose last failure wasn't a spec
   *    problem, and one missing `target.session`, which the job's own target can supply. */
  invalidSpecPassOver(job: Pick<WatchdogJob, "jobId" | "specYaml">): "skip" | "check" | null {
    const known = this.knownInvalidSpec(job);
    if (!known || known.field === "target.session") return null;
    return known.code === "policy_spec_invalid" ? "check" : "skip";
  }

  /** Leave out a job invalidSpecPassOver named, counting the pass as one that found its problem, so list and status read
   *  as before. A "check" job whose owning domain proves it no longer actionable is retired instead, the way its
   *  evaluation would have retired it, but only while it's still active: a pass works from a list read before earlier
   *  jobs ran, and a job that ended meanwhile keeps its own ending. */
  passOverInvalidSpec(job: Pick<WatchdogJob, "jobId" | "specYaml" | "policy">): void {
    const known = this.knownInvalidSpec(job);
    if (!known) return;
    const reason = known.code === "policy_spec_invalid" ? this.resolvePreDeliveryTerminalReason?.({ jobId: job.jobId }) : null;
    if (reason) {
      // Clear only after retire returns; failures retain the diagnostic. A later pass retries only if the job remains active.
      if (this.jobsRepo.getById(job.jobId)?.state === "active") this.retire(job, reason, this.now().toISOString());
      this.invalidSpecs.delete(job.jobId);
      return;
    }
    known.count += 1;
  }

  private knownInvalidSpec(job: Pick<WatchdogJob, "jobId" | "specYaml">) {
    const known = this.invalidSpecs.get(job.jobId);
    return known && known.specYaml === job.specYaml ? known : null;
  }

  private countQuiet(jobId: string, reason: string): void {
    const count = this.quietCounts.get(jobId) ?? { total: 0, byReason: {}, lastReason: reason };
    count.total += 1;
    count.byReason[reason] = (count.byReason[reason] ?? 0) + 1;
    count.lastReason = reason;
    this.quietCounts.set(jobId, count);
  }

  private inactiveJobResult(jobId: string): EvaluationResult | null {
    const job = this.jobsRepo.getByIdOrThrow(jobId);
    if (job.state === "active" && job.pausedAt === null) return null;
    return {
      job,
      // #5132: a paused job is active but is left alone until it resumes, as a stopped one is.
      outcome: { action: "skip", reason: job.state === "active" ? "job_paused" : "job_not_active" },
      history: null,
      delivery: null,
      meaningful: false,
    };
  }

  private deferredJobResult(job: WatchdogJob, session = job.targetSession): EvaluationResult | null {
    if (!this.deliveryDeferred?.(job.jobId, session)) return null;
    return { job: this.jobsRepo.getById(job.jobId) ?? job,
      outcome: { action: "skip", reason: "rig_delivery_drain" }, history: null, delivery: null, meaningful: false };
  }

  /** Only recipient-only policies that a seat move may retarget receive a final recipient refresh. */
  private dispatchRecheckApplies(job: WatchdogJob): boolean {
    return job.policy === "artifact-pool-ready" || job.policy === "edge-artifact-required"
      || (job.policy === "periodic-reminder" && !isQueueWait(job.specYaml));
  }

  private targetGenerationMismatch(session: string, expected: string):
    { kind: "live"; generation: string } | { kind: "last-recorded"; generation: string } | null {
    const live = this.resolveTargetGeneration?.(session) ?? null;
    if (live !== null) return live === expected ? null : { kind: "live", generation: live };
    const recorded = this.resolveLastRecordedTargetGeneration?.(session) ?? null;
    return recorded !== null && recorded !== expected ? { kind: "last-recorded", generation: recorded } : null;
  }

  private dispatchTarget(job: WatchdogJob, evaluatedSession: string, checkGeneration = true): string | null {
    if (!this.dispatchRecheckApplies(job)) return evaluatedSession;
    const current = this.jobsRepo.getById(job.jobId);
    if (!current || current.state !== "active" || current.pausedAt !== null || current.policy !== job.policy) return null;
    // Queue waits keep the live-owner target resolved by their own rule; a spec refresh must not put them back on the
    // row's historical target_session.
    if (current.policy === "periodic-reminder" && isQueueWait(current.specYaml)) return evaluatedSession;
    try {
      // Read with the plain spec parser, not the evaluation's (parseSpec): this re-reads the recipient only, so an
      // evaluation still parses its spec once.
      const session = watchdogJobTarget(current, parseWatchdogSpec(current.specYaml).target).session;
      if (checkGeneration && current.targetGeneration !== null && this.resolveTargetGeneration) {
        if (this.targetGenerationMismatch(session, current.targetGeneration)) return null;
      }
      return session;
    } catch {
      return null;
    }
  }

  async evaluate(job: WatchdogJob, evaluationPassStartedAt?: string, pass?: ReminderPass): Promise<EvaluationResult> {
    // #3479: a delivered wake whose recording failed again waits out its retry interval: no pass, history row or log until then.
    const backoff = this.accountingBackoff.get(job.jobId);
    if (backoff && this.now().getTime() < backoff.retryAtMs) {
      return { job, outcome: { action: "skip", reason: "wake_accounting_retry_pending" }, history: null, delivery: null, meaningful: false };
    }
    // A prior job's delivery may have yielded since the scheduler selected this row.
    const inactive = this.inactiveJobResult(job.jobId);
    if (inactive) return inactive;
    // Its stored row may also have changed meanwhile: a seat move rewrites a shared timer's reminder (#4479) or gives a
    // reminder another recipient (#4420). Read it now.
    const storedAtStart = this.jobsRepo.getByIdOrThrow(job.jobId);
    if (storedAtStart.policy === job.policy) job = storedAtStart;
    else if (storedAtStart.specYaml !== job.specYaml) job = { ...job, specYaml: storedAtStart.specYaml };
    const deferred = this.deferredJobResult(job);
    if (deferred) return deferred;
    const policy = this.resolvePolicy(job.policy);
    const evaluatedAt = this.now().toISOString();
    const receiptCutoffAt = evaluationPassStartedAt ?? evaluatedAt;

    if (!policy) {
      const reason = `unknown_policy:${job.policy}`;
      this.jobsRepo.markTerminal(job.jobId, reason);
      const history = this.historyLog.record({
        jobId: job.jobId,
        evaluatedAt,
        outcome: "terminal",
        skipReason: reason,
      });
      this.eventBus.emit({
        type: "watchdog.evaluation_terminal",
        jobId: job.jobId,
        policy: job.policy,
        terminalReason: reason,
      });
      return {
        job: this.jobsRepo.getByIdOrThrow(job.jobId),
        outcome: { action: "terminal", reason },
        history,
        delivery: null,
        meaningful: true,
      };
    }

    const parsed = this.parseSpec(job.specYaml);
    const isContextUsageThreshold = job.policy === "context-usage-threshold";
    const target = watchdogJobTarget(job, parsed.target);
    const targetDeferred = this.deferredJobResult(job, target.session);
    if (targetDeferred) return targetDeferred;
    const occupantGeneration = isContextUsageThreshold
      ? (this.resolveTargetGeneration?.(job.targetSession) ?? null)
      : null;
    let watchedFilePath = job.watchedFilePath;
    let currentGenerationTranscriptPending = false;
    // Issue #1180 — token/percent jobs measure the seat's sampled context use,
    // so only byte-gated jobs need a transcript-file binding.
    const byteGated = job.thresholdBytes != null;
    // Issue #4219 — a count or floor job reads the seat's compactions, not its context sample.
    const compactionGated = isContextUsageThreshold && (job.thresholdCompactions != null || job.thresholdFloorTokens != null);
    // A file the person named (`--watched-file`, the spec's `context.watched_file`) stays the watched file when the
    // target's occupant changes, and a binding an earlier rebind moved off it goes back to it. Only a binding resolved
    // from the target's own transcript follows its new occupant.
    const namedWatchedFile = typeof parsed.context.watched_file === "string" && parsed.context.watched_file !== ""
      ? parsed.context.watched_file
      : null;
    const followsContinuityTranscript = isContextUsageThreshold && byteGated && !namedWatchedFile && isGeneratedContinuityWatch(job);
    const bindingChanged = namedWatchedFile ? watchedFilePath !== namedWatchedFile : job.watchedFileGeneration !== occupantGeneration;
    if (
      isContextUsageThreshold &&
      byteGated &&
      occupantGeneration &&
      (bindingChanged || (followsContinuityTranscript && job.lastFiredGeneration !== occupantGeneration))
    ) {
      const sampledPath = namedWatchedFile ?? this.jobsRepo.findTranscriptPath(job.targetSession, occupantGeneration);
      if (sampledPath && (bindingChanged || sampledPath !== watchedFilePath)) {
        watchedFilePath = sampledPath;
        this.jobsRepo.recordWatchedFileBinding(job.jobId, watchedFilePath, occupantGeneration);
        this.historyLog.record({
          jobId: job.jobId,
          evaluatedAt,
          outcome: "skipped",
          skipReason: "watched_file_bound",
          evaluationNotes: {
            boundAt: evaluatedAt,
            occupantGeneration,
            watchedFilePath,
          },
        });
      } else if (!sampledPath && (bindingChanged || !watchedFilePath)) {
        watchedFilePath = null;
        currentGenerationTranscriptPending = true;
      }
    }
    const requiredJob = job.requiresJobId ? this.jobsRepo.getById(job.requiresJobId) : null;
    // A count or floor prerequisite acts once per LAUNCH, so its receipt names the launch (`compactions:<key>`, `floor:<key>`),
    // and it is banked, with the fire time, only once its notice was delivered and any declared action completed. That receipt
    // alone satisfies a dependent: an attempt that failed or was held has none, and an adoption with no launch (a new
    // generation, the same key) does not make it stale. A real launch or handover changes the key. Other units keep the
    // generation test.
    const requiredUnit = requiredJob?.thresholdCompactions != null ? "compactions" : requiredJob?.thresholdFloorTokens != null ? "floor" : null;
    const requiredLaunchKey = requiredUnit ? (this.resolveCompactionReading?.(job.targetSession)?.launchKey ?? null) : null;
    const requiredReceiptGenerationMatched = occupantGeneration !== null && (requiredUnit !== null
      ? requiredLaunchKey !== null && requiredJob?.lastFiredCondition === `${requiredUnit}:${requiredLaunchKey}`
      : requiredJob?.lastFiredGeneration === occupantGeneration);
    const requiredFireMs = Date.parse(requiredJob?.lastFireAt ?? "");
    const receiptCutoffMs = Date.parse(receiptCutoffAt);
    const receiptPredatesBoundary = evaluationPassStartedAt === undefined
      ? requiredFireMs <= receiptCutoffMs
      : requiredFireMs < receiptCutoffMs;
    const requiredReceiptSatisfied = !job.requiresJobId || (
      requiredReceiptGenerationMatched &&
      Number.isFinite(requiredFireMs) &&
      Number.isFinite(receiptCutoffMs) &&
      receiptPredatesBoundary
    );
    const requiredReceiptDeferred = Boolean(
      job.requiresJobId &&
      requiredReceiptGenerationMatched &&
      Number.isFinite(requiredFireMs) &&
      Number.isFinite(receiptCutoffMs) &&
      !receiptPredatesBoundary,
    );
    const policyJob: PolicyJob = {
      jobId: job.jobId,
      policy: job.policy,
      target,
      message: parsed.message ?? undefined,
      intervalSeconds: job.intervalSeconds,
      activeWakeIntervalSeconds: job.activeWakeIntervalSeconds,
      scanIntervalSeconds: job.scanIntervalSeconds,
      context: parsed.context,
      lastEvaluationAt: job.lastEvaluationAt,
      lastFireAt: job.lastFireAt,
      registeredBySession: job.registeredBySession,
      registeredAt: job.registeredAt,
      watchedFilePath,
      thresholdBytes: job.thresholdBytes,
      thresholdTokens: job.thresholdTokens,
      thresholdPercent: job.thresholdPercent,
      thresholdCompactions: job.thresholdCompactions,
      thresholdFloorTokens: job.thresholdFloorTokens,
      compactionCondition: compactionGated ? (this.resolveCompactionReading?.(job.targetSession) ?? null) : null,
      // Issue #1180 — sampled context use for the target seat under its live
      // occupant generation; only fetched for token/percent jobs.
      contextUsageSample: isContextUsageThreshold && !byteGated && !compactionGated
        ? (this.resolveContextUsage?.(job.targetSession, occupantGeneration) ?? null)
        : null,
      requiresJobId: job.requiresJobId,
      lastFiredGeneration: job.lastFiredGeneration,
      lastFiredCondition: job.lastFiredCondition,
      occupantGeneration,
      currentGenerationTranscriptPending,
      followsContinuityTranscript,
      occupantGenerationAmbiguous: isContextUsageThreshold && !occupantGeneration
        && (this.targetNameCarried?.(job.targetSession) ?? false),
      requiredReceiptSatisfied,
      requiredReceiptDeferred,
    };

    const outcome = this.resolveQueueWait?.({ jobId: job.jobId }) ?? await policy.evaluate(policyJob);
    // The spec parsed and the policy accepted it, so a problem noted earlier no longer stands.
    this.invalidSpecs.delete(job.jobId);

    // Stop, park completion or seat handover may retire the job while its policy awaits I/O.
    // Discard every outcome before it can deliver or overwrite the retirement's state.
    const retired = this.inactiveJobResult(job.jobId);
    if (retired) return retired;
    const storedAfterPolicy = this.jobsRepo.getByIdOrThrow(job.jobId);
    if (storedAfterPolicy.policy === job.policy) job = storedAfterPolicy;
    const currentDispatchSession = outcome.action === "send"
      ? this.dispatchTarget(job, outcome.target.session, false)
      : null;
    // A skip or terminal outcome is deferred by the spec's own target, as before the policy ran, read again in case a
    // move changed it.
    const deferredAfterPolicy = this.deferredJobResult(job, currentDispatchSession
      ?? (outcome.action === "send" ? job.targetSession : this.dispatchTarget(job, target.session, false) ?? target.session));
    if (deferredAfterPolicy) return deferredAfterPolicy;

    if (outcome.action === "skip") {
      // POC parity: skip clears actionable. Loud-vs-quiet decides
      // whether to record + emit.
      this.jobsRepo.recordEvaluation(job.jobId, evaluatedAt, false);
      this.jobsRepo.setActionable(job.jobId, false, evaluatedAt);
      // Told once, then quiet while it repeats: an unresolved occupant, and an idle seat with no lead to tell.
      // An idle seat with no lead repeats only while the same seats are without a lead for the same reasons: a rig job's
      // second such seat is recorded too.
      const noLeadOf = (notes: unknown) => JSON.stringify(((notes as { noLead?: Array<{ seat: string; reason: string }> } | null | undefined)?.noLead ?? [])
        .map((n) => [n.seat, n.reason]).sort());
      // The job's last entry is read only for the reasons that repeat quietly, as before.
      const repeats = (): boolean => {
        const last = this.historyLog.listForJob(job.jobId, 1)[0];
        return last?.skipReason === outcome.reason
          && (outcome.reason !== "idle_lead_no_lead" || noLeadOf(last.evaluationNotes) === noLeadOf(outcome.notes));
      };
      const isQuiet = QUIET_SKIP_REASONS.has(outcome.reason)
        || ((outcome.reason === "occupant_generation_unresolved" || outcome.reason === "idle_lead_no_lead") && repeats());
      if (isQuiet) {
        this.countQuiet(job.jobId, outcome.reason);
        return {
          job: this.jobsRepo.getByIdOrThrow(job.jobId),
          outcome,
          history: null,
          delivery: null,
          meaningful: false,
        };
      }
      const history = this.historyLog.record({
        jobId: job.jobId,
        evaluatedAt,
        outcome: "skipped",
        skipReason: outcome.reason,
        evaluationNotes: outcome.notes ?? null,
      });
      this.eventBus.emit({
        type: "watchdog.evaluation_skipped",
        jobId: job.jobId,
        policy: job.policy,
        skipReason: outcome.reason,
      });
      return {
        job: this.jobsRepo.getByIdOrThrow(job.jobId),
        outcome,
        history,
        delivery: null,
        meaningful: true,
      };
    }

    if (outcome.action === "terminal") {
      this.jobsRepo.markTerminal(job.jobId, outcome.reason);
      const history = this.historyLog.record({
        jobId: job.jobId,
        evaluatedAt,
        outcome: "terminal",
        skipReason: outcome.reason,
        evaluationNotes: outcome.notes ?? null,
      });
      this.eventBus.emit({
        type: "watchdog.evaluation_terminal",
        jobId: job.jobId,
        policy: job.policy,
        terminalReason: outcome.reason,
      });
      return {
        job: this.jobsRepo.getByIdOrThrow(job.jobId),
        outcome,
        history,
        delivery: null,
        meaningful: true,
      };
    }

    // outcome.action === "send".
    // Re-resolve the recipient after the policy await, before schedule, generation or drain gates. The scheduler's
    // snapshot may have been retargeted while the policy was reading external state.
    if (!currentDispatchSession) return { job: this.jobsRepo.getById(job.jobId) ?? job,
      outcome: { action: "skip", reason: "dispatch_target_unavailable" }, history: null, delivery: null, meaningful: false };
    // POC active-wake throttle (engine.mjs:49-64, :243-263):
    //   - If state.actionable was already true AND active_wake_interval
    //     is set AND wake-window has not elapsed → quiet skip. Preserves
    //     existing last_fire_at and last_actionable_at.
    //   - Otherwise: deliver, set actionable=true, stamp last_fire_at +
    //     last_actionable_at (preserve existing first-actionable timestamp).
    if (
      job.actionable &&
      job.activeWakeIntervalSeconds !== null &&
      job.lastFireAt !== null
    ) {
      const lastFireMs = Date.parse(job.lastFireAt);
      const nowMs = Date.parse(evaluatedAt);
      const intervalMs = job.activeWakeIntervalSeconds * 1000;
      if (Number.isFinite(lastFireMs) && nowMs - lastFireMs < intervalMs) {
        // Quiet skip: scan happened, pool still actionable, but the
        // wake window is closed. Update last_evaluation_at, do NOT
        // touch last_fire_at, keep actionable=true and preserve
        // last_actionable_at.
        this.jobsRepo.recordEvaluation(job.jobId, evaluatedAt, false);
        this.jobsRepo.setActionable(job.jobId, true, evaluatedAt, job.lastActionableAt);
        this.countQuiet(job.jobId, "active_wake_not_due");
        return {
          job: this.jobsRepo.getByIdOrThrow(job.jobId),
          outcome: { action: "skip", reason: "active_wake_not_due" },
          history: null,
          delivery: null,
          meaningful: false,
        };
      }
    }

    // (i-c) FIRE-TIME target-generation gate. A generation-bound wake (job.targetGeneration set) must
    // not fire at a target handed over to a DIFFERENT live generation since it was armed. Role-bound
    // jobs (null) skip the gate → fire unchanged. UNKNOWN live generation without recorded mismatch fails OPEN → deliver
    // Unknown alone never skips. A live or separately recorded mismatch skips LOUD; the audit labels
    // historical evidence separately instead of treating it as the current occupant's generation.
    if (job.targetGeneration !== null && this.resolveTargetGeneration) {
      const mismatch = this.targetGenerationMismatch(currentDispatchSession, job.targetGeneration);
      if (mismatch) {
        const reason = "target_generation_mismatch";
        this.jobsRepo.recordEvaluation(job.jobId, evaluatedAt, false);
        this.jobsRepo.setActionable(job.jobId, false, evaluatedAt);
        const history = this.historyLog.record({
          jobId: job.jobId,
          evaluatedAt,
          outcome: "skipped",
          skipReason: reason,
          evaluationNotes: {
            armedForGeneration: job.targetGeneration,
            liveGeneration: mismatch.kind === "live" ? mismatch.generation : null,
            ...(mismatch.kind === "last-recorded" ? { lastRecordedGeneration: mismatch.generation } : {}),
            targetSession: currentDispatchSession,
          },
        });
        this.eventBus.emit({
          type: "watchdog.evaluation_skipped",
          jobId: job.jobId,
          policy: job.policy,
          skipReason: reason,
        });
        return {
          job: this.jobsRepo.getByIdOrThrow(job.jobId),
          outcome: { action: "skip", reason },
          history,
          delivery: null,
          meaningful: true,
        };
      }
    }

    // OPR.0.5.8.1 S1c — current queue transitions retire park timers at every
    // exit. This narrow pre-transport guard handles only legacy persisted
    // residue, where the row is already terminal and no transition remains to
    // intercept. It runs after normal policy/throttle/generation decisions but
    // before any custody or message delivery side effect.
    const preDeliveryTerminal = this.terminalBeforeDelivery(job, evaluatedAt);
    if (preDeliveryTerminal) return preDeliveryTerminal;

    // A notice about the watch itself is not the threshold: no fire receipt and no continuity action.
    const thresholdFire = isContextUsageThreshold && !outcome.notice;
    const continuityAction = outcome.notice ? undefined : parseContinuityAction(
      parsed.context["continuity_action"],
      job,
      occupantGeneration,
      // Only a count or floor fire names its launch in its notes.
      typeof outcome.notes?.["occupantLaunchKey"] === "string" ? outcome.notes["occupantLaunchKey"] : undefined,
    );

    const occurrenceCycle = job.policy === "periodic-reminder" ? job.lastFireAt
      : job.policy === "artifact-pool-ready" || job.policy === "edge-artifact-required" ? "conditional-cycle" : outcome.message;
    const occurrence = [job.jobId, occupantGeneration, outcome.conditionReceipt ?? occurrenceCycle];
    const recurring = outcome.conditionReceipt === undefined && job.policy !== "periodic-reminder" && job.policy !== "context-usage-threshold";
    // Identify cadence for grouping/history and durable scheduled-occurrence custody, separate from explicit sends.
    if (recurring && job.lastFireAt !== null) {
      occurrence.push(job.lastFireAt);
    }
    const occurrenceId = createHash("sha256").update(JSON.stringify(occurrence)).digest("hex");
    // An artifact wake's row at a queue-only seat keeps main's id, built from the message (#4420): a row written before
    // an upgrade is found again, so the same wake doesn't get a second row.
    const queueRowOccurrenceId = job.policy === "artifact-pool-ready" || job.policy === "edge-artifact-required"
      ? createHash("sha256").update(JSON.stringify([job.jobId, occupantGeneration, outcome.conditionReceipt ?? outcome.message,
        ...(recurring && job.lastFireAt !== null ? [job.lastFireAt] : [])])).digest("hex")
      : undefined;
    const recovered = this.deliver.reconcile?.({ jobId: job.jobId, policy: job.policy, occurrenceId });
    if (recovered) return this.recordAttempt({ job, outcome, evaluatedAt,
      deliverySchedule: this.jobsRepo.deliverySchedule(job.jobId), delivery: recovered,
      isContextUsageThreshold: false, notice: outcome.notice === true });
    // A parked-row reminder due in a scheduler pass waits for the pass's end, when every reminder held for its seat
    // goes in one message. Nothing has changed for it yet, so a pass that stops early leaves it due.
    const digestEntry = job.policy === "periodic-reminder" && !continuityAction
      ? this.resolveDigestEntry?.({ jobId: job.jobId, message: outcome.message }) ?? null
      : null;
    if (pass && digestEntry) {
      pass.held.push({ job, outcome, evaluatedAt, occurrenceId, entry: digestEntry });
      return { job, outcome, history: null, delivery: null, meaningful: false };
    }
    // Outside a pass an ordinary park reminder still goes alone, with its continuation's preview.
    const message = digestEntry ? withContinuationPreview(outcome.message, digestEntry.qitemId, digestEntry.continuation) : outcome.message;

    const dispatchSession = this.dispatchTarget(job, currentDispatchSession);
    if (!dispatchSession) {
      return { job: this.jobsRepo.getById(job.jobId) ?? job, outcome: { action: "skip", reason: "dispatch_target_unavailable" },
        history: null, delivery: null, meaningful: false };
    }
    const dispatchOutcome = dispatchSession === outcome.target.session ? outcome
      : { ...outcome, target: { ...outcome.target, session: dispatchSession } };
    const deferredBeforeEffect = this.deferredJobResult(job, dispatchSession);
    if (deferredBeforeEffect) return deferredBeforeEffect;

    // Plain wakes retain the proven at-most-once ordering. Structured
    // continuity custody is retry-safe by deterministic qitem id, so its
    // receipt waits until the durable action has completed.
    // A count or floor fire is recorded (generation and time) only once it succeeded, below: its receipt is the same moment.
    const compactionFire = thresholdFire && (job.thresholdCompactions != null || job.thresholdFloorTokens != null);
    if (thresholdFire && occupantGeneration && !continuityAction && !compactionFire) {
      this.jobsRepo.recordThresholdFire(job.jobId, occupantGeneration, evaluatedAt);
    }
    const deliverySchedule = this.jobsRepo.deliverySchedule(job.jobId);
    const sampledGeneration = dispatchOutcome.target.occupantGeneration;
    const refreshTarget = this.dispatchRecheckApplies(job) || sampledGeneration !== undefined ? () => {
      const session = this.dispatchTarget(job, dispatchOutcome.target.session);
      if (!session || this.deliveryDeferred?.(job.jobId, session)) return null;
      // The delivery adapter calls this again under the seat lease, at the last pre-paste step. Notes and input
      // therefore refer to the same sampled occupant; a fresh evaluation, never this attempt, can select a successor.
      if (sampledGeneration === undefined) return session;
      try { return this.resolveTargetGeneration?.(session) === sampledGeneration ? session : null; }
      catch { return null; }
    } : undefined;
    const source: WatchdogDeliverySource = { jobId: job.jobId, policy: job.policy, occurrenceId, ...(queueRowOccurrenceId ? { queueRowOccurrenceId } : {}) };
    if (refreshTarget) Object.defineProperty(source, "resolveTarget", { value: refreshTarget, enumerable: false });
    const delivery = await this.deliver(
      { targetSession: dispatchSession, message, ...(continuityAction ? { continuityAction } : {}) },
      source,
    );
    if (
      isContextUsageThreshold &&
      occupantGeneration &&
      continuityAction &&
      !compactionFire &&
      delivery.continuityActionCompleted === true
    ) {
      this.jobsRepo.recordThresholdFire(job.jobId, occupantGeneration, evaluatedAt);
    }
    if (compactionFire && occupantGeneration) {
      // The same condition that banks the receipt: delivered, and the declared action (if any) completed. Anything else is
      // an attempt: it moves the evaluation time (so the retry waits its interval) and records no fire.
      if (delivery.status === "ok" && (!continuityAction || delivery.continuityActionCompleted === true)) {
        this.jobsRepo.recordThresholdFire(job.jobId, occupantGeneration, evaluatedAt);
      } else {
        this.jobsRepo.recordEvaluation(job.jobId, evaluatedAt, false);
      }
    }
    return this.recordAttempt({ job, outcome: dispatchOutcome, evaluatedAt, deliverySchedule, delivery, isContextUsageThreshold: thresholdFire, notice: outcome.notice === true, sentMessage: message, continuityRequested: continuityAction !== undefined });
  }

  /** The pre-transport guard: a job its owning domain can prove is no longer actionable, or fires itself with no
   *  recipient, is terminaled, not sent. */
  private terminalBeforeDelivery(job: WatchdogJob, evaluatedAt: string): EvaluationResult | null {
    const preDeliveryTerminalReason = this.resolvePreDeliveryTerminalReason?.({ jobId: job.jobId })
      ?? this.fireWithoutDelivery?.({ jobId: job.jobId });
    if (!preDeliveryTerminalReason) return null;
    return this.retire(job, preDeliveryTerminalReason, evaluatedAt);
  }

  /** Mark the job terminal for a reason its owning domain gave, with its history row and event. */
  private retire(job: Pick<WatchdogJob, "jobId" | "policy">, reason: string, evaluatedAt: string): EvaluationResult {
    this.jobsRepo.markTerminal(job.jobId, reason);
    const history = this.historyLog.record({
      jobId: job.jobId,
      evaluatedAt,
      outcome: "terminal",
      skipReason: reason,
    });
    this.eventBus.emit({
      type: "watchdog.evaluation_terminal",
      jobId: job.jobId,
      policy: job.policy,
      terminalReason: reason,
    });
    return {
      job: this.jobsRepo.getByIdOrThrow(job.jobId),
      outcome: { action: "terminal", reason },
      history,
      delivery: null,
      meaningful: true,
    };
  }

  /** Send the reminders held during a scheduler pass: one message per seat holding two or more, each naming every row
   *  it covers, and a lone reminder exactly as it would have gone on its own. Every member keeps its own history,
   *  schedule and wake receipt, all from the one attempt. */
  async deliverHeldReminders(
    pass: ReminderPass,
    onError: (err: unknown) => void = (err) => { throw err; },
    shouldStop: () => boolean = () => false,
  ): Promise<void> {
    const bySeat = new Map<string, HeldReminder[]>();
    for (const held of pass.held) {
      const seat = held.outcome.target.session;
      bySeat.set(seat, [...(bySeat.get(seat) ?? []), held]);
    }
    pass.held = [];
    for (const [seat, group] of bySeat) {
      // A stop leaves every seat not yet started untouched, and still due.
      if (shouldStop()) return;
      try {
        await this.deliverHeldGroup(seat, group, shouldStop);
      } catch (err) {
        onError(err);
      }
    }
  }

  /** Re-check current job/park state before each call. Group current reminders; a receipt never replaces delivery.
   * A stop leaves every unstarted member due, while the call already in flight finishes and is accounted. */
  private async deliverHeldGroup(seat: string, group: HeldReminder[], shouldStop: () => boolean): Promise<void> {
    const finished = new Set<HeldReminder>();
    for (;;) {
      if (shouldStop()) return;
      const digest: HeldReminder[] = [];
      const movedGroups = new Map<string, HeldReminder[]>();
      let alone: { held: HeldReminder; entry: ParkReminderEntry | null } | null = null;
      for (const held of group) {
        if (finished.has(held)) continue;
        if (this.inactiveJobResult(held.job.jobId) || this.terminalBeforeDelivery(held.job, held.evaluatedAt)) {
          finished.add(held);
          continue;
        }
        // A job whose spec changed since it was evaluated (a seat move rewrites a shared timer's reminder, #4479) isn't sent
        // from the old spec: nothing has changed for it yet, so it stays due and the next pass evaluates it as it is. A
        // change of its recipient alone (a seat move retargets the job, #4420) leaves what it sends as it was: it goes to
        // the current recipient below.
        const stored = this.jobsRepo.getById(held.job.jobId);
        if (stored?.specYaml !== held.job.specYaml && !sameSpecApartFromRecipient(stored?.specYaml, held.job.specYaml)) {
          finished.add(held);
          continue;
        }
        // A job paused and resumed since it was evaluated has a new schedule boundary (#5132): this send would write the
        // old evaluation over it. Like a changed spec, it isn't sent, and the schedule decides when it is next due.
        if (stored?.lastEvaluationAt !== held.job.lastEvaluationAt) {
          finished.add(held);
          continue;
        }
        const target = this.dispatchTarget(held.job, held.outcome.target.session);
        if (!target) { finished.add(held); continue; }
        held.outcome = { ...held.outcome, target: { ...held.outcome.target, session: target } };
        if (target !== seat) {
          finished.add(held);
          movedGroups.set(target, [...(movedGroups.get(target) ?? []), held]);
          continue;
        }
        if (this.deferredJobResult(held.job, target)) { finished.add(held); continue; }
        const current = this.resolveDigestEntry?.({ jobId: held.job.jobId, message: held.outcome.message }) ?? null;
        if (current) digest.push({ ...held, entry: current });
        else alone ??= { held, entry: current };
      }
      if (movedGroups.size > 0) {
        for (const [target, moved] of movedGroups) {
          if (shouldStop()) return;
          await this.deliverHeldGroup(target, moved, shouldStop);
        }
        continue;
      }
      if (alone) {
        finished.add(alone.held);
        await this.deliverAlone(seat, alone.held, alone.entry);
        continue;
      }
      if (digest.length === 1) await this.deliverAlone(seat, digest[0]!, digest[0]!.entry);
      else if (digest.length > 1) await this.deliverDigest(seat, digest);
      return;
    }
  }

  private async deliverDigest(seat: string, digest: HeldReminder[]): Promise<void> {
    digest = digest.filter(held => !this.deferredJobResult(held.job, seat));
    if (!digest.length) return;
    if (digest.length === 1) return this.deliverAlone(seat, digest[0]!, digest[0]!.entry);
    const members = digest.map((held) => ({ jobId: held.job.jobId, occurrenceId: held.occurrenceId }));
    const digestId = `digest-${createHash("sha256").update(JSON.stringify(members.map((m) => m.occurrenceId).sort())).digest("hex")}`;
    const lines = digest.map(({ entry }) => {
      const recorded = entry.continuation?.trim();
      return `- ${entry.qitemId}${entry.summary ? ` — ${entry.summary.replace(/\s+/g, " ")}` : ""}`
        + (recorded ? `\n  ${parkContinuationPreview(entry.qitemId, recorded)}` : "");
    });
    const message = [
      `Wake timers fired for ${digest.length} parked rows. Resume each row's recorded continuation and update it:`,
      ...lines,
      ...(digest.some(({ entry }) => entry.continuation?.trim()) ? [PARK_WAKE_GUIDANCE] : []),
    ].join("\n");
    const canRefresh = digest.every((held) => this.dispatchRecheckApplies(held.job));
    const resolveTarget = canRefresh ? () => {
      const targets = digest.map((held) => this.dispatchTarget(held.job, held.outcome.target.session));
      return targets.length > 0 && typeof targets[0] === "string" && targets.every((target) => target === targets[0]) ? targets[0] : null;
    } : undefined;
    const targetSessionCandidate = resolveTarget ? resolveTarget() : seat;
    // Members that no longer share one recipient stay due, and no delivery is in flight for them.
    if (!targetSessionCandidate) return;
    const targetSession = targetSessionCandidate;
    const schedules = digest.map((held) => this.jobsRepo.deliverySchedule(held.job.jobId));
    const source: WatchdogDeliverySource = { jobId: digestId, policy: "periodic-reminder", occurrenceId: digestId, members,
      parkedRows: digest.map(({ job, entry }) => ({ jobId: job.jobId, qitemId: entry.qitemId })) };
    if (resolveTarget) Object.defineProperty(source, "resolveTarget", { value: resolveTarget, enumerable: false });
    const delivery = await this.deliver({ targetSession, message }, source);
    digest.forEach((held, i) => this.recordAttempt({
      ...held, deliverySchedule: schedules[i]!, delivery: delivery.memberOutcomes?.[held.job.jobId] ?? delivery, isContextUsageThreshold: false,
      digest: { deliveryId: digestId, size: digest.length, line: lines[i]! },
    }));
  }

  /** A held reminder sent on its own, exactly as `evaluate` would have sent it: an ordinary park reminder with its
   *  continuation's preview, anything else verbatim. */
  private async deliverAlone(seat: string, held: HeldReminder, entry: ParkReminderEntry | null): Promise<void> {
    const refreshTarget = this.dispatchRecheckApplies(held.job) ? () => this.dispatchTarget(held.job, held.outcome.target.session) : undefined;
    const targetSession = refreshTarget ? refreshTarget() : seat;
    if (!targetSession || this.deferredJobResult(held.job, targetSession)) return;
    held.outcome = { ...held.outcome, target: { ...held.outcome.target, session: targetSession } };
    const schedule = this.jobsRepo.deliverySchedule(held.job.jobId);
    const message = entry ? withContinuationPreview(held.outcome.message, entry.qitemId, entry.continuation) : held.outcome.message;
    const source: WatchdogDeliverySource = { jobId: held.job.jobId, policy: held.job.policy, occurrenceId: held.occurrenceId };
    if (refreshTarget) Object.defineProperty(source, "resolveTarget", { value: refreshTarget, enumerable: false });
    const delivery = await this.deliver({ targetSession, message }, source);
    this.recordAttempt({ ...held, deliverySchedule: schedule, delivery, isContextUsageThreshold: false, sentMessage: message });
  }

  /** Schedule the next try at recording a delivered wake (#3479): the next tick after a first failure, the wake retry
   *  interval after a repeated one. The first failure of a run returns the error to report, once, through the scheduler's
   *  tick-error log, with one history row a person reads in `rig watchdog status`; later failures in the same run return
   *  null and stay quiet until a try succeeds. */
  private backOffAccounting(job: WatchdogJob, outcome: Extract<PolicyEvaluation, { action: "send" }>, evaluatedAt: string,
    delivery: DeliveryOutcome, err: unknown): Error | null {
    const seconds = this.accountingRetryIntervalSeconds();
    const failures = (this.accountingBackoff.get(job.jobId)?.failures ?? 0) + 1;
    const retryAt = new Date(this.now().getTime() + seconds * 1000).toISOString();
    this.accountingBackoff.set(job.jobId, { failures, retryAtMs: failures > 1 ? Date.parse(retryAt) : this.now().getTime() });
    if (failures > 1) return null;
    const cause = err instanceof Error ? err.message : String(err);
    const code = (err as { code?: unknown } | null)?.code;
    const nextAction = `The wake was delivered and its receipt kept; recording it failed (${cause}). It's tried again at the next check, then every ${seconds}s while it keeps failing, without delivering again.`;
    try {
      this.historyLog.record({ jobId: job.jobId, evaluatedAt, outcome: "failed", skipReason: null,
        deliveryTargetSession: outcome.target.session, deliveryStatus: deliveryStatusLabel(delivery),
        evaluationNotes: { wakeAccountingFailed: true, error: cause, ...(typeof code === "string" ? { code } : {}), retryIntervalSeconds: seconds, nextAction } });
    } catch { /* the report below still goes out */ }
    return new Error(`watchdog ${job.jobId}: ${nextAction}`, { cause: err });
  }

  /** Account for one input attempt or a recovered receipt, then advance only accounted occurrences. */
  private recordAttempt(input: {
    job: WatchdogJob;
    outcome: Extract<PolicyEvaluation, { action: "send" }>;
    evaluatedAt: string;
    deliverySchedule: WatchdogJob;
    delivery: DeliveryOutcome;
    isContextUsageThreshold: boolean;
    /** A notice about the watch itself (PolicyEvaluation `notice`), not its condition firing. */
    notice?: boolean;
    /** The send carried a continuity action: its condition receipt is banked only once that action completed. */
    continuityRequested?: boolean;
    /** Set when this job's reminder went out inside a digest with others: the digest, its size and this job's line. */
    digest?: { deliveryId: string; size: number; line: string };
    /** The text a lone send delivered, when it differs from the outcome's message (a park wake's continuation preview). */
    sentMessage?: string;
  }): EvaluationResult {
    const { job, outcome, evaluatedAt, deliverySchedule, delivery, isContextUsageThreshold, digest, sentMessage } = input;
    const actualTarget = delivery.targetSession ?? outcome.target.session;
    const actualOutcome = actualTarget === outcome.target.session ? outcome : { ...outcome, target: { ...outcome.target, session: actualTarget } };
    const unresolvedParkedOwner = job.policy === PARKED_OWNER_POLICY_NAME
      && delivery.recipientUnresolved === true && delivery.inputPhase === "not_reached";
    if (delivery.deferred && !unresolvedParkedOwner) {
      this.jobsRepo.deliveryAccounted(job.jobId);
      return { job: this.jobsRepo.getByIdOrThrow(job.jobId), outcome: actualOutcome, history: null, delivery, meaningful: false };
    }
    const notes = digest
      ? { ...(outcome.notes ?? {}), digestDeliveryId: digest.deliveryId, digestSize: digest.size }
      : outcome.notes;
    // Where a send returned, the history says what its result showed in the shared words, beside the status, with
    // render-verified only when the screen showed it; no fact or flag claims no delivery or verification. Banking a
    // receipt still follows `status` alone.
    const deliveryNotes = delivery.inputPhase === undefined && delivery.code === undefined && delivery.fact === undefined && !delivery.recipientUnresolved ? notes
      : { ...(notes ?? {}), ...(delivery.inputPhase === undefined ? {} : { deliveryInputPhase: delivery.inputPhase }),
        ...(delivery.recipientUnresolved ? { deliveryRecipientUnresolved: true } : {}),
        ...(delivery.code === undefined ? {} : { deliveryCode: delivery.code }),
        ...(delivery.queuedQitemId === undefined ? {} : { queuedQitemId: delivery.queuedQitemId }),
        ...(delivery.fact === undefined ? {} : { deliveryFact: delivery.fact.fact, ...(delivery.fact.renderVerified ? { deliveryRenderVerified: true } : {}) }) };
    const receiptNotes = delivery.retryAt || delivery.nextAction || delivery.occurrenceTracked
      ? { ...(deliveryNotes ?? {}), ...(delivery.retryAt ? { retryAt: delivery.retryAt } : {}),
        ...(delivery.nextAction ? { nextAction: delivery.nextAction } : {}),
        ...(delivery.occurrenceTracked ? { outboxIds: delivery.outboxIds ?? [] } : {}) } : deliveryNotes;
    let history: WatchdogHistoryEntry | null = null;
    const retryPending = delivery.occurrenceTracked && delivery.status === "failed" && !delivery.occurrenceComplete;
    let missedDuty: Parameters<NonNullable<WatchdogPolicyEngineDeps["onMissedDuty"]>>[0] | undefined;
    const accountWake = () => {
      const current = this.jobsRepo.getByIdOrThrow(job.jobId);
      if (current.state === "active" && this.jobsRepo.scheduleUnchanged(current, deliverySchedule)
        && (isContextUsageThreshold || current.lastEvaluationAt === evaluatedAt
          || (!!delivery.scheduleAnchor && Date.parse(delivery.scheduleAnchor) < Date.parse(evaluatedAt) && current.lastEvaluationAt === delivery.scheduleAnchor)
          || (retryPending && current.lastEvaluationAt === deliverySchedule.lastEvaluationAt))) {
        this.onWakeAttempt?.({ jobId: job.jobId, deliveryStatus: deliveryStatusLabel(delivery),
          ...(retryPending && delivery.retryAt ? { retryAt: delivery.retryAt } : {}),
          ...(delivery.queuedQitemId ? { queuedQitemId: delivery.queuedQitemId } : {}),
          ...(delivery.status === "ok" && isQueueOnlyDeliveryCode(delivery.code) ? { targetSession: actualTarget } : {}) });
        if (delivery.missedDuty) missedDuty = { jobId: job.jobId, duty: delivery.missedDuty, seat: actualTarget,
          ...(job.registeredBySession ? { registeredBy: job.registeredBySession } : {}),
          message: delivery.sentMessage ?? sentMessage ?? outcome.message };
      }
      if (delivery.terminalReason) this.jobsRepo.markTerminal(job.jobId, delivery.terminalReason);
    };
    const account = () => {
      // Keep the no-input rejection in history, without spending an attempt or giving failed-wake recovery custody.
      if (unresolvedParkedOwner) return;
      // The fire stamp and queue wake receipt/one-shot retirement commit together. A crash here leaves
      // the old occurrence identity, whose durable positive receipt can finish accounting without input.
      if (input.notice) this.jobsRepo.recordEvaluation(job.jobId, evaluatedAt, false);
      else if (!isContextUsageThreshold && !retryPending) {
        this.jobsRepo.recordEvaluation(job.jobId, evaluatedAt, true, deliverySchedule, delivery.scheduleAnchor);
      }
      if (delivery.occurrenceTracked) accountWake();
    };
    try {
      history = this.historyLog.record({
        jobId: job.jobId,
        evaluatedAt,
        outcome: delivery.fulfilledElsewhere || delivery.reconciled ? "skipped" : delivery.status === "retained" ? "skipped" : delivery.status === "ok" ? "sent"
          : isRefusedInteractive(delivery.error) ? "refused" : "failed",
        skipReason: delivery.fulfilledElsewhere ? OCCURRENCE_FULFILLED_ELSEWHERE
          : delivery.reconciled ? "delivery_receipt_reconciled" : delivery.status === "retained" ? "typing_guard_retained" : null,
        deliveryTargetSession: actualTarget,
        // `sent` with a queue-only status (watchdog-history-log.ts) means it reached the seat's queue, not typed. An occurrence
        // fulfilled elsewhere says so, never a delivery status of its own.
        deliveryStatus: delivery.fulfilledElsewhere ? OCCURRENCE_FULFILLED_ELSEWHERE : deliveryStatusLabel(delivery),
        deliveryMessage: digest?.line ?? delivery.sentMessage ?? sentMessage ?? outcome.message,
        // OPR.0.5.6.24 — the delivery error/reason string survives into the
        // durable record so a policy can distinguish an interactive-prompt
        // refusal from a generic failure (status alone discards that identity).
        evaluationNotes:
          delivery.error !== undefined
            ? { ...receiptNotes, deliveryReason: delivery.error }
            // A held reminder names what held it: the transport's own reason, or `unknown` where the path that held it
            // returned none (never inferred). skipReason stays `typing_guard_retained`, which readers match.
            : delivery.status === "retained" ? { ...receiptNotes, outboxIds: delivery.outboxIds ?? [], retainedNotDelivered: true,
              retainedReason: delivery.transportReason ?? "unknown" } : receiptNotes ?? null,
      });
      if (delivery.occurrenceTracked) this.eventBus.withNotifyEnvelope(account);
      else account();
      if (missedDuty) this.onMissedDuty?.(missedDuty);
    } catch (err) {
      // #3479: this wake's receipt is already durable, so its next pass reconciles without typing it again. One failure
      // is retried at the next tick, as before. When its recording keeps failing (the pass's history row, or a one-shot
      // retirement SQLite can't journal), wait the wake retry interval between tries and report it once per failing run,
      // instead of a pass, a history row and a stack trace every tick.
      if (!(delivery.occurrenceTracked && delivery.status === "ok")) throw err;
      const report = this.backOffAccounting(job, actualOutcome, evaluatedAt, delivery, err);
      if (report) throw report;
      return { job: this.jobsRepo.getById(job.jobId) ?? job, outcome: actualOutcome, history, delivery, meaningful: false };
    }
    if (unresolvedParkedOwner) {
      this.jobsRepo.recordEvaluation(job.jobId, evaluatedAt, false);
      this.jobsRepo.deliveryAccounted(job.jobId);
      return { job: this.jobsRepo.getByIdOrThrow(job.jobId), outcome: actualOutcome, history, delivery, meaningful: false };
    }
    this.accountingBackoff.delete(job.jobId);
    // OPR.0.5.8.1 S2 — a policy's condition receipt is banked ONLY on positive
    // delivery. `status` is "ok" | "failed"; anything that is not a definite ok
    // leaves the receipt untouched so the next scan retries. A policy that does
    // not propose a receipt is untouched by this, so no other policy's
    // behaviour changes.
    if (outcome.conditionReceipt !== undefined && delivery.status === "ok"
      && !(input.continuityRequested && delivery.continuityActionCompleted !== true)) {
      this.jobsRepo.recordConditionReceipt(job.jobId, outcome.conditionReceipt);
    }
    if (input.notice) this.jobsRepo.setActionable(job.jobId, false, evaluatedAt);
    else this.jobsRepo.setActionable(job.jobId, true, evaluatedAt, job.lastActionableAt);
    this.eventBus.emit({
      type: "watchdog.evaluation_fired",
      jobId: job.jobId,
      policy: job.policy,
      targetSession: actualTarget,
      deliveryStatus: deliveryStatusLabel(delivery),
      ...(delivery.queuedQitemId ? { queuedQitemId: delivery.queuedQitemId } : {}),
    });
    if (!delivery.occurrenceTracked) accountWake();
    this.jobsRepo.deliveryAccounted(job.jobId);
    return {
      job: this.jobsRepo.getByIdOrThrow(job.jobId),
      outcome: actualOutcome,
      history,
      delivery,
      meaningful: true,
    };
  }
}

function parseContinuityAction(
  raw: unknown,
  job: WatchdogJob,
  occupantGeneration: string | null,
  launchKey?: string,
): DeliveryRequest["continuityAction"] | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (value["type"] !== "create-cutover-baton") return undefined;
  if (
    !occupantGeneration ||
    typeof value["destination"] !== "string" ||
    typeof value["body"] !== "string"
  ) {
    throw new Error(`continuity_action_invalid: ${job.jobId}`);
  }
  return {
    type: "create-cutover-baton",
    jobId: job.jobId,
    occupantGeneration,
    ...(launchKey ? { launchKey } : {}),
    sourceSession: job.targetSession,
    destination: value["destination"],
    body: value["body"],
  };
}

/** The seat a job is addressed to, before delivery resolves the name: a context-usage job measures and wakes its
 *  stored target; every other policy prefers its spec's `target:`. A seat swap compares the same value (#1775). */
export function watchdogJobTarget(
  job: { policy: string; targetSession: string },
  specTarget: { session: string } | null,
): { session: string } {
  return job.policy === "context-usage-threshold"
    ? { session: job.targetSession }
    : (specTarget ?? { session: job.targetSession });
}

/** A stored job the daemon can't use: `spec_invalid` when its spec doesn't parse, `policy_spec_invalid` when its policy
 *  refuses it. `since` is when this daemon first found it in the current spec; `count` is the passes that found it: the
 *  evaluation that did, and each pass since that left the unchanged spec out. */
export interface WatchdogInvalidSpec {
  code: "spec_invalid" | "policy_spec_invalid";
  field: string | null;
  message: string;
  since: string;
  count: number;
}

/** The spec problem an evaluation threw, or null for any other error. */
export function watchdogSpecProblem(err: unknown): Pick<WatchdogInvalidSpec, "code" | "field" | "message"> | null {
  if (!(err instanceof Error)) return null;
  const { code, field, details } = err as Error & { code?: unknown; field?: unknown; details?: { field?: unknown } };
  if (code !== "spec_invalid" && code !== "policy_spec_invalid") return null;
  const named = typeof field === "string" ? field : typeof details?.field === "string" ? details.field : null;
  return { code: code as WatchdogInvalidSpec["code"], field: named, message: err.message };
}

/** Parse the operator-authored watchdog YAML before it reaches persistence. */
export function parseWatchdogSpec(specYaml: string): {
  target: { session: string } | null;
  message: string | null;
  context: Record<string, unknown>;
} {
  let parsed: unknown;
  try {
    parsed = parseYaml(specYaml);
  } catch (err) {
    throw new WatchdogJobsError(
      "spec_invalid",
      `watchdog spec has invalid YAML: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isRecord(parsed)) {
    throw new WatchdogJobsError("spec_invalid", "watchdog spec must be a YAML mapping");
  }

  const rawMessage = parsed["message"];
  if (rawMessage !== undefined && rawMessage !== null && typeof rawMessage !== "string") {
    throw new WatchdogJobsError("spec_invalid", "watchdog spec field 'message' must be a string", { field: "message" });
  }

  const rawContext = parsed["context"];
  if (rawContext !== undefined && rawContext !== null && !isRecord(rawContext)) {
    throw new WatchdogJobsError("spec_invalid", "watchdog spec field 'context' must be a mapping", { field: "context" });
  }
  const context = isRecord(rawContext) ? rawContext : {};
  if (
    context["message"] !== undefined &&
    context["message"] !== null &&
    typeof context["message"] !== "string"
  ) {
    throw new WatchdogJobsError("spec_invalid", "watchdog spec field 'context.message' must be a string", { field: "context.message" });
  }

  const rawTarget = parsed["target"];
  let target: { session: string } | null = null;
  if (typeof rawTarget === "string") {
    target = { session: rawTarget };
  } else if (rawTarget !== undefined && rawTarget !== null) {
    if (!isRecord(rawTarget) || typeof rawTarget["session"] !== "string") {
      throw new WatchdogJobsError(
        "spec_invalid",
        "watchdog spec field 'target' must be a session string or mapping with string 'session'",
        { field: "target" },
      );
    }
    target = { session: rawTarget["session"] };
  }

  return {
    target,
    message: typeof rawMessage === "string" ? rawMessage : null,
    context,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
