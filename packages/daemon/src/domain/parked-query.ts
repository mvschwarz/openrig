// OPR.0.5.5.19 A7 — THE PARKED QUERY, the flagship consumer (founder's one-command ask):
// "are we parked?" at rig level, "is this seat parked?" at seat level. PARKED is a
// DERIVED DIAGNOSIS (the taxonomy's rule — computed at read time, never stored):
// (activity = idle-at-prompt OR needs-input pending) × (open obligations exist).
//
// THE JOIN LIVES HERE, not in SeatActivityService — the oracle's non-inference contract
// holds; this module receives an obligation READER and never writes queue state.
//
// AM-3 (verdict 1229a4b7): parked inherits BOTH inputs' error terms, and the obligation
// face has measured dishonesty modes (stale blockedOn surviving closure, bare-scope
// false absences, limit truncation). So the query NAMES its obligation scope, guards the
// limit with a returned-count-under-limit check, and returns CONFIDENCE FOR BOTH INPUTS
// — a false NOT-PARKED from a missed obligation is the founder's undetected-park class
// rebuilt one level up; this output makes that failure visible rather than possible.
//
// S19 A7 RED: unwired.

import type { ArbitratedSeatState, NeedsInput } from "./activity-taxonomy.js";
import { isTypedGateBlocker, typedGateBlockerPrefix } from "@openrig/work-rules/queue-blocker";

/** One open obligation row from the queue's obligation face. HELD rows (state=blocked —
 *  the deliberate queue-level hold with an owner and a resolution path) are the
 *  vocabulary's NOT-parked case and are surfaced separately, never counted as
 *  park-driving. */
export interface ObligationRow {
  qitemId: string;
  state: "pending" | "in-progress" | "blocked";
  summary?: string | null;
  /** What the row is blocked on, when the reader carries it. */
  blockedOn?: string | null;
  /** The row's last update, when the reader carries it: a hold's age. */
  updatedAt?: string | null;
}

/** #1933: a hold on an `external:` typed gate with no recorded wake waits on an outside event by the owner's choice.
 *  It is shown, never reminded; `rig queue resolve <id> --decision …` ends it. So is a hold on another host's item
 *  (`host:`), which this daemon checks and resumes itself. Anything else keeps today's reading. */
function isEventOnlyHold(blockedOn: string | null | undefined, wake: ParkWakeDiagnosis | null): boolean {
  return wake === null && typeof blockedOn === "string" && isTypedGateBlocker(blockedOn)
    && ["external:", "host:"].includes(typedGateBlockerPrefix(blockedOn) ?? "");
}

export interface ParkWakeDiagnosis {
  kind: "watchdog" | "timer" | "blocker";
  ref: string;
  live: boolean;
  phase?: "armed" | "fired";
  deliveryStatus?: string | null;
  unconsumed: boolean;
  recoveryOwner?: "queue-stuck-sweep";
  expiresAt?: string;
  /** #4712: the row's blocker waits in a loop of rows blocked on each other (first row repeated at the end). A blocker
   *  wake in a loop is never live; a timer or watchdog keeps its own liveness. */
  blockerLoop?: string[];
  /** #4712: with `blockerLoop`, every row from the blocker through the loop, each once. */
  blockerPath?: string[];
  /** #4712: the loop check couldn't be read: whether the blocker chain loops is unknown (a blocker wake is not live). */
  blockerLoopUnavailable?: true;
}

export interface HeldObligation extends ObligationRow {
  state: "blocked";
  wake: ParkWakeDiagnosis | null;
  healthy: boolean;
  /** Present when the row is healthy because its owner's own active repeating reminder keeps waking it. */
  servedByOwnReminder?: true;
  /** Present when the row is healthy as an event-only hold: an `external:` gate with no recorded wake (#1933). */
  eventOnly?: true;
}

export interface ObligationRead {
  /** The rows the reader returned (bounded by `limit`). */
  rows: ObligationRow[];
  /** The bound the reader applied — the guard input. */
  limit: number;
}

export interface ParkedQueryDeps {
  getSeatState: (seatNodeId: string) => ArbitratedSeatState | null;
  /** The obligation face, scoped destination + open-state; the query never widens or
   *  narrows this silently — the scope string in the result names exactly what ran. */
  listOpenObligations: (destinationSession: string, limit: number) => ObligationRead;
  /** Optional only for pre-073 fixtures. Missing is honestly wakeless. */
  getParkWake?: (qitemId: string) => unknown;
  /** Whether the row's own owner is still being woken by the active repeating reminder attached to it, and that
   *  reminder's latest delivery reached them. Missing means no such exemption. */
  servedByOwnReminder?: (qitemId: string) => boolean;
}

export interface SeatParkedDiagnosis {
  seatNodeId: string;
  sessionName: string;
  /** true / false, or "indeterminate" when an input cannot support the verdict. */
  parked: boolean | "indeterminate";
  reason: string;
  activity: {
    value: string;
    needsInput: NeedsInput;
    decidedBy: string | null;
    confidence: "oracle" | "unknown";
    /** When the arbitrated state last changed (activity, or needs-input count, reason or evidence rung). For a stopped
     *  seat, when its current waiting state began. Null without a state. */
    since: string | null;
    /** #2661 (b): a background shell outlives the turn, first seen at observedAt; null otherwise. The verdict does
     *  not change on it: the parked-owner consumer gives it a bounded grace. */
    backgroundWork: { rung: string; observedAt: string } | null;
    /** A typed usage limit holds the seat (it can't take work until its reset). */
    usageLimit?: boolean;
  };
  obligations: {
    /** The EXACT scope that ran — named, so a false absence is auditable. */
    scope: string;
    openCount: number;
    heldCount: number;
    unhealthyHeldCount: number;
    /** false when returned == limit: the count may be truncated (never silently). */
    complete: boolean;
    limit: number;
    items: ObligationRow[];
    held: HeldObligation[];
  };
  confidence: { activity: "high" | "none"; obligations: "complete" | "truncation-possible" | "unavailable" };
}

/** What "idle" means wherever a seat's idleness is acted on, by the same diagnosis the parked-owner consumer reads: its
 *  activity is known (unknown or stale is never idle), it's idle at its prompt with no input pending, no background work and
 *  no usage limit, and its obligations were read completely. What it holds then (nothing, or only waits) is each caller's
 *  own condition. A working seat is never idle. */
/** The fields idleAtPromptWithNothingPending reads: a whole SeatParkedDiagnosis fits, and so does a consumer's own view of
 *  one (the parked-owner consumer's, where `complete` may be absent: an absent `complete` reads as not complete). */
export interface IdlePromptDiagnosis {
  parked: boolean | "indeterminate";
  activity: {
    value: string;
    needsInput: { count: number; reason?: string | null };
    /** Anything but "oracle" (absent included) isn't an idle reading to trust. */
    confidence?: string;
    backgroundWork?: { observedAt?: string } | null;
    usageLimit?: boolean;
  };
  obligations: { complete?: boolean };
}

export function idleAtPromptWithNothingPending(diagnosis: IdlePromptDiagnosis): boolean {
  const { activity } = diagnosis;
  return diagnosis.parked !== "indeterminate" && activity.confidence === "oracle" && activity.value === "idle-at-prompt"
    && activity.needsInput.count === 0 && !activity.backgroundWork && !activity.usageLimit
    && !/usage.?limit/i.test(activity.needsInput.reason ?? "")
    && diagnosis.obligations.complete === true;
}

/** A seat idle at its prompt with nothing pending (idleAtPromptWithNothingPending) and no work: no held row (that's
 *  waiting) and no open row other than information (`informational`, such as a notice OpenRig sent it). */
export function idleWithNoWork(diagnosis: IdlePromptDiagnosis & { obligations: { held: readonly unknown[]; items: readonly { qitemId: string }[] } },
  informational: (qitemId: string) => boolean = () => false): boolean {
  return idleAtPromptWithNothingPending(diagnosis)
    && diagnosis.obligations.held.length === 0 && diagnosis.obligations.items.every((row) => informational(row.qitemId));
}

export interface RigParkedDiagnosis {
  parked: boolean | "indeterminate";
  reason: string;
  seats: SeatParkedDiagnosis[];
}

export const PARKED_OBLIGATION_LIMIT = 500;

const HELD_REMEDY = "Remedy: attach a live watchdog id, arm an atomic timer, or name a live blocker qitem. The queue is a conveyor: work with a workspace home that is deferred/not-imminent belongs in its workspace mission/slice, not in HELD.";

function parseWake(value: unknown): ParkWakeDiagnosis | null {
  if (!value || typeof value !== "object") return null;
  const wake = value as Record<string, unknown>;
  if (!(["watchdog", "timer", "blocker"] as unknown[]).includes(wake.kind)) return null;
  if (typeof wake.ref !== "string" || typeof wake.live !== "boolean") return null;
  return {
    kind: wake.kind as ParkWakeDiagnosis["kind"],
    ref: wake.ref,
    live: wake.live,
    phase: wake.phase === "armed" || wake.phase === "fired" ? wake.phase : undefined,
    deliveryStatus: typeof wake.deliveryStatus === "string" ? wake.deliveryStatus : null,
    unconsumed: wake.unconsumed === true,
    ...(wake.recoveryOwner === "queue-stuck-sweep" ? { recoveryOwner: "queue-stuck-sweep" as const } : {}),
    ...(typeof wake.expiresAt === "string" ? { expiresAt: wake.expiresAt } : {}),
    ...(Array.isArray(wake.blockerLoop) && wake.blockerLoop.every((id) => typeof id === "string")
      ? { blockerLoop: wake.blockerLoop as string[] } : {}),
    ...(Array.isArray(wake.blockerPath) && wake.blockerPath.every((id) => typeof id === "string")
      ? { blockerPath: wake.blockerPath as string[] } : {}),
    ...(wake.blockerLoopUnavailable === true ? { blockerLoopUnavailable: true as const } : {}),
  };
}

/** #4712: one line per held row whose blocker waits in a loop, naming the loop; empty when there is none. */
export function blockerLoopLines(held: Array<{ qitemId: string; blockedOn?: string | null; wake: ParkWakeDiagnosis | null }>): string[] {
  return held.filter((row) => row.wake?.blockerLoop).map((row) => {
    const wake = row.wake!;
    const loop = wake.blockerLoop!;
    // A timer or watchdog still wakes the owner; only the blocker never releases the row.
    const backstop = wake.kind !== "blocker" && wake.live ? ` Its ${wake.kind} ${wake.ref} still wakes the owner.` : "";
    return loop.includes(row.qitemId)
      ? `${row.qitemId} is in a blocker loop (${loop.join(" -> ")}): no row in it can release the next.${backstop}`
      : `${row.qitemId} waits on ${row.blockedOn ?? wake.blockerPath?.[0] ?? wake.ref}, which leads into a blocker loop (${loop.join(" -> ")}): its blocker will not release it.${backstop}`;
  });
}

const LOOP_REMEDY = "Break the loop: close one row in it, or re-park it on the work the loop is waiting for.";

export function diagnoseSeatParked(
  deps: ParkedQueryDeps,
  seat: { seatNodeId: string; sessionName: string },
): SeatParkedDiagnosis {
  const state = deps.getSeatState(seat.seatNodeId);
  // The reader leaves out a wake escalation about this seat's own prompt that nobody holds; one its owner holds stays
  // (queue-repository listOpenObligations).
  const scope = `destination=${seat.sessionName} state=pending,in-progress,blocked excluding=unheld-own-prompt-alerts,roster-ready-notices limit=${PARKED_OBLIGATION_LIMIT}`;
  const read = deps.listOpenObligations(seat.sessionName, PARKED_OBLIGATION_LIMIT);
  const held: HeldObligation[] = read.rows.filter((r) => r.state === "blocked").map((row) => {
    const wake = parseWake(deps.getParkWake?.(row.qitemId));
    const healthy = wake?.live === true && (!wake.unconsumed || wake.recoveryOwner === "queue-stuck-sweep");
    // A fired reminder reads spent to the wake status, but one that is still active, aimed at this owner and
    // delivering keeps waking them: the row is waiting, not stranded.
    const served = !healthy && deps.servedByOwnReminder?.(row.qitemId) === true;
    const eventOnly = !healthy && !served && isEventOnlyHold(row.blockedOn, wake);
    return { ...row, state: "blocked", wake, healthy: healthy || served || eventOnly,
      ...(served ? { servedByOwnReminder: true as const } : {}), ...(eventOnly ? { eventOnly: true as const } : {}) };
  });
  const unhealthyHeld = held.filter((row) => !row.healthy);
  // A hold's blocker and age are shown with the hold; open rows keep their face as it was.
  const open = read.rows.filter((r) => r.state !== "blocked").map(({ blockedOn: _blockedOn, updatedAt: _updatedAt, ...row }) => row);
  const complete = read.rows.length < read.limit;

  const obligations: SeatParkedDiagnosis["obligations"] = {
    scope,
    openCount: open.length,
    heldCount: held.length,
    unhealthyHeldCount: unhealthyHeld.length,
    complete,
    limit: read.limit,
    items: open,
    held,
  };

  // A typed usage limit is positive evidence the turn ended: the seat reads unknown (a limit is neither work nor rest),
  // but it's stopped at its limit, so its open work is parked and reminded as an idle seat's is.
  const limit = state?.usageLimit ?? null;
  const activityKnown = state !== null && (state.activity !== "unknown" || limit !== null);
  const activity: SeatParkedDiagnosis["activity"] = {
    value: state?.activity ?? "unknown",
    needsInput: state?.needsInput ?? { count: 0, reason: null },
    decidedBy: state?.decidedBy ?? null,
    confidence: activityKnown ? "oracle" : "unknown",
    since: state?.changedAt ?? null,
    backgroundWork: state?.backgroundWork ?? null,
    usageLimit: limit !== null,
  };
  const confidence: SeatParkedDiagnosis["confidence"] = {
    activity: activityKnown ? "high" : "none",
    obligations: complete ? "complete" : "truncation-possible",
  };

  // The diagnosis: (idle-at-prompt OR needs-input pending) × open obligations.
  // Activity-unknown can never support a verdict — INDETERMINATE, never a guessed
  // NOT-PARKED (the founder's undetected-park class rebuilt one level up).
  // Truncation only UNDERCOUNTS obligations, so a positive verdict stands under it.
  if (!activityKnown) {
    return {
      seatNodeId: seat.seatNodeId,
      sessionName: seat.sessionName,
      parked: "indeterminate",
      reason: `activity is unknown for ${seat.sessionName} — the oracle cannot support a parked verdict (obligation face read anyway: ${open.length} open, ${held.length} held)`,
      activity,
      obligations,
      confidence,
    };
  }

  const stopped = state.activity === "idle-at-prompt" || state.needsInput.count > 0 || limit !== null;
  const parked = stopped && (open.length > 0 || unhealthyHeld.length > 0);
  const unconsumed = unhealthyHeld.filter((row) => row.wake?.unconsumed);
  const served = held.filter((row) => row.servedByOwnReminder).length;
  const eventOnlyCount = held.filter((row) => row.eventOnly).length;
  // A held row kept healthy by a live timer or watchdog can still wait on a loop: its loop is named too.
  const loops = blockerLoopLines(held);
  // A blocker wake whose loop check couldn't be read is not counted healthy: say why, rather than call it loop-free.
  const unknownLoops = held.filter((row) => row.wake?.blockerLoopUnavailable && row.wake.kind === "blocker")
    .map((row) => `${row.qitemId} waits on ${row.wake!.ref}, but whether its blocker chain loops couldn't be read: the hold isn't counted as live.`);
  const loopNote = [...(loops.length > 0 ? [`${loops.join(" ")} ${LOOP_REMEDY}`] : []), ...unknownLoops].join(" ");
  const remedy = loopNote ? `${loopNote} ${HELD_REMEDY}` : HELD_REMEDY;
  const healthyLoopNote = loopNote ? `. ${loopNote}` : "";
  const reason = parked
    ? state.needsInput.count > 0
      ? `needs-input (${state.needsInput.reason ?? "unanswered block"}) with ${open.length} open obligation(s) and ${unhealthyHeld.length} unhealthy HELD row(s) — ${unconsumed.length > 0 ? `${unconsumed.length} wake(s) fired but remain unconsumed. ` : ""}${remedy}`
      : `${limit ? `at its usage limit (${limit.resetsAt ? `resets ${limit.resetsAt}` : "no reset stated"})` : "idle-at-prompt"} with ${open.length} open obligation(s) and ${unhealthyHeld.length} unhealthy HELD row(s) — ${unconsumed.length > 0 ? `${unconsumed.length} wake(s) fired but remain unconsumed. ` : ""}${remedy}`
    : stopped
      ? held.length > 0
        ? served > 0 || eventOnlyCount > 0
          ? `stopped with ${held.length} HELD row(s), all healthy: ${held.length - served - eventOnlyCount} with a live wake${served > 0 ? `, ${served} served by its own repeating reminder` : ""}${eventOnlyCount > 0 ? `, ${eventOnlyCount} waiting on an external event (shown, not reminded)` : ""} — not parked${healthyLoopNote}`
          : `stopped with ${held.length} HELD row(s), all healthy with a live wake — not parked${healthyLoopNote}`
        : "stopped but the board is clean"
      : `working — not parked`;

  return {
    seatNodeId: seat.seatNodeId,
    sessionName: seat.sessionName,
    parked,
    reason,
    activity,
    obligations,
    confidence,
  };
}

export function diagnoseRigParked(
  deps: ParkedQueryDeps,
  seats: Array<{ seatNodeId: string; sessionName: string }>,
): RigParkedDiagnosis {
  const diagnoses = seats.map((s) => diagnoseSeatParked(deps, s));
  const parkedSeats = diagnoses.filter((d) => d.parked === true);
  const indeterminate = diagnoses.filter((d) => d.parked === "indeterminate");
  if (parkedSeats.length > 0) {
    return {
      parked: true,
      reason: `${parkedSeats.length} seat(s) parked: ${parkedSeats.map((d) => d.sessionName).join(", ")}`,
      seats: diagnoses,
    };
  }
  if (indeterminate.length > 0) {
    // An unreadable seat can hide a park — the rig verdict must not claim all-clear.
    return {
      parked: "indeterminate",
      reason: `no seat is provably parked, but ${indeterminate.length} seat(s) are indeterminate (${indeterminate.map((d) => d.seatNodeId).join(", ")}) — not an all-clear`,
      seats: diagnoses,
    };
  }
  return { parked: false, reason: "no seat is parked", seats: diagnoses };
}
