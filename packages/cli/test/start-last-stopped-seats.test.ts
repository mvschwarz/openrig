import { afterEach, describe, expect, it, vi } from "vitest";
import { serve } from "@hono/node-server";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFullTestDb, createTestApp } from "../../daemon/test/helpers/test-app.js";
import type { TmuxAdapter, ExecFn } from "../../daemon/src/adapters/tmux.js";
import { startCommand } from "../src/commands/start.js";
import { upCommand } from "../src/commands/up.js";
import { launchCommand } from "../src/commands/launch.js";
import { SeatPoolSlotsRepository } from "../../daemon/src/domain/seat-pool-slots.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

async function fixture(failOther = false, onlyStopped = false, snapshotBeforeStop = false, stopSeats = true, failServices = false) {
  const db = createFullTestDb();
  cleanup.push(() => db.close());
  const root = mkdtempSync(join(tmpdir(), "stopped-start-"));
  const live = new Set<string>();
  const tmux = {
    hasSession: vi.fn(async (name: string) => live.has(name)),
    probeSession: vi.fn(async (name: string) => ({ state: live.has(name) ? "present" : "absent" })),
    createSession: vi.fn(async (name: string) => {
      if (failOther && name === "dev-other@stopped-start") return { ok: false, error: "synthetic launch failure" };
      live.add(name); return { ok: true };
    }),
    killSession: vi.fn(async (name: string) => { live.delete(name); return { ok: true }; }),
    listSessions: vi.fn(async () => [...live].map(name => ({ name }))),
    listWindows: vi.fn(async () => []),
    listPanes: vi.fn(async () => [{ id: "%fixture", index: 0, cwd: root, width: 80, height: 24, active: true }]),
    getPanePid: vi.fn(async () => 100),
    getPaneCommand: vi.fn(async () => "claude"),
    capturePaneContent: vi.fn(async () => "Claude Code\n❯"),
    sendText: vi.fn(async () => ({ ok: true })),
    sendKeys: vi.fn(async () => ({ ok: true })),
    setSessionOption: vi.fn(async () => ({ ok: true })),
  } satisfies Partial<TmuxAdapter>;
  const serviceExec = failServices ? vi.fn<ExecFn>().mockRejectedValue(new Error("synthetic service boot failure")) : undefined;
  const h = createTestApp(db, { tmux, wireRuntimeAdapters: true, ...(serviceExec ? { serviceExec } : {}) });
  const rig = h.rigRepo.createRig("stopped-start");
  if (failServices) {
    writeFileSync(join(root, "compose.yml"), "services: {}\n");
    h.rigRepo.setServicesRecord(rig.id, {
      kind: "compose", rigRoot: root, composeFile: "compose.yml",
      specJson: JSON.stringify({ kind: "compose", composeFile: "compose.yml" }),
    });
  }
  db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod", rig.id, "Development");
  const nodes = ["terminal", "claude-code", "terminal"].slice(0, onlyStopped ? 2 : 3).map((runtime, index) => {
    const member = ["terminal", "agent", "other"][index]!;
    const cwd = join(root, member); mkdirSync(cwd);
    const node = h.rigRepo.addNode(rig.id, `dev.${member}`, { runtime, podId: "pod", cwd });
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', ?)").run(node.id, runtime);
    const session = h.sessionRegistry.registerSession(node.id, `dev-${member}@stopped-start`);
    h.sessionRegistry.updateStatus(session.id, "running");
    h.sessionRegistry.updateStartupStatus(session.id, "ready");
    live.add(session.sessionName);
    return { node, session };
  });
  const post = (path: string, body = {}) => h.app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (snapshotBeforeStop) h.snapshotCapture.captureSnapshot(rig.id, "auto-periodic");
  // Both seats really reached ready before the public stop operation records the intent.
  for (const entry of stopSeats ? nodes.slice(0, 2) : []) {
    expect(h.sessionRegistry.getSessionsForRig(rig.id).find(s => s.id === entry.session.id)?.startupStatus).toBe("ready");
    const stopped = await post(`/api/seat/stop/${encodeURIComponent(entry.session.sessionName)}`, { reason: "leave this seat down" });
    expect(stopped.status).toBe(200);
  }
  const other = nodes[2];
  if (other && stopSeats) {
    live.delete(other.session.sessionName);
    h.sessionRegistry.markDetached(other.session.id);
  }
  if (!snapshotBeforeStop && stopSeats) h.snapshotCapture.captureSnapshot(rig.id, "manual");
  vi.mocked(tmux.createSession).mockClear();
  const responses = { legacyServiceFailure: false };
  const server = await new Promise<ReturnType<typeof serve>>(resolve => {
    const instance = serve({
      fetch: async request => {
        if (new URL(request.url).pathname === "/api/kernel/status") return Response.json({ kernel_state: "ready" });
        const response = await h.app.fetch(request);
        if (responses.legacyServiceFailure && response.status === 400) {
          const data = await response.clone().json();
          if (data.code === "service_boot_failed") return Response.json({ ...data,
            keptDown: data.keptDown.map((seat: { logicalId: string }) => ({ ...seat, restoreCommand: `rig launch stopped-start ${seat.logicalId}` })),
          }, { status: 400 });
        }
        return response;
      },
      hostname: "127.0.0.1", port: 0,
    }, () => resolve(instance));
  });
  cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No private test listener");
  const port = address.port;
  const lifecycleDeps: LifecycleDeps = {
    acquireStartLock: () => ({ recordChild: vi.fn(), release: vi.fn() }),
    spawn: vi.fn(() => { throw new Error("No daemon may be started by this test"); }),
    fetch: vi.fn(async () => ({ ok: true })), kill: vi.fn(() => true),
    readFile: path => path === STATE_FILE ? JSON.stringify({ pid: 123, port, db: "fixture", startedAt: "2026-01-01T00:00:00Z" }) : null,
    writeFile: vi.fn(), removeFile: vi.fn(), exists: path => path === STATE_FILE,
    mkdirp: vi.fn(), openForAppend: vi.fn(() => 3), isProcessAlive: vi.fn(() => true),
  };
  const prompt = vi.fn(async () => false);
  const deps = { lifecycleDeps, clientFactory: () => new DaemonClient(`http://127.0.0.1:${port}`), promptYesNo: prompt };
  const run = async (entry: "start" | "up" | "rigs" | "launch", json: boolean, command?: string) => {
    const logs: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.join(" ")); });
    const error = vi.spyOn(console, "error").mockImplementation((...args) => { logs.push(args.join(" ")); });
    const beforeExit = process.exitCode; process.exitCode = undefined;
    try {
      const cmd = entry === "launch" ? launchCommand(deps) : entry === "up" ? upCommand(deps) : startCommand(deps);
      await cmd.parseAsync([...(command ? command.split(" ").slice(2) : entry === "start" ? ["--last"] : entry === "rigs" ? ["--rigs", rig.name] : [rig.name, "--existing"]), ...(json ? ["--json"] : [])], { from: "user" });
      return { logs, exitCode: process.exitCode };
    } finally { process.exitCode = beforeExit; log.mockRestore(); error.mockRestore(); }
  };
  return { ...h, rig, nodes, tmux, live, prompt, run, post, serviceExec, responses };
}

describe("explicit existing-rig startup preserves deliberate seat stops", () => {
  it("service failure returns the same failed result as its event, after recording the real restore attempt", async () => {
    const h = await fixture(false, false, false, true, true);
    const other = h.nodes[2]!;
    h.sessionRegistry.updateStatus(other.session.id, "running"); // recorded running but absent from the synthetic terminal
    const snapshot = h.snapshotCapture.captureSnapshot(h.rig.id, "manual");
    vi.spyOn(SeatPoolSlotsRepository.prototype, "isDrainedPoolNode").mockImplementation(() => { throw new Error("synthetic pool read failure"); });
    const outcome = await h.restoreOrchestrator.restore(snapshot.id, { preserveStoppedInitial: true });
    expect(outcome).toMatchObject({ ok: false, code: "service_boot_failed", result: {
      snapshotId: snapshot.id, preRestoreSnapshotId: expect.any(String), rigResult: "failed", nodes: [],
      keptDown: expect.arrayContaining([expect.objectContaining({ nodeId: h.nodes[0]!.node.id, logicalId: "dev.terminal" })]),
    } });
    if (outcome.ok || outcome.code !== "service_boot_failed") throw new Error("Expected service failure");
    expect(outcome.result.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining("synthetic pool read failure"), expect.stringContaining("Service boot failed:"),
    ]));
    for (const seat of outcome.result.keptDown ?? []) expect(seat).not.toHaveProperty("restoreCommand");
    const beforeId = outcome.result.preRestoreSnapshotId;
    if (typeof beforeId !== "string") throw new Error("Expected the pre-restore snapshot");
    expect(h.snapshotRepo.getSnapshot(beforeId)?.kind).toBe("pre_restore");
    expect(h.sessionRegistry.getSessionsForRig(h.rig.id).find(row => row.id === other.session.id)?.status).toBe("detached");
    const events = h.db.prepare<[string], { type: string; payload: string }>("SELECT type, payload FROM events WHERE rig_id = ? AND type IN ('restore.started', 'restore.completed') ORDER BY seq").all(h.rig.id);
    expect(events.map(row => row.type)).toEqual(["restore.started", "restore.completed"]);
    expect(JSON.parse(events[1]!.payload).result).toEqual(outcome.result);
    expect(h.tmux.createSession).not.toHaveBeenCalled();
  });

  it.each((["start", "up"] as const).flatMap(entry => [false, true].map(json => ({ entry, json }))))
  ("$entry withholds held-seat actions until service recovery (json=$json)", async ({ entry, json }) => {
    const h = await fixture(false, false, false, true, true);
    vi.spyOn(SeatPoolSlotsRepository.prototype, "isDrainedPoolNode").mockImplementation(() => { throw new Error("synthetic pool read failure"); });
    const result = await h.run(entry, json);
    expect(result.exitCode).not.toBe(0);
    expect(result.exitCode).toBeDefined();
    if (entry === "up") expect(result.exitCode).toBe(2);
    expect(h.tmux.createSession).not.toHaveBeenCalled();
    if (json) {
      const data = JSON.parse(result.logs.find(line => line.startsWith("{")) ?? "{}");
      const restored = entry === "up" ? data : data.restoredRigs[0];
      expect(restored.status).toBe(entry === "up" ? "failed" : "service_boot_failed");
      if (entry === "up") expect(restored).toMatchObject({
        code: "service_boot_failed", rigResult: "failed", snapshotId: expect.any(String), preRestoreSnapshotId: expect.any(String),
      });
      expect(restored.keptDown).toEqual(expect.arrayContaining(["dev.terminal", "dev.agent"].map(logicalId => expect.objectContaining({
        logicalId, nodeId: h.nodes.find(row => row.node.logicalId === logicalId)!.node.id, reason: "deliberately stopped, not started",
      }))));
      for (const seat of restored.keptDown) expect(seat).not.toHaveProperty("restoreCommand");
      expect(restored.warnings).toEqual(expect.arrayContaining([
        expect.stringContaining("synthetic pool read failure"), expect.stringContaining("Service boot failed:"),
      ]));
    } else {
      const text = result.logs.join("\n");
      expect(text).toContain("Service boot failed");
      expect(text).not.toContain("pre-validation failed");
      for (const logicalId of ["dev.terminal", "dev.agent"]) {
        expect(text).toContain(`${logicalId}: deliberately stopped, not started`);
      }
      expect(text).not.toContain("rig launch");
      expect(text).toContain("retry the full restore");
      expect(text).toContain("synthetic pool read failure");
    }
  });

  it.each(["start", "up"] as const)("%s withholds an older daemon's service-failed action in human output", async entry => {
    const h = await fixture(false, false, false, true, true);
    h.responses.legacyServiceFailure = true;
    const result = await h.run(entry, false);
    expect(result.exitCode).toBeDefined();
    expect(result.exitCode).not.toBe(0);
    expect(result.logs.join("\n")).toContain("dev.terminal: deliberately stopped, not started");
    expect(result.logs.join("\n")).not.toContain("rig launch");
    expect(h.tmux.createSession).not.toHaveBeenCalled();
  });

  it("offers held-seat actions again only after a full retry passes the service gate", async () => {
    const h = await fixture(false, false, false, true, true);
    expect((await h.run("up", true)).exitCode).toBe(2);
    const calls = h.serviceExec!.mock.calls.length;
    h.serviceExec!.mockResolvedValue("");
    const retried = await h.run("up", true);
    expect(retried.exitCode ?? 0).toBe(0);
    expect(h.serviceExec!.mock.calls.length).toBeGreaterThan(calls);
    const restored = JSON.parse(retried.logs.find(line => line.startsWith("{")) ?? "{}");
    expect(restored.keptDown).toContainEqual(expect.objectContaining({ nodeId: h.nodes[0]!.node.id,
      restoreCommand: `rig launch ${h.rig.id} ${h.nodes[0]!.node.id}` }));
    expect(h.live.has(h.nodes[0]!.session.sessionName)).toBe(false);
  });

  it.each(["unchanged", "replacement-rig", "recreated-node"] as const)("an emitted recovery command preserves its original identity: %s", async change => {
    const h = await fixture();
    const listed = await h.run("up", true);
    const restored = JSON.parse(listed.logs.find(line => line.startsWith("{")) ?? "{}");
    const original = h.nodes[0]!;
    const command = restored.keptDown.find((seat: { nodeId: string }) => seat.nodeId === original.node.id).restoreCommand;
    expect(command).toBe(`rig launch ${h.rig.id} ${original.node.id}`);
    let replacementRigId = h.rig.id;
    if (change === "replacement-rig") {
      h.rigRepo.archiveRig(h.rig.id);
      replacementRigId = h.rigRepo.createRig(h.rig.name).id;
      h.rigRepo.addNode(replacementRigId, original.node.logicalId, { runtime: "terminal", cwd: original.node.cwd });
    } else if (change === "recreated-node") {
      expect((await h.app.request(`/api/rigs/${h.rig.id}/nodes/${original.node.id}`, { method: "DELETE" })).status).toBe(200);
      h.rigRepo.addNode(h.rig.id, original.node.logicalId, { runtime: "terminal", podId: "pod", cwd: original.node.cwd });
    }
    h.tmux.createSession.mockClear();
    const launched = await h.run("launch", true, command);
    if (change === "recreated-node") {
      expect(launched.exitCode).toBe(1);
      expect(h.tmux.createSession).not.toHaveBeenCalled();
    } else {
      expect(launched.exitCode ?? 0).toBe(0);
      expect(h.sessionRegistry.getSessionsForRig(h.rig.id)).toContainEqual(expect.objectContaining({ nodeId: original.node.id, status: "running" }));
      if (change === "replacement-rig") expect(h.sessionRegistry.getSessionsForRig(replacementRigId)).toEqual([]);
    }
  });

  it.each((["rigs", "up"] as const).flatMap(entry => [false, true].map(snapshot => ({ entry, snapshot }))))
  ("$entry recovers remaining seats after a seat is removed (newer snapshot=$snapshot)", async ({ entry, snapshot }) => {
    const h = await fixture(false, false, false, false);
    for (const { session } of h.nodes) {
      expect((await h.post(`/api/seat/stop/${encodeURIComponent(session.sessionName)}`, { reason: "leave this seat down" })).status).toBe(200);
    }
    h.snapshotCapture.captureSnapshot(h.rig.id, "manual");
    expect((await h.app.request(`/api/rigs/${h.rig.id}/nodes/dev.other`, { method: "DELETE" })).status).toBe(200);
    if (snapshot) h.snapshotCapture.captureSnapshot(h.rig.id, "manual");
    const listed = await h.run("start", true);
    const command = JSON.parse(listed.logs.find(line => line.startsWith("{")) ?? "{}").keptDown[0].restoreCommand;
    expect(command).toBe(`rig start --rigs ${h.rig.name}`);
    const result = await h.run(entry, true, entry === "rigs" ? command : undefined);
    const data = JSON.parse(result.logs.find(line => line.startsWith("{")) ?? "{}");
    const restored = entry === "up" ? data : data.restoredRigs[0];
    expect(result.exitCode).toBe(1);
    expect(restored.keptDown ?? []).toEqual([]);
    expect(restored.nodes).toContainEqual(expect.objectContaining({ logicalId: "dev.agent", status: "awaiting-decision" }));
    expect([...h.live]).toEqual(["dev-terminal@stopped-start"]);
  });

  it.each(["rigs", "up"] as const)("%s uses the current identity of a removed and re-added never-started seat", async entry => {
    const h = await fixture(false, true, false, false);
    h.rigRepo.addNode(h.rig.id, "dev.other", { runtime: "terminal", podId: "pod", cwd: h.nodes[0]!.node.cwd });
    for (const { session } of h.nodes) {
      expect((await h.post(`/api/seat/stop/${encodeURIComponent(session.sessionName)}`, { reason: "leave this seat down" })).status).toBe(200);
    }
    h.snapshotCapture.captureSnapshot(h.rig.id, "manual");
    expect((await h.app.request(`/api/rigs/${h.rig.id}/nodes/dev.other`, { method: "DELETE" })).status).toBe(200);
    const again = h.rigRepo.addNode(h.rig.id, "dev.other", { runtime: "terminal", podId: "pod", cwd: h.nodes[0]!.node.cwd });
    expect((await h.post("/api/seat/stop/dev-other%40stopped-start", { reason: "leave this seat down" })).status).toBe(200);
    const listed = await h.run("start", true);
    const command = JSON.parse(listed.logs.find(line => line.startsWith("{")) ?? "{}").keptDown[0].restoreCommand;
    expect(command).toBe(`rig start --rigs ${h.rig.name}`);
    const result = await h.run(entry, true, entry === "rigs" ? command : undefined);
    const data = JSON.parse(result.logs.find(line => line.startsWith("{")) ?? "{}");
    const restored = entry === "up" ? data : data.restoredRigs[0];
    expect(result.exitCode).toBe(1);
    expect(restored.keptDown).toEqual([expect.objectContaining({ nodeId: again.id, reason: "stopped before its first start, not started" })]);
    expect(restored.nodes).toContainEqual(expect.objectContaining({ logicalId: "dev.agent", status: "awaiting-decision" }));
    expect([...h.live]).toEqual(["dev-terminal@stopped-start"]);
  });

  it.each(["rigs", "up"] as const)("%s reports the personal stop when the only other seat awaits a decision", async entry => {
    const h = await fixture(false, true, false, false);
    expect((await h.post(`/api/seat/stop/${encodeURIComponent(h.nodes[0]!.session.sessionName)}`, { reason: "leave this seat down" })).status).toBe(200);
    expect((await h.post("/api/down", { rigId: h.rig.id, force: true })).status).toBe(200);
    const listed = await h.run("start", true);
    const command = JSON.parse(listed.logs.find(line => line.startsWith("{")) ?? "{}").keptDown[0].restoreCommand;
    expect(command).toBe(`rig start --rigs ${h.rig.name}`);
    const result = await h.run(entry, true, entry === "rigs" ? command : undefined);
    const data = JSON.parse(result.logs.find(line => line.startsWith("{")) ?? "{}");
    const restored = entry === "up" ? data : data.restoredRigs[0];
    expect(result.exitCode).toBe(1);
    expect(restored.keptDown).toEqual([expect.objectContaining({ logicalId: "dev.terminal", restoreCommand: `rig launch ${h.rig.id} ${h.nodes[0]!.node.id}` })]);
    expect(restored.nodes).toContainEqual(expect.objectContaining({ logicalId: "dev.agent", status: "awaiting-decision" }));
    expect([...h.live]).toEqual([]);
  });

  it.each(["rigs", "up"] as const)("%s runs recovery when another seat was stopped before its first start", async entry => {
    const h = await fixture(false, true, false, false);
    const neverStarted = h.rigRepo.addNode(h.rig.id, "dev.other", {
      runtime: "terminal", podId: "pod", cwd: h.nodes[0]!.node.cwd,
    });
    for (const name of [...h.nodes.map(row => row.session.sessionName), "dev-other@stopped-start"]) {
      expect((await h.post(`/api/seat/stop/${encodeURIComponent(name)}`, { reason: "leave this seat down" })).status).toBe(200);
    }
    h.snapshotCapture.captureSnapshot(h.rig.id, "manual");
    const listed = await h.run("start", true);
    const command = JSON.parse(listed.logs.find(line => line.startsWith("{")) ?? "{}").keptDown[0].restoreCommand;
    expect(command).toBe(`rig start --rigs ${h.rig.name}`);
    const result = await h.run(entry, true, entry === "rigs" ? command : undefined);
    const data = JSON.parse(result.logs.find(line => line.startsWith("{")) ?? "{}");
    const restored = entry === "rigs" ? data.restoredRigs[0] : data;
    expect(result.exitCode).toBe(1);
    expect(restored.keptDown).toEqual([expect.objectContaining({ nodeId: neverStarted.id, reason: "stopped before its first start, not started" })]);
    expect(restored.nodes).toContainEqual(expect.objectContaining({ logicalId: "dev.agent", status: "awaiting-decision" }));
    expect([...h.live]).toEqual(["dev-terminal@stopped-start"]);
  });

  it.each(["start", "rigs", "up"] as const)("%s runs recovery around a drained pool agent whose session was already gone", async entry => {
    const h = await fixture(false, false, false, false);
    const pool = h.nodes[2]!;
    h.live.delete(pool.session.sessionName);
    h.sessionRegistry.updateStatus(pool.session.id, "exited");
    h.sessionRegistry.clearBinding(pool.node.id);
    h.db.prepare(`INSERT INTO seat_pool_slots
      (slot_id, model_node_id, node_id, slot_number, phase, phase_changed_at, created_at)
      VALUES ('drained-slot', ?, ?, 1, 'drained', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
      .run(h.nodes[1]!.node.id, pool.node.id);
    for (const { session } of h.nodes.slice(0, 2)) {
      expect((await h.post(`/api/seat/stop/${encodeURIComponent(session.sessionName)}`, { reason: "leave this seat down" })).status).toBe(200);
    }
    h.snapshotCapture.captureSnapshot(h.rig.id, "manual");
    const result = await h.run(entry, true);
    const data = JSON.parse(result.logs.find(line => line.startsWith("{")) ?? "{}");
    const restored = entry === "up" ? data : data.restoredRigs[0];
    expect(result.exitCode).toBe(1);
    expect(restored.keptDown).toEqual([expect.objectContaining({ nodeId: pool.node.id, reason: "drained pool agent, not started" })]);
    expect(restored.nodes).toContainEqual(expect.objectContaining({ logicalId: "dev.agent", status: "awaiting-decision" }));
    expect([...h.live]).toEqual(["dev-terminal@stopped-start"]);
  });

  it.each((["rigs", "up"] as const).flatMap(entry => [false, true].map(snapshot => ({ entry, snapshot }))))
  ("a personal stop remains in effect after rig down ($entry, newer snapshot=$snapshot)", async ({ entry, snapshot }) => {
    const h = await fixture(false, false, false, false);
    expect((await h.post(`/api/seat/stop/${encodeURIComponent(h.nodes[0]!.session.sessionName)}`, { reason: "leave this seat down" })).status).toBe(200);
    expect((await h.post("/api/down", { rigId: h.rig.id, force: true })).status).toBe(200);
    if (snapshot) h.snapshotCapture.captureSnapshot(h.rig.id, "manual");
    const listed = await h.run("start", true);
    const command = JSON.parse(listed.logs.find(line => line.startsWith("{")) ?? "{}").keptDown[0].restoreCommand;
    expect(command).toBe(`rig start --rigs ${h.rig.name}`);
    const result = await h.run(entry, true, entry === "rigs" ? command : undefined);
    const data = JSON.parse(result.logs.find(line => line.startsWith("{")) ?? "{}");
    const restored = entry === "up" ? data : data.restoredRigs[0];
    expect(result.exitCode).toBe(1);
    expect(restored.keptDown).toEqual([expect.objectContaining({ logicalId: "dev.terminal", restoreCommand: `rig launch ${h.rig.id} ${h.nodes[0]!.node.id}` })]);
    expect(restored.nodes).toContainEqual(expect.objectContaining({ logicalId: "dev.agent", status: "awaiting-decision" }));
    expect([...h.live]).toEqual(["dev-other@stopped-start"]);
  });

  it.each(["rigs", "up"] as const)("%s starts a wholly stopped rig instead of holding every seat", async entry => {
    const h = await fixture(false, false, false, false);
    for (const { session } of h.nodes) {
      expect((await h.post(`/api/seat/stop/${encodeURIComponent(session.sessionName)}`, { reason: "leave this seat down" })).status).toBe(200);
    }
    h.snapshotCapture.captureSnapshot(h.rig.id, "manual");
    const stopped = await h.run("start", true);
    const command = JSON.parse(stopped.logs.find(line => line.startsWith("{")) ?? "{}").keptDown[0].restoreCommand;
    expect(command).toBe(`rig start --rigs ${h.rig.name}`);
    const result = await h.run(entry, true, entry === "rigs" ? command : undefined);
    const data = JSON.parse(result.logs.find(line => line.startsWith("{")) ?? "{}");
    const restored = entry === "rigs" ? data.restoredRigs[0] : data;
    expect(result.exitCode).toBe(1);
    expect(restored.keptDown ?? []).toEqual([]);
    expect(restored.nodes).toContainEqual(expect.objectContaining({ logicalId: "dev.agent", status: "awaiting-decision" }));
    expect([...h.live].sort()).toEqual(["dev-other@stopped-start", "dev-terminal@stopped-start"]);
  });

  it.each((["rigs", "up"] as const).flatMap(entry => [false, true].map(snapshot => ({ entry, snapshot }))))
  ("a repeated rig down does not hold seats down ($entry, snapshot=$snapshot)", async ({ entry, snapshot }) => {
    const h = await fixture(false, false, false, false);
    h.tmux.killSession.mockImplementation(async name => {
      if (name === "dev-other@stopped-start") return { ok: false, error: "synthetic kill failure" };
      h.live.delete(name); return { ok: true };
    });
    expect((await h.post("/api/down", { rigId: h.rig.id, force: true, snapshot })).status).toBe(200);
    expect([...h.live]).toEqual(["dev-other@stopped-start"]);
    h.tmux.killSession.mockImplementation(async name => { h.live.delete(name); return { ok: true }; });
    expect((await h.post("/api/down", { rigId: h.rig.id, force: true, snapshot })).status).toBe(200);
    expect(h.live.size).toBe(0);
    const result = await h.run(entry, true);
    const data = JSON.parse(result.logs.find(line => line.startsWith("{")) ?? "{}");
    const restored = entry === "rigs" ? data.restoredRigs[0] : data;
    expect(result.exitCode).toBe(1);
    expect(restored.keptDown ?? []).toEqual([]);
    expect(restored.nodes).toContainEqual(expect.objectContaining({ logicalId: "dev.agent", status: "awaiting-decision" }));
    expect([...h.live].sort()).toEqual(["dev-other@stopped-start", "dev-terminal@stopped-start"]);
  });

  it.each(["missing-event", "different-session", "daemon-reclaim"])("does not infer an individual stop from $0", async mode => {
    const h = await fixture();
    for (const { node, session } of h.nodes.slice(0, 2)) {
      if (mode === "missing-event") h.db.prepare("DELETE FROM events WHERE node_id=? AND type='session.stopped'").run(node.id);
      else h.eventBus.emit({ type: "session.stopped", rigId: h.rig.id, nodeId: node.id,
        sessionId: mode === "different-session" ? "earlier-session" : session.id, sessionName: session.sessionName,
        operator: mode === "daemon-reclaim" ? "daemon:seat-reaper" : null,
        reason: mode === "daemon-reclaim" ? "idle_reap" : "leave this seat down" });
    }
    const result = await h.run("up", true);
    const data = JSON.parse(result.logs.find(line => line.startsWith("{")) ?? "{}");
    expect(result.exitCode).toBe(1);
    expect(data.keptDown ?? []).toEqual([]);
    expect(data.nodes).toContainEqual(expect.objectContaining({ logicalId: "dev.agent", status: "awaiting-decision" }));
    expect([...h.live].sort()).toEqual(["dev-other@stopped-start", "dev-terminal@stopped-start"]);
  });

  it.each(["start", "up"] as const)("%s retains the existing limitation when the snapshot predates the stops", async entry => {
    const h = await fixture(false, false, true);
    const result = await h.run(entry, true);
    const data = JSON.parse(result.logs.find(line => line.startsWith("{")) ?? "{}");
    const restored = entry === "start" ? data.restoredRigs[0] : data;
    expect(result.exitCode).toBe(1);
    expect(restored.keptDown ?? []).toEqual([]);
    expect(restored.nodes).toContainEqual(expect.objectContaining({ logicalId: "dev.agent", status: "awaiting-decision" }));
    expect(h.live.has("dev-terminal@stopped-start")).toBe(true);
    expect(h.live.has("dev-agent@stopped-start")).toBe(false);
    expect(h.live.has("dev-other@stopped-start")).toBe(true);
  });

  it.each([false, true])("keeps the whole-rig start command when every seat was deliberately stopped (json=%s)", async json => {
    const h = await fixture(false, true);
    const result = await h.run("start", json);
    expect(result.exitCode ?? 0).toBe(0);
    if (json) {
      const data = JSON.parse(result.logs.find(line => line.startsWith("{")) ?? "{}");
      expect(data.keptDown).toEqual([{ rigName: h.rig.name, restoreCommand: "rig start --rigs stopped-start" }]);
    } else {
      expect(result.logs.join("\n")).toContain("stopped-start: stopped on purpose (with rig down or rig seat stop)");
      expect(result.logs.join("\n")).toContain("Bring it back: rig start --rigs stopped-start");
    }
    expect(h.prompt).not.toHaveBeenCalled();
    expect(h.tmux.createSession).not.toHaveBeenCalled();
  });

  it.each(["start", "up"] as const)("%s keeps ready terminal and agent seats down without asking", async entry => {
    const h = await fixture();
    const result = await h.run(entry, true);
    const data = JSON.parse(result.logs.find(line => line.startsWith("{")) ?? "{}");
    const restored = entry === "start" ? data.restoredRigs[0] : data;
    expect(result.exitCode ?? 0).toBe(0);
    expect(restored.keptDown).toEqual(expect.arrayContaining(["dev.terminal", "dev.agent"].map(logicalId => expect.objectContaining({
      nodeId: h.nodes.find(row => row.node.logicalId === logicalId)!.node.id,
      logicalId,
      restoreCommand: `rig launch ${h.rig.id} ${h.nodes.find(row => row.node.logicalId === logicalId)!.node.id}`,
    }))));
    expect(restored.nodes.filter((node: { status: string }) => node.status === "awaiting-decision")).toEqual([]);
    expect(h.prompt).not.toHaveBeenCalled();
    expect(h.live.has("dev-terminal@stopped-start")).toBe(false);
    expect(h.live.has("dev-agent@stopped-start")).toBe(false);
    expect(h.live.has("dev-other@stopped-start")).toBe(true);
    expect(h.tmux.createSession).toHaveBeenCalledTimes(1);
  });

  it("human output lists both stops and their per-seat start commands", async () => {
    const h = await fixture();
    const result = await h.run("start", false);
    expect(result.exitCode ?? 0).toBe(0);
    for (const logicalId of ["dev.terminal", "dev.agent"]) {
      expect(result.logs.join("\n")).toContain(`rig launch ${h.rig.id} ${h.nodes.find(row => row.node.logicalId === logicalId)!.node.id}`);
    }
    expect(result.logs.join("\n")).not.toContain("rig launch stopped-start");
    expect(result.logs.join("\n")).not.toContain("rig seat launch 'dev.");
    expect(h.prompt).not.toHaveBeenCalled();
  });

  it.each([false, true])("seat stops followed by rig down retain the whole-rig entry (json=%s)", async json => {
    const h = await fixture();
    const down = await h.app.request('/api/down', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rigId: h.rig.id, force: true }),
    });
    expect(down.status).toBe(200);
    const result = await h.run('start', json);
    expect(result.exitCode ?? 0).toBe(0);
    if (json) {
      const data = JSON.parse(result.logs.find(line => line.startsWith('{')) ?? '{}');
      expect(data.keptDown).toEqual([{ rigName: h.rig.name, restoreCommand: 'rig start --rigs stopped-start' }]);
      expect(data.restoredRigs).toEqual([]);
    } else {
      expect(result.logs.join('\n')).toContain('Bring it back: rig start --rigs stopped-start');
    }
    expect(h.prompt).not.toHaveBeenCalled();
    expect(h.tmux.createSession).not.toHaveBeenCalled();
  });

  it("does not preserve an older stop after a newer terminal occupant started", async () => {
    const h = await fixture();
    const terminal = h.nodes[0]!;
    const newer = h.sessionRegistry.registerSession(terminal.node.id, terminal.session.sessionName);
    h.sessionRegistry.updateStartupStatus(newer.id, "ready");
    h.sessionRegistry.markDetached(newer.id);
    h.snapshotCapture.captureSnapshot(h.rig.id, "manual");
    const result = await h.run("start", true);
    const data = JSON.parse(result.logs.find(line => line.startsWith("{")) ?? "{}");
    expect(data.restoredRigs[0].keptDown.map((row: { logicalId: string }) => row.logicalId)).toEqual(["dev.agent"]);
    expect(h.live.has(terminal.session.sessionName)).toBe(true);
  });

  it("still fails when another seat cannot launch", async () => {
    const h = await fixture(true);
    const result = await h.run("start", true);
    expect(result.exitCode).toBe(1);
    expect(h.prompt).not.toHaveBeenCalled();
    expect(h.live.has("dev-terminal@stopped-start")).toBe(false);
    expect(h.live.has("dev-agent@stopped-start")).toBe(false);
  });

  it.each((["start", "up"] as const).flatMap(entry => [false, true].map(json => ({ entry, json }))))
  ("$entry preserves keptDown on pre-validation rejection (json=$json)", async ({ entry, json }) => {
    const h = await fixture();
    const other = h.nodes[2]!;
    const missingStartupFile = join(other.node.cwd!, "missing-required-startup.md");
    h.db.prepare("UPDATE node_startup_context SET resolved_files_json = ? WHERE node_id = ?")
      .run(JSON.stringify([{ path: "missing-required-startup.md", absolutePath: missingStartupFile, required: true }]), other.node.id);
    h.snapshotCapture.captureSnapshot(h.rig.id, "manual");
    const result = await h.run(entry, json);
    expect(result.exitCode).toBe(1);
    expect(h.tmux.createSession).not.toHaveBeenCalled();
    if (json) {
      const data = JSON.parse(result.logs.find(line => line.startsWith("{")) ?? "{}");
      const restored = entry === "up" ? data : data.restoredRigs[0];
      expect(restored).toMatchObject({
        ...(entry === "up" ? { code: "pre_restore_validation_failed", status: "not_attempted" } : { status: "pre_restore_validation_failed" }),
        nodes: [],
      });
      expect(restored.keptDown).toEqual(expect.arrayContaining(["dev.terminal", "dev.agent"].map(logicalId => expect.objectContaining({
        nodeId: h.nodes.find(row => row.node.logicalId === logicalId)!.node.id,
        logicalId,
        reason: "deliberately stopped, not started",
        restoreCommand: `rig launch ${h.rig.id} ${h.nodes.find(row => row.node.logicalId === logicalId)!.node.id}`,
      }))));
    } else {
      const output = result.logs.join("\n");
      expect(output).toContain(entry === "up" ? "Restore blocked:" : "restore blocked (pre-validation failed)");
      for (const logicalId of ["dev.terminal", "dev.agent"]) {
        expect(output).toContain(`${logicalId}: deliberately stopped, not started`);
        expect(output).toContain(`rig launch ${h.rig.id} ${h.nodes.find(row => row.node.logicalId === logicalId)!.node.id}`);
      }
    }
  });
});
