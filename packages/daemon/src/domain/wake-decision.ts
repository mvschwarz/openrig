// One decision for every place OpenRig starts an agent's turn on its own: the queue's wake, the watchdog's reminders,
// the ladder's retries, the stuck sweep's findings, the notices, compaction and a cold start. Each of those used to
// decide for itself and read "unknown" its own way; this is where the rule lives, so a decider asks instead of judging.
//
// It doesn't route, type or launch anything. It answers one question, "should this wake happen now?", from the seat's
// identity and three records: the rig's delivery drain, a dated provider hold (provider-holds-store.ts) and the earlier
// attempts at the same wake (wake-attempts-store.ts). The reader does point lookups only: this runs on the watchdog's
// 1 s tick and inside the queue's write path, so it must stay cheap.
//
// The rules, in order:
//   1. A rig delivery drain or an unreachable terminal server defers the wake. Nothing is spent; the wake stays owed.
//      A send someone asked for explicitly passes the drain, as the routes' own drain exemption lets it.
//   2. A dated provider hold (a usage limit until its reset, a provider error or a sign-out until its next check) holds
//      the wake until then. A send someone asked for explicitly is never held: it goes, and says the seat is held.
//   3. A wake already delivered on the same evidence, with no newer evidence, isn't repeated. Only a positive
//      "nothing reached it" (or a guard that held it, writing nothing) makes it eligible again; an uncertain receipt is
//      never resent automatically while its record is kept (records last only as long as retention keeps them). A held
//      or deferred wake is still owed: its verdict never counts as a delivery, so it is considered again when the hold
//      ends or the drain is released.
//   4. Unknown activity delivers, and says so. Unknown never silently suppresses a wake.
// Native permission prompts are still refused where they always were, by the send's readiness check; a stopped seat is
// never launched by this; a conversation is never replaced by a fresh run.

import { createHash } from "node:crypto";
import type { DeliveryFact } from "./connection-contract.js";

/** What kind of turn the wake starts. The decision treats them alike today; the attempt record keeps them apart. */
export type WakeKind =
  | "work-wake"
  | "reminder"
  | "retry"
  | "escalation-notice"
  | "notice"
  | "compaction"
  | "recovery"
  | "relaunch"
  /** A person's or agent's own message (rig send), or one held and offered again: recorded, always explicit intent. */
  | "message";

/** A seat by its stable identity: the node, and the occupant's tenure. Never an address string. */
export interface WakeSeat {
  nodeId: string;
  /** The current occupant's tenure (`generationUuid`); null when the ledger can't say. */
  generation: string | null;
  /** The session the wake reaches, for the drain's check. */
  sessionName: string;
  /** The seat's connection id at a network hub, for a seat bound to one: the hub's name for the same agent. Core holds
   *  no bound connection id yet, so this stays unset until the network binding supplies it. */
  hubConnectionId?: string | null;
}

/** The seat's activity as the decider read it. The decision doesn't read activity itself. */
export type WakeActivity = "working" | "idle" | "needs-input" | "unknown";

export interface WakeRequest {
  seat: WakeSeat;
  /** Who is deciding: `queue`, `watchdog:<policy>`, `ladder`, `sweep`, `notice:<name>`, `compaction`, `cold-start`, ... */
  decider: string;
  kind: WakeKind;
  /** What the wake is about: a qitem id, a watchdog job id, a notice key. */
  subject: string;
  /** What the decider saw that makes it want to wake now. The same key twice is the same evidence. */
  evidenceKey: string;
  activity?: WakeActivity;
  /** A person or an agent asked for this send in so many words (`rig send`, an urgent send). */
  explicit?: boolean;
  /** A watchdog job id, for the drain's review-job exception. */
  jobId?: string;
  now: Date;
}

export type ProviderHoldKind = "usage_limit" | "provider_error" | "signed_out" | "billing";

export interface ActiveProviderHold {
  holdId: string;
  kind: ProviderHoldKind;
  /** ISO time the hold ends, or its next check. */
  holdUntil: string;
}

/** The latest attempt at the same wake (same decider, subject and evidence). */
export interface PriorAttempt {
  attemptId: string;
  verdict: WakeVerdict["verdict"];
  /** What the route said happened, once a receipt arrived; null while none has. */
  fact: DeliveryFact | null;
  /** Whether the verdict acted. While it didn't (recorded only), the path went ahead whatever the verdict, so an attempt
   *  with no receipt is a send in flight or one whose outcome was never learned. */
  enforced: boolean;
}

export interface WakeDecisionReader {
  /** The rig delivery drain or an unreachable terminal server holds this session (RigDeliveryDrainStore.holds). */
  drainHolds(sessionName: string, jobId?: string): boolean;
  activeProviderHold(seat: WakeSeat, now: Date): ActiveProviderHold | null;
  /** The prior attempt that decides a repeat: the newest that acted and may have reached the seat (no receipt, or one in
   *  MAY_HAVE_REACHED), else the newest that acted at all. An attempt that didn't act (an enforced hold, defer or skip
   *  with no receipt) never hides an earlier one. */
  latestAttempt(attemptKey: string): PriorAttempt | null;
}

export type WakeVerdict =
  | {
      verdict: "deliver";
      reason: "ordinary" | "retry-after-not-delivered" | "unknown-activity-fail-open" | "explicit-while-held";
      holdId?: string;
    }
  | { verdict: "hold"; reason: ProviderHoldKind; holdId: string; until: string }
  | { verdict: "defer"; reason: "rig-delivery-drain" }
  | { verdict: "skip"; reason: "already-delivered-on-this-evidence"; priorAttemptId: string };

export interface WakeDecision {
  attemptKey: string;
  verdict: WakeVerdict;
}

/** The facts after which the same wake mustn't be sent again on the same evidence: it may have reached the seat. An
 *  uncertain one (`failed-effect-unknown`, `unknown`, or no receipt at all) is never resent automatically while its record
 *  is kept: only new evidence or an explicit send is a new wake. Records last only as long as retention keeps them
 *  (WakeAttemptsStore.prune), so this is not a permanent guarantee against a repeat. A guard's `held` wrote nothing, so the wake is still
 *  owed and is considered again; so is a positive `not-delivered`. */
const MAY_HAVE_REACHED: ReadonlySet<DeliveryFact> = new Set([
  "accepted",
  "queued-not-started",
  "turn-started",
  "failed-effect-unknown",
  "unknown",
]);

/** The idempotency key for a wake: the same decider, recipient seat, subject and evidence give the same key. The seat
 *  is its node, not its occupant: a new occupant of the same seat doesn't make an uncertain wake sendable again. */
export function wakeAttemptKey(decider: string, nodeId: string, subject: string, evidenceKey: string): string {
  return createHash("sha256").update(`${decider}\u0000${nodeId}\u0000${subject}\u0000${evidenceKey}`).digest("hex").slice(0, 32);
}

export function decideWake(request: WakeRequest, reader: WakeDecisionReader): WakeDecision {
  const attemptKey = wakeAttemptKey(request.decider, request.seat.nodeId, request.subject, request.evidenceKey);
  const decision = (verdict: WakeVerdict): WakeDecision => ({ attemptKey, verdict });

  if (!request.explicit && reader.drainHolds(request.seat.sessionName, request.jobId)) {
    return decision({ verdict: "defer", reason: "rig-delivery-drain" });
  }

  const hold = reader.activeProviderHold(request.seat, request.now);
  if (hold && !request.explicit) {
    return decision({ verdict: "hold", reason: hold.kind, holdId: hold.holdId, until: hold.holdUntil });
  }

  const prior = reader.latestAttempt(attemptKey);
  // The receipt is what really happened, whatever the verdict proposed (while verdicts are only recorded, a path may
  // have sent what the decision would have skipped). With no receipt, an attempt that acted (delivered, or recorded
  // only, so its path went ahead) is a wake in flight or one whose outcome was never learned: it isn't sent twice. The
  // reader returns the attempt that may have reached the seat before any later one that positively didn't.
  const reached = prior !== null
    && (prior.fact !== null ? MAY_HAVE_REACHED.has(prior.fact) : prior.verdict === "deliver" || !prior.enforced);
  if (prior && reached && !request.explicit) {
    return decision({ verdict: "skip", reason: "already-delivered-on-this-evidence", priorAttemptId: prior.attemptId });
  }

  if (hold) return decision({ verdict: "deliver", reason: "explicit-while-held", holdId: hold.holdId });
  if (prior && (prior.fact === "not-delivered" || prior.fact === "held")) {
    return decision({ verdict: "deliver", reason: "retry-after-not-delivered" });
  }
  if (request.activity === "unknown") return decision({ verdict: "deliver", reason: "unknown-activity-fail-open" });
  return decision({ verdict: "deliver", reason: "ordinary" });
}
