// Reuses the released handover fixture. Process startup and pane bytes are modeled; no native Claude.
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { verifyClaudePaneProcess } from "../src/domain/native-process-lineage.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import type { ClaudeLaunchTarget } from "../src/domain/claude-managed-launch.js";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const observations: unknown[] = [];
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { DiscoveryRepository } from "../src/domain/discovery-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SeatHandoverService } from "../src/domain/seat-handover-service.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import type { ReadinessResult, RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { AppliedLaunchObservationStore } from "../src/domain/applied-launch-observation-store.js";
import { observeClaudePermission, observeCodexSandbox } from "../src/domain/permission-drift.js";
import { ensureSeatSkillPlugin, seatSkillLocation, seatSkillPaths } from "../src/domain/seat-skill-storage.js";
import { reconcileSkillLoadout, resolvePluginSkills } from "../src/domain/skill-catalog.js";
import { type OccupantInvalidator } from "../src/domain/occupant-invalidator.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { seatDeliveryGuardSchema } from "../src/db/migrations/087_seat_delivery_guard.js";
import { ContextMonitor } from "../src/domain/context-monitor.js";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";
import { autoScreen, binary, rotatedToken, rowsWith, startedAt, token } from "./helpers/claude-sweeper-seat.js";

describe("Claude fresh in-place handover readiness", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let discoveryRepo: DiscoveryRepository;
  let eventBus: EventBus;
  let hasSession: ReturnType<typeof vi.fn>;
  let createSession: ReturnType<typeof vi.fn>;
  let listPanes: ReturnType<typeof vi.fn>;
  let killSession: ReturnType<typeof vi.fn>;
  let respawnPane: ReturnType<typeof vi.fn>;
  let setRemainOnExit: ReturnType<typeof vi.fn>;
  let signalPaneProcess: ReturnType<typeof vi.fn>;
  let isPaneDead: ReturnType<typeof vi.fn>;
  let sendText: ReturnType<typeof vi.fn>;
  let sendKeys: ReturnType<typeof vi.fn>;
  let capturePaneScreen: ReturnType<typeof vi.fn>;
  let launchHarness: ReturnType<typeof vi.fn>;
  let checkReady: ReturnType<typeof vi.fn>;
  let readSidecar: ReturnType<typeof vi.fn>;
  let captureCodexThreadId: ReturnType<typeof vi.fn>;
  let claudeProcessStartedAt: ((sessionName: string) => Promise<string | null>) | undefined;
  let invalidateRetiringOccupant: ReturnType<typeof vi.fn>;
  let declareOccupantSwap: ReturnType<typeof vi.fn>;
  let resolvePredecessorRecap: ReturnType<typeof vi.fn>;
  let getDefaultShell: ReturnType<typeof vi.fn>;
  let getPaneCommand: ReturnType<typeof vi.fn>;
  let service: SeatHandoverService;

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(db);
    sessionRegistry = new SessionRegistry(db);
    discoveryRepo = new DiscoveryRepository(db);
    eventBus = new EventBus(db);
    hasSession = vi.fn(async () => true);
    createSession = vi.fn(async () => ({ ok: true }));
    listPanes = vi.fn(async () => [{ id: "%9", index: 0, cwd: "/project", width: 80, height: 24, active: true }]);
    killSession = vi.fn(async () => ({ ok: true }));
    respawnPane = vi.fn(async () => ({ ok: true }));
    setRemainOnExit = vi.fn(async () => ({ ok: true }));
    signalPaneProcess = vi.fn(async () => ({ ok: true }));
    isPaneDead = vi.fn(async () => true); // cutover: retiree exits gracefully on SIGTERM
    sendText = vi.fn(async () => ({ ok: true }));
    sendKeys = vi.fn(async () => ({ ok: true }));
    capturePaneScreen = vi.fn(async () => "predecessor screen tail");
    // B1 — a fresh successor is launched into a live agent (launchHarness +
    // readiness) with a scraped resume token (B2 launched-mode).
    launchHarness = vi.fn(async () => ({
      ok: true,
      resumeToken: "codex-launch-tok",
      resumeType: "codex_id",
      appliedLaunch: observeCodexSandbox(" -s workspace-write"),
    }));
    checkReady = vi.fn(async () => ({ ready: true }));
    // B2 — discovered-mode derive-helper deps (Codex thread-id capturer by default).
    readSidecar = vi.fn(() => ({ ok: true, data: { session_id: "claude-sid-123" } }));
    captureCodexThreadId = vi.fn(async () => "codex-discovered-tok");
    claudeProcessStartedAt = undefined;
    invalidateRetiringOccupant = vi.fn();
    declareOccupantSwap = vi.fn();
    resolvePredecessorRecap = vi.fn(() => ({ unavailableReason: "test default: no record" }));
    // KI-14: healthy default — the respawned pane comes up as a blank shell.
    getDefaultShell = vi.fn(async () => "/bin/zsh");
    getPaneCommand = vi.fn(async () => "zsh");
    service = newService();
  });

  afterEach(() => {
    db.close();
    vi.useRealTimers();
  });

  function tmux(): TmuxAdapter {
    return { hasSession, createSession, listPanes, killSession, respawnPane, setRemainOnExit, signalPaneProcess, isPaneDead, sendText, sendKeys, capturePaneScreen, getDefaultShell, getPaneCommand,
      getSessionEnv: async () => undefined, setSessionEnv: async () => {}, unsetSessionEnv: async () => {} } as unknown as TmuxAdapter;
  }

  function codexAdapter(): RuntimeAdapter {
    return { runtime: "codex", launchHarness, checkReady } as unknown as RuntimeAdapter;
  }

  function newService(adapter: TmuxAdapter = tmux(), occupantInvalidator: OccupantInvalidator = { invalidateRetiringOccupant }): SeatHandoverService {
    return new SeatHandoverService({
      db,
      rigRepo,
      sessionRegistry,
      discoveryRepo,
      eventBus,
      tmuxAdapter: adapter,
      now: () => new Date("2026-04-24T18:30:00.000Z"),
      newSuccessorId: () => "01SUCCID0",
      runtimeAdapters: { codex: codexAdapter() },
      contextUsageStore: { readSidecar } as never,
      resumeTokenCapturer: { captureCodexThreadId } as never,
      ...(claudeProcessStartedAt ? { claudeProcessStartedAt } : {}),
      occupantInvalidator,
      activityOracle: { declareOccupantSwap },
      predecessorRecapResolver: resolvePredecessorRecap as never,
      readinessTimeoutMs: 50,
      sleep: async () => {},
    });
  }

  function seedSeat(opts?: { rigName?: string; runtime?: string; withSession?: boolean; model?: string; codexConfigProfile?: string; effort?: string }) {
    const rig = rigRepo.createRig(opts?.rigName ?? "seat-rig");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: opts?.runtime ?? "codex", cwd: "/project", model: opts?.model, codexConfigProfile: opts?.codexConfigProfile, effort: opts?.effort });
    let sessionId: string | null = null;
    if (opts?.withSession !== false) {
      const session = sessionRegistry.registerSession(node.id, `dev-impl@${rig.name}`);
      sessionRegistry.updateStatus(session.id, "running");
      sessionRegistry.updateStartupStatus(session.id, "ready", "2026-04-20T12:00:00Z");
      sessionRegistry.updateBinding(node.id, { tmuxSession: `dev-impl@${rig.name}`, tmuxPane: "%0" });
      sessionId = session.id;
    }
    return { rig, node, sessionId };
  }

  it.each(["idle", "unknown", "unreadable", "one-turn", "retirement-fails", "cleanup-untouched", "extra-window", "commit-fails", "tenure-write-fails",
    "swap-lost-before", "swap-lost-after", "swap-lost-unreadable", "reverse-lost-after", "post-commit-failure", "interrupted-exchange",
    "unaccounted-stage", "transcript-moved", "neighbor-active-before-exchange", "recorded-stage-other-window",
    "neighbor-unreadable-membership", "neighbor-active-after-exchange",
    "startup-before-commit", "startup-after-commit", "startup-ambiguous"] as const)("keeps the incumbent across A → B → C (%s)", async mode => {
    const { rig, node, sessionId } = seedSeat({ runtime: "claude-code" });
    const seat = "dev-impl@seat-rig";
    const a = "11111111-1111-4111-8111-111111111111";
    const b = "22222222-2222-4222-8222-222222222222";
    const c = "33333333-3333-4333-8333-333333333333";
    if (!sessionId) throw new Error("No fixture session");
    sessionRegistry.updateResumeToken(sessionId, "claude_id", a, "scrape");
    const root = mkdtempSync(join(tmpdir(), "openrig-claude-fork-"));
    const projects = join(root, "projects", "fixture-project");
    if (mode !== "unknown") mkdirSync(projects, { recursive: true });
    if (mode === "unreadable") symlinkSync(`${b}.jsonl`, join(projects, `${b}.jsonl`));
    vi.stubEnv("CLAUDE_CONFIG_DIR", root);
    let paneCounter = 0;
    const panes = new Map([[seat, "%0"]]);
    const stageEnv = new Map<string, string>();
    const retired: string[] = [];
    let locationUnreadable = false;
    let neighborActive = false;
    const unreadableMembership = mode === "swap-lost-unreadable" || mode === "neighbor-unreadable-membership";
    const lostForwardReply = mode === "swap-lost-after" || mode === "neighbor-active-after-exchange" || unreadableMembership;
    const recordedStage = mode === "interrupted-exchange" || mode === "recorded-stage-other-window";
    const stageHasNeighbor = () => mode === "extra-window" && paneCounter === 2;
    const target = tmux();
    target.listSessions = async () => [...panes.keys()].map(name => ({ name, windows: 1, created: "", attached: false }));
    target.probeSession = async (name) => ({ state: panes.has(name) ? "present" : "absent" });
    target.createSession = async (name, _cwd, env) => {
      expect(panes.has(name)).toBe(false);
      panes.set(name, `%${++paneCounter}`);
      stageEnv.clear();
      for (const [key, value] of Object.entries(env ?? {})) if (value !== undefined) stageEnv.set(key, value);
      return { ok: true };
    };
    target.listPanes = async (name, allWindows) => {
      if (locationUnreadable && name === seat) throw new Error("fixture tmux observation unavailable");
      const id = panes.get(name);
      if (mode === "cleanup-untouched" && paneCounter > 1 && name !== seat && id === "%1") return [];
      const pane = (id: string, active = true) => ({ id, index: 0, cwd: "/project", width: 80, height: 24, active });
      if (id && name === seat && neighborActive) {
        if (mode === "recorded-stage-other-window") return allWindows ? [pane("%98"), pane(id)] : [pane("%98")];
        return [pane("%98"), pane(id, false)];
      }
      return !id ? [] : [pane(id), ...(allWindows && name !== seat && stageHasNeighbor() ? [pane("%99")] : [])];
    };
    target.listWindows = async () => [
      { index: 0, name: "staging", panes: 1, active: true },
      { index: 1, name: "neighbor", panes: 1, active: false },
    ];
    target.setSessionEnv = async (_name, key, value) => { stageEnv.set(key, value); };
    target.getSessionEnv = async (_name, key) => stageEnv.get(key);
    target.adoptRuntimeSwitchStaging = async ({ stagingSession, pane }) => panes.get(stagingSession) === pane
      ? { ok: true } : { ok: false, message: "fixture staging pane changed" };
    target.swapRuntimeSwitchPanes = async ({ canonicalSession, stagingSession, canonicalPane, stagedPane, restoreClaudeFork }) => {
      expect(panes.get(canonicalSession)).toBe(canonicalPane);
      expect(panes.get(stagingSession)).toBe(stagedPane);
      const forward = paneCounter === 2 && stagedPane === "%2";
      const lost = { ok: false as const, code: "runtime_switch_target_changed", message: "fixture exchange reply lost" };
      if (forward && (mode === "swap-lost-before" || mode === "neighbor-active-before-exchange")) return lost;
      if (!forward && neighborActive && !restoreClaudeFork) {
        return { ok: false, code: "runtime_switch_target_changed", message: "fixture reverse exchange refused with an active neighbouring pane" };
      }
      panes.set(canonicalSession, stagedPane);
      panes.set(stagingSession, canonicalPane);
      if (forward && unreadableMembership) locationUnreadable = true;
      if (forward && mode === "neighbor-active-after-exchange") neighborActive = true;
      if (forward && lostForwardReply || paneCounter === 2 && stagedPane === "%1"
        && (mode === "reverse-lost-after" || mode === "neighbor-active-after-exchange")) return lost;
      return { ok: true };
    };
    target.killSession = async (name) => {
      expect(name).not.toBe(seat);
      const pane = panes.get(name);
      retired.push(pane ?? "missing");
      if (mode === "retirement-fails" && pane === "%1") return { ok: false, message: "fixture cleanup failure" };
      panes.delete(name);
      return { ok: true };
    };
    target.finishLaunchBinding = () => {};
    target.setRuntimeSwitchEnvironment = () => {
      if (mode === "post-commit-failure" && paneCounter === 2) throw new Error("fixture post-commit observation failed");
      return Promise.resolve({ ok: true });
    };
    const committed = mode === "one-turn" || mode === "retirement-fails" || mode === "cleanup-untouched"
      || mode === "extra-window" || mode === "transcript-moved" || mode === "post-commit-failure";
    const commitFails = mode === "commit-fails" || mode === "reverse-lost-after" || mode === "tenure-write-fails";
    let bWritten = false;
    let missing = false;
    const native: Pick<RuntimeAdapter, "runtime" | "launchHarness" | "checkReady"> = {
      runtime: "claude-code",
      async launchHarness(binding, opts) {
        expect(binding.tmuxSession).not.toBe(seat);
        expect(opts.name).toBe(seat);
        expect(opts.forkSource?.value).toBe(paneCounter === 1 ? a : b);
        missing = paneCounter > 1 && !bWritten;
        if (paneCounter > 1 && committed) {
          writeFileSync(join(projects, `${c}.jsonl`), JSON.stringify({ type: "user", sessionId: c }) + "\n");
        }
        if (paneCounter > 1 && mode === "transcript-moved") {
          writeFileSync(join(projects, `${b}.jsonl`), '{"type":"user","message":"new input"}\n', { flag: "a" });
        }
        return { ok: true, resumeType: "claude_id", resumeToken: paneCounter === 1 ? b : c };
      },
      async checkReady() { return missing ? { ready: false, reason: "Claude could not reopen the source conversation" } : { ready: true }; },
    };
    const handover = new SeatHandoverService({ db, rigRepo, sessionRegistry, discoveryRepo, eventBus,
      tmuxAdapter: target, runtimeAdapters: { "claude-code": native as RuntimeAdapter },
      readinessTimeoutMs: 1, sleep: async () => {} });
    try {
      const observationStore = new AppliedLaunchObservationStore(db);
      const permission = observeClaudePermission("acceptEdits");
      const oldGeneration = sessionRegistry.currentOccupantTenure(node.id)!.generationUuid;
      expect(observationStore.recordGeneration(oldGeneration, permission)).toBe(true);

      let skillCopy: { file: string; bytes: string; manifest: string; manifestBytes: string } | undefined;
      if (mode === "idle") {
        vi.stubEnv("OPENRIG_HOME", root);
        const core = join(root, "plugins", "openrig-core");
        mkdirSync(join(core, ".claude-plugin"), { recursive: true });
        writeFileSync(join(core, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "openrig-core", version: "0.7.9" }));
        mkdirSync(join(core, "skills", "alpha"), { recursive: true });
        const bytes = "---\nname: alpha\ndescription: The alpha skill.\n---\n\nUse it.\n";
        writeFileSync(join(core, "skills", "alpha", "SKILL.md"), bytes);
        db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, '[]', '[]', 'claude-code')")
          .run(node.id, JSON.stringify([{ category: "plugin", absolutePath: core }]));
        const paths = seatSkillPaths({ rigId: rig.id, logicalId: "dev.impl", runtime: "claude-code" });
        ensureSeatSkillPlugin(paths);
        const loadout = reconcileSkillLoadout({
          loadout: { catalogRoot: root, catalogRevision: null, catalogDigest: null, projectSelectionDeclared: false, projectSelection: [],
            entries: resolvePluginSkills({ pluginId: "openrig-core", pluginRoot: core, runtime: "claude-code" }).entries },
          runtime: "claude-code", cwd: paths.root, apply: true, topologyOwner: seat, location: seatSkillLocation(paths),
        });
        expect(loadout.errors).toEqual([]);
        skillCopy = { file: join(paths.skillsRoot, "alpha", "SKILL.md"), bytes, manifest: paths.manifestPath,
          manifestBytes: readFileSync(paths.manifestPath, "utf8") };
      }

      const first = await handover.handover({ seatRef: seat, source: `fork:${seat}`, reason: "fork A to B" });
      expect(first).toMatchObject({ ok: true, result: { sourceOutcome: {
        claudeFork: { source: "reopened", successor: mode === "unknown" || mode === "unreadable" ? "unknown" : "interactive_only" },
      } } });
      expect(retired).toEqual(["%0"]);
      expect(panes.get(seat)).toBe("%1");
      expect(observationStore.recordGeneration(oldGeneration, permission)).toBe(false);
      const incumbentGeneration = sessionRegistry.currentOccupantTenure(node.id)!.generationUuid;
      const incumbentSession = sessionRegistry.findResumeContextByName(seat)?.sessionId;
      expect(observationStore.recordGeneration(incumbentGeneration, permission)).toBe(true);
      const deferred = expect.stringContaining("OpenRig kept its openrig-core skill copies during the staged fork");
      if (skillCopy) {
        expect(first).toMatchObject({ result: { warnings: expect.arrayContaining([deferred]) } });
        expect(readFileSync(skillCopy.file, "utf8")).toBe(skillCopy.bytes);
        expect(readFileSync(skillCopy.manifest, "utf8")).toBe(skillCopy.manifestBytes);
      }
      if (committed || commitFails || lostForwardReply || mode === "swap-lost-before" || mode === "neighbor-active-before-exchange") {
        writeFileSync(join(projects, `${b}.jsonl`), JSON.stringify({ type: "user", sessionId: b }) + "\n");
        bWritten = true;
      }
      if (mode === "tenure-write-fails") {
        db.exec(`
          CREATE TEMP TRIGGER refuse_fixture_tenure BEFORE INSERT ON occupant_tenures
          BEGIN SELECT RAISE(ABORT, 'fixture tenure write failed'); END;
        `);
      } else if (commitFails) {
        vi.spyOn(sessionRegistry, "registerClaimedSession").mockImplementationOnce(() => { throw new Error("fixture commit failure"); });
      }
      neighborActive = mode === "neighbor-active-before-exchange" || mode === "neighbor-unreadable-membership"
        || mode === "recorded-stage-other-window";
      if (mode === "startup-before-commit" || mode === "startup-after-commit" || mode === "startup-ambiguous") {
        const stage = `openrig-fork-${node.id.toLowerCase()}-11111111-1111-4111-8111-111111111111`;
        const afterCommit = mode === "startup-after-commit";
        // A crash left the exchange applied. Before commit the database still binds the predecessor.
        panes.set(seat, afterCommit ? "%1" : "%2");
        panes.set(stage, afterCommit ? "%0" : "%1");
        stageEnv.clear();
        stageEnv.set("OPENRIG_HANDOVER_FORK_STAGE", JSON.stringify({
          canonical: seat, predecessorSessionId: afterCommit ? sessionId : incumbentSession,
          predecessorPane: afterCommit ? "%0" : "%1", generation: afterCommit ? incumbentGeneration : "fixture-reserved",
        }));
        stageEnv.set("OPENRIG_HANDOVER_FORK_PANE", afterCommit ? "%1" : mode === "startup-ambiguous" ? "%3" : "%2");
        const warnings = await handover.recoverInterruptedClaudeForks();
        const ambiguous = mode === "startup-ambiguous";
        expect(warnings).toEqual(ambiguous ? [expect.stringContaining(stage)] : []);
        expect(panes.get(seat)).toBe(ambiguous ? "%2" : "%1");
        expect(sessionRegistry.getBindingForNode(node.id)?.tmuxPane).toBe("%1");
        expect(panes.get(stage)).toBe(ambiguous ? "%1" : undefined);
        expect(sessionRegistry.findResumeContextByName(seat)?.sessionId).toBe(incumbentSession);
        expect(retired).toEqual(ambiguous ? ["%0"] : ["%0", afterCommit ? "%0" : "%2"]);
        expect(await handover.recoverInterruptedClaudeForks()).toEqual(warnings);
        expect(sendText).not.toHaveBeenCalled();
        expect(respawnPane).not.toHaveBeenCalled();
        return;
      }
      if (recordedStage) {
        const recorded = sessionRegistry.findResumeContextByName(seat);
        if (!recorded) throw new Error("No committed fixture fork");
        // The exchange moved the panes before the seat binding was committed.
        panes.set(seat, "%2");
        panes.set(`openrig-fork-${node.id.toLowerCase()}`, "%1");
        paneCounter = 2;
        stageEnv.set("OPENRIG_HANDOVER_FORK_STAGE", JSON.stringify({
          canonical: seat, predecessorSessionId: recorded.sessionId, predecessorPane: "%1", generation: "fixture-reserved",
        }));
        stageEnv.set("OPENRIG_HANDOVER_FORK_PANE", "%2");
      }
      const oldStage = `openrig-fork-${node.id.toLowerCase()}`;
      if (mode === "unaccounted-stage") {
        panes.set(oldStage, "%99");
        stageEnv.clear();
      }
      const second = await handover.handover({ seatRef: seat, source: `fork:${seat}`, reason: "fork B to C" });
      expect(second.ok).toBe(committed && mode !== "post-commit-failure");
      if (mode === "tenure-write-fails") {
        expect(second).toMatchObject({ ok: false, code: "handover_commit_failed",
          message: expect.stringContaining("reserved occupant generation could not be registered"),
          guidance: expect.stringContaining("current conversation and seat binding were kept") });
        expect(sessionRegistry.findResumeContextByName(seat)?.sessionId).toBe(incumbentSession);
      }
      if (second.ok) expect(second).toMatchObject({ result: { sourceOutcome: { claudeFork: { successor: "stored" } } } });
      if (mode === "post-commit-failure") {
        expect(second).toMatchObject({ ok: false, guidance: expect.stringContaining("successor is already bound") });
        expect(sessionRegistry.currentOccupantTenure(node.id)?.generationUuid).not.toBe(incumbentGeneration);
        expect([...panes.values()]).toContain("%1");
      }
      if (mode === "retirement-fails") expect(second).toMatchObject({ result: {
        sideEffects: { departingProcess: "ended-graceful",
          stagingCleanup: { state: "leftover", detail: "fixture cleanup failure" } },
        warnings: expect.arrayContaining([expect.stringContaining("fixture cleanup failure")]),
      } });
      if (mode === "cleanup-untouched") expect(second).toMatchObject({ result: { sideEffects: {
        departingProcess: "not-touched", stagingCleanup: { state: "leftover", detail: expect.stringContaining("changed before cleanup") },
      } } });
      if (mode === "extra-window") expect(second).toMatchObject({ result: { sideEffects: {
        departingProcess: "not-touched", stagingCleanup: { state: "leftover", detail: expect.stringMatching(/%99.*neighbor/) },
      } } });
      if (unreadableMembership) {
        expect(second).toMatchObject({ ok: false, guidance: expect.stringContaining("both panes were left running") });
        expect([...panes.values()]).toContain("%1");
      } else if (lostForwardReply || mode === "swap-lost-before" || mode === "neighbor-active-before-exchange" || mode === "reverse-lost-after") {
        expect(second).toMatchObject({ ok: false, guidance: expect.stringContaining("current conversation and seat binding were kept") });
      }
      if (mode === "unaccounted-stage") {
        expect(panes.get(oldStage)).toBe("%99");
        expect(second).toMatchObject({ ok: false, message: expect.stringContaining("reopen"),
          warnings: expect.arrayContaining([expect.stringContaining(`"${oldStage}" (panes: %99)`)]) });
      }
      if (mode === "transcript-moved") expect(second).toMatchObject({ result: {
        warnings: expect.arrayContaining([expect.stringContaining(join(projects, `${b}.jsonl`))]),
      } });
      expect(observationStore.recordGeneration(incumbentGeneration, permission)).toBe(!committed);
      if (skillCopy) {
        expect(second).toMatchObject({ ok: false, warnings: expect.arrayContaining([deferred]) });
        expect(readFileSync(skillCopy.file, "utf8")).toBe(skillCopy.bytes);
        expect(readFileSync(skillCopy.manifest, "utf8")).toBe(skillCopy.manifestBytes);
      }
      expect(sessionRegistry.getBindingForNode(node.id)?.tmuxPane).toBe(committed ? "%2" : "%1");
      if (!committed) expect(sessionRegistry.currentOccupantTenure(node.id)?.generationUuid).toBe(incumbentGeneration);
      expect(panes.get(seat)).toBe(committed || unreadableMembership ? "%2" : "%1");
      expect(retired).toEqual(recordedStage ? ["%0", "%2", "%3"]
        : mode === "cleanup-untouched" || mode === "extra-window" || unreadableMembership || mode === "post-commit-failure"
          ? ["%0"] : ["%0", committed ? "%1" : "%2"]);
      expect(sendText).not.toHaveBeenCalled();
      expect(respawnPane).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });


  it.each(["abandon", "commit", "commit-with-neighbor"] as const)("proves wrapped Claude readiness during and after a staged fork (%s)", async outcome => {
    const { rig, node, sessionId } = seedSeat({ runtime: "claude-code" });
    if (!sessionId) throw new Error("No fixture session");
    const name = "dev-impl@seat-rig";
    const root = mkdtempSync(join(tmpdir(), "openrig-fork-readiness-"));
    const panes = new Map([[name, "%0"]]);
    let canonicalLayout: "single" | "neighbor-active" | "bound-missing" = "single";
    const slot = (target: string) => target === name && canonicalLayout !== "single" ? "%9"
      : target.startsWith("%") ? target : panes.get(target);
    const running = new Set<string>();
    const target = tmux();
    target.listSessions = async () => [];
    target.createSession = async (session) => { panes.set(session, "%1"); return { ok: true }; };
    target.listPanes = async (session) => {
      const id = panes.get(session);
      if (!id) return [];
      const pane = (id: string, index: number, active: boolean) => ({ id, index, cwd: root, width: 80, height: 24, active });
      if (session !== name || canonicalLayout === "single") return [pane(id, 0, true)];
      return [...(canonicalLayout === "bound-missing" ? [] : [pane(id, 0, false)]), pane("%9", 1, true)];
    };
    target.setSessionEnv = async () => {};
    target.killSession = async (session) => { panes.delete(session); return { ok: true }; };
    target.finishLaunchBinding = () => {};
    target.getPaneCommand = async (value) => running.has(slot(value) ?? "") ? "sh" : "bash";
    target.capturePaneContent = target.capturePaneScreen = async (value) => slot(value) === "%9" ? "neighbor$ " : autoScreen;
    target.getPanePid = async (value) => slot(value) === "%0" ? 100 : 200;
    target.sendShellCommand = async (session) => {
      running.add(panes.get(session)!);
      return { ok: true };
    };
    target.sendText = target.sendShellCommand;
    target.swapRuntimeSwitchPanes = async ({ stagingSession }) => {
      if (outcome === "abandon") return { ok: false, code: "fixture_failure", message: "fixture exchange refused" };
      panes.set(name, "%1");
      panes.set(stagingSession, "%0");
      return { ok: true };
    };
    let successorToken = rotatedToken;
    let successorStartedAt = startedAt;
    const listProcesses = async () => [
      ...(running.has("%0") ? rowsWith({ command: `${binary} --session-id ${token}` }) : []),
      ...(running.has("%1") ? rowsWith({ command: `${binary} --session-id ${successorToken}`, startedAt: successorStartedAt })
        .map(row => ({ ...row, pid: row.pid + 100, ppid: row.ppid === 1 ? 1 : row.ppid + 100, pgid: row.pgid + 100, tpgid: row.tpgid + 100 })) : []),
    ];
    let nextToken = token;
    const newAdapter = () => new ClaudeCodeAdapter({ tmux: target, listProcesses, sleep: async () => {}, sessionIdFactory: () => nextToken,
      claudeManagedLaunch: { accountHome: () => undefined, selectedStatePath: () => undefined,
        prepare: async () => ({ command: (args: readonly string[]) => args.join(" "),
        assertCurrent: () => {}, configDir: root, executable: binary, executableIsScript: false }) } as never,
      fsOps: { exists: () => false, readFile: () => "", writeFile: () => {}, mkdirp: () => {}, copyFile: () => {} } });
    const adapter = newAdapter();
    const bound = () => ({ ...sessionRegistry.getBindingForNode(node.id)!, cwd: root,
      launchGeneration: sessionRegistry.currentOccupantTenure(node.id)!.generationUuid });
    const monitor = new ContextMonitor(db, new ContextUsageStore(db, { stateDir: root, codexHomeDir: root }), undefined, undefined,
      { "claude-code": adapter });
    const startupStatus = (id: string) =>
      (db.prepare("SELECT startup_status FROM sessions WHERE id = ?").get(id) as { startup_status: string }).startup_status;
    let duringStage: string | undefined;
    const checkReady = adapter.checkReady.bind(adapter);
    const readStaged = vi.spyOn(adapter, "checkReady").mockImplementation(async (binding, options) => {
      if (binding.tmuxSession !== name && duringStage === undefined) {
        sessionRegistry.updateStartupStatus(sessionId, "failed");
        eventBus.emit({ type: "node.startup_failed", rigId: rig.id, nodeId: node.id, sessionId,
          error: "fixture startup failed", requestedResumeToken: token, requestedResumeType: "claude_id" });
        await monitor.pollOnce();
        duringStage = startupStatus(sessionId);
      }
      return checkReady(binding, options);
    });
    vi.stubEnv("CLAUDE_CONFIG_DIR", root);
    try {
      expect(await adapter.launchHarness({ ...bound(), permissionMode: "auto" }, { name })).toMatchObject({ ok: true });
      sessionRegistry.updateResumeToken(sessionId, "claude_id", token, "scrape");
      expect(await adapter.checkReady(bound())).toEqual({ ready: true });
      nextToken = rotatedToken;
      const handover = new SeatHandoverService({ db, rigRepo, sessionRegistry, discoveryRepo, eventBus, tmuxAdapter: target,
        runtimeAdapters: { "claude-code": adapter }, readinessTimeoutMs: 1, sleep: async () => {} });

      const fork = await handover.handover({ seatRef: name, source: `fork:${name}`, reason: "fixture fork" });
      expect(fork.ok).toBe(outcome !== "abandon");
      const current = sessionRegistry.findResumeContextByName(name)!;
      sessionRegistry.updateStartupStatus(current.sessionId, "attention_required");
      await monitor.pollOnce();
      expect({ duringStage, afterStage: startupStatus(current.sessionId) }).toEqual({ duringStage: "ready", afterStage: "ready" });
      expect(await adapter.checkReady(bound())).toEqual({ ready: true });
      if (outcome === "commit-with-neighbor") {
        canonicalLayout = "neighbor-active";
        expect(await adapter.checkReady(bound())).toEqual({ ready: true });
        successorToken = token;
        expect(await adapter.checkReady(bound())).toMatchObject({ ready: false });
        successorToken = rotatedToken;
        successorStartedAt = "Mon Oct 19 09:01:00 2026";
        expect(await adapter.checkReady(bound())).toMatchObject({ ready: false });
        successorStartedAt = startedAt;
        canonicalLayout = "bound-missing";
        expect(await adapter.checkReady(bound())).toMatchObject({ ready: false });
        canonicalLayout = "single";
      }

      // An occupant whose daemon restarted has no launch record. Continue must still prove the actual recorded token.
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'claude-code')")
        .run(node.id);
      eventBus.emit({ type: "node.startup_failed", rigId: rig.id, nodeId: node.id, sessionId: current.sessionId,
        error: "consent needed", freshContextPending: true });
      const startupOrchestrator = new StartupOrchestrator({ db, sessionRegistry, eventBus, tmuxAdapter: target, listProcesses });
      const lifecycle = new SeatLifecycleService({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: target,
        startupOrchestrator, runtimeAdapters: { "claude-code": newAdapter() } });
      const continued = await lifecycle.continueStartup(name);
      expect(continued, JSON.stringify(continued)).toMatchObject({ ok: true, startupStatus: "ready" });
      expect(startupOrchestrator.pendingStartupContext(node.id, current.sessionId)).toBeNull();
    } finally {
      readStaged.mockRestore();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  // A staged Claude fork's commit only copies runtime+occupantGeneration onto the canonical session
  // (seat-handover-service.ts's finalizeWithDiscovered commit block); it never copies the successor's
  // seat-folder env (SEAT_FOLDER_ENV_NAMES, seat-launch-environment.ts:47), which includes
  // OPENRIG_PERMISSION_POLICY. So a policy change A -> B right before a staged fork leaves the
  // canonical session's stored copy at A, and a later bare respawn/new pane in that session starts stale.
  it("carries the successor's OPENRIG_PERMISSION_POLICY onto the canonical session when a staged Claude fork commits", async () => {
    const { node, sessionId } = seedSeat({ runtime: "claude-code" });
    if (!sessionId) throw new Error("No fixture session");
    const name = "dev-impl@seat-rig";
    const root = mkdtempSync(join(tmpdir(), "openrig-fork-policy-"));
    const panes = new Map([[name, "%0"]]);
    const running = new Set<string>();
    const sessionEnv = new Map<string, Map<string, string>>([[name, new Map([["OPENRIG_PERMISSION_POLICY", "policy-a"]])]]);
    const target = tmux();
    target.listSessions = async () => [];
    target.createSession = async (session, _cwd, env) => {
      panes.set(session, "%1");
      const vars = new Map<string, string>();
      for (const [key, value] of Object.entries(env ?? {})) if (value !== undefined) vars.set(key, value);
      sessionEnv.set(session, vars);
      return { ok: true };
    };
    target.listPanes = async (session) => {
      const id = panes.get(session);
      return id ? [{ id, index: 0, cwd: root, width: 80, height: 24, active: true }] : [];
    };
    target.setSessionEnv = async (session, key, value) => {
      (sessionEnv.get(session) ?? sessionEnv.set(session, new Map()).get(session)!).set(key, value);
    };
    target.getSessionEnv = async (session, key) => sessionEnv.get(session)?.get(key);
    target.killSession = async (session) => { panes.delete(session); return { ok: true }; };
    target.finishLaunchBinding = () => {};
    target.getPaneCommand = async (value) => running.has((value.startsWith("%") ? value : panes.get(value)) ?? "") ? "sh" : "bash";
    target.capturePaneContent = target.capturePaneScreen = async () => autoScreen;
    target.getPanePid = async (value) => (value.startsWith("%") ? value : panes.get(value)) === "%0" ? 100 : 200;
    target.sendShellCommand = async (session) => { running.add(panes.get(session)!); return { ok: true }; };
    target.sendText = target.sendShellCommand;
    target.swapRuntimeSwitchPanes = async ({ canonicalSession, stagingSession, canonicalPane, stagedPane }) => {
      panes.set(canonicalSession, stagedPane);
      panes.set(stagingSession, canonicalPane);
      return { ok: true };
    };
    let successorToken = rotatedToken;
    const listProcesses = async () => [
      ...(running.has("%0") ? rowsWith({ command: `${binary} --session-id ${token}` }) : []),
      ...(running.has("%1") ? rowsWith({ command: `${binary} --session-id ${successorToken}`, startedAt })
        .map(row => ({ ...row, pid: row.pid + 100, ppid: row.ppid === 1 ? 1 : row.ppid + 100, pgid: row.pgid + 100, tpgid: row.tpgid + 100 })) : []),
    ];
    let nextToken = token;
    const adapter = new ClaudeCodeAdapter({ tmux: target, listProcesses, sleep: async () => {}, sessionIdFactory: () => nextToken,
      claudeManagedLaunch: { accountHome: () => undefined, selectedStatePath: () => undefined,
        prepare: async () => ({ command: (args: readonly string[]) => args.join(" "),
        assertCurrent: () => {}, configDir: root, executable: binary, executableIsScript: false }) } as never,
      fsOps: { exists: () => false, readFile: () => "", writeFile: () => {}, mkdirp: () => {}, copyFile: () => {} } });
    const bound = () => ({ ...sessionRegistry.getBindingForNode(node.id)!, cwd: root,
      launchGeneration: sessionRegistry.currentOccupantTenure(node.id)!.generationUuid });
    vi.stubEnv("CLAUDE_CONFIG_DIR", root);
    try {
      // Give the predecessor a real native conversation to fork from.
      expect(await adapter.launchHarness({ ...bound(), permissionMode: "auto" }, { name })).toMatchObject({ ok: true });
      sessionRegistry.updateResumeToken(sessionId, "claude_id", token, "scrape");
      expect(await adapter.checkReady(bound())).toEqual({ ready: true });
      // The policy changed A -> B after the canonical session last recorded it, right before this fork.
      rigRepo.setNodePermissionPolicy(node.id, "policy-b");
      nextToken = rotatedToken;
      const handover = new SeatHandoverService({ db, rigRepo, sessionRegistry, discoveryRepo, eventBus, tmuxAdapter: target,
        runtimeAdapters: { "claude-code": adapter }, readinessTimeoutMs: 1, sleep: async () => {} });

      const fork = await handover.handover({ seatRef: name, source: `fork:${name}`, reason: "fixture fork" });

      expect(fork.ok, JSON.stringify(fork)).toBe(true);
      // The staging session (now swapped onto the former canonical pane, but that's the tmux session the
      // successor process used) recorded the new policy at creation.
      expect(sessionEnv.get(name)?.get("OPENRIG_PERMISSION_POLICY")).toBe("policy-b");
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  // A staged Claude fork's commit already succeeded (the successor is live, the predecessor is
  // retiring) by the time it reads the staging session's seat-folder env to copy forward. A rejected
  // read there must warn and keep going, not fail the whole handover: the commit cannot be undone,
  // so aborting here would only skip the best-effort snapshot and predecessor retirement that follow.
  it("warns and continues a staged Claude fork's commit when copying the successor's seat-folder env rejects", async () => {
    const { node, sessionId } = seedSeat({ runtime: "claude-code" });
    if (!sessionId) throw new Error("No fixture session");
    const name = "dev-impl@seat-rig";
    const root = mkdtempSync(join(tmpdir(), "openrig-fork-policy-reject-"));
    const panes = new Map([[name, "%0"]]);
    const running = new Set<string>();
    const sessionEnv = new Map<string, Map<string, string>>([[name, new Map([["OPENRIG_PERMISSION_POLICY", "policy-a"]])]]);
    const target = tmux();
    target.listSessions = async () => [];
    target.createSession = async (session, _cwd, env) => {
      panes.set(session, "%1");
      const vars = new Map<string, string>();
      for (const [key, value] of Object.entries(env ?? {})) if (value !== undefined) vars.set(key, value);
      sessionEnv.set(session, vars);
      return { ok: true };
    };
    target.listPanes = async (session) => {
      const id = panes.get(session);
      return id ? [{ id, index: 0, cwd: root, width: 80, height: 24, active: true }] : [];
    };
    target.setSessionEnv = async (session, key, value) => {
      (sessionEnv.get(session) ?? sessionEnv.set(session, new Map()).get(session)!).set(key, value);
    };
    target.getSessionEnv = async (session, key) => {
      if (key === "OPENRIG_PERMISSION_POLICY") throw new Error("tmux show-environment failed");
      return sessionEnv.get(session)?.get(key);
    };
    target.killSession = async (session) => { panes.delete(session); return { ok: true }; };
    target.finishLaunchBinding = () => {};
    target.getPaneCommand = async (value) => running.has((value.startsWith("%") ? value : panes.get(value)) ?? "") ? "sh" : "bash";
    target.capturePaneContent = target.capturePaneScreen = async () => autoScreen;
    target.getPanePid = async (value) => (value.startsWith("%") ? value : panes.get(value)) === "%0" ? 100 : 200;
    target.sendShellCommand = async (session) => { running.add(panes.get(session)!); return { ok: true }; };
    target.sendText = target.sendShellCommand;
    target.swapRuntimeSwitchPanes = async ({ canonicalSession, stagingSession, canonicalPane, stagedPane }) => {
      panes.set(canonicalSession, stagedPane);
      panes.set(stagingSession, canonicalPane);
      return { ok: true };
    };
    let successorToken = rotatedToken;
    const listProcesses = async () => [
      ...(running.has("%0") ? rowsWith({ command: `${binary} --session-id ${token}` }) : []),
      ...(running.has("%1") ? rowsWith({ command: `${binary} --session-id ${successorToken}`, startedAt })
        .map(row => ({ ...row, pid: row.pid + 100, ppid: row.ppid === 1 ? 1 : row.ppid + 100, pgid: row.pgid + 100, tpgid: row.tpgid + 100 })) : []),
    ];
    let nextToken = token;
    const adapter = new ClaudeCodeAdapter({ tmux: target, listProcesses, sleep: async () => {}, sessionIdFactory: () => nextToken,
      claudeManagedLaunch: { accountHome: () => undefined, selectedStatePath: () => undefined,
        prepare: async () => ({ command: (args: readonly string[]) => args.join(" "),
        assertCurrent: () => {}, configDir: root, executable: binary, executableIsScript: false }) } as never,
      fsOps: { exists: () => false, readFile: () => "", writeFile: () => {}, mkdirp: () => {}, copyFile: () => {} } });
    const bound = () => ({ ...sessionRegistry.getBindingForNode(node.id)!, cwd: root,
      launchGeneration: sessionRegistry.currentOccupantTenure(node.id)!.generationUuid });
    vi.stubEnv("CLAUDE_CONFIG_DIR", root);
    try {
      expect(await adapter.launchHarness({ ...bound(), permissionMode: "auto" }, { name })).toMatchObject({ ok: true });
      sessionRegistry.updateResumeToken(sessionId, "claude_id", token, "scrape");
      expect(await adapter.checkReady(bound())).toEqual({ ready: true });
      rigRepo.setNodePermissionPolicy(node.id, "policy-b");
      nextToken = rotatedToken;
      const handover = new SeatHandoverService({ db, rigRepo, sessionRegistry, discoveryRepo, eventBus, tmuxAdapter: target,
        runtimeAdapters: { "claude-code": adapter }, readinessTimeoutMs: 1, sleep: async () => {} });

      const fork = await handover.handover({ seatRef: name, source: `fork:${name}`, reason: "fixture fork" });

      expect(fork.ok, JSON.stringify(fork)).toBe(true);
      if (fork.ok) {
        expect(fork.result.warnings?.some(w => w.includes("seat-folder") && w.includes(name))).toBe(true);
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["classic-predecessor-history", "screen-without-predecessor-history", "new-runtime-already-ready", "running-before-claude-draws", "retained-header-before-claude-draws", "retained-frame-before-claude-draws", "retained-frame-non-chevron-prompt", "retained-frame-non-chevron-staged", "stale-wrapper-screen-unavailable", "working-wrapper-screen-unavailable", "staged-packet-screen-unavailable", "complete-staged-packet", "same-sized-different-paste", "unverifiable-packet-screen-unavailable", "working-headerless-auto-proof", "working-headerless-auto-unavailable", "working-headerless-accept-edits-unavailable", "working-headerless-bypass-unavailable",
    "fork-missing-conversation", "fork-resumes", "fork-staged-resumes",
    ...["shell", "script"].flatMap(process => ["prompt", "command"].flatMap(frame =>
      ["readable", "unreadable"].map(listing => `classic-chevron-${process}-${frame}-${listing}`))),
  ])("1544 %s", async mode => {
    const startedAtMs = Date.parse("2026-10-19T21:30:00Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(startedAtMs);
    const { node, sessionId } = seedSeat({ runtime: "claude-code" });
    const fork = mode.startsWith("fork-");
    const stagedFork = mode === "fork-staged-resumes";
    const launchWrapper = ["/fixture/grant-claude", "/fixture/seat-scratch", "--"];
    if (stagedFork) rigRepo.setNodeLaunchWrapper(node.id, launchWrapper);
    const parentToken = "11111111-1111-4111-8111-111111111111";
    const missingConversation = mode === "fork-missing-conversation";
    if (fork && sessionId) sessionRegistry.updateResumeToken(sessionId, "claude_id", parentToken, "scrape");
    let elapsed = 0, requested = false, packetPasted = false, packetText = "", packetEnterCount = 0;
    const chevron = mode.startsWith("classic-chevron-");
    const script = chevron && mode.includes("-script-");
    const unreadable = chevron && mode.endsWith("-unreadable");
    const nonChevronRetained = mode === "retained-frame-non-chevron-prompt" || mode === "retained-frame-non-chevron-staged";
    const stagedFresh = mode === "retained-frame-non-chevron-staged";
    const retainedInput = fork || mode.startsWith("retained-");
    const drawLater = mode === "running-before-claude-draws" || retainedInput;
    const shellPrompt = drawLater ? "❯ claude --permission-mode acceptEdits --session-id 22222222-2222-4222-8222-222222222222 --name dev-impl@seat-rig"
      : chevron ? mode.includes("-command-") ? "❯ /bin/sh fixture-launch.txt" : "❯ " : "operator@host$ ";
    const stagedInvocation = "/bin/sh '/fixture/openrig-tmux-send-123-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.txt'";
    let forkCommand = "";
    let freshCommand = "";
    const launchLine = () => fork
      ? `${missingConversation ? "operator@host$ " : "operator@host% "}${stagedFork ? stagedInvocation : forkCommand}`
      : nonChevronRetained
        ? `operator@host$ ${stagedFresh ? stagedInvocation : freshCommand}`
        : shellPrompt;
    const headerless = mode.startsWith("working-headerless-");
    const auto = mode.startsWith("working-headerless-auto");
    const bypass = mode === "working-headerless-bypass-unavailable";
    if (auto || bypass || stagedFork || stagedFresh) {
      const permissionMode = auto ? "auto" : bypass ? "bypassPermissions" : "acceptEdits";
      new NativePermissionStore(db).write(node.id, { runtime: "claude-code", mode: permissionMode }, "fixture", "managed launch");
    }
    const nativeAt = mode === "new-runtime-already-ready" || mode === "working-wrapper-screen-unavailable" || mode === "complete-staged-packet" || headerless || drawLater ? 0 : 500;
    const drawnAt = fork ? 1500 : drawLater ? 500 : nativeAt;
    const unavailable = mode === "stale-wrapper-screen-unavailable" || mode === "working-wrapper-screen-unavailable";
    const identicalFrame = "Claude Code v2.1.303\n─────────\n❯ \n─────────\n  ⏵⏵ accept edits on (shift+tab to cycle)";
    const autoFrame = "Restored conversation\n─────────\n❯ \n─────────\n  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents";
    const headerlessFrame = auto ? autoFrame : autoFrame.replace("auto mode on", bypass ? "bypass permissions on" : "accept edits on");
    const oldFrame = "Claude Code v2.1.303\n❯ predecessor finished turn\n  ⏵⏵ accept edits on (shift+tab to cycle)";
    const freshFrame = drawLater ? "───────── dev-impl@seat-rig ─\n❯ \n─────────\n  ⏵⏵ accept edits on (shift+tab to cycle)"
      : identicalFrame;
    const startingFrame = () => retainedInput
      ? `${mode === "retained-header-before-claude-draws" ? oldFrame : identicalFrame}\n${launchLine()}`
      : shellPrompt;
    const emptyComposerFrame = "Claude Code v2.1.303\n❯ \n────────────────────\n  ⏵⏵ accept edits on (shift+tab to cycle)";
    const stagedPacketFrame = () => `Claude Code v2.1.303\n${packetText.split("\n").map((line, index) => index === 0 ? `❯ ${line}` : `  ${line}`).join("\n")}\n────────────────────\n  ⏵⏵ accept edits on (shift+tab to cycle)`;
    const trace: unknown[] = [];
    const stagedPacketMode = mode === "staged-packet-screen-unavailable";
    const completeStagedPacketMode = mode === "complete-staged-packet";
    const sameSizedDifferentPasteMode = mode === "same-sized-different-paste";
    const unverifiablePacketMode = mode === "unverifiable-packet-screen-unavailable";
    const forkExited = () => missingConversation && requested && elapsed >= drawnAt;
    const pane = () => forkExited() ? `No conversation found with session ID: ${parentToken}\noperator@host$ `
      : headerless ? identicalFrame + "\n" + headerlessFrame : unavailable ? identicalFrame
      : stagedPacketMode && requested && elapsed < nativeAt ? oldFrame + "\n" + shellPrompt
      : requested && elapsed >= drawnAt ? fork ? `${startingFrame()}\n${freshFrame}` : freshFrame
      : mode === "classic-predecessor-history" || chevron || drawLater ? oldFrame + "\n" + launchLine() : shellPrompt;
    getPaneCommand.mockImplementation(async () => forkExited() ? "zsh"
      : (unavailable || headerless) && requested ? "sh" : requested && elapsed >= nativeAt ? "claude" : requested && script ? "sh" : "zsh");
    capturePaneScreen.mockImplementation(async (target: string) => {
      let returnedPane: string | null;
      if (unverifiablePacketMode && packetPasted && packetEnterCount > 0) {
        returnedPane = null;
      } else if (sameSizedDifferentPasteMode && packetPasted && packetEnterCount > 0) {
        returnedPane = `Claude Code v2.1.303\n❯ [Pasted text #2 +${packetText.split("\n").length - 1} lines]\n────────────────────\n  paste again to expand`;
      } else if (stagedPacketMode && packetPasted && packetEnterCount > 0) {
        if (!requested || elapsed < nativeAt) returnedPane = null;
        else if (packetEnterCount === 1) returnedPane = `Claude Code v2.1.303\n❯ [Pasted text #1 +${packetText.split("\n").length - 1} lines]\n────────────────────\n  paste again to expand`;
        else returnedPane = emptyComposerFrame;
      } else if (completeStagedPacketMode && packetPasted && packetEnterCount > 0) {
        returnedPane = packetEnterCount === 1 ? stagedPacketFrame() : emptyComposerFrame;
      } else if (packetPasted && packetEnterCount > 0) {
        returnedPane = emptyComposerFrame;
      } else if (stagedPacketMode && requested && elapsed < nativeAt) {
        returnedPane = null;
      } else {
        returnedPane = unavailable ? null : headerless ? headerlessFrame : requested && elapsed < drawnAt ? startingFrame() : pane();
      }
      trace.push({ kind: "current-frame", target, elapsed, returnedPane });
      return returnedPane;
    });
    const capturePaneContent = vi.fn(async (_session: string, lines: number) => {
      let returnedPane = pane();
      if (packetPasted && packetEnterCount > 0) {
        if (stagedPacketMode) {
          if (requested && elapsed >= nativeAt) {
            returnedPane = packetEnterCount === 1
              ? `Claude Code v2.1.303\n❯ [Pasted text #1 +${packetText.split("\n").length - 1} lines]\n────────────────────\n  paste again to expand`
              : emptyComposerFrame;
          } else {
            returnedPane = shellPrompt;
          }
        } else if (sameSizedDifferentPasteMode) {
          returnedPane = `Claude Code v2.1.303\n❯ [Pasted text #2 +${packetText.split("\n").length - 1} lines]\n────────────────────\n  paste again to expand`;
        } else if (completeStagedPacketMode) {
          returnedPane = packetEnterCount === 1 ? stagedPacketFrame() : emptyComposerFrame;
        } else {
          returnedPane = emptyComposerFrame;
        }
      }
      trace.push({ kind: "history", elapsed, lines, returnedPane });
      return returnedPane;
    });
    const sendShellCommand: TmuxAdapter["sendShellCommand"] = async (session, text, _beforeInput, options) => {
      if (stagedFork || stagedFresh) options?.onInvocation?.(stagedInvocation);
      return sendText(session, text);
    };
    const target = { ...tmux(), capturePaneContent, getPanePid: vi.fn(async () => 100), sendShellCommand } as unknown as TmuxAdapter;
    if (fork) {
      const paneAt = new Map<string, string>([["dev-impl@seat-rig", "%0"]]);
      target.probeSession = async (session) => ({ state: paneAt.has(session) ? "present" : "absent" });
      target.createSession = vi.fn(async (session) => { paneAt.set(session, "%1"); return { ok: true }; });
      target.listPanes = vi.fn(async (session) => {
        const id = paneAt.get(session);
        return id ? [{ id, index: 0, cwd: "/project", width: 80, height: 24, active: true }] : [];
      });
      target.swapRuntimeSwitchPanes = vi.fn(async ({ canonicalSession, stagingSession, canonicalPane, stagedPane }) => {
        expect(paneAt.get(canonicalSession)).toBe(canonicalPane);
        expect(paneAt.get(stagingSession)).toBe(stagedPane);
        paneAt.set(canonicalSession, stagedPane);
        paneAt.set(stagingSession, canonicalPane);
        return { ok: true };
      });
      target.killSession = vi.fn(async (session) => { paneAt.delete(session); return { ok: true }; });
      target.finishLaunchBinding = vi.fn();
      target.setSessionEnv = vi.fn(async () => {});
    }
    const fsError = () => { throw new Error("unexpected filesystem access"); };
    const listProcesses = vi.fn(() => {
      // A transient process-read failure can recover once the new runtime starts.
      // The wrapper/headerless cases below keep their observations unavailable.
      if (unavailable || (unreadable && elapsed < nativeAt) || (headerless && mode.endsWith("-unavailable"))) {
        trace.push({ kind: "process-read", elapsed, available: false });
        throw new Error("fixture ps unavailable");
      }
      const startedAt = "Mon Oct 19 21:30:00 2026";
      if (chevron) {
        const running = requested && elapsed >= nativeAt;
        const foreground = script ? 101 : running ? 102 : 100;
        const rows = [{ pid: 100, ppid: 1, pgid: 100, tpgid: foreground,
          command: "-zsh", executableName: "zsh", startedAt },
          ...(script ? [{ pid: 101, ppid: 100, pgid: 101, tpgid: 101,
            command: "/bin/sh fixture-launch.txt", executableName: "sh", startedAt }] : []),
          ...(running ? [{ pid: 102, ppid: script ? 101 : 100, pgid: foreground, tpgid: foreground,
            command: `claude --session-id ${successorToken}`, executableName: "claude", startedAt }] : [])];
        trace.push({ kind: "process-read", elapsed, available: true, rows });
        return rows;
      }
      if (mode !== "working-headerless-auto-proof") return [
        { pid: 100, ppid: 1, pgid: 100, tpgid: requested && elapsed >= nativeAt ? 102 : 100,
          command: "-zsh", executableName: "zsh", startedAt },
        ...(requested && elapsed >= nativeAt ? [{ pid: 102, ppid: 100, pgid: 102, tpgid: 102,
          command: `claude --session-id ${successorToken}`, executableName: "claude", startedAt }] : []),
      ];
      return [
        { pid: 100, ppid: 1, pgid: 100, tpgid: 101, command: "-bash", executableName: "bash", startedAt },
        { pid: 101, ppid: 100, pgid: 101, tpgid: 101, command: "/bin/sh fixture-launch.txt", executableName: "sh", startedAt },
        { pid: 102, ppid: 101, pgid: 101, tpgid: 101, command: `/opt/claude.exe --permission-mode auto --session-id ${successorToken} --name dev-impl@seat-rig`, executableName: "claude", startedAt },
      ];
    });
    const claude = new ClaudeCodeAdapter({ tmux: target, fsOps: { exists: () => false, readFile: fsError,
      writeFile: fsError, mkdirp: fsError, copyFile: fsError }, listProcesses, sleep: async () => {}, sessionIdFactory: () => successorToken,
      ...(headerless || stagedFork || stagedFresh ? { claudeManagedLaunch: {
        prepare: async (request: ClaudeLaunchTarget) => ({
          command: (args: readonly string[]) => [...(request.launchWrapper ?? []), "claude", ...args].join(" "),
          assertCurrent: () => {}, configDir: "/fixture",
        }),
      } as never } : {}) });
    const reads: { elapsed: number; successorRuntimeStarted: boolean; result: ReadinessResult }[] = [];
    const readiness = vi.fn(async (binding) => {
      const result = await claude.checkReady(binding);
      reads.push({ elapsed, successorRuntimeStarted: requested && elapsed >= nativeAt, result });
      return result;
    });
    const successorToken = "22222222-2222-4222-8222-222222222222";
    sendText.mockImplementation(async (session: string, text: string) => {
      if (!requested && text.includes("claude ") && text.includes("--session-id")) {
        if (fork) forkCommand = text;
        else freshCommand = text;
        requested = true; trace.push({ kind: "launch-text", elapsed, session, text, nativeAt });
        return { ok: true };
      }
      packetPasted = true;
      packetText = text;
      trace.push({ kind: "packet-paste", session, elapsed, successorRuntimeStarted: requested && elapsed >= nativeAt, text });
      return { ok: true };
    });
    sendKeys.mockImplementation(async (session: string, keys: string[]) => {
      if (packetPasted && keys.includes("Enter")) packetEnterCount++;
      trace.push({ kind: packetPasted ? "input" : "launch-input", session, elapsed, successorRuntimeStarted: requested && elapsed >= nativeAt, keys });
      return { ok: true };
    });
    const handover = new SeatHandoverService({ db, rigRepo, sessionRegistry, discoveryRepo, eventBus,
      tmuxAdapter: target, now: () => new Date("2026-10-19T21:30:00Z"), newSuccessorId: () => "01SUCCID0",
      runtimeAdapters: { "claude-code": { runtime: "claude-code", launchHarness: (binding, opts) => { trace.push({ kind: "launch-intent", opts }); return claude.launchHarness(binding, opts); }, checkReady: readiness } as unknown as RuntimeAdapter },
      contextUsageStore: { readSidecar } as never, resumeTokenCapturer: { captureCodexThreadId } as never,
      occupantInvalidator: { invalidateRetiringOccupant }, activityOracle: { declareOccupantSwap },
      predecessorRecapResolver: resolvePredecessorRecap as never, readinessTimeoutMs: 5000,
      sleep: async ms => { elapsed += ms; vi.setSystemTime(startedAtMs + elapsed); trace.push({ kind: "sleep", ms, elapsed }); },
    });
    const unconfirmedPacket = unverifiablePacketMode || sameSizedDifferentPasteMode || stagedPacketMode;
    if (unconfirmedPacket) { // a held message, whose notice must add no text or Enter after an unconfirmed packet (#2431)
      db.exec(outboxEntriesSchema.sql); db.exec(seatDeliveryGuardSchema.sql);
      new OutboxHandler(db).retain({ outboxId: "held-1", senderSession: "orch-lead@seat-rig", destinationSession: "dev-impl@seat-rig", body: "Real work for you" },
        { nodeId: node.id, session: "dev-impl@seat-rig", occupant: null, pane: null });
    }
    const seatRef = "dev-impl@seat-rig";
    const result = await handover.handover({ seatRef, source: fork ? `fork:${seatRef}` : "fresh", reason: "bounded scrollback reproduction" });
    const sessions = db.prepare("SELECT session_name,status,resume_token,startup_status FROM sessions ORDER BY id").all();
    observations.push({ mode, result, trace, reads, listProcessesCalls: listProcesses.mock.calls.length,
      sessions, respawn: respawnPane.mock.calls });
    if (fork) {
      if (stagedFork) {
        expect(forkCommand.startsWith("/fixture/grant-claude /fixture/seat-scratch -- claude ")).toBe(true);
        expect(forkCommand).toContain(`--resume ${parentToken} --fork-session`);
      }
      expect(packetPasted).toBe(false);
      expect(reads[0]).toMatchObject({ successorRuntimeStarted: true, result: { ready: false } });
      if (missingConversation) {
        expect(reads).not.toContainEqual(expect.objectContaining({ result: expect.objectContaining({ ready: true }) }));
        expect(result).toMatchObject({ ok: false, code: "successor_create_failed", message: expect.stringMatching(/requested session no longer exists/i),
          guidance: expect.stringContaining("current conversation and seat binding were kept") });
        expect(sessions).toEqual([expect.objectContaining({ status: "running", resume_token: parentToken })]);
        expect(target.swapRuntimeSwitchPanes).not.toHaveBeenCalled();
        expect(sessionRegistry.getBindingForNode(node.id)?.tmuxPane).toBe("%0");
      } else {
        expect(reads.at(-1)).toMatchObject({ result: { ready: true } });
        expect(reads.at(-1)?.elapsed).toBeGreaterThanOrEqual(drawnAt);
        expect(result).toMatchObject({ ok: true, result: { currentStatus: { continuityOutcome: "forked", handoverResult: "complete" } } });
        expect(sessionRegistry.getBindingForNode(node.id)?.tmuxPane).toBe("%1");
        expect(sessions).toContainEqual(expect.objectContaining({ status: "running", resume_token: successorToken }));
      }
      expect(respawnPane).not.toHaveBeenCalled();
      return;
    }
    if (unavailable || (headerless && mode.endsWith("-unavailable"))) {
      expect(result.ok).toBe(false);
      expect(packetPasted).toBe(false);
      expect(reads.length).toBeGreaterThan(0);
      expect(reads.every((read: any) => read.result.ready === false)).toBe(true);
      expect(capturePaneScreen).toHaveBeenCalledWith("%9", { joinWrappedLines: true });
      return;
    }
    if (unconfirmedPacket) {
      expect(result.ok).toBe(true);
      expect(result).toMatchObject({ result: {
        restorePacket: { status: "unconfirmed" },
        sideEffects: { startupContextDelivered: false },
        warnings: ["1 held message was kept for this seat and not delivered: read it with rig seat held-messages dev-impl@seat-rig."],
      } });
      expect(trace.filter((x: any) => x.kind === "packet-paste")).toHaveLength(1);
      expect(trace.filter((x: any) => x.kind === "input")).toHaveLength(1);
      if (unverifiablePacketMode) {
        expect((result as any).result.restorePacket.reason).toBe("the input box could not be observed");
        expect(trace.some((x: any) => x.kind === "history" && x.returnedPane === identicalFrame)).toBe(true);
        expect(trace.some((x: any) => x.kind === "current-frame" && x.returnedPane === null)).toBe(true);
      }
      if (sameSizedDifferentPasteMode) {
        expect((result as any).result.restorePacket.reason).toBe("the input box did not clearly show the prompt as submitted");
        expect(trace.some((x: any) => String((x as any).returnedPane).includes("[Pasted text #2 +"))).toBe(true);
      }
      if (stagedPacketMode) {
        expect((reads[0] as any).result.ready).toBe(false);
        const packet = trace.find((x: any) => x.kind === "packet-paste") as any;
        expect(packet.elapsed).toBeGreaterThanOrEqual(nativeAt);
        expect(packet.successorRuntimeStarted).toBe(true);
        // Readiness does not prove this collapsed marker belongs to our packet.
        expect((result as any).result.restorePacket.reason).toBe("the input box did not clearly show the prompt as submitted");
      }
      return;
    }
    expect(result.ok).toBe(true);
    expect(reads.length).toBeGreaterThan(0);
    const first = reads[0] as any;
    if (drawLater) {
      expect(first.result.ready).toBe(false);
      expect(first.successorRuntimeStarted).toBe(true);
      expect((trace.find((x: any) => x.kind === "packet-paste") as any).elapsed).toBeGreaterThanOrEqual(drawnAt);
      expect(trace).toContainEqual({ kind: "current-frame", target: "%9", elapsed: 0, returnedPane: startingFrame() });
    } else if (chevron) {
      expect(first.result.ready).toBe(false);
      expect(first.successorRuntimeStarted).toBe(false);
      const packet = trace.find((x: any) => x.kind === "packet-paste") as any;
      expect(packet.elapsed).toBe(1000);
      expect(packet.successorRuntimeStarted).toBe(true);
      expect(trace).toContainEqual({ kind: "current-frame", target: "%9", elapsed: 0, returnedPane: shellPrompt });
      expect(trace.some((x: any) => x.kind === "process-read" && x.available === !unreadable)).toBe(true);
    } else if (mode === "classic-predecessor-history") {
      expect(first.result.ready).toBe(false);
      expect(first.successorRuntimeStarted).toBe(false);
      expect((trace.find((x: any) => x.kind === "packet-paste") as any).elapsed).toBeGreaterThanOrEqual(nativeAt);
      expect((reads.at(-1) as any).result.ready).toBe(true);
      expect(trace).toContainEqual({ kind: "current-frame", target: "%9", elapsed: 0, returnedPane: "operator@host$ " });
    } else if (headerless) {
      const launched = trace.find((x: any) => x.kind === "launch-text") as any;
      if (auto) expect(launched.text).toMatch(/--permission-mode auto(?: |$)/);
      if (bypass) expect(launched.text).toMatch(/--permission-mode bypassPermissions(?: |$)/);
      if (!auto && !bypass) expect(launched.text).toMatch(/--permission-mode acceptEdits(?: |$)/);
      expect(first.result.ready).toBe(true);
      expect(first.successorRuntimeStarted).toBe(true);
      expect(capturePaneScreen).toHaveBeenCalledWith("%9", { joinWrappedLines: true });
    } else if (mode === "new-runtime-already-ready" || completeStagedPacketMode) expect(first.result.ready).toBe(true);
    else {
      expect(first.result.ready).toBe(false);
      expect((reads.at(-1) as any).result.ready).toBe(true);
    }
    expect(trace.find((x: any) => x.kind === "launch-intent")).toMatchObject({ opts: { inPlace: true } });
    if (completeStagedPacketMode) {
      const packetInputs = trace.filter((x: any) => x.kind === "input");
      expect(packetInputs).toHaveLength(2);
      expect(result).toMatchObject({ ok: true, result: { sideEffects: { startupContextDelivered: true } } });
    }
    expect(respawnPane).toHaveBeenCalled();
    expect(killSession).not.toHaveBeenCalled();

  });

  // #2985: a rebuild handover whose readiness window (30 s) closes before the new Claude is proven in the pane. The
  // retiree is already ended and the pane respawned, so the failure leaves the successor that comes up a few seconds
  // later running, with the binding on the previous conversation and its generation uncommitted. The result must say
  // so instead of "retry", which would end that successor.
  it("2985 rebuild: readiness times out at 30 s, the successor comes up after it and keeps running unadopted; the failure says so", async () => {
    const startedAtMs = Date.parse("2026-11-10T16:21:00Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(startedAtMs);
    const { node, sessionId } = seedSeat({ runtime: "claude-code" });
    const previousToken = "11111111-1111-4111-8111-111111111111";
    sessionRegistry.updateResumeToken(sessionId!, "claude_id", previousToken, "hook");
    const successorToken = "22222222-2222-4222-8222-222222222222";
    const nativeAt = 33_000; // the issue: the new Claude was seen about 3 s after the 30 s window closed
    let elapsed = 0, requested = false;
    const running = () => requested && elapsed >= nativeAt;
    const oldFrame = "Claude Code v2.1.322\n❯ predecessor finished turn\n  ⏵⏵ accept edits on (shift+tab to cycle)";
    // The new Claude's frame is drawn from the launch on, so readiness waits on the process proof
    // ("Waiting to confirm the new Claude process in this pane."), which the 30 s window never sees.
    const freshFrame = "───────── dev-impl@seat-rig ─\n❯ \n─────────\n  ⏵⏵ accept edits on (shift+tab to cycle)";
    getPaneCommand.mockImplementation(async () => running() ? "claude" : "zsh");
    capturePaneScreen.mockImplementation(async () => requested ? freshFrame : `${oldFrame}\n❯ `);
    const capturePaneContent = vi.fn(async () => requested ? freshFrame : `${oldFrame}\n❯ `);
    const target = { ...tmux(), capturePaneContent, getPanePid: vi.fn(async () => 100),
      sendShellCommand: async (session: string, text: string) => sendText(session, text) } as unknown as TmuxAdapter;
    const startedAt = "Tue Nov 10 16:21:00 2026";
    const listProcesses = vi.fn(() => [
      { pid: 100, ppid: 1, pgid: 100, tpgid: running() ? 102 : 100, command: "-zsh", executableName: "zsh", startedAt },
      ...(running() ? [{ pid: 102, ppid: 100, pgid: 102, tpgid: 102,
        command: `claude --session-id ${successorToken} --name dev-impl@seat-rig`, executableName: "claude", startedAt }] : []),
    ]);
    sendText.mockImplementation(async (_session: string, text: string) => {
      if (text.includes("claude ") && text.includes(`--session-id ${successorToken}`)) requested = true;
      return { ok: true };
    });
    const fsError = () => { throw new Error("unexpected filesystem access"); };
    const claude = new ClaudeCodeAdapter({ tmux: target, fsOps: { exists: () => false, readFile: fsError,
      writeFile: fsError, mkdirp: fsError, copyFile: fsError }, listProcesses, sleep: async () => {}, sessionIdFactory: () => successorToken });
    const handover = new SeatHandoverService({ db, rigRepo, sessionRegistry, discoveryRepo, eventBus,
      tmuxAdapter: target, now: () => new Date("2026-11-10T16:21:00Z"), newSuccessorId: () => "01SUCCID0",
      runtimeAdapters: { "claude-code": claude as unknown as RuntimeAdapter },
      contextUsageStore: { readSidecar } as never, resumeTokenCapturer: { captureCodexThreadId } as never,
      occupantInvalidator: { invalidateRetiringOccupant }, activityOracle: { declareOccupantSwap },
      predecessorRecapResolver: resolvePredecessorRecap as never, readinessTimeoutMs: 30_000,
      sleep: async ms => { elapsed += ms; vi.setSystemTime(startedAtMs + elapsed); },
    });
    const sessionsBefore = db.prepare("SELECT session_name,status,resume_token FROM sessions ORDER BY id").all();

    const result = await handover.handover({ seatRef: "dev-impl@seat-rig", source: "rebuild", reason: "context-wall" });

    // The real case: the in-place respawn ran, readiness timed out at 30 s, and the handover failed at start_agent.
    expect(result).toMatchObject({ ok: false, code: "successor_create_failed" });
    if (result.ok) throw new Error("expected failure");
    expect(result.message).toContain('Handover failed at step "start_agent"');
    expect(result.message).toContain("readiness timeout after 30s: Waiting to confirm the new Claude process in this pane.");
    expect(elapsed).toBeLessThan(nativeAt);
    expect(respawnPane).toHaveBeenCalledTimes(1);
    expect(killSession).not.toHaveBeenCalled();
    // The binding is unchanged: the previous conversation is still the resume target, nothing completed, and the
    // successor's reserved generation was never committed (its hooks are answered generation_uncommitted).
    expect(db.prepare("SELECT session_name,status,resume_token FROM sessions ORDER BY id").all()).toEqual(sessionsBefore);
    expect(sessionRegistry.getBindingForNode(node.id)?.tmuxSession).toBe("dev-impl@seat-rig");
    expect(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'seat.handover_completed'").get()).toEqual({ n: 0 });
    const generation = (respawnPane.mock.calls[0]?.[2] as { env?: Record<string, string> } | undefined)?.env?.OPENRIG_OCCUPANT_GENERATION;
    expect(generation).toBeTruthy();
    expect(sessionRegistry.isOccupantGenerationRegistered(node.id, generation!)).toBe(false);

    // The fixture then models what the issue observed: a few seconds after the window closed, the successor is proven
    // in the pane under its own session id, while the seat still holds the previous one (asserted above).
    elapsed = nativeAt + 1000;
    expect(await verifyClaudePaneProcess({ target: "%9", tmux: target, listProcesses, expectedToken: successorToken })).not.toBeNull();
    expect(await verifyClaudePaneProcess({ target: "%9", tmux: target, listProcesses, expectedToken: previousToken })).toBeNull();

    // The fix: the failure says a successor was launched and may be running unadopted, names its pane, and warns that
    // a retry or a fresh launch with --stop ends it, instead of telling the operator to retry.
    expect(result).toMatchObject({ replacementStarted: true, successorPane: "%9" });
    expect(result.guidance).not.toMatch(/\bretry\b/i);
    expect(result.guidance).toContain("binding is unchanged");
    expect(result.guidance).toContain('a successor was launched in pane "%9"');
    expect(result.guidance).toContain("OpenRig has not registered the successor as the seat's occupant");
    expect(result.guidance).toContain("rig capture 'dev-impl@seat-rig'");
    expect(result.guidance).toContain(`Another handover, or rig seat launch 'dev-impl@seat-rig' --fresh --stop --reason "<why>", ends that successor if it goes ahead`);
    // A readiness failure doesn't prove the process exited: Claude can still be starting behind shell-looking output.
    expect(result.guidance).not.toContain("no successor is running");
    expect(result.guidance).toContain("Shell-looking output alone does not confirm that the successor has stopped; check the launch and process state before another handover.");
  });
});

afterAll(() => {
  const dir = process.env.CHECKPOINT_OUTPUT;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "observations.json"), JSON.stringify(observations, null, 2) + "\n");
});
