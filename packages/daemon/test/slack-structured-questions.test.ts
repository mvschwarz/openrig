// #193 — a decision may carry 1–4 structured questions, each with 2–4 clickable options.
// Slack renders them as buttons; a click (block_actions over Socket Mode) records that
// question's answer on the same item, and the decision resolves once every question has one.
// A typed reply in the thread still resolves the decision as before ("Other").
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { queueRoutes } from "../src/routes/queue.js";
import { createDb } from "../src/db/connection.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { buildOutboundMessage } from "../src/domain/gateway/slack/message.js";
import { makeQueuePorts } from "../src/domain/gateway/slack/queue-access.js";
import { buildSlackGatewayWire, makeHumanReplyResolver } from "../src/domain/gateway/slack/slack-subsystem.js";
import type { WsLike } from "../src/domain/gateway/slack/socket-inbound.js";
import { CLICK_REPLIES, clickNotRecordedReply, InboundRouter } from "../src/domain/gateway/slack/inbound.js";
import { DEFAULT_CONFIG, saveConfig } from "../src/domain/gateway/slack/config.js";
import { resolveSlackHandle } from "../src/domain/gateway/human-registry.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { DeadLetterStore, InboundReceiptStore, SeenStore } from "../src/domain/gateway/slack/state-store.js";
import { chosenAnswers, formatHumanAnswers, unansweredQuestions } from "@openrig/work-rules/human-questions";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const human = "human-founder@external";
const registry = { ok: true as const, entities: [{ entityId: "human-founder", class: "human" as const, displayName: "Founder", address: human, connectorBindings: [{ kind: "slack" as const, connectorRef: "primary", secretsRef: "env:SLACK_BOT_TOKEN", role: "primary" as const, handle: "UFOUNDER" }], prefs: { deliveryClass: "A" as const } }] };
const request = { humanAlert: true, sourceSession: "author@rig", destinationSession: human, summary: "Two quick questions", body: "Pick one for each; my recommendation is marked.", evidenceRef: "/private/proof.md", nudge: false };
const questions = [
  { id: "db", question: "Which database?", options: [{ id: "pg", label: "Postgres", recommended: true }, { id: "sqlite", label: "SQLite" }] },
  { id: "ship", question: "Ship this week?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] },
];
const typedReply = (text: string, unansweredCount: number) => ({
  kind: "typed-reply", text, placement: "first-unanswered", unansweredCount,
});

describe("structured human questions (#193)", () => {
  let home: string;
  let db: ReturnType<typeof createDb>;
  let bus: EventBus;
  let repo: QueueRepository;
  const stops: Array<() => void> = [];
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "human-questions-"));
    db = createAllMigrationsTestDb();
    bus = new EventBus(db);
    repo = new QueueRepository(db, bus, { loadHumanRegistry: () => registry });
  });
  afterEach(() => { for (const stop of stops.splice(0)) stop(); db.close(); rmSync(home, { recursive: true, force: true }); });

  async function relayedSlack(extraQuestion = false) {
    const { qitemId } = await repo.create({ ...request, humanIntent: "decision", humanQuestions: extraQuestion
      ? [...questions, { ...questions[1]!, id: "third", question: "Third?" }] : questions });
    repo.writeRelayedAnswer({ qitemId, actorSession: request.sourceSession, nudge: false,
      relay: { questionId: "db", attributedTo: human, channel: "voice", text: "Postgres." } });
    const acknowledgeAnswer = vi.fn(async () => true);
    const makeRouter = (seen: string) => new InboundRouter({
      queue: makeQueuePorts(repo, { loadHumanRegistry: () => registry }),
      seen: new SeenStore(join(home, seen)), deadLetter: new DeadLetterStore(join(home, "events.jsonl")),
      actionDeadLetter: new DeadLetterStore(join(home, "actions.jsonl")),
      destination: request.sourceSession, resolveSender: () => ({ admitted: true, source: human, entityId: "human-founder" }),
      resolveRoute: () => ({ destination: request.sourceSession, correlationQitemId: qitemId }), acknowledgeAnswer,
      files: { transfer: async () => ({ stored: [{ localPath: "/fixture/report.pdf", name: "report.pdf", bytes: 7 }],
        failed: [{ name: "missing.txt", error: "not available" }] }) },
    });
    const reply = (ts: string, text: string) => ({ type: "message", channel: "C-TEST", user: "UFOUNDER", thread_ts: "1.1", ts, text });
    return { qitemId, makeRouter, acknowledgeAnswer, reply };
  }

  it("places a typed answer on the only uncovered question of a partial relay", async () => {
    const f = await relayedSlack();
    const text = "  Next week, please.\n";
    await expect(f.makeRouter("seen").route(f.reply("2.1", text))).resolves.toMatchObject({ landed: true });
    expect(repo.getById(f.qitemId)).toMatchObject({ state: "done", humanAnswers: { ship: typedReply(text, 0) } });
  });

  it("lands ambiguous replies without placing them, but allows explicit selection", async () => {
    const f = await relayedSlack(true);
    const router = f.makeRouter("seen");
    f.acknowledgeAnswer.mockRejectedValue(new Error("Slack unavailable"));
    await expect(router.route(f.reply("2.1", "Next week"))).resolves.toMatchObject({ disposition: "accepted" });
    await expect(router.route(f.reply("2.15", "question:ship\n  "))).resolves.toMatchObject({ disposition: "accepted" });
    expect(repo.getById(f.qitemId)?.humanAnswers).toBeNull();
    expect(repo.answersForAsk(f.qitemId)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "unplaced-reply", text: "Next week", questionId: null }),
      expect.objectContaining({ kind: "unplaced-reply", text: "question:ship\n  ", questionId: null }),
    ]));
    await expect(router.route(f.reply("2.2", "question:ship\nNext week"))).resolves.toMatchObject({ landed: true });
    expect(repo.getById(f.qitemId)).toMatchObject({ state: "pending", humanAnswers: { ship: { text: "question:ship\nNext week", placement: "explicit" } } });
  });

  it("delivers a dead-lettered typed reply without inferring a newly unique question", async () => {
    const f = await relayedSlack(true);
    const router = f.makeRouter("seen");
    db.exec(`CREATE TRIGGER reject_reply BEFORE INSERT ON queue_items BEGIN SELECT RAISE(ABORT, 'injected'); END`);
    const text = "  Next week.\n";
    await expect(router.route(f.reply("2.1", text))).resolves.toMatchObject({ disposition: "dead-lettered" });
    db.exec("DROP TRIGGER reject_reply");
    repo.writeRelayedAnswer({ qitemId: f.qitemId, actorSession: human, nudge: false, direct: { questionId: "ship", optionId: "no" } });
    await expect(f.makeRouter("seen").retryDeadLetters()).resolves.toEqual({ retried: 1, landed: 1 });
    expect(repo.getById(f.qitemId)).toMatchObject({ state: "pending", humanAnswers: { ship: "no" } });
    expect(repo.answersForAsk(f.qitemId)).toContainEqual(expect.objectContaining({ kind: "unplaced-reply", text }));
  });

  it("records a typed correction after close and retains one linked attachment row across redelivery", async () => {
    const f = await relayedSlack();
    repo.writeRelayedAnswer({ qitemId: f.qitemId, actorSession: human, nudge: false, direct: { questionId: "ship", optionId: "yes" } });
    const text = "  Actually, SQLite.\n";
    const event = { ...f.reply("2.1", text), files: [{ name: "report.pdf" }, { name: "missing.txt" }] };
    await expect(f.makeRouter("seen").route(event)).resolves.toMatchObject({ landed: true });
    await expect(f.makeRouter("fresh-seen").route(event)).resolves.toMatchObject({ landed: true });
    expect(repo.answersForAsk(f.qitemId).filter(answer => "kind" in answer && answer.kind === "direct-correction"))
      .toEqual([expect.objectContaining({ questionId: "db", text, by: human })]);
    expect(repo.list().filter(row => row.body.includes("/fixture/report.pdf"))).toEqual([
      expect.objectContaining({ replyTo: f.qitemId, sourceSession: human, body: expect.stringContaining("FILE TRANSFER FAILED: missing.txt") }),
    ]);
  });

  it("does not let redelivery of an older click replace a newer choice on an unrelayed question", async () => {
    const f = await relayedSlack(true);
    const click = (ts: string, option: string) => ({ type: "block_actions", user: { id: "UFOUNDER" }, channel: { id: "C-TEST" },
      container: { message_ts: "1.1" }, actions: [{ block_id: "or-q:ship", action_id: `or-opt:${option}`, action_ts: ts }] });
    const older = click("2.1", "yes");
    const router = f.makeRouter("seen");
    await router.routeAction(older);
    await router.routeAction(click("2.2", "no"));
    await expect(f.makeRouter("fresh-seen").routeAction(older)).resolves.toMatchObject({ status: "accepted" });
    expect(repo.getById(f.qitemId)?.humanAnswers).toEqual({ ship: "no" });
  });

  it("delivers a failed click on retry without replacing a newer choice", async () => {
    const f = await relayedSlack(true);
    const router = f.makeRouter("seen");
    const click = (ts: string, option: string) => ({ type: "block_actions", user: { id: "UFOUNDER" }, channel: { id: "C-TEST" },
      container: { message_ts: "1.1" }, actions: [{ block_id: "or-q:ship", action_id: `or-opt:${option}`, action_ts: ts }] });
    db.exec(`CREATE TRIGGER reject_answer BEFORE UPDATE OF human_answers ON queue_items BEGIN SELECT RAISE(ABORT, 'injected'); END`);
    await expect(router.routeAction(click("2.1", "yes"))).resolves.toMatchObject({ status: "handler-failed" });
    db.exec("DROP TRIGGER reject_answer");
    await expect(router.routeAction(click("2.2", "no"))).resolves.toMatchObject({ status: "accepted" });
    await expect(f.makeRouter("seen").retryDeadLetters()).resolves.toEqual({ retried: 1, landed: 1 });
    expect(repo.getById(f.qitemId)?.humanAnswers).toEqual({ ship: "no" });
    expect(repo.answersForAsk(f.qitemId)).toContainEqual(expect.objectContaining({ kind: "unplaced-reply", text: "Yes", optionId: "yes" }));
  });

  describe("create", () => {
    it("records the questions on a decision item", async () => {
      const created = await repo.create({ ...request, humanIntent: "decision", humanQuestions: questions });
      expect(repo.getById(created.qitemId)).toMatchObject({ humanQuestions: questions, humanAnswers: null });
    });

    it("accepts questions over HTTP, and answers a bad shape with a 400 that names the problem", async () => {
      const app = new Hono();
      app.use("*", async (c, next) => { (c.set as (k: string, v: unknown) => void)("queueRepo", repo); await next(); });
      app.route("/api/queue", queueRoutes());
      const create = (value: unknown) => app.request("/api/queue/create", { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": request.sourceSession }, body: JSON.stringify(value) });
      const ok = await create({ ...request, humanIntent: "decision", humanQuestions: questions });
      expect(ok.status).toBe(201);
      expect((await ok.json()).humanQuestions).toEqual(questions);
      const bad = await create({ ...request, humanIntent: "decision", humanQuestions: [] });
      expect(bad.status).toBe(400);
      expect(await bad.json()).toMatchObject({ error: "invalid_human_questions" });
    });

    it("over HTTP, a then that was cut or left out is created with a note beside the receipt saying so; a plain one has no note", async () => {
      const app = new Hono();
      app.use("*", async (c, next) => { (c.set as (k: string, v: unknown) => void)("queueRepo", repo); await next(); });
      app.route("/api/queue", queueRoutes());
      const create = (value: unknown) => app.request("/api/queue/create", { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": request.sourceSession }, body: JSON.stringify(value) });
      const changed = await create({ ...request, humanIntent: "decision", humanQuestions: [{ ...questions[0]!, options: [
        { id: "a", label: "A", then: "word ".repeat(40) }, { id: "b", label: "B", then: 7 }] }] });
      expect(changed.status).toBe(201);
      const body = await changed.json() as { advisories?: Array<{ code: string; message: string }> };
      const note = body.advisories?.find((a) => a.code === "human_question_then_changed");
      expect(note?.message).toMatch(/question 1 option 1: then was over 160 characters, so it was cut to "word word .*…"\. question 1 option 2: then wasn't text, so it was left out\./);
      const plain = await (await create({ ...request, humanIntent: "decision", humanQuestions: questions })).json() as { advisories?: Array<{ code: string }> };
      expect(plain.advisories?.some((a) => a.code === "human_question_then_changed") ?? false).toBe(false);
    });

    it("over HTTP, a same-id retry with an over-long then keeps the stored questions and says nothing about a cut it never saved", async () => {
      const app = new Hono();
      app.use("*", async (c, next) => { (c.set as (k: string, v: unknown) => void)("queueRepo", repo); await next(); });
      app.route("/api/queue", queueRoutes());
      const create = (value: unknown) => app.request("/api/queue/create", { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": request.sourceSession }, body: JSON.stringify(value) });
      const first = await create({ ...request, qitemId: "qitem-then-retry-1", humanIntent: "decision", humanQuestions: questions });
      expect(first.status).toBe(201);
      const retry = await create({ ...request, qitemId: "qitem-then-retry-1", humanIntent: "decision", humanQuestions: [{ ...questions[0]!, options: [
        { id: "pg", label: "Postgres", then: "word ".repeat(40) }, { id: "sqlite", label: "SQLite", then: 7 }] }] });
      expect(retry.status).toBeLessThan(300);
      expect(retry.headers.get("X-OpenRig-Queue-Created")).toBe("0");
      const body = await retry.json() as { advisories?: Array<{ code: string }> };
      expect(body.advisories?.some((a) => a.code === "human_question_then_changed") ?? false).toBe(false);
      expect(repo.getById("qitem-then-retry-1")?.humanQuestions).toEqual(questions);
    });

    it("keeps each option's then as one line of text; an empty one is the same as none, and an option without one is as before", async () => {
      const withThen = [{ id: "db", question: "Which database?", options: [
        { id: "pg", label: "Postgres", recommended: true, then: "  Moves the queue to Postgres;\n  a one-time copy  runs first. " },
        { id: "sqlite", label: "SQLite", then: "   " },
        { id: "later", label: "Decide later" },
      ] }];
      const created = await repo.create({ ...request, humanIntent: "decision", humanQuestions: withThen });
      expect(repo.getById(created.qitemId)?.humanQuestions).toEqual([{ id: "db", question: "Which database?", options: [
        { id: "pg", label: "Postgres", recommended: true, then: "Moves the queue to Postgres; a one-time copy runs first." },
        { id: "sqlite", label: "SQLite" },
        { id: "later", label: "Decide later" },
      ] }]);
      const atCap = await repo.create({ ...request, humanIntent: "decision", humanQuestions: [{ ...withThen[0]!, options: [{ id: "a", label: "A", then: "y".repeat(160) }, { id: "b", label: "B" }] }] });
      expect(repo.getById(atCap.qitemId)?.humanQuestions?.[0]?.options[0]?.then).toBe("y".repeat(160));
    });

    it("refuses questions on an update", async () => {
      await expect(repo.create({ ...request, humanIntent: "update", humanQuestions: questions })).rejects.toMatchObject({ code: "invalid_human_questions" });
    });

    it("refuses questions sent to an agent: no human is there to click", async () => {
      await expect(repo.create({ ...request, destinationSession: "worker@rig", humanQuestions: questions })).rejects.toMatchObject({ code: "invalid_human_questions" });
    });

    it("accepts questions when the intent is omitted: that is a decision (the CLI's documented default)", async () => {
      const created = await repo.create({ ...request, humanQuestions: questions });
      expect(repo.getById(created.qitemId)?.humanQuestions).toEqual(questions);
    });

    it("a then over 160 characters is cut at a word, and one that isn't text is left out: the question is still created", async () => {
      const long = `Ships to everyone on the list ${"and then some more words ".repeat(8)}only if the photos arrive first.`;
      const created = await repo.create({ ...request, humanIntent: "decision", humanQuestions: [{ ...questions[0]!, options: [
        { id: "a", label: "A", then: long }, { id: "b", label: "B", then: { say: "x" } as never }, { id: "c", label: "C", then: 7 as never }] }] });
      const options = repo.getById(created.qitemId)?.humanQuestions?.[0]?.options ?? [];
      expect(options.map((o) => o.id)).toEqual(["a", "b", "c"]);
      const cut = options[0]!.then!;
      expect(cut.length).toBeLessThanOrEqual(160);
      expect(cut.endsWith("…")).toBe(true);
      expect(long.startsWith(cut.slice(0, -1))).toBe(true);
      expect(long[cut.length - 1]).toBe(" ");   // cut at a word, never inside one
      expect(options[1]).toEqual({ id: "b", label: "B" });
      expect(options[2]).toEqual({ id: "c", label: "C" });
    });

    it("a then whose room ends where a word does keeps that word whole", async () => {
      const text = `${"a".repeat(80)} ${"b".repeat(78)} tail`;
      const created = await repo.create({ ...request, humanIntent: "decision", humanQuestions: [{ ...questions[0]!, options: [{ id: "a", label: "A", then: text }, { id: "b", label: "B" }] }] });
      expect(repo.getById(created.qitemId)?.humanQuestions?.[0]?.options[0]?.then).toBe(`${"a".repeat(80)} ${"b".repeat(78)}…`);
    });

    it("a then with no space to cut at is cut inside the word, never splitting a character", async () => {
      const created = await repo.create({ ...request, humanIntent: "decision", humanQuestions: [{ ...questions[0]!, options: [
        { id: "a", label: "A", then: `${"x".repeat(158)}\u{1F9EA}y` }, { id: "b", label: "B" }] }] });
      const then = repo.getById(created.qitemId)?.humanQuestions?.[0]?.options[0]?.then ?? "";
      expect(then).toBe(`${"x".repeat(158)}…`);
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(then)).toBe(false);
      expect(then.isWellFormed()).toBe(true);
    });

    it.each([
      ["no questions", []],
      ["five questions", Array.from({ length: 5 }, (_, i) => ({ ...questions[0]!, id: `q${i}` }))],
      ["one option", [{ ...questions[0]!, options: [questions[0]!.options[0]!] }]],
      ["five options", [{ ...questions[0]!, options: Array.from({ length: 5 }, (_, i) => ({ id: `o${i}`, label: `O${i}` })) }]],
      ["duplicate question ids", [questions[0]!, { ...questions[1]!, id: "db" }]],
      ["duplicate option ids", [{ ...questions[0]!, options: [{ id: "pg", label: "A" }, { id: "pg", label: "B" }] }]],
      ["two recommended options", [{ ...questions[0]!, options: [{ id: "a", label: "A", recommended: true }, { id: "b", label: "B", recommended: true }] }]],
      ["an id with spaces", [{ ...questions[0]!, id: "which db" }]],
      ["an empty question", [{ ...questions[0]!, question: "  " }]],
      ["a label over Slack's 75-character button limit", [{ ...questions[0]!, options: [{ id: "a", label: "x".repeat(76) }, { id: "b", label: "B" }] }]],
      ["not an array", { id: "db" }],
    ])("refuses %s with a named error", async (_name, bad) => {
      await expect(repo.create({ ...request, humanIntent: "decision", humanQuestions: bad as never })).rejects.toMatchObject({ code: "invalid_human_questions" });
    });
  });

  it("dead-letters an answer-recording failure and retries the same click", async () => {
    const { qitemId } = await repo.create({ ...request, humanIntent: "decision", humanQuestions: questions });
    const payload = { type: "block_actions", user: { id: "UFOUNDER" }, channel: { id: "C-TEST" },
      container: { message_ts: "1.1" },
      actions: [{ block_id: "or-q:db", action_id: "or-opt:pg", action_ts: "1000.5" }] };
    const actions = new DeadLetterStore<typeof payload>(join(home, "actions.jsonl"));
    const log = vi.fn();
    const record = vi.spyOn(repo, "recordHumanAnswer").mockImplementationOnce(() => { throw new Error("answer write failed"); });
    try {
      const router = new InboundRouter({
        queue: makeQueuePorts(repo, { loadHumanRegistry: () => registry }),
        seen: new SeenStore(join(home, "seen.jsonl")), deadLetter: new DeadLetterStore(join(home, "events.jsonl")),
        actionDeadLetter: actions, destination: request.sourceSession,
        resolveSender: () => ({ admitted: true, source: human }),
        resolveRoute: () => ({ destination: request.sourceSession, correlationQitemId: qitemId }),
        recordHumanAnswer: (input) => repo.recordHumanAnswer(input), log,
      });
      await expect(router.routeAction(payload)).resolves.toEqual({ status: "handler-failed", reason: "answer-recording-failed" });
      expect(actions.readAll()).toMatchObject([{ ev: payload, attempts: 1 }]);
      expect(repo.getById(qitemId)?.humanAnswers).toBeNull();
      expect(log).toHaveBeenCalledWith(expect.stringContaining("answer write failed"));
      await expect(router.retryDeadLetters()).resolves.toMatchObject({ retried: 1, landed: 1 });
      expect(actions.readAll()).toEqual([]);
      expect(repo.getById(qitemId)?.humanAnswers).toEqual({ db: "pg" });
      expect(record).toHaveBeenCalledTimes(2);
    } finally { record.mockRestore(); }
  });

  it("keeps a newer partial answer when an older failed click retries", async () => {
    const { qitemId } = await repo.create({ ...request, humanIntent: "decision", humanQuestions: questions });
    const payload = { type: "block_actions", user: { id: "UFOUNDER" }, channel: { id: "C-TEST" },
      container: { message_ts: "1.1" },
      actions: [{ block_id: "or-q:db", action_id: "or-opt:pg", action_ts: "1000.5" }] };
    const actions = new DeadLetterStore<typeof payload>(join(home, "actions.jsonl"));
    const acknowledge = vi.fn(async () => true);
    const record = vi.spyOn(repo, "recordHumanAnswer").mockImplementationOnce(() => { throw new Error("answer write failed"); });
    try {
      const router = new InboundRouter({
        queue: makeQueuePorts(repo, { loadHumanRegistry: () => registry }),
        seen: new SeenStore(join(home, "seen.jsonl")), deadLetter: new DeadLetterStore(join(home, "events.jsonl")),
        actionDeadLetter: actions, destination: request.sourceSession,
        resolveSender: () => ({ admitted: true, source: human }),
        resolveRoute: () => ({ destination: request.sourceSession, correlationQitemId: qitemId }),
        recordHumanAnswer: (input) => repo.recordHumanAnswer(input), acknowledgeAnswer: acknowledge,
      });
      expect(await router.routeAction(payload)).toMatchObject({ status: "handler-failed" });
      await router.routeAction({ ...payload, actions: [{ ...payload.actions[0]!, action_id: "or-opt:sqlite", action_ts: "1001.5" }] });
      expect(repo.getById(qitemId)?.humanAnswers).toEqual({ db: "sqlite" });
      await expect(router.retryDeadLetters()).resolves.toMatchObject({ retried: 1, landed: 1 });
      expect(repo.getById(qitemId)?.humanAnswers).toEqual({ db: "sqlite" });
      expect(actions.readAll()).toEqual([]);
      expect(acknowledge).toHaveBeenCalledWith(expect.objectContaining({ text: "Your answer reached OpenRig but wasn't recorded yet. OpenRig will retry it if this question has no answer yet; to change an answer you already gave, click it again." }));
      await router.routeAction({ ...payload, actions: [{ ...payload.actions[0]!, action_ts: "1002.5" }] });
      expect(repo.getById(qitemId)?.humanAnswers).toEqual({ db: "pg" });
    } finally { record.mockRestore(); }
  });

  it("retains a same-value acceptance in the current park when another click retries", async () => {
    const { qitemId } = await repo.create({ ...request, humanIntent: "decision", humanQuestions: questions });
    const park = (messageTs: string) => {
      repo.update({ qitemId, actorSession: request.sourceSession, state: "blocked", blockedOn: human });
      const episode = repo.currentHumanRequiredEpisode(qitemId)!;
      repo.update({ qitemId, actorSession: "openrig-slack",
        transitionNote: `slack-owner-notification-posted notification_key=${episode.key} kind=human-required thread_ts=${messageTs} message_ts=${messageTs}` });
      return Number(episode.key.slice(episode.key.lastIndexOf(":") + 1));
    };
    park("1.0");
    repo.recordHumanAnswer({ qitemId, actorSession: human, questionId: "db", optionId: "sqlite", clickedTs: "1.1" });
    repo.update({ qitemId, actorSession: request.sourceSession, state: "in-progress" });
    const episodeStart = park("2.0");
    const trail = () => repo.transitionLog.listForQitem(qitemId)
      .filter(t => t.transitionId > episodeStart && t.transitionNote?.startsWith("human-answer-recorded:"));
    const payload = { type: "block_actions", user: { id: "UFOUNDER" }, channel: { id: "C-TEST" },
      container: { message_ts: "2.0" },
      actions: [{ block_id: "or-q:db", action_id: "or-opt:sqlite", action_ts: "2.1" }] };
    const actions = new DeadLetterStore<typeof payload>(join(home, "actions.jsonl"));
    const router = new InboundRouter({
      queue: makeQueuePorts(repo, { loadHumanRegistry: () => registry }),
      seen: new SeenStore(join(home, "seen.jsonl")), deadLetter: new DeadLetterStore(join(home, "events.jsonl")),
      actionDeadLetter: actions, destination: request.sourceSession,
      resolveSender: () => ({ admitted: true, source: human }),
      resolveRoute: () => ({ destination: request.sourceSession, correlationQitemId: qitemId }),
      recordHumanAnswer: (input) => repo.recordHumanAnswer(input),
    });
    expect(await router.routeAction(payload)).toMatchObject({ status: "accepted" });
    const firstAcceptanceCount = trail().length;
    const firstAcceptanceTime = repo.getById(qitemId)!.tsUpdated;
    await router.routeAction(payload);
    expect(repo.getById(qitemId)!.tsUpdated).toBe(firstAcceptanceTime);
    const duplicateCount = trail().length;
    const record = vi.spyOn(repo, "recordHumanAnswer").mockImplementationOnce(() => { throw new Error("answer write failed"); });
    try {
      expect(await router.routeAction({ ...payload, actions: [{ ...payload.actions[0]!, action_id: "or-opt:pg", action_ts: "2.2" }] }))
        .toMatchObject({ status: "handler-failed" });
      await expect(router.retryDeadLetters()).resolves.toMatchObject({ retried: 1, landed: 1 });
      expect(repo.getById(qitemId)?.humanAnswers).toEqual({ db: "sqlite" });
      expect(firstAcceptanceCount).toBe(1);
      expect(duplicateCount).toBe(1);
      expect(trail()).toHaveLength(1);
      expect(actions.readAll()).toEqual([]);
    } finally { record.mockRestore(); }
  });

  describe("recording answers", () => {
    const answer = (qitemId: string, questionId: string, optionId: string, actorSession = human) => repo.recordHumanAnswer({ qitemId, actorSession, questionId, optionId });

    it("lets an answer change until the set is complete, then keeps the answers final for any retry", async () => {
      const { qitemId } = await repo.create({ ...request, humanIntent: "decision", humanQuestions: questions });
      expect(answer(qitemId, "db", "sqlite")).toMatchObject({ status: "recorded", complete: false });
      expect(answer(qitemId, "db", "pg")).toMatchObject({ status: "recorded", answers: { db: "pg" }, complete: false });
      expect(answer(qitemId, "ship", "yes")).toMatchObject({ status: "recorded", answers: { db: "pg", ship: "yes" }, complete: true });
      // A click after the last answer (e.g. while the hand-back is being retried) changes nothing.
      expect(answer(qitemId, "ship", "no")).toMatchObject({ status: "recorded", answers: { db: "pg", ship: "yes" }, complete: true });
      expect(repo.getById(qitemId)?.humanAnswers).toEqual({ db: "pg", ship: "yes" });
    });

    it("does not count a question named like a built-in object property as answered", async () => {
      const builtinNamed = [{ ...questions[0]!, id: "constructor" }, questions[1]!];
      const { qitemId } = await repo.create({ ...request, humanIntent: "decision", humanQuestions: builtinNamed });
      expect(answer(qitemId, "ship", "yes")).toMatchObject({ status: "recorded", answers: { ship: "yes" }, complete: false });
      expect(answer(qitemId, "constructor", "pg")).toMatchObject({ status: "recorded", answers: { ship: "yes", constructor: "pg" }, complete: true });
    });

    it("records nothing for another human, or once the decision is no longer pending", async () => {
      const { qitemId } = await repo.create({ ...request, humanIntent: "decision", humanQuestions: questions });
      expect(answer(qitemId, "db", "pg", "someone-else@external")).toMatchObject({ status: "not-applicable", reason: "not-the-asked-human" });
      repo.update({ qitemId, actorSession: human, state: "done", closureReason: "no-follow-on", transitionNote: "answered elsewhere" });
      expect(answer(qitemId, "db", "pg")).toMatchObject({ status: "not-applicable", reason: "state-done" });
      expect(repo.getById(qitemId)?.humanAnswers).toBeNull();
    });

    it("once the decision is closed, tells only the asked human whether a click's answer is the one on record", async () => {
      const { qitemId } = await repo.create({ ...request, humanIntent: "decision", humanQuestions: questions });
      answer(qitemId, "db", "pg");
      answer(qitemId, "ship", "yes");
      repo.update({ qitemId, actorSession: human, state: "done", closureReason: "no-follow-on", transitionNote: "answered" });
      expect(answer(qitemId, "ship", "yes")).toEqual({ status: "not-applicable", reason: "state-done", answerOnRecord: true });
      expect(answer(qitemId, "ship", "no")).toEqual({ status: "not-applicable", reason: "state-done" });
      expect(answer(qitemId, "ship", "yes", "someone-else@external")).toEqual({ status: "not-applicable", reason: "state-done" });
    });
  });

  describe("rendering", () => {
    type Block = { type: string; block_id?: string; text?: { text: string }; elements?: Array<{ type: string; action_id: string; value: string; style?: string; text: { type: string; text: string } }> };
    const render = () => buildOutboundMessage({ qitemId: "q", summary: "Two quick questions", body: "Pick one for each.", humanQuestions: questions }, { sourceLabel: "proof" });

    it("renders one button row per question, the recommended option styled primary", () => {
      const blocks = render().blocks as Block[];
      const rows = blocks.filter((b) => b.type === "actions");
      expect(rows.map((r) => r.block_id)).toEqual(["or-q:db", "or-q:ship"]);
      expect(rows[0]!.elements).toEqual([
        { type: "button", action_id: "or-opt:pg", value: "pg", style: "primary", text: { type: "plain_text", text: "Postgres" } },
        { type: "button", action_id: "or-opt:sqlite", value: "sqlite", text: { type: "plain_text", text: "SQLite" } },
      ]);
      // Each row follows its question's text.
      const dbRow = blocks.findIndex((b) => b.block_id === "or-q:db");
      expect(blocks[dbRow - 1]?.text?.text).toContain("Which database?");
    });

    it("keeps a complete text fallback: every question and option, the recommendation, and the typed-reply path", () => {
      const { text } = render();
      for (const s of ["Which database?", "Postgres (recommended)", "SQLite", "Ship this week?", "Yes", "No"]) expect(text).toContain(s);
      expect(text).toMatch(/reply in this thread/i);
      expect(text).toContain("A typed reply submits your answer without waiting for every question");
      expect(JSON.stringify(render().blocks)).toContain("A typed reply submits your answer without waiting for every question");
    });

    it("long thens never keep a question from posting: its options take as many sections as they need, each under the cap", () => {
      const q = { id: "q1", question: "Which?", options: ["A", "B", "C", "D"].map((l) => ({ id: l.toLowerCase(), label: l, then: "&".repeat(160) })) };
      for (const sharedChannel of [false, true]) {
        const { blocks } = buildOutboundMessage({ qitemId: "q", humanQuestions: [q], sharedChannel }, { sourceLabel: "proof" });
        const lists = (blocks as Block[]).filter((b) => b.type === "section" && b.text?.text.startsWith("• "));
        expect(lists.length).toBeGreaterThan(1);
        for (const s of lists) expect(s.text!.text.length).toBeLessThanOrEqual(3000);
        expect(lists.map((s) => s.text!.text).join("\n").split("&amp;").length - 1).toBe(640);   // every then, whole
      }
    });

    it("thens that would push the complete fallback over its limit stay in the option sections, and the fallback lists the options without them", () => {
      const qs = [0, 1, 2, 3].map((n) => ({ id: `q${n}`, question: `${"Q".repeat(490)} ${n}?`, options: ["A", "B", "C", "D"].map((l) => ({ id: `${l}${n}`, label: l, then: `${n}${"w".repeat(159)}` })) }));
      const { text, blocks } = buildOutboundMessage({ qitemId: "q", humanQuestions: qs }, { sourceLabel: "proof" });
      expect(text.length).toBeLessThanOrEqual(3900);
      for (const q of qs) expect(text).toContain(q.question);
      expect(text).toContain("• A");
      expect(text).not.toContain("w".repeat(159));
      for (const n of [0, 1, 2, 3]) expect(JSON.stringify(blocks).split(`${n}${"w".repeat(159)}`).length - 1).toBe(4);
      // A fallback with room keeps them.
      expect(buildOutboundMessage({ qitemId: "q", humanQuestions: [qs[0]!] }, { sourceLabel: "proof" }).text).toContain(`0${"w".repeat(159)}`);
    });

    it("escapes question and option text like any other queue-authored field", () => {
      const { blocks } = buildOutboundMessage({ qitemId: "q", humanQuestions: [{ id: "a", question: "Ping <!channel>?", options: [{ id: "x", label: "<@U1>" }, { id: "y", label: "B" }] }] }, { sourceLabel: "proof" });
      const json = JSON.stringify(blocks);
      expect(json).not.toContain("<!channel>");
      expect(json).toContain("&lt;!channel&gt;");
    });

    it.each([{ sharedChannel: false }, { sharedChannel: true }])("a resolved notice carries no buttons and no reply hint, in blocks or fallback (sharedChannel=$sharedChannel)", ({ sharedChannel }) => {
      const resolved = buildOutboundMessage({ qitemId: "q", summary: "Two quick questions", body: "Pick one for each.", humanQuestions: questions, ownerNotificationKind: "human-decision-resolved", sharedChannel }, { sourceLabel: "proof" });
      expect((resolved.blocks as Block[]).some((b) => b.type === "actions")).toBe(false);
      expect(JSON.stringify(resolved.blocks)).not.toMatch(/reply in this thread|Or reply in this thread/i);
      expect(resolved.text).not.toMatch(/reply in this thread/i);
      // The question still reads as history: its text and options are kept, without the live controls.
      for (const s of ["Which database?", "Postgres (recommended)", "Ship this week?", "No"]) expect(resolved.text).toContain(s);
    });

    it("an open ask keeps its buttons and reply hint, and so does a shared-channel ask", () => {
      for (const sharedChannel of [false, true]) {
        const open = buildOutboundMessage({ qitemId: "q", summary: "S", body: "B", humanQuestions: questions, ownerNotificationKind: "human-required", sharedChannel }, { sourceLabel: "proof" });
        const hasButtons = (open.blocks as Block[]).some((b) => b.type === "actions");
        expect(hasButtons).toBe(!sharedChannel);
        expect(open.text).toMatch(/reply in this thread/i);
      }
    });

    it("an option's then follows its label, after the question and before the buttons, and in the fallback; the buttons keep the label alone", () => {
      const thens = [{ id: "db", question: "Which database?", options: [
        { id: "pg", label: "Postgres", recommended: true, then: "Moves the queue to Postgres <!here>." },
        { id: "sqlite", label: "SQLite" },
      ] }];
      const msg = buildOutboundMessage({ qitemId: "q", summary: "S", body: "B", humanQuestions: thens }, { sourceLabel: "proof" });
      const blocks = msg.blocks as Block[];
      const row = blocks.findIndex((b) => b.block_id === "or-q:db");
      expect(blocks[row - 2]?.text?.text).toContain("Which database?");
      expect(blocks[row - 1]?.text?.text).toBe("• Postgres (recommended): Moves the queue to Postgres &lt;!here&gt;.\n• SQLite");
      expect(blocks[row]!.elements!.map((e) => e.text.text)).toEqual(["Postgres", "SQLite"]);
      expect(msg.text).toContain("• Postgres (recommended): Moves the queue to Postgres &lt;!here&gt;.");
      expect(JSON.stringify(blocks)).not.toContain("<!here>");
    });

    it("questions whose options carry no then render exactly as before: the question, then its buttons", () => {
      const blocks = render().blocks as Block[];
      const row = blocks.findIndex((b) => b.block_id === "or-q:db");
      expect(blocks[row - 1]?.text?.text).toBe("*Which database?*");
      expect(render().text).not.toContain("Postgres (recommended):");
    });

    it("renders a plain decision exactly as before", () => {
      const plain = buildOutboundMessage({ qitemId: "q", summary: "S", body: "B" }, { sourceLabel: "proof" });
      expect((plain.blocks as Block[]).some((b) => b.type === "actions")).toBe(false);
      expect(plain.text).not.toMatch(/reply in this thread/i);
    });
  });

  describe("answering through the real Slack wire", () => {
    const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    let posts: Array<Record<string, unknown>>;
    let failThreadPosts = 0; // the next N thread posts fail at Slack (ok: false)
    let rateLimitThreadPosts = 0; // the next N thread posts get a 429 asking for a one-second pause
    let rateLimited = 0;
    let sockets: WsLike[];
    let socket: WsLike;
    let wireOpts: Parameters<typeof buildSlackGatewayWire>[0];
    let wire: ReturnType<typeof buildSlackGatewayWire>;
    beforeEach(async () => {
      const secrets = join(home, "fake.env");
      writeFileSync(secrets, "SLACK_BOT_TOKEN=xoxb-EXAMPLE-fake\nSLACK_APP_TOKEN=xapp-EXAMPLE-fake\n");
      saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "C-TEST", secretsEnvFile: secrets, minimumLevelThatInterrupts: "NOTICE" }, home);
      posts = [];
      failThreadPosts = 0;
      rateLimitThreadPosts = 0;
      rateLimited = 0;
      sockets = [];
      const contract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo: repo, actionLog: new MissionControlActionLog(db) });
      const realResolve = makeHumanReplyResolver(repo, contract);
      resolveOverride = undefined;
      wire = buildSlackGatewayWire(wireOpts = {
        home, queueRepo: repo, registry: { loadHumanRegistry: () => registry, resolveSlackHandle },
        resolveHumanReply: (input) => (resolveOverride ?? realResolve)(input),
        wsFactory: () => { const ws: WsLike = { send: () => {}, close: () => {}, onopen: null, onmessage: null, onclose: null, onerror: null }; sockets.push(ws); return ws; },
        inboundMaxConnects: 1,
        inboundRetryIntervalMs: 50, // dead-lettered clicks retry promptly
        fetchImpl: async (url, init) => {
          if (url.endsWith("apps.connections.open")) return reply({ ok: true, url: "wss://fake-slack/ws" });
          const body = JSON.parse(String(init?.body));
          if (body.thread_ts && failThreadPosts > 0) { failThreadPosts -= 1; return reply({ ok: false, error: "internal_error" }); }
          if (body.thread_ts && rateLimitThreadPosts > 0) {
            rateLimitThreadPosts -= 1; rateLimited += 1;
            return new Response(JSON.stringify({ ok: false, error: "ratelimited" }), { status: 429, headers: { "retry-after": "1" } });
          }
          posts.push(body); return reply({ ok: true, ts: `${posts.length}.1` });
        },
      });
      stops.push(() => wire.stop()); wire.startServices?.();
      await vi.waitFor(() => expect(sockets).toHaveLength(1));
      socket = sockets[0]!;
      socket.onopen?.();
      // Post the decision the way the outbound driver does, and wait for its receipt.
      const alert = async () => (await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listHumanAlerts({}))[0];
      decisionId = (await repo.create({ ...request, humanIntent: "decision", humanQuestions: questions })).qitemId;
      wire.dispatcher.dispatch("post_message", human, await alert());
      await vi.waitFor(async () => expect(await alert()).toBeUndefined());
    });
    let decisionId: string;
    let resolveOverride: ((input: { qitemId: string; actorSession: string; decision: string }) => Promise<"resolved" | "already-resolved" | "not-applicable">) | undefined;
    // The inbound receipt ledger: every envelope ends with one typed disposition.
    const finals = (envelopeId: string) => new InboundReceiptStore(join(home, "state", "slack-inbound-receipts.jsonl")).readAll()
      .filter((r) => r.envelopeId === envelopeId && r.status !== "received");
    const threadAcks = () => posts.filter((p) => p.thread_ts === "1.1").map((p) => String(p.text));

    let clicks = 0;
    // A block_actions envelope, as Socket Mode delivers a button click on the root message "1.1".
    async function click(questionId: string, optionId: string, opts: { user?: string; actionTs?: string; root?: string } = {}): Promise<{ status: string; reason?: string }> {
      const actionTs = opts.actionTs ?? `${1000 + ++clicks}.5`;
      const before = finals(`e-${actionTs}`).length;
      socket.onmessage?.({ data: JSON.stringify({
        envelope_id: `e-${actionTs}`, type: "interactive",
        payload: {
          type: "block_actions", user: { id: opts.user ?? "UFOUNDER" }, channel: { id: "C-TEST" },
          container: { type: "message", message_ts: opts.root ?? "1.1", channel_id: "C-TEST" },
          message: { ts: opts.root ?? "1.1" },
          actions: [{ type: "button", block_id: `or-q:${questionId}`, action_id: `or-opt:${optionId}`, value: optionId, action_ts: actionTs }],
        },
      }) });
      await vi.waitFor(() => expect(finals(`e-${actionTs}`).length).toBe(before + 1));
      return finals(`e-${actionTs}`).at(-1)!;
    }
    const repliesToSeat = () => repo.list({ limit: 100 }).filter((q) => q.destinationSession === "author@rig");

    async function postDecision(humanQuestions?: typeof questions): Promise<{ id: string; root: string }> {
      const item = await repo.create({ ...request, humanIntent: "decision", humanQuestions });
      const alert = async () => (await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listHumanAlerts({}))
        .find((q) => q.qitemId === item.qitemId);
      const root = `${posts.length + 1}.1`;
      wire.dispatcher.dispatch("post_message", human, await alert());
      await vi.waitFor(async () => expect(await alert()).toBeUndefined());
      return { id: item.qitemId, root };
    }

    async function typeReply(text: string, opts: { root?: string; ts?: string; files?: unknown[] } = {}): Promise<void> {
      const ts = opts.ts ?? "3000.1";
      const envelopeId = `e-typed-${ts}`;
      const before = finals(envelopeId).length;
      socket.onmessage?.({ data: JSON.stringify({ envelope_id: envelopeId, type: "events_api", payload: { event: {
        type: "message", user: "UFOUNDER", text, ts, thread_ts: opts.root ?? "1.1", channel: "C-TEST",
        ...(opts.files ? { subtype: "file_share", files: opts.files } : {}),
      } } }) });
      await vi.waitFor(() => expect(finals(envelopeId).length).toBe(before + 1));
    }

    it("answer trail: each partial Slack click records its mapped person", async () => {
      await click("db", "pg");
      const trail = repo.transitionLog.listForQitem(decisionId).filter(t => t.transitionNote?.startsWith("human-answer-recorded:"));
      expect(trail).toEqual([expect.objectContaining({ actorSession: human,
        identityProvenance: "gateway:slack:v1", identityPrincipal: registry.entities[0]!.entityId })]);
      expect(repliesToSeat()).toEqual([]);
    });

    it("answer trail: a completed Slack reply exposes the mapped person's provenance", async () => {
      await click("db", "pg");
      await click("ship", "yes");
      expect(repo.answersForAsk(decisionId)).toEqual([expect.objectContaining({ by: human,
        recordedIdentity: { provenance: "gateway:slack:v1", principal: registry.entities[0]!.entityId } })]);
      const reply = repliesToSeat()[0]!;
      const before = repo.transitionLog.listForQitem(decisionId).length;
      await click("ship", "yes");
      expect(repliesToSeat().map(row => row.qitemId)).toEqual([reply.qitemId]);
      expect(repo.transitionLog.listForQitem(decisionId)).toHaveLength(before);
    });

    it("answer trail: a typed Slack answer uses the same mapped person on its reply", async () => {
      await typeReply("Use Postgres and ship this week");
      expect(repo.answersForAsk(decisionId)).toEqual([expect.objectContaining({ by: human,
        recordedIdentity: { provenance: "gateway:slack:v1", principal: registry.entities[0]!.entityId } })]);
    });

    const closes = () => repo.transitionLog.listForQitem(decisionId).filter((t) => t.ownerNotificationKind === "human-decision-resolved");

    it("answer trail: a typed Slack answer's close records the mapped person", async () => {
      await typeReply("Use Postgres and ship this week");
      expect(repo.getById(decisionId)?.state).toBe("done");
      expect(closes()).toEqual([expect.objectContaining({ actorSession: human,
        identityProvenance: "gateway:slack:v1", identityPrincipal: registry.entities[0]!.entityId })]);
    });

    it("answer trail: a completed Slack click set's close records the mapped person", async () => {
      await click("db", "pg");
      await click("ship", "yes");
      expect(repo.getById(decisionId)?.state).toBe("done");
      expect(closes()).toEqual([expect.objectContaining({ actorSession: human,
        identityProvenance: "gateway:slack:v1", identityPrincipal: registry.entities[0]!.entityId })]);
    });

    it("posts the buttons, records each click, and resolves back to the seat once every question is answered", async () => {
      expect(JSON.stringify(posts[0]?.blocks)).toContain("or-opt:pg");

      await click("db", "sqlite");
      await click("db", "pg"); // the human changes their mind before finishing
      expect(repo.getById(decisionId)).toMatchObject({ state: "pending", humanAnswers: { db: "pg" } });
      expect(repliesToSeat()).toEqual([]);

      await click("ship", "yes");
      expect(repo.getById(decisionId)).toMatchObject({ state: "done", humanAnswers: { db: "pg", ship: "yes" } });
      const [answer] = repliesToSeat();
      expect(answer?.sourceSession).toBe(human);
      expect(answer?.tags).toEqual(expect.arrayContaining([`reply-to:${decisionId}`, "human-answer"]));
      expect(answer?.body).toContain("Which database?: Postgres");
      expect(answer?.body).toContain("Ship this week?: Yes");
    });

    it("lands exactly one reply when the final click is replayed or clicked again", async () => {
      await click("db", "pg");
      await click("ship", "no", { actionTs: "2000.1" });
      await click("ship", "no", { actionTs: "2000.1" }); // Socket Mode redelivery
      await click("ship", "yes"); // a late click after the decision resolved
      expect(repliesToSeat()).toHaveLength(1);
      expect(repo.getById(decisionId)?.humanAnswers).toEqual({ db: "pg", ship: "no" });
    });

    it("refuses a click from someone who is not a registered human", async () => {
      await click("db", "pg", { user: "USTRANGER" });
      expect(repo.getById(decisionId)?.humanAnswers).toBeNull();
    });

    it("ignores a click naming a question or option the decision does not have", async () => {
      await click("db", "mysql");
      await click("region", "eu");
      expect(repo.getById(decisionId)?.humanAnswers).toBeNull();
    });

    it("with supplemental detail, the buttons ride the root post only, and a click there answers the decision", async () => {
      const withDetail = await repo.create({ ...request, humanIntent: "decision", humanQuestions: [questions[0]!], humanDetail: "Benchmarks: Postgres 2x faster on our load." });
      const alert = (await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listHumanAlerts({})).find((q) => q.qitemId === withDetail.qitemId);
      wire.dispatcher.dispatch("post_message", human, alert);
      await vi.waitFor(() => expect(posts).toHaveLength(3));
      const [root, detail] = [posts[1]!, posts[2]!];
      expect(root.thread_ts).toBeUndefined();
      expect(JSON.stringify(root.blocks)).toContain("or-opt:pg");
      expect(detail.thread_ts).toBe("2.1");
      expect(JSON.stringify(detail.blocks)).not.toContain("or-opt:");
      expect(String(detail.text)).not.toContain("Which database?");

      await click("db", "pg", { root: "2.1" });
      expect(repo.getById(withDetail.qitemId)).toMatchObject({ state: "done", humanAnswers: { db: "pg" } });
      expect(repo.getById(decisionId)?.humanAnswers).toBeNull();
    });

    it("confirms each click in the decision's thread, naming what is still unanswered", async () => {
      await click("db", "pg");
      await vi.waitFor(() => expect(threadAcks()).toHaveLength(1));
      expect(threadAcks()[0]).toBe("Recorded: Which database?: Postgres. Still to answer: Ship this week?");
      await click("ship", "yes");
      await vi.waitFor(() => expect(threadAcks()).toHaveLength(2));
      expect(threadAcks()[1]).toBe("All answered, sent back: Which database?: Postgres; Ship this week?: Yes");
    });

    it("redacts secret-like question and option text in the click confirmations, as the question post does", async () => {
      const secretQuestions = [
        { id: "tok", question: "Rotate xoxb-LEAK-question?", options: [{ id: "a", label: "Use xoxb-LEAK-option" }, { id: "b", label: "Skip" }] },
        { id: "ship", question: "Ship this week?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] },
      ];
      const secret = await repo.create({ ...request, humanIntent: "decision", humanQuestions: secretQuestions });
      const alert = async () => (await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listHumanAlerts({})).find((q) => q.qitemId === secret.qitemId);
      wire.dispatcher.dispatch("post_message", human, await alert());
      await vi.waitFor(async () => expect(await alert()).toBeUndefined()); // posted and its thread mapped
      const acks = () => posts.filter((p) => p.thread_ts === "2.1").map((p) => String(p.text));

      await click("tok", "a", { root: "2.1" });
      await click("ship", "yes", { root: "2.1" });
      await vi.waitFor(() => expect(acks()).toHaveLength(2));
      expect(acks().join("\n")).not.toContain("xoxb-LEAK");
      expect(acks()[1]).toContain("[redacted-secret]");
    });

    it("recovers a failed hand-back without another click: the dead-letter retry lands it", async () => {
      const create = repo.create.bind(repo);
      vi.spyOn(repo, "create").mockImplementationOnce(async () => { throw new Error("database is locked"); }).mockImplementation(create);
      await click("db", "pg");
      expect(await click("ship", "yes")).toMatchObject({ status: "handler-failed" });
      await vi.waitFor(() => expect(repo.getById(decisionId)?.state).toBe("done"));
      expect(repliesToSeat()).toHaveLength(1);
    });

    it("does not report success when the resolve does not apply", async () => {
      resolveOverride = async () => "not-applicable";
      await click("db", "pg");
      expect(await click("ship", "yes")).toMatchObject({ status: "refused", reason: "resolve-not-applicable" });
      expect(threadAcks().some((t) => t.startsWith("All answered"))).toBe(false);
    });

    // A refused or unrecorded click is answered in the thread, once per click (0.6.9).
    it("tells an unregistered sender in the thread who may answer, and records nothing", async () => {
      expect(await click("db", "pg", { user: "USTRANGER" })).toMatchObject({ status: "refused", reason: "unregistered" });
      await vi.waitFor(() => expect(threadAcks()).toEqual([CLICK_REPLIES.unregistered]));
      expect(repo.getById(decisionId)?.humanAnswers).toBeNull();
    });

    it("says a decision is no longer waiting for answers, once, and never answers Slack's redelivery of a click it already handled", async () => {
      await click("db", "pg");
      await click("ship", "no", { actionTs: "2000.1" });
      await vi.waitFor(() => expect(threadAcks()).toHaveLength(2)); // Recorded …, All answered …
      await click("ship", "no", { actionTs: "2000.1" }); // Socket Mode redelivery of the final click
      await click("ship", "yes", { actionTs: "2001.1" }); // a real late click
      await click("ship", "yes", { actionTs: "2001.1" }); // and its redelivery
      await vi.waitFor(() => expect(threadAcks()).toHaveLength(3));
      expect(threadAcks()[2]).toContain("Already answered; the original answer went to author@rig as ");
      expect(threadAcks().filter((t) => t.startsWith("Already answered"))).toHaveLength(1);
      expect(repliesToSeat()).toHaveLength(1);
    });

    it("a late click on a decision made on the person's behalf names who decided it, under which mode, and what", async () => {
      repo.db.prepare("UPDATE queue_items SET delegated_decision = ? WHERE qitem_id = ?").run(JSON.stringify({ applicationId: "a-1", modeName: "asleep",
        decisionRoom: { words: "database choices", exclusions: [] }, decidedBy: "builder@rig", decidedAt: "2026-10-21T02:00:00.000Z", reason: "recommended", reversible: false,
        choices: [{ questionId: "db", question: "Which database?", options: [{ id: "pg", label: "Postgres" }], chosen: "pg" },
          { questionId: "ship", question: "Ship this week?", options: [{ id: "yes", label: "Yes" }], chosen: "yes" }] }), decisionId);
      await repo.update({ qitemId: decisionId, actorSession: "builder@rig", state: "done", closureReason: "no-follow-on" } as never);
      await click("db", "mysql");
      await vi.waitFor(() => expect(threadAcks()).toHaveLength(1));
      expect(threadAcks()[0]).toBe("This was decided on your behalf by builder@rig under asleep: Postgres, Yes (it can't be undone). "
        + "Your click wasn't recorded; it's listed in that mode's account.");
      expect(repo.getById(decisionId)?.humanAnswers).toBeNull();
    });

    it("the reply naming a decision made for the person goes through the same escaping and redaction as other replies", async () => {
      repo.db.prepare("UPDATE queue_items SET delegated_decision = ? WHERE qitem_id = ?").run(JSON.stringify({ applicationId: "a-1", modeName: "asleep <!channel>",
        decisionRoom: { words: "database choices", exclusions: [] }, decidedBy: "builder@rig", decidedAt: "2026-10-21T02:00:00.000Z", reason: "recommended", reversible: true,
        choices: [{ questionId: "db", question: "Which database?", options: [{ id: "pg", label: "Notify <!here>" }], chosen: "pg" },
          { questionId: "ship", question: "Ship this week?", options: [{ id: "yes", label: "Use xoxb-LEAK-label" }], chosen: "yes" }] }), decisionId);
      await repo.update({ qitemId: decisionId, actorSession: "builder@rig", state: "done", closureReason: "no-follow-on" } as never);
      await click("db", "mysql");
      await vi.waitFor(() => expect(threadAcks()).toHaveLength(1));
      expect(threadAcks()[0]).toContain("under asleep &lt;!channel&gt;: Notify &lt;!here&gt;, ");
      expect(threadAcks()[0]).toContain("[redacted-secret]");
      expect(threadAcks()[0]).not.toMatch(/<!here>|<!channel>|xoxb-LEAK/);
    });

    it("tells the person when a button no longer matches the decision, or its message can't be matched", async () => {
      await click("db", "mysql");
      await vi.waitFor(() => expect(threadAcks()).toEqual([CLICK_REPLIES.stale]));
      await click("db", "pg", { root: "9.9" }); // a message with no decision mapped to it
      await vi.waitFor(() => expect(posts.filter((p) => p.thread_ts === "9.9").map((p) => String(p.text))).toEqual([CLICK_REPLIES.unmapped]));
      expect(repo.getById(decisionId)?.humanAnswers).toBeNull();
    });

    it("still replies to Slack's redelivery of a click whose first reply failed to post", async () => {
      failThreadPosts = 1;
      await click("db", "pg", { user: "USTRANGER", actionTs: "2100.1" });
      expect(threadAcks()).toEqual([]);
      await click("db", "pg", { user: "USTRANGER", actionTs: "2100.1" }); // Socket Mode redelivery
      await vi.waitFor(() => expect(threadAcks()).toEqual([CLICK_REPLIES.unregistered]));
      await click("db", "pg", { user: "USTRANGER", actionTs: "2100.1" }); // and once posted, never again
      expect(threadAcks()).toEqual([CLICK_REPLIES.unregistered]);
    });

    it("tells the person their answer is recorded when Slack redelivers the closing click whose confirmation failed", async () => {
      await click("db", "pg");
      expect(threadAcks()).toHaveLength(1); // Recorded …
      failThreadPosts = 1; // the final click's "All answered" doesn't post
      await click("ship", "yes", { actionTs: "2200.1" });
      expect(repo.getById(decisionId)).toMatchObject({ state: "done", humanAnswers: { db: "pg", ship: "yes" } });
      expect(threadAcks()).toHaveLength(1);
      await click("ship", "yes", { actionTs: "2200.1" }); // Socket Mode redelivery of that click
      await vi.waitFor(() => expect(threadAcks()).toHaveLength(2));
      expect(threadAcks()[1]).toContain("Already answered; the original answer went to author@rig as ");
      await click("ship", "yes", { actionTs: "2200.1" }); // and once posted, never again
      expect(threadAcks()).toHaveLength(2);
      expect(repliesToSeat()).toHaveLength(1);
    });

    it("replies once to a click across a wire restart inside the reply's rate-limit wait", async () => {
      const strangerClick = (actionTs: string) => JSON.stringify({ envelope_id: `e-${actionTs}`, type: "interactive", payload: {
        type: "block_actions", user: { id: "USTRANGER" }, channel: { id: "C-TEST" },
        container: { type: "message", message_ts: "1.1", channel_id: "C-TEST" }, message: { ts: "1.1" },
        actions: [{ type: "button", block_id: "or-q:db", action_id: "or-opt:pg", value: "pg", action_ts: actionTs }],
      } });
      rateLimitThreadPosts = 1;
      socket.onmessage?.({ data: strangerClick("2300.1") });
      await vi.waitFor(() => expect(rateLimited, "the reply hit the 429 and is waiting").toBe(1));
      // The restart: stop this run inside the wait, start the next, and Slack redelivers the click to it.
      wire.stop();
      const restarted = buildSlackGatewayWire(wireOpts);
      stops.push(() => restarted.stop()); restarted.startServices?.();
      await vi.waitFor(() => expect(sockets).toHaveLength(2));
      sockets[1]!.onopen?.();
      sockets[1]!.onmessage?.({ data: strangerClick("2300.1") });
      await vi.waitFor(() => expect(threadAcks()).toEqual([CLICK_REPLIES.unregistered]));
      await new Promise((resolve) => setTimeout(resolve, 1_300)); // the stopped run's old retry window
      expect(threadAcks(), "the stopped run never posts its retry").toEqual([CLICK_REPLIES.unregistered]);
    });

    it("says the answers were sent back when the decision itself didn't close", async () => {
      resolveOverride = async () => "not-applicable";
      await click("db", "pg");
      await click("ship", "yes");
      await vi.waitFor(() => expect(threadAcks()).toContain(CLICK_REPLIES.notClosed));
    });

    it("still confirms a hand-back that the dead-letter retry lands", async () => {
      const create = repo.create.bind(repo);
      vi.spyOn(repo, "create").mockImplementationOnce(async () => { throw new Error("database is locked"); }).mockImplementation(create);
      await click("db", "pg");
      await click("ship", "yes");
      await vi.waitFor(() => expect(threadAcks().some((t) => t.startsWith("All answered"))).toBe(true));
      expect(threadAcks().filter((t) => t.startsWith("Your answers are recorded, but handing them back failed"))).toHaveLength(1);
    });

    it("keeps a single-question typed correction on the decision before notifying its subscribers (#1037)", async () => {
      const { id, root } = await postDecision([questions[1]!]);
      const text = "Not yet — change X first.\nThen ask again.";
      const observed: unknown[] = [];
      const unsubscribe = bus.subscribe((event) => {
        if (event.type === "queue.updated" && event.qitemId === id && event.toState === "done") {
          observed.push(repo.getById(id)?.humanAnswers);
        }
      });
      stops.push(unsubscribe);
      await typeReply(text, { root });
      const item = repo.getById(id)!;
      expect(item).toMatchObject({ state: "done", closureReason: "no-follow-on", humanAnswers: { ship: typedReply(text, 0) } });
      expect(formatHumanAnswers(item.humanQuestions!, item.humanAnswers!)).toEqual([
        `Whole typed reply, automatically placed under first unanswered question "Ship this week?"; 0 questions left unanswered: ${text}`,
      ]);
      expect(observed).toEqual([{ ship: typedReply(text, 0) }]);
      expect(repliesToSeat()[0]?.body).toContain(text);
    });

    it("records a multi-question typed reply only for the first unanswered question, including after replay", async () => {
      const text = "Neither — use DuckDB";
      await typeReply(text);
      await typeReply(text); // Socket Mode redelivery must not fill the next question.
      const item = repo.getById(decisionId)!;
      expect(item).toMatchObject({ state: "done", humanAnswers: { db: typedReply(text, 1) } });
      expect(unansweredQuestions(item.humanQuestions!, item.humanAnswers!)).toEqual([questions[1]]);
      expect(formatHumanAnswers(item.humanQuestions!, item.humanAnswers!)).toEqual([
        `Whole typed reply, automatically placed under first unanswered question "Which database?"; 1 question left unanswered: ${text}`,
      ]);
      expect(repo.transitionLog.listForQitem(decisionId).at(-1)?.transitionNote).toBe(
        'direct human reply received; Whole typed reply, automatically placed under first unanswered question "Which database?"; 1 question left unanswered',
      );
      expect(repliesToSeat()).toHaveLength(1);
      expect(repliesToSeat()[0]?.body).toContain(text);
      expect(repliesToSeat()[0]?.body).toContain("Read the person's words; closing the decision does not mean approval.");
    });

    it("#2299 recognizes an old-footer answer replay after the ask closes, but not a different event", async () => {
      const text = "Not yet, revise the plan.";
      await typeReply(text, { ts: "3001.1" });
      const answer = repliesToSeat()[0]!;
      const oldBody = answer.body.replace("\nRead the person's words; closing the decision does not mean approval.", "");
      repo.db.prepare("UPDATE queue_items SET body = ? WHERE qitem_id = ?").run(oldBody, answer.qitemId);
      rmSync(join(home, "state", "slack-inbound-seen.jsonl"), { force: true });
      await typeReply(text, { ts: "3001.1" });
      expect(repliesToSeat()).toHaveLength(1);
      expect(repliesToSeat()[0]!.body).toBe(oldBody);
      await typeReply("A different follow-up.", { ts: "3002.1" });
      expect(repliesToSeat()).toHaveLength(2);
      expect(repliesToSeat().some((row) => row.body.includes("A different follow-up."))).toBe(true);
    });

    it("preserves a previous button answer when the remaining question gets a typed reply", async () => {
      await click("db", "pg");
      const text = "Not this week — wait for the migration.";
      await typeReply(text);
      expect(repo.getById(decisionId)).toMatchObject({ state: "done", humanAnswers: { db: "pg", ship: typedReply(text, 0) } });
      expect(repliesToSeat()).toHaveLength(1);
    });

    it("distinguishes a typed option id from a clicked choice on the HTTP row and in its formatter", async () => {
      const collision = [{ id: "approval", question: "May we publish?", options: [
        { id: "later", label: "Approve publication now" }, { id: "stop", label: "Decline" },
      ] }];
      const { id, root } = await postDecision(collision);
      await typeReply("later", { root });
      const app = new Hono();
      app.use("*", async (c, next) => { (c.set as (k: string, v: unknown) => void)("queueRepo", repo); await next(); });
      app.route("/api/queue", queueRoutes());
      const response = await app.request(`/api/queue/${id}`);
      expect(response.status).toBe(200);
      const row = await response.json();
      expect(row.humanAnswers).toEqual({ approval: typedReply("later", 0) });
      const formatted = formatHumanAnswers(row.humanQuestions, row.humanAnswers);
      expect(formatted).toEqual([
        'Whole typed reply, automatically placed under first unanswered question "May we publish?"; 0 questions left unanswered: later',
      ]);
      expect(formatted.join("\n")).not.toContain("Approve publication now");
      expect(repliesToSeat()[0]?.body).toContain("later");

      const clicked = await postDecision(collision);
      await click("approval", "later", { root: clicked.root });
      const clickedRow = repo.getById(clicked.id)!;
      expect(clickedRow.humanAnswers).toEqual({ approval: "later" });
      expect(formatHumanAnswers(clickedRow.humanQuestions!, clickedRow.humanAnswers!)).toEqual(["May we publish?: Approve publication now"]);
    });

    it("keeps plain-decision text replies on their existing path", async () => {
      const { id, root } = await postDecision();
      await typeReply("Not yet, change X first", { root });
      expect(repo.getById(id)).toMatchObject({ state: "done", humanAnswers: null });
      expect(repo.transitionLog.listForQitem(id).at(-1)).toMatchObject({
        transitionNote: "direct human reply received", ownerNotificationKind: "human-decision-resolved",
      });
      expect(repliesToSeat()[0]?.body).toContain("Not yet, change X first");
    });

    it("does not store the file-only marker as an answer", async () => {
      // The inert file has no download URL; transfer failure is separately retained in the reply row.
      await typeReply("", { files: [{ id: "F1", name: "feedback.txt" }] });
      expect(repo.getById(decisionId)).toMatchObject({ state: "done", humanAnswers: null });
      expect(repliesToSeat()).toHaveLength(1);
      expect(repliesToSeat()[0]?.body).toContain("feedback.txt");
    });

    it("rolls back the typed answer with a failed close, then records it once on retry", async () => {
      const realAppend = repo.transitionLog.append.bind(repo.transitionLog);
      const append = vi.spyOn(repo.transitionLog, "append").mockImplementation((input) => {
        if (input.qitemId === decisionId && input.state === "done") throw new Error("injected close failure");
        return realAppend(input);
      });
      const resolver = makeHumanReplyResolver(repo, new MissionControlWriteContract({
        db, eventBus: bus, queueRepo: repo, actionLog: new MissionControlActionLog(db),
      }));
      const input = { qitemId: decisionId, actorSession: human, decision: "Neither — use DuckDB" };
      await expect(resolver(input)).rejects.toThrow("injected close failure");
      expect(repo.getById(decisionId)).toMatchObject({ state: "pending", humanAnswers: null });
      append.mockRestore();
      expect(await resolver(input)).toBe("resolved");
      expect(await resolver(input)).toBe("already-resolved");
      expect(repo.getById(decisionId)?.humanAnswers).toEqual({ db: typedReply(input.decision, 1) });
    });
  });
});

describe("the reply to a click that wasn't recorded", () => {
  it("names a closed decision, someone else's decision, a stale button, or an unavailable answer", () => {
    expect(clickNotRecordedReply("state-done")).toBe(CLICK_REPLIES.closed);
    expect(clickNotRecordedReply("state-failed")).toBe(CLICK_REPLIES.closed);
    expect(clickNotRecordedReply("not-the-asked-human")).toBe(CLICK_REPLIES.someoneElse);
    expect(clickNotRecordedReply("unknown-option")).toBe(CLICK_REPLIES.stale);
    expect(clickNotRecordedReply("no-questions")).toBe(CLICK_REPLIES.stale);
    expect(clickNotRecordedReply("schema")).toBe(CLICK_REPLIES.unavailable);
  });
});

describe("a click reply with nothing to post it", () => {
  it("records no reply when no bot token can post one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "click-no-bot-"));
    try {
      const seen = new SeenStore(join(dir, "seen.jsonl"));
      const router = new InboundRouter({
        queue: { createQitem: async () => "qitem-x" }, seen, deadLetter: new DeadLetterStore(join(dir, "dead.jsonl")),
        destination: "operator-agent@kernel", resolveSender: () => ({ admitted: false, teaching: "not registered" }),
      });
      const strangerClick = { type: "block_actions", user: { id: "USTRANGER" }, channel: { id: "C1" },
        container: { message_ts: "1.1" }, message: { ts: "1.1" },
        actions: [{ block_id: "or-q:db", action_id: "or-opt:pg", action_ts: "5.5" }] };
      expect(await router.routeAction(strangerClick)).toMatchObject({ status: "refused", reason: "unregistered" });
      expect([...seen.load()].some((id) => id.startsWith("click-reply:"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// C8: what a settled card names, in question order: a clicked option's label (its id if the label is gone), null for a
// typed reply, nothing for an unanswered question or an inherited key.
describe("chosenAnswers", () => {
  const asked = [
    { id: "db", question: "Which database?", options: [{ id: "pg", label: "Postgres" }, { id: "lite", label: "SQLite" }] },
    { id: "ship", question: "Ship this week?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] },
    { id: "constructor", question: "Owner?", options: [{ id: "me", label: "Me" }, { id: "you", label: "You" }] },
  ];
  it("labels clicks, marks a typed reply, and skips the unanswered", () => {
    const typed = { kind: "typed-reply" as const, text: "Not yet", placement: "first-unanswered" as const, unansweredCount: 1 };
    expect(chosenAnswers(asked, { ship: "yes", db: "pg" })).toEqual(["Postgres", "Yes"]);
    expect(chosenAnswers(asked, { db: "gone", ship: typed })).toEqual(["gone", null]);
    expect(chosenAnswers(asked, {})).toEqual([]);
  });
});
