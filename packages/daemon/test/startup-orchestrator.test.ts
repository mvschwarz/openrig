import { nativeSessionsForNode } from "../src/domain/native-session-history.js";
import * as codexConfig from "../src/domain/codex-network-default.js";
import { codexGuidanceSettings } from "../src/domain/codex-guidance-budget.js";
import { ActivityGrantStore } from "../src/domain/activity-grants.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { SessionRegistry, sessionCommunityHarnessSelect, sessionCommunityRunnerSelect } from "../src/domain/session-registry.js";
import { COMMUNITY_HARNESS_RUNG_INVENTORY, COMMUNITY_RUNNER_RUNG_INVENTORY, runtimeRungInventory } from "../src/domain/activity-taxonomy.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { StartupOrchestrator, COMMUNITY_FIRST_INPUT_BUDGET_BYTES, TYPED_FIRST_INPUT_FOLD_BUDGET_BYTES, getLatestStartupFailedEvent, isRecoverableStartupFailure, type StartupInput, type StartupResult } from "../src/domain/startup-orchestrator.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { seatDeliveryGuardSchema } from "../src/db/migrations/087_seat_delivery_guard.js";
import type { RuntimeAdapter, NodeBinding, ResolvedStartupFile, ProjectionResult, StartupDeliveryResult, ReadinessResult, PreparedInput } from "../src/domain/runtime-adapter.js";
import { resolveConcreteHint } from "../src/domain/runtime-adapter.js";
import type { ProjectionPlan } from "../src/domain/projection-planner.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import type { StartupAction, StartupFile } from "../src/domain/types.js";
import { PodRigInstantiator } from "../src/domain/rigspec-instantiator.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { deriveOriented, issueStartupChallenge, verifyStartupProof, STARTUP_PROOF_INSTRUCTION_LINE } from "../src/domain/startup-proof.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { AppliedLaunchObservationStore } from "../src/domain/applied-launch-observation-store.js";
import { observeClaudePermission } from "../src/domain/permission-drift.js";
import type { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { assessNativeResumeProbe } from "../src/domain/native-resume-probe.js";
import { createHash } from "node:crypto";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { OmpTuiRuntimeAdapter } from "../src/adapters/omp-tui-runtime-adapter.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { CommunityHarnessRuntimeAdapter } from "../src/adapters/community-harness-runtime-adapter.js";
import { SeatAttentionReconciler } from "../src/domain/seat-attention-reconciler.js";
import { getNodeInventory } from "../src/domain/node-inventory.js";
import { SEAT_SKILLS_BOOTSTRAP_LINE, describeSkillRouterFootprint, ensureSeatSkillPlugin, seatSkillPaths } from "../src/domain/seat-skill-storage.js";
import { managedBlockRecords } from "../src/domain/managed-block-records.js";
import { prepareSeatLaunchAdditions, recordConversationPrompt, systemPromptPendingNote } from "../src/domain/seat-launch-additions.js";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { Hono } from "hono";
import type { ProcessTableRow } from "../src/domain/process-table.js";

// The shared process table and a census begun now, as the orchestrator reads them when it's given no lister of its own (as
// the daemon's startup builds it). A test can stand in for either; otherwise each is the real read.
const processTable = vi.hoisted(() => ({ shared: null as null | (() => ProcessTableRow[]), now: null as null | (() => ProcessTableRow[]) }));
vi.mock("../src/domain/process-table.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/domain/process-table.js")>();
  return {
    ...actual,
    readProcessTable: () => (processTable.shared ? Promise.resolve(processTable.shared()) : actual.readProcessTable()),
    readProcessTableCensusNow: () => (processTable.now ? Promise.resolve({ rows: processTable.now(), permissionHiddenPids: [] }) : actual.readProcessTableCensusNow()),
  };
});
afterEach(() => { processTable.shared = null; processTable.now = null; });
import { execFileSync } from "node:child_process";
import { nodesRoutes } from "../src/routes/sessions.js";
import { compactNodeProjection } from "../../cli/src/commands/ps.js";
import { roleMcpReader } from "../src/domain/role-mcp.js";
import { stepWallClock } from "./helpers/wall-step.js";
import { CLAUDE_MCP_SERVER_PROMPT, CLAUDE_MCP_SERVER_PROMPT_NUMBERED, MINE_PROMPT_REASON } from "./fixtures/claude-mcp-server-prompt.js";

// -- Mocks --

function mockTmux(overrides?: Partial<TmuxAdapter>): TmuxAdapter {
  return {
    sendText: vi.fn(async () => ({ ok: true as const })),
    hasSession: vi.fn(async () => true),
    createSession: vi.fn(async () => ({ ok: true as const })),
    killSession: vi.fn(async () => ({ ok: true as const })),
    listSessions: vi.fn(async () => []),
    listWindows: vi.fn(async () => []),
    listPanes: vi.fn(async () => [{ id: "%1", index: 0, cwd: "/project", width: 80, height: 24, active: true }]),
    getPanePid: vi.fn(async () => 4242),
    getPaneCommand: vi.fn(async () => "claude"),
    sendKeys: vi.fn(async () => ({ ok: true as const })),
    capturePaneContent: vi.fn(async () => "❯ \n────────────────────\n⏵⏵ accept edits on (shift+tab to cycle)\n"),
    ...overrides,
  } as unknown as TmuxAdapter;
}

function mockAdapter(overrides?: Partial<RuntimeAdapter>): RuntimeAdapter {
  return {
    runtime: "claude-code",
    listInstalled: vi.fn(async () => []),
    project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
    deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
    checkReady: vi.fn(async () => ({ ready: true })),
    // A successful managed Claude resume returns the identity it resumed.
    launchHarness: vi.fn(async (_binding, opts) => ({ ok: true,
      ...(opts.resumeToken ? { resumeToken: opts.resumeToken, resumeType: "claude_id" } : {}) })),
    ...overrides,
  };
}

function emptyPlan(): ProjectionPlan {
  return { runtime: "claude-code", cwd: ".", entries: [], startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [] };
}

function makeBinding(): NodeBinding {
  return { id: "b1", nodeId: "n1", tmuxSession: "r01-impl", tmuxWindow: null, tmuxPane: null, cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd: "." };
}

function makeAction(overrides?: Partial<StartupAction>): StartupAction {
  return { type: "slash_command", value: "/test", phase: "after_ready", appliesOn: ["fresh_start", "restore"], idempotent: true, ...overrides };
}

function makeIdentityAction(overrides?: Partial<StartupAction>): StartupAction {
  return {
    type: "send_text",
    value: [
      "dev-impl@test-rig",
      "OpenRig session identity:",
      "- rig: test-rig",
      "- pod: dev",
      "- member: impl",
      "- logical_id: dev.impl",
      "- session: dev-impl@test-rig",
    ].join("\n"),
    phase: "after_ready",
    appliesOn: ["fresh_start", "restore"],
    idempotent: true,
    builtin: "session_identity",
    ...overrides,
  };
}

describe("StartupOrchestrator", () => {
  let db: Database.Database;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let rigRepo: RigRepository;
  let tmux: TmuxAdapter;

  beforeEach(() => {
    db = createFullTestDb();
    sessionRegistry = new SessionRegistry(db);
    eventBus = new EventBus(db);
    rigRepo = new RigRepository(db);
    tmux = mockTmux();
  });

  afterEach(() => { db.close(); });

  function createOrchestrator(
    opts?: TmuxAdapter | { tmux?: TmuxAdapter; readFile?: (path: string) => string; readinessSettings?: Pick<SettingsStore, "resolveOne"> },
  ): StartupOrchestrator {
    const normalized = opts && "sendText" in opts
      ? { tmux: opts as TmuxAdapter }
      : (opts ?? {});
    return new StartupOrchestrator({
      db,
      sessionRegistry,
      eventBus,
      tmuxAdapter: normalized.tmux ?? tmux,
      readFile: normalized.readFile,
      readinessSettings: normalized.readinessSettings ?? ({
        resolveOne: () => ({ value: 30, source: "default", defaultValue: 30 }),
      } as unknown as Pick<SettingsStore, "resolveOne">),
      sleep: async () => {},
      listProcesses: async () => {
        const latest = sessionRegistry.getSessionsForRig(rigRepo.listRigs()[0]?.id ?? "").at(-1);
        const argv = latest?.resumeToken ? ["codex", "resume", latest.resumeToken] : ["codex"];
        return [{ pid: 4242, ppid: 1, pgid: 4242, tpgid: 4242, executableName: "codex",
          command: argv.join(" "), argv, startedAt: "Sat Jan  1 12:00:00 2000" }];
      },
    });
  }

  // A seat's launch recipe holds its own pod and member; a recipe without one reads as unavailable.
  const seatPods = [{ id: "dev", label: "Dev", members: [{ id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "." }], edges: [] }];

  function seedSession(): { rigId: string; nodeId: string; sessionId: string } {
    const rig = rigRepo.createRig("test-rig");
    const node = rigRepo.addNode(rig.id, "impl", { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, "r01-impl");
    sessionRegistry.updateStatus(session.id, "running");
    return { rigId: rig.id, nodeId: node.id, sessionId: session.id };
  }

  function makeInput(seed: { rigId: string; nodeId: string; sessionId: string }, overrides?: Partial<StartupInput>): StartupInput {
    return {
      rigId: seed.rigId,
      nodeId: seed.nodeId,
      sessionId: seed.sessionId,
      binding: makeBinding(),
      adapter: mockAdapter(),
      plan: emptyPlan(),
      resolvedStartupFiles: [],
      startupActions: [],
      isRestore: false,
      ...overrides,
    };
  }

  it.each(["claude-code", "codex"] as const)("makes the selected role MCP resource available before the %s launch", async runtime => {
    const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "startup-role-mcp-"));
    try {
      const source = nodePath.join(root, "role.json");
      nodeFs.writeFileSync(source, JSON.stringify({ mcpServers: { docs: { type: "stdio", command: "fixture-docs" } } }));
      const seed = seedSession();
      const read = roleMcpReader(db);
      const launches: string[][] = [];
      const adapter = mockAdapter({ runtime, launchHarness: async binding => {
        launches.push(read(binding.nodeId, runtime).args);
        return { ok: true };
      } });
      const plan: ProjectionPlan = { ...emptyPlan(), runtime, entries: [{
        category: "runtime_resource", effectiveId: "role:tools", sourceSpec: "role", sourcePath: root,
        resourcePath: "role.json", absolutePath: source, resourceType: "mcp_servers", classification: "safe_projection",
      }] };
      const input = makeInput(seed, { adapter, plan, binding: { ...makeBinding(), nodeId: seed.nodeId } });
      expect(await createOrchestrator().startNode(input)).toMatchObject({ ok: true });
      expect(launches).toHaveLength(1);
      expect(launches[0]?.join(" ")).toContain("fixture-docs");
      // The next managed launch reads source bytes without persisting the map into an account file.
      nodeFs.writeFileSync(source, JSON.stringify({ mcpServers: { docs: { type: "stdio", command: "updated-fixture" } } }));
      expect(read(seed.nodeId, runtime).args.join(" ")).toContain("updated-fixture");
      expect(read("unselected-seat", runtime).args).toEqual([]);
    } finally { nodeFs.rmSync(root, { recursive: true, force: true }); }
  });

  it.each(["ready", "marker-scrolled-out", "marker-unavailable", "process-only", "different-id", "rejected", "earlier-rejection", "generation-changed"] as const)(
    "records what a later Claude start proves about a zero-turn fork (%s)", async outcome => {
      const earlier = seedSession();
      const name = "r01-impl";
      const nativeId = "11111111-1111-4111-8111-111111111111";
      const earlierId = "22222222-2222-4222-8222-222222222222";
      const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "fork-reopen-"));
      try {
        nodeFs.mkdirSync(nodePath.join(root, "projects"));
        sessionRegistry.updateResumeToken(earlier.sessionId, "claude_id", earlierId, "scrape");
        sessionRegistry.updateStatus(earlier.sessionId, "superseded");
        const fork = sessionRegistry.registerSession(earlier.nodeId, name);
        sessionRegistry.updateResumeToken(fork.id, "claude_id", nativeId, "scrape");
        sessionRegistry.setContinuity(fork.id, "forked");
        sessionRegistry.updateStatus(fork.id, "superseded");
        const attempt = sessionRegistry.registerSession(earlier.nodeId, name);
        sessionRegistry.updateStatus(attempt.id, "running");
        sessionRegistry.updateBinding(earlier.nodeId, { tmuxSession: name, tmuxPane: "%1" });
        const generation = sessionRegistry.currentOccupantTenure(earlier.nodeId)?.generationUuid;
        const typed = "( . '/fixture/current-launch' )";
        const rejected = outcome === "different-id" || outcome === "rejected";
        const missingMarker = outcome === "marker-scrolled-out" || outcome === "marker-unavailable";
        const hasInput = outcome === "ready" || outcome === "earlier-rejection" || outcome === "generation-changed" || missingMarker;
        const screen = hasInput
          ? ["Claude Code v2.1.320", "────────────────────", "❯ ", "────────────────────", "  ? for shortcuts"].join("\n")
          : rejected ? `No conversation found with session ID: ${outcome === "rejected" ? nativeId : earlierId}` : "";
        const target = mockTmux({
          sendShellCommand: vi.fn(async () => {
            if (outcome === "generation-changed") sessionRegistry.mintOccupantTenure(earlier.nodeId, "initial");
            return { ok: true as const };
          }),
          stagedLaunchTypedLine: () => outcome === "marker-unavailable" ? undefined : typed,
          stagedLaunchUnread: () => false,
          getPaneCommand: async () => rejected ? "zsh" : "claude",
          capturePaneContent: async () => missingMarker ? screen
            : `${outcome === "earlier-rejection" ? `No conversation found with session ID: ${nativeId}\n` : ""}$ ${typed}\n${screen}`,
        });
        const startedAt = "Fri Dec 4 09:00:00 2026";
        const argv = ["claude", "--resume", nativeId];
        const listProcesses = () => [{ pid: 4242, ppid: 1, pgid: 4242, tpgid: 4242, startedAt,
          executableName: rejected ? "zsh" : "claude", command: rejected ? "zsh" : argv.join(" "),
          argv: rejected ? ["zsh"] : argv }];
        const adapter = new ClaudeCodeAdapter({ tmux: target, sleep: async () => {}, listProcesses, readinessTimeoutMs: 10,
          seatLaunchEnvironment: { command: async (_name: string, command: string) => command } as never,
          fsOps: { readFile: () => { throw new Error("fixture has no settings"); },
            writeFile: () => {}, exists: () => false, mkdirp: () => {}, copyFile: () => {}, listFiles: () => [] } });
        const orchestrator = new StartupOrchestrator({ db, sessionRegistry, eventBus, tmuxAdapter: target,
          listProcesses, sleep: async () => {} });
        const input = makeInput({ ...earlier, sessionId: attempt.id }, {
          adapter, binding: { ...makeBinding(root), nodeId: earlier.nodeId, tmuxPane: "%1" },
          resumeType: "claude_id", resumeToken: nativeId, isRestore: true, allowFreshFallback: true,
        });
        const result = await orchestrator.startNode(input);
        const expected = outcome === "ready" || outcome === "earlier-rejection" ? "ready"
          : outcome === "rejected" ? "unavailable" : "unknown";
        const history = nativeSessionsForNode(db, earlier.nodeId, { env: { CLAUDE_CONFIG_DIR: root } })!;
        expect(history.sessions.find(s => s.id === fork.id)?.claudeFork).toEqual({ storage: "interactive_only", reopen: expected });
        expect(JSON.stringify(history)).not.toContain(nativeId);
        const evidence = db.prepare(`SELECT fork_reopen_native_id, fork_reopen_attempt_id, fork_reopen_generation,
          fork_reopen_result FROM sessions WHERE id = ?`).get(fork.id);
        expect(evidence).toEqual(outcome === "generation-changed"
          ? { fork_reopen_native_id: null, fork_reopen_attempt_id: null, fork_reopen_generation: null, fork_reopen_result: null }
          : { fork_reopen_native_id: nativeId, fork_reopen_attempt_id: attempt.id,
            fork_reopen_generation: generation, fork_reopen_result: expected });
        if (outcome === "ready") {
          const project = nodePath.join(root, "projects", "fixture");
          nodeFs.mkdirSync(project);
          nodeFs.writeFileSync(nodePath.join(project, `${nativeId}.jsonl`), "{}\n");
          expect(nativeSessionsForNode(db, earlier.nodeId, { env: { CLAUDE_CONFIG_DIR: root } })?.sessions
            .find(s => s.id === fork.id)?.claudeFork).toEqual({ storage: "stored", reopen: "ready" });
        }
        expect(target.sendText).not.toHaveBeenCalled();
        expect(target.sendKeys).not.toHaveBeenCalled();
        expect(target.sendShellCommand).toHaveBeenCalledTimes(1);
        if (outcome === "rejected") {
          expect(result).toMatchObject({ ok: false, missingConversation: true,
            errors: [expect.stringContaining(earlier.sessionId)] });
          sessionRegistry.updateStatus(attempt.id, "exited");
          const retry = sessionRegistry.registerSession(earlier.nodeId, name);
          sessionRegistry.updateStatus(retry.id, "running");
          expect(await orchestrator.startNode({ ...input, sessionId: retry.id })).toMatchObject({
            ok: false, missingConversation: true, errors: [expect.stringContaining(earlier.sessionId)] });
          expect(target.sendShellCommand).toHaveBeenCalledTimes(1);
        } else if (outcome === "different-id") {
          expect(result).toMatchObject({ ok: false, startupStatus: "attention_required" });
        } else {
          expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
        }
      } finally {
        nodeFs.rmSync(root, { recursive: true, force: true });
      }
    });

  it("uses snapshot actions rather than newer live overrides on fresh-primed restore", async () => {
    const seed = seedSession();
    const old = makeAction({ type: "send_text", value: "snapshot text" });
    const recipe = { version: 1, rigRoot: "/tmp", rigSpec: { version: "0.2", name: "test-rig", pods: seatPods }, startupTextOverrides: [{ before: old, value: "newer text" }] };
    db.prepare("UPDATE nodes SET launch_recipe_json = ? WHERE id = ?").run(JSON.stringify(recipe), seed.nodeId);
    expect(rigRepo.getNodeLaunchRecipe(seed.nodeId)).toEqual(recipe); // the fixture is a recipe the seat reads
    const result = await createOrchestrator().startNode(makeInput(seed, { snapshotStartupActions: true, startupActions: [old] }));
    expect(result.ok).toBe(true);
    const sent = vi.mocked(tmux.sendText).mock.calls.map(call => call[1]);
    expect(sent).toContain("snapshot text");
    expect(sent).not.toContain("newer text");
  });

  it("allows an empty replay plan even when a live override exists", async () => {
    const seed = seedSession();
    const old = makeAction({ type: "send_text", value: "original" });
    const recipe = { version: 1, rigRoot: "/tmp", rigSpec: { version: "0.2", name: "test-rig", pods: seatPods }, startupTextOverrides: [{ before: old, value: "new" }] };
    db.prepare("UPDATE nodes SET launch_recipe_json = ? WHERE id = ?").run(JSON.stringify(recipe), seed.nodeId);
    expect(rigRepo.getNodeLaunchRecipe(seed.nodeId)).toEqual(recipe); // the fixture is a recipe the seat reads
    const result = await createOrchestrator().startNode(makeInput(seed, { startupActions: [] }));
    expect(result.ok).toBe(true);
    expect(result.warnings ?? []).not.toEqual(expect.arrayContaining([expect.stringContaining("stale")]));
  });

  it("starts with source text when an override overlaps resolved actions", async () => {
    const seed = seedSession();
    const old = makeAction({ type: "send_text", value: "original" });
    const other = { ...old, value: "replacement" };
    const recipe = { version: 1, rigRoot: "/tmp", rigSpec: { version: "0.2", name: "test-rig", pods: seatPods }, startupTextOverrides: [{ before: old, value: other.value }] };
    db.prepare("UPDATE nodes SET launch_recipe_json = ? WHERE id = ?").run(JSON.stringify(recipe), seed.nodeId);
    expect(rigRepo.getNodeLaunchRecipe(seed.nodeId)).toEqual(recipe); // the fixture is a recipe the seat reads
    const result = await createOrchestrator().startNode(makeInput(seed, { startupActions: [old, other] }));
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual(expect.arrayContaining([expect.stringContaining("stale") ]));
    expect(vi.mocked(tmux.sendText).mock.calls.map(call => call[1])).toEqual(expect.arrayContaining(["original", "replacement"]));
  });

  it.each([false, true])("revokes its exact run grant on later readiness failure, replacement=%s", async replace => {
    const seed = seedSession();
    db.prepare("UPDATE nodes SET runtime = 'pi' WHERE id = ?").run(seed.nodeId);
    db.prepare("INSERT INTO bindings (id,node_id,tmux_session,tmux_pane) VALUES ('bound',?,'r01-impl','%1')").run(seed.nodeId);
    const grants = new ActivityGrantStore(db);
    const issue = (runId: string) => grants.issue({ nodeId: seed.nodeId, generation: sessionRegistry.currentOccupantTenure(seed.nodeId)!.generationUuid,
      issuedBy: "launch", run: { runId, sessionId: seed.sessionId, binding: { runtime: "pi", runner: 0, pane: "%1", panePid: 101 } } });
    const first = issue("first"); grants.activate(first.grantId);
    let replacement: ReturnType<typeof issue> | undefined;
    const adapter = mockAdapter({ runtime: "pi", launchHarness: vi.fn(async () => ({ ok: true, activityGrantId: first.grantId })),
      checkReady: vi.fn(async () => { if (replace) { replacement = issue("replacement"); grants.activate(replacement.grantId); } throw new Error("readiness unavailable"); }) });
    const result = await createOrchestrator().startNode(makeInput(seed, { adapter,
      binding: { ...makeBinding(), nodeId: seed.nodeId, tmuxPane: "%1" } }));
    expect(result.startupStatus).toBe("failed");
    expect(grants.get(first.grantId)?.revokedAt).not.toBeNull();
    if (replacement) expect(grants.standing(replacement.grantId)).toBe("current");
  });

  it("revokes its run when context delivery reveals a definitive readiness gate", async () => {
    const seed = seedSession();
    db.prepare("UPDATE nodes SET runtime = 'pi' WHERE id = ?").run(seed.nodeId);
    db.prepare("INSERT INTO bindings (id,node_id,tmux_session,tmux_pane) VALUES ('bound',?,'r01-impl','%1')").run(seed.nodeId);
    const grants = new ActivityGrantStore(db);
    const grant = grants.issue({ nodeId: seed.nodeId, generation: sessionRegistry.currentOccupantTenure(seed.nodeId)!.generationUuid,
      issuedBy: "launch", run: { runId: "first", sessionId: seed.sessionId, binding: { runtime: "pi", runner: 0, pane: "%1", panePid: 101 } } });
    grants.activate(grant.grantId);
    const adapter = mockAdapter({ runtime: "pi", launchHarness: vi.fn(async () => ({ ok: true, activityGrantId: grant.grantId })),
      checkReady: vi.fn().mockResolvedValueOnce({ ready: true }).mockResolvedValue({ ready: false, code: "login_required", reason: "login needed" }) });
    const result = await createOrchestrator().startNode(makeInput(seed, { adapter, startupActions: [makeAction({ type: "send_text", value: "startup text" })],
      binding: { ...makeBinding(), nodeId: seed.nodeId, tmuxPane: "%1" } }));
    expect(result.startupStatus).toBe("attention_required");
    expect(grants.get(grant.grantId)?.revokedAt).not.toBeNull();
  });

  // "refused file" turns red when a refused optional file lets the next startup file be pasted.
  it.each(["optional file", "refused file", "action", "challenge", "Enter", "thrown Enter", "thrown paste"])(
    "holds Windows Codex startup after a failed %s", async source => {
      const seed = seedSession();
      db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(seed.nodeId);
      tmux = mockTmux({ isNativeWindows: true });
      const native = new CodexRuntimeAdapter({ tmux, sleep: async () => {},
        fsOps: { readFile: path => path, exists: () => false, writeFile: () => {}, mkdirp: () => {} } });
      const file = (path: string): ResolvedStartupFile => ({
        path, absolutePath: path, ownerRoot: ".", deliveryHint: "send_text", required: false, appliesOn: ["fresh_start"],
      });
      const target = source.endsWith("Enter") ? tmux.sendKeys : tmux.sendText;
      const files = source.endsWith("file");
      const second = source === "refused file" ? "refused" : "uncertain";
      if (files) vi.mocked(tmux.sendText).mockResolvedValueOnce({ ok: true });
      if (source === "refused file") vi.mocked(tmux.sendText)
        .mockResolvedValueOnce({ ok: false, code: "unknown", message: "no write", inputIssued: false });
      else if (source.startsWith("thrown")) vi.mocked(target).mockRejectedValueOnce(new Error("delivery lost"));
      else vi.mocked(target).mockResolvedValueOnce({ ok: false, code: "unknown", message: "delivery lost", inputIssued: true });
      const orchestrator = createOrchestrator();
      const result = await orchestrator.startNode(makeInput(seed, {
        adapter: mockAdapter({ runtime: "codex", deliverStartup: native.deliverStartup.bind(native) }),
        resolvedStartupFiles: files ? [file("accepted"), file(second), file("next")] : [],
        startupActions: [source === "challenge" ? makeAction({ type: "startup_proof", value: "authenticated" })
          : makeAction({ type: "send_text", value: "first" }), makeAction({ value: "/later" })],
      }));
      expect(vi.mocked(tmux.sendText).mock.calls.map(call => call[1])).toEqual(files
        ? ["accepted", second] : [source === "challenge" ? expect.stringContaining("startup-proof submit") : "first"]);
      expect(tmux.sendKeys).toHaveBeenCalledTimes(files || source.endsWith("Enter") ? 1 : 0);
      expect(result).toMatchObject({ ok: false, startupStatus: "attention_required" });
      if (!result.ok) expect(result.errors.join(" ")).toMatch(source === "refused file" ? /no write This text was not sent\./ : /delivery lost.*inspect/i);
      expect(orchestrator.canContinueStartup(seed.nodeId, seed.sessionId)).toBe(false);
    });

  // Red when the adapter's note on a startup text it delivered (psmux: a Windows Codex pane whose reader it couldn't
  // confirm) doesn't reach the startup's warnings.
  it("reports the adapter's warning on a delivered Windows Codex startup text", async () => {
    const seed = seedSession();
    db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(seed.nodeId);
    tmux = mockTmux({ isNativeWindows: true });
    const native = new CodexRuntimeAdapter({ tmux, sleep: async () => {},
      fsOps: { readFile: path => path, exists: () => false, writeFile: () => {}, mkdirp: () => {} } });
    vi.mocked(tmux.sendText).mockResolvedValueOnce({ ok: true, warnings: ["reader not confirmed"] });
    const result = await createOrchestrator().startNode(makeInput(seed, {
      adapter: mockAdapter({ runtime: "codex", deliverStartup: native.deliverStartup.bind(native) }),
      resolvedStartupFiles: [{ path: "role.md", absolutePath: "role.md", ownerRoot: ".", deliveryHint: "send_text", required: true,
        appliesOn: ["fresh_start"] }],
    }));
    expect(vi.mocked(tmux.sendText).mock.calls.map(call => call[1])).toEqual(["role.md"]);
    expect(result).toMatchObject({ ok: true, warnings: expect.arrayContaining(["reader not confirmed"]) });
  });

  // Red when the person isn't told which required files Codex didn't get, or reads that nothing at all was sent.
  it("names the required startup files a Windows Codex did not get", async () => {
    const seed = seedSession();
    db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(seed.nodeId);
    tmux = mockTmux({ isNativeWindows: true });
    const native = new CodexRuntimeAdapter({ tmux, sleep: async () => {},
      fsOps: { readFile: path => path, exists: () => false, writeFile: () => {}, mkdirp: () => {} } });
    vi.mocked(tmux.sendText).mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, code: "unknown", message: "no write.", inputIssued: false });
    const result = await createOrchestrator().startNode(makeInput(seed, {
      adapter: mockAdapter({ runtime: "codex", deliverStartup: native.deliverStartup.bind(native) }),
      resolvedStartupFiles: ["accepted.md", "refused.md", "held.md"].map(path => ({
        path, absolutePath: path, ownerRoot: ".", deliveryHint: "send_text", required: true, appliesOn: ["fresh_start"] })),
    }));
    expect(result).toMatchObject({ ok: false, startupStatus: "attention_required", errors: [
      "Post-launch file delivery failed: refused.md: no write. This text was not sent.",
      "Post-launch file delivery failed: held.md: Later startup input was held: no write. This text was not sent.",
    ] });
  });

  // Red when a failed prompt that carried startup files doesn't name them, so the person can't tell what to give by hand.
  // macOS and Linux keep main's message.
  it.each([["initial_identity", true], ["restore_preload", true], ["initial_identity", false]] as const)(
    "names the startup files a failed Codex %s prompt carried, native Windows %s", async (source, windows) => {
    const seed = seedSession();
    db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(seed.nodeId);
    tmux = mockTmux({ isNativeWindows: windows });
    vi.mocked(tmux.sendText).mockResolvedValueOnce({ ok: false, code: "unknown", message: "delivery lost", inputIssued: true });
    const file = (path: string): ResolvedStartupFile => ({
      path, absolutePath: path, ownerRoot: ".", deliveryHint: "send_text", required: true, appliesOn: ["fresh_start", "restore"] });
    const result = await createOrchestrator({ readFile: path => `Contents of ${path}` }).startNode(makeInput(seed, {
      adapter: mockAdapter({ runtime: "codex" }),
      ...(source === "restore_preload" ? { isRestore: true, resumeToken: "thread-1", resumeType: "codex_id" } : {}),
      resolvedStartupFiles: [file("role.md"), file("extra.md")],
      startupActions: [source === "initial_identity" ? makeIdentityAction() : makeAction({ type: "send_text", value: "load skills" })],
    }));
    expect(tmux.sendText).toHaveBeenCalledOnce();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join(" ")).toMatch(!windows ? /^Initial session identity prompt failed: delivery lost(?![^]*carried)/
      : source === "initial_identity"
        ? /^Initial session identity prompt failed: delivery lost.* It carried these startup files: role\.md, extra\.md\.$/
        : /^Restore preload prompt failed: delivery lost.* It carried these startup files: role\.md\. These required startup files were not sent: extra\.md\.$/);
  });

  // Red when a failed prompt doesn't name the required files left for after it (the identity prompt folds files up to
  // its budget; the restore preload carries one), which then never go. An optional one isn't named.
  it.each(["initial_identity", "restore_preload"] as const)("names the required startup files left behind a failed Windows Codex %s prompt", async (source) => {
    const seed = seedSession();
    db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(seed.nodeId);
    tmux = mockTmux({ isNativeWindows: true });
    vi.mocked(tmux.sendText).mockResolvedValueOnce({ ok: false, code: "unknown", message: "delivery lost", inputIssued: true });
    const file = (path: string, required = true): ResolvedStartupFile => ({
      path, absolutePath: path, ownerRoot: ".", deliveryHint: "send_text", required, appliesOn: ["fresh_start", "restore"] });
    const result = await createOrchestrator({ readFile: path => path === "big.md" ? "x".repeat(60_000) : `Contents of ${path}` }).startNode(makeInput(seed, {
      adapter: mockAdapter({ runtime: "codex" }),
      ...(source === "restore_preload" ? { isRestore: true, resumeToken: "thread-1", resumeType: "codex_id" } : {}),
      resolvedStartupFiles: [file("role.md"), file("big.md"), file("optional.md", false), file("tail.md")],
      startupActions: [source === "initial_identity" ? makeIdentityAction() : makeAction({ type: "send_text", value: "load skills" })],
    }));
    expect(tmux.sendText).toHaveBeenCalledOnce();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join(" ")).toMatch(
      / It carried these startup files: role\.md\. These required startup files were not sent: big\.md, tail\.md\.$/);
  });

  describe("OMP native input acknowledgement", () => {
    const sources = ["initial_identity", "restore_preload", "post_launch_file", "after_files", "after_ready"] as const;

    function ompStartup(source: typeof sources[number], prepareInput?: RuntimeAdapter["prepareInput"]) {
      const seed = seedSession();
      db.prepare("UPDATE nodes SET runtime = 'omp-tui' WHERE id = ?").run(seed.nodeId);
      const file = (name: string, required = true): ResolvedStartupFile => ({
        path: name, absolutePath: `/tmp/${name}`, ownerRoot: "/tmp", deliveryHint: "send_text", required,
        appliesOn: ["fresh_start", "restore"],
      });
      // Model the adapter's required/optional handling: a failed optional file is swallowed and the
      // adapter tries the next file. The orchestrator must still hold every later native input.
      const deliverStartup: RuntimeAdapter["deliverStartup"] = vi.fn(async (files, _binding, send) => {
        const result: StartupDeliveryResult = { delivered: 0, failed: [] };
        for (const entry of files) {
          try { await send!(`file:${entry.path}`); result.delivered++; }
          catch (error) { if (entry.required) result.failed.push({ path: entry.path, error: String(error) }); }
        }
        return result;
      });
      const adapter = mockAdapter({ runtime: "omp-tui", prepareInput, deliverStartup,
        launchHarness: vi.fn(async () => ({ ok: true })) });
      const first = makeAction({ type: "send_text", value: "first action", phase: source === "after_files" ? "after_files" : "after_ready" });
      const later = makeAction({ value: "/later action", phase: source === "after_ready" ? "after_ready" : "after_files", idempotent: false });
      const input = makeInput(seed, {
        adapter,
        ...(source === "restore_preload" ? { isRestore: true, resumeToken: "/tmp/saved.jsonl", resumeType: "omp_session" } : {}),
        resolvedStartupFiles: source === "post_launch_file" ? [file("optional.md", false), file("required.md")]
          : source === "initial_identity" || source === "restore_preload" ? [file("role.md"), file("extra.md")] : [],
        startupActions: [
          ...(source === "initial_identity" ? [makeIdentityAction()] : source === "post_launch_file" ? [] : [first]),
          later, makeAction({ value: "/last action" }),
        ],
      });
      return { seed, input, adapter };
    }

    it.each(sources)("waits for the %s receipt before Enter and follows with later input only after it arrives", async source => {
      const calls: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const waits: Array<ReturnType<typeof vi.fn>> = [];
      const cancels: Array<ReturnType<typeof vi.fn>> = [];
      const prepareInput = vi.fn((_session: string, _text: string): PreparedInput => {
        calls.push("prepare");
        const first = waits.length === 0;
        const wait = vi.fn(async () => {
          calls.push("receive");
          if (first) {
            await gate;
            return "OMP normalized tabs or line endings in the staged text.";
          }
        });
        const cancel = vi.fn();
        waits.push(wait); cancels.push(cancel);
        return Object.assign(wait, { cancel });
      });
      vi.mocked(tmux.sendText).mockImplementation(async () => { calls.push("paste"); return { ok: true }; });
      vi.mocked(tmux.sendKeys).mockImplementation(async () => { calls.push("enter"); return { ok: true }; });
      const { input } = ompStartup(source, prepareInput);
      const pending = createOrchestrator({ readFile: file => `read:${file}` }).startNode(input);
      await vi.waitFor(() => expect(waits[0]).toHaveBeenCalledOnce());
      expect(calls).toEqual(["prepare", "paste", "receive"]);
      expect(tmux.sendText).toHaveBeenCalledOnce();
      expect(tmux.sendKeys).not.toHaveBeenCalled();
      release();
      expect(await pending).toMatchObject({ ok: true, startupStatus: "ready", warnings: expect.arrayContaining([expect.stringContaining("normalized")]) });
      expect(calls.slice(0, 4)).toEqual(["prepare", "paste", "receive", "enter"]);
      expect(prepareInput.mock.calls).toEqual(vi.mocked(tmux.sendText).mock.calls);
      expect(tmux.sendKeys).toHaveBeenCalledTimes(prepareInput.mock.calls.length);
      for (const cancel of cancels) expect(cancel).toHaveBeenCalledOnce();
    });

    it.each(sources)("leaves an uncertain %s visible for attention without submitting or replaying later work", async source => {
      const cancel = vi.fn();
      const receipt = Object.assign(vi.fn(async () => { throw new Error("native receipt timed out"); }), { cancel });
      const { input, seed } = ompStartup(source, vi.fn(() => receipt));
      const orchestrator = createOrchestrator({ readFile: file => `read:${file}` });
      const result = await orchestrator.startNode(input);
      expect(result).toMatchObject({ ok: false, startupStatus: "attention_required" });
      if (!result.ok) expect(result.errors.join(" ")).toContain("native receipt timed out");
      expect(tmux.sendText).toHaveBeenCalledOnce();
      expect(tmux.sendKeys).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledOnce();
      expect(orchestrator.canContinueStartup(seed.nodeId, seed.sessionId)).toBe(false);
      expect(sessionRegistry.getSessionsForRig(seed.rigId).find(session => session.id === seed.sessionId)?.startupStatus).toBe("attention_required");
    });

    it.each(["paste-result", "paste-throw", "enter-result", "enter-throw"] as const)("holds later actions after an uncertain %s failure", async failure => {
      const cancel = vi.fn();
      const receipt = Object.assign(vi.fn(async () => {}), { cancel });
      if (failure === "paste-result") vi.mocked(tmux.sendText).mockResolvedValueOnce({ ok: false, code: "tmux_error", message: "partial paste" });
      if (failure === "paste-throw") vi.mocked(tmux.sendText).mockRejectedValueOnce(new Error("partial paste"));
      if (failure === "enter-result") vi.mocked(tmux.sendKeys).mockResolvedValueOnce({ ok: false, code: "tmux_error", message: "partial submit" });
      if (failure === "enter-throw") vi.mocked(tmux.sendKeys).mockRejectedValueOnce(new Error("partial submit"));
      const { input, seed } = ompStartup("after_files", vi.fn(() => receipt));
      const orchestrator = createOrchestrator();
      const result = await orchestrator.startNode(input);
      expect(result).toMatchObject({ ok: false, startupStatus: "attention_required" });
      expect(tmux.sendText).toHaveBeenCalledOnce();
      expect(tmux.sendKeys).toHaveBeenCalledTimes(failure.startsWith("enter") ? 1 : 0);
      expect(cancel).toHaveBeenCalledOnce();
      expect(orchestrator.canContinueStartup(seed.nodeId, seed.sessionId)).toBe(false);
    });

    it("does not paste when the OMP adapter has no acknowledgement capability", async () => {
      const { input } = ompStartup("after_ready");
      expect(await createOrchestrator().startNode(input)).toMatchObject({ ok: false, startupStatus: "attention_required" });
      expect(tmux.sendText).not.toHaveBeenCalled();
      expect(tmux.sendKeys).not.toHaveBeenCalled();
    });

    it.each([true, false])("settles the native held-message receipt before marking startup ready (acknowledged=%s)", async acknowledged => {
      const cancel = vi.fn();
      const received = Object.assign(vi.fn(async () => { if (!acknowledged) throw new Error("notice receipt timed out"); }), { cancel });
      const prepareInput = vi.fn(() => received);
      const { input, seed } = ompStartup("after_ready", prepareInput);
      cancel.mockImplementation(() => sessionRegistry.getSessionsForRig(seed.rigId)[0]?.startupStatus);
      input.startupActions = [];
      db.exec(outboxEntriesSchema.sql); db.exec(seatDeliveryGuardSchema.sql);
      const outbox = new OutboxHandler(db);
      outbox.retain({ outboxId: "held-omp-startup", senderSession: "planner@test-rig", destinationSession: "r01-impl", body: "Do not replay this work" },
        { nodeId: seed.nodeId, session: "r01-impl", occupant: null, pane: null });
      const heldBefore = outbox.getById("held-omp-startup");
      const result = await createOrchestrator().startNode(input);
      expect(result).toMatchObject({ ok: true, startupStatus: "ready", warnings: expect.arrayContaining([expect.stringContaining("1 held message")]) });
      expect(prepareInput).toHaveBeenCalledWith("r01-impl", expect.stringContaining("1 held message"));
      expect(tmux.sendText).toHaveBeenCalledOnce();
      expect(tmux.sendKeys).toHaveBeenCalledTimes(acknowledged ? 1 : 0);
      expect(cancel).toHaveBeenCalledOnce();
      expect(cancel).toHaveReturnedWith("pending");
      if (!acknowledged) expect(result.warnings).toContainEqual(expect.stringContaining("Held-message notice submission unconfirmed: notice receipt timed out"));
      expect(outbox.getById("held-omp-startup")).toEqual(heldBefore);
    });

    it.each([true, false])("treats an empty OMP plan as preserved context only during contained replay (preserve=%s)", async preserveStartupContext => {
      const { input, adapter } = ompStartup("after_ready");
      input.startupActions = [];
      input.preserveStartupContext = preserveStartupContext;
      if (preserveStartupContext) { input.isRestore = true; input.resumeToken = "/tmp/saved.jsonl"; input.resumeType = "omp_session"; }
      expect(await createOrchestrator().startNode(input)).toMatchObject({ ok: true, startupStatus: "ready" });
      expect(adapter.project).toHaveBeenCalledTimes(preserveStartupContext ? 0 : 1);
    });
  });

  it("community contract: launch surfaces undelivered startup files without placing or pasting them", async () => {
    const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "community-startup-files-"));
    try {
      nodeFs.writeFileSync(nodePath.join(root, "synth.yaml"), "format: 1\nname: synth\ncommand: synth-launch\nmaintainer: Example\nlimits: []\n");
      const file = nodePath.join(root, "role.md");
      nodeFs.writeFileSync(file, "private startup text must not be pasted");
      const seed = seedSession();
      const sendShellCommand = vi.fn(async () => ({ ok: true as const }));
      const adapter = new CommunityHarnessRuntimeAdapter("synth", { presetsDir: () => root,
        tmux: { hasSession: async () => true, getPaneCommand: async () => "node", sendShellCommand } });
      const delivery = vi.spyOn(adapter, "deliverStartup");
      const before = nodeFs.readdirSync(root);
      const result = await createOrchestrator().startNode(makeInput(seed, { adapter,
        binding: { ...makeBinding(), cwd: root },
        resolvedStartupFiles: [{ path: "role.md", absolutePath: file, ownerRoot: root,
          deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start"] }] }));
      expect(result).toMatchObject({ ok: true, warnings: [expect.stringContaining('takes no startup files; 1 not delivered: role.md')] });
      expect(delivery.mock.results.length).toBeGreaterThan(0);
      expect(await delivery.mock.results[0]!.value).toMatchObject({ delivered: 0, failed: [] });
      expect(nodeFs.readdirSync(root)).toEqual(before);
      expect(nodeFs.readFileSync(file, "utf8")).toBe("private startup text must not be pasted");
      expect(tmux.sendText).not.toHaveBeenCalled();
      expect(sendShellCommand).toHaveBeenCalledTimes(1);
    } finally { nodeFs.rmSync(root, { recursive: true, force: true }); }
  });

  it.skipIf(process.platform === "win32")("community contract: a named resume whose launcher exits keeps its DB name and never starts fresh", async () => {
    const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "community-named-missing-"));
    try {
      const trace = nodePath.join(root, "attempt.json");
      const script = nodePath.join(root, "missing.mjs");
      nodeFs.writeFileSync(script, `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(trace)}, JSON.stringify({resume:process.env.OPENRIG_RESUME_REF, fresh:process.env.OPENRIG_CONVERSATION ?? null})); process.exit(4);`);
      nodeFs.writeFileSync(nodePath.join(root, "synth.yaml"), `format: 1\nname: synth\ncommand: ${process.execPath} ${script}\nmaintainer: Example\nlimits: []\nnames_conversation: true\nresume: true\n`);
      const seed = seedSession();
      db.prepare("UPDATE nodes SET runtime='synth' WHERE id=?").run(seed.nodeId);
      sessionRegistry.recordCommunityHarnessSelection(seed.sessionId, "synth");
      sessionRegistry.recordLauncherReportedToken(seed.sessionId, "community:synth", "saved-name", "passed");
      let foreground = "node";
      const sendShellCommand = vi.fn(async (_session: string, command: string) => {
        let status: number | null = 0;
        try { execFileSync("/bin/sh", ["-c", command], { cwd: root, timeout: 3000, stdio: "ignore" }); }
        catch (error) { status = (error as { status: number | null }).status; }
        expect(status).toBe(4);
        foreground = "bash";
        return { ok: true as const };
      });
      const adapter = new CommunityHarnessRuntimeAdapter("synth", { presetsDir: () => root,
        tmux: { hasSession: async () => true, getPaneCommand: async () => foreground, sendShellCommand } });
      const result = await createOrchestrator().startNode(makeInput(seed, { adapter, isRestore: true,
        resumeToken: "saved-name", resumeType: "community:synth", readinessTimeoutMs: 1 }));
      expect(result).toMatchObject({ ok: false, startupStatus: "failed" });
      expect(JSON.parse(nodeFs.readFileSync(trace, "utf8"))).toEqual({ resume: "saved-name", fresh: null });
      expect(sendShellCommand).toHaveBeenCalledTimes(1);
      expect(db.prepare("SELECT resume_token, resume_type FROM sessions WHERE id=?").get(seed.sessionId))
        .toEqual({ resume_token: "saved-name", resume_type: "community:synth" });
      expect(tmux.sendText).not.toHaveBeenCalled();
    } finally { nodeFs.rmSync(root, { recursive: true, force: true }); }
  });

  it("community contract: a continuation that launches nothing keeps the runner declaration its launch recorded", async () => {
    const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "community-runner-continue-"));
    try {
      const preset = (runner: boolean) => nodeFs.writeFileSync(nodePath.join(root, "synth.yaml"),
        `format: 1\nname: synth\ncommand: synth-launch\nmaintainer: Example\nlimits: []\n${runner ? "launch_result: true\nrunner: true\n" : ""}`);
      const seed = seedSession();
      db.prepare("UPDATE nodes SET runtime='synth' WHERE id=?").run(seed.nodeId);
      sessionRegistry.recordCommunityHarnessSelection(seed.sessionId, "synth", true); // launched as a runner
      preset(false); // then the person edits the preset to plain and continues the same process (`rig seat continue`)
      const sendShellCommand = vi.fn(async () => ({ ok: true as const }));
      const adapter = new CommunityHarnessRuntimeAdapter("synth", { presetsDir: () => root, launchResultRoot: () => root,
        launchResultWait: { timeoutMs: 20, intervalMs: 10 },
        tmux: { hasSession: async () => true, getPaneCommand: async () => "node", sendShellCommand } });
      const recorded = () => db.prepare(`SELECT ${sessionCommunityHarnessSelect(db)} AS harness, ${sessionCommunityRunnerSelect(db)} AS runner
        FROM sessions s WHERE s.id = ?`).get(seed.sessionId) as { harness: string | null; runner: number | null };
      const inventory = () => runtimeRungInventory("synth", recorded().harness, recorded().runner === 1);

      await createOrchestrator().startNode(makeInput(seed, { adapter, binding: { ...makeBinding(), cwd: root },
        skipHarnessLaunch: true, continueFreshStartup: true }));
      expect(sendShellCommand).not.toHaveBeenCalled();
      expect(recorded()).toEqual({ harness: "synth", runner: 1 });
      expect(inventory()).toBe(COMMUNITY_RUNNER_RUNG_INVENTORY);

      // A real launch samples the preset as it is now.
      await createOrchestrator().startNode(makeInput(seed, { adapter, binding: { ...makeBinding(), cwd: root } }));
      expect(sendShellCommand).toHaveBeenCalledTimes(1);
      expect(recorded()).toEqual({ harness: "synth", runner: 0 });
      expect(inventory()).toBe(COMMUNITY_HARNESS_RUNG_INVENTORY);
    } finally { nodeFs.rmSync(root, { recursive: true, force: true }); }
  });

  it.each(["codex-first-login.txt", "codex-first-login-0.162.1.txt", "codex-first-login-0.171.0.txt"])("persists %s as attention and withholds startup context", async (fixture) => {
    const seed = seedSession();
    db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(seed.nodeId);
    const firstLoginPrompt = nodeFs.readFileSync(new URL(`./fixtures/${fixture}`, import.meta.url), "utf8");
    const nativeTmux = mockTmux({
      getPaneCommand: vi.fn(async () => "codex"),
      getPanePid: vi.fn(async () => null),
      capturePaneContent: vi.fn(async () => firstLoginPrompt),
    });
    const native = new CodexRuntimeAdapter({ tmux: nativeTmux, listProcesses: () => [] });
    const adapter = mockAdapter({ runtime: "codex", checkReady: vi.fn(binding => native.checkReady(binding)) });
    const result = await createOrchestrator({ tmux: nativeTmux }).startNode(makeInput(seed, {
      adapter,
      plan: { ...emptyPlan(), runtime: "codex" },
      readinessTimeoutMs: 1_000,
      resolvedStartupFiles: [{ path: "role.md", absolutePath: "/fixture/role.md", ownerRoot: "/fixture",
        deliveryHint: "send_text", required: true, appliesOn: ["fresh_start"] }],
      startupActions: [makeAction({ type: "send_text", value: "Start the assigned task" })],
    }));
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected a login gate");
    expect(result.startupStatus).toBe("attention_required");
    expect(result.errors.join("\n")).toMatch(/sign in/i);
    expect(result.errors.join("\n")).not.toContain("Readiness timeout");
    expect(result.errors.join("\n")).toContain("Open this seat's terminal and complete Codex's sign-in prompt.");
    expect(adapter.launchHarness).toHaveBeenCalledTimes(1);
    expect(adapter.checkReady).toHaveBeenCalledTimes(1);
    expect(vi.mocked(adapter.deliverStartup).mock.calls.flatMap(([files]) => files)).toEqual([]);
    expect(nativeTmux.sendText).not.toHaveBeenCalled();
    expect(nativeTmux.sendKeys).not.toHaveBeenCalled();
    expect(sessionRegistry.getSessionsForRig(seed.rigId).find(session => session.id === seed.sessionId)?.startupStatus)
      .toBe("attention_required");
    const inventory = getNodeInventory(db, seed.rigId)[0];
    expect(inventory).toMatchObject({ startupStatus: "attention_required", lifecycleState: "attention_required" });
    expect(inventory?.latestError).toMatch(/sign in/i);
    expect(inventory?.latestError).not.toContain("Readiness timeout");
    const failure = db.prepare("SELECT payload FROM events WHERE node_id = ? AND type = 'node.startup_failed' ORDER BY seq DESC LIMIT 1")
      .get(seed.nodeId) as { payload: string };
    expect(JSON.parse(failure.payload)).toMatchObject({ freshContextPending: true });
    expect(result.errors.join("\n")).toContain("rig seat continue");

    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("rigRepo" as never, rigRepo);
      c.set("tmuxAdapter" as never, nativeTmux);
      await next();
    });
    app.route("/api/rigs/:rigId/nodes", nodesRoutes);
    const response = await app.request(`/api/rigs/${seed.rigId}/nodes`);
    expect(response.status).toBe(200);
    const served = await response.json();
    expect(served[0]).toMatchObject({ startupStatus: "attention_required", needsAttention: true,
      latestError: expect.stringMatching(/sign in/i) });
    expect(compactNodeProjection(served)[0]).toMatchObject({ needsAttention: true,
      latestError: expect.stringMatching(/sign in/i) });
  });

  // #6: a fresh Claude with no login of its own draws its persistent "Not logged in · Run /login" footer and refuses the
  // first request. The footer alone must not block (a gateway may authenticate); the refusal must reach the node view.
  it.each([
    // Claude 2.1.312 with an empty home draws the refusal as a result row under the prompt.
    ["refused as a result row", "  ⎿  Not logged in · Please run /login\n\n✻ Cogitated for 0s · done 8:46 AM\n"],
    ["refused as a reply", "● Not logged in · Please run /login\n\n"],
    ["gateway", "● Ready to work.\n\n"],
    ["quoted", "● The setup guide says to expect:\n  ● Not logged in · Please run /login\n\n"],
  ] as const)("a fresh Claude whose first reply is %s reaches the node view honestly", async (kind, reply) => {
    const seed = seedSession();
    const files: ResolvedStartupFile[] = ["role.md", "a.md"].map((path) => ({
      path, absolutePath: `/fixture/${path}`, ownerRoot: "/fixture", deliveryHint: "send_text" as const, required: true,
      appliesOn: ["fresh_start" as const],
    }));
    // role.md fills the first input to its size budget, so a.md stays a later startup input.
    const read = (path: string) => nodePath.basename(path) === "role.md"
      ? `Contents of role.md\n${"r".repeat(COMMUNITY_FIRST_INPUT_BUDGET_BYTES)}` : `Contents of ${nodePath.basename(path)}`;
    const submitted: string[] = [];
    let composer = "";
    const footer = "                                                    Not logged in · Run /login";
    const frame = () => `${submitted.length ? `❯ ${submitted[0]}\n${reply}` : ""}────────────────────\n❯ ${composer}\n`
      + `────────────────────\n  ⏵⏵ accept edits on (shift+tab to cycle)\n${footer}\n`;
    const t = mockTmux({
      getPaneCommand: vi.fn(async () => "claude"),
      capturePaneContent: vi.fn(async () => frame()),
      sendText: vi.fn(async (_session: string, text: string) => { composer = text; return { ok: true as const }; }),
      sendKeys: vi.fn(async () => { submitted.push(composer); composer = ""; return { ok: true as const }; }),
    });
    const real = new ClaudeCodeAdapter({ tmux: t, sleep: async () => {}, fsOps: {
      readFile: read, writeFile: () => {}, exists: () => false, mkdirp: () => {}, copyFile: () => {}, listFiles: () => [],
    } });
    const adapter = mockAdapter({ deliverStartup: real.deliverStartup.bind(real), checkReady: vi.fn(binding => real.checkReady(binding)) });
    const result = await createOrchestrator({ tmux: t, readFile: read }).startNode(makeInput(seed, {
      adapter, resolvedStartupFiles: files, startupActions: [makeIdentityAction()],
    }));

    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("rigRepo" as never, rigRepo);
      c.set("tmuxAdapter" as never, t);
      await next();
    });
    app.route("/api/rigs/:rigId/nodes", nodesRoutes);
    const served = await (await app.request(`/api/rigs/${seed.rigId}/nodes`)).json();
    if (!kind.startsWith("refused")) {
      expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
      expect(submitted).toHaveLength(2);
      expect(served[0]).toMatchObject({ startupStatus: "ready", needsAttention: false });
      return;
    }
    expect(result).toMatchObject({ ok: false, startupStatus: "attention_required" });
    expect(submitted).toHaveLength(1);
    const inventory = getNodeInventory(db, seed.rigId)[0];
    expect(inventory).toMatchObject({ startupStatus: "attention_required", lifecycleState: "attention_required" });
    expect(inventory?.latestError).toMatch(/logs in/);
    expect(inventory?.latestError).not.toContain("Readiness timeout");
    expect(served[0]).toMatchObject({ startupStatus: "attention_required", needsAttention: true,
      latestError: expect.stringMatching(/logs in/) });
    expect(compactNodeProjection(served)[0]).toMatchObject({ needsAttention: true, latestError: expect.stringMatching(/logs in/) });
  });

  it("a wall-clock step doesn't time out a seat that is still starting", async () => {
    const wall = stepWallClock();
    try {
      const seed = seedSession();
      const adapter = mockAdapter({ checkReady: vi.fn().mockImplementationOnce(async () => { wall.step(); return { ready: false }; })
        .mockResolvedValue({ ready: true }) });
      const result = await createOrchestrator().startNode(makeInput(seed, { adapter, readinessTimeoutMs: 2_000 }));
      expect(result.ok).toBe(true);
    } finally { vi.unstubAllGlobals(); }
  });

  // Claude's prompt for one new project MCP server (a folder with its own .mcp.json) waits on the person: startup stops at
  // the first read and says which server, as the seat's attention and in `rig ps`, never a readiness timeout, and nothing is
  // typed into the prompt. The pane's command is "claude", or the version-named file Claude's native installer runs.
  it.each([
    ["pane command claude, 2.1.316 screen", "claude", CLAUDE_MCP_SERVER_PROMPT],
    ["pane command 2.1.316, 2.1.316 screen", "2.1.316", CLAUDE_MCP_SERVER_PROMPT],
    ["pane command claude, numbered screen", "claude", CLAUDE_MCP_SERVER_PROMPT_NUMBERED],
  ])("the prompt for one project MCP server needs the person, not a readiness timeout (%s)", async (_label, command, pane) => {
    const seed = seedSession();
    const t = mockTmux({ getPaneCommand: vi.fn(async () => command), capturePaneContent: vi.fn(async () => pane) });
    const real = new ClaudeCodeAdapter({ tmux: t, sleep: async () => {} });
    const adapter = mockAdapter({ checkReady: vi.fn(binding => real.checkReady(binding)) });
    const result = await createOrchestrator({ tmux: t }).startNode(makeInput(seed, { adapter, readinessTimeoutMs: 1_000 }));

    expect(result).toMatchObject({ ok: false, startupStatus: "attention_required" });
    expect(adapter.checkReady).toHaveBeenCalledTimes(1);
    expect(t.sendText).not.toHaveBeenCalled();
    expect(t.sendKeys).not.toHaveBeenCalled();
    const inventory = getNodeInventory(db, seed.rigId)[0];
    expect(inventory).toMatchObject({ startupStatus: "attention_required", lifecycleState: "attention_required" });
    expect(inventory?.latestError).toContain(`Startup requires attention: ${MINE_PROMPT_REASON}`);
    expect(inventory?.latestError).not.toContain("Readiness timeout");
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("rigRepo" as never, rigRepo);
      c.set("tmuxAdapter" as never, t);
      await next();
    });
    app.route("/api/rigs/:rigId/nodes", nodesRoutes);
    const served = await (await app.request(`/api/rigs/${seed.rigId}/nodes`)).json();
    expect(served[0]).toMatchObject({ startupStatus: "attention_required", needsAttention: true, latestError: expect.stringContaining(MINE_PROMPT_REASON) });
    expect(compactNodeProjection(served)[0]).toMatchObject({ needsAttention: true, latestError: expect.stringContaining(MINE_PROMPT_REASON) });
  });

  // The control: Claude's ordinary input box, with no MCP prompt, is ready as before.
  it("a Claude at its ordinary input box is ready, as before", async () => {
    const seed = seedSession();
    const composer = `Claude Code v2.1.316\n${"─".repeat(60)}\n❯ \n${"─".repeat(60)}\n  ⏵⏵ accept edits on (shift+tab to cycle)`;
    const t = mockTmux({ getPaneCommand: vi.fn(async () => "claude"), capturePaneContent: vi.fn(async () => composer) });
    const real = new ClaudeCodeAdapter({ tmux: t, sleep: async () => {} });
    const adapter = mockAdapter({ checkReady: vi.fn(binding => real.checkReady(binding)) });
    const result = await createOrchestrator({ tmux: t }).startNode(makeInput(seed, { adapter, readinessTimeoutMs: 1_000 }));
    expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
  });

  it("a Claude that never draws its TUI still ends in the generic readiness timeout", async () => {
    const seed = seedSession();
    const t = mockTmux({ getPaneCommand: vi.fn(async () => "node"), capturePaneContent: vi.fn(async () => "") });
    const real = new ClaudeCodeAdapter({ tmux: t, sleep: async () => {} });
    const adapter = mockAdapter({ checkReady: vi.fn(binding => real.checkReady(binding)) });
    const result = await createOrchestrator({ tmux: t }).startNode(makeInput(seed, { adapter, readinessTimeoutMs: 1_000 }));
    expect(result).toMatchObject({ ok: false, startupStatus: "failed" });
    expect(getNodeInventory(db, seed.rigId)[0]?.latestError).toContain("Readiness timeout");
  });

  // OPR.0.7.0.13 (router, R1.1): a start replaying a saved context delivers the old seat-skills pointer only with the
  // person's recorded yes. The Codex catalog (same logical name, sent as text) and other guidance are unchanged.
  it.each([
    ["the default (never asked)", { value: false, source: "default" }, false, { outcome: "skipped", reason: "answer_unasked" }],
    ["a saved no", { value: false, source: "file" }, false, { outcome: "skipped", reason: "answer_no" }],
    ["the environment's no", { value: false, source: "env" }, false, { outcome: "skipped", reason: "answer_environment_no" }],
    ["a saved yes", { value: true, source: "file" }, true, { outcome: "delivered" }],
  ] as const)("a replayed start delivers the bootstrap line only with a yes, and says why not: %s", async (_label, line, delivered, outcome) => {
    const seed = seedSession();
    const seen: Array<{ path: string; deliveryHint: string }> = [];
    const adapter = mockAdapter({
      deliverStartup: vi.fn(async (files) => { seen.push(...files.map((f) => ({ path: f.path, deliveryHint: f.deliveryHint }))); return { delivered: files.length, failed: [] }; }),
    });
    const file = (path: string, deliveryHint: "guidance_merge" | "send_text") =>
      ({ path, absolutePath: `/fixture/${path}`, ownerRoot: "/fixture", deliveryHint, required: false, appliesOn: ["fresh_start", "restore"] as ("fresh_start" | "restore")[] });
    const readinessSettings = {
      resolveOne: (key: string) => key === "skills.router_line.enabled" ? { ...line, defaultValue: false } : { value: 30, source: "default", defaultValue: 30 },
    } as unknown as Pick<SettingsStore, "resolveOne">;
    const result = await createOrchestrator({ readinessSettings, readFile: () => "text" }).startNode(makeInput(seed, {
      adapter, isRestore: true,
      resolvedStartupFiles: [file("CULTURE.md", "guidance_merge"), file("openrig-seat-skills.md", "guidance_merge"), file("openrig-seat-skills.md", "send_text")],
    }));
    expect(seen).toContainEqual({ path: "CULTURE.md", deliveryHint: "guidance_merge" });
    expect(seen).toContainEqual({ path: "openrig-seat-skills.md", deliveryHint: "send_text" });
    if (delivered) expect(seen).toContainEqual({ path: "openrig-seat-skills.md", deliveryHint: "guidance_merge" });
    else expect(seen).not.toContainEqual({ path: "openrig-seat-skills.md", deliveryHint: "guidance_merge" });
    expect(result).toMatchObject({ ok: true, routerLine: { files: [{ path: expect.stringMatching(/CLAUDE\.md$/), ...outcome }] } });
  });

  // Claude Code answers plan-mode turns with Sonnet when its model setting is exactly the alias `haiku`. The launch is unchanged;
  // its result says so for that pairing.
  it.each([
    ["claude-code", "haiku", "plan", true], ["claude-code", "claude-haiku-4-5", "plan", false],
    ["claude-code", "haiku", undefined, false], ["codex", "haiku", "plan", false],
  ] as const)("a %s launch with model %j and permission mode %j names plan mode's Sonnet answer for the bare alias only", async (runtime, model, permissionMode, named) => {
    const seed = seedSession();
    const binding = { ...makeBinding(), model, ...(permissionMode ? { permissionMode } : {}) };
    const adapter = mockAdapter({ runtime });
    const result = await createOrchestrator().startNode(makeInput(seed, { adapter, binding, sessionName: "dev-impl@test-rig" }));
    expect(result.ok).toBe(true);
    const launched = vi.mocked(adapter.launchHarness).mock.calls[0]![0];
    expect([launched.model, launched.permissionMode]).toEqual([model, permissionMode]);
    expect((result.warnings ?? []).filter((w) => w.includes('alias "haiku"'))).toEqual(named ? ['dev-impl@test-rig: Claude Code answers plan-mode turns '
      + 'with Sonnet when the model is the alias "haiku". To keep Haiku, set a full Haiku model id: rig seat set-model dev-impl@test-rig '
      + '--model <full Haiku id> --reason "<why>".'] : []);
  });

  // R6-F1: the real adapters, not a mock, decide what an unwritable guidance file reports.
  it.skipIf(process.getuid?.() === 0).each(["codex", "claude-code"] as const)("through the real %s adapter: an unwritable guidance file is unwritable with the real error, and the seat still starts", async (runtime) => { // root ignores file modes
    const seed = seedSession();
    const cwd = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "line-unwritable-"));
    nodeFs.chmodSync(cwd, 0o555);
    try {
      const fsOps = {
        readBytes: (f: string) => nodeFs.readFileSync(f), readFile: (f: string) => nodeFs.readFileSync(f, "utf8"), writeFile: (f: string, c: string) => nodeFs.writeFileSync(f, c),
        exists: (f: string) => nodeFs.existsSync(f), mkdirp: (d: string) => { nodeFs.mkdirSync(d, { recursive: true }); },
        copyFile: (a: string, b: string) => nodeFs.copyFileSync(a, b), listFiles: (d: string) => nodeFs.readdirSync(d), homedir: cwd,
      };
      const tmuxNever = new Proxy({}, { get() { throw new Error("no tmux calls in delivery"); } }) as never;
      const real = runtime === "codex"
        ? new CodexRuntimeAdapter({ fsOps: fsOps as never, tmux: tmuxNever, listProcesses: () => [] })
        : new ClaudeCodeAdapter({ fsOps: fsOps as never, tmux: tmuxNever } as never);
      const adapter = mockAdapter({ runtime, deliverStartup: real.deliverStartup.bind(real) as RuntimeAdapter["deliverStartup"] });
      const readinessSettings = {
        resolveOne: (key: string) => key === "skills.router_line.enabled" ? { value: true, source: "file", defaultValue: false } : { value: 30, source: "default", defaultValue: 30 },
      } as unknown as Pick<SettingsStore, "resolveOne">;
      const asset = nodePath.join(import.meta.dirname, "../assets/guidance/openrig-seat-skills.md");
      const result = await createOrchestrator({ readinessSettings, readFile: (f) => nodeFs.readFileSync(f, "utf8") }).startNode(makeInput(seed, {
        adapter, isRestore: true, binding: { ...makeBinding(), cwd },
        resolvedStartupFiles: [{ path: "openrig-seat-skills.md", absolutePath: asset, ownerRoot: nodePath.dirname(asset), deliveryHint: "guidance_merge", required: false, appliesOn: ["fresh_start", "restore"] }],
      }));
      expect(result).toMatchObject({ ok: true, routerLine: { answer: { state: "yes", by: "saved" }, files: [{ outcome: "unwritable", error: expect.stringMatching(/EACCES|permission denied/i) }] } });
      expect(result.warnings?.some((w) => w.startsWith("seat_skills_line_unwritable:"))).toBe(true);
    } finally {
      nodeFs.chmodSync(cwd, 0o755);
      nodeFs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  // What setup shows is what a start writes: with a yes, the real adapters add exactly the footprint's bytes, the line between
  // OpenRig's markers, to an existing guidance file, and write exactly that text into a new one.
  it.each([
    ["codex", "an existing"], ["codex", "a new"], ["claude-code", "an existing"], ["claude-code", "a new"],
  ] as const)("through the real %s adapter: a start writes exactly the text setup previews into %s guidance file", async (runtime, kind) => {
    const existing = kind === "an existing" ? "# Personal instructions\nPreserve these exact bytes.\n" : null;
    const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "line-exact-"));
    const read = vi.spyOn(codexConfig, "readCodexConfiguration").mockImplementation(() => new Promise(() => {}));
    try {
      const footprint = describeSkillRouterFootprint([]);
      const asset = nodePath.join(import.meta.dirname, "../assets/guidance/openrig-seat-skills.md");
      const readinessSettings = {
        resolveOne: (key: string) => key === "skills.router_line.enabled" ? { value: true, source: "file", defaultValue: false } : { value: 30, source: "default", defaultValue: 30 },
      } as unknown as Pick<SettingsStore, "resolveOne">;
      const seed = seedSession();
      const cwd = nodeFs.mkdtempSync(nodePath.join(root, "project-"));
      const guidance = nodePath.join(cwd, runtime === "codex" ? "AGENTS.md" : "CLAUDE.md");
      if (existing !== null) nodeFs.writeFileSync(guidance, existing);
      const fsOps = {
        readBytes: (f: string) => nodeFs.readFileSync(f), readFile: (f: string) => nodeFs.readFileSync(f, "utf8"), writeFile: (f: string, c: string) => nodeFs.writeFileSync(f, c),
        exists: (f: string) => nodeFs.existsSync(f), mkdirp: (d: string) => { nodeFs.mkdirSync(d, { recursive: true }); },
        copyFile: (a: string, b: string) => nodeFs.copyFileSync(a, b), listFiles: (d: string) => nodeFs.readdirSync(d), homedir: root,
      };
      const tmuxNever = new Proxy({}, { get() { throw new Error("no tmux calls in delivery"); } }) as never;
      const real = runtime === "codex"
        ? new CodexRuntimeAdapter({ fsOps: fsOps as never, tmux: tmuxNever, listProcesses: () => [] })
        : new ClaudeCodeAdapter({ fsOps: fsOps as never, tmux: tmuxNever } as never);
      const adapter = mockAdapter({ runtime, deliverStartup: real.deliverStartup.bind(real) as RuntimeAdapter["deliverStartup"],
        launchHarness: vi.fn(async binding => {
          if (binding.codexGuidance) binding.codexGuidance.configuration = codexGuidanceSettings({ config: { project_doc_max_bytes: 1 } });
          return { ok: true };
        }),
      });
      const result = await createOrchestrator({ readinessSettings, readFile: (f) => nodeFs.readFileSync(f, "utf8") }).startNode(makeInput(seed, {
        adapter, isRestore: true, binding: { ...makeBinding(), cwd },
        resolvedStartupFiles: [{ path: "openrig-seat-skills.md", absolutePath: asset, ownerRoot: nodePath.dirname(asset), deliveryHint: "guidance_merge", required: false, appliesOn: ["fresh_start", "restore"] }],
      }));
      expect(result).toMatchObject({ ok: true, routerLine: { files: [{ outcome: "delivered" }] } });
      const written = nodeFs.readFileSync(guidance, "utf8");
      expect(written).toBe(existing === null ? footprint.written : `${existing}${footprint.appended}`);
      expect(result.warnings?.filter(note => note.includes("project_doc_max_bytes")) ?? []).toEqual(
        runtime === "codex" ? [expect.stringContaining(`${guidance} is ${Buffer.byteLength(written)} bytes`)] : []);
      expect(read).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
      nodeFs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports the final file once when separate guidance batches write it in one Codex launch", async () => {
    const cwd = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "codex-budget-launch-"));
    const asset = nodePath.join(cwd, "team-guidance.md");
    const skill = nodePath.join(import.meta.dirname, "../assets/guidance/openrig-seat-skills.md");
    const read = vi.spyOn(codexConfig, "readCodexConfiguration").mockImplementation(() => new Promise(() => {}));
    try {
      nodeFs.writeFileSync(asset, "Use the team checklist.\n");
      const tmux = mockTmux();
      const real = new CodexRuntimeAdapter({ tmux, fsOps: {
        readFile: f => nodeFs.readFileSync(f, "utf8"), writeFile: (f, c) => nodeFs.writeFileSync(f, c),
        exists: nodeFs.existsSync, mkdirp: d => { nodeFs.mkdirSync(d, { recursive: true }); },
        copyFile: nodeFs.copyFileSync, listFiles: d => nodeFs.readdirSync(d), homedir: cwd,
      }, listProcesses: () => [] });
      const adapter = mockAdapter({ runtime: "codex", deliverStartup: vi.fn(real.deliverStartup.bind(real)),
        launchHarness: vi.fn(async binding => {
          if (binding.codexGuidance) binding.codexGuidance.configuration = codexGuidanceSettings({ config: { project_doc_max_bytes: 1 } });
          return { ok: true };
        }),
      });
      const readinessSettings = {
        resolveOne: (key: string) => key === "skills.router_line.enabled"
          ? { value: true, source: "file", defaultValue: false } : { value: 30, source: "default", defaultValue: 30 },
      } as unknown as Pick<SettingsStore, "resolveOne">;
      const files = [asset, skill].map(absolutePath => ({
        path: nodePath.basename(absolutePath), absolutePath, ownerRoot: nodePath.dirname(absolutePath),
        deliveryHint: "guidance_merge" as const, required: true, appliesOn: ["restore" as const],
      }));
      const seed = seedSession();
      const result = await createOrchestrator({ readinessSettings, readFile: f => nodeFs.readFileSync(f, "utf8") })
        .startNode(makeInput(seed, { adapter, isRestore: true, binding: { ...makeBinding(), cwd }, resolvedStartupFiles: files }));
      expect(result.ok).toBe(true);
      expect(adapter.deliverStartup).toHaveBeenCalledTimes(2);
      expect(adapter.launchHarness).toHaveBeenCalledOnce();
      expect(read).not.toHaveBeenCalled();
      const file = nodePath.join(cwd, "AGENTS.md");
      expect(nodeFs.readFileSync(file, "utf8")).toContain("Use the team checklist.");
      expect(result.warnings?.filter(note => note.includes("project_doc_max_bytes"))).toEqual([
        expect.stringContaining(`${seed.nodeId}: ${file} is ${nodeFs.statSync(file).size} bytes.`),
      ]);
    } finally {
      read.mockRestore();
      nodeFs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  // A guidance file that is a link (here to a file outside the project) isn't written through: the start reports it linked.
  it.each(["codex", "claude-code"] as const)("through the real %s adapter: a linked guidance file is left unwritten and reported linked, and the seat still starts", async (runtime) => {
    const seed = seedSession();
    const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "line-linked-"));
    try {
      const cwd = nodePath.join(root, "project");
      nodeFs.mkdirSync(cwd);
      const elsewhere = nodePath.join(root, "elsewhere.md");
      const personal = "# Personal instructions\nPreserve these exact bytes.\n";
      nodeFs.writeFileSync(elsewhere, personal);
      nodeFs.symlinkSync(elsewhere, nodePath.join(cwd, runtime === "codex" ? "AGENTS.md" : "CLAUDE.md"));
      const fsOps = {
        readBytes: (f: string) => nodeFs.readFileSync(f), readFile: (f: string) => nodeFs.readFileSync(f, "utf8"), writeFile: (f: string, c: string) => nodeFs.writeFileSync(f, c),
        exists: (f: string) => nodeFs.existsSync(f), mkdirp: (d: string) => { nodeFs.mkdirSync(d, { recursive: true }); },
        copyFile: (a: string, b: string) => nodeFs.copyFileSync(a, b), listFiles: (d: string) => nodeFs.readdirSync(d), homedir: root,
      };
      const tmuxNever = new Proxy({}, { get() { throw new Error("no tmux calls in delivery"); } }) as never;
      const real = runtime === "codex"
        ? new CodexRuntimeAdapter({ fsOps: fsOps as never, tmux: tmuxNever, listProcesses: () => [] })
        : new ClaudeCodeAdapter({ fsOps: fsOps as never, tmux: tmuxNever } as never);
      const adapter = mockAdapter({ runtime, deliverStartup: real.deliverStartup.bind(real) as RuntimeAdapter["deliverStartup"] });
      const readinessSettings = {
        resolveOne: (key: string) => key === "skills.router_line.enabled" ? { value: true, source: "file", defaultValue: false } : { value: 30, source: "default", defaultValue: 30 },
      } as unknown as Pick<SettingsStore, "resolveOne">;
      const asset = nodePath.join(import.meta.dirname, "../assets/guidance/openrig-seat-skills.md");
      const result = await createOrchestrator({ readinessSettings, readFile: (f) => nodeFs.readFileSync(f, "utf8") }).startNode(makeInput(seed, {
        adapter, isRestore: true, binding: { ...makeBinding(), cwd },
        resolvedStartupFiles: [{ path: "openrig-seat-skills.md", absolutePath: asset, ownerRoot: nodePath.dirname(asset), deliveryHint: "guidance_merge", required: false, appliesOn: ["fresh_start", "restore"] }],
      }));
      expect(result).toMatchObject({ ok: true, routerLine: { answer: { state: "yes", by: "saved" }, files: [{ outcome: "linked", path: expect.stringMatching(runtime === "codex" ? /AGENTS\.md$/ : /CLAUDE\.md$/) }] } });
      expect(result.warnings?.some((w) => w.startsWith("seat_skills_line_linked:"))).toBe(true);
      expect(nodeFs.readFileSync(elsewhere, "utf8")).toBe(personal);
    } finally {
      nodeFs.rmSync(root, { recursive: true, force: true });
    }
  });

  // An edited seat-skills line is left as it is by a start, as rig down leaves it: a fresh start doesn't replace it.
  it.each(["codex", "claude-code"] as const)("through the real %s adapter: a start leaves an edited seat-skills line as it is and reports it edited", async (runtime) => {
    const seed = seedSession();
    const cwd = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "line-edited-"));
    try {
      const guidance = nodePath.join(cwd, runtime === "codex" ? "AGENTS.md" : "CLAUDE.md");
      const edited = "# Personal instructions\n\n<!-- BEGIN OpenRig MANAGED BLOCK: openrig-seat-skills.md -->\n"
        + `${SEAT_SKILLS_BOOTSTRAP_LINE} PERSON LINE EDIT\n\n<!-- END OpenRig MANAGED BLOCK: openrig-seat-skills.md -->`;
      nodeFs.writeFileSync(guidance, edited);
      const fsOps = {
        readBytes: (f: string) => nodeFs.readFileSync(f), readFile: (f: string) => nodeFs.readFileSync(f, "utf8"), writeFile: (f: string, c: string) => nodeFs.writeFileSync(f, c),
        exists: (f: string) => nodeFs.existsSync(f), mkdirp: (d: string) => { nodeFs.mkdirSync(d, { recursive: true }); },
        copyFile: (a: string, b: string) => nodeFs.copyFileSync(a, b), listFiles: (d: string) => nodeFs.readdirSync(d), homedir: cwd,
      };
      const tmuxNever = new Proxy({}, { get() { throw new Error("no tmux calls in delivery"); } }) as never;
      const real = runtime === "codex"
        ? new CodexRuntimeAdapter({ fsOps: fsOps as never, tmux: tmuxNever, listProcesses: () => [] })
        : new ClaudeCodeAdapter({ fsOps: fsOps as never, tmux: tmuxNever } as never);
      const adapter = mockAdapter({ runtime, deliverStartup: real.deliverStartup.bind(real) as RuntimeAdapter["deliverStartup"] });
      const readinessSettings = {
        resolveOne: (key: string) => key === "skills.router_line.enabled" ? { value: true, source: "file", defaultValue: false } : { value: 30, source: "default", defaultValue: 30 },
      } as unknown as Pick<SettingsStore, "resolveOne">;
      const asset = nodePath.join(import.meta.dirname, "../assets/guidance/openrig-seat-skills.md");
      const result = await createOrchestrator({ readinessSettings }).startNode(makeInput(seed, {
        adapter, isRestore: false, binding: { ...makeBinding(), cwd },
        resolvedStartupFiles: [{ path: "openrig-seat-skills.md", absolutePath: asset, ownerRoot: nodePath.dirname(asset), deliveryHint: "guidance_merge", required: false, appliesOn: ["fresh_start", "restore"] }],
      }));
      // The person's bytes first: on a build without the check, the start replaces the edit.
      expect(nodeFs.readFileSync(guidance, "utf8")).toBe(edited);
      expect(result).toMatchObject({ ok: true, routerLine: { answer: { state: "yes", by: "saved" }, files: [{ outcome: "edited" }] } });
      expect(result.warnings?.some((w) => w.startsWith("seat_skills_line_edited:"))).toBe(true);
    } finally {
      nodeFs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  // #2456 part 3: a start records what it wrote in each managed block, so a later start refreshes a block it wrote and keeps a
  // block a person has edited since, naming it, instead of replacing their edit.
  describe("a start and a managed block it wrote before (#2456)", () => {
    let cwd: string;
    let source: string;
    const fsOps = {
      readBytes: (f: string) => nodeFs.readFileSync(f), readFile: (f: string) => nodeFs.readFileSync(f, "utf8"), writeFile: (f: string, c: string) => nodeFs.writeFileSync(f, c),
      exists: (f: string) => nodeFs.existsSync(f), mkdirp: (d: string) => { nodeFs.mkdirSync(d, { recursive: true }); },
      copyFile: (a: string, b: string) => nodeFs.copyFileSync(a, b), listFiles: (d: string) => nodeFs.readdirSync(d), homedir: "",
    };
    const tmuxNever = new Proxy({}, { get() { throw new Error("no tmux calls in delivery"); } }) as never;
    const files = (): ResolvedStartupFile[] => [{ path: "culture.md", absolutePath: source, ownerRoot: nodePath.dirname(source), deliveryHint: "guidance_merge", required: false, appliesOn: ["fresh_start", "restore"] }];
    const read = (file: string) => nodeFs.readFileSync(file, "utf8");
    beforeEach(() => {
      cwd = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "block-refresh-"));
      fsOps.homedir = cwd;
      source = nodePath.join(cwd, "spec", "culture.md");
      nodeFs.mkdirSync(nodePath.dirname(source), { recursive: true });
      nodeFs.writeFileSync(source, "Culture v1.\n");
    });
    afterEach(() => { nodeFs.rmSync(cwd, { recursive: true, force: true }); });
    // Each adapter gets the records the daemon gives it, so its own guidance writes are checked and recorded.
    function realAdapter(runtime: "codex" | "claude-code", overrides?: Partial<RuntimeAdapter>, records = managedBlockRecords(db)): RuntimeAdapter {
      const real = runtime === "codex"
        ? new CodexRuntimeAdapter({ fsOps: fsOps as never, tmux: tmuxNever, listProcesses: () => [], managedBlockRecords: records } as never)
        : new ClaudeCodeAdapter({ fsOps: fsOps as never, tmux: tmuxNever, managedBlockRecords: records } as never);
      // Codex's own projection is what queues launch developer instructions; with an empty plan it does nothing else.
      return mockAdapter({ runtime, ...(real instanceof CodexRuntimeAdapter ? { project: real.project.bind(real) as RuntimeAdapter["project"] } : {}),
        deliverStartup: real.deliverStartup.bind(real) as RuntimeAdapter["deliverStartup"], ...overrides });
    }

    it.each(["codex", "claude-code"] as const)("through the real %s adapter: a start refreshes a block the last start wrote when its source changed", async (runtime) => {
      const seed = seedSession();
      const guidance = nodePath.join(cwd, runtime === "codex" ? "AGENTS.md" : "CLAUDE.md");
      const adapter = realAdapter(runtime);
      const start = () => createOrchestrator().startNode(makeInput(seed, { adapter, binding: { ...makeBinding(), cwd }, resolvedStartupFiles: files() }));
      expect((await start()).ok).toBe(true);
      expect(read(guidance)).toContain("Culture v1.");
      nodeFs.writeFileSync(source, "Culture v2.\n");
      const second = await start();
      expect(second.ok).toBe(true);
      expect(read(guidance)).toContain("Culture v2.");
      expect((second.warnings ?? []).some((w) => w.includes("guidance_block_edited")), JSON.stringify(second.warnings)).toBe(false);
    });

    it.each(["codex", "claude-code"] as const)("through the real %s adapter: a start keeps a block a person edited since the last start, and names it", async (runtime) => {
      const seed = seedSession();
      const guidance = nodePath.join(cwd, runtime === "codex" ? "AGENTS.md" : "CLAUDE.md");
      const adapter = realAdapter(runtime);
      const start = () => createOrchestrator().startNode(makeInput(seed, { adapter, binding: { ...makeBinding(), cwd }, resolvedStartupFiles: files() }));
      expect((await start()).ok).toBe(true);
      nodeFs.writeFileSync(guidance, read(guidance).replace("Culture v1.", "Culture v1. PERSON EDIT"));
      nodeFs.writeFileSync(source, "Culture v2.\n");
      const second = await start();
      expect(second.ok).toBe(true);
      // The person's bytes first: on a build without the record, the start replaces the edit.
      expect(read(guidance)).toContain("Culture v1. PERSON EDIT");
      expect(read(guidance)).not.toContain("Culture v2.");
      expect(second.warnings?.some((w) => w.includes("guidance_block_edited:") && w.includes("culture.md")), JSON.stringify(second.warnings)).toBe(true);
    });

    // Q3: a Codex start that carries its guidance as launch developer instructions writes nothing to AGENTS.md, so a block an
    // earlier start wrote there would stay stale, and the launch text asks Codex to follow AGENTS.md. It's refreshed by the
    // same rule.
    it("a Codex start on launch developer instructions refreshes the AGENTS.md block an earlier start wrote", async () => {
      const seed = seedSession();
      const guidance = nodePath.join(cwd, "AGENTS.md");
      let launchInstructions = false;
      const adapter = realAdapter("codex", {
        guidanceFileFor: vi.fn(() => (launchInstructions ? { file: null, launchInstructions: true as const } : { file: null })),
      } as Partial<RuntimeAdapter>);
      const start = () => createOrchestrator().startNode(makeInput(seed, { adapter, binding: { ...makeBinding(), cwd }, resolvedStartupFiles: files() }));
      expect((await start()).ok).toBe(true);
      expect(read(guidance)).toContain("Culture v1.");
      nodeFs.writeFileSync(source, "Culture v2.\n");
      launchInstructions = true;
      expect((await start()).ok).toBe(true);
      expect(read(guidance)).toContain("Culture v2.");
      expect(read(guidance)).not.toContain("Culture v1.");
    });

    // Round 1: a block is recorded as it's written, so a later failure in the same start can't lose its record, and a
    // person's edit before the retry is kept.
    it("a block a start wrote keeps its record when a later write of that start fails, so an edit before the retry is kept", async () => {
      const seed = seedSession();
      const guidance = nodePath.join(cwd, "CLAUDE.md");
      const adapter = realAdapter("claude-code");
      const missing: ResolvedStartupFile = { path: "missing.md", absolutePath: nodePath.join(cwd, "spec", "missing.md"), ownerRoot: nodePath.dirname(source), deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start", "restore"] };
      const start = (startupFiles: ResolvedStartupFile[]) => createOrchestrator().startNode(makeInput(seed, { adapter, binding: { ...makeBinding(), cwd }, resolvedStartupFiles: startupFiles }));
      expect((await start([...files(), missing])).ok).toBe(false);
      expect(read(guidance)).toContain("Culture v1.");
      nodeFs.writeFileSync(guidance, read(guidance).replace("Culture v1.", "Culture v1. PERSON EDIT"));
      expect((await start(files())).ok).toBe(true);
      expect(read(guidance)).toContain("Culture v1. PERSON EDIT");
    });

    // Round 1: two links to one guidance file name the same file, so they share its records.
    it("two links to one guidance file share its records: a start through the second keeps an edit made after the first wrote", async () => {
      const seed = seedSession();
      const shared = nodePath.join(cwd, "shared", "CLAUDE.md");
      nodeFs.mkdirSync(nodePath.dirname(shared), { recursive: true });
      nodeFs.writeFileSync(shared, "# Shared notes\n");
      for (const dir of ["a", "b"]) {
        nodeFs.mkdirSync(nodePath.join(cwd, dir));
        nodeFs.symlinkSync(shared, nodePath.join(cwd, dir, "CLAUDE.md"));
      }
      const adapter = realAdapter("claude-code");
      const startIn = (dir: string) => createOrchestrator().startNode(makeInput(seed, { adapter, binding: { ...makeBinding(), cwd: nodePath.join(cwd, dir) }, resolvedStartupFiles: files() }));
      expect((await startIn("a")).ok).toBe(true);
      expect(read(shared)).toContain("Culture v1.");
      nodeFs.writeFileSync(shared, read(shared).replace("Culture v1.", "Culture v1. PERSON EDIT"));
      expect((await startIn("b")).ok).toBe(true);
      expect(read(shared)).toContain("Culture v1. PERSON EDIT");
    });

    // Round 1: a start that leaves a block as it is tells the seat in one line once it's ready. A resume types nothing: the
    // resumed conversation gets no new turn, and the result names the block instead.
    it("a start that keeps an edited block tells the seat in one line; a resume with the same block types nothing", async () => {
      const seed = seedSession();
      const guidance = nodePath.join(cwd, "CLAUDE.md");
      const adapter = realAdapter("claude-code");
      const start = (extra?: Partial<StartupInput>) => createOrchestrator().startNode(makeInput(seed, { adapter, binding: { ...makeBinding(), cwd }, resolvedStartupFiles: files(), ...extra }));
      const typed = () => vi.mocked(tmux.sendText).mock.calls.filter((call) => String(call[1]).includes("OpenRig guidance note"));
      expect((await start()).ok).toBe(true);
      nodeFs.writeFileSync(guidance, read(guidance).replace("Culture v1.", "Culture v1. PERSON EDIT"));
      expect((await start()).ok).toBe(true);
      expect(typed()).toHaveLength(1);
      expect(String(typed()[0]![1])).toContain("culture.md");
      vi.mocked(tmux.sendText).mockClear();
      const resumed = await start({ isRestore: true, resumeToken: "native-original" });
      expect(resumed.ok).toBe(true);
      expect(read(guidance)).toContain("Culture v1. PERSON EDIT");
      expect(typed()).toHaveLength(0);
    });

    // Round 2: the records live in the daemon database, which can fail. Only a schema without the table means "no records";
    // any other failed read is unknown, so the block is kept and named, and a failed record write is named.
    const failing = (statement: "SELECT body_sha256" | "INSERT INTO managed_block_writes") => managedBlockRecords({
      prepare: (sql: string) => {
        if (sql.trimStart().startsWith(statement)) throw new Error("SQLITE_BUSY: database is locked");
        return db.prepare(sql);
      },
    } as never);

    it("a start keeps a recorded block a person edited when its record can't be read, and names it", async () => {
      const seed = seedSession();
      const guidance = nodePath.join(cwd, "CLAUDE.md");
      const start = (records?: ReturnType<typeof managedBlockRecords>) => createOrchestrator().startNode(makeInput(seed,
        { adapter: realAdapter("claude-code", undefined, records), binding: { ...makeBinding(), cwd }, resolvedStartupFiles: files() }));
      expect((await start()).ok).toBe(true);
      nodeFs.writeFileSync(guidance, read(guidance).replace("Culture v1.", "Culture v1. PERSON EDIT"));
      nodeFs.writeFileSync(source, "Culture v2.\n");
      const second = await start(failing("SELECT body_sha256"));
      expect(second.ok).toBe(true);
      // Unknown isn't unrecorded: on a build that reads a failed lookup as no record, this start replaces the edit.
      expect(read(guidance)).toContain("Culture v1. PERSON EDIT");
      expect(read(guidance)).not.toContain("Culture v2.");
      expect(second.warnings?.some((w) => w.startsWith("guidance_block_record_unreadable:") && w.includes("culture.md")), JSON.stringify(second.warnings)).toBe(true);
    });

    it("a start names a block whose write record couldn't be saved", async () => {
      const seed = seedSession();
      const guidance = nodePath.join(cwd, "CLAUDE.md");
      const first = await createOrchestrator().startNode(makeInput(seed,
        { adapter: realAdapter("claude-code", undefined, failing("INSERT INTO managed_block_writes")), binding: { ...makeBinding(), cwd }, resolvedStartupFiles: files() }));
      expect(first.ok).toBe(true);
      expect(read(guidance)).toContain("Culture v1.");
      expect(first.warnings?.some((w) => w.startsWith("guidance_block_record_not_saved:") && w.includes("culture.md")), JSON.stringify(first.warnings)).toBe(true);
    });
  });

  // A link refusing a seat's first plugin manifest or catalog: its skills are refused there and named, never written into
  // the project; a seat that never had storage (no link) keeps the project, as before.
  describe.each(["codex", "claude-code"] as const)("through the real %s adapter, a seat whose storage a link refused", (runtime) => {
    let savedHome: string | undefined;
    let home: string;
    const temps: string[] = [];
    const temp = (name: string) => { const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), name)); temps.push(dir); return dir; };
    beforeEach(() => { savedHome = process.env["OPENRIG_HOME"]; home = temp("seat-refused-home-"); process.env["OPENRIG_HOME"] = home; });
    afterEach(() => {
      if (savedHome === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = savedHome;
      for (const dir of temps.splice(0)) nodeFs.rmSync(dir, { recursive: true, force: true });
    });

    // rig: the rig's folder under the shared anchor is a link. record: only a Codex seat's projection record is a link.
    // marker: only the marker is a link (Claude's .claude-plugin folder; a dangling Codex catalog.md), its skills folder
    // ordinary. unrelated: usable storage, with an unrelated link at skills/team-plugin. none: no storage and no link.
    async function start(layout: "rig" | "record" | "marker" | "unrelated" | "none", withPlugin = false) {
      const rig = rigRepo.createRig("linked-rig");
      const node = rigRepo.addNode(rig.id, "impl", { runtime });
      const session = sessionRegistry.registerSession(node.id, "r01-impl");
      sessionRegistry.updateStatus(session.id, "running");
      const moved = temp("seat-refused-moved-");
      const { logical_id: logicalId } = db.prepare("SELECT logical_id FROM nodes WHERE id = ?").get(node.id) as { logical_id: string };
      const paths = seatSkillPaths({ rigId: rig.id, logicalId, runtime });
      if (layout === "rig") {
        nodeFs.mkdirSync(nodePath.join(home, "state", "seats"), { recursive: true });
        nodeFs.symlinkSync(moved, nodePath.join(home, "state", "seats", rig.id));
      } else if (layout === "record") {
        nodeFs.mkdirSync(paths.root, { recursive: true });
        nodeFs.writeFileSync(nodePath.join(moved, "record.json"), "{}\n");
        nodeFs.symlinkSync(nodePath.join(moved, "record.json"), paths.projectionsPath);
      } else if (layout === "marker") {
        if (runtime === "codex") {
          nodeFs.mkdirSync(paths.root, { recursive: true });
          nodeFs.symlinkSync(nodePath.join(moved, "missing.md"), paths.catalogPath);
        } else {
          nodeFs.mkdirSync(paths.pluginDir, { recursive: true });
          nodeFs.symlinkSync(moved, nodePath.dirname(paths.pluginManifestPath));
        }
      } else if (layout === "unrelated") {
        const marker = runtime === "codex" ? paths.catalogPath : paths.pluginManifestPath;
        nodeFs.mkdirSync(nodePath.dirname(marker), { recursive: true });
        nodeFs.writeFileSync(marker, runtime === "codex" ? "catalog\n" : "{\"name\":\"openrig\"}\n");
        nodeFs.mkdirSync(paths.skillsRoot, { recursive: true });
        nodeFs.symlinkSync(moved, nodePath.join(paths.skillsRoot, "team-plugin"));
      }
      const source = nodePath.join(temp("seat-refused-src-"), "review");
      nodeFs.mkdirSync(source);
      nodeFs.writeFileSync(nodePath.join(source, "SKILL.md"), "---\nname: review\ndescription: d\n---\n");
      const cwd = temp("seat-refused-project-");
      // A selected plugin with a bundled skill, a manifest for each runtime and a hook.
      const plugin = nodePath.join(temp("seat-refused-plugin-"), "team-plugin");
      for (const [file, text] of [[".claude-plugin/plugin.json", "{\"name\":\"team-plugin\"}\n"], [".codex-plugin/plugin.json", "{\"name\":\"team-plugin\"}\n"],
        ["skills/tool/SKILL.md", "---\nname: tool\ndescription: d\n---\n"], ["hooks/hooks.json", "{}\n"]] as const) {
        nodeFs.mkdirSync(nodePath.dirname(nodePath.join(plugin, file)), { recursive: true });
        nodeFs.writeFileSync(nodePath.join(plugin, file), text);
      }
      const files = (d: string): string[] => (nodeFs.readdirSync(d, { recursive: true }) as string[]).filter((f) => nodeFs.statSync(nodePath.join(d, f)).isFile());
      const fsOps = {
        readBytes: (f: string) => nodeFs.readFileSync(f), readFile: (f: string) => nodeFs.readFileSync(f, "utf8"), writeFile: (f: string, c: string) => nodeFs.writeFileSync(f, c),
        exists: (f: string) => nodeFs.existsSync(f), mkdirp: (d: string) => { nodeFs.mkdirSync(d, { recursive: true }); },
        copyFile: (a: string, b: string) => nodeFs.copyFileSync(a, b), listFiles: files, homedir: cwd,
      };
      const tmuxNever = new Proxy({}, { get() { throw new Error("no tmux calls in projection"); } }) as never;
      const real = runtime === "codex"
        ? new CodexRuntimeAdapter({ fsOps: fsOps as never, tmux: tmuxNever, listProcesses: () => [] })
        : new ClaudeCodeAdapter({ fsOps: fsOps as never, tmux: tmuxNever } as never);
      const adapter = mockAdapter({ runtime, project: real.project.bind(real) as RuntimeAdapter["project"] });
      const plan = { ...emptyPlan(), runtime, cwd, entries: [{ effectiveId: "review", category: "skill", absolutePath: source, classification: "safe_projection" },
        ...(withPlugin ? [{ effectiveId: "team-plugin", category: "plugin", absolutePath: plugin, classification: "safe_projection" }] : [])] } as unknown as ProjectionPlan;
      const result = await createOrchestrator().startNode(makeInput({ rigId: rig.id, nodeId: node.id, sessionId: session.id }, { adapter, plan, binding: { ...makeBinding(), cwd } }));
      return { result, cwd, moved, paths };
    }

    const projectSkill = (cwd: string) => nodePath.join(cwd, runtime === "codex" ? ".agents" : ".claude", "skills", "review");

    it("refuses the skill there and names it; nothing goes into the project or through the link, and the seat starts", async () => {
      const { result, cwd, moved } = await start("rig");
      expect(result.ok).toBe(true);
      expect(nodeFs.existsSync(projectSkill(cwd))).toBe(false);
      expect(nodeFs.readdirSync(moved)).toEqual([]);
      expect(result.warnings?.some((w) => w.startsWith("review: ") && w.includes("not inside this seat's storage"))).toBe(true);
    });

    it("names a selected plugin's bundled skills as not delivered; its other files are copied as before", async () => {
      const { result, cwd } = await start("rig", true);
      expect(result.ok).toBe(true);
      const pluginCopy = nodePath.join(cwd, runtime === "codex" ? ".codex" : ".claude", "plugins", "team-plugin");
      expect(nodeFs.existsSync(nodePath.join(pluginCopy, "hooks", "hooks.json"))).toBe(true);
      expect(nodeFs.existsSync(nodePath.join(pluginCopy, "skills"))).toBe(false);
      expect(result.warnings?.some((w) => w.startsWith("team-plugin: plugin_skills_not_delivered: its bundled skills (1 file(s))"))).toBe(true);
    });

    it.skipIf(runtime !== "codex")("a linked projection record alone: the skill is refused there and named, not written into the project", async () => {
      const { result, cwd, paths } = await start("record");
      expect(result.ok).toBe(true);
      expect(nodeFs.existsSync(projectSkill(cwd))).toBe(false);
      expect(nodeFs.existsSync(nodePath.join(paths.skillsRoot, "review"))).toBe(false);
      expect(result.warnings?.some((w) => w.startsWith("review: ") && w.includes("not inside this seat's storage"))).toBe(true);
    });

    it("only the marker linked: the skill isn't written where nothing reads it, and the plugin's bundled skills are named", async () => {
      const { result, cwd, paths } = await start("marker", true);
      expect(result.ok).toBe(true);
      expect(nodeFs.existsSync(projectSkill(cwd))).toBe(false);
      expect(nodeFs.existsSync(nodePath.join(paths.skillsRoot, "review"))).toBe(false);
      expect(result.warnings?.some((w) => w.startsWith("review: ") && w.includes("not inside this seat's storage"))).toBe(true);
      expect(result.warnings?.some((w) => w.startsWith("team-plugin: plugin_skills_not_delivered:"))).toBe(true);
    });

    it("usable storage with an unrelated link at skills/<plugin id>: no plugin-skills note", async () => {
      const { result, paths } = await start("unrelated", true);
      expect(result.ok).toBe(true);
      expect(nodeFs.existsSync(nodePath.join(paths.skillsRoot, "review", "SKILL.md"))).toBe(true);
      expect((result.warnings ?? []).some((w) => w.includes("plugin_skills_not_delivered"))).toBe(false);
    });

    it("with no link and no storage yet, keeps the project, as before", async () => {
      const { result, cwd } = await start("none");
      expect(result.ok).toBe(true);
      expect(nodeFs.existsSync(nodePath.join(projectSkill(cwd), "SKILL.md"))).toBe(true);
    });
  });

  // OPR.0.7.0.9: a seat's own launch additions, prepared in its seat storage, reach its launch binding; a peer gets
  // none. The prompt a conversation starts with is recorded, and a resume after it changed reports it pending.
  // #3245: with launch.claude_sideload off, the skill list names openrig-core when the seat selected it. A fresh start
  // follows its own plan, even an empty one; a restore or native resume that projects nothing reads the one saved last time.
  // A pod-aware native resume passes isRestore false, with its token and the saved context kept.
  describe("openrig-core's selection with launch.claude_sideload off", () => {
    let savedHome: string | undefined, home: string;
    beforeEach(() => {
      savedHome = process.env["OPENRIG_HOME"];
      home = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "sideload-off-core-"));
      process.env["OPENRIG_HOME"] = home;
    });
    afterEach(() => {
      if (savedHome === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = savedHome;
      nodeFs.rmSync(home, { recursive: true, force: true });
    });

    it.each([
      ["a fresh start", { isRestore: false }, false],
      ["a restore", { isRestore: true }, true],
      ["a pod-aware native resume", { isRestore: false, preserveStartupContext: true, resumeToken: "conv-1", resumeType: "claude_id" }, true],
    ] as const)("%s with an empty plan, after a launch that selected it (%j): openrig-core named %s", async (_label, overrides, named) => {
      const core = nodePath.join(home, "plugins", "openrig-core");
      nodeFs.mkdirSync(nodePath.join(core, ".claude-plugin"), { recursive: true });
      nodeFs.writeFileSync(nodePath.join(core, ".claude-plugin", "plugin.json"), "{}");
      const seed = seedSession();
      ensureSeatSkillPlugin(seatSkillPaths({ rigId: seed.rigId, logicalId: "impl", runtime: "claude-code" }));
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, '[]', '[]', 'claude-code')")
        .run(seed.nodeId, JSON.stringify([{ category: "plugin", effectiveId: "openrig-core", absolutePath: core }]));
      const result = await createOrchestrator().startNode(makeInput(seed, { claudeSideload: false, ...overrides }));
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(JSON.stringify(result.warnings ?? []).includes("openrig-core isn't loaded")).toBe(named);
    });
  });

  describe("a seat's launch additions at start", () => {
    let savedHome: string | undefined;
    const temps: string[] = [];
    const temp = (name: string) => { const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), name)); temps.push(dir); return dir; };
    beforeEach(() => { savedHome = process.env["OPENRIG_HOME"]; process.env["OPENRIG_HOME"] = temp("seat-additions-start-home-"); });
    afterEach(() => {
      if (savedHome === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = savedHome;
      for (const dir of temps.splice(0)) nodeFs.rmSync(dir, { recursive: true, force: true });
    });

    function seat(logicalId: string, withAdditions: boolean) {
      const rig = rigRepo.createRig(`additions-${logicalId}`);
      const node = rigRepo.addNode(rig.id, logicalId, { runtime: "claude-code" });
      const session = sessionRegistry.registerSession(node.id, `r01-${logicalId}`);
      sessionRegistry.updateStatus(session.id, "running");
      const paths = seatSkillPaths({ rigId: rig.id, logicalId, runtime: "claude-code" });
      const src = temp("seat-additions-start-src-");
      const prompt = nodePath.join(src, "prompt.md");
      nodeFs.writeFileSync(prompt, "First instructions.\n");
      if (withAdditions && !prepareSeatLaunchAdditions(paths, { appendSystemPromptFile: prompt }).ok) throw new Error("prepare");
      return { seed: { rigId: rig.id, nodeId: node.id, sessionId: session.id }, paths, prompt };
    }

    function launching(token: string) {
      const seen: NodeBinding[] = [];
      const adapter = mockAdapter({ launchHarness: vi.fn(async (binding: NodeBinding) => { seen.push(binding); return { ok: true as const, resumeToken: token, resumeType: "claude_id" }; }) });
      return { adapter, seen };
    }

    it("binds the seat's additions, and none for a peer", async () => {
      const own = seat("impl", true);
      const peer = seat("peer", false);
      for (const [s, expected] of [[own, true], [peer, false]] as const) {
        const { adapter, seen } = launching("conv-1");
        expect((await createOrchestrator().startNode(makeInput(s.seed, { adapter }))).ok).toBe(true);
        if (expected) expect(seen[0]!.launchAdditions?.appendSystemPromptFile).toBe(nodePath.join(s.paths.root, "additions", "system-prompt.md"));
        else expect(seen[0]!.launchAdditions).toBeUndefined();
      }
    });

    it("a seat root with ordinary spaces: the prompt file and the agent are both passed", async () => {
      process.env["OPENRIG_HOME"] = nodePath.join(temp("seat-additions-start-spaced-"), "Application Support", "openrig");
      const own = seat("impl", false);
      const src = temp("seat-additions-start-agent-");
      nodeFs.writeFileSync(nodePath.join(src, "reviewer.md"), "---\nname: reviewer\ndescription: d\n---\n");
      expect(prepareSeatLaunchAdditions(own.paths, { appendSystemPromptFile: own.prompt, agentFile: nodePath.join(src, "reviewer.md") }).ok).toBe(true);
      const { adapter, seen } = launching("conv-1");
      const result = await createOrchestrator().startNode(makeInput(own.seed, { adapter }));
      expect(seen[0]!.launchAdditions?.appendSystemPromptFile).toContain("Application Support");
      expect(seen[0]!.launchAdditions?.agent).toBe("openrig:reviewer");
      expect((result.warnings ?? []).some((w) => w.includes("seat_launch_addition"))).toBe(false);
    });

    it("a fork takes its parent's recorded start, not today's prompt", async () => {
      const own = seat("impl", true);
      recordConversationPrompt(own.paths, "parent-1");
      nodeFs.writeFileSync(own.prompt, "Changed before the fork.\n");
      expect(prepareSeatLaunchAdditions(own.paths, { appendSystemPromptFile: own.prompt }).ok).toBe(true);
      const forked = launching("fork-1");
      expect((await createOrchestrator().startNode(makeInput(own.seed, { adapter: forked.adapter, forkSource: { kind: "native_id", value: "parent-1" } }))).ok).toBe(true);
      expect(systemPromptPendingNote(own.paths, "fork-1")).toMatch(/^system_prompt_pending: /);
    });

    it("a resume after the prompt changed says it's pending; a missing copy is left off the launch and named", async () => {
      const own = seat("impl", true);
      const fresh = launching("conv-1");
      expect((await createOrchestrator().startNode(makeInput(own.seed, { adapter: fresh.adapter }))).ok).toBe(true);
      nodeFs.writeFileSync(own.prompt, "Changed instructions.\n");
      expect(prepareSeatLaunchAdditions(own.paths, { appendSystemPromptFile: own.prompt }).ok).toBe(true);
      const resumed = launching("conv-1");
      const result = await createOrchestrator().startNode(makeInput(own.seed, { adapter: resumed.adapter, resumeToken: "conv-1", resumeType: "claude_id" }));
      expect(result.warnings?.some((w) => w.includes("system_prompt_pending: "))).toBe(true);

      nodeFs.rmSync(nodePath.join(own.paths.root, "additions", "system-prompt.md"));
      const again = launching("conv-2");
      const missing = await createOrchestrator().startNode(makeInput(own.seed, { adapter: again.adapter }));
      expect(again.seen[0]!.launchAdditions?.appendSystemPromptFile).toBeUndefined();
      expect(missing.warnings?.some((w) => w.includes("seat_launch_addition_missing: ") && w.includes("system-prompt.md"))).toBe(true);
    });
  });

  it("a line that can't be written is the start's named result; the seat still starts", async () => {
    const seed = seedSession();
    const adapter = mockAdapter({
      deliverStartup: vi.fn(async (files) => files.some((f) => f.path === "openrig-seat-skills.md")
        ? { delivered: 0, failed: [{ path: "openrig-seat-skills.md", error: "EACCES: permission denied" }] }
        : { delivered: files.length, failed: [] }),
    });
    const readinessSettings = {
      resolveOne: (key: string) => key === "skills.router_line.enabled" ? { value: true, source: "file", defaultValue: false } : { value: 30, source: "default", defaultValue: 30 },
    } as unknown as Pick<SettingsStore, "resolveOne">;
    const result = await createOrchestrator({ readinessSettings, readFile: () => "text" }).startNode(makeInput(seed, {
      adapter, isRestore: true,
      resolvedStartupFiles: [{ path: "openrig-seat-skills.md", absolutePath: "/fixture/line.md", ownerRoot: "/fixture", deliveryHint: "guidance_merge", required: false, appliesOn: ["fresh_start", "restore"] }],
    }));
    expect(result).toMatchObject({ ok: true, routerLine: { answer: { state: "yes", by: "saved" }, files: [{ outcome: "unwritable", error: "EACCES: permission denied" }] } });
    expect(result.warnings?.some((w) => w.startsWith("seat_skills_line_unwritable:"))).toBe(true);
  });

  it.each([false, true])("returns projection and delivery warnings on launch outcomes (fails=%s)", async fails => {
    const seed = seedSession();
    const adapter = mockAdapter({
      project: vi.fn(async () => ({ projected: ["core"], skipped: [], failed: [], warnings: ["AGENTS.md is untracked"] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [], warnings: ["plugin exclude skipped"] })),
      launchHarness: vi.fn(async () => fails ? { ok: false, error: "controlled launch failure" } : { ok: true }),
    });
    const result = await createOrchestrator().startNode(makeInput(seed, { adapter }));
    expect(result.ok).toBe(!fails);
    expect(result.warnings).toEqual(["AGENTS.md is untracked", "plugin exclude skipped"]);
  });

  it("tells a seat that starts with held messages, once, and names it in the launch's warnings (#2431)", async () => {
    const seed = seedSession();
    db.exec(outboxEntriesSchema.sql); db.exec(seatDeliveryGuardSchema.sql); // as the guard suites add the held-message store
    new OutboxHandler(db).retain({ outboxId: "held-1", senderSession: "planner@test-rig", destinationSession: "r01-impl", body: "Real work for you" },
      { nodeId: seed.nodeId, session: "r01-impl", occupant: null, pane: null });
    const send = vi.spyOn(SessionTransport.prototype, "send").mockResolvedValue({ ok: true, sent: true } as never);
    try {
      const result = await createOrchestrator().startNode(makeInput(seed));
      const notice = "1 held message was kept for this seat and not delivered: read it with rig seat held-messages r01-impl.";
      expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
      expect(result.warnings).toContain(notice);
      expect(send.mock.calls.filter(([, text]) => text === notice)).toEqual([["r01-impl", notice, { openrigNotice: true,
        wake: { decider: "startup-held-notice", kind: "notice", subject: "r01-impl", evidenceKey: expect.any(String) } }]]);
    } finally { send.mockRestore(); }
  });

  it("keeps a challenge-only transport failure best-effort", async () => {
    const seed = seedSession();
    const tmux = mockTmux({ sendText: vi.fn(async () => ({ ok: false as const, message: "fixture transport failure" })) });
    const result = await createOrchestrator(tmux).startNode(makeInput(seed, {
      startupActions: [makeAction({ type: "startup_proof", value: "authenticated" })],
    }));
    expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(tmux.sendKeys).not.toHaveBeenCalled();
  });

  it("deliberate fresh replacement appends the named durable obligation read without an extra message", async () => {
    const seed = seedSession();
    await createOrchestrator().startNode(makeInput(seed, { startupActions: [makeIdentityAction()], includeDurableObligations: true }));
    expect(tmux.sendText).toHaveBeenCalledTimes(1);
    expect(tmux.sendText).toHaveBeenCalledWith("r01-impl", expect.stringContaining("rig queue list --destination r01-impl --state pending,in-progress,blocked"));
    expect(tmux.sendText).toHaveBeenCalledWith("r01-impl", expect.stringContaining(makeIdentityAction().value));
    expect(vi.mocked(tmux.sendText).mock.calls[0]?.[1]).not.toContain("readiness for an assignment");
  });

  // Through the real producer: a Claude resume whose launch the pane's shell hasn't read by the end of the
  // wait is kept as Claude may still be starting. That's no gate and no other occupant, so startup records it as unproven.
  it("records a real Claude launch kept while Claude may still be starting as an unproven resume", async () => {
    const seed = seedSession();
    const pane = { pid: 10, ppid: 1, pgid: 10, tpgid: 10, command: "-zsh", executableName: "zsh", startedAt: "Fri Oct 16 15:00:00 2026" };
    const tmux = mockTmux({ getPaneCommand: vi.fn(async () => "zsh"), capturePaneContent: vi.fn(async () => "") });
    Object.assign(tmux, { sendShellCommand: vi.fn(async () => ({ ok: true as const })), stagedLaunchUnread: vi.fn(() => true),
      stagedLaunchTypedLine: vi.fn(() => "( . '/tmp/openrig-tmux-send-fixture.txt' )"), getPanePid: vi.fn(async () => 10) });
    const adapter = new ClaudeCodeAdapter({ tmux, sleep: async () => {}, readinessTimeoutMs: 6_000, listProcesses: () => [pane] as never,
      seatLaunchEnvironment: { command: async (_session: string, command: string) => command } as never,
      fsOps: { readFile: () => { throw new Error("fixture file missing"); }, writeFile: () => {}, exists: () => false, mkdirp: () => {},
        copyFile: () => {}, listFiles: () => [] } });
    const result = await createOrchestrator(tmux).startNode(makeInput(seed, {
      adapter, binding: { ...makeBinding(), tmuxPane: "%1", cwd: "/project" },
      isRestore: true, resumeToken: "saved-conversation", resumeType: "claude_id", allowFreshFallback: false,
    }));
    expect(result).toMatchObject({ ok: false, startupStatus: "attention_required", resumeUnproven: true });
    expect((result as { errors?: string[] }).errors?.join(" ")).toContain("Claude may still be starting, so the launch was kept");
    const event = JSON.parse((db.prepare("SELECT payload FROM events WHERE type = 'node.startup_failed'").get() as { payload: string }).payload);
    expect(event).toMatchObject({ stage: "harness_launch", requestedResumeToken: "saved-conversation", resumeUnproven: true });
  });

  // The real producer followed by its late proof: a managed Claude launch kept before Claude
  // started records no launch process, so a Claude that starts after the failure record settles only under the pane's own
  // shell that was already running at that record. Without the shell's start time, nothing settles (fail open).
  it.each([
    ["under the pane's shell that ran before the failure record", true],
    ["without the shell's start time", false],
  ] as const)("settles a late Claude proof of a launch kept while starting only %s", async (_case, withShell) => {
    const seed = seedSession();
    db.prepare("UPDATE sessions SET resume_type = 'claude_id', resume_token = 'saved-conversation' WHERE id = ?").run(seed.sessionId);
    const paneStart = "Fri Oct 16 15:00:00 2026";
    const pane = { pid: 10, ppid: 1, pgid: 10, tpgid: 10, command: "-zsh", executableName: "zsh", startedAt: paneStart };
    const tmux = mockTmux({ getPaneCommand: vi.fn(async () => "zsh"), capturePaneContent: vi.fn(async () => "") });
    Object.assign(tmux, { sendShellCommand: vi.fn(async () => ({ ok: true as const })), stagedLaunchUnread: vi.fn(() => true),
      stagedLaunchTypedLine: vi.fn(() => "( . '/tmp/openrig-tmux-send-fixture.txt' )"), getPanePid: vi.fn(async () => 10) });
    const adapter = new ClaudeCodeAdapter({ tmux, sleep: async () => {}, readinessTimeoutMs: 6_000, listProcesses: () => [pane] as never,
      seatLaunchEnvironment: { command: async (_session: string, command: string) => command } as never,
      fsOps: { readFile: () => { throw new Error("fixture file missing"); }, writeFile: () => {}, exists: () => false, mkdirp: () => {},
        copyFile: () => {}, listFiles: () => [] } });
    const result = await createOrchestrator(tmux).startNode(makeInput(seed, {
      adapter, binding: { ...makeBinding(), tmuxPane: "%1", cwd: "/project" },
      isRestore: true, resumeToken: "saved-conversation", resumeType: "claude_id", allowFreshFallback: false,
    }));
    expect(result).toMatchObject({ ok: false, resumeUnproven: true });
    // The launch recorded no process: none was observed while it was still starting.
    expect((db.prepare("SELECT resume_launch_process AS p FROM sessions WHERE id = ?").get(seed.sessionId) as { p: string | null }).p).toBeNull();
    // The restore's receipt for this seat, as the restore records the startup result.
    const start = eventBus.emit({ type: "restore.started", rigId: seed.rigId, snapshotId: "s1", intendedRoster: [{ nodeId: seed.nodeId, logicalId: "impl" }] } as never) as { seq: number };
    eventBus.emit({ type: "restore.completed", rigId: seed.rigId, snapshotId: "s1", result: { snapshotId: "s1", preRestoreSnapshotId: null, rigResult: "partially_restored",
      warnings: [], nodes: [{ nodeId: seed.nodeId, logicalId: "impl", status: "attention_required", resumeUnproven: true }] } } as never);
    // Later, Claude has started in that pane: its process is newer than the failure record; the pane's shell is not.
    const { RestoreOrchestrator } = await import("../src/domain/restore-orchestrator.js");
    const restore = Object.create(RestoreOrchestrator.prototype) as InstanceType<typeof RestoreOrchestrator>;
    Object.assign(restore, { db, sessionRegistry, eventBus });
    const late = new Date(Date.now() + 60_000).toISOString();
    const settled = restore.settleUnprovenResume(seed.sessionId, { pid: 12, startedAt: late, token: "saved-conversation", ...(withShell ? { shellStartedAt: paneStart } : {}) });
    expect(settled).toBe(withShell);
    const reconciled = db.prepare("SELECT payload FROM events WHERE type = 'restore.outcome_reconciled'").all() as { payload: string }[];
    expect(reconciled.map((r) => JSON.parse(r.payload).to)).toEqual(withShell ? ["resumed"] : []);
    expect(start.seq).toBeGreaterThan(0);
  });

  // A resume's harness-launch attention records whether it was only unproven, so status can call it unverified and a
  // later proof can settle it. The adapter's own report decides; a gate or a proven other conversation records false.
  it.each([
    ["an unproven resume", { resumeUnproven: true as const }, true],
    ["a gate", {}, false],
  ] as const)("records whether a resume's attention was only unproven: %s", async (_case, report, marked) => {
    const seed = seedSession(); const orch = createOrchestrator();
    const adapter = mockAdapter({ launchHarness: vi.fn(async () => ({ ok: false, recovery: "attention_required", error: "Codex resume could not be proven", ...report })) });
    const result = await orch.startNode(makeInput(seed, { adapter, isRestore: true, resumeToken: "saved-thread", resumeType: "codex_id" }));
    expect(result).toMatchObject({ ok: false, startupStatus: "attention_required" });
    expect((result as { resumeUnproven?: true }).resumeUnproven).toBe(marked ? true : undefined);
    const event = JSON.parse((db.prepare("SELECT payload FROM events WHERE type = 'node.startup_failed'").get() as { payload: string }).payload);
    expect(event).toMatchObject({ stage: "harness_launch", requestedResumeToken: "saved-thread", resumeUnproven: marked });
  });

  it("persists the authored context before a native gate and exposes only the matching continuation", async () => {
    const seed = seedSession(); const orch = createOrchestrator();
    const action = makeAction({ type: "send_text", value: "configured role and durable queue instructions" });
    const adapter = mockAdapter({ launchHarness: vi.fn(async () => ({ ok: false, recovery: "attention_required", error: "Hook review" })) });
    const result = await orch.startNode(makeInput(seed, { adapter, startupActions: [action] }));
    expect(result.startupStatus).toBe("attention_required");
    expect(JSON.parse((db.prepare("SELECT startup_actions_json FROM node_startup_context WHERE node_id=?").get(seed.nodeId) as {startup_actions_json:string}).startup_actions_json)).toEqual([action]);
    expect(orch.canContinueStartup(seed.nodeId, seed.sessionId)).toBe(true);
    expect(orch.canContinueStartup(seed.nodeId, "other-occupant")).toBe(false);
    eventBus.emit({ type: "node.startup_pending", rigId: seed.rigId, nodeId: seed.nodeId });
    expect(orch.canContinueStartup(seed.nodeId, seed.sessionId)).toBe(false);
  });

  it.each([
    ["alone", undefined],
    ["beside this start's other notes", ["AGENTS.md is untracked"]],
  ] as const)("keeps the launch notes of a launch kept for attention, such as rules not applied (%s)", async (_case, projected) => {
    const seed = seedSession(); const orch = createOrchestrator();
    const adapter = mockAdapter({
      ...(projected ? { project: vi.fn(async () => ({ projected: ["core"], skipped: [], failed: [], warnings: [...projected] })) } : {}),
      launchHarness: vi.fn(async () => ({ ok: false, recovery: "attention_required", error: "Hook review", warnings: ["the seat's recorded Claude rules were not applied to this relaunch"] })),
    });
    const result = await orch.startNode(makeInput(seed, { adapter }));
    expect(result.startupStatus).toBe("attention_required");
    expect(result.warnings).toEqual([...(projected ?? []), expect.stringMatching(/: the seat's recorded Claude rules were not applied to this relaunch$/)]);
  });

  it("records a role binding before launch succeeds and preserves it on exact resume", async () => {
    const seed = seedSession();
    const orch = createOrchestrator();
    const role: ResolvedStartupFile = { path: "role.md", absolutePath: "/fixture/role.md", ownerRoot: "/fixture", orientation: "role", deliveryHint: "send_text", required: true, appliesOn: ["fresh_start"] };
    const read = () => db.prepare("SELECT * FROM node_startup_context WHERE node_id=?").get(seed.nodeId) as { resolved_files_json: string; created_at: string };
    const adapter = mockAdapter({ launchHarness: vi.fn(async () => {
      expect(JSON.parse(read().resolved_files_json)).toEqual([role]);
      return { ok: false, recovery: "attention_required", error: "Native gate" };
    }) });
    expect((await orch.startNode(makeInput(seed, { adapter, resolvedStartupFiles: [role] }))).ok).toBe(false);
    const before = read();
    expect(before.created_at).toBeTruthy();
    await orch.startNode(makeInput(seed, { isRestore: true, resumeToken: "original", preserveStartupContext: true }));
    expect(read()).toEqual(before);
  });

  // #875 direction 2: a launch decides once where its managed guidance goes and records it; a restore passes the saved
  // choice (null for an older snapshot), so the adapter isn't asked again and an old seat isn't silently repointed.
  it("records the adapter's chosen guidance file at launch, and uses a restore's saved choice without asking again", async () => {
    const seed = seedSession(); const orch = createOrchestrator();
    const chosen = "/openrig-home/state/pi/r01-impl/agent/AGENTS.md";
    const guidanceFileFor = vi.fn(() => ({ file: chosen }));
    const adapter = mockAdapter({ runtime: "pi", guidanceFileFor } as never);
    const recorded = () => (db.prepare("SELECT guidance_file FROM node_startup_context WHERE node_id=?").get(seed.nodeId) as { guidance_file: string | null }).guidance_file;
    expect((await orch.startNode(makeInput(seed, { adapter }))).ok).toBe(true);
    expect(vi.mocked(adapter.project).mock.calls[0]?.[1]).toMatchObject({ guidanceFile: chosen });
    expect(vi.mocked(adapter.deliverStartup).mock.calls[0]?.[1]).toMatchObject({ guidanceFile: chosen });
    expect(recorded()).toBe(chosen);
    guidanceFileFor.mockClear();
    const restored = await orch.startNode(makeInput(seed, { adapter, isRestore: true, binding: { ...makeBinding(), guidanceFile: null } }));
    expect(restored.ok).toBe(true);
    expect(guidanceFileFor).not.toHaveBeenCalled();
    expect(recorded()).toBeNull();
  });

  // #875 Codex: the adapter may answer asynchronously, a resume is named to it, and a choice of launch instructions rides
  // the binding to projection, delivery and the launch; nothing is recorded as a guidance file for it.
  it("passes whether the launch resumes, and carries an adapter's launch-instructions choice on the binding", async () => {
    const seed = seedSession(); const orch = createOrchestrator();
    const guidanceFileFor = vi.fn(async (_binding: NodeBinding, opts?: { resuming?: boolean }) =>
      opts?.resuming ? { file: null } : { file: null, launchInstructions: true });
    const adapter = mockAdapter({ runtime: "codex", guidanceFileFor } as never);
    expect((await orch.startNode(makeInput(seed, { adapter }))).ok).toBe(true);
    expect(guidanceFileFor).toHaveBeenLastCalledWith(expect.anything(), { resuming: false, resumingConversation: false });
    const chosen = { guidanceFile: null, guidanceLaunchInstructions: true };
    expect(vi.mocked(adapter.project).mock.calls[0]?.[1]).toMatchObject(chosen);
    expect(vi.mocked(adapter.deliverStartup).mock.calls[0]?.[1]).toMatchObject(chosen);
    expect(vi.mocked(adapter.launchHarness).mock.calls[0]?.[0]).toMatchObject(chosen);
    expect((db.prepare("SELECT guidance_file FROM node_startup_context WHERE node_id=?").get(seed.nodeId) as { guidance_file: string | null }).guidance_file).toBeNull();
    vi.mocked(adapter.project).mockClear();
    expect((await orch.startNode(makeInput(seed, { adapter, resumeToken: "native-original" }))).ok).toBe(true);
    expect(guidanceFileFor).toHaveBeenLastCalledWith(expect.anything(), { resuming: true, resumingConversation: true });
    expect(vi.mocked(adapter.project).mock.calls[0]?.[1]).not.toMatchObject({ guidanceLaunchInstructions: true });
  });

  // A restore or `rig up --existing` resumes the seat's own conversation: with a saved repository choice it learns only
  // whether its launch carries the guidance, so a supported Codex keeps it out of the tracked AGENTS.md. The saved file
  // never changes, and a fork or a continuation isn't asked.
  it("a resume with a saved repository choice asks only whether its launch carries the guidance, and keeps the saved file", async () => {
    const seed = seedSession(); const orch = createOrchestrator();
    const guidanceFileFor = vi.fn(async (_binding: NodeBinding, opts?: { resuming?: boolean; resumingConversation?: boolean }) =>
      opts?.resuming && !opts.resumingConversation ? { file: null } : { file: "/elsewhere/AGENTS.md", launchInstructions: true });
    const adapter = mockAdapter({ runtime: "codex", guidanceFileFor } as never);
    const saved = { ...makeBinding(), guidanceFile: null } as NodeBinding;
    expect((await orch.startNode(makeInput(seed, { adapter, isRestore: true, resumeToken: "native-original", binding: saved }))).ok).toBe(true);
    expect(guidanceFileFor).toHaveBeenLastCalledWith(expect.anything(), { resuming: true, resumingConversation: true });
    for (const call of [vi.mocked(adapter.project).mock.calls[0]?.[1], vi.mocked(adapter.deliverStartup).mock.calls[0]?.[1], vi.mocked(adapter.launchHarness).mock.calls[0]?.[0]]) {
      expect(call).toMatchObject({ guidanceFile: null, guidanceLaunchInstructions: true });
    }
    // A fork, or a seat whose saved choice is its own file, isn't asked.
    guidanceFileFor.mockClear();
    expect((await orch.startNode(makeInput(seed, { adapter, isRestore: true, resumeToken: "native-original", binding: { ...saved, guidanceFile: "/state/agent/AGENTS.md" } as NodeBinding }))).ok).toBe(true);
    expect((await orch.startNode(makeInput(seed, { adapter, isRestore: true, forkSource: { kind: "native_id", value: "parent-1" }, binding: saved }))).ok).toBe(true);
    expect(guidanceFileFor).not.toHaveBeenCalled();
  });

  it("exact resume retains configured fresh context while sending no replay", async () => {
    const seed = seedSession(); const orch = createOrchestrator();
    const action = makeAction({ type: "send_text", value: "configured context" });
    await orch.startNode(makeInput(seed, { startupActions: [action] }));
    const before = db.prepare("SELECT * FROM node_startup_context WHERE node_id=?").get(seed.nodeId);
    const adapter = mockAdapter();
    const result = await orch.startNode(makeInput(seed, { adapter, isRestore: true, resumeToken: "native-original", preserveStartupContext: true }));
    expect(result.ok).toBe(true);
    expect(db.prepare("SELECT * FROM node_startup_context WHERE node_id=?").get(seed.nodeId)).toEqual(before);
    expect(adapter.deliverStartup).toHaveBeenCalledWith([], expect.anything());
  });

  it.each([
    { preserve: true, populated: false, calls: 0 },
    { preserve: true, populated: true, calls: 1 },
    { preserve: false, populated: false, calls: 1 },
  ])("projects resources only outside an empty preserved Claude plan: %j", async ({ preserve, populated, calls }) => {
    const adapter = mockAdapter();
    const plan = emptyPlan();
    if (populated) plan.entries.push({
      category: "runtime_resource", resourceType: "claude_activity_hooks", effectiveId: "activity",
      sourceSpec: "saved", sourcePath: "/fixture", resourcePath: "activity", absolutePath: "/fixture/activity",
      classification: "safe_projection",
    });
    const result = await createOrchestrator().startNode(makeInput(seedSession(), {
      adapter, plan, preserveStartupContext: preserve, isRestore: true, resumeToken: "native-original",
    }));
    expect(result.ok).toBe(true);
    expect(adapter.project).toHaveBeenCalledTimes(calls);
    if (calls) expect(adapter.project).toHaveBeenCalledWith(plan, expect.anything());
    expect(tmux.sendText).not.toHaveBeenCalled();
  });

  it.each([undefined, "claude_id", "claude_name", "codex_id"])("managed Claude resume agrees with the requested type: %s", async (resumeType) => {
    const seed = seedSession();
    const adapter = mockAdapter();
    const orch = createOrchestrator();
    const result = await orch.startNode(makeInput(seed, {
      adapter, isRestore: true, resumeToken: "requested-native", resumeType,
    }));
    const compatible = resumeType !== "codex_id";
    expect(result).toMatchObject(compatible
      ? { ok: true, startupStatus: "ready", continuityOutcome: "resumed" }
      : { ok: false, startupStatus: "attention_required" });
    expect(db.prepare("SELECT status, startup_status, resume_type, resume_token, resume_provenance FROM sessions WHERE id = ?").get(seed.sessionId))
      .toEqual({ status: "running", startup_status: compatible ? "ready" : "attention_required",
        resume_type: "claude_id", resume_token: "requested-native", resume_provenance: "scrape" });
    expect(adapter.launchHarness).toHaveBeenCalledOnce();
    expect(tmux.killSession).not.toHaveBeenCalled();
    expect(tmux.sendText).not.toHaveBeenCalled();
    if (!compatible) expect(orch.canContinueStartup(seed.nodeId, seed.sessionId)).toBe(false);
  });

  it("an exact resume that types nothing says so on its ready event (inputSent: false), for the hook bridge", async () => {
    const seed = seedSession();
    // This resume's notice was already typed (a retry of the same resume), so nothing is typed now.
    db.prepare(`INSERT INTO events (rig_id, node_id, type, payload) VALUES ('r', ?, 'node.startup_resume_notice', ?)`)
      .run(seed.nodeId, JSON.stringify({ nodeId: seed.nodeId, sessionId: "an-earlier-attempt", resumedAfter: "none" }));
    const result = await createOrchestrator().startNode(makeInput(seed, { adapter: mockAdapter(), isRestore: true, resumeToken: "requested-native", resumeType: "claude_id" }));
    expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(tmux.sendText).not.toHaveBeenCalled();
    const ready = db.prepare("SELECT payload FROM events WHERE type = 'node.startup_ready' AND node_id = ? ORDER BY seq DESC LIMIT 1").get(seed.nodeId) as { payload: string };
    expect(JSON.parse(ready.payload).inputSent).toBe(false);
  });

  it.each(["missing", "late-hook"])("managed Claude resume checks final row agreement: %s", async (mode) => {
    const seed = seedSession();
    const token = "requested-native";
    const adapter = mockAdapter(mode === "missing"
      ? { launchHarness: vi.fn(async () => ({ ok: true })) } : {});
    const t = mockTmux({ sendText: vi.fn(async () => {
      sessionRegistry.updateResumeToken(seed.sessionId, "claude_id", "other-native", "hook");
      return { ok: true as const };
    }) });
    const orch = createOrchestrator({ tmux: t });
    const result = await orch.startNode(makeInput(seed, {
      adapter, resumeToken: token, isRestore: true,
      startupActions: mode === "late-hook" ? [makeAction()] : [],
    }));
    expect(result).toMatchObject({ ok: false, startupStatus: "attention_required" });
    expect(db.prepare("SELECT status, startup_status, resume_token, resume_provenance FROM sessions WHERE id = ?").get(seed.sessionId))
      .toEqual({ status: "running", startup_status: "attention_required",
        resume_token: mode === "late-hook" ? "other-native" : null, resume_provenance: mode === "late-hook" ? "hook" : null });
    expect(orch.canContinueStartup(seed.nodeId, seed.sessionId)).toBe(false);
    expect(adapter.launchHarness).toHaveBeenCalledOnce();
    expect(t.killSession).not.toHaveBeenCalled();
    expect(db.prepare("SELECT type FROM events WHERE node_id = ? AND type = 'node.startup_ready'").all(seed.nodeId)).toEqual([]);
  });

  it.each(["launch", "readiness"])("pod-aware exact resume cannot continue fresh context after a %s gate", async (gate) => {
    const seed = seedSession(); const orch = createOrchestrator();
    await orch.startNode(makeInput(seed, { startupActions: [makeIdentityAction()], includeDurableObligations: true }));
    const before = db.prepare("SELECT * FROM node_startup_context WHERE node_id=?").get(seed.nodeId);
    vi.mocked(tmux.sendText).mockClear();
    const adapter = mockAdapter(gate === "launch"
      ? { launchHarness: vi.fn(async () => ({ ok: false, recovery: "attention_required", error: "Hook review" })) }
      : { checkReady: vi.fn(async () => ({ ready: false, code: "hook_trust_gate", reason: "Hook review" })) });
    // RestoreOrchestrator's pod-aware exact-resume path contains replay via
    // empty files/actions, but uses isRestore:false to launch the native harness.
    const input = makeInput(seed, { adapter, isRestore: false, resumeToken: "native-original",
      resumeType: "claude_id", preserveStartupContext: true, allowFreshFallback: false });
    expect((await orch.startNode(input)).startupStatus).toBe("attention_required");
    expect(orch.canContinueStartup(seed.nodeId, seed.sessionId)).toBe(false);
    expect(createOrchestrator().canContinueStartup(seed.nodeId, seed.sessionId)).toBe(false);
    expect(db.prepare("SELECT * FROM node_startup_context WHERE node_id=?").get(seed.nodeId)).toEqual(before);
    expect(tmux.sendText).not.toHaveBeenCalled();
    const retry = await createOrchestrator().startNode({ ...input, adapter: mockAdapter() });
    expect(retry).toMatchObject({ ok: true, continuityOutcome: "resumed" });
    expect(tmux.sendText).not.toHaveBeenCalled();
  });

  it("does not mark pending or project when saved environment execution refuses the prelude", async () => {
    const seed=seedSession();
    sessionRegistry.updateStartupStatus(seed.sessionId,"ready");
    const preflight=vi.fn(async () => { throw new Error("saved execution preserved"); });
    const adapter=mockAdapter({runtime:"openshell-claude",environment:{} as RuntimeAdapter["environment"],preflightEnvironmentStartup:preflight});
    const input=makeInput(seed,{adapter});
    const result=await createOrchestrator().startNode(input);
    expect(result).toMatchObject({ok:false,startupStatus:"attention_required",errors:["saved execution preserved"]});
    expect(preflight).toHaveBeenCalledTimes(1); expect(adapter.project).not.toHaveBeenCalled(); expect(adapter.launchHarness).not.toHaveBeenCalled();
    expect(db.prepare("SELECT startup_status FROM sessions WHERE id=?").get(seed.sessionId)).toEqual({startup_status:"ready"});
  });

  // T1: fresh launch enters pending before startup delivery
  it("marks pending before delivery", async () => {
    const seed = seedSession();
    const adapter = mockAdapter();
    let statusDuringProject = "";
    (adapter.project as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      const row = db.prepare("SELECT startup_status FROM sessions WHERE id = ?").get(seed.sessionId) as { startup_status: string };
      statusDuringProject = row.startup_status;
      return { projected: [], skipped: [], failed: [] };
    });

    const orch = createOrchestrator();
    await orch.startNode(makeInput(seed, { adapter }));
    expect(statusDuringProject).toBe("pending");
  });

  // T2: successful startup transitions to ready
  it("successful startup transitions to ready", async () => {
    const seed = seedSession();
    const orch = createOrchestrator();
    const result = await orch.startNode(makeInput(seed));
    expect(result.ok).toBe(true);
    expect(result.startupStatus).toBe("ready");

    const row = db.prepare("SELECT startup_status, startup_completed_at FROM sessions WHERE id = ?").get(seed.sessionId) as { startup_status: string; startup_completed_at: string | null };
    expect(row.startup_status).toBe("ready");
    expect(row.startup_completed_at).not.toBeNull();
  });
  it.each(["codex_client_incompatible", "hook_trust_gate"])("does not mark ready when context delivery exposes %s", async (code) => {
    const seed = seedSession();
    let delivered = false;
    const adapter = mockAdapter({
      runtime: "codex",
      deliverStartup: vi.fn(async (files) => { if (files.some((file) => file.deliveryHint === "send_text")) delivered = true; return { delivered: files.length, failed: [] }; }),
      checkReady: vi.fn(async () => delivered
        ? { ready: false, code, reason: "The native runtime requires attention" }
        : { ready: true }),
    });
    const result = await createOrchestrator().startNode(makeInput(seed, { adapter,
      resolvedStartupFiles: [{ path: "role.md", absolutePath: "/tmp/role.md", ownerRoot: "/tmp",
        deliveryHint: "send_text", required: true, appliesOn: ["fresh_start"] }] }));
    expect(result).toMatchObject({ ok: false, startupStatus: "attention_required" });
    expect(db.prepare("SELECT startup_status FROM sessions WHERE id = ?").get(seed.sessionId)).toEqual({ startup_status: "attention_required" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM node_startup_context WHERE node_id = ?").get(seed.nodeId)).toEqual({ n: 1 });
  });

  it.each(["initial_identity", "restore_preload", "after_ready"])("reports a trust dialog after %s instead of startup ready", async (source) => {
    const seed = seedSession();
    let delivered = false;
    // Claude 2.1.220's observed trust panel, with the project path replaced.
    const trust = "Accessing workspace:\n/fixture/project\nQuick safety check: Is this a project you created or one you trust?\n❯ 1. Yes, I trust this folder\n  2. No, exit\nEnter to confirm · Esc to cancel";
    const t = mockTmux({ sendText: vi.fn(async () => { delivered = true; return { ok: true as const }; }),
      capturePaneContent: vi.fn(async () => trust) });
    const adapter = mockAdapter({ checkReady: vi.fn(async () => {
      const probe = assessNativeResumeProbe({ runtime: "claude-code", paneCommand: "claude",
        paneContent: delivered ? trust : "Claude Code v2.1.220\n❯ \n? for shortcuts" });
      return { ready: probe.status === "resumed", code: probe.code, reason: probe.detail };
    }) });
    const result = await createOrchestrator({ tmux: t, readFile: () => "Read the project instructions." }).startNode(makeInput(seed, {
      adapter, isRestore: source === "restore_preload",
      ...(source === "restore_preload" ? { resumeToken: "native-original", resumeType: "claude_id" } : {}),
      resolvedStartupFiles: source === "after_ready" ? [] : [{ path: "role.md", absolutePath: "/fixture/role.md",
        ownerRoot: "/fixture", deliveryHint: "send_text", required: true, appliesOn: ["fresh_start", "restore"] }],
      startupActions: [source === "initial_identity" ? makeIdentityAction() : makeAction({ type: "send_text", value: "Read the project instructions." })],
    }));
    // A fresh start's refused turn wasn't read, so its context stays pending for `rig seat continue`; a restore's doesn't.
    expect(result).toMatchObject({ ok: false, startupStatus: "attention_required",
      errors: source === "restore_preload" ? [expect.stringContaining("workspace trust approval")] : [
        expect.stringContaining("workspace trust approval"), expect.stringContaining("hasn't read its startup context"),
        expect.stringContaining("rig seat continue")] });
    expect(adapter.checkReady).toHaveBeenCalledTimes(2);
    expect(t.sendText).toHaveBeenCalledTimes(1);
    expect(t.sendKeys).toHaveBeenCalledTimes(1); // no extra Enter into the trust menu
    expect(t.killSession).not.toHaveBeenCalled();
    expect(db.prepare("SELECT startup_status FROM sessions WHERE id = ?").get(seed.sessionId)).toEqual({ startup_status: "attention_required" });
    expect(db.prepare("SELECT type FROM events WHERE node_id = ? AND type = 'node.startup_ready'").all(seed.nodeId)).toEqual([]);
  });

  it.each(["bundled", "file"])("keeps an unavailable post-%s observation unverified without failing startup", async (delivery) => {
    const seed = seedSession();
    const adapter = mockAdapter({ checkReady: vi.fn().mockResolvedValueOnce({ ready: true })
      .mockRejectedValueOnce(new Error("fixture capture unavailable")) });
    const result = await createOrchestrator({ readFile: () => "Read the project instructions." }).startNode(makeInput(seed, {
      adapter, resolvedStartupFiles: [{ path: "role.md", absolutePath: "/fixture/role.md", ownerRoot: "/fixture",
        deliveryHint: "send_text", required: true, appliesOn: ["fresh_start"] }],
      startupActions: delivery === "bundled" ? [makeIdentityAction()] : [],
    }));
    expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "unverified",
      reasons: ["Post-delivery runtime state is unverified: fixture capture unavailable"] } });
    expect(adapter.checkReady).toHaveBeenCalledTimes(2);
    const event = db.prepare("SELECT payload FROM events WHERE node_id = ? AND type = 'node.startup_ready'").get(seed.nodeId) as { payload: string };
    expect(JSON.parse(event.payload).submission).toMatchObject({ status: "unverified" });
    expect(tmux.killSession).not.toHaveBeenCalled();
  });

  describe("a startup turn the runtime refuses (an expired login)", () => {
    const files: ResolvedStartupFile[] = ["role.md", "a.md", "b.md"].map((path) => ({
      path, absolutePath: `/fixture/${path}`, ownerRoot: "/fixture", deliveryHint: "send_text" as const, required: true,
      appliesOn: ["fresh_start" as const, "restore" as const],
    }));
    const LOGIN: ReadinessResult = { ready: false, code: "login_required", reason: "Claude refused the request: Login expired · Please run /login" };
    const CONTINUE = "The seat hasn't read its startup context. Continuing delivers the whole startup again, the refused turn included.";
    // role.md fills the first input to its size budget, so a.md and b.md stay later startup inputs: a fresh start folds
    // every startup file that fits into its first input.
    const read = (path: string) => {
      if (path.endsWith("unreadable.md")) throw new Error("EACCES: permission denied");
      return nodePath.basename(path) === "role.md" ? `Contents of role.md\n${"r".repeat(COMMUNITY_FIRST_INPUT_BUDGET_BYTES)}` : `Contents of ${nodePath.basename(path)}`;
    };
    const sent = (typed: string[]) => typed.map((text) => text.match(/Contents of (\S+)/)?.[1] ?? text);
    // The adapter's own loop: read each file, send it through the orchestrator's checked send, and collect a required
    // file's error and go on (claude-code-adapter deliverStartup).
    const deliverStartup: RuntimeAdapter["deliverStartup"] = async (pending, _binding, send) => {
      const failed: Array<{ path: string; error: string }> = [];
      for (const file of pending) {
        try { await send?.(read(file.absolutePath)); } catch (err) { if (file.required) failed.push({ path: file.path, error: (err as Error).message }); }
      }
      return { delivered: pending.length - failed.length, failed };
    };
    function harness(readiness: (typed: string[]) => ReadinessResult, enterFails: (typed: string[]) => boolean = () => false) {
      const typed: string[] = [];
      const attempted: string[] = [];
      const t = mockTmux({ sendText: vi.fn(async (_session: string, text: string) => { typed.push(text); return { ok: true as const }; }),
        sendKeys: vi.fn(async () => {
          // A request's refusal follows its Enter attempt, not the earlier bracketed paste.
          attempted.push(typed.at(-1)!);
          return enterFails(typed) ? { ok: false as const, code: "unknown", message: "tmux: Enter failed" } : { ok: true as const };
        }) });
      const adapter = mockAdapter({ deliverStartup: vi.fn(deliverStartup), checkReady: vi.fn(async () => readiness(attempted)) });
      return { typed, orchestrator: createOrchestrator({ tmux: t, readFile: read }), adapter };
    }
    const errorsOf = (result: StartupResult) => result.ok ? [] : result.errors;
    const readyEvents = (nodeId: string) => db.prepare("SELECT count(*) AS n FROM events WHERE node_id = ? AND type = 'node.startup_ready'").get(nodeId);

    // Ordered no-model discriminator: real Claude readiness/classification and file delivery, fake terminal I/O.
    // The response rows/footer match the retained Claude 2.1.309 expired-login frame; no credential is involved.
    it.each([
      ["before_check", "fresh"], ["after_check", "fresh"], ["after_paste", "fresh"],
      ["healthy", "fresh"], ["stale", "fresh"], ["unavailable", "fresh"],
      ["after_paste", "resumed"], ["after_paste", "forked"],
    ] as const)(
      "a login refusal at %s on a %s start stops later submissions without replaying a staged input", async (arrival, continuity) => {
        const seed = seedSession();
        const typed: string[] = [];
        const submitted: string[] = [];
        const trace: string[] = [];
        let refusal = false;
        let injected = false;
        let composer = "";
        const frame = () => arrival === "unavailable" && submitted.length > 0 ? null
          : `${submitted.length ? "❯ First startup turn\n" : ""}${refusal || arrival === "stale"
            ? "● Login expired · Please run /login\n\n✻ Worked for 0s · done 7:22 PM\n" : ""}${arrival === "stale"
              ? "❯ A newer request\n● Ready to work.\n" : ""}────────────────────\n❯ ${composer}\n────────────────────\n⏵⏵ accept edits on (shift+tab to cycle)\n`;
        const t = mockTmux({
          getPaneCommand: vi.fn(async () => "claude"),
          capturePaneContent: vi.fn(async () => { trace.push(`capture:${refusal ? "refused" : "healthy"}:${composer ? "staged" : "clear"}`); return frame(); }),
          sendText: vi.fn(async (_session, text) => {
            typed.push(text); composer = text; trace.push(`paste:${typed.length}`);
            if (typed.length === 2 && arrival === "after_paste") { refusal = true; trace.push("refusal"); }
            return { ok: true as const };
          }),
          sendKeys: vi.fn(async () => {
            submitted.push(composer); composer = ""; trace.push(`enter:${submitted.length}`);
            if (submitted.length === 1 && arrival === "before_check") { refusal = true; trace.push("refusal"); }
            return { ok: true as const };
          }),
        });
        const real = new ClaudeCodeAdapter({ tmux: t, sleep: async () => {}, fsOps: {
          readFile: read, writeFile: () => {}, exists: () => false, mkdirp: () => {}, copyFile: () => {}, listFiles: () => [],
        } });
        const adapter = mockAdapter({
          deliverStartup: real.deliverStartup.bind(real),
          checkReady: vi.fn(async (binding) => {
            const result = await real.checkReady(binding); trace.push(`ready:${result.code ?? result.ready}`);
            if (submitted.length === 1 && !composer && !injected && arrival === "after_check") {
              injected = true; refusal = true; trace.push("refusal");
            }
            return result;
          }),
        });
        const orchestrator = createOrchestrator({ tmux: t, readFile: read });
        const result = await orchestrator.startNode(makeInput(seed, { adapter, resolvedStartupFiles: files, startupActions: [makeIdentityAction()],
          ...(continuity === "resumed" ? { isRestore: true, resumeToken: "existing-token" }
            : continuity === "forked" ? { forkSource: { kind: "native_id" as const, value: "parent-token" } } : {}),
        }));
        const blocked = ["before_check", "after_check", "after_paste"].includes(arrival);
        expect(sent(submitted), trace.join(" → ")).toEqual(blocked ? ["role.md"] : ["role.md", "a.md", "b.md"]);
        if (!blocked) { expect(result).toMatchObject({ ok: true, startupStatus: "ready" }); return; }
        expect(result).toMatchObject({ ok: false, startupStatus: "attention_required" });
        expect(readyEvents(seed.nodeId)).toEqual({ n: 0 });
        if (arrival === "before_check") {
          expect(sent(typed)).toEqual(["role.md"]);
          expect(errorsOf(result).join(" ")).toContain("2 later startup inputs weren't sent");
          expect(orchestrator.pendingStartupContext(seed.nodeId, seed.sessionId)).toMatchObject({ mode: "fresh" });
        } else {
          expect(sent(typed)).toEqual(["role.md", "a.md"]);
          expect(composer).toBe("Contents of a.md");
          expect(errorsOf(result).join(" ")).toContain("1 later startup input wasn't sent");
          const guidance = errorsOf(result).join(" ");
          expect(guidance).toContain("OpenRig pasted the next startup input in r01-impl but didn't press Enter");
          if (continuity === "fresh") {
            expect(guidance).toContain("rig seat launch 'r01-impl' --fresh --stop --reason");
            expect(guidance).not.toContain("this start was a restore");
          } else {
            expect(guidance).toContain("The seat's conversation is kept");
            expect(guidance).toContain("clear it or send it after signing in");
            expect(guidance).not.toContain("--fresh");
          }
          expect(errorsOf(result).join(" ")).not.toContain("Continuing delivers the whole startup again");
          expect(getLatestStartupFailedEvent(db, seed.nodeId, seed.sessionId)).not.toHaveProperty("signinContinuation");
          expect(orchestrator.pendingStartupContext(seed.nodeId, seed.sessionId)).toBeNull();
          expect(isRecoverableStartupFailure(db, seed.nodeId, seed.sessionId)).toBe(false);
        }
      });

    it("sends nothing more, holds the rest as owed, and a continuation delivers the whole startup in order after sign-in", async () => {
      const seed = seedSession();
      let loggedIn = false;
      const { typed, orchestrator, adapter } = harness((t) => t.length > 0 && !loggedIn ? LOGIN : { ready: true });
      const failed = await orchestrator.startNode(makeInput(seed, { adapter, resolvedStartupFiles: files, startupActions: [makeIdentityAction()] }));

      expect(sent(typed)).toEqual(["role.md"]); // only the refused first turn (identity + role.md)
      expect(failed).toMatchObject({ ok: false, startupStatus: "attention_required" });
      expect(errorsOf(failed)).toEqual([LOGIN.reason, `2 later startup inputs weren't sent. ${CONTINUE}`,
        "After resolving it in r01-impl, run: rig seat continue 'r01-impl'"]);
      expect(orchestrator.pendingStartupContext(seed.nodeId, seed.sessionId)).toMatchObject({ mode: "fresh" });
      expect(getLatestStartupFailedEvent(db, seed.nodeId, seed.sessionId)).not.toHaveProperty("notContinuable");
      expect(readyEvents(seed.nodeId)).toEqual({ n: 0 });

      loggedIn = true;
      typed.length = 0;
      const continued = await orchestrator.startNode(makeInput(seed, { adapter, resolvedStartupFiles: files,
        startupActions: [makeIdentityAction()], skipHarnessLaunch: true, continueFreshStartup: true }));
      expect(continued).toMatchObject({ ok: true, startupStatus: "ready" });
      expect(sent(typed)).toEqual(["role.md", "a.md", "b.md"]);
    });

    it("doesn't offer continuing once a one-shot action ran, names the fresh launch, and is never marked ready later", async () => {
      const seed = seedSession();
      const { typed, orchestrator, adapter } = harness((t) => t.includes("/setup-once") ? LOGIN : { ready: true });
      const result = await orchestrator.startNode(makeInput(seed, { adapter, resolvedStartupFiles: files, startupActions: [
        makeIdentityAction(),
        makeAction({ value: "/setup-once", idempotent: false, phase: "after_files", appliesOn: ["fresh_start"] }),
        makeAction({ value: "/later", phase: "after_ready", appliesOn: ["fresh_start"] }),
      ] }));

      expect(sent(typed)).toEqual(["role.md", "a.md", "b.md", "/setup-once"]);
      expect(result).toMatchObject({ ok: false, startupStatus: "attention_required" });
      expect(errorsOf(result)).toEqual([LOGIN.reason, "1 later startup input wasn't sent. The seat hasn't read all of its startup context, "
        + "and continuing isn't offered: a one-shot startup action already ran and must not run twice. "
        + "To deliver it, launch the seat fresh: rig seat launch 'r01-impl' --fresh --stop --reason \"<why>\"."]);
      expect(orchestrator.pendingStartupContext(seed.nodeId, seed.sessionId)).toBeNull();
      // Why not, for a reader that shows the choice (node inventory's startupContinuableReason).
      expect(getLatestStartupFailedEvent(db, seed.nodeId, seed.sessionId)?.notContinuable).toBe("a one-shot startup action already ran and must not run twice");
      expect(getLatestStartupFailedEvent(db, seed.nodeId, seed.sessionId)).not.toHaveProperty("signinContinuation");
      expect(isRecoverableStartupFailure(db, seed.nodeId, seed.sessionId)).toBe(false); // a later reconcile can't mark it ready
      expect(readyEvents(seed.nodeId)).toEqual({ n: 0 });
    });

    it("counts a one-shot whose text was typed but whose Enter failed, so continuing isn't offered", async () => {
      const seed = seedSession();
      const lastIsSetup = (t: string[]) => t.at(-1) === "/setup-once";
      const { typed, orchestrator, adapter } = harness((t) => t.includes("/setup-once") ? LOGIN : { ready: true }, lastIsSetup);
      const result = await orchestrator.startNode(makeInput(seed, { adapter, resolvedStartupFiles: files, startupActions: [
        makeIdentityAction(),
        makeAction({ value: "/setup-once", idempotent: false, phase: "after_files", appliesOn: ["fresh_start"] }),
        makeAction({ value: "/later", phase: "after_files", appliesOn: ["fresh_start"] }),
      ] }));

      expect(sent(typed)).toEqual(["role.md", "a.md", "b.md", "/setup-once"]);
      expect(result).toMatchObject({ ok: false, startupStatus: "attention_required" });
      expect(errorsOf(result)).toEqual([LOGIN.reason, "Action failed (slash_command): tmux: Enter failed",
        expect.stringMatching(/^1 later startup input wasn't sent\. .*a one-shot startup action already ran and must not run twice/)]);
      expect(orchestrator.pendingStartupContext(seed.nodeId, seed.sessionId)).toBeNull();
      expect(isRecoverableStartupFailure(db, seed.nodeId, seed.sessionId)).toBe(false);
    });

    it("keeps a resumed conversation and never tells it to relaunch blank", async () => {
      const seed = seedSession();
      const { typed, orchestrator, adapter } = harness((t) => t.length > 0 ? LOGIN : { ready: true });
      const result = await orchestrator.startNode(makeInput(seed, { adapter, isRestore: true, resumeToken: "existing-token",
        resolvedStartupFiles: files.slice(0, 2) }));

      expect(sent(typed)).toEqual(["role.md"]);
      expect(result).toMatchObject({ ok: false, startupStatus: "attention_required" });
      expect(errorsOf(result)).toEqual([LOGIN.reason,
        "1 later startup input wasn't sent. The seat's conversation is kept, but it hasn't read that input; continuing isn't offered for a resumed start."]);
      expect(errorsOf(result).join("\n")).not.toContain("--fresh");
      expect(orchestrator.pendingStartupContext(seed.nodeId, seed.sessionId)).toBeNull();
      expect(getLatestStartupFailedEvent(db, seed.nodeId, seed.sessionId)?.notContinuable).toBe("continuing isn't offered for a resumed start");
      expect(isRecoverableStartupFailure(db, seed.nodeId, seed.sessionId)).toBe(false);
    });

    it("keeps the hold when a later file can't be read, listing that error beside it", async () => {
      const seed = seedSession();
      const withUnreadable = [files[0]!, files[1]!, { ...files[2]!, path: "unreadable.md", absolutePath: "/fixture/unreadable.md" }];
      const { typed, orchestrator, adapter } = harness((t) => t.length > 0 ? LOGIN : { ready: true });
      const result = await orchestrator.startNode(makeInput(seed, { adapter, resolvedStartupFiles: withUnreadable, startupActions: [makeIdentityAction()] }));

      expect(sent(typed)).toEqual(["role.md"]);
      expect(result).toMatchObject({ ok: false, startupStatus: "attention_required" });
      expect(errorsOf(result)).toEqual([LOGIN.reason, "Post-launch file delivery failed: unreadable.md: EACCES: permission denied",
        `1 later startup input wasn't sent. ${CONTINUE}`, "After resolving it in r01-impl, run: rig seat continue 'r01-impl'"]);
      expect(orchestrator.pendingStartupContext(seed.nodeId, seed.sessionId)).toMatchObject({ mode: "fresh" });
    });

    it("holds a refused only turn too, and continuing delivers it after sign-in", async () => {
      const seed = seedSession();
      let loggedIn = false;
      const { typed, orchestrator, adapter } = harness((t) => t.length > 0 && !loggedIn ? LOGIN : { ready: true });
      const failed = await orchestrator.startNode(makeInput(seed, { adapter, startupActions: [makeIdentityAction()] }));

      expect(typed).toHaveLength(1);
      expect(failed).toMatchObject({ ok: false, startupStatus: "attention_required" });
      expect(errorsOf(failed)).toEqual([LOGIN.reason, CONTINUE, "After resolving it in r01-impl, run: rig seat continue 'r01-impl'"]);
      expect(orchestrator.pendingStartupContext(seed.nodeId, seed.sessionId)).toMatchObject({ mode: "fresh" });

      loggedIn = true;
      typed.length = 0;
      const continued = await orchestrator.startNode(makeInput(seed, { adapter, startupActions: [makeIdentityAction()],
        skipHarnessLaunch: true, continueFreshStartup: true }));
      expect(continued).toMatchObject({ ok: true, startupStatus: "ready" });
      expect(typed).toHaveLength(1);
      expect(typed[0]).toContain("OpenRig session identity:");
    });

    it.each([
      ["ready", (): ReadinessResult => ({ ready: true })],
      ["not ready with no attention code", (): ReadinessResult => ({ ready: false, code: "awaiting_runtime", reason: "still drawing" })],
      ["unreadable", (): ReadinessResult => { throw new Error("capture failed"); }],
    ])("sends everything as before when the read between sends is %s", async (_label, between) => {
      const seed = seedSession();
      const { typed, orchestrator, adapter } = harness((t) => t.length > 0 ? between() : { ready: true });
      const result = await orchestrator.startNode(makeInput(seed, { adapter, resolvedStartupFiles: files, startupActions: [makeIdentityAction()] }));
      expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
      expect(sent(typed)).toEqual(["role.md", "a.md", "b.md"]);
      expect(orchestrator.pendingStartupContext(seed.nodeId, seed.sessionId)).toBeNull();
    });
  });

  it("records the exact adapter-returned launch effect only after successful managed launch", async () => {
    const seed = seedSession();
    const appliedLaunch = observeClaudePermission("--permission-mode acceptEdits");
    const adapter = mockAdapter({ launchHarness: vi.fn(async () => ({ ok: true, appliedLaunch })) });
    const result = await createOrchestrator().startNode(makeInput(seed, { adapter }));
    expect(result.ok).toBe(true);
    expect(new AppliedLaunchObservationStore(db).readCurrent(seed.nodeId)).toMatchObject(appliedLaunch);
  });

  it.each(["trust_gate", "returned_to_shell"] as const)("records a successful launch's status line decision only for readiness attention: %s", async code => {
    const seed = seedSession();
    const generation = sessionRegistry.currentOccupantTenure(seed.nodeId)!.generationUuid;
    const appliedLaunch = { ...observeClaudePermission("--permission-mode acceptEdits"),
      statusLineDecision: { decision: "kept_custom", layer: "local", collectorAdded: false } as const };
    const adapter = mockAdapter({
      launchHarness: vi.fn(async () => ({ ok: true, appliedLaunch })),
      checkReady: vi.fn(async () => ({ ready: false, code, reason: "fixture readiness failure" })),
    });
    const result = await createOrchestrator().startNode(makeInput(seed, { adapter, readinessTimeoutMs: 0 }));
    expect(result).toMatchObject({ ok: false, startupStatus: code === "trust_gate" ? "attention_required" : "failed" });
    const observation = new AppliedLaunchObservationStore(db).readCurrent(seed.nodeId);
    if (code === "trust_gate") {
      expect(observation).toMatchObject({ ...appliedLaunch, generationUuid: generation });
    } else {
      expect(observation).toBeNull();
    }
  });

  it("binds a delayed launch observation to the generation that actually launched", async () => {
    const seed = seedSession();
    const launchedGeneration = sessionRegistry.currentOccupantTenure(seed.nodeId)!.generationUuid;
    let releaseLaunch!: () => void;
    const launchGate = new Promise<void>((resolve) => { releaseLaunch = resolve; });
    const adapter = mockAdapter({
      launchHarness: vi.fn(async () => {
        await launchGate;
        return { ok: true as const, appliedLaunch: observeClaudePermission("--permission-mode acceptEdits") };
      }),
    });

    const pending = createOrchestrator().startNode(makeInput(seed, { adapter }));
    await vi.waitFor(() => expect(adapter.launchHarness).toHaveBeenCalledTimes(1));
    sessionRegistry.mintOccupantTenure(seed.nodeId, "handover");
    releaseLaunch();
    expect((await pending).ok).toBe(true);

    expect(new AppliedLaunchObservationStore(db).readCurrent(seed.nodeId)).toBeNull();
    expect(db.prepare("SELECT generation_uuid FROM applied_launch_observations").get()).toEqual({
      generation_uuid: launchedGeneration,
    });
  });

  it("never resurrects an invalidated generation when delayed readiness completes", async () => {
    const seed = seedSession();
    const generation = sessionRegistry.currentOccupantTenure(seed.nodeId)!.generationUuid;
    let releaseReady!: () => void;
    const readyGate = new Promise<void>((resolve) => { releaseReady = resolve; });
    const adapter = mockAdapter({
      launchHarness: vi.fn(async () => ({ ok: true as const, appliedLaunch: observeClaudePermission("--permission-mode acceptEdits") })),
      checkReady: vi.fn(async () => {
        await readyGate;
        return { ready: true as const };
      }),
    });

    const pending = createOrchestrator().startNode(makeInput(seed, { adapter }));
    await vi.waitFor(() => expect(adapter.checkReady).toHaveBeenCalledTimes(1));
    expect(new AppliedLaunchObservationStore(db).invalidateGeneration(generation)).toBe(true);
    releaseReady();
    expect((await pending).ok).toBe(true);

    expect(new AppliedLaunchObservationStore(db).readCurrent(seed.nodeId)).toBeNull();
    expect(db.prepare("SELECT COUNT(*) AS n FROM applied_launch_observations WHERE generation_uuid = ?").get(generation)).toEqual({ n: 0 });
  });

  it("does not record an attempted effect when the managed launch fails", async () => {
    const seed = seedSession();
    const adapter = mockAdapter({ launchHarness: vi.fn(async () => ({ ok: false, error: "provider refused" })) });
    const result = await createOrchestrator().startNode(makeInput(seed, { adapter }));
    expect(result.ok).toBe(false);
    expect(new AppliedLaunchObservationStore(db).readCurrent(seed.nodeId)).toBeNull();
  });

  it("keeps a successful provider launch successful when observation persistence is unavailable", async () => {
    const seed = seedSession();
    db.exec("DROP TABLE applied_launch_observations");
    const adapter = mockAdapter({
      launchHarness: vi.fn(async () => ({ ok: true, appliedLaunch: observeClaudePermission("--permission-mode acceptEdits") })),
    });
    const result = await createOrchestrator().startNode(makeInput(seed, { adapter }));
    expect(result.ok).toBe(true);
    expect(result.startupStatus).toBe("ready");
  });

  // T3: delivery failure transitions to failed
  it("delivery failure transitions to failed", async () => {
    const seed = seedSession();
    const adapter = mockAdapter({
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [{ path: "startup.md", error: "disk full" }] })),
    });
    const orch = createOrchestrator();
    const result = await orch.startNode(makeInput(seed, {
      adapter,
      resolvedStartupFiles: [{ path: "startup.md", absolutePath: "/tmp/startup.md", ownerRoot: "/tmp", deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start", "restore"] }],
    }));
    expect(result.ok).toBe(false);
    expect(result.startupStatus).toBe("failed");

    const row = db.prepare("SELECT startup_status FROM sessions WHERE id = ?").get(seed.sessionId) as { startup_status: string };
    expect(row.startup_status).toBe("failed");
  });

  // T4: action failure transitions to failed
  it("action failure transitions to failed", async () => {
    const seed = seedSession();
    const failTmux = mockTmux({ sendText: vi.fn(async () => ({ ok: false as const, message: "session gone" })) });
    const orch = createOrchestrator({ tmux: failTmux });
    const actions: StartupAction[] = [makeAction({ phase: "after_ready" })];
    const result = await orch.startNode(makeInput(seed, { startupActions: actions }));
    expect(result.ok).toBe(false);
    expect(result.startupStatus).toBe("failed");
  });

  // T5: new startup sequence: project → pre-launch deliver → launchHarness → checkReady → post-launch deliver → after_files → after_ready
  it("startup sequence: pre-launch deliver before launchHarness; after_files after post-launch; after_ready last", async () => {
    const seed = seedSession();
    const callOrder: string[] = [];

    const adapter = mockAdapter({
      project: vi.fn(async () => { callOrder.push("project"); return { projected: [], skipped: [], failed: [] }; }),
      deliverStartup: vi.fn(async () => { callOrder.push("deliver"); return { delivered: 1, failed: [] }; }),
      launchHarness: vi.fn(async () => { callOrder.push("launchHarness"); return { ok: true }; }),
      checkReady: vi.fn(async () => { callOrder.push("checkReady"); return { ready: true }; }),
    });

    const t = mockTmux({
      sendText: vi.fn(async (target: string, text: string) => {
        callOrder.push(`action:${text}`);
        return { ok: true as const };
      }),
    });

    const orch = createOrchestrator({ tmux: t });
    const actions: StartupAction[] = [
      makeAction({ phase: "after_files", value: "/after-files-cmd" }),
      makeAction({ phase: "after_ready", value: "/after-ready-cmd" }),
    ];
    const files = [
      { path: "culture.md", absolutePath: "/tmp/culture.md", ownerRoot: "/tmp", deliveryHint: "guidance_merge" as const, required: true, appliesOn: ["fresh_start" as const, "restore" as const] },
      { path: "priming.txt", absolutePath: "/tmp/priming.txt", ownerRoot: "/tmp", deliveryHint: "send_text" as const, required: false, appliesOn: ["fresh_start" as const] },
    ];
    await orch.startNode(makeInput(seed, { adapter, startupActions: actions, resolvedStartupFiles: files }));

    const projectIdx = callOrder.indexOf("project");
    const launchIdx = callOrder.indexOf("launchHarness");
    const checkReadyIdx = callOrder.indexOf("checkReady");
    const afterFilesIdx = callOrder.indexOf("action:/after-files-cmd");
    const afterReadyIdx = callOrder.indexOf("action:/after-ready-cmd");

    // deliver is called twice (pre-launch + post-launch), but we verify order via launchHarness position
    expect(launchIdx).toBeGreaterThan(projectIdx);
    expect(checkReadyIdx).toBeGreaterThan(launchIdx);
    expect(afterFilesIdx).toBeGreaterThan(checkReadyIdx);
    expect(afterReadyIdx).toBeGreaterThan(afterFilesIdx);
  });

  // Slice 51-01 stub-runtime — TEST-ONLY RED (undisputed mechanical FACT 3): the REAL StubRuntimeAdapter,
  // driven through the REAL StartupOrchestrator, must ride the ordered sequence project → pre-launch
  // deliver → launchHarness → checkReady → post-launch deliver and reach `ready`. Dynamic import keeps
  // this file's other tests green; RED now because the adapter module is absent. Fully executable after
  // the import: a BARE `StubRuntimeAdapter` export fails (methods absent/wrong ⇒ startNode never reaches
  // ready and deliver is not invoked twice). A send_text-hinted file forces the post-launch phase.
  // Requires the stub's hermetic testability (a determinism/hermetic design property of the shape).
  // Encodes NO disputed hook/usage_limit/compaction/packaging surface. Construction deps are
  // provisional-to-design, finalized when the adapter ships (post fresh Guard CLEAR).
  it("FACT3: real stub adapter rides ordered project→pre-deliver→launch→ready→post-deliver to ready", async () => {
    const { StubRuntimeAdapter } = await import("../src/adapters/stub-runtime-adapter.js") as { StubRuntimeAdapter: new (deps: unknown) => RuntimeAdapter }; // RED now: module absent
    const seed = seedSession();
    const t = mockTmux();
    const adapter = new StubRuntimeAdapter({ tmux: t, runtime: "stub" });
    const projectSpy = vi.spyOn(adapter, "project");
    const deliverSpy = vi.spyOn(adapter, "deliverStartup");
    const launchSpy = vi.spyOn(adapter, "launchHarness");
    const readySpy = vi.spyOn(adapter, "checkReady");
    const files = [
      { path: "priming.txt", absolutePath: "/tmp/priming.txt", ownerRoot: "/tmp", deliveryHint: "send_text" as const, required: false, appliesOn: ["fresh_start" as const] },
    ];
    const result = await createOrchestrator({ tmux: t }).startNode(makeInput(seed, { adapter, resolvedStartupFiles: files }));
    expect(result.startupStatus, "the real stub must reach ready through the real orchestrator").toBe("ready");
    expect(deliverSpy, "deliverStartup must run on BOTH sides of launch").toHaveBeenCalledTimes(2);
    const pIdx = projectSpy.mock.invocationCallOrder[0]!;
    const preDeliver = deliverSpy.mock.invocationCallOrder[0]!;
    const lIdx = launchSpy.mock.invocationCallOrder[0]!;
    const rIdx = readySpy.mock.invocationCallOrder[0]!;
    const postDeliver = deliverSpy.mock.invocationCallOrder[1]!;
    expect(pIdx).toBeLessThan(preDeliver);
    expect(preDeliver).toBeLessThan(lIdx);
    expect(lIdx).toBeLessThan(rIdx);
    expect(rIdx).toBeLessThan(postDeliver);
  });

  // T6: non-idempotent restore action is skipped
  it("non-idempotent action skipped on restore", async () => {
    const seed = seedSession();
    const orch = createOrchestrator();
    const actions: StartupAction[] = [
      makeAction({ value: "/setup-once", idempotent: false, appliesOn: ["fresh_start"] }),
    ];
    const result = await orch.startNode(makeInput(seed, { startupActions: actions, isRestore: true }));
    expect(result.ok).toBe(true);
    // Neither an inapplicable action nor an unselected proof is sent.
    const calls = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1]);
    expect(calls).toEqual([]);
  });

  // T7: idempotent restore action replays safely
  it("idempotent action replays on restore", async () => {
    const seed = seedSession();
    const orch = createOrchestrator();
    const actions: StartupAction[] = [
      makeAction({ value: "/rename impl", idempotent: true, appliesOn: ["fresh_start", "restore"] }),
    ];
    const result = await orch.startNode(makeInput(seed, { startupActions: actions, isRestore: true }));
    expect(result.ok).toBe(true);
    expect(tmux.sendText).toHaveBeenCalledWith("r01-impl", "/rename impl");
  });

  it("submits startup actions after sending text", async () => {
    const seed = seedSession();
    const orch = createOrchestrator();
    const actions: StartupAction[] = [makeAction({ value: "/rename impl" })];

    const result = await orch.startNode(makeInput(seed, { startupActions: actions }));

    expect(result.ok).toBe(true);
    expect(tmux.sendText).toHaveBeenCalledWith("r01-impl", "/rename impl");
    expect(tmux.sendKeys).toHaveBeenCalledWith("r01-impl", ["Enter"]);
  });

  it("does not persist passed-at-launch after a confirmed pre-input failure", async () => {
    const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "first-input-stage-"));
    try {
      nodeFs.writeFileSync(nodePath.join(dir, "synth.yaml"),
        `format: 1\nname: synth\nmaintainer: Example\nfirst_input: true\ncommand: /bin/true ${"x".repeat(600)}\n`);
      const exec = vi.fn(async () => "");
      const transport = new TmuxAdapter(exec, { tmpName: () => "/fixture/stage.txt", bufferName: () => "fixture",
        writeFile: async () => { throw Object.assign(new Error("fixture write denied"), { code: "EACCES" }); }, unlink: async () => {} });
      const adapter = new CommunityHarnessRuntimeAdapter("synth", { tmux: transport, presetsDir: () => dir,
        launchResultRoot: () => nodePath.join(dir, "state", "launch-results") });
      const seed = seedSession();
      const result = await createOrchestrator().startNode(makeInput(seed, { adapter, startupActions: [makeIdentityAction()] }));
      expect(result.ok).toBe(false);
      expect(exec).not.toHaveBeenCalled();
      expect(db.prepare("SELECT payload FROM events WHERE node_id=? AND type='node.startup_first_input_passed'").all(seed.nodeId)).toHaveLength(0);
      expect(JSON.stringify(result)).not.toContain("passed at launch");
    } finally { nodeFs.rmSync(dir, { recursive: true, force: true }); }
  });

  it.each([[true, "vendor/model", true, 1], [false, "vendor/model", true, 0], [true, undefined, true, 0], [true, "vendor/model", false, 0]])("records a model passed at launch only when the preset opts in (%s), the seat declares one (%s) and the send is confirmed (%s)", async (opted, model, sent, records) => {
    const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "model-input-"));
    try {
      nodeFs.writeFileSync(nodePath.join(dir, "synth.yaml"), `format: 1\nname: synth\ncommand: synth\nmaintainer: Example\n${opted ? "passes_model: true\n" : ""}`);
      const seed = seedSession();
      db.prepare("UPDATE nodes SET runtime='synth' WHERE id=?").run(seed.nodeId);
      const adapter = new CommunityHarnessRuntimeAdapter("synth", { presetsDir: () => dir,
        launchResultRoot: () => nodePath.join(dir, "state", "launch-results"),
        tmux: { hasSession: async () => true, getPaneCommand: async () => "node",
          sendShellCommand: vi.fn(async (_session: string, _command: string, beforeInput?: () => void) => {
            beforeInput?.();
            return sent ? { ok: true as const } : { ok: false as const, message: "typed, then the pane went away" };
          }) } });
      const result = await createOrchestrator().startNode(makeInput(seed, { adapter, binding: { ...makeBinding(), ...(model ? { model } : {}) } }));
      expect(result.ok).toBe(sent);
      const rows = db.prepare("SELECT payload FROM events WHERE node_id=? AND type='node.startup_model_passed'").all(seed.nodeId) as { payload: string }[];
      expect(rows).toHaveLength(records);
      if (records) expect(JSON.parse(rows[0]!.payload)).toMatchObject({ model, resume: false });
    } finally { nodeFs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("delivers contained identity, role and actions without host input when the viewer exits after readiness", async () => {
    const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "contained-startup-race-"));
    try {
      const marker = nodePath.join(dir, "host-executed");
      const seed = seedSession(); db.prepare("UPDATE nodes SET runtime='openshell-claude' WHERE id=?").run(seed.nodeId);
      let passed: string | undefined; let viewerExited = false;
      const contained = { platform: { forNode: () => ({ guestRoot: "/sandbox/openrig" }) }, preflight: async () => {}, project: async () => ({ projected: [], skipped: [], failed: [] }),
        deliverStartup: async () => ({ delivered: 1, failed: [] }),
        launch: async (_binding: unknown, opts: { firstInputText?: string }) => { passed = opts.firstInputText;
          return { ok: true, ...(passed ? { firstInput: { path: "/guest/control/first-input.txt", submission: "unconfirmed" } } : {}) }; },
        checkReady: async () => { viewerExited = true; return { ready: true }; } };
      const adapter = new CommunityHarnessRuntimeAdapter("openshell-claude", { environmentStartup: contained as never,
        tmux: { hasSession: async () => true, getPaneCommand: async () => { viewerExited = true; return "node"; }, sendShellCommand: async () => ({ ok: true }) } });
      vi.mocked(tmux.sendText).mockImplementation(async (_target, text) => {
        if (viewerExited) { try { execFileSync("/bin/sh", ["-c", text], { stdio: "ignore" }); } catch {} }
        return { ok: true };
      });
      const role: ResolvedStartupFile = { path: "role.md", absolutePath: "/role.md", ownerRoot: "/", deliveryHint: "send_text", required: true, appliesOn: ["fresh_start"] };
      const result = await createOrchestrator({ readFile: () => `Selected role\ntouch '${marker}'` }).startNode(makeInput(seed, { adapter,
        resolvedStartupFiles: [role], startupActions: [makeIdentityAction(), makeAction({ type: "send_text", value: "selected after-ready instruction" })] }));
      expect(nodeFs.existsSync(marker)).toBe(false);
      expect(tmux.sendText).not.toHaveBeenCalled(); expect(tmux.sendKeys).not.toHaveBeenCalled();
      expect(passed).toContain("OpenRig-generated identity context");
      expect(passed).toContain("role.md"); expect(passed).toContain("selected after-ready instruction");
      expect(result.ok).toBe(true);
    } finally { nodeFs.rmSync(dir, { recursive: true, force: true }); }
  });

  it.each([[false, false, false], [true, false, false], [true, true, false], [true, false, true]])("passes the composed first input at launch (%s), assistance (%s), uncertain launch (%s)", async (firstInput, assisted, uncertain) => {
    const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "first-input-"));
    try {
      nodeFs.writeFileSync(nodePath.join(dir, "synth.yaml"),
        `format: 1\nname: synth\ncommand: synth\nmaintainer: Example\nnames_conversation: true\n${firstInput ? "first_input: true\n" : ""}startup_assisted: ${assisted}\n`);
      const seed = seedSession();
      db.prepare("UPDATE nodes SET runtime='synth' WHERE id=?").run(seed.nodeId);
      let path: string | undefined;
      let content: string | undefined;
      const shell = vi.fn(async (_session: string, command: string, beforeInput?: () => void) => {
        beforeInput?.();
        path = /OPENRIG_FIRST_INPUT='([^']+)'/.exec(command)?.[1];
        if (path) {
          content = nodeFs.readFileSync(path, "utf8");
          expect(nodeFs.statSync(path).mode & 0o777).toBe(0o600);
          expect(command).not.toContain("first role");
        }
        if (uncertain) throw new Error("fixture uncertain launch");
        return { ok: true as const };
      });
      const adapter = new CommunityHarnessRuntimeAdapter("synth", { presetsDir: () => dir,
        launchResultRoot: () => nodePath.join(dir, "state", "launch-results"),
        tmux: { hasSession: async () => true, getPaneCommand: async () => "node", sendShellCommand: shell } });
      const delivery = vi.spyOn(adapter, "deliverStartup");
      // second.txt has no explicit hint (auto resolves to send_text); empty.md reads empty and stays out of the folded input.
      const files: ResolvedStartupFile[] = [["first.md", "send_text"], ["second.txt", "auto"], ["empty.md", "send_text"]].map(([name, deliveryHint]) => ({
        path: name!, absolutePath: `/${name}`, ownerRoot: "/", deliveryHint: deliveryHint as ResolvedStartupFile["deliveryHint"],
        required: true, appliesOn: ["fresh_start"] }));
      const contents: Record<string, string> = { "/first.md": "first role\n'quoted' $literal\n", "/second.txt": "second role", "/empty.md": "" };
      const orchestrator = createOrchestrator({ readFile: path => contents[path] ?? "" });
      const result = await orchestrator.startNode(makeInput(seed, { adapter, includeDurableObligations: true, resolvedStartupFiles: files,
          startupActions: [makeAction({ type: "startup_proof", value: "authenticated" }), makeIdentityAction(), makeAction({ value: "later action" })] }));
      expect(result.ok).toBe(!assisted && !uncertain);
      if (firstInput && (assisted || uncertain)) expect(orchestrator.canContinueStartup(seed.nodeId, seed.sessionId)).toBe(false);
      const typed = vi.mocked(tmux.sendText).mock.calls.map(call => call[1]);
      const first = firstInput ? content : typed[0];
      expect(first).toContain("OpenRig-generated identity context");
      expect(first).toContain("first role\n'quoted' $literal\n");
      // A first input carries every send_text file in order, launched with it or typed; empty.md is typed after it.
      expect(first!.indexOf("first role")).toBeLessThan(first!.indexOf("second role"));
      expect(first).toContain("read durable obligations with rig queue list");
      expect(first).toContain("startup orientation challenge");
      expect(typed).toHaveLength(uncertain ? 0 : firstInput ? 1 : 2);
      if (!uncertain) {
        expect(typed.at(-1)).toBe("later action");
        expect(delivery.mock.calls.flatMap(([files]) => files.map(file => file.path))).toEqual(["empty.md"]);
      }
      const records = db.prepare("SELECT payload FROM events WHERE node_id=? AND type='node.startup_first_input_passed'").all(seed.nodeId) as { payload: string }[];
      expect(records).toHaveLength(firstInput ? 1 : 0);
      if (firstInput) expect(JSON.parse(records[0]!.payload)).toMatchObject({ path, submission: "unconfirmed" });
      else expect(path).toBeUndefined();
    } finally { nodeFs.rmSync(dir, { recursive: true, force: true }); }
  });

  describe("#5975 rig culture in a community first input", () => {
    async function launchCulture(opts: { names?: string[]; contents?: Record<string, string | undefined>; firstInput?: boolean; resume?: boolean; restore?: boolean; rebuild?: boolean; realBuilder?: boolean; unmarked?: boolean; reload?: boolean } = {}) {
      const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "culture-first-input-"));
      try {
        nodeFs.writeFileSync(nodePath.join(dir, "synth.yaml"), `format: 1\nname: synth\ncommand: synth\nmaintainer: Example\nnames_conversation: true\nresume: true\n${opts.firstInput === false ? "" : "first_input: true\n"}startup_assisted: false\n`);
        const seed = seedSession();
        db.prepare("UPDATE nodes SET runtime='synth' WHERE id=?").run(seed.nodeId);
        rigRepo.setRigStartupLayers(seed.rigId, { root: "/", cultureFile: "culture.md" });
        let content: string | undefined;
        const adapter = new CommunityHarnessRuntimeAdapter("synth", { presetsDir: () => dir,
          launchResultRoot: () => nodePath.join(dir, "state", "launch-results"),
          tmux: { hasSession: async () => true, getPaneCommand: async () => "node", sendShellCommand: async (_session, command, beforeInput) => {
            beforeInput?.();
            const path = /OPENRIG_FIRST_INPUT='([^']+)'/.exec(command)?.[1];
            if (path) content = nodeFs.readFileSync(path, "utf8");
            return { ok: true as const };
          } } });
        const delivery = vi.spyOn(adapter, "deliverStartup");
        const texts: Record<string, string | undefined> = { "/culture.md": "CULTURE_SENTINEL", "/agent.md": "AGENT_SENTINEL", "/profile.md": "PROFILE_SENTINEL",
          "/rig.md": "RIG_SENTINEL", "/pod.md": "POD_SENTINEL", "/member.md": "MEMBER_SENTINEL", "/repeat.md": "REPEAT_SENTINEL", ...opts.contents };
        const names = opts.names ?? ["culture.md"];
        let files: ResolvedStartupFile[] = names.map((name, index) => ({ path: name, absolutePath: `/${name}`, ownerRoot: "/",
          ...(!opts.unmarked && name === "culture.md" ? { origin: index === names.indexOf("culture.md") ? "rig_culture" as const : "member" as const } : {}),
          deliveryHint: !opts.unmarked && name === "culture.md" && index === names.indexOf("culture.md") ? "guidance_merge" : "send_text", required: true, appliesOn: ["fresh_start", "restore"] }));
        const orchestrator = createOrchestrator({ readFile: path => {
          const text = texts[path as keyof typeof texts];
          if (text === undefined) throw new Error("fixture unreadable");
          return text;
        } });
        if (opts.realBuilder) {
          const [agentRoot, profileRoot, rigRoot, memberRoot] = ["agent", "profile", "rig", "member"].map(name => nodePath.join(dir, name));
          const culture = nodePath.join(rigRoot!, "culture.md");
          Object.assign(texts, { [culture]: "CULTURE_SENTINEL", [nodePath.join(agentRoot!, "role.md")]: "ROLE_SENTINEL",
            [nodePath.join(profileRoot!, "profile.md")]: "PROFILE_SENTINEL", [nodePath.join(rigRoot!, "rig.md")]: "RIG_SENTINEL",
            [nodePath.join(memberRoot!, "member.md")]: "MEMBER_SENTINEL" });
          const readFile = (path: string) => {
            const text = texts[path];
            if (text === undefined) throw new Error(`fixture unreadable: ${path}`);
            return text;
          };
          const builder = new PodRigInstantiator({ db, rigRepo, podRepo: new PodRepository(db), sessionRegistry, eventBus,
            nodeLauncher: new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux }),
            startupOrchestrator: orchestrator, fsOps: { readFile, exists: path => texts[path] !== undefined }, adapters: { synth: adapter } });
          const file = (path: string): StartupFile => ({ path, deliveryHint: "send_text", required: true, appliesOn: ["fresh_start", "restore"] });
          rigRepo.setRigStartupLayers(seed.rigId, { root: rigRoot!, cultureFile: "culture.md" });
          // Use the production builder, including its auto-hint resolution, rather than hand-building resolved entries.
          files = builder["buildResolvedStartupFiles"](
            { startup: { files: [file(nodePath.relative(agentRoot!, culture)), file("role.md"), file(nodePath.relative(agentRoot!, culture))] } },
            agentRoot!, { startup: { files: [file(nodePath.relative(agentRoot!, nodePath.join(profileRoot!, "profile.md"))), file(nodePath.relative(agentRoot!, culture))] } },
            { root: rigRoot!, cultureFile: "culture.md", defaultOnboardingPack: false, startup: { files: [file("rig.md"), file("culture.md")], actions: [] } },
            memberRoot!, { id: "dev", label: "Development", members: [], edges: [] },
            { id: "impl", agentRef: "local:agent", profile: "default", runtime: "synth", cwd: memberRoot!,
              startup: { files: [file(nodePath.relative(memberRoot!, culture)), file("member.md"), file(nodePath.relative(memberRoot!, culture))], actions: [] } });
        }
        if (opts.reload) {
          db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', ?, '[]', 'synth')")
            .run(seed.nodeId, JSON.stringify(files));
          const lifecycle = new SeatLifecycleService({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux });
          const loaded = lifecycle.readStartupContext(seed.nodeId, dir);
          expect(loaded.ok).toBe(true);
          if (!loaded.ok) throw new Error(loaded.refusal.message);
          files = loaded.context.resolvedStartupFiles;
          expect(files.filter(file => file.origin).map(file => file.origin)).toEqual(["rig_culture", "member", "member", "member"]);
        }
        const result = await orchestrator.startNode(makeInput(seed, { adapter, includeDurableObligations: true, resolvedStartupFiles: files,
          startupActions: [makeAction({ type: "startup_proof", value: "authenticated" }), makeIdentityAction()],
          ...(opts.resume ? { resumeToken: "native-one", resumeType: "community:synth" } : {}),
          ...(opts.restore || opts.resume ? { isRestore: true } : {}),
          ...(opts.rebuild ? { rebuildArtifacts: [{ ...files[0]!, path: "handover.md", absolutePath: "/member.md", deliveryHint: "send_text" }] } : {}) }));
        expect(result.ok, JSON.stringify(result)).toBe(true);
        return { content, warnings: (result.warnings ?? []).join(" "), remaining: delivery.mock.calls.flatMap(([left]) => left.map(file => file.path)) };
      } finally { nodeFs.rmSync(dir, { recursive: true, force: true }); }
    }

    it("includes a culture-only fresh start and no longer reports that file skipped", async () => {
      const r = await launchCulture();
      expect(r.content).toContain("CULTURE_SENTINEL");
      expect(r.remaining).not.toContain("culture.md");
      expect(r.warnings).not.toContain("culture.md");
    });

    it("keeps culture after agent/profile and before overlays, obligations and challenge", async () => {
      const r = await launchCulture({ names: ["agent.md", "profile.md", "culture.md", "rig.md", "pod.md", "member.md"] });
      const tokens = ["OpenRig-generated identity", "AGENT_SENTINEL", "PROFILE_SENTINEL", "CULTURE_SENTINEL", "RIG_SENTINEL", "POD_SENTINEL", "MEMBER_SENTINEL", "read durable obligations", "startup orientation challenge"];
      for (let i = 1; i < tokens.length; i++) {
        expect(r.content).toContain(tokens[i]);
        expect(r.content!.indexOf(tokens[i - 1]!)).toBeLessThan(r.content!.indexOf(tokens[i]!));
      }
    });

    it("deduplicates only the same culture workaround, leaving other repeated files in place", async () => {
      const r = await launchCulture({ names: ["culture.md", "repeat.md", "repeat.md", "culture.md"] });
      expect(r.content?.split("CULTURE_SENTINEL")).toHaveLength(2);
      expect(r.content?.split("REPEAT_SENTINEL")).toHaveLength(3);
      expect(r.remaining).not.toContain("culture.md");
    });

    it.each([false, true])("keeps authored culture order and repeats through the real builder, replacing only one member copy (reload: %s)", async reload => {
      const r = await launchCulture({ realBuilder: true, reload });
      expect(r.content?.match(/[A-Z]+_SENTINEL/g)).toEqual([
        "CULTURE_SENTINEL", "ROLE_SENTINEL", "CULTURE_SENTINEL", "PROFILE_SENTINEL", "CULTURE_SENTINEL",
        "CULTURE_SENTINEL", "RIG_SENTINEL", "CULTURE_SENTINEL", "MEMBER_SENTINEL", "CULTURE_SENTINEL",
      ]);
    });

    it.each(["agent", "", null, 42])("rejects malformed persisted startup origin without rewriting it (%j)", origin => {
      const seed = seedSession();
      const files = JSON.stringify([{ path: "culture.md", absolutePath: "/culture.md", ownerRoot: "/", origin,
        deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start"] }]);
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', ?, '[]', 'synth')")
        .run(seed.nodeId, files);
      const lifecycle = new SeatLifecycleService({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux });
      expect(lifecycle.readStartupContext(seed.nodeId, "/")).toMatchObject({ ok: false, refusal: { code: "startup_context_malformed" } });
      expect(db.prepare("SELECT resolved_files_json FROM node_startup_context WHERE node_id=?").get(seed.nodeId)).toEqual({ resolved_files_json: files });
    });

    it("does not infer implicit culture provenance from unmarked authored paths", async () => {
      const r = await launchCulture({ names: ["culture.md", "culture.md"], unmarked: true });
      expect(r.content?.match(/CULTURE_SENTINEL/g)).toHaveLength(2);
    });

    it("omits an over-budget culture whole together with later files without refusing launch", async () => {
      const r = await launchCulture({ names: ["agent.md", "culture.md", "member.md"], contents: { "/culture.md": "Z".repeat(COMMUNITY_FIRST_INPUT_BUDGET_BYTES) } });
      expect(r.content).toContain("AGENT_SENTINEL");
      expect(r.content).not.toContain("ZZZZ");
      expect(r.content).not.toContain("MEMBER_SENTINEL");
      expect(r.remaining).toEqual(["culture.md", "member.md"]);
      expect(r.warnings).toContain("culture.md, member.md didn't fit");
      expect(Buffer.byteLength(r.content!)).toBeLessThanOrEqual(COMMUNITY_FIRST_INPUT_BUDGET_BYTES);
    });

    it.each(["", undefined])("reports empty or unreadable culture as not delivered (%s)", async text => {
      const r = await launchCulture({ contents: { "/culture.md": text } });
      expect(r.content).not.toContain("CULTURE_SENTINEL");
      expect(r.remaining).toEqual(["culture.md"]);
      expect(r.warnings).toContain("not delivered: culture.md");
    });

    it.each([{ firstInput: false }, { resume: true }, { restore: true }, { rebuild: true }])("leaves other startup paths unchanged: %j", async opts => {
      const r = await launchCulture(opts);
      expect(r.content ?? "").not.toContain("CULTURE_SENTINEL");
      expect(r.remaining).toContain("culture.md");
    });
  });

  // #3562: the launch-time first input folds every send_text file, so it stops at a size budget an argument-based launcher
  // can take (Linux refuses one exec argument of 128 KiB). A file that doesn't fit is left out whole, with the files after it.
  describe("a community harness's launch-time first input stays within its size budget", () => {
    type Composed = { prompt: string; remainingFiles: ResolvedStartupFile[]; overBudget?: ResolvedStartupFile[] };
    const bytes = (text: string) => Buffer.byteLength(text, "utf8");
    const BUDGET = 100 * 1024;
    const compose = (files: [string, string][], opts: { challenge?: string; foldAll?: boolean } = {}): Composed => {
      const contents = Object.fromEntries(files.map(([name, text]) => [`/${name}`, text]));
      const orchestrator = createOrchestrator({ readFile: (path: string) => contents[path] ?? "" });
      const resolved: ResolvedStartupFile[] = files.map(([name]) => ({ path: name, absolutePath: `/${name}`, ownerRoot: "/",
        deliveryHint: "send_text", required: true, appliesOn: ["fresh_start"] }));
      return (orchestrator as never as { composeInitialSessionPrompt: (...args: unknown[]) => Composed }).composeInitialSessionPrompt(
        { binding: { tmuxSession: "dev-impl@my-rig" }, isRestore: false }, makeIdentityAction(), resolved,
        opts.challenge ?? "startup orientation challenge", true, { foldAllSendText: opts.foldAll ?? true });
    };
    // Everything in the input but one file's own text: the identity block, its blank line, the obligations and challenge.
    const room = (challenge?: string) => BUDGET - (bytes(compose([["probe.md", "x"]], { challenge }).prompt) - 1);

    it("is 100 KiB of UTF-8", () => {
      expect(COMMUNITY_FIRST_INPUT_BUDGET_BYTES).toBe(BUDGET);
    });

    it("folds a file that brings the input to exactly the budget, and leaves one a byte larger out whole, with the files after it", () => {
      const exact = compose([["a.md", "a".repeat(room())], ["b.md", "b"]]);
      expect(bytes(exact.prompt)).toBe(BUDGET);
      expect(exact.prompt).toContain("a".repeat(room()));
      expect(exact.remainingFiles.map(file => file.path)).toEqual(["b.md"]);
      expect(exact.overBudget?.map(file => file.path)).toEqual(["b.md"]);

      const over = compose([["a.md", "a".repeat(room() + 1)], ["b.md", "b"]]);
      expect(over.prompt).not.toContain("aaaa");
      expect(over.prompt).toContain("OpenRig-generated identity context");
      expect(over.remainingFiles.map(file => file.path)).toEqual(["a.md", "b.md"]);
      expect(over.overBudget?.map(file => file.path)).toEqual(["a.md", "b.md"]);
      expect(bytes(over.prompt)).toBeLessThanOrEqual(BUDGET);
    });

    it("counts UTF-8 bytes, not characters", () => {
      const text = "é".repeat(Math.floor(room() / 2)) + (room() % 2 ? "a" : "");
      expect(bytes(text)).toBe(room());
      expect(compose([["u.md", text]]).overBudget).toBeUndefined();
      expect(compose([["u.md", `${text}é`]]).overBudget?.map(file => file.path)).toEqual(["u.md"]);
      expect(`${text}é`.length).toBeLessThan(BUDGET);
    });

    it("counts the obligations and the challenge that follow the files", () => {
      const file: [string, string] = ["a.md", "a".repeat(room())];
      expect(compose([file]).overBudget).toBeUndefined();
      expect(compose([file], { challenge: "startup orientation challenge, one byte longer" }).overBudget?.map(f => f.path)).toEqual(["a.md"]);
    });

    it("leaves the typed first-file route unchanged: it has no argument to fit", () => {
      const typed = compose([["big.md", "a".repeat(BUDGET + 1)], ["b.md", "b"]], { foldAll: false });
      expect(typed.prompt).toContain("a".repeat(BUDGET + 1));
      expect(typed.overBudget).toBeUndefined();
      expect(typed.remainingFiles.map(file => file.path)).toEqual(["b.md"]);
    });

    it("at launch, folds files in order until one doesn't fit, warns which didn't, and hands those to the not-delivered path", async () => {
      const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "first-input-budget-"));
      try {
        nodeFs.writeFileSync(nodePath.join(dir, "synth.yaml"),
          "format: 1\nname: synth\ncommand: synth\nmaintainer: Example\nnames_conversation: true\nfirst_input: true\nstartup_assisted: false\n");
        const seed = seedSession();
        db.prepare("UPDATE nodes SET runtime='synth' WHERE id=?").run(seed.nodeId);
        let content: string | undefined;
        const shell = vi.fn(async (_session: string, command: string, beforeInput?: () => void) => {
          beforeInput?.();
          const path = /OPENRIG_FIRST_INPUT='([^']+)'/.exec(command)?.[1];
          if (path) content = nodeFs.readFileSync(path, "utf8");
          return { ok: true as const };
        });
        const adapter = new CommunityHarnessRuntimeAdapter("synth", { presetsDir: () => dir,
          launchResultRoot: () => nodePath.join(dir, "state", "launch-results"),
          tmux: { hasSession: async () => true, getPaneCommand: async () => "node", sendShellCommand: shell } });
        const delivery = vi.spyOn(adapter, "deliverStartup");
        const texts: Record<string, string> = { "/one.md": "1".repeat(60 * 1024), "/two.md": "2".repeat(60 * 1024), "/three.md": "three" };
        const files: ResolvedStartupFile[] = ["one.md", "two.md", "three.md"].map(name => ({ path: name, absolutePath: `/${name}`,
          ownerRoot: "/", deliveryHint: "send_text", required: true, appliesOn: ["fresh_start"] }));
        const orchestrator = createOrchestrator({ readFile: path => texts[path] ?? "" });
        const result = await orchestrator.startNode(makeInput(seed, { adapter, includeDurableObligations: true, resolvedStartupFiles: files,
          startupActions: [makeAction({ type: "startup_proof", value: "authenticated" }), makeIdentityAction()] }));
        expect(result.ok).toBe(true);
        expect(content).toContain(texts["/one.md"]);
        expect(content).not.toContain("22222");
        expect(content).not.toContain("three");
        expect(bytes(content!)).toBeLessThanOrEqual(BUDGET);
        expect(delivery.mock.calls.flatMap(([left]) => left.map(file => file.path))).toEqual(["two.md", "three.md"]);
        expect((result.warnings ?? []).join(" ")).toContain("two.md, three.md didn't fit");
      } finally { nodeFs.rmSync(dir, { recursive: true, force: true }); }
    });
  });

  it.each([
    [true, true, "attention_required", false],
    [false, true, "ready", false],
    [true, false, "ready", false],
    [true, true, "attention_required", true],
  ] as const)("reports declared startup assistance (%s), after sending context (%s), status (%s), full restore (%s)", async (assisted, sendContext, status, fullRestore) => {
    const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "assisted-startup-"));
    try {
      nodeFs.writeFileSync(nodePath.join(dir, "synth.yaml"),
        `format: 1\nname: synth\ncommand: synth\nmaintainer: Example\nstartup_assisted: ${assisted}\n`);
      const seed = seedSession();
      db.prepare("UPDATE nodes SET runtime='synth' WHERE id=?").run(seed.nodeId);
      const started = fullRestore ? eventBus.emit({ type: "restore.started", rigId: seed.rigId, snapshotId: "snapshot" }) : null;
      if (fullRestore) vi.mocked(tmux.sendText).mockImplementation(async () => {
        nodeFs.unlinkSync(nodePath.join(dir, "synth.yaml")); // A mid-start preset edit doesn't change this launch's declaration.
        return { ok: true };
      });
      const adapter = new CommunityHarnessRuntimeAdapter("synth", { presetsDir: () => dir,
        tmux: { hasSession: async () => true, getPaneCommand: async () => "node", sendShellCommand: vi.fn() } });
      const input = makeInput(seed, { adapter, skipHarnessLaunch: true,
        startupActions: sendContext ? [makeIdentityAction()] : [] });
      const orch = createOrchestrator();
      const result = await orch.startNode(input);
      expect(result.startupStatus).toBe(status);
      expect(db.prepare("SELECT status, startup_status FROM sessions WHERE id=?").get(seed.sessionId))
        .toEqual({ status: "running", startup_status: status });
      expect(tmux.killSession).not.toHaveBeenCalled();
      expect(tmux.sendText).toHaveBeenCalledTimes(sendContext ? 1 : 0);
      expect(tmux.sendKeys).toHaveBeenCalledTimes(sendContext ? 1 : 0);
      if (sendContext) expect(tmux.sendKeys).toHaveBeenCalledWith("r01-impl", ["Enter"]);
      if (status === "attention_required") {
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.errors.join(" ")).toContain("Startup assisted");
        expect(orch.canContinueStartup(seed.nodeId, seed.sessionId)).toBe(false); // Don't paste uncertain context again.
        expect(db.prepare("SELECT seq FROM events WHERE node_id=? AND type='node.startup_ready'").all(seed.nodeId)).toEqual([]);
      }
      if (fullRestore) {
        eventBus.emit({ type: "restore.completed", rigId: seed.rigId, snapshotId: "snapshot", result: {
          snapshotId: "snapshot", preRestoreSnapshotId: null, rigResult: "partially_restored",
          nodes: [{ nodeId: seed.nodeId, logicalId: "impl", status: "attention_required" }], warnings: [],
        } });
        const completed = db.prepare("SELECT payload FROM events WHERE type='restore.completed'").get();
        const strict = vi.fn(async () => ({ ok: false as const, code: "runtime_unsupported", detail: "Native lineage proof isn't supported for synth." }));
        const reconciler = new SeatAttentionReconciler({ db, sessionRegistry, eventBus,
          agentActivityStore: new AgentActivityStore({ db, eventBus }), reconcileRestoreOutcome: strict });
        expect(await reconciler.clearAttention("r01-impl")).toMatchObject({ ok: false });
        expect(strict).toHaveBeenCalledTimes(1);
        strict.mockClear();
        expect(await reconciler.clearAttention("r01-impl", { reason: "Checked startup; seat responded" }))
          .toMatchObject({ ok: true, clearedBy: "operator_attestation", clearedClasses: ["startup_status", "restore_outcome"] });
        expect(strict).not.toHaveBeenCalled();
        expect(getNodeInventory(db, seed.rigId)[0]).toMatchObject({ startupStatus: "ready", restoreOutcome: "operator_recovered" });
        const event = db.prepare("SELECT payload FROM events WHERE type='restore.outcome_reconciled'").get() as { payload: string };
        expect(JSON.parse(event.payload)).toMatchObject({ attemptId: started!.seq, evidence: { source: "operator_attestation", runtimeCwdVerified: false } });
        expect(db.prepare("SELECT payload FROM events WHERE type='restore.completed'").get()).toEqual(completed);
        expect(tmux.sendText).toHaveBeenCalledTimes(1);
      }
    } finally { nodeFs.rmSync(dir, { recursive: true, force: true }); }
  });

  // T8: operator debug append executes after resolved startup
  it("operator debug actions execute in startup sequence", async () => {
    const seed = seedSession();
    const orch = createOrchestrator();
    // Operator debug actions are just regular actions added last by the startup resolver
    const actions: StartupAction[] = [
      makeAction({ value: "/debug-overlay", phase: "after_ready" }),
    ];
    const result = await orch.startNode(makeInput(seed, { startupActions: actions }));
    expect(result.ok).toBe(true);
    expect(tmux.sendText).toHaveBeenCalledWith("r01-impl", "/debug-overlay");
  });

  // T9: reconciler reports failed startup state
  it("failed startup visible in session query", async () => {
    const seed = seedSession();
    const adapter = mockAdapter({
      checkReady: vi.fn(async () => ({ ready: false, reason: "not responding" })),
    });
    const orch = createOrchestrator();
    await orch.startNode(makeInput(seed, { adapter, readinessTimeoutMs: 100 }));

    // Session should show failed startup
    const sessions = sessionRegistry.getSessionsForRig(seed.rigId);
    const session = sessions.find((s) => s.id === seed.sessionId);
    expect(session).toBeDefined();
    expect(session!.startupStatus).toBe("failed");
  });

  it("recoverable interactive startup blockers become attention_required", async () => {
    const seed = seedSession();
    const adapter = mockAdapter({
      checkReady: vi.fn(async () => ({
        ready: false,
        code: "trust_gate",
        reason: "Claude is waiting for workspace trust approval before the session can become interactive.",
      })),
    });
    const orch = createOrchestrator();
    const result = await orch.startNode(makeInput(seed, { adapter }));

    expect(result.ok).toBe(false);
    expect(result.startupStatus).toBe("attention_required");

    const row = db.prepare("SELECT startup_status FROM sessions WHERE id = ?").get(seed.sessionId) as { startup_status: string };
    expect(row.startup_status).toBe("attention_required");
  });

  it("Claude's resume chooser or picker becomes attention_required without waiting out the timeout or typing", async () => {
    const seed = seedSession();
    const adapter = mockAdapter({
      checkReady: vi.fn(async () => ({
        ready: false,
        code: "claude_resume_selection_prompt",
        reason: "Claude is at a resume-selection prompt; an operator must choose the conversation to continue.",
      })),
    });
    const orch = createOrchestrator();
    const result = await orch.startNode(makeInput(seed, { adapter, readinessTimeoutMs: 1500 }));

    expect(result.ok).toBe(false);
    expect(result.startupStatus).toBe("attention_required");
    expect(adapter.checkReady).toHaveBeenCalledTimes(1);
    expect(tmux.sendText).not.toHaveBeenCalled();
  });

  it("Claude additional-directory trust withholds startup text and stops at attention immediately", async () => {
    const seed = seedSession();
    const adapter = mockAdapter({
      checkReady: vi.fn(async () => ({ ready: false, code: "claude_additional_directory_gate",
        reason: "Claude is asking whether to add a working directory." })),
    });
    const result = await createOrchestrator().startNode(makeInput(seed, {
      adapter, readinessTimeoutMs: 1500,
      resolvedStartupFiles: [{ path: "role.md", absolutePath: "/fixture/role.md", ownerRoot: "/fixture",
        deliveryHint: "send_text", required: true, appliesOn: ["fresh_start"] }],
      startupActions: [makeAction({ type: "send_text", value: "Start the assigned task" })],
    }));
    expect(result.ok).toBe(false);
    expect(result.startupStatus).toBe("attention_required");
    expect(adapter.checkReady).toHaveBeenCalledTimes(1);
    expect(vi.mocked(adapter.deliverStartup).mock.calls.flatMap(([files]) => files)).toEqual([]);
    expect(tmux.sendText).not.toHaveBeenCalled();
    expect(tmux.sendKeys).not.toHaveBeenCalled();
    expect(db.prepare("SELECT startup_status FROM sessions WHERE id = ?").get(seed.sessionId))
      .toMatchObject({ startup_status: "attention_required" });
  });

  it("Claude MCP approval blockers become attention_required", async () => {
    const seed = seedSession();
    const adapter = mockAdapter({
      checkReady: vi.fn(async () => ({
        ready: false,
        code: "mcp_gate",
        reason: "Claude is waiting for project MCP server approval before the session can become interactive.",
      })),
    });
    const orch = createOrchestrator();
    const result = await orch.startNode(makeInput(seed, { adapter }));

    expect(result.ok).toBe(false);
    expect(result.startupStatus).toBe("attention_required");

    const row = db.prepare("SELECT startup_status FROM sessions WHERE id = ?").get(seed.sessionId) as { startup_status: string };
    expect(row.startup_status).toBe("attention_required");
  });

  it("injects the session identity into the first fresh send_text prompt", async () => {
    const seed = seedSession();
    const deliverStartup = vi.fn(async (_files: ResolvedStartupFile[]) => ({ delivered: 0, failed: [] }));
    const adapter = mockAdapter({
      deliverStartup,
    });
    const sendText = vi.fn(async () => ({ ok: true as const }));
    const tmuxOverride = mockTmux({ sendText });
    const orch = createOrchestrator({
      tmux: tmuxOverride,
      readFile: (path) => path === "/tmp/role.md" ? "Role instructions go here." : "",
    });

    const result = await orch.startNode(makeInput(seed, {
      adapter,
      resolvedStartupFiles: [{
        path: "guidance/role.md",
        absolutePath: "/tmp/role.md",
        ownerRoot: "/tmp",
        deliveryHint: "send_text",
        required: true,
        appliesOn: ["fresh_start"],
      }],
      startupActions: [
        makeIdentityAction(),
        makeAction({ value: "/rename impl" }),
      ],
    }));

    expect(result).toEqual({
      ok: true,
      startupStatus: "ready",
      continuityOutcome: "fresh",
    });
    expect(sendText).toHaveBeenNthCalledWith(1, "r01-impl", expect.any(String));
    const firstPrompt = sendText.mock.calls[0]?.[1];
    expect(firstPrompt).toContain("dev-impl@test-rig");
    expect(firstPrompt).toContain("OpenRig session identity:");
    expect(firstPrompt).toContain("Role instructions go here.");
    expect(firstPrompt).toContain("OpenRig-generated identity context (not a project task):");
    expect(firstPrompt).not.toContain("readiness for an assignment");
    expect(sendText).toHaveBeenNthCalledWith(2, "r01-impl", "/rename impl");
    expect(deliverStartup).toHaveBeenCalledTimes(1);
  });

  it("does not replay the session identity on a resumed restore", async () => {
    const seed = seedSession();
    const sendText = vi.fn(async () => ({ ok: true as const }));
    const tmuxOverride = mockTmux({ sendText });
    const orch = createOrchestrator({ tmux: tmuxOverride });
    const send = vi.spyOn(SessionTransport.prototype, "send").mockResolvedValue({ ok: true, sent: true } as never);

    try {
      const result = await orch.startNode(makeInput(seed, {
        startupActions: [
          makeIdentityAction(),
          makeAction({ value: "/rename impl" }),
        ],
        isRestore: true,
        resumeToken: "claude-session-123",
      }));

      expect(result).toEqual({
        ok: true,
        startupStatus: "ready",
        continuityOutcome: "resumed",
      });
      expect(sendText).toHaveBeenCalledTimes(1);
      expect(sendText).toHaveBeenCalledWith("r01-impl", "/rename impl");
      // Its resume notice goes as an OpenRig notice, not as replayed startup.
      expect(send.mock.calls.map(([, text]) => text.startsWith("Your existing conversation has resumed."))).toEqual([true]);
    } finally { send.mockRestore(); }
  });

  // OPR.0.4.7.17 restore-order-correction (qitem-e99624f7). On a real automatic
  // Codex restore the daemon delivered the work-triggering guidance/role.md FIRST
  // (its turn ran skill-metadata checks + `rig whoami`), and the after_ready
  // "BEFORE you do anything else" preload action landed only afterwards — so
  // non-skill work preceded the action, breaking the locked action-before-work
  // contract. The fix must be CAUSAL (sequence the preload ahead of the
  // role-triggered turn), not a larger send delay. This pin asserts the contract
  // shape-agnostically: across the ordered provider inputs (send_text sends AND
  // post-launch send_text file deliveries), the preload text is delivered no
  // later than the role.md work-trigger content, and when bundled into one input
  // the preload text precedes the role content.
  it("restore: the after_ready preload action is sequenced before the role.md work-trigger", async () => {
    const seed = seedSession();
    const ROLE = "# Role: QA\nload your named skills: using-superpowers, test-driven-development";
    const PRELOAD = "A task is coming. BEFORE you do anything else, load and invoke your process skills NOW: using-superpowers, test-driven-development. Load them first, then begin the work.";

    // Unified ordered list of provider inputs (what actually reaches the pane).
    const inputs: string[] = [];
    const deliverStartup = vi.fn(async (files: ResolvedStartupFile[]) => {
      for (const f of files) {
        if (f.deliveryHint === "send_text") inputs.push(f.absolutePath === "/tmp/role.md" ? ROLE : "");
      }
      return { delivered: 0, failed: [] };
    });
    const adapter = mockAdapter({ deliverStartup });
    const sendText = vi.fn(async (_session: string, text: string) => { inputs.push(text); return { ok: true as const }; });
    const tmuxOverride = mockTmux({ sendText });
    const orch = createOrchestrator({
      tmux: tmuxOverride,
      readFile: (path) => path === "/tmp/role.md" ? ROLE : "",
    });

    const result = await orch.startNode(makeInput(seed, {
      adapter,
      resolvedStartupFiles: [{
        path: "guidance/role.md",
        absolutePath: "/tmp/role.md",
        ownerRoot: "/tmp",
        deliveryHint: "send_text",
        required: true,
        appliesOn: ["fresh_start", "restore"],
      }],
      startupActions: [
        makeAction({ type: "send_text", value: PRELOAD, phase: "after_ready", appliesOn: ["fresh_start", "restore"], idempotent: true }),
      ],
      isRestore: true,
      resumeToken: "codex-session-abc",
    }));

    expect(result.ok).toBe(true);

    const preloadIdx = inputs.findIndex((t) => t.includes("BEFORE you do anything else"));
    const roleIdx = inputs.findIndex((t) => t.includes("# Role: QA"));
    expect(preloadIdx).toBeGreaterThanOrEqual(0); // the preload action reached the provider
    expect(roleIdx).toBeGreaterThanOrEqual(0);    // the role.md work-trigger reached the provider

    // CONTRACT: the preload must not land after the role.md work-trigger.
    expect(preloadIdx).toBeLessThanOrEqual(roleIdx);
    // If bundled into a single input, the preload text must precede the role content.
    if (preloadIdx === roleIdx) {
      const payload = inputs[preloadIdx]!;
      expect(payload.indexOf("BEFORE you do anything else")).toBeLessThan(payload.indexOf("# Role: QA"));
    }
    // And the preload must not be re-sent as a duplicate separate turn.
    const preloadDeliveries = inputs.filter((t) => t.includes("BEFORE you do anything else")).length;
    expect(preloadDeliveries).toBe(1);
  });

  // A resumed conversation is told first that it resumed, and when it stopped as far as OpenRig recorded it (resume-notice.ts).
  describe("a resumed conversation's notice", () => {
    const NOTICE = "Your existing conversation has resumed.";
    const event = (nodeId: string, type: string, payload: Record<string, unknown>, sqlTime: string) =>
      Number(db.prepare(`INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES ('r', ?, ?, ?, datetime('now', ?))`)
        .run(nodeId, type, JSON.stringify({ nodeId, ...payload }), sqlTime).lastInsertRowid);
    const notices = (nodeId: string) => (db.prepare(`SELECT payload FROM events WHERE node_id = ? AND type = 'node.startup_resume_notice'`)
      .all(nodeId) as Array<{ payload: string }>).map((row) => JSON.parse(row.payload) as { resumedAfter: string; sessionId: string });
    const lastReady = (nodeId: string) => JSON.parse((db.prepare(`SELECT payload FROM events WHERE node_id = ? AND type = 'node.startup_ready'
      ORDER BY seq DESC LIMIT 1`).get(nodeId) as { payload: string }).payload) as { inputSent?: boolean };
    const transportSend = () => vi.spyOn(SessionTransport.prototype, "send").mockResolvedValue({ ok: true, sent: true } as never);
    const exactResume = (seed: ReturnType<typeof seedSession>) => makeInput(seed, { isRestore: true, resumeToken: "native-1" });

    it("goes as the only input of an exact resume, through the same send as the held-message notice", async () => {
      const seed = seedSession();
      const run = event(seed.nodeId, "node.startup_ready", {}, "-20 days");
      event(seed.nodeId, "session.stopped", { reason: "rig down" }, "-16 days");
      const sendText = vi.fn(async () => ({ ok: true as const }));
      const send = transportSend();
      try {
        const result = await createOrchestrator({ tmux: mockTmux({ sendText }) }).startNode(exactResume(seed));
        expect(result).toMatchObject({ ok: true, startupStatus: "ready", continuityOutcome: "resumed" });
        expect(sendText).not.toHaveBeenCalled();
        expect(send).toHaveBeenCalledTimes(1);
        const [session, text, opts] = send.mock.calls[0]!;
        expect([session, opts]).toEqual(["r01-impl", { openrigNotice: true }]);
        expect(text.startsWith(NOTICE)).toBe(true);
        expect(text).toMatch(/OpenRig recorded this seat stopping at .*, 1[56] days before this resume\./);
        expect(notices(seed.nodeId)).toEqual([expect.objectContaining({ sessionId: seed.sessionId, resumedAfter: String(run) })]);
        // It begins a turn, so the ready event says input was sent (the hook bridge then waits for that turn).
        expect(lastReady(seed.nodeId).inputSent).toBe(true);
      } finally { send.mockRestore(); }
    });

    // An OMP seat types the notice through its own acknowledged input. An input it couldn't prepare (the acknowledgement
    // unavailable, or its request file not written) stopped before any paste: the resume still goes ahead with a warning, the
    // notice stays untold, and the ready event says no input was sent. A paste that went, or may have, still counts.
    const ompResume = (seed: ReturnType<typeof seedSession>, prepareInput: RuntimeAdapter["prepareInput"]) => {
      db.prepare("UPDATE nodes SET runtime = 'omp-tui' WHERE id = ?").run(seed.nodeId);
      return makeInput(seed, { adapter: mockAdapter({ runtime: "omp-tui", prepareInput, launchHarness: vi.fn(async () => ({ ok: true })) }),
        isRestore: true, resumeToken: "native-1" });
    };
    /** The real adapter's preparation, with OMP ready and its input request file failing to write. */
    const unwritableRequest = () => {
      const fsOps = { readFile: () => { throw new Error("ENOENT"); }, writeFile: () => { throw new Error("EACCES: input request not written"); } };
      const launcher = { readState: () => ({ ready: true, launchId: "launch-1", inputProtocol: 1 }), paths: () => ({ statePath: "/state/r01-impl" }) };
      const real = new OmpTuiRuntimeAdapter({ tmux: mockTmux() as never, fsOps: fsOps as never, launcher: launcher as never });
      return (session: string, text: string) => real.prepareInput(session, text);
    };
    it.each([
      ["the acknowledgement unavailable", () => () => { throw new Error("OMP input acknowledgement unavailable; no text was sent."); }],
      ["its input request not written (the real adapter)", unwritableRequest],
    ] as const)("an exact OMP resume whose notice couldn't be prepared (%s) types nothing and says inputSent: false", async (_case, make) => {
      const seed = seedSession();
      event(seed.nodeId, "node.startup_ready", {}, "-20 days");
      event(seed.nodeId, "session.stopped", { reason: "rig down" }, "-16 days");
      const tmux = mockTmux();
      const prepareInput = vi.fn(make());
      const result = await createOrchestrator({ tmux }).startNode(ompResume(seed, prepareInput));
      expect(result).toMatchObject({ ok: true, startupStatus: "ready", continuityOutcome: "resumed",
        warnings: expect.arrayContaining([expect.stringContaining("Resume notice submission unconfirmed")]) });
      expect(prepareInput).toHaveBeenCalledOnce();
      expect(prepareInput.mock.calls[0]![1].startsWith(NOTICE)).toBe(true);
      expect(tmux.sendText).not.toHaveBeenCalled();
      expect(tmux.sendKeys).not.toHaveBeenCalled();
      expect(notices(seed.nodeId)).toEqual([]);
      expect(lastReady(seed.nodeId).inputSent).toBe(false);
    });
    it.each([true, false])("an exact OMP resume whose notice was pasted counts it as sent (acknowledged=%s)", async (acknowledged) => {
      const seed = seedSession();
      event(seed.nodeId, "node.startup_ready", {}, "-20 days");
      event(seed.nodeId, "session.stopped", { reason: "rig down" }, "-16 days");
      const tmux = mockTmux();
      const received = Object.assign(vi.fn(async () => { if (!acknowledged) throw new Error("notice receipt timed out"); }), { cancel: vi.fn() });
      const result = await createOrchestrator({ tmux }).startNode(ompResume(seed, vi.fn(() => received)));
      expect(result).toMatchObject({ ok: true, startupStatus: "ready", continuityOutcome: "resumed" });
      expect(tmux.sendText).toHaveBeenCalledOnce();
      expect(tmux.sendKeys).toHaveBeenCalledTimes(acknowledged ? 1 : 0);
      // Told only when the notice began its turn; a paste whose receipt didn't come may be at the prompt, so it isn't "no input".
      expect(notices(seed.nodeId)).toHaveLength(acknowledged ? 1 : 0);
      expect(lastReady(seed.nodeId).inputSent).toBe(true);
    });

    it("leads the held-message line in that one input", async () => {
      const seed = seedSession();
      db.exec(outboxEntriesSchema.sql); db.exec(seatDeliveryGuardSchema.sql);
      new OutboxHandler(db).retain({ outboxId: "held-1", senderSession: "planner@test-rig", destinationSession: "r01-impl", body: "Real work" },
        { nodeId: seed.nodeId, session: "r01-impl", occupant: null, pane: null });
      const send = transportSend();
      try {
        const result = await createOrchestrator().startNode(exactResume(seed));
        const held = "1 held message was kept for this seat and not delivered: read it with rig seat held-messages r01-impl.";
        expect(result.warnings).toContain(held);
        expect(send).toHaveBeenCalledTimes(1);
        const text = send.mock.calls[0]![1];
        expect(text.startsWith(NOTICE)).toBe(true);
        expect(text.endsWith(`\n\n${held}`)).toBe(true);
      } finally { send.mockRestore(); }
    });

    it("leads the restore's leading input, ahead of the preload and the role file, when the start types one", async () => {
      const seed = seedSession();
      const ROLE = "# Role: QA";
      const PRELOAD = "BEFORE you do anything else, load your skills.";
      const inputs: string[] = [];
      const sendText = vi.fn(async (_session: string, text: string) => { inputs.push(text); return { ok: true as const }; });
      const send = transportSend();
      try {
        const result = await createOrchestrator({ tmux: mockTmux({ sendText }), readFile: (path) => path === "/tmp/role.md" ? ROLE : "" })
          .startNode(makeInput(seed, {
            resolvedStartupFiles: [{ path: "guidance/role.md", absolutePath: "/tmp/role.md", ownerRoot: "/tmp", deliveryHint: "send_text",
              required: true, appliesOn: ["fresh_start", "restore"] }],
            startupActions: [makeAction({ type: "send_text", value: PRELOAD, phase: "after_ready", appliesOn: ["fresh_start", "restore"], idempotent: true })],
            isRestore: true, resumeToken: "native-1",
          }));

        expect(result.ok).toBe(true);
        expect(inputs).toHaveLength(1);
        const [first] = inputs;
        expect(first!.indexOf(NOTICE)).toBe(0);
        expect(first!.indexOf(NOTICE)).toBeLessThan(first!.indexOf(PRELOAD));
        expect(first!.indexOf(PRELOAD)).toBeLessThan(first!.indexOf(ROLE));
        // No record of an earlier start: the time is unknown, never a guessed span.
        expect(first).toContain("how long it was stopped is unknown");
        // Told once: the leading input carried it, so the end of startup sends no second notice.
        expect(send.mock.calls.filter(([, text]) => text.includes(NOTICE))).toEqual([]);
        expect(notices(seed.nodeId)).toHaveLength(1);
      } finally { send.mockRestore(); }
    });

    it("leads the first file the start types when no preload carries it, and isn't typed alone ahead of it", async () => {
      const seed = seedSession();
      const ROLE = "# Role: QA";
      const inputs: string[] = [];
      const sendText = vi.fn(async (_session: string, text: string) => { inputs.push(text); return { ok: true as const }; });
      const send = transportSend();
      try {
        // As a restore's own start is wired: no reader for startup files, so the adapter types the file.
        const result = await createOrchestrator({ tmux: mockTmux({ sendText }) }).startNode(makeInput(seed, {
          adapter: mockAdapter({ deliverStartup: vi.fn(async (files, _binding, sendInteractiveText) => {
            for (const file of files) if (file.deliveryHint === "send_text") await sendInteractiveText?.(ROLE);
            return { delivered: files.length, failed: [] };
          }) }),
          resolvedStartupFiles: [{ path: "guidance/role.md", absolutePath: "/tmp/role.md", ownerRoot: "/tmp", deliveryHint: "send_text",
            required: true, appliesOn: ["fresh_start", "restore"] }],
          isRestore: true, resumeToken: "native-1",
        }));

        expect(result.ok).toBe(true);
        expect(inputs).toHaveLength(1);
        expect(inputs[0]!.startsWith(NOTICE)).toBe(true);
        expect(inputs[0]!.endsWith(`\n\n${ROLE}`)).toBe(true);
        expect(send.mock.calls.filter(([, text]) => text.includes(NOTICE))).toEqual([]);
        expect(notices(seed.nodeId)).toHaveLength(1);
      } finally { send.mockRestore(); }
    });

    it("leads a startup text action when that is the first input the start types, as one input", async () => {
      const seed = seedSession();
      const ACTION = "Run the release checklist.";
      const inputs: string[] = [];
      const sendText = vi.fn(async (_session: string, text: string) => { inputs.push(text); return { ok: true as const }; });
      const send = transportSend();
      try {
        const result = await createOrchestrator({ tmux: mockTmux({ sendText }) }).startNode(makeInput(seed, {
          startupActions: [makeAction({ type: "send_text", value: ACTION, phase: "after_files", appliesOn: ["fresh_start", "restore"], idempotent: true })],
          isRestore: true, resumeToken: "native-1",
        }));
        expect(result.ok).toBe(true);
        expect(inputs).toHaveLength(1);
        expect(inputs[0]!.startsWith(NOTICE)).toBe(true);
        expect(inputs[0]!.endsWith(`\n\n${ACTION}`)).toBe(true);
        expect(send.mock.calls.filter(([, text]) => text.includes(NOTICE))).toEqual([]);
        expect(notices(seed.nodeId)).toHaveLength(1);
      } finally { send.mockRestore(); }
    });

    it.each([
      ["an optional", false],
      ["a required", true],
    ] as const)("keeps %s startup file's send failure as it is without the notice", async (_name, required) => {
      const seed = seedSession();
      const ROLE = "# Role: QA";
      const sendText = vi.fn(async () => ({ ok: false as const, message: "the paste was refused" }));
      const send = transportSend();
      try {
        // As the Claude adapter delivers files: a failed required file fails the start; a failed optional one doesn't.
        const deliverStartup = vi.fn(async (files: ResolvedStartupFile[], _binding: NodeBinding, sendInteractiveText?: (text: string) => Promise<void>) => {
          const failed: { path: string; error: string }[] = [];
          for (const file of files) {
            try { if (file.deliveryHint === "send_text") await sendInteractiveText?.(ROLE); } catch (error) {
              if (file.required) failed.push({ path: file.path, error: (error as Error).message });
            }
          }
          return { delivered: files.length - failed.length, failed };
        });
        const result = await createOrchestrator({ tmux: mockTmux({ sendText }), readFile: () => ROLE }).startNode(makeInput(seed, {
          adapter: mockAdapter({ deliverStartup }),
          resolvedStartupFiles: [{ path: "guidance/role.md", absolutePath: "/tmp/role.md", ownerRoot: "/tmp", deliveryHint: "send_text",
            required, appliesOn: ["fresh_start", "restore"] }],
          isRestore: true, resumeToken: "native-1",
        }));
        if (required) {
          expect(result.ok).toBe(false);
          expect(result.ok ? [] : result.errors.join(" ")).toContain("Post-launch file delivery failed");
          expect(notices(seed.nodeId)).toEqual([]);
        } else {
          // The start goes on as it would have; the notice then goes at the end of it.
          expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
          expect(send.mock.calls.filter(([, text]) => text.startsWith(NOTICE))).toHaveLength(1);
          expect(notices(seed.nodeId)).toHaveLength(1);
        }
      } finally { send.mockRestore(); }
    });

    it("isn't recorded as told, or as a turn begun, when the seat's input protection keeps it", async () => {
      const seed = seedSession();
      const kept = "Retained, not delivered. Inspect with rig seat held-messages r01-impl; changing protection does not replay held messages.";
      const send = vi.spyOn(SessionTransport.prototype, "send")
        .mockResolvedValue({ ok: true, sessionName: "r01-impl", outcome: "retained", sent: false, verified: false, warning: kept } as never);
      try {
        const result = await createOrchestrator().startNode(exactResume(seed));
        expect(result).toMatchObject({ ok: true, startupStatus: "ready", continuityOutcome: "resumed" });
        expect(send).toHaveBeenCalledTimes(1);
        expect(result.warnings).toEqual(expect.arrayContaining([`Resume notice kept, not typed: ${kept}`]));
        expect(notices(seed.nodeId)).toEqual([]);
        expect(lastReady(seed.nodeId).inputSent).toBe(false);
      } finally { send.mockRestore(); }
    });

    it("isn't sent again for a retry of the same resume, and is for a later resume after the seat ran", async () => {
      const seed = seedSession();
      const run = event(seed.nodeId, "node.startup_ready", {}, "-2 days");
      event(seed.nodeId, "node.startup_resume_notice", { sessionId: "an-earlier-attempt", resumedAfter: String(run) }, "-1 hours");
      const send = transportSend();
      try {
        expect(await createOrchestrator().startNode(exactResume(seed))).toMatchObject({ ok: true });
        expect(send).not.toHaveBeenCalled();
        // That start reached ready; the seat then stops and resumes again: a new resume, told again.
        event(seed.nodeId, "session.stopped", { reason: "rig down" }, "+0 seconds");
        expect(await createOrchestrator().startNode(exactResume(seed))).toMatchObject({ ok: true });
        expect(send).toHaveBeenCalledTimes(1);
        expect(send.mock.calls[0]![1]).toMatch(/^Your existing conversation has resumed\. OpenRig recorded this seat stopping at .*, \d+ seconds? before this resume\./);
        expect(notices(seed.nodeId)).toHaveLength(2);
      } finally { send.mockRestore(); }
    });

    it.each([
      ["a fresh start", { isRestore: true }],
      ["a fork", { forkSource: { kind: "native_id" as const, value: "parent-1" } }],
      ["a start that skips the harness launch", { isRestore: true, resumeToken: "native-1", skipHarnessLaunch: true }],
    ] as const)("isn't given on %s", async (_name, overrides) => {
      const seed = seedSession();
      const sendText = vi.fn(async () => ({ ok: true as const }));
      const send = transportSend();
      try {
        await createOrchestrator({ tmux: mockTmux({ sendText }) }).startNode(makeInput(seed, overrides as Partial<StartupInput>));
        const typed = [...sendText.mock.calls, ...send.mock.calls].map((call) => (call as unknown as [string, string])[1]);
        expect(typed.filter((text) => text.includes(NOTICE))).toEqual([]);
        expect(notices(seed.nodeId)).toEqual([]);
      } finally { send.mockRestore(); }
    });

    it("leaves the resume ready when its notice can't be typed, and says so", async () => {
      const seed = seedSession();
      const send = vi.spyOn(SessionTransport.prototype, "send").mockResolvedValue({ ok: false, error: "the pane refused input" } as never);
      try {
        const result = await createOrchestrator().startNode(exactResume(seed));
        expect(result).toMatchObject({ ok: true, startupStatus: "ready", continuityOutcome: "resumed" });
        expect(result.warnings).toEqual(expect.arrayContaining(["Resume notice not delivered: the pane refused input."]));
        expect(notices(seed.nodeId)).toEqual([]);
        // Nothing was typed, so no turn began for the hook bridge to wait on.
        expect(lastReady(seed.nodeId).inputSent).toBe(false);
      } finally { send.mockRestore(); }
    });

    it.each([
      ["written, Enter not sent", { sent: true, inputPhase: "written", reason: "submit_refused",
        error: "Text was written to 'r01-impl' but Enter was not sent: a prompt opened" }, true],
      ["attempted, its result lost", { inputPhase: "attempted", reason: "delivery_indeterminate",
        error: "A text write to 'r01-impl' was issued, but its result was lost: the server stopped answering" }, true],
      ["not reached", { sent: false, inputPhase: "not_reached", reason: "tmux_unavailable", error: "tmux is unavailable" }, false],
    ] as const)("a resume notice whose send failed after its paste was %s counts as input sent, untold and not sent again", async (_case, failure, sentInput) => {
      const seed = seedSession();
      const send = vi.spyOn(SessionTransport.prototype, "send")
        .mockResolvedValue({ ok: false, sessionName: "r01-impl", outcome: "failed", ...failure } as never);
      try {
        const result = await createOrchestrator().startNode(exactResume(seed));
        expect(result).toMatchObject({ ok: true, startupStatus: "ready", continuityOutcome: "resumed" });
        expect(send).toHaveBeenCalledTimes(1);
        expect(result.warnings).toEqual(expect.arrayContaining([`Resume notice not delivered: ${failure.error}.`]));
        // Not told: the notice's own record stays unwritten, so nothing claims the seat read it.
        expect(notices(seed.nodeId)).toEqual([]);
        // The paste may be in the pane, so the hook bridge waits for the turn it may have begun.
        expect(lastReady(seed.nodeId).inputSent).toBe(sentInput);
      } finally { send.mockRestore(); }
    });
  });

  it("sends the identity prompt first when restore falls back to a fresh launch", async () => {
    const seed = seedSession();
    const sendText = vi.fn(async () => ({ ok: true as const }));
    const tmuxOverride = mockTmux({ sendText });
    const adapter = mockAdapter({
      runtime: "codex",
      launchHarness: vi.fn()
        .mockResolvedValueOnce({ ok: false as const, error: "saved session missing", recovery: "retry_fresh" })
        .mockResolvedValueOnce({ ok: true as const, resumeToken: "fresh-token", resumeType: "codex_id" }),
    });
    const orch = createOrchestrator({ tmux: tmuxOverride });

    const result = await orch.startNode(makeInput(seed, {
      adapter,
      isRestore: true,
      resumeToken: "stale-token",
      startupActions: [
        makeIdentityAction(),
        makeAction({ value: "/rename impl" }),
      ],
    }));

    expect(result).toEqual({
      ok: true,
      startupStatus: "ready",
      continuityOutcome: "fresh",
      // The conversation it couldn't resume has no record here, so no recap was sent, and the result says so.
      warnings: [expect.stringContaining("No earlier-session recap was sent")],
    });
    expect(sendText).toHaveBeenNthCalledWith(
      1,
      "r01-impl",
      expect.stringContaining("dev-impl@test-rig"),
    );
    expect(sendText.mock.calls[0]?.[1]).not.toContain("readiness for an assignment");
    expect(sendText).toHaveBeenNthCalledWith(2, "r01-impl", "/rename impl");
    expect(sendText).toHaveBeenCalledTimes(2);
  });

  // A fresh session that should know what came before gets the earlier session's recap, read from that session's own
  // record, as its last startup input; its row records only what was seen of the send (migration 210).
  // A typed start (Claude, Codex and other terminal seats) gives the seat its whole startup in its first input. With each
  // file after the first typed as its own turn, a seat answered the first before reading the next: a kernel operator
  // narrated and greeted with seat names before its startup context arrived, then greeted again.
  describe("a typed start's first input", () => {
    type Composed = { prompt: string; remainingFiles: ResolvedStartupFile[]; overBudget?: ResolvedStartupFile[] };
    const compose = (files: [string, string | null][]): Composed => {
      const contents = new Map(files.map(([name, text]) => [`/${name}`, text]));
      const orchestrator = createOrchestrator({ readFile: (path: string) => {
        const text = contents.get(path);
        if (text === null) throw new Error("EACCES: permission denied");
        return text ?? "";
      } });
      const resolved: ResolvedStartupFile[] = files.map(([name]) => ({ path: name, absolutePath: `/${name}`, ownerRoot: "/",
        deliveryHint: "send_text", required: true, appliesOn: ["fresh_start"] }));
      return (orchestrator as never as { composeInitialSessionPrompt: (...args: unknown[]) => Composed }).composeInitialSessionPrompt(
        { binding: { tmuxSession: "worker-a@team" }, isRestore: false }, makeIdentityAction(), resolved, null, false);
    };
    const paths = (files: ResolvedStartupFile[]) => files.map((file) => file.path);

    it("carries the identity block and every startup file, in order, so nothing is typed after it", () => {
      const first = compose([["guidance/role.md", "Role guidance."], ["startup/context.md", "Startup context."]]);
      expect(first.prompt.startsWith("OpenRig-generated identity context")).toBe(true);
      expect(first.prompt.indexOf("Role guidance.")).toBeLessThan(first.prompt.indexOf("Startup context."));
      expect(first.remainingFiles).toEqual([]);
      expect(first.overBudget).toBeUndefined();
    });

    it("takes its first file whatever its size, and types a later one that doesn't fit after it, with the files after that", () => {
      const first = compose([["a.md", "a".repeat(COMMUNITY_FIRST_INPUT_BUDGET_BYTES)], ["b.md", "b"], ["c.md", "c"]]);
      expect(first.prompt).toContain("a".repeat(COMMUNITY_FIRST_INPUT_BUDGET_BYTES));
      expect(paths(first.remainingFiles)).toEqual(["b.md", "c.md"]);
      expect(first.overBudget).toBeUndefined();
    });

    // Claude Code can leave a large pasted first input unsubmitted (about 70 KB), while about 62 KB goes through.
    it("folds a later file only while the whole input stays within the typed budget, well under that", () => {
      expect(TYPED_FIRST_INPUT_FOLD_BUDGET_BYTES).toBe(48 * 1024);
      const fits = compose([["a.md", "a".repeat(20 * 1024)], ["b.md", "b".repeat(20 * 1024)]]);
      expect(fits.remainingFiles).toEqual([]);
      const over = compose([["a.md", "a".repeat(40 * 1024)], ["b.md", "b".repeat(10 * 1024)]]);
      expect(paths(over.remainingFiles)).toEqual(["b.md"]);
      expect(Buffer.byteLength(over.prompt, "utf8")).toBeLessThan(TYPED_FIRST_INPUT_FOLD_BUDGET_BYTES);
      expect(over.overBudget).toBeUndefined();
    });

    it.each([["empty", ""], ["unreadable", null]] as const)("stops at an %s later file, typed after it with the files after it", (_name, text) => {
      const first = compose([["a.md", "first file"], ["b.md", text], ["c.md", "third file"]]);
      expect(first.prompt).toContain("first file");
      expect(first.prompt).not.toContain("third file");
      expect(paths(first.remainingFiles)).toEqual(["b.md", "c.md"]);
    });

    it("on a fresh start, types one input holding both files, and no later startup file", async () => {
      const seed = seedSession();
      const files: ResolvedStartupFile[] = ["guidance/role.md", "startup/context.md"].map((path) => ({ path, absolutePath: `/fixture/${path}`,
        ownerRoot: "/fixture", deliveryHint: "send_text" as const, required: true, appliesOn: ["fresh_start" as const, "restore" as const] }));
      const typed: string[] = [];
      const t = mockTmux({ sendText: vi.fn(async (_session: string, text: string) => { typed.push(text); return { ok: true as const }; }) });
      const adapter = mockAdapter();
      const orchestrator = createOrchestrator({ tmux: t, readFile: (path: string) => `Contents of ${path}` });
      const result = await orchestrator.startNode(makeInput(seed, { adapter, resolvedStartupFiles: files, startupActions: [makeIdentityAction()] }));
      expect(result.ok).toBe(true);
      expect(typed).toHaveLength(1);
      expect(typed[0]).toContain("OpenRig-generated identity context");
      expect(typed[0]!.indexOf("Contents of /fixture/guidance/role.md")).toBeLessThan(typed[0]!.indexOf("Contents of /fixture/startup/context.md"));
      expect(vi.mocked(adapter.deliverStartup).mock.calls.flatMap(([pending]) => pending.map((file) => file.path))).toEqual([]);
    });
  });

  describe("an earlier session's recap on a fresh start", () => {
    let codexHome: string;
    let savedCodexHome: string | undefined;
    beforeEach(() => {
      savedCodexHome = process.env.CODEX_HOME;
      codexHome = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "recap-codex-"));
      process.env.CODEX_HOME = codexHome;
    });
    afterEach(() => {
      if (savedCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = savedCodexHome;
      nodeFs.rmSync(codexHome, { recursive: true, force: true });
    });
    const rollout = (thread: string) => {
      const dir = nodePath.join(codexHome, "sessions", "2026", "12", "04");
      nodeFs.mkdirSync(dir, { recursive: true });
      nodeFs.writeFileSync(nodePath.join(dir, `rollout-2026-12-04T10-00-00-${thread}.jsonl`), [
        { type: "session_meta", payload: { id: thread } },
        { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "earlier question about the parser" }] } },
        { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "earlier answer: it skips blank lines" }] } },
      ].map((l) => JSON.stringify(l)).join("\n") + "\n");
    };
    const row = (sessionId: string) => db.prepare("SELECT continuity, recap FROM sessions WHERE id = ?").get(sessionId) as { continuity: string | null; recap: string | null };
    const codexFallback = () => mockAdapter({ runtime: "codex", launchHarness: vi.fn()
      .mockResolvedValueOnce({ ok: false as const, error: "saved session missing", recovery: "retry_fresh" })
      .mockResolvedValueOnce({ ok: true as const, resumeToken: "fresh-token", resumeType: "codex_id" }) });

    it("gives a resume that fell back to fresh the recap of the conversation it couldn't resume, last, and says it's a new session", async () => {
      rollout("stale-token");
      const seed = seedSession();
      const sendText = vi.fn(async (_s: string, _t: string) => ({ ok: true as const }));
      const result = await createOrchestrator({ tmux: mockTmux({ sendText }) }).startNode(makeInput(seed, {
        adapter: codexFallback(), isRestore: true, resumeToken: "stale-token", resumeType: "codex_id",
        startupActions: [makeIdentityAction()],
      }));
      expect(result).toEqual({ ok: true, startupStatus: "ready", continuityOutcome: "fresh" });
      const sent = sendText.mock.calls.map((c) => c[1]);
      expect(sent[0]).toContain("dev-impl@test-rig");
      expect(sent).toHaveLength(2);
      expect(sent[1]).toContain("couldn't be resumed, so this is a new session");
      expect(sent[1]).toContain("user: earlier question about the parser");
      expect(sent[1]).toContain("assistant: earlier answer: it skips blank lines");
      // Codex's input box isn't read: submitted, not seen consumed.
      expect(row(seed.sessionId)).toEqual({ continuity: "fresh", recap: "accepted" });
    });

    it("sends no recap to a resume that resumed, and records none", async () => {
      rollout("kept-token");
      const seed = seedSession();
      const sendText = vi.fn(async (_s: string, _t: string) => ({ ok: true as const }));
      const result = await createOrchestrator({ tmux: mockTmux({ sendText }) }).startNode(makeInput(seed, {
        adapter: mockAdapter({ runtime: "codex", launchHarness: vi.fn().mockResolvedValue({ ok: true as const, resumeToken: "kept-token", resumeType: "codex_id" }) }),
        isRestore: true, resumeToken: "kept-token", resumeType: "codex_id", startupActions: [makeIdentityAction()],
      }));
      expect(result).toMatchObject({ ok: true, continuityOutcome: "resumed" });
      expect(sendText.mock.calls.map((c) => c[1]).join("\n")).not.toContain("recap of the earlier one");
      expect(row(seed.sessionId)).toEqual({ continuity: "resumed", recap: "none" });
    });

    it("explains a fallback whose earlier record is gone, sends nothing for it, and records none", async () => {
      const seed = seedSession();
      const sendText = vi.fn(async (_s: string, _t: string) => ({ ok: true as const }));
      const result = await createOrchestrator({ tmux: mockTmux({ sendText }) }).startNode(makeInput(seed, {
        adapter: codexFallback(), isRestore: true, resumeToken: "stale-token", resumeType: "codex_id", startupActions: [makeIdentityAction()],
      }));
      expect(result.warnings).toEqual([expect.stringContaining("No earlier-session recap was sent: its record is no longer in the seat's runtime home")]);
      expect(sendText).toHaveBeenCalledTimes(1);
      expect(row(seed.sessionId)).toEqual({ continuity: "fresh", recap: "none" });
    });

    it("gives an explicit fresh start the recap it asked for, saying it was started fresh on request", async () => {
      rollout("thread-before");
      const seed = seedSession();
      const sendText = vi.fn(async (_s: string, _t: string) => ({ ok: true as const }));
      const result = await createOrchestrator({ tmux: mockTmux({ sendText }) }).startNode(makeInput(seed, {
        adapter: mockAdapter({ runtime: "codex" }), predecessorRecap: { nativeId: "thread-before", runtime: "codex" },
        startupActions: [makeIdentityAction()],
      }));
      expect(result).toMatchObject({ ok: true, continuityOutcome: "fresh" });
      expect(sendText.mock.calls.at(-1)?.[1]).toContain("This is a new session, started fresh on request.");
      expect(row(seed.sessionId)).toEqual({ continuity: "fresh", recap: "accepted" });
    });

    it("records a recap whose send failed as unconfirmed, and never resends it", async () => {
      rollout("thread-before");
      const seed = seedSession();
      const sendText = vi.fn(async (_s: string, text: string) => text.includes("recap of the earlier one")
        ? { ok: false as const, code: "send_failed", message: "pane went away" } : { ok: true as const });
      const result = await createOrchestrator({ tmux: mockTmux({ sendText }) }).startNode(makeInput(seed, {
        adapter: mockAdapter({ runtime: "codex" }), predecessorRecap: { nativeId: "thread-before", runtime: "codex" },
        startupActions: [makeIdentityAction()],
      }));
      expect(result.warnings).toEqual([expect.stringContaining("The earlier-session recap may not have been submitted")]);
      expect(sendText.mock.calls.filter((c) => c[1].includes("recap of the earlier one"))).toHaveLength(1);
      expect(row(seed.sessionId)).toEqual({ continuity: "fresh", recap: "unconfirmed" });
    });

    // The recap is a startup input like any other, so a refused turn holds it or leaves it staged, the start reads
    // as owed rather than ready, and "consumed" comes only from the recap's own send. Real Claude readiness reads the frames.
    describe("on Claude, through the same refusal accounting as every startup input", () => {
      let claudeHome: string;
      let savedClaudeHome: string | undefined;
      beforeEach(() => {
        savedClaudeHome = process.env.CLAUDE_CONFIG_DIR;
        claudeHome = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "recap-claude-"));
        process.env.CLAUDE_CONFIG_DIR = claudeHome;
        const dir = nodePath.join(claudeHome, "projects", "-fixture");
        nodeFs.mkdirSync(dir, { recursive: true });
        nodeFs.writeFileSync(nodePath.join(dir, "claude-before.jsonl"), [
          { type: "user", sessionId: "claude-before", message: { role: "user", content: "earlier question about the parser" } },
          { type: "assistant", sessionId: "claude-before", message: { role: "assistant", content: [{ type: "text", text: "earlier answer: it skips blank lines" }] } },
        ].map((l) => JSON.stringify(l)).join("\n") + "\n");
      });
      afterEach(() => {
        if (savedClaudeHome === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = savedClaudeHome;
        nodeFs.rmSync(claudeHome, { recursive: true, force: true });
      });
      const RECAP = "recap of the earlier one";
      const readyEvents = (nodeId: string) => db.prepare("SELECT count(*) AS n FROM events WHERE node_id = ? AND type = 'node.startup_ready'").get(nodeId);
      /** A Claude seat in a pane. `refuseFromCheck`: the login refusal shows from that readiness check after the first submit
       *  on (1 = the first one). `refuseOnRecapPaste`: it arrives as the recap is pasted, before its Enter. */
      function claudeSeat(refuse: { refuseFromCheck?: number; refuseOnRecapPaste?: boolean } = {}) {
        const typed: string[] = [], submitted: string[] = [];
        let refusal = false, composer = "", checksAfterSubmit = 0, resolved = false;
        const frame = () => `${submitted.length ? "❯ First startup turn\n" : ""}${refusal
          ? "● Login expired · Please run /login\n\n✻ Worked for 0s · done 7:22 PM\n" : ""}────────────────────\n❯ ${composer}\n────────────────────\n⏵⏵ accept edits on (shift+tab to cycle)\n`;
        const t = mockTmux({
          getPaneCommand: vi.fn(async () => "claude"),
          capturePaneContent: vi.fn(async () => frame()),
          sendText: vi.fn(async (_session: string, text: string) => {
            typed.push(text); composer = text;
            if (refuse.refuseOnRecapPaste && text.includes(RECAP)) refusal = true;
            return { ok: true as const };
          }),
          sendKeys: vi.fn(async () => { submitted.push(composer); composer = ""; return { ok: true as const }; }),
        });
        const real = new ClaudeCodeAdapter({ tmux: t, sleep: async () => {}, fsOps: {
          readFile: () => "", writeFile: () => {}, exists: () => false, mkdirp: () => {}, copyFile: () => {}, listFiles: () => [],
        } });
        const adapter = mockAdapter({ runtime: "claude-code", checkReady: vi.fn(async (binding) => {
          if (!resolved && refuse.refuseFromCheck !== undefined && submitted.length > 0 && ++checksAfterSubmit >= refuse.refuseFromCheck) refusal = true;
          return real.checkReady(binding);
        }) });
        /** The person signs in again: the refusal is gone and doesn't come back. */
        const resolve = () => { resolved = true; refusal = false; };
        return { typed, submitted, adapter, orchestrator: createOrchestrator({ tmux: t }), composer: () => composer, resolve };
      }
      const start = (seat: ReturnType<typeof claudeSeat>, seed: ReturnType<typeof seedSession>, recap = true) =>
        seat.orchestrator.startNode(makeInput(seed, { adapter: seat.adapter, startupActions: [makeIdentityAction()],
          ...(recap ? { predecessorRecap: { nativeId: "claude-before", runtime: "claude-code" } } : {}) }));

      it("reads consumed only when its own send was seen to clear the input box, and the seat starts", async () => {
        const seed = seedSession(), seat = claudeSeat();
        const result = await start(seat, seed);
        expect(result).toMatchObject({ ok: true, startupStatus: "ready", continuityOutcome: "fresh" });
        expect(seat.submitted.at(-1)).toContain(RECAP);
        expect(row(seed.sessionId)).toEqual({ continuity: "fresh", recap: "consumed" });
      });

      it("types nothing and never reads consumed when the refusal is first seen at the recap's own check, and the start is owed", async () => {
        const seed = seedSession(), seat = claudeSeat({ refuseFromCheck: 1 });
        const result = await start(seat, seed);
        expect(seat.typed.filter((t) => t.includes(RECAP))).toEqual([]);
        expect(result).toMatchObject({ ok: false, startupStatus: "attention_required" });
        expect(readyEvents(seed.nodeId)).toEqual({ n: 0 });
        expect(row(seed.sessionId).recap).not.toBe("consumed");
      });

      it("never marks a start ready on an earlier input's confirmation when the refusal arrives after another readiness check", async () => {
        // The bug's own order: the earlier input was seen to clear, a check read the seat healthy, then the refusal showed.
        const seed = seedSession(), seat = claudeSeat({ refuseFromCheck: 2 });
        const result = await start(seat, seed);
        expect(result).toMatchObject({ ok: false, startupStatus: "attention_required" });
        expect(readyEvents(seed.nodeId)).toEqual({ n: 0 });
        expect(row(seed.sessionId).recap).not.toBe("consumed");
        expect(seat.typed.filter((t) => t.includes(RECAP)).length).toBeLessThanOrEqual(1);
      });

      it("leaves a recap pasted into a refused turn staged, without Enter or a replay, and the start is owed", async () => {
        const seed = seedSession(), seat = claudeSeat({ refuseOnRecapPaste: true });
        const result = await start(seat, seed);
        expect(seat.typed.filter((t) => t.includes(RECAP))).toHaveLength(1);
        expect(seat.submitted.some((s) => s.includes(RECAP))).toBe(false);
        expect(seat.composer()).toContain(RECAP);
        expect(result).toMatchObject({ ok: false, startupStatus: "attention_required" });
        expect((result.ok ? [] : result.errors).join(" ")).toContain("OpenRig pasted the next startup input");
        expect(readyEvents(seed.nodeId)).toEqual({ n: 0 });
        expect(row(seed.sessionId).recap).not.toBe("consumed");
        // A staged recap may still be in the input box: no continuation is offered, so nothing can replay it blindly.
        expect(seat.orchestrator.pendingStartupContext(seed.nodeId, seed.sessionId)).toBeNull();
      });

      it("keeps a recap held at its own check for the offered continuation, which types it once and records what it saw", async () => {
        const seed = seedSession(), seat = claudeSeat({ refuseFromCheck: 1 });
        const first = await start(seat, seed);
        expect(first).toMatchObject({ ok: false, startupStatus: "attention_required" });
        expect(seat.typed.filter((t) => t.includes(RECAP))).toEqual([]);
        // The failed attempt's row records nothing: its continuity and recap are stamped only by a start that reaches ready.
        expect(row(seed.sessionId)).toEqual({ continuity: null, recap: null });
        const pending = seat.orchestrator.pendingStartupContext(seed.nodeId, seed.sessionId);
        expect(pending).toMatchObject({ mode: "fresh", predecessorRecap: { nativeId: "claude-before", runtime: "claude-code", why: "requested" } });
        seat.resolve();
        // As rig seat continue starts it (SeatLifecycleService.continueStartupUnchecked): the same occupant, no launch.
        const continued = await seat.orchestrator.startNode(makeInput(seed, { adapter: seat.adapter, startupActions: [makeIdentityAction()],
          skipHarnessLaunch: true, continueFreshStartup: true, ...(pending?.mode === "fresh" && pending.predecessorRecap ? { predecessorRecap: pending.predecessorRecap } : {}) }));
        expect(continued).toMatchObject({ ok: true, startupStatus: "ready" });
        expect(seat.typed.filter((t) => t.includes(RECAP))).toHaveLength(1);
        expect(seat.submitted.filter((t) => t.includes(RECAP))).toHaveLength(1);
        expect(row(seed.sessionId)).toEqual({ continuity: "fresh", recap: "consumed" });
      });

      it("#3245: a refused start's event keeps both the launch's launch.claude_sideload and its held recap", async () => {
        const seed = seedSession(), seat = claudeSeat({ refuseFromCheck: 1 });
        const first = await seat.orchestrator.startNode(makeInput(seed, { adapter: seat.adapter, startupActions: [makeIdentityAction()],
          claudeSideload: false, predecessorRecap: { nativeId: "claude-before", runtime: "claude-code" } }));
        expect(first).toMatchObject({ ok: false, startupStatus: "attention_required" });
        const event = getLatestStartupFailedEvent(db, seed.nodeId, seed.sessionId);
        expect(event).toMatchObject({ freshContextPending: true, claudeSideload: false, heldRecap: { nativeId: "claude-before", runtime: "claude-code", why: "requested" } });
        expect(seat.orchestrator.pendingStartupContext(seed.nodeId, seed.sessionId)).toMatchObject({ mode: "fresh", claudeSideload: false,
          predecessorRecap: { nativeId: "claude-before", runtime: "claude-code", why: "requested" } });
      });

      it("continues a fresh start that held no recap without typing one", async () => {
        const seed = seedSession(), seat = claudeSeat({ refuseFromCheck: 1 });
        const first = await start(seat, seed, false);
        expect(first).toMatchObject({ ok: false, startupStatus: "attention_required" });
        const pending = seat.orchestrator.pendingStartupContext(seed.nodeId, seed.sessionId);
        expect(pending).toMatchObject({ mode: "fresh" });
        expect(pending).not.toHaveProperty("predecessorRecap");
        seat.resolve();
        const continued = await seat.orchestrator.startNode(makeInput(seed, { adapter: seat.adapter, startupActions: [makeIdentityAction()],
          skipHarnessLaunch: true, continueFreshStartup: true }));
        expect(continued).toMatchObject({ ok: true, startupStatus: "ready" });
        expect(seat.typed.join("\n")).not.toContain(RECAP);
        expect(row(seed.sessionId)).toEqual({ continuity: "fresh", recap: "none" });
      });

      it("sends no recap to an explicit fresh start that didn't ask for one, and records none", async () => {
        const seed = seedSession(), seat = claudeSeat();
        const result = await start(seat, seed, false);
        expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
        expect(seat.typed.join("\n")).not.toContain(RECAP);
        expect(row(seed.sessionId)).toEqual({ continuity: "fresh", recap: "none" });
      });
    });
  });

  it("issues a selected startup challenge (oriented=missing, challenge in prompt)", async () => {
    const seed = seedSession();
    const sendText = vi.fn(async () => ({ ok: true as const }));
    const orch = createOrchestrator({ tmux: mockTmux({ sendText }) });

    await orch.startNode(makeInput(seed, {
      resolvedStartupFiles: [{ path: "role.md", absolutePath: "/tmp/role.md", ownerRoot: "/tmp", deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start"] }],
      startupActions: [makeAction({ type: "startup_proof", value: "authenticated" }), makeIdentityAction()],
    }));

    const challenged = db.prepare("SELECT COUNT(*) AS n FROM events WHERE node_id = ? AND type = 'node.startup_challenged'").get(seed.nodeId) as { n: number };
    expect(challenged.n).toBe(1);
    expect(deriveOriented(db, seed.nodeId)).toBe("missing");
    // The challenge instruction is embedded in the first delivered prompt.
    expect(sendText.mock.calls[0]?.[1]).toContain("startup orientation challenge");
    expect(sendText.mock.calls[0]?.[1]).not.toContain("readiness for an assignment");
  });

  // Claude shows the long startup paste as pasted content and won't act on an instruction found only
  // there; one short line in the person's turn asks it to run the challenge's own command.
  describe("the Claude startup-proof line", () => {
    const challengeAndIdentity = () => [makeAction({ type: "startup_proof", value: "authenticated" }), makeIdentityAction()];

    it("follows a Claude seat's challenged prompt with the short line, as its own submission", async () => {
      const seed = seedSession();
      const sendText = vi.fn(async (_session: string, _text: string) => ({ ok: true as const }));
      const result = await createOrchestrator({ tmux: mockTmux({ sendText }) }).startNode(makeInput(seed, { startupActions: challengeAndIdentity() }));
      expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
      expect(sendText.mock.calls.map((c) => c[1])).toHaveLength(2);
      expect(sendText.mock.calls[0]![1]).toContain("startup orientation challenge");
      expect(sendText.mock.calls[1]![1]).toBe(STARTUP_PROOF_INSTRUCTION_LINE);
      expect(deriveOriented(db, seed.nodeId)).toBe("missing");
    });

    it.each(["bundled", "standalone"] as const)("skips the reminder when Claude submits the %s challenge before the reminder", async prompt => {
      const seed = seedSession();
      const store = new AgentActivityStore({ db, eventBus });
      let staged = "";
      const sendText = vi.fn(async (_session: string, text: string) => {
        staged = text;
        return { ok: true as const };
      });
      const sendKeys = vi.fn(async () => {
        const [command, challengeId, answer] = staged.match(/rig startup-proof submit --challenge-id (\w+) --answer (\w+)/) ?? [];
        if (command) {
          expect(verifyStartupProof({ store, eventBus }, { nodeId: seed.nodeId, challengeId, answer }).ok).toBe(true);
        }
        return { ok: true as const };
      });
      const startupActions = prompt === "bundled" ? challengeAndIdentity() : challengeAndIdentity().slice(0, 1);
      const result = await createOrchestrator({ tmux: mockTmux({ sendText, sendKeys }) }).startNode(makeInput(seed, { startupActions }));

      expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
      expect(deriveOriented(db, seed.nodeId)).toBe("verified");
      expect(sendText.mock.calls.map(([, text]) => text)).not.toContain(STARTUP_PROOF_INSTRUCTION_LINE);
    });

    it("skips the reminder when Claude proves the challenge during the pre-paste readiness check", async () => {
      const seed = seedSession();
      const store = new AgentActivityStore({ db, eventBus });
      const sendText = vi.fn(async (_session: string, _text: string) => ({ ok: true as const }));
      let promptObserved = false;
      const capturePaneContent = vi.fn(async () => {
        promptObserved = true;
        return "❯ \n────────────────────\n⏵⏵ accept edits on (shift+tab to cycle)\n";
      });
      const adapter = mockAdapter({ checkReady: vi.fn(async () => {
        if (promptObserved && deriveOriented(db, seed.nodeId) === "missing") {
          const [, challengeId, answer] = sendText.mock.calls[0]![1]
            .match(/rig startup-proof submit --challenge-id (\w+) --answer (\w+)/)!;
          expect(verifyStartupProof({ store, eventBus }, { nodeId: seed.nodeId, challengeId, answer }).ok).toBe(true);
        }
        return { ready: true };
      }) });
      const result = await createOrchestrator({ tmux: mockTmux({ sendText, capturePaneContent }) })
        .startNode(makeInput(seed, { adapter, startupActions: challengeAndIdentity() }));

      expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
      expect(deriveOriented(db, seed.nodeId)).toBe("verified");
      expect(sendText.mock.calls.map(([, text]) => text)).not.toContain(STARTUP_PROOF_INSTRUCTION_LINE);
    });

    it("still sends a reminder when only a previous challenge was verified", async () => {
      const { seed } = seedVerifiedProof();
      const sendText = vi.fn(async (_session: string, _text: string) => ({ ok: true as const }));
      const result = await createOrchestrator({ tmux: mockTmux({ sendText }) }).startNode(makeInput(seed, { startupActions: challengeAndIdentity() }));

      expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
      expect(deriveOriented(db, seed.nodeId)).toBe("missing");
      expect(sendText.mock.calls.map(([, text]) => text)).toContain(STARTUP_PROOF_INSTRUCTION_LINE);
    });

    it("sends no line to a Codex seat, which already acts on the pasted challenge", async () => {
      const seed = seedSession();
      const sendText = vi.fn(async (_session: string, _text: string) => ({ ok: true as const }));
      await createOrchestrator({ tmux: mockTmux({ sendText }) }).startNode(makeInput(seed, {
        adapter: mockAdapter({ runtime: "codex" }), startupActions: challengeAndIdentity(),
      }));
      expect(sendText.mock.calls.map((c) => c[1])).not.toContain(STARTUP_PROOF_INSTRUCTION_LINE);
    });

    it("sends no line when no challenge was issued", async () => {
      const seed = seedSession();
      const sendText = vi.fn(async (_session: string, _text: string) => ({ ok: true as const }));
      await createOrchestrator({ tmux: mockTmux({ sendText }) }).startNode(makeInput(seed, { startupActions: [makeIdentityAction()] }));
      expect(sendText.mock.calls.map((c) => c[1])).not.toContain(STARTUP_PROOF_INSTRUCTION_LINE);
    });

    it("a line that fails to send is a submission warning; the seat is still ready", async () => {
      const seed = seedSession();
      const sendText = vi.fn(async (_session: string, text: string) => text === STARTUP_PROOF_INSTRUCTION_LINE
        ? { ok: false as const, message: "fixture send failure" }
        : { ok: true as const });
      const result = await createOrchestrator({ tmux: mockTmux({ sendText } as unknown as Partial<TmuxAdapter>) }).startNode(makeInput(seed, { startupActions: challengeAndIdentity() }));
      expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
      expect(result.ok && result.submission?.reasons).toContain("Startup proof instruction was not delivered: fixture send failure");
    });
  });

  // OPR.0.4.3.06 — a resumed restore is NOT re-challenged (oriented stays n-a).
  it("runs a terminal startup command without sending agent-orientation prose to its shell", async () => {
    const seed = seedSession();
    const sendText = vi.fn(async () => ({ ok: true as const }));
    const orch = createOrchestrator({ tmux: mockTmux({ sendText }) });
    await orch.startNode(makeInput(seed, {
      adapter: mockAdapter({ runtime: "terminal" }),
      startupActions: [makeAction({ type: "startup_proof", value: "authenticated" }), makeAction({ type: "send_text", value: "rig tui" })],
    }));
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(sendText).toHaveBeenCalledWith("r01-impl", "rig tui");
    expect(deriveOriented(db, seed.nodeId)).toBe("n-a");
  });

  it("does NOT challenge a resumed restore (oriented=n-a)", async () => {
    const seed = seedSession();
    const orch = createOrchestrator();
    await orch.startNode(makeInput(seed, {
      startupActions: [makeAction({ type: "startup_proof", value: "authenticated" }), makeIdentityAction()],
      isRestore: true,
      resumeToken: "claude-session-123",
    }));
    const challenged = db.prepare("SELECT COUNT(*) AS n FROM events WHERE node_id = ? AND type = 'node.startup_challenged'").get(seed.nodeId) as { n: number };
    expect(challenged.n).toBe(0);
    expect(deriveOriented(db, seed.nodeId)).toBe("n-a");
  });

  it.each([false, true])("identity-only startup asks for readiness with guidance files=%s and adds no proof exercise", async (withFiles) => {
    const seed = seedSession();
    const adapter = mockAdapter();
    const result = await createOrchestrator().startNode(makeInput(seed, {
      adapter,
      startupActions: [makeIdentityAction()],
      resolvedStartupFiles: withFiles ? [{ path: "role.md", absolutePath: "/tmp/role.md", ownerRoot: "/tmp", deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start"] }] : [],
    }));
    expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(adapter.project).toHaveBeenCalledOnce();
    expect(adapter.checkReady).toHaveBeenCalledTimes(2);
    expect(tmux.sendText).toHaveBeenCalledExactlyOnceWith("r01-impl", expect.stringContaining(makeIdentityAction().value));
    const prompt = vi.mocked(tmux.sendText).mock.calls[0]?.[1];
    expect(prompt).toContain("OpenRig-generated identity context (not a project task):");
    expect(prompt).toContain("run rig whoami --json and reply with your identity and readiness for an assignment");
    // It typed its input: the ready event says so, and the hook bridge keeps waiting for that turn's Stop.
    const ready = db.prepare("SELECT payload FROM events WHERE type = 'node.startup_ready' AND node_id = ? ORDER BY seq DESC LIMIT 1").get(seed.nodeId) as { payload: string };
    expect(JSON.parse(ready.payload).inputSent).toBe(true);
    expect(deriveOriented(db, seed.nodeId)).toBe("n-a");
    const row = db.prepare("SELECT payload FROM events WHERE type='node.startup_pending'").get() as { payload: string };
    expect(JSON.parse(row.payload).startupProof).toEqual({ mode: "none", source: "default" });
  });

  function seedVerifiedProof() {
    const seed = seedSession();
    const store = new AgentActivityStore({ db, eventBus });
    const challenge = issueStartupChallenge(eventBus, { ...seed, contractSource: "prior occupant" });
    const submit = () => verifyStartupProof({ store, eventBus }, {
      nodeId: seed.nodeId, challengeId: challenge.challengeId, answer: challenge.expectedAnswer,
    });
    expect(submit().ok).toBe(true);
    expect(deriveOriented(db, seed.nodeId)).toBe("verified");
    return { seed, submit };
  }

  // #4527: a seat that never started resumes as usual and starts fresh only on its runtime's own report that the
  // conversation doesn't exist. The runtime looks in the home it actually uses, so nothing here reads a home.
  describe("#4527 freshOnMissingConversation", () => {
    const missing = { ok: false as const, error: "Claude resume failed: no conversation found for the requested session",
      recovery: "retry_fresh" as const, missingConversation: true as const };
    // The contained resume replays nothing; the seat's fresh-start inputs are what a fresh launch of it has.
    const freshBinding = { ...makeBinding(), cwd: "/seat/fresh" };
    const freshInputs = () => ({ binding: freshBinding, plan: emptyPlan(), resolvedStartupFiles: [],
      startupActions: [makeAction({ type: "send_text", value: "the seat's role text" })], refreshClaudeFragments: true });
    async function start(first: Awaited<ReturnType<RuntimeAdapter["launchHarness"]>>, withFresh: boolean) {
      const seed = seedSession();
      const launch = vi.fn<RuntimeAdapter["launchHarness"]>().mockResolvedValue({ ok: true });
      launch.mockResolvedValueOnce(first);
      const freshOnMissingConversation = vi.fn(freshInputs);
      const result = await createOrchestrator().startNode(makeInput(seed, {
        isRestore: true, resumeToken: "assigned-id", resumeType: "claude_id", allowFreshFallback: false,
        adapter: mockAdapter({ launchHarness: launch }), ...(withFresh ? { freshOnMissingConversation } : {}),
      }));
      return { result, launch, freshOnMissingConversation };
    }

    it("starts fresh when the runtime reports the conversation missing, with the seat's fresh-start inputs and no earlier-session recap", async () => {
      const { result, launch, freshOnMissingConversation } = await start(missing, true);
      expect(launch).toHaveBeenCalledTimes(2);
      expect(launch.mock.calls[0]![1].resumeToken).toBe("assigned-id");
      expect(launch.mock.calls[1]![1].resumeToken).toBeUndefined();
      expect(freshOnMissingConversation).toHaveBeenCalledOnce();
      // The fresh start ran with the seat's own binding and actions, which the resume's emptied plan didn't have.
      expect(launch.mock.calls[1]![0].cwd).toBe("/seat/fresh");
      expect(vi.mocked(tmux.sendText).mock.calls.map(call => call[1])).toContain("the seat's role text");
      expect(result).toMatchObject({ ok: true, continuityOutcome: "fresh", freshAfterMissingConversation: true });
      expect((result.warnings ?? []).filter(w => w.includes("earlier-session recap"))).toEqual([]);
    });

    const failedFreshNote = "its runtime found no conversation to resume, so a fresh start was made instead, and it failed.";
    it("says a fresh start was made when that fresh start fails", async () => {
      const note = failedFreshNote;
      const seed = seedSession();
      const launch = vi.fn<RuntimeAdapter["launchHarness"]>()
        .mockResolvedValueOnce(missing).mockResolvedValueOnce({ ok: false, error: "fresh launch failed" });
      const failed = await createOrchestrator().startNode(makeInput(seed, {
        isRestore: true, resumeToken: "assigned-id", resumeType: "claude_id", allowFreshFallback: false,
        adapter: mockAdapter({ launchHarness: launch }), freshOnMissingConversation: freshInputs,
      }));
      expect(launch).toHaveBeenCalledTimes(2);
      expect(failed.ok).toBe(false);
      expect(failed).not.toHaveProperty("freshAfterMissingConversation");
      expect((failed.warnings ?? []).filter(w => w.includes(note))).toHaveLength(1);
    });

    it("adds no such note when the fresh start completes: it carries its own marker, and restore says it started fresh", async () => {
      const { result } = await start(missing, true);
      expect(result).toMatchObject({ ok: true, freshAfterMissingConversation: true });
      expect((result.warnings ?? []).filter(w => w.includes(failedFreshNote))).toEqual([]);
    });

    // Thread AqoHq: the fresh start runs in the fresh-start context, not the restore it began as, so an action that applies
    // only to a fresh start, or isn't idempotent, still runs.
    it("runs the fresh start as a fresh start: fresh-only and non-idempotent actions run", async () => {
      const seed = seedSession();
      const launch = vi.fn<RuntimeAdapter["launchHarness"]>().mockResolvedValue({ ok: true });
      launch.mockResolvedValueOnce(missing);
      const result = await createOrchestrator().startNode(makeInput(seed, {
        isRestore: true, resumeToken: "assigned-id", resumeType: "claude_id", allowFreshFallback: false,
        adapter: mockAdapter({ launchHarness: launch }),
        freshOnMissingConversation: () => ({ ...freshInputs(), startupActions: [
          makeAction({ type: "send_text", value: "fresh-only text", appliesOn: ["fresh_start"] }),
          makeAction({ type: "send_text", value: "once-only text", idempotent: false }),
        ] }),
      }));
      expect(result).toMatchObject({ ok: true, freshAfterMissingConversation: true });
      const sent = vi.mocked(tmux.sendText).mock.calls.map(call => call[1]);
      expect(sent).toContain("fresh-only text");
      expect(sent).toContain("once-only text");
    });

    it("resumes when the runtime finds the conversation, in whatever home it keeps it (a launch wrapper's, say), replaying nothing", async () => {
      // A managed Claude resume that worked returns the identity it resumed.
      const { result, launch, freshOnMissingConversation } = await start({ ok: true, resumeToken: "assigned-id", resumeType: "claude_id" }, true);
      expect(launch).toHaveBeenCalledOnce();
      expect(freshOnMissingConversation).not.toHaveBeenCalled();
      expect(vi.mocked(tmux.sendText).mock.calls.map(call => call[1])).not.toContain("the seat's role text");
      expect(result).toMatchObject({ ok: true, continuityOutcome: "resumed" });
      expect(result).not.toHaveProperty("freshAfterMissingConversation");
    });

    it("a missing conversation fails as before when the seat's fresh-start inputs can't be had", async () => {
      const seed = seedSession();
      const launch = vi.fn<RuntimeAdapter["launchHarness"]>().mockResolvedValueOnce(missing);
      const result = await createOrchestrator().startNode(makeInput(seed, {
        isRestore: true, resumeToken: "assigned-id", resumeType: "claude_id", allowFreshFallback: false,
        adapter: mockAdapter({ launchHarness: launch }), freshOnMissingConversation: () => null,
      }));
      expect(launch).toHaveBeenCalledOnce();
      expect(result).toMatchObject({ ok: false, missingConversation: true });
    });

    it.each([
      ["the pane went back to its shell", { ok: false as const, error: "Claude resume failed: pane returned to shell instead of entering Claude", recovery: "retry_fresh" as const }],
      ["the runtime needs a sign-in", { ok: false as const, error: "Claude needs sign-in", recovery: "attention_required" as const }],
      ["the launch fails outright", { ok: false as const, error: "tmux send failed" }],
    ])("doesn't start fresh when %s", async (_case, failure) => {
      const { result, launch } = await start(failure, true);
      expect(launch).toHaveBeenCalledOnce();
      expect(result.ok).toBe(false);
    });

    it("without it, a missing conversation fails as before", async () => {
      const { result, launch } = await start(missing, false);
      expect(launch).toHaveBeenCalledOnce();
      expect(result).toMatchObject({ ok: false, missingConversation: true });
    });

    // #3245: the fresh-start binding doesn't carry launch.claude_sideload, so the fresh launch gets the setting this start
    // read, as the resume it replaces did: off, it launches without OpenRig's plugin folders.
    it.each([false, true])("the fresh start launches with the launch.claude_sideload this start read (%s)", async (claudeSideload) => {
      const seed = seedSession();
      const launch = vi.fn<RuntimeAdapter["launchHarness"]>().mockResolvedValue({ ok: true });
      launch.mockResolvedValueOnce(missing);
      const result = await createOrchestrator().startNode(makeInput(seed, {
        claudeSideload, isRestore: true, resumeToken: "assigned-id", resumeType: "claude_id", allowFreshFallback: false,
        adapter: mockAdapter({ launchHarness: launch }), freshOnMissingConversation: freshInputs,
      }));
      expect(result).toMatchObject({ ok: true, freshAfterMissingConversation: true });
      expect(launch).toHaveBeenCalledTimes(2);
      expect(launch.mock.calls[0]![0].claudeSideload).toBe(claudeSideload);
      expect(launch.mock.calls[1]![0].cwd).toBe("/seat/fresh");
      expect(launch.mock.calls[1]![0].claudeSideload).toBe(claudeSideload);
    });
  });

  // An agent that has exited to its shell would get startup input as shell commands. With tmux naming a shell in front and
  // the pane's own shell proven idle there, nothing is typed and the input is held with the reason. Anything short of that
  // proof types as before.
  describe("startup input to an agent that has exited to its shell", () => {
    const init = { pid: 1, ppid: 0, pgid: 1, tpgid: -1, executableName: "systemd", command: "/sbin/init", startedAt: "Sat Jan  1 11:00:00 2000" };
    const shell = (foreground = 4242) => ({ pid: 4242, ppid: 1, pgid: 4242, tpgid: foreground, executableName: "bash", command: "-bash",
      startedAt: "Sat Jan  1 12:00:00 2000" });
    const job = { pid: 4300, ppid: 4242, pgid: 4300, tpgid: 4300, executableName: "vim", command: "vim notes.md", startedAt: "Sat Jan  1 12:01:00 2000" };
    const roleFile: ResolvedStartupFile = { path: "role.md", absolutePath: "/fixture/role.md", ownerRoot: "/fixture", deliveryHint: "send_text",
      required: true, appliesOn: ["fresh_start", "restore"] };
    function start(runtime: string, paneCommand: string | (() => string), listProcesses: () => Promise<unknown[]>, overrides: Partial<StartupInput> = {},
      adapterFor: (tmux: TmuxAdapter) => Partial<RuntimeAdapter> = () => ({})) {
      const seed = seedSession();
      const target = mockTmux({ getPaneCommand: vi.fn(async () => typeof paneCommand === "function" ? paneCommand() : paneCommand) });
      const adapter = mockAdapter({ runtime, launchHarness: vi.fn(async () => ({ ok: true as const,
        ...(runtime === "codex" ? { resumeToken: "fresh-token", resumeType: "codex_id" } : {}) })), ...adapterFor(target) });
      const orchestrator = new StartupOrchestrator({ db, sessionRegistry, eventBus, tmuxAdapter: target,
        readinessSettings: { resolveOne: () => ({ value: 30, source: "default", defaultValue: 30 }) } as unknown as Pick<SettingsStore, "resolveOne">,
        sleep: async () => {}, listProcesses: listProcesses as never });
      return { seed, target, adapter, result: orchestrator.startNode(makeInput(seed, { adapter, startupActions: [makeIdentityAction()], ...overrides })) };
    }
    const errorsOf = (result: StartupResult) => (result.ok ? [] : result.errors).join(" ");

    it.each(["codex", "claude-code"])("%s: the startup input isn't typed into the shell; it's held with the reason", async (runtime) => {
      const { target, result } = start(runtime, "bash", async () => [init, shell()]);
      const started = await result;
      expect(target.sendText).not.toHaveBeenCalled();
      expect(target.sendKeys).not.toHaveBeenCalled();
      expect(started.ok).toBe(false);
      expect(errorsOf(started)).toContain(`The ${runtime} agent in r01-impl has exited to its shell, so this startup input wasn't typed`);
    });

    // The held start's harness is gone and its pane is a shell, as when readiness sees the agent return there. With nothing
    // else under that shell, the failure records it so, and a fresh launch replaces the shell without --stop. Its reason
    // for not continuing is the exit, not input that may be in an input box: nothing was typed.
    const background = { pid: 4301, ppid: 4242, pgid: 4301, tpgid: 4242, executableName: "sleep", command: "sleep 600",
      startedAt: "Sat Jan  1 12:01:00 2000" };
    it.each([
      ["nothing else runs under the shell", [init, shell()], "returned_to_shell"],
      ["a job runs in the background under the shell", [init, shell(), background], undefined],
    ])("a start held because its agent exited, when %s, says so and marks the shell for a fresh launch only when empty", async (_case, rows, code) => {
      const { seed, target, result } = start("codex", "bash", async () => rows);
      expect(await result).toMatchObject({ ok: false, startupStatus: "attention_required" });
      expect(target.sendText).not.toHaveBeenCalled();
      const failure = getLatestStartupFailedEvent(db, seed.nodeId, seed.sessionId);
      expect(failure?.readinessCode).toBe(code);
      expect(failure?.notContinuable).toBe("the seat's agent exited to its shell, so its startup can't be continued; launch the seat to start it again");
    });

    // Codex types its own startup files. The real adapter runs here, with the pane's reading changed by what it types.
    const codexFiles = (names: string[]) => names.map((name) => ({ ...roleFile, path: name, absolutePath: `/fixture/${name}` }));
    function realCodex(onEnter: () => void = () => {}) {
      const contents: Record<string, string> = { "/fixture/first.md": "first file", "/fixture/second.md": "second file", "/fixture/role.md": "role file" };
      return (tmux: TmuxAdapter) => {
        const typing = { ...tmux, sendKeys: async (target: string, keys: string[]) => { const sent = await tmux.sendKeys(target, keys); onEnter(); return sent; } } as TmuxAdapter;
        const real = new CodexRuntimeAdapter({ tmux: typing, sleep: async () => {}, listProcesses: () => [], fsOps: {
          readFile: (p) => { if (p in contents) return contents[p]!; throw new Error(`fixture: no ${p}`); },
          writeFile: () => {}, exists: (p) => p in contents, mkdirp: () => {}, listFiles: () => [], homedir: "/fixture-home" } });
        return { deliverStartup: vi.fn(real.deliverStartup.bind(real)) };
      };
    }

    it("a startup file the Codex adapter types itself isn't typed when the agent has exited, and the start needs attention", async () => {
      const { target, result } = start("codex", "bash", async () => [init, shell()], { resolvedStartupFiles: codexFiles(["role.md"]), startupActions: [] },
        realCodex());
      const started = await result;
      expect(target.sendText).not.toHaveBeenCalled();
      expect(started).toMatchObject({ ok: false, startupStatus: "attention_required" });
      expect(errorsOf(started)).toContain("The codex agent in r01-impl has exited to its shell");
    });

    it("an agent that exits between two startup files Codex types itself gets the first and not the second", async () => {
      const codex = { pid: 4242, ppid: 1, pgid: 4242, tpgid: 4242, executableName: "codex", command: "codex", argv: ["codex"],
        startedAt: "Sat Jan  1 12:00:00 2000" };
      let exited = false;
      const { target, result } = start("codex", () => exited ? "bash" : "codex", async () => exited ? [init, shell()] : [init, codex],
        { resolvedStartupFiles: codexFiles(["first.md", "second.md"]), startupActions: [] }, realCodex(() => { exited = true; }));
      const started = await result;
      expect(target.sendText).toHaveBeenCalledWith("r01-impl", "first file");
      expect(target.sendText).not.toHaveBeenCalledWith("r01-impl", "second file");
      expect(target.sendKeys).toHaveBeenCalledTimes(1);
      expect(started).toMatchObject({ ok: false, startupStatus: "attention_required" });
      expect(errorsOf(started)).toContain("The codex agent in r01-impl has exited to its shell, so this startup input wasn't typed");
    });

    it("an agent in front still gets its startup input", async () => {
      const codex = { pid: 4242, ppid: 1, pgid: 4242, tpgid: 4242, executableName: "codex", command: "codex", argv: ["codex"],
        startedAt: "Sat Jan  1 12:00:00 2000" };
      const { target, result } = start("codex", "codex", async () => [init, codex]);
      expect(await result).toMatchObject({ ok: true });
      expect(target.sendText).toHaveBeenCalledWith("r01-impl", expect.stringContaining("dev-impl@test-rig"));
    });

    it("a shell running a job in front still gets its startup input (no proof the agent is gone)", async () => {
      // No Codex runs here, so the start's own runtime check at its end still fails; only the typing is in question.
      const { target, result } = start("codex", "bash", async () => [init, shell(4300), job]);
      expect(errorsOf(await result)).not.toContain("has exited to its shell");
      expect(target.sendText).toHaveBeenCalledWith("r01-impl", expect.stringContaining("dev-impl@test-rig"));
    });

    it("a process table that can't be read still types as before", async () => {
      const { target, result } = start("codex", "bash", async () => { throw new Error("fixture: ps unavailable"); });
      expect(await result).toMatchObject({ ok: true });
      expect(target.sendText).toHaveBeenCalledWith("r01-impl", expect.stringContaining("dev-impl@test-rig"));
    });

    it("a terminal seat's shell is its runtime: its startup text is typed there as before", async () => {
      const { target, result } = start("terminal", "bash", async () => [init, shell()],
        { startupActions: [makeAction({ type: "send_text", value: "npm run dev" })] });
      expect(await result).toMatchObject({ ok: true });
      expect(target.sendText).toHaveBeenCalledWith("r01-impl", "npm run dev");
    });
  });

  describe.each(["fresh", "fresh-fallback"] as const)("%s lean proof boundary", (mode) => {
    const launchInput = mode === "fresh-fallback"
      ? { isRestore: true, resumeToken: "stale-token", allowFreshFallback: true }
      : {};
    function launchAdapter() {
      const launch = vi.fn<RuntimeAdapter["launchHarness"]>().mockResolvedValue({ ok: true });
      if (mode === "fresh-fallback") {
        launch.mockResolvedValueOnce({ ok: false, recovery: "retry_fresh", error: "stale resume" });
      }
      return launch;
    }

    it.each(["ready", "attention", "timeout", "throws"] as const)("retires verified proof before readiness %s", async (readiness) => {
      const { seed, submit } = seedVerifiedProof();
      const observedAtReadiness: string[] = [];
      const adapter = mockAdapter({
        launchHarness: launchAdapter(),
        checkReady: vi.fn(async () => {
          observedAtReadiness.push(deriveOriented(db, seed.nodeId));
          if (readiness === "throws") throw new Error("fixture readiness error");
          if (readiness === "attention") return { ready: false, code: "login_required", reason: "fixture login" };
          return { ready: readiness === "ready", reason: "fixture timeout" };
        }),
      });
      const result = await createOrchestrator().startNode(makeInput(seed, {
        ...launchInput, adapter, readinessTimeoutMs: 0,
        startupActions: [makeAction({ type: "startup_proof", value: "none" })],
      }));
      expect(result.startupStatus).toBe(readiness === "ready" ? "ready" : readiness === "attention" ? "attention_required" : "failed");
      expect(adapter.launchHarness).toHaveBeenCalledTimes(mode === "fresh-fallback" ? 2 : 1);
      expect(observedAtReadiness.length).toBeGreaterThan(0);
      expect(observedAtReadiness.every(value => value === "n-a")).toBe(true);
      expect(deriveOriented(db, seed.nodeId)).toBe("n-a");
      expect(submit()).toMatchObject({ ok: false, code: "challenge_stale" });
      expect(db.prepare("SELECT count(*) AS n FROM events WHERE type='node.startup_proof_skipped'").get()).toEqual({ n: 1 });
      expect(db.prepare("SELECT count(*) AS n FROM events WHERE type='node.startup_proof_verified'").get()).toEqual({ n: 1 });
    });

    it.each(["failed", "throws"] as const)("preserves verified proof when replacement launch %s", async (failure) => {
      const { seed, submit } = seedVerifiedProof();
      const launch = launchAdapter();
      if (failure === "throws") launch.mockRejectedValue(new Error("fixture launch error"));
      else launch.mockResolvedValue({ ok: false, error: "fixture launch failed" });
      const adapter = mockAdapter({ launchHarness: launch });
      const result = await createOrchestrator().startNode(makeInput(seed, { ...launchInput, adapter }));
      expect(result.startupStatus).toBe("failed");
      expect(launch).toHaveBeenCalledTimes(mode === "fresh-fallback" ? 2 : 1);
      expect(adapter.checkReady).not.toHaveBeenCalled();
      expect(deriveOriented(db, seed.nodeId)).toBe("verified");
      expect(submit().ok).toBe(true);
      expect(db.prepare("SELECT count(*) AS n FROM events WHERE type='node.startup_proof_skipped'").get()).toEqual({ n: 0 });
    });
  });

  it.each(["resume", "adopt"] as const)("preserves verified proof when %s needs readiness attention", async (mode) => {
    const { seed, submit } = seedVerifiedProof();
    const adapter = mockAdapter({ checkReady: vi.fn(async () => ({ ready: false, code: "login_required" })) });
    const result = await createOrchestrator().startNode(makeInput(seed, {
      adapter, isRestore: true,
      ...(mode === "resume" ? { resumeToken: "existing-token" } : { skipHarnessLaunch: true }),
      startupActions: [makeAction({ type: "startup_proof", value: "none" })],
    }));
    expect(result.startupStatus).toBe("attention_required");
    expect(deriveOriented(db, seed.nodeId)).toBe("verified");
    expect(submit().ok).toBe(true);
    expect(db.prepare("SELECT count(*) AS n FROM events WHERE type='node.startup_proof_skipped'").get()).toEqual({ n: 0 });
  });

  it("rejects unknown persisted proof selection before projection or launch", async () => {
    const seed = seedSession();
    const adapter = mockAdapter();
    const result = await createOrchestrator().startNode(makeInput(seed, {
      adapter, startupActions: [makeAction({ type: "startup_proof", value: "quiz" })],
    }));
    expect(result).toMatchObject({ ok: false, startupStatus: "failed" });
    expect(adapter.project).not.toHaveBeenCalled();
    expect(adapter.launchHarness).not.toHaveBeenCalled();
    expect(tmux.sendText).not.toHaveBeenCalled();
  });

  // T10: launcher does not mark ready before actions complete
  it("startup_status stays pending until orchestrator completes", async () => {
    const seed = seedSession();
    // After NodeLauncher creates session, startupStatus is pending (default from AS-T00)
    const row = db.prepare("SELECT startup_status FROM sessions WHERE id = ?").get(seed.sessionId) as { startup_status: string };
    expect(row.startup_status).toBe("pending"); // launcher left it as default

    // Only after orchestrator.startNode completes does it become ready
    const orch = createOrchestrator();
    await orch.startNode(makeInput(seed));
    const afterRow = db.prepare("SELECT startup_status FROM sessions WHERE id = ?").get(seed.sessionId) as { startup_status: string };
    expect(afterRow.startup_status).toBe("ready");
  });

  // T11: retrying failed startup does not duplicate irreversible work
  it("retry-as-restore skips non-idempotent fresh_start actions", async () => {
    const seed = seedSession();

    // First attempt: fails during action (non-idempotent action executes then something else fails)
    // Ready on both attempts. Readiness is also read between startup sends (a refused turn holds the rest).
    const failAdapter = mockAdapter({ checkReady: vi.fn(async () => ({ ready: true })) });
    // OPR.0.4.3.06 — text-aware mock (robust to the extra orientation-challenge
    // send on fresh continuity): everything succeeds except the FIRST /configure
    // (attempt 1's second action), which fails as before.
    let configureSeen = 0;
    const failTmux = mockTmux({
      sendText: vi.fn(async (_target: string, text: string) => {
        if (text === "/configure") {
          configureSeen++;
          if (configureSeen === 1) return { ok: false as const, message: "second action fails" };
        }
        return { ok: true as const };
      }),
    });

    const orch = createOrchestrator(failTmux);
    const actions: StartupAction[] = [
      makeAction({ value: "/setup-once", idempotent: false, phase: "after_ready", appliesOn: ["fresh_start"] }),
      makeAction({ value: "/configure", idempotent: true, phase: "after_ready", appliesOn: ["fresh_start", "restore"] }),
    ];

    // First attempt fails on second action
    const r1 = await orch.startNode(makeInput(seed, { adapter: failAdapter, startupActions: actions, isRestore: false }));
    expect(r1.ok).toBe(false);

    // Retry as restore — non-idempotent /setup-once should be skipped
    const r2 = await orch.startNode(makeInput(seed, { adapter: failAdapter, startupActions: actions, isRestore: true }));
    expect(r2.ok).toBe(true);

    // /setup-once was called once (first attempt only), /configure called in retry
    const calls = (failTmux.sendText as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1]);
    expect(calls.filter((c: string) => c === "/setup-once")).toHaveLength(1);
  });

  // T12a: fresh-start-only startup files skipped on restore
  it("fresh-start-only startup files skipped on restore", async () => {
    const seed = seedSession();
    const adapter = mockAdapter();
    const files: ResolvedStartupFile[] = [
      { path: "fresh.md", absolutePath: "/rig/fresh.md", ownerRoot: "/rig", deliveryHint: "auto", required: true, appliesOn: ["fresh_start"] },
      { path: "always.md", absolutePath: "/rig/always.md", ownerRoot: "/rig", deliveryHint: "auto", required: true, appliesOn: ["fresh_start", "restore"] },
    ];
    const orch = createOrchestrator();
    await orch.startNode(makeInput(seed, { adapter, resolvedStartupFiles: files, isRestore: true }));

    // Only "always.md" should be delivered, not "fresh.md"
    const deliverCalls = (adapter.deliverStartup as ReturnType<typeof vi.fn>).mock.calls;
    expect(deliverCalls).toHaveLength(1);
    const deliveredFiles = deliverCalls[0][0] as ResolvedStartupFile[];
    expect(deliveredFiles).toHaveLength(1);
    expect(deliveredFiles[0]!.path).toBe("always.md");
  });

  // T12b: emits correct lifecycle events
  it("emits startup_pending and startup_ready events", async () => {
    const seed = seedSession();
    const events: string[] = [];
    eventBus.subscribe((e) => events.push(e.type));

    const orch = createOrchestrator();
    await orch.startNode(makeInput(seed));

    expect(events).toContain("node.startup_pending");
    expect(events).toContain("node.startup_ready");
    expect(events.indexOf("node.startup_pending")).toBeLessThan(events.indexOf("node.startup_ready"));
  });

  // NS-T04: resolveConcreteHint shared resolver
  it("resolveConcreteHint: SKILL.md path → skill_install", () => {
    expect(resolveConcreteHint("skills/my-skill/SKILL.md", "some content")).toBe("skill_install");
  });

  it("resolveConcreteHint: content starting with # SKILL → skill_install", () => {
    expect(resolveConcreteHint("custom.txt", "# SKILL Some tool")).toBe("skill_install");
  });

  it("resolveConcreteHint: .md file → guidance_merge", () => {
    expect(resolveConcreteHint("role.md", "You are a developer")).toBe("guidance_merge");
  });

  it("resolveConcreteHint: non-.md file → send_text", () => {
    expect(resolveConcreteHint("config.yaml", "key: value")).toBe("send_text");
  });

  // NS-T04: skipHarnessLaunch
  it("skipHarnessLaunch: true skips launchHarness entirely", async () => {
    const seed = seedSession();
    const launchSpy = vi.fn(async () => ({ ok: true as const }));
    const adapter = mockAdapter({ launchHarness: launchSpy });
    const orch = createOrchestrator();
    const result = await orch.startNode(makeInput(seed, { adapter, skipHarnessLaunch: true }));
    expect(result.ok).toBe(true);
    expect(launchSpy).not.toHaveBeenCalled();
  });

  // NS-T04: launchHarness failure → startup_failed
  it("launchHarness failure transitions to startup_failed", async () => {
    const seed = seedSession();
    const adapter = mockAdapter({
      launchHarness: vi.fn(async () => ({ ok: false as const, error: "harness crash" })),
    });
    const orch = createOrchestrator();
    const result = await orch.startNode(makeInput(seed, { adapter }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.includes("harness crash"))).toBe(true);
    }
  });

  // A resume whose conversation came back to Claude's login refusal waits for its person to sign in: attention_required with
  // the sign-in step, never "Harness launch failed", and the real probe still persisted.
  it.each(["available", "error", "timeout"] as const)("persists the real Claude launch probe on startup_failed with geometry=%s (#1480), the resume waiting for sign-in", async geometry => {
    const missingGeometry = geometry !== "available";
    const seed = seedSession();
    const content = "❯ fixture-private-startup-prompt\n● Login expired · Please run /login\n\n❯";
    const tmux = mockTmux({
      getPaneCommand: vi.fn(async () => "claude"),
      capturePaneContent: vi.fn(async () => content),
      listPanes: vi.fn(async () => {
        if (geometry === "timeout") return new Promise<never>(() => {});
        if (geometry === "error") throw new Error("fixture-private-geometry-error");
        return [{ id: "%1", index: 0, cwd: "/project", width: 100, height: 30, active: true }];
      }),
    });
    const adapter = new ClaudeCodeAdapter({ tmux, sleep: async () => {}, fsOps: {
      readFile: () => { throw new Error("fixture file missing"); },
      writeFile: () => {}, exists: () => false, mkdirp: () => {}, copyFile: () => {}, listFiles: () => [],
    } });
    const result = await createOrchestrator(tmux).startNode(makeInput(seed, {
      adapter, binding: { ...makeBinding(), cwd: "/project" },
      isRestore: true, resumeToken: "saved-conversation", resumeType: "claude_id", allowFreshFallback: false,
    }));
    const probe = {
      status: "failed", code: "login_required", loginRefusal: { message: "Login expired · Please run /login", row: "response" },
      capture: { lines: 4, bytes: Buffer.byteLength(content), sha256: createHash("sha256").update(content).digest("hex"), columns: missingGeometry ? null : 100, rows: missingGeometry ? null : 30 },
    };
    expect(result).toMatchObject({ ok: false, startupStatus: "attention_required", evidence: "● Login expired · Please run /login",
      errors: ["Harness launch requires attention: The resumed Claude conversation's latest reply is Claude's login refusal "
        + "(\"Login expired · Please run /login\"). If this seat isn't signed in, open its terminal and run /login there. The conversation "
        + "was kept, and nothing was typed into it."], probe });
    expect(sessionRegistry.getSessionsForRig(seed.rigId).find(s => s.id === seed.sessionId)?.startupStatus).toBe("attention_required");
    const events = db.prepare("SELECT payload FROM events WHERE type = 'node.startup_failed'").all() as { payload: string }[];
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]!.payload)).toMatchObject({ rigId: seed.rigId, nodeId: seed.nodeId, sessionId: seed.sessionId,
      requestedResumeToken: "saved-conversation", stage: "harness_launch", probe });
    expect(JSON.parse(events[0]!.payload).probe).toEqual(probe);
    expect(events[0]!.payload).not.toContain("fixture-private");
    expect(JSON.stringify(result)).not.toContain("fixture-private-startup-prompt");
  });

  // NS-T04: launchHarness persists resume token
  it("launchHarness resume token persisted to session", async () => {
    const seed = seedSession();
    const adapter = mockAdapter({
      launchHarness: vi.fn(async () => ({ ok: true as const, resumeToken: "sess-xyz", resumeType: "claude_id" })),
    });
    const orch = createOrchestrator();
    await orch.startNode(makeInput(seed, { adapter }));

    const sessions = sessionRegistry.getSessionsForRig(seed.rigId);
    const session = sessions.find((s) => s.id === seed.sessionId);
    expect(session!.resumeToken).toBe("sess-xyz");
    expect(session!.resumeType).toBe("claude_id");
  });

  it("launchHarness does not persist empty resume token as restoreable state", async () => {
    const seed = seedSession();
    const adapter = mockAdapter({
      launchHarness: vi.fn(async () => ({ ok: true as const, resumeToken: "", resumeType: "claude_id" })),
    });
    const orch = createOrchestrator();
    await orch.startNode(makeInput(seed, { adapter }));

    const sessions = sessionRegistry.getSessionsForRig(seed.rigId);
    const session = sessions.find((s) => s.id === seed.sessionId);
    expect(session!.resumeToken).toBeNull();
    expect(session!.resumeType).toBeNull();
  });

  it("retries restore once as fresh when launchHarness reports resume recovery can safely fall back", async () => {
    const seed = seedSession();
    const launchHarness = vi.fn()
      .mockResolvedValueOnce({ ok: false as const, error: "saved session missing", recovery: "retry_fresh" })
      .mockResolvedValueOnce({ ok: true as const, resumeToken: "fresh-token", resumeType: "codex_id" });
    const adapter = mockAdapter({
      runtime: "codex",
      launchHarness,
    });
    const orch = createOrchestrator();

    const result = await orch.startNode(makeInput(seed, {
      adapter,
      isRestore: true,
      resumeToken: "stale-token",
      resumeType: "codex_id",
    }));

    expect(result).toEqual({
      ok: true,
      startupStatus: "ready",
      continuityOutcome: "fresh",
      warnings: [expect.stringContaining("No earlier-session recap was sent")],
    });
    expect(launchHarness).toHaveBeenCalledTimes(2);
    expect(launchHarness.mock.calls[0]![1]).toEqual({
      name: "r01-impl",
      resumeToken: "stale-token",
      resumeType: "codex_id",
    });
    expect(launchHarness.mock.calls[1]![1]).toEqual({
      name: "r01-impl",
      resumeToken: undefined,
    });

    const sessions = sessionRegistry.getSessionsForRig(seed.rigId);
    const session = sessions.find((s) => s.id === seed.sessionId);
    expect(session!.resumeToken).toBe("fresh-token");
    expect(session!.resumeType).toBe("codex_id");
    expect(session!.startupStatus).toBe("ready");
  });

  // Pod-aware Codex auth-refusal: when launchHarness reports
  // recovery: "attention_required" with evidence, the orchestrator must
  // surface startup_status: "attention_required" with the evidence preserved
  // (NOT fall back to fresh launch — that would lose continuity for a state
  // the operator can resolve by re-running `codex login`).
  it("propagates attention_required recovery without falling back to fresh", async () => {
    const seed = seedSession();
    const refusalEvidence = [
      "$ codex resume stale-token",
      "Error: Your access token could not be refreshed because you have since",
      "logged out or signed in to another account. Please sign in again.",
    ].join("\n");
    const launchHarness = vi.fn().mockResolvedValueOnce({
      ok: false as const,
      error: "Codex auth-refusal: please sign in again",
      recovery: "attention_required",
      evidence: refusalEvidence,
    });
    const adapter = mockAdapter({ runtime: "codex", launchHarness });
    const orch = createOrchestrator();

    const result = await orch.startNode(makeInput(seed, {
      adapter,
      isRestore: true,
      resumeToken: "stale-token",
      resumeType: "codex_id",
    }));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.startupStatus).toBe("attention_required");
      // Evidence is preserved on the StartupResult so restore-orchestrator
      // can populate attentionEvidence on RestoreNodeResult.
      expect(result.evidence).toBe(refusalEvidence);
      expect(result.errors.some((e) => e.includes("requires attention"))).toBe(true);
    }
    // Critical: launchHarness called ONCE — no fresh-fallback retry.
    // Auth-refusal is operator-recoverable, not a stale-token signal.
    expect(launchHarness).toHaveBeenCalledTimes(1);

    const sessions = sessionRegistry.getSessionsForRig(seed.rigId);
    const session = sessions.find((s) => s.id === seed.sessionId);
    expect(session!.startupStatus).toBe("attention_required");
    expect(session!.resumeType).toBe("codex_id");
    expect(session!.resumeToken).toBe("stale-token");
    expect(session!.resumeProvenance).toBeNull();
    expect(session!.resumeLastVerified).toBeNull();
    expect(session!.resumeLastProbeStatus).toBeNull();
  });

  it.each([
    "runner exited (code 1)",
    "readiness timed out before the runtime became interactive",
  ])("preserves attempted lineage without certifying attention outcome: %s", async (error) => {
    const seed = seedSession();
    const adapter = mockAdapter({
      runtime: "pi",
      launchHarness: vi.fn(async () => ({
        ok: false as const,
        error,
        recovery: "attention_required" as const,
      })),
    });

    const result = await createOrchestrator().startNode(makeInput(seed, {
      adapter,
      isRestore: true,
      resumeToken: "attempted-pi-token",
      resumeType: "pi_session_file",
    }));

    expect(result.ok).toBe(false);
    expect(result.startupStatus).toBe("attention_required");
    const session = sessionRegistry.getSessionsForRig(seed.rigId).find((s) => s.id === seed.sessionId)!;
    expect(session.resumeType).toBe("pi_session_file");
    expect(session.resumeToken).toBe("attempted-pi-token");
    expect(session.resumeProvenance).toBeNull();
    expect(session.resumeLastVerified).toBeNull();
    expect(session.resumeLastProbeStatus).toBeNull();
  });

  // NS-T05: readiness retry loop
  describe("readiness deadline", () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it("uses the configured launch window when the caller has no override", async () => {
      const seed = seedSession();
      const started = Date.now();
      const adapter = mockAdapter({ checkReady: vi.fn(async () => ({ ready: Date.now() - started >= 40_000 })) });
      const readinessSettings = {
        resolveOne: () => ({ value: 45, source: "file", defaultValue: 30 }),
      } as unknown as Pick<SettingsStore, "resolveOne">;
      const pending = createOrchestrator({ readinessSettings }).startNode(makeInput(seed, { adapter }));

      await vi.advanceTimersByTimeAsync(45_000);
      expect(await pending).toMatchObject({ ok: true, startupStatus: "ready" });
    });

    it("falls back to the 30-second window with a warning when the settings read throws", async () => {
      const seed = seedSession();
      const started = Date.now();
      const adapter = mockAdapter({ checkReady: vi.fn(async () => ({ ready: Date.now() - started >= 20_000 })) });
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const readinessSettings = {
        resolveOne: () => { throw new Error("config.json is not valid JSON"); },
      } as unknown as Pick<SettingsStore, "resolveOne">;

      try {
        const pending = createOrchestrator({ readinessSettings }).startNode(makeInput(seed, { adapter }));
        await vi.advanceTimersByTimeAsync(30_000);

        expect(await pending).toMatchObject({ ok: true, startupStatus: "ready" });
        expect(stderr).toHaveBeenCalledWith(expect.stringContaining("falling back to 30s default"));
      } finally {
        stderr.mockRestore();
      }
    });

    it.each([20_000, 30_000])("accepts readiness at %i ms within the 30-second budget", async (readyAfterMs) => {
      const seed = seedSession();
      const started = Date.now();
      const adapter = mockAdapter({
        checkReady: vi.fn(async () => ({ ready: Date.now() - started >= readyAfterMs })),
      });
      let settled = false;
      const pending = createOrchestrator().startNode(makeInput(seed, { adapter }))
        .then((result) => { settled = true; return result; });

      await vi.advanceTimersByTimeAsync(15_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(14_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(await pending).toMatchObject({ ok: true, startupStatus: "ready" });
      expect(sessionRegistry.getSessionsForRig(seed.rigId).find((s) => s.id === seed.sessionId)?.startupStatus).toBe("ready");
    });

    it.each([500, 30_000])("does not time out before the %i ms budget expires", async (timeoutMs) => {
      const seed = seedSession();
      const started = Date.now();
      const adapter = mockAdapter({
        checkReady: vi.fn(async () => ({ ready: false, reason: `not ready at ${Date.now() - started}ms` })),
      });
      let settled = false;
      const pending = createOrchestrator().startNode(makeInput(seed, { adapter, readinessTimeoutMs: timeoutMs }))
        .then((result) => { settled = true; return result; });

      await vi.advanceTimersByTimeAsync(timeoutMs - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(await pending).toMatchObject({
        ok: false,
        startupStatus: "failed",
        errors: [expect.stringContaining(`not ready at ${timeoutMs}ms`)],
      });
      expect(vi.getTimerCount()).toBe(0);
    });

    it("preserves an attention blocker observed at the deadline", async () => {
      const seed = seedSession();
      const started = Date.now();
      const adapter = mockAdapter({
        checkReady: vi.fn(async () => Date.now() - started >= 30_000
          ? { ready: false, code: "trust_gate", reason: "workspace trust required" }
          : { ready: false, reason: "starting" }),
      });
      const pending = createOrchestrator().startNode(makeInput(seed, { adapter }));
      await vi.advanceTimersByTimeAsync(30_000);

      expect(await pending).toMatchObject({
        ok: false,
        startupStatus: "attention_required",
        errors: ["Startup requires attention: workspace trust required", expect.stringContaining("rig seat continue")],
      });
    });
  });

  it("readiness retries until ready", async () => {
    const seed = seedSession();
    let callCount = 0;
    const adapter = mockAdapter({
      checkReady: vi.fn(async () => {
        callCount++;
        // Ready on 3rd attempt
        return callCount >= 3 ? { ready: true } : { ready: false, reason: "not yet" };
      }),
    });
    const orch = createOrchestrator();
    const result = await orch.startNode(makeInput(seed, { adapter, readinessTimeoutMs: 10_000 }));
    expect(result.ok).toBe(true);
    expect(callCount).toBeGreaterThanOrEqual(3);
  });

  // #2277: a fresh retry in the same pane can be dispatched while the previous launch's not-found line is still on screen.
  const notFound = "claude wasn't found when the launch ran (the pane shows: bash: claude: command not found).";

  it("an earlier launch's not-found line doesn't end a new launch that then becomes ready (#2277)", async () => {
    const seed = seedSession();
    let calls = 0;
    const adapter = mockAdapter({
      checkReady: vi.fn(async () => (++calls >= 2 ? { ready: true } : { ready: false, reason: notFound, code: "returned_to_shell" })),
    });
    const orch = createOrchestrator();
    const result = await orch.startNode(makeInput(seed, { adapter, readinessTimeoutMs: 10_000 }));
    expect(result.ok).toBe(true);
    expect(calls).toBe(2);
  });

  it("a launch that stays not-found reports it when the readiness wait ends (#2277)", async () => {
    const seed = seedSession();
    const adapter = mockAdapter({ checkReady: vi.fn(async () => ({ ready: false, reason: notFound, code: "returned_to_shell" })) });
    const orch = createOrchestrator();
    const result = await orch.startNode(makeInput(seed, { adapter, readinessTimeoutMs: 100 }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors).toEqual([`Readiness timeout after 0.1s — harness did not become interactive: ${notFound}`]);
  });

  it("#3318 rehearsal: a readiness wait that ends on a return to a shell records that code on the startup failure", async () => {
    const seed = seedSession();
    const adapter = mockAdapter({ checkReady: vi.fn(async () => ({ ready: false, reason: "The probe pane returned to a shell instead of staying inside the runtime.", code: "returned_to_shell" })) });
    const result = await createOrchestrator().startNode(makeInput(seed, { adapter, readinessTimeoutMs: 100 }));
    expect(result.ok).toBe(false);
    expect(getLatestStartupFailedEvent(db, seed.nodeId, seed.sessionId)).toMatchObject({ stage: "readiness_check", readinessCode: "returned_to_shell" });
  });

  it("#3318 rehearsal: a readiness wait that ends while the harness is still starting records that code, not a shell", async () => {
    const starting = seedSession();
    const slow = mockAdapter({ checkReady: vi.fn(async () => ({ ready: false, reason: "not yet", code: "awaiting_runtime" })) });
    await createOrchestrator().startNode(makeInput(starting, { adapter: slow, readinessTimeoutMs: 100 }));
    expect(getLatestStartupFailedEvent(db, starting.nodeId, starting.sessionId)?.readinessCode).toBe("awaiting_runtime");
  });

  it("a launch Claude refused under disableSideloadFlags reports the refusal when the readiness wait ends (#3245)", async () => {
    // A stub adapter returning the Claude adapter's refusal reason: this checks OpenRig's plumbing to the start failure.
    const refusal = "the pane shows Claude Code's refusal (CLAUDE_CODE_PLUGIN_DIRS is disabled by your organization's managed settings (disableSideloadFlags)). If that line is from this launch, Claude Code's managed settings turn on disableSideloadFlags, which rejects the plugin folders (CLAUDE_CODE_PLUGIN_DIRS) and launch flags OpenRig uses to load this seat's skills and plugins, so this seat can't start while that setting applies.";
    const seed = seedSession();
    const adapter = mockAdapter({ checkReady: vi.fn(async () => ({ ready: false, reason: refusal, code: "returned_to_shell" })) });
    const orch = createOrchestrator();
    const result = await orch.startNode(makeInput(seed, { adapter, readinessTimeoutMs: 100 }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors).toEqual([`Readiness timeout after 0.1s — harness did not become interactive: ${refusal}`]);
  });

  it("a pane back at its shell for another reason still waits for the readiness timeout", async () => {
    const seed = seedSession();
    const adapter = mockAdapter({
      checkReady: vi.fn(async () => ({ ready: false, reason: "The probe pane returned to a shell instead of staying inside the runtime.", code: "returned_to_shell" })),
    });
    const orch = createOrchestrator();
    const result = await orch.startNode(makeInput(seed, { adapter, readinessTimeoutMs: 100 }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors).toEqual([expect.stringContaining("Readiness timeout after 0.1s")]);
    expect((adapter.checkReady as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(1);
  });

  it("readiness timeout → startup_failed with timeout message", async () => {
    const seed = seedSession();
    const adapter = mockAdapter({
      checkReady: vi.fn(async () => ({ ready: false, reason: "harness not interactive" })),
    });
    const orch = createOrchestrator();
    const result = await orch.startNode(makeInput(seed, { adapter, readinessTimeoutMs: 100 }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.includes("timeout") || e.includes("Readiness timeout"))).toBe(true);
      expect(result.errors).toEqual([expect.stringContaining("after 0.1s")]);
    }
  });

  for (const unread of [true, false]) {
    it(`#4347: a readiness timeout ${unread ? "whose launch script is still present says its run is unconfirmed, with the pane's last lines" : "whose launch script is gone says only the timeout"}`, async () => {
      // A readiness reason that ends a sentence, as real ones do: the diagnosis follows without a doubled period.
      const reason = "Waiting to confirm the new Claude process in this pane.";
      const screen = "Update now? [Y/n] /\nbash: bin/sh: No such file or directory\nready$ \n";
      const seed = seedSession();
      const stagedLaunchUnread = vi.fn(() => unread);
      const orch = createOrchestrator({ tmux: mockTmux({ stagedLaunchUnread, capturePaneContent: vi.fn(async () => screen) } as Partial<TmuxAdapter>) });
      const adapter = mockAdapter({ checkReady: vi.fn(async () => ({ ready: false, reason })) });
      const result = await orch.startNode(makeInput(seed, { adapter, readinessTimeoutMs: 100 }));
      expect(result.ok).toBe(false);
      const session = (stagedLaunchUnread.mock.calls[0] as unknown[] | undefined)?.[0];
      expect(typeof session).toBe("string");
      const timeout = `Readiness timeout after 0.1s — harness did not become interactive: ${reason}`;
      if (!result.ok) expect(result.errors).toEqual([unread
        ? `${timeout} OpenRig typed its launch line, and its launch script is still present, so OpenRig hasn't confirmed the pane's shell ran it. The shell's startup may still be running or may have taken the typed line as input, or the script may have run and failed to remove itself. `
          + `The pane's last lines: "Update now? [Y/n] /" / "bash: bin/sh: No such file or directory" / "ready$". Look at the pane with rig capture ${String(session)}.`
        : timeout]);
    });
  }

  it("readiness blocker fails immediately with the blocker reason instead of a timeout", async () => {
    const seed = seedSession();
    const adapter = mockAdapter({
      checkReady: vi.fn(async () => ({
        ready: false,
        reason: "Codex is waiting for workspace trust approval before the session can become interactive.",
        code: "trust_gate",
      })),
    });
    const orch = createOrchestrator();
    const result = await orch.startNode(makeInput(seed, { adapter, readinessTimeoutMs: 10_000 }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.startupStatus).toBe("attention_required");
      expect(result.errors.some((e) => e.includes("Startup requires attention"))).toBe(true);
      expect(result.errors.some((e) => e.includes("timeout"))).toBe(false);
    }
  });

  it("delivers openrig-start.md overlay alongside agent role guidance (append, not replace)", async () => {
    const seed = seedSession();
    const deliveredFiles: string[] = [];
    const adapter = mockAdapter({
      deliverStartup: vi.fn(async (files) => {
        for (const f of files) deliveredFiles.push(f.path);
        return { delivered: files.length, failed: [] };
      }),
    });
    const roleFile: ResolvedStartupFile = {
      path: "guidance/role.md",
      absolutePath: "/agents/impl/guidance/role.md",
      ownerRoot: "/agents/impl",
      deliveryHint: "guidance_merge",
      required: true,
      appliesOn: ["fresh_start", "restore"],
    };
    const onboardingFile: ResolvedStartupFile = {
      path: "openrig-start.md",
      absolutePath: "/assets/guidance/openrig-start.md",
      ownerRoot: "/assets",
      deliveryHint: "guidance_merge",
      required: false,
      appliesOn: ["fresh_start", "restore"],
    };

    const orch = createOrchestrator();
    const result = await orch.startNode(makeInput(seed, {
      adapter,
      resolvedStartupFiles: [roleFile, onboardingFile],
    }));

    expect(result.ok).toBe(true);
    // Both files were delivered — overlay appended, not replacing role guidance
    expect(deliveredFiles).toContain("guidance/role.md");
    expect(deliveredFiles).toContain("openrig-start.md");
  });

  describe("launch_wrapper injection in StartupOrchestrator.startNode", () => {
    function ensureLaunchWrapperColumn(): void {
      const cols = db.pragma("table_info(nodes)") as Array<{ name: string }>;
      if (!cols.some((c) => c.name === "launch_wrapper")) {
        db.exec("ALTER TABLE nodes ADD COLUMN launch_wrapper TEXT;");
      }
    }

    it.each(["pi", "codex", "claude-code"] as const)("reads current DB launch_wrapper for %s fresh and fork launches, overriding stale bindings after clear", async runtime => {
      ensureLaunchWrapperColumn();
      const rig = rigRepo.createRig("wrapper-rig");
      const parentNode = rigRepo.addNode(rig.id, "parent", { runtime, launchWrapper: ["parent-wrapper", "--"] });
      const targetNode = rigRepo.addNode(rig.id, "target", { runtime, launchWrapper: ["target-wrapper", "--seat", "target", "--"] });
      const session = sessionRegistry.registerSession(targetNode.id, `r01-${runtime}`);
      sessionRegistry.updateStatus(session.id, "running");

      const observedBindings: NodeBinding[] = [];
      const adapter = mockAdapter({
        runtime,
        launchHarness: vi.fn(async (binding, opts) => {
          observedBindings.push(binding);
          return {
            ok: true,
            resumeToken: opts.resumeToken ?? "new-token",
            resumeType: runtime === "pi" ? "pi_session_file" : "codex_id",
          };
        }),
      });
      const orch = createOrchestrator();
      const baseSeed = { rigId: rig.id, nodeId: targetNode.id, sessionId: session.id };
      const baseBinding = { ...makeBinding(), nodeId: targetNode.id, tmuxSession: `r01-${runtime}` };

      // 1. Fresh launch injects target node's DB launch_wrapper
      const freshRes = await orch.startNode(makeInput(baseSeed, { adapter, binding: baseBinding }));
      expect(freshRes.ok).toBe(true);
      expect(observedBindings.at(-1)?.launchWrapper).toEqual(["target-wrapper", "--seat", "target", "--"]);

      // 2. Fork launch reads target node's DB launch_wrapper, never parent node's
      expect(parentNode.id).not.toBe(targetNode.id);
      const forkRes = await orch.startNode(makeInput(baseSeed, {
        adapter,
        binding: baseBinding,
        forkSource: { kind: "native_id", value: "parent-session-id" },
      }));
      expect(forkRes.ok).toBe(true);
      expect(observedBindings.at(-1)?.launchWrapper).toEqual(["target-wrapper", "--seat", "target", "--"]);

      // 3. Clearing DB row overrides stale launchWrapper on input.binding
      rigRepo.setNodeLaunchWrapper(targetNode.id, null);
      const clearedRes = await orch.startNode(makeInput(baseSeed, {
        adapter,
        binding: { ...baseBinding, launchWrapper: ["stale-wrapper", "--"] },
      }));
      expect(clearedRes.ok).toBe(true);
      expect(observedBindings.at(-1)?.launchWrapper).toBeUndefined();
      expect("launchWrapper" in (observedBindings.at(-1) ?? {})).toBe(false);
    });

    it.each(["pi", "codex", "claude-code"].flatMap(runtime => [
      ["non-canonical empty array", "[]"],
      ["corrupt JSON", "{not-json"],
      ["relative executable", '["./relative-wrapper","--"]'],
      ["newline in arg", '["valid-wrapper","bad\\narg"]'],
    ].map(([label, badStored]) => [runtime, label, badStored] as const)))("fails closed at permission_selection before projection or launch when stored %s launch_wrapper is %s", async (runtime, _label, badStored) => {
      ensureLaunchWrapperColumn();
      const rig = rigRepo.createRig("bad-wrapper-rig");
      const node = rigRepo.addNode(rig.id, "impl", { runtime });
      const session = sessionRegistry.registerSession(node.id, "r01-bad");
      sessionRegistry.updateStatus(session.id, "running");

      db.prepare("UPDATE nodes SET launch_wrapper = ? WHERE id = ?").run(badStored, node.id);

      const adapter = mockAdapter({ runtime });
      const orch = createOrchestrator();
      const result = await orch.startNode(makeInput(
        { rigId: rig.id, nodeId: node.id, sessionId: session.id },
        { adapter, binding: { ...makeBinding(), nodeId: node.id, tmuxSession: "r01-bad" } },
      ));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.startupStatus).toBe("failed");
        expect(result.errors[0]).toMatch(/^Permission selection: Seat .* launch_wrapper/);
      }
      expect(adapter.project).not.toHaveBeenCalled();
      expect(adapter.deliverStartup).not.toHaveBeenCalled();
      expect(adapter.launchHarness).not.toHaveBeenCalled();
    });
  });
});

// #3766: a fresh launch of a seat whose launch fence applies (it was restarted in place, same occupant) publishes the
// pane's one foreground Claude as the fence's process; the launch path is the only producer of that evidence.
describe("StartupOrchestrator, a fresh Claude launch of a fenced seat (#3766)", () => {
  const OLD = { pid: 300, startedAt: "Tue Dec  1 02:00:00 2026" };
  const FRESH = "Tue Dec  1 03:00:00 2026";
  let db: Database.Database;
  let sessions: SessionRegistry;
  afterEach(() => { db.close(); });

  async function launchFresh(opts: { fenced: boolean; rows: () => Array<Record<string, unknown>>; token?: string;
    onReady?: (sessionId: string) => void }) {
    db = createFullTestDb();
    sessions = new SessionRegistry(db);
    const rigs = new RigRepository(db);
    const node = rigs.addNode(rigs.createRig("test-rig").id, "impl", { runtime: "claude-code" });
    const session = sessions.registerSession(node.id, "r01-impl");
    sessions.updateStatus(session.id, "running");
    if (opts.fenced) {
      // As an in-place restart leaves it: fenced for this occupant, required for the restart's replacement.
      sessions.enterLaunchFence(node.id, sessions.currentOccupantTenure(node.id)?.generationUuid ?? null);
      sessions.recordFreshLaunchProcess(session.id, OLD);
      expect(sessions.launchFence(node.id)).toMatchObject({ state: "required", process: OLD });
    }
    const orchestrator = new StartupOrchestrator({ db, sessionRegistry: sessions, eventBus: new EventBus(db), tmuxAdapter: mockTmux(),
      readinessSettings: { resolveOne: () => ({ value: 30, source: "default", defaultValue: 30 }) } as unknown as Pick<SettingsStore, "resolveOne">,
      sleep: async () => {}, listProcesses: async () => opts.rows() as never });
    // A fresh Claude launch reports the conversation it named with --session-id.
    const adapter = opts.token ? mockAdapter({ launchHarness: vi.fn(async () => ({ ok: true, resumeToken: opts.token, resumeType: "claude_id" })),
      ...(opts.onReady ? { checkReady: vi.fn(async () => { opts.onReady!(session.id); return { ready: true }; }) } : {}) }) : mockAdapter();
    const result = await orchestrator.startNode({ rigId: node.rigId, nodeId: node.id, sessionId: session.id, binding: makeBinding(),
      adapter, plan: emptyPlan(), resolvedStartupFiles: [], startupActions: [], isRestore: false });
    expect(result.ok).toBe(true);
    const row = db.prepare("SELECT resume_launch_token, resume_launch_process FROM sessions WHERE id = ?").get(session.id) as Record<string, string | null>;
    return { fence: sessions.launchFence(node.id), row };
  }
  // The pane (pid 4242) runs the fresh Claude directly, in the foreground.
  const freshClaude = () => [{ pid: 4242, ppid: 1, pgid: 4242, tpgid: 4242, executableName: "claude", command: "/opt/bin/claude", startedAt: FRESH }];

  it("one foreground Claude: the fence is required for it, with no token", async () => {
    const { fence, row } = await launchFresh({ fenced: true, rows: freshClaude });
    expect(fence).toMatchObject({ state: "required", process: { pid: 4242, startedAt: FRESH } });
    expect(JSON.parse(row.resume_launch_process!)).toEqual({ pid: 4242, startedAt: FRESH });
    expect(row.resume_launch_token).toBeNull();
  });

  it("a launch whose Claude can't be observed leaves the fence pending", async () => {
    const { fence } = await launchFresh({ fenced: true, rows: () => [] });
    expect(fence).toMatchObject({ state: "pending", process: null });
  });

  it("an unfenced seat records nothing", async () => {
    const { fence, row } = await launchFresh({ fenced: false, rows: freshClaude });
    expect(fence).toBeNull();
    expect(row.resume_launch_process).toBeNull();
  });

  // The foreground Claude names the launch's own --session-id: the launch records the process it started on that token,
  // fenced or not, as a resume launch does, so a later /clear in that process can be told from a replacement.
  const TOKEN = "00000000-0000-4000-8000-000000004242";
  const namedClaude = () => [{ pid: 4242, ppid: 1, pgid: 4242, tpgid: 4242, executableName: "claude",
    command: `/opt/bin/claude --session-id ${TOKEN}`, startedAt: FRESH }];
  it.each([false, true])("fenced %s: a Claude naming the launch's --session-id is recorded with that token", async fenced => {
    const { fence, row } = await launchFresh({ fenced, rows: namedClaude, token: TOKEN });
    expect(JSON.parse(row.resume_launch_process!)).toEqual({ token: TOKEN, pid: 4242, startedAt: FRESH });
    expect(row.resume_launch_token).toBeNull();
    if (fenced) expect(fence).toMatchObject({ state: "required", process: { pid: 4242, startedAt: FRESH } });
    else expect(fence).toBeNull();
  });

  it("a Claude naming another conversation is not recorded on an unfenced seat", async () => {
    const { row } = await launchFresh({ fenced: false, rows: () => namedClaude().map(r => ({ ...r, command: "/opt/bin/claude --session-id 00000000-0000-4000-8000-000000000001" })), token: TOKEN });
    expect(row.resume_launch_process).toBeNull();
  });

  // The launch is recorded right after it's sent; the pane can still show only its shell then. Readiness sees Claude, and
  // the record is taken again with the launch's token: the fence's process (fenced) and the conversation.
  it.each([false, true])("fenced %s: a Claude first seen at readiness is recorded with the launch's token", async fenced => {
    let ready = false;
    const { fence, row } = await launchFresh({ fenced, rows: () => ready ? namedClaude() : [], token: TOKEN, onReady: () => { ready = true; } });
    expect(JSON.parse(row.resume_launch_process!)).toEqual({ token: TOKEN, pid: 4242, startedAt: FRESH });
    expect(row.resume_launch_token).toBeNull();
    if (fenced) expect(fence).toMatchObject({ state: "required", process: { pid: 4242, startedAt: FRESH } });
    else expect(fence).toBeNull();
  });

  // A hook can store another conversation before readiness (here, as a /clear would): the record still names the token the
  // launch gave its process, the one its argv names.
  it("the record taken at readiness names the launch's token, not one a hook stored meanwhile", async () => {
    let ready = false;
    const { row } = await launchFresh({ fenced: false, rows: () => ready ? namedClaude() : [], token: TOKEN, onReady: (id) => {
      sessions.updateResumeToken(id, "claude_id", "00000000-0000-4000-8000-000000000002", "hook");
      ready = true;
    } });
    expect(JSON.parse(row.resume_launch_process!)).toEqual({ token: TOKEN, pid: 4242, startedAt: FRESH });
  });

  it("a launch recorded before readiness isn't observed again after it", async () => {
    let ready = false;
    let readsAfterReady = 0;
    const { row } = await launchFresh({ fenced: false, rows: () => { if (ready) readsAfterReady++; return namedClaude(); }, token: TOKEN,
      onReady: () => { ready = true; } });
    expect(JSON.parse(row.resume_launch_process!)).toEqual({ token: TOKEN, pid: 4242, startedAt: FRESH });
    expect(readsAfterReady).toBe(0);
  });
});

// #3766 slice 03: every Claude launch (classic, managed, restore and fork all come through startNode) records what it
// started: the launched process, the installation's launcher, the file it selected and that file's version then.
describe("StartupOrchestrator, a Claude launch's record (#3766)", () => {
  // ps start times: one after the files these tests write, one before them.
  const STARTED = "Fri Jan  1 00:00:00 2100";
  const BEFORE_FILES = "Tue Dec  1 00:00:00 2026";
  let db: Database.Database;
  let root: string;
  afterEach(() => { db.close(); nodeFs.rmSync(root, { recursive: true, force: true }); });

  async function launch(opts: { rows: Array<Record<string, unknown>>; argv?: string[]; env?: Record<string, string>;
    launchedExecutable?: { path: string; isScript: boolean; script?: string; launcher?: string; launcherHow?: string; launcherReconstructed?: boolean };
    version?: string | null; resumeToken?: string; launchedProcess?: { pid: number; startedAt: string };
    /** Runs while `--version` reads its file: an update landing then. */
    duringRead?: (file: string) => void;
    /** The first process read after the launch's environment read shows its pid with another start time: a pid reused. */
    pidReusedAtEnvRead?: boolean;
    /** No lister of its own, as the daemon's startup builds the orchestrator: process reads go to the shared table, which
     *  lists `rows` throughout (a read under way since before the environment read), and to a census begun now, which shows
     *  the reused pid once the environment was read (with pidReusedAtEnvRead). */
    defaultLister?: boolean;
    /** The pane's foreground label (`claude` unless given), and whether the start is expected to succeed. */
    paneCommand?: string; expectOk?: boolean }) {
    db = createFullTestDb();
    const sessions = new SessionRegistry(db);
    const rigs = new RigRepository(db);
    const node = rigs.addNode(rigs.createRig("test-rig").id, "impl", { runtime: "claude-code" });
    const session = sessions.registerSession(node.id, "r01-impl");
    sessions.updateStatus(session.id, "running");
    const versionsRead: string[] = [];
    let reusedOnce = false;
    const reusedRows = () => opts.rows.map((row) => ({ ...row, startedAt: "Sat Jan  1 00:00:00 2101" }));
    if (opts.defaultLister) {
      processTable.shared = () => opts.rows as never;
      processTable.now = () => (reusedOnce ? reusedRows() : opts.rows) as never;
    }
    const orchestrator = new StartupOrchestrator({ db, sessionRegistry: sessions, eventBus: new EventBus(db),
      tmuxAdapter: mockTmux(opts.paneCommand ? { getPaneCommand: vi.fn(async () => opts.paneCommand!) } : {}),
      readinessSettings: { resolveOne: () => ({ value: 30, source: "default", defaultValue: 30 }) } as unknown as Pick<SettingsStore, "resolveOne">,
      sleep: async () => {},
      ...(opts.defaultLister ? {} : { listProcesses: async () => {
        if (!reusedOnce) return opts.rows as never;
        reusedOnce = false;
        return reusedRows() as never;
      } }),
      claudeLaunchIo: { readLaunch: async () => { if (opts.pidReusedAtEnvRead) reusedOnce = true; return opts.argv ? { argv: opts.argv, env: opts.env ?? {} } : null; },
        readVersion: async (file) => { versionsRead.push(file); opts.duringRead?.(file); return opts.version === undefined ? "2.1.301" : opts.version; } } });
    const adapter = mockAdapter({ launchHarness: vi.fn(async (_binding, o) => ({ ok: true as const,
      ...(o.resumeToken ? { resumeToken: o.resumeToken, resumeType: "claude_id" } : {}),
      ...(opts.launchedExecutable ? { launchedExecutable: opts.launchedExecutable } : {}),
      ...(opts.launchedProcess ? { launchedProcess: opts.launchedProcess } : {}) })) });
    const result = await orchestrator.startNode({ rigId: node.rigId, nodeId: node.id, sessionId: session.id, binding: makeBinding(),
      adapter, plan: emptyPlan(), resolvedStartupFiles: [], startupActions: [], isRestore: false, ...(opts.resumeToken ? { resumeToken: opts.resumeToken } : {}) });
    if (opts.expectOk !== false) expect(result.ok, JSON.stringify(result)).toBe(true);
    return { record: sessions.claudeLaunch(session.id), versionsRead, result };
  }
  /** The pane's Claude; a native one's OS name is its version file's. It started after the test's files were written,
   *  unless `startedAt` says otherwise. */
  const paneClaude = (command: string, executablePath?: string, startedAt = STARTED) =>
    [{ pid: 4242, ppid: 1, pgid: 4242, tpgid: 4242, executableName: nodePath.basename(command.split(" ")[0]!), command, startedAt,
      ...(executablePath ? { executablePath } : {}) }];
  /** A native installation: version files and the stable launcher symlinked to one of them. */
  function native(selected: "2.1.300" | "2.1.301") {
    root = nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "openrig-claude-launch-")));
    const v = (name: string) => { const at = nodePath.join(root, "versions", name); nodeFs.mkdirSync(nodePath.dirname(at), { recursive: true });
      nodeFs.writeFileSync(at, "\x7fELF", { mode: 0o755 }); return at; };
    const V300 = v("2.1.300"), V301 = v("2.1.301");
    nodeFs.mkdirSync(nodePath.join(root, "bin"));
    const stable = nodePath.join(root, "bin", "claude");
    nodeFs.symlinkSync(selected === "2.1.300" ? V300 : V301, stable);
    return { V300, V301, stable, PATH: `${nodePath.join(root, "bin")}:/usr/bin` };
  }

  it("classic (a bare `claude` its pane's shell ran): the launcher on the process's own PATH, the file it selects, its version", async () => {
    const n = native("2.1.301");
    const { record, versionsRead } = await launch({ rows: paneClaude("claude", n.V301), argv: ["claude"], env: { PATH: n.PATH } });
    expect(record).toMatchObject({ pid: 4242, startedAt: STARTED, launcher: n.stable, launcherHow: "the launch typed `claude`, looked up on its own PATH",
      executable: n.V301, version: "2.1.301", by: "startup" });
    expect(versionsRead).toEqual([n.V301]);
  });

  it("classic, through a wrapper on its PATH that execs a pinned Claude: the wrapper is the launcher; the version is the running file's", async () => {
    const n = native("2.1.301");
    const pinned = nodePath.join(root, "pinned-2.1.300", "claude");
    nodeFs.mkdirSync(nodePath.dirname(pinned));
    nodeFs.writeFileSync(pinned, "\x7fELF", { mode: 0o755 });
    const wrapper = nodePath.join(root, "wrap", "claude");
    nodeFs.mkdirSync(nodePath.dirname(wrapper));
    nodeFs.writeFileSync(wrapper, `#!/bin/sh\nexec ${pinned} "$@"\n`, { mode: 0o755 });
    const { record, versionsRead } = await launch({ rows: paneClaude(pinned, pinned), argv: [pinned], env: { PATH: `${nodePath.dirname(wrapper)}:${n.PATH}` }, version: "2.1.300" });
    expect(record).toMatchObject({ launcher: wrapper, executable: wrapper, version: "2.1.300", launcherHow: "the launch typed `claude`, looked up on its own PATH" });
    expect(versionsRead).toEqual([pinned]);
  });

  it("managed (and a resume): the launch's own launcher and the file it ran", async () => {
    const n = native("2.1.300");
    const { record } = await launch({ rows: paneClaude(`${n.V300} --resume t`, n.V300), resumeToken: "t", version: "2.1.300",
      launchedExecutable: { path: n.V300, isScript: false, launcher: n.stable } });
    expect(record).toMatchObject({ launcher: n.stable, executable: n.V300, version: "2.1.300", launcherHow: expect.stringContaining("on its PATH") });
  });

  // A managed launch's PATH is the daemon's own, with no seat link: the record names the first rig on it, followed through
  // its bin link to the OpenRig CLI file, so rig ps can compare it with the daemon's.
  it.skipIf(process.platform === "win32")("managed: the record names the first rig on the launched process's own PATH, its bin link and the file it leads to", async () => {
    const n = native("2.1.300");
    const pkg = nodePath.join(root, "openrig", "cli");
    const cli = nodePath.join(pkg, "dist", "index.js");
    nodeFs.mkdirSync(nodePath.dirname(cli), { recursive: true });
    nodeFs.writeFileSync(nodePath.join(pkg, "package.json"), JSON.stringify({ name: "@openrig/cli", version: "0.8.4", bin: { rig: "dist/index.js" } }));
    nodeFs.writeFileSync(cli, "#!/usr/bin/env node\n", { mode: 0o755 });
    const bin = nodePath.join(root, "tools", "bin");
    nodeFs.mkdirSync(bin, { recursive: true });
    nodeFs.symlinkSync(cli, nodePath.join(bin, "rig"));
    const { record } = await launch({ rows: paneClaude(`${n.V300} --resume t`, n.V300), resumeToken: "t", version: "2.1.300",
      launchedExecutable: { path: n.V300, isScript: false, launcher: n.stable }, argv: [n.V300], env: { PATH: `${bin}:${n.PATH}` } });
    expect(record).toMatchObject({ launcher: n.stable, executable: n.V300, rigCli: cli, rigVia: "path", rigPath: nodePath.join(bin, "rig") });
  });

  // The environment is read by pid. When the process read after it shows that pid with another start time, the environment
  // may be another process's: the record is kept without a rig, so rig ps reads the seat unknown and rig doctor reads it live.
  it.skipIf(process.platform === "win32")("adds no rig to the record when the launched pid is another process's after its environment was read", async () => {
    const n = native("2.1.300");
    const pkg = nodePath.join(root, "openrig", "cli");
    const cli = nodePath.join(pkg, "dist", "index.js");
    nodeFs.mkdirSync(nodePath.dirname(cli), { recursive: true });
    nodeFs.writeFileSync(nodePath.join(pkg, "package.json"), JSON.stringify({ name: "@openrig/cli", version: "0.8.4", bin: { rig: "dist/index.js" } }));
    nodeFs.writeFileSync(cli, "#!/usr/bin/env node\n", { mode: 0o755 });
    const bin = nodePath.join(root, "tools", "bin");
    nodeFs.mkdirSync(bin, { recursive: true });
    nodeFs.symlinkSync(cli, nodePath.join(bin, "rig"));
    const { record } = await launch({ rows: paneClaude(`${n.V300} --resume t`, n.V300), resumeToken: "t", version: "2.1.300",
      launchedExecutable: { path: n.V300, isScript: false, launcher: n.stable }, argv: [n.V300], env: { PATH: `${bin}:${n.PATH}` },
      pidReusedAtEnvRead: true });
    expect(record).toMatchObject({ pid: 4242, startedAt: STARTED, launcher: n.stable, executable: n.V300 });
    expect(record).not.toHaveProperty("rigCli");
  });

  // The daemon's startup gives the orchestrator no lister of its own. A shared read of the process table already under way may
  // have listed the processes before the launched pid was reused, so the rig is confirmed by a census begun after the
  // environment read: here the shared read still lists the launched process, while the census shows the pid reused.
  it.skipIf(process.platform === "win32").each([
    ["adds no rig when the census begun after its environment read shows the launched pid with another start time", true],
    ["adds the rig when that census shows the launched process", false],
  ] as const)("with no lister of its own, %s, whatever a shared read under way lists", async (_name, reused) => {
    const n = native("2.1.300");
    const pkg = nodePath.join(root, "openrig", "cli");
    const cli = nodePath.join(pkg, "dist", "index.js");
    nodeFs.mkdirSync(nodePath.dirname(cli), { recursive: true });
    nodeFs.writeFileSync(nodePath.join(pkg, "package.json"), JSON.stringify({ name: "@openrig/cli", version: "0.8.4", bin: { rig: "dist/index.js" } }));
    nodeFs.writeFileSync(cli, "#!/usr/bin/env node\n", { mode: 0o755 });
    const bin = nodePath.join(root, "tools", "bin");
    nodeFs.mkdirSync(bin, { recursive: true });
    nodeFs.symlinkSync(cli, nodePath.join(bin, "rig"));
    const { record } = await launch({ rows: paneClaude(`${n.V300} --resume t`, n.V300), resumeToken: "t", version: "2.1.300",
      launchedExecutable: { path: n.V300, isScript: false, launcher: n.stable }, argv: [n.V300], env: { PATH: `${bin}:${n.PATH}` },
      pidReusedAtEnvRead: reused, defaultLister: true });
    expect(record).toMatchObject({ pid: 4242, startedAt: STARTED, launcher: n.stable, executable: n.V300 });
    if (reused) expect(record).not.toHaveProperty("rigCli");
    else expect(record).toMatchObject({ rigCli: cli, rigVia: "path", rigPath: nodePath.join(bin, "rig") });
  });

  // A Windows npm Claude runs as Node with the package's cli.js, and its pane reads `node`. The launch is observed as Node
  // running that script: its identity check passes, so the start completes, and its record names cli.js as Claude's
  // file. Node's version is never read as Claude's: cli.js can't run on its own there, so its version stays unknown.
  it("managed, a Windows npm Claude (Node running cli.js): starts, observed by its script; the record names cli.js, never Node's version", async () => {
    root = nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "openrig-claude-launch-")));
    const node = nodePath.join(root, "nodejs", "node.exe"), cli = nodePath.join(root, "npm", "claude-code", "cli.js");
    const launcher = nodePath.join(root, "npm", "claude.cmd");
    for (const file of [node, cli, launcher]) { nodeFs.mkdirSync(nodePath.dirname(file), { recursive: true }); nodeFs.writeFileSync(file, ""); }
    const row = (script: string) => [{ pid: 4242, ppid: 1, platform: "win32", executableName: "node.exe", executablePath: node,
      command: `"${node}" "${script}" --session-id 00000000-0000-4000-8000-000000000001 --name seat`, startedAt: STARTED }];
    const launchedExecutable = { path: node, isScript: false, script: cli, launcher };
    const { record, versionsRead } = await launch({ rows: row(cli), version: null, launchedExecutable, paneCommand: "node" });
    expect(record).toMatchObject({ pid: 4242, launcher, executable: cli, version: null });
    expect(versionsRead).toEqual([cli]);
    // Node running another script isn't this launch's Claude: nothing is recorded, and the start's identity is unverified.
    db.close();
    const other = await launch({ rows: row(nodePath.join(root, "helper.js")), version: null, launchedExecutable, paneCommand: "node", expectOk: false });
    expect(other.record).toBeNull();
    expect(other.result).toMatchObject({ ok: false, startupStatus: "attention_required" });
  });

  // dev-review's slice 03 must-fix: only the file Claude runs is known, so no launcher is recorded (a restart then reports
  // the launcher unknown rather than comparing a version file with itself).
  it("its environment unreadable (no PATH lookup): no launcher, only the file it runs and that file's version", async () => {
    const n = native("2.1.300");
    const { record } = await launch({ rows: paneClaude("claude", n.V300), version: "2.1.300" });
    expect(record).toMatchObject({ launcher: null, launcherHow: expect.stringContaining("not a launcher"), executable: n.V300, version: "2.1.300" });
  });

  // dev-review2's slice 03 must-fix: a kept pane's relaunch names the running Claude's resolved file; that is never the
  // installation's launcher, version file or not. A launcher carried forward with it is recorded, as reconstructed.
  it("a kept pane's relaunch: its resolved file is no launcher; a launcher carried forward is recorded as given", async () => {
    const n = native("2.1.300");
    const exe = nodePath.join(root, "lib", "claude-code", "bin", "claude.exe");
    nodeFs.mkdirSync(nodePath.dirname(exe), { recursive: true });
    nodeFs.writeFileSync(exe, "\x7fELF", { mode: 0o755 });
    expect((await launch({ rows: paneClaude("claude", exe), version: "2.1.333", launchedExecutable: { path: exe, isScript: false } })).record)
      .toMatchObject({ launcher: null, launcherHow: expect.stringContaining("named only the file it runs"), executable: exe, version: "2.1.333" });
    db.close();
    expect((await launch({ rows: paneClaude(n.V300, n.V300), version: "2.1.300", launchedExecutable: { path: n.V300, isScript: false,
      launcher: n.stable, launcherHow: "reconstructed when the pane was kept", launcherReconstructed: true } })).record)
      .toMatchObject({ launcher: n.stable, launcherHow: "reconstructed when the pane was kept", launcherReconstructed: true, executable: n.V300, version: "2.1.300" });
  });

  // The re-checks' shared must: "file, not launcher" by structure, where a path is named. A Homebrew cask's resolved file
  // is named `claude`, not a version: a classic launch whose PATH has no `claude` and whose command line names that file
  // records no launcher. A plain `claude` its PATH lookup finds is the launcher, though it is the file it runs: its updater
  // replaces it in place.
  it("Homebrew's cask file named on the command line is no launcher; a plain `claude` found on its PATH is one", async () => {
    root = nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "openrig-claude-launch-")));
    const cask = nodePath.join(root, "Caskroom", "claude-code", "2.1.300", "claude");
    nodeFs.mkdirSync(nodePath.dirname(cask), { recursive: true });
    nodeFs.writeFileSync(cask, "\x7fELF", { mode: 0o755 });
    expect((await launch({ rows: paneClaude(cask, cask), argv: [cask], env: { PATH: "/nonexistent" }, version: "2.1.300" })).record)
      .toMatchObject({ launcher: null, launcherHow: expect.stringContaining("only the file it runs"), executable: cask, version: "2.1.300" });
    db.close();
    const onPath = nodePath.join(root, "bin", "claude");
    nodeFs.mkdirSync(nodePath.dirname(onPath));
    nodeFs.writeFileSync(onPath, "\x7fELF", { mode: 0o755 });
    expect((await launch({ rows: paneClaude("claude", onPath), argv: ["claude"], env: { PATH: nodePath.dirname(onPath) }, version: "2.1.300" })).record)
      .toMatchObject({ launcher: onPath, executable: onPath, version: "2.1.300" });
  });

  // dev-review2's re-check gap C: a resume's record is the process its readiness pinned, seen once more; another process
  // in the pane by the time of the record (or the same pid started again) records nothing.
  it("a resume records only the process its readiness pinned", async () => {
    const n = native("2.1.300");
    const resume = (launchedProcess: { pid: number; startedAt: string }) => launch({ rows: paneClaude(`${n.V300} --resume t`, n.V300), resumeToken: "t",
      version: "2.1.300", launchedExecutable: { path: n.V300, isScript: false, launcher: n.stable }, launchedProcess });
    expect((await resume({ pid: 4242, startedAt: STARTED })).record).toMatchObject({ pid: 4242, startedAt: STARTED, launcher: n.stable });
    db.close();
    expect((await resume({ pid: 4243, startedAt: STARTED })).record).toBeNull();
    db.close();
    expect((await resume({ pid: 4242, startedAt: BEFORE_FILES })).record).toBeNull();
  });

  it("a launch that named only a version-specific file records no launcher", async () => {
    const n = native("2.1.300");
    const { record } = await launch({ rows: paneClaude(n.V300, n.V300), version: "2.1.300", launchedExecutable: { path: n.V300, isScript: false } });
    expect(record).toMatchObject({ launcher: null, launcherHow: expect.stringContaining("named only the file it runs"), executable: n.V300, version: "2.1.300" });
    db.close();
    // A backstop: a version file given as the launcher is no launcher either.
    expect((await launch({ rows: paneClaude(n.V300, n.V300), version: "2.1.300", launchedExecutable: { path: n.V300, isScript: false, launcher: n.V300 } })).record)
      .toMatchObject({ launcher: null, executable: n.V300 });
  });

  // dev-review's slice 03 should-fix: the version is the running process's only for the file it runs, unchanged since it
  // started; an update landing between the launch and the record would otherwise be recorded as the running version.
  it("its launcher repointed by the time of the record: the new file isn't the one it runs, so no version is recorded", async () => {
    const n = native("2.1.301");
    const { record, versionsRead } = await launch({ rows: paneClaude("claude", n.V300), argv: ["claude"], env: { PATH: n.PATH } });
    expect(record).toMatchObject({ launcher: n.stable, executable: n.V301, version: null, versionNote: expect.stringContaining(`the process runs ${n.V300}`) });
    expect(versionsRead).toEqual([]);
  });

  it("npm: the script its runtime runs, credited only when unchanged since the process started", async () => {
    root = nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "openrig-claude-launch-")));
    const cli = nodePath.join(root, "lib", "node_modules", "@anthropic-ai", "claude-code", "cli.js");
    nodeFs.mkdirSync(nodePath.dirname(cli), { recursive: true });
    nodeFs.writeFileSync(cli, "#!/usr/bin/env node\n", { mode: 0o755 });
    // Claude Code under node titles itself `claude`; the OS's file for it is node's.
    const rows = (startedAt: string) => paneClaude("claude --resume t", "/usr/local/bin/node", startedAt);
    const launched = { path: cli, isScript: true, launcher: nodePath.join(root, "bin", "claude") };
    expect((await launch({ rows: rows(STARTED), launchedExecutable: launched })).record).toMatchObject({ executable: cli, version: "2.1.301" });
    db.close();
    // Replaced in place after the process started: the file's version now isn't the running one's.
    expect((await launch({ rows: rows(BEFORE_FILES), launchedExecutable: launched })).record)
      .toMatchObject({ executable: cli, version: null, versionNote: expect.stringContaining("changed after the process started") });
  });

  // dev-review's round-2 should-fix: the file is checked across the read too, as the restart's replacement is, since this
  // record's version is the restart's version before.
  it("its file replaced while its --version is read: that version isn't credited", async () => {
    const n = native("2.1.301");
    const replace = (file: string) => { const next = `${file}.new`; nodeFs.writeFileSync(next, "\x7fELF-new", { mode: 0o755 }); nodeFs.renameSync(next, file); };
    const { record, versionsRead } = await launch({ rows: paneClaude("claude", n.V301), argv: ["claude"], env: { PATH: n.PATH }, duringRead: replace });
    expect(versionsRead).toEqual([n.V301]);
    expect(record).toMatchObject({ executable: n.V301, version: null, versionNote: expect.stringContaining("changed while its --version was read") });
  });

  it("an unreadable version is recorded as unknown; an unobserved launch records nothing", async () => {
    const n = native("2.1.300");
    expect((await launch({ rows: paneClaude(n.stable, n.V300), version: null, launchedExecutable: { path: n.V300, isScript: false, launcher: n.stable } })).record)
      .toMatchObject({ launcher: n.stable, version: null });
    db.close();
    expect((await launch({ rows: [] })).record).toBeNull();
  });
});
