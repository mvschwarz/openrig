// Where the queue's write route sends a destination `x@rig@L` (the CLI sends `x@rig` with L as `hostId` and `hostExplicit: false`,
// and a fourth `@<network>` part as `networkId`), decided in the daemon before anything is written: this machine; a registered host,
// by its known machine id (that entry, even where another entry's alias spells the same word); a host that matches only by its alias, which from a seat on a network is refused when its
// machine is known to be another one, and otherwise delivers and says what it did; or the network, through the sender
// seat's own binding and no other, for a create only. A handoff to the network is refused in words, and nothing is
// created or closed. Today's paths stay as they were for a sender with no binding.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { RigRepository } from "../src/domain/rig-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { NetworkBindingStore } from "../src/domain/network/network-bindings.js";
import { HubError, type HubConnect, type HubItem, type HubSession } from "../src/domain/network/hub-client.js";
import { queueRoutes } from "../src/routes/queue.js";
import { noteHostForward } from "../src/domain/queue-host-forwards.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import type { HostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";
import { OPENRIG_SENDER } from "../src/lib/pane-envelope.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

/** This machine's id, and two seats on it. */
const SELF = "host-0c1d2e3f";
const SENDER = "dev-impl@lab";
const OTHER_SEAT = "dev-review@lab";
/** A location no registry entry here names: another machine on the network, and an agent there. */
const ELSEWHERE = "host-9e8d7c6b";
const PEER = `sam@team@${ELSEWHERE}`;
const PEER_CONNECTION = "con_sam";
const NETWORK = "net7f3a9c";
const OTHER_NETWORK = "net0b1c2d";
/** A registered host known here as `laptop`, which `rig host doctor` learned is the machine `host-1a2b3c4d`, and one known
 *  as `cloud1` whose machine id isn't known yet. */
const LAPTOP_URL = "http://laptop.example:7433";
const CLOUD_URL = "http://cloud1.example:7433";
const LAPTOP_ID = "host-1a2b3c4d";

/** The network's hub as a sender's binding reaches it: its team names the peer with its connection, and a create addressed
 *  to that connection is stored. */
function fakeHub() {
  const items = new Map<string, HubItem>();
  const creates: Array<{ qitemId: string; destination?: string }> = [];
  const connect: HubConnect = async () => ({
    listOwned: async () => [],
    claim: async () => {},
    show: async (id) => {
      const item = items.get(id);
      if (!item) throw new HubError("refused", `qitem ${id} not found`, "qitem_not_found");
      return { ...item };
    },
    note: async () => {},
    release: async () => {},
    close: async () => {},
    block: async () => {},
    team: async () => ({ seats: [{ session: PEER, connection: PEER_CONNECTION }], you: { address: `${SENDER}@${SELF}`, connection: "con_alex", network: NETWORK } }),
    create: async (input) => {
      creates.push({ qitemId: input.qitemId, destination: input.destination });
      if (input.destination !== PEER_CONNECTION) throw new HubError("refused", `No agent holds ${String(input.destination)} on this network, so nothing was written.`, "destination_not_found");
      const item: HubItem = { qitemId: input.qitemId, sourceSession: `${SENDER}@${SELF}`, sourceConnection: "con_alex", destinationSession: PEER,
        destinationConnection: PEER_CONNECTION, claimedByConnection: null, state: "pending", body: input.body, summary: input.summary ?? null,
        resolution: null, closureReason: null };
      items.set(input.qitemId, item);
      return { ...item };
    },
    offers: async () => true,
    end: async () => {},
  });
  return { items, creates, connect };
}

describe("the queue write route and the network address", () => {
  let db: Database.Database;
  let bus: EventBus;
  let repo: QueueRepository;
  let bindings: NetworkBindingStore;
  let home: string;
  let hub: ReturnType<typeof fakeHub>;
  let registry: HostRegistry;
  /** A hosts.yaml that couldn't be loaded, as loadHostRegistry answers it; null: `registry` was read. */
  let registryFailure: { ok: false; error: string; missing?: true } | null;
  let learned: Record<string, { hostId: string; observedUrl?: string; conflict?: { hostId: string } }>;
  let forwarded: string[];
  /** How a registered host's daemon answers a forward, when a test changes it; null: it stores the create and answers with its row. */
  let forwardAnswer: ((url: string, init?: RequestInit) => Promise<Response>) | null;
  /** A hosts.yaml that replaces `registry` once the next read has been answered, as another process rewriting it would. */
  let replacedAfterRead: HostRegistry | null;
  /** The route reads the database too, for the runtime-switch custody check. */
  let routeReadsDb: boolean;

  beforeEach(() => {
    setSelfHostId(SELF);
    db = cloneAllMigrationsTestDb();
    const rigs = new RigRepository(db);
    const rig = rigs.createRig("lab");
    for (const [id, logical, session] of [["s1", "impl", SENDER], ["s2", "review", OTHER_SEAT]] as const) {
      const node = rigs.addNode(rig.id, logical, { runtime: "claude-code" });
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'running')").run(id, node.id, session);
    }
    bus = new EventBus(db);
    repo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    home = mkdtempSync(join(tmpdir(), "openrig-queue-network-row-"));
    bindings = new NetworkBindingStore(db, home);
    hub = fakeHub();
    registry = { hosts: [{ id: "laptop", transport: "http", url: LAPTOP_URL }, { id: "cloud1", transport: "http", url: CLOUD_URL }] };
    learned = { laptop: { hostId: LAPTOP_ID, observedUrl: LAPTOP_URL } };
    registryFailure = null;
    forwarded = [];
    forwardAnswer = null;
    replacedAfterRead = null;
    routeReadsDb = false;
  });
  afterEach(() => {
    setSelfHostId(null);
    db.close();
    rmSync(home, { recursive: true, force: true });
  });

  function app(): Hono {
    const server = new Hono();
    server.use("*", async (c, next) => {
      const set = c.set.bind(c) as (key: string, value: unknown) => void;
      set("queueRepo", repo);
      set("eventBus", bus);
      set("networkHome", home);
      set("networkHubConnect", hub.connect);
      if (routeReadsDb) set("db", db);
      set("hostRegistryLoader", () => {
        const read = registryFailure ?? { ok: true as const, registry };
        if (replacedAfterRead) { registry = replacedAfterRead; replacedAfterRead = null; }
        return read;
      });
      set("hostBindingsLoader", () => ({ version: 1, bindings: learned }));
      // A registered host's daemon: it stores the forwarded create and answers with its row.
      set("remoteFetchImpl", (async (url: string | URL | Request, init?: RequestInit) => {
        forwarded.push(String(url));
        if (forwardAnswer) return forwardAnswer(String(url), init);
        return new Response(JSON.stringify({ qitemId: "qitem-forwarded-1", state: "pending" }), { status: 201, headers: { "Content-Type": "application/json" } });
      }) as unknown as typeof fetch);
      await next();
    });
    server.route("/api/queue", queueRoutes());
    return server;
  }

  /** A seat on a network: its binding with the hub's ids. */
  const connect = (session: string, network = NETWORK, connection = "con_alex") => bindings.create({ session, hubUrl: "https://hub.example/mcp",
    hubSeat: `${session}@${SELF}`, token: "tok-1", connection, network });
  const post = (path: string, body: Record<string, unknown>, sender = SENDER) => app().request(`/api/queue${path}`, { method: "POST",
    headers: { "Content-Type": "application/json", "X-OpenRig-Session": sender }, body: JSON.stringify(body) });
  /** `rig queue create --destination sam@team@<hostId>`, as the CLI sends it: the location, said to be one (hostExplicit false). */
  const create = (fields: Record<string, unknown>, sender = SENDER) =>
    post("/create", { destinationSession: "sam@team", body: "Review the release notes", nudge: false, ...("hostId" in fields ? { hostExplicit: false } : {}), ...fields }, sender);
  const items = () => (db.prepare("SELECT count(*) AS n FROM queue_items").get() as { n: number }).n;
  /** The hub with some of its answers changed for one test; the rest are fakeHub's. */
  const hubAnswers = (change: (session: HubSession) => Partial<HubSession>) => {
    const original = hub.connect;
    hub.connect = async (...args) => { const session = await original(...args); return { ...session, ...change(session) }; };
  };
  /** Work in hand for the sender: in progress, as a handoff would find it. */
  const work = async () => {
    const item = await repo.create({ sourceSession: OTHER_SEAT, destinationSession: SENDER, body: "Work in hand", nudge: false });
    repo.claim({ qitemId: item.qitemId, destinationSession: SENDER });
    return item.qitemId;
  };
  const VERBS = ["handoff", "handoff-and-complete"] as const;

  // A seat its account's network holds (its name breaks the network's rule) doesn't originate work under its old address
  // through the queue either. Red before: the create went to the hub.
  it("a create from a seat its account's network holds is refused in the held words, and nothing is recorded or sent", async () => {
    bindings.create({ session: SENDER, hubUrl: "https://hub.example/mcp", hubSeat: `${SENDER}@${SELF}`, token: "tok-1", connection: "con_alex",
      network: NETWORK, installation: { id: "neti-0123456789abcdef0123", name: SENDER, account: "acct-1" } });
    const before = items();
    const res = await create({ hostId: ELSEWHERE, qitemId: "req-held" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "held", message: expect.stringContaining(`${SENDER} can't join the network: it isn't in a pod`) });
    expect(hub.creates).toEqual([]);
    expect(items()).toBe(before);
  });

  it("a create to an agent at a location no host here has goes to the network through the sender's own binding, as a network request", async () => {
    const own = connect(SENDER);
    const res = await create({ hostId: ELSEWHERE, qitemId: "req-network" });
    expect(res.status).toBe(201);
    const answer = await res.json() as Record<string, unknown>;
    expect(answer).toMatchObject({ localQitemId: "req-network", peer: PEER, state: "sent", network: { bindingId: own.id, networkId: NETWORK, address: PEER } });
    // Pinned to the peer's connection through the team read, and created there.
    expect(hub.creates).toEqual([{ qitemId: answer.hubQitemId, destination: PEER_CONNECTION }]);
    expect(repo.getById("req-network")).toMatchObject({ sourceSession: SENDER, destinationSession: OPENRIG_SENDER, state: "blocked" });
    expect(db.prepare("SELECT binding_id, peer, peer_connection FROM network_requests WHERE local_qitem_id = 'req-network'").get())
      .toEqual({ binding_id: own.id, peer: PEER, peer_connection: PEER_CONNECTION });
    expect(forwarded).toEqual([]);
  });

  it.each(VERBS)("a %s to an agent on the network is refused in words, and nothing is created or closed", async (verb) => {
    connect(SENDER);
    const qitemId = await work();
    const before = items();
    const res = await post(`/${qitemId}/${verb}`, { toSession: "sam@team", hostExplicit: false, hostId: ELSEWHERE, nudge: false });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "network_handoff_unsupported",
      message: `A handoff across the network isn't supported yet. Nothing was created or closed, and this work stays with its current owner. To ask that seat for something, create a request there with rig queue create --destination ${PEER}. That doesn't move this work.` });
    expect(repo.getById(qitemId)).toMatchObject({ state: "in-progress", destinationSession: SENDER });
    expect(items()).toBe(before);
    expect(hub.creates).toEqual([]);
    expect(forwarded).toEqual([]);
  });

  it("from a seat that isn't on a network while another seat here is, the network location is refused: that seat isn't connected", async () => {
    connect(OTHER_SEAT);
    const res = await create({ hostId: ELSEWHERE });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "not_connected",
      message: `${SENDER} isn't connected to a network: rig network connect ${SENDER}. '${ELSEWHERE}' isn't a host this machine knows, so ${PEER} could only be reached through the network.` });
    expect(hub.creates).toEqual([]);
    expect(items()).toBe(0);
  });

  it("with no seat here on a network, an unknown location keeps today's unknown-host refusal", async () => {
    const res = await create({ hostId: ELSEWHERE });
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: "remote_queue_write_failed", hostId: ELSEWHERE, failureClass: "unknown-host" });
    expect(hub.creates).toEqual([]);
    expect(forwarded).toEqual([]);
  });

  it("with no hosts.yaml at all, the machine has no hosts: a location goes to the network as with an empty registry", async () => {
    registryFailure = { ok: false, missing: true, error: "no hosts.yaml at this OpenRig home" };
    const own = connect(SENDER);
    const res = await create({ hostId: ELSEWHERE, qitemId: "req-no-hosts" });
    // Red before: a missing file decided nothing, so the forward refused it (502 remote_queue_write_failed, failureClass registry).
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ localQitemId: "req-no-hosts", state: "sent", network: { bindingId: own.id, address: PEER } });
    expect(hub.creates).toHaveLength(1);
    expect(forwarded).toEqual([]);
  });

  it("a hosts.yaml that can't be read decides nothing: today's path, which says so, and nothing reaches the network", async () => {
    registryFailure = { ok: false, error: "hosts.yaml couldn't be parsed" };
    connect(SENDER);
    const res = await create({ hostId: ELSEWHERE });
    // Control: this passed before the change too.
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: "remote_queue_write_failed", hostId: ELSEWHERE, failureClass: "registry", detail: "hosts.yaml couldn't be parsed" });
    expect(hub.creates).toEqual([]);
    expect(forwarded).toEqual([]);
    expect(items()).toBe(0);
  });

  it("a location that is a registered host's known machine id goes to that host, not the network", async () => {
    connect(SENDER);
    const res = await create({ hostId: LAPTOP_ID });
    expect(res.status).toBe(201);
    expect(await res.json()).not.toHaveProperty("notice");
    expect(forwarded).toEqual([`${LAPTOP_URL}/api/queue/create`]);
    expect(hub.creates).toEqual([]);
  });

  // Entry cloud1, whose machine id isn't known, beside entry c1, which is the machine cloud1: the location cloud1 names c1's
  // machine, and the write goes there, never to the entry whose alias spells the same word. Both are reachable.
  describe("a location that is one entry's machine id and another entry's alias", () => {
    const C1_URL = "http://c1.example:7433";
    beforeEach(() => { registry = { hosts: [...registry.hosts, { id: "c1", transport: "http", url: C1_URL, hostId: "cloud1" }] }; });

    it("a create goes to the entry whose machine it is", async () => {
      connect(SENDER);
      const res = await create({ hostId: "cloud1" });
      // Red before: the check passed on c1's machine id, then the forward resolved 'cloud1' alias-first and wrote to cloud1.example.
      expect(res.status).toBe(201);
      expect(await res.json()).not.toHaveProperty("notice");
      expect(forwarded).toEqual([`${C1_URL}/api/queue/create`]);
      expect(hub.creates).toEqual([]);
    });

    it.each(VERBS)("a %s goes there too, and the work closes toward the successor there", async (verb) => {
      connect(SENDER);
      const qitemId = await work();
      const res = await post(`/${qitemId}/${verb}`, { toSession: "sam@team", hostExplicit: false, hostId: "cloud1", nudge: false });
      // Red before: the successor was created on cloud1.example, and the work closed toward it as 'qitem-forwarded-1@cloud1'.
      expect(res.status).toBe(201);
      expect(forwarded).toEqual([`${C1_URL}/api/queue/create`]);
      expect(repo.getById(qitemId)).toMatchObject({ state: verb === "handoff" ? "handed-off" : "done", closureTarget: "qitem-forwarded-1@c1" });
    });

    // An older CLI's --host cloud1 sends no hostExplicit at all: it's still --host, and reaches the registered host it names,
    // as it did before this version. This version's CLI says which it means: true for --host, false for a location.
    it("an older CLI's --host (no hostExplicit) reaches the host it names; true does too; false is the location", async () => {
      connect(SENDER);
      const older = await post("/create", { destinationSession: "sam@team", hostId: "cloud1", body: "Review the release notes", nudge: false });
      // Red before: read as a location, so the older CLI's --host cloud1 went to c1, a machine the person didn't name.
      expect(older.status).toBe(201);
      expect(await older.json()).not.toHaveProperty("notice");
      await create({ hostId: "cloud1", hostExplicit: true });
      await create({ hostId: "cloud1", hostExplicit: false });
      expect(forwarded).toEqual([`${CLOUD_URL}/api/queue/create`, `${CLOUD_URL}/api/queue/create`, `${C1_URL}/api/queue/create`]);
      expect(hub.creates).toEqual([]);
    });

    it.each(VERBS)("an older CLI's %s --host (no hostExplicit) reaches the host it names, and the work closes toward it there", async (verb) => {
      connect(SENDER);
      const qitemId = await work();
      const res = await post(`/${qitemId}/${verb}`, { toSession: "sam@team", hostId: "cloud1", nudge: false });
      // Red before: read as a location, so the successor was created on c1 and the work closed toward 'qitem-forwarded-1@c1'.
      expect(res.status).toBe(201);
      expect(forwarded).toEqual([`${CLOUD_URL}/api/queue/create`]);
      expect(repo.getById(qitemId)).toMatchObject({ closureTarget: "qitem-forwarded-1@cloud1" });
    });

    // An address given whole (an MCP tool, or any caller that doesn't split it) carries its location in the address, so it's
    // a location whether or not a host comes beside it: never read as an older CLI's --host.
    it("a whole address is a location, with or without its host beside it, for a create and both handoffs", async () => {
      connect(SENDER);
      const whole = await post("/create", { destinationSession: "sam@team@cloud1", body: "Review the release notes", nudge: false });
      // Red before (with only the no-flag rule above): the split left no hostExplicit, which reads as --host cloud1, so all
      // four went to cloud1.example.
      expect(whole.status).toBe(201);
      await post("/create", { destinationSession: "sam@team@cloud1", hostId: "cloud1", body: "Review the release notes", nudge: false });
      for (const verb of VERBS) await post(`/${await work()}/${verb}`, { toSession: "sam@team@cloud1", nudge: false });
      expect(forwarded).toEqual(Array(4).fill(`${C1_URL}/api/queue/create`));
    });
  });

  // One machine listed twice (an ssh and an http entry for it, or a LAN and a VPN address), each declaring its id, beside
  // nothing else: the location m is the entry whose own id is m, the one the person typed, never another of its entries.
  describe("a location that one machine's two entries both name", () => {
    const M_URL = "http://m.example:7433", LAN_URL = "http://192.0.2.10:7433";
    it("with an ssh entry listed first, a create goes over http to the entry m, as before this version", async () => {
      registry = { hosts: [{ id: "m-ssh", transport: "ssh", target: "m.example", hostId: "m" }, { id: "m", transport: "http", url: M_URL, hostId: "m" }] };
      connect(SENDER);
      const res = await create({ hostId: "m" });
      // Red before: the token became 'm-ssh', refused 502 "host 'm-ssh' is SSH-declared", an id the person never typed.
      expect(res.status).toBe(201);
      expect(await res.json()).not.toHaveProperty("notice");
      expect(forwarded).toEqual([`${M_URL}/api/queue/create`]);
    });

    it.each(VERBS)("with an ssh entry listed first, a %s goes over http to the entry m, and the work closes toward it", async (verb) => {
      registry = { hosts: [{ id: "m-ssh", transport: "ssh", target: "m.example", hostId: "m" }, { id: "m", transport: "http", url: M_URL, hostId: "m" }] };
      connect(SENDER);
      const qitemId = await work();
      const res = await post(`/${qitemId}/${verb}`, { toSession: "sam@team", hostExplicit: false, hostId: "m", nudge: false });
      // Red before: refused 502 for 'm-ssh', and the work stayed in progress.
      expect(res.status).toBe(201);
      expect(forwarded).toEqual([`${M_URL}/api/queue/create`]);
      expect(repo.getById(qitemId)).toMatchObject({ closureTarget: "qitem-forwarded-1@m" });
    });

    it("with two http entries, a create goes to the entry m, not the one listed first", async () => {
      registry = { hosts: [{ id: "m-lan", transport: "http", url: LAN_URL, hostId: "m" }, { id: "m", transport: "http", url: M_URL, hostId: "m" }] };
      connect(SENDER);
      await create({ hostId: "m" });
      // Red before: written to the LAN address of m-lan, the first entry in the file.
      expect(forwarded).toEqual([`${M_URL}/api/queue/create`]);
    });

    it("a declared machine id outranks a learned one, as resolveHost orders them, when another entry's alias spells it", async () => {
      // a learned that it's m; b declares it; the entry m is an alias whose machine id isn't known.
      registry = { hosts: [{ id: "a", transport: "http", url: "http://a.example:7433" }, { id: "b", transport: "http", url: "http://b.example:7433", hostId: "m" },
        { id: "m", transport: "http", url: M_URL }] };
      learned = { a: { hostId: "m", observedUrl: "http://a.example:7433" } };
      connect(SENDER);
      await create({ hostId: "m" });
      // Red before: the first entry in the file whose machine id is m took it, the learned one, a.
      expect(forwarded).toEqual(["http://b.example:7433/api/queue/create"]);
    });
  });

  // An older CLI's --host to a name no host here has, from a seat on a network: --host, so today's unknown-host answer, never
  // the network. A host beside a network id comes only from an address, so it's a location with no flag too.
  it("an older CLI's --host to an unknown name never goes to the network; a host beside a network id is a location", async () => {
    const own = connect(SENDER);
    const older = await post("/create", { destinationSession: "sam@team", hostId: ELSEWHERE, body: "Review the release notes", nudge: false });
    // Red before: read as a location, it went to the network as a request to sam@team@host-9e8d7c6b.
    expect(older.status).toBe(502);
    expect(await older.json()).toMatchObject({ error: "remote_queue_write_failed", hostId: ELSEWHERE, failureClass: "unknown-host" });
    expect(hub.creates).toEqual([]);
    const addressed = await post("/create", { destinationSession: "sam@team", hostId: ELSEWHERE, networkId: NETWORK, body: "Review the release notes", nudge: false, qitemId: "req-four-part" });
    // Control: this passed before the change too.
    expect(addressed.status).toBe(201);
    expect(await addressed.json()).toMatchObject({ localQitemId: "req-four-part", network: { bindingId: own.id, address: PEER } });
    expect(hub.creates).toHaveLength(1);
  });

  // The learned machine id the forward itself would route by is the only learned evidence: one with a recorded conflict, or
  // learned at a URL its entry no longer has, makes no location an entry's machine.
  it.each([
    ["has a recorded conflict", { hostId: ELSEWHERE, observedUrl: LAPTOP_URL, conflict: { hostId: "host-0000beef" } }],
    ["was learned at a URL its entry no longer has", { hostId: ELSEWHERE, observedUrl: "http://old-laptop.example:7433" }],
  ])("a learned machine id that %s is no evidence: from a seat on a network, that location goes to the network", async (_case, binding) => {
    learned = { laptop: binding };
    const own = connect(SENDER);
    const res = await create({ hostId: ELSEWHERE, qitemId: "req-stale-learning" });
    // Red before: the location passed as laptop's machine on the unfiltered learning, then the forward couldn't use it (502 unknown-host).
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ localQitemId: "req-stale-learning", state: "sent", network: { bindingId: own.id, address: PEER } });
    expect(hub.creates).toHaveLength(1);
    expect(forwarded).toEqual([]);
  });

  it("a create with a return route still goes to the network, and its answer says the route wasn't carried", async () => {
    const own = connect(SENDER);
    const res = await create({ hostId: ELSEWHERE, qitemId: "req-route", returnRoute: "auto" });
    // Red before: refused 400 network_create_options for returnRoute (which MCP adds on its own), and nothing was sent.
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ localQitemId: "req-route", state: "sent", network: { bindingId: own.id, address: PEER },
      returnRouteNotCarried: "A network request carries no return route; the requester reads its answer on the request item." });
    expect(hub.creates).toHaveLength(1);
    // Not stored on the local item either: the row has no return route at all.
    expect(repo.getById("req-route")?.returnRoute ?? null).toBeNull();
  });

  // A create staged here for a host that receives by pull keeps its id after that host's registration is removed, when the
  // same address goes to the network instead: a retry with the id is never also sent there.
  it("a retry of a create staged for a pull receiver whose registration is gone isn't also sent through the network", async () => {
    connect(SENDER);
    registry = { hosts: [], pullReceivers: [{ id: "box", hostId: ELSEWHERE, queue_delivery: "pull" }] };
    const staged = await create({ hostId: ELSEWHERE, qitemId: "req-staged" });
    expect(staged.status).toBe(202);
    registry = { hosts: [], pullReceivers: [] };
    const retried = await create({ hostId: ELSEWHERE, qitemId: "req-staged" });
    // Red before: 201, a network request under the staged id, so one id had two deliveries waiting.
    expect(retried.status).toBe(409);
    expect(await retried.json()).toMatchObject({ error: "qitem_id_reuse", qitemId: "req-staged" });
    expect(db.prepare("SELECT count(*) AS n FROM network_requests").get()).toEqual({ n: 0 });
    expect(hub.creates).toEqual([]);
  });

  // The same identity the other way round: a create first sent through the network keeps its id once its location becomes
  // a host here. The hub holds the request under an id of its own, so the host's daemon couldn't tell a push from it.
  const BOX_URL = "http://box.example:7433";
  const ID_CASES = [
    ["the same id", "req-net-first", "req-net-first"],
    ["an id with surrounding spaces, sent as given both times", "  req-net-padded  ", "  req-net-padded  "],
  ] as const;

  it.each(ID_CASES)("a retry of a create sent through the network isn't also pushed once its location is a registered host: %s", async (_case, firstId, retryId) => {
    connect(SENDER);
    expect((await create({ hostId: ELSEWHERE, qitemId: firstId })).status).toBe(201);
    registry = { hosts: [...registry.hosts, { id: "box", transport: "http", url: BOX_URL, hostId: ELSEWHERE }] };
    const retried = await create({ hostId: ELSEWHERE, qitemId: retryId });
    // Red before: 201, forwarded to the box's daemon, so the hub and the box each held the work.
    expect(retried.status).toBe(409);
    expect(await retried.json()).toMatchObject({ error: "qitem_id_reuse", qitemId: firstId.trim() });
    expect(forwarded).toEqual([]);
    expect(hub.creates).toHaveLength(1);
  });

  it.each(ID_CASES)("a retry of a create sent through the network isn't also staged once its location receives by pull: %s", async (_case, firstId, retryId) => {
    connect(SENDER);
    expect((await create({ hostId: ELSEWHERE, qitemId: firstId })).status).toBe(201);
    registry = { hosts: [], pullReceivers: [{ id: "box", hostId: ELSEWHERE, queue_delivery: "pull" }] };
    const retried = await create({ hostId: ELSEWHERE, qitemId: retryId });
    // Red before: 202, staged for the box under the id the hub already holds (the padded one under its spaces).
    expect(retried.status).toBe(409);
    expect(await retried.json()).toMatchObject({ error: "qitem_id_reuse", qitemId: firstId.trim() });
    expect(db.prepare("SELECT count(*) AS n FROM queue_pull_staged").get()).toEqual({ n: 0 });
    expect(hub.creates).toHaveLength(1);
  });

  it("a create first pushed to a host keeps that path: nothing is recorded for the network", async () => {
    connect(SENDER);
    registry = { hosts: [...registry.hosts, { id: "box", transport: "http", url: BOX_URL, hostId: ELSEWHERE }] };
    expect((await create({ hostId: ELSEWHERE, qitemId: "req-push-first" })).status).toBe(201);
    expect((await create({ hostId: ELSEWHERE, qitemId: "req-push-first" })).status).toBe(201);
    expect(forwarded).toEqual([`${BOX_URL}/api/queue/create`, `${BOX_URL}/api/queue/create`]);
    expect(db.prepare("SELECT count(*) AS n FROM network_requests").get()).toEqual({ n: 0 });
  });

  // The same identity after a push: the box keeps the row and matches a same-id retry from this sender, but the hub would
  // hold a network request under an id of its own, which the box couldn't match. So a retry of a pushed id that the routing
  // later sends through the network meets the push's note there. A push the box confirmed isn't sent again, and the answer
  // names the row the box returned. A push whose outcome isn't known is sent (uncertainty delivers), and the answer says it
  // may be a second delivery.
  const withBox = (): HostRegistry => ({ hosts: [...registry.hosts, { id: "box", transport: "http", url: BOX_URL, hostId: ELSEWHERE }] });
  const withoutBox = (): HostRegistry => ({ hosts: registry.hosts.filter((host) => host.id !== "box") });
  /** The box answers a push with its row under an id of its own, as a receiver already holding the id for other work does. */
  const boxHolds = (id: string) => async () => new Response(JSON.stringify({ qitemId: id, state: "pending" }), { status: 201, headers: { "Content-Type": "application/json" } });
  /** A network create's possible-duplicate advisory, if it has one. */
  const duplicateAdvisory = (answer: unknown) =>
    (answer as { advisories?: Array<{ code: string; message: string }> }).advisories?.find((advisory) => advisory.code === "possible_duplicate");
  /** A push of `id` the box takes and hasn't answered when the forward's deadline passes: its outcome is unknown. */
  const timedOutPush = async (id: string) => {
    let atBox!: () => void;
    const reached = new Promise<void>((resolve) => { atBox = resolve; });
    forwardAnswer = (_url, init) => {
      atBox();
      return new Promise<Response>((_resolve, reject) => { init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }); });
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let first!: Response;
    try {
      const pending = create({ hostId: ELSEWHERE, qitemId: id });
      await reached;
      await vi.advanceTimersByTimeAsync(10_000);
      first = await pending;
    } finally {
      vi.useRealTimers();
    }
    forwardAnswer = null;
    expect(first.status).toBe(502);
    expect(await first.json()).toMatchObject({ error: "remote_queue_write_failed", failureClass: "unreachable", outcome: "indeterminate" });
  };
  const PUSHED_CASES = [
    ["the same id", "req-pushed", "req-pushed"],
    ["an id pushed with surrounding spaces, retried without them", "  req-pushed-padded  ", "req-pushed-padded"],
  ] as const;

  it.each(PUSHED_CASES)("a retry of a pushed id its host confirmed isn't also sent through the network once that host's entry is removed: %s", async (_case, firstId, retryId) => {
    connect(SENDER);
    registry = withBox();
    forwardAnswer = boxHolds("qitem-box-7");
    expect((await create({ hostId: ELSEWHERE, qitemId: firstId })).status).toBe(201);
    registry = withoutBox();
    const retried = await create({ hostId: ELSEWHERE, qitemId: retryId });
    // Red before: 201, a network request under the pushed id, so the box and the hub each held the work.
    expect(retried.status).toBe(409);
    const answer = await retried.json() as { message: string };
    expect(answer).toMatchObject({ error: "qitem_id_reuse", qitemId: firstId.trim(), hostId: ELSEWHERE, remoteQitemId: "qitem-box-7", forwardOutcome: "delivered" });
    expect(answer.message).toContain(`qitem ${firstId.trim()} was already sent from here to host '${ELSEWHERE}', which answered with its row `
      + "(it holds it as qitem-box-7), so it isn't also sent through the network. Nothing was sent.");
    // The advice reads the row the box returned, not the pushed id, which can name other work there, and says the box isn't
    // registered here any more instead of offering only --host.
    expect(answer.message).toContain(`Host '${ELSEWHERE}' isn't registered here now, so it can't be read from here; `
      + `rig queue show qitem-box-7 --host ${ELSEWHERE} reads it once that host is registered here again.`);
    expect(forwarded).toEqual([`${BOX_URL}/api/queue/create`]);
    expect(db.prepare("SELECT count(*) AS n FROM network_requests").get()).toEqual({ n: 0 });
    expect(items()).toBe(0);
    expect(hub.creates).toEqual([]);
  });

  // Pushed with --host to an entry whose machine id isn't known here, then retried by the address, whose location no entry
  // names, so it's routed to the network. The entry the push went to is still registered: the answer says where to read it.
  it("a retry through the network of a push its host confirmed names the row that host returned, and where to read it", async () => {
    connect(SENDER);
    registry = { hosts: [...registry.hosts, { id: "box", transport: "http", url: BOX_URL }] };
    forwardAnswer = boxHolds("qitem-box-7");
    expect((await create({ hostId: "box", hostExplicit: true, qitemId: "req-explicit" })).status).toBe(201);
    const retried = await create({ hostId: ELSEWHERE, qitemId: "req-explicit" });
    expect(retried.status).toBe(409);
    const answer = await retried.json() as { message: string };
    expect(answer).toMatchObject({ error: "qitem_id_reuse", qitemId: "req-explicit", hostId: "box", remoteQitemId: "qitem-box-7", forwardOutcome: "delivered" });
    // Not req-explicit, which can name other work on the box.
    expect(answer.message).toContain("Read it there with rig queue show qitem-box-7 --host box. For new work, use a new id.");
    expect(forwarded).toEqual([`${BOX_URL}/api/queue/create`]);
    expect(hub.creates).toEqual([]);
  });

  // A push whose answer didn't come in time may still have been made there. Uncertainty delivers: a retry the routing sends
  // through the network goes, and its answer names the host and says this may be a second delivery.
  it("a retry through the network of a push that timed out is delivered, and the answer says it may be a second delivery", async () => {
    connect(SENDER);
    registry = withBox();
    await timedOutPush("req-timed-out");
    registry = withoutBox();
    const throughNetwork = await create({ hostId: ELSEWHERE, qitemId: "req-timed-out" });
    // Red before: 201 with no word of the push, or a refusal (409 qitem_id_reuse), so the only route left delivered nothing.
    expect(throughNetwork.status).toBe(201);
    const answer = await throughNetwork.json();
    expect(answer).toMatchObject({ localQitemId: "req-timed-out", state: "sent" });
    expect(duplicateAdvisory(answer)?.message).toBe(`qitem req-timed-out was pushed from here to host '${ELSEWHERE}' earlier, and whether that push `
      + `arrived there isn't known, so this request may be a second delivery of the same work. Host '${ELSEWHERE}' isn't registered here now.`);
    expect(forwarded).toEqual([`${BOX_URL}/api/queue/create`]);
    expect(hub.creates).toHaveLength(1);
  });

  // The push isn't made unretryable either: the same id goes to that host again, which answers with its row, and the note
  // then says it arrived, with the row's id there.
  it("a push that timed out goes to its host again with the same id; once confirmed, a retry through the network is refused", async () => {
    connect(SENDER);
    registry = withBox();
    await timedOutPush("req-timed-out-again");
    forwardAnswer = boxHolds("qitem-box-9");
    expect((await create({ hostId: ELSEWHERE, qitemId: "req-timed-out-again" })).status).toBe(201);
    expect(forwarded).toEqual([`${BOX_URL}/api/queue/create`, `${BOX_URL}/api/queue/create`]);
    registry = withoutBox();
    const again = await create({ hostId: ELSEWHERE, qitemId: "req-timed-out-again" });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: "qitem_id_reuse", qitemId: "req-timed-out-again", remoteQitemId: "qitem-box-9", forwardOutcome: "delivered" });
    expect(db.prepare("SELECT count(*) AS n FROM network_requests").get()).toEqual({ n: 0 });
    expect(hub.creates).toEqual([]);
  });

  // A crash between the note and the push, or before the push's outcome was kept, leaves the push counted as out: whether
  // it was sent isn't known, so a retry through the network after the restart is delivered with the same advisory.
  it("a push noted and never settled before a restart: a retry through the network is delivered, and says it may be a second delivery", async () => {
    connect(SENDER);
    noteHostForward(db, "req-crashed", ELSEWHERE);
    const throughNetwork = await create({ hostId: ELSEWHERE, qitemId: "req-crashed" });
    // Red before: refused (409 qitem_id_reuse) for a push that may never have left.
    expect(throughNetwork.status).toBe(201);
    expect(duplicateAdvisory(await throughNetwork.json())?.message)
      .toContain(`qitem req-crashed was pushed from here to host '${ELSEWHERE}' earlier, and whether that push arrived there isn't known`);
    expect(forwarded).toEqual([]);
    expect(hub.creates).toHaveLength(1);
  });

  // A connection that was never made sent nothing there, so the push leaves no note, as a push stopped before it left: a
  // retry through the network is the only delivery, and there's nothing to warn about. The push's own answer is unchanged.
  it("a push whose connection was never made leaves its id free to go through the network, with no advisory", async () => {
    connect(SENDER);
    registry = withBox();
    forwardAnswer = async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) }); };
    const first = await create({ hostId: ELSEWHERE, qitemId: "req-never-connected" });
    expect(first.status).toBe(502);
    const pushAnswer = await first.json();
    expect(pushAnswer).toMatchObject({ error: "remote_queue_write_failed", failureClass: "unreachable" });
    expect(pushAnswer).not.toHaveProperty("outcome");
    forwardAnswer = null;
    registry = withoutBox();
    const throughNetwork = await create({ hostId: ELSEWHERE, qitemId: "req-never-connected" });
    // Red before: refused (409 qitem_id_reuse), as if the push might have arrived.
    expect(throughNetwork.status).toBe(201);
    const answer = await throughNetwork.json();
    expect(answer).toMatchObject({ localQitemId: "req-never-connected", state: "sent" });
    expect(answer).not.toHaveProperty("advisories");
    expect(hub.creates).toHaveLength(1);
  });

  // A push the box refused made nothing there, so the note goes with it, and the id can still go through the network.
  it("a push the host refused leaves its id free to go through the network", async () => {
    connect(SENDER);
    registry = withBox();
    forwardAnswer = async () => new Response(JSON.stringify({ error: "unknown_destination_rig", message: "no rig named team here" }),
      { status: 400, headers: { "Content-Type": "application/json" } });
    const first = await create({ hostId: ELSEWHERE, qitemId: "req-refused-push" });
    expect(first.status).toBe(502);
    expect(await first.json()).toMatchObject({ error: "remote_queue_write_failed", failureClass: "remote-error", remoteStatus: 400 });
    forwardAnswer = null;
    registry = withoutBox();
    const retried = await create({ hostId: ELSEWHERE, qitemId: "req-refused-push" });
    // Control: this passed before the change too.
    expect(retried.status).toBe(201);
    const answer = await retried.json();
    expect(answer).toMatchObject({ localQitemId: "req-refused-push", state: "sent" });
    expect(answer).not.toHaveProperty("advisories");
    expect(hub.creates).toHaveLength(1);
  });

  // Two pushes of one id out at once, and the first is refused while the second is still out. The note keeps the second, so
  // a retry through the network in that gap still carries the uncertainty. Once the second is confirmed, a further retry
  // of that network request is answered where it stands (refusing it would prevent nothing) and says the box holds it too.
  it("two pushes of one id, one refused while the other is out: a retry through the network in that gap still says it may be a second delivery", async () => {
    connect(SENDER);
    registry = withBox();
    const answerPush: Array<(res: Response) => void> = [];
    let atBox!: () => void;
    let reached = new Promise<void>((resolve) => { atBox = resolve; });
    forwardAnswer = () => new Promise<Response>((resolve) => { answerPush.push(resolve); atBox(); });
    const pushA = create({ hostId: ELSEWHERE, qitemId: "req-two-pushes" });
    await reached;
    reached = new Promise<void>((resolve) => { atBox = resolve; });
    const pushB = create({ hostId: ELSEWHERE, qitemId: "req-two-pushes" });
    await reached;
    answerPush[0]!(new Response(JSON.stringify({ error: "unknown_destination_rig", message: "no rig named team here" }),
      { status: 400, headers: { "Content-Type": "application/json" } }));
    expect((await pushA).status).toBe(502);

    registry = withoutBox();
    const inGap = await create({ hostId: ELSEWHERE, qitemId: "req-two-pushes" });
    // Red before: push A had made the note, so its refusal removed it while B was out, and this went with no advisory.
    expect(inGap.status).toBe(201);
    expect(duplicateAdvisory(await inGap.json())?.message)
      .toContain(`qitem req-two-pushes was pushed from here to host '${ELSEWHERE}' earlier, and whether that push arrived there isn't known`);

    answerPush[1]!(new Response(JSON.stringify({ qitemId: "qitem-box-11", state: "pending" }), { status: 201, headers: { "Content-Type": "application/json" } }));
    expect((await pushB).status).toBe(201);
    const after = await create({ hostId: ELSEWHERE, qitemId: "req-two-pushes" });
    // Red before: refused (409 qitem_id_reuse) for a request the network already holds.
    expect(after.status).toBe(201);
    const afterAnswer = await after.json() as { message: string };
    expect(afterAnswer.message).toContain(`req-two-pushes was already sent to ${PEER}`);
    expect(duplicateAdvisory(afterAnswer)?.message).toContain(`qitem req-two-pushes was also pushed from here to host '${ELSEWHERE}', `
      + "which answered with its row (it holds it as qitem-box-11), so the same work may be held both there and through the network.");
    expect(forwarded).toEqual([`${BOX_URL}/api/queue/create`, `${BOX_URL}/api/queue/create`]);
    expect(hub.creates).toHaveLength(1);
  });

  // Two pushes of one id to different hosts out at once: the box refuses while the laptop's push is still out. Each host
  // keeps its own note, so a retry through the network names the laptop, which may hold the work, and not the box.
  it("two pushes of one id to different hosts, the first refused while the other is out: the advisory names the host that may hold it", async () => {
    connect(SENDER);
    registry = withBox();
    const answerPush = new Map<string, (res: Response) => void>();
    let atHost!: () => void;
    let reached = new Promise<void>((resolve) => { atHost = resolve; });
    forwardAnswer = (url) => new Promise<Response>((resolve) => { answerPush.set(new URL(url).origin, resolve); atHost(); });
    const pushBox = create({ hostId: ELSEWHERE, qitemId: "req-two-hosts" });
    await reached;
    reached = new Promise<void>((resolve) => { atHost = resolve; });
    const pushLaptop = create({ hostId: "laptop", hostExplicit: true, qitemId: "req-two-hosts" });
    await reached;
    answerPush.get(new URL(BOX_URL).origin)!(new Response(JSON.stringify({ error: "unknown_destination_rig", message: "no rig named team here" }),
      { status: 400, headers: { "Content-Type": "application/json" } }));
    expect((await pushBox).status).toBe(502);

    registry = withoutBox();
    const inGap = await create({ hostId: ELSEWHERE, qitemId: "req-two-hosts" });
    expect(inGap.status).toBe(201);
    // Red before: it named the box, which had refused, said the box isn't registered here now, and left out the laptop.
    expect(duplicateAdvisory(await inGap.json())?.message).toBe("qitem req-two-hosts was pushed from here to host 'laptop' earlier, and whether that "
      + "push arrived there isn't known, so this request may be a second delivery of the same work.");

    answerPush.get(new URL(LAPTOP_URL).origin)!(new Response(JSON.stringify({ qitemId: "qitem-laptop-3", state: "pending" }), { status: 201, headers: { "Content-Type": "application/json" } }));
    expect((await pushLaptop).status).toBe(201);
    expect(forwarded).toEqual([`${BOX_URL}/api/queue/create`, `${LAPTOP_URL}/api/queue/create`]);
    expect(hub.creates).toHaveLength(1);
  });

  // The same push made while a network create waits on the hub's peer lookup: the note is checked again where the request is
  // recorded, so the id keeps the one delivery that was pushed.
  it("a same-id push made while a network create waits on the peer lookup: the push stands, and nothing goes to the network", async () => {
    connect(SENDER);
    let atLookup!: () => void, resume!: () => void;
    const reached = new Promise<void>((resolve) => { atLookup = resolve; });
    const held = new Promise<void>((resolve) => { resume = resolve; });
    hubAnswers((session) => ({ team: async () => { atLookup(); await held; return session.team(); } }));
    const first = create({ hostId: ELSEWHERE, qitemId: "req-overlap-push" });
    await reached;
    registry = withBox();
    expect((await create({ hostId: ELSEWHERE, qitemId: "req-overlap-push" })).status).toBe(201);
    resume();
    const res = await first;
    // Red before: 201, a network request recorded and created on the hub under the id just pushed to the box.
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "qitem_id_reuse", qitemId: "req-overlap-push", hostId: ELSEWHERE, forwardOutcome: "delivered" });
    expect(forwarded).toEqual([`${BOX_URL}/api/queue/create`]);
    expect(db.prepare("SELECT count(*) AS n FROM network_requests").get()).toEqual({ n: 0 });
    expect(items()).toBe(0);
    expect(hub.creates).toEqual([]);
  });

  // A retry of a request already recorded here skips the check where requests are recorded, so the push note is read again
  // just before the answer: a same-id push noted while the hub was asked is named in the advisory, and nothing is refused.
  it("a retry of a recorded request names a same-id push noted while the hub was asked, in the advisory only", async () => {
    connect(SENDER);
    let failCreate = true;
    let onShow: (() => void) | null = null;
    hubAnswers((session) => ({
      create: async (input) => {
        if (failCreate) throw new HubError("unavailable", "The hub couldn't be reached: connection reset");
        return session.create(input);
      },
      show: async (id) => { onShow?.(); return session.show(id); },
    }));
    const first = await create({ hostId: ELSEWHERE, qitemId: "req-resumed-push" });
    expect(first.status).toBe(201);
    expect(await first.json()).toMatchObject({ localQitemId: "req-resumed-push", state: "unknown" });
    failCreate = false;
    onShow = () => { onShow = null; noteHostForward(db, "req-resumed-push", ELSEWHERE); };
    const retried = await create({ hostId: ELSEWHERE, qitemId: "req-resumed-push" });
    // Red before: 201 with no advisory, because the push note was read only before the hub was asked.
    expect(retried.status).toBe(201);
    const answer = await retried.json();
    expect(answer).toMatchObject({ localQitemId: "req-resumed-push", state: "sent" });
    expect(duplicateAdvisory(answer)?.message)
      .toContain(`qitem req-resumed-push was pushed from here to host '${ELSEWHERE}' earlier, and whether that push arrived there isn't known`);
    expect(hub.creates).toHaveLength(1);
    expect(forwarded).toEqual([]);
  });

  it("a network request and its same-id retry are unchanged: one hub item, and the retry says where it stands", async () => {
    connect(SENDER);
    const first = await create({ hostId: ELSEWHERE, qitemId: "req-net-retry" });
    expect(first.status).toBe(201);
    expect(await first.json()).toMatchObject({ localQitemId: "req-net-retry", state: "sent" });
    const retried = await create({ hostId: ELSEWHERE, qitemId: "req-net-retry" });
    // Control: this passed before the change too.
    expect(retried.status).toBe(201);
    expect(await retried.json()).toMatchObject({ localQitemId: "req-net-retry", state: "sent", message: expect.stringContaining(`req-net-retry was already sent to ${PEER}`) });
    expect(hub.creates).toHaveLength(1);
    expect(forwarded).toEqual([]);
  });

  // The host the routing chose is the one written to: hosts.yaml replaced after that read can't move the write.
  it("a create goes to the host the routing chose even if hosts.yaml gains a conflicting entry before the forward", async () => {
    connect(SENDER);
    registry = { hosts: [...registry.hosts, { id: "box", transport: "http", url: BOX_URL, hostId: ELSEWHERE }] };
    replacedAfterRead = { hosts: [...registry.hosts, { id: ELSEWHERE, transport: "http", url: "http://other.example:7433" }] };
    const res = await create({ hostId: ELSEWHERE });
    // Red before: the forward read hosts.yaml again and resolved the location to the new entry, other.example.
    expect(res.status).toBe(201);
    expect(forwarded).toEqual([`${BOX_URL}/api/queue/create`]);
    expect(hub.creates).toEqual([]);
  });

  // A runtime switch that commits while the hub's peer lookup waits holds the network create as it would have at the start:
  // the custody check is made again where the request is recorded, and nothing is recorded or sent.
  it("a seat's runtime switch that commits during the peer lookup holds the network create where it's recorded", async () => {
    connect(SENDER);
    routeReadsDb = true;
    const node = (db.prepare("SELECT node_id FROM sessions WHERE session_name = ?").get(SENDER) as { node_id: string }).node_id;
    hubAnswers((session) => ({ team: async () => {
      db.prepare(`INSERT INTO seat_runtime_switches (id, node_id, canonical_session, staging_session, predecessor_pane, successor_pane,
        predecessor_generation, successor_generation, from_runtime, to_runtime, phase, reason, plan_json, deadline_at, committed_at)
        VALUES ('sw1', ?, ?, 'openrig-switch-sw1', '%0', '%5', 'gen-before', 'gen-after', 'codex', 'claude-code', 'finished', 'limit', '{}',
        '2026-10-24T03:00:00Z', '2026-10-24T02:01:00.000Z')`).run(node, SENDER);
      return session.team();
    } }));
    const res = await app().request("/api/queue/create", { method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": SENDER, "X-OpenRig-Occupant-Generation": "gen-before" },
      body: JSON.stringify({ destinationSession: "sam@team", hostId: ELSEWHERE, hostExplicit: false, qitemId: "req-custody", body: "Review the release notes", nudge: false }) });
    // Red before this change: 201, the request recorded as the retired occupant's and sent.
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "occupant_retired_by_switch" });
    expect(db.prepare("SELECT count(*) AS n FROM network_requests").get()).toEqual({ n: 0 });
    expect(hub.creates).toEqual([]);
  });

  // The same retry staged for a pull receiver while a network create still waits on the hub's peer lookup: the create is
  // checked again where its request is recorded, so the id keeps the one delivery that was staged.
  it("a same-id create staged for a pull receiver while a network create waits on the peer lookup: the stage stays, and nothing goes to the network", async () => {
    connect(SENDER);
    let atLookup!: () => void, resume!: () => void;
    const reached = new Promise<void>((resolve) => { atLookup = resolve; });
    const held = new Promise<void>((resolve) => { resume = resolve; });
    hubAnswers((session) => ({ team: async () => { atLookup(); await held; return session.team(); } }));
    const first = create({ hostId: ELSEWHERE, qitemId: "req-overlap" });
    await reached;
    registry = { hosts: [], pullReceivers: [{ id: "box", hostId: ELSEWHERE, queue_delivery: "pull" }] };
    const staged = await create({ hostId: ELSEWHERE, qitemId: "req-overlap" });
    expect(staged.status).toBe(202);
    resume();
    const res = await first;
    // Red before: 201, a network request recorded and created on the hub under the id just staged for the pull receiver.
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "qitem_id_reuse", qitemId: "req-overlap" });
    expect(db.prepare("SELECT count(*) AS n FROM queue_pull_staged WHERE qitem_id = 'req-overlap'").get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT count(*) AS n FROM network_requests").get()).toEqual({ n: 0 });
    expect(items()).toBe(0);
    expect(hub.creates).toEqual([]);
  });

  // The network request records its id without surrounding spaces, so a retry that adds them is the same id as the stage.
  it.each([
    ["an id with surrounding spaces, staged without them", "req-padded", "  req-padded  "],
    ["the same padded id, staged as given", "  req-padded-as-given  ", "  req-padded-as-given  "],
  ])("a retry of a staged create isn't also sent through the network: %s", async (_case, stagedId, retryId) => {
    connect(SENDER);
    registry = { hosts: [], pullReceivers: [{ id: "box", hostId: ELSEWHERE, queue_delivery: "pull" }] };
    expect((await create({ hostId: ELSEWHERE, qitemId: stagedId })).status).toBe(202);
    registry = { hosts: [], pullReceivers: [] };
    const retried = await create({ hostId: ELSEWHERE, qitemId: retryId });
    // Red before, for the first: 201, a network request recorded as req-padded beside the stage under that id.
    expect(retried.status).toBe(409);
    expect(await retried.json()).toMatchObject({ error: "qitem_id_reuse" });
    expect(db.prepare("SELECT count(*) AS n FROM queue_pull_staged WHERE qitem_id = ?").get(stagedId)).toEqual({ n: 1 });
    expect(db.prepare("SELECT count(*) AS n FROM network_requests").get()).toEqual({ n: 0 });
    expect(items()).toBe(0);
    expect(hub.creates).toEqual([]);
  });

  it("a stage made during the peer lookup holds against a network create whose id has surrounding spaces", async () => {
    connect(SENDER);
    let atLookup!: () => void, resume!: () => void;
    const reached = new Promise<void>((resolve) => { atLookup = resolve; });
    const held = new Promise<void>((resolve) => { resume = resolve; });
    hubAnswers((session) => ({ team: async () => { atLookup(); await held; return session.team(); } }));
    const first = create({ hostId: ELSEWHERE, qitemId: "  req-overlap-padded  " });
    await reached;
    registry = { hosts: [], pullReceivers: [{ id: "box", hostId: ELSEWHERE, queue_delivery: "pull" }] };
    expect((await create({ hostId: ELSEWHERE, qitemId: "req-overlap-padded" })).status).toBe(202);
    resume();
    const res = await first;
    // Red before: 201, a network request recorded and created on the hub as req-overlap-padded, the id just staged.
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "qitem_id_reuse", qitemId: "req-overlap-padded" });
    expect(db.prepare("SELECT count(*) AS n FROM queue_pull_staged WHERE qitem_id = 'req-overlap-padded'").get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT count(*) AS n FROM network_requests").get()).toEqual({ n: 0 });
    expect(items()).toBe(0);
    expect(hub.creates).toEqual([]);
  });

  it("a numeric id on a network create gets the request's own id answer, as before", async () => {
    connect(SENDER);
    const res = await create({ hostId: ELSEWHERE, qitemId: 42 });
    // Red before: the staged check trimmed it and threw, a 500.
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_request_id" });
    expect(db.prepare("SELECT count(*) AS n FROM network_requests").get()).toEqual({ n: 0 });
    expect(hub.creates).toEqual([]);
  });

  it("a new request whose id has surrounding spaces is still sent, recorded under the id without them", async () => {
    const own = connect(SENDER);
    const res = await create({ hostId: ELSEWHERE, qitemId: "  req-new-padded  " });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ localQitemId: "req-new-padded", state: "sent", network: { bindingId: own.id, address: PEER } });
    expect(hub.creates).toHaveLength(1);
  });

  // A priority, tier, tags or lineage given with work for the network aren't sent: a network request carries its body,
  // summary and id. The work is delivered, and the answer names what wasn't carried; nothing is refused for them.
  it("a create with a priority, tier and tags still goes to the network, and its answer names what wasn't carried", async () => {
    connect(SENDER);
    const res = await create({ hostId: ELSEWHERE, qitemId: "req-opts", priority: "critical", tier: "deep", tags: ["mission:m1"] });
    expect(res.status).toBe(201);
    // Red before: no optionsNotCarried; the three were dropped without a word.
    expect(await res.json()).toMatchObject({ localQitemId: "req-opts", state: "sent",
      optionsNotCarried: "Network requests carry only their body, summary and id, so these options aren't carried: priority critical; tier deep; tags mission:m1." });
    expect(hub.creates).toHaveLength(1);
    // The CLI's default priority (routine) is no choice, so nothing is said for it.
    const plain = await create({ hostId: ELSEWHERE, qitemId: "req-default", priority: "routine" });
    expect(plain.status).toBe(201);
    expect(await plain.json()).not.toHaveProperty("optionsNotCarried");
    expect(hub.creates).toHaveLength(2);
  });

  // Those words hold for any result: one the hub refused, or one whose outcome isn't known, isn't said to have gone anywhere.
  it.each([
    ["refused", new HubError("refused", "No agent holds that connection on this network, so nothing was written.", "destination_not_found")],
    ["unknown", new HubError("unavailable", "The hub couldn't be reached: connection reset")],
  ])("a create with a priority whose result is %s: the words about it don't say it went to the network", async (state, failure) => {
    connect(SENDER);
    hubAnswers(() => ({ create: async () => { throw failure; } }));
    const res = await create({ hostId: ELSEWHERE, qitemId: `req-opts-${state}`, priority: "critical" });
    expect(res.status).toBe(201);
    const answer = await res.json() as { state: string; optionsNotCarried?: string };
    expect(answer.state).toBe(state);
    // Red before: "This work went to the network as a request, ...", beside a result that says it was refused or unknown.
    expect(answer.optionsNotCarried).toBe("Network requests carry only their body, summary and id, so these options aren't carried: priority critical.");
    expect(answer.optionsNotCarried).not.toContain("went to the network");
  });

  describe("a location that matches a registered host only by its alias", () => {
    const refusal = `'laptop' is your alias for the machine '${LAPTOP_ID}', not the machine 'laptop'. Send there with --host laptop, or use its address sam@team@${LAPTOP_ID}.`;

    it("whose machine is known to be another is refused as a create's destination from a seat on a network", async () => {
      connect(SENDER);
      const res = await create({ hostId: "laptop" });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "alias_not_a_location", message: refusal });
      expect(forwarded).toEqual([]);
      expect(hub.creates).toEqual([]);
      expect(items()).toBe(0);
    });

    it.each(VERBS)("whose machine is known to be another is refused as a %s's destination from a seat on a network, and nothing moves", async (verb) => {
      connect(SENDER);
      const qitemId = await work();
      const res = await post(`/${qitemId}/${verb}`, { toSession: "sam@team", hostExplicit: false, hostId: "laptop", nudge: false });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "alias_not_a_location", message: refusal });
      expect(repo.getById(qitemId)).toMatchObject({ state: "in-progress", destinationSession: SENDER });
      expect(forwarded).toEqual([]);
    });

    it("whose machine is known to be another takes the alias route from a seat with no binding, and its answer names that machine", async () => {
      connect(OTHER_SEAT); // another seat here is on a network; the sender isn't
      const res = await create({ hostId: "laptop" });
      expect(res.status).toBe(201);
      expect(await res.json()).toMatchObject({ qitemId: "qitem-forwarded-1",
        notice: `Sent through your registered host 'laptop', which is the machine '${LAPTOP_ID}', not a machine named 'laptop'. To reach a different machine, use its address sam@team@<machine id>.` });
      expect(forwarded).toEqual([`${LAPTOP_URL}/api/queue/create`]);
      expect(hub.creates).toEqual([]);
    });

    it("whose machine id isn't known yet delivers through that registered host, from a seat on a network too, and says so", async () => {
      connect(SENDER);
      const res = await create({ hostId: "cloud1" });
      expect(res.status).toBe(201);
      expect(await res.json()).toMatchObject({ qitemId: "qitem-forwarded-1",
        notice: "Sent through your registered host 'cloud1'. Its machine id isn't known yet, so OpenRig can't confirm it's the machine 'cloud1' on your network. To choose it explicitly, use --host cloud1. To learn its id, run rig host doctor cloud1." });
      expect(forwarded).toEqual([`${CLOUD_URL}/api/queue/create`]);
      expect(hub.creates).toEqual([]);
    });

    it("whose machine id isn't known yet delivers with nothing said on a machine with no seat on a network; any seat on one brings the words back", async () => {
      const res = await create({ hostId: "cloud1" });
      // Red before: the words about 'your network' were said with no network here.
      expect(res.status).toBe(201);
      expect(await res.json()).not.toHaveProperty("notice");
      connect(OTHER_SEAT);
      const bound = await create({ hostId: "cloud1" });
      expect(await bound.json()).toMatchObject({ notice: expect.stringContaining("Its machine id isn't known yet, so OpenRig can't confirm it's the machine 'cloud1' on your network.") });
      expect(forwarded).toEqual([`${CLOUD_URL}/api/queue/create`, `${CLOUD_URL}/api/queue/create`]);
    });

    it("named with --host is never refused: it goes to that registered host", async () => {
      connect(SENDER);
      const res = await create({ hostId: "laptop", hostExplicit: true });
      expect(res.status).toBe(201);
      expect(await res.json()).not.toHaveProperty("notice");
      expect(forwarded).toEqual([`${LAPTOP_URL}/api/queue/create`]);
      expect(hub.creates).toEqual([]);
    });
  });

  describe("an address that names its network", () => {
    it("must name the sender binding's own network: another is refused as crossing networks", async () => {
      connect(SENDER);
      const res = await create({ hostId: ELSEWHERE, networkId: OTHER_NETWORK });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "crossing_networks",
        message: `${PEER}@${OTHER_NETWORK} names the network ${OTHER_NETWORK}, but ${SENDER} is on ${NETWORK}: crossing networks isn't supported yet. Nothing was sent.` });
      expect(hub.creates).toEqual([]);
      expect(items()).toBe(0);
    });

    // Red before: the retired @n- form of the sender's own network was refused as another network ("names the network
    // n-net7f3a9c, but … is on net7f3a9c"). Still refused, no alias; the words say it's the old form.
    it("in the retired @n- form is refused as the old form, pointing to @<network id>", async () => {
      connect(SENDER);
      const res = await create({ hostId: ELSEWHERE, networkId: `n-${NETWORK}` });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "crossing_networks",
        message: `'${PEER}@n-${NETWORK}' names its network the old way (@n-…), which OpenRig no longer reads: an address names a network by its id alone, @<network id>. ${SENDER} is on ${NETWORK}: use ${PEER}@${NETWORK}, or ${PEER} alone. Nothing was sent.` });
      expect(hub.creates).toEqual([]);
      expect(items()).toBe(0);
    });

    it("from a seat with no binding is refused: that seat isn't connected", async () => {
      const res = await create({ hostId: ELSEWHERE, networkId: NETWORK });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "not_connected",
        message: `${SENDER} isn't connected to a network, so it can't send to ${PEER}@${NETWORK}: rig network connect ${SENDER}.` });
      expect(hub.creates).toEqual([]);
    });

    it("with two seats here on different networks, goes only through the sender's own binding, never the other seat's", async () => {
      const own = connect(SENDER, NETWORK, "con_alex");
      connect(OTHER_SEAT, OTHER_NETWORK, "con_rev");
      const res = await create({ hostId: ELSEWHERE, networkId: NETWORK, qitemId: "req-own-network" });
      expect(res.status).toBe(201);
      expect(await res.json()).toMatchObject({ localQitemId: "req-own-network", network: { bindingId: own.id, networkId: NETWORK, address: PEER } });
      // The other seat's network, named by this sender, isn't borrowed.
      const crossing = await create({ hostId: ELSEWHERE, networkId: OTHER_NETWORK });
      expect(crossing.status).toBe(409);
      expect((await crossing.json() as { error: string }).error).toBe("crossing_networks");
      expect(hub.creates).toHaveLength(1);
    });

    it.each(VERBS)("in a %s, is checked the same way, and the sender's own network is still refused as a handoff", async (verb) => {
      connect(SENDER, NETWORK, "con_alex");
      connect(OTHER_SEAT, OTHER_NETWORK, "con_rev");
      const qitemId = await work();
      const crossing = await post(`/${qitemId}/${verb}`, { toSession: "sam@team", hostExplicit: false, hostId: ELSEWHERE, networkId: OTHER_NETWORK, nudge: false });
      expect(crossing.status).toBe(409);
      expect((await crossing.json() as { error: string }).error).toBe("crossing_networks");
      const own = await post(`/${qitemId}/${verb}`, { toSession: "sam@team", hostExplicit: false, hostId: ELSEWHERE, networkId: NETWORK, nudge: false });
      expect(own.status).toBe(400);
      expect((await own.json() as { error: string }).error).toBe("network_handoff_unsupported");
      expect(repo.getById(qitemId)).toMatchObject({ state: "in-progress", destinationSession: SENDER });
      expect(hub.creates).toEqual([]);
    });
  });

  // An MCP tool (or any caller that doesn't split it) posts the agent address whole, with no host beside it. The route splits
  // it once, as the CLI does, so the same address means the same thing from every client.
  describe("a destination given whole as an agent address", () => {
    it("x@rig@L with an unknown L from a seat on a network goes to the network, as with the host given beside it", async () => {
      const own = connect(SENDER);
      const res = await post("/create", { destinationSession: PEER, body: "Review the release notes", nudge: false, qitemId: "req-whole" });
      // Red before (08516bc75): the bind above was refused there (a hub seat was member@rig); past it, the whole address was
      // recorded here as a row to the literal 'sam@team@host-9e8d7c6b', which no seat claims, and nothing reached the network.
      expect(res.status).toBe(201);
      expect(await res.json()).toMatchObject({ localQitemId: "req-whole", peer: PEER, state: "sent", network: { bindingId: own.id, networkId: NETWORK, address: PEER } });
      expect(hub.creates).toHaveLength(1);
      expect(db.prepare("SELECT count(*) AS n FROM queue_items WHERE destination_session = ?").get(PEER)).toEqual({ n: 0 });
    });

    it.each(VERBS)("a %s to x@rig@L on the network is refused in the same words, and nothing moves", async (verb) => {
      connect(SENDER);
      const qitemId = await work();
      const before = items();
      const res = await post(`/${qitemId}/${verb}`, { toSession: PEER, nudge: false });
      // Red before (08516bc75): the bind above was refused there (a hub seat was member@rig); past it, the work was handed off
      // here to the literal address, a successor nobody claims.
      expect(res.status).toBe(400);
      expect((await res.json() as { error: string }).error).toBe("network_handoff_unsupported");
      expect(repo.getById(qitemId)).toMatchObject({ state: "in-progress", destinationSession: SENDER });
      expect(items()).toBe(before);
    });

    it("x@rig at this machine's own id is this machine's x@rig", async () => {
      const res = await post("/create", { destinationSession: `sam@team@${SELF}`, body: "Review the release notes", nudge: false, qitemId: "req-here" });
      // Red before: the row was addressed to 'sam@team@host-0c1d2e3f', a name no seat here has.
      expect(res.status).toBe(201);
      expect(repo.getById("req-here")).toMatchObject({ destinationSession: "sam@team" });
      expect(hub.creates).toEqual([]);
      expect(forwarded).toEqual([]);
    });

    it("x@rig@L@<network> names the network: another network is refused, and nothing is written", async () => {
      connect(SENDER);
      const res = await post("/create", { destinationSession: `${PEER}@${OTHER_NETWORK}`, body: "Review the release notes", nudge: false });
      // Red before (08516bc75): the bind above was refused there (a hub seat was member@rig); past it, recorded here as a row
      // to the four-part string.
      expect(res.status).toBe(409);
      expect((await res.json() as { error: string }).error).toBe("crossing_networks");
      expect(items()).toBe(0);
      expect(hub.creates).toEqual([]);
    });

    it("a two-part destination and a destination that came with its host are left as they are", async () => {
      // Controls: nothing to split.
      const local = await post("/create", { destinationSession: "sam@team", body: "Review the release notes", nudge: false, qitemId: "req-local" });
      expect(local.status).toBe(201);
      expect(repo.getById("req-local")).toMatchObject({ destinationSession: "sam@team" });
      const hosted = await post("/create", { destinationSession: "sam@team", hostId: LAPTOP_ID, body: "Review the release notes", nudge: false });
      expect(hosted.status).toBe(201);
      expect(forwarded).toEqual([`${LAPTOP_URL}/api/queue/create`]);
    });

    // The route refuses what the CLI refuses, so an MCP tool's whole address means the same as the CLI's.
    it.each([
      ["five parts", `${PEER}@${NETWORK}@extra`],
      ["an empty location", "sam@team@"],
      ["an empty rig", `sam@@${ELSEWHERE}`],
    ])("a destination of %s isn't an address: refused in words, and nothing is written", async (_case, destination) => {
      const res = await post("/create", { destinationSession: destination, body: "Review the release notes", nudge: false });
      // Red before: left whole, and recorded here as a row to that string.
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_host_qualified_destination",
        message: `destination '${destination}' isn't an agent's address: an address is pod-seat@rig@location, with @<network id> added only to leave a network. Nothing was written.` });
      expect(items()).toBe(0);
      expect(forwarded).toEqual([]);
    });

    it("a host given beside a whole address must be its location: another is refused, and the same one is taken once", async () => {
      const own = connect(SENDER);
      const conflict = await post("/create", { destinationSession: PEER, hostId: LAPTOP_ID, body: "Review the release notes", nudge: false });
      // Red before: with a host beside it the address wasn't split, so the whole address went to laptop as the destination.
      expect(conflict.status).toBe(400);
      expect(await conflict.json()).toEqual({ error: "host_qualifier_conflict",
        message: `host '${LAPTOP_ID}' conflicts with the destination '${PEER}', whose location is '${ELSEWHERE}': name one. Nothing was written.` });
      expect(items()).toBe(0);
      expect(forwarded).toEqual([]);
      const same = await post("/create", { destinationSession: PEER, hostId: ELSEWHERE, body: "Review the release notes", nudge: false, qitemId: "req-same-host" });
      // Red before: refused 400 invalid_destination, the location read twice ('sam@team@host-9e8d7c6b@host-9e8d7c6b').
      expect(same.status).toBe(201);
      expect(await same.json()).toMatchObject({ localQitemId: "req-same-host", state: "sent", network: { bindingId: own.id, address: PEER } });
      expect(hub.creates).toHaveLength(1);
    });

    it.each(VERBS)("a %s is refused the same way, and nothing moves", async (verb) => {
      const qitemId = await work();
      const before = items();
      const broken = await post(`/${qitemId}/${verb}`, { toSession: `${PEER}@${NETWORK}@extra`, nudge: false });
      // Red before: the work was handed off here to the five-part string.
      expect(broken.status).toBe(400);
      expect((await broken.json() as { error: string }).error).toBe("invalid_host_qualified_destination");
      const conflict = await post(`/${qitemId}/${verb}`, { toSession: PEER, hostId: LAPTOP_ID, nudge: false });
      // Red before: handed off to laptop with the whole address as the successor's destination.
      expect(conflict.status).toBe(400);
      expect((await conflict.json() as { error: string }).error).toBe("host_qualifier_conflict");
      expect(repo.getById(qitemId)).toMatchObject({ state: "in-progress", destinationSession: SENDER });
      expect(items()).toBe(before);
      expect(forwarded).toEqual([]);
    });
  });
});
