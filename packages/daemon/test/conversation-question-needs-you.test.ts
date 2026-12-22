// A team's question to the person in their own conversation (an address OpenRig issued it, #3964) is marked as theirs
// (humanIntent decision), so it shows in Studio's Needs you too, and stays in the conversation. The person answers in
// either place: the first answer settles it once, through the conversation's own close, and the other place is told where
// and when. A result the team sends there, and OpenRig's own relays, stay out of Needs you; a dismissal decides nothing.
// Real SQLite (all migrations), the real queue, attention and Mission Control routes and write contract, and people
// registered in a temporary home where a case needs them.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository, humanAnswerId, type QueueItem } from "../src/domain/queue-repository.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { missionControlRoutes } from "../src/routes/mission-control.js";
import { attentionRoutes } from "../src/routes/attention.js";
import { queueRoutes } from "../src/routes/queue.js";
import { addHumanFragment } from "../src/domain/gateway/human-registry.js";
import { setDefaultPerson } from "../src/domain/gateway/participants.js";
import type { AttentionItem, AttentionRead } from "../src/attention-surface.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const SEAT = "operator-agent@kernel";
const LOCAL = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
// A condition and a refusal, kept exactly as written.
const WORDS = "No, not on main. Use a branch, and only after the review passes.";
const QUESTIONS = [{ id: "author", question: "Which author should the commits use?",
  options: [{ id: "sam", label: "Sam Rivera <sam@example.com>" }, { id: "repo", label: "The repository's own author" }] }];
/** A question in two parts, as Studio answers it: one call per part. */
const TWO_PARTS = [...QUESTIONS, { id: "branch", question: "Which branch may the team push to?",
  options: [{ id: "new", label: "A new branch" }, { id: "main", label: "main" }] }];

describe("a team's question in the person's own conversation is in their Needs you too, and one answer settles it", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let outbox: OutboxHandler;
  let home: string;
  let app: Hono;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "conversation-needs-you-"));
    vi.stubEnv("OPENRIG_HOME", home);
    db = createAllMigrationsTestDb();
    const bus = new EventBus(db);
    repo = new QueueRepository(db, bus, { validateRig: () => true });
    outbox = new OutboxHandler(db);
    repo.attachOutbox(outbox);
    repo.attachTransport({ send: async () => ({ ok: true, verified: true, sent: true, inputPhase: "written" }) } as never);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-kernel', 'kernel')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('node-op', 'rig-kernel', 'operator-agent', 'claude-code', '/tmp')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('sess-op', 'node-op', ?, 'running', '2026-12-08 02:00:00')").run(SEAT);
    db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('bind-op', 'node-op', 'tmux', ?, '%1')").run(SEAT);
    const contract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo: repo, actionLog: new MissionControlActionLog(db) });
    app = new Hono();
    app.use("*", async (c, next) => {
      c.set("queueRepo" as never, repo as never);
      c.set("eventBus" as never, bus as never);
      c.set("missionControlWriteContract" as never, contract as never);
      await next();
    });
    app.route("/api/queue", queueRoutes());
    app.route("/api/attention", attentionRoutes());
    app.route("/api/mission-control", missionControlRoutes());
  });
  afterEach(() => { vi.unstubAllEnvs(); db.close(); rmSync(home, { recursive: true, force: true }); });

  const register = (...ids: string[]) => {
    for (const entityId of ids) expect(addHumanFragment({
      entityId, class: "human", displayName: entityId, address: `${entityId}@external`,
      connectorBindings: [{ kind: "slack", connectorRef: "primary", secretsRef: `vault://slack/${entityId}`, role: "primary", handle: `U${entityId.toUpperCase()}` }],
      prefs: { deliveryClass: "B" },
    }, home)).toMatchObject({ ok: true });
  };
  /** The person's conversation hands its goal over with `--return-route auto`, and OpenRig issues it an address. */
  async function conversation(goalId = "qitem-goal-1"): Promise<string> {
    const res = await app.request("/api/queue/create", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ qitemId: goalId, destinationSession: SEAT, body: "Goal: add word counts", summary: "the goal", nudge: false, returnRoute: "auto" }),
    }, LOCAL);
    expect(res.status).toBe(201);
    return (await res.json() as { returnRoute: string }).returnRoute;
  }
  /** The lead's question to the person, sent to the conversation and marked as theirs, as its guidance says. */
  const ask = (address: string, extra: Record<string, unknown> = {}): Promise<QueueItem> => repo.create({ sourceSession: SEAT,
    destinationSession: address, body: "Which branch may the team push to?", summary: "May the team push to main?",
    humanIntent: "decision", tags: ["project:openrig"], nudge: false, ...extra } as never);
  async function json(response: Response) { return { status: response.status, body: await response.json() as Record<string, unknown> }; }
  const needsYou = async (query = ""): Promise<AttentionRead> => (await app.request(`/api/attention?kind=action${query}`)).json() as Promise<AttentionRead>;
  const card = (read: AttentionRead, qitemId: string): AttentionItem | undefined => read.items.find((item) => item.id === `queue:${qitemId}`);
  /** An answer from Studio's Needs you, as the card offers it. */
  const act = async (body: Record<string, unknown>) => json(await app.request("/api/mission-control/action", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  const as = (address: string) => ({ "content-type": "application/json", "x-openrig-session": address });
  /** The person's agent, through the front door: claim. */
  const claimInConversation = async (address: string, qitemId: string) =>
    expect((await app.request(`/api/queue/${qitemId}/claim`, { method: "POST", headers: as(address), body: "{}" }, LOCAL)).status).toBe(200);
  /** The person's agent records their answer: close done, no-follow-on, with their words. */
  const closeInConversation = async (address: string, qitemId: string, words = WORDS) => json(await app.request(`/api/queue/${qitemId}/update`, {
    method: "POST", headers: as(address), body: JSON.stringify({ state: "done", closureReason: "no-follow-on", resolution: words }) }, LOCAL));
  const answersTo = (questionId: string) => repo.list({ limit: 100 }).filter((row) => row.replyTo === questionId);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  it("is marked as the person's question when it's created; a result there stays a plain row, and other destinations keep their rules", async () => {
    const address = await conversation();
    const question = await ask(address, { humanQuestions: QUESTIONS });
    expect(question).toMatchObject({ destinationSession: address, humanIntent: "decision", humanQuestions: QUESTIONS });
    // Through the create route too, as the lead's `rig queue create --human-intent decision` sends it.
    const routed = await json(await app.request("/api/queue/create", { method: "POST", headers: as(SEAT),
      body: JSON.stringify({ destinationSession: address, body: "Which author?", summary: "Which author?", humanIntent: "decision", nudge: false }) }, LOCAL));
    expect(routed.status).toBe(201);
    expect(repo.getById(String(routed.body.qitemId))).toMatchObject({ humanIntent: "decision" });
    const result = await repo.create({ sourceSession: SEAT, destinationSession: address, body: "Done: word counts are in.", summary: "result" });
    expect(result.humanIntent ?? null).toBeNull();
    // An update isn't a question, and a seat's address isn't a person's conversation: both refused as before.
    await expect(ask(address, { humanIntent: "update" })).rejects.toMatchObject({ code: "invalid_human_notification" });
    await expect(ask("dev-impl@my-rig")).rejects.toMatchObject({ code: "invalid_human_notification" });
    await expect(repo.create({ sourceSession: SEAT, destinationSession: "dev-impl@my-rig", body: "pick", summary: "pick",
      humanQuestions: QUESTIONS } as never)).rejects.toMatchObject({ code: "invalid_human_questions" });
  });

  it("shows in Needs you for whoever owns this OpenRig, with who asked and how to answer, and never the conversation's address; a result or OpenRig's relay doesn't", async () => {
    const address = await conversation();
    const question = await ask(address);
    const result = await repo.create({ sourceSession: SEAT, destinationSession: address, body: "Done: word counts are in.", summary: "result" });
    const relay = await repo.create({ sourceSession: "daemon@kernel", destinationSession: address, body: "dev-review is waiting at a prompt",
      summary: "relay", humanIntent: "decision", tags: ["return-route-relay"] } as never);
    const read = await needsYou();
    const item = card(read, question.qitemId);
    expect(item).toMatchObject({ kind: "action", askedIn: "conversation", asker: SEAT, recipient: null,
      summary: "May the team push to main?", answer: { verb: "answer", actorSession: "human@host" } });
    expect(JSON.stringify(item)).not.toContain(address);
    expect(card(read, result.qitemId)).toBeUndefined();
    expect(card(read, relay.qitemId)).toBeUndefined();
    // The queue's own attention list agrees.
    const listed = JSON.stringify((await json(await app.request("/api/queue/list?attention=1"))).body);
    expect(listed).toContain(question.qitemId);
    expect(listed).not.toContain(result.qitemId);
    expect(listed).not.toContain(relay.qitemId);
    // Claimed by the conversation's agent, it's still waiting on the person: still there, still answerable.
    await claimInConversation(address, question.qitemId);
    expect(card(await needsYou(), question.qitemId)).toMatchObject({ answer: { verb: "answer" } });
  });

  it("an answer taken back reopens the question in both places, withdraws its reply, tells the asker and the conversation, and the next answer is a new reply", async () => {
    const address = await conversation();
    const question = await ask(address);
    const answered = await act({ verb: "answer", qitemId: question.qitemId, actorSession: "human@host", decision: WORDS });
    expect(answered.body).toMatchObject({ createdQitemId: humanAnswerId(question.qitemId), answerId: humanAnswerId(question.qitemId) });
    const retracted = await act({ verb: "retract", qitemId: question.qitemId, actorSession: "human@host", answerId: answered.body.answerId });
    expect(retracted).toMatchObject({ status: 200, body: { retract: { notices: [{ to: SEAT, outcome: "wake_requested" },
      // The conversation reads its own queue: no wake is sent to it, and the receipt says so.
      { to: address, outcome: "not_woken", why: expect.stringContaining("reads its own queue") }] } } });
    expect(repo.getById(question.qitemId)).toMatchObject({ state: "pending", resolution: null, closureReason: null });
    expect(repo.conversationAnswer(repo.getById(question.qitemId)!)).toBeNull();
    expect(repo.getById(humanAnswerId(question.qitemId))!.tags).toContain("answer-withdrawn");
    const noticeIds = (retracted.body.retract as { notices: Array<{ qitemId: string }> }).notices.map((notice) => notice.qitemId);
    const told = repo.list({ limit: 100 }).filter((row) => noticeIds.includes(row.qitemId));
    expect(told.map((row) => row.destinationSession).sort()).toEqual([SEAT, address].sort());
    expect(told.find((row) => row.destinationSession === address)!.body).toContain("Something may already have happened because of it");
    expect(card(await needsYou(), question.qitemId)).toMatchObject({ answer: { verb: "answer" } });
    // Answered again, here or in the conversation: a new reply row with the new words.
    await claimInConversation(address, question.qitemId);
    expect((await closeInConversation(address, question.qitemId, "Yes, a new branch is fine.")).status).toBe(200);
    const replies = answersTo(question.qitemId).filter((row) => !row.tags?.includes("answer-withdrawn"));
    expect(replies).toHaveLength(1);
    expect(replies[0]!.qitemId).not.toBe(humanAnswerId(question.qitemId));
    expect(replies[0]!.body).toContain("Yes, a new branch is fine.");
  });

  it("is in every person's view, as whoever is viewing, never mapped to the default person's; a view naming no one shows nothing", async () => {
    register("ada", "sarah");
    expect(setDefaultPerson("ada", home).ok).toBe(true);
    const question = await ask(await conversation());
    expect(card(await needsYou("&view=sarah"), question.qitemId)).toMatchObject({ answer: { verb: "answer", actorSession: "sarah@external" } });
    expect(card(await needsYou("&view=ada"), question.qitemId)).toMatchObject({ answer: { verb: "answer", actorSession: "ada@external" } });
    expect(card(await needsYou("&view=all"), question.qitemId)).toMatchObject({ answer: { verb: "answer", actorSession: "human@host" } });
    expect((await needsYou("&view=nobody")).items).toEqual([]);
  });

  it("answered in Needs you: their exact words settle it once and go back to the asker; the conversation's later close is told where and when", async () => {
    const address = await conversation();
    const question = await ask(address);
    await claimInConversation(address, question.qitemId);
    await settle();
    const answered = await act({ verb: "answer", qitemId: question.qitemId, actorSession: "human@host", decision: WORDS });
    expect(answered.status).toBe(200);
    expect(answered.body).toMatchObject({ verb: "answer", createdQitemId: humanAnswerId(question.qitemId), answer: { outcome: "answered" } });
    expect(repo.getById(question.qitemId)).toMatchObject({ state: "done", closureReason: "no-follow-on", resolution: WORDS });
    expect(repo.listTransitions(question.qitemId).at(-1)).toMatchObject({ state: "done", actorSession: "human@host" });
    // One reply to the asker, under the question's fixed answer id, with the words exactly, and its wake.
    const [reply, ...more] = answersTo(question.qitemId);
    expect(more).toHaveLength(0);
    expect(reply).toMatchObject({ qitemId: humanAnswerId(question.qitemId), sourceSession: "human@host", destinationSession: SEAT, state: "pending" });
    expect(reply!.body).toBe(`${WORDS}\n\n---\nIn reply to: ${question.qitemId}\nAnswered by human@host in Studio with these words; ${address} shows it answered.`);
    expect(outbox.getById(`wake-intent-${reply!.qitemId}`)).toMatchObject({ destinationSession: SEAT });
    expect(card(await needsYou(), question.qitemId)).toBeUndefined();
    // Opened by id, the card says it's answered, where, by whom and with what words.
    const opened = await needsYou(`&item=${encodeURIComponent(`queue:${question.qitemId}`)}`);
    expect(opened.detail?.item).toMatchObject({ askedIn: "conversation", answered: { place: "studio", by: "human@host", words: WORDS } });
    expect(opened.detail?.item).not.toHaveProperty("answer");
    // Whose answer it is, and whose words, are said only for a seat's own permission prompt.
    expect(opened.detail?.item?.answered).not.toHaveProperty("answeredAs");
    // The conversation, recording an answer it got meanwhile: refused, saying where and when, and nothing is written.
    const late = await closeInConversation(address, question.qitemId, "Yes, push to main.");
    expect(late.status).toBe(409);
    expect(String(late.body.message)).toContain(`Already answered in Studio by human@host · `);
    expect(String(late.body.message)).toContain(`"${WORDS}"`);
    expect(repo.getById(question.qitemId)!.resolution).toBe(WORDS);
    expect(answersTo(question.qitemId)).toHaveLength(1);
    // A second answer from Needs you: refused the same way, never a second settle.
    const again = await act({ verb: "answer", qitemId: question.qitemId, actorSession: "human@host", decision: "Yes" });
    expect(again).toMatchObject({ status: 409, body: { error: "qitem_already_terminal", answeredIn: "studio", answeredBy: "human@host", words: WORDS } });
    expect(String(again.body.message)).toMatch(/^Already answered in Studio by human@host · /);
    expect(answersTo(question.qitemId)).toHaveLength(1);
  });

  it("answered in the conversation first: it leaves Needs you, and an answer there is refused with where and when", async () => {
    const address = await conversation();
    const question = await ask(address);
    await claimInConversation(address, question.qitemId);
    // The revision Studio read with the card, before the conversation answered.
    const revision = card(await needsYou(), question.qitemId)!.revision;
    expect((await closeInConversation(address, question.qitemId)).status).toBe(200);
    expect(card(await needsYou(), question.qitemId)).toBeUndefined();
    // An answer guarded by that revision is told where and when too, not only that the revision changed.
    expect(await act({ verb: "answer", qitemId: question.qitemId, actorSession: "human@host", decision: "Yes", expectedRevision: revision }))
      .toMatchObject({ status: 409, body: { error: "qitem_already_terminal", answeredIn: "conversation" } });
    const opened = await needsYou(`&item=${encodeURIComponent(`queue:${question.qitemId}`)}`);
    expect(opened.detail?.item).toMatchObject({ answered: { place: "conversation", by: address, words: WORDS } });
    const late = await act({ verb: "answer", qitemId: question.qitemId, actorSession: "human@host", decision: "Yes, push to main." });
    expect(late).toMatchObject({ status: 409, body: { error: "qitem_already_terminal", answeredIn: "conversation", answeredBy: address, words: WORDS } });
    expect(String(late.body.message)).toMatch(new RegExp(`^Already answered in your conversation with ${SEAT} · `));
    const [reply, ...more] = answersTo(question.qitemId);
    expect(more).toHaveLength(0);
    expect(reply).toMatchObject({ sourceSession: address });
    expect(repo.getById(question.qitemId)!.resolution).toBe(WORDS);
  });

  it("a dismissal decides nothing: the question stays open in both places", async () => {
    const address = await conversation();
    const question = await ask(address);
    expect(await act({ verb: "dismiss", qitemId: question.qitemId, actorSession: "human@host" })).toMatchObject({ status: 409, body: { error: "not_an_update" } });
    expect(repo.getById(question.qitemId)).toMatchObject({ state: "pending", resolution: null });
    expect(card(await needsYou(), question.qitemId)).toBeDefined();
  });

  it("a registered person answers as themselves, the person at the terminal unattributed; an agent seat can't answer it", async () => {
    register("sarah");
    const address = await conversation();
    const first = await ask(address);
    expect((await act({ verb: "answer", qitemId: first.qitemId, actorSession: "sarah@external", decision: WORDS })).status).toBe(200);
    expect(repo.listTransitions(first.qitemId).at(-1)).toMatchObject({ state: "done", actorSession: "sarah@external" });
    expect(answersTo(first.qitemId)[0]).toMatchObject({ sourceSession: "sarah@external" });
    const second = await ask(address);
    expect((await act({ verb: "answer", qitemId: second.qitemId, actorSession: "sarah@external", authority: "primary-user", decision: "Yes" })).status).toBe(200);
    expect(repo.listTransitions(second.qitemId).at(-1)).toMatchObject({ actorSession: "human@host" });
    const third = await ask(address);
    expect(await act({ verb: "answer", qitemId: third.qitemId, actorSession: "dev-impl@my-rig", decision: "Yes" }))
      .toMatchObject({ status: 400, body: { error: "answer_not_recorded" } });
    expect(repo.getById(third.qitemId)!.state).toBe("pending");
  });

  it("a choice of one of its options settles it with that choice, written as a person's ask writes a complete set", async () => {
    const question = await ask(await conversation(), { humanQuestions: QUESTIONS });
    expect((await act({ verb: "answer", qitemId: question.qitemId, actorSession: "human@host", questionId: "author", optionId: "sam" })).status).toBe(200);
    expect(repo.getById(question.qitemId)).toMatchObject({ state: "done", humanAnswers: { author: "sam" },
      resolution: "Which author should the commits use?: Sam Rivera <sam@example.com>" });
    const unknown = await ask(await conversation("qitem-goal-2"), { humanQuestions: QUESTIONS });
    expect(await act({ verb: "answer", qitemId: unknown.qitemId, actorSession: "human@host", questionId: "author", optionId: "nobody" }))
      .toMatchObject({ status: 400, body: { error: "answer_not_recorded", reason: "unknown-option" } });
    expect(repo.getById(unknown.qitemId)!.state).toBe("pending");
  });

  // Studio answers a question with parts one call per part. Each part is recorded on the row, which stays open (and
  // in Needs you) until the last part, which settles it once with the whole set, as a person's ask with questions does.
  it("a question in parts: each part is recorded and it stays open, the last part settles it once, and a later answer is told where and when", async () => {
    const address = await conversation();
    const question = await ask(address, { humanQuestions: TWO_PARTS });
    // Claimed by the conversation's agent meanwhile: still the person's to answer here.
    await claimInConversation(address, question.qitemId);
    const first = await act({ verb: "answer", qitemId: question.qitemId, actorSession: "human@host", questionId: "author", optionId: "sam" });
    expect(first).toMatchObject({ status: 200, body: { createdQitemId: null,
      answer: { outcome: "recorded", unanswered: ["Which branch may the team push to?"] } } });
    expect(repo.getById(question.qitemId)).toMatchObject({ state: "in-progress", humanAnswers: { author: "sam" }, resolution: null });
    expect(answersTo(question.qitemId)).toHaveLength(0);
    expect(card(await needsYou(), question.qitemId)).toMatchObject({ answer: { verb: "answer" }, humanAnswers: { author: "sam" } });
    const words = "A new branch, never main.";
    const last = await act({ verb: "answer", qitemId: question.qitemId, actorSession: "human@host", questionId: "branch", decision: words });
    expect(last).toMatchObject({ status: 200, body: { createdQitemId: humanAnswerId(question.qitemId), answer: { outcome: "answered", unanswered: [] } } });
    const set = `Which author should the commits use?: Sam Rivera <sam@example.com>\nTyped reply to "Which branch may the team push to?": ${words}`;
    expect(repo.getById(question.qitemId)).toMatchObject({ state: "done", resolution: set });
    const [reply, ...more] = answersTo(question.qitemId);
    expect(more).toHaveLength(0);
    expect(reply!.body).toBe(`${set}\n\n---\nIn reply to: ${question.qitemId}\nAnswered by human@host in Studio with these words; ${address} shows it answered.`);
    expect(card(await needsYou(), question.qitemId)).toBeUndefined();
    // A part sent again after it settled: refused with where and when, never a second settle.
    const again = await act({ verb: "answer", qitemId: question.qitemId, actorSession: "human@host", questionId: "author", optionId: "repo" });
    expect(again).toMatchObject({ status: 409, body: { error: "qitem_already_terminal", answeredIn: "studio", words: set } });
    expect(answersTo(question.qitemId)).toHaveLength(1);
    expect(repo.getById(question.qitemId)!.humanAnswers).toMatchObject({ author: "sam" });
  });

  it("a question in parts: words with no part named settle it at once, and the conversation's own close settles it whole after a part", async () => {
    const address = await conversation();
    const whole = await ask(address, { humanQuestions: TWO_PARTS });
    expect(await act({ verb: "answer", qitemId: whole.qitemId, actorSession: "human@host", decision: WORDS }))
      .toMatchObject({ status: 200, body: { answer: { outcome: "answered" } } });
    expect(repo.getById(whole.qitemId)).toMatchObject({ state: "done", resolution: WORDS });
    const parted = await ask(address, { humanQuestions: TWO_PARTS });
    await claimInConversation(address, parted.qitemId);
    expect((await act({ verb: "answer", qitemId: parted.qitemId, actorSession: "human@host", questionId: "author", optionId: "sam" })).status).toBe(200);
    expect((await closeInConversation(address, parted.qitemId)).status).toBe(200);
    expect(repo.getById(parted.qitemId)).toMatchObject({ state: "done", resolution: WORDS });
    expect(answersTo(parted.qitemId)).toEqual([expect.objectContaining({ sourceSession: address })]);
    expect(await act({ verb: "answer", qitemId: parted.qitemId, actorSession: "human@host", questionId: "branch", optionId: "new" }))
      .toMatchObject({ status: 409, body: { error: "qitem_already_terminal", answeredIn: "conversation" } });
  });

  // Studio's History: the settled ones, each saying where, by whom, when and with what words, without opening each by id.
  it("lists the settled ones on request, each with where it was answered; without the request, only open ones", async () => {
    const address = await conversation();
    const inStudio = await ask(address);
    const inConversation = await ask(address);
    const open = await ask(address);
    const result = await repo.create({ sourceSession: SEAT, destinationSession: address, body: "Done.", summary: "result" });
    expect((await act({ verb: "answer", qitemId: inStudio.qitemId, actorSession: "human@host", decision: WORDS })).status).toBe(200);
    await claimInConversation(address, inConversation.qitemId);
    expect((await closeInConversation(address, inConversation.qitemId, "Yes.")).status).toBe(200);
    await claimInConversation(address, result.qitemId);
    expect((await closeInConversation(address, result.qitemId, "Thanks.")).status).toBe(200);
    const plain = await needsYou();
    expect(plain.items.map((item) => item.id)).toEqual([`queue:${open.qitemId}`]);
    const history = await needsYou("&answered=conversation");
    expect(card(history, inStudio.qitemId)).toMatchObject({ askedIn: "conversation", answered: { place: "studio", by: "human@host", words: WORDS } });
    expect(card(history, inStudio.qitemId)).not.toHaveProperty("answer");
    expect(card(history, inConversation.qitemId)).toMatchObject({ answered: { place: "conversation", by: address, words: "Yes." } });
    expect(card(history, open.qitemId)).toMatchObject({ answer: { verb: "answer" } });
    expect(card(history, result.qitemId)).toBeUndefined();
    // A view naming no registered person shows nothing. With no one registered every view is the whole Feed, as before.
    register("ada");
    expect((await needsYou("&answered=conversation&view=nobody")).items).toEqual([]);
  });

  it("the asker's work parked on the question is released by an answer from Needs you, as by the conversation's, with no reply row beside it", async () => {
    const address = await conversation();
    const question = await ask(address);
    const work = await repo.create({ sourceSession: SEAT, destinationSession: SEAT, body: "launch", summary: "launch", nudge: false });
    repo.update({ qitemId: work.qitemId, actorSession: SEAT, state: "blocked", blockedOn: question.qitemId });
    const answered = await act({ verb: "answer", qitemId: question.qitemId, actorSession: "human@host", decision: WORDS });
    expect(answered).toMatchObject({ status: 200, body: { createdQitemId: null } });
    expect(repo.getById(work.qitemId)).toMatchObject({ state: "pending", blockedOn: null });
    expect(repo.getById(question.qitemId)).toMatchObject({ state: "done", resolution: WORDS });
    expect(answersTo(question.qitemId)).toHaveLength(0);
  });
});
