import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { getNodeInventory } from "../src/domain/node-inventory.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

const databases: Database.Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function countPreparedSql(db: Database.Database, fn: () => void): string[] {
  const original = db.prepare;
  const sqls: string[] = [];
  db.prepare = function (sql: string) {
    sqls.push(sql);
    return original.call(this, sql);
  } as typeof db.prepare;
  try {
    fn();
  } finally {
    db.prepare = original;
  }
  return sqls;
}

describe("issue #4060: history-bounded reads and bulk nodes endpoint", () => {
  it("AgentActivityStore caches source-ordered and provider-failure reads by latest event seq and invalidates on new events", () => {
    const db = createDb();
    databases.push(db);
    migrate(db, ALL_MIGRATIONS);
    const eventBus = new EventBus(db);

    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'rig-one')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('node-1', 'rig-1', 'dev.one', 'claude-code')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('sess-1', 'node-1', 'rig-one--dev-one', 'running')").run();

    let liveGeneration = "gen-1";
    const store = new AgentActivityStore({
      db,
      eventBus,
      now: () => new Date("2026-12-01T12:00:00.000Z"),
      resolveOccupantGeneration: () => liveGeneration,
      isRegisteredOccupantGeneration: () => true,
      isOccupantContinuedByAdoption: () => false,
    });

    // Seed a history of 500 agent.activity events.
    const insert = db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES ('rig-1', 'node-1', 'agent.activity', ?)");
    db.transaction(() => {
      for (let i = 0; i < 499; i++) {
        const ts = new Date(Date.UTC(2026, 11, 1, 10, 0, i)).toISOString();
        insert.run(JSON.stringify({
          sessionName: "rig-one--dev-one",
          activity: {
            state: "running",
            rawEvent: "PreToolUse",
            evidenceSource: "runtime_hook",
            eventAt: ts,
            generation: "gen-1",
            sourceSequence: i,
          },
        }));
      }
      insert.run(JSON.stringify({
        sessionName: "rig-one--dev-one",
        activity: {
          runtime: "claude-code",
          state: "unknown",
          reason: "provider_auth_error",
          rawEvent: "StopFailure",
          rawSubtype: "authentication_failed",
          evidenceSource: "runtime_hook",
          eventAt: "2026-12-01T11:59:50.000Z",
          generation: "gen-1",
          sourceSequence: 500,
        },
      }));
    })();

    // Cold read populates cache.
    const first = store.getLatestForNode({ nodeId: "node-1", sessionName: "rig-one--dev-one", order: "source" });
    expect(first?.rawEvent).toBe("StopFailure");
    const firstFailure = store.latestUnsupersededProviderFailure({ nodeId: "node-1", sessionName: "rig-one--dev-one" });
    expect(firstFailure?.reason).toBe("provider_auth_error");

    // Subsequent polls only run the O(1) maxSeq check + occupant checks, never the 200-row json_extract window.
    const warmSqls = countPreparedSql(db, () => {
      const second = store.getLatestForNode({ nodeId: "node-1", sessionName: "rig-one--dev-one", order: "source" });
      expect(second?.rawEvent).toBe("StopFailure");
      const secondFailure = store.latestUnsupersededProviderFailure({ nodeId: "node-1", sessionName: "rig-one--dev-one" });
      expect(secondFailure?.reason).toBe("provider_auth_error");
    });
    expect(warmSqls.some((sql) => sql.includes("json_extract"))).toBe(false);

    // Occupant changes are still evaluated fresh even on cache hit.
    liveGeneration = "gen-2";
    expect(store.latestUnsupersededProviderFailure({ nodeId: "node-1", sessionName: "rig-one--dev-one" })).toBeNull();
    liveGeneration = "gen-1";

    // Recording a new hook event invalidates the cache immediately.
    const recorded = store.recordHookEvent({
      runtime: "claude-code",
      nodeId: "node-1",
      sessionName: "rig-one--dev-one",
      hookEvent: "UserPromptSubmit",
      occurredAt: "2026-12-01T11:59:55.000Z",
      generation: "gen-1",
    });
    expect(recorded.ok).toBe(true);
    const afterRecord = store.getLatestForNode({ nodeId: "node-1", sessionName: "rig-one--dev-one", order: "source" });
    expect(afterRecord?.state).toBe("running");
    expect(store.latestUnsupersededProviderFailure({ nodeId: "node-1", sessionName: "rig-one--dev-one" })).toBeNull();
  });

  it("getNodeInventory caches schema flags across polls", () => {
    const db = createDb();
    databases.push(db);
    migrate(db, ALL_MIGRATIONS);

    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'rig-one')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('node-1', 'rig-1', 'dev.one', 'claude-code')").run();
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES ('rig-1', NULL, 'restore.subset_completed', ?)")
      .run(JSON.stringify({ result: { nodes: [{ nodeId: "node-1", status: "fresh" }] } }));
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES ('rig-1', 'node-1', 'node.startup_challenged', ?)")
      .run(JSON.stringify({ nodeId: "node-1", attemptId: "att-1" }));

    const first = getNodeInventory(db, "rig-1");
    expect(first[0]?.restoreOutcome).toBe("fresh");
    expect(first[0]?.oriented).toBe("missing");

    const warmSqls = countPreparedSql(db, () => {
      const second = getNodeInventory(db, "rig-1");
      expect(second[0]?.restoreOutcome).toBe("fresh");
      expect(second[0]?.oriented).toBe("missing");
    });
    expect(warmSqls.some((sql) => sql.startsWith("PRAGMA table_info"))).toBe(false);
  });

  it("GET /api/rigs/nodes returns bulk per-rig node inventories matching GET /api/rigs/:id/nodes", async () => {
    const db = createFullTestDb();
    databases.push(db);
    const { app, rigRepo } = createTestApp(db);
    const rigA = rigRepo.createRig("rig-a");
    const rigB = rigRepo.createRig("rig-b");
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('n-a', ?, 'dev.a', 'claude-code')").run(rigA.id);
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('n-b', ?, 'dev.b', 'codex')").run(rigB.id);

    const [singleARes, singleBRes, bulkAllRes, bulkFilteredRes] = await Promise.all([
      app.request(`/api/rigs/${rigA.id}/nodes?model=false`),
      app.request(`/api/rigs/${rigB.id}/nodes?model=false`),
      app.request("/api/rigs/nodes?model=false"),
      app.request(`/api/rigs/nodes?ids=${rigB.id}&model=false`),
    ]);

    expect(singleARes.status).toBe(200);
    expect(singleBRes.status).toBe(200);
    expect(bulkAllRes.status).toBe(200);
    expect(bulkFilteredRes.status).toBe(200);

    const singleA = await singleARes.json();
    const singleB = await singleBRes.json();
    const bulkAll = await bulkAllRes.json();
    const bulkFiltered = await bulkFilteredRes.json();

    const stripSampledAt = (nodes: Array<{ agentActivity?: { sampledAt?: string } }>) =>
      nodes.map((n) => ({
        ...n,
        ...(n.agentActivity ? { agentActivity: { ...n.agentActivity, sampledAt: "<ts>" } } : {}),
      }));

    expect({
      rigs: {
        [rigA.id]: stripSampledAt(bulkAll.rigs[rigA.id]),
        [rigB.id]: stripSampledAt(bulkAll.rigs[rigB.id]),
      },
    }).toEqual({
      rigs: {
        [rigA.id]: stripSampledAt(singleA),
        [rigB.id]: stripSampledAt(singleB),
      },
    });
    expect(stripSampledAt(bulkFiltered.rigs[rigB.id])).toEqual(stripSampledAt(singleB));
    expect(Object.keys(bulkFiltered.rigs)).toEqual([rigB.id]);
  });
});
