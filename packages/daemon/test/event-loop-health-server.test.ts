import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { performance } from "node:perf_hooks";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { EventLoopMonitor, HEALTHZ_RESPONSIVENESS_BUDGET_MS } from "../src/domain/event-loop-monitor.js";
import { RouteTimingRecorder } from "../src/domain/route-timing-recorder.js";
import { TerminalServerReachability } from "../src/domain/terminal-server-reachability.js";

function seedRigWithNodes(db: Database.Database, name: string, nodeCount: number): string {
  const rigId = `rig-${name}`;
  db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(rigId, name);
  for (let i = 0; i < nodeCount; i++) {
    const nodeId = `node-${rigId}-${i}`;
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES (?, ?, ?)").run(nodeId, rigId, `seat-${i}`);
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(`sess-${nodeId}`, nodeId, `tmux-${nodeId}`, "running", new Date().toISOString().replace("T", " ").slice(0, 19));
  }
  return rigId;
}

describe("OPR.0.4.3.21 — /healthz enrichment", () => {
  it("does not report startup ready before native lifecycle control is available", async () => {
    const db = createFullTestDb();
    let ready = false;
    const { app } = createTestApp(db, { appDeps: { startupReady: () => ready } });
    try {
      const pending = await app.request("/healthz");
      expect(pending.status).toBe(503);
      expect(await pending.json()).toEqual({ status: "starting", pid: process.pid });
      ready = true;
      expect((await app.request("/healthz")).status).toBe(200);
    } finally { db.close(); }
  });

  it("reports missing-pane background work as unknown without changing daemon health", async () => {
    const db = createFullTestDb();
    const backgroundWork = [{ nodeId: "n1", rigId: "rig1", sessionName: "worker@rig", state: "unknown", reason: "pane_pid_gone", observedAt: "2026-11-19T00:00:00.000Z", processes: [{ pid: 42, startedAt: "2026-11-18T00:00:00Z", command: "/usr/bin/node --token=private-token" }] }];
    const { app } = createTestApp(db, { appDeps: { seatIdentityReconciler: { backgroundWorkUnknown: () => backgroundWork } as never } });
    const body = await (await app.request("/healthz")).json() as Record<string, unknown>;
    expect(body.status).toBe("ok");
    expect(body.backgroundWork).toEqual([{ ...backgroundWork[0], processes: [{ pid: 42, startedAt: "2026-11-18T00:00:00Z", command: "node" }] }]);
    db.close();
  });

  it("keeps health readable when background-work diagnostics fail", async () => {
    const db = createFullTestDb();
    const { app } = createTestApp(db, { appDeps: { seatIdentityReconciler: {
      backgroundWorkUnknown: () => { throw new Error("database unavailable"); },
    } as never } });
    const body = await (await app.request("/healthz")).json() as Record<string, unknown>;
    expect(body).toMatchObject({ status: "ok", backgroundWorkUnavailable: true });
    expect(body).not.toHaveProperty("backgroundWork");
    db.close();
  });

  it.each([false, true])("keeps planned and bound addresses separate on /healthz (monitor: %s)", async (monitored) => {
    const db = createFullTestDb();
    const monitor = monitored ? new EventLoopMonitor() : undefined;
    const bindPlan = { mode: "default" as const, hosts: ["127.0.0.1", "192.0.2.12"], tailscaleDetected: true };
    const listeners = [{ address: "127.0.0.1", port: 7433 }];
    const { app } = createTestApp(db, { eventLoopMonitor: monitor, appDeps: { bindPlan, boundListeners: () => listeners } });
    try {
      expect(await (await app.request("/healthz")).json()).toMatchObject({ bind: bindPlan, listeners });
      listeners.push({ address: "192.0.2.12", port: 7433 });
      expect(await (await app.request("/healthz")).json()).toMatchObject({ bind: bindPlan, listeners });
    } finally {
      monitor?.stop();
      db.close();
    }
  });

  it("reports process identity without requiring the event-loop monitor", async () => {
    const db = createFullTestDb();
    const { app } = createTestApp(db);
    const res = await app.request("/healthz");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", pid: process.pid, euid: process.geteuid?.() });
    db.close();
  });

  it("#3315 keeps status ok and adds the terminals it reaches, apart from the daemon being up", async () => {
    const db = createFullTestDb();
    const terminalReachability = new TerminalServerReachability();
    terminalReachability.observe("/tmp/openrig-3315.sock", { reachable: false, cause: "no server running on /tmp/openrig-3315.sock" });
    const { app } = createTestApp(db, { terminalReachability });
    const body = await (await app.request("/healthz")).json() as Record<string, unknown>;
    expect(body.status).toBe("ok");
    expect(body.terminals).toMatchObject({ state: "degraded",
      servers: [{ socket: "/tmp/openrig-3315.sock", state: "unreachable", cause: "no server running on /tmp/openrig-3315.sock" }] });
    terminalReachability.stop();
    db.close();
  });

  it("surfaces event-loop evidence + route timings when the monitor is wired", async () => {
    const db = createFullTestDb();
    const monitor = new EventLoopMonitor();
    const routeTimingRecorder = new RouteTimingRecorder();
    const { app } = createTestApp(db, { eventLoopMonitor: monitor, routeTimingRecorder });

    const res = await app.request("/healthz");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      pid: number;
      euid: number;
      eventLoop: { lagMeanMs: number; lagP99Ms: number; utilization: number; lastTickAgeMs: number; healthy: boolean };
      routeTimings: Record<string, unknown>;
    };
    expect(body.status).toBe("ok");
    expect(body.pid).toBe(process.pid);
    expect(body.euid).toBe(process.geteuid?.());
    expect(typeof body.eventLoop.lagMeanMs).toBe("number");
    expect(typeof body.eventLoop.lastTickAgeMs).toBe("number");
    expect(typeof body.eventLoop.healthy).toBe("boolean");
    expect(body.routeTimings).toBeTypeOf("object");

    monitor.stop();
    db.close();
  });
});

// #4342 — `eventLoop.recent` on /healthz, driven by injected clocks (only setInterval is faked, so the monitor cannot
// tick for real during a case). The window is 600_000 ms, written as a literal.
describe("#4342 — /healthz eventLoop.recent", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] }); });
  afterEach(() => { vi.useRealTimers(); });

  function drivenMonitor() {
    const clock = { mono: 0, active: 0, idle: 0 };
    const monitor = new EventLoopMonitor({
      autoStart: false,
      now: () => clock.mono,
      monotonicNow: () => clock.mono,
      eventLoopUtilization: () => ({ active: clock.active, idle: clock.idle }),
    });
    const tick = (ms: number, busyMs = 0) => {
      clock.mono += ms;
      clock.active += busyMs;
      clock.idle += ms - busyMs;
      monitor.recordTick();
    };
    return { clock, monitor, tick };
  }

  type Body = { eventLoop: Record<string, unknown> & { recent: Record<string, unknown> } };
  const read = async (app: { request: (path: string) => Response | Promise<Response> }) =>
    (await (await app.request("/healthz")).json()) as Body;

  it("names the window and what was seen, beside the unchanged old fields", async () => {
    const db = createFullTestDb();
    const { monitor, tick } = drivenMonitor();
    monitor.start();
    for (let i = 0; i < 40; i++) tick(250, 100);
    const { app } = createTestApp(db, { eventLoopMonitor: monitor });

    const body = await read(app);
    expect(body.eventLoop.recent).toEqual({
      windowMs: 600_000, ageMs: 10_000, observedMs: 10_000, warmingUp: true, maxGapMs: 250, utilization: 0.4,
    });
    for (const key of ["lagMeanMs", "lagP99Ms", "utilization", "lastTickAgeMs", "healthy"]) {
      expect(body.eventLoop).toHaveProperty(key);
    }
    monitor.stop();
    db.close();
  });

  it("answers two polls alike and consumes nothing between them", async () => {
    const db = createFullTestDb();
    const { monitor, tick } = drivenMonitor();
    monitor.start();
    for (let i = 0; i < 8; i++) tick(250, 25);
    const { app } = createTestApp(db, { eventLoopMonitor: monitor });

    const first = await read(app);
    const second = await read(app);
    expect(second.eventLoop.recent).toEqual(first.eventLoop.recent);
    tick(250, 25);
    const third = await read(app);
    expect(third.eventLoop.recent).toMatchObject({ observedMs: 2_250, maxGapMs: 250 });
    monitor.stop();
    db.close();
  });

  it("reports no data as null, never as a quiet window", async () => {
    const db = createFullTestDb();
    const { monitor } = drivenMonitor();
    monitor.start();
    const { app } = createTestApp(db, { eventLoopMonitor: monitor });

    const body = await read(app);
    expect(body.eventLoop.recent).toEqual({
      windowMs: 600_000, ageMs: 0, observedMs: 0, warmingUp: true, maxGapMs: null, utilization: null,
    });
    monitor.stop();
    db.close();
  });
});

describe("OPR.0.4.3.21 — backend stress proof (the gate)", () => {
  it(
    "keeps /healthz within the proven responsiveness budget under topology route load, and captures route + event-loop evidence",
    async () => {
      const db = createFullTestDb();
      const monitor = new EventLoopMonitor();
      const routeTimingRecorder = new RouteTimingRecorder();
      const { app } = createTestApp(db, { eventLoopMonitor: monitor, routeTimingRecorder });

      const rigIds: string[] = [];
      for (let r = 0; r < 6; r++) rigIds.push(seedRigWithNodes(db, `stress-${r}`, 4));

      // Fire a broad load across the expensive topology surfaces + repeatedly
      // probe /healthz. Assert EVERY healthz probe answered within the proven
      // budget while the hot paths were being hammered.
      const ROUNDS = 15;
      const healthLatenciesMs: number[] = [];
      for (let round = 0; round < ROUNDS; round++) {
        const load: Promise<unknown>[] = [];
        for (const rigId of rigIds) {
          load.push(app.request("/api/rigs/summary"));
          load.push(app.request(`/api/rigs/${rigId}/graph`));
          load.push(app.request(`/api/rigs/${rigId}/nodes`));
          load.push(app.request("/api/ps"));
        }
        const t0 = performance.now();
        const healthRes = await app.request("/healthz");
        healthLatenciesMs.push(performance.now() - t0);
        expect(healthRes.status).toBe(200);
        await Promise.all(load);
      }

      // /healthz stayed responsive within the PROVEN threshold throughout.
      const worst = Math.max(...healthLatenciesMs);
      expect(worst).toBeLessThan(HEALTHZ_RESPONSIVENESS_BUDGET_MS);

      // Event-loop evidence is captured and the loop was NOT starved by the load.
      const finalHealth = (await app.request("/healthz")).clone();
      const body = (await finalHealth.json()) as {
        eventLoop: { healthy: boolean };
        routeTimings: Record<string, { lastMs: number; maxMs: number; count: number }>;
      };
      expect(body.eventLoop.healthy).toBe(true);

      // Route-duration evidence was captured for the expensive routes the proof drove.
      const labels = Object.keys(body.routeTimings);
      expect(labels).toContain("GET /api/ps");
      expect(labels).toContain("GET /api/rigs/summary");
      expect(labels).toContain("GET /api/rigs/:id/graph");
      expect(labels).toContain("GET /api/rigs/:id/nodes");
      expect(body.routeTimings["GET /api/ps"]!.count).toBeGreaterThan(0);

      monitor.stop();
      db.close();
    },
  );
});
