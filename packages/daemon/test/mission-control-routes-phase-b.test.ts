import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { streamItemsSchema } from "../src/db/migrations/023_stream_items.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { viewsCustomSchema } from "../src/db/migrations/030_views_custom.js";
import { missionControlActionsSchema } from "../src/db/migrations/037_mission_control_actions.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { StreamStore } from "../src/domain/stream-store.js";
import { ViewProjector } from "../src/domain/view-projector.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { MissionControlReadLayer } from "../src/domain/mission-control/mission-control-read-layer.js";
import { MissionControlFleetCliCapability } from "../src/domain/mission-control/mission-control-fleet-cli-capability.js";
import { MissionControlAuditBrowse } from "../src/domain/mission-control/audit-browse.js";
import { MissionControlNotificationDispatcher } from "../src/domain/mission-control/notification-dispatcher.js";
import { missionControlRoutes } from "../src/routes/mission-control.js";
import type {
  NotificationAdapter,
  NotificationDeliveryResult,
  NotificationPayload,
} from "../src/domain/mission-control/notification-adapter-types.js";

class FakeAdapter implements NotificationAdapter {
  readonly mechanism = "fake";
  readonly target = "fake://test";
  calls: NotificationPayload[] = [];
  async send(payload: NotificationPayload): Promise<NotificationDeliveryResult> {
    this.calls.push(payload);
    return { ok: true, ack: "fake-ok" };
  }
}

function buildApp(opts: {
  bus: EventBus;
  queueRepo: QueueRepository;
  bearerToken: string | null;
  withDispatcher: boolean;
}): { app: Hono; adapter: FakeAdapter | null; auditBrowse: MissionControlAuditBrowse; actionLog: MissionControlActionLog } {
  const db = (opts.bus as unknown as { db: Database.Database }).db;
  const viewProjector = new ViewProjector(db, opts.bus);
  const streamStore = new StreamStore(db, opts.bus);
  const rigRepo = new RigRepository(db);
  const fleetCli = new MissionControlFleetCliCapability({ db, eventBus: opts.bus, rigRepo });
  const actionLog = new MissionControlActionLog(db);
  const writeContract = new MissionControlWriteContract({
    db,
    eventBus: opts.bus,
    queueRepo: opts.queueRepo,
    actionLog,
  });
  const readLayer = new MissionControlReadLayer({
    db,
    queueRepo: opts.queueRepo,
    viewProjector,
    streamStore,
    fleetCliCapability: fleetCli,
  });
  const auditBrowse = new MissionControlAuditBrowse(db);
  let adapter: FakeAdapter | null = null;
  let dispatcher: MissionControlNotificationDispatcher | null = null;
  if (opts.withDispatcher) {
    adapter = new FakeAdapter();
    dispatcher = new MissionControlNotificationDispatcher({
      db,
      eventBus: opts.bus,
      adapter,
    });
  }
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("eventBus" as never, opts.bus);
    c.set("db" as never, db);
    c.set("missionControlReadLayer" as never, readLayer);
    c.set("missionControlWriteContract" as never, writeContract);
    c.set("missionControlActionLog" as never, actionLog);
    c.set("missionControlFleetCliCapability" as never, fleetCli);
    c.set("missionControlAuditBrowse" as never, auditBrowse);
    if (dispatcher) c.set("missionControlNotificationDispatcher" as never, dispatcher);
    await next();
  });
  app.route(
    "/api/mission-control",
    missionControlRoutes({ bearerToken: opts.bearerToken }),
  );
  return { app, adapter, auditBrowse, actionLog };
}

describe("mission-control routes Phase B (PL-005)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let queueRepo: QueueRepository;

  beforeEach(() => {
    db = createDb();
    migrate(db, [
      coreSchema, eventsSchema, streamItemsSchema,
      queueItemsSchema, queueTransitionsSchema, viewsCustomSchema,
      missionControlActionsSchema,
    ]);
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
    bus = new EventBus(db);
    (bus as unknown as { db: Database.Database }).db = db;
    queueRepo = new QueueRepository(db, bus, { validateRig: () => true });
  });

  afterEach(() => db.close());

  describe("Bearer-token gate on POST /action", () => {
    it("returns 401 when bearer required but Authorization missing", async () => {
      const { app } = buildApp({ bus, queueRepo, bearerToken: "secret", withDispatcher: false });
      const created = await queueRepo.create({ sourceSession: "s@r", destinationSession: "d@r", body: "x" });
      const res = await app.request("/api/mission-control/action", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "h@r" },
        body: JSON.stringify({ verb: "approve", qitemId: created.qitemId }),
      });
      expect(res.status).toBe(401);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("unauthorized");
    });

    it("returns 200 when correct bearer provided", async () => {
      const { app } = buildApp({ bus, queueRepo, bearerToken: "secret", withDispatcher: false });
      const created = await queueRepo.create({ sourceSession: "s@r", destinationSession: "d@r", body: "x" });
      const res = await app.request("/api/mission-control/action", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer secret", "X-OpenRig-Session": "h@r" },
        body: JSON.stringify({ verb: "approve", qitemId: created.qitemId }),
      });
      expect(res.status).toBe(200);
    });

    it("returns 200 on writes when bearerToken=null (loopback-only mode passes through)", async () => {
      const { app } = buildApp({ bus, queueRepo, bearerToken: null, withDispatcher: false });
      const created = await queueRepo.create({ sourceSession: "s@r", destinationSession: "d@r", body: "x" });
      const res = await app.request("/api/mission-control/action", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "h@r" },
        body: JSON.stringify({ verb: "approve", qitemId: created.qitemId }),
      });
      expect(res.status).toBe(200);
    });

    it("Reads (GET /views/:name) remain UNgated even when bearerToken set (Phase B v0 default per planner brief)", async () => {
      const { app } = buildApp({ bus, queueRepo, bearerToken: "secret", withDispatcher: false });
      const res = await app.request("/api/mission-control/views/active-work");
      expect(res.status).toBe(200);
    });
  });

  describe("POST /action client-error mapping", () => {
    it.each(["external:qa", "fold:review", "auth:access"])("resolve accepts typed blocker %s through the existing action route", async (blockedOn) => {
      const { app } = buildApp({ bus, queueRepo, bearerToken: "secret", withDispatcher: false });
      const created = await queueRepo.create({ sourceSession: "s@r", destinationSession: "d@r", body: "x", nudge: false });
      queueRepo.update({ qitemId: created.qitemId, actorSession: "d@r", state: "blocked", blockedOn });
      const res = await app.request("/api/mission-control/action", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer secret", "X-OpenRig-Session": "operator@r" },
        body: JSON.stringify({ verb: "resolve", qitemId: created.qitemId, decision: "condition verified", notify: false }),
      });
      expect(res.status).toBe(200);
      expect(queueRepo.getById(created.qitemId)).toMatchObject({ state: "in-progress", destinationSession: "d@r", closureReason: null });
      expect(queueRepo.transitionLog.listForQitem(created.qitemId).some((t) => t.transitionNote === `Blocker ${blockedOn} resolved: condition verified`)).toBe(true);
    });

    it("resolve without decision returns 400 decision_required", async () => {
      const { app } = buildApp({ bus, queueRepo, bearerToken: null, withDispatcher: false });
      const created = await queueRepo.create({ sourceSession: "s@r", destinationSession: "d@r", body: "x" });
      const res = await app.request("/api/mission-control/action", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "human@kernel" },
        body: JSON.stringify({
          verb: "resolve",
          qitemId: created.qitemId,
          decision: "   ",
        }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("decision_required");
    });

    it("feedback without a signal, or with one it doesn't know, is the caller's mistake: 400 signal_required, never a 500", async () => {
      const { app } = buildApp({ bus, queueRepo, bearerToken: null, withDispatcher: false });
      const created = await queueRepo.create({ sourceSession: "s@r", destinationSession: "d@r", body: "x" });
      for (const extra of [{}, { signal: "loud" }]) {
        const res = await app.request("/api/mission-control/action", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-OpenRig-Session": "d@r" },
          body: JSON.stringify({ verb: "feedback", qitemId: created.qitemId, ...extra }),
        });
        expect(res.status).toBe(400);
        expect(((await res.json()) as { error: string }).error).toBe("signal_required");
      }
    });

    it("resolve against a non-leg-1-parked qitem returns 409 qitem_not_leg1_parked", async () => {
      const { app } = buildApp({ bus, queueRepo, bearerToken: null, withDispatcher: false });
      const created = await queueRepo.create({ sourceSession: "s@r", destinationSession: "d@r", body: "x" });
      const res = await app.request("/api/mission-control/action", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "human@kernel" },
        body: JSON.stringify({
          verb: "resolve",
          qitemId: created.qitemId,
          decision: "approved",
        }),
      });
      expect(res.status).toBe(409);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("qitem_not_leg1_parked");
    });
  });

  describe("GET /audit", () => {
    it("pages out-of-order timestamps without repeating or skipping actions", async () => {
      const { app, actionLog } = buildApp({ bus, queueRepo, bearerToken: null, withDispatcher: false });
      const record = (actedAt: string) => actionLog.record({ actionVerb: "approve", qitemId: null, actorSession: "alice@r", actedAt });
      const middle = record("2026-05-04T05:02:00Z");
      const newest = record("2026-05-04T05:03:00Z");
      const oldest = record("2026-05-04T05:01:00Z");
      const tied = record("2026-05-04T05:02:00Z");
      const seen: string[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 5; i++) {
        const query = new URLSearchParams({ limit: "1", actor_session: "alice@r" });
        if (cursor) query.set("before_id", cursor);
        const response = await app.request(`/api/mission-control/audit?${query}`);
        expect(response.status).toBe(200);
        const page = await response.json() as { rows: Array<{ actionId: string }>; hasMore: boolean; nextBeforeId: string | null };
        seen.push(...page.rows.map((row) => row.actionId));
        if (!page.hasMore) { expect(page.nextBeforeId).toBeNull(); break; }
        expect(page.nextBeforeId).toBeTruthy();
        cursor = page.nextBeforeId;
      }
      expect(seen).toEqual([newest.actionId, tied.actionId, middle.actionId, oldest.actionId]);
    });

    it("returns rows + pagination metadata", async () => {
      const { app, actionLog } = buildApp({ bus, queueRepo, bearerToken: null, withDispatcher: false });
      // Seed an action.
      const created = await queueRepo.create({ sourceSession: "s@r", destinationSession: "d@r", body: "x" });
      actionLog.record({
        actionVerb: "approve",
        qitemId: created.qitemId,
        actorSession: "alice@r",
        actedAt: "2026-05-04T05:00:00.000Z",
      });
      const res = await app.request("/api/mission-control/audit");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { rows: unknown[]; hasMore: boolean; nextBeforeId: string | null };
      expect(body.rows).toHaveLength(1);
      expect(body.hasMore).toBe(false);
    });

    it("filter by qitem_id", async () => {
      const { app, actionLog } = buildApp({ bus, queueRepo, bearerToken: null, withDispatcher: false });
      const a = await queueRepo.create({ sourceSession: "s@r", destinationSession: "d@r", body: "a" });
      const b = await queueRepo.create({ sourceSession: "s@r", destinationSession: "d@r", body: "b" });
      actionLog.record({ actionVerb: "approve", qitemId: a.qitemId, actorSession: "x@r", actedAt: "2026-05-04T05:00:00Z" });
      actionLog.record({ actionVerb: "approve", qitemId: b.qitemId, actorSession: "x@r", actedAt: "2026-05-04T05:01:00Z" });
      const res = await app.request(`/api/mission-control/audit?qitem_id=${a.qitemId}`);
      const body = (await res.json()) as { rows: Array<{ qitemId: string }> };
      expect(body.rows).toHaveLength(1);
      expect(body.rows[0]!.qitemId).toBe(a.qitemId);
    });

    it("returns 400 on unknown action_verb (audit-browse rejects with structured error)", async () => {
      const { app } = buildApp({ bus, queueRepo, bearerToken: null, withDispatcher: false });
      const res = await app.request("/api/mission-control/audit?action_verb=totally-bogus");
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; message: string; actionVerb: string; supported: string[] };
      expect(body.error).toBe("verb_unknown");
      expect(body.message).toContain("unknown action_verb 'totally-bogus'");
      expect(body.actionVerb).toBe("totally-bogus");
      expect(Array.isArray(body.supported)).toBe(true);
    });

    it("audit GET is read-only: POST returns 404 (route not registered for POST)", async () => {
      const { app } = buildApp({ bus, queueRepo, bearerToken: null, withDispatcher: false });
      const res = await app.request("/api/mission-control/audit", { method: "POST" });
      expect(res.status).toBe(404);
    });
  });

  describe("POST /notifications/test", () => {
    it("returns 503 when dispatcher not configured", async () => {
      const { app } = buildApp({ bus, queueRepo, bearerToken: null, withDispatcher: false });
      const res = await app.request("/api/mission-control/notifications/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      expect(res.status).toBe(503);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("notifications_unconfigured");
    });

    it("returns 200 + dispatches synthetic notification when dispatcher wired", async () => {
      const { app, adapter } = buildApp({
        bus,
        queueRepo,
        bearerToken: null,
        withDispatcher: true,
      });
      const res = await app.request("/api/mission-control/notifications/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; mechanism: string };
      expect(body.ok).toBe(true);
      expect(body.mechanism).toBe("fake");
      expect(adapter!.calls).toHaveLength(1);
    });

    it("notifications/test requires bearer when configured", async () => {
      const { app } = buildApp({
        bus,
        queueRepo,
        bearerToken: "secret",
        withDispatcher: true,
      });
      const res = await app.request("/api/mission-control/notifications/test", {
        method: "POST",
      });
      expect(res.status).toBe(401);
    });
  });

  describe("Route-order discipline", () => {
    it("GET /destinations returns phone-friendly handoff candidates from queue-observed sessions", async () => {
      const { app } = buildApp({ bus, queueRepo, bearerToken: "secret", withDispatcher: false });
      await queueRepo.create({
        sourceSession: "velocity.qa@openrig-velocity",
        destinationSession: "human-operator@kernel",
        body: "x",
        tier: "human-gate",
        summary: "test summary (FR-4 human-routed fixture)",
        evidenceRef: "proof/test-evidence.md",
      });

      const res = await app.request("/api/mission-control/destinations");
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        destinations: Array<{ sessionName: string; source: string; label: string }>;
      };
      expect(body.destinations.some((d) => d.sessionName === "velocity.qa@openrig-velocity")).toBe(true);
      expect(body.destinations.some((d) => d.sessionName === "human-operator@kernel")).toBe(true);
      expect(body.destinations.every((d) => d.label.length > 0)).toBe(true);
    });

    it("/audit literal path does NOT shadow /views/:view-name", async () => {
      const { app } = buildApp({ bus, queueRepo, bearerToken: null, withDispatcher: false });
      const auditRes = await app.request("/api/mission-control/audit");
      const viewRes = await app.request("/api/mission-control/views/active-work");
      expect(auditRes.status).toBe(200);
      expect(viewRes.status).toBe(200);
      const auditBody = (await auditRes.json()) as { rows: unknown[] };
      const viewBody = (await viewRes.json()) as { viewName?: string };
      expect(auditBody.rows).toBeDefined();
      expect(viewBody.viewName).toBe("active-work");
    });

    it("/notifications/test literal does NOT shadow other POST routes", async () => {
      const { app } = buildApp({ bus, queueRepo, bearerToken: null, withDispatcher: false });
      const created = await queueRepo.create({ sourceSession: "s@r", destinationSession: "d@r", body: "x" });
      const actionRes = await app.request("/api/mission-control/action", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "h@r" },
        body: JSON.stringify({ verb: "approve", qitemId: created.qitemId }),
      });
      expect(actionRes.status).toBe(200);
    });
  });
});
