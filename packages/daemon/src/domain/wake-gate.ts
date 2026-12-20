// Where a wake path asks the one decision (wake-decision.ts) and leaves its record (wake-records.ts). A path calls
// `consider` just before it would put input into a seat, and reports what the route said with `complete`.
//
// For now the verdict is recorded beside the path's own checks, and the path does what it always did: the record shows
// what the one decision would have done, so it can be compared with today's behaviour before it takes over. Recording
// never stands in a wake's way: a failure to record is logged and the wake goes ahead.

import { isQueueOnlyDeliveryCode } from "./watchdog-history-log.js";
import { decideWake, type WakeDecision, type WakeDecisionReader, type WakeRequest, type WakeSeat } from "./wake-decision.js";
import type { AttemptRoute, WakeAttemptsStore, WakeReceipt } from "./wake-records.js";
import type { DeliveryFn, DeliveryOutcome } from "./watchdog-policy-engine.js";

export interface WakeConsideration {
  decision: WakeDecision | null;
  attemptId: string | null;
}

export interface WakeGateDeps {
  reader: WakeDecisionReader;
  attempts: WakeAttemptsStore;
  /** The seat's stable identity for a session name, or null when no node is known for it. */
  seatOf: (sessionName: string) => WakeSeat | null;
  now?: () => Date;
}

export type WakeAsk = Omit<WakeRequest, "seat" | "now"> & { sessionName: string; route?: AttemptRoute | null;
  /** The seat, when the path already resolved its stable identity (a cold start of a seat that has never run has no
   *  session to look it up by). */
  seat?: WakeSeat };

export class WakeGate {
  private readonly now: () => Date;
  constructor(private readonly deps: WakeGateDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  consider(ask: WakeAsk): WakeConsideration {
    try {
      const seat = ask.seat ?? this.deps.seatOf(ask.sessionName);
      if (!seat) return { decision: null, attemptId: null }; // no seat to decide about: the path decides
      const { sessionName: _s, route, seat: _seat, ...rest } = ask;
      const request: WakeRequest = { ...rest, seat, now: this.now() };
      const decision = decideWake(request, this.deps.reader);
      const attemptId = this.deps.attempts.record({ request, decision, enforced: false, route: route ?? null });
      return { decision, attemptId };
    } catch (err) {
      console.error("WakeGate: a wake decision could not be made or recorded; the wake goes ahead:", err);
      return { decision: null, attemptId: null };
    }
  }

  complete(attemptId: string | null, receipt: WakeReceipt | null): void {
    if (!attemptId || !receipt) return;
    try {
      this.deps.attempts.complete(attemptId, receipt, this.now());
    } catch (err) {
      console.error("WakeGate: a wake receipt could not be recorded:", err);
    }
  }
}

/** What a watchdog delivery's outcome says happened to the input, in the shared words. Its own read of a typed send
 *  (`fact`) is used when it has one; otherwise its positive no-input outcomes say so: a reminder that became a queue row
 *  or a note on one is `queued-not-started` (nothing typed, and its row is the seat's to pick up); a held one that wrote
 *  nothing is `held`; a recipient that moved or couldn't be resolved, a refusal before input, or a retry time that only
 *  deferred it is `not-delivered`. Input that was attempted or written is `failed-effect-unknown`; anything else stays
 *  `unknown`. */
export function watchdogReceipt(outcome: DeliveryOutcome): WakeReceipt {
  const at = (fact: WakeReceipt["fact"], route: AttemptRoute | null = null, renderVerified?: boolean): WakeReceipt =>
    ({ fact, reporter: "openrig-observed", route, ...(renderVerified ? { renderVerified } : {}) });
  if (outcome.status === "ok" && isQueueOnlyDeliveryCode(outcome.code)) return at("queued-not-started");
  if (outcome.fact) return at(outcome.fact.fact, "terminal", outcome.fact.renderVerified);
  const noInput = outcome.sent === false && (outcome.inputPhase === "not_reached" || outcome.inputPhase === undefined);
  if (outcome.inputPhase === "attempted" || outcome.inputPhase === "written") return at("failed-effect-unknown", "terminal");
  if (outcome.status === "retained" && (noInput || outcome.inputPhase === "not_reached")) return at("held", "terminal");
  if (noInput || outcome.inputPhase === "not_reached" || outcome.recipientChanged || outcome.recipientUnresolved || outcome.deferred) {
    return at("not-delivered");
  }
  return at("unknown");
}

/** Every watchdog delivery (a policy's send, a digest, a reminder sent alone), asked of the one decision and recorded:
 *  the subject is the job, the evidence its occurrence, and the recipient the one the delivery resolves (its re-check
 *  runs first, as the delivery's own does). If the delivery ended at another recipient, the first attempt wrote nothing
 *  and the one that did is recorded for the recipient it reached. */
export function recordWatchdogWakes(deliver: DeliveryFn, gate: WakeGate): DeliveryFn {
  const wrapped: DeliveryFn = async (req, source) => {
    const ask = (sessionName: string) => gate.consider({
      sessionName,
      decider: `watchdog:${source.policy}`,
      kind: source.policy === "context-usage-threshold" ? "compaction" : "reminder",
      subject: source.jobId,
      evidenceKey: source.occurrenceId ?? "unspecified",
      jobId: source.jobId,
      // The route is known from the outcome: a reminder at a queue-only seat isn't typed.
      route: null,
    });
    let resolved: string | null = req.targetSession;
    try {
      resolved = source.resolveTarget ? source.resolveTarget() : req.targetSession;
    } catch { /* the delivery reads it again and decides */ }
    const asked = resolved ? ask(resolved) : null;
    let outcome: DeliveryOutcome;
    try {
      outcome = await deliver(req, source);
    } catch (err) {
      gate.complete(asked?.attemptId ?? null, { fact: "failed-effect-unknown", reporter: "openrig-observed" });
      throw err;
    }
    const receipt = watchdogReceipt(outcome);
    const reached = outcome.targetSession ?? resolved;
    if (asked && reached && reached !== resolved) {
      gate.complete(asked.attemptId, { fact: "not-delivered", reporter: "openrig-observed" });
      gate.complete(ask(reached).attemptId, receipt);
    } else if (asked) {
      gate.complete(asked.attemptId, receipt);
    } else if (reached) {
      gate.complete(ask(reached).attemptId, receipt);
    }
    return outcome;
  };
  if (deliver.reconcile) wrapped.reconcile = deliver.reconcile;
  return wrapped;
}
