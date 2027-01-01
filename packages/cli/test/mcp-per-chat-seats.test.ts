// Per-chat seats: one MCP connection whose credential names several seats, with each conversation behind it acting as the
// seat it chose (rig_join's handle, passed as `as`). Against the daemon's real queue routes, over HTTP, through the real
// DaemonClient, so the seat a write is recorded under is the one the daemon saw.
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
import { actingAsSeat, DaemonClient } from "../src/client.js";
import { createMcpServer } from "../src/mcp-server.js";
import { addGrant, readGrants } from "../src/mcp-http.js";
import { externalScope } from "../src/mcp-server.js";
import { RigRepository } from "../../daemon/src/domain/rig-repository.js";
import { SessionRegistry } from "../../daemon/src/domain/session-registry.js";
import { setSelfHostId } from "../../daemon/src/domain/hosts/fanout-contract.js";

const LEAD = "lead@team";
const CODE = "code@team";
const REVIEW = "review@team";

describe("per-chat seats on one MCP connection", () => {
  let db: Database.Database;
  let home: string;
  let server: ServerType;
  let url: string;
  let eventBus: EventBus;
  let queueRepo: QueueRepository;
  const closers: Array<() => Promise<void>> = [];
  const saved = { home: process.env.OPENRIG_HOME, session: process.env.OPENRIG_SESSION_NAME, seats: process.env.OPENRIG_SEATS, node: process.env.OPENRIG_NODE_ID, generation: process.env.OPENRIG_OCCUPANT_GENERATION };

  beforeEach(async () => {
    delete process.env.OPENRIG_OCCUPANT_GENERATION;
    delete process.env.OPENRIG_NODE_ID;
    delete process.env.OPENRIG_SEATS;
    setSelfHostId("per-chat-host");
    db = createDb(":memory:");
    migrate(db, ALL_MIGRATIONS);
    home = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-per-chat-"));
    process.env.OPENRIG_HOME = home;
    const inert = async () => ({ ok: false, error: "inert fixture" });
    // One event bus for the queue and the routes, as the daemon wires them, so a wait hears the rows that arrive.
    eventBus = new EventBus(db);
    queueRepo = new QueueRepository(db, eventBus, { validateRig: () => true });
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
    setSelfHostId(null);
    fs.rmSync(home, { recursive: true, force: true });
    for (const [key, name] of [["home", "OPENRIG_HOME"], ["session", "OPENRIG_SESSION_NAME"], ["seats", "OPENRIG_SEATS"], ["node", "OPENRIG_NODE_ID"], ["generation", "OPENRIG_OCCUPANT_GENERATION"]] as const) {
      if (saved[key] === undefined) delete process.env[name]; else process.env[name] = saved[key];
    }
  });

  /** A stdio-style connection configured once, as an app's MCP entry is: its seat, and any further seats. */
  async function connect(seat: string, seats?: string[], options: Parameters<typeof createMcpServer>[1] = {}, daemonClient = new DaemonClient(url)) {
    process.env.OPENRIG_SESSION_NAME = seat;
    if (seats) process.env.OPENRIG_SEATS = seats.join(","); else delete process.env.OPENRIG_SEATS;
    if (options.seatNodes) daemonClient.originSelfHostId = "per-chat-host";
    const mcp = createMcpServer(daemonClient, options);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "app", version: "1.0.0" });
    await mcp.connect(serverTransport);
    await client.connect(clientTransport);
    closers.push(async () => { await client.close(); await mcp.close(); });
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      const content = result.content as Array<{ text: string }>;
      return { isError: result.isError === true, data: JSON.parse(content[0]!.text), lines: content.slice(1).map((c) => c.text),
        structured: result.structuredContent as Record<string, unknown> };
    };
    return { call, client };
  }
  const sourceOf = (qitemId: string) => (db.prepare("SELECT source_session AS s FROM queue_items WHERE qitem_id = ?").get(qitemId) as { s: string }).s;

  it.each([true, false].flatMap(chooseAs => ["rename", "reuse", "gone", "legacy"].map(mode => ({ mode, chooseAs }))))(
    "carries the effective node: $mode in flight, explicit as=$chooseAs", async ({ mode, chooseAs }) => {
    const rigs = new RigRepository(db), sessions = new SessionRegistry(db);
    const rig = rigs.createRig("team");
    const primary = rigs.addNode(rig.id, "lead", { runtime: "codex" });
    const chosen = rigs.addNode(rig.id, "code", { runtime: "codex" });
    sessions.registerSession(primary.id, LEAD); sessions.registerSession(chosen.id, CODE);
    const acting = chooseAs ? chosen : primary;
    const original = chooseAs ? CODE : LEAD;
    let changed = false;
    const daemonClient = new DaemonClient(url, { sessionName: LEAD, fetchImpl: async (input, init) => {
      if (!changed && String(input).endsWith("/api/queue/create")) {
        changed = true;
        if (mode === "gone") rigs.deleteNode(acting.id);
        else if (mode !== "legacy") {
          db.prepare("UPDATE nodes SET logical_id='renamed' WHERE id=?").run(acting.id);
          db.prepare("UPDATE sessions SET session_name='renamed@team' WHERE node_id=?").run(acting.id);
          if (mode === "reuse") {
            const next = rigs.addNode(rig.id, chooseAs ? "code" : "lead", { runtime: "codex" });
            sessions.registerSession(next.id, original);
          }
        }
      }
      return fetch(input, init);
    } });
    const { call } = await connect(LEAD, [CODE], { seat: LEAD, seats: [CODE],
      ...(mode === "legacy" ? {} : { seatNodes: { [LEAD]: primary.id, [CODE]: chosen.id } }), handleKey: "synthetic-node-test" }, daemonClient);
    const joined = chooseAs ? await call("rig_join", { seat: CODE }) : undefined;
    const made = await call("rig_queue_create", { ...(joined ? { as: joined.data.handle } : {}), destination: REVIEW, body: "Keep this caller's identity." });
    expect(made.isError).toBe(false);
    expect(changed).toBe(true);
    expect(made.lines.join(" ")).toContain(`Acted as ${mode === "rename" || mode === "reuse" ? "renamed@team" : original}`);
    expect(sourceOf(made.data.qitemId)).toBe(mode === "rename" || mode === "reuse" ? "renamed@team" : original);
    expect(made.structured.effectiveSeat).toBe(mode === "rename" || mode === "reuse" ? "renamed@team" : original);
  });

  it("an as inbox wait follows the node in its filter, address, check-in and MCP reply", async () => {
    const rigs = new RigRepository(db), sessions = new SessionRegistry(db);
    const rig = rigs.createRig("team");
    const chosen = rigs.addNode(rig.id, "code", { runtime: "codex" });
    sessions.registerSession(chosen.id, CODE);
    const { call } = await connect(LEAD, [CODE], { seat: LEAD, seats: [CODE], seatNodes: { [CODE]: chosen.id }, handleKey: "synthetic-wait-node" });
    const joined = await call("rig_join", { seat: CODE });
    const subscribe = eventBus.subscribe.bind(eventBus);
    eventBus.subscribe = handler => {
      const unsubscribe = subscribe(handler);
      queueMicrotask(() => {
        db.prepare("UPDATE nodes SET logical_id='renamed' WHERE id=?").run(chosen.id);
        db.prepare("UPDATE sessions SET session_name='renamed@team' WHERE node_id=?").run(chosen.id);
        void queueRepo.create({ sourceSession: LEAD, destinationSession: "renamed@team", body: "for this node", nudge: false });
      });
      return unsubscribe;
    };
    const answer = await call("rig_queue_wait", { as: joined.data.handle, waitSeconds: 2 });
    expect(answer.isError).toBe(false);
    expect(answer.structured).toMatchObject({ seat: "renamed@team", effectiveSeat: "renamed@team", outcome: "work" });
    expect(answer.data.items).toHaveLength(1);
    expect(queueRepo.lastInboxCheckIn("renamed@team").state).toBe("seen");
  });

  it.each([false, true])("managed own MCP calls keep their process generation (several seats=%s)", async several => {
    process.env.OPENRIG_NODE_ID = "own-node";
    process.env.OPENRIG_OCCUPANT_GENERATION = "fixture-own-generation";
    const seen: Headers[] = [];
    const daemonClient = new DaemonClient(url, { fetchImpl: async (input, init) => {
      if (String(input).includes("/api/queue/list")) seen.push(new Headers(init?.headers));
      return fetch(input, init);
    } });
    daemonClient.originSelfHostId = "per-chat-host";
    const app = await connect(CODE, several ? [REVIEW] : undefined, {}, daemonClient);
    expect((await app.call("rig_queue_list", { owned: true })).isError).toBe(false);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.get("X-OpenRig-Occupant-Generation")).toBe("fixture-own-generation");
  });

  it.each([false, true])("an explicit grant caller does not inherit the process generation even with the same seat and node (bound client=%s)", async bound => {
    process.env.OPENRIG_NODE_ID = "own-node";
    process.env.OPENRIG_OCCUPANT_GENERATION = "fixture-own-generation";
    const seen: Headers[] = [];
    const daemonClient = new DaemonClient(url, { ...(bound ? { sessionName: CODE } : {}), fetchImpl: async (input, init) => {
      if (String(input).includes("/api/queue/list")) seen.push(new Headers(init?.headers));
      return fetch(input, init);
    } });
    const app = await connect(CODE, undefined, { seat: CODE, seatNodes: { [CODE]: "own-node" } }, daemonClient);
    expect((await app.call("rig_queue_list", { owned: true })).isError).toBe(false);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.get("X-OpenRig-Occupant-Generation")).toBeNull();
  });

  it("a different selected seat does not inherit the process generation", async () => {
    process.env.OPENRIG_NODE_ID = "own-node";
    process.env.OPENRIG_OCCUPANT_GENERATION = "fixture-own-generation";
    const seen: Headers[] = [];
    const daemonClient = new DaemonClient(url, { fetchImpl: async (input, init) => {
      if (String(input).includes("/api/queue/list")) seen.push(new Headers(init?.headers));
      return fetch(input, init);
    } });
    const app = await connect(CODE, [REVIEW], { seatNodes: { [CODE]: "own-node", [REVIEW]: "other-node" } }, daemonClient);
    const joined = await app.call("rig_join", { seat: REVIEW });
    expect(typeof joined.data.handle).toBe("string");
    expect((await app.call("rig_queue_list", { owned: true, as: joined.data.handle })).isError).toBe(false);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.get("X-OpenRig-Occupant-Generation")).toBeNull();
  });

  it("a refreshed name keeps process identity and a delegated call cannot reuse its cached generation", async () => {
    process.env.OPENRIG_SESSION_NAME = CODE;
    process.env.OPENRIG_OCCUPANT_GENERATION = "fixture-own-generation";
    const seen: Headers[] = [];
    const daemonClient = new DaemonClient(url, { fetchImpl: async (input, init) => {
      const response = await fetch(input, init);
      if (!String(input).includes("/api/queue/list")) return response;
      seen.push(new Headers(init?.headers));
      const headers = new Headers(response.headers);
      headers.set("X-OpenRig-Caller-Session", "renamed@team");
      return new Response(await response.text(), { status: response.status, headers });
    } });
    daemonClient.originSelfHostId = "per-chat-host";
    await actingAsSeat(CODE, CODE, async () => {
      await daemonClient.get("/api/queue/list");
      await daemonClient.get("/api/queue/list");
    }, "own-node", true);
    await actingAsSeat("renamed@team", CODE, () => daemonClient.get("/api/queue/list"), "own-node");
    expect(seen.map(h => h.get("X-OpenRig-Session"))).toEqual([CODE, "renamed@team", "renamed@team"]);
    expect(seen.map(h => h.get("X-OpenRig-Occupant-Generation"))).toEqual(["fixture-own-generation", "fixture-own-generation", null]);
  });

  it("a one-seat connection is exactly as before: no rig_join, no as, and no seat added to its results", async () => {
    const { client, call } = await connect(CODE);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).not.toContain("rig_join");
    for (const tool of tools) expect(Object.keys((tool.inputSchema.properties ?? {}) as object), tool.name).not.toContain("as");
    const created = await call("rig_queue_create", { destination: LEAD, body: "A question for the lead." });
    expect(created.isError).toBe(false);
    expect(created.structured).not.toHaveProperty("effectiveSeat");
    expect(created.lines.join("\n")).not.toMatch(/Acted as/);
    expect(sourceOf(created.data.qitemId)).toBe(CODE);
  });

  it("two chats on one connection each act as the seat they joined: their own work, claims and answers, never each other's", async () => {
    const lead = await connect(LEAD);
    const forCode = (await lead.call("rig_queue_create", { destination: CODE, body: "Build the login page.", summary: "Build login" })).data.qitemId as string;
    const forReview = (await lead.call("rig_queue_create", { destination: REVIEW, body: "Review the login page.", summary: "Review login" })).data.qitemId as string;

    const app = await connect(CODE, [REVIEW]);
    const listed = await app.call("rig_join", {});
    expect(listed.data).toEqual({ seats: [CODE, REVIEW], ownSeat: CODE });
    const codeChat = (await app.call("rig_join", { seat: CODE })).data.handle as string;
    const reviewChat = (await app.call("rig_join", { seat: REVIEW })).data.handle as string;
    expect(codeChat).not.toBe(reviewChat);

    // Each chat waits on its own inbox.
    const codeWork = await app.call("rig_queue_wait", { as: codeChat, waitSeconds: 0 });
    const reviewWork = await app.call("rig_queue_wait", { as: reviewChat, waitSeconds: 0 });
    expect(codeWork.data.items.map((i: { qitemId: string }) => i.qitemId)).toEqual([forCode]);
    expect(reviewWork.data.items.map((i: { qitemId: string }) => i.qitemId)).toEqual([forReview]);
    expect(codeWork.structured).toMatchObject({ effectiveSeat: CODE });
    expect(reviewWork.structured).toMatchObject({ effectiveSeat: REVIEW });
    expect(reviewWork.lines).toContain(`Acted as ${REVIEW}.`);

    // Each claims and answers as itself; the daemon records the seat each chose.
    expect((await app.call("rig_queue_claim", { as: reviewChat, qitemId: forReview })).isError).toBe(false);
    expect((await app.call("rig_queue_update", { as: reviewChat, qitemId: forReview, state: "done", closureReason: "no-follow-on", resolution: "Looks right." })).isError).toBe(false);
    const actor = db.prepare("SELECT actor_session AS a FROM queue_transitions WHERE qitem_id = ? AND state = 'done'").get(forReview) as { a: string };
    expect(actor.a).toBe(REVIEW);
    expect(db.prepare("SELECT claimed_at, state FROM queue_items WHERE qitem_id = ?").get(forCode)).toEqual({ claimed_at: null, state: "pending" });

    // A chat's own list is its own seat's work only.
    const owned = await app.call("rig_queue_list", { as: codeChat, owned: true });
    expect((owned.data as Array<{ qitemId: string }>).map((r) => r.qitemId)).toEqual([forCode]);
  });

  it("without as, a call acts as the connection's own seat and says so, with how to choose another: never refused", async () => {
    const app = await connect(CODE, [REVIEW]);
    const created = await app.call("rig_queue_create", { destination: LEAD, body: "From the default seat." });
    expect(created.isError).toBe(false);
    expect(sourceOf(created.data.qitemId)).toBe(CODE);
    const hint = `Acted as ${CODE}, this connection's own seat. To act as another of its seats (${REVIEW}), call rig_join and pass its handle as as.`;
    expect(created.lines).toContain(hint);
    expect(created.structured).toMatchObject({ effectiveSeat: CODE, joinHint: hint });

    const asReview = (await app.call("rig_join", { seat: REVIEW })).data.handle as string;
    const chosen = await app.call("rig_queue_create", { as: asReview, destination: LEAD, body: "From the review chat." });
    expect(sourceOf(chosen.data.qitemId)).toBe(REVIEW);
  });

  it("refuses a handle this connection didn't give for one of its seats, and writes nothing: never reads it as another seat", async () => {
    const app = await connect(CODE, [REVIEW]);
    // Another connection whose credential names different seats: its handle for a seat both share still doesn't verify here.
    const other = await connect(CODE, [LEAD]);
    const foreign = (await other.call("rig_join", { seat: CODE })).data.handle as string;
    const own = (await app.call("rig_join", { seat: REVIEW })).data.handle as string;
    const tampered = own.replace(/\.[^.]+$/, `.${Buffer.from(LEAD).toString("base64url")}`);
    const forged = `oh1.${Buffer.from(LEAD).toString("base64url")}.${own.split(".")[2]}`;
    const before = (db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n;
    for (const as of [foreign, tampered, forged, "not-a-handle", ""]) {
      const result = await app.call("rig_queue_create", { as, destination: LEAD, body: "Should not be written." });
      expect(result.isError, as).toBe(true);
      expect(result.structured, as).toMatchObject({ code: "handle_not_recognized", seats: [CODE, REVIEW] });
      // The code is in the text the model reads too, not only in the structured result.
      expect(result.data, as).toMatchObject({ ok: false, code: "handle_not_recognized", seats: [CODE, REVIEW] });
    }
    expect((db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n).toBe(before);
    const unknown = await app.call("rig_join", { seat: LEAD });
    expect(unknown).toMatchObject({ isError: true, structured: { code: "seat_not_offered", seats: [CODE, REVIEW] } });
  });

  it("a joined seat replaces only the connection's own seat: a client built for a person keeps the person", async () => {
    process.env.OPENRIG_SESSION_NAME = CODE;
    const own = new DaemonClient(url, { sessionName: CODE });
    const env = new DaemonClient(url);
    const person = new DaemonClient(url, { sessionName: "ada@external" });
    const stamped = async () => Promise.all([own, env, person].map(async (client) => (await client.senderIdentity()).session));
    expect(await actingAsSeat(REVIEW, CODE, stamped)).toEqual([REVIEW, REVIEW, "ada@external"]);
    // Outside the call, each client stamps what it was built with again.
    expect(await stamped()).toEqual([CODE, CODE, "ada@external"]);
  });

  it("joining a seat this OpenRig doesn't have still gives the handle, and says the seat isn't here", async () => {
    const app = await connect(CODE, ["revew@team"]);
    const joined = await app.call("rig_join", { seat: "revew@team" });
    expect(joined.isError).toBe(false);
    expect(joined.data).toMatchObject({ seat: "revew@team", seatHere: false });
    expect(joined.lines[0]).toContain("revew@team isn't a seat on this OpenRig");
  });

  it("joining a hosted member, which has no node, doesn't say the seat isn't here", async () => {
    // A hosted member lives outside a terminal: its roster entry on this host makes it a seat that takes work.
    const folder = path.join(home, "rosters");
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, "team.json"), JSON.stringify({ version: 1, id: "team", name: "Team", purpose: "Ship it",
      curator: { seat: LEAD, host: "host-a" }, updated_at: "2026-12-06",
      members: [{ seat: "grok@team", host: "host-a", capabilities: ["web research"], engagement: ["delegate"],
        use_when: "A question needs current web sources", why: "Searches the web", hosted: true }] }));
    setSelfHostId("host-a");
    try {
      const app = await connect(CODE, ["grok@team"], { rostersFolder: () => folder });
      const joined = await app.call("rig_join", { seat: "grok@team" });
      expect(joined.data).toMatchObject({ seat: "grok@team", seatHere: true });
      expect(joined.lines[0]).not.toContain("isn't a seat on this OpenRig");
    } finally { setSelfHostId(null); }
  });

  it("an external grant's rigs follow the seat a call acts as, so rig_team's choices and its scope agree", () => {
    let seat = "caller@rig-a";
    const scope = externalScope({ principal: "p", owner: false, rigs: [], roots: [], workspace: false,
      external: { objects: { team: ["list"] }, peerSeats: ["peer@rig-a"] } }, () => seat);
    expect(scope.rig("rig-c")).toBe(false);
    // A call acting as another of the grant's seats (rig_join's handle) reads that seat's rig too.
    seat = "other@rig-c";
    expect(scope.rig("rig-c")).toBe(true);
    expect(scope.rig("rig-a")).toBe(true);
  });

  it("a token-file grant can name further seats, kept trimmed and without its own seat", async () => {
    const file = path.join(home, "mcp-http-tokens.json");
    await addGrant(file, { name: "desktop", seat: CODE, seats: [` ${REVIEW} `, CODE, REVIEW], rigs: ["team"], roots: [], workspace: false, owner: false });
    await addGrant(file, { name: "plain", seat: LEAD, rigs: ["team"], roots: [], workspace: false, owner: false });
    const grants = readGrants(file)!;
    expect(grants.find((g) => g.name === "desktop")).toMatchObject({ seat: CODE, seats: [REVIEW] });
    expect(grants.find((g) => g.name === "plain")).not.toHaveProperty("seats");
  });
});
