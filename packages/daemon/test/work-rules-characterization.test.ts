// The shared case table run against Core's own queue repository, through an adapter that speaks the table's queue
// operations. It shows where the repository's behaviour and the package's rules agree before the repository calls the
// package's decisions, and keeps them agreeing after.

import { describe, it, expect } from "vitest";
import type Database from "better-sqlite3";
import { QUEUE_CASES, type CaseQueue, type CaseStore } from "@openrig/work-rules/queue-case-table";
import { WorkRuleError, type DeliveryIntent } from "@openrig/work-rules/work-queue";
import type { AnswerDecision, WorkItem } from "@openrig/work-rules/queue-decisions";
import type { RecordHumanAnswerResult } from "@openrig/work-rules/human-questions";
import { typedGateBlockerPrefix } from "@openrig/work-rules/queue-blocker";
import { WORK_RULES_VERSION } from "@openrig/work-rules/version";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler, WAKE_INTENT_PREFIX } from "../src/domain/outbox-handler.js";
import { QueueRepository, QueueRepositoryError, type QueueItem } from "../src/domain/queue-repository.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

function workItem(row: QueueItem): WorkItem {
  return {
    id: row.qitemId, state: row.state, source: row.sourceSession, destination: row.destinationSession, body: row.body,
    blockedOn: row.blockedOn, closureReason: row.closureReason, closureTarget: row.closureTarget,
    handedOffTo: row.handedOffTo, handedOffFrom: row.handedOffFrom,
    // Core records no claimant: only the destination can claim.
    claimedBy: null,
  };
}

/** Core's pending wakes under the table's names. A create's or handoff's wake is keyed on the item it wakes; a release's
 *  on the waiter's resume transition. */
function stagedIntents(db: Database.Database, repo: QueueRepository): DeliveryIntent[] {
  const rows = db.prepare(`SELECT outbox_id AS id, destination_session AS to_, audit_pointer AS itemId FROM outbox_entries
    WHERE delivery_state = 'pending' AND outbox_id LIKE ? ORDER BY rowid`).all(`${WAKE_INTENT_PREFIX}%`) as Array<{ id: string; to_: string; itemId: string }>;
  return rows.map(({ id, to_: to, itemId }) => {
    const key = id.slice(WAKE_INTENT_PREFIX.length);
    if (key.startsWith("blocker-")) return { id: `unparked:${itemId}:${key.slice("blocker-".length)}`, itemId, to, reason: "unparked" };
    return repo.getById(itemId)?.handedOffFrom
      ? { id: `handed-off:${itemId}`, itemId, to, reason: "handed-off" }
      : { id: `created:${itemId}`, itemId, to, reason: "created" };
  });
}

/** Core's refusals as the table reads them. */
async function asRule<T>(op: () => T | Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (err) {
    if (err instanceof QueueRepositoryError) throw new WorkRuleError(err.code, err.message);
    throw err;
  }
}

/** Core answers "recorded" whether or not the click changed anything; a click that changed an answer wrote a transition.
 *  Core's other reasons pass through in its own words, apart from `state-<state>`, its "no longer waiting". */
function answerDecision(result: RecordHumanAnswerResult, wroteAnswer: boolean): AnswerDecision {
  if (result.status === "recorded") {
    const answers = result.answers as Record<string, string>;
    return { kind: wroteAnswer ? "record" : "unchanged", answers, complete: result.complete };
  }
  const reason = result.reason.startsWith("state-") ? "not-pending" : result.reason;
  return { kind: "refused", reason } as AnswerDecision;
}

/** The repository's park advice, as `routes/queue.ts` gives it beside a park: a blank blocker names nothing that can clear
 *  it; a wait on a name that is no local item, no typed gate and no person keeps the name, and nothing here resumes it. */
function blockerAdvisory(repo: QueueRepository, row: QueueItem) {
  const on = row.blockedOn;
  if (row.state !== "blocked" || typeof on !== "string") return undefined;
  if (on.trim().length === 0) return { code: "blank_blocker", message: `${row.qitemId} is parked on a blank blocker` };
  if (typedGateBlockerPrefix(on) || repo.isPersonAddress(on) || repo.getById(on)) return undefined;
  return { code: "blocker_no_local_item", message: `No queue item named ${on} was found on this daemon` };
}

function repositoryStore(db: Database.Database = createAllMigrationsTestDb()): CaseStore {
  const repo = new QueueRepository(db, new EventBus(db));
  repo.attachOutbox(new OutboxHandler(db));
  /** Core asks every caller for these on work that reaches a person (an item for one, or a park on one). */
  const forPerson = (address: string) => repo.isPersonAddress(address) ? { summary: "A choice for a person", evidenceRef: "cases/choice.md" } : {};
  const staged = () => stagedIntents(db, repo);
  const answersWritten = (id: string) => repo.listTransitions(id).filter((t) => t.transitionNote?.startsWith("human-answer-recorded")).length;
  /** Runs one operation, and reports the wakes it staged. */
  async function change<T>(op: () => T | Promise<T>): Promise<{ result: T; intents: DeliveryIntent[] }> {
    const before = new Set(staged().map((i) => i.id));
    const result = await asRule(op);
    return { result, intents: staged().filter((i) => !before.has(i.id)) };
  }
  const queue: CaseQueue = {
    async create(input) {
      const { result, intents } = await change(() => repo.create({ qitemId: input.id, sourceSession: input.source,
        destinationSession: input.destination, body: input.body, ...(input.questions ? { humanQuestions: input.questions } : {}),
        ...forPerson(input.destination) }));
      return { item: workItem(result), intents, ...(result.createWarning ? { warning: result.createWarning } : {}) };
    },
    async claim(id, claimant) {
      const { result, intents } = await change(() => repo.claim({ qitemId: id, destinationSession: claimant }));
      return { item: workItem(result), intents };
    },
    async answer(id, actor, questionId, optionId) {
      const before = answersWritten(id);
      const result = await asRule(() => repo.recordHumanAnswer({ qitemId: id, actorSession: actor, questionId, optionId }));
      return { item: workItem(repo.getById(id)!), decision: answerDecision(result, answersWritten(id) > before) };
    },
    async finish(id, actor, closure) {
      const { result, intents } = await change(() => repo.update({ qitemId: id, actorSession: actor, state: "done",
        closureReason: closure.reason, ...(closure.target ? { closureTarget: closure.target } : {}),
        ...(closure.note ? { transitionNote: closure.note } : {}) }));
      return { item: workItem(result), intents };
    },
    async cancel(id, actor, note) {
      const { result, intents } = await change(() => repo.update({ qitemId: id, actorSession: actor, state: "canceled",
        ...(note ? { transitionNote: note } : {}) }));
      return { item: workItem(result), intents };
    },
    async block(id, actor, on) {
      const { result, intents } = await change(() => repo.update({ qitemId: id, actorSession: actor, state: "blocked", blockedOn: on,
        ...forPerson(on) }));
      const advisory = blockerAdvisory(repo, result);
      return { item: workItem(result), intents, ...(advisory ? { advisory } : {}) };
    },
    // Core names a successor itself; a caller's `successorId` has no place here.
    async handoff(id, actor, to, opts = {}) {
      const { result, intents } = await change(() => repo.handoff({ qitemId: id, fromSession: actor, toSession: to,
        ...(opts.body ? { body: opts.body } : {}) }));
      return { item: workItem(result.closed), successor: workItem(result.created), intents };
    },
  };
  return {
    queue,
    item: (id) => { const row = repo.getById(id); return row ? workItem(row) : null; },
    notes: (id) => repo.listTransitions(id).map((t) => t.transitionNote ?? t.state),
    staged,
    retire: (id) => { db.prepare("INSERT INTO queue_erased_ids (qitem_id, erased_at, reason) VALUES (?, ?, 'test')").run(id, new Date().toISOString()); },
    setState: (id, state) => { db.prepare("UPDATE queue_items SET state = ? WHERE qitem_id = ?").run(state, id); },
    restart: () => repositoryStore(db),
    person: "human-p@host",
    takesSuccessorIds: false,
  };
}

describe(`the shared case table (work-rules ${WORK_RULES_VERSION}) on Core's queue repository`, () => {
  it.each(QUEUE_CASES.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    await c.run(repositoryStore(), { equal: (actual, expected, what) => expect.soft(actual, what).toEqual(expected) }, "core");
  });
});
