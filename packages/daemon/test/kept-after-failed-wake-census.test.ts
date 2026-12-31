import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { EventBus } from "../src/domain/event-bus.js";
import { nodesRoutes } from "../src/routes/sessions.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

// The launch route's own process census, for a reaped seat whose tmux server can't be reached: a shared census already in
// flight may have begun before the stop recorded its server, so it can lack that server; the route reads one begun now.
const census = vi.hoisted(() => ({
  // The shared read in flight: it began earlier and doesn't list the server.
  shared: vi.fn(async () => ({ rows: [], permissionHiddenPids: [] as number[] })),
  // A census begun now: the server the stop recorded ($7|4242|1700000000) still runs.
  now: vi.fn(async () => ({ rows: [{ pid: 4242, ppid: 1, pgid: 4242, tpgid: -1, executableName: "tmux: server",
    startedAt: "Mon Nov 13 22:13:20 2023", command: "tmux" }], permissionHiddenPids: [] as number[] })),
}));
vi.mock("../src/domain/process-table.js", async (original) => ({
  ...(await original<typeof import("../src/domain/process-table.js")>()),
  readProcessTableCensus: census.shared,
  readProcessTableCensusNow: census.now,
}));

const SEAT = "worker@team";
let db: Database.Database;
beforeEach(() => {
  db = cloneAllMigrationsTestDb();
  const bus = new EventBus(db);
  db.prepare("INSERT INTO rigs (id, name) VALUES ('rig', 'team')").run();
  db.prepare("INSERT INTO nodes (id,rig_id,logical_id,runtime,cwd) VALUES ('worker','rig','work.worker','claude-code','/tmp')").run();
  db.prepare("INSERT INTO sessions (id,node_id,session_name,status,intentionally_stopped,origin,resume_token,resume_type,created_at) VALUES ('session-worker','worker',?,'exited',1,'launched','conv-1','claude_id','2026-11-29T00:00:00Z')").run(SEAT);
  db.prepare("INSERT INTO bindings (id,node_id,attachment_type,tmux_session,tmux_pane) VALUES ('binding-worker','worker','tmux',?,'%1')").run(SEAT);
  db.transaction(() => bus.persistWithinTransaction({ type: "session.stopped", rigId: "rig", nodeId: "worker", sessionName: SEAT,
    sessionId: "session-worker", reason: "idle_reap", operator: "daemon:seat-reaper", standbyPane: "$7|4242|1700000000|%1" } as never))();
});
afterEach(() => db.close());

it("8: a shared census in flight without the server doesn't count as its end: the route reads one begun now, and the resume stays", async () => {
  const launches: Array<Record<string, unknown>> = [];
  const order: string[] = [];
  census.now.mockImplementationOnce(async () => { order.push("census"); return { rows: [{ pid: 4242, ppid: 1, pgid: 4242, tpgid: -1,
    executableName: "tmux: server", startedAt: "Mon Nov 13 22:13:20 2023", command: "tmux" }], permissionHiddenPids: [] }; });
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("rigRepo" as never, { db, getRig: () => ({ rig: { id: "rig", name: "team" }, nodes: [{ id: "worker", logicalId: "work.worker", podId: "pod-work" }] }) } as never);
    c.set("tmuxAdapter" as never, { deliveryGuard: { lifecycle: async <T>(_ids: string[], fn: () => Promise<T>) => { order.push("lease"); const r = await fn(); order.push("released"); return r; } },
      probeSession: async () => ({ state: "transport_unavailable", cause: "no server running on /tmp/tmux-1/default" }) } as never);
    c.set("restoreOrchestrator" as never, { launchSingleNode: vi.fn(async (_rig: string, logicalId: string, opts: Record<string, unknown>) => {
      launches.push(opts);
      return { ok: true, launched: [{ nodeId: "worker", logicalId, status: "resumed" }], alreadyRunning: [], failedTargets: [], unmatchedIds: [] };
    }) } as never);
    c.set("podInstantiator" as never, { launchFirstMaterializedNode: async () => undefined } as never);
    await next();
  });
  app.route("/api/rigs/:rigId/nodes", nodesRoutes);
  const response = await app.request("/api/rigs/rig/nodes/work.worker/launch", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  expect(response.status).toBe(201);
  expect(launches).toHaveLength(1);
  expect(launches[0]).toMatchObject({ standby: expect.objectContaining({ nodeId: "worker" }) });
  expect(census.shared).not.toHaveBeenCalled();
  expect(order).toEqual(["lease", "census", "released"]);   // begun inside the lease
});

it("8b: a fresh census that fails stays unknown: the resume stays", async () => {
  census.now.mockImplementationOnce(async () => { throw new Error("process table unreadable"); });
  const launches: Array<Record<string, unknown>> = [];
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("rigRepo" as never, { db, getRig: () => ({ rig: { id: "rig", name: "team" }, nodes: [{ id: "worker", logicalId: "work.worker", podId: "pod-work" }] }) } as never);
    c.set("tmuxAdapter" as never, { deliveryGuard: { lifecycle: async <T>(_ids: string[], fn: () => Promise<T>) => fn() },
      probeSession: async () => ({ state: "transport_unavailable", cause: "no server running" }) } as never);
    c.set("restoreOrchestrator" as never, { launchSingleNode: vi.fn(async (_rig: string, logicalId: string, opts: Record<string, unknown>) => {
      launches.push(opts);
      return { ok: true, launched: [{ nodeId: "worker", logicalId, status: "resumed" }], alreadyRunning: [], failedTargets: [], unmatchedIds: [] };
    }) } as never);
    c.set("podInstantiator" as never, { launchFirstMaterializedNode: async () => undefined } as never);
    await next();
  });
  app.route("/api/rigs/:rigId/nodes", nodesRoutes);
  await app.request("/api/rigs/rig/nodes/work.worker/launch", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  expect(launches[0]).toMatchObject({ standby: expect.objectContaining({ nodeId: "worker" }) });
});
