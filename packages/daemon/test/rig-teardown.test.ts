import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import type Database from "better-sqlite3";
import { noServerTerminal } from "./helpers/no-server-terminal.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { PsmuxAdapter } from "../src/adapters/psmux.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import { wireTranscriptCaptureStops } from "../src/domain/transcript-capture.js";
import { startTranscriptRotation, stopTranscriptRotation, getActiveRotationCount } from "../src/domain/transcript-rotation.js";
import { CheckpointStore } from "../src/domain/checkpoint-store.js";
import { ResumeMetadataRefresher } from "../src/domain/resume-metadata-refresher.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkRunningNameGuard, makeRunningSessionCounter, confirmStoppedGenerations } from "../src/domain/running-name-guard.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { getNodeInventory } from "../src/domain/node-inventory.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { managedBlockText, mergeManagedBlock } from "../src/domain/managed-blocks.js";
import { managedBlockRecords } from "../src/domain/managed-block-records.js";
import { SEAT_SKILLS_BOOTSTRAP_LINE, seatSkillPaths } from "../src/domain/seat-skill-storage.js";
import { getNodeInventory } from "../src/domain/node-inventory.js";
import { contextCollectorPath } from "../src/domain/telemetry-state-paths.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { replaceFile } from "../src/adapters/replace-file.js";
import { shellQuote } from "../src/adapters/shell-quote.js";
import { claudeActivityRelayPath } from "../src/domain/claude-activity-hooks.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { RigLifecycleService } from "../src/domain/rig-lifecycle-service.js";
import { DiscoveryRepository } from "../src/domain/discovery-repository.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { setDaemonTmuxServer } from "../src/adapters/tmux-server.js";
import { Pane, bash, claude, claudePane, codexPane, timing as exitTiming } from "./fixtures/runtime-exit-pane.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { listNativeProcesses, verifyClaudePaneRuntime, type NativeProcessLister } from "../src/domain/native-process-lineage.js";
import { inspectComposerInput } from "../src/domain/session-transport.js";


function mockTmux(killResult?: { ok: boolean; code?: string; message?: string }): TmuxAdapter {
  return {
    killSession: vi.fn(async () => killResult ?? { ok: true }),
    createSession: vi.fn(async () => ({ ok: true })),
    listSessions: vi.fn(async () => []),
    listWindows: vi.fn(async () => []),
    listPanes: vi.fn(async () => []),
    hasSession: vi.fn(async () => false),
    sendText: vi.fn(async () => ({ ok: true })),
    sendKeys: vi.fn(async () => ({ ok: true })),
    getPanePid: vi.fn(async () => null),
    getPaneCommand: vi.fn(async () => null),
    capturePaneContent: vi.fn(async () => null),
  } as unknown as TmuxAdapter;
}

function mockSnapshotCapture(db: Database.Database): SnapshotCapture {
  return {
    captureSnapshot: vi.fn(() => ({ id: "snap-1", rigId: "x", kind: "manual", status: "complete", data: "{}", createdAt: new Date().toISOString() })),
    db,
  } as unknown as SnapshotCapture;
}

describe("RigTeardownOrchestrator", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    rigRepo = new RigRepository(db);
    sessionRegistry = new SessionRegistry(db);
    eventBus = new EventBus(db);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rig-teardown-"));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it.skipIf(process.platform === "win32")("community contract: stop and down remove only their panes, leaving a sibling session untouched", async () => {
    // Stay inside CI's IPC allowlist, with a short path for macOS sockaddr_un.
    const socketDir = fs.mkdtempSync(path.join(os.tmpdir(), "h1-"));
    const socket = "community";
    const env = { ...process.env, TMUX_TMPDIR: socketDir };
    delete env.TMUX;
    const exec = promisify(execFile);
    const tmux = async (...args: string[]) => (await exec("tmux", ["-L", socket, "-f", "/dev/null", ...args], { env, timeout: 3000 })).stdout;
    const adapter = new TmuxAdapter(async () => { throw new Error("unexpected shell execution"); }, undefined,
      async argv => tmux(...argv.slice(1)));
    try {
      const targetRig = rigRepo.createRig("community-target");
      const siblingRig = rigRepo.createRig("community-sibling");
      const seed = async (rigId: string, name: string) => {
        const node = rigRepo.addNode(rigId, "dev.worker", { runtime: "synth", cwd: tmpDir });
        const session = sessionRegistry.registerSession(node.id, name);
        sessionRegistry.recordCommunityHarnessSelection(session.id, "synth");
        sessionRegistry.updateStatus(session.id, "running");
        sessionRegistry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: name });
        await tmux("new-session", "-d", "-s", name, "sleep 60");
        return { node, session };
      };
      const target = await seed(targetRig.id, "worker@community-target");
      const sibling = await seed(siblingRig.id, "worker@community-sibling");
      const siblingBefore = db.prepare("SELECT * FROM sessions WHERE id=?").get(sibling.session.id);
      const lifecycle = new SeatLifecycleService({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: adapter });
      expect(await lifecycle.stopSeat({ seatRef: "worker@community-target", reason: "contract stop test" })).toMatchObject({ ok: true });
      expect(await adapter.hasSession("worker@community-target")).toBe(false);
      expect(await adapter.hasSession("worker@community-sibling")).toBe(true);
      // A later normal down of the target rig must have the same ownership boundary.
      await tmux("new-session", "-d", "-s", "worker@community-target", "sleep 60");
      sessionRegistry.updateStatus(target.session.id, "running");
      sessionRegistry.updateBinding(target.node.id, { attachmentType: "tmux", tmuxSession: "worker@community-target" });
      const teardown = new RigTeardownOrchestrator({ db, rigRepo, sessionRegistry, eventBus,
        tmuxAdapter: adapter, snapshotCapture: mockSnapshotCapture(db) });
      expect(await teardown.teardown(targetRig.id, { snapshot: false })).toMatchObject({ errors: [], sessionsKilled: 1,
        paneOnly: ["worker@community-target"] });
      expect(await adapter.hasSession("worker@community-target")).toBe(false);
      expect(await adapter.hasSession("worker@community-sibling")).toBe(true);
      expect(db.prepare("SELECT * FROM sessions WHERE id=?").get(sibling.session.id)).toEqual(siblingBefore);
    } finally {
      try { await tmux("kill-server"); }
      catch (error) {
        if (!/no server running|No such file or directory/.test(String((error as { stderr?: string }).stderr))) throw error;
      }
      fs.rmSync(socketDir, { recursive: true, force: true });
    }
  });

  function seedRig(): { rigId: string; nodeId: string; sessionId: string } {
    const rig = rigRepo.createRig("test-rig");
    const node = rigRepo.addNode(rig.id, "dev");
    const session = sessionRegistry.registerSession(node.id, "r01-dev");
    sessionRegistry.updateStatus(session.id, "running");
    return { rigId: rig.id, nodeId: node.id, sessionId: session.id };
  }

  function seedRigWithNode(opts: { runtime: string; cwd: string; sessionStatus?: string }): { rigId: string; nodeId: string; sessionId: string } {
    const rig = rigRepo.createRig("test-rig");
    const node = rigRepo.addNode(rig.id, "dev", { runtime: opts.runtime, cwd: opts.cwd });
    const session = sessionRegistry.registerSession(node.id, "r01-dev");
    sessionRegistry.updateStatus(session.id, opts.sessionStatus ?? "running");
    return { rigId: rig.id, nodeId: node.id, sessionId: session.id };
  }

  function buildTeardown(tmux?: TmuxAdapter) {
    return new RigTeardownOrchestrator({
      db, rigRepo, sessionRegistry,
      tmuxAdapter: tmux ?? mockTmux(),
      snapshotCapture: mockSnapshotCapture(db),
      eventBus,
    });
  }

  // T1: Kills tmux sessions
  it.each([true, false])("reports service project retention with live sessions=%s", async (live) => {
    const rigId = live ? seedRig().rigId : rigRepo.createRig("archived").id;
    const kept = "kept project shared: still used by rig successor (rig-2)";
    const td = new RigTeardownOrchestrator({
      db, rigRepo, sessionRegistry, tmuxAdapter: mockTmux(), snapshotCapture: mockSnapshotCapture(db), eventBus,
      serviceOrchestrator: { teardown: async () => ({ ok: true, kept }) } as never,
    });
    expect((await td.teardown(rigId)).errors).toContain(kept);
  });

  it("teardown kills tmux sessions", async () => {
    const { rigId } = seedRig();
    const tmux = mockTmux();
    const td = buildTeardown(tmux);

    await td.teardown(rigId);

    expect(tmux.killSession).toHaveBeenCalledWith("r01-dev");
  });

  it("attributes down to the exact session generation even after a reaper stop", async () => {
    const { rigId, nodeId, sessionId } = seedRig();
    sessionRegistry.markIntentionallyStopped(sessionId);
    eventBus.emit({ type: "session.stopped", rigId, nodeId, sessionId, sessionName: "r01-dev",
      reason: "idle_reap", operator: "daemon:seat-reaper" });
    const tmux = mockTmux();
    tmux.probeSession = async () => ({ state: "absent" });
    await buildTeardown(tmux).teardown(rigId);
    const event = db.prepare("SELECT payload FROM events WHERE node_id=? AND type='session.stopped' ORDER BY seq DESC LIMIT 1")
      .get(nodeId) as { payload: string };
    expect(JSON.parse(event.payload)).toMatchObject({ sessionId, operator: "rig-teardown", reason: "rig_down" });
  });

  // T2: Bindings cleared
  it("bindings cleared after teardown", async () => {
    const { rigId, nodeId } = seedRig();
    sessionRegistry.updateBinding(nodeId, { tmuxSession: "r01-dev" });
    const td = buildTeardown();

    await td.teardown(rigId);

    expect(sessionRegistry.getBindingForNode(nodeId)).toBeNull();
  });

  // T3: Sessions marked exited
  it("sessions marked exited", async () => {
    const { rigId, sessionId } = seedRig();
    const td = buildTeardown();

    await td.teardown(rigId);

    const sessions = sessionRegistry.getSessionsForRig(rigId);
    const latest = sessions.find((s) => s.id === sessionId);
    expect(latest?.status).toBe("exited");
  });

  it.each([true, false])("keeps the existing teardown result when additional intent bookkeeping throws (live=%s)", async live => {
    const { rigId, nodeId, sessionId } = seedRig();
    sessionRegistry.updateBinding(nodeId, { tmuxSession: "r01-dev" });
    if (!live) sessionRegistry.markDetached(sessionId);
    const tmux = mockTmux();
    tmux.probeSession = vi.fn(async () => ({ state: live ? "present" : "absent" }));
    const prepare = db.prepare.bind(db);
    const fault = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      // recordAlreadyStoppedIntent's eligibility query, not the file-use reads.
      if (sql.includes("s.status IN ('exited', 'detached', 'superseded')")) throw new Error("fixture eligibility query failed");
      return prepare(sql);
    });
    try {
      expect(await buildTeardown(tmux).teardown(rigId)).toEqual({
        rigId, sessionsKilled: live ? 1 : 0, snapshotId: live ? "snap-1" : null,
        deleted: false, deleteBlocked: false, alreadyStopped: !live, errors: [],
      });
      expect(sessionRegistry.getBindingForNode(nodeId) === null).toBe(live);
      expect(tmux.killSession).toHaveBeenCalledTimes(live ? 1 : 0);
    } finally {
      fault.mockRestore();
    }
  });

  it("kills live sessions before probing already-detached seats", async () => {
    const { rigId } = seedRig();
    const detached = rigRepo.addNode(rigId, "old");
    const session = sessionRegistry.registerSession(detached.id, "r01-old");
    sessionRegistry.markDetached(session.id);
    const calls: string[] = [];
    const tmux = mockTmux();
    tmux.probeSession = vi.fn(async name => {
      calls.push(`probe ${name}`);
      return { state: name === "r01-dev" ? "present" : "absent" };
    });
    tmux.killSession = vi.fn(async name => { calls.push(`kill ${name}`); return { ok: true }; });
    await buildTeardown(tmux).teardown(rigId);
    expect(calls).toEqual(["probe r01-dev", "kill r01-dev", "probe r01-old"]);
  });

  it("records stop intent only for a confirmed successful teardown", async () => {
    const { rigId, nodeId, sessionId } = seedRig();
    sessionRegistry.updateBinding(nodeId, { tmuxSession: "r01-dev" });
    await buildTeardown().teardown(rigId);
    expect(db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id = ?").get(sessionId))
      .toEqual({ status: "exited", intentionally_stopped: 1 });
    expect(sessionRegistry.getBindingForNode(nodeId)).toBeNull();
    // Repeating down must not turn a deliberate stop into an ordinary exit.
    await buildTeardown().teardown(rigId);
    expect(db.prepare("SELECT intentionally_stopped FROM sessions WHERE id = ?").get(sessionId))
      .toEqual({ intentionally_stopped: 1 });
  });

  it.each(["detached", "exited"])("records explicit down of an unbound %s seat only after confirmed absence", async status => {
    const { rigId, sessionId } = seedRig();
    sessionRegistry.updateStatus(sessionId, status);
    const tmux = mockTmux();
    tmux.probeSession = vi.fn(async () => ({ state: "absent" }));
    expect(db.prepare("SELECT intentionally_stopped FROM sessions WHERE id = ?").get(sessionId))
      .toEqual({ intentionally_stopped: 0 });
    expect(await buildTeardown(tmux).teardown(rigId)).toMatchObject({ alreadyStopped: true, sessionsKilled: 0 });
    expect(tmux.killSession).not.toHaveBeenCalled();
    expect(db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id = ?").get(sessionId))
      .toEqual({ status: "exited", intentionally_stopped: 1 });
  });

  // A failed start rolls its blank provisional session back to `superseded`. That row is the seat's newest, so
  // `rig start --last` reads it; restore skips it and keeps reading the seat's own older session.
  function seedRolledBackStart(): { rigId: string; nodeId: string; historyId: string; rollbackId: string } {
    const { rigId, nodeId, sessionId: historyId } = seedRig();
    sessionRegistry.updateStatus(historyId, "exited");
    sessionRegistry.updateResumeToken(historyId, "claude_id", "native-history");
    db.prepare("UPDATE sessions SET created_at = '2000-01-01' WHERE id = ?").run(historyId);
    const rollback = sessionRegistry.registerSession(nodeId, "r01-dev");
    sessionRegistry.updateStatus(rollback.id, "superseded");
    return { rigId, nodeId, historyId, rollbackId: rollback.id };
  }
  const sessionRow = (id: string) => db.prepare("SELECT status, intentionally_stopped, resume_token FROM sessions WHERE id = ?").get(id);

  it("records explicit down of a failed start's rolled-back session and keeps it superseded", async () => {
    const { rigId, historyId, rollbackId } = seedRolledBackStart();
    const tmux = mockTmux();
    tmux.probeSession = vi.fn(async () => ({ state: "absent" }));
    expect(await buildTeardown(tmux).teardown(rigId)).toMatchObject({ alreadyStopped: true, sessionsKilled: 0 });
    expect(sessionRow(rollbackId)).toEqual({ status: "superseded", intentionally_stopped: 1, resume_token: null });
    // The seat's own history is untouched, so a later restore still resumes it.
    expect(sessionRow(historyId)).toEqual({ status: "exited", intentionally_stopped: 0, resume_token: "native-history" });
    // What `rig start --last` reads for the seat: the newest session, now recorded as stopped on purpose.
    expect(getNodeInventory(db, rigId)[0]).toMatchObject({ sessionStatus: "superseded", intentionallyStopped: true });
    expect(tmux.killSession).not.toHaveBeenCalled();
  });

  it("leaves a rolled-back session unmarked while its tmux session is present or its binding changes", async () => {
    for (const kind of ["present", "binding"] as const) {
      const { rigId, nodeId, rollbackId } = seedRolledBackStart();
      const tmux = mockTmux();
      tmux.probeSession = vi.fn(async () => {
        if (kind === "binding") sessionRegistry.updateBinding(nodeId, { tmuxSession: "new-owner", tmuxPane: "%new" });
        return { state: kind === "present" ? "present" : "absent" };
      });
      await buildTeardown(tmux).teardown(rigId);
      expect(sessionRow(rollbackId)).toEqual({ status: "superseded", intentionally_stopped: 0, resume_token: null });
      expect(tmux.killSession).not.toHaveBeenCalled();
    }
  });

  it("does not record a stop for a rolled-back session without an explicit down", async () => {
    const { rigId, rollbackId } = seedRolledBackStart();
    const tmux = mockTmux();
    tmux.probeSession = vi.fn(async () => ({ state: "absent" }));
    const { Reconciler } = await import("../src/domain/reconciler.js");
    await new Reconciler({ db, sessionRegistry, eventBus, tmuxAdapter: tmux }).reconcile(rigId);
    expect(sessionRow(rollbackId)).toEqual({ status: "superseded", intentionally_stopped: 0, resume_token: null });
  });

  it("records down after reconciliation leaves a detached session's original binding", async () => {
    const { rigId, nodeId, sessionId } = seedRig();
    sessionRegistry.updateBinding(nodeId, { tmuxSession: "r01-dev", tmuxPane: "%1" });
    const tmux = mockTmux();
    tmux.probeSession = vi.fn(async () => ({ state: "absent" }));
    const { Reconciler } = await import("../src/domain/reconciler.js");
    await new Reconciler({ db, sessionRegistry, eventBus, tmuxAdapter: tmux }).reconcile(rigId);
    expect(sessionRegistry.getBindingForNode(nodeId)).not.toBeNull();
    await buildTeardown(tmux).teardown(rigId);
    expect(db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id = ?").get(sessionId))
      .toEqual({ status: "exited", intentionally_stopped: 1 });
    expect(sessionRegistry.getBindingForNode(nodeId)).toBeNull();
    expect(tmux.killSession).not.toHaveBeenCalled();
  });

  it("explicit down of a non-kernel rig starts only an empty server before recording absence", async () => {
    const { rigId, nodeId, sessionId } = seedRig();
    sessionRegistry.updateBinding(nodeId, { tmuxSession: "r01-dev", tmuxPane: "%1" });
    sessionRegistry.markDetached(sessionId);
    const terminal = noServerTerminal();
    const tmux = mockTmux();
    tmux.probeSession = terminal.probeSession;
    tmux.startServer = terminal.startServer;
    expect(await buildTeardown(tmux).teardown(rigId)).toMatchObject({ alreadyStopped: true, sessionsKilled: 0, errors: [] });
    expect(db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id = ?").get(sessionId))
      .toEqual({ status: "exited", intentionally_stopped: 1 });
    expect(sessionRegistry.getBindingForNode(nodeId)).toBeNull();
    expect(terminal.startServer).toHaveBeenCalledTimes(1);
    expect(terminal.serverRunning()).toBe(true);
    expect(tmux.createSession).not.toHaveBeenCalled();
    expect(tmux.killSession).not.toHaveBeenCalled();
  });

  it.each(["failed-start", "throw-start", "second-permission", "second-unreadable", "second-present", "initial-unreadable", "initial-permission", "mixed-permission"])("no-server stop bookkeeping preserves state on %s", async fault => {
    const { rigId, nodeId, sessionId } = seedRig();
    sessionRegistry.markDetached(sessionId);
    sessionRegistry.updateBinding(nodeId, { tmuxSession: "r01-dev", tmuxPane: "%1" });
    const before = sessionRegistry.getBindingForNode(nodeId);
    const tmux = mockTmux();
    let calls = 0;
    tmux.probeSession = vi.fn(async () => {
      calls++;
      if (fault === "initial-permission" || (calls === 2 && fault === "second-permission")) throw new Error("permission denied");
      if (fault === "initial-unreadable" || (calls === 2 && fault === "second-unreadable")) return { state: "transport_unavailable", cause: "fixture unreadable" };
      if (fault === "mixed-permission") return { state: "transport_unavailable", cause: "no server running: permission denied" };
      if (calls === 1) return { state: "transport_unavailable", cause: "no server running on /tmp/tmux-1000/default" };
      return { state: "present" };
    });
    tmux.startServer = vi.fn(async () => {
      if (fault === "throw-start") throw new Error("fixture start unreadable");
      return fault === "failed-start" ? { ok: false, code: "tmux_unavailable" } : { ok: true };
    });
    await buildTeardown(tmux).teardown(rigId);
    expect(db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id = ?").get(sessionId)).toEqual({ status: "detached", intentionally_stopped: 0 });
    expect(sessionRegistry.getBindingForNode(nodeId)).toEqual(before);
    expect(tmux.startServer).toHaveBeenCalledTimes(fault.startsWith("initial-") || fault === "mixed-permission" ? 0 : 1);
    expect(tmux.killSession).not.toHaveBeenCalled();
    expect(tmux.createSession).not.toHaveBeenCalled();
  });

  it.each([["probe", "binding"], ["probe", "latest"], ["start", "binding"], ["start", "latest"], ["reprobe", "binding"], ["reprobe", "latest"]] as const)("rechecks the %s await against a changed %s before recording a no-server stop", async (phase, kind) => {
    const { rigId, nodeId, sessionId } = seedRig();
    sessionRegistry.markDetached(sessionId);
    db.prepare("UPDATE sessions SET created_at = '2000-01-01' WHERE id = ?").run(sessionId);
    sessionRegistry.updateBinding(nodeId, { tmuxSession: "r01-dev", tmuxPane: "%1" });
    const tmux = mockTmux();
    const change = () => {
      if (kind === "binding") sessionRegistry.updateBinding(nodeId, { tmuxSession: "new-owner", tmuxPane: "%new" });
      else { const newer = sessionRegistry.registerSession(nodeId, "r01-new-owner"); sessionRegistry.updateStatus(newer.id, "running"); }
    };
    let calls = 0;
    tmux.probeSession = vi.fn(async () => {
      calls++;
      if ((phase === "probe" && calls === 1) || (phase === "reprobe" && calls === 2)) change();
      return calls === 1 ? { state: "transport_unavailable", cause: "no server running on /tmp/tmux-1000/default" } : { state: "absent" };
    });
    tmux.startServer = vi.fn(async () => { if (phase === "start") change(); return { ok: true }; });
    await buildTeardown(tmux).teardown(rigId);
    expect(db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id = ?").get(sessionId)).toEqual({ status: "detached", intentionally_stopped: 0 });
    if (kind === "binding") expect(sessionRegistry.getBindingForNode(nodeId)).toMatchObject({ tmuxSession: "new-owner", tmuxPane: "%new" });
    else expect(sessionRegistry.getSessionsForRig(rigId).find(session => session.sessionName === "r01-new-owner")?.status).toBe("running");
    expect(tmux.startServer).toHaveBeenCalledTimes(phase === "probe" ? 0 : 1);
    expect(tmux.probeSession).toHaveBeenCalledTimes(phase === "reprobe" ? 2 : 1);
    expect(tmux.killSession).not.toHaveBeenCalled();
  });

  it.each(["present", "transport_unavailable", "throw", "no-probe"])("keeps an unconfirmed detached seat unchanged: %s", async state => {
    const { rigId, sessionId } = seedRig();
    sessionRegistry.updateStatus(sessionId, "detached");
    const tmux = mockTmux();
    if (state !== "no-probe") tmux.probeSession = vi.fn(async () => {
      if (state === "throw") throw new Error("fixture unavailable");
      return state === "present" ? { state: "present" } : { state: "transport_unavailable", cause: "fixture unavailable" };
    });
    await buildTeardown(tmux).teardown(rigId);
    expect(tmux.killSession).not.toHaveBeenCalled();
    expect(db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id = ?").get(sessionId))
      .toEqual({ status: "detached", intentionally_stopped: 0 });
  });

  it("preserves a detached node's binding, including a binding created while its absence probe awaited", async () => {
    const { rigId, nodeId, sessionId } = seedRig();
    sessionRegistry.updateStatus(sessionId, "detached");
    const tmux = mockTmux();
    tmux.probeSession = vi.fn(async () => {
      sessionRegistry.updateBinding(nodeId, { tmuxSession: "new-owner", tmuxPane: "%new" });
      return { state: "absent" };
    });
    await buildTeardown(tmux).teardown(rigId);
    expect(sessionRegistry.getBindingForNode(nodeId)).toMatchObject({ tmuxSession: "new-owner", tmuxPane: "%new" });
    expect(db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id = ?").get(sessionId))
      .toEqual({ status: "detached", intentionally_stopped: 0 });
    vi.mocked(tmux.probeSession).mockClear();
    await buildTeardown(tmux).teardown(rigId);
    expect(tmux.probeSession).not.toHaveBeenCalled();
  });

  it("does not mark an older detached session after a new session appears during the probe", async () => {
    const { rigId, nodeId, sessionId } = seedRig();
    sessionRegistry.updateStatus(sessionId, "detached");
    db.prepare("UPDATE sessions SET created_at = '2000-01-01' WHERE id = ?").run(sessionId);
    const tmux = mockTmux();
    tmux.probeSession = vi.fn(async () => {
      const newer = sessionRegistry.registerSession(nodeId, "r01-new");
      sessionRegistry.updateStatus(newer.id, "running");
      return { state: "absent" };
    });
    await buildTeardown(tmux).teardown(rigId);
    expect(db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id = ?").get(sessionId))
      .toEqual({ status: "detached", intentionally_stopped: 0 });
    expect(sessionRegistry.getSessionsForRig(rigId).find(s => s.sessionName === "r01-new")?.status).toBe("running");
    expect(tmux.killSession).not.toHaveBeenCalled();
  });

  // T4: Rig preserved
  it("rig record preserved without --delete", async () => {
    const { rigId } = seedRig();
    const td = buildTeardown();

    const result = await td.teardown(rigId);

    expect(result.deleted).toBe(false);
    expect(rigRepo.getRig(rigId)).toBeTruthy();
  });

  // T5: --delete removes rig
  it("--delete removes rig after stop", async () => {
    const { rigId } = seedRig();
    const td = buildTeardown();

    const result = await td.teardown(rigId, { delete: true });

    expect(result.deleted).toBe(true);
    expect(rigRepo.getRig(rigId)).toBeNull();
  });

  // T6: --snapshot
  it("--snapshot captures before teardown", async () => {
    const { rigId } = seedRig();
    const td = buildTeardown();

    const result = await td.teardown(rigId, { snapshot: true });

    expect(result.snapshotId).toBe("snap-1");
  });

  it("refreshes resume metadata before snapshot capture", async () => {
    const { rigId } = seedRig();
    const refresh = vi.fn(async () => {});
    const td = new RigTeardownOrchestrator({
      db, rigRepo, sessionRegistry,
      tmuxAdapter: mockTmux(),
      snapshotCapture: mockSnapshotCapture(db),
      eventBus,
      resumeMetadataRefresher: { refresh } as unknown as import("../src/domain/resume-metadata-refresher.js").ResumeMetadataRefresher,
    });

    await td.teardown(rigId);

    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("captures durable recovery state before stopping when live metadata discovery fails", async () => {
    const { rigId, nodeId, sessionId } = seedRigWithNode({ runtime: "codex", cwd: tmpDir });
    sessionRegistry.updateResumeToken(sessionId, "codex_id", "saved-thread", "operator");
    const missingTokenNode = rigRepo.addNode(rigId, "new-seat", { runtime: "codex", cwd: tmpDir });
    const missingTokenSession = sessionRegistry.registerSession(missingTokenNode.id, "new-seat@test-rig");
    sessionRegistry.updateStatus(missingTokenSession.id, "running");
    const checkpointStore = new CheckpointStore(db);
    checkpointStore.createCheckpoint(nodeId, { summary: "latest work", nextStep: "finish review" });
    const snapshotRepo = new SnapshotRepository(db);
    const snapshotCapture = new SnapshotCapture({ db, rigRepo, sessionRegistry, eventBus, snapshotRepo, checkpointStore });
    const tmux = mockTmux();
    tmux.getPanePid = vi.fn(async () => 100);
    const refresher = new ResumeMetadataRefresher({ sessionRegistry, tmuxAdapter: tmux,
      listProcesses: async () => { throw new Error("process discovery timed out"); } });
    tmux.killSession = vi.fn(async () => {
      const captured = snapshotRepo.findLatestAutoPreDown(rigId);
      expect(captured?.data.sessions.find(s => s.id === sessionId)).toMatchObject({ status: "running", resumeToken: "saved-thread" });
      expect(captured?.data.checkpoints[nodeId]).toMatchObject({ summary: "latest work", nextStep: "finish review" });
      return { ok: true };
    });
    const td = new RigTeardownOrchestrator({ db, rigRepo, sessionRegistry, eventBus,
      tmuxAdapter: tmux, snapshotCapture, resumeMetadataRefresher: refresher });

    const result = await td.teardown(rigId);

    expect(result.snapshotId).toBe(snapshotRepo.findLatestAutoPreDown(rigId)?.id);
    expect(result.snapshotId).not.toBeNull();
    expect(result.sessionsKilled).toBe(2);
    expect(result.errors).toContain("Resume metadata refresh failed: process discovery timed out");
    expect(result.errors.some(error => error.startsWith("Snapshot failed:"))).toBe(false);
    expect(sessionRegistry.getSessionsForRig(rigId).find(s => s.id === sessionId)?.status).toBe("exited");
  });

  it("reports refresh and capture failures separately and still stops the rig", async () => {
    const { rigId } = seedRig();
    const snapshotCapture = mockSnapshotCapture(db);
    vi.mocked(snapshotCapture.captureSnapshot).mockImplementation(() => { throw new Error("snapshot storage unavailable"); });
    const tmux = mockTmux();
    const td = new RigTeardownOrchestrator({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux, snapshotCapture,
      resumeMetadataRefresher: { refresh: async () => { throw new Error("discovery unavailable"); } } as unknown as ResumeMetadataRefresher });

    const result = await td.teardown(rigId);

    expect(snapshotCapture.captureSnapshot).toHaveBeenCalledWith(rigId, "auto-pre-down");
    expect(result).toMatchObject({ snapshotId: null, sessionsKilled: 1 });
    expect(result.errors).toEqual(["Resume metadata refresh failed: discovery unavailable", "Snapshot failed: snapshot storage unavailable"]);
  });

  // T7: --force (same as default in v1)
  it("--force kills sessions", async () => {
    const { rigId } = seedRig();
    const tmux = mockTmux();
    const td = buildTeardown(tmux);

    await td.teardown(rigId, { force: true });

    expect(tmux.killSession).toHaveBeenCalled();
  });

  describe("#3901: each agent exits through its own shutdown before its terminal closes", () => {
    function seedSeat(runtime: string, opts: { claimed?: boolean } = {}): { rigId: string; nodeId: string } {
      const rig = rigRepo.createRig("test-rig");
      const node = rigRepo.addNode(rig.id, "dev", { runtime, cwd: tmpDir });
      const session = opts.claimed ? sessionRegistry.registerClaimedSession(node.id, "r01-dev") : sessionRegistry.registerSession(node.id, "r01-dev");
      sessionRegistry.updateStatus(session.id, "running");
      sessionRegistry.updateBinding(node.id, { tmuxSession: "r01-dev", tmuxPane: "%1" });
      return { rigId: rig.id, nodeId: node.id };
    }
    function teardownWith(pane: Pane, marker: string | undefined, opts: { kill?: { ok: boolean; code?: string; message?: string }; guard?: boolean } = {}) {
      const tmux = { ...mockTmux(), ...pane.tmux(), getSessionEnv: vi.fn(async () => marker),
        sessionIdAddress: TmuxAdapter.prototype.sessionIdAddress,
        killSession: vi.fn(async () => { pane.effects.push("kill-session"); return opts.kill ?? { ok: true }; }),
        // `guard`: a delivery guard whose lifecycle lease rig down already holds, recording what the exit step notes.
        ...(opts.guard ? { deliveryGuard: { ownsLifecycle: () => true, noteAgentExit: vi.fn() } } : {}) } as unknown as TmuxAdapter;
      // As the daemon wires it: a claimed session is released, as rig unclaim does.
      const releaseClaimedSession = vi.fn(async () => ({ ok: true as const }));
      return { tmux, td: new RigTeardownOrchestrator({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux, snapshotCapture: mockSnapshotCapture(db),
        eventBus, listProcesses: pane.list, runtimeExitTiming: exitTiming, releaseClaimedSession }) };
    }

    it("reads the marker on the pane's psmux server when session ids repeat", async () => {
      const { rigId, nodeId } = seedSeat("claude-code");
      const pane = claudePane();
      sessionRegistry.updateBinding(nodeId, { tmuxSession: pane.session, tmuxPane: "psmux:cjAxLWRldg:%1" });
      const psmux = new PsmuxAdapter(async () => "", undefined, async argv => {
        const seat = argv.join(" ") === "tmux -t =r01-dev show-environment -t $1 OPENRIG_NODE_ID";
        return `OPENRIG_NODE_ID=${seat ? nodeId : "other-node"}\n`;
      });
      const td = new RigTeardownOrchestrator({ db, rigRepo, sessionRegistry, tmuxAdapter: Object.assign(psmux, mockTmux(), pane.tmux()),
        snapshotCapture: mockSnapshotCapture(db), eventBus, listProcesses: pane.list, runtimeExitTiming: exitTiming });
      await td.teardown(rigId);
      expect(pane.effects).toEqual(["TERM 200"]);
    });

    it.each([["claude-code", "queue-only", false], ["codex", "queue-only", false], ["claude-code", "off", true], ["codex", "off", true]] as const)(
      "on psmux, a %s seat with typing protection %s exits before its terminal closes: %s", async (runtime, mode, exits) => {
      const { rigId, nodeId } = seedSeat(runtime);
      const pane = runtime === "codex" ? codexPane() : claudePane();
      const { td, tmux } = teardownWith(pane, nodeId);
      tmux.sessionIdAddress = (_pane, id) => `psmux:cjAxLWRldg:${id}`;
      const guard = tmux.deliveryGuard = new SeatDeliveryGuard(db, name => [nodeId, "r01-dev", "%1"].includes(name) ? { nodeId, session: "r01-dev", occupant: "g1", pane: "%1" } : null);
      guard.attachInputInspection(async () => ({ state: "empty" }) as never, async () => false);
      await guard.set(nodeId, { mode }, "person@test-rig", "a person types here");
      const result = await td.teardown(rigId);
      expect(result).toMatchObject({ sessionsKilled: 1, errors: [] });
      expect(pane.effects.length > 1, pane.effects.join(", ")).toBe(exits);
      expect(result.runtimeExits).toEqual([{ session: "r01-dev", path: exits ? "graceful" : "unverified", detail: exits ? expect.any(String)
        : "Its typing protection checks its input before the terminal closes, so OpenRig didn't ask its agent to exit first." }]);
      expect(pane.effects.at(-1)).toBe("kill-session");
    });

    it.each(["claude-code", "codex"])("on psmux, a %s seat with draft-aware typing protection refuses rig down before anything is sent or closed", async (runtime) => {
      const { rigId, nodeId } = seedSeat(runtime);
      const pane = runtime === "codex" ? codexPane() : claudePane();
      const { td, tmux } = teardownWith(pane, nodeId);
      tmux.sessionIdAddress = (_pane, id) => `psmux:cjAxLWRldg:${id}`;
      const guard = tmux.deliveryGuard = new SeatDeliveryGuard(db, name => [nodeId, "r01-dev", "%1"].includes(name) ? { nodeId, session: "r01-dev", occupant: "g1", pane: "%1" } : null);
      guard.attachInputInspection(async () => ({ state: "empty" }) as never, async () => false);
      await guard.set(nodeId, { mode: "draft-aware" }, "person@test-rig", "a person types here");
      await expect(td.teardown(rigId)).rejects.toMatchObject({ code: "draft_aware_lifecycle" });
      expect(pane.effects).toEqual([]);
      expect(sessionRegistry.getSessionsForRig(rigId)[0]?.status).toBe("running");
    });

    it("reports Ctrl+Break before closing a Windows Claude Code seat", async () => {
      const { rigId, nodeId } = seedSeat("claude-code");
      const paneStartedAt = "2026-12-01T10:00:00.1234560Z", targetStartedAt = "2026-12-01T10:00:01.1234560Z";
      const pane = new Pane([
        { platform: "win32", pid: 100, ppid: 1, command: "powershell.exe", startedAt: paneStartedAt },
        { platform: "win32", pid: 200, ppid: 100, command: "C:\\claude.exe", executablePath: "C:\\claude.exe", executableName: "claude.exe", startedAt: targetStartedAt },
      ]);
      const { td, tmux } = teardownWith(pane, nodeId);
      const result = await td.teardown(rigId);
      expect(tmux.signalPaneRuntime).toHaveBeenCalledWith("%1", 200, "TERM", expect.any(Function), undefined,
        { panePid: 100, paneStartedAt, targetStartedAt });
      expect(result.runtimeExits).toEqual([{ session: "r01-dev", path: "graceful", detail: expect.stringMatching(/^Claude Code exited on Ctrl\+Break in /) }]);
      expect(pane.effects).toEqual(["TERM 200", "kill-session"]);
      expect(result).toMatchObject({ sessionsKilled: 1, errors: [] });
    });

    it("a Codex seat exits through /exit before its terminal closes", async () => {
      const { rigId, nodeId } = seedSeat("codex");
      const pane = codexPane();
      const result = await teardownWith(pane, nodeId).td.teardown(rigId);
      expect(result.runtimeExits).toEqual([{ session: "r01-dev", path: "graceful", detail: expect.stringMatching(/^Codex exited through \/exit in /) }]);
      expect(pane.effects).toEqual(["type /exit (keys)", "keys Enter", "kill-session"]);
    });

    it("an unresponsive agent is killed at the end of its window, reported forced, and its terminal still closes", async () => {
      const { rigId, nodeId } = seedSeat("claude-code");
      const pane = claudePane();
      pane.runtimeIgnores.add("TERM");
      const result = await teardownWith(pane, nodeId).td.teardown(rigId);
      expect(result.runtimeExits).toEqual([{ session: "r01-dev", path: "forced", detail: "Claude Code didn't exit within 0.0 s of TERM and was killed." }]);
      expect(pane.effects).toEqual(["TERM 200", "KILL 200", "kill-session"]);
    });

    it("--force closes the terminals at once, with no exit step and nothing reported", async () => {
      const { rigId, nodeId } = seedSeat("claude-code");
      const pane = claudePane();
      const { tmux, td } = teardownWith(pane, nodeId);
      const result = await td.teardown(rigId, { force: true });
      expect(result.runtimeExits).toBeUndefined();
      expect(tmux.signalPaneRuntime).not.toHaveBeenCalled();
      expect(pane.effects).toEqual(["kill-session"]);
    });

    it.each([["another seat's marker", "other-node"], ["no marker", undefined]])("a session with %s isn't signalled", async (_case, marker) => {
      const { rigId } = seedSeat("claude-code");
      const pane = claudePane();
      const { tmux, td } = teardownWith(pane, marker);
      const result = await td.teardown(rigId);
      expect(result.runtimeExits).toBeUndefined();
      expect(tmux.signalPaneRuntime).not.toHaveBeenCalled();
    });

    // X-F3: an entry says only what the exit step saw of the agent; the terminal's stop has its own result.
    it("an agent whose end wasn't seen, in a terminal whose stop fails, is reported unverified, and the failed stop is the stop's own", async () => {
      const { rigId, nodeId } = seedSeat("claude-code");
      // An agent the shell holds stopped in the background can't be identified as the pane's agent.
      const pane = new Pane([bash(100), { ...claude(), tpgid: 100 }]);
      const result = await teardownWith(pane, nodeId, { kill: { ok: false, code: "unknown", message: "tmux refused" } }).td.teardown(rigId);
      expect(result.runtimeExits).toEqual([{ session: "r01-dev", path: "unverified",
        detail: "Claude Code couldn't be identified in the pane, so it wasn't sent its own exit." }]);
      expect(result).toMatchObject({ sessionsKilled: 0, errors: ["Kill failed for session 'r01-dev': tmux refused"] });
      expect(JSON.stringify(result.runtimeExits)).not.toMatch(/terminal was closed|was stopped/i);
    });

    // X-F4: the exit step reads the pane's session and server with the marker, and holds each effect to them.
    it("a pane in another session than the seat's (by the live read) isn't signalled", async () => {
      const { rigId, nodeId } = seedSeat("claude-code");
      const pane = claudePane();
      pane.session = "someone-else";
      const { tmux, td } = teardownWith(pane, nodeId);
      const result = await td.teardown(rigId);
      expect(result.runtimeExits).toBeUndefined();
      expect(tmux.signalPaneRuntime).not.toHaveBeenCalled();
    });

    it("a server replaced after the marker read leaves the agent there alone: reported unverified", async () => {
      const { rigId, nodeId } = seedSeat("claude-code");
      const pane = claudePane();
      const { tmux, td } = teardownWith(pane, nodeId);
      (tmux.getSessionEnv as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        pane.server = { pid: "4001", start: "1764061290" };
        return nodeId;
      });
      const result = await td.teardown(rigId);
      expect(pane.effects).toEqual(["kill-session"]);
      expect(result.runtimeExits).toEqual([{ session: "r01-dev", path: "unverified", detail: "Claude Code's pane is no longer in the tmux session and server "
        + "it was first read in (the server may have been replaced), so nothing more was sent to it." }]);
    });

    it("a terminal unreadable after the marker read: the agent isn't signalled, its entry is unverified, and the stop goes on", async () => {
      const { rigId, nodeId } = seedSeat("claude-code");
      const pane = claudePane();
      const { tmux, td } = teardownWith(pane, nodeId);
      (tmux.getSessionEnv as ReturnType<typeof vi.fn>).mockImplementation(async () => { pane.server = null; return nodeId; });
      const result = await td.teardown(rigId);
      expect(pane.effects).toEqual(["refused TERM 200", "kill-session"]);
      expect(result.runtimeExits).toEqual([{ session: "r01-dev", path: "unverified",
        detail: "Claude Code wasn't signalled: its terminal (tmux session and server) couldn't be read just before it." }]);
      expect(result).toMatchObject({ sessionsKilled: 1, errors: [] });
    });

    it("a session OpenRig didn't launch (claimed) isn't signalled", async () => {
      const { rigId, nodeId } = seedSeat("claude-code", { claimed: true });
      const pane = claudePane();
      const { tmux, td } = teardownWith(pane, nodeId);
      const result = await td.teardown(rigId);
      expect(result.runtimeExits).toBeUndefined();
      expect(tmux.signalPaneRuntime).not.toHaveBeenCalled();
    });

    // Under typing protection, the close lets the shell an agent leaves stand for its input only once the exit step saw
    // that agent gone, or saw only its shell (noteAgentExit). An agent that may still be up keeps the close's own checks.
    const ignoring = (...signals: Array<"TERM" | "KILL">) => { const pane = claudePane(); for (const signal of signals) pane.runtimeIgnores.add(signal); return pane; };
    it.each([
      { agent: "exits on TERM", pane: () => claudePane(), path: "graceful", noted: true },
      { agent: "is killed at the end of its window", pane: () => ignoring("TERM"), path: "forced", noted: true },
      { agent: "had already left (only its shell runs)", pane: () => new Pane([bash(100)]), path: "graceful", noted: true },
      { agent: "is still running after KILL", pane: () => ignoring("TERM", "KILL"), path: "unverified", noted: false },
      { agent: "can't be seen to end (no process table after TERM)", pane: () => {
        const pane = claudePane();
        pane.list.mockImplementation(async () => { if (pane.effects.includes("TERM 200")) throw new Error("ps: no output"); return pane.rows.map((row) => ({ ...row })); });
        return pane;
      }, path: "unverified", noted: false },
    ])("an agent that $agent ($path) is noted for the close only once it's seen gone", async ({ pane: make, path, noted }) => {
      const { rigId, nodeId } = seedSeat("claude-code");
      const { tmux, td } = teardownWith(make(), nodeId, { guard: true });
      const result = await td.teardown(rigId);
      expect(result.runtimeExits).toEqual([{ session: "r01-dev", path, detail: expect.any(String) }]);
      expect(vi.mocked(tmux.deliveryGuard!.noteAgentExit).mock.calls).toEqual(noted ? [[nodeId, "%1"]] : []);
    });
  });

  // T8: Nonexistent rig
  it("nonexistent rig throws", async () => {
    const td = buildTeardown();

    await expect(td.teardown("nonexistent")).rejects.toThrow(/not found/);
  });

  // T9: Already stopped
  it("already-stopped rig returns alreadyStopped=true", async () => {
    const { rigId, sessionId } = seedRig();
    sessionRegistry.updateStatus(sessionId, "exited"); // already stopped
    const td = buildTeardown();

    const result = await td.teardown(rigId);

    expect(result.alreadyStopped).toBe(true);
    expect(result.sessionsKilled).toBe(0);
  });

  // T10: rig.stopped event
  it("`rig down` persists `rig.stopped` while it still holds the lifecycle lease of every node (the existing assertion, extended).", async () => {
    const { rigId, nodeId } = seedRig();
    const other = rigRepo.addNode(rigId, "qa");
    sessionRegistry.updateStatus(sessionRegistry.registerSession(other.id, "r01-qa").id, "running");
    const tmux = mockTmux();
    const guard = new SeatDeliveryGuard(db, (target) => resolveGuardTarget(db, target));
    guard.recoverActivation();
    tmux.deliveryGuard = guard;
    // When rig.stopped reaches subscribers, which nodes' lifecycle leases the down still holds, and whether it's stored.
    const atStopped: Array<{ leases: boolean[]; stored: number }> = [];
    eventBus.subscribe((event) => {
      if (event.type !== "rig.stopped") return;
      atStopped.push({
        leases: [nodeId, other.id].map((id) => guard.ownsLifecycle(id)),
        stored: (db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'rig.stopped' AND seq = ?").get(event.seq) as { n: number }).n,
      });
    });
    const td = buildTeardown(tmux);

    await td.teardown(rigId);

    const events = db.prepare("SELECT type FROM events WHERE type = 'rig.stopped'").all() as Array<{ type: string }>;
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(atStopped).toEqual([{ leases: [true, true], stored: 1 }]);
  });

  // T11: Multi-session node — only newest killed
  it("multiple session rows — only newest live session acted on", async () => {
    const rig = rigRepo.createRig("r11");
    const node = rigRepo.addNode(rig.id, "dev");
    // Old session (exited) - earlier timestamp + earlier id
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, 'exited', ?)")
      .run("sess-aaa", node.id, "r11-old", "2026-03-26 09:00:00");
    // New session (running) - later timestamp + later id
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, 'running', ?)")
      .run("sess-zzz", node.id, "r11-new", "2026-03-26 12:00:00");

    const tmux = mockTmux();
    const td = buildTeardown(tmux);

    await td.teardown(rig.id);

    // Only the new session should be killed
    expect(tmux.killSession).toHaveBeenCalledWith("r11-new");
    expect(tmux.killSession).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["claude-code", "CLAUDE.md"], ["claude-code", "CLAUDE.local.md"], ["codex", "AGENTS.md"], ["pi", "AGENTS.md"], ["omp", "AGENTS.md"],
  ])("preserves %s guidance when a sibling sharing %s cannot stop", async (runtime, fileName) => {
    const { rigId, nodeId, sessionId } = seedRigWithNode({ runtime, cwd: tmpDir });
    if (fileName === "CLAUDE.local.md") rigRepo.setRigClaudeManagedBlockFile(rigId, fileName);
    const sibling = rigRepo.addNode(rigId, "survivor", { runtime, cwd: tmpDir });
    const survivingSession = sessionRegistry.registerSession(sibling.id, "survivor@test-rig");
    sessionRegistry.updateStatus(survivingSession.id, "running");
    const guidance = path.join(tmpDir, fileName);
    const content = "Operator notes\n<!-- BEGIN OpenRig MANAGED BLOCK: role -->\nworking guidance\n<!-- END OpenRig MANAGED BLOCK: role -->\n";
    fs.writeFileSync(guidance, content);
    const tmux = mockTmux();
    tmux.killSession = vi.fn(async target => target === "survivor@test-rig"
      ? { ok: false, code: "kill_failed", message: "tmux error" } : { ok: true });

    const result = await buildTeardown(tmux).teardown(rigId, { delete: true });

    expect(result).toMatchObject({ sessionsKilled: 1, deleted: false, deleteBlocked: true });
    expect(sessionRegistry.getSessionsForRig(rigId).find(s => s.id === sessionId)?.status).toBe("exited");
    expect(sessionRegistry.getSessionsForRig(rigId).find(s => s.id === survivingSession.id)?.status).toBe("running");
    expect(db.prepare("SELECT intentionally_stopped FROM sessions WHERE id = ?").get(sessionId)).toEqual({ intentionally_stopped: 1 });
    // #2940: down recorded the request before the kill; the failed kill leaves it pending (running, not confirmed).
    expect(db.prepare("SELECT intentionally_stopped FROM sessions WHERE id = ?").get(survivingSession.id)).toEqual({ intentionally_stopped: 1 });
    expect(fs.readFileSync(guidance, "utf-8")).toBe(content);
    expect(sessionRegistry.getBindingForNode(nodeId)).toBeNull();

    // A later successful shutdown releases the file for ordinary cleanup.
    tmux.killSession = vi.fn(async () => ({ ok: true }));
    await buildTeardown(tmux).teardown(rigId);
    expect(fs.readFileSync(guidance, "utf-8")).toBe("Operator notes\n");
  });

  // The seat-skills line's block goes at down only while it still holds the line; a person's edit is kept and named.
  it.each([
    ["claude-code", "CLAUDE.md"], ["codex", "AGENTS.md"],
  ] as const)("keeps a person's edit to the seat-skills line in a %s seat's %s and reports it; an unedited line goes", async (runtime, fileName) => {
    const writer = { exists: (p: string) => fs.existsSync(p), readFile: (p: string) => fs.readFileSync(p, "utf-8"), writeFile: (p: string, c: string) => fs.writeFileSync(p, c) };
    const asset = fs.readFileSync(path.join(import.meta.dirname, "../assets/guidance/openrig-seat-skills.md"), "utf-8");
    const personal = "# Personal instructions\nPreserve these exact bytes.\n";
    // An appended word and an indented line (four spaces make it a Markdown code block) are both a person's edits.
    const edits = { none: (line: string) => line, appended: (line: string) => `${line} PERSON LINE EDIT`, indented: (line: string) => `    ${line}` };
    for (const [kind, edit] of Object.entries(edits)) {
      const cwd = fs.mkdtempSync(path.join(tmpDir, `${runtime}-`));
      const guidance = path.join(cwd, fileName);
      fs.writeFileSync(guidance, personal);
      mergeManagedBlock(writer, guidance, "CULTURE.md", "culture text");
      mergeManagedBlock(writer, guidance, "openrig-seat-skills.md", asset);
      fs.writeFileSync(guidance, fs.readFileSync(guidance, "utf-8").replace(SEAT_SKILLS_BOOTSTRAP_LINE, edit(SEAT_SKILLS_BOOTSTRAP_LINE)));
      const before = fs.readFileSync(guidance, "utf-8");
      const rig = rigRepo.createRig(`line-${runtime}-${kind}`);
      const node = rigRepo.addNode(rig.id, "dev", { runtime, cwd });
      sessionRegistry.updateStatus(sessionRegistry.registerSession(node.id, `dev@line-${runtime}-${kind}`).id, "running");

      const result = await buildTeardown().teardown(rig.id);

      const after = fs.readFileSync(guidance, "utf-8");
      if (kind === "none") {
        expect(after, kind).toBe(personal);
        expect(result.keptGuidance, kind).toBeUndefined();
      } else {
        // Only the culture block and its separator go: every byte around the kept edit stays.
        expect(after, kind).toBe(before.replace(`\n\n${managedBlockText("CULTURE.md", "culture text")}`, ""));
        expect(after, kind).toContain(`<!-- BEGIN OpenRig MANAGED BLOCK: openrig-seat-skills.md -->\n${edit(SEAT_SKILLS_BOOTSTRAP_LINE)}\n`);
        expect(result.keptGuidance, kind).toEqual([`${guidance}: openrig-seat-skills.md`]);
      }
    }
  });

  // a walk on a Linux test machine, 12-24: a person edited the CULTURE.md block in CLAUDE.md; check and repair work on it there because starts
  // keep it (decideManagedBlock), but down took it out and up wrote the source's text back, so the edit and its repair were gone.
  // Down keeps a block its write record says a person edited, and names it; a block that is still what OpenRig wrote goes.
  it("keeps a block a person edited since OpenRig wrote it (its write record) and reports it; OpenRig's own blocks go", async () => {
    const writer = { exists: (p: string) => fs.existsSync(p), readFile: (p: string) => fs.readFileSync(p, "utf-8"), writeFile: (p: string, c: string) => fs.writeFileSync(p, c) };
    const records = managedBlockRecords(db);
    const cwd = fs.mkdtempSync(path.join(tmpDir, "edited-"));
    const guidance = path.join(cwd, "CLAUDE.md");
    const personal = "# Personal instructions\n";
    fs.writeFileSync(guidance, personal);
    for (const [id, body] of [["CULTURE.md", "culture text"], ["openrig-start.md", "start text"]] as const) {
      mergeManagedBlock(writer, guidance, id, body);
      records.set(guidance, id, body);
    }
    fs.writeFileSync(guidance, fs.readFileSync(guidance, "utf-8").replace("culture text", "culture text\nBen's note: read ~/proj/guides/STYLE.md first."));
    const rig = rigRepo.createRig("edited-block");
    const node = rigRepo.addNode(rig.id, "dev", { runtime: "claude-code", cwd });
    sessionRegistry.updateStatus(sessionRegistry.registerSession(node.id, "dev@edited-block").id, "running");

    const result = await buildTeardown().teardown(rig.id);

    const after = fs.readFileSync(guidance, "utf-8");
    expect(after).toContain("<!-- BEGIN OpenRig MANAGED BLOCK: CULTURE.md -->\nculture text\nBen's note: read ~/proj/guides/STYLE.md first.\n");
    expect(after).not.toContain("start text");
    expect(after.startsWith(personal)).toBe(true);
    expect(result.keptGuidance).toEqual([`${guidance}: CULTURE.md`]);
  });

  // Down takes out exactly what the writer added: a person's file is byte for byte what it was before the line went in,
  // whatever it ended with, after one start or several, beside the rig's other blocks; a file the line created is gone.
  it.each([
    ["claude-code", "CLAUDE.md"], ["codex", "AGENTS.md"],
  ] as const)("returns a %s seat's %s to its original bytes after the seat-skills line was on", async (runtime, fileName) => {
    const writer = { exists: (p: string) => fs.existsSync(p), readFile: (p: string) => fs.readFileSync(p, "utf-8"), writeFile: (p: string, c: string) => fs.writeFileSync(p, c) };
    const asset = fs.readFileSync(path.join(import.meta.dirname, "../assets/guidance/openrig-seat-skills.md"), "utf-8");
    const shapes = { "no trailing newline": "# Notes\nkeep these", "one trailing newline": "# Notes\nkeep these\n", "two trailing newlines": "# Notes\nkeep these\n\n", "an empty file": "", "a new file": null };
    for (const [shape, original] of Object.entries(shapes)) {
      for (const starts of [1, 2]) {
        const label = `${shape}, ${starts} start(s)`;
        const cwd = fs.mkdtempSync(path.join(tmpDir, `${runtime}-`));
        const guidance = path.join(cwd, fileName);
        if (original !== null) fs.writeFileSync(guidance, original);
        // Each start merges the rig's culture and then the seat-skills line, as a start with the line on writes them.
        for (let i = 0; i < starts; i++) {
          mergeManagedBlock(writer, guidance, "CULTURE.md", "culture text");
          mergeManagedBlock(writer, guidance, "openrig-seat-skills.md", asset);
        }
        expect(fs.readFileSync(guidance, "utf-8"), label).toContain(SEAT_SKILLS_BOOTSTRAP_LINE);
        const rig = rigRepo.createRig(`bytes-${runtime}-${Object.keys(shapes).indexOf(shape)}-${starts}`);
        const node = rigRepo.addNode(rig.id, "dev", { runtime, cwd });
        sessionRegistry.updateStatus(sessionRegistry.registerSession(node.id, `dev@${rig.name}`).id, "running");

        await buildTeardown().teardown(rig.id);

        if (original === null) expect(fs.existsSync(guidance), label).toBe(false);
        else expect(fs.readFileSync(guidance, "utf-8"), label).toBe(original);
      }
    }
  });

  // What down can't tell apart: blank lines a person adds right after OpenRig's last block look like the writer's, so they
  // go with it; text a person adds there is kept, with its own newlines.
  it("removes blank lines a person added right after the seat-skills block, and keeps text they added there", async () => {
    const writer = { exists: (p: string) => fs.existsSync(p), readFile: (p: string) => fs.readFileSync(p, "utf-8"), writeFile: (p: string, c: string) => fs.writeFileSync(p, c) };
    const asset = fs.readFileSync(path.join(import.meta.dirname, "../assets/guidance/openrig-seat-skills.md"), "utf-8");
    const original = "# Notes\nkeep these\n";
    for (const [added, expected] of [["\n\n\n", original], ["\nperson tail\n", `${original}\nperson tail\n`]] as const) {
      const cwd = fs.mkdtempSync(path.join(tmpDir, "claude-code-"));
      const guidance = path.join(cwd, "CLAUDE.md");
      fs.writeFileSync(guidance, original);
      mergeManagedBlock(writer, guidance, "openrig-seat-skills.md", asset);
      fs.appendFileSync(guidance, added);
      const rig = rigRepo.createRig(`after-block-${expected.length}`);
      const node = rigRepo.addNode(rig.id, "dev", { runtime: "claude-code", cwd });
      sessionRegistry.updateStatus(sessionRegistry.registerSession(node.id, `dev@${rig.name}`).id, "running");

      await buildTeardown().teardown(rig.id);

      expect(fs.readFileSync(guidance, "utf-8"), JSON.stringify(added)).toBe(expected);
    }
  });

  it.each(["kill_failed", "transport_unavailable"] as const)("keeps guidance when termination is unconfirmed: %s", async failure => {
    const { rigId, nodeId, sessionId } = seedRigWithNode({ runtime: "codex", cwd: tmpDir });
    const guidance = path.join(tmpDir, "AGENTS.md");
    const content = "<!-- BEGIN OpenRig MANAGED BLOCK: role -->\nworking guidance\n<!-- END OpenRig MANAGED BLOCK: role -->\n";
    fs.writeFileSync(guidance, content);
    const tmux = mockTmux({ ok: false, code: "kill_failed", message: "tmux error" });
    if (failure === "transport_unavailable") tmux.probeSession = vi.fn(async () => ({ state: "transport_unavailable", cause: "socket unavailable" }));
    await buildTeardown(tmux).teardown(rigId);
    expect(sessionRegistry.getSessionsForRig(rigId).find(s => s.id === sessionId)?.status).toBe("running");
    // #2940: the stop request recorded before the kill stays pending; the session is not reported stopped.
    expect(db.prepare("SELECT intentionally_stopped FROM sessions WHERE id = ?").get(sessionId)).toEqual({ intentionally_stopped: 1 });
    expect(getNodeInventory(db, rigId).find(entry => entry.nodeId === nodeId)).toMatchObject({ intentionallyStopped: false, stopRequested: true });
    expect(fs.readFileSync(guidance, "utf-8")).toBe(content);
  });

  it("#2940: keeps guidance while a detached seat's stop is only requested, until tmux proves it absent", async () => {
    const { rigId } = seedRigWithNode({ runtime: "codex", cwd: tmpDir });
    const fell = rigRepo.addNode(rigId, "fell", { runtime: "codex", cwd: tmpDir });
    const fellSession = sessionRegistry.registerSession(fell.id, "fell@test-rig");
    sessionRegistry.markDetached(fellSession.id);
    const guidance = path.join(tmpDir, "AGENTS.md");
    const content = "<!-- BEGIN OpenRig MANAGED BLOCK: role -->\nworking guidance\n<!-- END OpenRig MANAGED BLOCK: role -->\n";
    fs.writeFileSync(guidance, content);
    const tmux = mockTmux();
    tmux.probeSession = vi.fn(async (name: string) => name === "fell@test-rig"
      ? { state: "transport_unavailable", cause: "socket unavailable" } : { state: "present" });
    await buildTeardown(tmux).teardown(rigId);
    // The down recorded the request on the detached seat, but nothing proved it gone: it may still use the file.
    expect(db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id = ?").get(fellSession.id))
      .toEqual({ status: "detached", intentionally_stopped: 1 });
    expect(fs.readFileSync(guidance, "utf-8")).toBe(content);
  });

  it.each(["exited", "superseded"])("#2940: keeps guidance while a keep_alive seat's stop on its latest %s session is only requested", async (status) => {
    const { rigId } = seedRigWithNode({ runtime: "codex", cwd: tmpDir });
    const kept = rigRepo.addNode(rigId, "kept", { runtime: "codex", cwd: tmpDir, keepAlive: true });
    const keptSession = sessionRegistry.registerSession(kept.id, "kept@test-rig");
    sessionRegistry.updateStatus(keptSession.id, status);
    const guidance = path.join(tmpDir, "AGENTS.md");
    const content = "<!-- BEGIN OpenRig MANAGED BLOCK: role -->\nworking guidance\n<!-- END OpenRig MANAGED BLOCK: role -->\n";
    fs.writeFileSync(guidance, content);
    const tmux = mockTmux();
    tmux.probeSession = vi.fn(async (name: string) => name === "kept@test-rig"
      ? { state: "transport_unavailable", cause: "socket unavailable" } : { state: "present" });
    await buildTeardown(tmux).teardown(rigId);
    // The down recorded the request, but nothing proved the session gone: it may still use the file.
    const row = db.prepare("SELECT status, intentionally_stopped, stop_attempt FROM sessions WHERE id = ?").get(keptSession.id) as
      { status: string; intentionally_stopped: number; stop_attempt: string | null };
    expect(row).toMatchObject({ status, intentionally_stopped: 1 });
    expect(row.stop_attempt).not.toBeNull();
    expect(fs.readFileSync(guidance, "utf-8")).toBe(content);
  });

  describe("#2940: down records every selected seat's stop before the first kill", () => {
    function rigOfThree() {
      const rig = rigRepo.createRig("down-race");
      const ids = ["a", "b", "c"].map((name) => {
        const node = rigRepo.addNode(rig.id, `dev.${name}`, { runtime: "claude-code", cwd: tmpDir });
        const session = sessionRegistry.registerSession(node.id, `${name}@down-race`);
        sessionRegistry.updateStatus(session.id, "running");
        sessionRegistry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: `${name}@down-race` });
        return { nodeId: node.id, sessionId: session.id, name: `${name}@down-race` };
      });
      return { rigId: rig.id, ids };
    }
    const row = (id: string) => db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id = ?").get(id);

    it("a daemon lost during down leaves the seats it selected but didn't reach requested, not fallen", async () => {
      const { rigId, ids } = rigOfThree();
      const tmux = mockTmux();
      let calls = 0;
      tmux.killSession = vi.fn(async () => {
        calls++;
        if (calls === 2) throw new Error("daemon lost here");
        return { ok: true };
      }) as TmuxAdapter["killSession"];
      await expect(buildTeardown(tmux).teardown(rigId)).rejects.toThrow("daemon lost here");
      expect(row(ids[0]!.sessionId)).toEqual({ status: "exited", intentionally_stopped: 1 });
      expect(row(ids[1]!.sessionId)).toEqual({ status: "running", intentionally_stopped: 1 });
      expect(row(ids[2]!.sessionId)).toEqual({ status: "running", intentionally_stopped: 1 });
      expect(getNodeInventory(db, rigId).filter((entry) => entry.stopRequested).map((entry) => entry.nodeId).sort())
        .toEqual([ids[1]!.nodeId, ids[2]!.nodeId].sort());
    });

    it("keeps a fallen seat's latest detached session down, and confirms it once tmux shows it absent", async () => {
      const { rigId, ids } = rigOfThree();
      sessionRegistry.markDetached(ids[2]!.sessionId);
      const tmux = mockTmux();
      tmux.probeSession = vi.fn(async (name: string) => ({ state: name === ids[2]!.name ? "absent" : "present" })) as TmuxAdapter["probeSession"];
      await buildTeardown(tmux).teardown(rigId);
      expect(row(ids[2]!.sessionId)).toEqual({ status: "exited", intentionally_stopped: 1 });
      expect(getNodeInventory(db, rigId).find((entry) => entry.nodeId === ids[2]!.nodeId)).toMatchObject({ intentionallyStopped: true });
    });

    it("keeps a keep_alive seat mid-incident down: its latest superseded attempt is requested before the first kill", async () => {
      const { rigId } = rigOfThree();
      const node = rigRepo.addNode(rigId, "dev.kept", { runtime: "claude-code", cwd: tmpDir, keepAlive: true });
      const fell = sessionRegistry.registerSession(node.id, "kept@down-race");
      const attempt = sessionRegistry.registerSession(node.id, "kept@down-race");
      db.prepare("UPDATE sessions SET created_at = ? WHERE id = ?").run("2026-01-01 00:00:00", fell.id);
      db.prepare("UPDATE sessions SET created_at = ? WHERE id = ?").run("2026-01-01 00:00:01", attempt.id);
      // A failed relaunch's compensation: the attempt is superseded, the fallen session back to detached.
      sessionRegistry.markDetached(fell.id);
      sessionRegistry.markSuperseded(attempt.id);
      const tmux = mockTmux();
      tmux.killSession = vi.fn(async () => { throw new Error("daemon lost here"); }) as TmuxAdapter["killSession"];
      await expect(buildTeardown(tmux).teardown(rigId)).rejects.toThrow("daemon lost here");
      expect(row(attempt.id)).toEqual({ status: "superseded", intentionally_stopped: 1 });
    });

    it("with nothing live to kill, requests a keep_alive seat's stop even when the probe proves nothing", async () => {
      const rig = rigRepo.createRig("down-idle");
      const seed = (name: string, keepAlive: boolean) => {
        const node = rigRepo.addNode(rig.id, `dev.${name}`, { runtime: "claude-code", cwd: tmpDir, keepAlive });
        const session = sessionRegistry.registerSession(node.id, `${name}@down-idle`);
        sessionRegistry.markSuperseded(session.id);
        return session.id;
      };
      const kept = seed("kept", true);
      const plain = seed("plain", false);
      const tmux = mockTmux();
      tmux.probeSession = vi.fn(async () => ({ state: "transport_unavailable", cause: "socket unavailable" })) as TmuxAdapter["probeSession"];
      tmux.startServer = vi.fn(async () => ({ ok: false })) as TmuxAdapter["startServer"];
      expect(await buildTeardown(tmux).teardown(rig.id)).toMatchObject({ alreadyStopped: true });
      expect(row(kept)).toEqual({ status: "superseded", intentionally_stopped: 1 });
      expect(row(plain)).toEqual({ status: "superseded", intentionally_stopped: 0 });
    });

    it("with nothing live to kill, reports a stop request it couldn't record", async () => {
      const rig = rigRepo.createRig("down-idle");
      const node = rigRepo.addNode(rig.id, "dev.kept", { runtime: "claude-code", cwd: tmpDir, keepAlive: true });
      sessionRegistry.markSuperseded(sessionRegistry.registerSession(node.id, "kept@down-idle").id);
      vi.spyOn(sessionRegistry, "requestStop").mockImplementation(() => { throw new Error("database is locked"); });
      const result = await buildTeardown(mockTmux()).teardown(rig.id);
      expect(result.alreadyStopped).toBe(true);
      expect(result.errors).toContainEqual(expect.stringContaining("Stop request could not be recorded"));
      expect(result.errors).toContainEqual(expect.stringContaining("database is locked"));
    });

    it("a request it records on an unbound exited or superseded seat isn't a confirmed stop until the probe proves it absent", async () => {
      const rig = rigRepo.createRig("down-pending");
      const seed = (name: string, status: string) => {
        const node = rigRepo.addNode(rig.id, `dev.${name}`, { runtime: "claude-code", cwd: tmpDir, keepAlive: true });
        const session = sessionRegistry.registerSession(node.id, `${name}@down-pending`);
        sessionRegistry.updateStatus(session.id, status);
        const skills = seatSkillPaths({ rigId: rig.id, logicalId: `dev.${name}`, runtime: "claude-code" });
        fs.mkdirSync(skills.root, { recursive: true });
        fs.writeFileSync(path.join(skills.root, "marker"), "x");
        return { nodeId: node.id, sessionId: session.id };
      };
      const seats = [seed("exited", "exited"), seed("rolled", "superseded")];
      const tmux = mockTmux();
      tmux.probeSession = vi.fn(async () => ({ state: "transport_unavailable", cause: "socket unavailable" })) as TmuxAdapter["probeSession"];
      tmux.startServer = vi.fn(async () => ({ ok: false })) as TmuxAdapter["startServer"];
      const pending = await buildTeardown(tmux).teardown(rig.id);
      // Requested, so keep_alive leaves them down, but nothing proved them gone: the skills stay, and nothing reads stopped.
      for (const seat of seats) expect(row(seat.sessionId)).toMatchObject({ intentionally_stopped: 1 });
      expect(pending.errors).toContainEqual(expect.stringContaining("Seat skills for dev.exited kept"));
      expect(pending.errors).toContainEqual(expect.stringContaining("Seat skills for dev.rolled kept"));
      for (const seat of seats) {
        expect(getNodeInventory(db, rig.id).find((entry) => entry.nodeId === seat.nodeId))
          .toMatchObject({ intentionallyStopped: false, stopRequested: true });
      }
      // The next down probes them again; tmux proves them absent, and the stop is confirmed.
      tmux.probeSession = vi.fn(async () => ({ state: "absent" })) as TmuxAdapter["probeSession"];
      const confirmed = await buildTeardown(tmux).teardown(rig.id);
      expect(tmux.probeSession).toHaveBeenCalledTimes(2);
      expect(confirmed.errors.filter((error) => error.includes("Seat skills for"))).toEqual([]);
      expect(row(seats[0]!.sessionId)).toEqual({ status: "exited", intentionally_stopped: 1 });
      expect(row(seats[1]!.sessionId)).toEqual({ status: "superseded", intentionally_stopped: 1 });
      for (const seat of seats) {
        const entry = getNodeInventory(db, rig.id).find((candidate) => candidate.nodeId === seat.nodeId);
        expect(entry).toMatchObject({ intentionallyStopped: true });
        expect(entry).not.toHaveProperty("stopRequested");
      }
    });

    it("keeps a keep_alive seat whose latest launched session exited without a stop down too; a seat without keep_alive waits for the probe", async () => {
      const { rigId, ids } = rigOfThree();
      sessionRegistry.updateStatus(ids[2]!.sessionId, "exited");
      const kept = rigRepo.addNode(rigId, "dev.kept-exited", { runtime: "claude-code", cwd: tmpDir, keepAlive: true });
      const keptSession = sessionRegistry.registerSession(kept.id, "kept-exited@down-race");
      sessionRegistry.updateStatus(keptSession.id, "exited");
      const tmux = mockTmux();
      tmux.killSession = vi.fn(async () => { throw new Error("daemon lost here"); }) as TmuxAdapter["killSession"];
      await expect(buildTeardown(tmux).teardown(rigId)).rejects.toThrow("daemon lost here");
      expect(row(keptSession.id)).toEqual({ status: "exited", intentionally_stopped: 1 });
      // No proof of absence was taken before the crash, and nothing relaunches a seat without keep_alive behind the down.
      expect(row(ids[2]!.sessionId)).toEqual({ status: "exited", intentionally_stopped: 0 });
    });

    it("stops nothing when the stop request can't be recorded before the kills", async () => {
      const { rigId, ids } = rigOfThree();
      vi.spyOn(sessionRegistry, "requestStop").mockImplementation(() => { throw new Error("database is locked"); });
      const tmux = mockTmux();
      const result = await buildTeardown(tmux).teardown(rigId);
      expect(tmux.killSession).not.toHaveBeenCalled();
      expect(result.sessionsKilled).toBe(0);
      expect(result.errors).toEqual([expect.stringContaining("so nothing was stopped: database is locked")]);
      for (const id of ids) expect(row(id.sessionId)).toEqual({ status: "running", intentionally_stopped: 0 });
    });

    it("leaves external and claimed sessions out of the request", async () => {
      const { rigId, ids } = rigOfThree();
      sessionRegistry.updateBinding(ids[0]!.nodeId, { attachmentType: "external_cli", externalSessionName: "ext" });
      const claimedNode = rigRepo.addNode(rigId, "dev.claimed", { runtime: "claude-code", cwd: tmpDir });
      const claimed = sessionRegistry.registerClaimedSession(claimedNode.id, "claimed@down-race");
      sessionRegistry.updateStatus(claimed.id, "running");
      const tmux = mockTmux({ ok: false, code: "kill_failed", message: "tmux error" });
      tmux.probeSession = vi.fn(async () => ({ state: "transport_unavailable", cause: "socket unavailable" })) as TmuxAdapter["probeSession"];
      await buildTeardown(tmux).teardown(rigId);
      expect(row(ids[0]!.sessionId)).toMatchObject({ intentionally_stopped: 0 });
      expect(row(claimed.id)).toMatchObject({ intentionally_stopped: 0 });
      expect(row(ids[1]!.sessionId)).toMatchObject({ intentionally_stopped: 1 });
    });

    it("does not clean a pending seat's skills: only a confirmed stop settles it", async () => {
      const { rigId, ids } = rigOfThree();
      const skills = seatSkillPaths({ rigId, logicalId: "dev.b", runtime: "claude-code" });
      fs.mkdirSync(skills.root, { recursive: true });
      fs.writeFileSync(path.join(skills.root, "marker"), "x");
      const tmux = mockTmux();
      tmux.killSession = vi.fn(async (name: string) => name === ids[1]!.name
        ? { ok: false, code: "timeout", message: "kill timed out", stopPhase: "kill_attempted" } : { ok: true }) as TmuxAdapter["killSession"];
      const result = await buildTeardown(tmux).teardown(rigId);
      expect(row(ids[1]!.sessionId)).toEqual({ status: "running", intentionally_stopped: 1 });
      expect(result.errors.some((error) => error.includes("Seat skills for dev.b kept"))).toBe(true);
      expect(fs.existsSync(path.join(skills.root, "marker"))).toBe(true);
    });
  });

  it("preserves another rig's shared guidance during ordinary teardown", async () => {
    const { rigId } = seedRigWithNode({ runtime: "codex", cwd: tmpDir });
    const other = rigRepo.createRig("other-rig");
    const otherNode = rigRepo.addNode(other.id, "dev", { runtime: "codex", cwd: tmpDir });
    const session = sessionRegistry.registerSession(otherNode.id, "dev@other-rig");
    sessionRegistry.updateStatus(session.id, "running");
    const guidance = path.join(tmpDir, "AGENTS.md");
    const content = "<!-- BEGIN OpenRig MANAGED BLOCK: role -->\nshared guidance\n<!-- END OpenRig MANAGED BLOCK: role -->\n";
    fs.writeFileSync(guidance, content);
    await buildTeardown().teardown(rigId);
    expect(fs.readFileSync(guidance, "utf-8")).toBe(content);
  });

  // #875: Pi and omp seats write their blocks to AGENTS.md too, so a Codex rig stopping must not strip a file they still use.
  it.each(["pi", "omp"])("keeps a shared AGENTS.md that another rig's live %s seat still uses when a Codex rig stops", async (runtime) => {
    const { rigId } = seedRigWithNode({ runtime: "codex", cwd: tmpDir });
    const other = rigRepo.createRig("other-rig");
    const otherNode = rigRepo.addNode(other.id, "dev", { runtime, cwd: tmpDir });
    sessionRegistry.updateStatus(sessionRegistry.registerSession(otherNode.id, "dev@other-rig").id, "running");
    const guidance = path.join(tmpDir, "AGENTS.md");
    const content = "<!-- BEGIN OpenRig MANAGED BLOCK: role -->\nshared guidance\n<!-- END OpenRig MANAGED BLOCK: role -->\n";
    fs.writeFileSync(guidance, content);
    await buildTeardown().teardown(rigId);
    expect(fs.readFileSync(guidance, "utf-8")).toBe(content);
  });

  // #875: once no seat in a cwd still uses them, down takes back the collector, its status line and the activity relay hooks
  // OpenRig added there, and leaves everything else as the person had it.
  describe("OpenRig's Claude collector, status line and activity hooks in a seat's cwd", () => {
    const COLLECTOR = "// shipped collector\n";

    /** A migrated Claude seat, with an old cwd collector left over and the person's own settings text if given. */
    function claudeCwd(ownSettings?: string) {
      const cwd = fs.mkdtempSync(path.join(tmpDir, "claude-cwd-"));
      const state = path.join(tmpDir, "openrig-home");
      const asset = path.join(tmpDir, "collector-asset.cjs");
      fs.writeFileSync(asset, COLLECTOR);
      const settings = path.join(cwd, ".claude", "settings.local.json");
      if (ownSettings !== undefined) {
        fs.mkdirSync(path.dirname(settings), { recursive: true });
        fs.writeFileSync(settings, ownSettings);
      }
      const fsOps = {
        readFile: (p: string) => fs.readFileSync(p, "utf-8"), writeFile: (p: string, c: string) => fs.writeFileSync(p, c, "utf-8"),
        exists: (p: string) => fs.existsSync(p), mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }),
        copyFile: replaceFile, homedir: os.homedir(),
        regularFileSize: (p: string) => { try { const st = fs.lstatSync(p); return st.isFile() ? st.size : null; } catch { return null; } },
      };
      new ClaudeCodeAdapter({ tmux: {} as TmuxAdapter, fsOps, stateDir: state, collectorAssetPath: asset })
        .ensureContextCollector({ cwd, tmuxSession: "dev@claude-rig" });
      const relay = `${shellQuote(process.execPath)} ${shellQuote(claudeActivityRelayPath(state))}`;
      const collector = path.join(cwd, ".openrig", "context-collector.cjs");
      fs.mkdirSync(path.dirname(collector), { recursive: true });
      fs.copyFileSync(asset, collector); // Left behind by the legacy cwd provisioner.
      return { cwd, asset, settings, collector, instanceCollector: contextCollectorPath(state), relay };
    }

    /** Add hook groups the way the adapter writes them. */
    function addHooks(settings: string, hooks: Record<string, unknown[]>): void {
      const current = JSON.parse(fs.readFileSync(settings, "utf-8")) as Record<string, unknown>;
      current["hooks"] = { ...(current["hooks"] as Record<string, unknown> | undefined), ...hooks };
      fs.writeFileSync(settings, JSON.stringify(current, null, 2));
    }

    function claudeRig(name: string, cwd: string): string {
      const rig = rigRepo.createRig(name);
      const node = rigRepo.addNode(rig.id, "dev", { runtime: "claude-code", cwd });
      sessionRegistry.updateStatus(sessionRegistry.registerSession(node.id, `dev@${name}`).id, "running");
      return rig.id;
    }

    function teardownWith(asset: string, tmux?: TmuxAdapter) {
      return new RigTeardownOrchestrator({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux ?? mockTmux(),
        snapshotCapture: mockSnapshotCapture(db), eventBus, claudeCollectorAssetPath: asset });
    }

    it("gives a non-git cwd back the person's own settings bytes, and removes the collector and its emptied folder", async () => {
      const own = JSON.stringify({ permissions: { allow: ["Bash(ls:*)"] }, env: { TEAM: "1" } }, null, 2);
      const s = claudeCwd(own);
      addHooks(s.settings, { Stop: [{ hooks: [{ type: "command", command: s.relay }] }],
        PreToolUse: [{ hooks: [{ type: "command", command: s.relay, timeout: 5 }] }] });
      expect(fs.readFileSync(s.settings, "utf-8")).not.toBe(own);
      expect(fs.existsSync(path.join(s.cwd, ".git"))).toBe(false);

      const result = await teardownWith(s.asset).teardown(claudeRig("claude-rig", s.cwd));

      expect(fs.readFileSync(s.settings, "utf-8")).toBe(own);
      expect(fs.existsSync(s.collector)).toBe(false);
      expect(fs.readFileSync(s.instanceCollector, "utf-8")).toBe(COLLECTOR);
      expect(fs.existsSync(path.join(s.cwd, ".openrig"))).toBe(false);
      expect(result.keptFiles).toBeUndefined();
      expect(result.errors).toEqual([]);
    });

    // #3416: launch writes both entries with a leading `exec` now, and settings written before that hold them without it.
    it("takes back the relay hooks and the status line both with and without the leading exec", async () => {
      const own = JSON.stringify({ permissions: { allow: ["Bash(ls:*)"] } }, null, 2);
      const s = claudeCwd(own);
      const written = JSON.parse(fs.readFileSync(s.settings, "utf-8")) as { statusLine: { command: string } };
      expect(written.statusLine.command.startsWith("exec ")).toBe(true);
      addHooks(s.settings, { Stop: [{ hooks: [{ type: "command", command: s.relay }] }],
        PreToolUse: [{ hooks: [{ type: "command", command: `exec ${s.relay}`, timeout: 5 }] }] });

      await teardownWith(s.asset).teardown(claudeRig("claude-rig", s.cwd));
      expect(fs.readFileSync(s.settings, "utf-8")).toBe(own);

      const old = claudeCwd(own);
      const current = JSON.parse(fs.readFileSync(old.settings, "utf-8")) as Record<string, any>;
      current["statusLine"]["command"] = current["statusLine"]["command"].replace(/^exec /, "").replace(old.instanceCollector, old.collector);
      fs.writeFileSync(old.settings, JSON.stringify(current, null, 2));

      await teardownWith(old.asset).teardown(claudeRig("claude-rig-old", old.cwd));
      expect(fs.readFileSync(old.settings, "utf-8")).toBe(own);
    });

    it("keeps settings.local.json as {} when OpenRig's entries were all it held, since nothing says who created it", async () => {
      const s = claudeCwd();
      addHooks(s.settings, { Stop: [{ hooks: [{ type: "command", command: s.relay }] }] });

      await teardownWith(s.asset).teardown(claudeRig("claude-rig", s.cwd));

      expect(fs.readFileSync(s.settings, "utf-8")).toBe("{}");
      expect(fs.existsSync(path.join(s.cwd, ".claude"))).toBe(true);
      expect(fs.existsSync(path.join(s.cwd, ".openrig"))).toBe(false);
    });

    it("takes only OpenRig's hooks out of a mixed group, keeping the person's hooks, the group's other fields and their status line fields", async () => {
      const person = { type: "command", command: "echo person" };
      const s = claudeCwd(JSON.stringify({ permissions: { deny: ["Read(.env)"] }, statusLine: { padding: 2 } }, null, 2));
      addHooks(s.settings, {
        PreToolUse: [{ matcher: "Bash", hooks: [person, { type: "command", command: s.relay }] }],
        Stop: [{ hooks: [{ type: "command", command: s.relay }] }],
        Notification: [{ matcher: "", hooks: [person] }],
      });

      await teardownWith(s.asset).teardown(claudeRig("claude-rig", s.cwd));

      expect(JSON.parse(fs.readFileSync(s.settings, "utf-8"))).toEqual({
        permissions: { deny: ["Read(.env)"] },
        statusLine: { padding: 2 },
        hooks: { PreToolUse: [{ matcher: "Bash", hooks: [person] }], Notification: [{ matcher: "", hooks: [person] }] },
      });
    });

    it("keeps and names a collector whose bytes aren't the shipped collector's, and still takes its status line out", async () => {
      const s = claudeCwd();
      fs.appendFileSync(s.collector, "// a person's edit\n");

      const result = await teardownWith(s.asset).teardown(claudeRig("claude-rig", s.cwd));

      expect(fs.readFileSync(s.collector, "utf-8")).toBe(`${COLLECTOR}// a person's edit\n`);
      expect(result.keptFiles).toEqual([`${s.collector}: not the shipped collector's bytes, so it was kept`]);
      expect(JSON.parse(fs.readFileSync(s.settings, "utf-8"))).toEqual({});
      expect(result.errors).toEqual([]);
    });

    it.each(["{ \"permissions\": ", "[]"])("leaves settings it can't read as a settings object (%s) byte for byte, and names them", async (text) => {
      const s = claudeCwd(text);

      const result = await teardownWith(s.asset).teardown(claudeRig("claude-rig", s.cwd));

      expect(fs.readFileSync(s.settings, "utf-8")).toBe(text);
      expect(result.keptFiles).toEqual([`${s.settings}: not a JSON settings object, so it was left as it is`]);
      expect(fs.existsSync(s.collector)).toBe(false);
      expect(result.errors).toEqual([]);
    });

    it.each(["another rig's seat", "a sibling whose stop failed"] as const)("keeps everything while %s still uses the cwd", async (consumer) => {
      const own = JSON.stringify({ permissions: { allow: ["Bash(ls:*)"] } }, null, 2);
      const s = claudeCwd(own);
      addHooks(s.settings, { Stop: [{ hooks: [{ type: "command", command: s.relay }] }] });
      const before = fs.readFileSync(s.settings, "utf-8");
      const rigId = claudeRig("claude-rig", s.cwd);
      const tmux = mockTmux();
      if (consumer === "another rig's seat") claudeRig("other-rig", s.cwd);
      else {
        const sibling = rigRepo.addNode(rigId, "survivor", { runtime: "claude-code", cwd: s.cwd });
        sessionRegistry.updateStatus(sessionRegistry.registerSession(sibling.id, "survivor@claude-rig").id, "running");
        tmux.killSession = vi.fn(async target => target === "survivor@claude-rig"
          ? { ok: false, code: "kill_failed", message: "tmux error" } : { ok: true });
      }

      await teardownWith(s.asset, tmux).teardown(rigId);

      expect(fs.readFileSync(s.settings, "utf-8")).toBe(before);
      expect(fs.readFileSync(s.collector, "utf-8")).toBe(COLLECTOR);

      if (consumer === "a sibling whose stop failed") {
        // Once that seat stops too, the next down takes OpenRig's additions back.
        tmux.killSession = vi.fn(async () => ({ ok: true }));
        await teardownWith(s.asset, tmux).teardown(rigId);
        expect(fs.readFileSync(s.settings, "utf-8")).toBe(own);
        expect(fs.existsSync(s.collector)).toBe(false);
      }
    });

    /** A Claude seat saved at one folder whose session was launched in another, as `rig up <rig> --existing --cwd` does
     *  for one run (#3347); `launchedCwd: null` is a session from before launches recorded their folder. */
    function claudeRigLaunchedIn(name: string, savedCwd: string, launchedCwd: string | null): string {
      const rig = rigRepo.createRig(name);
      const node = rigRepo.addNode(rig.id, "dev", { runtime: "claude-code", cwd: savedCwd });
      sessionRegistry.updateStatus(sessionRegistry.registerSession(node.id, `dev@${name}`, "initial", undefined,
        launchedCwd ? { launchedCwd } : undefined).id, "running");
      return rig.id;
    }

    it("cleans OpenRig's Claude files in the folder a --cwd restore launched the seat in, and in its saved folder", async () => {
      const own = JSON.stringify({ permissions: { allow: ["Bash(ls:*)"] } }, null, 2);
      const saved = claudeCwd(own), run = claudeCwd(own);
      for (const s of [saved, run]) addHooks(s.settings, { Stop: [{ hooks: [{ type: "command", command: s.relay }] }] });

      const result = await teardownWith(run.asset).teardown(claudeRigLaunchedIn("claude-rig", saved.cwd, run.cwd));

      for (const s of [saved, run]) {
        expect(fs.readFileSync(s.settings, "utf-8")).toBe(own);
        expect(fs.existsSync(s.collector)).toBe(false);
        expect(fs.existsSync(path.join(s.cwd, ".openrig"))).toBe(false);
      }
      expect(result.launchFolderUnrecorded).toBeUndefined();
      expect(result.errors).toEqual([]);
    });

    it("cleans the saved folder of a session from before launches recorded their folder, and names that seat", async () => {
      const own = JSON.stringify({ permissions: { allow: ["Bash(ls:*)"] } }, null, 2);
      const s = claudeCwd(own);
      addHooks(s.settings, { Stop: [{ hooks: [{ type: "command", command: s.relay }] }] });

      const result = await teardownWith(s.asset).teardown(claudeRigLaunchedIn("claude-rig", s.cwd, null));

      expect(fs.readFileSync(s.settings, "utf-8")).toBe(own);
      expect(fs.existsSync(s.collector)).toBe(false);
      expect(result.launchFolderUnrecorded).toEqual([`dev@claude-rig: ${s.cwd}`]);
      expect(result.errors).toEqual([]);
    });

    it.each(["another rig's seat was launched there", "a sibling launched there failed to stop"] as const)(
      "keeps a run folder's files while %s, and still cleans the saved folder", async (consumer) => {
        const own = JSON.stringify({ permissions: { allow: ["Bash(ls:*)"] } }, null, 2);
        const saved = claudeCwd(own), run = claudeCwd(own);
        addHooks(run.settings, { Stop: [{ hooks: [{ type: "command", command: run.relay }] }] });
        const before = fs.readFileSync(run.settings, "utf-8");
        const rigId = claudeRigLaunchedIn("claude-rig", saved.cwd, run.cwd);
        const tmux = mockTmux();
        if (consumer === "another rig's seat was launched there") {
          claudeRigLaunchedIn("other-rig", fs.mkdtempSync(path.join(tmpDir, "other-saved-")), run.cwd);
        } else {
          const sibling = rigRepo.addNode(rigId, "survivor", { runtime: "claude-code", cwd: fs.mkdtempSync(path.join(tmpDir, "survivor-saved-")) });
          sessionRegistry.updateStatus(sessionRegistry.registerSession(sibling.id, "survivor@claude-rig", "initial", undefined,
            { launchedCwd: run.cwd }).id, "running");
          tmux.killSession = vi.fn(async target => target === "survivor@claude-rig"
            ? { ok: false, code: "kill_failed", message: "tmux error" } : { ok: true });
        }

        await teardownWith(run.asset, tmux).teardown(rigId);

        expect(fs.readFileSync(run.settings, "utf-8")).toBe(before);
        expect(fs.readFileSync(run.collector, "utf-8")).toBe(COLLECTOR);
        expect(fs.readFileSync(saved.settings, "utf-8")).toBe(own);
        expect(fs.existsSync(saved.collector)).toBe(false);
      });

    // A launched seat's latest session can read detached while its terminal still runs (this server didn't show it). Until
    // tmux reports it absent, its saved and launched folders are its own; once absent, its stop is recorded and both go.
    it.each(["present", "absent"] as const)("a launched seat whose latest session reads detached and probes %s keeps or gives back both folders", async (state) => {
      const own = JSON.stringify({ permissions: { allow: ["Bash(ls:*)"] } }, null, 2);
      const saved = claudeCwd(own), run = claudeCwd(own);
      for (const s of [saved, run]) addHooks(s.settings, { Stop: [{ hooks: [{ type: "command", command: s.relay }] }] });
      const before = [saved, run].map((s) => fs.readFileSync(s.settings, "utf-8"));
      const rig = rigRepo.createRig("claude-rig");
      const node = rigRepo.addNode(rig.id, "dev", { runtime: "claude-code", cwd: saved.cwd });
      const session = sessionRegistry.registerSession(node.id, "dev@claude-rig", "initial", undefined, { launchedCwd: run.cwd });
      sessionRegistry.updateStatus(session.id, "detached");
      const tmux = mockTmux();
      tmux.probeSession = vi.fn(async () => ({ state }));

      await teardownWith(run.asset, tmux).teardown(rig.id);

      const stopped = (db.prepare("SELECT intentionally_stopped FROM sessions WHERE id = ?").get(session.id) as { intentionally_stopped: number }).intentionally_stopped;
      if (state === "present") {
        expect([saved, run].map((s) => fs.readFileSync(s.settings, "utf-8"))).toEqual(before);
        for (const s of [saved, run]) expect(fs.readFileSync(s.collector, "utf-8")).toBe(COLLECTOR);
        expect(stopped).toBe(0);
      } else {
        for (const s of [saved, run]) {
          expect(fs.readFileSync(s.settings, "utf-8")).toBe(own);
          expect(fs.existsSync(s.collector)).toBe(false);
        }
        expect(stopped).toBe(1);
      }
    });

    // A link below the cwd shares a file between two directories: the stopping seat's cwd A and a live seat's cwd B. Whichever
    // way the link points, the shared target stays and is named; A's own, unshared targets still go.
    it.each(["B's .claude and .openrig link to A's", "A's .claude and .openrig link to B's", "settings.local.json is hardlinked"] as const)(
      "keeps a Claude target a seat in another directory still uses when %s", async (shape) => {
        const own = JSON.stringify({ permissions: { allow: ["Bash(ls:*)"] } }, null, 2);
        const real = claudeCwd(own);
        addHooks(real.settings, { Stop: [{ hooks: [{ type: "command", command: real.relay }] }] });
        const other = fs.mkdtempSync(path.join(tmpDir, "claude-other-"));
        let a = real.cwd, b = other;
        if (shape === "A's .claude and .openrig link to B's") { a = other; b = real.cwd; }
        if (shape === "settings.local.json is hardlinked") {
          fs.mkdirSync(path.join(other, ".claude"));
          fs.linkSync(real.settings, path.join(other, ".claude", "settings.local.json"));
        } else {
          fs.symlinkSync(path.join(real.cwd, ".claude"), path.join(other, ".claude"));
          fs.symlinkSync(path.join(real.cwd, ".openrig"), path.join(other, ".openrig"));
        }
        const before = fs.readFileSync(real.settings, "utf-8");
        const rigId = claudeRig("claude-rig", a);
        claudeRig("other-rig", b);

        const result = await teardownWith(real.asset).teardown(rigId);

        expect(fs.readFileSync(real.settings, "utf-8")).toBe(before);
        const aSettings = path.join(a, ".claude", "settings.local.json");
        const aCollector = path.join(a, ".openrig", "context-collector.cjs");
        if (shape === "settings.local.json is hardlinked") {
          // A's collector isn't shared, so it still goes.
          expect(fs.existsSync(real.collector)).toBe(false);
          expect(result.keptFiles).toEqual([`${aSettings}: another seat's directory still uses it through a link, so it was kept`]);
        } else {
          expect(fs.readFileSync(real.collector, "utf-8")).toBe(COLLECTOR);
          expect(result.keptFiles).toEqual([
            `${aSettings}: another seat's directory still uses it through a link, so it was kept`,
            `${aCollector}: another seat's directory still uses it through a link, so it was kept`,
          ]);
        }
        expect(result.errors).toEqual([]);
      });
  });

  // T12: Kill failure + --delete -> blocked
  it("kill failure blocks --delete", async () => {
    const { rigId, nodeId } = seedRig();
    const tmux = mockTmux({ ok: false, code: "kill_failed", message: "tmux error" });
    const td = buildTeardown(tmux);

    const result = await td.teardown(rigId, { delete: true });

    expect(result.deleted).toBe(false);
    expect(result.errors.some((e) => e.includes("blocked"))).toBe(true);
    expect(rigRepo.getRig(rigId)).toBeTruthy();
    // Node should NOT be marked exited
    const sessions = sessionRegistry.getSessionsForRig(rigId);
    expect(sessions.some((s) => s.status === "running")).toBe(true);
  });

  it.each([false, true])("leaves a seat joined with rig attach as an external CLI claimed and running, and still stops the tmux seat (delete=%s)", async (del) => {
    const { rigId, nodeId } = seedRig();
    sessionRegistry.updateBinding(nodeId, { tmuxSession: "r01-dev" });
    const desktop = rigRepo.addNode(rigId, "desktop", { runtime: "claude-code" });
    sessionRegistry.updateBinding(desktop.id, { attachmentType: "external_cli", externalSessionName: "desktop@test-rig" });
    const claimed = sessionRegistry.registerClaimedSession(desktop.id, "desktop@test-rig");
    const tmux = mockTmux();
    tmux.probeSession = vi.fn(async (name: string) => ({ state: name === "r01-dev" ? "present" : "absent" }));

    const result = await buildTeardown(tmux).teardown(rigId, { delete: del });

    if (!del) {
      // The claim is untouched: not recorded as stopped, and its binding kept, while the tmux seat beside it is stopped.
      expect(db.prepare("SELECT status, intentionally_stopped AS stopped FROM sessions WHERE id = ?").get(claimed.id)).toEqual({ status: "running", stopped: 0 });
      expect(sessionRegistry.getBindingForNode(desktop.id)).toMatchObject({ attachmentType: "external_cli" });
      expect(sessionRegistry.getBindingForNode(nodeId)).toBeNull();
    }
    expect(tmux.probeSession).not.toHaveBeenCalledWith("desktop@test-rig");
    expect(tmux.killSession).not.toHaveBeenCalledWith("desktop@test-rig");
    expect(result).toMatchObject({ sessionsKilled: 1, errors: [], deleted: del, leftRunning: ["desktop@test-rig"] });
  });

  it("stops a seat whose stored kind is neither tmux nor external CLI, as it does today: only an external CLI seat is left running", async () => {
    const { rigId, nodeId } = seedRig();
    sessionRegistry.updateBinding(nodeId, { tmuxSession: "r01-dev" });
    db.prepare("UPDATE bindings SET attachment_type = 'herdr' WHERE node_id = ?").run(nodeId);
    const tmux = mockTmux();
    tmux.probeSession = vi.fn(async (name: string) => ({ state: name === "r01-dev" ? "present" : "absent" }));

    const result = await buildTeardown(tmux).teardown(rigId, { delete: false });

    expect(tmux.killSession).toHaveBeenCalledWith("r01-dev");
    expect(result).toMatchObject({ sessionsKilled: 1, errors: [] });
    expect(result.leftRunning).toBeUndefined();
  });

  it("names the community-harness seats whose pane it stopped, since the harness's own processes may outlive it", async () => {
    const { rigId } = seedRigWithNode({ runtime: "claude-code", cwd: "/tmp" });
    const hermes = rigRepo.addNode(rigId, "hermes", { runtime: "synth-harness" });
    const launched = sessionRegistry.registerSession(hermes.id, "hermes@test-rig");
    sessionRegistry.updateStatus(launched.id, "running");
    sessionRegistry.recordCommunityHarnessSelection(launched.id, "synth-harness");
    // A free-text runtime with a preset's name, never launched for that preset, isn't one.
    const namesake = rigRepo.addNode(rigId, "namesake", { runtime: "synth-harness" });
    sessionRegistry.updateStatus(sessionRegistry.registerSession(namesake.id, "namesake@test-rig").id, "running");

    const result = await buildTeardown().teardown(rigId);

    expect(result).toMatchObject({ sessionsKilled: 3, errors: [], paneOnly: ["hermes@test-rig"] });
  });

  // T13: Stale session (tmux gone) -> benign
  it("stale session (tmux already gone) treated as success", async () => {
    const { rigId } = seedRig();
    const tmux = mockTmux({ ok: false, code: "session_not_found" });
    const td = buildTeardown(tmux);

    const result = await td.teardown(rigId, { delete: true });

    expect(result.sessionsKilled).toBe(0);
    expect(result.deleted).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it("deletes a failed launch whose recorded session is absent without asking the guard to kill it", async () => {
    const { rigId, nodeId } = seedRig();
    sessionRegistry.updateBinding(nodeId, { tmuxSession: "r01-dev" });
    const tmux = mockTmux({ ok: false, code: "guard_target_unknown", message: "ambiguous target" });
    tmux.probeSession = vi.fn(async () => ({ state: "absent" }));

    const result = await buildTeardown(tmux).teardown(rigId, { delete: true });

    expect(result.deleted).toBe(true);
    expect(result.deleteBlocked).toBe(false);
    expect(tmux.killSession).not.toHaveBeenCalled();
    expect(rigRepo.getRig(rigId)).toBeNull();
  });

  it("deletes an archived duplicate without killing the live rig's same-name session", async () => {
    const stale = seedRig();
    sessionRegistry.updateBinding(stale.nodeId, { tmuxSession: "r01-dev" });
    rigRepo.archiveRig(stale.rigId);
    const liveRig = rigRepo.createRig("test-rig");
    const liveNode = rigRepo.addNode(liveRig.id, "dev");
    const liveSession = sessionRegistry.registerSession(liveNode.id, "r01-dev");
    sessionRegistry.updateStatus(liveSession.id, "running");
    sessionRegistry.updateBinding(liveNode.id, { tmuxSession: "r01-dev" });
    db.prepare("UPDATE nodes SET runtime = 'claude-code', cwd = ? WHERE id IN (?, ?)")
      .run(tmpDir, stale.nodeId, liveNode.id);
    const guidance = path.join(tmpDir, "CLAUDE.md");
    fs.writeFileSync(guidance, "<!-- BEGIN OpenRig MANAGED BLOCK: role -->\nlive guidance\n<!-- END OpenRig MANAGED BLOCK: role -->\n");
    const tmux = mockTmux({ ok: false, code: "guard_target_unknown", message: "owned by live rig" });
    tmux.probeSession = vi.fn(async () => ({ state: "present" }));

    const result = await buildTeardown(tmux).teardown(stale.rigId, { delete: true });

    expect(result.deleted).toBe(true);
    expect(tmux.killSession).not.toHaveBeenCalled();
    expect(rigRepo.getRig(liveRig.id)).not.toBeNull();
    expect(sessionRegistry.getSessionsForRig(liveRig.id)[0]?.status).toBe("running");
    expect(sessionRegistry.getBindingForNode(liveNode.id)?.tmuxSession).toBe("r01-dev");

    expect(fs.readFileSync(guidance, "utf-8")).toContain("live guidance");
  });

  // #3173 review round 5: the new rig_down stop event carries the shared session name, and
  // the transcript subscriber stops rotation by name alone — so an archived namesake's down
  // must not emit it, or a live seat's transcript capture silently ends.
  it("an archived namesake's down leaves the live owner's transcript rotation alone", async () => {
    const stale = seedRig();
    sessionRegistry.updateBinding(stale.nodeId, { tmuxSession: "r01-dev" });
    rigRepo.archiveRig(stale.rigId);
    const liveRig = rigRepo.createRig("test-rig");
    const liveNode = rigRepo.addNode(liveRig.id, "dev");
    const liveSession = sessionRegistry.registerSession(liveNode.id, "r01-dev");
    sessionRegistry.updateStatus(liveSession.id, "running");
    sessionRegistry.updateBinding(liveNode.id, { tmuxSession: "r01-dev" });
    const tmux = mockTmux({ ok: false, code: "guard_target_unknown", message: "owned by live rig" });
    tmux.probeSession = vi.fn(async () => ({ state: "present" }));
    (tmux as unknown as { capturePaneContent: unknown }).capturePaneContent = vi.fn(async () => "");
    wireTranscriptCaptureStops(db, eventBus);
    startTranscriptRotation(tmux, "r01-dev", path.join(tmpDir, "live-transcript.log"), { lines: 20, pollIntervalMs: 30_000 });
    expect(getActiveRotationCount()).toBe(1);
    try {
      const stoppedBefore = (db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='session.stopped'").get() as { n: number }).n;

      const result = await buildTeardown(tmux).teardown(stale.rigId, { delete: true });

      expect(result.deleted).toBe(true);
      expect(tmux.killSession).not.toHaveBeenCalled();
      // No rig_down stop event carries the shared name: the subscriber had nothing to stop.
      const stopped = db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='session.stopped' AND json_extract(payload,'$.sessionName')='r01-dev'").get() as { n: number };
      expect(stopped.n).toBe(stoppedBefore);
      // The live owner's rotation survives.
      expect(getActiveRotationCount()).toBe(1);
      // The stale row is gone with the deleted rig; the live seat's binding survives.
      expect(sessionRegistry.getBindingForNode(liveNode.id)?.tmuxSession).toBe("r01-dev");
    } finally {
      stopTranscriptRotation("r01-dev");
    }
  });

  it("keeps the rig when tmux cannot confirm whether a session is absent", async () => {
    const { rigId } = seedRig();
    const tmux = mockTmux();
    tmux.probeSession = vi.fn(async () => ({ state: "transport_unavailable", cause: "permission denied" }));

    const result = await buildTeardown(tmux).teardown(rigId, { delete: true });

    expect(result.deleteBlocked).toBe(true);
    expect(tmux.killSession).not.toHaveBeenCalled();
    expect(rigRepo.getRig(rigId)).not.toBeNull();
  });

  it.each(["/tmp/tmux-501/default", "/team/tmux/tmux-501/default"])("stops a rig after its own server reports absence on %s", async (socket) => {
    const { rigId, nodeId, sessionId } = seedRig();
    sessionRegistry.updateBinding(nodeId, { tmuxSession: "r01-dev" });
    const terminal = noServerTerminal(`Command failed: tmux has-session -t =r01-dev\nno server running on ${socket}`);
    const tmux = mockTmux();
    tmux.probeSession = terminal.probeSession;

    const result = await buildTeardown(tmux).teardown(rigId);

    expect(result.errors).toEqual([]);
    expect(result.sessionsKilled).toBe(0);
    expect(tmux.killSession).not.toHaveBeenCalled();
    expect(sessionRegistry.getBindingForNode(nodeId)).toBeNull();
    expect(sessionRegistry.getSessionsForRig(rigId).find((session) => session.id === sessionId))
      .toMatchObject({ status: "exited" });
    expect(db.prepare("SELECT intentionally_stopped FROM sessions WHERE id = ?").get(sessionId))
      .toEqual({ intentionally_stopped: 1 });
    expect(checkRunningNameGuard({ findRigsByName: (name) => rigRepo.findRigsByName(name),
      countRunningSessions: makeRunningSessionCounter(db) }, "test-rig")).toEqual({ ok: true });
    expect(terminal.commands).toEqual(["tmux has-session -t '=r01-dev:'"]);
    expect((await confirmStoppedGenerations(db, [rigId], tmux.probeSession.bind(tmux))).ok).toBe(true);
    rigRepo.archiveRig(rigId);
    expect(db.prepare("SELECT archived_at FROM rigs WHERE id = ?").get(rigId))
      .toEqual({ archived_at: expect.any(String) });
  });

  it.each([
    "error connecting to /other-caller/tmux-501/default (No such file or directory)",
    // Synthetic Connection refused shape: real tmux 3.6a prints "no server running on ..." for a stale socket.
    "error connecting to /tmp/tmux-501/default (Connection refused)",
    "error connecting to /tmp/no server running/tmux-501/default (Connection refused)",
    "error connecting to /tmp/no server running/tmux-501/default (No such file or directory)",
    "error connecting to /tmp/\nno server running on x/tmux-501/default (Permission denied)",
    "error connecting to /tmp/no session/tmux-501/default (No such file or directory)",
    "permission denied: no server running on /tmp/tmux-501/default",
  ])("retains the binding when the server probe is uncertain: %s", async (cause) => {
    const { rigId, nodeId, sessionId } = seedRig();
    sessionRegistry.updateBinding(nodeId, { tmuxSession: "r01-dev" });
    const tmux = mockTmux();
    const adapter = new TmuxAdapter(async () => { throw new Error("unexpected legacy exec"); }, undefined, async () => {
      throw Object.assign(new Error(`Command failed: /fixture/tmux has-session -t =r01-dev\n${cause}`), { execStderr: cause });
    });
    tmux.probeSession = vi.fn((name) => adapter.probeSession(name));

    const result = await buildTeardown(tmux).teardown(rigId, { delete: true });

    expect(result).toMatchObject({ deleted: false, deleteBlocked: true, sessionsKilled: 0 });
    expect(tmux.killSession).not.toHaveBeenCalled();
    expect(rigRepo.getRig(rigId)).not.toBeNull();
    expect(sessionRegistry.getBindingForNode(nodeId)?.tmuxSession).toBe("r01-dev");
    expect(sessionRegistry.getSessionsForRig(rigId).find((session) => session.id === sessionId)?.status).toBe("running");
    sessionRegistry.updateStatus(sessionId, "detached");
    expect((await confirmStoppedGenerations(db, [rigId], tmux.probeSession.bind(tmux))).ok).toBe(false);
  });

  it("retains the binding if the tmux server vanishes between probe and kill", async () => {
    const { rigId, nodeId, sessionId } = seedRig();
    sessionRegistry.updateBinding(nodeId, { tmuxSession: "r01-dev" });
    const tmux = mockTmux({ ok: false, code: "session_not_found", message: "no server running on /tmp/tmux-501/default" });
    tmux.probeSession = vi.fn(async () => ({ state: "present" }));

    const result = await buildTeardown(tmux).teardown(rigId, { delete: true });

    expect(result).toMatchObject({ deleted: false, deleteBlocked: true, sessionsKilled: 0 });
    expect(rigRepo.getRig(rigId)).not.toBeNull();
    expect(sessionRegistry.getBindingForNode(nodeId)?.tmuxSession).toBe("r01-dev");
    expect(sessionRegistry.getSessionsForRig(rigId).find((session) => session.id === sessionId)?.status).toBe("running");
  });

  it("preserves guidance shared with a live rig under a different name", async () => {
    const stale = seedRig();
    sessionRegistry.updateStatus(stale.sessionId, "exited");
    rigRepo.archiveRig(stale.rigId);
    const live = rigRepo.createRig("other-name");
    const liveNode = rigRepo.addNode(live.id, "dev");
    db.prepare("UPDATE nodes SET runtime = 'claude-code', cwd = ? WHERE id IN (?, ?)")
      .run(tmpDir, stale.nodeId, liveNode.id);
    const guidance = path.join(tmpDir, "CLAUDE.md");
    fs.writeFileSync(guidance, "<!-- BEGIN OpenRig MANAGED BLOCK: role -->\nlive guidance\n<!-- END OpenRig MANAGED BLOCK: role -->\n");

    const result = await buildTeardown().teardown(stale.rigId, { delete: true });

    expect(result.deleted).toBe(true);
    expect(fs.readFileSync(guidance, "utf-8")).toContain("live guidance");
  });

  it.each([
    ["claude-code", "CLAUDE.md"],
    ["claude-code", "CLAUDE.local.md"],
    ["codex", "AGENTS.md"],
  ])("preserves %s guidance shared through a symlinked working directory (%s)", async (runtime, fileName) => {
    const realCwd = path.join(tmpDir, "real-workspace");
    const aliasCwd = path.join(tmpDir, "alias-workspace");
    fs.mkdirSync(realCwd);
    fs.symlinkSync(realCwd, aliasCwd, process.platform === "win32" ? "junction" : "dir");
    const stale = seedRigWithNode({ runtime, cwd: aliasCwd, sessionStatus: "exited" });
    rigRepo.archiveRig(stale.rigId);
    const live = rigRepo.createRig("live-name");
    rigRepo.addNode(live.id, "dev", { runtime, cwd: realCwd });
    if (fileName === "CLAUDE.local.md") {
      rigRepo.setRigClaudeManagedBlockFile(stale.rigId, fileName);
      rigRepo.setRigClaudeManagedBlockFile(live.id, fileName);
    }
    const guidance = path.join(realCwd, fileName);
    fs.writeFileSync(guidance, "<!-- BEGIN OpenRig MANAGED BLOCK: role -->\nlive guidance\n<!-- END OpenRig MANAGED BLOCK: role -->\n");

    const result = await buildTeardown().teardown(stale.rigId, { delete: true });

    expect(result.deleted).toBe(true);
    expect(fs.readFileSync(guidance, "utf-8")).toContain("live guidance");
  });

  it.each([
    ["claude-code", "CLAUDE.md"],
    ["claude-code", "CLAUDE.local.md"],
    ["codex", "AGENTS.md"],
  ])("preserves %s guidance created while teardown probes tmux (%s)", async (runtime, fileName) => {
    const stale = seedRigWithNode({ runtime, cwd: tmpDir });
    rigRepo.archiveRig(stale.rigId);
    const live = rigRepo.createRig("live-name");
    rigRepo.addNode(live.id, "dev", { runtime, cwd: tmpDir });
    if (fileName === "CLAUDE.local.md") {
      rigRepo.setRigClaudeManagedBlockFile(stale.rigId, fileName);
      rigRepo.setRigClaudeManagedBlockFile(live.id, fileName);
    }
    const guidance = path.join(tmpDir, fileName);
    expect(fs.existsSync(guidance)).toBe(false);
    let probeEntered!: () => void;
    let resumeProbe!: () => void;
    const entered = new Promise<void>((resolve) => { probeEntered = resolve; });
    const resume = new Promise<void>((resolve) => { resumeProbe = resolve; });
    const tmux = mockTmux();
    tmux.probeSession = vi.fn(async () => {
      probeEntered();
      await resume;
      return { state: "absent" } as const;
    });

    const teardown = buildTeardown(tmux).teardown(stale.rigId, { delete: true });
    await entered;
    fs.writeFileSync(guidance, "<!-- BEGIN OpenRig MANAGED BLOCK: role -->\nlive guidance\n<!-- END OpenRig MANAGED BLOCK: role -->\n");
    resumeProbe();
    const result = await teardown;

    expect(result.deleted).toBe(true);
    expect(tmux.killSession).not.toHaveBeenCalled();
    expect(fs.readFileSync(guidance, "utf-8")).toContain("live guidance");
  });

  it("preserves guidance shared through a case alias on a case-insensitive volume", async () => {
    const realCwd = path.join(tmpDir, "Workspace");
    const caseAlias = path.join(tmpDir, "workspace");
    fs.mkdirSync(realCwd);
    // This alias exists only on a case-insensitive test volume.
    if (!fs.existsSync(caseAlias)) return;
    const stale = seedRigWithNode({ runtime: "codex", cwd: caseAlias, sessionStatus: "exited" });
    rigRepo.archiveRig(stale.rigId);
    const live = rigRepo.createRig("live-name");
    rigRepo.addNode(live.id, "dev", { runtime: "codex", cwd: realCwd });
    const guidance = path.join(realCwd, "AGENTS.md");
    fs.writeFileSync(guidance, "<!-- BEGIN OpenRig MANAGED BLOCK: role -->\nlive guidance\n<!-- END OpenRig MANAGED BLOCK: role -->\n");

    const result = await buildTeardown().teardown(stale.rigId, { delete: true });

    expect(result.deleted).toBe(true);
    expect(fs.readFileSync(guidance, "utf-8")).toContain("live guidance");
  });

  it("removes stale guidance when a same-name rig uses a different path", async () => {
    const stale = seedRig();
    sessionRegistry.updateStatus(stale.sessionId, "exited");
    rigRepo.archiveRig(stale.rigId);
    const live = rigRepo.createRig("test-rig");
    const liveNode = rigRepo.addNode(live.id, "dev");
    db.prepare("UPDATE nodes SET runtime = 'claude-code', cwd = ? WHERE id = ?")
      .run(tmpDir, stale.nodeId);
    db.prepare("UPDATE nodes SET runtime = 'claude-code', cwd = ? WHERE id = ?")
      .run(path.join(tmpDir, "other"), liveNode.id);
    const guidance = path.join(tmpDir, "CLAUDE.md");
    fs.writeFileSync(guidance, "<!-- BEGIN OpenRig MANAGED BLOCK: role -->\nstale guidance\n<!-- END OpenRig MANAGED BLOCK: role -->\n");

    const result = await buildTeardown().teardown(stale.rigId, { delete: true });

    expect(result.deleted).toBe(true);
    expect(fs.existsSync(guidance)).toBe(false);
  });

  it("removes only OpenRig-managed blocks and preserves user + third-party content", async () => {
    const cwd = path.join(tmpDir, "claude-project");
    fs.mkdirSync(cwd, { recursive: true });
    const claudeMd = path.join(cwd, "CLAUDE.md");
    fs.writeFileSync(claudeMd, [
      "# User intro",
      "<!-- BEGIN OpenRig MANAGED BLOCK: role -->",
      "managed role",
      "<!-- END OpenRig MANAGED BLOCK: role -->",
      "<!-- BEGIN THIRD PARTY BLOCK -->",
      "third party",
      "<!-- END THIRD PARTY BLOCK -->",
      "tail",
    ].join("\n\n"));
    const { rigId } = seedRigWithNode({ runtime: "claude-code", cwd });
    const td = buildTeardown();

    await td.teardown(rigId);

    const content = fs.readFileSync(claudeMd, "utf-8");
    expect(content).toContain("# User intro");
    expect(content).toContain("third party");
    expect(content).toContain("tail");
    expect(content).not.toContain("BEGIN OpenRig MANAGED BLOCK");
  });

  it("deletes guidance file if only OpenRig-managed content remains after teardown", async () => {
    const cwd = path.join(tmpDir, "codex-project");
    fs.mkdirSync(cwd, { recursive: true });
    const agentsMd = path.join(cwd, "AGENTS.md");
    fs.writeFileSync(agentsMd, [
      "<!-- BEGIN OpenRig MANAGED BLOCK: role -->",
      "managed role",
      "<!-- END OpenRig MANAGED BLOCK: role -->",
    ].join("\n"));
    const { rigId } = seedRigWithNode({ runtime: "codex", cwd, sessionStatus: "exited" });
    const td = buildTeardown();

    const result = await td.teardown(rigId);

    expect(result.alreadyStopped).toBe(true);
    expect(fs.existsSync(agentsMd)).toBe(false);
  });

  // T14: Per-node cleanup is atomic (status + binding together)
  it("per-node cleanup updates status and clears binding atomically", async () => {
    const { rigId, nodeId, sessionId } = seedRig();
    sessionRegistry.updateBinding(nodeId, { tmuxSession: "r01-dev" });
    const td = buildTeardown();

    await td.teardown(rigId);

    // Both should be updated (transaction succeeded)
    const sessions = sessionRegistry.getSessionsForRig(rigId);
    expect(sessions.find((s) => s.id === sessionId)?.status).toBe("exited");
    expect(sessionRegistry.getBindingForNode(nodeId)).toBeNull();
  });

  // T15: --delete event sabotage -> rig not deleted
  it("rig.deleted event failure prevents rig deletion", async () => {
    const { rigId } = seedRig();
    const td = buildTeardown();

    // Sabotage event persistence
    const origPersist = eventBus.persistWithinTransaction.bind(eventBus);
    eventBus.persistWithinTransaction = (event) => {
      if (event.type === "rig.deleted") throw new Error("event persist failed");
      return origPersist(event);
    };

    // Teardown + delete should fail on the event
    const result = await td.teardown(rigId, { delete: true });

    // Sessions killed but rig NOT deleted (atomic delete + event rolled back)
    expect(result.sessionsKilled).toBe(1);
    expect(result.deleted).toBe(false);
    expect(rigRepo.getRig(rigId)).toBeTruthy();
    expect(result.errors.some((e) => e.includes("event persist failed") || e.includes("deletion"))).toBe(true);

    eventBus.persistWithinTransaction = origPersist;
  });
});

// rig down stops only the seat's own terminal. On the production path (the guard installed, the server chosen by execution
// args, every write as argv), a session is stopped only when it carries the seat's OpenRig marker, and each effect runs
// only on the server and session id it was read from. Each case runs on its own private tmux server.
describe.skipIf(process.platform === "win32")("rig down leaves a terminal it can't show to be the seat's", () => {
  const NAME = "dev-impl@owned";
  const exec = promisify(execFile);

  async function harness(hook?: (argv: string[], tmux: (...a: string[]) => Promise<string>) => Promise<void>,
    shell: (command: string) => Promise<string> = async () => { throw new Error("unexpected shell execution"); }) {
    // Short socket path for macOS sockaddr_un, no inherited server, no config.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "rd-"));
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, TMUX_TMPDIR: home, SHELL: "/bin/sh" };
    const tmux = async (...args: string[]) => (await exec("tmux", ["-L", "own", "-f", "/dev/null", ...args], { env, timeout: 5000 })).stdout.trim();
    const adapter = new TmuxAdapter(shell, undefined, async (argv) => {
      const out = (await exec(argv[0]!, argv.slice(1), { env, timeout: 5000 })).stdout;
      await hook?.(argv, tmux);
      return out;
    }, ["-L", "own", "-f", "/dev/null"]);
    const db = createAllMigrationsTestDb();
    const rigRepo = new RigRepository(db), sessionRegistry = new SessionRegistry(db), eventBus = new EventBus(db);
    const guard = new SeatDeliveryGuard(db, (target) => resolveGuardTarget(db, target));
    guard.recoverActivation();
    adapter.deliveryGuard = guard;
    const rig = rigRepo.createRig("owned");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code", cwd: home });
    const bind = async () => {
      const pane = (await tmux("list-panes", "-t", `=${NAME}:`, "-F", "#{pane_id}")).split("\n")[0]!;
      const session = sessionRegistry.registerSession(node.id, NAME);
      sessionRegistry.updateStatus(session.id, "running");
      sessionRegistry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: NAME, tmuxPane: pane });
      return session;
    };
    // A session OpenRig didn't launch: one joined with rig attach --self, or adopted (origin claimed).
    const claim = async () => {
      const pane = (await tmux("list-panes", "-t", `=${NAME}:`, "-F", "#{pane_id}")).split("\n")[0]!;
      sessionRegistry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: NAME, tmuxPane: pane });
      return sessionRegistry.registerClaimedSession(node.id, NAME);
    };
    // rig unclaim's own path, as the daemon wires it for down.
    const lifecycle = new RigLifecycleService({ db, rigRepo, sessionRegistry, discoveryRepo: new DiscoveryRepository(db), eventBus,
      queueRepo: new QueueRepository(db, eventBus, { validateRig: () => true }), tmuxAdapter: adapter });
    const releaseClaimedSession = async (sessionId: string) => {
      const released = await lifecycle.unclaimSession(sessionId);
      return released.ok ? { ok: true as const } : { ok: false as const, error: released.error };
    };
    const teardown = (opts: { delete?: boolean } = {}) => new RigTeardownOrchestrator({ db, rigRepo, sessionRegistry, eventBus,
      tmuxAdapter: adapter, snapshotCapture: mockSnapshotCapture(db), releaseClaimedSession }).teardown(rig.id, { snapshot: false, ...opts });
    const alive = (name: string) => tmux("has-session", "-t", `=${name}`).then(() => true, () => false);
    const close = async () => { await tmux("kill-server").catch(() => {}); db.close(); fs.rmSync(home, { recursive: true, force: true }); };
    return { tmux, home, node, bind, claim, teardown, alive, close, sessionRegistry, db, adapter };
  }

  // What's left after a refusal: the session row still running and its binding intact, so nothing reads as stopped.
  function expectLeftRunning(h: Awaited<ReturnType<typeof harness>>, sessionId: string, result: { sessionsKilled: number; errors: string[] }, reason: RegExp) {
    expect(result.sessionsKilled).toBe(0);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(new RegExp(`^Kill failed for session '${NAME}': '${NAME}' was left running: its tmux session \\$\\d+ ${reason.source}`));
    expect(h.sessionRegistry.getBindingForNode(h.node.id)?.tmuxSession).toBe(NAME);
    expect(h.db.prepare("SELECT status FROM sessions WHERE id=?").get(sessionId)).toEqual({ status: "running" });
  }

  it("the seat's own session, marked with its node, is stopped as before", async () => {
    const h = await harness();
    try {
      await h.tmux("new-session", "-d", "-s", "keepalive", "sleep 300");
      await h.tmux("new-session", "-d", "-s", NAME, "-e", `OPENRIG_NODE_ID=${h.node.id}`, "sleep 300");
      await h.bind();
      expect(await h.teardown()).toMatchObject({ sessionsKilled: 1, errors: [] });
      expect(await h.alive(NAME)).toBe(false);
      expect(await h.alive("keepalive")).toBe(true);
      expect(h.sessionRegistry.getBindingForNode(h.node.id)).toBeNull();
    } finally { await h.close(); }
  });

  it("after the tmux server is replaced, another terminal with the seat's name and its old ids survives", async () => {
    const h = await harness();
    try {
      await h.tmux("new-session", "-d", "-s", NAME, "-e", `OPENRIG_NODE_ID=${h.node.id}`, "sleep 300");
      const session = await h.bind();
      expect(h.sessionRegistry.getBindingForNode(h.node.id)?.tmuxPane).toBe("%0");
      await h.tmux("kill-server");
      await h.tmux("new-session", "-d", "-s", NAME, "sleep 301");
      expect(await h.tmux("list-panes", "-t", `=${NAME}:`, "-F", "#{session_id} #{pane_id}")).toBe("$0 %0");
      expectLeftRunning(h, session.id, await h.teardown(), /doesn't carry this seat's OpenRig marker \(OPENRIG_NODE_ID\)/);
      expect(await h.alive(NAME)).toBe(true);
    } finally { await h.close(); }
  });

  it("a session with the seat's name but no marker (adopted, bound or older) is left running, not stopped", async () => {
    const h = await harness();
    // The daemon is on its own server here, so the manual path must name it: a plain `tmux` reaches another server.
    setDaemonTmuxServer(["-L", "own"]);
    try {
      await h.tmux("new-session", "-d", "-s", NAME, "sleep 300");
      const session = await h.bind();
      const result = await h.teardown();
      expectLeftRunning(h, session.id, result, /doesn't carry this seat's OpenRig marker \(OPENRIG_NODE_ID\)/);
      expect(result.errors[0]).toContain(`If it is this seat's, look first with \`tmux -L own attach -t '=${NAME}:'\`, `
        + `then stop it with \`tmux -L own kill-session -t '=${NAME}:'\` and run the command again.`);
      expect(await h.alive(NAME)).toBe(true);
    } finally { setDaemonTmuxServer([]); await h.close(); }
  });

  it("a session marked with another seat's node is left running", async () => {
    const h = await harness();
    try {
      await h.tmux("new-session", "-d", "-s", NAME, "-e", "OPENRIG_NODE_ID=another-node", "sleep 300");
      const session = await h.bind();
      expectLeftRunning(h, session.id, await h.teardown(), /carries another seat's OpenRig marker \(OPENRIG_NODE_ID=another-node\)/);
      expect(await h.alive(NAME)).toBe(true);
    } finally { await h.close(); }
  });

  it("on the same server, a replacement with the seat's name (a different pane) survives", async () => {
    const h = await harness();
    try {
      // The keepalive comes first, so the server stays the same one throughout.
      await h.tmux("new-session", "-d", "-s", "keepalive", "sleep 300");
      await h.tmux("new-session", "-d", "-s", NAME, "-e", `OPENRIG_NODE_ID=${h.node.id}`, "sleep 300");
      const session = await h.bind();
      await h.tmux("kill-session", "-t", `=${NAME}`);
      await h.tmux("new-session", "-d", "-s", NAME, "sleep 301");
      const result = await h.teardown();
      expect(result).toMatchObject({ sessionsKilled: 0 });
      expect(result.errors[0]).toMatch(/Managed pane identity unavailable or changed; no input written/);
      expect(await h.alive(NAME)).toBe(true);
      expect(h.db.prepare("SELECT status FROM sessions WHERE id=?").get(session.id)).toEqual({ status: "running" });
    } finally { await h.close(); }
  });

  // A session OpenRig didn't launch (joined with rig attach --self, adopted, bound or reconciled) is its owner's: down
  // releases the seat as rig unclaim does, says so, and never ends the session.
  it("a claimed session without the seat's marker is released, not stopped, and keeps running", async () => {
    const h = await harness();
    try {
      await h.tmux("new-session", "-d", "-s", NAME, "sleep 300");
      const session = await h.claim();
      const result = await h.teardown();
      expect(result).toMatchObject({ sessionsKilled: 0, errors: [], released: [NAME] });
      expect(await h.alive(NAME)).toBe(true);
      expect(h.sessionRegistry.getBindingForNode(h.node.id)).toBeNull();
      expect(h.db.prepare("SELECT status FROM sessions WHERE id=?").get(session.id)).toEqual({ status: "detached" });
    } finally { await h.close(); }
  });

  // Whatever marker it carries (an earlier claim's, or one a best-effort removal left), a claimed session isn't stopped.
  it("a claimed session that carries the seat's marker is released too, and keeps running", async () => {
    const h = await harness();
    try {
      await h.tmux("new-session", "-d", "-s", "keepalive", "sleep 300");
      await h.tmux("new-session", "-d", "-s", NAME, "-e", `OPENRIG_NODE_ID=${h.node.id}`, "sleep 300");
      await h.claim();
      const result = await h.teardown();
      expect(result).toMatchObject({ sessionsKilled: 0, errors: [], released: [NAME] });
      expect(await h.alive(NAME)).toBe(true);
    } finally { await h.close(); }
  });

  // A released session is still its owner's: a later down, or down --delete, counts its cwd as in use and leaves the
  // seat's guidance and OpenRig's Claude hooks there alone, until tmux reports the session gone.
  it.each([["still running", true], ["gone", false]] as const)(
    "a later down --delete keeps a released seat's files while its session is %s", async (_label, running) => {
      const h = await harness();
      try {
        const guidance = path.join(h.home, "CLAUDE.md");
        const managed = "Operator notes\n<!-- BEGIN OpenRig MANAGED BLOCK: role -->\nworking guidance\n<!-- END OpenRig MANAGED BLOCK: role -->\n";
        fs.writeFileSync(guidance, managed);
        const relay = claudeActivityRelayPath(path.join(h.home, "state"));
        const settings = path.join(h.home, ".claude", "settings.local.json");
        const hooks = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: `${shellQuote(process.execPath)} ${shellQuote(relay)}` }] }] } }, null, 2);
        fs.mkdirSync(path.dirname(settings), { recursive: true });
        fs.writeFileSync(settings, hooks);
        await h.tmux("new-session", "-d", "-s", "keepalive", "sleep 300");
        await h.tmux("new-session", "-d", "-s", NAME, "sleep 300");
        await h.claim();
        expect(await h.teardown()).toMatchObject({ sessionsKilled: 0, errors: [], released: [NAME] });
        expect(fs.readFileSync(guidance, "utf-8")).toBe(managed);
        expect(fs.readFileSync(settings, "utf-8")).toBe(hooks);

        if (!running) await h.tmux("kill-session", "-t", `=${NAME}`);
        expect(await h.teardown({ delete: true })).toMatchObject({ alreadyStopped: true, deleted: true });
        expect(await h.alive(NAME)).toBe(running);
        if (running) {
          expect(fs.readFileSync(guidance, "utf-8")).toBe(managed);
          expect(fs.readFileSync(settings, "utf-8")).toBe(hooks);
        } else {
          expect(fs.readFileSync(guidance, "utf-8")).toBe("Operator notes\n");
          expect(fs.readFileSync(settings, "utf-8")).not.toContain(relay);
        }
      } finally { await h.close(); }
    });

  // An earlier released session stays its owner's after the seat binds or launches another: once that one ends or is
  // stopped, down still keeps the shared cwd's files while the released session runs, and drops them when tmux reports
  // it gone, recording its stop without touching the row's status.
  it.each([
    ["another claimed session that has ended", "claimed", true], ["another claimed session that has ended", "claimed", false],
    ["a launched session it stops", "launched", true], ["a launched session it stops", "launched", false],
  ] as const)("after %s (%s successor), down keeps an earlier released seat's files while it runs: %s", async (_label, successor, running) => {
    const h = await harness();
    try {
      const guidance = path.join(h.home, "CLAUDE.md");
      const managed = "Operator notes\n<!-- BEGIN OpenRig MANAGED BLOCK: role -->\nworking guidance\n<!-- END OpenRig MANAGED BLOCK: role -->\n";
      fs.writeFileSync(guidance, managed);
      await h.tmux("new-session", "-d", "-s", "keepalive", "sleep 300");
      await h.tmux("new-session", "-d", "-s", "person-a", "sleep 300");
      const paneA = (await h.tmux("list-panes", "-t", "=person-a:", "-F", "#{pane_id}")).split("\n")[0]!;
      h.sessionRegistry.updateBinding(h.node.id, { attachmentType: "tmux", tmuxSession: "person-a", tmuxPane: paneA });
      const a = h.sessionRegistry.registerClaimedSession(h.node.id, "person-a");
      expect(await h.teardown()).toMatchObject({ released: ["person-a"], errors: [] });

      if (successor === "claimed") {
        await h.tmux("new-session", "-d", "-s", NAME, "sleep 300");
        await h.claim();
        await h.tmux("kill-session", "-t", `=${NAME}`);
      } else {
        await h.tmux("new-session", "-d", "-s", NAME, "-e", `OPENRIG_NODE_ID=${h.node.id}`, "sleep 300");
        await h.bind();
      }
      if (!running) await h.tmux("kill-session", "-t", "=person-a");
      expect(await h.teardown()).toMatchObject({ sessionsKilled: successor === "launched" ? 1 : 0, errors: [] });

      expect(await h.alive(NAME)).toBe(false);
      expect(await h.alive("person-a")).toBe(running);
      expect(fs.readFileSync(guidance, "utf-8")).toBe(running ? managed : "Operator notes\n");
      expect(h.db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id=?").get(a.id))
        .toEqual({ status: "detached", intentionally_stopped: running ? 0 : 1 });
    } finally { await h.close(); }
  });

  it("a server replaced between reading the seat's marker and stopping it leaves the new terminal alone", async () => {
    let replaced = false;
    let markerReads = 0;
    const h = await harness(async (argv, tmux) => {
      // Just after the stop's own marker read (by the session's immutable id) on the seat's server, that server is replaced,
      // and another terminal takes the name and the old ids. (#3901's exit step reads the same marker, by the same id,
      // first: that is the next test's window.)
      if (replaced || !argv.includes("show-environment") || !argv.some((arg) => /^\$\d+$/.test(arg)) || ++markerReads < 2) return;
      replaced = true;
      await tmux("kill-server");
      await tmux("new-session", "-d", "-s", NAME, "sleep 301");
    });
    try {
      await h.tmux("new-session", "-d", "-s", NAME, "-e", `OPENRIG_NODE_ID=${h.node.id}`, "sleep 300");
      const session = await h.bind();
      const result = await h.teardown();
      expect(replaced).toBe(true);
      expect(result.sessionsKilled).toBe(0);
      expect(result.errors).toEqual([`Kill failed for session '${NAME}': $0 is no longer that session on the tmux server it was read from `
        + "(the server may have been replaced); nothing was detached or killed."]);
      expect(await h.tmux("list-panes", "-t", `=${NAME}:`, "-F", "#{session_id} #{pane_id}")).toBe("$0 %0");
      expect(h.db.prepare("SELECT status FROM sessions WHERE id=?").get(session.id)).toEqual({ status: "running" });
    } finally { await h.close(); }
  });

  // #3901 (X-F4): the agent's own exit reads the seat's terminal before the stop does. A server replaced just after that
  // first marker read, by another terminal with the seat's name and the old ids running an agent the exit would recognise,
  // gets nothing from it: no signal and no keys, and its agent keeps running.
  it("a server replaced just after the agent exit's first marker read leaves the new terminal's agent alone", async () => {
    const signalled: string[] = [];
    let replaced = false;
    let agent = "";
    async function waitForAgent(): Promise<void> {
      const pane = await h.tmux("display-message", "-p", "-t", `=${NAME}:`, "#{pane_id}");
      const deadline = Date.now() + 5_000;
      while (!await verifyClaudePaneRuntime({ target: pane, tmux: h.adapter })) {
        if (Date.now() >= deadline) throw new Error("Fixture agent was not recognised");
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
    const h = await harness(async (argv, tmux) => {
      if (replaced || !argv.includes("show-environment")) return;
      replaced = true;
      await tmux("kill-server");
      await tmux("new-session", "-d", "-s", NAME, `exec ${shellQuote(agent)} -e ${shellQuote("process.title='claude'; setTimeout(() => {}, 301000)")}`);
      // Establish the runtime the exit path should recognise before it refuses the changed terminal.
      await waitForAgent();
    }, async (command) => {
      signalled.push(command);
      return (await exec("/bin/sh", ["-c", command], { timeout: 5000 })).stdout;
    });
    try {
      // A foreground executable named claude. Use this Node, since a multicall sleep (e.g. uutils) rejects a renamed argv[0].
      agent = path.join(h.home, "claude");
      fs.copyFileSync(fs.realpathSync(process.execPath), agent);
      fs.chmodSync(agent, 0o755);
      await h.tmux("new-session", "-d", "-s", NAME, "-e", `OPENRIG_NODE_ID=${h.node.id}`, `${shellQuote(agent)} -e ${shellQuote("process.title='claude'; setTimeout(() => {}, 300000)")}`);
      await h.bind();
      await waitForAgent();
      const result = await h.teardown();
      expect(replaced).toBe(true);
      expect(signalled).toEqual([]);
      expect(result.runtimeExits).toEqual([{ session: NAME, path: "unverified", detail: expect.stringMatching(/no longer in the tmux session and server it was first read in/) }]);
      // The new terminal and its agent are still there; the stop left it running too (it doesn't carry the seat's marker).
      expect(await h.tmux("list-panes", "-t", `=${NAME}:`, "-F", "#{pane_dead} #{pane_current_command}")).toBe("0 claude");
      expect(result.sessionsKilled).toBe(0);
    } finally { await h.close(); }
  });
});

// rig down under typing protection, on a real tmux server with the real adapter, delivery guard, teardown and process
// table. The seat's agent is this Node, renamed claude or codex, running the editable input fixture under the pane's
// shell. It leaves as its runtime does (Claude Code on TERM, its last frame left above the cursor; Codex on a submitted
// /exit, clearing its screen), and the shell then shows its prompt, which doesn't read as an input box.
describe.skipIf(process.platform === "win32")("rig down under typing protection", () => {
  const NAME = "worker@my-team";
  const exec = promisify(execFile);
  const composer = new URL("./fixtures/draft-composer.mjs", import.meta.url).href;
  const unstyled = (screen: string) => screen.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  let bin = "";

  beforeAll(() => {
    bin = fs.mkdtempSync(path.join(os.tmpdir(), "qo-bin-"));
    for (const name of ["claude", "codex"]) {
      fs.copyFileSync(fs.realpathSync(process.execPath), path.join(bin, name));
      fs.chmodSync(path.join(bin, name), 0o755);
    }
    // The fixture's own arguments follow its URL. Claude Code leaves on TERM (unless its seat says QO_ON_TERM=stay); Codex
    // on a submitted /exit.
    fs.writeFileSync(path.join(bin, "agent.mjs"), [
      "const fixture = process.argv.splice(2, 1)[0];",
      "const runtime = process.argv[2];",
      // Node 24.24 can report MainThread in Linux /proc even when the executable was copied under the seat's name.
      "process.title = runtime;",
      "const leave = () => { process.stdout.write(runtime === 'codex' ? '\\x1b[?2004l\\x1b[2J\\x1b[H' : '\\x1b[?2004l\\x1b[999;1H'); process.exit(0); };",
      "process.on('SIGTERM', process.env.QO_ON_TERM === 'stay' ? () => {} : leave);",
      "let typed = '';",
      "process.stdin.on('data', (data) => { for (const char of data.toString('utf8')) {",
      "  if (char !== '\\r') typed += char; else if (typed === '/exit') leave(); else typed = ''; } });",
      "await import(fixture);",
    ].join("\n"));
  });
  afterAll(() => { if (bin) fs.rmSync(bin, { recursive: true, force: true }); });

  /** `none`: a Claude Code seat whose agent had already left, so only its shell runs. `staysOnTerm`: its agent stays up on
   *  TERM. `onWait`: runs at each of the exit step's waits for the agent to end. */
  async function harness(runtime: "claude-code" | "codex" | "none", level: string,
    opts: { listProcesses?: NativeProcessLister; timeoutMs?: number; onShell?: (command: string) => void; staysOnTerm?: boolean; onWait?: () => Promise<void> } = {}) {
    // Short socket path for macOS sockaddr_un, no inherited server, no config.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "qo-"));
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, TMUX_TMPDIR: home, SHELL: "/bin/sh" };
    const server = ["-L", "qo", "-f", "/dev/null"];
    const tmux = async (...args: string[]) => (await exec("tmux", [...server, ...args], { env, timeout: 5000 })).stdout.trim();
    const signalled: string[] = [];
    // Each screen the guard read; the last one before the close is the one the close was checked on.
    const screens: string[] = [];
    const adapter = new TmuxAdapter(async (command) => {
      signalled.push(command);
      opts.onShell?.(command);
      return (await exec("/bin/sh", ["-c", command], { timeout: 5000 })).stdout;
    }, undefined, async (argv) => {
      const out = (await exec(argv[0]!, argv.slice(1), { env, timeout: 5000 })).stdout;
      if (argv.includes("capture-pane")) screens.push(unstyled(out));
      return out;
    }, server);
    const db = createAllMigrationsTestDb();
    const rigRepo = new RigRepository(db), sessionRegistry = new SessionRegistry(db), eventBus = new EventBus(db);
    const guard = new SeatDeliveryGuard(db, (target) => resolveGuardTarget(db, target));
    guard.recoverActivation();
    adapter.deliveryGuard = guard;
    const rig = rigRepo.createRig("my-team");
    const node = rigRepo.addNode(rig.id, "worker", { runtime: runtime === "none" ? "claude-code" : runtime, cwd: home });
    const stateFile = path.join(home, "input.json");
    // The agent runs under the pane's shell, which stays at its prompt once the agent has gone.
    const agent = runtime === "none" ? "" : [path.join(bin, runtime === "codex" ? "codex" : "claude"), path.join(bin, "agent.mjs"), composer,
      runtime === "codex" ? "codex" : "claude", stateFile].map(shellQuote).join(" ") + "; ";
    // The shell's prompt is set on the shell itself, because /bin/sh's own differs by platform (dash shows `$ `, macOS's bash 3.2
    // `sh-3.2$ `), and a PS1 in the session's environment doesn't reach it: tmux starts this command with `sh -c`, and bash unsets
    // PS1 in a shell that isn't interactive. An empty HISTFILE keeps bash from writing its history into `home` when
    // kill-server hangs it up, which would race the rmSync in close().
    await tmux("new-session", "-d", "-s", NAME, "-e", `OPENRIG_NODE_ID=${node.id}`, ...(opts.staysOnTerm ? ["-e", "QO_ON_TERM=stay"] : []), `${agent}exec env 'PS1=$ ' HISTFILE= /bin/sh -i`);
    const pane = (await tmux("list-panes", "-t", `=${NAME}:`, "-F", "#{pane_id}")).split("\n")[0]!;
    const session = sessionRegistry.registerSession(node.id, NAME);
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: NAME, tmuxPane: pane });
    if (runtime === "none") {
      await vi.waitFor(async () => expect(unstyled(await tmux("capture-pane", "-p", "-t", pane))).toMatch(/\$\s*$/), { timeout: 5000, interval: 25 });
    } else {
      await vi.waitFor(async () => expect(inspectComposerInput(await adapter.captureComposerSnapshot(pane)).state).toBe("empty"), { timeout: 5000, interval: 25 });
    }
    await guard.set(node.id, { mode: level }, "person@test", "a person types in this seat");
    screens.length = 0;
    const state = () => JSON.parse(fs.readFileSync(stateFile, "utf8")) as { input: string; submissions: string[] };
    const teardown = () => new RigTeardownOrchestrator({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: adapter,
      snapshotCapture: mockSnapshotCapture(db), ...(opts.listProcesses ? { listProcesses: opts.listProcesses } : {}),
      runtimeExitTiming: { pollMs: 20, timeoutMs: opts.timeoutMs ?? 3000, sleep: async (ms: number) => { await opts.onWait?.(); await new Promise<void>((resolve) => setTimeout(resolve, ms)); } },
    }).teardown(rig.id, { snapshot: false });
    const alive = () => tmux("has-session", "-t", `=${NAME}`).then(() => true, () => false);
    // The agent is still under the pane's shell (tmux names the shell as the pane's command while `sh -c` waits on it).
    const running = async () => {
      const panePid = Number(await tmux("display-message", "-p", "-t", pane, "#{pane_pid}"));
      return (await listNativeProcesses()).some((row) => row.ppid === panePid && row.executableName === "claude");
    };
    const lastRow = () => screens.at(-1)?.trimEnd().split("\n").at(-1);
    const close = async () => { await tmux("kill-server").catch(() => {}); db.close(); fs.rmSync(home, { recursive: true, force: true }); };
    return { tmux, adapter, pane, signalled, screens, state, teardown, alive, running, lastRow, close, agentCommand: agent.replace(/; $/, "") };
  }

  describe("at queue-only (a seat a person types in), the close that follows OpenRig's own exit request goes ahead", () => {
    it("a Claude Code seat is asked to exit, its shell prompt shows, and its terminal closes", async () => {
      const h = await harness("claude-code", "queue-only");
      try {
        const result = await h.teardown();
        expect(result.errors).toEqual([]);
        expect(result.runtimeExits).toEqual([{ session: NAME, path: "graceful", detail: expect.stringMatching(/^Claude Code exited on TERM in /) }]);
        // The close was checked on the shell prompt the agent left.
        expect(h.lastRow()).toMatch(/^\$\s*$/);
        expect(h.signalled).toEqual([expect.stringMatching(/^kill -TERM \d+$/)]);
        expect(result.sessionsKilled).toBe(1);
        expect(await h.alive()).toBe(false);
      } finally { await h.close(); }
    });

    it("a Codex seat exits through /exit, its shell prompt shows, and its terminal closes", async () => {
      const h = await harness("codex", "queue-only");
      try {
        const result = await h.teardown();
        expect(result.errors).toEqual([]);
        expect(result.runtimeExits).toEqual([{ session: NAME, path: "graceful", detail: expect.stringMatching(/^Codex exited through \/exit in /) }]);
        expect(h.lastRow()).toMatch(/^\$\s*$/);
        expect(h.signalled).toEqual([]);
        expect(result.sessionsKilled).toBe(1);
        expect(await h.alive()).toBe(false);
      } finally { await h.close(); }
    });

    it("a seat whose agent had already left (only its shell runs) closes too", async () => {
      const h = await harness("none", "queue-only");
      try {
        const result = await h.teardown();
        expect(result.errors).toEqual([]);
        expect(result.runtimeExits).toEqual([{ session: NAME, path: "graceful", detail: "No Claude Code was running in the pane, only its shell." }]);
        expect(h.lastRow()).toMatch(/^\$\s*$/);
        expect(h.signalled).toEqual([]);
        expect(result.sessionsKilled).toBe(1);
        expect(await h.alive()).toBe(false);
      } finally { await h.close(); }
    });

    it("a person starts another agent in the shell the exit left, types a draft and scrolls back: the close leaves copy mode, finds the draft and is refused", async () => {
      const h = await harness("claude-code", "queue-only");
      // After the exit step saw the agent go, and before rig down closes the terminal.
      let inModeAtClose = "";
      const close = h.adapter.killSession.bind(h.adapter);
      h.adapter.killSession = async (...args: Parameters<TmuxAdapter["killSession"]>) => {
        await h.tmux("send-keys", "-t", h.pane, "-l", h.agentCommand);
        await h.tmux("send-keys", "-t", h.pane, "Enter");
        await vi.waitFor(async () => expect(inspectComposerInput(await h.adapter.captureComposerSnapshot(h.pane)).state).toBe("empty"), { timeout: 5000, interval: 25 });
        await h.tmux("send-keys", "-t", h.pane, "-l", "half a thought");
        await vi.waitFor(() => expect(h.state().input).toBe("half a thought"), { timeout: 5000, interval: 25 });
        await h.tmux("copy-mode", "-t", h.pane);
        inModeAtClose = await h.tmux("display-message", "-p", "-t", h.pane, "#{pane_in_mode}");
        return close(...args);
      };
      try {
        const result = await h.teardown();
        expect(result.errors).toEqual([`Kill failed for session '${NAME}': The seat's input box holds text that hasn't been sent, `
          + "so OpenRig didn't close its terminal. Send or clear that text, then run the command again."]);
        expect(inModeAtClose).toBe("1");
        expect(result.runtimeExits).toEqual([{ session: NAME, path: "graceful", detail: expect.stringMatching(/^Claude Code exited on TERM in /) }]);
        expect(result.sessionsKilled).toBe(0);
        expect(await h.alive()).toBe(true);
        expect(h.state().input).toBe("half a thought");
      } finally { await h.close(); }
    });

    it("a person's draft in the input box: the agent isn't asked to exit, and the close is refused, saying what to do", async () => {
      const h = await harness("claude-code", "queue-only");
      try {
        await h.tmux("send-keys", "-t", h.pane, "-l", "half a thought");
        await vi.waitFor(() => expect(h.state().input).toBe("half a thought"), { timeout: 5000, interval: 25 });
        const result = await h.teardown();
        expect(result.errors).toEqual([`Kill failed for session '${NAME}': The seat's input box holds text that hasn't been sent, `
          + "so OpenRig didn't close its terminal. Send or clear that text, then run the command again."]);
        expect(result.runtimeExits).toEqual([{ session: NAME, path: "unverified",
          detail: "Claude Code wasn't signalled: The seat has an unsubmitted input. Automatic delivery is held." }]);
        expect(h.signalled).toEqual([]);
        expect(result.sessionsKilled).toBe(0);
        expect(await h.alive()).toBe(true);
        expect(await h.running()).toBe(true);
        expect(h.state().input).toBe("half a thought");
      } finally { await h.close(); }
    });
  });

  // An agent the exit step didn't see end may still be up, with a person's draft in its input box: the close keeps its own
  // checks (it leaves copy mode, reads the input again, and refuses text or an input it can't read), as before #3901's exit.
  describe("at queue-only, an agent whose end wasn't seen keeps the close's own checks", () => {
    it("an agent whose end can't be checked isn't taken for gone: the close is refused on the input it can't read, and a rerun closes it", async () => {
      let termSent = false;
      const h = await harness("claude-code", "queue-only", {
        // The process table can't be read once TERM has gone, so the agent's exit can't be seen.
        listProcesses: async () => { if (termSent) throw new Error("ps: no output"); return listNativeProcesses(); },
        onShell: (command) => { if (command.startsWith("kill -TERM")) termSent = true; }, timeoutMs: 200,
      });
      try {
        const result = await h.teardown();
        expect(result.runtimeExits).toEqual([{ session: NAME, path: "unverified",
          detail: expect.stringMatching(/^Claude Code was sent TERM, but its exit couldn't be checked: the process table couldn't be read, and KILL wasn't sent/) }]);
        expect(result.errors).toEqual([`Kill failed for session '${NAME}': The current input cannot be read. Automatic delivery is held.`]);
        expect(result.sessionsKilled).toBe(0);
        expect(await h.alive()).toBe(true);
        // Run again with the process table readable: the exit step sees only the shell, and the terminal closes.
        termSent = false;
        const again = await h.teardown();
        expect(again.runtimeExits).toEqual([{ session: NAME, path: "graceful", detail: "No Claude Code was running in the pane, only its shell." }]);
        expect(again.errors).toEqual([]);
        expect(again.sessionsKilled).toBe(1);
        expect(await h.alive()).toBe(false);
      } finally { await h.close(); }
    });

    it("an agent still up after TERM, a draft typed meanwhile and a scroll back: the close leaves copy mode, finds the draft and is refused", async () => {
      let person: (() => Promise<void>) | undefined;
      const h = await harness("claude-code", "queue-only", { staysOnTerm: true, timeoutMs: 300,
        // While rig down waits for the agent to exit, a person types in its input box, once.
        onWait: async () => { const typing = person; person = undefined; await typing?.(); } });
      person = async () => {
        await h.tmux("send-keys", "-t", h.pane, "-l", "half a thought");
        await vi.waitFor(() => expect(h.state().input).toBe("half a thought"), { timeout: 5000, interval: 25 });
      };
      // Then scrolls back in the seat's terminal (tmux copy mode) before rig down closes it.
      let inModeAtClose = "";
      const close = h.adapter.killSession.bind(h.adapter);
      h.adapter.killSession = async (...args: Parameters<TmuxAdapter["killSession"]>) => {
        await h.tmux("copy-mode", "-t", h.pane);
        inModeAtClose = await h.tmux("display-message", "-p", "-t", h.pane, "#{pane_in_mode}");
        return close(...args);
      };
      try {
        const result = await h.teardown();
        expect(inModeAtClose).toBe("1");
        // The draft held KILL back, so the agent's end wasn't seen.
        expect(result.runtimeExits).toEqual([{ session: NAME, path: "unverified", detail: "Claude Code didn't exit within 0.3 s of TERM, and KILL wasn't sent "
          + "(The seat has an unsubmitted input. Automatic delivery is held), so its end wasn't verified." }]);
        expect(result.errors).toEqual([`Kill failed for session '${NAME}': The seat's input box holds text that hasn't been sent, `
          + "so OpenRig didn't close its terminal. Send or clear that text, then run the command again."]);
        expect(result.sessionsKilled).toBe(0);
        expect(await h.alive()).toBe(true);
        expect(await h.running()).toBe(true);
        expect(h.state().input).toBe("half a thought");
        expect(await h.tmux("display-message", "-p", "-t", h.pane, "#{pane_in_mode}")).toBe("0");
      } finally { await h.close(); }
    });
  });

  // The other levels keep what they did: draft-aware, and the levels stored as hold, refuse the down before anything is
  // sent or closed; sends-only checks no input, so the agent is asked to exit and its terminal closes.
  it.each([
    ["draft-aware", "draft_aware_lifecycle"], ["openrig-urgent", "typing_guard_enabled"], ["urgent-only", "typing_guard_enabled"],
  ])("at %s, rig down is refused before anything is sent or closed (%s)", async (level, code) => {
    const h = await harness("claude-code", level);
    try {
      await expect(h.teardown()).rejects.toMatchObject({ code });
      expect(h.signalled).toEqual([]);
      expect(await h.alive()).toBe(true);
      expect(await h.running()).toBe(true);
    } finally { await h.close(); }
  });

  it("at sends-only, the agent is asked to exit and its terminal closes, with no input read", async () => {
    const h = await harness("claude-code", "sends-only");
    try {
      const result = await h.teardown();
      expect(result.errors).toEqual([]);
      expect(result.runtimeExits).toEqual([{ session: NAME, path: "graceful", detail: expect.stringMatching(/^Claude Code exited on TERM in /) }]);
      expect(h.screens).toEqual([]);
      expect(result.sessionsKilled).toBe(1);
      expect(await h.alive()).toBe(false);
    } finally { await h.close(); }
  });
});
