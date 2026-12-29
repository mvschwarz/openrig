// The queue decisions Core's daemon and the network hub share. Each one reads plain records and returns what to do; the
// store writes it. Where the two hosts' rules differ on purpose, the decision takes that rule as a policy and its
// default is Core's, so a difference is named in one place instead of drifting.

import { unansweredQuestions, type HumanQuestion } from "./human-questions.js";
import { hostBlockerFormHint, isTypedGateBlocker, typedGateBlockerPrefix } from "./queue-blocker.js";
import { isBlockerLive, REOPEN_GUARDED_STATES, type QueueState } from "./queue-states.js";

/** The fields of a queue item the rules read. Each store maps its own record to this. */
export interface WorkItem {
  id: string;
  state: QueueState;
  source: string;
  destination: string;
  body: string;
  blockedOn: string | null;
  closureReason: string | null;
  closureTarget: string | null;
  /** The seat the item was handed to, on the closed source of a handoff. */
  handedOffTo: string | null;
  /** The item this one was handed from, on a handoff's successor. */
  handedOffFrom: string | null;
  claimedBy: string | null;
  /** The state the item had when it was parked, for a host that releases it back there (the hub). */
  stateBeforeBlock?: QueueState | null;
  questions?: HumanQuestion[];
  answers?: Record<string, string>;
}

/** A refusal: a stable code and the words for whoever asked. */
export interface WorkRefusal { code: string; message: string }

// ---- Create, and a create that repeats an id --------------------------------------------------------------------

export const BODY_NOT_SAVED = "qitem_body_not_saved";
export const ID_REUSE = "qitem_id_reuse";

export type CreateDecision =
  | { kind: "insert" }
  /** A retry by the same parties: the stored item answers it, with a warning when its body differs. */
  | { kind: "existing"; item: WorkItem; warning?: WorkRefusal }
  /** `retired`: the store kept only the id; what a host says about it is its own (Core: `qitem_erased`). */
  | { kind: "refused"; reason: "other-party" | "retired"; refusal?: WorkRefusal };

/**
 * A create of `id`. `existing` is the stored item with that id; `retired` says the store kept the id but not the item.
 * `sameRequest` is the host's identity rule for a retry (Core: the same source and destination session; the hub: the
 * same source connection, destination and requester). Both hosts answer a retry the same way, so this is one rule.
 */
export function decideCreate(input: { id: string; body: string; existing: WorkItem | null; retired: boolean;
  sameRequest: (existing: WorkItem) => boolean }): CreateDecision {
  const { id, existing } = input;
  if (!existing) return input.retired ? { kind: "refused", reason: "retired" } : { kind: "insert" };
  if (!input.sameRequest(existing)) {
    return { kind: "refused", reason: "other-party", refusal: { code: ID_REUSE,
      message: `qitem ${id} already exists with a different destination/source — id reuse is a caller bug, not an idempotent retry` } };
  }
  if (existing.body === input.body) return { kind: "existing", item: existing };
  return { kind: "existing", item: existing, warning: { code: BODY_NOT_SAVED,
    message: `qitem ${id} already exists with a different body. The supplied body was not saved; the existing row is returned unchanged. No new work or delivery was created.` } };
}

// ---- Claim ------------------------------------------------------------------------------------------------------

export interface ClaimPolicy {
  /** The states a claim may start from. Core: pending and blocked (a claim also ends a park). The hub: pending. */
  claimable: readonly QueueState[];
  /** Whether `claimant` may claim `item`: Core compares session addresses, the hub connections. */
  isDestination(item: WorkItem, claimant: string): boolean;
  /** The hub answers a repeated claim by the seat that holds the item with the item; Core refuses it as not claimable. */
  reclaimIsHeld: boolean;
}

export const CORE_CLAIM_POLICY: Omit<ClaimPolicy, "isDestination"> = { claimable: ["pending", "blocked"], reclaimIsHeld: false };

export type ClaimDecision =
  /** Write the claim only while the item is still in `expectState`; a claim that lost a race to another writes nothing. */
  | { kind: "claim"; expectState: QueueState }
  | { kind: "held" }
  | { kind: "refused"; reason: "not-destination" | "not-claimable"; state: QueueState };

export function decideClaim(item: WorkItem, claimant: string, policy: ClaimPolicy): ClaimDecision {
  if (!policy.isDestination(item, claimant)) return { kind: "refused", reason: "not-destination", state: item.state };
  if (policy.reclaimIsHeld && item.state === "in-progress" && item.claimedBy === claimant) return { kind: "held" };
  if (!policy.claimable.includes(item.state)) return { kind: "refused", reason: "not-claimable", state: item.state };
  return { kind: "claim", expectState: item.state };
}

// ---- Closing fields, and reopening ------------------------------------------------------------------------------

/**
 * Core's closure-field coherence: a closure reason and target persist only on `done`, the park record (`blocked` with
 * `blocked_on`), the handoff close (`handed-off` with `handed_off_to`) or the superseded cancel; a superseded cancel names
 * its successor; `blocked_on` persists only on `blocked`. Null when the change is coherent.
 */
export function closureFieldsRefusal(change: { state: QueueState; closureReason?: string | null; closureTarget?: string | null;
  blockedOn?: string | null }): WorkRefusal | null {
  const isParkRecord = change.state === "blocked" && change.closureReason === "blocked_on";
  const isHandoffClose = change.state === "handed-off" && change.closureReason === "handed_off_to";
  const isSupersedeCancel = change.state === "canceled" && change.closureReason === "superseded";
  if (change.state !== "done" && !isParkRecord && !isHandoffClose && !isSupersedeCancel
    && (change.closureReason != null || change.closureTarget != null)) {
    return { code: "closure_fields_not_admitted",
      message: `closure_reason/closure_target persist only on state=done, the blocked park-record form, the handoff close, or the superseded cancel; the '${change.state}' transition cannot store them. Close the item (--state done --closure-reason …) or drop the flags. To cancel it: --state done --closure-reason canceled.` };
  }
  if (isSupersedeCancel && !change.closureTarget) {
    return { code: "missing_closure_target",
      message: "closure_reason=superseded requires closure_target (the successor qitem that replaced this row)." };
  }
  if (change.blockedOn != null && change.state !== "blocked") {
    return { code: "blocked_on_not_admitted",
      message: `blocked_on persists only on state=blocked; the '${change.state}' transition cannot store it. Park the item (rig queue block --on …) or drop --blocked-on.` };
  }
  return null;
}

/**
 * Core's reopen rule: moving a done, canceled or handed-off item to another state is a reopen. It needs the caller's
 * acknowledgement, an open target state and a note saying why. Null when the change isn't a reopen or is acknowledged.
 */
export function reopenRefusal(id: string, current: QueueState, requested: QueueState, ack: { reopen: boolean; note: boolean }): WorkRefusal | null {
  const isReopen = (REOPEN_GUARDED_STATES as readonly QueueState[]).includes(current) && requested !== current;
  if (!isReopen) return null;
  if (!ack.reopen) {
    return { code: "terminal_reopen_requires_ack",
      message: `qitem ${id} is currently '${current}'; state='${requested}' would reopen a terminal row. Re-run deliberately with --reopen --note <reason>.` };
  }
  if (!isBlockerLive(requested)) {
    return { code: "terminal_reopen_target_invalid",
      message: `qitem ${id} is currently '${current}'; --reopen requires an active target state (pending, in-progress, or blocked), not '${requested}'.` };
  }
  if (!ack.note) {
    return { code: "reopen_note_required",
      message: `qitem ${id} is currently '${current}'; deliberate reopen requires --note <reason> so the repair is auditable.` };
  }
  return null;
}

// ---- What a park may wait on ------------------------------------------------------------------------------------

export type BlockerDecision =
  | { kind: "admit"; advisory?: WorkRefusal }
  | { kind: "refused"; refusal: WorkRefusal };

/**
 * Core's classification of a park's blocker. A person keeps the host's own park rules. A typed gate is never looked up
 * as an item, but a bare prefix with no gate body is malformed. Any other name is looked up as an item, whatever its
 * prefix: one found must be open, and a missing `qitem-…` id is refused. A missing name of any other shape is kept as a
 * legacy gate name, with advice that no local item will resume the wait; a missing blank name gets advice of its own.
 */
export function decideBlocker(on: string, parkedId: string, lookup: (id: string) => WorkItem | null, isPerson: (id: string) => boolean): BlockerDecision {
  // A blank blocker no item answers to is kept, with its own advice rather than a gate name's; the host can add what
  // will wake the item. A host that takes a caller's own id can hold an item whose id is blank: that is a blocker like
  // any other, so one that's closed is refused below.
  if (on.trim().length === 0 && !lookup(on)) {
    return { kind: "admit", advisory: { code: "blank_blocker",
      message: `${parkedId} is parked on a blank blocker, which names nothing that can clear it. To name what it waits on, park it again with --on <blocker>.` } };
  }
  if (isPerson(on)) return { kind: "admit" };
  const typedPrefix = typedGateBlockerPrefix(on);
  const blocker = typedPrefix ? null : lookup(on);
  if (blocker || on.startsWith("qitem-")) {
    if (!blocker) {
      return { kind: "refused", refusal: { code: "blocker_not_found",
        message: `blocked_on names a qitem that does not exist on this daemon: ${on}. A qitem absent from this daemon cannot be a live blocker here. If it is stored on another host, use a typed gate such as external:<host>/<id> with --wake-watchdog or --wake-after.` } };
    }
    if (!isBlockerLive(blocker.state)) {
      return { kind: "refused", refusal: { code: "blocker_not_live",
        message: `blocked_on names a resolved qitem: ${on} is '${blocker.state}'. A park must name a LIVE blocker — parking on a completed/closed row is a dead-blocker park that never self-clears.` } };
    }
    return { kind: "admit" };
  }
  if (typedPrefix) {
    return isTypedGateBlocker(on) ? { kind: "admit" } : { kind: "refused", refusal: { code: "blocker_malformed",
      message: `blocked_on '${on}' is a bare '${typedPrefix}' prefix with no gate body. A typed gate blocker must name its gate (e.g. fold:one-home+attestation).` } };
  }
  return { kind: "admit", advisory: { code: "blocker_no_local_item",
    message: `No queue item named ${on} was found on this daemon, so no local task will resume ${parkedId} automatically when that wait ends; the park keeps ${on} as a gate name. If ${on} is a task on another machine, park on external:<host>/<id> with --wake-after <duration> or --wake-watchdog <job-id>: the wake is a reminder to check the remote task, not an automatic watch of it.${hostBlockerFormHint(on)}` } };
}

// ---- A blocker that closes --------------------------------------------------------------------------------------

/** Whether the items waiting on `closedId` are released by its close at all: typed gates and people own their own
 *  resolution, even when an item id happens to spell one. */
export function blockerReleasesWaiters(closedId: string, isPerson: (id: string) => boolean): boolean {
  return !isTypedGateBlocker(closedId) && !isPerson(closedId);
}

export type BlockerOutcome =
  /** The work moved on to a live successor held by someone else: wait on that instead. */
  | { kind: "rebind"; to: string }
  /** The block is over: the waiting item goes back to work (Core: pending; the hub: its state before the block when that
   *  is pending or in-progress, else in-progress). */
  | { kind: "release" };

/**
 * What a waiting item does when its blocker closes. A handoff whose one successor (to the seat the blocker was handed
 * to) is still open and held by another seat moves the wait onto that successor; anything else ends the wait. So does
 * a successor whose id names a typed gate or a person (`isPerson`), since its close would never end the wait: Core
 * mints every successor id, but a host that takes the caller's id can meet one.
 */
export function decideBlockerClosed(input: {
  closed: WorkItem; waiting: WorkItem; successors: readonly WorkItem[]; isPerson?: (id: string) => boolean;
}): BlockerOutcome {
  if (input.closed.state !== "handed-off") return { kind: "release" };
  const toTarget = input.successors.filter((s) => s.destination === (input.closed.handedOffTo ?? ""));
  const successor = toTarget.length === 1 ? toTarget[0]! : null;
  if (successor && isBlockerLive(successor.state) && successor.destination !== input.waiting.destination
    && blockerReleasesWaiters(successor.id, input.isPerson ?? (() => false))) return { kind: "rebind", to: successor.id };
  return { kind: "release" };
}

// ---- Answers to an item's questions -----------------------------------------------------------------------------

export type AnswerDecision =
  | { kind: "record"; answers: Record<string, string>; complete: boolean }
  /** Nothing changes: the same choice again, or any choice once every question has its answer. */
  | { kind: "unchanged"; answers: Record<string, string>; complete: boolean }
  /** `not-pending`: the item is no longer waiting for its answers (Core also takes an answer on a park; that stays Core's). */
  | { kind: "refused"; reason: "no-questions" | "unknown-option" | "not-pending" };

/**
 * One choice for one of an item's questions. One answer per question: until every question is answered a choice can
 * change, and once the set is complete it stays as it is, so a repeated or late click changes nothing.
 */
export function decideAnswer(questions: readonly HumanQuestion[] | undefined, recorded: Record<string, string>,
  questionId: string, optionId: string): AnswerDecision {
  if (!questions?.length) return { kind: "refused", reason: "no-questions" };
  // A choice for a question the item doesn't have is an unknown option too: Core answers such a click as stale.
  if (!questions.find((q) => q.id === questionId)?.options.some((o) => o.id === optionId)) return { kind: "refused", reason: "unknown-option" };
  if (unansweredQuestions(questions, recorded).length === 0) return { kind: "unchanged", answers: recorded, complete: true };
  if (recorded[questionId] === optionId) return { kind: "unchanged", answers: recorded, complete: false };
  const answers = { ...recorded, [questionId]: optionId };
  return { kind: "record", answers, complete: unansweredQuestions(questions, answers).length === 0 };
}
