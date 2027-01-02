import { ActivityGrantStore } from "../src/domain/activity-grants.js";
import { piAccountStateRoot, piAccountSwitchStateRoot } from "../src/domain/pi-account-state.js";
import { piSeatPaths } from "../src/adapters/pi-runner-protocol.js";
import { PiRuntimeAdapter } from "../src/adapters/pi-runtime-adapter.js";
import { OmpTuiRuntimeAdapter } from "../src/adapters/omp-tui-runtime-adapter.js";
import { locatedGuidanceContext } from "../src/domain/restore-guidance.js";
import type { NodeStartupSnapshot } from "../src/domain/types.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { OmpSeatLauncher } from "../src/adapters/omp-seat-launch.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { ompSeatLocation } from "../src/domain/omp-seat-location.js";
import { ompFiles } from "./helpers/omp-files.js";
import { createHash } from "node:crypto";
import { CommunityHarnessRuntimeAdapter, withCommunityHarnessResolver } from "../src/adapters/community-harness-runtime-adapter.js";
import { newLaunchAttempt } from "../src/domain/community-harness-launch-result.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { shellQuote } from "../src/adapters/shell-quote.js";
import { ClaudeManagedLaunch } from "../src/domain/claude-managed-launch.js";
import { providerRoutes } from "../src/routes/provider.js";
// Slice 16: a live seat moves between Codex and Claude Code, successor first. Real repositories on an in-memory
// database; tmux and the runtime adapters are fakes that keep which pane each session holds, so the exchange, the
// rollback and the retirement are observable. The OMP regressions below use the real adapter and on-disk state.
// No native runtime runs here; separate stock-binary probes exercise OMP itself.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { createFullTestDb } from "./helpers/test-app.js";
import { queueRoutes } from "../src/routes/queue.js";
import { seatRoutes } from "../src/routes/seat.js";
import { transportRoutes } from "../src/routes/transport.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { DiscoveryRepository } from "../src/domain/discovery-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { activityRoutes } from "../src/routes/activity.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { DefaultOccupantInvalidator } from "../src/domain/occupant-invalidator.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { readSeatEffort } from "../src/domain/seat-effort.js";
import { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import { CheckpointStore } from "../src/domain/checkpoint-store.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { SeatRuntimeSwitchService, runtimeSwitchOwnStepRules, runtimeSwitchSummary } from "../src/domain/seat-runtime-switch-service.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { seatDeliveryGuardSchema } from "../src/db/migrations/087_seat_delivery_guard.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { PsmuxAdapter } from "../src/adapters/psmux.js";
import { SeatIdentityStore } from "../src/domain/seat-identity-store.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { ensureSeatSkillPlugin, seatSkillLocation, seatSkillPaths } from "../src/domain/seat-skill-storage.js";
import { reconcileSkillLoadout, resolvePluginSkills } from "../src/domain/skill-catalog.js";

const SEAT = "dev-impl@seat-rig";

describe("live seat runtime switch", () => {
  let db: Database.Database;
  let home: string;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let queueRepo: QueueRepository;
  let panes: Map<string, string>;
  let sessionCreated: Map<string, string>;
  /** Each tmux session's own environment, as `new-session -e` and set-environment leave it. */
  let sessionEnvs: Map<string, Record<string, string>>;
  let serverStart: number | null;
  let typed: Array<{ target: string; text: string }>;
  let swaps: Array<{ canonical: string; staged: string }>;
  let clock: number;
  let onSleep: (() => void | Promise<void>) | undefined;
  let checkReady: ReturnType<typeof vi.fn>;
  let declareOccupantSwap: ReturnType<typeof vi.fn>;
  let nodeId: string;
  let predecessorGeneration: string;

  const tmux = () => ({
    deliveryGuard: undefined,
    listPanes: vi.fn(async (name: string, _allWindows?: boolean) => panes.has(name) ? [{ id: panes.get(name)!, index: 0, cwd: "/project", width: 80, height: 24, active: true }] : []),
    listSessions: vi.fn(async () => [...panes.keys()].map((name) => ({ name, windows: 1, created: sessionCreated.get(name) ?? String(Date.parse("2026-10-24T01:00:00Z") / 1000), attached: false }))),
    serverStartTime: vi.fn(async () => serverStart),
    listWindows: vi.fn(async (name: string) => panes.has(name) ? [{ id: "@1", index: 0, name: "main", panes: 1, active: true }] : []),
    probeSession: vi.fn(async (name: string) => ({ state: panes.has(name) ? "present" : "absent" })),
    capturePaneScreen: vi.fn(async () => "predecessor screen tail"),
    createSession: vi.fn(async (name: string, _cwd?: string, env?: Record<string, string>) => { panes.set(name, "%5"); sessionEnvs.set(name, { ...env }); return { ok: true }; }),
    getSessionEnv: vi.fn(async (name: string, key: string) => sessionEnvs.get(name)?.[key]),
    setSessionEnv: vi.fn(async (name: string, key: string, value: string) => { sessionEnvs.set(name, { ...sessionEnvs.get(name), [key]: value }); }),
    unsetSessionEnv: vi.fn(async (name: string, key: string) => { const { [key]: _gone, ...rest } = sessionEnvs.get(name) ?? {}; sessionEnvs.set(name, rest); }),
    getDefaultShell: vi.fn(async () => "/bin/zsh"),
    getPaneCommand: vi.fn(async () => "zsh"),
    getPanePid: vi.fn(async (): Promise<number | null> => null),
    sendText: vi.fn(async (target: string, text: string) => { typed.push({ target, text }); return { ok: true }; }),
    sendKeys: vi.fn(async () => ({ ok: true })),
    swapRuntimeSwitchPanes: vi.fn(async (input: { stagingSession: string; canonicalSession: string; canonicalPane: string; stagedPane: string }) => {
      if (panes.get(input.canonicalSession) !== input.canonicalPane || panes.get(input.stagingSession) !== input.stagedPane) {
        return { ok: false, code: "runtime_switch_target_changed", message: "a pane moved" };
      }
      panes.set(input.canonicalSession, input.stagedPane);
      panes.set(input.stagingSession, input.canonicalPane);
      swaps.push({ canonical: input.canonicalPane, staged: input.stagedPane });
      return { ok: true };
    }),
    adoptRuntimeSwitchStaging: vi.fn(async () => ({ ok: true })),
    setRuntimeSwitchEnvironment: vi.fn(async () => ({ ok: true })),
    finishLaunchBinding: vi.fn(),
    setRemainOnExit: vi.fn(async () => ({ ok: true })),
    signalPaneProcess: vi.fn(async () => ({ ok: true })),
    isPaneDead: vi.fn(async () => true),
    killSession: vi.fn(async (name: string) => { panes.delete(name); return { ok: true }; }),
  });
  let fakeTmux: ReturnType<typeof tmux>;

  // Community harness presets this test writes, standing in for what an install puts on disk.
  let presetsDir: string;

  const adapter = (runtime: string): RuntimeAdapter => ({
    runtime,
    launchHarness: vi.fn(async () => ({ ok: true, resumeToken: runtime === "codex" ? "0198b1f0-0000-7000-8000-000000000001" : "11111111-2222-4333-8444-555555555555",
      resumeType: runtime === "codex" ? "codex_id" : "claude_id" })),
    checkReady,
    guidanceFileFor: () => ({ file: path.join(home, runtime, "AGENTS.md") }),
    prepareInput: () => async () => {},
    project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
    deliverStartup: vi.fn(async () => ({ delivered: [], failed: [] })),
  }) as unknown as RuntimeAdapter;

  const service = (overrides: Partial<ConstructorParameters<typeof SeatRuntimeSwitchService>[0]> = {}) => new SeatRuntimeSwitchService({
    db, rigRepo, sessionRegistry, discoveryRepo: new DiscoveryRepository(db), eventBus, tmuxAdapter: fakeTmux as unknown as TmuxAdapter, queueRepo,
    runtimeAdapters: { codex: adapter("codex"), "claude-code": adapter("claude-code"), pi: adapter("pi"), omp: adapter("omp"), "omp-tui": adapter("omp-tui") },
    occupantInvalidator: new DefaultOccupantInvalidator({ enforcer: { invalidateOccupant: vi.fn() }, contextUsage: { invalidateOccupantSidecar: vi.fn() }, queue: queueRepo }),
    activityOracle: { declareOccupantSwap }, openrigHome: home, readinessTimeoutMs: 1000, confirmPollMs: 1000,
    sleep: async (ms) => { clock += ms; await onSleep?.(); }, now: () => new Date(clock),
    ...overrides,
  });

  /** The fake's commands as native Windows' adapter, which exchanges psmux sessions by name with `arrangeSwitch`. */
  const nativeTmux = (arrangeSwitch: (pair: { staging: string }, direction: string) => Promise<unknown>, guard?: object) => {
    const native = Object.assign(Object.create(PsmuxAdapter.prototype) as PsmuxAdapter, fakeTmux,
      { arrangeSwitch: vi.fn(arrangeSwitch), awaitSwitchRenames: vi.fn(async () => {}), releaseSwitchHolds: vi.fn(async () => ({ ok: true as const })) });
    Object.defineProperties(native, { isNativeWindows: { value: true }, deliveryGuard: { value: guard } });
    return native;
  };

  const openSwitch = () => db.prepare("SELECT * FROM seat_runtime_switches ORDER BY created_at DESC LIMIT 1").get() as
    { id: string; phase: string; successor_generation: string; committed_at: string | null; outcome: string | null; attention: string | null } | undefined;
  const nodeRow = () => db.prepare("SELECT runtime, model, effort, effort_choice, codex_config_profile, advisor FROM nodes WHERE id = ?").get(nodeId) as Record<string, string | null>;
  const handoverTyped = () => typed.some((t) => t.target.startsWith("openrig-switch-") && t.text.includes("--confirm"));
  /** The staged successor reads the handover and confirms it through OpenRig, with its own generation. */
  const successorConfirms = (svc: SeatRuntimeSwitchService, note = "I'll pick up the claimed review first") => {
    onSleep = () => {
      const row = openSwitch();
      if (row?.phase !== "preparing" || !handoverTyped()) return;
      svc.confirm({ seatRef: SEAT, switchId: row.id, note, actorSession: SEAT, generation: row.successor_generation });
    };
  };

  beforeEach(async () => {
    db = createFullTestDb();
    home = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-switch-"));
    presetsDir = path.join(home, "community-harnesses");
    rigRepo = new RigRepository(db);
    sessionRegistry = new SessionRegistry(db);
    eventBus = new EventBus(db);
    queueRepo = new QueueRepository(db, eventBus, { validateRig: () => true, resolveOccupantGeneration: (name) => sessionRegistry.currentOccupantGenerationForSession(name) });
    panes = new Map([[SEAT, "%0"]]);
    sessionCreated = new Map();
    sessionEnvs = new Map();
    serverStart = Date.parse("2026-10-24T01:00:00Z") / 1000;
    typed = [];
    swaps = [];
    clock = Date.parse("2026-10-24T02:00:00Z");
    onSleep = undefined;
    checkReady = vi.fn(async () => ({ ready: true }));
    declareOccupantSwap = vi.fn();
    fakeTmux = tmux();
    const rig = rigRepo.createRig("seat-rig");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "codex", cwd: "/project", model: "gpt-5.5", effort: "high", codexConfigProfile: "fast" });
    nodeId = node.id;
    const session = sessionRegistry.registerSession(node.id, SEAT);
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateBinding(node.id, { tmuxSession: SEAT, tmuxPane: "%0" });
    predecessorGeneration = sessionRegistry.currentOccupantTenure(node.id)!.generationUuid;
  });
  afterEach(() => { db.close(); fs.rmSync(home, { recursive: true, force: true }); });

  it("refuses a pending rename before runtime-switch staging", async () => {
    db.prepare(`INSERT INTO seat_renames(rename_id,node_id,from_logical_id,to_logical_id,from_session,to_session,request_json,result_json,path_moves_pending)
      VALUES ('rename-switch',?,'dev.old','dev.impl','dev-old@seat-rig','dev-impl@seat-rig',?,'{"moves":[]}',1)`)
      .run(nodeId, JSON.stringify({ reason: "new role", actor: "owner@seat-rig" }));
    const result = await service().setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "switch runtime" });
    expect(result).toMatchObject({ ok: false, code: "rename_committed_moves_pending", message: expect.stringMatching(/rename-switch.*rig seat rename/s) });
    expect(sessionRegistry.getSessionsForRig(rigRepo.listRigs()[0]!.id)).toHaveLength(1);
    expect(db.prepare("SELECT 1 FROM seat_runtime_switches").get()).toBeUndefined();
    expect(typed).toEqual([]);
  });

  // Only tmux and the external OMP process are simulated here. The adapter, launch state, switch journal,
  // projection and receipt verification all use their production code and actual files.
  it.each(["success", "missing-handover", "wrong-hash", "replaced-process", "missing-activation"])(
    "switches with the real OMP adapter and verifies receipts: %s", async scenario => {
      const project = path.join(home, "project"); fs.mkdirSync(project);
      const sharedGuidance = path.join(project, "AGENTS.md"); fs.writeFileSync(sharedGuidance, "Operator project guidance\n");
      db.prepare("UPDATE nodes SET cwd = ? WHERE id = ?").run(project, nodeId);
      const makeLauncher = () => new OmpSeatLauncher({ tmux: fakeTmux as unknown as TmuxAdapter, fsOps: ompFiles,
        stateRoot: path.join(home, "state", "omp-tui"), seatExtensionPath: "/seat.js", sleep: async () => {},
        seatLocation: session => ompSeatLocation(db, session), contextSidecarPath: session => path.join(home, `${session}.context.json`),
      });
      const launcher = makeLauncher();
      let writerPid = 902;
      let writerStart = "2020-01-01T00:00:00Z";
      const processes = vi.fn(async () => [{ pid: writerPid, ppid: 901, command: "omp", startedAt: writerStart }]);
      const target = new OmpTuiRuntimeAdapter({ tmux: fakeTmux as unknown as TmuxAdapter, fsOps: ompFiles, launcher,
        sleep: async () => {}, listProcesses: processes });
      const originalPaths = launcher.paths(SEAT);
      fs.mkdirSync(originalPaths.agentDir, { recursive: true });
      fs.writeFileSync(path.join(originalPaths.agentDir, "auth.json"), "original seat credentials");
      fs.writeFileSync(originalPaths.statePath, "original seat state");
      let staging = "";
      let started = false;
      Object.assign(fakeTmux, {
        getPanePid: async () => 901,
        hasSession: async (session: string) => panes.has(session),
        sendShellCommand: async (session: string, command: string) => {
          staging = session;
          expect(session).not.toBe(SEAT);
          const files = launcher.paths(session);
          expect(files.statePath).not.toBe(originalPaths.statePath);
          expect(command).toContain(`${SEAT}.context.json`);
          const pending = JSON.parse(fs.readFileSync(files.statePath, "utf8"));
          const sessionFile = path.join(files.sessionsDir, "conversation.jsonl"); fs.writeFileSync(sessionFile, "{}");
          fs.writeFileSync(files.statePath, JSON.stringify({ ...pending, ready: true, pid: 902, nodeId, generation: openSwitch()!.successor_generation, sessionFile,
            sessionId: "omp-conversation", auth: "ok", inputProtocol: 1 }));
          started = true;
          return { ok: true };
        },
      });
      fakeTmux.getPaneCommand.mockImplementation(async () => started ? "omp" : "zsh");
      let last: { session: string; text: string; requestId: string; sha256: string } | undefined;
      fakeTmux.sendText.mockImplementation(async (session, text) => {
        typed.push({ target: session, text });
        const files = launcher.paths(session);
        const state = JSON.parse(fs.readFileSync(files.statePath, "utf8"));
        const request = JSON.parse(fs.readFileSync(`${files.statePath}.input.json`, "utf8"));
        const sha256 = createHash("sha256").update(text).digest("hex");
        expect(request).toMatchObject({ launchId: state.launchId, sha256 });
        expect(request.id).toBeTruthy();
        last = { session, text, requestId: request.id, sha256 };
        if ((session === staging && scenario === "missing-handover") || (session === SEAT && scenario === "missing-activation")) return { ok: true };
        fs.writeFileSync(files.statePath, JSON.stringify({ ...state,
          launchId: scenario === "replaced-process" ? "another-process" : state.launchId,
          inputReceipt: { sequence: (state.inputReceipt?.sequence ?? 0) + 1, requestId: request.id,
            sha256: scenario === "wrong-hash" ? "wrong" : sha256 },
        }));
        return { ok: true };
      });
      const svc = service({ runtimeAdapters: { "omp-tui": target } });
      fakeTmux.sendKeys.mockImplementation(async () => {
        expect(last).toBeDefined();
        expect(target.readSeatState(last!.session)?.inputReceipt).toMatchObject({ requestId: last!.requestId, sha256: last!.sha256 });
        if (last!.text.includes("--confirm")) {
          const row = openSwitch()!;
          svc.confirm({ seatRef: SEAT, switchId: row.id, actorSession: SEAT, generation: row.successor_generation, note: "Ready" });
        }
        return { ok: true };
      });
      const result = await svc.setRuntime({ seatRef: SEAT, runtime: "omp-tui", model: "openrouter/fixture", reason: "Use stock OMP" });
      expect(fs.readFileSync(sharedGuidance, "utf8")).toBe("Operator project guidance\n");
      expect(fs.readFileSync(path.join(launcher.paths(staging).agentDir, "AGENTS.md"), "utf8")).toContain("openrig");
      expect(fs.readFileSync(path.join(originalPaths.agentDir, "auth.json"), "utf8")).toBe("original seat credentials");
      expect(fs.readFileSync(originalPaths.statePath, "utf8")).toBe("original seat state");
      expect(JSON.parse(fs.readFileSync(`${launcher.paths(staging).statePath}.input.json`, "utf8"))).toEqual({});
      if (["missing-handover", "wrong-hash", "replaced-process"].includes(scenario)) {
        expect(result).toMatchObject({ ok: false, committed: false });
        expect(fakeTmux.sendKeys).not.toHaveBeenCalled();
        expect(nodeRow().runtime).toBe("codex");
        expect(launcher.paths(SEAT)).toEqual(originalPaths);
        return;
      }
      expect(result).toMatchObject({ ok: true, changed: true, recoveryPending: scenario === "missing-activation" });
      expect(fakeTmux.sendKeys).toHaveBeenCalledTimes(scenario === "success" ? 2 : 1);
      expect(nodeRow().runtime).toBe("omp-tui");
      // Reconstruct the launcher as after a daemon restart: no in-memory aliases may be needed.
      const restartedLauncher = makeLauncher();
      const restarted = new OmpTuiRuntimeAdapter({ tmux: fakeTmux as unknown as TmuxAdapter, fsOps: ompFiles,
        launcher: restartedLauncher, sleep: async () => {}, listProcesses: processes,
        boundPaneForSession: session => session === SEAT ? sessionRegistry.getBindingForNode(nodeId)?.tmuxPane ?? null : null });
      expect(restartedLauncher.paths(SEAT)).toEqual(launcher.paths(staging));
      // The successor's own guidance file rides with its saved context, as a start records it, so a restore looks there.
      expect((db.prepare("SELECT guidance_file FROM node_startup_context WHERE node_id = ?").get(nodeId) as { guidance_file: string | null } | undefined)
        ?.guidance_file).toBe(path.join(launcher.paths(staging).agentDir, "AGENTS.md"));
      // While the successor is current, a restore's reconciliation keeps that staging file (its teardown reads it).
      const savedGuidance: NodeStartupSnapshot = { projectionEntries: [], resolvedStartupFiles: [], startupActions: [], runtime: "omp-tui",
        guidanceFile: path.join(launcher.paths(staging).agentDir, "AGENTS.md") };
      expect((await locatedGuidanceContext(savedGuidance, restarted, { tmuxSession: SEAT } as NodeBinding))?.guidanceFile).toBe(savedGuidance.guidanceFile);
      expect(restarted.readSessionFile(SEAT)).toMatchObject({ ok: true, sessionFile: expect.stringContaining(staging) });
      if (scenario === "success") {
        const received = restarted.prepareInput(SEAT, "Next operator message");
        await fakeTmux.sendText(SEAT, "Next operator message");
        await received();
        await fakeTmux.sendKeys();
        sessionRegistry.registerClaimedSession(nodeId, SEAT, "adopt");
        expect(restartedLauncher.paths(SEAT)).toEqual(originalPaths);
        processes.mockImplementationOnce(async () => {
          // A second adoption while the daemon is checking the first cannot inherit its proof.
          sessionRegistry.registerClaimedSession(nodeId, SEAT, "adopt");
          return [{ pid: writerPid, ppid: 901, command: "omp", startedAt: writerStart }];
        });
        expect(await restarted.readLiveSessionFile(SEAT)).toMatchObject({ ok: false });
        expect(restartedLauncher.paths(SEAT)).toEqual(originalPaths);
        const binding = sessionRegistry.getBindingForNode(nodeId)!;
        expect(await restarted.checkReady({ ...binding, cwd: project })).toMatchObject({ ready: true });
        expect(makeLauncher().paths(SEAT)).toEqual(launcher.paths(staging));
        // The durable storage proof does not prove the sidecar's writer is still alive during an identity read.
        processes.mockResolvedValueOnce([{ pid: writerPid, ppid: 901, command: "omp", startedAt: writerStart }]).mockResolvedValueOnce([]);
        expect(await restarted.readLiveSessionFile(SEAT, undefined, binding.tmuxPane!)).toMatchObject({ ok: false });
        // Reusing the address and pane with a replacement process cannot expose the previous writer's files.
        writerPid = 903;
        sessionRegistry.registerClaimedSession(nodeId, SEAT, "adopt");
        expect(await restarted.readLiveSessionFile(SEAT)).toMatchObject({ ok: false });
        expect(restartedLauncher.paths(SEAT)).toEqual(originalPaths);
        expect(restarted.readSessionFile(SEAT)).toMatchObject({ ok: false });
        expect(() => restarted.prepareInput(SEAT, "operator message")).toThrow();
        // A reused PID beneath the right pane is still a different process if it started after cutover.
        writerPid = 902;
        writerStart = new Date(clock + 10_000).toISOString();
        const sidecar = launcher.paths(staging).statePath;
        fs.writeFileSync(sidecar, JSON.stringify({ ...JSON.parse(fs.readFileSync(sidecar, "utf8")), updatedAt: writerStart }));
        expect(await restarted.readLiveSessionFile(SEAT)).toMatchObject({ ok: false });
        expect(restartedLauncher.paths(SEAT)).toEqual(originalPaths);
        sessionRegistry.registerSession(nodeId, SEAT);
        expect(ompSeatLocation(db, SEAT).storageSession).toBe(SEAT);
        // Down, then a restore: its launch registers this new tenure, which runs in the canonical folder, so the saved
        // guidance file is reconciled with that folder's AGENTS.md for the restore's repair, replay and check.
        expect((await locatedGuidanceContext(savedGuidance, restarted, { tmuxSession: SEAT } as NodeBinding))?.guidanceFile)
          .toBe(path.join(originalPaths.agentDir, "AGENTS.md"));
        // When the canonical AGENTS.md is a link, the adapter answers with no file: the repository's AGENTS.md, so the
        // saved staging file is dropped. Only an answer that fails keeps the saved choice.
        const canonical = path.join(originalPaths.agentDir, "AGENTS.md"), shared = path.join(home, "shared-guidance.md");
        fs.mkdirSync(originalPaths.agentDir, { recursive: true });
        fs.rmSync(canonical, { force: true });
        fs.writeFileSync(shared, "Shared guidance");
        fs.symlinkSync(shared, canonical);
        expect(restarted.guidanceFileFor({ tmuxSession: SEAT } as NodeBinding)).toMatchObject({ file: null });
        const located = await locatedGuidanceContext(savedGuidance, restarted, { tmuxSession: SEAT } as NodeBinding);
        expect(located).not.toHaveProperty("guidanceFile");
        expect(located).toMatchObject({ runtime: "omp-tui", projectionEntries: [] });
        vi.spyOn(restarted, "guidanceFileFor").mockImplementationOnce(() => { throw new Error("unreadable"); });
        expect((await locatedGuidanceContext(savedGuidance, restarted, { tmuxSession: SEAT } as NodeBinding))?.guidanceFile).toBe(savedGuidance.guidanceFile);
      }
    });

  it("refuses linked private OMP guidance before launch without changing the project", async () => {
    const project = path.join(home, "project"); fs.mkdirSync(project);
    const shared = path.join(project, "AGENTS.md"); fs.writeFileSync(shared, "Operator guidance");
    db.prepare("UPDATE nodes SET cwd = ? WHERE id = ?").run(project, nodeId);
    const launcher = new OmpSeatLauncher({ tmux: fakeTmux as unknown as TmuxAdapter, fsOps: ompFiles,
      stateRoot: path.join(home, "state/omp"), seatExtensionPath: "/seat.js", seatLocation: session => ompSeatLocation(db, session) });
    const target = new OmpTuiRuntimeAdapter({ tmux: fakeTmux as unknown as TmuxAdapter, fsOps: ompFiles, launcher });
    const launch = vi.spyOn(target, "launchHarness");
    fakeTmux.createSession.mockImplementation(async session => {
      panes.set(session, "%5");
      const agentDir = launcher.paths(session).agentDir; fs.mkdirSync(agentDir, { recursive: true });
      fs.symlinkSync(shared, path.join(agentDir, "AGENTS.md"));
      return { ok: true };
    });
    expect(await service({ runtimeAdapters: { "omp-tui": target } }).setRuntime({ seatRef: SEAT, runtime: "omp-tui", reason: "Try switch" }))
      .toMatchObject({ ok: false, committed: false, message: expect.stringContaining("link") });
    expect(launch).not.toHaveBeenCalled();
    expect(fs.readFileSync(shared, "utf8")).toBe("Operator guidance");
    expect(sessionRegistry.getBindingForNode(nodeId)).toMatchObject({ tmuxPane: "%0" });
  });

  it.each([["codex", "omp"], ["omp", "codex"], ["omp", "omp-tui"], ["omp-tui", "omp"], ["codex", "omp-tui"], ["omp-tui", "codex"], ["claude-code", "omp-tui"], ["omp-tui", "claude-code"]])("switches %s to %s only after successor confirmation", async (from, to) => {
    db.prepare("UPDATE nodes SET runtime = ? WHERE id = ?").run(from, nodeId);
    const svc = service(); successorConfirms(svc);
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: to!, reason: "Use stock runtime" }))
      .toMatchObject({ ok: true, changed: true, from, to, recoveryPending: false });
    expect(nodeRow().runtime).toBe(to);
    if (to === "omp") {
      const base = path.join(home, "state", "omp");
      expect(piAccountStateRoot(db, base, SEAT, "omp")).toBe(piAccountSwitchStateRoot(base, openSwitch()!.successor_generation));
    }
    expect(sessionRegistry.getBindingForNode(nodeId)).toMatchObject({ tmuxSession: SEAT, tmuxPane: "%5" });
  });

  describe("on native Windows, where the exchange renames psmux sessions", () => {
    it("an exchange refused before any rename abandons the switch, with nothing to undo or recover", async () => {
      // An attached seat, say: a rollback would be refused the same way.
      const refused = { ok: false, message: "Expected the exact detached single-pane session", renamed: false };
      const native = nativeTmux(async () => refused);
      const svc = service({ tmuxAdapter: native }); successorConfirms(svc);
      const result = await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "x" });
      expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/couldn't be exchanged: Expected the exact detached/) });
      expect(result).not.toHaveProperty("recoveryPending");
      expect(vi.mocked(native.arrangeSwitch).mock.calls.map(([, direction]) => direction)).toEqual(["commit"]);
      expect(openSwitch()).toMatchObject({ phase: "abandoned", attention: null });
      expect(nodeRow().runtime).toBe("codex");
    });
    it("an exchange that failed after a rename is put back before the switch is abandoned", async () => {
      const native = nativeTmux(async (_pair, direction) => direction === "commit"
        ? { ok: false, message: "reply lost", renamed: true } : { ok: true, pane: "%0" });
      const svc = service({ tmuxAdapter: native }); successorConfirms(svc);
      expect(await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "x" })).toMatchObject({ ok: false });
      expect(vi.mocked(native.arrangeSwitch).mock.calls.map(([, direction]) => direction)).toEqual(["commit", "rollback"]);
      expect(openSwitch()).toMatchObject({ phase: "abandoned" });
    });
    it("the renamed successor keeps the fresh-pane standing its launch gave it, as a swapped tmux pane keeps its id", async () => {
      const guard = { ownsLifecycle: vi.fn(() => true), rebindLifecycle: vi.fn(), moveFreshLifecyclePane: vi.fn() };
      const native = nativeTmux(async () => ({ ok: true, pane: "psmux:seat:%1" }), guard);
      const svc = service({ tmuxAdapter: native }); successorConfirms(svc);
      expect(await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "x" })).toMatchObject({ ok: true, changed: true });
      // From the staged pane its launch noted (%5) to the renamed one: the guard moves a note only if there is one.
      expect(guard.moveFreshLifecyclePane).toHaveBeenCalledWith(nodeId, "%5", "psmux:seat:%1");
      expect(guard.rebindLifecycle.mock.invocationCallOrder[0]).toBeLessThan(guard.moveFreshLifecyclePane.mock.invocationCallOrder[0]!);
    });
    it("the renamed successor's run grant moves to its new pane address and activates at commit", async () => {
      const grants = new ActivityGrantStore(db);
      const target = adapter("claude-code");
      let stagedId = "";
      vi.mocked(target.launchHarness).mockImplementation(async binding => {
        const staged = grants.issue({ nodeId, generation: binding.launchGeneration!, issuedBy: "runner-launch", run: { runId: "staged",
          binding: { runtime: "claude-code", runner: 1, pane: binding.tmuxPane!, panePid: 200 } } });
        stagedId = staged.grantId;
        // While the successor starts, the identity sweep records the predecessor's process at the seat's address.
        new SeatIdentityStore(db).upsert({ nodeId, verdict: "unconfirmed", evidenceSource: "pane_process", reason: null, sessionName: SEAT,
          observedAt: new Date().toISOString(), evidence: { registeredPane: "psmux:seat:%1", observedPid: 100, observedPanePid: 100,
            observedCommand: "codex", matchedLayer: null } });
        return { ok: true, activityGrantId: stagedId };
      });
      const native = nativeTmux(async () => ({ ok: true, pane: "psmux:seat:%1" }));
      const svc = service({ tmuxAdapter: native, runtimeAdapters: { codex: adapter("codex"), "claude-code": target } }); successorConfirms(svc);
      expect(await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "x" })).toMatchObject({ ok: true, changed: true });
      // Issued for the staged pane (%5); the same process, under the seat's name.
      expect(grants.get(stagedId)!.binding).toEqual({ runtime: "claude-code", runner: 1, pane: "psmux:seat:%1", panePid: 200 });
      expect(grants.standing(stagedId)).toBe("current");
    });
    it("an OMP terminal seat switched by rename finds its successor's storage again after an adoption", async () => {
      const at = (session: string) => `psmux:${Buffer.from(session).toString("base64url")}:%1`;
      const native = nativeTmux(async () => ({ ok: true, pane: at(SEAT) }));
      // psmux addresses each pane under its session's name.
      Object.assign(native, { createSession: vi.fn(async (name: string, _cwd?: string, env?: Record<string, string>) => {
        panes.set(name, at(name)); sessionEnvs.set(name, { ...env }); return { ok: true };
      }) });
      const svc = service({ tmuxAdapter: native }); successorConfirms(svc);
      expect(await svc.setRuntime({ seatRef: SEAT, runtime: "omp-tui", reason: "x" })).toMatchObject({ ok: true, changed: true });
      const staging = (openSwitch() as unknown as { staging_session: string }).staging_session;
      sessionRegistry.registerClaimedSession(nodeId, SEAT, "adopt");
      expect(ompSeatLocation(db, SEAT)).toMatchObject({ storageSession: SEAT, pendingAdoption: { storageSession: staging, pane: at(SEAT) } });
    });
  });

  it("a tmux switch keeps the seat's identity record, which names the predecessor's own pane", async () => {
    new SeatIdentityStore(db).upsert({ nodeId, verdict: "unconfirmed", evidenceSource: "pane_process", reason: null, sessionName: SEAT,
      observedAt: new Date(clock).toISOString(), evidence: { registeredPane: "%0", observedPid: 100, observedPanePid: 100,
        observedCommand: "codex", matchedLayer: null } });
    const svc = service(); successorConfirms(svc);
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "x" })).toMatchObject({ ok: true, changed: true });
    expect(new SeatIdentityStore(db).getForNode(nodeId)?.evidence.registeredPane).toBe("%0");
  });

  it.each([
    ["relaunch_fresh", "relaunch_fresh", "resume_if_possible", "relaunch_fresh"],
    ["relaunch_fresh", "resume_if_possible", "resume_if_possible", "relaunch_fresh"],
    ["resume_if_possible", "relaunch_fresh", "resume_if_possible", "resume_if_possible"],
    ["resume_if_possible", "resume_if_possible", "resume_if_possible", "resume_if_possible"],
    ["resume_if_possible", "resume_if_possible", "relaunch_fresh", "relaunch_fresh"],
    ["relaunch_fresh", "relaunch_fresh", "checkpoint_only", "checkpoint_only"],
  ])("declared policy survives a planned and committed runtime switch then restore: %s (predecessor %s, spec %s)", async (policy, savedPolicy, specPolicy, expectedPolicy) => {
    const project = path.join(home, "project"), agentDir = path.join(home, "agents", "impl");
    fs.mkdirSync(project, { recursive: true }); fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, "agent.yaml"), `name: impl
version: "1.0.0"
defaults:
  lifecycle:
    restore_policy: ${specPolicy}
profiles:
  default:
    uses:
      skills: []
`);
    db.prepare("UPDATE nodes SET cwd = ?, agent_ref = ?, profile = 'default', resolved_spec_name = 'impl', restore_policy = ? WHERE id = ?").run(project, `path:${agentDir}`, policy, nodeId);
    db.prepare("UPDATE sessions SET restore_policy = ? WHERE node_id = ?").run(savedPolicy, nodeId);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'codex')").run(nodeId);
    const svc = service();
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Keep member lifecycle", dryRun: true })).toMatchObject({ ok: true, dryRun: true });
    successorConfirms(svc);
    const switched = await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Keep member lifecycle" });
    expect(switched, JSON.stringify(switched)).toMatchObject({ ok: true, changed: true });
    const rigId = rigRepo.getNode(nodeId)!.rigId;
    const successor = sessionRegistry.getSessionsForRig(rigId).find(row => row.status === "running")!;
    const afterSwitch = { node: rigRepo.getNode(nodeId)!.restorePolicy, session: successor.restorePolicy };
    const snapshotRepo = new SnapshotRepository(db), checkpointStore = new CheckpointStore(db);
    const snapshotCapture = new SnapshotCapture({ db, rigRepo, sessionRegistry, eventBus, snapshotRepo, checkpointStore });
    const snap = snapshotCapture.captureSnapshot(rigId, "auto-pre-down");
    for (const row of sessionRegistry.getSessionsForRig(rigId)) sessionRegistry.updateStatus(row.id, "exited");
    panes.clear(); db.prepare("DELETE FROM bindings WHERE node_id = ?").run(nodeId);
    const restoreTmux = { ...fakeTmux, hasSession: async () => false, getPanePid: async () => 1234, getPaneCommand: async () => "claude" } as unknown as TmuxAdapter;
    const resume = vi.fn(async () => ({ ok: true as const }));
    const orch = new RestoreOrchestrator({ db, rigRepo, sessionRegistry, eventBus, snapshotRepo, snapshotCapture, checkpointStore,
      nodeLauncher: new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: restoreTmux }), tmuxAdapter: restoreTmux,
      claudeResume: { canResume: () => true, resume } as never, codexResume: { canResume: () => false } as never,
      listProcesses: async () => [{ pid: 1234, ppid: 1, command: "zsh" }, { pid: 1235, ppid: 1234, command: `claude --resume ${successor.resumeToken}` }] });
    const restored = await orch.restore(snap.id, { adapters: { "claude-code": adapter("claude-code") } });
    expect({ afterSwitch, status: restored.ok ? restored.result.nodes[0]?.status : "failed" }).toEqual({
      afterSwitch: { node: expectedPolicy, session: expectedPolicy }, status: expectedPolicy !== "resume_if_possible" ? "fresh-primed" : "resumed" });
    expect(resume).toHaveBeenCalledTimes(expectedPolicy === "resume_if_possible" ? 1 : 0);
  });

  // What the agent is for (agent_summary) follows the spec the switch resolves again: set or cleared with its name, version and hash
  // when the switch commits, untouched when it doesn't.
  const summarySeat = (summary: string | undefined, stored: string | null) => {
    const project = path.join(home, "project"), agentDir = path.join(home, "agents", "impl");
    fs.mkdirSync(project, { recursive: true }); fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, "agent.yaml"), `name: impl
version: "1.0.0"
${summary !== undefined ? `summary: ${JSON.stringify(summary)}\n` : ""}profiles:
  default:
    uses:
      skills: []
`);
    db.prepare("UPDATE nodes SET cwd = ?, agent_ref = ?, profile = 'default', resolved_spec_name = 'impl', resolved_spec_hash = 'old-hash', agent_summary = ?, label = 'Chief of staff' WHERE id = ?")
      .run(project, `path:${agentDir}`, stored, nodeId);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'codex')").run(nodeId);
  };
  const summaryRow = () => db.prepare("SELECT agent_summary AS summary, resolved_spec_hash AS hash, label FROM nodes WHERE id = ?").get(nodeId) as { summary: string | null; hash: string | null; label: string | null };

  it.each([
    { name: "a runtime switch replaces the seat's summary", runtime: "claude-code", account: false, spec: "New purpose", stored: "Old purpose", expected: "New purpose" },
    { name: "a same-runtime account move replaces it", runtime: "codex", account: true, spec: "New purpose", stored: "Old purpose", expected: "New purpose" },
    { name: "a spec that no longer has a summary clears it", runtime: "claude-code", account: false, spec: undefined, stored: "Old purpose", expected: null },
    { name: "a seat with none gets the spec's", runtime: "claude-code", account: false, spec: "New purpose", stored: null, expected: "New purpose" },
  ] as const)("$name, beside the spec's new hash", async ({ runtime, account, spec, stored, expected }) => {
    summarySeat(spec, stored);
    const accountHome = account ? path.join(home, "api-account") : undefined;
    if (accountHome) fs.mkdirSync(accountHome);
    const svc = service(); successorConfirms(svc);
    const switched = await svc.setRuntime({ seatRef: SEAT, runtime, reason: "Move the seat", ...(accountHome ? { accountHome } : {}) });
    expect(switched, JSON.stringify(switched)).toMatchObject({ ok: true, changed: true });
    const row = summaryRow();
    expect(row.summary).toBe(expected);
    expect(row.hash).not.toBe("old-hash");
    // The member's readable name isn't the spec's: the switch keeps it.
    expect(row.label).toBe("Chief of staff");
  });

  it("a switch that doesn't commit leaves the seat's summary and the spec's hash as they were", async () => {
    summarySeat("New purpose", "Old purpose");
    const accountHome = path.join(home, "api-account"); fs.mkdirSync(accountHome);
    const result = await service().setRuntime({ seatRef: SEAT, runtime: "codex", reason: "Use API budget", accountHome, confirmTimeoutMs: 1000 });
    expect(result).toMatchObject({ ok: false, committed: false });
    expect(summaryRow()).toEqual({ summary: "Old purpose", hash: "old-hash", label: "Chief of staff" });
  });

  it.each(["pi", "codex", "claude-code"])("switches %s to Pi only after confirmation and selects durable isolated state", async from => {
    db.prepare("UPDATE nodes SET runtime = ?, model = 'mistral/devstral', effort_choice = 'max', codex_config_profile = NULL WHERE id = ?").run(from, nodeId);
    const base = path.join(home, "state", "pi");
    const original = piSeatPaths(base, SEAT).agentDir;
    fs.mkdirSync(original, { recursive: true });
    fs.writeFileSync(path.join(original, "auth.json"), "original-seat-login");
    fs.writeFileSync(path.join(original, "models.json"), "{\"providers\":{}}");
    const accountHome = path.join(home, "account"); fs.mkdirSync(accountHome);
    fs.writeFileSync(path.join(accountHome, "auth.json"), "selected-login");
    const item = await queueRepo.create({ sourceSession: "orch-lead@seat-rig", destinationSession: SEAT, body: "review" });
    queueRepo.claim({ qitemId: item.qitemId, destinationSession: SEAT });
    const target = adapter("pi");
    vi.mocked(target.launchHarness).mockImplementation(async binding => {
      expect(binding.accountHome).toBe(accountHome);
      expect(binding.launchWrapper).toEqual(from === "claude-code" ? undefined : ["wrapper", "--"]);
      expect(rigRepo.getEffectiveSeatEnv(nodeId).PI_CODING_AGENT_DIR).toBeUndefined();
      expect(piAccountStateRoot(db, base, SEAT)).toBe(base);
      expect(fs.readFileSync(path.join(original, "auth.json"), "utf8")).toBe("original-seat-login");
      const successor = piSeatPaths(piAccountSwitchStateRoot(base, binding.launchGeneration!), SEAT);
      if (from === "pi") expect(fs.readFileSync(path.join(successor.agentDir, "models.json"), "utf8")).toBe("{\"providers\":{}}");
      else expect(fs.existsSync(path.join(successor.agentDir, "models.json"))).toBe(false);
      expect(fs.existsSync(path.join(successor.agentDir, "auth.json"))).toBe(false);
      fs.mkdirSync(successor.sessionsDir, { recursive: true });
      const token = path.join(successor.sessionsDir, "conversation.jsonl");
      fs.writeFileSync(token, "{}");
      fs.writeFileSync(successor.runnerStatePath, JSON.stringify({ ready: true, sessionFile: token, launchId: "successor", updatedAt: "now" }));
      return { ok: true, resumeType: "pi_session_file", resumeToken: token };
    });
    if (from !== "claude-code") db.prepare("UPDATE nodes SET launch_wrapper = ? WHERE id = ?").run(JSON.stringify(["wrapper", "--"]), nodeId);
    const svc = service({ runtimeAdapters: { pi: target } }); successorConfirms(svc);
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: "pi", accountHome, reason: "Change budget" }))
      .toMatchObject({ ok: true, changed: true, from, to: "pi", claimsMoved: 1, recoveryPending: false });
    expect(nodeRow()).toMatchObject(from === "pi"
      ? { runtime: "pi", model: "mistral/devstral", effort: "high", effort_choice: "max" }
      : { runtime: "pi", model: null, effort: null, effort_choice: null });
    expect(rigRepo.getEffectiveSeatEnv(nodeId).PI_CODING_AGENT_DIR).toBe(accountHome);
    expect(piAccountStateRoot(db, base, SEAT)).toBe(piAccountSwitchStateRoot(base, openSwitch()!.successor_generation));
    expect(sessionRegistry.getBindingForNode(nodeId)).toMatchObject({ tmuxSession: SEAT, tmuxPane: "%5" });
    // A new adapter (as after a daemon restart) finds the committed occupant's sidecar, not the predecessor's.
    const reader = new PiRuntimeAdapter({ tmux: fakeTmux as unknown as TmuxAdapter, stateRoot: base,
      stateRootForSession: session => piAccountStateRoot(db, base, session), runnerEntryPath: "/runner.js",
      fsOps: { exists: fs.existsSync, readFile: p => fs.readFileSync(p, "utf8"), writeFile: fs.writeFileSync, mkdirp: p => fs.mkdirSync(p, { recursive: true }) } });
    expect(reader.readSessionFile(SEAT)).toMatchObject({ ok: true, sessionFile: expect.stringContaining("account-switches") });
    const rigId = (db.prepare("SELECT rig_id FROM nodes WHERE id = ?").get(nodeId) as { rig_id: string }).rig_id;
    const snapshot = new SnapshotRepository(db).findLatestRestoreUsable(rigId);
    expect(snapshot?.kind).toBe("runtime-switch");
    expect(snapshot?.data.nodes.find(node => node.id === nodeId)).toMatchObject({ accountHome, runtime: "pi" });
    expect(fs.readFileSync(path.join(original, "auth.json"), "utf8")).toBe("original-seat-login");
  });

  it("an unconfirmed Pi switch preserves its old account and state root", async () => {
    db.prepare("UPDATE nodes SET runtime = 'pi', account_home = '/accounts/old' WHERE id = ?").run(nodeId);
    const accountHome = path.join(home, "account"); fs.mkdirSync(accountHome); fs.writeFileSync(path.join(accountHome, "auth.json"), "{}");
    expect(await service().setRuntime({ seatRef: SEAT, runtime: "pi", accountHome, reason: "Try account", confirmTimeoutMs: 1 }))
      .toMatchObject({ ok: false, committed: false });
    expect(rigRepo.getEffectiveSeatEnv(nodeId).PI_CODING_AGENT_DIR).toBe("/accounts/old");
    expect(sessionRegistry.getBindingForNode(nodeId)).toMatchObject({ tmuxPane: "%0" });
    expect(piAccountStateRoot(db, home, SEAT)).toBe(home);
  });

  it.each([true, false])("clears a Pi selection preserving source credentials and the original login (configured home: %s)", async configured => {
    const accountHome = path.join(home, "account"); fs.mkdirSync(accountHome); fs.writeFileSync(path.join(accountHome, "auth.json"), "selected-login");
    db.prepare("UPDATE nodes SET runtime = 'pi', account_home = ?, env_json = ? WHERE id = ?")
      .run(accountHome, JSON.stringify(configured ? { PI_CODING_AGENT_DIR: "/accounts/configured" } : {}), nodeId);
    const base = path.join(home, "state", "pi");
    const original = piSeatPaths(base, SEAT).agentDir;
    fs.mkdirSync(original, { recursive: true });
    fs.writeFileSync(path.join(original, "auth.json"), "original-seat-login");
    const target = adapter("pi");
    vi.mocked(target.launchHarness).mockImplementation(async binding => {
      expect(binding.accountHome).toBeNull();
      const stagedAuth = path.join(piSeatPaths(piAccountSwitchStateRoot(base, binding.launchGeneration!), SEAT).agentDir, "auth.json");
      if (configured) expect(fs.existsSync(stagedAuth)).toBe(false);
      else expect(fs.readFileSync(stagedAuth, "utf8")).toBe("original-seat-login");
      expect(fs.readFileSync(path.join(original, "auth.json"), "utf8")).toBe("original-seat-login");
      expect(rigRepo.getEffectiveSeatEnv(nodeId).PI_CODING_AGENT_DIR).toBe(accountHome);
      return { ok: true };
    });
    const svc = service({ runtimeAdapters: { pi: target } }); successorConfirms(svc);
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: "pi", clearAccountHome: true, reason: "Back to configured" })).toMatchObject({ ok: true, changed: true, accountHome: null });
    expect(rigRepo.getEffectiveSeatEnv(nodeId).PI_CODING_AGENT_DIR).toBe(configured ? "/accounts/configured" : undefined);
    expect(fs.readFileSync(path.join(accountHome, "auth.json"), "utf8")).toBe("selected-login");
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: "pi", clearAccountHome: true, reason: "Already cleared" })).toMatchObject({ ok: true, changed: false });
  });

  it("previews Pi account costs without claiming a runtime change or lost model and effort", async () => {
    db.prepare("UPDATE nodes SET runtime = 'pi', model = 'mistral/devstral', effort_choice = 'max' WHERE id = ?").run(nodeId);
    const accountHome = path.join(home, "account"); fs.mkdirSync(accountHome);
    fs.writeFileSync(path.join(accountHome, "auth.json"), "synthetic-auth");
    const result = await service({ runtimeAdapters: { pi: adapter("pi") } }).setRuntime({
      seatRef: SEAT, runtime: "pi", accountHome, reason: "Change account", dryRun: true,
    });
    expect(result).toMatchObject({ ok: true, dryRun: true, from: "pi", to: "pi" });
    if (!result.ok || !result.dryRun) throw new Error("Expected switch preview");
    expect(result.costs.join("\n")).toContain("keeps its model and saved effort choice");
    expect(result.costs.join("\n")).not.toMatch(/change_runtime|settings are cleared/);
    expect(result.settings.model.value).toBe("mistral/devstral");
    expect(result.settings.effort.value).toBe("max");
  });

  it("a held machine refuses a runtime switch before staging a second agent", async () => {
    const result = await service({ hostHoldRefusal: () => ({ ok: false, code: "host_hold", message: "The disk is nearly full.", retryable: true }) })
      .setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "switch runtime" });
    expect(result).toMatchObject({ ok: false, code: "host_hold", retryable: true, message: "Nothing was changed: The disk is nearly full." });
    expect(fakeTmux.createSession).not.toHaveBeenCalled();
    expect(db.prepare("SELECT 1 FROM seat_runtime_switches").get()).toBeUndefined();
    expect(sessionRegistry.getSessionsForRig(rigRepo.listRigs()[0]!.id)).toHaveLength(1);
  });

  it("refuses Pi homes without credentials before staging", async () => {
    db.prepare("UPDATE nodes SET runtime = 'pi' WHERE id = ?").run(nodeId);
    expect(await service().setRuntime({ seatRef: SEAT, runtime: "pi", accountHome: home, reason: "No auth", dryRun: true })).toMatchObject({ ok: false, code: "invalid_runtime_settings" });
    expect(fakeTmux.createSession).not.toHaveBeenCalled();
  });

  it("switches to Pi and back with a confirmed successor and an isolated account", async () => {
    const accountHome = path.join(home, "mistral-plan");
    fs.mkdirSync(accountHome);
    fs.writeFileSync(path.join(accountHome, "auth.json"), "{}");
    const svc = service();
    successorConfirms(svc);
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: "pi", model: "mistral/devstral-latest", accountHome, reason: "Mistral plan" }))
      .toMatchObject({ ok: true, changed: true, to: "pi" });
    expect(rigRepo.getRig((db.prepare("SELECT rig_id FROM nodes WHERE id = ?").get(nodeId) as { rig_id: string }).rig_id)?.nodes.find(n => n.id === nodeId)).toMatchObject({ runtime: "pi", accountHome });
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: "codex", reason: "Pi allowance ran out" }))
      .toMatchObject({ ok: true, changed: true, to: "codex" });
    expect(rigRepo.getRig((db.prepare("SELECT rig_id FROM nodes WHERE id = ?").get(nodeId) as { rig_id: string }).rig_id)?.nodes.find(n => n.id === nodeId)).toMatchObject({ runtime: "codex" });
  });

  it("entering Pi does not revive an earlier Pi occupant's settings or credentials", async () => {
    const base = path.join(home, "state", "pi");
    const original = piSeatPaths(base, SEAT).agentDir;
    fs.mkdirSync(original, { recursive: true });
    fs.writeFileSync(path.join(original, "settings.json"), '{"defaultModel":"old-pi-model"}');
    fs.writeFileSync(path.join(original, "auth.json"), "old-pi-login");
    const target = adapter("pi");
    vi.mocked(target.launchHarness).mockImplementation(async binding => {
      const staged = piSeatPaths(piAccountSwitchStateRoot(base, binding.launchGeneration!), SEAT).agentDir;
      expect(fs.existsSync(path.join(staged, "settings.json"))).toBe(false);
      expect(fs.existsSync(path.join(staged, "auth.json"))).toBe(false);
      expect(fs.readFileSync(path.join(original, "auth.json"), "utf8")).toBe("old-pi-login");
      return { ok: true };
    });
    const svc = service({ runtimeAdapters: { pi: target } }); successorConfirms(svc);
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: "pi", reason: "Fresh target defaults" })).toMatchObject({ ok: true });
  });

  const piTransitions = [
    ["codex", "pi"], ["claude-code", "pi"], ["pi", "codex"], ["pi", "claude-code"],
  ] as const;

  describe.each(piTransitions)("%s → %s", (from, to) => {
    it.each(["confirm", "timeout", "launch-failure"])("keeps identity, claims and credentials through %s", async outcome => {
      const oldToken = JSON.stringify({ label: "source", tokenFile: "/synthetic/source-token" });
      db.prepare("UPDATE nodes SET runtime = ?, account_home = '/accounts/source', claude_token_ref = ?, effort_choice = 'max', advisor = 'source-advisor' WHERE id = ?")
        .run(from, oldToken, nodeId);
      const claimed = await queueRepo.create({ sourceSession: "orch-lead@seat-rig", destinationSession: SEAT, body: "review" });
      queueRepo.claim({ qitemId: claimed.qitemId, destinationSession: SEAT });
      const pending = await queueRepo.create({ sourceSession: "orch-lead@seat-rig", destinationSession: SEAT, body: "next" });
      const accountHome = path.join(home, "target-account");
      fs.mkdirSync(accountHome);
      fs.writeFileSync(path.join(accountHome, "auth.json"), "{}");
      const target = adapter(to);
      vi.mocked(target.launchHarness).mockImplementation(async binding => {
        expect(nodeRow().runtime).toBe(from);
        expect(sessionRegistry.currentOccupantTenure(nodeId)?.generationUuid).toBe(predecessorGeneration);
        expect(fakeTmux.signalPaneProcess).not.toHaveBeenCalled();
        expect(binding).toMatchObject({ accountHome, accountToken: null });
        const stagedEnv = fakeTmux.createSession.mock.calls[0]![2]!;
        const sourceHomeVar = from === "pi" ? "PI_CODING_AGENT_DIR" : from === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR";
        expect(stagedEnv[sourceHomeVar]).toBeUndefined();
        expect(binding.model).toBeUndefined();
        expect(binding.effort).toBeUndefined();
        expect(binding.launchWrapper).toBeUndefined();
        return outcome === "launch-failure" ? { ok: false, error: "synthetic launch failure" } : { ok: true };
      });
      const svc = service({ runtimeAdapters: { [to]: target } });
      if (outcome === "confirm") successorConfirms(svc);
      const result = await svc.setRuntime({ seatRef: SEAT, runtime: to, accountHome, reason: "Change provider", confirmTimeoutMs: 1 });
      const committed = outcome === "confirm";
      expect(result).toMatchObject(committed ? { ok: true, changed: true, from, to, claimsMoved: 1 } : { ok: false, committed: false });
      expect(nodeRow()).toMatchObject(committed
        ? { runtime: to, model: null, effort: null, effort_choice: null, advisor: null, codex_config_profile: null }
        : { runtime: from, model: "gpt-5.5", effort: "high", effort_choice: "max", advisor: "source-advisor" });
      expect(db.prepare("SELECT account_home, claude_token_ref FROM nodes WHERE id = ?").get(nodeId))
        .toEqual({ account_home: committed ? accountHome : "/accounts/source", claude_token_ref: committed ? null : oldToken });
      expect(sessionRegistry.getBindingForNode(nodeId)).toMatchObject({ tmuxSession: SEAT, tmuxPane: committed ? "%5" : "%0" });
      expect(db.prepare("SELECT state, claimed_by_generation_uuid g FROM queue_items WHERE qitem_id = ?").get(claimed.qitemId))
        .toMatchObject({ state: "in-progress", g: committed ? openSwitch()!.successor_generation : predecessorGeneration });
      expect(db.prepare("SELECT state, destination_session FROM queue_items WHERE qitem_id = ?").get(pending.qitemId))
        .toMatchObject({ state: "pending", destination_session: SEAT });
      expect([...panes.keys()]).toEqual([SEAT]);
    });

    it.each([true, false])("clears the source selection and token without reusing it (home selected: %s)", async selected => {
      db.prepare("UPDATE nodes SET runtime = ?, account_home = ?, claude_token_ref = ? WHERE id = ?")
        .run(from, selected ? "/accounts/source" : null, JSON.stringify({ label: "source", tokenFile: "/synthetic/token" }), nodeId);
      const target = adapter(to);
      vi.mocked(target.launchHarness).mockImplementation(async binding => {
        expect(binding.accountHome).toBeNull();
        expect(binding.accountToken).toBeNull();
        return { ok: true };
      });
      const svc = service({ runtimeAdapters: { [to]: target } }); successorConfirms(svc);
      expect(await svc.setRuntime({ seatRef: SEAT, runtime: to, reason: "Target default", clearAccountHome: selected })).toMatchObject({ ok: true });
      expect(db.prepare("SELECT account_home, claude_token_ref FROM nodes WHERE id = ?").get(nodeId))
        .toEqual({ account_home: null, claude_token_ref: null });
    });
  });

  it.each(["codex", "pi"] as const)("carries the explicitly configured wrapper from %s to the other supported runtime", async from => {
    const to = from === "pi" ? "codex" : "pi";
    db.prepare("UPDATE nodes SET runtime = ? WHERE id = ?").run(from, nodeId);
    rigRepo.setNodeLaunchWrapper(nodeId, ["wrapper", "--"]);
    const target = adapter(to);
    const svc = service({ runtimeAdapters: { [to]: target } }); successorConfirms(svc);
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: to, reason: "Wrapped switch" })).toMatchObject({ ok: true });
    expect(vi.mocked(target.launchHarness).mock.calls[0]![0].launchWrapper).toEqual(["wrapper", "--"]);
    expect(rigRepo.getRig(rigRepo.listRigs()[0]!.id)?.nodes[0]?.launchWrapper).toEqual(["wrapper", "--"]);
  });

  it("switches a Codex seat to another account home on the same runtime, committing only after confirmation", async () => {
    const accountHome = path.join(home, "api-account");
    fs.mkdirSync(accountHome);
    const pending = await queueRepo.create({ sourceSession: "orch-lead@seat-rig", destinationSession: SEAT, body: "review" });
    const svc = service();
    successorConfirms(svc);

    const result = await svc.setRuntime({ seatRef: SEAT, runtime: "codex", reason: "Use API budget", accountHome, model: "gpt-5.5" });

    expect(result).toMatchObject({ ok: true, changed: true, from: "codex", to: "codex", accountHome, recoveryPending: false });
    expect(rigRepo.getEffectiveSeatEnv(nodeId).CODEX_HOME).toBe(accountHome);
    expect(queueRepo.getById(pending.qitemId)).toMatchObject({ destinationSession: SEAT, state: "pending" });
    expect(sessionRegistry.getBindingForNode(nodeId)).toMatchObject({ tmuxSession: SEAT, tmuxPane: "%5" });
  });

  it("an unconfirmed account-home successor leaves the source home, settings and token reference unchanged", async () => {
    const accountHome = path.join(home, "api-account"); fs.mkdirSync(accountHome);
    const sourceHome = path.join(home, "source-account"); fs.mkdirSync(sourceHome);
    db.prepare("UPDATE nodes SET account_home = ?, claude_token_ref = ? WHERE id = ?")
      .run(sourceHome, JSON.stringify({ label: "old", tokenFile: path.join(home, "old-token") }), nodeId);
    const before = nodeRow();
    const svc = service();
    const result = await svc.setRuntime({ seatRef: SEAT, runtime: "codex", reason: "Use API budget", accountHome, model: "other-model", confirmTimeoutMs: 1000 });
    expect(result).toMatchObject({ ok: false, committed: false });
    expect(nodeRow()).toEqual(before);
    expect(rigRepo.getEffectiveSeatEnv(nodeId).CODEX_HOME).toBe(sourceHome);
    expect(rigRepo.getRig((db.prepare("SELECT rig_id FROM nodes WHERE id = ?").get(nodeId) as { rig_id: string }).rig_id)?.nodes.find(n => n.id === nodeId)?.claudeTokenRef?.label).toBe("old");
  });

  it.each([{ confirms: true, kind: "plan" }, { confirms: false, kind: "plan" }, { confirms: true, kind: "api-key" }, { confirms: false, kind: "api-key" }])("an explicit return to configured login stages without the old $kind override and commits only after confirmation ($confirms)", async ({ confirms, kind }) => {
    const oldHome = path.join(home, "old-account"); fs.mkdirSync(oldHome);
    const oldToken = JSON.stringify({ label: "old-account", tokenFile: path.join(home, "old-token"), ...(kind === "api-key" ? { kind } : {}) });
    db.prepare("UPDATE nodes SET account_home = ?, claude_token_ref = ?, env_json = ? WHERE id = ?")
      .run(oldHome, oldToken, JSON.stringify({ CODEX_HOME: "/accounts/configured" }), nodeId);
    const target = adapter("codex");
    vi.mocked(target.launchHarness).mockImplementation(async binding => {
      expect(binding.accountHome).toBeNull();
      expect(binding.accountToken).toBeNull();
      expect(rigRepo.getEffectiveSeatEnv(nodeId).CODEX_HOME).toBe(oldHome);
      return { ok: true };
    });
    const svc = service({ runtimeAdapters: { codex: target } });
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: "codex", reason: "Plan reset", clearAccountHome: true, dryRun: true }))
      .toMatchObject({ ok: true, dryRun: true, changed: true, accountHome: null });
    if (confirms) successorConfirms(svc);
    const result = await svc.setRuntime({ seatRef: SEAT, runtime: "codex", reason: "Plan reset", clearAccountHome: true, confirmTimeoutMs: 1000 });
    expect(result.ok).toBe(confirms);
    const row = db.prepare("SELECT account_home, claude_token_ref FROM nodes WHERE id = ?").get(nodeId) as Record<string, unknown>;
    expect(row).toEqual({ account_home: confirms ? null : oldHome, claude_token_ref: confirms ? null : oldToken });
    expect(rigRepo.getEffectiveSeatEnv(nodeId).CODEX_HOME).toBe(confirms ? "/accounts/configured" : oldHome);
  });

  it("a default-home no-op acknowledges clear without deleting an unrelated legacy token", async () => {
    const token = JSON.stringify({ label: "legacy", tokenFile: "/tokens/legacy" });
    db.prepare("UPDATE nodes SET claude_token_ref = ? WHERE id = ?").run(token, nodeId);
    expect(await service().setRuntime({ seatRef: SEAT, runtime: "codex", reason: "Already default", clearAccountHome: true }))
      .toMatchObject({ ok: true, changed: false, accountHome: null });
    expect((db.prepare("SELECT claude_token_ref FROM nodes WHERE id = ?").get(nodeId) as { claude_token_ref: string }).claude_token_ref).toBe(token);
    expect(fakeTmux.createSession).not.toHaveBeenCalled();
  });

  it("a switched Claude successor records the folder it was launched in, so rig down doesn't name it as unrecorded (#3409)", async () => {
    const svc = service({ runtimeAdapters: { "claude-code": adapter("claude-code") } }); successorConfirms(svc);
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Ordinary switch" })).toMatchObject({ ok: true });
    expect(db.prepare("SELECT origin, launched_cwd FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1").get(nodeId))
      .toEqual({ origin: "launched", launched_cwd: "/project" });
    const rigId = (db.prepare("SELECT rig_id FROM nodes WHERE id = ?").get(nodeId) as { rig_id: string }).rig_id;
    const teardown = new RigTeardownOrchestrator({ db, rigRepo, sessionRegistry, eventBus,
      tmuxAdapter: { killSession: async () => ({ ok: true }) } as never,
      snapshotCapture: { db, captureSnapshot: () => ({ id: "snap" }) } as never });
    expect((await teardown.teardown(rigId)).launchFolderUnrecorded).toBeUndefined();
  });

  it("#3870: the seat's session takes the successor's launch folder, and loses a project dir the successor wasn't given", async () => {
    // The predecessor's launch left its folders in the seat's session.
    sessionEnvs.set(SEAT, { OPENRIG_SEAT_LAUNCH_DIR: "/earlier", OPENRIG_SEAT_PROJECT_DIR: "/earlier" });
    const svc = service({ runtimeAdapters: { "claude-code": adapter("claude-code") } }); successorConfirms(svc);
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Ordinary switch" })).toMatchObject({ ok: true });
    // The successor was staged in /project without openrig-core selected, so the session now says exactly that.
    expect(sessionEnvs.get(SEAT)).toMatchObject({ OPENRIG_SEAT_LAUNCH_DIR: "/project" });
    expect(sessionEnvs.get(SEAT)).not.toHaveProperty("OPENRIG_SEAT_PROJECT_DIR");
    expect(openSwitch()).toMatchObject({ phase: "finished", attention: null });
    expect(openSwitch()!.outcome).not.toMatch(/Could not (update|confirm)/);
  });

  /** The activation message fails once, so the committed finish keeps attention and a recovery finishes it. */
  const activationFailsOnce = () => {
    const real = fakeTmux.sendText.getMockImplementation()!;
    let failed = false;
    fakeTmux.sendText.mockImplementation(async (target: string, text: string) => {
      if (!failed && /You now hold/.test(text)) { failed = true; return { ok: false, message: "fixture activation failed" }; }
      return real(target, text);
    });
  };

  it("#3870: a failed folder write, then a retired predecessor and a failed activation, keeps its warning through a recovery with staging gone", async () => {
    fakeTmux.setSessionEnv.mockRejectedValue(new Error("fixture write failed"));
    activationFailsOnce();
    const svc = service({ runtimeAdapters: { "claude-code": adapter("claude-code") } }); successorConfirms(svc);
    await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Ordinary switch" });
    expect(openSwitch()!.attention).toMatch(/activation message couldn't be delivered.*Could not update OPENRIG_SEAT_LAUNCH_DIR/);
    expect(panes.has((openSwitch() as unknown as { staging_session: string }).staging_session)).toBe(false);
    expect(await service().recover(nodeId)).toMatchObject({ ok: true });
    expect(openSwitch()).toMatchObject({ phase: "finished", attention: null });
    expect(openSwitch()!.outcome).toMatch(/Could not update OPENRIG_SEAT_LAUNCH_DIR in tmux session "dev-impl@seat-rig"/);
  });

  it("#3870: a copy an earlier finish verified doesn't warn when the recovery finds staging gone", async () => {
    activationFailsOnce();
    const svc = service({ runtimeAdapters: { "claude-code": adapter("claude-code") } }); successorConfirms(svc);
    await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Ordinary switch" });
    expect(openSwitch()!.attention).toMatch(/activation message couldn't be delivered/);
    expect(await service().recover(nodeId)).toMatchObject({ ok: true });
    expect(openSwitch()).toMatchObject({ phase: "finished", attention: null });
    expect(openSwitch()!.outcome).not.toMatch(/Could not (update|confirm)/);
  });

  it("a recovery doesn't type the activation into a successor whose agent has since exited to its shell", async () => {
    activationFailsOnce();
    const svc = service({ runtimeAdapters: { "claude-code": adapter("claude-code") } }); successorConfirms(svc);
    await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Ordinary switch" });
    expect(openSwitch()!.attention).toMatch(/activation message couldn't be delivered/);
    // Before the recovery, the successor's agent exits: tmux names its shell, and that shell holds the foreground alone.
    Object.assign(fakeTmux, { getPanePid: vi.fn(async () => 77) });
    const rows = [{ pid: 1, ppid: 0, pgid: 1, tpgid: -1, executableName: "systemd", command: "/sbin/init", startedAt: "Sat Oct 24 01:00:00 2026" },
      { pid: 77, ppid: 1, pgid: 77, tpgid: 77, executableName: "zsh", command: "-zsh", startedAt: "Sat Oct 24 02:00:00 2026" }];
    typed = [];
    const recovered = await service({ listProcesses: async () => rows as never }).recover(nodeId);
    expect(typed.filter((t) => /You now hold/.test(t.text))).toEqual([]);
    expect(recovered).toMatchObject({ ok: false, code: "runtime_switch_pending" });
    expect(openSwitch()!.attention).toMatch(/the claude-code agent in dev-impl@seat-rig has exited to its shell, so nothing was typed/);
  });

  it("#3870: a session update that fails is a note on the switch's outcome, not a failed finish", async () => {
    fakeTmux.setSessionEnv.mockRejectedValue(new Error("fixture write failed"));
    const svc = service({ runtimeAdapters: { "claude-code": adapter("claude-code") } }); successorConfirms(svc);
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Ordinary switch" })).toMatchObject({ ok: true });
    expect(openSwitch()).toMatchObject({ phase: "finished", attention: null });
    expect(openSwitch()!.outcome).toMatch(/Could not update OPENRIG_SEAT_LAUNCH_DIR in tmux session "dev-impl@seat-rig"/);
  });

  it("#3870: when the finish also has another problem, the failed session update is named in the attention too", async () => {
    fakeTmux.setSessionEnv.mockRejectedValue(new Error("fixture write failed"));
    fakeTmux.setRuntimeSwitchEnvironment.mockResolvedValue({ ok: false, message: "fixture env failed" });
    const svc = service({ runtimeAdapters: { "claude-code": adapter("claude-code") } }); successorConfirms(svc);
    await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Ordinary switch" });
    const row = openSwitch()!;
    expect(row.phase).not.toBe("finished");
    expect(row.attention).toMatch(/couldn't be updated \(fixture env failed\)/);
    expect(row.attention).toMatch(/Could not update OPENRIG_SEAT_LAUNCH_DIR in tmux session "dev-impl@seat-rig"/);
  });

  it("#3870: a recovery that can't redo the session update (staging gone) still reports the earlier failure", async () => {
    fakeTmux.setSessionEnv.mockRejectedValue(new Error("fixture write failed"));
    fakeTmux.setRuntimeSwitchEnvironment.mockResolvedValueOnce({ ok: false, message: "fixture env failed" });
    const svc = service({ runtimeAdapters: { "claude-code": adapter("claude-code") } }); successorConfirms(svc);
    await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Ordinary switch" });
    expect(openSwitch()!.attention).toMatch(/Could not update/);
    // A recovery that gets stuck before its finish (the seat's pane can't be read) keeps the note in its attention.
    fakeTmux.listPanes.mockResolvedValueOnce([]);
    expect(await service().recover(nodeId)).toMatchObject({ ok: false, code: "runtime_switch_pending" });
    expect(openSwitch()!.attention).toMatch(/isn't the successor's.*Could not update OPENRIG_SEAT_LAUNCH_DIR/);
    // The first finish retired the staging session, so the recovery's finish skips the session update.
    fakeTmux.setSessionEnv.mockClear();
    expect(await service().recover(nodeId)).toMatchObject({ ok: true });
    expect(fakeTmux.setSessionEnv).not.toHaveBeenCalled();
    const row = openSwitch()!;
    expect(row).toMatchObject({ phase: "finished", attention: null });
    expect(row.outcome).toMatch(/Could not update OPENRIG_SEAT_LAUNCH_DIR in tmux session "dev-impl@seat-rig"/);
  });

  it("an ordinary runtime switch without an account override retains legacy launch semantics", async () => {
    const target = adapter("claude-code");
    vi.mocked(target.launchHarness).mockImplementation(async binding => {
      expect(binding.accountHome).toBeUndefined();
      expect(binding.accountToken).toBeUndefined();
      return { ok: true };
    });
    const svc = service({ runtimeAdapters: { "claude-code": target } }); successorConfirms(svc);
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Ordinary switch" })).toMatchObject({ ok: true });
  });

  it.each(["codex", "claude-code"])("a plain switch from %s clears its stale home before the successor starts", async from => {
    const to = from === "codex" ? "claude-code" : "codex";
    db.prepare("UPDATE nodes SET account_home = ?, claude_token_ref = ? WHERE id = ?").run("/accounts/old-source", JSON.stringify({ label: "old", tokenFile: "/tokens/old" }), nodeId);
    db.prepare("UPDATE nodes SET runtime = ? WHERE id = ?").run(from, nodeId);
    const target = adapter(to);
    vi.mocked(target.launchHarness).mockImplementation(async binding => {
      expect(binding.accountHome).toBeNull();
      expect(binding.accountToken).toBeNull();
      return { ok: true };
    });
    const svc = service({ runtimeAdapters: { [to]: target } }); successorConfirms(svc);
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: to, reason: "Change runtime" })).toMatchObject({ ok: true });
    expect(db.prepare("SELECT account_home, claude_token_ref FROM nodes WHERE id = ?").get(nodeId))
      .toEqual({ account_home: null, claude_token_ref: null });
    expect(rigRepo.getEffectiveSeatEnv(nodeId)[to === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"]).toBeUndefined();
  });

  it.each(["codex", "claude-code"])("the %s successor gets the target home before any configuration commit", async (runtime) => {
    const accountHome = path.join(home, "target-account"); fs.mkdirSync(accountHome);
    const targetAdapter = adapter(runtime);
    vi.mocked(targetAdapter.launchHarness).mockImplementation(async (binding) => {
      expect(binding.accountHome).toBe(accountHome);
      expect(rigRepo.getEffectiveSeatEnv(nodeId).CODEX_HOME).toBeUndefined();
      expect(nodeRow().runtime).toBe("codex");
      return { ok: true, resumeToken: "11111111-2222-4333-8444-555555555555", resumeType: runtime === "codex" ? "codex_id" : "claude_id" };
    });
    const svc = service({ runtimeAdapters: { [runtime]: targetAdapter } });
    successorConfirms(svc);
    const result = await svc.setRuntime({ seatRef: SEAT, runtime, reason: "Use selected account", accountHome });
    expect(result).toMatchObject({ ok: true, changed: true, accountHome });
    expect(rigRepo.getEffectiveSeatEnv(nodeId)[runtime === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"]).toBe(accountHome);
  });

  it.each(["relative-home", "/does-not-exist/account-home", "bad\npath"])("refuses unusable target home %j before any staging", async accountHome => {
    const result = await service().setRuntime({ seatRef: SEAT, runtime: "codex", reason: "Change account", accountHome });
    expect(result).toMatchObject({ ok: false, code: "invalid_runtime_settings" });
    expect(fakeTmux.createSession).not.toHaveBeenCalled();
    expect(nodeRow().runtime).toBe("codex");
  });

  it.each(["codex", "pi"])("the provider-switch route plans a %s account selection and clear", async runtime => {
    db.prepare("UPDATE nodes SET runtime = ? WHERE id = ?").run(runtime, nodeId);
    const accountHome = path.join(home, "target-account"); fs.mkdirSync(accountHome);
    fs.writeFileSync(path.join(accountHome, "auth.json"), "{}");
    const app = new Hono();
    app.use("*", async (c, next) => {
      for (const [key, value] of Object.entries({ db, rigRepo, sessionRegistry, eventBus, queueRepo,
        discoveryRepo: new DiscoveryRepository(db), tmuxAdapter: fakeTmux, runtimeAdapters: { [runtime]: adapter(runtime) } })) c.set(key as never, value as never);
      await next();
    });
    app.route("/api/provider", providerRoutes());
    const response = await app.request("/api/provider/switch", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seat: SEAT, toAccount: "api", accountHome, reason: "Use API budget", dryRun: true }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, dryRun: true, from: runtime, to: runtime, accountHome });
    expect(openSwitch()).toBeUndefined();
    const cleared = await app.request("/api/provider/switch", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seat: SEAT, clearAccountHome: true, reason: "Return to configured login", dryRun: true }) });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toMatchObject({ ok: true, dryRun: true, accountHome: null });
    const invalid = await app.request("/api/provider/switch", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seat: SEAT, clearAccountHome: true, toAccount: "ambiguous", reason: "Invalid" }) });
    expect(invalid.status).toBe(400);
    for (const selection of [{ accountHome, toAccount: "api" }, { clearAccountHome: true }]) {
      const conflicting = await app.request("/api/provider/switch", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ seat: SEAT, ...selection, apiKeyFile: "/synthetic/key", reason: "Invalid combined selector", dryRun: true }) });
      expect(conflicting.status).toBe(400);
      expect(openSwitch()).toBeUndefined();
    }
  });

  it.each(["codex", "pi"])("a %s seat stages and commits the target Claude token with its home", async from => {
    db.prepare("UPDATE nodes SET runtime = ? WHERE id = ?").run(from, nodeId);
    const accountHome = path.join(home, "plan-account"); fs.mkdirSync(accountHome);
    const tokenFile = path.join(home, "plan-token"); fs.writeFileSync(tokenFile, "synthetic-fixture-not-a-token", { mode: 0o600 });
    const accountToken = { label: "claude-plan", tokenFile };
    const targetAdapter = adapter("claude-code");
    vi.mocked(targetAdapter.launchHarness).mockImplementation(async (binding) => {
      expect(binding).toMatchObject({ accountHome, accountToken });
      expect(rigRepo.getEffectiveSeatEnv(nodeId).CLAUDE_CONFIG_DIR).toBeUndefined();
      return { ok: true, resumeToken: "11111111-2222-4333-8444-555555555555", resumeType: "claude_id" };
    });
    const svc = service({ runtimeAdapters: { "claude-code": targetAdapter } }); successorConfirms(svc);
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Plan reset", accountHome, accountToken }))
      .toMatchObject({ ok: true, accountHome });
    const selected = db.prepare("SELECT account_home, claude_token_ref FROM nodes WHERE id = ?").get(nodeId) as { account_home: string; claude_token_ref: string };
    expect(selected.account_home).toBe(accountHome);
    expect(JSON.parse(selected.claude_token_ref)).toEqual(accountToken);
    expect(JSON.stringify(selected)).not.toContain("synthetic-fixture-not-a-token");
  });

  const accounts = [
    { name: "codex-plan", runtime: "codex", token: false }, { name: "codex-api", runtime: "codex", token: false },
    { name: "claude-plan", runtime: "claude-code", token: true }, { name: "claude-api", runtime: "claude-code", token: false },
  ];
  it.each(accounts.flatMap(from => accounts.map(to => ({ from, to }))))(
    "moves $from.name to $to.name while retaining the seat's queue, claims and edges", async ({ from, to }) => {
      const sourceHome = path.join(home, from.name); fs.mkdirSync(sourceHome);
      const targetHome = from.name === to.name ? sourceHome : path.join(home, to.name); if (targetHome !== sourceHome) fs.mkdirSync(targetHome);
      const tokenFile = path.join(home, "claude-plan-token"); fs.writeFileSync(tokenFile, "synthetic-fixture-not-a-token", { mode: 0o600 });
      const token = { label: "claude-plan", tokenFile };
      db.prepare("UPDATE nodes SET runtime = ?, account_home = ?, claude_token_ref = ?, codex_config_profile = NULL WHERE id = ?")
        .run(from.runtime, sourceHome, from.token ? JSON.stringify(token) : null, nodeId);
      const rigId = (db.prepare("SELECT rig_id FROM nodes WHERE id = ?").get(nodeId) as { rig_id: string }).rig_id;
      const peer = rigRepo.addNode(rigId, "orch.lead", { runtime: "codex" });
      rigRepo.addEdge(rigId, peer.id, nodeId, "delegates_to");
      const edges = rigRepo.getRig(rigId)!.edges;
      const item = await queueRepo.create({ sourceSession: "orch-lead@seat-rig", destinationSession: SEAT, body: "Build" });
      queueRepo.claim({ qitemId: item.qitemId, destinationSession: SEAT });
      const target = adapter(to.runtime);
      vi.mocked(target.launchHarness).mockImplementation(async binding => {
        expect(binding.accountHome).toBe(targetHome);
        expect(binding.accountToken).toEqual(to.token ? token : null);
        expect(rigRepo.getEffectiveSeatEnv(nodeId)[from.runtime === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"]).toBe(sourceHome);
        return { ok: true, resumeToken: "11111111-2222-4333-8444-555555555555", resumeType: to.runtime === "codex" ? "codex_id" : "claude_id" };
      });
      const svc = service({ runtimeAdapters: { [to.runtime]: target } }); successorConfirms(svc);
      expect(await svc.setRuntime({ seatRef: SEAT, runtime: to.runtime, reason: "Select account", accountHome: targetHome,
        ...(to.token ? { accountToken: token } : {}) })).toMatchObject({ ok: true, changed: true, claimsMoved: 1 });
      expect(rigRepo.getRig(rigId)!.edges).toEqual(edges);
      expect(queueRepo.getById(item.qitemId)).toMatchObject({ destinationSession: SEAT, state: "in-progress" });
      expect(rigRepo.getEffectiveSeatEnv(nodeId)[to.runtime === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"]).toBe(targetHome);
      const row = db.prepare("SELECT claude_token_ref FROM nodes WHERE id = ?").get(nodeId) as { claude_token_ref: string | null };
      expect(row.claude_token_ref ? JSON.parse(row.claude_token_ref) : null).toEqual(to.token ? token : null);
    });

  it.each(["populated", "empty", "zombie", "unavailable", "permission-hidden", "hidden-child", "nested", "ambiguous"] as const)("previews %s retiring child processes without switching", async (scenario) => {
    fakeTmux.getPanePid.mockResolvedValue(10);
    const startedAt = "Sat Jan  1 12:00:00 2000";
    const rows: NativeProcessRow[] = [
      { pid: 10, ppid: 1, pgid: 10, tpgid: 11, executableName: "zsh", command: "-zsh", startedAt },
      { pid: 11, ppid: 10, pgid: 11, tpgid: 11, executableName: "codex", command: "/fixture/codex",
        argv: ["/fixture/codex"], startedAt },
    ];
    if (scenario === "populated") {
      rows.push(
        { pid: 12, ppid: 11, pgid: 12, tpgid: 11, executableName: "build", command: "build private-argument", startedAt },
        { pid: 13, ppid: 10, pgid: 13, tpgid: 11, executableName: "unrelated", command: "unrelated", startedAt },
      );
    }
    if (scenario === "zombie") rows.push(
      { pid: 12, ppid: 11, pgid: 12, tpgid: 11, executableName: "build", command: "build <defunct>", startedAt, state: "Z" },
    );
    if (scenario === "nested") rows.push(
      { pid: 12, ppid: 11, pgid: 11, tpgid: 11, executableName: "sh", command: "/bin/sh", startedAt },
      { pid: 13, ppid: 12, pgid: 11, tpgid: 11, executableName: "codex", command: "/fixture/codex",
        argv: ["/fixture/codex"], startedAt },
      { pid: 14, ppid: 11, pgid: 14, tpgid: 11, executableName: "build", command: "build private-argument", startedAt },
    );
    if (scenario === "ambiguous") {
      rows[1] = { ...rows[1]!, ppid: 12 };
      rows.push({ pid: 12, ppid: 10, pgid: 11, tpgid: 11, executableName: "sh", command: "/bin/sh", startedAt });
    }
    const listProcesses = vi.fn(async () => {
      if (scenario === "unavailable") throw new Error("process table unavailable");
      return rows;
    });
    const observations = {
      readProcessCensus: async () => ({ rows: await listProcesses(), permissionHiddenPids: scenario === "permission-hidden" ? [99] : [] }),
      readProcessChildren: async (pid: number) => scenario === "hidden-child" && pid === 11
        ? [99] : rows.filter(row => row.ppid === pid).map(row => row.pid),
    };
    const result = await service(observations).setRuntime({
      seatRef: SEAT, runtime: "claude-code", reason: "Switch runtime", dryRun: true,
    });
    expect(result).toMatchObject({
      ok: true, dryRun: true, retiringChildProcesses: scenario === "populated" ? [{ pid: 12, name: "build" }]
        : scenario === "nested" ? [{ pid: 12, name: "sh" }, { pid: 14, name: "build" }, { pid: 13, name: "codex" }]
        : scenario === "empty" || scenario === "zombie" ? [] : null,
    });
    expect(JSON.stringify(result)).not.toContain("private-argument");
    expect(openSwitch()).toBeUndefined();
    expect(fakeTmux.createSession).not.toHaveBeenCalled();
    expect(fakeTmux.signalPaneProcess).not.toHaveBeenCalled();
  });

  it.each([
    { runtime: "claude-code", name: "bash", argv: ["/bin/sh", "/tmp/openrig-tmux-send-42-5b249a92-40d6-40c4-b424-57b3b6980529.txt"], known: true },
    { runtime: "claude-code", name: "sh", argv: ["/bin/sh", "/tmp/other.sh"], known: false },
    { runtime: "codex", name: "node", argv: ["/usr/bin/node", "/usr/local/bin/codex"], known: true },
    { runtime: "codex", name: "MainThread", exe: "/usr/bin/node", argv: ["node", "/opt/codex/bin/codex.js"], known: true },
    { runtime: "codex", name: "MainThread", argv: ["node", "/opt/codex/bin/codex.js"], known: false },
    { runtime: "codex", name: "node", argv: ["node", "/opt/supervisor.js", "/usr/local/bin/codex"], known: false },
  ])("previews retiring children only through a recognized $runtime launcher ($name, known=$known)", async ({ runtime, name, argv, exe, known }) => {
    if (runtime === "claude-code") {
      db.prepare("UPDATE nodes SET runtime = 'claude-code', codex_config_profile = NULL WHERE id = ?").run(nodeId);
    }
    fakeTmux.getPanePid.mockResolvedValue(10);
    const group = { pgid: 11, tpgid: 11, startedAt: "Sat Jan  1 12:00:00 2000" };
    const binary = runtime === "codex" ? "codex" : "claude";
    const rows = [
      { ...group, pid: 10, ppid: 1, pgid: 10, executableName: "zsh", command: "-zsh" },
      { ...group, pid: 11, ppid: 10, executableName: name, executablePath: exe, command: argv.join(" "), argv },
      { ...group, pid: 12, ppid: 11, executableName: binary, command: binary, argv: [binary] },
      { ...group, pid: 13, ppid: 12, executableName: "build", command: "build private-argument" },
    ];
    const result = await service({
      readProcessCensus: async () => ({ rows, permissionHiddenPids: [] }),
      readProcessChildren: async pid => rows.filter(row => row.ppid === pid).map(row => row.pid),
    }).setRuntime({ seatRef: SEAT, runtime: runtime === "codex" ? "claude-code" : "codex", reason: "Switch runtime", dryRun: true });
    expect(result).toMatchObject({ ok: true, dryRun: true, retiringChildProcesses: known ? [{ pid: 13, name: "build" }] : null });
    expect(JSON.stringify(result)).not.toContain("private-argument");
    expect(openSwitch()).toBeUndefined();
    expect(fakeTmux.createSession).not.toHaveBeenCalled();
    expect(fakeTmux.signalPaneProcess).not.toHaveBeenCalled();
  });

  it("includes work branching off a staged npm launcher and checks its children for hidden PIDs", async () => {
    fakeTmux.getPanePid.mockResolvedValue(10);
    const group = { pgid: 11, tpgid: 11, startedAt: "Sat Jan  1 12:00:00 2000" };
    const rows = [
      { ...group, pid: 10, ppid: 1, pgid: 10, executableName: "zsh", command: "-zsh" },
      { ...group, pid: 11, ppid: 10, executableName: "sh", command: "/bin/sh /tmp/openrig-tmux-send-42-5b249a92-40d6-40c4-b424-57b3b6980529.txt" },
      { ...group, pid: 12, ppid: 11, executableName: "node", command: "node /opt/bin/codex", argv: ["node", "/opt/bin/codex"] },
      { ...group, pid: 13, ppid: 12, executableName: "codex", command: "codex", argv: ["codex"] },
      { ...group, pid: 14, ppid: 12, executableName: "build", command: "build" },
      { ...group, pid: 15, ppid: 13, executableName: "worker", command: "worker" },
      { ...group, pid: 16, ppid: 13, executableName: "exited", command: "[exited]", state: "Z" },
    ];
    const preview = (hidden: boolean) => service({
      readProcessCensus: async () => ({ rows, permissionHiddenPids: [] }),
      readProcessChildren: async pid => hidden && pid === 12 ? [13, 14, 99] : rows.filter(row => row.ppid === pid).map(row => row.pid),
    }).setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Switch runtime", dryRun: true });
    expect(await preview(false)).toMatchObject({ ok: true, retiringChildProcesses: [{ pid: 14, name: "build" }, { pid: 15, name: "worker" }] });
    expect(await preview(true)).toMatchObject({ ok: true, retiringChildProcesses: null });
  });

  it.each([
    { scenario: "ordered", buildStart: "2026-01-01T00:00:03.000Z", verified: true },
    { scenario: "reused intermediate PID", buildStart: "2026-01-01T00:00:01.000Z", verified: false },
    { scenario: "unknown creation time", buildStart: "", verified: false },
  ])("checks every Windows parent link in the retiring tree ($scenario)", async ({ buildStart, verified }) => {
    fakeTmux.getPanePid.mockResolvedValue(10);
    fakeTmux.getPaneCommand.mockResolvedValue("codex");
    const windowsRow = (pid: number, ppid: number, name: string, startedAt: string) => ({
      platform: "win32" as const, pid, ppid, startedAt, executableName: name,
      executablePath: `C:\\bin\\${name}`, command: `C:\\bin\\${name}`,
    });
    const rows = [
      windowsRow(10, 1, "codex.exe", "2026-01-01T00:00:00.000Z"),
      windowsRow(11, 10, "worker.exe", "2026-01-01T00:00:02.000Z"),
      windowsRow(12, 11, "build.exe", buildStart),
    ];
    const result = await service({
      readProcessCensus: async () => ({ rows, permissionHiddenPids: [] }),
      readProcessChildren: async pid => rows.filter(row => row.ppid === pid).map(row => row.pid),
    }).setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Switch runtime", dryRun: true });
    expect(result).toMatchObject({ ok: true, dryRun: true, retiringChildProcesses: verified
      ? [{ pid: 11, name: "worker.exe" }, { pid: 12, name: "build.exe" }] : null });
    if (!verified) expect(JSON.stringify(result)).not.toContain("build.exe");
    expect(fakeTmux.signalPaneProcess).not.toHaveBeenCalled();
  });

  it("the preview shows the target's settings and where each comes from, what is cleared, and the costs; nothing changes", async () => {
    new NativePermissionStore(db).write(nodeId, { runtime: "codex", mode: "full_bypass" }, "operator@test", "earlier choice");
    const result = await service().setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Codex usage limit", dryRun: true });
    expect(result).toMatchObject({ ok: true, dryRun: true, changed: true, from: "codex", to: "claude-code",
      settings: { model: { value: null, source: "native_default" }, effort: { value: null, source: "native_default" } },
      permission: { mode: "inherit", source: "member_or_rig_policy" } });
    const plan = result as { dropped: Array<{ setting: string; value: string }>; costs: string[] };
    expect(plan.dropped).toEqual(expect.arrayContaining([{ setting: "model", value: "gpt-5.5" }, { setting: "effort", value: "high" },
      { setting: "codex config profile", value: "fast" }, { setting: "native permission choice", value: "codex:full_bypass" }]));
    expect(plan.costs.join(" ")).toMatch(/new conversation.*isn't converted/);
    expect(plan.costs.join(" ")).toMatch(/deferred change_runtime/);
    expect(plan.costs.join(" ")).toContain("OMP RPC (omp) and the native OMP UI (omp-tui)");
    expect(openSwitch()).toBeUndefined();
    expect(fakeTmux.createSession).not.toHaveBeenCalled();
    expect(nodeRow().runtime).toBe("codex");
  });

  function claudeHelpFixture(configDir: string) {
    const project = path.join(home, "project");
    fs.mkdirSync(project);
    db.prepare("UPDATE nodes SET cwd = ? WHERE id = ?").run(project, nodeId);
    const executable = path.join(home, "claude");
    const writeHelp = (help?: string) => fs.writeFileSync(executable,
      ["#!/bin/sh", 'test "$#" -eq 1 && test "$1" = --help || exit 71',
        `test "$PWD" = ${shellQuote(project)} && test "$HOME" = ${shellQuote(home)} || exit 72`,
        `test "$CLAUDE_CONFIG_DIR" = ${shellQuote(configDir)} || exit 73`,
        help === undefined ? "exit 7" : `printf '%s\\n' ${shellQuote(help)}`, ""].join("\n"), { mode: 0o700 });
    const managed = new ClaudeManagedLaunch(db, { PATH: home, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, "daemon-config") }, {});
    return { managed, writeHelp };
  }

  const adjacentOptionHelp = '  --permission-mode <mode>  Permission mode\n  -o, --output-format <format>  Output format (choices: "default", "json")';
  it.each([
    { help: '--permission-mode <mode> (choices: "default", "manual")', status: "offered" },
    { help: '--permission-mode <mode> (choices: "manual")', status: "not_offered", code: "claude_permission_mode_not_offered" },
    { help: undefined, status: "unverified", code: "claude_permission_mode_unverified" },
    { help: "Usage: claude [options]", status: "unverified", code: "claude_permission_mode_unverified" },
    { help: adjacentOptionHelp, mode: "default", status: "unverified", code: "claude_permission_mode_unverified" },
    { help: adjacentOptionHelp, mode: "manual", status: "unverified", code: "claude_permission_mode_unverified" },
  ])("previews Claude permission support as $status in the successor account without changing it", async ({ help, mode = "default", status, code }) => {
    const accountHome = path.join(home, "successor-account");
    fs.mkdirSync(accountHome);
    const { managed, writeHelp } = claudeHelpFixture(accountHome);
    writeHelp(help);
    const target = { ...adapter("claude-code"), claudeManagedLaunch: managed };
    const prepare = vi.spyOn(managed, "prepare");
    const files = fs.readdirSync(home, { recursive: true });
    const changes = db.prepare("SELECT total_changes() AS count");
    const before = changes.get();
    const result = await service({ runtimeAdapters: { "claude-code": target } }).setRuntime({
      seatRef: SEAT, runtime: "claude-code", permissionMode: mode, accountHome, reason: "Switch runtime", dryRun: true,
    });
    expect(result).toMatchObject({ ok: true, dryRun: true, changed: true, accountHome, permission: { mode, source: "explicit" },
      permissionCheck: { mode, status, ...(code ? { blocker: { code, message: expect.stringContaining(mode) } } : {}) } });
    if (!code) expect(result).not.toHaveProperty("permissionCheck.blocker");
    expect(changes.get()).toEqual(before);
    expect(fs.readdirSync(home, { recursive: true })).toEqual(files);
    expect(prepare).not.toHaveBeenCalled();
    expect(fakeTmux.createSession).not.toHaveBeenCalled();
    expect(target.launchHarness).not.toHaveBeenCalled();
  });

  it("checks the auto mode selected by the policy when the switch inherits it", async () => {
    const { managed, writeHelp } = claudeHelpFixture(path.join(home, "daemon-config"));
    writeHelp('--permission-mode <mode> (choices: "manual")');
    db.prepare("UPDATE nodes SET permission_policy = 'builtin:auto', policy_origin = 'builtin', policy_launch_posture = 'auto' WHERE id = ?").run(nodeId);
    const target = { ...adapter("claude-code"), claudeManagedLaunch: managed };
    expect(await service({ runtimeAdapters: { "claude-code": target } }).setRuntime({
      seatRef: SEAT, runtime: "claude-code", reason: "Switch runtime", dryRun: true,
    })).toMatchObject({ ok: true, permission: { mode: "inherit", source: "member_or_rig_policy" },
      permissionCheck: { mode: "auto", status: "not_offered", blocker: { code: "claude_permission_mode_not_offered" } } });
    expect(fakeTmux.createSession).not.toHaveBeenCalled();
  });

  it("checks the installed Claude again at switch time and keeps the predecessor if the mode was removed", async () => {
    const configDir = path.join(home, "member-claude");
    fs.mkdirSync(configDir);
    db.prepare("UPDATE nodes SET env_json = ? WHERE id = ?").run(JSON.stringify({ CLAUDE_CONFIG_DIR: configDir }), nodeId);
    const { managed, writeHelp } = claudeHelpFixture(configDir);
    writeHelp('--permission-mode <mode> (choices: "default", "manual")');
    const target = new ClaudeCodeAdapter({ tmux: fakeTmux as unknown as TmuxAdapter, claudeManagedLaunch: managed, fsOps: {
      readFile: file => fs.readFileSync(file, "utf8"), writeFile: (file, content) => fs.writeFileSync(file, content),
      exists: fs.existsSync, mkdirp: dir => fs.mkdirSync(dir, { recursive: true }), copyFile: (src, dest) => fs.copyFileSync(src, dest),
    } });
    const svc = service({ runtimeAdapters: { "claude-code": target } });
    const request = { seatRef: SEAT, runtime: "claude-code", permissionMode: "default", reason: "Switch runtime" };
    expect(await svc.setRuntime({ ...request, dryRun: true })).toMatchObject({ ok: true, permissionCheck: { mode: "default", status: "offered" } });
    writeHelp('--permission-mode <mode> (choices: "manual")');
    expect(await svc.setRuntime(request)).toMatchObject({ ok: false, committed: false, code: "runtime_switch_failed",
      message: expect.stringContaining("Claude permission mode 'default' is not supported by the installed harness") });
    expect(openSwitch()?.phase).toBe("abandoned");
    expect(nodeRow().runtime).toBe("codex");
    expect(panes).toEqual(new Map([[SEAT, "%0"]]));
    expect(typed).toEqual([]);
    expect(swaps).toEqual([]);
  });

  it("a Codex seat moves to Claude Code: same address, the successor confirms first, the claim moves, the old runtime retires", async () => {
    const pending = await queueRepo.create({ sourceSession: "orch-lead@seat-rig", destinationSession: SEAT, body: "review #1" });
    const claimed = await queueRepo.create({ sourceSession: "orch-lead@seat-rig", destinationSession: SEAT, body: "review #2" });
    queueRepo.claim({ qitemId: claimed.qitemId, destinationSession: SEAT });
    const svc = service();
    successorConfirms(svc);

    const result = await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Codex usage limit", requestedBy: "operator-agent@kernel" });

    expect(result).toMatchObject({ ok: true, changed: true, from: "codex", to: "claude-code", claimsMoved: 1, openRows: 2, recoveryPending: false,
      confirmation: { note: "I'll pick up the claimed review first" } });
    const row = openSwitch()!;
    // The seat's address is unchanged; its pane is the successor's, and its occupant is the successor.
    expect(sessionRegistry.getBindingForNode(nodeId)).toMatchObject({ tmuxSession: SEAT, tmuxPane: "%5" });
    expect(sessionRegistry.currentOccupantTenure(nodeId)!.generationUuid).toBe(row.successor_generation);
    expect(nodeRow()).toEqual({ runtime: "claude-code", model: null, effort: null, effort_choice: null, codex_config_profile: null, advisor: null });
    // Both rows stay addressed to the seat; the claim is the successor's, not released, and its history says why.
    expect(queueRepo.getById(pending.qitemId)).toMatchObject({ destinationSession: SEAT, state: "pending" });
    expect(queueRepo.getById(claimed.qitemId)).toMatchObject({ destinationSession: SEAT, state: "in-progress" });
    expect((db.prepare("SELECT claimed_by_generation_uuid g FROM queue_items WHERE qitem_id = ?").get(claimed.qitemId) as { g: string }).g).toBe(row.successor_generation);
    const notes = (db.prepare("SELECT transition_note n FROM queue_transitions WHERE qitem_id = ?").all(claimed.qitemId) as Array<{ n: string | null }>).map((t) => t.n);
    expect(notes.some((n) => n?.startsWith(`moved: the seat's runtime switch ${row.id} (codex → claude-code)`))).toBe(true);
    // The exchange came after the confirmation, the predecessor (now in the staging session) is gone, and the
    // successor was told it holds the seat.
    expect(swaps).toEqual([{ canonical: "%0", staged: "%5" }]);
    expect([...panes.keys()]).toEqual([SEAT]);
    expect(typed.at(-1)).toMatchObject({ target: SEAT });
    expect(typed.at(-1)!.text).toMatch(/You now hold dev-impl@seat-rig on claude-code/);
    expect(row).toMatchObject({ phase: "finished", attention: null });
    // The newest default restore describes the new runtime; the change is recorded with who asked and why.
    const rigId = (db.prepare("SELECT rig_id FROM nodes WHERE id = ?").get(nodeId) as { rig_id: string }).rig_id;
    const snapshot = new SnapshotRepository(db).findLatestRestoreUsable(rigId);
    expect(snapshot?.kind).toBe("runtime-switch");
    const event = db.prepare("SELECT payload FROM events WHERE type = 'seat.runtime_changed'").get() as { payload: string };
    expect(JSON.parse(event.payload)).toMatchObject({ from: "codex", to: "claude-code", reason: "Codex usage limit", requestedBy: "operator-agent@kernel", claimsMoved: 1 });
    expect(declareOccupantSwap).toHaveBeenCalledWith(nodeId, row.successor_generation);
  });

  it("tells the successor of messages held for the seat once per activation attempt, and names them in the switch's warnings (#2431)", async () => {
    db.exec(outboxEntriesSchema.sql); db.exec(seatDeliveryGuardSchema.sql); // as the guard suites add the held-message store
    new OutboxHandler(db).retain({ outboxId: "held-1", senderSession: "orch-lead@seat-rig", destinationSession: SEAT, body: "Real work for you" },
      { nodeId, session: SEAT, occupant: null, pane: null });
    const svc = service();
    successorConfirms(svc);

    const result = await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Codex usage limit" });

    const notice = `1 held message was kept for this seat and not delivered: read it with rig seat held-messages ${SEAT}.`;
    expect(result).toMatchObject({ ok: true, changed: true, recoveryPending: false, warnings: expect.arrayContaining([notice]) });
    expect(typed.filter((t) => t.text.includes(notice))).toEqual([{ target: SEAT, text: expect.stringMatching(/You now hold dev-impl@seat-rig on claude-code/) }]);
  });

  /** #2426: the vendored core, which the seat's agent spec selects, and the copies an earlier Claude occupant's launch left
   *  under `owner`'s selection in the seat's Claude storage. Its successor records whether alpha's copy was there when its
   *  harness started. Run with OPENRIG_HOME at `home`, where the resolver looks for the vendored core. */
  const coreCopies = (owner: string, ids: string[], savedRuntime: string) => {
    const core = path.join(home, "plugins", "openrig-core");
    fs.mkdirSync(path.join(core, ".claude-plugin"), { recursive: true });
    fs.writeFileSync(path.join(core, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "openrig-core", version: "0.7.9" }));
    for (const id of ids) {
      fs.mkdirSync(path.join(core, "skills", id), { recursive: true });
      fs.writeFileSync(path.join(core, "skills", id, "SKILL.md"), `---\nname: ${id}\ndescription: The ${id} skill.\n---\n\nUse it.\n`);
    }
    const agentDir = path.join(home, "agents", "impl");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, "agent.yaml"), `name: impl\nversion: "1.0.0"\nresources:\n  skills: []\n  plugins:\n    - id: openrig-core\n      source:\n        kind: local\n        path: ${core}\nprofiles:\n  default:\n    uses:\n      skills: []\n      plugins: [openrig-core]\n`);
    db.prepare("UPDATE nodes SET agent_ref = ?, profile = 'default', resolved_spec_name = 'impl' WHERE id = ?").run(`path:${agentDir}`, nodeId);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', ?)").run(nodeId, savedRuntime);
    const rigId = (db.prepare("SELECT rig_id FROM nodes WHERE id = ?").get(nodeId) as { rig_id: string }).rig_id;
    const paths = seatSkillPaths({ rigId, logicalId: "dev.impl", runtime: "claude-code" }, home);
    ensureSeatSkillPlugin(paths);
    const old = reconcileSkillLoadout({
      loadout: { catalogRoot: home, catalogRevision: null, catalogDigest: null, projectSelectionDeclared: false, projectSelection: [],
        entries: resolvePluginSkills({ pluginId: "openrig-core", pluginRoot: core, runtime: "claude-code" }).entries },
      runtime: "claude-code", cwd: paths.root, apply: true, topologyOwner: owner, location: seatSkillLocation(paths),
    });
    expect(old.errors).toEqual([]);
    const claude = adapter("claude-code");
    const presentAtLaunch: boolean[] = [];
    vi.mocked(claude.launchHarness).mockImplementation(async () => {
      presentAtLaunch.push(fs.existsSync(path.join(paths.skillsRoot, "alpha")));
      return { ok: true, resumeToken: "11111111-2222-4333-8444-555555555555", resumeType: "claude_id" };
    });
    const svc = service({ runtimeAdapters: { codex: adapter("codex"), "claude-code": claude },
      materialResolution: { homedir: home, skillsRoot: path.join(home, "no-catalog") } });
    successorConfirms(svc);
    return { paths, presentAtLaunch, svc };
  };

  it("#2426: a Claude successor that loads openrig-core itself starts without OpenRig's earlier copies of its skills, and the switch names them", async () => {
    const saved = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = home;
    try {
      const { paths, presentAtLaunch, svc } = coreCopies(SEAT, ["alpha", "edited"], "codex");
      fs.writeFileSync(path.join(paths.skillsRoot, "edited", "SKILL.md"), "My own notes.\n");

      const result = await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Codex usage limit" });
      expect(result).toMatchObject({ ok: true, to: "claude-code", warnings: expect.arrayContaining([
        "Seat skills: removed OpenRig's copy of openrig-core's alpha, which this seat now loads from the plugin itself",
        // The edited copy is the switch's own reconciliation's to keep and name, as before.
        `plugin_skill_kept: edited (${path.join(paths.skillsRoot, "edited")})`,
      ]) });
      expect((result as { warnings?: string[] }).warnings?.filter((line) => line.startsWith("Seat skills: kept"))).toEqual([]);
      expect(presentAtLaunch).toEqual([false]);
      expect(fs.readFileSync(path.join(paths.skillsRoot, "edited", "SKILL.md"), "utf8")).toBe("My own notes.\n");
    } finally {
      if (saved === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = saved;
    }
  });

  it("#3245: with launch.claude_sideload off, a Claude successor starts without plugin folders, is listed openrig-core's skills where the plugin keeps them, and the switch names what it doesn't get", async () => {
    const saved = { home: process.env["OPENRIG_HOME"], sideload: process.env["OPENRIG_LAUNCH_CLAUDE_SIDELOAD"] };
    process.env["OPENRIG_HOME"] = home;
    process.env["OPENRIG_LAUNCH_CLAUDE_SIDELOAD"] = "false";
    try {
      const { paths, svc } = coreCopies(SEAT, ["alpha"], "codex");
      const result = await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Codex usage limit" });
      expect(result).toMatchObject({ ok: true, to: "claude-code", warnings: expect.arrayContaining([
        "claude_sideload_off: openrig-core isn't loaded (launch.claude_sideload is off), so its refocus and compaction-restore hooks don't run; its skills are in this seat's skill list instead",
      ]) });
      // The seat doesn't load the plugin, so its list names the plugin's own copy of the skill to read.
      expect(fs.readFileSync(paths.catalogPath, "utf8")).toContain(`Read before you use it: \`${path.join(home, "plugins", "openrig-core", "skills", "alpha", "SKILL.md")}\``);
      expect(fs.readFileSync(paths.catalogPath, "utf8")).toContain("OpenRig's openrig-core plugin isn't loaded in this session (launch.claude_sideload is off), so its refocus and compaction-restore hooks don't run here.");
      // Its router, a file it reads too, lists the same copy and says it isn't an installed skill.
      const router = fs.readFileSync(path.join(paths.skillsRoot, "openrig-seat-router", "SKILL.md"), "utf8");
      expect(router).toContain(`Read before you use it: \`${path.join(home, "plugins", "openrig-core", "skills", "alpha", "SKILL.md")}\``);
      expect(router).toContain("files to read, not Claude Code skills");
      const stagedEnv = fakeTmux.createSession.mock.calls.at(-1)![2]!;
      expect(stagedEnv).not.toHaveProperty("CLAUDE_CODE_PLUGIN_DIRS");
      expect(stagedEnv).not.toHaveProperty("OPENRIG_SEAT_PROJECT_DIR");
    } finally {
      for (const [key, value] of [["OPENRIG_HOME", saved.home], ["OPENRIG_LAUNCH_CLAUDE_SIDELOAD", saved.sideload]] as const) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });

  it("#2426: a Claude-to-Claude account move leaves the copies to the next ordinary launch, since the live predecessor shares their storage", async () => {
    const saved = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = home;
    try {
      const sourceHome = path.join(home, "claude-api"); fs.mkdirSync(sourceHome);
      const targetHome = path.join(home, "claude-api-2"); fs.mkdirSync(targetHome);
      db.prepare("UPDATE nodes SET runtime = 'claude-code', account_home = ?, claude_token_ref = NULL, codex_config_profile = NULL WHERE id = ?").run(sourceHome, nodeId);
      // An earlier occupant's selection holds the copy, so only a retirement could remove it here.
      const { paths, presentAtLaunch, svc } = coreCopies("dev-impl@earlier-occupant", ["alpha"], "claude-code");

      const result = await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Select account", accountHome: targetHome });
      expect(result).toMatchObject({ ok: true, changed: true, to: "claude-code" });
      expect((result as { warnings?: string[] }).warnings?.filter((line) => line.startsWith("Seat skills:")) ?? []).toEqual([]);
      expect(presentAtLaunch).toEqual([true]);
      expect(fs.existsSync(path.join(paths.skillsRoot, "alpha", "SKILL.md"))).toBe(true);
    } finally {
      if (saved === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = saved;
    }
  });

  // An account move within one runtime (to another account home, or back to the configured one) keeps the seat's own permission
  // choice: a person who chose Manual stays in Manual. Only a change of runtime clears it, since the source runtime's mode means
  // nothing on another runtime.
  it.each([
    ["to another account home", (targetHome: string) => ({ accountHome: targetHome })],
    ["back to the configured account", () => ({ clearAccountHome: true })],
  ] as const)("a Claude account move %s keeps the seat's own permission choice", async (_case, move) => {
    const sourceHome = path.join(home, "claude-api"); fs.mkdirSync(sourceHome);
    const targetHome = path.join(home, "claude-api-2"); fs.mkdirSync(targetHome);
    db.prepare("UPDATE nodes SET runtime = 'claude-code', account_home = ?, claude_token_ref = NULL, codex_config_profile = NULL WHERE id = ?").run(sourceHome, nodeId);
    new NativePermissionStore(db).write(nodeId, { runtime: "claude-code", mode: "manual" }, "the person", "chose Manual");
    const claude = adapter("claude-code");
    const svc = service({ runtimeAdapters: { "claude-code": claude } });
    const preview = await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Select account", dryRun: true, ...move(targetHome) });
    expect(preview).toMatchObject({ ok: true, changed: true, permission: { mode: "manual", source: "kept" } });
    expect(((preview as { dropped?: Array<{ setting: string }> }).dropped ?? []).map((d) => d.setting)).not.toContain("native permission choice");
    successorConfirms(svc);
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Select account", ...move(targetHome) })).toMatchObject({ ok: true, changed: true });
    expect(claude.launchHarness).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: "manual" }), expect.objectContaining({ name: SEAT }));
    expect(new NativePermissionStore(db).read(nodeId)).toMatchObject({ runtime: "claude-code", mode: "manual" });
    // The successor in Manual runs its own switch steps without a prompt: its identity read, the confirmation exactly as
    // the handover words it, and its queue reads when it takes over. Nothing else is allowed beyond the seat's choice.
    const id = openSwitch()!.id;
    const confirmRule = `Bash(rig seat set-runtime ${SEAT} --confirm ${id}:*)`;
    expect(vi.mocked(claude.launchHarness).mock.calls[0]![0].runtimeSwitchAllow).toEqual(
      ["Bash(rig whoami:*)", confirmRule, "Bash(rig queue whoami:*)", "Bash(rig queue list:*)", "Bash(rig queue show:*)"]);
    const handover = typed.find((t) => t.target.startsWith("openrig-switch-") && t.text.includes("--confirm"))!.text;
    expect(handover).toContain(`  rig seat set-runtime ${SEAT} --confirm ${id} --note "`);
  });

  it.each([false, true])("a Claude account move preserves automatic provenance (later policy=%s)", async policy => {
    const targetHome = path.join(home, "claude-auto-next"); fs.mkdirSync(targetHome);
    db.prepare("UPDATE nodes SET runtime = 'claude-code', claude_token_ref = NULL, codex_config_profile = NULL WHERE id = ?").run(nodeId);
    const store = new NativePermissionStore(db); store.recordNewTeamDefault(nodeId);
    if (policy) db.prepare("UPDATE nodes SET permission_policy = 'builtin:locked', policy_launch_posture = 'floor' WHERE id = ?").run(nodeId);
    const claude = adapter("claude-code");
    const svc = service({ runtimeAdapters: { "claude-code": claude } });
    const request = { seatRef: SEAT, runtime: "claude-code", reason: "Select account", accountHome: targetHome };
    const preview = await svc.setRuntime({ ...request, dryRun: true });
    expect(preview).toMatchObject({ ok: true, permission: { mode: "auto", source: "kept", automaticDefault: true } });
    expect(preview).not.toHaveProperty("permissionCheck.blocker");
    successorConfirms(svc);
    expect(await svc.setRuntime(request)).toMatchObject({ ok: true, changed: true });
    const binding = vi.mocked(claude.launchHarness).mock.calls[0]![0];
    expect(binding.permissionMode).toBe(policy ? undefined : "auto");
    expect(binding.automaticPermissionFallback).toEqual(policy ? undefined : { kernelAuthority: false, teamPermissionDefault: true });
    expect(store.read(nodeId)).toMatchObject({ mode: "auto", actor: "openrig", reason: "Native Auto default for a new Claude team." });
  });

  it.each(["ready", "not-ready", "throws"])("an account switch keeps the adapter fallback warning (%s)", async readiness => {
    const targetHome = path.join(home, "claude-auto-next"); fs.mkdirSync(targetHome);
    db.prepare("UPDATE nodes SET runtime = 'claude-code', claude_token_ref = NULL, codex_config_profile = NULL WHERE id = ?").run(nodeId);
    new NativePermissionStore(db).recordNewTeamDefault(nodeId);
    const warning = "Native Auto default unavailable; the earlier permission defaults were used.";
    const claude = adapter("claude-code");
    vi.mocked(claude.launchHarness).mockResolvedValue({ ok: true, resumeToken: "11111111-2222-4333-8444-555555555555", resumeType: "claude_id", warnings: [warning] });
    if (readiness === "not-ready") checkReady.mockResolvedValue({ ready: false, code: "login_required", reason: "Login required" });
    if (readiness === "throws") checkReady.mockRejectedValue(new Error("readiness unavailable"));
    const svc = service({ runtimeAdapters: { "claude-code": claude }, readinessTimeoutMs: 50 });
    if (readiness === "ready") successorConfirms(svc);
    const result = await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Select account", accountHome: targetHome });
    expect(result.ok).toBe(readiness === "ready");
    expect((result as { warnings?: string[] }).warnings?.filter(note => note === warning)).toEqual([warning]);
  });

  it("keeps the adapter fallback warning when the commit and reverse pane exchange both fail", async () => {
    const targetHome = path.join(home, "claude-auto-next"); fs.mkdirSync(targetHome);
    db.prepare("UPDATE nodes SET runtime = 'claude-code', claude_token_ref = NULL, codex_config_profile = NULL WHERE id = ?").run(nodeId);
    new NativePermissionStore(db).recordNewTeamDefault(nodeId);
    const warning = "Native Auto default unavailable; the earlier permission defaults were used.";
    const claude = adapter("claude-code");
    vi.mocked(claude.launchHarness).mockResolvedValue({ ok: true, resumeToken: "11111111-2222-4333-8444-555555555555", resumeType: "claude_id", warnings: [warning] });
    const svc = service({ runtimeAdapters: { "claude-code": claude } });
    successorConfirms(svc);
    db.exec("CREATE TEMP TRIGGER fail_switch_commit BEFORE UPDATE OF runtime ON nodes BEGIN SELECT RAISE(FAIL, 'controlled commit failure'); END");
    const exchange = fakeTmux.swapRuntimeSwitchPanes.getMockImplementation()!;
    fakeTmux.swapRuntimeSwitchPanes.mockImplementationOnce(exchange)
      .mockResolvedValueOnce({ ok: false, code: "runtime_switch_target_changed", message: "reverse exchange failed" });

    const result = await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Select account", accountHome: targetHome });
    expect(result).toMatchObject({ ok: false, recoveryPending: true,
      guidance: expect.stringContaining("rig seat set-runtime " + SEAT + " --recover") });
    expect((result as { message: string }).message).toContain("controlled commit failure");
    expect((result as { message: string }).message).toContain("reverse exchange failed");
    expect(fakeTmux.swapRuntimeSwitchPanes).toHaveBeenCalledTimes(2);
    expect(sessionRegistry.getBindingForNode(nodeId)?.tmuxPane).toBe("%0");
    expect(panes.get(SEAT)).toBe("%5");
    expect((result as { warnings?: string[] }).warnings?.filter(note => note === warning)).toEqual([warning]);
  });

  it("a switch to Claude Code with an explicit Manual mode allows the successor's own steps too", async () => {
    const claude = adapter("claude-code");
    const svc = service({ runtimeAdapters: { codex: adapter("codex"), "claude-code": claude } });
    successorConfirms(svc);
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", permissionMode: "manual", reason: "Try Claude in Manual" }))
      .toMatchObject({ ok: true, to: "claude-code" });
    expect(claude.launchHarness).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: "manual",
      runtimeSwitchAllow: runtimeSwitchOwnStepRules(SEAT, openSwitch()!.id) }), expect.objectContaining({ name: SEAT }));
  });

  it("the switch's handover leaves out Claude's faint prompt suggestion from the predecessor's screen, which nobody typed", async () => {
    const targetHome = path.join(home, "claude-api-2"); fs.mkdirSync(targetHome);
    db.prepare("UPDATE nodes SET runtime = 'claude-code', claude_token_ref = NULL, codex_config_profile = NULL WHERE id = ?").run(nodeId);
    const screen = (prompt: string) => ["● Appended step-1 to notes.md.", "", "─".repeat(40), prompt, "─".repeat(40), "  ⏵⏵ accept edits on (shift+tab to cycle)"].join("\n");
    fakeTmux.capturePaneScreen.mockImplementation(async (pane: string, opts?: { escapeSequences?: boolean }) => pane !== "%0" ? "predecessor screen tail"
      : screen(opts?.escapeSequences ? "\x1b[39m❯ \x1b[2mappend step-2\x1b[0m" : "❯ append step-2"));
    const svc = service({ runtimeAdapters: { "claude-code": adapter("claude-code") } });
    successorConfirms(svc);
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", accountHome: targetHome, reason: "Select account" })).toMatchObject({ ok: true });
    const handover = typed.find((t) => t.target.startsWith("openrig-switch-") && t.text.includes("--confirm"))!.text;
    expect(handover).toContain("● Appended step-1 to notes.md.");
    expect(handover).not.toContain("append step-2");
  });

  it("a Codex account move that keeps the seat's mode leaves an envelope recorded while the successor waits", async () => {
    const accountHome = path.join(home, "api-account"); fs.mkdirSync(accountHome);
    new NativePermissionStore(db).write(nodeId, { runtime: "codex", mode: "floor" }, "the person", "chose the floor");
    const envelope = { sandbox: "read-only", approval: "on-request" };
    const svc = service();
    // While the successor waits to confirm, an operator records a narrower envelope, which replaces the seat's mode as the
    // setter does. The kept mode isn't a new choice, so the commit leaves that envelope alone.
    onSleep = () => {
      const row = openSwitch();
      if (row?.phase !== "preparing" || !handoverTyped()) return;
      db.prepare("UPDATE nodes SET codex_permissions_json = ? WHERE id = ?").run(JSON.stringify(envelope), nodeId);
      db.prepare("DELETE FROM node_permission_selections WHERE node_id = ?").run(nodeId);
      svc.confirm({ seatRef: SEAT, switchId: row.id, note: "carrying on", actorSession: SEAT, generation: row.successor_generation });
    };
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: "codex", reason: "Use API budget", accountHome })).toMatchObject({ ok: true, changed: true });
    expect(JSON.parse((db.prepare("SELECT codex_permissions_json j FROM nodes WHERE id = ?").get(nodeId) as { j: string }).j)).toEqual(envelope);
  });

  it("a Codex successor gets no Claude allow rules", async () => {
    const accountHome = path.join(home, "api-account"); fs.mkdirSync(accountHome);
    const codex = adapter("codex");
    const codexSvc = service({ runtimeAdapters: { codex, "claude-code": adapter("claude-code") } });
    successorConfirms(codexSvc);
    expect(await codexSvc.setRuntime({ seatRef: SEAT, runtime: "codex", reason: "Use API budget", accountHome })).toMatchObject({ ok: true, to: "codex" });
    expect(vi.mocked(codex.launchHarness).mock.calls[0]![0].runtimeSwitchAllow).toBeUndefined();
  });

  it("a successor whose screen showed a prompt when the switch stopped is named as that, with the session it waited in", async () => {
    const targetHome = path.join(home, "claude-api-2"); fs.mkdirSync(targetHome);
    db.prepare("UPDATE nodes SET runtime = 'claude-code', claude_token_ref = NULL, codex_config_profile = NULL WHERE id = ?").run(nodeId);
    new NativePermissionStore(db).write(nodeId, { runtime: "claude-code", mode: "manual" }, "the person", "chose Manual");
    const prompt = [
      "⏺ Bash(cat ~/notes/todo.md)", "", "────────────────────────────────────────", " Bash command", "",
      "   cat ~/notes/todo.md", "   Read the person's notes", "", " Do you want to proceed?", " ❯ 1. Yes", "   2. No, and tell Claude what to do differently (esc)",
    ].join("\n");
    fakeTmux.capturePaneScreen.mockImplementation(async (pane: string) => pane === "%5" && handoverTyped() ? prompt : "predecessor screen tail");
    const result = await service({ runtimeAdapters: { "claude-code": adapter("claude-code") } })
      .setRuntime({ seatRef: SEAT, runtime: "claude-code", accountHome: targetHome, reason: "Select account", confirmTimeoutMs: 3000 });
    expect(result).toMatchObject({ ok: false, code: "runtime_switch_failed", committed: false });
    const staging = openSwitch()!;
    expect((result as { message: string }).message).toMatch(new RegExp(`didn't confirm the handover within 3 s, so it isn't shown able to carry on\\. `
      + `Its screen showed a prompt when the switch stopped, in tmux session openrig-switch-${staging.id.toLowerCase()}`));
    expect((result as { message: string }).message).toContain("Do you want to proceed?");
    // That session closes with the attempt, so the message says so and doesn't offer to attach to it.
    expect((result as { message: string }).message).toContain(", which belongs to this attempt. On another try, a prompt can be answered while the switch waits");
    expect((result as { message: string }).message).not.toContain("tmux attach");
    expect(fakeTmux.killSession).toHaveBeenCalledWith(`openrig-switch-${staging.id.toLowerCase()}`);
    expect(staging).toMatchObject({ phase: "abandoned", committed_at: null });
    expect(nodeRow().runtime).toBe("claude-code");
  });

  // The staged successor's own permission question goes to the seat's person, and the switch waits for it, until it's
  // answered, its answer window ends or the switch has run an hour, rather than timing out at its confirmation deadline.
  const stagedAsk = async (generation: string, answerBy: number) => (await queueRepo.create({ sourceSession: SEAT, destinationSession: "lead@seat-rig",
    body: "Allow Bash(printf QA_PERMISSION_PROBE)?", nudge: false, tags: ["runner-permission", `permission-node:${nodeId}`,
      `permission-generation:${generation}`, "permission-native-hook:claude-code", `permission-answer-by:${new Date(answerBy).toISOString()}`] })).qitemId;

  it.each([false, true])("a staged successor's own permission question holds the switch open until it's answered, says so once, then the move goes on (fallback=%s)", async fallback => {
    const targetHome = path.join(home, "claude-api-2"); fs.mkdirSync(targetHome);
    db.prepare("UPDATE nodes SET runtime = 'claude-code', claude_token_ref = NULL, codex_config_profile = NULL WHERE id = ?").run(nodeId);
    const warning = "Native Auto default unavailable; the earlier permission defaults were used.";
    const permissions = new NativePermissionStore(db);
    const claude = adapter("claude-code");
    if (fallback) {
      permissions.recordNewTeamDefault(nodeId);
      vi.mocked(claude.launchHarness).mockResolvedValue({ ok: true, resumeToken: "11111111-2222-4333-8444-555555555555", resumeType: "claude_id", warnings: [warning] });
    } else permissions.write(nodeId, { runtime: "claude-code", mode: "manual" }, "the person", "chose Manual");
    const svc = service({ runtimeAdapters: { "claude-code": claude } });
    const waiting = vi.fn();
    let askId: string | null = null, polls = 0;
    onSleep = async () => {
      const row = openSwitch();
      if (row?.phase !== "preparing" || !handoverTyped()) return;
      polls++;
      if (polls === 1) askId = await stagedAsk(row.successor_generation, clock + 3_600_000);
      // The person answers 10 s in, well past the 3 s confirmation window; the successor goes on and confirms 2 s later.
      if (polls === 10) db.prepare("UPDATE queue_items SET state = 'canceled' WHERE qitem_id = ?").run(askId);
      if (polls === 12) svc.confirm({ seatRef: SEAT, switchId: row.id, note: "Answered; carrying on", actorSession: SEAT, generation: row.successor_generation });
    };
    const result = await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", accountHome: targetHome, reason: "Select account",
      confirmTimeoutMs: 3000, onWaitingForPerson: waiting });
    expect(result).toMatchObject({ ok: true, changed: true, confirmation: { note: "Answered; carrying on" } });
    expect(waiting).toHaveBeenCalledTimes(1);
    expect(waiting).toHaveBeenCalledWith(expect.objectContaining({ askId, askedOf: "lead@seat-rig", seat: SEAT }));
    const notices = waiting.mock.calls[0]![0].warnings ?? [];
    expect(notices.filter((note: string) => note === warning)).toEqual(fallback ? [warning] : []);
    expect(openSwitch()).toMatchObject({ phase: "finished" });
  });

  // A question whose answer window ends while it's still open wasn't closed: nothing earns the successor a fresh window, so the
  // switch holds to the hour from its start, then names the question and withdraws it.
  it("a staged successor's question still open when its answer window ends holds the switch to the hour, which names it and withdraws it", async () => {
    const targetHome = path.join(home, "claude-api-2"); fs.mkdirSync(targetHome);
    db.prepare("UPDATE nodes SET runtime = 'claude-code', claude_token_ref = NULL, codex_config_profile = NULL WHERE id = ?").run(nodeId);
    new NativePermissionStore(db).write(nodeId, { runtime: "claude-code", mode: "manual" }, "the person", "chose Manual");
    let askId: string | null = null;
    onSleep = async () => {
      const row = openSwitch();
      if (row?.phase !== "preparing" || !handoverTyped() || askId) return;
      askId = await stagedAsk(row.successor_generation, clock + 8_000);
    };
    const started = clock;
    const result = await service({ runtimeAdapters: { "claude-code": adapter("claude-code") }, confirmPollMs: 60_000 })
      .setRuntime({ seatRef: SEAT, runtime: "claude-code", accountHome: targetHome, reason: "Select account", confirmTimeoutMs: 3000 });
    expect(result).toMatchObject({ ok: false, code: "runtime_switch_failed", committed: false });
    const message = (result as { message: string }).message;
    expect(message).toContain(`Its permission question (${askId}), a task for lead@seat-rig, was still open when the switch stopped, so it's withdrawn.`);
    // Past its own 3 s window and the question's 8 s, to the hour, give or take one poll.
    expect(clock - started).toBeGreaterThanOrEqual(3_600_000);
    expect(clock - started).toBeLessThan(3_600_000 + 120_000);
    const switchRow = openSwitch()!;
    expect(switchRow).toMatchObject({ phase: "abandoned", committed_at: null });
    expect(queueRepo.getById(askId!)?.state).toBe("canceled");
    expect(queueRepo.listTransitions(askId!).map((t) => t.transitionNote ?? "").join("\n")).toContain(`(switch ${switchRow.id}) stopped:`);
  });

  // The seat's messages and queue wakes are held while it switches, so a question nobody answers holds the switch for at most
  // an hour from its start, however long the question itself stays answerable.
  it("a staged successor's unanswered question holds the switch at most an hour from its start, then it's withdrawn", async () => {
    const targetHome = path.join(home, "claude-api-2"); fs.mkdirSync(targetHome);
    db.prepare("UPDATE nodes SET runtime = 'claude-code', claude_token_ref = NULL, codex_config_profile = NULL WHERE id = ?").run(nodeId);
    new NativePermissionStore(db).write(nodeId, { runtime: "claude-code", mode: "manual" }, "the person", "chose Manual");
    let askId: string | null = null;
    onSleep = async () => {
      const row = openSwitch();
      if (row?.phase !== "preparing" || !handoverTyped() || askId) return;
      askId = await stagedAsk(row.successor_generation, clock + 86_400_000);
    };
    const started = clock;
    const result = await service({ runtimeAdapters: { "claude-code": adapter("claude-code") }, confirmPollMs: 60_000 })
      .setRuntime({ seatRef: SEAT, runtime: "claude-code", accountHome: targetHome, reason: "Select account", confirmTimeoutMs: 3000 });
    expect(result).toMatchObject({ ok: false, code: "runtime_switch_failed", committed: false });
    expect((result as { message: string }).message).toContain(`Its permission question (${askId}), a task for lead@seat-rig, was still open when the switch stopped, so it's withdrawn.`);
    // An hour, give or take one poll: not the question's day.
    expect(clock - started).toBeGreaterThanOrEqual(3_600_000);
    expect(clock - started).toBeLessThan(3_600_000 + 180_000);
    expect(openSwitch()).toMatchObject({ phase: "abandoned", committed_at: null });
    expect(queueRepo.getById(askId!)?.state).toBe("canceled");
    // Status shows how the switch ended, as the 202 reply tells its caller.
    expect(runtimeSwitchSummary(db, { nodeId })).toMatchObject({ phase: "abandoned", committed: false,
      outcome: expect.stringContaining(`Its permission question (${askId}), a task for lead@seat-rig, was still open when the switch stopped`) });
  });

  it("a staged successor that doesn't confirm after its question is answered isn't said to have gone unanswered", async () => {
    const targetHome = path.join(home, "claude-api-2"); fs.mkdirSync(targetHome);
    db.prepare("UPDATE nodes SET runtime = 'claude-code', claude_token_ref = NULL, codex_config_profile = NULL WHERE id = ?").run(nodeId);
    new NativePermissionStore(db).write(nodeId, { runtime: "claude-code", mode: "manual" }, "the person", "chose Manual");
    let askId: string | null = null, polls = 0;
    onSleep = async () => {
      const row = openSwitch();
      if (row?.phase !== "preparing" || !handoverTyped()) return;
      polls++;
      if (polls === 1) askId = await stagedAsk(row.successor_generation, clock + 3_600_000);
      if (polls === 5) db.prepare("UPDATE queue_items SET state = 'done' WHERE qitem_id = ?").run(askId);
    };
    const result = await service({ runtimeAdapters: { "claude-code": adapter("claude-code") } })
      .setRuntime({ seatRef: SEAT, runtime: "claude-code", accountHome: targetHome, reason: "Select account", confirmTimeoutMs: 3000 });
    expect(result).toMatchObject({ ok: false, code: "runtime_switch_failed", committed: false });
    const message = (result as { message: string }).message;
    expect(message).toContain(`Its permission question (${askId}), a task for lead@seat-rig, was closed, and the successor didn't confirm within 3 s after that.`);
    expect(message).not.toContain("wasn't answered");
    expect(queueRepo.getById(askId!)?.state).toBe("done");
  });

  // The hour holds whatever confirmation window was asked for: with the longest window and a slow start, the first deadline
  // already lies past the hour, and an open question still ends the switch at the hour.
  it("with the longest confirmation window and a slow start, an open question still ends the switch at the hour", async () => {
    const targetHome = path.join(home, "claude-api-2"); fs.mkdirSync(targetHome);
    db.prepare("UPDATE nodes SET runtime = 'claude-code', claude_token_ref = NULL, codex_config_profile = NULL WHERE id = ?").run(nodeId);
    new NativePermissionStore(db).write(nodeId, { runtime: "claude-code", mode: "manual" }, "the person", "chose Manual");
    let askId: string | null = null, slowStart = false;
    onSleep = async () => {
      const row = openSwitch();
      // Two minutes of setup after the switch is recorded, before its confirmation wait starts.
      if (row && !slowStart) { slowStart = true; clock += 120_000; }
      if (row?.phase !== "preparing" || !handoverTyped() || askId) return;
      askId = await stagedAsk(row.successor_generation, clock + 86_400_000);
    };
    const started = clock;
    const result = await service({ runtimeAdapters: { "claude-code": adapter("claude-code") }, confirmPollMs: 10_000 })
      .setRuntime({ seatRef: SEAT, runtime: "claude-code", accountHome: targetHome, reason: "Select account", confirmTimeoutMs: 3_600_000 });
    expect(result).toMatchObject({ ok: false, code: "runtime_switch_failed", committed: false });
    expect((result as { message: string }).message).toContain(`Its permission question (${askId}), a task for lead@seat-rig, was still open when the switch stopped, so it's withdrawn.`);
    // The hour from the switch's start, give or take one poll; not the hour-long window counted from after the setup.
    expect(clock - started).toBeGreaterThanOrEqual(3_600_000);
    expect(clock - started).toBeLessThan(3_600_000 + 30_000);
    expect(queueRepo.getById(askId!)?.state).toBe("canceled");
  });

  // An answer inside the hour, even in its last minute, still gives the successor its usual time to confirm.
  it("an answer in the hour's last minute still gives the successor its usual time to confirm, and the move goes on", async () => {
    const targetHome = path.join(home, "claude-api-2"); fs.mkdirSync(targetHome);
    db.prepare("UPDATE nodes SET runtime = 'claude-code', claude_token_ref = NULL, codex_config_profile = NULL WHERE id = ?").run(nodeId);
    new NativePermissionStore(db).write(nodeId, { runtime: "claude-code", mode: "manual" }, "the person", "chose Manual");
    const svc = service({ runtimeAdapters: { "claude-code": adapter("claude-code") }, confirmPollMs: 10_000 });
    let askId: string | null = null, answeredAt: number | null = null;
    const started = clock;
    onSleep = async () => {
      const row = openSwitch();
      if (row?.phase !== "preparing" || !handoverTyped()) return;
      if (!askId) { askId = await stagedAsk(row.successor_generation, clock + 86_400_000); return; }
      // The person answers 10 s before the hour; the successor confirms 20 s later, past the hour but inside its 30 s.
      if (answeredAt === null && clock >= started + 3_600_000 - 10_000) {
        db.prepare("UPDATE queue_items SET state = 'done' WHERE qitem_id = ?").run(askId);
        answeredAt = clock;
      } else if (answeredAt !== null && clock >= answeredAt + 20_000) {
        svc.confirm({ seatRef: SEAT, switchId: row.id, note: "Answered late; carrying on", actorSession: SEAT, generation: row.successor_generation });
      }
    };
    const result = await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", accountHome: targetHome, reason: "Select account", confirmTimeoutMs: 30_000 });
    expect(result).toMatchObject({ ok: true, changed: true, confirmation: { note: "Answered late; carrying on" } });
    expect(clock - started).toBeGreaterThan(3_600_000);
    expect(openSwitch()).toMatchObject({ phase: "finished" });
  });

  // Only a question established as closed earns the successor's fresh window. One whose answer window ends just inside the hour,
  // while it's still open, keeps the hour, even with the longest confirmation window.
  it("a question still open when its answer window ends just inside the hour keeps the hour, with the longest confirmation window", async () => {
    const targetHome = path.join(home, "claude-api-2"); fs.mkdirSync(targetHome);
    db.prepare("UPDATE nodes SET runtime = 'claude-code', claude_token_ref = NULL, codex_config_profile = NULL WHERE id = ?").run(nodeId);
    new NativePermissionStore(db).write(nodeId, { runtime: "claude-code", mode: "manual" }, "the person", "chose Manual");
    let askId: string | null = null;
    const started = clock;
    onSleep = async () => {
      const row = openSwitch();
      if (row?.phase !== "preparing" || !handoverTyped() || askId) return;
      askId = await stagedAsk(row.successor_generation, started + 3_599_000);
    };
    const result = await service({ runtimeAdapters: { "claude-code": adapter("claude-code") }, confirmPollMs: 10_000 })
      .setRuntime({ seatRef: SEAT, runtime: "claude-code", accountHome: targetHome, reason: "Select account", confirmTimeoutMs: 3_600_000 });
    expect(result).toMatchObject({ ok: false, code: "runtime_switch_failed", committed: false });
    expect((result as { message: string }).message).toContain(`Its permission question (${askId}), a task for lead@seat-rig, was still open when the switch stopped, so it's withdrawn.`);
    expect(clock - started).toBeGreaterThanOrEqual(3_600_000);
    expect(clock - started).toBeLessThan(3_600_000 + 30_000);
    expect(queueRepo.getById(askId!)?.state).toBe("canceled");
  });

  // A read that fails after the question was seen establishes nothing: the hour holds, and the end says the state wasn't known.
  it("a failed read after the question was seen keeps the hour, and the end says the question's state couldn't be read", async () => {
    const targetHome = path.join(home, "claude-api-2"); fs.mkdirSync(targetHome);
    db.prepare("UPDATE nodes SET runtime = 'claude-code', claude_token_ref = NULL, codex_config_profile = NULL WHERE id = ?").run(nodeId);
    new NativePermissionStore(db).write(nodeId, { runtime: "claude-code", mode: "manual" }, "the person", "chose Manual");
    let askId: string | null = null, askRead = false;
    const realPrepare = db.prepare.bind(db);
    const waiting = () => (realPrepare("SELECT phase FROM seat_runtime_switches ORDER BY created_at DESC LIMIT 1").get() as { phase: string } | undefined)?.phase === "preparing";
    // The switch's own reads of its question, while it waits: the open-question read and the question's state. Its first look
    // after the question exists sees it; every read after that fails.
    const unreadable = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      const openRead = sql.includes("destination_session, tags FROM queue_items");   // the open-question read, whatever else it selects
      if (askRead && waiting() && (openRead || sql.includes("SELECT state FROM queue_items WHERE qitem_id"))) {
        throw new Error("database is locked");
      }
      if (openRead && askId) askRead = true;
      return realPrepare(sql);
    }) as typeof db.prepare);
    const started = clock;
    onSleep = async () => {
      const row = openSwitch();
      if (row?.phase !== "preparing" || !handoverTyped()) return;
      if (!askId) askId = await stagedAsk(row.successor_generation, clock + 86_400_000);
    };
    try {
      const result = await service({ runtimeAdapters: { "claude-code": adapter("claude-code") }, confirmPollMs: 10_000 })
        .setRuntime({ seatRef: SEAT, runtime: "claude-code", accountHome: targetHome, reason: "Select account", confirmTimeoutMs: 3_600_000 });
      expect(result).toMatchObject({ ok: false, code: "runtime_switch_failed", committed: false });
      const message = (result as { message: string }).message;
      expect(message).toContain(`Its permission question (${askId}), a task for lead@seat-rig: its state couldn't be read when the switch stopped, so whether it was closed isn't known.`);
      expect(message).not.toContain("was closed,");
      expect(clock - started).toBeGreaterThanOrEqual(3_600_000);
      expect(clock - started).toBeLessThan(3_600_000 + 30_000);
    } finally { unreadable.mockRestore(); }
    // The stop still withdraws it: that read is the withdrawal's own.
    expect(queueRepo.getById(askId!)?.state).toBe("canceled");
  });

  // A question first seen at or after the hour isn't announced: the switch stops at that poll, and the caller gets the failure.
  it("a question first seen after the hour isn't announced, and the switch stops at that poll", async () => {
    const targetHome = path.join(home, "claude-api-2"); fs.mkdirSync(targetHome);
    db.prepare("UPDATE nodes SET runtime = 'claude-code', claude_token_ref = NULL, codex_config_profile = NULL WHERE id = ?").run(nodeId);
    new NativePermissionStore(db).write(nodeId, { runtime: "claude-code", mode: "manual" }, "the person", "chose Manual");
    const waiting = vi.fn();
    let askId: string | null = null, slowStart = false;
    const started = clock;
    onSleep = async () => {
      const row = openSwitch();
      // Two minutes of setup, so the hour-long confirmation window runs past the hour from the switch's start.
      if (row && !slowStart) { slowStart = true; clock += 120_000; }
      // The question appears after the hour from the switch's recorded start.
      if (row?.phase !== "preparing" || !handoverTyped() || askId || clock < Date.parse((row as { created_at: string }).created_at) + 3_600_000) return;
      askId = await stagedAsk(row.successor_generation, clock + 86_400_000);
    };
    const result = await service({ runtimeAdapters: { "claude-code": adapter("claude-code") }, confirmPollMs: 60_000 })
      .setRuntime({ seatRef: SEAT, runtime: "claude-code", accountHome: targetHome, reason: "Select account", confirmTimeoutMs: 3_600_000, onWaitingForPerson: waiting });
    expect(askId).not.toBeNull();
    expect(waiting).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, code: "runtime_switch_failed", committed: false });
    expect((result as { message: string }).message).toContain(`Its permission question (${askId}), a task for lead@seat-rig, was still open when the switch stopped, so it's withdrawn.`);
    expect(clock - started).toBeLessThan(3_600_000 + 180_000);
    expect(queueRepo.getById(askId!)?.state).toBe("canceled");
  });

  it("an explicit permission mode on a Claude account move still replaces the seat's own choice", async () => {
    const targetHome = path.join(home, "claude-api-2"); fs.mkdirSync(targetHome);
    db.prepare("UPDATE nodes SET runtime = 'claude-code', claude_token_ref = NULL, codex_config_profile = NULL WHERE id = ?").run(nodeId);
    new NativePermissionStore(db).write(nodeId, { runtime: "claude-code", mode: "manual" }, "the person", "chose Manual");
    expect(await service({ runtimeAdapters: { "claude-code": adapter("claude-code") } }).setRuntime({
      seatRef: SEAT, runtime: "claude-code", accountHome: targetHome, permissionMode: "acceptEdits", reason: "Select account", dryRun: true,
    })).toMatchObject({ ok: true, permission: { mode: "acceptEdits", source: "explicit" } });
  });

  it("an explicit inherit on a Claude account move takes member and rig policy and clears the seat's own choice", async () => {
    const targetHome = path.join(home, "claude-api-2"); fs.mkdirSync(targetHome);
    db.prepare("UPDATE nodes SET runtime = 'claude-code', claude_token_ref = NULL, codex_config_profile = NULL WHERE id = ?").run(nodeId);
    new NativePermissionStore(db).write(nodeId, { runtime: "claude-code", mode: "manual" }, "the person", "chose Manual");
    const claude = adapter("claude-code");
    const svc = service({ runtimeAdapters: { "claude-code": claude } });
    const move = { seatRef: SEAT, runtime: "claude-code", accountHome: targetHome, permissionMode: "inherit", reason: "Select account" } as const;
    const preview = await svc.setRuntime({ ...move, dryRun: true });
    expect(preview).toMatchObject({ ok: true, permission: { mode: "inherit", source: "member_or_rig_policy" } });
    expect((preview as { dropped?: Array<{ setting: string; value: string }> }).dropped).toEqual(
      expect.arrayContaining([{ setting: "native permission choice", value: "claude-code:manual" }]));
    successorConfirms(svc);
    expect(await svc.setRuntime(move)).toMatchObject({ ok: true, changed: true });
    expect(vi.mocked(claude.launchHarness).mock.calls[0]![0].permissionMode).not.toBe("manual");
    expect(new NativePermissionStore(db).read(nodeId)).toBeNull();
  });

  it.each([undefined, "none"] as const)("carries retained Claude rules and MCP selection (%s) into the target successor", async claudeMcp => {
    const rules = { allow: ["Read(./work/**)"], deny: ["Read(./private/**)"] };
    db.prepare("UPDATE nodes SET claude_permissions_json=? WHERE id=?").run(JSON.stringify(rules), nodeId);
    const claudeAutoMode = { soft_deny: ["$defaults", "Never push to main"] };
    db.prepare("UPDATE nodes SET claude_auto_mode_json=? WHERE id=?").run(JSON.stringify(claudeAutoMode), nodeId);
    const claudeDeniedMcpServers = ["claude.ai Gmail", "github"];
    db.prepare("UPDATE nodes SET claude_denied_mcp_servers_json=? WHERE id=?").run(JSON.stringify(claudeDeniedMcpServers), nodeId);
    rigRepo.setNodeClaudeMcp(nodeId, claudeMcp ?? null);
    new NativePermissionStore(db).write(nodeId, { runtime: "codex", mode: "floor" }, "operator", "earlier Codex choice");
    const claude = adapter("claude-code");
    const svc = service({ runtimeAdapters: { codex: adapter("codex"), "claude-code": claude } });
    successorConfirms(svc);
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", permissionMode: "acceptEdits", reason: "switch with retained rules" }))
      .toMatchObject({ ok: true, to: "claude-code" });
    expect(claude.launchHarness).toHaveBeenCalledWith(expect.objectContaining({
      claudePermissions: rules, claudeAutoMode, claudeDeniedMcpServers, permissionMode: "acceptEdits", claudeMcp,
    }), expect.objectContaining({ name: SEAT }));
  });

  it("a Codex account move keeps the seat's model, effort and Codex profile, says they're kept, and clears nothing", async () => {
    const accountHome = path.join(home, "api-account"); fs.mkdirSync(accountHome);
    db.prepare("UPDATE nodes SET effort_choice = 'xhigh' WHERE id = ?").run(nodeId);
    const target = adapter("codex");
    const svc = service({ runtimeAdapters: { codex: target } });
    const move = { seatRef: SEAT, runtime: "codex", accountHome, reason: "Use API budget" } as const;
    const preview = await svc.setRuntime({ ...move, dryRun: true });
    expect(preview).toMatchObject({ ok: true, settings: { model: { value: "gpt-5.5", source: "kept" }, effort: { value: "xhigh", source: "kept" },
      codexConfigProfile: { value: "fast", source: "kept" } } });
    expect((preview as { dropped: unknown[] }).dropped).toEqual([]);
    expect((preview as { costs: string[] }).costs.join(" ")).toMatch(/account move within one runtime keeps the seat's model/);
    successorConfirms(svc);
    expect(await svc.setRuntime(move)).toMatchObject({ ok: true, recoveryPending: false });
    expect(vi.mocked(target.launchHarness).mock.calls[0]![0]).toMatchObject({ model: "gpt-5.5", effort: "xhigh", codexConfigProfile: "fast" });
    expect(nodeRow()).toMatchObject({ model: "gpt-5.5", effort: "high", effort_choice: "xhigh", codex_config_profile: "fast" });
  });

  it("a Claude account move keeps the seat's model, effort choice and advisor", async () => {
    const targetHome = path.join(home, "claude-api-2"); fs.mkdirSync(targetHome);
    db.prepare(`UPDATE nodes SET runtime = 'claude-code', model = 'claude-sonnet-5-5', effort = 'medium', effort_choice = 'high',
      advisor = 'claude-opus-5-5', claude_token_ref = NULL, codex_config_profile = NULL WHERE id = ?`).run(nodeId);
    const claude = adapter("claude-code");
    const svc = service({ runtimeAdapters: { "claude-code": claude } });
    const move = { seatRef: SEAT, runtime: "claude-code", accountHome: targetHome, reason: "Select account" } as const;
    const preview = await svc.setRuntime({ ...move, dryRun: true });
    expect(preview).toMatchObject({ ok: true, settings: { model: { value: "claude-sonnet-5-5", source: "kept" },
      effort: { value: "high", source: "kept" }, advisor: { value: "claude-opus-5-5", source: "kept" } } });
    expect((preview as { dropped: unknown[] }).dropped).toEqual([]);
    successorConfirms(svc);
    expect(await svc.setRuntime(move)).toMatchObject({ ok: true, recoveryPending: false });
    expect(vi.mocked(claude.launchHarness).mock.calls[0]![0]).toMatchObject({ model: "claude-sonnet-5-5", effort: "high", advisor: "claude-opus-5-5" });
    expect(nodeRow()).toMatchObject({ runtime: "claude-code", model: "claude-sonnet-5-5", effort: "medium", effort_choice: "high", advisor: "claude-opus-5-5" });
  });

  it.each([["the seat's own model", "claude-sonnet-5-5"], ["another model", "claude-haiku-5-5"]])(
    "a Claude account move given %s says the model is as given and doesn't also list it as cleared", async (_, model) => {
      const targetHome = path.join(home, "claude-api-2"); fs.mkdirSync(targetHome);
      db.prepare(`UPDATE nodes SET runtime = 'claude-code', model = 'claude-sonnet-5-5', effort = 'medium', effort_choice = 'high',
        claude_token_ref = NULL, codex_config_profile = NULL WHERE id = ?`).run(nodeId);
      const svc = service({ runtimeAdapters: { "claude-code": adapter("claude-code") } });
      const move = { seatRef: SEAT, runtime: "claude-code", accountHome: targetHome, model, reason: "Select account" } as const;
      const preview = await svc.setRuntime({ ...move, dryRun: true });
      expect(preview).toMatchObject({ ok: true, settings: { model: { value: model, source: "explicit" }, effort: { value: "high", source: "kept" } } });
      expect((preview as { dropped: unknown[] }).dropped).toEqual([]);
      successorConfirms(svc);
      expect(await svc.setRuntime(move)).toMatchObject({ ok: true });
      expect(nodeRow()).toMatchObject({ model, effort: "medium", effort_choice: "high" });
    });

  /** A Claude seat with no effort of its own, whose agent spec declares `high`, and an account move for it. */
  const claudeSpecEffortSeat = () => {
    const targetHome = path.join(home, "claude-api-2"); fs.mkdirSync(targetHome);
    const project = path.join(home, "project"), agentDir = path.join(home, "agents", "impl");
    fs.mkdirSync(project, { recursive: true }); fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, "agent.yaml"), `name: impl\nversion: "1.0.0"\ndefaults:\n  effort: high\nprofiles:\n  default:\n    uses:\n      skills: []\n`);
    db.prepare(`UPDATE nodes SET runtime = 'claude-code', model = 'claude-sonnet-5-5', effort = NULL, effort_choice = NULL, claude_token_ref = NULL,
      codex_config_profile = NULL, cwd = ?, agent_ref = ?, profile = 'default', resolved_spec_name = 'impl' WHERE id = ?`).run(project, `path:${agentDir}`, nodeId);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'claude-code')").run(nodeId);
    const claude = adapter("claude-code");
    return { claude, svc: service({ runtimeAdapters: { "claude-code": claude } }),
      move: { seatRef: SEAT, runtime: "claude-code", accountHome: targetHome, reason: "Select account" } as const };
  };

  /** The successor confirms after a `rig seat set-effort` made while the switch waited for it. */
  const choiceMadeWhileConfirming = (svc: SeatRuntimeSwitchService, choice: string) => {
    successorConfirms(svc);
    const confirm = onSleep;
    onSleep = () => { if (openSwitch()?.phase === "preparing") rigRepo.setNodeEffortChoice(nodeId, choice); return confirm?.(); };
  };

  it("a Claude account move with no effort of the seat's own saves the effort the plan took from its agent spec", async () => {
    const { claude, svc, move } = claudeSpecEffortSeat();
    const preview = await svc.setRuntime({ ...move, dryRun: true });
    expect(preview).toMatchObject({ ok: true, settings: { model: { value: "claude-sonnet-5-5", source: "kept" }, effort: { value: "high", source: "agent_spec" } } });
    successorConfirms(svc);
    expect(await svc.setRuntime(move)).toMatchObject({ ok: true, recoveryPending: false });
    expect(vi.mocked(claude.launchHarness).mock.calls[0]![0]).toMatchObject({ effort: "high" });
    expect(nodeRow()).toMatchObject({ effort: "high", effort_choice: null });
    // What the seat's next handover or restore launches with.
    expect(readSeatEffort(db, nodeId)?.effective).toBe("high");
  });

  // A move records where its successor's projection put the seat's managed blocks, as a start does, never the predecessor's
  // pin: the rig's file is recorded as null (follow the setting) while the setting still names it.
  it.each([
    ["the rig's file, which the setting still names: null", null, null],
    ["the rig's file, after the setting moved while the successor confirmed: that file", "CLAUDE.local.md", "CLAUDE.md"],
  ] as const)("a Claude move records the successor's guidance file, not the predecessor's pin: %s", async (_label, settingDuringConfirm, recordedName) => {
    const { svc, move } = claudeSpecEffortSeat();
    const project = (db.prepare("SELECT cwd FROM nodes WHERE id = ?").get(nodeId) as { cwd: string }).cwd;
    const rigId = (db.prepare("SELECT rig_id FROM nodes WHERE id = ?").get(nodeId) as { rig_id: string }).rig_id;
    db.prepare("UPDATE node_startup_context SET guidance_file = ? WHERE node_id = ?").run(path.join(project, "CLAUDE.local.md"), nodeId);
    successorConfirms(svc);
    if (settingDuringConfirm) {
      const confirm = onSleep;
      onSleep = () => { if (openSwitch()?.phase === "preparing") rigRepo.setRigClaudeManagedBlockFile(rigId, settingDuringConfirm); return confirm?.(); };
    }
    expect(await svc.setRuntime(move)).toMatchObject({ ok: true, recoveryPending: false });
    expect((db.prepare("SELECT guidance_file FROM node_startup_context WHERE node_id = ?").get(nodeId) as { guidance_file: string | null }).guidance_file)
      .toBe(recordedName ? path.join(project, recordedName) : null);
  });

  it("a Claude account move keeps an effort choice made while the successor confirms, beside the spec's effort", async () => {
    const { svc, move } = claudeSpecEffortSeat();
    choiceMadeWhileConfirming(svc, "max");
    expect(await svc.setRuntime(move)).toMatchObject({ ok: true, recoveryPending: false });
    expect(nodeRow()).toMatchObject({ effort: "high", effort_choice: "max" });
    expect(readSeatEffort(db, nodeId)?.effective).toBe("max");
  });

  it("a Pi account move keeps an effort choice made while the successor confirms", async () => {
    db.prepare("UPDATE nodes SET runtime = 'pi', model = 'mistral/devstral', effort = NULL, effort_choice = NULL, codex_config_profile = NULL WHERE id = ?").run(nodeId);
    const base = path.join(home, "state", "pi");
    fs.mkdirSync(piSeatPaths(base, SEAT).agentDir, { recursive: true });
    const accountHome = path.join(home, "account"); fs.mkdirSync(accountHome);
    fs.writeFileSync(path.join(accountHome, "auth.json"), "selected-login");
    const target = adapter("pi");
    vi.mocked(target.launchHarness).mockImplementation(async binding => {
      const successor = piSeatPaths(piAccountSwitchStateRoot(base, binding.launchGeneration!), SEAT);
      fs.mkdirSync(successor.sessionsDir, { recursive: true });
      const token = path.join(successor.sessionsDir, "conversation.jsonl");
      fs.writeFileSync(token, "{}");
      fs.writeFileSync(successor.runnerStatePath, JSON.stringify({ ready: true, sessionFile: token, launchId: "successor", updatedAt: "now" }));
      return { ok: true, resumeType: "pi_session_file", resumeToken: token };
    });
    const svc = service({ runtimeAdapters: { pi: target } });
    choiceMadeWhileConfirming(svc, "max");
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: "pi", accountHome, reason: "Change budget" }))
      .toMatchObject({ ok: true, changed: true, recoveryPending: false });
    expect(nodeRow()).toMatchObject({ runtime: "pi", effort: null, effort_choice: "max" });
    expect(readSeatEffort(db, nodeId)?.effective).toBe("max");
  });

  it("refuses unreadable target rules while keeping sends to the current occupant available", async () => {
    db.prepare("UPDATE nodes SET claude_permissions_json = 'broken' WHERE id = ?").run(nodeId);
    const svc = service();
    await expect(svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "switch to Claude" }))
      .resolves.toMatchObject({ ok: false, committed: false, message: expect.stringContaining("Repair the rules") });
    expect(openSwitch()).toBeUndefined();
    expect(fakeTmux.createSession).not.toHaveBeenCalled();
    expect(nodeRow().runtime).toBe("codex");
    expect(sessionRegistry.currentOccupantTenure(nodeId)!.generationUuid).toBe(predecessorGeneration);

    const transport = { resolveSessions: vi.fn(async () => ({ ok: true, sessions: [{ sessionName: SEAT }] })),
      send: vi.fn(async () => ({ ok: true, sent: true })) };
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("db" as never, db as never);
      c.set("sessionTransport" as never, transport as never);
      await next();
    });
    app.route("/api/transport", transportRoutes());
    const response = await app.request("/api/transport/send", { method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "operator@kernel" },
      body: JSON.stringify({ session: SEAT, text: "please continue" }) });
    expect(await response.json()).toMatchObject({ ok: true, sent: true });
    expect(transport.send).toHaveBeenCalledTimes(1);

    db.prepare("UPDATE nodes SET claude_permissions_json = NULL WHERE id = ?").run(nodeId);
    successorConfirms(svc);
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "retry after repairing rules" }))
      .toMatchObject({ ok: true, to: "claude-code" });
  });

  it("the handover asks the successor to confirm, carries the seat's open work, and tells it not to act as the seat yet", async () => {
    await queueRepo.create({ sourceSession: "orch-lead@seat-rig", destinationSession: SEAT, body: "review #1" });
    const svc = service();
    successorConfirms(svc);
    await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "better fit" });
    const handover = typed.find((t) => t.target.startsWith("openrig-switch-"))!.text;
    expect(handover).toMatch(/don't act as the seat/);
    expect(handover).toMatch(/predecessor screen tail/);
    expect(handover).toMatch(/The seat's open queue work \(1 rows/);
    expect(handover).toMatch(new RegExp(`rig seat set-runtime dev-impl@seat-rig --confirm ${openSwitch()!.id} --note`));
  });

  it("waits for the departing process recap before preparing a runtime-switch packet", async () => {
    const svc = service({ predecessorRecapResolver: async () => {
      await Promise.resolve();
      return { recap: [{ role: "assistant", content: "verified departing record" }], recordPath: "/fixture/departing.jsonl" };
    } });
    successorConfirms(svc);
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "better fit" })).toMatchObject({ ok: true });
    const packet = typed.find(t => t.target.startsWith("openrig-switch-"))!.text;
    expect(packet).toContain("verified departing record");
    expect(packet).toContain("/fixture/departing.jsonl");
  });

  it("resolves the authored recap from the bound session folder when the logical ID is dotted (#2579)", async () => {
    const { resolveAuthoredRecapPointer } = await import("../src/domain/context-packs/seat-recap-store.js");
    const topologyRoot = path.join(home, "topology");
    const seatDir = path.join(topologyRoot, "rigs", "seat-rig", "seats", "dev-impl");
    fs.mkdirSync(seatDir, { recursive: true });
    fs.writeFileSync(path.join(seatDir, "RECAP.md"), "# Current position\n");
    const authoredRecapResolver = vi.fn((seatRef: string) => resolveAuthoredRecapPointer(seatRef, topologyRoot));
    const svc = service({ authoredRecapResolver });
    successorConfirms(svc);

    await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "better fit" });

    const handover = typed.find((t) => t.target.startsWith("openrig-switch-"))!.text;
    expect(authoredRecapResolver).toHaveBeenCalledWith(SEAT);
    expect(handover).toContain("--- Authored seat recap: seat:RECAP.md ---");
    expect(handover).not.toContain("no RECAP.md on the seat tree");
  });

  // #2456: a guidance block the preparation kept is named in the successor's first turn as well as the switch's result, as a
  // start tells its seat and a handover its packet.
  it.each([true, false])("the handover names a guidance block the preparation kept (kept: %s), as the result does (#2456)", async (kept) => {
    const note = "guidance_block_edited: /project/CLAUDE.md: culture.md was edited by hand since OpenRig wrote it, so it wasn't refreshed from /spec/culture.md";
    const claude = adapter("claude-code");
    vi.mocked(claude.deliverStartup).mockResolvedValue({ delivered: 0, failed: [], ...(kept ? { warnings: [note] } : {}) } as never);
    const svc = service({ runtimeAdapters: { codex: adapter("codex"), "claude-code": claude } });
    successorConfirms(svc);
    const result = await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "better fit" });
    const handover = typed.find((t) => t.target.startsWith("openrig-switch-"))!.text;
    if (kept) {
      expect(result).toMatchObject({ ok: true, warnings: expect.arrayContaining([note]) });
      expect(handover).toContain(`OpenRig guidance note: ${note}.`);
    } else {
      expect(result).toMatchObject({ ok: true });
      expect(handover).not.toContain("OpenRig guidance note");
    }
  });

  it("a Claude Code seat moves to Codex, with an explicit Codex profile", async () => {
    db.prepare("UPDATE nodes SET runtime = 'claude-code', codex_config_profile = NULL, advisor = 'opus' WHERE id = ?").run(nodeId);
    rigRepo.setNodeClaudeMcp(nodeId, "none");
    const codex = adapter("codex"), svc = service({ runtimeAdapters: { codex, "claude-code": adapter("claude-code") } });
    successorConfirms(svc);
    const result = await svc.setRuntime({ seatRef: SEAT, runtime: "codex", reason: "Claude usage limit", codexConfigProfile: "deep" });
    expect(result).toMatchObject({ ok: true, changed: true, from: "claude-code", to: "codex",
      settings: { codexConfigProfile: { value: "deep", source: "explicit" }, advisor: { value: null } } });
    expect(nodeRow()).toMatchObject({ runtime: "codex", codex_config_profile: "deep", advisor: null });
    expect(codex.launchHarness).toHaveBeenCalledWith(expect.objectContaining({ claudeMcp: undefined }), expect.anything());
    expect(db.prepare("SELECT claude_mcp FROM nodes WHERE id=?").get(nodeId)).toEqual({ claude_mcp: "none" });
  });

  describe("a retained Codex envelope on the way back to Codex", () => {
    // A narrow envelope kept while the seat ran Claude, under a policy that would bypass approvals and the sandbox.
    const envelope = { sandbox: "read-only", approval: "on-request" };
    const storedEnvelope = () => (db.prepare("SELECT codex_permissions_json j FROM nodes WHERE id = ?").get(nodeId) as { j: string | null }).j;
    let codex: RuntimeAdapter;
    beforeEach(() => {
      db.prepare(`UPDATE nodes SET runtime = 'claude-code', codex_config_profile = NULL, codex_permissions_json = ?,
        permission_policy = 'builtin:yolo', policy_origin = 'builtin', policy_launch_posture = 'full_bypass' WHERE id = ?`).run(JSON.stringify(envelope), nodeId);
      codex = adapter("codex");
    });

    it("inherit: the Codex successor launches with the envelope, not the policy's posture alone, and the seat keeps it", async () => {
      const svc = service({ runtimeAdapters: { codex, "claude-code": adapter("claude-code") } });
      successorConfirms(svc);
      expect(await svc.setRuntime({ seatRef: SEAT, runtime: "codex", reason: "back to Codex" })).toMatchObject({ ok: true, to: "codex" });
      // The staged successor's own binding carries the envelope, which the Codex adapter emits in place of the posture.
      expect(codex.launchHarness).toHaveBeenCalledWith(expect.objectContaining({ codexPermissions: envelope }), expect.objectContaining({ name: SEAT }));
      expect(JSON.parse(storedEnvelope()!)).toEqual(envelope);
    });

    it("an explicit target mode replaces it: the successor launches with the mode, and the commit clears the envelope and says so", async () => {
      const svc = service({ runtimeAdapters: { codex, "claude-code": adapter("claude-code") } });
      const plan = await svc.setRuntime({ seatRef: SEAT, runtime: "codex", permissionMode: "floor", reason: "preview", dryRun: true });
      expect(plan).toMatchObject({ ok: true, permission: { mode: "floor", source: "explicit" } });
      expect((plan as { dropped: unknown[] }).dropped).toContainEqual({ setting: "codex permission envelope", value: JSON.stringify(envelope) });
      expect(JSON.parse(storedEnvelope()!)).toEqual(envelope);
      successorConfirms(svc);
      expect(await svc.setRuntime({ seatRef: SEAT, runtime: "codex", permissionMode: "floor", reason: "back to Codex at the floor" }))
        .toMatchObject({ ok: true, to: "codex", permission: { mode: "floor", source: "explicit" } });
      expect(codex.launchHarness).toHaveBeenCalledWith(expect.objectContaining({ launchPosture: "floor" }), expect.objectContaining({ name: SEAT }));
      expect((codex.launchHarness as ReturnType<typeof vi.fn>).mock.calls[0]![0].codexPermissions).toBeUndefined();
      expect(storedEnvelope()).toBeNull();
      expect(new NativePermissionStore(db).read(nodeId)).toMatchObject({ runtime: "codex", mode: "floor" });
      const event = db.prepare("SELECT payload FROM events WHERE type = 'seat.runtime_changed'").get() as { payload: string };
      expect(JSON.parse(event.payload)).toMatchObject({ permissionSelection: "floor", replaced: { codexPermissions: envelope } });
    });

    it("a read error while clearing the envelope rolls the whole commit back, so no mode is recorded beside the envelope", async () => {
      const svc = service({ runtimeAdapters: { codex, "claude-code": adapter("claude-code") } });
      const prepare = db.prepare.bind(db);
      let failClearingRead = false;
      vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
        if (failClearingRead && sql === "SELECT codex_permissions_json FROM nodes WHERE id = ?") throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
        return prepare(sql);
      }) as typeof db.prepare);
      // The successor confirms, and the commit's read of the envelope then fails.
      onSleep = () => {
        const row = openSwitch();
        if (row?.phase !== "preparing" || !handoverTyped()) return;
        failClearingRead = true;
        svc.confirm({ seatRef: SEAT, switchId: row.id, note: "ready", actorSession: SEAT, generation: row.successor_generation });
      };
      const result = await svc.setRuntime({ seatRef: SEAT, runtime: "codex", permissionMode: "floor", reason: "back to Codex at the floor" });
      failClearingRead = false;
      expect(result).toMatchObject({ ok: false, code: "runtime_switch_failed", committed: false, message: expect.stringContaining("disk I/O error") });
      expect(JSON.parse(storedEnvelope()!)).toEqual(envelope);
      expect(new NativePermissionStore(db).read(nodeId)).toBeNull();
      expect(nodeRow().runtime).toBe("claude-code");
      expect(sessionRegistry.getBindingForNode(nodeId)).toMatchObject({ tmuxPane: "%0" });
    });

    it("a switch that doesn't commit leaves the envelope and the seat's permission choice as they were", async () => {
      const result = await service({ runtimeAdapters: { codex, "claude-code": adapter("claude-code") } })
        .setRuntime({ seatRef: SEAT, runtime: "codex", permissionMode: "floor", reason: "limit", confirmTimeoutMs: 10_000 });
      expect(result).toMatchObject({ ok: false, code: "runtime_switch_failed", committed: false });
      expect(JSON.parse(storedEnvelope()!)).toEqual(envelope);
      expect(new NativePermissionStore(db).read(nodeId)).toBeNull();
      expect(nodeRow().runtime).toBe("claude-code");
    });
  });

  it("abandons only the staged run grant while the live predecessor keeps its authority", async () => {
    db.prepare("UPDATE nodes SET runtime = 'pi' WHERE id = ?").run(nodeId);
    const grants = new ActivityGrantStore(db);
    const old = grants.issue({ nodeId, generation: predecessorGeneration, issuedBy: "launch", run: { runId: "predecessor",
      binding: { runtime: "pi", runner: 0, pane: "%0", panePid: 100 } } });
    expect(grants.activate(old.grantId)).toBe(true);
    let stagedId = "";
    const target = adapter("pi");
    vi.mocked(target.launchHarness).mockImplementation(async binding => {
      const staged = grants.issue({ nodeId, generation: binding.launchGeneration!, issuedBy: "launch", run: { runId: "staged",
        binding: { runtime: "pi", runner: 0, pane: binding.tmuxPane!, panePid: 200 } } });
      stagedId = staged.grantId;
      return { ok: true, activityGrantId: stagedId };
    });
    const accountHome = path.join(home, "next-account"); fs.mkdirSync(accountHome);
    fs.writeFileSync(path.join(accountHome, "auth.json"), "selected-login");
    const result = await service({ runtimeAdapters: { pi: target } }).setRuntime({ seatRef: SEAT, runtime: "pi", accountHome,
      reason: "change account", confirmTimeoutMs: 1_000 });
    expect(result).toMatchObject({ ok: false, committed: false });
    expect(stagedId).not.toBe("");
    expect(grants.standing(stagedId)).toBe("revoked");
    expect(grants.standing(old.grantId)).toBe("current");
  });

  it("a community harness target is staged through its installed preset's adapter", async () => {
    // A preset installed on this daemon defines `cursor`; the switch must reach it even though no seat has run it yet.
    const community = { ...adapter("cursor"), runtime: "cursor" } as unknown as RuntimeAdapter;
    const builtIns = { codex: adapter("codex"), "claude-code": adapter("claude-code"), pi: adapter("pi") };
    const withResolver = withCommunityHarnessResolver(builtIns as Record<string, RuntimeAdapter>, {
      tmux: fakeTmux as unknown as TmuxAdapter,
      presetsDir: () => presetsDir,
    });
    // The resolver only knows presets it can load, so a real one goes on disk for this case.
    fs.mkdirSync(presetsDir, { recursive: true });
    fs.writeFileSync(path.join(presetsDir, "cursor.yaml"),
      "format: 1\nname: cursor\ncommand: node C:/fixture/cursor.mjs\nmaintainer: test\nlaunch_result: true\n", "utf8");

    const result = await service({ runtimeAdapters: withResolver }).setRuntime({ seatRef: SEAT, runtime: "cursor", reason: "limit", dryRun: true });
    expect(result).toMatchObject({ ok: true, dryRun: true, changed: true, from: "codex", to: "cursor" });
    expect(community.runtime).toBe("cursor");
  });

  it.each([
    ["community:cursor-token", "community:other"],
    ["community:cursor bad", "community:cursor"],
  ])("does not record an unusable community conversation (%s, %s)", async (token, type) => {
    const community = { ...adapter("cursor"), runtime: "cursor",
      launchHarness: vi.fn(async () => ({ ok: true, resumeToken: token, resumeType: type })) } as unknown as RuntimeAdapter;
    fs.mkdirSync(presetsDir, { recursive: true });
    fs.writeFileSync(path.join(presetsDir, "cursor.yaml"),
      "format: 1\nname: cursor\ncommand: node C:/fixture/cursor.mjs\nmaintainer: test\nlaunch_result: true\nresume: true\n", "utf8");
    const svc = service({ runtimeAdapters: { codex: adapter("codex"), cursor: community } });
    successorConfirms(svc);
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: "cursor", reason: "Check reported identity" })).toMatchObject({ ok: true, changed: true });
    expect(db.prepare("SELECT resume_type, resume_token FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(nodeId))
      .toMatchObject({ resume_type: null, resume_token: null });
  });

  it.each([false, true])("uses the rig's recorded source root before the project cwd (install root=%s)", async installed => {
    const sourceRoot = path.join(home, "source-rig"), project = path.join(home, "project");
    for (const [root, model] of [[sourceRoot, "source-model"], [project, "project-model"]]) {
      fs.mkdirSync(path.join(root!, "agents", "impl"), { recursive: true });
      fs.writeFileSync(path.join(root!, "rig.yaml"), "version: \"0.2\"\nname: seat-rig\npods: []\n");
      fs.writeFileSync(path.join(root!, "agents", "impl", "agent.yaml"),
        `name: impl\nversion: "1.0.0"\ndefaults:\n  runtime: claude-code\n  model: ${model}\nprofiles:\n  default:\n    uses:\n      skills: []\n`);
    }
    const rigId = (db.prepare("SELECT rig_id FROM nodes WHERE id = ?").get(nodeId) as { rig_id: string }).rig_id;
    rigRepo.setRigStartupLayers(rigId, { root: installed ? project : sourceRoot });
    db.prepare("UPDATE rigs SET install_root = ? WHERE id = ?").run(installed ? sourceRoot : null, rigId);
    db.prepare("UPDATE nodes SET cwd = ?, agent_ref = 'local:agents/impl', profile = 'default', resolved_spec_name = 'impl' WHERE id = ?").run(project, nodeId);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'codex')").run(nodeId);
    const result = await service().setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Read original rig", dryRun: true });
    expect(result).toMatchObject({ ok: true, dryRun: true, settings: { model: { value: "source-model", source: "agent_spec" } } });
  });

  it("a pi-rpc staged hook keeps the launcher's community session-file resume at commit", async () => {
    fs.mkdirSync(presetsDir, { recursive: true });
    fs.writeFileSync(path.join(presetsDir, "senpi.yaml"),
      "format: 1\nname: senpi\ncommand: node /fixture/senpi.mjs\nmaintainer: test\nprotocol: pi-rpc\nresume: true\n");
    const nativeId = "11111111-2222-4333-8444-555555555555";
    const sessionFile = path.join(home, "native-session.jsonl");
    fs.writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id: nativeId })}\n`);
    const community = { ...adapter("senpi"), runtime: "senpi",
      launchHarness: vi.fn(async () => ({ ok: true, resumeToken: sessionFile, resumeType: "community:senpi" })) } as unknown as RuntimeAdapter;
    const svc = service({ runtimeAdapters: { codex: adapter("codex"), senpi: community } });
    const hooks = new Hono();
    hooks.use("*", async (c, next) => {
      c.set("agentActivityStore" as never, new AgentActivityStore({ db, eventBus }) as never);
      c.set("activityHookToken" as never, "fixture" as never);
      c.set("sessionRegistry" as never, sessionRegistry as never);
      c.set("eventBus" as never, eventBus as never);
      await next();
    });
    hooks.route("/api/activity", activityRoutes);
    onSleep = async () => {
      const row = openSwitch();
      if (row?.phase !== "preparing" || !handoverTyped()) return;
      // PiRunner's real session_identity payload names the preset and keeps native id and file separate.
      const response = await hooks.request("/api/activity/hooks", { method: "POST",
        headers: { "content-type": "application/json", "x-openrig-activity-token": "fixture" },
        body: JSON.stringify({ eventFamily: "session_identity", hookEvent: "SessionStart", sessionName: SEAT,
          nodeId, runtime: "senpi", generation: row.successor_generation, sessionId: nativeId, sessionFile }) });
      expect(await response.json()).toMatchObject({ ok: true, ignored: "staged_successor", tokenPersisted: false });
      expect(db.prepare("SELECT successor_resume_type, successor_resume_token FROM seat_runtime_switches WHERE id = ?").get(row.id))
        .toMatchObject({ successor_resume_type: "senpi", successor_resume_token: nativeId });
      svc.confirm({ seatRef: SEAT, switchId: row.id, note: "Ready", actorSession: SEAT, generation: row.successor_generation });
    };
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: "senpi", reason: "Resume the native conversation" }))
      .toMatchObject({ ok: true, changed: true, from: "codex", to: "senpi" });
    expect(db.prepare("SELECT agent_app, resume_type, resume_token FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(nodeId))
      .toMatchObject({ agent_app: "senpi", resume_type: "community:senpi", resume_token: sessionFile });
  });

  it("#4551: a launch result written after the launch wait but before the confirmation is in the committed snapshot", async () => {
    const saved = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = home;
    try {
      fs.mkdirSync(presetsDir, { recursive: true });
      fs.writeFileSync(path.join(presetsDir, "cursor.yaml"),
        "format: 1\nname: cursor\ncommand: node C:/fixture/cursor.mjs\nmaintainer: test\nlaunch_result: true\nresume: true\n", "utf8");
      const attempt = newLaunchAttempt(SEAT);
      const community = { ...adapter("cursor"), runtime: "cursor",
        launchHarness: vi.fn(async () => ({ ok: true, launchResultFile: attempt.file })) } as unknown as RuntimeAdapter;
      const svc = service({ runtimeAdapters: { codex: adapter("codex"), cursor: community } });
      onSleep = () => {
        const row = openSwitch();
        if (row?.phase !== "preparing" || !handoverTyped()) return;
        // The launcher names its conversation at its first prompt, the handover.
        fs.writeFileSync(attempt.file, JSON.stringify({ format: 1, attempt: attempt.attempt, harness: "cursor", nativeRef: "chat-late", producer: "cursor 1.0" }));
        svc.confirm({ seatRef: SEAT, switchId: row.id, note: "Ready", actorSession: SEAT, generation: row.successor_generation });
      };
      expect(await svc.setRuntime({ seatRef: SEAT, runtime: "cursor", reason: "Move to the harness" })).toMatchObject({ ok: true, changed: true });
      expect(db.prepare("SELECT resume_type, resume_token, resume_provenance FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(nodeId))
        .toEqual({ resume_type: "community:cursor", resume_token: "chat-late", resume_provenance: "launcher" });
      const rigId = (db.prepare("SELECT rig_id FROM nodes WHERE id = ?").get(nodeId) as { rig_id: string }).rig_id;
      const snapshot = new SnapshotRepository(db).findLatestRestoreUsable(rigId);
      expect(snapshot?.kind).toBe("runtime-switch");
      expect(snapshot?.data.sessions.filter(row => row.nodeId === nodeId).at(-1))
        .toMatchObject({ resumeType: "community:cursor", resumeToken: "chat-late" });
    } finally {
      if (saved === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = saved;
    }
  });

  it("#4719: a first_input harness gets the handover at launch, and nothing is typed into its starting screen", async () => {
    fs.mkdirSync(presetsDir, { recursive: true });
    fs.writeFileSync(path.join(presetsDir, "cursor.yaml"),
      "format: 1\nname: cursor\ncommand: node /fixture/cursor.mjs\nmaintainer: test\nfirst_input: true\n", "utf8");
    const community = new CommunityHarnessRuntimeAdapter("cursor", { tmux: fakeTmux as unknown as TmuxAdapter, presetsDir: () => presetsDir });
    let given: string | undefined;
    const launch = vi.spyOn(community, "launchHarness").mockImplementation(async (_binding, opts) => {
      given = opts.firstInputText;
      return { ok: true, ...(given !== undefined ? { firstInput: { path: path.join(home, "first-input.txt"), sha256: "x", bytes: given.length, submission: "unconfirmed" as const } } : {}) };
    });
    vi.spyOn(community, "checkReady").mockImplementation(checkReady);
    const svc = service({ runtimeAdapters: { codex: adapter("codex"), cursor: community } });
    onSleep = () => {
      const row = openSwitch();
      if (row?.phase !== "preparing" || !given?.includes(`--confirm ${row.id}`)) return;
      svc.confirm({ seatRef: SEAT, switchId: row.id, note: "Ready", actorSession: SEAT, generation: row.successor_generation });
    };
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: "cursor", reason: "Move to the harness" }))
      .toMatchObject({ ok: true, changed: true, from: "codex", to: "cursor" });
    expect(launch).toHaveBeenCalledTimes(1);
    expect(given).toContain("staged for runtime switch");
    expect(typed.filter((t) => t.target.startsWith("openrig-switch-"))).toEqual([]);
  });

  it.each(["openrig-build-upgrade-1a2b3c4d", "launcher-native-ref-7"])("a switch to a community harness commits the harness and its conversation, and back is accepted (%s)", async nativeRef => {
    // The successor must carry the harness on its session and the preset's own conversation type, or a relaunch, a
    // restore, or a switch back can't resolve any of it. This exercises the commit, which nothing covered before.
    const builtIns = { codex: adapter("codex"), "claude-code": adapter("claude-code"), pi: adapter("pi") };
    const withResolver = withCommunityHarnessResolver(builtIns as Record<string, RuntimeAdapter>, {
      tmux: fakeTmux as unknown as TmuxAdapter, presetsDir: () => presetsDir });
    fs.mkdirSync(presetsDir, { recursive: true });
    fs.writeFileSync(path.join(presetsDir, "cursor.yaml"),
      "format: 1\nname: cursor\ncommand: node C:/fixture/cursor.mjs\nmaintainer: test\nlaunch_result: true\nresume: true\n", "utf8");
    // The harness's launcher reports its conversation as `community:cursor`, the type the built-in validator doesn't know.
    const community = { ...adapter("cursor"), runtime: "cursor",
      launchHarness: vi.fn(async () => ({ ok: true, resumeToken: nativeRef, resumeType: "community:cursor" })) } as unknown as RuntimeAdapter;

    const svc = service({ runtimeAdapters: { ...withResolver, cursor: community } });
    successorConfirms(svc);
    expect(await svc.setRuntime({ seatRef: SEAT, runtime: "cursor", reason: "Move to the harness" }))
      .toMatchObject({ ok: true, changed: true, from: "codex", to: "cursor" });

    const committed = db.prepare("SELECT agent_app, resume_type, resume_token FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
      .get(nodeId) as { agent_app: string | null; resume_type: string | null; resume_token: string | null };
    expect(committed.agent_app).toBe("cursor");
    expect(committed.resume_type).toBe("community:cursor");
    expect(committed.resume_token).toBe(nativeRef);

    // Back to a built-in is accepted now that the successor's selection names the harness, and its token is a built-in's.
    const back = { ...adapter("codex"), runtime: "codex",
      launchHarness: vi.fn(async () => ({ ok: true, resumeToken: "0198b1f0-0000-7000-8000-000000000001", resumeType: "codex_id" })) } as unknown as RuntimeAdapter;
    const svcBack = service({ runtimeAdapters: { ...withResolver, codex: back } });
    onSleep = () => {
      const open = openSwitch();
      if (open?.phase !== "preparing" || !handoverTyped()) return;
      svcBack.confirm({ seatRef: SEAT, switchId: open.id, note: "back to codex", actorSession: SEAT, generation: open.successor_generation });
    };
    const backResult = await svcBack.setRuntime({ seatRef: SEAT, runtime: "codex", reason: "Back to a built-in" });
    expect(backResult).toMatchObject({ ok: true, changed: true, from: "cursor", to: "codex" });
  });

  it("a community harness target with an unreadable preset is still refused before any successor starts", async () => {
    fs.mkdirSync(presetsDir, { recursive: true });
    fs.writeFileSync(path.join(presetsDir, "broken.yaml"), "format: 1\nname: broken\n", "utf8");
    const builtIns = { codex: adapter("codex"), "claude-code": adapter("claude-code"), pi: adapter("pi") };
    const withResolver = withCommunityHarnessResolver(builtIns as Record<string, RuntimeAdapter>, {
      tmux: fakeTmux as unknown as TmuxAdapter,
      presetsDir: () => presetsDir,
    });
    expect(await service({ runtimeAdapters: withResolver }).setRuntime({ seatRef: SEAT, runtime: "broken", reason: "x", dryRun: true }))
      .toMatchObject({ ok: false, code: "runtime_target_unavailable" });
  });

  it("#4047: a community seat can still switch when a newer session lost its harness selection", async () => {
    fs.mkdirSync(presetsDir, { recursive: true });
    fs.writeFileSync(path.join(presetsDir, "cursor.yaml"), "format: 1\nname: cursor\ncommand: node C:/fixture/cursor.mjs\nmaintainer: test\n", "utf8");
    db.prepare("UPDATE nodes SET runtime = 'cursor' WHERE id = ?").run(nodeId);
    const launched = (db.prepare("SELECT id FROM sessions WHERE node_id = ?").get(nodeId) as { id: string }).id;
    sessionRegistry.recordCommunityHarnessSelection(launched, "cursor");
    sessionRegistry.updateStatus(launched, "superseded");
    // A restore launch that couldn't tell the harness left a newer row, without the selection, as the seat's occupant.
    sessionRegistry.updateStatus(sessionRegistry.registerSession(nodeId, SEAT).id, "running");
    const builtIns = { codex: adapter("codex"), "claude-code": adapter("claude-code"), pi: adapter("pi") };
    const withResolver = withCommunityHarnessResolver(builtIns as Record<string, RuntimeAdapter>, {
      tmux: fakeTmux as unknown as TmuxAdapter, presetsDir: () => presetsDir });
    const result = await service({ runtimeAdapters: withResolver }).setRuntime({ seatRef: SEAT, runtime: "codex", reason: "Back to a built-in", dryRun: true });
    expect((result as { code?: string }).code, JSON.stringify(result)).toBeUndefined();
    expect(result).toMatchObject({ ok: true, dryRun: true, from: "cursor", to: "codex" });
  });

  it("without a confirmation in time nothing changes: the current occupant keeps the seat and its claim, and the staged successor is retired", async () => {
    const claimed = await queueRepo.create({ sourceSession: "orch-lead@seat-rig", destinationSession: SEAT, body: "review" });
    queueRepo.claim({ qitemId: claimed.qitemId, destinationSession: SEAT });
    const result = await service().setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "limit", confirmTimeoutMs: 10_000 });
    expect(result).toMatchObject({ ok: false, code: "runtime_switch_failed", committed: false });
    expect((result as { message: string }).message).toMatch(/didn't confirm the handover within 10 s, so it isn't shown able to carry on/);
    expect((result as { guidance: string }).guidance).toMatch(/dev-impl@seat-rig is unchanged on codex/);
    expect(nodeRow().runtime).toBe("codex");
    expect(sessionRegistry.getBindingForNode(nodeId)).toMatchObject({ tmuxPane: "%0" });
    expect(sessionRegistry.currentOccupantTenure(nodeId)!.generationUuid).toBe(predecessorGeneration);
    expect((db.prepare("SELECT claimed_by_generation_uuid g FROM queue_items WHERE qitem_id = ?").get(claimed.qitemId) as { g: string }).g).toBe(predecessorGeneration);
    expect(swaps).toEqual([]);
    expect([...panes.keys()]).toEqual([SEAT]);
    expect(openSwitch()).toMatchObject({ phase: "abandoned", committed_at: null });
  });

  it("a successor stuck at a login prompt stops the switch before the handover, and says so", async () => {
    checkReady.mockImplementation(async () => ({ ready: false, code: "login_required", reason: "Claude Code asks for a login" }));
    const result = await service().setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "limit" });
    expect(result).toMatchObject({ ok: false, code: "runtime_switch_failed", committed: false });
    expect((result as { message: string }).message).toMatch(/waiting at a login, trust or approval prompt/);
    expect(handoverTyped()).toBe(false);
    expect(nodeRow().runtime).toBe("codex");
  });

  it("only the staged successor can confirm, with its own generation at the seat it names", async () => {
    const svc = service();
    let refused: unknown;
    onSleep = () => {
      const row = openSwitch();
      if (row?.phase !== "preparing" || refused) return;
      refused = svc.confirm({ seatRef: SEAT, switchId: row.id, note: "me", actorSession: SEAT, generation: predecessorGeneration });
    };
    await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "limit", confirmTimeoutMs: 10_000 });
    expect(refused).toMatchObject({ ok: false, code: "runtime_switch_confirmation_refused" });
    expect(openSwitch()).toMatchObject({ phase: "abandoned" });
  });

  it.each(["omp", "omp-tui"])("previews the selected %s runtime without staging a pane", async runtime => {
    const preview = await service().setRuntime({ seatRef: SEAT, runtime, reason: "preview", dryRun: true });
    expect(preview).toMatchObject({ ok: true, dryRun: true, from: "codex", to: runtime });
    expect(nodeRow().runtime).toBe("codex");
    expect(db.prepare("SELECT COUNT(*) AS count FROM seat_runtime_switches").get()).toEqual({ count: 0 });
  });

  describe("what can't switch is said before anything stops", () => {
    it("the same runtime with settings names the existing setters; without settings nothing changes", async () => {
      expect(await service().setRuntime({ seatRef: SEAT, runtime: "codex", reason: "x", model: "gpt-6" }))
        .toMatchObject({ ok: false, code: "runtime_unchanged", guidance: expect.stringMatching(/rig seat set-model, rig seat set-effort or rig seat set-permissions/) });
      expect(await service().setRuntime({ seatRef: SEAT, runtime: "codex", reason: "x" })).toMatchObject({ ok: true, changed: false });
    });
    it("a seat with two panes", async () => {
      fakeTmux.listPanes.mockImplementation(async () => [{ id: "%0" }, { id: "%1" }] as never);
      const result = await service().setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "x", dryRun: true });
      expect(result).toMatchObject({ ok: false, code: "runtime_switch_unsupported" });
      expect((result as { message: string }).message).toMatch(/only a single-window, single-pane seat can/);
    });
    it("a seat with no bound pane says how to get it on the other runtime, and what that route doesn't carry", async () => {
      db.prepare("UPDATE bindings SET tmux_pane = NULL WHERE node_id = ?").run(nodeId);
      expect(await service().setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "x", dryRun: true })).toMatchObject({ ok: false, code: "runtime_switch_unsupported",
        message: expect.stringMatching(/it has no bound tmux pane/),
        guidance: expect.stringMatching(/start it first.*never started.*declare the other runtime.*rig spec.*doesn't carry this seat's edges, settings or queued work/s) });
    });
    it("a seat on an unsupported runtime", async () => {
      db.prepare("UPDATE nodes SET runtime = 'unknown' WHERE id = ?").run(nodeId);
      expect(await service().setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "x", dryRun: true }))
        .toMatchObject({ ok: false, code: "runtime_switch_unsupported", message: expect.stringMatching(/only Codex, Claude Code, Pi, OMP and community-harness seats can change runtime/) });
    });
    it("a community harness target whose preset this daemon doesn't have", async () => {
      // The runtime name alone doesn't prove a preset is installed: an unknown name and an uninstalled harness both refuse.
      expect(await service().setRuntime({ seatRef: SEAT, runtime: "cursor", reason: "x", dryRun: true }))
        .toMatchObject({ ok: false, code: "runtime_target_unavailable" });
    });
    it("a source seat on a community harness only switches once its preset is installed", async () => {
      db.prepare("UPDATE nodes SET runtime = 'cursor' WHERE id = ?").run(nodeId);
      // No preset loaded, so nothing resolves this harness: the seat isn't switched as if it were a built-in one.
      expect(await service().setRuntime({ seatRef: SEAT, runtime: "codex", reason: "x", dryRun: true }))
        .toMatchObject({ ok: false, code: "runtime_switch_unsupported" });
    });
    it("a target this daemon can't start", async () => {
      expect(await service({ runtimeAdapters: { codex: adapter("codex") } }).setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "x", dryRun: true }))
        .toMatchObject({ ok: false, code: "runtime_target_unavailable" });
    });
    it("a switch already open", async () => {
      db.prepare(`INSERT INTO seat_runtime_switches (id, node_id, canonical_session, staging_session, predecessor_pane, predecessor_generation, successor_generation,
        from_runtime, to_runtime, reason, plan_json, deadline_at) VALUES ('sw1', ?, ?, 'openrig-switch-sw1', '%0', ?, 'g-next', 'codex', 'claude-code', 'r', '{}', '2026-10-24T03:00:00Z')`)
        .run(nodeId, SEAT, predecessorGeneration);
      expect(await service().setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "x", dryRun: true }))
        .toMatchObject({ ok: false, code: "runtime_switch_pending", switchId: "sw1", guidance: expect.stringMatching(/--recover/) });
    });
    it("a reason is required and recorded", async () => {
      expect(await service().setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "  " })).toMatchObject({ ok: false, code: "invalid_runtime_settings" });
    });
  });

  describe("recovery after an interrupted switch", () => {
    const record = (phase: "preparing" | "confirmed" | "committed") => {
      db.prepare(`INSERT INTO seat_runtime_switches (id, node_id, canonical_session, staging_session, predecessor_pane, successor_pane, predecessor_generation,
        successor_generation, from_runtime, to_runtime, phase, reason, plan_json, deadline_at, committed_at, created_at)
        VALUES ('sw1', ?, ?, 'openrig-switch-sw1', '%0', '%5', ?, 'g-next', 'codex', 'claude-code', ?, 'r', '{}', '2026-10-24T03:00:00Z', ?, '2026-10-24T02:00:00.000Z')`)
        .run(nodeId, SEAT, predecessorGeneration, phase, phase === "committed" ? "2026-10-24T02:01:00Z" : null);
    };

    it("withdraws only the interrupted operation's pending issuance before recovery awaits", async () => {
      record("preparing"); panes.set("openrig-switch-sw1", "%5");
      const grants = new ActivityGrantStore(db);
      const predecessor = grants.issue({ nodeId, generation: predecessorGeneration, issuedBy: "legacy" });
      const issue = (generation: string, runId: string) => grants.issue({ nodeId, generation, issuedBy: "launch", run: {
        runId, binding: { runtime: "pi", runner: 0, pane: "%5", panePid: 200 } } });
      const abandoned = issue("g-next", "abandoned"), unrelated = issue("other-reservation", "unrelated");
      expect(await service().recover(nodeId)).toMatchObject({ ok: true });
      expect(grants.standing(abandoned.grantId)).toBe("revoked");
      expect(grants.standing(unrelated.grantId)).toBe("pending");
      expect(grants.get(predecessor.grantId)?.revokedAt).toBeNull();
    });

    it("stopped before commit, panes not exchanged: the staged successor is retired and the old runtime keeps the seat", async () => {
      record("preparing");
      panes.set("openrig-switch-sw1", "%5");
      expect(await service().recover(nodeId)).toMatchObject({ ok: true, outcome: expect.stringMatching(/the codex occupant holds the seat/) });
      expect([...panes.keys()]).toEqual([SEAT]);
      expect(panes.get(SEAT)).toBe("%0");
      expect(openSwitch()).toMatchObject({ phase: "abandoned", attention: null });
    });

    it("stopped after the exchange but before commit: the panes are exchanged back first", async () => {
      record("confirmed");
      panes.set(SEAT, "%5");
      panes.set("openrig-switch-sw1", "%0");
      expect(await service().recover(nodeId)).toMatchObject({ ok: true });
      expect(panes.get(SEAT)).toBe("%0");
      expect(panes.has("openrig-switch-sw1")).toBe(false);
      expect(openSwitch()).toMatchObject({ phase: "abandoned" });
    });

    it("stopped after commit: the predecessor is retired and the successor keeps the seat, never the other way", async () => {
      record("committed");
      panes.set(SEAT, "%5");
      panes.set("openrig-switch-sw1", "%0");
      expect(await service().recover(nodeId)).toMatchObject({ ok: true, outcome: expect.stringMatching(/the seat runs claude-code/) });
      expect([...panes.keys()]).toEqual([SEAT]);
      expect(panes.get(SEAT)).toBe("%5");
      expect(typed.at(-1)!.text).toMatch(/You now hold/);
      expect(openSwitch()).toMatchObject({ phase: "finished" });
      expect(openSwitch()!.outcome).not.toMatch(/Could not (update|confirm)/);
    });

    it("#3870: stopped after commit with the staging session already gone and no recorded copy: the folder copy couldn't be confirmed", async () => {
      record("committed");
      panes.set(SEAT, "%5");
      expect(await service().recover(nodeId)).toMatchObject({ ok: true });
      expect(openSwitch()).toMatchObject({ phase: "finished", attention: null });
      expect(openSwitch()!.outcome).toMatch(/Could not confirm that tmux session "dev-impl@seat-rig" holds the successor's seat-folder values/);
    });

    it.each(["preparing", "confirmed", "committed"] as const)("recovers a Pi account switch in phase %s from its durable decision", async phase => {
      record(phase);
      db.prepare("UPDATE nodes SET runtime = 'pi', account_home = ? WHERE id = ?").run(phase === "committed" ? "/accounts/new" : "/accounts/old", nodeId);
      db.exec("UPDATE seat_runtime_switches SET from_runtime = 'pi', to_runtime = 'pi'");
      panes.set(SEAT, phase === "preparing" ? "%0" : "%5");
      panes.set("openrig-switch-sw1", phase === "preparing" ? "%5" : "%0");
      expect(await service().recover(nodeId)).toMatchObject({ ok: true });
      expect(panes.get(SEAT)).toBe(phase === "committed" ? "%5" : "%0");
      expect(rigRepo.getEffectiveSeatEnv(nodeId).PI_CODING_AGENT_DIR).toBe(phase === "committed" ? "/accounts/new" : "/accounts/old");
      expect(piAccountStateRoot(db, home, SEAT)).toBe(phase === "committed" ? piAccountSwitchStateRoot(home, "g-next") : home);
    });

    describe.each(piTransitions)("recover %s → %s", (from, to) => {
      it.each(["preparing", "confirmed", "committed"] as const)("retains the durable runtime and state after %s", async phase => {
        record(phase);
        const committed = phase === "committed";
        db.prepare("UPDATE seat_runtime_switches SET from_runtime = ?, to_runtime = ?").run(from, to);
        db.prepare("UPDATE nodes SET runtime = ?, account_home = ? WHERE id = ?")
          .run(committed ? to : from, committed ? "/accounts/target" : "/accounts/source", nodeId);
        panes.set(SEAT, phase === "preparing" ? "%0" : "%5");
        panes.set("openrig-switch-sw1", phase === "preparing" ? "%5" : "%0");
        expect(await service().recover(nodeId)).toMatchObject({ ok: true });
        expect(nodeRow().runtime).toBe(committed ? to : from);
        expect(db.prepare("SELECT account_home FROM nodes WHERE id = ?").get(nodeId))
          .toEqual({ account_home: committed ? "/accounts/target" : "/accounts/source" });
        expect(panes.get(SEAT)).toBe(committed ? "%5" : "%0");
        expect([...panes.keys()]).toEqual([SEAT]);
        expect(piAccountStateRoot(db, home, SEAT)).toBe(committed && to === "pi" ? piAccountSwitchStateRoot(home, "g-next") : home);
      });
    });

    it("on native Windows, drops the psmux holds a crashed switch left before it recovers any switch", async () => {
      record("confirmed");
      const order: string[] = [];
      const native = nativeTmux(async (_pair, direction) => { order.push(direction); return { ok: true, pane: "%0" }; });
      Object.defineProperty(native, "dropLeakedSwitchHolds", { value: vi.fn(async () => { order.push("drop"); }) });
      await service({ tmuxAdapter: native }).recoverAll();
      expect(order).toEqual(["drop", "rollback"]);
    });

    it("on native Windows, a confirmed switch whose sessions a restart took is settled, and its holds released", async () => {
      record("confirmed");
      panes.clear();
      const native = nativeTmux(async () => ({ ok: false, message: "Cannot reconcile native sessions in state ---", renamed: false }));
      expect(await service({ tmuxAdapter: native }).recover(nodeId)).toMatchObject({ ok: true, outcome: expect.stringMatching(/no session was found at the seat/) });
      expect(native.arrangeSwitch).toHaveBeenCalledWith(expect.objectContaining({ staging: "openrig-switch-sw1" }), "rollback");
      expect(native.releaseSwitchHolds).toHaveBeenCalledWith("openrig-switch-sw1");
      expect(openSwitch()).toMatchObject({ phase: "abandoned", attention: null });
    });

    it("on native Windows, a successor left alone at the seat isn't taken for the predecessor whose pane number it shares", async () => {
      record("confirmed");
      panes.clear();
      // psmux numbers each server's panes from %1, so the successor under the seat's name reads as the predecessor's pane.
      panes.set(SEAT, "%0");
      sessionEnvs.set(SEAT, { OPENRIG_OCCUPANT_GENERATION: "g-next" });
      clock = Date.parse("2026-10-24T03:00:01Z");
      const native = nativeTmux(async () => ({ ok: false, message: "Cannot reconcile native sessions in state N--", renamed: false }));
      expect(await service({ tmuxAdapter: native }).recover(nodeId))
        .toMatchObject({ ok: false, code: "runtime_switch_pending", message: expect.stringMatching(/Cannot reconcile/) });
      expect(openSwitch()).toMatchObject({ phase: "confirmed" });
      expect(fakeTmux.killSession).not.toHaveBeenCalled();
      expect(native.releaseSwitchHolds).not.toHaveBeenCalled();
    });

    it("on native Windows, a session at the seat with no occupant generation keeps the switch pending", async () => {
      record("confirmed");
      panes.clear();
      panes.set(SEAT, "%0");
      sessionEnvs.set(SEAT, {});
      clock = Date.parse("2026-10-24T03:00:01Z");
      const native = nativeTmux(async () => ({ ok: false, message: "Unexpected native pane or generation for seat", renamed: false }));
      expect(await service({ tmuxAdapter: native }).recover(nodeId)).toMatchObject({ ok: false, code: "runtime_switch_pending" });
      expect(openSwitch()).toMatchObject({ phase: "confirmed" });
    });

    it("on native Windows, the predecessor restored under its own name settles the switch before its deadline, and its holds go", async () => {
      record("confirmed");
      panes.clear();
      panes.set(SEAT, "%7");
      sessionEnvs.set(SEAT, { OPENRIG_OCCUPANT_GENERATION: predecessorGeneration });
      const native = nativeTmux(async () => ({ ok: false, message: "Unexpected native pane or generation for seat", renamed: false }));
      expect(await service({ tmuxAdapter: native }).recover(nodeId)).toMatchObject({ ok: true, outcome: expect.stringMatching(/the codex occupant holds the seat/) });
      expect(native.releaseSwitchHolds).toHaveBeenCalledWith("openrig-switch-sw1");
      expect(openSwitch()).toMatchObject({ phase: "abandoned", attention: null });
    });

    it("on native Windows, recovery reads the sessions only after a late rename had its time to land", async () => {
      record("confirmed");
      panes.clear();
      panes.set(SEAT, "%0");
      sessionEnvs.set(SEAT, { OPENRIG_OCCUPANT_GENERATION: predecessorGeneration });
      const native = nativeTmux(async () => ({ ok: false, message: "Unexpected native pane or generation for seat", renamed: false }));
      // The exchange's first rename, answered before psmux made it, parks the predecessor during the wait.
      vi.mocked(native.awaitSwitchRenames).mockImplementation(async () => { panes.delete(SEAT); panes.set("openrig-switch-sw1-hold", "%0"); });
      expect(await service({ tmuxAdapter: native }).recover(nodeId)).toMatchObject({ ok: false, code: "runtime_switch_pending" });
      expect(native.releaseSwitchHolds).not.toHaveBeenCalled();
      expect(openSwitch()).toMatchObject({ phase: "confirmed" });
    });

    it("on native Windows, another occupant at the seat isn't named as the predecessor, whatever its pane number", async () => {
      record("confirmed");
      panes.clear();
      panes.set(SEAT, "%0");
      sessionEnvs.set(SEAT, { OPENRIG_OCCUPANT_GENERATION: "g-restored" });
      const native = nativeTmux(async () => ({ ok: false, message: "Unexpected native pane or generation for seat", renamed: false }));
      const result = await service({ tmuxAdapter: native }).recover(nodeId);
      expect(result).toMatchObject({ ok: true, outcome: expect.stringMatching(/isn't the codex occupant's/) });
    });

    it("on native Windows, a settled switch whose holds can't be released stays pending", async () => {
      record("confirmed");
      panes.clear();
      sessionEnvs.set(SEAT, { OPENRIG_OCCUPANT_GENERATION: predecessorGeneration });
      panes.set(SEAT, "%0");
      const native = nativeTmux(async () => ({ ok: false, message: "Unexpected native pane or generation for seat", renamed: false }));
      vi.mocked(native.releaseSwitchHolds).mockResolvedValue({ ok: false, message: "EPERM" } as never);
      expect(await service({ tmuxAdapter: native }).recover(nodeId))
        .toMatchObject({ ok: false, code: "runtime_switch_pending", message: expect.stringMatching(/holds.*EPERM/) });
      expect(openSwitch()).toMatchObject({ phase: "confirmed" });
    });

    it.each(["openrig-switch-sw1", "openrig-switch-sw1-hold"])("on native Windows, a switch that can't be put back while %s is left stays for recovery", async left => {
      record("confirmed");
      panes.clear();
      panes.set(left, "%0");
      clock = Date.parse("2026-10-24T03:00:01Z");
      const native = nativeTmux(async () => ({ ok: false, message: "Cannot reconcile native sessions in state -X-", renamed: false }));
      expect(await service({ tmuxAdapter: native }).recover(nodeId))
        .toMatchObject({ ok: false, code: "runtime_switch_pending", message: expect.stringMatching(/Cannot reconcile/) });
      expect(fakeTmux.killSession).not.toHaveBeenCalled();
    });

    it("panes that match neither side: nothing is touched, and the seat's status says why", async () => {
      record("preparing");
      panes.set(SEAT, "%9");
      expect(await service().recover(nodeId)).toMatchObject({ ok: false, code: "runtime_switch_pending" });
      expect(fakeTmux.killSession).not.toHaveBeenCalled();
      expect(runtimeSwitchSummary(db, { nodeId })).toMatchObject({ id: "sw1", committed: false, attention: expect.stringMatching(/neither the predecessor's nor the successor's/) });
    });

    it("#3103: past its deadline with the staging session gone, a seat restored on a new pane settles the switch as abandoned", async () => {
      record("preparing");
      panes.set(SEAT, "%9"); // a host reboot renumbered the restored seat's pane; the staged successor ended with tmux
      clock = Date.parse("2026-10-24T04:00:00Z");
      expect(await service().recoverAll()).toEqual([]);
      expect(fakeTmux.killSession).not.toHaveBeenCalled();
      expect(panes.get(SEAT)).toBe("%9");
      // Settled: status shows the switch as it ended, with nothing left to act on.
      expect(runtimeSwitchSummary(db, { nodeId })).toMatchObject({ phase: "abandoned", committed: false, attention: null, outcome: expect.any(String) });
      expect(openSwitch()).toMatchObject({ phase: "abandoned", attention: null, outcome: expect.stringMatching(/one pane is at the seat, not identified as the codex occupant; the staged claude-code successor was already gone/) });
      expect(openSwitch()).not.toMatchObject({ outcome: expect.stringMatching(/occupant holds the seat/) });
      expect(await service().recover(nodeId)).toMatchObject({ ok: true, outcome: "No runtime switch needs recovery." });
    });

    it("#3103: past its deadline, an expired switch with the predecessor's pane at the seat names the codex occupant", async () => {
      record("preparing");
      clock = Date.parse("2026-10-24T04:00:00Z");
      expect(await service().recover(nodeId)).toMatchObject({ ok: true, outcome: expect.stringMatching(/the codex occupant holds the seat; the staged claude-code successor was already gone/) });
      expect(panes.get(SEAT)).toBe("%0");
    });

    it("#3103: with the successor's pane still at the seat, an expired switch isn't settled by the deadline alone", async () => {
      record("preparing");
      panes.set(SEAT, "%5");
      clock = Date.parse("2026-10-24T04:00:00Z");
      expect(await service().recover(nodeId)).toMatchObject({ ok: false, code: "runtime_switch_pending" });
      expect(runtimeSwitchSummary(db, { nodeId })).toMatchObject({ id: "sw1", attention: "The seat's pane (%5) is the staged successor's, but the switch wasn't committed; nothing was touched." });
    });

    it("#3103: a seat restored after a tmux server restart on the old successor's pane number isn't taken for the successor", async () => {
      record("preparing");
      panes.set(SEAT, "%5"); // the new server numbered panes from zero again
      serverStart = Date.parse("2026-10-24T03:30:00Z") / 1000;
      sessionCreated.set(SEAT, String(Date.parse("2026-10-24T03:30:00Z") / 1000));
      clock = Date.parse("2026-10-24T04:00:00Z");
      expect(await service().recover(nodeId)).toMatchObject({ ok: true, outcome: expect.stringMatching(/one pane is at the seat, not identified as the codex occupant; the staged claude-code successor was already gone/) });
      expect(fakeTmux.killSession).not.toHaveBeenCalled();
      expect(panes.get(SEAT)).toBe("%5");
      // Settled: status shows the switch as it ended, with nothing left to act on.
      expect(runtimeSwitchSummary(db, { nodeId })).toMatchObject({ phase: "abandoned", committed: false, attention: null, outcome: expect.any(String) });
    });

    it("#3103: a successor that survives in a session newer than the switch, on the same tmux server, still holds the switch", async () => {
      record("preparing");
      panes.set(SEAT, "%5"); // the successor's pane, linked or moved into a session made after the switch
      sessionCreated.set(SEAT, String(Date.parse("2026-10-24T03:30:00Z") / 1000));
      clock = Date.parse("2026-10-24T04:00:00Z");
      expect(await service().recover(nodeId)).toMatchObject({ ok: false, code: "runtime_switch_pending" });
      expect(openSwitch()).toMatchObject({ phase: "preparing" });
      expect(fakeTmux.killSession).not.toHaveBeenCalled();
    });

    it("#3103: a successor in another window of the seat's session is seen, and an expired switch isn't settled", async () => {
      record("preparing");
      // tmux's list-panes on a session lists only its current window; -s lists every window.
      fakeTmux.listPanes.mockImplementation(async (name: string, allWindows?: boolean) =>
        name === SEAT ? (allWindows ? [{ id: "%9" }, { id: "%5" }] : [{ id: "%9" }]) as never : []);
      clock = Date.parse("2026-10-24T04:00:00Z");
      expect(await service().recover(nodeId)).toMatchObject({ ok: false, code: "runtime_switch_pending" });
      expect(openSwitch()).toMatchObject({ phase: "preparing" });
    });

    it("#3103: with the successor's pane current and the all-windows read failing, an expired switch isn't settled", async () => {
      record("preparing");
      fakeTmux.listPanes.mockImplementation(async (name: string, allWindows?: boolean) => {
        if (name !== SEAT) return [];
        if (allWindows) throw new Error("tmux: server busy");
        return [{ id: "%5" }] as never;
      });
      clock = Date.parse("2026-10-24T04:00:00Z");
      expect(await service().recover(nodeId)).toMatchObject({ ok: false, code: "runtime_switch_pending" });
      expect(openSwitch()).toMatchObject({ phase: "preparing" });
      expect(runtimeSwitchSummary(db, { nodeId })).toMatchObject({ id: "sw1", attention: expect.stringMatching(/The seat's pane \(%5\) is the staged successor's, but the switch wasn't committed/) });
      expect(fakeTmux.killSession).not.toHaveBeenCalled();
    });

    it("#3103: with several current-window panes, one the successor's, and the all-windows read failing, an expired switch isn't settled", async () => {
      record("preparing");
      fakeTmux.listPanes.mockImplementation(async (name: string, allWindows?: boolean) => {
        if (name !== SEAT) return [];
        if (allWindows) throw new Error("tmux: server busy");
        return [{ id: "%9" }, { id: "%5" }] as never;
      });
      clock = Date.parse("2026-10-24T04:00:00Z");
      expect(await service().recover(nodeId)).toMatchObject({ ok: false, code: "runtime_switch_pending" });
      expect(openSwitch()).toMatchObject({ phase: "preparing" });
      expect(fakeTmux.killSession).not.toHaveBeenCalled();
    });

    it("#3103: with the original pane current and the successor in another window, an expired switch isn't settled", async () => {
      record("preparing");
      fakeTmux.listPanes.mockImplementation(async (name: string, allWindows?: boolean) =>
        name === SEAT ? (allWindows ? [{ id: "%0" }, { id: "%5" }] : [{ id: "%0" }]) as never : []);
      clock = Date.parse("2026-10-24T04:00:00Z");
      expect(await service().recover(nodeId)).toMatchObject({ ok: false, code: "runtime_switch_pending" });
      expect(openSwitch()).toMatchObject({ phase: "preparing" });
      expect(runtimeSwitchSummary(db, { nodeId })).toMatchObject({ id: "sw1", attention: expect.stringMatching(/successor's pane \(%5\) is still in another window/) });
      expect(fakeTmux.killSession).not.toHaveBeenCalled();
    });

    it("#3103: with several panes at the seat and none the successor's, an expired switch settles with its occupant unknown", async () => {
      record("preparing");
      fakeTmux.listPanes.mockImplementation(async (name: string) => name === SEAT ? [{ id: "%9" }, { id: "%8" }] as never : []);
      clock = Date.parse("2026-10-24T04:00:00Z");
      const result = await service().recover(nodeId);
      expect(result).toMatchObject({ ok: true, outcome: expect.stringMatching(/the seat's current occupant is unknown \(it has several panes\); the staged claude-code successor was already gone/) });
      expect(result).not.toMatchObject({ outcome: expect.stringMatching(/occupant holds the seat/) });
      expect(fakeTmux.killSession).not.toHaveBeenCalled();
      // Settled: status shows the switch as it ended, with nothing left to act on.
      expect(runtimeSwitchSummary(db, { nodeId })).toMatchObject({ phase: "abandoned", committed: false, attention: null, outcome: expect.any(String) });
    });

    it("#3103: with no successor pane recorded and the seat's pane gone, an expired switch settles with no pane found", async () => {
      record("preparing");
      db.exec("UPDATE seat_runtime_switches SET successor_pane = NULL");
      panes.delete(SEAT);
      clock = Date.parse("2026-10-24T04:00:00Z");
      const result = await service().recover(nodeId);
      expect(result).toMatchObject({ ok: true, outcome: expect.stringMatching(/no pane was found at the seat; the staged claude-code successor was already gone/) });
      expect(panes.has(SEAT)).toBe(false);
      expect(fakeTmux.killSession).not.toHaveBeenCalled();
      expect(openSwitch()).toMatchObject({ phase: "abandoned", attention: null });
      // Settled: status shows the switch as it ended, with nothing left to act on.
      expect(runtimeSwitchSummary(db, { nodeId })).toMatchObject({ phase: "abandoned", committed: false, attention: null, outcome: expect.any(String) });
    });

    it("#3103: with several panes at the seat, one of them the successor's, an expired switch isn't settled", async () => {
      record("preparing");
      fakeTmux.listPanes.mockImplementation(async (name: string) => name === SEAT ? [{ id: "%9" }, { id: "%5" }] as never : []);
      clock = Date.parse("2026-10-24T04:00:00Z");
      expect(await service().recover(nodeId)).toMatchObject({ ok: false, code: "runtime_switch_pending" });
      expect(openSwitch()).toMatchObject({ phase: "preparing" });
    });

    it("#3103: past its deadline, a seat whose panes can't be read settles, and the outcome doesn't name its occupant", async () => {
      record("preparing");
      fakeTmux.listPanes.mockImplementation(async (name: string) => { if (name === SEAT) throw new Error("tmux: server busy"); return []; });
      clock = Date.parse("2026-10-24T04:00:00Z");
      const result = await service().recover(nodeId);
      expect(result).toMatchObject({ ok: true, outcome: expect.stringMatching(/the seat's current occupant is unknown \(its panes couldn't be read\); the staged claude-code successor was already gone/) });
      expect(result).not.toMatchObject({ outcome: expect.stringMatching(/occupant holds the seat/) });
      expect(fakeTmux.killSession).not.toHaveBeenCalled();
      // Settled: status shows the switch as it ended, with nothing left to act on.
      expect(runtimeSwitchSummary(db, { nodeId })).toMatchObject({ phase: "abandoned", committed: false, attention: null, outcome: expect.any(String) });
    });

    it("#3103: interrupted before its successor's pane was recorded, with the staging session gone, an expired switch settles", async () => {
      record("preparing");
      db.exec("UPDATE seat_runtime_switches SET successor_pane = NULL");
      panes.set(SEAT, "%9");
      clock = Date.parse("2026-10-24T04:00:00Z");
      expect(await service().recover(nodeId)).toMatchObject({ ok: true, outcome: expect.stringMatching(/one pane is at the seat, not identified as the codex occupant; the staged claude-code successor was already gone/) });
      expect(fakeTmux.killSession).not.toHaveBeenCalled();
      expect(openSwitch()).toMatchObject({ phase: "abandoned", attention: null });
    });
  });

  // review-r2's controls on #1895: a process a switch names stays fenced until it's known gone, on every route that acts
  // as the seat, not only the queue.
  describe("the two processes of one switch stay apart until each is known gone", () => {
    const app = () => {
      const a = new Hono();
      a.use("*", async (c, next) => {
        for (const [key, value] of Object.entries({ db, rigRepo, sessionRegistry, eventBus, queueRepo, tmuxAdapter: fakeTmux })) c.set(key as never, value as never);
        await next();
      });
      a.route("/api/queue", queueRoutes());
      a.route("/api/seat", seatRoutes);
      a.route("/api/provider", providerRoutes());
      return a;
    };
    const as = (generation: string, session = SEAT) => ({ "Content-Type": "application/json", "X-OpenRig-Session": session, "X-OpenRig-Occupant-Generation": generation });
    const committedSwitch = async () => {
      const svc = service();
      successorConfirms(svc);
      expect(await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "limit" })).toMatchObject({ ok: true });
      return openSwitch();
    };

    it("the provider account-home alias also fences a retired predecessor", async () => {
      await committedSwitch();
      const response = await app().request("/api/provider/switch", { method: "POST", headers: as(predecessorGeneration),
        body: JSON.stringify({ seat: SEAT, toAccount: "api", accountHome: home, reason: "Old process tries again" }) });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ ok: false });
    });

    it("a staged successor that couldn't be retired stays fenced, and recovery at the next start retires it", async () => {
      const a = app();
      const work = await queueRepo.create({ sourceSession: "orch-lead@seat-rig", destinationSession: SEAT, body: "owned work", nudge: false });
      fakeTmux.signalPaneProcess.mockImplementation(async () => ({ ok: false, code: "tmux_error", message: "controlled retirement failure" }) as never);
      fakeTmux.isPaneDead.mockImplementation(async () => false);
      const svc = service();
      expect(await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "limit", confirmTimeoutMs: 10_000 })).toMatchObject({
        ok: false, committed: false, recoveryPending: true,
        guidance: "Recovery is pending for dev-impl@seat-rig. Run rig seat set-runtime dev-impl@seat-rig --recover.",
      });
      const row = openSwitch();
      expect(row).toMatchObject({ phase: "abandoned", attention: expect.stringMatching(/couldn't be retired/) });
      const claim = await a.request(`/api/queue/${work.qitemId}/claim`, { method: "POST", headers: as(row.successor_generation), body: "{}" });
      expect(claim.status).toBe(409);
      expect(await claim.json()).toMatchObject({ code: "switch_not_committed", message: expect.stringMatching(/didn't commit/) });
      expect(queueRepo.getById(work.qitemId)?.state).toBe("pending");
      // The next start tries again. Once the process is gone, the switch is settled and nothing is fenced any more.
      fakeTmux.signalPaneProcess.mockImplementation(async () => ({ ok: true }) as never);
      fakeTmux.isPaneDead.mockImplementation(async () => true);
      expect(await svc.recoverAll()).toEqual([]);
      expect(openSwitch()).toMatchObject({ phase: "abandoned", attention: null, outcome: expect.stringMatching(/retired at recovery/) });
      expect(panes.has(row.staging_session)).toBe(false);
    });

    it("the retired predecessor can't change the seat's model; the successor can", async () => {
      const row = await committedSwitch();
      const a = app();
      const stale = await a.request(`/api/seat/set-model/${encodeURIComponent(SEAT)}`, { method: "POST", headers: as(predecessorGeneration),
        body: JSON.stringify({ model: "stale-predecessor-choice", reason: "earlier work" }) });
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ code: "occupant_retired_by_switch" });
      expect(nodeRow().model).toBeNull();
      const own = await a.request(`/api/seat/set-model/${encodeURIComponent(SEAT)}`, { method: "POST", headers: as(row.successor_generation),
        body: JSON.stringify({ model: "successor-choice", reason: "current work" }) });
      expect(own.status).toBe(200);
      expect(nodeRow().model).toBe("successor-choice");
    });

    it.each(["set-effort", "set-permissions", "set-typing-guard", "set-cwd", "set-policy", "set-terminal-policy", "handover", "launch", "stop", "clean", "set-runtime"])(
      "the retired predecessor can't %s as the seat either", async (route) => {
        await committedSwitch();
        const response = await app().request(`/api/seat/${route}/${encodeURIComponent(SEAT)}`, { method: "POST", headers: as(predecessorGeneration), body: "{}" });
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ code: "occupant_retired_by_switch" });
      });

    it("reading the seat, and anyone else's request, go on as before", async () => {
      await committedSwitch();
      const a = app();
      expect((await a.request(`/api/seat/status/${encodeURIComponent(SEAT)}`, { headers: as(predecessorGeneration) })).status).toBe(200);
      const operator = await a.request(`/api/seat/set-model/${encodeURIComponent(SEAT)}`, { method: "POST", headers: as("operator-generation", "orch-lead@seat-rig"),
        body: JSON.stringify({ model: "operator-choice", reason: "operator" }) });
      expect(operator.status).toBe(200);
      expect(nodeRow().model).toBe("operator-choice");
    });
  });

  // The handover is a fresh Claude's first input, so it gets startup's protections: Claude's input box is drawn before
  // the paste, and an Enter Claude didn't take is followed by a guarded Enter onto exactly the staged handover.
  describe("a Claude successor's handover", () => {
    const RULE = "────────────────────";
    const drawn = (body = "") => `${RULE}\n❯ ${body}\n${RULE}\n⏵⏵ accept edits on (shift+tab to cycle)\n`;
    const starting = "Claude Code v2.1.309\n";
    const handover = () => typed.find((t) => t.target.startsWith("openrig-switch-"))?.text ?? "";
    let enters: number;
    let order: string[];
    let successorScreens: string[];
    let composer: () => string;
    beforeEach(() => {
      enters = 0;
      order = [];
      successorScreens = [];
      composer = () => drawn();
      fakeTmux.capturePaneScreen = vi.fn(async (pane: string) => {
        if (pane !== "%5") return "predecessor screen tail";
        order.push("look");
        return successorScreens.shift() ?? drawn();
      });
      fakeTmux.sendText = vi.fn(async (target: string, text: string) => {
        typed.push({ target, text });
        if (target.startsWith("openrig-switch-")) order.push("paste");
        return { ok: true };
      });
      fakeTmux.sendKeys = vi.fn(async (target: string) => {
        if (target.startsWith("openrig-switch-")) { enters++; order.push("enter"); }
        return { ok: true };
      });
      Object.assign(fakeTmux, { capturePaneContent: vi.fn(async () => composer()) });
    });
    /** The successor confirms only once its handover was submitted, by the given Enter. */
    const confirmsAfterEnter = (svc: SeatRuntimeSwitchService, enter: number) => {
      onSleep = () => {
        const row = openSwitch();
        if (row?.phase !== "preparing" || enters < enter) return;
        svc.confirm({ seatRef: SEAT, switchId: row.id, note: "carrying on", actorSession: SEAT, generation: row.successor_generation });
      };
    };

    it("waits for Claude to draw its input box before typing the handover, and adds no Enter once it's taken", async () => {
      successorScreens = [starting, starting, drawn()];
      const svc = service();
      confirmsAfterEnter(svc, 1);
      expect(await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "limit" })).toMatchObject({ ok: true, changed: true });
      expect(order.slice(0, order.indexOf("paste"))).toEqual(["look", "look", "look"]);
      expect(enters).toBe(1);
    });

    it("presses a guarded Enter when the handover is still in Claude's input after the first, and types it only once", async () => {
      composer = () => enters < 2 ? drawn(handover()) : drawn();
      const svc = service();
      confirmsAfterEnter(svc, 2);
      expect(await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "limit" })).toMatchObject({ ok: true, changed: true });
      expect(enters).toBe(2);
      expect(typed.filter((t) => t.target.startsWith("openrig-switch-"))).toHaveLength(1);
    });

    it("presses no further Enter onto an input that holds anything else", async () => {
      composer = () => drawn("a person's draft");
      const svc = service();
      confirmsAfterEnter(svc, 1);
      await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "limit" });
      expect(enters).toBe(1);
    });

    it("stops after startup's two guarded Enters, and says the handover was never sent when no confirmation comes", async () => {
      composer = () => drawn(handover());
      const result = await service().setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "limit", confirmTimeoutMs: 10_000 });
      expect(result).toMatchObject({ ok: false, committed: false });
      expect((result as { message: string }).message).toMatch(/within 10 s, so it isn't shown able to carry on\. The handover was still in its input, unsent\./);
      expect(enters).toBe(3);
      expect(typed.filter((t) => t.target.startsWith("openrig-switch-"))).toHaveLength(1);
    });

    // An input box that reads empty after the Enter can be a handover not drawn yet (Claude still starting, its Enter lost) or
    // one Claude took. Claude's own record (the conversation it saves under the successor's id) tells them apart; the handover
    // is never typed twice, and a box that doesn't hold exactly the handover gets no key.
    describe("when the input box reads empty after the Enter", () => {
      const CONVERSATION = "11111111-2222-4333-8444-555555555555";
      let claudeHome: string;
      beforeEach(() => {
        claudeHome = fs.mkdtempSync(path.join(os.tmpdir(), "switch-claude-"));
        fs.mkdirSync(path.join(claudeHome, "projects", "-work"), { recursive: true });
        vi.stubEnv("CLAUDE_CONFIG_DIR", claudeHome);
      });
      afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(claudeHome, { recursive: true, force: true }); });
      const claudeTakes = () => fs.writeFileSync(path.join(claudeHome, "projects", "-work", `${CONVERSATION}.jsonl`), "{}\n");

      it("a delayed start: a handover Claude draws only after the Enter gets the guarded Enter, and is typed once", async () => {
        let reads = 0;
        // Blank while Claude draws its first screen, then an empty box, then the handover drawn in it, unsent.
        composer = () => enters >= 2 ? drawn() : ++reads <= 2 ? "" : reads <= 4 ? drawn() : drawn(handover());
        const svc = service();
        confirmsAfterEnter(svc, 2);
        expect(await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "limit", confirmTimeoutMs: 10_000 })).toMatchObject({ ok: true, changed: true });
        expect(enters).toBe(2);
        expect(typed.filter((t) => t.target.startsWith("openrig-switch-"))).toHaveLength(1);
      });

      it("a handover drawn after the submit's looks still gets the guarded Enter while the switch waits", async () => {
        let reads = 0;
        // Past the wait's first, per-poll window (8 polls at 1 s): found by its later, every-fifth-poll look.
        composer = () => enters >= 2 ? drawn() : ++reads <= 10 ? drawn() : drawn(handover());
        const svc = service();
        confirmsAfterEnter(svc, 2);
        expect(await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "limit", confirmTimeoutMs: 60_000 })).toMatchObject({ ok: true, changed: true });
        expect(enters).toBe(2);
        expect(typed.filter((t) => t.target.startsWith("openrig-switch-"))).toHaveLength(1);
      });

      it("taken and awaiting its confirmation: no further key once Claude's record shows it took the handover, whatever the box shows", async () => {
        let reads = 0;
        // Claude took it (its conversation is saved); the box later shows the same text, as a person's retyping would.
        composer = () => { if (++reads === 1) { claudeTakes(); return drawn(); } return drawn(handover()); };
        const svc = service();
        let sleeps = 0;
        onSleep = () => {
          const row = openSwitch();
          if (row?.phase !== "preparing" || ++sleeps < 40) return;
          svc.confirm({ seatRef: SEAT, switchId: row.id, note: "carrying on", actorSession: SEAT, generation: row.successor_generation });
        };
        expect(await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "limit", confirmTimeoutMs: 60_000 })).toMatchObject({ ok: true, changed: true });
        expect(enters).toBe(1);
        expect(typed.filter((t) => t.target.startsWith("openrig-switch-"))).toHaveLength(1);
      });

      it("a truthful timeout: says Claude's record shows it hadn't taken the handover, and types it once", async () => {
        composer = () => drawn();
        const result = await service().setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "limit", confirmTimeoutMs: 10_000 });
        expect(result).toMatchObject({ ok: false, committed: false });
        expect((result as { message: string }).message).toContain("within 10 s, so it isn't shown able to carry on. Claude's record shows it hadn't taken the handover.");
        expect(enters).toBe(1);
        expect(typed.filter((t) => t.target.startsWith("openrig-switch-"))).toHaveLength(1);
      });

      // Claude's record of the handover, written while the box is read, stops the Enter that read would have led to.
      it("presses nothing when Claude's record shows the handover taken during the box read", async () => {
        let reads = 0;
        composer = () => { if (++reads >= 2) claudeTakes(); return drawn(handover()); };
        await service().setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "limit", confirmTimeoutMs: 10_000 });
        expect(enters).toBe(1);
      });

      // The record turns taken only at the timeout's final reading, after the box was read as still holding the handover: the
      // same final reading decides both clauses, so it says taken and never unsent.
      it("a record that turns taken at the timeout's final reading isn't also called unsent", async () => {
        composer = () => drawn(handover());
        type Svc = { handoverStaged: (...args: unknown[]) => Promise<boolean>; handoverTaken: (...args: unknown[]) => () => boolean | null };
        const svc = service();
        const raw = svc as unknown as Svc;
        const started = clock;
        let afterTimeoutRead = false;
        let readings = 0;
        const staged = raw.handoverStaged.bind(svc);
        // The timeout's own box read, at the deadline, still sees the handover.
        raw.handoverStaged = async (...args: unknown[]) => {
          const result = await staged(...args);
          if (clock - started >= 10_000) afterTimeoutRead = true;
          return result;
        };
        // Claude's record: after that box read, the next reading still says not taken (false / staged / false), and the final
        // reading says taken (true).
        const taken = raw.handoverTaken.bind(svc);
        raw.handoverTaken = (...args: unknown[]) => {
          const read = taken(...args);
          return () => afterTimeoutRead && ++readings >= 2 ? true : read();
        };
        const result = await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "limit", confirmTimeoutMs: 10_000 });
        expect(readings).toBe(2);
        expect((result as { message: string }).message).toContain("Claude's record shows it took the handover; it didn't confirm.");
        expect((result as { message: string }).message).not.toContain("unsent");
      });

      // A taken record outranks a box that still looks like the handover: the timeout never says it was unsent.
      it("a timeout with the handover taken and its text still showing doesn't say unsent", async () => {
        composer = () => { claudeTakes(); return drawn(handover()); };
        const result = await service().setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "limit", confirmTimeoutMs: 10_000 });
        expect((result as { message: string }).message).toContain("Claude's record shows it took the handover; it didn't confirm.");
        expect((result as { message: string }).message).not.toContain("unsent");
      });

      // A relative CLAUDE_CONFIG_DIR is the seat's folder's, as the launch resolves it: the record is read there.
      it("reads Claude's record under a CLAUDE_CONFIG_DIR relative to the seat's folder", async () => {
        vi.stubEnv("CLAUDE_CONFIG_DIR", path.relative("/work", claudeHome));
        composer = () => { claudeTakes(); return drawn(); };
        const result = await service().setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "limit", confirmTimeoutMs: 10_000 });
        expect((result as { message: string }).message).toContain("Claude's record shows it took the handover; it didn't confirm.");
      });

      it("a truthful timeout after Claude took it: says so, without a second key", async () => {
        composer = () => { claudeTakes(); return drawn(); };
        const result = await service().setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "limit", confirmTimeoutMs: 10_000 });
        expect((result as { message: string }).message).toContain("Claude's record shows it took the handover; it didn't confirm.");
        expect(enters).toBe(1);
      });
    });

    // Claude Code shows a large paste as a collapsed label, not its text: the seat's own label (the handover's line count),
    // with nothing typed in the terminal since the paste, is the handover still unsent, as the transport owns its own paste.
    describe("when Claude shows the handover as its collapsed paste label", () => {
      const label = () => drawn(`[Pasted text #1 +${handover().split("\n").length - 1} lines]`);
      it("presses the guarded Enter on its own label, with nothing typed since", async () => {
        Object.assign(fakeTmux, { lastClientActivity: vi.fn(async () => null) });
        composer = () => enters < 2 ? label() : drawn();
        const svc = service();
        confirmsAfterEnter(svc, 2);
        expect(await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "limit" })).toMatchObject({ ok: true, changed: true });
        expect(enters).toBe(2);
        expect(typed.filter((t) => t.target.startsWith("openrig-switch-"))).toHaveLength(1);
      });

      it("presses nothing on a label once someone has typed in the terminal since the paste, and says it was unsent at the timeout", async () => {
        Object.assign(fakeTmux, { lastClientActivity: vi.fn(async () => Date.now() + 60_000) });
        composer = () => label();
        const result = await service().setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "limit", confirmTimeoutMs: 10_000 });
        expect(result).toMatchObject({ ok: false, committed: false });
        expect(enters).toBe(1);
        expect((result as { message: string }).message).not.toContain("still in its input, unsent");
      });

      // As startup owns its own paste: Claude's lone label whatever count it shows (2.1.330 showed one that didn't match).
      it("presses the guarded Enter on its own lone label with a different count, with nothing typed since", async () => {
        Object.assign(fakeTmux, { lastClientActivity: vi.fn(async () => null) });
        composer = () => enters < 2 ? drawn("[Pasted text #1 +163 lines]") : drawn();
        const svc = service();
        confirmsAfterEnter(svc, 2);
        expect(await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "limit" })).toMatchObject({ ok: true, changed: true });
        expect(enters).toBe(2);
      });

      // The successor's own question, opened while the box is read, stops the Enter: it never goes onto the question.
      it("presses nothing when the successor's question opens while its box is being read", async () => {
        Object.assign(fakeTmux, { lastClientActivity: vi.fn(async () => null) });
        let asked = false;
        Object.assign(fakeTmux, { capturePaneContent: vi.fn(async () => {
          const row = openSwitch();
          if (!asked && row?.successor_generation && enters >= 1) {
            asked = true;
            db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body, tags)
              VALUES ('q-ask', ?, ?, ?, 'lead@seat-rig', 'pending', 'Allow Bash(ls)?', ?)`).run(new Date(clock).toISOString(), new Date(clock).toISOString(), SEAT,
              JSON.stringify(["runner-permission", `permission-node:${nodeId}`, `permission-generation:${row.successor_generation}`, "permission-native-hook:claude-code",
                `permission-answer-by:${new Date(clock + 3_600_000).toISOString()}`]));
          }
          return label();
        }) });
        await service().setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "limit", confirmTimeoutMs: 10_000 });
        expect(asked).toBe(true);
        expect(enters).toBe(1);
      });

      it("presses nothing on a label when the terminal's last activity can't be read", async () => {
        Object.assign(fakeTmux, { lastClientActivity: undefined });
        composer = () => label();
        await service().setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "limit", confirmTimeoutMs: 10_000 });
        expect(enters).toBe(1);
      });
    });

    it("leaves a Codex successor's handover as it was: no look and one Enter", async () => {
      db.prepare("UPDATE nodes SET runtime = 'claude-code', codex_config_profile = NULL WHERE id = ?").run(nodeId);
      const svc = service();
      confirmsAfterEnter(svc, 1);
      expect(await svc.setRuntime({ seatRef: SEAT, runtime: "codex", reason: "limit" })).toMatchObject({ ok: true, changed: true });
      expect(order).toEqual(["paste", "enter"]);
      expect((fakeTmux as unknown as { capturePaneContent: ReturnType<typeof vi.fn> }).capturePaneContent).not.toHaveBeenCalled();
    });
  });

  describe("launch_wrapper runtime-switch guard and carry", () => {
    it("refuses a wrapped Pi-to-Claude switch in dry-run and execution before side effects", async () => {
      db.prepare("UPDATE nodes SET runtime = 'pi' WHERE id = ?").run(nodeId);
      rigRepo.setNodeLaunchWrapper(nodeId, ["rtk", "--wrap"]);
      const svc = service();
      for (const dryRun of [true, false]) {
        const result = await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "try-claude", dryRun });
        expect(result).toMatchObject({ ok: false, code: "runtime_switch_failed" });
        expect((result as { message: string }).message).toMatch(/wrapped Pi seat to Claude Code/i);
        expect(openSwitch()).toBeUndefined();
        expect(fakeTmux.createSession).not.toHaveBeenCalled();
        expect(nodeRow().runtime).toBe("pi");
        expect(rigRepo.getRig(rigRepo.listRigs()[0]!.id)?.nodes[0]?.launchWrapper).toEqual(["rtk", "--wrap"]);
      }
    });

    it("accepts switching a wrapped Codex seat to Claude Code in the dry run, and the real switch hands the Claude successor the same wrapper", async () => {
      rigRepo.setNodeLaunchWrapper(nodeId, ["rtk", "--to-claude"]);
      // The dry run reports acceptance, as execution does, and changes nothing.
      expect(await service().setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "try-claude", dryRun: true }))
        .toMatchObject({ ok: true, dryRun: true, changed: true, from: "codex", to: "claude-code" });
      expect(openSwitch()).toBeUndefined();
      expect(fakeTmux.createSession).not.toHaveBeenCalled();
      const target = adapter("claude-code");
      const svc = service({ runtimeAdapters: { "claude-code": target } }); successorConfirms(svc);
      expect(await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "try-claude" })).toMatchObject({ ok: true, changed: true });
      expect(vi.mocked(target.launchHarness).mock.calls[0]?.[0]).toMatchObject({ nodeId, launchWrapper: ["rtk", "--to-claude"] });
      expect(rigRepo.getRig(rigRepo.listRigs()[0]!.id)?.nodes[0]?.launchWrapper).toEqual(["rtk", "--to-claude"]);
    });

    it("carries launch_wrapper onto a Codex successor (same-runtime account switch) and preserves it on the node row", async () => {
      rigRepo.setNodeLaunchWrapper(nodeId, ["rtk", "--codex-carry"]);
      const codexAdapter = adapter("codex");
      const svc = service({
        runtimeAdapters: { codex: codexAdapter, "claude-code": adapter("claude-code") },
      });
      onSleep = () => {
        const row = openSwitch();
        if (row?.phase !== "preparing") return;
        if (!handoverTyped()) return;
        svc.confirm({ seatRef: SEAT, switchId: row.id, note: "ready", actorSession: SEAT, generation: row.successor_generation });
      };
      const altHome = path.join(home, "alt-codex-home");
      fs.mkdirSync(altHome, { recursive: true });
      const result = await svc.setRuntime({
        seatRef: SEAT,
        runtime: "codex",
        accountHome: altHome,
        reason: "switch-account",
      });
      expect(result).toMatchObject({ ok: true, changed: true });
      expect(vi.mocked(codexAdapter.launchHarness).mock.calls[0]?.[0]).toMatchObject({
        nodeId,
        launchWrapper: ["rtk", "--codex-carry"],
      });
      expect(rigRepo.getRig(rigRepo.listRigs()[0]!.id)?.nodes[0]?.launchWrapper).toEqual(["rtk", "--codex-carry"]);
    });

    it("fails closed before side effects when stored launch_wrapper is corrupt", async () => {
      const origListWindows = fakeTmux.listWindows;
      fakeTmux.listWindows = vi.fn(async (name: string) => {
        db.prepare("UPDATE nodes SET launch_wrapper = ? WHERE id = ?").run("{corrupt", nodeId);
        return origListWindows(name);
      });
      const altHome = path.join(home, "alt-codex-home-2");
      fs.mkdirSync(altHome, { recursive: true });
      const result = await service().setRuntime({
        seatRef: SEAT,
        runtime: "codex",
        accountHome: altHome,
        reason: "switch-account",
      });
      expect(result).toMatchObject({
        ok: false,
        code: "runtime_switch_failed",
        committed: false,
      });
      expect((result as { message: string }).message).toMatch(/launch_wrapper/);
      expect(openSwitch()).toBeUndefined();
      expect(fakeTmux.createSession).not.toHaveBeenCalled();
    });
  });
});
