// An MCP-only caller, the real HTTP request/queue routes and SQLite, with a deterministic hub peer.
// No model or installed CLI is used; the connector's existing reconciliation carries the peer answer back.
// The hub double speaks the network hub's side of OpenRig 0.8.2: its team read (rig_team) gives each member's connection,
// its items carry the parties' connections, and a create addressed to a connection (con_…) reaches that member.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { Hono } from "hono";
import { serve, type ServerType } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type Database from "better-sqlite3";
import { setSelfHostId } from "../../daemon/src/domain/hosts/fanout-contract.js";
import { createDb } from "../../daemon/src/db/connection.js";
import { migrate } from "../../daemon/src/db/migrate.js";
import { ALL_MIGRATIONS } from "../../daemon/src/db/all-migrations.js";
import { createTestApp } from "../../daemon/test/helpers/test-app.js";
import { QueueRepository } from "../../daemon/src/domain/queue-repository.js";
import { SessionRegistry } from "../../daemon/src/domain/session-registry.js";
import { EventBus } from "../../daemon/src/domain/event-bus.js";
import { OutboxHandler } from "../../daemon/src/domain/outbox-handler.js";
import { NetworkBindingStore, type NetworkBinding } from "../../daemon/src/domain/network/network-bindings.js";
import { networkRoutes } from "../../daemon/src/routes/network.js";
import { originateNetworkRequest, reconcileNetworkRequests } from "../../daemon/src/domain/network/network-requests.js";
import { HubError, type HubItem, type HubSession } from "../../daemon/src/domain/network/hub-client.js";
import { DaemonClient } from "../src/client.js";
import { createMcpServer } from "../src/mcp-server.js";

const SEAT = "agent@lab", PEER = "pod-peer@hub@host-5e6f7a8b", PARTICIPANT = "agent@lab@host-1a2b3c4d";
/** A hosted member: a roster member with no node or terminal, which works through its own token-file grant. */
const MEMBER = "planner@my-rig", MEMBER_ADDRESS = "planner@my-rig@host-1a2b3c4d", MEMBER_CONNECTION = "con_planner";
/** The hub's ids: this binding's participant's connection and network, and the peer's connection. */
const CONNECTION = "con_agent", NETWORK = "net7f3a9c", PEER_CONNECTION = "con_peer";
const request = { requestId: "qitem-mcp-network", peer: PEER, body: "Review the release notes", summary: "Review notes" };

describe("MCP network request through the existing daemon route", () => {
  let db: Database.Database, home: string, queue: QueueRepository, bindings: NetworkBindingStore, binding: NetworkBinding;
  let server: ServerType, url: string, hub: HubSession;
  let hubRefusal: HubError | null, loseReply: boolean, requesterQuestions: boolean;
  /** Runs while the hub is asked whom a peer name is, between the caller's check and the request's record. */
  let duringTeamRead: (() => void | Promise<void>) | null;
  const items = new Map<string, HubItem>();
  const closers: Array<() => Promise<void>> = [];
  let creates: number;
  /** The destination each create named, in order: the pinned connection, never the address. */
  let destinations: string[];

  beforeEach(async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", SEAT);
    vi.stubEnv("OPENRIG_NODE_ID", "");
    vi.stubEnv("RIGGED_NODE_ID", "");
    db = createDb(":memory:");
    migrate(db, ALL_MIGRATIONS);
    home = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-network-"));
    vi.stubEnv("OPENRIG_HOME", home);
    queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true, isHostedMember: (seat) => seat === MEMBER });
    queue.attachOutbox(new OutboxHandler(db));
    const setup = createTestApp(db, { appDeps: { queueRepo: queue } });
    const rig = setup.rigRepo.createRig("lab");
    const node = setup.rigRepo.addNode(rig.id, "agent", { runtime: "codex" });
    setup.sessionRegistry.registerSession(node.id, SEAT);
    bindings = new NetworkBindingStore(db, home);
    binding = bindings.create({ session: SEAT, hubUrl: "https://hub.example/mcp", hubSeat: PARTICIPANT, token: "fixture-token", connection: CONNECTION, network: NETWORK });
    items.clear(); creates = 0; destinations = []; hubRefusal = null; loseReply = false; requesterQuestions = true; duringTeamRead = null;
    hub = {
      offers: async (_tool, property) => property !== "requesterOf" || requesterQuestions,
      listOwned: async () => [], claim: async () => {}, note: async () => {}, release: async () => {}, close: async () => {}, end: async () => {},
      team: async () => { const during = duringTeamRead; duringTeamRead = null; await during?.(); return { you: { address: PARTICIPANT, connection: CONNECTION, network: NETWORK }, seats: [{ session: PEER, connection: PEER_CONNECTION }] }; },
      show: async (id) => { const item = items.get(id); if (!item) throw new HubError("refused", "No such item", "qitem_not_found"); return item; },
      create: async (input) => {
        if (hubRefusal) throw hubRefusal;
        // A question to the requester of an item goes to whoever sent that item, from whoever it was sent to.
        const of = input.requesterOf !== undefined ? items.get(input.requesterOf) : undefined;
        if (input.requesterOf !== undefined) {
          if (!of) throw new HubError("refused", `No item ${input.requesterOf} here.`, "requester_unreachable");
          if (!items.has(input.qitemId)) {
            creates++;
            items.set(input.qitemId, { qitemId: input.qitemId, sourceSession: of.destinationSession, sourceConnection: of.destinationConnection ?? null,
              destinationSession: of.sourceSession, destinationConnection: of.sourceConnection ?? null, state: "pending", body: input.body,
              summary: input.summary ?? null, resolution: null, closureReason: null, requesterOf: input.requesterOf });
          }
          return items.get(input.qitemId)!;
        }
        destinations.push(input.destination!);
        let item = items.get(input.qitemId);
        if (!item) {
          // The hub resolves a connection to its member; anything else (an address, say) isn't one of its connections here.
          if (input.destination !== PEER_CONNECTION) throw new HubError("refused", `No agent holds ${input.destination} on this network.`, "connection_gone");
          creates++;
          item = { qitemId: input.qitemId, sourceSession: PARTICIPANT, destinationSession: PEER, sourceConnection: CONNECTION, destinationConnection: PEER_CONNECTION,
            state: "pending", body: input.body, summary: input.summary ?? null, resolution: null, closureReason: null };
          items.set(item.qitemId, item);
        }
        if (loseReply) { loseReply = false; throw new HubError("unavailable", "Reply lost after create"); }
        return item;
      },
    };
    vi.stubEnv("OPENRIG_AUTH_BEARER_TOKEN", "required-fixture-bearer");
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("rigRepo" as never, setup.rigRepo as never); c.set("queueRepo" as never, queue as never);
      // A queue create to an agent on the network goes through the sender's binding to this hub double, from a machine whose
      // host list names no other machine.
      c.set("networkHome" as never, home as never); c.set("networkHubConnect" as never, (async () => hub) as never);
      c.set("hostRegistryLoader" as never, (() => ({ ok: true, registry: { hosts: [] } })) as never);
      await next();
    });
    app.route("/api/network", networkRoutes({ home, bearerToken: "required-fixture-bearer", hubConnect: async () => hub }));
    app.route("/", setup.app);
    server = await new Promise<ServerType>((resolve) => {
      const s = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolve(s));
    });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close(); setSelfHostId(null); fs.rmSync(home, { recursive: true, force: true }); vi.unstubAllEnvs();
  });

  async function connect(options: Parameters<typeof createMcpServer>[1] = {}, daemon = new DaemonClient(url)) {
    const mcp = createMcpServer(daemon, options);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "mcp-only", version: "1" });
    await mcp.connect(st); await client.connect(ct);
    closers.push(async () => { await client.close(); await mcp.close(); });
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      return { error: result.isError === true, data: result.structuredContent as Record<string, any>,
        text: (result.content as Array<{ text: string }>).map((c) => c.text).join("\n") };
    };
    return { client, call };
  }

  it("sends without a CLI on PATH, retries once, and reads the peer answer on the same OpenRig-owned row", async () => {
    const { call, client } = await connect();
    vi.stubEnv("PATH", "");
    const tools = (await client.listTools()).tools;
    const tool = tools.find((t) => t.name === "rig_network_request")!;
    // A peer or, instead, the requester of network work the caller holds: so neither is required on its own.
    expect([...(tool.inputSchema.required ?? [])].sort()).toEqual(["body", "requestId"]);
    expect(Object.keys(tool.inputSchema.properties ?? {})).toEqual(expect.arrayContaining(["peer", "requesterOf"]));
    expect(tool.description).toContain("continuationQitemId");
    expect(tool.description).toContain("external MCP conversation is not promised a wake");
    const sent = await call("rig_network_request", request);
    expect(sent.error).toBe(false);
    expect(sent.data).toMatchObject({ localQitemId: request.requestId, state: "sent", sourceSession: SEAT });
    expect(sent.data.followUp).toContain(sent.data.continuationQitemId);
    expect(sent.data.followUp).not.toContain("claim a separate");
    expect(queue.getById(sent.data.continuationQitemId)).toMatchObject({ destinationSession: SEAT, state: "blocked", blockedOn: request.requestId });
    expect(queue.getById(request.requestId)).toMatchObject({ sourceSession: SEAT, destinationSession: "daemon@kernel", state: "blocked" });
    expect(queue.listTransitions(request.requestId)[0]).toMatchObject({ identityProvenance: "transport:v1" });
    expect((await call("rig_network_request", request)).data.hubQitemId).toBe(sent.data.hubQitemId);
    expect(creates).toBe(1); expect(items.size).toBe(1);
    // The create went to the peer's connection, pinned from the team read when the request was recorded.
    expect(destinations).toEqual([PEER_CONNECTION]);
    expect(db.prepare("SELECT peer, peer_connection AS peerConnection, connection_id AS connection FROM network_requests WHERE local_qitem_id = ?").get(request.requestId))
      .toEqual({ peer: PEER, peerConnection: PEER_CONNECTION, connection: CONNECTION });
    Object.assign(items.get(sent.data.hubQitemId)!, { state: "done", resolution: "The release notes are accurate.", closureReason: "no-follow-on" });
    await reconcileNetworkRequests({ db, queueRepo: queue, bindings, home }, binding, hub);
    expect(queue.getById(sent.data.continuationQitemId)).toMatchObject({ state: "pending", blockedOn: null });
    const read = await call("rig_queue_show", { qitemId: request.requestId });
    expect(read.error).toBe(false);
    expect(read.data.item).toMatchObject({ state: "done", resolution: "The release notes are accurate.", destinationSession: "daemon@kernel" });
    expect(read.text).toContain(PEER);
    expect((await call("rig_network_request", request)).data.message).toContain("has closed");
    expect(creates).toBe(1);
  });

  it("keeps a recorded MCP caller distinct from the binding seat", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "caller@lab");
    const { call } = await connect();
    const result = await call("rig_network_request", { ...request, binding: binding.id });
    expect(result.error).toBe(false);
    expect(queue.getById(request.requestId)?.sourceSession).toBe("caller@lab");
    expect(queue.getById(result.data.continuationQitemId)?.destinationSession).toBe(SEAT);
  });

  it("reuses an issued conversation address and lets that conversation claim a question sent there (#4059)", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", undefined);
    const { call } = await connect({ conversationKey: () => "codex:network-test" });
    const first = await call("rig_network_request", { ...request, binding: binding.id });
    expect(first.error).toBe(false);
    const address = first.data.returnRoute;
    expect(address).toMatch(/^conversation-.*@kernel$/);
    expect(first.data).toMatchObject({ sourceSession: address, returnRouteBasis: "issued-actor" });
    expect(first.data.followUp).toContain("external MCP client must check");
    expect(queue.listTransitions(request.requestId)[0]).toMatchObject({ identityProvenance: "claimed:v1" });
    const second = await call("rig_network_request", { ...request, requestId: "qitem-next-request", binding: binding.id });
    expect(second.data.returnRoute).toBe(address);
    await queue.create({ qitemId: "qitem-question", sourceSession: SEAT, destinationSession: address, body: "Which notes?", nudge: false });
    expect((await call("rig_queue_claim", { qitemId: "qitem-question" })).error).toBe(false);
    expect(queue.getById("qitem-question")?.state).toBe("in-progress");
  });

  it("records an authenticated work caller's principal and lets it read its answer", async () => {
    // Principal headers travel only to this host's own daemon, identified as in the HTTP MCP fixtures.
    const identity = path.join(home, "identity.sqlite");
    const idDb = createDb(identity);
    idDb.exec("CREATE TABLE self_host_identity (singleton INTEGER PRIMARY KEY, host_id TEXT)");
    idDb.prepare("INSERT INTO self_host_identity VALUES (1, 'test-host')").run();
    idDb.close(); vi.stubEnv("OPENRIG_DB", identity); setSelfHostId("test-host");
    const seat = "caller@lab", principal = { source: "file", id: "work-caller" };
    const access = { principal: principal.id, owner: false, rigs: ["lab"], roots: [], workspace: false };
    const daemon = new DaemonClient(url, { sessionName: seat, principal });
    const { call } = await connect({ seat, access }, daemon);
    const sent = await call("rig_network_request", { ...request, binding: binding.id });
    expect(sent.error).toBe(false);
    expect(queue.getById(request.requestId)?.sourceSession).toBe(seat);
    expect(queue.listTransitions(request.requestId)[0]).toMatchObject({ identityProvenance: "principal:v1", identityPrincipal: JSON.stringify(principal) });
    expect((await call("rig_queue_show", { qitemId: request.requestId })).error).toBe(false);
  });


  it.each(["scoped", "owner", "unscoped"] as const)("r3 ambiguous hub id keeps candidate visibility for %s MCP", async mode => {
    const hubId = "shared-hub-alias";
    const ids = ["qitem-visible", "qitem-outside-one", "qitem-outside-two"];
    for (const [index, id] of ids.entries()) {
      await queue.create({ qitemId: id, sourceSession: index === 0 ? SEAT : "agent@other",
        destinationSession: "daemon@kernel", body: "Fixture task", tags: ["network-hub-item:" + hubId], nudge: false });
    }
    const access = { principal: "scoped", owner: mode === "owner", rigs: ["lab"], roots: [], workspace: false };
    const { call } = await connect(mode === "unscoped" ? {} : { access });
    const result = await call("rig_queue_show", { qitemId: hubId });
    expect(result.error).toBe(true);
    expect(result.data.code).toBe("network_hub_item_ambiguous");
    if (mode === "scoped") {
      for (const id of [ids[1], ids[2], ids[0]]) expect(JSON.stringify(result)).not.toContain(id);
      expect((await call("rig_queue_show", { qitemId: ids[0] })).error).toBe(false);
      expect((await call("rig_queue_show", { qitemId: ids[1] })).data.code).toBe("out_of_scope");
    } else {
      expect(JSON.parse(result.text).localQitemIds).toEqual(expect.arrayContaining(ids));
      expect(JSON.parse(result.text).localQitemIds).toHaveLength(ids.length);
    }
  });

  it("r3 scoped wait error omits unchecked alias candidates after the exact row disappears", async () => {
    const id = "qitem-readable-before-wait";
    const outside = ["qitem-wait-outside-one", "qitem-wait-outside-two"];
    await queue.create({ qitemId: id, sourceSession: SEAT, destinationSession: "daemon@kernel", body: "Visible task", nudge: false });
    for (const qitemId of outside) {
      await queue.create({ qitemId, sourceSession: "agent@other", destinationSession: "daemon@kernel",
        body: "Other task", tags: ["network-hub-item:" + id], nudge: false });
    }
    const daemon = new DaemonClient(url);
    const get = daemon.get.bind(daemon);
    let removed = false;
    vi.spyOn(daemon, "get").mockImplementation(<T = unknown>(route: string, options?: Parameters<DaemonClient["get"]>[1]) => {
      if (route === "/api/queue/" + id + "?waitSeconds=1") {
        db.prepare("DELETE FROM queue_items WHERE qitem_id = ?").run(id);
        removed = true;
      }
      return get<T>(route, options);
    });
    const access = { principal: "scoped", owner: false, rigs: ["lab"], roots: [], workspace: false };
    const { call } = await connect({ access }, daemon);
    const result = await call("rig_queue_show", { qitemId: id, waitSeconds: 1 });
    expect(removed).toBe(true);
    expect(result.error).toBe(true);
    expect(result.data.code).toBe("network_hub_item_ambiguous");
    for (const candidate of outside) expect(JSON.stringify(result)).not.toContain(candidate);
  });

  it("keeps existing binding scope and read-only tool availability", async () => {
    const access = { principal: "other", owner: false, rigs: ["other"], roots: [], workspace: false };
    const { call } = await connect({ seat: "caller@other", access });
    const denied = await call("rig_network_request", { ...request, binding: binding.id });
    expect(denied.error).toBe(true); expect(denied.data.code).toBe("out_of_scope");
    expect(creates).toBe(0);
    const readOnly = await connect({ access: { ...access, owner: true, readOnly: true } });
    expect((await readOnly.client.listTools()).tools.some((t) => t.name === "rig_network_request")).toBe(false);
  });

  it.each(["earlier@lab", "ops-agent@lab"])("keeps binding scope consistent for the route's accepted name %s", async (ref) => {
    const registry = new SessionRegistry(db);
    registry.registerSession(binding.nodeId, "earlier@lab");
    registry.registerSession(binding.nodeId, SEAT);
    registry.updateBinding(binding.nodeId, { tmuxSession: SEAT });
    db.prepare("UPDATE nodes SET logical_id = 'ops.agent' WHERE id = ?").run(binding.nodeId);
    expect(bindings.find(ref)?.id).toBe(binding.id);
    expect(binding.localSession).not.toBe(ref);
    const access = { principal: "scoped", owner: false, rigs: ["other"], roots: [], workspace: false };
    const outside = await connect({ seat: "caller@other", access });
    const denied = await outside.call("rig_network_request", { ...request, binding: ref });
    expect(denied.error).toBe(true);
    expect(denied.data.code).toBe("out_of_scope");
    expect(creates).toBe(0);
    expect(queue.getById(request.requestId)).toBeNull();
    const allowed = await connect({ seat: "caller@lab", access: { ...access, rigs: ["lab"] } });
    expect((await allowed.call("rig_network_request", { ...request, binding: ref })).error).toBe(false);
    expect(creates).toBe(1);
  });

  // The daemon also finds a binding by its network address, whose rig part is the hub's naming, not the local seat's rig. The
  // grant is checked against the seat the daemon resolves, and that same binding is the one used, by its id.
  it("checks a binding named by its network address against its local seat, and sends through that same binding", async () => {
    const address = "agent@hubrig@host-1a2b3c4d";
    db.prepare("UPDATE network_bindings SET hub_seat = ? WHERE id = ?").run(address, binding.id);
    expect(bindings.find(address)?.localSession).toBe(SEAT);
    const access = { principal: "scoped", owner: false, rigs: ["hubrig"], roots: [], workspace: false };
    const outside = await connect({ seat: "caller@hubrig", access });
    const denied = await outside.call("rig_network_request", { ...request, binding: address });
    expect(denied.data.code).toBe("out_of_scope");
    const question = await outside.call("rig_network_request", { binding: address, requesterOf: "work-of-agent", requestId: "q-outside", body: "Which hall?" });
    expect(question.data.code).toBe("out_of_scope");
    expect(creates).toBe(0);
    expect(queue.getById(request.requestId)).toBeNull();
    const allowed = await connect({ seat: "caller@lab", access: { ...access, rigs: ["lab"] } });
    const sent = await allowed.call("rig_network_request", { ...request, binding: address });
    expect(sent.error).toBe(false);
    expect(creates).toBe(1);
  });

  // An older session name finds its node, whatever rig that node's seat is in now: the grant is checked against the seat the
  // request would be recorded for, the binding's current one.
  it("checks a binding named by an older session name against the seat it has now", async () => {
    const registry = new SessionRegistry(db);
    registry.registerSession(binding.nodeId, "earlier@alpha");
    registry.registerSession(binding.nodeId, SEAT);
    registry.updateBinding(binding.nodeId, { tmuxSession: SEAT });
    expect(bindings.find("earlier@alpha")?.id).toBe(binding.id);
    const alpha = await connect({ seat: "caller@alpha", access: { principal: "scoped", owner: false, rigs: ["alpha"], roots: [], workspace: false } });
    expect((await alpha.call("rig_network_request", { ...request, binding: "earlier@alpha" })).data.code).toBe("out_of_scope");
    expect((await alpha.call("rig_network_request", { binding: "earlier@alpha", requesterOf: "work-of-agent", requestId: "q-earlier", body: "Which hall?" })).data.code).toBe("out_of_scope");
    expect(creates).toBe(0);
    expect(queue.getById(request.requestId)).toBeNull();
  });

  // A binding carried to another seat after the caller's check records nothing for that seat: the check and the record are
  // about one binding on one seat.
  it("records nothing when the binding is carried to another seat while the request is being made", async () => {
    const setup = createTestApp(db, { appDeps: { queueRepo: queue } });
    const beta = setup.rigRepo.createRig("beta");
    const other = setup.rigRepo.addNode(beta.id, "agent", { runtime: "codex" });
    setup.sessionRegistry.registerSession(other.id, "agent@beta");
    duringTeamRead = () => { db.prepare("UPDATE network_bindings SET node_id = ?, local_session = ? WHERE id = ?").run(other.id, "agent@beta", binding.id); };
    const { call } = await connect({ seat: "caller@lab", access: { principal: "scoped", owner: false, rigs: ["lab"], roots: [], workspace: false } });
    const moved = await call("rig_network_request", { ...request, binding: SEAT });
    expect(moved.error).toBe(true);
    expect(moved.data.code).toBe("binding_moved");
    expect(creates).toBe(0);
    expect(queue.getById(request.requestId)).toBeNull();
  });

  // The same, when a caller for the seat the binding moved to records the same request id first: the first caller's check
  // covers that receipt too, which is left as that caller recorded it.
  it("records and reads nothing for the first caller when the binding moves and another caller records the same id first", async () => {
    const setup = createTestApp(db, { appDeps: { queueRepo: queue } });
    const beta = setup.rigRepo.createRig("beta");
    const other = setup.rigRepo.addNode(beta.id, "agent", { runtime: "codex" });
    setup.sessionRegistry.registerSession(other.id, "agent@beta");
    duringTeamRead = async () => {
      db.prepare("UPDATE network_bindings SET node_id = ?, local_session = ? WHERE id = ?").run(other.id, "agent@beta", binding.id);
      // The new seat's own request under the same id, recorded and sent while the first caller's lookup is pending.
      await originateNetworkRequest({ db, queueRepo: queue, bindings, home, connect: async () => hub }, bindings.get(binding.id)!,
        { peer: PEER, requestId: request.requestId, body: request.body, summary: request.summary });
    };
    const { call } = await connect({ seat: "caller@lab", access: { principal: "scoped", owner: false, rigs: ["lab"], roots: [], workspace: false } });
    const moved = await call("rig_network_request", { ...request, binding: SEAT });
    expect(moved.error).toBe(true);
    expect(moved.data.code).toBe("binding_moved");
    expect(creates).toBe(1);
    // The other caller's receipt and request stay as it recorded them.
    expect(queue.getById(request.requestId)).toMatchObject({ qitemId: request.requestId, state: "blocked" });
    expect(db.prepare("SELECT node_id FROM network_requests WHERE local_qitem_id = ?").get(request.requestId)).toEqual({ node_id: other.id });
  });

  it("keeps an unknown binding in the caller's scope readable as not found", async () => {
    const access = { principal: "scoped", owner: false, rigs: ["lab"], roots: [], workspace: false };
    const { call } = await connect({ seat: "caller@lab", access });
    const missing = await call("rig_network_request", { ...request, binding: "missing@lab" });
    expect(missing.error).toBe(true);
    expect(missing.data.code).toBe("binding_not_found");
    expect(creates).toBe(0);
  });

  it("recovers a lost hub reply using the same id, and refuses changed request text without a duplicate", async () => {
    const { call } = await connect(); loseReply = true;
    expect((await call("rig_network_request", request)).data.state).toBe("unknown");
    expect((await call("rig_network_request", request)).data.state).toBe("sent");
    const changed = await call("rig_network_request", { ...request, body: "Different work" });
    expect(changed.error).toBe(true); expect(changed.data.code).toBe("request_id_reused");
    expect(creates).toBe(1);
  });

  it("returns the existing missing-binding and authentication errors readably", async () => {
    const { call } = await connect();
    const missing = await call("rig_network_request", { ...request, binding: "missing" });
    expect(missing.error).toBe(true); expect(missing.data.code).toBe("binding_not_found");
    expect(missing.text).toContain("No network binding or connected seat is named 'missing'.");
    vi.stubEnv("OPENRIG_AUTH_BEARER_TOKEN", "");
    const denied = await call("rig_network_request", request);
    const cliRoute = await fetch(`${url}/api/network/bindings/${binding.id}/requests`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request),
    });
    expect(denied.error).toBe(true); expect(denied.data.status).toBe(cliRoute.status);
    expect(JSON.parse(denied.text)).toEqual(await cliRoute.json());
    expect(creates).toBe(0);
  });

  it("keeps a hub out_of_scope refusal and marks the recorded request failed", async () => {
    const { call } = await connect(); hubRefusal = new HubError("refused", "Target is outside this connection's scope.", "out_of_scope");
    const denied = await call("rig_network_request", request);
    expect(denied.error).toBe(true); expect(JSON.parse(denied.text).state).toBe("refused");
    expect(denied.text).toContain("Target is outside this connection's scope.");
    expect(denied.text).toContain("out_of_scope");
    expect(queue.getById(request.requestId)?.state).toBe("failed");
  });

  it("pins a short peer name to the one member the team lists under it; an address the team doesn't list is refused and nothing is recorded", async () => {
    const { call } = await connect();
    const missing = await call("rig_network_request", { ...request, peer: "pod-nobody@hub@host-5e6f7a8b" });
    expect(missing.error).toBe(true);
    expect(missing.data.code).toBe("peer_not_found");
    expect(missing.text).toContain("No agent at pod-nobody@hub@host-5e6f7a8b on this network");
    expect(queue.getById(request.requestId)).toBeNull();
    expect(db.prepare("SELECT COUNT(*) AS n FROM network_requests").get()).toEqual({ n: 0 });
    expect(creates).toBe(0);
    const short = await call("rig_network_request", { ...request, peer: "pod-peer@hub" });
    expect(short.error).toBe(false);
    expect(short.data).toMatchObject({ state: "sent", peer: "pod-peer@hub" });
    expect(destinations).toEqual([PEER_CONNECTION]);
  });

  it("an address that names this binding's network is sent without it; another network's is refused and nothing is recorded", async () => {
    const { call } = await connect();
    const crossing = await call("rig_network_request", { ...request, peer: `${PEER}@net0other1` });
    expect(crossing.error).toBe(true);
    expect(crossing.data.code).toBe("crossing_networks");
    expect(crossing.text).toContain("crossing networks isn't supported yet");
    expect(queue.getById(request.requestId)).toBeNull();
    const own = await call("rig_network_request", { ...request, peer: `${PEER}@${NETWORK}` });
    expect(own.error).toBe(false);
    expect(own.data).toMatchObject({ state: "sent", peer: PEER });
    expect(destinations).toEqual([PEER_CONNECTION]);
  });

  it("a binding still waiting for the hub's ids sends nothing and records nothing", async () => {
    db.prepare("UPDATE network_bindings SET connection_id = NULL, network_id = NULL WHERE id = ?").run(binding.id);
    const { call } = await connect();
    const waiting = await call("rig_network_request", request);
    expect(waiting.error).toBe(true);
    expect(waiting.data.code).toBe("binding_waiting");
    expect(waiting.text).toContain("still waiting for the hub's ids");
    expect(queue.getById(request.requestId)).toBeNull();
    expect(creates).toBe(0);
  });

  // rig_queue_create to an agent's address at a location no host here has goes to the network as a request. Red before:
  // nothing in the result said that localQitemId is this machine's own request item rather than a row addressed to the peer.
  it("rig_queue_create to an agent on the network returns the network request, its local item the request's for the hub item", async () => {
    const { call } = await connect();
    const sent = await call("rig_queue_create", { qitemId: "qitem-mcp-queue", destination: PEER, body: "Review the release notes" });
    expect(sent.error, sent.text).toBe(false);
    expect(sent.data).toMatchObject({ localQitemId: "qitem-mcp-queue", state: "sent", network: { bindingId: binding.id, networkId: NETWORK, address: PEER } });
    expect(sent.data.followUp).toBe(`This went to the network as a request, so no row here is addressed to ${PEER}. localQitemId (qitem-mcp-queue) is this `
      + `machine's own request item, for the hub's item ${sent.data.hubQitemId}: read its actual disposition, result and closing note with rig_queue_show and qitemId qitem-mcp-queue.`);
    expect(destinations).toEqual([PEER_CONNECTION]);
    expect(queue.getById("qitem-mcp-queue")).toMatchObject({ sourceSession: SEAT, destinationSession: "daemon@kernel", state: "blocked" });
  });

  // The same create again after the peer's answer closed its request item: the daemon says it has closed, and the result's
  // follow-up says where to read it without calling it parked.
  it("rig_queue_create retried after its network request closed: the follow-up doesn't say it's still parked", async () => {
    const { call } = await connect();
    const args = { qitemId: "qitem-mcp-queue-again", destination: PEER, body: "Review the release notes" };
    const sent = await call("rig_queue_create", args);
    expect(sent.error, sent.text).toBe(false);
    Object.assign(items.get(sent.data.hubQitemId)!, { state: "done", resolution: "The release notes are accurate.", closureReason: "no-follow-on" });
    await reconcileNetworkRequests({ db, queueRepo: queue, bindings, home }, binding, hub);
    expect(queue.getById("qitem-mcp-queue-again")?.state).toBe("done");
    const again = await call("rig_queue_create", args);
    expect(again.error, again.text).toBe(false);
    expect(again.data).toMatchObject({ localQitemId: "qitem-mcp-queue-again", state: "sent" });
    expect(again.data.message).toContain("It has closed");
    // Red before: "parked on the hub's item ... until its answer closes it", beside a message saying it has closed.
    expect(again.data.followUp).not.toContain("until its answer closes it");
    expect(again.data.followUp).toContain("read its actual disposition, result and closing note with rig_queue_show and qitemId qitem-mcp-queue-again.");
    expect(creates).toBe(1);
  });

  // A seat-configured conversation's create carries returnRoute "auto" on its own; a network request carries no return
  // route, so the work is delivered without it and the answer says so. Red before: refused as network_create_options, an
  // option the caller never set, and nothing was sent. (The delivery is the daemon's queue route; this is its MCP path.)
  it("rig_queue_create from a seat-configured conversation to an agent on the network is delivered, and says its return route wasn't carried", async () => {
    const { call } = await connect({ conversationKey: () => "codex:network-test" });
    const sent = await call("rig_queue_create", { qitemId: "qitem-mcp-queue-route", destination: PEER, body: "Review the release notes" });
    expect(sent.error, sent.text).toBe(false);
    expect(sent.data).toMatchObject({ localQitemId: "qitem-mcp-queue-route", state: "sent" });
    expect(sent.data.returnRouteNotCarried).toEqual(expect.any(String));
    expect(creates).toBe(1);
    expect(destinations).toEqual([PEER_CONNECTION]);
  });

  // A create the hub refused answers 201 with state refused: that's an error to the caller, never a created task. Red
  // before: it read as success (isError false).
  it("rig_queue_create to an agent on the network that the hub refuses is an error, with the hub's words and a code", async () => {
    const { call } = await connect();
    hubRefusal = new HubError("refused", "Target is outside this connection's scope.", "out_of_scope");
    const refused = await call("rig_queue_create", { qitemId: "qitem-mcp-queue-refused", destination: PEER, body: "Review the release notes" });
    expect(refused.error).toBe(true);
    expect(refused.data.code).toBe("network_request_refused");
    expect(refused.text).toContain("Target is outside this connection's scope.");
    expect(JSON.parse(refused.text)).toMatchObject({ state: "refused", localQitemId: "qitem-mcp-queue-refused",
      followUp: expect.stringContaining("is this machine's own request item, which records the hub's refusal") });
    expect(queue.getById("qitem-mcp-queue-refused")?.state).toBe("failed");
  });

  it("keeps a transport failure uncertain and tells the caller to read and retry the same id", async () => {
    const daemon = new DaemonClient(url);
    vi.spyOn(daemon, "post").mockRejectedValue(new Error("connection lost"));
    const { call } = await connect({}, daemon);
    const result = await call("rig_network_request", request);
    expect(result.error).toBe(true);
    expect(result.data).toMatchObject({ outcome: "unknown", localQitemId: request.requestId });
    expect(result.text).toContain("rig_queue_show"); expect(result.text).toContain("same requestId");
  });

  // A hosted member bound by its roster seat, working only through its own token-file grant (no CLI, no terminal): it asks the
  // requester of network work it holds with requesterOf, through its own binding by default, and can start a request of its
  // own. The work row and its receipt stand where the connector puts them when it imports a hub item.
  describe("a hosted member's own grant", () => {
    const WORK = "qitem-net-member-work";
    let memberBinding: NetworkBinding;
    beforeEach(async () => {
      memberBinding = new NetworkBindingStore(db, home, undefined, undefined, queue).create({ session: MEMBER, hubUrl: "https://hub.example/mcp",
        hubSeat: MEMBER_ADDRESS, token: "fixture-member-token", connection: MEMBER_CONNECTION, network: NETWORK });
      items.set("hub-work", { qitemId: "hub-work", sourceSession: PEER, sourceConnection: PEER_CONNECTION, destinationSession: MEMBER_ADDRESS,
        destinationConnection: MEMBER_CONNECTION, state: "in-progress", body: "Book a hall.", summary: "Book a hall", resolution: null, closureReason: null });
      await queue.create({ qitemId: WORK, sourceSession: "daemon@kernel", destinationSession: MEMBER, body: "Book a hall.",
        tags: [`network-binding:${memberBinding.id}`, "network-hub-item:hub-work"], nudge: false });
      db.prepare("INSERT INTO network_receipts (local_qitem_id, binding_id, hub_qitem_id, created_at) VALUES (?, ?, ?, ?)").run(WORK, memberBinding.id, "hub-work", new Date().toISOString());
      queue.claim({ qitemId: WORK, destinationSession: MEMBER });
    });
    /** The member's MCP connection: a token-file grant for its seat on its rig, with no owner rights. */
    const memberGrant = () => connect({ seat: MEMBER, access: { principal: "planner", owner: false, rigs: ["my-rig"], roots: [], workspace: false } },
      new DaemonClient(url, { sessionName: MEMBER }));

    // A question id shaped like a person's address: its answer releases under another key, so the work isn't returned by it. The
    // follow-up says so, as the daemon's message does, and never promises the return (CodeRabbit I2bUi).
    it("a question id shaped like a person's address: the follow-up doesn't promise the work back", async () => {
      const { call } = await memberGrant();
      const asked = await call("rig_network_request", { requesterOf: WORK, requestId: "lee@external", body: "Which hall do you prefer?" });
      expect(asked.error, asked.text).toBe(false);
      expect(asked.data.workWaiting).toBe(true);
      expect(asked.data.workReturns).toBe(false);
      expect(asked.data.followUp).not.toContain("returns to you pending");
      expect(asked.data.followUp).toContain(`No separate waiting task is recorded: ${WORK} itself waits on this question, but its id has a person's address shape, so its answer won't return ${WORK} to you: once the answer is in, read it with rig_queue_show and qitemId equal to localQitemId, then release ${WORK} by hand, or ask under a plain id. `);
    });

    it("asks the requester of its own network work through its own binding by default, and is told the work itself waits", async () => {
      const { call } = await memberGrant();
      const asked = await call("rig_network_request", { requesterOf: WORK, requestId: "q-hall", body: "Which hall do you prefer?" });
      // Red before: requesterOf wasn't in the tool's schema, and peer was required.
      expect(asked.error, asked.text).toBe(false);
      expect(asked.data).toMatchObject({ localQitemId: "q-hall", state: "sent", sourceSession: MEMBER });
      expect(asked.data.continuationQitemId).toBeUndefined();
      expect(asked.data.followUp).toContain(`No separate waiting task is recorded: ${WORK} itself waits on this question. When the question closes, ${WORK} returns to you pending: claim it again`);
      expect(asked.data.workReturns).toBe(true);
      expect(items.get(asked.data.hubQitemId)).toMatchObject({ requesterOf: "hub-work", destinationSession: PEER });
      expect(creates).toBe(1);
      expect(queue.getById(WORK)).toMatchObject({ state: "blocked", blockedOn: "q-hall" });
      expect(queue.getById("q-hall")).toMatchObject({ sourceSession: MEMBER, destinationSession: "daemon@kernel", state: "blocked" });
      // The requester answers: the question closes with the answer, and the work returns to the member pending.
      Object.assign(items.get(asked.data.hubQitemId)!, { state: "done", closureReason: "no-follow-on", resolution: "The smaller one." });
      await reconcileNetworkRequests({ db, queueRepo: queue, bindings, home }, memberBinding, hub);
      expect(queue.getById(WORK)?.state).toBe("pending");
      const read = await call("rig_queue_show", { qitemId: "q-hall" });
      expect(read.error).toBe(false);
      expect(read.data.item).toMatchObject({ state: "done", resolution: "The smaller one." });
      // The question retried once the work is back with the member: it no longer waits on the question, so nothing is
      // promised back. Red before: the retry said the work returns to the member pending.
      const late = await call("rig_network_request", { requesterOf: WORK, requestId: "q-hall", body: "Which hall do you prefer?" });
      expect(late.error, late.text).toBe(false);
      expect(late.data.state).toBe("sent");
      expect(late.data.followUp).not.toContain("returns to you pending");
      expect(late.data.followUp).toContain(`${WORK} isn't waiting on this question now, so this question won't return it to you.`);
      expect(late.data.workWaiting).toBe(false);
      expect(creates).toBe(1);
    });

    it("a refused question to the requester doesn't promise the work back", async () => {
      const { call } = await memberGrant();
      hubRefusal = new HubError("refused", "This network doesn't take questions to that requester.", "requester_unreachable");
      const refused = await call("rig_network_request", { requesterOf: WORK, requestId: "q-refused", body: "Which hall do you prefer?" });
      expect(refused.error).toBe(true);
      const answer = JSON.parse(refused.text) as { state: string; message: string; followUp: string; workWaiting?: boolean };
      expect(answer.state).toBe("refused");
      // Red before: the daemon's words said the work returns to the member pending, though no answer is coming.
      expect(answer.message).not.toContain("pending, to claim again");
      expect(answer.followUp).not.toContain("returns to you pending");
      expect(answer.followUp).toContain(`${WORK} isn't waiting on this question now, so this question won't return it to you.`);
      expect(answer.workWaiting).toBe(false);
      expect(queue.getById("q-refused")?.state).toBe("failed");
      expect(queue.getById(WORK)?.blockedOn).not.toBe("q-refused");
    });

    it("takes exactly one of peer or requesterOf, and sends nothing otherwise", async () => {
      const { call } = await memberGrant();
      for (const route of [{ peer: PEER, requesterOf: WORK }, {}]) {
        const refused = await call("rig_network_request", { requestId: "q-route", body: "Which hall?", ...route });
        expect(refused.error).toBe(true);
        expect(refused.data).toMatchObject({ code: "invalid_request_route",
          message: "Give exactly one of peer (whom to ask on the network) or requesterOf (the network work whose requester to ask). Nothing was sent." });
      }
      expect(queue.getById("q-route")).toBeNull();
      expect(creates).toBe(0);
    });

    it("a hub that doesn't support asking the requester is refused, and nothing is recorded", async () => {
      requesterQuestions = false;
      const { call } = await memberGrant();
      const refused = await call("rig_network_request", { requesterOf: WORK, requestId: "q-old", body: "Which hall?" });
      expect(refused.error).toBe(true);
      expect(refused.data.code).toBe("requester_question_unsupported");
      expect(queue.getById("q-old")).toBeNull();
      expect(queue.getById(WORK)?.state).toBe("in-progress");
      expect(creates).toBe(0);
    });

    it("another grant can't ask through the member's binding", async () => {
      const outsider = await connect({ seat: "outsider@other", access: { principal: "outsider", owner: false, rigs: ["other"], roots: [], workspace: false } },
        new DaemonClient(url, { sessionName: "outsider@other" }));
      const denied = await outsider.call("rig_network_request", { binding: MEMBER, requesterOf: WORK, requestId: "q-outside", body: "Which hall?" });
      expect(denied.error).toBe(true);
      expect(denied.data.code).toBe("out_of_scope");
      expect(queue.getById("q-outside")).toBeNull();
      expect(creates).toBe(0);
    });

    it("can start a request of its own to a peer, with its own waiting task", async () => {
      const { call } = await memberGrant();
      const sent = await call("rig_network_request", { peer: PEER, requestId: "req-member", body: "Any hall ideas?" });
      expect(sent.error, sent.text).toBe(false);
      expect(sent.data).toMatchObject({ localQitemId: "req-member", state: "sent", sourceSession: MEMBER });
      expect(queue.getById(sent.data.continuationQitemId)).toMatchObject({ destinationSession: MEMBER, state: "blocked", blockedOn: "req-member" });
      expect(destinations).toEqual([PEER_CONNECTION]);
    });
  });
});
