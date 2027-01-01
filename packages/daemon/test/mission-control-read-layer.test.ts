import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { streamItemsSchema } from "../src/db/migrations/023_stream_items.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { viewsCustomSchema } from "../src/db/migrations/030_views_custom.js";
import { rigArchiveSchema } from "../src/db/migrations/042_rig_archive.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { StreamStore } from "../src/domain/stream-store.js";
import { ViewProjector } from "../src/domain/view-projector.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { MissionControlFleetCliCapability } from "../src/domain/mission-control/mission-control-fleet-cli-capability.js";
import {
  MissionControlReadLayer,
  MISSION_CONTROL_VIEWS,
  type CompactStatusRow,
} from "../src/domain/mission-control/mission-control-read-layer.js";

describe("MissionControlReadLayer (PL-005 Phase A; 7 views)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let queueRepo: QueueRepository;
  let viewProjector: ViewProjector;
  let streamStore: StreamStore;
  let readLayer: MissionControlReadLayer;

  beforeEach(() => {
    db = createDb();
    migrate(db, [
      coreSchema, eventsSchema, streamItemsSchema,
      queueItemsSchema, queueTransitionsSchema, viewsCustomSchema, rigArchiveSchema,
    ]);
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
    bus = new EventBus(db);
    queueRepo = new QueueRepository(db, bus, { validateRig: () => true });
    viewProjector = new ViewProjector(db, bus);
    streamStore = new StreamStore(db, bus);
    const rigRepo = new RigRepository(db);
    const fleetCli = new MissionControlFleetCliCapability({ db, eventBus: bus, rigRepo });
    readLayer = new MissionControlReadLayer({
      db,
      queueRepo,
      viewProjector,
      streamStore,
      fleetCliCapability: fleetCli,
      // V0.3.1 slice 05 kernel-rig-as-default — the ReadLayer's
      // defaultOperatorSession is now injected from the resolved
      // workspace.operator_seat_name setting (rather than a hardcoded
      // constant). Existing fixtures use "human-operator@kernel" as the
      // destinationSession; preserve that here so the fixture data
      // and the my-queue routing align. Production startup.ts injects
      // the SettingsStore-resolved value.
      defaultOperatorSession: "human-operator@kernel",
    });
  });

  afterEach(() => db.close());

  it("readView returns a result for all 7 views (no throw, structurally valid)", async () => {
    for (const viewName of MISSION_CONTROL_VIEWS) {
      const result = await readLayer.readView(viewName);
      expect(result.viewName).toBe(viewName);
      expect(Array.isArray(result.rows)).toBe(true);
      expect(typeof result.meta.rowCount).toBe("number");
    }
  });

  it("9-FIELD CONTENT MODEL: every row across every view exposes all 9 fields", async () => {
    // Seed varied content so every view has at least one row.
    await queueRepo.create({
      sourceSession: "src@rig",
      destinationSession: "human-operator@kernel",
      body: "needs human approval",
      tier: "human-gate",
      summary: "test summary (FR-4 human-routed fixture)",
      evidenceRef: "proof/test-evidence.md",
    });
    await queueRepo.create({
      sourceSession: "src@rig",
      destinationSession: "agent@rig",
      body: "agent task",
      priority: "high",
    });
    streamStore.emit({
      streamItemId: "stream-1",
      sourceSession: "discovery@rig",
      body: "observation",
    });

    const fields: Array<keyof CompactStatusRow> = [
      "rigOrMissionName",
      "currentPhase",
      "state",
      "nextAction",
      "pendingHumanDecision",
      "readCost",
      "lastUpdate",
      "confidenceFreshness",
      "evidenceLink",
    ];

    for (const viewName of MISSION_CONTROL_VIEWS) {
      const result = await readLayer.readView(viewName);
      for (const row of result.rows) {
        for (const field of fields) {
          expect(field in row).toBe(true);
        }
      }
    }
  });

  it("my-queue filters to operator's human-gate items only", async () => {
    await queueRepo.create({
      sourceSession: "src@rig",
      destinationSession: "human-operator@kernel",
      body: "for the operator",
      tier: "human-gate",
      summary: "test summary (FR-4 human-routed fixture)",
      evidenceRef: "proof/test-evidence.md",
    });
    await queueRepo.create({
      sourceSession: "src@rig",
      destinationSession: "agent@rig",
      body: "not human-gate",
    });
    await queueRepo.create({
      sourceSession: "src@rig",
      destinationSession: "human-operator@kernel",
      summary: "test summary (FR-4 human-routed fixture)",
      evidenceRef: "proof/test-evidence.md",
      body: "non-human-gate from operator",
    });
    const result = await readLayer.readView("my-queue");
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]?.rigOrMissionName).toBe("human-operator@kernel");
  });

  it("qitem-backed rows preserve the queue body for phone human-gate decisions", async () => {
    await queueRepo.create({
      sourceSession: "src@rig",
      destinationSession: "human-operator@kernel",
      body: "Approve the release candidate after checking the phone notification path.",
      tier: "human-gate",
      summary: "test summary (FR-4 human-routed fixture)",
      evidenceRef: "proof/test-evidence.md",
    });

    const result = await readLayer.readView("my-queue");
    const row = result.rows[0] as Record<string, unknown>;
    expect(row.qitemBody).toBe("Approve the release candidate after checking the phone notification path.");
    expect(row.qitemSummary).toContain("Approve the release candidate");
  });

  it("recent-ships caps at 10", async () => {
    for (let i = 0; i < 15; i++) {
      const created = await queueRepo.create({
        sourceSession: "src@rig",
        destinationSession: "agent@rig",
        body: `ship ${i}`,
      });
      queueRepo.update({
        qitemId: created.qitemId,
        actorSession: "agent@rig",
        state: "done",
        closureReason: "no-follow-on",
      });
    }
    const result = await readLayer.readView("recent-ships");
    expect(result.rows).toHaveLength(10);
  });

  it.each(["my-queue", "human-gate"] as const)("%s shows a human gate older than 50 newer active items", async (view) => {
    const gate = await queueRepo.create({
      sourceSession: "src@rig",
      destinationSession: "human-operator@kernel",
      body: "an old approval",
      tier: "human-gate",
      summary: "test summary (FR-4 human-routed fixture)",
      evidenceRef: "proof/test-evidence.md",
    });
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run("2026-01-01T00:00:00.000Z", gate.qitemId);
    for (let i = 0; i < 50; i++) {
      await queueRepo.create({ sourceSession: "src@rig", destinationSession: "human-operator@kernel", body: `newer task ${i}`,
        summary: "test summary (FR-4 human-routed fixture)", evidenceRef: "proof/test-evidence.md" });
    }
    const result = await readLayer.readView(view);
    expect(result.rows.map((row) => (row as Record<string, unknown>).qitemBody)).toEqual(["an old approval"]);
  });

  it("recent-ships shows an item closed most recently, however long ago it was created", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 41; i++) {
      const created = await queueRepo.create({ sourceSession: "src@rig", destinationSession: "agent@rig", body: `ship ${i}` });
      queueRepo.update({ qitemId: created.qitemId, actorSession: "agent@rig", state: "done", closureReason: "no-follow-on" });
      ids.push(created.qitemId);
    }
    // ship 0 was created first and closed last; every other item was created and closed in order.
    const stamp = (i: number) => `2026-01-01T00:${String(i).padStart(2, "0")}:00.000Z`;
    ids.forEach((id, i) => db.prepare("UPDATE queue_items SET ts_created = ?, ts_updated = ? WHERE qitem_id = ?")
      .run(stamp(i), i === 0 ? "2026-01-02T00:00:00.000Z" : stamp(i), id));
    const result = await readLayer.readView("recent-ships");
    expect((result.rows[0] as Record<string, unknown>).qitemBody).toBe("ship 0");
    expect(result.rows).toHaveLength(10);
  });

  it("active-work sorts priority-first (critical > high > routine > background)", async () => {
    await queueRepo.create({ sourceSession: "s@r", destinationSession: "d@r", body: "x", priority: "routine" });
    await queueRepo.create({ sourceSession: "s@r", destinationSession: "d@r", body: "x", priority: "critical" });
    await queueRepo.create({ sourceSession: "s@r", destinationSession: "d@r", body: "x", priority: "high" });
    const result = await readLayer.readView("active-work");
    expect(result.rows[0]?.confidenceFreshness).toBe("critical");
    expect(result.rows[1]?.confidenceFreshness).toBe("high");
    expect(result.rows[2]?.confidenceFreshness).toBe("routine");
  });

  it("recent-observations reads from stream_items (PL-004 Phase A daemon-backed source)", async () => {
    streamStore.emit({
      streamItemId: "stream-1",
      sourceSession: "discovery@rig",
      body: "observation 1",
      hintType: "feature-request",
    });
    streamStore.emit({
      streamItemId: "stream-2",
      sourceSession: "discovery@rig",
      body: "observation 2",
    });
    const result = await readLayer.readView("recent-observations");
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]?.rigOrMissionName).toBe("discovery@rig");
  });

  it("recent-observations returns the newest bounded page when item count exceeds limit (#489)", async () => {
    // RECENT_OBSERVATIONS_LIMIT is 50. Emit 60 items.
    for (let i = 1; i <= 60; i++) {
      streamStore.emit({
        streamItemId: `stream-${String(i).padStart(3, "0")}`,
        sourceSession: `discovery-${i}@rig`,
        body: `observation ${i}`,
        tsEmitted: new Date(Date.now() + i * 1000).toISOString(),
      });
    }
    const result = await readLayer.readView("recent-observations");
    expect(result.rows).toHaveLength(50);
    // The items returned should be the latest 50 (items 11 to 60)
    // Preserving chronological order (direction: "latest" reverses the DESC query)
    expect(result.rows[0]?.rawSourceRef).toBe("stream-011");
    expect(result.rows[0]?.rigOrMissionName).toBe("discovery-11@rig");
    expect(result.rows[49]?.rawSourceRef).toBe("stream-060");
    expect(result.rows[49]?.rigOrMissionName).toBe("discovery-60@rig");
  });

  it("fleet view reports unobserved CLI capabilities without claiming stale versions", async () => {
    const result = await readLayer.readView("fleet");
    expect(result.viewName).toBe("fleet");
    expect(typeof result.meta.rowCount).toBe("number");
    expect(result.rows[0]?.confidenceFreshness).toBe("unknown");
    expect(result.meta.rigsRunningStaleCli).toBe(0);
    expect(result.meta.rigsWithUnknownCliCapabilities).toBe(1);
    expect(result.meta.degradedFields).toBeUndefined();
  });
});
