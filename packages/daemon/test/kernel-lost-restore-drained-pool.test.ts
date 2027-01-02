// Regression reported and reproduced by billbenetti in #4173; extended with ownership controls.
// Daemon start's automatic kernel restore, with a seat pool agent the pool drained,
// and a manual `rig up kernel --existing` (POST /api/up) asked for the same restore. Built on
// kernel-lost-restore-race.test.ts. The no-pool modes are the control; the drained modes add one drained pool agent to the kernel rig.

import { describe, it, expect, vi } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { BootstrapRepository } from "../src/domain/bootstrap-repository.js";
import { Reconciler } from "../src/domain/reconciler.js";
import { bootKernelIfNeeded } from "../src/domain/kernel-boot.js";
import { restoreExistingRigUnattended } from "../src/domain/existing-rig-restore.js";
import { SeatPoolSlotsRepository } from "../src/domain/seat-pool-slots.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";

describe("automatic kernel restore with a drained seat pool agent, and a manual up for the same restore", () => {
  it.each([
    "no-pool-during", "no-pool-after", "drained-stopped-boot", "drained-detached-during", "drained-detached-after",
    "drained-detached-after:explorer", "drained-detached-after:owner", "drained-detached-after:owner-during-check",
    "drained-detached-after:undrained", "drained-detached-after:undrained-during-check",
    "drained-detached-after:binding-during-check", "drained-detached-after:stopped-during-check",
    "drained-detached-after:terminal", "drained-detached-after:partial", "drained-detached-after:unlaunched",
    // While the request waits on the automatic restore, the kept-down agent changes: the outcome it waits for is no longer true.
    "drained-detached-during:owner", "drained-detached-during:undrained", "drained-detached-during:terminal",
    // A slot that can't be read can't show the agent is still drained: the request takes the ordinary path.
    "drained-detached-after:unreadable-slot",
    "drained-detached-after:transport-unavailable", "drained-detached-during:transport-unavailable",
  ])("%s", async scenario => {
    const [mode, control = ""] = scenario.split(":") as [string, string?];
    const refuses = control !== "" && control !== "explorer";
    const db = createFullTestDb();
    const name = "operator-agent@kernel", token = "00000000-0000-4000-8000-000000001078";
    const agentName = "operator-agent-s1@kernel", agentToken = "00000000-0000-4000-8000-000000003395";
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
      listPanes: vi.fn(async () => [{ id: "%1078", index: 0, cwd: "/tmp", width: 80, height: 24, active: true }]),
      getPanePid: vi.fn(async () => 100),
      getPaneCommand: vi.fn(async () => "sh"),
      capturePaneContent: vi.fn(async () => "Claude Code\n❯ accept edits on"),
      createSession: vi.fn(async (n: string) => {
        entered(); await launchGate;
        if (n === "advisor-agent@kernel") return { ok: false, error: "fixture launch refused" };
        live.add(n); return { ok: true };
      }),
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
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod1078", rig.id, "Kernel");
    const node = rigRepo.addNode(rig.id, "operator.agent", { runtime: "claude-code", cwd: "/tmp", podId: "pod1078" });
    const old = sessionRegistry.registerSession(node.id, name);
    sessionRegistry.updateStatus(old.id, "running");
    sessionRegistry.updateStartupStatus(old.id, "ready");
    sessionRegistry.updateResumeToken(old.id, "claude_id", token, "scrape");
    sessionRegistry.updateBinding(node.id, { tmuxSession: name, tmuxPane: "%1078" });
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
      .run(node.id, "[]", "[]", "[]", "claude-code");
    if (control === "partial") {
      const sibling = rigRepo.addNode(rig.id, "advisor.agent", { runtime: "claude-code", cwd: "/tmp", podId: "pod1078" });
      const session = sessionRegistry.registerSession(sibling.id, "advisor-agent@kernel");
      sessionRegistry.updateStatus(session.id, "running");
      sessionRegistry.updateResumeToken(session.id, "claude_id", token, "scrape");
      sessionRegistry.updateBinding(sibling.id, { tmuxSession: "advisor-agent@kernel", tmuxPane: "%1079" });
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
        .run(sibling.id, "[]", "[]", "[]", "claude-code");
    }
    let agentId: string | null = null;
    let agentSessionId: string | null = null;
    if (mode.startsWith("drained")) {
      // A pool agent of the model, live when the snapshot is taken; then the pool drains it (its session stops).
      const agent = rigRepo.addNode(rig.id, "operator.agent-s1", { runtime: "claude-code", cwd: "/tmp", podId: "pod1078" });
      agentId = agent.id;
      const agentSession = sessionRegistry.registerSession(agent.id, agentName);
      agentSessionId = agentSession.id;
      sessionRegistry.updateStatus(agentSession.id, "running");
      sessionRegistry.updateStartupStatus(agentSession.id, "ready");
      sessionRegistry.updateResumeToken(agentSession.id, "claude_id", agentToken, "scrape");
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
        .run(agent.id, "[]", "[]", "[]", "claude-code");
      sessionRegistry.updateBinding(agent.id, { tmuxSession: agentName, tmuxPane: "%3395" });
      snapshotCapture.captureSnapshot(rig.id, "manual");
      // How the pool drained it: a seat stop marks its session exited; a session whose terminal was already gone
      // was detached by an earlier reconcile (the binding stays), and the pool then read it absent.
      if (mode === "drained-stopped-boot") sessionRegistry.markIntentionallyStopped(agentSession.id);
      else sessionRegistry.updateStatus(agentSession.id, "detached");
      new SeatPoolSlotsRepository(db).insert({ modelNodeId: node.id, slotNumber: 1, nodeId: agent.id, phase: "drained", at: "2026-11-29T10:00:00.000Z" });
    } else {
      snapshotCapture.captureSnapshot(rig.id, "manual");
    }
    live.clear();
    const detachedAtStart = new Set((await new Reconciler({ db, sessionRegistry, eventBus, tmuxAdapter: tmux }).reconcile(rig.id)).detachedSessionIds);
    let automatic!: Promise<{ errors: string[] }>;
    const boot = () => bootKernelIfNeeded({ rigRepo, sessionRegistry, eventBus, bootstrapOrchestrator: setup.bootstrapOrchestrator, detachedAtStart,
      specsDir: "/tmp", cwdOverride: "/tmp", degradedTimeoutMs: 0, probeRuntimes: async () => ({ claudeCode: "ok", codex: "ok" }), log: () => {},
      restoreLostKernel: rigId => automatic = restoreExistingRigUnattended({ rigRepo, snapshotRepo, snapshotCapture, restoreOrchestrator,
        runtimeAdapters: { "claude-code": adapter } as never, tmuxAdapter: tmux }, rigId, () => true),
    });
    const up = () => app.request(control === "explorer" ? `/api/rigs/${rig.id}/up` : "/api/up", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceRef: "kernel" }),
    });
    const change = () => {
      if (control.startsWith("owner")) {
        const replacement = sessionRegistry.registerSession(agentId!, agentName);
        sessionRegistry.updateStatus(replacement.id, "detached");
        // The same native conversation is still a different occupant.
        sessionRegistry.updateResumeToken(replacement.id, "claude_id", agentToken, "scrape");
      } else if (control.startsWith("undrained")) {
        db.prepare("UPDATE seat_pool_slots SET phase = 'live' WHERE node_id = ?").run(agentId);
      } else if (control === "binding-during-check") {
        sessionRegistry.updateBinding(agentId!, { tmuxSession: "another-agent@kernel", tmuxPane: "%9999" });
      } else if (control === "stopped-during-check") {
        sessionRegistry.markIntentionallyStopped(agentSessionId!);
      } else if (control === "terminal") {
        live.add(agentName);
      } else if (control === "unlaunched") {
        rigRepo.addNode(rig.id, "another.agent", { runtime: "claude-code", cwd: "/tmp", podId: "pod1078" });
      } else if (control === "transport-unavailable") {
        vi.mocked(tmux.probeSession).mockImplementation(async name => name === agentName
          ? { state: "transport_unavailable", cause: "fixture: tmux transport unavailable for this probe" }
          : { state: live.has(name) ? "present" : "absent" });
        // Use the production boolean adapter: unavailable is false, but does not prove absence.
        vi.mocked(tmux.hasSession).mockImplementation(name => TmuxAdapter.prototype.hasSession.call(tmux, name));
      } else if (control === "unreadable-slot") {
        vi.spyOn(SeatPoolSlotsRepository.prototype, "isDrainedPoolNode").mockImplementationOnce(() => { throw new Error("SQLITE_IOERR: disk I/O error"); });
      }
    };
    let tracker;
    try {
      tracker = await boot();
      if (mode === "drained-stopped-boot") {
        // A seat stop's exited session makes the kernel "stopped": daemon start doesn't restore it at all.
        expect(tracker.getStatus().kernelState).toBe("skipped");
        expect(automatic).toBeUndefined();
        return;
      }
      expect(tracker.getStatus().kernelState).toBe("booting");
      await atLaunch;
      let response: Response;
      if (mode.endsWith("-after")) {
        release();
        expect(await automatic).toEqual({ errors: [] });
        if (control.endsWith("during-check")) {
          vi.mocked(tmux.hasSession).mockImplementationOnce(async name => { change(); return live.has(name); });
        } else change();
        response = await up();
      } else {
        // The same restore, asked for by hand while the automatic one runs.
        const manual = up();
        await new Promise<void>(r => setTimeout(r, 20));
        if (control) change();
        release();
        response = await manual;
        expect(await automatic).toEqual({ errors: [] });
      }
      const body = await response.json();
      const completed = db.prepare("SELECT payload FROM events WHERE type = 'restore.completed'").all() as Array<{ payload: string }>;
      // A request that doesn't join is its own restore attempt (below), so it records its own completion.
      expect(completed).toHaveLength(refuses && control !== "unlaunched" ? 2 : 1);
      if (agentId) expect(JSON.parse(completed[0]!.payload).result.keptDown).toEqual([
        { nodeId: agentId, logicalId: "operator.agent-s1", reason: "drained pool agent, not started" },
      ]);
      if (refuses) {
        expect(JSON.stringify(body)).not.toContain("no second restore");
        if (control === "unlaunched") {
          expect(response.status).toBe(404);
          expect(body.code).toBe("no_snapshot");
          expect(tmux.createSession).toHaveBeenCalledTimes(1);
          return;
        }
        // Not joined: the request restores the rig as it is now. The kernel's live operator is left as it is and named, and
        // nothing is stopped. Only a seat that is down and eligible is launched: the pool agent once it's undrained, or the
        // seat whose first launch failed. A drained agent stays down.
        expect(response.status, JSON.stringify(body)).toBe(200);
        expect(body.leftInPlace).toEqual([expect.objectContaining({ logicalId: "operator.agent", sessionName: name })]);
        expect(tmux.killSession).not.toHaveBeenCalled();
        const undrained = control.startsWith("undrained");
        expect(tmux.createSession).toHaveBeenCalledTimes(undrained ? 2 : control === "partial" ? 3 : 1);
        if (undrained) expect(body.nodes.map((n: { logicalId: string }) => n.logicalId)).toEqual(["operator.agent-s1"]);
        else if (agentId) expect(body.keptDown).toEqual([expect.objectContaining({ logicalId: "operator.agent-s1" })]);
        if (control === "partial") expect(JSON.parse(completed[0]!.payload).result.rigResult).toBe("partially_restored");
        return;
      }
      expect(response.status, JSON.stringify(body)).toBe(200);
      expect(body).toMatchObject({ status: "restored", rigResult: "fully_restored" });
      expect(body.warnings[0]).toContain("no second restore was started");
      expect(JSON.stringify(body)).not.toMatch(/rig down|guard_target_changed|rig_not_stopped/);
      expect(tmux.createSession).toHaveBeenCalledTimes(1);
      // The joined request made neither a second restore nor another snapshot, and did not wake the pool agent.
      expect(db.prepare("SELECT COUNT(*) AS n FROM snapshots WHERE kind = 'pre_restore'").get()).toEqual({ n: 1 });
      if (agentId) {
        expect(live.has(agentName)).toBe(false);
        expect(db.prepare("SELECT id, status FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1").get(agentId))
          .toEqual({ id: agentSessionId, status: "detached" });
        expect(new SeatPoolSlotsRepository(db).isDrainedPoolNode(agentId)).toBe(true);
      }
    } finally { release(); tracker?.stop(); vi.restoreAllMocks(); db.close(); }
  });
});
