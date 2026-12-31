import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { buildExecutionView } from "../src/domain/execution-view.js";
import { getNodeInventory } from "../src/domain/node-inventory.js";
import { DIAGNOSTIC_ATTEMPT_HEADER, RequestPhaseObserver } from "../src/domain/request-phase-observer.js";
import { rigsRoutes } from "../src/routes/rigs.js";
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
  it("AgentActivityStore reuses source-ordered and provider-failure windows and invalidates on new events", () => {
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

    // Subsequent polls validate the bounded index window and occupant, without reading the payload window again.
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
      // A turn that went on ends the failure (a prompt alone doesn't: providerRecovery).
      hookEvent: "PreToolUse",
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
    // Main added turn results after this route was extracted; both views must retain them.
    expect(bulkAll.rigs[rigA.id][0].turnResults).toMatchObject({ state: "no-sample" });
    expect(bulkAll.rigs[rigB.id][0].turnResults).toMatchObject({ state: "no-sample" });
  });

  it("AgentActivityStore keeps empty sessionName distinct from null in the window memo in both read orders", () => {
    const db = createDb();
    databases.push(db);
    migrate(db, ALL_MIGRATIONS);
    const eventBus = new EventBus(db);

    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'rig-one')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('node-1', 'rig-1', 'dev.one', 'claude-code')").run();
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES ('rig-1', 'node-1', 'agent.activity', ?)")
      .run(JSON.stringify({
        sessionName: "rig-one--dev-one",
        activity: {
          state: "running",
          rawEvent: "PreToolUse",
          evidenceSource: "runtime_hook",
          eventAt: "2026-12-01T11:59:50.000Z",
          sourceSequence: 1,
        },
      }));

    const store = new AgentActivityStore({
      db,
      eventBus,
      now: () => new Date("2026-12-01T12:00:00.000Z"),
    });

    // Order 1: "" first, then null
    expect(store.getLatestForNode({ nodeId: "node-1", sessionName: "", order: "source" })).toBeNull();
    expect(store.getLatestForNode({ nodeId: "node-1", sessionName: null, order: "source" })?.rawEvent).toBe("PreToolUse");

    // Order 2: null first, then "" on a fresh node/event
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('node-2', 'rig-1', 'dev.two', 'claude-code')").run();
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES ('rig-1', 'node-2', 'agent.activity', ?)")
      .run(JSON.stringify({
        sessionName: "rig-one--dev-two",
        activity: {
          state: "running",
          rawEvent: "PostToolUse",
          evidenceSource: "runtime_hook",
          eventAt: "2026-12-01T11:59:51.000Z",
          sourceSequence: 1,
        },
      }));

    expect(store.getLatestForNode({ nodeId: "node-2", sessionName: null, order: "source" })?.rawEvent).toBe("PostToolUse");
    expect(store.getLatestForNode({ nodeId: "node-2", sessionName: "", order: "source" })).toBeNull();
  });

  it("GET /api/rigs/nodes reads assigned work once per bulk request and enforces ids selection rules", async () => {
    const db = createFullTestDb();
    databases.push(db);
    const { app, rigRepo } = createTestApp(db);
    const rigA = rigRepo.createRig("rig-a");
    const rigB = rigRepo.createRig("rig-b");
    const rigEmpty = rigRepo.createRig("rig-empty");
    const rigArchived = rigRepo.createRig("rig-archived");
    rigRepo.archiveRig(rigArchived.id);

    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('n-a', ?, 'dev.a', 'claude-code')").run(rigA.id);
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('n-b', ?, 'dev.b', 'codex')").run(rigB.id);

    // Count queue_items aggregate queries across a 3-rig bulk request: readAssignedWorkBySession must run only once.
    const originalPrepare = db.prepare.bind(db);
    let assignedWorkScans = 0;
    db.prepare = ((sql: string) => {
      if (sql.includes("FROM queue_items") && sql.includes("GROUP BY destination_session")) {
        assignedWorkScans++;
      }
      return originalPrepare(sql);
    }) as typeof db.prepare;

    let allBody: { rigs: Record<string, unknown[]> };
    try {
      const res = await app.request("/api/rigs/nodes?model=false");
      expect(res.status).toBe(200);
      allBody = await res.json() as { rigs: Record<string, unknown[]> };
    } finally {
      db.prepare = originalPrepare;
    }
    expect(assignedWorkScans).toBe(1);

    // Default excludes archived, includes existing empty rig as [].
    expect(Object.keys(allBody.rigs).sort()).toEqual([rigA.id, rigB.id, rigEmpty.id].sort());
    expect(allBody.rigs[rigEmpty.id]).toEqual([]);

    // ?ids= (empty) selects all non-archived rigs.
    const emptyIdsRes = await app.request("/api/rigs/nodes?ids=&model=false");
    expect(emptyIdsRes.status).toBe(200);
    expect(Object.keys(((await emptyIdsRes.json()) as { rigs: Record<string, unknown[]> }).rigs).sort())
      .toEqual([rigA.id, rigB.id, rigEmpty.id].sort());

    // ?includeArchived=true includes archived rigs when ids is omitted.
    const archivedRes = await app.request("/api/rigs/nodes?includeArchived=true&model=false");
    expect(archivedRes.status).toBe(200);
    expect(Object.keys(((await archivedRes.json()) as { rigs: Record<string, unknown[]> }).rigs).sort())
      .toEqual([rigA.id, rigB.id, rigEmpty.id, rigArchived.id].sort());

    // ?ids=, selects none.
    const commaRes = await app.request("/api/rigs/nodes?ids=,&model=false");
    expect(commaRes.status).toBe(200);
    expect(await commaRes.json()).toEqual({ rigs: {} });

    // ?ids= handles duplicates, omits unknown ids, keeps existing empty rig as [], and allows explicit archived rig ids.
    const mixedRes = await app.request(
      `/api/rigs/nodes?ids=${rigA.id},${rigA.id},unknown-rig,${rigEmpty.id},${rigArchived.id}&model=false`,
    );
    expect(mixedRes.status).toBe(200);
    const mixedBody = await mixedRes.json() as { rigs: Record<string, unknown[]> };
    expect(Object.keys(mixedBody.rigs)).toEqual([rigA.id, rigEmpty.id, rigArchived.id]);
    expect(mixedBody.rigs[rigEmpty.id]).toEqual([]);
    expect(mixedBody.rigs[rigArchived.id]).toEqual([]);
  });

  it("GET /api/rigs/nodes is covered by RequestPhaseObserver diagnostics", async () => {
    const db = createFullTestDb();
    databases.push(db);
    const { rigRepo, sessionRegistry } = createTestApp(db);
    rigRepo.createRig("rig-diag");
    const records: Array<{ route?: string; phase?: string; attemptId?: string }> = [];
    const observer = new RequestPhaseObserver({
      recordDiagnostic: (entry: Record<string, unknown>) => {
        records.push(entry as { route?: string; phase?: string; attemptId?: string });
        return true;
      },
    } as never);
    const token = "11111111-1111-4111-8111-111111111111";
    const req = Object.assign(new EventEmitter(), {
      method: "GET",
      url: "/api/rigs/nodes?model=false",
      rawHeaders: [DIAGNOSTIC_ATTEMPT_HEADER, token],
    });
    const res = Object.assign(new EventEmitter(), {
      statusCode: 200,
      headersSent: true,
      writableFinished: true,
    });
    observer.observeRequest(req as never, res as never);

    const app = new Hono();
    app.use("*", observer.middleware());
    app.use("*", async (c, next) => {
      c.set("rigRepo" as never, rigRepo);
      c.set("sessionRegistry" as never, sessionRegistry);
      await next();
    });
    app.route("/api/rigs", rigsRoutes);

    const response = await app.request("/api/rigs/nodes?model=false", {
      headers: { [DIAGNOSTIC_ATTEMPT_HEADER]: token },
    }, { incoming: req } as never);
    expect(response.status).toBe(200);
    res.emit("finish");
    res.emit("close");

    const traced = records.filter((r) => r.attemptId === token);
    expect(traced.length).toBeGreaterThan(0);
    expect(traced.every((r) => r.route === "rigs_nodes")).toBe(true);
    expect(traced.map((r) => r.phase)).toEqual(
      expect.arrayContaining(["node_arrival", "hono_enter", "handler_enter", "sql_begin", "sql_end", "handler_exit", "hono_exit", "response_finish", "response_close"]),
    );
    observer.close();
  });

  it.each([["Q4", 1], ["Q2", 2]] as const)("buildExecutionView stops at %s setImmediate yield when opts.signal aborts", async (_phase, abortOnYield) => {
    const db = createDb();
    databases.push(db);
    migrate(db, ALL_MIGRATIONS);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "exec-yield-abort-"));
    try {
      const missionsRoot = path.join(tmp, "missions");
      const mission = "m-abort";
      for (const id of ["s1"]) {
        const dir = path.join(missionsRoot, mission, "slices", id);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "SPEC.md"), `---\nslice_id: ${id}\ndepends_on: []\n---\n\nbody\n`);
      }

      // Exactly one slice: Q4 yields once, then Q2 yields once. Neither abort can hit a second Q4 iteration.
      {
        const controller = new AbortController();
        let nowMs = 0;
        const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => {
          nowMs += 10;
          return nowMs;
        });
        const origSetImmediate = globalThis.setImmediate;
        let yields = 0;
        const siSpy = vi.spyOn(globalThis, "setImmediate").mockImplementation(((cb: (...args: unknown[]) => void, ...args: unknown[]) => {
          yields++;
          if (yields === abortOnYield) controller.abort();
          return origSetImmediate(cb, ...args);
        }) as typeof setImmediate);

        try {
          await expect(buildExecutionView({
            db,
            slicesRoot: () => missionsRoot,
            rigsRoot: () => path.join(tmp, "rigs"),
          }, { mission, signal: controller.signal })).rejects.toThrow(/abort/i);
          expect(yields).toBe(abortOnYield);
        } finally {
          siSpy.mockRestore();
          nowSpy.mockRestore();
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
