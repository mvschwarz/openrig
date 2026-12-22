import { describe, it, expect, vi } from "vitest";
import { createFullTestDb, createTestApp, mockTmuxAdapter } from "./helpers/test-app.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { createApp } from "../src/server.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { Pane, bash, claude, claudePane, timing } from "./fixtures/runtime-exit-pane.js";

describe("POST /api/down route", () => {
  // R1: missing rigId -> 400
  it("returns 400 when rigId is missing", async () => {
    const { app } = createTestApp(createFullTestDb());
    const res = await app.request("/api/down", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/rigId/);
  });

  // R2: nonexistent rig -> 404
  it("returns 404 for nonexistent rig", async () => {
    const { app } = createTestApp(createFullTestDb());
    const res = await app.request("/api/down", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: "nonexistent-rig" }),
    });
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toMatch(/not found/i);
  });

  // R3: --delete blocked by kill failure -> 409
  it("returns 409 when delete is blocked by kill failures", async () => {
    const tmux = mockTmuxAdapter();
    (tmux.killSession as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: false, message: "kill failed" });
    const db = createFullTestDb();
    const { app, rigRepo, sessionRegistry } = createTestApp(db, { tmux });

    const rig = rigRepo.createRig("test-rig");
    const node = rigRepo.addNode(rig.id, "n1");
    const session = sessionRegistry.registerSession(node.id, "r01-dev1");
    sessionRegistry.updateStatus(session.id, "running");

    const res = await app.request("/api/down", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: rig.id, delete: true }),
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.deleteBlocked).toBe(true);
    expect(body.deleted).toBe(false);
  });

  // R4: same-db-handle invariant
  it("throws if teardownOrchestrator uses a different db", () => {
    const db1 = createFullTestDb();
    const { app: _ignore, ...testApp1 } = createTestApp(db1);

    // Build a valid RigTeardownOrchestrator on a separate db
    const db2 = createFullTestDb();
    const { teardownOrchestrator: foreignTeardown } = createTestApp(db2);

    expect(() => {
      createApp({
        ...testApp1,
        teardownOrchestrator: foreignTeardown,
      });
    }).toThrow(/teardownOrchestrator must share the same db handle/);
  });

  // R5: internal delete failure -> 500 (via route catch, not TeardownResult)
  it("returns 500 for internal delete failure (not 409)", async () => {
    const tmux = mockTmuxAdapter();
    const db = createFullTestDb();
    const { app, rigRepo, sessionRegistry } = createTestApp(db, { tmux });

    const rig = rigRepo.createRig("test-rig-2");
    const node = rigRepo.addNode(rig.id, "n1");
    const session = sessionRegistry.registerSession(node.id, "r01-dev1");
    sessionRegistry.updateStatus(session.id, "running");

    // Kill succeeds but deleteRig throws (internal failure during atomicDelete)
    const origDelete = rigRepo.deleteRig.bind(rigRepo);
    rigRepo.deleteRig = () => { throw new Error("disk full"); };

    const res = await app.request("/api/down", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: rig.id, delete: true }),
    });
    expect(res.status).toBe(500);
    const body = await res.json();
    // Route returns TeardownResult when orchestrator catches internally
    // but this path propagates via the non-alreadyStopped branch's try-catch
    expect(body.deleted).toBe(false);
    expect(body.deleteBlocked).toBe(false);

    rigRepo.deleteRig = origDelete;
  });

  // R6: --delete + snapshot failure + successful delete -> 200
  it("returns 200 when delete succeeds despite snapshot warnings", async () => {
    const tmux = mockTmuxAdapter();
    const db = createFullTestDb();
    const { app, rigRepo, sessionRegistry, snapshotCapture } = createTestApp(db, { tmux });

    const rig = rigRepo.createRig("test-rig-3");
    const node = rigRepo.addNode(rig.id, "n1");
    const session = sessionRegistry.registerSession(node.id, "r01-dev1");
    sessionRegistry.updateStatus(session.id, "running");

    // Sabotage snapshot to produce an error
    const origCapture = snapshotCapture.captureSnapshot.bind(snapshotCapture);
    snapshotCapture.captureSnapshot = () => { throw new Error("snapshot disk full"); };

    const res = await app.request("/api/down", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: rig.id, delete: true, snapshot: true }),
    });
    // Snapshot failure → errors[], but delete still succeeds → 200
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.deleted).toBe(true);
    expect(body.errors.length).toBeGreaterThan(0);

    snapshotCapture.captureSnapshot = origCapture;
  });

  // NS-T06: auto-snapshot on down
  it("auto-snapshots before teardown (auto-pre-down)", async () => {
    const db = createFullTestDb();
    const { app, rigRepo, sessionRegistry } = createTestApp(db);
    const rig = rigRepo.createRig("auto-snap-rig");
    const node = rigRepo.addNode(rig.id, "impl", { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, "r01-impl");
    sessionRegistry.updateStatus(session.id, "running");

    const res = await app.request("/api/down", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: rig.id }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    // Auto-snapshot should have been created
    expect(body.snapshotId).toBeTruthy();
    // Verify snapshot kind
    const snap = db.prepare("SELECT kind FROM snapshots WHERE id = ?").get(body.snapshotId) as { kind: string } | undefined;
    expect(snap?.kind).toBe("auto-pre-down");
    db.close();
  });

  // NS-T06: down response includes rig name for handoff
  it("response includes rigName for post-command handoff", async () => {
    const db = createFullTestDb();
    const { app, rigRepo, sessionRegistry } = createTestApp(db);
    const rig = rigRepo.createRig("handoff-test");
    const node = rigRepo.addNode(rig.id, "impl");
    const session = sessionRegistry.registerSession(node.id, "r01-impl");
    sessionRegistry.updateStatus(session.id, "running");

    const res = await app.request("/api/down", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: rig.id }),
    });
    const body = await res.json();
    expect(body.rigName).toBe("handoff-test");
    db.close();
  });

  // #3901: the response says how each agent ended before its terminal closed; --force closes the terminals at once.
  function downApp(pane: Pane, kill: { ok: boolean; message?: string } = { ok: true }) {
    pane.session = "dev@exit-rig";
    const base = mockTmuxAdapter();
    const tmux = { ...base, ...pane.tmux(),
      getSessionEnv: vi.fn(async () => node.id),
      killSession: vi.fn(async () => { pane.effects.push("kill-session"); return kill.ok ? { ok: true } : { ok: false, code: "unknown", message: kill.message }; }) } as unknown as TmuxAdapter;
    const db = createFullTestDb();
    const testApp = createTestApp(db, { tmux });
    const rig = testApp.rigRepo.createRig("exit-rig");
    const node = testApp.rigRepo.addNode(rig.id, "dev", { runtime: "claude-code" });
    const session = testApp.sessionRegistry.registerSession(node.id, "dev@exit-rig");
    testApp.sessionRegistry.updateStatus(session.id, "running");
    testApp.sessionRegistry.updateBinding(node.id, { tmuxSession: "dev@exit-rig", tmuxPane: "%1" });
    const teardownOrchestrator = new RigTeardownOrchestrator({ db, rigRepo: testApp.rigRepo, sessionRegistry: testApp.sessionRegistry,
      tmuxAdapter: tmux, snapshotCapture: testApp.snapshotCapture, eventBus: testApp.eventBus, listProcesses: pane.list, runtimeExitTiming: timing });
    const app = createApp({ ...testApp, teardownOrchestrator } as never);
    return { app, rig, db };
  }

  // X-F3: the JSON says what the exit step saw; a terminal that wasn't stopped is the stop's own error.
  it("an agent whose end wasn't seen, in a terminal whose stop fails: unverified in runtimeExits, and the failure in errors", async () => {
    // An agent the shell holds stopped in the background can't be identified as the pane's agent.
    const pane = new Pane([bash(100), { ...claude(), tpgid: 100 }]);
    const { app, rig, db } = downApp(pane, { ok: false, message: "tmux refused" });
    const res = await app.request("/api/down", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ rigId: rig.id }) });
    const body = await res.json();
    expect(body.runtimeExits).toEqual([{ session: "dev@exit-rig", path: "unverified",
      detail: "Claude Code couldn't be identified in the pane, so it wasn't sent its own exit." }]);
    expect(body).toMatchObject({ sessionsKilled: 0, errors: ["Kill failed for session 'dev@exit-rig': tmux refused"] });
    db.close();
  });

  it.each([false, true])("reports each agent's own exit before the terminals close (force=%s)", async (force) => {
    const pane = claudePane();
    pane.session = "dev@exit-rig";
    const base = mockTmuxAdapter();
    const tmux = { ...base, ...pane.tmux(),
      getSessionEnv: vi.fn(async () => node.id),
      killSession: vi.fn(async () => { pane.effects.push("kill-session"); return { ok: true }; }) } as unknown as TmuxAdapter;
    const db = createFullTestDb();
    const testApp = createTestApp(db, { tmux });
    const rig = testApp.rigRepo.createRig("exit-rig");
    const node = testApp.rigRepo.addNode(rig.id, "dev", { runtime: "claude-code" });
    const session = testApp.sessionRegistry.registerSession(node.id, "dev@exit-rig");
    testApp.sessionRegistry.updateStatus(session.id, "running");
    testApp.sessionRegistry.updateBinding(node.id, { tmuxSession: "dev@exit-rig", tmuxPane: "%1" });
    const teardownOrchestrator = new RigTeardownOrchestrator({ db, rigRepo: testApp.rigRepo, sessionRegistry: testApp.sessionRegistry,
      tmuxAdapter: tmux, snapshotCapture: testApp.snapshotCapture, eventBus: testApp.eventBus, listProcesses: pane.list, runtimeExitTiming: timing });
    const app = createApp({ ...testApp, teardownOrchestrator } as never);

    const res = await app.request("/api/down", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: rig.id, ...(force ? { force: true } : {}) }) });
    expect(res.status).toBe(200);
    const body = await res.json();
    if (force) {
      expect(body.runtimeExits).toBeUndefined();
      expect(pane.effects).toEqual(["kill-session"]);
    } else {
      expect(body.runtimeExits).toEqual([{ session: "dev@exit-rig", path: "graceful", detail: expect.stringMatching(/^Claude Code exited on TERM in /) }]);
      expect(pane.effects).toEqual(["TERM 200", "kill-session"]);
    }
  });
});

describe("#2319 — rig down records who asked, beside the acting component", () => {
  function rigWithOneLiveSeat(db: ReturnType<typeof createFullTestDb>, testApp: ReturnType<typeof createTestApp>) {
    const rig = testApp.rigRepo.createRig("requester-rig");
    const node = testApp.rigRepo.addNode(rig.id, "impl");
    const session = testApp.sessionRegistry.registerSession(node.id, "r01-impl");
    testApp.sessionRegistry.updateStatus(session.id, "running");
    return { rig, node, session };
  }

  const stoppedEvent = (db: ReturnType<typeof createFullTestDb>, sessionId: string): Record<string, unknown> => {
    const row = db.prepare(
      "SELECT payload FROM events WHERE type='session.stopped' AND json_extract(payload, '$.sessionId') = ? ORDER BY seq DESC LIMIT 1",
    ).get(sessionId) as { payload: string } | undefined;
    return row ? JSON.parse(row.payload) : {};
  };

  it("records the transport sender in the result and in the session.stopped payload, beside operator/reason", async () => {
    const db = createFullTestDb();
    const testApp = createTestApp(db);
    const { rig, session } = rigWithOneLiveSeat(db, testApp);
    const res = await testApp.app.request("/api/down", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "ops@ctrl" },
      body: JSON.stringify({ rigId: rig.id }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.requestedBy).toBe("ops@ctrl");
    expect(stoppedEvent(db, session.id)).toMatchObject({
      operator: "rig-teardown",
      reason: "rig_down",
      requestedBy: "ops@ctrl",
    });
    db.close();
  });

  it("records plainly that no requester was given, and the down still proceeds", async () => {
    const db = createFullTestDb();
    const testApp = createTestApp(db);
    const { rig, session } = rigWithOneLiveSeat(db, testApp);
    const res = await testApp.app.request("/api/down", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: rig.id }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.requestedBy).toBe(null);
    expect(body.sessionsKilled).toBe(1);
    expect(stoppedEvent(db, session.id)).toMatchObject({ operator: "rig-teardown", requestedBy: null });
    db.close();
  });

  it("drops a daemon-prefixed sender claim instead of recording it as a requester", async () => {
    const db = createFullTestDb();
    const testApp = createTestApp(db);
    const { rig } = rigWithOneLiveSeat(db, testApp);
    const res = await testApp.app.request("/api/down", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "daemon:seat-reaper" },
      body: JSON.stringify({ rigId: rig.id }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.requestedBy).toBe(null);
    db.close();
  });
});
