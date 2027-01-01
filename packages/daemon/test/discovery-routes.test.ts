import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createTestApp } from "./helpers/test-app.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";


function getEvents(database: Database.Database): Array<{ type: string; payload: string }> {
  return database.prepare("SELECT type, payload FROM events ORDER BY seq").all() as Array<{ type: string; payload: string }>;
}

describe("Discovery API routes", () => {
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;
  let app: ReturnType<typeof createTestApp>["app"];

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    setup = createTestApp(db);
    app = setup.app;
  });

  afterEach(() => { db.close(); });

  function seedDiscovery(tmuxSession: string = "organic", tmuxPane: string = "%0") {
    db.prepare(
      "INSERT INTO discovered_sessions (id, tmux_session, tmux_pane, runtime_hint, confidence) VALUES (?, ?, ?, ?, ?)"
    ).run(`ds-${tmuxSession}-${tmuxPane}`, tmuxSession, tmuxPane, "claude-code", "high");
    return `ds-${tmuxSession}-${tmuxPane}`;
  }

  function seedRig() {
    const rig = setup.rigRepo.createRig("test-rig");
    return rig;
  }

  it.each(["bind", "adopt-node", "adopt-pod"])("reports a pending rename as a conflict through %s", async mode => {
    const rig = seedRig();
    const node = setup.rigRepo.addNode(rig.id, "dev.new", { runtime: "claude-code" });
    db.prepare("INSERT INTO pods(id,rig_id,namespace,label) VALUES ('pending-pod',?,'ops','Ops')").run(rig.id);
    const id = seedDiscovery("dev-new@test-rig");
    db.prepare(`INSERT INTO seat_renames(rename_id,node_id,from_logical_id,to_logical_id,from_session,to_session,request_json,result_json,path_moves_pending)
      VALUES ('rename-route',?,'dev.old','dev.new','dev-old@test-rig','dev-new@test-rig',?,'{"moves":[]}',1)`)
      .run(node.id, JSON.stringify({ reason: "new role", actor: "owner@test-rig" }));
    const body = mode === "bind" ? { rigId: rig.id, logicalId: "dev.new" } : { rigId: rig.id, target: mode === "adopt-node"
      ? { kind: "node", logicalId: "dev.new" } : { kind: "pod", podId: "pending-pod", podNamespace: "ops", memberName: "imported" } };
    const res = await app.request(`/api/discovery/${id}/${mode === "bind" ? "bind" : "adopt"}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    expect(res.status, await res.clone().text()).toBe(409);
    expect(await res.json()).toMatchObject({ code: "rename_committed_moves_pending", error: expect.stringMatching(/rename-route.*rig seat rename/s) });
    expect(setup.rigRepo.getRig(rig.id)?.nodes).toHaveLength(1);
  });

  // T1: POST /scan returns discovered sessions
  it("POST /api/discovery/scan returns sessions", async () => {
    // Scanner will find nothing (mock adapter returns empty), but route should work
    const res = await app.request("/api/discovery/scan", { method: "POST" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.sessions)).toBe(true);
  });

  // T1b: POST /scan with scanner failure -> 500 with structured error
  it("POST /api/discovery/scan with scanner failure returns 500 with error", async () => {
    // Override scanner to throw
    (setup.tmuxScanner as unknown as { scan: unknown }).scan = async () => {
      throw new Error("tmux boom");
    };

    const res = await app.request("/api/discovery/scan", { method: "POST" });
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toContain("tmux boom");
  });

  // T2: GET /discovery lists with status filter
  it("GET /api/discovery?status=active lists active sessions", async () => {
    seedDiscovery("s1", "%0");
    seedDiscovery("s2", "%0");

    const res = await app.request("/api/discovery?status=active");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveLength(2);
  });

  it("GET /api/discovery filters by runtime hint and minimum confidence", async () => {
    db.prepare(
      "INSERT INTO discovered_sessions (id, tmux_session, tmux_pane, runtime_hint, confidence) VALUES (?, ?, ?, ?, ?)"
    ).run("ds-claude", "claude-team", "%0", "claude-code", "high");
    db.prepare(
      "INSERT INTO discovered_sessions (id, tmux_session, tmux_pane, runtime_hint, confidence) VALUES (?, ?, ?, ?, ?)"
    ).run("ds-codex", "codex-team", "%0", "codex", "medium");
    db.prepare(
      "INSERT INTO discovered_sessions (id, tmux_session, tmux_pane, runtime_hint, confidence) VALUES (?, ?, ?, ?, ?)"
    ).run("ds-shell", "shell", "%0", "terminal", "high");
    db.prepare(
      "INSERT INTO discovered_sessions (id, tmux_session, tmux_pane, runtime_hint, confidence) VALUES (?, ?, ?, ?, ?)"
    ).run("ds-weak", "weak", "%0", "claude-code", "low");

    const res = await app.request("/api/discovery?status=active&runtimeHint=claude-code,codex&minConfidence=medium");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.map((row: { id: string }) => row.id)).toEqual(["ds-claude", "ds-codex"]);
  });

  // T3: GET /:id returns detail
  it("GET /api/discovery/:id returns session detail", async () => {
    const id = seedDiscovery();

    const res = await app.request(`/api/discovery/${id}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.id).toBe(id);
    expect(body.runtimeHint).toBe("claude-code");
  });

  // T4: POST /:id/bind success -> 201 (bind to existing node)
  it("POST /api/discovery/:id/bind attaches to existing node", async () => {
    const id = seedDiscovery();
    const rig = seedRig();
    setup.rigRepo.addNode(rig.id, "orch.lead", { runtime: "claude-code", cwd: "/workspace" });

    const res = await app.request(`/api/discovery/${id}/bind`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: rig.id, logicalId: "orch.lead" }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.nodeId).toBeTruthy();
  });

  it("POST /api/discovery/:id/bind binds into an existing managed node", async () => {
    const id = seedDiscovery();
    const rig = seedRig();
    setup.rigRepo.addNode(rig.id, "orch.lead", { runtime: "claude-code", cwd: "/workspace" });

    const res = await app.request(`/api/discovery/${id}/bind`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: rig.id, logicalId: "orch.lead" }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.nodeId).toBeTruthy();
  });

  it("POST /api/discovery/:id/adopt binds into an existing managed node target", async () => {
    const id = seedDiscovery();
    const rig = seedRig();
    setup.rigRepo.addNode(rig.id, "orch.lead", { runtime: "claude-code", cwd: "/workspace" });

    const res = await app.request(`/api/discovery/${id}/adopt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        rigId: rig.id,
        target: { kind: "node", logicalId: "orch.lead" },
      }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.action).toBe("bind");
    expect(body.logicalId).toBe("orch.lead");
  });

  it("POST /api/discovery/:id/adopt creates a new node inside a pod target and binds it", async () => {
    const id = seedDiscovery("research-scout", "%2");
    const rig = seedRig();
    db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run("pod-research", rig.id, "research", "Research");
    setup.rigRepo.addNode(rig.id, "research.mapper", { runtime: "claude-code", podId: "pod-research" });

    const res = await app.request(`/api/discovery/${id}/adopt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        rigId: rig.id,
        target: { kind: "pod", podId: "pod-research", podNamespace: "research", memberName: "scout" },
      }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.action).toBe("create_and_bind");
    expect(body.logicalId).toBe("research.scout");

    const claimedNode = setup.rigRepo.getRig(rig.id)?.nodes.find((node) => node.logicalId === "research.scout");
    expect(claimedNode?.podId).toBe("pod-research");
    expect(claimedNode?.binding?.tmuxSession).toBe("research-scout");
  });

  // T5a: Bind nonexistent discovery -> 404
  it("bind nonexistent discovery returns 404", async () => {
    const rig = seedRig();
    setup.rigRepo.addNode(rig.id, "orch.lead", { runtime: "claude-code" });
    const res = await app.request("/api/discovery/nonexistent/bind", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: rig.id, logicalId: "orch.lead" }),
    });
    expect(res.status).toBe(404);
  });

  // T5b: Bind into nonexistent rig -> 404
  it("bind into nonexistent rig returns 404", async () => {
    const id = seedDiscovery();
    const res = await app.request(`/api/discovery/${id}/bind`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: "nonexistent-rig", logicalId: "some-node" }),
    });
    expect(res.status).toBe(404);
  });

  // T5c: Missing rigId -> 400
  it("claim with missing rigId returns 400", async () => {
    const id = seedDiscovery();
    const res = await app.request(`/api/discovery/${id}/bind`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });

  it("bind with missing logicalId returns 400", async () => {
    const id = seedDiscovery();
    const rig = seedRig();
    const res = await app.request(`/api/discovery/${id}/bind`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: rig.id }),
    });
    expect(res.status).toBe(400);
  });

  // T6a: Already bound -> 409
  it("bind already-bound session returns 409", async () => {
    const id = seedDiscovery();
    const rig = seedRig();
    setup.rigRepo.addNode(rig.id, "node-a", { runtime: "claude-code" });
    setup.rigRepo.addNode(rig.id, "node-b", { runtime: "claude-code" });

    // Bind once
    await app.request(`/api/discovery/${id}/bind`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: rig.id, logicalId: "node-a" }),
    });

    // Bind same discovery again -> session is already claimed
    const res = await app.request(`/api/discovery/${id}/bind`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: rig.id, logicalId: "node-b" }),
    });
    expect(res.status).toBe(409);
  });

  // T6b: Bind to already-bound node -> 409
  it("bind to already-bound node returns 409", async () => {
    const id1 = seedDiscovery("s1", "%0");
    const id2 = seedDiscovery("s2", "%0");
    const rig = seedRig();
    setup.rigRepo.addNode(rig.id, "dev", { runtime: "claude-code" });

    // Bind first session to dev
    await app.request(`/api/discovery/${id1}/bind`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: rig.id, logicalId: "dev" }),
    });

    // Bind second session to same node -> 409 (already bound)
    const res = await app.request(`/api/discovery/${id2}/bind`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: rig.id, logicalId: "dev" }),
    });
    expect(res.status).toBe(409);
  });

  // T7: createDaemon wires discovery (GET /discovery -> 200)
  it("createDaemon wires discovery routes", async () => {
    db.close();
    const { createDaemon } = await import("../src/startup.js");
    const { app: daemonApp, db: daemonDb } = await createDaemon({ dbPath: ":memory:" });

    try {
      const res = await daemonApp.request("/api/discovery");
      expect(res.status).toBe(200);
    } finally {
      daemonDb.close();
    }
  });

  // T11: Same-db-handle assertion for discovery deps (via createApp import)
  it("createApp rejects mismatched discoveryRepo db handle", async () => {
    const db2 = createAllMigrationsTestDb();

    const { createApp } = await import("../src/server.js");
    const { DiscoveryRepository } = await import("../src/domain/discovery-repository.js");

    // Build good deps from existing test app, then swap discoveryRepo with wrong db
    const goodSetup = createTestApp(db);
    const mismatchedRepo = new DiscoveryRepository(db2);

    expect(() => {
      createApp({ ...goodSetup, discoveryRepo: mismatchedRepo });
    }).toThrow(/discoveryRepo.*same db handle/);

    db2.close();
  });

  // T12a: POST /scan -> session.discovered event via route
  it("POST /scan emits session.discovered event through route/coordinator", async () => {
    // Override the mock scanner to return a pane
    (setup.tmuxScanner as unknown as { scan: unknown }).scan = async () => ({
      panes: [{ tmuxSession: "organic", tmuxWindow: "0", tmuxPane: "%0", pid: 1234, cwd: "/tmp", activeCommand: "claude" }],
      scannedAt: new Date().toISOString(),
    });

    await app.request("/api/discovery/scan", { method: "POST" });

    const events = getEvents(db).filter((e) => e.type === "session.discovered");
    expect(events).toHaveLength(1);
    const payload = JSON.parse(events[0]!.payload);
    expect(payload.tmuxSession).toBe("organic");
  });

  // T12b: POST /scan (rescan after disappear) -> session.vanished via route
  it("POST /scan emits session.vanished when session disappears", async () => {
    // First scan: session present
    (setup.tmuxScanner as unknown as { scan: unknown }).scan = async () => ({
      panes: [{ tmuxSession: "ephemeral", tmuxWindow: "0", tmuxPane: "%5", pid: 999, cwd: "/tmp", activeCommand: "bash" }],
      scannedAt: new Date().toISOString(),
    });
    await app.request("/api/discovery/scan", { method: "POST" });

    // Second scan: session gone
    (setup.tmuxScanner as unknown as { scan: unknown }).scan = async () => ({
      panes: [],
      scannedAt: new Date().toISOString(),
    });
    await app.request("/api/discovery/scan", { method: "POST" });

    const events = getEvents(db).filter((e) => e.type === "session.vanished");
    expect(events).toHaveLength(1);
    const payload = JSON.parse(events[0]!.payload);
    expect(payload.tmuxSession).toBe("ephemeral");
  });

  // T12c: POST /:id/bind -> node.claimed event
  it("POST /:id/bind emits node.claimed event", async () => {
    const id = seedDiscovery();
    const rig = seedRig();
    setup.rigRepo.addNode(rig.id, "orch.lead", { runtime: "claude-code" });

    await app.request(`/api/discovery/${id}/bind`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: rig.id, logicalId: "orch.lead" }),
    });

    const events = getEvents(db).filter((e) => e.type === "node.claimed");
    expect(events).toHaveLength(1);
    const payload = JSON.parse(events[0]!.payload);
    expect(payload.rigId).toBe(rig.id);
  });

  // T13: POST /:id/bind sets @rigged_* tmux metadata through the async HTTP path
  it("POST /:id/bind sets tmux metadata on the adopted session", async () => {
    const id = seedDiscovery("claimed-target", "%0");
    const rig = seedRig();
    setup.rigRepo.addNode(rig.id, "orch.lead", { runtime: "claude-code" });

    const res = await app.request(`/api/discovery/${id}/bind`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: rig.id, logicalId: "orch.lead" }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.ok).toBe(true);

    const setOpt = setup.tmuxAdapter.setSessionOption as ReturnType<typeof import("vitest").vi.fn>;
    expect(setOpt).toHaveBeenCalled();
    const calls = setOpt.mock.calls as [string, string, string][];
    // All metadata writes target the discovered tmux session
    for (const call of calls) {
      expect(call[0]).toBe("claimed-target");
    }
    const metaMap = new Map(calls.map((c: [string, string, string]) => [c[1], c[2]]));
    expect(metaMap.get("@rigged_node_id")).toBe(body.nodeId);
    expect(metaMap.get("@rigged_session_name")).toBe("claimed-target");
    expect(metaMap.get("@rigged_rig_id")).toBe(rig.id);
    expect(metaMap.get("@rigged_rig_name")).toBe("test-rig");
    expect(metaMap.get("@rigged_logical_id")).toBe("orch.lead");
  });
});
