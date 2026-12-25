// Route-level: the real Mission Control route and write contract on a migrated SQLite. An ask filed as steps (each question offers an
// option with id "done") is ticked off one step at a time. Each step marked done, while others are still open, sends the asker one
// progress reply that wakes it and leaves the ask open: "<person> marked "<step>" done: 1 of 3 done, 2 to go." The last step's answer is
// the ordinary full answer, with no extra line. A retry sends nothing twice. Any other partial answer is as before: recorded, no reply.
import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { missionControlRoutes } from "../src/routes/mission-control.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const PERSON = "human-test@external", ASKER = "requester@test-rig";
const registry = { ok: true as const, entities: [{ entityId: "human-test", class: "human" as const, displayName: "Test person", address: PERSON,
  connectorBindings: [], prefs: { deliveryClass: "A" as const } }] };
const step = (id: string, question: string) => ({ id, question, options: [{ id: "done", label: "Done" }, { id: "not-yet", label: "Not yet" }] });
const STEPS = [step("nas", "Connect the NAS"), step("copy", "Copy the archive"), step("check", "Check the backup ran")];

const closes: Array<() => void> = [];
afterEach(() => { for (const close of closes.splice(0).reverse()) close(); });

function fixture() {
  const db = cloneAllMigrationsTestDb();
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
  const ask = async (humanQuestions = STEPS, tags = ["project:storage"]) => (await repo.create({ sourceSession: ASKER, destinationSession: PERSON,
    body: "Set up the storage", summary: "Storage setup", humanIntent: "decision", humanQuestions, tags, evidenceRef: "/fixture/steps", nudge: false })).qitemId;
  const answer = async (body: Record<string, unknown>) => {
    const response = await app.request("/api/mission-control/action", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ verb: "answer", actorSession: PERSON, ...body }) });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  const toAsker = (qitemId: string) => repo.list({ limit: 100 }).filter((item) => item.replyTo === qitemId && item.destinationSession === ASKER);
  return { repo, contract, ask, answer, toAsker };
}

describe("a step marked done tells the asker, and the ask stays open", () => {
  it("each step done, while others are open, is one progress reply that wakes the asker; the ask stays pending", async () => {
    const f = fixture();
    const id = await f.ask();
    const one = await f.answer({ qitemId: id, questionId: "nas", optionId: "done", auditNotes: { operationId: "op-step-1" } });
    expect(one.status).toBe(200);
    expect(f.repo.getById(id)).toMatchObject({ state: "pending", humanAnswers: { nas: "done" } });
    let rows = f.toAsker(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: "pending", sourceSession: PERSON });
    expect(rows[0]!.tags).toEqual(expect.arrayContaining(["human-answer-progress", "project:storage"]));
    expect(rows[0]!.tags).not.toContain("human-answer");
    expect(rows[0]!.body).toContain(`Test person marked "Connect the NAS" done: 1 of 3 done, 2 to go.`);
    expect(one.body.answer?.createdQitemId ?? one.body.createdQitemId ?? rows[0]!.qitemId).toBe(rows[0]!.qitemId);

    await f.answer({ qitemId: id, questionId: "copy", optionId: "done", auditNotes: { operationId: "op-step-2" } });
    rows = f.toAsker(id);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.body).join("\n")).toContain(`Test person marked "Copy the archive" done: 2 of 3 done, 1 to go.`);
    expect(f.repo.getById(id)?.state).toBe("pending");
  });

  it("a retry of the same tick sends nothing twice", async () => {
    const f = fixture();
    const id = await f.ask();
    await f.answer({ qitemId: id, questionId: "nas", optionId: "done", auditNotes: { operationId: "op-step-r" } });
    await f.answer({ qitemId: id, questionId: "nas", optionId: "done", auditNotes: { operationId: "op-step-r" } });
    await f.answer({ qitemId: id, questionId: "nas", optionId: "done", auditNotes: { operationId: "op-step-r2" } });
    expect(f.toAsker(id)).toHaveLength(1);
  });

  it("the last step's answer is the ordinary full answer: the ask closes, one human-answer reply, no extra progress line", async () => {
    const f = fixture();
    const id = await f.ask();
    for (const [n, q] of ["nas", "copy", "check"].entries()) await f.answer({ qitemId: id, questionId: q, optionId: "done", auditNotes: { operationId: `op-last-${n}` } });
    expect(f.repo.getById(id)?.state).toBe("done");
    const rows = f.toAsker(id);
    expect(rows.filter((r) => r.tags?.includes("human-answer-progress"))).toHaveLength(2);
    expect(rows.filter((r) => r.tags?.includes("human-answer"))).toHaveLength(1);
    expect(rows.find((r) => r.tags?.includes("human-answer"))!.body).not.toMatch(/to go\./);
  });

  it("any other partial answer is as before: a question without a done option, or a step answered Not yet, sends no reply", async () => {
    const f = fixture();
    const decision = [{ id: "ship", question: "Ship it?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] },
      { id: "when", question: "When?", options: [{ id: "today", label: "Today" }, { id: "monday", label: "Monday" }] }];
    const id = await f.ask(decision);
    await f.answer({ qitemId: id, questionId: "ship", optionId: "yes", auditNotes: { operationId: "op-dec-1" } });
    expect(f.repo.getById(id)?.state).toBe("pending");
    expect(f.toAsker(id)).toHaveLength(0);
    const steps = await f.ask();
    await f.answer({ qitemId: steps, questionId: "nas", optionId: "not-yet", auditNotes: { operationId: "op-notyet" } });
    expect(f.toAsker(steps)).toHaveLength(0);
  });

  it("an app's submission ticks a step inside its envelope: one progress reply; a submission whose check fails records nothing and tells nobody", async () => {
    const f = fixture();
    const id = await f.ask();
    const calls: string[] = [];
    const submission = (fail = false) => ({ verify: () => { calls.push("verify"); if (fail) throw new Error("the app's submission isn't valid"); },
      checkpoint: () => { calls.push("checkpoint"); }, finalize: () => ({}) });
    await f.contract.act({ verb: "answer", qitemId: id, actorSession: PERSON, questionId: "nas", optionId: "done", auditNotes: { operationId: "op-app-1" }, appSubmission: submission() } as never);
    expect(calls).toContain("verify");
    expect(f.repo.getById(id)).toMatchObject({ state: "pending", humanAnswers: { nas: "done" } });
    expect(f.toAsker(id).filter((r) => r.tags?.includes("human-answer-progress"))).toHaveLength(1);
    await expect(f.contract.act({ verb: "answer", qitemId: id, actorSession: PERSON, questionId: "copy", optionId: "done", auditNotes: { operationId: "op-app-2" },
      appSubmission: submission(true) } as never)).rejects.toThrow();
    expect(f.repo.getById(id)?.humanAnswers).toEqual({ nas: "done" });
    expect(f.toAsker(id)).toHaveLength(1);
  });

});
