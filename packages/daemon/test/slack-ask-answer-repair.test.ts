// #4400 / #4401: the real queue and Slack gateway wire, Slack HTTP in memory (the settled-ask fixture's). A "sweep" is
// the outbound driver's: list the unposted alerts and dispatch each, a key counting as posted once its receipt is on the
// row. Everything here is simulated at the Slack boundary.
import { InboundRouter } from "../src/domain/gateway/slack/inbound.js";
import { ThreadSeatMap } from "../src/domain/gateway/slack/thread-seat-map.js";
import { makeThreadRouteResolver } from "../src/domain/gateway/slack/thread-routing.js";
import { SeenStore, DeadLetterStore } from "../src/domain/gateway/slack/state-store.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { archiveAgedTerminalTransitions } from "../src/domain/queue-retention.js";
import { EventBus } from "../src/domain/event-bus.js";
import { ANSWER_NOT_RETURNED_PREFIX, QueueRepository } from "../src/domain/queue-repository.js";
import { buildSlackGatewayWire, makeHumanReplyResolver } from "../src/domain/gateway/slack/slack-subsystem.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { CLOSED_NOTICE_WINDOW_MS, makeQueuePorts } from "../src/domain/gateway/slack/queue-access.js";
import { DEFAULT_CONFIG, saveConfig } from "../src/domain/gateway/slack/config.js";
import { resolveSlackHandle } from "../src/domain/gateway/human-registry.js";

const human = "person@external";
const registry = { ok: true as const, entities: [{ entityId: "person", class: "human" as const,
  displayName: "Person", address: human, connectorBindings: [{ kind: "slack" as const,
    connectorRef: "primary", secretsRef: "env:SLACK_BOT_TOKEN", role: "primary" as const, handle: "UPERSON" }],
  prefs: { deliveryClass: "A" as const } }] };
const response = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
type Message = { channel: string; ts: string; text: string; thread_ts?: string; blocks?: Array<Record<string, unknown>> };
const QUESTIONS = [{ id: "day", question: "Which day?", options: [{ id: "fri", label: "Friday" }, { id: "mon", label: "Monday" }] }];
const REPLY_HINT = "Reply in this thread after this question";

describe("asks and answers on Slack (#4400, #4401; simulated Slack boundary)", () => {
  let home: string;
  let db: ReturnType<typeof createDb>;
  let bus: EventBus;
  let repo: QueueRepository;
  let wire: ReturnType<typeof buildSlackGatewayWire>;
  let messages: Message[];
  let updates: Array<Record<string, unknown>>;
  let posts: number;

  function start() {
    wire = buildSlackGatewayWire({ home, queueRepo: repo, registry: { loadHumanRegistry: () => registry, resolveSlackHandle }, log: () => {},
      fetchImpl: async (url, init) => {
        const api = new URL(url);
        const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
        if (api.pathname.endsWith("chat.postMessage")) {
          const message = { ...body, ts: `${++posts}.000001` } as Message;
          messages.push(message);
          return response({ ok: true, ts: message.ts });
        }
        if (api.pathname.endsWith("chat.update")) {
          updates.push(body);
          const message = messages.find((m) => m.ts === body.ts && m.channel === body.channel);
          if (message) Object.assign(message, body);
          return response({ ok: true, ts: body.ts, channel: body.channel });
        }
        const params = { ...Object.fromEntries(api.searchParams), ...body };
        if (api.pathname.endsWith("conversations.history") || api.pathname.endsWith("conversations.replies")) {
          const ts = params.latest ?? params.oldest ?? params.ts;
          return response({ ok: true, messages: messages.filter((m) => m.channel === params.channel && (!ts || m.ts === ts)) });
        }
        return response({ ok: true, messages: [] });
      } });
    wire.startServices?.();
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ask-answer-repair-"));
    db = createDb(); migrate(db, ALL_MIGRATIONS);
    bus = new EventBus(db);
    repo = new QueueRepository(db, bus, {
      loadHumanRegistry: () => registry,
      validateRig: () => true,
      transport: { send: async () => ({ ok: true, verified: true, sent: true }) },
    });
    const secrets = join(home, "fake.env");
    writeFileSync(secrets, "SLACK_BOT_TOKEN=xoxb-EXAMPLE-fake\n");
    saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "C-ASKS", secretsEnvFile: secrets }, home);
    messages = []; updates = []; posts = 0;
    start();
  });
  afterEach(() => { wire.stop(); vi.useRealTimers(); db.close(); rmSync(home, { recursive: true, force: true }); });

  async function sweep(): Promise<number> {
    const before = messages.length;
    const alerts = await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listHumanAlerts({});
    for (const alert of alerts) expect(wire.dispatcher.dispatch("post_message", human, alert)).toMatchObject({ ok: true });
    if (alerts.length) await vi.waitFor(() => expect(messages.length).toBe(before + alerts.length));
    await vi.waitFor(() => { for (const a of alerts) expect(repo.transitionLog.hasOwnerNotificationReceipt(a.qitemId, a.notificationKey!)).toBe(true); });
    return messages.length - before;
  }
  const buttons = (m: Message) => JSON.stringify(m.blocks ?? []).includes('"type":"button"');
  /** A settlement pass makes a bounded number of edits; a restart starts the next pass now (the settled-ask fixture's). */
  const nextPass = () => { wire.stop(); start(); };
  const timerFires = (id: string) => repo.update({ qitemId: id, actorSession: "watchdog@system",
    transitionNote: "park wake fired: watchdog job-1; delivery=ok; awaiting owner consumption" });
  const resumeAndPark = (id: string, actor: string) => {
    repo.update({ qitemId: id, actorSession: actor, state: "in-progress", transitionNote: "Woke; no answer yet." });
    repo.update({ qitemId: id, actorSession: actor, state: "blocked", blockedOn: human, transitionNote: "Still waiting on the pick." });
  };
  /** A seat's work parked on the person (#4400's shape): no choices can ride it, so its answer path is a typed reply. */
  async function parkedWork() {
    const work = await repo.create({ sourceSession: "lead@rig", destinationSession: "worker@rig", summary: "Release day for v2",
      body: "Need the person's pick of the release day before I continue.", nudge: false });
    repo.claim({ qitemId: work.qitemId, destinationSession: "worker@rig" });
    repo.update({ qitemId: work.qitemId, actorSession: "worker@rig", state: "blocked", blockedOn: human, transitionNote: "Waiting on the pick." });
    expect(await sweep()).toBe(1);
    return work;
  }
  /** A decision asked of the person, with choices, parked on them by its asker (the settled-ask fixture's shape). */
  async function parkedDecision() {
    const ask = await repo.create({ sourceSession: "author@rig", destinationSession: human, summary: "Release day for v2",
      body: "Pick the release day.", humanIntent: "decision", humanQuestions: QUESTIONS, nudge: false });
    expect(await sweep()).toBe(1);
    repo.update({ qitemId: ask.qitemId, actorSession: "author@rig", state: "blocked", blockedOn: human, transitionNote: "Need the person's pick." });
    expect(await sweep()).toBe(1);
    return ask;
  }

  describe("#4400: the same question asked again", () => {
    it("a seat's work, after the park's timer woke it: a short reminder in the thread with the reply hint; the next answer belongs to it; the first card reads Asked again", async () => {
      const work = await parkedWork();
      timerFires(work.qitemId);
      resumeAndPark(work.qitemId, "worker@rig");
      expect(await sweep()).toBe(1);
      const reminder = messages[1]!;
      expect(reminder.thread_ts).toBe("1.000001");
      expect(reminder.text).toContain("Reminder: still waiting on this question");
      expect(reminder.text).toContain("Release day for v2");
      expect(reminder.text).not.toContain("Need the person's pick of the release day");
      expect(reminder.text).toContain(REPLY_HINT);
      // A reply in the thread binds to the current episode: the re-park, whose receipt is the reminder.
      const current = repo.currentHumanRequiredEpisode(work.qitemId)!;
      expect(current.receipt?.messageTs).toBe("2.000001");
      await vi.waitFor(() => expect(updates.some((u) => u.ts === "1.000001" && String(u.text).startsWith("Asked again"))).toBe(true));
    });

    it("a decision with choices, after its timer: the reminder keeps working buttons, and a click on it is named on its own card", async () => {
      const ask = await parkedDecision();
      timerFires(ask.qitemId);
      resumeAndPark(ask.qitemId, "author@rig");
      expect(await sweep()).toBe(1);
      const reminder = messages[2]!;
      expect(reminder.text).toContain("Reminder: still waiting on this question");
      expect(reminder.text).not.toContain("Pick the release day.");
      expect(reminder.text).toContain(REPLY_HINT);
      expect(buttons(reminder)).toBe(true);
      expect(repo.currentHumanRequiredEpisode(ask.qitemId)?.receipt?.messageTs).toBe(reminder.ts);
      // As the click handler does: record the choice, then resolve the park with the formatted answers.
      const clickedTs = reminder.ts.replace(/\.\d+$/, ".5");
      expect(repo.recordHumanAnswer({ qitemId: ask.qitemId, actorSession: human, questionId: "day", optionId: "fri", clickedTs }))
        .toMatchObject({ status: "recorded", complete: true });
      const resolve = makeHumanReplyResolver(repo, new MissionControlWriteContract({ db, eventBus: bus, queueRepo: repo,
        actionLog: new MissionControlActionLog(db) }));
      await expect(resolve({ qitemId: ask.qitemId, decision: "Which day?: Friday", messageTs: clickedTs, actorSession: human })).resolves.toBe("resolved");
      nextPass();
      await vi.waitFor(() => expect(String(messages[2]!.text).split("\n")[0]!.split(" · ")[0]).toBe("Answered: Friday"));
      await vi.waitFor(() => expect(String(messages[1]!.text).split("\n")[0]!.split(" · ")[0]).toBe("Asked again"));
    });

    it("a resume with no timer wake (an answer may have come from elsewhere): the full question again, and the first card isn't Asked again", async () => {
      const work = await parkedWork();
      resumeAndPark(work.qitemId, "worker@rig");
      expect(await sweep()).toBe(1);
      expect(messages[1]!.text).toContain("Need the person's pick of the release day");
      expect(messages[1]!.text).not.toContain("Reminder:");
      expect(updates.some((u) => String(u.text).includes("Asked again"))).toBe(false);
    });

    it("a changed question after the timer posts in full", async () => {
      const work = await parkedWork();
      timerFires(work.qitemId);
      repo.update({ qitemId: work.qitemId, actorSession: "worker@rig", state: "in-progress", transitionNote: "Woke." });
      repo.update({ qitemId: work.qitemId, actorSession: "worker@rig", state: "blocked", blockedOn: human, summary: "Release day for v2.1", transitionNote: "New scope." });
      expect(await sweep()).toBe(1);
      expect(messages[1]!.text).toContain("Release day for v2.1");
      expect(messages[1]!.text).not.toContain("Reminder:");
    });
  });

  describe("#4401: an answer its sender closed before it was posted", () => {
    it.each(["update", "decision"] as const)("%s intent: posted once as a closed notice with who closed it and the resolution; the row stays as its sender closed it", async (intent) => {
      const row = await repo.create({ sourceSession: "worker@rig", destinationSession: human, summary: "Answer: Friday",
        body: "You asked which day: Friday works.", humanIntent: intent, humanQuestions: intent === "decision" ? QUESTIONS : undefined, nudge: false });
      repo.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "done", closureReason: "no-follow-on",
        resolution: "Told the person: Friday.", transitionNote: "Answered." });
      expect(await sweep()).toBe(1);
      const notice = messages[0]!;
      expect(notice.text).toContain("You asked which day: Friday works.");
      expect(notice.text).toMatch(/Closed by worker@rig at .*Resolution: Told the person: Friday\./);
      expect(notice.text).not.toContain(REPLY_HINT);
      expect(buttons(notice)).toBe(false);
      expect(repo.deliveryOutcomeFor(row.qitemId)?.outcome).toBe("posted");
      const closes = repo.listTransitions(row.qitemId).filter((t) => t.state === "done" && t.closureReason === "no-follow-on");
      expect(closes.map((t) => t.actorSession)).toEqual(["worker@rig"]);
      expect(await sweep()).toBe(0);
    });

    it("not a sender's plain close: denied, canceled, or closed by someone else, posts nothing", async () => {
      const make = async (summary: string) => (await repo.create({ sourceSession: "worker@rig", destinationSession: human, summary, body: "b", humanIntent: "update", nudge: false })).qitemId;
      repo.update({ qitemId: await make("denied"), actorSession: "worker@rig", state: "done", closureReason: "denied", transitionNote: "x" });
      repo.update({ qitemId: await make("canceled"), actorSession: "worker@rig", state: "done", closureReason: "canceled", transitionNote: "x" });
      repo.update({ qitemId: await make("by another"), actorSession: "lead@rig", state: "done", closureReason: "no-follow-on", transitionNote: "x" });
      expect(await sweep()).toBe(0);
    });

    it("a close older than the window is not offered (no historical replay)", async () => {
      const row = await repo.create({ sourceSession: "worker@rig", destinationSession: human, summary: "Old answer", body: "b", humanIntent: "update", nudge: false });
      repo.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "done", closureReason: "no-follow-on", transitionNote: "x" });
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + CLOSED_NOTICE_WINDOW_MS + 60_000);
      const alerts = await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listHumanAlerts({});
      vi.useRealTimers();
      expect(alerts).toEqual([]);
    });
  });

  describe("B2: the settled card shows the resolution", () => {
    it("a posted ask its seat closes with a resolution: the card says Done, by whom, and the resolution; no new message", async () => {
      const ask = await repo.create({ sourceSession: "author@rig", destinationSession: human, summary: "Which day?", body: "Pick the day.", humanIntent: "decision", nudge: false });
      expect(await sweep()).toBe(1);
      repo.update({ qitemId: ask.qitemId, actorSession: "author@rig", state: "done", closureReason: "no-follow-on", resolution: "The person picked Friday." });
      await vi.waitFor(() => expect(updates).toHaveLength(1));
      expect(String(updates[0]!.text)).toMatch(/Done · .* · by author@rig · Resolution: The person picked Friday\./);
      expect(messages).toHaveLength(1);
    });
  });

  describe("question re-entry and closed notices", () => {
    const resolve = () => makeHumanReplyResolver(repo, new MissionControlWriteContract({
      db, eventBus: bus, queueRepo: repo, actionLog: new MissionControlActionLog(db),
    }));

    it("keeps an intervening close on the earlier card after reopening and re-parking", async () => {
      const work = await parkedWork();
      timerFires(work.qitemId);
      repo.update({ qitemId: work.qitemId, actorSession: "worker@rig", state: "in-progress",
        transitionNote: "Checking the answer." });
      repo.update({ qitemId: work.qitemId, actorSession: "worker@rig", state: "done", closureReason: "no-follow-on",
        resolution: "Friday was selected.", transitionNote: "Finished with Friday." });
      repo.update({ qitemId: work.qitemId, actorSession: "worker@rig", state: "in-progress", reopen: true,
        transitionNote: "A new decision is needed." });
      repo.update({ qitemId: work.qitemId, actorSession: "worker@rig", state: "blocked", blockedOn: human,
        transitionNote: "Please confirm again." });
      expect(await sweep()).toBe(1);
      nextPass();
      await vi.waitFor(() => expect(messages[0]!.text.split("\n")[0]).toMatch(/^Done · .*by worker@rig/));
      expect(messages[1]!.text).not.toContain("Reminder:");
    });

    it("keeps a recorded answer on the earlier card after reopening and re-parking", async () => {
      const ask = await parkedDecision();
      timerFires(ask.qitemId);
      repo.update({ qitemId: ask.qitemId, actorSession: "author@rig", state: "in-progress",
        transitionNote: "Checking the answer." });
      repo.update({ qitemId: ask.qitemId, actorSession: "author@rig", state: "pending",
        transitionNote: "The decision is pending." });
      expect(repo.recordHumanAnswer({ qitemId: ask.qitemId, actorSession: human, questionId: "day", optionId: "fri" }))
        .toMatchObject({ status: "recorded" });
      await expect(resolve()({ qitemId: ask.qitemId, actorSession: human, decision: "Which day?: Friday", messageTs: "3.5" }))
        .resolves.toBe("resolved");
      expect(repo.getById(ask.qitemId)?.state).toBe("done");
      repo.update({ qitemId: ask.qitemId, actorSession: "author@rig", state: "in-progress", reopen: true,
        transitionNote: "A new decision is needed." });
      repo.update({ qitemId: ask.qitemId, actorSession: "author@rig", state: "blocked", blockedOn: human,
        transitionNote: "Please confirm again." });
      expect(await sweep()).toBe(1);
      nextPass();
      await vi.waitFor(() => expect(messages[1]!.text.split("\n")[0]).toMatch(/^Answered.*by person@external/));
      expect(messages[2]!.text).not.toContain("Reminder:");
    });

    it("keeps the earlier card off Asked again when a typed answer came before the timer, the resume and the re-park", async () => {
      const ask = await parkedDecision();
      const episode = repo.currentHumanRequiredEpisode(ask.qitemId)!;
      // A typed answer is its own row, as createHumanAnswer writes it for the park, and leaves no transition on the ask.
      await repo.createHumanAnswer({ sourceSession: human, destinationSession: "author@rig", summary: "Answer",
        body: "Friday works.", inboundReplyTo: ask.qitemId, episodeKey: episode.key, nudge: false });
      timerFires(ask.qitemId);
      resumeAndPark(ask.qitemId, "author@rig");
      expect(await sweep()).toBe(1);
      expect(messages[2]!.text).not.toContain("Reminder:");
      nextPass();
      await vi.waitFor(() => expect(updates.some((u) => u.ts === messages[1]!.ts)).toBe(true));
      const card = updates.filter((u) => u.ts === messages[1]!.ts).at(-1)!;
      expect(String(card.text).split("\n")[0]).toMatch(/^Answered with a typed reply · .*by person@external/);
    });

    it("keeps the recorded typed answer on an earlier pending decision card when its asker parks again", async () => {
      const ask = await repo.create({ sourceSession: "author@rig", destinationSession: human, summary: "Release day",
        body: "Pick the release day.", humanIntent: "decision", humanQuestions: QUESTIONS, nudge: false });
      expect(await sweep()).toBe(1);
      await repo.createHumanAnswer({ sourceSession: human, destinationSession: "author@rig", summary: "Answer",
        body: "Friday works.", inboundReplyTo: ask.qitemId, nudge: false });
      repo.update({ qitemId: ask.qitemId, actorSession: "author@rig", state: "blocked", blockedOn: human,
        transitionNote: "Please confirm again." });
      expect(await sweep()).toBe(1);
      nextPass();
      await vi.waitFor(() => expect(updates.some((u) => u.ts === messages[0]!.ts)).toBe(true));
      const card = updates.filter((u) => u.ts === messages[0]!.ts).at(-1)!;
      expect(String(card.text).split("\n")[0]).toMatch(/^Answered with a typed reply · .*by person@external/);
    });

    it("offers a fresh sender close after the row's earlier history was retained in the archive", async () => {
      const row = await repo.create({ sourceSession: "worker@rig", destinationSession: human, summary: "Release day",
        body: "Friday.", humanIntent: "update", nudge: false });
      repo.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "done", closureReason: "no-follow-on" });
      db.prepare("UPDATE queue_transitions SET ts = '2000-01-01T00:00:00.000Z' WHERE qitem_id = ?").run(row.qitemId);
      expect(archiveAgedTerminalTransitions(db, { nowIso: new Date().toISOString(), transitionsRetentionDays: 1 }).archivedQitems).toBe(1);
      repo.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "in-progress", reopen: true, transitionNote: "Recheck the release date." });
      repo.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "done",
        closureReason: "no-follow-on", resolution: "Friday confirmed." });
      expect(repo.transitionLog.listForQitem(row.qitemId).some((t) => t.ownerNotificationKind === "human-update")).toBe(true);
      const since = new Date(Date.now() - CLOSED_NOTICE_WINDOW_MS).toISOString();
      expect(repo.transitionLog.senderClosedUnpostedEpisodes(since).map((r) => r.qitemId)).toEqual([row.qitemId]);
      expect(await sweep()).toBe(1);
      expect(messages[0]!.text).toContain("Closed by worker@rig");
      expect(messages[0]!.text).toContain("No answer is needed.");
    });

    it.each([[human, "Asked again"], ["other@external", "Handled"]])("labels a pending question re-parked on %s as %s", async (recipient, label) => {
      const other = { ...registry.entities[0]!, entityId: "other", address: "other@external",
        connectorBindings: [{ ...registry.entities[0]!.connectorBindings[0]!, handle: "UOTHER" }] };
      registry.entities.push(other);
      try {
        const ask = await repo.create({ sourceSession: "author@rig", destinationSession: human, summary: "Release day",
          body: "Pick the release day.", humanIntent: "decision", humanQuestions: QUESTIONS, nudge: false });
        expect(await sweep()).toBe(1);
        repo.update({ qitemId: ask.qitemId, actorSession: "author@rig", state: "blocked", blockedOn: recipient });
        nextPass();
        await vi.waitFor(() => expect(updates.some((u) => u.ts === messages[0]!.ts)).toBe(true));
        const card = updates.filter((u) => u.ts === messages[0]!.ts).at(-1)!;
        expect(String(card.text).split("\n")[0]!.split(" · ")[0]).toBe(label);
      } finally { wire.stop(); registry.entities.pop(); }
    });

    it("routes a typed reply to a decision reminder and resumes it once", async () => {
      const ask = await parkedDecision();
      timerFires(ask.qitemId);
      resumeAndPark(ask.qitemId, "author@rig");
      expect(await sweep()).toBe(1);
      const router = new InboundRouter({
        queue: makeQueuePorts(repo, { loadHumanRegistry: () => registry }), destination: "operator@rig",
        seen: new SeenStore(join(home, "typed-decision-seen.jsonl")),
        deadLetter: new DeadLetterStore(join(home, "typed-decision-dead.jsonl")),
        resolveSender: () => ({ admitted: true, source: human }),
        resolveRoute: makeThreadRouteResolver({ map: new ThreadSeatMap(db), unroutedDestination: "operator@rig" }),
        acknowledgeAnswer: async () => {},
        recordHumanAnswer: (input) => repo.recordHumanAnswer(input),
        resolveHumanReply: resolve(),
      });
      const event = { type: "message" as const, user: "UPERSON", channel: "C-ASKS",
        thread_ts: "1.000001", ts: "4.000001", text: "Friday works." };
      await router.route(event);
      await router.route(event);
      expect(repo.getById(ask.qitemId)).toMatchObject({ state: "in-progress", blockedOn: null });
      const answered = repo.listTransitions(ask.qitemId).filter((t) => t.ownerNotificationKind === "human-decision-resolved");
      expect(answered).toHaveLength(1);
      expect(answered[0]?.actorSession).toBe(human);
      const replies = repo.list({ limit: 100 }).filter((r) => r.sourceSession === human && r.tags?.includes("human-answer"));
      expect(replies).toHaveLength(1);
      expect(replies[0]?.destinationSession).toBe("author@rig");
      nextPass();
      await vi.waitFor(() => expect(messages[2]!.text).toMatch(/^Answered/));
    });

    it("returns one inbound reply to a work reminder and resumes it once", async () => {
      const work = await parkedWork();
      timerFires(work.qitemId);
      resumeAndPark(work.qitemId, "worker@rig");
      expect(await sweep()).toBe(1);
      const router = new InboundRouter({
        queue: makeQueuePorts(repo, { loadHumanRegistry: () => registry }), destination: "operator@rig",
        seen: new SeenStore(join(home, "typed-work-seen.jsonl")),
        deadLetter: new DeadLetterStore(join(home, "typed-work-dead.jsonl")),
        resolveSender: () => ({ admitted: true, source: human }),
        resolveRoute: makeThreadRouteResolver({ map: new ThreadSeatMap(db), unroutedDestination: "operator@rig" }),
        acknowledgeAnswer: async () => {},
        recordHumanAnswer: (input) => repo.recordHumanAnswer(input),
        resolveHumanReply: resolve(),
      });
      const event = { type: "message" as const, user: "UPERSON", channel: "C-ASKS",
        thread_ts: "1.000001", ts: "3.000001", text: "Friday works." };
      await router.route(event);
      await router.route(event);
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "in-progress", blockedOn: null });
      const resumed = repo.listTransitions(work.qitemId).filter((t) => t.state === "in-progress"
        && t.actorSession === human && t.transitionNote?.includes("Friday works."));
      expect(resumed).toHaveLength(1);
      expect(resumed[0]?.actorSession).toBe(human);
      // A reply to seat work is ordinary inbound correspondence, not a direct ask's human-answer row.
      const replies = repo.list({ limit: 100 }).filter((r) => r.sourceSession === human && r.tags?.includes("inbound"));
      expect(replies).toHaveLength(1);
      expect(replies[0]?.destinationSession).toBe("worker@rig");
      nextPass();
      await vi.waitFor(() => expect(messages[1]!.text).toMatch(/^Answered/));
    });

    it.each([
      "slack-owner-notification-posted",
      "slack-owner-notification-marked",
      "relay-owner-notification-accepted",
      "slack-owner-notification-transport-failed",
    ])("does not repost a sender-closed notice with a %s receipt", async (prefix) => {
      const row = await repo.create({ sourceSession: "worker@rig", destinationSession: human, summary: "Answer",
        body: "Friday.", humanIntent: "update", nudge: false });
      const key = repo.currentHumanRequiredEpisode(row.qitemId)?.key
        ?? (row.qitemId + ":" + repo.listTransitions(row.qitemId).find((t) => t.ownerNotificationKind)!.transitionId);
      repo.update({ qitemId: row.qitemId, actorSession: "daemon@kernel",
        transitionNote: prefix + " notification_key=" + key + " class=possibly-posted message_ts=1.000001 thread_ts=1.000001" });
      repo.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "done",
        closureReason: "no-follow-on", resolution: "Friday." });
      expect(await sweep()).toBe(0);
    });

    it("does not repost a closed notice after a gateway restart", async () => {
      const row = await repo.create({ sourceSession: "worker@rig", destinationSession: human, summary: "Answer",
        body: "Friday.", humanIntent: "update", nudge: false });
      repo.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "done",
        closureReason: "no-follow-on", resolution: "Friday." });
      expect(await sweep()).toBe(1);
      nextPass();
      expect(await sweep()).toBe(0);
      expect(messages).toHaveLength(1);
    });

    it("uses the time index and reads only recent closed rows' histories", async () => {
      const row = await repo.create({ sourceSession: "worker@rig", destinationSession: human, summary: "Recent answer",
        body: "Friday.", humanIntent: "update", nudge: false });
      repo.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "done",
        closureReason: "no-follow-on", resolution: "Friday." });
      // An ordinary close between seats, in the same window: no owner notification, so its history isn't read.
      const ordinary = await repo.create({ sourceSession: "lead@rig", destinationSession: "worker@rig", summary: "Ordinary work",
        body: "Done between seats.", nudge: false });
      repo.update({ qitemId: ordinary.qitemId, actorSession: "lead@rig", state: "done", closureReason: "no-follow-on" });
      const cols = (db.pragma("table_info(queue_items)") as Array<{ name: string }>).map((c) => c.name);
      const insert = db.prepare("INSERT INTO queue_items (" + cols.join(",") + ") SELECT " + cols.map((c) =>
        c === "qitem_id" ? "?" : c === "ts_updated" || c === "ts_created" ? "'2000-01-01T00:00:00.000Z'" : c)
        .join(",") + " FROM queue_items WHERE qitem_id=?");
      const transition = db.prepare("INSERT INTO queue_transitions(qitem_id,state,actor_session,ts,transition_note)"
        + " VALUES(?,'done','worker@rig','2000-01-01T00:00:00.000Z','retained fixture')");
      db.transaction(() => {
        for (let i = 0; i < 10000; i++) {
          const id = "retained-row-" + i;
          insert.run(id, row.qitemId);
          transition.run(id);
          transition.run(id);
        }
      })();
      const histories = vi.spyOn(repo.transitionLog, "listForQitem");
      const since = new Date(Date.now() - CLOSED_NOTICE_WINDOW_MS).toISOString();
      const found = repo.transitionLog.senderClosedUnpostedEpisodes(since);
      expect(found.map((r) => r.qitemId)).toEqual([row.qitemId]);
      expect(histories.mock.calls.map((c) => c[0])).toEqual([row.qitemId]);
      const plan = JSON.stringify(db.prepare("EXPLAIN QUERY PLAN " + repo.transitionLog.senderClosedCandidatesSql()).all(since));
      expect(plan).toContain("idx_queue_items_ts_updated");
      expect(plan).toContain("idx_queue_transitions_owner_notification_qitem");
      expect(plan).toContain("idx_queue_transitions_archive_owner_notification_qitem");
    });

    it("does not put a later close's resolution on an earlier card", async () => {
      const work = await parkedWork();
      wire.stop();
      repo.update({ qitemId: work.qitemId, actorSession: "worker@rig", state: "done",
        closureReason: "no-follow-on", resolution: "Friday-original-resolution", transitionNote: "Finished." });
      repo.update({ qitemId: work.qitemId, actorSession: "worker@rig", state: "in-progress", reopen: true,
        transitionNote: "Reopening." });
      repo.update({ qitemId: work.qitemId, actorSession: "worker@rig", state: "blocked", blockedOn: human,
        transitionNote: "Another question." });
      repo.update({ qitemId: work.qitemId, actorSession: "worker@rig", state: "done",
        closureReason: "no-follow-on", resolution: "Monday-later-resolution", transitionNote: "Second close." });
      start();
      await vi.waitFor(() => expect(updates.length).toBeGreaterThan(0));
      expect(messages[0]!.text).toMatch(/^Done/);
      expect(messages[0]!.text).not.toContain("Monday-later-resolution");
    });

    it("keeps the current resolution after a later note on the closed row", async () => {
      const ask = await repo.create({ sourceSession: "author@rig", destinationSession: human,
        summary: "Which day?", body: "Pick the day.", humanIntent: "decision", nudge: false });
      expect(await sweep()).toBe(1);
      wire.stop();
      repo.update({ qitemId: ask.qitemId, actorSession: "author@rig", state: "done",
        closureReason: "no-follow-on", resolution: "Friday-current-resolution" });
      repo.update({ qitemId: ask.qitemId, actorSession: "reader@rig", transitionNote: "Read the completed answer." });
      start();
      await vi.waitFor(() => expect(updates.length).toBeGreaterThan(0));
      expect(messages[0]!.text).toMatch(/^Done/);
      expect(messages[0]!.text).toContain("Resolution: Friday-current-resolution");
    });

    it("counts an answer kept on the ask: the re-park asks in full, and the earlier card isn't Asked again", async () => {
      const ask = await parkedDecision();
      // The daemon's own note when a person's answer is kept on the ask because its asker's rig isn't known here.
      repo.transitionLog.append({ qitemId: ask.qitemId, state: "blocked", actorSession: "daemon@system",
        transitionNote: `${ANSWER_NOT_RETURNED_PREFIX} lead@elsewhere references an unknown rig, so the answer is kept on ${ask.qitemId}`
          + `\nanswered by: ${human}\nFriday works.` });
      timerFires(ask.qitemId);
      resumeAndPark(ask.qitemId, "author@rig");
      expect(await sweep()).toBe(1);
      expect(messages[2]!.text).not.toContain("Reminder:");
      nextPass();
      await vi.waitFor(() => expect(updates.some((u) => u.ts === messages[1]!.ts)).toBe(true));
      const card = updates.filter((u) => u.ts === messages[1]!.ts).at(-1)!;
      expect(String(card.text).split("\n")[0]).not.toMatch(/^Asked again/);
    });

    it("asks in full, as a new message, when the seat was remapped to another channel since its earlier question", async () => {
      const work = await parkedWork();
      // The seat's channel map now names another channel: the earlier root there can't carry this post (#192).
      saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "C-ASKS", secretsEnvFile: join(home, "fake.env"),
        channelMap: [{ match: "worker@rig", channel: "C-MOVED" }] }, home);
      nextPass();
      timerFires(work.qitemId);
      resumeAndPark(work.qitemId, "worker@rig");
      expect(await sweep()).toBe(1);
      expect(messages[1]!.channel).toBe("C-MOVED");
      expect(messages[1]!.thread_ts).toBeUndefined();
      expect(messages[1]!.text).toContain("Need the person's pick of the release day");
      expect(messages[1]!.text).not.toContain("Reminder:");
    });

    it("posts a closed notice whose resolution passes the status limit once escaped, shortened rather than refused", async () => {
      const row = await repo.create({ sourceSession: "worker@rig", destinationSession: human, summary: "Answer",
        body: "Friday.", humanIntent: "update", nudge: false });
      repo.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "done", closureReason: "no-follow-on",
        resolution: "&".repeat(800) });
      expect(await sweep()).toBe(1);
      expect(messages[0]!.text).toContain("Resolution: &amp;&amp;");
      expect(messages[0]!.text).toContain("… · No answer is needed.");
    });
  });
  it("keeps a long re-asked question complete after its seat moves to another channel", async () => {
    const postAll = async (stage: string) => {
      const alerts = await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listHumanAlerts({});
      expect(alerts).toHaveLength(1);
      for (const alert of alerts) expect(wire.dispatcher.dispatch("post_message", human, alert)).toMatchObject({ ok: true });
      await vi.waitFor(() => {
        for (const a of alerts) expect(repo.transitionLog.hasOwnerNotificationReceipt(a.qitemId, a.notificationKey!), stage + " receipt; messages=" + messages.length + "; last=" + repo.transitionLog.listForQitem(a.qitemId).at(-1)?.transitionNote).toBe(true);
      });
    };
    const body = Array.from({ length: 150 }, (_, i) => "Context-" + i + " belongs in the full release question before the person decides.").join("\n") + "\nEND-OF-QUESTION";
    const work = await repo.create({ sourceSession: "lead@rig", destinationSession: "worker@rig",
      summary: "Long release question", body, nudge: false });
    repo.claim({ qitemId: work.qitemId, destinationSession: "worker@rig" });
    repo.update({ qitemId: work.qitemId, actorSession: "worker@rig", state: "blocked", blockedOn: human,
      transitionNote: "Waiting for the full question's answer." });
    await postAll("initial");
    const before = messages.length;
    expect(before).toBeGreaterThan(1);
    saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "C-ASKS", secretsEnvFile: join(home, "fake.env"),
      channelMap: [{ match: "worker@rig", channel: "C-MOVED" }] }, home);
    nextPass();
    timerFires(work.qitemId);
    resumeAndPark(work.qitemId, "worker@rig");
    await postAll("remapped");
    const moved = messages.slice(before);
    expect(moved.length).toBeGreaterThan(1);
    expect(moved.every((m) => m.channel === "C-MOVED")).toBe(true);
    expect(moved[0]!.thread_ts).toBeUndefined();
    expect(moved.map((m) => m.text).join("\n")).toContain("END-OF-QUESTION");
    expect([...moved.map((m) => m.text).join("\n").matchAll(/Context-(\d+)/g)].map((m) => Number(m[1])))
      .toEqual(Array.from({ length: 150 }, (_, i) => i));
    expect(moved.map((m) => m.text).join("\n")).not.toContain("Reminder:");
  });

});
