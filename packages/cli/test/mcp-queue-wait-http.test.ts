// Real MCP HTTP -> DaemonClient -> daemon routes -> migrated SQLite/event bus.
// Only synthetic grants and rows; no live daemon, model, or seat wake.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client as ModernClient, StreamableHTTPClientTransport as ModernTransport } from "@modelcontextprotocol/client";
import type Database from "better-sqlite3";
import { createTestApp } from "../../daemon/test/helpers/test-app.js";
import { createDb } from "../../daemon/src/db/connection.js";
import { migrate } from "../../daemon/src/db/migrate.js";
import { ALL_MIGRATIONS } from "../../daemon/src/db/all-migrations.js";
import { EventBus } from "../../daemon/src/domain/event-bus.js";
import { QueueRepository } from "../../daemon/src/domain/queue-repository.js";
import { eraseQueue } from "../../daemon/src/domain/queue-erasure.js";
import { SettingsStore } from "../../daemon/src/domain/user-settings/settings-store.js";
import { runStuckSweep } from "../../daemon/src/domain/queue-stuck-sweep.js";
import { OutboxHandler } from "../../daemon/src/domain/outbox-handler.js";
import { getSelfHostId, setSelfHostId } from "../../daemon/src/domain/hosts/fanout-contract.js";
import { makeQueuePorts } from "../../daemon/src/domain/gateway/slack/queue-access.js";
import { SlackNoticeContentDedup } from "../../daemon/src/domain/gateway/slack/notice-content-dedup.js";
import { addHumanFragment, loadHumanRegistry, projectionPath, type LoadResult } from "../../daemon/src/domain/gateway/human-registry.js";
import { addGrant, startMcpHttpServer } from "../src/mcp-http.js";

const LEAD = "lead@team";

describe("bounded rig_queue_show over HTTP", () => {
  let db: Database.Database;
  let home: string;
  let dbPath: string;
  let repo: QueueRepository;
  let bus: EventBus;
  let daemon: ServerType;
  let daemonUrl: string;
  let mcp: Awaited<ReturnType<typeof startMcpHttpServer>>;
  let client: Client;
  let token: string;
  let otherToken: string;
  let recipientRegistered: boolean;
  let recipientConnector: "slack" | "relay";
  let onRegistryRead: (() => void) | undefined;
  let registryUnreadable: boolean;
  let useDiskRegistry: boolean;
  let interceptDaemon: ((request: Request) => Promise<Response | undefined>) | undefined;
  const savedHome = process.env.OPENRIG_HOME;
  const savedDb = process.env.OPENRIG_DB;
  const savedQueueWaitMaxSeconds = process.env.OPENRIG_DAEMON_QUEUE_WAIT_MAX_SECONDS;
  const savedSelf = getSelfHostId();

  beforeEach(async () => {
    delete process.env.OPENRIG_DAEMON_QUEUE_WAIT_MAX_SECONDS;
    home = fs.mkdtempSync(path.join(os.tmpdir(), "queue-wait-"));
    process.env.OPENRIG_HOME = home;
    dbPath = path.join(home, "queue.sqlite");
    process.env.OPENRIG_DB = dbPath;
    db = createDb(dbPath);
    migrate(db, ALL_MIGRATIONS);
    db.prepare("INSERT INTO self_host_identity VALUES (1, 'queue-wait-fixture', '', '')").run();
    setSelfHostId("queue-wait-fixture");
    bus = new EventBus(db);
    recipientRegistered = true;
    recipientConnector = "slack";
    onRegistryRead = undefined;
    registryUnreadable = false;
    useDiskRegistry = false;
    interceptDaemon = undefined;
    repo = makeRepo();
    daemon = await startDaemon(0);
    daemonUrl = `http://127.0.0.1:${(daemon.address() as AddressInfo).port}`;
    const tokenFile = path.join(home, "tokens.json");
    token = await addGrant(tokenFile, { name: "lead", seat: LEAD, rigs: [], roots: [], workspace: false, owner: false, person: "fixture-person" });
    otherToken = await addGrant(tokenFile, { name: "other", seat: "other@elsewhere", rigs: [], roots: [], workspace: false, owner: false });
    mcp = await startMcpHttpServer({ daemonUrl, host: "127.0.0.1", port: 0, tokenFile });
    client = new Client({ name: "wait-fixture", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(mcp.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  });

  function loadPeople(): LoadResult {
    onRegistryRead?.();
    if (useDiskRegistry) return loadHumanRegistry(home);
    if (registryUnreadable) return { ok: false, error: "fixture registry unreadable" };
    return { ok: true, entities: recipientRegistered
      ? [{ entityId: "fixture-person", class: "human", address: "fixture-person@external", displayName: "Fixture Person",
        connectorBindings: [{ kind: recipientConnector, connectorRef: "fixture", secretsRef: "fixture", role: "primary", handle: "U123456" }],
        prefs: { deliveryClass: "A" } }] : [] };
  }

  function makeRepo() {
    const queue = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: loadPeople });
    queue.attachOutbox(new OutboxHandler(db));
    return queue;
  }

  function startDaemon(port: number) {
    const settingsStore = new SettingsStore(path.join(home, "config.json"));
    const { app } = createTestApp(db, { appDeps: { queueRepo: repo, eventBus: bus, settingsStore } });
    return new Promise<ServerType>(resolve => {
      const server = serve({ fetch: async (request, env) => {
        return await interceptDaemon?.(request) ?? app.fetch(request, env);
      }, port, hostname: "127.0.0.1" }, () => resolve(server));
    });
  }

  function stopDaemon() {
    return new Promise<void>(resolve => { daemon.closeAllConnections(); daemon.close(() => resolve()); });
  }

  afterEach(async () => {
    await client?.close();
    await mcp?.close();
    await stopDaemon();
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
    if (savedHome === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = savedHome;
    if (savedDb === undefined) delete process.env.OPENRIG_DB; else process.env.OPENRIG_DB = savedDb;
    if (savedQueueWaitMaxSeconds === undefined) delete process.env.OPENRIG_DAEMON_QUEUE_WAIT_MAX_SECONDS;
    else process.env.OPENRIG_DAEMON_QUEUE_WAIT_MAX_SECONDS = savedQueueWaitMaxSeconds;
    setSelfHostId(savedSelf);
  });

  const create = (qitemId: string, destinationSession = LEAD) => repo.create({ qitemId, sourceSession: destinationSession, destinationSession, body: "Question", nudge: false });
  const answer = (qitemId: string) => repo.update({ qitemId, actorSession: LEAD, state: "done", closureReason: "no-follow-on", resolution: "The lead answer", nudge: false });
  const show = (qitemId: string, waitSeconds?: number, signal?: AbortSignal) => client.callTool({ name: "rig_queue_show", arguments: { qitemId, ...(waitSeconds === undefined ? {} : { waitSeconds }) } }, undefined, { signal });
  const raw = (key: string | undefined, body: unknown, signal?: AbortSignal) => fetch(mcp.url, {
    method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify(body), signal,
  });

  const lateQuestion = async (qitemId: string, expectedState = "waiting") => {
    const result = await client.callTool({ name: "rig_queue_create", arguments: {
      qitemId, destination: LEAD, body: "Question", lateAnswer: true,
    } });
    expect(result.isError, JSON.stringify(result.structuredContent ?? result.content)).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ qitemId, lateAnswer: { state: expectedState } });
    return (result.structuredContent?.lateAnswer as { deliveryId: string }).deliveryId;
  };
  const lateAnswer = (qitemId: string, sender = LEAD) => fetch(`${daemonUrl}/api/queue/${qitemId}/update`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": sender },
    body: JSON.stringify({ state: "done", closureReason: "no-follow-on", resolution: "The lead answer" }),
  });
  const lateStatus = async (qitemId: string) => (await (await fetch(`${daemonUrl}/api/queue/${qitemId}`)).json()).lateAnswer;
  const stop = (id: string, principal = "lead", recipient = "fixture-person@external") => fetch(`${daemonUrl}/api/queue/${id}/wait-stopped`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": LEAD,
      "X-OpenRig-Principal": JSON.stringify({ source: "file", id: principal }) },
    body: JSON.stringify({ recipient }),
  });
  const rawWait = (qitemId: string, id: number, signal: AbortSignal, waitSeconds = 50) => raw(token, {
    jsonrpc: "2.0", id, method: "tools/call", params: { name: "rig_queue_show", arguments: { qitemId, waitSeconds } },
  }, signal).catch(() => undefined);
  const manualUpdate = (deliveryId: string, body = "Manual lead update") => fetch(`${daemonUrl}/api/queue/create`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": LEAD },
    body: JSON.stringify({ qitemId: deliveryId, destinationSession: "fixture-person@external", humanIntent: "update", body, summary: body }),
  });
  const gatewayNotices = () => makeQueuePorts(repo, { loadHumanRegistry: loadPeople }).listHumanAlerts({});

  describe("conversation answer wait", () => {
    const question = async (id: string, position: number, conversationId = "call-one", lateAnswer = true) => {
      const result = await client.callTool({ name: "rig_queue_create", arguments: {
        qitemId: id, destination: LEAD, body: "Question", lateAnswer,
        answerConversation: { id: conversationId, position },
      } });
      expect(result.isError, JSON.stringify(result.structuredContent)).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ answerConversation: { id: conversationId, position } });
      return result;
    };
    const next = (conversationId = "call-one", confirmedAnswerIds: string[] = [], waitSeconds = 0) =>
      client.callTool({ name: "rig_queue_show", arguments: { conversationId, confirmedAnswerIds, waitSeconds } });
    const answerId = (result: Awaited<ReturnType<typeof next>>) => {
      const id = result.structuredContent?.answerId;
      if (typeof id !== "string") throw new Error("Expected identifiable answer");
      return id;
    };
    const conversationRequest = (action: "read" | "stop", body: unknown = {}) => fetch(`${daemonUrl}/api/queue/answer-conversations/call-one/${action}`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": LEAD,
        "X-OpenRig-Principal": JSON.stringify({ source: "file", id: "lead" }) },
      body: JSON.stringify(body),
    });

    it.each([".", ".."])("refuses an unaddressable conversation before creating its question: %s", async conversationId => {
      const result = await client.callTool({ name: "rig_queue_create", arguments: {
        qitemId: "qitem-unaddressable", destination: LEAD, body: "Question",
        answerConversation: { id: conversationId, position: 0 },
      } });
      expect(result.isError).toBe(true);
      expect(repo.getById("qitem-unaddressable")).toBeNull();
    });

    it.each([".call", "call..two", "会話 🧭 / % ? #"])("keeps addressable conversation names usable: %s", async conversationId => {
      await question("qitem-addressable", 0, conversationId, false);
      await lateAnswer("qitem-addressable");
      const answer = await next(conversationId);
      expect(answer.structuredContent).toMatchObject({ outcome: "answer", item: { qitemId: "qitem-addressable" } });
      const stopped = await client.callTool({ name: "rig_queue_show", arguments: {
        conversationId, stop: true, confirmedAnswerIds: [answerId(answer)],
      } });
      expect(stopped.structuredContent).toMatchObject({ outcome: "stopped" });
    });

    it.each(["read", "stop"] as const)("rejects an array body before changing the conversation on %s", async action => {
      await question("qitem-array-body", 0);
      expect((await conversationRequest(action, [])).status).toBe(400);
      expect((await next()).structuredContent).toMatchObject({ outcome: "waiting" });
      expect(await lateStatus("qitem-array-body")).toMatchObject({ state: "waiting" });
    });

    it("wakes an overlapping read after receipts advance a reopened question, only after commit", async () => {
      await question("qitem-receipt-a", 0, "call-one", false);
      await question("qitem-receipt-b", 1, "call-one", false);
      await lateAnswer("qitem-receipt-a");
      const offered = answerId(await next());
      repo.update({ qitemId: "qitem-receipt-a", actorSession: LEAD, state: "pending", reopen: true, transitionNote: "Recheck answer" });
      await lateAnswer("qitem-receipt-b");
      const subscriptions = bus.subscriberCount;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        let received = false;
        const waiting = next("call-one", [], 50).then(result => { received = true; return result; });
        void waiting.catch(() => undefined);
        await vi.waitFor(() => expect(bus.subscriberCount).toBe(subscriptions + 1));
        // An invalid companion receipt must roll back the valid receipt without waking the other reader.
        expect((await conversationRequest("read", { confirmedAnswerIds: [offered, "never-offered"] })).status).toBe(400);
        expect(received).toBe(false);
        expect((await next()).structuredContent).toMatchObject({ outcome: "waiting" });
        const confirming = await next("call-one", [offered]);
        expect(confirming.structuredContent).toMatchObject({ outcome: "answer", item: { qitemId: "qitem-receipt-b" } });
        await vi.waitFor(() => expect(received).toBe(true), { timeout: 5_000 });
        expect(answerId(await waiting)).toBe(answerId(confirming));
        expect(bus.subscriberCount).toBe(subscriptions);
      } finally { vi.useRealTimers(); }
    });

    it("wakes a parked reader when erasure removes the pending question ahead of an answer", async () => {
      await question("qitem-erasure-wake-a", 0, "call-one", false);
      await question("qitem-erasure-wake-b", 1, "call-one", false);
      await lateAnswer("qitem-erasure-wake-b");
      const subscriptions = bus.subscriberCount;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        let received = false;
        const waiting = next("call-one", [], 50).then(result => { received = true; return result; });
        // A failed wake assertion must still let fixture shutdown reject the request without an unhandled rejection.
        void waiting.catch(() => undefined);
        await vi.waitFor(() => expect(bus.subscriberCount).toBe(subscriptions + 1));
        const erase = (apply: boolean) => fetch(`${daemonUrl}/api/queue/erase`, {
          method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": LEAD },
          body: JSON.stringify({ ids: ["qitem-erasure-wake-a"], apply }),
        });
        expect((await erase(false)).status).toBe(200);
        expect(received).toBe(false);
        expect((await next()).structuredContent).toMatchObject({ outcome: "waiting" });
        db.exec(`CREATE TRIGGER fail_waited_erasure BEFORE DELETE ON queue_items
          WHEN OLD.qitem_id = 'qitem-erasure-wake-a' BEGIN SELECT RAISE(ABORT, 'fixture erasure failure'); END`);
        expect((await erase(true)).status).toBe(500);
        expect(received).toBe(false);
        expect((await next()).structuredContent).toMatchObject({ outcome: "waiting" });
        db.exec("DROP TRIGGER fail_waited_erasure");
        const erased = await erase(true);
        expect(erased.status, await erased.text()).toBe(200);
        await vi.waitFor(() => expect(received).toBe(true), { timeout: 5_000 });
        const result = await waiting;
        expect(result.structuredContent).toMatchObject({ outcome: "answer", item: { qitemId: "qitem-erasure-wake-b" } });
        expect(repo.getById("qitem-erasure-wake-a")).toBeNull();
        expect(answerId(await next())).toBe(answerId(result));
        expect(db.prepare("SELECT 1 FROM events WHERE type = 'queue.answer_conversation_changed'").get()).toBeUndefined();
      } finally { vi.useRealTimers(); }
    });

    it.each(["timeout", "cancel", "disconnect"] as const)("review r2: accepted attention remains idempotent after reopening while B waits: %s", async mode => {
      await question("qitem-r2-att-a", 0, "call-one", false);
      await question("qitem-r2-att-b", 1);
      await question("qitem-r2-att-c", 2);
      repo.update({ qitemId: "qitem-r2-att-a", actorSession: LEAD, state: "canceled" });
      const attentionId = (await next()).structuredContent?.attentionId;
      expect(typeof attentionId).toBe("string");
      await lateAnswer("qitem-r2-att-c");
      const subscriptions = bus.subscriberCount;
      const controller = new AbortController();
      const waiting = raw(token, { jsonrpc: "2.0", id: 201, method: "tools/call", params: {
        name: "rig_queue_show", arguments: { conversationId: "call-one", confirmedAttentionIds: [attentionId], waitSeconds: mode === "timeout" ? 1 : 50 },
      } }, controller.signal).catch(() => undefined);
      await expect.poll(() => bus.subscriberCount).toBe(subscriptions + 1);
      repo.update({ qitemId: "qitem-r2-att-a", actorSession: LEAD, state: "pending", reopen: true, transitionNote: "new work after acknowledgement" });
      if (mode === "cancel") await raw(token, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 201 } });
      if (mode === "disconnect") controller.abort();
      await waiting;
      await expect.poll(async () => (await lateStatus("qitem-r2-att-b")).state).toBe("waiting-for-answer");
      expect(await lateStatus("qitem-r2-att-c")).toMatchObject({ state: "queued" });
      expect((await conversationRequest("stop", { confirmedAttentionIds: [attentionId] })).status).toBe(200);
    });

    it.each(["answer", "attention"] as const)("review r2: a successful read does not resend an erased %s confirmation on timeout", async kind => {
      await question("qitem-r2-erase-a", 0, "call-one", false);
      await question("qitem-r2-erase-b", 1);
      if (kind === "answer") await lateAnswer("qitem-r2-erase-a");
      else repo.update({ qitemId: "qitem-r2-erase-a", actorSession: LEAD, state: "canceled" });
      const offered = await next();
      const receipt = kind === "answer" ? { confirmedAnswerIds: [answerId(offered)] }
        : { confirmedAttentionIds: [offered.structuredContent?.attentionId] };
      const subscriptions = bus.subscriberCount;
      const waiting = client.callTool({ name: "rig_queue_show", arguments: { conversationId: "call-one", ...receipt, waitSeconds: 1 } });
      await expect.poll(() => bus.subscriberCount).toBe(subscriptions + 1);
      await eraseQueue(db, { scope: { kind: "ids", entries: [{ qitemId: "qitem-r2-erase-a", action: "delete" }] },
        apply: true, nowIso: new Date().toISOString() });
      const result = await waiting;
      expect(result.structuredContent).toMatchObject({ outcome: "timeout", followUps: [{ qitemId: "qitem-r2-erase-b", followUp: "recorded" }] });
      expect(repo.getById("qitem-r2-erase-a")).toBeNull();
      expect(await lateStatus("qitem-r2-erase-b")).toMatchObject({ state: "waiting-for-answer" });
    });

    it.each(["read", "stop"] as const)("review r2: mixed confirmation refusal rolls back all receipts on %s", async action => {
      await question("qitem-r2-mixed-a", 0, "call-one", false);
      await question("qitem-r2-mixed-b", 1);
      await lateAnswer("qitem-r2-mixed-a");
      const id = answerId(await next());
      expect((await conversationRequest(action, { confirmedAnswerIds: [id], confirmedAttentionIds: ["never-offered"] })).status).toBe(400);
      expect(answerId(await next())).toBe(id);
      expect(await lateStatus("qitem-r2-mixed-b")).toMatchObject({ state: "waiting" });
    });

    it.each(["cancel", "disconnect"] as const)("review r2: erasure after confirmation cannot strand B when the read response is lost: %s", async mode => {
      await question("qitem-r2-lost-a", 0, "call-one", false);
      await question("qitem-r2-lost-b", 1);
      await lateAnswer("qitem-r2-lost-a");
      const id = answerId(await next());
      const subscriptions = bus.subscriberCount;
      const controller = new AbortController();
      const waiting = raw(token, { jsonrpc: "2.0", id: 202, method: "tools/call", params: {
        name: "rig_queue_show", arguments: { conversationId: "call-one", confirmedAnswerIds: [id], waitSeconds: 50 },
      } }, controller.signal).catch(() => undefined);
      await expect.poll(() => bus.subscriberCount).toBe(subscriptions + 1);
      await eraseQueue(db, { scope: { kind: "ids", entries: [{ qitemId: "qitem-r2-lost-a", action: "delete" }] },
        apply: true, nowIso: new Date().toISOString() });
      if (mode === "cancel") await raw(token, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 202 } });
      else controller.abort();
      await waiting;
      await expect.poll(async () => (await lateStatus("qitem-r2-lost-b")).state).toBe("waiting-for-answer");
    });

    it.each([null, 7, {}])("review r2: malformed recipient refuses before confirming an answer: %s", async recipient => {
      await question("qitem-r2-recipient-a", 0, "call-one", false);
      await lateAnswer("qitem-r2-recipient-a");
      const id = answerId(await next());
      expect((await conversationRequest("stop", { recipient, confirmedAnswerIds: [id] })).status).toBe(400);
      expect(answerId(await next())).toBe(id);
    });

    it("review r2: an event-filter database error releases its waiting request immediately", async () => {
      await question("qitem-r2-filter", 0, "call-one", false);
      const subscriptions = bus.subscriberCount;
      const waiting = conversationRequest("read", { waitSeconds: 50 });
      await expect.poll(() => bus.subscriberCount).toBe(subscriptions + 1);
      db.exec("DROP TABLE queue_answer_questions");
      bus.publishTransient({ type: "queue.updated", qitemId: "qitem-r2-filter", fromState: "pending", toState: "pending",
        closureReason: null, closureTarget: null, actorSession: LEAD, summary: "fixture event" });
      expect((await waiting).status).toBe(500);
      expect(bus.subscriberCount).toBe(subscriptions);
    });

    it.each([["answer", "recipient"], ["answer", "database"], ["attention", "recipient"], ["attention", "database"]] as const)
    ("review r2: refused or failed stop rolls back its valid %s confirmation: %s", async (kind, failure) => {
      await question("qitem-r2-stop-a", 0, "call-one", false);
      await question("qitem-r2-stop-b", 1);
      if (kind === "answer") await lateAnswer("qitem-r2-stop-a");
      else repo.update({ qitemId: "qitem-r2-stop-a", actorSession: LEAD, state: "canceled" });
      const offered = await next();
      const receipts = kind === "answer" ? { confirmedAnswerIds: [answerId(offered)] }
        : { confirmedAttentionIds: [offered.structuredContent?.attentionId] };
      if (failure === "database") db.exec(`CREATE TRIGGER fail_r2_stop BEFORE UPDATE OF stopped ON queue_late_answers
        BEGIN SELECT RAISE(ABORT, 'fixture stop failure'); END`);
      const result = await conversationRequest("stop", { ...receipts, ...(failure === "recipient" ? { recipient: "wrong@external" } : {}) });
      expect(result.status).toBe(failure === "recipient" ? 400 : 500);
      const retried = (await next()).structuredContent;
      expect(retried?.answerId).toBe(offered.structuredContent?.answerId);
      expect(retried?.attentionId).toBe(offered.structuredContent?.attentionId);
      expect(await lateStatus("qitem-r2-stop-b")).toMatchObject({ state: "waiting" });
    });

    it("review repair: stopping from another request wakes a pending reader without late-answer opt-in", async () => {
      await question("qitem-concurrent-stop", 0, "call-one", false);
      const subscriptions = bus.subscriberCount;
      const waiting = next("call-one", [], 50);
      await expect.poll(() => bus.subscriberCount).toBe(subscriptions + 1);
      expect((await conversationRequest("stop")).status).toBe(200);
      expect((await waiting).structuredContent).toMatchObject({ outcome: "stopped" });
      expect(bus.subscriberCount).toBe(subscriptions);
      expect(db.prepare("SELECT 1 FROM events WHERE type IN ('queue.answer_conversation_stopped', 'queue.answer_conversation_changed')").get()).toBeUndefined();
    });

    it("review repair: native stop uses the stored recipient when omitted and refuses a mismatch before stopping", async () => {
      await question("qitem-native-stop", 0);
      expect((await conversationRequest("stop", { recipient: "other@external" })).status).toBe(400);
      expect((await next()).structuredContent).toMatchObject({ outcome: "waiting" });
      const stopped = await conversationRequest("stop");
      expect(stopped.status).toBe(200);
      expect(await stopped.json()).toEqual({ followUps: [{ qitemId: "qitem-native-stop", followUp: "recorded" }] });
      await lateAnswer("qitem-native-stop");
      expect(await lateStatus("qitem-native-stop")).toMatchObject({ state: "queued" });
    });

    it("review repair: bad confirmations are 400 while a database failure is 500", async () => {
      await question("qitem-native-errors", 0, "call-one", false);
      const refused = await conversationRequest("read", { confirmedAnswerIds: ["never-offered"] });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ error: "answer_conversation_refused" });
      const invalidPosition = await fetch(`${daemonUrl}/api/queue/create`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": LEAD,
          "X-OpenRig-Principal": JSON.stringify({ source: "file", id: "lead" }) },
        body: JSON.stringify({ qitemId: "qitem-invalid-position", destinationSession: LEAD, body: "Question",
          answerConversation: { id: "call-one", position: -1 } }),
      });
      expect(invalidPosition.status).toBe(400);
      expect(repo.getById("qitem-invalid-position")).toBeNull();
      await lateAnswer("qitem-native-errors");
      db.exec("CREATE TRIGGER fail_offer BEFORE INSERT ON queue_answer_offers BEGIN SELECT RAISE(ABORT, 'fixture database failure'); END");
      expect((await conversationRequest("read")).status).toBe(500);
    });

    it("review repair: a failed stop rolls back every member's flags and recovery before a retry", async () => {
      await question("qitem-rollback-a", 0);
      await question("qitem-rollback-b", 1);
      await lateAnswer("qitem-rollback-b");
      db.exec(`CREATE TRIGGER fail_stop BEFORE UPDATE OF stopped ON queue_late_answers
        WHEN NEW.question_id = 'qitem-rollback-b' BEGIN SELECT RAISE(ABORT, 'fixture stop failure'); END`);
      expect((await conversationRequest("stop")).status).toBe(500);
      expect((await next()).structuredContent).toMatchObject({ outcome: "waiting" });
      expect(await lateStatus("qitem-rollback-a")).toMatchObject({ state: "waiting" });
      expect(await lateStatus("qitem-rollback-b")).toMatchObject({ state: "waiting" });
      expect(await gatewayNotices()).toEqual([]);
      db.exec("DROP TRIGGER fail_stop");
      expect((await conversationRequest("stop")).status).toBe(200);
      expect(await lateStatus("qitem-rollback-b")).toMatchObject({ state: "queued" });
    });

    it("review repair: erased answer content can be acknowledged without restoring it or acknowledging a reopened question", async () => {
      await question("qitem-scrub-a", 0, "call-one", false);
      await question("qitem-scrub-b", 1, "call-one", false);
      await lateAnswer("qitem-scrub-a");
      await next();
      await eraseQueue(db, { scope: { kind: "ids", entries: [{ qitemId: "qitem-scrub-a", action: "scrub" }] },
        apply: true, nowIso: new Date().toISOString() });
      await lateAnswer("qitem-scrub-b");
      const erased = await next();
      expect(erased.structuredContent).toMatchObject({ outcome: "attention", item: { contentErasedAt: expect.any(String) } });
      expect(JSON.stringify(erased)).not.toContain("The lead answer");
      const attentionId = erased.structuredContent?.attentionId;
      expect(typeof attentionId).toBe("string");
      repo.update({ qitemId: "qitem-scrub-a", actorSession: LEAD, state: "pending", reopen: true, transitionNote: "needs a new answer" });
      expect((await conversationRequest("read", { confirmedAttentionIds: [attentionId] })).status).toBe(400);
      repo.update({ qitemId: "qitem-scrub-a", actorSession: LEAD, state: "canceled" });
      const final = await next();
      const acknowledged = await conversationRequest("read", { confirmedAttentionIds: [final.structuredContent?.attentionId] });
      expect(acknowledged.status).toBe(200);
      expect(await acknowledged.json()).toMatchObject({ outcome: "answer", item: { qitemId: "qitem-scrub-b" } });
    });

    it("review repair: acknowledges a final non-answer without acknowledging a blocked question", async () => {
      await question("qitem-final-a", 0);
      await question("qitem-final-b", 1);
      await repo.handoff({ qitemId: "qitem-final-a", fromSession: LEAD, toSession: "other@team", nudge: false });
      await lateAnswer("qitem-final-b");
      const a = await next();
      expect(a.structuredContent).toMatchObject({ outcome: "attention", item: { qitemId: "qitem-final-a" } });
      const attentionId = a.structuredContent?.attentionId;
      expect(typeof attentionId).toBe("string");
      expect(a.structuredContent).not.toHaveProperty("answerId");
      const b = await client.callTool({ name: "rig_queue_show", arguments: {
        conversationId: "call-one", confirmedAttentionIds: [attentionId],
      } });
      expect(b.structuredContent).toMatchObject({ outcome: "answer", item: { qitemId: "qitem-final-b" } });
      await question("qitem-blocked-a", 0, "blocked");
      repo.update({ qitemId: "qitem-blocked-a", actorSession: LEAD, state: "blocked", blockedOn: "external:fixture" });
      expect((await next("blocked")).structuredContent).not.toHaveProperty("attentionId");
    });

    it("review repair: lowered wait ceiling keeps the error and recovers every unheard question", async () => {
      const store = new SettingsStore(path.join(home, "config.json"));
      store.set("daemon.queue_wait_max_seconds", "65");
      await question("qitem-ceiling-a", 0);
      await question("qitem-ceiling-b", 1);
      await lateAnswer("qitem-ceiling-b");
      store.set("daemon.queue_wait_max_seconds", "50");
      expect(await next("call-one", [], 65)).toMatchObject({ isError: true, structuredContent: {
        code: "invalid_wait_seconds", followUps: [
          { qitemId: "qitem-ceiling-a", followUp: "recorded" },
          { qitemId: "qitem-ceiling-b", followUp: "recorded" },
        ],
      } });
      expect(await lateStatus("qitem-ceiling-a")).toMatchObject({ state: "waiting-for-answer" });
      expect(await lateStatus("qitem-ceiling-b")).toMatchObject({ state: "queued" });
    });

    it("review repair: a committed stop already contains B's recovery when the first notification is delivered", async () => {
      await question("qitem-durable-stop-a", 0);
      await question("qitem-durable-stop-b", 1);
      await lateAnswer("qitem-durable-stop-b");
      let crashImage: Buffer | undefined;
      let notifiedInTransaction = false;
      const unsubscribe = bus.subscribe(event => {
        if (!crashImage && "qitemId" in event && typeof event.qitemId === "string"
          && event.qitemId.endsWith("-follow-up")) {
          notifiedInTransaction = db.inTransaction;
          crashImage = db.serialize();
        }
      });
      await client.callTool({ name: "rig_queue_show", arguments: { conversationId: "call-one", stop: true } });
      unsubscribe();
      if (!crashImage) throw new Error("Expected a committed stop notification");
      expect(notifiedInTransaction).toBe(false);
      const crashPath = path.join(home, "interrupted-stop.sqlite");
      fs.writeFileSync(crashPath, crashImage);
      const reopened = createDb(crashPath);
      try {
        const recovered = new QueueRepository(reopened, new EventBus(reopened), { validateRig: () => true, loadHumanRegistry: loadPeople });
        recovered.attachOutbox(new OutboxHandler(reopened));
        const b = recovered.getById("qitem-durable-stop-b");
        if (!b) throw new Error("Missing retained question");
        const status = recovered.lateAnswerStatus(b);
        expect(status).toMatchObject({ state: "queued" });
        expect(recovered.getById(status?.deliveryId ?? "")).toMatchObject({ body: "The lead answer" });
      } finally { reopened.close(); }
    });

    it.each([false, true])("review repair: a corrected answer keeps X confirmable on a final stop and recovers B (lateAnswer=%s)", async optedIn => {
      await question("qitem-corrected-a", 0, "call-one", optedIn);
      await question("qitem-corrected-b", 1);
      await lateAnswer("qitem-corrected-a");
      const x = answerId(await next());
      repo.update({ qitemId: "qitem-corrected-a", actorSession: LEAD, state: "pending", reopen: true, transitionNote: "correct answer" });
      const corrected = await fetch(`${daemonUrl}/api/queue/qitem-corrected-a/update`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": LEAD },
        body: JSON.stringify({ state: "done", closureReason: "no-follow-on", resolution: "Corrected answer" }),
      });
      expect(corrected.status).toBe(200);
      const y = await next();
      expect(y.structuredContent).toMatchObject({ outcome: "answer", item: { resolution: expect.stringContaining("Corrected answer") } });
      expect(y.structuredContent?.attentionId).toBeUndefined();
      expect(answerId(y)).not.toBe(x);
      const ended = await client.callTool({ name: "rig_queue_show", arguments: {
        conversationId: "call-one", stop: true, confirmedAnswerIds: [x],
      } });
      expect(ended.isError).not.toBe(true);
      expect(ended.structuredContent).toMatchObject({ outcome: "stopped", followUps: [
        { qitemId: "qitem-corrected-b", followUp: "recorded" },
      ] });
      expect(await lateStatus("qitem-corrected-b")).toMatchObject({ state: "waiting-for-answer" });
    });

    it.each([
      { confirmed: "original", lateAnswer: true }, { confirmed: "corrected", lateAnswer: true },
      { confirmed: "original", lateAnswer: false }, { confirmed: "corrected", lateAnswer: false },
    ])("keeps corrected answer text stable after manual fallback: %j", async ({ confirmed, lateAnswer: optedIn }) => {
      const id = "qitem-correction-fallback";
      await question(id, 0, "call-one", optedIn);
      expect((await lateAnswer(id)).status).toBe(200);
      const original = answerId(await next());
      repo.update({ qitemId: id, actorSession: LEAD, state: "pending", reopen: true, transitionNote: "correct answer" });
      const words = "Corrected answer 🧭";
      const closed = await fetch(`${daemonUrl}/api/queue/${id}/update`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": LEAD },
        body: JSON.stringify({ state: "done", closureReason: "no-follow-on", resolution: words }),
      });
      expect(closed.status).toBe(200);
      const corrected = await next();
      const correctedId = answerId(corrected);
      expect(corrected.structuredContent).toMatchObject({ outcome: "answer", item: { resolution: words } });
      expect(correctedId).not.toBe(original);

      const fallback = await fetch(`${daemonUrl}/api/queue/${id}/fallback`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": LEAD },
        body: JSON.stringify({ fallbackDestination: LEAD, reason: "manual" }),
      });
      expect(fallback.status).toBe(200);
      expect(repo.getById(id)?.resolution).toContain("fallback: manual");
      for (let read = 0; read < 2; read++) {
        expect((await next()).structuredContent).toMatchObject({
          outcome: "answer", answerId: correctedId, item: { resolution: words },
        });
      }
      const ended = await client.callTool({ name: "rig_queue_show", arguments: {
        conversationId: "call-one", stop: true, confirmedAnswerIds: [confirmed === "original" ? original : correctedId],
      } });
      expect(ended.isError).not.toBe(true);
      expect(ended.structuredContent).toMatchObject({ outcome: "stopped", followUps: [] });
    });

    it("review repair: an erased follow-up leaves its member unconfirmed without rolling back B recovery", async () => {
      await question("qitem-erased-follow-up-a", 0);
      await question("qitem-erased-follow-up-b", 1);
      expect((await stop("qitem-erased-follow-up-a")).status).toBe(200);
      const followUpId: unknown = (await lateStatus("qitem-erased-follow-up-a")).followUpId;
      if (typeof followUpId !== "string") throw new Error("Expected A's single-question follow-up");
      repo.update({ qitemId: followUpId, actorSession: LEAD, state: "done", closureReason: "no-follow-on" });
      await eraseQueue(db, { scope: { kind: "ids", entries: [{ qitemId: followUpId, action: "delete" }] },
        apply: true, nowIso: new Date().toISOString() });
      expect(repo.getById(followUpId)).toBeNull();
      expect((await lateAnswer("qitem-erased-follow-up-b")).status).toBe(200);

      const ended = await client.callTool({ name: "rig_queue_show", arguments: { conversationId: "call-one", stop: true } });
      expect(ended.isError, JSON.stringify(ended.structuredContent)).not.toBe(true);
      expect(ended.structuredContent).toMatchObject({ outcome: "stopped", followUps: [
        { qitemId: "qitem-erased-follow-up-a", followUp: "unconfirmed" },
        { qitemId: "qitem-erased-follow-up-b", followUp: "recorded" },
      ] });
      expect((await next()).structuredContent).toMatchObject({ outcome: "stopped" });
      expect(await lateStatus("qitem-erased-follow-up-a")).toMatchObject({ state: "waiting-for-answer" });
      const b = await lateStatus("qitem-erased-follow-up-b");
      expect(b).toMatchObject({ state: "queued" });
      expect(repo.getById(b.deliveryId)).toMatchObject({ body: "The lead answer" });
      expect(repo.getById(followUpId)).toBeNull();
      await expect(repo.create({ qitemId: followUpId, sourceSession: LEAD, destinationSession: LEAD, body: "Must stay erased" }))
        .rejects.toMatchObject({ code: "qitem_erased" });
    });

    it("an erased follow-up cannot roll back a later lead close when gateway staging fails", async () => {
      const id = "qitem-erased-later-close";
      await question(id, 0);
      expect((await stop(id)).status).toBe(200);
      const followUpId: unknown = (await lateStatus(id)).followUpId;
      if (typeof followUpId !== "string") throw new Error("Expected the stopped question's follow-up");
      repo.update({ qitemId: followUpId, actorSession: LEAD, state: "done", closureReason: "no-follow-on" });
      await eraseQueue(db, { scope: { kind: "ids", entries: [{ qitemId: followUpId, action: "delete" }] },
        apply: true, nowIso: new Date().toISOString() });
      db.exec(`CREATE TRIGGER fail_gateway_stage BEFORE INSERT ON queue_items
        WHEN NEW.qitem_id = (SELECT delivery_id FROM queue_late_answers WHERE question_id = 'qitem-erased-later-close')
        BEGIN SELECT RAISE(ABORT, 'fixture gateway staging failure'); END`);
      const closed = await lateAnswer(id);
      const result = await closed.json();
      expect({ status: closed.status, result, item: repo.getById(id) }).toMatchObject({
        status: 200, item: { state: "done", resolution: "The lead answer" },
      });
      const { deliveryId } = await lateStatus(id);
      expect(await lateStatus(id)).toMatchObject({ state: "manual-required", hasAnswer: true, deliveryOutcome: null });
      expect(await lateStatus(id)).not.toHaveProperty("followUpId");
      expect(repo.getById(deliveryId)).toBeNull();
      const offered = await next();
      const offeredId = answerId(offered);
      expect((await next()).structuredContent).toMatchObject({ outcome: "answer", answerId: offeredId,
        item: { resolution: "The lead answer" } });
      const stopped = await conversationRequest("stop");
      expect(stopped.status).toBe(200);
      expect(await stopped.json()).toEqual({ followUps: [{ qitemId: id, followUp: "unconfirmed" }] });
      expect(repo.getById(followUpId)).toBeNull();

      db.exec("DROP TRIGGER fail_gateway_stage");
      expect((await stop(id)).status).toBe(200);
      expect(await lateStatus(id)).toMatchObject({ state: "queued", hasAnswer: true });
      expect(repo.getById(deliveryId)).toMatchObject({ body: "The lead answer" });
      expect(repo.getById(followUpId)).toBeNull();
      await expect(repo.create({ qitemId: followUpId, sourceSession: LEAD, destinationSession: LEAD, body: "Must stay erased" }))
        .rejects.toMatchObject({ code: "qitem_erased" });
    });

    it.each(["unverified", "other-actor"])("review repair: an opted-in correction from %s is attention rather than an answer", async source => {
      await question("qitem-untrusted-correction", 0);
      expect((await lateAnswer("qitem-untrusted-correction")).status).toBe(200);
      const original = answerId(await next());
      repo.update({ qitemId: "qitem-untrusted-correction", actorSession: LEAD, state: "pending", reopen: true,
        transitionNote: "correction requiring authorization" });
      repo.update({ qitemId: "qitem-untrusted-correction", actorSession: source === "unverified" ? LEAD : "other@team",
        identityProvenance: source === "unverified" ? undefined : "transport:v1",
        state: "done", closureReason: "no-follow-on", resolution: "Untrusted correction" });
      const result = await next();
      expect(result.structuredContent).toMatchObject({ outcome: "attention", attentionId: expect.any(String) });
      expect(result.structuredContent?.answerId).toBeUndefined();
      expect((await conversationRequest("stop", { confirmedAnswerIds: [original] })).status).toBe(200);
    });

    it.each([false, true])("review r4: a lead close cannot offer another actor's earlier words (new words=%s)", async suppliesWords => {
      await question("qitem-prior-other-words", 0);
      repo.update({ qitemId: "qitem-prior-other-words", actorSession: "other@team", identityProvenance: "transport:v1",
        state: "done", closureReason: "no-follow-on", resolution: "Words from another seat 💬" });
      expect((await next()).structuredContent).toMatchObject({ outcome: "attention" });
      repo.update({ qitemId: "qitem-prior-other-words", actorSession: LEAD, state: "pending", reopen: true,
        transitionNote: "lead will answer" });
      const words = "The lead's own answer 🧭";
      repo.update({ qitemId: "qitem-prior-other-words", actorSession: LEAD, identityProvenance: "transport:v1",
        state: "done", closureReason: "no-follow-on", ...(suppliesWords ? { resolution: words } : {}) });
      const offered = await next();
      if (suppliesWords) {
        expect(offered.structuredContent).toMatchObject({ outcome: "answer", item: { resolution: words } });
        expect(answerId(offered)).toEqual(expect.any(String));
      } else {
        expect(offered.structuredContent).toMatchObject({ outcome: "attention" });
        expect(offered.structuredContent?.answerId).toBeUndefined();
      }
    });

    it("review repair: an unrelated follow-up database failure still rolls back the whole stop", async () => {
      await question("qitem-follow-up-fault-a", 0);
      await question("qitem-follow-up-fault-b", 1);
      expect((await lateAnswer("qitem-follow-up-fault-b")).status).toBe(200);
      db.exec(`CREATE TRIGGER fail_follow_up BEFORE INSERT ON queue_items
        WHEN NEW.qitem_id LIKE '%-follow-up' BEGIN SELECT RAISE(ABORT, 'fixture follow-up failure'); END`);
      expect((await conversationRequest("stop")).status).toBe(500);
      expect((await next()).structuredContent).toMatchObject({ outcome: "waiting" });
      expect(await lateStatus("qitem-follow-up-fault-a")).toMatchObject({ state: "waiting" });
      expect(await lateStatus("qitem-follow-up-fault-b")).toMatchObject({ state: "waiting" });
      expect(await gatewayNotices()).toEqual([]);
    });

    it("review repair: retention never rewinds append positions or restores erased content", async () => {
      await question("qitem-retained-a", 0, "call-one", false);
      await question("qitem-retained-b", 1, "call-one", false);
      await lateAnswer("qitem-retained-a");
      const erase = async (id: string) => eraseQueue(db, {
        scope: { kind: "ids", entries: [{ qitemId: id, action: "delete" }] }, apply: true, nowIso: new Date().toISOString(),
      });
      await erase("qitem-retained-a");
      expect(repo.getById("qitem-retained-a")).toBeNull();
      await question("qitem-retained-c", 2, "call-one", false);
      for (const id of ["qitem-retained-b", "qitem-retained-c"]) { await lateAnswer(id); await erase(id); }
      await question("qitem-retained-d", 3, "call-one", false);
      for (const id of ["qitem-retained-a", "qitem-retained-b", "qitem-retained-c"]) expect(repo.getById(id)).toBeNull();
    });

    it.each(["B-before-A", "A-before-B"])("returns the next answer promptly in question order: %s", async order => {
      await question("qitem-call-a", 0);
      await question("qitem-call-b", 1);
      const subscriptions = bus.subscriberCount;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        let received = false;
        const waiting = next("call-one", [], 50).then(result => { received = true; return result; });
        void waiting.catch(() => undefined);
        await vi.waitFor(() => expect(bus.subscriberCount).toBe(subscriptions + 1));
        if (order === "B-before-A") await lateAnswer("qitem-call-b");
        await lateAnswer("qitem-call-a");
        // Only advance five seconds of the fifty-second deadline: its final recheck cannot make this pass.
        await vi.waitFor(() => expect(received).toBe(true), { timeout: 5_000 });
        const a = await waiting;
        expect(a.structuredContent).toMatchObject({ outcome: "answer", item: { qitemId: "qitem-call-a" } });
        // A must return even while B is pending. A retry returns the same identity until confirmed.
        expect(answerId(await next())).toBe(answerId(a));
        if (order === "A-before-B") await lateAnswer("qitem-call-b");
        const b = await next("call-one", [answerId(a)]);
        expect(b.structuredContent).toMatchObject({ outcome: "answer", item: { qitemId: "qitem-call-b" } });
        expect((await next("call-one", [answerId(b)])).structuredContent).toMatchObject({ outcome: "empty" });
        expect(await gatewayNotices()).toEqual([]);
      } finally { vi.useRealTimers(); }
    });

    it("adds a question through a concurrent HTTP create while the wait is open, and retries that create once", async () => {
      await question("qitem-call-add-a", 0);
      const subscriptions = bus.subscriberCount;
      const waiting = next("call-one", [], 5);
      await expect.poll(() => bus.subscriberCount).toBe(subscriptions + 1);
      await question("qitem-call-add-b", 1);
      await question("qitem-call-add-b", 1);
      await lateAnswer("qitem-call-add-a");
      const a = await waiting;
      expect(a.structuredContent).toMatchObject({ outcome: "answer", item: { qitemId: "qitem-call-add-a" } });
      const stopped = await next("call-one", [answerId(a)], 1);
      expect(stopped.structuredContent).toMatchObject({ outcome: "timeout", followUps: [
        { qitemId: "qitem-call-add-b", followUp: "recorded" },
      ] });
      await lateAnswer("qitem-call-add-b");
      expect(await gatewayNotices()).toHaveLength(1);
    });

    it.each(["timeout", "cancel", "disconnect"] as const)("records every unconfirmed opted-in question on %s, with B pending or already answered", async mode => {
      await question("qitem-call-stop-a", 0);
      await question("qitem-call-stop-b", 1);
      // An answered B is still unheard behind A.
      await lateAnswer("qitem-call-stop-b");
      const subscriptions = bus.subscriberCount;
      if (mode === "timeout") {
        expect((await next("call-one", [], 1)).structuredContent).toMatchObject({ outcome: "timeout", followUps: [
          { qitemId: "qitem-call-stop-a", followUp: "recorded" },
          { qitemId: "qitem-call-stop-b", followUp: "recorded" },
        ] });
      } else {
        const controller = new AbortController();
        const waiting = raw(token, { jsonrpc: "2.0", id: 193, method: "tools/call", params: {
          name: "rig_queue_show", arguments: { conversationId: "call-one", waitSeconds: 50 },
        } }, controller.signal).catch(() => undefined);
        await expect.poll(() => bus.subscriberCount).toBe(subscriptions + 1);
        if (mode === "cancel") await raw(token, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 193 } });
        else controller.abort();
        await waiting;
      }
      await expect.poll(async () => (await lateStatus("qitem-call-stop-a")).state).toBe("waiting-for-answer");
      await expect.poll(async () => (await lateStatus("qitem-call-stop-b")).state).toBe("queued");
      await expect.poll(() => bus.subscriberCount).toBe(subscriptions);
      await lateAnswer("qitem-call-stop-a");
      expect(await gatewayNotices()).toEqual(expect.arrayContaining([
        expect.objectContaining({ qitemId: (await lateStatus("qitem-call-stop-a")).deliveryId }),
        expect.objectContaining({ qitemId: (await lateStatus("qitem-call-stop-b")).deliveryId }),
      ]));
      expect(await gatewayNotices()).toHaveLength(2);
    });

    it.each(["timeout", "cancel", "disconnect"] as const)("records both pending questions on %s without touching another conversation for the same person", async mode => {
      await question("qitem-call-pending-a", 0);
      await question("qitem-call-pending-b", 1);
      await question("qitem-other-call", 0, "call-two");
      if (mode === "timeout") await next("call-one", [], 1);
      else {
        const subscriptions = bus.subscriberCount;
        const controller = new AbortController();
        const waiting = raw(token, { jsonrpc: "2.0", id: 194, method: "tools/call", params: {
          name: "rig_queue_show", arguments: { conversationId: "call-one", waitSeconds: 50 },
        } }, controller.signal).catch(() => undefined);
        await expect.poll(() => bus.subscriberCount).toBe(subscriptions + 1);
        if (mode === "cancel") await raw(token, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 194 } });
        else controller.abort();
        await waiting;
      }
      for (const id of ["qitem-call-pending-a", "qitem-call-pending-b"]) {
        await expect.poll(async () => (await lateStatus(id)).state).toBe("waiting-for-answer");
        await lateAnswer(id);
      }
      expect(await lateStatus("qitem-other-call")).toMatchObject({ state: "waiting" });
      await lateAnswer("qitem-other-call");
      expect(await gatewayNotices()).toHaveLength(2);
      expect((await next("call-two")).structuredContent).toMatchObject({ item: { qitemId: "qitem-other-call" }, outcome: "answer" });
    });

    it("does not follow up a confirmed answer, and arms a create arriving after the call stopped", async () => {
      await question("qitem-call-confirmed", 0);
      await lateAnswer("qitem-call-confirmed");
      const a = await next();
      await question("qitem-call-unheard", 1);
      await next("call-one", [answerId(a)], 1);
      await question("qitem-call-after-stop", 2);
      expect(await lateStatus("qitem-call-confirmed")).toMatchObject({ state: "waiting" });
      expect(await lateStatus("qitem-call-after-stop")).toMatchObject({ state: "waiting-for-answer" });
      expect(await gatewayNotices()).toEqual([]);
    });

    it("rejects changed create membership and a confirmation that was never returned", async () => {
      await question("qitem-call-retry", 0);
      const changed = await client.callTool({ name: "rig_queue_create", arguments: {
        qitemId: "qitem-call-retry", destination: LEAD, body: "Question", lateAnswer: true,
        answerConversation: { id: "call-two", position: 0 },
      } });
      expect(changed.isError).toBe(true);
      expect((await next("call-one", ["invented-answer"])).isError).toBe(true);
      expect((await next("call-two")).isError).toBe(true);
    });

    it("retains membership and confirmed receipts across a database reopen", async () => {
      await question("qitem-call-restart-a", 0);
      await question("qitem-call-restart-b", 1);
      await lateAnswer("qitem-call-restart-a");
      const a = await next();
      expect((await next("call-one", [answerId(a)])).structuredContent).toMatchObject({ outcome: "waiting" });
      await client.close();
      await mcp.close();
      await stopDaemon();
      db.close();
      db = createDb(dbPath);
      migrate(db, ALL_MIGRATIONS);
      bus = new EventBus(db);
      repo = makeRepo();
      daemon = await startDaemon(0);
      daemonUrl = `http://127.0.0.1:${(daemon.address() as AddressInfo).port}`;
      mcp = await startMcpHttpServer({ daemonUrl, host: "127.0.0.1", port: 0, tokenFile: path.join(home, "tokens.json") });
      client = new Client({ name: "resumed-wait-fixture", version: "1" });
      await client.connect(new StreamableHTTPClientTransport(new URL(mcp.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      await lateAnswer("qitem-call-restart-b");
      expect((await next()).structuredContent).toMatchObject({ outcome: "answer", item: { qitemId: "qitem-call-restart-b" } });
      expect(await gatewayNotices()).toEqual([]);
    });

    it("keeps a non-opted-in question readable without promising a follow-up", async () => {
      await question("qitem-call-no-late", 0, "call-one", false);
      expect((await next("call-one", [], 1)).structuredContent).toMatchObject({ outcome: "timeout", followUps: [] });
      await lateAnswer("qitem-call-no-late");
      expect(await gatewayNotices()).toEqual([]);
      expect((await show("qitem-call-no-late")).structuredContent).toMatchObject({ item: { resolution: "The lead answer" } });
    });

    it.each(["blocked", "handed-off"] as const)("returns %s as attention rather than an answer", async state => {
      await question("qitem-call-attention", 0);
      if (state === "blocked") repo.update({ qitemId: "qitem-call-attention", actorSession: LEAD, state, blockedOn: "external:dependency" });
      else await repo.handoff({ qitemId: "qitem-call-attention", fromSession: LEAD, toSession: "other@team", nudge: false });
      const result = await next("call-one", [], 5);
      expect(result.structuredContent).toMatchObject({ outcome: "attention", item: { state } });
      expect(result.structuredContent).not.toHaveProperty("answerId");
      expect(result.structuredContent).not.toHaveProperty("followUps");
      expect(await lateStatus("qitem-call-attention")).toMatchObject({ state: "waiting" });
      if (state === "blocked") {
        await lateAnswer("qitem-call-attention");
        expect((await next()).structuredContent).toMatchObject({ outcome: "answer" });
      }
    });

    it("cancels a non-opted-in conversation without leaving a daemon wait subscription", async () => {
      await question("qitem-call-no-late-cancel", 0, "call-one", false);
      const subscriptions = bus.subscriberCount;
      const controller = new AbortController();
      const waiting = client.callTool({ name: "rig_queue_show", arguments: { conversationId: "call-one", waitSeconds: 50 } },
        undefined, { signal: controller.signal }).catch((error: unknown) => error);
      await expect.poll(() => bus.subscriberCount).toBe(subscriptions + 1);
      controller.abort();
      await waiting;
      await expect.poll(() => bus.subscriberCount).toBe(subscriptions);
      await expect.poll(async () => (await next()).structuredContent?.outcome).toBe("stopped");
      expect(await gatewayNotices()).toEqual([]);
    });

    it("stops an orderly call with a final confirmation and follows up only its unheard questions", async () => {
      await question("qitem-call-orderly-a", 0);
      await question("qitem-call-orderly-b", 1);
      await lateAnswer("qitem-call-orderly-a");
      const a = await next();
      const ended = await client.callTool({ name: "rig_queue_show", arguments: {
        conversationId: "call-one", stop: true, confirmedAnswerIds: [answerId(a)],
      } });
      expect(ended.structuredContent).toMatchObject({ outcome: "stopped", followUps: [
        { qitemId: "qitem-call-orderly-b", followUp: "recorded" },
      ] });
      expect(await gatewayNotices()).toEqual([]);
      expect(await lateStatus("qitem-call-orderly-a")).toMatchObject({ state: "waiting" });
      await lateAnswer("qitem-call-orderly-b");
      expect(await gatewayNotices()).toHaveLength(1);
    });

    it("does not share a named conversation between two grants for the same person and seat", async () => {
      await question("qitem-call-private", 0);
      const key = await addGrant(path.join(home, "tokens.json"), {
        name: "second-person-connection", seat: LEAD, rigs: [], roots: [], workspace: false, owner: false, person: "fixture-person",
      });
      const second = new Client({ name: "second-connection", version: "1" });
      try {
        await second.connect(new StreamableHTTPClientTransport(new URL(mcp.url), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
        const denied = await second.callTool({ name: "rig_queue_show", arguments: { conversationId: "call-one" } });
        expect(denied.isError).toBe(true);
        const created = await second.callTool({ name: "rig_queue_create", arguments: {
          qitemId: "qitem-second-connection", destination: LEAD, body: "Question", lateAnswer: true,
          answerConversation: { id: "call-one", position: 0 },
        } });
        expect(created.isError).not.toBe(true);
        await next("call-one", [], 1);
        expect(await lateStatus("qitem-second-connection")).toMatchObject({ state: "waiting" });
      } finally { await second.close(); }
    });

    it("records every eligible stop after a failed conversation read and keeps the read error", async () => {
      await question("qitem-call-read-error", 0);
      interceptDaemon = async request => new URL(request.url).pathname.endsWith("/read")
        ? Response.json({ error: "fixture_read_failed" }, { status: 503 }) : undefined;
      expect(await next("call-one", [], 5)).toMatchObject({ isError: true, structuredContent: {
        code: "fixture_read_failed", followUps: [{ qitemId: "qitem-call-read-error", followUp: "recorded" }],
      } });
      expect(await lateStatus("qitem-call-read-error")).toMatchObject({ state: "waiting-for-answer" });
    });

    it("reports an unconfirmed stop instead of promising follow-ups when the stop write fails", async () => {
      await question("qitem-call-error", 0);
      interceptDaemon = async request => new URL(request.url).pathname.endsWith("/stop")
        ? new Response(null, { status: 503 }) : undefined;
      expect((await next("call-one", [], 1)).structuredContent).toMatchObject({ outcome: "timeout", followUp: "unconfirmed" });
      const ended = await client.callTool({ name: "rig_queue_show", arguments: { conversationId: "call-one", stop: true } });
      expect(ended).toMatchObject({ isError: true, structuredContent: { code: "answer_conversation_stop_unconfirmed", followUp: "unconfirmed" } });
      expect(ended.structuredContent?.outcome).not.toBe("stopped");
    });
  });

  it.each(["blocked", "handed-off"] as const)("records a normal %s wait return without an answer", async state => {
    const id = `qitem-late-return-${state}`;
    const deliveryId = await lateQuestion(id);
    const subscriptions = bus.subscriberCount;
    const waiting = show(id, 5);
    await expect.poll(() => bus.subscriberCount).toBe(subscriptions + 1);
    if (state === "blocked") repo.update({ qitemId: id, actorSession: LEAD, state, blockedOn: "external:fixture-dependency" });
    else await repo.handoff({ qitemId: id, fromSession: LEAD, toSession: "other@team", nudge: false });

    expect((await waiting).structuredContent).toMatchObject({ item: { state }, followUp: "recorded" });
    const { followUpId } = await lateStatus(id);
    expect(repo.getById(followUpId)).toMatchObject({ destinationSession: LEAD, state: "pending" });
    expect(await gatewayNotices()).toEqual([]);
    if (state === "blocked") {
      expect((await lateAnswer(id)).status).toBe(200);
      expect(await gatewayNotices()).toEqual([expect.objectContaining({ qitemId: deliveryId, body: "The lead answer" })]);
    }
  });

  it("retries the same disconnected wait stop after two transient failures", async () => {
    const id = "qitem-late-retry-disconnect";
    await lateQuestion(id);
    let attempts = 0;
    interceptDaemon = async request => {
      if (new URL(request.url).pathname === `/api/queue/${id}/wait-stopped` && ++attempts <= 2) return new Response(null, { status: 503 });
      return undefined;
    };
    const subscriptions = bus.subscriberCount;
    const controller = new AbortController();
    const waiting = rawWait(id, 122, controller.signal);
    await expect.poll(() => bus.subscriberCount).toBe(subscriptions + 1);
    controller.abort();
    await waiting;
    await expect.poll(() => lateStatus(id)).toMatchObject({ state: "waiting-for-answer", followUpId: expect.any(String) });
    expect(attempts).toBe(3);
  });

  it("queues one registered-person update when the caller hangs up before the lead answers", async () => {
    new SettingsStore(path.join(home, "config.json")).set("daemon.queue_wait_max_seconds", "65");
    const id = "qitem-late-disconnect";
    const deliveryId = await lateQuestion(id);
    const subscriptions = bus.subscriberCount;
    const controller = new AbortController();
    const waiting = rawWait(id, 120, controller.signal, 65);
    await expect.poll(() => bus.subscriberCount).toBe(subscriptions + 1);
    controller.abort();
    await waiting;
    await expect.poll(() => lateStatus(id)).toMatchObject({ deliveryId, state: "waiting-for-answer", followUpId: expect.any(String) });
    const { followUpId } = await lateStatus(id);
    expect(repo.getById(followUpId)).toMatchObject({ destinationSession: LEAD, state: "pending" });
    expect((await lateAnswer(id)).status).toBe(200);
    expect(await lateStatus(id)).toMatchObject({ deliveryId, state: "queued" });
    expect(repo.getById(deliveryId)).toMatchObject({ sourceSession: LEAD, destinationSession: "fixture-person@external",
      humanIntent: "update", body: "The lead answer" });
    expect(repo.getById(followUpId)?.state).toBe("done");
  });

  it("reconciles an already recorded answer when the caller's stop arrives afterward", async () => {
    const id = "qitem-late-reverse";
    const deliveryId = await lateQuestion(id);
    expect((await lateAnswer(id)).status).toBe(200);
    expect(repo.getById(deliveryId)).toBeNull();
    for (const response of await Promise.all([stop(id), stop(id)])) {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ lateAnswer: { deliveryId, state: "queued" } });
    }
    expect(repo.getById(deliveryId)).toMatchObject({ humanIntent: "update", body: "The lead answer" });
  });

  it("queues the ready answer if the HTTP response is lost after the lead closes the question", async () => {
    const id = "qitem-late-lost-response";
    const deliveryId = await lateQuestion(id);
    const { promise, resolve: release } = Promise.withResolvers<void>();
    let readingTransitions = false;
    interceptDaemon = async request => {
      if (new URL(request.url).pathname !== `/api/queue/${id}/transitions`) return;
      readingTransitions = true;
      await promise;
    };
    const subscriptions = bus.subscriberCount;
    const controller = new AbortController();
    const waiting = rawWait(id, 121, controller.signal);
    try {
      await expect.poll(() => bus.subscriberCount).toBe(subscriptions + 1);
      expect((await lateAnswer(id)).status).toBe(200);
      await expect.poll(() => readingTransitions).toBe(true);
      expect(repo.getById(deliveryId)).toBeNull();
      controller.abort();
      await waiting;
      await expect.poll(() => lateStatus(id)).toMatchObject({ deliveryId, state: "queued" });
      expect(await gatewayNotices()).toEqual([expect.objectContaining({ qitemId: deliveryId, body: "The lead answer" })]);
    } finally {
      release();
    }
  });

  it("keeps the ready answer when reading its transitions fails", async () => {
    const id = "qitem-late-transitions-error";
    const deliveryId = await lateQuestion(id);
    interceptDaemon = async request => {
      if (new URL(request.url).pathname === `/api/queue/${id}/transitions`) {
        return Response.json({ error: "transitions_unavailable", message: "Transitions unavailable" }, { status: 503 });
      }
    };
    const subscriptions = bus.subscriberCount;
    const waiting = show(id, 5);
    await expect.poll(() => bus.subscriberCount).toBe(subscriptions + 1);
    const answered = await lateAnswer(id);
    expect(answered.status, await answered.text()).toBe(200);

    expect(await waiting).toMatchObject({
      isError: true,
      structuredContent: { code: "transitions_unavailable", message: "Transitions unavailable", status: 503, followUp: "recorded" },
    });
    expect(await gatewayNotices()).toEqual([expect.objectContaining({ qitemId: deliveryId, body: "The lead answer" })]);
  });

  it.each(["recorded", "unconfirmed"] as const)("keeps the failed waited GET's error with a %s follow-up", async followUp => {
    const id = "qitem-late-waited-get-error";
    await lateQuestion(id);
    interceptDaemon = async request => {
      const url = new URL(request.url);
      if (url.pathname === `/api/queue/${id}` && url.searchParams.has("waitSeconds")) {
        return Response.json({ error: "wait_unavailable", message: "Wait unavailable" }, { status: 503 });
      }
      if (followUp === "unconfirmed" && url.pathname === `/api/queue/${id}/wait-stopped`) {
        return new Response(null, { status: 503 });
      }
    };

    expect(await show(id, 5)).toMatchObject({
      isError: true,
      structuredContent: { code: "wait_unavailable", message: "Wait unavailable", status: 503, followUp },
    });
    expect(await lateStatus(id)).toMatchObject({ state: followUp === "recorded" ? "waiting-for-answer" : "waiting" });
  });

  it("records the opted-in follow-up when the daemon lowers the ceiling before the wait", async () => {
    const id = "qitem-late-raised-ceiling";
    const store = new SettingsStore(path.join(home, "config.json"));
    store.set("daemon.queue_wait_max_seconds", "65");
    await lateQuestion(id);
    interceptDaemon = async request => {
      const url = new URL(request.url);
      if (url.pathname === `/api/queue/${id}` && url.searchParams.has("waitSeconds")) {
        store.set("daemon.queue_wait_max_seconds", "50");
      }
    };

    expect(await show(id, 55)).toMatchObject({ isError: true,
      structuredContent: { code: "invalid_wait_seconds", status: 400, followUp: "recorded" } });
    expect(await lateStatus(id)).toMatchObject({ state: "waiting-for-answer", followUpId: expect.any(String) });
  });

  it("recovers a timed-out wait after reopening the daemon database and gives the gateway one stable update", async () => {
    const id = "qitem-late-restart";
    const deliveryId = await lateQuestion(id);
    expect((await show(id, 1)).structuredContent).toMatchObject({ waited: { outcome: "timeout", seconds: 1, followUp: "recorded" } });
    await stopDaemon();
    db.close();
    db = createDb(dbPath);
    migrate(db, ALL_MIGRATIONS);
    bus = new EventBus(db);
    repo = makeRepo();
    daemon = await startDaemon(0);
    daemonUrl = `http://127.0.0.1:${(daemon.address() as AddressInfo).port}`;
    expect(await lateStatus(id)).toMatchObject({ deliveryId, state: "waiting-for-answer" });
    expect((await lateAnswer(id)).status).toBe(200);
    expect((await stop(id)).status).toBe(200);
    expect(await gatewayNotices()).toEqual([expect.objectContaining({ qitemId: deliveryId, humanIntent: "update", body: "The lead answer" })]);
    expect(await lateStatus(id)).toMatchObject({ deliveryId, state: "queued", deliveryOutcome: null });
  });

  it.each(["manual", "automatic", "concurrent"])("coalesces the %s path and its retry into one gateway notice", async order => {
    const id = `qitem-late-race-${order}`;
    const deliveryId = await lateQuestion(id);
    expect((await stop(id)).status).toBe(200);
    const automatic = () => lateAnswer(id);
    const manual = () => manualUpdate(deliveryId);
    if (order === "concurrent") {
      expect((await Promise.all([manual(), automatic()])).map(reply => reply.status)).toEqual([201, 200]);
    } else if (order === "manual") {
      expect((await manual()).status).toBe(201);
      expect((await automatic()).status).toBe(200);
    } else {
      expect((await automatic()).status).toBe(200);
      expect((await manual()).status).toBe(201);
    }
    const retry = await manual();
    expect(await retry.json()).toMatchObject({ qitemId: deliveryId, humanIntent: "update" });
    const expectedBody = order === "manual" ? "Manual lead update" : order === "automatic" ? "The lead answer" : expect.any(String);
    expect(await gatewayNotices()).toEqual([expect.objectContaining({ qitemId: deliveryId, humanIntent: "update", body: expectedBody })]);
    const status = await lateStatus(id);
    const answerMatches = repo.getById(deliveryId)?.body === "The lead answer";
    expect(status).toMatchObject({ deliveryId, state: answerMatches ? "queued" : "manual-required" });
    expect(repo.getById(status.followUpId)?.state).toBe(answerMatches ? "done" : "pending");
  });

  it("treats a matching manual answer as queued and returns a reopened question to the lead", async () => {
    const id = "qitem-late-reopened";
    const deliveryId = await lateQuestion(id);
    expect((await manualUpdate(deliveryId, "The lead answer")).status).toBe(201);
    expect((await stop(id)).status).toBe(200);
    expect((await lateAnswer(id)).status).toBe(200);
    const { followUpId } = await lateStatus(id);
    expect(await lateStatus(id)).toMatchObject({ deliveryId, state: "queued" });
    expect(repo.getById(followUpId)?.state).toBe("done");
    repo.update({ qitemId: id, actorSession: LEAD, state: "pending", reopen: true, transitionNote: "Check the answer again" });
    expect(await lateStatus(id)).toMatchObject({ deliveryId, state: "manual-required", deliveryOutcome: null, followUpId });
    expect(repo.getById(followUpId)?.state).toBe("pending");
    expect((await lateAnswer(id)).status).toBe(200);
    expect(await lateStatus(id)).toMatchObject({ deliveryId, state: "manual-required" });
    expect(await gatewayNotices()).toEqual([expect.objectContaining({ qitemId: deliveryId, body: "The lead answer" })]);
  });

  it("keeps a later episode's first written answer with the lead", async () => {
    const id = "qitem-late-first-close-without-answer";
    const deliveryId = await lateQuestion(id);
    expect((await stop(id)).status).toBe(200);
    repo.update({ qitemId: id, actorSession: LEAD, state: "done", closureReason: "no-follow-on" });
    repo.update({ qitemId: id, actorSession: LEAD, state: "pending", reopen: true, transitionNote: "Review again" });
    expect((await lateAnswer(id)).status).toBe(200);
    const status = await lateStatus(id);
    expect(status).toMatchObject({ deliveryId, hasAnswer: false, state: "manual-required" });
    expect(repo.getById(id)?.resolution).toBe("The lead answer");
    expect(repo.getById(status.followUpId)).toMatchObject({ state: "pending", destinationSession: LEAD });
    expect(repo.getById(deliveryId)).toBeNull();
    expect(await gatewayNotices()).toEqual([]);
  });

  async function stageForRevocation(id: string) {
    const deliveryId = await lateQuestion(id);
    expect((await stop(id)).status).toBe(200);
    expect((await lateAnswer(id)).status).toBe(200);
    const { followUpId } = await lateStatus(id);
    expect(repo.getById(followUpId)?.state).toBe("done");
    const alert = (await gatewayNotices()).find(item => item.qitemId === deliveryId);
    if (!alert?.notificationKey) throw new Error("Staged update is missing its notification key");
    return { deliveryId, followUpId, alert, key: alert.notificationKey };
  }

  async function sweepQueue() {
    const result = await runStuckSweep({ db, queueRepo: repo });
    expect(result.outcome, result.error).not.toBe("failed");
  }

  it("keeps a staged follow-up settled during a registry outage and reopens it after confirmed revocation", async () => {
    const id = "qitem-late-revocation-after-outage";
    const { deliveryId, followUpId } = await stageForRevocation(id);
    const settled = repo.listTransitions(followUpId);
    registryUnreadable = true;
    await sweepQueue();
    expect(await lateStatus(id)).toMatchObject({ deliveryId, followUpId, state: "queued" });
    expect((await stop(id)).status).toBe(200);
    expect(repo.listTransitions(followUpId)).toEqual(settled);
    expect(repo.getById(followUpId)?.state).toBe("done");
    expect(repo.getById(deliveryId)).toMatchObject({ state: "pending", body: "The lead answer" });

    registryUnreadable = false;
    expect(await lateStatus(id)).toMatchObject({ deliveryId, followUpId, state: "queued" });
    recipientRegistered = false;
    await sweepQueue();
    expect(repo.getById(followUpId)).toMatchObject({ state: "pending", destinationSession: LEAD });
    expect(await lateStatus(id)).toMatchObject({ deliveryId, followUpId, state: "manual-required" });
    expect(repo.getById(deliveryId)?.body).toBe("The lead answer");
  });

  it.each(["none", "posted", "marked", "accepted"] as const)("recovers a revoked recipient with a %s receipt", async receipt => {
    if (receipt === "accepted") recipientConnector = "relay";
    const id = `qitem-late-revocation-${receipt}`;
    const { deliveryId, followUpId, alert, key } = await stageForRevocation(id);
    if (receipt === "posted") {
      repo.update({ qitemId: deliveryId, actorSession: "daemon@kernel", state: "done", closureReason: "no-follow-on",
        transitionNote: `slack-owner-notification-posted notification_key=${key} message_ts=123.45` });
    } else if (receipt === "marked") {
      const message = { ts: "123.45", text: "The lead answer", blocks: [] };
      const dedup = new SlackNoticeContentDedup({ queue: repo, token: "fixture", signal: new AbortController().signal,
        seen: () => {}, log: () => {}, fetchImpl: async url => {
          if (url.includes("/conversations.history?")) return Response.json({ ok: true, messages: [message] });
          if (url.endsWith("/chat.update")) return Response.json({ ok: true, channel: "C123", ts: message.ts });
          throw new Error(`Unexpected Slack fixture request: ${url}`);
        } });
      dedup.posted({ ...alert, qitemId: "qitem-previous-notice" }, message.ts, "C123");
      await dedup.deliver(alert, async () => { throw new Error("Expected the previous message to be edited"); });
      expect(repo.listTransitions(deliveryId).some(t =>
        t.transitionNote?.startsWith(`slack-owner-notification-marked notification_key=${key} `))).toBe(true);
    } else if (receipt === "accepted") {
      repo.recordRelayOwnerNotificationAccepted({ qitemId: deliveryId, notificationKey: key, deliveryId: "fixture-delivery",
        connectorRef: "fixture", level: "NOTICE", kind: "human-update" });
    }
    recipientRegistered = false;
    await sweepQueue();
    expect(repo.getById(followUpId)?.state).toBe(receipt === "none" ? "pending" : "done");
    const outcome = receipt === "none" ? null : receipt === "marked" ? "posted" : receipt;
    expect(await lateStatus(id)).toMatchObject({ deliveryId, followUpId,
      state: receipt === "none" ? "manual-required" : "queued", deliveryOutcome: outcome });
    expect(await gatewayNotices()).toEqual([]);
    expect(repo.getById(deliveryId)?.body).toBe("The lead answer");
    const transitions = repo.listTransitions(followUpId);
    await sweepQueue();
    expect(repo.listTransitions(followUpId)).toEqual(transitions);
    if (receipt === "none") {
      const channel = { address: "fixture-person@external" };
      const gateway = makeQueuePorts(repo, { loadHumanRegistry: loadPeople, sharedChannels: () => [channel] });
      expect(await gateway.listHumanAlerts({})).toEqual([]);
      repo.update({ qitemId: followUpId, actorSession: LEAD, state: "done", closureReason: "no-follow-on" });
      await sweepQueue();
      expect(repo.getById(followUpId)?.state).toBe("done");
    }
  });

  it("settles the reopened lead follow-up when an in-flight relay update is accepted after revocation", async () => {
    recipientConnector = "relay";
    const id = "qitem-late-delayed-relay-receipt";
    const { deliveryId, followUpId, key } = await stageForRevocation(id);
    recipientRegistered = false;
    await sweepQueue();
    expect(repo.getById(followUpId)).toMatchObject({ state: "pending", destinationSession: LEAD });
    expect(await lateStatus(id)).toMatchObject({ deliveryId, followUpId, state: "manual-required", deliveryOutcome: null });

    repo.recordRelayOwnerNotificationAccepted({ qitemId: deliveryId, notificationKey: key, deliveryId: "fixture-delivery",
      connectorRef: "fixture", level: "NOTICE", kind: "human-update" });
    expect(repo.getById(followUpId)?.state).toBe("done");
    expect(await lateStatus(id)).toMatchObject({ deliveryId, followUpId, state: "queued", deliveryOutcome: "accepted" });
    expect(repo.getById(deliveryId)?.body).toBe("The lead answer");
  });

  it.each(["answer", "stop"] as const)("keeps the %s when gateway staging fails", async primary => {
    const id = `qitem-late-stage-failure-${primary}`;
    const deliveryId = await lateQuestion(id);
    expect((await (primary === "answer" ? stop(id) : lateAnswer(id))).status).toBe(200);
    db.exec(`CREATE TEMP TRIGGER fixture_gateway_failure BEFORE INSERT ON outbox_entries
      WHEN NEW.destination_session = 'fixture-person@external'
      BEGIN SELECT RAISE(ABORT, 'fixture gateway staging failed'); END;`);
    expect((await (primary === "answer" ? lateAnswer(id) : stop(id))).status).toBe(200);
    expect(repo.getById(id)).toMatchObject({ state: "done", resolution: "The lead answer",
      lastNudgeResult: expect.stringContaining("fixture gateway staging failed") });
    const status = await lateStatus(id);
    expect(status).toMatchObject({ deliveryId, state: "manual-required", hasAnswer: true });
    expect(repo.getById(status.followUpId)).toMatchObject({ state: "pending", destinationSession: LEAD });
    expect(repo.getById(deliveryId)).toBeNull();
    expect(await gatewayNotices()).toEqual([]);
    db.exec("DROP TRIGGER fixture_gateway_failure");
    expect((await stop(id)).status).toBe(200);
    expect(await gatewayNotices()).toEqual([expect.objectContaining({ qitemId: deliveryId, body: "The lead answer" })]);
  });

  async function expectStopWithManualFollowUp(id: string, deliveryId: string, diagnostic: string): Promise<string> {
    const response = await stop(id);
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body).toMatchObject({ lateAnswer: { deliveryId, state: "manual-required", hasAnswer: true, followUpId: expect.any(String) } });
    const { followUpId } = body.lateAnswer;
    expect(db.prepare("SELECT stopped FROM queue_late_answers WHERE question_id = ?").get(id)).toEqual({ stopped: 1 });
    expect(db.prepare("SELECT state, resolution, last_nudge_result FROM queue_items WHERE qitem_id = ?").get(id)).toMatchObject({
      state: "done", resolution: "The lead answer", last_nudge_result: expect.stringContaining(diagnostic),
    });
    expect(db.prepare("SELECT state, destination_session FROM queue_items WHERE qitem_id = ?").get(followUpId))
      .toEqual({ state: "pending", destination_session: LEAD });
    expect(repo.getById(deliveryId)).toBeNull();
    return followUpId;
  }

  it.each(["once", "through follow-up"] as const)("keeps the stop and lead follow-up when the recipient read fails %s", async duration => {
    const id = "qitem-late-staging-registry-error";
    const deliveryId = await lateQuestion(id);
    expect((await lateAnswer(id)).status).toBe(200);
    const stopped = db.prepare("SELECT 1 FROM queue_late_answers WHERE question_id = ? AND stopped = 1");
    onRegistryRead = () => {
      if (!stopped.get(id)) return;
      if (duration === "once") onRegistryRead = undefined;
      throw Object.assign(new Error("EIO: fixture recipient registry read failed"), { code: "EIO" });
    };

    const followUpId = await expectStopWithManualFollowUp(id, deliveryId, "EIO: fixture recipient registry read failed");
    // The ordinary question and follow-up views also read the registry to classify people.
    onRegistryRead = undefined;
    expect(await lateStatus(id)).toMatchObject({ deliveryId, followUpId, state: "manual-required" });
    expect((await show(followUpId)).structuredContent).toMatchObject({ item: { state: "pending", destinationSession: LEAD } });
  });

  it("keeps the stop and lead follow-up if the registry becomes unreadable while staging the update", async () => {
    const id = "qitem-late-registry-outage-during-staging";
    const deliveryId = await lateQuestion(id);
    expect((await lateAnswer(id)).status).toBe(200);
    const delivery = db.prepare("SELECT 1 FROM queue_items WHERE qitem_id = ?");
    let outage = false;
    onRegistryRead = () => {
      // Start after the optional insert and keep failing even when its savepoint rolls back.
      if (!outage && !delivery.get(deliveryId)) return;
      outage = true;
      throw Object.assign(new Error("EIO: registry unavailable during staging"), { code: "EIO" });
    };

    const followUpId = await expectStopWithManualFollowUp(id, deliveryId, "EIO: registry unavailable during staging");
    onRegistryRead = undefined;
    expect((await stop(id)).status).toBe(200);
    expect(await lateStatus(id)).toMatchObject({ deliveryId, followUpId, state: "queued" });
    expect(repo.getById(followUpId)?.state).toBe("done");
    expect(await gatewayNotices()).toEqual([expect.objectContaining({ qitemId: deliveryId, body: "The lead answer" })]);
  });

  it("refuses an ordinary person update during a registry read failure and classifies it on retry", async () => {
    const people = loadPeople();
    if (!people.ok) throw new Error(people.error);
    expect(addHumanFragment(people.entities[0], home)).toMatchObject({ ok: true });
    useDiskRegistry = true;
    const id = "qitem-ordinary-update-registry-failure";
    const projection = projectionPath(home);
    const savedProjection = `${projection}.saved`;
    fs.renameSync(projection, savedProjection);
    fs.mkdirSync(projection);
    try {
      const response = await manualUpdate(id);
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({ error: "internal_error", message: expect.stringContaining("EISDIR") });
      expect(repo.getById(id)).toBeNull();
    } finally {
      fs.rmdirSync(projection);
      fs.renameSync(savedProjection, projection);
    }
    expect((await manualUpdate(id)).status).toBe(201);
    expect(repo.listTransitions(id)).toEqual([expect.objectContaining({ ownerNotificationKind: "human-update", ownerNotificationLevel: "NOTICE" })]);
    expect(await gatewayNotices()).toEqual([expect.objectContaining({
      qitemId: id, destinationSession: "fixture-person@external", body: "Manual lead update",
    })]);
  });

  it("reports a failure writing the question itself", async () => {
    const id = "qitem-late-primary-failure";
    const deliveryId = await lateQuestion(id);
    expect((await stop(id)).status).toBe(200);
    db.exec(`CREATE TEMP TRIGGER fixture_question_failure BEFORE UPDATE OF state ON queue_items
      WHEN OLD.qitem_id = 'qitem-late-primary-failure'
      BEGIN SELECT RAISE(ABORT, 'fixture cannot save the question'); END;`);
    expect((await lateAnswer(id)).ok).toBe(false);
    expect(repo.getById(id)).toMatchObject({ state: "pending", resolution: null });
    expect(repo.getById(deliveryId)).toBeNull();
  });

  it("keeps the question and the grant binding when the registry cannot be read", async () => {
    const id = "qitem-late-unreadable";
    registryUnreadable = true;
    const deliveryId = await lateQuestion(id, "manual-required");
    expect(await lateStatus(id)).toMatchObject({ deliveryId, recipient: "fixture-person@external", state: "manual-required" });
    expect((await stop(id)).status).toBe(200);
    expect((await lateAnswer(id)).status).toBe(200);
    const { followUpId } = await lateStatus(id);
    expect(repo.getById(followUpId)).toMatchObject({ destinationSession: LEAD, state: "pending" });
    expect(repo.getById(deliveryId)).toBeNull();
  });

  it("keeps the ordinary answer read and rejects a stop from another grant or recipient", async () => {
    const id = "qitem-late-normal";
    const deliveryId = await lateQuestion(id);
    expect((await stop(id, "other")).status).toBe(404);
    expect((await stop(id, "lead", "somebody-else@external")).status).toBe(404);
    expect((await lateAnswer(id)).status).toBe(200);
    expect((await show(id, 50)).structuredContent).toMatchObject({ item: { state: "done", resolution: "The lead answer" } });
    expect(await lateStatus(id)).toMatchObject({ deliveryId, state: "waiting" });
    expect(await gatewayNotices()).toEqual([]);
  });

  it("leaves work for the selected lead if the person is removed or a different actor supplies the resolution", async () => {
    for (const cause of ["recipient-removed", "other-actor"]) {
      const id = `qitem-late-${cause}`;
      recipientRegistered = true;
      const deliveryId = await lateQuestion(id);
      expect((await stop(id)).status).toBe(200);
      if (cause === "recipient-removed") recipientRegistered = false;
      expect((await lateAnswer(id, cause === "other-actor" ? "other@team" : LEAD)).status).toBe(200);
      const status = await lateStatus(id);
      expect(status).toMatchObject({ deliveryId, state: "manual-required", followUpId: expect.any(String) });
      expect(repo.getById(status.followUpId)).toMatchObject({ destinationSession: LEAD, state: "pending" });
      expect(repo.getById(deliveryId)).toBeNull();
    }
  });

  it("keeps the question id when an older daemon creates the row without confirming a late answer", async () => {
    // An older daemon accepts the create but ignores the new opt-in field.
    interceptDaemon = async request => {
      if (new URL(request.url).pathname === "/api/queue/create") {
        const { qitemId } = await request.json();
        return Response.json(await create(qitemId), { status: 201 });
      }
    };
    const question = { destination: LEAD, body: "Question" };
    const result = await client.callTool({ name: "rig_queue_create", arguments: { ...question, lateAnswer: true } });
    const id = result.structuredContent?.qitemId;
    expect(result).toMatchObject({
      isError: true,
      structuredContent: { code: "late_answer_unconfirmed", qitemId: expect.any(String), message: expect.stringContaining("may already exist") },
    });
    if (typeof id !== "string") throw new Error("Missing question id");
    expect(result.content).toEqual([{ type: "text", text: expect.stringContaining(id) }]);
    expect(repo.getById(id)).toMatchObject({ qitemId: id, state: "pending" });

    const ordinaryId = "qitem-older-daemon-ordinary";
    const ordinary = await client.callTool({ name: "rig_queue_create", arguments: { ...question, qitemId: ordinaryId } });
    expect(ordinary.isError).not.toBe(true);
    expect(ordinary.structuredContent).toMatchObject({ qitemId: ordinaryId, state: "pending" });
  });

  it("rejects the opt-in without the grant's registered person or an explicit lead", async () => {
    recipientRegistered = false;
    for (const destination of ["lead", LEAD]) {
      const id = `qitem-late-refused-${destination === LEAD ? "person" : "lead"}`;
      const result = await client.callTool({ name: "rig_queue_create", arguments: { qitemId: id, destination, body: "Question", lateAnswer: true } });
      expect(result.structuredContent).toMatchObject({ code: "late_answer_refused" });
      expect(repo.getById(id)).toBeNull();
    }
  });

  it("returns the answer when its pending item completes during the same call", async () => {
    await create("qitem-during");
    const subscriptions = bus.subscriberCount;
    const timer = setTimeout(() => answer("qitem-during"), 150);
    try {
      const result = await show("qitem-during", 2);
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ item: { qitemId: "qitem-during", state: "done", resolution: "The lead answer", closureReason: "no-follow-on" } });
      expect(result.structuredContent).not.toHaveProperty("waited");
      expect(bus.subscriberCount).toBe(subscriptions);
    } finally { clearTimeout(timer); }
  });

  it("keeps omitted/zero waits immediate and returns a ready answer without waiting", async () => {
    await create("qitem-now");
    for (const seconds of [undefined, 0]) {
      const result = await show("qitem-now", seconds);
      expect(result.structuredContent).toMatchObject({ item: { state: "pending" } });
      expect(result.structuredContent).not.toHaveProperty("waited");
    }
    answer("qitem-now");
    expect((await show("qitem-now", 50)).structuredContent).toMatchObject({ item: { state: "done", resolution: "The lead answer" } });
  });

  it("ignores a claim, progress and another item's completion, then reports an honest timeout", async () => {
    await create("qitem-still");
    await create("qitem-unrelated");
    const subscriptions = bus.subscriberCount;
    const waiting = show("qitem-still", 1);
    await expect.poll(() => bus.subscriberCount).toBe(subscriptions + 1);
    repo.claim({ qitemId: "qitem-still", destinationSession: LEAD });
    repo.update({ qitemId: "qitem-still", actorSession: LEAD, transitionNote: "Working", nudge: false });
    answer("qitem-unrelated");
    const result = await waiting;
    expect(result.structuredContent).toMatchObject({ item: { qitemId: "qitem-still", state: "in-progress", resolution: null }, waited: { outcome: "timeout", seconds: 1 } });
    expect(result.structuredContent).not.toHaveProperty("item.waited");
    expect(bus.subscriberCount).toBe(subscriptions);
  });

  it("cancels the daemon subscription when the HTTP client cancels the call", async () => {
    await create("qitem-cancel");
    const subscriptions = bus.subscriberCount;
    const controller = new AbortController();
    const waiting = show("qitem-cancel", 50, controller.signal).catch((error: unknown) => error);
    await expect.poll(() => bus.subscriberCount).toBe(subscriptions + 1);
    controller.abort();
    await waiting;
    await expect.poll(() => bus.subscriberCount).toBe(subscriptions);
    expect(repo.getById("qitem-cancel")?.state).toBe("pending");
  });

  it("releases on HTTP disconnect without changing the durable task", async () => {
    await create("qitem-disconnect");
    const subscriptions = bus.subscriberCount;
    const controller = new AbortController();
    const waiting = raw(token, { jsonrpc: "2.0", id: 80, method: "tools/call", params: { name: "rig_queue_show", arguments: { qitemId: "qitem-disconnect", waitSeconds: 50 } } }, controller.signal).catch(() => undefined);
    await expect.poll(() => bus.subscriberCount).toBe(subscriptions + 1);
    controller.abort();
    await waiting;
    await expect.poll(() => bus.subscriberCount).toBe(subscriptions);
    expect(repo.getById("qitem-disconnect")?.state).toBe("pending");
  });

  it("does not let another credential cancel a wait with the same RPC id", async () => {
    await create("qitem-cancel-scope");
    const subscriptions = bus.subscriberCount;
    const waiting = raw(token, { jsonrpc: "2.0", id: 81, method: "tools/call", params: { name: "rig_queue_show", arguments: { qitemId: "qitem-cancel-scope", waitSeconds: 50 } } });
    await expect.poll(() => bus.subscriberCount).toBe(subscriptions + 1);
    const notification = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 81 } };
    await (await raw(otherToken, notification)).arrayBuffer();
    expect(bus.subscriberCount).toBe(subscriptions + 1);
    await (await raw(token, notification)).arrayBuffer();
    await (await waiting).arrayBuffer();
    await expect.poll(() => bus.subscriberCount).toBe(subscriptions);
  });

  it("requires authentication and refuses another grant's task before parking", async () => {
    await create("qitem-private", "other@elsewhere");
    const subscriptions = bus.subscriberCount;
    const body = { jsonrpc: "2.0", id: 82, method: "tools/call", params: { name: "rig_queue_show", arguments: { qitemId: "qitem-private", waitSeconds: 50 } } };
    for (const key of [undefined, "invalid"]) {
      const response = await raw(key, body);
      expect(response.status).toBe(401);
      await response.arrayBuffer();
    }
    const refused = await show("qitem-private", 50);
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toMatchObject({ code: "out_of_scope" });
    expect(bus.subscriberCount).toBe(subscriptions);
    expect((await show("qitem-missing", 50)).structuredContent).toMatchObject({ code: "qitem_not_found" });
  });

  it.each(["blocked", "failed", "denied", "canceled"] as const)("returns %s distinctly, both during and before a wait", async state => {
    const id = `qitem-${state}`;
    await create(id);
    const subscriptions = bus.subscriberCount;
    const waiting = show(id, 50);
    await expect.poll(() => bus.subscriberCount).toBe(subscriptions + 1);
    repo.update({ qitemId: id, actorSession: LEAD, state, ...(state === "blocked" ? { blockedOn: "external:fixture" } : {}), nudge: false });
    for (const result of [await waiting, await show(id, 50)]) {
      expect(result.structuredContent).toMatchObject({ item: { qitemId: id, state } });
      expect(result.structuredContent).not.toHaveProperty("waited");
    }
    expect(bus.subscriberCount).toBe(subscriptions);
  });

  it("returns a handoff and its scope-filtered successor without waiting on that successor", async () => {
    await create("qitem-handoff");
    const subscriptions = bus.subscriberCount;
    const waiting = show("qitem-handoff", 50);
    await expect.poll(() => bus.subscriberCount).toBe(subscriptions + 1);
    const response = await fetch(`${daemonUrl}/api/queue/qitem-handoff/handoff`, { method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": LEAD }, body: JSON.stringify({ toSession: "next@team", nudge: false }) });
    expect(response.status).toBe(201);
    const result = await waiting;
    expect(result.structuredContent).toMatchObject({ item: { state: "handed-off", closureReason: "handed_off_to" }, successor: { unknown: true, code: "out_of_scope" } });
    expect(result.structuredContent).not.toHaveProperty("waited");
    expect(bus.subscriberCount).toBe(subscriptions);
  });

  it("survives the ordinary five-second daemon deadline using only a per-call override", async () => {
    await create("qitem-long");
    const timer = setTimeout(() => answer("qitem-long"), 5_300);
    try {
      const result = await show("qitem-long", 8);
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ item: { state: "done", resolution: "The lead answer" } });
    } finally { clearTimeout(timer); }
  });

  it("supports bounded reads and cancellation on protocol2026-07-28", async () => {
    const modern = new ModernClient({ name: "modern-wait", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    try {
      await modern.connect(new ModernTransport(new URL(mcp.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      await create("qitem-modern");
      const subscriptions = bus.subscriberCount;
      const waiting = modern.callTool({ name: "rig_queue_show", arguments: { qitemId: "qitem-modern", waitSeconds: 50 } });
      await expect.poll(() => bus.subscriberCount).toBe(subscriptions + 1);
      answer("qitem-modern");
      expect((await waiting).structuredContent).toMatchObject({ item: { state: "done", resolution: "The lead answer" } });
      await create("qitem-modern-cancel");
      const controller = new AbortController();
      const canceled = modern.callTool({ name: "rig_queue_show", arguments: { qitemId: "qitem-modern-cancel", waitSeconds: 50 } }, { signal: controller.signal }).catch(() => undefined);
      await expect.poll(() => bus.subscriberCount).toBe(subscriptions + 1);
      controller.abort();
      await canceled;
      await expect.poll(() => bus.subscriberCount).toBe(subscriptions);
    } finally { await modern.close(); }
  });

  it("rejects invalid bounds on both MCP and daemon HTTP surfaces", async () => {
    await create("qitem-bounds");
    for (const seconds of [-1, 51, 0.5]) {
      expect((await show("qitem-bounds", seconds)).isError).toBe(true);
      const response = await fetch(`${daemonUrl}/api/queue/qitem-bounds?waitSeconds=${seconds}`);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "invalid_wait_seconds" });
    }
  });

  it("uses the daemon's configured ceiling for completed reads as well as waits", async () => {
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ daemon: { queueWaitMaxSeconds: 65 } }));
    await create("qitem-configured-bounds");
    await answer("qitem-configured-bounds");
    const id = "qitem-configured-bounds";
    const atLimit = await fetch(`${daemonUrl}/api/queue/${id}?waitSeconds=65`);
    expect(atLimit.status).toBe(200);
    expect((await show(id, 65)).structuredContent).toMatchObject({ item: { state: "done" } });
    const aboveLimit = await fetch(`${daemonUrl}/api/queue/${id}?waitSeconds=66`);
    expect(aboveLimit.status).toBe(400);
    expect(await aboveLimit.json()).toMatchObject({ error: "invalid_wait_seconds", message: expect.stringContaining("65") });
    const refusal = await show(id, 66);
    expect(refusal.isError).toBe(true);
    expect(refusal.content).toEqual(expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("65") })]));
  });

  it.each([503, 404, 200])("uses the queue route's ceiling when the settings read returns %s without a value", async status => {
    new SettingsStore(path.join(home, "config.json")).set("daemon.queue_wait_max_seconds", "65");
    const id = `qitem-ceiling-settings-${status}`;
    await create(id);
    interceptDaemon = async request => {
      if (new URL(request.url).pathname === "/api/config/daemon.queue_wait_max_seconds") {
        return Response.json({}, { status });
      }
    };

    const subscriptions = bus.subscriberCount;
    const waiting = show(id, 55);
    await expect.poll(() => bus.subscriberCount).toBe(subscriptions + 1);
    await answer(id);
    expect((await waiting).structuredContent).toMatchObject({ item: { state: "done", resolution: "The lead answer" } });
    for (const invalid of [66, Number.MAX_SAFE_INTEGER]) {
      expect(await show(id, invalid)).toMatchObject({ isError: true, structuredContent: {
        status: 400, code: "invalid_wait_seconds", message: "waitSeconds must be an integer from 0 to 65",
      } });
    }
  });

  it("returns a lead answer after 50 seconds on the original call and keeps the timeout follow-up", async () => {
    new SettingsStore(path.join(home, "config.json")).set("daemon.queue_wait_max_seconds", "65");
    const answeredId = "qitem-extended-answered";
    const timedOutId = "qitem-extended-timeout";
    const deliveryId = await lateQuestion(answeredId);
    await lateQuestion(timedOutId);
    const subscriptions = bus.subscriberCount;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let received = false;
      const waiting = show(answeredId, 55).then(result => { received = true; return result; });
      await vi.waitFor(() => expect(bus.subscriberCount).toBe(subscriptions + 1));
      const timingOut = show(timedOutId, 55);
      await vi.waitFor(() => expect(bus.subscriberCount).toBe(subscriptions + 2));
      expect((await show(timedOutId, 0)).structuredContent).toMatchObject({ item: { state: "pending" } });

      await vi.advanceTimersByTimeAsync(51_000);
      expect(received).toBe(false);
      expect((await lateAnswer(answeredId)).status).toBe(200);
      expect((await waiting).structuredContent).toMatchObject({ item: { state: "done", resolution: "The lead answer" } });
      expect(await lateStatus(answeredId)).not.toHaveProperty("followUpId");
      expect(repo.getById(deliveryId)).toBeNull();

      await vi.advanceTimersByTimeAsync(4_000);
      expect((await timingOut).structuredContent).toMatchObject({ waited: { outcome: "timeout", seconds: 55, followUp: "recorded" } });
      expect(await lateStatus(timedOutId)).toMatchObject({ state: "waiting-for-answer", followUpId: expect.any(String) });
      expect(bus.subscriberCount).toBe(subscriptions);
    } finally {
      vi.useRealTimers();
    }
  });
});
