// OPR.0.4.6.MH3 C1 — cross-host queue CREATE (forward-then-strip) + origin-side
// PK identity handling. The load-bearing pins:
//   - no-host / "local" create = today's local path byte-identical (FR-6);
//   - a registered http host FORWARDS the whole body (minted id + provenance +
//     nudge, hostId stripped) to /api/queue/create; park responses are checked
//     before they leave the forwarder; NO local row ever written (FR-2);
//   - unknown / ssh / unreachable host = structured host-named failure, nothing
//     written (FR-2 honest-failure taxonomy);
//   - origin-side: a re-forwarded create with the SAME id absorbs on the PK when
//     identity matches (FR-5/Q-a), and a same-id/different-identity create is a
//     structured qitem_id_reuse conflict, never a silent overwrite.

import { afterAll, beforeAll, describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { queueTargetRepoSchema } from "../src/db/migrations/039_queue_target_repo.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository, QueueRepositoryError, isQitemPrimaryKeyConflict } from "../src/domain/queue-repository.js";
import { queueRoutes, crossHostProvenanceTags, CROSS_HOST_TAG } from "../src/routes/queue.js";
import type { HostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const REGISTRY: HostRegistry = {
  hosts: [
    { id: "vps-b", transport: "http", url: "http://vps-b:7433", bearer_env: "MH3B" },
    { id: "anon-b", transport: "http", url: "http://anon-b:7433" },
    { id: "ssh-1", transport: "ssh", target: "x.local" },
  ],
};
beforeAll(() => { vi.stubEnv("MH3B", "remote-token"); });
afterAll(() => { vi.unstubAllEnvs(); });

function jsonResponse(payload: unknown, status = 201): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function forwardedRequest(init?: RequestInit): Record<string, unknown> {
  return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

function remoteParkPayload(request: Record<string, unknown>, changes: Record<string, unknown> = {}): Record<string, unknown> {
  const blockedOn = typeof request.blockedOn === "string" ? request.blockedOn : null;
  return {
    ...request,
    state: "blocked",
    blockedOn,
    parkWarning: null,
    ...changes,
  };
}

function makeApp(opts: {
  db: Database.Database;
  bus: EventBus;
  fetchImpl?: typeof fetch;
  registry?: HostRegistry;
  repo?: QueueRepository;
}): Hono {
  const queueRepo = opts.repo ?? new QueueRepository(opts.db, opts.bus, { validateRig: () => true });
  const app = new Hono();
  app.use("*", async (c, next) => {
    const set = c.set.bind(c) as (k: string, v: unknown) => void;
    set("eventBus", opts.bus);
    set("queueRepo", queueRepo);
    set("hostRegistryLoader", () => ({ ok: true, registry: opts.registry ?? REGISTRY }));
    if (opts.fetchImpl) set("remoteFetchImpl", opts.fetchImpl);
    await next();
  });
  app.route("/api/queue", queueRoutes());
  return app;
}

function post(app: Hono, body: Record<string, unknown>) {
  // P21 I3: create derives the sender from the transport header; header==body claim ⇒ tolerated
  // (bodies untouched, incl. the already-triple sourceSession the forward-restamp tests assert).
  const sender = body["sourceSession"] ?? body["fromSession"] ?? body["actorSession"];
  return app.request("/api/queue/create", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(sender ? { "X-OpenRig-Session": String(sender) } : {}),
    },
    body: JSON.stringify(body),
  });
}

function rowCount(db: Database.Database): number {
  return (db.prepare("SELECT COUNT(*) c FROM queue_items").get() as { c: number }).c;
}

const BASE = { sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "do the thing" };

describe("MH-3 C1 — cross-host queue create (route)", () => {
  let db: Database.Database;
  let bus: EventBus;

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, queueTargetRepoSchema]);
    bus = new EventBus(db);
  });
  afterEach(() => db.close());

  it("no-host create: the local path runs and writes ONE local row (FR-6 zero-regression)", async () => {
    const app = makeApp({ db, bus });
    const res = await post(app, BASE);
    expect(res.status).toBe(201);
    expect(rowCount(db)).toBe(1);
    const item = (await res.json()) as { destinationSession: string; hostId?: unknown };
    expect(item.destinationSession).toBe("dev@rig-b");
    expect("hostId" in item).toBe(false);
  });

  it('hostId "local": same local path, one local row, no forward', async () => {
    let forwarded = false;
    const app = makeApp({ db, bus, fetchImpl: (async () => { forwarded = true; return jsonResponse({}); }) as unknown as typeof fetch });
    const res = await post(app, { ...BASE, hostId: "local" });
    expect(res.status).toBe(201);
    expect(rowCount(db)).toBe(1);
    expect(forwarded).toBe(false);
  });

  it("cross-host create: forwards the whole body with hostId stripped and keeps the origin record without a local write", async () => {
    const capture: { url?: string; body?: Record<string, unknown> } = {};
    const app = makeApp({
      db,
      bus,
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        capture.url = String(url);
        capture.body = JSON.parse(String(init?.body));
        return jsonResponse({ qitemId: "qitem-origin-1", destinationSession: "dev@rig-b", state: "pending" }, 201);
      }) as unknown as typeof fetch,
    });
    const res = await post(app, { ...BASE, hostId: "vps-b", nudge: true, tags: ["existing"] });
    expect(res.status).toBe(201);
    // Origin response verbatim.
    expect((await res.json()) as { qitemId: string }).toMatchObject({ qitemId: "qitem-origin-1" });
    // Forwarded to the origin's create route.
    expect(capture.url).toContain("/api/queue/create");
    // Minted id present (Q-a — not caller-dependent).
    expect(String(capture.body?.["qitemId"])).toMatch(/^qitem-/);
    // hostId stripped at the edge (BR-1 — never in-band).
    expect("hostId" in (capture.body ?? {})).toBe(false);
    // Whole body incl. nudge forwarded (FR-3).
    expect(capture.body?.["nudge"]).toBe(true);
    expect(capture.body).not.toHaveProperty("wakeAfterSeconds");
    // Provenance appended, existing tag preserved (D-4).
    expect(capture.body?.["tags"]).toContain(CROSS_HOST_TAG);
    expect(capture.body?.["tags"]).toContain("existing");
    // NO local row (origin-owns-the-record).
    expect(rowCount(db)).toBe(0);
  });

  it.each([
    ["zero", 0],
    ["negative", -1],
    ["fractional", 1.5],
    ["string", "90"],
    ["boolean", true],
  ])("refuses a %s wakeAfterSeconds before cross-host forwarding", async (_label, wakeAfterSeconds) => {
    let forwarded = false;
    const app = makeApp({
      db,
      bus,
      fetchImpl: (async () => {
        forwarded = true;
        return jsonResponse({ qitemId: "qitem-invalid-wake" }, 201);
      }) as unknown as typeof fetch,
    });

    const res = await post(app, {
      ...BASE,
      hostId: "vps-b",
      blockedOn: "external:condition",
      wakeAfterSeconds,
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: "wake_after_invalid",
      message: expect.stringContaining("wakeAfterSeconds must be a positive integer"),
    });
    expect(forwarded).toBe(false);
    expect(rowCount(db)).toBe(0);
  });

  it.each([
    ["omitted", undefined],
    ["null", null],
  ])("preserves a %s wakeAfterSeconds value when forwarding", async (_label, wakeAfterSeconds) => {
    let forwardedBody: Record<string, unknown> | undefined;
    const app = makeApp({
      db,
      bus,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        forwardedBody = forwardedRequest(init);
        return jsonResponse({ qitemId: "qitem-null-wake", destinationSession: "dev@rig-b", state: "pending" }, 201);
      }) as unknown as typeof fetch,
    });
    const request = {
      ...BASE,
      hostId: "vps-b",
      ...(wakeAfterSeconds === undefined ? {} : { wakeAfterSeconds }),
    };

    const res = await post(app, request);

    expect(res.status).toBe(201);
    expect(forwardedBody).toBeDefined();
    if (wakeAfterSeconds === undefined) expect(forwardedBody).not.toHaveProperty("wakeAfterSeconds");
    else expect(forwardedBody).toHaveProperty("wakeAfterSeconds", null);
    expect(rowCount(db)).toBe(0);
  });

  it("a saved pending row on an older receiver gets no nudge and carries an early-start warning", async () => {
    const receiverDb = createAllMigrationsTestDb();
    const receiverBus = new EventBus(receiverDb);
    const receiverRepo = new QueueRepository(receiverDb, receiverBus, { validateRig: () => true });
    receiverRepo.attachOutbox(new OutboxHandler(receiverDb));
    const capture: { body?: Record<string, unknown> } = {};
    try {
      const app = makeApp({
        db,
        bus,
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          capture.body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          // Model an older fixed-field receiver. It saves an ordinary pending row.
          const oldFieldsOnly = capture.body;
          const saved = await receiverRepo.create({
            qitemId: String(oldFieldsOnly.qitemId),
            sourceSession: String(oldFieldsOnly.sourceSession),
            destinationSession: String(oldFieldsOnly.destinationSession),
            body: String(oldFieldsOnly.body),
            nudge: oldFieldsOnly.nudge === true,
          });
          return jsonResponse(saved, 201);
        }) as unknown as typeof fetch,
      });
      const res = await post(app, { ...BASE, hostId: "vps-b", blockedOn: "external:condition", wakeAfterSeconds: 90, nudge: true });
      expect(res.status).toBe(201);
      expect(capture.body).toMatchObject({ blockedOn: "external:condition", wakeAfterSeconds: 90, nudge: false });
      const returned = await res.json() as Record<string, any>;
      expect(returned).toMatchObject({
        state: "pending",
        parkWarning: { code: "qitem_park_not_confirmed" },
      });
      expect(returned).not.toHaveProperty("parkReceipt");
      expect(returned.parkWarning.message).toMatch(/older receiving daemon.*start work early/i);
      expect(receiverRepo.getById(String(returned.qitemId))).toMatchObject({ state: "pending", blockedOn: null });
      expect(receiverDb.prepare("SELECT COUNT(*) AS count FROM outbox_entries").get()).toMatchObject({ count: 0 });
      expect(rowCount(db)).toBe(0);
    } finally {
      receiverDb.close();
    }
  });

  it("accepts a matching blocker-only row from an older receiver", async () => {
    const app = makeApp({
      db,
      bus,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        const response = remoteParkPayload(forwardedRequest(init));
        delete response.parkWarning;
        return jsonResponse(response, 201);
      }) as unknown as typeof fetch,
    });
    const res = await post(app, { ...BASE, hostId: "vps-b", blockedOn: "external:condition", nudge: true });

    expect(res.status).toBe(201);
    const returned = await res.json() as Record<string, any>;
    expect(returned).toMatchObject({
      state: "blocked",
      blockedOn: "external:condition",
      parkWarning: null,
    });
    expect(returned).not.toHaveProperty("parkReceipt");
    expect(returned.qitemId).toMatch(/^qitem-/);
    expect(rowCount(db)).toBe(0);
  });

  it("preserves a prior forwarder's warning and the full pending row", async () => {
    const priorWarning = "The receiving daemon did not confirm the requested park options.";
    const forwarded: { body?: Record<string, unknown> } = {};
    const app = makeApp({
      db,
      bus,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        forwarded.body = forwardedRequest(init);
        return jsonResponse({
          ...forwarded.body,
          state: "pending",
          blockedOn: null,
          parkWarning: { code: "qitem_park_not_confirmed", message: priorWarning },
          privateExtension: "kept-with-the-row",
        }, 201);
      }) as unknown as typeof fetch,
    });
    const res = await post(app, { ...BASE, hostId: "vps-b", blockedOn: "external:condition", wakeAfterSeconds: 90, nudge: true });

    expect(res.status).toBe(201);
    expect(forwarded.body).toMatchObject({ nudge: false, wakeAfterSeconds: 90 });
    const returned = await res.json() as Record<string, any>;
    expect(returned).toMatchObject({
      state: "pending",
      parkWarning: { code: "qitem_park_not_confirmed", message: priorWarning },
      privateExtension: "kept-with-the-row",
    });
    expect(returned).not.toHaveProperty("parkReceipt");
    expect(returned).not.toHaveProperty("persisted");
    expect(returned).not.toHaveProperty("createOutcome");
    expect(rowCount(db)).toBe(0);
  });

  it("warns when an older receiver returns a matching blocked row for a timed park", async () => {
    const app = makeApp({
      db,
      bus,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        const response = remoteParkPayload(forwardedRequest(init));
        delete response.parkWarning;
        return jsonResponse(response, 201);
      }) as unknown as typeof fetch,
    });
    const res = await post(app, { ...BASE, hostId: "vps-b", blockedOn: "external:condition", wakeAfterSeconds: 90, nudge: true });

    expect(res.status).toBe(201);
    const returned = await res.json() as Record<string, any>;
    expect(returned).toMatchObject({
      state: "blocked",
      blockedOn: "external:condition",
      parkWarning: { code: "qitem_park_not_confirmed", message: expect.stringContaining("requested timer is not confirmed") },
    });
    expect(returned).not.toHaveProperty("parkReceipt");
    expect(rowCount(db)).toBe(0);
  });

  it("accepts a current receiver's direct confirmation marker for a timed park", async () => {
    const app = makeApp({
      db,
      bus,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => jsonResponse(remoteParkPayload(forwardedRequest(init)), 201)) as unknown as typeof fetch,
    });
    const res = await post(app, { ...BASE, hostId: "vps-b", blockedOn: "external:condition", wakeAfterSeconds: 90, nudge: true });

    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      state: "blocked",
      blockedOn: "external:condition",
      parkWarning: null,
    });
    expect(rowCount(db)).toBe(0);
  });

  it("returns the receiver's full row and warnings on a successful park create", async () => {
    const warning = { code: "remote_warning", message: "The receiver sent a warning.", fields: ["body"], observed: { body: "returned warning text" } };
    const app = makeApp({
      db,
      bus,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => jsonResponse(remoteParkPayload(forwardedRequest(init), {
        createWarning: warning,
        privateExtension: "kept-with-the-row",
      }), 201)) as unknown as typeof fetch,
    });
    const res = await post(app, { ...BASE, hostId: "vps-b", blockedOn: "external:condition", nudge: true });

    expect(res.status).toBe(201);
    const returned = await res.json() as Record<string, any>;
    expect(returned.createWarning).toEqual(warning);
    expect(returned).toMatchObject({ privateExtension: "kept-with-the-row", parkWarning: null });
    expect(returned).not.toHaveProperty("parkReceipt");
    expect(rowCount(db)).toBe(0);
  });

  it("preserves direct row identities and warnings from the receiver", async () => {
    const warning = { code: "remote_warning", message: "The receiver returned this warning.", observed: { raw: "kept" } };
    const app = makeApp({
      db,
      bus,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => jsonResponse(remoteParkPayload(forwardedRequest(init), {
        sourceSession: "writer@rig-a@origin",
        destinationSession: "stored@rig-b",
        body: "saved body",
        createWarning: warning,
        privateExtension: "kept-with-row",
      }), 201)) as unknown as typeof fetch,
    });
    const res = await post(app, { ...BASE, hostId: "vps-b", blockedOn: "external:condition", nudge: true });
    expect(res.status).toBe(201);
    const returned = await res.json() as Record<string, any>;
    expect(returned).toMatchObject({
      sourceSession: "writer@rig-a@origin",
      destinationSession: "stored@rig-b",
      body: "saved body",
      createWarning: warning,
      privateExtension: "kept-with-row",
      parkWarning: null,
    });
    expect(returned).not.toHaveProperty("parkReceipt");
    expect(rowCount(db)).toBe(0);
  });

  it("does not accept a current marker when the returned row contradicts the blocker", async () => {
    const app = makeApp({
      db,
      bus,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => jsonResponse(remoteParkPayload(forwardedRequest(init), {
        blockedOn: "external:other",
      }), 201)) as unknown as typeof fetch,
    });
    const res = await post(app, { ...BASE, hostId: "vps-b", blockedOn: "external:condition", nudge: true });
    expect(res.status).toBe(201);
    const returned = await res.json() as Record<string, any>;
    expect(returned).toMatchObject({
      blockedOn: "external:other",
      parkWarning: { code: "qitem_park_not_confirmed" },
    });
    expect(returned).not.toHaveProperty("parkReceipt");
  });

  it("keeps a same-ID body-not-saved warning and does not confirm its park", async () => {
    const app = makeApp({
      db,
      bus,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => jsonResponse(remoteParkPayload(forwardedRequest(init), {
        body: "saved body",
        createWarning: { code: "qitem_body_not_saved", message: "The supplied body was not saved." },
      }), 201)) as unknown as typeof fetch,
    });
    const res = await post(app, { ...BASE, hostId: "vps-b", blockedOn: "external:condition", wakeAfterSeconds: 90, nudge: true });
    expect(res.status).toBe(201);
    const returned = await res.json() as Record<string, any>;
    expect(returned).toMatchObject({
      body: "saved body",
      createWarning: { code: "qitem_body_not_saved", message: "The supplied body was not saved." },
      parkWarning: { code: "qitem_park_not_confirmed" },
    });
    expect(returned).not.toHaveProperty("parkReceipt");
  });

  // 51-09 incr 4a correction — STAMP-AT-FORWARD: the forwarding daemon IS the
  // origin/sender host, so it stamps its OWN self-id onto sourceSession when
  // building the forward body. Otherwise the DESTINATION daemon's create() would
  // stamp the RECEIVER's host onto a bare member@rig — sender-identity FORGERY on
  // exactly the cross-host path this slice exists to make honest (replies would
  // route to the wrong host). The not-bare guard then protects it at the remote.
  it("a forwarded human create reaches the receiver with an origin-qualified queue reply hint", async () => {
    const receiverDb = createAllMigrationsTestDb();
    const receiverBus = new EventBus(receiverDb);
    const receiverRepo = new QueueRepository(receiverDb, receiverBus, { validateRig: () => true });
    const sends: Array<{ session: string; text: string }> = [];
    receiverRepo.attachTransport({ async send(session, text) { sends.push({ session, text }); return { ok: true, verified: true }; } });
    receiverRepo.attachOutbox(new OutboxHandler(receiverDb));
    const receiver = makeApp({ db: receiverDb, bus: receiverBus, repo: receiverRepo });
    const forwarded: Record<string, unknown>[] = [];
    setSelfHostId("host-origin");
    try {
      const app = makeApp({ db, bus, fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        forwarded.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        setSelfHostId("host-receiver");
        try { return await receiver.request(String(url), init); }
        finally { setSelfHostId("host-origin"); }
      }) as typeof fetch });
      const body = "Please check the result.\nKeep my words.";
      const response = await post(app, { ...BASE, sourceSession: "human@kernel", body, hostId: "vps-b" });
      expect(response.status).toBe(201);
      expect(response.headers.has("X-OpenRig-Queue-Target-Sha256")).toBe(false);
      expect(forwarded).toHaveLength(1);
      expect(forwarded[0]).toMatchObject({ sourceSession: "human@kernel@host-origin", body });
      expect(forwarded[0]).not.toHaveProperty("hostId");
      expect(rowCount(db)).toBe(0);
      const item = await response.json() as { qitemId: string };
      expect(receiverRepo.getById(item.qitemId)).toMatchObject({ sourceSession: "human@kernel@host-origin", body });
      await vi.waitFor(() => expect(sends).toHaveLength(1));
      expect(sends[0]!.session).toBe("dev@rig-b");
      expect(sends[0]!.text).toContain("From: human@kernel@host-origin\nTo: dev@rig-b");
      expect(sends[0]!.text).toContain("Queue handoff: " + item.qitemId + " - check your queue.");
      expect(sends[0]!.text).not.toContain("human@kernel@host-receiver");
      expect(sends[0]!.text.split("\n").at(-1)).toBe('↩ Reply if needed (to ask them to decide instead: --human-intent decision): rig queue create --destination human@kernel@host-origin --human-intent update --summary "<one line>" --evidence-ref "<path>" --body "..." --verify');
    } finally {
      setSelfHostId(null);
      await new Promise<void>(resolve => setImmediate(resolve));
      receiverDb.close();
    }
  });

  it("cross-host create STAMPS the ORIGIN self-id onto sourceSession at FORWARD (never the receiver)", async () => {
    setSelfHostId("host-origin");
    try {
      const capture: { body?: Record<string, unknown> } = {};
      const app = makeApp({
        db, bus,
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          capture.body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return jsonResponse({ qitemId: "qitem-fwd", destinationSession: "dev@rig-b" }, 201);
        }) as unknown as typeof fetch,
      });
      const res = await post(app, { ...BASE, hostId: "vps-b" }); // BASE.sourceSession = "orch@rig-a" (bare)
      expect(res.status).toBe(201);
      // origin-stamped (host-origin), NOT the receiver vps-b.
      expect(capture.body?.["sourceSession"]).toBe("orch@rig-a@host-origin");
    } finally {
      setSelfHostId(null);
    }
  });

  it("cross-host create preserves an ALREADY-triple sourceSession verbatim at forward (origin not re-forged)", async () => {
    setSelfHostId("host-origin");
    try {
      const capture: { body?: Record<string, unknown> } = {};
      const app = makeApp({
        db, bus,
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          capture.body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return jsonResponse({ qitemId: "qitem-fwd", destinationSession: "dev@rig-b" }, 201);
        }) as unknown as typeof fetch,
      });
      await post(app, { ...BASE, sourceSession: "orch@rig-a@host-elsewhere", hostId: "vps-b" });
      expect(capture.body?.["sourceSession"]).toBe("orch@rig-a@host-elsewhere");
    } finally {
      setSelfHostId(null);
    }
  });

  it("cross-host create to a URL-only (anonymous) host: forward omits Authorization; bearer host still sends it", async () => {
    const anonHeaders: { value?: HeadersInit } = {};
    const anonApp = makeApp({
      db,
      bus,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        anonHeaders.value = init?.headers;
        return jsonResponse({ qitemId: "qitem-anon-1", destinationSession: "dev@rig-b", state: "pending" }, 201);
      }) as unknown as typeof fetch,
    });
    const anonRes = await post(anonApp, { ...BASE, hostId: "anon-b" });
    expect(anonRes.status).toBe(201);
    expect("Authorization" in ((anonHeaders.value ?? {}) as Record<string, string>)).toBe(false);

    const bearerHeaders: { value?: HeadersInit } = {};
    const bearerApp = makeApp({
      db,
      bus,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        bearerHeaders.value = init?.headers;
        return jsonResponse({ qitemId: "qitem-b-1", destinationSession: "dev@rig-b", state: "pending" }, 201);
      }) as unknown as typeof fetch,
    });
    const bearerRes = await post(bearerApp, { ...BASE, hostId: "vps-b" });
    expect(bearerRes.status).toBe(201);
    expect((bearerHeaders.value as Record<string, string>)["Authorization"]).toBe("Bearer remote-token");
  });

  it("cross-host create with a caller --id: forwards THAT id (mint only if absent)", async () => {
    const capture: { body?: Record<string, unknown> } = {};
    const app = makeApp({
      db,
      bus,
      fetchImpl: (async (_u: unknown, init?: RequestInit) => {
        capture.body = JSON.parse(String(init?.body));
        return jsonResponse({ qitemId: "qitem-mine" });
      }) as unknown as typeof fetch,
    });
    await post(app, { ...BASE, hostId: "vps-b", qitemId: "qitem-mine" });
    expect(capture.body?.["qitemId"]).toBe("qitem-mine");
  });

  it("unknown host: structured host-named failure (502), NOTHING written locally", async () => {
    const app = makeApp({ db, bus });
    const res = await post(app, { ...BASE, hostId: "nope" });
    expect(res.status).toBe(502);
    const err = (await res.json()) as { error: string; hostId: string; failureClass: string };
    expect(err.error).toBe("remote_queue_write_failed");
    expect(err.hostId).toBe("nope");
    expect(err.failureClass).toBe("unknown-host");
    expect(rowCount(db)).toBe(0);
  });

  it("ssh host: unsupported-transport (502), NOTHING written locally", async () => {
    const app = makeApp({ db, bus });
    const res = await post(app, { ...BASE, hostId: "ssh-1" });
    expect(res.status).toBe(502);
    expect((await res.json()) as { failureClass: string }).toMatchObject({ failureClass: "unsupported-transport" });
    expect(rowCount(db)).toBe(0);
  });

  it("origin unreachable: structured unreachable failure, NOTHING written locally", async () => {
    const app = makeApp({
      db,
      bus,
      fetchImpl: (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch,
    });
    const res = await post(app, { ...BASE, hostId: "vps-b" });
    expect(res.status).toBe(502);
    expect((await res.json()) as { failureClass: string }).toMatchObject({ failureClass: "unreachable" });
    expect(rowCount(db)).toBe(0);
  });

  it("origin answers too late: the outcome is unknown (indeterminate), never a failed write, and NOTHING is written locally", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const app = makeApp({
        db,
        bus,
        // The write reaches the origin, which hasn't answered when the forward's deadline passes.
        fetchImpl: ((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        })) as unknown as typeof fetch,
      });
      const pending = post(app, { ...BASE, hostId: "vps-b" });
      await vi.advanceTimersByTimeAsync(10_000);
      const res = await pending;
      expect(res.status).toBe(502);
      const body = (await res.json()) as { failureClass: string; outcome?: string; detail: string };
      expect(body).toMatchObject({ error: "remote_queue_write_failed", hostId: "vps-b", failureClass: "unreachable", outcome: "indeterminate" });
      expect(body.detail).toContain("the remote may still commit it");
      expect(rowCount(db)).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("forwards a changed-body warning from the real receiver without duplicating or overwriting its row", async () => {
    const receiverDb = createDb();
    migrate(receiverDb, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, queueTargetRepoSchema]);
    try {
      const receiver = makeApp({ db: receiverDb, bus: new EventBus(receiverDb) });
      const app = makeApp({
        db, bus,
        fetchImpl: (async (url, init) => receiver.request(new URL(String(url)).pathname, init)) as typeof fetch,
      });
      const input = { ...BASE, qitemId: "qitem-forward-retry", hostId: "vps-b", nudge: false };
      const first = await post(app, input);
      const firstBody = await first.json();
      const same = await post(app, input);
      expect(same.status).toBe(201);
      expect(await same.json()).toEqual(firstBody);
      const changed = await post(app, { ...input, body: BASE.body + " changed" });
      expect(changed.status).toBe(201);
      expect(await changed.json()).toMatchObject({
        body: BASE.body,
        createWarning: { code: "qitem_body_not_saved", message: expect.stringContaining("not saved") },
      });
      expect(rowCount(db)).toBe(0);
      expect(rowCount(receiverDb)).toBe(1);
      expect(receiverDb.prepare("SELECT body FROM queue_items").get()).toEqual({ body: BASE.body });
    } finally { receiverDb.close(); }
  });
});

describe("MH-3 C1 — origin-side PK identity handling (repo)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let repo: QueueRepository;

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, queueTargetRepoSchema]);
    bus = new EventBus(db);
    repo = new QueueRepository(db, bus, { validateRig: () => true });
  });
  afterEach(() => db.close());

  it("PK absorb: a re-forwarded create with the SAME id + matching identity returns the existing row, exactly one row", async () => {
    const first = await repo.create({ qitemId: "qitem-x", ...BASE, nudge: false });
    const again = await repo.create({ qitemId: "qitem-x", ...BASE, nudge: false });
    expect(again.qitemId).toBe(first.qitemId);
    expect(again.tsCreated).toBe(first.tsCreated); // the STORED row, not a new insert
    expect(rowCount(db)).toBe(1);
  });

  it("id-reuse: same id, DIFFERENT destination = structured qitem_id_reuse conflict; original untouched", async () => {
    await repo.create({ qitemId: "qitem-x", ...BASE, nudge: false });
    await expect(
      repo.create({ qitemId: "qitem-x", sourceSession: "orch@rig-a", destinationSession: "SOMEONE@rig-z", body: "different", nudge: false }),
    ).rejects.toMatchObject({ code: "qitem_id_reuse" });
    const row = db.prepare("SELECT destination_session d FROM queue_items WHERE qitem_id = 'qitem-x'").get() as { d: string };
    expect(row.d).toBe("dev@rig-b"); // never overwritten
    expect(rowCount(db)).toBe(1);
  });
});

describe("MH-3 C1 — pure helpers", () => {
  it("crossHostProvenanceTags: appends marker + from-host, preserves existing, idempotent", () => {
    const once = crossHostProvenanceTags(["keep"]);
    expect(once).toContain("keep");
    expect(once).toContain(CROSS_HOST_TAG);
    expect(once.some((t) => t.startsWith("from-host:"))).toBe(true);
    // idempotent — re-tagging an already-tagged list adds nothing new.
    expect(crossHostProvenanceTags(once).length).toBe(once.length);
    // undefined base is safe.
    expect(crossHostProvenanceTags(undefined)).toContain(CROSS_HOST_TAG);
  });

  it("isQitemPrimaryKeyConflict: true for PK/UNIQUE constraint on qitem_id, false otherwise", () => {
    const byCode = Object.assign(new Error("x"), { code: "SQLITE_CONSTRAINT_PRIMARYKEY" });
    expect(isQitemPrimaryKeyConflict(byCode)).toBe(true);
    const byMsg = new Error("UNIQUE constraint failed: queue_items.qitem_id");
    expect(isQitemPrimaryKeyConflict(byMsg)).toBe(true);
    expect(isQitemPrimaryKeyConflict(new Error("some other error"))).toBe(false);
    expect(isQitemPrimaryKeyConflict("not an error")).toBe(false);
  });
});

// A host envelope naming the RECEIVING daemon's own resolved id is a local write. The registry
// below deliberately has no self entry; the receiver's identity comes only from its resolved id.
describe("cross-host queue create addressed to the receiving daemon's own host id", () => {
  let db: Database.Database;
  let bus: EventBus;

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, queueTargetRepoSchema]);
    bus = new EventBus(db);
    setSelfHostId("host-self");
  });
  afterEach(() => {
    setSelfHostId(null);
    db.close();
  });

  function recordingFetch(urls: string[]) {
    return (async (url: string | URL | Request) => {
      urls.push(String(url));
      return jsonResponse({ qitemId: "remote-row" });
    }) as unknown as typeof fetch;
  }

  it("exact self id with no registry self-alias: the local path writes one row, nothing is forwarded", async () => {
    const urls: string[] = [];
    const res = await post(makeApp({ db, bus, fetchImpl: recordingFetch(urls) }), { ...BASE, hostId: "host-self" });
    expect(res.status).toBe(201);
    expect(urls).toEqual([]);
    expect(rowCount(db)).toBe(1);
    const item = (await res.json()) as { sourceSession: string; tags: string[] | null };
    // Local semantics: no cross-host provenance, sender not re-stamped.
    expect(item.sourceSession).toBe("orch@rig-a");
    expect(item.tags ?? []).not.toContain(CROSS_HOST_TAG);
  });

  it("a real remote is still forwarded while a self id is resolved", async () => {
    const urls: string[] = [];
    const res = await post(makeApp({ db, bus, fetchImpl: recordingFetch(urls) }), { ...BASE, hostId: "vps-b" });
    expect(res.status).toBe(201);
    expect(urls).toEqual(["http://vps-b:7433/api/queue/create"]);
    expect(rowCount(db)).toBe(0);
  });

  it.each([
    ["case-different self id", "Host-Self", "host-self"],
    ["unknown host", "nope", "host-self"],
    ["unresolved self id", "host-self", null],
  ] as const)("%s: unknown-host failure as today, nothing written", async (_label, hostId, self) => {
    setSelfHostId(self);
    const res = await post(makeApp({ db, bus }), { ...BASE, hostId });
    expect(res.status).toBe(502);
    expect((await res.json()) as { failureClass: string }).toMatchObject({ failureClass: "unknown-host" });
    expect(rowCount(db)).toBe(0);
  });

  it("a registered host at a loopback URL is still forwarded: URL spelling never implies self", async () => {
    const urls: string[] = [];
    const registry: HostRegistry = { hosts: [{ id: "tunnel", transport: "http", url: "http://127.0.0.1:7433" }] };
    const res = await post(makeApp({ db, bus, fetchImpl: recordingFetch(urls), registry }), { ...BASE, hostId: "tunnel" });
    expect(res.status).toBe(201);
    expect(urls).toEqual(["http://127.0.0.1:7433/api/queue/create"]);
    expect(rowCount(db)).toBe(0);
  });
});

// OpenRig's own tags (linked-home) never go to another daemon: an older receiver would store them as given. A create that names one is
// forwarded (or staged for a pull receiver) without it, and the response says it wasn't stored, as a local create's does.
describe("a cross-host create that names OpenRig's own tag", () => {
  let db: Database.Database;
  let bus: EventBus;
  beforeEach(() => { db = createAllMigrationsTestDb(); bus = new EventBus(db); });
  afterEach(() => db.close());

  it("is forwarded without it, keeps its other tags, and the response says so", async () => {
    const capture: { body?: Record<string, unknown> } = {};
    const app = makeApp({ db, bus, fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
      capture.body = forwardedRequest(init);
      return jsonResponse({ ...capture.body, qitemId: String(capture.body.qitemId), state: "pending" });
    }) as unknown as typeof fetch });
    const res = await post(app, { ...BASE, hostId: "vps-b", tags: ["linked-home", "project:x"] });
    expect(res.status).toBe(201);
    expect(capture.body?.["tags"]).not.toContain("linked-home");
    expect(capture.body?.["tags"]).toContain("project:x");
    const out = await res.json() as { advisories?: Array<{ code: string }> };
    expect(out.advisories?.map((a) => a.code)).toContain("reserved_tag_not_stored");
  });

  it("staged for a host that receives by pull: the staged copy has no reserved tag, and the response says it wasn't stored", async () => {
    const app = makeApp({ db, bus, registry: { hosts: [], pullReceivers: [{ id: "home", hostId: "host-home", queue_delivery: "pull" }] } as HostRegistry });
    const res = await post(app, { ...BASE, hostId: "host-home", tags: ["linked-home", "project:x"] });
    expect(res.status).toBeLessThan(300);
    const out = await res.json() as { advisories?: Array<{ code: string }> };
    expect(out.advisories?.map((a) => a.code)).toContain("reserved_tag_not_stored");
    const staged = db.prepare("SELECT payload FROM queue_pull_staged LIMIT 1").get() as { payload: string };
    expect(JSON.parse(staged.payload).create.tags).not.toContain("linked-home");
    expect(JSON.parse(staged.payload).create.tags).toContain("project:x");
  });
});
