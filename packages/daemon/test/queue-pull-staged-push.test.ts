// POST /pull/staged/push (rig queue staged --push --for <receiver>): rows a machine staged for a receiver that can't pull it
// (a home the machine dials) go over the http entry that receiver has since pairing, through the create path's own forward,
// each with its own id and sender. Two real queue routers run here, the machine's forward reaching the home's router. Only
// an answer naming the home's row marks the stage accepted; an unknown outcome leaves it staged, and the next push sends the
// same id, which the home resolves to the same row when the row's sender was proven here (each result says whether). A later
// pull of the same item finds the pushed row and makes no second. `for` takes the receiver's registry id or its host id.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { queueRoutes } from "../src/routes/queue.js";
import type { HostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";
import type { LearnedHostBindingsFile } from "../src/domain/hosts/learned-host-bindings.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { listStagedPulls, pullPayloadDigest, getStagedPull } from "../src/domain/queue-pull.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const LOCAL = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
const MACHINE = "host-machine";
const HOME = "host-home";

interface Side { db: Database.Database; repo: QueueRepository; app: Hono; registry: { current: HostRegistry }; bindings: { current: LearnedHostBindingsFile };
  fetchImpl: { current: typeof fetch } }

function makeSide(registry: HostRegistry): Side {
  const db = cloneAllMigrationsTestDb();
  const bus = new EventBus(db);
  const repo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
  const side: Side = { db, repo, app: new Hono(), registry: { current: registry }, bindings: { current: { version: 1, bindings: {} } },
    fetchImpl: { current: (async () => { throw new Error("no forward expected"); }) as unknown as typeof fetch } };
  side.app.use("*", async (c, next) => {
    const set = c.set.bind(c) as (k: string, v: unknown) => void;
    set("eventBus", bus);
    set("queueRepo", repo);
    set("hostRegistryLoader", () => ({ ok: true, registry: side.registry.current }));
    set("hostBindingsLoader", () => side.bindings.current);
    set("remoteFetchImpl", ((url: string, init: RequestInit) => side.fetchImpl.current(url, init)) as typeof fetch);
    await next();
  });
  side.app.route("/api/queue", queueRoutes());
  return side;
}

/** Run as a host: the self id is process-wide, so each side's handling runs under its own and the caller's comes back after. */
async function as<T>(hostId: string, fn: () => T | Promise<T>, restore: string | null = null): Promise<T> {
  setSelfHostId(hostId);
  try { return await fn(); } finally { setSelfHostId(restore); }
}

/** The machine's forward, delivered to the home's own router (the self id switched to the home while it handles it). */
function toHome(home: Side, after?: (res: Response) => Response | Promise<Response>): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    const res = await as(HOME, () => home.app.request(new URL(url).pathname, { method: init.method, headers: init.headers, body: init.body as string }), MACHINE);
    return after ? after(res) : res;
  }) as unknown as typeof fetch;
}

const PULL_HOME: HostRegistry = { hosts: [], pullReceivers: [{ id: "home", hostId: HOME, queue_delivery: "pull" }] };
const PAIRED_HOME: HostRegistry = { hosts: [{ id: "home", transport: "http", url: "http://home:7433", hostId: HOME }], pullReceivers: [] };
// The home's own registry: an ssh entry for the machine that it pulls from, used only for the later-pull check.
const HOME_REGISTRY: HostRegistry = { hosts: [{ id: "office", hostId: MACHINE, transport: "ssh", target: "office.local", queue_pull: true }] };

let machine: Side;
let home: Side;
beforeEach(() => { machine = makeSide(PULL_HOME); home = makeSide(HOME_REGISTRY); });
afterEach(async () => { setSelfHostId(null); await new Promise<void>((r) => setImmediate(r)); machine.db.close(); home.db.close(); });

const homeRows = () => home.db.prepare("SELECT qitem_id, source_session, destination_session, body, summary, priority FROM queue_items ORDER BY ts_created").all() as
  Array<{ qitem_id: string; source_session: string; destination_session: string; body: string; summary: string | null; priority: string }>;
const awaiting = () => listStagedPulls(machine.db, { receiver: "home", state: "awaiting-pull" }).items.map((i) => i.qitemId);

async function stageReply(body: string): Promise<string> {
  const res = await as(MACHINE, () => machine.app.request("/api/queue/create", { method: "POST",
    headers: { "Content-Type": "application/json", "X-OpenRig-Session": "dev-worker@laptop" },
    body: JSON.stringify({ sourceSession: "dev-worker@laptop", destinationSession: "orch@home-rig", hostId: HOME, body, summary: `re: ${body}`, priority: "urgent", nudge: false }) }));
  expect(res.status).toBe(202);
  return ((await res.json()) as { qitemId: string }).qitemId;
}
const push = (env: object | undefined = LOCAL, receiver = "home") => as(MACHINE, () => machine.app.request("/api/queue/pull/staged/push", { method: "POST",
  headers: { "Content-Type": "application/json" }, body: JSON.stringify({ for: receiver }) }, env));
/** Sets the provenance a stage recorded for its row's sender, as a stage from that kind of create would. */
function recordProvenance(qitemId: string, carriedProvenance: string | null) {
  const payload = { ...getStagedPull(machine.db, qitemId)!.payload, carriedProvenance };
  machine.db.prepare("UPDATE queue_pull_staged SET payload = ?, digest = ? WHERE qitem_id = ?").run(JSON.stringify(payload), pullPayloadDigest(payload as never), qitemId);
}

describe("rig queue staged --push: recovering replies staged for a home the machine dials", () => {
  it("sends each waiting row once, with its own id, sender, recipient, body and options, and marks it accepted", async () => {
    const a = await stageReply("first reply");
    const b = await stageReply("second reply");
    expect(homeRows()).toHaveLength(0);
    machine.registry.current = PAIRED_HOME;
    machine.fetchImpl.current = toHome(home);
    const res = await push();
    expect(res.status).toBe(200);
    const out = await res.json() as { results: Array<{ qitemId: string; outcome: string; remoteQitemId: string }> };
    expect(out.results).toEqual([
      { qitemId: a, outcome: "delivered", sameIdReconciles: true, remoteQitemId: a },
      { qitemId: b, outcome: "delivered", sameIdReconciles: true, remoteQitemId: b },
    ]);
    expect(homeRows()).toEqual([
      { qitem_id: a, source_session: `dev-worker@laptop@${MACHINE}`, destination_session: "orch@home-rig", body: "first reply", summary: "re: first reply", priority: "urgent" },
      { qitem_id: b, source_session: `dev-worker@laptop@${MACHINE}`, destination_session: "orch@home-rig", body: "second reply", summary: "re: second reply", priority: "urgent" },
    ]);
    expect(awaiting()).toEqual([]);
    expect(getStagedPull(machine.db, a)).toMatchObject({ state: "accepted", acceptedLocalQitemId: a });
    // Running it again finds nothing waiting and sends nothing.
    machine.fetchImpl.current = (async () => { throw new Error("nothing should be sent again"); }) as unknown as typeof fetch;
    expect(await (await push()).json()).toMatchObject({ results: [] });
    expect(homeRows()).toHaveLength(2);
  });

  it("an answer lost after the home committed is unknown and stays staged; the next push sends the same id and the home keeps one row", async () => {
    const a = await stageReply("the reply");
    machine.registry.current = PAIRED_HOME;
    machine.fetchImpl.current = toHome(home, () => { throw new TypeError("fetch failed: the connection dropped before the answer"); });
    const first = await push();
    expect(first.status).toBe(207);
    expect((await first.json() as { results: Array<{ outcome: string }> }).results).toMatchObject([{ qitemId: a, outcome: "unknown", sameIdReconciles: true }]);
    expect(homeRows()).toHaveLength(1);
    expect(awaiting()).toEqual([a]);
    machine.fetchImpl.current = toHome(home);
    const second = await push();
    expect(second.status).toBe(200);
    expect((await second.json() as { results: unknown[] }).results).toEqual([{ qitemId: a, outcome: "delivered", sameIdReconciles: true, remoteQitemId: a }]);
    expect(homeRows()).toHaveLength(1);
    expect(awaiting()).toEqual([]);
  });

  it("a server error after the home committed is unknown, not refused, and stays staged; the next push keeps one row", async () => {
    const a = await stageReply("the reply");
    machine.registry.current = PAIRED_HOME;
    // The home commits the row, then its handler fails on the way out.
    machine.fetchImpl.current = toHome(home, () => new Response(JSON.stringify({ error: "internal_error", message: "after the write" }),
      { status: 500, headers: { "content-type": "application/json" } }));
    const first = await push();
    expect(first.status).toBe(207);
    expect((await first.json() as { results: unknown[] }).results).toMatchObject([{ qitemId: a, outcome: "unknown", sameIdReconciles: true }]);
    expect(homeRows()).toHaveLength(1);
    expect(awaiting()).toEqual([a]);
    machine.fetchImpl.current = toHome(home);
    const second = await push();
    expect((await second.json() as { results: unknown[] }).results).toEqual([{ qitemId: a, outcome: "delivered", sameIdReconciles: true, remoteQitemId: a }]);
    expect(homeRows()).toHaveLength(1);
  });

  it("a definite refusal from the home (a 4xx, nothing written) is still refused, and the row stays staged", async () => {
    const a = await stageReply("the reply");
    machine.registry.current = PAIRED_HOME;
    machine.fetchImpl.current = (async () => new Response(JSON.stringify({ error: "invalid_state", message: "refused before any write" }),
      { status: 400, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    const res = await push();
    expect((await res.json() as { results: unknown[] }).results).toMatchObject([{ qitemId: a, outcome: "refused" }]);
    expect(homeRows()).toHaveLength(0);
    expect(awaiting()).toEqual([a]);
  });

  it("a later pull of the same item finds the pushed row and makes no second", async () => {
    const a = await stageReply("the reply");
    const payload = getStagedPull(machine.db, a)!.payload;
    machine.registry.current = PAIRED_HOME;
    machine.fetchImpl.current = toHome(home);
    await push();
    const pulled = await as(HOME, () => home.app.request("/api/queue/pull/accept", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entry: "office", senderHostId: MACHINE, item: { qitemId: a, digest: pullPayloadDigest(payload), payload } }) }, LOCAL));
    expect(pulled.status).toBe(200);
    expect(await pulled.json()).toMatchObject({ localQitemId: a });
    expect(homeRows()).toHaveLength(1);
  });

  it("a row a pull already took, whose acknowledgement never came back, is pushed with its id and the home keeps one row", async () => {
    const a = await stageReply("the reply");
    const payload = getStagedPull(machine.db, a)!.payload;
    // The home pulled and accepted it; the acknowledgement to the machine was lost, so the machine still lists it as waiting.
    const pulled = await as(HOME, () => home.app.request("/api/queue/pull/accept", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entry: "office", senderHostId: MACHINE, item: { qitemId: a, digest: pullPayloadDigest(payload), payload } }) }, LOCAL));
    expect(pulled.status).toBe(200);
    const pulledRow = (await pulled.json() as { localQitemId: string }).localQitemId;
    expect(homeRows()).toHaveLength(1);
    expect(awaiting()).toEqual([a]);
    machine.registry.current = PAIRED_HOME;
    machine.fetchImpl.current = toHome(home);
    const res = await push();
    const out = await res.json() as { results: Array<{ qitemId: string; outcome: string; remoteQitemId?: string }> };
    expect(out.results).toEqual([{ qitemId: a, outcome: "delivered", sameIdReconciles: true, remoteQitemId: pulledRow }]);
    expect(homeRows()).toHaveLength(1);
    expect(awaiting()).toEqual([]);
  });

  it.each([
    ["no sender recorded (a create with no seat)", null],
    ["marked origin-unknown", "origin-unknown:v1"],
    ["relayed from another host (claimed)", "claimed:v1"],
  ])("a row whose sender wasn't proven here (%s) is reported as not reconciling: a lost answer's retry makes a second row", async (_case, provenance) => {
    const a = await stageReply("the reply");
    recordProvenance(a, provenance);
    machine.registry.current = PAIRED_HOME;
    machine.fetchImpl.current = toHome(home, () => { throw new TypeError("fetch failed: the connection dropped before the answer"); });
    const first = await push();
    expect((await first.json() as { results: unknown[] }).results).toMatchObject([{ qitemId: a, outcome: "unknown", sameIdReconciles: false }]);
    expect(homeRows()).toHaveLength(1);
    machine.fetchImpl.current = toHome(home);
    const second = await push();
    expect((await second.json() as { results: unknown[] }).results).toMatchObject([{ qitemId: a, outcome: "delivered", sameIdReconciles: false }]);
    // The limit the report and the advice name: the home can't match a repeat from a sender it can't identify.
    expect(homeRows()).toHaveLength(2);
  });

  it.each([
    ["its registry id", PAIRED_HOME, { version: 1, bindings: {} }, "home"],
    ["the host id its entry declares", PAIRED_HOME, { version: 1, bindings: {} }, HOME],
    ["the host id this machine learned for it", { hosts: [{ id: "home", transport: "http", url: "http://home:7433" }], pullReceivers: [] },
      { version: 1, bindings: { home: { hostId: HOME, firstObservedAt: "t", lastObservedAt: "t", observedUrl: "http://home:7433" } } }, HOME],
  ] as const)("--for names the receiver by %s: the rows staged under its registry id are sent", async (_case, registry, bindings, receiver) => {
    const a = await stageReply("the reply");
    machine.registry.current = registry as HostRegistry;
    machine.bindings.current = bindings as LearnedHostBindingsFile;
    machine.fetchImpl.current = toHome(home);
    const res = await push(LOCAL, receiver);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ receiver: "home", results: [{ qitemId: a, outcome: "delivered", sameIdReconciles: true }] });
    expect(awaiting()).toEqual([]);
    expect(homeRows()).toHaveLength(1);
  });

  it("a receiver nothing here reaches is refused before anything is sent, and the rows stay staged", async () => {
    const a = await stageReply("the reply");
    machine.registry.current = PAIRED_HOME;
    const res = await push(LOCAL, "host-nobody");
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: "push_route_unknown" });
    expect(awaiting()).toEqual([a]);
    expect(homeRows()).toHaveLength(0);
  });

  it("a receiver that still receives by pull is refused, and nothing is sent", async () => {
    await stageReply("the reply");
    const res = await push();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "pull_receiver_still_pull" });
    expect(homeRows()).toHaveLength(0);
  });

  it("takes a client on this machine only", async () => {
    await stageReply("the reply");
    machine.registry.current = PAIRED_HOME;
    const res = await push({ incoming: { socket: { remoteAddress: "10.0.0.9" } } });
    expect(res.status).toBe(403);
    expect(homeRows()).toHaveLength(0);
  });
});
