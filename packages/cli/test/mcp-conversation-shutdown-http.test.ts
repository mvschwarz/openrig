// Separate process-local module state: draining queue waits permanently marks this daemon as stopping.
import { expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createTestApp } from "../../daemon/test/helpers/test-app.js";
import { createDb } from "../../daemon/src/db/connection.js";
import { migrate } from "../../daemon/src/db/migrate.js";
import { ALL_MIGRATIONS } from "../../daemon/src/db/all-migrations.js";
import { EventBus } from "../../daemon/src/domain/event-bus.js";
import { QueueRepository } from "../../daemon/src/domain/queue-repository.js";
import { answerOpenQueueWaits } from "../../daemon/src/domain/queue-read-wait.js";
import { getSelfHostId, setSelfHostId } from "../../daemon/src/domain/hosts/fanout-contract.js";
import { OutboxHandler } from "../../daemon/src/domain/outbox-handler.js";
import { addGrant, startMcpHttpServer } from "../src/mcp-http.js";

it("graceful drain interrupts MCP without stopping the conversation; the same id continues after reopening SQLite", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "conversation-drain-"));
  const dbPath = path.join(home, "queue.sqlite");
  const savedHome = process.env.OPENRIG_HOME;
  const savedDb = process.env.OPENRIG_DB;
  const savedSelf = getSelfHostId();
  process.env.OPENRIG_HOME = home;
  process.env.OPENRIG_DB = dbPath;
  let db = createDb(dbPath);
  migrate(db, ALL_MIGRATIONS);
  db.prepare("INSERT INTO self_host_identity VALUES (1, 'drain-fixture', '', '')").run();
  setSelfHostId("drain-fixture");
  const lead = "lead@team";
  const makeRepo = (bus: EventBus) => new QueueRepository(db, bus, { validateRig: () => true,
    loadHumanRegistry: () => ({ ok: true, entities: [{ entityId: "person", class: "human", address: "person@external",
      displayName: "Person", connectorBindings: [{ kind: "slack", connectorRef: "fixture", secretsRef: "fixture", role: "primary", handle: "U123" }],
      prefs: { deliveryClass: "A" } }] }) });
  let bus = new EventBus(db);
  let repo = makeRepo(bus);
  repo.attachOutbox(new OutboxHandler(db));
  const start = (port: number) => {
    const { app } = createTestApp(db, { appDeps: { queueRepo: repo, eventBus: bus } });
    return new Promise<ServerType>(resolve => {
      const server = serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, () => resolve(server));
    });
  };
  let daemon = await start(0);
  const port = (daemon.address() as AddressInfo).port;
  const closeDaemon = () => new Promise<void>(resolve => { daemon.closeAllConnections(); daemon.close(() => resolve()); });
  const tokenFile = path.join(home, "tokens.json");
  const token = await addGrant(tokenFile, { name: "lead", seat: lead, rigs: [], roots: [], workspace: false, owner: false, person: "person" });
  const mcp = await startMcpHttpServer({ daemonUrl: `http://127.0.0.1:${port}`, host: "127.0.0.1", port: 0, tokenFile });
  const client = new Client({ name: "drain-fixture", version: "1" });
  const next = (waitSeconds = 0, confirmedAnswerIds: string[] = []) => client.callTool({ name: "rig_queue_show",
    arguments: { conversationId: "same-call", waitSeconds, confirmedAnswerIds } });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(mcp.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    for (const [position, lateAnswer] of [false, true].entries()) {
      const created = await client.callTool({ name: "rig_queue_create", arguments: { qitemId: `qitem-drain-${position}`,
        destination: lead, body: "Question", lateAnswer, answerConversation: { id: "same-call", position } } });
      expect(created.isError, JSON.stringify(created.structuredContent)).not.toBe(true);
    }
    const subscriptions = bus.subscriberCount;
    let received = false;
    const waiting = next(50).then(result => { received = true; return result; });
    void waiting.catch(() => undefined);
    await expect.poll(() => bus.subscriberCount).toBe(subscriptions + 1);
    answerOpenQueueWaits();
    await expect.poll(() => received, { timeout: 5_000 }).toBe(true);
    const drained = await waiting;
    expect(drained.structuredContent).toMatchObject({ outcome: "interrupted", conversationId: "same-call" });
    expect(drained.structuredContent).not.toHaveProperty("followUps");
    expect(drained.structuredContent).not.toHaveProperty("followUp");
    expect((await next(50)).structuredContent).toMatchObject({ outcome: "interrupted" });
    expect((await next()).structuredContent).toMatchObject({ outcome: "waiting" });
    expect(db.prepare("SELECT stopped FROM queue_answer_conversations").all()).toEqual([{ stopped: 0 }]);
    expect(db.prepare("SELECT stopped FROM queue_late_answers").all()).toEqual([{ stopped: 0 }]);
    expect(bus.subscriberCount).toBe(subscriptions);

    // Reconstruct the serving HTTP app, bus and repository from the retained database, without touching a live daemon.
    await closeDaemon();
    db.close();
    db = createDb(dbPath);
    bus = new EventBus(db);
    repo = makeRepo(bus);
    repo.attachOutbox(new OutboxHandler(db));
    daemon = await start(port);
    expect((await next()).structuredContent).toMatchObject({ outcome: "waiting" });
    for (const position of [0, 1]) {
      const answered = await fetch(`http://127.0.0.1:${port}/api/queue/qitem-drain-${position}/update`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": lead },
        body: JSON.stringify({ state: "done", closureReason: "no-follow-on", resolution: "Answer" }),
      });
      expect(answered.status, await answered.text()).toBe(200);
      const offered = await next();
      expect(offered.structuredContent).toMatchObject({ outcome: "answer", item: { qitemId: `qitem-drain-${position}` } });
      const id = offered.structuredContent?.answerId;
      if (typeof id !== "string") throw new Error("Expected receipt");
      expect((await next(0, [id])).structuredContent).toMatchObject({ outcome: position === 0 ? "waiting" : "empty" });
    }
  } finally {
    await client.close();
    await mcp.close();
    await closeDaemon();
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
    if (savedHome === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = savedHome;
    if (savedDb === undefined) delete process.env.OPENRIG_DB; else process.env.OPENRIG_DB = savedDb;
    setSelfHostId(savedSelf);
  }
});
