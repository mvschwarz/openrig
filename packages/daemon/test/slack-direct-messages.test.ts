// #871's first step: two registered people, one Slack app, one shared rig, each in their own one-to-one DM with the app.
// Through the real wire (inbound socket, queue, thread map, reply-to choice, delivery, reconcile) against a fake Slack:
// - an answer to a person's top-level DM message posts in the main DM; a reply in a thread stays in that thread;
// - a question is its own message in the person's DM, and an unthreaded message there is never taken as its answer;
// - where a post goes comes from the conversation it belongs to (handoff, restart, redelivery), never a channel instead;
// - an uncertain or failed post is reconciled in the DM or kept undelivered, never posted twice or elsewhere;
// - an ordinary channel conversation is unchanged.
// Synthetic fixtures only.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import fs, { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { makeQueuePorts } from "../src/domain/gateway/slack/queue-access.js";
import { buildSlackGatewayWire, makeHumanReplyResolver } from "../src/domain/gateway/slack/slack-subsystem.js";
import { DIRECT_MESSAGE_UNAVAILABLE_CLASS } from "../src/domain/gateway/slack/direct-messages.js";
import type { WsLike } from "../src/domain/gateway/slack/socket-inbound.js";
import { DEFAULT_CONFIG, saveConfig, type SlackConnectorConfig } from "../src/domain/gateway/slack/config.js";
import { resolveSlackHandle } from "../src/domain/gateway/human-registry.js";
import { ThreadSeatMap } from "../src/domain/gateway/slack/thread-seat-map.js";
import { DeadLetterStore, SeenStore } from "../src/domain/gateway/slack/state-store.js";
import { formatArrivalThread } from "../src/domain/reply-to-choice.js";
import { makeThreadRouteResolver } from "../src/domain/gateway/slack/thread-routing.js";
import { InboundRouter, type SlackEvent } from "../src/domain/gateway/slack/inbound.js";
import type { FetchImpl } from "../src/domain/gateway/slack/slack-api.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const ALICE = "alice@external";
const BOB = "bob@external";
const LEAD = "lead@my-rig";
const HELPER = "helper@my-rig";
const CHANNEL = "C-TEST";
const DM: Record<string, string> = { UALICE: "DALICE01", UBOB: "DBOB01" };
const person = (entityId: string, displayName: string, handle: string) => ({
  entityId, class: "human" as const, displayName, address: `${entityId}@external`,
  connectorBindings: [{ kind: "slack" as const, connectorRef: "primary", secretsRef: "env:SLACK_BOT_TOKEN", role: "primary" as const, handle }],
  prefs: { deliveryClass: "A" as const },
});
const registry = { ok: true as const, entities: [person("alice", "Alice", "UALICE"), person("bob", "Bob", "UBOB")] };
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A Slack that keeps what was posted where, so a reconcile scan reads real history. */
class FakeSlack {
  readonly messages: Array<{ channel: string; ts: string; threadTs?: string; text: string }> = [];
  readonly posts: Array<Record<string, unknown>> = [];
  readonly opened: string[] = [];
  /** The channels history was read in (a reconcile scan, or settlement's read), in order. */
  readonly scans: string[] = [];
  /** Slack user id → the error conversations.open answers with. */
  readonly dmRefused = new Map<string, string>();
  /** How the next post is answered: posted, posted with an unreadable answer, or refused. */
  postOutcome: (body: Record<string, unknown>) => "ok" | "unreadable" | { error: string; status?: number } = () => "ok";
  /** A call Slack hasn't answered yet: it's answered when the returned promise settles. */
  hold: (method: string, body: Record<string, unknown>) => Promise<void> | undefined = () => undefined;
  private n = 0;
  readonly fetchImpl: FetchImpl = async (url, init) => {
    const u = new URL(url);
    const method = u.pathname.replace(/^\/api\//, "");
    if (method === "apps.connections.open") return reply({ ok: true, url: "wss://fake-slack/ws" });
    if (method === "conversations.open") {
      const users = String((JSON.parse(String(init?.body)) as { users?: unknown }).users);
      this.opened.push(users);
      const held = this.hold(method, { users });
      if (held) await held;
      const refused = this.dmRefused.get(users);
      return reply(refused ? { ok: false, error: refused } : { ok: true, channel: { id: DM[users] } });
    }
    if (method === "conversations.history" || method === "conversations.replies") {
      const channel = u.searchParams.get("channel");
      const ts = u.searchParams.get("ts");
      this.scans.push(String(channel));
      const found = this.messages.filter((m) => m.channel === channel
        && (method === "conversations.history" ? !m.threadTs : m.ts === ts || m.threadTs === ts));
      return reply({ ok: true, messages: found.map((m) => ({ ts: m.ts, text: m.text })), has_more: false });
    }
    if (method === "chat.postMessage") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      this.posts.push(body);
      const held = this.hold(method, body);
      if (held) await held;
      const outcome = this.postOutcome(body);
      if (typeof outcome === "object") return reply({ ok: false, error: outcome.error }, outcome.status ?? 200);
      const ts = `${1000 + ++this.n}.000100`;
      this.messages.push({ channel: String(body.channel), ts, ...(body.thread_ts ? { threadTs: String(body.thread_ts) } : {}), text: String(body.text ?? "") });
      if (outcome === "unreadable") return new Response("{not json", { status: 200, headers: { "content-type": "application/json" } });
      return reply({ ok: true, ts, channel: body.channel, message: { ts, text: body.text, ...(body.thread_ts ? { thread_ts: body.thread_ts } : {}) } });
    }
    if (method === "chat.update") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return reply({ ok: true, ts: body.ts, channel: body.channel });
    }
    return reply({ ok: true });
  };
  /** The posts whose text carries this subject, in order. */
  postsOf(subject: string): Array<Record<string, unknown>> {
    return this.posts.filter((p) => String(p.text ?? "").includes(subject));
  }
}

describe("Slack DMs: two people, one app, one shared rig (#871)", () => {
  let home: string;
  let db: ReturnType<typeof createAllMigrationsTestDb>;
  let bus: EventBus;
  let repo: QueueRepository;
  let slack: FakeSlack;
  let wire: ReturnType<typeof buildSlackGatewayWire> | undefined;
  let sockets: WsLike[];
  let envelopes = 0;
  /** What the gateway logged, across restarts. */
  let logs: string[] = [];
  const stops: Array<() => void> = [];
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "slack-dm-"));
    db = createAllMigrationsTestDb();
    bus = new EventBus(db);
    repo = new QueueRepository(db, bus, { loadHumanRegistry: () => registry });
    slack = new FakeSlack();
    wire = undefined;
    logs = [];
  });
  afterEach(() => { for (const stop of stops.splice(0)) stop(); db.close(); rmSync(home, { recursive: true, force: true }); });

  /** Build (or rebuild, as a daemon restart does) the wire on this home and database. */
  async function start(extra: Partial<SlackConnectorConfig> = {}, opts: { inbound?: boolean } = {}): Promise<void> {
    const inbound = opts.inbound !== false;
    const secrets = join(home, "fake.env");
    writeFileSync(secrets, `SLACK_BOT_TOKEN=xoxb-EXAMPLE-fake\n${inbound ? "SLACK_APP_TOKEN=xapp-EXAMPLE-fake\n" : ""}`);
    saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: CHANNEL, secretsEnvFile: secrets, inboundDestination: LEAD,
      minimumLevelThatInterrupts: "NOTICE", ...extra }, home);
    wire?.stop();
    sockets = [];
    const contract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo: repo, actionLog: new MissionControlActionLog(db) });
    const built = buildSlackGatewayWire({
      home, queueRepo: repo, registry: { loadHumanRegistry: () => registry, resolveSlackHandle },
      resolveHumanReply: makeHumanReplyResolver(repo, contract),
      outboundIntervalMs: 3_600_000,
      inboundMaxConnects: 1,
      wsFactory: () => { const ws: WsLike = { send: () => {}, close: () => {}, onopen: null, onmessage: null, onclose: null, onerror: null }; sockets.push(ws); return ws; },
      fetchImpl: slack.fetchImpl,
      log: (m) => logs.push(m),
    });
    wire = built;
    stops.push(() => built.stop());
    built.startServices?.();
    if (inbound) {
      await vi.waitFor(() => expect(sockets).toHaveLength(1));
      sockets[0]!.onopen?.();
    }
  }

  const itemsFrom = (source: string) =>
    (db.prepare("SELECT COUNT(*) AS n FROM queue_items WHERE source_session = ?").get(source) as { n: number }).n;
  const inboundId = (channel: string, ts: string) =>
    `qitem-slack-inbound-${createHash("sha256").update(`${channel}:${ts}`).digest("hex").slice(0, 20)}`;
  /** A person writes in Slack: in their DM (a `D` channel) or a channel, top level or in a thread. */
  function say(user: string, channel: string, ts: string, text: string, threadTs?: string): void {
    sockets.at(-1)!.onmessage?.({ data: JSON.stringify({ envelope_id: `e-${++envelopes}`, type: "events_api", payload: { event: {
      type: "message", ...(channel.startsWith("D") ? { channel_type: "im" } : {}), user, text, ts, channel, ...(threadTs ? { thread_ts: threadTs } : {}),
    } } }) });
  }
  /** The person's message is fully handled: its item exists, a top-level message's root is minted, and the event is marked
   *  seen (the last step), so a follow-up in its thread finds the root. */
  async function landed(channel: string, ts: string) {
    await vi.waitFor(() => expect(new SeenStore(join(home, "state", "slack-inbound-seen.jsonl")).load().has(`${channel}:${ts}`)).toBe(true));
    return repo.getById(inboundId(channel, ts))!;
  }
  /** The person's messages kept for the retry of retained messages (a failed landing). */
  const deadLetters = () => new DeadLetterStore<SlackEvent>(join(home, "state", "slack-inbound-deadletter.jsonl")).readAll();
  /** What the outbound driver does for one item: dispatch its pending post. */
  async function dispatch(qitemId: string): Promise<void> {
    const alert = (await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listHumanAlerts({})).find((q) => q.qitemId === qitemId);
    expect(alert).toBeDefined();
    expect(wire!.dispatcher.dispatch("post_message", String(alert!.destinationSession), alert)).toMatchObject({ ok: true });
  }
  async function deliver(qitemId: string, subject: string): Promise<Record<string, unknown>> {
    await dispatch(qitemId);
    await vi.waitFor(() => expect(repo.getById(qitemId)?.deliveryOutcome).toBe("posted"));
    return slack.postsOf(subject).at(-1)!;
  }
  /** The seat's answer to an item, as the answer command printed on the person's item writes it. */
  const answer = (replyTo: string, summary: string, source = LEAD, destination = ALICE) =>
    repo.create({ sourceSession: source, destinationSession: destination, humanIntent: "update", summary, body: `${summary}.`,
      evidenceRef: "/proof/answer.md", replyTo, nudge: false });
  const ask = (summary: string, destination: string) =>
    repo.create({ sourceSession: LEAD, destinationSession: destination, humanIntent: "decision", humanAlert: true, summary,
      body: `${summary}?`, evidenceRef: "/proof/ask.md", nudge: false });
  const park = (qitemId: string, summary: string, actor = LEAD, on = ALICE) =>
    repo.update({ qitemId, actorSession: actor, state: "blocked", blockedOn: on, summary, evidenceRef: "/proof/ask.md", transitionNote: "asked the person" });

  describe("replies", () => {
    it("two people each get the answer to their top-level DM in their own main DM, not in a thread, and nothing posts to the channel", async () => {
      await start();
      say("UALICE", DM.UALICE!, "100.000001", "Can you check the deploy?");
      say("UBOB", DM.UBOB!, "100.000002", "Is the report ready?");
      const fromAlice = await landed(DM.UALICE!, "100.000001");
      const fromBob = await landed(DM.UBOB!, "100.000002");
      // The existing selected agent route: both DMs reach the inbound destination, each from its own person.
      expect(fromAlice).toMatchObject({ sourceSession: ALICE, destinationSession: LEAD });
      expect(fromBob).toMatchObject({ sourceSession: BOB, destinationSession: LEAD });

      const toBob = await answer(fromBob.qitemId, "Report is ready", LEAD, BOB);
      const toAlice = await answer(fromAlice.qitemId, "Deploy is healthy");
      const bobPost = await deliver(toBob.qitemId, "Report is ready");
      const alicePost = await deliver(toAlice.qitemId, "Deploy is healthy");
      expect(alicePost).toMatchObject({ channel: DM.UALICE });
      expect(alicePost.thread_ts).toBeUndefined();
      expect(bobPost).toMatchObject({ channel: DM.UBOB });
      expect(bobPost.thread_ts).toBeUndefined();
      // The person sees which agent answers: the sender line names the seat.
      expect(String(alicePost.text)).toContain(`From ${LEAD}`);
      expect(slack.posts.filter((p) => p.channel === CHANNEL)).toEqual([]);
      // --verify says it went to the main DM, not into the message's thread.
      expect(repo.getById(toAlice.qitemId)?.replyToFallback).toMatch(/^direct-message \(in the person's DM/);
      // A reply to a conversation already in a DM opens no DM: it posts in the conversation's own channel.
      expect(slack.opened).toEqual([]);
    });

    it("an explicit thread stays a thread: under the person's message, and under the agent's own main-DM answer", async () => {
      await start();
      say("UALICE", DM.UALICE!, "100.000001", "Can you check the deploy?");
      const first = await landed(DM.UALICE!, "100.000001");
      say("UALICE", DM.UALICE!, "100.000005", "Also the logs, please", "100.000001");
      const inThread = await landed(DM.UALICE!, "100.000005");
      expect(inThread.replyTo).toBe(first.qitemId);
      const threadAnswer = await answer(inThread.qitemId, "Logs are clean");
      expect(await deliver(threadAnswer.qitemId, "Logs are clean")).toMatchObject({ channel: DM.UALICE, thread_ts: "100.000001" });
      expect(repo.getById(threadAnswer.qitemId)?.replyToFallback).toBeNull();

      const main = await answer(first.qitemId, "Deploy is healthy");
      const mainPost = await deliver(main.qitemId, "Deploy is healthy");
      expect(mainPost.thread_ts).toBeUndefined();
      const mainTs = slack.messages.find((m) => m.text.includes("Deploy is healthy"))!.ts;
      say("UALICE", DM.UALICE!, "100.000009", "Thanks, and the database?", mainTs);
      const underAnswer = await landed(DM.UALICE!, "100.000009");
      expect(underAnswer).toMatchObject({ destinationSession: LEAD, replyTo: main.qitemId });
      const followUp = await answer(underAnswer.qitemId, "Database is fine");
      expect(await deliver(followUp.qitemId, "Database is fine")).toMatchObject({ channel: DM.UALICE, thread_ts: mainTs });
      expect(slack.posts.filter((p) => p.channel === CHANNEL)).toEqual([]);
    });
  });

  describe("questions", () => {
    it("with direct messages on, a fresh question to each person is its own message in their DM; the DM opens once a run", async () => {
      await start({ directMessages: "on" });
      const forAlice = await ask("Ship the fix", ALICE);
      const forBob = await ask("Approve the budget", BOB);
      const alicePost = await deliver(forAlice.qitemId, "Ship the fix");
      const bobPost = await deliver(forBob.qitemId, "Approve the budget");
      expect(alicePost).toMatchObject({ channel: DM.UALICE });
      expect(alicePost.thread_ts).toBeUndefined();
      expect(bobPost).toMatchObject({ channel: DM.UBOB });
      expect(bobPost.thread_ts).toBeUndefined();
      // Identifiable: its own subject, the asking seat, and how to answer it.
      expect(String(alicePost.text)).toContain(`From ${LEAD}`);
      expect(String(alicePost.text)).toContain("Ship the fix");
      const again = await ask("Merge the docs", ALICE);
      expect(await deliver(again.qitemId, "Merge the docs")).toMatchObject({ channel: DM.UALICE });
      expect(slack.opened).toEqual(["UALICE", "UBOB"]);
      expect(slack.posts.filter((p) => p.channel === CHANNEL)).toEqual([]);
    });

    it("an unthreaded DM message is never taken as the answer to the latest question; a reply in the question's thread answers it", async () => {
      await start({ directMessages: "on" });
      const forAlice = await ask("Ship the fix", ALICE);
      const forBob = await ask("Approve the budget", BOB);
      await deliver(forAlice.qitemId, "Ship the fix");
      await deliver(forBob.qitemId, "Approve the budget");
      const aliceQuestionTs = slack.messages.find((m) => m.text.includes("Ship the fix"))!.ts;
      const bobQuestionTs = slack.messages.find((m) => m.text.includes("Approve the budget"))!.ts;

      say("UALICE", DM.UALICE!, "5000.000001", "yes");
      const unthreaded = await landed(DM.UALICE!, "5000.000001");
      expect(unthreaded).toMatchObject({ destinationSession: LEAD, replyTo: null });
      expect(repo.getById(forAlice.qitemId)?.state).toBe("pending");

      say("UBOB", DM.UBOB!, "5000.000002", "approved", bobQuestionTs);
      await vi.waitFor(() => expect(repo.getById(forBob.qitemId)?.state).toBe("done"));
      expect(repo.getById(forAlice.qitemId)?.state).toBe("pending");
      say("UALICE", DM.UALICE!, "5000.000003", "yes, ship it", aliceQuestionTs);
      await vi.waitFor(() => expect(repo.getById(forAlice.qitemId)?.state).toBe("done"));
      expect(repo.getHumanAnswer(forAlice.qitemId, ALICE)?.sourceSession).toBe(ALICE);
      expect(repo.getHumanAnswer(forBob.qitemId, BOB)?.sourceSession).toBe(BOB);
    });

    it("a question about a DM the person sent goes to that DM as its own message, with direct messages off; its thread answers it", async () => {
      await start();
      say("UALICE", DM.UALICE!, "100.000001", "Deploy the branch");
      const message = await landed(DM.UALICE!, "100.000001");
      park(message.qitemId, "Which branch should I deploy");
      const question = await deliver(message.qitemId, "Which branch should I deploy");
      // Not into the configured channel, and not a thread invented under the person's own message.
      expect(question).toMatchObject({ channel: DM.UALICE });
      expect(question.thread_ts).toBeUndefined();
      const questionTs = slack.messages.find((m) => m.text.includes("Which branch should I deploy"))!.ts;
      expect(new ThreadSeatMap(db).resolveByThread(questionTs, DM.UALICE)?.conversationId).toBe(message.qitemId);

      say("UALICE", DM.UALICE!, "5000.000001", "main");
      await landed(DM.UALICE!, "5000.000001");
      expect(repo.getById(message.qitemId)?.state).toBe("blocked");
      say("UALICE", DM.UALICE!, "5000.000002", "the release branch", questionTs);
      await vi.waitFor(() => expect(repo.getById(message.qitemId)?.state).toBe("in-progress"));
      expect(slack.posts.filter((p) => p.channel === CHANNEL)).toEqual([]);
      expect(slack.opened).toEqual([]);
    });
  });

  describe("routing by the conversation", () => {
    it("simultaneous conversations, two of them the same person's, plus a channel one: no answer crosses", async () => {
      await start();
      say("UALICE", DM.UALICE!, "100.000001", "First topic");
      say("UALICE", DM.UALICE!, "100.000002", "Second topic");
      say("UBOB", DM.UBOB!, "100.000003", "Bob's topic");
      say("UALICE", CHANNEL, "100.000004", "Channel topic");
      const [one, two, bobs, inChannel] = await Promise.all([
        landed(DM.UALICE!, "100.000001"), landed(DM.UALICE!, "100.000002"), landed(DM.UBOB!, "100.000003"), landed(CHANNEL, "100.000004"),
      ]);
      const answers = await Promise.all([
        answer(two.qitemId, "Answer two"), answer(bobs.qitemId, "Answer bob", LEAD, BOB),
        answer(inChannel.qitemId, "Answer channel"), answer(one.qitemId, "Answer one"),
      ]);
      for (const a of answers) await dispatch(a.qitemId);
      await vi.waitFor(() => { for (const a of answers) expect(repo.getById(a.qitemId)?.deliveryOutcome).toBe("posted"); });
      const at = (subject: string) => { const p = slack.postsOf(subject); expect(p).toHaveLength(1); return { channel: p[0]!.channel, thread: p[0]!.thread_ts ?? null }; };
      expect(at("Answer one")).toEqual({ channel: DM.UALICE, thread: null });
      expect(at("Answer two")).toEqual({ channel: DM.UALICE, thread: null });
      expect(at("Answer bob")).toEqual({ channel: DM.UBOB, thread: null });
      expect(at("Answer channel")).toEqual({ channel: CHANNEL, thread: "100.000004" });
    });

    it("after a handoff, the seat the work went to answers and asks in the same DM, whichever item it replies to", async () => {
      await start();
      say("UALICE", DM.UALICE!, "100.000001", "Please fix the build");
      const message = await landed(DM.UALICE!, "100.000001");
      const { created } = await repo.handoff({ qitemId: message.qitemId, fromSession: LEAD, toSession: HELPER, nudge: false });
      const toOriginal = await answer(message.qitemId, "Build fixed", HELPER);
      expect(await deliver(toOriginal.qitemId, "Build fixed")).toMatchObject({ channel: DM.UALICE });
      expect(slack.postsOf("Build fixed")[0]!.thread_ts).toBeUndefined();
      const toSuccessor = await answer(created.qitemId, "Tests pass too", HELPER);
      expect(await deliver(toSuccessor.qitemId, "Tests pass too")).toMatchObject({ channel: DM.UALICE });
      expect(String(slack.postsOf("Tests pass too")[0]!.text)).toContain(`From ${HELPER}`);
      park(created.qitemId, "Should I also bump the version", HELPER);
      const question = await deliver(created.qitemId, "Should I also bump the version");
      expect(question).toMatchObject({ channel: DM.UALICE });
      expect(question.thread_ts).toBeUndefined();
      expect(slack.posts.filter((p) => p.channel === CHANNEL)).toEqual([]);
    });

    it("a reply in a DM thread by a seat that doesn't own it posts in the main DM, never in the channel", async () => {
      await start();
      say("UALICE", DM.UALICE!, "100.000001", "Please fix the build");
      const message = await landed(DM.UALICE!, "100.000001");
      say("UALICE", DM.UALICE!, "100.000002", "It's the linter", "100.000001");
      const inThread = await landed(DM.UALICE!, "100.000002");
      const other = await answer(inThread.qitemId, "Linter fixed", HELPER);
      const post = await deliver(other.qitemId, "Linter fixed");
      expect(post).toMatchObject({ channel: DM.UALICE });
      expect(post.thread_ts).toBeUndefined();
      expect(repo.getById(other.qitemId)?.replyToFallback).toBe("root-other-seat (thread 100.000001)");
      expect(slack.posts.filter((p) => p.channel === CHANNEL)).toEqual([]);
      expect(new ThreadSeatMap(db).resolveByThread("100.000001", DM.UALICE)?.conversationId).toBe(message.qitemId);
    });

    it("Slack redelivering the same DM event makes no second item; a daemon restart between request and answer keeps the DM", async () => {
      await start();
      say("UALICE", DM.UALICE!, "100.000001", "Please fix the build");
      say("UALICE", DM.UALICE!, "100.000001", "Please fix the build");
      const message = await landed(DM.UALICE!, "100.000001");
      await new Promise((r) => setTimeout(r, 50));
      expect(itemsFrom(ALICE)).toBe(1);

      await start(); // the daemon restarts: a new wire, nothing carried in memory
      say("UALICE", DM.UALICE!, "100.000001", "Please fix the build"); // and Slack redelivers once more after it
      await new Promise((r) => setTimeout(r, 50));
      expect(itemsFrom(ALICE)).toBe(1);
      const done = await answer(message.qitemId, "Build fixed");
      const post = await deliver(done.qitemId, "Build fixed");
      expect(post).toMatchObject({ channel: DM.UALICE });
      expect(post.thread_ts).toBeUndefined();
      expect(slack.postsOf("Build fixed")).toHaveLength(1);
    });
  });

  describe("delivery", () => {
    it("a post whose result Slack didn't confirm is found in the DM after a restart and not posted again", async () => {
      await start();
      say("UALICE", DM.UALICE!, "100.000001", "Please fix the build");
      const message = await landed(DM.UALICE!, "100.000001");
      slack.postOutcome = () => "unreadable"; // it landed, but the answer couldn't be read
      const done = await answer(message.qitemId, "Build fixed");
      await dispatch(done.qitemId);
      await vi.waitFor(() => expect(repo.getById(done.qitemId)?.deliveryOutcome).toBe("transport-failed"));
      expect(slack.postsOf("Build fixed")).toHaveLength(1);

      slack.postOutcome = () => "ok";
      await start({}, { inbound: false }); // the restart replays the retained post, which reconciles in the DM
      await vi.waitFor(() => expect(repo.getById(done.qitemId)?.deliveryOutcome).toBe("posted"));
      expect(slack.postsOf("Build fixed")).toHaveLength(1);
      // Found by the scan of the main DM, where the answer went (not a thread under the person's message).
      expect(slack.postsOf("Build fixed")[0]!.thread_ts).toBeUndefined();
      expect(slack.messages.filter((m) => m.text.includes("Build fixed"))).toEqual([expect.objectContaining({ channel: DM.UALICE })]);
      expect(slack.posts.filter((p) => p.channel === CHANNEL)).toEqual([]);
    });

    it("a post Slack refuses in the DM stays undelivered with its reason, then posts once in the same DM, never in the channel", async () => {
      await start();
      say("UALICE", DM.UALICE!, "100.000001", "Please fix the build");
      const message = await landed(DM.UALICE!, "100.000001");
      slack.postOutcome = () => ({ error: "channel_not_found" });
      const done = await answer(message.qitemId, "Build fixed");
      await dispatch(done.qitemId);
      await vi.waitFor(() => expect(repo.getById(done.qitemId)?.deliveryOutcome).toBe("transport-failed"));
      expect(slack.postsOf("Build fixed").map((p) => p.channel)).toEqual([DM.UALICE]);

      slack.postOutcome = () => "ok";
      await start({}, { inbound: false });
      await vi.waitFor(() => expect(repo.getById(done.qitemId)?.deliveryOutcome).toBe("posted"));
      expect(slack.postsOf("Build fixed").map((p) => [p.channel, p.thread_ts ?? null])).toEqual([[DM.UALICE, null], [DM.UALICE, null]]);
      expect(slack.messages.filter((m) => m.text.includes("Build fixed"))).toHaveLength(1);
      expect(slack.posts.filter((p) => p.channel === CHANNEL)).toEqual([]);
    });

    it("with direct messages on, a DM that can't be opened leaves the question undelivered with why, never posted to the channel", async () => {
      slack.dmRefused.set("UBOB", "user_not_found");
      await start({ directMessages: "on" }, { inbound: false });
      const forBob = await ask("Approve the budget", BOB);
      await dispatch(forBob.qitemId);
      await vi.waitFor(() => expect(repo.getById(forBob.qitemId)?.deliveryOutcome).toBe("transport-failed"));
      expect(slack.posts).toEqual([]);
      const notes = repo.listTransitions(forBob.qitemId).map((t) => t.transitionNote ?? "");
      expect(notes.some((n) => n.includes(`class=${DIRECT_MESSAGE_UNAVAILABLE_CLASS}`) && n.includes("user_not_found"))).toBe(true);

      slack.dmRefused.clear();
      await start({ directMessages: "on" }, { inbound: false });
      await vi.waitFor(() => expect(repo.getById(forBob.qitemId)?.deliveryOutcome).toBe("posted"));
      expect(slack.posts.map((p) => p.channel)).toEqual([DM.UBOB]);
    });

    it("with direct messages on, a gateway stopped while the DM is opening posts nothing; the question is kept and posts once after the restart", async () => {
      await start({ directMessages: "on" }, { inbound: false });
      let answerOpen!: () => void;
      const openHeld = new Promise<void>((r) => { answerOpen = r; });
      slack.hold = (method) => (method === "conversations.open" ? openHeld : undefined);
      const forBob = await ask("Approve the budget", BOB);
      await dispatch(forBob.qitemId);
      await vi.waitFor(() => expect(slack.opened).toEqual(["UBOB"]));
      wire!.stop(); // a restart or disable while conversations.open is still in flight
      answerOpen();
      // The delivery saw the stop once the DM opened, and said so: only then is "nothing posted" an answer.
      await vi.waitFor(() => expect(logs.some((l) => l.includes(`slack post ${forBob.qitemId} NOT posted: the Slack gateway stopped while the DM was opening`))).toBe(true));
      expect(slack.posts).toEqual([]);
      expect(repo.getById(forBob.qitemId)?.deliveryOutcome).not.toBe("posted");

      slack.hold = () => undefined;
      await start({ directMessages: "on" }, { inbound: false });
      await vi.waitFor(() => expect(repo.getById(forBob.qitemId)?.deliveryOutcome).toBe("posted"));
      expect(slack.posts.map((p) => p.channel)).toEqual([DM.UBOB]);
    });
  });

  describe("ordinary channels are unchanged", () => {
    it.each(["off", "on"] as const)("direct messages %s: an answer to a person's channel message stays in its thread there", async (directMessages) => {
      await start({ directMessages });
      say("UALICE", CHANNEL, "100.000001", "Channel question");
      const message = await landed(CHANNEL, "100.000001");
      expect(message.tags).toContain("slack-thread-root");
      const done = await answer(message.qitemId, "Channel answer");
      expect(await deliver(done.qitemId, "Channel answer")).toMatchObject({ channel: CHANNEL, thread_ts: "100.000001" });
      expect(slack.opened).toEqual([]);
    });

    it("direct messages on: a conversation already in a channel stays there (an earlier ask's update, a question about a channel message)", async () => {
      await start();
      const forAlice = await ask("Ship the fix", ALICE);
      await deliver(forAlice.qitemId, "Ship the fix");
      const askTs = slack.messages.find((m) => m.text.includes("Ship the fix"))!.ts;
      repo.update({ qitemId: forAlice.qitemId, actorSession: ALICE, state: "done", closureReason: "no-follow-on", transitionNote: "approved" });

      await start({ directMessages: "on" });
      const update = await answer(forAlice.qitemId, "Fix shipped");
      expect(await deliver(update.qitemId, "Fix shipped")).toMatchObject({ channel: CHANNEL, thread_ts: askTs });
      say("UALICE", CHANNEL, "100.000001", "Channel question");
      const message = await landed(CHANNEL, "100.000001");
      park(message.qitemId, "Which branch for the channel");
      expect(await deliver(message.qitemId, "Which branch for the channel")).toMatchObject({ channel: CHANNEL, thread_ts: "100.000001" });
      expect(slack.opened).toEqual([]);
    });

    it("direct messages off: a fresh question still posts to the configured channel, and its thread answers it", async () => {
      await start();
      const forAlice = await ask("Ship the fix", ALICE);
      const post = await deliver(forAlice.qitemId, "Ship the fix");
      expect(post).toMatchObject({ channel: CHANNEL });
      expect(post.thread_ts).toBeUndefined();
      say("UALICE", CHANNEL, "5000.000001", "yes", slack.messages.find((m) => m.text.includes("Ship the fix"))!.ts);
      await vi.waitFor(() => expect(repo.getById(forAlice.qitemId)?.state).toBe("done"));
      expect(slack.opened).toEqual([]);
    });
  });

  describe("questions in the thread a person chose", () => {
    /** Alice writes a top-level DM, then replies in its thread; the thread reply is the item an agent asks about. */
    async function aliceThread(replies: string[]) {
      say("UALICE", DM.UALICE!, "100.000001", "Please fix the build");
      const top = await landed(DM.UALICE!, "100.000001");
      const inThread = [];
      for (const [i, text] of replies.entries()) {
        const ts = `100.00001${i}`;
        say("UALICE", DM.UALICE!, ts, text, "100.000001");
        inThread.push(await landed(DM.UALICE!, ts));
      }
      return { top, inThread };
    }

    it("a question about a reply the person wrote in a thread is posted in that thread, as its own message, and its thread reply answers it", async () => {
      await start();
      const { top, inThread: [reply] } = await aliceThread(["It's the linter"]);
      park(reply!.qitemId, "Should I turn the linter rule off");
      const question = await deliver(reply!.qitemId, "Should I turn the linter rule off");
      expect(question).toMatchObject({ channel: DM.UALICE, thread_ts: "100.000001" });
      const questionTs = slack.messages.find((m) => m.text.includes("Should I turn the linter rule off"))!.ts;
      // Its own identity: the message maps to the question's item, not to the thread's root item.
      expect(new ThreadSeatMap(db).partOf(questionTs, DM.UALICE!)).toMatchObject({ conversationId: reply!.qitemId, threadTs: "100.000001" });
      expect(new ThreadSeatMap(db).resolveByThread("100.000001", DM.UALICE)?.conversationId).toBe(top.qitemId);

      say("UALICE", DM.UALICE!, "5000.000001", "yes, but only for this file", "100.000001");
      await vi.waitFor(() => expect(repo.getById(reply!.qitemId)?.state).toBe("in-progress"));
      const answerRow = await landed(DM.UALICE!, "5000.000001");
      expect(answerRow).toMatchObject({ sourceSession: ALICE, destinationSession: LEAD, replyTo: reply!.qitemId });
      expect(repo.getById(top.qitemId)?.state).toBe("pending");
      // The agent's answer to that reply stays in the thread.
      const followUp = await answer(answerRow.qitemId, "Rule turned off for that file");
      expect(await deliver(followUp.qitemId, "Rule turned off for that file")).toMatchObject({ channel: DM.UALICE, thread_ts: "100.000001" });
      expect(slack.posts.filter((p) => p.channel === CHANNEL)).toEqual([]);
    });

    it("with two questions open in the thread, a typed reply answers neither: it reaches the agent with both named, the person is told, and the agent's answer comes back there", async () => {
      await start();
      const { inThread: [first, second] } = await aliceThread(["It's the linter", "And the tests time out"]);
      park(first!.qitemId, "Turn the linter rule off");
      await deliver(first!.qitemId, "Turn the linter rule off");
      park(second!.qitemId, "Raise the test timeout");
      await deliver(second!.qitemId, "Raise the test timeout");

      say("UALICE", DM.UALICE!, "5000.000001", "yes", "100.000001");
      const words = await landed(DM.UALICE!, "5000.000001");
      expect(repo.getById(first!.qitemId)?.state).toBe("blocked");
      expect(repo.getById(second!.qitemId)?.state).toBe("blocked");
      expect(words).toMatchObject({ sourceSession: ALICE, destinationSession: LEAD, replyTo: null });
      expect(words.tags).toContain("open-questions");
      expect(words.body).toContain(`Open questions in this thread when this reply arrived: ${first!.qitemId}, ${second!.qitemId}.`);
      expect(repo.arrivalThreadFor(words.qitemId)).toEqual({ threadTs: "100.000001", channel: DM.UALICE });
      const notice = slack.posts.filter((p) => String(p.text).includes("2 questions are open in this thread"));
      expect(notice).toEqual([expect.objectContaining({ channel: DM.UALICE, thread_ts: "100.000001" })]);

      const clarify = await answer(words.qitemId, "Which one did you mean");
      expect(await deliver(clarify.qitemId, "Which one did you mean")).toMatchObject({ channel: DM.UALICE, thread_ts: "100.000001" });
      // Once only one is open, a clear answer settles it as before.
      repo.update({ qitemId: first!.qitemId, actorSession: LEAD, state: "in-progress", transitionNote: "handled in words" });
      say("UALICE", DM.UALICE!, "5000.000002", "the timeout one: yes, double it", "100.000001");
      await vi.waitFor(() => expect(repo.getById(second!.qitemId)?.state).toBe("in-progress"));
      expect(slack.posts.filter((p) => p.channel === CHANNEL)).toEqual([]);
    });

    it("with two questions open, the reply's thread is recorded before the person is told, so an answer sent while that notice waits comes back there", async () => {
      await start();
      const { inThread: [first, second] } = await aliceThread(["It's the linter", "And the tests time out"]);
      park(first!.qitemId, "Turn the linter rule off");
      await deliver(first!.qitemId, "Turn the linter rule off");
      park(second!.qitemId, "Raise the test timeout");
      await deliver(second!.qitemId, "Raise the test timeout");
      let answerNotice!: () => void;
      const noticeHeld = new Promise<void>((r) => { answerNotice = r; });
      // Slack holds the notice (as through a rate-limit retry); the agent already has the row.
      slack.hold = (method, body) => method === "chat.postMessage" && String(body.text).includes("questions are open in this thread") ? noticeHeld : undefined;
      say("UALICE", DM.UALICE!, "5000.000001", "yes", "100.000001");
      await vi.waitFor(() => expect(slack.postsOf("questions are open in this thread")).toHaveLength(1));
      const words = inboundId(DM.UALICE!, "5000.000001");
      expect(repo.arrivalThreadFor(words)).toEqual({ threadTs: "100.000001", channel: DM.UALICE });
      const clarify = await answer(words, "Which one did you mean");
      expect(await deliver(clarify.qitemId, "Which one did you mean")).toMatchObject({ channel: DM.UALICE, thread_ts: "100.000001" });
      answerNotice();
      await landed(DM.UALICE!, "5000.000001");
      expect(slack.posts.filter((p) => p.channel === CHANNEL)).toEqual([]);
    });

    it("a reply that answered neither of two open questions still answers neither when it's retried after one of them closes", async () => {
      await start();
      const { inThread: [first, second] } = await aliceThread(["It's the linter", "And the tests time out"]);
      park(first!.qitemId, "Turn the linter rule off");
      await deliver(first!.qitemId, "Turn the linter rule off");
      park(second!.qitemId, "Raise the test timeout");
      await deliver(second!.qitemId, "Raise the test timeout");
      // The queue write for the reply fails once, so the reply is kept for the retry of retained messages.
      const words = inboundId(DM.UALICE!, "5000.000001");
      const create = repo.create.bind(repo);
      let failed = false;
      vi.spyOn(repo, "create").mockImplementation(async (input, ...rest) => {
        if (!failed && input.qitemId === words) { failed = true; throw new Error("database is locked"); }
        return create(input, ...rest);
      });
      say("UALICE", DM.UALICE!, "5000.000001", "yes", "100.000001");
      await vi.waitFor(() => expect(deadLetters()).toHaveLength(1));
      expect(repo.getById(words)).toBeNull();
      // Before the retry, the agent settles the first question in words, so only the second is still open.
      repo.update({ qitemId: first!.qitemId, actorSession: LEAD, state: "in-progress", transitionNote: "handled in words" });

      await start(); // the retry of retained messages, at the next connect
      const row = await landed(DM.UALICE!, "5000.000001");
      // The person didn't choose a question when they wrote, so the retry doesn't choose one for them.
      expect(row).toMatchObject({ sourceSession: ALICE, destinationSession: LEAD, replyTo: null });
      expect(row.tags).not.toContain("human-answer");
      expect(row.body).toContain(`Open questions in this thread when this reply arrived: ${first!.qitemId}, ${second!.qitemId}.`);
      expect(repo.getHumanAnswer(second!.qitemId, ALICE)).toBeNull();
      expect(repo.getById(second!.qitemId)?.state).toBe("blocked");
      expect(repo.arrivalThreadFor(words)).toEqual({ threadTs: "100.000001", channel: DM.UALICE });
      expect(slack.postsOf("2 questions are open in this thread")).toEqual([expect.objectContaining({ channel: DM.UALICE, thread_ts: "100.000001" })]);
      await vi.waitFor(() => expect(deadLetters()).toEqual([]));
    });

    it("the seat the work was handed to asks in the same thread, and the person's reply answers its question and reaches it", async () => {
      await start();
      const { inThread: [reply] } = await aliceThread(["It's the linter"]);
      const { created } = await repo.handoff({ qitemId: reply!.qitemId, fromSession: LEAD, toSession: HELPER, nudge: false });
      park(created.qitemId, "Can I change the lint config", HELPER);
      const question = await deliver(created.qitemId, "Can I change the lint config");
      expect(question).toMatchObject({ channel: DM.UALICE, thread_ts: "100.000001" });
      expect(String(question.text)).toContain(`From ${HELPER}`);
      say("UALICE", DM.UALICE!, "5000.000001", "yes", "100.000001");
      await vi.waitFor(() => expect(repo.getById(created.qitemId)?.state).toBe("in-progress"));
      expect((await landed(DM.UALICE!, "5000.000001"))).toMatchObject({ destinationSession: HELPER, replyTo: created.qitemId });
    });

    it("a daemon restart between the question and the answer keeps the binding; Slack redelivering the answer makes no second answer", async () => {
      await start();
      const { inThread: [reply] } = await aliceThread(["It's the linter"]);
      park(reply!.qitemId, "Should I turn the linter rule off");
      await deliver(reply!.qitemId, "Should I turn the linter rule off");
      await start();
      say("UALICE", DM.UALICE!, "5000.000001", "yes", "100.000001");
      say("UALICE", DM.UALICE!, "5000.000001", "yes", "100.000001");
      await vi.waitFor(() => expect(repo.getById(reply!.qitemId)?.state).toBe("in-progress"));
      await new Promise((r) => setTimeout(r, 50));
      const answers = db.prepare("SELECT COUNT(*) AS n FROM queue_items WHERE source_session = ? AND reply_to = ?").get(ALICE, reply!.qitemId) as { n: number };
      expect(answers.n).toBe(1);
    });

    it("a decision with --reply-to is still refused, and the refusal says how to ask in the person's thread", async () => {
      await start();
      const { inThread: [reply] } = await aliceThread(["It's the linter"]);
      await expect(repo.create({ sourceSession: LEAD, destinationSession: ALICE, humanIntent: "decision", summary: "Turn it off",
        body: "Turn it off?", evidenceRef: "/proof/ask.md", replyTo: reply!.qitemId, nudge: false }))
        .rejects.toMatchObject({ code: "reply_to_requires_update", message: expect.stringContaining("park the item that message became on them") });
    });

    it("a fresh question stays its own top-level message in the DM, never in a thread", async () => {
      await start({ directMessages: "on" });
      await aliceThread(["It's the linter"]);
      const fresh = await ask("Ship the release", ALICE);
      const post = await deliver(fresh.qitemId, "Ship the release");
      expect(post).toMatchObject({ channel: DM.UALICE });
      expect(post.thread_ts).toBeUndefined();
    });

    it("an answer to a reply in a DM thread OpenRig has no root for goes back to that thread, never to the channel", async () => {
      await start();
      say("UALICE", DM.UALICE!, "100.000009", "About that old message", "999.000001");
      const stray = await landed(DM.UALICE!, "100.000009");
      expect(repo.arrivalThreadFor(stray.qitemId)).toEqual({ threadTs: "999.000001", channel: DM.UALICE });
      const reply = await answer(stray.qitemId, "Here is the context");
      expect(await deliver(reply.qitemId, "Here is the context")).toMatchObject({ channel: DM.UALICE, thread_ts: "999.000001" });
      expect(slack.posts.filter((p) => p.channel === CHANNEL)).toEqual([]);
    });

    it("after a handoff, the seat the work went to answers in that DM thread OpenRig has no root for, replying to the item it was handed", async () => {
      await start();
      say("UALICE", DM.UALICE!, "100.000009", "About that old message", "999.000001");
      const stray = await landed(DM.UALICE!, "100.000009");
      const { created } = await repo.handoff({ qitemId: stray.qitemId, fromSession: LEAD, toSession: HELPER, nudge: false });
      const reply = await answer(created.qitemId, "Here is the context", HELPER);
      expect(await deliver(reply.qitemId, "Here is the context")).toMatchObject({ channel: DM.UALICE, thread_ts: "999.000001" });
      expect(String(slack.postsOf("Here is the context")[0]!.text)).toContain(`From ${HELPER}`);
      expect(slack.posts.filter((p) => p.channel === CHANNEL)).toEqual([]);
    });

    it("after a handoff, the seat the work went to asks in that DM thread OpenRig has no root for, and its answer to the person's reply stays in that thread", async () => {
      await start();
      say("UALICE", DM.UALICE!, "100.000009", "About that old message", "999.000001");
      const stray = await landed(DM.UALICE!, "100.000009");
      const { created } = await repo.handoff({ qitemId: stray.qitemId, fromSession: LEAD, toSession: HELPER, nudge: false });
      park(created.qitemId, "Should I also bump the version", HELPER);
      expect(await deliver(created.qitemId, "Should I also bump the version")).toMatchObject({ channel: DM.UALICE, thread_ts: "999.000001" });
      say("UALICE", DM.UALICE!, "5000.000001", "yes, bump it", "999.000001");
      await vi.waitFor(() => expect(repo.getById(created.qitemId)?.state).toBe("in-progress"));
      const answerRow = await landed(DM.UALICE!, "5000.000001");
      expect(answerRow).toMatchObject({ sourceSession: ALICE, destinationSession: HELPER, replyTo: created.qitemId });
      // The handed item posted its own question in the thread; the person who wrote there is still the one this answer is for.
      const followUp = await answer(answerRow.qitemId, "Version bumped", HELPER);
      expect(await deliver(followUp.qitemId, "Version bumped")).toMatchObject({ channel: DM.UALICE, thread_ts: "999.000001" });
      expect(repo.getById(followUp.qitemId)?.replyToFallback).toBeNull();
      expect(slack.posts.filter((p) => p.channel === CHANNEL)).toEqual([]);
    });

    it("when the DM thread a reply arrived in can't be recorded, the reply is retried until it is, and the agent's answer still goes back to that thread", async () => {
      await start(); // direct messages off: without the record, the answer would post in the channel
      // The record of the thread the reply arrived in fails once; the reply's row is written.
      const update = repo.update.bind(repo);
      let failed = false;
      vi.spyOn(repo, "update").mockImplementation((input) => {
        if (!failed && input.transitionNote === formatArrivalThread({ threadTs: "999.000001", channel: DM.UALICE! })) {
          failed = true;
          throw new Error("database is locked");
        }
        return update(input);
      });
      say("UALICE", DM.UALICE!, "100.000009", "About that old message", "999.000001");
      const strayId = inboundId(DM.UALICE!, "100.000009");
      await vi.waitFor(() => expect(deadLetters()).toHaveLength(1));
      expect(new SeenStore(join(home, "state", "slack-inbound-seen.jsonl")).load().has(`${DM.UALICE}:100.000009`)).toBe(false);
      expect(repo.getById(strayId)).not.toBeNull(); // the agent already has the reply
      expect(repo.arrivalThreadFor(strayId)).toBeNull();

      await start(); // the retry of retained messages, at the next connect
      const stray = await landed(DM.UALICE!, "100.000009");
      expect(repo.arrivalThreadFor(stray.qitemId)).toEqual({ threadTs: "999.000001", channel: DM.UALICE });
      expect(itemsFrom(ALICE)).toBe(1); // the retry found the same row; no second one
      await vi.waitFor(() => expect(deadLetters()).toEqual([]));
      const reply = await answer(stray.qitemId, "Here is the context");
      expect(await deliver(reply.qitemId, "Here is the context")).toMatchObject({ channel: DM.UALICE, thread_ts: "999.000001" });
      expect(slack.posts.filter((p) => p.channel === CHANNEL)).toEqual([]);
    });
  });

  describe("turning direct messages on while a post is being retried", () => {
    it("a post first tried in the channel before the switch finishes there, with a receipt, and opens no DM", async () => {
      await start({}, { inbound: false });
      slack.postOutcome = () => ({ error: "ratelimited" });
      const forAlice = await ask("Ship the fix", ALICE);
      await dispatch(forAlice.qitemId);
      await vi.waitFor(() => expect(repo.getById(forAlice.qitemId)?.deliveryOutcome).toBe("transport-failed"));
      slack.postOutcome = () => "ok";
      await start({ directMessages: "on" }, { inbound: false });
      await vi.waitFor(() => expect(repo.getById(forAlice.qitemId)?.deliveryOutcome).toBe("posted"));
      expect(slack.postsOf("Ship the fix").map((p) => p.channel)).toEqual([CHANNEL, CHANNEL]);
      expect(slack.opened).toEqual([]);
      // Its next new ask goes to the DM.
      const next = await ask("Merge the docs", ALICE);
      expect(await deliver(next.qitemId, "Merge the docs")).toMatchObject({ channel: DM.UALICE });
    });
  });
});

describe("a DM post whose channel record can't be written (#871 F2)", () => {
  let home: string;
  let db: ReturnType<typeof createAllMigrationsTestDb>;
  let repo: QueueRepository;
  let slack: FakeSlack;
  let wire: ReturnType<typeof buildSlackGatewayWire> | undefined;
  let failChannelRecord = false;
  const stops: Array<() => void> = [];
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "slack-dm-f2-"));
    db = createAllMigrationsTestDb();
    repo = new QueueRepository(db, new EventBus(db), { loadHumanRegistry: () => registry });
    slack = new FakeSlack();
    wire = undefined;
    failChannelRecord = false;
    // The attempted store's write of a post's channel record fails while `failChannelRecord` is set; every other write,
    // the attempt record included, goes through.
    const realAppend = fs.appendFileSync.bind(fs);
    vi.spyOn(fs, "appendFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, data: string | Uint8Array, options?: fs.WriteFileOptions) => {
      if (failChannelRecord && String(file).endsWith("slack-attempted-decisions.jsonl") && String(data).includes("::channel::")) {
        throw new Error("EIO: the attempted store couldn't be written");
      }
      return realAppend(file, data, options);
    }) as typeof fs.appendFileSync);
  });
  afterEach(() => { vi.restoreAllMocks(); for (const stop of stops.splice(0)) stop(); db.close(); rmSync(home, { recursive: true, force: true }); });

  function start(channelMap?: Array<{ match: string; channel: string }>): void {
    const secrets = join(home, "fake.env");
    writeFileSync(secrets, "SLACK_BOT_TOKEN=xoxb-EXAMPLE-fake\n");
    saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: CHANNEL, secretsEnvFile: secrets, inboundDestination: LEAD,
      minimumLevelThatInterrupts: "NOTICE", directMessages: "on", ...(channelMap ? { channelMap } : {}) }, home);
    wire?.stop();
    const built = buildSlackGatewayWire({ home, queueRepo: repo, registry: { loadHumanRegistry: () => registry, resolveSlackHandle },
      outboundIntervalMs: 3_600_000, fetchImpl: slack.fetchImpl });
    wire = built;
    stops.push(() => built.stop());
    built.startServices?.();
  }

  it.each([["without a channel map", undefined], ["with a channel map", [{ match: "my-rig", channel: "C-MAPPED" }]]] as const)(
    "%s: marked as a possible repeat, it isn't posted, its row says why, and a later attempt posts it once, only in the DM", async (_label, channelMap) => {
      start(channelMap ? [...channelMap] : undefined);
      const forAlice = await repo.create({ sourceSession: LEAD, destinationSession: ALICE, humanIntent: "decision", humanAlert: true,
        summary: "Ship the fix", body: "Ship the fix?", evidenceRef: "/proof/ask.md", nudge: false });
      const alert = (await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listHumanAlerts({})).find((q) => q.qitemId === forAlice.qitemId)!;
      failChannelRecord = true;
      slack.postOutcome = () => "unreadable"; // a post that went out would be uncertain, so a retry would have to reconcile it
      // The shape a re-shown ask or a digest carries when its attempt log couldn't be read (slack-subsystem).
      expect(wire!.dispatcher.dispatch("post_message", ALICE, { ...alert, possibleRepeat: true })).toMatchObject({ ok: true });
      await vi.waitFor(() => expect(repo.getById(forAlice.qitemId)?.deliveryOutcome).toBe("transport-failed"));
      expect(slack.posts).toEqual([]);
      const notes = repo.listTransitions(forAlice.qitemId).map((t) => t.transitionNote ?? "");
      expect(notes.some((n) => n.includes("class=channel-unrecorded") && n.includes("the DM post's channel couldn't be recorded"))).toBe(true);

      failChannelRecord = false;
      slack.postOutcome = () => "ok";
      start(channelMap ? [...channelMap] : undefined); // the retry of retained posts, at the next start
      await vi.waitFor(() => expect(repo.getById(forAlice.qitemId)?.deliveryOutcome).toBe("posted"));
      expect(slack.posts.map((p) => p.channel)).toEqual([DM.UALICE]);
      expect(slack.posts.some((p) => String(p.channel).startsWith("C"))).toBe(false);
      expect(slack.messages.filter((m) => m.text.includes("Ship the fix"))).toHaveLength(1);
    });

  it.each([["without a channel map", undefined], ["with a channel map", [{ match: "my-rig", channel: "C-MAPPED" }]]] as const)(
    "%s: an uncertain DM post's retry looks for it in the DM and doesn't post it again", async (_label, channelMap) => {
      start(channelMap ? [...channelMap] : undefined);
      const forAlice = await repo.create({ sourceSession: LEAD, destinationSession: ALICE, humanIntent: "decision", humanAlert: true,
        summary: "Ship the fix", body: "Ship the fix?", evidenceRef: "/proof/ask.md", nudge: false });
      const alert = (await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listHumanAlerts({})).find((q) => q.qitemId === forAlice.qitemId)!;
      slack.postOutcome = () => "unreadable";
      expect(wire!.dispatcher.dispatch("post_message", ALICE, { ...alert, possibleRepeat: true })).toMatchObject({ ok: true });
      await vi.waitFor(() => expect(repo.getById(forAlice.qitemId)?.deliveryOutcome).toBe("transport-failed"));
      expect(slack.posts.map((p) => p.channel)).toEqual([DM.UALICE]);
      slack.postOutcome = () => "ok";
      const scansBefore = slack.scans.length;
      start(channelMap ? [...channelMap] : undefined);
      await vi.waitFor(() => expect(repo.getById(forAlice.qitemId)?.deliveryOutcome).toBe("posted"));
      expect(slack.scans.slice(scansBefore)).toContain(DM.UALICE);
      expect(slack.scans.slice(scansBefore).some((c) => c.startsWith("C"))).toBe(false);
      expect(slack.posts.map((p) => p.channel)).toEqual([DM.UALICE]); // found by marker: no second post anywhere
    });
});

describe("thread-scoped answer binding: the routing rules (#871)", () => {
  let db: ReturnType<typeof createAllMigrationsTestDb>;
  let map: ThreadSeatMap;
  const open = new Set<string>();
  const D = "DALICE01";
  beforeEach(() => {
    db = createAllMigrationsTestDb();
    map = new ThreadSeatMap(db);
    open.clear();
    map.open({ threadTs: "100.000001", channel: D, human: ALICE, seat: LEAD, conversationId: "q-root", origin: "person" });
    map.recordPart({ messageTs: "200.000001", channel: D, threadTs: "100.000001", seat: LEAD, conversationId: "q-first" });
    map.recordPart({ messageTs: "300.000001", channel: D, threadTs: "100.000001", seat: HELPER, conversationId: "q-second" });
  });
  afterEach(() => db.close());
  const resolve = (ev: SlackEvent) => makeThreadRouteResolver({ map, unroutedDestination: LEAD, openAsk: (id) => open.has(id) })(ev);
  const reply = (ts: string, threadTs = "100.000001", channel = D): SlackEvent => ({ type: "message", user: "UALICE", text: "yes", ts, thread_ts: threadTs, channel });

  it("a click on a message inside a thread binds to that message's own item: not the root's, not the newest question's", () => {
    expect(resolve({ type: "block_actions", ts: "200.000001", thread_ts: "100.000001", channel: D })).toMatchObject({ correlationQitemId: "q-first", destination: LEAD });
    expect(resolve({ type: "block_actions", ts: "300.000001", thread_ts: "100.000001", channel: D })).toMatchObject({ correlationQitemId: "q-second", destination: HELPER });
    expect(resolve({ type: "block_actions", ts: "250.000001", thread_ts: "100.000001", channel: D }).correlationQitemId).toBeUndefined();
    expect(resolve({ type: "message", thread_ts: "100.000001", channel: D }).correlationQitemId).toBe("q-root"); // a click on the root message
  });

  it("a click on a question's older placement answers nothing once it was posted somewhere newer", () => {
    map.open({ threadTs: "400.000001", channel: D, human: ALICE, seat: LEAD, conversationId: "q-first" });
    expect(resolve({ type: "block_actions", ts: "200.000001", thread_ts: "100.000001", channel: D }).correlationQitemId).toBeUndefined();
  });

  it("a typed reply answers the one open question posted into the thread; with more than one open, none, and both are named", () => {
    open.add("q-first");
    expect(resolve(reply("500.000001"))).toMatchObject({ correlationQitemId: "q-first", destination: LEAD, routeClass: "thread-question" });
    open.add("q-second");
    const both = resolve(reply("500.000002"));
    expect(both.correlationQitemId).toBeUndefined();
    expect(both).toMatchObject({ openQuestions: ["q-first", "q-second"], arrivalThread: { threadTs: "100.000001", channel: D } });
    expect(both.tags).toContain("open-questions");
    // The root's own open question counts too.
    open.delete("q-second");
    open.add("q-root");
    expect(resolve(reply("500.000003"))).toMatchObject({ openQuestions: ["q-root", "q-first"] });
  });

  it("a reply written before a question posted isn't its answer, and with no open question here the root decides, as before", () => {
    open.add("q-second");
    expect(resolve(reply("250.000001")).correlationQitemId).toBe("q-root");
    open.clear();
    expect(resolve(reply("500.000001"))).toMatchObject({ correlationQitemId: "q-root", destination: LEAD });
  });

  it("keeps #96: a superseded root answers nothing, and an unknown thread is recorded only in a DM", () => {
    map.open({ threadTs: "600.000001", channel: D, human: ALICE, seat: LEAD, conversationId: "q-root" });
    const old = resolve(reply("700.000001"));
    expect(old.correlationQitemId).toBeUndefined();
    expect(old.arrivalThread).toEqual({ threadTs: "100.000001", channel: D });
    expect(resolve(reply("700.000002", "999.000001")).arrivalThread).toEqual({ threadTs: "999.000001", channel: D });
    expect(resolve(reply("700.000003", "999.000001", "C-TEST")).arrivalThread).toBeUndefined();
  });

  it("in a DM thread OpenRig has no root for, a typed reply answers the one open question posted there", () => {
    map.recordPart({ messageTs: "900.000001", channel: D, threadTs: "999.000001", seat: LEAD, conversationId: "q-dm" });
    open.add("q-dm");
    expect(resolve(reply("950.000001", "999.000001"))).toMatchObject({ correlationQitemId: "q-dm", destination: LEAD, routeClass: "thread-question" });
    // Written before the question posted: not its answer, so the thread is only recorded, as before.
    expect(resolve(reply("850.000001", "999.000001"))).toMatchObject({ routeClass: "unmapped-thread", arrivalThread: { threadTs: "999.000001", channel: D } });
  });

  it("in a DM thread OpenRig has no root for, with two questions open there a typed reply answers neither, and names both", () => {
    map.recordPart({ messageTs: "900.000001", channel: D, threadTs: "999.000001", seat: LEAD, conversationId: "q-dm" });
    map.recordPart({ messageTs: "900.000002", channel: D, threadTs: "999.000001", seat: HELPER, conversationId: "q-dm-second" });
    open.add("q-dm");
    open.add("q-dm-second");
    const both = resolve(reply("950.000001", "999.000001"));
    expect(both.correlationQitemId).toBeUndefined();
    expect(both).toMatchObject({ openQuestions: ["q-dm", "q-dm-second"], arrivalThread: { threadTs: "999.000001", channel: D } });
    expect(both.tags).toContain("open-questions");
    expect(both.tags.filter((t) => t.startsWith("reply-to:"))).toEqual([]);
  });

  it("through the inbound router, a click inside the thread records its answer on the clicked question only", async () => {
    open.add("q-first");
    open.add("q-second");
    const recorded: string[] = [];
    const memory = new Map<string, string>();
    const fsOps = { readFileSync: (f: string) => { if (!memory.has(f)) throw new Error("ENOENT"); return memory.get(f)!; },
      appendFileSync: (f: string, d: string) => memory.set(f, (memory.get(f) ?? "") + d), writeFileSync: (f: string, d: string) => memory.set(f, d),
      rename: (a: string, b: string) => { memory.set(b, memory.get(a) ?? ""); memory.delete(a); }, mkdirp: () => {} };
    const router = new InboundRouter({
      queue: { createQitem: async () => "unused", getQitem: () => ({ state: "blocked" }) as never },
      seen: new SeenStore("/seen.jsonl", fsOps), deadLetter: { append: () => {}, readAll: () => [] } as never,
      destination: LEAD, resolveSender: () => ({ admitted: true, source: ALICE }), resolveRoute: resolve,
      recordHumanAnswer: (input) => { recorded.push(input.qitemId); return { status: "refused", reason: "state-done" } as never; },
    });
    await router.routeAction({ type: "block_actions", user: { id: "UALICE" }, channel: { id: D },
      container: { message_ts: "200.000001", thread_ts: "100.000001", channel_id: D }, message: { ts: "200.000001", thread_ts: "100.000001" },
      actions: [{ block_id: "or-q:q1", action_id: "or-opt:yes", value: "yes", action_ts: "800.000001" }] });
    expect(recorded).toEqual(["q-first"]);
  });

  it("through the inbound router, a reply that answered none of several open questions answers none on every retry, whichever attempt saw them", async () => {
    const memory = new Map<string, string>();
    const fsOps = { readFileSync: (f: string) => { if (!memory.has(f)) throw new Error("ENOENT"); return memory.get(f)!; },
      appendFileSync: (f: string, d: string) => memory.set(f, (memory.get(f) ?? "") + d), writeFileSync: (f: string, d: string) => memory.set(f, d),
      rename: (a: string, b: string) => { memory.set(b, memory.get(a) ?? ""); memory.delete(a); }, mkdirp: () => {} };
    const dead = new DeadLetterStore<SlackEvent>("/dead.jsonl", fsOps);
    const answersNone: ReturnType<typeof resolve> = { destination: LEAD, tags: ["founder-slack", "inbound", "thread", "open-questions"],
      arrivalThread: { threadTs: "100.000001", channel: D }, openQuestions: ["q-first", "q-second"], routeClass: "existing-thread" };
    // Once q-first closes, routing the reply again would take it as q-second's answer.
    const bound: ReturnType<typeof resolve> = { destination: LEAD, tags: ["founder-slack", "inbound", "thread", "reply-to:q-second"],
      correlationQitemId: "q-second", routeClass: "thread-question" };
    let route = answersNone;
    let failCreate = false;
    let failRecord = false;
    const created: Array<{ inReplyTo?: string; body: string }> = [];
    const router = new InboundRouter({
      queue: { createQitem: async (input) => { if (failCreate) throw new Error("database is locked"); created.push(input); return input.qitemId!; },
        getQitem: () => ({ state: "blocked" }) as never },
      seen: new SeenStore("/seen.jsonl", fsOps), deadLetter: dead, destination: LEAD,
      resolveSender: () => ({ admitted: true, source: ALICE }), resolveRoute: () => route, recordArrivalThread: () => !failRecord,
    });
    const answeredNone = (c: { inReplyTo?: string; body: string }) =>
      [c.inReplyTo ?? null, c.body.includes("Open questions in this thread when this reply arrived: q-first, q-second.")];

    // The live attempt saw both open; its row was written, but the thread it arrived in wasn't recorded.
    failRecord = true;
    expect(await router.route(reply("500.000001"))).toMatchObject({ disposition: "dead-lettered" });
    failRecord = false;
    route = bound;
    await router.retryDeadLetters();
    expect(created.map(answeredNone)).toEqual([[null, true], [null, true]]);

    // A reply kept for retry without its route: the retry that sees both open, and fails, keeps it for the next one.
    created.length = 0;
    dead.append(reply("500.000002"), 1);
    route = answersNone;
    failCreate = true;
    await router.retryDeadLetters();
    route = bound;
    failCreate = false;
    await router.retryDeadLetters();
    expect(created.map(answeredNone)).toEqual([[null, true]]);
    expect(dead.readAll()).toEqual([]);
  });
});
