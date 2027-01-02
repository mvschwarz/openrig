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
import type { HookBridgeEnd } from "./hook-bridge.js";
import type Database from "better-sqlite3";
import { physicalSessionName } from "./session-registry.js";
import { resolveExternalCliNode, resolveGuardTarget } from "./seat-delivery-guard.js";

export interface WakeConsideration {
  decision: WakeDecision | null;
  attemptId: string | null;
}

export interface WakeGateDeps {
  reader: WakeDecisionReader;
  attempts: WakeAttemptsStore;
  /** The seat's stable identity for a session name, or null when no node is known for it. */
  seatOf: (sessionName: string) => WakeSeat | null;
  /** The transport's own reading of a send result as a receipt (session-transport.ts `sendReceipt`): for a path that
   *  holds the send's structured result, and a hook bridge's typed fallback. */
  readSendResult?: (result: NonNullable<HookBridgeEnd["result"]>) => WakeReceipt;
  now?: () => Date;
}

export type WakeAsk = Omit<WakeRequest, "seat" | "now"> & { sessionName: string; route?: AttemptRoute | null;
  /** The seat, when the path already resolved its stable identity (a cold start of a seat that has never run has no
   *  session to look it up by). */
  seat?: WakeSeat };

/** The seat a wake to `sessionName` reaches, for the gate's `seatOf`: the target the delivery guard resolves for that
 *  address (the seat the send itself goes to), else an external-CLI seat by its session name; only a name neither
 *  resolves falls back to the newest session recorded with it. Its generation is that seat's current occupant as
 *  `generationOf` reads it. */
export function wakeSeatResolver(db: Database.Database, generationOf: (nodeId: string) => string | null): (sessionName: string) => WakeSeat | null {
  const newestByName = db.prepare("SELECT node_id FROM sessions WHERE session_name = ? ORDER BY id DESC LIMIT 1");
  return (sessionName) => {
    const physical = physicalSessionName(db, sessionName);
    const nodeId = resolveGuardTarget(db, sessionName)?.nodeId ?? resolveExternalCliNode(db, sessionName)?.nodeId
      ?? (newestByName.get(physical) as { node_id: string } | undefined)?.node_id;
    if (!nodeId) return null;
    return { nodeId, generation: generationOf(nodeId), sessionName: physical };
  };
}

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

  /** What a transport send's own result establishes, in the transport's words; null where no reader is attached. */
  readSend(result: NonNullable<HookBridgeEnd["result"]>): WakeReceipt | null {
    try {
      return this.deps.readSendResult?.(result) ?? null;
    } catch {
      return null;
    }
  }

  /** How a message the seat's hook bridge held ended there: handed to the seat's hook (the route took it), handed back
   *  and typed (the typed send's own reading), dropped with nothing delivered, or claimed and never acknowledged. It
   *  settles the attempt whose receipt was that deposit. */
  bridgeEnded(end: Pick<HookBridgeEnd, "outboxId" | "kind" | "result">): void {
    const receipt: WakeReceipt = end.kind === "handed-to-hook" ? { fact: "accepted", reporter: "openrig-observed", route: "hook-bridge" }
      : end.kind === "not-delivered" ? { fact: "not-delivered", reporter: "openrig-observed", route: "hook-bridge" }
      : end.kind === "typed" && end.result && this.deps.readSendResult ? { ...this.deps.readSendResult(end.result), route: "terminal" }
      : { fact: "unknown", reporter: "openrig-observed", route: end.kind === "typed" ? "terminal" : "hook-bridge" };
    try {
      this.deps.attempts.settleBridgeDeposit(end.outboxId, receipt, this.now());
    } catch (err) {
      console.error("WakeGate: a hook bridge's end could not be recorded:", err);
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
  // The send's own delivery evidence and outbox entry, when it had them, so its records join.
  const joins = { ...(outcome.transportAttemptId ? { transportAttemptId: outcome.transportAttemptId } : {}),
    ...(outcome.outboxIds?.[0] ? { outboxId: outcome.outboxIds[0] } : {}) };
  const at = (fact: WakeReceipt["fact"], route: AttemptRoute | null = null, renderVerified?: boolean): WakeReceipt =>
    ({ fact, reporter: "openrig-observed", route, ...(renderVerified ? { renderVerified } : {}), ...joins });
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
    // A delivery that ended at another recipient than the one resolved first: that recipient's decision can only be asked
    // now, after the send, so its verdict reads state from after it. That is a limit of recording only (nothing acts on
    // the verdict here); a decision that acts would have to ask before the send.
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
