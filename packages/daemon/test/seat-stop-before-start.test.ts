import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import os from "node:os";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp, mockTmuxAdapter } from "./helpers/test-app.js";
import { setDaemonTmuxServer } from "../src/adapters/tmux-server.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { classifyColdStartStop } from "../src/domain/seat-cold-start.js";
import { getNodeInventory } from "../src/domain/node-inventory.js";
import { stopBeforeStart } from "../src/domain/seat-stop-before-start.js";
import { buildRestorePlanPreview } from "../src/domain/restore-plan-preview.js";
import { composeRigStatus } from "../src/domain/rig-status-compose.js";
import { assessCurrentStateRehydrateEligibility } from "../src/domain/rehydrate-eligibility.js";

// A person stops a seat before its first launch. Restore, rig up, queued work and keep_alive leave it down
// while the rest of the team runs; an explicit start of that seat still works, and its launched session ends the stop.

const RIG = "team";

describe("a stop recorded before a seat's first start", () => {
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;
  let launches: string[];
  let failLaunch: Set<string>;
  let gone: Set<string>;

  beforeEach(() => {
    setDaemonTmuxServer([]);
    db = createFullTestDb();
    launches = [];
    failLaunch = new Set();
    gone = new Set();
    const tmux = mockTmuxAdapter();
    Object.assign(tmux, {
      // A session tmux is asked about is present, unless the test says it's gone: a stop or a down then ends it.
      probeSession: vi.fn(async (name: string) => ({ state: gone.has(name) ? "absent" as const : "present" as const })),
      listPanes: vi.fn(async () => [{ id: "%9", index: 0, cwd: os.tmpdir(), width: 80, height: 24, active: true }]),
      getPanePid: vi.fn(async () => 100),
      getPaneCommand: vi.fn(async () => "sh"),
      capturePaneContent: vi.fn(async () => "Claude Code\n❯ accept edits on"),
    });
    let running = "";
    const listProcesses = async () => [
      { pid: 100, ppid: 1, pgid: 100, tpgid: 101, executableName: "bash", command: "-bash", startedAt: "fixture-start" },
      { pid: 101, ppid: 100, pgid: 101, tpgid: 101, executableName: "claude", command: `claude --resume ${running}`, startedAt: "fixture-start" },
    ];
    const adapter = {
      runtime: "claude-code",
      project: async () => ({ applied: [], skipped: [], failed: [] }),
      deliverStartup: async () => ({ delivered: [], skipped: [], failed: [] }),
      launchHarness: vi.fn(async (binding: { nodeId: string }, input: { resumeToken?: string }) => {
        if (failLaunch.has(binding.nodeId)) return { ok: false, error: "fixture launch refused" };
        launches.push(binding.nodeId);
        running = input.resumeToken ?? `conv-${binding.nodeId}`;
        return { ok: true, resumeType: "claude_id", resumeToken: running };
      }),
      checkReady: async () => ({ ready: true }),
    };
    setup = createTestApp(db, { tmux, listProcesses, adapters: { "claude-code": adapter } as never });
  });

  afterEach(() => {
    setDaemonTmuxServer([]);
    db.close();
  });

  function rigId(): string {
    const rig = setup.rigRepo.findRigsByName(RIG)[0] ?? setup.rigRepo.createRig(RIG);
    db.prepare("INSERT OR IGNORE INTO pods (id, rig_id, namespace, label) VALUES (?, ?, 'dev', 'Dev')").run("pod-team", rig.id);
    return rig.id;
  }
  /** A seat recorded for later: a node with its startup content and no session. */
  function recorded(logicalId: string) {
    const node = setup.rigRepo.addNode(rigId(), logicalId, { runtime: "claude-code", podId: "pod-team", cwd: os.tmpdir() });
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'claude-code')")
      .run(node.id);
    return node;
  }
  /** A seat that is running. */
  function running(logicalId: string) {
    const node = recorded(logicalId);
    const sessionName = `${logicalId.replace(/\./g, "-")}@${RIG}`;
    const session = setup.sessionRegistry.registerSession(node.id, sessionName);
    setup.sessionRegistry.updateStatus(session.id, "running");
    setup.sessionRegistry.updateResumeToken(session.id, "claude_id", `conv-${logicalId}`, "hook");
    setup.sessionRegistry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: sessionName });
    return node;
  }
  const post = async (path: string, body: unknown) => {
    const res = await setup.app.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const stop = (seat: string, extra: Record<string, unknown> = {}) => post(`/api/seat/stop/${seat}`, { reason: "later", operator: "person@external", ...extra });
  const down = () => post("/api/down", { rigId: rigId(), force: true });
  const up = () => post("/api/up", { sourceRef: RIG });
  const sessionsOf = (nodeId: string) =>
    db.prepare("SELECT status FROM sessions WHERE node_id = ? ORDER BY created_at, id").all(nodeId) as Array<{ status: string }>;

  it("records the stop without killing anything, keeps the first record on a repeat, and shows the seat stopped", async () => {
    running("dev.a");
    const b = recorded("dev.b");

    const first = await stop("dev-b@team");
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ ok: true, beforeFirstStart: true, sessionName: null, sessionId: null });
    expect(String(first.body["message"])).toContain("no managed session of this seat has started, so no process was stopped");
    expect(String(first.body["message"])).toContain("rig launch team dev.b");
    const recordedAt = stopBeforeStart(db, b.id)!.recordedAt;

    const again = await stop("dev-b@team", { reason: "another reason" });
    expect(again.body).toMatchObject({ ok: true, beforeFirstStart: true, alreadyRecorded: true });
    expect(stopBeforeStart(db, b.id)).toEqual({ reason: "later", operator: "person@external", recordedAt });
    expect(sessionsOf(b.id)).toEqual([]);

    const entry = getNodeInventory(db, rigId()).find((node) => node.nodeId === b.id)!;
    expect(entry).toMatchObject({ intentionallyStopped: true, stoppedBeforeFirstStart: { reason: "later", operator: "person@external" } });
    expect(entry.sessionStatus).toBeNull();
  });

  it("keeps the stopped seat down through rig down and rig up while the rest of the team comes back, then starts it explicitly", async () => {
    const a = running("dev.a");
    const b = recorded("dev.b");
    expect((await stop("dev-b@team")).body).toMatchObject({ ok: true, beforeFirstStart: true });

    expect((await down()).status).toBe(200);
    const restored = await up();
    expect(restored.status).toBe(200);
    expect(restored.body["keptDown"]).toEqual([{ nodeId: b.id, logicalId: "dev.b", reason: "stopped before its first start, not started" }]);
    // The seat kept down on purpose doesn't make the rest of the team's restore partial.
    expect(restored.body["rigResult"]).toBe("fully_restored");
    expect((restored.body["nodes"] as Array<{ nodeId: string; status: string }>).find((node) => node.nodeId === a.id)?.status).toBe("resumed");
    expect(JSON.stringify(restored.body)).toContain("dev.b was stopped before its first start, so restore didn't start it. Start it with: rig launch team dev.b");
    expect(launches).toEqual([a.id]);
    expect(sessionsOf(b.id)).toEqual([]);

    // Queued work for it waits, and says why.
    const queue = new QueueRepository(db, setup.eventBus, { validateRig: () => true });
    expect(queue.classifyDestinationOf("dev-b@team")).toMatchObject({ class: "unroutable", stopped: true,
      teaching: expect.stringContaining("stopped before its first start, so it starts only when started explicitly") });
    expect(classifyColdStartStop(db, b.id)).toEqual({ kind: "intentional", operator: "person@external", reason: "later", beforeFirstStart: true });

    // keep_alive's relaunch refuses it under the lease. The seat declares keep_alive, so the refusal is the stop's,
    // not the missing declaration's.
    db.prepare("UPDATE nodes SET keep_alive = 1 WHERE id = ?").run(b.id);
    const keepAlive = await setup.restoreOrchestrator.launchSingleNode(rigId(), "dev.b", { keepAlive: true });
    expect(keepAlive).toMatchObject({ ok: false, code: "stop_requested", message: "'dev.b' was asked to stop; it wasn't relaunched." });
    expect(launches).toEqual([a.id]);
    expect(sessionsOf(b.id)).toEqual([]);
    db.prepare("UPDATE nodes SET keep_alive = 0 WHERE id = ?").run(b.id);

    // The explicit start: the existing single-seat launch.
    const started = await post(`/api/rigs/${rigId()}/nodes/dev.b/launch`, {});
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    expect(launches).toEqual([a.id, b.id]);
    expect(stopBeforeStart(db, b.id)).toBeNull();
    expect(getNodeInventory(db, rigId()).find((node) => node.nodeId === b.id)).toMatchObject({ intentionallyStopped: false });

    // Later lifecycle follows the started session: the next restore brings it back with the rest.
    expect((await down()).status).toBe(200);
    const again = await up();
    expect(again.body["keptDown"]).toBeUndefined();
    expect((again.body["nodes"] as Array<{ nodeId: string; status: string }>).find((node) => node.nodeId === b.id)?.status).toBe("resumed");
  });

  it("before the rig has a usable snapshot, the launch the stop advises says to take one, and works once one is taken", async () => {
    running("dev.a");
    const b = recorded("dev.b");
    const stopped = await stop("dev-b@team");
    expect(stopped.body).toMatchObject({ ok: true, beforeFirstStart: true });
    expect(String(stopped.body["message"])).toContain("Start it with: rig launch team dev.b");

    // No snapshot yet (a failed first rig up, or before the first periodic one): the refusal names the step that works.
    const refused = await post(`/api/rigs/${rigId()}/nodes/dev.b/launch`, {});
    expect(refused.status).toBe(404);
    // Commands keep the resolved rig and node IDs, even when the caller used a logical name;
    // the prose keeps the names. A recreated logical seat must not inherit this retry.
    expect(refused.body).toMatchObject({ ok: false, code: "no_usable_snapshot",
      message: `Rig team has no usable snapshot, so dev.b can't be launched from one yet. Take one with: rig snapshot ${rigId()}, then run rig launch ${rigId()} ${b.id} again.` });
    expect(launches).toEqual([]);

    // The snapshot `rig snapshot <rig id>` takes, then the same launch starts the seat.
    expect((await post(`/api/rigs/${rigId()}/snapshots`, {})).status).toBeLessThan(300);
    const started = await post(`/api/rigs/${rigId()}/nodes/${b.id}/launch`, {});
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    expect(launches).toEqual([b.id]);
    expect(stopBeforeStart(db, b.id)).toBeNull();
  });

  it("keeps the stop through a failed first start, and a start that reached ready ends it for good", async () => {
    running("dev.a");
    const b = recorded("dev.b");
    await stop("dev-b@team");
    await down();
    await up();

    // The harness never starts: the launch fails, leaving its shell, and the stop stays in force.
    failLaunch.add(b.id);
    const failed = await post(`/api/rigs/${rigId()}/nodes/dev.b/launch`, {});
    expect(failed.body["ok"]).toBe(false);
    expect(stopBeforeStart(db, b.id)).toMatchObject({ reason: "later" });
    expect(classifyColdStartStop(db, b.id)).toMatchObject({ kind: "intentional", beforeFirstStart: true });
    // Stopping again ends that leftover shell, an ordinary stop of a live session; the earlier stop is still the record.
    const again = await stop("dev-b@team");
    expect(again.body, JSON.stringify(again.body)).toMatchObject({ ok: true });
    expect(stopBeforeStart(db, b.id)).toMatchObject({ reason: "later" });
    expect((await down()).status).toBe(200);
    expect((await up()).body["keptDown"]).toEqual([{ nodeId: b.id, logicalId: "dev.b", reason: "stopped before its first start, not started" }]);

    failLaunch.delete(b.id);
    expect((await post(`/api/rigs/${rigId()}/nodes/dev.b/launch`, {})).status).toBe(201);
    expect(stopBeforeStart(db, b.id)).toBeNull();
    expect(db.prepare("SELECT COUNT(*) AS n FROM seat_stops_before_start WHERE node_id = ?").get(b.id)).toEqual({ n: 0 });
    // Later changes to its sessions don't bring the stop back: a prompt flips the ready session to attention, then every
    // session is superseded (a replacement whose own launch then failed).
    for (const row of db.prepare("SELECT id FROM sessions WHERE node_id = ?").all(b.id) as Array<{ id: string }>) {
      setup.sessionRegistry.updateStartupStatus(row.id, "attention_required");
      setup.sessionRegistry.markSuperseded(row.id);
    }
    expect(stopBeforeStart(db, b.id)).toBeNull();
    expect(classifyColdStartStop(db, b.id).kind).not.toBe("intentional");
    // And it isn't a seat that never started: with its terminal gone, a stop keeps today's refusal though no session
    // reads ready any more and every one is superseded. (The checked stop's control is in checked-seat-stop.test.ts.)
    gone.add("dev-b@team");
    expect((await stop("dev-b@team")).body).toMatchObject({ ok: false, code: "session_not_live" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM seat_stops_before_start WHERE node_id = ?").get(b.id)).toEqual({ n: 0 });
  });

  // A fresh launch whose startup fails is ended: its row is marked exited and the binding cleared
  // (compensateFailedFreshLaunch). With no ready ever recorded for the seat, that row is a launch that ended before ready.
  it("a failed first fresh launch, ended and marked exited, leaves the seat never started; a seat that started keeps its refusal", async () => {
    running("dev.a");
    const fresh = (seat: string) => post(`/api/seat/launch/${seat}`, { fresh: true, reason: "first start" });

    // dev.b: stopped, then started explicitly, and that start failed. A repeated stop reports the first record. (Each
    // seat's tmux session is absent before its launch, and the failed launch's own session is ended.)
    const b = recorded("dev.b");
    expect((await stop("dev-b@team")).body).toMatchObject({ ok: true, beforeFirstStart: true });
    const recordedAt = stopBeforeStart(db, b.id)!.recordedAt;
    failLaunch.add(b.id);
    gone.add("dev-b@team");
    expect((await fresh("dev-b@team")).body).toMatchObject({ ok: false });
    expect(sessionsOf(b.id)).toEqual([{ status: "exited" }]);
    expect(setup.sessionRegistry.getBindingForNode(b.id)).toBeNull();
    expect((await stop("dev-b@team", { reason: "again" })).body).toMatchObject({ ok: true, beforeFirstStart: true, alreadyRecorded: true });
    expect(stopBeforeStart(db, b.id)).toEqual({ reason: "later", operator: "person@external", recordedAt });

    // dev.c: started explicitly with no stop, and that start failed: a stop now is a stop before its first start.
    const c = recorded("dev.c");
    failLaunch.add(c.id);
    gone.add("dev-c@team");
    expect((await fresh("dev-c@team")).body).toMatchObject({ ok: false });
    expect(sessionsOf(c.id)).toEqual([{ status: "exited" }]);
    expect((await stop("dev-c@team")).body).toMatchObject({ ok: true, beforeFirstStart: true });
    expect((await stop("dev-c@team")).body).toMatchObject({ ok: true, beforeFirstStart: true, alreadyRecorded: true });

    // dev.s started (ready); its next fresh launch failed the same way. It started, so its stop is refused as before.
    const s = running("dev.s");
    const ran = db.prepare("SELECT id FROM sessions WHERE node_id = ?").get(s.id) as { id: string };
    setup.sessionRegistry.updateStartupStatus(ran.id, "ready", new Date().toISOString());
    failLaunch.add(s.id);
    gone.add("dev-s@team");
    expect((await fresh("dev-s@team")).body).toMatchObject({ ok: false });
    expect(sessionsOf(s.id)).toEqual([{ status: "superseded" }, { status: "exited" }]);
    expect((await stop("dev-s@team")).body).toMatchObject({ ok: false, code: "session_not_live" });
    expect(stopBeforeStart(db, s.id)).toBeNull();
  });

  it("launches rolled back before they were ready leave a seat never started; an earlier adopted session doesn't", async () => {
    running("dev.a");
    const rolledBack = (nodeId: string, name: string) =>
      setup.sessionRegistry.updateStatus(setup.sessionRegistry.registerSession(nodeId, name).id, "superseded");
    // dev.g: every launch rolled back before ready. Its stop is a stop before a first start.
    const g = recorded("dev.g");
    rolledBack(g.id, "dev-g@team");
    rolledBack(g.id, "dev-g@team");
    gone.add("dev-g@team");
    expect((await stop("dev-g@team")).body).toMatchObject({ ok: true, beforeFirstStart: true });
    expect(stopBeforeStart(db, g.id)).toMatchObject({ reason: "later" });

    // dev.e ran a session adopted from outside, since flagged for attention and superseded; a later launch was rolled back.
    const e = recorded("dev.e");
    const adopted = setup.sessionRegistry.registerClaimedSession(e.id, "outside-e");
    setup.sessionRegistry.updateStartupStatus(adopted.id, "attention_required");
    setup.sessionRegistry.markSuperseded(adopted.id);
    rolledBack(e.id, "dev-e@team");
    gone.add("dev-e@team");
    expect((await stop("dev-e@team")).body).toMatchObject({ ok: false, code: "session_not_live" });
    expect(stopBeforeStart(db, e.id)).toBeNull();
  });

  it("a seat whose first ready came from a handed-over or runtime-switched successor has started", async () => {
    running("dev.a");
    for (const logicalId of ["dev.handover", "dev.switched"]) {
      // Both successors are registered as seat-handover-service and seat-runtime-switch-service register them: ready and
      // claimed, then marked launched, with no completion time. Then the reaper marks it for attention, a replacement
      // supersedes it, and that replacement is rolled back before it's ready.
      const node = recorded(logicalId);
      const name = `${logicalId.replace(".", "-")}@team`;
      const successor = setup.sessionRegistry.registerClaimedSession(node.id, name, "handover");
      db.prepare("UPDATE sessions SET origin = 'launched' WHERE id = ?").run(successor.id);
      setup.sessionRegistry.updateStartupStatus(successor.id, "attention_required");
      setup.sessionRegistry.markSuperseded(successor.id);
      setup.sessionRegistry.updateStatus(setup.sessionRegistry.registerSession(node.id, name).id, "superseded");
      expect(db.prepare("SELECT origin, startup_status, startup_completed_at FROM sessions WHERE id = ?").get(successor.id))
        .toEqual({ origin: "launched", startup_status: "attention_required", startup_completed_at: null });
      gone.add(name);
      expect((await stop(name)).body, logicalId).toMatchObject({ ok: false, code: "session_not_live" });
      expect(stopBeforeStart(db, node.id), logicalId).toBeNull();
    }
  });

  it("a seat that has started keeps today's refusal once all its sessions are superseded, and an adopted session doesn't end a stop", async () => {
    running("dev.a");
    // dev.d started (ready), was retired by a replacement, and the replacement was rolled back: every row superseded.
    const d = recorded("dev.d");
    const ran = setup.sessionRegistry.registerSession(d.id, "dev-d@team");
    setup.sessionRegistry.updateStatus(ran.id, "running");
    setup.sessionRegistry.updateStartupStatus(ran.id, "ready", new Date().toISOString());
    setup.sessionRegistry.markSuperseded(ran.id);
    const rolledBack = setup.sessionRegistry.registerSession(d.id, "dev-d@team");
    setup.sessionRegistry.updateStatus(rolledBack.id, "superseded");
    gone.add("dev-d@team");
    expect((await stop("dev-d@team")).body).toMatchObject({ ok: false, code: "session_not_live" });
    expect(stopBeforeStart(db, d.id)).toBeNull();

    // dev.e was stopped before its first start; a session adopted into it from outside isn't that start.
    const e = recorded("dev.e");
    expect((await stop("dev-e@team")).body).toMatchObject({ ok: true, beforeFirstStart: true });
    setup.sessionRegistry.registerClaimedSession(e.id, "outside-e");
    expect(stopBeforeStart(db, e.id)).toMatchObject({ reason: "later" });

    // Nor is a late ready written on a launch already rolled back after the stop: that session isn't running.
    const f = recorded("dev.f");
    expect((await stop("dev-f@team")).body).toMatchObject({ ok: true, beforeFirstStart: true });
    const provisional = setup.sessionRegistry.registerSession(f.id, "dev-f@team");
    setup.sessionRegistry.updateStatus(provisional.id, "superseded");
    setup.sessionRegistry.updateStartupStatus(provisional.id, "ready", new Date().toISOString());
    expect(stopBeforeStart(db, f.id)).toMatchObject({ reason: "later" });
  });

  it("a restore that names the seat with --fresh, or a subset launch that names it, starts it; each stop is its own seat's", async () => {
    const a = running("dev.a");
    const b = recorded("dev.b");
    const c = recorded("dev.c");
    await stop("dev-b@team");
    await stop("dev-c@team");
    await down();

    const fresh = await post("/api/up", { sourceRef: RIG, freshLogicalIds: ["dev.b"] });
    expect(fresh.status, JSON.stringify(fresh.body)).toBe(200);
    expect(fresh.body["keptDown"]).toEqual([{ nodeId: c.id, logicalId: "dev.c", reason: "stopped before its first start, not started" }]);
    expect(launches).toEqual(expect.arrayContaining([a.id, b.id]));
    expect(launches).not.toContain(c.id);
    expect(stopBeforeStart(db, b.id)).toBeNull();
    expect(stopBeforeStart(db, c.id)).toMatchObject({ reason: "later" });

    const subset = await post(`/api/rigs/${rigId()}/nodes/launch-subset`, { seats: ["dev.c"] });
    expect(subset.status, JSON.stringify(subset.body)).toBe(201);
    expect(launches).toContain(c.id);
    expect(stopBeforeStart(db, c.id)).toBeNull();
  });

  it("with no usable snapshot, rig up rebuilds from current state and keeps the stopped seat down", async () => {
    const a = running("dev.a");
    // Recorded without launching, as rig import --materialize-only leaves it: no startup context yet, no session.
    const b = setup.rigRepo.addNode(rigId(), "dev.b", { runtime: "claude-code", podId: "pod-team", cwd: os.tmpdir() });
    // The control: unstopped, such a seat blocks the whole rig's rebuild, as before.
    expect(assessCurrentStateRehydrateEligibility(db, setup.rigRepo.getRig(rigId())!)).toMatchObject({ ok: false,
      blockers: ["node dev.b is pod-aware but has no persisted startup context or resume token"] });
    expect((await stop("dev-b@team")).body).toMatchObject({ ok: true, beforeFirstStart: true });
    expect(assessCurrentStateRehydrateEligibility(db, setup.rigRepo.getRig(rigId())!)).toEqual({ ok: true, blockers: [] });

    // The host goes away and nothing was ever snapshotted: the rebuild comes from current state.
    gone.add("dev-a@team");
    const restored = await up();
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body["keptDown"]).toEqual([{ nodeId: b.id, logicalId: "dev.b", reason: "stopped before its first start, not started" }]);
    expect((restored.body["nodes"] as Array<{ nodeId: string; status: string }>).find((node) => node.nodeId === a.id)?.status).toBe("resumed");
    expect(sessionsOf(b.id)).toEqual([]);
  });

  it("a replacement seat sharing the name isn't covered by the earlier seat's stop", async () => {
    running("dev.a");
    const c = recorded("dev.c");
    expect((await stop("dev-c@team")).body).toMatchObject({ ok: true, beforeFirstStart: true });
    db.prepare("DELETE FROM node_startup_context WHERE node_id = ?").run(c.id);
    setup.rigRepo.deleteNode(c.id);
    const replacement = recorded("dev.c");
    expect(stopBeforeStart(db, replacement.id)).toBeNull();
    expect(db.prepare("SELECT COUNT(*) AS n FROM seat_stops_before_start").get()).toEqual({ n: 0 });
  });

  it("the restore preview keeps the seat down as restore does, not a decision, unless --fresh names it (#3395)", () => {
    const b = recorded("dev.b");
    const rig = setup.rigRepo.getRig(rigId())!;
    const held = new Set([b.id]);
    const plan = buildRestorePlanPreview(rig, null, [], undefined, Date.now(), {}, undefined, undefined, undefined, held);
    const kept = plan.nodes.find((node) => node.logicalId === "dev.b")!;
    expect(kept).toMatchObject({ intendedAction: "kept-down", freshRequired: false,
      reason: "stopped before its first start, not started. Start it with: rig launch team dev.b" });
    expect(kept.permission).toBeUndefined();
    // The rig views read the same plan: the seat doesn't block a restore-original or count as a decision.
    const status = composeRigStatus({ rigId: rigId(), rigName: "team", plan,
      nodes: rig.nodes.map((node) => ({ logicalId: node.logicalId, runtime: node.runtime, lifecycleState: "recoverable" as const })) });
    expect(status.perSeat.find((seat) => seat.logicalId === "dev.b")).toMatchObject({ intendedAction: "kept-down", blocked: false });
    const fresh = buildRestorePlanPreview(rig, null, [], ["dev.b"], Date.now(), {}, undefined, undefined, undefined, held)
      .nodes.find((node) => node.logicalId === "dev.b")!;
    expect(fresh.intendedAction).toBe("fresh-primed");
    // A seat the pool also drained reads as the pool's: pool wording first.
    const pooled = buildRestorePlanPreview(rig, null, [], undefined, Date.now(), {}, undefined, undefined,
      { drainedByLogicalId: new Map([["dev.b", "x"]]), warnings: [] }, held).nodes.find((node) => node.logicalId === "dev.b")!;
    expect(pooled).toMatchObject({ intendedAction: "kept-down", reason: "drained pool agent, not started" });
  });
});
