import { seatSkillsPointerStartupFile } from "../src/domain/seat-skills-pointer.js";
import { managedBlockRecords } from "../src/domain/managed-block-records.js";
import { managedBlockText } from "../src/domain/managed-blocks.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { ensureSeatSkillPlugin, SEAT_SKILLS_BOOTSTRAP_BLOCK_ID, seatSkillLocation, seatSkillPaths } from "../src/domain/seat-skill-storage.js";
import { reconcileSkillLoadout, resolvePluginSkills } from "../src/domain/skill-catalog.js";
import { prepareSeatLaunchAdditions } from "../src/domain/seat-launch-additions.js";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { ContextMonitor } from "../src/domain/context-monitor.js";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";
import { SeatAttentionReconciler } from "../src/domain/seat-attention-reconciler.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { StartupOrchestrator, readPendingStartupContext } from "../src/domain/startup-orchestrator.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { BootstrapRepository } from "../src/domain/bootstrap-repository.js";
import { refreshRigClaudeManagedBlockFile } from "../src/domain/claude-managed-block-source.js";
import { recordedGuidanceFile } from "../src/domain/restore-guidance.js";
import { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import { getNodeInventory } from "../src/domain/node-inventory.js";
import { PsProjectionService } from "../src/domain/ps-projection.js";
import { SeatIdentityStore } from "../src/domain/seat-identity-store.js";
import { SeatIdentityReconciler } from "../src/domain/seat-identity-reconciler.js";
import { Reconciler } from "../src/domain/reconciler.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { ProjectionPlan, ResolveClaudeFragments } from "../src/domain/projection-planner.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { normalizeStartupBlock } from "../src/domain/startup-validation.js";
import { resolveStartup } from "../src/domain/startup-resolver.js";
import { deriveOriented } from "../src/domain/startup-proof.js";
import { deriveRehydrateSessionIdByNode } from "../src/domain/active-occupant.js";
import { readFreshOccupantRelations } from "../src/domain/fresh-occupant-relation.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { seatDeliveryGuardSchema } from "../src/db/migrations/087_seat_delivery_guard.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import type { NativeProcessLister, NativeProcessRow } from "../src/domain/native-process-lineage.js";
import type { ProcessTableRow } from "../src/domain/process-table.js";

import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { CommunityHarnessRuntimeAdapter } from "../src/adapters/community-harness-runtime-adapter.js";
import { TerminalAdapter } from "../src/adapters/terminal-adapter.js";
import { CLAUDE_BYPASS_CONSENT } from "./fixtures/claude-bypass-consent.js";
import { expectSameBytes } from "./helpers/same-bytes.js";

function startupEntry(category: "skill" | "guidance", id: string) {
  return {
    category,
    effectiveId: id,
    sourceSpec: "agent.yaml",
    sourcePath: `resources/${id}`,
    resourcePath: id,
    absolutePath: `/spec/${id}`,
  };
}

describe("SeatLifecycleService.launchFresh", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let alive: Set<string>;
  let livePanes: Map<string, string>;
  let killed: string[];
  let tmux: TmuxAdapter;
  let projectedPlan: ProjectionPlan | null;
  let launchBinding: Record<string, unknown> | null;
  let launchOpts: Record<string, unknown> | null;
  let harnessResult: Awaited<ReturnType<RuntimeAdapter["launchHarness"]>>;
  let paneCommand: string;
  let adapter: RuntimeAdapter;
  let runtimeAdapters: Record<string, RuntimeAdapter>;
  let invalidations: Array<Record<string, unknown>>;
  let activitySwaps: Array<{ nodeId: string; generation: string }>;
  let service: SeatLifecycleService;
  let startupTransport: NonNullable<import("../src/domain/seat-lifecycle-service.js").SeatLifecycleDeps["startupTransport"]>;
  let armed: Array<[string, string]> = [];
  let armWarning: string | null = null;
  let armFails = false;
  let listProcesses: NativeProcessLister;
  let readProcesses: () => Promise<ProcessTableRow[]>;
  let hiddenPids: number[];
  let resolveClaudeFragments: ResolveClaudeFragments | undefined;
  let currentStartup: any;

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(db);
    sessionRegistry = new SessionRegistry(db);
    eventBus = new EventBus(db);
    alive = new Set();
    livePanes = new Map();
    killed = [];
    projectedPlan = null;
    launchBinding = null;
    launchOpts = null;
    harnessResult = { ok: true, resumeToken: "fresh-native-uuid", resumeType: "claude_session_id" };
    paneCommand = "claude";
    resolveClaudeFragments = undefined;
    currentStartup = undefined;
    tmux = {
      createSession: vi.fn(async (name: string) => {
        if (alive.has(name)) return { ok: false as const, code: "duplicate_session", message: "duplicate" };
        alive.add(name);
        livePanes.set(name, "%fresh");
        return { ok: true as const };
      }),
      killSession: vi.fn(async (name: string): Promise<TmuxResult> => {
        killed.push(name);
        alive.delete(name);
        livePanes.delete(name);
        return { ok: true };
      }),
      probeSession: vi.fn(async (name: string) => alive.has(name) ? { state: "present" as const } : { state: "absent" as const }),
      hasSession: vi.fn(async (name: string) => alive.has(name)),
      startServer: vi.fn(async (): Promise<TmuxResult> => ({ ok: true })),
      listSessions: vi.fn(async () => [...alive].map((name) => ({ name, windows: 1, created: "", attached: false }))),
      listWindows: vi.fn(async () => []),
      listPanes: vi.fn(async (name: string) => {
        const pane = alive.has(name) ? livePanes.get(name) : undefined;
        return pane
          ? [{ id: pane, index: 0, cwd: "/project", width: 80, height: 24, active: true }]
          : [];
      }),
      getPanePid: vi.fn(async () => 4242),
      getPaneCommand: vi.fn(async () => paneCommand),
      sendText: vi.fn(async () => ({ ok: true as const })),
      sendKeys: vi.fn(async () => ({ ok: true as const })),
      setSessionOption: vi.fn(async () => ({ ok: true as const })),
    } as unknown as TmuxAdapter;
    adapter = {
      runtime: "claude-code",
      listInstalled: async () => [],
      project: async (plan) => {
        projectedPlan = plan;
        return { projected: [], skipped: [], failed: [] };
      },
      deliverStartup: async () => ({ delivered: 0, failed: [] }),
      launchHarness: async (binding, opts) => {
        launchBinding = binding as unknown as Record<string, unknown>;
        launchOpts = opts as unknown as Record<string, unknown>;
        return harnessResult;
      },
      checkReady: async () => ({ ready: true }),
    };
    const nodeLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux });
    const startupOrchestrator = new StartupOrchestrator({
      db,
      sessionRegistry,
      eventBus,
      tmuxAdapter: tmux,
      sleep: async () => undefined,
      resolveClaudeFragments: async (rigId, nodeId) => resolveClaudeFragments?.(rigId, nodeId)
        ?? { ok: true, entries: [] },
      listProcesses: () => listProcesses(),
    });
    invalidations = [];
    activitySwaps = [];
    armed = [];
    armWarning = null;
    armFails = false;
    listProcesses = async () => [{ pid: 4242, ppid: 1, pgid: 4242, tpgid: 4242,
      executableName: "codex", command: "/opt/native/codex -m model", argv: ["/opt/native/codex", "-m", "model"],
      startedAt: "Sat Jan  1 12:00:00 2000" }];
    readProcesses = async () => [];
    hiddenPids = [];
    runtimeAdapters = { "claude-code": adapter, codex: { ...adapter, runtime: "codex" } };
    startupTransport = { waitUntilIdle: vi.fn(async () => ({ ok: true, activity: { state: "idle" } })) as any,
      claudeComposerEmpty: vi.fn(async () => ({ empty: true, detail: "empty" })) };
    service = new SeatLifecycleService({
      startupTransport,
      db,
      rigRepo,
      sessionRegistry,
      eventBus,
      tmuxAdapter: tmux,
      listProcesses: () => listProcesses(),
      readProcesses: () => readProcesses(),
      readProcessCensus: async () => ({ rows: await readProcesses(), permissionHiddenPids: hiddenPids }),
      nodeLauncher,
      startupOrchestrator,
      runtimeAdapters,
      occupantInvalidator: { invalidateRetiringOccupant: (input) => invalidations.push(input) },
      activityOracle: { declareOccupantSwap: (nodeId, generation) => activitySwaps.push({ nodeId, generation }) },
      armContinuity: async (rigId, nodeId) => { armed.push([rigId, nodeId]); if (armFails) throw new Error("arm fixture failure"); return armWarning; },
    });
  });

  afterEach(() => db.close());

  it("a failed rename recovery under the lease leaves fresh-start history and binding untouched", async () => {
    db.exec(outboxEntriesSchema.sql);
    db.exec(seatDeliveryGuardSchema.sql);
    const seat = seedSeat();
    alive.delete(seat.sessionName);
    sessionRegistry.updateStatus(seat.session!.id, "detached");
    const guard = new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name));
    tmux.deliveryGuard = guard;
    const recover = vi.spyOn(NodeLauncher.prototype, "finishPendingSeatRename").mockImplementation(nodeId => {
      expect(guard.ownsLifecycle(nodeId)).toBe(true);
      throw new Error("conflicting target folder");
    });
    const before = { sessions: sessionRegistry.getSessionsForRig(seat.rig.id), binding: sessionRegistry.getBindingForNode(seat.node.id) };
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "replace occupant" });
    recover.mockRestore();
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("conflicting target folder") });
    expect({ sessions: sessionRegistry.getSessionsForRig(seat.rig.id), binding: sessionRegistry.getBindingForNode(seat.node.id) }).toEqual(before);
    expect(invalidations).toEqual([]);
    expect(killed).toEqual([]);
  });

  const customStartupRoots: string[] = [];
  afterEach(() => {
    for (const root of customStartupRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });
  function customStartupSource(relative: string) {
    const ownerRoot = fs.mkdtempSync(path.join(os.tmpdir(), "custom-startup-source-"));
    customStartupRoots.push(ownerRoot);
    const absolutePath = path.join(ownerRoot, relative);
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    fs.writeFileSync(absolutePath, "Custom startup instructions.");
    return { ownerRoot, absolutePath };
  }

  it("explicit fresh preview and launch replace a missing deselected startup file before validation", async () => {
    const seat = seedSeat();
    const fresh = customStartupSource("current.md");
    const file = { path: "current.md", ...fresh, deliveryHint: "send_text", required: true, appliesOn: ["fresh_start"] };
    db.prepare("UPDATE node_startup_context SET resolved_files_json = ? WHERE node_id = ?").run(JSON.stringify([
      { ...file, path: "removed.md", absolutePath: path.join(fresh.ownerRoot, "removed.md") },
    ]), seat.node.id);
    currentStartup = { ok: true, files: [file], guidance: [], actions: [] };
    Object.assign(service, { resolveStartupSelection: async () => currentStartup });
    const preview = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true });
    expect(preview).toMatchObject({ ok: true, launchable: true,
      startup: { selection: { added: [file.absolutePath], removed: expect.arrayContaining([path.join(fresh.ownerRoot, "removed.md")]) } } });
    expect(JSON.parse((db.prepare("SELECT resolved_files_json FROM node_startup_context WHERE node_id=?").get(seat.node.id) as any).resolved_files_json)[0].path).toBe("removed.md");
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "current selection" });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(JSON.parse((db.prepare("SELECT resolved_files_json FROM node_startup_context WHERE node_id=?").get(seat.node.id) as any).resolved_files_json)).toEqual(expect.arrayContaining([file]));
  });

  it.each(["claude-code", "codex"] as const)("fresh %s launch resolves today's real agent/profile files and role without changing seat choices", async runtime => {
    const root = customStartupSource("base.md").ownerRoot;
    const seat = seedSeat({ clean: true, cwd: root, runtime });
    const agent = `name: current-agent
version: "1.0"
resources:
  guidance:
    - id: current-role
      path: role.md
      merge_strategy: managed_block
startup:
  files:
    - path: base.md
      delivery_hint: send_text
      required: true
    - path: role.md
      delivery_hint: guidance_merge
      required: true
profiles:
  default:
    uses:
      guidance: [current-role]
    startup:
      files:
        - path: profile.md
          delivery_hint: send_text
          required: true
`;
    fs.writeFileSync(path.join(root, "agent.yaml"), agent);
    fs.writeFileSync(path.join(root, "role.md"), "Current role");
    fs.writeFileSync(path.join(root, "profile.md"), "Current profile");
    const recipe = { version: 1, rigRoot: root, rigSpec: { version: "0.2", name: seat.rig.name, pods: [{ id: "dev", label: "Dev",
      members: [{ id: "impl", agentRef: "local:.", profile: "default", runtime, cwd: "." }] }] } };
    db.prepare("UPDATE nodes SET launch_recipe_json=? WHERE id=?").run(JSON.stringify(recipe), seat.node.id);
    const { podInstantiator } = createTestApp(db, { podInstantiatorFsOps: { exists: fs.existsSync, readFile: p => fs.readFileSync(p, "utf8") } });
    Object.assign(service, { resolveStartupSelection: podInstantiator.seatStartupSelection });
    const before = rigRepo.getRig(seat.rig.id)?.nodes.find(n => n.id === seat.node.id);
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "current agent" });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    const context = service.readStartupContext(seat.node.id, root);
    expect(context.ok && context.context.resolvedStartupFiles.map(f => f.path)).toEqual(expect.arrayContaining(["base.md", "profile.md", "openrig-start.md", "openrig-context-entry.md"]));
    expect(context.ok && context.context.plan.entries).toEqual(expect.arrayContaining([expect.objectContaining({ effectiveId: "current-role", absolutePath: path.join(root, "role.md") })]));
    expect(context.ok && context.context.resolvedStartupFiles.map(f => f.path)).not.toContain("role.md");
    const after = rigRepo.getRig(seat.rig.id)?.nodes.find(n => n.id === seat.node.id);
    expect(after).toMatchObject({ id: before!.id, logicalId: before!.logicalId, model: before!.model, permissionPolicy: before!.permissionPolicy });
  });

  it.each([false, true])("fresh launch removes only recorded deselected guidance and keeps linked sources: linked=%s", async linked => {
    const root = customStartupSource("source.md").ownerRoot;
    const seat = seedSeat({ clean: true, cwd: root });
    const target = path.join(root, "CLAUDE.md"), body = "old guidance";
    const original = `owner before\n${managedBlockText("old.md", body)}\nowner after`;
    const heldSource = path.join(root, "held-source.md");
    if (linked) { fs.writeFileSync(heldSource, original); fs.symlinkSync(heldSource, target); }
    else fs.writeFileSync(target, original);
    managedBlockRecords(db).set(target, "old.md", body);
    db.prepare("UPDATE node_startup_context SET resolved_files_json=? WHERE node_id=?").run(JSON.stringify([
      { path: "old.md", absolutePath: path.join(root, "old.md"), ownerRoot: root, deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start"] },
    ]), seat.node.id);
    Object.assign(service, { resolveStartupSelection: async () => ({ ok: true, files: [], guidance: [], actions: [] }) });
    expect((await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "deselect" })).ok).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe(linked ? original : "owner before\n\nowner after");
    expect(fs.readFileSync(path.join(root, "source.md"), "utf8")).toBe("Custom startup instructions.");
  });

  it("unchanged Codex fresh selection keeps both native skill pointer and catalog", async () => {
    const root = customStartupSource("agent.yaml").ownerRoot, beforeHome = process.env.OPENRIG_HOME;
    process.env.OPENRIG_HOME = root;
    try {
      fs.writeFileSync(path.join(root, "agent.yaml"), 'name: fixture\nversion: "1.0"\nprofiles:\n  default:\n    uses: {}\n');
      const seat = seedSeat({ clean: true, cwd: root, runtime: "codex" });
      const paths = seatSkillPaths({ rigId: seat.rig.id, logicalId: "dev.impl", runtime: "codex" });
      fs.mkdirSync(paths.root, { recursive: true }); fs.writeFileSync(paths.catalogPath, "catalog");
      const pointer = seatSkillsPointerStartupFile();
      const catalog = { ...pointer, absolutePath: paths.catalogPath, ownerRoot: paths.root, deliveryHint: "send_text" };
      const recipe = { version: 1, rigRoot: root, rigSpec: { version: "0.2", name: seat.rig.name, pods: [{ id: "dev", label: "Dev", members: [{ id: "impl", agentRef: "local:.", runtime: "codex", profile: "default", cwd: "." }] }] } };
      db.prepare("UPDATE nodes SET launch_recipe_json=? WHERE id=?").run(JSON.stringify(recipe), seat.node.id);
      db.prepare("UPDATE node_startup_context SET resolved_files_json=?,projection_entries_json=? WHERE node_id=?").run(JSON.stringify([pointer, catalog]), "[]", seat.node.id);
      const { podInstantiator } = createTestApp(db, { podInstantiatorFsOps: { exists: fs.existsSync, readFile: p => fs.readFileSync(p, "utf8") } });
      Object.assign(service, { resolveStartupSelection: podInstantiator.seatStartupSelection });
      const preview = await service.planFresh({ seatRef: seat.sessionName, fresh: true });
      expect(preview).toMatchObject({ startup: { selection: { removed: expect.not.arrayContaining([paths.catalogPath]) } } });
      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "native catalog" });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      const files = JSON.parse((db.prepare("SELECT resolved_files_json FROM node_startup_context WHERE node_id=?").get(seat.node.id) as any).resolved_files_json);
      expect(files.filter((f: any) => f.path === "openrig-seat-skills.md")).toEqual(expect.arrayContaining([expect.objectContaining(pointer), expect.objectContaining(catalog)]));
    } finally { if (beforeHome === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = beforeHome; }
  });

  it("reports saved startup text when an override overlaps saved fresh-launch actions", async () => {
    const seat = seedSeat();
    const before = { type: "send_text", value: "A", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true };
    const saved = { ...before, value: "B" };
    const recipe = { version: 1, rigRoot: "/tmp", rigSpec: { version: "0.2", name: "fresh-rig", pods: [{ id: "dev", label: "Dev", members: [{ id: "impl", agentRef: "local:agent", profile: "default", runtime: "claude-code", cwd: "." }] }] }, startupTextOverrides: [{ before, value: "B" }] };
    db.prepare("UPDATE nodes SET launch_recipe_json = ? WHERE id = ?").run(JSON.stringify(recipe), seat.node.id);
    db.prepare("UPDATE node_startup_context SET startup_actions_json = ? WHERE node_id = ?").run(JSON.stringify([saved, saved]), seat.node.id);

    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "explicit fresh" });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(result.warnings).toEqual(expect.arrayContaining([expect.stringContaining("using saved startup text")]));
    expect(vi.mocked(tmux.sendText).mock.calls.filter(([, text]) => text === "B")).toHaveLength(2);
  });

  it.each([
    { follows: false, recipeRuntime: "claude-code", savedFragment: "yesterday" },
    { follows: true, recipeRuntime: "claude-code", savedFragment: "yesterday" },
    { follows: false, recipeRuntime: "codex", savedFragment: "today" },
  ])("merges today's Claude fragments on a fresh launch (recipe runtime $recipeRuntime, restore opt-in=$follows)", async ({ follows, recipeRuntime, savedFragment }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-claude-fragments-"));
    try {
      const seat = seedSeat({ clean: true, cwd: root });
      const hashes = new Map<string, string>();
      useRealClaudeProjection(hashes);
      const { podInstantiator } = createTestApp(db, {
        podInstantiatorFsOps: { exists: fs.existsSync, readFile: file => fs.readFileSync(file, "utf8") },
      });
      resolveClaudeFragments = podInstantiator.seatClaudeFragments;
      const recipe = { version: 1, rigRoot: root, rigSpec: { version: "0.2", name: seat.rig.name, edges: [],
        pods: [{ id: "dev", label: "Development", edges: [], members: [
          { id: "impl", agentRef: "local:.", profile: "default", runtime: recipeRuntime, cwd: "." },
        ] }],
      } };
      db.prepare("UPDATE nodes SET launch_recipe_json = ? WHERE id = ?").run(JSON.stringify(recipe), seat.node.id);
      const settings = path.join(root, ".claude", "settings.local.json");
      const mcp = path.join(root, ".mcp.json");
      fs.mkdirSync(path.dirname(settings), { recursive: true });
      hashes.set(settings, createHash("sha256").update('{"env":{"FLAG":"old"}}').digest("hex"));
      fs.writeFileSync(settings, '{"env":{"FLAG":"old"},"permissions":{"allow":["Bash(npm test)"]}}');
      fs.writeFileSync(mcp, '{"mcpServers":{"example":{"command":"old"}}}');
      fs.writeFileSync(path.join(root, "today.json"), '{"mcpServers":{"example":{"command":"new"}}}');
      fs.writeFileSync(path.join(root, "settings.json"), '{"env":{"FLAG":"new"}}');
      fs.writeFileSync(path.join(root, "agent.yaml"), `name: impl
version: "1.0"
resources:
  runtime_resources:
    - id: today
      path: today.json
      runtime: claude-code
      type: claude_mcp_fragment
${follows ? "      on_restore: follow_source\n" : ""}    - id: settings
      path: settings.json
      runtime: claude-code
      type: claude_settings_fragment
${follows ? "      on_restore: follow_source\n" : ""}profiles:
  default:
    uses:
      runtime_resources: [today, settings]
`);
      const saved = [
        { ...startupEntry("guidance", savedFragment), category: "runtime_resource", resourceType: "claude_mcp_fragment" },
      ];
      db.prepare("UPDATE node_startup_context SET projection_entries_json = ? WHERE node_id = ?")
        .run(JSON.stringify(saved), seat.node.id);

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "apply changed fragment selection" });
      expect(result.ok).toBe(true);
      expect(result.warnings ?? []).not.toContainEqual(expect.stringContaining("Claude fragment today is no longer selected"));
      expect(JSON.parse(fs.readFileSync(mcp, "utf8"))).toEqual({ mcpServers: { example: { command: "new" } } });
      expect(JSON.parse(fs.readFileSync(settings, "utf8"))).toEqual({
        env: { FLAG: "new" }, permissions: { allow: ["Bash(npm test)"] },
      });
      expect(hashes.get(mcp)).toBe(createHash("sha256").update('{"mcpServers":{"example":{"command":"new"}}}').digest("hex"));
      const context = service.readStartupContext(seat.node.id, root);
      expect(context.ok && context.context.plan.entries).toEqual(expect.arrayContaining([
        expect.objectContaining({ effectiveId: "today", absolutePath: path.join(root, "today.json"),
          ...(follows ? { onRestore: "follow_source" } : {}) }),
      ]));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps the file name a subagent was planned under when a seat's saved selection is read back (#4352)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-subagent-file-name-"));
    try {
      const seat = seedSeat({ clean: true, cwd: root });
      const saved = [{ ...startupEntry("guidance", "rev"), category: "subagent", fileName: "local-builder-rev.md" }, { ...startupEntry("guidance", "plain"), category: "subagent" }];
      db.prepare("UPDATE node_startup_context SET projection_entries_json = ? WHERE node_id = ?").run(JSON.stringify(saved), seat.node.id);
      const context = service.readStartupContext(seat.node.id, root);
      expect(context.ok && context.context.plan.entries.map(entry => [entry.effectiveId, entry.fileName])).toEqual([["rev", "local-builder-rev.md"], ["plain", undefined]]);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it.each(["no launch recipe", "unresolved selection"] as const)("warns and keeps launching with %s", async mode => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-claude-fragment-fallback-"));
    try {
      const seat = seedSeat({ clean: true, cwd: root });
      useRealClaudeProjection();
      const target = path.join(root, ".mcp.json");
      const previous = '{ "owner_value": "kept" }\n';
      fs.writeFileSync(target, previous);
      const entries = mode === "no launch recipe" ? [{
        ...startupEntry("guidance", "missing-mcp"), category: "runtime_resource", resourceType: "claude_mcp_fragment",
        absolutePath: path.join(root, "missing.json"),
      }] : [];
      db.prepare("UPDATE node_startup_context SET projection_entries_json = ? WHERE node_id = ?")
        .run(JSON.stringify(entries), seat.node.id);
      resolveClaudeFragments = async () => mode === "no launch recipe"
        ? { ok: false, reason: mode, missingRecipe: true }
        : { ok: false, reason: mode };

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "refresh Claude fragments" });
      expect(result.ok).toBe(true);
      expect(result.warnings ?? []).toContainEqual(expect.stringContaining("Claude fragment selection couldn't be resolved"));
      if (mode === "no launch recipe") {
        expect(result.warnings).toContainEqual(expect.stringMatching(/saved Claude fragment source .* was not a readable JSON object/));
      }
      expect(fs.readFileSync(target, "utf8")).toBe(previous);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it("starts an older seat without a recipe or saved Claude fragments quietly", async () => {
    const seat = seedSeat({ clean: true });
    resolveClaudeFragments = async () => ({ ok: false, reason: "no launch recipe", missingRecipe: true });
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "start fresh" });
    expect(result.ok).toBe(true);
    expect(result.warnings ?? []).not.toContainEqual(expect.stringContaining("Claude fragment selection"));
  });

  function useRealClaudeProjection(hashes = new Map<string, string>()): void {
    const real = new ClaudeCodeAdapter({ tmux, fsOps: {
      readFile: file => fs.readFileSync(file, "utf8"), writeFile: fs.writeFileSync,
      exists: fs.existsSync, mkdirp: dir => fs.mkdirSync(dir, { recursive: true }), copyFile: fs.copyFileSync,
    }, readProjectionHash: target => hashes.get(target) ?? null,
    recordProjection: (target, content) => hashes.set(target, createHash("sha256").update(content).digest("hex")) });
    adapter.project = (plan, binding) => real.project(plan, binding);
  }

  it.each([
    { runtime: "terminal" as const, fail: false },
    { runtime: "claude-code" as const, fail: false },
    { runtime: "claude-code" as const, fail: true },
  ])("#1939: reports view recovery after replacement: $runtime, startup failure=$fail", async ({ runtime, fail }) => {
    if (runtime === "terminal") runtimeAdapters.terminal = { ...adapter, runtime };
    const seat = seedSeat({ runtime });
    if (fail) adapter.launchHarness = async () => ({ ok: false, error: "fixture startup failure" });
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "replace occupant" });
    expect(result.ok).toBe(!fail);
    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining(`Replacing the tmux session for "${seat.sessionName}" detaches its open terminal clients.`),
    ]));
    expect(result.warnings?.join("\n")).toContain("rig terminal open 'rig:fresh-rig' --window");
    expect(result.warnings?.join("\n")).toContain("--provider cmux");
  });

  it("#3579: a fresh launch arms the new occupant's continuity notice once, by rig and node", async () => {
    const seat = seedSeat({ clean: true });
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "first occupant" });
    expect(result.ok).toBe(true);
    expect(armed).toEqual([[seat.rig.id, seat.node.id]]);
  });

  it("#3579: a continuity notice that cannot be armed is a warning on the launch, never a failure of the occupant", async () => {
    armWarning = "continuity policy was not re-armed: its spec could not be read";
    const warned = await service.launchFresh({ seatRef: seedSeat({ clean: true }).sessionName, fresh: true, reason: "first occupant" });
    expect(warned.ok).toBe(true);
    expect(warned.warnings).toEqual(expect.arrayContaining([armWarning]));
  });

  it("#3579: a throwing arm step is reported the same way", async () => {
    armFails = true;
    const result = await service.launchFresh({ seatRef: seedSeat({ clean: true }).sessionName, fresh: true, reason: "first occupant" });
    expect(result.ok).toBe(true);
    expect(result.warnings?.join("\n")).toContain("continuity policy was not armed for dev.impl: arm fixture failure");
  });

  it("#3579: a launch whose startup fails and is rolled back arms nothing", async () => {
    const seat = seedSeat({ clean: true });
    adapter.launchHarness = async () => ({ ok: false, error: "fixture startup failure" });
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "first occupant" });
    expect(result.ok).toBe(false);
    expect(armed).toEqual([]);
  });

  it("#1939: a clean seat launch does not claim that it replaced an open tile", async () => {
    const seat = seedSeat({ clean: true });
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "first occupant" });
    expect(result.warnings?.some(warning => warning.includes("open terminal clients"))).not.toBe(true);
  });

  // #3395, spec section 5, "Stored": a fresh launch of an existing seat starts from its stored settings, so it reads the
  // stored pool block from the node.
  it("A fresh launch of an existing model seat (rig seat launch --fresh) reports its stored pool block that can't be used once in the launch warnings, and the seat starts as it would without the block", async () => {
    const advisory = "dev.impl pool.max: must be a whole number of 0 or more; pool not used";
    const seat = seedSeat();
    // Stored as a re-apply writes a block that can't be used: as authored.
    expect(rigRepo.setNodePool(seat.node.id, { raw: { max: -1 } })).toBe(true);
    const pooled = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "explicit fresh" });
    expect(pooled.ok, JSON.stringify(pooled)).toBe(true);
    expect(pooled.warnings?.filter(w => w === advisory)).toHaveLength(1);
    expect(JSON.stringify(pooled).split(advisory).length - 1).toBe(1);
    const started = (result: typeof pooled) => ({ ok: result.ok, sessionName: "sessionName" in result ? result.sessionName : null,
      model: "model" in result ? result.model : null,
      seat: (({ lifecycleState, occupantLifecycle, startupStatus }) => ({ lifecycleState, occupantLifecycle, startupStatus }))(getNodeInventory(db, seat.rig.id)[0]!) });
    const withBlock = started(pooled);

    // The same seat, its node storing no block: it starts the same way and says nothing about a pool.
    expect(rigRepo.setNodePool(seat.node.id, null)).toBe(true);
    const plain = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "explicit fresh" });
    expect(JSON.stringify(plain)).not.toContain("pool not used");
    expect(started(plain)).toEqual(withBlock);
  });

  it("#2426: a fresh launch names what became of OpenRig's earlier copies of openrig-core's skills, a kept edited one included", async () => {
    const saved = process.env["OPENRIG_HOME"];
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-core-copies-"));
    process.env["OPENRIG_HOME"] = home;
    try {
      // The vendored core, which this seat's saved selection loads directly, and the copies a launch before #2433 left.
      const core = path.join(home, "plugins", "openrig-core");
      fs.mkdirSync(path.join(core, ".claude-plugin"), { recursive: true });
      fs.writeFileSync(path.join(core, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "openrig-core", version: "0.7.9" }));
      for (const id of ["alpha", "edited"]) {
        fs.mkdirSync(path.join(core, "skills", id), { recursive: true });
        fs.writeFileSync(path.join(core, "skills", id, "SKILL.md"), `---\nname: ${id}\ndescription: The ${id} skill.\n---\n\nUse it.\n`);
      }
      const seat = seedSeat();
      const entries = JSON.parse((db.prepare("SELECT projection_entries_json FROM node_startup_context WHERE node_id = ?").get(seat.node.id) as { projection_entries_json: string }).projection_entries_json) as unknown[];
      db.prepare("UPDATE node_startup_context SET projection_entries_json = ? WHERE node_id = ?")
        .run(JSON.stringify([...entries, { ...startupEntry("skill", "openrig-core"), category: "plugin", absolutePath: core }]), seat.node.id);
      const paths = seatSkillPaths({ rigId: seat.rig.id, logicalId: "dev.impl", runtime: "claude-code" });
      ensureSeatSkillPlugin(paths);
      const old = reconcileSkillLoadout({
        loadout: { catalogRoot: home, catalogRevision: null, catalogDigest: null, projectSelectionDeclared: false, projectSelection: [],
          entries: resolvePluginSkills({ pluginId: "openrig-core", pluginRoot: core, runtime: "claude-code" }).entries },
        runtime: "claude-code", cwd: paths.root, apply: true, topologyOwner: seat.sessionName, location: seatSkillLocation(paths),
      });
      expect(old.errors).toEqual([]);
      fs.writeFileSync(path.join(paths.skillsRoot, "edited", "SKILL.md"), "My own notes.\n");

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "explicit fresh" });
      expect(result.ok).toBe(true);
      expect(result.warnings).toEqual(expect.arrayContaining([
        "Seat skills: removed OpenRig's copy of openrig-core's alpha, which this seat now loads from the plugin itself",
        `Seat skills: kept ${path.join(paths.skillsRoot, "edited")}, though openrig-core also supplies edited: it was changed after OpenRig wrote it`,
      ]));
      expect(fs.existsSync(path.join(paths.skillsRoot, "alpha"))).toBe(false);
      expect(fs.readFileSync(path.join(paths.skillsRoot, "edited", "SKILL.md"), "utf8")).toBe("My own notes.\n");
    } finally {
      if (saved === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = saved;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it.each([true, false])("#729: retains warnings independently of fresh identity (verified=%s)", async verified => {
    const seat = seedSeat();
    if (!verified) paneCommand = "codex"; // Positive wrong-runtime observation, not absent telemetry.
    adapter.project = async () => ({ projected: [], skipped: [], failed: [], warnings: ["Existing projection warning"] });
    db.prepare("UPDATE node_startup_context SET startup_actions_json = ? WHERE node_id = ?").run(JSON.stringify([
      { type: "send_text", value: "Startup context", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true },
    ]), seat.node.id);
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "explicit fresh" });
    expect(result.ok).toBe(verified);
    expect(result.warnings).toEqual(["Existing projection warning", expect.stringContaining("Startup submission unverified"), expect.stringContaining("open terminal clients")]);
    if (verified) expect(new SeatIdentityStore(db).getForNode(seat.node.id)?.verdict).toBe("verified");
    else expect(result).toMatchObject({ code: "attention_required", status: "attention_required" });
  });

  it.each(["valid", "missing path", "wrong token", "no token"])("numeric Claude pane fresh launch: %s", async mode => {
    const seat = seedSeat();
    paneCommand = "2.1.289";
    if (mode === "no token") harnessResult = { ok: true };
    const startedAt = "Sun Oct  4 12:00:00 2026";
    const rows: NativeProcessRow[] = [
      { pid: 4242, ppid: 1, pgid: 4242, tpgid: 4243, executableName: "zsh", command: "-zsh", startedAt },
      { pid: 4243, ppid: 4242, pgid: 4243, tpgid: 4243, executableName: "2.1.289",
        command: `claude --session-id ${mode === "wrong token" ? "other" : "fresh-native-uuid"}`, startedAt,
        executablePath: mode === "missing path" ? undefined : "/fixture/.local/share/claude/versions/2.1.289" },
    ];
    const observe = vi.fn(async () => rows);
    listProcesses = observe;
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "fresh occupant" });
    const valid = mode === "valid" || mode === "no token";
    expect(result.ok).toBe(valid);
    const current = sessionRegistry.getSessionsForRig(seat.rig.id).find(s => s.status === "running")!;
    expect(current.id).not.toBe(seat.session!.id);
    expect(current.startupStatus).toBe(valid ? "ready" : "attention_required");
    // No executable path is missing proof (unconfirmed); another session id is contrary evidence (mismatch).
    expect(new SeatIdentityStore(db).getForNode(seat.node.id)?.verdict).toBe(valid ? "verified" : mode === "missing path" ? "unconfirmed" : "mismatch");
    expect(alive.has(seat.sessionName)).toBe(true);
  });

  it("default-path consent retains context and continues the same occupant once after late acceptance", async () => {
    const seat = seedSeat();
    const actions = normalizeStartupBlock({ actions: [{ type: "send_text", value: "Configured startup instructions", idempotent: true }] }).actions;
    db.prepare("UPDATE node_startup_context SET startup_actions_json=? WHERE node_id=?").run(JSON.stringify(actions), seat.node.id);
    let screen = CLAUDE_BYPASS_CONSENT;
    tmux.capturePaneContent = vi.fn(async () => screen);
    const native = new ClaudeCodeAdapter({ tmux, fsOps: {
      readFile: () => "", writeFile: () => {}, exists: () => false, mkdirp: () => {}, copyFile: () => {},
    } });
    adapter.checkReady = binding => native.checkReady(binding);
    const first = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "fixture" });
    expect(first).toMatchObject({ ok: false, status: "attention_required" });
    const message = "message" in first ? first.message : "";
    expect(message).toContain("rig seat continue");
    expect(message).toContain(seat.sessionName);
    expect(tmux.sendText).not.toHaveBeenCalled();
    expect(tmux.sendKeys).not.toHaveBeenCalled();
    const sessions = sessionRegistry.getSessionsForRig(seat.rig.id);
    const binding = sessionRegistry.getBindingForNode(seat.node.id);
    const nativeIds = db.prepare("SELECT id, resume_type, resume_token FROM sessions WHERE node_id=? ORDER BY id").all(seat.node.id);
    const launch = vi.spyOn(adapter, "launchHarness");
    expect(await service.continueStartup(seat.sessionName)).toMatchObject({ ok: false, code: "attention_required" });
    expect(tmux.sendText).not.toHaveBeenCalled();
    // The person has accepted in the same pane; no new process or session.
    screen = "Claude Code v2.1.282\n❯ ";
    const send = vi.mocked(tmux.sendText);
    send.mockImplementation(async () => {
      const last = db.prepare("SELECT type FROM events WHERE node_id=? AND type IN ('node.startup_pending','node.startup_ready','node.startup_failed') ORDER BY seq DESC LIMIT 1").get(seat.node.id);
      expect(last).toEqual({ type: "node.startup_pending" });
      return { ok: true };
    });
    expect(await service.continueStartup(seat.sessionName)).toMatchObject({ ok: true });
    expect(launch).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(db.prepare("SELECT id, resume_type, resume_token FROM sessions WHERE node_id=? ORDER BY id").all(seat.node.id)).toEqual(nativeIds);
    expect(send.mock.calls[0]?.[1]).toContain("Configured startup instructions");
    expect(sessionRegistry.getSessionsForRig(seat.rig.id).map(s => s.id)).toEqual(sessions.map(s => s.id));
    expect(sessionRegistry.getBindingForNode(seat.node.id)?.tmuxPane).toBe(binding?.tmuxPane);
    expect(await service.continueStartup(seat.sessionName)).toMatchObject({ ok: false, code: "continuation_unavailable" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(["launch", "readiness"])("continues a fresh occupant gated at %s exactly once without another launch", async (gate) => {
    const seat = seedSeat();
    if (gate === "launch") harnessResult = { ok: false, recovery: "attention_required", error: "native gate" };
    else adapter.checkReady = async () => ({ ready: false, code: "hook_trust_gate", reason: "native gate" });
    const first = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "explicit fresh" });
    expect(first.ok).toBe(false);
    if (first.ok) throw new Error("expected pending startup context");
    expect(first.message).toContain(`After resolving it in ${seat.sessionName}, run: rig seat continue`);
    adapter.checkReady = async () => ({ ready: true });
    const rows = sessionRegistry.getSessionsForRig(seat.rig.id).map((s) => s.id);
    const launch = vi.spyOn(adapter, "launchHarness");
    const delivery = vi.spyOn(adapter, "deliverStartup");
    const continued = await service.continueStartup(seat.sessionName);
    expect(continued.ok).toBe(true);
    expect(launch).not.toHaveBeenCalled();
    expect(delivery).toHaveBeenCalled();
    expect(sessionRegistry.getSessionsForRig(seat.rig.id).map((s) => s.id)).toEqual(rows);
    delivery.mockClear();
    expect((await service.continueStartup(seat.sessionName)).ok).toBe(false);
    expect(delivery).not.toHaveBeenCalled();
  });

  // #3245: the continuation delivers to the gated launch's running Claude, so it keeps the setting that launch read.
  it("continues a gated occupant with the launch.claude_sideload its launch read, though the setting changed since", async () => {
    const seat = seedSeat();
    adapter.checkReady = async () => ({ ready: false, code: "hook_trust_gate", reason: "native gate" });
    vi.stubEnv("OPENRIG_LAUNCH_CLAUDE_SIDELOAD", "false");
    try {
      expect((await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "explicit fresh" })).ok).toBe(false);
    } finally { vi.unstubAllEnvs(); }
    adapter.checkReady = async () => ({ ready: true });
    const start = vi.spyOn(StartupOrchestrator.prototype, "startNode");
    expect((await service.continueStartup(seat.sessionName)).ok).toBe(true);
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ skipHarnessLaunch: true, claudeSideload: false }));
  });

  it("#4547: a continuation keeps the Claude file its conversation was launched with after another launch changed the rig's setting", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "continue-claude-file-"));
    try {
      const seat = seedSeat({ cwd: root });
      const specPath = path.join(root, "rig.yaml");
      fs.writeFileSync(specPath, `version: "0.2"\nname: fresh-rig\n`);
      const bootstraps = new BootstrapRepository(db);
      const run = bootstraps.createRun("rig_spec", specPath);
      bootstraps.updateRunStatus(run.id, "completed", { rigId: seat.rig.id });
      adapter.checkReady = async () => ({ ready: false, code: "hook_trust_gate", reason: "native gate" });
      expect((await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "explicit fresh" })).ok).toBe(false);

      // Another seat's fresh launch applies the edited spec: the rig now names CLAUDE.local.md, and this seat is pinned.
      fs.writeFileSync(specPath, `version: "0.2"\nname: fresh-rig\nmanaged_blocks:\n  claude-code: CLAUDE.local.md\n`);
      expect(refreshRigClaudeManagedBlockFile(rigRepo, seat.rig.id)).toEqual({ file: "CLAUDE.local.md" });
      const pin = path.join(root, "CLAUDE.md");
      expect(recordedGuidanceFile(db, seat.node.id)).toBe(pin);

      adapter.checkReady = async () => ({ ready: true });
      const delivery = vi.spyOn(adapter, "deliverStartup");
      expect(await service.continueStartup(seat.sessionName)).toMatchObject({ ok: true });
      expect(delivery.mock.calls[0]?.[1].claudeManagedBlockFile).toBe("CLAUDE.md");
      expect(recordedGuidanceFile(db, seat.node.id)).toBe(pin);

      // A real fresh launch still takes the rig's current file, and its context follows the rig setting again.
      delivery.mockClear();
      expect((await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "explicit fresh" })).ok).toBe(true);
      expect(delivery.mock.calls[0]?.[1].claudeManagedBlockFile).toBe("CLAUDE.local.md");
      expect(recordedGuidanceFile(db, seat.node.id)).toBeNull();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  describe("#4547: another seat changes the rig's Claude file while this seat's startup is in flight", () => {
    let root: string;
    let specPath: string;
    let seat: ReturnType<typeof seedSeat>;
    const pending = () => ({ ready: false as const, code: "hook_trust_gate", reason: "native gate" });

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-file-race-"));
      seat = seedSeat({ cwd: root });
      specPath = path.join(root, "rig.yaml");
      fs.writeFileSync(specPath, `version: "0.2"\nname: fresh-rig\n`);
      const bootstraps = new BootstrapRepository(db);
      const run = bootstraps.createRun("rig_spec", specPath);
      bootstraps.updateRunStatus(run.id, "completed", { rigId: seat.rig.id });
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    /** While this seat's deliverStartup is pending, another seat's fresh launch applies the edited spec: the rig names
     *  CLAUDE.local.md, and every Claude seat still following the old setting is pinned to CLAUDE.md. */
    function otherSeatChangesRigDuringDelivery(): void {
      const deliver = adapter.deliverStartup;
      let changed = false;
      adapter.deliverStartup = async (files, binding, send) => {
        if (!changed) {
          changed = true;
          fs.writeFileSync(specPath, `version: "0.2"\nname: fresh-rig\nmanaged_blocks:\n  claude-code: CLAUDE.local.md\n`);
          expect(refreshRigClaudeManagedBlockFile(rigRepo, seat.rig.id)).toEqual({ file: "CLAUDE.local.md" });
        }
        return deliver(files, binding, send);
      };
    }

    it("a continuation in flight keeps the pin, and the next continuation uses its file", async () => {
      adapter.checkReady = async () => pending();
      expect((await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "explicit fresh" })).ok).toBe(false);
      expect(recordedGuidanceFile(db, seat.node.id)).toBeNull();

      otherSeatChangesRigDuringDelivery();
      // The continuation's own readiness check passes; the seat is gated again after its delivery, so it stays pending.
      let checks = 0;
      adapter.checkReady = async () => (checks++ === 0 ? { ready: true } : pending());
      const delivery = vi.spyOn(adapter, "deliverStartup");
      expect(await service.continueStartup(seat.sessionName)).toMatchObject({ ok: false, startupStatus: "attention_required" });
      // The rig's setting when this continuation started: none, so the default CLAUDE.md.
      expect(delivery.mock.calls[0]?.[1].claudeManagedBlockFile).toBeUndefined();
      expect(rigRepo.getRigClaudeManagedBlockFile(seat.rig.id)).toBe("CLAUDE.local.md");
      expect(recordedGuidanceFile(db, seat.node.id)).toBe(path.join(root, "CLAUDE.md"));

      delivery.mockClear();
      adapter.checkReady = async () => ({ ready: true });
      expect(await service.continueStartup(seat.sessionName)).toMatchObject({ ok: true });
      expect(delivery.mock.calls[0]?.[1].claudeManagedBlockFile).toBe("CLAUDE.md");
    });

    it("a fresh launch in flight records its own file, and the next continuation uses it", async () => {
      otherSeatChangesRigDuringDelivery();
      adapter.checkReady = async () => pending();
      const delivery = vi.spyOn(adapter, "deliverStartup");
      expect((await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "explicit fresh" })).ok).toBe(false);
      expect(delivery.mock.calls[0]?.[1].claudeManagedBlockFile).toBe("CLAUDE.md");
      expect(rigRepo.getRigClaudeManagedBlockFile(seat.rig.id)).toBe("CLAUDE.local.md");
      expect(recordedGuidanceFile(db, seat.node.id)).toBe(path.join(root, "CLAUDE.md"));

      delivery.mockClear();
      adapter.checkReady = async () => ({ ready: true });
      expect(await service.continueStartup(seat.sessionName)).toMatchObject({ ok: true });
      expect(delivery.mock.calls[0]?.[1].claudeManagedBlockFile).toBe("CLAUDE.md");

      // Control: a fresh launch with no change in flight takes the rig's current file and follows the rig setting.
      delivery.mockClear();
      expect((await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "explicit fresh" })).ok).toBe(true);
      expect(delivery.mock.calls[0]?.[1].claudeManagedBlockFile).toBe("CLAUDE.local.md");
      expect(recordedGuidanceFile(db, seat.node.id)).toBeNull();
    });
  });

  it("continues a fresh occupant once when another pending event for it arrives during the readiness check", async () => {
    const seat = seedSeat();
    adapter.checkReady = async () => ({ ready: false, code: "hook_trust_gate", reason: "native gate" });
    const first = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "explicit fresh" });
    expect(first.ok).toBe(false);
    const occupant = db.prepare("SELECT id FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(seat.node.id) as { id: string };
    let reported = false;
    adapter.checkReady = async () => {
      // The same occupant's fresh context is reported pending again while `continue` observes the pane.
      if (!reported) {
        reported = true;
        eventBus.emit({ type: "node.startup_failed", rigId: seat.rig.id, nodeId: seat.node.id, sessionId: occupant.id,
          error: "native gate reported again", freshContextPending: true });
      }
      return { ready: true };
    };
    const delivery = vi.spyOn(adapter, "deliverStartup");
    expect(await service.continueStartup(seat.sessionName)).toMatchObject({ ok: true });
    expect(delivery).toHaveBeenCalledTimes(1);
    expect((await service.continueStartup(seat.sessionName)).ok).toBe(false);
    expect(delivery).toHaveBeenCalledTimes(1);
  });

  it("supersedes detached history so a later reboot identifies the deliberate successor", async () => {
    const seat = seedSeat();
    alive.delete(seat.sessionName);
    livePanes.delete(seat.sessionName);
    sessionRegistry.markDetached(seat.session!.id);
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "explicit fresh after process loss" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.supersededSessionIds).toContain(seat.session!.id);
    sessionRegistry.markDetached(result.sessionId);
    const history = sessionRegistry.getSessionsForRig(seat.rig.id);
    expect(history.find((row) => row.id === seat.session!.id)?.status).toBe("superseded");
    expect(deriveRehydrateSessionIdByNode(history, [seat.node.id])[seat.node.id]).toBe(result.sessionId);
  });

  it("recovers an older fresh effect from its current generation without rewriting history", async () => {
    const seat = seedSeat();
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "explicit successor" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Reproduce the old build's unsuperseded detached predecessor after reboot.
    sessionRegistry.markDetached(seat.session!.id);
    sessionRegistry.markDetached(result.sessionId);
    const history = sessionRegistry.getSessionsForRig(seat.rig.id);
    const recorded = readFreshOccupantRelations(db, seat.rig.id);
    expect(deriveRehydrateSessionIdByNode(history, [seat.node.id], recorded)[seat.node.id]).toBe(result.sessionId);
    expect(sessionRegistry.getSessionsForRig(seat.rig.id)).toEqual(history);
    // A later occupant generation invalidates the old effect; no newest-row fallback.
    sessionRegistry.mintOccupantTenure(seat.node.id, "handover");
    expect(readFreshOccupantRelations(db, seat.rig.id)).toEqual({});
    expect(deriveRehydrateSessionIdByNode(history, [seat.node.id], readFreshOccupantRelations(db, seat.rig.id))[seat.node.id]).toBeNull();
  });

  describe("automatic startup after sign-in", () => {
    let stateDir: string;
    let monitor: ContextMonitor;
    let savedClaudeHome: string | undefined;
    beforeEach(() => {
      savedClaudeHome = process.env.CLAUDE_CONFIG_DIR;
      stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "startup-signin-"));
      monitor = new ContextMonitor(db, new ContextUsageStore(db, { stateDir }), undefined, undefined,
        { "claude-code": { checkReady: (...args) => adapter.checkReady(...args) } }, undefined, undefined,
        (seat, expected) => service.continueStartup(seat, { afterSignIn: expected }));
    });
    afterEach(() => {
      vi.restoreAllMocks();
      monitor.stop();
      if (savedClaudeHome === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = savedClaudeHome;
      fs.rmSync(stateDir, { recursive: true, force: true });
    });
    async function refusedFirstTurn(laterTurn = false, recap = false) {
      const seat = seedSeat({ clean: true });
      const actions = normalizeStartupBlock({ actions: [...(laterTurn ? [{ type: "send_text", value: "Earlier accepted instruction", idempotent: true }] : []), { type: "send_text", value: "Read the startup instructions", idempotent: true }] }).actions;
      db.prepare("UPDATE node_startup_context SET startup_actions_json=? WHERE node_id=?").run(JSON.stringify(actions), seat.node.id);
      if (recap) {
        process.env.CLAUDE_CONFIG_DIR = path.join(stateDir, "claude");
        const earlier = sessionRegistry.registerSession(seat.node.id, seat.sessionName);
        db.prepare("UPDATE sessions SET resume_type='claude_id', resume_token='claude-before', status='exited' WHERE id=?").run(earlier.id);
        const dir = path.join(process.env.CLAUDE_CONFIG_DIR, "projects", "-project");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "claude-before.jsonl"), [
          { type: "user", sessionId: "claude-before", message: { role: "user", content: "what broke the build?" } },
          { type: "assistant", sessionId: "claude-before", message: { role: "assistant", content: [{ type: "text", text: "a missing import in the router" }] } },
        ].map(line => JSON.stringify(line)).join("\n") + "\n");
      }
      let refused = false;
      let submitted = 0;
      vi.mocked(tmux.sendKeys).mockImplementation(async (_session, keys) => {
        if (keys.includes("Enter") && ++submitted === (laterTurn ? 2 : 1)) refused = true;
        return { ok: true };
      });
      adapter.checkReady = async () => refused
        ? { ready: false, code: "login_required", reason: "Login expired" } : { ready: true };
      expect(await service.launchFresh({ seatRef: seat.sessionName, fresh: true, recap, reason: "test fresh start" })).toMatchObject({ ok: false });
      const session = sessionRegistry.getSessionsForRig(seat.rig.id).at(-1)!;
      db.prepare("UPDATE sessions SET status='running' WHERE id=?").run(session.id);
      vi.mocked(tmux.sendText).mockClear();
      adapter.checkReady = async () => ({ ready: true });
      return { ...seat, session };
    }
    const status = (id: string) => (db.prepare("SELECT startup_status FROM sessions WHERE id=?").get(id) as any).startup_status;
    const error = (id: string) => JSON.parse((db.prepare("SELECT payload FROM events WHERE node_id=? AND type='node.startup_failed' ORDER BY seq DESC LIMIT 1").get(id) as any).payload).error as string;

    it("delivers the refused first turn once after sign-in, then reaches ready", async () => {
      const seat = await refusedFirstTurn();
      const failed = JSON.parse((db.prepare("SELECT payload FROM events WHERE node_id=? AND type='node.startup_failed' ORDER BY seq DESC LIMIT 1").get(seat.node.id) as any).payload);
      const binding = sessionRegistry.getBindingForNode(seat.node.id)!;
      expect(failed.signinContinuation, JSON.stringify(failed)).toEqual({ generationUuid: sessionRegistry.currentOccupantTenure(seat.node.id)!.generationUuid,
        bindingId: binding.id, tmuxSession: binding.tmuxSession, tmuxPane: binding.tmuxPane });
      await monitor.pollOnce();
      expect(status(seat.session.id), error(seat.node.id)).toBe("ready");
      expect(tmux.sendText).toHaveBeenCalledTimes(1);
      expect(vi.mocked(tmux.sendText).mock.calls[0]?.[1]).toContain("Read the startup instructions");
      await monitor.pollOnce();
      expect(tmux.sendText).toHaveBeenCalledTimes(1);
      expect(startupTransport.claudeComposerEmpty).toHaveBeenCalledWith(seat.sessionName);
    });

    it("leaves a later refused turn for manual continuation rather than replaying accepted instructions", async () => {
      const seat = await refusedFirstTurn(true);
      await monitor.pollOnce();
      expect(tmux.sendText).not.toHaveBeenCalled();
      expect(status(seat.session.id)).toBe("attention_required");
      expect(error(seat.node.id)).toContain("rig seat continue");
    });

    it.each(["busy", "draft", "pane", "generation", "legacy", "restore", "one-shot", "not login"])("does not replay with %s; keeps an actionable owed state", async kind => {
      const seat = await refusedFirstTurn();
      if (kind === "busy") vi.mocked(startupTransport.waitUntilIdle).mockResolvedValue({ ok: false, error: "working", activity: { state: "busy" } } as any);
      if (kind === "draft") vi.mocked(startupTransport.claudeComposerEmpty).mockResolvedValue({ empty: false, detail: "typed input" });
      if (kind === "pane") { livePanes.set(seat.sessionName, "%other"); sessionRegistry.updateBinding(seat.node.id, { tmuxPane: "%other" }); }
      if (["generation", "legacy", "restore", "one-shot", "not login"].includes(kind)) {
        const row = db.prepare("SELECT seq,payload FROM events WHERE node_id=? AND type='node.startup_failed' ORDER BY seq DESC LIMIT 1").get(seat.node.id) as any;
        const event = JSON.parse(row.payload);
        if (kind === "generation") event.signinContinuation = { ...event.signinContinuation, generationUuid: "old-generation" };
        if (kind === "legacy" || kind === "not login") delete event.signinContinuation;
        if (kind === "not login") event.readinessCode = "hook_trust_gate";
        if (kind === "restore" || kind === "one-shot") { delete event.freshContextPending; delete event.signinContinuation; event.notContinuable = kind; }
        db.prepare("UPDATE events SET payload=? WHERE seq=?").run(JSON.stringify(event), row.seq);
      }
      const originalError = error(seat.node.id);
      await monitor.pollOnce();
      expect(tmux.sendText).not.toHaveBeenCalled();
      expect(status(seat.session.id)).toBe("attention_required");
      if (kind === "legacy" || kind === "not login") {
        expect(error(seat.node.id)).toBe(originalError);
        expect(startupTransport.claudeComposerEmpty).not.toHaveBeenCalled();
      } else if (kind !== "restore" && kind !== "one-shot") {
        expect(error(seat.node.id)).toContain("startup context is still owed");
        expect(error(seat.node.id)).toContain("rig seat continue");
      }
      if (kind === "busy" || kind === "draft") {
        vi.mocked(startupTransport.waitUntilIdle).mockResolvedValue({ ok: true, activity: { state: "idle" } } as any);
        vi.mocked(startupTransport.claudeComposerEmpty).mockResolvedValue({ empty: true, detail: "empty" });
        await monitor.pollOnce();
        expect(status(seat.session.id)).toBe("ready");
        expect(tmux.sendText).toHaveBeenCalledTimes(1);
      }
    });

    it.each(["draft", "busy", "unknown"])("rechecks a late %s at the paste boundary and delivers once after it clears", async kind => {
      const seat = await refusedFirstTurn();
      const pasted: string[] = [];
      vi.mocked(tmux.sendKeys).mockClear();
      vi.mocked(tmux.sendText).mockImplementation(async (_target, text, _beforeInput, options) => {
        await options?.beforePaste?.(livePanes.get(seat.sessionName)!);
        pasted.push(text);
        return { ok: true };
      });
      const project = adapter.project;
      adapter.project = async (...args) => {
        const result = await project(...args);
        if (kind === "draft") vi.mocked(startupTransport.claudeComposerEmpty).mockResolvedValue({ empty: false, detail: "person's unfinished instruction" });
        if (kind === "busy") vi.mocked(startupTransport.waitUntilIdle).mockResolvedValue({ ok: false, error: "working", activity: { state: "busy" } } as any);
        if (kind === "unknown") vi.mocked(startupTransport.claudeComposerEmpty).mockRejectedValue(new Error("capture unavailable"));
        return result;
      };
      await monitor.pollOnce();
      expect(pasted).toEqual([]);
      expect(tmux.sendKeys).not.toHaveBeenCalled();
      expect(status(seat.session.id)).toBe("attention_required");
      expect(error(seat.node.id)).toContain("startup context is still owed");
      expect(error(seat.node.id)).toContain("rig seat continue");
      adapter.project = project;
      vi.mocked(startupTransport.claudeComposerEmpty).mockResolvedValue({ empty: true, detail: "empty" });
      vi.mocked(startupTransport.waitUntilIdle).mockResolvedValue({ ok: true, activity: { state: "idle" } } as any);
      await monitor.pollOnce();
      expect(pasted).toEqual(["Read the startup instructions"]);
      expect(status(seat.session.id)).toBe("ready");
      await monitor.pollOnce();
      expect(pasted).toHaveLength(1);
    });

    it("r4 remembers a clear across a replacement failure when both cancellation reads were unavailable", async () => {
      const seat = await refusedFirstTurn();
      const activity = new AgentActivityStore({ db, eventBus });
      expect(activity.recordHookEvent({ sessionName: seat.sessionName, runtime: "claude-code", hookEvent: "PermissionRequest",
        generation: sessionRegistry.currentOccupantTenure(seat.node.id)!.generationUuid,
        occurredAt: new Date(Date.now() - 120_000).toISOString() }).ok).toBe(true);
      const reconciler = new SeatAttentionReconciler({ sessionRegistry, eventBus, agentActivityStore: activity });
      const prepare = db.prepare.bind(db);
      let unavailable = false, failedReads = 0;
      const fault = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
        const statement = prepare(sql);
        if (sql.includes("type='seat.attention_cleared' AND seq>?")) {
          const get = statement.get.bind(statement);
          vi.spyOn(statement, "get").mockImplementation((...args: unknown[]) => {
            if (unavailable) { failedReads++; throw new Error("fixture cancellation read unavailable"); }
            return get(...args);
          });
        }
        return statement;
      }) as any);
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const pasted: string[] = [];
      vi.mocked(tmux.sendText).mockImplementation(async (_target, text, _beforeInput, options) => {
        await options?.beforePaste?.(livePanes.get(seat.sessionName)!);
        pasted.push(text); return { ok: true };
      });
      const project = adapter.project;
      adapter.project = async (...args) => {
        const result = await project(...args);
        expect(await reconciler.clearAttention(seat.sessionName, { reason: "I supplied the startup context by hand" })).toMatchObject({ ok: true });
        unavailable = true;
        vi.mocked(startupTransport.claudeComposerEmpty).mockResolvedValue({ empty: false, detail: "person's draft" });
        return result;
      };
      await monitor.pollOnce();
      expect(failedReads).toBe(2);
      expect(pasted).toEqual([]);
      expect(status(seat.session.id)).toBe("attention_required");
      fault.mockRestore();
      adapter.project = project;
      vi.mocked(startupTransport.claudeComposerEmpty).mockResolvedValue({ empty: true, detail: "empty" });
      await monitor.pollOnce();
      await monitor.pollOnce();
      expect(pasted).toEqual([]);
    });

    it.each(["readiness", "projection automatic", "projection manual"])("r4 keeps unsent startup and recap after %s fails before input", async kind => {
      const seat = await refusedFirstTurn(false, true);
      const original = readPendingStartupContext(db, seat.node.id, seat.session.id)!;
      const pasted: string[] = [];
      vi.mocked(tmux.sendText).mockImplementation(async (_target, text, _beforeInput, options) => {
        await options?.beforePaste?.(livePanes.get(seat.sessionName)!);
        pasted.push(text); return { ok: true };
      });
      const project = adapter.project;
      adapter.project = async (...args) => {
        if (kind.startsWith("projection")) throw new Error("fixture: required projection file temporarily unreadable");
        const result = await project(...args);
        adapter.checkReady = async () => ({ ready: false, code: "login_required", reason: "Login expired again" });
        return result;
      };
      await monitor.pollOnce();
      expect(pasted).toEqual([]);
      expect(status(seat.session.id)).toBe("attention_required");
      expect(readPendingStartupContext(db, seat.node.id, seat.session.id)).toMatchObject({
        mode: "fresh", signinContinuation: original.signinContinuation,
        predecessorRecap: { nativeId: "claude-before", runtime: "claude-code", why: "requested" },
      });
      adapter.project = project;
      adapter.checkReady = async () => ({ ready: true });
      if (kind === "projection manual") expect(await service.continueStartup(seat.sessionName)).toMatchObject({ ok: true });
      else await monitor.pollOnce();
      expect(status(seat.session.id), error(seat.node.id)).toBe("ready");
      expect(pasted).toHaveLength(2);
      expect(pasted[0]).toBe("Read the startup instructions");
      expect(pasted[1]).toContain("assistant: a missing import in the router");
      await monitor.pollOnce();
      expect(pasted).toHaveLength(2);
    });

    it.each(["paste", "failure writer"])("r3 a cancellation-read error at the %s delivers or remains recoverable", async when => {
      const seat = await refusedFirstTurn();
      const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
      const prepare = db.prepare.bind(db);
      let reads = 0;
      const fault = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
        const statement = prepare(sql);
        if (sql.includes("type='seat.attention_cleared' AND seq>?")) {
          const get = statement.get.bind(statement);
          vi.spyOn(statement, "get").mockImplementation((...args: unknown[]) => {
            if (++reads === (when === "paste" ? 3 : 4)) throw new Error("fixture cancellation read unavailable");
            return get(...args);
          });
        }
        return statement;
      }) as any);
      const pasted: string[] = [];
      vi.mocked(tmux.sendText).mockImplementation(async (_target, text, _beforeInput, options) => {
        await options?.beforePaste?.(livePanes.get(seat.sessionName)!);
        pasted.push(text);
        return { ok: true };
      });
      const project = adapter.project;
      adapter.project = async (...args) => {
        const result = await project(...args);
        if (when === "failure writer") vi.mocked(startupTransport.claudeComposerEmpty).mockResolvedValue({ empty: false, detail: "person's draft" });
        return result;
      };
      await monitor.pollOnce();
      expect(status(seat.session.id)).toBe(when === "paste" ? "ready" : "attention_required");
      expect(warning.mock.calls.flat().join(" ")).toContain("Could not read startup cancellation");
      expect(pasted).toEqual(when === "paste" ? ["Read the startup instructions"] : []);
      fault.mockRestore();
      warning.mockRestore();
      adapter.project = project;
      vi.mocked(startupTransport.claudeComposerEmpty).mockResolvedValue({ empty: true, detail: "empty" });
      await monitor.pollOnce();
      expect(status(seat.session.id)).toBe("ready");
      expect(pasted).toEqual(["Read the startup instructions"]);
      await monitor.pollOnce();
      expect(pasted).toHaveLength(1);
    });

    it("r3 a throwing cancellation callback cannot bypass the startup failure writer", async () => {
      const seat = await refusedFirstTurn();
      const startNode = StartupOrchestrator.prototype.startNode;
      const fault = vi.spyOn(StartupOrchestrator.prototype, "startNode").mockImplementation(function (input) {
        if (input.automaticContinuation) input.automaticContinuation.cancelled = () => { throw new Error("fixture callback read unavailable"); };
        return startNode.call(this, input);
      });
      const pasted: string[] = [];
      vi.mocked(tmux.sendText).mockImplementation(async (_target, text, _beforeInput, options) => {
        await options?.beforePaste?.(livePanes.get(seat.sessionName)!);
        pasted.push(text);
        return { ok: true };
      });
      const project = adapter.project;
      adapter.project = async (...args) => {
        const result = await project(...args);
        vi.mocked(startupTransport.claudeComposerEmpty).mockResolvedValue({ empty: false, detail: "person's draft" });
        return result;
      };
      await monitor.pollOnce();
      expect(status(seat.session.id)).toBe("attention_required");
      expect(error(seat.node.id)).toContain("Could not read startup cancellation");
      expect(pasted).toEqual([]);
      fault.mockRestore();
      adapter.project = project;
      vi.mocked(startupTransport.claudeComposerEmpty).mockResolvedValue({ empty: true, detail: "empty" });
      await monitor.pollOnce();
      expect(status(seat.session.id)).toBe("ready");
      expect(pasted).toEqual(["Read the startup instructions"]);
      await monitor.pollOnce();
      expect(pasted).toHaveLength(1);
    });

    it.each(["projection", "last observation", "confirmed then unreadable"])("r2 an attention clear during %s cancels this paste and later polls", async when => {
      const seat = await refusedFirstTurn();
      const activity = new AgentActivityStore({ db, eventBus });
      expect(activity.recordHookEvent({ sessionName: seat.sessionName, runtime: "claude-code", hookEvent: "PermissionRequest",
        generation: sessionRegistry.currentOccupantTenure(seat.node.id)!.generationUuid,
        occurredAt: new Date(Date.now() - 120_000).toISOString() }).ok).toBe(true);
      const reconciler = new SeatAttentionReconciler({ sessionRegistry, eventBus, agentActivityStore: activity });
      const clear = async () => {
        expect(status(seat.session.id)).toBe("pending");
        expect(await reconciler.clearAttention(seat.sessionName, { reason: "I supplied the startup context by hand" }))
          .toMatchObject({ ok: true, clearedClasses: ["needs_input_hook"] });
      };
      const pasted: string[] = [];
      vi.mocked(tmux.sendKeys).mockClear();
      vi.mocked(tmux.sendText).mockImplementation(async (_target, text, _beforeInput, options) => {
        await options?.beforePaste?.(livePanes.get(seat.sessionName)!);
        pasted.push(text);
        return { ok: true };
      });
      const project = adapter.project;
      adapter.project = async (...args) => {
        const result = await project(...args);
        if (when !== "last observation") await clear();
        return result;
      };
      let observations = 0;
      vi.mocked(startupTransport.waitUntilIdle).mockImplementation(async () => {
        // The admission check has two observations; the last paste-boundary observation is the fourth.
        if (++observations === 4 && when === "last observation") await clear();
        return { ok: true, activity: { state: "idle" } } as any;
      });
      let confirmed = false;
      const prepare = db.prepare.bind(db);
      const cancellationRead = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
        const statement = prepare(sql);
        if (when === "confirmed then unreadable" && sql.includes("type='seat.attention_cleared' AND seq>?")) {
          const get = statement.get.bind(statement);
          vi.spyOn(statement, "get").mockImplementation((...args: unknown[]) => {
            if (confirmed) throw new Error("fixture later cancellation read unavailable");
            const result = get(...args);
            confirmed ||= !!result;
            return result;
          });
        }
        return statement;
      }) as any);
      await monitor.pollOnce();
      expect(pasted).toEqual([]);
      expect(tmux.sendKeys).not.toHaveBeenCalled();
      expect(status(seat.session.id)).toBe("attention_required");
      expect(error(seat.node.id)).not.toContain("retry this startup automatically");
      expect(error(seat.node.id)).not.toContain("startup context is still owed");
      expect(error(seat.node.id)).toContain("If you already supplied the context by hand");
      expect(error(seat.node.id)).toContain("no further context needs to be sent");
      expect(error(seat.node.id).split("\n").filter(line => line.startsWith("rig seat "))).toEqual([
        "rig seat clear-attention '" + seat.sessionName + "' --reason \"startup context supplied by hand\"",
        "rig seat continue '" + seat.sessionName + "'",
      ]);
      cancellationRead.mockRestore();
      adapter.project = project;
      await monitor.pollOnce();
      await monitor.pollOnce();
      expect(pasted).toEqual([]);
      expect(tmux.sendKeys).not.toHaveBeenCalled();
    });

    it.each(["draft", "busy", "unknown"])("r2 retains an unsent predecessor recap across a first-paste %s deferral", async kind => {
      const seat = await refusedFirstTurn(false, true);
      const pasted: string[] = [];
      vi.mocked(tmux.sendKeys).mockClear();
      vi.mocked(tmux.sendText).mockImplementation(async (_target, text, _beforeInput, options) => {
        await options?.beforePaste?.(livePanes.get(seat.sessionName)!);
        pasted.push(text);
        return { ok: true };
      });
      const project = adapter.project;
      adapter.project = async (...args) => {
        const result = await project(...args);
        if (kind === "draft") vi.mocked(startupTransport.claudeComposerEmpty).mockResolvedValue({ empty: false, detail: "unfinished instruction" });
        if (kind === "busy") vi.mocked(startupTransport.waitUntilIdle).mockResolvedValue({ ok: false, error: "working", activity: { state: "busy" } } as any);
        if (kind === "unknown") vi.mocked(startupTransport.claudeComposerEmpty).mockRejectedValue(new Error("capture unavailable"));
        return result;
      };
      await monitor.pollOnce();
      expect(pasted).toEqual([]);
      expect(tmux.sendKeys).not.toHaveBeenCalled();
      const failed = JSON.parse((db.prepare("SELECT payload FROM events WHERE node_id=? AND type='node.startup_failed' ORDER BY seq DESC LIMIT 1").get(seat.node.id) as any).payload);
      expect(failed.heldRecap).toEqual({ nativeId: "claude-before", runtime: "claude-code", why: "requested" });
      adapter.project = project;
      vi.mocked(startupTransport.claudeComposerEmpty).mockResolvedValue({ empty: true, detail: "empty" });
      vi.mocked(startupTransport.waitUntilIdle).mockResolvedValue({ ok: true, activity: { state: "idle" } } as any);
      await monitor.pollOnce();
      expect(status(seat.session.id), error(seat.node.id)).toBe("ready");
      expect(pasted).toHaveLength(2);
      expect(pasted[0]).toBe("Read the startup instructions");
      expect(pasted[1]).toContain("assistant: a missing import in the router");
      await monitor.pollOnce();
      expect(pasted).toHaveLength(2);
    });

    it("a draft before a later paste does not make accepted startup input replayable", async () => {
      const seat = await refusedFirstTurn();
      const actions = normalizeStartupBlock({ actions: [
        { type: "send_text", value: "First", idempotent: true },
        { type: "send_text", value: "Second", idempotent: true },
      ] }).actions;
      db.prepare("UPDATE node_startup_context SET startup_actions_json=? WHERE node_id=?").run(JSON.stringify(actions), seat.node.id);
      const pasted: string[] = [];
      vi.mocked(tmux.sendText).mockImplementation(async (_target, text, _beforeInput, options) => {
        await options?.beforePaste?.(livePanes.get(seat.sessionName)!);
        pasted.push(text);
        return { ok: true };
      });
      vi.mocked(tmux.sendKeys).mockImplementation(async () => {
        vi.mocked(startupTransport.claudeComposerEmpty).mockResolvedValue({ empty: false, detail: "new draft after the first instruction" });
        return { ok: true };
      });
      await monitor.pollOnce();
      expect(pasted).toEqual(["First"]);
      expect(status(seat.session.id)).toBe("attention_required");
      expect(error(seat.node.id)).toContain("already sent");
      vi.mocked(startupTransport.claudeComposerEmpty).mockResolvedValue({ empty: true, detail: "empty" });
      await monitor.pollOnce();
      expect(pasted).toEqual(["First"]);
    });

    it.each(["clear", "successor", "pane"])("rechecks %s after observing the input box", async change => {
      const seat = await refusedFirstTurn();
      vi.mocked(startupTransport.claudeComposerEmpty).mockImplementation(async () => {
        if (change === "clear") sessionRegistry.updateStartupStatus(seat.session.id, "ready");
        if (change === "successor") sessionRegistry.registerSession(seat.node.id, seat.sessionName);
        if (change === "pane") sessionRegistry.updateBinding(seat.node.id, { tmuxPane: "%new" });
        return { empty: true, detail: "empty" };
      });
      await monitor.pollOnce();
      expect(startupTransport.claudeComposerEmpty).toHaveBeenCalled();
      expect(tmux.sendText).not.toHaveBeenCalled();
      if (change === "clear") expect(status(seat.session.id)).toBe("ready");
    });

    it("an operator who resent context can stop automatic retry with clear-attention", async () => {
      const seat = await refusedFirstTurn();
      const reconciler = new SeatAttentionReconciler({ sessionRegistry, eventBus, agentActivityStore: new AgentActivityStore({ db, eventBus }) });
      const result = await reconciler.clearAttention(seat.sessionName, { reason: "I supplied the startup context by hand" });
      expect(result).toMatchObject({ ok: true });
      expect(result.detail).toContain("Automatic startup retry is stopped");
      expect(result.detail).toMatch(/\nrig seat continue 'dev-impl@fresh-rig'$/);
      await monitor.pollOnce();
      expect(tmux.sendText).not.toHaveBeenCalled();
      expect(status(seat.session.id)).toBe("ready");
      // A later attention reading must not turn that explicit acknowledgement back into an automatic resend.
      sessionRegistry.updateStartupStatus(seat.session.id, "attention_required");
      await monitor.pollOnce();
      await monitor.pollOnce();
      expect(tmux.sendText).not.toHaveBeenCalled();
    });
  });

  function seedSeat(opts?: { clean?: boolean; adopted?: boolean; model?: string; cwd?: string; withContext?: boolean; runtime?: "claude-code" | "codex" | "terminal" }) {
    const runtime = opts?.runtime ?? "claude-code";
    const rig = rigRepo.createRig("fresh-rig");
    const node = rigRepo.addNode(rig.id, "dev.impl", {
      runtime,
      cwd: opts?.cwd ?? "/project",
      model: opts?.model ?? "claude-current",
    });
    const sessionName = "dev-impl@fresh-rig";
    let session: ReturnType<SessionRegistry["registerSession"]> | null = null;
    if (!opts?.clean) {
      session = opts?.adopted
        ? sessionRegistry.registerClaimedSession(node.id, sessionName)
        : sessionRegistry.registerSession(node.id, sessionName);
      sessionRegistry.updateStatus(session.id, "running");
      sessionRegistry.updateBinding(node.id, { tmuxSession: sessionName, tmuxPane: "%old" });
      alive.add(sessionName);
      livePanes.set(sessionName, "%old");
    }
    if (opts?.withContext !== false) {
      db.prepare(
        "INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)",
      ).run(
        node.id,
        JSON.stringify([startupEntry("skill", "stale-skill"), startupEntry("guidance", "live-guidance")]),
        "[]",
        "[]",
        runtime,
      );
    }
    return { rig, node, session, sessionName };
  }

  // OPR.0.7.0.9: the fresh-launch plan lists the seat's own launch additions (what its launch will pass), and null for
  // a seat without any. It writes nothing.
  it("lists the seat's launch additions, and none for a seat without them", async () => {
    const seat = seedSeat({ clean: true });
    const src = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-plan-additions-"));
    try {
      fs.writeFileSync(path.join(src, "prompt.md"), "Short answers.\n");
      const paths = seatSkillPaths({ rigId: seat.rig.id, logicalId: "dev.impl", runtime: "claude-code" });
      const peer = rigRepo.addNode(seat.rig.id, "dev.peer", { runtime: "claude-code", cwd: "/project" });
      sessionRegistry.registerSession(peer.id, "dev-peer@fresh-rig");
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'claude-code')").run(peer.id);
      const prepared = prepareSeatLaunchAdditions(paths, { appendSystemPromptFile: path.join(src, "prompt.md") });
      if (!prepared.ok) throw new Error(prepared.message);
      const result = await service.planFresh({ seatRef: seat.sessionName, fresh: true });
      expect(result).toMatchObject({ ok: true, launchAdditions: { appendSystemPromptFile: prepared.additions.appendSystemPromptFile, pluginDirs: [], missing: [], refused: [] } });
      const none = await service.planFresh({ seatRef: "dev-peer@fresh-rig", fresh: true });
      expect(none).toMatchObject({ ok: true, launchAdditions: null });
      // #2044: the seat's plugin channels are listed too, as the launch will pass them.
      const channels = prepareSeatLaunchAdditions(paths, { appendSystemPromptFile: path.join(src, "prompt.md"), pluginChannels: ["plugin:example-channel@example"] });
      if (!channels.ok) throw new Error(channels.message);
      expect(await service.planFresh({ seatRef: seat.sessionName, fresh: true })).toMatchObject({ ok: true,
        launchAdditions: { appendSystemPromptFile: channels.additions.appendSystemPromptFile, pluginChannels: ["plugin:example-channel@example"], missing: [], refused: [] } });
    } finally {
      fs.rmSync(src, { recursive: true, force: true });
    }
  });

  describe("required startup files before replacement", () => {
    const roots: string[] = [];
    afterEach(() => {
      for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
    });

    function startupSeat() {
      const seat = seedSeat();
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-startup-files-"));
      roots.push(root);
      const block = (name: string) => normalizeStartupBlock({ files: [{ path: `${name}.md`, delivery_hint: "guidance_merge", required: true }] });
      const effective = resolveStartup({ specStartup: block("agent"), rigStartup: block("rig"),
        podStartup: block("pod"), memberStartup: block("member"), rigCultureFile: "culture.md" });
      const files = effective.files.map(file => ({ ...file, absolutePath: path.join(root, file.path), ownerRoot: root }));
      for (const file of files) fs.writeFileSync(file.absolutePath, "PRIVATE_STARTUP_CONTENT");
      const save = () => db.prepare("UPDATE node_startup_context SET resolved_files_json=? WHERE node_id=?")
        .run(JSON.stringify(files), seat.node.id);
      save();
      return { ...seat, files, save };
    }

    it.each(["agent", "rig", "pod", "member", "culture"])("names a missing required %s file and preserves the running occupant", async layer => {
      const seat = startupSeat();
      fs.rmSync(seat.files.find(file => file.path === `${layer}.md`)!.absolutePath);
      const before = db.serialize();
      const plan = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true });
      expect(plan).toMatchObject({ ok: true, complete: true, launchable: false, wouldStop: false,
        blockers: expect.arrayContaining([{ code: "startup_file_missing", message: expect.stringContaining(`${layer}.md`) }]) });
      expect(JSON.stringify(plan)).not.toContain("PRIVATE_STARTUP_CONTENT");
      expect(await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "replace" }))
        .toMatchObject({ ok: false, code: "startup_file_missing",
          message: expect.stringMatching(/restore the file.*start the team from its current spec/i) });
      expectSameBytes(db.serialize(), before);
      expect(killed).toEqual([]);
      expect(livePanes.get(seat.sessionName)).toBe("%old");
      expect(launchBinding).toBeNull();
    });

    it.skipIf(process.platform === "win32").each(["device", "FIFO"])("warns and proceeds with a required %s", async kind => {
      const seat = startupSeat();
      fs.unlinkSync(seat.files[0]!.absolutePath);
      if (kind === "device") fs.symlinkSync("/dev/null", seat.files[0]!.absolutePath);
      else execFileSync("mkfifo", [seat.files[0]!.absolutePath]);
      const before = db.serialize();
      expect(await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true }))
        .toMatchObject({ complete: false, launchable: true, wouldStop: true,
          warnings: expect.arrayContaining([expect.stringContaining("agent.md")]), startup: {
          fileChecks: expect.arrayContaining([{ path: "agent.md", status: "unknown" }]),
        } });
      expectSameBytes(db.serialize(), before);
      // The delivery adapter is a fixture: this checks admission, not a FIFO read with no writer.
      expect(await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "replace" }))
        .toMatchObject({ ok: true, warnings: expect.arrayContaining([expect.stringContaining("agent.md")]) });
      expect(killed).toEqual([seat.sessionName]);
      expect(livePanes.get(seat.sessionName)).toBe("%fresh");
    });

    it.skipIf(process.platform === "win32").each(["control", "preview", "replacement"])(
      "preserves a finite pipe's contents for delivery after %s", async action => {
        const seat = startupSeat();
        const file = seat.files[0]!.absolutePath;
        const ready = `${file}.writer-ready`;
        const done = `${file}.writer-done`;
        fs.unlinkSync(file);
        execFileSync("mkfifo", [file]);
        const writer = spawn(process.execPath, ["-e", `
          const fs = require("node:fs");
          fs.writeFileSync(process.argv[2], "ready");
          fs.writeFileSync(process.argv[1], "PIPE_CONTENT");
          fs.writeFileSync(process.argv[3], "done");
        `, file, ready, done], { stdio: "ignore" });
        const closed = new Promise<number | null>(resolve => writer.once("close", resolve));
        let writerError: Error | undefined;
        writer.on("error", error => { writerError = error; });
        const open = fs.openSync;
        const spy = vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
          const fd = open(...args);
          if (args[0] === file) {
            // Hold a preflight reader open until the real writer finishes. This makes the destructive
            // open/close interleaving deterministic; after repair, preflight never opens the pipe.
            const until = Date.now() + 3000;
            while (!fs.existsSync(done) && Date.now() < until) {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
            }
            if (!fs.existsSync(done)) {
              fs.closeSync(fd);
              throw new Error("The finite writer did not finish while the preflight descriptor was open");
            }
          }
          return fd;
        });
        const read = () => execFileSync(process.execPath,
          ["-e", 'process.stdout.write(require("node:fs").readFileSync(process.argv[1]))', file],
          { encoding: "utf8", timeout: 3000 });
        try {
          await vi.waitFor(() => expect(fs.existsSync(ready)).toBe(true), { timeout: 3000 });
          if (action === "preview") {
            expect(await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true }))
              .toMatchObject({ complete: false, launchable: true, wouldStop: true });
          }
          if (action === "replacement") {
            let delivered: string | undefined;
            adapter.deliverStartup = async files => {
              if (files.some(source => source.absolutePath === file)) delivered = read();
              return { delivered: files.length, failed: [] };
            };
            expect(await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "replace" }))
              .toMatchObject({ ok: true });
            expect(delivered).toBe("PIPE_CONTENT");
          } else expect(read()).toBe("PIPE_CONTENT");
          expect(await closed).toBe(0);
          expect(writerError).toBeUndefined();
        } finally {
          spy.mockRestore();
          writer.kill("SIGKILL");
          await closed;
        }
      });

    it.each(["directory", "non-directory parent"])("blocks a required file that is a %s", async kind => {
      const seat = startupSeat();
      const file = seat.files[0]!;
      if (kind === "directory") {
        fs.unlinkSync(file.absolutePath);
        fs.mkdirSync(file.absolutePath);
      } else {
        file.absolutePath = path.join(file.absolutePath, "child.md");
        seat.save();
      }
      const before = db.serialize();
      expect(await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true }))
        .toMatchObject({ launchable: false, wouldStop: false });
      expect(await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "replace" }))
        .toMatchObject({ ok: false, code: "startup_file_missing" });
      expectSameBytes(db.serialize(), before);
      expect(killed).toEqual([]);
      expect(livePanes.get(seat.sessionName)).toBe("%old");
    });

    it("blocks a required file that is a mode-000 directory without opening it", async () => {
      const seat = startupSeat();
      const file = seat.files[0]!;
      fs.unlinkSync(file.absolutePath);
      fs.mkdirSync(file.absolutePath);
      fs.chmodSync(file.absolutePath, 0o000);
      const openSpy = vi.spyOn(fs, "openSync");
      try {
        const before = db.serialize();
        expect(await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true }))
          .toMatchObject({ launchable: false, wouldStop: false,
            startup: { fileChecks: expect.arrayContaining([{ path: "agent.md", status: "missing" }]) } });
        expect(await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "replace" }))
          .toMatchObject({ ok: false, code: "startup_file_missing" });
        expect(openSpy.mock.calls.some(call => call[0] === file.absolutePath)).toBe(false);
        expectSameBytes(db.serialize(), before);
        expect(killed).toEqual([]);
        expect(livePanes.get(seat.sessionName)).toBe("%old");
      } finally {
        openSpy.mockRestore();
        fs.chmodSync(file.absolutePath, 0o700);
      }
    });

    it("warns and proceeds with an unreadable required file, without exposing its read error", async () => {
      const seat = startupSeat();
      const unreadable = seat.files[0]!;
      const open = fs.openSync;
      const spy = vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
        if (args[0] === unreadable.absolutePath) throw Object.assign(new Error("PRIVATE_READ_ERROR"), { code: "EACCES" });
        return open(...args);
      });
      try {
        const before = db.serialize();
        const plan = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true });
        expect(plan).toMatchObject({ ok: true, complete: false, launchable: true, wouldStop: true,
          warnings: expect.arrayContaining([expect.stringContaining("agent.md")]),
          startup: { fileChecks: expect.arrayContaining([{ path: "agent.md", status: "unknown" }]) } });
        expect(JSON.stringify(plan)).not.toContain("PRIVATE_READ_ERROR");
        expectSameBytes(db.serialize(), before);
        const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "replace" });
        expect(result).toMatchObject({ ok: true, warnings: expect.arrayContaining([expect.stringContaining("agent.md")]) });
        expect(JSON.stringify(result)).not.toContain("PRIVATE_READ_ERROR");
        expect(killed).toEqual([seat.sessionName]);
      } finally { spy.mockRestore(); }
    });

    it("keeps the file check result when closing its descriptor fails", async () => {
      const seat = startupSeat();
      const close = fs.closeSync;
      const spy = vi.spyOn(fs, "closeSync").mockImplementationOnce(fd => {
        close(fd);
        throw new Error("PRIVATE_CLOSE_ERROR");
      });
      try {
        const plan = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true });
        expect(plan).toMatchObject({ launchable: true, complete: true });
        expect(JSON.stringify(plan)).not.toContain("PRIVATE_CLOSE_ERROR");
      } finally { spy.mockRestore(); }
    });

    it.each(["optional", "restore-only"])("keeps a missing %s file from blocking fresh delivery", async mode => {
      const seat = startupSeat();
      const file = seat.files[0]!;
      if (mode === "optional") file.required = false;
      else file.appliesOn = ["restore"];
      fs.rmSync(file.absolutePath);
      seat.save();
      const before = db.serialize();
      expect(await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true }))
        .toMatchObject({ complete: true, launchable: true, wouldStop: true });
      expectSameBytes(db.serialize(), before);
      expect(launchBinding).toBeNull();
      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "replace" });
      expect(result.ok).toBe(true);
      expect(killed).toEqual([seat.sessionName]);
      expect(livePanes.get(seat.sessionName)).toBe("%fresh");
    });

    it.each(["guidance_merge", "skill_install", "send_text", "auto"] as const)("checks required %s delivery again after a successful preview", async deliveryHint => {
      const seat = startupSeat();
      const file = seat.files[0]!;
      file.deliveryHint = deliveryHint;
      seat.save();
      expect(await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true })).toMatchObject({ launchable: true });
      fs.rmSync(file.absolutePath);
      const before = db.serialize();
      expect(await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "replace after preview" }))
        .toMatchObject({ ok: false, code: "startup_file_missing" });
      expectSameBytes(db.serialize(), before);
      expect(killed).toEqual([]);
      expect(launchBinding).toBeNull();
    });

    it("does not make the best-effort skills bootstrap line a required launch input", async () => {
      const seat = startupSeat();
      seat.files[0]!.path = SEAT_SKILLS_BOOTSTRAP_BLOCK_ID;
      fs.rmSync(seat.files[0]!.absolutePath);
      seat.save();
      expect(await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true }))
        .toMatchObject({ launchable: true, complete: true });
    });

    it("checks a community harness's initial text but not the filesystem startup files it doesn't deliver", async () => {
      const seat = startupSeat();
      const presets = path.dirname(seat.files[0]!.absolutePath);
      fs.writeFileSync(path.join(presets, "agy.yaml"), "format: 1\nname: agy\ncommand: agy\nmaintainer: example\nfirst_input: true\n");
      for (const file of seat.files) fs.rmSync(file.absolutePath);
      db.prepare("UPDATE nodes SET runtime='agy' WHERE id=?").run(seat.node.id);
      db.prepare("UPDATE node_startup_context SET runtime='agy' WHERE node_id=?").run(seat.node.id);
      runtimeAdapters["agy"] = new CommunityHarnessRuntimeAdapter("agy", { presetsDir: () => presets, tmux: {
        hasSession: async () => true, getPaneCommand: async () => "agy", sendShellCommand: async () => ({ ok: true }),
      } });
      expect(await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true }))
        .toMatchObject({ launchable: true, complete: true });
      seat.files[0]!.deliveryHint = "send_text";
      seat.save();
      expect(await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true }))
        .toMatchObject({ launchable: false, blockers: expect.arrayContaining([{ code: "startup_file_missing", message: expect.stringContaining("agent.md") }]) });
    });

    it.each(["", "first_input: false\n"])("allows missing startup files when a community preset takes no first input (%s)", async declaration => {
      const seat = startupSeat();
      const presets = path.dirname(seat.files[0]!.absolutePath);
      fs.writeFileSync(path.join(presets, "agy.yaml"), `format: 1\nname: agy\ncommand: agy\nmaintainer: example\n${declaration}`);
      db.prepare("UPDATE nodes SET runtime='agy' WHERE id=?").run(seat.node.id);
      db.prepare("UPDATE node_startup_context SET runtime='agy' WHERE node_id=?").run(seat.node.id);
      seat.files[0]!.deliveryHint = "send_text";
      seat.save();
      for (const file of seat.files) fs.rmSync(file.absolutePath);
      runtimeAdapters["agy"] = new CommunityHarnessRuntimeAdapter("agy", { presetsDir: () => presets, tmux: {
        hasSession: async () => true, getPaneCommand: async () => "agy", sendShellCommand: async () => ({ ok: true }),
      } });
      const before = db.serialize();
      expect(await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true }))
        .toMatchObject({ complete: true, launchable: true, startup: { fileChecks: [] } });
      expectSameBytes(db.serialize(), before);
      expect(await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "replace" }))
        .toMatchObject({ ok: true });
      expect(killed).toEqual([seat.sessionName]);
    });

    it("allows missing startup files that the terminal adapter ignores", async () => {
      const seat = startupSeat();
      db.prepare("UPDATE nodes SET runtime='terminal' WHERE id=?").run(seat.node.id);
      db.prepare("UPDATE node_startup_context SET runtime='terminal' WHERE node_id=?").run(seat.node.id);
      runtimeAdapters["terminal"] = new TerminalAdapter();
      for (const file of seat.files) fs.rmSync(file.absolutePath);
      const before = db.serialize();
      expect(await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true }))
        .toMatchObject({ complete: true, launchable: true, startup: { fileChecks: [] } });
      expectSameBytes(db.serialize(), before);
      expect(await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "replace" }))
        .toMatchObject({ ok: true });
      expect(killed).toEqual([seat.sessionName]);
    });

    it.each([64, 7])("bounds startup-file probe reads with %i-byte reads without losing auto-hint classification or post-open read errors", async readChunk => {
      const seat = startupSeat();
      const target = seat.files[0]!;
      fs.writeFileSync(target.absolutePath, "x".repeat(65_536));
      const open = fs.openSync;
      const read = fs.readSync;
      const targetFds = new Set<number>();
      const targetReads: Array<{ end: number; returned: number }> = [];
      const openSpy = vi.spyOn(fs, "openSync").mockImplementation((...args) => {
        const fd = open(...args);
        // A later open can reuse the descriptor for an unrelated input.
        if (args[0] === target.absolutePath) targetFds.add(fd);
        else targetFds.delete(fd);
        return fd;
      });
      const readFileSpy = vi.spyOn(fs, "readFileSync");
      const readSyncSpy = vi.spyOn(fs, "readSync").mockImplementation((...args: unknown[]) => {
        const [fd, , , length, position] = args;
        const targetRead = typeof fd === "number" && targetFds.has(fd);
        if (targetRead) {
          if (typeof length !== "number" || typeof position !== "number") throw new Error("Probe must name its read range");
          args[3] = Math.min(length, readChunk);
        }
        const returned: unknown = Reflect.apply(read, fs, args);
        if (typeof returned !== "number") throw new Error("Expected a read byte count");
        if (targetRead && typeof length === "number" && typeof position === "number") {
          targetReads.push({ end: position + length, returned });
        }
        return returned;
      });
      try {
        const plan = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true });
        expect(plan).toMatchObject({ launchable: true, complete: true,
          startup: { fileChecks: expect.arrayContaining([{ path: "agent.md", status: "readable" }]) } });
        expect(readFileSpy.mock.calls.some((call) => call[0] === target.absolutePath || typeof call[0] === "number")).toBe(false);
        expect(targetReads.length).toBeGreaterThan(0);
        for (const call of targetReads) expect(call.end).toBeLessThanOrEqual(64);
        expect(targetReads.reduce((total, call) => total + call.returned, 0)).toBe(64);
        if (readChunk < 64) expect(targetReads.length).toBeGreaterThan(1);
      } finally {
        openSpy.mockRestore();
        readFileSpy.mockRestore();
        readSyncSpy.mockRestore();
      }

      // Post-open read failure (EIO) still classifies as unknown (advisory) without leaking the underlying error.
      const readSyncErr = vi.spyOn(fs, "readSync").mockImplementationOnce(() => {
        throw Object.assign(new Error("PRIVATE_EIO_DETAIL"), { code: "EIO" });
      });
      try {
        const plan = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true });
        expect(plan).toMatchObject({ ok: true, complete: false, launchable: true, wouldStop: true,
          startup: { fileChecks: expect.arrayContaining([{ path: "agent.md", status: "unknown" }]) } });
        expect(JSON.stringify(plan)).not.toContain("PRIVATE_EIO_DETAIL");
      } finally {
        readSyncErr.mockRestore();
      }

      // Community-harness `auto` file starting with `# SKILL` is still skipped as skill_install via bounded prefix.
      const presets = path.dirname(target.absolutePath);
      fs.writeFileSync(path.join(presets, "agy.yaml"), "format: 1\nname: agy\ncommand: agy\nmaintainer: example\nfirst_input: true\n");
      const skillPath = path.join(presets, "skill-auto.txt");
      fs.writeFileSync(skillPath, `# SKILL\n${"y".repeat(65_536)}`);
      seat.files[0] = { ...seat.files[0]!, path: "skill-auto.txt", absolutePath: skillPath, required: true, appliesOn: ["fresh_start"], deliveryHint: "auto" };
      seat.files.splice(1);
      seat.save();
      db.prepare("UPDATE nodes SET runtime='agy' WHERE id=?").run(seat.node.id);
      db.prepare("UPDATE node_startup_context SET runtime='agy' WHERE node_id=?").run(seat.node.id);
      runtimeAdapters["agy"] = new CommunityHarnessRuntimeAdapter("agy", { presetsDir: () => presets, tmux: {
        hasSession: async () => true, getPaneCommand: async () => "agy", sendShellCommand: async () => ({ ok: true }),
      } });
      const commReadFileSpy = vi.spyOn(fs, "readFileSync");
      try {
        const plan = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true });
        expect(plan).toMatchObject({ launchable: true, complete: true, startup: { fileChecks: [] } });
        // Only the small preset YAML may be read via readFileSync, never the 64 KiB startup file.
        expect(commReadFileSpy.mock.calls.some((call) => call[0] === skillPath || typeof call[0] === "number")).toBe(false);
      } finally {
        commReadFileSpy.mockRestore();
      }
    });

  });

  it.each([false, true])("previews fresh launch without changing target, siblings or startup state (live=%s)", async live => {
    const seat = seedSeat({ clean: !live });
    const sibling = rigRepo.addNode(seat.rig.id, "dev.qa", { runtime: "claude-code", cwd: "/sibling" });
    const siblingSession = sessionRegistry.registerSession(sibling.id, "dev-qa@fresh-rig");
    sessionRegistry.updateBinding(sibling.id, { tmuxSession: siblingSession.sessionName, tmuxPane: "%qa" });
    alive.add(siblingSession.sessionName);
    for (const name of ["project", "deliverStartup", "launchHarness", "checkReady"] as const) vi.spyOn(adapter, name);
    const before = db.serialize();
    const result = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true });
    expect(result).toMatchObject({ ok: true, planOnly: true, complete: true, launchable: true,
      currentOccupant: live ? "present" : "absent", wouldStop: live, stopRequired: live,
      siblings: [{ logicalId: "dev.qa", sessionName: siblingSession.sessionName, effect: "unchanged" }] });
    expect(result).not.toHaveProperty("command");
    expect(result).not.toHaveProperty("permission");
    expectSameBytes(db.serialize(), before);
    for (const name of ["createSession", "killSession", "startServer", "sendText", "sendKeys", "setSessionOption"] as const) expect(tmux[name]).not.toHaveBeenCalled();
    for (const name of ["project", "deliverStartup", "launchHarness", "checkReady"] as const) expect(adapter[name]).not.toHaveBeenCalled();
    expect(alive.has(siblingSession.sessionName)).toBe(true);
    expect(invalidations).toEqual([]);
    expect(activitySwaps).toEqual([]);
  });

  it("returns an incomplete redacted plan when tmux cannot be read, without repairing it", async () => {
    const seat = seedSeat();
    await service.stopSeat({ seatRef: seat.sessionName, reason: "fixture stop" });
    vi.clearAllMocks();
    vi.mocked(tmux.probeSession).mockRejectedValue(new Error("secret-provider-token"));
    const before = db.serialize();
    const result = await service.planFresh({ seatRef: seat.sessionName, fresh: true });
    expect(result).toMatchObject({ ok: true, planOnly: true, complete: false, launchable: null,
      currentOccupant: "unknown", stopRequired: null, wouldStop: null });
    expect(JSON.stringify(result)).not.toContain("secret-provider-token");
    expectSameBytes(db.serialize(), before);
    expect(tmux.startServer).not.toHaveBeenCalled();
    expect(tmux.createSession).not.toHaveBeenCalled();
    expect(tmux.killSession).not.toHaveBeenCalled();
  });

  it.each(["live", "adopted", "collision", "pane", "history"])("previews a known %s blocker without mutation", async mode => {
    const seat = seedSeat({ adopted: mode === "adopted", clean: mode === "collision" });
    if (mode === "collision") alive.add(seat.sessionName);
    if (mode === "pane") livePanes.set(seat.sessionName, "%other");
    if (mode === "history") {
      const old = sessionRegistry.registerSession(seat.node.id, "old@fresh-rig");
      sessionRegistry.updateStatus(old.id, "running");
      alive.add(old.sessionName);
    }
    const before = db.serialize();
    const result = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: mode !== "live" });
    expect(result).toMatchObject({ ok: true, planOnly: true, launchable: false, wouldStop: false });
    if (!result.ok) throw new Error("Expected resolved plan");
    expect(result.blockers.map(b => b.code)).toContain(mode === "adopted" ? "claimed_session" : ["collision", "pane"].includes(mode) ? "unmanaged_session_collision" : "session_live");
    if (mode === "history") expect(result.blockers).toEqual(expect.arrayContaining([
      expect.objectContaining({
        message: 'Historical session "old@fresh-rig" is still live; fresh launch refuses to change this seat.',
        guidance: "rig seat stop targets the seat's latest session, not a selected historical session; it may stop the current occupant instead.",
      }),
    ]));
    expectSameBytes(db.serialize(), before);
    expect(tmux.killSession).not.toHaveBeenCalled();
    expect(tmux.startServer).not.toHaveBeenCalled();
  });

  it("preserves the adopted seat name and names the release route in plans and execution", async () => {
    const seat = seedSeat({ adopted: true });
    const expected = {
      code: "claimed_session",
      message: `Seat "${seat.sessionName}" has an adopted/operator-owned occupant; fresh launch refuses even with --stop.`,
      // B5: rig unclaim releases it (the process keeps running); rig down leaves a session OpenRig didn't start.
      guidance: "Release it with rig unclaim 'dev-impl@fresh-rig' (its process keeps running), end that process and the underlying tmux session, "
        + "including any remaining shell, then launch fresh. Closing only its viewing window leaves the tmux session running. "
        + "rig down 'fresh-rig' leaves a session OpenRig didn't start running.",
    };
    const before = db.serialize();
    expect(await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true }))
      .toMatchObject({ launchable: false, wouldStop: false, blockers: expect.arrayContaining([expected]) });
    expectSameBytes(db.serialize(), before);
    expect(await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "fixture" }))
      .toMatchObject({ ok: false, ...expected });
    expect(tmux.killSession).not.toHaveBeenCalled();
    expect(tmux.createSession).not.toHaveBeenCalled();
  });

  it("names only the release route for an adopted seat joined with rig attach as an external CLI, since rig down leaves it running", async () => {
    const seat = seedSeat({ adopted: true });
    sessionRegistry.updateBinding(seat.node.id, { attachmentType: "external_cli", externalSessionName: seat.sessionName });
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "fixture" });
    expect(result).toMatchObject({ ok: false, code: "claimed_session" });
    if (result.ok) throw new Error("expected refusal");
    expect(result.guidance).toContain("rig unclaim 'dev-impl@fresh-rig'");
    expect(result.guidance).not.toContain("rig down");
    expect(tmux.killSession).not.toHaveBeenCalled();
  });

  it("keeps stop effects unknown when pane identity cannot be observed", async () => {
    const seat = seedSeat();
    vi.mocked(tmux.listPanes).mockRejectedValue(new Error("secret-pane-error"));
    const result = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true });
    expect(result).toMatchObject({ complete: false, launchable: null, currentOccupant: "present", stopRequired: null, wouldStop: null });
    expect(JSON.stringify(result)).not.toContain("secret-pane-error");
    expect(tmux.killSession).not.toHaveBeenCalled();
  });

  it("does not expose startup content or malformed JSON in a plan", async () => {
    const seat = seedSeat({ clean: true });
    const secret = "SECRET_STARTUP_CONTENT";
    db.prepare("UPDATE node_startup_context SET startup_actions_json = ? WHERE node_id = ?").run(JSON.stringify([
      { type: "send_text", value: secret, phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true },
    ]), seat.node.id);
    const valid = await service.planFresh({ seatRef: seat.sessionName, fresh: true });
    expect(valid).toMatchObject({ startup: { actionCount: 1 } });
    expect(JSON.stringify(valid)).not.toContain(secret);
    db.prepare("UPDATE node_startup_context SET startup_actions_json = ? WHERE node_id = ?").run(secret, seat.node.id);
    const invalid = await service.planFresh({ seatRef: seat.sessionName, fresh: true });
    expect(invalid).toMatchObject({ ok: false, planOnly: true, code: "startup_context_malformed" });
    expect(JSON.stringify(invalid)).not.toContain(secret);
  });

  it("execution resolves again when state changes after preview", async () => {
    const seat = seedSeat({ clean: true });
    expect(await service.planFresh({ seatRef: seat.sessionName, fresh: true })).toMatchObject({ launchable: true });
    alive.add(seat.sessionName);
    expect(await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "execute after preview" }))
      .toMatchObject({ ok: false, code: "unmanaged_session_collision" });
    expect(tmux.killSession).not.toHaveBeenCalled();
    expect(tmux.createSession).not.toHaveBeenCalled();
  });

  it.each(["missing", "runtime", "adapter", "ambiguous"])("refuses invalid %s preview inputs before native observation", async mode => {
    const seat = seedSeat({ clean: true, withContext: mode !== "missing" });
    if (mode === "runtime") db.prepare("UPDATE node_startup_context SET runtime = 'codex' WHERE node_id = ?").run(seat.node.id);
    if (mode === "adapter") {
      db.prepare("UPDATE nodes SET runtime = 'terminal' WHERE id = ?").run(seat.node.id);
      db.prepare("UPDATE node_startup_context SET runtime = 'terminal' WHERE node_id = ?").run(seat.node.id);
    }
    if (mode === "ambiguous") rigRepo.addNode(rigRepo.createRig("other-rig").id, "dev.impl", { runtime: "claude-code" });
    const result = await service.planFresh({ seatRef: "dev.impl", fresh: true });
    const code = { missing: "startup_context_missing", runtime: "startup_context_runtime_mismatch", adapter: "runtime_adapter_missing", ambiguous: "seat_ambiguous" }[mode];
    expect(result).toMatchObject({ ok: false, planOnly: true, launchable: false, code });
    expect(tmux.probeSession).not.toHaveBeenCalled();
    expect(tmux.startServer).not.toHaveBeenCalled();
    expect(tmux.createSession).not.toHaveBeenCalled();
  });

  it("reports typing protection without acquiring or modifying a lifecycle lock", async () => {
    const seat = seedSeat({ clean: true });
    const lifecycle = vi.fn();
    Object.defineProperty(tmux, "deliveryGuard", { value: { preference: () => ({ desired: true, effective: true }), lifecycle } });
    const result = await service.planFresh({ seatRef: seat.sessionName, fresh: true });
    expect(result).toMatchObject({ launchable: false, wouldStop: false, blockers: [{ code: "typing_guard_enabled" }] });
    expect(lifecycle).not.toHaveBeenCalled();
    expect(tmux.createSession).not.toHaveBeenCalled();
  });

  // #3076: queue-only refuses no lifecycle work, so the plan names no typing-protection blocker there, as execution
  // under lifecycle() doesn't; an explicit hold and urgent-only still do.
  it.each([
    [{ desired: true, effective: true, desiredLevel: "queue-only", effectiveLevel: "queue-only" }, false],
    [{ desired: true, effective: true }, true],
    [{ desired: true, effective: true, desiredLevel: "urgent-only", effectiveLevel: "urgent-only" }, true],
    [{ desired: true, effective: false, desiredLevel: "queue-only" }, false],
  ])("the plan's typing-protection blocker follows lifecycle's rule (%j: %s)", async (preference, blocked) => {
    const seat = seedSeat({ clean: true });
    const lifecycle = vi.fn();
    Object.defineProperty(tmux, "deliveryGuard", { value: { preference: () => preference, lifecycle } });
    const result = await service.planFresh({ seatRef: seat.sessionName, fresh: true }) as { blockers?: Array<{ code: string }> };
    expect((result.blockers ?? []).some(b => b.code === "typing_guard_enabled")).toBe(blocked);
    expect(lifecycle).not.toHaveBeenCalled();
    expect(tmux.createSession).not.toHaveBeenCalled();
  });

  it("uses a captured sibling snapshot if the rig disappears during asynchronous observation", async () => {
    const seat = seedSeat({ clean: true });
    vi.mocked(tmux.probeSession).mockImplementation(async () => {
      vi.spyOn(rigRepo, "getRig").mockReturnValue(null);
      return { state: "absent" };
    });
    expect(await service.planFresh({ seatRef: seat.sessionName, fresh: true })).toMatchObject({ ok: true, planOnly: true, siblings: [] });
  });

  it("does not promise a stop when a historical tmux probe is unknown", async () => {
    const seat = seedSeat();
    const historical = sessionRegistry.registerSession(seat.node.id, "old@fresh-rig");
    sessionRegistry.updateStatus(historical.id, "running");
    vi.mocked(tmux.probeSession).mockImplementation(async name => name === historical.sessionName
      ? { state: "transport_unavailable", cause: "fixture" } : { state: "present" });
    // Keep the canonical binding/row ownership proof independent of the history probe.
    const current = sessionRegistry.registerSession(seat.node.id, seat.sessionName);
    sessionRegistry.updateStatus(current.id, "running");
    const result = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true });
    expect(result).toMatchObject({ complete: false, launchable: null, wouldStop: null });
    expect(tmux.killSession).not.toHaveBeenCalled();
  });


  it("requires explicit fresh and a valid persisted startup context before mutation", async () => {
    const seat = seedSeat({ clean: true, withContext: false });
    const notExplicit = await service.launchFresh({ seatRef: "dev.impl", fresh: false, reason: "x" });
    expect(notExplicit).toMatchObject({ ok: false, code: "fresh_required" });
    const missing = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "x" });
    expect(missing).toMatchObject({ ok: false, code: "startup_context_missing" });
    expect(alive).not.toContain(seat.sessionName);

    db.prepare(
      "INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)",
    ).run(seat.node.id, "{", "[]", "[]", "claude-code");
    const malformed = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "x" });
    expect(malformed).toMatchObject({ ok: false, code: "startup_context_malformed" });
    expect(db.prepare("SELECT COUNT(*) AS c FROM sessions WHERE node_id = ?").get(seat.node.id)).toEqual({ c: 0 });
  });

  it.each(["authenticated", "none", "unknown"])("fresh launch consumes persisted proof selection %s", async (value) => {
    const seat = seedSeat({ clean: true });
    const actions = normalizeStartupBlock({ actions: [{ type: "startup_proof", value, idempotent: true }] }).actions;
    db.prepare("UPDATE node_startup_context SET startup_actions_json=? WHERE node_id=?").run(JSON.stringify(actions), seat.node.id);
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "fixture" });
    if (value === "unknown") {
      expect(result).toMatchObject({ ok: false, code: "startup_context_malformed" });
      expect(tmux.createSession).not.toHaveBeenCalled();
    } else {
      expect(result.ok).toBe(true);
      expect(projectedPlan?.startup.actions).toEqual(actions);
      expect(deriveOriented(db, seat.node.id)).toBe(value === "authenticated" ? "missing" : "n-a");
    }
  });

  it("refuses a live managed seat without stop and refuses an adopted seat even with stop", async () => {
    const live = seedSeat();
    expect(await service.launchFresh({ seatRef: live.sessionName, fresh: true, reason: "x" }))
      .toMatchObject({ ok: false, code: "session_live" });
    expect(killed).toEqual([]);

    const adoptedRig = rigRepo.createRig("adopted-rig");
    const adoptedNode = rigRepo.addNode(adoptedRig.id, "dev.adopted", { runtime: "claude-code", cwd: "/project" });
    const adoptedName = "dev-adopted@adopted-rig";
    const adopted = sessionRegistry.registerClaimedSession(adoptedNode.id, adoptedName);
    sessionRegistry.updateStatus(adopted.id, "running");
    sessionRegistry.updateBinding(adoptedNode.id, { tmuxSession: adoptedName, tmuxPane: "%adopted" });
    alive.add(adoptedName);
    db.prepare(
      "INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'claude-code')",
    ).run(adoptedNode.id);
    expect(await service.launchFresh({ seatRef: adoptedName, fresh: true, stop: true, reason: "x" }))
      .toMatchObject({ ok: false, code: "claimed_session" });
    expect(alive.has(adoptedName)).toBe(true);
  });

  describe("#3318 rehearsal: a pane its failed start left as a shell", () => {
    const idleShell = () => [{ pid: 4242, ppid: 1, pgid: 4242, tpgid: 4242, executableName: "zsh", command: "-zsh", argv: ["-zsh"],
      startedAt: "Sat Jan  1 12:00:00 2000" }];
    const markFailedStart = (seat: ReturnType<typeof seedSeat>, marker: { stage: "readiness_check" | "harness_not_started"; readinessCode?: string }) => {
      sessionRegistry.updateStartupStatus(seat.session!.id, marker.stage === "harness_not_started" ? "attention_required" : "failed");
      eventBus.emit({ type: "node.startup_failed", rigId: seat.rig.id, nodeId: seat.node.id, sessionId: seat.session!.id,
        error: "Readiness timeout after 30s — harness did not become interactive: The probe pane returned to a shell instead of staying inside the runtime.",
        stage: marker.stage, ...(marker.readinessCode ? { readinessCode: marker.readinessCode } : {}) });
    };

    it.each([
      { marker: { stage: "readiness_check" as const, readinessCode: "returned_to_shell" }, by: "a launch whose readiness saw it return to a shell" },
      { marker: { stage: "harness_not_started" as const }, by: "restore's bare-shell marker" },
    ])("replaces it without --stop, in the preview and the launch: $by", async ({ marker }) => {
      const seat = seedSeat();
      markFailedStart(seat, marker);
      listProcesses = async () => idleShell();
      const plan = await service.planFresh({ seatRef: seat.sessionName, fresh: true });
      expect(plan).toMatchObject({ ok: true, launchable: true, stopRequired: false, wouldStop: true, blockers: [] });
      expect((plan as { warnings: string[] }).warnings).toContain(
        "The seat's pane holds only a shell (its harness never started or returned to the shell), so a fresh launch replaces it without --stop.");
      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "replace the shell" });
      expect(result.ok).toBe(true);
      expect(killed).toEqual([seat.sessionName]);
      expect(result.warnings).toContain(
        "The seat's pane holds only a shell (its harness never started or returned to the shell), so a fresh launch replaces it without --stop.");
    });

    it("still needs --stop when a harness runs in that shell now", async () => {
      const seat = seedSeat();
      markFailedStart(seat, { stage: "readiness_check", readinessCode: "returned_to_shell" });
      listProcesses = async () => [{ ...idleShell()[0]!, tpgid: 5000 },
        { pid: 5000, ppid: 4242, pgid: 5000, tpgid: 5000, executableName: "claude", command: "claude", argv: ["claude"], startedAt: "Sat Jan  1 12:01:00 2000" }];
      expect(await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "x" })).toMatchObject({ ok: false, code: "session_live" });
      expect(killed).toEqual([]);
    });

    // r1 F1: the shell keeps the foreground while a harness started from it runs in the background or is suspended.
    it.each([
      { shape: "a background Claude", child: { executableName: "claude", command: "claude", argv: ["claude"] } },
      { shape: "a suspended Codex", child: { executableName: "codex", command: "codex resume", argv: ["codex", "resume"] } },
      { shape: "any other background job", child: { executableName: "sleep", command: "sleep 600", argv: ["sleep", "600"] } },
    ])("still needs --stop when the shell has $shape under it", async ({ child }) => {
      const seat = seedSeat();
      markFailedStart(seat, { stage: "readiness_check", readinessCode: "returned_to_shell" });
      listProcesses = async () => [...idleShell(),
        { pid: 5000, ppid: 4242, pgid: 5000, tpgid: 4242, startedAt: "Sat Jan  1 12:01:00 2000", ...child }];
      expect(await service.planFresh({ seatRef: seat.sessionName, fresh: true }))
        .toMatchObject({ launchable: false, stopRequired: true, blockers: [expect.objectContaining({ code: "session_live" })] });
      expect(await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "x" })).toMatchObject({ ok: false, code: "session_live" });
      expect(killed).toEqual([]);
    });

    // r1 F2: what changes while the pane is observed after the first proof is caught before the stop.
    it.each([
      { change: "a harness starts in the pane", during: () => { listProcesses = async () => [...idleShell(),
        { pid: 5000, ppid: 4242, pgid: 5000, tpgid: 4242, executableName: "claude", command: "claude", argv: ["claude"], startedAt: "Sat Jan  1 12:01:00 2000" }]; } },
      { change: "a later start reaches ready", during: (seat: ReturnType<typeof seedSeat>) => {
        eventBus.emit({ type: "node.startup_ready", rigId: seat.rig.id, nodeId: seat.node.id }); } },
    ])("still needs --stop when $change during the pane observation after the first proof", async ({ during }) => {
      const seat = seedSeat();
      markFailedStart(seat, { stage: "readiness_check", readinessCode: "returned_to_shell" });
      let emptySamples = 0;
      let samplesBeforeObservation = -1;
      listProcesses = async () => { emptySamples++; return idleShell(); };
      (tmux.listPanes as ReturnType<typeof vi.fn>).mockImplementationOnce(async (name: string) => {
        samplesBeforeObservation = emptySamples;
        during(seat);
        return [{ id: livePanes.get(name)!, index: 0, cwd: "/project", width: 80, height: 24, active: true }];
      });
      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "x" });
      expect(samplesBeforeObservation).toBe(2); // the first proof had seen an empty shell twice
      expect(result).toMatchObject({ ok: false, code: "session_live" });
      expect((result as { guidance?: string }).guidance).toContain("no longer holds only a failed start's shell");
      expect(killed).toEqual([]);
    });

    it("with the delivery guard, a startup event that arrives inside the stop refuses at its effect", async () => {
      const seat = seedSeat();
      markFailedStart(seat, { stage: "readiness_check", readinessCode: "returned_to_shell" });
      listProcesses = async () => idleShell();
      Object.defineProperty(tmux, "deliveryGuard", { value: {
        ownsLifecycle: () => true, checkInput: () => undefined, preference: () => ({ desired: false, effective: false }) } });
      tmux.killSession = vi.fn(async (name: string, beforeEffect?: () => void | Promise<void>): Promise<TmuxResult> => {
        eventBus.emit({ type: "node.startup_ready", rigId: seat.rig.id, nodeId: seat.node.id });
        try { await beforeEffect?.(); } catch (error) {
          return { ok: false, code: (error as { code?: string }).code ?? "guard_target_unknown", message: (error as Error).message } as TmuxResult;
        }
        killed.push(name);
        return { ok: true };
      }) as TmuxAdapter["killSession"];
      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "x" });
      expect(result).toMatchObject({ ok: false, code: "selection_changed" });
      expect((result as { message: string }).message).toContain("arrived before the stop");
      expect(tmux.killSession).toHaveBeenCalledWith(seat.sessionName, expect.any(Function));
      expect(killed).toEqual([]);
    });

    it("still needs --stop when the readiness failure wasn't a return to a shell", async () => {
      const seat = seedSeat();
      markFailedStart(seat, { stage: "readiness_check", readinessCode: "awaiting_runtime" });
      listProcesses = async () => idleShell();
      expect(await service.planFresh({ seatRef: seat.sessionName, fresh: true }))
        .toMatchObject({ launchable: false, stopRequired: true, blockers: [expect.objectContaining({ code: "session_live" })] });
      expect(await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "x" })).toMatchObject({ ok: false, code: "session_live" });
      expect(killed).toEqual([]);
    });

    it("still needs --stop when a later start of that session reached ready", async () => {
      const seat = seedSeat();
      markFailedStart(seat, { stage: "readiness_check", readinessCode: "returned_to_shell" });
      eventBus.emit({ type: "node.startup_ready", rigId: seat.rig.id, nodeId: seat.node.id });
      listProcesses = async () => idleShell();
      expect(await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "x" })).toMatchObject({ ok: false, code: "session_live" });
      expect(killed).toEqual([]);
    });
  });

  it("#3253: an explicit fresh --stop whose process limit can't be applied refuses before anything is stopped", async () => {
    const live = seedSeat();
    const plan = vi.fn(async () => ({ state: "not_applied" as const, kind: "unverified" as const, retryable: true,
      reason: "asking the systemd user manager timed out", requested: { tasksMax: 256 } }));
    (tmux as unknown as { seatProcessLimitsRecoveryPlan: typeof plan }).seatProcessLimitsRecoveryPlan = plan;
    const result = await service.launchFresh({ seatRef: live.sessionName, fresh: true, stop: true, reason: "x" });
    expect(result).toMatchObject({ ok: false, code: "process_limits_unverified", retryable: true,
      processLimits: { kind: "unverified", reason: "asking the systemd user manager timed out", requested: { tasksMax: 256 } },
      message: expect.stringMatching(/^Nothing was stopped or cleaned: .*timed out.*retry/) });
    expect(plan).toHaveBeenCalledWith(live.node.id);
    expect(killed).toEqual([]);
    expect(alive.has(live.sessionName)).toBe(true);
    expect(tmux.createSession).not.toHaveBeenCalled();
  });

  it("#3253: an explicit fresh of a stopped seat refuses before clean or supersede", async () => {
    const stopped = seedSeat();
    sessionRegistry.updateStatus(stopped.session!.id, "exited");
    alive.delete(stopped.sessionName);
    livePanes.delete(stopped.sessionName);
    const plan = vi.fn(async () => ({ state: "not_applied" as const, kind: "setup" as const, retryable: false,
      reason: "this daemon gives seats no launch environment", requested: { tasksMax: 256 } }));
    (tmux as unknown as { seatProcessLimitsRecoveryPlan: typeof plan }).seatProcessLimitsRecoveryPlan = plan;
    const before = db.serialize();
    const result = await service.launchFresh({ seatRef: stopped.sessionName, fresh: true, reason: "x" });
    expect(result).toMatchObject({ ok: false, code: "process_limits_setup", retryable: false,
      processLimits: { kind: "setup", reason: "this daemon gives seats no launch environment" } });
    expect(result).not.toHaveProperty("processLimits.state");
    expectSameBytes(db.serialize(), before);
    expect(sessionRegistry.getBindingForNode(stopped.node.id)).not.toBeNull();
    expect(tmux.probeSession).not.toHaveBeenCalled();
    expect(tmux.createSession).not.toHaveBeenCalled();
  });

  it("#3253: a launch refused for its limit after the plan passed keeps its process_limits code", async () => {
    const seat = seedSeat({ clean: true });
    (tmux as unknown as { seatProcessLimitsRecoveryPlan: () => Promise<null> }).seatProcessLimitsRecoveryPlan = async () => null;
    const problem = { kind: "unverified" as const, reason: "the seat's scope start was not confirmed in time", requested: { tasksMax: 256 } };
    (tmux.createSession as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: false as const, code: "process_limits_unverified",
      message: "not started", retryable: true, processLimits: problem });
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "x" });
    expect(result).toMatchObject({ ok: false, code: "process_limits_unverified", message: "not started", retryable: true,
      processLimits: problem });
  });

  it("checks historical occupants before stopping the current managed seat", async () => {
    const seat = seedSeat({ clean: true });
    const historical = sessionRegistry.registerSession(seat.node.id, "old-impl@fresh-rig");
    sessionRegistry.updateStatus(historical.id, "running");
    const current = sessionRegistry.registerSession(seat.node.id, seat.sessionName);
    sessionRegistry.updateStatus(current.id, "running");
    sessionRegistry.updateBinding(seat.node.id, { tmuxSession: seat.sessionName, tmuxPane: "%old" });
    alive.add(seat.sessionName);
    livePanes.set(seat.sessionName, "%old");
    alive.add(historical.sessionName);
    const before = db.serialize();
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "history gate" });
    expect(result).toMatchObject({
      ok: false, code: "session_live",
      message: `Historical session "${historical.sessionName}" is still live; fresh launch refuses to change this seat.`,
      guidance: "rig seat stop targets the seat's latest session, not a selected historical session; it may stop the current occupant instead.",
    });
    expect(killed).toEqual([]);
    expectSameBytes(db.serialize(), before);
    expect(tmux.startServer).not.toHaveBeenCalled();
  });

  it("refuses an unmanaged canonical collision even when the database seat is clean", async () => {
    const seat = seedSeat({ clean: true });
    alive.add(seat.sessionName);
    const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, stop: true, reason: "x" });
    expect(result).toMatchObject({ ok: false, code: "unmanaged_session_collision" });
    // A session someone released with rig unclaim and left open is the usual cause: say how to clear it.
    expect(result).toMatchObject({
      guidance: "If you released this session with rig unclaim, end that underlying tmux session, including any remaining shell, "
        + "then launch again. Closing only its viewing window doesn't end the session.",
    });
    expect(killed).toEqual([]);
    expect(alive.has(seat.sessionName)).toBe(true);
  });

  it("does not mistake a historical canonical row for ownership of a current unmanaged collision", async () => {
    const seat = seedSeat();
    alive.delete(seat.sessionName);
    const newer = sessionRegistry.registerSession(seat.node.id, "r00-current-other");
    sessionRegistry.updateStatus(newer.id, "running");
    sessionRegistry.updateBinding(seat.node.id, { tmuxSession: "r00-current-other", tmuxPane: "%other" });
    alive.add(seat.sessionName);

    const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, stop: true, reason: "collision discriminator" });

    expect(result).toMatchObject({ ok: false, code: "unmanaged_session_collision" });
    expect(killed).toEqual([]);
    expect(alive.has(seat.sessionName)).toBe(true);
  });

  it("refuses to stop a canonical session whose live pane does not match the managed binding", async () => {
    const seat = seedSeat();
    livePanes.set(seat.sessionName, "%unmanaged");

    const result = await service.launchFresh({
      seatRef: "dev.impl",
      fresh: true,
      stop: true,
      reason: "live occupant ownership discriminator",
    });

    expect(result).toMatchObject({ ok: false, code: "unmanaged_session_collision" });
    expect(killed).toEqual([]);
    expect(alive.has(seat.sessionName)).toBe(true);
  });

  it("refuses when canonical-session existence is indeterminate because tmux transport is unavailable", async () => {
    const seat = seedSeat({ clean: true });
    vi.mocked(tmux.probeSession).mockResolvedValue({ state: "transport_unavailable", cause: "tmux socket unavailable" });

    const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "transport discriminator" });

    expect(result).toMatchObject({ ok: false, code: "tmux_probe_failed" });
    expect(alive.has(seat.sessionName)).toBe(false);
    expect(tmux.createSession).not.toHaveBeenCalled();
    expect(tmux.startServer).not.toHaveBeenCalled();
  });

  it.each(["probe failure", "collision"])("keeps a refused replacement degraded after stopping its occupant: %s", async (mode) => {
    const seat = seedSeat();
    sessionRegistry.updateStartupStatus(seat.session!.id, "ready");
    const sibling = rigRepo.addNode(seat.rig.id, "dev.qa", { runtime: "claude-code", cwd: "/sibling" });
    const siblingSession = sessionRegistry.registerSession(sibling.id, "dev-qa@fresh-rig");
    sessionRegistry.updateStatus(siblingSession.id, "running");
    sessionRegistry.updateStartupStatus(siblingSession.id, "ready");
    sessionRegistry.updateBinding(sibling.id, { attachmentType: "tmux", tmuxSession: siblingSession.sessionName, tmuxPane: "%qa" });
    alive.add(siblingSession.sessionName);
    livePanes.set(siblingSession.sessionName, "%qa");
    // This hook runs after the managed occupant was killed, before the final probe.
    vi.mocked(tmux.startServer).mockImplementationOnce(async () => {
      if (mode === "collision") {
        alive.add(seat.sessionName);
        livePanes.set(seat.sessionName, "%unmanaged");
      } else {
        vi.mocked(tmux.probeSession).mockResolvedValueOnce({ state: "transport_unavailable", cause: "final probe failed" });
      }
      return { ok: true };
    });

    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "replace occupant" });
    expect(result).toMatchObject({ ok: false, code: mode === "collision" ? "unmanaged_session_collision" : "tmux_probe_failed" });
    expect(killed).toEqual([seat.sessionName]);
    expect(alive.has(siblingSession.sessionName)).toBe(true);
    expect(tmux.createSession).not.toHaveBeenCalled();
    expect(sessionRegistry.getBindingForNode(seat.node.id)).toBeNull();
    expect(db.prepare("SELECT COUNT(*) AS count FROM sessions WHERE node_id = ?").get(seat.node.id)).toEqual({ count: 1 });
    expect(getNodeInventory(db, seat.rig.id).find((entry) => entry.nodeId === seat.node.id)).toMatchObject({
      sessionStatus: "exited", intentionallyStopped: false,
    });
    expect(new PsProjectionService({ db }).getEntries().find((entry) => entry.rigId === seat.rig.id)).toMatchObject({
      lifecycleState: "degraded", status: "partial", nodeCount: 2, runningCount: 1,
    });
  });

  // Real tmux ends its server when the last session goes (exit-empty), and a
  // probe then fails "no server running": transport_unavailable, never absence.
  // new-session and startServer() each bring a server back.
  // tmux (3.3a to 3.8, measured on 3.6a) says "no server running on <socket>" when the socket file is still there and
  // nothing listens on it, as after exit-empty, `tmux kill-server` or a killed server. A socket file that's gone (a
  // restart's /tmp cleanup) is "error connecting to <socket> (No such file or directory)" instead.
  const SERVER_DOWN = {
    stale: "no server running on /tmp/tmux-1000/default",
    missing: "error connecting to /tmp/tmux-1000/default (No such file or directory)",
  };
  function modelServerLifetime(down: keyof typeof SERVER_DOWN = "stale") {
    const server = { up: true, starts: 0 };
    const createSession = vi.mocked(tmux.createSession).getMockImplementation()!;
    vi.mocked(tmux.createSession).mockImplementation(async (...args) => {
      server.up = true;
      return createSession(...args);
    });
    vi.mocked(tmux.killSession).mockImplementation(async (name: string) => {
      killed.push(name);
      alive.delete(name);
      livePanes.delete(name);
      if (alive.size === 0) server.up = false;
      return { ok: true };
    });
    vi.mocked(tmux.probeSession).mockImplementation(async (name: string) => {
      if (!server.up) return { state: "transport_unavailable", cause: SERVER_DOWN[down] };
      return alive.has(name) ? { state: "present" } : { state: "absent" };
    });
    vi.mocked(tmux.hasSession).mockImplementation(async (name: string) => server.up && alive.has(name));
    vi.mocked(tmux.startServer).mockImplementation(async () => {
      if (!server.up) {
        server.up = true;
        server.starts += 1;
      }
      return { ok: true };
    });
    return server;
  }

  describe("when stopping the managed occupant ends the tmux server", () => {
    it.each(["sole", "pair"] as const)("continues the requested fresh launch for a %s seat", async (shape) => {
      const seat = seedSeat();
      const retiringGeneration = sessionRegistry.currentOccupantTenure(seat.node.id)!.generationUuid;
      if (shape === "pair") alive.add("dev-qa@fresh-rig");
      const server = modelServerLifetime();

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "sole-seat fresh" });

      expect(result).toMatchObject({ ok: true, status: "ready", sessionName: seat.sessionName });
      if (!result.ok) return;
      expect(killed).toEqual([seat.sessionName]);
      expect(server.starts).toBe(shape === "sole" ? 1 : 0);
      expect(tmux.createSession).toHaveBeenCalledTimes(1);
      expect(alive.has(seat.sessionName)).toBe(true);
      expect(result.generation).not.toBe(retiringGeneration);
      expect(result.supersededSessionIds).toContain(seat.session!.id);
      expect(sessionRegistry.getBindingForNode(seat.node.id)?.tmuxPane).toBe("%fresh");
    });

    it("reopens an empty tmux server after an explicit stop before a fresh launch", async () => {
      const seat = seedSeat();
      const server = modelServerLifetime();

      const stopped = await service.stopSeat({ seatRef: seat.sessionName, reason: "operator requested stop" });
      expect(stopped).toMatchObject({ ok: true });
      expect(server).toEqual({ up: false, starts: 0 });

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "start a new occupant" });

      expect(result).toMatchObject({ ok: true, status: "ready", sessionName: seat.sessionName });
      expect(server).toEqual({ up: true, starts: 1 });
      expect(tmux.createSession).toHaveBeenCalledTimes(1);
      expect(alive.has(seat.sessionName)).toBe(true);
    });

    // `rig unclaim` releases an adopted session (its row detached, its binding cleared) and leaves its process running;
    // the person then ends it and its tmux session. When that was the server's last session, tmux exits with it.
    const releaseAdopted = (seat: ReturnType<typeof seedSeat>) => {
      sessionRegistry.markDetached(seat.session!.id);
      sessionRegistry.clearBinding(seat.node.id);
    };

    it("reopens an empty tmux server after rig unclaim released the seat's last session", async () => {
      const seat = seedSeat({ adopted: true });
      const server = modelServerLifetime();
      releaseAdopted(seat);
      alive.delete(seat.sessionName);
      livePanes.delete(seat.sessionName);
      server.up = false;

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "start a new occupant" });

      expect(result).toMatchObject({ ok: true, status: "ready", sessionName: seat.sessionName });
      expect(server).toEqual({ up: true, starts: 1 });
      expect(tmux.createSession).toHaveBeenCalledTimes(1);
      expect(killed).toEqual([]);
    });

    it("still refuses a released seat's fresh launch when its session is live behind a transport blip", async () => {
      const seat = seedSeat({ adopted: true });
      const server = modelServerLifetime();
      releaseAdopted(seat);
      // The released process is still running in its session; only the first probe fails.
      vi.mocked(tmux.probeSession).mockResolvedValueOnce({ state: "transport_unavailable", cause: "probe blip" });

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "start a new occupant" });

      expect(result).toMatchObject({ ok: false, code: "unmanaged_session_collision" });
      expect(server.starts).toBe(0);
      expect(tmux.createSession).not.toHaveBeenCalled();
      expect(killed).toEqual([]);
      expect(alive.has(seat.sessionName)).toBe(true);
    });

    // Unclaim doesn't end the process, and tmux can lose its socket while its server keeps running: the probe then
    // finds no socket file, and a server started at that path is a new, empty one. So the model keeps the two apart:
    // `alive` and `server.up` are what the socket answers, and the process table is what still runs.
    const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const lstart = (d: Date) => `${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${String(d.getDate()).padStart(2, " ")} `
      + `${[d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":")} ${d.getFullYear()}`;
    const processRow = (pid: number, ppid: number, startedAt: Date, command: string): ProcessTableRow =>
      ({ pid, ppid, pgid: pid, tpgid: -1, executableName: command.split(" ")[0]!, startedAt: lstart(startedAt), command });
    const observed = new Date(Date.now() - 60_000);
    const releasedWithLostSocket = async () => {
      const seat = seedSeat({ adopted: true });
      const server = modelServerLifetime("missing");
      // Recorded while the adopted seat ran; then released, and the daemon's identity sweep (every 5 s) runs.
      new SeatIdentityStore(db).upsert({
        nodeId: seat.node.id, verdict: "verified", evidenceSource: null, reason: null,
        evidence: { registeredPane: "%old", observedPid: 5151, observedPanePid: 5150, observedCommand: "claude", matchedLayer: 1 },
        sessionName: seat.sessionName, observedAt: observed.toISOString(),
      });
      releaseAdopted(seat);
      const blindPoll = { listSessions: async () => [] } as unknown as ConstructorParameters<typeof SeatIdentityReconciler>[0]["tmux"];
      await new SeatIdentityReconciler({ db, tmux: blindPoll }).reconcileAll();
      alive.delete(seat.sessionName);
      livePanes.delete(seat.sessionName);
      server.up = false;
      return { seat, server };
    };

    it("keeps refusing a released seat's fresh launch while its recorded process still runs behind a lost socket", async () => {
      const { seat } = await releasedWithLostSocket();
      const before = new Date(observed.getTime() - 10 * 60_000);
      readProcesses = async () => [processRow(5150, 900, before, "zsh"), processRow(900, 1, before, "tmux new-session")];

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "start a new occupant" });

      expect(result).toMatchObject({ ok: false, code: "tmux_probe_failed",
        guidance: expect.stringContaining("last ran as process 5150, which is still running") });
      expect(tmux.startServer).not.toHaveBeenCalled();
      expect(tmux.createSession).not.toHaveBeenCalled();
      expect(killed).toEqual([]);
      expect(sessionRegistry.getSessionsForRig(seat.rig.id).map((s) => s.status)).toEqual(["detached"]);
    });

    it.each([
      { name: "its recorded process has ended", rows: async () => [] as ProcessTableRow[] },
      { name: "its pid now belongs to a later process",
        rows: async () => [processRow(5150, 1, new Date(observed.getTime() + 30_000), "vim")] },
      { name: "the process table can't be read", rows: async (): Promise<ProcessTableRow[]> => { throw new Error("ps failed"); } },
    ])("reopens the server for a released seat when $name", async ({ rows }) => {
      const { seat, server } = await releasedWithLostSocket();
      readProcesses = rows;

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "start a new occupant" });

      expect(result).toMatchObject({ ok: true, status: "ready", sessionName: seat.sessionName });
      expect(server).toEqual({ up: true, starts: 1 });
      expect(tmux.createSession).toHaveBeenCalledTimes(1);
      expect(killed).toEqual([]);
    });

    // A host restart ends tmux with every seat in it. The daemon's boot reconcile then marks the managed sessions
    // detached (the server isn't there and nothing recorded is running) and keeps their bindings. Nothing was
    // stopped on purpose, so the first fresh launch after boot meets a missing socket (the restart's /tmp cleanup
    // removed it) on a managed, detached row.
    // The identity sweep observes a session after it was created: evidence at or after the session's created_at.
    const afterHostRestart = async (stillRunning: boolean,
      opts?: { noEvidence?: boolean; observedAt?: Date; down?: keyof typeof SERVER_DOWN }) => {
      const seat = seedSeat();
      const server = modelServerLifetime(opts?.down ?? "missing");
      const seen = opts?.observedAt ?? new Date();
      if (!opts?.noEvidence) new SeatIdentityStore(db).upsert({
        nodeId: seat.node.id, verdict: "verified", evidenceSource: null, reason: null,
        evidence: { registeredPane: "%old", observedPid: 6161, observedPanePid: 6160, observedCommand: "claude", matchedLayer: 1 },
        sessionName: seat.sessionName, observedAt: seen.toISOString(),
      });
      alive.delete(seat.sessionName);
      livePanes.delete(seat.sessionName);
      server.up = false;
      const before = new Date(seen.getTime() - 10 * 60_000);
      readProcesses = async () => stillRunning ? [processRow(6160, 1, before, "zsh")] : [];
      const boot = await new Reconciler({ db, sessionRegistry, eventBus, tmuxAdapter: tmux,
        readProcesses: () => readProcesses() }).reconcile(seat.rig.id);
      return { seat, server, boot };
    };

    it("reopens the server for a managed seat the boot reconcile detached after a host restart", async () => {
      const { seat, server, boot } = await afterHostRestart(false);
      expect(boot.detached).toBe(1);
      expect(sessionRegistry.getBindingForNode(seat.node.id)).not.toBeNull();

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "after a host restart" });

      expect(result).toMatchObject({ ok: true, status: "ready", sessionName: seat.sessionName });
      if (!result.ok) return;
      expect(server).toEqual({ up: true, starts: 1 });
      expect(tmux.createSession).toHaveBeenCalledTimes(1);
      expect(killed).toEqual([]);
      expect(result.supersededSessionIds).toContain(seat.session!.id);
    });

    it.each([
      { name: "the process table can't be read", noEvidence: false,
        rows: async (): Promise<ProcessTableRow[]> => { throw new Error("ps failed"); } },
      { name: "no process evidence was recorded for the session", noEvidence: true, rows: async () => [] as ProcessTableRow[] },
    ])("keeps refusing a detached managed seat when $name (its end isn't proven)", async ({ noEvidence, rows }) => {
      const { seat } = await afterHostRestart(false, { noEvidence });
      readProcesses = rows;

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "after a host restart" });

      expect(result).toMatchObject({ ok: false, code: "tmux_probe_failed",
        guidance: expect.stringContaining("no proof its recorded process ended") });
      expect(tmux.startServer).not.toHaveBeenCalled();
      expect(tmux.createSession).not.toHaveBeenCalled();
      expect(killed).toEqual([]);
      expect(sessionRegistry.getSessionsForRig(seat.rig.id).map((s) => s.status)).toEqual(["detached"]);
    });

    it("keeps refusing a detached managed seat whose recorded process is hidden from the daemon (EPERM/EACCES)", async () => {
      const { seat } = await afterHostRestart(false);
      hiddenPids = [6160];

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "after a host restart" });

      expect(result).toMatchObject({ ok: false, code: "tmux_probe_failed",
        guidance: expect.stringContaining("hidden from this daemon") });
      expect(tmux.startServer).not.toHaveBeenCalled();
      expect(tmux.createSession).not.toHaveBeenCalled();
      expect(killed).toEqual([]);
      expect(sessionRegistry.getSessionsForRig(seat.rig.id).map((s) => s.status)).toEqual(["detached"]);
    });

    it("keeps refusing when the only process evidence is older than the detached session (an earlier occupant's)", async () => {
      const { seat } = await afterHostRestart(false, { observedAt: new Date(Date.now() - 60 * 60_000) });

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "after a host restart" });

      expect(result).toMatchObject({ ok: false, code: "tmux_probe_failed",
        guidance: expect.stringContaining("since this session began") });
      expect(tmux.startServer).not.toHaveBeenCalled();
      expect(tmux.createSession).not.toHaveBeenCalled();
      expect(sessionRegistry.getSessionsForRig(seat.rig.id).map((s) => s.status)).toEqual(["detached"]);
    });

    it("keeps refusing when a replacement is recorded while the census runs (it may have started after the census began)", async () => {
      const { seat } = await afterHostRestart(false);
      // A poll records a replacement during the census; it started after the census began, so the census can't list it.
      let censuses = 0;
      readProcesses = async () => {
        censuses++;
        new SeatIdentityStore(db).upsert({
          nodeId: seat.node.id, verdict: "verified", evidenceSource: null, reason: null,
          evidence: { registeredPane: "%new", observedPid: 7171, observedPanePid: 7170, observedCommand: "claude", matchedLayer: 1 },
          sessionName: seat.sessionName, observedAt: new Date().toISOString(),
        });
        return [];
      };

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "after a host restart" });

      expect(result).toMatchObject({ ok: false, code: "tmux_probe_failed",
        guidance: expect.stringContaining("recorded while the process table was read") });
      expect(censuses).toBe(1);
      expect(tmux.startServer).not.toHaveBeenCalled();
      expect(tmux.createSession).not.toHaveBeenCalled();
      expect(killed).toEqual([]);
      expect(sessionRegistry.getSessionsForRig(seat.rig.id).map((s) => s.status)).toEqual(["detached"]);
    });

    it("keeps refusing a running managed seat's fresh launch while its socket is lost", async () => {
      const { seat, boot } = await afterHostRestart(true);
      expect(boot.detached).toBe(0);   // the reconcile kept it: its recorded process still runs

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "after a host restart" });

      expect(result).toMatchObject({ ok: false, code: "tmux_probe_failed" });
      expect(tmux.startServer).not.toHaveBeenCalled();
      expect(tmux.createSession).not.toHaveBeenCalled();
    });

    it("keeps refusing a detached managed seat whose recorded process still runs behind a lost socket", async () => {
      const { seat } = await afterHostRestart(false);
      const before = new Date(observed.getTime() - 10 * 60_000);
      readProcesses = async () => [processRow(6160, 1, before, "zsh")];

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "after a host restart" });

      expect(result).toMatchObject({ ok: false, code: "tmux_probe_failed",
        guidance: expect.stringContaining("last ran as process 6160, which is still running") });
      expect(tmux.startServer).not.toHaveBeenCalled();
      expect(tmux.createSession).not.toHaveBeenCalled();
    });

    // #3435 follow-up: `tmux kill-server` or a killed server leaves its socket file, so the next probe says "no server
    // running": nothing listens on that socket, so no seat runs on its server. The host stayed up, so the seat's row is
    // still running and its binding kept.
    const afterKillServer = async (opts: { stillRunning?: boolean; noEvidence?: boolean; down?: keyof typeof SERVER_DOWN } = {}) => {
      const seat = seedSeat();
      const server = modelServerLifetime(opts.down ?? "stale");
      const seen = new Date();
      if (!opts.noEvidence) new SeatIdentityStore(db).upsert({
        nodeId: seat.node.id, verdict: "verified", evidenceSource: null, reason: null,
        evidence: { registeredPane: "%old", observedPid: 8181, observedPanePid: 8180, observedCommand: "claude", matchedLayer: 1 },
        sessionName: seat.sessionName, observedAt: seen.toISOString(),
      });
      alive.delete(seat.sessionName);
      livePanes.delete(seat.sessionName);
      server.up = false;
      const before = new Date(seen.getTime() - 10 * 60_000);
      readProcesses = async () => opts.stillRunning ? [processRow(8180, 1, before, "zsh")] : [];
      return { seat, server };
    };

    it.each([
      { name: "its recorded process ended with the server", noEvidence: false },
      { name: "no process evidence was recorded for it", noEvidence: true },
    ])("reopens the server for a running managed seat after tmux kill-server left its socket, when $name", async ({ noEvidence }) => {
      const { seat, server } = await afterKillServer({ noEvidence });
      expect(sessionRegistry.getSessionsForRig(seat.rig.id).map((s) => s.status)).toEqual(["running"]);

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "after tmux kill-server" });

      expect(result).toMatchObject({ ok: true, status: "ready", sessionName: seat.sessionName });
      if (!result.ok) return;
      expect(server).toEqual({ up: true, starts: 1 });
      expect(tmux.createSession).toHaveBeenCalledTimes(1);
      expect(killed).toEqual([]);
      expect(result.supersededSessionIds).toContain(seat.session!.id);
    });

    it("reopens the server for a detached managed seat with no proof of its end when the socket is stale, not missing", async () => {
      const { seat, server, boot } = await afterHostRestart(false, { noEvidence: true, down: "stale" });
      expect(boot.detached).toBe(1);

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "after a host restart" });

      expect(result).toMatchObject({ ok: true, status: "ready", sessionName: seat.sessionName });
      expect(server).toEqual({ up: true, starts: 1 });
      expect(tmux.createSession).toHaveBeenCalledTimes(1);
    });

    it("keeps refusing after tmux kill-server while the seat's recorded process still runs", async () => {
      const { seat } = await afterKillServer({ stillRunning: true });

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "after tmux kill-server" });

      expect(result).toMatchObject({ ok: false, code: "tmux_probe_failed",
        guidance: expect.stringContaining("last ran as process 8180, which is still running") });
      expect(tmux.startServer).not.toHaveBeenCalled();
      expect(tmux.createSession).not.toHaveBeenCalled();
      expect(sessionRegistry.getSessionsForRig(seat.rig.id).map((s) => s.status)).toEqual(["running"]);
    });

    it("doesn't reopen for the same running seat when its socket file is missing, and says why", async () => {
      const { seat } = await afterKillServer({ down: "missing" });

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "socket file removed" });

      expect(result).toMatchObject({ ok: false, code: "tmux_probe_failed",
        guidance: expect.stringContaining("wasn't tried") });
      expect(result.ok === false && result.guidance).toContain("socket file is missing");
      expect(tmux.startServer).not.toHaveBeenCalled();
      expect(tmux.createSession).not.toHaveBeenCalled();
      expect(sessionRegistry.getSessionsForRig(seat.rig.id).map((s) => s.status)).toEqual(["running"]);
    });

    it.each([
      ["reports a failure", async (): Promise<TmuxResult> => ({ ok: false, code: "tmux_unavailable", message: "The terminal server did not become available." })],
      ["throws", async (): Promise<TmuxResult> => { throw new Error("The terminal server did not become available."); }],
    ])("keeps the refusal and names the reason when the reopen after tmux kill-server %s", async (_label, start) => {
      const { seat } = await afterKillServer();
      vi.mocked(tmux.startServer).mockImplementation(start);

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "after tmux kill-server" });

      expect(result).toMatchObject({ ok: false, code: "tmux_probe_failed",
        guidance: expect.stringContaining("The terminal server did not become available.") });
      expect(tmux.startServer).toHaveBeenCalledTimes(1);
      expect(tmux.createSession).not.toHaveBeenCalled();
    });

    it("proves older non-terminal rows absent on the restored server before superseding them", async () => {
      const seat = seedSeat({ clean: true });
      const older = sessionRegistry.registerSession(seat.node.id, "r00-dev-impl@fresh-rig");
      sessionRegistry.updateStatus(older.id, "running");
      const current = sessionRegistry.registerSession(seat.node.id, seat.sessionName);
      sessionRegistry.updateStatus(current.id, "running");
      sessionRegistry.updateBinding(seat.node.id, { tmuxSession: seat.sessionName, tmuxPane: "%old" });
      alive.add(seat.sessionName);
      livePanes.set(seat.sessionName, "%old");
      const server = modelServerLifetime();

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "old-row history" });

      expect(result).toMatchObject({ ok: true, status: "ready" });
      if (!result.ok) return;
      expect(server.starts).toBe(1);
      expect(vi.mocked(tmux.probeSession).mock.calls.map(([name]) => name)).toContain("r00-dev-impl@fresh-rig");
      expect(result.supersededSessionIds).toEqual(expect.arrayContaining([older.id, current.id]));
      expect(killed).toEqual([seat.sessionName]);
    });

    it("still refuses a same-name session that appears on the restored server", async () => {
      const seat = seedSeat();
      const server = modelServerLifetime();
      vi.mocked(tmux.startServer).mockImplementation(async () => {
        server.up = true;
        server.starts += 1;
        alive.add(seat.sessionName);
        livePanes.set(seat.sessionName, "%recreated");
        return { ok: true };
      });

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "recreated occupant" });

      expect(result).toMatchObject({ ok: false, code: "unmanaged_session_collision" });
      expect(killed).toEqual([seat.sessionName]);
      expect(tmux.createSession).not.toHaveBeenCalled();
      expect(livePanes.get(seat.sessionName)).toBe("%recreated");
    });

    it.each([
      ["the server cannot be restored", () => undefined],
      ["the probe fails with a permission error", () => { throw new Error("permission denied"); }],
    ])("keeps the transport refusal when %s", async (_label, afterStop) => {
      const seat = seedSeat();
      const server = modelServerLifetime();
      const probe = vi.mocked(tmux.probeSession).getMockImplementation()!;
      vi.mocked(tmux.probeSession).mockImplementation(async (name: string) => {
        if (!server.up) afterStop();
        return probe(name);
      });
      vi.mocked(tmux.startServer).mockResolvedValue({ ok: false, code: "tmux_unavailable", message: "The terminal server did not become available." });

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "transport stays down" });

      expect(result).toMatchObject({ ok: false, code: "tmux_probe_failed" });
      expect(killed).toEqual([seat.sessionName]);
      expect(tmux.createSession).not.toHaveBeenCalled();
    });

    it("neither stops nor starts a server when stop was not requested", async () => {
      const seat = seedSeat();
      const server = modelServerLifetime();

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "no stop" });

      expect(result).toMatchObject({ ok: false, code: "session_live" });
      expect(killed).toEqual([]);
      expect(tmux.startServer).not.toHaveBeenCalled();
      expect(server).toEqual({ up: true, starts: 0 });
    });

    it("does not start a server it did not stop when the socket file is missing: a seat with no server stays a transport refusal", async () => {
      seedSeat({ clean: true });
      const server = modelServerLifetime("missing");
      server.up = false;

      const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "server already down" });

      expect(result).toMatchObject({ ok: false, code: "tmux_probe_failed" });
      expect(tmux.startServer).not.toHaveBeenCalled();
      expect(tmux.createSession).not.toHaveBeenCalled();
    });

    it("starts the server for a seat with no session when its socket is there and nothing listens on it", async () => {
      const seat = seedSeat({ clean: true });
      const server = modelServerLifetime("stale");
      server.up = false;

      const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "server already down" });

      expect(result).toMatchObject({ ok: true, status: "ready", sessionName: seat.sessionName });
      expect(server).toEqual({ up: true, starts: 1 });
      expect(tmux.createSession).toHaveBeenCalledTimes(1);
    });
  });

  it("stops exactly the managed pod-aware occupant, launches fresh, and preserves sibling/work state", async () => {
    const seat = seedSeat();
    rigRepo.setNodeAdvisor(seat.node.id, "opus");
    const retiringGeneration = sessionRegistry.currentOccupantTenure(seat.node.id)!.generationUuid;
    const sibling = rigRepo.addNode(seat.rig.id, "dev.qa", { runtime: "claude-code", cwd: "/project" });
    const siblingName = "dev-qa@fresh-rig";
    const siblingSession = sessionRegistry.registerSession(sibling.id, siblingName);
    sessionRegistry.updateStatus(siblingSession.id, "running");
    sessionRegistry.updateBinding(sibling.id, { tmuxSession: siblingName, tmuxPane: "%sibling" });
    alive.add(siblingName);
    db.prepare(
      "INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body) VALUES ('q-fresh', '2026-09-03T00:00:00Z', '2026-09-03T00:00:00Z', 'op@rig', ?, 'pending', 'work')",
    ).run(seat.sessionName);

    const result = await service.launchFresh({
      seatRef: seat.sessionName,
      fresh: true,
      stop: true,
      reason: "deliberate blank restart",
      operator: "op@rig",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.sessionName).toBe(seat.sessionName);
    expect(result.model).toBe("claude-current");
    expect(result.advisor).toBe("opus");
    expect(result.generation).not.toBe(retiringGeneration);
    expect(killed).toEqual([seat.sessionName]);
    expect(alive.has(seat.sessionName)).toBe(true);
    expect(alive.has(siblingName)).toBe(true);
    expect((db.prepare("SELECT status FROM sessions WHERE id = ?").get(siblingSession.id) as { status: string }).status).toBe("running");
    expect((db.prepare("SELECT state FROM queue_items WHERE qitem_id = 'q-fresh'").get() as { state: string }).state).toBe("pending");
    expect(sessionRegistry.getBindingForNode(seat.node.id)?.tmuxPane).toBe("%fresh");
    expect(launchBinding).toMatchObject({ model: "claude-current", advisor: "opus", tmuxSession: seat.sessionName, tmuxPane: "%fresh" });
    expect(launchOpts).toEqual({ name: seat.sessionName, resumeToken: undefined });
    expect(projectedPlan?.entries.map((entry) => entry.effectiveId)).toEqual(["live-guidance"]);
    expect(invalidations).toEqual([{ retiringSessionName: seat.sessionName, successorSessionName: seat.sessionName, retiringGeneration }]);
    expect(activitySwaps).toEqual([{ nodeId: seat.node.id, generation: result.generation }]);
    expect(db.prepare("SELECT kind FROM occupant_tenures WHERE generation_uuid = ?").get(result.generation)).toEqual({ kind: "fresh" });
    const event = db.prepare("SELECT payload FROM events WHERE type = 'seat.fresh_launched' ORDER BY seq DESC LIMIT 1").get() as { payload: string };
    expect(JSON.parse(event.payload)).toMatchObject({
      sessionName: seat.sessionName,
      retiringGeneration,
      newGeneration: result.generation,
      nativeSessionId: "fresh-native-uuid",
      model: "claude-current",
      advisor: "opus",
      status: "ready",
    });
    expect(new SeatIdentityStore(db).getForNode(seat.node.id)).toMatchObject({
      verdict: "verified",
      evidence: { registeredPane: "%fresh" },
    });
    expect(getNodeInventory(db, seat.rig.id)[0]).toMatchObject({
      lifecycleState: "running",
      occupantLifecycle: "active",
      startupStatus: "ready",
    });
  });

  it("#116: a ready fresh launch supersedes the seat's failed full restore without rewriting it", async () => {
    const seat = seedSeat();
    eventBus.emit({ type: "restore.started", rigId: seat.rig.id, snapshotId: "snap-1" });
    eventBus.emit({
      type: "restore.completed",
      rigId: seat.rig.id,
      snapshotId: "snap-1",
      result: { snapshotId: "snap-1", preRestoreSnapshotId: "snap-0", rigResult: "failed", nodes: [{ nodeId: seat.node.id, logicalId: "dev.impl", status: "failed" }], warnings: [] },
    } as any);
    expect(getNodeInventory(db, seat.rig.id)[0]).toMatchObject({ restoreOutcome: "failed", lifecycleState: "attention_required" });

    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "replace the failed occupant" });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    const event = db.prepare("SELECT payload FROM events WHERE type = 'seat.fresh_launched' ORDER BY seq DESC LIMIT 1").get() as { payload: string };
    expect(JSON.parse(event.payload)).toMatchObject({ newGeneration: result.generation, status: "ready" });
    expect(sessionRegistry.currentOccupantTenure(seat.node.id)?.generationUuid).toBe(result.generation);
    expect(getNodeInventory(db, seat.rig.id)[0]).toMatchObject({
      restoreOutcome: "n-a",
      lifecycleState: "running",
      continuityOutcome: "fresh",
    });
    expect(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'restore.completed'").get()).toEqual({ n: 1 });
  });

  it("OPR.0.7.0.7: a fresh launch sends the seat's saved effort choice over its authored effort, and records it", async () => {
    const seat = seedSeat({ clean: true, runtime: "codex", model: "gpt-5.6-codex" });
    rigRepo.setNodeEffort(seat.node.id, "medium");
    rigRepo.setNodeEffortChoice(seat.node.id, "high");
    harnessResult = { ok: true, resumeToken: "codex-fresh-uuid", resumeType: "codex_thread_id" };
    paneCommand = "codex";

    const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "apply effort" });

    expect(result).toMatchObject({ ok: true, effort: "high" });
    expect(launchBinding).toMatchObject({ effort: "high" });
    const event = db.prepare("SELECT payload FROM events WHERE type = 'seat.fresh_launched' ORDER BY seq DESC LIMIT 1").get() as { payload: string };
    expect(JSON.parse(event.payload)).toMatchObject({ effort: "high" });
  });

  it("launches a Codex seat through the same fresh-only path without a resume carrier", async () => {
    const seat = seedSeat({ clean: true, runtime: "codex", model: "gpt-5.6-codex" });
    harnessResult = { ok: true, resumeToken: "codex-fresh-uuid", resumeType: "codex_thread_id" };
    paneCommand = "codex";

    const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "codex blank restart" });

    expect(result).toMatchObject({ ok: true, model: "gpt-5.6-codex", status: "ready" });
    expect(launchOpts).toEqual({ name: seat.sessionName, resumeToken: undefined });
    const event = db.prepare("SELECT payload FROM events WHERE type = 'seat.fresh_launched' ORDER BY seq DESC LIMIT 1").get() as { payload: string };
    expect(JSON.parse(event.payload)).toMatchObject({ nativeSessionId: "codex-fresh-uuid" });
  });

  it("takes a snapshot that names the new occupant, as a runtime switch does, so a later relaunch resumes its conversation", async () => {
    const seat = seedSeat({ clean: true, runtime: "codex", model: "gpt-5.6-codex" });
    harnessResult = { ok: true, resumeToken: "codex-fresh-uuid", resumeType: "codex_thread_id" };
    paneCommand = "codex";
    const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "codex blank restart" });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    const snapshot = db.prepare("SELECT kind, data FROM snapshots WHERE rig_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(seat.rig.id) as { kind: string; data: string };
    expect(snapshot.kind).toBe("fresh-launch");
    expect(JSON.parse(snapshot.data).activeSessionIdByNode?.[seat.node.id]).toBe(result.ok ? result.sessionId : "");
  });

  it("still launches when that snapshot can't be taken, and says a launch can resume the replaced conversation until the next one", async () => {
    seedSeat({ clean: true, runtime: "codex", model: "gpt-5.6-codex" });
    harnessResult = { ok: true, resumeToken: "codex-fresh-uuid", resumeType: "codex_thread_id" };
    paneCommand = "codex";
    const capture = vi.spyOn(SnapshotCapture.prototype, "captureSnapshot").mockImplementation(() => { throw new Error("disk full"); });
    try {
      const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "codex blank restart" });
      expect(result).toMatchObject({ ok: true, status: "ready" });
      expect(result.warnings).toEqual(expect.arrayContaining([
        "No snapshot was taken after this fresh launch (disk full). Until the next one is taken, a launch can resume the conversation this launch replaced.",
      ]));
    } finally { capture.mockRestore(); }
  });

  describe("an earlier session's recap, on request", () => {
    let codexHome: string;
    let savedCodexHome: string | undefined;
    beforeEach(() => {
      savedCodexHome = process.env.CODEX_HOME;
      codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-recap-codex-"));
      process.env.CODEX_HOME = codexHome;
    });
    afterEach(() => {
      if (savedCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = savedCodexHome;
      fs.rmSync(codexHome, { recursive: true, force: true });
    });
    /** A Codex seat with an earlier, ended session whose native id Core recorded. */
    function seatWithEarlier(): ReturnType<typeof seedSeat> {
      const seat = seedSeat({ clean: true, runtime: "codex", model: "gpt-5.6-codex" });
      const earlier = sessionRegistry.registerSession(seat.node.id, seat.sessionName);
      db.prepare("UPDATE sessions SET resume_type = 'codex_id', resume_token = 'thread-before', status = 'exited' WHERE id = ?").run(earlier.id);
      harnessResult = { ok: true, resumeToken: "codex-fresh-uuid", resumeType: "codex_thread_id" };
      paneCommand = "codex";
      return seat;
    }
    function earlierRecord(): void {
      const dir = path.join(codexHome, "sessions", "2026", "12", "04");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "rollout-2026-12-04T10-00-00-thread-before.jsonl"), [
        { type: "session_meta", payload: { id: "thread-before" } },
        { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "what broke the build?" }] } },
        { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "a missing import in the router" }] } },
      ].map((line) => JSON.stringify(line)).join("\n") + "\n");
    }
    const recapSends = () => vi.mocked(tmux.sendText).mock.calls.filter(([, text]) => text.includes("recap of the earlier one"));

    it("the plan says whether a recap is available, and why not", async () => {
      seatWithEarlier();
      expect(await service.planFresh({ seatRef: "dev.impl", fresh: true }))
        .toMatchObject({ ok: true, recap: { available: false, reason: expect.stringContaining("no longer in the seat's runtime home") } });
      earlierRecord();
      expect(await service.planFresh({ seatRef: "dev.impl", fresh: true })).toMatchObject({ ok: true, recap: { available: true, runtime: "codex" } });
    });

    it("sends the earlier session's recap to a fresh launch that asked, and says what was seen of it", async () => {
      seatWithEarlier();
      earlierRecord();
      const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, recap: true, reason: "start over with a recap" });
      expect(result).toMatchObject({ ok: true, status: "ready", recap: "accepted" });
      expect(recapSends()).toHaveLength(1);
      expect(recapSends()[0]![1]).toContain("This is a new session, started fresh on request.");
      expect(recapSends()[0]![1]).toContain("assistant: a missing import in the router");
      const row = db.prepare("SELECT continuity, recap FROM sessions WHERE id = ?").get(result.ok ? result.sessionId : "") as { continuity: string; recap: string };
      expect(row).toEqual({ continuity: "fresh", recap: "accepted" });
    });

    it("leaves a fresh launch that didn't ask blank", async () => {
      seatWithEarlier();
      earlierRecord();
      const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "blank restart" });
      expect(result).toMatchObject({ ok: true, status: "ready" });
      expect(result).not.toHaveProperty("recap");
      expect(recapSends()).toHaveLength(0);
    });

    it("launches fresh without a recap, and says why, when the earlier record is gone", async () => {
      seatWithEarlier();
      const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, recap: true, reason: "start over with a recap" });
      expect(result).toMatchObject({ ok: true, status: "ready", recap: "none" });
      expect(result.warnings).toEqual(expect.arrayContaining([expect.stringContaining("No earlier-session recap: the earlier session's record is no longer")]));
      expect(recapSends()).toHaveLength(0);
    });
  });

  // A recap held (never typed) when the turn before it was refused is kept for `rig seat continue`.
  describe("an earlier session's recap held by a refused start, through rig seat continue", () => {
    let claudeHome: string;
    let savedClaudeHome: string | undefined;
    beforeEach(() => {
      savedClaudeHome = process.env.CLAUDE_CONFIG_DIR;
      claudeHome = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-recap-claude-"));
      process.env.CLAUDE_CONFIG_DIR = claudeHome;
    });
    afterEach(() => {
      if (savedClaudeHome === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = savedClaudeHome;
      fs.rmSync(claudeHome, { recursive: true, force: true });
    });

    it("types the held recap exactly once across both attempts, in the continuation, and records it there", async () => {
      const seat = seedSeat({ clean: true });
      const actions = normalizeStartupBlock({ actions: [{ type: "send_text", value: "Configured startup instructions", idempotent: true }] }).actions;
      db.prepare("UPDATE node_startup_context SET startup_actions_json=? WHERE node_id=?").run(JSON.stringify(actions), seat.node.id);
      const earlier = sessionRegistry.registerSession(seat.node.id, seat.sessionName);
      db.prepare("UPDATE sessions SET resume_type = 'claude_id', resume_token = 'claude-before', status = 'exited' WHERE id = ?").run(earlier.id);
      const dir = path.join(claudeHome, "projects", "-project");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "claude-before.jsonl"), [
        { type: "user", sessionId: "claude-before", message: { role: "user", content: "what broke the build?" } },
        { type: "assistant", sessionId: "claude-before", message: { role: "assistant", content: [{ type: "text", text: "a missing import in the router" }] } },
      ].map((line) => JSON.stringify(line)).join("\n") + "\n");
      harnessResult = { ok: true, resumeToken: "claude-fresh-uuid", resumeType: "claude_id" };
      paneCommand = "claude";
      // The login expires once the configured instructions are submitted, and the person signs in before continuing.
      let refused = false, signedIn = false;
      vi.mocked(tmux.sendText).mockImplementation(async (_session: string, text: string) => {
        if (!signedIn && text.includes("Configured startup instructions")) refused = true;
        return { ok: true as const };
      });
      adapter.checkReady = async () => refused && !signedIn
        ? { ready: false, code: "login_required", reason: "Claude refused the request: Login expired · Please run /login" } : { ready: true };
      const recapSends = () => vi.mocked(tmux.sendText).mock.calls.filter(([, text]) => text.includes("recap of the earlier one"));

      const first = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, recap: true, reason: "start over with a recap" });
      expect(first).toMatchObject({ ok: false, status: "attention_required" });
      expect("message" in first ? first.message : "").toContain("rig seat continue");
      expect(recapSends()).toHaveLength(0);

      signedIn = true;
      const continued = await service.continueStartup(seat.sessionName);
      expect(continued).toMatchObject({ ok: true });
      expect(recapSends()).toHaveLength(1);
      expect(recapSends()[0]![1]).toContain("This is a new session, started fresh on request.");
      expect(recapSends()[0]![1]).toContain("assistant: a missing import in the router");
      const current = db.prepare("SELECT continuity, recap FROM sessions WHERE node_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
        .get(seat.node.id) as { continuity: string | null; recap: string | null };
      expect(current.continuity).toBe("fresh");
      expect(["consumed", "unconfirmed"]).toContain(current.recap);
      // Nothing is left to continue, so it can't be typed again.
      expect(await service.continueStartup(seat.sessionName)).toMatchObject({ ok: false, code: "continuation_unavailable" });
      expect(recapSends()).toHaveLength(1);
    });
  });

  it("supersedes historically ambiguous dead rows without selecting a continuity source", async () => {
    const seat = seedSeat();
    alive.delete(seat.sessionName);
    const second = sessionRegistry.registerSession(seat.node.id, "r00-stale-other");
    sessionRegistry.updateStatus(second.id, "running");
    sessionRegistry.updateBinding(seat.node.id, { tmuxSession: "r00-stale-other", tmuxPane: "%stale" });
    const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "discard all history" });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.supersededSessionIds.sort()).toEqual([seat.session!.id, second.id].sort());
    expect(launchOpts).toEqual({ name: seat.sessionName, resumeToken: undefined });
  });

  it("keeps an auth-attention occupant and projects attention instead of false healthy", async () => {
    const seat = seedSeat({ clean: true });
    harnessResult = { ok: false, error: "login required", recovery: "attention_required", evidence: "login" };
    const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "auth discriminator" });
    expect(result).toMatchObject({ ok: false, code: "attention_required", status: "attention_required", sessionName: seat.sessionName });
    expect(alive.has(seat.sessionName)).toBe(true);
    expect(sessionRegistry.getBindingForNode(seat.node.id)?.tmuxPane).toBe("%fresh");
    expect(getNodeInventory(db, seat.rig.id)[0]).toMatchObject({
      lifecycleState: "attention_required",
      sessionStatus: "running",
      startupStatus: "attention_required",
    });
  });

  it("keeps a fresh occupant alive when its startup prompt remains staged", async () => {
    const seat = seedSeat({ clean: true });
    db.prepare("UPDATE node_startup_context SET startup_actions_json = ? WHERE node_id = ?").run(
      JSON.stringify([{ type: "send_text", builtin: "session_identity", value: "OpenRig session identity: dev-impl@fresh-rig", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true }]),
      seat.node.id,
    );
    let composer = "";
    vi.mocked(tmux.sendText).mockImplementation(async (_target, text) => {
      composer += text;
      return { ok: true };
    });
    tmux.capturePaneContent = vi.fn(async () => `❯ ${composer}\n────────────────────\n⏵⏵ accept edits on (shift+tab to cycle)\n`);
    const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "staged prompt preservation" });
    expect(result).toMatchObject({ ok: true, status: "ready" });
    expect(tmux.killSession).not.toHaveBeenCalled();
    expect(tmux.sendText).toHaveBeenCalledTimes(1);
    expect(composer).toContain("OpenRig session identity:");
    expect(alive.has(seat.sessionName)).toBe(true);
    expect(sessionRegistry.getBindingForNode(seat.node.id)?.tmuxPane).toBe("%fresh");
    expect(sessionRegistry.getSessionsForRig(seat.rig.id).at(-1)).toMatchObject({ status: "running", startupStatus: "ready" });
    const event = db.prepare("SELECT payload FROM events WHERE type = 'node.startup_ready' ORDER BY seq DESC LIMIT 1").get() as { payload: string };
    expect(JSON.parse(event.payload)).toMatchObject({ submission: { status: "staged", warning: expect.stringContaining("press Enter in that pane") } });
    expect(db.prepare("SELECT COUNT(*) AS c FROM events WHERE type = 'seat.fresh_launch_failed'").get()).toEqual({ c: 0 });
  });

  it("compensates a hard startup failure to zero live session and binding while retaining audit tenure", async () => {
    const seat = seedSeat({ clean: true });
    harnessResult = { ok: false, error: "binary missing" };
    adapter.project = async () => ({ projected: [], skipped: [], failed: [], warnings: ["Earlier projection warning"] });
    const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "hard failure proof" });
    expect(result).toMatchObject({ ok: false, code: "startup_failed", status: "failed", warnings: ["Earlier projection warning"] });
    expect(alive.has(seat.sessionName)).toBe(false);
    expect(sessionRegistry.getBindingForNode(seat.node.id)).toBeNull();
    const sessions = sessionRegistry.getSessionsForRig(seat.rig.id).filter((row) => row.nodeId === seat.node.id);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ status: "exited", startupStatus: "failed" });
    expect(sessionRegistry.currentOccupantTenure(seat.node.id)?.kind).toBe("fresh");
    expect(db.prepare("SELECT COUNT(*) AS c FROM events WHERE type = 'seat.fresh_launch_failed'").get()).toEqual({ c: 1 });
  });

  // #261: a fresh launch delivers stored built-in startup files from the RUNNING install;
  // a custom rig file with the same basename is delivered exactly as stored.
  it("#261 delivers stored built-ins from the running install and leaves custom files untouched", async () => {
    const seat = seedSeat({ clean: true });
    const custom = customStartupSource("CULTURE-default.md");
    const oldAssets = "/mise/installs/npm-openrig-cli/0.6.2/node_modules/@openrig/cli/daemon/assets";
    const running = path.resolve(import.meta.dirname, "../assets");
    const meta = { deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start", "restore"] };
    const stored = [
      { path: "CULTURE-default.md", absolutePath: `${oldAssets}/guidance/CULTURE-default.md`, ownerRoot: oldAssets, ...meta },
      { path: "openrig-onboarding-01.md", absolutePath: `${oldAssets}/onboarding/01-world-and-purpose.md`, ownerRoot: oldAssets, ...meta },
      { path: "CULTURE-default.md", ...custom, ...meta },
    ];
    db.prepare("UPDATE node_startup_context SET resolved_files_json=? WHERE node_id=?").run(JSON.stringify(stored), seat.node.id);
    const delivered: Array<{ path: string; absolutePath: string; ownerRoot: string; required: boolean }> = [];
    adapter.deliverStartup = async (files) => { delivered.push(...(files as typeof delivered)); return { delivered: files.length, failed: [] }; };
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "issue 261" });
    expect(result.ok).toBe(true);
    expect(delivered.map((f) => f.absolutePath).sort()).toEqual([
      custom.absolutePath,
      `${running}/guidance/CULTURE-default.md`,
      `${running}/onboarding/01-world-and-purpose.md`,
    ].sort());
    expect(delivered.every((f) => f.required)).toBe(true);
    const persisted = JSON.parse((db.prepare("SELECT resolved_files_json AS j FROM node_startup_context WHERE node_id=?").get(seat.node.id) as { j: string }).j) as Array<{ absolutePath: string }>;
    expect(persisted.some((f) => f.absolutePath.startsWith(oldAssets))).toBe(false);
  });

  // A selection saved before the context-entry floor: the fresh launch delivers the floor beside openrig-start.md, from the
  // running install, and records what it delivered, so the floor is saved once. Checked at the adapter, not the plan.
  it("a fresh launch from a selection saved before the context-entry floor delivers it and saves it once", async () => {
    const seat = seedSeat({ clean: true });
    const oldAssets = "/mise/installs/npm-openrig-cli/0.6.2/node_modules/@openrig/cli/daemon/assets";
    const running = path.resolve(import.meta.dirname, "../assets");
    const stored = [{ path: "openrig-start.md", absolutePath: `${oldAssets}/guidance/openrig-start.md`, ownerRoot: oldAssets,
      deliveryHint: "guidance_merge", required: false, appliesOn: ["fresh_start", "restore"] }];
    db.prepare("UPDATE node_startup_context SET resolved_files_json=? WHERE node_id=?").run(JSON.stringify(stored), seat.node.id);
    const delivered: Array<{ path: string; absolutePath: string; ownerRoot: string; required: boolean; deliveryHint: string; appliesOn: string[] }> = [];
    adapter.deliverStartup = async (files) => { delivered.push(...(files as typeof delivered)); return { delivered: files.length, failed: [] }; };
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "context-entry floor" });
    expect(result.ok).toBe(true);
    expect(delivered.map((f) => f.path)).toEqual(["openrig-start.md", "openrig-context-entry.md"]);
    expect(delivered[1]).toMatchObject({ absolutePath: `${running}/guidance/openrig-context-entry.md`, ownerRoot: running,
      required: false, deliveryHint: "guidance_merge", appliesOn: ["fresh_start", "restore"] });
    const persisted = JSON.parse((db.prepare("SELECT resolved_files_json AS j FROM node_startup_context WHERE node_id=?").get(seat.node.id) as { j: string }).j) as Array<{ path: string }>;
    expect(persisted.filter((f) => f.path === "openrig-context-entry.md")).toHaveLength(1);
  });

  // #261 extension: shipped-spec projection resources follow the running install; a plugin stored
  // outside daemon/specs and user resources are projected exactly as stored.
  it("#261 projects shipped-spec resources from the running install and leaves plugin/user entries untouched", async () => {
    const seat = seedSeat({ clean: true });
    resolveClaudeFragments = async () => ({ ok: false, reason: "no launch recipe for this older seat", missingRecipe: true });
    const oldSpecs = "/mise/installs/npm-openrig-cli/0.6.2/node_modules/@openrig/cli/daemon/specs";
    const runningSpecs = path.resolve(import.meta.dirname, "../specs");
    const entry = (over: Record<string, string>) => ({ category: "runtime_resource", effectiveId: "x", sourceSpec: "shared", resourcePath: "r", ...over });
    const stored = [
      entry({ effectiveId: "shared:claude-default-settings", sourcePath: `${oldSpecs}/agents/shared`, absolutePath: `${oldSpecs}/agents/shared/runtime/claude-settings.fragment.json`, resourceType: "claude_settings_fragment" }),
      entry({ category: "plugin", effectiveId: "shared:openrig-core", sourcePath: `${oldSpecs}/agents/shared`, absolutePath: "/home/u/.openrig/plugins/openrig-core" }),
      entry({ category: "guidance", effectiveId: "role", sourceSpec: "dev.impl", sourcePath: "/project/agents/impl", absolutePath: "/project/agents/impl/guidance/role.md" }),
    ];
    db.prepare("UPDATE node_startup_context SET projection_entries_json=? WHERE node_id=?").run(JSON.stringify(stored), seat.node.id);
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "issue 261 projection" });
    expect(result.ok).toBe(true);
    const byId = Object.fromEntries((projectedPlan?.entries ?? []).map((e) => [e.effectiveId, e]));
    expect(byId["shared:claude-default-settings"]).toMatchObject({
      sourcePath: `${runningSpecs}/agents/shared`, absolutePath: `${runningSpecs}/agents/shared/runtime/claude-settings.fragment.json`,
      resourceType: "claude_settings_fragment", category: "runtime_resource",
    });
    expect(byId["shared:openrig-core"]).toMatchObject({ sourcePath: `${oldSpecs}/agents/shared`, absolutePath: "/home/u/.openrig/plugins/openrig-core" });
    expect(byId["role"]).toMatchObject({ absolutePath: "/project/agents/impl/guidance/role.md" });
  });

  // #261 startup extension: shipped-spec startup files (kernel culture, agent role/startup context) follow the running install.
  it("#261 delivers shipped-spec startup files (pre- and post-launch) from the running install", async () => {
    const seat = seedSeat({ clean: true });
    const custom = customStartupSource("culture/CULTURE.md");
    const oldSpecs = "/mise/installs/npm-openrig-cli/0.6.2/node_modules/@openrig/cli/daemon/specs";
    const runningSpecs = path.resolve(import.meta.dirname, "../specs");
    const kernel = "rigs/launch/kernel";
    const agent = `${kernel}/agents/advisor/lead`;
    const stored = [
      { path: "culture/CULTURE.md", absolutePath: `${oldSpecs}/${kernel}/culture/CULTURE.md`, ownerRoot: `${oldSpecs}/${kernel}`, deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start", "restore"] },
      { path: "guidance/role.md", absolutePath: `${oldSpecs}/${agent}/guidance/role.md`, ownerRoot: `${oldSpecs}/${agent}`, deliveryHint: "send_text", required: true, appliesOn: ["fresh_start", "restore"] },
      { path: "culture/CULTURE.md", ...custom, deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start", "restore"] },
    ];
    db.prepare("UPDATE node_startup_context SET resolved_files_json=? WHERE node_id=?").run(JSON.stringify(stored), seat.node.id);
    const delivered: string[] = [];
    adapter.deliverStartup = async (files) => { delivered.push(...files.map((f) => f.absolutePath)); return { delivered: files.length, failed: [] }; };
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "issue 261 shipped specs" });
    expect(result.ok).toBe(true);
    // Pre-launch culture and the post-launch send_text role both arrive at the running install; custom is as stored.
    expect(delivered.sort()).toEqual([
      `${runningSpecs}/${agent}/guidance/role.md`,
      `${runningSpecs}/${kernel}/culture/CULTURE.md`,
      custom.absolutePath,
    ].sort());
    const persisted = JSON.parse((db.prepare("SELECT resolved_files_json AS j FROM node_startup_context WHERE node_id=?").get(seat.node.id) as { j: string }).j) as Array<{ path: string; absolutePath: string; deliveryHint: string }>;
    expect(persisted.find((f) => f.path === "guidance/role.md")).toMatchObject({ absolutePath: `${runningSpecs}/${agent}/guidance/role.md`, deliveryHint: "send_text" });
    expect(persisted.some((f) => f.absolutePath.startsWith(oldSpecs))).toBe(false);
  });
});
