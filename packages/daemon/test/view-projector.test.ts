import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { viewsRoutes } from "../src/routes/views.js";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { viewsCustomSchema } from "../src/db/migrations/030_views_custom.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import {
  ViewProjector,
  ViewProjectorError,
  BUILT_IN_VIEW_NAMES,
} from "../src/domain/view-projector.js";

describe("ViewProjector (PL-004 Phase B; L5 read-only projections)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let queueRepo: QueueRepository;
  let projector: ViewProjector;

  beforeEach(async () => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, viewsCustomSchema]);
    bus = new EventBus(db);
    queueRepo = new QueueRepository(db, bus);
    projector = new ViewProjector(db, bus);
    // Seed live qitems for the views to project over.
    await queueRepo.create({
      sourceSession: "alice@product-lab",
      destinationSession: "planning@product-lab",
      body: "design new feature",
      priority: "routine",
      tier: "deep",
      nudge: false,
    });
    await queueRepo.create({
      sourceSession: "alice@product-lab",
      destinationSession: "planning@product-lab",
      body: "fix critical bug",
      priority: "critical",
      tier: "fast",
      nudge: false,
    });
    const blocked = await queueRepo.create({
      sourceSession: "alice@product-lab",
      destinationSession: "delivery@product-lab",
      body: "blocked work",
      nudge: false,
    });
    queueRepo.update({
      qitemId: blocked.qitemId,
      actorSession: "delivery@product-lab",
      state: "blocked",
      transitionNote: "blocked on dep",
    });
    // Fixture rig (should be excluded by default).
    await queueRepo.create({
      sourceSession: "alice@test-rig",
      destinationSession: "bob@test-rig",
      body: "fixture work",
      nudge: false,
    });
  });

  afterEach(() => {
    db.close();
    delete process.env.OPENRIG_VIEW_INCLUDE_FIXTURES;
  });

  it("BUILT_IN_VIEW_NAMES includes all 8 expected names", () => {
    expect([...BUILT_IN_VIEW_NAMES]).toEqual([
      "recently-active",
      "founder",
      "pod-load",
      "escalations",
      "held",
      "activity",
      "pickup",
      "execution",
    ]);
  });

  it("show recently-active returns active-state qitems by ts_updated DESC, fixtures excluded", () => {
    const result = projector.show("recently-active");
    expect(result.viewName).toBe("recently-active");
    expect(result.rowCount).toBe(3); // 3 product-lab qitems; fixture excluded
    expect(result.rows.every((r) => !String(r.destination_session).includes("@test-"))).toBe(true);
  });

  it("show founder returns critical-priority OR fast/critical-tier qitems", () => {
    const result = projector.show("founder");
    expect(result.rowCount).toBe(1); // only the critical/fast qitem
    expect(result.rows[0]!.priority).toBe("critical");
  });

  it("show pod-load groups counts by destination_session", () => {
    const result = projector.show("pod-load");
    expect(result.rowCount).toBe(2); // planning@... and delivery@...
    const podMap = new Map<string, number>(result.rows.map((r) => [String(r.pod), Number(r.active_count)]));
    expect(podMap.get("planning@product-lab")).toBe(2);
    expect(podMap.get("delivery@product-lab")).toBe(1);
  });

  it("show held returns blocked qitems", () => {
    const result = projector.show("held");
    expect(result.rowCount).toBe(1);
    expect(result.rows[0]!.state).toBe("blocked");
  });

  it("show held lists only active rows, even when a closed row kept a stale blocked_on (#4006)", async () => {
    const seed = async (body: string, state: string) => {
      const item = await queueRepo.create({
        sourceSession: "alice@product-lab",
        destinationSession: "delivery@product-lab",
        body,
        nudge: false,
      });
      db.prepare("UPDATE queue_items SET state = ?, blocked_on = ? WHERE qitem_id = ?")
        .run(state, "dep@product-lab", item.qitemId);
    };
    await seed("finished work", "done");
    await seed("handed-off work", "handed-off");
    await seed("canceled work", "canceled");
    await seed("denied work", "denied");
    await seed("failed work", "failed");
    await seed("waiting work", "in-progress");
    await seed("queued work", "pending");
    const result = projector.show("held");
    expect(result.rows.map((r) => r.state).sort()).toEqual(["blocked", "in-progress", "pending"]);
  });

  it("show escalations returns qitems with closure_reason='escalation'", () => {
    // No escalations in fixture; should return 0.
    const result = projector.show("escalations");
    expect(result.rowCount).toBe(0);
  });

  it("show activity returns recent transitions joined to active qitems", () => {
    const result = projector.show("activity");
    expect(result.rowCount).toBeGreaterThan(0);
    // Each row has a transition_id (from queue_transitions).
    expect(result.rows[0]).toHaveProperty("transition_id");
  });

  it("OPENRIG_VIEW_INCLUDE_FIXTURES=1 includes fixture rigs", () => {
    process.env.OPENRIG_VIEW_INCLUDE_FIXTURES = "1";
    const result = projector.show("recently-active");
    expect(result.rowCount).toBe(4); // including the fixture qitem
  });

  it("show with --rig filter narrows by session-suffix match", () => {
    const result = projector.show("recently-active", { rig: "product-lab" });
    expect(result.rowCount).toBe(3); // all 3 product-lab qitems
  });

  it("keeps incoming and outgoing handoffs in all five routine rig views", async () => {
    const expected = [];
    for (const [sourceSession, destinationSession] of [
      ["maker@scope-alpha", "reader@scope-beta"],
      ["maker@scope-beta", "reader@scope-alpha"],
      ["maker@scope-beta", "reader@scope-gamma"],
    ]) {
      const row = await queueRepo.create({ sourceSession, destinationSession, body: "handoff", nudge: false });
      queueRepo.claim({ qitemId: row.qitemId, destinationSession });
      queueRepo.update({ qitemId: row.qitemId, actorSession: destinationSession, state: "blocked", transitionNote: "waiting" });
      if (sourceSession.endsWith("@scope-alpha") || destinationSession.endsWith("@scope-alpha")) expected.push(row.qitemId);
    }
    for (const name of ["recently-active", "activity", "held", "pickup"]) {
      const result = projector.show(name, { rig: "scope-alpha" });
      expect([...new Set(result.rows.map((row) => row.qitem_id))].sort()).toEqual([...expected].sort());
    }
    const load = projector.show("pod-load", { rig: "scope-alpha" });
    expect(load.rows.map((row) => row.pod).sort()).toEqual(["reader@scope-alpha", "reader@scope-beta"]);
    expect(load.rows.reduce((total, row) => total + Number(row.active_count), 0)).toBe(2);
  });

  it.each(["dev_team", "dev%team", "dev\\team"])("HTTP rig filter treats %s as a literal session suffix, in recently-active and activity", async (rig) => {
    const exact = [];
    for (const [sourceSession, destinationSession] of [
      [`alice@${rig}`, "bob@elsewhere"],
      ["alice@elsewhere", `bob@${rig}`],
    ]) {
      exact.push((await queueRepo.create({ sourceSession, destinationSession, body: "exact rig", nudge: false })).qitemId);
    }
    await queueRepo.create({ sourceSession: "alice@devXteam", destinationSession: "bob@dev-other-team", body: "different rig", nudge: false });
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("viewProjector" as never, projector as never);
      c.set("eventBus" as never, bus as never);
      await next();
    });
    app.route("/api/views", viewsRoutes());
    // activity has its own rig clause over the transitions join; each row here is one created transition.
    for (const lens of ["recently-active", "activity"]) {
      const response = await app.request(`/api/views/${lens}?rig=${encodeURIComponent(rig)}`);
      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.rows.map((row: { qitem_id: string }) => row.qitem_id).sort()).toEqual(exact.sort());
      expect(result.rowCount).toBe(2);
    }
  });

  it("show <unknown-view> throws view_not_found", () => {
    expect(() => projector.show("nonexistent-view")).toThrow(ViewProjectorError);
  });

  it("registerCustomView accepts arbitrary SQL + lookup works via show", () => {
    const view = projector.registerCustomView({
      viewName: "all-pending",
      definition: "SELECT qitem_id, destination_session FROM queue_items WHERE state = 'pending'",
      registeredBySession: "operator@rig",
    });
    expect(view.viewId).toMatch(/^[0-9A-Z]{26}$/);
    const result = projector.show("all-pending");
    expect(result.viewName).toBe("all-pending");
    expect(result.rowCount).toBeGreaterThan(0);
  });

  it("registerCustomView rejects reserved built-in name", () => {
    try {
      projector.registerCustomView({
        viewName: "recently-active",
        definition: "SELECT 1",
        registeredBySession: "operator@rig",
      });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ViewProjectorError);
      expect((err as ViewProjectorError).code).toBe("view_name_reserved");
    }
  });

  it("registerCustomView re-registration updates definition (not duplicate)", () => {
    const first = projector.registerCustomView({
      viewName: "my-view",
      definition: "SELECT 1 as a",
      registeredBySession: "operator@rig",
    });
    const second = projector.registerCustomView({
      viewName: "my-view",
      definition: "SELECT 2 as b",
      registeredBySession: "operator@rig",
    });
    expect(second.viewId).toBe(first.viewId);
    expect(second.definition).toContain("SELECT 2");
    expect(projector.listCustomViews()).toHaveLength(1);
  });

  it("list returns built-in view names + custom view records", () => {
    projector.registerCustomView({
      viewName: "my-view",
      definition: "SELECT 1",
      registeredBySession: "operator@rig",
    });
    const result = projector.list();
    expect(result.builtIn).toEqual([
      "recently-active",
      "founder",
      "pod-load",
      "escalations",
      "held",
      "activity",
      "pickup",
      "execution",
    ]);
    expect(result.custom).toHaveLength(1);
    expect(result.custom[0]!.viewName).toBe("my-view");
  });

  it("notifyViewChanged delivers view.changed in memory and stores no row", () => {
    const captured: unknown[] = [];
    bus.subscribe((e) => captured.push(e));
    const before = bus.maxSeq();
    projector.notifyViewChanged("recently-active", "queue.created");
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      type: "view.changed",
      viewName: "recently-active",
      cause: "queue.created",
      transient: true,
      seq: before,
    });
    expect(bus.replayAll(0).filter((event) => event.type === "view.changed")).toEqual([]);
    expect(bus.maxSeq()).toBe(before);
  });
});
