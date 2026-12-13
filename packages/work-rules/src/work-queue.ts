// The queue operations over a host's store. Each one runs inside the host's synchronous transaction: decide, write the
// records, stage the deliveries it owes. Deliveries are returned, never sent from inside, so the host sends them after
// the transaction commits and a rolled-back change sends nothing.

import { validateClosure } from "./hot-potato-enforcer.js";
import { isTypedGateBlocker } from "./queue-blocker.js";
import {
  blockerReleasesWaiters, decideAnswer, decideBlockerClosed, decideClaim, decideCreate,
  type AnswerDecision, type ClaimPolicy, type WorkItem, type WorkRefusal,
} from "./queue-decisions.js";
import { isBlockerLive, type QueueState } from "./queue-states.js";
import type { HumanQuestion } from "./human-questions.js";

/** One change of an item's state, as both hosts record it. */
export interface WorkTransition { itemId: string; at: string; actor: string; from: QueueState | null; to: QueueState; note: string }

/** A wake the host owes a seat once the change commits. Its id is derived from what caused it, so repeating the same
 *  change stages the same intent and an idempotent receiver acts once. */
export interface DeliveryIntent { id: string; itemId: string; to: string; reason: "created" | "unparked" | "handed-off" }

/** Records, never SQL: each host maps these to its own schema inside its transaction. */
export interface WorkStore {
  get(id: string): WorkItem | null;
  insert(item: WorkItem): void;
  /** Writes `fields` only while the item is in `expectState` (always when it's omitted); false when it wasn't. */
  patch(id: string, fields: Partial<Omit<WorkItem, "id">>, expectState?: QueueState): boolean;
  appendTransition(transition: WorkTransition): void;
  /** The store kept this id but not its item (the hub retires ids after its retention window). */
  retired(id: string): boolean;
  /** Items blocked on `id`. */
  waitingOn(id: string): WorkItem[];
  /** Items handed on from `id`. */
  successorsOf(id: string): WorkItem[];
  /** Persists the intent in the same transaction, so it survives a restart until the host delivers it. */
  stageDelivery(intent: DeliveryIntent): void;
}

/** A synchronous transaction: nested runs are savepoints, and a throw rolls back everything inside. */
export interface WorkTx { run<T>(fn: () => T): T }

export interface WorkHost {
  tx: WorkTx;
  store: WorkStore;
  now(): string;
  newId(): string;
  /** Whether a create that repeats `existing`'s id comes from the same request (see `decideCreate`). */
  sameRequest(existing: WorkItem, attempt: { source: string; destination: string }): boolean;
  claim: ClaimPolicy;
  isPerson(id: string): boolean;
  /** The state a released item goes back to. Core: pending. The hub: the state it had before the block. */
  releaseTo(item: WorkItem): QueueState;
}

export class WorkRuleError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "WorkRuleError";
  }
}

function refuse(refusal: WorkRefusal): never {
  throw new WorkRuleError(refusal.code, refusal.message);
}

/** `intents`: the deliveries staged with the change, for the host to send after commit. `unstaged`: the ones the store
 *  couldn't stage; the change still stands (as Core keeps an accepted task whose wake wasn't retained), and the host
 *  records that its wake is owed. */
export interface Changed { item: WorkItem; intents: DeliveryIntent[]; unstaged?: Array<{ intent: DeliveryIntent; error: string }> }

export class WorkQueue {
  constructor(private readonly host: WorkHost) {}

  private get store(): WorkStore { return this.host.store; }

  private must(id: string): WorkItem {
    return this.store.get(id) ?? refuse({ code: "qitem_not_found", message: `qitem ${id} not found` });
  }

  private move(item: WorkItem, actor: string, to: QueueState, note: string, fields: Partial<Omit<WorkItem, "id">> = {}): WorkItem {
    if (!this.store.patch(item.id, { ...fields, state: to }, item.state)) {
      refuse({ code: "qitem_state_changed", message: `qitem ${item.id} changed while this was decided; nothing was written` });
    }
    this.store.appendTransition({ itemId: item.id, at: this.host.now(), actor, from: item.state, to, note });
    return this.must(item.id);
  }

  /** Stages in its own savepoint, so a store that can't stage it keeps the change and reports the intent as unstaged. */
  private stage(intent: DeliveryIntent, out: Pick<Changed, "intents" | "unstaged">): void {
    try {
      this.host.tx.run(() => this.store.stageDelivery(intent));
      out.intents.push(intent);
    } catch (err) {
      (out.unstaged ??= []).push({ intent, error: err instanceof Error ? err.message : String(err) });
    }
  }

  create(input: { id?: string; source: string; destination: string; body: string; questions?: HumanQuestion[] }): Changed & { warning?: WorkRefusal } {
    return this.host.tx.run(() => {
      const id = input.id ?? this.host.newId();
      const decision = decideCreate({ id, body: input.body, existing: this.store.get(id), retired: this.store.retired(id),
        sameRequest: (existing) => this.host.sameRequest(existing, input) });
      if (decision.kind === "existing") return { item: decision.item, intents: [], ...(decision.warning ? { warning: decision.warning } : {}) };
      if (decision.kind === "refused") {
        return refuse(decision.refusal ?? { code: "qitem_retired", message: `qitem ${id} was used for an item this store no longer keeps; use a new id` });
      }
      const item: WorkItem = { id, state: "pending", source: input.source, destination: input.destination, body: input.body,
        blockedOn: null, closureReason: null, closureTarget: null, handedOffTo: null, handedOffFrom: null, claimedBy: null,
        ...(input.questions ? { questions: input.questions, answers: {} } : {}) };
      this.store.insert(item);
      this.store.appendTransition({ itemId: id, at: this.host.now(), actor: input.source, from: null, to: "pending", note: "created" });
      const out: Pick<Changed, "intents" | "unstaged"> = { intents: [] };
      this.stage({ id: `created:${id}`, itemId: id, to: input.destination, reason: "created" }, out);
      return { item: this.must(id), ...out };
    });
  }

  claim(id: string, claimant: string): Changed {
    return this.host.tx.run(() => {
      const item = this.must(id);
      const decision = decideClaim(item, claimant, this.host.claim);
      if (decision.kind === "held") return { item, intents: [] };
      if (decision.kind === "refused") {
        return refuse(decision.reason === "not-destination"
          ? { code: "claim_destination_mismatch", message: `qitem ${id} destination is ${item.destination}, not ${claimant}` }
          : { code: "qitem_not_claimable", message: `qitem ${id} is in state ${item.state}; only ${this.host.claim.claimable.join("/")} are claimable` });
      }
      // The guarded write: of two claims decided on the same pending item, only the first one writes.
      if (!this.store.patch(id, { state: "in-progress", claimedBy: claimant, blockedOn: null, stateBeforeBlock: null }, decision.expectState)) {
        return refuse({ code: "qitem_not_claimable", message: `qitem ${id} was claimed or changed by another writer first` });
      }
      this.store.appendTransition({ itemId: id, at: this.host.now(), actor: claimant, from: item.state, to: "in-progress", note: "claimed" });
      return { item: this.must(id), intents: [] };
    });
  }

  answer(id: string, actor: string, questionId: string, optionId: string): { item: WorkItem; decision: AnswerDecision } {
    return this.host.tx.run(() => {
      const item = this.must(id);
      if (item.state !== "pending") return { item, decision: { kind: "refused", reason: "not-pending" } };
      const decision = decideAnswer(item.questions, item.answers ?? {}, questionId, optionId);
      if (decision.kind !== "record") return { item, decision };
      if (!this.store.patch(id, { answers: decision.answers }, item.state)) {
        refuse({ code: "qitem_state_changed", message: `qitem ${id} changed while this was decided; nothing was written` });
      }
      this.store.appendTransition({ itemId: id, at: this.host.now(), actor, from: item.state, to: item.state,
        note: `human-answer-recorded: ${JSON.stringify({ questionId, optionId })}` });
      return { item: this.must(id), decision };
    });
  }

  /** Closes the item done, with a closure reason, and ends the waits on it. */
  finish(id: string, actor: string, closure: { reason: string; target?: string; note?: string }): Changed {
    return this.host.tx.run(() => {
      const item = this.must(id);
      const valid = validateClosure({ state: "done", closureReason: closure.reason, closureTarget: closure.target ?? null });
      if (!valid.ok) refuse(valid);
      this.closeable(item);
      const closed = this.move(item, actor, "done", closure.note ?? `closed: ${closure.reason}`,
        { closureReason: closure.reason, closureTarget: closure.target ?? null, blockedOn: null });
      const out: Pick<Changed, "intents" | "unstaged"> = { intents: [] };
      this.releaseWaiters(closed, actor, out);
      return { item: closed, ...out };
    });
  }

  cancel(id: string, actor: string, note = "canceled"): Changed {
    return this.host.tx.run(() => {
      const item = this.must(id);
      this.closeable(item);
      const closed = this.move(item, actor, "canceled", note, { blockedOn: null });
      const out: Pick<Changed, "intents" | "unstaged"> = { intents: [] };
      this.releaseWaiters(closed, actor, out);
      return { item: closed, ...out };
    });
  }

  /** Parks the item on `on`: another item that's still open, a typed gate (`fold:…`, `external:…`) or a person. */
  block(id: string, actor: string, on: string): Changed {
    return this.host.tx.run(() => {
      const item = this.must(id);
      if (!isBlockerLive(item.state)) refuse({ code: "qitem_not_open", message: `qitem ${id} is ${item.state}; only an open item can be parked` });
      if (!isTypedGateBlocker(on) && !this.host.isPerson(on)) {
        const blocker = this.store.get(on);
        if (!blocker) refuse({ code: "blocker_not_found", message: `blocker ${on} is not a queue item, a typed gate or a person` });
        else if (!isBlockerLive(blocker.state)) refuse({ code: "blocker_not_live", message: `blocker ${on} is ${blocker.state}; a closed blocker would never lift` });
      }
      // An item already parked keeps the state it had before its first park.
      const stateBeforeBlock = item.state === "blocked" ? item.stateBeforeBlock ?? null : item.state;
      return { item: this.move(item, actor, "blocked", `blocked on ${on}`, { blockedOn: on, stateBeforeBlock }), intents: [] };
    });
  }

  /** Closes the item as handed off to `to` and opens its successor there, in one transaction. */
  handoff(id: string, actor: string, to: string, opts: { successorId?: string; body?: string } = {}): Changed & { successor: WorkItem } {
    return this.host.tx.run(() => {
      const item = this.must(id);
      this.closeable(item);
      const successorId = opts.successorId ?? this.host.newId();
      if (this.store.get(successorId) || this.store.retired(successorId)) {
        refuse({ code: "qitem_id_reuse", message: `qitem ${successorId} already exists: use a new id for a handoff` });
      }
      const closed = this.move(item, actor, "handed-off", `handed off to ${to}`,
        { closureReason: "handed_off_to", closureTarget: to, handedOffTo: to, blockedOn: null });
      const successor: WorkItem = { id: successorId, state: "pending", source: actor, destination: to, body: opts.body ?? item.body,
        blockedOn: null, closureReason: null, closureTarget: null, handedOffTo: null, handedOffFrom: id, claimedBy: null };
      this.store.insert(successor);
      this.store.appendTransition({ itemId: successorId, at: this.host.now(), actor, from: null, to: "pending", note: `handed off from ${id}` });
      const out: Pick<Changed, "intents" | "unstaged"> = { intents: [] };
      this.stage({ id: `handed-off:${successorId}`, itemId: successorId, to, reason: "handed-off" }, out);
      this.releaseWaiters(closed, actor, out);
      return { item: closed, successor: this.must(successorId), ...out };
    });
  }

  /** Done and handed-off items stay closed; a change back is a reopen, which the host decides with `reopenRefusal`. */
  private closeable(item: WorkItem): void {
    if (item.state === "done" || item.state === "handed-off") {
      refuse({ code: "qitem_closed", message: `qitem ${item.id} is already closed (${item.state})` });
    }
  }

  private releaseWaiters(closed: WorkItem, actor: string, out: Pick<Changed, "intents" | "unstaged">): void {
    if (!blockerReleasesWaiters(closed.id, (id) => this.host.isPerson(id))) return;
    const successors = this.store.successorsOf(closed.id);
    for (const waiting of this.store.waitingOn(closed.id)) {
      if (waiting.state !== "blocked") continue;
      const outcome = decideBlockerClosed({ closed, waiting, successors });
      if (outcome.kind === "rebind") {
        this.store.patch(waiting.id, { blockedOn: outcome.to }, "blocked");
        this.store.appendTransition({ itemId: waiting.id, at: this.host.now(), actor, from: "blocked", to: "blocked",
          note: `blocker custody moved from ${closed.id} to ${outcome.to}` });
        continue;
      }
      const to = this.host.releaseTo(waiting);
      this.move(waiting, actor, to, `auto-unparked: blocker ${closed.id} reached terminal state '${closed.state}'`,
        { blockedOn: null, stateBeforeBlock: null });
      this.stage({ id: `unparked:${waiting.id}:${closed.id}`, itemId: waiting.id, to: waiting.destination, reason: "unparked" }, out);
    }
  }
}
