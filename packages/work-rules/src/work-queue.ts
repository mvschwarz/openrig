// The queue operations over a host's store. Each one runs inside the host's synchronous transaction: decide, write the
// records, stage the deliveries it owes. Deliveries are returned, never sent from inside, so the host sends them after
// the transaction commits and a rolled-back change sends nothing.

import { validateClosure } from "./hot-potato-enforcer.js";
import {
  blockerReleasesWaiters, decideAnswer, decideBlocker, decideBlockerClosed, decideClaim, decideCreate, reopenRefusal,
  type AnswerDecision, type ClaimPolicy, type WorkItem, type WorkRefusal,
} from "./queue-decisions.js";
import { isBlockerLive, isTerminalState, type QueueState } from "./queue-states.js";
import type { HumanQuestion } from "./human-questions.js";

/** One change of an item's state, as both hosts record it. */
export interface WorkTransition { itemId: string; at: string; actor: string; from: QueueState | null; to: QueueState; note: string }

/** A wake the host owes a seat once the change commits. Its id names the event that caused it (a release is named by the
 *  transition that resumed the waiter), so each event has its own id, a retry of the same event stages the same intent,
 *  and an idempotent receiver acts once per event. */
export interface DeliveryIntent { id: string; itemId: string; to: string; reason: "created" | "unparked" | "handed-off" }

/** Records, never SQL: each host maps these to its own schema inside its transaction. */
export interface WorkStore {
  get(id: string): WorkItem | null;
  insert(item: WorkItem): void;
  /** Writes `fields` only while the item is in `expectState` (always when it's omitted); false when it wasn't. */
  patch(id: string, fields: Partial<Omit<WorkItem, "id">>, expectState?: QueueState): boolean;
  /** Records the transition and returns its id, unique in this store and kept across a restart. */
  appendTransition(transition: WorkTransition): number;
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
  /** The state a released item goes back to. Core: pending. The hub: the state it had before the block when that is
   *  pending or in-progress, else in-progress. */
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
      // Core's update rules for a closed item: done again with closure fields is a note append that can't take them,
      // whatever those fields are, except that closing as blocked_on keeps its correction (park the item instead). And
      // canceled or handed-off to done is a reopen, which needs the host's acknowledgement and an open target.
      const valid = validateClosure({ state: "done", closureReason: closure.reason, closureTarget: closure.target ?? null });
      if (item.state === "done" && closure.reason !== "blocked_on") {
        refuse({ code: "note_append_fields_not_admitted",
          message: "a state-preserving note append accepts only --note (and an optional same --state); state-write fields were supplied, so nothing was written" });
      }
      if (!valid.ok) refuse(valid);
      const reopen = reopenRefusal(id, item.state, "done", { reopen: false, note: closure.note !== undefined });
      if (reopen) refuse(reopen);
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
      // Core: canceling a canceled item appends the note and changes nothing; done or handed-off to canceled is a reopen.
      if (item.state === "canceled") {
        this.store.appendTransition({ itemId: id, at: this.host.now(), actor, from: "canceled", to: "canceled", note });
        return { item, intents: [] };
      }
      const reopen = reopenRefusal(id, item.state, "canceled", { reopen: false, note: true });
      if (reopen) refuse(reopen);
      const closed = this.move(item, actor, "canceled", note, { blockedOn: null });
      const out: Pick<Changed, "intents" | "unstaged"> = { intents: [] };
      this.releaseWaiters(closed, actor, out);
      return { item: closed, ...out };
    });
  }

  /** Parks the item on `on`, by Core's classification (`decideBlocker`): an open item, a typed gate, a person, or a
   *  legacy gate name, which comes back with advice. Parking a closed item is a reopen, which the host decides. */
  block(id: string, actor: string, on: string): Changed & { advisory?: WorkRefusal } {
    return this.host.tx.run(() => {
      const item = this.must(id);
      const reopen = reopenRefusal(id, item.state, "blocked", { reopen: false, note: true });
      if (reopen) refuse(reopen);
      const blocker = decideBlocker(on, id, (blockerId) => this.store.get(blockerId), (who) => this.host.isPerson(who));
      if (blocker.kind === "refused") refuse(blocker.refusal);
      // An item already parked keeps the state it had before its first park.
      const stateBeforeBlock = item.state === "blocked" ? item.stateBeforeBlock ?? null : item.state;
      const parked = this.move(item, actor, "blocked", `blocked on ${on}`, { blockedOn: on, stateBeforeBlock });
      return { item: parked, intents: [], ...(blocker.advisory ? { advisory: blocker.advisory } : {}) };
    });
  }

  /** Closes the item as handed off to `to` and opens its successor there, in one transaction. */
  handoff(id: string, actor: string, to: string, opts: { successorId?: string; body?: string } = {}): Changed & { successor: WorkItem } {
    return this.host.tx.run(() => {
      const item = this.must(id);
      // Core's handoff refuses only the terminal states: a canceled, failed or denied item can still be handed on.
      if (isTerminalState(item.state)) refuse({ code: "qitem_already_terminal", message: `qitem ${id} is already in terminal state ${item.state}` });
      const successorId = opts.successorId ?? this.host.newId();
      if (this.store.get(successorId) || this.store.retired(successorId)) {
        refuse({ code: "qitem_id_reuse", message: `qitem ${successorId} already exists: use a new id for a handoff` });
      }
      this.move(item, actor, "handed-off", `handed off to ${to}`,
        { closureReason: "handed_off_to", closureTarget: to, handedOffTo: to, blockedOn: null });
      const successor: WorkItem = { id: successorId, state: "pending", source: actor, destination: to, body: opts.body ?? item.body,
        blockedOn: null, closureReason: null, closureTarget: null, handedOffTo: null, handedOffFrom: id, claimedBy: null };
      this.store.insert(successor);
      this.store.appendTransition({ itemId: successorId, at: this.host.now(), actor, from: null, to: "pending", note: `handed off from ${id}` });
      // The source as stored once its successor exists: a store may record the link on the source when the successor is
      // written (the hub names the successor's id as the source's closure target), so the earlier read is out of date.
      const source = this.must(id);
      const out: Pick<Changed, "intents" | "unstaged"> = { intents: [] };
      this.stage({ id: `handed-off:${successorId}`, itemId: successorId, to, reason: "handed-off" }, out);
      this.releaseWaiters(source, actor, out);
      return { item: source, successor: this.must(successorId), ...out };
    });
  }

  private releaseWaiters(closed: WorkItem, actor: string, out: Pick<Changed, "intents" | "unstaged">): void {
    if (!blockerReleasesWaiters(closed.id, (id) => this.host.isPerson(id))) return;
    const successors = this.store.successorsOf(closed.id);
    for (const waiting of this.store.waitingOn(closed.id)) {
      if (waiting.state !== "blocked") continue;
      const outcome = decideBlockerClosed({ closed, waiting, successors, isPerson: (id) => this.host.isPerson(id) });
      if (outcome.kind === "rebind") {
        // A waiter that changed since it was read isn't moved, and no move is recorded: the whole change rolls back.
        if (!this.store.patch(waiting.id, { blockedOn: outcome.to }, "blocked")) {
          refuse({ code: "qitem_state_changed", message: `qitem ${waiting.id} changed while this was decided; nothing was written` });
        }
        this.store.appendTransition({ itemId: waiting.id, at: this.host.now(), actor, from: "blocked", to: "blocked",
          note: `blocker custody moved from ${closed.id} to ${outcome.to}` });
        continue;
      }
      const to = this.host.releaseTo(waiting);
      if (!this.store.patch(waiting.id, { state: to, blockedOn: null, stateBeforeBlock: null }, "blocked")) {
        refuse({ code: "qitem_state_changed", message: `qitem ${waiting.id} changed while this was decided; nothing was written` });
      }
      // The release is named by the transition that resumed the waiter, as Core names its wake: a later park and release
      // of the same pair is another event, and a retry of this one keeps its id.
      const resumed = this.store.appendTransition({ itemId: waiting.id, at: this.host.now(), actor, from: "blocked", to,
        note: `auto-unparked: blocker ${closed.id} reached terminal state '${closed.state}'` });
      this.stage({ id: `unparked:${waiting.id}:${resumed}`, itemId: waiting.id, to: waiting.destination, reason: "unparked" }, out);
      // A waiter released to a state that isn't live has closed, so its own waiters are released too, as Core releases an
      // item's waiters whenever it reaches such a state. Neither Core nor the hub releases into one today (Core releases to
      // pending; the hub to the open state before the block, else in-progress), but a host's releaseTo may. Each release
      // clears the waiter's blocker, so this ends.
      if (!isBlockerLive(to)) this.releaseWaiters(this.must(waiting.id), actor, out);
    }
  }
}
