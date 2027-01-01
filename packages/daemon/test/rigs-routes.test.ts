import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Hono } from "hono";
import type Database from "better-sqlite3";
import type { RigRepository } from "../src/domain/rig-repository.js";
import type { SessionRegistry } from "../src/domain/session-registry.js";
import type { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import type { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import type { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { SeatIdentityStore } from "../src/domain/seat-identity-store.js";

function insertStartupContextRow(db: Database.Database, nodeId: string) {
  db.prepare(
    "INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)"
  ).run(nodeId, "[]", "[]", "[]", "claude-code");
}

describe("Rig CRUD routes", () => {
  let db: Database.Database;
  let app: Hono;
  let repo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let snapshotRepo: SnapshotRepository;
  let snapshotCapture: SnapshotCapture;
  let restoreOrchestrator: RestoreOrchestrator;

  beforeEach(() => {
    db = createFullTestDb();
    const setup = createTestApp(db);
    app = setup.app;
    repo = setup.rigRepo;
    sessionRegistry = setup.sessionRegistry;
    snapshotRepo = setup.snapshotRepo;
    snapshotCapture = setup.snapshotCapture;
    restoreOrchestrator = setup.restoreOrchestrator;
  });

  afterEach(() => {
    db.close();
  });

  it("POST /api/rigs -> 201 + created rig with id and name", async () => {
    const res = await app.request("/api/rigs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "test-rig" }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.id).toBeDefined();
    expect(body.name).toBe("test-rig");
  });

  it("GET /api/rigs -> list of rigs", async () => {
    repo.createRig("rig-a");
    repo.createRig("rig-b");

    const res = await app.request("/api/rigs");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveLength(2);
    expect(body[0].name).toBeDefined();
  });

  it("GET /api/rigs excludes archived rigs unless requested", async () => {
    const archived = repo.createRig("old-rig");
    const active = repo.createRig("active-rig");
    repo.archiveRig(archived.id);
    expect((await (await app.request("/api/rigs")).json()).map((rig: { id: string }) => rig.id)).toEqual([active.id]);
    expect((await (await app.request("/api/rigs?includeArchived=true")).json()).map((rig: { id: string }) => rig.id))
      .toEqual([archived.id, active.id]);
  });

  it("GET /api/rigs/:id -> full graph with nodes, edges, bindings", async () => {
    const rig = repo.createRig("test-rig");
    const n1 = repo.addNode(rig.id, "orchestrator", { role: "orchestrator" });
    const n2 = repo.addNode(rig.id, "worker", { role: "worker" });
    repo.addEdge(rig.id, n1.id, n2.id, "delegates_to");

    const res = await app.request(`/api/rigs/${rig.id}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.rig.name).toBe("test-rig");
    expect(body.nodes).toHaveLength(2);
    expect(body.edges).toHaveLength(1);
    expect(body.edges[0].kind).toBe("delegates_to");
  });

  it("GET /api/rigs/:id -> names the representative: the one delegates_to root, at its session", async () => {
    const rig = repo.createRig("led-rig");
    const lead = repo.addNode(rig.id, "orch.lead", { role: "orchestrator" });
    const worker = repo.addNode(rig.id, "dev.impl", { role: "worker" });
    repo.addEdge(rig.id, lead.id, worker.id, "delegates_to");
    const representative = async () => ((await (await app.request(`/api/rigs/${rig.id}`)).json()) as { representative: string | null }).representative;

    // A root with no session has no seat to reach.
    expect(await representative()).toBeNull();
    sessionRegistry.registerSession(lead.id, "orch-lead@led-rig");
    expect(await representative()).toBe("orch-lead@led-rig");

    // Two roots is no single representative.
    const other = repo.addNode(rig.id, "qa.lead", { role: "orchestrator" });
    repo.addEdge(rig.id, other.id, worker.id, "delegates_to");
    expect(await representative()).toBeNull();
  });

  it("GET /api/rigs/:id -> unbound nodes have binding: null (not omitted)", async () => {
    const rig = repo.createRig("test-rig");
    repo.addNode(rig.id, "worker", { role: "worker" });

    const res = await app.request(`/api/rigs/${rig.id}`);
    expect(res.status).toBe(200);
    const body = await res.json();

    const worker = body.nodes.find((n: { logicalId: string }) => n.logicalId === "worker");
    expect(worker).toBeDefined();
    expect(worker).toHaveProperty("binding");
    expect(worker.binding).toBeNull();
  });

  it("GET /api/rigs/:id with nonexistent id -> 404", async () => {
    const res = await app.request("/api/rigs/nonexistent");
    expect(res.status).toBe(404);
  });

  it("DELETE /api/rigs/:id -> 204", async () => {
    const rig = repo.createRig("test-rig");

    const res = await app.request(`/api/rigs/${rig.id}`, { method: "DELETE" });
    expect(res.status).toBe(204);
    expect(repo.getRig(rig.id)).toBeNull();
  });

  it("DELETE /api/rigs/:id -> rig.deleted event row in DB", async () => {
    const rig = repo.createRig("test-rig");

    const res = await app.request(`/api/rigs/${rig.id}`, { method: "DELETE" });
    expect(res.status).toBe(204);

    const events = db
      .prepare("SELECT type, payload FROM events WHERE type = 'rig.deleted'")
      .all() as { type: string; payload: string }[];
    expect(events).toHaveLength(1);
    const payload = JSON.parse(events[0]!.payload);
    expect(payload.rigId).toBe(rig.id);
  });

  it("DELETE /api/rigs/:id with nonexistent id -> 204 + no rig.deleted event", async () => {
    const res = await app.request("/api/rigs/nonexistent", { method: "DELETE" });
    expect(res.status).toBe(204);

    const events = db
      .prepare("SELECT * FROM events WHERE type = 'rig.deleted'")
      .all();
    expect(events).toHaveLength(0);
  });

  it("DELETE /api/rigs/:id with sabotaged events -> rig still exists + no event row", async () => {
    const rig = repo.createRig("test-rig");

    // Sabotage events table so event insert fails inside the transaction
    db.exec("DROP TABLE events");
    db.exec(
      "CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, rig_id TEXT, node_id TEXT, type TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), CONSTRAINT force_fail CHECK(length(type) < 1))"
    );

    const res = await app.request(`/api/rigs/${rig.id}`, { method: "DELETE" });
    // Should fail (transaction rolled back)
    expect(res.status).toBe(500);

    // Rig still exists (rollback)
    expect(repo.getRig(rig.id)).not.toBeNull();

    // No partial event row
    const events = db.prepare("SELECT * FROM events").all();
    expect(events).toHaveLength(0);
  });

  it("POST /api/rigs with invalid body -> 400", async () => {
    const res = await app.request("/api/rigs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });

  it("archives a mixed healthy-plus-missing rig without force, as on main", async () => {
    const rig = repo.createRig("mixed-archive");
    const healthy = repo.addNode(rig.id, "dev.healthy", { runtime: "codex" });
    const missing = repo.addNode(rig.id, "dev.missing", { runtime: "codex" });
    const healthySession = sessionRegistry.registerSession(healthy.id, "dev-healthy@mixed-archive");
    const missingSession = sessionRegistry.registerSession(missing.id, "dev-missing@mixed-archive");
    for (const session of [healthySession, missingSession]) sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateBinding(missing.id, {
      tmuxSession: missingSession.sessionName, tmuxPane: "%1", attachmentType: "tmux",
    });
    new SeatIdentityStore(db).upsert({
      nodeId: missing.id,
      sessionName: missingSession.sessionName,
      verdict: "pane_missing",
      evidenceSource: "tmux_session",
      reason: "session_missing",
      evidence: { registeredPane: "%1", observedPid: null, observedCommand: null, matchedLayer: null },
      observedAt: new Date(Date.now() + 1).toISOString(),
    });

    const res = await app.request(`/api/rigs/${rig.id}/archive`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(200);
    expect(repo.getRigSummaries({ archivedOnly: true }).map((entry) => entry.id)).toContain(rig.id);
  });

  it("requires force for a live seat plus stored-detached missing seat", async () => {
    const rig = repo.createRig("stored-detached-archive");
    const healthy = repo.addNode(rig.id, "dev.healthy", { runtime: "codex" });
    const missing = repo.addNode(rig.id, "dev.missing", { runtime: "codex" });
    const healthySession = sessionRegistry.registerSession(healthy.id, "dev-healthy@stored-detached-archive");
    const missingSession = sessionRegistry.registerSession(missing.id, "dev-missing@stored-detached-archive");
    sessionRegistry.updateStatus(healthySession.id, "running");
    sessionRegistry.updateStatus(missingSession.id, "detached");
    sessionRegistry.updateBinding(missing.id, {
      tmuxSession: missingSession.sessionName, tmuxPane: "%1", attachmentType: "tmux",
    });
    new SeatIdentityStore(db).upsert({
      nodeId: missing.id, sessionName: missingSession.sessionName,
      verdict: "pane_missing", evidenceSource: "tmux_session", reason: "session_missing",
      evidence: { registeredPane: "%1", observedPid: null, observedCommand: null, matchedLayer: null },
      observedAt: new Date(Date.now() + 1).toISOString(),
    });

    const archive = (force: boolean) => app.request(`/api/rigs/${rig.id}/archive`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ force }),
    });
    expect((await archive(false)).status).toBe(409);
    expect((await archive(true)).status).toBe(200);
  });

  it("POST /api/rigs/:id/attach-self binds an external_cli agent to an existing node", async () => {
    const rig = repo.createRig("rigged-buildout");
    const node = repo.addNode(rig.id, "orch1.lead", { runtime: "claude-code" });

    const res = await app.request(`/api/rigs/${rig.id}/attach-self`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        logicalId: "orch1.lead",
        displayName: "orch1-lead@rigged-buildout",
        cwd: "/Users/example/code/openrig",
      }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.nodeId).toBe(node.id);
    expect(body.attachmentType).toBe("external_cli");
    expect(body.env.OPENRIG_NODE_ID).toBe(node.id);
    expect(body.env.OPENRIG_SESSION_NAME).toBe("orch1-lead@rigged-buildout");
  });

  it.each(["claude-code", "codex"])("attach-self checks the optional existing-node runtime guard %s", async (runtime) => {
    const rig = repo.createRig("runtime-guard");
    const node = repo.addNode(rig.id, "dev.worker", { runtime: "claude-code" });
    const res = await app.request(`/api/rigs/${rig.id}/attach-self`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ logicalId: "dev.worker", runtime, displayName: "worker@runtime-guard" }),
    });
    if (runtime === "claude-code") {
      expect(res.status).toBe(201);
      expect((await res.json()).nodeId).toBe(node.id);
      expect(sessionRegistry.getBindingForNode(node.id)).toBeTruthy();
    } else {
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("runtime_mismatch");
      expect(sessionRegistry.getBindingForNode(node.id)).toBeFalsy();
    }
  });

  it("POST /api/rigs/:id/attach-self can self-attach a tmux-backed shell without discovery", async () => {
    const rig = repo.createRig("rigged-buildout");
    const node = repo.addNode(rig.id, "dev1.impl2", { runtime: "claude-code" });

    const res = await app.request(`/api/rigs/${rig.id}/attach-self`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        logicalId: "dev1.impl2",
        attachmentType: "tmux",
        tmuxSession: "dev1-impl2@rigged-buildout",
        tmuxWindow: "@12",
        tmuxPane: "%34",
      }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.nodeId).toBe(node.id);
    expect(body.attachmentType).toBe("tmux");
    expect(body.env.OPENRIG_NODE_ID).toBe(node.id);
    expect(body.env.OPENRIG_SESSION_NAME).toBe("dev1-impl2@rigged-buildout");

    const rigAfter = repo.getRig(rig.id);
    const attached = rigAfter?.nodes.find((candidate) => candidate.logicalId === "dev1.impl2");
    expect(attached?.binding?.attachmentType).toBe("tmux");
    expect(attached?.binding?.tmuxSession).toBe("dev1-impl2@rigged-buildout");
    expect(attached?.binding?.tmuxWindow).toBe("@12");
    expect(attached?.binding?.tmuxPane).toBe("%34");
    expect(attached?.binding?.externalSessionName).toBeNull();
  });

  it("POST /api/rigs/:id/attach-self creates a new pod member when podNamespace + memberName are provided", async () => {
    const rig = repo.createRig("rigged-buildout");
    db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run("pod-orch1", rig.id, "orch1", "Orchestrator");

    const res = await app.request(`/api/rigs/${rig.id}/attach-self`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        podNamespace: "orch1",
        memberName: "lead",
        runtime: "claude-code",
        displayName: "orch1-lead@rigged-buildout",
      }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.logicalId).toBe("orch1.lead");

    const rigAfter = repo.getRig(rig.id);
    const node = rigAfter?.nodes.find((candidate) => candidate.logicalId === "orch1.lead");
    expect(node).toBeDefined();
    expect(node?.binding?.attachmentType).toBe("external_cli");
  });

  it("POST /api/rigs/:id/attach-self rejects both logicalId and pod mode together", async () => {
    const rig = repo.createRig("rigged-buildout");

    const res = await app.request(`/api/rigs/${rig.id}/attach-self`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        logicalId: "orch1.lead",
        podNamespace: "orch1",
        memberName: "lead",
        runtime: "claude-code",
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("either logicalId");
  });

  it("attach-self still requires a runtime when creating a pod member", async () => {
    const rig = repo.createRig("missing-pod-runtime");
    db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run("guard-pod", rig.id, "dev", "Dev");
    const res = await app.request(`/api/rigs/${rig.id}/attach-self`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ podNamespace: "dev", memberName: "worker" }),
    });
    expect(res.status).toBe(400);
    expect(repo.getRig(rig.id)?.nodes).toHaveLength(0);
  });

  it("POST /api/rigs/:id/attach-self returns 409 when the target node is already bound", async () => {
    const rig = repo.createRig("rigged-buildout");
    const node = repo.addNode(rig.id, "orch1.lead", { runtime: "claude-code" });
    sessionRegistry.updateBinding(node.id, {
      attachmentType: "tmux",
      tmuxSession: "orch1-lead@rigged-buildout",
    });
    sessionRegistry.registerClaimedSession(node.id, "orch1-lead@rigged-buildout");

    const res = await app.request(`/api/rigs/${rig.id}/attach-self`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        logicalId: "orch1.lead",
        displayName: "orch1-lead@rigged-buildout",
      }),
    });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("already_bound");
  });

  it("attach-self reports an unfinished rename before an existing binding", async () => {
    const rig = repo.createRig("pending-route"), node = repo.addNode(rig.id, "dev.new", { runtime: "claude-code" });
    sessionRegistry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: "dev-new@pending-route" });
    db.prepare(`INSERT INTO seat_renames(rename_id,node_id,from_logical_id,to_logical_id,from_session,to_session,request_json,result_json,path_moves_pending)
      VALUES ('rename-attach-route',?,'dev.old','dev.new','dev-old@pending-route','dev-new@pending-route',?,'{"moves":[]}',1)`)
      .run(node.id, JSON.stringify({ reason: "new role", actor: "owner@pending-route" }));
    const res = await app.request(`/api/rigs/${rig.id}/attach-self`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ logicalId: "dev.new", displayName: "dev-new@pending-route" }) });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "rename_committed_moves_pending", error: expect.stringMatching(/rename-attach-route.*rig seat rename/s) });
  });

  // -- T21: Graph projection endpoint --

  it("GET /api/rigs/:id/graph -> RF JSON with correct node/edge counts", async () => {
    const rig = repo.createRig("r01");
    const n1 = repo.addNode(rig.id, "orchestrator", { role: "orchestrator" });
    const n2 = repo.addNode(rig.id, "worker", { role: "worker" });
    repo.addEdge(rig.id, n1.id, n2.id, "delegates_to");

    const res = await app.request(`/api/rigs/${rig.id}/graph`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.nodes).toHaveLength(2);
    expect(body.edges).toHaveLength(1);
  });

  it("GET /api/rigs/:id/graph -> node.data includes status from session", async () => {
    const rig = repo.createRig("r01");
    const node = repo.addNode(rig.id, "dev1-impl", { role: "worker" });
    // Seed session through the app's injected sessionRegistry
    const session = sessionRegistry.registerSession(node.id, "r01-dev1-impl");
    sessionRegistry.updateStatus(session.id, "running");

    const res = await app.request(`/api/rigs/${rig.id}/graph`);
    const body = await res.json();
    const nodeData = body.nodes.find((n: { data: { logicalId: string } }) => n.data.logicalId === "dev1-impl");
    expect(nodeData.data.status).toBe("running");
  });

  it("GET /api/rigs/:id/graph -> node.data carries the honest assigned-work breakdown", async () => {
    const rig = repo.createRig("r01");
    const node = repo.addNode(rig.id, "dev.impl", { role: "worker" });
    const session = sessionRegistry.registerSession(node.id, "dev-impl@r01");
    sessionRegistry.updateStatus(session.id, "running");
    const ts = "2026-08-28 10:00:00";
    for (const [index, state] of ["pending", "in-progress", "blocked", "done"].entries()) {
      db.prepare(`
        INSERT INTO queue_items
          (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, tier, body)
        VALUES (?, ?, ?, 'op@test', 'dev-impl@r01', ?, 'routine', 'routine', 'body')
      `).run(`q-graph-${index}`, ts, ts, state);
    }

    const res = await app.request(`/api/rigs/${rig.id}/graph`);
    expect(res.status).toBe(200);
    const body = await res.json();
    const data = body.nodes.find((n: { data: { logicalId: string } }) => n.data.logicalId === "dev.impl").data;
    expect(data.hasAssignedWork).toBe(true);
    expect(data.assignedWorkCount).toBe(3);
    expect(data.pendingWorkCount).toBe(1);
    expect(data.inProgressWorkCount).toBe(1);
    expect(data.blockedWorkCount).toBe(1);
  });

  it("GET /api/rigs/:id/graph -> unbound node has binding: null in data", async () => {
    const rig = repo.createRig("r01");
    repo.addNode(rig.id, "worker");

    const res = await app.request(`/api/rigs/${rig.id}/graph`);
    const body = await res.json();
    const nodeData = body.nodes[0];
    expect(nodeData.data).toHaveProperty("binding");
    expect(nodeData.data.binding).toBeNull();
  });

  it("GET /api/rigs/:id/graph -> nodes have type: 'rigNode'", async () => {
    const rig = repo.createRig("r01");
    repo.addNode(rig.id, "worker");

    const res = await app.request(`/api/rigs/${rig.id}/graph`);
    const body = await res.json();
    expect(body.nodes[0].type).toBe("rigNode");
  });

  it("GET /api/rigs/:id/graph -> RF identity: node.id = opaque PK, edge uses PKs", async () => {
    const rig = repo.createRig("r01");
    const n1 = repo.addNode(rig.id, "a");
    const n2 = repo.addNode(rig.id, "b");
    repo.addEdge(rig.id, n1.id, n2.id, "delegates_to");

    const res = await app.request(`/api/rigs/${rig.id}/graph`);
    const body = await res.json();

    expect(body.nodes[0].id).toBe(n1.id);
    expect(body.nodes[1].id).toBe(n2.id);
    expect(body.edges[0].source).toBe(n1.id);
    expect(body.edges[0].target).toBe(n2.id);
  });

  it("GET /api/rigs/:id/graph -> node with no session has status: null", async () => {
    const rig = repo.createRig("r01");
    repo.addNode(rig.id, "worker");

    const res = await app.request(`/api/rigs/${rig.id}/graph`);
    const body = await res.json();
    expect(body.nodes[0].data).toHaveProperty("status");
    expect(body.nodes[0].data.status).toBeNull();
  });

  // #5314: `status` is the stored session status; these two fields say why a seat isn't running.
  describe("GET /api/rigs/:id/graph tells a stopped seat from a lost one", () => {
    const seedRunningSeat = () => {
      const rig = repo.createRig("r01");
      const node = repo.addNode(rig.id, "dev.impl", { runtime: "claude-code" });
      const session = sessionRegistry.registerSession(node.id, "dev-impl@r01");
      sessionRegistry.updateStatus(session.id, "running");
      sessionRegistry.updateBinding(node.id, {
        tmuxSession: session.sessionName, tmuxPane: "%1", attachmentType: "tmux",
      });
      return { rig, node, session };
    };
    const readSeat = async (rigId: string) => {
      const graph = await (await app.request(`/api/rigs/${rigId}/graph`)).json();
      const [inventory] = await (await app.request(`/api/rigs/${rigId}/nodes`)).json();
      return { graph: graph.nodes[0].data, inventory };
    };

    it("a running seat reads running and not stopped", async () => {
      const { rig } = seedRunningSeat();

      const { graph } = await readSeat(rig.id);
      expect(graph).toMatchObject({ status: "running", sessionStatus: "running", intentionallyStopped: false });
    });

    it("a seat stopped with rig down reads intentionallyStopped", async () => {
      const { rig } = seedRunningSeat();
      const down = await app.request("/api/down", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rigId: rig.id }),
      });
      expect(down.status).toBe(200);

      const { graph, inventory } = await readSeat(rig.id);
      expect(graph).toMatchObject({ status: "exited", sessionStatus: "exited", intentionallyStopped: true });
      expect(inventory).toMatchObject({ sessionStatus: "exited", intentionallyStopped: true });
    });

    it("a seat whose tmux session is missing reads detached while its stored status stays running", async () => {
      const { rig, node, session } = seedRunningSeat();
      new SeatIdentityStore(db).upsert({
        nodeId: node.id,
        sessionName: session.sessionName,
        verdict: "pane_missing",
        evidenceSource: "tmux_session",
        reason: "session_missing",
        evidence: { registeredPane: "%1", observedPid: null, observedCommand: null, matchedLayer: null },
        observedAt: new Date(Date.now() + 1).toISOString(),
      });

      const { graph, inventory } = await readSeat(rig.id);
      expect(graph).toMatchObject({ status: "running", sessionStatus: "detached", intentionallyStopped: false });
      expect(inventory).toMatchObject({ sessionStatus: "detached", intentionallyStopped: false });
    });
  });

  it("GET /api/rigs/:id/graph with nonexistent id -> 404", async () => {
    const res = await app.request("/api/rigs/nonexistent/graph");
    expect(res.status).toBe(404);
  });

  // -- UX-T01b: Rig summary endpoint --

  it("summary excludes a planned unlaunched hold until it has assigned work", async () => {
    const rig = repo.createRig("held-summary");
    const running = repo.addNode(rig.id, "dev.worker", { runtime: "codex" });
    const held = repo.addNode(rig.id, "dev.optional", { runtime: "codex" });
    const session = sessionRegistry.registerSession(running.id, "dev-worker@held-summary");
    sessionRegistry.updateStatus(session.id, "running");
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, 'node.held', ?, datetime('now'))")
      .run(rig.id, held.id, JSON.stringify({ reason: "on demand" }));
    const summary = async () => (await (await app.request("/api/rigs/summary")).json())[0];
    expect(await summary()).toMatchObject({ lifecycleState: "running", restoreLifecycleState: "degraded" });
    db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, tier, body)
      VALUES ('q-held-summary', datetime('now'), datetime('now'), 'operator@test', 'dev-optional@held-summary', 'pending', 'routine', 'routine', 'work')`).run();
    expect(await summary()).toMatchObject({ lifecycleState: "degraded", restoreLifecycleState: "degraded" });
  });

  it("GET /api/rigs/summary -> rig list with node counts", async () => {
    const rig1 = repo.createRig("alpha");
    repo.addNode(rig1.id, "orchestrator", { runtime: "claude-code" });
    repo.addNode(rig1.id, "worker", { runtime: "codex" });

    const rig2 = repo.createRig("beta");
    repo.addNode(rig2.id, "solo", { runtime: "claude-code" });

    const res = await app.request("/api/rigs/summary");
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body).toHaveLength(2);
    const alpha = body.find((r: { name: string }) => r.name === "alpha");
    const beta = body.find((r: { name: string }) => r.name === "beta");
    expect(alpha.id).toBe(rig1.id);
    expect(alpha.nodeCount).toBe(2);
    expect(beta.id).toBe(rig2.id);
    expect(beta.nodeCount).toBe(1);
  });

  it("summary separates observed agent presence from attention, idle work and infrastructure", async () => {
    const add = (name: string, status: string | null, runtime = "codex", attention = false) => {
      const rig = repo.createRig(name);
      const node = repo.addNode(rig.id, "worker", { runtime });
      if (status !== null) {
        const session = sessionRegistry.registerSession(node.id, `worker@${name}`);
        sessionRegistry.updateStatus(session.id, status);
        if (attention) sessionRegistry.updateStartupStatus(session.id, "attention_required");
      }
    };
    add("live-degraded", "running", "codex", true);
    add("idle-prompt", "idle");
    add("stopped", "stopped");
    add("exited", "exited");
    add("unstarted", null);
    add("unknown", "unknown");
    add("infrastructure", "running", "terminal");
    const res = await app.request("/api/rigs/summary");
    expect(res.status).toBe(200);
    const rows = await res.json();
    const row = (name: string) => rows.find((r: { name: string }) => r.name === name);
    expect(row("live-degraded")).toMatchObject({ hasLiveAgents: true, lifecycleState: "attention_required" });
    expect(row("idle-prompt").hasLiveAgents).toBe(true);
    for (const name of ["stopped", "exited", "unstarted", "infrastructure"]) expect(row(name).hasLiveAgents, name).toBe(false);
    expect(row("unknown").hasLiveAgents).toBeNull();
  });

  it("GET /api/rigs/summary -> includes hasServices from persisted rig services metadata", async () => {
    const rig1 = repo.createRig("svc-rig");
    repo.addNode(rig1.id, "worker", { runtime: "claude-code" });
    repo.setServicesRecord(rig1.id, {
      kind: "compose",
      specJson: JSON.stringify({ services: { kind: "compose", compose_file: "svc.compose.yaml" } }),
      rigRoot: "/tmp",
      composeFile: "svc.compose.yaml",
      projectName: "svc-rig",
      latestReceiptJson: null,
    });

    const rig2 = repo.createRig("plain-rig");
    repo.addNode(rig2.id, "worker", { runtime: "claude-code" });

    const res = await app.request("/api/rigs/summary");
    expect(res.status).toBe(200);
    const body = await res.json();

    const svcRig = body.find((r: { name: string }) => r.name === "svc-rig");
    const plainRig = body.find((r: { name: string }) => r.name === "plain-rig");
    expect(svcRig.hasServices).toBe(true);
    expect(plainRig.hasServices).toBe(false);
  });

  it("GET /api/rigs/summary -> multiple snapshots with explicit timestamps, newest wins", async () => {
    const rig = repo.createRig("gamma");
    repo.addNode(rig.id, "worker", { runtime: "codex" });

    // Insert snapshots with explicit timestamps to prove newest-wins
    db.prepare(
      "INSERT INTO snapshots (id, rig_id, kind, status, data, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("snap-old", rig.id, "manual", "complete", "{}", "2026-03-23 01:00:00");
    db.prepare(
      "INSERT INTO snapshots (id, rig_id, kind, status, data, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("snap-new", rig.id, "manual", "complete", "{}", "2026-03-23 03:00:00");
    db.prepare(
      "INSERT INTO snapshots (id, rig_id, kind, status, data, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("snap-mid", rig.id, "manual", "complete", "{}", "2026-03-23 02:00:00");

    const res = await app.request("/api/rigs/summary");
    expect(res.status).toBe(200);
    const body = await res.json();

    const gamma = body.find((r: { name: string }) => r.name === "gamma");
    expect(gamma.latestSnapshotId).toBe("snap-new");
    expect(gamma.latestSnapshotAt).toBe("2026-03-23 03:00:00");
  });

  it("GET /api/rigs/summary -> no snapshots: both latestSnapshotAt and latestSnapshotId are null", async () => {
    const rig = repo.createRig("delta");
    repo.addNode(rig.id, "worker", { runtime: "codex" });

    const res = await app.request("/api/rigs/summary");
    expect(res.status).toBe(200);
    const body = await res.json();

    const delta = body.find((r: { name: string }) => r.name === "delta");
    expect(delta).toBeDefined();
    expect(delta.latestSnapshotAt).toBeNull();
    expect(delta.latestSnapshotId).toBeNull();
  });

  it("GET /api/rigs/summary -> empty DB returns empty array", async () => {
    const res = await app.request("/api/rigs/summary");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual([]);
  });

  it("GET /api/rigs/summary -> returns array shape, not rig-by-id shape (route order guardrail)", async () => {
    // This test proves /summary is not swallowed by /:id
    // If /:id resolves first, "summary" would be treated as a rig ID
    // and return either a 404 or a rig-by-id object — not an array
    const res = await app.request("/api/rigs/summary");
    expect(res.status).toBe(200);
    const body = await res.json();

    // Must be an array (summary shape), not an object (rig-by-id shape or 404 error shape)
    expect(Array.isArray(body)).toBe(true);
  });

  it("GET /api/rigs/summary -> same-second snapshots: no duplicate rig rows, deterministic tiebreak by id", async () => {
    const rig = repo.createRig("epsilon");
    repo.addNode(rig.id, "worker", { runtime: "codex" });

    // Two snapshots with identical created_at — ULID "ZZZZ" sorts after "AAAA"
    db.prepare(
      "INSERT INTO snapshots (id, rig_id, kind, status, data, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("AAAA_snap", rig.id, "manual", "complete", "{}", "2026-03-23 05:00:00");
    db.prepare(
      "INSERT INTO snapshots (id, rig_id, kind, status, data, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("ZZZZ_snap", rig.id, "manual", "complete", "{}", "2026-03-23 05:00:00");

    const res = await app.request("/api/rigs/summary");
    expect(res.status).toBe(200);
    const body = await res.json();

    // Must have exactly one row for epsilon (no duplicates)
    const epsilons = body.filter((r: { name: string }) => r.name === "epsilon");
    expect(epsilons).toHaveLength(1);
    // ZZZZ sorts after AAAA, so ZZZZ_snap should win the tiebreak
    expect(epsilons[0].latestSnapshotId).toBe("ZZZZ_snap");
  });

  // NS-T12: graph route returns enriched data with inventory overlay
  it("GET /api/rigs/:id/graph returns enriched node data with startupStatus and podId", async () => {
    const rig = repo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-1", rig.id, "Dev");
    const node = repo.addNode(rig.id, "dev.impl", { runtime: "claude-code", podId: "pod-1" });
    const session = sessionRegistry.registerSession(node.id, "dev-impl@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateStartupStatus(session.id, "ready");

    const res = await app.request(`/api/rigs/${rig.id}/graph`);
    expect(res.status).toBe(200);
    const body = await res.json();
    // Find the enriched node (not the group node)
    const graphNode = body.nodes.find((n: any) => n.data?.logicalId === "dev.impl");
    expect(graphNode).toBeDefined();
    expect(graphNode.data.startupStatus).toBe("ready");
    expect(graphNode.data.podId).toBe("pod-1");
    expect(graphNode.data.canonicalSessionName).toBe("dev-impl@test-rig");
    expect(graphNode.data.restoreOutcome).toBe("n-a");
    expect(graphNode.data.rigId).toBeDefined();
    // Group node for pod
    const groupNode = body.nodes.find((n: any) => n.id === "pod-pod-1");
    expect(groupNode).toBeDefined();
    expect(groupNode.type).toBe("podGroup");
    expect(groupNode.data.podLabel).toBe("Dev");
  });

  // NS-T06: POST /api/rigs/:id/up — power-on from auto-pre-down snapshot
  it("POST /api/rigs/:id/up returns 404 when no auto-pre-down snapshot exists", async () => {
    const rig = repo.createRig("no-snap-rig");
    const res = await app.request(`/api/rigs/${rig.id}/up`, { method: "POST" });
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.code).toBe("no_snapshot");
  });

  it("POST /api/rigs/:id/up captures auto-rehydrate snapshot from durable current state", async () => {
    const rig = repo.createRig("rehydrate-rig");
    const node = repo.addNode(rig.id, "dev.impl", { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, "dev-impl@rehydrate-rig");
    sessionRegistry.updateStatus(session.id, "stopped");
    sessionRegistry.updateStartupStatus(session.id, "failed");
    insertStartupContextRow(db, node.id);

    const res = await app.request(`/api/rigs/${rig.id}/up`, { method: "POST" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("restored");
    expect(body.snapshotKind).toBe("auto-rehydrate");
    expect(body.warnings).toContain("No restore-usable snapshot existed; captured current DB state as auto-rehydrate snapshot for reboot recovery.");
    const autoRehydrate = db
      .prepare("SELECT kind FROM snapshots WHERE rig_id = ? AND kind = 'auto-rehydrate'")
      .get(rig.id) as { kind: string } | undefined;
    expect(autoRehydrate?.kind).toBe("auto-rehydrate");
  });

  it("POST /api/rigs/:id/up includes rigResult from restore rollup", async () => {
    const rig = repo.createRig("restore-rig");
    const node = repo.addNode(rig.id, "worker", { role: "worker" });
    const session = sessionRegistry.registerSession(node.id, "worker@restore-rig");
    db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, restore_policy = ? WHERE id = ?")
      .run("claude_name", "tok-restore", "relaunch_fresh", session.id);
    sessionRegistry.updateStatus(session.id, "running");
    snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
    sessionRegistry.updateStatus(session.id, "exited");

    const res = await app.request(`/api/rigs/${rig.id}/up`, { method: "POST" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("restored");
    expect(body.rigResult).toBe("partially_restored");
    expect(body.nodes[0].status).toBe("fresh-primed");
  });

  it("POST /api/rigs/:id/up returns validation blockers as not_attempted", async () => {
    const rig = repo.createRig("restore-rig");
    const fixtureNode = repo.addNode(rig.id, "worker", { role: "worker" });
    const session = sessionRegistry.registerSession(fixtureNode.id, "worker@restore-rig");
    db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, restore_policy = ? WHERE id = ?")
      .run("claude_name", "tok-blocked", "relaunch_fresh", session.id);
    sessionRegistry.updateStatus(session.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
    sessionRegistry.updateStatus(session.id, "exited");
    const data = JSON.parse(JSON.stringify(snap.data));
    const node = data.nodes[0];
    const missingPath = `/tmp/openrig-slice7-rigs-missing-${Date.now()}.md`;
    data.nodeStartupContext[node.id] = {
      projectionEntries: [],
      resolvedStartupFiles: [{
        path: "startup.md",
        absolutePath: missingPath,
        ownerRoot: "/tmp",
        deliveryHint: "guidance_merge",
        required: true,
        appliesOn: ["restore"],
      }],
      startupActions: [],
      runtime: "claude-code",
    };
    db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), snap.id);

    const res = await app.request(`/api/rigs/${rig.id}/up`, { method: "POST" });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.status).toBe("not_attempted");
    expect(body.code).toBe("pre_restore_validation_failed");
    expect(body.rigResult).toBe("not_attempted");
    expect(body.blockers[0].path).toBe(missingPath);
  });

  it("POST /api/rigs/:id/up returns 404 for nonexistent rig", async () => {
    const res = await app.request("/api/rigs/nonexistent/up", { method: "POST" });
    expect(res.status).toBe(404);
    expect((await res.json()).error).toContain("not found");
  });

  // L3b: /:id/up mirrors the rig-name path: prefer auto-pre-down, fall back to
  // latest restore-usable manual snapshot, echo `snapshotKind`.
  it("L3b: POST /api/rigs/:id/up falls back to manual snapshot when no auto-pre-down exists; echoes snapshotKind", async () => {
    const rig = repo.createRig("manual-only-byid");
    repo.addNode(rig.id, "worker", { role: "worker" });
    snapshotCapture.captureSnapshot(rig.id, "manual");

    const res = await app.request(`/api/rigs/${rig.id}/up`, { method: "POST" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("restored");
    expect(body.snapshotKind).toBe("manual");
  });

  it("L3b: POST /api/rigs/:id/up prefers auto-pre-down over a newer manual snapshot", async () => {
    const rig = repo.createRig("auto-pref-byid");
    repo.addNode(rig.id, "worker", { role: "worker" });
    // Capture order doesn't matter; the helper orders by `(kind = 'auto-pre-down') DESC`.
    snapshotCapture.captureSnapshot(rig.id, "manual");
    snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");

    const res = await app.request(`/api/rigs/${rig.id}/up`, { method: "POST" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.snapshotKind).toBe("auto-pre-down");
  });

  it("L3b: POST /api/rigs/:id/up returns 404 with updated 'no restore-usable snapshot' message", async () => {
    const rig = repo.createRig("no-usable-snap");

    const res = await app.request(`/api/rigs/${rig.id}/up`, { method: "POST" });
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.code).toBe("no_snapshot");
    expect(body.error).toContain("restore-usable");
    expect(body.error).not.toContain("auto-pre-down snapshot");
  });

  // OPR.0.3.4.9 — Option Y: auto-periodic co-equal with auto-pre-down via Explorer /:id/up.
  it("OPR.0.3.4.9 Option Y: stale auto-pre-down + newer auto-periodic -> restores from auto-periodic via /:id/up", async () => {
    const rig = repo.createRig("option-y-explorer");
    repo.addNode(rig.id, "worker", { role: "worker" });
    snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
    await new Promise((r) => setTimeout(r, 10));
    snapshotCapture.captureSnapshot(rig.id, "auto-periodic");

    const res = await app.request(`/api/rigs/${rig.id}/up`, { method: "POST" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.snapshotKind).toBe("auto-periodic");
  });

  // OPR.0.3.4.4 — the Explorer restore route is INDEPENDENT of /api/up (it
  // parsed no body at all), so plan:true was silently ignored and the route
  // always mutated. These tests pin the daemon-level read-only gate here too.
  describe("OPR.0.3.4.4 --plan read-only restore gate (Explorer /:id/up)", () => {
    it("plan:true returns a read-only preview: restore() NOT called, zero session/snapshot mutation", async () => {
      const rig = repo.createRig("explorer-plan-rig");
      const node = repo.addNode(rig.id, "worker", { role: "worker", runtime: "claude-code" });
      const sess = sessionRegistry.registerSession(node.id, "worker@explorer-plan-rig");
      db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, status = ? WHERE id = ?")
        .run("claude_name", "tok-1", "running", sess.id);
      snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
      sessionRegistry.updateStatus(sess.id, "detached");
      const restoreSpy = vi.spyOn(restoreOrchestrator, "restore");
      const sessionsBefore = db.prepare("SELECT * FROM sessions ORDER BY id").all();
      const snapshotsBefore = db.prepare("SELECT * FROM snapshots ORDER BY id").all();
      const bindingsBefore = db.prepare("SELECT * FROM bindings ORDER BY id").all();

      const res = await app.request(`/api/rigs/${rig.id}/up`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan: true }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe("plan");
      expect(body.mode).toBe("restore");
      expect(body.mutated).toBe(false);
      expect(body.nodes).toHaveLength(1);
      expect(body.nodes[0].intendedAction).toBe("resume-original");
      // THE gate: no restore mutation of any kind.
      expect(restoreSpy).not.toHaveBeenCalled();
      expect(db.prepare("SELECT * FROM sessions ORDER BY id").all()).toEqual(sessionsBefore);
      expect(db.prepare("SELECT * FROM snapshots ORDER BY id").all()).toEqual(snapshotsBefore);
      expect(db.prepare("SELECT * FROM bindings ORDER BY id").all()).toEqual(bindingsBefore);
    });

    it("plan:true with no usable snapshot reports wouldCaptureCurrentState WITHOUT capturing", async () => {
      const rig = repo.createRig("explorer-plan-rehydrate");
      const node = repo.addNode(rig.id, "dev.impl", { runtime: "claude-code" });
      const session = sessionRegistry.registerSession(node.id, "dev-impl@explorer-plan-rehydrate");
      sessionRegistry.updateStatus(session.id, "stopped");
      sessionRegistry.updateStartupStatus(session.id, "failed");
      insertStartupContextRow(db, node.id);
      const restoreSpy = vi.spyOn(restoreOrchestrator, "restore");

      const res = await app.request(`/api/rigs/${rig.id}/up`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan: true }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.snapshot).toBeNull();
      expect(body.wouldCaptureCurrentState).toBe(true);
      const rows = db.prepare("SELECT COUNT(*) as c FROM snapshots WHERE rig_id = ?").get(rig.id) as { c: number };
      expect(rows.c).toBe(0);
      expect(restoreSpy).not.toHaveBeenCalled();
    });

    it("APPLY regression: body without plan still restores; bodyless POST unchanged", async () => {
      const rig = repo.createRig("explorer-apply-rig");
      repo.addNode(rig.id, "worker", { role: "worker" });
      snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
      const restoreSpy = vi.spyOn(restoreOrchestrator, "restore");

      const res = await app.request(`/api/rigs/${rig.id}/up`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan: false }),
      });

      expect(res.status).toBe(200);
      expect((await res.json()).status).toBe("restored");
      expect(restoreSpy).toHaveBeenCalledTimes(1);
    });
  });
});
