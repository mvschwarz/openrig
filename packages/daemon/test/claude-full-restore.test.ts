import { afterEach, describe, expect, it, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import { CheckpointStore } from "../src/domain/checkpoint-store.js";
import { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { SeatIdentityReconciler } from "../src/domain/seat-identity-reconciler.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import type { ClaudeManagedLaunch } from "../src/domain/claude-managed-launch.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

// Shape of Fleet's Claude 2.1.220 auto-mode screen after full down/up:
// the header has scrolled out; the empty prompt and mode footer remain.
const autoScreen = "Restored conversation\n────────────────\n❯\u00a0\n────────────────\n  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents\n   ✘ Auto-update failed: no write permission to npm prefix · Run claude doctor\n  ● high · /effort\n";
const token = "00000000-0000-4000-8000-000000000006";

describe("managed Claude full down/up", () => {
  const dbs: ReturnType<typeof createFullTestDb>[] = [];
  afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

  it.each(["exact", "native", "bare-shell", "wrong-token", "unobserved-pane-process", "ambiguous"])(
    "keeps identity proof separate from ordinary delivery: %s", async (mode) => {
      const db = createFullTestDb(); dbs.push(db);
      const rigRepo = new RigRepository(db);
      const sessionRegistry = new SessionRegistry(db);
      const eventBus = new EventBus(db);
      const snapshotRepo = new SnapshotRepository(db);
      const checkpointStore = new CheckpointStore(db);
      const snapshotCapture = new SnapshotCapture({ db, rigRepo, sessionRegistry, eventBus, snapshotRepo, checkpointStore });
      const rig = rigRepo.createRig("restore-test");
      db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("restore-pod", rig.id, "Test");
      const node = rigRepo.addNode(rig.id, "test.c", { runtime: "claude-code", podId: "restore-pod" });
      new NativePermissionStore(db).write(node.id, { runtime: "claude-code", mode: "auto" }, "fixture", "retained Fleet posture");
      const name = "test-c@restore-test";
      const old = sessionRegistry.registerSession(node.id, name);
      sessionRegistry.updateStatus(old.id, "running");
      sessionRegistry.updateResumeToken(old.id, "claude_id", token, "scrape");
      sessionRegistry.updateBinding(node.id, { tmuxSession: name, tmuxPane: "%old" });
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
      let live = true;
      const tmux = {
        hasSession: vi.fn(async () => live),
        probeSession: vi.fn(async () => ({ state: live ? "present" : "absent" })),
        killSession: vi.fn(async () => { live = false; return { ok: true }; }),
        createSession: vi.fn(async () => { live = true; return { ok: true }; }),
        listSessions: vi.fn(async () => live ? [{ name }] : []),
        listWindows: vi.fn(async () => []),
        listPanes: vi.fn(async () => (mode === "ambiguous" ? ["%new", "%other"] : ["%new"]).map(id => ({ id, index: 0, cwd: "/", width: 80, height: 24, active: true }))),
        getPanePid: vi.fn(async () => mode === "unobserved-pane-process" ? 999 : 100),
        getPaneCommand: vi.fn(async () => mode === "bare-shell" ? "bash" : "sh"),
        capturePaneContent: vi.fn(async () => autoScreen),
        sendText: vi.fn(async () => ({ ok: true })),
        sendShellCommand: vi.fn(async () => ({ ok: true })),
        sendKeys: vi.fn(async () => ({ ok: true })),
      } as unknown as TmuxAdapter;
      const startedAt = "Thu Oct  1 05:53:16 2026";
      const listProcesses = async () => [
        { pid: 100, ppid: 1, pgid: 100, tpgid: mode === "bare-shell" ? 100 : 101, executableName: "bash", command: "-bash", startedAt },
        ...(mode === "bare-shell" ? [] : [{ pid: 101, ppid: 100, pgid: 101, tpgid: 101, executableName: "sh", command: "/bin/sh /tmp/fixture-launch.txt", startedAt }]),
        ...(mode === "bare-shell" ? [] : [{ pid: 102, ppid: 101, pgid: 101, tpgid: 101, executableName: mode === "native" ? "2.1.285" : "claude", command: `${mode === "native" ? "/fixture/.local/share/claude/versions/2.1.285" : "/opt/claude.exe"} --permission-mode auto --resume ${mode === "wrong-token" ? "different" : token} --name ${name}`, startedAt }]),
      ];
      // Real teardown captures the running occupant, exits the old row and clears bindings.
      const down = await new RigTeardownOrchestrator({ db, rigRepo, sessionRegistry, eventBus, snapshotCapture, tmuxAdapter: tmux }).teardown(rig.id);
      expect(down.errors).toEqual([]);
      expect(down.sessionsKilled).toBe(1);
      expect(snapshotRepo.getSnapshot(down.snapshotId!)?.kind).toBe("auto-pre-down");
      expect(sessionRegistry.getBindingForNode(node.id)).toBeNull();
      const adapter = new ClaudeCodeAdapter({ tmux, listProcesses, sleep: async () => {},
        claudeManagedLaunch: { prepare: async () => ({ command: (args: readonly string[]) => `claude ${args.join(" ")}`, assertCurrent: () => {}, configDir: "/fixture", executable: mode === "native" ? "/fixture/.local/share/claude/versions/2.1.285" : "/opt/claude.exe" }) } as unknown as ClaudeManagedLaunch,
        fsOps: {
        exists: () => false, readFile: () => "", writeFile: () => {}, mkdirp: () => {}, copyFile: () => {},
      } });
      const nodeLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux });
      const restore = new RestoreOrchestrator({ db, rigRepo, sessionRegistry, eventBus, snapshotRepo, snapshotCapture,
        checkpointStore, nodeLauncher, tmuxAdapter: tmux, claudeResume: new ClaudeResumeAdapter(tmux),
        codexResume: new CodexResumeAdapter(tmux), listProcesses });
      const up = await restore.restore(down.snapshotId!, { adapters: { "claude-code": adapter } });
      expect(up.ok).toBe(true);
      if (!up.ok) throw new Error(up.message);
      const latest = db.prepare("SELECT id, status, startup_status, resume_type, resume_token, resume_provenance FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(node.id);
      // Preserve the failed-state observation in a red run, before any later scrape.
      expect({ outcome: up.result.nodes[0], latest }).toMatchObject({
        // Main includes #264's exact wrapper identity reconciliation.
        // Both conventional and native-install executables must prove the expected identity.
        outcome: { status: (mode === "exact" || mode === "native") ? "resumed" : "attention_required" },
        latest: (mode === "exact" || mode === "native")
          ? { status: "running", startup_status: "ready", resume_type: "claude_id", resume_token: token, resume_provenance: "scrape" }
          : { status: "running", startup_status: "attention_required", resume_token: token, resume_provenance: null },
      });
      expect(latest).not.toMatchObject({ id: old.id });
      expect(tmux.sendShellCommand).toHaveBeenCalledExactlyOnceWith(name, `claude --permission-mode auto --resume ${token} --name ${name}`, expect.any(Function));
      expect(db.prepare("SELECT status, resume_token FROM sessions WHERE id = ?").get(old.id)).toEqual({ status: "exited", resume_token: token });
      if (mode === "exact" || mode === "native") {
        // An exact resume types one input, the resumed conversation's notice (startup-orchestrator.ts), submitted once: the
        // whole of it is the notice, so no identity challenge or other startup input rides along.
        expect(tmux.sendText).toHaveBeenCalledTimes(1);
        const typed = String(vi.mocked(tmux.sendText).mock.calls[0]![1]);
        expect(typed).toMatch(/^Your existing conversation has resumed\. /);
        expect(typed).toMatch(/being away doesn't by itself need new approval\.$/);
        expect(tmux.sendKeys).toHaveBeenCalledTimes(1);
      } else {
        expect(tmux.sendText).not.toHaveBeenCalled();
        expect(tmux.sendKeys).not.toHaveBeenCalled();
      }
      await new SeatIdentityReconciler({ db, tmux, listProcesses }).reconcileAll();
      vi.mocked(tmux.sendText).mockClear(); vi.mocked(tmux.sendKeys).mockClear();
      const transport = new SessionTransport({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux, listProcesses, sleep: async () => {} });
      const sent = await transport.send(name, "ordinary restored message");
      // Ordinary delivery warns on token-only uncertainty, even though strict
      // restore above still reports attention_required. This does not prove
      // either conversation is current or that a /clear happened.
      const unverified = mode === "wrong-token" || mode === "unobserved-pane-process";
      const delivers = mode === "exact" || mode === "native" || unverified;
      expect(sent, JSON.stringify(sent)).toMatchObject({ ok: delivers });
      if (unverified) expect(sent.warning).toContain("without verified native identity");
      if (mode === "wrong-token") {
        expect(sent.warning).toContain("current conversation is unverified");
        expect(db.prepare("SELECT startup_status FROM sessions WHERE id = ?").get((latest as { id: string }).id))
          .toEqual({ startup_status: "attention_required" });
      }
      if (mode !== "exact") expect(sent.reason).not.toBe("tmux_unavailable");
      expect(tmux.sendText).toHaveBeenCalledTimes(delivers ? 1 : 0);
      expect(tmux.sendKeys).toHaveBeenCalledTimes(delivers ? 1 : 0);
    },
  );
});

// A pod-aware resume rolls a seat back as unresumable only on the runtime's own report that the
// conversation doesn't exist, and waits for a decision with the one step that starts it fresh. A Claude
// that returns to its shell for another reason stays failed, with its pane and binding kept so its
// output can still be read.
describe("pod-aware Claude resume failure outcomes", () => {
  const dbs: ReturnType<typeof createFullTestDb>[] = [];
  afterEach(() => { for (const db of dbs.splice(0)) db.close(); });
  const shellScreens: Record<string, string> = {
    missing: `$ claude --resume ${token}\nNo conversation found with session ID: ${token}\nuser@host:~/project$ `,
    "generic-exit": `$ claude --resume ${token}\nError: Claude exited before its interface opened\nuser@host:~/project$ `,
  };

  it.each(["generic-exit", "missing", "attention", "success"])("%s", async (mode) => {
    const db = createFullTestDb(); dbs.push(db);
    const rigRepo = new RigRepository(db);
    const sessionRegistry = new SessionRegistry(db);
    const eventBus = new EventBus(db);
    const snapshotRepo = new SnapshotRepository(db);
    const checkpointStore = new CheckpointStore(db);
    const snapshotCapture = new SnapshotCapture({ db, rigRepo, sessionRegistry, eventBus, snapshotRepo, checkpointStore });
    const rig = rigRepo.createRig("restore-test");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("restore-pod", rig.id, "Test");
    const node = rigRepo.addNode(rig.id, "test.c", { runtime: "claude-code", podId: "restore-pod" });
    new NativePermissionStore(db).write(node.id, { runtime: "claude-code", mode: "auto" }, "fixture", "retained posture");
    const name = "test-c@restore-test";
    const old = sessionRegistry.registerSession(node.id, name);
    sessionRegistry.updateStatus(old.id, "running");
    sessionRegistry.updateResumeToken(old.id, "claude_id", token, "scrape");
    sessionRegistry.updateBinding(node.id, { tmuxSession: name, tmuxPane: "%old" });
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
    const atShell = mode === "generic-exit" || mode === "missing";
    let live = true;
    const tmux = {
      hasSession: vi.fn(async () => live),
      probeSession: vi.fn(async () => ({ state: live ? "present" : "absent" })),
      killSession: vi.fn(async () => { live = false; return { ok: true }; }),
      createSession: vi.fn(async () => { live = true; return { ok: true }; }),
      listSessions: vi.fn(async () => live ? [{ name }] : []),
      listWindows: vi.fn(async () => []),
      listPanes: vi.fn(async () => live ? [{ id: "%new", index: 0, cwd: "/", width: 80, height: 24, active: true }] : []),
      getPanePid: vi.fn(async () => 100),
      getPaneCommand: vi.fn(async () => atShell ? "bash" : "sh"),
      // A killed session has no screen to read.
      capturePaneContent: vi.fn(async () => !live ? null : atShell ? shellScreens[mode] : autoScreen),
      sendText: vi.fn(async () => ({ ok: true })),
      sendShellCommand: vi.fn(async () => ({ ok: true })),
      sendKeys: vi.fn(async () => ({ ok: true })),
    } as unknown as TmuxAdapter;
    const startedAt = "Thu Oct  1 05:53:16 2026";
    const shell = { pid: 100, ppid: 1, pgid: 100, tpgid: mode === "success" ? 101 : 100, executableName: "bash", command: "-bash", startedAt };
    const listProcesses = async () => mode !== "success" ? [shell] : [
      shell,
      { pid: 101, ppid: 100, pgid: 101, tpgid: 101, executableName: "sh", command: "/bin/sh /tmp/fixture-launch.txt", startedAt },
      { pid: 102, ppid: 101, pgid: 101, tpgid: 101, executableName: "claude", command: `/opt/claude.exe --permission-mode auto --resume ${token} --name ${name}`, startedAt },
    ];
    const down = await new RigTeardownOrchestrator({ db, rigRepo, sessionRegistry, eventBus, snapshotCapture, tmuxAdapter: tmux }).teardown(rig.id);
    expect(down.errors).toEqual([]);
    const adapter = new ClaudeCodeAdapter({ tmux, listProcesses, sleep: async () => {},
      claudeManagedLaunch: {
        prepare: async () => ({ command: (args: readonly string[]) => `claude ${args.join(" ")}`, assertCurrent: () => {}, configDir: "/fixture", executable: "/opt/claude.exe" }),
        configPaths: () => ({ configDir: "/fixture", statePath: "/fixture/.claude.json" }),
        boundCwd: () => "/",
      } as unknown as ClaudeManagedLaunch,
      fsOps: { exists: () => false, readFile: () => "", writeFile: () => {}, mkdirp: () => {}, copyFile: () => {} } });
    const nodeLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux });
    const restore = new RestoreOrchestrator({ db, rigRepo, sessionRegistry, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher, tmuxAdapter: tmux, claudeResume: new ClaudeResumeAdapter(tmux),
      codexResume: new CodexResumeAdapter(tmux), listProcesses });
    vi.mocked(tmux.killSession).mockClear();
    const up = await restore.restore(down.snapshotId!, { adapters: { "claude-code": adapter } });
    expect(up.ok).toBe(true);
    if (!up.ok) throw new Error(up.message);
    const outcome = up.result.nodes[0]!;
    const latest = db.prepare("SELECT id, status, startup_status FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(node.id) as { id: string; status: string; startup_status: string };
    const binding = sessionRegistry.getBindingForNode(node.id);
    // The earlier conversation's token is kept in every case.
    expect(db.prepare("SELECT status, resume_type, resume_token FROM sessions WHERE id = ?").get(old.id))
      .toEqual({ status: "exited", resume_type: "claude_id", resume_token: token });

    if (mode === "generic-exit") {
      expect(outcome.status).toBe("failed");
      expect(outcome.error).toContain("pane returned to shell instead of entering Claude");
      expect(outcome.error).not.toMatch(/unresumable/i);
      expect(up.result.rigResult).toBe("failed");
      expect(tmux.killSession).not.toHaveBeenCalled();
      expect(live).toBe(true);
      expect(latest).toMatchObject({ status: "running", startup_status: "failed" });
      expect(binding).toMatchObject({ tmuxSession: name, tmuxPane: "%new" });
    } else if (mode === "missing") {
      // The launch's own token, for a seat stopped before its first message: it pauses, and nothing starts it fresh.
      expect(outcome.status).toBe("awaiting-decision");
      expect(outcome.error).toContain("Original session unresumable");
      expect(outcome.error).toContain("no conversation found for the requested session");
      expect(outcome.error).toContain("no session is running. If this Claude Code may be older than the one that saved the conversation, update it and retry the restore. OpenRig's records can't tell");
      expect(outcome.error).toContain(`If you know this seat was never used, nothing is lost by starting only this seat fresh, in one step: rig seat launch '${node.logicalId}@restore-test' --fresh --reason "<why>".`);
      expect(up.result.warnings ?? []).not.toEqual(expect.arrayContaining([expect.stringContaining("started fresh")]));
      expect(tmux.sendShellCommand).toHaveBeenCalledTimes(1);
      expect(up.result.rigResult).toBe("partially_restored");
      expect(tmux.killSession).toHaveBeenCalledExactlyOnceWith(name);
      expect(live).toBe(false);
      expect(latest).toMatchObject({ status: "superseded", startup_status: "failed" });
      expect(binding).toBeNull();
    } else if (mode === "attention") {
      expect(outcome.status).toBe("attention_required");
      expect(tmux.killSession).not.toHaveBeenCalled();
      expect(latest).toMatchObject({ status: "running", startup_status: "attention_required" });
      expect(binding).toMatchObject({ tmuxSession: name, tmuxPane: "%new" });
    } else {
      expect(outcome.status).toBe("resumed");
      expect(tmux.killSession).not.toHaveBeenCalled();
      expect(latest).toMatchObject({ status: "running", startup_status: "ready" });
      expect(binding).toMatchObject({ tmuxSession: name, tmuxPane: "%new" });
    }
  });
});
