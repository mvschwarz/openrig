// OPR.0.3.4.11 — launchNodeSubset tests: managed partial restore for held seats.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { spawn, execFileSync, execSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import { CheckpointStore } from "../src/domain/checkpoint-store.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { AppliedLaunchObservationStore } from "../src/domain/applied-launch-observation-store.js";
import { observeClaudePermission } from "../src/domain/permission-drift.js";
import { shellWords } from "../src/adapters/shell-quote.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { SeatPoolSlotsRepository } from "../src/domain/seat-pool-slots.js";
import { recordStopBeforeStart } from "../src/domain/seat-stop-before-start.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { CommunityHarnessRuntimeAdapter, withCommunityHarnessResolver } from "../src/adapters/community-harness-runtime-adapter.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

function makeTmux(overrides?: Partial<Record<string, (...args: unknown[]) => unknown>>) {
  return {
    createSession: vi.fn(async () => ({ ok: true as const })),
    hasSession: vi.fn(async () => false),
    sendKeys: vi.fn(async () => {}),
    capturePaneContent: vi.fn(async () => ""),
    getPaneCommand: vi.fn(async () => "claude"),
    getPanePid: vi.fn(async () => 4242),
    listPanes: vi.fn(async () => [{ id: "%1", index: 0, cwd: "/", width: 80, height: 24, active: true }]),
    getSessionStatus: vi.fn(async () => null),
    waitForReady: vi.fn(async () => true),
    listSessions: vi.fn(async () => []),
    startPipePane: vi.fn(async () => true),
    killSession: vi.fn(async () => {}),
    ...overrides,
  };
}

// A fresh pod-aware launch starts its harness through StartupOrchestrator, which needs the
// node's startup context and a runtime adapter (#107 refuses fresh-primed without them).
const emptyStartupContext = (runtime: string) => ({ projectionEntries: [], resolvedStartupFiles: [], startupActions: [], runtime });
function readyAdapter(runtime: string) {
  return {
    runtime,
    listInstalled: vi.fn(async () => []),
    project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
    deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
    launchHarness: vi.fn(async () => ({ ok: true as const })),
    checkReady: vi.fn(async () => ({ ready: true })),
  };
}

describe("RestoreOrchestrator.launchNodeSubset", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let snapshotRepo: SnapshotRepository;
  let tmux: ReturnType<typeof makeTmux>;
  let orchestrator: RestoreOrchestrator;
  let processes: NativeProcessRow[];
  let listProcesses: ReturnType<typeof vi.fn<() => Promise<NativeProcessRow[]>>>;
  /** The OS's file for each pid, as the injected OS read reports it (default: none named). */
  let osFiles: Map<number, string>;

  beforeEach(() => { setup(createFullTestDb()); });

  function setup(database: Database.Database) {
    db = database;
    rigRepo = new RigRepository(db);
    sessionRegistry = new SessionRegistry(db);
    eventBus = new EventBus(db);
    snapshotRepo = new SnapshotRepository(db);
    tmux = makeTmux();
    processes = [];
    osFiles = new Map();
    listProcesses = vi.fn(async () => processes);
    const checkpointStore = new CheckpointStore(db);
    const snapshotCapture = new SnapshotCapture({ db, rigRepo, sessionRegistry, eventBus, snapshotRepo, checkpointStore });
    const nodeLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux as any, listProcesses: listProcesses as any });
    orchestrator = new RestoreOrchestrator({
      db, rigRepo, sessionRegistry, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher, tmuxAdapter: tmux as any,
      claudeResume: new ClaudeResumeAdapter(tmux as any),
      codexResume: new CodexResumeAdapter(tmux as any),
      listProcesses,
      readExecutablePaths: async (pids) => new Map(pids.flatMap((pid) => osFiles.has(pid) ? [[pid, osFiles.get(pid)!] as [number, string]] : [])),
      // The fixture's pids are made up: the OS's real process at one (under a test runner, often the runner itself)
      // must not be read as the fixture's Claude, so no launch is readable and the listed command line is used.
      readProcessLaunch: async () => null,
    });
  }

  afterEach(() => { db.close(); });

  function seedPodAwareRig(): { rigId: string; nodeIds: string[] } {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run("pod-1", rig.id, "dev", "Dev");
    const n1 = rigRepo.addNode(rig.id, "dev.driver", { role: "driver", runtime: "claude-code", podId: "pod-1" });
    const n2 = rigRepo.addNode(rig.id, "dev.guard", { role: "guard", runtime: "codex", podId: "pod-1" });
    return { rigId: rig.id, nodeIds: [n1.id, n2.id] };
  }

  /** Capture the supplied private roster and startup contexts for subset-launch checks. `driver` gives the first seat's
   *  snapshot a model, and its session a resume. */
  function seedSnapshot(rigId: string, nodeIds: string[], nodeStartupContext: Record<string, unknown> = {},
    driver: { model?: string; session?: Record<string, unknown> } = {}) {
    const sessions = nodeIds.map((nid, i) => ({
      nodeId: nid,
      id: `sess-${i}`,
      sessionName: `seat-${i}@test-rig`,
      status: "running",
      resumeType: "none",
      resumeToken: null,
      restorePolicy: "relaunch_fresh",
      ...(i === 0 ? driver.session : {}),
    }));
    const data = {
      rig: { id: rigId, name: "test-rig" },
      nodes: nodeIds.map((nid, i) => ({
        id: nid,
        logicalId: i === 0 ? "dev.driver" : "dev.guard",
        rigId,
        runtime: i === 0 ? "claude-code" : "codex",
        podId: "pod-1",
        ...(i === 0 && driver.model ? { model: driver.model } : {}),
      })),
      sessions,
      edges: [],
      checkpoints: {},
      nodeStartupContext,
    } as any;
    const snap = snapshotRepo.createSnapshot(rigId, "manual", data);
    return snap.id;
  }

  it("#4408 R1 missing context and no adapter keeps the existing shell behavior", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    const nodeId = nodeIds[0]!;
    const snapshotId = seedSnapshot(rigId, nodeIds);
    tmux.killSession.mockResolvedValue({ ok: true } as never);
    const result = await orchestrator.launchNodeSubset(rigId, ["dev.driver"], { snapshotId, adapters: {} });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect.soft(result.launched![0]).toMatchObject({ status: "attention_required", stage: "harness_not_started",
      error: "Harness not started: no startup context for dev.driver." });
    expect.soft(tmux.killSession).not.toHaveBeenCalled();
    expect(db.prepare("SELECT status, startup_status FROM sessions WHERE node_id = ?").all(nodeId))
      .toEqual([{ status: "running", startup_status: "attention_required" }]);
    expect(sessionRegistry.getBindingForNode(nodeId)?.tmuxSession).toBe("dev-driver@test-rig");
  });


  it("#4047 B missing adapter retires its real private tmux shell", async () => {
    const socket = `missing-adapter-${process.pid}`;
    const presets = fs.mkdtempSync(path.join(os.tmpdir(), "missing-community-"));
    const real = new TmuxAdapter(async command => execSync(command, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
      undefined, undefined, ["-L", socket]);
    const { rigId, nodeIds } = seedPodAwareRig();
    const nodeId = nodeIds[0]!;
    db.prepare("UPDATE nodes SET runtime = 'missing-community-harness' WHERE id = ?").run(nodeId);
    const snapshotId = seedSnapshot(rigId, nodeIds, { [nodeId]: emptyStartupContext("missing-community-harness") });
    const data = JSON.parse((db.prepare("SELECT data FROM snapshots WHERE id = ?").get(snapshotId) as { data: string }).data);
    data.nodes[0].runtime = "missing-community-harness";
    data.sessions[0].communityHarness = "missing-community-harness";
    db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), snapshotId);
    const sibling = "unrelated-sibling";
    execFileSync("tmux", ["-L", socket, "new-session", "-d", "-s", sibling]);
    tmux.createSession.mockImplementation(async (name: string) => {
      execFileSync("tmux", ["-L", socket, "new-session", "-d", "-s", name]);
      return { ok: true };
    });
    tmux.killSession.mockImplementation(async (name: string) => real.killSession(name) as never);
    try {
      const result = await orchestrator.launchNodeSubset(rigId, ["dev.driver"], { snapshotId, adapters: withCommunityHarnessResolver({}, { tmux: tmux as any, presetsDir: () => presets }) });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect.soft(result.launched![0]).toMatchObject({ status: "attention_required", stage: "harness_rolled_back" });
      expect.soft(await real.hasSession("dev-driver@test-rig")).toBe(false);
      expect(await real.hasSession(sibling)).toBe(true);
      expect.soft(db.prepare("SELECT count(*) AS n FROM sessions WHERE node_id = ? AND status = 'running'").get(nodeId)).toEqual({ n: 0 });
      expect(sessionRegistry.getBindingForNode(nodeId)).toBeNull();
    } finally {
      try { execFileSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" }); } catch { /* already absent */ }
      fs.rmSync(presets, { recursive: true, force: true });
    }
  });


  it.each(["confirmed", "refused", "thrown"] as const)("#4047 B missing adapter cleanup (%s)", async stop => {
    const { rigId, nodeIds } = seedPodAwareRig();
    const nodeId = nodeIds[0]!;
    db.prepare("UPDATE nodes SET runtime = 'synth-harness' WHERE id = ?").run(nodeId);
    const snapshotId = seedSnapshot(rigId, nodeIds, { [nodeId]: emptyStartupContext("synth-harness") });
    const data = JSON.parse((db.prepare("SELECT data FROM snapshots WHERE id = ?").get(snapshotId) as { data: string }).data);
    data.nodes[0].runtime = "synth-harness";
    data.sessions[0].communityHarness = "synth-harness";
    db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), snapshotId);
    tmux.killSession.mockImplementation(async () => {
      if (stop === "thrown") throw new Error("fixture stop unavailable");
      return { ok: stop === "confirmed" } as never;
    });
    const result = await orchestrator.launchNodeSubset(rigId, ["dev.driver"], { snapshotId, adapters: {} });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const seat = result.launched![0]!;
    expect(seat.status).toBe("attention_required");
    expect(seat.error).toContain("no synth-harness runtime adapter");
    expect(tmux.createSession).toHaveBeenCalledOnce();
    expect(tmux.killSession).toHaveBeenCalledWith("dev-driver@test-rig");
    const rows = db.prepare("SELECT status, agent_app FROM sessions WHERE node_id = ?").all(nodeId);
    if (stop === "confirmed") {
      expect(seat).toMatchObject({ stage: "harness_rolled_back" });
      expect(seat.error).toContain("rolled back");
      expect(rows).toEqual([{ status: "superseded", agent_app: "synth-harness" }]);
      expect(sessionRegistry.getBindingForNode(nodeId)).toBeNull();
    } else {
      expect(seat.error).toContain("couldn't be confirmed stopped");
      expect(seat.stage).toBe("harness_not_started");
      expect(rows).toEqual([{ status: "running", agent_app: "synth-harness" }]);
      expect(sessionRegistry.getBindingForNode(nodeId)?.tmuxSession).toBe("dev-driver@test-rig");
    }
    const failure = db.prepare("SELECT payload FROM events WHERE node_id = ? AND type = 'node.startup_failed' ORDER BY seq DESC LIMIT 1")
      .get(nodeId) as { payload: string };
    expect(JSON.parse(failure.payload)).toMatchObject({ stage: "harness_not_started", error: expect.stringContaining("no synth-harness runtime adapter") });
  });


  it.each([
    ["codex", "claude-code"],
    ["claude-code", "codex"],
  ])("saved startup %s stops live %s before subset launch", async (saved, live) => {
    const { rigId, nodeIds } = seedPodAwareRig();
    const snapshotId = seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext(saved) });
    db.prepare("UPDATE nodes SET runtime = ? WHERE id = ?").run(live, nodeIds[0]);
    const before = db.prepare("SELECT * FROM sessions ORDER BY id").all();
    const result = await orchestrator.launchNodeSubset(rigId, ["dev.driver"], { snapshotId });
    expect(result.ok).toBe(true); // The subset envelope reports individual launch outcomes.
    expect(result.launched?.[0]).toMatchObject({ status: "awaiting-decision", error: "No session was started for this seat. Restore a snapshot whose saved startup runtime matches the seat's current runtime." });
    expect(tmux.createSession).not.toHaveBeenCalled();
    expect(db.prepare("SELECT * FROM sessions ORDER BY id").all()).toEqual(before);
  });

  it.each([
    ["codex", "claude-code"],
    ["claude-code", "codex"],
  ])("plans saved startup %s on live %s as unknown with restore's reason, never a definite mode", (saved, live) => {
    const { rigId, nodeIds } = seedPodAwareRig();
    const snapshotId = seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext(saved) });
    db.prepare("UPDATE nodes SET runtime = ? WHERE id = ?").run(live, nodeIds[0]);
    const result = orchestrator.planNodeSubset(rigId, ["dev.driver"], { snapshotId });
    const permission = result.targetNodes?.[0]?.permission;
    expect(permission).toMatchObject({ basis: "unknown" });
    expect(permission?.summary).toContain("restore stops for a runtime decision before it starts this seat. No session was started for this seat.");
    expect(permission?.summary).not.toContain("On restore");
  });

  it("plans a seat recreated under the saved name as unknown with the launch's own refusal, never the replacement's account", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    // The snapshot saved dev.driver as another node; the current dev.driver has the same runtime and its own choice.
    const snapshotId = seedSnapshot(rigId, ["saved-driver", nodeIds[1]!], { "saved-driver": emptyStartupContext("claude-code") });
    new NativePermissionStore(db).write(nodeIds[0]!, { runtime: "claude-code", mode: "plan" }, "person@host", "the replacement's own choice");
    const target = orchestrator.planNodeSubset(rigId, ["dev.driver"], { snapshotId }).targetNodes?.[0];
    expect(target).toEqual({ nodeId: "saved-driver", logicalId: "dev.driver", permission: { basis: "unknown", runtime: "claude-code",
      summary: "Unknown: restore stops before it starts this seat. A snapshot seat was removed or recreated. Select history for the current seat." } });
    // Execution keeps its existing refusal for the same seat.
    const launched = await orchestrator.launchNodeSubset(rigId, ["dev.driver"], { snapshotId });
    expect(launched).toMatchObject({ ok: false, code: "selection_changed", message: "A snapshot seat was removed or recreated. Select history for the current seat." });
    expect(tmux.createSession).not.toHaveBeenCalled();
  });

  it("returns rig_not_found for unknown rig", async () => {
    const result = await orchestrator.launchNodeSubset("nonexistent", ["dev.driver"]);
    expect(result.ok).toBe(false);
    expect(result.code).toBe("rig_not_found");
  });

  // #4527: a seat stopped before it ever started still resumes as usual, so a conversation it did start, in whatever home,
  // resumes. The launch only lets it fall back to fresh on its runtime's own "no such conversation" report
  // (startup-orchestrator.test.ts covers that decision); nothing here reads a home or a record.
  describe("#4527 a seat stopped before it ever started", () => {
    /** The driver seat: the id a launch assigned it (on its session row), and the two records. */
    function seedSeat(seat: { started?: boolean; stopped?: boolean }) {
      const { rigId, nodeIds } = seedPodAwareRig();
      seedSnapshot(rigId, nodeIds);
      const session = sessionRegistry.registerSession(nodeIds[0]!, "dev-driver@test-rig");
      sessionRegistry.updateResumeToken(session.id, "claude_id", "assigned-id");
      sessionRegistry.updateStatus(session.id, "exited");
      if (seat.stopped !== false) expect(recordStopBeforeStart(db, nodeIds[0]!, "held at the trust prompt", "operator")).not.toBeNull();
      if (seat.started) db.prepare("INSERT INTO seats_started (node_id) VALUES (?)").run(nodeIds[0]);
      const restore = vi.spyOn(orchestrator as any, "restoreNodeWithCompensation")
        .mockImplementation(async (entry: any) => ({ nodeId: entry.node.id, logicalId: entry.node.logicalId, status: "resumed" }));
      return { rigId, nodeIds, restore };
    }
    const optsOf = (restore: { mock: { calls: unknown[][] } }, call = 0) =>
      restore.mock.calls[call]![4] as { freshLogicalIds?: string[]; freshOnMissingConversation?: boolean };

    it("resumes as usual, and may start fresh only on its runtime's own missing-conversation report (the original case)", async () => {
      const { rigId, restore } = seedSeat({});
      const result = await orchestrator.launchNodeSubset(rigId, ["dev.driver"]);
      expect(optsOf(restore)).toMatchObject({ freshOnMissingConversation: true });
      expect(optsOf(restore).freshLogicalIds).toBeUndefined();
      // Nothing is said before the outcome: the restore reports a fresh start once it happened.
      expect((result.warnings ?? []).filter(w => w.includes("started fresh"))).toEqual([]);
    });

    it.each([
      ["it started once", { started: true }],
      ["no stop is on record (as a rig brought from another machine)", { stopped: false }],
    ] as const)("keeps today's launch when %s", async (_case, seat) => {
      const { rigId, restore } = seedSeat(seat);
      await orchestrator.launchNodeSubset(rigId, ["dev.driver"]);
      expect(optsOf(restore).freshOnMissingConversation).toBeUndefined();
    });

    it("launches as recorded and reports it when the start records can't be read, and still launches the next seat", async () => {
      const { rigId, restore } = seedSeat({});
      const prepare = db.prepare.bind(db);
      vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
        if (sql.includes("FROM seats_started WHERE node_id")) throw new Error("database disk image is malformed");
        return prepare(sql);
      }) as unknown as typeof db.prepare);
      const result = await orchestrator.launchNodeSubset(rigId, ["dev.driver", "dev.guard"]);
      expect(restore).toHaveBeenCalledTimes(2);
      expect([optsOf(restore, 0).freshOnMissingConversation, optsOf(restore, 1).freshOnMissingConversation]).toEqual([undefined, undefined]);
      expect(result.warnings).toContain("dev.driver: couldn't read whether it ever started (database disk image is malformed), so it's launched as recorded.");
    });
  });

  it("returns no_usable_snapshot when no snapshot exists", async () => {
    const { rigId } = seedPodAwareRig();
    const result = await orchestrator.launchNodeSubset(rigId, ["dev.driver"]);
    expect(result.ok).toBe(false);
    expect(result.code).toBe("no_usable_snapshot");
  });

  it("returns no_matching_nodes for unknown logical id", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);
    const result = await orchestrator.launchNodeSubset(rigId, ["nonexistent.node"]);
    expect(result.ok).toBe(false);
    expect(result.code).toBe("no_matching_nodes");
  });

  it("launches target and holds non-target with default reason", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);

    const result = await orchestrator.launchNodeSubset(rigId, ["dev.driver"]);

    expect(result.ok).toBe(true);
    expect(result.launched).toHaveLength(1);
    expect(result.launched![0].logicalId).toBe("dev.driver");
    expect(result.held).toHaveLength(1);
    expect(result.held![0].logicalId).toBe("dev.guard");
    expect(result.held![0].reason).toBe("excluded_from_subset");
    expect(result.nonTargetEffects).toMatchObject({ mode: "detach_and_hold", reason: "excluded_from_subset" });
  });

  it("single-node launch leaves non-target rows, bindings, startup state, and events unchanged", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext("claude-code") });
    const nonTarget = sessionRegistry.registerSession(nodeIds[1]!, "dev-guard@test-rig");
    sessionRegistry.updateStatus(nonTarget.id, "running");
    sessionRegistry.updateBinding(nodeIds[1]!, { tmuxSession: "dev-guard@test-rig", tmuxPane: "%9" });
    db.prepare("UPDATE sessions SET startup_status = ? WHERE id = ?").run("attention_required", nonTarget.id);
    const before = {
      session: db.prepare("SELECT * FROM sessions WHERE id = ?").get(nonTarget.id),
      binding: db.prepare("SELECT * FROM bindings WHERE node_id = ?").get(nodeIds[1]),
      events: db.prepare("SELECT COUNT(*) AS n FROM events WHERE node_id = ?").get(nodeIds[1]) as { n: number },
    };

    const adapter = readyAdapter("claude-code");
    const result = await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": adapter } });

    expect(result.ok).toBe(true);
    expect(result.launched).toEqual([
      expect.objectContaining({ logicalId: "dev.driver", status: "fresh-primed" }),
    ]);
    expect(adapter.launchHarness).toHaveBeenCalledOnce();
    expect(result.nonTargetEffects).toEqual({ mode: "unchanged", reason: null, affected: [] });
    expect(db.prepare("SELECT * FROM sessions WHERE id = ?").get(nonTarget.id)).toEqual(before.session);
    expect(db.prepare("SELECT * FROM bindings WHERE node_id = ?").get(nodeIds[1])).toEqual(before.binding);
    expect((db.prepare("SELECT COUNT(*) AS n FROM events WHERE node_id = ?").get(nodeIds[1]) as { n: number }).n).toBe(before.events.n);
  });

  it("failed single-node launch also leaves non-target state unchanged", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);
    const nonTarget = sessionRegistry.registerSession(nodeIds[1]!, "dev-guard@test-rig");
    sessionRegistry.updateStatus(nonTarget.id, "running");
    sessionRegistry.updateBinding(nodeIds[1]!, { tmuxSession: "dev-guard@test-rig", tmuxPane: "%9" });
    db.prepare("UPDATE sessions SET startup_status = ? WHERE id = ?").run("attention_required", nonTarget.id);
    const before = {
      session: db.prepare("SELECT * FROM sessions WHERE id = ?").get(nonTarget.id),
      binding: db.prepare("SELECT * FROM bindings WHERE node_id = ?").get(nodeIds[1]),
      events: db.prepare("SELECT COUNT(*) AS n FROM events WHERE node_id = ?").get(nodeIds[1]) as { n: number },
    };
    tmux.createSession.mockResolvedValue({ ok: false, code: "tmux_error", message: "launch failed" } as never);

    const result = await orchestrator.launchSingleNode(rigId, "dev.driver");

    expect(result.ok).toBe(true);
    expect(result.launched).toEqual([
      expect.objectContaining({ logicalId: "dev.driver", status: "failed", error: "launch failed" }),
    ]);
    expect(result.nonTargetEffects).toEqual({ mode: "unchanged", reason: null, affected: [] });
    expect(db.prepare("SELECT * FROM sessions WHERE id = ?").get(nonTarget.id)).toEqual(before.session);
    expect(db.prepare("SELECT * FROM bindings WHERE node_id = ?").get(nodeIds[1])).toEqual(before.binding);
    expect((db.prepare("SELECT COUNT(*) AS n FROM events WHERE node_id = ?").get(nodeIds[1]) as { n: number }).n).toBe(before.events.n);
  });

  it("exact snapshot selection overrides automatic ranking before a narrow launch", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    const manualId = seedSnapshot(rigId, nodeIds);
    db.prepare("UPDATE snapshots SET created_at = ? WHERE id = ?").run("2026-04-28 10:00:00", manualId);
    const autoId = seedSnapshot(rigId, nodeIds);
    db.prepare("UPDATE snapshots SET kind = ?, created_at = ? WHERE id = ?").run("auto-pre-down", "2026-04-27 10:00:00", autoId);

    const result = await orchestrator.launchSingleNode(rigId, "dev.driver", { snapshotId: manualId });

    expect(result.ok).toBe(true);
    expect(result.snapshotSelection).toMatchObject({ snapshotId: manualId, mode: "explicit", kind: "manual" });
  });

  it("rejects an exact snapshot from another rig before any launch mutation", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);
    const otherRig = rigRepo.createRig("other-rig");
    const otherNode = rigRepo.addNode(otherRig.id, "other.worker", { runtime: "codex" });
    const otherSnapshot = snapshotRepo.createSnapshot(otherRig.id, "manual", {
      rig: otherRig.rig,
      nodes: [otherNode],
      sessions: [],
      edges: [],
      checkpoints: {},
    } as any);
    const before = {
      sessions: db.prepare("SELECT COUNT(*) AS n FROM sessions").get(),
      events: db.prepare("SELECT COUNT(*) AS n FROM events").get(),
    };

    const result = await orchestrator.launchSingleNode(rigId, "dev.driver", { snapshotId: otherSnapshot.id });

    expect(result).toMatchObject({ ok: false, code: "snapshot_wrong_rig" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual(before.sessions);
    expect(db.prepare("SELECT COUNT(*) AS n FROM events").get()).toEqual(before.events);
  });

  it("does not launch a current node excluded from the selected snapshot's intended roster", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    const snapshotId = seedSnapshot(rigId, nodeIds);
    const snapshot = snapshotRepo.getSnapshot(snapshotId)!;
    const data = JSON.parse(JSON.stringify(snapshot.data));
    data.topologyRoster = { version: 1, source: "operator_explicit", intendedNodeIds: [nodeIds[0]] };
    db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), snapshotId);
    const beforeEvents = db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number };

    const result = await orchestrator.launchSingleNode(rigId, "dev.guard", { snapshotId });

    expect(result).toMatchObject({ ok: false, code: "no_matching_nodes" });
    expect(tmux.createSession).not.toHaveBeenCalled();
    expect((db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n).toBe(beforeEvents.n);
  });

  it("plans multi-seat non-target effects without mutating sessions or events", () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);
    const before = {
      sessions: db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number },
      events: db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number },
    };

    const result = orchestrator.planNodeSubset(rigId, ["dev.driver"], { holdReason: "operator hold" });

    expect(result).toMatchObject({
      ok: true,
      planOnly: true,
      snapshotSelection: { mode: "automatic" },
      nonTargetEffects: {
        mode: "detach_and_hold",
        reason: "operator hold",
        affected: [{ logicalId: "dev.guard", reason: "operator hold" }],
      },
    });
    expect(db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual(before.sessions);
    expect(db.prepare("SELECT COUNT(*) AS n FROM events").get()).toEqual(before.events);
    // Each target carries the permission this launch will start it with, from restore's own posture rule.
    expect(result.targetNodes?.[0]?.permission?.summary).toEqual(expect.any(String));
  });

  it("plans single-node subset by node id with nonTargetMode unchanged (#887)", () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);

    const result = orchestrator.planNodeSubset(rigId, [nodeIds[0]!], { nonTargetMode: "unchanged" });

    expect(result).toMatchObject({
      ok: true,
      planOnly: true,
      targetNodes: [{ nodeId: nodeIds[0], logicalId: "dev.driver" }],
      unmatchedIds: [],
      nonTargetEffects: {
        mode: "unchanged",
        reason: null,
        affected: [],
      },
    });
  });

  it("emits restore.subset_completed for launched targets only", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);

    await orchestrator.launchNodeSubset(rigId, ["dev.driver"]);

    const events = db.prepare("SELECT type, payload FROM events WHERE type = 'restore.subset_completed'").all() as { type: string; payload: string }[];
    expect(events).toHaveLength(1);
    const payload = JSON.parse(events[0]!.payload);
    expect(payload.result.nodes).toHaveLength(1);
    expect(payload.result.nodes[0].logicalId).toBe("dev.driver");
  });

  it("emits node.held for non-running held non-targets", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);

    await orchestrator.launchNodeSubset(rigId, ["dev.driver"]);

    const events = db.prepare("SELECT type, payload FROM events WHERE type = 'node.held'").all() as { type: string; payload: string }[];
    expect(events).toHaveLength(1);
    const payload = JSON.parse(events[0]!.payload);
    expect(payload.logicalId).toBe("dev.guard");
    expect(payload.reason).toBe("excluded_from_subset");
  });

  it("doesn't hold a non-target seat joined with rig attach as an external CLI, since it has no tmux session to check", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);
    sessionRegistry.updateBinding(nodeIds[1]!, { attachmentType: "external_cli", externalSessionName: "guard-desktop@test-rig" });
    const claimed = sessionRegistry.registerClaimedSession(nodeIds[1]!, "guard-desktop@test-rig");

    await orchestrator.launchNodeSubset(rigId, ["dev.driver"]);

    expect(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'node.held'").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(claimed.id)).toEqual({ status: "running" });
    expect(tmux.hasSession).not.toHaveBeenCalledWith("guard-desktop@test-rig");
  });

  it("leaves a targeted seat joined with rig attach as an external CLI attached, and still launches the tmux target beside it", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext("claude-code"), [nodeIds[1]!]: emptyStartupContext("codex") });
    sessionRegistry.updateBinding(nodeIds[1]!, { attachmentType: "external_cli", externalSessionName: "guard-desktop@test-rig" });
    const claimed = sessionRegistry.registerClaimedSession(nodeIds[1]!, "guard-desktop@test-rig");
    const claude = readyAdapter("claude-code");
    const codex = readyAdapter("codex");

    const result = await orchestrator.launchNodeSubset(rigId, ["dev.driver", "dev.guard"], { adapters: { "claude-code": claude, codex } });

    // Nothing is launched in the attached app's place, and its claim and binding are as they were.
    expect(codex.launchHarness).not.toHaveBeenCalled();
    expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(claimed.id)).toEqual({ status: "running" });
    expect(sessionRegistry.getBindingForNode(nodeIds[1]!)).toMatchObject({ attachmentType: "external_cli", externalSessionName: "guard-desktop@test-rig" });
    // A tmux session that happens to share the claim's name can't make it read as already running.
    expect(tmux.hasSession).not.toHaveBeenCalledWith("guard-desktop@test-rig");
    expect(claude.launchHarness).toHaveBeenCalledOnce();
    expect(result.launched).toEqual([
      expect.objectContaining({ logicalId: "dev.driver", status: "fresh-primed" }),
      expect.objectContaining({ logicalId: "dev.guard", status: "left_attached", error: expect.stringContaining("rig unclaim guard-desktop@test-rig") }),
    ]);
  });

  it("uses operator hold reason when provided", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);

    await orchestrator.launchNodeSubset(rigId, ["dev.driver"], { holdReason: "codex auth expired" });

    const events = db.prepare("SELECT payload FROM events WHERE type = 'node.held'").all() as { payload: string }[];
    const payload = JSON.parse(events[0]!.payload);
    expect(payload.reason).toBe("codex auth expired");
  });

  it("reports already_running for live targets (tmux alive)", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);
    const session = sessionRegistry.registerSession(nodeIds[0]!, "dev-driver@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    tmux.hasSession.mockImplementation(async (name: string) => name === "dev-driver@test-rig");

    const result = await orchestrator.launchNodeSubset(rigId, ["dev.driver"]);

    expect(result.ok).toBe(true);
    expect(result.alreadyRunning).toHaveLength(1);
    expect(result.alreadyRunning![0].logicalId).toBe("dev.driver");
    expect(result.launched).toHaveLength(0);
  });

  function seedPreservedShell(runtime = "claude-code") {
    const { rigId, nodeIds } = seedPodAwareRig();
    const snapshotId = seedSnapshot(rigId, nodeIds);
    db.prepare("UPDATE nodes SET runtime = ? WHERE id = ?").run(runtime, nodeIds[0]);
    const data = JSON.parse((db.prepare("SELECT data FROM snapshots WHERE id = ?").get(snapshotId) as { data: string }).data);
    data.nodes[0].runtime = runtime;
    db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), snapshotId);
    const session = sessionRegistry.registerSession(nodeIds[0]!, "dev-driver@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateBinding(nodeIds[0]!, { tmuxSession: session.sessionName, tmuxPane: "%1" });
    tmux.hasSession.mockResolvedValue(true);
    tmux.getPaneCommand.mockResolvedValue("bash" as never);
    tmux.getPanePid.mockResolvedValue(10 as never);
    processes = [{ pid: 10, ppid: 1, pgid: 10, tpgid: 10, command: "/bin/bash", executableName: "bash", startedAt: "Fri Oct 9 07:00:00 2026" }];
    return { rigId, nodeIds, session, snapshotId };
  }

  function setSavedSession(snapshotId: string, fields: Record<string, unknown>) {
    const data = JSON.parse((db.prepare("SELECT data FROM snapshots WHERE id = ?").get(snapshotId) as { data: string }).data);
    Object.assign(data.sessions[0], fields);
    db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), snapshotId);
  }

  it.each([[true, "To resume its conversation"], [false, "start nothing and ask for a decision"]] as const)(
    "offers a community harness's idle seat the resume command only when its preset declares resume (resume=%s)", async (resumes, advice) => {
      const saved = process.env["OPENRIG_HOME"];
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "subset-community-"));
      try {
        process.env["OPENRIG_HOME"] = home;
        fs.mkdirSync(path.join(home, "community-harnesses"));
        fs.writeFileSync(path.join(home, "community-harnesses", "synth-harness.yaml"),
          `format: 1\nname: synth-harness\ncommand: synth-launch\nmaintainer: Example\nlimits: []\nlaunch_result: true\n${resumes ? "resume: true\n" : ""}`);
        const { rigId, session, snapshotId } = seedPreservedShell("synth-harness");
        sessionRegistry.recordCommunityHarnessSelection(session.id, "synth-harness");
        setSavedSession(snapshotId, { communityHarness: "synth-harness", resumeType: "community:synth-harness", resumeToken: "chat-123", restorePolicy: "resume_if_possible" });
        const result = await orchestrator.launchNodeSubset(rigId, ["dev.driver"]);
        expect(result.launched![0]).toMatchObject({ status: "attention_required", error: expect.stringContaining(advice) });
      } finally {
        if (saved === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = saved;
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

  // Saved sessions for the seat, listed newest first; the selection is read from the newest one by id, not by position.
  it.each<{ name: string; harnesses: (string | undefined)[]; started: boolean; mode?: "resolved" | "selected" | "drained" | "stopped" | "shuffled" }>([
    { name: "its only saved session names the harness", harnesses: ["synth-harness"], started: true },
    { name: "its newest saved session names the harness", harnesses: ["synth-harness", "other-harness"], started: true },
    { name: "its newest saved session names another harness", harnesses: ["other-harness", "synth-harness"], started: false },
    { name: "its newest saved session names no harness", harnesses: [undefined, "synth-harness"], started: false },
    { name: "the newest saved row is last rather than first in the snapshot", harnesses: ["synth-harness", "other-harness"], started: true, mode: "shuffled" },
    { name: "a resolved occupant overrides a newer mismatched row", harnesses: ["other-harness", "synth-harness"], started: true, mode: "resolved" },
    { name: "a resolved occupant without a harness does not borrow the newest selection", harnesses: ["synth-harness", undefined], started: false, mode: "resolved" },
    { name: "explicit history overrides a newer mismatched row", harnesses: ["other-harness", "synth-harness"], started: true, mode: "selected" },
    { name: "explicit history without a harness does not borrow the newest selection", harnesses: ["synth-harness", undefined], started: false, mode: "selected" },
    { name: "a sibling community pool agent is drained", harnesses: ["synth-harness"], started: true, mode: "drained" },
    { name: "a sibling community seat was stopped before its first start", harnesses: ["synth-harness"], started: true, mode: "stopped" },
  ])("#4047 a launch-only community seat the snapshot saw detached, when $name", async ({ harnesses, started, mode }) => {
    const saved = process.env["OPENRIG_HOME"];
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "subset-community-"));
    const spies = (["project", "deliverStartup", "launchHarness", "checkReady"] as const)
      .map((method) => vi.spyOn(CommunityHarnessRuntimeAdapter.prototype, method));
    try {
      process.env["OPENRIG_HOME"] = home;
      const presets = path.join(home, "community-harnesses");
      fs.mkdirSync(presets);
      fs.writeFileSync(path.join(presets, "synth-harness.yaml"),
        "format: 1\nname: synth-harness\ncommand: synth-launch\nmaintainer: Example\nlimits: []\nfirst_input: true\n");
      spies[0]!.mockResolvedValue({ projected: [], skipped: [], failed: [] } as never);
      spies[1]!.mockResolvedValue({ delivered: 0, failed: [] } as never);
      spies[2]!.mockResolvedValue({ ok: true } as never);
      spies[3]!.mockResolvedValue({ ready: true } as never);
      const { rigId, nodeIds } = seedPodAwareRig();
      db.prepare("UPDATE nodes SET runtime = 'synth-harness' WHERE id = ?").run(nodeIds[0]);
      const snapshotId = seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext("synth-harness") });
      const data = JSON.parse((db.prepare("SELECT data FROM snapshots WHERE id = ?").get(snapshotId) as { data: string }).data);
      data.nodes[0].runtime = "synth-harness";
      // Captured after a reboot: the seat's session was detached, so the snapshot records no occupant for it.
      const template = data.sessions[0];
      data.sessions.splice(0, 1, ...harnesses.map((communityHarness, i) => ({
        ...template, id: `sess-0-${harnesses.length - i}`, status: "detached", communityHarness, resumeType: null, restorePolicy: "resume_if_possible",
      })));
      data.activeOccupantsByNode = { [nodeIds[0]!]: { kind: "absent" }, [nodeIds[1]!]: { kind: "absent" } };
      if (mode === "shuffled") data.sessions.splice(0, 2, ...data.sessions.slice(0, 2).reverse());
      const history = data.sessions[1];
      if (mode === "resolved" || mode === "selected") {
        db.prepare("UPDATE nodes SET restore_policy = 'relaunch_fresh' WHERE id = ?").run(nodeIds[0]);
        history.restorePolicy = "relaunch_fresh";
        if (mode === "resolved") {
          history.status = "running";
          data.activeOccupantsByNode[nodeIds[0]!] = { kind: "resolved", sessionId: history.id };
        }
      }
      if (mode === "drained" || mode === "stopped") {
        // Whole-rig restore launches the detached model, while current main's keep-down checks exclude its sibling.
        db.prepare("UPDATE nodes SET runtime = 'synth-harness' WHERE id = ?").run(nodeIds[1]);
        data.nodes[1].runtime = "synth-harness";
        data.nodeStartupContext[nodeIds[1]!] = emptyStartupContext("synth-harness");
        data.sessions = data.sessions.filter((row: { nodeId: string }) => row.nodeId !== nodeIds[1]);
        if (mode === "drained") {
          new SeatPoolSlotsRepository(db).insert({ modelNodeId: nodeIds[0]!, slotNumber: 1, nodeId: nodeIds[1]!, phase: "drained", at: "2026-11-27T00:00:00.000Z" });
        } else {
          recordStopBeforeStart(db, nodeIds[1]!, "start later", "person@external");
        }
      }
      db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), snapshotId);
      const adapters = withCommunityHarnessResolver({} as Record<string, RuntimeAdapter>, { tmux: tmux as any, presetsDir: () => presets });

      const result = mode === "drained" || mode === "stopped"
        ? await orchestrator.restore(snapshotId, { adapters })
        : mode === "selected"
          ? await orchestrator.launchSingleNode(rigId, "dev.driver", { snapshotId, adapters, selectedHistory: {
            nodeId: nodeIds[0]!, historySessionId: history.id, beforeEffect: () => true, beforeRegistration: () => true, beforeNative: () => true,
          } })
          : await orchestrator.launchNodeSubset(rigId, ["dev.driver"], { snapshotId, adapters });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      const launched = "launched" in result ? result.launched : result.ok && "result" in result ? result.result.nodes : [];
      if (mode === "drained" || mode === "stopped") {
        expect(result).toMatchObject({ ok: true, result: { keptDown: [{
          nodeId: nodeIds[1], logicalId: "dev.guard",
          reason: mode === "drained" ? "drained pool agent, not started" : "stopped before its first start, not started",
        }] } });
        expect(launched).toHaveLength(1);
        expect(tmux.createSession).toHaveBeenCalledOnce();
        expect(sessionRegistry.getSessionsForRig(rigId).filter(row => row.nodeId === nodeIds[1])).toEqual([]);
      }

      if (!started) {
        // Today's fail-closed reading: no adapter for a selection that doesn't match the seat's runtime.
        expect(launched![0]).toMatchObject({ logicalId: "dev.driver", status: "attention_required" });
        expect(spies[2]).not.toHaveBeenCalled();
        return;
      }
      expect(launched![0]).toMatchObject({ logicalId: "dev.driver", status: "fresh-primed" });
      expect(spies[2]).toHaveBeenCalledOnce();
      // The new session keeps the harness selection, so a later `rig seat launch --fresh` still finds the adapter.
      const latest = db.prepare("SELECT agent_app FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(nodeIds[0]);
      expect(latest).toEqual({ agent_app: "synth-harness" });
    } finally {
      for (const spy of spies) spy.mockRestore();
      if (saved === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = saved;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it.each(["claude-code", "codex", "pi", "omp"])("reports an exited %s agent without replacing its preserved shell", async (runtime) => {
    const { rigId, nodeIds, session } = seedPreservedShell(runtime);
    const before = sessionRegistry.getBindingForNode(nodeIds[0]!);
    const result = await orchestrator.launchNodeSubset(rigId, ["dev.driver"]);
    expect(result.alreadyRunning).toEqual([]);
    expect(result.launched).toEqual([expect.objectContaining({ logicalId: "dev.driver", status: "attention_required", error: expect.stringContaining("Session alive, agent not running") })]);
    expect(result.launched![0].error).toContain(session.sessionName);
    expect(result.launched![0].error).toContain("restart the agent");
    expect(tmux.createSession).not.toHaveBeenCalled();
    expect(tmux.killSession).not.toHaveBeenCalled();
    expect(tmux.sendKeys).not.toHaveBeenCalled();
    expect(sessionRegistry.getBindingForNode(nodeIds[0]!)).toEqual(before);
    expect(sessionRegistry.getSessionsForRig(rigId).find(s => s.id === session.id)?.status).toBe("running");
  });

  it.each([
    ["a resumable saved session", { restorePolicy: "resume_if_possible", resumeType: "claude_id", resumeToken: "token-1" }, "launch resumes from that snapshot's resume token"],
    ["a relaunch_fresh policy", { restorePolicy: "relaunch_fresh", resumeType: "claude_id", resumeToken: "token-1" }, "restore policy 'relaunch_fresh', so launch would start a fresh conversation"],
    ["a missing resume token", { restorePolicy: "resume_if_possible", resumeType: "claude_id", resumeToken: null }, "has no resume token for this seat, so launch would start nothing and ask for a decision"],
  ])("with %s, says what stopping and launching would actually do", async (saved, fields, says) => {
    const { rigId, session, snapshotId } = seedPreservedShell();
    setSavedSession(snapshotId, fields);
    const error = (await orchestrator.launchNodeSubset(rigId, ["dev.driver"])).launched![0].error!;
    expect(error).toContain(says);
    const resumable = saved === "a resumable saved session";
    // The resume route is offered only when it can resume, and it pins the snapshot that was checked.
    expect(error.includes(`rig seat stop ${session.sessionName} --reason`)).toBe(resumable);
    expect(error.includes(`rig launch ${rigId} dev.driver --snapshot-id ${snapshotId}`)).toBe(resumable);
    if (!resumable) expect(error).toContain(`launching from snapshot ${snapshotId} won't resume this conversation`);
    // The fresh route and the pane by hand are always there.
    expect(error).toContain(`rig seat launch ${session.sessionName} --fresh --stop --reason`);
    expect(error).toContain(`attach to tmux session '${session.sessionName}'`);
  });

  it.each([
    ["its own launch's run grant", "sess-0", "that snapshot records no resume token, and launch resumes the session file Pi wrote for this occupant"],
    ["another occupant's run grant", "sess-other", "has no resume token for this seat, so launch would start nothing and ask for a decision"],
  ])("a tokenless Pi occupant whose written session file has %s is told what stop-then-launch really does (#5224)", async (_label, grantSession, says) => {
    const { rigId, nodeIds, session, snapshotId } = seedPreservedShell("pi");
    setSavedSession(snapshotId, { restorePolicy: "resume_if_possible", resumeType: null, resumeToken: null });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-written-"));
    try {
      const file = path.join(dir, "2026-12-21T00-00-00-000Z_0197.jsonl");
      fs.writeFileSync(file, "first message\n");
      db.prepare(`INSERT INTO activity_grants (grant_id, node_id, generation, token_sha256, issued_by, issued_at, run_id, session_id)
        VALUES ('agrant-pi', ?, 'g', 'sha-pi', 'runner-launch', '2026-12-21T00:00:00Z', 'launch-own', ?)`).run(nodeIds[0], grantSession);
      const pi = { readRunnerSidecar: () => ({ state: { launchId: "launch-own", sessionFile: file } }) };
      const error = (await orchestrator.launchNodeSubset(rigId, ["dev.driver"], { adapters: { pi } as never })).launched![0].error!;
      expect(error).toContain(says);
      // The resume route is offered only with the occupant's own evidence; the pane is kept until the person chooses.
      const resumable = grantSession === "sess-0";
      expect(error.includes(`rig seat stop ${session.sessionName} --reason`)).toBe(resumable);
      expect(error.includes(`rig launch ${rigId} dev.driver --snapshot-id ${snapshotId}`)).toBe(resumable);
      if (!resumable) expect(error).toContain(`launching from snapshot ${snapshotId} won't resume this conversation`);
      expect(error).not.toContain("resumes from that snapshot's resume token");
      expect(error).toContain(`rig seat launch ${session.sessionName} --fresh --stop --reason`);
      expect(tmux.killSession).not.toHaveBeenCalled();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it.each(["subset", "single-seat"])("%s launch leaves an agent starting between the two samples running, not told to restart", async (route) => {
    const { rigId } = seedPreservedShell();
    const startedAt = "Fri Oct 9 07:00:01 2026";
    // The first sample is the idle shell; by the second, a foreground wrapper has taken the terminal.
    listProcesses.mockResolvedValueOnce([...processes]).mockResolvedValue([
      { ...processes[0]!, tpgid: 12 },
      { pid: 12, ppid: 10, pgid: 12, tpgid: 12, command: "bash ./start-agent.sh", executableName: "bash", startedAt },
    ]);
    const result = route === "subset"
      ? await orchestrator.launchNodeSubset(rigId, ["dev.driver"])
      : await orchestrator.launchSingleNode(rigId, "dev.driver");
    expect(result.alreadyRunning).toHaveLength(1);
    expect(result.launched ?? []).toEqual([]);
    expect(tmux.createSession).not.toHaveBeenCalled();
  });

  it("does not read a bound pane that no longer belongs to the session", async () => {
    const { rigId } = seedPreservedShell();
    tmux.listPanes.mockResolvedValue([{ id: "%7", index: 0, cwd: "/", width: 80, height: 24, active: true }] as never);
    const result = await orchestrator.launchNodeSubset(rigId, ["dev.driver"]);
    expect(result.alreadyRunning).toHaveLength(1);
    expect(listProcesses).not.toHaveBeenCalled();
  });

  it("#1822 automatic carry idle-shell advice does not pin an explicit snapshot", async () => {
    const { rigId, session } = seedPreservedShell();
    sessionRegistry.updateResumeToken(session.id, "claude_id", "idle-conversation");
    const capture = new SnapshotCapture({ db, rigRepo, sessionRegistry, eventBus, snapshotRepo, checkpointStore: new CheckpointStore(db) });
    capture.captureSnapshot(rigId, "auto-pre-down");
    sessionRegistry.updateStatus(session.id, "exited");
    const periodic = capture.captureSnapshot(rigId, "auto-periodic");
    sessionRegistry.updateStatus(session.id, "running"); // preserved shell, not a live agent
    const automatic = await orchestrator.launchSingleNode(rigId, "dev.driver");
    const advice = automatic.launched?.[0]?.error;
    expect(advice).toContain("To retry automatic resume:");
    expect(advice).toContain(`then rig launch ${rigId} dev.driver (`);
    expect(advice).toContain("reselects the latest usable snapshot");
    expect(advice).not.toContain("--snapshot-id");
    const explicit = await orchestrator.launchSingleNode(rigId, "dev.driver", { snapshotId: periodic.id });
    expect(explicit.launched?.[0]?.error).toContain("start nothing and ask for a decision");
    expect(tmux.createSession).not.toHaveBeenCalled();
  });

  it("single-seat launch also reports the stopped agent", async () => {
    const { rigId } = seedPreservedShell();
    const result = await orchestrator.launchSingleNode(rigId, "dev.driver");
    expect(result.alreadyRunning).toEqual([]);
    expect(result.launched![0].error).toContain("Session alive, agent not running");
    expect(result.nonTargetEffects).toEqual({ mode: "unchanged", reason: null, affected: [] });
  });

  it("preserves a live child behind a shell wrapper", async () => {
    const { rigId } = seedPreservedShell();
    processes.push({ pid: 11, ppid: 10, pgid: 10, tpgid: 10, command: "node agent.js", executableName: "node", startedAt: "Fri Oct 9 07:00:01 2026" });
    const result = await orchestrator.launchNodeSubset(rigId, ["dev.driver"]);
    expect(result.alreadyRunning).toHaveLength(1);
    expect(result.launched).toEqual([]);
  });

  it("does not classify an intentional terminal shell as an exited agent", async () => {
    const { rigId } = seedPreservedShell("terminal");
    const result = await orchestrator.launchNodeSubset(rigId, ["dev.driver"]);
    expect(result.alreadyRunning).toHaveLength(1);
    expect(listProcesses).not.toHaveBeenCalled();
  });

  it("does not replace a live session when process inspection fails", async () => {
    const { rigId } = seedPreservedShell();
    listProcesses.mockRejectedValue(new Error("ps unavailable"));
    const result = await orchestrator.launchNodeSubset(rigId, ["dev.driver"]);
    expect(result.alreadyRunning).toHaveLength(1);
    expect(tmux.createSession).not.toHaveBeenCalled();
  });

  it("uses the current terminal runtime even when the selected snapshot named an agent", async () => {
    const { rigId, nodeIds } = seedPreservedShell();
    db.prepare("UPDATE nodes SET runtime = 'terminal' WHERE id = ?").run(nodeIds[0]);
    const result = await orchestrator.launchNodeSubset(rigId, ["dev.driver"]);
    expect(result.alreadyRunning).toHaveLength(1);
    expect(listProcesses).not.toHaveBeenCalled();
  });

  it("keeps a newly resumed foreground agent running", async () => {
    const { rigId } = seedPreservedShell();
    tmux.getPaneCommand.mockResolvedValueOnce("bash" as never).mockResolvedValue("claude" as never);
    const result = await orchestrator.launchNodeSubset(rigId, ["dev.driver"]);
    expect(result.alreadyRunning).toHaveLength(1);
    expect(result.launched).toEqual([]);
  });

  it("does not emit node.held for running non-targets", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);
    const session = sessionRegistry.registerSession(nodeIds[1]!, "dev-guard@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    tmux.hasSession.mockImplementation(async (name: string) => name === "dev-guard@test-rig");

    await orchestrator.launchNodeSubset(rigId, ["dev.driver"]);

    const events = db.prepare("SELECT payload FROM events WHERE type = 'node.held'").all();
    expect(events).toHaveLength(0);
  });

  it("does not emit restore.subset_completed when no targets launched", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);
    const session = sessionRegistry.registerSession(nodeIds[0]!, "dev-driver@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    tmux.hasSession.mockImplementation(async (name: string) => name === "dev-driver@test-rig");

    await orchestrator.launchNodeSubset(rigId, ["dev.driver"]);

    const events = db.prepare("SELECT type FROM events WHERE type = 'restore.subset_completed'").all();
    expect(events).toHaveLength(0);
  });

  // OPR.0.4.3.28 correction — INVERT fail-closed-on-unknown for launch liveness. A tmux
  // probe error is NOT positive evidence of a live seat (only a TRUE hasSession is). Was:
  // failedTargets + hard 503. Now: PROCEED to launch + surface a non-blocking
  // liveness_probe_unknown warning so an operator can verify no live seat was squatted.
  it("proceed-on-unknown: tmux probe error LAUNCHES the node with a liveness warning (not failedTargets)", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);
    const session = sessionRegistry.registerSession(nodeIds[0]!, "dev-driver@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    tmux.hasSession.mockRejectedValue(new Error("tmux unavailable"));

    const result = await orchestrator.launchNodeSubset(rigId, ["dev.driver"]);

    expect(result.ok).toBe(true);
    expect(result.launched).toHaveLength(1);
    expect(result.launched![0].logicalId).toBe("dev.driver");
    expect(result.failedTargets ?? []).toHaveLength(0);
    expect(result.warnings?.some((w) => w.includes("liveness_probe_unknown") && w.includes("dev.driver"))).toBe(true);
  });

  // B1 regression: non-target with tmux probe error does NOT get node.held
  // Multi-target success: both targets launched, restore.subset_completed contains both
  it("launches multiple targets in one call with restore.subset_completed containing both", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);

    const result = await orchestrator.launchNodeSubset(rigId, ["dev.driver", "dev.guard"]);

    expect(result.ok).toBe(true);
    expect(result.launched).toHaveLength(2);
    const launchedIds = result.launched!.map((n) => n.logicalId).sort();
    expect(launchedIds).toEqual(["dev.driver", "dev.guard"]);
    expect(result.held).toHaveLength(0);

    const events = db.prepare("SELECT payload FROM events WHERE type = 'restore.subset_completed'").all() as { payload: string }[];
    expect(events).toHaveLength(1);
    const payload = JSON.parse(events[0]!.payload);
    const eventNodeIds = payload.result.nodes.map((n: { logicalId: string }) => n.logicalId).sort();
    expect(eventNodeIds).toEqual(["dev.driver", "dev.guard"]);
  });

  it("does not emit node.held for non-target with tmux probe error (fail-closed)", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);
    const session = sessionRegistry.registerSession(nodeIds[1]!, "dev-guard@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    tmux.hasSession.mockImplementation(async (name: string) => {
      if (name === "dev-guard@test-rig") throw new Error("tmux unavailable");
      return false;
    });

    await orchestrator.launchNodeSubset(rigId, ["dev.driver"]);

    const events = db.prepare("SELECT payload FROM events WHERE type = 'node.held'").all();
    expect(events).toHaveLength(0);
  });

  // B1 regression: mixed valid/invalid seats reports unmatchedIds
  it("reports unmatchedIds for seats that do not match any node", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);

    const result = await orchestrator.launchNodeSubset(rigId, ["dev.driver", "typo.seat"]);

    expect(result.ok).toBe(true);
    expect(result.launched).toHaveLength(1);
    expect(result.launched![0].logicalId).toBe("dev.driver");
    expect(result.unmatchedIds).toEqual(["typo.seat"]);
  });

  // B4 regression: stale non-target DB-running sessions marked detached so inventory projects heldReason
  it("marks stale non-target DB-running sessions detached before emitting node.held", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);
    const session = sessionRegistry.registerSession(nodeIds[1]!, "dev-guard@test-rig");
    sessionRegistry.updateStatus(session.id, "running");
    // tmux says guard is dead
    tmux.hasSession.mockResolvedValue(false);

    await orchestrator.launchNodeSubset(rigId, ["dev.driver"]);

    // Session should now be detached, not running
    const row = db.prepare("SELECT status FROM sessions WHERE id = ?").get(session.id) as { status: string };
    expect(row.status).toBe("detached");
    // And node.held should be emitted
    const events = db.prepare("SELECT payload FROM events WHERE type = 'node.held'").all() as { payload: string }[];
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]!.payload).logicalId).toBe("dev.guard");
  });

  describe("keeping the seat's pane (a running seat relaunched in place)", () => {
    function liveDriver(rigId: string, nodeId: string, pane = "%7") {
      const live = sessionRegistry.registerSession(nodeId, "dev-driver@test-rig");
      sessionRegistry.updateStatus(live.id, "running");
      sessionRegistry.updateBinding(nodeId, { tmuxSession: "dev-driver@test-rig", tmuxPane: pane });
      Object.assign(tmux, {
        hasSession: vi.fn(async () => true),
        listPanes: vi.fn(async () => [{ id: "%7", index: 0, cwd: "/", width: 80, height: 24, active: true }]),
        setRemainOnExit: vi.fn(async () => ({ ok: true as const })),
        signalPaneProcess: vi.fn(async () => ({ ok: true as const })),
        isPaneDead: vi.fn(async () => true),
        getDefaultShell: vi.fn(async () => "/bin/zsh"),
        respawnPane: vi.fn(async () => ({ ok: true as const })),
      });
      return live;
    }


    it("#4047 B missing adapter retires the provisional record without stopping a requested kept pane", async () => {
      const { rigId, nodeIds } = seedPodAwareRig();
      const nodeId = nodeIds[0]!;
      seedSnapshot(rigId, nodeIds, { [nodeId]: emptyStartupContext("claude-code") });
      const old = liveDriver(rigId, nodeId);
      const result = await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: {}, keepPane: true });
      expect(result.launched).toEqual([expect.objectContaining({ status: "attention_required",
        stage: "harness_rolled_back", error: expect.stringContaining("requested terminal was kept") })]);
      expect(tmux.killSession).not.toHaveBeenCalled();
      expect(tmux.createSession).not.toHaveBeenCalled();
      expect(sessionRegistry.getBindingForNode(nodeId)?.tmuxPane).toBe("%7");
      const rows = sessionRegistry.getSessionsForRig(rigId).filter(row => row.nodeId === nodeId);
      expect(rows).toHaveLength(2);
      expect(rows.every(row => row.status === "superseded")).toBe(true);
      expect(rows.some(row => row.id !== old.id)).toBe(true);
    });

    // #888: keep_alive's relaunch of a seat whose agent exited into its shell names the pane its check proved empty. The
    // takeover goes ahead only while that pane still holds nothing but its idle shell, read before any effect, again before
    // the pane is held, and inside each of the stop's signals, just before its kill. The plain keepPane takeover (a provider
    // switch's) is the case below it.
    describe("#888 keep_alive's relaunch into the pane its agent exited", () => {
      const startedAt = "Mon Dec  7 06:00:00 2026";
      const shell = { pid: 4242, ppid: 1, pgid: 4242, tpgid: 4242, executableName: "zsh", command: "-zsh", startedAt };
      const agent = { pid: 4243, ppid: 4242, pgid: 4243, tpgid: 4243, executableName: "claude", command: "claude", startedAt };
      // The signals that went, as the adapter sends them: its check runs after the pid read and just before the kill, and
      // true holds the signal back. The pane's shell lives until a signal reaches it.
      let sent: string[] = [];
      async function relaunch(rows: () => object[], pane = "%7", onHold?: () => void) {
        const { rigId, nodeIds } = seedPodAwareRig();
        seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext("claude-code") });
        const live = liveDriver(rigId, nodeIds[0]!);
        sent = [];
        Object.assign(tmux, {
          setRemainOnExit: vi.fn(async () => { onHold?.(); return { ok: true as const }; }),
          isPaneDead: vi.fn(async () => sent.length > 0),
          signalPaneProcess: vi.fn(async (target: string, signal: string, check?: (pane: string) => Promise<boolean>) => {
            if (check && await check(target)) return { ok: false as const, code: "guard_target_changed", message: "held back" };
            sent.push(signal);
            return { ok: true as const };
          }),
        });
        listProcesses.mockImplementation(async () => rows() as never);
        const adapter = readyAdapter("claude-code");
        const result = await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": adapter }, keepPane: true, emptyShellPane: pane });
        return { result, live, adapter, nodeId: nodeIds[0]! };
      }

      it("takes over a pane that still holds only its shell: the shell is ended with HUP, which an interactive shell exits on", async () => {
        const { result, adapter } = await relaunch(() => [shell]);
        expect(result.launched).toEqual([expect.objectContaining({ logicalId: "dev.driver", status: "fresh-primed" })]);
        expect(sent).toEqual(["HUP"]);
        expect(adapter.launchHarness).toHaveBeenCalledOnce();
      });

      it("leaves the pane alone when something starts there while the pane is being held, after the last check before it", async () => {
        // Every read before setRemainOnExit sees the shell alone; from then on, a child started in it.
        let held = false;
        const { result, live, adapter } = await relaunch(() => (held ? [{ ...shell, tpgid: 4243 }, agent] : [shell]), "%7", () => { held = true; });
        expect(result.launched).toEqual([expect.objectContaining({ status: "failed", nothingStopped: true,
          error: expect.stringContaining("couldn't be confirmed to hold only its idle shell (something runs there, or it couldn't be read), so nothing was sent to it") })]);
        expect(sent).toEqual([]);
        expect((tmux as any).respawnPane).not.toHaveBeenCalled();
        expect(adapter.launchHarness).not.toHaveBeenCalled();
        expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(live.id)).toEqual({ status: "running" });
      });

      it.each([
        ["a person started an agent there since the check", () => [{ ...shell, tpgid: 4243 }, agent], "%7"],
        ["a job is suspended in the shell", () => [shell, { ...agent, tpgid: 4242 }], "%7"],
        ["the process listing can't be read", () => { throw new Error("ps failed"); }, "%7"],
        ["the seat's pane isn't the one the check proved", () => [shell], "%8"],
      ] as const)("leaves the pane alone, before any effect, when %s", async (_case, rows, pane) => {
        const { result, live, adapter, nodeId } = await relaunch(rows, pane);
        expect(result.launched).toEqual([expect.objectContaining({ status: "failed", notStarted: true,
          error: expect.stringContaining("no longer holds only the shell its agent exited into") })]);
        expect((tmux as any).signalPaneProcess).not.toHaveBeenCalled();
        expect((tmux as any).setRemainOnExit).not.toHaveBeenCalled();
        expect((tmux as any).respawnPane).not.toHaveBeenCalled();
        expect(adapter.launchHarness).not.toHaveBeenCalled();
        expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(live.id)).toEqual({ status: "running" });
        expect(sessionRegistry.getBindingForNode(nodeId)?.tmuxPane).toBe("%7");
      });

      it("leaves the pane alone when something starts there after the first check, just before the stop", async () => {
        // The first check's two samples see the shell alone; every later read sees a child started in it.
        let reads = 0;
        const { result, live, adapter } = await relaunch(() => (++reads <= 2 ? [shell] : [{ ...shell, tpgid: 4243 }, agent]));
        expect(result.launched).toEqual([expect.objectContaining({ status: "failed", nothingStopped: true,
          error: expect.stringContaining("couldn't be confirmed to hold only its idle shell (something runs there, or it couldn't be read), so nothing was stopped") })]);
        expect((tmux as any).signalPaneProcess).not.toHaveBeenCalled();
        expect((tmux as any).setRemainOnExit).not.toHaveBeenCalled();
        expect((tmux as any).respawnPane).not.toHaveBeenCalled();
        expect(adapter.launchHarness).not.toHaveBeenCalled();
        // The launch's compensation puts the seat's session back as it was.
        expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(live.id)).toEqual({ status: "running" });
      });
    });

    it("ends the seat's process in its own pane and starts a shell there, with no new session, then launches it there", async () => {
      const { rigId, nodeIds } = seedPodAwareRig();
      seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext("claude-code") });
      const live = liveDriver(rigId, nodeIds[0]!);
      const adapter = readyAdapter("claude-code");
      // Without it, a running seat is left alone.
      expect((await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": adapter } })).alreadyRunning)
        .toEqual([expect.objectContaining({ logicalId: "dev.driver" })]);
      expect(adapter.launchHarness).not.toHaveBeenCalled();

      const result = await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": adapter }, keepPane: true });
      expect(result.launched).toEqual([expect.objectContaining({ logicalId: "dev.driver", status: "fresh-primed" })]);
      expect(tmux.createSession).not.toHaveBeenCalled();
      expect(tmux.killSession).not.toHaveBeenCalled();
      expect((tmux as any).signalPaneProcess).toHaveBeenCalledWith("%7", "TERM");
      expect((tmux as any).respawnPane).toHaveBeenCalledWith("%7", "/bin/zsh", expect.objectContaining({
        env: expect.objectContaining({ OPENRIG_NODE_ID: nodeIds[0], OPENRIG_SESSION_NAME: "dev-driver@test-rig" }) }));
      expect(adapter.launchHarness).toHaveBeenCalledOnce();
      expect(sessionRegistry.getBindingForNode(nodeIds[0]!)).toMatchObject({ tmuxSession: "dev-driver@test-rig", tmuxPane: "%7" });
      expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(live.id)).toEqual({ status: "superseded" });
    });

    it("#5222: the shell it starts in the kept pane is a login shell, as a fresh pane's is", async () => {
      const { rigId, nodeIds } = seedPodAwareRig();
      seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext("claude-code") });
      liveDriver(rigId, nodeIds[0]!);
      const result = await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": readyAdapter("claude-code") }, keepPane: true });
      expect(result.launched).toEqual([expect.objectContaining({ logicalId: "dev.driver", status: "fresh-primed" })]);
      // The command stays the explicit default shell (KI-14); the option starts it with -l.
      expect((tmux as any).respawnPane).toHaveBeenCalledWith("%7", "/bin/zsh", expect.objectContaining({ loginShell: true }));
    });

    it("#3253: a takeover chooses its path before the process is ended, and goes ahead without a limit it can't apply", async () => {
      const { rigId, nodeIds } = seedPodAwareRig();
      seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext("claude-code") });
      liveDriver(rigId, nodeIds[0]!);
      const order: string[] = [];
      const notice = { state: "not_applied", kind: "unverified", reason: "asking the systemd user manager timed out", retryable: true,
        requested: { tasksMax: 256 } };
      const plan = vi.fn(async () => { order.push("plan"); return notice; });
      const signal = (tmux as any).signalPaneProcess;
      (tmux as any).signalPaneProcess = vi.fn(async (...a: unknown[]) => { order.push("signal"); return signal(...a); });
      Object.assign(tmux, { seatProcessLimitsRecoveryPlan: plan });
      const adapter = readyAdapter("claude-code");
      await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": adapter }, keepPane: true });
      expect(order[0]).toBe("plan");
      // the respawn runs in recovery mode: a limit can't stop it once the process has ended
      expect((tmux as any).respawnPane).toHaveBeenCalledWith(expect.anything(), expect.anything(),
        expect.objectContaining({ processLimitsMode: "recovery" }));
    });

    it("launches a kept running effort in place of the saved one, without saving it as the seat's choice", async () => {
      const { rigId, nodeIds } = seedPodAwareRig();
      db.prepare("UPDATE nodes SET effort = 'low' WHERE id = ?").run(nodeIds[0]);
      seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext("claude-code") });
      liveDriver(rigId, nodeIds[0]!);
      const adapter = readyAdapter("claude-code");
      const onLaunchEffort = vi.fn();
      const result = await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": adapter }, keepPane: true, keepEffort: "high", onLaunchEffort });
      expect(result.launched).toEqual([expect.objectContaining({ logicalId: "dev.driver", status: "fresh-primed" })]);
      expect(adapter.launchHarness).toHaveBeenCalledWith(expect.objectContaining({ effort: "high" }), expect.anything());
      expect(onLaunchEffort).toHaveBeenCalledWith({ effort: "high", source: "kept" });
      expect(db.prepare("SELECT effort, effort_choice FROM nodes WHERE id = ?").get(nodeIds[0])).toEqual({ effort: "low", effort_choice: null });
    });

    it("an explicit effort choice saved after the switch read the seat, during the relaunch's own awaits, wins over the kept effort, and says so", async () => {
      const { rigId, nodeIds } = seedPodAwareRig();
      db.prepare("UPDATE nodes SET effort = 'low' WHERE id = ?").run(nodeIds[0]);
      seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext("claude-code") });
      liveDriver(rigId, nodeIds[0]!);
      // The choice lands while the relaunch is respawning the pane: after the switch read "no choice", before the launch.
      (tmux as any).respawnPane = vi.fn(async () => {
        db.prepare("UPDATE nodes SET effort_choice = 'medium' WHERE id = ?").run(nodeIds[0]);
        return { ok: true as const };
      });
      const adapter = readyAdapter("claude-code");
      const onLaunchEffort = vi.fn();
      const result = await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": adapter }, keepPane: true, keepEffort: "high", onLaunchEffort });
      expect(result.launched).toEqual([expect.objectContaining({ logicalId: "dev.driver", status: "fresh-primed" })]);
      expect(adapter.launchHarness).toHaveBeenCalledWith(expect.objectContaining({ effort: "medium" }), expect.anything());
      expect(onLaunchEffort).toHaveBeenCalledWith({ effort: "medium", source: "seat_choice" });
      expect(db.prepare("SELECT effort, effort_choice FROM nodes WHERE id = ?").get(nodeIds[0])).toEqual({ effort: "low", effort_choice: "medium" });
    });

    it("reports the effort a relaunch without a kept effort selected: a newer explicit choice saved during its awaits", async () => {
      const { rigId, nodeIds } = seedPodAwareRig();
      db.prepare("UPDATE nodes SET effort = 'low', effort_choice = 'low' WHERE id = ?").run(nodeIds[0]);
      seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext("claude-code") });
      liveDriver(rigId, nodeIds[0]!);
      (tmux as any).respawnPane = vi.fn(async () => {
        db.prepare("UPDATE nodes SET effort_choice = 'medium' WHERE id = ?").run(nodeIds[0]);
        return { ok: true as const };
      });
      const adapter = readyAdapter("claude-code");
      const onLaunchEffort = vi.fn();
      await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": adapter }, keepPane: true, onLaunchEffort });
      expect(adapter.launchHarness).toHaveBeenCalledWith(expect.objectContaining({ effort: "medium" }), expect.anything());
      expect(onLaunchEffort).toHaveBeenCalledWith({ effort: "medium", source: "seat_choice" });
    });

    it("a pane that isn't in the seat's session is left alone, and the seat's records are put back", async () => {
      const { rigId, nodeIds } = seedPodAwareRig();
      seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext("claude-code") });
      const live = liveDriver(rigId, nodeIds[0]!, "%8");
      const result = await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": readyAdapter("claude-code") }, keepPane: true });
      expect(result.launched).toEqual([expect.objectContaining({ logicalId: "dev.driver", status: "failed", error: expect.stringContaining("nothing was stopped") })]);
      expect((tmux as any).signalPaneProcess).not.toHaveBeenCalled();
      expect((tmux as any).respawnPane).not.toHaveBeenCalled();
      expect(sessionRegistry.getBindingForNode(nodeIds[0]!)).toMatchObject({ tmuxSession: "dev-driver@test-rig", tmuxPane: "%8" });
      expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(live.id)).toEqual({ status: "running" });
    });

    // #2940: a compensation writes the seat's earlier statuses back, running included. That is an observation: a stop
    // requested on the row in the meantime (a seat stop whose kill hasn't completed) survives it.
    it("a failed takeover's compensation that writes running back keeps a pending stop request", async () => {
      const { rigId, nodeIds } = seedPodAwareRig();
      seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext("claude-code") });
      const live = liveDriver(rigId, nodeIds[0]!, "%8");
      sessionRegistry.requestStop(live.id, "pending-stop");
      const writes = vi.spyOn(sessionRegistry, "updateStatus");
      const result = await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": readyAdapter("claude-code") }, keepPane: true });
      expect(result.launched).toEqual([expect.objectContaining({ logicalId: "dev.driver", status: "failed" })]);
      expect(writes).toHaveBeenCalledWith(live.id, "running");
      expect(db.prepare("SELECT status, intentionally_stopped, stop_attempt FROM sessions WHERE id = ?").get(live.id))
        .toEqual({ status: "running", intentionally_stopped: 1, stop_attempt: "pending-stop" });
    });

    it("carries the running Claude executable through takeover to the continuation", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "continuation-executable-"));
      try {
        const executable = path.join(root, "claude");
        fs.writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        const { rigId, nodeIds } = seedPodAwareRig();
        seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext("claude-code") });
        liveDriver(rigId, nodeIds[0]!);
        tmux.getPanePid.mockResolvedValue(10 as never);
        processes = [{ pid: 10, ppid: 1, pgid: 10, tpgid: 10, command: `${executable} --session-id original`,
          executableName: "claude", startedAt: "Fri Oct 9 07:00:00 2026" }];
        const adapter = readyAdapter("claude-code");
        (tmux as any).signalPaneProcess.mockImplementation(async () => { processes = []; return { ok: true }; });
        await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": adapter }, keepPane: true });
        expect(adapter.launchHarness).toHaveBeenCalledWith(expect.objectContaining({ claudeExecutable: fs.realpathSync(executable) }), expect.anything());
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });

    // #3766 (dev-review2's slice 03 must-fix): the kept pane's executable is the running Claude's resolved file, never the
    // installation's launcher; the launcher is carried forward with it, from the running Claude's own launch record, else
    // reconstructed from its command line (and labelled so).
    it.each([true, false])("carries the installation's launcher forward with the kept pane's executable (recorded: %s)", async (recorded) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "continuation-launcher-"));
      try {
        const executable = path.join(root, "claude");
        fs.writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        const { rigId, nodeIds } = seedPodAwareRig();
        seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext("claude-code") });
        const live = liveDriver(rigId, nodeIds[0]!);
        const startedAt = "Fri Oct 9 07:00:00 2026";
        if (recorded) {
          sessionRegistry.recordClaudeLaunch(live.id, { pid: 10, startedAt, launcher: "/home/u/.local/bin/claude", launcherHow: "the launch's `claude`, found on its PATH",
            executable: "/home/u/.local/share/claude/versions/2.1.300", version: "2.1.300", by: "startup", recordedAt: "t" });
        }
        tmux.getPanePid.mockResolvedValue(10 as never);
        processes = [{ pid: 10, ppid: 1, pgid: 10, tpgid: 10, command: `${executable} --session-id original`, executableName: "claude", startedAt }];
        const adapter = readyAdapter("claude-code");
        (tmux as any).signalPaneProcess.mockImplementation(async () => { processes = []; return { ok: true }; });
        await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": adapter }, keepPane: true });
        expect(adapter.launchHarness).toHaveBeenCalledWith(expect.objectContaining({ claudeExecutable: fs.realpathSync(executable),
          claudeLauncher: recorded ? { path: "/home/u/.local/bin/claude", how: "the launch's `claude`, found on its PATH", reconstructed: false }
            : { path: executable, how: expect.stringContaining("reconstructed when the pane was kept"), reconstructed: true } }), expect.anything());
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });

    // dev-review's re-check gap: a record with no launcher (the launch named only its file) has none to carry, and nothing
    // is reconstructed in its place, though the command line names a link. The re-checks' shared must: a reconstruction
    // from the plain file the running Claude runs as argv[0] (a Homebrew cask's) has none either.
    it.each([
      ["a record with no launcher", "none"],
      ["a record naming a version file as its launcher (a backstop)", "version"],
      ["no record, the running plain file as argv[0]", "unrecorded"],
      // dev-review's gap D: a process listing doesn't name the OS's file (argv[0] and the OS's name are both `claude`), so
      // the kept pane reads it from the OS, as production does.
      ["no record, the running plain file as argv[0], its OS file read from the OS", "unrecorded-os-read"],
    ] as const)("a kept pane carries no launcher: %s", async (_name, recordKind) => {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "continuation-launcher-")));
      try {
        const cask = path.join(root, "Caskroom", "claude-code", "2.1.300", "claude");
        fs.mkdirSync(path.dirname(cask), { recursive: true });
        fs.writeFileSync(cask, "\x7fELF", { mode: 0o755 });
        const link = path.join(root, "bin", "claude");
        fs.mkdirSync(path.dirname(link));
        fs.symlinkSync(cask, link);
        const { rigId, nodeIds } = seedPodAwareRig();
        seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext("claude-code") });
        const live = liveDriver(rigId, nodeIds[0]!);
        const startedAt = "Fri Oct 9 07:00:00 2026";
        if (recordKind !== "unrecorded" && recordKind !== "unrecorded-os-read") {
          sessionRegistry.recordClaudeLaunch(live.id, { pid: 10, startedAt, launcher: recordKind === "version" ? path.join(root, "versions", "2.1.300") : null,
            launcherHow: "recorded", executable: cask, version: "2.1.300", by: "startup", recordedAt: "t" });
        }
        tmux.getPanePid.mockResolvedValue(10 as never);
        const named = recordKind === "unrecorded" || recordKind === "unrecorded-os-read" ? cask : link;
        if (recordKind === "unrecorded-os-read") osFiles.set(10, cask);
        processes = [{ pid: 10, ppid: 1, pgid: 10, tpgid: 10, command: `${named} --session-id original`, executableName: "claude",
          ...(recordKind === "unrecorded-os-read" ? {} : { executablePath: cask }), startedAt }];
        const adapter = readyAdapter("claude-code");
        (tmux as any).signalPaneProcess.mockImplementation(async () => { processes = []; return { ok: true }; });
        await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": adapter }, keepPane: true });
        expect(adapter.launchHarness).toHaveBeenCalledWith(expect.objectContaining({ claudeExecutable: cask }), expect.anything());
        expect(adapter.launchHarness.mock.calls[0]![0]).not.toHaveProperty("claudeLauncher");
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });

    it.skipIf(!["darwin", "linux"].includes(process.platform))("provider takeover captures launch before stopping and passes it transiently to the adapter", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "continuation-capture-"));
      const executable = path.join(root, "claude"), script = path.join(root, "owned-child.cjs");
      fs.writeFileSync(executable, '#!/bin/sh\nprintf "  --settings <file>  Settings\\n  --model <model>  Model\\n  --resume <id>  Resume\\n"\n', { mode: 0o755 });
      fs.writeFileSync(script, 'console.log("ready");setInterval(()=>{},1000)');
      const child = spawn(process.execPath, [script, "--settings", "/custom rules.json", "--model", "opus"], {
        env: { PATH: process.env.PATH!, HOME: root, CLAUDE_CONFIG_DIR: "/custom config", CUSTOM_SETTING: "transient-only" }, stdio: ["ignore", "pipe", "ignore"],
      });
      try {
        await once(child.stdout!, "data");
        const { rigId, nodeIds } = seedPodAwareRig();
        seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext("claude-code") });
        liveDriver(rigId, nodeIds[0]!);
        (tmux as any).differingSessionEnv = vi.fn(async () => ["CUSTOM_SETTING"]);
        tmux.getPanePid.mockResolvedValue(child.pid! as never);
        // Pane/lineage is simulated; argv/environment are read from this real owned child.
        processes = [{ pid: child.pid!, ppid: process.pid, pgid: child.pid!, tpgid: child.pid!, command: `${executable} --session-id original`, executableName: "claude", startedAt: "Fri Oct 9 07:00:00 2026" }];
        const adapter = readyAdapter("claude-code");
        (tmux as any).signalPaneProcess.mockImplementation(async () => { processes = []; return { ok: true }; });
        const result = await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": adapter }, keepPane: true, keepClaudeLaunch: true });
        expect(adapter.launchHarness).toHaveBeenCalledWith(expect.objectContaining({ claudeLaunch: expect.objectContaining({
          args: ["--settings", "/custom rules.json", "--model", "opus"], configDir: "/custom config",
        }) }), expect.anything());
        expect(result.warnings?.join(" ")).toContain("Kept mapped running Claude options, including settings; the running launch had --model opus;");
        expect(JSON.stringify(result)).not.toContain("transient-only");
        expect(JSON.stringify(db.prepare("SELECT * FROM snapshots").all())).not.toContain("transient-only");
      } finally { child.kill("SIGTERM"); await once(child, "close"); fs.rmSync(root, { recursive: true, force: true }); }
    }, 15_000);

    it.skipIf(!["darwin", "linux"].includes(process.platform))("keeps a hand-written denied MCP server list across two relaunches that save none, and removes the one OpenRig sent", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "continuation-handwritten-"));
      const executable = path.join(root, "claude"), script = path.join(root, "owned-child.cjs");
      fs.writeFileSync(executable, '#!/bin/sh\nprintf "  --settings <file>  Settings\\n  --resume <id>  Resume\\n"\n', { mode: 0o755 });
      fs.writeFileSync(script, 'console.log("ready");setInterval(()=>{},1000)');
      const children: ReturnType<typeof spawn>[] = [];
      // Each running Claude is a real owned child with the arguments the launch before it sent; only the pane is simulated.
      const run = async (args: string[]) => {
        const child = spawn(process.execPath, [script, ...args], { env: { PATH: process.env.PATH!, HOME: root }, stdio: ["ignore", "pipe", "ignore"] });
        children.push(child);
        await once(child.stdout!, "data");
        tmux.getPanePid.mockResolvedValue(child.pid! as never);
        processes = [{ pid: child.pid!, ppid: process.pid, pgid: child.pid!, tpgid: child.pid!, command: `${executable} --session-id original`,
          executableName: "claude", startedAt: "Fri Oct 9 07:00:00 2026" }];
      };
      try {
        const { rigId, nodeIds } = seedPodAwareRig();
        seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext("claude-code") });
        const live = liveDriver(rigId, nodeIds[0]!);
        sessionRegistry.updateResumeToken(live.id, "claude_id", "original");
        // A snapshot of the live seat, so the relaunch resumes its conversation with the captured arguments.
        new SnapshotCapture({ db, rigRepo, sessionRegistry, eventBus, snapshotRepo, checkpointStore: new CheckpointStore(db) }).captureSnapshot(rigId, "manual");
        const sent: string[] = [];
        const send = vi.fn(async (_target: string, text: string) => { sent.push(text); return { ok: true as const }; });
        Object.assign(tmux, { sendText: send, sendShellCommand: send, sendKeys: vi.fn(async () => ({ ok: true as const })),
          setSessionEnv: vi.fn(async () => {}), differingSessionEnv: vi.fn(async () => []),
          signalPaneProcess: vi.fn(async () => { processes = []; return { ok: true }; }) });
        const claude = new ClaudeCodeAdapter({ tmux: tmux as any, sleep: async () => {},
          fsOps: { readFile: (file: string) => { throw new Error(`Not found: ${file}`); }, writeFile: () => {}, exists: () => false,
            mkdirp: () => {}, copyFile: () => {}, listFiles: () => [] } as never });
        const adapter = { ...readyAdapter("claude-code"),
          launchHarness: vi.fn((...input: Parameters<ClaudeCodeAdapter["launchHarness"]>) => claude.launchHarness(...input)) };
        const list = [{ serverName: "hand-written" }];
        const launches = new AppliedLaunchObservationStore(db);
        const generation = () => sessionRegistry.currentOccupantTenure(nodeIds[0]!)!.generationUuid;
        let args = ["--settings", JSON.stringify({ deniedMcpServers: list })];
        for (const relaunch of [1, 2]) {
          await run(args);
          sent.length = 0;
          const result = await orchestrator.launchSingleNode(rigId, "dev.driver",
            { adapters: { "claude-code": adapter as never }, keepPane: true, keepClaudeLaunch: true });
          const words = sent.flatMap(text => shellWords(text) ?? []);
          const at = words.indexOf("--settings");
          expect(at, `relaunch ${relaunch}: ${JSON.stringify({ sent, result })}`).toBeGreaterThan(-1);
          expect(JSON.parse(words[at + 1]!).deniedMcpServers, `relaunch ${relaunch}`).toEqual(list);
          expect((result.warnings ?? []).join(" "), `relaunch ${relaunch}`).toContain("has a deniedMcpServers that OpenRig didn't send");
          args = ["--settings", words[at + 1]!];
        }
        // The same running list, recorded as the one OpenRig sent: with none saved, the relaunch removes it.
        expect(launches.recordGeneration(generation(), { ...observeClaudePermission("--permission-mode auto"),
          claudeDeniedMcpServers: ["hand-written"] })).toBe(true);
        await run(args);
        sent.length = 0;
        const result = await orchestrator.launchSingleNode(rigId, "dev.driver",
          { adapters: { "claude-code": adapter as never }, keepPane: true, keepClaudeLaunch: true });
        expect(sent.join(" "), JSON.stringify(result)).toContain("--resume");
        expect(sent.join(" ")).not.toContain("hand-written");
        expect((result.warnings ?? []).join(" ")).not.toContain("denied MCP server");
      } finally {
        for (const child of children) { child.kill("SIGTERM"); }
        fs.rmSync(root, { recursive: true, force: true });
      }
    }, 30_000);

    // #3245: the token-only provider switch relaunches the running Claude's own arguments; with launch.claude_sideload
    // off they leave off what a fresh launch would, so Claude doesn't refuse them under managed disableSideloadFlags.
    it.skipIf(!["darwin", "linux"].includes(process.platform))("provider takeover with launch.claude_sideload off leaves the plugin-backed agent and plugin folders off the captured launch", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "continuation-sideload-"));
      const executable = path.join(root, "claude"), script = path.join(root, "owned-child.cjs");
      fs.writeFileSync(executable, '#!/bin/sh\nprintf "  --agent <agent>  Agent\\n  --plugin-dir <path>  Plugin\\n  --settings <file>  Settings\\n  --model <model>  Model\\n  --resume <id>  Resume\\n"\n', { mode: 0o755 });
      fs.writeFileSync(script, 'console.log("ready");setInterval(()=>{},1000)');
      const child = spawn(process.execPath, [script, "--agent", "openrig:reviewer", "--plugin-dir", "/seat/plugin", "--plugin-dir=/extra", "--model", "opus"], {
        env: { PATH: process.env.PATH!, HOME: root }, stdio: ["ignore", "pipe", "ignore"],
      });
      vi.stubEnv("OPENRIG_LAUNCH_CLAUDE_SIDELOAD", "false");
      try {
        await once(child.stdout!, "data");
        const { rigId, nodeIds } = seedPodAwareRig();
        seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext("claude-code") });
        liveDriver(rigId, nodeIds[0]!);
        (tmux as any).differingSessionEnv = vi.fn(async () => []);
        tmux.getPanePid.mockResolvedValue(child.pid! as never);
        processes = [{ pid: child.pid!, ppid: process.pid, pgid: child.pid!, tpgid: child.pid!, command: `${executable} --session-id original`, executableName: "claude", startedAt: "Fri Oct 9 07:00:00 2026" }];
        const adapter = readyAdapter("claude-code");
        (tmux as any).signalPaneProcess.mockImplementation(async () => { processes = []; return { ok: true }; });
        const result = await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": adapter }, keepPane: true, keepClaudeLaunch: true });
        expect(adapter.launchHarness).toHaveBeenCalledWith(expect.objectContaining({ claudeLaunch: expect.objectContaining({
          args: ["--model", "opus"], dropped: ["--agent", "--plugin-dir"],
        }) }), expect.anything());
        expect(result.warnings?.join(" ")).toContain("claude_sideload_off: not carried from the running Claude, because launch.claude_sideload is off and each loads through a plugin: --agent openrig:reviewer, --plugin-dir /seat/plugin, --plugin-dir /extra");
      } finally { vi.unstubAllEnvs(); child.kill("SIGTERM"); await once(child, "close"); fs.rmSync(root, { recursive: true, force: true }); }
    }, 15_000);

    // #4797's kept model reaches the one route with captured arguments too: it goes with the captured launch, whose
    // --model it replaces (resolveContinuationModel), and the result names it as on every other route.
    it.skipIf(!["darwin", "linux"].includes(process.platform))("a kept model reaches a kept pane's captured Claude launch, and the result names it", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "continuation-keep-model-"));
      const executable = path.join(root, "claude"), script = path.join(root, "owned-child.cjs");
      fs.writeFileSync(executable, '#!/bin/sh\nprintf "  --settings <file>  Settings\\n  --model <model>  Model\\n  --resume <id>  Resume\\n"\n', { mode: 0o755 });
      fs.writeFileSync(script, 'console.log("ready");setInterval(()=>{},1000)');
      const child = spawn(process.execPath, [script, "--settings", "/custom rules.json", "--model", "opus"], {
        env: { PATH: process.env.PATH!, HOME: root }, stdio: ["ignore", "pipe", "ignore"],
      });
      try {
        await once(child.stdout!, "data");
        const { rigId, nodeIds } = seedPodAwareRig();
        seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext("claude-code") });
        liveDriver(rigId, nodeIds[0]!);
        (tmux as any).differingSessionEnv = vi.fn(async () => []);
        tmux.getPanePid.mockResolvedValue(child.pid! as never);
        processes = [{ pid: child.pid!, ppid: process.pid, pgid: child.pid!, tpgid: child.pid!, command: `${executable} --session-id original`, executableName: "claude", startedAt: "Fri Oct 9 07:00:00 2026" }];
        const adapter = readyAdapter("claude-code");
        (tmux as any).signalPaneProcess.mockImplementation(async () => { processes = []; return { ok: true }; });
        const result = await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": adapter }, keepPane: true, keepClaudeLaunch: true,
          keepModel: "claude-opus-5-5" });
        expect(adapter.launchHarness).toHaveBeenCalledWith(expect.objectContaining({ model: "claude-opus-5-5", claudeLaunch: expect.objectContaining({
          args: ["--settings", "/custom rules.json", "--model", "opus"], keepModel: "claude-opus-5-5",
        }) }), expect.anything());
        expect(result.ok && result.launched[0]).toMatchObject({ keptModel: { model: "claude-opus-5-5", insteadOf: null } });
        // The seat's saved model is unchanged: it was given for this launch only.
        expect((db.prepare("SELECT model FROM nodes WHERE id = ?").get(nodeIds[0]!) as { model: string | null }).model).toBeNull();
      } finally { child.kill("SIGTERM"); await once(child, "close"); fs.rmSync(root, { recursive: true, force: true }); }
    }, 15_000);

    // Captured arguments decide the model only on a resume (the adapter uses them only with a resume token). A kept pane's
    // fresh start launches the seat's saved model, so its restore still says that model replaced the snapshot's.
    it.skipIf(!["darwin", "linux"].includes(process.platform))("a kept pane's fresh start with captured arguments still says the saved model replaced the snapshot's", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "continuation-fresh-note-"));
      const executable = path.join(root, "claude"), script = path.join(root, "owned-child.cjs");
      fs.writeFileSync(executable, '#!/bin/sh\nprintf "  --settings <file>  Settings\\n  --model <model>  Model\\n  --resume <id>  Resume\\n"\n', { mode: 0o755 });
      fs.writeFileSync(script, 'console.log("ready");setInterval(()=>{},1000)');
      const child = spawn(process.execPath, [script, "--settings", "/custom rules.json", "--model", "opus"], {
        env: { PATH: process.env.PATH!, HOME: root }, stdio: ["ignore", "pipe", "ignore"],
      });
      try {
        await once(child.stdout!, "data");
        const { rigId, nodeIds } = seedPodAwareRig();
        seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext("claude-code") }, { model: "claude-sonnet-5-5" });
        db.prepare("UPDATE nodes SET model = ? WHERE id = ?").run("claude-opus-5-5", nodeIds[0]!);
        liveDriver(rigId, nodeIds[0]!);
        (tmux as any).differingSessionEnv = vi.fn(async () => []);
        tmux.getPanePid.mockResolvedValue(child.pid! as never);
        processes = [{ pid: child.pid!, ppid: process.pid, pgid: child.pid!, tpgid: child.pid!, command: `${executable} --session-id original`, executableName: "claude", startedAt: "Fri Oct 9 07:00:00 2026" }];
        const adapter = readyAdapter("claude-code");
        (tmux as any).signalPaneProcess.mockImplementation(async () => { processes = []; return { ok: true }; });
        const result = await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": adapter }, keepPane: true, keepClaudeLaunch: true });
        expect(adapter.launchHarness).toHaveBeenCalledWith(expect.objectContaining({ model: "claude-opus-5-5", claudeLaunch: expect.objectContaining({
          args: ["--settings", "/custom rules.json", "--model", "opus"] }) }), expect.anything());
        expect(result.warnings?.join(" ")).toContain("Restore: dev.driver: this restore launched the seat's saved model claude-opus-5-5, not claude-sonnet-5-5 from the snapshot.");
      } finally { child.kill("SIGTERM"); await once(child, "close"); fs.rmSync(root, { recursive: true, force: true }); }
    }, 15_000);

    // On a resume, captured arguments keep their own --model (resolveContinuationModel), so a kept model is in place of
    // that one, not the seat's saved model, and the result and its note say so.
    it.skipIf(!["darwin", "linux"].includes(process.platform))("a kept model on a resumed kept pane names the running --model it replaced", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "continuation-resume-keep-"));
      const executable = path.join(root, "claude"), script = path.join(root, "owned-child.cjs");
      fs.writeFileSync(executable, '#!/bin/sh\nprintf "  --settings <file>  Settings\\n  --model <model>  Model\\n  --resume <id>  Resume\\n"\n', { mode: 0o755 });
      fs.writeFileSync(script, 'console.log("ready");setInterval(()=>{},1000)');
      const child = spawn(process.execPath, [script, "--settings", "/custom rules.json", "--model", "opus"], {
        env: { PATH: process.env.PATH!, HOME: root }, stdio: ["ignore", "pipe", "ignore"],
      });
      try {
        await once(child.stdout!, "data");
        const { rigId, nodeIds } = seedPodAwareRig();
        seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext("claude-code") },
          { session: { resumeType: "claude_id", resumeToken: "tok-resume", restorePolicy: "resume_if_possible" } });
        db.prepare("UPDATE nodes SET model = ? WHERE id = ?").run("claude-sonnet-5-5", nodeIds[0]!);
        liveDriver(rigId, nodeIds[0]!);
        (tmux as any).differingSessionEnv = vi.fn(async () => []);
        tmux.getPanePid.mockResolvedValue(child.pid! as never);
        processes = [{ pid: child.pid!, ppid: process.pid, pgid: child.pid!, tpgid: child.pid!, command: `${executable} --session-id original`, executableName: "claude", startedAt: "Fri Oct 9 07:00:00 2026" }];
        const adapter = readyAdapter("claude-code");
        (tmux as any).signalPaneProcess.mockImplementation(async () => { processes = []; return { ok: true }; });
        const result = await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": adapter }, keepPane: true, keepClaudeLaunch: true,
          keepModel: "claude-opus-5-5" });
        // The premise: this launch resumes, with the captured arguments.
        expect(adapter.launchHarness).toHaveBeenCalledWith(expect.objectContaining({ claudeLaunch: expect.objectContaining({ keepModel: "claude-opus-5-5" }) }),
          expect.objectContaining({ resumeToken: "tok-resume" }));
        expect(result.ok && result.launched[0]).toMatchObject({ keptModel: { model: "claude-opus-5-5", insteadOf: "opus" } });
        expect(result.warnings?.join(" ")).toContain("selected claude-opus-5-5 for this launch (--keep-model) in place of opus, the model it would otherwise use;");
      } finally { child.kill("SIGTERM"); await once(child, "close"); fs.rmSync(root, { recursive: true, force: true }); }
    }, 15_000);

    it("keeps a seat's Claude MCP opt-out beside the retained executable on the continuation", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "continuation-executable-"));
      try {
        const executable = path.join(root, "claude");
        fs.writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        const { rigId, nodeIds } = seedPodAwareRig();
        db.prepare("UPDATE nodes SET claude_mcp = 'none' WHERE id = ?").run(nodeIds[0]!);
        seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext("claude-code") });
        liveDriver(rigId, nodeIds[0]!);
        tmux.getPanePid.mockResolvedValue(10 as never);
        processes = [{ pid: 10, ppid: 1, pgid: 10, tpgid: 10, command: `${executable} --session-id original`,
          executableName: "claude", startedAt: "Fri Oct 9 07:00:00 2026" }];
        const adapter = readyAdapter("claude-code");
        (tmux as any).signalPaneProcess.mockImplementation(async () => { processes = []; return { ok: true }; });
        await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": adapter }, keepPane: true });
        expect(adapter.launchHarness).toHaveBeenCalledWith(expect.objectContaining({ claudeExecutable: fs.realpathSync(executable), claudeMcp: "none" }), expect.anything());
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });

    it("a process that won't end isn't replaced: no shell is started over it", async () => {
      const { rigId, nodeIds } = seedPodAwareRig();
      seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext("claude-code") });
      liveDriver(rigId, nodeIds[0]!);
      Object.assign(tmux, { isPaneDead: vi.fn(async () => false) });
      const fastLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux as any,
        paneExit: { pollMs: 1, timeoutMs: 2, sleep: async () => {} } });
      (orchestrator as any).nodeLauncher = fastLauncher;
      const result = await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": readyAdapter("claude-code") }, keepPane: true });
      expect(result.launched).toEqual([expect.objectContaining({ status: "failed", error: expect.stringContaining("did not exit") })]);
      // TERM and KILL were sent, and a death probe that keeps failing looks exactly like this: the process may have ended,
      // so the result doesn't claim nothing was stopped.
      expect(result.launched![0]).not.toHaveProperty("nothingStopped");
      expect((tmux as any).signalPaneProcess).toHaveBeenCalledWith("%7", "KILL");
      expect((tmux as any).respawnPane).not.toHaveBeenCalled();
    });

    it("a pane that isn't in the session is left alone, and the result says nothing was stopped", async () => {
      const { rigId, nodeIds } = seedPodAwareRig();
      seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext("claude-code") });
      liveDriver(rigId, nodeIds[0]!);
      Object.assign(tmux, { listPanes: vi.fn(async () => [{ id: "%8", index: 0, cwd: "/", width: 80, height: 24, active: true }]) });
      const result = await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": readyAdapter("claude-code") }, keepPane: true });
      expect(result.launched).toEqual([expect.objectContaining({ status: "failed", nothingStopped: true, error: expect.stringContaining("nothing was stopped") })]);
      expect((tmux as any).signalPaneProcess).not.toHaveBeenCalled();
    });

    it("the takeover keeps its guarded seat target when another binding retains the same pane id", async () => {
      // The guard's own tables, as a daemon's database has them.
      db.close();
      const full = createAllMigrationsTestDb();
      setup(full);
      const { rigId, nodeIds } = seedPodAwareRig();
      seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext("claude-code") });
      liveDriver(rigId, nodeIds[0]!);
      const peer = sessionRegistry.registerSession(nodeIds[1]!, "dev-guard@test-rig");
      sessionRegistry.updateStatus(peer.id, "running");
      sessionRegistry.updateBinding(nodeIds[1]!, { tmuxSession: "dev-guard@test-rig", tmuxPane: "%7" });
      expect(resolveGuardTarget(db, "%7")).toBeNull();
      // The real adapter's signal and respawn, behind the real guard, as a daemon wires them. Only the shell is a fake.
      const guard = new SeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
      const commands: string[] = [];
      const configs: string[] = [];
      const real = new TmuxAdapter(async (command) => { commands.push(command); return ""; }, {
        writeFile: async (_path, content) => { configs.push(content); }, unlink: async () => {},
        tmpName: () => "/inert/respawn", bufferName: () => "fixture",
      });
      real.deliveryGuard = guard;
      real.listPanes = tmux.listPanes as any;
      real.getPanePid = async () => 4242;
      Object.assign(tmux, {
        deliveryGuard: guard,
        signalPaneProcess: vi.fn((pane: string, signal: "TERM" | "KILL") => real.signalPaneProcess(pane, signal)),
        respawnPane: vi.fn((pane: string, command?: string, opts?: { cwd?: string; env?: Record<string, string> }) => real.respawnPane(pane, command, opts)),
      });

      // The switch holds the seat's lifecycle lease around the relaunch.
      const result = await guard.lifecycle([nodeIds[0]!], () =>
        orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": readyAdapter("claude-code") }, keepPane: true }));
      expect(await (tmux as any).signalPaneProcess.mock.results[0].value).toEqual({ ok: true });
      expect(await (tmux as any).respawnPane.mock.results[0].value).toMatchObject({ ok: true });
      expect(commands).toContain("kill -TERM 4242");
      expect(configs).toEqual([expect.stringMatching(/^respawn-pane -t \S*%7/)]);
      expect(result.launched).toEqual([expect.objectContaining({ logicalId: "dev.driver", status: "fresh-primed" })]);
      expect(sessionRegistry.getBindingForNode(nodeIds[0]!)).toMatchObject({ tmuxSession: "dev-driver@test-rig", tmuxPane: "%7" });
      expect(sessionRegistry.getBindingForNode(nodeIds[1]!)).toMatchObject({ tmuxSession: "dev-guard@test-rig", tmuxPane: "%7" });
    });

    it("a failed registration after the pane was restarted leaves the person's session alone", async () => {
      const { rigId, nodeIds } = seedPodAwareRig();
      seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext("claude-code") });
      liveDriver(rigId, nodeIds[0]!);
      const persist = eventBus.persistWithinTransaction.bind(eventBus);
      let failed = false;
      vi.spyOn(eventBus, "persistWithinTransaction").mockImplementation((event) => {
        if (event.type === "node.launched" && !failed) { failed = true; throw new Error("synthetic DB commit failure"); }
        return persist(event);
      });
      const result = await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": readyAdapter("claude-code") }, keepPane: true });
      expect((tmux as any).respawnPane).toHaveBeenCalledOnce();
      expect(tmux.killSession).not.toHaveBeenCalled();
      expect(result.launched).toEqual([expect.objectContaining({ logicalId: "dev.driver", status: "failed", error: expect.stringContaining("synthetic DB commit failure") })]);
    });
  });

  // A never-started pod-aware seat on `rig launch --seats`: no startup context and no native resume, so the restore shell
  // is retired and the seat goes to the persisted fresh launcher, all under the subset's lifecycle lease.
  describe("a never-started seat, behind the real delivery guard", () => {
    function guarded() {
      // The guard's own tables, as a daemon's database has them.
      db.close();
      const full = createAllMigrationsTestDb();
      setup(full);
      const guard = new SeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
      Object.assign(tmux, { deliveryGuard: guard, killSession: vi.fn(async () => ({ ok: true as const })) });
      const { rigId, nodeIds } = seedPodAwareRig();
      const snapshotId = seedSnapshot(rigId, nodeIds);
      const launcher = (orchestrator as any).nodeLauncher as NodeLauncher;
      // The persisted fresh launcher reaches NodeLauncher with the node's recorded identity and canonical session name, as
      // launchPersistedFresh does.
      const launchFresh = async (rid: string, nid: string) => {
        const node = rigRepo.getRig(rid)!.nodes.find((candidate) => candidate.id === nid)!;
        const launched = await launcher.launchNode(rid, node.logicalId, { sessionName: "dev-driver@test-rig" });
        return launched.ok ? { status: "launched" as const } : { status: "failed" as const, error: launched.message };
      };
      const freshLaunch = vi.fn(launchFresh);
      (orchestrator as any).freshLaunch = freshLaunch;
      const launch = () => orchestrator.launchNodeSubset(rigId, ["dev.driver"], { snapshotId, adapters: { "claude-code": readyAdapter("claude-code") } as any });
      return { rigId, nodeIds, freshLaunch, launchFresh, launch, guard };
    }

    it("a paused non-target doesn't refuse the launch: the target starts, and the paused seat keeps its mode", async () => {
      const { nodeIds, launch, guard } = guarded();
      await guard.set(nodeIds[1]!, true, "person", "typing a draft");
      const result = await launch();
      expect(result.launched).toEqual([expect.objectContaining({ logicalId: "dev.driver", status: "fresh-primed" })]);
      expect(guard.preference(nodeIds[1]!)).toMatchObject({ desired: true, effective: true });
    });

    it("a draft-aware non-target with a draft doesn't refuse the launch: the target starts, and the draft and mode stay", async () => {
      const { nodeIds, launch, guard } = guarded();
      sessionRegistry.updateBinding(nodeIds[1]!, { tmuxSession: "dev-guard@test-rig", tmuxPane: "%9" });
      await guard.set(nodeIds[1]!, { mode: "draft-aware" }, "person", "keep my draft");
      // Someone is typing in the non-target's pane: its input isn't absent.
      guard.attachInputInspection(async () => null, async () => false);
      const result = await launch();
      expect(result.launched).toEqual([expect.objectContaining({ logicalId: "dev.driver", status: "fresh-primed" })]);
      expect(guard.preference(nodeIds[1]!)).toMatchObject({ desiredMode: "draft-aware", effectiveMode: "draft-aware" });
      expect(sessionRegistry.getBindingForNode(nodeIds[1]!)).toMatchObject({ tmuxSession: "dev-guard@test-rig", tmuxPane: "%9" });
      const touched = [...(tmux.sendKeys as any).mock.calls, ...(tmux.killSession as any).mock.calls].flat().map(String);
      expect(touched.filter((arg) => arg.includes("dev-guard") || arg === "%9")).toEqual([]);
    });

    it("starts: retiring the provisional shell rebinds the lease, so the persisted fresh launch owns the seat", async () => {
      const { rigId, nodeIds, freshLaunch, launch } = guarded();
      const result = await launch();
      expect(result.launched).toEqual([expect.objectContaining({ logicalId: "dev.driver", status: "fresh-primed" })]);
      expect(freshLaunch).toHaveBeenCalledWith(rigId, nodeIds[0], { processLimitsMode: "recovery" });
      expect(tmux.killSession).toHaveBeenCalledOnce();
      expect(tmux.createSession).toHaveBeenCalledTimes(2);
      const sessions = sessionRegistry.getSessionsForRig(rigId).filter((session) => session.nodeId === nodeIds[0]);
      expect(sessions).toHaveLength(2);
      expect(sessions.filter((session) => session.status === "superseded")).toHaveLength(1);
      expect(sessionRegistry.getBindingForNode(nodeIds[0]!)).toMatchObject({ tmuxSession: "dev-driver@test-rig" });
    });

    it("refuses when another operation rebinds the seat while the provisional shell is being stopped, and keeps that binding", async () => {
      const { nodeIds, freshLaunch, launch } = guarded();
      Object.assign(tmux, { killSession: vi.fn(async () => {
        sessionRegistry.updateBinding(nodeIds[0]!, { tmuxSession: "dev-driver@test-rig", tmuxPane: "%9" });
        return { ok: true as const };
      }) });
      const result = await launch();
      expect(result.launched).toEqual([expect.objectContaining({ logicalId: "dev.driver", status: "attention_required",
        error: expect.stringContaining("Input target/occupant changed") })]);
      expect(freshLaunch).not.toHaveBeenCalled();
      expect(sessionRegistry.getBindingForNode(nodeIds[0]!)).toMatchObject({ tmuxPane: "%9" });
    });

    it("refuses a replacement that lands after the rebind, before the fresh launch writes anything", async () => {
      const { launchFresh, launch } = guarded();
      (orchestrator as any).freshLaunch = vi.fn(async (rid: string, nid: string) => {
        sessionRegistry.updateBinding(nid, { tmuxSession: "dev-driver@test-rig", tmuxPane: "%9" });
        return launchFresh(rid, nid);
      });
      const result = await launch();
      expect(result.launched).toEqual([expect.objectContaining({ logicalId: "dev.driver", status: "failed",
        error: expect.stringContaining("Input target/occupant changed") })]);
      expect(tmux.createSession).toHaveBeenCalledOnce();
    });
  });

  // #2940: the keep_alive supervisor relaunches a fallen seat through launchSingleNode with keepAlive. Under the seat's
  // lifecycle lease and before any effect, the launch re-reads the seat: a stop or rig down recorded on its latest
  // session, or keep_alive turned off, refuses with stop_requested. It never asks for a fresh start.
  describe("a keep_alive relaunch", () => {
    function fallenKeepAliveDriver() {
      const { rigId, nodeIds } = seedPodAwareRig();
      seedSnapshot(rigId, nodeIds, { [nodeIds[0]!]: emptyStartupContext("claude-code") });
      db.prepare("UPDATE nodes SET keep_alive = 1 WHERE id = ?").run(nodeIds[0]);
      const fallen = sessionRegistry.registerSession(nodeIds[0]!, "dev-driver@test-rig");
      sessionRegistry.updateStatus(fallen.id, "detached");
      return { rigId, nodeIds, fallen };
    }
    const allSessions = () => db.prepare("SELECT * FROM sessions ORDER BY id").all();

    it("refuses with stop_requested, starting nothing, when the latest session carries a stop request", async () => {
      const { rigId, fallen } = fallenKeepAliveDriver();
      db.prepare("UPDATE sessions SET intentionally_stopped = 1 WHERE id = ?").run(fallen.id);
      const before = allSessions();
      const adapter = readyAdapter("claude-code");
      const result = await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": adapter }, keepAlive: true });
      expect(result).toMatchObject({ ok: false, code: "stop_requested" });
      expect(tmux.createSession).not.toHaveBeenCalled();
      expect(adapter.launchHarness).not.toHaveBeenCalled();
      expect(allSessions()).toEqual(before);
    });

    it("refuses with stop_requested when the seat no longer declares keep_alive", async () => {
      const { rigId, nodeIds } = fallenKeepAliveDriver();
      db.prepare("UPDATE nodes SET keep_alive = 0 WHERE id = ?").run(nodeIds[0]);
      const before = allSessions();
      const result = await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": readyAdapter("claude-code") }, keepAlive: true });
      expect(result).toMatchObject({ ok: false, code: "stop_requested" });
      expect(tmux.createSession).not.toHaveBeenCalled();
      expect(allSessions()).toEqual(before);
    });

    it("relaunches a fallen keep_alive seat as an ordinary launch would, never asking for a fresh start", async () => {
      const { rigId, nodeIds } = fallenKeepAliveDriver();
      const restoreNode = vi.spyOn(orchestrator as any, "restoreNodeWithCompensation");
      const adapter = readyAdapter("claude-code");
      const result = await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": adapter }, keepAlive: true });
      expect(result.ok).toBe(true);
      // The snapshot saves the seat with restore policy relaunch_fresh: the declared policy is what starts it fresh.
      expect(result.launched).toEqual([expect.objectContaining({ logicalId: "dev.driver", status: "fresh-primed" })]);
      expect(adapter.launchHarness).toHaveBeenCalledOnce();
      expect(restoreNode).toHaveBeenCalledOnce();
      const opts = restoreNode.mock.calls[0]![4] as Record<string, unknown>;
      expect(opts).not.toHaveProperty("freshLogicalIds");
      expect(opts).not.toHaveProperty("keepAlive");
      const latest = sessionRegistry.getSessionsForRig(rigId).filter((s) => s.nodeId === nodeIds[0]).at(-1)!;
      expect(latest.status).toBe("running");
    });

    it("without keepAlive, a stop request on the latest session doesn't refuse an operator's launch", async () => {
      const { rigId, fallen } = fallenKeepAliveDriver();
      db.prepare("UPDATE sessions SET intentionally_stopped = 1 WHERE id = ?").run(fallen.id);
      const result = await orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": readyAdapter("claude-code") } });
      expect(result.launched).toEqual([expect.objectContaining({ logicalId: "dev.driver", status: "fresh-primed" })]);
    });

    it("a stop recorded while the relaunch waits for the seat's lease wins: the relaunch refuses after taking it", async () => {
      db.close();
      const full = createAllMigrationsTestDb();
      setup(full);
      const guard = new SeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
      Object.assign(tmux, { deliveryGuard: guard });
      const { rigId, nodeIds, fallen } = fallenKeepAliveDriver();
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      let holding!: () => void;
      const held = new Promise<void>((resolve) => { holding = resolve; });
      // A seat stop holds the lease and records its request; the relaunch queued behind it reads that request.
      const stop = guard.lifecycle([nodeIds[0]!], async () => {
        holding();
        await released;
        sessionRegistry.requestStop(fallen.id, "stop-attempt-1");
      });
      await held;
      const relaunch = orchestrator.launchSingleNode(rigId, "dev.driver", { adapters: { "claude-code": readyAdapter("claude-code") }, keepAlive: true });
      release();
      await stop;
      expect(await relaunch).toMatchObject({ ok: false, code: "stop_requested" });
      expect(tmux.createSession).not.toHaveBeenCalled();
    });

    it("a daemon shutdown that begins while the relaunch waits for the seat's lease wins: it refuses with shutting_down", async () => {
      db.close();
      const full = createAllMigrationsTestDb();
      setup(full);
      const guard = new SeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
      Object.assign(tmux, { deliveryGuard: guard });
      const { rigId, nodeIds } = fallenKeepAliveDriver();
      const before = allSessions();
      let stopping = false;
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      let holding!: () => void;
      const held = new Promise<void>((resolve) => { holding = resolve; });
      const other = guard.lifecycle([nodeIds[0]!], async () => { holding(); await released; });
      await held;
      const adapter = readyAdapter("claude-code");
      const relaunch = orchestrator.launchSingleNode(rigId, "dev.driver",
        { adapters: { "claude-code": adapter }, keepAlive: { shouldContinue: () => !stopping } });
      stopping = true;
      release();
      await other;
      expect(await relaunch).toMatchObject({ ok: false, code: "shutting_down" });
      expect(tmux.createSession).not.toHaveBeenCalled();
      expect(adapter.launchHarness).not.toHaveBeenCalled();
      expect(allSessions()).toEqual(before);
    });

    it("a daemon shutdown that begins after the lease, while the relaunch prepares, wins: it refuses with shutting_down before any effect", async () => {
      const { rigId, fallen } = fallenKeepAliveDriver();
      // The refusal below comes after the stale state was cleared, and puts it back with each session's own status. Every
      // status write stamps last_seen_at (SQLite's datetime('now'), whole seconds), so that column alone moves. An old stamp
      // makes that visible on every run, not only when the run crosses a second.
      db.prepare("UPDATE sessions SET last_seen_at = '2000-01-01 00:00:00' WHERE id = ?").run(fallen.id);
      const withoutLastSeen = () => (allSessions() as Array<Record<string, unknown>>).map(({ last_seen_at: _stamp, ...row }) => row);
      const before = withoutLastSeen();
      const bindingsBefore = db.prepare("SELECT * FROM bindings ORDER BY node_id").all();
      // The gate under the lease and the read before the first effect still hold; shutdown has begun by the time the
      // prepared launch is about to dispatch, its stale state already cleared.
      let asked = 0;
      const adapter = readyAdapter("claude-code");
      const result = await orchestrator.launchSingleNode(rigId, "dev.driver",
        { adapters: { "claude-code": adapter }, keepAlive: { shouldContinue: () => ++asked < 3 } });
      expect(asked).toBe(3);
      expect(result).toMatchObject({ ok: false, code: "shutting_down" });
      expect(tmux.createSession).not.toHaveBeenCalled();
      expect(adapter.launchHarness).not.toHaveBeenCalled();
      expect(withoutLastSeen()).toEqual(before);
      expect(db.prepare("SELECT * FROM bindings ORDER BY node_id").all()).toEqual(bindingsBefore);
    });

    it("a daemon shutdown that begins after the shell is created, before the native dispatch, wins: nothing is dispatched and the shell is rolled back", async () => {
      const { rigId, nodeIds, fallen } = fallenKeepAliveDriver();
      const bindingsBefore = db.prepare("SELECT * FROM bindings ORDER BY node_id").all();
      Object.assign(tmux, { killSession: vi.fn(async () => ({ ok: true as const })) });
      // Every read up to the launcher's shell holds; shutdown has begun by the read just before the harness starts.
      let asked = 0;
      const adapter = readyAdapter("claude-code");
      const result = await orchestrator.launchSingleNode(rigId, "dev.driver",
        { adapters: { "claude-code": adapter }, keepAlive: { shouldContinue: () => ++asked < 4 } });
      expect(asked).toBe(4);
      expect(result).toMatchObject({ ok: false, code: "shutting_down" });
      expect(tmux.createSession).toHaveBeenCalledOnce();
      expect(adapter.launchHarness).not.toHaveBeenCalled();
      const shell = sessionRegistry.getSessionsForRig(rigId).filter((s) => s.nodeId === nodeIds[0] && s.id !== fallen.id);
      expect(shell).toHaveLength(1);
      expect(tmux.killSession).toHaveBeenCalledWith(shell[0]!.sessionName);
      expect(shell[0]!.status).toBe("superseded");
      expect(sessionRegistry.getSessionsForRig(rigId).find((s) => s.id === fallen.id)!.status).toBe("detached");
      expect(db.prepare("SELECT * FROM bindings ORDER BY node_id").all()).toEqual(bindingsBefore);
    });

    it("a daemon shutdown that begins while the provisional shell is retired wins: the replacement never starts and the seat goes back to its prior state", async () => {
      // A never-started keep_alive seat: no startup context, so the provisional shell is retired for the fresh launcher.
      const { rigId, nodeIds } = seedPodAwareRig();
      seedSnapshot(rigId, nodeIds);
      db.prepare("UPDATE nodes SET keep_alive = 1 WHERE id = ?").run(nodeIds[0]);
      const fallen = sessionRegistry.registerSession(nodeIds[0]!, "dev-driver@test-rig");
      sessionRegistry.updateStatus(fallen.id, "detached");
      const bindingsBefore = db.prepare("SELECT * FROM bindings ORDER BY node_id").all();
      const freshLaunch = vi.fn(async () => ({ status: "launched" as const }));
      Object.assign(orchestrator as any, { freshLaunch, freshLaunchAvailable: vi.fn(() => true) });
      // Every read holds until the retire has stopped the provisional shell; shutdown has begun by the read after it.
      let retired = false;
      Object.assign(tmux, { killSession: vi.fn(async () => { retired = true; return { ok: true as const }; }) });
      let askedAfterRetire = 0;
      const adapter = readyAdapter("claude-code");
      const result = await orchestrator.launchSingleNode(rigId, "dev.driver",
        { adapters: { "claude-code": adapter }, keepAlive: { shouldContinue: () => { if (!retired) return true; askedAfterRetire++; return false; } } });
      expect(askedAfterRetire).toBe(1);
      expect(result).toMatchObject({ ok: false, code: "shutting_down" });
      expect(freshLaunch).not.toHaveBeenCalled();
      expect(adapter.launchHarness).not.toHaveBeenCalled();
      expect(tmux.createSession).toHaveBeenCalledOnce();
      const shell = sessionRegistry.getSessionsForRig(rigId).filter((s) => s.nodeId === nodeIds[0] && s.id !== fallen.id);
      expect(shell).toHaveLength(1);
      expect(tmux.killSession).toHaveBeenCalledWith(shell[0]!.sessionName);
      expect(shell[0]!.status).toBe("superseded");
      expect(sessionRegistry.getSessionsForRig(rigId).find((s) => s.id === fallen.id)!.status).toBe("detached");
      expect(db.prepare("SELECT * FROM bindings ORDER BY node_id").all()).toEqual(bindingsBefore);
    });

    it("a daemon shutdown that begins while the replacement launch prepares, after its shell exists, wins: nothing is dispatched and the seat goes back to its prior state", async () => {
      const { rigId, nodeIds } = seedPodAwareRig();
      seedSnapshot(rigId, nodeIds);
      db.prepare("UPDATE nodes SET keep_alive = 1 WHERE id = ?").run(nodeIds[0]);
      const fallen = sessionRegistry.registerSession(nodeIds[0]!, "dev-driver@test-rig");
      sessionRegistry.updateStatus(fallen.id, "detached");
      const bindingsBefore = db.prepare("SELECT * FROM bindings ORDER BY node_id").all();
      const adapter = readyAdapter("claude-code");
      // The fresh launcher as launchPersistedFresh runs it: the replacement's shell is created and bound, then its
      // startup reads the predicate just before the native dispatch (startNode's beforeNativeLaunch).
      let replacementCreated = false;
      const freshLaunch = vi.fn(async (_rigId: string, nodeId: string, launchOpts?: { beforeNativeDispatch?: () => boolean }) => {
        const shell = sessionRegistry.registerSession(nodeId, "dev-driver@test-rig");
        sessionRegistry.updateStatus(shell.id, "running");
        sessionRegistry.updateBinding(nodeId, { tmuxSession: "dev-driver@test-rig", tmuxPane: "%9" });
        replacementCreated = true;
        if (launchOpts?.beforeNativeDispatch && !launchOpts.beforeNativeDispatch()) {
          sessionRegistry.updateStartupStatus(shell.id, "attention_required");
          return { status: "attention_required" as const, error: "native resume was not dispatched." };
        }
        await adapter.launchHarness();
        return { status: "launched" as const };
      });
      Object.assign(orchestrator as any, { freshLaunch, freshLaunchAvailable: vi.fn(() => true) });
      Object.assign(tmux, { killSession: vi.fn(async () => ({ ok: true as const })) });
      const result = await orchestrator.launchSingleNode(rigId, "dev.driver",
        { adapters: { "claude-code": adapter }, keepAlive: { shouldContinue: () => !replacementCreated } });
      expect(result).toMatchObject({ ok: false, code: "shutting_down" });
      expect(freshLaunch).toHaveBeenCalledOnce();
      expect(adapter.launchHarness).not.toHaveBeenCalled();
      const shells = sessionRegistry.getSessionsForRig(rigId).filter((s) => s.nodeId === nodeIds[0] && s.id !== fallen.id);
      // The provisional shell and the replacement's: both stopped and superseded, neither left running.
      expect(shells).toHaveLength(2);
      for (const shell of shells) {
        expect(tmux.killSession).toHaveBeenCalledWith(shell.sessionName);
        expect(shell.status).toBe("superseded");
      }
      expect(sessionRegistry.getSessionsForRig(rigId).find((s) => s.id === fallen.id)!.status).toBe("detached");
      expect(db.prepare("SELECT * FROM bindings ORDER BY node_id").all()).toEqual(bindingsBefore);
    });

    // The refusal carries the seat's own outcome, so the supervisor gives the attempt back only for a relaunch that
    // started nothing or was positively undone: `notStarted` before the first effect, `compensated` for a shell whose
    // stop tmux confirmed, with the seat's prior state put back.
    it("a shutdown refusal reports the seat's outcome: compensated for a shell whose stop tmux confirmed", async () => {
      const { rigId } = fallenKeepAliveDriver();
      Object.assign(tmux, { killSession: vi.fn(async () => ({ ok: true as const })) });
      let asked = 0;
      const result = await orchestrator.launchSingleNode(rigId, "dev.driver",
        { adapters: { "claude-code": readyAdapter("claude-code") }, keepAlive: { shouldContinue: () => ++asked < 4 } });
      expect(result).toMatchObject({ ok: false, code: "shutting_down" });
      expect(result.launched).toEqual([expect.objectContaining({ logicalId: "dev.driver", compensated: true })]);
      expect(result.launched![0]).not.toHaveProperty("notStarted");
    });

    it("a shutdown refusal before the first effect reports the seat as not started", async () => {
      const { rigId } = fallenKeepAliveDriver();
      let asked = 0;
      const result = await orchestrator.launchSingleNode(rigId, "dev.driver",
        { adapters: { "claude-code": readyAdapter("claude-code") }, keepAlive: { shouldContinue: () => ++asked < 3 } });
      expect(result).toMatchObject({ ok: false, code: "shutting_down" });
      expect(result.launched).toEqual([expect.objectContaining({ logicalId: "dev.driver", notStarted: true })]);
      expect(tmux.createSession).not.toHaveBeenCalled();
    });

    it.each([
      ["returns false", async () => ({ ok: false as const, message: "server busy" })],
      ["throws", async () => { throw new Error("tmux timed out"); }],
    ])("a shutdown after the shell is created whose stop %s keeps the shell's session and binding, and says so", async (_how, kill) => {
      const { rigId, nodeIds, fallen } = fallenKeepAliveDriver();
      Object.assign(tmux, { killSession: vi.fn(kill) });
      let asked = 0;
      const adapter = readyAdapter("claude-code");
      const result = await orchestrator.launchSingleNode(rigId, "dev.driver",
        { adapters: { "claude-code": adapter }, keepAlive: { shouldContinue: () => ++asked < 4 } });
      expect(result).toMatchObject({ ok: false, code: "shutting_down" });
      expect(adapter.launchHarness).not.toHaveBeenCalled();
      const shell = sessionRegistry.getSessionsForRig(rigId).filter((s) => s.nodeId === nodeIds[0] && s.id !== fallen.id);
      expect(shell).toHaveLength(1);
      expect(shell[0]!.status).toBe("running");
      expect(sessionRegistry.getBindingForNode(nodeIds[0]!)?.tmuxSession).toBe(shell[0]!.sessionName);
      const outcome = result.launched?.[0];
      expect(outcome).toMatchObject({ logicalId: "dev.driver", status: "attention_required" });
      expect(outcome).not.toHaveProperty("compensated");
      expect(outcome).not.toHaveProperty("notStarted");
      expect(outcome!.error).toContain(`'${shell[0]!.sessionName}'`);
      expect(outcome!.error).toContain("couldn't be confirmed stopped");
      expect(outcome!.error).toContain("rig seat stop");
    });

    it("a shutdown after the provisional shell is retired is compensated by that retire: the gone shell isn't stopped again", async () => {
      const { rigId, nodeIds } = seedPodAwareRig();
      seedSnapshot(rigId, nodeIds);
      db.prepare("UPDATE nodes SET keep_alive = 1 WHERE id = ?").run(nodeIds[0]);
      const fallen = sessionRegistry.registerSession(nodeIds[0]!, "dev-driver@test-rig");
      sessionRegistry.updateStatus(fallen.id, "detached");
      const freshLaunch = vi.fn(async () => ({ status: "launched" as const }));
      Object.assign(orchestrator as any, { freshLaunch, freshLaunchAvailable: vi.fn(() => true) });
      // Only the retire finds a session: a later stop of the gone shell isn't confirmed.
      let kills = 0;
      Object.assign(tmux, { killSession: vi.fn(async () => (++kills === 1 ? { ok: true as const } : { ok: false as const, message: "can't find session" })) });
      const result = await orchestrator.launchSingleNode(rigId, "dev.driver",
        { adapters: { "claude-code": readyAdapter("claude-code") }, keepAlive: { shouldContinue: () => kills === 0 } });
      expect(result).toMatchObject({ ok: false, code: "shutting_down" });
      expect(freshLaunch).not.toHaveBeenCalled();
      expect(tmux.killSession).toHaveBeenCalledOnce();
      expect(result.launched).toEqual([expect.objectContaining({ logicalId: "dev.driver", compensated: true })]);
    });

    it("a shutdown in the replacement launch whose replacement stop isn't confirmed reports the replacement left in place", async () => {
      const { rigId, nodeIds } = seedPodAwareRig();
      seedSnapshot(rigId, nodeIds);
      db.prepare("UPDATE nodes SET keep_alive = 1 WHERE id = ?").run(nodeIds[0]);
      const fallen = sessionRegistry.registerSession(nodeIds[0]!, "dev-driver@test-rig");
      sessionRegistry.updateStatus(fallen.id, "detached");
      let replacementCreated = false;
      let replacementId = "";
      const freshLaunch = vi.fn(async (_rigId: string, nodeId: string, launchOpts?: { beforeNativeDispatch?: () => boolean }) => {
        const shell = sessionRegistry.registerSession(nodeId, "dev-driver-new@test-rig");
        sessionRegistry.updateStatus(shell.id, "running");
        sessionRegistry.updateBinding(nodeId, { tmuxSession: "dev-driver-new@test-rig", tmuxPane: "%9" });
        replacementCreated = true;
        replacementId = shell.id;
        if (launchOpts?.beforeNativeDispatch && !launchOpts.beforeNativeDispatch()) {
          return { status: "attention_required" as const, error: "native start was not dispatched." };
        }
        return { status: "launched" as const };
      });
      Object.assign(orchestrator as any, { freshLaunch, freshLaunchAvailable: vi.fn(() => true) });
      // The provisional shell's retire is confirmed; the replacement's stop is not.
      Object.assign(tmux, { killSession: vi.fn(async (name: unknown) => name === "dev-driver-new@test-rig"
        ? { ok: false as const, message: "server busy" } : { ok: true as const }) });
      const result = await orchestrator.launchSingleNode(rigId, "dev.driver",
        { adapters: { "claude-code": readyAdapter("claude-code") }, keepAlive: { shouldContinue: () => !replacementCreated } });
      expect(result).toMatchObject({ ok: false, code: "shutting_down" });
      expect(tmux.killSession).toHaveBeenCalledTimes(2);
      expect(tmux.killSession).toHaveBeenLastCalledWith("dev-driver-new@test-rig");
      const replacement = sessionRegistry.getSessionsForRig(rigId).find((s) => s.id === replacementId)!;
      expect(replacement.status).toBe("running");
      expect(sessionRegistry.getBindingForNode(nodeIds[0]!)?.tmuxSession).toBe("dev-driver-new@test-rig");
      const outcome = result.launched?.[0];
      expect(outcome).not.toHaveProperty("compensated");
      expect(outcome!.error).toContain("'dev-driver-new@test-rig'");
      expect(outcome!.error).toContain("couldn't be confirmed stopped");
    });

    it("keepAlive with a shouldContinue that still holds relaunches as keepAlive: true does", async () => {
      const { rigId } = fallenKeepAliveDriver();
      const result = await orchestrator.launchSingleNode(rigId, "dev.driver",
        { adapters: { "claude-code": readyAdapter("claude-code") }, keepAlive: { shouldContinue: () => true } });
      expect(result.launched).toEqual([expect.objectContaining({ logicalId: "dev.driver", status: "fresh-primed" })]);
    });
  });
});
