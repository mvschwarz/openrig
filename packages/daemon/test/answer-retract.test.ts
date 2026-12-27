// Mission Control's `retract`: a person takes back an answer after it went back to the asker. The ask reopens and reads
// unanswered everywhere (its row, its answers, the attention read), the reply row that carried the answer is withdrawn,
// the history keeps the answer and who took it back, the asking seat gets one woken notice, and the next answer is a new
// reply row. A repeated retract returns the same withdrawal. Real SQLite (all migrations), the real queue, the Mission
// Control route and write contract, the queue's single-row read and the attention read.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { makeQueueRecordingCheck, makeTopologyDestinationCheck } from "../src/domain/queue-destination-check.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { missionControlRoutes } from "../src/routes/mission-control.js";
import { queueRoutes } from "../src/routes/queue.js";
import { attentionRoutes } from "../src/routes/attention.js";
import type { AttentionRead } from "../src/attention-surface.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const PERSON = "human-test@external", COLLEAGUE = "colleague-test@external", CHANNEL = "team-room@external";
const ASKER = "requester@test-rig", FAR_ASKER = "requester@far-rig";
const human = (entityId: string) => ({ entityId, class: "human" as const, displayName: entityId, address: `${entityId}@external`,
  connectorBindings: [], prefs: { deliveryClass: "A" as const } });
const registry = { ok: true as const, entities: [human("human-test"), human("colleague-test")] };
const QUESTIONS = [{ id: "pick", question: "Which build?", options: [{ id: "a", label: "Build A" }, { id: "b", label: "Build B" }] }];

const closes: Array<() => void> = [];
afterEach(() => { for (const close of closes.splice(0)) close(); });

function fixture() {
  const db = cloneAllMigrationsTestDb(); const bus = new EventBus(db);
  const sends: Array<{ session: string; text: string }> = [];
  const repo = new QueueRepository(db, bus, { validateRig: (session) => !session.endsWith("@far-rig"), loadHumanRegistry: () => registry,
    sharedChannels: () => [{ address: CHANNEL }],
    transport: { send: async (session: string, text: string) => { sends.push({ session, text }); return { ok: true, verified: true, sent: true }; } } });
  const contract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo: repo, actionLog: new MissionControlActionLog(db) });
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("queueRepo" as never, repo as never); c.set("eventBus" as never, bus as never);
    c.set("missionControlWriteContract" as never, contract as never);
    c.set("settingsStore" as never, { resolveOne: () => ({ value: "/nonexistent-retract-fixture" }) } as never);
    await next();
  });
  app.route("/api/mission-control", missionControlRoutes());
  app.route("/api/queue", queueRoutes());
  app.route("/api/attention", attentionRoutes());
  closes.push(() => db.close());
  const ask = async (extra: Record<string, unknown> = {}) => (await repo.create({ sourceSession: ASKER, destinationSession: PERSON,
    body: "Which build ships?", summary: "Which build ships?", humanIntent: "decision", humanQuestions: QUESTIONS,
    tags: ["project:demo", "mission:launch", "unrelated"], nudge: false, ...extra } as never)).qitemId;
  const read = async (id: string) => (await app.request(`/api/queue/${id}`)).json() as Promise<Record<string, any>>;
  const attention = async () => (await app.request("/api/attention")).json() as Promise<AttentionRead>;
  const act = async (body: Record<string, unknown>, actor = PERSON) => {
    const response = await app.request("/api/mission-control/action", { method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": actor }, body: JSON.stringify({ actorSession: actor, ...body }) });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };
  const toAsker = () => repo.list({ limit: 500 }).filter((item) => item.destinationSession === ASKER);
  const withdrawals = () => toAsker().filter((item) => item.tags?.includes("answer-withdrawn") && !item.tags.includes("human-answer"));
  const transitions = (id: string) => db.prepare("SELECT state, actor_session, transition_note FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id")
    .all(id) as Array<{ state: string; actor_session: string; transition_note: string | null }>;
  const actions = (id: string) => (db.prepare("SELECT action_verb, actor_session, reason, audit_notes_json FROM mission_control_actions WHERE qitem_id = ? ORDER BY rowid")
    .all(id) as Array<{ action_verb: string; actor_session: string; reason: string | null; audit_notes_json: string | null }>)
    .map((row) => ({ verb: row.action_verb, actor: row.actor_session, reason: row.reason, notes: row.audit_notes_json ? JSON.parse(row.audit_notes_json) : null }));
  /** Everything a refused retract must leave as it was. */
  const snapshot = () => JSON.stringify({
    items: db.prepare("SELECT * FROM queue_items ORDER BY rowid").all(),
    transitions: db.prepare("SELECT COUNT(*) AS n FROM queue_transitions").get(),
    actions: db.prepare("SELECT COUNT(*) AS n FROM mission_control_actions").get(),
  });
  return { db, repo, sends, ask, read, attention, act, settle, toAsker, withdrawals, transitions, actions, snapshot };
}

describe("retract: taking back an answer after it went back to the asker", () => {
  it("reopens the ask unanswered, withdraws its reply, tells the asker once at once, and the next answer is a new reply", async () => {
    const f = fixture(); const id = await f.ask();
    const answered = await f.act({ verb: "answer", qitemId: id, questionId: "pick", optionId: "a" });
    expect(answered).toMatchObject({ status: 200 });
    const firstReply = answered.body.createdQitemId as string;
    // The answer's receipt and the row's read name the answer a retract takes back.
    expect(answered.body.answerId).toBe(firstReply);
    expect((await f.read(id)).activeAnswer).toMatchObject({ answerId: firstReply, replyQitemId: firstReply, by: PERSON, text: "Which build?: Build A" });
    expect(f.repo.getById(id)).toMatchObject({ state: "done", humanAnswers: { pick: "a" } });
    await f.settle();
    f.sends.length = 0;

    const retracted = await f.act({ verb: "retract", qitemId: id, answerId: firstReply });
    expect(retracted).toMatchObject({ status: 200, body: { verb: "retract", qitemId: id, notifyAttempted: true,
      retract: { answerId: firstReply, notices: [{ to: ASKER, outcome: "wake_requested" }], message: expect.stringContaining(`A note went to ${ASKER}'s queue, with a wake.`) } } });
    await f.settle();

    // The ask: pending, with no active answer, resolution or closure, so every reader sees it unanswered.
    const ask = f.repo.getById(id)!;
    expect(ask).toMatchObject({ state: "pending", closureReason: null, closureTarget: null, resolution: null });
    expect(ask.humanAnswers ?? null).toBeNull();
    expect(await f.read(id)).toMatchObject({ state: "pending", answers: [], activeAnswer: null });
    expect(f.repo.answersForAsk(id)).toEqual([]);
    expect(f.repo.getHumanAnswer(id, PERSON)).toBeNull();
    expect(f.repo.listHumanAnswers(id, PERSON)).toEqual([]);
    expect((await f.attention()).items.some((item) => item.id === `queue:${id}`)).toBe(true);

    // The reply row: still there for the history, closed as canceled and tagged withdrawn.
    expect(f.repo.getById(firstReply)).toMatchObject({ state: "done", closureReason: "canceled" });
    expect(f.repo.getById(firstReply)!.tags).toEqual(expect.arrayContaining(["human-answer", "answer-withdrawn"]));
    expect(f.repo.withdrawnAnswerIds(id)).toEqual(new Set([firstReply]));

    // The asker: exactly one withdrawal notice, from the person, in plain words, with the ask's scope tags, woken at once.
    const [notice, ...more] = f.withdrawals();
    expect(more).toEqual([]);
    expect(notice).toMatchObject({ qitemId: retracted.body.createdQitemId, sourceSession: PERSON, destinationSession: ASKER, state: "pending",
      replyTo: id, body: `${PERSON} took back their answer to "Which build ships?" (${id}): Which build?: Build A. Something may already have `
        + "happened because of it: stop what's left and check what already happened. The question is open again; a new answer will come as a new message." });
    expect(notice!.tags).toEqual(expect.arrayContaining(["answer-withdrawn", "project:demo", "mission:launch"]));
    expect(notice!.tags).not.toContain("unrelated");
    expect(f.sends.filter((send) => send.session === ASKER)).toHaveLength(1);

    // The history keeps the answer, who gave it and who took it back.
    expect(f.transitions(id).map((t) => t.transition_note)).toEqual(expect.arrayContaining([
      expect.stringContaining(`mission-control:retract; ${PERSON} took back their answer (${firstReply}): Which build?: Build A`),
      `human-answer withdrawn: ${firstReply}`,
    ]));
    expect(f.actions(id).at(-1)).toMatchObject({ verb: "retract", actor: PERSON, reason: "Which build?: Build A",
      notes: { operation: `retract:${firstReply}`, withdrawn: { answerId: firstReply, replyQitemId: firstReply, answeredBy: PERSON, humanAnswers: { pick: "a" } } } });

    // Answered again: a new reply row with a new id carries the new choice, and the old answer isn't sent again.
    const again = await f.act({ verb: "answer", qitemId: id, questionId: "pick", optionId: "b" });
    expect(again).toMatchObject({ status: 200 });
    expect(again.body.createdQitemId).not.toBe(firstReply);
    expect(again.body.answerId).toBe(again.body.createdQitemId);
    expect(again.body.answer?.message ?? "").not.toMatch(/Already answered/);
    expect(f.repo.getById(id)).toMatchObject({ state: "done", humanAnswers: { pick: "b" } });
    const newReply = f.repo.getById(again.body.createdQitemId)!;
    expect(newReply.body).toContain("Which build?: Build B");
    expect((await f.read(id)).answers).toMatchObject([{ qitemId: newReply.qitemId, by: PERSON, text: "Which build?: Build B" }]);
    expect(f.toAsker().filter((item) => item.tags?.includes("human-answer"))).toHaveLength(2);
  });

  it("an answer in words: taken back, then a new answer in words goes back as a new row", async () => {
    const f = fixture(); const id = await f.ask({ humanQuestions: undefined });
    const first = await f.act({ verb: "answer", qitemId: id, decision: "Ship build A" });
    expect(f.repo.getById(id)?.state).toBe("done");
    expect(await f.act({ verb: "retract", qitemId: id, answerId: first.body.answerId })).toMatchObject({ status: 200 });
    expect(f.withdrawals()[0]!.body).toContain(`(${id}): Ship build A. Something may already have happened`);
    const second = await f.act({ verb: "answer", qitemId: id, decision: "Ship build B" });
    expect(second).toMatchObject({ status: 200 });
    expect(second.body.createdQitemId).not.toBe(first.body.createdQitemId);
    expect(f.repo.getById(second.body.createdQitemId)!.body).toContain("Ship build B");
    expect((await f.read(id)).answers).toMatchObject([{ text: "Ship build B" }]);
  });

  it("another person may take the answer back, recorded as themselves, never as the person who answered", async () => {
    const f = fixture(); const id = await f.ask();
    const answered = await f.act({ verb: "answer", qitemId: id, questionId: "pick", optionId: "a" });
    const retracted = await f.act({ verb: "retract", qitemId: id, answerId: answered.body.answerId }, COLLEAGUE);
    expect(retracted).toMatchObject({ status: 200 });
    expect(f.actions(id).at(-1)).toMatchObject({ verb: "retract", actor: COLLEAGUE, notes: { asked: PERSON, withdrawn: { answeredBy: PERSON } } });
    expect(f.transitions(id).find((t) => t.transition_note?.startsWith("reopen acknowledged: mission-control:retract"))).toMatchObject({
      actor_session: COLLEAGUE, transition_note: expect.stringContaining(`${COLLEAGUE} took back ${PERSON}'s answer`) });
    expect(f.withdrawals()).toMatchObject([{ sourceSession: COLLEAGUE, body: expect.stringContaining(`${COLLEAGUE} took back ${PERSON}'s answer to`) }]);
  });

  it("a retry of a retract returns its recorded withdrawal, even after a new answer, and never takes back the new answer", async () => {
    const f = fixture(); const id = await f.ask();
    const a = (await f.act({ verb: "answer", qitemId: id, questionId: "pick", optionId: "a" })).body.answerId as string;
    const first = await f.act({ verb: "retract", qitemId: id, answerId: a });
    expect(first.status).toBe(200);
    await f.settle();
    // Retried while the question is open again: the same withdrawal, nothing written or sent.
    let before = f.snapshot(); let sent = f.sends.length;
    expect(await f.act({ verb: "retract", qitemId: id, answerId: a }, COLLEAGUE)).toMatchObject({ status: 200,
      body: { reconciled: true, actionId: first.body.actionId, createdQitemId: first.body.createdQitemId, retract: first.body.retract } });
    await f.settle();
    expect(f.snapshot()).toBe(before);
    expect(f.sends.length).toBe(sent);

    // Found by the answer, not by a window of recent actions: many later actions don't hide it.
    for (let i = 0; i < 60; i++) expect((await f.act({ verb: "annotate", qitemId: id, annotation: `note ${i}` })).status).toBe(200);

    // The person answers B. The first retract, retried late (its response was lost), still returns its own withdrawal: B stands.
    const b = (await f.act({ verb: "answer", qitemId: id, questionId: "pick", optionId: "b" })).body.answerId as string;
    expect(b).not.toBe(a);
    await f.settle();
    before = f.snapshot(); sent = f.sends.length;
    expect(await f.act({ verb: "retract", qitemId: id, answerId: a })).toMatchObject({ status: 200, body: { reconciled: true, actionId: first.body.actionId } });
    await f.settle();
    expect(f.snapshot()).toBe(before);
    expect(f.sends.length).toBe(sent);
    expect(f.repo.getById(id)).toMatchObject({ state: "done", humanAnswers: { pick: "b" } });
    expect(f.withdrawals()).toHaveLength(1);

    // Taking back B means naming B: a new withdrawal.
    const third = await f.act({ verb: "retract", qitemId: id, answerId: b });
    expect(third).toMatchObject({ status: 200 });
    expect(third.body.reconciled).toBeUndefined();
    expect(f.withdrawals()).toHaveLength(2);
    expect(f.withdrawals().map((row) => row.body)).toEqual(expect.arrayContaining([expect.stringContaining("Build B")]));
  });

  it("an answer the ask no longer holds is refused as superseded, and nothing changes", async () => {
    const f = fixture(); const id = await f.ask();
    await f.act({ verb: "answer", qitemId: id, questionId: "pick", optionId: "a" });
    const before = f.snapshot();
    const refused = await f.act({ verb: "retract", qitemId: id, answerId: "qitem-some-other-answer" });
    expect(refused).toMatchObject({ status: 409, body: { error: "answer_superseded", currentAnswerId: (await f.read(id)).activeAnswer.answerId } });
    expect(f.snapshot()).toBe(before);
  });

  it("compares no revision: a reply the asker sent after the answer doesn't stop it", async () => {
    const f = fixture(); const id = await f.ask();
    const answered = await f.act({ verb: "answer", qitemId: id, questionId: "pick", optionId: "a" });
    const revision = (await f.read(id)).decisionRevision as string;
    await f.repo.create({ sourceSession: ASKER, destinationSession: PERSON, body: "Thanks, starting on it.", summary: "Thanks",
      humanIntent: "update", replyTo: id, nudge: false } as never);
    expect((await f.read(id)).decisionRevision).not.toBe(revision);
    const retracted = await f.act({ verb: "retract", qitemId: id, answerId: answered.body.answerId, expectedRevision: revision });
    expect(retracted).toMatchObject({ status: 200, body: { verb: "retract", revisionNote: expect.stringContaining("answerId") } });
    expect(f.repo.getById(id)?.state).toBe("pending");
  });

  it("an answer kept on the ask because the asker's rig isn't known: taken back, and the receipt says the asker wasn't told", async () => {
    const f = fixture(); const id = await f.ask({ sourceSession: FAR_ASKER });
    const answered = await f.act({ verb: "answer", qitemId: id, decision: "Ship build A", closeAsk: true });
    expect(f.repo.keptAnswer(id)).not.toBeNull();
    const answerId = answered.body.answerId as string;
    expect(answerId).toMatch(new RegExp(`^answer:${id}:0:`));
    const retracted = await f.act({ verb: "retract", qitemId: id, answerId });
    expect(retracted).toMatchObject({ status: 200, body: { createdQitemId: null, notifyAttempted: false,
      retract: { answerId, notices: [{ to: FAR_ASKER, qitemId: null, outcome: "undelivered", why: expect.stringContaining("unknown rig") }],
        message: expect.stringContaining(`${FAR_ASKER} wasn't told`) } } });
    expect(f.repo.getById(id)).toMatchObject({ state: "pending", resolution: null });
    expect(f.repo.keptAnswer(id)).toBeNull();
    expect(f.transitions(id).map((t) => t.transition_note)).toEqual(expect.arrayContaining([
      expect.stringContaining("human-answer not returned"), expect.stringContaining("answer-withdrawn notice undelivered")]));
    // A new answer is kept anew, as the one that counts.
    expect(await f.act({ verb: "answer", qitemId: id, decision: "Ship build B", closeAsk: true })).toMatchObject({ status: 200 });
    expect(f.repo.keptAnswer(id)?.words).toBe("Ship build B");
  });

  it("with notify false: the note is queued without a wake, and the receipt says only that", async () => {
    const f = fixture(); const id = await f.ask();
    const answered = await f.act({ verb: "answer", qitemId: id, questionId: "pick", optionId: "a" });
    await f.settle();
    f.sends.length = 0;
    const retracted = await f.act({ verb: "retract", qitemId: id, answerId: answered.body.answerId, notify: false });
    expect(retracted).toMatchObject({ status: 200, body: { notifyAttempted: false,
      retract: { notices: [{ to: ASKER, outcome: "not_woken" }], message: expect.stringContaining(`A note went to ${ASKER}'s queue, without a wake.`) } } });
    expect(String(retracted.body.retract.message)).not.toMatch(/prompt/);
    await f.settle();
    expect(f.sends.filter((send) => send.session === ASKER)).toEqual([]);
    expect(f.withdrawals()).toHaveLength(1);
  });

  it("a note whose wake couldn't be kept says the asker wasn't notified, and its retry says the same", async () => {
    const f = fixture();
    f.repo.attachOutbox(new OutboxHandler(f.db));
    const id = await f.ask();
    const answered = await f.act({ verb: "answer", qitemId: id, questionId: "pick", optionId: "a" });
    const full = vi.spyOn(f.repo as unknown as { stageWakeIntent: (...args: unknown[]) => void }, "stageWakeIntent").mockImplementation(() => {
      throw Object.assign(new Error("Held-message quota is full. No input was written."), { code: "retained_quota_full" });
    });
    const retracted = await f.act({ verb: "retract", qitemId: id, answerId: answered.body.answerId });
    full.mockRestore();
    expect(retracted).toMatchObject({ status: 200, body: { notifyAttempted: false,
      retract: { notices: [{ to: ASKER, outcome: "wake_not_retained" }], message: expect.stringContaining("it wasn't woken: too many messages are already waiting for it") } } });
    expect(f.withdrawals()).toHaveLength(1);
    expect(await f.act({ verb: "retract", qitemId: id, answerId: answered.body.answerId })).toMatchObject({ status: 200,
      body: { reconciled: true, retract: { notices: [{ to: ASKER, outcome: "wake_not_retained" }] } } });
  });

  it("an ask with relayed answers reads as an unsupported kind, never as holding no answer", async () => {
    const f = fixture(); const id = await f.ask();
    await f.act({ verb: "answer", qitemId: id, questionId: "pick", optionId: "a" });
    f.db.prepare("UPDATE queue_items SET relayed_answers = ? WHERE qitem_id = ?")
      .run(JSON.stringify({ relays: [], corrections: [], returnId: "qitem-relay-return-fixture" }), id);
    expect((await f.read(id)).activeAnswer).toEqual({ unsupported: "relayed" });
  });

  it("an asker nothing here can reach, with the daemon's own destination checks: taken back, and the receipt says it wasn't told", async () => {
    const db = cloneAllMigrationsTestDb(); closes.push(() => db.close());
    const bus = new EventBus(db);
    // A daemon with a running rig of its own, as a real one has.
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-test', 'test-rig')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('node-a', 'rig-test', 'worker', 'claude-code', '/tmp')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('sess-a', 'node-a', 'worker@test-rig', 'running', '2026-12-08 02:00:00')").run();
    db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('bind-a', 'node-a', 'tmux', 'worker@test-rig', '%1')").run();
    // The destination checks as the daemon composes them: an address naming an unknown rig is still recorded.
    const validateRig = makeTopologyDestinationCheck({ findRigsByName: (name) => ["test-rig"].filter((rig) => rig === name),
      loadHumanRegistry: () => registry, sharedChannels: () => [] });
    const repo = new QueueRepository(db, bus, { validateRig, canRecordDestination: makeQueueRecordingCheck(validateRig), loadHumanRegistry: () => registry,
      transport: { send: async () => ({ ok: true, verified: true, sent: true }) } });
    const contract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo: repo, actionLog: new MissionControlActionLog(db) });
    const asker = "requester@no-such-rig";
    const id = (await repo.create({ sourceSession: asker, destinationSession: PERSON, body: "Which build ships?", summary: "Which build ships?",
      humanIntent: "decision", nudge: false } as never)).qitemId;
    const answered = await contract.act({ verb: "answer", qitemId: id, actorSession: PERSON, decision: "Ship build A" });
    const retracted = await contract.act({ verb: "retract", qitemId: id, actorSession: PERSON, answerId: answered.answerId });
    const [notice] = retracted.retract!.notices;
    expect(notice).toMatchObject({ to: asker, outcome: "undelivered", why: expect.stringContaining(`nothing on this OpenRig can reach ${asker}`) });
    expect(retracted.notifyAttempted).toBe(false);
    expect(retracted.retract!.message).toContain(`${asker} wasn't told`);
    expect(retracted.retract!.message).toContain("kept in its queue for the record");
    // The withdrawal itself stands.
    expect(repo.getById(id)).toMatchObject({ state: "pending" });
    expect(repo.activeAnswer(repo.getById(id)!)).toBeNull();
    // Its row is kept for the record, and its own delivery says the same: nothing holds that address.
    expect(notice!.qitemId).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(repo.getById(notice!.qitemId!)?.lastNudgeResult ?? "").toMatch(/^unroutable:/);
  });

  describe("refusals change nothing", () => {
    const expectRefused = async (f: ReturnType<typeof fixture>, body: Record<string, unknown>, status: number, error: string, actor = PERSON) => {
      const before = f.snapshot();
      const refused = await f.act({ verb: "retract", ...body }, actor);
      expect(refused).toMatchObject({ status, body: { error } });
      expect(String(refused.body.message)).toMatch(/Nothing was (changed|recorded)/);
      expect(f.snapshot()).toBe(before);
    };

    it("a retract that doesn't name the answer", async () => {
      const f = fixture(); const id = await f.ask();
      await f.act({ verb: "answer", qitemId: id, questionId: "pick", optionId: "a" });
      await expectRefused(f, { qitemId: id }, 400, "answer_required");
    });

    it("an ask still waiting on its answer", async () => {
      const f = fixture(); const id = await f.ask();
      await expectRefused(f, { qitemId: id, answerId: "qitem-anything" }, 409, "not_answered");
    });

    it("a row not closed by a person's answer: approved, or dropped", async () => {
      const f = fixture();
      const approved = await f.ask();
      expect(await f.act({ verb: "approve", qitemId: approved })).toMatchObject({ status: 200 });
      expect((await f.read(approved)).activeAnswer).toBeNull();
      await expectRefused(f, { qitemId: approved, answerId: "qitem-anything" }, 409, "not_answered");
      const dropped = await f.ask();
      expect(await f.act({ verb: "drop", qitemId: dropped, reason: "not needed" })).toMatchObject({ status: 200 });
      await expectRefused(f, { qitemId: dropped, answerId: "qitem-anything" }, 409, "not_answered");
    });

    it("a shared channel, as for every verb", async () => {
      const f = fixture(); const id = await f.ask();
      const answered = await f.act({ verb: "answer", qitemId: id, questionId: "pick", optionId: "a" });
      await expectRefused(f, { qitemId: id, answerId: answered.body.answerId }, 400, "answer_not_recorded", CHANNEL);
    });

    it("a seat that may not answer the ask", async () => {
      const f = fixture(); const id = await f.ask();
      const answered = await f.act({ verb: "answer", qitemId: id, questionId: "pick", optionId: "a" });
      await expectRefused(f, { qitemId: id, answerId: answered.body.answerId }, 403, "retract_not_permitted", "bystander@test-rig");
    });

    it("relayed answers, whose journal records which is current", async () => {
      const f = fixture(); const id = await f.ask();
      const answered = await f.act({ verb: "answer", qitemId: id, questionId: "pick", optionId: "a" });
      f.db.prepare("UPDATE queue_items SET relayed_answers = ? WHERE qitem_id = ?")
        .run(JSON.stringify({ relays: [], corrections: [], returnId: "qitem-relay-return-fixture" }), id);
      await expectRefused(f, { qitemId: id, answerId: answered.body.answerId }, 409, "relayed_answer_not_retractable");
    });

    it("an unknown row", async () => {
      const f = fixture();
      expect(await f.act({ verb: "retract", qitemId: "qitem-does-not-exist", answerId: "x" })).toMatchObject({ status: 404, body: { error: "qitem_not_found" } });
    });
  });

  it("is listed among the supported verbs a refused unknown verb names", async () => {
    const f = fixture();
    const unknown = await f.act({ verb: "no-such-verb", qitemId: "x" });
    expect(unknown.body.supported).toContain("retract");
  });
});
