// Route-level (#3556): the real Mission Control route and write contract on a migrated SQLite. A person's typed words on an
// ask with several questions answer one question, the one they name or else the first unanswered one, and the ask stays
// open until every question has an answer, or until the person closes the whole ask. A one-question ask is as before.
import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { missionControlRoutes } from "../src/routes/mission-control.js";

const PERSON = "human-test@external", ASKER = "requester@test-rig";
const registry = { ok: true as const, entities: [{ entityId: "human-test", class: "human" as const, displayName: "Test person", address: PERSON,
  connectorBindings: [{ kind: "slack" as const, connectorRef: "primary", secretsRef: "unused", role: "primary" as const, handle: "UTEST" }],
  prefs: { deliveryClass: "A" as const } }] };
const two = [
  { id: "ship", question: "Ship it?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] },
  { id: "when", question: "When?", options: [{ id: "today", label: "Today" }, { id: "monday", label: "Monday" }] },
];

const closes: Array<() => void> = [];
afterEach(() => { for (const close of closes.splice(0).reverse()) close(); });

function fixture() {
  const db = new Database(":memory:");
  migrate(db, ALL_MIGRATIONS);
  const bus = new EventBus(db);
  const repo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => registry,
    transport: { send: async () => ({ ok: true, verified: true, sent: true }) } });
  const log = new MissionControlActionLog(db);
  const contract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo: repo, actionLog: log });
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("queueRepo" as never, repo as never); c.set("eventBus" as never, bus as never);
    c.set("missionControlWriteContract" as never, contract as never);
    await next();
  });
  app.route("/api/mission-control", missionControlRoutes());
  closes.push(() => db.close());
  const ask = async (questions = two) => (await repo.create({ sourceSession: ASKER, destinationSession: PERSON, body: "Questions",
    summary: "Ship and when", humanIntent: "decision", humanQuestions: questions, evidenceRef: "/fixture/decision", nudge: false })).qitemId;
  const answer = async (body: Record<string, unknown>) => {
    const response = await app.request("/api/mission-control/action", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ verb: "answer", actorSession: PERSON, authority: "primary-user", ...body }) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const replies = (qitemId: string) => repo.list({ limit: 50 }).filter((item) => item.replyTo === qitemId);
  return { repo, bus, log, ask, answer, replies };
}

describe("typed answers on an ask with several questions (#3556)", () => {
  it("words with a questionId reach that question, and the ask stays open with nothing sent back", async () => {
    const f = fixture();
    const qitemId = await f.ask();
    const res = await f.answer({ qitemId, questionId: "when", decision: "After the Tuesday release" });
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toContain("Ship it?"); // still unanswered, and said so
    expect(f.repo.getById(qitemId)).toMatchObject({ state: "pending",
      humanAnswers: { when: { kind: "typed-reply", text: "After the Tuesday release", placement: "explicit", unansweredCount: 1 } } });
    expect(f.repo.getById(qitemId)?.humanAnswers).not.toHaveProperty("ship");
    expect(f.replies(qitemId)).toEqual([]);
  });

  it("words with no question named answer only the first unanswered question, and the ask stays open", async () => {
    const f = fixture();
    const qitemId = await f.ask();
    expect((await f.answer({ qitemId, decision: "Yes, but quietly" })).status).toBe(200);
    expect(f.repo.getById(qitemId)).toMatchObject({ state: "pending",
      humanAnswers: { ship: { kind: "typed-reply", text: "Yes, but quietly", placement: "explicit", unansweredCount: 1 } } });
    expect(f.repo.getById(qitemId)?.humanAnswers).not.toHaveProperty("when");
    expect(f.replies(qitemId)).toEqual([]);

    // With the first question answered by a click, unplaced words go to the next one still open.
    const g = await f.ask();
    await f.answer({ qitemId: g, questionId: "ship", optionId: "no" });
    expect(f.repo.getById(g)).toMatchObject({ state: "pending", humanAnswers: { ship: "no" } });
    await f.answer({ qitemId: g, decision: "Not this week" });
    expect(f.repo.getById(g)).toMatchObject({ state: "done",
      humanAnswers: { ship: "no", when: { kind: "typed-reply", text: "Not this week", placement: "explicit", unansweredCount: 0 } } });
    // The asker reads an answer to that question, never a whole reply with questions "left unanswered".
    expect(f.replies(g)[0].body).toContain('Typed reply to "When?": Not this week');
    expect(f.replies(g)[0].body).not.toContain("left unanswered");
  });

  it("the ask closes once every question has an answer, and one reply carries all of them", async () => {
    const f = fixture();
    const qitemId = await f.ask();
    await f.answer({ qitemId, questionId: "when", decision: "Monday morning" });
    expect(f.repo.getById(qitemId)?.state).toBe("pending");
    const last = await f.answer({ qitemId, questionId: "ship", optionId: "yes" });
    expect(last.status).toBe(200);
    expect(f.repo.getById(qitemId)?.state).toBe("done");
    const [reply, ...more] = f.replies(qitemId);
    expect(more).toEqual([]);
    expect(reply.destinationSession).toBe(ASKER);
    expect(reply.body).toContain("Ship it?: Yes");
    expect(reply.body).toContain('Typed reply to "When?": Monday morning');

    // Words alone can complete the set too.
    const g = await f.ask();
    await f.answer({ qitemId: g, decision: "Yes" });
    await f.answer({ qitemId: g, decision: "Today" });
    expect(f.repo.getById(g)?.state).toBe("done");
    expect(f.replies(g)).toHaveLength(1);
    expect(f.replies(g)[0].body).toMatch(/Ship it\?.*: Yes[\s\S]*When\?.*: Today/);
  });

  it("closeAsk still closes the whole ask with the words, leaving the other questions unanswered", async () => {
    const f = fixture();
    const qitemId = await f.ask();
    const res = await f.answer({ qitemId, decision: "Drop both, we are not shipping", closeAsk: true });
    expect(res.status).toBe(200);
    expect(f.repo.getById(qitemId)?.state).toBe("done");
    expect(f.repo.getById(qitemId)?.humanAnswers).not.toHaveProperty("when");
    expect(f.replies(qitemId)).toHaveLength(1);
    expect(f.replies(qitemId)[0].body).toContain("Drop both, we are not shipping");
  });

  it("a retry under the same operationId that adds closeAsk is a new operation, not the earlier one again", async () => {
    const f = fixture();
    const qitemId = await f.ask();
    const expectedRevision = f.repo.decisionRevision(f.repo.getById(qitemId)!);
    await f.answer({ qitemId, decision: "Yes", expectedRevision, auditNotes: { operationId: "op-1" } });
    expect(f.repo.getById(qitemId)?.state).toBe("pending");
    const retry = await f.answer({ qitemId, decision: "Yes", closeAsk: true, expectedRevision, auditNotes: { operationId: "op-1" } });
    // Not taken for the first send (which would answer "reconciled" and leave the ask open): a new operation on a stale
    // revision, so the person is told to read the ask again.
    expect(retry).toMatchObject({ status: 409, body: { error: "decision_revision_changed" } });
  });

  it("a one-question ask's words close it as before", async () => {
    const f = fixture();
    const qitemId = await f.ask([two[0]]);
    expect((await f.answer({ qitemId, decision: "Yes, ship it" })).status).toBe(200);
    expect(f.repo.getById(qitemId)).toMatchObject({ state: "done",
      humanAnswers: { ship: { kind: "typed-reply", text: "Yes, ship it", placement: "first-unanswered", unansweredCount: 0 } } });
    expect(f.replies(qitemId)).toHaveLength(1);
  });

  it("words with no question named put the question they took on queue.answer_recorded", async () => {
    const f = fixture();
    const qitemId = await f.ask();
    await f.answer({ qitemId, questionId: "ship", optionId: "yes" });
    const seq = f.bus.maxSeq();
    await f.answer({ qitemId, decision: "Next Thursday" });
    const events = f.bus.replayAll(seq).filter((e) => e.type === "queue.answer_recorded");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ qitemId, questionId: "when", answered: 2, questions: 2, complete: true });
  });

  it("different words for a question of a complete set go back unplaced, and the same words again are a retry (#3556)", async () => {
    const f = fixture();
    const qitemId = await f.ask();
    // Recorded straight on the queue, so the complete set is still pending (as after a return that didn't finish).
    f.repo.recordHumanAnswer({ qitemId, actorSession: PERSON, questionId: "ship", optionId: "yes" });
    f.repo.recordHumanAnswer({ qitemId, actorSession: PERSON, questionId: "when", optionId: "", text: "Today" });
    expect(f.repo.recordHumanAnswer({ qitemId, actorSession: PERSON, questionId: "when", optionId: "", text: "Actually Monday" }))
      .toEqual({ status: "not-applicable", reason: "set-complete" });
    // The same words for the same question are the person's own retry: the recorded set, as before.
    expect(f.repo.recordHumanAnswer({ qitemId, actorSession: PERSON, questionId: "when", optionId: "", text: "Today" }))
      .toMatchObject({ status: "recorded", complete: true });

    const res = await f.answer({ qitemId, questionId: "when", decision: "Actually Monday" });
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toContain("Not placed on a question");
    expect(f.repo.getById(qitemId)).toMatchObject({ state: "pending",
      humanAnswers: { ship: "yes", when: { kind: "typed-reply", text: "Today" } } });
    const sent = f.replies(qitemId);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ destinationSession: ASKER, tags: expect.arrayContaining(["human-reply-unplaced"]) });
    expect(sent[0]?.body).toContain("Selected question: when.");
    expect(sent[0]?.body).toMatch(/Actually Monday$/);
    // Sent again unchanged: no second delivery.
    expect((await f.answer({ qitemId, questionId: "when", decision: "Actually Monday" })).status).toBe(200);
    expect(f.replies(qitemId)).toHaveLength(1);
  });

  for (const words of ["Ten thousand", "no", "Yes, if legal signs off by Friday"]) {
    it(`words naming a question the ask doesn't have go back whole and unplaced, changing no answer: ${JSON.stringify(words)} (#3556)`, async () => {
      const f = fixture();
      const qitemId = await f.ask();
      const res = await f.answer({ qitemId, questionId: "budget", decision: words });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ answer: { outcome: "recorded", unplaced: true, unanswered: ["Ship it?", "When?"],
        message: expect.stringContaining("Not placed on a question: The ask has no question \"budget\".") } });
      expect(f.repo.getById(qitemId)).toMatchObject({ state: "pending" });
      expect(f.repo.getById(qitemId)?.humanAnswers ?? {}).toEqual({});
      const sent = f.replies(qitemId);
      expect(sent).toHaveLength(1);
      // From whoever the answer is recorded as (here the person at the terminal), as the ask's return would be.
      expect(sent[0]).toMatchObject({ destinationSession: ASKER, summary: "Direct reply (not placed): Ship and when" });
      expect(sent[0]?.body).toContain(`Direct reply from ${sent[0]?.sourceSession} on ${qitemId}; no answer was changed.`);
      expect(sent[0]?.body).toContain("Selected question: budget.");
      expect(sent[0]?.body).toContain("Open questions: ship: Ship it?; when: When?");
      expect(sent[0]?.body.endsWith(`\n\n${words}`)).toBe(true);
      // An identical retry, even as a new operation, sends nothing twice.
      expect((await f.answer({ qitemId, questionId: "budget", decision: words })).status).toBe(200);
      expect(f.replies(qitemId)).toHaveLength(1);
    });
  }

  it("words with no question named on a complete set close it as a whole reply that carries the recorded answers", async () => {
    const f = fixture();
    const qitemId = await f.ask();
    f.repo.recordHumanAnswer({ qitemId, actorSession: PERSON, questionId: "ship", optionId: "yes" });
    f.repo.recordHumanAnswer({ qitemId, actorSession: PERSON, questionId: "when", optionId: "today" });
    expect((await f.answer({ qitemId, decision: "Actually Monday" })).status).toBe(200);
    expect(f.repo.getById(qitemId)).toMatchObject({ state: "done", humanAnswers: { ship: "yes", when: "today" } });
    const [reply] = f.replies(qitemId);
    expect(reply?.body).toContain("Actually Monday");
    expect(reply?.body).toContain("Earlier answers: ");
    // No question was left to hold the words, so the reply doesn't say one does.
    expect(reply?.body).not.toContain("holds these words");
  });

  it("words naming a question on an ask with no questions go back unplaced and leave it open; unnamed words still close it", async () => {
    const f = fixture();
    const plain = async () => (await f.repo.create({ sourceSession: ASKER, destinationSession: PERSON, body: "Thoughts?",
      summary: "No questions", humanIntent: "decision", evidenceRef: "/fixture/decision", nudge: false })).qitemId;
    const qitemId = await plain();
    const res = await f.answer({ qitemId, questionId: "budget", decision: "Ten thousand" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ answer: { outcome: "recorded", unplaced: true,
      message: expect.stringContaining("The ask has no question \"budget\".") } });
    expect(f.repo.getById(qitemId)).toMatchObject({ state: "pending" });
    const sent = f.replies(qitemId);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body.endsWith("\n\nTen thousand")).toBe(true);
    // Words with no question named are the reply, as before: the ask closes.
    const other = await plain();
    expect((await f.answer({ qitemId: other, decision: "Ten thousand" })).status).toBe(200);
    expect(f.repo.getById(other)).toMatchObject({ state: "done" });
  });

  it("two different messages from the same person for the same unknown question each go back (#3556)", async () => {
    const f = fixture();
    const qitemId = await f.ask();
    expect((await f.answer({ qitemId, questionId: "budget", decision: "Ten thousand" })).status).toBe(200);
    expect((await f.answer({ qitemId, questionId: "budget", decision: "Make that twelve" })).status).toBe(200);
    const sent = f.replies(qitemId).map(item => item.body);
    expect(sent).toHaveLength(2);
    expect(sent.some(body => body.endsWith("\n\nTen thousand"))).toBe(true);
    expect(sent.some(body => body.endsWith("\n\nMake that twelve"))).toBe(true);
  });

  it("typed words whose audit fails are not kept, so a retry answers the same question, not the next", async () => {
    const f = fixture();
    const qitemId = await f.ask();
    const expectedRevision = f.repo.decisionRevision(f.repo.getById(qitemId)!);
    const original = f.log.record.bind(f.log);
    vi.spyOn(f.log, "record").mockImplementationOnce(() => { throw new Error("fixture audit failure"); }).mockImplementation(original);
    const body = { qitemId, decision: "Yes, but quietly", expectedRevision, auditNotes: { operationId: "op-typed-audit" } };
    expect((await f.answer(body)).status).toBeGreaterThanOrEqual(500);
    expect(f.repo.getById(qitemId)?.humanAnswers ?? {}).toEqual({});
    const retry = await f.answer(body);
    expect(retry.status).toBe(200);
    expect(f.repo.getById(qitemId)).toMatchObject({ state: "pending",
      humanAnswers: { ship: { kind: "typed-reply", text: "Yes, but quietly", placement: "explicit" } } });
    expect(f.repo.getById(qitemId)?.humanAnswers).not.toHaveProperty("when");
  });
});
