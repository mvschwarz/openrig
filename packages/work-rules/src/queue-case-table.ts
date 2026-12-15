// The shared case table: the behaviour every store's adapter must show, run through `WorkQueue`. A host runs it with a
// fresh store per case and its own assertion function, so Core's daemon and the network hub check the same cases from
// the version of this package they run. Where the hosts' rules differ on purpose, a case names each host's result.

import type { HumanQuestion } from "./human-questions.js";
import type { WorkItem } from "./queue-decisions.js";
import { WorkRuleError, type DeliveryIntent, type WorkQueue } from "./work-queue.js";

export type HostRules = "core" | "hub";

/** The queue operations a case drives. `WorkQueue` has them; a host can also wrap its own queue in them, to check
 *  that its current code behaves as the table says before it moves to `WorkQueue`. */
type CaseOp = "create" | "claim" | "answer" | "finish" | "cancel" | "block" | "handoff";
export type CaseQueue = { [K in CaseOp]: (...args: Parameters<WorkQueue[K]>) => ReturnType<WorkQueue[K]> | Promise<ReturnType<WorkQueue[K]>> };

/** One case's view of a store: a queue over it, and reads of what it kept. */
export interface CaseStore {
  queue: CaseQueue;
  item(id: string): WorkItem | null;
  /** The notes of an item's transitions, oldest first. */
  notes(id: string): string[];
  /** The deliveries staged and not yet delivered. */
  staged(): DeliveryIntent[];
  /** Makes the store keep `id` without its item, as a store does after its retention window. */
  retire(id: string): void;
  /** A change the host owns, outside the shared operations: a deliberate reopen, or a failed or denied mark. */
  setState(id: string, state: WorkItem["state"]): void;
  /** A new queue over the same records, as after a restart. */
  restart(): CaseStore;
  /** An address this host counts as a person: on Core a human seat such as `human-p@host`. */
  person: string;
  /** Whether a handoff's successor takes the id the caller gives (the hub) or one the host names (Core). */
  takesSuccessorIds: boolean;
  /** Whether the store keeps the wakes it stages until they're delivered (Core's outbox; when omitted, it does). The hub hands a new
   *  request's wake to its subscribers' delivery and keeps nothing else, so the cases read `staged()` only where it's kept. */
  keepsStagedWakes?: boolean;
  /** Whether an item carries its own questions for a person, answered by option (Core; when omitted, it does). The hub asks through a
   *  separate question item instead, so the answer cases run only where items carry questions. */
  itemQuestions?: boolean;
}

/** `equal` is the host's deep-equality assertion. */
export interface CaseCheck { equal(actual: unknown, expected: unknown, what: string): void }

export interface QueueCase { name: string; run(store: CaseStore, check: CaseCheck, rules: HostRules): Promise<void> }

/** Where the hosts differ on purpose, and why. */
export const HOST_DIFFERENCES = {
  /** Core: only the destination claims. The hub: anyone the network admitted may (one room); the record says who did. */
  claimByAnother: { core: "claim_destination_mismatch", hub: "in-progress" },
  /** Core: a claim also ends a park. The hub: only a pending item is claimable. */
  claimParked: { core: "in-progress", hub: "qitem_not_claimable" },
  /** The hub answers a repeated claim by the holder with the item; Core refuses it. */
  claimAgain: { core: "qitem_not_claimable", hub: "in-progress" },
  /** Core releases a waiter to pending; the hub to the state it had before the block, when that state is pending or
   *  in-progress, and otherwise to in-progress. */
  releasedFromInProgress: { core: "pending", hub: "in-progress" },
  /** The same for an item parked while failed: Core reopens it to pending, and the hub to in-progress, since failed isn't
   *  open. Both are open, so the item's own waiters keep waiting on it. */
  releasedFromFailed: { core: "pending", hub: "in-progress" },
} as const;

/** The refusal code `fn` threw or rejected with, or "no refusal". */
export async function refusalOf(fn: () => unknown): Promise<string> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof WorkRuleError) return err.code;
    throw err;
  }
  return "no refusal";
}

const QUESTIONS: HumanQuestion[] = [
  { id: "ship", question: "Ship it?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] },
  { id: "when", question: "When?", options: [{ id: "now", label: "Now" }, { id: "later", label: "Later" }] },
];

/** Intent ids with a release's resume-transition number replaced, so a case can compare them across stores. */
const ids = (intents: readonly DeliveryIntent[]) => intents.map((i) => i.id.replace(/^(unparked:[^:]+):\d+$/, "$1:<resume>"));

const create = async (s: CaseStore, id: string, destination = "d@r", body = "do it") =>
  await s.queue.create({ id, source: "s@r", destination, body });

const keepsWakes = (s: CaseStore) => s.keepsStagedWakes !== false;

export const QUEUE_CASES: readonly QueueCase[] = [
  { name: "a retry by the same parties gets the stored item, and stages nothing new", async run(s, check) {
    const first = await create(s, "q-a");
    const again = await create(s, "q-a");
    check.equal(again.item, first.item, "the stored item");
    check.equal([again.warning, again.intents], [undefined, []], "no warning, no new delivery");
    check.equal(s.notes("q-a"), ["created"], "one transition");
    if (keepsWakes(s)) check.equal(s.staged().map((i) => i.id), ["created:q-a"], "one staged delivery");
  } },
  { name: "a retry with a different body keeps the stored body and says so", async run(s, check) {
    await create(s, "q-a");
    const again = await create(s, "q-a", "d@r", "do something else");
    check.equal(again.item.body, "do it", "the stored body");
    check.equal(again.warning, { code: "qitem_body_not_saved",
      message: "qitem q-a already exists with a different body. The supplied body was not saved; the existing row is returned unchanged. No new work or delivery was created." }, "the warning");
  } },
  { name: "the same id from another party is an id reuse", async run(s, check) {
    await create(s, "q-a");
    check.equal(await refusalOf(() => s.queue.create({ id: "q-a", source: "other@r", destination: "d@r", body: "do it" })), "qitem_id_reuse", "another source");
    check.equal(await refusalOf(() => create(s, "q-a", "elsewhere@r")), "qitem_id_reuse", "another destination");
  } },
  { name: "an id the store kept after letting its item go is refused, and nothing is written", async run(s, check) {
    s.retire("q-old");
    check.equal(await refusalOf(() => create(s, "q-old")) !== "no refusal", true, "refused");
    check.equal(s.item("q-old"), null, "no item");
  } },
  { name: "a claim by the destination, and by another seat", async run(s, check, rules) {
    await create(s, "q-a");
    const outcome = await refusalOf(() => s.queue.claim("q-a", "someone-else@r"));
    check.equal(outcome === "no refusal" ? s.item("q-a")?.state : outcome, HOST_DIFFERENCES.claimByAnother[rules], "another seat");
    await create(s, "q-b");
    check.equal((await s.queue.claim("q-b", "d@r")).item.state, "in-progress", "the destination");
  } },
  { name: "a claim of a parked item", async run(s, check, rules) {
    await create(s, "q-a");
    await s.queue.block("q-a", "d@r", "external:approval");
    const outcome = await refusalOf(() => s.queue.claim("q-a", "d@r"));
    check.equal(outcome === "no refusal" ? s.item("q-a")?.state : outcome, HOST_DIFFERENCES.claimParked[rules], "the outcome");
  } },
  { name: "a repeated claim by the holder", async run(s, check, rules) {
    await create(s, "q-a");
    await s.queue.claim("q-a", "d@r");
    const outcome = await refusalOf(() => s.queue.claim("q-a", "d@r"));
    check.equal(outcome === "no refusal" ? s.item("q-a")?.state : outcome, HOST_DIFFERENCES.claimAgain[rules], "the outcome");
    check.equal(s.notes("q-a").filter((n) => n === "claimed").length, 1, "one claim transition");
  } },
  { name: "one answer per question; a complete set doesn't change", async run(s, check) {
    if (s.itemQuestions === false) return;
    await s.queue.create({ id: "q-ask", source: "s@r", destination: s.person, body: "two questions", questions: QUESTIONS });
    check.equal((await s.queue.answer("q-ask", s.person, "ship", "no")).decision, { kind: "record", answers: { ship: "no" }, complete: false }, "first choice");
    check.equal((await s.queue.answer("q-ask", s.person, "ship", "yes")).decision, { kind: "record", answers: { ship: "yes" }, complete: false }, "a changed choice");
    check.equal((await s.queue.answer("q-ask", s.person, "ship", "yes")).decision.kind, "unchanged", "the same choice again");
    check.equal((await s.queue.answer("q-ask", s.person, "when", "now")).decision, { kind: "record", answers: { ship: "yes", when: "now" }, complete: true }, "the set completes");
    check.equal((await s.queue.answer("q-ask", s.person, "when", "later")).decision, { kind: "unchanged", answers: { ship: "yes", when: "now" }, complete: true }, "a late click");
    check.equal(s.notes("q-ask").filter((n) => n.startsWith("human-answer-recorded")).length, 3, "three recorded answers");
  } },
  { name: "an unknown question or option is refused", async run(s, check) {
    if (s.itemQuestions === false) return;
    await s.queue.create({ id: "q-ask", source: "s@r", destination: s.person, body: "two questions", questions: QUESTIONS });
    check.equal((await s.queue.answer("q-ask", s.person, "where", "now")).decision, { kind: "refused", reason: "unknown-option" }, "a question the item doesn't have");
    check.equal((await s.queue.answer("q-ask", s.person, "ship", "maybe")).decision, { kind: "refused", reason: "unknown-option" }, "option");
  } },
  { name: "done needs a closure reason, and closes once", async run(s, check) {
    await create(s, "q-a");
    check.equal(await refusalOf(() => s.queue.finish("q-a", "d@r", { reason: "" })), "missing_closure_reason", "no reason");
    const closed = (await s.queue.finish("q-a", "d@r", { reason: "no-follow-on" })).item;
    check.equal([closed.state, closed.closureReason], ["done", "no-follow-on"], "closed, with its reason");
    check.equal(await refusalOf(() => s.queue.finish("q-a", "d@r", { reason: "no-follow-on" })), "note_append_fields_not_admitted", "again");
    check.equal(await refusalOf(() => s.queue.cancel("q-a", "d@r")), "terminal_reopen_requires_ack", "cancel after done");
  } },
  { name: "finishing a done item again is a note append that takes no closure fields, before they are judged; closing as blocked_on keeps its correction", async run(s, check) {
    await create(s, "q-a");
    await s.queue.finish("q-a", "d@r", { reason: "no-follow-on" });
    const outcomes: string[] = [];
    for (const reason of ["", "not-a-reason", "handed_off_to", "blocked_on"]) outcomes.push(await refusalOf(() => s.queue.finish("q-a", "d@r", { reason })));
    check.equal(outcomes, [...Array(3).fill("note_append_fields_not_admitted"), "invalid_closure_reason"],
      "no reason, an unknown one, a target-needing one without its target, and blocked_on");
    check.equal(s.item("q-a")?.closureReason, "no-follow-on", "the first close stands");
  } },
  { name: "a canceled item stays canceled: finishing it is a reopen, canceling it again adds a note, and it can be handed on", async run(s, check) {
    await create(s, "q-a");
    await s.queue.cancel("q-a", "s@r");
    check.equal(await refusalOf(() => s.queue.finish("q-a", "d@r", { reason: "no-follow-on" })), "terminal_reopen_requires_ack", "finish");
    check.equal(s.item("q-a")?.state, "canceled", "unchanged");
    check.equal((await s.queue.cancel("q-a", "s@r", "still canceled")).item.state, "canceled", "cancel again");
    check.equal(s.notes("q-a"), ["created", "canceled", "still canceled"], "the history");
    check.equal((await s.queue.handoff("q-a", "d@r", "t@r", { successorId: "q-a2" })).item.state, "handed-off", "handed on");
    check.equal(await refusalOf(() => s.queue.handoff("q-a", "d@r", "u@r", { successorId: "q-a3" })), "qitem_already_terminal", "not twice");
  } },
  { name: "cancel ends the waits on the item", async run(s, check) {
    await create(s, "q-b", "b@r");
    await create(s, "q-w", "w@r");
    await s.queue.block("q-w", "w@r", "q-b");
    const canceled = await s.queue.cancel("q-b", "s@r");
    check.equal([canceled.item.state, ids(canceled.intents)], ["canceled", ["unparked:q-w:<resume>"]], "canceled and released");
  } },
  { name: "a park names an open item, a typed gate or a person", async run(s, check) {
    await create(s, "q-b", "b@r");
    await create(s, "q-w", "w@r");
    await create(s, "q-shut", "b@r");
    await s.queue.finish("q-shut", "b@r", { reason: "no-follow-on" });
    check.equal(await refusalOf(() => s.queue.block("q-w", "w@r", "qitem-nowhere")), "blocker_not_found", "a missing qitem- id");
    const legacy = await s.queue.block("q-w", "w@r", "q-nowhere");
    check.equal([legacy.item.blockedOn, legacy.advisory?.code], ["q-nowhere", "blocker_no_local_item"], "a legacy gate name, with advice");
    check.equal(await refusalOf(() => s.queue.block("q-w", "w@r", "external:")), "blocker_malformed", "a bare prefix");
    await s.queue.create({ id: "external:", source: "s@r", destination: "b@r", body: "an item whose id is a bare prefix" });
    check.equal(await refusalOf(() => s.queue.block("q-w", "w@r", "external:")), "blocker_malformed", "a bare prefix that an item's id matches");
    check.equal(await refusalOf(() => s.queue.block("q-w", "w@r", "q-shut")), "blocker_not_live", "closed");
    check.equal((await s.queue.block("q-w", "w@r", "external:approval")).item.blockedOn, "external:approval", "a typed gate");
    check.equal((await s.queue.block("q-w", "w@r", s.person)).item.blockedOn, s.person, "a person");
    check.equal((await s.queue.block("q-w", "w@r", "q-b")).item.blockedOn, "q-b", "an open item");
  } },
  { name: "a park on a blank blocker is kept, with advice that it names nothing to wait on", async run(s, check) {
    const outcomes: unknown[] = [];
    for (const [id, on] of [["q-w1", ""], ["q-w2", "   "]] as const) {
      await create(s, id, "w@r");
      let advice: string | undefined;
      const refusal = await refusalOf(async () => { advice = (await s.queue.block(id, "w@r", on)).advisory?.code; });
      outcomes.push(refusal === "no refusal" ? [s.item(id)?.state, s.item(id)?.blockedOn, advice] : refusal);
    }
    check.equal(outcomes, [["blocked", "", "blank_blocker"], ["blocked", "   ", "blank_blocker"]], "empty, and spaces only");
  } },
  { name: "a finished blocker releases its waiter", async run(s, check, rules) {
    await create(s, "q-b", "b@r");
    await create(s, "q-w", "w@r");
    await s.queue.claim("q-w", "w@r");
    await s.queue.block("q-w", "w@r", "q-b");
    const done = await s.queue.finish("q-b", "b@r", { reason: "no-follow-on" });
    check.equal([ids(done.intents), done.intents.map((i) => [i.itemId, i.to, i.reason])], [["unparked:q-w:<resume>"], [["q-w", "w@r", "unparked"]]], "the wake");
    check.equal([s.item("q-w")?.state, s.item("q-w")?.blockedOn], [HOST_DIFFERENCES.releasedFromInProgress[rules], null], "released");
    check.equal(s.notes("q-w").at(-1), "auto-unparked: blocker q-b reached terminal state 'done'", "the note");
  } },
  { name: "a waiter parked while failed is released open by the host's rule, and its own waiters keep waiting on it", async run(s, check, rules) {
    await create(s, "q-b", "b@r");
    await create(s, "q-a", "a@r", "failed, then parked on b");
    await create(s, "q-c", "c@r", "waits on a");
    s.setState("q-a", "failed");
    await s.queue.block("q-a", "a@r", "q-b");
    await s.queue.block("q-c", "c@r", "q-a");
    const done = await s.queue.finish("q-b", "b@r", { reason: "no-follow-on" });
    check.equal([s.item("q-a")?.state, s.item("q-a")?.blockedOn], [HOST_DIFFERENCES.releasedFromFailed[rules], null], "a is released");
    check.equal([s.item("q-c")?.state, s.item("q-c")?.blockedOn], ["blocked", "q-a"], "c still waits on a");
    check.equal(done.intents.map((i) => i.itemId), ["q-a"], "the wakes");
  } },
  { name: "a wait ends rather than moving to a successor whose id names a typed gate or a person", async run(s, check) {
    // A host that names every successor itself (Core) can't meet this; one that takes the caller's id can.
    if (!s.takesSuccessorIds) return;
    for (const [i, successorId] of ["external:remote", s.person].entries()) {
      await create(s, `q-a${i}`, "a@r");
      await create(s, `q-w${i}`, "w@r", "waits on a");
      await s.queue.block(`q-w${i}`, "w@r", `q-a${i}`);
      const moved = await s.queue.handoff(`q-a${i}`, "a@r", "t@r", { successorId });
      check.equal([s.item(`q-w${i}`)?.state, s.item(`q-w${i}`)?.blockedOn], ["pending", null], `the wait ends (${successorId})`);
      check.equal(ids(moved.intents), [`handed-off:${successorId}`, `unparked:q-w${i}:<resume>`], `the wakes (${successorId})`);
    }
  } },
  { name: "a wait on a gate or a person is left to its own resolution, even when an item id spells one", async run(s, check) {
    await s.queue.create({ id: s.person, source: "s@r", destination: "b@r", body: "an id that names a person" });
    await create(s, "q-w", "w@r");
    await s.queue.block("q-w", "w@r", s.person);
    check.equal((await s.queue.finish(s.person, "b@r", { reason: "no-follow-on" })).intents, [], "no wake");
    check.equal([s.item("q-w")?.state, s.item("q-w")?.blockedOn], ["blocked", s.person], "still waiting");
  } },
  { name: "a handoff closes the source and opens its successor; a wait follows the work to someone else, or ends", async run(s, check) {
    await create(s, "q-a", "a@r");
    await create(s, "q-w", "w@r");
    await create(s, "q-t", "t@r");
    await s.queue.block("q-w", "w@r", "q-a");
    await s.queue.block("q-t", "t@r", "q-a");
    const moved = await s.queue.handoff("q-a", "a@r", "t@r", { successorId: "q-a2" });
    const next = moved.successor.id;
    check.equal(next === "q-a2", s.takesSuccessorIds, "the successor's id is the caller's where the host takes it");
    check.equal([moved.item.state, moved.item.handedOffTo, moved.item.closureReason], ["handed-off", "t@r", "handed_off_to"], "the source");
    check.equal([moved.item, moved.successor], [s.item("q-a"), s.item(next)], "the source and successor as stored, once both are written");
    check.equal([moved.successor.state, moved.successor.destination, moved.successor.handedOffFrom, moved.successor.body],
      ["pending", "t@r", "q-a", "do it"], "the successor");
    check.equal([s.item("q-w")?.state, s.item("q-w")?.blockedOn], ["blocked", next], "w's wait follows the work");
    check.equal(s.item("q-t")?.blockedOn, null, "t's own wait ends");
    check.equal(ids(moved.intents), [`handed-off:${next}`, "unparked:q-t:<resume>"], "the wakes");
    if (s.takesSuccessorIds) {
      check.equal(await refusalOf(() => s.queue.handoff(next, "t@r", "u@r", { successorId: "q-a" })), "qitem_id_reuse", "a used successor id");
    }
  } },
  { name: "each release of a waiter is its own event, across a restart", async run(s, check) {
    await create(s, "q-b", "b@r");
    await create(s, "q-w", "w@r");
    await s.queue.block("q-w", "w@r", "q-b");
    const one = (await s.queue.finish("q-b", "b@r", { reason: "no-follow-on" })).intents[0]!.id;
    // The host reopens the blocker (its own rule), the pair parks again, and the store restarts.
    s.setState("q-b", "pending");
    await s.queue.block("q-w", "w@r", "q-b");
    const after = s.restart();
    const two = (await after.queue.finish("q-b", "b@r", { reason: "no-follow-on" })).intents[0]!.id;
    check.equal(one === two, false, "distinct ids");
    if (keepsWakes(after)) check.equal(after.staged().filter((i) => i.reason === "unparked").map((i) => i.id), [one, two], "both staged");
  } },
  { name: "a failed or denied item can park", async run(s, check) {
    for (const state of ["failed", "denied"] as const) {
      await create(s, `q-${state}`);
      s.setState(`q-${state}`, state);
      check.equal((await s.queue.block(`q-${state}`, "d@r", "external:retry")).item.state, "blocked", state);
    }
  } },
  { name: "staged deliveries survive a restart, and a retry by id after an uncertain delivery stages none", async run(s, check) {
    await create(s, "q-a");
    const after = s.restart();
    if (keepsWakes(after)) check.equal(after.staged(), [{ id: "created:q-a", itemId: "q-a", to: "d@r", reason: "created" }], "kept across the restart");
    check.equal((await create(after, "q-a")).intents, [], "the retry");
    if (keepsWakes(after)) check.equal(after.staged().length, 1, "still one delivery");
  } },
];
