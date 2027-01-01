import { afterEach, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { PROMPT_ALERT_TAG } from "../src/domain/queue-wake-ladder.js";
import { PAIR_SOURCE_SESSION } from "../src/domain/hosts/pairing-ask.js";
import { eraseQueue } from "../src/domain/queue-erasure.js";
import { buildQueueTransfer } from "../src/domain/queue-transfer-export.js";
import { parseQueueTransfer } from "../src/domain/queue-transfer-parse.js";
import { AUTHORIZATION_KIND, parseAuthorization } from "../src/domain/queue-transfer-records.js";
import { QueueTransferSource } from "../src/domain/queue-transfer-relinquish.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { queueRoutes } from "../src/routes/queue.js";
import { missionControlRoutes } from "../src/routes/mission-control.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const person = "reader@external", secondPerson = "second-reader@external", asker = "author@rig", relaySeat = "reviewer@rig";
const registry = { ok: true as const, entities: [
  { entityId: "reader", class: "human" as const, displayName: "Reader", address: person,
    connectorBindings: [], prefs: { deliveryClass: "A" as const } },
  { entityId: "second-reader", class: "human" as const, displayName: "Second Reader", address: secondPerson,
    connectorBindings: [], prefs: { deliveryClass: "A" as const } },
] };
const questions = ["first", "second"].map(id => ({ id, question: id,
  options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }));
const closes: (() => void)[] = [];
afterEach(() => { for (const close of closes.splice(0)) close(); vi.useRealTimers(); });

async function fixture(structured = false, extraQuestion = false, sharedChannel?: string) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-02-03T04:05:06Z"));
  const db = cloneAllMigrationsTestDb();
  closes.push(() => db.close());
  const bus = new EventBus(db);
  const repo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => registry,
    sharedChannels: () => sharedChannel ? [{ address: sharedChannel }] : [] });
  const contract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo: repo, actionLog: new MissionControlActionLog(db) });
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("queueRepo" as never, repo as never);
    c.set("eventBus" as never, bus as never);
    c.set("missionControlWriteContract" as never, contract as never);
    await next();
  });
  app.route("/api/queue", queueRoutes());
  app.route("/api/mission-control", missionControlRoutes());
  const ask = await repo.create({ sourceSession: asker, destinationSession: person, summary: "Synthetic ask", body: "What do you think?",
    evidenceRef: "/fixture/evidence", humanIntent: "decision", ...(structured ? {
      humanQuestions: extraQuestion ? [...questions, { ...questions[0], id: "third", question: "third" }] : questions,
    } : {}), nudge: false });
  const post = (path: string, actor: string, body: object) => app.request(path, { method: "POST",
    headers: { "Content-Type": "application/json", "X-OpenRig-Session": actor }, body: JSON.stringify(body) });
  const relay = (fields: object = {}) => post(`/api/queue/${ask.qitemId}/relayed-answer`, relaySeat,
    { attributedTo: person, channel: "voice call", text: "  Not this week.\n", ...fields });
  const correct = (fields: object, actorSession = person) => post("/api/mission-control/action", actorSession,
    { actorSession, verb: "answer", qitemId: ask.qitemId, ...fields });
  return { app, db, bus, repo, contract, ask, relay, correct, post, history: () => repo.answersForAsk(ask.qitemId) };
}

it("returns an ordinary relay from a different seat with the verbatim words and honest provenance", async () => {
  const f = await fixture();
  expect((await f.post(`/api/queue/${f.ask.qitemId}/update`, relaySeat, { state: "done", closureReason: "relayed-answer" })).status).toBe(400);
  const permission = await f.repo.create({ sourceSession: asker, destinationSession: person, summary: "Permission", body: "May I proceed?",
    evidenceRef: "/fixture/evidence", humanIntent: "decision", tags: ["runner-permission"], nudge: false });
  expect((await f.post(`/api/queue/${permission.qitemId}/relayed-answer`, relaySeat,
    { attributedTo: person, channel: "voice call", text: "Yes" })).status).toBe(409);
  expect(f.repo.getById(permission.qitemId)?.state).toBe("pending");
  expect((await f.relay()).status).toBe(200);
  expect(f.repo.getById(f.ask.qitemId)).toMatchObject({ state: "done", closureReason: "relayed-answer", delegatedDecision: null });
  expect(f.history()).toEqual([expect.objectContaining({ kind: "relayed-answer", by: person, text: "  Not this week.\n",
    recordedBy: relaySeat, channel: "voice call", at: "2026-02-03T04:05:06.000Z", questionId: null })]);
  const [answer] = f.history();
  expect(answer).not.toHaveProperty("answeredAt");
  expect(f.repo.getById(answer?.qitemId ?? "")).toMatchObject({ sourceSession: relaySeat, destinationSession: asker, replyTo: f.ask.qitemId });
});

it("refuses a relay to an ordinary ask at an agent's own address by naming it and its close, and keeps every excluded kind's own message", async () => {
  const f = await fixture();
  const conversation = "conversation-3f2a9c1b7e44@team";
  const relayTo = async (qitemId: string, actor = conversation) => {
    const response = await f.post(`/api/queue/${qitemId}/relayed-answer`, actor,
      { attributedTo: person, channel: "this conversation", text: "Yes, launch" });
    return { status: response.status, ...(await response.json() as { error: string; message: string }) };
  };
  // The conversation handed its goal over naming itself as the return route, as a front-door conversation does.
  await f.repo.create({ sourceSession: conversation, destinationSession: asker, summary: "Goal", body: "Add word counts",
    returnRoute: conversation, returnRouteBasis: "caller", nudge: false });
  const question = await f.repo.create({ sourceSession: asker, destinationSession: conversation, summary: "Launch?",
    body: "Should I launch the team?", nudge: false });
  const refused = await relayTo(question.qitemId);
  expect(refused).toMatchObject({ status: 409, error: "relayed_answer_refused" });
  expect(refused.message).toMatch(new RegExp(`^This ask is addressed to ${conversation}, not to a registered person, so it takes no `
    + `relayed answer\\. If you aren't the agent at that address, give the person's words to that agent\\. If you are, record their `
    + `answer by closing it: OPENRIG_SESSION_NAME='${conversation}' rig queue update '${question.qitemId}' --state done `
    + `--closure-reason no-follow-on --resolution-file <a file holding their words>$`));
  expect(refused.message).not.toContain("permission requests or host pairing");
  // An agent's ordinary seat isn't a conversation: the refusal says so without a close to copy.
  const seatAsk = await f.repo.create({ sourceSession: asker, destinationSession: "dev-build@team", summary: "Plan?",
    body: "Which plan?", nudge: false });
  expect((await relayTo(seatAsk.qitemId, relaySeat)).message)
    .toBe("This ask is addressed to dev-build@team, not to a registered person, so it takes no relayed answer.");
  expect(f.repo.getById(question.qitemId)?.state).toBe("pending");
  expect((await f.post(`/api/queue/${question.qitemId}/update`, conversation,
    { state: "done", closureReason: "no-follow-on", resolution: "Yes, launch" })).status).toBe(200);
  expect(f.repo.getById(question.qitemId)?.state).toBe("done");
  // A native permission ask at a conversation is decided with `rig seat decide-permission`, not closed. It, and each other
  // excluded kind there or at a registered person, keeps the existing refusal rather than the ordinary close.
  const excluded = [
    { destinationSession: conversation, tags: ["runner-permission"] },
    { destinationSession: person, tags: ["runner-permission"] },
    { destinationSession: person, humanIntent: "update" as const },
    { destinationSession: conversation, tags: [PROMPT_ALERT_TAG] },
    { destinationSession: conversation, sourceSession: PAIR_SOURCE_SESSION, evidenceRef: "pair-request:fixture" },
  ];
  for (const fields of excluded) {
    const ask = await f.repo.create({ sourceSession: asker, summary: "Excluded", body: "May I proceed?",
      evidenceRef: "/fixture/evidence", nudge: false, ...fields });
    const kept = await relayTo(ask.qitemId, relaySeat);
    expect(kept.status).toBe(409);
    expect(kept.message).toContain("permission requests or host pairing");
    expect(f.repo.getById(ask.qitemId)?.state).toBe("pending");
  }
});

it("keeps other questions open and commits one return across failures and repeated submissions", async () => {
  const f = await fixture(true);
  const picked = { questionId: "second", optionId: "no", answeredAt: "2026-02-03T02:00:00Z" };
  expect((await f.relay({ ...picked, questionId: "unknown" })).status).toBe(409);
  expect((await f.relay(picked)).status).toBe(200);
  expect((await f.relay(picked)).status).toBe(200);
  expect((await f.relay({ ...picked, text: "Different words." })).status).toBe(409);
  expect(f.repo.getById(f.ask.qitemId)).toMatchObject({ state: "pending" });
  expect(f.history()).toEqual([expect.objectContaining({ questionId: "second", optionId: "no", answeredAt: picked.answeredAt, qitemId: null })]);
  const first = { questionId: "first", optionId: "yes", text: "Yes." };
  f.db.exec(`CREATE TRIGGER reject_relay_return BEFORE INSERT ON queue_items WHEN NEW.qitem_id LIKE 'qitem-human-answer-%'
    BEGIN SELECT RAISE(ABORT, 'injected return failure'); END`);
  expect((await f.relay(first)).status).toBe(500);
  expect(f.history()).toHaveLength(1);
  f.db.exec("DROP TRIGGER reject_relay_return");
  expect((await f.relay(first)).status).toBe(200);
  expect((await f.relay(first)).status).toBe(200);
  expect(f.history()).toHaveLength(2);
  expect(new Set(f.history().map(answer => answer.qitemId)).size).toBe(1);
  expect(f.repo.getById(f.ask.qitemId)?.closureReason).toBe("relayed-answer");
});

it.each([false, true])("keeps partial and final fenced answers as history without return work (direct=%s)", async direct => {
  const f = await fixture(true);
  const { qitemId } = f.ask;
  f.db.exec("INSERT INTO self_host_identity VALUES (1, 'origin', 'minted', 'reconciled')");
  const { archive: archiveText } = buildQueueTransfer(f.db, { kind: "qitems", names: [qitemId] });
  const archive = parseQueueTransfer(archiveText);
  const authorization = parseAuthorization({ kind: AUTHORIZATION_KIND, operationId: "op", archiveDigest: archive.digest,
    origin: archive.origin, destination: { hostId: "target", authorizedAt: "3", seatMapping: [] },
    intervention: { kind: "online-handshake", actor: "operator", recordedAt: "3", limits: "local" } });
  new QueueTransferSource(f.repo).relinquish({ archiveText, authorization, intervention: "dispatch relinquished", actor: { actorSession: "operator" } });
  const scheduler = () => f.db.prepare(`SELECT state, claimed_at, blocked_on, closure_required_at, closure_reason
    FROM queue_items WHERE qitem_id = ?`).get(qitemId);
  const before = scheduler();
  const partial = await f.relay({ questionId: "first", optionId: "no" });
  expect(partial.status, await partial.text()).toBe(200);
  const history = [expect.objectContaining({ kind: "relayed-answer", questionId: "first", qitemId: null })];
  expect(f.history()).toEqual(history);
  expect(scheduler()).toEqual(before);

  const outbox = f.db.prepare("SELECT * FROM outbox_entries");
  const beforeOutbox = outbox.all();
  const final = { questionId: "second", optionId: "yes" };
  vi.setSystemTime(new Date("2026-02-03T04:05:07Z"));
  const completion = await (direct ? f.correct(final) : f.relay(final));
  const response = await completion.json();
  expect(completion.status, JSON.stringify(response)).toBe(200);
  if (!direct) expect(response).toMatchObject({ historyOnly: true, replyQitemId: null });
  expect(f.history()).toEqual([...history, expect.objectContaining({ questionId: "second", kind: direct ? "direct-answer" : "relayed-answer" })]);
  expect(f.repo.transitionLog.listForQitem(qitemId).at(-1)?.transitionNote).toContain(direct ? "Yes" : "Not this week.");
  expect(outbox.all()).toEqual(beforeOutbox);
  expect(scheduler()).toEqual(before);
  expect(f.db.prepare("SELECT qitem_id FROM queue_transfer_relinquished").pluck().all()).toEqual([qitemId]);
  expect(f.db.prepare("SELECT qitem_id FROM queue_items WHERE reply_to = ?").all(qitemId)).toEqual([]);
});

it("returns an exact-question direct correction without replacing the relay or reopening the ask", async () => {
  const f = await fixture(true);
  for (const question of questions) expect((await f.relay({ questionId: question.id, optionId: "no" })).status).toBe(200);
  const original = f.history();
  const change = { questionId: "second", optionId: "yes" };
  expect((await f.correct(change)).status).toBe(200);
  expect((await f.correct(change)).status).toBe(200);
  expect(f.history().slice(0, 2)).toEqual(original);
  expect(f.history().slice(2)).toEqual([expect.objectContaining({ kind: "direct-correction", by: person, questionId: "second", optionId: "yes" })]);
  expect(f.repo.getById(f.ask.qitemId)).toMatchObject({ state: "done", closureReason: "relayed-answer", humanAnswers: { second: "yes" } });
  const correction = f.history().at(-1);
  expect(f.repo.getById(correction?.qitemId ?? "")).toMatchObject({ sourceSession: person, destinationSession: asker, replyTo: f.ask.qitemId });
});

it("includes an attributed direct word-for-word answer in the mixed history", async () => {
  const f = await fixture(true);
  expect((await f.relay({ questionId: "first" })).status).toBe(200);
  vi.setSystemTime(new Date("2026-02-03T04:05:07Z"));
  expect((await f.correct({ questionId: "second", decision: "  My own words.\n" })).status).toBe(200);
  expect(f.history()).toEqual([
    expect.objectContaining({ kind: "relayed-answer", recordedBy: relaySeat }),
    expect.objectContaining({ kind: "direct-answer", questionId: "second", by: person, text: "  My own words.\n", at: "2026-02-03T04:05:07.000Z" }),
  ]);
});

it("returns an unplaced app reply verbatim without settling an ambiguous question", async () => {
  const f = await fixture(true, true);
  expect((await f.relay({ questionId: "first" })).status).toBe(200);
  const text = "  I need more time.\n";
  expect((await f.correct({ decision: text })).status).toBe(200);
  expect((await f.correct({ decision: text })).status).toBe(200);
  expect(f.repo.getById(f.ask.qitemId)).toMatchObject({ state: "pending", humanAnswers: null });
  const replies = f.history().filter(answer => "kind" in answer && answer.kind === "unplaced-reply");
  expect(replies).toEqual([expect.objectContaining({ text, by: person, questionId: null })]);
  expect(f.repo.getById(replies[0]?.qitemId ?? "")).toMatchObject({ replyTo: f.ask.qitemId, destinationSession: asker,
    body: expect.stringContaining(text) });
  const body = f.repo.getById(replies[0]?.qitemId ?? "")?.body;
  for (const question of ["first: first", "second: second", "third: third"]) expect(body).toContain(question);
});

it("closes an ask that has a relay with Send and close, keeping the relay and its attribution, and a retry sends nothing twice (#3556)", async () => {
  const f = await fixture(true, true);
  expect((await f.relay({ questionId: "first" })).status).toBe(200);
  vi.setSystemTime(new Date("2026-02-03T04:05:07Z"));
  const words = "Drop it; we're not shipping this quarter.";
  const res = await f.correct({ decision: words, closeAsk: true });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ answer: { outcome: "answered", unanswered: [] } });
  const ask = f.repo.getById(f.ask.qitemId);
  expect(ask).toMatchObject({ state: "done", closureReason: "relayed-answer" });
  const returns = () => f.repo.list({ limit: 50 }).filter(item => item.replyTo === f.ask.qitemId);
  expect(returns()).toHaveLength(1);
  const body = returns()[0]?.body ?? "";
  expect(body).toContain(`Whole reply from ${person}, closing the ask with 2 questions unanswered (second, third):\n${words}`);
  expect(body).toContain(`RELAYED answer attributed to ${person}; recorded by ${relaySeat}`);
  expect(f.history()).toEqual([
    expect.objectContaining({ kind: "relayed-answer", questionId: "first", by: person, recordedBy: relaySeat }),
    expect.objectContaining({ kind: "direct-answer", questionId: null, text: words, by: person }),
  ]);
  // The same close again: the ask stays closed, and nothing more goes back.
  const retry = await f.correct({ decision: words, closeAsk: true });
  expect(retry.status).toBe(200);
  expect(returns()).toHaveLength(1);
  expect(f.history()).toHaveLength(2);
  expect(f.repo.getById(f.ask.qitemId)).toMatchObject({ state: "done", closureReason: "relayed-answer" });
});

it("closes with Send and close even after the same words went back unplaced without closing (#3556)", async () => {
  const f = await fixture(true, true);
  expect((await f.relay({ questionId: "first" })).status).toBe(200);
  const words = "None of these; let's talk.";
  const unplaced = await f.correct({ decision: words });
  expect(unplaced.status).toBe(200);
  expect(await unplaced.json()).toMatchObject({ answer: { outcome: "recorded", unplaced: true } });
  expect(f.repo.getById(f.ask.qitemId)).toMatchObject({ state: "pending" });
  vi.setSystemTime(new Date("2026-02-03T04:05:07Z"));
  expect((await f.correct({ decision: words, closeAsk: true })).status).toBe(200);
  expect(f.repo.getById(f.ask.qitemId)).toMatchObject({ state: "done", closureReason: "relayed-answer" });
});

it("sends a Send and close that comes too late back unplaced once, however often it's retried (#3556)", async () => {
  const f = await fixture(true, true);
  expect((await f.relay({ questionId: "first" })).status).toBe(200);
  expect((await f.correct({ decision: "Drop it.", closeAsk: true })).status).toBe(200);
  expect(f.repo.getById(f.ask.qitemId)).toMatchObject({ state: "done" });
  vi.setSystemTime(new Date("2026-02-03T04:05:07Z"));
  const late = await f.correct({ decision: "Actually, ship the first part.", closeAsk: true });
  expect(await late.json()).toMatchObject({ answer: { outcome: "recorded", unplaced: true } });
  vi.setSystemTime(new Date("2026-02-03T04:05:08Z"));
  const retry = await f.correct({ decision: "Actually, ship the first part.", closeAsk: true });
  expect(await retry.json()).toMatchObject({ answer: { outcome: "recorded", unplaced: true } });
  const unplaced = f.history().filter(answer => "kind" in answer && answer.kind === "unplaced-reply");
  expect(unplaced).toEqual([expect.objectContaining({ text: "Actually, ship the first part." })]);
  expect(f.repo.list({ limit: 50 }).filter(item => item.replyTo === f.ask.qitemId)).toHaveLength(2);
  // The first close retried after that late one returns the close, not a new unplaced reply.
  vi.setSystemTime(new Date("2026-02-03T04:05:09Z"));
  const first = await f.correct({ decision: "Drop it.", closeAsk: true });
  expect(await first.json()).toMatchObject({ answer: { outcome: "answered" } });
  expect(f.repo.list({ limit: 50 }).filter(item => item.replyTo === f.ask.qitemId)).toHaveLength(2);
});

it("shows an unplaced direct reply receipt as ambiguous on a claimed ask", async () => {
  const f = await fixture(true);
  const { qitemId } = f.ask;
  expect((await f.relay({ questionId: "first" })).status).toBe(200);
  f.repo.claim({ qitemId, destinationSession: person });
  const note = "Check the revised schedule.";
  expect((await f.post(`/api/queue/${qitemId}/update`, asker, { transitionNote: note })).status).toBe(200);

  const reply = "I need more time.";
  expect((await f.correct({ decision: reply }, secondPerson)).status).toBe(200);
  expect(f.history()).toContainEqual(expect.objectContaining({ kind: "unplaced-reply", by: secondPerson, text: reply }));
  const shown = await f.app.request(`/api/queue/${qitemId}`);
  expect(shown.status).toBe(200);
  expect(await shown.json()).toMatchObject({
    state: "in-progress",
    notesSinceClaim: {
      count: 1, latest: { actorSession: asker, excerpt: note },
      ambiguous: { kind: "note-or-receipt", count: 1,
        latest: { actorSession: secondPerson, excerpt: "Direct reply returned without placing it" } },
    },
  });
});

it("keeps the actual person's earlier click in the history when the first relay is written", async () => {
  const f = await fixture(true);
  const by = "another-reader@external";
  f.repo.recordHumanAnswer({ qitemId: f.ask.qitemId, actorSession: by, primaryUser: true, questionId: "first", optionId: "yes" });
  vi.setSystemTime(new Date("2026-02-03T04:05:07Z"));
  expect((await f.relay({ questionId: "second" })).status).toBe(200);
  expect(f.history()).toEqual([
    expect.objectContaining({ kind: "direct-answer", questionId: "first", optionId: "yes", text: "Yes", by, at: "2026-02-03T04:05:06.000Z" }),
    expect.objectContaining({ kind: "relayed-answer", questionId: "second", recordedBy: relaySeat }),
  ]);
});

it("keeps the person's earlier typed answer, with its last words, in the history when the first relay is written (#3556)", async () => {
  const f = await fixture(true);
  const by = "another-reader@external";
  f.repo.recordHumanAnswer({ qitemId: f.ask.qitemId, actorSession: by, primaryUser: true, questionId: "first", optionId: "", text: "Maybe" });
  vi.setSystemTime(new Date("2026-02-03T04:05:07Z"));
  f.repo.recordHumanAnswer({ qitemId: f.ask.qitemId, actorSession: by, primaryUser: true, questionId: "first", optionId: "", text: "Yes, after review" });
  vi.setSystemTime(new Date("2026-02-03T04:05:08Z"));
  expect((await f.relay({ questionId: "second" })).status).toBe(200);
  expect(f.history()).toEqual([
    expect.objectContaining({ kind: "direct-answer", questionId: "first", text: "Yes, after review", by, at: "2026-02-03T04:05:07.000Z" }),
    expect.objectContaining({ kind: "relayed-answer", questionId: "second", recordedBy: relaySeat }),
  ]);
});

it("replays the final direct answer without accepting a different closed submission", async () => {
  const f = await fixture(true);
  expect((await f.relay({ questionId: "first" })).status).toBe(200);
  const input = { qitemId: f.ask.qitemId, actorSession: person, direct: { questionId: "second", optionId: "yes" } };
  const first = f.repo.writeRelayedAnswer(input);
  expect(f.repo.writeRelayedAnswer(input)).toEqual(first);
  expect(() => f.repo.writeRelayedAnswer({ ...input, direct: { ...input.direct, optionId: "no" } })).toThrow();
  expect(f.history()).toHaveLength(2);
});

it("no longer returns the journal or answer history after scrubbing the ask", async () => {
  const f = await fixture();
  expect((await f.relay()).status).toBe(200);
  expect((await f.correct({ decision: "  My correction.\n" })).status).toBe(200);
  expect(f.history()).toHaveLength(2);
  const report = await eraseQueue(f.db, { scope: { kind: "ids", entries: [{ qitemId: f.ask.qitemId, action: "scrub" }] },
    apply: true, nowIso: "2026-02-04T04:05:06.000Z" });
  expect(report.qitems).toMatchObject([{ qitemId: f.ask.qitemId, action: "scrub" }]);
  expect(f.repo.getById(f.ask.qitemId)).not.toHaveProperty("relayedAnswers");
  expect(f.history()).toEqual([]);
});

it.each(["checkpoint", "audit"])("rolls back a relayed app answer when %s fails", async phase => {
  const f = await fixture(true, true);
  expect((await f.relay({ questionId: "first" })).status).toBe(200);
  const before = f.repo.getById(f.ask.qitemId);
  const seq = f.bus.maxSeq();
  f.db.exec("CREATE TABLE fixture_receipt (id TEXT)");
  if (phase === "audit") f.db.exec(`CREATE TRIGGER reject_audit BEFORE INSERT ON mission_control_actions
    BEGIN SELECT RAISE(ABORT, 'audit failed'); END`);
  const result = () => f.contract.act({ verb: "answer", qitemId: f.ask.qitemId, actorSession: person, questionId: "second", optionId: "yes",
    appSubmission: { verify: () => {}, checkpoint: () => {
      f.db.prepare("INSERT INTO fixture_receipt VALUES (?)").run(f.ask.qitemId);
      if (phase === "checkpoint") throw new Error("checkpoint failed");
    }, finalize: () => ({ fixture: true }) } });
  await expect(result()).rejects.toThrow(`${phase} failed`);
  expect(f.repo.getById(f.ask.qitemId)).toEqual(before);
  expect(f.bus.maxSeq()).toBe(seq);
  expect(f.db.prepare("SELECT * FROM fixture_receipt").all()).toEqual([]);
  if (phase === "audit") f.db.exec("DROP TRIGGER reject_audit");
  else return;
  await expect(result()).resolves.toMatchObject({ answer: { outcome: "recorded", unanswered: ["third"] } });
});

it("refuses a relay attributed to the shared channel the ask names, but not a person on it", async () => {
  const channel = "front-desk@external";
  const f = await fixture(false, false, channel);
  const ask = await f.repo.create({ sourceSession: asker, destinationSession: channel, summary: "Channel ask", body: "Who is on tonight?",
    evidenceRef: "/fixture/evidence", humanIntent: "decision", nudge: false });
  const answer = (attributedTo: string) => f.post(`/api/queue/${ask.qitemId}/relayed-answer`, relaySeat,
    { attributedTo, channel: "slack", text: "Tonight." });
  expect(ask.destinationSession).toBe(channel);
  expect((await answer(channel)).status).toBe(409);
  expect(f.repo.getById(ask.qitemId)).toMatchObject({ state: "pending" });
  expect(f.repo.getById(ask.qitemId)?.relayedAnswers).toBeUndefined();
  // Who answered, not where: a person's answer through the same channel stays valid, attributed to them.
  expect((await answer(person)).status).toBe(200);
  expect(f.repo.getById(ask.qitemId)).toMatchObject({ state: "done", closureReason: "relayed-answer" });
  expect(f.repo.answersForAsk(ask.qitemId)).toEqual([
    expect.objectContaining({ kind: "relayed-answer", by: person, channel: "slack" })]);
});

it.each([
  ["the human-gate tier", { tier: "human-gate" }],
  ["a gate:human tag", { tags: ["gate:human"] }],
])(
"takes a relayed answer on an ordinary ask waiting on a person gate (%s)", async (_gate, fields) => {
  const f = await fixture();
  const gated = await f.repo.create({ sourceSession: asker, destinationSession: person, summary: "Approval", body: "Approve the plan?",
    evidenceRef: "/fixture/evidence", humanIntent: "decision", nudge: false, ...fields });
  expect((await f.post(`/api/queue/${gated.qitemId}/relayed-answer`, relaySeat,
    { attributedTo: person, channel: "voice call", text: "Approved in chat." })).status).toBe(200);
  expect(f.repo.getById(gated.qitemId)).toMatchObject({ state: "done", closureReason: "relayed-answer" });
  expect(f.repo.getById(gated.qitemId)?.humanAnswers).toBeNull();
});


it("reuses the existing return when a reopened ask completes again", async () => {
  const f = await fixture(true);
  for (const question of questions) expect((await f.relay({ questionId: question.id, optionId: "no" }))).toMatchObject({ status: 200 });
  expect(f.repo.getById(f.ask.qitemId)).toMatchObject({ state: "done", closureReason: "relayed-answer" });
  const returnId = f.history()[0]?.qitemId;
  expect(returnId).toBeTruthy();
  expect((await f.post(`/api/queue/${f.ask.qitemId}/update`, relaySeat,
    { state: "pending", reopen: true, transitionNote: "follow-up question" })).status).toBe(200);
  expect(f.repo.getById(f.ask.qitemId)).toMatchObject({ state: "pending" });
  expect((await f.correct({ questionId: "second", optionId: "yes" })).status).toBe(200);
  expect(f.repo.getById(f.ask.qitemId)).toMatchObject({ state: "done", closureReason: "relayed-answer" });
  // The original return row survives; the second completion inserted no duplicate return.
  expect(f.repo.getById(returnId ?? "")).not.toBeNull();
  expect(f.history()).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "direct-correction" })]));
});

it("returns a changed direct answer to the asker after a reopen, without duplicating the return", async () => {
  const f = await fixture(true);
  expect((await f.relay({ questionId: "first", optionId: "no" })).status).toBe(200);
  expect((await f.correct({ questionId: "second", optionId: "yes", decision: "A." })).status).toBe(200);
  expect(f.repo.getById(f.ask.qitemId)).toMatchObject({ state: "done", closureReason: "relayed-answer" });
  const returnId = f.history().find(answer => answer.kind === "relayed-answer")?.qitemId;
  expect(returnId).toBeTruthy();
  expect((await f.post(`/api/queue/${f.ask.qitemId}/update`, relaySeat,
    { state: "pending", reopen: true, transitionNote: "revisit the second question" })).status).toBe(200);
  expect((await f.correct({ questionId: "second", decision: "B." })).status).toBe(200);
  expect(f.repo.getById(f.ask.qitemId)).toMatchObject({ state: "done", closureReason: "relayed-answer" });
  // The stored return keeps its first words; the changed words reach the asker as a linked row.
  expect(f.repo.getById(returnId ?? "")?.body).not.toContain("B.");
  const updates = f.db.prepare("SELECT qitem_id FROM queue_items WHERE destination_session = ? AND body LIKE ?")
    .all(asker, "%changed after reopen%");
  expect(updates.length).toBe(1);
  const bReplyId = updates[0]?.qitem_id;
  // An exact retry returns at the replay check and adds no duplicate.
  expect((await f.correct({ questionId: "second", decision: "B." })).status).toBe(200);
  expect(f.db.prepare("SELECT qitem_id FROM queue_items WHERE destination_session = ? AND body LIKE ?")
    .all(asker, "%changed after reopen%")).toEqual(updates);
  // A second reopen changes the answer again: C must get its OWN linked reply,
  // not a re-derivation of B's id (direct-only corrections keep corrections at 0).
  expect((await f.post(`/api/queue/${f.ask.qitemId}/update`, relaySeat,
    { state: "pending", reopen: true, transitionNote: "revise again" })).status).toBe(200);
  expect((await f.correct({ questionId: "second", decision: "C." })).status).toBe(200);
  expect(f.repo.getById(f.ask.qitemId)).toMatchObject({ state: "done", closureReason: "relayed-answer" });
  const rows = f.db.prepare("SELECT qitem_id, body FROM queue_items WHERE destination_session = ? AND body LIKE ?")
    .all(asker, "%changed after reopen%");
  expect(rows.length).toBe(2);
  expect(new Set(rows.map(r => r.qitem_id)).size).toBe(2);
  expect(rows.find(r => r.qitem_id === bReplyId)?.body).toContain("B.");
  expect(rows.find(r => r.qitem_id !== bReplyId)?.body).toContain("C.");
  expect(f.repo.getById(returnId ?? "")?.body).not.toContain("B.");
  expect(f.repo.getById(returnId ?? "")?.body).not.toContain("C.");
  // Exact retry of C is still absorbed.
  expect((await f.correct({ questionId: "second", decision: "C." })).status).toBe(200);
  const after2 = f.db.prepare("SELECT qitem_id FROM queue_items WHERE destination_session = ? AND body LIKE ?")
    .all(asker, "%changed after reopen%");
  expect(after2.map(r => r.qitem_id)).toEqual(rows.map(r => r.qitem_id));
});

// A relay may say what it saw (expect: the ask's summary and questions as the caller read them). Core compares them inside the write: an ask
// reworded since is refused with 409 subject_changed and nothing is written, so an answer never lands on a question its person didn't see.
// A caller that sends no expect writes as before.
it("a relay that says what it saw is refused when the ask was reworded since; one that doesn't is unchanged", async () => {
  const f = await fixture();
  const seen = { summary: "Synthetic ask", humanQuestions: [] };
  f.db.prepare("UPDATE queue_items SET summary = ? WHERE qitem_id = ?").run("Synthetic ask, reworded", f.ask.qitemId);
  const refused = await f.relay({ expect: seen });
  expect(refused.status).toBe(409);
  expect((await refused.json()).error).toBe("subject_changed");
  expect(f.history()).toEqual([]);
  // Without expect, as every caller before this: written.
  expect((await f.relay()).status).toBe(200);
});

it("a relay whose expect matches the ask is written; a changed choice is a changed question too", async () => {
  const f = await fixture(true);
  const seen = { summary: "Synthetic ask", humanQuestions: questions.map(q => ({ question: q.question, options: q.options.map(o => ({ label: o.label })) })) };
  const ok = await f.relay({ questionId: "first", optionId: "yes", text: "Yes", expect: seen });
  expect(ok.status).toBe(200);
  const g = await fixture(true);
  const relabelled = questions.map(q => q.id === "second" ? { ...q, options: [{ id: "yes", label: "Yes, ship it" }, q.options[1]] } : q);
  g.db.prepare("UPDATE queue_items SET human_questions = ? WHERE qitem_id = ?").run(JSON.stringify(relabelled), g.ask.qitemId);
  const refused = await g.relay({ questionId: "first", optionId: "yes", text: "Yes", expect: seen });
  expect(refused.status).toBe(409);
  expect((await refused.json()).error).toBe("subject_changed");
});

it("a malformed expect is the caller's: 400, nothing written", async () => {
  const f = await fixture();
  for (const expectField of [{ summary: 3 }, { summary: "x", humanQuestions: "no" }, "seen"]) {
    expect((await f.relay({ expect: expectField })).status).toBe(400);
  }
  expect(f.history()).toEqual([]);
});

it("the word \"network\" is a relayer's channel like any other; only Core's network record says an answer came from the network", async () => {
  const f = await fixture();
  // A relayer's own label: recorded as any relay on the route, with no network record and no network line.
  expect((await f.relay({ channel: "network" })).status).toBe(200);
  const [plain] = f.history();
  expect(plain).toMatchObject({ kind: "relayed-answer", by: person, channel: "network" });
  expect(plain).not.toHaveProperty("network");
  // The relay writer renders the answer line into the ask's resolution, so that's where a network line would be (CodeRabbit on #5601).
  expect(f.repo.getById(f.ask.qitemId)?.state).toBe("done");
  expect(f.repo.getById(f.ask.qitemId)?.resolution ?? "").not.toContain("answered on the network");
});

it("Core's network record goes only with the channel \"network\", and only with it may the recording seat stand in for the answerer", async () => {
  const f = await fixture();
  expect(() => f.repo.writeRelayedAnswer({ qitemId: f.ask.qitemId, actorSession: relaySeat,
    relay: { attributedTo: person, channel: "voice call", text: "Yes", network: { hubQitemId: "qitem-hub-1", answeredByName: "Reader" } } })).toThrow(/network record of an answer goes only with the channel/);
  // The seat itself stands in only with the network record: a plain relay can't credit the seat that records it.
  expect(() => f.repo.writeRelayedAnswer({ qitemId: f.ask.qitemId, actorSession: relaySeat,
    relay: { attributedTo: relaySeat, channel: "network", text: "Yes" } })).toThrow(/attribute the answer to a person's address/);
  expect(f.repo.getById(f.ask.qitemId)?.state).toBe("pending");
  // Core's own: credited to the recording seat (the answerer isn't a person here), with the network's name beside it.
  f.repo.writeRelayedAnswer({ qitemId: f.ask.qitemId, actorSession: relaySeat,
    relay: { attributedTo: relaySeat, channel: "network", text: "Not this week.", network: { hubQitemId: "qitem-hub-1", answeredByName: "Robin" } } });
  expect(f.history()).toEqual([expect.objectContaining({ kind: "relayed-answer", by: relaySeat, recordedBy: relaySeat, channel: "network",
    network: { hubQitemId: "qitem-hub-1", answeredByName: "Robin" } })]);
  expect(f.repo.getById(f.ask.qitemId)?.state).toBe("done");
  expect(f.repo.getById(f.ask.qitemId)?.resolution ?? "").toContain("answered on the network by Robin (hub item qitem-hub-1)");
});
