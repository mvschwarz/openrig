import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { QueueWakeRepository } from "../src/domain/queue-wake-repository.js";
import { ViewProjector } from "../src/domain/view-projector.js";
import { viewsRoutes } from "../src/routes/views.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

describe("held view: recorded history of the current blocked period", () => {
  let db: Database.Database;
  let bus: EventBus;
  let repo: QueueRepository;
  let projector: ViewProjector;
  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    bus = new EventBus(db);
    repo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    projector = new ViewProjector(db, bus);
  });
  afterEach(() => db.close());

  async function create() {
    return (await repo.create({ sourceSession: "lead@lab", destinationSession: "builder@lab", body: "Wait for the vendor ticket", nudge: false })).qitemId;
  }
  function park(id: string, wake = true) {
    repo.update({ qitemId: id, actorSession: "builder@lab", state: "blocked", blockedOn: "external:vendor-ticket",
      ...(wake ? { wakeAfterSeconds: 600 } : {}), transitionNote: "continuation: Read the ticket reply, then resume the agreed change." });
    return repo.listTransitions(id).at(-1)!;
  }
  const shown = (id: string) => projector.show("held").rows.find(row => row.qitem_id === id);

  it("shows the first park's recorded time and zero subsequent wake arms", async () => {
    const id = await create();
    const first = park(id);
    expect(shown(id)).toMatchObject({ state: "blocked", park_history: { status: "recorded", startedAt: first.ts, recordedRearms: 0 } });
  });

  it("counts subsequent arms, keeps the original start, and ignores ordinary notes", async () => {
    const id = await create();
    const first = park(id);
    park(id);
    repo.update({ qitemId: id, actorSession: "builder@lab", transitionNote: "The vendor has not replied yet." });
    park(id);
    expect(shown(id)).toMatchObject({ park_history: { status: "recorded", startedAt: first.ts, recordedRearms: 2 } });
  });

  it("starts a fresh period after leaving blocked, without carrying earlier arms", async () => {
    const id = await create();
    park(id);
    park(id);
    repo.update({ qitemId: id, actorSession: "builder@lab", state: "in-progress" });
    const next = park(id);
    expect(shown(id)).toMatchObject({ park_history: { status: "recorded", startedAt: next.ts, recordedRearms: 0 } });
  });

  it("ignores a fired receipt and keeps the period when the blocker changes", async () => {
    const id = await create();
    const first = park(id);
    repo.update({ qitemId: id, actorSession: "builder@lab", transitionNote: "The wake fired." });
    const fired = repo.listTransitions(id).at(-1)!;
    new QueueWakeRepository(db).record({ transitionId: fired.transitionId, qitemId: id,
      phase: "fired", kind: "timer", ref: "old-timer", deliveryStatus: "ok" });
    repo.update({ qitemId: id, actorSession: "builder@lab", state: "blocked", blockedOn: "external:replacement-ticket", wakeAfterSeconds: 600 });
    expect(shown(id)).toMatchObject({ blocked_on: "external:replacement-ticket",
      park_history: { status: "recorded", startedAt: first.ts, recordedRearms: 1 } });
  });

  it("keeps a known boundary but reports an absent legacy wake table as unknown", async () => {
    const id = await create();
    const first = park(id);
    db.exec("DROP TABLE queue_transition_wakes");
    expect(shown(id)).toMatchObject({ park_history: { status: "unknown", startedAt: first.ts,
      recordedRearms: null, reason: "wake-history-not-recorded" } });
  });

  it.each(["invalid", "2026-02-30T00:00:00.000Z", "2025-02-29T00:00:00.000Z", "2026-04-31T00:00:00.000Z"])("does not present invalid recorded timestamp %s as a known start", async timestamp => {
    const id = await create();
    const first = park(id);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE transition_id = ?").run(timestamp, first.transitionId);
    expect(shown(id)).toMatchObject({ park_history: { status: "unknown", startedAt: null,
      recordedRearms: null, reason: "invalid-park-timestamp" } });
  });

  it.each(["2024-02-29T00:00:00.000Z", "2026-12-22T00:00:00.000+05:30"])("keeps valid recorded timestamp %s unchanged", async timestamp => {
    const id = await create();
    const first = park(id);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE transition_id = ?").run(timestamp, first.transitionId);
    expect(shown(id)).toMatchObject({ park_history: { status: "recorded", startedAt: timestamp, recordedRearms: 0 } });
  });

  it("does not substitute row timestamps when the park boundary is missing", async () => {
    const id = await create();
    park(id);
    db.prepare("DELETE FROM queue_transitions WHERE qitem_id = ? AND state <> 'blocked'").run(id);
    expect(shown(id)).toMatchObject({ park_history: { status: "unknown", startedAt: null, recordedRearms: null,
      reason: "park-boundary-not-recorded" } });
  });

  it("shows unknown when no current blocked transition survives", async () => {
    const id = await create();
    park(id);
    db.prepare("DELETE FROM queue_transitions WHERE qitem_id = ?").run(id);
    expect(shown(id)).toMatchObject({ park_history: { status: "unknown", startedAt: null, recordedRearms: null } });
  });

  it("keeps a known start but does not invent an arm baseline for an untimed or legacy park", async () => {
    const id = await create();
    const first = park(id, false);
    park(id);
    expect(shown(id)).toMatchObject({ park_history: { status: "unknown", startedAt: first.ts, recordedRearms: null,
      reason: "initial-wake-not-recorded" } });
  });

  it("reads a boundary retained in the archive", async () => {
    const id = await create();
    const first = park(id);
    db.prepare(`INSERT INTO queue_transitions_archive (transition_id, qitem_id, ts, state, transition_note, actor_session, archived_at)
      SELECT transition_id, qitem_id, ts, state, transition_note, actor_session, ts FROM queue_transitions WHERE qitem_id = ? AND state = 'pending'`).run(id);
    db.prepare("DELETE FROM queue_transitions WHERE qitem_id = ? AND state = 'pending'").run(id);
    expect(shown(id)).toMatchObject({ park_history: { status: "recorded", startedAt: first.ts, recordedRearms: 0 } });
  });

  it("does not describe a nonblocked held row's stale blocker as a current park", async () => {
    const id = await create();
    park(id);
    repo.update({ qitemId: id, actorSession: "builder@lab", state: "in-progress" });
    // Legacy held rows can retain a blocker even after work resumes.
    db.prepare("UPDATE queue_items SET blocked_on = 'external:vendor-ticket' WHERE qitem_id = ?").run(id);
    expect(shown(id)).toMatchObject({ state: "in-progress" });
    expect(shown(id)).not.toHaveProperty("park_history");
  });

  it("returns the same facts over HTTP without writes, events, new work or wake changes, however old the park", async () => {
    const id = await create();
    const first = park(id);
    park(id);
    db.prepare("UPDATE queue_transitions SET ts = '2000-01-01T00:00:00.000Z' WHERE transition_id = ?").run(first.transitionId);
    const app = new Hono<{ Variables: { viewProjector: ViewProjector; eventBus: EventBus } }>();
    app.use("*", async (c, next) => { c.set("viewProjector", projector); c.set("eventBus", bus); await next(); });
    app.route("/api/views", viewsRoutes());
    const before = db.prepare("SELECT total_changes() AS changes").get();
    const sequence = bus.maxSeq();
    const response = await app.request("/api/views/held?rig=lab");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ rows: [expect.objectContaining({ qitem_id: id,
      park_history: { status: "recorded", startedAt: "2000-01-01T00:00:00.000Z", recordedRearms: 1 } })] });
    expect(db.prepare("SELECT total_changes() AS changes").get()).toEqual(before);
    expect(bus.maxSeq()).toBe(sequence);
  });
});
