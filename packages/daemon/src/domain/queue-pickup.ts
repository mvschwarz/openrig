// S04 (OPR.0.5.5.4) — PICKUP RECEIPTS: derivation only. "A durable row nobody woke is
// indistinguishable from work in progress" — this module derives the distinction from facts
// the system already records (claimed_at, the transition log, last_heartbeat) against a
// config-keyed threshold. NO claimant-written receipt exists anywhere (a receipt a seat must
// remember to send would recreate the attention gap this kills), and NO sweep loop lives here
// (S02 owns the standing sweep; this module exports the INPUT contract it consumes).
//
// Working activity is positive liveness evidence, not proof of task progress, so it holds a claim only up to a
// ceiling (WORKING_ACTIVITY_CEILING_MINUTES). Otherwise the grace follows the latest meaningful queue change; an old note
// cannot keep the row working forever. Stalled-after-claim names this evidence
// without inferring idle/dead from age. Blocked remains parked; wake health is
// derived separately. A CLOSED row is terminal: the stall timer answers "is a
// claimant holding this obligation", and no obligation survives closure — a
// done item must never contradict its own waiting.state with stalled-after-claim.
// A claimed row whose owner reports outstanding input reads needs-input, with the reason, but the
// input signal can outlive its prompt, so the stall that would otherwise be read rides along as
// `stall` and recovery acts on it exactly as on stalled-after-claim.
// Legacy callers without timestamps retain count semantics.
// Queue-row last_heartbeat is formally superseded (2026-08-30, S24 F-14); readers remain
// null-tolerant. Wiring reopens only for the 0.5.7 mechanized-pull turn-end hook that knows the in-flight row,
// the first honest row-scoped writer. daemon-lifecycle-store.recordHeartbeat remains live and distinct.

import { SettingsStore } from "./user-settings/settings-store.js";
import { WORKFLOW_STEP_STUCK_THRESHOLD_SECONDS } from "./workflow-deadline.js";

export const PICKUP_STALL_THRESHOLD_KEY = "queue.pickup_stall_threshold_minutes";
export const DEFAULT_PICKUP_STALL_THRESHOLD_MINUTES = 3;
/** #2661 (b): how long a live background shell (the owner's turn is over, a shell it started still runs) counts as
 *  life past the stall threshold. A ceiling, so a forgotten shell still surfaces: CI watches, test suites and mutation
 *  runs seen in the field took 20-65 min. */
export const BACKGROUND_SHELL_GRACE_MINUTES = 60;
/** How long a managed preparation or a pending restore counts as life past the stall threshold. */
export const COMPACTION_RESTORE_GRACE_MINUTES = 20;
/** #331: how long working activity counts as life past the stall threshold, counted from the claim's own anchor (its last
 *  meaningful queue change), as the background-shell grace is. A ceiling, so "busy" can't hold a claim forever: the
 *  workflow deadline's fallback for a step with no closure_required_at. An explicit closure_required_at stays the claim's
 *  deadline (the overdue-claim rule). */
export const WORKING_ACTIVITY_CEILING_MINUTES = WORKFLOW_STEP_STUCK_THRESHOLD_SECONDS / 60;
/** A session's inbox check-in (queue_inbox_checkins) is written at most this often. The stuck sweep reads it in units of
 *  its unclaimed age; the pickup rule reads one as fresh for at least twice this, so an owner that keeps reading its queue
 *  doesn't read stalled between writes under a short threshold. */
export const INBOX_CHECKIN_WRITE_INTERVAL_MS = 60_000;

export interface PickupCompaction {
  stage: "compaction-preparing" | "restore-pending";
  since: number;
}

export type PickupCompactionReader = (session: string) => PickupCompaction | null;

export function readPickupCompaction(reader: PickupCompactionReader | undefined, session: string | null | undefined): PickupCompaction | null {
  if (!session) return null;
  try { return reader?.(session) ?? null; } catch { return null; }
}

export interface PickupReceipt {
  state: "unclaimed" | "working" | "needs-input" | "stalled-after-claim" | "parked" | "terminal";
  /** Present when waiting for input, stalled or terminal, working on a named grace (a background shell, a pending
   *  restore), or working because time the person spent answering a permission prompt isn't counted: the named
   *  evidence replacing the manual cross-surface join. */
  evidence?: string;
  /** needs-input only: the stall evidence this claim would read without the input wait. */
  stall?: string;
  /** #2661: working only on a bounded grace (a background shell, a pending managed restore, or an owner that picks up its
   *  work by polling and checked its queue just now), not on activity or queue motion. The sweep keeps an already open
   *  stall recovery open on it: a grace stops new detection, never resolves. "answered-wait": working only because the
   *  time the person spent answering a permission prompt isn't counted; that isn't evidence the work moved either. */
  grace?: "background-shell" | PickupCompaction["stage"] | "polling-check-in" | "answered-wait";
}

/** The closed states. The waiting view already reports every state outside
 *  pending/in-progress/blocked as "none (terminal obligation)"; the pickup
 *  receipt must not contradict it with a stall timer. `blocked` is NOT closed
 *  (it reads parked, and its wake health is derived separately). */
const CLOSED_PICKUP_STATES = ["done", "failed", "denied", "canceled", "handed-off"] as const;

export function isTerminalPickupState(state: string): boolean {
  return (CLOSED_PICKUP_STATES as readonly string[]).includes(state);
}

/** Threshold, FRESH-READ per call (the terminal.status_bar precedent: a config flip applies
 *  to the next read, no restart). Fail-open to the default on any resolution error. */
export function resolvePickupThresholdMinutes(): number {
  try {
    const v = new SettingsStore().resolveOne(PICKUP_STALL_THRESHOLD_KEY).value;
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_PICKUP_STALL_THRESHOLD_MINUTES;
  } catch {
    return DEFAULT_PICKUP_STALL_THRESHOLD_MINUTES;
  }
}

export interface PickupFacts {
  state: string;
  claimedAt: string | null | undefined;
  lastHeartbeat: string | null | undefined;
  /** Count of transitions strictly after the claim, excluding the claim's own transition. */
  postClaimMotionCount: number;
  lastMeaningfulAt?: string;
  activity?: string;
  needsInput?: number;
  needsInputReason?: string | null;
  /** #2661 (b): the owner is idle at the prompt with a live background shell, first seen at observedAt. */
  backgroundWork?: { observedAt: string } | null;
  compaction?: PickupCompaction | null;
  /** When the owner last read its own pending queue (queue_inbox_checkins), read only when it's needed: the
   *  claim is past its threshold and nothing here observes the owner's activity, as for a connected OpenRig's seat on a
   *  network hub, whose connector lists that queue every pass. Absent, nothing changes. */
  inboxCheckInAt?: () => string | null | undefined;
  /** How long the owner waited at permission prompts the person has since answered, between two times, and when the latest
   *  of those waits ended (AgentActivityStore.endedPersonWaits). Read only when it can change the reading: the claim reads
   *  stalled without it. That time was the person's to spend, so it isn't counted as the claimant's. Absent, nothing
   *  changes. Every surface that derives pickup state passes the same reader. */
  personWait?: (sinceMs: number, untilMs: number) => { waitedMs: number; lastEndedAt: string } | null | undefined;
  now?: Date;
  thresholdMinutes?: number;
  backgroundShellGraceMinutes?: number;
  compactionRestoreGraceMinutes?: number;
  workingCeilingMinutes?: number;
}

/** The ONE derivation rule — every projection surface (rowToItem, the pickup view lens, the
 *  S02 finding input) calls this same function, so the rule cannot drift between surfaces. */
export function derivePickup(facts: PickupFacts): PickupReceipt {
  const receipt = deriveClaimPickup(facts);
  if (!facts.claimedAt || (facts.needsInput ?? 0) <= 0 || !["working", "stalled-after-claim"].includes(receipt.state)) return receipt;
  return {
    state: "needs-input",
    evidence: facts.needsInputReason === "permission_request_unverified"
      ? "owner may need input (not verified: permission_request_unverified)"
      : facts.needsInputReason ? `owner needs input: ${facts.needsInputReason}` : "owner needs input",
    ...(receipt.state === "stalled-after-claim" ? { stall: receipt.evidence } : {}),
  };
}

type AnsweredWait = { waitedMs: number; lastEndedAt: string };

/** The claim's anchor: the latest of the claim, its last meaningful change and a heartbeat after the claim. */
function claimAnchor(facts: PickupFacts): number {
  const claimedMs = Date.parse(facts.claimedAt!);
  const heartbeatAfterClaim = !!facts.lastHeartbeat && Date.parse(facts.lastHeartbeat) > claimedMs;
  return Math.max(claimedMs, Date.parse(facts.lastMeaningfulAt ?? facts.claimedAt!), heartbeatAfterClaim ? Date.parse(facts.lastHeartbeat!) : claimedMs);
}

function deriveClaimPickup(facts: PickupFacts): PickupReceipt {
  // Time the owner spent at a permission prompt the person has since answered was the person's, so it isn't counted
  // against the claim. It's read only where it can change the reading: a claim that reads stalled without it. A prompt
  // still open is needs-input (derivePickup); an unreadable or unknown wait counts as none, as before.
  const without = claimPickup(facts, null);
  if (without.state !== "stalled-after-claim" || !facts.personWait) return without;
  let answered: AnsweredWait | null = null;
  try { answered = facts.personWait(claimAnchor(facts), (facts.now ?? new Date()).getTime()) ?? null; } catch { answered = null; }
  return answered && answered.waitedMs > 0 ? claimPickup(facts, answered) : without;
}

function claimPickup(facts: PickupFacts, answered: AnsweredWait | null): PickupReceipt {
  if (facts.state === "blocked") return { state: "parked" };
  if (isTerminalPickupState(facts.state)) {
    return { state: "terminal", evidence: `closed (${facts.state})` };
  }
  if (!facts.claimedAt) return { state: "unclaimed" };
  const now = facts.now ?? new Date();
  const claimedMs = Date.parse(facts.claimedAt);
  // Keep this null arm for the 0.5.7 mechanized-pull turn-end hook that knows the in-flight row;
  // it is the first honest row-scoped writer, and wiring reopens only in that slice.
  const heartbeatAfterClaim =
    !!facts.lastHeartbeat && Date.parse(facts.lastHeartbeat) > claimedMs;
  const working = facts.activity === "working" && !facts.needsInput;
  // Legacy callers without a timestamp retain their historical count contract, working activity included.
  if (facts.lastMeaningfulAt === undefined && (working || facts.postClaimMotionCount > 0 || heartbeatAfterClaim)) return { state: "working" };
  const thresholdMs = (facts.thresholdMinutes ?? resolvePickupThresholdMinutes()) * 60_000;
  const anchor = claimAnchor(facts);
  const ageMs = now.getTime() - anchor;
  if (ageMs <= thresholdMs) return { state: "working" };
  // The threshold, and every ceiling counted from the claim's anchor, see only the time that wasn't the person's answered
  // wait. The anchor itself doesn't move (nothing here claims progress), and the evidence names both times: the wall time
  // since the claim's last queue change, and how much of it counted.
  const waitedMs = Math.min(Math.max(answered?.waitedMs ?? 0, 0), ageMs);
  const chargedMs = ageMs - waitedMs;
  const wallMinutes = Math.floor(ageMs / 60_000);
  const waitedNote = answered && waitedMs > 0
    ? `${Math.floor(waitedMs / 60_000)} min of it waiting on the person at a permission prompt, answered by ${answered.lastEndedAt}, not counted (${Math.floor(chargedMs / 60_000)} min counted)`
    : null;
  const withWait = (text: string) => waitedNote ? `${text}; ${waitedNote}` : text;
  // Past the threshold by the wall clock, so it's working only because the answered wait isn't counted.
  if (chargedMs <= thresholdMs) return { state: "working", evidence: withWait(`no meaningful queue change for ${wallMinutes} min`), grace: "answered-wait" };
  const past: string[] = [];
  // #331: working activity is life past the threshold up to its ceiling, counted from the same anchor, so a seat that
  // is busy on other work (or on a long turn) can't keep this claim from ever reading stalled.
  if (working) {
    const ceiling = facts.workingCeilingMinutes ?? WORKING_ACTIVITY_CEILING_MINUTES;
    if (chargedMs <= ceiling * 60_000) {
      // Past the ceiling by the wall clock, it's working only because the answered wait isn't counted.
      return waitedNote ? { state: "working", evidence: withWait(`working activity; no meaningful queue change for ${wallMinutes} min`),
        ...(ageMs > ceiling * 60_000 ? { grace: "answered-wait" as const } : {}) } : { state: "working" };
    }
    past.push(`working activity past its ${ceiling} min ceiling`);
  }
  // #2661: two signals the daemon owns are life past the threshold, each up to its ceiling. A pending input keeps
  // today's needs-input reading (derivePickup), so neither applies with one.
  // (b) a background shell: its window is counted from the claim's own anchor (the same one the stall uses), never from
  //     the current shell's start, so a shell that never ends, or one restarted each turn, cannot hold a claim forever.
  // (c) managed compaction: counted from the preparation attempt's start, or from when the restore became owed.
  // An owner whose activity nothing here observes, but which read its own pending queue just now, is reading its work: a
  // connected OpenRig's connector does that every pass while its report of this item waits its turn. That's life up to the
  // working ceiling from the claim's anchor, as working activity is. "Just now" is the threshold, or twice the check-in's
  // write interval when that's longer, so a short threshold doesn't fall between writes. One that stopped reading (a dead
  // connector) is raised as before, and its last read is named for whoever recovers it.
  const unobserved = facts.activity === undefined || facts.activity === "unknown";
  const checkIn = unobserved && !facts.needsInput ? facts.inboxCheckInAt?.() ?? null : null;
  const checkInMs = checkIn ? Date.parse(checkIn) : NaN;
  const checkedInNow = Number.isFinite(checkInMs)
    && now.getTime() - checkInMs <= Math.max(thresholdMs, 2 * INBOX_CHECKIN_WRITE_INTERVAL_MS);
  if (!facts.needsInput) {
    const preparing = facts.compaction?.stage === "compaction-preparing";
    for (const g of [
      { on: checkedInNow, sinceMs: anchor + waitedMs, claim: true, grace: "polling-check-in" as const,
        ceiling: facts.workingCeilingMinutes ?? WORKING_ACTIVITY_CEILING_MINUTES,
        live: (m: number) => `owner checked its queue at ${checkIn} (it picks up its work by polling; its activity isn't observed here); no queue change for ${m} min`,
        over: (m: number, c: number) => `owner still checks its queue (last at ${checkIn}), past its ${c} min ceiling (${m} min since the claim's last queue change)` },
      { on: !!facts.backgroundWork, sinceMs: anchor + waitedMs, claim: true, grace: "background-shell" as const,
        ceiling: facts.backgroundShellGraceMinutes ?? BACKGROUND_SHELL_GRACE_MINUTES,
        live: (m: number) => `owner idle at prompt with a live background shell; no queue change for ${m} min`,
        over: (m: number, c: number) => `background shell live, past its ${c} min ceiling (${m} min since the claim's last queue change)` },
      { on: !!facts.compaction, sinceMs: facts.compaction?.since ?? NaN, claim: false,
        grace: facts.compaction?.stage,
        ceiling: facts.compactionRestoreGraceMinutes ?? COMPACTION_RESTORE_GRACE_MINUTES,
        live: (m: number) => preparing
          ? `managed compaction preparation underway for ${m} min` : `managed post-compaction restore owed for ${m} min`,
        over: (m: number, c: number) => preparing
          ? `managed preparation underway ${m} min, past its ${c} min ceiling` : `managed restore owed ${m} min, past its ${c} min ceiling` },
    ]) {
      if (!g.on || !Number.isFinite(g.sinceMs)) continue;
      // A claim's grace counts without the answered wait (sinceMs), and its words give the wall time since the claim's
      // last queue change, with the wait named.
      const m = g.claim ? wallMinutes : Math.max(0, Math.floor((now.getTime() - g.sinceMs) / 60_000));
      if (now.getTime() - g.sinceMs <= g.ceiling * 60_000) {
        const live = `${g.live(m)} (grace ${g.ceiling} min)`;
        return { state: "working", evidence: g.claim ? withWait(live) : live, grace: g.grace };
      }
      past.push(g.over(m, g.ceiling));
    }
    if (Number.isFinite(checkInMs) && !checkedInNow) past.push(`owner last checked its queue at ${checkIn}`);
  }
  const base = facts.lastMeaningfulAt === undefined
    ? `claimed ${wallMinutes} min ago, zero substantive transitions since`
    : `no meaningful queue change for ${wallMinutes} min; owner activity ${facts.activity ?? "unknown"} (queue age does not prove idle)`;
  return { state: "stalled-after-claim", evidence: [base, ...(waitedNote ? [waitedNote] : []), ...past].join("; ") };
}

/** S02 INPUT CONTRACT — the finding shape the standing sweep consumes (routed to the claimant
 *  first, then its orchestrator — the ROUTING is S02's; this is a pure library shape, no loop,
 *  no scheduler). Returns null for anything not stalled. */
export interface StalledPickupFinding {
  kind: "stalled-after-claim";
  /** The claimant (the row's destination — the seat that claimed and went quiet). */
  target: string;
  qitemId: string;
  evidence: string;
}

export function stalledPickupFinding(item: {
  qitemId: string;
  destinationSession?: string | null;
  pickup?: PickupReceipt;
}): StalledPickupFinding | null {
  const pickup = item.pickup;
  const stall = pickup?.state === "stalled-after-claim" ? pickup.evidence ?? "" : pickup?.state === "needs-input" ? pickup.stall : undefined;
  if (stall === undefined) return null;
  return {
    kind: "stalled-after-claim",
    target: item.destinationSession ?? "",
    qitemId: item.qitemId,
    evidence: pickup!.state === "needs-input" ? `${stall}; ${pickup!.evidence}` : stall,
  };
}
