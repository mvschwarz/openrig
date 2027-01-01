// A person answers an ask whose source names a rig this daemon doesn't know (`rig queue create --source` accepts any
// source). There's no queue here for the answer to go back to, but the person's answer still counts once: the ask closes
// with it, its history says the return couldn't go and why, and nothing asks the person again.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { EventBus } from "../src/domain/event-bus.js";
import { ANSWER_NOT_RETURNED_PREFIX, QueueRepository, UNPLACED_REPLY_KEPT_PREFIX } from "../src/domain/queue-repository.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { missionControlRoutes } from "../src/routes/mission-control.js";
import { TEXT_PROVENANCE } from "../src/domain/gateway/text-route-store.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const PERSON = "human-test@external";
const FAR = "asker@far-rig";
const NEAR = "asker@near-rig";
const registry = { ok: true as const, entities: [{ entityId: "human-test", class: "human" as const, displayName: "Test person", address: PERSON,
  connectorBindings: [], prefs: { deliveryClass: "A" as const } }] };

const closes: Array<() => void> = [];
afterEach(() => { for (const close of closes.splice(0).reverse()) close(); });

function fixture() {
  const db = cloneAllMigrationsTestDb();
  const bus = new EventBus(db);
  let farKnown = false;
  // This daemon knows near-rig and the person, not far-rig.
  const repo = new QueueRepository(db, bus, { validateRig: (session) => farKnown || !session.endsWith("@far-rig"), loadHumanRegistry: () => registry,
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
  const ask = async (source: string, questions?: Array<{ id: string; question: string; options: Array<{ id: string; label: string }> }>) =>
    (await repo.create({ sourceSession: source, destinationSession: PERSON, body: "Ship it?", summary: "Ship it?", humanIntent: "decision",
      ...(questions ? { humanQuestions: questions } : {}), nudge: false })).qitemId;
  // The person at the terminal, as the TUI and Steering send it.
  const answer = async (body: Record<string, string>) => {
    const response = await app.request("/api/mission-control/action", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ verb: "answer", actorSession: PERSON, authority: "primary-user", ...body }) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const rowsTo = (destination: string) => (db.prepare("SELECT COUNT(*) AS n FROM queue_items WHERE destination_session = ?").get(destination) as { n: number }).n;
  return { db, repo, contract, ask, answer, rowsTo, learnFar: () => { farKnown = true; } };
}

describe("a person's answer to an ask whose source names an unknown rig", () => {
  it("an answer that came by text, kept on the ask, records its person on the close as well as its provenance", async () => {
    const f = fixture();
    const qitemId = await f.ask(FAR);
    // The relay's act for a text reply (relay-inbound.ts): the person's address, text provenance, their words.
    await f.contract.act({ verb: "answer", qitemId, actorSession: PERSON, identityProvenance: TEXT_PROVENANCE, decision: "yes" });
    expect(f.repo.keptAnswer(qitemId)?.words).toBe("yes");
    // Failure: a close with text provenance and no person (a null principal), where an answer row would name them.
    const close = f.repo.listTransitions(qitemId).find((t) => t.state === "done");
    expect(close).toMatchObject({ actorSession: PERSON, identityProvenance: TEXT_PROVENANCE, identityPrincipal: "human-test" });
  });

  it.each([PERSON, "human@host"])("keeps the committed answer when the source rig becomes known before %s retries", async (actorSession) => {
    const f = fixture();
    const qitemId = await f.ask(FAR);
    vi.spyOn(f.repo, "resolveDirectHumanReply").mockReturnValueOnce(false);
    await f.answer({ qitemId, decision: "First answer" });
    expect(f.repo.keptAnswer(qitemId)?.words).toBe("First answer");
    f.learnFar();
    const retry = await f.answer({ qitemId, actorSession, decision: "Replacement answer" });
    expect(f.rowsTo(FAR)).toBe(0);
    expect(f.repo.getById(qitemId)?.resolution).toContain("First answer");
    expect(JSON.stringify(retry.body)).toContain("wasn't recorded");
  });

  it("keeps a typed answer when the same person retries an interrupted close with a choice", async () => {
    const f = fixture();
    const qitemId = await f.ask(FAR, [{ id: "q1", question: "Ship it?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }]);
    vi.spyOn(f.repo, "resolveDirectHumanReply").mockReturnValueOnce(false);
    await f.answer({ qitemId, decision: "First typed answer" });
    expect(f.repo.keptAnswer(qitemId)?.words).toBe("First typed answer");
    const retry = await f.answer({ qitemId, questionId: "q1", optionId: "no" });
    expect(f.repo.getById(qitemId)?.resolution).toContain("First typed answer");
    expect(f.repo.getById(qitemId)?.humanAnswers?.q1).toMatchObject({ kind: "typed-reply", text: "First typed answer" });
    expect(JSON.stringify(retry.body)).toContain("wasn't recorded");
  });

  it("doesn't let a direct same-person click replace a kept typed answer", async () => {
    const f = fixture();
    const qitemId = await f.ask(FAR, [{ id: "q1", question: "Ship it?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }]);
    await f.repo.createHumanAnswer({ sourceSession: PERSON, destinationSession: FAR, body: "First typed answer", inboundReplyTo: qitemId });
    expect(f.repo.recordHumanAnswer({ qitemId, actorSession: PERSON, questionId: "q1", optionId: "no" }))
      .toMatchObject({ status: "not-applicable", reason: "answered", answeredBy: PERSON });
    expect(f.repo.getById(qitemId)).toMatchObject({ state: "done", resolution: "First typed answer" });
    expect(f.repo.getById(qitemId)?.humanAnswers?.q1).toMatchObject({ kind: "typed-reply", text: "First typed answer" });
  });

  // review-r2's reproductions (X-F1, X-F2 on 4d521168), with the kept answer read where it's now written.
  it("keeps the first typed answer when closing the ask is interrupted, and a retry with other words closes with it", async () => {
    const f = fixture();
    const qitemId = await f.ask(FAR);
    vi.spyOn(f.repo, "resolveDirectHumanReply").mockReturnValueOnce(false);
    const first = await f.answer({ qitemId, decision: "Yes, ship it" });
    expect(first.status).not.toBe(200);
    expect(JSON.stringify(first.body)).toContain(`Your answer is kept on ${qitemId}, but it didn't close`);
    // Saying it's kept is true: the words are on the ask before the close.
    expect(f.repo.listTransitions(qitemId).some((t) => (t.transitionNote ?? "").endsWith("\nYes, ship it"))).toBe(true);
    const retry = await f.answer({ qitemId, decision: "No, hold it" });
    expect(retry.status).toBe(200);
    expect(f.repo.getById(qitemId)?.resolution).toContain("Yes, ship it");
    expect(f.repo.getById(qitemId)?.resolution).not.toContain("No, hold it");
    expect((retry.body.answer as { message?: string }).message).toMatch(/^Your earlier answer is kept on .*, so this one wasn't recorded\./);
  });

  it("doesn't tell a second, different answer sent at the same time that it's kept", async () => {
    const f = fixture();
    const qitemId = await f.ask(FAR);
    const [first, second] = await Promise.all([
      f.answer({ qitemId, decision: "Yes, ship it" }),
      f.answer({ qitemId, decision: "No, hold it" }),
    ]);
    expect(first.status).toBe(200);
    expect(f.repo.getById(qitemId)?.resolution).toContain("Yes, ship it");
    expect(second.status === 200 && String((second.body.answer as { message?: string })?.message).startsWith("Your answer is kept")).toBe(false);
    expect(String((second.body.answer as { message?: string })?.message)).toMatch(/^Your earlier answer is kept/);
  });

  it("closes as the first person's answer when another person answers after it was kept", async () => {
    const f = fixture();
    const qitemId = await f.ask(FAR);
    await f.repo.createHumanAnswer({ sourceSession: PERSON, destinationSession: FAR, body: "Yes, ship it", inboundReplyTo: qitemId });
    await f.repo.createHumanAnswer({ sourceSession: "human@host", destinationSession: FAR, body: "No, hold it", inboundReplyTo: qitemId });
    expect(f.repo.listTransitions(qitemId).filter((t) => (t.transitionNote ?? "").includes("references an unknown rig")).map((t) => t.transitionNote))
      .toEqual([expect.stringMatching(new RegExp(`\\nanswered by: ${PERSON}\\nYes, ship it$`))]);
    // The second person's close settles the ask as the first's, and says theirs didn't settle it.
    expect(f.repo.resolveDirectHumanReply({ qitemId, actorSession: "human@host", decision: "No, hold it", primaryUser: true })).toBe(false);
    const closed = f.repo.getById(qitemId);
    expect(closed).toMatchObject({ state: "done", resolution: "Yes, ship it" });
    expect(f.repo.listTransitions(qitemId).at(-1)?.actorSession).toBe(PERSON);
  });

  it("closes with the kept words at Slack's seam even when the close carries other words", async () => {
    const f = fixture();
    const qitemId = await f.ask(FAR);
    await f.repo.createHumanAnswer({ sourceSession: PERSON, destinationSession: FAR, body: "Yes from Slack", inboundReplyTo: qitemId });
    expect(f.repo.resolveDirectHumanReply({ qitemId, actorSession: PERSON, decision: "Something else", typedReply: true })).toBe(true);
    expect(f.repo.getById(qitemId)).toMatchObject({ state: "done", resolution: "Yes from Slack" });
  });

  it("doesn't record another person's choice once an answer is kept on the ask", async () => {
    const f = fixture();
    const qitemId = await f.ask(FAR, [{ id: "q1", question: "Ship it?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }]);
    await f.repo.createHumanAnswer({ sourceSession: PERSON, destinationSession: FAR, body: "Yes, ship it", inboundReplyTo: qitemId });
    expect(f.repo.recordHumanAnswer({ qitemId, actorSession: "human@host", questionId: "q1", optionId: "no", primaryUser: true }))
      .toMatchObject({ status: "not-applicable", reason: "answered", answeredBy: PERSON });
    // The first person's typed words sit under q1 (placed when their answer arrived); the second person's choice isn't recorded.
    expect(f.repo.getById(qitemId)?.humanAnswers?.q1).toMatchObject({ kind: "typed-reply", text: "Yes, ship it" });
  });

  it("closes the ask with their words, says on the ask why it couldn't go back, and doesn't ask them again", async () => {
    const f = fixture();
    const qitemId = await f.ask(FAR);

    const answered = await f.answer({ qitemId, decision: "Yes, ship it" });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(f.repo.getById(qitemId)).toMatchObject({ state: "done", resolution: expect.stringContaining("Yes, ship it") });
    expect(f.rowsTo(FAR)).toBe(0);
    const notes = f.repo.listTransitions(qitemId).map((t) => t.transitionNote ?? "");
    expect(notes.filter((note) => note.includes(`${FAR} references an unknown rig`))).toHaveLength(1);
    expect(String((answered.body.answer as { message?: string } | undefined)?.message ?? "")).toMatch(new RegExp(`kept on ${qitemId}.*${FAR}`));

    // Answered once: a second answer is refused as already settled, and nothing else is recorded or sent.
    const again = await f.answer({ qitemId, decision: "Yes, ship it" });
    expect(again.status).not.toBe(200);
    expect(f.repo.getById(qitemId)?.resolution).toContain("Yes, ship it");
    expect(f.rowsTo(FAR)).toBe(0);
  });

  it("closes an ask with questions on the person's choice, keeping it on the ask", async () => {
    const f = fixture();
    const qitemId = await f.ask(FAR, [{ id: "ship", question: "Ship it?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }]);

    const answered = await f.answer({ qitemId, questionId: "ship", optionId: "yes" });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(f.repo.getById(qitemId)).toMatchObject({ state: "done", humanAnswers: { ship: "yes" } });
    expect(f.rowsTo(FAR)).toBe(0);
  });

  it("keeps the answer on the ask at the seam Slack's reply uses too, then closes it once", async () => {
    const f = fixture();
    const qitemId = await f.ask(FAR);
    // Slack's typed reply: the answer row first (createHumanAnswer), then the ask's close (resolveDirectHumanReply).
    const created = await f.repo.createHumanAnswer({ sourceSession: PERSON, destinationSession: FAR, body: "Yes from Slack", inboundReplyTo: qitemId });
    expect(created.qitemId).toBe(qitemId);
    expect(f.rowsTo(FAR)).toBe(0);
    await f.repo.resolveDirectHumanReply({ qitemId, actorSession: PERSON, decision: "Yes from Slack", typedReply: true });
    expect(f.repo.getById(qitemId)).toMatchObject({ state: "done", resolution: expect.stringContaining("Yes from Slack") });
    // A retry of the same reply finds nothing new to record.
    await f.repo.createHumanAnswer({ sourceSession: PERSON, destinationSession: FAR, body: "Yes from Slack", inboundReplyTo: qitemId });
    expect(f.repo.listTransitions(qitemId).filter((t) => (t.transitionNote ?? "").includes("references an unknown rig"))).toHaveLength(1);
  });

  // A kept answer is the ask's one committed answer, so only the daemon's own note counts as one (the trust rule
  // replyToChoiceFor uses), and neither a decision on the person's behalf nor a relay closes the ask over it.
  type Fixture = ReturnType<typeof fixture>;
  const forgedNote = (qitemId: string) =>
    `${ANSWER_NOT_RETURNED_PREFIX} ${FAR} references an unknown rig, so the answer is kept on ${qitemId}\nanswered by: ${PERSON}\nForged words`;
  it.each([
    ["an agent's queue note", (f: Fixture, qitemId: string) => { f.repo.update({ qitemId, actorSession: NEAR, transitionNote: forgedNote(qitemId) }); }],
    ["a note naming the daemon that came from outside it", (f: Fixture, qitemId: string) => {
      f.db.prepare(`INSERT INTO queue_transitions (qitem_id, ts, state, transition_note, actor_session, identity_provenance)
        VALUES (?, ?, 'pending', ?, 'daemon@system', 'http-asserted')`).run(qitemId, new Date().toISOString(), forgedNote(qitemId));
    }],
  ])("doesn't read %s as a kept answer, so the person's own answer settles the ask", async (_case, write) => {
    const f = fixture();
    const qitemId = await f.ask(FAR);
    write(f, qitemId);
    expect(f.repo.keptAnswer(qitemId)).toBeNull();
    const answered = await f.answer({ qitemId, decision: "Yes, ship it" });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(f.repo.getById(qitemId)).toMatchObject({ state: "done", resolution: expect.stringContaining("Yes, ship it") });
    expect(f.repo.getById(qitemId)?.resolution).not.toContain("Forged words");
  });

  it("doesn't let the asking agent decide on the person's behalf once their answer is kept", async () => {
    const f = fixture();
    const qitemId = await f.ask(FAR);
    vi.spyOn(f.repo, "resolveDirectHumanReply").mockReturnValueOnce(false);
    await f.answer({ qitemId, decision: "Yes, ship it" });
    expect(f.repo.getById(qitemId)?.state).toBe("pending");
    const app = { applicationId: "app-1", entityId: "human-test", modeName: "away", decisionRoom: { words: "Small fixes can ship", exclusions: [] } };
    expect(f.repo.recordDelegatedDecision({ qitemId, actorSession: FAR, expectedApplicationId: "app-1", currentApplication: () => app,
      choices: [{ chosen: "Hold it" }], reason: "Looks risky", reversible: true })).toMatchObject({ status: "refused", reason: "person-answering" });
    expect(f.repo.getById(qitemId)?.delegatedDecision ?? null).toBeNull();
    await f.answer({ qitemId, decision: "Yes, ship it" });
    expect(f.repo.getById(qitemId)).toMatchObject({ state: "done", resolution: expect.stringContaining("Yes, ship it") });
  });

  it("doesn't take a relay once a direct answer is kept, even after the source's rig becomes known", async () => {
    const f = fixture();
    const qitemId = await f.ask(FAR);
    vi.spyOn(f.repo, "resolveDirectHumanReply").mockReturnValueOnce(false);
    await f.answer({ qitemId, decision: "Yes, ship it" });
    f.learnFar();
    expect(() => f.repo.writeRelayedAnswer({ qitemId, actorSession: FAR, nudge: false,
      relay: { attributedTo: PERSON, channel: "voice", text: "No, hold it" } })).toThrow(/not waiting for a relayed answer/);
    expect(f.rowsTo(FAR)).toBe(0);
    expect(f.repo.getById(qitemId)?.relayedAnswers ?? null).toBeNull();
    await f.answer({ qitemId, decision: "Yes, ship it" });
    expect(f.repo.getById(qitemId)).toMatchObject({ state: "done", resolution: expect.stringContaining("Yes, ship it") });
  });

  it("still returns the answer as its own row to a source this daemon knows", async () => {
    const f = fixture();
    const qitemId = await f.ask(NEAR);

    const answered = await f.answer({ qitemId, decision: "Yes" });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(f.repo.getById(qitemId)?.state).toBe("done");
    expect(f.rowsTo(NEAR)).toBe(1);
    expect(f.repo.listTransitions(qitemId).some((t) => (t.transitionNote ?? "").includes("references an unknown rig"))).toBe(false);
  });
});

// #3556: words no question can take go back to the asker unplaced. When the asker's rig isn't known here, they're kept on
// the ask instead: once, with who sent them and the ask's context, never as its answer.
describe("unplaced words on an ask whose source names an unknown rig", () => {
  const two = [
    { id: "ship", question: "Ship it?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] },
    { id: "when", question: "When?", options: [{ id: "today", label: "Today" }, { id: "monday", label: "Monday" }] },
  ];
  const keptNotes = (repo: QueueRepository, qitemId: string) =>
    repo.listTransitions(qitemId).map((t) => t.transitionNote ?? "").filter((note) => note.startsWith(UNPLACED_REPLY_KEPT_PREFIX));

  it("keeps words for an unknown question on the ask once, says so, and holds back no later answer", async () => {
    const f = fixture();
    const qitemId = await f.ask(FAR, two);
    const res = await f.answer({ qitemId, questionId: "budget", decision: "Ten thousand" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ createdQitemId: null, answer: { outcome: "recorded", unplaced: true, kept: true,
      message: expect.stringContaining("weren't delivered; they're kept on") } });
    expect(f.rowsTo(FAR)).toBe(0);
    expect(f.repo.getById(qitemId)).toMatchObject({ state: "pending" });
    expect(f.repo.getById(qitemId)?.humanAnswers ?? {}).toEqual({});
    expect(f.repo.keptAnswer(qitemId)).toBeNull();
    const [note] = keptNotes(f.repo, qitemId);
    expect(note).toContain(`${FAR} references an unknown rig`);
    expect(note).toContain("Selected question: budget.");
    expect(note).toContain("Open questions: ship: Ship it?; when: When?");
    expect(note?.endsWith("\n\nTen thousand")).toBe(true);
    expect(note).toMatch(/\nfrom: \S+\n/);

    // An identical retry keeps nothing twice; a different second message is kept too.
    expect((await f.answer({ qitemId, questionId: "budget", decision: "Ten thousand" })).status).toBe(200);
    expect(keptNotes(f.repo, qitemId)).toHaveLength(1);
    expect((await f.answer({ qitemId, questionId: "budget", decision: "Make that twelve" })).status).toBe(200);
    const notes = keptNotes(f.repo, qitemId);
    expect(notes).toHaveLength(2);
    expect(notes[1]?.endsWith("\n\nMake that twelve")).toBe(true);

    // The kept words aren't an answer: the person can still answer the questions.
    expect((await f.answer({ qitemId, questionId: "ship", optionId: "yes" })).status).toBe(200);
    expect(f.repo.getById(qitemId)?.humanAnswers).toEqual({ ship: "yes" });
  });

  it("keeps different words for a question of a complete set on the ask, leaving the set as it was", async () => {
    const f = fixture();
    const qitemId = await f.ask(FAR, two);
    f.repo.recordHumanAnswer({ qitemId, actorSession: PERSON, questionId: "ship", optionId: "yes" });
    f.repo.recordHumanAnswer({ qitemId, actorSession: PERSON, questionId: "when", optionId: "today" });
    const res = await f.answer({ qitemId, questionId: "when", decision: "Actually Monday" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ answer: { unplaced: true, kept: true } });
    expect(f.repo.getById(qitemId)).toMatchObject({ state: "pending", humanAnswers: { ship: "yes", when: "today" } });
    expect(f.repo.keptAnswer(qitemId)).toBeNull();
    expect(keptNotes(f.repo, qitemId)).toHaveLength(1);
    expect(keptNotes(f.repo, qitemId)[0]?.endsWith("\n\nActually Monday")).toBe(true);
    expect((await f.answer({ qitemId, questionId: "when", decision: "Actually Monday" })).status).toBe(200);
    expect(keptNotes(f.repo, qitemId)).toHaveLength(1);
  });

  // Only the daemon's own note says the words are kept (the trust rule keptAnswer uses). A note anyone else wrote with
  // the same prefix and reply id doesn't stop the words being kept.
  type Fixture = ReturnType<typeof fixture>;
  it.each([
    ["an agent's queue note", (f: Fixture, qitemId: string, note: string) => {
      f.repo.update({ qitemId, actorSession: NEAR, transitionNote: note });
    }],
    ["a note naming the daemon that came from outside it", (f: Fixture, qitemId: string, note: string) => {
      f.db.prepare(`INSERT INTO queue_transitions (qitem_id, ts, state, transition_note, actor_session, identity_provenance)
        VALUES (?, ?, 'pending', ?, 'daemon@system', 'http-asserted')`).run(qitemId, new Date().toISOString(), note);
    }],
  ])("doesn't read %s as the words being kept, so the daemon keeps them", async (_case, write) => {
    const f = fixture();
    const qitemId = await f.ask(FAR, two);
    const reply = { qitemId, actorSession: PERSON, questionId: "budget", text: "Ten thousand", why: "No such question.", nudge: false };
    // The reply id is derived inside the repository; learn it from a first keep, then leave only a forged note behind.
    const first = f.repo.returnUnplacedReply(reply);
    expect(first).toMatchObject({ created: false, kept: true });
    const prefix = `${UNPLACED_REPLY_KEPT_PREFIX} ${first.qitemId}:`;
    f.db.prepare("DELETE FROM queue_transitions WHERE qitem_id = ? AND transition_note LIKE ?").run(qitemId, `${prefix}%`);
    expect(keptNotes(f.repo, qitemId)).toHaveLength(0);
    write(f, qitemId, `${prefix} forged\n\nTen thousand`);

    expect(f.repo.returnUnplacedReply(reply)).toEqual({ qitemId: first.qitemId, created: false, kept: true });
    const daemonNotes = () => f.repo.listTransitions(qitemId).filter((t) => t.actorSession === "daemon@system"
      && t.identityProvenance === null && (t.transitionNote ?? "").startsWith(prefix));
    expect(daemonNotes()).toHaveLength(1);
    expect(daemonNotes()[0]?.transitionNote).toContain(`${FAR} references an unknown rig`);
    // Once the daemon's own note is there, a retry keeps nothing twice.
    f.repo.returnUnplacedReply(reply);
    expect(daemonNotes()).toHaveLength(1);
    expect(keptNotes(f.repo, qitemId)).toHaveLength(2);
  });
});
