// rig_queue_wait against the daemon's real queue routes, over HTTP, through the real DaemonClient: a seat configured once
// (OPENRIG_SESSION_NAME, as a desktop app's MCP entry sets it) waits for new work addressed to it, and picks it up by claim.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type Database from "better-sqlite3";
import { createTestApp } from "../../daemon/test/helpers/test-app.js";
import { createDb } from "../../daemon/src/db/connection.js";
import { migrate } from "../../daemon/src/db/migrate.js";
import { ALL_MIGRATIONS } from "../../daemon/src/db/all-migrations.js";
import { EventBus } from "../../daemon/src/domain/event-bus.js";
import { QueueRepository } from "../../daemon/src/domain/queue-repository.js";
import { DaemonClient } from "../src/client.js";
import { createMcpServer, QUEUE_WAIT_DEFAULT_SECONDS } from "../src/mcp-server.js";

const DESK = "desk@team";
const IMPL = "impl@team";

describe("rig_queue_wait: waiting for new work addressed to this seat", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let home: string;
  let server: ServerType;
  let url: string;
  const closers: Array<() => Promise<void>> = [];
  const saved = { home: process.env.OPENRIG_HOME, session: process.env.OPENRIG_SESSION_NAME, node: process.env.OPENRIG_NODE_ID };

  beforeEach(async () => {
    delete process.env.OPENRIG_NODE_ID;
    db = createDb(":memory:");
    migrate(db, ALL_MIGRATIONS);
    home = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-queue-wait-"));
    process.env.OPENRIG_HOME = home;
    const inert = async () => ({ ok: false, error: "inert fixture" });
    // One event bus for the queue and the routes, as the daemon wires them, so a wait hears the rows that arrive.
    const eventBus = new EventBus(db);
    // As the daemon's resolver does for an attached seat, impl@team also answers to its physical address "0".
    const queueRepo = new QueueRepository(db, eventBus, { validateRig: () => true,
      resolveSessionAddresses: (name) => name === IMPL ? [IMPL, "0"] : [name] });
    repo = queueRepo;
    const { app } = createTestApp(db, {
      appDeps: {
        sessionTransport: { resolveSessions: async () => ({ ok: false, code: "not_found", error: "inert fixture" }), send: inert, capture: inert, broadcast: inert } as never,
        queueRepo,
        eventBus,
      },
    });
    server = await new Promise<ServerType>((resolve) => {
      const s = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolve(s));
    });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
    if (saved.home === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = saved.home;
    if (saved.session === undefined) delete process.env.OPENRIG_SESSION_NAME; else process.env.OPENRIG_SESSION_NAME = saved.session;
    if (saved.node === undefined) delete process.env.OPENRIG_NODE_ID; else process.env.OPENRIG_NODE_ID = saved.node;
  });

  /** An MCP connection whose server runs as `seat`. Each call sets the env the server reads per request. */
  async function connectAs(seat: string | undefined, options: Parameters<typeof createMcpServer>[1] = {}) {
    const mcp = createMcpServer(new DaemonClient(url), options);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: seat ?? "no-seat", version: "1.0.0" });
    await mcp.connect(serverTransport);
    await client.connect(clientTransport);
    closers.push(async () => { await client.close(); await mcp.close(); });
    const call = async (name: string, args: Record<string, unknown>, onprogress?: (p: { progress: number; message?: string }) => void) => {
      if (seat) process.env.OPENRIG_SESSION_NAME = seat; else delete process.env.OPENRIG_SESSION_NAME;
      const result = await client.callTool({ name, arguments: args }, undefined, onprogress ? { onprogress } : undefined);
      const content = result.content as Array<{ text: string }>;
      return { isError: result.isError === true, data: JSON.parse(content[0]!.text), said: content[1]?.text, structured: result.structuredContent as Record<string, unknown> };
    };
    return { call, client };
  }

  it("an external grant is given only work it can read and claim: not a row addressed to its seat's physical name", async () => {
    const direct = await repo.create({ sourceSession: DESK, destinationSession: IMPL, body: "Direct.", summary: "direct", nudge: false });
    const physical = await repo.create({ sourceSession: DESK, destinationSession: "0", body: "Via the pane.", summary: "via the pane", nudge: false });
    // A local connection reads the seat's current addresses, as list and claim do.
    const local = await connectAs(IMPL);
    const both = await local.call("rig_queue_wait", { waitSeconds: 0 });
    expect((both.data.items as Array<{ qitemId: string }>).map((item) => item.qitemId).sort()).toEqual([direct.qitemId, physical.qitemId].sort());
    // An external grant's show and claim check the exact address, so its wait gives it the direct row only.
    const access = { principal: "grant-p", owner: false, rigs: ["team"], roots: [], workspace: false,
      external: { objects: { queue: ["show", "list", "claim", "update", "wait"] } } };
    const external = await connectAs(IMPL, { seat: IMPL, access });
    const scoped = await external.call("rig_queue_wait", { waitSeconds: 0 });
    expect(scoped.isError).toBe(false);
    expect((scoped.data.items as Array<{ qitemId: string; destinationSession: string }>)).toMatchObject([{ qitemId: direct.qitemId, destinationSession: IMPL }]);
    expect((await external.call("rig_queue_claim", { qitemId: direct.qitemId })).isError).toBe(false);
  });

  it("answers at once with work already waiting, then waits from the cursor for work that arrives, and claims nothing", async () => {
    const desk = await connectAs(DESK);
    const impl = await connectAs(IMPL);
    const first = await desk.call("rig_queue_create", { destination: IMPL, body: "Fix the login page.", summary: "Fix the login page" });
    expect(first.isError).toBe(false);
    const waiting = await impl.call("rig_queue_wait", { waitSeconds: 0 });
    expect(waiting.isError).toBe(false);
    expect(waiting.data).toMatchObject({ seat: IMPL, outcome: "work", items: [{ qitemId: first.data.qitemId, sourceSession: DESK, summary: "Fix the login page" }] });
    expect(waiting.structured).toEqual(waiting.data);
    expect(waiting.said).toContain(`New work for ${IMPL}: ${first.data.qitemId} from ${DESK} (Fix the login page).`);
    expect(waiting.said).toContain(`call rig_queue_wait with since ${waiting.data.cursor}`);
    // Waiting is listening, not a pickup: the row is still pending until it's claimed.
    expect(db.prepare("SELECT state FROM queue_items WHERE qitem_id = ?").get(first.data.qitemId)).toEqual({ state: "pending" });

    const started = Date.now();
    const next = impl.call("rig_queue_wait", { since: waiting.data.cursor, waitSeconds: 20 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const second = await desk.call("rig_queue_create", { destination: IMPL, body: "Then the signup page.", summary: "Then the signup page" });
    const arrived = await next;
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(arrived.data).toMatchObject({ outcome: "work", items: [{ qitemId: second.data.qitemId }] });
    expect(arrived.data.items).toHaveLength(1);
    expect(arrived.data.cursor).toBeGreaterThan(waiting.data.cursor);
  });

  it("says nothing new arrived when its time is up, with the cursor to keep listening from", async () => {
    const impl = await connectAs(IMPL);
    const quiet = await impl.call("rig_queue_wait", { waitSeconds: 1 });
    expect(quiet.isError).toBe(false);
    expect(quiet.data).toMatchObject({ seat: IMPL, items: [], outcome: "timeout" });
    expect(quiet.said).toBe(`Nothing new for ${IMPL} in ${quiet.data.waitedSeconds} seconds. Call rig_queue_wait with since ${quiet.data.cursor} to keep listening.`);
  });

  it("sends progress between its daemon waits when the client asks for it, each higher than the last", async () => {
    const impl = await connectAs(IMPL, { queueWaitProgressSeconds: 1 });
    const progress: Array<{ progress: number; message?: string }> = [];
    const quiet = await impl.call("rig_queue_wait", { waitSeconds: 3 }, (p) => progress.push(p));
    expect(quiet.data.outcome).toBe("timeout");
    expect(progress.map((p) => p.progress)).toEqual([1, 2]);
    expect(progress[0]!.message).toMatch(new RegExp(`^Listening for new work for ${IMPL}: \\d+ seconds so far$`));
  });

  it("a seat that's waiting shows as listening in the receipt of work sent to it", async () => {
    const desk = await connectAs(DESK);
    const impl = await connectAs(IMPL);
    const before = await desk.call("rig_queue_create", { destination: IMPL, body: "Before it listened." });
    expect((before.data.advisories ?? []).map((a: { code?: string }) => a.code)).not.toContain("destination_reachability");
    await impl.call("rig_queue_wait", { waitSeconds: 0 });
    const after = await desk.call("rig_queue_create", { destination: IMPL, body: "While it listens." });
    expect(after.data.advisories).toContainEqual(expect.objectContaining({ code: "destination_reachability", destinationSession: IMPL,
      listening: true, message: expect.stringContaining(`${IMPL} is listening`) }));
  });

  it("needs this server's seat", async () => {
    const nobody = await connectAs(undefined);
    const result = await nobody.call("rig_queue_wait", { waitSeconds: 0 });
    expect(result.isError).toBe(true);
    expect(result.structured).toMatchObject({ code: "seat_required" });
  });

  it(`waits ${QUEUE_WAIT_DEFAULT_SECONDS} seconds by default and at most that, unless the operator raises the ceiling`, async () => {
    const schemaOf = async (options: Parameters<typeof createMcpServer>[1]) => {
      const { client } = await connectAs(IMPL, options);
      const tool = (await client.listTools()).tools.find((t) => t.name === "rig_queue_wait")!;
      return { description: tool.description ?? "", max: (tool.inputSchema.properties as Record<string, { maximum?: number }>).waitSeconds!.maximum };
    };
    const standard = await schemaOf({});
    expect(standard.max).toBe(QUEUE_WAIT_DEFAULT_SECONDS);
    expect(standard.description).toContain(`It waits ${QUEUE_WAIT_DEFAULT_SECONDS} seconds by default, and sends progress`);
    const raised = await schemaOf({ queueWaitCeilingSeconds: 600 });
    expect(raised.max).toBe(600);
    expect(raised.description).toContain(`It waits ${QUEUE_WAIT_DEFAULT_SECONDS} seconds by default, and up to 600`);
    const impl = await connectAs(IMPL);
    // Refused as invalid input, as an error result or a protocol error: never a wait past the ceiling.
    const refused = await impl.client.callTool({ name: "rig_queue_wait", arguments: { waitSeconds: QUEUE_WAIT_DEFAULT_SECONDS + 1 } })
      .then((result) => result.isError === true, () => true);
    expect(refused).toBe(true);
  });
});
