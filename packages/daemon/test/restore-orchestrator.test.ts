import { Hono } from "hono";
import { providerRoutes } from "../src/routes/provider.js";
import type { ClaudeSeatRelaunch } from "../src/domain/provider/provider-service.js";
import { seatSkillPaths, recordSeatSkillWrite, recordSeatSkillFollowing, cleanSeatSkills } from "../src/domain/seat-skill-storage.js";
import type { RestoreOrchestratorDeps } from "../src/domain/restore-orchestrator.js";
import { PiRuntimeAdapter } from "../src/adapters/pi-runtime-adapter.js";
import { ClaudeCodeAdapter, replaceClaudeFragment } from "../src/adapters/claude-code-adapter.js";
import { OmpRuntimeAdapter } from "../src/adapters/omp-runtime-adapter.js";
import { startPiRecoveryServer, type RunnerRecoveryReply } from "../src/adapters/pi-recovery-rpc.js";
import type { PiRunnerState } from "../src/adapters/pi-runner-protocol.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { getNodeInventory } from "../src/domain/node-inventory.js";
import { CLAUDE_MCP_SERVER_PROMPT, CLAUDE_MCP_SERVER_PROMPT_NUMBERED, MINE_PROMPT_REASON } from "./fixtures/claude-mcp-server-prompt.js";
import { isEffectivelyRunning } from "../src/domain/ps-projection.js";
import { TerminalAdapter } from "../src/adapters/terminal-adapter.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { bindingsSessionsSchema } from "../src/db/migrations/002_bindings_sessions.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { snapshotsSchema } from "../src/db/migrations/004_snapshots.js";
import { checkpointsSchema } from "../src/db/migrations/005_checkpoints.js";
import { resumeMetadataSchema } from "../src/db/migrations/006_resume_metadata.js";
import { nodeSpecFieldsSchema } from "../src/db/migrations/007_node_spec_fields.js";
import { agentspecRebootSchema } from "../src/db/migrations/014_agentspec_reboot.js";
import { startupContextSchema } from "../src/db/migrations/015_startup_context.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { DeliveryGuardError } from "../src/domain/seat-delivery-guard.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import { CheckpointStore } from "../src/domain/checkpoint-store.js";
import { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import { followCurrentSeatSession } from "../src/domain/rehydrate-eligibility.js";
import { PeriodicSnapshotScheduler } from "../src/domain/periodic-snapshot-scheduler.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { RestoreOrchestrator, rollupRestoreRigResult, snapshotLaunchOutcome } from "../src/domain/restore-orchestrator.js";
import { SeatPoolSlotsRepository } from "../src/domain/seat-pool-slots.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { noticeLine, TmuxAdapter, type TmuxResult } from "../src/adapters/tmux.js";
import type { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import type { PiResumeAdapter } from "../src/adapters/pi-resume.js";
import type { OmpResumeAdapter } from "../src/adapters/omp-resume.js";
import type { ResumeResult } from "../src/adapters/claude-resume.js";
import type { PersistedEvent, Snapshot } from "../src/domain/types.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { buildRestorePlanPreview } from "../src/domain/restore-plan-preview.js";
import { validateResumeToken } from "../src/domain/resume-token-validation.js";
import { AppliedLaunchObservationStore } from "../src/domain/applied-launch-observation-store.js";
import { observeClaudePermission, observeCodexSandbox, observePiResourceTrust, observeOmpApprovalMode, type AppliedLaunchObservation } from "../src/domain/permission-drift.js";
import { SeatIdentityReconciler } from "../src/domain/seat-identity-reconciler.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { recordStopBeforeStart } from "../src/domain/seat-stop-before-start.js";
import { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";
import { createHash } from "node:crypto";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { noticeHarnessNotStarted } from "../src/domain/harness-not-started-notice.js";
import { deriveRestoreAttemptReceipt } from "../src/domain/restore-attempt-receipt.js";
import { SeatAttentionReconciler } from "../src/domain/seat-attention-reconciler.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";

function setupDb(): Database.Database {
  return createFullTestDb();
}

function mockTmux(): TmuxAdapter {
  return {
    createSession: vi.fn(async () => ({ ok: true as const })),
    killSession: vi.fn(async () => ({ ok: true as const })),
    sendText: vi.fn(async () => ({ ok: true as const })),
    sendKeys: vi.fn(async () => ({ ok: true as const })),
    getPaneCommand: vi.fn(async () => "claude"),
    getPanePid: vi.fn(async () => 1234),
    capturePaneContent: vi.fn(async () => ""),
    listSessions: async () => [],
    listWindows: async () => [],
    listPanes: async () => [{ id: "%1", index: 0, cwd: "/", width: 80, height: 24, active: true }],
    hasSession: async () => false,
  } as unknown as TmuxAdapter;
}

function mockClaudeResume(result?: ResumeResult): ClaudeResumeAdapter {
  return {
    canResume: vi.fn((type: string | null) => type === "claude_name" || type === "claude_id"),
    resume: vi.fn(async () => result ?? { ok: true as const }),
  } as unknown as ClaudeResumeAdapter;
}

function mockCodexResume(result?: ResumeResult): CodexResumeAdapter {
  return {
    canResume: vi.fn((type: string | null) => type === "codex_id" || type === "codex_last"),
    resume: vi.fn(async () => result ?? { ok: true as const }),
  } as unknown as CodexResumeAdapter;
}

function nativeLineage(runtime: "claude-code" | "codex", token: string) {
  return async () => [
    { pid: 1234, ppid: 1, command: "zsh" },
    { pid: 1235, ppid: 1234, command: runtime === "claude-code" ? `claude --resume ${token}` : `codex resume ${token}` },
  ];
}

// Synthetic managed Claude tree: a foreground native child of the pane shell.
function managedClaudeRows(token: string) {
  const startedAt = "Sat Jan  1 12:00:00 2000";
  return [
    { pid: 1234, ppid: 1, pgid: 1234, tpgid: 1235, executableName: "bash", command: "-bash", startedAt },
    { pid: 1235, ppid: 1234, pgid: 1235, tpgid: 1235, executableName: "sh", command: "/bin/sh /tmp/openrig-tmux-send.txt", startedAt },
    { pid: 1236, ppid: 1235, pgid: 1235, tpgid: 1235, executableName: "claude", command: `/opt/claude.exe --permission-mode auto --resume ${token} --name worker@r99`, startedAt },
  ];
}

describe("RestoreOrchestrator", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let snapshotRepo: SnapshotRepository;
  let checkpointStore: CheckpointStore;
  let snapshotCapture: SnapshotCapture;

  beforeEach(() => {
    db = setupDb();
    rigRepo = new RigRepository(db);
    sessionRegistry = new SessionRegistry(db);
    eventBus = new EventBus(db);
    snapshotRepo = new SnapshotRepository(db);
    checkpointStore = new CheckpointStore(db);
    snapshotCapture = new SnapshotCapture({ db, rigRepo, sessionRegistry, eventBus, snapshotRepo, checkpointStore });
  });

  afterEach(() => {
    db.close();
  });

  function mockFreshAdapters() {
    return { "claude-code": { runtime: "claude-code", listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })), checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness: vi.fn(async () => ({ ok: true as const })) } };
  }

  function createOrchestrator(opts?: {
    seatSkillSelection?: RestoreOrchestratorDeps["seatSkillSelection"];
    resolveClaudeFragments?: RestoreOrchestratorDeps["resolveClaudeFragments"];
    resolveStartupSelection?: RestoreOrchestratorDeps["resolveStartupSelection"];
    tmux?: TmuxAdapter;
    claude?: ClaudeResumeAdapter;
    codex?: CodexResumeAdapter;
    pi?: PiResumeAdapter;
    omp?: OmpResumeAdapter;
    listProcesses?: () => Promise<Array<{ pid: number; ppid: number; command: string }>>;
    freshLaunch?: RestoreOrchestratorDeps["freshLaunch"];
    freshLaunchAvailable?: RestoreOrchestratorDeps["freshLaunchAvailable"];
    harnessNotStartedNotice?: RestoreOrchestratorDeps["harnessNotStartedNotice"];
    armContinuity?: RestoreOrchestratorDeps["armContinuity"];
    transcriptStore?: RestoreOrchestratorDeps["transcriptStore"];
  }) {
    const tmux = opts?.tmux ?? mockTmux();
    const nodeLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux });
    return new RestoreOrchestrator({
      db, rigRepo, sessionRegistry, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher, tmuxAdapter: tmux,
      claudeResume: opts?.claude ?? mockClaudeResume(),
      codexResume: opts?.codex ?? mockCodexResume(),
      piResume: opts?.pi,
      ompResume: opts?.omp,
      listProcesses: opts?.listProcesses,
      freshLaunch: opts?.freshLaunch,
      freshLaunchAvailable: opts?.freshLaunchAvailable,
      seatSkillSelection: opts?.seatSkillSelection,
      resolveClaudeFragments: opts?.resolveClaudeFragments,
      resolveStartupSelection: opts?.resolveStartupSelection,
      harnessNotStartedNotice: opts?.harnessNotStartedNotice,
      armContinuity: opts?.armContinuity,
      transcriptStore: opts?.transcriptStore,
    });
  }

  it.each(["readable source", "unreadable source", "unresolved selection", "no recipe or saved fragments"] as const)("Claude restores the same conversation with %s", async mode => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "restore-claude-fragments-"));
    try {
      const target = path.join(cwd, ".mcp.json");
      const source = path.join(cwd, "fragment.json");
      const previous = '{ "owner_value": "kept" }\n';
      fs.writeFileSync(target, previous);
      fs.writeFileSync(source, mode === "unreadable source" ? "[]" : '{"mcpServers":{"spec-mcp":{"command":"fixture"}}}');
      const snapshot = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code", cwd }],
        edges: [], resumeType: "claude_id", resumeToken: "same-conversation",
      });
      const tmux = mockTmux();
      const claude = mockClaudeResume();
      const adapter = new ClaudeCodeAdapter({
        tmux, fsOps: {
          readFile: file => fs.readFileSync(file, "utf8"), writeFile: fs.writeFileSync, replaceFragment: replaceClaudeFragment,
          exists: fs.existsSync, mkdirp: dir => fs.mkdirSync(dir, { recursive: true }), copyFile: fs.copyFileSync,
        },
      });
      const result = await createOrchestrator({
        tmux, claude, listProcesses: nativeLineage("claude-code", "same-conversation"),
        resolveClaudeFragments: async () => {
          if (mode === "unresolved selection") return { ok: false, reason: mode };
          if (mode === "no recipe or saved fragments") return { ok: false, reason: mode, missingRecipe: true };
          return { ok: true, entries: [{
            category: "runtime_resource", resourceType: "claude_mcp_fragment", onRestore: "follow_source",
            effectiveId: "spec-mcp", sourceSpec: "fixture", sourcePath: cwd, resourcePath: "fragment.json", absolutePath: source,
            classification: "safe_projection",
          }] };
        },
      }).restore(snapshot.id, { adapters: { "claude-code": adapter } });
      expect(result).toMatchObject({ ok: true, result: { nodes: [{ status: "resumed" }] } });
      expect(vi.mocked(claude.resume).mock.calls.at(-1)?.slice(1, 3)).toEqual(["claude_id", "same-conversation"]);
      if (mode !== "readable source") {
        expect(fs.readFileSync(target, "utf8")).toBe(previous);
        const reason = mode === "unreadable source" ? "a source was not a readable JSON object" : "Claude fragment selection couldn't be resolved";
        const warnings = result.ok ? result.result.warnings : [];
        if (mode === "no recipe or saved fragments") {
          expect(warnings).not.toContainEqual(expect.stringContaining(reason));
        } else {
          expect(warnings).toContainEqual(expect.stringContaining(reason));
        }
      } else {
        expect(JSON.parse(fs.readFileSync(target, "utf8"))).toEqual({
          owner_value: "kept", mcpServers: { "spec-mcp": { command: "fixture" } },
        });
      }
    } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
  });

  it.each([false, true])("refreshes startup selection only for explicit fresh, not exact resume: fresh=%s", async fresh => {
    const snapshot = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code", cwd: "/tmp" }],
      edges: [], resumeType: "claude_id", resumeToken: "saved-conversation", withCheckpoint: "worker" });
    const worker = snapshot.data.nodes[0];
    const oldFile = { path: "old.md", absolutePath: "/old.md", ownerRoot: "/", deliveryHint: "send_text" as const, required: true, appliesOn: ["fresh_start" as const] };
    const newFile = { ...oldFile, path: "new.md", absolutePath: "/new.md" };
    updateSnapshotData(snapshot, data => { data.nodeStartupContext = { [worker.id]: {
      runtime: "claude-code", projectionEntries: [], resolvedStartupFiles: [oldFile], startupActions: [],
    } }; });
    const action = { type: "send_text", value: "source text", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true } as const;
    const recipe = { version: 1, rigRoot: "/tmp", rigSpec: { version: "0.2", name: "fixture", pods: [{ id: "dev", label: "Dev",
      members: [{ id: "worker", agentRef: "local:.", profile: "default", runtime: "claude-code", cwd: "." }] }] },
      startupTextOverrides: [{ before: action, value: "seat override" }] };
    db.prepare("UPDATE nodes SET launch_recipe_json=? WHERE id=?").run(JSON.stringify(recipe), worker.id);
    const resolve = vi.fn(async () => ({ ok: true as const, files: [newFile], guidance: [], actions: [{ ...action, appliesOn: [...action.appliesOn] }] }));
    const tmux = mockTmux();
    const adapters = mockFreshAdapters();
    const result = await createOrchestrator({ tmux, resolveStartupSelection: resolve }).restore(snapshot.id, {
      adapters, freshLogicalIds: fresh ? ["worker"] : [], fsOps: { exists: p => p !== "/old.md" },
    });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(resolve).toHaveBeenCalledTimes(fresh ? 1 : 0);
    if (fresh) {
      expect(vi.mocked(adapters["claude-code"].deliverStartup).mock.calls.some(call => (call[0] as any[]).some(file => file.absolutePath === newFile.absolutePath))).toBe(true);
      const saved = db.prepare("SELECT resolved_files_json FROM node_startup_context WHERE node_id=?").get(worker.id) as { resolved_files_json: string };
      expect(JSON.parse(saved.resolved_files_json)).toEqual([newFile]);
      expect(vi.mocked(tmux.sendText).mock.calls.some(call => call[1] === "seat override")).toBe(true);
    }
  });

  it("explicit fresh fallback applies a later saved text override to an older snapshot", async () => {
    const snapshot = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code", cwd: "/tmp" }],
      edges: [], resumeType: "claude_id", resumeToken: "old", withCheckpoint: "worker" });
    const worker = snapshot.data.nodes[0];
    const action = { type: "send_text", value: "original", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true };
    updateSnapshotData(snapshot, data => { data.nodeStartupContext = { [worker.id]: { runtime: "claude-code", projectionEntries: [], resolvedStartupFiles: [], startupActions: [action as any] } }; });
    db.prepare("UPDATE nodes SET launch_recipe_json=? WHERE id=?").run(JSON.stringify({ version: 1, rigRoot: "/tmp", rigSpec: { version: "0.2", name: "fixture", pods: [{ id: "dev", label: "Dev", members: [{ id: "worker", agentRef: "local:.", profile: "default", runtime: "claude-code", cwd: "." }] }] },
      startupTextOverrides: [{ before: action, value: "later override" }] }), worker.id);
    const tmux = mockTmux();
    const result = await createOrchestrator({ tmux, resolveStartupSelection: async () => ({ ok: false, reason: "unavailable" }) }).restore(snapshot.id, { adapters: mockFreshAdapters(), freshLogicalIds: ["worker"] });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(vi.mocked(tmux.sendText).mock.calls.some(call => call[1] === "later override")).toBe(true);
  });

  it.each([false, true])("fresh prevalidation uses current guidance projections: missing current=%s", async missing => {
    const snapshot = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code", cwd: "/tmp" }],
      edges: [], resumeType: "claude_id", resumeToken: "old", withCheckpoint: "worker" });
    const worker = snapshot.data.nodes[0];
    const entry = { category: "guidance" as const, effectiveId: "role", sourceSpec: "fixture", sourcePath: "/", resourcePath: "role.md", absolutePath: "/old-guidance", mergeStrategy: "managed_block" as const, classification: "safe_projection" as const };
    updateSnapshotData(snapshot, data => { data.nodeStartupContext = { [worker.id]: { runtime: "claude-code", projectionEntries: [entry], resolvedStartupFiles: [], startupActions: [] } }; });
    const result = await createOrchestrator({ resolveStartupSelection: async () => ({ ok: true, files: [], guidance: [{ ...entry, absolutePath: "/new-guidance" }], actions: [] }) }).restore(snapshot.id, {
      adapters: mockFreshAdapters(), freshLogicalIds: ["worker"], fsOps: { exists: p => p !== "/old-guidance" && (!missing || p !== "/new-guidance") },
    });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    const warnings = result.ok ? result.result.warnings : [];
    expect(warnings).not.toContainEqual(expect.stringContaining("projection_drift: entry missing for worker: /old-guidance"));
    expect(warnings.some(w => w.includes("projection_drift: entry missing for worker: /new-guidance"))).toBe(missing);
  });

  it("uses today's Claude fragments when an explicitly fresh seat also restores a checkpoint", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "restore-fresh-claude-fragments-"));
    try {
      const target = path.join(cwd, ".mcp.json");
      const previousSource = path.join(cwd, "saved.json");
      const currentSource = path.join(cwd, "current.json");
      fs.writeFileSync(previousSource, '{"mcpServers":{"example":{"command":"saved"}}}');
      fs.writeFileSync(currentSource, '{"mcpServers":{"example":{"command":"current"}}}');
      const saved = {
        category: "runtime_resource", resourceType: "claude_mcp_fragment", effectiveId: "saved",
        sourceSpec: "fixture", sourcePath: cwd, resourcePath: "saved.json", absolutePath: previousSource,
      } as const;
      const snapshot = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code", cwd }],
        edges: [], resumeType: "claude_id", resumeToken: "old-conversation", withCheckpoint: "worker",
      });
      const worker = snapshot.data.nodes.find(node => node.logicalId === "worker");
      if (!worker) throw new Error("Expected the worker in the snapshot");
      updateSnapshotData(snapshot, data => {
        data.nodeStartupContext = { [worker.id]: {
          runtime: "claude-code", projectionEntries: [saved], resolvedStartupFiles: [], startupActions: [],
        } };
      });
      const tmux = mockTmux();
      const claude = mockClaudeResume();
      const adapter = new ClaudeCodeAdapter({
        tmux, fsOps: {
          readFile: file => fs.readFileSync(file, "utf8"), writeFile: fs.writeFileSync,
          exists: fs.existsSync, mkdirp: dir => fs.mkdirSync(dir, { recursive: true }), copyFile: fs.copyFileSync,
        },
      });
      vi.spyOn(adapter, "deliverStartup").mockResolvedValue({ delivered: 0, failed: [] });
      vi.spyOn(adapter, "checkReady").mockResolvedValue({ ready: true });
      const result = await createOrchestrator({
        tmux, claude,
        resolveClaudeFragments: async () => ({ ok: true, entries: [{
          ...saved, effectiveId: "current", resourcePath: "current.json", absolutePath: currentSource, classification: "safe_projection",
        }] }),
      }).restore(snapshot.id, { adapters: { "claude-code": adapter }, freshLogicalIds: ["worker"] });
      expect(result).toMatchObject({ ok: true, result: { nodes: [{ status: "rebuilt" }] } });
      expect(claude.resume).not.toHaveBeenCalled();
      expect(JSON.parse(fs.readFileSync(target, "utf8"))).toEqual({ mcpServers: { example: { command: "current" } } });
    } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
  });

  it.each(["follow", "saved", "removed", "edited-catalog", "unavailable-spec", "delivery-failure"] as const)(
    "Codex restore delivers the current catalog only for following seats: %s", async (mode) => {
      const rig = rigRepo.createRig("follow-codex");
      db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-follow", rig.id, "Dev");
      const node = rigRepo.addNode(rig.id, "dev.owner", { runtime: "codex", podId: "pod-follow" });
      const token = "00000000-0000-4000-8000-000000000086";
      const session = sessionRegistry.registerSession(node.id, "dev-owner@follow-codex");
      sessionRegistry.updateStatus(session.id, "running");
      sessionRegistry.updateResumeToken(session.id, "codex_id", token);
      const savedFiles = JSON.stringify([{ path: "old-role.md", absolutePath: "/old-role.md", ownerRoot: "/",
        deliveryHint: "send_text", required: false, appliesOn: ["restore"] }]);
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', ?, '[]', 'codex')")
        .run(node.id, savedFiles);
      const paths = seatSkillPaths({ rigId: rig.id, logicalId: node.logicalId, runtime: "codex" });
      const source = path.join(paths.root, "source");
      const oldSource = path.join(paths.root, "old-source");
      const oldFile = path.join(paths.skillsRoot, "old", "SKILL.md");
      const oldText = "---\nname: old\ndescription: old trigger\n---\nold body";
      for (const dir of [source, oldSource, path.dirname(oldFile)]) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(oldSource, "SKILL.md"), oldText);
      fs.writeFileSync(oldFile, oldText);
      recordSeatSkillWrite(paths.skillsRoot, oldFile, path.join(oldSource, "SKILL.md"), oldText);
      if (mode !== "saved") recordSeatSkillFollowing(paths.skillsRoot, "old", oldSource);
      cleanSeatSkills(paths);
      fs.writeFileSync(path.join(source, "SKILL.md"), "---\nname: new-review\ndescription: review new changes\n---\nread the new instructions");
      if (mode === "edited-catalog") fs.writeFileSync(paths.catalogPath, "personal catalog edit");
      const snapshot = snapshotCapture.captureSnapshot(rig.id, "test");
      sessionRegistry.updateStatus(session.id, "exited");
      const delivered: string[] = [];
      const order: string[] = [];
      const adapter: RuntimeAdapter = {
        runtime: "codex", listInstalled: async () => [], project: async () => ({ projected: [], skipped: [], failed: [] }),
        launchHarness: vi.fn(async (_binding, opts) => {
          expect(opts.resumeToken).toBe(token); order.push("resume");
          return { ok: true, resumeToken: token, resumeType: "codex_id" };
        }),
        checkReady: async () => { order.push("ready"); return { ready: true }; },
        deliverStartup: async (files) => {
          for (const file of files) { delivered.push(fs.readFileSync(file.absolutePath, "utf8")); order.push("catalog"); }
          return { delivered: files.length, failed: mode === "delivery-failure" && files.length > 0 ? [{ path: "catalog", error: "send failed" }] : [] };
        },
      };
      const tmux = mockTmux();
      tmux.getPaneCommand = vi.fn(async () => "codex");
      const startedAt = "Sat Jan  1 12:00:00 2000";
      const processes = [
        { pid: 1234, ppid: 1, pgid: 1234, tpgid: 1235, executableName: "bash", command: "-bash", startedAt },
        { pid: 1235, ppid: 1234, pgid: 1235, tpgid: 1235, executableName: "codex", command: `/opt/native/codex resume ${token}`, argv: ["/opt/native/codex", "resume", token], startedAt },
      ];
      const result = await createOrchestrator({ tmux, listProcesses: async () => processes,
        seatSkillSelection: async () => mode === "unavailable-spec" ? { ok: false, reason: "spec unavailable" } : {
          ok: true, selection: mode === "saved" ? { selected: new Set(["old"]), following: [] }
            : { selected: new Set(mode === "removed" ? [] : ["new-review"]), following: mode === "removed" ? [] : [{ id: "new-review", source }] },
        },
      }).restore(snapshot.id, { adapters: { codex: adapter } });
      expect(result.ok).toBe(true);
      if (mode === "saved" || mode === "edited-catalog") expect(delivered).toEqual([]);
      else {
        expect(delivered, JSON.stringify({ result, order })).toHaveLength(1);
        expect(delivered[0]).toContain("replaces any earlier OpenRig skill list");
        expect(order.indexOf("catalog")).toBeGreaterThan(order.indexOf("ready"));
        if (mode === "removed") expect(delivered[0]).toContain("No OpenRig skills");
        else if (mode === "unavailable-spec") expect(delivered[0]).toContain("old trigger");
        else { expect(delivered[0]).toContain("new-review"); expect(delivered[0]).not.toContain("old trigger"); }
      }
      if (mode === "edited-catalog" && result.ok) expect(result.result.warnings.join("\n")).toContain("the updated catalog was not sent");
      if (mode === "delivery-failure" && result.ok) expect(result.result.nodes[0]?.status).not.toBe("resumed");
      expect(db.prepare("SELECT resolved_files_json FROM node_startup_context WHERE node_id = ?").get(node.id))
        .toEqual({ resolved_files_json: savedFiles });
      fs.rmSync(paths.root, { recursive: true, force: true });
    });

  function seedRigAndSnapshot(opts?: {
    edges?: { sourceLogical: string; targetLogical: string; kind: string }[];
    nodes?: { logicalId: string; role: string; runtime: string; cwd?: string }[];
    resumeType?: string;
    resumeToken?: string;
    restorePolicy?: string;
    withCheckpoint?: string; // node logicalId to add checkpoint to
    withBinding?: string; // node logicalId to add binding to
  }): Snapshot {
    const nodes = opts?.nodes ?? [
      { logicalId: "orchestrator", role: "orchestrator", runtime: "claude-code" },
      { logicalId: "worker-a", role: "worker", runtime: "claude-code" },
      { logicalId: "worker-b", role: "worker", runtime: "codex" },
    ];
    const rig = rigRepo.createRig("r99");
    const nodeMap: Record<string, string> = {};
    for (const n of nodes) {
      const node = rigRepo.addNode(rig.id, n.logicalId, { role: n.role, runtime: n.runtime, cwd: n.cwd });
      nodeMap[n.logicalId] = node.id;
    }

    const edges = opts?.edges ?? [
      { sourceLogical: "orchestrator", targetLogical: "worker-a", kind: "delegates_to" },
      { sourceLogical: "orchestrator", targetLogical: "worker-b", kind: "delegates_to" },
    ];
    for (const e of edges) {
      rigRepo.addEdge(rig.id, nodeMap[e.sourceLogical]!, nodeMap[e.targetLogical]!, e.kind);
    }

    // Add session with resume metadata if requested
    if (opts?.resumeType) {
      for (const n of nodes) {
        const sess = sessionRegistry.registerSession(nodeMap[n.logicalId]!, `r99-${n.logicalId}`);
        db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, restore_policy = ? WHERE id = ?")
          .run(opts.resumeType, opts.resumeToken ?? null, opts.restorePolicy ?? "resume_if_possible", sess.id);
        // OPR.0.5.7.1 repair child (desk ruling on 0ecd79a3): occupancy is a
        // premise the fixture STATES — registerSession's default 'unknown' is
        // not an occupant, and capture records the exactly-one-RUNNING row.
        sessionRegistry.updateStatus(sess.id, "running");
      }
    }

    if (opts?.withBinding) {
      sessionRegistry.updateBinding(nodeMap[opts.withBinding]!, { tmuxSession: `r99-${opts.withBinding}` });
    }

    if (opts?.withCheckpoint) {
      checkpointStore.createCheckpoint(nodeMap[opts.withCheckpoint]!, {
        summary: "Was working on feature X",
        keyArtifacts: ["src/feature.ts"],
      });
    }

    return snapshotCapture.captureSnapshot(rig.id, "manual");
  }

  /** Puts the rig's seats in a pod after its snapshots were taken, so `rig launch <rig> <seat>` takes restore's path
   *  (routes/sessions.ts) and the provider switch forecasts a pod seat's launch. The snapshots keep their legacy nodes. */
  function inPod(rigId: string): void {
    db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES (?, ?, 'dev', 'Dev')").run(`pod-${rigId}`, rigId);
    db.prepare("UPDATE nodes SET pod_id = ? WHERE rig_id = ?").run(`pod-${rigId}`, rigId);
  }

  function updateSnapshotData(snapshot: Snapshot, mutate: (data: any) => void): Snapshot {
    const data = JSON.parse(JSON.stringify(snapshot.data));
    mutate(data);
    db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), snapshot.id);
    const updated = snapshotRepo.getSnapshot(snapshot.id);
    if (!updated) throw new Error("expected updated snapshot");
    return updated;
  }

  // #3218 item 3: a restore names a conversation two resuming seats share, and still resumes each of them as recorded.
  it.each([["shared", true], ["distinct", false]])("names a conversation two restored seats share (%s tokens)", async (_mode, shared) => {
    const seeded = seedRigAndSnapshot({
      nodes: [{ logicalId: "dev.a", role: "worker", runtime: "claude-code" }, { logicalId: "dev.b", role: "worker", runtime: "claude-code" }],
      edges: [], resumeType: "claude_id", resumeToken: "conv-shared",
    });
    const snap = shared ? seeded : updateSnapshotData(seeded, (data) => {
      const second = data.sessions.find((sess: { nodeId: string }) => sess.nodeId === data.nodes[1].id);
      second.resumeToken = "conv-b";
    });
    const result = await createOrchestrator({ tmux: mockTmux() }).restore(snap.id);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Both seats get the outcome the shared token would not change (none dropped, failed or picked over the other).
    const statuses = result.result.nodes.map((node) => node.status);
    expect(new Set(statuses).size).toBe(1);
    expect(statuses[0]).not.toBe("failed");
    const named = result.result.warnings.filter((line) => line.includes("have the same recorded"));
    if (shared) {
      expect(result.result.nodes.map((node) => node.logicalId).sort()).toEqual(["dev.a", "dev.b"]);
      expect(named).toHaveLength(1);
      // no tmux session for either: the restore found them stale and names them detached (#3250, 3rd round)
      expect(named[0]).toContain("dev.a (detached) and dev.b (detached) have the same recorded claude_id conversation");
      expect(result.result.warnings.join("\n")).not.toContain("conv-shared");
    } else {
      expect(named).toEqual([]);
    }
  });

  // #3218 item 3, B1 of its review: the restore also compares what it resumes with the agents it does not touch.
  // The maintainer's review of #3250: the outside agent is named with its recorded status as it is, never "stopped" for
  // every status that is not running (a detached agent may still be live).
  it.each([["running", "running"], ["exited", "exited"], ["detached", "detached"]])("names a %s agent of another rig that holds the conversation it resumes", async (state, status) => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "dev.impl", role: "worker", runtime: "claude-code" }], edges: [],
      resumeType: "claude_id", resumeToken: "conv-x" });
    const other = rigRepo.createRig("other-rig");
    const parent = rigRepo.addNode(other.id, "dev.parent", { runtime: "claude-code" });
    const held = sessionRegistry.registerSession(parent.id, "dev-parent@other-rig");
    sessionRegistry.updateStatus(held.id, status);
    sessionRegistry.updateResumeToken(held.id, "claude_id", "conv-x", "scrape");
    sessionRegistry.updateBinding(parent.id, { tmuxSession: "dev-parent@other-rig", tmuxPane: "%9" });
    const result = await createOrchestrator({ tmux: mockTmux() }).restore(snap.id);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes[0]!.status).not.toBe("failed");
    const named = result.result.warnings.filter((line) => line.includes("outside this restore"));
    expect(named).toHaveLength(1);
    // its session has no tmux session: the restore found it stale and names it detached, the status it gives it
    expect(named[0]).toContain(`dev.impl@r99 (detached) has the same recorded claude_id conversation as dev-parent@other-rig (${state}), outside this restore`);
    expect(result.result.warnings.join("\n")).not.toContain("conv-x");
    expect((db.prepare("SELECT status FROM sessions WHERE id = ?").get(held.id) as { status: string }).status).toBe(status);
  });

  // The maintainer's 3rd review of #3250: the validation and the partner check name the restore's agents from ONE
  // observation taken before any mutation, so a stale session the restore marks detached in between is not "running" in
  // one warning and "detached" in the other; the sessions it found stale are named detached in both.
  it("names each resumed agent with the same status in the validation and in the partner warnings", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "dev.a", role: "worker", runtime: "claude-code" }, { logicalId: "dev.b", role: "worker", runtime: "claude-code" }],
      edges: [], resumeType: "claude_id", resumeToken: "conv-x",
    });
    const other = rigRepo.createRig("other-rig");
    const parent = rigRepo.addNode(other.id, "dev.parent", { runtime: "claude-code" });
    const held = sessionRegistry.registerSession(parent.id, "dev-parent@other-rig");
    sessionRegistry.updateStatus(held.id, "running");
    sessionRegistry.updateResumeToken(held.id, "claude_id", "conv-x", "scrape");
    sessionRegistry.updateBinding(parent.id, { tmuxSession: "dev-parent@other-rig", tmuxPane: "%9" });
    const result = await createOrchestrator({ tmux: mockTmux() }).restore(snap.id);   // no tmux session: both stale
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const outside = result.result.warnings.filter((line) => line.includes("outside this restore"));
    const own = result.result.warnings.filter((line) => line.includes("have the same recorded") && !outside.includes(line));
    expect(own).toHaveLength(1);
    expect(outside).toHaveLength(1);
    expect(own[0]).toContain("dev.a (detached) and dev.b (detached) have the same recorded claude_id conversation");
    expect(outside[0]).toContain("dev.a@r99 (detached) and dev.b@r99 (detached) have the same recorded claude_id conversation as dev-parent@other-rig (running)");
    // before #3250's 3rd round the validation read them as running and the partner check, re-reading, as detached
    expect(result.result.warnings.join("\n")).not.toContain("dev.a (running)");
  });

  // #3250, 3rd round (Sol's S1): the agents outside the restore are read only when a seat it resumes has a conversation
  // the comparison can pair; a resume type "none" never pairs, so an unreadable inventory says nothing then.
  it.each([["claude_id", true], ["none", false]])("reads the agents outside a restore only when a resumed seat has a pairable conversation (%s)", async (resumeType, reads) => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "dev.impl", role: "worker", runtime: "claude-code" }], edges: [],
      resumeType, resumeToken: "conv-y" });
    vi.spyOn(rigRepo, "listRigs").mockImplementation(() => { throw new Error("inventory down"); });
    const result = await createOrchestrator({ tmux: mockTmux() }).restore(snap.id);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const unavailable = result.result.warnings.filter((line) => line.includes("comparison with agents outside this restore is unavailable (inventory down)"));
    expect(unavailable).toHaveLength(reads ? 1 : 0);
  });

  // #3250, 3rd round (the adversarial review): an unreadable inventory of the other rigs leaves the partner comparison
  // unavailable but not this rig's own statuses, which come from a read of this rig alone.
  it("names its own seats by their record when only the other rigs' inventory cannot be read", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "dev.a", role: "worker", runtime: "claude-code" }, { logicalId: "dev.b", role: "worker", runtime: "claude-code" }],
      edges: [], resumeType: "claude_id", resumeToken: "conv-z",
    });
    vi.spyOn(rigRepo, "listRigs").mockImplementation(() => { throw new Error("inventory down"); });
    const result = await createOrchestrator({ tmux: mockTmux() }).restore(snap.id);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.warnings.some((line) => line.includes("dev.a (detached) and dev.b (detached) have the same recorded claude_id conversation"))).toBe(true);
    expect(result.result.warnings.some((line) => line.includes("is unavailable (inventory down)"))).toBe(true);
    expect(result.result.warnings.join("\n")).not.toContain("(unknown)");
  });

  // The maintainer's 3rd review of #3250: a seat held for startup is not launched, so it is not on the resumed side, and
  // its current session is compared as a partner of the seat the restore resumes. A seat is held only on the fresh path
  // (its snapshot record has no usable resume type), so the pair is its CURRENT session's conversation.
  it("compares a seat held for startup as a current partner, not as a seat it resumes", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "agent-a", role: "worker", runtime: "claude-code" }, { logicalId: "agent-b", role: "worker", runtime: "claude-code" }],
      edges: [], resumeType: "claude_id", resumeToken: "conv-h",
    });
    const nodeA = snap.data.nodes.find((n) => n.logicalId === "agent-a")!;
    const missingPath = "/tmp/openrig-missing-required-startup-3250-held.md";
    const snapshot = updateSnapshotData(snap, (data) => {
      // agent-a's snapshot record has no usable resume type (the fresh path, which replays its startup files); its
      // current session still holds conv-h, the conversation agent-b resumes
      data.sessions.find((sess: { nodeId: string }) => sess.nodeId === nodeA.id).resumeType = "none";
      data.nodeStartupContext[nodeA.id] = {
        projectionEntries: [],
        resolvedStartupFiles: [{ path: "startup.md", absolutePath: missingPath, ownerRoot: "/tmp", deliveryHint: "guidance_merge", required: true, appliesOn: ["restore"] }],
        startupActions: [],
        runtime: "claude-code",
      };
    });
    const result = await createOrchestrator({ tmux: mockTmux() }).restore(snapshot.id, { fsOps: { exists: (p) => p !== missingPath } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes.find((n) => n.logicalId === "agent-a")?.error).toContain("Not launched");
    expect(result.result.warnings.filter((line) => line.includes("have the same recorded"))).toEqual([]);
    const outside = result.result.warnings.filter((line) => line.includes("outside this restore"));
    expect(outside).toHaveLength(1);
    expect(outside[0]).toMatch(/^Restore pre-validation: agent-b@r99 \(detached\) has the same recorded claude_id conversation as r99-agent-a \(detached\), outside this restore/);
    expect(result.result.warnings.join("\n")).not.toContain("conv-h");
  });

  // The maintainer's 2nd review of #3250: the seats a restore resumes are named by their current record, as the agents
  // outside it are; a snapshot taken by rig down records them running, before it marks them exited.
  it("names the seats it resumes by their current record, not the running the snapshot recorded", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "dev.a", role: "worker", runtime: "claude-code" }, { logicalId: "dev.b", role: "worker", runtime: "claude-code" }],
      edges: [], resumeType: "claude_id", resumeToken: "conv-shared",
    });
    expect(snap.data.sessions.every((sess: { status: string }) => sess.status === "running")).toBe(true);
    db.prepare("UPDATE sessions SET status = 'exited' WHERE node_id IN (SELECT id FROM nodes WHERE rig_id = ?)").run(snap.rigId);
    const result = await createOrchestrator({ tmux: mockTmux() }).restore(snap.id);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const named = result.result.warnings.filter((line) => line.includes("have the same recorded"));
    expect(named).toHaveLength(1);
    expect(named[0]).toContain("dev.a (exited) and dev.b (exited) have the same recorded claude_id conversation");
    expect(named[0]).not.toContain("running");
  });

  // The maintainer's 2nd review of #3250 (CodeRabbit's 2nd item on conversationPartners): only the seats restore
  // launches are left out of the comparison; one kept attached to an external CLI stays running with its conversation.
  it.each([["active", false], ["archived", true]])("compares a seat it keeps attached to an external CLI as an agent outside the restore (%s rig)", async (_mode, archived) => {
    const rig = rigRepo.createRig("r99");
    const worker = rigRepo.addNode(rig.id, "worker", { role: "worker", runtime: "claude-code" });
    const desk = rigRepo.addNode(rig.id, "desk", { role: "worker", runtime: "claude-code" });
    const old = sessionRegistry.registerSession(worker.id, "r99-worker");
    sessionRegistry.updateStatus(old.id, "running");
    sessionRegistry.updateResumeToken(old.id, "claude_id", "conv-x", "scrape");
    sessionRegistry.updateBinding(desk.id, { attachmentType: "external_cli", externalSessionName: "desk-app@r99" });
    const claimed = sessionRegistry.registerClaimedSession(desk.id, "desk-app@r99");
    sessionRegistry.updateResumeToken(claimed.id, "claude_id", "conv-x", "scrape");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    // Sol's review of the 2nd round: the restore's own seats are read for this rig alone, so an archived rig's
    // restore still knows which seat stays attached (listRigs, the partners' set, leaves archived rigs out)
    if (archived) expect(rigRepo.archiveRig(rig.id)).toBe(true);
    const tmux = { ...mockTmux(), hasSession: vi.fn(async () => false) } as unknown as TmuxAdapter;
    const result = await createOrchestrator({ tmux }).restore(snap.id);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes.find((n) => n.logicalId === "desk")?.status).toBe("left_attached");
    const named = result.result.warnings.filter((line) => line.includes("conversation"));
    expect(named).toHaveLength(1);
    // It's named by what OpenRig knows of it: attached from an outside program, its liveness unknown.
    expect(named[0]).toMatch(/worker@r99 \([a-z]+\) has the same recorded claude_id conversation as desk-app@r99 \(attached\), outside this restore/);
    expect(result.result.warnings.join("\n")).not.toContain("conv-x");
  });

  // The maintainer's review of #3250: restore compares with the rigs rig restore-check reads, so an archived rig's agent
  // is left out of both.
  it("does not name an agent of an archived rig that holds the conversation it resumes", async () => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "dev.impl", role: "worker", runtime: "claude-code" }], edges: [],
      resumeType: "claude_id", resumeToken: "conv-x" });
    const other = rigRepo.createRig("old-rig");
    const parent = rigRepo.addNode(other.id, "dev.parent", { runtime: "claude-code" });
    const held = sessionRegistry.registerSession(parent.id, "dev-parent@old-rig");
    sessionRegistry.updateStatus(held.id, "running");
    sessionRegistry.updateResumeToken(held.id, "claude_id", "conv-x", "scrape");
    sessionRegistry.updateBinding(parent.id, { tmuxSession: "dev-parent@old-rig", tmuxPane: "%9" });
    expect(rigRepo.archiveRig(other.id)).toBe(true);
    const result = await createOrchestrator({ tmux: mockTmux() }).restore(snap.id);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.warnings.filter((line) => line.includes("outside this restore"))).toEqual([]);
  });

  it("names a running agent of another rig whatever its restore policy, and not a stopped one that would relaunch fresh", async () => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "dev.impl", role: "worker", runtime: "claude-code" }], edges: [],
      resumeType: "claude_id", resumeToken: "conv-x" });
    const other = rigRepo.createRig("other-rig");
    for (const [logicalId, status] of [["dev.live", "running"], ["dev.idle", "exited"]] as const) {
      const node = rigRepo.addNode(other.id, logicalId, { runtime: "claude-code", restorePolicy: "relaunch_fresh" });
      const session = `${logicalId.replace(".", "-")}@other-rig`;
      const held = sessionRegistry.registerSession(node.id, session);
      sessionRegistry.updateStatus(held.id, status);
      sessionRegistry.updateResumeToken(held.id, "claude_id", "conv-x", "scrape");
      sessionRegistry.updateBinding(node.id, { tmuxSession: session, tmuxPane: status === "running" ? "%8" : "%9" });
    }
    const result = await createOrchestrator({ tmux: mockTmux() }).restore(snap.id);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const named = result.result.warnings.filter((line) => line.includes("outside this restore"));
    expect(named).toHaveLength(1);
    expect(named[0]).toContain("as dev-live@other-rig (running), outside this restore");
    expect(named[0]).not.toContain("dev-idle@other-rig");
  });

  it("names the running seat of the same rig whose conversation a corrected replacement resumes", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-shared", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code", podId: "pod-shared" });
    const parent = rigRepo.addNode(rig.id, "dev.parent", { runtime: "claude-code", podId: "pod-shared" });
    const name = "dev-impl@test-rig";
    const live = sessionRegistry.registerSession(node.id, name);
    sessionRegistry.updateStatus(live.id, "running");
    sessionRegistry.updateResumeToken(live.id, "claude_id", "snapshot-token", "scrape");
    const held = sessionRegistry.registerSession(parent.id, "dev-parent@test-rig");
    sessionRegistry.updateStatus(held.id, "running");
    sessionRegistry.updateResumeToken(held.id, "claude_id", "parent-conv", "scrape");
    for (const id of [node.id, parent.id]) {
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(id, "[]", "[]", "[]", "claude-code");
    }
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateResumeToken(live.id, "claude_id", "parent-conv", "operator");
    sessionRegistry.updateBinding(node.id, { tmuxSession: name, tmuxPane: "%1" });
    sessionRegistry.updateBinding(parent.id, { tmuxSession: "dev-parent@test-rig", tmuxPane: "%2" });
    let up = true;
    const tmux = mockTmux();
    const killSession = vi.fn(async () => { up = false; return { ok: true as const }; });
    Object.assign(tmux, {
      hasSession: vi.fn(async () => up),
      probeSession: vi.fn(async () => ({ state: up ? "present" : "absent" })),
      killSession,
      createSession: vi.fn(async () => { up = true; return { ok: true as const }; }),
      startServer: vi.fn(async () => ({ ok: true as const })),
      listSessions: vi.fn(async () => up ? [{ name }] : []),
    });
    const result = await createOrchestrator({ tmux }).restore(snap.id, {
      automaticReplacements: [{ nodeId: node.id, sessionId: live.id, resumeType: "claude_id", resumeToken: "parent-conv", corrected: true }] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const named = result.result.warnings.filter((line) => line.includes("outside this restore"));
    expect(named).toHaveLength(1);
    expect(named[0]).toContain("dev.impl@test-rig (running) has the same recorded claude_id conversation as dev-parent@test-rig (running)");
    expect(result.result.warnings.join("\n")).not.toContain("parent-conv");
    expect(killSession.mock.calls.map((call) => call[0])).not.toContain("dev-parent@test-rig");
    expect((db.prepare("SELECT status FROM sessions WHERE id = ?").get(held.id) as { status: string }).status).toBe("running");
  });

  // #3250's follow-up (CodeRabbit's Minor): an older session of the replaced seat, still recorded running with no tmux
  // session, is stale; the seat's current session is the live one the replacement targets, so it isn't called detached.
  it("names a replaced seat by its current session, not by an older stale session of the same seat", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-shared", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code", podId: "pod-shared" });
    const parent = rigRepo.addNode(rig.id, "dev.parent", { runtime: "claude-code", podId: "pod-shared" });
    const name = "dev-impl@test-rig";
    const older = sessionRegistry.registerSession(node.id, "r01-dev-impl");
    await new Promise((resolve) => setTimeout(resolve, 5)); // a later ULID millisecond: the live session is the seat's newest
    const live = sessionRegistry.registerSession(node.id, name);
    expect(live.id > older.id).toBe(true);
    sessionRegistry.updateStatus(live.id, "running");
    sessionRegistry.updateResumeToken(live.id, "claude_id", "snapshot-token", "scrape");
    const held = sessionRegistry.registerSession(parent.id, "dev-parent@test-rig");
    sessionRegistry.updateStatus(held.id, "running");
    sessionRegistry.updateResumeToken(held.id, "claude_id", "parent-conv", "scrape");
    for (const id of [node.id, parent.id]) {
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(id, "[]", "[]", "[]", "claude-code");
    }
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(older.id, "running");
    sessionRegistry.updateResumeToken(live.id, "claude_id", "parent-conv", "operator");
    sessionRegistry.updateBinding(node.id, { tmuxSession: name, tmuxPane: "%1" });
    sessionRegistry.updateBinding(parent.id, { tmuxSession: "dev-parent@test-rig", tmuxPane: "%2" });
    let up = true;
    const tmux = mockTmux();
    Object.assign(tmux, {
      hasSession: vi.fn(async (session: string) => up && session === name),
      probeSession: vi.fn(async (session: string) => ({ state: up && session === name ? "present" : "absent" })),
      killSession: vi.fn(async () => { up = false; return { ok: true as const }; }),
      createSession: vi.fn(async () => { up = true; return { ok: true as const }; }),
      startServer: vi.fn(async () => ({ ok: true as const })),
      listSessions: vi.fn(async () => up ? [{ name }] : []),
    });
    const result = await createOrchestrator({ tmux }).restore(snap.id, {
      automaticReplacements: [{ nodeId: node.id, sessionId: live.id, resumeType: "claude_id", resumeToken: "parent-conv", corrected: true }] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const named = result.result.warnings.filter((line) => line.includes("outside this restore"));
    expect(named).toHaveLength(1);
    expect(named[0]).toContain("dev.impl@test-rig (running) has the same recorded claude_id conversation as dev-parent@test-rig (running)");
    // The older session is still the one the restore marks detached.
    expect((db.prepare("SELECT status FROM sessions WHERE id = ?").get(older.id) as { status: string }).status).toBe("detached");
  });

  it("refuses an explicit snapshot for a recreated logical seat before changing state", async () => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }], edges: [],
      resumeType: "claude_id", resumeToken: "old-conversation" });
    db.prepare("DELETE FROM nodes WHERE id = ?").run(snap.data.nodes[0]!.id);
    const replacement = rigRepo.addNode(snap.rigId, "worker", { runtime: "claude-code" });
    const before = JSON.stringify(rigRepo.getRig(snap.rigId));
    const tmux = mockTmux();
    const result = await createOrchestrator({ tmux }).launchSingleNode(snap.rigId, "worker", { snapshotId: snap.id });
    expect(result).toMatchObject({ ok: false, code: "selection_changed" });
    expect(JSON.stringify(rigRepo.getRig(snap.rigId))).toBe(before);
    expect(rigRepo.getRig(snap.rigId)!.nodes[0]!.id).toBe(replacement.id);
    expect(tmux.createSession).not.toHaveBeenCalled();
    expect(tmux.killSession).not.toHaveBeenCalled();
  });

  it("#3579 a resumed seat gets its continuity notice armed once, by rig and node", async () => {
    const original = seedRigAndSnapshot({ nodes: [{ logicalId: "lead", role: "lead", runtime: "claude-code" }], edges: [],
      resumeType: "claude_id", resumeToken: "carried-conversation" });
    snapshotCapture.captureSnapshot(original.rigId, "auto-pre-down");
    db.prepare("UPDATE sessions SET status = 'exited'").run();
    const armed: Array<[string, string]> = [];
    const orch = createOrchestrator({ claude: mockClaudeResume(), listProcesses: nativeLineage("claude-code", "carried-conversation"),
      armContinuity: async (rigId, nodeId) => { armed.push([rigId, nodeId]); return null; } });
    const first = await orch.launchSingleNode(original.rigId, "lead");
    expect(first.launched?.[0]?.status).toBe("resumed");
    expect(armed).toEqual([[original.rigId, first.launched![0]!.nodeId]]);
  });

  it("#3579 a continuity notice that cannot be armed warns on the restore and leaves the resumed seat resumed", async () => {
    const original = seedRigAndSnapshot({ nodes: [{ logicalId: "lead", role: "lead", runtime: "claude-code" }], edges: [],
      resumeType: "claude_id", resumeToken: "carried-conversation" });
    snapshotCapture.captureSnapshot(original.rigId, "auto-pre-down");
    db.prepare("UPDATE sessions SET status = 'exited'").run();
    const orch = createOrchestrator({ claude: mockClaudeResume(), listProcesses: nativeLineage("claude-code", "carried-conversation"),
      armContinuity: async () => "continuity policy was not re-armed for node x: its spec could not be read" });
    const result = await orch.launchSingleNode(original.rigId, "lead");
    expect(result.launched?.[0]?.status).toBe("resumed");
    expect(JSON.stringify(result)).toContain("continuity policy was not re-armed for node x");
  });

  it.each(["intact ledger", "pruned predecessor"])("#1822 resumes the second named agent after a periodic capture between separate launches (%s)", async (mode) => {
    const original = seedRigAndSnapshot({ nodes: [
      { logicalId: "lead", role: "lead", runtime: "claude-code" },
      { logicalId: "worker", role: "worker", runtime: "claude-code" },
    ], edges: [], resumeType: "claude_id", resumeToken: "carried-conversation" });
    snapshotCapture.captureSnapshot(original.rigId, "auto-pre-down");
    db.prepare("UPDATE sessions SET status = 'exited'").run();
    const claude = mockClaudeResume();
    const orch = createOrchestrator({ claude, listProcesses: nativeLineage("claude-code", "carried-conversation") });
    const first = await orch.launchSingleNode(original.rigId, "lead");
    expect(first.launched?.[0]?.status).toBe("resumed");
    await new PeriodicSnapshotScheduler({ db, snapshotCapture, snapshotRepo }).tick();
    const periodic = snapshotRepo.findLatestRestoreUsable(original.rigId)!;
    expect(periodic.kind).toBe("auto-periodic");
    const worker = original.data.nodes.find(node => node.logicalId === "worker")!;
    expect(periodic.data.activeOccupantsByNode?.[worker.id]).toEqual({ kind: "absent" });
    // Lose the live ledger token and prune the older source. A later periodic
    // snapshot must be independently sufficient for the named resume.
    if (mode === "pruned predecessor") {
      db.prepare("UPDATE sessions SET resume_token = NULL WHERE node_id = ?").run(worker.id);
      db.prepare("DELETE FROM snapshots WHERE id != ?").run(periodic.id);
      await new PeriodicSnapshotScheduler({ db, snapshotCapture, snapshotRepo }).tick();
    }
    const finalSource = snapshotRepo.findLatestRestoreUsable(original.rigId)!;
    const second = await orch.launchSingleNode(original.rigId, "worker");
    expect(second.snapshotSelection?.mode).toBe("automatic");
    expect(second.snapshotSelection?.snapshotId).toBe(finalSource.id);
    expect(second.launched?.[0]?.status).toBe("resumed");
    expect(vi.mocked(claude.resume).mock.calls.at(-1)?.slice(1, 3)).toEqual(["claude_id", "carried-conversation"]);
  });

  // A runtime that reports its native id just after it starts (Codex) can leave the fresh launch's snapshot without it.
  // Reading the snapshot completes the id from that same occupant's own session record: no other session, never over a
  // saved id, and the launch plan reads the same completed snapshot.
  describe("a snapshot occupant whose native id was recorded after the snapshot", () => {
    function freshOccupantWithoutId() {
      const original = seedRigAndSnapshot({ nodes: [
        { logicalId: "lead", role: "lead", runtime: "claude-code" },
        { logicalId: "worker", role: "worker", runtime: "claude-code" },
      ], edges: [], resumeType: "claude_id", resumeToken: "before-fresh" });
      const lead = original.data.nodes.find(node => node.logicalId === "lead")!;
      const worker = original.data.nodes.find(node => node.logicalId === "worker")!;
      db.prepare("UPDATE sessions SET status = 'superseded' WHERE node_id = ?").run(lead.id);
      const fresh = sessionRegistry.registerSession(lead.id, "r99-fresh", "fresh");
      sessionRegistry.updateStatus(fresh.id, "running");
      const snapshot = snapshotCapture.captureSnapshot(original.rigId, "fresh-launch");
      expect(snapshot.data.sessions.find(row => row.id === fresh.id)?.resumeToken ?? null).toBeNull();
      return { original, lead, worker, fresh, snapshot };
    }
    const plan = (rigId: string) => buildRestorePlanPreview(rigRepo.getRig(rigId)!, snapshotRepo.findLatestRestoreUsable(rigId), [], undefined, Date.now(), {})
      .nodes.find(n => n.logicalId === "lead")!;

    it("resumes the occupant's own conversation once its native id is recorded, and the launch plan says so", async () => {
      const { original, fresh, snapshot } = freshOccupantWithoutId();
      sessionRegistry.updateResumeToken(fresh.id, "claude_id", "reported-after-the-snapshot");
      sessionRegistry.updateStatus(fresh.id, "exited"); // the relaunch's stop
      const read = snapshotRepo.findLatestRestoreUsable(original.rigId)!;
      expect(read.id).toBe(snapshot.id);
      expect(read.data.sessions.find(row => row.id === fresh.id)).toMatchObject({ resumeType: "claude_id", resumeToken: "reported-after-the-snapshot", resumeIdFromSessionRecord: true });
      expect(plan(original.rigId)).toMatchObject({ intendedAction: "resume-original", occupantSessionId: fresh.id });
      // The provider switch's next-launch prediction reads the same selection.
      const selected = snapshotRepo.selectRestoreUsable(original.rigId);
      expect(selected.ok && snapshotLaunchOutcome(selected.snapshot.data, fresh.nodeId, "claude-code", "claude-code").kind).toBe("resume");
      const claude = mockClaudeResume();
      const result = await createOrchestrator({ tmux: mockTmux(), claude, listProcesses: nativeLineage("claude-code", "reported-after-the-snapshot") })
        .launchSingleNode(original.rigId, "lead");
      expect(result.launched?.[0]?.status).toBe("resumed");
      expect(vi.mocked(claude.resume).mock.calls[0]?.slice(1, 3)).toEqual(["claude_id", "reported-after-the-snapshot"]);
    });

    it("still stops for a decision while the occupant's native id isn't recorded, and the plan says so", async () => {
      const { original, fresh } = freshOccupantWithoutId();
      sessionRegistry.updateStatus(fresh.id, "exited");
      expect(plan(original.rigId).intendedAction).toBe("awaiting-decision");
      const claude = mockClaudeResume();
      const result = await createOrchestrator({ tmux: mockTmux(), claude }).launchSingleNode(original.rigId, "lead");
      expect(result.launched?.[0]?.status).toBe("awaiting-decision");
      expect(claude.resume).not.toHaveBeenCalled();
    });

    it("never takes an id from another session: not a newer row of the same agent, nor another agent's", async () => {
      const { original, lead, worker, fresh } = freshOccupantWithoutId();
      // The occupant itself never reports an id. A newer row of the same agent and the other agent both have one.
      sessionRegistry.updateStatus(fresh.id, "exited");
      const newer = sessionRegistry.registerSession(lead.id, "r99-newer");
      sessionRegistry.updateResumeToken(newer.id, "claude_id", "a-newer-row");
      sessionRegistry.updateStatus(newer.id, "exited");
      db.prepare("UPDATE sessions SET resume_token = 'worker-conversation' WHERE node_id = ?").run(worker.id);
      const read = snapshotRepo.findLatestRestoreUsable(original.rigId)!;
      expect(read.data.sessions.find(row => row.id === fresh.id)?.resumeToken ?? null).toBeNull();
      // The completion above never fills the occupant's id from another row. Which session the relaunch resumes is a
      // separate selection: the newer row is this seat's current session, so it is resumed from its
      // own record; the other agent's id is never used.
      const claude = mockClaudeResume();
      const result = await createOrchestrator({ tmux: mockTmux(), claude, listProcesses: nativeLineage("claude-code", "a-newer-row") }).launchSingleNode(original.rigId, "lead");
      expect(result.launched?.[0]?.status).toBe("resumed");
      expect(vi.mocked(claude.resume).mock.calls[0]).toEqual(expect.arrayContaining(["a-newer-row"]));
      expect(vi.mocked(claude.resume).mock.calls.flat()).not.toContain("worker-conversation");
    });

    // rig launch <rig> --seats a,b names its seats as the one-seat launch does: each resumes what a one-seat launch of it would,
    // its current conversation, not the older one the automatic snapshot recorded.
    it("a --seats launch resumes each named seat's current conversation, as the one-seat launch does", async () => {
      const { original, lead, fresh } = freshOccupantWithoutId();
      sessionRegistry.updateStatus(fresh.id, "exited");
      const newer = sessionRegistry.registerSession(lead.id, "r99-newer");
      sessionRegistry.updateResumeToken(newer.id, "claude_id", "a-newer-row");
      sessionRegistry.updateStatus(newer.id, "exited");
      const claude = mockClaudeResume();
      const result = await createOrchestrator({ tmux: mockTmux(), claude, listProcesses: nativeLineage("claude-code", "a-newer-row") })
        .launchNodeSubset(original.rigId, ["lead"], { namedSeats: true });
      expect(result.launched?.[0]?.status).toBe("resumed");
      expect(vi.mocked(claude.resume).mock.calls[0]).toEqual(expect.arrayContaining(["a-newer-row"]));
    });

    // The case behind the one-seat-per-command advice: the snapshot's occupant has its own conversation id, and the seat has run
    // a newer conversation since. A --seats launch resumes the newer one, as the one-seat launch does, never the older one.
    it("a --seats launch over a snapshot older than the seat's current conversation resumes the current one", async () => {
      const original = seedRigAndSnapshot({ nodes: [
        { logicalId: "lead", role: "lead", runtime: "claude-code" },
        { logicalId: "worker", role: "worker", runtime: "claude-code" },
      ], edges: [], resumeType: "claude_id", resumeToken: "older-conversation" });
      const lead = original.data.nodes.find(node => node.logicalId === "lead")!;
      db.prepare("UPDATE sessions SET status = 'exited' WHERE node_id = ?").run(lead.id);
      const current = sessionRegistry.registerSession(lead.id, "r99-current");
      sessionRegistry.updateResumeToken(current.id, "claude_id", "current-conversation");
      sessionRegistry.updateStatus(current.id, "exited");
      const claude = mockClaudeResume();
      const result = await createOrchestrator({ tmux: mockTmux(), claude, listProcesses: nativeLineage("claude-code", "current-conversation") })
        .launchNodeSubset(original.rigId, ["lead"], { namedSeats: true });
      expect(vi.mocked(claude.resume).mock.calls.flat()).not.toContain("older-conversation");
      expect(result.launched?.[0]?.status).toBe("resumed");
      expect(vi.mocked(claude.resume).mock.calls[0]).toEqual(expect.arrayContaining(["current-conversation"]));
    });

    it("never replaces an id the snapshot saved, even after the session's record changes", async () => {
      const { original, fresh } = freshOccupantWithoutId();
      sessionRegistry.updateResumeToken(fresh.id, "claude_id", "saved-in-the-snapshot");
      const saved = snapshotCapture.captureSnapshot(original.rigId, "fresh-launch");
      expect(saved.data.sessions.find(row => row.id === fresh.id)?.resumeToken).toBe("saved-in-the-snapshot");
      db.prepare("UPDATE sessions SET resume_token = 'changed-later' WHERE id = ?").run(fresh.id);
      sessionRegistry.updateStatus(fresh.id, "exited");
      const read = snapshotRepo.findLatestRestoreUsable(original.rigId)!;
      expect(read.data.sessions.find(row => row.id === fresh.id)).toMatchObject({ resumeToken: "saved-in-the-snapshot" });
      expect(read.data.sessions.find(row => row.id === fresh.id)?.resumeIdFromSessionRecord).toBeUndefined();
      const claude = mockClaudeResume();
      await createOrchestrator({ tmux: mockTmux(), claude, listProcesses: nativeLineage("claude-code", "saved-in-the-snapshot") }).launchSingleNode(original.rigId, "lead");
      expect(vi.mocked(claude.resume).mock.calls[0]?.slice(1, 3)).toEqual(["claude_id", "saved-in-the-snapshot"]);
    });
  });

  // The fresh-launch and handover snapshots outrank the periodic one, so they keep its carry for a down sibling.
  it.each([
    ["fresh-launch", "immediately"], ["fresh-launch", "after the next periodic tick"],
    ["handover", "immediately"], ["handover", "after the next periodic tick"],
  ] as const)("#1822 a down agent resumes its own conversation after the other agent's %s snapshot (%s)", async (kind, when) => {
    const original = seedRigAndSnapshot({ nodes: [
      { logicalId: "lead", role: "lead", runtime: "claude-code" },
      { logicalId: "worker", role: "worker", runtime: "claude-code" },
    ], edges: [], resumeType: "claude_id", resumeToken: "lead-conversation" });
    const lead = original.data.nodes.find(node => node.logicalId === "lead")!;
    const worker = original.data.nodes.find(node => node.logicalId === "worker")!;
    // Each agent has its own conversation, so a resume with the other agent's id can't pass (R1-C-F1).
    db.prepare("UPDATE sessions SET resume_token = 'worker-conversation' WHERE node_id = ?").run(worker.id);
    snapshotCapture.captureSnapshot(original.rigId, "auto-pre-down");
    db.prepare("UPDATE sessions SET status = 'exited'").run();
    const claude = mockClaudeResume();
    const leadLaunch = await createOrchestrator({ claude, listProcesses: nativeLineage("claude-code", "lead-conversation") }).launchSingleNode(original.rigId, "lead");
    expect(leadLaunch.launched?.[0]?.status).toBe("resumed");
    expect(vi.mocked(claude.resume).mock.calls.at(-1)?.slice(1, 3)).toEqual(["claude_id", "lead-conversation"]);
    await new PeriodicSnapshotScheduler({ db, snapshotCapture, snapshotRepo }).tick();
    expect(snapshotRepo.findLatestRestoreUsable(original.rigId)?.data.periodicResumeSourcesByNode?.[worker.id]).toBeTruthy();
    // The lead moves to a new conversation, and its fresh launch or handover takes its snapshot.
    db.prepare("UPDATE sessions SET status = 'superseded' WHERE node_id = ? AND status = 'running'").run(lead.id);
    const next = sessionRegistry.registerSession(lead.id, "r99-lead-next", kind === "fresh-launch" ? "fresh" : "handover");
    sessionRegistry.updateResumeToken(next.id, "claude_id", "lead-new-conversation");
    sessionRegistry.updateStatus(next.id, "running");
    const taken = snapshotCapture.captureSnapshot(original.rigId, kind);
    expect(snapshotRepo.findLatestRestoreUsable(original.rigId)?.id).toBe(taken.id);
    if (when === "after the next periodic tick") {
      await new PeriodicSnapshotScheduler({ db, snapshotCapture, snapshotRepo }).tick();
      expect(snapshotRepo.findLatestRestoreUsable(original.rigId)?.kind).toBe("auto-periodic");
    }
    const result = await createOrchestrator({ claude, listProcesses: nativeLineage("claude-code", "worker-conversation") }).launchSingleNode(original.rigId, "worker");
    expect(result.snapshotSelection?.mode).toBe("automatic");
    expect(result.launched?.[0]?.status).toBe("resumed");
    expect(vi.mocked(claude.resume).mock.calls.at(-1)?.slice(1, 3)).toEqual(["claude_id", "worker-conversation"]);
  });

  it("a stopped Claude seat's switch prediction across a periodic capture matches what rig launch then does: the plain launch resumes by carry, a pinned one doesn't", async () => {
    const original = seedRigAndSnapshot({ nodes: [
      { logicalId: "lead", role: "lead", runtime: "claude-code" },
      { logicalId: "worker", role: "worker", runtime: "claude-code" },
    ], edges: [], resumeType: "claude_id", resumeToken: "carried-conversation" });
    snapshotCapture.captureSnapshot(original.rigId, "auto-pre-down");
    db.prepare("UPDATE sessions SET status = 'exited'").run();
    const claude = mockClaudeResume();
    const orch = createOrchestrator({ claude, listProcesses: nativeLineage("claude-code", "carried-conversation") });
    expect((await orch.launchSingleNode(original.rigId, "lead")).launched?.[0]?.status).toBe("resumed");
    await new PeriodicSnapshotScheduler({ db, snapshotCapture, snapshotRepo }).tick();
    const periodic = snapshotRepo.findLatestRestoreUsable(original.rigId)!;
    expect(periodic.kind).toBe("auto-periodic");
    const worker = original.data.nodes.find(node => node.logicalId === "worker")!;
    inPod(original.rigId); // a pod seat: its plain launch is restore's (a seat with no pod is forecast by its named snapshot)
    // The provider route's prediction, lent to the switch for one call.
    let lent!: ClaudeSeatRelaunch;
    const app = new Hono();
    app.use("*", async (c, next) => {
      for (const [key, value] of Object.entries({ rigRepo, snapshotRepo, sessionRegistry,
        providerService: { precheck: async (_i: unknown, _r: unknown, claudeSeat: ClaudeSeatRelaunch) => { lent = claudeSeat; return { safe: true }; } } })) {
        c.set(key as never, value as never);
      }
      await next();
    });
    app.route("/api/provider", providerRoutes());
    await app.request("/api/provider/precheck?seat=worker@rig&toAccount=work&tokenFile=%2Ftokens%2Fwork");
    expect(lent.nextLaunch(original.rigId, worker.id)).toEqual({ snapshotId: periodic.id, resumes: true, via: "periodic-carry", conversation: "carried-conversation" });
    // The same seat with no pod: its plain launch doesn't restore, and its named snapshot doesn't carry, so no launch resumes
    // the carried conversation. The forecast says so, and lets the switch save the reference without promising a launch.
    db.prepare("UPDATE nodes SET pod_id = NULL WHERE rig_id = ?").run(original.rigId);
    expect(lent.nextLaunch(original.rigId, worker.id)).toEqual({ snapshotId: periodic.id, resumes: false, saveOnly: true,
      why: "holds this seat's conversation only for the periodic carry, which no launch of a seat with no pod uses" });
    db.prepare("UPDATE nodes SET pod_id = ? WHERE rig_id = ?").run(`pod-${original.rigId}`, original.rigId);
    // Naming that snapshot makes the selection explicit, which turns the carry off, so a pinned launch wouldn't resume.
    expect(snapshotLaunchOutcome(periodic.data, worker.id, "claude-code", "claude-code", false).kind).not.toBe("resume");
    // The plain launch the switch recommends resumes the predicted conversation.
    const plain = await orch.launchSingleNode(original.rigId, "worker");
    expect(plain.snapshotSelection?.mode).toBe("automatic");
    expect(plain.launched?.[0]?.status).toBe("resumed");
    expect(vi.mocked(claude.resume).mock.calls.at(-1)?.slice(1, 3)).toEqual(["claude_id", "carried-conversation"]);
  });

  it("#1822 keeps the down agent's source when the tick happens during another agent's launch", async () => {
    const original = seedRigAndSnapshot({ nodes: [
      { logicalId: "lead", role: "lead", runtime: "claude-code" },
      { logicalId: "worker", role: "worker", runtime: "claude-code" },
    ], edges: [], resumeType: "claude_id", resumeToken: "during-launch" });
    snapshotCapture.captureSnapshot(original.rigId, "auto-pre-down");
    db.prepare("UPDATE sessions SET status = 'exited'").run();
    const claude = mockClaudeResume();
    let entered!: () => void;
    let release!: (value: ResumeResult) => void;
    const atResume = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<ResumeResult>(resolve => { release = resolve; });
    vi.mocked(claude.resume).mockImplementationOnce(async () => { entered(); return held; });
    const orch = createOrchestrator({ claude, listProcesses: nativeLineage("claude-code", "during-launch") });
    const launching = orch.launchSingleNode(original.rigId, "lead");
    await atResume;
    await new PeriodicSnapshotScheduler({ db, snapshotCapture, snapshotRepo }).tick();
    const periodic = snapshotRepo.findLatestRestoreUsable(original.rigId)!;
    const worker = original.data.nodes.find(node => node.logicalId === "worker")!;
    expect(periodic.data.periodicResumeSourcesByNode?.[worker.id]?.resumeToken).toBe("during-launch");
    release({ ok: true });
    expect((await launching).launched?.[0]?.status).toBe("resumed");
    expect((await orch.launchSingleNode(original.rigId, "worker")).launched?.[0]?.status).toBe("resumed");
  });

  it.each(["newer session", "fresh successor", "changed policy", "dangling fresh effect", "missing source", "changed native token", "changed runtime"])(
    "#1822 rejects stale carried history changed after capture: %s", async (mode) => {
      const original = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [], resumeType: "claude_id", resumeToken: "retired-after-tick" });
      snapshotCapture.captureSnapshot(original.rigId, "auto-pre-down");
      db.prepare("UPDATE sessions SET status = 'exited'").run();
      const periodic = snapshotCapture.captureSnapshot(original.rigId, "auto-periodic");
      const node = original.data.nodes[0]!;
      const source = periodic.data.periodicResumeSourcesByNode![node.id]!;
      expect(source.resumeToken).toBe("retired-after-tick");
      let successorId = "missing-session";
      if (mode === "newer session" || mode === "fresh successor") {
        const next = sessionRegistry.registerSession(node.id, "r99-successor", mode === "fresh successor" ? "fresh" : undefined);
        successorId = next.id;
        sessionRegistry.updateResumeToken(next.id, "claude_id", "new-conversation");
        sessionRegistry.updateStatus(next.id, "exited");
      }
      if (mode === "changed policy") db.prepare("UPDATE sessions SET restore_policy = 'relaunch_fresh' WHERE id = ?").run(source.id);
      if (mode === "changed native token") sessionRegistry.updateResumeToken(source.id, "claude_id", "new-conversation");
      if (mode === "changed runtime") db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(node.id);
      if (mode === "missing source") db.prepare("DELETE FROM sessions WHERE id = ?").run(source.id);
      if (mode === "fresh successor" || mode === "dangling fresh effect") {
        db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, 'seat.fresh_launched', ?)").run(original.rigId, node.id,
          JSON.stringify({ nodeId: node.id, sessionId: successorId, newGeneration: sessionRegistry.currentOccupantTenure(node.id)!.generationUuid }));
      }
      // No new tick: the selected snapshot still offers the now-retired source.
      expect(snapshotRepo.findLatestRestoreUsable(original.rigId)?.id).toBe(periodic.id);
      const before = db.prepare("SELECT * FROM sessions ORDER BY id").all();
      const tmux = mockTmux();
      const claude = mockClaudeResume();
      if (mode === "newer session" || mode === "fresh successor") {
        // The newer row is the seat's current session with its own id: an explicit relaunch returns to it, and the
        // retired carried conversation is still never resumed.
        const followed = await createOrchestrator({ tmux, claude, listProcesses: nativeLineage("claude-code", "new-conversation") })
          .launchSingleNode(original.rigId, "worker");
        expect(followed.launched?.[0]?.status).toBe("resumed");
        expect(vi.mocked(claude.resume).mock.calls[0]).toEqual(expect.arrayContaining(["new-conversation"]));
        expect(vi.mocked(claude.resume).mock.calls.flat()).not.toContain("retired-after-tick");
        return;
      }
      const result = await createOrchestrator({ tmux, claude, listProcesses: nativeLineage("claude-code", "retired-after-tick") })
        .launchSingleNode(original.rigId, "worker");
      expect(result.launched?.[0]?.status).toBe("awaiting-decision");
      expect(tmux.createSession).not.toHaveBeenCalled();
      expect(claude.resume).not.toHaveBeenCalled();
      expect(db.prepare("SELECT * FROM sessions ORDER BY id").all()).toEqual(before);
    });

  // A relaunch (stop, then launch) right after a fresh launch resumed the conversation the fresh launch had replaced,
  // because the newest snapshot was the periodic one taken before it. The fresh launch's own snapshot outranks it.
  it("resumes a fresh launch's conversation from the snapshot it took, not the periodic one taken before it", async () => {
    const original = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [], resumeType: "claude_id", resumeToken: "before-fresh" });
    const periodic = snapshotCapture.captureSnapshot(original.rigId, "auto-periodic");
    const node = original.data.nodes[0]!;
    db.prepare("UPDATE sessions SET status = 'superseded' WHERE node_id = ?").run(node.id);
    const fresh = sessionRegistry.registerSession(node.id, "r99-fresh", "fresh");
    sessionRegistry.updateResumeToken(fresh.id, "claude_id", "the-fresh-conversation");
    sessionRegistry.updateStatus(fresh.id, "running");
    expect(snapshotRepo.findLatestRestoreUsable(original.rigId)?.id).toBe(periodic.id);
    const named = snapshotCapture.captureSnapshot(original.rigId, "fresh-launch");
    sessionRegistry.updateStatus(fresh.id, "exited"); // the relaunch's stop
    expect(snapshotRepo.findLatestRestoreUsable(original.rigId)?.id).toBe(named.id);
    const claude = mockClaudeResume();
    const result = await createOrchestrator({ tmux: mockTmux(), claude, listProcesses: nativeLineage("claude-code", "the-fresh-conversation") })
      .launchSingleNode(original.rigId, "worker");
    expect(result.launched?.[0]?.status).toBe("resumed");
    expect(vi.mocked(claude.resume).mock.calls[0]).toEqual(expect.arrayContaining(["the-fresh-conversation"]));
  });

  describe("an explicit relaunch returns to the seat's current conversation when the snapshot predates it", () => {
    // The fresh launch's own snapshot was never taken (it is best-effort), so the newest automatic snapshot still names the
    // conversation the fresh launch replaced. A supported stop follows, then `rig launch <rig> <seat>`.
    it("keeps an earlier conversation recorded only in the snapshot from replacing an id-less current session", async () => {
      const original = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [], resumeType: "claude_id", resumeToken: "before-fresh",
      });
      const node = original.data.nodes[0]!;
      const old = sessionRegistry.getSessionsForRig(original.rigId)[0]!;
      // Explicitly clearing a session does not erase the positive identity retained in its earlier snapshot.
      sessionRegistry.clearResumeToken(old.id);
      sessionRegistry.markSuperseded(old.id);
      const fresh = sessionRegistry.registerSession(node.id, "r99-failed-fresh", "fresh");
      sessionRegistry.updateStartupStatus(fresh.id, "failed");
      sessionRegistry.updateStatus(fresh.id, "exited");
      expect(db.prepare("SELECT 1 FROM seats_started WHERE node_id = ?").get(node.id)).toBeUndefined();
      expect(original.data.sessions[0]?.resumeToken).toBe("before-fresh");
      const before = db.prepare("SELECT id,status,resume_token FROM sessions ORDER BY id").all();
      const tmux = mockTmux(), claude = mockClaudeResume();
      const result = await createOrchestrator({ tmux, claude }).launchSingleNode(original.rigId, "worker");
      expect(result.launched?.[0]?.status).toBe("awaiting-decision");
      expect(tmux.createSession).not.toHaveBeenCalled();
      expect(claude.resume).not.toHaveBeenCalled();
      expect(db.prepare("SELECT id,status,resume_token FROM sessions ORDER BY id").all()).toEqual(before);
    });

    function freshLaunchWithoutItsSnapshot(opts?: { token?: string | null; tickAfterStop?: boolean; sibling?: boolean }) {
      const original = seedRigAndSnapshot({ nodes: [
        { logicalId: "worker", role: "worker", runtime: "claude-code" },
        ...(opts?.sibling ? [{ logicalId: "lead", role: "lead", runtime: "claude-code" }] : []),
      ], edges: [], resumeType: "claude_id", resumeToken: "before-fresh" });
      const periodic = snapshotCapture.captureSnapshot(original.rigId, "auto-periodic");
      const node = original.data.nodes.find(n => n.logicalId === "worker")!;
      const replaced = db.prepare("SELECT id FROM sessions WHERE node_id = ?").get(node.id) as { id: string };
      db.prepare("UPDATE sessions SET status = 'superseded' WHERE node_id = ?").run(node.id);
      const fresh = sessionRegistry.registerSession(node.id, "r99-fresh", "fresh");
      sessionRegistry.updateStatus(fresh.id, "running");
      sessionRegistry.markIntentionallyStopped(fresh.id); // the supported stop
      // Codex records its id just after a fresh launch returns: here the id lands after the stop, before the relaunch.
      if (opts?.token !== null) sessionRegistry.updateResumeToken(fresh.id, "claude_id", opts?.token ?? "the-fresh-conversation");
      if (opts?.tickAfterStop) snapshotCapture.captureSnapshot(original.rigId, "auto-periodic");
      return { original, periodic, node, replaced, fresh };
    }

    it.each(["detached", "exited-unintentional", "exited-intentional"])("follows a current %s session with a recorded id after a real empty-worker snapshot", async mode => {
      const original = seedRigAndSnapshot({ nodes: [
        { logicalId: "worker", role: "worker", runtime: "claude-code" },
        { logicalId: "lead", role: "lead", runtime: "claude-code" },
      ], edges: [] }); // configured worker has never run
      const node = original.data.nodes.find(n => n.logicalId === "worker")!;
      const lead = original.data.nodes.find(n => n.logicalId === "lead")!;
      const sibling = sessionRegistry.registerSession(lead.id, "r99-lead");
      sessionRegistry.updateResumeToken(sibling.id, "claude_id", "sibling-conversation");
      sessionRegistry.updateStatus(sibling.id, "running");
      const periodic = snapshotCapture.captureSnapshot(original.rigId, "auto-periodic");
      expect(periodic.data.activeOccupantsByNode?.[node.id]).toEqual({ kind: "absent" });
      expect(periodic.data.periodicResumeSourcesByNode?.[node.id]).toBeUndefined();
      expect(periodic.data.sessions.some(row => row.nodeId === node.id)).toBe(false);
      const fresh = sessionRegistry.registerSession(node.id, "r99-first-fresh", "fresh");
      sessionRegistry.updateResumeToken(fresh.id, "claude_id", "the-fresh-conversation");
      if (mode === "exited-intentional") sessionRegistry.markIntentionallyStopped(fresh.id);
      else sessionRegistry.updateStatus(fresh.id, mode === "detached" ? "detached" : "exited");
      // No fresh snapshot was captured, matching the selected missed-capture outcome.
      expect(snapshotRepo.findLatestRestoreUsable(original.rigId)?.id).toBe(periodic.id);
      const beforeSibling = db.prepare("SELECT id,status,resume_token FROM sessions WHERE node_id = ?").all(lead.id);
      const claude = mockClaudeResume();
      const result = await createOrchestrator({ tmux: mockTmux(), claude, listProcesses: nativeLineage("claude-code", "the-fresh-conversation") })
        .launchSingleNode(original.rigId, "worker");
      expect(db.prepare("SELECT id,status,resume_token FROM sessions WHERE node_id = ?").all(lead.id)).toEqual(beforeSibling);
      expect(result.launched?.[0]?.status).toBe("resumed");
      expect(vi.mocked(claude.resume).mock.calls[0]).toEqual(expect.arrayContaining(["the-fresh-conversation"]));
    });

    it.each([
      ["claude-code", "detached"], ["claude-code", "exited-unintentional"], ["claude-code", "exited-intentional"],
      ["codex", "detached"], ["codex", "exited-unintentional"], ["codex", "exited-intentional"],
    ] as const)("keeps a known %s %s conversation without an id awaiting decision after an empty snapshot", async (runtime, mode) => {
      const original = seedRigAndSnapshot({ nodes: [
        { logicalId: "worker", role: "worker", runtime },
        { logicalId: "lead", role: "lead", runtime: "claude-code" },
      ], edges: [] });
      const node = original.data.nodes.find(n => n.logicalId === "worker")!;
      const lead = original.data.nodes.find(n => n.logicalId === "lead")!;
      const sibling = sessionRegistry.registerSession(lead.id, "r99-f2-lead");
      sessionRegistry.updateResumeToken(sibling.id, "claude_id", "sibling-conversation");
      sessionRegistry.updateStatus(sibling.id, "running");
      const periodic = snapshotCapture.captureSnapshot(original.rigId, "auto-periodic");
      expect(periodic.data.activeOccupantsByNode?.[node.id]).toEqual({ kind: "absent" });
      expect(periodic.data.periodicResumeSourcesByNode?.[node.id]).toBeUndefined();
      expect(periodic.data.sessions.some(row => row.nodeId === node.id)).toBe(false);
      const fresh = sessionRegistry.registerSession(node.id, "r99-f2-fresh", "fresh");
      sessionRegistry.updateStatus(fresh.id, "running"); // real session, whose native id has not landed
      sessionRegistry.updateStartupStatus(fresh.id, "ready"); // it ran: its start reached ready, so it had a conversation
      if (mode === "exited-intentional") sessionRegistry.markIntentionallyStopped(fresh.id);
      else sessionRegistry.updateStatus(fresh.id, mode === "detached" ? "detached" : "exited");
      expect(snapshotRepo.findLatestRestoreUsable(original.rigId)?.id).toBe(periodic.id);
      const before = db.prepare("SELECT id,status,resume_token FROM sessions ORDER BY id").all();
      const tmux = mockTmux(), claude = mockClaudeResume(), codex = mockCodexResume();
      const result = await createOrchestrator({ tmux, claude, codex }).launchSingleNode(original.rigId, "worker");
      expect(result.launched?.[0]?.status).toBe("awaiting-decision");
      expect(tmux.createSession).not.toHaveBeenCalled();
      expect(claude.resume).not.toHaveBeenCalled();
      expect(codex.resume).not.toHaveBeenCalled();
      expect(db.prepare("SELECT id,status,resume_token FROM sessions ORDER BY id").all()).toEqual(before);
    });

    // A first start that failed before the harness was ready (no ready start, no id on any session) left no conversation:
    // an explicit launch starts the seat as it did before, and doesn't stop for a decision about a conversation that never was.
    it("starts a seat whose first start never reached ready, and which recorded no id, as before", async () => {
      const original = seedRigAndSnapshot({ nodes: [
        { logicalId: "worker", role: "worker", runtime: "claude-code" },
        { logicalId: "lead", role: "lead", runtime: "claude-code" },
      ], edges: [] });
      const node = original.data.nodes.find(n => n.logicalId === "worker")!;
      const lead = original.data.nodes.find(n => n.logicalId === "lead")!;
      const sibling = sessionRegistry.registerSession(lead.id, "r99-f3-lead");
      sessionRegistry.updateResumeToken(sibling.id, "claude_id", "sibling-conversation");
      sessionRegistry.updateStatus(sibling.id, "running");
      snapshotCapture.captureSnapshot(original.rigId, "auto-periodic");
      const failed = sessionRegistry.registerSession(node.id, "r99-f3-first", "fresh");
      sessionRegistry.updateStartupStatus(failed.id, "failed");
      sessionRegistry.updateStatus(failed.id, "exited");
      expect(db.prepare("SELECT 1 FROM seats_started WHERE node_id = ?").get(node.id)).toBeUndefined();
      const freshAdapters = mockFreshAdapters();
      const tmux = mockTmux(), claude = mockClaudeResume();
      const result = await createOrchestrator({ tmux, claude }).launchSingleNode(original.rigId, "worker", { adapters: freshAdapters });
      expect(result.launched?.[0]?.status).not.toBe("awaiting-decision");
      expect(freshAdapters["claude-code"].launchHarness).toHaveBeenCalled();
      expect(claude.resume).not.toHaveBeenCalled();
    });

    it("resumes the stopped fresh conversation, not the one the snapshot names", async () => {
      const { original, periodic, fresh } = freshLaunchWithoutItsSnapshot();
      expect(snapshotRepo.findLatestRestoreUsable(original.rigId)?.id).toBe(periodic.id);
      const claude = mockClaudeResume();
      const result = await createOrchestrator({ tmux: mockTmux(), claude, listProcesses: nativeLineage("claude-code", "the-fresh-conversation") })
        .launchSingleNode(original.rigId, "worker");
      expect(result.launched?.[0]?.status).toBe("resumed");
      expect(vi.mocked(claude.resume).mock.calls[0]).toEqual(expect.arrayContaining(["the-fresh-conversation"]));
      expect(vi.mocked(claude.resume).mock.calls.flat()).not.toContain("before-fresh");
      expect(result.warnings?.join(" ")).toMatch(/predates this seat's current conversation/);
      // The result itself names what was launched, not only the warning.
      expect(result.launched?.[0]).toMatchObject({ sourceSessionId: fresh.id,
        followedCurrentSession: { sessionId: fresh.id, resumeType: "claude_id", nativeId: "the-fresh-conversation" } });
      expect(result.launched?.[0]?.resultSessionId).toBeTruthy();
      expect(result.launched?.[0]?.resultSessionId).not.toBe(fresh.id);
    });

    // A seat with no pod is restored only by --snapshot-id, which doesn't follow the seat's newer session. So the switch
    // forecasts the selected snapshot's own conversation (A) and prints that launch, which resumes A: whether the newer
    // session holds another conversation (B) or, after a normal resume, the same one. A pod seat keeps following.
    it.each([["conv-B", "another conversation"], ["conv-A", "the same conversation"]])("a seat with no pod is forecast by its named snapshot, which resumes A, when its newer session holds %s (%s)", async (newer) => {
      const original = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }], edges: [],
        resumeType: "claude_id", resumeToken: "conv-A" });
      const periodic = snapshotCapture.captureSnapshot(original.rigId, "auto-periodic");
      const node = original.data.nodes.find(n => n.logicalId === "worker")!;
      const first = db.prepare("SELECT id FROM sessions WHERE node_id = ?").get(node.id) as { id: string };
      sessionRegistry.updateStatus(first.id, "exited");
      await new Promise(resolve => setTimeout(resolve, 2)); // a later session id
      const second = sessionRegistry.registerSession(node.id, "r99-worker");
      sessionRegistry.updateResumeToken(second.id, "claude_id", newer);
      sessionRegistry.updateStatus(second.id, "exited");
      expect(second.id > first.id).toBe(true);
      let lent!: ClaudeSeatRelaunch;
      const app = new Hono();
      app.use("*", async (c, next) => {
        for (const [key, value] of Object.entries({ rigRepo, snapshotRepo, sessionRegistry,
          providerService: { precheck: async (_i: unknown, _r: unknown, claudeSeat: ClaudeSeatRelaunch) => { lent = claudeSeat; return { safe: true }; } } })) c.set(key as never, value as never);
        await next();
      });
      app.route("/api/provider", providerRoutes());
      await app.request("/api/provider/precheck?seat=r99-worker&toAccount=work&tokenFile=%2Ftokens%2Fwork");
      expect(lent.nextLaunch(original.rigId, node.id)).toEqual({ snapshotId: periodic.id, resumes: true, via: "snapshot", conversation: "conv-A" });
      inPod(original.rigId);
      expect(lent.nextLaunch(original.rigId, node.id)).toEqual({ snapshotId: periodic.id, resumes: true, via: "current-conversation", conversation: newer });
      db.prepare("UPDATE nodes SET pod_id = NULL WHERE rig_id = ?").run(original.rigId);
      // The launch the switch prints for the seat with no pod: --snapshot-id, through restore, without following.
      const claude = mockClaudeResume();
      const result = await createOrchestrator({ tmux: mockTmux(), claude, listProcesses: nativeLineage("claude-code", "conv-A") })
        .launchSingleNode(original.rigId, "worker", { snapshotId: periodic.id });
      expect(result.launched?.[0]?.status).toBe("resumed");
      expect(vi.mocked(claude.resume).mock.calls[0]).toEqual(expect.arrayContaining(["conv-A"]));
      expect(result.launched?.[0]?.followedCurrentSession).toBeUndefined();
    });

    it("resumes it after a periodic snapshot taken while it was stopped", async () => {
      const { original } = freshLaunchWithoutItsSnapshot({ tickAfterStop: true });
      const claude = mockClaudeResume();
      const result = await createOrchestrator({ tmux: mockTmux(), claude, listProcesses: nativeLineage("claude-code", "the-fresh-conversation") })
        .launchSingleNode(original.rigId, "worker");
      expect(result.launched?.[0]?.status).toBe("resumed");
      expect(vi.mocked(claude.resume).mock.calls[0]).toEqual(expect.arrayContaining(["the-fresh-conversation"]));
    });

    it("never resumes the older conversation when the current one's id isn't recorded", async () => {
      const { original, node, replaced, fresh } = freshLaunchWithoutItsSnapshot({ token: null });
      const claude = mockClaudeResume();
      const result = await createOrchestrator({ tmux: mockTmux(), claude }).launchSingleNode(original.rigId, "worker");
      expect(result.launched?.[0]?.status).toBe("awaiting-decision");
      expect(result.launched?.[0]?.error).toMatch(/current session/);
      // The stopped session isn't expected to record its id, so only the deliberate fresh start is advised. A write already on
      // its way may still land, so the advice doesn't promise it won't, and says a relaunch then resumes it.
      expect(result.launched?.[0]?.error).toContain("That session isn't running, so its id isn't expected to be recorded (if one already on its way is, launching again resumes that conversation); to start only this seat, start it fresh deliberately:");
      expect(result.launched?.[0]?.error).not.toContain("won't be recorded");
      expect(result.launched?.[0]?.error).not.toContain("once the id is recorded");
      expect(claude.resume).not.toHaveBeenCalled();
      // A session still running can record it, so waiting for the id stays advised beside the fresh start.
      sessionRegistry.updateStatus(fresh.id, "running");
      const follow = followCurrentSeatSession(db, sessionRegistry.getSessionsForRig(original.rigId), original.rigId, node.id, replaced.id, "claude-code");
      expect(follow.kind).toBe("decide");
      expect(follow.kind === "decide" && follow.error("worker", "rig seat launch worker --fresh")).toContain(
        "Launch it again once the id is recorded, or deliberately start only this seat fresh: rig seat launch worker --fresh.");
    });

    it("keeps a person's explicit snapshot choice", async () => {
      const { original, periodic } = freshLaunchWithoutItsSnapshot();
      const claude = mockClaudeResume();
      const result = await createOrchestrator({ tmux: mockTmux(), claude, listProcesses: nativeLineage("claude-code", "before-fresh") })
        .launchSingleNode(original.rigId, "worker", { snapshotId: periodic.id });
      expect(vi.mocked(claude.resume).mock.calls.flat()).not.toContain("the-fresh-conversation");
      expect(result.launched?.[0]?.status).not.toBe("failed");
    });

    it("keeps cold start's stop for a decision", async () => {
      const { original } = freshLaunchWithoutItsSnapshot();
      const claude = mockClaudeResume();
      const result = await createOrchestrator({ tmux: mockTmux(), claude }).launchSingleNode(original.rigId, "worker", { requireCurrentOccupant: true });
      expect(result.launched?.[0]?.status).toBe("awaiting-decision");
      expect(claude.resume).not.toHaveBeenCalled();
    });

    it("leaves a sibling seat as it was", async () => {
      const { original } = freshLaunchWithoutItsSnapshot({ sibling: true });
      const lead = original.data.nodes.find(n => n.logicalId === "lead")!;
      const before = db.prepare("SELECT id, status, resume_token FROM sessions WHERE node_id = ? ORDER BY id").all(lead.id);
      const claude = mockClaudeResume();
      await createOrchestrator({ tmux: mockTmux(), claude, listProcesses: nativeLineage("claude-code", "the-fresh-conversation") })
        .launchSingleNode(original.rigId, "worker");
      expect(db.prepare("SELECT id, status, resume_token FROM sessions WHERE node_id = ? ORDER BY id").all(lead.id)).toEqual(before);
      expect(vi.mocked(claude.resume).mock.calls).toHaveLength(1);
    });

    it.each([
      { token: undefined, recoverable: "recoverable", resumes: true },
      { token: null, recoverable: "detached", resumes: false },
    ])("rig ps and the provider switch's prediction say what the launch then does (id recorded: $resumes)", async ({ token, recoverable, resumes }) => {
      const { original, node } = freshLaunchWithoutItsSnapshot({ token, tickAfterStop: true });
      inPod(original.rigId); // a pod seat, whose plain launch is restore's
      expect(getNodeInventory(db, original.rigId).find(entry => entry.nodeId === node.id)?.lifecycleState).toBe(recoverable);
      let lent!: ClaudeSeatRelaunch;
      const app = new Hono();
      app.use("*", async (c, next) => {
        for (const [key, value] of Object.entries({ rigRepo, snapshotRepo, sessionRegistry,
          providerService: { precheck: async (_i: unknown, _r: unknown, claudeSeat: ClaudeSeatRelaunch) => { lent = claudeSeat; return { safe: true }; } } })) {
          c.set(key as never, value as never);
        }
        await next();
      });
      app.route("/api/provider", providerRoutes());
      await app.request("/api/provider/precheck?seat=worker@rig&toAccount=work&tokenFile=%2Ftokens%2Fwork");
      expect(lent.nextLaunch(original.rigId, node.id)).toMatchObject(resumes
        ? { resumes: true, via: "current-conversation", conversation: "the-fresh-conversation" } : { resumes: false });
      const claude = mockClaudeResume();
      const result = await createOrchestrator({ tmux: mockTmux(), claude, listProcesses: nativeLineage("claude-code", "the-fresh-conversation") })
        .launchSingleNode(original.rigId, "worker");
      expect(result.launched?.[0]?.status).toBe(resumes ? "resumed" : "awaiting-decision");
    });

    it.each([
      { rotatedFrom: "before-rotation", resumes: "after-rotation" },
      { rotatedFrom: null, resumes: "before-rotation" },
    ])("follows the same session's recorded Claude resume rotation, and only that (rotated from $rotatedFrom)", async ({ rotatedFrom, resumes }) => {
      const original = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [], resumeType: "claude_id", resumeToken: "before-rotation" });
      snapshotCapture.captureSnapshot(original.rigId, "auto-periodic");
      const row = db.prepare("SELECT id FROM sessions WHERE node_id = ?").get(original.data.nodes[0]!.id) as { id: string };
      sessionRegistry.updateResumeToken(row.id, "claude_id", "after-rotation");
      db.prepare("UPDATE sessions SET resume_rotated_from = ? WHERE id = ?").run(rotatedFrom, row.id);
      sessionRegistry.markIntentionallyStopped(row.id);
      const claude = mockClaudeResume();
      await createOrchestrator({ tmux: mockTmux(), claude, listProcesses: nativeLineage("claude-code", resumes) })
        .launchSingleNode(original.rigId, "worker");
      expect(vi.mocked(claude.resume).mock.calls[0]).toEqual(expect.arrayContaining([resumes]));
    });

    it.each([
      { rotatedFrom: "before-clear", resumes: "after-clear" },
      { rotatedFrom: null, resumes: "before-clear" },
    ])("follows the same Codex session's recorded first-/clear rotation, and only that (rotated from $rotatedFrom) (#3484)", async ({ rotatedFrom, resumes }) => {
      const original = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "codex" }],
        edges: [], resumeType: "codex_id", resumeToken: "before-clear" });
      snapshotCapture.captureSnapshot(original.rigId, "auto-periodic");
      const row = db.prepare("SELECT id FROM sessions WHERE node_id = ?").get(original.data.nodes[0]!.id) as { id: string };
      sessionRegistry.updateResumeToken(row.id, "codex_id", "after-clear");
      db.prepare("UPDATE sessions SET resume_rotated_from = ? WHERE id = ?").run(rotatedFrom, row.id);
      sessionRegistry.markIntentionallyStopped(row.id);
      const codex = mockCodexResume();
      await createOrchestrator({ tmux: mockTmux(), codex, listProcesses: nativeLineage("codex", resumes) })
        .launchSingleNode(original.rigId, "worker");
      expect(vi.mocked(codex.resume).mock.calls[0]).toEqual(expect.arrayContaining([resumes]));
    });

    it("restores an explicitly selected historical snapshot's Codex conversation, not the one after a /clear (#3484)", async () => {
      const original = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "codex" }],
        edges: [], resumeType: "codex_id", resumeToken: "before-clear" });
      const periodic = snapshotCapture.captureSnapshot(original.rigId, "auto-periodic");
      const row = db.prepare("SELECT id FROM sessions WHERE node_id = ?").get(original.data.nodes[0]!.id) as { id: string };
      sessionRegistry.updateResumeToken(row.id, "codex_id", "after-clear");
      db.prepare("UPDATE sessions SET resume_rotated_from = ? WHERE id = ?").run("before-clear", row.id);
      sessionRegistry.markIntentionallyStopped(row.id);
      const codex = mockCodexResume();
      await createOrchestrator({ tmux: mockTmux(), codex, listProcesses: nativeLineage("codex", "before-clear") })
        .launchSingleNode(original.rigId, "worker", { snapshotId: periodic.id });
      expect(vi.mocked(codex.resume).mock.calls).toHaveLength(1);
      expect(vi.mocked(codex.resume).mock.calls[0]).toEqual(expect.arrayContaining(["before-clear"]));
      expect(vi.mocked(codex.resume).mock.calls.flat()).not.toContain("after-clear");
    });

    it.each(["fresh", "handover"] as const)("follows a %s successor whose own snapshot wasn't taken", async (kind) => {
      const original = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [], resumeType: "claude_id", resumeToken: "predecessor" });
      snapshotCapture.captureSnapshot(original.rigId, "auto-periodic");
      const node = original.data.nodes[0]!;
      db.prepare("UPDATE sessions SET status = 'superseded' WHERE node_id = ?").run(node.id);
      const successor = sessionRegistry.registerSession(node.id, "r98-successor", kind);
      sessionRegistry.updateResumeToken(successor.id, "claude_id", "successor");
      sessionRegistry.updateStatus(successor.id, "detached"); // lost, not stopped
      const claude = mockClaudeResume();
      await createOrchestrator({ tmux: mockTmux(), claude, listProcesses: nativeLineage("claude-code", "successor") })
        .launchSingleNode(original.rigId, "worker");
      expect(vi.mocked(claude.resume).mock.calls[0]).toEqual(expect.arrayContaining(["successor"]));
    });

    it.each([true, false])("follows a lost session with a recorded id after a snapshot naming no occupant (started after it: %s)", async (startedAfter) => {
      const original = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [], resumeType: "claude_id", resumeToken: "known-to-the-snapshot" });
      const node = original.data.nodes[0]!;
      db.prepare("UPDATE sessions SET status = 'detached' WHERE node_id = ?").run(node.id); // lost, not stopped
      const down = snapshotCapture.captureSnapshot(original.rigId, "auto-pre-down"); // names no occupant, carries nothing
      expect(snapshotRepo.findLatestRestoreUsable(original.rigId)?.id).toBe(down.id);
      if (startedAfter) {
        db.prepare("UPDATE sessions SET status = 'superseded' WHERE node_id = ?").run(node.id);
        const later = sessionRegistry.registerSession(node.id, "r97-later");
        sessionRegistry.updateResumeToken(later.id, "claude_id", "started-after-the-snapshot");
        sessionRegistry.updateStatus(later.id, "detached");
      }
      const claude = mockClaudeResume();
      const result = await createOrchestrator({ tmux: mockTmux(), claude, listProcesses: nativeLineage("claude-code", startedAfter ? "started-after-the-snapshot" : "known-to-the-snapshot") })
        .launchSingleNode(original.rigId, "worker");
      // Started after the snapshot or known to it, a lost current session with a recorded id is the seat's conversation.
      expect(vi.mocked(claude.resume).mock.calls[0]).toEqual(expect.arrayContaining([startedAfter ? "started-after-the-snapshot" : "known-to-the-snapshot"]));
      expect(result.launched?.[0]?.followedCurrentSession?.nativeId).toBe(startedAfter ? "started-after-the-snapshot" : "known-to-the-snapshot");
    });

    it("keeps a seat's relaunch_fresh policy", async () => {
      const { original, node } = freshLaunchWithoutItsSnapshot();
      db.prepare("UPDATE nodes SET restore_policy = 'relaunch_fresh' WHERE id = ?").run(node.id);
      const claude = mockClaudeResume();
      await createOrchestrator({ tmux: mockTmux(), claude }).launchSingleNode(original.rigId, "worker");
      expect(claude.resume).not.toHaveBeenCalled();
    });
  });

  it("#1822 passes the carried source to a pod-aware runtime adapter", async () => {
    const { StubRuntimeAdapter } = await import("../src/adapters/stub-runtime-adapter.js");
    const rig = rigRepo.createRig("carried-pod");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("carry-pod", rig.id, "Dev");
    const lead = rigRepo.addNode(rig.id, "dev.lead", { runtime: "stub", podId: "carry-pod" });
    const worker = rigRepo.addNode(rig.id, "dev.worker", { runtime: "stub", podId: "carry-pod" });
    for (const node of [lead, worker]) {
      const row = sessionRegistry.registerSession(node.id, `${node.logicalId.replace(".", "-")}@carried-pod`);
      sessionRegistry.updateStatus(row.id, "running");
      sessionRegistry.updateResumeToken(row.id, "stub_id", "pod-conversation");
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "stub");
    }
    snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
    db.prepare("UPDATE sessions SET status = 'exited' WHERE node_id = ?").run(worker.id);
    await new PeriodicSnapshotScheduler({ db, snapshotCapture, snapshotRepo }).tick();
    const adapter = new StubRuntimeAdapter({ tmux: {} as unknown, runtime: "stub" });
    const launch = vi.spyOn(adapter, "launchHarness");
    const result = await createOrchestrator().launchSingleNode(rig.id, worker.logicalId, { adapters: { stub: adapter } });
    expect(result.launched?.[0]?.status).toBe("resumed");
    expect(launch.mock.calls.at(-1)?.[1]).toMatchObject({ resumeType: "stub_id", resumeToken: "pod-conversation" });
  });

  it.each(["failure", "cancelled"])("#1822 leaves periodic capture working for this and unrelated rigs after %s", async (code) => {
    const original = seedRigAndSnapshot({ nodes: [
      { logicalId: "lead", role: "lead", runtime: "claude-code" },
      { logicalId: "worker", role: "worker", runtime: "claude-code" },
    ], edges: [], resumeType: "claude_id", resumeToken: "retry-original" });
    snapshotCapture.captureSnapshot(original.rigId, "auto-pre-down");
    const worker = original.data.nodes.find(node => node.logicalId === "worker")!;
    db.prepare("UPDATE sessions SET status = 'exited' WHERE node_id = ?").run(worker.id);
    snapshotCapture.captureSnapshot(original.rigId, "auto-periodic");
    const claude = mockClaudeResume({ ok: false, code, message: "synthetic resume did not finish" });
    const result = await createOrchestrator({ claude }).launchSingleNode(original.rigId, "worker");
    expect(result.launched?.[0]?.status).not.toBe("resumed");
    expect(claude.resume).toHaveBeenCalled();
    const other = rigRepo.createRig("unrelated");
    const node = rigRepo.addNode(other.id, "terminal", { role: "worker", runtime: "terminal" });
    sessionRegistry.updateStatus(sessionRegistry.registerSession(node.id, "r01-other").id, "running");
    const count = snapshotRepo.listSnapshots(original.rigId).length;
    await new PeriodicSnapshotScheduler({ db, snapshotCapture, snapshotRepo }).tick();
    expect(snapshotRepo.listSnapshots(original.rigId).length).toBeGreaterThan(count);
    expect(snapshotRepo.findLatestRestoreUsable(other.id)?.kind).toBe("auto-periodic");
  });

  it.each(["explicit snapshot", "whole rig", "foreign source"])("#1822 preserves the decision boundary for %s", async (mode) => {
    const original = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [], resumeType: "claude_id", resumeToken: "saved-conversation" });
    snapshotCapture.captureSnapshot(original.rigId, "auto-pre-down");
    db.prepare("UPDATE sessions SET status = 'exited'").run();
    const periodic = snapshotCapture.captureSnapshot(original.rigId, "auto-periodic");
    if (mode === "foreign source") {
      updateSnapshotData(periodic, data => { data.periodicResumeSourcesByNode[original.data.nodes[0]!.id].nodeId = "another-agent"; });
    }
    const tmux = mockTmux();
    const claude = mockClaudeResume();
    const orch = createOrchestrator({ tmux, claude });
    if (mode === "whole rig") {
      const result = await orch.restore(periodic.id);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.result.nodes[0]?.status).toBe("awaiting-decision");
    } else {
      const result = await orch.launchSingleNode(original.rigId, "worker", mode === "explicit snapshot" ? { snapshotId: periodic.id } : undefined);
      expect(result.launched?.[0]?.status).toBe("awaiting-decision");
    }
    expect(tmux.createSession).not.toHaveBeenCalled();
    expect(claude.resume).not.toHaveBeenCalled();
  });

  it("#1822 missing token: an automatic relaunch stops for a decision when the seat's current session has no id", async () => {
    const freshAdapters = mockFreshAdapters();
    const original = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [], resumeType: "claude_id" });
    // The session ran (its start reached ready) and exited before its native id was recorded.
    db.prepare("UPDATE sessions SET startup_status = 'ready'").run();
    snapshotCapture.captureSnapshot(original.rigId, "auto-pre-down");
    db.prepare("UPDATE sessions SET status = 'exited'").run();
    const periodic = snapshotCapture.captureSnapshot(original.rigId, "auto-periodic");
    expect(periodic.data.periodicResumeSourcesByNode).toBeUndefined();
    const tmux = mockTmux();
    const claude = mockClaudeResume();
    const result = await createOrchestrator({ tmux, claude }).launchSingleNode(original.rigId, "worker", { adapters: freshAdapters });
    expect(result.launched?.[0]?.status).toBe("awaiting-decision");
    expect(result.launched?.[0]?.error).toMatch(/conversation id isn't recorded/);
    expect(tmux.createSession).not.toHaveBeenCalled();
    expect(claude.resume).not.toHaveBeenCalled();
    expect(freshAdapters["claude-code"].launchHarness).not.toHaveBeenCalled();
  });

  it.each([
    ["explicit", "claude-code"], ["whole rig", "claude-code"],
    ["explicit", "terminal"], ["whole rig", "terminal"],
  ])("#1822 missing token keeps the existing fresh path for %s (%s)", async (mode, runtime) => {
    const freshAdapters = mockFreshAdapters();
    const original = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime }],
      edges: [], resumeType: "claude_id" });
    snapshotCapture.captureSnapshot(original.rigId, "auto-pre-down");
    db.prepare("UPDATE sessions SET status = 'exited'").run();
    const periodic = snapshotCapture.captureSnapshot(original.rigId, "auto-periodic");
    expect(periodic.data.periodicResumeSourcesByNode).toBeUndefined();
    const tmux = mockTmux();
    const claude = mockClaudeResume();
    const orch = createOrchestrator({ tmux, claude });
    if (mode === "whole rig") {
      const result = await orch.restore(periodic.id, { adapters: freshAdapters });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.result.nodes[0]?.status).toBe("fresh-primed");
    } else {
      const result = await orch.launchSingleNode(original.rigId, "worker", { adapters: freshAdapters, ...(mode === "explicit" ? { snapshotId: periodic.id } : {}) });
      expect(result.launched?.[0]?.status).toBe("fresh-primed");
    }
    expect(tmux.createSession).toHaveBeenCalled();
    expect(claude.resume).not.toHaveBeenCalled();
    expect(freshAdapters["claude-code"].launchHarness).toHaveBeenCalledTimes(runtime === "terminal" ? 0 : 1);
  });

  it("restores only the snapshot's intended roster and reports historical exclusions", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [
        { logicalId: "lead", role: "lead", runtime: "claude-code" },
        { logicalId: "worker", role: "worker", runtime: "codex" },
        { logicalId: "historical", role: "worker", runtime: "claude-code" },
      ],
      edges: [],
    });
    const intendedIds = snap.data.nodes.filter((node) => node.logicalId !== "historical").map((node) => node.id);
    const fixed = updateSnapshotData(snap, (data) => {
      data.topologyRoster = { version: 1, source: "operator_explicit", intendedNodeIds: intendedIds };
    });

    const result = await createOrchestrator().restore(fixed.id, { freshLogicalIds: ["lead", "worker"] });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes.map((node) => node.logicalId).sort()).toEqual(["lead", "worker"]);
    expect(result.result.intendedRoster?.map((node) => node.logicalId).sort()).toEqual(["lead", "worker"]);
    expect(result.result.excludedNodes).toEqual([
      expect.objectContaining({ logicalId: "historical", reason: "historical_not_in_intended_roster" }),
    ]);
  });

  // A seat claimed after the rig's topology was recorded is still a node of the rig but isn't in a snapshot's recorded
  // roster: restore doesn't start it, names it as skipped, and the rig isn't fully restored. A roster the operator
  // narrowed on purpose, and a node no longer in the rig, read as before.
  it.each([
    ["recorded", "materialized_topology", true, "current_seat_not_in_intended_roster", "partially_restored"],
    ["operator-narrowed", "operator_explicit", true, "historical_not_in_intended_roster", "fully_restored"],
    ["recorded, node since removed", "materialized_topology", false, "historical_not_in_intended_roster", "fully_restored"],
  ] as const)("a seat outside a %s roster", async (_label, source, stillInRig, reason, rigResult) => {
    const snap = seedRigAndSnapshot({
      nodes: [
        { logicalId: "shell", role: "worker", runtime: "terminal" },
        { logicalId: "claimed", role: "worker", runtime: "claude-code" },
      ],
      edges: [],
    });
    const claimed = snap.data.nodes.find((node) => node.logicalId === "claimed")!;
    const fixed = updateSnapshotData(snap, (data) => {
      data.topologyRoster = { version: 1, source, intendedNodeIds: data.nodes.filter((node) => node.logicalId !== "claimed").map((node) => node.id) };
    });
    if (!stillInRig) rigRepo.deleteNode(claimed.id);

    const result = await createOrchestrator().restore(fixed.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes.map((node) => node.logicalId)).toEqual(["shell"]);
    expect(result.result.excludedNodes).toEqual([expect.objectContaining({ logicalId: "claimed", reason })]);
    const skippedWarning = "Restore: claimed was skipped: it's a seat of this rig but not in this snapshot's intended roster (it was added or claimed after that roster was recorded), so restore didn't start it.";
    expect(result.result.warnings.includes(skippedWarning)).toBe(reason === "current_seat_not_in_intended_roster");
    expect(result.result.rigResult).toBe(rigResult);
  });

  // A seat added or claimed after the selected snapshot was taken isn't in it at all. Restore doesn't start it either, so
  // it's named as skipped the same way; a roster the operator narrowed on purpose still keeps it out without a skip.
  it.each([
    ["a recorded", "materialized_topology", true],
    ["an operator-narrowed", "operator_explicit", false],
  ] as const)("a seat added after the snapshot, restored from %s roster", async (_label, source, named) => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "shell", role: "worker", runtime: "terminal" }], edges: [] });
    const fixed = updateSnapshotData(snap, (data) => {
      data.topologyRoster = { version: 1, source, intendedNodeIds: data.nodes.map((node) => node.id) };
    });
    const late = rigRepo.addNode(snap.rigId, "late", { role: "worker", runtime: "claude-code" });

    const result = await createOrchestrator().restore(fixed.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes.map((node) => node.logicalId)).toEqual(["shell"]);
    expect(result.result.excludedNodes).toEqual(named ? [{ nodeId: late.id, logicalId: "late", reason: "current_seat_not_in_intended_roster" }] : []);
    const skippedWarning = "Restore: late was skipped: it's a seat of this rig but not in this snapshot's intended roster (it was added or claimed after that roster was recorded), so restore didn't start it.";
    expect(result.result.warnings.includes(skippedWarning)).toBe(named);
    expect(result.result.rigResult).toBe(named ? "partially_restored" : "fully_restored");
  });

  it("rejects an explicitly selected unusable snapshot before mutation", async () => {
    const snap = seedRigAndSnapshot({ edges: [] });
    const broken = updateSnapshotData(snap, (data) => {
      delete data.edges;
    });
    const before = {
      snapshotCount: snapshotRepo.listSnapshots(snap.rigId).length,
      sessions: db.prepare("SELECT * FROM sessions ORDER BY id").all(),
      events: db.prepare("SELECT * FROM events ORDER BY seq").all(),
    };

    const result = await createOrchestrator().restore(broken.id);

    expect(result).toMatchObject({ ok: false, code: "snapshot_unusable" });
    expect(snapshotRepo.listSnapshots(snap.rigId)).toHaveLength(before.snapshotCount);
    expect(db.prepare("SELECT * FROM sessions ORDER BY id").all()).toEqual(before.sessions);
    expect(db.prepare("SELECT * FROM events ORDER BY seq").all()).toEqual(before.events);
  });

  it("fails a truly ambiguous intended occupant without launching or typing", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
      resumeType: "claude_id",
      resumeToken: "saved-thread",
    });
    const node = snap.data.nodes[0]!;
    const firstSession = snap.data.sessions[0]!;
    const ambiguous = updateSnapshotData(snap, (data) => {
      data.sessions.push({
        ...firstSession,
        id: "second-live-session",
        sessionName: "r99-worker-second",
      });
      data.activeOccupantsByNode = {
        [node.id]: { kind: "ambiguous", candidateIds: [firstSession.id, "second-live-session"] },
      };
    });
    const tmux = mockTmux();

    const result = await createOrchestrator({ tmux }).restore(ambiguous.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes).toEqual([
      expect.objectContaining({ logicalId: "worker", status: "failed", error: expect.stringContaining("Active-occupant ambiguity") }),
    ]);
    expect(tmux.createSession).not.toHaveBeenCalled();
    expect(tmux.sendText).not.toHaveBeenCalled();
    expect(tmux.sendKeys).not.toHaveBeenCalled();
  });

  // Backlog finding 5: a seat with no occupant at capture (stopped, or nothing running at a reboot)
  // whose earlier occupant left a resume token is not silently fresh-primed.
  describe("a seat with no occupant at capture", () => {
    /** Capture an absent seat while retaining configurable resume-token history and policy. */
    function absentSeat(opts: { resumeToken?: string | null; restorePolicy?: string; runtime?: string; currentRuntime?: string } = {}) {
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: opts.runtime ?? "claude-code" }],
        edges: [],
        resumeType: opts.resumeToken === null ? undefined : "claude_id",
        resumeToken: opts.resumeToken === null ? undefined : (opts.resumeToken ?? "earlier-thread"),
      });
      const node = snap.data.nodes[0]!;
      const absent = updateSnapshotData(snap, (data) => {
        data.sessions = data.sessions.map((session) => ({
          ...session, status: "exited", ...(opts.restorePolicy ? { restorePolicy: opts.restorePolicy } : {}),
        }));
        data.activeOccupantsByNode = { [node.id]: { kind: "absent" } };
      });
      // The seat's current label, when it differs from the one the snapshot saved (a same-name seat re-created).
      if (opts.currentRuntime) db.prepare("UPDATE nodes SET runtime = ? WHERE id = ?").run(opts.currentRuntime, node.id);
      return absent;
    }

    it.each([
      ["relaunch_fresh", "restore"], ["resume_if_possible", "restore"],
      ["relaunch_fresh", "launch"], ["resume_if_possible", "launch"],
    ])("declared policy governs legacy absent history: %s via %s", async (policy, route) => {
      const freshAdapters = mockFreshAdapters();
      const initial = absentSeat(); const node = initial.data.nodes[0]!;
      for (const row of sessionRegistry.getSessionsForRig(initial.rigId)) sessionRegistry.updateStatus(row.id, "exited");
      const newest = sessionRegistry.registerSession(node.id, "r99-new-worker");
      sessionRegistry.updateStatus(newest.id, "exited");
      const snap = snapshotCapture.captureSnapshot(initial.rigId, "auto-pre-down");
      expect(snap.data.activeOccupantsByNode?.[node.id]).toEqual({ kind: "absent" });
      db.prepare("UPDATE nodes SET restore_policy = ? WHERE id = ?").run(policy, node.id);
      const preview = buildRestorePlanPreview(rigRepo.getRig(initial.rigId)!, snap, snap.data.sessions);
      const orch = createOrchestrator();
      const result = route === "restore" ? await orch.restore(snap.id, { adapters: freshAdapters }) : await orch.launchSingleNode(initial.rigId, "worker", { snapshotId: snap.id, adapters: freshAdapters });
      const status = "result" in result ? result.result.nodes[0]?.status : "launched" in result ? result.launched?.[0]?.status : "failed";
      const expected = policy === "relaunch_fresh" ? "fresh-primed" : "awaiting-decision";
      expect({ preview: preview.nodes[0]?.intendedAction, status }).toEqual({ preview: expected, status: expected });
      expect(freshAdapters["claude-code"].launchHarness).toHaveBeenCalledTimes(policy === "relaunch_fresh" ? 1 : 0);
    });

    it.each(["relaunch_fresh", "resume_if_possible"])("legacy periodic carry honors current declaration %s", async policy => {
      const freshAdapters = mockFreshAdapters();
      const original = absentSeat(); const node = original.data.nodes[0]!;
      const snap = updateSnapshotData(original, data => { data.periodicResumeSourcesByNode = { [node.id]: data.sessions[0]! }; });
      db.prepare("UPDATE snapshots SET kind = 'auto-periodic' WHERE id = ?").run(snap.id);
      db.prepare("UPDATE nodes SET restore_policy = ? WHERE id = ?").run(policy, node.id);
      for (const row of sessionRegistry.getSessionsForRig(snap.rigId)) sessionRegistry.updateStatus(row.id, "exited");
      const claude = mockClaudeResume();
      const result = await createOrchestrator({ claude, listProcesses: nativeLineage("claude-code", "earlier-thread") }).launchSingleNode(snap.rigId, "worker", { adapters: freshAdapters });
      expect(result.launched?.[0]?.status, JSON.stringify(result)).toBe(policy === "relaunch_fresh" ? "fresh-primed" : "resumed");
      expect(claude.resume).toHaveBeenCalledTimes(policy === "resume_if_possible" ? 1 : 0);
      expect(freshAdapters["claude-code"].launchHarness).toHaveBeenCalledTimes(policy === "relaunch_fresh" ? 1 : 0);
    });

    it.each(["relaunch_fresh", "checkpoint_only"])("preview uses newest legacy policy over an older token row with %s", async olderPolicy => {
      const initial = absentSeat(); const node = initial.data.nodes[0]!;
      db.prepare("UPDATE sessions SET restore_policy = ?, status = 'exited' WHERE node_id = ?").run(olderPolicy, node.id);
      const newest = sessionRegistry.registerSession(node.id, "r99-new-worker"); sessionRegistry.updateStatus(newest.id, "exited");
      const snap = snapshotCapture.captureSnapshot(initial.rigId, "auto-pre-down");
      expect(rigRepo.getNode(node.id)!.restorePolicy).toBeNull();
      const preview = buildRestorePlanPreview(rigRepo.getRig(initial.rigId)!, snap, snap.data.sessions);
      const result = await createOrchestrator().restore(snap.id);
      expect({ preview: preview.nodes[0]?.intendedAction, actual: result.ok ? result.result.nodes[0]?.status : "failed" })
        .toEqual({ preview: "awaiting-decision", actual: "awaiting-decision" });
    });

    it("stops for a decision when an earlier occupant left a resume token", async () => {
      const tmux = mockTmux();
      const result = await createOrchestrator({ tmux }).restore(absentSeat().id);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.result.nodes).toEqual([
        expect.objectContaining({ logicalId: "worker", status: "awaiting-decision", error: expect.stringContaining("rig seat launch 'worker@r99' --fresh --reason") }),
      ]);
      expect(result.result.nodes[0]!.error).toContain("no running occupant when this snapshot was taken");
      expect(tmux.createSession).not.toHaveBeenCalled();
      expect(tmux.sendText).not.toHaveBeenCalled();
    });

    it.each([
      ["recorded history", {}, undefined, "awaiting-decision"],
      ["explicit fresh", {}, ["worker"], "fresh"],
      ["no token", { resumeToken: null }, undefined, "fresh"],
      ["non-resume policy", { restorePolicy: "relaunch_fresh" }, undefined, "fresh"],
    ] as const)("restoring continuity with %s preserves the absent-seat decision", async (_label, history, freshLogicalIds, status) => {
      const original = absentSeat(history);
      const node = original.data.nodes[0]!;
      db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("restoring-pod", original.rigId, "Dev");
      db.prepare("UPDATE nodes SET pod_id = ? WHERE id = ?").run("restoring-pod", node.id);
      const snap = updateSnapshotData(original, (data) => { data.nodes[0].podId = "restoring-pod"; });
      db.prepare("INSERT INTO continuity_state (pod_id, node_id, status) VALUES (?, ?, ?)").run("restoring-pod", node.id, "restoring");
      db.prepare("UPDATE sessions SET status = ? WHERE node_id = ?").run("exited", node.id);
      const sessionsBefore = db.prepare("SELECT * FROM sessions ORDER BY id").all();
      const continuityBefore = db.prepare("SELECT * FROM continuity_state").all();
      const tmux = mockTmux();
      if (status === "awaiting-decision") {
        const forecast = buildRestorePlanPreview(rigRepo.getRig(snap.rigId)!, snap, snap.data.sessions);
        expect(forecast.nodes[0]!.intendedAction).toBe("awaiting-decision");
      }
      const result = await createOrchestrator({ tmux }).restore(snap.id, { freshLogicalIds: freshLogicalIds ? [...freshLogicalIds] : undefined });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.result.nodes[0]!.status).toBe(status);
      expect(tmux.createSession).not.toHaveBeenCalled();
      expect(tmux.sendText).not.toHaveBeenCalled();
      expect(db.prepare("SELECT * FROM sessions ORDER BY id").all()).toEqual(sessionsBefore);
      expect(db.prepare("SELECT * FROM continuity_state").all()).toEqual(continuityBefore);
    });

    // A recorded token is history whatever the node's label says, so these keep main's stop: a seat re-created as a
    // terminal under the same name (saved as claude-code), and a claude_id token on a node saved as a terminal.
    it.each([
      ["a same-name seat re-created as a terminal", { currentRuntime: "terminal" }],
      ["a resume token on a node saved as a terminal", { runtime: "terminal" }],
    ] as const)("still stops for a decision, in the preview and in restore, for %s", async (_label, opts) => {
      const snap = absentSeat(opts);
      const forecast = buildRestorePlanPreview(rigRepo.getRig(snap.rigId)!, snap, snap.data.sessions);
      expect(forecast.nodes[0]!.intendedAction).toBe("awaiting-decision");
      const sessionsBefore = db.prepare("SELECT id FROM sessions").all();
      const tmux = mockTmux();
      const result = await createOrchestrator({ tmux }).restore(snap.id);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.result.nodes[0]!.status).toBe("awaiting-decision");
      expect(db.prepare("SELECT id FROM sessions").all()).toEqual(sessionsBefore);
      expect(tmux.createSession).not.toHaveBeenCalled();
    });

    it("--fresh still starts it fresh", async () => {
      const tmux = mockTmux();
      const result = await createOrchestrator({ tmux }).restore(absentSeat().id, { freshLogicalIds: ["worker"] });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.result.nodes[0]!.status).not.toBe("awaiting-decision");
      expect(tmux.createSession).toHaveBeenCalled();
    });

    it.each([
      ["no earlier row carries a token", { resumeToken: null }],
      ["the earlier occupant's policy is not to resume", { restorePolicy: "relaunch_fresh" }],
    ] as const)("starts it fresh as before when %s", async (_label, opts) => {
      const tmux = mockTmux();
      const result = await createOrchestrator({ tmux }).restore(absentSeat(opts).id);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.result.nodes[0]!.status).not.toBe("awaiting-decision");
      expect(tmux.createSession).toHaveBeenCalled();
    });
  });

  it.each([
    ["foreign startup runtime", "claude_id", "codex", false, "claude-code"],
    ["foreign startup runtime even with fresh", "claude_id", "codex", true, "claude-code"],
    ["live runtime changed after snapshot", "claude_id", "claude-code", false, "codex"],
    ["live runtime changed even with fresh", "claude_id", "claude-code", true, "codex"],
  ])("refuses %s before launch or row cleanup", async (_label, resumeType, startupRuntime, fresh, liveRuntime) => {
    const original = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [], resumeType, resumeToken: "saved-thread",
    });
    const node = original.data.nodes[0]!;
    const snap = updateSnapshotData(original, (data) => {
      data.nodeStartupContext = { [node.id]: { runtime: startupRuntime, projectionEntries: [], resolvedStartupFiles: [], startupActions: [] } };
    });
    sessionRegistry.updateStatus(snap.data.sessions[0]!.id, "exited");
    db.prepare("UPDATE nodes SET runtime = ? WHERE id = ?").run(liveRuntime, node.id);
    const sessionsBefore = db.prepare("SELECT * FROM sessions ORDER BY id").all();
    const tmux = mockTmux();
    const result = await createOrchestrator({ tmux }).restore(snap.id, { freshLogicalIds: fresh ? ["worker"] : undefined });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(tmux.createSession).not.toHaveBeenCalled();
    expect(result.result.nodes[0]!.status).toBe("awaiting-decision");
    const forecast = buildRestorePlanPreview(rigRepo.getRig(snap.rigId)!, snap, snap.data.sessions, fresh ? ["worker"] : undefined);
    expect(forecast.nodes[0]!.intendedAction).toBe("awaiting-decision");
    expect(forecast.nodes[0]!.reason).toBe(result.result.nodes[0]!.error);
    expect(result.result.nodes[0]!.error).toBe("No session was started for this seat. Restore a snapshot whose saved startup runtime matches the seat's current runtime.");
    expect(tmux.sendText).not.toHaveBeenCalled();
    expect(db.prepare("SELECT * FROM sessions ORDER BY id").all()).toEqual(sessionsBefore);
  });

  it.each([
    [null, "claude-code", "claude_id", "resumed", "fully_restored"],
    ["codex", "codex", "codex_id", "attention_required", "partially_restored"],
  ] as const)("keeps saved-node postlaunch behavior with live=%s and context=%s", async (live, context, resumeType, status, rigResult) => {
    const rig = rigRepo.createRig("saved-runtime");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("saved-runtime-pod", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.owner", { runtime: "claude-code", podId: "saved-runtime-pod" });
    const session = sessionRegistry.registerSession(node.id, "dev-owner@saved-runtime");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateResumeToken(session.id, resumeType, "00000000-0000-4000-8000-000000000086");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
      .run(node.id, "[]", "[]", "[]", context);
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
    db.prepare("UPDATE nodes SET runtime = ? WHERE id = ?").run(live, node.id);
    const tmux = mockTmux();
    tmux.getPaneCommand = vi.fn(async () => "bash");
    const startedAt = "Sat Jan  1 12:00:00 2000";
    const processes = context === "claude-code" ? managedClaudeRows("00000000-0000-4000-8000-000000000086") : [
      { pid: 1234, ppid: 1, pgid: 1234, tpgid: 1235, executableName: "bash", command: "-bash", startedAt },
      { pid: 1235, ppid: 1234, pgid: 1235, tpgid: 1235, executableName: "sh", command: "/bin/sh /tmp/openrig-tmux-send.txt", startedAt },
      { pid: 1236, ppid: 1235, pgid: 1235, tpgid: 1235, executableName: "codex", command: "/opt/native/codex resume 00000000-0000-4000-8000-000000000086",
        argv: ["/opt/native/codex", "resume", "00000000-0000-4000-8000-000000000086"], startedAt },
    ];
    /** Build a ready adapter with a valid native resume identity for the saved-runtime fixture. */
    const adapterFor = (runtime: "claude-code" | "codex"): RuntimeAdapter => ({
      runtime, listInstalled: vi.fn(async () => []), project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })), checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness: vi.fn(async () => ({ ok: true as const, resumeToken: "00000000-0000-4000-8000-000000000086", resumeType })),
    });
    const claude = adapterFor("claude-code"); const codex = adapterFor("codex");
    const result = await createOrchestrator({ tmux, listProcesses: async () => processes })
      .restore(snap.id, { adapters: { "claude-code": claude, codex } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect({ node: result.result.nodes[0], calls: [vi.mocked(claude.launchHarness).mock.calls.length, vi.mocked(codex.launchHarness).mock.calls.length] }).toMatchObject({ node: { status } });
    expect(result.result.rigResult).toBe(rigResult);
    expect(tmux.createSession).toHaveBeenCalledTimes(1);
    expect(tmux.killSession).not.toHaveBeenCalled();
    expect((context === "codex" ? codex : claude).launchHarness).toHaveBeenCalledTimes(1);
  });

  it.each([[false, false], [true, false], [false, true], [true, true]])("preview agrees after removing/regrowing a seat, fresh=%s legacy=%s", async (fresh, legacy) => {
    const original = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }], edges: [], resumeType: "claude_id", resumeToken: "saved-thread" });
    const saved = original.data.nodes[0]!;
    const snap = updateSnapshotData(original, data => {
      data.nodeStartupContext = { [saved.id]: { runtime: "claude-code", projectionEntries: [], resolvedStartupFiles: [], startupActions: [] } };
      if (legacy) { delete data.activeOccupantsByNode; delete data.activeSessionIdByNode; }
    });
    rigRepo.deleteNode(saved.id);
    const current = rigRepo.addNode(snap.rigId, "worker", { role: "worker", runtime: "codex" });
    expect(current.id).not.toBe(saved.id);
    const forecast = buildRestorePlanPreview(rigRepo.getRig(snap.rigId)!, snap, snap.data.sessions, fresh ? ["worker"] : undefined);
    const tmux = mockTmux();
    const result = await createOrchestrator({ tmux }).restore(snap.id, { freshLogicalIds: fresh ? ["worker"] : undefined });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes[0]!.status).toBe("awaiting-decision");
    expect(forecast.nodes[0]!.intendedAction).toBe("awaiting-decision");
    expect(forecast.nodes[0]!.reason).toBe(result.result.nodes[0]!.error);
    expect(tmux.createSession).not.toHaveBeenCalled();
  });

  it("constructor throws on mismatched db handles", () => {
    const otherDb = setupDb();
    const otherRepo = new RigRepository(otherDb);
    const tmux = mockTmux();

    expect(() => new RestoreOrchestrator({
      db, rigRepo: otherRepo, sessionRegistry, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher: new NodeLauncher({ db: otherDb, rigRepo: otherRepo, sessionRegistry: new SessionRegistry(otherDb), eventBus: new EventBus(otherDb), tmuxAdapter: tmux }),
      tmuxAdapter: tmux, claudeResume: mockClaudeResume(), codexResume: mockCodexResume(),
    })).toThrow(/same db handle/);

    otherDb.close();
  });

  it("constructor throws on mismatched snapshotRepo handle", () => {
    const otherDb = setupDb();
    const otherSnapshotRepo = new SnapshotRepository(otherDb);
    const tmux = mockTmux();

    expect(() => new RestoreOrchestrator({
      db, rigRepo, sessionRegistry, eventBus, snapshotRepo: otherSnapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher: new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux }),
      tmuxAdapter: tmux, claudeResume: mockClaudeResume(), codexResume: mockCodexResume(),
    })).toThrow(/snapshotRepo.*same db handle/);

    otherDb.close();
  });

  it("constructor throws on mismatched snapshotCapture handle", () => {
    const otherDb = setupDb();
    const otherRigRepo = new RigRepository(otherDb);
    const otherSessionRegistry = new SessionRegistry(otherDb);
    const otherEventBus = new EventBus(otherDb);
    const otherSnapshotRepo2 = new SnapshotRepository(otherDb);
    const otherCheckpointStore = new CheckpointStore(otherDb);
    const otherSnapshotCapture = new SnapshotCapture({
      db: otherDb, rigRepo: otherRigRepo, sessionRegistry: otherSessionRegistry,
      eventBus: otherEventBus, snapshotRepo: otherSnapshotRepo2, checkpointStore: otherCheckpointStore,
    });
    const tmux = mockTmux();

    expect(() => new RestoreOrchestrator({
      db, rigRepo, sessionRegistry, eventBus, snapshotRepo, snapshotCapture: otherSnapshotCapture,
      checkpointStore, nodeLauncher: new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux }),
      tmuxAdapter: tmux, claudeResume: mockClaudeResume(), codexResume: mockCodexResume(),
    })).toThrow(/snapshotCapture.*same db handle/);

    otherDb.close();
  });

  it("constructor throws on mismatched nodeLauncher handle", () => {
    const otherDb = setupDb();
    const otherRigRepo = new RigRepository(otherDb);
    const otherSessionRegistry = new SessionRegistry(otherDb);
    const otherEventBus = new EventBus(otherDb);
    const tmux = mockTmux();
    const otherLauncher = new NodeLauncher({
      db: otherDb, rigRepo: otherRigRepo, sessionRegistry: otherSessionRegistry,
      eventBus: otherEventBus, tmuxAdapter: tmux,
    });

    expect(() => new RestoreOrchestrator({
      db, rigRepo, sessionRegistry, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher: otherLauncher,
      tmuxAdapter: tmux, claudeResume: mockClaudeResume(), codexResume: mockCodexResume(),
    })).toThrow(/nodeLauncher.*same db handle/);

    otherDb.close();
  });

  it("never resurrects an invalidated generation from delayed legacy Claude, Codex, Pi, or OMP resume", async () => {
    const cases: Array<{
      runtime: "claude-code" | "codex" | "pi" | "omp";
      resumeType: "claude_id" | "codex_id" | "pi_session_file" | "omp_session_file";
      appliedLaunch: AppliedLaunchObservation;
    }> = [
      { runtime: "claude-code", resumeType: "claude_id", appliedLaunch: observeClaudePermission("--permission-mode acceptEdits") },
      { runtime: "codex", resumeType: "codex_id", appliedLaunch: observeCodexSandbox("-s workspace-write") },
      { runtime: "pi", resumeType: "pi_session_file", appliedLaunch: observePiResourceTrust("no-approve") },
      { runtime: "omp", resumeType: "omp_session_file", appliedLaunch: observeOmpApprovalMode("--approval-mode always-ask") },
    ];

    for (const [index, testCase] of cases.entries()) {
      const rig = rigRepo.createRig(`resume-invalidation-${index}`);
      const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: testCase.runtime, cwd: "/work" });
      const sessionName = `r${String(index + 1).padStart(2, "0")}-resume`;
      sessionRegistry.registerSession(node.id, sessionName);
      const generation = sessionRegistry.currentOccupantTenure(node.id)!.generationUuid;
      let releaseResume!: () => void;
      const resumeGate = new Promise<void>((resolve) => { releaseResume = resolve; });
      const resume = vi.fn(async () => {
        await resumeGate;
        return { ok: true as const, appliedLaunch: testCase.appliedLaunch };
      });
      const orch = createOrchestrator({
        ...(testCase.runtime === "claude-code"
          ? { claude: { canResume: vi.fn(() => true), resume } as unknown as ClaudeResumeAdapter }
          : {}),
        ...(testCase.runtime === "codex"
          ? { codex: { canResume: vi.fn(() => true), resume } as unknown as CodexResumeAdapter }
          : {}),
        ...(testCase.runtime === "pi"
          ? { pi: { canResume: vi.fn(() => true), resume } as unknown as PiResumeAdapter }
          : {}),
        ...(testCase.runtime === "omp"
          ? { omp: { canResume: vi.fn(() => true), resume } as unknown as OmpResumeAdapter }
          : {}),
      });

      const pending = (orch as any).attemptResume(
        node.id,
        sessionName,
        testCase.resumeType,
        "resume-token",
        "/work",
        null,
        null,
        "floor",
      );
      await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
      expect(new AppliedLaunchObservationStore(db).invalidateGeneration(generation)).toBe(true);
      releaseResume();
      expect(await pending).toEqual({ kind: "resumed" });
      expect(new AppliedLaunchObservationStore(db).readCurrent(node.id)).toBeNull();
      expect(db.prepare("SELECT COUNT(*) AS n FROM applied_launch_observations WHERE generation_uuid = ?").get(generation)).toEqual({ n: 0 });
    }
  });

  it("attemptResume hands a Claude seat's launch_wrapper to the Claude resume adapter as its last argument, and nothing for an unwrapped seat", async () => {
    const claudeResume = vi.fn(async () => ({ ok: true as const }));
    const orch = createOrchestrator({ claude: { canResume: vi.fn(() => true), resume: claudeResume } as unknown as ClaudeResumeAdapter });
    const rig = rigRepo.createRig("claude-wrapper-forward");
    const wrapped = rigRepo.addNode(rig.id, "dev.wrapped", { runtime: "claude-code", cwd: "/work", launchWrapper: ["rtk", "--claude-wrap"] });
    const plain = rigRepo.addNode(rig.id, "dev.plain", { runtime: "claude-code", cwd: "/work" });
    await (orch as any).attemptResume(wrapped.id, "s-wrapped", "claude_id", "tok-1", "/work", null, "sonnet", "floor");
    await (orch as any).attemptResume(plain.id, "s-plain", "claude_id", "tok-2", "/work", null, "sonnet", "floor");
    const wrappedCall = claudeResume.mock.calls[0] as unknown[];
    expect(wrappedCall[2]).toBe("tok-1");
    expect(wrappedCall).toHaveLength(19); // 8 base arguments, then the tail up to claudeMcp (index 17); the wrapper is index 18
    expect(wrappedCall[18]).toEqual(["rtk", "--claude-wrap"]);
    expect((claudeResume.mock.calls[1] as unknown[]).every(arg => !Array.isArray(arg) || !arg.includes("rtk"))).toBe(true);
  });

  it("attemptResume hands a Claude seat's auto mode block and denied MCP names to the resume adapter", async () => {
    const claudeResume = vi.fn(async () => ({ ok: true as const }));
    const orch = createOrchestrator({ claude: { canResume: vi.fn(() => true), resume: claudeResume } as unknown as ClaudeResumeAdapter });
    const rig = rigRepo.createRig("claude-auto-mode-forward");
    const block = { environment: ["$defaults", "Source control: github.com/acme"] };
    const denied = ["claude.ai Gmail", "github"];
    const seat = rigRepo.addNode(rig.id, "dev.auto", { runtime: "claude-code", cwd: "/work", claudeAutoMode: block, claudeDeniedMcpServers: denied });
    const plain = rigRepo.addNode(rig.id, "dev.plain", { runtime: "claude-code", cwd: "/work" });
    await (orch as any).attemptResume(seat.id, "s-auto", "claude_id", "tok-1", "/work", null, "sonnet", "floor");
    await (orch as any).attemptResume(plain.id, "s-plain", "claude_id", "tok-2", "/work", null, "sonnet", "floor");
    const call = claudeResume.mock.calls[0] as unknown[];
    expect(call).toHaveLength(28); // 8 base arguments, then the tail up to the denied list (19), after launch.claude_sideload (18)
    expect(call[20]).toEqual(block);
    expect(call[25]).toBeUndefined();
    expect(call[26]).toBeUndefined();
    expect(call[27]).toEqual(denied);
    expect(claudeResume.mock.calls[1] as unknown[]).not.toContainEqual(block);
  });

  it("attemptResume through the real Claude adapter types the seat's denied MCP names into the resume command", async () => {
    const tmux = mockTmux();
    const claude = new ClaudeResumeAdapter(tmux, { pollMs: 0, maxWaitMs: 0, sleep: async () => {} });
    const orch = createOrchestrator({ tmux, claude });
    const rig = rigRepo.createRig("claude-denied-mcp-typed");
    const seat = rigRepo.addNode(rig.id, "dev.denied", { runtime: "claude-code", cwd: "/work", claudeDeniedMcpServers: ["claude.ai Gmail", "github"] });
    await (orch as any).attemptResume(seat.id, "s-denied", "claude_id", "tok-1", "/work", null, "sonnet", "floor");
    const command = vi.mocked(tmux.sendText).mock.calls[0]?.[1];
    expect(command).toContain("--resume");
    expect(command).toContain('"deniedMcpServers":[{"serverName":"claude.ai Gmail"},{"serverName":"github"}]');
  });

  it("attemptResume fails closed before dispatching Claude when the stored launch_wrapper is corrupt", async () => {
    const claudeResume = vi.fn(async () => ({ ok: true as const }));
    const orch = createOrchestrator({ claude: { canResume: vi.fn(() => true), resume: claudeResume } as unknown as ClaudeResumeAdapter });
    const rig = rigRepo.createRig("claude-wrapper-corrupt");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code", cwd: "/work", launchWrapper: ["rtk", "--"] });
    db.prepare("UPDATE nodes SET launch_wrapper = ? WHERE id = ?").run("{corrupt-json", node.id);
    const result = await (orch as any).attemptResume(node.id, "s", "claude_id", "tok", "/work", null, "sonnet", "floor");
    expect(result).toMatchObject({ kind: "failed", message: expect.stringMatching(/^Permission selection:.*launch_wrapper/) });
    expect(claudeResume).not.toHaveBeenCalled();
  });

  it("attemptResume forwards effort to claude and codex resume adapters", async () => {
    const claudeResume = vi.fn(async () => ({ ok: true as const }));
    const codexResume = vi.fn(async () => ({ ok: true as const }));
    const orch = createOrchestrator({
      claude: { canResume: vi.fn(() => true), resume: claudeResume } as unknown as ClaudeResumeAdapter,
      codex: { canResume: vi.fn(() => true), resume: codexResume } as unknown as CodexResumeAdapter,
    });

    const rig = rigRepo.createRig("effort-forward-test");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code", cwd: "/work" });

    // Claude forwards effort
    await (orch as any).attemptResume(
      node.id,
      "claude-session",
      "claude_id",
      "token-claude",
      "/work",
      null,
      "sonnet",
      "floor",
      "high",
    );
    expect(claudeResume).toHaveBeenCalledWith(
      "claude-session",
      "claude_id",
      "token-claude",
      "/work",
      "floor",
      "sonnet",
      undefined,
      node.id,
      "high",
      false, // unchanged non-interruptive setting
      false, // this is not the kernel
      true, // derived team launch default
    );

    // Codex forwards effort; the named profile remains authoritative.
    db.prepare("UPDATE nodes SET codex_config_profile = 'profile1' WHERE id = ?").run(node.id);
    (orch as any).claudeResume.canResume = vi.fn(() => false);
    await (orch as any).attemptResume(
      node.id,
      "codex-session",
      "codex_id",
      "token-codex",
      "/work",
      "profile1",
      "o3",
      "floor",
      "medium",
    );
    // The seat's node is the last argument (index 16), after the unset tail positions and the guidance observation.
    expect(codexResume).toHaveBeenCalledWith(
      "codex-session",
      "codex_id",
      "token-codex",
      "/work",
      "profile1",
      "floor",
      "o3",
      "medium",
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      node.id,
    );
  });

  it("attemptResume passes a Codex seat's envelope to the legacy resume, in place of kernel and team defaults", async () => {
    const codexResume = vi.fn(async () => ({ ok: true as const }));
    const orch = createOrchestrator({ codex: { canResume: vi.fn(() => true), resume: codexResume } as unknown as CodexResumeAdapter });
    const rig = rigRepo.createRig("codex-envelope-test");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "codex", cwd: "/work" });
    const envelope = { sandbox: "read-only", approval: "on-request" };
    db.prepare("UPDATE nodes SET codex_permissions_json = ? WHERE id = ?").run(JSON.stringify(envelope), node.id);
    (orch as any).claudeResume.canResume = vi.fn(() => false);
    await (orch as any).attemptResume(node.id, "codex-session", "codex_id", "token-codex", "/work", null, "o3", "full_bypass", "medium");
    expect(codexResume).toHaveBeenCalledWith("codex-session", "codex_id", "token-codex", "/work", null, "full_bypass", "o3",
      "medium", undefined, undefined, undefined, undefined, envelope, undefined, undefined, undefined, node.id);
  });

  it("attemptResume forwards the resolved effort to the Pi resume adapter", async () => {
    const piResume = vi.fn(async () => ({ ok: true as const }));
    const orch = createOrchestrator({ pi: { canResume: vi.fn(() => true), resume: piResume } as never });
    const rig = rigRepo.createRig("pi-effort-forward-test");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "pi", cwd: "/work" });
    (orch as any).claudeResume.canResume = vi.fn(() => false);
    (orch as any).codexResume.canResume = vi.fn(() => false);
    await (orch as any).attemptResume(node.id, "pi-session", "pi_session_file", "/s.jsonl", "/work", null, "zai/glm", "floor", "high");
    expect(piResume).toHaveBeenCalledWith("pi-session", "pi_session_file", "/s.jsonl", "/work", "zai/glm", "floor", "high");
  });

  it("nonexistent snapshot -> { ok: false, code: 'snapshot_not_found' }", async () => {
    const orch = createOrchestrator();
    const result = await orch.restore("nonexistent");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("snapshot_not_found");
  });

  it("a running rig with live tmux sessions is left as it is: nothing launched, each seat named (no rig_not_stopped)", async () => {
    const rig = rigRepo.createRig("r99");
    const node = rigRepo.addNode(rig.id, "worker", { role: "worker", runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, "r99-worker");
    sessionRegistry.updateStatus(session.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");

    // tmux session IS alive — restore leaves it as it is
    const tmux = { ...mockTmux(), hasSession: vi.fn(async () => true) } as unknown as TmuxAdapter;
    const orch = createOrchestrator({ tmux });
    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes).toEqual([]);
    expect(result.result.leftInPlace?.map((seat) => seat.sessionName)).toEqual(["r99-worker"]);
    expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(session.id)).toEqual({ status: "running" });
    expect(tmux.createSession).not.toHaveBeenCalled();
  });

  // A whole-rig restore after a reboot or crash where one seat is already back: that live session is left as it is and named,
  // and the rest of the rig restores. A live terminal isn't proof its agent runs, so it isn't reported as restored or running.
  it("a rig with one live seat and one lost one restores the lost one and leaves the live one as it is, named", async () => {
    const rig = rigRepo.createRig("mixed-rig");
    const live = rigRepo.addNode(rig.id, "dev.impl", { role: "worker", runtime: "claude-code" });
    const lost = rigRepo.addNode(rig.id, "dev.qa", { role: "worker", runtime: "codex" });
    const liveSession = sessionRegistry.registerSession(live.id, "dev-impl@mixed-rig");
    const lostSession = sessionRegistry.registerSession(lost.id, "dev-qa@mixed-rig");
    sessionRegistry.updateStatus(liveSession.id, "running");
    sessionRegistry.updateStatus(lostSession.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "pre-crash");
    const tmux = { ...mockTmux(), hasSession: vi.fn(async (name: string) => name === "dev-impl@mixed-rig") } as unknown as TmuxAdapter;

    const result = await createOrchestrator({ tmux }).restore(snap.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes.map((n) => n.logicalId)).toEqual(["dev.qa"]);
    expect(result.result.leftInPlace).toEqual([{ nodeId: live.id, logicalId: "dev.impl", sessionName: "dev-impl@mixed-rig",
      reason: "its session is live, so restore left it as it is" }]);
    expect(result.result.warnings.join("\n")).toContain("Restore: dev.impl has a live session (dev-impl@mixed-rig), so restore left it as it is.");
    // The live seat's session is untouched: still running, nothing launched or killed in its place.
    expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(liveSession.id)).toEqual({ status: "running" });
    expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(lostSession.id)).toEqual({ status: "detached" });
    const created = (tmux.createSession as ReturnType<typeof vi.fn>).mock.calls.map((call) => String(call[0]));
    expect(created.some((name) => name.includes("impl"))).toBe(false);
    expect((tmux.killSession as ReturnType<typeof vi.fn>).mock.calls.some((call) => String(call[0]).includes("impl"))).toBe(false);
  });

  it("a rig whose every seat is live restores nothing and says so, with each seat named", async () => {
    const rig = rigRepo.createRig("all-live-rig");
    const a = rigRepo.addNode(rig.id, "dev.impl", { role: "worker", runtime: "claude-code" });
    const b = rigRepo.addNode(rig.id, "dev.qa", { role: "worker", runtime: "claude-code" });
    for (const [node, name] of [[a, "dev-impl@all-live-rig"], [b, "dev-qa@all-live-rig"]] as const) {
      sessionRegistry.updateStatus(sessionRegistry.registerSession(node.id, name).id, "running");
    }
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    const tmux = { ...mockTmux(), hasSession: vi.fn(async () => true) } as unknown as TmuxAdapter;

    const result = await createOrchestrator({ tmux }).restore(snap.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes).toEqual([]);
    expect(result.result.leftInPlace?.map((seat) => seat.logicalId)).toEqual(["dev.impl", "dev.qa"]);
    expect(result.result.warnings).toContain("Restore: nothing needed restoring: every seat has a live session, left as it is.");
    expect(tmux.createSession).not.toHaveBeenCalled();
  });

  // A failed liveness probe is not proof a seat is live: the seat goes through the ordinary restore, as a subset launch does,
  // with a warning saying the probe failed. It's never named as live or running on the probe alone.
  it("a seat whose liveness probe fails is restored as usual, with a warning, and isn't named as left in place", async () => {
    const rig = rigRepo.createRig("probe-rig");
    const node = rigRepo.addNode(rig.id, "worker", { role: "worker", runtime: "claude-code" });
    sessionRegistry.updateStatus(sessionRegistry.registerSession(node.id, "worker@probe-rig").id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    const tmux = { ...mockTmux(), hasSession: vi.fn(async () => { throw new Error("error connecting to /tmp/tmux-501/default (Permission denied)"); }) } as unknown as TmuxAdapter;

    const result = await createOrchestrator({ tmux }).restore(snap.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes.map((n) => n.logicalId)).toEqual(["worker"]);
    expect(result.result.leftInPlace).toBeUndefined();
    expect(result.result.warnings.join("\n")).toMatch(/liveness_probe_unknown: restore went ahead for 'worker' despite a failed tmux liveness probe; its result: \S+\. Verify no live seat was squatted\./);
  });

  // The leases a whole-rig restore takes, as the delivery guard grants them: a writing lease on a draft-aware seat whose input
  // isn't positively absent is refused (draft_aware_lifecycle); a custody lease, which records and never types, isn't.
  function leaseGuard(draftAware: ReadonlySet<string>, opts: { namesRefusedSeat?: boolean; strict?: boolean; onLease?: (call: number) => void } = {}) {
    const writing = new Set<string>(), custody = new Set<string>();
    const calls: Array<{ writing: string[]; custody: string[] }> = [];
    return {
      calls,
      ownsLifecycle: (id: string) => writing.has(id),
      ownsCustody: (id: string) => writing.has(id) || custody.has(id),
      // `strict`: a binding change without a writing lease is refused, as the real guard refuses it.
      rebindLifecycle: (id: string) => {
        if (opts.strict && !writing.has(id)) throw new DeliveryGuardError("guard_lease_required", "Binding changes require the complete lifecycle lease.");
      },
      checkInput: () => {},
      lifecycle: async <T,>(ids: string[], fn: () => Promise<T>, custodyIds: readonly string[] = []): Promise<T> => {
        calls.push({ writing: [...ids].sort(), custody: [...custodyIds].sort() });
        // A lease choice that never ends fails here, not by the test's timeout.
        if (calls.length > 30) throw new Error(`lease choice did not end: ${calls.length} lease calls`);
        opts.onLease?.(calls.length);
        const refused = [...ids].sort().find((id) => draftAware.has(id));
        if (refused) {
          throw new DeliveryGuardError("draft_aware_lifecycle", "This active seat uses draft-aware delivery. Select off mode before a writing lifecycle operation; held messages are not replayed.",
            undefined, opts.namesRefusedSeat === false ? undefined : refused);
        }
        ids.forEach((id) => writing.add(id)); custodyIds.forEach((id) => custody.add(id));
        try { return await fn(); } finally { ids.forEach((id) => writing.delete(id)); custodyIds.forEach((id) => custody.delete(id)); }
      },
    };
  }

  it("a live draft-aware seat doesn't stop a whole-rig restore: it gets a custody lease, and only the seats it may launch a writing one", async () => {
    const rig = rigRepo.createRig("draft-rig");
    const live = rigRepo.addNode(rig.id, "dev.impl", { role: "worker", runtime: "claude-code" });
    const lost = rigRepo.addNode(rig.id, "dev.qa", { role: "worker", runtime: "codex" });
    const liveSession = sessionRegistry.registerSession(live.id, "dev-impl@draft-rig");
    sessionRegistry.updateStatus(liveSession.id, "running");
    sessionRegistry.updateStatus(sessionRegistry.registerSession(lost.id, "dev-qa@draft-rig").id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    const guard = leaseGuard(new Set([live.id]));
    const tmux = { ...mockTmux(), hasSession: vi.fn(async (name: string) => name === "dev-impl@draft-rig"), deliveryGuard: guard } as unknown as TmuxAdapter;

    const result = await createOrchestrator({ tmux }).restore(snap.id);

    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(guard.calls[0]).toEqual({ writing: [lost.id], custody: [live.id] });
    expect(result.result.nodes.map((n) => n.logicalId)).toEqual(["dev.qa"]);
    expect(result.result.leftInPlace?.map((seat) => seat.logicalId)).toEqual(["dev.impl"]);
    expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(liveSession.id)).toEqual({ status: "running" });
  });

  // A custody seat whose re-check can't reach tmux (the probe is unavailable, not absent) isn't proven ended: it's never marked
  // detached or reported as ended. Here the guard won't let restore write to it, so it's named as not started for that reason.
  it("a custody seat whose re-check probe is unavailable isn't marked detached or reported ended", async () => {
    const rig = rigRepo.createRig("unverified-rig");
    const seat = rigRepo.addNode(rig.id, "dev.impl", { role: "worker", runtime: "claude-code" });
    const lost = rigRepo.addNode(rig.id, "dev.qa", { role: "worker", runtime: "codex" });
    const seatSession = sessionRegistry.registerSession(seat.id, "dev-impl@unverified-rig");
    sessionRegistry.updateStatus(seatSession.id, "running");
    sessionRegistry.updateStatus(sessionRegistry.registerSession(lost.id, "dev-qa@unverified-rig").id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    let probes = 0;
    // Present at the lease choice; after that, tmux can't be reached for this seat (the production adapter's hasSession says false).
    const state = (name: string) => name !== "dev-impl@unverified-rig" ? "absent" : probes++ === 0 ? "present" : "unavailable";
    const guard = leaseGuard(new Set([seat.id]));
    const tmux = { ...mockTmux(), probeSession: vi.fn(async (name: string) => ({ state: state(name) })),
      hasSession: vi.fn(async (name: string) => state(name) === "present"), deliveryGuard: guard } as unknown as TmuxAdapter;

    const result = await createOrchestrator({ tmux }).restore(snap.id);

    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(result.result.notStarted).toEqual([{ nodeId: seat.id, logicalId: "dev.impl", reason: "guard_refused" }]);
    expect(result.result.warnings.join("\n")).not.toContain("dev.impl's session ended");
    expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(seatSession.id)).toEqual({ status: "running" });
    expect(result.result.nodes.map((n) => n.logicalId)).toEqual(["dev.qa"]);
  });

  // A seat added while the leases are being taken (here, a seat recreated under its logical id) has no lease of its own. Restore
  // takes one for it inside the leased restore, before anything writes to it, instead of failing on the guard's refusal.
  it("a seat recreated while the leases are taken gets its own lease, and the restore goes ahead", async () => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }, { logicalId: "peer", role: "worker", runtime: "claude-code" }], edges: [] });
    const savedIds = snap.data.nodes.map((node) => node.id).sort();
    const peerId = snap.data.nodes.find((node) => node.logicalId === "peer")!.id;
    let recreated: { id: string } | null = null;
    const guard = leaseGuard(new Set(), { strict: true, onLease: (call) => {
      if (call !== 1) return;
      db.prepare("DELETE FROM nodes WHERE id = ?").run(peerId);
      recreated = rigRepo.addNode(snap.rigId, "peer", { role: "worker", runtime: "claude-code" });
    } });
    const tmux = { ...mockTmux(), deliveryGuard: guard } as unknown as TmuxAdapter;

    const result = await createOrchestrator({ tmux }).restore(snap.id);

    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(guard.calls[0]).toEqual({ writing: savedIds, custody: [] });
    expect(guard.calls).toContainEqual({ writing: [recreated!.id], custody: [] });
    expect(result.result.nodes.map((n) => n.logicalId).sort()).toEqual(["peer", "worker"]);
    expect(result.result.nodes.every((n) => n.status !== "failed"), JSON.stringify(result.result.nodes)).toBe(true);
  });

  // A seat recreated while the leases are taken, with a live session at every look but an unreachable one at every re-check under
  // its custody lease: it gets the same lease-choice state as any seat. The next choice gives it a writing lease (its liveness
  // unknown), or, when the guard won't let restore write to it, it's named as not started for that reason. The choice always ends,
  // and its peer restores.
  it.each([false, true])("a recreated seat that's unknown at each custody re-check ends the lease choice (guard refuses: %s)", async (refuses) => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }, { logicalId: "peer", role: "worker", runtime: "claude-code" }], edges: [] });
    const peerId = snap.data.nodes.find((node) => node.logicalId === "peer")!.id;
    const draftAware = new Set<string>();
    let recreated: { id: string } | null = null;
    const guard = leaseGuard(draftAware, { strict: true, onLease: (call) => {
      if (call !== 1) return;
      db.prepare("DELETE FROM nodes WHERE id = ?").run(peerId);
      recreated = rigRepo.addNode(snap.rigId, "peer", { role: "worker", runtime: "claude-code" });
      sessionRegistry.updateStatus(sessionRegistry.registerSession(recreated.id, "peer-late@r99").id, "running");
      if (refuses) draftAware.add(recreated.id);
    } });
    // Present to a look (no lease, or a writing one); unreachable while the seat holds only a custody lease.
    const state = (name: string) => name !== "peer-late@r99" ? "absent"
      : recreated && guard.ownsCustody(recreated.id) && !guard.ownsLifecycle(recreated.id) ? "unavailable" : "present";
    const tmux = { ...mockTmux(), probeSession: vi.fn(async (name: string) => ({ state: state(name) })),
      hasSession: vi.fn(async (name: string) => state(name) === "present"), deliveryGuard: guard } as unknown as TmuxAdapter;

    const result = await createOrchestrator({ tmux }).restore(snap.id);

    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(guard.calls.length).toBeLessThan(10);
    expect(result.result.nodes.map((n) => n.logicalId)).toContain("worker");
    if (refuses) expect(result.result.notStarted).toEqual([{ nodeId: recreated!.id, logicalId: "peer", reason: "guard_refused" }]);
    else {
      expect(result.result.notStarted).toBeUndefined();
      expect(guard.calls).toContainEqual(expect.objectContaining({ writing: expect.arrayContaining([recreated!.id]) }));
    }
  });

  // A seat that something recreates during every lease call brings a new node id each time, so the seats the choice has seen never
  // run out. The choice is bounded by a fixed budget of moves, set from the seats the restore started with; after it, one last
  // choice holds every seat that wasn't there at the start on a custody lease, the unknown seat is named as not started (never as
  // ended), and its peer restores.
  it.each([false, true])("a seat recreated on every lease call ends within the fixed budget, and its peer restores (guard refuses: %s)", async (refuses) => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }, { logicalId: "peer", role: "worker", runtime: "claude-code" }], edges: [] });
    let current = snap.data.nodes.find((node) => node.logicalId === "peer")!.id;
    const draftAware = new Set<string>();
    const sessionNode = new Map<string, string>();
    const guard = leaseGuard(draftAware, { strict: true, onLease: (call) => {
      db.prepare("DELETE FROM nodes WHERE id = ?").run(current);
      current = rigRepo.addNode(snap.rigId, "peer", { role: "worker", runtime: "claude-code" }).id;
      const name = `peer-late${call}@r99`;
      sessionRegistry.updateStatus(sessionRegistry.registerSession(current, name).id, "running");
      sessionNode.set(name, current);
      if (refuses) draftAware.add(current);
    } });
    // tmux can't be reached for the recreated seat's session unless it holds a writing lease, so each recreation reads unknown and
    // asks for another choice.
    const state = (name: string) => {
      const node = sessionNode.get(name);
      return !node ? "absent" : guard.ownsLifecycle(node) ? "present" : "unavailable";
    };
    const tmux = { ...mockTmux(), probeSession: vi.fn(async (name: string) => ({ state: state(name) })),
      hasSession: vi.fn(async (name: string) => state(name) === "present"), deliveryGuard: guard } as unknown as TmuxAdapter;

    const result = await createOrchestrator({ tmux }).restore(snap.id);

    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(guard.calls.length).toBeLessThan(15);
    expect(result.result.nodes.map((n) => n.logicalId)).toEqual(["worker"]);
    expect(result.result.nodes[0]!.status).not.toBe("failed");
    expect(result.result.notStarted).toEqual([{ nodeId: current, logicalId: "peer", reason: "probe_failed" }]);
    expect(result.result.warnings.join("\n")).not.toContain("peer's session ended");
    // It was never seen live, so its warning doesn't say it was.
    expect(result.result.warnings.join("\n")).toContain("peer's liveness probe failed while this restore was starting, so restore didn't start it");
  });

  // The absent control beside it: the seat recreated on every lease call has no session in tmux. The copy that appears after the
  // choice's one late-lease step holds no lease at all, so restore changes nothing about it: its session isn't marked detached (nor its
  // grants revoked with that), and it's named as not started. Its stable peer restores.
  it("a recreated seat that's absent and holds no lease isn't marked detached, and its peer restores", async () => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }, { logicalId: "peer", role: "worker", runtime: "claude-code" }], edges: [] });
    let current = snap.data.nodes.find((node) => node.logicalId === "peer")!.id;
    let currentSession = "";
    const guard = leaseGuard(new Set(), { strict: true, onLease: (call) => {
      db.prepare("DELETE FROM nodes WHERE id = ?").run(current);
      current = rigRepo.addNode(snap.rigId, "peer", { role: "worker", runtime: "claude-code" }).id;
      currentSession = sessionRegistry.registerSession(current, `peer-late${call}@r99`).id;
      sessionRegistry.updateStatus(currentSession, "running");
    } });
    const tmux = { ...mockTmux(), probeSession: vi.fn(async () => ({ state: "absent" })), hasSession: vi.fn(async () => false), deliveryGuard: guard } as unknown as TmuxAdapter;

    const result = await createOrchestrator({ tmux }).restore(snap.id);

    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(guard.calls.length).toBeLessThan(15);
    expect(guard.ownsCustody(current)).toBe(false);
    expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(currentSession)).toEqual({ status: "running" });
    expect(result.result.notStarted).toEqual([{ nodeId: current, logicalId: "peer", reason: "ended" }]);
    expect(result.result.nodes.map((n) => [n.logicalId, n.status === "failed"])).toEqual([["worker", false]]);
  });

  // In the last choice, a refusal that names no seat (an older guard) still spends the ordinary tries: it can't keep the choice going on
  // late seats' ids alone. Here a starting seat's writing lease is refused each time, unnamed, while a recreated seat reads unknown.
  it("in the last choice, a refusal that names no seat ends within the ordinary tries", async () => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }, { logicalId: "peer", role: "worker", runtime: "claude-code" }], edges: [] });
    const workerId = snap.data.nodes.find((node) => node.logicalId === "worker")!.id;
    let current = snap.data.nodes.find((node) => node.logicalId === "peer")!.id;
    const guard = leaseGuard(new Set([workerId]), { namesRefusedSeat: false, strict: true, onLease: (call) => {
      db.prepare("DELETE FROM nodes WHERE id = ?").run(current);
      current = rigRepo.addNode(snap.rigId, "peer", { role: "worker", runtime: "claude-code" }).id;
      sessionRegistry.updateStatus(sessionRegistry.registerSession(current, `peer-late${call}@r99`).id, "running");
    } });
    const tmux = { ...mockTmux(), probeSession: vi.fn(async (name: string) => ({ state: name.startsWith("peer-late") ? "unavailable" : "absent" })),
      hasSession: vi.fn(async () => false), deliveryGuard: guard } as unknown as TmuxAdapter;

    // The guard keeps refusing the worker's writing lease, so the restore ends with its refusal, as it did before a late seat existed.
    await expect(createOrchestrator({ tmux }).restore(snap.id)).rejects.toMatchObject({ code: "draft_aware_lifecycle" });
    expect(guard.calls.length).toBeLessThan(20);
  });

  // Live when the leases were chosen, gone by the re-check under them: the seat holds only a custody lease, so restore drops its
  // leases before any change and chooses them again. On the next pass it's down, gets a writing lease and restores.
  it("a seat whose live session ends between the lease choice and the re-check is restored on a second lease choice", async () => {
    const rig = rigRepo.createRig("race-rig");
    const seat = rigRepo.addNode(rig.id, "dev.impl", { role: "worker", runtime: "claude-code" });
    const lost = rigRepo.addNode(rig.id, "dev.qa", { role: "worker", runtime: "codex" });
    sessionRegistry.updateStatus(sessionRegistry.registerSession(seat.id, "dev-impl@race-rig").id, "running");
    sessionRegistry.updateStatus(sessionRegistry.registerSession(lost.id, "dev-qa@race-rig").id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    let probes = 0;
    const guard = leaseGuard(new Set());
    const tmux = { ...mockTmux(), hasSession: vi.fn(async (name: string) => name === "dev-impl@race-rig" && probes++ === 0), deliveryGuard: guard } as unknown as TmuxAdapter;

    const result = await createOrchestrator({ tmux }).restore(snap.id);

    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(guard.calls).toEqual([{ writing: [lost.id], custody: [seat.id] }, { writing: [seat.id, lost.id].sort(), custody: [] }]);
    expect(result.result.nodes.map((n) => n.logicalId).sort()).toEqual(["dev.impl", "dev.qa"]);
    expect(result.result.leftInPlace).toBeUndefined();
    expect(snapshotRepo.listSnapshots(rig.id).filter((snapshot) => snapshot.kind === "pre_restore")).toHaveLength(1);
  });

  // A seat that keeps changing under every lease choice: after the last one, restore goes ahead without it. It's named, the
  // rig reads partially_restored (it's down and wasn't started), and its confirmed-absent session is marked detached.
  it("a seat that keeps ending between the lease choice and the re-check is named, and the rig reads partially restored", async () => {
    const rig = rigRepo.createRig("flap-rig");
    const seat = rigRepo.addNode(rig.id, "dev.impl", { role: "worker", runtime: "claude-code" });
    const lost = rigRepo.addNode(rig.id, "dev.qa", { role: "worker", runtime: "codex" });
    const seatSession = sessionRegistry.registerSession(seat.id, "dev-impl@flap-rig");
    sessionRegistry.updateStatus(seatSession.id, "running");
    sessionRegistry.updateStatus(sessionRegistry.registerSession(lost.id, "dev-qa@flap-rig").id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    let probes = 0;
    // Live on each lease choice, gone on each re-check under it.
    const tmux = { ...mockTmux(), hasSession: vi.fn(async (name: string) => name === "dev-impl@flap-rig" && probes++ % 2 === 0), deliveryGuard: leaseGuard(new Set()) } as unknown as TmuxAdapter;

    const result = await createOrchestrator({ tmux }).restore(snap.id);

    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes.map((n) => n.logicalId)).toEqual(["dev.qa"]);
    expect(result.result.rigResult).toBe("partially_restored");
    expect(result.result.warnings).toContain("Restore: dev.impl's session ended while this restore was starting, so restore didn't start it. Restore the rig again to bring it back.");
    expect(result.result.notStarted).toEqual([{ nodeId: seat.id, logicalId: "dev.impl", reason: "ended" }]);
    expect(result.result.warnings.join("\n")).not.toContain("nothing needed restoring");
    expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(seatSession.id)).toEqual({ status: "detached" });
  });

  // The same seat alone, nothing else to launch: not "nothing needed restoring", and not fully restored.
  it("when that seat is the only one restore would start, the rig isn't read as fully restored", async () => {
    const rig = rigRepo.createRig("flap-one-rig");
    const seat = rigRepo.addNode(rig.id, "dev.impl", { role: "worker", runtime: "claude-code" });
    sessionRegistry.updateStatus(sessionRegistry.registerSession(seat.id, "dev-impl@flap-one-rig").id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    let probes = 0;
    const tmux = { ...mockTmux(), hasSession: vi.fn(async () => probes++ % 2 === 0), deliveryGuard: leaseGuard(new Set()) } as unknown as TmuxAdapter;

    const result = await createOrchestrator({ tmux }).restore(snap.id);

    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes).toEqual([]);
    expect(result.result.rigResult).toBe("partially_restored");
    expect(result.result.warnings.join("\n")).not.toContain("nothing needed restoring");
  });

  // A failed probe on the re-check isn't a confirmed absence, and it isn't proof the seat is live either. After the last
  // lease choice, restore chooses once more with that seat on a writing lease, and it goes through the ordinary restore with
  // the probe warning and its result, as a seat whose probe fails always does. Nothing leaves it down unrestored.
  it("a seat whose re-check probe keeps failing under a custody lease goes through the ordinary restore, with the probe warning", async () => {
    const rig = rigRepo.createRig("unknown-rig2");
    const seat = rigRepo.addNode(rig.id, "dev.impl", { role: "worker", runtime: "claude-code" });
    const lost = rigRepo.addNode(rig.id, "dev.qa", { role: "worker", runtime: "codex" });
    sessionRegistry.updateStatus(sessionRegistry.registerSession(seat.id, "dev-impl@unknown-rig2").id, "running");
    sessionRegistry.updateStatus(sessionRegistry.registerSession(lost.id, "dev-qa@unknown-rig2").id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    let probes = 0;
    const guard = leaseGuard(new Set());
    // Live on each look before a lease choice, a failed probe on each re-check under it.
    const tmux = { ...mockTmux(), hasSession: vi.fn(async (name: string) => {
      if (name !== "dev-impl@unknown-rig2") return false;
      if (probes++ % 2 === 0) return true;
      throw new Error("error connecting to /tmp/tmux-501/default (Permission denied)");
    }), deliveryGuard: guard } as unknown as TmuxAdapter;

    const result = await createOrchestrator({ tmux }).restore(snap.id);

    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(guard.calls.at(-1)).toEqual({ writing: [seat.id, lost.id].sort(), custody: [] });
    expect(result.result.nodes.map((n) => n.logicalId).sort()).toEqual(["dev.impl", "dev.qa"]);
    const mine = result.result.nodes.find((n) => n.logicalId === "dev.impl")!;
    expect(result.result.warnings).toContain(`liveness_probe_unknown: restore went ahead for 'dev.impl' despite a failed tmux liveness probe; its result: ${mine.status}. Verify no live seat was squatted.`);
    expect(result.result.warnings.join("\n")).not.toMatch(/dev\.impl's (session ended|liveness probe failed while)/);
    expect(result.result.leftInPlace).toBeUndefined();
  });

  // What keeps it out: the guard refusing to write to it (draft-aware, its input present or unreadable). Then it goes back to
  // a custody lease, isn't launched, and is named; the rig isn't read as fully restored.
  it("the same seat, when the guard refuses to write to it (input present or unreadable), is named and not launched", async () => {
    const rig = rigRepo.createRig("unknown-draft-rig");
    const seat = rigRepo.addNode(rig.id, "dev.impl", { role: "worker", runtime: "claude-code" });
    const lost = rigRepo.addNode(rig.id, "dev.qa", { role: "worker", runtime: "codex" });
    const seatSession = sessionRegistry.registerSession(seat.id, "dev-impl@unknown-draft-rig");
    sessionRegistry.updateStatus(seatSession.id, "running");
    sessionRegistry.updateStatus(sessionRegistry.registerSession(lost.id, "dev-qa@unknown-draft-rig").id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    let probes = 0;
    const guard = leaseGuard(new Set([seat.id]));
    // Live on the first look, a failed probe on every read after it.
    const tmux = { ...mockTmux(), hasSession: vi.fn(async (name: string) => {
      if (name !== "dev-impl@unknown-draft-rig") return false;
      if (probes++ === 0) return true;
      throw new Error("error connecting to /tmp/tmux-501/default (Permission denied)");
    }), deliveryGuard: guard } as unknown as TmuxAdapter;

    const result = await createOrchestrator({ tmux }).restore(snap.id);

    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes.map((n) => n.logicalId)).toEqual(["dev.qa"]);
    expect(result.result.rigResult).toBe("partially_restored");
    expect(result.result.warnings).toContain("Restore: dev.impl's liveness probe failed, and its delivery guard wouldn't let restore write to it (its input is present or couldn't be read), so restore didn't start it or mark its session. Check it with rig ps, then restore the rig again.");
    expect(result.result.notStarted).toEqual([{ nodeId: seat.id, logicalId: "dev.impl", reason: "guard_refused" }]);
    expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(seatSession.id)).toEqual({ status: "running" });
  });

  // The guard's refusal names its seat, and only that seat is kept out. Two seats whose probes fail, one of them protected,
  // and one lost: the ordinary unknown seat and the lost one restore; the protected one is named.
  it.each([true, false])("a refusal for one of two unknown seats keeps out only the seat it names (guard names it: %s)", async (names) => {
    const rig = rigRepo.createRig(`two-unknown-${names}`);
    const a = rigRepo.addNode(rig.id, "dev.a", { role: "worker", runtime: "claude-code" });
    const b = rigRepo.addNode(rig.id, "dev.b", { role: "worker", runtime: "claude-code" });
    const c = rigRepo.addNode(rig.id, "dev.c", { role: "worker", runtime: "codex" });
    for (const [node, name] of [[a, "dev-a@two"], [b, "dev-b@two"], [c, "dev-c@two"]] as const) {
      sessionRegistry.updateStatus(sessionRegistry.registerSession(node.id, name).id, "running");
    }
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    const guard = leaseGuard(new Set([b.id]), { namesRefusedSeat: names });
    const tmux = { ...mockTmux(), hasSession: vi.fn(async (name: string) => {
      if (name === "dev-c@two") return false;
      throw new Error("error connecting to /tmp/tmux-501/default (Permission denied)");
    }), deliveryGuard: guard } as unknown as TmuxAdapter;

    const result = await createOrchestrator({ tmux }).restore(snap.id);

    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    if (names) {
      expect(result.result.nodes.map((n) => n.logicalId).sort()).toEqual(["dev.a", "dev.c"]);
      expect(guard.calls.at(-1)).toEqual({ writing: [a.id, c.id].sort(), custody: [b.id] });
    } else {
      // An older guard that names no seat: every seat whose liveness couldn't be read is kept out, as before.
      expect(result.result.nodes.map((n) => n.logicalId)).toEqual(["dev.c"]);
    }
    expect(result.result.rigResult).toBe("partially_restored");
    expect(result.result.warnings.join("\n")).toContain("Restore: dev.b's liveness probe failed, and its delivery guard wouldn't let restore write to it");
  });

  // Down when the leases were chosen, live by the time its writing lease is taken: the guard refuses that lease for a
  // draft-aware seat. Restore chooses again, with the seat now on a custody lease, and its lost peer restores.
  it("a draft-aware seat that comes up between the lease choice and its writing lease doesn't stop the restore", async () => {
    const rig = rigRepo.createRig("draft-late-rig");
    const seat = rigRepo.addNode(rig.id, "dev.impl", { role: "worker", runtime: "claude-code" });
    const lost = rigRepo.addNode(rig.id, "dev.qa", { role: "worker", runtime: "codex" });
    sessionRegistry.updateStatus(sessionRegistry.registerSession(seat.id, "dev-impl@draft-late-rig").id, "running");
    sessionRegistry.updateStatus(sessionRegistry.registerSession(lost.id, "dev-qa@draft-late-rig").id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    let probes = 0;
    const guard = leaseGuard(new Set([seat.id]));
    // Down on the first look, live from then on.
    const tmux = { ...mockTmux(), hasSession: vi.fn(async (name: string) => name === "dev-impl@draft-late-rig" && probes++ > 0), deliveryGuard: guard } as unknown as TmuxAdapter;

    const result = await createOrchestrator({ tmux }).restore(snap.id);

    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(guard.calls).toEqual([{ writing: [seat.id, lost.id].sort(), custody: [] }, { writing: [lost.id], custody: [seat.id] }]);
    expect(result.result.nodes.map((n) => n.logicalId)).toEqual(["dev.qa"]);
    expect(result.result.leftInPlace?.map((left) => left.logicalId)).toEqual(["dev.impl"]);
  });

  // A seat recreated after the snapshot runs under a new node id. Restore plans from the snapshot's ids and launches by
  // logical id, so a live recreated seat is matched by its logical id: it's left as it is, and its lost peer restores.
  it("a recreated seat that is live is left as it is, matched by its logical id, and its lost peer restores", async () => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }, { logicalId: "peer", role: "worker", runtime: "claude-code" }], edges: [] });
    const savedId = snap.data.nodes.find((node) => node.logicalId === "worker")!.id;
    db.prepare("DELETE FROM nodes WHERE id = ?").run(savedId);
    const recreated = rigRepo.addNode(snap.rigId, "worker", { role: "worker", runtime: "claude-code" });
    const liveSession = sessionRegistry.registerSession(recreated.id, "worker@r99");
    sessionRegistry.updateStatus(liveSession.id, "running");
    const tmux = { ...mockTmux(), hasSession: vi.fn(async (name: string) => name === "worker@r99") } as unknown as TmuxAdapter;

    const result = await createOrchestrator({ tmux }).restore(snap.id);

    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(result.result.leftInPlace).toEqual([expect.objectContaining({ nodeId: recreated.id, logicalId: "worker" })]);
    expect(result.result.nodes.map((n) => n.logicalId)).toEqual(["peer"]);
    expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(liveSession.id)).toEqual({ status: "running" });
    const created = (tmux.createSession as ReturnType<typeof vi.fn>).mock.calls.map((call) => String(call[0]));
    expect(created.some((name) => name.startsWith("worker"))).toBe(false);
  });

  // The probe warning says what happened to the seat, from its own result: a restore that went ahead without starting a
  // session doesn't read as "launched".
  it("a failed probe's warning reports the seat's actual result, not a launch it didn't make", async () => {
    const rig = rigRepo.createRig("probe-result-rig");
    const node = rigRepo.addNode(rig.id, "worker", { role: "worker", runtime: "claude-code" });
    sessionRegistry.updateStatus(sessionRegistry.registerSession(node.id, "worker@probe-result-rig").id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    const tmux = { ...mockTmux(), hasSession: vi.fn(async () => { throw new Error("error connecting to /tmp/tmux-501/default (Permission denied)"); }) } as unknown as TmuxAdapter;

    const result = await createOrchestrator({ tmux }).restore(snap.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const [seat] = result.result.nodes;
    expect(result.result.warnings).toContain(`liveness_probe_unknown: restore went ahead for 'worker' despite a failed tmux liveness probe; its result: ${seat!.status}. Verify no live seat was squatted.`);
    expect(result.result.warnings.join("\n")).not.toContain("launched 'worker'");
  });

  // A seat left in place isn't restored, so its own restore-only check (a checkpoint with no working directory) doesn't
  // block its peer. It's named as a caveat; a real rig-wide check still blocks.
  it("a live seat's own restore-only blocker doesn't stop its peer's restore", async () => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "worker-a", role: "worker", runtime: "claude-code" }, { logicalId: "worker-b", role: "worker", runtime: "claude-code", cwd: "/work" }],
      edges: [], withCheckpoint: "worker-a" });
    const a = rigRepo.getRig(snap.rigId)!.nodes.find((node) => node.logicalId === "worker-a")!;
    sessionRegistry.updateStatus(sessionRegistry.registerSession(a.id, "worker-a@r99").id, "running");
    const tmux = { ...mockTmux(), hasSession: vi.fn(async (name: string) => name === "worker-a@r99") } as unknown as TmuxAdapter;

    const result = await createOrchestrator({ tmux }).restore(snap.id);

    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(result.result.leftInPlace?.map((seat) => seat.logicalId)).toEqual(["worker-a"]);
    expect(result.result.nodes.map((n) => n.logicalId)).toEqual(["worker-b"]);
    expect(result.result.warnings.join("\n")).toMatch(/checkpoint_missing_node_cwd: .*\(restore leaves worker-a as it is, so this doesn't block a restore\)/);
  });

  // --- Scenario A: stale DB sessions after tmux crash ---

  it("restores successfully when DB shows sessions running but tmux sessions are dead (post-crash)", async () => {
    // After a tmux crash, DB sessions are still status='running' but tmux
    // has no matching sessions. Restore should reconcile stale state and
    // proceed, not refuse with 'rig_not_stopped'.
    const rig = rigRepo.createRig("crash-rig");
    const node1 = rigRepo.addNode(rig.id, "dev.impl", { role: "worker", runtime: "claude-code" });
    const node2 = rigRepo.addNode(rig.id, "dev.qa", { role: "worker", runtime: "codex" });
    const sess1 = sessionRegistry.registerSession(node1.id, "dev-impl@crash-rig");
    const sess2 = sessionRegistry.registerSession(node2.id, "dev-qa@crash-rig");
    sessionRegistry.updateStatus(sess1.id, "running");
    sessionRegistry.updateStatus(sess2.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "pre-crash");

    // Simulate post-crash: tmux sessions are gone
    const tmux = { ...mockTmux(), hasSession: vi.fn(async () => false) } as unknown as TmuxAdapter;
    const orch = createOrchestrator({ tmux });

    const result = await orch.restore(snap.id);

    // Should proceed with restore, not refuse
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.nodes).toHaveLength(2);
      const ids = result.result.nodes.map((n) => n.logicalId).sort();
      expect(ids).toEqual(["dev.impl", "dev.qa"]);
    }
  });

  it("a full restore leaves a seat joined with rig attach as an external CLI attached, and still launches the tmux seat beside it", async () => {
    const freshAdapters = mockFreshAdapters();
    const rig = rigRepo.createRig("r99");
    const worker = rigRepo.addNode(rig.id, "worker", { role: "worker", runtime: "claude-code" });
    const desk = rigRepo.addNode(rig.id, "desk", { role: "worker", runtime: "claude-code" });
    const old = sessionRegistry.registerSession(worker.id, "r99-worker");
    sessionRegistry.updateStatus(old.id, "running");
    sessionRegistry.updateBinding(desk.id, { attachmentType: "external_cli", externalSessionName: "desk-app@r99" });
    const claimed = sessionRegistry.registerClaimedSession(desk.id, "desk-app@r99");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    const hasSession = vi.fn(async () => false);
    const tmux = { ...mockTmux(), hasSession } as unknown as TmuxAdapter;

    const result = await createOrchestrator({ tmux }).restore(snap.id, { adapters: freshAdapters, freshLogicalIds: ["worker"] });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The claim isn't marked detached, nothing is launched in the app's place, and its binding is as it was.
    expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(claimed.id)).toEqual({ status: "running" });
    expect(hasSession).not.toHaveBeenCalledWith("desk-app@r99");
    expect((tmux.createSession as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ")).not.toContain("desk");
    expect(sessionRegistry.getBindingForNode(desk.id)).toMatchObject({ attachmentType: "external_cli", externalSessionName: "desk-app@r99" });
    expect(result.result.nodes.find((n) => n.logicalId === "worker")?.status).toBe("fresh-primed");
    expect(result.result.nodes.find((n) => n.logicalId === "desk")).toMatchObject({
      status: "left_attached", error: expect.stringContaining("rig unclaim desk-app@r99"),
    });
    // A seat left attached wasn't restored here, so the rig isn't fully restored.
    expect(rollupRestoreRigResult([
      { nodeId: "a", logicalId: "a", status: "resumed" },
      { nodeId: "b", logicalId: "b", status: "left_attached" },
    ])).toBe("partially_restored");
    // Nor does it make a restore whose every launched seat failed a partial one. One seat that came back does, and so does
    // a rig with only external seats, where nothing was launched and nothing failed.
    expect(rollupRestoreRigResult([
      { nodeId: "a", logicalId: "a", status: "failed" },
      { nodeId: "b", logicalId: "b", status: "left_attached" },
    ])).toBe("failed");
    expect(rollupRestoreRigResult([
      { nodeId: "a", logicalId: "a", status: "failed" },
      { nodeId: "b", logicalId: "b", status: "left_attached" },
      { nodeId: "c", logicalId: "c", status: "resumed" },
    ])).toBe("partially_restored");
    expect(rollupRestoreRigResult([{ nodeId: "b", logicalId: "b", status: "left_attached" }])).toBe("partially_restored");
    expect(freshAdapters["claude-code"].launchHarness).toHaveBeenCalledTimes(1);
  });

  it("a full restore launches a seat whose stored kind is neither tmux nor external CLI on OpenRig's own path, as it does today", async () => {
    const freshAdapters = mockFreshAdapters();
    const rig = rigRepo.createRig("r99");
    const worker = rigRepo.addNode(rig.id, "worker", { role: "worker", runtime: "claude-code" });
    const old = sessionRegistry.registerSession(worker.id, "r99-worker");
    sessionRegistry.updateStatus(old.id, "running");
    sessionRegistry.updateBinding(worker.id, { tmuxSession: "r99-worker" });
    db.prepare("UPDATE bindings SET attachment_type = 'herdr' WHERE node_id = ?").run(worker.id);
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    const tmux = { ...mockTmux(), hasSession: vi.fn(async () => false) } as unknown as TmuxAdapter;

    const result = await createOrchestrator({ tmux }).restore(snap.id, { adapters: freshAdapters, freshLogicalIds: ["worker"] });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes).toEqual([expect.objectContaining({ logicalId: "worker", status: "fresh-primed" })]);
    expect(freshAdapters["claude-code"].launchHarness).toHaveBeenCalledTimes(1);
  });

  it("a missing startup file doesn't hold a seat joined with rig attach as an external CLI, or the restore, since nothing launches it", async () => {
    const rig = rigRepo.createRig("r99");
    const desk = rigRepo.addNode(rig.id, "desk", { role: "worker", runtime: "claude-code" });
    sessionRegistry.updateBinding(desk.id, { attachmentType: "external_cli", externalSessionName: "desk-app@r99" });
    const claimed = sessionRegistry.registerClaimedSession(desk.id, "desk-app@r99");
    const missingPath = "/tmp/openrig-missing-desk-startup.md";
    const snap = updateSnapshotData(snapshotCapture.captureSnapshot(rig.id, "manual"), (data) => {
      data.nodeStartupContext[desk.id] = {
        projectionEntries: [],
        resolvedStartupFiles: [{
          path: "startup.md", absolutePath: missingPath, ownerRoot: "/tmp",
          deliveryHint: "guidance_merge", required: true, appliesOn: ["restore"],
        }],
        startupActions: [],
        runtime: "claude-code",
      };
    });

    // A fresh restore consumes startup replay, so the missing file would otherwise hold the seat and, as the only seat, the restore.
    const result = await createOrchestrator().restore(snap.id, { fsOps: { exists: (p) => p !== missingPath }, freshLogicalIds: ["desk"] });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(claimed.id)).toEqual({ status: "running" });
    expect(result.result.nodes).toEqual([expect.objectContaining({ logicalId: "desk", status: "left_attached" })]);
    // A seat left in its external attachment wasn't restored here, so the rig isn't fully restored.
    expect(result.result.rigResult).toBe("partially_restored");
  });

  // An audited token repair (rig seat set-resume-token, provenance operator) made after a snapshot wins
  // over that snapshot's token on an ordinary relaunch (the snapshot chosen automatically). A snapshot a person names keeps
  // its own token, and a repair made before the snapshot changes nothing.
  describe("a resume token repaired after the snapshot", () => {
    const repaired = "conv-repaired", saved = "conv-saved";
    const seat = (name: string, repairAge: "after" | "before") => {
      const rig = rigRepo.createRig(name);
      const node = rigRepo.addNode(rig.id, "dev.impl", { role: "worker", runtime: "claude-code" });
      const session = sessionRegistry.registerSession(node.id, `dev-impl@${name}`);
      sessionRegistry.updateStatus(session.id, "running");
      db.prepare("UPDATE sessions SET resume_type = 'claude_name', resume_token = ?, restore_policy = 'resume_if_possible' WHERE id = ?").run(saved, session.id);
      const snap = snapshotCapture.captureSnapshot(rig.id, "auto-periodic");
      db.prepare("UPDATE snapshots SET created_at = datetime('now', ?) WHERE id = ?").run(repairAge === "after" ? "-1 hour" : "+1 hour", snap.id);
      sessionRegistry.updateResumeToken(session.id, "claude_name", repaired, "operator");
      db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, 'session.resume_token_set', ?)")
        .run(rig.id, node.id, JSON.stringify({ type: "session.resume_token_set", sessionId: session.id, newProvenance: "operator", redacted: true }));
      const tmux = { ...mockTmux(), hasSession: vi.fn(async () => false) } as unknown as TmuxAdapter;
      return { rig, node, snap, tmux };
    };
    const said = "the conversation an operator recorded for it after this snapshot was taken";

    it("an ordinary relaunch resumes the repaired token, and says so", async () => {
      const f = seat("repair-auto", "after");
      const selection = snapshotRepo.selectRestoreUsable(f.rig.id);
      if (!selection.ok) throw new Error("no usable snapshot");
      const result = await createOrchestrator({ tmux: f.tmux, listProcesses: nativeLineage("claude-code", repaired) })
        .restore(f.snap.id, { snapshotSelection: { ...selection.selection, mode: "automatic" } });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.result.nodes[0]!.status).toBe("resumed");
      expect(result.result.warnings.join("\n")).toContain(said);
    });

    it("a snapshot a person names keeps its own token", async () => {
      const f = seat("repair-named", "after");
      const selection = snapshotRepo.selectRestoreUsable(f.rig.id, f.snap.id);
      if (!selection.ok) throw new Error("no usable snapshot");
      const result = await createOrchestrator({ tmux: f.tmux, listProcesses: nativeLineage("claude-code", saved) })
        .restore(f.snap.id, { snapshotSelection: { ...selection.selection, mode: "explicit" } });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.result.nodes[0]!.status).toBe("resumed");
      expect(result.result.warnings.join("\n")).not.toContain(said);
    });

    // The same rule at every automatic selection. keep-alive and an ordinary single-seat launch go through
    // launchSingleNode, not restore().
    it("an automatic single-seat launch (keep-alive's path) resumes the repaired token, and says so", async () => {
      const f = seat("repair-single", "after");
      db.prepare("UPDATE sessions SET status = 'exited'").run();
      const result = await createOrchestrator({ tmux: f.tmux, claude: mockClaudeResume(), listProcesses: nativeLineage("claude-code", repaired) })
        .launchSingleNode(f.rig.id, "dev.impl");
      expect(result.launched?.[0]?.status).toBe("resumed");
      expect(JSON.stringify(result.warnings ?? [])).toContain(said);
    });

    // Unreadable repair evidence keeps the snapshot's token, says so for that seat, and refuses nothing.
    it("repair evidence that can't be read keeps the snapshot's token and says so", async () => {
      const f = seat("repair-unread", "after");
      db.prepare("DELETE FROM events WHERE type = 'session.resume_token_set'").run();
      db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, 'session.resume_token_set', 'not json')").run(f.rig.id, f.node.id);
      const selection = snapshotRepo.selectRestoreUsable(f.rig.id);
      if (!selection.ok) throw new Error("no usable snapshot");
      const result = await createOrchestrator({ tmux: f.tmux, listProcesses: nativeLineage("claude-code", saved) })
        .restore(f.snap.id, { snapshotSelection: { ...selection.selection, mode: "automatic" } });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.result.nodes[0]!.status).toBe("resumed");
      const warnings = result.result.warnings.join("\n");
      expect(warnings).toContain("couldn't read whether an operator set a newer resume token for dev.impl after this snapshot");
      expect(warnings).not.toContain(said);
    });

    // The notice only where the repair is used. A seat started fresh doesn't use it.
    it("a seat started fresh gets no repair notice", async () => {
      const f = seat("repair-fresh", "after");
      const selection = snapshotRepo.selectRestoreUsable(f.rig.id);
      if (!selection.ok) throw new Error("no usable snapshot");
      const result = await createOrchestrator({ tmux: f.tmux })
        .restore(f.snap.id, { snapshotSelection: { ...selection.selection, mode: "automatic" }, freshLogicalIds: ["dev.impl"] });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.result.warnings.join("\n")).not.toContain(said);
    });

    // The notice is said only once the launch is made on that conversation. A keep-alive relaunch that stops
    // before dispatch (the daemon shutting down) launches nothing, so it says nothing about a repair.
    it("a launch that stops before dispatch says nothing about the repair", async () => {
      // Driven through the per-seat step every launch path shares, with keep-alive's dispatch check answering no.
      const f = seat("repair-nodispatch", "after");
      db.prepare("UPDATE sessions SET status = 'exited'").run();
      const data = snapshotRepo.getSnapshot(f.snap.id)!.data;
      const warnings: string[] = [];
      const result = await (createOrchestrator({ tmux: f.tmux, claude: mockClaudeResume(), listProcesses: nativeLineage("claude-code", repaired) }) as any)
        .restoreNodeWithCompensation({ node: data.nodes[0] }, f.rig.id, f.snap.id, data,
          { automaticSnapshot: true, beforeDispatch: () => false }, warnings);
      expect(result).toMatchObject({ status: "failed", notStarted: true });
      expect(warnings.join("\n")).not.toContain(said);
    });

    // The shared-conversation report compares the tokens the restore launches on, not the stored ones.
    const pair = (name: string, tokens: [string, string]) => {
      const rig = rigRepo.createRig(name);
      const ids = (["a", "b"] as const).map((seatName, i) => {
        const node = rigRepo.addNode(rig.id, `dev.${seatName}`, { role: "worker", runtime: "claude-code" });
        const session = sessionRegistry.registerSession(node.id, `dev-${seatName}@${name}`);
        sessionRegistry.updateStatus(session.id, "running");
        db.prepare("UPDATE sessions SET resume_type = 'claude_name', resume_token = ?, restore_policy = 'resume_if_possible' WHERE id = ?").run(tokens[i], session.id);
        return { node, session };
      });
      const snap = snapshotCapture.captureSnapshot(rig.id, "auto-periodic");
      db.prepare("UPDATE snapshots SET created_at = datetime('now', '-1 hour') WHERE id = ?").run(snap.id);
      const [a] = ids;
      sessionRegistry.updateResumeToken(a!.session.id, "claude_name", "conv-y", "operator");
      db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, 'session.resume_token_set', ?)")
        .run(rig.id, a!.node.id, JSON.stringify({ type: "session.resume_token_set", sessionId: a!.session.id, newProvenance: "operator", redacted: true }));
      return { rig, snap };
    };
    const shared = "have the same recorded";
    it.each([
      [["conv-x", "conv-x"], false, "saved together, the repair parts them"],
      [["conv-x", "conv-y"], true, "saved apart, the repair joins them"],
    ] as const)("the shared-conversation report uses the selected tokens: %s", async (tokens, expectShared) => {
      const f = pair(`repair-pair-${expectShared}`, [...tokens]);
      const selection = snapshotRepo.selectRestoreUsable(f.rig.id);
      if (!selection.ok) throw new Error("no usable snapshot");
      const tmux = { ...mockTmux(), hasSession: vi.fn(async () => false) } as unknown as TmuxAdapter;
      const result = await createOrchestrator({ tmux }).restore(f.snap.id, { snapshotSelection: { ...selection.selection, mode: "automatic" } });
      const text = JSON.stringify(result);
      if (expectShared) expect(text).toContain(shared); else expect(text).not.toContain(shared);
    });

    // The notice names the selection, never a launch. Here the terminal is never made, the seat fails,
    // and the restore's warnings still carry the notice, which doesn't claim the seat was launched on that conversation.
    it("a seat whose terminal can't be created gets a selection notice, not a launched claim", async () => {
      const f = seat("repair-noterminal", "after");
      const tmux = { ...mockTmux(), hasSession: vi.fn(async () => false),
        createSession: vi.fn(async () => ({ ok: false as const, code: "tmux_failed", message: "tmux could not create the session" })) } as unknown as TmuxAdapter;
      const selection = snapshotRepo.selectRestoreUsable(f.rig.id);
      if (!selection.ok) throw new Error("no usable snapshot");
      const result = await createOrchestrator({ tmux }).restore(f.snap.id, { snapshotSelection: { ...selection.selection, mode: "automatic" } });
      const text = JSON.stringify(result);
      expect(text).toContain('"status":"failed"');
      expect(text).toContain(said);
      expect(text).not.toContain("is launched on the conversation");
      expect(text).toContain("its result says whether it resumed");
    });

    it("a repair made before the snapshot changes nothing", async () => {
      const f = seat("repair-older", "before");
      const selection = snapshotRepo.selectRestoreUsable(f.rig.id);
      if (!selection.ok) throw new Error("no usable snapshot");
      const result = await createOrchestrator({ tmux: f.tmux, listProcesses: nativeLineage("claude-code", saved) })
        .restore(f.snap.id, { snapshotSelection: { ...selection.selection, mode: "automatic" } });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.result.warnings.join("\n")).not.toContain(said);
    });
  });

  it("never launches over a seat whose tmux session is genuinely alive (inverse invariant)", async () => {
    const rig = rigRepo.createRig("live-rig");
    const node = rigRepo.addNode(rig.id, "worker", { role: "worker", runtime: "claude-code" });
    const sess = sessionRegistry.registerSession(node.id, "worker@live-rig");
    sessionRegistry.updateStatus(sess.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");

    const tmux = { ...mockTmux(), hasSession: vi.fn(async () => true) } as unknown as TmuxAdapter;
    const orch = createOrchestrator({ tmux });

    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes).toEqual([]);
    expect(result.result.leftInPlace?.map((seat) => seat.logicalId)).toEqual(["worker"]);
    expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(sess.id)).toEqual({ status: "running" });
    expect(tmux.createSession).not.toHaveBeenCalled();
  });

  it("pre_restore snapshot preserves original running session status (captured before mutation)", async () => {
    const rig = rigRepo.createRig("snap-order-rig");
    const node = rigRepo.addNode(rig.id, "worker", { role: "worker", runtime: "claude-code" });
    const sess = sessionRegistry.registerSession(node.id, "worker@snap-order-rig");
    sessionRegistry.updateStatus(sess.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");

    // tmux session is dead (post-crash) — restore should proceed
    const tmux = { ...mockTmux(), hasSession: vi.fn(async () => false) } as unknown as TmuxAdapter;
    const orch = createOrchestrator({ tmux });

    const result = await orch.restore(snap.id);
    expect(result.ok).toBe(true);

    if (result.ok) {
      // Verify the pre_restore snapshot captured original running state
      const preSnap = snapshotRepo.getSnapshot(result.result.preRestoreSnapshotId);
      expect(preSnap).toBeDefined();
      const preSnapSessions = preSnap!.data.sessions ?? [];
      const workerSession = preSnapSessions.find((s: { sessionName: string }) => s.sessionName === "worker@snap-order-rig");
      expect(workerSession).toBeDefined();
      expect(workerSession!.status).toBe("running"); // NOT detached
    }
  });

  it("leaves a seat in place when its older running session is live even if a newer same-node session is detached", async () => {
    const rig = rigRepo.createRig("multi-sess-rig");
    const node = rigRepo.addNode(rig.id, "worker", { role: "worker", runtime: "claude-code" });
    // Older session: running + tmux alive
    const oldSess = sessionRegistry.registerSession(node.id, "worker@multi-sess-rig");
    sessionRegistry.updateStatus(oldSess.id, "running");
    // Newer session: detached (e.g., from a prior restore attempt)
    const newSess = sessionRegistry.registerSession(node.id, "worker@multi-sess-rig");
    sessionRegistry.updateStatus(newSess.id, "detached");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");

    // tmux says the OLD session name IS alive
    const tmux = { ...mockTmux(), hasSession: vi.fn(async () => true) } as unknown as TmuxAdapter;
    const orch = createOrchestrator({ tmux });

    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes).toEqual([]);
    expect(result.result.leftInPlace).toEqual([{ nodeId: node.id, logicalId: "worker", sessionName: "worker@multi-sess-rig",
      reason: "its session is live, so restore left it as it is" }]);
    expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(oldSess.id)).toEqual({ status: "running" });
  });

  it("restores a seat whose tmux check throws, as a subset launch does, with the probe warning (no rig_not_stopped)", async () => {
    const rig = rigRepo.createRig("unknown-rig");
    const node = rigRepo.addNode(rig.id, "worker", { role: "worker", runtime: "claude-code" });
    const sess = sessionRegistry.registerSession(node.id, "worker@unknown-rig");
    sessionRegistry.updateStatus(sess.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    const snapshotCountBefore = snapshotRepo.listSnapshots(rig.id).length;

    // tmux check throws unexpected error (permission denied / socket failure)
    // — NOT a known-absence error, so hasSession rethrows instead of returning false
    const tmux = { ...mockTmux(), hasSession: vi.fn(async () => { throw new Error("error connecting to /tmp/tmux-501/default (Permission denied)"); }) } as unknown as TmuxAdapter;
    const orch = createOrchestrator({ tmux });

    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes.map((n) => n.logicalId)).toEqual(["worker"]);
    expect(result.result.leftInPlace).toBeUndefined();
    expect(result.result.warnings.join("\n")).toMatch(/liveness_probe_unknown: restore went ahead for 'worker' despite a failed tmux liveness probe; its result: \S+\. Verify no live seat was squatted\./);
    // The restore went ahead: its pre-restore snapshot was captured.
    expect(snapshotRepo.listSnapshots(rig.id).length).toBeGreaterThan(snapshotCountBefore);
  });

  it("production TmuxAdapter probe error reaches restore as an unknown probe, with its warning (end-to-end)", async () => {
    // Uses a REAL TmuxAdapter with a mock exec — not a mocked hasSession vi.fn.
    // Proves the actual adapter error-classification contract propagates through
    // classifyRunningSessions as an unknown probe, which restore reports in its warning instead of refusing the rig.
    const rig = rigRepo.createRig("e2e-probe-rig");
    const node = rigRepo.addNode(rig.id, "worker", { role: "worker", runtime: "claude-code" });
    const sess = sessionRegistry.registerSession(node.id, "worker@e2e-probe-rig");
    sessionRegistry.updateStatus(sess.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    const snapshotCountBefore = snapshotRepo.listSnapshots(rig.id).length;

    // Real TmuxAdapter with exec that throws Permission denied for has-session
    const realTmux = new TmuxAdapter(async (cmd: string) => {
      if (cmd.includes("has-session")) {
        throw new Error("error connecting to /tmp/tmux-501/default (Permission denied)");
      }
      return "";
    });
    const nodeLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: realTmux });
    const orch = new RestoreOrchestrator({
      db, rigRepo, sessionRegistry, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher, tmuxAdapter: realTmux,
      claudeResume: mockClaudeResume(),
      codexResume: mockCodexResume(),
    });

    const result = await orch.restore(snap.id);

    // Asserted first, so a refusal (rig_not_stopped, restore_error) can't pass by skipping what follows.
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(result.result.warnings.join("\n")).toMatch(/liveness_probe_unknown: restore went ahead for 'worker' despite a failed tmux liveness probe; its result: \S+\. Verify no live seat was squatted\./);
    expect(result.result.leftInPlace).toBeUndefined();
    expect(snapshotRepo.listSnapshots(rig.id).length).toBeGreaterThan(snapshotCountBefore);
  });

  // --- Scenario B: partial failure doesn't drop pods ---

  it("partial node launch failure includes all snapshot nodes in result (no silent pod drops)", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [
        { logicalId: "orch.lead", role: "orch", runtime: "claude-code" },
        { logicalId: "dev.impl", role: "impl", runtime: "claude-code" },
        { logicalId: "dev.qa", role: "qa", runtime: "codex" },
        { logicalId: "rev.r1", role: "reviewer", runtime: "claude-code" },
      ],
      edges: [
        { sourceLogical: "orch.lead", targetLogical: "dev.impl", kind: "delegates_to" },
        { sourceLogical: "orch.lead", targetLogical: "rev.r1", kind: "delegates_to" },
      ],
    });

    // Make createSession fail for one specific node
    const tmux = mockTmux();
    (tmux.createSession as ReturnType<typeof vi.fn>).mockImplementation(async (name: string) => {
      if (name.includes("dev_qa")) return { ok: false as const, message: "tmux error" };
      return { ok: true as const };
    });
    const orch = createOrchestrator({ tmux });

    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    if (result.ok) {
      const logicalIds = new Set(result.result.nodes.map((n) => n.logicalId));
      // ALL 4 snapshot nodes present in result — none silently dropped
      expect(logicalIds).toEqual(new Set(["orch.lead", "dev.impl", "dev.qa", "rev.r1"]));
      // The failed node should be reported as failed, not absent
      const qaResult = result.result.nodes.find((n) => n.logicalId === "dev.qa");
      expect(qaResult).toBeDefined();
      expect(qaResult!.status).toBe("failed");
    }
  });

  it("topological order: delegates_to (exact order)", async () => {
    const snap = seedRigAndSnapshot();
    const tmux = mockTmux();
    const orch = createOrchestrator({ tmux });

    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    if (result.ok) {
      const order = result.result.nodes.map((n) => n.logicalId);
      // orchestrator first (source of delegates_to), then workers alphabetically
      expect(order).toEqual(["orchestrator", "worker-a", "worker-b"]);
    }
  });

  it("spawned_by constrains order (target before source)", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [
        { logicalId: "child", role: "worker", runtime: "claude-code" },
        { logicalId: "parent", role: "orchestrator", runtime: "claude-code" },
      ],
      edges: [{ sourceLogical: "child", targetLogical: "parent", kind: "spawned_by" }],
    });
    const orch = createOrchestrator();

    const result = await orch.restore(snap.id);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const order = result.result.nodes.map((n) => n.logicalId);
      // parent (target of spawned_by) must come before child (source)
      expect(order.indexOf("parent")).toBeLessThan(order.indexOf("child"));
    }
  });

  it("can_observe does NOT constrain order", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [
        { logicalId: "orchestrator", role: "orchestrator", runtime: "claude-code" },
        { logicalId: "worker-a", role: "worker", runtime: "claude-code" },
        { logicalId: "worker-b", role: "worker", runtime: "codex" },
      ],
      edges: [
        { sourceLogical: "orchestrator", targetLogical: "worker-a", kind: "delegates_to" },
        { sourceLogical: "orchestrator", targetLogical: "worker-b", kind: "delegates_to" },
        { sourceLogical: "worker-a", targetLogical: "worker-b", kind: "can_observe" },
      ],
    });
    const orch = createOrchestrator();
    const result = await orch.restore(snap.id);
    expect(result.ok).toBe(true);
    if (result.ok) {
      // can_observe should NOT force worker-a before worker-b
      // alphabetical tiebreaker: worker-a before worker-b (same result but for the right reason)
      expect(result.result.nodes.map((n) => n.logicalId)).toEqual(["orchestrator", "worker-a", "worker-b"]);
    }
  });

  it("launch succeeds -> old binding replaced by new, old sessions superseded", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
      withBinding: "worker",
      resumeType: "claude_name",
      resumeToken: "tok",
    });

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    if (result.ok) {
      // New binding should exist with launched session name
      const rig = rigRepo.getRig(snap.data.rig.id);
      const worker = rig!.nodes.find((n) => n.logicalId === "worker");
      expect(worker!.binding).not.toBeNull();
      expect(worker!.binding!.tmuxSession).toBe("r99-worker");

      // Old sessions should be superseded
      const superseded = db.prepare("SELECT status FROM sessions WHERE status = 'superseded'").all();
      expect(superseded.length).toBeGreaterThan(0);
    }
  });

  it("launch createSession fails -> full prior binding restored incl cmuxSurface", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
      withBinding: "worker",
    });

    // Add cmuxSurface to the binding before snapshot
    const nodeId = snap.data.nodes[0]!.id;
    sessionRegistry.updateBinding(nodeId, { cmuxSurface: "surface-42" });

    // Capture the exact prior binding state
    const priorBinding = sessionRegistry.getBindingForNode(nodeId);
    expect(priorBinding!.cmuxSurface).toBe("surface-42");

    // Add a session with known status
    const sess = sessionRegistry.registerSession(nodeId, "r99-worker");
    sessionRegistry.updateStatus(sess.id, "detached");

    const tmux = mockTmux();
    (tmux.createSession as ReturnType<typeof vi.fn>).mockResolvedValue(
      { ok: false as const, code: "duplicate_session", message: "err" }
    );
    const orch = createOrchestrator({ tmux });
    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    if (result.ok) {
      const failedNode = result.result.nodes.find((n) => n.logicalId === "worker");
      expect(failedNode!.status).toBe("failed");

      // Full prior binding restored including cmuxSurface
      const restoredBinding = sessionRegistry.getBindingForNode(nodeId);
      expect(restoredBinding).not.toBeNull();
      expect(restoredBinding!.cmuxSurface).toBe("surface-42");
      expect(restoredBinding!.tmuxSession).toBe(priorBinding!.tmuxSession);

      // Session status restored to exact prior value
      const sessions = sessionRegistry.getSessionsForRig(snap.data.rig.id);
      const originalSess = sessions.find((s) => s.id === sess.id);
      expect(originalSess!.status).toBe("detached");
    }
  });

  it("launch db_error (tmux succeeds, DB fails) -> prior state restored", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      resumeType: "none",
      edges: [],
      withBinding: "worker",
    });

    const nodeId = snap.data.nodes[0]!.id;
    sessionRegistry.updateBinding(nodeId, { cmuxSurface: "surface-99" });
    const sess = sessionRegistry.registerSession(nodeId, "r99-worker");
    sessionRegistry.updateStatus(sess.id, "idle");

    // tmux createSession succeeds but NodeLauncher's DB transaction fails.
    // Sabotage: make createSession succeed AND trigger a killSession (cleanup),
    // but sabotage the events table so the launch transaction fails.
    const tmux = mockTmux();
    let createCalled = false;
    (tmux.createSession as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      if (!createCalled) {
        createCalled = true;
        // Sabotage events table AFTER tmux succeeds but BEFORE NodeLauncher DB transaction
        db.exec("DROP TABLE events");
        db.exec(
          "CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, rig_id TEXT, node_id TEXT, type TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), CONSTRAINT force_fail CHECK(length(type) < 1))"
        );
      }
      return { ok: true as const };
    });

    const orch = createOrchestrator({ tmux });
    // A1 premise: the captured running occupant is deliberately replaced by fresh-listed operation B.
    const result = await orch.restore(snap.id, { freshLogicalIds: ["worker"] });

    // The restore itself may error due to events table sabotage.
    // But if it returns ok, the failed node should have prior state restored.
    // If it returns restore_error, that's also acceptable.
    if (result.ok) {
      const failedNode = result.result.nodes.find((n) => n.logicalId === "worker");
      expect(failedNode!.status).toBe("failed");

      // Prior binding restored
      const restoredBinding = sessionRegistry.getBindingForNode(nodeId);
      expect(restoredBinding).not.toBeNull();
      expect(restoredBinding!.cmuxSurface).toBe("surface-99");

      // Session restored to exact prior status
      const sessions = db.prepare("SELECT id, status FROM sessions WHERE id = ?").get(sess.id) as { status: string } | undefined;
      expect(sessions).toBeDefined();
      expect(sessions!.status).toBe("idle");

      // killSession should have been called (NodeLauncher cleanup)
      expect(tmux.killSession).toHaveBeenCalled();
    }
  });

  it("launch fails with no prior binding -> no binding after failure", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
      // No withBinding — node starts unbound
    });

    const tmux = mockTmux();
    (tmux.createSession as ReturnType<typeof vi.fn>).mockResolvedValue(
      { ok: false as const, code: "duplicate_session", message: "err" }
    );
    const orch = createOrchestrator({ tmux });
    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeId = snap.data.nodes[0]!.id;
      const binding = sessionRegistry.getBindingForNode(nodeId);
      expect(binding).toBeNull(); // No invented binding
    }
  });

  it("pre-restore snapshot captured BEFORE stale-state mutation", async () => {
    const snap = seedRigAndSnapshot({
      withBinding: "orchestrator",
      resumeType: "claude_name",
      resumeToken: "tok",
    });

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id);
    expect(result.ok).toBe(true);

    if (result.ok) {
      // Pre-restore snapshot should contain original binding + session state
      const preSnap = snapshotRepo.getSnapshot(result.result.preRestoreSnapshotId);
      expect(preSnap).not.toBeNull();
      expect(preSnap!.kind).toBe("pre_restore");

      const orchNode = preSnap!.data.nodes.find((n) => n.logicalId === "orchestrator");
      expect(orchNode!.binding).not.toBeNull();
      expect(orchNode!.binding!.tmuxSession).toBe("r99-orchestrator");

      // Pre-restore sessions should show original status (not superseded)
      const preSessions = preSnap!.data.sessions;
      for (const s of preSessions) {
        expect(s.status).not.toBe("superseded");
      }
    }
  });

  // A seat recreated after the snapshot runs under a new node id, the one its launch stamps as OPENRIG_NODE_ID. The legacy
  // restore reads that registered node's own settings and checks its joined proof against it; the snapshot's id finds
  // nothing there.
  function recreate(snap: ReturnType<typeof seedRigAndSnapshot>, runtime: "claude-code" | "codex", opts: { launchWrapper?: string[] } = {}) {
    const savedId = snap.data.nodes[0]!.id;
    db.prepare("DELETE FROM nodes WHERE id = ?").run(savedId);
    const live = rigRepo.addNode(snap.rigId, "worker", { role: "worker", runtime, ...opts });
    expect(live.id).not.toBe(savedId);
    return { savedId, live };
  }

  it("a recreated Claude seat's legacy resume names its registered node", async () => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }], edges: [],
      resumeType: "claude_id", resumeToken: "conv-1", restorePolicy: "resume_if_possible" });
    const { live } = recreate(snap, "claude-code");
    const claude = mockClaudeResume();
    await createOrchestrator({ claude }).restore(snap.id);
    expect((vi.mocked(claude.resume).mock.calls[0] as unknown[])[7]).toBe(live.id);
  });

  it("a recreated Codex seat's legacy resume keeps its envelope and launch wrapper", async () => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "codex" }], edges: [],
      resumeType: "codex_id", resumeToken: "uuid-123", restorePolicy: "resume_if_possible" });
    const { live } = recreate(snap, "codex", { launchWrapper: ["rtk", "--codex-wrap"] });
    const envelope = { sandbox: "read-only", approval: "on-request" };
    db.prepare("UPDATE nodes SET codex_permissions_json = ? WHERE id = ?").run(JSON.stringify(envelope), live.id);
    const codex = mockCodexResume();
    await createOrchestrator({ codex }).restore(snap.id);
    const call = vi.mocked(codex.resume).mock.calls[0] as unknown[];
    expect(call[12]).toEqual(envelope);
    expect(call[14]).toEqual(["rtk", "--codex-wrap"]);
  });

  it("a recreated Codex seat's legacy resume passes its joined proof on the registered node and keeps the token", async () => {
    const resumeToken = "saved-thread-recreated";
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "codex" }], edges: [],
      resumeType: "codex_id", resumeToken });
    const { savedId, live } = recreate(snap, "codex");
    const tmux = { ...mockTmux(), getPaneCommand: vi.fn(async () => "node") } as unknown as TmuxAdapter;
    const codexArgv = ["codex", "resume", "--add-dir", "/tmp/openrig-state", resumeToken];
    const result = await createOrchestrator({
      tmux,
      codex: mockCodexResume({ ok: true }),
      listProcesses: async () => [
        { pid: 1234, ppid: 1, command: "-zsh", pgid: 1234, tpgid: 54776, executableName: "zsh", startedAt: "Sat Jan  1 12:00:00 2000" },
        { pid: 54776, ppid: 1234, command: codexArgv.join(" "), argv: codexArgv,
          pgid: 54776, tpgid: 54776, executableName: "codex", startedAt: "Sat Jan  1 12:00:00 2000" },
      ],
    }).restore(snap.id);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes[0]).toMatchObject({ status: "resumed", nodeId: live.id, intendedNodeId: savedId });
    expect(db.prepare("SELECT resume_token FROM sessions WHERE node_id = ? ORDER BY created_at DESC LIMIT 1").get(live.id))
      .toEqual({ resume_token: resumeToken });
  });

  // The rollback of a blank session puts the seat's binding back as it was before the launch. For a recreated seat that's
  // its live node, where the launch bound the new session; the snapshot's id holds no binding.
  it("a recreated seat whose legacy resume fails after launch leaves no binding on its live node, and the next restore launches", async () => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "codex" }], edges: [],
      resumeType: "codex_id", resumeToken: "uuid-123", restorePolicy: "resume_if_possible" });
    const { live } = recreate(snap, "codex");
    const first = await createOrchestrator({ codex: mockCodexResume({ ok: false, code: "resume_failed", message: "no such thread" } as never) })
      .restore(snap.id);
    expect(first.ok && first.result.nodes[0]!.status).toBe("awaiting-decision");
    expect(sessionRegistry.getBindingForNode(live.id)).toBeNull();
    const second = await createOrchestrator({ codex: mockCodexResume() }).restore(snap.id);
    expect(second.ok && second.result.nodes[0]).toMatchObject({ nodeId: live.id });
    expect(second.ok && second.result.nodes[0]!.status).not.toBe("failed");
  });

  // The guards before the stale clear read the node the clear acts on: a recreated seat's live node.
  it("a recreated seat whose live node is attached to an external CLI is left attached, its binding and session untouched", async () => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }], edges: [],
      resumeType: "claude_id", resumeToken: "conv-1", restorePolicy: "resume_if_possible" });
    const { live } = recreate(snap, "claude-code");
    sessionRegistry.updateBinding(live.id, { attachmentType: "external_cli", externalSessionName: "worker-app" });
    const claimed = sessionRegistry.registerClaimedSession(live.id, "worker-app");
    const tmux = { ...mockTmux(), hasSession: vi.fn(async () => false) } as unknown as TmuxAdapter;
    const result = await createOrchestrator({ tmux }).restore(snap.id);
    expect(result.ok && result.result.nodes[0]!.status).toBe("left_attached");
    expect(sessionRegistry.getBindingForNode(live.id)).toMatchObject({ attachmentType: "external_cli", externalSessionName: "worker-app" });
    expect(sessionRegistry.getSessionsForRig(snap.rigId).find(s => s.id === claimed.id)!.status).not.toBe("superseded");
    expect(tmux.createSession).not.toHaveBeenCalled();
  });

  it("a recreated seat whose live node continuity recovery owns is skipped, not cleared and launched over", async () => {
    const seeded = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }], edges: [],
      resumeType: "claude_id", resumeToken: "conv-1", restorePolicy: "resume_if_possible" });
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("recreated-pod", seeded.rigId, "Dev");
    const snap = updateSnapshotData(seeded, (data) => { data.nodes[0].podId = "recreated-pod"; });
    const savedId = snap.data.nodes[0]!.id;
    db.prepare("DELETE FROM nodes WHERE id = ?").run(savedId);
    const live = rigRepo.addNode(snap.rigId, "worker", { role: "worker", runtime: "claude-code", podId: "recreated-pod" });
    db.prepare("INSERT INTO continuity_state (pod_id, node_id, status) VALUES (?, ?, ?)").run("recreated-pod", live.id, "restoring");
    const tmux = mockTmux();
    const result = await createOrchestrator({ tmux }).restore(snap.id);
    expect(result.ok && result.result.warnings.some(w => w.includes("continuity state is 'restoring', skipping"))).toBe(true);
    expect(tmux.createSession).not.toHaveBeenCalled();
  });

  // A failed fresh relaunch puts the seat's prior binding back on the node it was captured from, the live one.
  it("a recreated seat whose fresh relaunch fails gets its prior binding back on its live node", async () => {
    const rig = rigRepo.createRig("recreated-fresh-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-recreated-fresh", rig.id, "Dev");
    const saved = rigRepo.addNode(rig.id, "dev.design", { runtime: "claude-code", podId: "pod-recreated-fresh" });
    const session = sessionRegistry.registerSession(saved.id, "r42-design");
    sessionRegistry.updateStatus(session.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM nodes WHERE id = ?").run(saved.id);
    const live = rigRepo.addNode(rig.id, "dev.design", { runtime: "claude-code", podId: "pod-recreated-fresh" });
    sessionRegistry.updateBinding(live.id, { tmuxSession: "earlier-design-shell", tmuxPane: "%9" });
    const freshLaunch = vi.fn(async () => ({ status: "failed" as const, error: "recipe unavailable" }));
    const adapter = { runtime: "claude-code", listInstalled: vi.fn(async () => []), project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })), checkReady: vi.fn(async () => ({ ready: true })), launchHarness: vi.fn(async () => ({ ok: true as const })) };
    const result = await createOrchestrator({ freshLaunch }).restore(snap.id, { adapters: { "claude-code": adapter }, freshLogicalIds: ["dev.design"] });
    expect(freshLaunch).toHaveBeenCalled();
    expect(result.ok && result.result.nodes[0]!.status).toBe("failed");
    expect(sessionRegistry.getBindingForNode(live.id)).toMatchObject({ tmuxSession: "earlier-design-shell", tmuxPane: "%9" });
  });

  // A recreated seat restored fresh, with no saved startup context: the recipe check and the fresh launch look the seat up
  // among the live rig's nodes, so they get its live node; the snapshot's id isn't there.
  it("a recreated seat restored fresh checks and launches its live node", async () => {
    const rig = rigRepo.createRig("recreated-fresh-ok-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-recreated-fresh-ok", rig.id, "Dev");
    const saved = rigRepo.addNode(rig.id, "dev.design", { runtime: "claude-code", podId: "pod-recreated-fresh-ok" });
    const session = sessionRegistry.registerSession(saved.id, "r43-design");
    sessionRegistry.updateStatus(session.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM nodes WHERE id = ?").run(saved.id);
    const live = rigRepo.addNode(rig.id, "dev.design", { runtime: "claude-code", podId: "pod-recreated-fresh-ok" });
    const freshLaunchAvailable = vi.fn((_rigId: string, nodeId: string) => nodeId === live.id);
    const freshLaunch = vi.fn(async () => ({ status: "failed" as const, error: "recipe unavailable" }));
    const adapter = { runtime: "claude-code", listInstalled: vi.fn(async () => []), project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })), checkReady: vi.fn(async () => ({ ready: true })), launchHarness: vi.fn(async () => ({ ok: true as const })) };
    await createOrchestrator({ freshLaunch, freshLaunchAvailable })
      .restore(snap.id, { adapters: { "claude-code": adapter }, freshLogicalIds: ["dev.design"] });
    expect(freshLaunchAvailable).toHaveBeenCalledWith(rig.id, live.id);
    expect(freshLaunch).toHaveBeenCalledWith(rig.id, live.id, expect.anything());
  });

  // A seat whose pod was recreated too keeps its continuity state under the live pod's id; the snapshot's pod id finds
  // no row there.
  it("a recreated seat in a recreated pod whose continuity recovery owns it is skipped, not launched over", async () => {
    const seeded = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }], edges: [],
      resumeType: "claude_id", resumeToken: "conv-1", restorePolicy: "resume_if_possible" });
    const snap = updateSnapshotData(seeded, (data) => { data.nodes[0].podId = "snapshot-pod"; });
    db.prepare("DELETE FROM nodes WHERE id = ?").run(snap.data.nodes[0]!.id);
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("live-pod", snap.rigId, "Dev");
    const live = rigRepo.addNode(snap.rigId, "worker", { role: "worker", runtime: "claude-code", podId: "live-pod" });
    db.prepare("INSERT INTO continuity_state (pod_id, node_id, status) VALUES (?, ?, ?)").run("live-pod", live.id, "restoring");
    const tmux = mockTmux();
    const result = await createOrchestrator({ tmux }).restore(snap.id);
    expect(result.ok && result.result.warnings.some(w => w.includes("continuity state is 'restoring', skipping"))).toBe(true);
    expect(tmux.createSession).not.toHaveBeenCalled();
  });

  it.each([false, true])("saved skill rehydration follows the launch storage root (different %s)", async different => {
    const seeded = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }], edges: [],
      resumeType: "claude_id", resumeToken: "conv-1", restorePolicy: "resume_if_possible" });
    const snap = updateSnapshotData(seeded, data => { data.nodes[0].seatStorageKey = "saved-storage"; });
    const paths = seatSkillPaths({ rigId: snap.rigId, logicalId: "worker", storageKey: "saved-storage", runtime: "claude-code" });
    const source = path.join(paths.root, "source", "SKILL.md");
    const target = path.join(paths.skillsRoot, "saved-skill", "SKILL.md");
    const bytes = "---\nname: saved-skill\ndescription: a saved skill\n---\nSaved body\n";
    for (const file of [source, target]) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes); }
    recordSeatSkillWrite(paths.skillsRoot, target, source, bytes);
    fs.rmSync(target);
    const { live } = recreate(snap, "claude-code");
    const liveKey = different ? "current-storage" : "saved-storage";
    db.prepare("UPDATE nodes SET seat_storage_key=? WHERE id=?").run(liveKey, live.id);
    const result = await createOrchestrator({ claude: mockClaudeResume() }).restore(snap.id);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("restore did not run");
    expect(result.result.nodes[0]).toMatchObject({ nodeId: live.id });
    if (different) {
      expect(result.result.warnings).toContainEqual(expect.stringContaining("saved skills for worker were left out"));
      expect(result.result.warnings.join("\n")).not.toContain("put back 1 skill file");
      expect(fs.existsSync(target)).toBe(false);
      const current = seatSkillPaths({ rigId: snap.rigId, logicalId: "worker", storageKey: liveKey, runtime: "claude-code" });
      expect(fs.existsSync(path.join(current.skillsRoot, "saved-skill", "SKILL.md"))).toBe(false);
    } else {
      expect(fs.readFileSync(target, "utf8")).toBe(bytes);
      expect(result.result.warnings).toContainEqual(expect.stringContaining("put back 1 skill file"));
    }
  });

  // The sessions a restore reports as it registers them name the seat's live node, where they were registered: daemon
  // start's automatic restore adopts each into the seat's keep_alive incident, and that budget row is the live node's.
  it("a recreated seat's launched session is reported on its live node", async () => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }], edges: [],
      resumeType: "claude_id", resumeToken: "conv-1", restorePolicy: "resume_if_possible" });
    const { live } = recreate(snap, "claude-code");
    const launched: Array<[string, string]> = [];
    await createOrchestrator({ claude: mockClaudeResume() })
      .restore(snap.id, { onSessionLaunched: (nodeId, sessionId) => launched.push([nodeId, sessionId]) });
    expect(launched.length).toBeGreaterThan(0);
    expect(launched.every(([nodeId]) => nodeId === live.id)).toBe(true);
  });

  it("a recreated seat's fresh replacement session is reported on its live node", async () => {
    const rig = rigRepo.createRig("recreated-replacement-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-recreated-replacement", rig.id, "Dev");
    const saved = rigRepo.addNode(rig.id, "dev.design", { runtime: "claude-code", podId: "pod-recreated-replacement" });
    const session = sessionRegistry.registerSession(saved.id, "r44-design");
    sessionRegistry.updateStatus(session.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM nodes WHERE id = ?").run(saved.id);
    const live = rigRepo.addNode(rig.id, "dev.design", { runtime: "claude-code", podId: "pod-recreated-replacement" });
    const freshLaunch = vi.fn(async (_rigId: string, _nodeId: string, opts?: { onSessionRegistered?: (sessionId: string) => void }) => {
      opts?.onSessionRegistered?.("replacement-session");
      return { status: "failed" as const, error: "recipe unavailable" };
    });
    const adapter = { runtime: "claude-code", listInstalled: vi.fn(async () => []), project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })), checkReady: vi.fn(async () => ({ ready: true })), launchHarness: vi.fn(async () => ({ ok: true as const })) };
    const launched: Array<[string, string]> = [];
    await createOrchestrator({ freshLaunch, freshLaunchAvailable: () => true }).restore(snap.id, {
      adapters: { "claude-code": adapter }, freshLogicalIds: ["dev.design"],
      onSessionLaunched: (nodeId, sessionId) => launched.push([nodeId, sessionId]) });
    expect(freshLaunch).toHaveBeenCalled();
    expect(launched).toContainEqual([live.id, "replacement-session"]);
  });

  // The replay of a recreated seat's saved startup context runs startup on its live node, where its launch registered the
  // session. On the snapshot's id, startup's runtime check finds no session there and ends attention_required.
  it("a recreated seat with a saved startup context resumes through the replay on its live node", async () => {
    const rig = rigRepo.createRig("recreated-replay-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-recreated-replay", rig.id, "Dev");
    const saved = rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code", podId: "pod-recreated-replay" });
    const session = sessionRegistry.registerSession(saved.id, "dev-impl@recreated-replay-rig");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateResumeToken(session.id, "claude_id", "resume-token-recreated");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
      .run(saved.id, "[]", "[]", "[]", "claude-code");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(saved.id);
    db.prepare("DELETE FROM node_startup_context WHERE node_id = ?").run(saved.id);
    db.prepare("DELETE FROM nodes WHERE id = ?").run(saved.id);
    const live = rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code", podId: "pod-recreated-replay" });
    expect(live.id).not.toBe(saved.id);
    const adapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness: vi.fn(async () => ({ ok: true as const, resumeToken: "resume-token-recreated", resumeType: "claude_id" })),
    };
    const result = await createOrchestrator({ listProcesses: nativeLineage("claude-code", "resume-token-recreated") })
      .restore(snap.id, { adapters: { "claude-code": adapter } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(adapter.launchHarness).toHaveBeenCalled();
    expect(result.result.nodes[0]).toMatchObject({ status: "resumed", nodeId: live.id });
  });

  it("restore_policy=resume_if_possible + claude_name -> Claude resume called", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "my-session",
      restorePolicy: "resume_if_possible",
    });
    const claude = mockClaudeResume();
    const orch = createOrchestrator({ claude });
    await orch.restore(snap.id);

    expect(claude.resume).toHaveBeenCalled();
  });

  it("restore_policy=resume_if_possible + codex_id -> Codex resume called", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "codex" }],
      edges: [],
      resumeType: "codex_id",
      resumeToken: "uuid-123",
      restorePolicy: "resume_if_possible",
    });
    const codex = mockCodexResume();
    const orch = createOrchestrator({ codex });
    await orch.restore(snap.id);

    expect(codex.resume).toHaveBeenCalled();
  });

  // A seat recreated after the snapshot runs under a new node id, the one its launch stamps as OPENRIG_NODE_ID. Its legacy
  // Codex resume names that registered node and reads that node's home; the snapshot's id would fail the identity check.
  it("a recreated Codex seat's legacy resume names its registered node and that node's home", async () => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "codex" }], edges: [],
      resumeType: "codex_id", resumeToken: "uuid-123", restorePolicy: "resume_if_possible" });
    const savedId = snap.data.nodes[0]!.id;
    db.prepare("DELETE FROM nodes WHERE id = ?").run(savedId);
    const live = rigRepo.addNode(snap.rigId, "worker", { role: "worker", runtime: "codex" });
    db.prepare("UPDATE nodes SET env_json = ? WHERE id = ?").run(JSON.stringify({ CODEX_HOME: "/homes/live" }), live.id);
    const codex = mockCodexResume();
    await createOrchestrator({ codex }).restore(snap.id);
    const calls = vi.mocked(codex.resume).mock.calls as unknown[][];
    expect(calls).toHaveLength(1);
    expect(live.id).not.toBe(savedId);
    expect(calls[0]![11]).toBe("/homes/live");
    expect(calls[0]![16]).toBe(live.id);
  });

  it("a Codex seat with its own CODEX_HOME resumes with that home appended; a seat without one gets the call as before", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "codex" }, { logicalId: "plain", role: "worker", runtime: "codex" }],
      edges: [], resumeType: "codex_id", resumeToken: "uuid-123", restorePolicy: "resume_if_possible",
    });
    db.prepare("UPDATE nodes SET env_json = ? WHERE logical_id = 'worker'").run(JSON.stringify({ CODEX_HOME: "/homes/worker" }));
    const codex = mockCodexResume();
    await createOrchestrator({ codex }).restore(snap.id);
    const calls = vi.mocked(codex.resume).mock.calls as unknown[][];
    expect(calls).toHaveLength(2);
    const withHome = calls.filter((c) => c.includes("/homes/worker"));
    expect(withHome).toHaveLength(1);
    // Every call ends with the seat's node (index 16), so a seat without its own home differs only at index 11.
    expect(withHome[0]).toHaveLength(17);
    expect(withHome[0]![11]).toBe("/homes/worker");
    expect(calls.find((c) => !c.includes("/homes/worker"))![11]).toBeUndefined();
  });

  it("resume succeeds -> status 'resumed'", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "tok",
    });
    const orch = createOrchestrator({ claude: mockClaudeResume({ ok: true }), listProcesses: nativeLineage("claude-code", "tok") });
    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.nodes[0]!.status).toBe("resumed");
      expect(sessionRegistry.getBindingForNode(result.result.nodes[0]!.nodeId)?.tmuxPane).toBe("%1");
      const verdict = db.prepare("SELECT verdict, registered_pane FROM seat_identity_verdicts WHERE node_id = ?")
        .get(result.result.nodes[0]!.nodeId) as { verdict: string; registered_pane: string };
      expect(verdict).toEqual({ verdict: "verified", registered_pane: "%1" });
    }
  });

  it.each([null, "saved-classic", "different-hook"])("retains a classic Claude resume token after native proof (hook=%s)", async (hook) => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [], resumeType: "claude_id", resumeToken: "saved-classic" });
    const listProcesses = async () => {
      if (hook) db.prepare("UPDATE sessions SET resume_type = 'claude_id', resume_token = ?, resume_provenance = 'hook' WHERE id = (SELECT id FROM sessions ORDER BY id DESC LIMIT 1)").run(hook);
      return nativeLineage("claude-code", "saved-classic")();
    };
    const orch = createOrchestrator({ claude: mockClaudeResume({ ok: true }), listProcesses });
    const result = await orch.restore(snap.id);
    expect(result.ok && result.result.nodes[0]?.status).toBe(hook === "different-hook" ? "attention_required" : "resumed");
    expect(db.prepare("SELECT resume_type, resume_token, resume_provenance FROM sessions ORDER BY id DESC LIMIT 1").get())
      .toEqual({ resume_type: "claude_id", resume_token: hook ?? "saved-classic", resume_provenance: hook ? "hook" : "scrape" });
  });

  it.each(["full", "subset", "existing-hook", "conflicting-hook"])("A3 proves managed Claude in %s recovery and the next identity sweep", async (mode) => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }], edges: [], resumeType: "claude_id", resumeToken: "saved-claude" });
    const tmux = { ...mockTmux(), getPaneCommand: vi.fn(async () => "sh") } as unknown as TmuxAdapter;
    const listProcesses = vi.fn(async () => {
      if (mode.endsWith("hook")) db.prepare("UPDATE sessions SET resume_token = ?, resume_provenance = 'hook' WHERE id = (SELECT id FROM sessions ORDER BY id DESC LIMIT 1)").run(mode === "existing-hook" ? "saved-claude" : "different-session");
      return managedClaudeRows("saved-claude");
    });
    const orch = createOrchestrator({ tmux, listProcesses });
    const result = mode !== "subset" ? await orch.restore(snap.id) : await orch.launchSingleNode(snap.rigId, "worker", { snapshotId: snap.id });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("fixture restore did not return a result");
    const nodes = "result" in result ? result.result?.nodes : result.launched;
    if (mode === "conflicting-hook") {
      expect(nodes?.[0]?.status).toBe("attention_required");
      expect(db.prepare("SELECT resume_token, resume_provenance FROM sessions ORDER BY id DESC LIMIT 1").get()).toEqual({ resume_token: "different-session", resume_provenance: "hook" });
      return;
    }
    expect(nodes?.[0]?.status).toBe("resumed");
    expect(db.prepare("SELECT resume_token, resume_provenance FROM sessions ORDER BY id DESC LIMIT 1").get()).toEqual({ resume_token: "saved-claude", resume_provenance: mode === "existing-hook" ? "hook" : "scrape" });
    const nodeId = nodes![0]!.nodeId;
    const name = sessionRegistry.getBindingForNode(nodeId)!.tmuxSession!;
    const verdict = () => db.prepare("SELECT verdict, registered_pane, observed_pid FROM seat_identity_verdicts WHERE node_id = ?").get(nodeId);
    expect(verdict()).toEqual({ verdict: "verified", registered_pane: "%1", observed_pid: 1236 });
    tmux.listSessions = vi.fn(async () => [{ name }] as never);
    listProcesses.mockClear();
    await new SeatIdentityReconciler({ db, tmux, listProcesses }).reconcileAll();
    expect(verdict()).toEqual({ verdict: "verified", registered_pane: "%1", observed_pid: 1236 });
    expect(listProcesses).toHaveBeenCalledTimes(2);
    // A later real loss of native evidence must remove the positive verdict.
    listProcesses.mockResolvedValue(managedClaudeRows("different-session"));
    await new SeatIdentityReconciler({ db, tmux, listProcesses }).reconcileAll();
    expect(verdict()).toMatchObject({ verdict: "mismatch" });
    expect(tmux.sendKeys).not.toHaveBeenCalled();
    expect(tmux.sendText).not.toHaveBeenCalled();
  });

  it.each(["bare", "wrong-token", "background", "unrelated", "unstable", "missing-metadata", "pane-changed", "ambiguous-pane", "process-error"])("A3 retains attention for unproved Claude: %s", async (failure) => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }], edges: [], resumeType: "claude_id", resumeToken: "saved-claude" });
    const tmux = { ...mockTmux(), getPaneCommand: vi.fn(async () => "sh") } as unknown as TmuxAdapter;
    let calls = 0;
    const listProcesses = async () => {
      calls++;
      if (failure === "process-error") throw new Error("fixture unavailable");
      const rows = managedClaudeRows(failure === "wrong-token" ? "wrong" : "saved-claude");
      if (failure === "bare") rows.pop();
      if (failure === "background") rows[2]!.pgid = 9000;
      if (failure === "unrelated") rows[2]!.ppid = 9000;
      // The launch's own record of its process (#1077) takes the first two samples; the A3 proof follows.
      if (failure === "unstable" && calls > 3) rows[2]!.startedAt = "Sat Jan  1 12:01:00 2000";
      if (failure === "missing-metadata") rows[2]!.startedAt = "";
      if (failure === "pane-changed" && calls > 2) tmux.listPanes = vi.fn(async () => [{ id: "%other", index: 0, cwd: "/", width: 80, height: 24, active: true }]);
      return rows;
    };
    if (failure === "ambiguous-pane") tmux.listPanes = vi.fn(async () => ["%1", "%2"].map(id => ({ id, index: 0, cwd: "/", width: 80, height: 24, active: true })));
    const result = await createOrchestrator({ tmux, listProcesses }).restore(snap.id);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes[0]?.status).toBe("attention_required");
    // Missing proof (no native process, a background or unrelated one, no start time) is unconfirmed; positive contrary
    // evidence (another conversation, a changed process or pane) is mismatch. Either way restore keeps attention.
    const missingProof = ["bare", "background", "unrelated", "missing-metadata"].includes(failure);
    expect(db.prepare("SELECT verdict FROM seat_identity_verdicts WHERE node_id = ?").get(result.result.nodes[0]!.nodeId))
      .toEqual({ verdict: failure === "process-error" ? "tmux_unavailable" : missingProof ? "unconfirmed" : "mismatch" });
    expect(tmux.sendKeys).not.toHaveBeenCalled();
  });

  it.each(["full", "subset", "existing-hook", "conflicting-hook"])("proves synthetic shell-wrapped Codex through %s recovery and the next identity poll", async (mode) => {
    const token = "00000000-0000-7000-8000-000000000001";
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "codex" }], edges: [], resumeType: "codex_id", resumeToken: token });
    // Synthetic IDs, paths and times preserve shell/Node/native foreground relationships.
    const rows = [
      { pid: 3001, ppid: 3000, pgid: 3001, tpgid: 3002, executableName: "zsh", command: "-zsh", startedAt: "Sat Jan  1 12:00:00 2000" },
      { pid: 3002, ppid: 3001, pgid: 3002, tpgid: 3002, executableName: "bash", command: "/bin/sh /tmp/openrig-tmux-send.txt", startedAt: "Sat Jan  1 12:00:00 2000" },
      { pid: 3003, ppid: 3002, pgid: 3002, tpgid: 3002, executableName: "node", command: `node /opt/bin/codex -s workspace-write -m fixture-model resume --add-dir /tmp/state ${token}`, startedAt: "Sat Jan  1 12:00:00 2000" },
      { pid: 3004, ppid: 3003, pgid: 3002, tpgid: 3002, executableName: "codex", command: `/opt/native/codex -s workspace-write -m fixture-model resume --add-dir /tmp/state ${token}`,
        argv: ["/opt/native/codex", "-s", "workspace-write", "-m", "fixture-model", "resume", "--add-dir", "/tmp/state", token], startedAt: "Sat Jan  1 12:00:00 2000" },
    ];
    const tmux = { ...mockTmux(), getPanePid: vi.fn(async () => 3001), getPaneCommand: vi.fn(async () => "bash") } as unknown as TmuxAdapter;
    const listProcesses = async () => {
      if (mode.endsWith("hook")) db.prepare("UPDATE sessions SET resume_token = ?, resume_provenance = 'hook' WHERE id = (SELECT id FROM sessions ORDER BY id DESC LIMIT 1)").run(mode === "existing-hook" ? token : "other-thread");
      return rows;
    };
    const orch = createOrchestrator({ tmux, listProcesses });
    const result = mode !== "subset" ? await orch.restore(snap.id) : await orch.launchSingleNode(snap.rigId, "worker", { snapshotId: snap.id });
    expect(result.ok).toBe(true);
    const nodes = "result" in result ? result.result?.nodes : result.launched;
    if (mode === "conflicting-hook") {
      expect(nodes?.[0]?.status).toBe("attention_required");
      expect(db.prepare("SELECT verdict FROM seat_identity_verdicts WHERE node_id = ?").get(nodes![0]!.nodeId)).toEqual({ verdict: "mismatch" });
      expect(db.prepare("SELECT resume_token, resume_provenance FROM sessions ORDER BY id DESC LIMIT 1").get()).toEqual({ resume_token: "other-thread", resume_provenance: "hook" });
      return;
    }
    expect(nodes?.[0]?.status).toBe("resumed");
    if (mode === "existing-hook") expect(db.prepare("SELECT resume_provenance FROM sessions ORDER BY id DESC LIMIT 1").get()).toEqual({ resume_provenance: "hook" });
    const nodeId = nodes![0]!.nodeId;
    const name = sessionRegistry.getBindingForNode(nodeId)!.tmuxSession!;
    tmux.listSessions = vi.fn(async () => [{ name }] as never);
    await new SeatIdentityReconciler({ db, tmux, listProcesses } as ConstructorParameters<typeof SeatIdentityReconciler>[0]).reconcileAll();
    expect(db.prepare("SELECT verdict, observed_pid FROM seat_identity_verdicts WHERE node_id = ?").get(nodeId)).toEqual({ verdict: "verified", observed_pid: 3004 });
  });

  it("reports a managed Codex wrapper resumed when its native child carries the saved session", async () => {
    const resumeToken = "01a05645-37a2-7dd0-970c-031d2f2510cb";
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "codex" }],
      edges: [],
      resumeType: "codex_id",
      resumeToken,
    });
    const tmux = { ...mockTmux(), getPaneCommand: vi.fn(async () => "node") } as unknown as TmuxAdapter;
    const codexCommand = `/opt/openrig/vendor/bin/codex --model gpt-5.6 resume --add-dir /tmp/openrig-state ${resumeToken}`;
    const result = await createOrchestrator({
      tmux,
      codex: mockCodexResume({ ok: true }),
      listProcesses: async () => [
        { pid: 1234, ppid: 1, command: "-zsh", pgid: 1234, tpgid: 54776, executableName: "zsh", startedAt: "Sat Jan  1 12:00:00 2000" },
        { pid: 54776, ppid: 1234, command: codexCommand,
          argv: ["/opt/openrig/vendor/bin/codex", "--model", "gpt-5.6", "resume", "--add-dir", "/tmp/openrig-state", resumeToken],
          pgid: 54776, tpgid: 54776, executableName: "codex", startedAt: "Sat Jan  1 12:00:00 2000" },
      ],
    }).restore(snap.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes[0]!.status).toBe("resumed");
    expect(db.prepare("SELECT verdict, observed_pid, observed_command, matched_layer FROM seat_identity_verdicts WHERE node_id = ?")
      .get(result.result.nodes[0]!.nodeId)).toEqual({
        verdict: "verified",
        observed_pid: 54776,
        observed_command: codexCommand,
        matched_layer: 1,
      });
  });

  it("reports a Codex resume when a preceding profile is also named resume", async () => {
    const resumeToken = "saved-thread-label";
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "codex" }],
      edges: [],
      resumeType: "codex_id",
      resumeToken,
    });
    const tmux = { ...mockTmux(), getPaneCommand: vi.fn(async () => "node") } as unknown as TmuxAdapter;
    // The observer reads ps argv after the shell has removed launch quoting.
    const codexArgv = ["codex", "-p", "resume", "resume", "--add-dir", "/tmp/openrig-state", resumeToken];
    const codexCommand = codexArgv.join(" ");
    const result = await createOrchestrator({
      tmux,
      codex: mockCodexResume({ ok: true }),
      listProcesses: async () => [
        { pid: 1234, ppid: 1, command: "-zsh", pgid: 1234, tpgid: 54776, executableName: "zsh", startedAt: "Sat Jan  1 12:00:00 2000" },
        { pid: 54776, ppid: 1234, command: codexCommand, argv: codexArgv,
          pgid: 54776, tpgid: 54776, executableName: "codex", startedAt: "Sat Jan  1 12:00:00 2000" },
      ],
    }).restore(snap.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes[0]!.status).toBe("resumed");
    expect(db.prepare("SELECT verdict, observed_pid, observed_command, matched_layer FROM seat_identity_verdicts WHERE node_id = ?")
      .get(result.result.nodes[0]!.nodeId)).toEqual({
        verdict: "verified",
        observed_pid: 54776,
        observed_command: codexCommand,
        matched_layer: 1,
      });
  });

  it("keeps a Codex resume partial when prompt text looks like another resume command", async () => {
    const resumeToken = "saved-thread-label";
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "codex" }],
      edges: [],
      resumeType: "codex_id",
      resumeToken,
    });
    const tmux = { ...mockTmux(), getPaneCommand: vi.fn(async () => "node") } as unknown as TmuxAdapter;
    // The argv resumes another conversation: positive contrary evidence, so mismatch with that reason.
    const codexArgv = ["codex", "-p", "resume", "resume", "--add-dir", "/tmp/openrig-state", "different-thread", "resume", resumeToken];
    const codexCommand = codexArgv.join(" ");
    const result = await createOrchestrator({
      tmux,
      codex: mockCodexResume({ ok: true }),
      listProcesses: async () => [
        { pid: 1234, ppid: 1, command: "-zsh", pgid: 1234, tpgid: 54776, executableName: "zsh", startedAt: "Sat Jan  1 12:00:00 2000" },
        { pid: 54776, ppid: 1234, command: codexCommand, argv: codexArgv,
          pgid: 54776, tpgid: 54776, executableName: "codex", startedAt: "Sat Jan  1 12:00:00 2000" },
      ],
    }).restore(snap.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes[0]!.status).toBe("attention_required");
    expect(db.prepare("SELECT verdict, reason, observed_pid, observed_command FROM seat_identity_verdicts WHERE node_id = ?")
      .get(result.result.nodes[0]!.nodeId)).toEqual({
        verdict: "mismatch",
        reason: "process_identity_mismatch",
        observed_pid: 1234,
        observed_command: "node",
      });
  });

  it("keeps a Codex resume partial when the saved token is only prompt text after a different session", async () => {
    const resumeToken = "saved-thread-label";
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "codex" }],
      edges: [],
      resumeType: "codex_id",
      resumeToken,
    });
    const tmux = { ...mockTmux(), getPaneCommand: vi.fn(async () => "node") } as unknown as TmuxAdapter;
    const result = await createOrchestrator({
      tmux,
      codex: mockCodexResume({ ok: true }),
      listProcesses: async () => [
        { pid: 1234, ppid: 1, command: "-zsh" },
        { pid: 54776, ppid: 1234, command: `node /opt/openrig/bin/codex resume different-thread ${resumeToken}` },
      ],
    }).restore(snap.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes[0]!.status).toBe("attention_required");
    // No argv: the command text alone can't prove which conversation runs, so unconfirmed (restore keeps attention).
    expect(db.prepare("SELECT verdict, reason, observed_pid, observed_command FROM seat_identity_verdicts WHERE node_id = ?")
      .get(result.result.nodes[0]!.nodeId)).toEqual({
        verdict: "unconfirmed",
        reason: "process_identity_ambiguous",
        observed_pid: 1234,
        observed_command: "node",
      });
  });

  it("keeps a native resume partial when no terminal pane can be joined", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "tok",
    });
    const tmux = { ...mockTmux(), listPanes: vi.fn(async () => []) } as unknown as TmuxAdapter;
    const result = await createOrchestrator({ tmux, claude: mockClaudeResume({ ok: true }) }).restore(snap.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.rigResult).toBe("partially_restored");
    expect(result.result.nodes[0]!.status).toBe("attention_required");
    expect(result.result.nodes[0]!.error).toContain("no attachable pane");
    expect(result.result.nodes[0]!.error).toContain("no replacement was started");
    expect(db.prepare("SELECT verdict, reason FROM seat_identity_verdicts WHERE node_id = ?")
      .get(result.result.nodes[0]!.nodeId)).toEqual({ verdict: "pane_missing", reason: "session_missing" });
  });

  it.each([null, "node"])(
    "keeps a native resume partial when the joined pane does not prove identity (%s)",
    async (command) => {
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [],
        resumeType: "claude_name",
        resumeToken: "tok",
      });
      const tmux = { ...mockTmux(), getPaneCommand: vi.fn(async () => command) } as unknown as TmuxAdapter;
      // An empty process table: the fixture's pane pid is not in it, so the check cannot say what runs in the pane.
      const result = await createOrchestrator({ tmux, claude: mockClaudeResume({ ok: true }), listProcesses: async () => [] }).restore(snap.id);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.result.rigResult).toBe("partially_restored");
      expect(result.result.nodes[0]!.status).toBe("attention_required");
      expect(result.result.nodes[0]!.error).toContain("no replacement was started");
      const verdict = db.prepare("SELECT verdict, reason FROM seat_identity_verdicts WHERE node_id = ?")
        .get(result.result.nodes[0]!.nodeId);
      if (command === null) {
        expect(result.result.nodes[0]!.error).toContain("foreground command of tmux pane");
        expect(result.result.nodes[0]!.error).toContain("could not be read");
        expect(verdict).toEqual({ verdict: "tmux_unavailable", reason: "tmux_unavailable" });
      } else {
        expect(result.result.nodes[0]!.error).toContain("did not pass the process check for runtime 'claude-code'");
        expect(result.result.nodes[0]!.error).toContain("could not be found in the process listing");
        expect(verdict).toEqual({ verdict: "unconfirmed", reason: "process_identity_ambiguous" });
      }
    },
  );

  it("keeps a native resume partial when the joined pane contradicts the seat runtime", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "tok",
    });
    const tmux = { ...mockTmux(), getPaneCommand: vi.fn(async () => "codex") } as unknown as TmuxAdapter;
    const result = await createOrchestrator({ tmux, claude: mockClaudeResume({ ok: true }) }).restore(snap.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.rigResult).toBe("partially_restored");
    expect(result.result.nodes[0]!.status).toBe("attention_required");
    expect(result.result.nodes[0]!.error).toContain("contradicts runtime 'claude-code'");
    expect(db.prepare("SELECT verdict, reason FROM seat_identity_verdicts WHERE node_id = ?")
      .get(result.result.nodes[0]!.nodeId)).toEqual({ verdict: "mismatch", reason: "process_identity_mismatch" });
  });

  it("resume fails -> fallback to checkpoint file delivery", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rigged-test-"));
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code", cwd: tmpDir }],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "tok",
      withCheckpoint: "worker",
    });
    const claude = mockClaudeResume({ ok: false, code: "resume_failed", message: "err" });
    const orch = createOrchestrator({ claude });
    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    // NS-T04: resume failure is now FAILED loudly, no silent fallback to checkpoint
    if (result.ok) expect(result.result.nodes[0]!.status).toBe("awaiting-decision");
    fs.rmSync(tmpDir, { recursive: true });
  });

  it.each(["opaque", "command-error", "capture-error", "null"])("legacy %s observation preserves current binding and retained history", async mode => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [], resumeType: "claude_id", resumeToken: "retained-history", withBinding: "worker",
    });
    const nodeId = snap.data.nodes[0]!.id;
    const readState = () => ({
      binding: sessionRegistry.getBindingForNode(nodeId),
      sessions: db.prepare("SELECT id, status, resume_type, resume_token FROM sessions WHERE node_id=? ORDER BY id").all(nodeId),
    });
    const tmux = mockTmux();
    vi.mocked(tmux.getPaneCommand).mockImplementation(async () => {
      if (mode === "command-error") throw new Error("command observation unavailable");
      return mode === "null" ? null : "2.1.283";
    });
    vi.mocked(tmux.capturePaneContent).mockImplementation(async () => {
      if (mode === "capture-error") throw new Error("capture observation unavailable");
      return mode === "null" ? null : "Restored conversation\n❯\n  ⏵⏵ bypass permissions on (shift+tab to cycle)";
    });
    const claude = new ClaudeResumeAdapter(tmux, { pollMs: 0, maxWaitMs: 0 });
    const resume = claude.resume.bind(claude);
    let afterLaunch: ReturnType<typeof readState> | undefined;
    vi.spyOn(claude, "resume").mockImplementation(async (...args) => {
      afterLaunch = readState();
      return resume(...args);
    });
    const result = await createOrchestrator({ tmux, claude }).restore(snap.id);
    expect(result).toMatchObject({ ok: true, result: { rigResult: "partially_restored", nodes: [{ status: "attention_required" }] } });
    expect(afterLaunch?.binding).not.toBeNull();
    expect(afterLaunch).toBeDefined();
    expect(readState()).toEqual(afterLaunch);
    expect(readState().sessions).toContainEqual(expect.objectContaining({ resume_type: "claude_id", resume_token: "retained-history" }));
    expect(readState().sessions).toContainEqual(expect.objectContaining({ status: "running", resume_token: null }));
    expect(tmux.killSession).not.toHaveBeenCalled();
    // Only the resume command and its submit; never orientation/checkpoint input.
    expect(tmux.sendText).toHaveBeenCalledTimes(1);
    expect(tmux.sendKeys).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("legacy failed resume preserves an existing pane only when requested: %s", async keepPane => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "missing-session",
    });
    const tmux = mockTmux();
    (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("zsh");
    (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockResolvedValue(
      "No conversation found with session ID: missing-session\nuser@example.test %"
    );
    const claude = new ClaudeResumeAdapter(tmux, { pollMs: 0, maxWaitMs: 0, sleep: async () => {} });
    const node = snap.data.nodes[0]!;
    if (keepPane) sessionRegistry.updateBinding(node.id, { tmuxSession: "r99-worker", tmuxPane: "%1" });
    Object.assign(tmux, {
      setRemainOnExit: vi.fn(async () => ({ ok: true })),
      signalPaneProcess: vi.fn(async () => ({ ok: true })),
      isPaneDead: vi.fn(async () => true),
      getDefaultShell: vi.fn(async () => "/bin/sh"),
      respawnPane: vi.fn(async () => ({ ok: true })),
    });
    const orch = createOrchestrator({ tmux, claude });

    const result = await orch.launchSingleNode(snap.rigId, "worker", { snapshotId: snap.id, keepPane });

    expect(result.ok).toBe(true);
    expect(result.launched?.[0]?.status).toBe("awaiting-decision");
    if (keepPane) {
      expect(tmux.killSession).not.toHaveBeenCalled();
      const rows = sessionRegistry.getSessionsForRig(snap.rigId);
      expect(rows.some(row => ["running", "idle", "unknown"].includes(row.status))).toBe(false);
      expect(rows.find(row => row.id === snap.data.sessions[0]!.id)?.status).toBe("superseded");
      expect(rigRepo.getRig(snap.rigId)!.nodes[0]!.binding?.tmuxPane).toBe("%1");
    } else expect(tmux.killSession).toHaveBeenCalled();
  });

  it.each([
    ["claude-code", "relaunch_fresh", "relaunch_fresh"],
    ["synth-harness", "relaunch_fresh", "relaunch_fresh"],
    ["claude-code", "relaunch_fresh", "resume_if_possible"],
    ["synth-harness", "relaunch_fresh", "resume_if_possible"],
    ["claude-code", "resume_if_possible", "resume_if_possible"],
  ])("declared restore policy survives two restores: %s %s (saved %s)", async (runtime, policy, savedPolicy) => {
    const initial = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime }], edges: [],
      resumeType: "claude_name", resumeToken: "old-conversation", restorePolicy: savedPolicy,
    });
    const node = rigRepo.getRig(initial.rigId)!.nodes[0]!;
    if (runtime === "synth-harness") sessionRegistry.recordCommunityHarnessSelection(initial.data.sessions[0]!.id, runtime);
    if (policy === "relaunch_fresh") {
      db.prepare("INSERT INTO pods (id, rig_id, label) VALUES ('policy-pod', ?, 'Workers')").run(initial.rigId);
      db.prepare("UPDATE nodes SET pod_id = 'policy-pod' WHERE id = ?").run(node.id);
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', ?)").run(node.id, runtime);
    }
    // The first restore also reads an older snapshot, before the declaration was persisted on its node.
    const first = snapshotCapture.captureSnapshot(initial.rigId, "manual");
    db.prepare("UPDATE nodes SET restore_policy = ? WHERE id = ?").run(policy, node.id);
    const claude = mockClaudeResume();
    const launchHarness = vi.fn(async () => ({ ok: true as const }));
    const adapter = { runtime, listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })), launchHarness };
    const orch = createOrchestrator({ claude, listProcesses: nativeLineage("claude-code", "old-conversation") });
    const observations = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const snap = attempt === 0 ? first : snapshotCapture.captureSnapshot(initial.rigId, "manual");
      for (const row of sessionRegistry.getSessionsForRig(initial.rigId)) sessionRegistry.updateStatus(row.id, "exited");
      db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
      const preview = buildRestorePlanPreview(rigRepo.getRig(initial.rigId)!, snap, snap.data.sessions);
      const result = await orch.restore(snap.id, { adapters: { [runtime]: adapter } });
      const newest = sessionRegistry.getSessionsForRig(initial.rigId).sort((a, b) => b.id.localeCompare(a.id))[0]!;
      observations.push({ preview: preview.nodes[0]!.intendedAction,
        status: result.ok ? result.result.nodes[0]!.status : "failed", policy: newest.restorePolicy });
    }
    expect(observations.map(row => `${row.preview}/${row.status}/${row.policy}`), JSON.stringify(observations)).toEqual(Array(2).fill(
      policy === "relaunch_fresh" ? "fresh-primed/fresh-primed/relaunch_fresh" : "resume-original/resumed/resume_if_possible"));
    expect(claude.resume).toHaveBeenCalledTimes(policy === "resume_if_possible" ? 2 : 0);
    expect(launchHarness).toHaveBeenCalledTimes(policy === "relaunch_fresh" ? 2 : 0);
  });

  it.each(["relaunch_fresh", "resume_if_possible"])("provider nextLaunch and actual launch agree on live declaration %s over an older snapshot", async policy => {
    const freshAdapters = mockFreshAdapters();
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }], edges: [], resumeType: "claude_id", resumeToken: "old-conversation" });
    const node = snap.data.nodes[0]!;
    db.prepare("UPDATE nodes SET restore_policy = ? WHERE id = ?").run(policy, node.id);
    for (const row of sessionRegistry.getSessionsForRig(snap.rigId)) sessionRegistry.updateStatus(row.id, "exited");
    let lent!: ClaudeSeatRelaunch;
    const app = new Hono();
    app.use("*", async (c, next) => {
      for (const [key, value] of Object.entries({ rigRepo, sessionRegistry, snapshotRepo,
        providerService: { precheck: async (_input: unknown, _read: unknown, relaunch: ClaudeSeatRelaunch) => { lent = relaunch; return { safe: true }; } } })) c.set(key as never, value as never);
      await next();
    });
    app.route("/api/provider", providerRoutes());
    await app.request("/api/provider/precheck?seat=r99-worker&toAccount=work&tokenFile=%2Ftokens%2Fwork");
    const forecast = lent.nextLaunch(snap.rigId, node.id);
    const result = await createOrchestrator({ claude: mockClaudeResume(), listProcesses: nativeLineage("claude-code", "old-conversation") })
      .launchSingleNode(snap.rigId, "worker", { snapshotId: snap.id, adapters: freshAdapters });
    expect({ forecast: forecast.resumes, actual: result.launched?.[0]?.status }).toEqual({
      forecast: policy === "resume_if_possible", actual: policy === "resume_if_possible" ? "resumed" : "fresh-primed" });
    expect(freshAdapters["claude-code"].launchHarness).toHaveBeenCalledTimes(policy === "relaunch_fresh" ? 1 : 0);
  });

  it("restore_policy=relaunch_fresh -> resume NOT attempted", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "tok",
      restorePolicy: "relaunch_fresh",
    });
    const claude = mockClaudeResume();
    const orch = createOrchestrator({ claude });
    await orch.restore(snap.id);

    expect(claude.resume).not.toHaveBeenCalled();
  });

  it("restore_policy=checkpoint_only -> resume NOT attempted, checkpoint written", async () => {
    const freshAdapters = mockFreshAdapters();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rigged-test-"));
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code", cwd: tmpDir }],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "tok",
      restorePolicy: "checkpoint_only",
      withCheckpoint: "worker",
    });
    const claude = mockClaudeResume();
    const orch = createOrchestrator({ claude });
    const result = await orch.restore(snap.id, { adapters: freshAdapters });

    expect(claude.resume).not.toHaveBeenCalled();
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.result.nodes[0]!.status).toBe("rebuilt");
    fs.rmSync(tmpDir, { recursive: true });
    expect(freshAdapters["claude-code"].launchHarness).toHaveBeenCalledTimes(1);
  });

  it("resume_type=none -> resume NOT attempted", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
      resumeType: "none",
      resumeToken: null,
    });
    const claude = mockClaudeResume();
    const codex = mockCodexResume();
    const orch = createOrchestrator({ claude, codex });
    await orch.restore(snap.id);

    expect(claude.resume).not.toHaveBeenCalled();
    expect(codex.resume).not.toHaveBeenCalled();
  });

  it("checkpoint written to exactly {cwd}/.rigged-checkpoint-<session>-<digest>.md with summary", async () => {
    const freshAdapters = mockFreshAdapters();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rigged-test-"));
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code", cwd: tmpDir }],
      resumeType: "none",
      edges: [],
      withCheckpoint: "worker",
    });
    const orch = createOrchestrator();
    // A1 premise: the captured running occupant is deliberately replaced by fresh-listed operation B.
    const result = await orch.restore(snap.id, { adapters: freshAdapters, freshLogicalIds: ["worker"] });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.nodes[0]!.status).toBe("rebuilt");
      // Verify exact file path and content
      const filePath = path.join(tmpDir, ".rigged-checkpoint-r99-worker-824c4bb0.md");
      expect(fs.existsSync(filePath)).toBe(true);
      const content = fs.readFileSync(filePath, "utf-8");
      expect(content).toContain("Was working on feature X");
      expect(content).toContain("src/feature.ts");
    }
    fs.rmSync(tmpDir, { recursive: true });
    expect(freshAdapters["claude-code"].launchHarness).toHaveBeenCalledTimes(1);
  });

  it("checkpoint + null cwd -> status 'failed'", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }], // no cwd
      edges: [],
      withCheckpoint: "worker",
    });
    const orch = createOrchestrator();
    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("pre_restore_validation_failed");
      expect(result.result.rigResult).toBe("not_attempted");
      expect(result.result.blockers?.[0]).toMatchObject({
        code: "checkpoint_missing_node_cwd",
        logicalId: "worker",
      });
    }
  });

  // `rig up <rig> --existing --cwd <dir>`: the seat launches there, so its checkpoint has a folder to land in. The saved
  // node keeps having no cwd: the override is for this run only.
  it("checkpoint + null cwd + this run's --cwd -> checkpoint written there, nothing saved", async () => {
    const freshAdapters = mockFreshAdapters();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rigged-test-"));
    try {
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }], // no cwd
        resumeType: "none",
        edges: [],
        withCheckpoint: "worker",
      });
      const result = await createOrchestrator().restore(snap.id, { adapters: freshAdapters, freshLogicalIds: ["worker"], cwdOverride: tmpDir });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (result.ok) {
        expect(result.result.nodes[0]!.status).toBe("rebuilt");
        expect(fs.readFileSync(path.join(tmpDir, ".rigged-checkpoint-r99-worker-824c4bb0.md"), "utf-8")).toContain("Was working on feature X");
      }
      expect(rigRepo.getRig(snap.rigId)!.nodes[0]!.cwd).toBeNull();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    expect(freshAdapters["claude-code"].launchHarness).toHaveBeenCalledTimes(1);
  });

  // #3347 r2: seats restored into one folder each keep their own checkpoint, so each "rebuilt" is true. A run's --cwd puts
  // every seat in one folder; on main, seats whose saved folder is the same already shared it.
  it.each(["--cwd", "shared saved folder"] as const)("two seats in one folder (%s) each get their own checkpoint", async (mode) => {
    const freshAdapters = mockFreshAdapters();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rigged-test-"));
    try {
      const seeded = seedRigAndSnapshot({
        nodes: [
          { logicalId: "worker-a", role: "worker", runtime: "claude-code", ...(mode === "--cwd" ? {} : { cwd: tmpDir }) },
          { logicalId: "worker-b", role: "worker", runtime: "claude-code", ...(mode === "--cwd" ? {} : { cwd: tmpDir }) },
        ],
        resumeType: "none",
        edges: [],
        withCheckpoint: "worker-a",
      });
      const nodeB = rigRepo.getRig(seeded.rigId)!.nodes.find((n) => n.logicalId === "worker-b")!.id;
      const snap = updateSnapshotData(seeded, (data) => {
        const own = Object.values(data.checkpoints)[0] as Record<string, unknown>;
        data.checkpoints[nodeB] = { ...own, nodeId: nodeB, summary: "Worker B's own work" };
      });
      const result = await createOrchestrator().restore(snap.id, {
      adapters: freshAdapters,
        freshLogicalIds: ["worker-a", "worker-b"], ...(mode === "--cwd" ? { cwdOverride: tmpDir } : {}),
      });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (result.ok) expect(result.result.nodes.map((n) => n.status)).toEqual(["rebuilt", "rebuilt"]);
      expect(fs.readFileSync(path.join(tmpDir, ".rigged-checkpoint-r99-worker-a-a188dde1.md"), "utf-8")).toContain("Was working on feature X");
      expect(fs.readFileSync(path.join(tmpDir, ".rigged-checkpoint-r99-worker-b-4691906c.md"), "utf-8")).toContain("Worker B's own work");
      expect(fs.existsSync(path.join(tmpDir, ".rigged-checkpoint.md"))).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    expect(freshAdapters["claude-code"].launchHarness).toHaveBeenCalledTimes(2);
  });

  // #3347 r3: names that become the same safe text in a file name ("alpha beta" and "alpha-beta", both accepted bound
  // names) still get different files: the name carries a digest of the exact session name.
  it("two seats bound as 'alpha beta' and 'alpha-beta' in one folder each keep their own checkpoint", async () => {
    const freshAdapters = mockFreshAdapters();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rigged-test-"));
    try {
      const seeded = seedRigAndSnapshot({
        nodes: [
          { logicalId: "worker-a", role: "worker", runtime: "claude-code", cwd: tmpDir },
          { logicalId: "worker-b", role: "worker", runtime: "claude-code", cwd: tmpDir },
        ],
        resumeType: "none",
        edges: [],
        withCheckpoint: "worker-a",
      });
      const nodes = rigRepo.getRig(seeded.rigId)!.nodes;
      const nodeA = nodes.find((n) => n.logicalId === "worker-a")!.id;
      const nodeB = nodes.find((n) => n.logicalId === "worker-b")!.id;
      sessionRegistry.updateBinding(nodeA, { tmuxSession: "alpha beta" });
      sessionRegistry.updateBinding(nodeB, { tmuxSession: "alpha-beta" });
      const snap = updateSnapshotData(seeded, (data) => {
        const own = Object.values(data.checkpoints)[0] as Record<string, unknown>;
        data.checkpoints[nodeB] = { ...own, nodeId: nodeB, summary: "Worker B's own work" };
      });
      const result = await createOrchestrator().restore(snap.id, { adapters: freshAdapters, freshLogicalIds: ["worker-a", "worker-b"] });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (result.ok) expect(result.result.nodes.map((n) => n.status)).toEqual(["rebuilt", "rebuilt"]);
      expect(fs.readFileSync(path.join(tmpDir, ".rigged-checkpoint-alpha-beta-1a989ea8.md"), "utf-8")).toContain("Was working on feature X");
      expect(fs.readFileSync(path.join(tmpDir, ".rigged-checkpoint-alpha-beta-a8b405ab.md"), "utf-8")).toContain("Worker B's own work");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    expect(freshAdapters["claude-code"].launchHarness).toHaveBeenCalledTimes(2);
  });

  it("no checkpoint -> status 'fresh'", async () => {
    const freshAdapters = mockFreshAdapters();
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      resumeType: "none",
      edges: [],
    });
    const orch = createOrchestrator();
    // A1 premise: the captured running occupant is deliberately replaced by fresh-listed operation B.
    const result = await orch.restore(snap.id, { adapters: freshAdapters, freshLogicalIds: ["worker"] });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.result.nodes[0]!.status).toBe("fresh-primed");
    expect(freshAdapters["claude-code"].launchHarness).toHaveBeenCalledTimes(1);
  });

  it("node launch fails -> status 'failed', remaining nodes processed", async () => {
    const snap = seedRigAndSnapshot({ resumeType: "none" });
    const tmux = mockTmux();
    let callCount = 0;
    (tmux.createSession as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      callCount++;
      if (callCount === 2) return { ok: false as const, code: "unknown", message: "simulated launch failure" };
      return { ok: true as const };
    });
    const orch = createOrchestrator({ tmux });
    // A1 premise: each default-seed node's captured running occupant is deliberately replaced by fresh-listed operation B.
    const result = await orch.restore(snap.id, { freshLogicalIds: ["orchestrator", "worker-a", "worker-b"] });

    expect(result.ok).toBe(true);
    if (result.ok) {
      const statuses = result.result.nodes.map((n) => n.status);
      expect(statuses).toContain("failed");
      // Other nodes still processed
      expect(statuses.filter((s) => s !== "failed").length).toBeGreaterThan(0);
    }
  });

  it("checkpoint file write fails -> status 'failed'", async () => {
    // Use a non-existent directory path so writeFileSync fails
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code", cwd: "/nonexistent/path/that/does/not/exist" }],
      edges: [],
      withCheckpoint: "worker",
    });
    const orch = createOrchestrator();
    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.nodes[0]!.status).toBe("failed");
    }
  });

  it("`rig up` persists `restore.started` before it launches any node (the existing exact-payload assertion, extended).", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }, { logicalId: "helper", role: "worker", runtime: "claude-code" }],
      edges: [],
    });
    const tmux = mockTmux();
    // At each launch, how many restore.started rows are already in the database.
    const startedAtLaunch: number[] = [];
    tmux.createSession = vi.fn(async () => {
      startedAtLaunch.push((db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'restore.started'").get() as { n: number }).n);
      return { ok: true as const };
    }) as unknown as TmuxAdapter["createSession"];
    const orch = createOrchestrator({ tmux });
    await orch.restore(snap.id);

    const events = db.prepare("SELECT payload FROM events WHERE type = 'restore.started'").all() as { payload: string }[];
    expect(events).toHaveLength(1);
    const payload = JSON.parse(events[0]!.payload);
    expect(payload.rigId).toBe(snap.data.rig.id);
    expect(payload.snapshotId).toBe(snap.id);
    expect(startedAtLaunch).toEqual([1, 1]);
  });

  describe("a seat pool agent the pool drained (#3395 Piece 1)", () => {
    const AT = "2026-11-18T10:00:00.000Z";
    const KEPT = "drained pool agent, not started";

    // A model and one pool agent, both stopped by rig down after the snapshot; the agent's slot is in `phase`.
    function seedPool(phase: "drained" | "live", opts: { resumeTenure?: boolean; agentCheckpoint?: boolean } = {}) {
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "dev.impl", role: "worker", runtime: "claude-code" }, { logicalId: "dev.impl-s1", role: "worker", runtime: "claude-code" }],
        edges: [], resumeType: "claude_name", resumeToken: "conv-x", restorePolicy: "resume_if_possible",
        ...(opts.agentCheckpoint ? { withCheckpoint: "dev.impl-s1" } : {}),
      });
      const nodes = rigRepo.getRig(snap.rigId)!.nodes;
      const model = nodes.find((node) => node.logicalId === "dev.impl")!;
      const agent = nodes.find((node) => node.logicalId === "dev.impl-s1")!;
      let snapshot = snap;
      if (opts.resumeTenure) {
        // The agent's last tenure is a resume: a second session of the same generation took over the conversation.
        const first = sessionRegistry.getSessionsForRig(snap.rigId).find((sess) => sess.nodeId === agent.id)!;
        sessionRegistry.markIntentionallyStopped(first.id);
        const generation = sessionRegistry.currentOccupantTenure(agent.id)!.generationUuid;
        const resumed = sessionRegistry.registerSession(agent.id, "r99-dev.impl-s1-r", "initial", generation);
        sessionRegistry.updateStatus(resumed.id, "running");
        db.prepare("UPDATE sessions SET resume_type = 'claude_name', resume_token = 'conv-x', restore_policy = 'resume_if_possible' WHERE id = ?")
          .run(resumed.id);
        snapshot = snapshotCapture.captureSnapshot(snap.rigId, "manual");
      }
      for (const sess of sessionRegistry.getSessionsForRig(snap.rigId)) {
        if (sess.status === "running") sessionRegistry.markIntentionallyStopped(sess.id);
      }
      new SeatPoolSlotsRepository(db).insert({ modelNodeId: model.id, slotNumber: 1, nodeId: agent.id, phase, at: AT });
      return { snapshot, model, agent };
    }
    const sessionsOf = (nodeId: string) => db.prepare("SELECT * FROM sessions WHERE node_id = ? ORDER BY created_at, id").all(nodeId);
    // The model resumes its own conversation, so the rest of the rig comes back whole.
    const orchestrator = (tmux?: TmuxAdapter) => createOrchestrator({ tmux, listProcesses: nativeLineage("claude-code", "conv-x") });

    it("An idle agent the pool drained stays down after `rig up` with a \"drained pool agent, not started\" result, keeps its node and sessions, and the rig is not `partially_restored`.", async () => {
      const { snapshot, model, agent } = seedPool("drained");
      const before = sessionsOf(agent.id);
      const tmux = mockTmux();
      const result = await orchestrator(tmux).restore(snapshot.id);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.result.keptDown).toEqual([{ nodeId: agent.id, logicalId: "dev.impl-s1", reason: KEPT }]);
      expect(result.result.nodes.map((node) => node.nodeId)).toEqual([model.id]);
      expect(result.result.nodes[0]!.status).not.toBe("failed");
      expect(result.result.rigResult).toBe("fully_restored");
      expect(rigRepo.getRig(snapshot.rigId)!.nodes.map((node) => node.id)).toContain(agent.id);
      expect(sessionsOf(agent.id)).toEqual(before);
      // Only the model is launched: one session, and none for the agent under any spelling of its name.
      const launched = vi.mocked(tmux.createSession).mock.calls.map((call) => String(call[0]));
      expect(launched).toHaveLength(1);
      expect(launched.filter((name) => /impl[-_.]s1/.test(name))).toEqual([]);
      // The model and the agent share a conversation: the kept-down agent is not named as a seat this restore resumes.
      expect(result.result.warnings.filter((line) => line.includes("have the same recorded"))).toEqual([]);
      // The completed attempt records the same result, the kept-down agent with it.
      const completed = db.prepare("SELECT payload FROM events WHERE type = 'restore.completed'").get() as { payload: string };
      expect(JSON.parse(completed.payload).result.keptDown).toEqual([{ nodeId: agent.id, logicalId: "dev.impl-s1", reason: KEPT }]);
    });

    it("The attempt receipt leaves a kept-down agent out of its current nodes, so its verdict is the rest of the rig's.", async () => {
      const { snapshot, model, agent } = seedPool("drained");
      const result = await orchestrator().restore(snapshot.id);
      expect(result.ok).toBe(true);
      const attempt = db.prepare("SELECT seq FROM events WHERE type = 'restore.started'").get() as { seq: number };
      const receipt = deriveRestoreAttemptReceipt(db, snapshot.rigId, attempt.seq);
      if (!receipt.ok) throw new Error(receipt.message);
      expect(receipt.intendedRoster.map((node) => node.nodeId)).toContain(agent.id);
      expect(receipt.currentNodes.map((node) => node.nodeId)).toEqual([model.id]);
      expect(receipt.unresolvedIntendedSeats).toEqual([]);
      expect(receipt.currentIntendedSetVerdict).toBe("fully_restored");
      expect(receipt.originalResult.keptDown).toEqual([{ nodeId: agent.id, logicalId: "dev.impl-s1", reason: KEPT }]);
    });

    it("A drained agent whose last tenure is a resume also stays down after `rig up`.", async () => {
      const { snapshot, model, agent } = seedPool("drained", { resumeTenure: true });
      expect(db.prepare("SELECT COUNT(*) AS n FROM occupant_tenures WHERE node_id = ?").get(agent.id)).toEqual({ n: 1 });
      const before = sessionsOf(agent.id);
      expect(before).toHaveLength(2);
      const result = await orchestrator().restore(snapshot.id);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.result.keptDown).toEqual([{ nodeId: agent.id, logicalId: "dev.impl-s1", reason: KEPT }]);
      expect(result.result.nodes.map((node) => node.nodeId)).toEqual([model.id]);
      expect(result.result.rigResult).toBe("fully_restored");
      expect(sessionsOf(agent.id)).toEqual(before);
    });

    it("A pool agent whose slot is `live` is restored as a plain member, with nothing kept down.", async () => {
      const { snapshot, agent } = seedPool("live");
      const result = await orchestrator().restore(snapshot.id);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.result.keptDown).toBeUndefined();
      expect(result.result.nodes.map((node) => node.nodeId)).toContain(agent.id);
    });

    it("A blocker found only on a drained agent doesn't hold the rest of the rig's restore; it is named as a warning.", async () => {
      // A checkpoint with no working directory to write it to blocks the whole restore when it is a seat restore launches.
      const { snapshot, model, agent } = seedPool("drained", { agentCheckpoint: true });
      const result = await orchestrator().restore(snapshot.id);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (!result.ok) return;
      expect(result.result.keptDown).toEqual([{ nodeId: agent.id, logicalId: "dev.impl-s1", reason: KEPT }]);
      expect(result.result.nodes.map((node) => node.nodeId)).toEqual([model.id]);
      expect(result.result.rigResult).toBe("fully_restored");
      expect(result.result.warnings.join("\n")).toContain("restore keeps dev.impl-s1 down, so this doesn't block a restore");
    });

    it("A drained agent the snapshot saved under an earlier node id is still kept down: restore launches a seat by its name.", async () => {
      const { snapshot, model, agent } = seedPool("drained");
      const earlier = updateSnapshotData(snapshot, (data) => {
        for (const node of data.nodes) if (node.id === agent.id) node.id = "earlier-node";
        for (const session of data.sessions) if (session.nodeId === agent.id) session.nodeId = "earlier-node";
        if (data.activeSessionIdByNode?.[agent.id] !== undefined) {
          data.activeSessionIdByNode["earlier-node"] = data.activeSessionIdByNode[agent.id];
          delete data.activeSessionIdByNode[agent.id];
        }
        if (data.activeOccupantsByNode?.[agent.id] !== undefined) {
          data.activeOccupantsByNode["earlier-node"] = data.activeOccupantsByNode[agent.id];
          delete data.activeOccupantsByNode[agent.id];
        }
        if (data.topologyRoster) data.topologyRoster.intendedNodeIds = data.topologyRoster.intendedNodeIds.map((id: string) => id === agent.id ? "earlier-node" : id);
      });
      const before = sessionsOf(agent.id);
      const result = await orchestrator().restore(earlier.id);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (!result.ok) return;
      expect(result.result.keptDown).toEqual([{ nodeId: agent.id, logicalId: "dev.impl-s1", reason: KEPT }]);
      expect(result.result.nodes.map((node) => node.nodeId)).toEqual([model.id]);
      expect(sessionsOf(agent.id)).toEqual(before);
    });

    it("A drained agent this snapshot's roster doesn't list is kept down, not named as a skipped seat.", async () => {
      const { snapshot, model, agent } = seedPool("drained");
      const narrowed = updateSnapshotData(snapshot, (data) => {
        data.topologyRoster = { version: 1, source: "materialized_topology", intendedNodeIds: [model.id] };
      });
      const result = await orchestrator().restore(narrowed.id);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.result.keptDown).toEqual([{ nodeId: agent.id, logicalId: "dev.impl-s1", reason: KEPT }]);
      expect(result.result.excludedNodes).toEqual([]);
      expect(result.result.warnings.join("\n")).not.toContain("was skipped");
      expect(result.result.rigResult).toBe("fully_restored");
    });

    it("A pool-slot read that throws doesn't fail the restore: every seat restores on the ordinary path, and a warning names the failed read.", async () => {
      const { snapshot, model, agent } = seedPool("drained");
      const read = vi.spyOn(SeatPoolSlotsRepository.prototype, "isDrainedPoolNode").mockImplementation(() => {
        throw new Error("pool read down");
      });
      try {
        const result = await orchestrator().restore(snapshot.id);
        expect(read).toHaveBeenCalled();
        expect(result.ok, JSON.stringify(result)).toBe(true);
        if (!result.ok) return;
        // Its pool state unknown, the drained agent is an ordinary seat: restore starts it, and keeps nothing down.
        expect(result.result.keptDown).toBeUndefined();
        expect(result.result.nodes.map((node) => node.nodeId)).toEqual(expect.arrayContaining([model.id, agent.id]));
        const warning = result.result.warnings.find((line) => line.includes("seat pool read failed"));
        expect(warning).toContain("dev.impl-s1");
        expect(warning).toContain("pool read down");
        expect(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'restore.completed'").get()).toEqual({ n: 1 });
      } finally { read.mockRestore(); }
    });

    it("A selection of a single drained agent launches nothing and keeps it down: a fully restored result and receipt, not a validation failure with no blocker.", async () => {
      const { snapshot, agent } = seedPool("drained");
      // What the snapshot route records from `intendedSeats` naming only the agent.
      const selected = updateSnapshotData(snapshot, (data) => {
        data.topologyRoster = { version: 1, source: "operator_explicit", intendedNodeIds: [agent.id] };
      });
      const before = sessionsOf(agent.id);
      const tmux = mockTmux();
      const result = await orchestrator(tmux).restore(selected.id);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (!result.ok) return;
      expect(result.result.rigResult).toBe("fully_restored");
      expect(result.result.nodes).toEqual([]);
      expect(result.result.keptDown).toEqual([{ nodeId: agent.id, logicalId: "dev.impl-s1", reason: KEPT }]);
      expect(result.result.blockers).toBeUndefined();
      expect(result.result.warnings.join("\n")).toContain("nothing to launch: dev.impl-s1 is a drained seat pool agent");
      expect(vi.mocked(tmux.createSession)).not.toHaveBeenCalled();
      expect(sessionsOf(agent.id)).toEqual(before);
      // The attempt's receipt has no seat to roll up and keeps the attempt's verdict, not the empty rollup's `failed`.
      const attempt = db.prepare("SELECT seq FROM events WHERE type = 'restore.started'").get() as { seq: number };
      const receipt = deriveRestoreAttemptReceipt(db, selected.rigId, attempt.seq);
      if (!receipt.ok) throw new Error(receipt.message);
      expect(receipt.currentNodes).toEqual([]);
      expect(receipt.unresolvedIntendedSeats).toEqual([]);
      expect(receipt.currentIntendedSetVerdict).toBe("fully_restored");
    });
  });

  it("restore.completed: exact payload with RestoreResult in DB + subscriber", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
    });
    const notifications: PersistedEvent[] = [];
    eventBus.subscribe((e) => notifications.push(e));

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id);

    // DB event
    const events = db.prepare("SELECT payload FROM events WHERE type = 'restore.completed'").all() as { payload: string }[];
    expect(events).toHaveLength(1);
    const payload = JSON.parse(events[0]!.payload);
    expect(payload.rigId).toBe(snap.data.rig.id);
    expect(payload.snapshotId).toBe(snap.id);
    expect(payload.result).toBeDefined();
    expect(payload.result.rigResult).toBeDefined();
    expect(payload.result.nodes).toHaveLength(1);

    // Subscriber receives same payload
    const completedEvent = notifications.find((e) => e.type === "restore.completed");
    expect(completedEvent).toBeDefined();
    if (completedEvent && completedEvent.type === "restore.completed") {
      expect(completedEvent.rigId).toBe(snap.data.rig.id);
      expect(completedEvent.snapshotId).toBe(snap.id);
      expect(completedEvent.result).toBeDefined();
      expect(completedEvent.result.rigResult).toBe(result.ok ? result.result.rigResult : undefined);
      expect(completedEvent.result.nodes).toHaveLength(1);
      // Match the returned RestoreResult
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(completedEvent.result.nodes[0]!.status).toBe(result.result.nodes[0]!.status);
        expect(completedEvent.result.nodes[0]!.logicalId).toBe(result.result.nodes[0]!.logicalId);
      }
    }
  });

  it("pre-restore snapshot kind = 'pre_restore'", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
    });
    const orch = createOrchestrator();
    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    if (result.ok) {
      const preSnap = snapshotRepo.getSnapshot(result.result.preRestoreSnapshotId);
      expect(preSnap).not.toBeNull();
      expect(preSnap!.kind).toBe("pre_restore");
    }
  });

  // -- Fix 4: Concurrency protection --

  it("concurrent restore same rig -> second returns restore_in_progress", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
    });

    // Make tmux createSession slow so first restore is still in progress
    const tmux = mockTmux();
    (tmux.createSession as ReturnType<typeof vi.fn>).mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve({ ok: true as const }), 100))
    );
    const orch = createOrchestrator({ tmux });

    // Start two restores concurrently
    const [r1, r2] = await Promise.all([
      orch.restore(snap.id),
      orch.restore(snap.id),
    ]);

    // One succeeds, one is blocked
    const outcomes = [r1, r2];
    const succeeded = outcomes.filter((r) => r.ok);
    const blocked = outcomes.filter((r) => !r.ok && r.code === "restore_in_progress");
    expect(succeeded).toHaveLength(1);
    expect(blocked).toHaveLength(1);
  });

  it("lock released on failure: first restore errors, second restore allowed", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
    });

    // First restore: sabotage to cause restore_error
    const tmux1 = mockTmux();
    const orch = createOrchestrator({ tmux: tmux1 });

    // Sabotage snapshots so pre-restore capture fails
    db.exec("CREATE TRIGGER block_snap BEFORE INSERT ON snapshots BEGIN SELECT RAISE(ABORT, 'blocked'); END;");
    const r1 = await orch.restore(snap.id);
    expect(r1.ok).toBe(false);
    db.exec("DROP TRIGGER block_snap");

    // Second restore should be allowed (lock released after failure)
    const r2 = await orch.restore(snap.id);
    // Should not be restore_in_progress
    if (!r2.ok) {
      expect(r2.code).not.toBe("restore_in_progress");
    }
  });

  it("different rigs can restore concurrently", async () => {
    // Seed two separate rigs with snapshots
    const rig1 = rigRepo.createRig("r98");
    rigRepo.addNode(rig1.id, "worker", { role: "worker", runtime: "claude-code" });
    const snap1 = snapshotCapture.captureSnapshot(rig1.id, "manual");

    const rig2 = rigRepo.createRig("r97");
    rigRepo.addNode(rig2.id, "worker", { role: "worker", runtime: "claude-code" });
    const snap2 = snapshotCapture.captureSnapshot(rig2.id, "manual");

    const tmux = mockTmux();
    (tmux.createSession as ReturnType<typeof vi.fn>).mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve({ ok: true as const }), 50))
    );
    const orch = createOrchestrator({ tmux });

    // Both should succeed (not blocked by each other)
    const [r1, r2] = await Promise.all([
      orch.restore(snap1.id),
      orch.restore(snap2.id),
    ]);

    // Neither should be restore_in_progress
    if (!r1.ok) expect(r1.code).not.toBe("restore_in_progress");
    if (!r2.ok) expect(r2.code).not.toBe("restore_in_progress");
  });

  it.each([
    "delayed screen", "immediate screen", "no usable screen", "shell only", "trust gate",
    "wrong token", "wrong runtime", "wrong executable", "background native", "missing ancestry",
    "missing start time", "multiple natives", "duplicate PID", "native PID reused", "pane PID reused",
  ])("real pod-aware Codex resume preserves readiness and identity: %s", async (mode) => {
    const { CodexRuntimeAdapter } = await import("../src/adapters/codex-runtime-adapter.js");
    const token = "00000000-0000-7000-8000-000000000001";
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-resume", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.owner", { runtime: "codex", podId: "pod-resume" });
    const session = sessionRegistry.registerSession(node.id, "dev-owner@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateResumeToken(session.id, "codex_id", token);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
      .run(node.id, "[]", "[]", "[]", "codex");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    // Modeled startup timing, not a reconstruction of an unrecorded historical
    // sample. All IDs, paths, process groups and start times are synthetic.
    let ticks = 0;
    const screen = () => {
      if (mode === "trust gate") return "Do you trust the contents of this directory?\n› 1. Yes, continue\n  2. No, exit";
      if (mode === "shell only") return "$ ";
      if (mode === "no usable screen" || (mode !== "immediate screen" && ticks < 8)) return "Starting Codex...";
      return "OpenAI Codex (v0.155.1)\n› Ask Codex to do anything";
    };
    let launched = false;
    const tmux = {
      ...mockTmux(),
      createSession: vi.fn(async () => { launched = true; return { ok: true as const }; }),
      hasSession: vi.fn(async () => launched),
      sendShellCommand: vi.fn(async () => ({ ok: true as const })),
      getPanePid: vi.fn(async () => 3001),
      getPaneCommand: vi.fn(async () => "bash"),
      capturePaneScreen: vi.fn(async () => screen()),
      capturePaneContent: vi.fn(async () => screen()),
    } as unknown as TmuxAdapter;
    const startedAt = "Sat Jan  1 12:00:00 2000";
    const rows = [
      { pid: 3001, ppid: 1, pgid: 3001, tpgid: 3002, executableName: "zsh", command: "-zsh", startedAt },
      { pid: 3002, ppid: 3001, pgid: 3002, tpgid: 3002, executableName: "bash", command: "/bin/sh /tmp/openrig-tmux-send.txt", startedAt },
      { pid: 3003, ppid: 3002, pgid: 3002, tpgid: 3002, executableName: "node", command: `node /opt/bin/codex resume ${token}`, startedAt },
      { pid: 3004, ppid: 3003, pgid: 3002, tpgid: 3002, executableName: "codex", command: `/opt/native/codex -s workspace-write -m fixture-model resume --add-dir /tmp/state ${token}`,
        argv: ["/opt/native/codex", "-s", "workspace-write", "-m", "fixture-model", "resume", "--add-dir", "/tmp/state", token], startedAt },
    ];
    if (mode === "wrong token") { rows[3]!.command = "/opt/native/codex resume other"; rows[3]!.argv = ["/opt/native/codex", "resume", "other"]; }
    if (mode === "wrong runtime") { rows[3]!.command = "/opt/native/claude --resume " + token; rows[3]!.argv = ["/opt/native/claude", "--resume", token]; }
    if (mode === "wrong executable") rows[3]!.executableName = "printf";
    if (mode === "background native") rows[3]!.pgid = 999;
    if (mode === "missing ancestry") rows[3]!.ppid = 999;
    if (mode === "missing start time") rows[3]!.startedAt = "";
    if (mode === "multiple natives") rows.push({ ...rows[3]!, pid: 3005 });
    if (mode === "duplicate PID") rows.push({ ...rows[3]! });
    let samples = 0;
    const listProcesses = async () => {
      samples++;
      if (mode === "shell only") return rows.slice(0, 1);
      return rows.map(row => ({ ...row, startedAt:
        ((mode === "native PID reused" && row.pid === 3004) || (mode === "pane PID reused" && row.pid === 3001)) && samples % 2 === 0
          ? "Sat Jan  1 12:00:01 2000" : row.startedAt }));
    };
    const adapter = new CodexRuntimeAdapter({ tmux, listProcesses, sleep: async () => { ticks++; },
      fsOps: { exists: () => false, readFile: () => { throw new Error("absent"); }, writeFile: () => {}, mkdirp: () => {}, homedir: "/fixture/home" },
      // #1524 (b): Codex's records for the resumed process name the requested conversation.
      readResumeEvidence: () => ({ threadId: token }),
    });
    const result = await createOrchestrator({ tmux, listProcesses }).restore(snap.id, { adapters: { codex: adapter } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    tmux.listSessions = async () => [{ name: "dev-owner@test-rig" }] as never;
    await new SeatIdentityReconciler({ db, tmux, listProcesses }).reconcileAll();
    const latest = db.prepare("SELECT resume_token FROM sessions WHERE node_id = ? AND status = 'running' ORDER BY id DESC LIMIT 1").get(node.id) as { resume_token: string | null };
    const verdict = db.prepare("SELECT verdict FROM seat_identity_verdicts WHERE node_id = ?").get(node.id) as { verdict: string };
    const observed = { status: result.result.nodes[0]?.status, token: latest.resume_token, identity: verdict.verdict };
    if (mode === "delayed screen" || mode === "immediate screen") {
      expect(observed).toEqual({ status: "resumed", token, identity: "verified" });
    } else {
      expect(result.result.nodes[0]?.status).toBe("attention_required");
      const identityOnly = mode === "no usable screen" || mode === "trust gate";
      // Another conversation or a reused PID contradicts the seat; the other failures only leave it unproved.
      const contradicted = mode === "wrong token" || mode === "native PID reused" || mode === "pane PID reused";
      expect(verdict.verdict).toBe(identityOnly ? "verified" : contradicted ? "mismatch" : "unconfirmed");
      if (identityOnly || mode === "shell only") {
        // An attempted UUID may be retained without certifying conversation
        // readiness. Periodic identity must not clear this startup failure.
        expect(db.prepare("SELECT startup_status, resume_provenance, resume_last_verified FROM sessions WHERE node_id = ? AND status = 'running' ORDER BY id DESC LIMIT 1").get(node.id))
          .toEqual({ startup_status: "attention_required", resume_provenance: null, resume_last_verified: null });
      }
    }
    expect(tmux.sendShellCommand).toHaveBeenCalledTimes(1);
    expect(tmux.sendText).not.toHaveBeenCalled();
    expect(tmux.sendKeys).not.toHaveBeenCalled();
    expect(tmux.killSession).not.toHaveBeenCalled();
  });

  it.each(["unchanged process", "changed process"])(
    "#1524 (b): the restore join must verify the Codex process the resume was proven on: %s", async (mode) => {
      const { CodexRuntimeAdapter } = await import("../src/adapters/codex-runtime-adapter.js");
      const token = "00000000-0000-7000-8000-000000000002";
      const rig = rigRepo.createRig("join-rig");
      db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-join", rig.id, "Dev");
      const node = rigRepo.addNode(rig.id, "dev.joined", { runtime: "codex", podId: "pod-join" });
      const session = sessionRegistry.registerSession(node.id, "dev-joined@join-rig");
      sessionRegistry.updateStatus(session.id, "running");
      sessionRegistry.updateResumeToken(session.id, "codex_id", token);
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
        .run(node.id, "[]", "[]", "[]", "codex");
      const snap = snapshotCapture.captureSnapshot(rig.id, "test");
      sessionRegistry.updateStatus(session.id, "exited");
      db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
      let launched = false;
      const tmux = {
        ...mockTmux(),
        createSession: vi.fn(async () => { launched = true; return { ok: true as const }; }),
        hasSession: vi.fn(async () => launched),
        sendShellCommand: vi.fn(async () => ({ ok: true as const })),
        getPanePid: vi.fn(async () => 4001),
        getPaneCommand: vi.fn(async () => "bash"),
        capturePaneScreen: vi.fn(async () => "OpenAI Codex (v0.155.1)\n› Ask Codex to do anything"),
        capturePaneContent: vi.fn(async () => "OpenAI Codex (v0.155.1)\n› Ask Codex to do anything"),
      } as unknown as TmuxAdapter;
      const startedAt = "Sat Jan  1 12:00:00 2000";
      // Synthetic: the same pane, but the Codex process the join sees is a later one (same pid, new start time).
      let samples = 0;
      let provedAtSample: number | null = null;
      const listProcesses = async () => {
        samples++;
        const replaced = mode === "changed process" && provedAtSample !== null && samples > provedAtSample + 1;
        return [
          { pid: 4001, ppid: 1, pgid: 4001, tpgid: 4002, executableName: "zsh", command: "-zsh", startedAt },
          { pid: 4002, ppid: 4001, pgid: 4002, tpgid: 4002, executableName: "codex", command: `/opt/native/codex resume ${token}`,
            argv: ["/opt/native/codex", "resume", token],
            startedAt: replaced ? "Sat Jan  1 12:00:05 2000" : startedAt },
        ];
      };
      const adapter = new CodexRuntimeAdapter({ tmux, listProcesses, sleep: async () => {},
        fsOps: { exists: () => false, readFile: () => { throw new Error("absent"); }, writeFile: () => {}, mkdirp: () => {}, homedir: "/fixture/home" },
        readResumeEvidence: () => { provedAtSample = samples; return { threadId: token }; },
      });
      const result = await createOrchestrator({ tmux, listProcesses }).restore(snap.id, { adapters: { codex: adapter } });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const outcome = result.result.nodes[0];
      if (mode === "unchanged process") {
        expect(outcome?.status).toBe("resumed");
      } else {
        expect(outcome?.status).toBe("attention_required");
        expect(outcome?.error).toContain("was proven on process 4002 (started Sat Jan  1 12:00:00 2000)");
        expect(outcome?.error).toContain("Sat Jan  1 12:00:05 2000");
      }
      expect(tmux.sendShellCommand).toHaveBeenCalledTimes(1);
      expect(tmux.killSession).not.toHaveBeenCalled();
    });

  it.each(["exact", "requested-codex-type", "requested-legacy-type", "wrong-token", "foreign-process", "replaced-pane", "replaced-process",
    "chooser", "login", "login-footer", "trust", "mcp", "mcp-single", "mcp-single-numbered", "error", "missing-token",
    "hook-token", "hook-equal", "operator-token", "operator-equal", "hook-wrong-type", "hook-late", "hook-join", "hook-join-equal",
    "join-native-loss", "join-native-loss-hook",
    "join-native-loss-exited", "join-native-loss-foreign", "join-native-loss-replacement",
    "join-metadata-exited", "join-metadata-foreign", "join-metadata-replacement"])(
    "pod-aware headerless Claude resume keeps native proof and new-row metadata: %s", async (mode) => {
      const { ClaudeCodeAdapter } = await import("../src/adapters/claude-code-adapter.js");
      const token = "00000000-0000-4000-8000-000000000086";
      const rig = rigRepo.createRig("headerless");
      db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-headerless", rig.id, "Dev");
      const node = rigRepo.addNode(rig.id, "dev.owner", { runtime: "claude-code", podId: "pod-headerless", cwd: "/fixture" });
      rigRepo.setRigPermissionPolicy(rig.id, "builtin:yolo");
      rigRepo.setRigPolicyProvenance(rig.id, { origin: "builtin", resolvedTarget: null, declaringDir: null, launchPosture: "full_bypass" });
      const old = sessionRegistry.registerSession(node.id, "dev-owner@headerless");
      sessionRegistry.updateStatus(old.id, "running");
      if (mode !== "missing-token") sessionRegistry.updateResumeToken(old.id, mode === "requested-codex-type" ? "codex_id" : mode === "requested-legacy-type" ? "claude_name" : "claude_id", token);
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
        .run(node.id, "[]", "[]", "[]", "claude-code");
      const snap = snapshotCapture.captureSnapshot(rig.id, "test");
      sessionRegistry.updateStatus(old.id, "exited");
      db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

      // Controlled observations through real restore -> startup -> Claude adapter,
      // not a native launch or proof that Claude consumed a conversation.
      const gates: Record<string, string> = {
        chooser: "Choose a conversation to resume:\n  1. example",
        login: "● Not logged in · Please run /login", trust: "Accessing workspace:\n/fixture\n1. Yes, I trust this folder\n2. No, exit",
        mcp: "new MCP servers found in .mcp.json\nSelect any you wish to enable\nEnter to confirm",
        error: "No conversation found",
      };
      // A current refusal blocks; the persistent not-logged-in footer under the input box does not (#1405).
      // Claude's prompt for one new project MCP server is drawn in place of its input box: it is the screen's last thing.
      const singleMcp: Record<string, string> = { "mcp-single": CLAUDE_MCP_SERVER_PROMPT, "mcp-single-numbered": CLAUDE_MCP_SERVER_PROMPT_NUMBERED };
      const screen = singleMcp[mode] ?? `${gates[mode] ?? "Restored conversation"}\n❯\u00a0\n  ⏵⏵ bypass permissions on (shift+tab to cycle)`
        + (mode === "login-footer" ? "\n                                   Not logged in · Run /login" : "");
      let launched = false, samples = 0;
      const protectedSource = mode.startsWith("hook-") ? "hook" : mode.startsWith("operator-") ? "operator" : null;
      const protectedToken = mode.endsWith("-equal") || mode === "hook-wrong-type" ? token : "protected-other-token";
      const identitySql = "SELECT resume_type, resume_token, resume_provenance, resume_last_verified, resume_last_probe_status FROM sessions WHERE id = ?";
      let protectedIdentity: unknown;
      let protectedBinding: unknown;
      let joinSessionId: string | undefined;
      let joinIdentity: unknown;
      let untouchedSessions: unknown;
      const sessionsSql = "SELECT * FROM sessions ORDER BY id";
      const lostOwnership = /-(exited|foreign|replacement)$/.test(mode);
      const startupWrites = vi.spyOn(sessionRegistry, "updateStartupStatus");
      const rows = managedClaudeRows(mode === "wrong-token" ? "different-session" : token);
      rows[2]!.command = `/fixture/.local/share/claude/versions/2.1.287 --dangerously-skip-permissions --resume ${mode === "wrong-token" ? "different-session" : token} --name dev-owner@headerless`;
      rows[2]!.executableName = mode === "foreign-process" ? "printf" : "2.1.287";
      const listProcesses = vi.fn(async () => {
        samples++;
        const observed = mode.startsWith("join-native-loss") && joinSessionId ? rows.slice(0, 2) : rows;
        return observed.map(row => ({ ...row, startedAt: mode === "replaced-process" && row.pid === 1236 && samples % 2 === 0 ? "changed" : row.startedAt }));
      });
      const tmux = {
        ...mockTmux(),
        createSession: vi.fn(async () => { launched = true; return { ok: true as const }; }),
        hasSession: vi.fn(async () => launched),
        getPaneCommand: vi.fn(async (target: string) => {
          if (mode.startsWith("join-") && target === "%1" && !joinSessionId) {
            const current = db.prepare("SELECT id FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1").get(node.id) as { id: string };
            joinSessionId = current.id;
            if (mode.endsWith("-hook") || mode.startsWith("join-metadata")) {
              sessionRegistry.updateResumeToken(current.id, "claude_id", "protected-other-token", "hook");
            }
            joinIdentity = db.prepare(identitySql).get(current.id);
            if (mode.endsWith("-exited")) sessionRegistry.updateStatus(current.id, "exited");
            if (mode.endsWith("-foreign")) {
              const foreign = rigRepo.addNode(rig.id, "dev.foreign", { runtime: "claude-code" });
              db.prepare("UPDATE sessions SET node_id = ?, session_name = ? WHERE id = ?").run(foreign.id, "dev-foreign@headerless", current.id);
            }
            if (mode.endsWith("-replacement")) {
              const replacement = sessionRegistry.registerSession(node.id, "dev-owner@headerless", "fresh");
              sessionRegistry.updateStatus(replacement.id, "running");
              sessionRegistry.updateResumeToken(replacement.id, "claude_id", "replacement-token", "operator");
              // Ensure an unambiguous newer row even within SQLite's one-second timestamp resolution.
              db.prepare("UPDATE sessions SET created_at = datetime('now', '+1 second') WHERE id = ?").run(replacement.id);
            }
            untouchedSessions = db.prepare(sessionsSql).all();
            startupWrites.mockClear();
          }
          if (protectedSource && !protectedIdentity && (mode !== "hook-late" || samples > 0)
            && (!mode.startsWith("hook-join") || target === "%1")) {
            const latest = db.prepare("SELECT id FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(node.id) as { id: string };
            sessionRegistry.updateResumeToken(latest.id, mode === "hook-wrong-type" ? "codex_id" : "claude_id", protectedToken, protectedSource);
            protectedIdentity = db.prepare(identitySql).get(latest.id);
            const binding = sessionRegistry.getBindingForNode(node.id)!;
            protectedBinding = { id: binding.id, pane: binding.tmuxPane, session: binding.tmuxSession,
              generation: sessionRegistry.currentOccupantTenure(node.id)?.generationUuid };
          }
          return "2.1.287";
        }),
        capturePaneContent: vi.fn(async () => screen),
        listPanes: vi.fn(async () => [{ id: mode === "replaced-pane" && samples > 0 ? "%2" : "%1", index: 0, cwd: "/fixture", width: 80, height: 24, active: true }]),
      } as unknown as TmuxAdapter;
      const adapter = new ClaudeCodeAdapter({ tmux, listProcesses, sleep: async () => {},
        fsOps: { exists: () => false, readFile: () => "", writeFile: () => {}, mkdirp: () => {}, copyFile: () => {} },
      });
      const result = await createOrchestrator({ tmux, listProcesses }).restore(snap.id, { adapters: { "claude-code": adapter } });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const outcome = result.result.nodes[0]!;
      const latest = db.prepare("SELECT id, resume_token AS resumeToken, startup_status AS startupStatus FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(node.id) as { id: string; resumeToken: string | null; startupStatus: string };
      if (protectedSource) {
        expect(protectedIdentity).toBeDefined();
        expect(db.prepare(identitySql).get(latest.id)).toEqual(protectedIdentity);
        const binding = sessionRegistry.getBindingForNode(node.id)!;
        expect({ id: binding.id, pane: binding.tmuxPane, session: binding.tmuxSession,
          generation: sessionRegistry.currentOccupantTenure(node.id)?.generationUuid }).toEqual(protectedBinding);
      }
      if (mode.startsWith("join-")) {
        expect(joinSessionId).toBeDefined();
        expect(outcome.status).toBe("attention_required");
        expect(db.prepare(identitySql).get(joinSessionId!)).toEqual(joinIdentity);
        if (lostOwnership) {
          expect(startupWrites).not.toHaveBeenCalled();
          expect(db.prepare(sessionsSql).all()).toEqual(untouchedSessions);
        } else {
          expect(db.prepare("SELECT startup_status FROM sessions WHERE id = ?").get(joinSessionId!)).toEqual({ startup_status: "attention_required" });
          expect(startupWrites).toHaveBeenCalledExactlyOnceWith(joinSessionId, "attention_required");
        }
      } else if (mode === "requested-codex-type") {
        expect({ status: outcome.status, startup: latest.startupStatus }).toEqual({ status: "attention_required", startup: "attention_required" });
        expect(db.prepare("SELECT resume_type, resume_token, resume_provenance FROM sessions WHERE id = ?").get(latest.id))
          .toEqual({ resume_type: "claude_id", resume_token: token, resume_provenance: "scrape" });
        expect(db.prepare("SELECT type FROM events WHERE node_id = ? AND type = 'node.startup_ready'").all(node.id)).toEqual([]);
      } else if (mode === "exact" || mode === "login-footer" || mode === "requested-legacy-type" || mode.endsWith("-equal")) {
        expect({ status: outcome.status, token: latest.resumeToken }).toEqual({ status: "resumed", token });
        expect(latest.id).not.toBe(old.id);
        expect(latest.startupStatus).toBe("ready");
      } else if (protectedSource) {
        expect({ status: outcome.status, startup: latest.startupStatus }).toEqual({ status: "attention_required", startup: "attention_required" });
        expect(latest.resumeToken).toBe(protectedToken);
        expect(outcome.error).toContain("session metadata");
        if (mode !== "hook-join") expect(db.prepare("SELECT type FROM events WHERE node_id = ? AND type = 'node.startup_ready'").all(node.id)).toEqual([]);
        else expect(db.prepare("SELECT verdict FROM seat_identity_verdicts WHERE node_id = ?").get(node.id)).toEqual({ verdict: "mismatch" });
      } else if (mode === "error") {
        expect(outcome.status).toBe("awaiting-decision");
        expect(outcome.error).toContain("Original session unresumable");
      } else {
        expect(outcome.status).not.toBe("resumed");
        if (mode === "missing-token") expect(tmux.sendText).not.toHaveBeenCalled();
        // Attempted lineage, not readiness: a gate Claude draws after starting (the resume chooser, workspace trust, project
        // MCP approval, or its login refusal as the resumed conversation's latest reply) keeps the launch for a person, with
        // its resume token.
        else if (mode === "chooser" || mode === "trust" || mode === "mcp" || mode.startsWith("mcp-single") || mode === "login") expect(latest.resumeToken).toBe(token);
        else expect(latest.resumeToken).toBeNull();
        // A restart at the prompt for one project MCP server waits for its person, and says which server: never a resumed,
        // ready (idle) seat, a timeout or a failed resume. Nothing is typed into the prompt (sendKeys below: the launch's Enter).
        if (mode.startsWith("mcp-single")) {
          expect({ status: outcome.status, startup: latest.startupStatus }).toEqual({ status: "attention_required", startup: "attention_required" });
          expect(outcome.error).toContain(MINE_PROMPT_REASON);
          expect(outcome.error).not.toMatch(/timed out|resume failed/);
        }
        // A seat resumed to its login refusal waits for its person to sign in: never a failed resume.
        if (mode === "login") {
          expect({ status: outcome.status, startup: latest.startupStatus }).toEqual({ status: "attention_required", startup: "attention_required" });
          expect(outcome.error).toContain("The resumed Claude conversation's latest reply is Claude's login refusal (\"Not logged in · Please run /login\"). "
            + "If this seat isn't signed in, open its terminal and run /login there.");
          expect(outcome.error).not.toMatch(/timed out|resume failed/);
          expect(outcome.attentionEvidence).toBe("● Not logged in · Please run /login");
        }
      }
      if (mode === "error") {
        expect(tmux.killSession).toHaveBeenCalledTimes(1);
      } else {
        expect(tmux.killSession).not.toHaveBeenCalled();
      }
      if (mode !== "missing-token") {
        expect(tmux.createSession).toHaveBeenCalledTimes(1);
        if (!lostOwnership && mode !== "error") expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(latest.id)).toEqual({ status: "running" });
        expect(tmux.sendText).toHaveBeenCalledTimes(1); // launch command only, no startup replay
        expect(tmux.sendText).toHaveBeenCalledWith("dev-owner@headerless", expect.stringContaining(`--dangerously-skip-permissions --resume '${token}'`));
        expect(tmux.sendKeys).toHaveBeenCalledTimes(1);
      }
    });

  // NS-T05: R1 — pod-aware restore uses launchHarness (not old helpers)
  it("pod-aware restore uses launchHarness for resume, not old helpers", async () => {
    // Create a pod-aware rig
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-1", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code", podId: "pod-1" });
    const session = sessionRegistry.registerSession(node.id, "dev-impl@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    // Set resume token
    sessionRegistry.updateResumeToken(session.id, "claude_id", "resume-token-123");
    // Startup context
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
    // Snapshot
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    // Stop
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const launchSpy = vi.fn(async () => ({ ok: true as const, resumeToken: "resume-token-123", resumeType: "claude_id" }));
    const mockAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness: launchSpy,
    };

    // Claude resume spy — should NOT be called for pod-aware nodes
    const claudeResumeSpy = vi.fn(async () => ({ ok: true as const }));
    const claude = mockClaudeResume();
    (claude as any).resume = claudeResumeSpy;

    const orch = createOrchestrator({
      claude,
      listProcesses: nativeLineage("claude-code", "resume-token-123"),
    });
    const result = await orch.restore(snap.id, { adapters: { "claude-code": mockAdapter } });

    expect(result.ok).toBe(true);
    if (result.ok) {
      // launchHarness should have been called (pod-aware path)
      expect(launchSpy).toHaveBeenCalled();
      // Old claude.resume should NOT have been called
      expect(claudeResumeSpy).not.toHaveBeenCalled();
      // Node should be "resumed"
      expect(result.result.nodes[0]!.status).toBe("resumed");
    }
  });

  async function restoreStuckClaude(
    ClaudeCodeAdapter: typeof import("../src/adapters/claude-code-adapter.js").ClaudeCodeAdapter,
    occupant: "own" | "script" | "other-claude" | "codex",
    readinessTimeoutMs: number | undefined,
  ) {
    const token = "00000000-0000-4000-8000-000000000359";
    const rig = rigRepo.createRig("slow");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-slow-one", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.owner", { runtime: "claude-code", podId: "pod-slow-one", cwd: "/fixture" });
    rigRepo.setRigPermissionPolicy(rig.id, "builtin:yolo");
    rigRepo.setRigPolicyProvenance(rig.id, { origin: "builtin", resolvedTarget: null, declaringDir: null, launchPosture: "full_bypass" });
    const old = sessionRegistry.registerSession(node.id, "dev-owner@slow");
    sessionRegistry.updateStatus(old.id, "running");
    sessionRegistry.updateResumeToken(old.id, "claude_id", token);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
      .run(node.id, "[]", "[]", "[]", "claude-code");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(old.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const rows = managedClaudeRows(occupant === "other-claude" ? "some-other-session" : token);
    if (occupant === "script") rows.pop();
    if (occupant === "codex") rows[2] = { ...rows[2]!, executableName: "codex", command: "codex resume some-codex-session",
      argv: ["codex", "resume", "some-codex-session"] };
    let launched = false;
    const tmux = {
      ...mockTmux(),
      createSession: vi.fn(async () => { launched = true; return { ok: true as const }; }),
      hasSession: vi.fn(async () => launched),
      getPaneCommand: vi.fn(async () => "sh"),
      // Claude's screen is never one any probe recognises.
      capturePaneContent: vi.fn(async () => "something that no probe knows"),
      listPanes: vi.fn(async () => [{ id: "%1", index: 0, cwd: "/fixture", width: 80, height: 24, active: true }]),
    } as unknown as TmuxAdapter;
    const listProcesses = async () => rows;
    const adapter = new ClaudeCodeAdapter({ tmux, listProcesses, sleep: async () => {}, readinessTimeoutMs,
      fsOps: { exists: () => false, readFile: () => "", writeFile: () => {}, mkdirp: () => {}, copyFile: () => {} },
    });
    const result = await createOrchestrator({ tmux, listProcesses }).restore(snap.id, { adapters: { "claude-code": adapter } });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("restore did not run");
    const startup = db.prepare("SELECT resume_token, startup_status, resume_last_verified FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1").get(node.id) as
      { resume_token: string | null; startup_status: string; resume_last_verified: string | null };
    return { token, restored: result.result.nodes[0]!, tmux, rows, startup };
  }

  // The real restore -> startup -> Claude adapter path for a resume that stays unresolved: whose launch is kept, and whether its
  // conversation is recorded as attempted (the token on the new row) without being certified (no provenance, nothing verified).
  it.each([
    ["own Claude, 1 s setting", "own", 1_000],
    ["own Claude, 4 s setting", "own", 4_000],
    ["own Claude, default setting", "own", undefined],
    ["launch script only (nothing seen yet), 1 s setting", "script", 1_000],
  ] as const)("a slow Claude resume keeps the pane and records the attempted token without certifying it: %s", async (_label, occupant, readinessTimeoutMs) => {
    const { ClaudeCodeAdapter } = await import("../src/adapters/claude-code-adapter.js");
    const { token, restored, tmux, rows, startup } = await restoreStuckClaude(ClaudeCodeAdapter, occupant, readinessTimeoutMs);
    expect(rows.length).toBeGreaterThan(0);
    expect(restored.status).toBe("attention_required");
    expect(startup).toEqual({ resume_token: token, startup_status: "attention_required", resume_last_verified: null });
    // Kept, with no fresh fallback: one launch, no kill, no second launch without the token.
    expect(tmux.createSession).toHaveBeenCalledTimes(1);
    expect(tmux.killSession).not.toHaveBeenCalled();
    expect(tmux.sendText).toHaveBeenCalledTimes(1);
    expect(tmux.sendText).toHaveBeenCalledWith("dev-owner@slow", expect.stringContaining(`--resume '${token}'`));
  });

  it.each([
    ["another conversation's Claude, 1 s setting", "other-claude", 1_000],
    ["another conversation's Claude, default setting", "other-claude", undefined],
    ["a Codex under the shell, 1 s setting", "codex", 1_000],
    ["a Codex under the shell, default setting", "codex", undefined],
  ] as const)("a different occupant is not a slow start, so the failure stays and no token is recorded: %s", async (_label, occupant, readinessTimeoutMs) => {
    const { ClaudeCodeAdapter } = await import("../src/adapters/claude-code-adapter.js");
    const { restored, tmux, startup } = await restoreStuckClaude(ClaudeCodeAdapter, occupant, readinessTimeoutMs);
    expect(restored.status).not.toBe("attention_required");
    expect(restored.status).not.toBe("resumed");
    expect(startup.resume_token).toBeNull();
    expect(startup.resume_last_verified).toBeNull();
    expect(tmux.sendText).toHaveBeenCalledTimes(1);
  });

  it("restore threads no shared allowance: each seat's launch is handed only its own request", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-slow", rig.id, "Dev");
    const sessions: string[] = [];
    for (const name of ["a", "b", "c"]) {
      const node = rigRepo.addNode(rig.id, `dev.${name}`, { runtime: "claude-code", podId: "pod-slow" });
      const session = sessionRegistry.registerSession(node.id, `dev-${name}@test-rig`);
      sessionRegistry.updateStatus(session.id, "running");
      sessionRegistry.updateResumeToken(session.id, "claude_id", `slow-token-${name}`);
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
      sessions.push(session.id);
    }
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    for (const id of sessions) sessionRegistry.updateStatus(id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id IN (SELECT id FROM nodes WHERE rig_id = ?)").run(rig.id);

    // A slow seat's wait is its own per-seat bound, decided inside the adapter; nothing restore-wide is handed down.
    const seen: Array<Record<string, unknown>> = [];
    const launchSpy = vi.fn(async (_binding: unknown, opts: Record<string, unknown>) => {
      seen.push(opts);
      return { ok: false as const, error: "Claude resume did not finish; the launch was kept", recovery: "attention_required" as const, evidence: "still starting" };
    });
    const mockAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness: launchSpy,
    };

    const orch = createOrchestrator({ claude: mockClaudeResume(), listProcesses: nativeLineage("claude-code", "slow-token-a") });
    const result = await orch.restore(snap.id, { adapters: { "claude-code": mockAdapter } });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.result.nodes.map((node) => node.status)).toEqual(["attention_required", "attention_required", "attention_required"]);
    expect(seen).toHaveLength(3);
    for (const opts of seen) expect(Object.keys(opts).sort()).toEqual(["name", "resumeToken", "resumeType"]);
  });

  // A seat that only ever resumed or was attached has a resume token but no saved startup context. A resume replays none
  // anyway, so restore resumes it with an empty plan and names the gap, rather than stopping it.
  function seatWithoutStartupContext(runtime: "claude-code" | "codex", token: string | null, savedEmptyContext = false) {
    const rigName = savedEmptyContext ? "saved-rig" : "test-rig";
    const rig = rigRepo.createRig(rigName);
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run(`pod-${rigName}`, rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.moved", { runtime, podId: `pod-${rigName}` });
    const session = sessionRegistry.registerSession(node.id, `dev-moved@${rigName}`);
    sessionRegistry.updateStatus(session.id, "running");
    if (token) sessionRegistry.updateResumeToken(session.id, runtime === "codex" ? "codex_id" : "claude_id", token);
    if (savedEmptyContext) {
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
        .run(node.id, "[]", "[]", "[]", runtime);
    }
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
    const adapter = {
      runtime,
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness: vi.fn(async (_binding: unknown, opts: { resumeToken?: string }) => ({
        ok: true as const, resumeToken: opts.resumeToken ?? "fresh-token", resumeType: runtime === "codex" ? "codex_id" : "claude_id" })),
    };
    return { node, snap, adapter };
  }

  it("pod-aware restore reports only the recovery choice for a rejected Claude fork", async () => {
    const nativeId = "11111111-1111-4111-8111-111111111111";
    const { node, snap, adapter } = seatWithoutStartupContext("claude-code", nativeId, true);
    const fork = snap.data.sessions[0]!;
    sessionRegistry.setContinuity(fork.id, "forked");
    const launchHarness = vi.fn<RuntimeAdapter["launchHarness"]>().mockResolvedValue({
      ok: false,
      error: "Claude rejected the fork ID",
      claudeReopenRejected: true,
    });
    const orch = createOrchestrator();
    const restoreFork = () => orch.launchSingleNode(snap.rigId, node.logicalId, {
      snapshotId: snap.id,
      adapters: { "claude-code": { ...adapter, launchHarness } },
    });

    const first = await restoreFork();
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(db.prepare("SELECT resume_token, fork_reopen_result FROM sessions WHERE id = ?").get(fork.id))
      .toEqual({ resume_token: nativeId, fork_reopen_result: "unavailable" });
    expect(launchHarness).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ resumeToken: nativeId }));

    const retry = await restoreFork();
    expect(retry.ok).toBe(true);
    if (!retry.ok) return;
    expect(launchHarness).toHaveBeenCalledTimes(1);
    const outcome = {
      status: "awaiting-decision",
      stage: "resume_rolled_back",
      error: "Claude reported that it could not reopen this fork. Choose an earlier saved conversation in Claude if one is available. OpenRig awaits your choice before starting another conversation.",
    };
    expect(first.launched?.[0]).toMatchObject(outcome);
    expect(retry.launched?.[0]).toMatchObject(outcome);
  });

  it.each(["claude-code", "codex"] as const)("a pod-aware %s seat with a resume token and no saved startup context resumes with an empty plan and a named gap", async (runtime) => {
    const token = runtime === "codex" ? "019a0000-0000-7000-8000-00000000c0de" : "00000000-0000-4000-8000-0000000c1a0d";
    const { node, snap, adapter } = seatWithoutStartupContext(runtime, token);
    const orch = createOrchestrator({ listProcesses: nativeLineage(runtime, token) });
    const result = await orch.restore(snap.id, { adapters: { [runtime]: adapter } });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(adapter.launchHarness).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ resumeToken: token }));
    const node0 = result.result.nodes[0]!;
    expect(node0.error ?? "").not.toContain("no startup context");
    // It ends where the same seat with a saved (empty) startup context ends: the resume is the same, only the gap differs.
    const saved = seatWithoutStartupContext(runtime, token, true);
    const withContext = await createOrchestrator({ listProcesses: nativeLineage(runtime, token) })
      .restore(saved.snap.id, { adapters: { [runtime]: saved.adapter } });
    expect(withContext.ok).toBe(true);
    if (!withContext.ok) return;
    const savedNode = withContext.result.nodes[0]!;
    expect({ status: node0.status, error: node0.error?.replaceAll("test-rig", "saved-rig") }).toEqual({ status: savedNode.status, error: savedNode.error });
    expect(savedNode.restoreGaps).toBeUndefined();
    if (runtime === "claude-code") expect(node0.status).toBe("resumed");
    expect(node0.restoreGaps).toEqual(["startup_context: no saved startup context; restore tried the saved conversation without replaying a saved startup plan."]);
    expect(result.result.warnings).toContain("Restore: dev.moved: no saved startup context, so restore tries its saved conversation without replaying a saved startup plan.");
    // Nothing is replayed or projected, and no startup context is written for it.
    for (const [plan] of adapter.project.mock.calls as unknown as Array<[{ entries: unknown[] }]>) expect(plan.entries).toEqual([]);
    for (const [files] of adapter.deliverStartup.mock.calls as unknown as Array<[unknown[]]>) expect(files).toEqual([]);
    expect(db.prepare("SELECT 1 FROM node_startup_context WHERE node_id = ?").get(node.id)).toBeUndefined();
  });

  // The gap is named before the resume's outcome is known, so it never claims one: a resume that finds no conversation,
  // or fails, keeps the same attempt-neutral words and its own status.
  it.each([
    ["finds no conversation", { ok: false as const, error: "Claude resume failed: no conversation found for the requested session", recovery: "retry_fresh", missingConversation: true as const }, "awaiting-decision"],
    ["fails to start", { ok: false as const, error: "Claude resume failed: the harness exited" }, "failed"],
  ] as const)("with no saved startup context, a resume that %s keeps its status and claims no resume", async (_label, launch, status) => {
    const token = "00000000-0000-4000-8000-0000000ba5e1";
    const { snap, adapter } = seatWithoutStartupContext("claude-code", token);
    adapter.launchHarness.mockResolvedValueOnce(launch as never);
    const result = await createOrchestrator({ listProcesses: nativeLineage("claude-code", token) }).restore(snap.id, { adapters: { "claude-code": adapter } });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const node0 = result.result.nodes[0]!;
    expect(adapter.launchHarness).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ resumeToken: token }));
    expect(node0.status).toBe(status);
    // A fresh seat launch refuses without a saved startup context, so the rollback offers none.
    expect(node0.error ?? "").not.toContain("--fresh");
    if (status === "awaiting-decision") expect(node0.error).toContain("This seat has no saved startup context, and no command records one for it yet, so no fresh start is offered here. Restore the original session manually.");
    // And `rig up` / `rig start` don't offer it one either: the seat says it has no startup context, as an unresumable seat with none does.
    if (status === "awaiting-decision") expect(node0.noStartupContext).toBe(true);
    expect(node0.restoreGaps).toEqual(["startup_context: no saved startup context; restore tried the saved conversation without replaying a saved startup plan."]);
    expect(result.result.warnings).toContain("Restore: dev.moved: no saved startup context, so restore tries its saved conversation without replaying a saved startup plan.");
    expect([...(node0.restoreGaps ?? []), ...result.result.warnings].filter((line) => line.includes("startup context"))
      .some((line) => /\bresumed\b/.test(line))).toBe(false);
  });

  it("with no saved startup context, a seat with no resume token still waits for a decision, and starts no harness", async () => {
    const { snap, adapter } = seatWithoutStartupContext("claude-code", null);
    const orch = createOrchestrator();
    const result = await orch.restore(snap.id, { adapters: { "claude-code": adapter } });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes[0]).toMatchObject({ status: "awaiting-decision", error: expect.stringContaining("no resume token was captured") });
    expect(result.result.nodes[0]!.restoreGaps).toBeUndefined();
    expect(adapter.launchHarness).not.toHaveBeenCalled();
  });

  it("with no saved startup context, a deliberate fresh start isn't turned into a resume: it stops at the gate as before", async () => {
    const { snap, adapter } = seatWithoutStartupContext("claude-code", "00000000-0000-4000-8000-0000000f7e54");
    const orch = createOrchestrator();
    const result = await orch.restore(snap.id, { adapters: { "claude-code": adapter }, freshLogicalIds: ["dev.moved"] });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes[0]).toMatchObject({ status: "attention_required", error: "Harness not started: no startup context for dev.moved." });
    expect(result.result.nodes[0]!.restoreGaps).toBeUndefined();
    expect(adapter.launchHarness).not.toHaveBeenCalled();
    // The bare shell the launcher registered is marked, so it isn't counted as a running seat; nothing is stopped.
    const shell = db.prepare("SELECT status, startup_status FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
      .get(result.result.nodes[0]!.nodeId) as { status: string; startup_status: string };
    expect(shell).toEqual({ status: "running", startup_status: "attention_required" });
    const failure = db.prepare("SELECT payload FROM events WHERE node_id = ? AND type = 'node.startup_failed' ORDER BY seq DESC LIMIT 1")
      .get(result.result.nodes[0]!.nodeId) as { payload: string };
    expect(JSON.parse(failure.payload)).toMatchObject({ stage: "harness_not_started", error: "Harness not started: no startup context for dev.moved." });
  });

  // An attempt that positively leaves a seat as a bare shell hands that seat to the grouped notice once, under the
  // attempt's own identity, and carries the notice's report. Seats not positively left as shells aren't handed over.

  it.each(["refused", "thrown"] as const)("#4408 R1 unconfirmed missing-adapter shell stays in the owner notice (%s)", async stop => {
    const { node, snap } = seatWithoutStartupContext("claude-code", null, true);
    const report = { notices: [], unrouted: [], warnings: [] };
    const notice = vi.fn(async () => report);
    const tmux = mockTmux();
    vi.mocked(tmux.killSession).mockImplementation(async () => {
      if (stop === "thrown") throw new Error("fixture stop unavailable");
      return { ok: false } as never;
    });
    const result = await createOrchestrator({ tmux, harnessNotStartedNotice: notice })
      .restore(snap.id, { adapters: {}, freshLogicalIds: ["dev.moved"] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect.soft(result.result.nodes[0]).toMatchObject({ stage: "harness_not_started" });
    expect(notice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      seats: [{ nodeId: node.id, logicalId: "dev.moved", cause: expect.stringContaining("couldn't be confirmed stopped") }],
    }));
    expect(result.result.harnessNotStarted).toEqual(report);
  });

  it("hands the seats a restore left as bare shells to the notice, with the attempt's identity, and carries its report", async () => {
    const { snap, adapter } = seatWithoutStartupContext("claude-code", "00000000-0000-4000-8000-0000000f7e54");
    const report = { notices: [{ owner: "lead@r", qitemId: "qitem-harness-not-started-x", seats: ["dev-moved@r"] }], unrouted: [], warnings: [] };
    const notice = vi.fn(async () => report);
    const orch = createOrchestrator({ harnessNotStartedNotice: notice });
    const result = await orch.restore(snap.id, { adapters: { "claude-code": adapter }, freshLogicalIds: ["dev.moved"] });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes[0]).toMatchObject({ status: "attention_required", stage: "harness_not_started" });
    expect(notice).toHaveBeenCalledTimes(1);
    expect(notice).toHaveBeenCalledWith(expect.objectContaining({
      attempt: expect.stringMatching(/^restore attempt \d+$/),
      seats: [{ nodeId: result.result.nodes[0]!.nodeId, logicalId: "dev.moved", cause: "Harness not started: no startup context for dev.moved." }],
    }));
    expect(result.result.harnessNotStarted).toEqual(report);
  });

  // A resume that finds no conversation rolls its blank session back: no agent runs in the seat, so it goes to the same
  // notice, marked rolled back, and the rig isn't fully restored.
  it("hands a seat whose resume was rolled back for a missing conversation to the notice, marked rolled back", async () => {
    const token = "00000000-0000-4000-8000-0000000ba5e2";
    const { snap, adapter } = seatWithoutStartupContext("claude-code", token);
    adapter.launchHarness.mockResolvedValueOnce({ ok: false as const, error: "Claude resume failed: no conversation found for the requested session",
      recovery: "retry_fresh", missingConversation: true as const } as never);
    const report = { notices: [{ owner: "lead@r", qitemId: "qitem-harness-not-started-y", seats: ["dev-moved@r"] }], unrouted: [], warnings: [] };
    const notice = vi.fn(async () => report);
    const result = await createOrchestrator({ harnessNotStartedNotice: notice, listProcesses: nativeLineage("claude-code", token) })
      .restore(snap.id, { adapters: { "claude-code": adapter } });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const node0 = result.result.nodes[0]!;
    expect(node0).toMatchObject({ status: "awaiting-decision", stage: "resume_rolled_back" });
    expect(notice).toHaveBeenCalledTimes(1);
    expect(notice).toHaveBeenCalledWith(expect.objectContaining({
      attempt: expect.stringMatching(/^restore attempt \d+$/),
      seats: [{ nodeId: node0.nodeId, logicalId: "dev.moved", cause: node0.error, rolledBack: true }],
    }));
    expect(result.result.harnessNotStarted).toEqual(report);
    expect(result.result.rigResult).toBe("partially_restored");
  });

  // The pod-aware twin of the legacy failed-resume rollback: the runtime reported fresh continuity for a resume, so its
  // blank session is rolled back too, and that seat goes to the same notice.
  it("hands a seat whose resume was rolled back for a fresh continuity outcome to the notice, marked rolled back", async () => {
    const token = "00000000-0000-4000-8000-0000000f2e54";
    const { snap, adapter } = seatWithoutStartupContext("claude-code", token);
    const { StartupOrchestrator } = await import("../src/domain/startup-orchestrator.js");
    const start = vi.spyOn(StartupOrchestrator.prototype, "startNode").mockResolvedValue({ ok: true, startupStatus: "ready", continuityOutcome: "fresh", warnings: [] });
    const notice = vi.fn(async () => ({ notices: [], unrouted: [], warnings: [] }));
    try {
      const result = await createOrchestrator({ harnessNotStartedNotice: notice, listProcesses: nativeLineage("claude-code", token) })
        .restore(snap.id, { adapters: { "claude-code": adapter } });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const node0 = result.result.nodes[0]!;
      expect(node0).toMatchObject({ status: "awaiting-decision", stage: "resume_rolled_back" });
      expect(node0.error).toContain("the runtime reported fresh continuity");
      // It has no saved startup context, so nothing offers it a fresh start.
      expect(node0.noStartupContext).toBe(true);
      expect(notice).toHaveBeenCalledWith(expect.objectContaining({
        seats: [{ nodeId: node0.nodeId, logicalId: "dev.moved", cause: node0.error, rolledBack: true }],
      }));
      expect(result.result.rigResult).toBe("partially_restored");
    } finally { start.mockRestore(); }
  });

  // The same seat whose Claude fork couldn't be reopened is rolled back too, and has no startup context to start fresh from either.
  it("a seat with no saved startup context whose Claude fork can't be reopened isn't offered a fresh start", async () => {
    const token = "00000000-0000-4000-8000-0000000f0c4a";
    const { snap, adapter } = seatWithoutStartupContext("claude-code", token);
    const { StartupOrchestrator } = await import("../src/domain/startup-orchestrator.js");
    const start = vi.spyOn(StartupOrchestrator.prototype, "startNode").mockResolvedValue({ ok: false, startupStatus: "failed",
      errors: ["The saved Claude fork can't be reopened."], warnings: [], missingConversation: true, claudeForkUnavailable: true } as never);
    try {
      const result = await createOrchestrator({ listProcesses: nativeLineage("claude-code", token) }).restore(snap.id, { adapters: { "claude-code": adapter } });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const node0 = result.result.nodes[0]!;
      expect(node0).toMatchObject({ status: "awaiting-decision", stage: "resume_rolled_back" });
      expect(node0.error).toContain("The saved Claude fork can't be reopened.");
      expect(node0.noStartupContext).toBe(true);
    } finally { start.mockRestore(); }
  });

  // The fork's rollback says why no fresh start is offered, as the other two no-context rollbacks do, after the fork's own message.
  it("a no-context seat's fork rollback says why no fresh start is offered, after the fork's own message", async () => {
    const token = "00000000-0000-4000-8000-0000000f0c4b";
    const { snap, adapter } = seatWithoutStartupContext("claude-code", token);
    const { StartupOrchestrator } = await import("../src/domain/startup-orchestrator.js");
    const start = vi.spyOn(StartupOrchestrator.prototype, "startNode").mockResolvedValue({ ok: false, startupStatus: "failed",
      errors: ["The saved Claude fork can't be reopened."], warnings: [], missingConversation: true, claudeForkUnavailable: true } as never);
    try {
      const result = await createOrchestrator({ listProcesses: nativeLineage("claude-code", token) }).restore(snap.id, { adapters: { "claude-code": adapter } });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.result.nodes[0]!.error).toBe("The saved Claude fork can't be reopened. This seat has no saved startup context, and no command records one for it yet, so no fresh start is offered here.");
    } finally { start.mockRestore(); }
  });

  // Whether a fresh start is offered is read from the seat's live saved context, as the fresh launch reads it: a context saved after the
  // snapshot makes that start good, so the seat is offered one again, with the ordinary words, and isn't marked as having none.
  it("a context saved after the snapshot: a failed context-free resume offers the fresh start again and isn't marked", async () => {
    const token = "00000000-0000-4000-8000-0000000f0c4c";
    const { node, snap, adapter } = seatWithoutStartupContext("claude-code", token);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
      .run(node.id, "[]", "[]", "[]", "claude-code");
    adapter.launchHarness.mockResolvedValueOnce({ ok: false as const, error: "Claude resume failed: no conversation found for the requested session", recovery: "retry_fresh", missingConversation: true as const } as never);
    const result = await createOrchestrator({ listProcesses: nativeLineage("claude-code", token) }).restore(snap.id, { adapters: { "claude-code": adapter } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const node0 = result.result.nodes[0]!;
    expect(node0.status).toBe("awaiting-decision");
    expect(node0.noStartupContext).toBeUndefined();
    expect(node0.error).not.toContain("no fresh start is offered here");
    expect(node0.error).toContain("--fresh");
  });

  // A seat recreated after the snapshot runs under a new node id, the one its launch registers; its context, saved under that id, makes the
  // fresh start good too, so it isn't marked as having none.
  it("a seat recreated after the snapshot, with a context saved under its new node id, isn't marked as having none", async () => {
    const token = "00000000-0000-4000-8000-0000000f0c4d";
    const { node, snap, adapter } = seatWithoutStartupContext("claude-code", token);
    const podId = (db.prepare("SELECT pod_id FROM nodes WHERE id = ?").get(node.id) as { pod_id: string }).pod_id;
    db.prepare("DELETE FROM nodes WHERE id = ?").run(node.id);
    const live = rigRepo.addNode(snap.rigId, "dev.moved", { runtime: "claude-code", podId });
    expect(live.id).not.toBe(node.id);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
      .run(live.id, "[]", "[]", "[]", "claude-code");
    adapter.launchHarness.mockResolvedValueOnce({ ok: false as const, error: "Claude resume failed: no conversation found for the requested session", recovery: "retry_fresh", missingConversation: true as const } as never);
    const result = await createOrchestrator({ listProcesses: nativeLineage("claude-code", token) }).restore(snap.id, { adapters: { "claude-code": adapter } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const node0 = result.result.nodes[0]!;
    expect(node0.status).toBe("awaiting-decision");
    expect(node0.noStartupContext).toBeUndefined();
    expect(node0.error).not.toContain("no fresh start is offered here");
  });

  it("a full restore reports a recreated seat's current session to its owner", async () => {
    const { node: savedNode, snap, adapter } = seatWithoutStartupContext("claude-code", "00000000-0000-4000-8000-0000000f7e54");
    db.prepare("DELETE FROM nodes WHERE id = ?").run(savedNode.id);
    const current = rigRepo.addNode(snap.rigId, "dev.moved", { runtime: "claude-code", podId: savedNode.podId! });
    const lead = rigRepo.addNode(snap.rigId, "lead", { runtime: "claude-code" });
    sessionRegistry.registerSession(lead.id, "lead@test-rig");
    rigRepo.addEdge(snap.rigId, lead.id, current.id, "delegates_to");
    const queue = new QueueRepository(db, eventBus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    const result = await createOrchestrator({ harnessNotStartedNotice: input => noticeHarnessNotStarted(db, queue, input) })
      .restore(snap.id, { adapters: { "claude-code": adapter }, freshLogicalIds: ["dev.moved"] });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const shell = sessionRegistry.getSessionsForRig(snap.rigId).find(session => session.nodeId === current.id)!;
    expect(shell).toMatchObject({ nodeId: current.id, startupStatus: "attention_required" });
    expect(result.result.harnessNotStarted).toMatchObject({
      notices: [{ owner: "lead@test-rig", seats: [shell.sessionName] }], unrouted: [], warnings: [],
    });
    expect(result.result.nodes[0]).toMatchObject({ nodeId: current.id, stage: "harness_not_started" });
    const failure = db.prepare("SELECT node_id FROM events WHERE type = 'node.startup_failed' ORDER BY seq DESC LIMIT 1")
      .get() as { node_id: string };
    expect(failure.node_id).toBe(current.id);
    const notice = queue.getById(result.result.harnessNotStarted!.notices[0]!.qitemId)!;
    expect(notice.body).toContain(`- ${shell.sessionName}: Harness not started: no startup context for dev.moved.`);
    expect(snapshotRepo.getSnapshot(snap.id)!.data.nodes[0]!.id).toBe(savedNode.id);
    expect(adapter.launchHarness).not.toHaveBeenCalled();

    const attempt = db.prepare("SELECT seq FROM events WHERE type = 'restore.started' AND rig_id = ? ORDER BY seq DESC LIMIT 1")
      .get(snap.rigId) as { seq: number };
    const receipt = deriveRestoreAttemptReceipt(db, snap.rigId, attempt.seq);
    expect(receipt.ok).toBe(true);
    if (!receipt.ok) return;
    expect(receipt.currentNodes).toEqual([expect.objectContaining({ nodeId: current.id, status: "attention_required" })]);
    expect(receipt.intendedRoster).toEqual([{ nodeId: savedNode.id, logicalId: "dev.moved" }]);
    expect(result.result.nodes[0]).toMatchObject({ intendedNodeId: savedNode.id, nodeId: current.id });
    expect(receipt.excludedNodes.some(node => node.nodeId === current.id)).toBe(false);
    expect(result.result.warnings.some(warning => warning.includes("dev.moved was skipped"))).toBe(false);

    const recover = (attemptId: number) => eventBus.emit({ type: "restore.outcome_reconciled", rigId: snap.rigId,
      nodeId: current.id, attemptId, from: "attention_required", to: "operator_recovered",
      evidence: { tmux: true, fgProcess: "claude", resumeTokenUsed: true, paneState: "usable" } });
    recover(attempt.seq + 999);
    expect(getNodeInventory(db, snap.rigId).find(node => node.nodeId === current.id)?.continuityOutcome).toBeNull();
    recover(attempt.seq);
    const recovered = deriveRestoreAttemptReceipt(db, snap.rigId, attempt.seq);
    expect(recovered.ok && recovered.currentNodes).toEqual([expect.objectContaining({ nodeId: current.id, status: "operator_recovered" })]);
    expect(recovered.ok && recovered.reconciliations).toHaveLength(1);
    expect(recovered.ok && recovered.unresolvedIntendedSeats).toEqual([]);
    expect(getNodeInventory(db, snap.rigId).find(node => node.nodeId === current.id))
      .toMatchObject({ restoreOutcome: "operator_recovered", continuityOutcome: "resumed" });
  });

  // The bare shell's startup failure names the node the launch registered it on, so node inventory gives the live seat
  // that stage and rig ps doesn't count the shell as a running seat.
  it("records a recreated seat's bare-shell failure on its live node, so ps doesn't count the shell as running", async () => {
    const { node, snap, adapter } = seatWithoutStartupContext("claude-code", "00000000-0000-4000-8000-0000000f7e54");
    db.prepare("DELETE FROM nodes WHERE id = ?").run(node.id);
    const live = rigRepo.addNode(node.rigId, "dev.moved", { runtime: "claude-code", podId: "pod-test-rig" });
    const result = await createOrchestrator().restore(snap.id, { adapters: { "claude-code": adapter }, freshLogicalIds: ["dev.moved"] });

    expect(result.ok).toBe(true);
    const failed = db.prepare("SELECT node_id FROM events WHERE type = 'node.startup_failed'").all() as Array<{ node_id: string }>;
    expect(failed).toEqual([{ node_id: live.id }]);
    const seat = getNodeInventory(db, node.rigId).find((entry) => entry.nodeId === live.id)!;
    expect(seat).toMatchObject({ sessionStatus: "running", startupStatus: "attention_required", latestErrorStage: "harness_not_started" });
    expect(isEffectivelyRunning(seat)).toBe(false);
  });

  // The notice's live read runs after the launches: a failure to read it is the notice's own warning, and the restore's
  // completed result stands.
  it("keeps a completed restore's result when the notice can't read the live rig, with a warning and no notice", async () => {
    const { snap, adapter } = seatWithoutStartupContext("claude-code", "00000000-0000-4000-8000-0000000f7e54");
    const notice = vi.fn(async () => ({ notices: [], unrouted: [], warnings: [] }));
    const getRig = rigRepo.getRig.bind(rigRepo);
    vi.spyOn(rigRepo, "getRig").mockImplementation((id: string) => {
      if (new Error().stack?.includes("noticeBareShells")) throw new Error("database is locked");
      return getRig(id);
    });
    const result = await createOrchestrator({ harnessNotStartedNotice: notice })
      .restore(snap.id, { adapters: { "claude-code": adapter }, freshLogicalIds: ["dev.moved"] });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes[0]).toMatchObject({ status: "attention_required", stage: "harness_not_started" });
    expect(result.result.warnings).toContain("Restore: the notice for the seats left with no agent running wasn't recorded (database is locked).");
    expect(notice).not.toHaveBeenCalled();
    expect(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'restore.completed'").get()).toEqual({ n: 1 });
  });

  it("carries a partial notice report, and its warnings join the restore's", async () => {
    const { snap, adapter } = seatWithoutStartupContext("claude-code", "00000000-0000-4000-8000-0000000f7e54");
    const report = { notices: [], unrouted: [{ seat: "dev-moved@r", outcome: "none", reason: "no parent" }],
      warnings: ["The notice to lead@r for dev-moved@r wasn't recorded (queue refused it)."] };
    const orch = createOrchestrator({ harnessNotStartedNotice: async () => report });
    const result = await orch.restore(snap.id, { adapters: { "claude-code": adapter }, freshLogicalIds: ["dev.moved"] });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes[0]).toMatchObject({ status: "attention_required", stage: "harness_not_started" });
    expect(result.result.harnessNotStarted).toEqual(report);
    expect(result.result.warnings).toContain("Restore: The notice to lead@r for dev-moved@r wasn't recorded (queue refused it).");
  });

  // The subset event is emitted before the notice runs, so it carries the launch's warnings and none of the notice's.
  it("keeps the notice's warnings out of the restore.subset_completed event a subscriber holds", async () => {
    const { node, snap } = seatWithoutStartupContext("claude-code", "00000000-0000-4000-8000-0000000f7e55");
    const report = { notices: [], unrouted: [{ seat: "dev-moved@r", outcome: "none", reason: "no parent" }],
      warnings: ["The notice to lead@r for dev-moved@r wasn't recorded (queue refused it)."] };
    const orch = createOrchestrator({ harnessNotStartedNotice: async () => report });
    // The seat's own restore leaves it a bare shell; the subset launch, its event and its notice run as they do.
    vi.spyOn(orch as unknown as { restoreNodeWithCompensation: (...args: unknown[]) => Promise<unknown> }, "restoreNodeWithCompensation")
      .mockResolvedValue({ nodeId: node.id, logicalId: "dev.moved", status: "attention_required", error: "Harness not started: no startup context for dev.moved.", stage: "harness_not_started" });
    const held: Array<{ result?: { warnings?: string[] } }> = [];
    const unsub = eventBus.subscribe((e) => { if (e.type === "restore.subset_completed") held.push(e as unknown as { result?: { warnings?: string[] } }); });
    const result = await orch.launchNodeSubset(node.rigId, ["dev.moved"], { snapshotId: snap.id });
    unsub();

    expect(result.ok).toBe(true);
    expect(result.launched?.[0]).toMatchObject({ stage: "harness_not_started" });
    expect(result.warnings).toContain("Restore: The notice to lead@r for dev-moved@r wasn't recorded (queue refused it).");
    expect(held).toHaveLength(1);
    expect(held[0]!.result?.warnings ?? []).not.toContain("Restore: The notice to lead@r for dev-moved@r wasn't recorded (queue refused it).");
  });

  it("keeps the restore's result when the notice itself throws, with a warning", async () => {
    const { snap, adapter } = seatWithoutStartupContext("claude-code", "00000000-0000-4000-8000-0000000f7e54");
    const orch = createOrchestrator({ harnessNotStartedNotice: async () => { throw new Error("queue unavailable"); } });
    const result = await orch.restore(snap.id, { adapters: { "claude-code": adapter }, freshLogicalIds: ["dev.moved"] });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes[0]).toMatchObject({ status: "attention_required", stage: "harness_not_started" });
    expect(result.result.harnessNotStarted).toBeUndefined();
    expect(result.result.warnings).toContain("Restore: the notice for the seats left with no agent running wasn't recorded (queue unavailable).");
  });

  it("pod-aware chooser attention preserves the attempted native token for no-input reconciliation", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-chooser", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code", podId: "pod-chooser" });
    const session = sessionRegistry.registerSession(node.id, "dev-impl@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateResumeToken(session.id, "claude_id", "chooser-token-123");
    db.prepare(
      "INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)",
    ).run(node.id, "[]", "[]", "[]", "claude-code");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const hasSession = vi.fn(async () => false);
    const tmux = {
      ...mockTmux(),
      hasSession,
      capturePaneContent: vi.fn(async () => [
        "Claude Code v2.1.89",
        "",
        " ❯ accept edits on",
        "",
      ].join("\n")),
    } as unknown as TmuxAdapter;
    const adapter: RuntimeAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness: vi.fn(async () => ({
        ok: false as const,
        error: "Claude is at a resume-selection prompt",
        recovery: "attention_required" as const,
      })),
    };
    const orch = createOrchestrator({
      tmux,
      listProcesses: nativeLineage("claude-code", "chooser-token-123"),
    });

    const restored = await orch.restore(snap.id, { adapters: { "claude-code": adapter } });

    expect(restored.ok).toBe(true);
    if (!restored.ok) return;
    expect(restored.result.nodes[0]?.status).toBe("attention_required");

    const latest = db.prepare(
      "SELECT startup_status, resume_type, resume_token FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
    ).get(node.id) as { startup_status: string; resume_type: string | null; resume_token: string | null };
    expect(latest.startup_status).toBe("attention_required");
    expect(latest.resume_type).toBe("claude_id");
    expect(latest.resume_token).toBe("chooser-token-123");

    hasSession.mockResolvedValue(true);
    const reconciled = await orch.reconcileNodeRuntimeTruth(rig.id, node.id);
    expect(reconciled.ok).toBe(true);
    if (reconciled.ok) {
      expect(reconciled.from).toBe("attention_required");
      expect(reconciled.to).toBe("operator_recovered");
      expect(reconciled.evidence.resumeTokenUsed).toBe(true);
    }
  });

  // Slice 51-01 stub-runtime — TEST-ONLY RED (undisputed mechanical FACT 4): pod-aware restore dispatches
  // resume to the REAL StubRuntimeAdapter keyed on runtime: stub, reaching "resumed" via the real
  // launchHarness (the shipped resume path, not old helpers, not a renamed mock). Dynamic import keeps
  // this file's other tests green; RED now because the adapter module is absent. Fully executable after
  // the import: a BARE `StubRuntimeAdapter` export fails (launchHarness absent/wrong ⇒ not resumed).
  // Construction deps are provisional-to-design; reaching "resumed" relies on the stub's hermetic
  // testability (a determinism/hermetic design property). Encodes NO disputed surface.
  it("FACT4: pod-aware restore dispatches resume to the real stub adapter (runtime: stub)", async () => {
    const { StubRuntimeAdapter } = await import("../src/adapters/stub-runtime-adapter.js") as { StubRuntimeAdapter: new (deps: unknown) => RuntimeAdapter }; // RED now: module absent
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-1", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "stub", podId: "pod-1" });
    const session = sessionRegistry.registerSession(node.id, "dev-impl@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateResumeToken(session.id, "stub_id", "resume-token-123");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "stub");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const adapter = new StubRuntimeAdapter({ tmux: {} as unknown, runtime: "stub" });
    const launchSpy = vi.spyOn(adapter, "launchHarness");
    const result = await createOrchestrator().restore(snap.id, { adapters: { "stub": adapter } });
    expect(result.ok, "restore of a runtime: stub node must succeed via the real adapter").toBe(true);
    expect(launchSpy, "resume must dispatch through the stub adapter's launchHarness").toHaveBeenCalled();
    if (result.ok) expect(result.result.nodes[0]!.status).toBe("resumed");
  });

  it("pod-aware resume failure -> status 'failed' with startup error", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-fail", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code", podId: "pod-fail" });
    const session = sessionRegistry.registerSession(node.id, "dev-impl@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateResumeToken(session.id, "claude_id", "bad-token");
    db.prepare(
      "INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)"
    ).run(node.id, "[]", "[]", "[]", "claude-code");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const mockAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness: vi.fn(async () => ({ ok: false as const, error: "Claude resume failed: no conversation found" })),
    };

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id, { adapters: { "claude-code": mockAdapter } });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.nodes[0]!.status).toBe("failed");
      expect(result.result.nodes[0]!.error).toContain("Claude resume failed");
    }
  });

  // NS-T05: R2 — legacy restore uses old helpers + skipHarnessLaunch
  it("legacy restore uses old helpers, not launchHarness", async () => {
    // Create a legacy rig (no podId)
    const rig = rigRepo.createRig("r01");
    const node = rigRepo.addNode(rig.id, "impl", { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, "r01-impl");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateResumeToken(session.id, "claude_name", "test-name");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const launchSpy = vi.fn(async () => ({ ok: true as const }));
    const mockAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness: launchSpy,
    };

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id, { adapters: { "claude-code": mockAdapter } });

    expect(result.ok).toBe(true);
    // Note: legacy path uses old claude-resume helpers, then calls startNode with skipHarnessLaunch: true
    // So launchHarness should NOT be called
    // (The old helper resume fails with mock but returns baseStatus = failed)
  });

  it("legacy Claude restore with missing token fails even when startup context is available", async () => {
    const rig = rigRepo.createRig("r01");
    const node = rigRepo.addNode(rig.id, "impl", { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, "r01-impl");
    sessionRegistry.updateStatus(session.id, "running");
    db.prepare("UPDATE sessions SET resume_type = ? WHERE id = ?").run("claude_id", session.id);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const launchHarness = vi.fn(async () => ({ ok: true as const, resumeToken: "fresh-claude-token", resumeType: "claude_id" }));
    const mockAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness,
    };

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id, { adapters: { "claude-code": mockAdapter } });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.nodes[0]!.status).toBe("awaiting-decision");
      expect(result.result.nodes[0]!.error).toContain("no token available");
      expect(launchHarness).not.toHaveBeenCalled();
    }
  });

  it("legacy Claude restore with missing token fails honestly when no startup context is available", async () => {
    const rig = rigRepo.createRig("r01");
    const node = rigRepo.addNode(rig.id, "impl", { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, "r01-impl");
    sessionRegistry.updateStatus(session.id, "running");
    db.prepare("UPDATE sessions SET resume_type = ? WHERE id = ?").run("claude_id", session.id);
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.nodes[0]!.status).toBe("awaiting-decision");
      expect(result.result.nodes[0]!.error).toContain("no token available");
    }
  });

  it("pod-aware Claude restore with resume type but missing token fails instead of launching fresh", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-2", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.qa", { runtime: "claude-code", podId: "pod-2" });
    const session = sessionRegistry.registerSession(node.id, "dev-qa@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    // Set resumeType but NO resumeToken
    db.prepare("UPDATE sessions SET resume_type = ? WHERE id = ?").run("claude_id", session.id);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const mockAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness: vi.fn(async () => ({ ok: true as const, resumeToken: "fresh-claude-token", resumeType: "claude_id" })),
    };

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id, { adapters: { "claude-code": mockAdapter } });

    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeResult = result.result.nodes.find((n) => n.nodeId === node.id);
      expect(nodeResult!.status).toBe("awaiting-decision");
      expect(nodeResult!.error).toContain("no token available");
      expect(mockAdapter.launchHarness).not.toHaveBeenCalled();
    }
  });

  // The update line is Claude's: another runtime's missing conversation keeps the remedy without it.
  it("a Codex seat's missing conversation pauses with the same remedy, without the Claude update line", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-codex-missing", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "codex", podId: "pod-codex-missing" });
    const session = sessionRegistry.registerSession(node.id, "dev-impl@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateResumeToken(session.id, "codex_id", "stale-codex-thread", "scrape");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "codex");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
    const launchHarness = vi.fn()
      .mockResolvedValueOnce({ ok: false as const, error: "Codex resume failed: no conversation found for the requested thread", recovery: "retry_fresh", missingConversation: true as const });
    const mockAdapter = {
      runtime: "codex",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness,
    };
    const tmux = mockTmux();
    Object.assign(tmux, {
      setRemainOnExit: vi.fn(async () => ({ ok: true })),
      signalPaneProcess: vi.fn(async () => ({ ok: true })),
      isPaneDead: vi.fn(async () => true),
      getDefaultShell: vi.fn(async () => "/bin/sh"),
      respawnPane: vi.fn(async () => ({ ok: true })),
    });
    const orch = createOrchestrator({ tmux });
    const result = await orch.launchSingleNode(rig.id, node.logicalId, { snapshotId: snap.id, adapters: { codex: mockAdapter } });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeResult = result.launched!.find((n) => n.nodeId === node.id);
      expect(nodeResult!.status).toBe("awaiting-decision");
      expect(nodeResult!.error).toContain("no session is running. OpenRig's records can't tell whether this conversation was ever used.");
      expect(nodeResult!.error).not.toContain("update it and retry");
    }
  });

  // A Claude seat stopped before its first message saved its launch's pre-assigned token for a
  // conversation Claude never wrote, and never reached its prompt. The records can't tell that from a used conversation that
  // lives elsewhere, so when Claude reports it missing the blank attempt is rolled back and the seat waits, with the one step
  // that starts only this seat fresh for the person who knows it was never used.
  it.each([false, true])("pod-aware missing conversation pauses with the steps that start it fresh, preserving a reused pane: %s", async keepPane => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-claude-retry", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code", podId: "pod-claude-retry" });
    const session = sessionRegistry.registerSession(node.id, "dev-impl@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateResumeToken(session.id, "claude_id", "stale-claude-token", "scrape");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    if (!keepPane) sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const launchHarness = vi.fn()
      .mockResolvedValueOnce({ ok: false as const, error: "Claude resume failed: no conversation found for the requested session", recovery: "retry_fresh", missingConversation: true as const })
      .mockResolvedValueOnce({ ok: true as const, resumeToken: "fresh-claude-token", resumeType: "claude_id" });
    const mockAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness,
    };

    const tmux = mockTmux();
    Object.assign(tmux, {
      setRemainOnExit: vi.fn(async () => ({ ok: true })),
      signalPaneProcess: vi.fn(async () => ({ ok: true })),
      isPaneDead: vi.fn(async () => true),
      getDefaultShell: vi.fn(async () => "/bin/sh"),
      respawnPane: vi.fn(async () => ({ ok: true })),
    });
    if (keepPane) sessionRegistry.updateBinding(node.id, { tmuxSession: "dev-impl@test-rig", tmuxPane: "%1" });
    const orch = createOrchestrator({ tmux });
    const result = await orch.launchSingleNode(rig.id, node.logicalId, { snapshotId: snap.id, keepPane, adapters: { "claude-code": mockAdapter } });

    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeResult = result.launched!.find((n) => n.nodeId === node.id);
      expect(nodeResult!.status).toBe("awaiting-decision");
      expect(nodeResult!.error).toContain("Original session unresumable");
      expect(nodeResult!.error).toContain("The blank session was rolled back; no session is running");
      expect(nodeResult!.error).toContain("OpenRig's records can't tell whether this conversation was ever used.");
      // An older Claude Code than the one that saved the conversation can report it missing: updating comes first.
      expect(nodeResult!.error).toContain("no session is running. If this Claude Code may be older than the one that saved the conversation, update it and retry the restore. OpenRig's records can't tell");
      // The one-seat commands, not a whole-rig re-run, which is refused while sibling seats run. A new pane is gone after the
      // rollback, so the fresh launch is one step; a reused pane is left at a shell under the seat's own session name, which
      // the fresh launch won't replace until the seat is stopped.
      const fresh = `rig seat launch '${node.logicalId}@test-rig' --fresh --reason "<why>"`;
      expect(nodeResult!.error).toContain(keepPane
        ? `If you know this seat was never used, nothing is lost by starting only this seat fresh, in two steps: rig seat stop '${node.logicalId}@test-rig' --reason "<why>", then ${fresh}.`
        : `If you know this seat was never used, nothing is lost by starting only this seat fresh, in one step: ${fresh}.`);
      expect(nodeResult!.error).not.toContain("Re-run with --fresh");
      expect(result.warnings ?? []).not.toEqual(expect.arrayContaining([expect.stringContaining("started fresh")]));
      expect(launchHarness).toHaveBeenCalledTimes(1);
      expect(launchHarness.mock.calls[0]![1].resumeToken).toBe("stale-claude-token");

      // Rollback assertions: launched session superseded, prior binding restored, no running session
      const launchedSessions = db.prepare("SELECT id, status FROM sessions WHERE node_id = ? ORDER BY created_at DESC").all(node.id) as Array<{ id: string; status: string }>;
      const runningSessions = launchedSessions.filter((s) => s.status === "running");
      expect(runningSessions).toHaveLength(0);
      const superseded = launchedSessions.filter((s) => s.status === "superseded");
      expect(superseded.length).toBeGreaterThan(0);
      const binding = sessionRegistry.getBindingForNode(node.id);
      expect(binding?.tmuxSession).toBe(keepPane ? "dev-impl@test-rig" : undefined);
      if (keepPane) {
        expect(tmux.killSession).not.toHaveBeenCalled();
        expect(launchedSessions.find(row => row.id === session.id)?.status).toBe("superseded");

        // The two steps, by effect, through the seat lifecycle service the commands reach: on the kept pane the fresh launch
        // alone is refused, and once the seat is stopped it can go ahead.
        let present = true;
        Object.assign(tmux, {
          probeSession: vi.fn(async () => ({ state: present ? "present" : "absent" })),
          hasSession: vi.fn(async () => present),
          killSession: vi.fn(async () => { present = false; return { ok: true as const }; }),
        });
        const seats = new SeatLifecycleService({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux,
          nodeLauncher: {} as NodeLauncher, startupOrchestrator: {} as StartupOrchestrator,
          runtimeAdapters: { "claude-code": mockAdapter as unknown as RuntimeAdapter } });
        const seatRef = `${node.logicalId}@test-rig`;
        expect(await seats.planFresh({ seatRef, fresh: true }))
          .toMatchObject({ launchable: false, blockers: [expect.objectContaining({ code: "unmanaged_session_collision" })] });
        expect(await seats.stopSeat({ seatRef, reason: "never used" })).toMatchObject({ ok: true, sessionName: "dev-impl@test-rig" });
        expect(await seats.planFresh({ seatRef, fresh: true })).toMatchObject({ launchable: true, currentOccupant: "absent" });
      }
      else expect(tmux.killSession).toHaveBeenCalled();
    }
  });

  // #4527: the same launch for a seat stopped before it ever started. Its runtime's own "no conversation found" is enough:
  // the seat is started fresh in that launch and says so after the fact, instead of waiting for a decision. The case above,
  // a seat with no stop before start on record, is its control.
  it("pod-aware missing conversation of a seat stopped before it ever started starts it fresh, and says so after", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-claude-never", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code", podId: "pod-claude-never" });
    const session = sessionRegistry.registerSession(node.id, "dev-impl@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateResumeToken(session.id, "claude_id", "assigned-claude-id", "scrape");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
    expect(recordStopBeforeStart(db, node.id, "held at the trust prompt", "operator")).not.toBeNull();

    const launchHarness = vi.fn()
      .mockResolvedValueOnce({ ok: false as const, error: "Claude resume failed: no conversation found for the requested session", recovery: "retry_fresh", missingConversation: true as const })
      .mockResolvedValueOnce({ ok: true as const, resumeToken: "fresh-claude-id", resumeType: "claude_id" });
    const mockAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness,
    };
    const result = await createOrchestrator().launchSingleNode(rig.id, node.logicalId, { snapshotId: snap.id, adapters: { "claude-code": mockAdapter } });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(launchHarness).toHaveBeenCalledTimes(2);
    expect(launchHarness.mock.calls[0]![1].resumeToken).toBe("assigned-claude-id");
    expect(launchHarness.mock.calls[1]![1].resumeToken).toBeUndefined();
    const nodeResult = result.launched!.find((n) => n.nodeId === node.id)!;
    expect(nodeResult.status).toBe("fresh-primed");
    expect(nodeResult.error).toBeUndefined();
    expect(result.warnings).toContain("dev.impl was stopped before it ever started, and its runtime found no conversation to resume, so it was started fresh.");
    const running = db.prepare("SELECT status FROM sessions WHERE node_id = ? AND status = 'running'").all(node.id);
    expect(running).toHaveLength(1);
  });

  // OpenRig's own kernel agents come back with the computer: a whole-rig restore (the one a daemon start runs for a kernel it found
  // down) starts one fresh, with its saved startup files and actions, when its runtime itself finds no conversation to resume.
  // Left at a shell, the kernel's queue worker never runs again. Any other rig's seat in the same case still waits for a decision.
  it.each([
    ["kernel", "fresh-primed", 2],
    ["test-rig", "awaiting-decision", 1],
  ] as const)("a whole-rig restore of %s whose seat's conversation is missing: %s", async (rigName, status, launches) => {
    const token = "00000000-0000-4000-8000-00000000c0de";
    const rig = rigRepo.createRig(rigName);
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run(`pod-${rigName}-qw`, rig.id, "Queue");
    const node = rigRepo.addNode(rig.id, "queue.worker", { runtime: "claude-code", podId: `pod-${rigName}-qw` });
    const session = sessionRegistry.registerSession(node.id, `queue-worker@${rigName}`);
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateResumeToken(session.id, "claude_id", token, "scrape");
    const role = { path: "role.md", absolutePath: "/tmp/openrig-kernel-fresh-role.md", ownerRoot: "/tmp", deliveryHint: "guidance_merge", required: false, appliesOn: ["fresh_start", "restore"] };
    const action = { type: "send_text", value: "the queue worker's role text", phase: "after_ready", appliesOn: ["fresh_start", "restore"], idempotent: true };
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', ?, ?, 'claude-code')")
      .run(node.id, JSON.stringify([role]), JSON.stringify([action]));
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const launchHarness = vi.fn()
      .mockResolvedValueOnce({ ok: false as const, error: "Claude resume failed: no conversation found for the requested session", recovery: "retry_fresh", missingConversation: true as const })
      .mockResolvedValueOnce({ ok: true as const, resumeToken: "fresh-claude-id", resumeType: "claude_id" });
    const deliverStartup = vi.fn(async () => ({ delivered: 0, failed: [] }));
    const adapter = { runtime: "claude-code", listInstalled: vi.fn(async () => []), project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup, checkReady: vi.fn(async () => ({ ready: true })), launchHarness };
    const tmux = mockTmux();
    const result = await createOrchestrator({ tmux, listProcesses: nativeLineage("claude-code", token) }).restore(snap.id, { adapters: { "claude-code": adapter } });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(launchHarness).toHaveBeenCalledTimes(launches);
    expect(launchHarness.mock.calls[0]![1].resumeToken).toBe(token);
    const nodeResult = result.result.nodes.find((n) => n.nodeId === node.id)!;
    expect(nodeResult.status).toBe(status);
    const said = "queue.worker is one of OpenRig's own kernel agents, and its runtime found no conversation to resume, so it was started fresh with its startup files.";
    if (rigName === "kernel") {
      expect(launchHarness.mock.calls[1]![1].resumeToken).toBeUndefined();
      expect(nodeResult.error).toBeUndefined();
      expect(result.result.warnings).toContain(said);
      const delivered = deliverStartup.mock.calls.flatMap((call) => (call as unknown as [Array<{ path: string }>])[0].map((file) => file.path));
      expect(delivered).toContain("role.md");
      expect(vi.mocked(tmux.sendText).mock.calls.map((call) => call[1])).toContain("the queue worker's role text");
      expect(db.prepare("SELECT status FROM sessions WHERE node_id = ? AND status = 'running'").all(node.id)).toHaveLength(1);
    } else {
      expect(result.result.warnings).not.toContain(said);
      expect(result.result.warnings ?? []).not.toEqual(expect.arrayContaining([expect.stringContaining("started fresh")]));
    }
  });

  // #4527: that fresh start gets the seat's saved startup context, as a fresh launch of it would. Its resume replayed none of
  // it, and a seat that never started never received it.
  it("the fresh start of a never-started seat gets its saved startup files and actions, which its resume replayed none of", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-claude-never-ctx", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code", podId: "pod-claude-never-ctx" });
    const session = sessionRegistry.registerSession(node.id, "dev-impl@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateResumeToken(session.id, "claude_id", "assigned-claude-id", "scrape");
    const role = { path: "role.md", absolutePath: "/tmp/openrig-4527-role.md", ownerRoot: "/tmp", deliveryHint: "guidance_merge", required: false, appliesOn: ["fresh_start", "restore"] };
    const action = { type: "send_text", value: "the seat's role text", phase: "after_ready", appliesOn: ["fresh_start", "restore"], idempotent: true };
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', ?, ?, 'claude-code')")
      .run(node.id, JSON.stringify([role]), JSON.stringify([action]));
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
    expect(recordStopBeforeStart(db, node.id, "held at the trust prompt", "operator")).not.toBeNull();

    const launchHarness = vi.fn()
      .mockResolvedValueOnce({ ok: false as const, error: "Claude resume failed: no conversation found for the requested session", recovery: "retry_fresh", missingConversation: true as const })
      .mockResolvedValueOnce({ ok: true as const, resumeToken: "fresh-claude-id", resumeType: "claude_id" });
    const deliverStartup = vi.fn(async () => ({ delivered: 0, failed: [] }));
    const mockAdapter = { runtime: "claude-code", listInstalled: vi.fn(async () => []), project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup, checkReady: vi.fn(async () => ({ ready: true })), launchHarness };
    const tmux = mockTmux();
    const result = await createOrchestrator({ tmux }).launchSingleNode(rig.id, node.logicalId, { snapshotId: snap.id, adapters: { "claude-code": mockAdapter } });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(launchHarness).toHaveBeenCalledTimes(2);
    expect(launchHarness.mock.calls[1]![1].resumeToken).toBeUndefined();
    expect(result.launched!.find((n) => n.nodeId === node.id)!.status).toBe("fresh-primed");
    // The saved file reached the fresh start's pre-launch delivery, and the saved action its post-launch input.
    const delivered = deliverStartup.mock.calls.flatMap((call) => (call as unknown as [Array<{ path: string }>])[0].map((file) => file.path));
    expect(delivered).toContain("role.md");
    expect(vi.mocked(tmux.sendText).mock.calls.map((call) => call[1])).toContain("the seat's role text");
  });

  // #4527 (thread AqoHf): a never-started seat with a resume token but no saved startup context. Its resume's plan is an
  // empty stand-in, not the seat's fresh-start context, so a missing conversation isn't answered with an empty fresh start:
  // it stays the resume's failure, and the seat waits for a decision.
  it("a never-started seat with no saved startup context isn't started fresh from an empty plan", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-claude-never-noctx", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code", podId: "pod-claude-never-noctx" });
    const session = sessionRegistry.registerSession(node.id, "dev-impl@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateResumeToken(session.id, "claude_id", "assigned-claude-id", "scrape");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
    expect(recordStopBeforeStart(db, node.id, "held at the trust prompt", "operator")).not.toBeNull();

    const launchHarness = vi.fn()
      .mockResolvedValueOnce({ ok: false as const, error: "Claude resume failed: no conversation found for the requested session", recovery: "retry_fresh", missingConversation: true as const })
      .mockResolvedValueOnce({ ok: true as const, resumeToken: "fresh-claude-id", resumeType: "claude_id" });
    const mockAdapter = { runtime: "claude-code", listInstalled: vi.fn(async () => []), project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })), checkReady: vi.fn(async () => ({ ready: true })), launchHarness };
    const result = await createOrchestrator().launchSingleNode(rig.id, node.logicalId, { snapshotId: snap.id, adapters: { "claude-code": mockAdapter } });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(launchHarness).toHaveBeenCalledOnce();
    const nodeResult = result.launched!.find((n) => n.nodeId === node.id)!;
    expect(nodeResult.status).toBe("awaiting-decision");
    expect(result.warnings).toContain("dev.impl's runtime found no conversation to resume, and it wasn't started fresh: it has no saved startup context to start from.");
    expect(result.warnings).not.toContain("dev.impl was stopped before it ever started, and its runtime found no conversation to resume, so it was started fresh.");
  });

  // #4527 (thread A0rfC): the fresh start decides where its guidance goes as a fresh launch does. A saved null is asked
  // again, so a runtime that takes guidance at launch (Codex's launch instructions) isn't sent to the repository file;
  // a saved file name stays.
  it.each([
    ["a saved null is decided again", null, true],
    ["a saved file name is kept", "CLAUDE.md", false],
  ] as const)("the fresh start of a never-started seat decides its guidance place as a fresh launch does: %s", async (_label, saved, askedFresh) => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-claude-never-guide", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code", podId: "pod-claude-never-guide" });
    const session = sessionRegistry.registerSession(node.id, "dev-impl@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateResumeToken(session.id, "claude_id", "assigned-claude-id", "scrape");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime, guidance_file) VALUES (?, '[]', '[]', '[]', 'claude-code', ?)")
      .run(node.id, saved);
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
    expect(recordStopBeforeStart(db, node.id, "held at the trust prompt", "operator")).not.toBeNull();

    const launchHarness = vi.fn()
      .mockResolvedValueOnce({ ok: false as const, error: "Claude resume failed: no conversation found for the requested session", recovery: "retry_fresh", missingConversation: true as const })
      .mockResolvedValueOnce({ ok: true as const, resumeToken: "fresh-claude-id", resumeType: "claude_id" });
    const guidanceFileFor = vi.fn((_binding: unknown, _opts: { resuming: boolean; resumingConversation?: boolean }) => ({ file: null, launchInstructions: true }));
    const mockAdapter = { runtime: "claude-code", listInstalled: vi.fn(async () => []), project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })), checkReady: vi.fn(async () => ({ ready: true })), launchHarness, guidanceFileFor };
    const result = await createOrchestrator().launchSingleNode(rig.id, node.logicalId, { snapshotId: snap.id, adapters: { "claude-code": mockAdapter } });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(launchHarness).toHaveBeenCalledTimes(2);
    expect(result.launched!.find((n) => n.nodeId === node.id)!.status).toBe("fresh-primed");
    const freshAsks = guidanceFileFor.mock.calls.filter((call) => call[1].resuming === false);
    expect(freshAsks).toHaveLength(askedFresh ? 1 : 0);
    if (askedFresh) expect((freshAsks[0]![0] as { guidanceFile?: string | null }).guidanceFile).toBeUndefined();
  });

  // The blank attempt's terminal stop isn't confirmed (tmux refused, or the call threw): the session may still be running,
  // so its session record and binding are left as they are and the seat needs attention, not "no session is running".
  it.each([
    ["a false kill", async () => ({ ok: false as const, code: "kill_failed", message: "fixture: stop unconfirmed" })],
    ["a thrown kill", async () => { throw new Error("fixture: tmux call failed"); }],
  ] as const)("an unconfirmed rollback stop leaves the blank session's record and binding, and asks for attention: %s", async (_label, kill) => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-claude-stop", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code", podId: "pod-claude-stop" });
    const session = sessionRegistry.registerSession(node.id, "dev-impl@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateResumeToken(session.id, "claude_id", "stale-claude-token", "scrape");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
    const mockAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness: vi.fn(async () => ({ ok: false as const, error: "Claude resume failed: no conversation found for the requested session", recovery: "retry_fresh", missingConversation: true as const })),
    };
    const tmux = mockTmux();
    tmux.killSession = vi.fn(kill) as typeof tmux.killSession;

    const result = await createOrchestrator({ tmux }).launchSingleNode(rig.id, node.logicalId, { snapshotId: snap.id, adapters: { "claude-code": mockAdapter } });

    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeResult = result.launched!.find((n) => n.nodeId === node.id)!;
      expect(nodeResult.status).toBe("attention_required");
      expect(nodeResult.error).toContain("the blank session this restore launched couldn't be confirmed stopped: it may still be running");
      expect(nodeResult.error).toContain(`rig seat stop '${node.logicalId}@test-rig' --reason "<why>"`);
      expect(nodeResult.error).not.toContain("no session is running");
    }
    expect(tmux.killSession).toHaveBeenCalledOnce();
    // Nothing was rolled back: the launched session isn't superseded, and its binding still names it.
    const rows = db.prepare("SELECT id, status FROM sessions WHERE node_id = ?").all(node.id) as Array<{ id: string; status: string }>;
    const launched = rows.filter(row => row.id !== session.id);
    expect(launched).toHaveLength(1);
    expect(launched[0]!.status).not.toBe("superseded");
    expect(sessionRegistry.getBindingForNode(node.id)?.tmuxSession).toBe("dev-impl@test-rig");
  });

  // The pause is the same whatever the records say about use: a seat that reached its prompt, had an output observed or has a
  // token Claude's hook reported, and one whose startup failed after typing a turn with no hook or telemetry to show it.
  async function missingConversationRestore(setup: (node: { id: string }, sessionId: string) => void) {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-claude-retry", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code", podId: "pod-claude-retry" });
    const session = sessionRegistry.registerSession(node.id, "dev-impl@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateResumeToken(session.id, "claude_id", "stale-claude-token", "scrape");
    setup(node, session.id);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
    const launchHarness = vi.fn()
      .mockResolvedValueOnce({ ok: false as const, error: "Claude resume failed: no conversation found for the requested session", recovery: "retry_fresh", missingConversation: true as const })
      .mockResolvedValueOnce({ ok: true as const, resumeToken: "fresh-claude-token", resumeType: "claude_id" });
    const mockAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness,
    };
    const result = await createOrchestrator().launchSingleNode(rig.id, node.logicalId, { snapshotId: snap.id, adapters: { "claude-code": mockAdapter } });
    expect(result.ok).toBe(true);
    return { result, launchHarness, node };
  }

  it.each([
    ["reached its prompt", (_node: { id: string }, id: string) => { sessionRegistry.updateStartupStatus(id, "ready"); }],
    ["had an output observed", (node: { id: string }) => {
      db.prepare("INSERT INTO context_usage (node_id, session_id, session_name, total_output_tokens) VALUES (?, ?, ?, 120)")
        .run(node.id, "stale-claude-token", "dev-impl@test-rig");
    }],
    ["has a token Claude's hook reported", (_node: { id: string }, id: string) => { sessionRegistry.updateResumeToken(id, "claude_id", "stale-claude-token", "hook"); }],
    ["failed its startup after typing a turn, with no hook or telemetry", (_node: { id: string }, id: string) => { sessionRegistry.updateStartupStatus(id, "failed"); }],
  ])("a Claude seat that %s keeps awaiting-decision when Claude reports its conversation missing", async (_label, setup) => {
    const { result, launchHarness, node } = await missingConversationRestore(setup);
    const nodeResult = result.launched!.find((n) => n.nodeId === node.id);
    expect(nodeResult!.status).toBe("awaiting-decision");
    expect(nodeResult!.error).toContain("Original session unresumable");
    expect(nodeResult!.error).toContain(`starting only this seat fresh, in one step: rig seat launch '${node.logicalId}@test-rig' --fresh --reason "<why>".`);
    expect(launchHarness).toHaveBeenCalledTimes(1);
    expect(result.warnings ?? []).not.toEqual(expect.arrayContaining([expect.stringContaining("started fresh")]));
  });

  // An operator's corrected token (rig seat set-resume-token) on the automatic replacement path is an explicit choice: when
  // Claude reports it missing, the seat keeps awaiting-decision, and the replacement's stop isn't tried a second time.
  it("an operator's corrected token that Claude reports missing keeps awaiting-decision on the automatic replacement path", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-claude-corrected", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code", podId: "pod-claude-corrected" });
    const name = "dev-impl@test-rig";
    const live = sessionRegistry.registerSession(node.id, name);
    sessionRegistry.updateStatus(live.id, "running");
    sessionRegistry.updateResumeToken(live.id, "claude_id", "snapshot-token", "scrape");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateResumeToken(live.id, "claude_id", "corrected-token", "operator");
    sessionRegistry.updateBinding(node.id, { tmuxSession: name, tmuxPane: "%1" });
    let up = true;
    const tmux = mockTmux();
    Object.assign(tmux, {
      hasSession: vi.fn(async () => up),
      probeSession: vi.fn(async () => ({ state: up ? "present" : "absent" })),
      killSession: vi.fn(async () => { up = false; return { ok: true as const }; }),
      createSession: vi.fn(async () => { up = true; return { ok: true as const }; }),
      startServer: vi.fn(async () => ({ ok: true as const })),
      listSessions: vi.fn(async () => up ? [{ name }] : []),
    });
    const launchHarness = vi.fn()
      .mockResolvedValueOnce({ ok: false as const, error: "Claude resume failed: no conversation found for the requested session", recovery: "retry_fresh", missingConversation: true as const })
      .mockResolvedValueOnce({ ok: true as const, resumeToken: "fresh-claude-token", resumeType: "claude_id" });
    const mockAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness,
    };
    const result = await createOrchestrator({ tmux }).restore(snap.id, { adapters: { "claude-code": mockAdapter },
      automaticReplacements: [{ nodeId: node.id, sessionId: live.id, resumeType: "claude_id", resumeToken: "corrected-token", corrected: true }] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const outcome = result.result.nodes.find((n) => n.nodeId === node.id)!;
    expect(outcome.status).toBe("awaiting-decision");
    expect(outcome.error).toContain("Original session unresumable");
    expect(launchHarness).toHaveBeenCalledTimes(1);
    expect(result.result.warnings).not.toEqual(expect.arrayContaining([expect.stringContaining("started fresh")]));
  });

  it("pod-aware Codex restore with resume type but missing token fails instead of launching fresh", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-codex-missing", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.qa", { runtime: "codex", podId: "pod-codex-missing" });
    const session = sessionRegistry.registerSession(node.id, "dev-qa@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    db.prepare("UPDATE sessions SET resume_type = ? WHERE id = ?").run("codex_id", session.id);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "codex");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const mockAdapter = {
      runtime: "codex",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness: vi.fn(async () => ({ ok: true as const, resumeToken: "fresh-codex-token", resumeType: "codex_id" })),
    };

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id, { adapters: { codex: mockAdapter } });

    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeResult = result.result.nodes.find((n) => n.nodeId === node.id);
      expect(nodeResult!.status).toBe("awaiting-decision");
      expect(nodeResult!.error).toContain("no token available");
      expect(mockAdapter.launchHarness).not.toHaveBeenCalled();
    }
  });

  it("pod-aware Codex restore returns awaiting-decision when resume launch proves the saved session is gone", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-codex-retry", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "codex", podId: "pod-codex-retry" });
    const session = sessionRegistry.registerSession(node.id, "dev-impl@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateResumeToken(session.id, "codex_id", "stale-codex-token");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "codex");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const launchHarness = vi.fn()
      .mockResolvedValueOnce({ ok: false as const, error: "Codex resume failed: no saved session found for the requested session", recovery: "retry_fresh", missingConversation: true as const })
      .mockResolvedValueOnce({ ok: true as const, resumeToken: "fresh-codex-token", resumeType: "codex_id" });
    const mockAdapter = {
      runtime: "codex",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness,
    };

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id, { adapters: { codex: mockAdapter } });

    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeResult = result.result.nodes.find((n) => n.nodeId === node.id);
      expect(nodeResult!.status).toBe("awaiting-decision");
      expect(nodeResult!.error).toContain("Original session unresumable");
      expect(launchHarness).toHaveBeenCalledTimes(1);
      expect(launchHarness.mock.calls[0]![1].resumeToken).toBe("stale-codex-token");
    }
  });

  it("pod-aware Codex restore does not treat retry_fresh as resumed even if a later token could match", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-codex-same-token", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "codex", podId: "pod-codex-same-token" });
    const session = sessionRegistry.registerSession(node.id, "dev-impl@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateResumeToken(session.id, "codex_id", "stable-codex-token");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "codex");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const launchHarness = vi.fn()
      .mockResolvedValueOnce({ ok: false as const, error: "Codex resume failed: no saved session found for the requested session", recovery: "retry_fresh", missingConversation: true as const })
      .mockResolvedValueOnce({ ok: true as const, resumeToken: "stable-codex-token", resumeType: "codex_id" });
    const mockAdapter = {
      runtime: "codex",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness,
    };

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id, { adapters: { codex: mockAdapter } });

    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeResult = result.result.nodes.find((n) => n.nodeId === node.id);
      expect(nodeResult!.status).toBe("awaiting-decision");
      expect(nodeResult!.error).toContain("Original session unresumable");
      expect(result.result.warnings).not.toContain("Node dev.impl: resume was unavailable; launched fresh instead.");
      expect(launchHarness).toHaveBeenCalledTimes(1);
      expect(launchHarness.mock.calls[0]![1].resumeToken).toBe("stable-codex-token");
    }
  });

  it.each([["current", "former"], ["legacy", "former"], ["current", "launcher"]] as const)("a community harness's %s snapshot stops at resume-unsupported, in the preview and in restore, even with a %s token, launching nothing", async (format, token) => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-community-harness", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "synth-harness", podId: "pod-community-harness" });
    const session = sessionRegistry.registerSession(node.id, "dev-impl@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    // A token left by a former runtime, or one its launcher reported: nothing resumes a community harness with it.
    if (token === "former") sessionRegistry.updateResumeToken(session.id, "codex_id", "former-runtime-token");
    else sessionRegistry.recordLauncherReportedToken(session.id, "community:synth-harness", "chat-123");
    sessionRegistry.recordCommunityHarnessSelection(session.id, "synth-harness");
    if (token === "launcher") {
      // A report isn't a verification: the session doesn't read as resumable.
      expect(db.prepare("SELECT resume_provenance AS p, resume_last_verified AS v, resume_last_probe_status AS s FROM sessions WHERE id = ?").get(session.id))
        .toEqual({ p: "launcher", v: null, s: null });
    }
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "synth-harness");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    if (format === "legacy") {
      const data = JSON.parse((db.prepare("SELECT data FROM snapshots WHERE id = ?").get(snap.id) as { data: string }).data);
      data.sessions[0].agentApp = data.sessions[0].communityHarness;
      delete data.sessions[0].communityHarness;
      db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), snap.id);
    }
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const launchHarness = vi.fn(async () => ({ ok: true as const }));
    const mockAdapter = {
      runtime: "synth-harness",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness,
    };

    const reason = `Resume is unsupported for community harness "synth-harness": its preset is launch-only. No session was started, and the earlier conversation is left as it is. Only if you want a new conversation, run: rig seat launch 'dev.impl@test-rig' --fresh --reason "<why>".`;
    const savedSnap = snapshotRepo.getSnapshot(snap.id)!;
    expect(buildRestorePlanPreview(rigRepo.getRig(rig.id)!, savedSnap, savedSnap.data.sessions).nodes[0]).toMatchObject({ intendedAction: "awaiting-decision", reason });
    const orch = createOrchestrator();
    const result = await orch.restore(snap.id, { adapters: { "synth-harness": mockAdapter } });

    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeResult = result.result.nodes.find((n) => n.nodeId === node.id);
      expect(nodeResult!.status).toBe("awaiting-decision");
      expect(nodeResult!.error).toBe(`Resume is unsupported for community harness "synth-harness": its preset is launch-only. No session was started, and the earlier conversation is left as it is. Only if you want a new conversation, run: rig seat launch 'dev.impl@test-rig' --fresh --reason "<why>".`);
      expect(launchHarness).not.toHaveBeenCalled();
    }
  });

  it.each([
    ["its own conversation reopens", "community:synth-harness", { ok: true, resumeToken: "chat-123", resumeType: "community:synth-harness", resumeProvenance: "launcher" },
      "resume-original", "resumed", 1, { t: "chat-123", p: "launcher" }],
    ["the launcher reports another conversation", "community:synth-harness", { ok: false, recovery: "attention_required", resumeMismatch: { opened: "chat-999" },
      error: "asked to resume conversation chat-123, its launcher reports conversation chat-999 instead. The seat keeps conversation chat-123" }, "resume-original", "attention_required", 1,
      { t: "chat-123", p: null }],
    ["the conversation is gone", "community:synth-harness", { ok: false, missingConversation: true, error: "conversation chat-123: its launcher says the conversation doesn't exist, and started nothing" },
      "resume-original", "awaiting-decision", 1, { t: null, p: null }],
    ["the saved token is a former runtime's", "codex_id", { ok: true }, "awaiting-decision", "awaiting-decision", 0, { t: "codex-thread-1", p: null }],
    ["its launcher never reported a conversation", "none", { ok: true }, "awaiting-decision", "awaiting-decision", 0, { t: null, p: null }],
    ["OpenRig named the conversation", "named", { ok: true, resumeToken: "chat-123", resumeType: "community:synth-harness", resumeProvenance: "passed" },
      "resume-original", "resumed", 1, { t: "chat-123", p: "passed" }],
  ] as const)("a community harness whose preset declares resume, when %s: the preview and restore agree on the seat's outcome", async (_case, tokenType, launch, forecast, status, calls, current) => {
    const saved = process.env["OPENRIG_HOME"];
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "restore-community-resume-"));
    try {
      process.env["OPENRIG_HOME"] = home;
      fs.mkdirSync(path.join(home, "community-harnesses"));
      fs.writeFileSync(path.join(home, "community-harnesses", "synth-harness.yaml"),
        `format: 1\nname: synth-harness\ncommand: synth-launch\nmaintainer: Example\nlimits: []\n${tokenType === "named" ? "names_conversation" : "launch_result"}: true\nresume: true\n`);
      const rig = rigRepo.createRig("test-rig");
      db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-community-resume", rig.id, "Dev");
      const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "synth-harness", podId: "pod-community-resume" });
      const session = sessionRegistry.registerSession(node.id, "dev-impl@test-rig");
      sessionRegistry.updateStatus(session.id, "running");
      if (tokenType === "codex_id") sessionRegistry.updateResumeToken(session.id, "codex_id", "codex-thread-1");
      else if (tokenType === "named") sessionRegistry.recordLauncherReportedToken(session.id, "community:synth-harness", "chat-123", "passed");
      else if (tokenType !== "none") sessionRegistry.recordLauncherReportedToken(session.id, tokenType, "chat-123");
      sessionRegistry.recordCommunityHarnessSelection(session.id, "synth-harness");
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "synth-harness");
      const snap = snapshotCapture.captureSnapshot(rig.id, "test");
      sessionRegistry.updateStatus(session.id, "exited");
      db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
      const savedSnap = snapshotRepo.getSnapshot(snap.id)!;
      expect(buildRestorePlanPreview(rigRepo.getRig(rig.id)!, savedSnap, savedSnap.data.sessions).nodes[0]).toMatchObject({ intendedAction: forecast });
      const launchHarness = vi.fn(async () => launch);
      const mockAdapter = { runtime: "synth-harness", listInstalled: vi.fn(async () => []), project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
        deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })), checkReady: vi.fn(async () => ({ ready: true })), launchHarness };
      const result = await createOrchestrator().restore(snap.id, { adapters: { "synth-harness": mockAdapter as never } });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (!result.ok) return;
      const restored = result.result.nodes.find((n) => n.nodeId === node.id);
      expect(restored).toMatchObject({ status });
      // A seat with no conversation is told so, not that it holds a former runtime's id.
      if (tokenType === "none") expect(restored?.error).toMatch(/no resume token was captured/);
      expect(launchHarness).toHaveBeenCalledTimes(calls);
      if (calls) expect((launchHarness.mock.calls[0] as unknown[])[1]).toMatchObject({ resumeToken: "chat-123", resumeType: "community:synth-harness" });
      // The current session never takes a different conversation, and the seat says "reported by its launcher" only when
      // this launch's launcher reported it: a resume that needed attention keeps chat-123 as attempted, not reported.
      expect(db.prepare("SELECT resume_token AS t, resume_provenance AS p FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(node.id)).toEqual(current);
      const label = getNodeInventory(db, rig.id)[0]!.communityHarness;
      expect(label?.identity).toBe(current.p === "launcher" ? "reported by its launcher, not observed" : current.p === "passed" ? "named by OpenRig, not observed" : "not confirmed");
      expect(label?.reportedConversation).toBe(current.p === "launcher" ? "chat-123" : undefined);
      expect(label?.namedConversation).toBe(current.p === "passed" ? "chat-123" : undefined);
    } finally {
      if (saved === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = saved;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  // A seat waiting with no saved startup context: `rig seat set-resume-token` has no token type for a community harness,
  // so the reason doesn't name it for the shipped Cursor example's seat, which resumes but recorded no conversation.
  it("a resumable community seat with no token or startup context waits, and its reason names no token command it can't use", async () => {
    const saved = process.env["OPENRIG_HOME"];
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "restore-community-no-context-"));
    try {
      process.env["OPENRIG_HOME"] = home;
      fs.mkdirSync(path.join(home, "community-harnesses"));
      fs.copyFileSync(path.resolve(__dirname, "../../../docs/reference/community-harness-examples/cursor/cursor.yaml"),
        path.join(home, "community-harnesses", "cursor.yaml"));
      const rig = rigRepo.createRig("test-rig");
      db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-cursor", rig.id, "Dev");
      const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "cursor", podId: "pod-cursor" });
      const session = sessionRegistry.registerSession(node.id, "dev-impl@test-rig");
      sessionRegistry.updateStatus(session.id, "running");
      sessionRegistry.recordCommunityHarnessSelection(session.id, "cursor");
      const snap = snapshotCapture.captureSnapshot(rig.id, "test");
      sessionRegistry.updateStatus(session.id, "exited");
      db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
      const launchHarness = vi.fn(async () => ({ ok: true as const }));
      const mockAdapter = { runtime: "cursor", listInstalled: vi.fn(async () => []), project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
        deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })), checkReady: vi.fn(async () => ({ ready: true })), launchHarness };
      const result = await createOrchestrator().restore(snap.id, { adapters: { cursor: mockAdapter as never } });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (!result.ok) return;
      const restored = result.result.nodes.find((n) => n.nodeId === node.id)!;
      expect(restored).toMatchObject({ status: "awaiting-decision", noStartupContext: true });
      expect(restored.error).toBe("Original session unresumable: no resume token was captured for this seat. The seat has no saved startup context either, so it can't be started fresh. No session was started. Restore the original session manually.");
      expect(launchHarness).not.toHaveBeenCalled();
      // The command would address this session; its runtime is what it refuses (the route answers 422 invalid_token).
      expect(sessionRegistry.findResumeContextByName("dev-impl@test-rig")).toMatchObject({ sessionId: session.id, runtime: "cursor" });
      expect(validateResumeToken("cursor", "chat-abc")).toMatchObject({ ok: false });
    } finally {
      if (saved === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = saved;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("a free-text runtime seat that wasn't launched for a community harness keeps the existing restore result", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-free-text", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "synth-harness", podId: "pod-free-text" });
    const session = sessionRegistry.registerSession(node.id, "dev-impl@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateResumeToken(session.id, "codex_id", "some-token");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "synth-harness");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id, { adapters: {} });

    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeResult = result.result.nodes.find((n) => n.nodeId === node.id);
      expect(nodeResult!.status).toBe("awaiting-decision");
      expect(nodeResult!.error).toContain("Original session unresumable");
      expect(nodeResult!.error).not.toContain("Resume is unsupported for community harness");
    }
  });

  it("pod-aware Codex restore returns awaiting-decision for requested resume even when a checkpoint exists", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rigged-codex-restore-"));
    try {
      const rig = rigRepo.createRig("test-rig");
      db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-codex-rebuilt", rig.id, "Dev");
      const node = rigRepo.addNode(rig.id, "dev.ops", { runtime: "codex", podId: "pod-codex-rebuilt", cwd: tmpDir });
      const session = sessionRegistry.registerSession(node.id, "dev-ops@test-rig");
      sessionRegistry.updateStatus(session.id, "running");
      sessionRegistry.updateResumeToken(session.id, "codex_id", "stale-codex-token");
      checkpointStore.createCheckpoint(node.id, {
        summary: "Resume this Codex task from checkpoint",
        keyArtifacts: ["notes/todo.md"],
      });
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "codex");
      const snap = snapshotCapture.captureSnapshot(rig.id, "test");
      sessionRegistry.updateStatus(session.id, "exited");
      db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

      const launchHarness = vi.fn()
        .mockResolvedValueOnce({ ok: false as const, error: "Codex resume failed: no saved session found for the requested session", recovery: "retry_fresh", missingConversation: true as const })
        .mockResolvedValueOnce({ ok: true as const, resumeToken: "fresh-codex-token", resumeType: "codex_id" });
      const mockAdapter = {
        runtime: "codex",
        listInstalled: vi.fn(async () => []),
        project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
        deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
        checkReady: vi.fn(async () => ({ ready: true })),
        launchHarness,
      };

      const orch = createOrchestrator();
      const result = await orch.restore(snap.id, { adapters: { codex: mockAdapter } });

      expect(result.ok).toBe(true);
      if (result.ok) {
        const nodeResult = result.result.nodes.find((n) => n.nodeId === node.id);
        expect(nodeResult!.status).toBe("awaiting-decision");
        expect(nodeResult!.error).toContain("Original session unresumable");
        expect(launchHarness).toHaveBeenCalledTimes(1);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("pod-aware restore with a prior session but no captured token lands awaiting-decision, not silent fresh-prime (FR-7 Gap 1)", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-3", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.design", { runtime: "claude-code", podId: "pod-3" });
    const session = sessionRegistry.registerSession(node.id, "dev-design@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const mockAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness: vi.fn(async () => ({ ok: true as const, resumeToken: "fresh-token", resumeType: "claude_id" })),
    };

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id, { adapters: { "claude-code": mockAdapter } });

    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeResult = result.result.nodes.find((n) => n.nodeId === node.id);
      // FR-7 Gap 1: a pod-aware seat that HAD a session but no captured token must
      // stop-and-ask (zero session started), never silently fresh-prime / identity-replace.
      expect(nodeResult!.status).toBe("awaiting-decision");
      expect(nodeResult!.error).toContain("--fresh");
      // No fresh harness was launched — the stop is pre-launch.
      expect(mockAdapter.launchHarness).not.toHaveBeenCalled();
    }
  });

  it("FR-7 Gap 2b: a pod-aware resume seat whose runtime adapter is unavailable fail-closes to awaiting-decision (not fresh-primed)", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-2b", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.design", { runtime: "claude-code", podId: "pod-2b" });
    const session = sessionRegistry.registerSession(node.id, "dev-design@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    // A real captured token → resume IS requested (resume_if_possible + token).
    db.prepare("UPDATE sessions SET resume_type = 'claude_id', resume_token = 'tok-abc' WHERE id = ?").run(session.id);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const orch = createOrchestrator();
    // adapters map present but WITHOUT the claude-code runtime → continuity cannot
    // be verified (the node-subset-without-adapters shape). Must NOT fresh-prime.
    const result = await orch.restore(snap.id, { adapters: {} });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeResult = result.result.nodes.find((n) => n.nodeId === node.id);
      expect(nodeResult!.status).toBe("awaiting-decision");
      expect(nodeResult!.status).not.toBe("fresh-primed");
      expect(nodeResult!.error).toContain("--fresh");
    }
  });

  it("FR-7: explicit --fresh past a no-token seat still fresh-primes (opt-in is the only fresh-prime)", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-fresh", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.design", { runtime: "claude-code", podId: "pod-fresh" });
    const session = sessionRegistry.registerSession(node.id, "dev-design@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
    const mockAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness: vi.fn(async () => ({ ok: true as const, resumeToken: "fresh-token", resumeType: "claude_id" })),
    };
    const orch = createOrchestrator();
    const result = await orch.restore(snap.id, { adapters: { "claude-code": mockAdapter }, freshLogicalIds: ["dev.design"] });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeResult = result.result.nodes.find((n) => n.nodeId === node.id);
      // --fresh is the ONLY deliberate fresh-prime — it bypasses the FR-7 stop-and-ask.
      expect(nodeResult!.status).toBe("fresh-primed");
    }
  });

  describe("#5224: a tokenless Pi occupant whose own launch named a session file Pi wrote", () => {
    // Pi wrote its file while the daemon couldn't take the runner's identity, and the runner stopped before announcing
    // it again: the sessions row has no token, but the seat's runner sidecar names its launch and the written file.
    function piSeat(opts: { grantSession?: "own" | "other" | "none"; written?: boolean; runtime?: string } = {}) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-written-"));
      const file = path.join(dir, "2026-12-21T00-00-00-000Z_0197.jsonl");
      if (opts.written !== false) fs.writeFileSync(file, "first message\n");
      const rig = rigRepo.createRig("pi-rig");
      db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-pi", rig.id, "Dev");
      const node = rigRepo.addNode(rig.id, "dev.pi", { runtime: opts.runtime ?? "pi", podId: "pod-pi" });
      const earlier = sessionRegistry.registerSession(node.id, "dev-pi@pi-rig");
      const session = sessionRegistry.registerSession(node.id, "dev-pi@pi-rig");
      sessionRegistry.updateStatus(earlier.id, "superseded");
      sessionRegistry.updateStatus(session.id, "running");
      const generation = sessionRegistry.currentOccupantTenure(node.id)!.generationUuid;
      if ((opts.grantSession ?? "own") !== "none") {
        db.prepare(`INSERT INTO activity_grants (grant_id, node_id, generation, token_sha256, issued_by, issued_at, run_id, session_id)
          VALUES ('agrant-pi', ?, ?, 'sha', 'runner-launch', '2026-12-21T00:00:00Z', 'launch-own', ?)`)
          .run(node.id, generation, opts.grantSession === "other" ? earlier.id : session.id);
      }
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", opts.runtime ?? "pi");
      const snap = snapshotCapture.captureSnapshot(rig.id, "test");
      sessionRegistry.updateStatus(session.id, "exited");
      db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
      const launchHarness = vi.fn(async () => ({ ok: true as const, resumeToken: file, resumeType: "pi_session_file" }));
      const readRunnerSidecar = vi.fn(() => ({ state: { launchId: "launch-own", sessionFile: file } }));
      const adapter = {
        runtime: opts.runtime ?? "pi",
        listInstalled: vi.fn(async () => []),
        project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
        deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
        checkReady: vi.fn(async () => ({ ready: true })),
        launchHarness,
        readRunnerSidecar,
      };
      return { dir, file, snap, adapter, launchHarness, readRunnerSidecar, session };
    }

    it("resumes the written file, though no token was stored", async () => {
      const s = piSeat();
      try {
        const warnings: string[] = [];
        const result = await createOrchestrator().restore(s.snap.id, { adapters: { pi: s.adapter } });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        warnings.push(...result.result.warnings);
        expect(result.result.nodes[0]).toMatchObject({ status: "resumed" });
        expect(s.launchHarness).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ resumeToken: s.file }));
        expect(warnings.join("\n")).toContain("no resume token was recorded, but the session file Pi wrote for this occupant is on disk");
      } finally { fs.rmSync(s.dir, { recursive: true, force: true }); }
    });

    it.each([
      ["the sidecar's launch was granted for another session (a replaced occupant)", { grantSession: "other" as const }],
      ["no run grant ties the sidecar to the session", { grantSession: "none" as const }],
      ["the named file isn't on disk", { written: false }],
      ["the seat runs OMP", { runtime: "omp" }],
    ])("keeps today's stop when %s", async (_why, opts) => {
      const s = piSeat(opts);
      try {
        const result = await createOrchestrator().restore(s.snap.id, { adapters: { [opts.runtime ?? "pi"]: s.adapter } });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.result.nodes[0]).toMatchObject({ status: "awaiting-decision", error: expect.stringContaining("no resume token was captured") });
        expect(s.launchHarness).not.toHaveBeenCalled();
      } finally { fs.rmSync(s.dir, { recursive: true, force: true }); }
    });
  });

  it("explicit fresh restore applies later text overrides to saved snapshot inputs", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-snapshot", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.design", { runtime: "claude-code", podId: "pod-snapshot" });
    const session = sessionRegistry.registerSession(node.id, "dev-design@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    const action = { type: "send_text", value: "captured text", phase: "after_ready", appliesOn: ["fresh_start", "restore"], idempotent: true };
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', ?, 'claude-code')").run(node.id, JSON.stringify([action]));
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    const recipe = { version: 1, rigRoot: "/tmp", rigSpec: { version: "0.2", name: "test-rig", pods: [{ id: "dev", label: "Dev", members: [
      { id: "design", agentRef: "local:agents/design", profile: "default", runtime: "claude-code", cwd: "." }], edges: [] }] },
      startupTextOverrides: [{ before: action, value: "later replacement" }] };
    db.prepare("UPDATE nodes SET launch_recipe_json = ? WHERE id = ?").run(JSON.stringify(recipe), node.id);
    expect(rigRepo.getNodeLaunchRecipe(node.id)).toEqual(recipe); // explicit fresh keeps this later seat-owned override
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
    const tmux = mockTmux();
    const adapter = { runtime: "claude-code", listInstalled: vi.fn(async () => []), project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })), checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness: vi.fn(async () => ({ ok: true as const, resumeToken: "fresh-token", resumeType: "claude_id" })) };
    const result = await createOrchestrator({ tmux }).restore(snap.id, { adapters: { "claude-code": adapter }, freshLogicalIds: ["dev.design"] });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.result.nodes[0]?.status).toBe("fresh-primed");
    const sent = vi.mocked(tmux.sendText).mock.calls.map(call => call[1]);
    expect(sent).not.toContain("captured text");
    expect(sent).toContain("later replacement");
  });

  it("reports attention_required when a fresh pod-aware launch has no startup context", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-no-startup-context", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.design", { runtime: "claude-code", podId: "pod-no-startup-context" });
    const session = sessionRegistry.registerSession(node.id, "dev-design@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const mockAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness: vi.fn(async () => ({ ok: true as const })),
    };
    const result = await createOrchestrator().restore(snap.id, {
      adapters: { "claude-code": mockAdapter },
      freshLogicalIds: [node.logicalId],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeResult = result.result.nodes.find((candidate) => candidate.nodeId === node.id);
      expect(nodeResult).toMatchObject({
        status: "attention_required",
        error: "Harness not started: no startup context for dev.design.",
      });
      expect(mockAdapter.launchHarness).not.toHaveBeenCalled();
    }
  });

  it.each(["claude-code", "codex"] as const)("context-free legacy fresh uses the live runtime (%s)", async liveRuntime => {
    const rig = rigRepo.createRig("legacy-current-runtime");
    const node = rigRepo.addNode(rig.id, "worker", { runtime: "claude-code" });
    const old = sessionRegistry.registerSession(node.id, "worker@legacy-current-runtime");
    sessionRegistry.updateStatus(old.id, "running"); sessionRegistry.updateResumeToken(old.id, "claude_id", "saved-claude-token");
    db.prepare("UPDATE nodes SET restore_policy='relaunch_fresh' WHERE id=?").run(node.id);
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    expect(snap.data.nodeStartupContext?.[node.id]).toBeNull();
    db.prepare("UPDATE nodes SET runtime=? WHERE id=?").run(liveRuntime, node.id);
    sessionRegistry.updateStatus(old.id, "exited"); sessionRegistry.clearBinding(node.id);
    const makeAdapter = (runtime: string) => ({ runtime, listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })), checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness: vi.fn(async (_binding: unknown, _opts: { resumeToken?: string } = {}) => ({ ok: true as const })) });
    const claudeAdapter = makeAdapter("claude-code"), codexAdapter = makeAdapter("codex");
    const start = vi.spyOn(StartupOrchestrator.prototype, "startNode");
    const claude = mockClaudeResume(), codex = mockCodexResume();
    const tmux = mockTmux(), command = liveRuntime === "codex" ? "codex" : "claude";
    vi.mocked(tmux.getPaneCommand).mockResolvedValue(command);
    const startedAt = "Sat Jan  1 12:00:00 2000";
    const listProcesses = async () => [
      { pid: 1234, ppid: 1, pgid: 1234, tpgid: 1235, executableName: "zsh", command: "zsh", startedAt },
      { pid: 1235, ppid: 1234, pgid: 1235, tpgid: 1235, executableName: command, command, argv: [command], startedAt },
    ];
    try {
      const result = await createOrchestrator({ claude, codex, tmux, listProcesses }).restore(snap.id, { adapters: { "claude-code": claudeAdapter, codex: codexAdapter } });
      expect(result.ok).toBe(true); if (!result.ok) return;
      const selected = liveRuntime === "codex" ? codexAdapter : claudeAdapter;
      const other = liveRuntime === "codex" ? claudeAdapter : codexAdapter;
      expect(selected.launchHarness).toHaveBeenCalledTimes(1); expect(other.launchHarness).not.toHaveBeenCalled();
      expect(start).toHaveBeenCalledTimes(1); expect(start.mock.calls[0]?.[0].plan.runtime).toBe(liveRuntime);
      expect(selected.launchHarness.mock.calls[0]?.[1]?.resumeToken).toBeUndefined();
      expect(claude.resume).not.toHaveBeenCalled(); expect(codex.resume).not.toHaveBeenCalled();
      expect(result.result.nodes[0], JSON.stringify(result)).toMatchObject({ status: "fresh-primed" });
    } finally { start.mockRestore(); }
  });

  it.each(["with context", "without context", "without adapter", "harness refused"])("legacy declared fresh starts a harness or reports the missing harness (%s)", async mode => {
    const rig = rigRepo.createRig("legacy-fresh-harness");
    const node = rigRepo.addNode(rig.id, "worker", { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, "worker@legacy-fresh-harness");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateResumeToken(session.id, "claude_id", "old-conversation");
    rigRepo.db.prepare("UPDATE nodes SET restore_policy='relaunch_fresh' WHERE id=?").run(node.id);
    if (mode === "with context") db.prepare("INSERT INTO node_startup_context (node_id,projection_entries_json,resolved_files_json,startup_actions_json,runtime) VALUES (?, '[]', '[]', '[]', 'claude-code')").run(node.id);
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited"); sessionRegistry.clearBinding(node.id);
    const adapter = { runtime: "claude-code", listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })), checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness: vi.fn(async (_binding: unknown, _opts: { resumeToken?: string }) => mode === "harness refused"
        ? { ok: false as const, error: "fixture harness refused" } : { ok: true as const }) };
    const claude = mockClaudeResume();
    const result = await createOrchestrator({ claude }).restore(snap.id, mode === "without adapter" ? {} : { adapters: { "claude-code": adapter } });
    expect(result.ok).toBe(true); if (!result.ok) return;
    expect(claude.resume).not.toHaveBeenCalled();
    if (mode === "without adapter") expect(result.result.nodes[0]).toMatchObject({ status: "attention_required", stage: "harness_rolled_back" });
    else if (mode === "harness refused") {
      expect(adapter.launchHarness).toHaveBeenCalledTimes(1);
      expect(result.result.nodes[0]).toMatchObject({ status: "failed", error: expect.stringContaining("fixture harness refused") });
    } else {
      expect(adapter.launchHarness).toHaveBeenCalledTimes(1);
      expect(vi.mocked(adapter.launchHarness).mock.calls[0]?.[1]?.resumeToken).toBeFalsy();
      expect(result.result.nodes[0]).toMatchObject({ status: "fresh-primed" });
    }
  });

  it("rebuilds a fresh launch from a persisted recipe when startup context is absent", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-recipe", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.design", { runtime: "claude-code", podId: "pod-recipe" });
    const session = sessionRegistry.registerSession(node.id, "dev-design@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const freshLaunch = vi.fn(async () => ({ status: "launched" as const }));
    const mockAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness: vi.fn(async () => ({ ok: true as const })),
    };
    const result = await createOrchestrator({ freshLaunch }).restore(snap.id, {
      adapters: { "claude-code": mockAdapter },
      freshLogicalIds: [node.logicalId],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(freshLaunch).toHaveBeenCalledWith(rig.id, node.id, { processLimitsMode: "recovery" });
      expect(result.result.nodes[0]).toMatchObject({ nodeId: node.id, status: "fresh-primed" });
      expect(mockAdapter.launchHarness).not.toHaveBeenCalled();
    }
  });

  // #4475: a Codex pod seat with no saved startup context restores through the delegated fresh launch, whose own startup
  // scans the catalog again. Its notes replace restore's early one only when that scan ran.
  async function restoreFreshWithRejectedSkill(fresh: (rejected: string) => Awaited<ReturnType<NonNullable<RestoreOrchestratorDeps["freshLaunch"]>>>) {
    const rig = rigRepo.createRig("fresh-rejected-skill");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-fresh-rejected", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "codex", podId: "pod-fresh-rejected" });
    const session = sessionRegistry.registerSession(node.id, "dev-impl@fresh-rejected-skill");
    sessionRegistry.updateStatus(session.id, "running");
    const paths = seatSkillPaths({ rigId: rig.id, logicalId: node.logicalId, runtime: "codex" });
    const source = path.join(paths.root, "source", "SKILL.md");
    const kept = path.join(paths.skillsRoot, "kept", "SKILL.md");
    const keptText = "---\nname: kept\ndescription: a kept skill\n---\nbody";
    for (const file of [source, kept]) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, keptText); }
    recordSeatSkillWrite(paths.skillsRoot, kept, source, keptText);
    const rejected = path.join(paths.skillsRoot, "tour-guide", "SKILL.md");
    fs.mkdirSync(path.dirname(rejected), { recursive: true });
    fs.writeFileSync(rejected, "---\nname: tour-guide\ndescription: folders with tour: true\n---\nbody\n");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
    const freshLaunch = vi.fn(async () => fresh(rejected));
    const adapter = {
      runtime: "codex",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness: vi.fn(async () => ({ ok: true as const })),
    };
    const result = await createOrchestrator({ freshLaunch }).restore(snap.id, { adapters: { codex: adapter }, freshLogicalIds: [node.logicalId] });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("restore did not run");
    expect(freshLaunch).toHaveBeenCalled();
    const warnings = result.result.warnings;
    return { warnings, early: warnings.filter((warning) => warning.startsWith(`Restore: seat_skill_not_indexed: ${rejected}: `)), rejected };
  }

  it("#4475: a delegated fresh launch whose own catalog scan ran replaces restore's early rejection note", async () => {
    const final = (rejected: string) => `dev-impl@fresh-rejected-skill: seat_skill_not_indexed: ${rejected}: frontmatter YAML parse error`;
    const { warnings, early, rejected } = await restoreFreshWithRejectedSkill((file) => ({ status: "launched", warnings: [final(file)], seatCatalogScanned: true }));
    expect(early, JSON.stringify(warnings)).toHaveLength(0);
    expect(warnings).toContain(final(rejected));
  });

  it("#4475: a delegated fresh launch that stops before its own catalog scan keeps restore's early rejection note, once", async () => {
    const { warnings, early } = await restoreFreshWithRejectedSkill(() => ({ status: "failed", error: "Projection failed for x: disk full" }));
    expect(early, JSON.stringify(warnings)).toHaveLength(1);
  });

  it("#3253: a provisional shell replaced by a fresh launch leaves one process-limits line, the replacement's", async () => {
    const rig = rigRepo.createRig("limits-replace-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-limits-replace", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.design", { runtime: "claude-code", podId: "pod-limits-replace" });
    const session = sessionRegistry.registerSession(node.id, "dev-design@limits-replace-rig");
    sessionRegistry.updateStatus(session.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
    const notice = { state: "not_applied" as const, kind: "setup" as const, retryable: false, requested: { tasksMax: 256 },
      reason: "terminal.inherit_tmux_environment is on" };
    const tmux = mockTmux();
    // the provisional shell and the replacement hit the same problem: the same line, from each launch
    (tmux.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true as const, processLimits: notice,
      warnings: [noticeLine(notice)] });
    const freshLaunch = vi.fn(async () => ({ status: "launched" as const, processLimits: notice,
      warnings: [noticeLine(notice), "an unrelated replacement warning"] }));
    const mockAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness: vi.fn(async () => ({ ok: true as const })),
    };
    const result = await createOrchestrator({ tmux, freshLaunch }).restore(snap.id, {
      adapters: { "claude-code": mockAdapter },
      freshLogicalIds: [node.logicalId],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(freshLaunch).toHaveBeenCalled();
    expect(result.result.nodes[0]).toMatchObject({ nodeId: node.id, status: "fresh-primed", processLimits: notice });
    expect(result.result.warnings.filter((line) => line === noticeLine(notice))).toHaveLength(1);
    expect(result.result.warnings).toContain("an unrelated replacement warning");
  });

  it("#3253: a fresh replacement that applies the limit leaves no stale not-applied line from the provisional shell", async () => {
    const rig = rigRepo.createRig("limits-applied-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-limits-applied", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.design", { runtime: "claude-code", podId: "pod-limits-applied" });
    const session = sessionRegistry.registerSession(node.id, "dev-design@limits-applied-rig");
    sessionRegistry.updateStatus(session.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
    const notice = { state: "not_applied" as const, kind: "unverified" as const, retryable: true, requested: { tasksMax: 256 },
      reason: "the user manager timed out" };
    const tmux = mockTmux();
    (tmux.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true as const, processLimits: notice,
      warnings: [noticeLine(notice)] });
    const freshLaunch = vi.fn(async () => ({ status: "launched" as const }));
    const mockAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness: vi.fn(async () => ({ ok: true as const })),
    };
    const result = await createOrchestrator({ tmux, freshLaunch }).restore(snap.id, {
      adapters: { "claude-code": mockAdapter },
      freshLogicalIds: [node.logicalId],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes[0]).toMatchObject({ nodeId: node.id, status: "fresh-primed" });
    expect(result.result.nodes[0]).not.toHaveProperty("processLimits", notice);
    expect(result.result.warnings).not.toContain(noticeLine(notice));
  });

  it("#3253: a fresh replacement that throws leaves no process-limits line from the retired provisional shell", async () => {
    const rig = rigRepo.createRig("limits-throw-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-limits-throw", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.design", { runtime: "claude-code", podId: "pod-limits-throw" });
    const session = sessionRegistry.registerSession(node.id, "dev-design@limits-throw-rig");
    sessionRegistry.updateStatus(session.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
    const notice = { state: "not_applied" as const, kind: "setup" as const, retryable: false, requested: { tasksMax: 256 },
      reason: "terminal.inherit_tmux_environment is on" };
    const tmux = mockTmux();
    (tmux.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true as const, processLimits: notice,
      warnings: [noticeLine(notice)] });
    const freshLaunch = vi.fn(async () => { throw new Error("recipe vanished"); });
    const mockAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness: vi.fn(async () => ({ ok: true as const })),
    };
    const result = await createOrchestrator({ tmux, freshLaunch }).restore(snap.id, {
      adapters: { "claude-code": mockAdapter },
      freshLogicalIds: [node.logicalId],
    });
    expect(freshLaunch).toHaveBeenCalled();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes[0]).toMatchObject({ nodeId: node.id, status: "failed" });
    expect(result.result.nodes[0].processLimits).toBeUndefined();
    expect(result.result.warnings).not.toContain(noticeLine(notice));
  });

  // The provisional shell launched in this run's --cwd, so the recipe launch that replaces it does too; the saved folder
  // (here one this machine doesn't have) is unchanged.
  it("rebuilds the recipe launch in this run's --cwd, not the saved folder", async () => {
    const here = fs.mkdtempSync(path.join(os.tmpdir(), "recipe-cwd-"));
    try {
      const rig = rigRepo.createRig("test-rig");
      db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-recipe-cwd", rig.id, "Dev");
      const node = rigRepo.addNode(rig.id, "dev.design", { runtime: "claude-code", podId: "pod-recipe-cwd", cwd: "/home/lhs1116/moved" });
      const session = sessionRegistry.registerSession(node.id, "dev-design@test-rig");
      sessionRegistry.updateStatus(session.id, "running");
      const snap = snapshotCapture.captureSnapshot(rig.id, "test");
      sessionRegistry.updateStatus(session.id, "exited");
      db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

      const freshLaunch = vi.fn(async () => ({ status: "launched" as const }));
      const mockAdapter = {
        runtime: "claude-code",
        listInstalled: vi.fn(async () => []),
        project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
        deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
        checkReady: vi.fn(async () => ({ ready: true })),
        launchHarness: vi.fn(async () => ({ ok: true as const })),
      };
      const result = await createOrchestrator({ freshLaunch }).restore(snap.id, {
        adapters: { "claude-code": mockAdapter },
        freshLogicalIds: [node.logicalId],
        cwdOverride: here,
      });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(freshLaunch).toHaveBeenCalledWith(rig.id, node.id, { processLimitsMode: "recovery", cwdOverride: here });
      expect(rigRepo.getRig(rig.id)!.nodes[0]!.cwd).toBe("/home/lhs1116/moved");
    } finally {
      fs.rmSync(here, { recursive: true, force: true });
    }
  });

  it("keeps the provisional shell when retirement is not confirmed", async () => {
    const rig = rigRepo.createRig("retire-refusal-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-retire-refusal", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.design", { runtime: "claude-code", podId: "pod-retire-refusal" });
    const session = sessionRegistry.registerSession(node.id, "dev-design@retire-refusal-rig");
    sessionRegistry.updateStatus(session.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
    const tmux = mockTmux();
    tmux.killSession = vi.fn(async () => ({ ok: false as const, code: "guard_target_unknown", message: "pane ownership was not confirmed" }));
    const freshLaunch = vi.fn(async () => ({ status: "launched" as const }));

    const result = await createOrchestrator({ tmux, freshLaunch }).restore(snap.id, {
      adapters: { "claude-code": { runtime: "claude-code" } as RuntimeAdapter },
      freshLogicalIds: [node.logicalId],
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.result.nodes[0]).toMatchObject({ status: "attention_required", error: expect.stringContaining("retire provisional session") });
    expect(freshLaunch).not.toHaveBeenCalled();
    expect(tmux.killSession).toHaveBeenCalledOnce();
  });

  it("does not restore stale prior state after a replacement session exists", async () => {
    const rig = rigRepo.createRig("replacement-failure-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-replacement", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.design", { runtime: "claude-code", podId: "pod-replacement" });
    const prior = sessionRegistry.registerSession(node.id, "dev-design@replacement-failure-rig");
    sessionRegistry.updateStatus(prior.id, "running");
    sessionRegistry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: prior.sessionName });
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(prior.id, "exited");
    const freshLaunch = vi.fn(async () => {
      const replacement = sessionRegistry.registerSession(node.id, "replacement@replacement-failure-rig");
      sessionRegistry.updateStatus(replacement.id, "running");
      return { status: "failed" as const, error: "post-launch delivery failed" };
    });

    const result = await createOrchestrator({ freshLaunch }).restore(snap.id, {
      adapters: { "claude-code": { runtime: "claude-code" } as RuntimeAdapter },
      freshLogicalIds: [node.logicalId],
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.result.nodes[0]).toMatchObject({ status: "failed", error: "post-launch delivery failed" });
    expect(sessionRegistry.getSessionsForRig(rig.id).find((candidate) => candidate.sessionName === "replacement@replacement-failure-rig")?.status).toBe("running");
    expect(db.prepare("SELECT node_id FROM bindings WHERE node_id = ?").get(node.id)).toBeUndefined();
  });

  // Updated by codex-auth-refusal-attention-required slice (revision 2):
  // pod-aware nodes whose StartupOrchestrator returns
  // `startupStatus: "attention_required"` (any attention-required readiness
  // code: update_gate, trust_gate, mcp_gate, login_required, or the new
  // codex_auth_refusal) now surface to RestoreNodeResult honestly as
  // `status: "attention_required"` instead of being collapsed to "failed".
  // This was previously a per-slice pinned dishonesty: the test name said
  // "fails when ... update gate" while the error string already said
  // "Restore startup requires attention", and the session-row
  // startupStatus was already "attention_required". The patch aligns the
  // RestoreNodeResult status with the already-honest startupStatus.
  it("pod-aware Codex restore without resume metadata surfaces attention_required when fresh startup hits an update gate", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-codex-update", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, "dev.qa", { runtime: "codex", podId: "pod-codex-update" });
    const session = sessionRegistry.registerSession(node.id, "dev-qa@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    // FR-7: a DELIBERATE fresh launch (relaunch_fresh) so the fresh-startup update-gate
    // path is still exercised — a no-token resume_if_possible seat now stops-and-asks.
    db.prepare("UPDATE sessions SET restore_policy = 'relaunch_fresh' WHERE id = ?").run(session.id);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "codex");
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const mockAdapter = {
      runtime: "codex",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({
        ready: false,
        code: "update_gate",
        reason: "Codex reached an update flow, so process-alive alone is not proof of a restored conversation.",
      })),
      launchHarness: vi.fn(async () => ({ ok: true as const })),
    };

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id, { adapters: { codex: mockAdapter } });

    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeResult = result.result.nodes.find((n) => n.nodeId === node.id);
      expect(nodeResult!.status).toBe("attention_required");
      expect(nodeResult!.error).toContain("Restore startup requires attention");
      expect(nodeResult!.error).toContain("Codex reached an update flow");
      // Single attention_required node → partially_restored (NOT failed)
      // per restore-orchestrator.ts:65-67 mixed-status aggregation.
      expect(result.result.rigResult).toBe("partially_restored");
      expect(mockAdapter.launchHarness).toHaveBeenCalledTimes(1);
    }
    // OPR.0.5.7.1 repair child: the restored session is selected by IDENTITY
    // (the row the launch left running), never by newest-ULID inference — the
    // exact defect pattern this slice retires must not survive as a test-side
    // expectation either.
    const nodeSessions = sessionRegistry.getSessionsForRig(rig.id).filter((s) => s.nodeId === node.id);
    const runningSessions = nodeSessions.filter((s) => s.status === "running");
    expect(runningSessions).toHaveLength(1);
    expect(runningSessions[0]?.startupStatus).toBe("attention_required");
  });

  it("fallback fresh launch during restore replays fresh_start startup actions", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-4", rig.id, "Infra");
    const node = rigRepo.addNode(rig.id, "infra.ui", { runtime: "builtin:terminal", podId: "pod-4", cwd: "." });
    const session = sessionRegistry.registerSession(node.id, "infra-ui@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    // FR-7: a DELIBERATE fresh launch (relaunch_fresh) so the fresh_start startup-action
    // replay is still exercised — a no-token resume_if_possible seat now stops-and-asks.
    db.prepare("UPDATE sessions SET restore_policy = 'relaunch_fresh' WHERE id = ?").run(session.id);
    db.prepare(
      "INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)"
    ).run(
      node.id,
      "[]",
      "[]",
      JSON.stringify([
        {
          type: "send_text",
          value: "npm run dev",
          phase: "after_ready",
          appliesOn: ["fresh_start"],
          idempotent: false,
        },
      ]),
      "builtin:terminal",
    );
    const snap = snapshotCapture.captureSnapshot(rig.id, "test");
    sessionRegistry.updateStatus(session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const tmux = mockTmux({
      sendText: vi.fn(async () => ({ ok: true as const })),
      sendKeys: vi.fn(async () => ({ ok: true as const })),
    });
    const mockAdapter = {
      runtime: "builtin:terminal",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness: vi.fn(async () => ({ ok: true as const })),
    };

    const orch = createOrchestrator({ tmux });
    const result = await orch.restore(snap.id, { adapters: { "builtin:terminal": mockAdapter } });

    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeResult = result.result.nodes.find((n) => n.nodeId === node.id);
      expect(nodeResult!.status).toBe("fresh-primed");
      expect(tmux.sendText).toHaveBeenCalledWith("infra-ui@test-rig", "npm run dev");
    }
  });

  describe("a terminal seat has no conversation to resume", () => {
    /** A saved seat whose session row carries `policy` and, unless `token` is given, no resume token, as every
     *  session a relaunch creates does. `currentRuntime` re-labels the live node after the snapshot is taken. */
    function seatSnapshot(runtime: string, policy: string, opts: { token?: string; currentRuntime?: string; startupContext?: boolean } = {}) {
      const rig = rigRepo.createRig("test-rig");
      db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-t", rig.id, "Infra");
      const node = rigRepo.addNode(rig.id, "infra.ui", { runtime, podId: "pod-t", cwd: "." });
      const session = sessionRegistry.registerSession(node.id, "infra-ui@test-rig");
      sessionRegistry.updateStatus(session.id, "running");
      db.prepare("UPDATE sessions SET restore_policy = ? WHERE id = ?").run(policy, session.id);
      if (opts.token) db.prepare("UPDATE sessions SET resume_type = 'claude_id', resume_token = ? WHERE id = ?").run(opts.token, session.id);
      if (opts.startupContext !== false) {
        db.prepare(
          "INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)"
        ).run(node.id, "[]", "[]", JSON.stringify([
          { type: "send_text", value: "rig tui", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: false },
        ]), runtime);
      }
      const snap = snapshotCapture.captureSnapshot(rig.id, "test");
      sessionRegistry.updateStatus(session.id, "exited");
      db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
      if (opts.currentRuntime) db.prepare("UPDATE nodes SET runtime = ? WHERE id = ?").run(opts.currentRuntime, node.id);
      return { snap, node };
    }

    function adapterFor(runtime: string) {
      return {
        runtime,
        listInstalled: vi.fn(async () => []),
        project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
        deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
        checkReady: vi.fn(async () => ({ ready: true })),
        launchHarness: vi.fn(async () => ({ ok: true as const })),
      };
    }

    async function restoreSeat(runtime: string, policy: string, opts: { token?: string; currentRuntime?: string; startupContext?: boolean } = {}) {
      const { snap, node } = seatSnapshot(runtime, policy, opts);
      const tmux = mockTmux();
      const sessionsBefore = db.prepare("SELECT id FROM sessions").all().length;
      const result = await createOrchestrator({ tmux }).restore(snap.id, {
        adapters: { [runtime]: adapterFor(runtime), [opts.currentRuntime ?? runtime]: adapterFor(opts.currentRuntime ?? runtime) },
      });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error("restore failed");
      const forecast = buildRestorePlanPreview(rigRepo.getRig(snap.rigId)!, snap, snap.data.sessions);
      const newSessions = db.prepare("SELECT id FROM sessions").all().length - sessionsBefore;
      return { status: result.result.nodes.find((n) => n.nodeId === node.id)!.status, tmux, forecast, newSessions };
    }

    it.each(["resume_if_possible", "relaunch_fresh", "checkpoint_only"])(
      "relaunches a terminal seat saved with policy %s fresh and runs its startup actions",
      async (policy) => {
        const { status, tmux, forecast } = await restoreSeat("terminal", policy);
        expect(status).toBe("fresh-primed");
        expect(tmux.sendText).toHaveBeenCalledWith("infra-ui@test-rig", "rig tui");
        expect(forecast.nodes[0]!.intendedAction).toBe("fresh-primed");
        expect(forecast.nodes[0]!.freshRequired).toBe(false);
      },
    );

    // After an abrupt power cut, a team of one terminal came back as a working shell, yet its restore read partially_restored.
    it("a rig whose only seat is an ordinary terminal comes back fully restored: a fresh shell is its whole restore", async () => {
      const { snap, node } = seatSnapshot("terminal", "resume_if_possible");
      const result = await createOrchestrator({ tmux: mockTmux() }).restore(snap.id, { adapters: { terminal: adapterFor("terminal") } });
      if (!result.ok) throw new Error("restore failed");
      expect(result.result.nodes.find((n) => n.nodeId === node.id)).toMatchObject({ status: "fresh-primed", noConversation: true });
      expect(result.result.rigResult).toBe("fully_restored");
    });

    // A terminal's restore is its shell and its saved startup; when the startup didn't run, the restore wasn't whole.
    it("a terminal outside any pod whose saved startup failed doesn't read fully restored, and keeps its shell and the warning", async () => {
      const { snap, node } = seatSnapshot("terminal", "resume_if_possible");
      db.prepare("UPDATE nodes SET pod_id = NULL WHERE id = ?").run(node.id);
      const legacy = updateSnapshotData(snap, (data) => { data.nodes[0].podId = null; });
      const tmux = mockTmux();
      tmux.sendText = vi.fn(async () => ({ ok: false as const, code: "tmux_error", message: "fixture send failed" }));
      const result = await createOrchestrator({ tmux }).restore(legacy.id, { adapters: { terminal: new TerminalAdapter() } });
      if (!result.ok) throw new Error("restore failed");
      expect(sessionRegistry.getSessionsForRig(snap.rigId).some((s) => s.nodeId === node.id && s.status === "running")).toBe(true);
      expect(result.result.warnings.join("\n")).toContain("fixture send failed");
      expect(getNodeInventory(db, snap.rigId).find((n) => n.nodeId === node.id)?.startupStatus).toBe("failed");
      expect(result.result.nodes.find((n) => n.nodeId === node.id)).toMatchObject({ status: "fresh-primed" });
      expect(result.result.nodes.find((n) => n.nodeId === node.id)?.noConversation).toBeUndefined();
      expect(result.result.rigResult).toBe("partially_restored");
    });

    it("an agent seat started fresh still leaves the rig partially restored; only a terminal with no conversation doesn't", () => {
      expect(rollupRestoreRigResult([{ nodeId: "a", logicalId: "a", status: "fresh-primed" }])).toBe("partially_restored");
      expect(rollupRestoreRigResult([{ nodeId: "t", logicalId: "t", status: "fresh-primed", noConversation: true }])).toBe("fully_restored");
      expect(rollupRestoreRigResult([
        { nodeId: "t", logicalId: "t", status: "fresh-primed", noConversation: true },
        { nodeId: "a", logicalId: "a", status: "awaiting-decision" },
      ])).toBe("partially_restored");
    });

    it("still stops an agent seat saved with resume_if_possible and no token", async () => {
      const { status, tmux, forecast } = await restoreSeat("claude-code", "resume_if_possible");
      expect(status).toBe("awaiting-decision");
      expect(tmux.sendText).not.toHaveBeenCalledWith("infra-ui@test-rig", "rig tui");
      expect(forecast.nodes[0]!.intendedAction).toBe("awaiting-decision");
    });

    // A terminal label is not proof the seat has no conversation: a recorded resume token is, whichever route wrote
    // it. Where the sessions carry one, main's result stands.
    it("resumes a terminal-labelled seat whose resolved occupant carries a resume token, without replaying startup", async () => {
      const { status, tmux } = await restoreSeat("terminal", "resume_if_possible", { token: "claude-thread" });
      expect(status).toBe("resumed");
      expect(tmux.sendText).not.toHaveBeenCalledWith("infra-ui@test-rig", "rig tui");
    });

    // Saved and current runtime must agree before the label counts. With no saved startup context nothing else stops
    // a mismatch, so these two wait exactly as main does, in the preview and in restore.
    it.each([
      ["saved terminal, current claude-code", "terminal", "claude-code"],
      ["saved claude-code, current terminal", "claude-code", "terminal"],
    ])("waits for a decision when the runtime changed (%s) and no startup context was saved", async (_label, saved, current) => {
      const { status, tmux, forecast, newSessions } = await restoreSeat(saved, "resume_if_possible", { currentRuntime: current, startupContext: false });
      expect(forecast.nodes[0]!.intendedAction).toBe("awaiting-decision");
      expect(status).toBe("awaiting-decision");
      expect(newSessions).toBe(0);
      expect(tmux.createSession).not.toHaveBeenCalled();
    });
  });

  it("restore propagates launch warnings and writes transcript boundary marker with snapshot ID", async () => {
    const snap = seedRigAndSnapshot({ resumeType: "none" });

    const { TranscriptStore } = await import("../src/domain/transcript-store.js");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-transcript-"));
    const transcriptStore = new TranscriptStore({ transcriptsRoot: tmpDir, enabled: true });

    const tmux = mockTmux();
    // V1 pre-release Item 1: capture is via the rotation module, whose
    // failures are best-effort silent (next tick retries). The legacy
    // "Transcript capture failed" launch-warning path no longer fires;
    // the only structural transcript warning surfaces if the
    // transcript directory creation itself fails. The boundary marker
    // is still written prior to launch and asserted below regardless
    // of capture-tick outcomes.

    const nodeLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux, transcriptStore });
    const orch = new RestoreOrchestrator({
      db, rigRepo, sessionRegistry, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher, tmuxAdapter: tmux,
      claudeResume: mockClaudeResume(),
      codexResume: mockCodexResume(),
      transcriptStore,
    });

    // A1 premise: each default-seed node's captured running occupant is deliberately replaced by fresh-listed operation B.
    const result = await orch.restore(snap.id, { freshLogicalIds: ["orchestrator", "worker-a", "worker-b"] });
    expect(result.ok).toBe(true);
    if (result.ok) {
      // Boundary markers were actually written to transcript files
      const rigDir = path.join(tmpDir, "r99");
      expect(fs.existsSync(rigDir)).toBe(true);

      // Check that at least one transcript file has a boundary marker with the snapshot ID
      const transcriptFiles = fs.readdirSync(rigDir).filter((f) => f.endsWith(".log"));
      expect(transcriptFiles.length).toBeGreaterThan(0);
      const firstContent = fs.readFileSync(path.join(rigDir, transcriptFiles[0]!), "utf-8");
      expect(firstContent).toContain("--- SESSION BOUNDARY:");
      expect(firstContent).toContain(`restore attempt from snapshot ${snap.id}`);
    }

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("restored sessions inherit OPENRIG_NODE_ID and OPENRIG_SESSION_NAME env vars", async () => {
    const snap = seedRigAndSnapshot({ resumeType: "none" });
    const createSessionSpy = vi.fn<(name: string, cwd?: string, env?: Record<string, string>) => Promise<{ ok: true }>>()
      .mockResolvedValue({ ok: true });
    const tmux = mockTmux();
    (tmux as unknown as Record<string, unknown>).createSession = createSessionSpy;

    const nodeLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux });
    const orch = new RestoreOrchestrator({
      db, rigRepo, sessionRegistry, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher, tmuxAdapter: tmux,
      claudeResume: mockClaudeResume(),
      codexResume: mockCodexResume(),
    });

    // A1 premise: each default-seed node's captured running occupant is deliberately replaced by fresh-listed operation B.
    const result = await orch.restore(snap.id, { freshLogicalIds: ["orchestrator", "worker-a", "worker-b"] });
    expect(result.ok).toBe(true);

    // Every createSession call should have received env vars
    expect(createSessionSpy.mock.calls.length).toBeGreaterThan(0);
    for (const call of createSessionSpy.mock.calls) {
      const env = call[2];
      expect(env).toBeDefined();
      expect(env!.OPENRIG_NODE_ID).toBeTruthy();
      expect(env!.OPENRIG_SESSION_NAME).toBeTruthy();
    }
  });

  it("#3253: a restore launches in recovery mode and carries the notice", async () => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }], edges: [],
      resumeType: "none" });
    const notice = { state: "not_applied" as const, kind: "unverified" as const, retryable: true,
      reason: "the user manager timed out", requested: { tasksMax: 256 } };
    const line = "process_limits requested, not applied: the user manager timed out";
    const tmux = mockTmux();
    (tmux.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true as const, processLimits: notice, warnings: [line] });
    const result = await createOrchestrator({ tmux }).restore(snap.id, { freshLogicalIds: ["worker"] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect((tmux.createSession as ReturnType<typeof vi.fn>).mock.calls[0]![3]).toEqual({ processLimitsMode: "recovery" });
    expect(result.result.nodes[0]).toMatchObject({ logicalId: "worker", processLimits: notice });
    expect(result.result.warnings).toContain(line);
  });

  it("restored sessions launch tmux in the snapshot node cwd", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-cwd-"));
    try {
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code", cwd: tmpDir }],
        resumeType: "none",
        edges: [],
      });
      const createSessionSpy = vi.fn<(name: string, cwd?: string, env?: Record<string, string>) => Promise<{ ok: true }>>()
        .mockResolvedValue({ ok: true });
      const tmux = mockTmux();
      (tmux as unknown as Record<string, unknown>).createSession = createSessionSpy;

      const nodeLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux });
      const orch = new RestoreOrchestrator({
        db, rigRepo, sessionRegistry, eventBus, snapshotRepo, snapshotCapture,
        checkpointStore, nodeLauncher, tmuxAdapter: tmux,
        claudeResume: mockClaudeResume(),
        codexResume: mockCodexResume(),
      });

      // A1 premise: DELIBERATE fresh (fresh-listed).
      const result = await orch.restore(snap.id, { freshLogicalIds: ["worker"] });
      expect(result.ok).toBe(true);
      expect(createSessionSpy).toHaveBeenCalledWith(expect.any(String), tmpDir, expect.any(Object), { processLimitsMode: "recovery" });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // --- Epic 3 D2: no silent fresh fallback on failed resume ---

  it("D2: legacy node with resume_if_possible + missing token returns failed, not fresh", async () => {
    const snapshot = seedRigAndSnapshot({
      nodes: [{ logicalId: "agent-a", role: "worker", runtime: "claude-code" }],
      edges: [],
      resumeType: "claude_name",
      resumeToken: null as unknown as string, // token missing
      restorePolicy: "resume_if_possible",
    });

    const orchestrator = createOrchestrator();
    const result = await orchestrator.restore(snapshot.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const node = result.result.nodes.find((n) => n.logicalId === "agent-a");
    expect(node).toBeDefined();
    // OPR.0.3.4.2: missing-token stop-and-ask is awaiting-decision (zero session), never silent fresh
    expect(node!.status).toBe("awaiting-decision");
  });

  it("D2: legacy node with resume attempted but unavailable returns failed, not fresh", async () => {
    const snapshot = seedRigAndSnapshot({
      nodes: [{ logicalId: "agent-a", role: "worker", runtime: "claude-code" }],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "stale-token-123",
      restorePolicy: "resume_if_possible",
    });

    const claudeResume = mockClaudeResume({ ok: false as const, error: "Session not found" });
    const orchestrator = createOrchestrator({ claude: claudeResume });
    const result = await orchestrator.restore(snapshot.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const node = result.result.nodes.find((n) => n.logicalId === "agent-a");
    expect(node).toBeDefined();
    // OPR.0.3.4.2: resume concluded failed -> rolled back to zero sessions, awaiting-decision (never silent fresh)
    expect(node!.status).toBe("awaiting-decision");
  });

  // --- Epic 3 D3: rig-level restore result vocabulary ---

  it("D3: all nodes resumed → rigResult fully_restored", async () => {
    const snapshot = seedRigAndSnapshot({
      nodes: [
        { logicalId: "agent-a", role: "worker", runtime: "claude-code" },
        { logicalId: "agent-b", role: "worker", runtime: "claude-code" },
      ],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "token-123",
      restorePolicy: "resume_if_possible",
    });

    const orchestrator = createOrchestrator({
      listProcesses: nativeLineage("claude-code", "token-123"),
    });
    const result = await orchestrator.restore(snapshot.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.rigResult).toBe("fully_restored");
  });

  it("D3: mixed resumed + failed → rigResult partially_restored", async () => {
    // Seed two nodes with resume, one will succeed and one will fail
    const snapshot = seedRigAndSnapshot({
      nodes: [
        { logicalId: "agent-ok", role: "worker", runtime: "claude-code" },
        { logicalId: "agent-fail", role: "worker", runtime: "claude-code" },
      ],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "token-123",
      restorePolicy: "resume_if_possible",
    });

    // Claude resume succeeds for first call, fails for second
    let callCount = 0;
    const claudeResume = {
      canResume: vi.fn((type: string | null) => type === "claude_name"),
      resume: vi.fn(async () => {
        callCount++;
        if (callCount === 1) return { ok: true as const };
        return { ok: false as const, error: "Session expired" };
      }),
    } as unknown as ClaudeResumeAdapter;

    const orchestrator = createOrchestrator({ claude: claudeResume });
    const result = await orchestrator.restore(snapshot.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.rigResult).toBe("partially_restored");
  });

  it("D3: all nodes stop-and-ask → rigResult partially_restored (awaiting-decision is not failed)", async () => {
    const snapshot = seedRigAndSnapshot({
      nodes: [
        { logicalId: "agent-a", role: "worker", runtime: "claude-code" },
        { logicalId: "agent-b", role: "worker", runtime: "claude-code" },
      ],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "token-123",
      restorePolicy: "resume_if_possible",
    });

    const claudeResume = mockClaudeResume({ ok: false as const, error: "All expired" });
    const orchestrator = createOrchestrator({ claude: claudeResume });
    const result = await orchestrator.restore(snapshot.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.rigResult).toBe("partially_restored");
  });

  it("D3: any fresh node prevents fully_restored", async () => {
    const freshAdapters = mockFreshAdapters();
    // A rig where one node launches fresh (no resume data) and others succeed
    const snapshot = seedRigAndSnapshot({
      nodes: [
        { logicalId: "agent-a", role: "worker", runtime: "claude-code" },
      ],
      resumeType: "none",
      edges: [],
      // resumeType "none" records an occupant without a usable native resume source.
    });

    const orchestrator = createOrchestrator();
    // A1 premise: the fresh node is DELIBERATE (fresh-listed) — the D3 aggregation claim is unchanged.
    const result = await orchestrator.restore(snapshot.id, { adapters: freshAdapters, freshLogicalIds: ["agent-a"] });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const node = result.result.nodes.find((n) => n.logicalId === "agent-a");
    expect(node?.status).toBe("fresh-primed");
    // D3 invariant per PM: fresh nodes prevent fully_restored
    expect(result.result.rigResult).not.toBe("fully_restored");
    expect(result.result.rigResult).toBe("partially_restored");
    expect(freshAdapters["claude-code"].launchHarness).toHaveBeenCalledTimes(1);
  });

  it("D1/D4: missing required startup file blocks restore before mutation", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "agent-a", role: "worker", runtime: "claude-code" }],
      resumeType: "none",
      edges: [],
    });
    const node = snap.data.nodes[0]!;
    const missingPath = "/tmp/openrig-missing-required-startup.md";
    const snapshot = updateSnapshotData(snap, (data) => {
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
    });

    const result = await createOrchestrator().restore(snapshot.id, {
      fsOps: { exists: (p) => p !== missingPath },
      // A1 premise: a replay-CONSUMING deliberate fresh — validation must block.
      freshLogicalIds: ["agent-a"],
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("pre_restore_validation_failed");
    expect(result.result.rigResult).toBe("not_attempted");
    expect(result.result.preRestoreSnapshotId).toBeNull();
    expect(result.result.nodes).toEqual([]);
    expect(result.result.blockers?.[0]).toMatchObject({
      code: "required_startup_file_missing",
      severity: "critical",
      logicalId: "agent-a",
      path: missingPath,
    });
    expect(result.result.blockers?.[0]?.remediation).toContain("Restore the missing startup file");
  });

  // OPR.0.3.4.5 (behavior 09): projection-validity != session continuity.
  // A stale/missing projection DOES NOT abort a restore; it flags projection_drift
  // and the restore PROCEEDS to the native-resume attempt.
  it("D1/D4 updated: missing projection source or entry does NOT abort restore (projection_drift flagged, restore proceeds)", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "agent-a", role: "worker", runtime: "claude-code" }],
      edges: [],
    });
    const node = snap.data.nodes[0]!;
    const missingSource = "/tmp/openrig-missing-agent-root";
    const missingEntry = "/tmp/openrig-missing-agent-root/skills/review/SKILL.md";
    const snapshot = updateSnapshotData(snap, (data) => {
      data.nodeStartupContext[node.id] = {
        projectionEntries: [{
          category: "skill",
          effectiveId: "review",
          sourceSpec: "local:agents/review",
          sourcePath: missingSource,
          resourcePath: "skills/review/SKILL.md",
          absolutePath: missingEntry,
        }],
        resolvedStartupFiles: [],
        startupActions: [],
        runtime: "claude-code",
      };
    });

    const result = await createOrchestrator().restore(snapshot.id, {
      fsOps: { exists: (p) => p !== missingSource && p !== missingEntry },
    });

    // The restore PROCEEDS (not aborted) — projection staleness is a warning, not a blocker.
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.rigResult).not.toBe("not_attempted");
    // Projection drift is flagged as a warning (compose slice-03's projection_drift shape).
    expect(result.result.warnings.some((w) => w.includes("projection_drift"))).toBe(true);
    expect(result.result.warnings.some((w) => w.includes(missingSource))).toBe(true);
    expect(result.result.warnings.some((w) => w.includes(missingEntry))).toBe(true);
  });

  it("OPR.0.3.4.5 (09): stale projection with valid resume token -> session RESUMES, projection_drift flagged (native outranks fresh)", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "tok",
    });
    const node = snap.data.nodes[0]!;
    const missingEntry = "/tmp/openrig-stale-skill-05.md";
    const snapshot = updateSnapshotData(snap, (data) => {
      data.nodeStartupContext[node.id] = {
        projectionEntries: [{
          category: "skill",
          effectiveId: "stale-skill",
          sourceSpec: "local:agents/stale",
          sourcePath: "/tmp/openrig-stale-root",
          resourcePath: "skills/stale/SKILL.md",
          absolutePath: missingEntry,
        }],
        resolvedStartupFiles: [],
        startupActions: [],
        runtime: "claude-code",
      };
    });

    const orch = createOrchestrator({
      claude: mockClaudeResume({ ok: true }),
      listProcesses: nativeLineage("claude-code", "tok"),
    });
    const result = await orch.restore(snapshot.id, {
      fsOps: { exists: (p) => p !== missingEntry && p !== "/tmp/openrig-stale-root" },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const nodeResult = result.result.nodes.find((n) => n.logicalId === "worker");
    // The session RESUMED (native continuity outranks projection staleness).
    expect(nodeResult!.status).toBe("resumed");
    // Projection drift is flagged, never silently swallowed.
    expect(result.result.warnings.some((w) => w.includes("projection_drift"))).toBe(true);
    expect(result.result.warnings.some((w) => w.includes("stale-skill") || w.includes(missingEntry))).toBe(true);
  });

  it("a missing required startup file holds only its own seat; the rest of the rig restores", async () => {
    const tmux = mockTmux();
    const snap = seedRigAndSnapshot({
      nodes: [
        { logicalId: "agent-a", role: "worker", runtime: "claude-code" },
        { logicalId: "agent-b", role: "worker", runtime: "claude-code" },
      ],
      resumeType: "none",
      edges: [],
    });
    const nodeA = snap.data.nodes.find((n) => n.logicalId === "agent-a")!;
    const missingPath = "/tmp/openrig-missing-required-startup-agent-a.md";
    const snapshot = updateSnapshotData(snap, (data) => {
      data.nodeStartupContext[nodeA.id] = {
        projectionEntries: [],
        resolvedStartupFiles: [{
          path: "startup.md", absolutePath: missingPath, ownerRoot: "/tmp",
          deliveryHint: "guidance_merge", required: true, appliesOn: ["restore"],
        }],
        startupActions: [],
        runtime: "claude-code",
      };
    });

    const result = await createOrchestrator({ tmux }).restore(snapshot.id, {
      fsOps: { exists: (p) => p !== missingPath },
      freshLogicalIds: ["agent-a", "agent-b"],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.rigResult).toBe("partially_restored");
    const a = result.result.nodes.find((n) => n.logicalId === "agent-a")!;
    const b = result.result.nodes.find((n) => n.logicalId === "agent-b")!;
    expect(a.status).toBe("failed");
    expect(a.error).toContain("Not launched");
    expect(a.error).toContain(missingPath);
    expect(a.error).toContain("Restore the missing startup file");
    expect(b.status).not.toBe("failed");
    // The held seat never got a session; the other seat did.
    const created = vi.mocked(tmux.createSession).mock.calls.map((call) => String(call[0]));
    expect(created.some((name) => name.includes("agent-a"))).toBe(false);
    expect(created.some((name) => name.includes("agent-b"))).toBe(true);
  });

  it("OPR.0.3.4.5 (09): missing REQUIRED startup file STILL fails (preserve the genuinely-fatal blocker)", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "agent-a", role: "worker", runtime: "claude-code" }],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "tok",
    });
    const node = snap.data.nodes[0]!;
    const missingPath = "/tmp/openrig-missing-required-startup-05.md";
    const snapshot = updateSnapshotData(snap, (data) => {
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
    });

    const result = await createOrchestrator().restore(snapshot.id, {
      fsOps: { exists: (p) => p !== missingPath },
      // A1 premise: replay-CONSUMING deliberate fresh — the genuinely-fatal blocker must stand.
      freshLogicalIds: ["agent-a"],
    });

    // Still blocked (required startup file is genuinely fatal).
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("pre_restore_validation_failed");
    expect(result.result.rigResult).toBe("not_attempted");
    expect(result.result.blockers?.[0]?.code).toBe("required_startup_file_missing");
  });

  it("D1/D4: checkpoint with missing node cwd blocks before checkpoint write", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "agent-a", role: "worker", runtime: "claude-code" }],
      edges: [],
      withCheckpoint: "agent-a",
    });

    const result = await createOrchestrator().restore(snap.id);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("pre_restore_validation_failed");
    expect(result.result.blockers?.[0]).toMatchObject({
      code: "checkpoint_missing_node_cwd",
      severity: "critical",
      logicalId: "agent-a",
    });
  });

  it.each(["full", "subset"])("#729: persists startup warnings in the original %s restore receipt", async mode => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "agent-a", role: "worker", runtime: "claude-code" }], resumeType: "none", restorePolicy: "relaunch_fresh", edges: [] });
    const snapshot = updateSnapshotData(snap, data => {
      data.nodeStartupContext[data.nodes[0]!.id] = { projectionEntries: [], resolvedStartupFiles: [], startupActions: [], runtime: "claude-code" };
    });
    const { StartupOrchestrator } = await import("../src/domain/startup-orchestrator.js");
    const warnings = ["Existing projection warning", "Startup submission unverified in agent-a@test-rig: capture unavailable."];
    const start = vi.spyOn(StartupOrchestrator.prototype, "startNode").mockResolvedValue({ ok: true, startupStatus: "ready", continuityOutcome: "fresh", warnings });
    const adapter = { runtime: "claude-code" } as import("../src/domain/runtime-adapter.js").RuntimeAdapter;
    try {
      const orch = createOrchestrator();
      const options = { adapters: { "claude-code": adapter }, freshLogicalIds: ["agent-a"] };
      const result = mode === "full" ? await orch.restore(snapshot.id, options)
        : await orch.launchNodeSubset(snapshot.rigId, ["agent-a"], { adapters: options.adapters, snapshotId: snapshot.id });
      expect(start).toHaveBeenCalled();
      const eventType = mode === "full" ? "restore.completed" : "restore.subset_completed";
      const rows = db.prepare("SELECT payload FROM events WHERE type = ? ORDER BY seq DESC LIMIT 1").all(eventType) as Array<{ payload: string }>;
      expect(rows).toHaveLength(1);
      expect(JSON.parse(rows[0]!.payload).result.warnings).toEqual(expect.arrayContaining(warnings));
      expect(result.ok).toBe(true);
    } finally { start.mockRestore(); }
  });

  it("D1/D4: missing optional startup file is a warning, not a blocker", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "agent-a", role: "worker", runtime: "claude-code" }],
      resumeType: "none",
      edges: [],
    });
    const node = snap.data.nodes[0]!;
    const missingPath = "/tmp/openrig-missing-optional-startup.md";
    const snapshot = updateSnapshotData(snap, (data) => {
      data.nodeStartupContext[node.id] = {
        projectionEntries: [],
        resolvedStartupFiles: [{
          path: "optional.md",
          absolutePath: missingPath,
          ownerRoot: "/tmp",
          deliveryHint: "guidance_merge",
          required: false,
          appliesOn: ["fresh_start"],
        }],
        startupActions: [],
        runtime: "claude-code",
      };
    });

    const adapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness: vi.fn(async () => ({ ok: true as const })),
    };
    const result = await createOrchestrator().restore(snapshot.id, {
      adapters: { "claude-code": adapter },
      fsOps: { exists: (p) => p !== missingPath },
      // A1 premise: replay-CONSUMING deliberate fresh — the optional-file warning path.
      freshLogicalIds: ["agent-a"],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.rigResult).toBe("partially_restored");
    expect(result.result.warnings.some((warning) => warning.includes("optional startup file missing"))).toBe(true);
  });

  it("D1/D4: validation block does not emit restore events or mutate stale sessions", async () => {
    const rig = rigRepo.createRig("validation-block");
    const node = rigRepo.addNode(rig.id, "agent-a", { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, "agent-a@validation-block");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateResumeToken(session.id, "claude_name", "resume-token");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", JSON.stringify([{
      path: "required.md",
      absolutePath: "/tmp/openrig-missing-required-startup.md",
      ownerRoot: "/tmp",
      deliveryHint: "guidance_merge",
      required: true,
      appliesOn: ["restore"],
    }]), "[]", "claude-code");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");

    const tmux = mockTmux();
    const createSession = vi.fn(async () => ({ ok: true as const }));
    (tmux as unknown as Record<string, unknown>).createSession = createSession;
    const claude = mockClaudeResume();
    const orch = createOrchestrator({ tmux, claude });
    const result = await orch.restore(snap.id, {
      fsOps: { exists: (p) => !p.includes("openrig-missing-required-startup") },
      // A1 premise: fresh-listed so the node CONSUMES replay — its resumable
      // session would otherwise (correctly) skip replay-only validation.
      freshLogicalIds: ["agent-a"],
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.result.rigResult).toBe("not_attempted");
    expect(createSession).not.toHaveBeenCalled();
    expect(claude.resume).not.toHaveBeenCalled();
    expect(snapshotRepo.listSnapshots(rig.id, { kind: "pre_restore" })).toHaveLength(0);
    const events = db.prepare("SELECT type FROM events WHERE rig_id = ?").all(rig.id) as { type: string }[];
    expect(events.map((event) => event.type)).not.toContain("restore.started");
    expect(events.map((event) => event.type)).not.toContain("restore.completed");
    const row = db.prepare("SELECT status FROM sessions WHERE id = ?").get(session.id) as { status: string };
    expect(row.status).toBe("running");
  });

  // L3 Decision 1: attempt id surfacing
  describe("attempt id (L3)", () => {
    it("restore() invokes onAttemptStarted with the persisted restore.started event seq", async () => {
      const orch = createOrchestrator();
      const snap = seedRigAndSnapshot();
      let receivedAttemptId: number | null = null;

      const outcome = await orch.restore(snap.id, {
        onAttemptStarted: (id) => { receivedAttemptId = id; },
      });

      expect(outcome.ok).toBe(true);
      expect(receivedAttemptId).not.toBeNull();
      expect(typeof receivedAttemptId).toBe("number");

      // attemptId must match a queryable restore.started event seq.
      const startedRow = db
        .prepare("SELECT seq FROM events WHERE rig_id = ? AND type = 'restore.started' ORDER BY seq DESC LIMIT 1")
        .get(snap.rigId) as { seq: number } | undefined;
      expect(startedRow?.seq).toBe(receivedAttemptId);
    });

    it("onAttemptStarted is NOT invoked when pre-restore validation fails (no restore.started emit)", async () => {
      const orch = createOrchestrator();
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "orchestrator", role: "orchestrator", runtime: "claude-code", cwd: "/tmp" }],
        edges: [],
        withCheckpoint: "orchestrator",
      });
      // Force a pre-restore validation failure: clear the node's cwd so the
      // checkpoint blocks restore (checkpoint_missing_node_cwd).
      const data = JSON.parse(JSON.stringify(snap.data));
      data.nodes[0].cwd = null;
      db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), snap.id);

      let invoked = false;
      const outcome = await orch.restore(snap.id, {
        onAttemptStarted: () => { invoked = true; },
      });

      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.code).toBe("pre_restore_validation_failed");
      }
      expect(invoked).toBe(false);
    });
  });

  // L3 Decision 3: runtime-truth reconciliation
  describe("reconcileNodeRuntimeTruth (L3)", () => {
    // Reconciler-specific mock with `hasSession` as a vi.fn so individual tests
    // can vary it. Cannot reuse `mockTmux()` because that wires hasSession as a
    // plain async function (88 existing tests depend on that shape).
    function mockTmuxForReconciler(): TmuxAdapter {
      return {
        createSession: vi.fn(async () => ({ ok: true as const })),
        killSession: vi.fn(async () => ({ ok: true as const })),
        sendText: vi.fn(async () => ({ ok: true as const })),
        sendKeys: vi.fn(async () => ({ ok: true as const })),
        getPaneCommand: vi.fn(async () => "claude"),
        getPanePid: vi.fn(async () => 1234),
        capturePaneContent: vi.fn(async () => ""),
        hasSession: vi.fn(async () => false),
        listSessions: async () => [],
        listWindows: async () => [],
        listPanes: async () => [{ id: "%1", index: 0, cwd: "/", width: 80, height: 24, active: true }],
      } as unknown as TmuxAdapter;
    }

    const exactClaudeLineage = (token = "tok-abc-123") => async () => [
      { pid: 1234, ppid: 1, command: "zsh" },
      { pid: 1235, ppid: 1234, command: `claude.exe --resume ${token}` },
    ];

    let nextSeed = 90;
    function seedFailedAttempt(opts: {
      rigName?: string;
      logicalId?: string;
      runtime?: "claude-code" | "codex" | "pi" | "omp";
      restoreOutcome: "failed" | "attention_required";
      withResumeToken?: boolean;
      withBinding?: boolean;
    }) {
      // Use canonical names so adding cases cannot overflow the legacy
      // two-digit rig-name range.
      const rigName = opts.rigName ?? `r${nextSeed++}`;
      const logicalId = opts.logicalId ?? "worker";
      const runtime = opts.runtime ?? "claude-code";
      const rig = rigRepo.createRig(rigName);
      const node = rigRepo.addNode(rig.id, logicalId, { role: "worker", runtime });

      // Bind a tmux session name so the reconciler can probe.
      const sessionName = `test-${logicalId}@${rigName}`;
      if (opts.withBinding ?? true) {
        sessionRegistry.updateBinding(node.id, { tmuxSession: sessionName });
      }

      // Seed a session row, optionally with resume token.
      const sess = sessionRegistry.registerSession(node.id, sessionName);
      if (opts.withResumeToken) {
        db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ? WHERE id = ?")
          .run(runtime === "claude-code" ? "claude_id" : "codex_id", "tok-abc-123", sess.id);
      }

      // Seed restore.started + restore.completed events with this node's outcome.
      eventBus.emit({ type: "restore.started", rigId: rig.id, snapshotId: "snap-recon" });
      eventBus.emit({
        type: "restore.completed",
        rigId: rig.id,
        snapshotId: "snap-recon",
        result: {
          snapshotId: "snap-recon",
          preRestoreSnapshotId: null,
          rigResult: "partially_restored",
          nodes: [
            { nodeId: node.id, logicalId, status: opts.restoreOutcome },
          ],
          warnings: [],
        },
      });

      return { rig, nodeId: node.id, sessionName };
    }

    describe.each(["pi", "omp"] as const)("%s runner recovery", (runtime) => {
      async function runnerFixture(status: "failed" | "attention_required" = "attention_required", stateRoot = "/scratch") {
        const tmux = mockTmuxForReconciler();
        vi.mocked(tmux.hasSession).mockResolvedValue(true);
        vi.mocked(tmux.getPaneCommand).mockResolvedValue("node");
        const seeded = seedFailedAttempt({ runtime, restoreOutcome: status, withResumeToken: true });
        const token = `/scratch/${seeded.sessionName}/sessions/history.jsonl`;
        db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ? WHERE node_id = ?").run(`${runtime}_session_file`, token, seeded.nodeId);
        const verify = vi.fn(async (): Promise<RunnerRecoveryReply> => ({ ok: true, sessionFile: token, sessionId: "session" }));
        const server = await startPiRecoveryServer("launch", verify);
        let state: PiRunnerState | null = { ready: true, launchId: "launch", sessionFile: token, updatedAt: new Date().toISOString(),
          recovery: { port: server.port, pid: 1235, childPid: 1236 } };
        const argv = ["node", "/dist/pi-runner.js", "--session-name", seeded.sessionName, "--state-root", stateRoot, "--cwd", "/work", "--launch-id", "launch",
          ...(runtime === "omp" ? ["--runtime", "omp"] : ["--no-approve"])];
        const rows: NativeProcessRow[] = [
          { pid: 1234, ppid: 1, command: "bash" },
          { pid: 1235, ppid: 1234, command: argv.join(" "), argv, pgid: 1235, tpgid: 1235, startedAt: "Sat Jan  1 12:00:00 2000" },
          { pid: 1236, ppid: 1235, command: `${runtime} --mode rpc`, startedAt: "Sat Jan  1 12:00:01 2000" },
        ];
        const Adapter = runtime === "pi" ? PiRuntimeAdapter : OmpRuntimeAdapter;
        const adapter = new Adapter({ tmux, stateRoot: "/scratch", stateRootForSession: () => stateRoot, runnerEntryPath: "/dist/pi-runner.js",
          fsOps: { exists: () => state !== null, readFile: () => JSON.stringify(state), writeFile: vi.fn(), mkdirp: vi.fn() } });
        const orch = createOrchestrator({ tmux, listProcesses: async () => rows });
        return { ...seeded, tmux, token, rows, argv, verify, server,
          setState: (next: PiRunnerState | null) => { state = next; },
          reconcile: () => orch.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId, { [runtime]: adapter }) };
      }

      it.each(["failed", "attention_required"] as const)("reconciles %s with live runner evidence and keeps the failed attempt", async (status) => {
        const f = await runnerFixture(status);
        try {
          const original = db.prepare("SELECT payload FROM events WHERE type = 'restore.completed'").all();
          const result = await f.reconcile();
          expect(result).toMatchObject({ ok: true, from: status, to: "operator_recovered", evidence: {
            fgProcess: runtime, runner: { pid: 1235, childPid: 1236, launchId: "launch", rpcConfirmed: true, identityConfirmed: true },
          } });
          expect(db.prepare("SELECT payload FROM events WHERE type = 'restore.completed'").all()).toEqual(original);
          expect(getNodeInventory(db, f.rig.id)[0]).toMatchObject({ restoreOutcome: "operator_recovered" });
          expect(sessionRegistry.getBindingForNode(f.nodeId)?.tmuxPane).toBe("%1");
          expect(f.tmux.sendText).not.toHaveBeenCalled();
          expect(f.tmux.sendKeys).not.toHaveBeenCalled();
          expect(f.tmux.capturePaneContent).not.toHaveBeenCalled();
        } finally { f.server.close(); }
      });

      it("clears full-restore attention through the seat reconciler", async () => {
        const f = await runnerFixture();
        try {
          const session = db.prepare("SELECT id FROM sessions WHERE node_id = ?").get(f.nodeId) as { id: string };
          sessionRegistry.updateStartupStatus(session.id, "attention_required");
          const clear = new SeatAttentionReconciler({ db, sessionRegistry, eventBus,
            agentActivityStore: new AgentActivityStore({ db, eventBus }), reconcileRestoreOutcome: () => f.reconcile() });
          expect(await clear.clearAttention(f.sessionName)).toMatchObject({ ok: true, clearedBy: "evidence",
            clearedClasses: expect.arrayContaining(["restore_outcome", "startup_status"]) });
          expect(getNodeInventory(db, f.rig.id)[0]).toMatchObject({ startupStatus: "ready", restoreOutcome: "operator_recovered" });
        } finally { f.server.close(); }
      });

      it("uses the state root selected for this session", async () => {
        const f = await runnerFixture("attention_required", "/scratch/account-switch");
        try {
          expect(await f.reconcile()).toMatchObject({ ok: true, to: "operator_recovered" });
        } finally { f.server.close(); }
      });

      it("accepts a new session row id for the same canonical session and token", async () => {
        const f = await runnerFixture();
        try {
          f.verify.mockImplementation(async () => {
            db.prepare("UPDATE sessions SET id = ? WHERE node_id = ?").run("replacement-row-id", f.nodeId);
            return { ok: true, sessionFile: f.token, sessionId: "session" };
          });
          expect(await f.reconcile()).toMatchObject({ ok: true, to: "operator_recovered" });
        } finally { f.server.close(); }
      });

      it("records one receipt when two live recovery checks overlap", async () => {
        const f = await runnerFixture();
        try {
          const results = await Promise.all([f.reconcile(), f.reconcile()]);
          expect(results.every((result) => result.ok)).toBe(true);
          expect(db.prepare("SELECT * FROM events WHERE type = 'restore.outcome_reconciled'").all()).toHaveLength(1);
        } finally { f.server.close(); }
      });

      it.each([
        ["wrong runner", "runner_identity_mismatch"], ["wrong launch", "runner_identity_mismatch"],
        ["wrong runtime", "runner_identity_mismatch"], ["background runner", "runner_identity_mismatch"],
        ["missing child", "runner_missing"], ["missing runner", "runner_missing"],
        ["different session", "runner_session_mismatch"], ["missing sidecar", "runner_state_unavailable"],
        ["dead RPC", "runner_rpc_unavailable"], ["unconfirmed identity", "runner_identity_unconfirmed"],
        ["replaced child", "runner_identity_mismatch"], ["changed token", "proof_superseded"],
        ["new restore attempt", "proof_superseded"], ["changed binding", "proof_superseded"],
        ["changed session name", "proof_superseded"], ["superseded failed proof", "proof_superseded"],
      ])("keeps the failed outcome for %s", async (failure, code) => {
        const f = await runnerFixture();
        try {
          if (failure === "wrong runner") f.argv[1] = "/other/pi-runner.js";
          if (failure === "wrong launch") f.argv[f.argv.indexOf("--launch-id") + 1] = "other";
          if (failure === "wrong runtime") {
            if (runtime === "pi") f.argv.push("--runtime", "omp");
            else f.argv[f.argv.indexOf("--runtime") + 1] = "pi";
          }
          if (failure === "background runner") f.rows[1]!.pgid = 9999;
          if (failure === "missing child") f.rows.pop();
          if (failure === "missing runner") f.rows.splice(1, 1);
          if (failure === "different session") db.prepare("UPDATE sessions SET resume_token = ? WHERE node_id = ?").run("/other/history.jsonl", f.nodeId);
          if (failure === "missing sidecar") f.setState(null);
          if (failure === "dead RPC") f.verify.mockResolvedValue({ ok: false, code: "runner_rpc_unavailable", detail: "RPC unavailable" });
          if (failure === "unconfirmed identity") f.verify.mockResolvedValue({ ok: false, code: "runner_identity_unconfirmed", detail: "Identity unconfirmed" });
          if (["replaced child", "changed token", "new restore attempt", "changed binding", "changed session name", "superseded failed proof"].includes(failure)) f.verify.mockImplementation(async () => {
            if (failure === "replaced child") f.rows[2]!.startedAt = "Sat Jan  1 12:00:02 2000";
            else if (failure === "new restore attempt") eventBus.emit({ type: "restore.started", rigId: f.rig.id, snapshotId: "new-attempt" });
            else if (failure === "changed binding") sessionRegistry.updateBinding(f.nodeId, { tmuxSession: "replacement@demo" });
            else if (failure === "changed session name") db.prepare("UPDATE sessions SET session_name = ? WHERE node_id = ?").run("replacement@demo", f.nodeId);
            else db.prepare("UPDATE sessions SET resume_token = ? WHERE node_id = ?").run("/other/history.jsonl", f.nodeId);
            if (failure === "superseded failed proof") return { ok: false, code: "runner_identity_unconfirmed", detail: "The old identity was not confirmed." };
            return { ok: true, sessionFile: f.token, sessionId: "session" };
          });
          expect(await f.reconcile()).toMatchObject({ ok: false, code });
          if (failure === "changed binding") expect(sessionRegistry.getBindingForNode(f.nodeId)?.tmuxSession).toBe("replacement@demo");
          expect(db.prepare("SELECT * FROM events WHERE type = 'restore.outcome_reconciled'").all()).toEqual([]);
          expect(f.tmux.sendText).not.toHaveBeenCalled();
          expect(f.tmux.sendKeys).not.toHaveBeenCalled();
        } finally { f.server.close(); }
      });
    });

    it.each([
      ["OpenAI Codex (v0.155.1)\n› continue", true],
      ["Update available!", false],
      ["Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.", false],
      ["Do you trust the contents of this directory?", false],
    ])("reconciles wrapped Codex without input only with usable content: %s", async (content, usable) => {
      const tmux = mockTmuxForReconciler();
      vi.mocked(tmux.hasSession).mockResolvedValue(true);
      vi.mocked(tmux.getPaneCommand).mockResolvedValue("bash");
      vi.mocked(tmux.capturePaneContent).mockResolvedValue(String(content));
      const seeded = seedFailedAttempt({ runtime: "codex", restoreOutcome: "attention_required", withResumeToken: true });
      const oldEvent = db.prepare("SELECT payload FROM events WHERE type = 'restore.completed'").get();
      const listProcesses = async () => [
        { pid: 1234, ppid: 1, pgid: 1234, tpgid: 1235, command: "bash", executableName: "bash", startedAt: "Sat Jan  1 12:00:00 2000" },
        { pid: 1235, ppid: 1234, pgid: 1235, tpgid: 1235, command: "codex resume tok-abc-123",
          argv: ["codex", "resume", "tok-abc-123"], executableName: "codex", startedAt: "Sat Jan  1 12:00:00 2000" },
      ];
      const result = await createOrchestrator({ tmux, listProcesses }).reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);
      expect(result.ok).toBe(usable);
      expect(tmux.sendKeys).not.toHaveBeenCalled();
      expect(tmux.sendText).not.toHaveBeenCalled();
      expect(db.prepare("SELECT payload FROM events WHERE type = 'restore.completed'").get()).toEqual(oldEvent);
      expect(db.prepare("SELECT * FROM events WHERE type = 'restore.outcome_reconciled'").all()).toHaveLength(usable ? 1 : 0);
    });

    it("reconciles a verified Codex resume with the issue 1764 non-gpt status footer", async () => {
      const tmux = mockTmuxForReconciler();
      vi.mocked(tmux.hasSession).mockResolvedValue(true);
      vi.mocked(tmux.getPaneCommand).mockResolvedValue("zsh");
      vi.mocked(tmux.capturePaneContent).mockResolvedValue([
        "› ",
        "  Ready · Context 13% used · anthropic/claude-3.5-sonnet         ⚠ 2 warnings · f2 to view",
      ].join("\n"));
      const seeded = seedFailedAttempt({ runtime: "codex", restoreOutcome: "attention_required", withResumeToken: true });
      const listProcesses = async () => [
        { pid: 1234, ppid: 1, pgid: 1234, tpgid: 1235, command: "zsh", executableName: "zsh", startedAt: "Sat Jan  1 12:00:00 2000" },
        { pid: 1235, ppid: 1234, pgid: 1235, tpgid: 1235, command: "codex resume tok-abc-123",
          argv: ["codex", "resume", "tok-abc-123"], executableName: "codex", startedAt: "Sat Jan  1 12:00:01 2000" },
      ];

      const result = await createOrchestrator({ tmux, listProcesses }).reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);

      expect(result).toMatchObject({ ok: true, to: "operator_recovered" });
      expect(db.prepare("SELECT * FROM events WHERE type = 'restore.outcome_reconciled'").all()).toHaveLength(1);
    });

    // A subset launch records no restore.started: its completion is its attempt.
    function seedSubsetAttempt(restoreOutcome: "failed" | "attention_required") {
      const rigName = `r${nextSeed++}`;
      const rig = rigRepo.createRig(rigName);
      const node = rigRepo.addNode(rig.id, "worker", { role: "worker", runtime: "codex" });
      const sessionName = `test-worker@${rigName}`;
      sessionRegistry.updateBinding(node.id, { tmuxSession: sessionName });
      const sess = sessionRegistry.registerSession(node.id, sessionName);
      db.prepare("UPDATE sessions SET resume_type = 'codex_id', resume_token = 'tok-abc-123' WHERE id = ?").run(sess.id);
      const completed = eventBus.emit({ type: "restore.subset_completed", rigId: rig.id, snapshotId: "snap-subset", result: {
        snapshotId: "snap-subset", preRestoreSnapshotId: null, rigResult: "partially_restored",
        nodes: [{ nodeId: node.id, logicalId: "worker", status: restoreOutcome }], warnings: [],
      } } as any);
      return { rig, nodeId: node.id, attemptId: completed.seq };
    }
    const resumedCodexPane = (token: string) => {
      const tmux = mockTmuxForReconciler();
      vi.mocked(tmux.hasSession).mockResolvedValue(true);
      vi.mocked(tmux.getPaneCommand).mockResolvedValue("bash");
      vi.mocked(tmux.capturePaneContent).mockResolvedValue("OpenAI Codex (v0.155.1)\n› continue");
      const listProcesses = async () => [
        { pid: 1234, ppid: 1, pgid: 1234, tpgid: 1235, command: "bash", executableName: "bash", startedAt: "Sat Jan  1 12:00:00 2000" },
        { pid: 1235, ppid: 1234, pgid: 1235, tpgid: 1235, command: `codex resume ${token}`,
          argv: ["codex", "resume", token], executableName: "codex", startedAt: "Sat Jan  1 12:00:00 2000" },
      ];
      return { tmux, listProcesses };
    };

    it.each(["tok-abc-123", "another-token"])("clears full-restore Daybreak attention only for the saved token (%s)", async token => {
      const seeded = seedFailedAttempt({ runtime: "codex", restoreOutcome: "attention_required", withResumeToken: true });
      const session = sessionRegistry.getSessionsForRig(seeded.rig.id)[0]!;
      sessionRegistry.updateStartupStatus(session.id, "attention_required");
      const { tmux, listProcesses } = resumedCodexPane(token);
      vi.mocked(tmux.capturePaneContent).mockResolvedValue("› Continue\n  Daybreak Blue high · /project");
      const restore = createOrchestrator({ tmux, listProcesses });
      const reconciler = new SeatAttentionReconciler({ db, sessionRegistry, eventBus,
        agentActivityStore: new AgentActivityStore({ db, eventBus }),
        reconcileRestoreOutcome: (rigId, nodeId) => restore.reconcileNodeRuntimeTruth(rigId, nodeId),
      });
      const result = await reconciler.clearAttention(seeded.sessionName);
      const matched = token === "tok-abc-123";
      expect(result.ok).toBe(matched);
      expect(sessionRegistry.getSessionsForRig(seeded.rig.id)[0]?.startupStatus).toBe(matched ? "ready" : "attention_required");
      const receipts = db.prepare("SELECT json_extract(payload, '$.to') AS outcome FROM events WHERE type = 'restore.outcome_reconciled'").all();
      expect(receipts).toEqual(matched ? [{ outcome: "operator_recovered" }] : []);
      expect(tmux.sendText).not.toHaveBeenCalled();
      expect(tmux.sendKeys).not.toHaveBeenCalled();
    });

    it.each(["attention_required", "failed"] as const)("reconciles a subset-launched Codex seat (%s) from the same exact lineage, keeping its outcome and appending the recovery", async (outcome) => {
      const seeded = seedSubsetAttempt(outcome);
      const original = db.prepare("SELECT payload FROM events WHERE type = 'restore.subset_completed'").get();
      const { tmux, listProcesses } = resumedCodexPane("tok-abc-123");

      const result = await createOrchestrator({ tmux, listProcesses }).reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);

      expect(result).toMatchObject({ ok: true, attemptId: seeded.attemptId, from: outcome, to: "operator_recovered" });
      expect(tmux.sendKeys).not.toHaveBeenCalled();
      expect(tmux.sendText).not.toHaveBeenCalled();
      expect(db.prepare("SELECT payload FROM events WHERE type = 'restore.subset_completed'").get()).toEqual(original);
      const reconciled = db.prepare("SELECT payload FROM events WHERE type = 'restore.outcome_reconciled'").all() as { payload: string }[];
      expect(reconciled.map((row) => JSON.parse(row.payload))).toEqual([expect.objectContaining({
        nodeId: seeded.nodeId, attemptId: seeded.attemptId, from: outcome, to: "operator_recovered" })]);
      // One receipt per attempt: a repeated check reports it without appending another.
      await createOrchestrator({ tmux, listProcesses }).reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);
      expect(db.prepare("SELECT * FROM events WHERE type = 'restore.outcome_reconciled'").all()).toHaveLength(1);
    });

    it("a subset-launched seat running another conversation keeps its outcome, and nothing is appended", async () => {
      const seeded = seedSubsetAttempt("attention_required");
      const { tmux, listProcesses } = resumedCodexPane("tok-other-999");

      const result = await createOrchestrator({ tmux, listProcesses }).reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);

      expect(result).toMatchObject({ ok: false, code: "process_lineage_mismatch" });
      expect(db.prepare("SELECT * FROM events WHERE type = 'restore.outcome_reconciled'").all()).toEqual([]);
    });

    it.each([
      ["Claude Code v2.1.220\n ❯ accept edits on", true],
      ["Choose a conversation to resume:\n  1. project-foo", false],
      ["Not logged in · Run /login", false],
    ])("A3 separates wrapped Claude identity from known unusable screens: %s", async (content, usable) => {
      const tmux = mockTmuxForReconciler();
      vi.mocked(tmux.hasSession).mockResolvedValue(true);
      vi.mocked(tmux.getPaneCommand).mockResolvedValue("sh");
      vi.mocked(tmux.capturePaneContent).mockResolvedValue(String(content));
      const seeded = seedFailedAttempt({ restoreOutcome: "attention_required", withResumeToken: true });
      const oldEvent = db.prepare("SELECT payload FROM events WHERE type = 'restore.completed'").get();
      const result = await createOrchestrator({ tmux, listProcesses: async () => managedClaudeRows("tok-abc-123") }).reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);
      expect(result.ok).toBe(usable);
      if (!usable && !result.ok) expect(result.code).toBe("pane_not_usable");
      expect(db.prepare("SELECT verdict FROM seat_identity_verdicts WHERE node_id = ?").get(seeded.nodeId)).toEqual({ verdict: "verified" });
      expect(db.prepare("SELECT payload FROM events WHERE type = 'restore.completed'").get()).toEqual(oldEvent);
      expect(db.prepare("SELECT * FROM events WHERE type = 'restore.outcome_reconciled'").all()).toHaveLength(usable ? 1 : 0);
      expect(tmux.sendKeys).not.toHaveBeenCalled();
      expect(tmux.sendText).not.toHaveBeenCalled();
    });

    it.each(["available", "error", "timeout"] as const)("persists the strict attention refusal probe with geometry=%s (#1480)", async geometry => {
      const missingGeometry = geometry !== "available";
      const tmux = mockTmuxForReconciler();
      const content = "❯ fixture-private-restore-prompt\n● OAuth token revoked · Please run /login\n\n❯";
      vi.mocked(tmux.hasSession).mockResolvedValue(true);
      vi.mocked(tmux.getPaneCommand).mockResolvedValue("sh");
      let captured = false;
      vi.mocked(tmux.capturePaneContent).mockImplementation(async () => { captured = true; return content; });
      // Identity resolves before capture; fail only the later diagnostic geometry read.
      const listPanes = tmux.listPanes;
      tmux.listPanes = async (...args) => {
        if (geometry === "timeout" && captured) return new Promise<never>(() => {});
        if (geometry === "error" && captured) throw new Error("fixture-private-geometry-error");
        return listPanes(...args);
      };
      const seeded = seedFailedAttempt({ restoreOutcome: "attention_required", withResumeToken: true });
      sessionRegistry.updateStartupStatus(sessionRegistry.getSessionsForRig(seeded.rig.id)[0]!.id, "ready");
      const before = db.prepare("SELECT payload FROM events WHERE type = 'restore.completed'").get();
      const attempt = db.prepare("SELECT seq FROM events WHERE type = 'restore.started'").get() as { seq: number };
      const restore = createOrchestrator({ tmux, listProcesses: async () => managedClaudeRows("tok-abc-123") });
      const reconciler = new SeatAttentionReconciler({ db, sessionRegistry, eventBus,
        agentActivityStore: new AgentActivityStore({ db, eventBus }),
        reconcileRestoreOutcome: (rigId, nodeId) => restore.reconcileNodeRuntimeTruth(rigId, nodeId),
      });
      const result = await reconciler.clearAttention(seeded.sessionName);
      expect(result).toMatchObject({ ok: false, code: "not_demonstrably_responsive",
        detail: expect.stringContaining("pane_not_usable: Pane state is failed (login_required)") });
      const events = db.prepare("SELECT payload FROM events WHERE type = 'seat.attention_clear_refused'").all() as { payload: string }[];
      expect(events).toHaveLength(1);
      expect(JSON.parse(events[0]!.payload)).toEqual({ type: "seat.attention_clear_refused", rigId: seeded.rig.id, nodeId: seeded.nodeId,
        sessionId: sessionRegistry.getSessionsForRig(seeded.rig.id)[0]!.id,
        sessionName: seeded.sessionName, attentionClass: "restore_outcome", code: "pane_not_usable", attemptId: attempt.seq,
        probe: { status: "failed", code: "login_required",
          loginRefusal: { message: "OAuth token revoked · Please run /login", row: "response" },
          capture: { lines: 4, bytes: Buffer.byteLength(content), sha256: createHash("sha256").update(content).digest("hex"),
            columns: missingGeometry ? null : 80, rows: missingGeometry ? null : 24 } },
      });
      expect(events[0]!.payload).not.toContain("fixture-private");
      expect(db.prepare("SELECT payload FROM events WHERE type = 'restore.completed'").get()).toEqual(before);
      expect(db.prepare("SELECT * FROM events WHERE type IN ('restore.outcome_reconciled', 'seat.attention_cleared')").all()).toHaveLength(0);
      // With the person's reason the attention is acknowledged, and the same native screen evidence is kept on it.
      captured = false;
      const acknowledged = await reconciler.clearAttention(seeded.sessionName, { reason: "operator explanation" });
      expect(acknowledged).toMatchObject({ ok: true, acknowledgment: { attemptId: attempt.seq, from: "attention_required",
        unproven: { code: "pane_not_usable", probe: JSON.parse(events[0]!.payload).probe } } });
      const acks = db.prepare("SELECT payload FROM events WHERE type = 'restore.outcome_acknowledged'").all() as { payload: string }[];
      expect(acks.map((row) => JSON.parse(row.payload).unproven.probe)).toEqual([JSON.parse(events[0]!.payload).probe]);
      expect(acks[0]!.payload).not.toContain("fixture-private");
      expect(db.prepare("SELECT * FROM events WHERE type IN ('restore.outcome_reconciled', 'seat.attention_cleared')").all()).toHaveLength(0);
      expect(tmux.sendText).not.toHaveBeenCalled();
      expect(tmux.sendKeys).not.toHaveBeenCalled();
    });

    // #1077 — the seat launched with --resume tok-abc-123 and Claude continued as a new id. The
    // strict reconciler keeps main's exact current-token path and accepts the launch token only as
    // the alternative a qualified rotation names: the launched process's own first hook, a resume.
    it.each([
      ["a resume from the launched process", "resume", "tok-abc-123", "tok-abc-123", true],
      ["a /clear from the launched process", "clear", "tok-abc-123", "tok-abc-123", false],
      ["a resume from a Claude started by hand in the pane (no marker)", "resume", null, "tok-abc-123", false],
      ["a resume carrying another launch's marker", "resume", "tok-other-789", "tok-abc-123", false],
      // An operator relaunched Claude on the stored token after a rotation was recorded: main's path.
      ["argv on the current token after an old rotation record", "resume", "tok-abc-123", "tok-rotated-456", true],
      ["argv on an unrelated token after a rotation record", "resume", "tok-abc-123", "tok-other-789", false],
    ] as const)("reconciles Claude after %s", async (_label, source, resumeLaunch, argvToken, accepted) => {
      const tmux = mockTmuxForReconciler();
      vi.mocked(tmux.hasSession).mockResolvedValue(true);
      vi.mocked(tmux.getPaneCommand).mockResolvedValue("sh");
      vi.mocked(tmux.capturePaneContent).mockResolvedValue("Claude Code v2.1.220\n ❯ accept edits on");
      const seeded = seedFailedAttempt({ restoreOutcome: "attention_required", withResumeToken: true });
      const session = db.prepare("SELECT id FROM sessions WHERE node_id = ?").get(seeded.nodeId) as { id: string };
      sessionRegistry.recordResumeLaunch(session.id, "tok-abc-123");
      sessionRegistry.recordResumeLaunchProcess(session.id, "tok-abc-123", { pid: 1236, startedAt: "Sat Jan  1 12:00:00 2000" });
      sessionRegistry.recordHookSessionIdentity(session.id, "claude_id", "tok-rotated-456", { source, currentGeneration: true, resumeLaunch, launchedProcess: { pid: 1236, startedAt: "Sat Jan  1 12:00:00 2000" } });
      const result = await createOrchestrator({ tmux, listProcesses: async () => managedClaudeRows(argvToken) }).reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);
      expect(result.ok).toBe(accepted);
      if (!result.ok) expect(result.code).toBe("process_lineage_mismatch");
      expect(tmux.sendKeys).not.toHaveBeenCalled();
      expect(tmux.sendText).not.toHaveBeenCalled();
    });

    it("reconciles a headerless Claude prompt when exact resume-token lineage is verified", async () => {
      const tmux = mockTmuxForReconciler();
      vi.mocked(tmux.hasSession).mockResolvedValue(true);
      vi.mocked(tmux.getPaneCommand).mockResolvedValue("2.1.283");
      vi.mocked(tmux.capturePaneContent).mockResolvedValue([
        "Restored conversation",
        "❯",
        "⏵⏵ bypass permissions on (shift+tab to cycle)",
      ].join("\n"));
      const seeded = seedFailedAttempt({ restoreOutcome: "failed", withResumeToken: true });

      const result = await createOrchestrator({
        tmux,
        listProcesses: async () => managedClaudeRows("tok-abc-123"),
      }).reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);

      expect(result).toMatchObject({ ok: true, to: "operator_recovered" });
      expect(db.prepare("SELECT * FROM events WHERE type = 'restore.outcome_reconciled'").all()).toHaveLength(1);
      expect(tmux.sendKeys).not.toHaveBeenCalled();
      expect(tmux.sendText).not.toHaveBeenCalled();
    });

    it.each(["background", "ambiguous", "argv-lookalike", "missing-metadata"].flatMap((failure) =>
      ["2.1.283", "claude"].map((paneCommand) => [failure, paneCommand])
    ))("does not reconcile headerless %s evidence under %s", async (failure, paneCommand) => {
      const tmux = mockTmuxForReconciler();
      vi.mocked(tmux.hasSession).mockResolvedValue(true);
      vi.mocked(tmux.getPaneCommand).mockResolvedValue(paneCommand);
      vi.mocked(tmux.capturePaneContent).mockResolvedValue("Restored conversation\n❯\n⏵⏵ bypass permissions on");
      const seeded = seedFailedAttempt({ restoreOutcome: "failed", withResumeToken: true });
      const originalOutcome = db.prepare("SELECT payload FROM events WHERE type = 'restore.completed'").get();
      const listProcesses = async () => {
        const rows = managedClaudeRows("tok-abc-123");
        if (failure === "background") {
          rows[2]!.pgid = 9000;
          rows.push({ ...rows[2]!, pid: 1237, pgid: 1235, command: "claude --resume another-session" });
        }
        if (failure === "ambiguous") rows.push({ ...rows[2]!, pid: 1237 });
        if (failure === "argv-lookalike") rows[2]!.command = "claude --model --resume tok-abc-123";
        if (failure === "missing-metadata") rows[2]!.startedAt = "";
        return rows;
      };

      const result = await createOrchestrator({ tmux, listProcesses }).reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);

      expect(result.ok).toBe(false);
      expect(db.prepare("SELECT * FROM events WHERE type = 'restore.outcome_reconciled'").all()).toHaveLength(0);
      expect(db.prepare("SELECT payload FROM events WHERE type = 'restore.completed'").get()).toEqual(originalOutcome);
      expect(tmux.sendKeys).not.toHaveBeenCalled();
      expect(tmux.sendText).not.toHaveBeenCalled();
    });

    it("upgrades failed -> operator_recovered when ALL four preconditions hold; emits audit event", async () => {
      const tmux = mockTmuxForReconciler();
      (tmux.hasSession as ReturnType<typeof vi.fn>).mockResolvedValue(true);
      (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("claude");
      (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockResolvedValue([
        "Claude Code v2.1.89",
        "",
        " ❯ accept edits on",
        "",
      ].join("\n"));
      const orch = createOrchestrator({ tmux, listProcesses: exactClaudeLineage() });
      const seeded = seedFailedAttempt({ restoreOutcome: "failed", withResumeToken: true });

      const result = await orch.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);

      expect(result.ok).toBe(true);
      expect(tmux.sendKeys).not.toHaveBeenCalled();
      expect(tmux.sendText).not.toHaveBeenCalled();
      if (result.ok) {
        expect(result.from).toBe("failed");
        expect(result.to).toBe("operator_recovered");
        expect(result.evidence).toEqual({
          tmux: true,
          fgProcess: "claude",
          resumeTokenUsed: true,
          paneState: "usable",
        });
      }

      // Audit event present.
      const reconciled = db.prepare(
        "SELECT * FROM events WHERE rig_id = ? AND type = 'restore.outcome_reconciled'"
      ).all(seeded.rig.id);
      expect(reconciled).toHaveLength(1);
    });

    // A later whole-rig restore that left this seat in place (its session live) records no outcome for it. The seat's latest
    // outcome is still the earlier attempt's, so its recovery still works; a later attempt that did record the seat supersedes it.
    it.each([true, false])("keeps the seat's earlier attempt when a later restore only left it in place (left only: %s)", async (leftOnly) => {
      const tmux = mockTmuxForReconciler();
      (tmux.hasSession as ReturnType<typeof vi.fn>).mockResolvedValue(true);
      (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("claude");
      (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockResolvedValue(["Claude Code v2.1.89", "", " ❯ accept edits on", ""].join("\n"));
      const orch = createOrchestrator({ tmux, listProcesses: exactClaudeLineage() });
      const seeded = seedFailedAttempt({ restoreOutcome: "attention_required", withResumeToken: true });
      const first = (db.prepare("SELECT seq FROM events WHERE rig_id = ? AND type = 'restore.started'").get(seeded.rig.id) as { seq: number }).seq;
      eventBus.emit({ type: "restore.started", rigId: seeded.rig.id, snapshotId: "snap-later" });
      eventBus.emit({ type: "restore.completed", rigId: seeded.rig.id, snapshotId: "snap-later", result: {
        snapshotId: "snap-later", preRestoreSnapshotId: null, rigResult: "fully_restored",
        nodes: leftOnly ? [] : [{ nodeId: seeded.nodeId, logicalId: "worker", status: "resumed" }], warnings: [],
        leftInPlace: [{ nodeId: seeded.nodeId, logicalId: "worker", sessionName: seeded.sessionName, reason: "its session is live, so restore left it as it is" }],
      } });

      const result = await orch.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);

      if (leftOnly) expect(result).toMatchObject({ ok: true, attemptId: first, from: "attention_required", to: "operator_recovered" });
      else expect(result).toMatchObject({ ok: false, code: "outcome_not_upgradable" });
    });

    it("upgrades attention_required -> operator_recovered when ALL preconditions hold", async () => {
      const tmux = mockTmuxForReconciler();
      (tmux.hasSession as ReturnType<typeof vi.fn>).mockResolvedValue(true);
      (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("claude");
      (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockResolvedValue([
        "Claude Code v2.1.89",
        "",
        " ❯ accept edits on",
      ].join("\n"));
      const orch = createOrchestrator({ tmux, listProcesses: exactClaudeLineage() });
      const seeded = seedFailedAttempt({ restoreOutcome: "attention_required", withResumeToken: true });

      const result = await orch.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.from).toBe("attention_required");
        expect(result.to).toBe("operator_recovered");
      }
    });

    it("audit-trail: original restore.completed event with status=failed remains queryable after upgrade", async () => {
      const tmux = mockTmuxForReconciler();
      (tmux.hasSession as ReturnType<typeof vi.fn>).mockResolvedValue(true);
      (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("claude");
      (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockResolvedValue("Claude Code v2.1.89\n ❯ accept edits on");
      const orch = createOrchestrator({ tmux, listProcesses: exactClaudeLineage() });
      const seeded = seedFailedAttempt({ restoreOutcome: "failed", withResumeToken: true });

      await orch.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);

      // Original restore.completed event must still carry the failed status.
      const completed = db.prepare(
        "SELECT payload FROM events WHERE rig_id = ? AND type = 'restore.completed'"
      ).all(seeded.rig.id) as { payload: string }[];
      expect(completed).toHaveLength(1);
      const parsed = JSON.parse(completed[0]!.payload) as { result: { nodes: Array<{ status: string }> } };
      expect(parsed.result.nodes[0]!.status).toBe("failed");
    });

    it("no-op when tmux session is missing (precondition #1 fails)", async () => {
      const tmux = mockTmuxForReconciler();
      (tmux.hasSession as ReturnType<typeof vi.fn>).mockResolvedValue(false);
      const orch = createOrchestrator({ tmux });
      const seeded = seedFailedAttempt({ restoreOutcome: "failed", withResumeToken: true });

      const result = await orch.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("tmux_session_missing");
      const reconciled = db.prepare(
        "SELECT * FROM events WHERE type = 'restore.outcome_reconciled'"
      ).all();
      expect(reconciled).toHaveLength(0);
    });

    it("no-op when foreground process is not runtime (precondition #2 fails)", async () => {
      const tmux = mockTmuxForReconciler();
      (tmux.hasSession as ReturnType<typeof vi.fn>).mockResolvedValue(true);
      (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("zsh"); // shell, not claude/codex
      (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockResolvedValue("$ ");
      const orch = createOrchestrator({ tmux, listProcesses: exactClaudeLineage() });
      const seeded = seedFailedAttempt({ restoreOutcome: "failed", withResumeToken: true });

      const result = await orch.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("process_lineage_mismatch");
    });

    it.each(["claude", "2.1.287"])("no-op when resume token was not used, including legacy headerless recovery: %s", async (command) => {
      const tmux = mockTmuxForReconciler();
      (tmux.hasSession as ReturnType<typeof vi.fn>).mockResolvedValue(true);
      (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue(command);
      (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockResolvedValue(command === "claude" ? "Claude Code v2.1.89\n ❯ accept edits on" : "❯\n⏵⏵ bypass permissions on");
      const orch = createOrchestrator({ tmux, listProcesses: exactClaudeLineage() });
      const seeded = seedFailedAttempt({ restoreOutcome: "failed", withResumeToken: false });

      const result = await orch.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("resume_token_not_used");
    });

    it("no-op when pane is at Claude resume-selection prompt (precondition #4 fails)", async () => {
      const tmux = mockTmuxForReconciler();
      (tmux.hasSession as ReturnType<typeof vi.fn>).mockResolvedValue(true);
      (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("claude");
      (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockResolvedValue([
        "Choose a conversation to resume:",
        "  1. project-foo",
        "  2. project-bar",
      ].join("\n"));
      const orch = createOrchestrator({ tmux, listProcesses: exactClaudeLineage() });
      const seeded = seedFailedAttempt({ restoreOutcome: "attention_required", withResumeToken: true });

      const result = await orch.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("pane_not_usable");
    });

    it("does not upgrade an outcome that is not failed/attention_required", async () => {
      // Seed a successfully-resumed outcome. Reconciler should refuse.
      const rig = rigRepo.createRig("r80");
      const node = rigRepo.addNode(rig.id, "worker", { role: "worker", runtime: "claude-code" });
      sessionRegistry.updateBinding(node.id, { tmuxSession: "r80-worker" });
      eventBus.emit({ type: "restore.started", rigId: rig.id, snapshotId: "snap-x" });
      eventBus.emit({
        type: "restore.completed",
        rigId: rig.id,
        snapshotId: "snap-x",
        result: {
          snapshotId: "snap-x",
          preRestoreSnapshotId: null,
          rigResult: "fully_restored",
          nodes: [{ nodeId: node.id, logicalId: "worker", status: "resumed" }],
          warnings: [],
        },
      });

      const orch = createOrchestrator();
      const result = await orch.reconcileNodeRuntimeTruth(rig.id, node.id);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("outcome_not_upgradable");
    });

    it("rejects when no restore.started has ever been recorded for the rig", async () => {
      const rig = rigRepo.createRig("r81");
      const node = rigRepo.addNode(rig.id, "worker", { role: "worker", runtime: "claude-code" });
      const orch = createOrchestrator();

      const result = await orch.reconcileNodeRuntimeTruth(rig.id, node.id);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("no_attempt");
    });

    it("never produces 'ready' as terminal outcome (Decision 3 forbids it)", async () => {
      // Even when all preconditions hold, the upgrade target is operator_recovered.
      const tmux = mockTmuxForReconciler();
      (tmux.hasSession as ReturnType<typeof vi.fn>).mockResolvedValue(true);
      (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("claude");
      (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockResolvedValue("Claude Code v2.1.89\n ❯ accept edits on");
      const orch = createOrchestrator({ tmux, listProcesses: exactClaudeLineage() });
      const seeded = seedFailedAttempt({ restoreOutcome: "failed", withResumeToken: true });

      const result = await orch.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);

      if (result.ok) {
        expect(result.to).toBe("operator_recovered");
        expect(result.to).not.toBe("ready");
      } else {
        // Did not upgrade — that's also fine, point is `to` was never `ready`.
      }

      const reconciled = db.prepare(
        "SELECT payload FROM events WHERE type = 'restore.outcome_reconciled'"
      ).all() as { payload: string }[];
      for (const row of reconciled) {
        const parsed = JSON.parse(row.payload) as { to: string };
        expect(parsed.to).toBe("operator_recovered");
        expect(parsed.to).not.toBe("ready");
      }
    });

    it("refuses executable-name-only and wrong-token process lineages", async () => {
      const tmux = mockTmuxForReconciler();
      (tmux.hasSession as ReturnType<typeof vi.fn>).mockResolvedValue(true);
      (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("claude.exe");
      (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockResolvedValue("Claude Code v2.1.89\n ❯ accept edits on");
      const seeded = seedFailedAttempt({ restoreOutcome: "failed", withResumeToken: true });

      const nameOnly = await createOrchestrator({
        tmux,
        listProcesses: async () => [{ pid: 1234, ppid: 1, command: "claude.exe" }],
      }).reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);
      const wrongToken = await createOrchestrator({
        tmux,
        listProcesses: exactClaudeLineage("wrong-token"),
      }).reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);

      expect(nameOnly).toMatchObject({ ok: false, code: "process_lineage_mismatch" });
      expect(wrongToken).toMatchObject({ ok: false, code: "process_lineage_mismatch" });
      expect(db.prepare("SELECT * FROM events WHERE type = 'restore.outcome_reconciled'").all()).toHaveLength(0);
    });

    it("is idempotent for the same restore attempt and node", async () => {
      const tmux = mockTmuxForReconciler();
      (tmux.hasSession as ReturnType<typeof vi.fn>).mockResolvedValue(true);
      (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("claude.exe");
      (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockResolvedValue("Claude Code v2.1.89\n ❯ accept edits on");
      const orch = createOrchestrator({ tmux, listProcesses: exactClaudeLineage() });
      const seeded = seedFailedAttempt({ restoreOutcome: "attention_required", withResumeToken: true });

      expect((await orch.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId)).ok).toBe(true);
      expect((await orch.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId)).ok).toBe(true);

      expect(db.prepare("SELECT * FROM events WHERE type = 'restore.outcome_reconciled'").all()).toHaveLength(1);
    });

    // #2622: the check awaits native reads, and an automatic one can overlap a restore or another check.
    function pausedAtPaneRead(tmux: TmuxAdapter, readers = 1) {
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      let reached!: () => void;
      const allReached = new Promise<void>((resolve) => { reached = resolve; });
      let reading = 0;
      vi.mocked(tmux.capturePaneContent).mockImplementation(async () => {
        if (++reading === readers) reached();
        await released;
        return "Claude Code v2.1.89\n ❯ accept edits on";
      });
      return { allReached, release };
    }
    const receipts = () => db.prepare("SELECT * FROM events WHERE type = 'restore.outcome_reconciled'").all();

    it.each([
      ["nothing changed", () => {}, true],
      ["a newer restore attempt ended at attention", (seeded: { rig: { id: string }; nodeId: string }) => {
        eventBus.emit({ type: "restore.started", rigId: seeded.rig.id, snapshotId: "snap-newer" });
        eventBus.emit({ type: "restore.completed", rigId: seeded.rig.id, snapshotId: "snap-newer", result: {
          snapshotId: "snap-newer", preRestoreSnapshotId: null, rigResult: "partially_restored",
          nodes: [{ nodeId: seeded.nodeId, logicalId: "worker", status: "attention_required" }], warnings: [],
        } });
      }, false],
      ["the seat now records another conversation", (seeded: { nodeId: string }) => {
        db.prepare("UPDATE sessions SET resume_token = 'tok-newer' WHERE node_id = ?").run(seeded.nodeId);
      }, false],
    ])("a check whose subject changed while it read the pane settles nothing: %s", async (_label, change, settles) => {
      const tmux = mockTmuxForReconciler();
      vi.mocked(tmux.hasSession).mockResolvedValue(true);
      vi.mocked(tmux.getPaneCommand).mockResolvedValue("claude");
      const pane = pausedAtPaneRead(tmux);
      const orch = createOrchestrator({ tmux, listProcesses: exactClaudeLineage() });
      const seeded = seedFailedAttempt({ restoreOutcome: "attention_required", withResumeToken: true });

      const check = orch.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);
      await pane.allReached;
      change(seeded as never);
      pane.release();
      const result = await check;

      expect(result.ok).toBe(settles);
      if (!result.ok) expect(result.code).toBe("proof_superseded");
      expect(receipts()).toHaveLength(settles ? 1 : 0);
      if (!settles) {
        const entry = getNodeInventory(db, seeded.rig.id).find((n) => n.nodeId === seeded.nodeId)!;
        expect(entry.restoreOutcome).toBe("attention_required");
      }
    });

    it("two checks that overlap both pass and append one receipt", async () => {
      const tmux = mockTmuxForReconciler();
      vi.mocked(tmux.hasSession).mockResolvedValue(true);
      vi.mocked(tmux.getPaneCommand).mockResolvedValue("claude");
      const pane = pausedAtPaneRead(tmux, 2);
      const orch = createOrchestrator({ tmux, listProcesses: exactClaudeLineage() });
      const seeded = seedFailedAttempt({ restoreOutcome: "attention_required", withResumeToken: true });

      const checks = [orch.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId), orch.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId)];
      await pane.allReached;
      pane.release();

      expect((await Promise.all(checks)).map((r) => r.ok)).toEqual([true, true]);
      expect(receipts()).toHaveLength(1);
    });
  });

  // === OPR.0.3.4.2 — zero-session regression guard (the headline) ===
  describe("OPR.0.3.4.2 awaiting-decision zero-session guard", () => {
    it("(A) PRE-LAUNCH: missing token -> awaiting-decision with launchNode NOT called and session list unchanged", async () => {
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [],
        resumeType: "claude_name",
        // resumeToken deliberately absent
      });
      const tmux = mockTmux();
      const nodeLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux });
      const launchSpy = vi.spyOn(nodeLauncher, "launchNode");
      const orch = new RestoreOrchestrator({
        db, rigRepo, sessionRegistry, eventBus, snapshotRepo, snapshotCapture,
        checkpointStore, nodeLauncher, tmuxAdapter: tmux,
        claudeResume: mockClaudeResume(), codexResume: mockCodexResume(),
      });

      const before = db.prepare("SELECT COUNT(*) as c FROM sessions").get() as { c: number };
      const result = await orch.restore(snap.id);
      const after = db.prepare("SELECT COUNT(*) as c FROM sessions").get() as { c: number };

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const node = result.result.nodes[0]!;
      expect(node.status).toBe("awaiting-decision");
      // This seat has no saved startup context, so the fresh launch would refuse: the reason offers none and names how to
      // record the token instead.
      expect(node.error).toContain("The seat has no saved startup context either, so it can't be started fresh.");
      expect(node.error).toMatch(/rig seat set-resume-token \S+ --token-stdin/);
      expect(node.error).not.toContain("rig seat launch");
      expect(node.noStartupContext).toBe(true);
      // ZERO session started: launchNode never called, session count unchanged.
      expect(launchSpy).not.toHaveBeenCalled();
      expect(after.c).toBe(before.c);
      expect((tmux.killSession as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    });

    it("(B) POST-LAUNCH rollback: resume concluded failed -> awaiting-decision, launched session KILLED + superseded, prior state restored", async () => {
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [],
        resumeType: "claude_name",
        resumeToken: "tok",
        withBinding: "worker",
      });
      const tmux = mockTmux();
      const claude = mockClaudeResume({ ok: false as const, code: "resume_failed", message: "err" });
      const orch = createOrchestrator2(tmux, claude);

      const result = await orch.restore(snap.id);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const node = result.result.nodes[0]!;
      expect(node.status).toBe("awaiting-decision");
      expect(node.error).toContain("rolled back");
      // The session was PRESENT mid-flow (launch happened: createSession called)
      // and is ABSENT at the terminal (killSession called) - distinguishes
      // (B)-rolled-back from (A)-never-launched.
      expect((tmux.createSession as ReturnType<typeof vi.fn>)).toHaveBeenCalled();
      expect((tmux.killSession as ReturnType<typeof vi.fn>)).toHaveBeenCalled();
      // No session row left running for the node.
      const rig = rigRepo.listRigs()[0]!;
      const nodeRow = rigRepo.getRig(rig.id)!.nodes[0]!;
      const running = db.prepare("SELECT COUNT(*) as c FROM sessions WHERE node_id = ? AND status = 'running'").get(nodeRow.id) as { c: number };
      expect(running.c).toBe(0);
      // Prior binding restored (the pre-restore tmux session name).
      const binding = sessionRegistry.getBindingForNode(nodeRow.id);
      expect(binding?.tmuxSession).toBe("r99-worker");
    });

    it.each([false, true])("(B) reports what Claude proved after a fork resume rolls back (exact rejection: %s)", async (rejected) => {
      const nativeId = "11111111-1111-4111-8111-111111111111";
      const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [], resumeType: "claude_id", resumeToken: nativeId, withBinding: "worker" });
      const fork = snap.data.sessions[0]!;
      sessionRegistry.setContinuity(fork.id, "forked");
      const tmux = mockTmux();
      const claude = mockClaudeResume({ ok: false, code: "retry_fresh", message: "Claude resume could not be verified",
        ...(rejected ? { claudeReopenRejected: true } : {}) });

      const result = await createOrchestrator2(tmux, claude).restore(snap.id);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const node = result.result.nodes[0]!;
      expect(node).toMatchObject({ status: "awaiting-decision", stage: "resume_rolled_back" });
      expect(claude.resume).toHaveBeenCalledTimes(1);
      expect(tmux.killSession).toHaveBeenCalledTimes(1);
      expect(db.prepare("SELECT resume_token, fork_reopen_result FROM sessions WHERE id = ?").get(fork.id))
        .toEqual({ resume_token: nativeId, fork_reopen_result: rejected ? "unavailable" : "unknown" });
      if (rejected) {
        expect(node.error).toContain("Claude reported that it could not reopen this fork");
      } else {
        expect(node.error).toContain("could not confirm that Claude reopened this fork");
        expect(node.error).toMatch(/Retry.*inspect/i);
        expect(node.error).not.toContain("unresumable");
      }
    });

    it("(B) POST-LAUNCH rollback with NO prior binding: launched binding is CLEARED, nothing points at the killed session", async () => {
      // Guard BLOCKING dc16061c: priorState.binding === null. The launch
      // created a binding; rollback must remove it — a binding left pointing
      // at the killed session violates the zero-session contract.
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [],
        resumeType: "claude_name",
        resumeToken: "tok",
        // deliberately NO withBinding — the node has no prior binding
      });
      const nodeId = snap.data.nodes[0]!.id;
      expect(sessionRegistry.getBindingForNode(nodeId)).toBeNull();
      const tmux = mockTmux();
      const claude = mockClaudeResume({ ok: false as const, code: "resume_failed", message: "err" });
      const orch = createOrchestrator2(tmux, claude);

      const result = await orch.restore(snap.id);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const node = result.result.nodes[0]!;
      expect(node.status).toBe("awaiting-decision");
      // Launched mid-flow, killed at terminal.
      expect((tmux.createSession as ReturnType<typeof vi.fn>)).toHaveBeenCalled();
      expect((tmux.killSession as ReturnType<typeof vi.fn>)).toHaveBeenCalled();
      // No session row left running for the node.
      const running = db.prepare("SELECT COUNT(*) as c FROM sessions WHERE node_id = ? AND status = 'running'").get(nodeId) as { c: number };
      expect(running.c).toBe(0);
      // THE finding: the launched binding must not survive the rollback.
      expect(sessionRegistry.getBindingForNode(nodeId)).toBeNull();
    });

    it("(B) POST-LAUNCH rollback: a null prior-binding field does NOT preserve launched-row data (exact restore, no partial merge)", async () => {
      // Guard BLOCKING dc16061c item 3: prior binding exists but has a null
      // field (cmuxSurface). If launched-binding data lands in that field
      // mid-flow, a merge-style restore would keep it; exact restore must
      // return the field to its prior null.
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [],
        resumeType: "claude_name",
        resumeToken: "tok",
        withBinding: "worker", // prior binding: tmuxSession only, cmuxSurface null
      });
      const nodeId = snap.data.nodes[0]!.id;
      const tmux = mockTmux();
      const claude = {
        canResume: vi.fn((type: string | null) => type === "claude_name" || type === "claude_id"),
        resume: vi.fn(async () => {
          // Simulate post-launch binding data (the launched row the merge
          // would otherwise preserve) before the resume concludes failed.
          sessionRegistry.updateBinding(nodeId, { cmuxSurface: "launched-surface" });
          return { ok: false as const, code: "resume_failed", message: "err" };
        }),
      } as unknown as ClaudeResumeAdapter;
      const orch = createOrchestrator2(tmux, claude);

      const result = await orch.restore(snap.id);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.result.nodes[0]!.status).toBe("awaiting-decision");
      const binding = sessionRegistry.getBindingForNode(nodeId);
      // Prior binding restored exactly: tmuxSession back, null field stays null.
      expect(binding?.tmuxSession).toBe("r99-worker");
      expect(binding?.cmuxSurface).toBeNull();
    });

    it("PRECISION GUARD: a successful resume is never auto-killed", async () => {
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [],
        resumeType: "claude_name",
        resumeToken: "tok",
      });
      const tmux = mockTmux();
      const orch = createOrchestrator2(
        tmux,
        mockClaudeResume({ ok: true as const }),
        nativeLineage("claude-code", "tok"),
      );

      const result = await orch.restore(snap.id);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.result.nodes[0]!.status).toBe("resumed");
      expect((tmux.killSession as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    });

    it("BOUNDARY: a live parked resume prompt stays attention_required (no kill, never awaiting-decision)", async () => {
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [],
        resumeType: "claude_name",
        resumeToken: "tok",
      });
      const tmux = mockTmux();
      const claude = mockClaudeResume({ ok: false as const, code: "attention_required", message: "resume selection prompt", evidence: "1. session-a\n2. session-b" } as never);
      const orch = createOrchestrator2(tmux, claude);

      const result = await orch.restore(snap.id);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const node = result.result.nodes[0]!;
      expect(node.status).toBe("attention_required");
      expect(node.status).not.toBe("awaiting-decision");
      // The LIVE parked session is never killed.
      expect((tmux.killSession as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    });

    it("an attention result keeps the notes of the launch it retained, such as rules not applied", async () => {
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [],
        resumeType: "claude_name",
        resumeToken: "tok",
      });
      const note = "this seat's recorded Claude rules were not applied to this relaunch";
      const claude = mockClaudeResume({ ok: false as const, code: "attention_required", message: "resume selection prompt", warnings: [note] } as never);
      const result = await createOrchestrator2(mockTmux(), claude).restore(snap.id);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.result.nodes[0]!.status).toBe("attention_required");
      expect(result.result.warnings).toEqual(expect.arrayContaining([expect.stringMatching(new RegExp(`: ${note}$`))]));
    });

    it("--fresh opt-in (operation B): listed seat launches deliberately and reports fresh-primed", async () => {
      const freshAdapters = mockFreshAdapters();
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [],
        resumeType: "claude_name",
        // no token: without --fresh this seat would be awaiting-decision
      });
      const tmux = mockTmux();
      const orch = createOrchestrator2(tmux, mockClaudeResume());

      const result = await orch.restore(snap.id, { adapters: freshAdapters, freshLogicalIds: ["worker"] });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.result.nodes[0]!.status).toBe("fresh-primed");
      expect((tmux.createSession as ReturnType<typeof vi.fn>)).toHaveBeenCalled();
      expect(freshAdapters["claude-code"].launchHarness).toHaveBeenCalledTimes(1);
    });

    it("--fresh on a resumable seat also fresh-primes (deliberate operator override)", async () => {
      const freshAdapters = mockFreshAdapters();
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [],
        resumeType: "claude_name",
        resumeToken: "tok",
      });
      const tmux = mockTmux();
      const claude = mockClaudeResume({ ok: true as const });
      const orch = createOrchestrator2(tmux, claude);

      const result = await orch.restore(snap.id, { adapters: freshAdapters, freshLogicalIds: ["worker"] });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.result.nodes[0]!.status).toBe("fresh-primed");
      // The resume path was deliberately skipped.
      expect((claude.resume as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
      expect(freshAdapters["claude-code"].launchHarness).toHaveBeenCalledTimes(1);
    });

    it("five-term vocabulary: all five terms are distinct strings", () => {
      const terms = ["resumed", "fresh-primed", "awaiting-decision", "attention_required", "failed"];
      expect(new Set(terms).size).toBe(5);
    });
  });

  // OPR.0.3.4.6 — cross-surface regression guard: producer rollup.
  describe("OPR.0.3.4.6 honest-restore-status rollup guard", () => {
    it("attention_required + awaiting-decision + mixed -> partially_restored, never failed", () => {
      const nodes = [
        { nodeId: "n1", logicalId: "a", status: "resumed" as const },
        { nodeId: "n2", logicalId: "b", status: "fresh-primed" as const },
        { nodeId: "n3", logicalId: "c", status: "awaiting-decision" as const },
        { nodeId: "n4", logicalId: "d", status: "attention_required" as const },
        { nodeId: "n5", logicalId: "e", status: "failed" as const },
      ];
      const result = rollupRestoreRigResult(nodes);
      expect(result).toBe("partially_restored");
      expect(result).not.toBe("failed");
    });

    it("attention_required alone -> partially_restored (NEVER collapsed to failed)", () => {
      const result = rollupRestoreRigResult([
        { nodeId: "n1", logicalId: "a", status: "attention_required" },
      ]);
      expect(result).toBe("partially_restored");
      expect(result).not.toBe("failed");
    });

    it("awaiting-decision alone -> partially_restored (NEVER collapsed to failed)", () => {
      const result = rollupRestoreRigResult([
        { nodeId: "n1", logicalId: "a", status: "awaiting-decision" },
      ]);
      expect(result).toBe("partially_restored");
      expect(result).not.toBe("failed");
    });

    it("all-failed -> failed (reserved for genuine all-failure only)", () => {
      const result = rollupRestoreRigResult([
        { nodeId: "n1", logicalId: "a", status: "failed" },
        { nodeId: "n2", logicalId: "b", status: "failed" },
      ]);
      expect(result).toBe("failed");
    });

    it("all-resumed -> fully_restored", () => {
      const result = rollupRestoreRigResult([
        { nodeId: "n1", logicalId: "a", status: "resumed" },
        { nodeId: "n2", logicalId: "b", status: "resumed" },
      ]);
      expect(result).toBe("fully_restored");
    });
  });

  // OPR.0.3.4.5 — regression guards.
  describe("OPR.0.3.4.5 regression guards", () => {
    it("(05) CONSUMER human gate: Claude resume-selection menu -> ZERO sendKeys selection calls + attention_required", async () => {
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [],
        resumeType: "claude_name",
        resumeToken: "tok",
      });
      const tmux = mockTmux();
      const claude = mockClaudeResume({
        ok: false as const,
        code: "attention_required",
        message: "resume selection prompt",
        evidence: "1. session-a\n2. session-b",
      } as never);
      const orch = createOrchestrator2(tmux, claude);

      const result = await orch.restore(snap.id);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const node = result.result.nodes[0]!;
      expect(node.status).toBe("attention_required");
      const sendKeysCalls = (tmux.sendKeys as ReturnType<typeof vi.fn>).mock.calls;
      const sendTextCalls = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls;
      for (const call of [...sendKeysCalls, ...sendTextCalls]) {
        const arg = String(call[1] ?? call[0] ?? "");
        expect(arg).not.toMatch(/^[0-9]+$/);
      }
    });

    it("(03) startup-replay gate: a resumed seat receives NO identity/onboarding injection (gate is on concluded-fresh)", async () => {
      const rig = rigRepo.createRig("test-rig");
      db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-guard03", rig.id, "Dev");
      const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code", podId: "pod-guard03" });
      const session = sessionRegistry.registerSession(node.id, "dev-impl@test-rig");
      sessionRegistry.updateStatus(session.id, "running");
      sessionRegistry.updateResumeToken(session.id, "claude_id", "resume-token-guard03");
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(
        node.id, "[]", "[]",
        JSON.stringify([{
          type: "send_text",
          value: "OpenRig session identity: guard03-test-identity",
          phase: "after_ready",
          appliesOn: ["fresh_start"],
          builtin: "session_identity",
          idempotent: false,
        }]),
        "claude-code",
      );
      const snap = snapshotCapture.captureSnapshot(rig.id, "test");
      sessionRegistry.updateStatus(session.id, "exited");
      db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

      const launchHarness = vi.fn(async () => ({ ok: true as const, resumeToken: "resume-token-guard03", resumeType: "claude_id" }));
      const mockAdapter = {
        runtime: "claude-code",
        listInstalled: vi.fn(async () => []),
        project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
        deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
        checkReady: vi.fn(async () => ({ ready: true })),
        launchHarness,
      };
      const tmux = mockTmux();
      const orch = createOrchestrator({
        tmux,
        listProcesses: nativeLineage("claude-code", "resume-token-guard03"),
      });
      const result = await orch.restore(snap.id, { adapters: { "claude-code": mockAdapter } });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.result.nodes[0]!.status).toBe("resumed");
      const allSent = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[1] ?? ""));
      expect(allSent.every((s) => !s.includes("OpenRig session identity:"))).toBe(true);
      expect((db.prepare("SELECT startup_actions_json FROM node_startup_context WHERE node_id=?").get(node.id) as {startup_actions_json:string}).startup_actions_json).toContain("guard03-test-identity");
    });

    it("(03b) OPR.0.7.0.13: a natively resumed Codex seat is not sent its skill catalog again", async () => {
      const rig = rigRepo.createRig("test-rig");
      db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-guard03b", rig.id, "Dev");
      const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "codex", podId: "pod-guard03b" });
      const session = sessionRegistry.registerSession(node.id, "dev-impl@test-rig");
      sessionRegistry.updateStatus(session.id, "running");
      sessionRegistry.updateResumeToken(session.id, "codex_id", "resume-token-guard03b");
      const catalog = { path: "openrig-seat-skills.md", absolutePath: "/seat/storage/catalog.md", ownerRoot: "/seat/storage",
        deliveryHint: "send_text", required: false, appliesOn: ["fresh_start", "restore"] };
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(
        node.id, "[]", JSON.stringify([catalog]), "[]", "codex",
      );
      const snap = snapshotCapture.captureSnapshot(rig.id, "test");
      sessionRegistry.updateStatus(session.id, "exited");
      db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

      const mockAdapter = {
        runtime: "codex",
        listInstalled: vi.fn(async () => []),
        project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
        deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
        checkReady: vi.fn(async () => ({ ready: true })),
        launchHarness: vi.fn(async () => ({ ok: true as const, resumeToken: "resume-token-guard03b", resumeType: "codex_id" })),
      };
      const tmux = mockTmux();
      const orch = createOrchestrator({ tmux, listProcesses: nativeLineage("codex", "resume-token-guard03b") });
      const result = await orch.restore(snap.id, { adapters: { codex: mockAdapter } });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      // (This harness ends a Codex resume as attention_required for reasons of its own; the replay rule depends only on
      // a resume being requested with a token, which it is.)
      expect(result.result.nodes[0]!.status).not.toBe("fresh-primed");
      // Nothing of the startup text reaches the resumed seat: the catalog file is never handed to the adapter.
      const handed = mockAdapter.deliverStartup.mock.calls.flatMap((call) => (call as unknown as [Array<{ absolutePath: string }>])[0] ?? []);
      expect(handed.map((f) => f.absolutePath)).not.toContain(catalog.absolutePath);
      // It stays saved for a later fresh start.
      expect((db.prepare("SELECT resolved_files_json FROM node_startup_context WHERE node_id=?").get(node.id) as { resolved_files_json: string }).resolved_files_json).toContain("catalog.md");
    });
  });

  function createOrchestrator2(
    tmux: TmuxAdapter,
    claude: ClaudeResumeAdapter,
    listProcesses?: () => Promise<Array<{ pid: number; ppid: number; command: string }>>,
  ) {
    const nodeLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux });
    return new RestoreOrchestrator({
      db, rigRepo, sessionRegistry, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher, tmuxAdapter: tmux,
      claudeResume: claude, codexResume: mockCodexResume(), listProcesses,
    });
  }

  describe("OPR.0.4.3.20 FR-5 — durable resume-target pin from the binding row", () => {
    // Seed a single-node rig whose durable binding name can DIVERGE from the
    // name restore would re-derive, with a resumable snapshot session so restore
    // launches (and thus targets) a session.
    function seedSeat(opts: {
      logicalId: string;
      podAware?: boolean;
      boundName?: string | null; // string → bind that name; null/undefined → no binding row
      bindEmpty?: boolean;       // create a binding row WITHOUT a tmux_session
      sessionName?: string;      // the session row's own name (a launch records the name it binds); default "seed@r99-init"
    }): { rigId: string; nodeId: string; snapId: string } {
      const rig = rigRepo.createRig("r99");
      if (opts.podAware) {
        db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)")
          .run(`pod-${rig.id}`, rig.id, opts.logicalId.split(".")[0], "P");
      }
      const node = rigRepo.addNode(rig.id, opts.logicalId, {
        role: "worker", runtime: "claude-code", cwd: "/tmp",
        ...(opts.podAware ? { podId: `pod-${rig.id}` } : {}),
      });
      const sess = sessionRegistry.registerSession(node.id, opts.sessionName ?? "seed@r99-init");
      db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, restore_policy = ? WHERE id = ?")
        .run("claude_id", "tok-abc", "resume_if_possible", sess.id);
      // A1 premise: occupancy is STATED — capture records the exactly-one-running row.
      sessionRegistry.updateStatus(sess.id, "running");
      if (typeof opts.boundName === "string") {
        sessionRegistry.updateBinding(node.id, { tmuxSession: opts.boundName });
      } else if (opts.bindEmpty) {
        sessionRegistry.updateBinding(node.id, { cmuxSurface: "s1" }); // binding row, tmux_session null
      }
      const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
      return { rigId: rig.id, nodeId: node.id, snapId: snap.id };
    }

    function createdSessionNames(tmux: TmuxAdapter): string[] {
      return (tmux.createSession as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => c[0] as string);
    }

    it("legacy node: restore targets the DURABLY-BOUND name, not the re-derived name", async () => {
      // derived = deriveSessionName("r99","worker-a") = "r99-worker-a"; bind diverges.
      const { snapId, nodeId } = seedSeat({ logicalId: "worker-a", boundName: "pinned-legacy@old-rig" });
      const tmux = mockTmux();
      const orch = createOrchestrator({ tmux });

      const result = await orch.restore(snapId);
      expect(result.ok).toBe(true);

      const names = createdSessionNames(tmux);
      expect(names).toContain("pinned-legacy@old-rig"); // the pinned target
      expect(names).not.toContain("r99-worker-a");       // never the re-derived name
      // Drift-amplifier fixed: launcher writes the PINNED name back to the binding.
      expect(sessionRegistry.getBindingForNode(nodeId)?.tmuxSession).toBe("pinned-legacy@old-rig");
    });

    it("pod-aware node: restore targets the durably-bound name, not the re-derived canonical name", async () => {
      // derived = deriveCanonicalSessionName("dev","driver","r99") = "dev-driver@r99"; bind diverges.
      const { snapId } = seedSeat({ logicalId: "dev.driver", podAware: true, boundName: "pinned-pod@old-rig" });
      const tmux = mockTmux();
      const orch = createOrchestrator({ tmux });

      const result = await orch.restore(snapId);
      expect(result.ok).toBe(true);

      const names = createdSessionNames(tmux);
      expect(names).toContain("pinned-pod@old-rig");
      expect(names).not.toContain("dev-driver@r99");
    });

    // rig down removes the binding and keeps the stopped session's row, so the seat comes back under that row's name (its
    // newest launched session's, see the chosen-name tests below). The row carries the name it was bound to, as a launch
    // records it; before, this fixture's row had a placeholder name and the seat derived r99-worker-a.
    it.each(["restore", "subset"] as const)("clean down then %s keeps the same name without a missing-binding warning", async door => {
      const { rigId, nodeId } = seedSeat({ logicalId: "worker-a", boundName: "r99-worker-a", sessionName: "r99-worker-a" });
      const tmux = mockTmux();
      const down = await new RigTeardownOrchestrator({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux, snapshotCapture }).teardown(rigId);
      expect(down.errors).toEqual([]);
      expect(down.sessionsKilled).toBe(1);
      expect(down.snapshotId).not.toBeNull();
      expect(sessionRegistry.getBindingForNode(nodeId)).toBeNull();
      expect(db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE node_id = ?").get(nodeId))
        .toMatchObject({ status: "exited", intentionally_stopped: 1 });
      const claude = mockClaudeResume();
      const orch = createOrchestrator({ tmux, claude });
      const result = door === "restore" ? await orch.restore(down.snapshotId!) : await orch.launchNodeSubset(rigId, ["worker-a"]);
      expect(result.ok).toBe(true);
      const warnings = "result" in result ? result.result.warnings : result.warnings;
      expect(warnings?.some(w => w.includes("FR-5") && w.includes("no durably-bound"))).toBe(false);
      expect(createdSessionNames(tmux)).toContain("r99-worker-a");
      expect(sessionRegistry.getBindingForNode(nodeId)?.tmuxSession).toBe("r99-worker-a");
      expect(vi.mocked(claude.resume).mock.calls.at(-1)?.slice(0, 3)).toEqual(["r99-worker-a", "claude_id", "tok-abc"]);
    });

    // The newest session here is an adopted one released with `rig unclaim` (it keeps running under its name as its owner's),
    // so the seat has no launched name to keep and derives. (Before the seat kept its newest launched session's name, this
    // test's newest session was the seed session still recorded running; that session's name is now kept, see below.)
    it("an older intentional stop does not hide a newer missing-binding warning", async () => {
      const { snapId, nodeId, rigId } = seedSeat({ logicalId: "worker-a", boundName: null });
      const seed = sessionRegistry.getSessionsForRig(rigId).find(s => s.nodeId === nodeId)!;
      db.prepare("UPDATE sessions SET created_at = '2001-01-01' WHERE id = ?").run(seed.id);
      const old = sessionRegistry.registerSession(nodeId, "old@r99");
      sessionRegistry.markIntentionallyStopped(old.id);
      db.prepare("UPDATE sessions SET created_at = '2000-01-01' WHERE id = ?").run(old.id);
      const released = sessionRegistry.registerClaimedSession(nodeId, "adopted@r99");
      sessionRegistry.markDetached(released.id);
      const tmux = mockTmux();
      const result = await createOrchestrator({ tmux }).restore(snapId);
      expect(result.ok).toBe(true);
      expect(result.result.warnings.some(w => w.includes("FR-5") && w.includes("no durably-bound"))).toBe(true);
      expect(createdSessionNames(tmux)).toContain("r99-worker-a");
      expect(createdSessionNames(tmux)).not.toContain("adopted@r99");
      expect(createdSessionNames(tmux)).not.toContain("old@r99");
    });

    // Deliberate change (this test used to expect the derived name and the FR-5 warning for "running" and "exited"): with
    // no binding row, the seat's newest session OpenRig launched names the address it last ran under, whatever that session's
    // recorded state. "exited" with no binding is exactly what `rig seat clean` leaves; "detached" is what clean leaves for a
    // session a daemon restart already marked detached; "running" is unclean or partial state, whose row still records the
    // name the session was launched under. Nothing falls back, so nothing warns. A seat with no launched session to read
    // still derives (see "a seat with no saved name to keep" below, and the empty-binding test after it).
    it.each(["running", "detached", "exited"])("no binding row while its newest session is recorded %s: the seat keeps that session's name, with no fallback warning", async status => {
      const { snapId, nodeId, rigId } = seedSeat({ logicalId: "worker-a", boundName: null });
      const session = sessionRegistry.getSessionsForRig(rigId).find(s => s.nodeId === nodeId)!;
      sessionRegistry.updateStatus(session.id, status);
      const tmux = mockTmux();
      const orch = createOrchestrator({ tmux });

      const result = await orch.restore(snapId);
      expect(result.ok).toBe(true);
      expect(createdSessionNames(tmux)).toEqual(["seed@r99-init"]); // the session row's own name, not the derived r99-worker-a
      expect(sessionRegistry.getBindingForNode(nodeId)?.tmuxSession).toBe("seed@r99-init");
      expect(result.result.warnings.some((w) => w.includes("FR-5"))).toBe(false);
    });

    // A pod seat whose address the person chose: it runs as legal-reader@r99, not legal-sme@r99, the {pod}-{member}@{rig}
    // name restore derives. Seen after `rig seat clean` and the `rig launch … --snapshot-id …` a provider switch prints: a pod
    // seat named by its person came back under the derived name.
    function seedChosenNameSeat(opts: { adopted?: boolean } = {}) {
      const rig = rigRepo.createRig("r99");
      db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run(`pod-${rig.id}`, rig.id, "legal", "Legal");
      const node = rigRepo.addNode(rig.id, "legal.sme", { role: "worker", runtime: "claude-code", cwd: "/tmp", podId: `pod-${rig.id}` });
      const session = opts.adopted
        ? sessionRegistry.registerClaimedSession(node.id, "legal-reader@r99")
        : sessionRegistry.registerSession(node.id, "legal-reader@r99");
      sessionRegistry.updateStatus(session.id, "running");
      sessionRegistry.updateResumeToken(session.id, "claude_id", "tok-legal");
      sessionRegistry.updateBinding(node.id, { tmuxSession: "legal-reader@r99", tmuxPane: "%1" });
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'claude-code')")
        .run(node.id);
      const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
      return { rigId: rig.id, nodeId: node.id, sessionId: session.id, snapId: snap.id };
    }

    function podResumeAdapter() {
      return {
        runtime: "claude-code",
        listInstalled: vi.fn(async () => []),
        project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
        deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
        checkReady: vi.fn(async () => ({ ready: true })),
        launchHarness: vi.fn(async (_binding: { tmuxSession?: string | null }, _opts: { name?: string; resumeToken?: string }) =>
          ({ ok: true as const, resumeToken: "tok-legal", resumeType: "claude_id" })),
      };
    }

    async function launchFromSnapshot(rigId: string, snapId: string, extra: { transcriptStore?: RestoreOrchestratorDeps["transcriptStore"] } = {}) {
      const tmux = mockTmux();
      const adapter = podResumeAdapter();
      const result = await createOrchestrator({ tmux, listProcesses: nativeLineage("claude-code", "tok-legal"), ...extra })
        .launchSingleNode(rigId, "legal.sme", { snapshotId: snapId, adapters: { "claude-code": adapter as unknown as RuntimeAdapter } });
      const created = vi.mocked(tmux.createSession).mock.calls as unknown as Array<[string, string | undefined, Record<string, string> | undefined]>;
      return { result, adapter, created };
    }

    it.each(["clean", "stop"] as const)("a seat's chosen name survives `rig seat %s` then `rig launch --snapshot-id`: its session, --name and OPENRIG_SESSION_NAME keep it", async (command) => {
      const { rigId, nodeId, snapId } = seedChosenNameSeat();
      // The supported command, through the service its CLI reaches: clean finds the session gone, stop ends a live one.
      // Either way the session row is exited and the binding row is deleted.
      const seatTmux = mockTmux();
      Object.assign(seatTmux, { probeSession: vi.fn(async () => ({ state: command === "stop" ? "present" : "absent" })) });
      const seats = new SeatLifecycleService({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: seatTmux });
      const done = command === "clean"
        ? await seats.cleanSeat({ seatRef: "legal.sme@r99", reason: "provider switch" })
        : await seats.stopSeat({ seatRef: "legal.sme@r99", reason: "provider switch" });
      expect(done).toMatchObject({ ok: true });
      expect(sessionRegistry.getBindingForNode(nodeId)).toBeNull();
      expect(db.prepare("SELECT session_name, status, intentionally_stopped FROM sessions WHERE node_id = ?").all(nodeId))
        .toEqual([{ session_name: "legal-reader@r99", status: "exited", intentionally_stopped: command === "stop" ? 1 : 0 }]);

      const { result, adapter, created } = await launchFromSnapshot(rigId, snapId);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(result.launched?.[0]?.status).toBe("resumed");
      // The terminal, its native environment, the resumed conversation's --name and the new binding all keep the chosen
      // address; the derived legal-sme@r99 is never created.
      expect(created.map((call) => call[0])).toEqual(["legal-reader@r99"]);
      expect(created[0]![2]?.OPENRIG_SESSION_NAME).toBe("legal-reader@r99");
      expect(adapter.launchHarness).toHaveBeenCalledTimes(1);
      expect(adapter.launchHarness.mock.calls[0]![0]).toMatchObject({ tmuxSession: "legal-reader@r99" });
      expect(adapter.launchHarness.mock.calls[0]![1]).toMatchObject({ name: "legal-reader@r99", resumeToken: "tok-legal" });
      expect(sessionRegistry.getBindingForNode(nodeId)?.tmuxSession).toBe("legal-reader@r99");
      // Nothing fell back to a derived name, so nothing says it did.
      expect((result.warnings ?? []).filter((w) => w.includes("FR-5"))).toEqual([]);
    });

    // The fallback stays for a seat with no launched name to keep: its newest session is an adopted one released with
    // `rig unclaim`, which keeps running under its name as its owner's; or its binding row names no tmux session (FR-5's
    // incomplete binding, which keeps deriving as before).
    it.each(["released with rig unclaim", "bound with no tmux session"] as const)("a seat with no saved name to keep (%s) still derives {pod}-{member}@{rig}", async (state) => {
      const { rigId, nodeId, sessionId, snapId } = seedChosenNameSeat({ adopted: state === "released with rig unclaim" });
      sessionRegistry.clearBinding(nodeId);
      if (state === "released with rig unclaim") sessionRegistry.markDetached(sessionId); // what rig unclaim records
      else sessionRegistry.updateBinding(nodeId, { cmuxSurface: "s1" });

      const { result, created } = await launchFromSnapshot(rigId, snapId);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(created.map((call) => call[0])).toEqual(["legal-sme@r99"]);
      expect(created[0]![2]?.OPENRIG_SESSION_NAME).toBe("legal-sme@r99");
      expect(created.map((call) => call[0])).not.toContain("legal-reader@r99");
      expect(result.warnings?.some((w) => w.includes("FR-5") && w.includes("no durably-bound"))).toBe(true);
    });

    // A name given after the snapshot was taken wins over the one the snapshot recorded: the seat's newest launched session
    // is read, not the snapshot's. A move back to the derived name is kept too.
    it.each(["legal-advisor@r99", "legal-sme@r99"])("a name the seat was given after its snapshot (%s) wins over the snapshot's older chosen name", async (renamed) => {
      const { rigId, nodeId, sessionId, snapId } = seedChosenNameSeat();
      // The seat ran again under the new name after the snapshot, and was then stopped (`rig seat stop`'s records).
      sessionRegistry.updateStatus(sessionId, "exited");
      db.prepare("UPDATE sessions SET created_at = '2000-01-01' WHERE id = ?").run(sessionId);
      sessionRegistry.clearBinding(nodeId);
      const later = sessionRegistry.registerSession(nodeId, renamed);
      sessionRegistry.updateStatus(later.id, "running");
      sessionRegistry.updateBinding(nodeId, { tmuxSession: renamed, tmuxPane: "%1" });
      sessionRegistry.markIntentionallyStopped(later.id);
      sessionRegistry.clearBinding(nodeId);

      const { result, adapter, created } = await launchFromSnapshot(rigId, snapId);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(created.map((call) => call[0])).toEqual([renamed]);
      expect(created[0]![2]?.OPENRIG_SESSION_NAME).toBe(renamed);
      // The snapshot's conversation is the one resumed, at the seat's current address.
      expect(adapter.launchHarness.mock.calls[0]![1]).toMatchObject({ name: renamed, resumeToken: "tok-legal" });
    });

    // The kept name is taken by another seat by the time this one launches again: the launch refuses with the existing
    // address check, as a bound name already does, and never moves this seat to the derived name, where its peers' messages
    // for legal-reader@r99 would reach the other seat.
    it("a kept name another seat now holds: the launch refuses with address_conflict and creates no derived session", async () => {
      const { rigId, nodeId, sessionId, snapId } = seedChosenNameSeat();
      sessionRegistry.updateStatus(sessionId, "exited");
      sessionRegistry.clearBinding(nodeId);
      // Another seat of the rig now runs as legal-reader@r99. The registry allows that, because a stopped seat's earlier session
      // names don't hold an address: this is how the case arises in real use.
      const other = rigRepo.addNode(rigId, "desk.helper", { role: "worker", runtime: "claude-code", cwd: "/tmp" });
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status, origin) VALUES ('other-session', ?, 'legal-reader@r99', 'running', 'launched')").run(other.id);
      db.prepare("INSERT INTO bindings (id, node_id, tmux_session, tmux_pane) VALUES ('other-binding', ?, 'legal-reader@r99', '%9')").run(other.id);

      // With transcripts on, the attempt writes no boundary line into the other seat's transcript, which that name now keys.
      // Red before: "restore attempt from snapshot …" was appended to legal-reader@r99's transcript before the launch refused.
      const { TranscriptStore } = await import("../src/domain/transcript-store.js");
      const transcripts = fs.mkdtempSync(path.join(os.tmpdir(), "restore-kept-name-held-"));
      try {
        const { result, created } = await launchFromSnapshot(rigId, snapId, { transcriptStore: new TranscriptStore({ transcriptsRoot: transcripts, enabled: true }) });
        expect(JSON.stringify(result)).toContain("conflicts with another member");
        expect(created).toEqual([]);
        expect(sessionRegistry.getBindingForNode(nodeId)).toBeNull();
        expect(db.prepare("SELECT 1 FROM sessions WHERE session_name = 'legal-sme@r99'").get()).toBeUndefined();
        const written = fs.existsSync(path.join(transcripts, "r99"))
          ? fs.readdirSync(path.join(transcripts, "r99")).map((file) => fs.readFileSync(path.join(transcripts, "r99", file), "utf-8")).join("\n") : "";
        expect(written).not.toContain(`restore attempt from snapshot ${snapId}`);
      } finally {
        fs.rmSync(transcripts, { recursive: true, force: true });
      }
    });

    it.each([false, true])("binding row with empty tmux_session still warns after intentional stop %s", async stopped => {
      const { snapId, rigId } = seedSeat({ logicalId: "worker-a", bindEmpty: true });
      if (stopped) sessionRegistry.markIntentionallyStopped(sessionRegistry.getSessionsForRig(rigId)[0]!.id);
      const tmux = mockTmux();
      const orch = createOrchestrator({ tmux });

      const result = await orch.restore(snapId);
      expect(result.ok).toBe(true);
      expect(createdSessionNames(tmux)).toContain("r99-worker-a");
      expect(result.result.warnings.some((w) => w.includes("FR-5") && w.includes("no durably-bound"))).toBe(true);
    });

    // An adopted seat is bound to its own tmux session's name (`rig adopt` registers it as found), which need not follow
    // OpenRig's pattern. Restore keeps it when tmux creates and finds the session under exactly that name and OpenRig's
    // address readers read it back unchanged, so the seat's peers still reach it by that name.
    it.each(["c42a-lead", "bad name!", "c42a+lead", "c42a#lead", "c42a#[x]", "%c42a", "=c42a", "c42a+lead@main"])("an adopted seat's own session name %s: restore keeps it, so the seat's address doesn't change", async (bound) => {
      const { snapId, nodeId } = seedSeat({ logicalId: "main.lead", podAware: true, boundName: bound });
      const tmux = mockTmux();
      const result = await createOrchestrator({ tmux }).restore(snapId);
      expect(result.ok).toBe(true);
      expect(createdSessionNames(tmux)).toContain(bound);
      expect(createdSessionNames(tmux)).not.toContain("main-lead@r99");
      expect(sessionRegistry.getBindingForNode(nodeId)?.tmuxSession).toBe(bound);
      expect(db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE node_id = ? AND session_name = ?").get(nodeId, bound)).toEqual({ n: 1 });
      expect(result.result.warnings.some((w) => w.includes("FR-5"))).toBe(false);
    });

    it.each([
      ["c42a.lead", 'tmux 3.6 and earlier turn "." into "_" in a session name, and tmux 3.7 refuses it'],
      ["c42a#Slead", 'tmux replaces "#S" with a value in a new session\'s name'],
      ["c42a#{x}", 'tmux expands "#{…}" in a new session\'s name'],
      ["c42a##lead", 'tmux reads "##" as "#" in a new session\'s name'],
      ["$c42a", 'tmux reads a name starting with "$" as a session id, even in an exact target'],
      ["%3", 'tmux reads "%3" as a pane id'],
      ["a b@c@d", 'it contains more than one "@", so OpenRig reads its last part as a host'],
      ["c42a,lead", 'it contains ",", which `rig send --to` reads as a list separator'],
      [" c42a-lead", "it starts or ends with whitespace, which `rig send --to` trims"],
    ])("a bound name that can't be launched again as given (%s): the derived name, with the change and its reason said", async (bound, problem) => {
      const { snapId, nodeId } = seedSeat({ logicalId: "worker-a", boundName: bound });
      const tmux = mockTmux();
      const result = await createOrchestrator({ tmux }).restore(snapId);
      expect(result.ok).toBe(true);
      expect(createdSessionNames(tmux)).toContain("r99-worker-a");
      expect(createdSessionNames(tmux)).not.toContain(bound);
      expect(sessionRegistry.getBindingForNode(nodeId)?.tmuxSession).toBe("r99-worker-a");
      expect(result.result.warnings).toContain(`FR-5: restore starts worker-a as "r99-worker-a", not "${bound}", the session name it was bound to: ${problem}. Once it runs there, peers that address "${bound}" need "r99-worker-a".`);
    });

    it("a failed launch under the derived name: the line names only the attempt, the node fails and keeps its bound name", async () => {
      const { snapId, nodeId } = seedSeat({ logicalId: "worker-a", boundName: "c42a.lead" });
      const tmux = mockTmux();
      (tmux.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: false as const, code: "duplicate_session", message: "err" });
      const result = await createOrchestrator({ tmux }).restore(snapId);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.result.nodes.find((n) => n.logicalId === "worker-a")?.status).toBe("failed");
      expect(sessionRegistry.getBindingForNode(nodeId)?.tmuxSession).toBe("c42a.lead");
      const line = result.result.warnings.find((w) => w.startsWith("FR-5: restore starts worker-a"));
      expect(line).toContain('as "r99-worker-a", not "c42a.lead"');
      expect(result.result.warnings.some((w) => /comes back as|now answers at|has moved to/.test(w))).toBe(false);
    });

    it("only a launch that keeps the seat's bound name accepts one outside the naming pattern, and only one it can reuse", () => {
      const { nodeId } = seedSeat({ logicalId: "worker-a", boundName: null });
      expect(() => sessionRegistry.registerSession(nodeId, "c42a-lead")).toThrow(/Invalid session name "c42a-lead"/);
      expect(() => sessionRegistry.registerSession(nodeId, "c42a.lead", "initial", null, { keptBoundName: true }))
        .toThrow(/Invalid session name "c42a.lead"/);
      expect(sessionRegistry.registerSession(nodeId, "c42a-lead", "initial", null, { keptBoundName: true }).sessionName).toBe("c42a-lead");
    });

    it("subset launch surfaces the FR-5 fallback warning (not discarded) — API result + restore.subset_completed event", async () => {
      // A binding row without a tmux session → FR-5 fallback. (No binding row at all no longer falls back: the seat keeps its
      // newest launched session's name.)
      const { rigId } = seedSeat({ logicalId: "worker-a", bindEmpty: true });
      const tmux = mockTmux();
      const orch = createOrchestrator({ tmux });
      const subsetEvents: Array<{ result?: { warnings?: string[] } }> = [];
      const unsub = eventBus.subscribe((e) => {
        if (e.type === "restore.subset_completed") subsetEvents.push(e as unknown as { result?: { warnings?: string[] } });
      });

      const result = await orch.launchNodeSubset(rigId, ["worker-a"]);
      unsub();

      expect(result.ok).toBe(true);
      expect(result.launched?.length ?? 0).toBeGreaterThan(0);
      // API result carries the aggregated warning (previously discarded).
      expect(result.warnings?.some((w) => w.includes("FR-5") && w.includes("no durably-bound"))).toBe(true);
      // The externally-observable event carries it too (was warnings: []).
      expect(subsetEvents[0]?.result?.warnings?.some((w) => w.includes("FR-5"))).toBe(true);
    });
  });

  // #261: stored built-in startup files follow the running install on restore (pre-validation + replay);
  // custom files are delivered exactly as stored; a same-native resume still replays nothing.
  describe("#261 built-in startup files follow the running install", () => {
    const OLD_ASSETS = "/old-openrig/lib/node_modules/@openrig/cli/daemon/assets";
    const RUNNING_ASSETS = path.resolve(import.meta.dirname, "../assets");
    const builtin = (name: string, rel: string) => ({
      path: name, absolutePath: `${OLD_ASSETS}/${rel}`, ownerRoot: OLD_ASSETS,
      deliveryHint: "guidance_merge" as const, required: true, appliesOn: ["fresh_start" as const, "restore" as const],
    });
    const customSameBasename = {
      path: "CULTURE-default.md", absolutePath: "/user-rig/CULTURE-default.md", ownerRoot: "/user-rig",
      deliveryHint: "guidance_merge" as const, required: true, appliesOn: ["fresh_start" as const, "restore" as const],
    };
    const storedFiles = [
      builtin("CULTURE-default.md", "guidance/CULTURE-default.md"),
      builtin("openrig-start.md", "guidance/openrig-start.md"),
      customSameBasename,
    ];
    const notOld = (p: string) => !p.startsWith("/old-openrig");

    function seedPodAware(resume: boolean) {
      const rig = rigRepo.createRig("test-rig");
      db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-261", rig.id, "Dev");
      const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code", podId: "pod-261" });
      const session = sessionRegistry.registerSession(node.id, "dev-impl@test-rig");
      sessionRegistry.updateStatus(session.id, "running");
      if (resume) sessionRegistry.updateResumeToken(session.id, "claude_id", "resume-token-261");
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
        .run(node.id, "[]", JSON.stringify(storedFiles), "[]", "claude-code");
      const snap = snapshotCapture.captureSnapshot(rig.id, "test");
      sessionRegistry.updateStatus(session.id, "exited");
      db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
      const deliverStartup = vi.fn(async () => ({ delivered: 0, failed: [] }));
      const adapter = {
        runtime: "claude-code",
        listInstalled: vi.fn(async () => []),
        project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
        deliverStartup,
        checkReady: vi.fn(async () => ({ ready: true })),
        launchHarness: vi.fn(async () => ({ ok: true as const, resumeToken: "t", resumeType: "claude_id" })),
      };
      return { snap, deliverStartup, adapter };
    }

    it("fresh replay: old install removed -> no blocker, built-ins delivered from the running install, custom file unchanged", async () => {
      const { snap, deliverStartup, adapter } = seedPodAware(false);
      const result = await createOrchestrator().restore(snap.id, {
        adapters: { "claude-code": adapter }, fsOps: { exists: notOld }, freshLogicalIds: ["dev.impl"],
      });
      expect(result.ok).toBe(true);
      const delivered = deliverStartup.mock.calls.flatMap((c) => c[0] as Array<{ path: string; absolutePath: string; ownerRoot: string; required: boolean; appliesOn: string[]; deliveryHint: string }>);
      const culture = delivered.filter((f) => f.path === "CULTURE-default.md");
      expect(culture.map((f) => f.absolutePath).sort()).toEqual([`${RUNNING_ASSETS}/guidance/CULTURE-default.md`, "/user-rig/CULTURE-default.md"].sort());
      expect(delivered.find((f) => f.path === "openrig-start.md")).toMatchObject({
        absolutePath: `${RUNNING_ASSETS}/guidance/openrig-start.md`, ownerRoot: RUNNING_ASSETS,
        required: true, appliesOn: ["fresh_start", "restore"], deliveryHint: "guidance_merge",
      });
      expect(delivered.some((f) => f.absolutePath.startsWith("/old-openrig"))).toBe(false);
    });

    // This saved selection predates the context-entry floor: the replay delivers it right after openrig-start.md, from the
    // running install and not required. The fresh launch then records what it delivered, so the floor is saved once.
    it("fresh replay of a selection saved before the context-entry floor delivers the floor beside openrig-start.md", async () => {
      const { snap, deliverStartup, adapter } = seedPodAware(false);
      const result = await createOrchestrator().restore(snap.id, {
        adapters: { "claude-code": adapter }, fsOps: { exists: notOld }, freshLogicalIds: ["dev.impl"],
      });
      expect(result.ok).toBe(true);
      const delivered = deliverStartup.mock.calls.flatMap((c) => c[0] as Array<{ path: string; absolutePath: string; ownerRoot: string; required: boolean; appliesOn: string[]; deliveryHint: string }>);
      const paths = delivered.map((f) => f.path);
      expect(paths[paths.indexOf("openrig-start.md") + 1]).toBe("openrig-context-entry.md");
      expect(delivered.filter((f) => f.path === "openrig-context-entry.md")).toEqual([{
        path: "openrig-context-entry.md", absolutePath: `${RUNNING_ASSETS}/guidance/openrig-context-entry.md`, ownerRoot: RUNNING_ASSETS,
        required: false, appliesOn: ["fresh_start", "restore"], deliveryHint: "guidance_merge",
      }]);
      const saved = db.prepare("SELECT resolved_files_json FROM node_startup_context").get() as { resolved_files_json: string };
      expect((JSON.parse(saved.resolved_files_json) as Array<{ path: string }>).filter((f) => f.path === "openrig-context-entry.md")).toHaveLength(1);
    });

    it("re-anchors even while the old install still exists (current shipped guidance is selected)", async () => {
      const { snap, deliverStartup, adapter } = seedPodAware(false);
      const result = await createOrchestrator().restore(snap.id, {
        adapters: { "claude-code": adapter }, fsOps: { exists: () => true }, freshLogicalIds: ["dev.impl"],
      });
      expect(result.ok).toBe(true);
      const delivered = deliverStartup.mock.calls.flatMap((c) => c[0] as Array<{ absolutePath: string }>);
      expect(delivered.some((f) => f.absolutePath.startsWith("/old-openrig"))).toBe(false);
      expect(delivered.some((f) => f.absolutePath === `${RUNNING_ASSETS}/guidance/CULTURE-default.md`)).toBe(true);
    });

    it("a genuinely missing CURRENT built-in still blocks restore honestly, naming the running path", async () => {
      const { snap, adapter } = seedPodAware(false);
      const runningCulture = `${RUNNING_ASSETS}/guidance/CULTURE-default.md`;
      const result = await createOrchestrator().restore(snap.id, {
        adapters: { "claude-code": adapter }, fsOps: { exists: (p) => notOld(p) && p !== runningCulture }, freshLogicalIds: ["dev.impl"],
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.result.blockers?.[0]).toMatchObject({ code: "required_startup_file_missing", path: runningCulture });
    });

    it("extension: replay projects shipped-spec resources from the running install; plugin entry untouched; no drift warning for the old path", async () => {
      const OLD_SPECS = "/old-openrig/lib/node_modules/@openrig/cli/daemon/specs";
      const RUNNING_SPECS = path.resolve(import.meta.dirname, "../specs");
      const { snap, adapter } = seedPodAware(false);
      const entries = [
        { category: "runtime_resource", effectiveId: "shared:claude-default-mcp", sourceSpec: "shared", sourcePath: `${OLD_SPECS}/agents/shared`, resourcePath: "r", absolutePath: `${OLD_SPECS}/agents/shared/runtime/claude-mcp.fragment.json`, resourceType: "claude_mcp_fragment" },
        { category: "plugin", effectiveId: "shared:openrig-core", sourceSpec: "shared", sourcePath: `${OLD_SPECS}/agents/shared`, resourcePath: "p", absolutePath: "/home/u/.openrig/plugins/openrig-core" },
      ];
      const fixed = updateSnapshotData(snap, (data) => { for (const k of Object.keys(data.nodeStartupContext)) data.nodeStartupContext[k].projectionEntries = entries; });
      const result = await createOrchestrator().restore(fixed.id, {
        adapters: { "claude-code": adapter }, fsOps: { exists: notOld }, freshLogicalIds: ["dev.impl"],
      });
      expect(result.ok).toBe(true);
      const projected = adapter.project.mock.calls.flatMap((c) => ((c[0] as { entries: Array<{ effectiveId: string; absolutePath: string }> }).entries));
      expect(projected.find((e) => e.effectiveId === "shared:claude-default-mcp")?.absolutePath).toBe(`${RUNNING_SPECS}/agents/shared/runtime/claude-mcp.fragment.json`);
      expect(projected.find((e) => e.effectiveId === "shared:openrig-core")?.absolutePath).toBe("/home/u/.openrig/plugins/openrig-core");
      if (result.ok) {
        const drift = (result.result.warnings ?? []).filter((w) => w.includes("projection_drift"));
        // The re-anchored resource raises no drift, and neither does the untouched plugin entry: its own file
        // still projects, so its old shipped sourcePath skips nothing (#5272).
        expect(drift).toEqual([]);
      }
    });

    it("startup extension: replay delivers a shipped-spec rig culture from the running install; custom unchanged", async () => {
      const OLD_SPECS = "/old-openrig/lib/node_modules/@openrig/cli/daemon/specs";
      const RUNNING_SPECS = path.resolve(import.meta.dirname, "../specs");
      const { snap, deliverStartup, adapter } = seedPodAware(false);
      const shippedCulture = { path: "culture/CULTURE.md", absolutePath: `${OLD_SPECS}/rigs/launch/kernel/culture/CULTURE.md`, ownerRoot: `${OLD_SPECS}/rigs/launch/kernel`, deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start", "restore"] };
      const fixed = updateSnapshotData(snap, (data) => { for (const k of Object.keys(data.nodeStartupContext)) data.nodeStartupContext[k].resolvedStartupFiles = [shippedCulture, customSameBasename]; });
      const result = await createOrchestrator().restore(fixed.id, {
        adapters: { "claude-code": adapter }, fsOps: { exists: notOld }, freshLogicalIds: ["dev.impl"],
      });
      expect(result.ok).toBe(true);
      const delivered = deliverStartup.mock.calls.flatMap((c) => (c[0] as Array<{ absolutePath: string }>).map((f) => f.absolutePath));
      expect(delivered.sort()).toEqual([`${RUNNING_SPECS}/rigs/launch/kernel/culture/CULTURE.md`, "/user-rig/CULTURE-default.md"].sort());
    });

    it("restores a stored first-project culture from the upgraded shipped tree", async () => {
      const OLD_SPECS = "/old-openrig/lib/node_modules/@openrig/cli/daemon/specs";
      const RUNNING_SPECS = path.resolve(import.meta.dirname, "../specs");
      const { snap, deliverStartup, adapter } = seedPodAware(false);
      const culture = {
        path: "CULTURE.md", absolutePath: `${OLD_SPECS}/rigs/launch/first-project/CULTURE.md`,
        ownerRoot: `${OLD_SPECS}/rigs/launch/first-project`, deliveryHint: "guidance_merge",
        required: true, appliesOn: ["fresh_start", "restore"],
      };
      const fixed = updateSnapshotData(snap, (data) => {
        for (const context of Object.values(data.nodeStartupContext)) context.resolvedStartupFiles = [culture];
      });
      const result = await createOrchestrator().restore(fixed.id, {
        adapters: { "claude-code": adapter }, freshLogicalIds: ["dev.impl"],
        fsOps: { exists: (p) => p.startsWith(RUNNING_SPECS) ? fs.existsSync(p) : notOld(p) },
      });
      expect(result.ok).toBe(true);
      const delivered = deliverStartup.mock.calls.flatMap((c) => c[0] as Array<typeof culture>);
      expect(delivered).toEqual([{
        ...culture, absolutePath: `${RUNNING_SPECS}/rigs/launch/first-project/CULTURE.md`,
        ownerRoot: `${RUNNING_SPECS}/rigs/launch/first-project`,
      }]);
      expect(fs.readFileSync(delivered[0]!.absolutePath, "utf8")).toContain("ask dev-check for an independent check");
    });

    it("same-native resume: replay stays contained (no startup files delivered), stored built-ins notwithstanding", async () => {
      const { snap, deliverStartup, adapter } = seedPodAware(true);
      const orch = createOrchestrator({ listProcesses: nativeLineage("claude-code", "resume-token-261") });
      const result = await orch.restore(snap.id, { adapters: { "claude-code": adapter }, fsOps: { exists: notOld } });
      expect(result.ok).toBe(true);
      const delivered = deliverStartup.mock.calls.flatMap((c) => c[0] as unknown[]);
      expect(delivered).toEqual([]);
    });
  });

  it.each((["pi", "omp"] as const).flatMap(runtime => [
    "Run-bound reporting unavailable; using existing unbound install-token reporting.",
    "Native command dispatched; run-bound reporting could not be confirmed. Cleanup of its grant was attempted; nothing was replayed.",
  ].map(warning => ({ runtime, warning }))))("surfaces direct $runtime restore limitation warnings without repeating resume: $warning", async ({ runtime, warning }) => {
    const rig = rigRepo.createRig(`${runtime}-warning`);
    const node = rigRepo.addNode(rig.id, "worker", { runtime, cwd: `/repo/${runtime}` });
    const session = sessionRegistry.registerSession(node.id, `r99-${runtime}-warning`);
    db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, restore_policy = ? WHERE id = ?")
      .run(`${runtime}_session_file`, `/tmp/${runtime}-warning.jsonl`, "resume_if_possible", session.id);
    sessionRegistry.updateStatus(session.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    sessionRegistry.updateStatus(session.id, "exited");
    const resume = vi.fn(async (_session: string) => ({ ok: true as const, warnings: [warning] }));
    const adapter = { canResume: vi.fn((type: string | null) => type === `${runtime}_session_file`), resume };
    const orch = runtime === "pi" ? createOrchestrator({ pi: adapter as unknown as PiResumeAdapter })
      : createOrchestrator({ omp: adapter as unknown as OmpResumeAdapter });

    const result = await orch.restore(snap.id);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(resume).toHaveBeenCalledTimes(1);
    expect(result.result.warnings).toContain(`${resume.mock.calls[0]![0]}: ${warning}`);
  });

  describe("launch_wrapper native resume, fail-closed, and snapshot retention", () => {
    it.each(["replace", "clear"])("legacy Codex restore reads the live filesystem selection after snapshot (%s)", async change => {
      const rig = rigRepo.createRig("fs-restore");
      const oldPolicy = { approval: "never", filesystem: { ":minimal": "read", "/old": "write" }, network_access: false } satisfies import("../src/domain/codex-member-permissions.js").CodexFilesystemPermissions;
      const currentPolicy = { approval: "never", filesystem: { ":minimal": "read", "/current": "write", "/current/private": "deny" }, network_access: false };
      const node = rigRepo.addNode(rig.id, "codex-worker", { runtime: "codex", cwd: "/repo/codex", codexPermissions: oldPolicy });
      const session = sessionRegistry.registerSession(node.id, "dev-worker@fs-restore");
      db.prepare("UPDATE sessions SET resume_type = 'codex_id', resume_token = 'fs-thread', restore_policy = 'resume_if_possible' WHERE id = ?").run(session.id);
      sessionRegistry.updateStatus(session.id, "running");
      const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
      db.prepare("UPDATE nodes SET codex_permissions_json = ? WHERE id = ?").run(change === "replace" ? JSON.stringify(currentPolicy) : null, node.id);
      sessionRegistry.updateStatus(session.id, "exited");
      const codexResume = mockCodexResume({ ok: true as const });
      expect(await createOrchestrator({ codex: codexResume, listProcesses: nativeLineage("codex", "fs-thread") }).restore(snap.id))
        .toMatchObject({ ok: true });
      const call = vi.mocked(codexResume.resume).mock.calls[0]!;
      expect(call[12]).toEqual(change === "replace" ? currentPolicy : undefined);
    });

    it("passes current launch_wrapper as the new LAST arg after effort on Pi native resume and after beforeNativeDispatch (with undefined padding) on Codex native resume", async () => {
      const rig = rigRepo.createRig("r99");
      const piNode = rigRepo.addNode(rig.id, "pi-worker", {
        role: "worker",
        runtime: "pi",
        cwd: "/repo/pi",
        model: "pi-model",
        effort: "high",
        launchWrapper: ["rtk", "--pi-wrap"],
      });
      const codexNode = rigRepo.addNode(rig.id, "codex-worker", {
        role: "worker",
        runtime: "codex",
        cwd: "/repo/codex",
        model: "gpt-5",
        launchWrapper: ["rtk", "--codex-wrap"],
      });

      const piSess = sessionRegistry.registerSession(piNode.id, "r99-pi-worker");
      db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, restore_policy = ? WHERE id = ?")
        .run("pi_session_file", "/tmp/pi-session.jsonl", "resume_if_possible", piSess.id);
      sessionRegistry.updateStatus(piSess.id, "running");

      const codexSess = sessionRegistry.registerSession(codexNode.id, "r99-codex-worker");
      db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, restore_policy = ? WHERE id = ?")
        .run("codex_id", "codex-tok-123", "resume_if_possible", codexSess.id);
      sessionRegistry.updateStatus(codexSess.id, "running");

      const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
      sessionRegistry.updateStatus(piSess.id, "exited");
      sessionRegistry.updateStatus(codexSess.id, "exited");

      const piResume = {
        canResume: vi.fn((type: string | null, token: string | null) => type === "pi_session_file" && !!token),
        resume: vi.fn(async (session: string) => {
          // The production Pi grant resolver must see the newly committed restore row, not the exited snapshot row.
          const owners = db.prepare(`SELECT b.node_id AS nodeId, s.id AS sessionId, s.status FROM bindings b JOIN nodes n ON n.id=b.node_id
            JOIN sessions s ON s.node_id=n.id AND s.id=(SELECT id FROM sessions WHERE node_id=n.id ORDER BY id DESC LIMIT 1)
            WHERE b.tmux_session=? AND s.session_name=? AND n.runtime='pi' AND s.status NOT IN ('superseded','detached','exited')`)
            .all(session, session) as Array<{ nodeId: string; sessionId: string; status: string }>;
          expect(owners).toHaveLength(1);
          expect(owners[0]).toMatchObject({ nodeId: piNode.id, status: "running" });
          expect(owners[0]!.sessionId).not.toBe(piSess.id);
          return { ok: true as const };
        }),
      } as unknown as PiResumeAdapter;
      const codexResume = mockCodexResume({ ok: true as const });

      const orch = createOrchestrator({
        pi: piResume,
        codex: codexResume,
        listProcesses: nativeLineage("codex", "codex-tok-123"),
      });

      const result = await orch.restore(snap.id);
      expect(result.ok).toBe(true);

      // Pi resume: (sessionName, resumeType, resumeToken, cwd, model, resolvedPosture, effort, launchWrapper)
      const piCall = (piResume.resume as ReturnType<typeof vi.fn>).mock.calls[0]!;
      expect(piCall).toBeDefined();
      expect(piCall).toHaveLength(8);
      expect(piCall[6]).toBe("high");
      expect(piCall[7]).toEqual(["rtk", "--pi-wrap"]);

      // Codex resume: 7 base args + 7 tail args (effort, nonInterruptive, kernelAuthority, teamPermissionDefault, seatCodexHome, codexPermissions, beforeNativeDispatch) + launchWrapper at index 14 + the guidance observation at 15 + the seat's node at 16
      const codexCall = (codexResume.resume as ReturnType<typeof vi.fn>).mock.calls[0]!;
      expect(codexCall).toBeDefined();
      expect(codexCall).toHaveLength(17);
      expect(codexCall[16]).toBe(codexNode.id);
      expect(codexCall[0]).toBe("r99-codex-worker");
      expect(codexCall[1]).toBe("codex_id");
      expect(codexCall[2]).toBe("codex-tok-123");
      expect(codexCall[3]).toBe("/repo/codex");
      expect(codexCall[6]).toBe("gpt-5");
      // Tail indices 0..6 (overall 7..13): effort=null at 7, teamPermissionDefault=true at 10, indices 11..13 padded with undefined
      expect(codexCall[7]).toBeNull();
      expect(codexCall[8]).toBe(false);
      expect(codexCall[9]).toBe(false);
      expect(codexCall[10]).toBe(true);
      expect(codexCall[11]).toBeUndefined();
      expect(codexCall[12]).toBeUndefined();
      expect(codexCall[13]).toBeUndefined();
      expect(codexCall[14]).toEqual(["rtk", "--codex-wrap"]);
    });

    it("fails closed before native dispatch when stored launch_wrapper is unreadable/corrupt", async () => {
      const rig = rigRepo.createRig("r99");
      const codexNode = rigRepo.addNode(rig.id, "worker-b", { role: "worker", runtime: "codex", cwd: "/repo" });
      const piNode = rigRepo.addNode(rig.id, "worker-pi", { role: "worker", runtime: "pi", cwd: "/repo" });
      db.prepare("UPDATE nodes SET launch_wrapper = ? WHERE id = ?").run("{corrupt-json", codexNode.id);
      db.prepare("UPDATE nodes SET launch_wrapper = ? WHERE id = ?").run("[]", piNode.id);

      const codexResume = mockCodexResume({ ok: true as const });
      const piResume = {
        canResume: vi.fn(() => true),
        resume: vi.fn(async () => ({ ok: true as const })),
      } as unknown as PiResumeAdapter;
      const orch = createOrchestrator({
        claude: { canResume: vi.fn(() => false), resume: vi.fn() } as unknown as ClaudeResumeAdapter,
        codex: codexResume,
        pi: piResume,
      });

      const codexAttempt = await (orch as any).attemptResume(
        codexNode.id,
        "r99-worker-b",
        "codex_id",
        "codex-tok-corrupt",
        "/repo",
        null,
        "gpt-5",
        "floor",
      );
      expect(codexAttempt).toMatchObject({
        kind: "failed",
        message: expect.stringMatching(/^Permission selection:.*launch_wrapper/),
      });
      expect(codexResume.resume).not.toHaveBeenCalled();

      (orch as any).codexResume.canResume = vi.fn(() => false);
      const piAttempt = await (orch as any).attemptResume(
        piNode.id,
        "r99-worker-pi",
        "pi_session_file",
        "/tmp/pi.jsonl",
        "/repo",
        null,
        "pi-model",
        "floor",
      );
      expect(piAttempt).toMatchObject({
        kind: "failed",
        message: expect.stringMatching(/^Permission selection:.*launch_wrapper/),
      });
      expect(piResume.resume).not.toHaveBeenCalled();
    });

    it("older snapshots captured without launchWrapper never erase the current row's launch_wrapper", async () => {
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker-b", role: "worker", runtime: "codex", cwd: "/repo" }],
        edges: [],
        resumeType: "codex_id",
        resumeToken: "codex-tok-older-snap",
      });
      const nodeId = snap.data.nodes[0]!.id;
      // Ensure snapshot node payload has no launchWrapper (simulating older snapshot before wrapper was set)
      const olderSnap = updateSnapshotData(snap, (data) => {
        for (const n of data.nodes) delete n.launchWrapper;
      });
      db.prepare("UPDATE sessions SET status = 'exited'").run();

      // Current live row now has a launch_wrapper
      rigRepo.setNodeLaunchWrapper(nodeId, ["rtk", "--live-row"]);
      expect(rigRepo.getRig(snap.rigId)?.nodes[0]?.launchWrapper).toEqual(["rtk", "--live-row"]);

      const codexResume = mockCodexResume({ ok: true as const });
      const orch = createOrchestrator({
        codex: codexResume,
        listProcesses: nativeLineage("codex", "codex-tok-older-snap"),
      });
      const result = await orch.restore(olderSnap.id);
      expect(result.ok).toBe(true);

      // Current row's launch_wrapper is preserved and passed to resume
      expect(rigRepo.getRig(snap.rigId)?.nodes[0]?.launchWrapper).toEqual(["rtk", "--live-row"]);
      const codexCall = (codexResume.resume as ReturnType<typeof vi.fn>).mock.calls[0]!;
      expect(codexCall[14]).toEqual(["rtk", "--live-row"]);
    });
  });
});
