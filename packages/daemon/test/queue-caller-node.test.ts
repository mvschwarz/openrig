import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { z } from "zod";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { EventBus } from "../src/domain/event-bus.js";
import { ClassifierLeaseManager } from "../src/domain/classifier-lease-manager.js";
import type { PersistedEvent } from "../src/domain/types.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { SeatAddressIdentity } from "../src/domain/seat-address-identity.js";
import { senderAtEffect } from "../src/routes/require-sender-identity.js";
import { queueRoutes } from "../src/routes/queue.js";
import type { HostRegistryLoadResult } from "../src/domain/hosts/hosts-registry-reader.js";

const OLD = "dev-maker@demo", NEW = "build-maker@demo";
const MODES = ["rename", "reuse", "gone", "legacy"] as const;
const rowSchema = z.object({ qitemId: z.string(), sourceSession: z.string(), returnRoute: z.string().nullable() });

describe("a queue caller keeps its node across an awaited effect", () => {
  let db: ReturnType<typeof cloneAllMigrationsTestDb>;
  let queue: QueueRepository;
  let bus: EventBus;
  let leases: ClassifierLeaseManager;
  let rigs: RigRepository;
  let sessions: SessionRegistry;
  let identity: SeatAddressIdentity;
  let nodeId: string;
  let app: Hono;
  let duringRead: () => void;

  function seat(logical: string, address: string) {
    const rig = rigs.findRigsByName("demo")[0] ?? rigs.createRig("demo");
    const node = rigs.addNode(rig.id, logical, { runtime: "codex" });
    sessions.updateStatus(sessions.registerSession(node.id, address).id, "running");
    sessions.updateBinding(node.id, { tmuxSession: address, tmuxPane: "%1" });
    return node.id;
  }
  function change(mode: typeof MODES[number]) {
    if (mode === "gone") { rigs.deleteNode(nodeId); return; }
    if (mode === "legacy") return;
    identity.carry(identity.preview(nodeId), NEW, "rename-during-call", () => {
      db.prepare("UPDATE nodes SET logical_id='build.maker' WHERE id=?").run(nodeId);
      db.prepare("UPDATE sessions SET session_name=? WHERE node_id=?").run(NEW, nodeId);
      sessions.updateBinding(nodeId, { tmuxSession: NEW });
    });
    if (mode === "reuse") seat("dev.maker", OLD);
  }
  const expected = (mode: typeof MODES[number]) => mode === "rename" || mode === "reuse" ? NEW : OLD;
  const headers = (mode: typeof MODES[number]) => ({ "content-type": "application/json", "x-openrig-session": OLD,
    ...(mode === "legacy" ? {} : { "x-openrig-caller-node": nodeId }) });
  const create = (destination = OLD) => queue.create({ sourceSession: "lead@demo", destinationSession: destination, body: "work", nudge: false });

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    rigs = new RigRepository(db); sessions = new SessionRegistry(db);
    nodeId = seat("dev.maker", OLD);
    bus = new EventBus(db);
    leases = new ClassifierLeaseManager(db, bus);
    queue = new QueueRepository(db, bus, { validateRig: () => true, resolveSessionAddresses: s => sessions.sessionAddresses(s) });
    identity = new SeatAddressIdentity(db, queue, new WatchdogJobsRepository(db));
    duringRead = () => {};
    const registry = (): HostRegistryLoadResult => ({ ok: true, registry: { hosts: [{ id: "far", transport: "http", url: "http://far.test" }] } });
    const fetchImpl: typeof fetch = async () => {
      duringRead();
      return new Response(JSON.stringify({ qitemId: "qitem-blocker", state: "in-progress", destinationSession: "peer@far" }), { headers: { "content-type": "application/json" } });
    };
    type Env = { Variables: { db: typeof db; queueRepo: QueueRepository; eventBus: EventBus;
      hostRegistryLoader: typeof registry; remoteFetchImpl: typeof fetch; classifierLeaseManager: ClassifierLeaseManager } };
    const hono = new Hono<Env>();
    hono.use("*", async (c, next) => {
      c.set("db", db); c.set("queueRepo", queue); c.set("eventBus", bus);
      c.set("classifierLeaseManager", leases);
      c.set("hostRegistryLoader", registry); c.set("remoteFetchImpl", fetchImpl);
      await next();
    });
    app = hono.route("/api/queue", queueRoutes());
  });
  afterEach(() => db.close());

  it.each(MODES)("create: %s during the blocker read", async mode => {
    duringRead = () => change(mode);
    const res = await app.request("/api/queue/create", { method: "POST", headers: headers(mode), body: JSON.stringify({
      destinationSession: "review@demo", body: "work", nudge: false, returnRoute: "self", blockedOn: "host:far/qitem-blocker",
    }) });
    expect(res.status).toBe(201);
    expect(rowSchema.parse(await res.json())).toMatchObject({ sourceSession: expected(mode), returnRoute: expected(mode) });
  });

  it.each(["rename", "reuse"] as const)("same-ID retry returns the original row after %s during its blocker read", async mode => {
    const events: PersistedEvent[] = [];
    bus.subscribe(event => events.push(event));
    const body = JSON.stringify({ qitemId: "qitem-node-retry", destinationSession: "review@demo", body: "work", nudge: false,
      returnRoute: "lead@demo", blockedOn: "host:far/qitem-blocker" });
    const request = () => app.request("/api/queue/create", { method: "POST", headers: headers("rename"), body });
    const first = await request();
    expect(first.status).toBe(201);
    expect(rowSchema.parse(await first.json())).toMatchObject({ qitemId: "qitem-node-retry", sourceSession: OLD });
    const stored = db.prepare("SELECT * FROM queue_items WHERE qitem_id=?").get("qitem-node-retry");
    duringRead = () => change(mode);
    const retry = await request();
    expect(retry.status).toBe(201);
    expect(retry.headers.get("x-openrig-queue-created")).toBe("0");
    expect(rowSchema.parse(await retry.json())).toMatchObject({ qitemId: "qitem-node-retry", sourceSession: OLD });
    expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id=?").get("qitem-node-retry")).toEqual(stored);
    expect(events.filter(event => event.type === "queue.created")).toHaveLength(1);
  });

  it("same-ID answer-conversation retry uses the same caller decision after rename", async () => {
    const body = { qitemId: "qitem-conversation-retry", destinationSession: "review@demo", body: "Question", nudge: false,
      returnRoute: "lead@demo", blockedOn: "host:far/qitem-blocker", answerConversation: { id: "same-request", position: 0 } };
    const principal = { source: "fixture", id: "reader" };
    const request = (changes: Partial<typeof body> = {}) => app.request("/api/queue/create", { method: "POST",
      headers: { ...headers("rename"), "x-openrig-principal": JSON.stringify(principal) }, body: JSON.stringify({ ...body, ...changes }) }, { incoming: { socket: { remoteAddress: "127.0.0.1" } } });
    const first = await request();
    expect(first.status, await first.clone().text()).toBe(201);
    const stored = db.prepare("SELECT * FROM queue_items WHERE qitem_id=?").get(body.qitemId);
    const membership = db.prepare("SELECT * FROM queue_answer_questions WHERE question_id=?").get(body.qitemId);
    duringRead = () => change("reuse");
    const retry = await request();
    expect(retry.status, await retry.clone().text()).toBe(201);
    expect(retry.headers.get("x-openrig-queue-created")).toBe("0");
    expect(await retry.json()).toMatchObject({ qitemId: body.qitemId, sourceSession: OLD, answerConversation: body.answerConversation });
    expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id=?").get(body.qitemId)).toEqual(stored);
    expect(db.prepare("SELECT * FROM queue_answer_questions WHERE question_id=?").get(body.qitemId)).toEqual(membership);
    duringRead = () => {};
    for (const answerConversation of [{ id: "different", position: 0 }, { id: "same-request", position: 1 }]) {
      const refused = await request({ answerConversation });
      expect(await refused.json()).toMatchObject({ error: "answer_conversation_refused" });
    }
  });

  it("create refusal records the refreshed caller in the event log", async () => {
    const events: PersistedEvent[] = [];
    bus.subscribe(event => events.push(event));
    duringRead = () => change("reuse");
    const res = await app.request("/api/queue/create", { method: "POST", headers: headers("rename"), body: JSON.stringify({
      destinationSession: "review@demo", body: "work", nudge: false, blockedOn: "host:far/qitem-blocker", classificationBinding: {},
    }) });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_classification_binding" });
    expect(res.headers.get("x-openrig-caller-session")).toBe(NEW);
    expect(events.filter(event => event.type === "queue.create_refused")).toEqual([
      expect.objectContaining({ sourceSession: NEW, reason: "invalid_classification_binding", status: 400 }),
    ]);
  });

  it.each(["before", "during"] as const)("update classification uses the current caller when renamed %s the blocker read", async timing => {
    const row = await create();
    const generation = sessions.currentOccupantTenure(nodeId)?.generationUuid;
    expect(generation).toBeDefined();
    const lease = leases.acquire(NEW);
    if (timing === "before") change("reuse");
    else duringRead = () => change("reuse");
    const res = await app.request(`/api/queue/${row.qitemId}/update`, { method: "POST", headers: headers("rename"), body: JSON.stringify({
      state: "blocked", blockedOn: "host:far/qitem-blocker", classificationBinding: { leaseId: lease.leaseId, expectedOccupant: generation },
    }) });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-openrig-caller-session")).toBe(NEW);
    expect(queue.listTransitions(row.qitemId).at(-1)?.actorSession).toBe(NEW);
  });

  it.each(MODES)("update: %s during the blocker read", async mode => {
    const row = await create();
    duringRead = () => change(mode);
    const res = await app.request(`/api/queue/${row.qitemId}/update`, { method: "POST", headers: headers(mode), body: JSON.stringify({
      state: "blocked", blockedOn: "host:far/qitem-blocker", transitionNote: "await remote work",
    }) });
    expect(res.status).toBe(200);
    expect(queue.listTransitions(row.qitemId).at(-1)?.actorSession).toBe(expected(mode));
  });

  it("records the renamed node at wait start, never its old name's new holder, even if aborted", async () => {
    change("reuse");
    const controller = new AbortController();
    app.onError((_error, c) => c.json({ cancelled: true }, 499));
    const pending = app.request(`/api/queue/wait?seat=${encodeURIComponent(OLD)}&waitSeconds=30`, {
      headers: headers("rename"), signal: controller.signal,
    });
    try {
      await expect.poll(() => bus.subscriberCount).toBe(1);
      expect(queue.lastInboxCheckIn(OLD).state).not.toBe("seen");
      expect(queue.lastInboxCheckIn(NEW).state).toBe("seen");
    } finally {
      controller.abort(new Error("fixture cancels before a final check-in"));
      await pending;
    }
    expect(queue.lastInboxCheckIn(OLD).state).not.toBe("seen");
    expect(queue.lastInboxCheckIn(NEW).state).toBe("seen");
  });

  it("retains the name-only fallback when the local origin is unknown", async () => {
    change("reuse");
    const probe = new Hono();
    probe.get("/", c => c.json({ session: senderAtEffect(c, db, OLD)() }));
    const res = await probe.request("/", { headers: { ...headers("rename"), "x-openrig-origin-unknown": "true" } });
    expect(await res.json()).toEqual({ session: OLD });
    expect(res.headers.get("x-openrig-caller-session")).toBeNull();
  });

  it("a node removed after an intermediate rename keeps the legacy fallback address in body and header", async () => {
    const subscribe = bus.subscribe.bind(bus);
    bus.subscribe = handler => {
      const unsubscribe = subscribe(handler);
      queueMicrotask(async () => {
        change("rename");
        await create("other@demo"); // Re-read the renamed node without ending its wait.
        rigs.deleteNode(nodeId);
        await create(OLD);
      });
      return unsubscribe;
    };
    const res = await app.request(`/api/queue/wait?seat=${encodeURIComponent(OLD)}&waitSeconds=1`, { headers: headers("gone") });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-openrig-caller-session")).toBe(OLD);
    expect(await res.json()).toMatchObject({ seat: OLD, outcome: "work", items: [{ destinationSession: OLD }] });
  });

  it.each(MODES)("inbox wait: %s while waiting; read and returned address stay together", async mode => {
    // The first read is synchronous in waitForInboxWork. This seam interleaves exactly after the waiter subscribes.
    const original = bus.subscribe.bind(bus);
    bus.subscribe = handler => {
      const unsubscribe = original(handler);
      queueMicrotask(() => {
        change(mode);
        void create(expected(mode));
      });
      return unsubscribe;
    };
    const res = await app.request(`/api/queue/wait?seat=${encodeURIComponent(OLD)}&waitSeconds=1`, { headers: headers(mode) });
    expect(res.status).toBe(200);
    const answer = z.object({ seat: z.string(), outcome: z.string(), items: z.array(z.object({ destinationSession: z.string() })) }).parse(await res.json());
    expect(answer).toMatchObject({ seat: expected(mode), outcome: "work", items: [{ destinationSession: expected(mode) }] });
    expect(queue.lastInboxCheckIn(expected(mode)).state).toBe("seen");
  });
});
