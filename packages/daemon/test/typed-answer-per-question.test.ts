// Route-level (#3556): the real Mission Control route and write contract on a migrated SQLite. A person's typed words on an
// ask with several questions answer one question, the one they name or else the first unanswered one, and the ask stays
// open until every question has an answer, or until the person closes the whole ask. A one-question ask is as before.
import { afterEach, describe, expect, it } from "vitest";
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
  const contract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo: repo, actionLog: new MissionControlActionLog(db) });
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
  return { repo, ask, answer, replies };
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
      humanAnswers: { ship: { kind: "typed-reply", text: "Yes, but quietly", placement: "first-unanswered", unansweredCount: 1 } } });
    expect(f.repo.getById(qitemId)?.humanAnswers).not.toHaveProperty("when");
    expect(f.replies(qitemId)).toEqual([]);

    // With the first question answered by a click, unplaced words go to the next one still open.
    const g = await f.ask();
    await f.answer({ qitemId: g, questionId: "ship", optionId: "no" });
    expect(f.repo.getById(g)).toMatchObject({ state: "pending", humanAnswers: { ship: "no" } });
    await f.answer({ qitemId: g, decision: "Not this week" });
    expect(f.repo.getById(g)).toMatchObject({ state: "done",
      humanAnswers: { ship: "no", when: { kind: "typed-reply", text: "Not this week", placement: "first-unanswered", unansweredCount: 0 } } });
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

  it("a one-question ask's words close it as before", async () => {
    const f = fixture();
    const qitemId = await f.ask([two[0]]);
    expect((await f.answer({ qitemId, decision: "Yes, ship it" })).status).toBe(200);
    expect(f.repo.getById(qitemId)).toMatchObject({ state: "done",
      humanAnswers: { ship: { kind: "typed-reply", text: "Yes, ship it", placement: "first-unanswered", unansweredCount: 0 } } });
    expect(f.replies(qitemId)).toHaveLength(1);
  });

  it("words for a question the ask doesn't have are refused, and nothing is recorded or sent", async () => {
    const f = fixture();
    const qitemId = await f.ask();
    const res = await f.answer({ qitemId, questionId: "budget", decision: "Ten thousand" });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(res.body)).toContain("unknown-question");
    expect(f.repo.getById(qitemId)).toMatchObject({ state: "pending" });
    expect(f.repo.getById(qitemId)?.humanAnswers ?? {}).toEqual({});
    expect(f.replies(qitemId)).toEqual([]);
  });
});
