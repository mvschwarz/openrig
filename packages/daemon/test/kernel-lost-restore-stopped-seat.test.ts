// An automatic restore keeps down a seat that was stopped before its first start and has no session; a manual
// `rig up kernel --existing` (POST /api/up) asks for the same restore and joins it while that stop is still in force and
// nobody has started the seat. Daemon start restores a kernel by itself only when every seat's session was lost, so this
// starts the unattended restore directly. Built on kernel-lost-restore-drained-pool.test.ts.

import { describe, it, expect, vi } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { BootstrapRepository } from "../src/domain/bootstrap-repository.js";
import { Reconciler } from "../src/domain/reconciler.js";
import { restoreExistingRigUnattended } from "../src/domain/existing-rig-restore.js";
import { recordStopBeforeStart, stopBeforeStart } from "../src/domain/seat-stop-before-start.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

describe("an automatic restore that kept a stopped seat with no session down, and a manual up for the same restore", () => {
  it.each([
    "after", "during",
    // The stop ends, someone starts the seat (not ready yet, so the stop is still recorded), or a seat the restore never
    // saw is added and stopped: the restore's result is no longer theirs.
    "after:cleared", "after:occupant", "after:added",
    "during:cleared", "during:occupant", "during:added",
  ])("%s", async scenario => {
    const [mode, control = ""] = scenario.split(":") as [string, string?];
    const db = createFullTestDb();
    const name = "operator-agent@kernel", token = "00000000-0000-4000-8000-000000004334";
    const live = new Set([name]);
    let entered!: () => void, release!: () => void;
    const atLaunch = new Promise<void>(r => { entered = r; });
    const launchGate = new Promise<void>(r => { release = r; });
    const tmux = {
      startServer: vi.fn(async () => ({ ok: true })),
      hasSession: vi.fn(async (n: string) => live.has(n)),
      probeSession: vi.fn(async (n: string) => ({ state: live.has(n) ? "present" : "absent" })),
      listSessions: vi.fn(async () => [...live].map(name => ({ name }))),
      listWindows: vi.fn(async () => []),
      listPanes: vi.fn(async () => [{ id: "%4334", index: 0, cwd: "/tmp", width: 80, height: 24, active: true }]),
      getPanePid: vi.fn(async () => 100),
      getPaneCommand: vi.fn(async () => "sh"),
      capturePaneContent: vi.fn(async () => "Claude Code\n❯ accept edits on"),
      createSession: vi.fn(async (n: string) => { entered(); await launchGate; live.add(n); return { ok: true }; }),
      killSession: vi.fn(async (n: string) => { live.delete(n); return { ok: true }; }),
      setSessionOption: vi.fn(async () => ({ ok: true })),
      sendText: vi.fn(async () => ({ ok: true })),
      sendKeys: vi.fn(async () => ({ ok: true })),
    } as unknown as TmuxAdapter;
    const listProcesses = async () => [
      { pid: 100, ppid: 1, pgid: 100, tpgid: 101, executableName: "bash", command: "-bash", startedAt: "fixture-start" },
      { pid: 101, ppid: 100, pgid: 101, tpgid: 101, executableName: "claude", command: `claude --resume ${token}`, startedAt: "fixture-start" },
    ];
    const adapter = {
      runtime: "claude-code",
      project: async () => ({ applied: [], skipped: [], failed: [] }),
      deliverStartup: async () => ({ delivered: [], skipped: [], failed: [] }),
      launchHarness: async () => ({ ok: true, resumeType: "claude_id", resumeToken: token }),
      checkReady: async () => ({ ready: true }),
    };
    const setup = createTestApp(db, { tmux, listProcesses, adapters: { "claude-code": adapter } as never });
    const { rigRepo, sessionRegistry, snapshotRepo, snapshotCapture, restoreOrchestrator, eventBus, app } = setup;
    const rig = rigRepo.createRig("kernel");
    const history = new BootstrapRepository(db);
    const run = history.createRun("rig_spec", "/tmp/rigs/launch/kernel/rig-claude-only.yaml");
    history.updateRunStatus(run.id, "completed", { rigId: rig.id });
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod4334", rig.id, "Kernel");
    const context = (nodeId: string) => db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
      .run(nodeId, "[]", "[]", "[]", "claude-code");
    const node = rigRepo.addNode(rig.id, "operator.agent", { runtime: "claude-code", cwd: "/tmp", podId: "pod4334" });
    const old = sessionRegistry.registerSession(node.id, name);
    sessionRegistry.updateStatus(old.id, "running");
    sessionRegistry.updateStartupStatus(old.id, "ready");
    sessionRegistry.updateResumeToken(old.id, "claude_id", token, "scrape");
    sessionRegistry.updateBinding(node.id, { tmuxSession: name, tmuxPane: "%4334" });
    context(node.id);
    // The stopped seat: recorded with its startup content, never started, and stopped.
    const later = rigRepo.addNode(rig.id, "operator.later", { runtime: "claude-code", cwd: "/tmp", podId: "pod4334" });
    context(later.id);
    recordStopBeforeStart(db, later.id, "later", "person@external");
    snapshotCapture.captureSnapshot(rig.id, "manual");
    live.clear();
    await new Reconciler({ db, sessionRegistry, eventBus, tmuxAdapter: tmux }).reconcile(rig.id);
    const automatic = restoreExistingRigUnattended({ rigRepo, snapshotRepo, snapshotCapture, restoreOrchestrator,
      runtimeAdapters: { "claude-code": adapter } as never, tmuxAdapter: tmux }, rig.id, () => true);
    const up = () => app.request("/api/up", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceRef: "kernel" }),
    });
    const change = () => {
      if (control === "cleared") db.prepare("DELETE FROM seat_stops_before_start WHERE node_id = ?").run(later.id);
      else if (control === "occupant") sessionRegistry.updateStatus(sessionRegistry.registerSession(later.id, "operator-later@kernel").id, "running");
      else if (control === "added") {
        const added = rigRepo.addNode(rig.id, "operator.added", { runtime: "claude-code", cwd: "/tmp", podId: "pod4334" });
        context(added.id);
        recordStopBeforeStart(db, added.id, "later", "person@external");
      }
    };
    try {
      await atLaunch;
      let response: Response;
      if (mode === "after") {
        release();
        expect(await automatic).toEqual({ errors: [] });
        change();
        response = await up();
      } else {
        // The same restore, asked for by hand while the automatic one runs.
        const manual = up();
        await new Promise<void>(r => setTimeout(r, 20));
        change();
        release();
        response = await manual;
        expect(await automatic).toEqual({ errors: [] });
      }
      const body = await response.json();
      const completed = db.prepare("SELECT payload FROM events WHERE type = 'restore.completed'").all() as Array<{ payload: string }>;
      // A request that doesn't join is its own restore attempt (below), so it records its own completion.
      expect(completed).toHaveLength(control ? 2 : 1);
      expect(JSON.parse(completed[0]!.payload).result.keptDown).toEqual([
        { nodeId: later.id, logicalId: "operator.later", reason: "stopped before its first start, not started" },
      ]);
      if (control) {
        // Not joined: the request restores the rig as it is now. The live operator is left as it is and named, nothing is
        // stopped, and only a seat that is down and eligible starts: the later seat once its stop was cleared. A seat
        // stopped before its first start stays down.
        expect(response.status, JSON.stringify(body)).toBe(200);
        expect(JSON.stringify(body)).not.toContain("no second restore");
        expect(body.leftInPlace).toEqual([expect.objectContaining({ logicalId: "operator.agent" })]);
        expect(tmux.killSession).not.toHaveBeenCalled();
        if (control === "cleared") {
          expect(tmux.createSession).toHaveBeenCalledTimes(2);
          expect(body.nodes.map((n: { logicalId: string }) => n.logicalId)).toEqual(["operator.later"]);
        } else {
          expect(tmux.createSession).toHaveBeenCalledTimes(1);
          expect(body.keptDown.map((k: { logicalId: string }) => k.logicalId)).toContain("operator.later");
        }
        return;
      }
      expect(response.status, JSON.stringify(body)).toBe(200);
      expect(body).toMatchObject({ status: "restored", rigResult: "fully_restored" });
      expect(body.warnings[0]).toContain("no second restore was started");
      // The joined request made neither a second restore nor another snapshot, and didn't start the stopped seat.
      expect(tmux.createSession).toHaveBeenCalledTimes(1);
      expect(db.prepare("SELECT COUNT(*) AS n FROM snapshots WHERE kind = 'pre_restore'").get()).toEqual({ n: 1 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE node_id = ?").get(later.id)).toEqual({ n: 0 });
      expect(stopBeforeStart(db, later.id)).toMatchObject({ reason: "later", operator: "person@external" });
    } finally { release(); vi.restoreAllMocks(); db.close(); }
  });
});
