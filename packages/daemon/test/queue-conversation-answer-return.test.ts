// A person's own conversation (an address OpenRig issued it, #3964) records its answer to a seat's question the way the
// front door says: claim the question, then close it done, no-follow-on, with the person's words as its resolution. It
// may close a result or notice a seat sent it the same way. Before, that close woke nobody: the seat that asked sat idle
// until a timer it may never have set. Now the close goes back to that seat as one row, linked to the row it closed, with
// its wake, in the close's own transaction, saying what happened: the conversation closed it, with these words. The seat
// judges what they mean. When the seat's own work is parked on the row, its release is the return, and nothing is added
// beside it. A runner's permission ask and a host pairing ask keep their answer on the ask, as they do from Slack.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository, type QueueItem } from "../src/domain/queue-repository.js";
import { queueRoutes } from "../src/routes/queue.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const SEAT = "operator-agent@kernel";
const LOCAL = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
const WORDS = "Launch the starter team. Commit as Sam Rivera <sam@example.com>.";

describe("a conversation's close of a seat's row, with its words, goes back to the seat that sent it", () => {
  let db: Database.Database;
  let bus: EventBus;
  let repo: QueueRepository;
  let outbox: OutboxHandler;
  let typed: Array<{ destination: string; text: string }>;
  let app: Hono;

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    bus = new EventBus(db);
    repo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    outbox = new OutboxHandler(db);
    repo.attachOutbox(outbox);
    typed = [];
    repo.attachTransport({ send: async (destination: string, text: string) => {
      typed.push({ destination, text });
      return { ok: true, verified: true, sent: true, inputPhase: "written" };
    } } as never);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-kernel', 'kernel')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('node-op', 'rig-kernel', 'operator-agent', 'claude-code', '/tmp')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('sess-op', 'node-op', ?, 'running', '2026-11-30 04:00:00')").run(SEAT);
    db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('bind-op', 'node-op', 'tmux', ?, '%1')").run(SEAT);
    app = new Hono();
    app.use("*", async (c, next) => { c.set("queueRepo" as never, repo as never); c.set("eventBus" as never, bus as never); await next(); });
    app.route("/api/queue", queueRoutes());
  });
  afterEach(() => db.close());

  /** The person's conversation hands its goal to the operator with `--return-route auto`, and OpenRig issues it an address. */
  async function conversation(goalId = "qitem-goal-1"): Promise<string> {
    const res = await app.request("/api/queue/create", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ qitemId: goalId, destinationSession: SEAT, body: "Goal: add word counts", summary: "the goal", nudge: false, returnRoute: "auto" }),
    }, LOCAL);
    expect(res.status).toBe(201);
    return (await res.json() as { returnRoute: string }).returnRoute;
  }
  /** The operator's question to that conversation: a plain create, with no return route of its own. */
  async function ask(address: string, summary = "need Sam's yes to launch the starter team"): Promise<QueueItem> {
    return repo.create({ sourceSession: SEAT, destinationSession: address, body: `${summary}?`, summary, tags: ["project:openrig", "first-run"] });
  }
  /** The person's agent, through the front door: claim, then close done, no-follow-on, with the person's words. */
  async function answer(address: string, qitemId: string, words = WORDS): Promise<Response> {
    const as = { "content-type": "application/json", "x-openrig-session": address };
    expect((await app.request(`/api/queue/${qitemId}/claim`, { method: "POST", headers: as, body: "{}" }, LOCAL)).status).toBe(200);
    return app.request(`/api/queue/${qitemId}/update`, { method: "POST", headers: as,
      body: JSON.stringify({ state: "done", closureReason: "no-follow-on", resolution: words }) }, LOCAL);
  }
  const answersTo = (questionId: string) => repo.list({ limit: 100 }).filter((row) => row.replyTo === questionId);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  /** A transfer relinquished this row to another host; it stays here as a fenced local record. */
  const fence = (qitemId: string, sourceState: string) => {
    db.prepare(`INSERT INTO queue_transfer_ledger (record_id, side, kind, transfer_id, archive_digest, origin_host_id,
      origin_minted_at, destination_host_id, authorization_digest, mapping_digest, actor, recorded_at)
      VALUES (?, 'origin', 'relinquished', ?, ?, 'origin', 'minted', 'target', 'auth', 'map', 'operator', '1')`)
      .run(`rel-${qitemId}`, `xfer-${qitemId}`, `digest-${qitemId}`);
    db.prepare(`INSERT INTO queue_transfer_relinquished (qitem_id, record_id, archive_digest, destination_host_id, source_state)
      VALUES (?, ?, ?, 'target', ?)`).run(qitemId, `rel-${qitemId}`, `digest-${qitemId}`, sourceState);
  };

  it("with no return route and nothing parked: one answer row to the asker with the person's words, linked to the question, and its wake", async () => {
    const address = await conversation();
    const question = await ask(address);
    await settle();
    typed.length = 0;
    expect((await answer(address, question.qitemId)).status).toBe(200);
    await settle();
    expect(repo.getById(question.qitemId)).toMatchObject({ state: "done", resolution: WORDS });
    const [reply, ...more] = answersTo(question.qitemId);
    expect(more).toHaveLength(0);
    expect(reply).toMatchObject({ sourceSession: address, destinationSession: SEAT, state: "pending",
      summary: `${address} closed: need Sam's yes to launch the starter team` });
    expect(reply!.body).toBe(`${WORDS}\n\n---\nIn reply to: ${question.qitemId}\nClosed by ${address} in that conversation with these words.`);
    // The queue can't know these words answer a question, so the row doesn't say they do.
    expect(reply!.tags).toEqual(["project:openrig"]);
    // Its wake is durable, and it reached the asker's terminal, naming the answer row.
    expect(outbox.getById(`wake-intent-${reply!.qitemId}`)).toMatchObject({ destinationSession: SEAT, auditPointer: reply!.qitemId });
    expect(typed.filter((t) => t.destination === SEAT)).toHaveLength(1);
    expect(typed[0]!.text).toContain(reply!.qitemId);
    // The asker consumes it as any row: claims it and reads the words.
    expect(repo.claim({ qitemId: reply!.qitemId, destinationSession: SEAT })).toMatchObject({ state: "in-progress" });
  });

  it("the conversation's close names the plugin offer's moment; a seat's own close doesn't", async () => {
    const address = await conversation();
    const question = await ask(address);
    const closed = await (await answer(address, question.qitemId)).json() as { advisories?: Array<{ code: string; message: string }> };
    expect(closed.advisories).toContainEqual(expect.objectContaining({ code: "conversation_answer_recorded",
      message: "The rigs skill you're following for this person (in your skills list, or the file you read it from) makes its optional openrig plugin offer here (its step 2). If this app "
        + "doesn't already have the plugin, they haven't said no to it or said not to ask about it, and you haven't offered it in this conversation, ask them once no other question to them "
        + "is still open (relay any that is, and wait for the reply, first), in a message of its own, before relaying anything new; "
        + "in Codex, where asking ends your turn, relay anything new first in the same reply and ask last, as its own question "
        + "(a bare yes to that reply isn't a yes to the plugin: ask once more, alone, unless they said 'don't ask about the plugin', 'don't ask again' or 'ask once'). After a yes, until it's installed or they say "
        + "not now, end each message to them with its install command." }));
    const task = await repo.create({ sourceSession: "lead@team", destinationSession: SEAT, body: "Plan the launch", summary: "plan" });
    const as = { "content-type": "application/json", "x-openrig-session": SEAT };
    const seatClose = await (await app.request(`/api/queue/${task.qitemId}/update`, { method: "POST", headers: as,
      body: JSON.stringify({ state: "done", closureReason: "no-follow-on", resolution: "Planned" }) }, LOCAL)).json() as { advisories?: Array<{ code: string }> };
    expect((seatClose.advisories ?? []).map((a) => a.code)).not.toContain("conversation_answer_recorded");
  });

  it("asker's work parked on the question before the answer: the release wakes it, and no answer row is added beside it", async () => {
    const address = await conversation();
    const question = await ask(address);
    const work = await repo.create({ sourceSession: SEAT, destinationSession: SEAT, body: "launch the starter team", summary: "launch", nudge: false });
    repo.update({ qitemId: work.qitemId, actorSession: SEAT, state: "blocked", blockedOn: question.qitemId });
    await settle();
    typed.length = 0;
    expect((await answer(address, question.qitemId)).status).toBe(200);
    await settle();
    expect(repo.getById(work.qitemId)).toMatchObject({ state: "pending", blockedOn: null });
    expect(answersTo(question.qitemId)).toHaveLength(0);
    expect(typed.filter((t) => t.destination === SEAT)).toHaveLength(1);
  });

  it.each([["the canonical address", "the physical session"], ["the physical session", "the canonical address"]] as const)(
    "a row sent under %s, with the sender's work parked on it under %s: only the release, no returned row", async (sentAs, parkedAs) => {
      const PHYSICAL = "kernel-operator-agent";
      const spelled = (which: string) => which === "the canonical address" ? SEAT : PHYSICAL;
      const aliased = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }),
        resolveSessionAddresses: (name) => [SEAT, PHYSICAL].includes(name) ? [SEAT, PHYSICAL] : [name] });
      aliased.attachOutbox(outbox);
      const address = await conversation();
      const question = await aliased.create({ sourceSession: spelled(sentAs), destinationSession: address, body: "which author?", summary: "author" });
      const work = await aliased.create({ sourceSession: SEAT, destinationSession: spelled(parkedAs), body: "launch", summary: "launch", nudge: false });
      aliased.update({ qitemId: work.qitemId, actorSession: spelled(parkedAs), state: "blocked", blockedOn: question.qitemId });
      aliased.claim({ qitemId: question.qitemId, destinationSession: address });
      aliased.update({ qitemId: question.qitemId, actorSession: address, state: "done", closureReason: "no-follow-on", resolution: WORDS });
      expect(aliased.getById(work.qitemId)).toMatchObject({ state: "pending", blockedOn: null });
      expect(answersTo(question.qitemId)).toHaveLength(0);
    });

  it("another seat's work parked on the row doesn't stand in for the sender's return: that seat is released, and the sender gets its row", async () => {
    const address = await conversation();
    const question = await ask(address);
    const theirs = await repo.create({ sourceSession: "dev-impl@lab", destinationSession: "dev-impl@lab", body: "waits too", summary: "waits", nudge: false });
    repo.update({ qitemId: theirs.qitemId, actorSession: "dev-impl@lab", state: "blocked", blockedOn: question.qitemId });
    expect((await answer(address, question.qitemId)).status).toBe(200);
    expect(repo.getById(theirs.qitemId)).toMatchObject({ state: "pending", blockedOn: null });
    expect(answersTo(question.qitemId)).toHaveLength(1);
  });

  it("a result the seat sent the conversation, closed there with words: the row says it was closed with those words, never that they answer a question", async () => {
    const address = await conversation();
    const result = await repo.create({ sourceSession: SEAT, destinationSession: address, body: "Done: word counts are in the status bar.",
      summary: "result: word counts are in the status bar" });
    expect((await answer(address, result.qitemId, "Thanks")).status).toBe(200);
    const [reply, ...more] = answersTo(result.qitemId);
    expect(more).toHaveLength(0);
    expect(reply).toMatchObject({ sourceSession: address, destinationSession: SEAT, summary: `${address} closed: result: word counts are in the status bar` });
    expect(reply!.body).toBe(`Thanks\n\n---\nIn reply to: ${result.qitemId}\nClosed by ${address} in that conversation with these words.`);
    expect(`${reply!.summary}\n${reply!.body}`).not.toMatch(/answer/i);
  });

  it("a question a transfer fenced here returns no answer, and its close stands", async () => {
    const address = await conversation();
    const question = await ask(address);
    fence(question.qitemId, "pending");
    repo.update({ qitemId: question.qitemId, actorSession: address, state: "done", closureReason: "no-follow-on", resolution: WORDS });
    expect(repo.getById(question.qitemId)!.state).toBe("done");
    expect(answersTo(question.qitemId)).toHaveLength(0);
  });

  /** The sender's work, parked on the question. */
  async function park(on: QueueItem, summary = "launch"): Promise<QueueItem> {
    const work = await repo.create({ sourceSession: SEAT, destinationSession: SEAT, body: summary, summary, nudge: false });
    repo.update({ qitemId: work.qitemId, actorSession: SEAT, state: "blocked", blockedOn: on.qitemId });
    return work;
  }

  it("the sender's work parked on the row, all of it fenced by a transfer: its release wakes nobody here, so the sender gets its row and its wake", async () => {
    const address = await conversation();
    const question = await ask(address);
    const moved = await park(question);
    fence(moved.qitemId, "blocked");
    await settle();
    typed.length = 0;
    expect((await answer(address, question.qitemId)).status).toBe(200);
    await settle();
    const [reply, ...more] = answersTo(question.qitemId);
    expect(more).toHaveLength(0);
    expect(reply).toMatchObject({ sourceSession: address, destinationSession: SEAT, state: "pending" });
    const toSeat = typed.filter((t) => t.destination === SEAT).map((t) => t.text).join("\n");
    expect(toSeat).toContain(reply!.qitemId);
    expect(toSeat).not.toContain(moved.qitemId);
  });

  it("the sender's work parked on the row, some fenced and some not: the unfenced work's release wakes it, and no row is added beside it", async () => {
    const address = await conversation();
    const question = await ask(address);
    const moved = await park(question, "moved");
    const kept = await park(question, "kept");
    fence(moved.qitemId, "blocked");
    expect((await answer(address, question.qitemId)).status).toBe(200);
    expect(repo.getById(kept.qitemId)).toMatchObject({ state: "pending", blockedOn: null });
    expect(answersTo(question.qitemId)).toHaveLength(0);
  });

  it("another seat's unfenced work beside the sender's fenced work doesn't stand in for the sender's return", async () => {
    const address = await conversation();
    const question = await ask(address);
    const moved = await park(question);
    fence(moved.qitemId, "blocked");
    const theirs = await repo.create({ sourceSession: "dev-impl@lab", destinationSession: "dev-impl@lab", body: "waits too", summary: "waits", nudge: false });
    repo.update({ qitemId: theirs.qitemId, actorSession: "dev-impl@lab", state: "blocked", blockedOn: question.qitemId });
    expect((await answer(address, question.qitemId)).status).toBe(200);
    expect(repo.getById(theirs.qitemId)).toMatchObject({ state: "pending", blockedOn: null });
    expect(answersTo(question.qitemId)).toHaveLength(1);
  });

  it("answer before the asker parks: the answer row is already there, and a park on the closed question is refused as before", async () => {
    const address = await conversation();
    const question = await ask(address);
    expect((await answer(address, question.qitemId)).status).toBe(200);
    expect(answersTo(question.qitemId)).toHaveLength(1);
    const work = await repo.create({ sourceSession: SEAT, destinationSession: SEAT, body: "launch", summary: "launch", nudge: false });
    expect(() => repo.update({ qitemId: work.qitemId, actorSession: SEAT, state: "blocked", blockedOn: question.qitemId })).toThrow();
    expect(answersTo(question.qitemId)).toHaveLength(1);
  });

  it("a park on the person's address, as an asker has made: the answer row wakes the asker, and that park isn't released for it", async () => {
    const address = await conversation();
    const question = await ask(address);
    const work = await repo.create({ sourceSession: SEAT, destinationSession: SEAT, body: "launch", summary: "launch", nudge: false });
    repo.update({ qitemId: work.qitemId, actorSession: SEAT, state: "blocked", blockedOn: address });
    await settle();
    typed.length = 0;
    expect((await answer(address, question.qitemId)).status).toBe(200);
    await settle();
    expect(answersTo(question.qitemId)).toHaveLength(1);
    expect(typed.filter((t) => t.destination === SEAT)).toHaveLength(1);
    expect(repo.getById(work.qitemId)).toMatchObject({ state: "blocked", blockedOn: address });
  });

  it("a repeated close, or a reopen and a second answer, returns one answer row", async () => {
    const address = await conversation();
    const question = await ask(address);
    expect((await answer(address, question.qitemId)).status).toBe(200);
    // The same close sent again, as a retry would (whatever the queue answers it).
    await app.request(`/api/queue/${question.qitemId}/update`, { method: "POST",
      headers: { "content-type": "application/json", "x-openrig-session": address },
      body: JSON.stringify({ state: "done", closureReason: "no-follow-on", resolution: WORDS }) }, LOCAL);
    repo.update({ qitemId: question.qitemId, actorSession: address, state: "pending", reopen: true, transitionNote: "they changed their mind" });
    expect((await answer(address, question.qitemId, "Wait until tomorrow.")).status).toBe(200);
    expect(answersTo(question.qitemId)).toHaveLength(1);
  });

  it("two questions to one person: each answer goes back with its own question", async () => {
    const address = await conversation();
    const first = await ask(address, "which author should the commit use");
    const second = await ask(address, "may the team push the branch");
    expect((await answer(address, second.qitemId, "Yes, push it.")).status).toBe(200);
    expect((await answer(address, first.qitemId, "Sam Rivera.")).status).toBe(200);
    expect(answersTo(first.qitemId).map((row) => row.body!.split("\n\n---\n")[0])).toEqual(["Sam Rivera."]);
    expect(answersTo(second.qitemId).map((row) => row.body!.split("\n\n---\n")[0])).toEqual(["Yes, push it."]);
  });

  it("an asker that can't be reached now keeps its wake owed in the outbox, and the close stands", async () => {
    const address = await conversation();
    const question = await ask(address);
    repo.attachTransport({ send: async () => ({ ok: false, verified: false, sent: false, inputPhase: "not-written", reason: "session_missing" }) } as never);
    expect((await answer(address, question.qitemId)).status).toBe(200);
    await settle();
    const [reply] = answersTo(question.qitemId);
    expect(reply).toBeDefined();
    const wake = outbox.getById(`wake-intent-${reply!.qitemId}`);
    expect(wake).toBeDefined();
    expect(wake?.deliveryState).not.toBe("delivered");
    expect(repo.getById(question.qitemId)!.state).toBe("done");
  });

  it("only the conversation's own done, no-follow-on close with words returns; another close, closer or sender doesn't", async () => {
    const address = await conversation();
    const blank = await ask(address, "blank");
    expect((await answer(address, blank.qitemId, "   ")).status).toBe(200);
    const canceled = await ask(address, "canceled");
    repo.update({ qitemId: canceled.qitemId, actorSession: address, state: "done", closureReason: "canceled", resolution: "Never mind." });
    const bySeat = await ask(address, "closed by the seat");
    repo.update({ qitemId: bySeat.qitemId, actorSession: SEAT, state: "done", closureReason: "no-follow-on", resolution: "Asked elsewhere." });
    const fromOpenRig = await repo.create({ sourceSession: "daemon@kernel", destinationSession: address, body: "a notice", summary: "notice" });
    expect((await answer(address, fromOpenRig.qitemId, "Seen.")).status).toBe(200);
    for (const row of [blank, canceled, bySeat, fromOpenRig]) expect(answersTo(row.qitemId)).toHaveLength(0);
    // A seat's address isn't a conversation: a seat closing a seat's row answers nothing back this way.
    const toSeat = await repo.create({ sourceSession: "dev-impl@lab", destinationSession: SEAT, body: "review", summary: "review", nudge: false });
    repo.update({ qitemId: toSeat.qitemId, actorSession: SEAT, state: "done", closureReason: "no-follow-on", resolution: "Looks good." });
    expect(answersTo(toSeat.qitemId)).toHaveLength(0);
  });
});
