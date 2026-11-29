import { describe, it, expect, vi, afterEach } from "vitest";
import type Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { nodeExecutorConfirmedStopped } from "../src/domain/node-inventory.js";
import { SeatIdentityStore } from "../src/domain/seat-identity-store.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { tmuxUnavailableIdentity } from "../src/domain/seat-identity-reconciler.js";
import { SeatPoolSlotsRepository } from "../src/domain/seat-pool-slots.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { WatchdogHistoryLog } from "../src/domain/watchdog-history-log.js";
import { WatchdogPolicyEngine } from "../src/domain/watchdog-policy-engine.js";
import { makeSeatPoolPolicy, seatPoolRoom } from "../src/domain/policies/seat-pool.js";
import { reconcileSeatPoolNode, type SeatPoolReconcileResult } from "../src/domain/seat-pool-registration.js";
import {
  makeSeatPoolExecutor, readSeatPoolAgents, seatPoolQueueEffects,
  type SeatPoolAddDeps, type SeatPoolComebackLaunch, type SeatPoolExecutor, type SeatPoolExecutorDeps, type SeatPoolSeatStop,
} from "../src/domain/seat-pool-executor.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import { CheckpointStore } from "../src/domain/checkpoint-store.js";
import { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";
import { PodRigInstantiator } from "../src/domain/rigspec-instantiator.js";
import { RigSpecExporter } from "../src/domain/rigspec-exporter.js";
import { convergeOp, type ConvergeResult } from "../src/domain/topology-converge.js";
import type { NodeBinding, RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import type { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import type { ArbitratedSeatState } from "../src/domain/activity-taxonomy.js";

// #3395 (Piece 1): the compensating stop bound to the attempt (L15). An add or a comeback that settles running after a
// `rig down` newer than what it was issued on is stopped through the checked stop, with `expected` equal to the
// attempt's own session (`attempt_result`), and the result is reported in `stop.result`: `stopped`, `absent`,
// `changed_owner` or `unconfirmed`, never in `attempt.status`. The job is unarmed in the daemon, so each test composes
// the executor and an engine that has the seat-pool policy, over a real instantiator whose terminal and Claude are fakes
// and a real teardown over the same terminal (`rig down` waits for a launch's lifecycle lease and kills what it finds).
// The pool's checked stop is a fake that keeps the checked stop's contract: it stops the expected session only while it
// is the node's latest and present in the terminal, and returns `selection_changed` or `session_not_live` otherwise. A
// daemon restart is a new executor and engine (and a new delivery guard) over the same database.

const RIG = "pool-rig";
const AGENT_YAML = `name: impl\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []`;
/** Every seat's saved conversation: restore resumes it and finds it in the pane's process tree. */
const TOKEN = "00000000-0000-4000-8000-000000000088";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function fullDb(): Database.Database {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  return db;
}

/** A few turns of the event loop, so a call that can go on does. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

type Stop = { cause: string; seq?: number; result: string; code?: string; message?: string };
type SlotNote = { slotNumber: number; nodeId: string | null; phase: string; attempt?: { id: string; status: string; code?: string; message?: string }; stop?: Stop; reuseHold?: Record<string, unknown> };
type StopInput = { seatRef: string; reason: string; expected?: { nodeId: string; sessionId: string }; recheck?: () => SeatPoolSeatStop | null };

function stopWorld() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "seat-pool-compensating-stop-")));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "agents", "impl"), { recursive: true });
  fs.writeFileSync(path.join(root, "agents", "impl", "agent.yaml"), AGENT_YAML);
  const modelCwd = path.join(root, "work");
  fs.mkdirSync(modelCwd);

  const db = fullDb();
  cleanups.push(() => db.close());
  const bus = new EventBus(db);
  const rigRepo = new RigRepository(db);
  const podRepo = new PodRepository(db);
  const slots = new SeatPoolSlotsRepository(db);
  const sessions = new SessionRegistry(db);
  const queue = new QueueRepository(db, bus, { resolveSessionAddresses: (name) => sessions.sessionAddresses(name) });
  const outbox = new OutboxHandler(db);
  queue.attachOutbox(outbox);
  const jobsRepo = new WatchdogJobsRepository(db);
  const history = new WatchdogHistoryLog(db);
  const snapshotRepo = new SnapshotRepository(db);
  const checkpointStore = new CheckpointStore(db);
  const snapshotCapture = new SnapshotCapture({ db, rigRepo, sessionRegistry: sessions, eventBus: bus, snapshotRepo, checkpointStore });
  const clock = { now: new Date(Date.now() + 3_600_000) };
  /** The nodes the seat activity service reads at their prompt; any other node has no arbitrated state. */
  const idleAt = new Set<string>();
  const seatState = (nodeId: string): ArbitratedSeatState | null => idleAt.has(nodeId) ? {
    seatNodeId: nodeId, activity: "idle-at-prompt", needsInput: { count: 0, reason: null }, needsInputEvidence: null, backgroundWork: null,
    decidedBy: null, seq: 1, changedAt: new Date(clock.now.getTime() - 3_600_000).toISOString(), rungs: [], lastSwap: null,
  } as unknown as ArbitratedSeatState : null;

  /** The terminal: one pane per live tmux session. A kill takes the pane away; a probe reads it. */
  const panes = new Map<string, number>();
  let nextPid = 100;
  const listProcesses = async (): Promise<NativeProcessRow[]> => [...panes].flatMap(([, pid]) => {
    const startedAt = "Sun Nov 22 12:00:00 2026";
    return [
      { pid, ppid: 1, pgid: pid, tpgid: pid + 1, executableName: "bash", command: "bash", startedAt },
      { pid: pid + 1, ppid: pid, pgid: pid + 1, tpgid: pid + 1, executableName: "claude", command: `claude --session-id ${TOKEN}`, startedAt },
    ];
  });
  const tmux = {
    startServer: vi.fn(async () => {}),
    createSession: vi.fn(async (session: string) => { panes.set(session, nextPid += 2); return { ok: true as const }; }),
    killSession: vi.fn(async (session: string) => { panes.delete(session); return { ok: true as const }; }),
    sendText: vi.fn(async () => ({ ok: true as const })),
    hasSession: vi.fn(async (session: string) => panes.has(session)),
    probeSession: vi.fn(async (session: string) => ({ state: panes.has(session) ? "present" as const : "absent" as const })),
    listSessions: vi.fn(async () => []),
    listWindows: vi.fn(async () => []),
    listPanes: vi.fn(async (session: string) => panes.has(session)
      ? [{ id: `%${panes.get(session)}`, index: 0, active: true, cwd: root, width: 100, height: 30 }] : []),
    sendKeys: vi.fn(async () => ({ ok: true as const })),
    getPanePid: vi.fn(async (target: string) => (target.startsWith("%") ? Number(target.slice(1)) : panes.get(target) ?? null)),
    getPaneCommand: vi.fn(async () => "claude"),
    capturePaneContent: vi.fn(async () => "Claude Code\n>"),
  } as unknown as TmuxAdapter;
  const launchHarness = vi.fn(async (_binding: NodeBinding): Promise<{ ok: true; resumeToken: string; resumeType: string } | { ok: false; error: string }> =>
    ({ ok: true as const, resumeToken: TOKEN, resumeType: "claude_id" }));
  const claude: RuntimeAdapter = {
    runtime: "claude-code",
    listInstalled: vi.fn(async () => []),
    project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
    deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
    checkReady: vi.fn(async () => ({ ready: true })),
    launchHarness,
  } as unknown as RuntimeAdapter;
  const nodeLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry: sessions, eventBus: bus, tmuxAdapter: tmux });
  const startupOrchestrator = new StartupOrchestrator({ db, sessionRegistry: sessions, eventBus: bus, tmuxAdapter: tmux, listProcesses, sleep: async () => {} });
  const inst = new PodRigInstantiator({
    db, rigRepo, podRepo, sessionRegistry: sessions, eventBus: bus, nodeLauncher, startupOrchestrator,
    fsOps: { readFile: (p: string) => fs.readFileSync(p, "utf8"), exists: (p: string) => fs.existsSync(p) },
    adapters: { "claude-code": claude }, tmuxAdapter: tmux,
  } as unknown as ConstructorParameters<typeof PodRigInstantiator>[0]);
  const exporter = new RigSpecExporter({ rigRepo, sessionRegistry: sessions, podRepo });
  const teardown = new RigTeardownOrchestrator({ db, rigRepo, sessionRegistry: sessions, tmuxAdapter: tmux, snapshotCapture, eventBus: bus });

  /** `rig up` through the real restore orchestrator, on a terminal of its own where no session was alive before. */
  const upTmux = {
    createSession: vi.fn(async () => ({ ok: true as const })),
    killSession: vi.fn(async () => ({ ok: true as const })),
    sendText: vi.fn(async () => ({ ok: true as const })),
    sendKeys: vi.fn(async () => ({ ok: true as const })),
    getPaneCommand: vi.fn(async () => "bash"),
    getPanePid: vi.fn(async () => 1234),
    capturePaneContent: vi.fn(async () => ""),
    listSessions: async () => [],
    listWindows: async () => [],
    listPanes: async () => [{ id: "%1", index: 0, cwd: "/", width: 80, height: 24, active: true }],
    hasSession: async () => false,
  } as unknown as TmuxAdapter;
  const restorer = new RestoreOrchestrator({
    db, rigRepo, sessionRegistry: sessions, eventBus: bus, snapshotRepo, snapshotCapture, checkpointStore,
    nodeLauncher: new NodeLauncher({ db, rigRepo, sessionRegistry: sessions, eventBus: bus, tmuxAdapter: upTmux }),
    tmuxAdapter: upTmux,
    claudeResume: {
      canResume: vi.fn((type: string | null) => type === "claude_name" || type === "claude_id"),
      resume: vi.fn(async () => ({ ok: true as const })),
    } as unknown as ClaudeResumeAdapter,
    codexResume: { canResume: vi.fn(() => false), resume: vi.fn(async () => ({ ok: true as const })) } as unknown as CodexResumeAdapter,
    listProcesses: async () => [
      { pid: 1234, ppid: 1, pgid: 1234, tpgid: 1235, executableName: "bash", command: "-bash", startedAt: "Sat Jan  1 12:00:00 2000" },
      { pid: 1236, ppid: 1234, pgid: 1235, tpgid: 1235, executableName: "claude", command: `/opt/claude.exe --resume ${TOKEN}`, startedAt: "Sat Jan  1 12:00:00 2000" },
    ],
  });

  /** The add's call: the real converge path, with a hook before it and one after it, before the executor reads it.
   *  `untold` drops the add's `onSessionRegistered`, as a launch that tells no session of its own. */
  const hooks: { beforeAdd?: () => Promise<void>; afterAdd?: (result: ConvergeResult) => Promise<void> | void; untold?: boolean;
    /** Told the nodes each time the pool asks for a lifecycle lease through its effects. */
    lifecycle?: (ids: readonly string[]) => void } = {};
  const converge = vi.fn<SeatPoolAddDeps["converge"]>(async (rigId, op, rigRoot, opts): Promise<ConvergeResult> => {
    await hooks.beforeAdd?.();
    const { onSessionRegistered: _told, ...untold } = opts;
    const result = await convergeOp({ instantiator: inst }, rigId, op, rigRoot, hooks.untold ? untold : opts);
    await hooks.afterAdd?.(result);
    return result;
  });
  const sessionOf = (sessionId: string) => db.prepare("SELECT id, session_name AS name, status, intentionally_stopped AS onPurpose FROM sessions WHERE id = ?")
    .get(sessionId) as { id: string; name: string; status: string; onPurpose: number };
  const latestOf = (nodeId: string) => db.prepare("SELECT id, session_name AS name, status FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
    .get(nodeId) as { id: string; name: string; status: string } | undefined;
  /** The pool's checked stop. `before` runs first; `result` gives a scripted refusal in place of the kill. A kill clears the
   *  node's binding and rebinds the lifecycle lease, as the real stop does. */
  const stopHooks: { before?: () => void | Promise<void>; result?: () => SeatPoolSeatStop | undefined; after?: () => void | Promise<void> } = {};
  const checkedStop = async (input: StopInput): Promise<SeatPoolSeatStop> => {
    await stopHooks.before?.();
    if (input.expected === undefined) return { ok: false, code: "invalid_stop_precondition", message: "no expected" };
    const latest = latestOf(input.expected.nodeId);
    if (latest?.id !== input.expected.sessionId) return { ok: false, code: "selection_changed", message: "The selected seat or latest session changed; review the stop precondition again." };
    if (!panes.has(latest.name)) return { ok: false, code: "session_not_live", message: `Session "${latest.name}" is absent in tmux; there is nothing to stop.` };
    const refused = input.recheck?.();
    if (refused) return refused;
    const scripted = stopHooks.result?.();
    if (scripted) return scripted;
    panes.delete(latest.name);
    db.prepare("UPDATE sessions SET status = 'exited', intentionally_stopped = 1 WHERE id = ?").run(latest.id);
    // as the real stop (SeatLifecycleService.stopManagedTmuxSeat): the node's binding goes, and the stop's lifecycle
    // lease takes the node's new target
    sessions.clearBinding(input.expected.nodeId);
    tmux.deliveryGuard?.rebindLifecycle(input.expected.nodeId);
    return { ok: true };
  };
  /** The checked stop under the node's lifecycle lease, as SeatLifecycleService.stopSeat takes it (its caller's own lease
   *  when it holds one). `after` runs once it returns, still under that lease, and the stop returns once it does. */
  const stopSeat = vi.fn(async (input: StopInput): Promise<SeatPoolSeatStop> => {
    const run = async () => { const result = await checkedStop(input); await stopHooks.after?.(); return result; };
    const guard = tmux.deliveryGuard;
    const nodeId = input.expected?.nodeId;
    return guard && nodeId && !guard.ownsLifecycle(nodeId) ? guard.lifecycle([nodeId], run) : run();
  });
  /** The comeback's effects, composed only where a test uses them. */
  const comeback: { select: ReturnType<typeof vi.fn>; launch: ReturnType<typeof vi.fn> } = {
    select: vi.fn(() => ({ chosen: { id: "snap-back" }, read: 1, failed: [] })),
    launch: vi.fn(async (): Promise<SeatPoolComebackLaunch> => ({ ok: false, code: "snapshot_not_found", message: "not composed" })),
  };

  /** One daemon process: its delivery guard (the terminal's too: launches and `rig down` take its lifecycle lease),
   *  executor and engine over the shared database. */
  const boot = (withComeback: boolean) => {
    const guard = new SeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
    tmux.deliveryGuard = guard;
    // `rig up` takes the same guard's lifecycle lease on every node of the rig, as in production
    upTmux.deliveryGuard = guard;
    const deps: SeatPoolExecutorDeps = {
      db, rigRepo, slots, jobsRepo,
      queue: seatPoolQueueEffects(queue),
      heldCount: (id) => outbox.heldCount(id),
      confirmedStopped: (id) => nodeExecutorConfirmedStopped(db, id),
      seatState,
      custody: (ids, fn) => guard.custody(ids, fn),
      now: () => clock.now,
      drain: {
        lifecycle: (ids, fn) => { hooks.lifecycle?.(ids); return guard.lifecycle(ids, fn); },
        refresh: async () => {},
        capture: (rigId) => ({ snapshotId: snapshotCapture.captureSnapshot(rigId, "auto-rehydrate").id }),
        stopSeat,
      },
      add: { exportMember: (rigId, nodeId) => exporter.exportedRawMemberFromNode(rigId, nodeId), converge, makeFolder: vi.fn() },
      ...(withComeback ? { comeback: comeback as unknown as NonNullable<SeatPoolExecutorDeps["comeback"]> } : {}),
    };
    const executor = makeSeatPoolExecutor(deps);
    const engine = new WatchdogPolicyEngine({
      jobsRepo, historyLog: history, eventBus: bus, deliver: async () => ({ status: "ok" }),
      additionalPolicies: [makeSeatPoolPolicy({ cycle: (job) => executor.cycle(job) })],
    });
    return { deps, executor, engine };
  };
  let withComeback = false;
  let proc: { deps: SeatPoolExecutorDeps; executor: SeatPoolExecutor; engine: WatchdogPolicyEngine } = boot(withComeback);
  /** A daemon restart: a new process over the same database. */
  const restart = () => { proc = boot(withComeback); };
  const composeComeback = () => { withComeback = true; proc = boot(true); };
  const reg = { db, rigRepo, jobsRepo, warn: vi.fn() };

  type Model = { rigId: string; nodeId: string; jobId: string };
  const model = async (pool: Record<string, unknown>): Promise<Model> => {
    const spec = stringifyYaml({
      version: "0.2", name: RIG,
      pods: [{ id: "dev", label: "Dev", edges: [], members: [{
        id: "impl", agent_ref: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: modelCwd, pool,
      }] }],
      edges: [],
    });
    const up = await inst.instantiate(spec, root);
    if (!up.ok) throw new Error(JSON.stringify(up));
    const node = rigRepo.getRig(up.result.rigId)!.nodes.find((n) => n.logicalId === "dev.impl")!;
    const result: SeatPoolReconcileResult = reconcileSeatPoolNode(reg, node.id);
    if (!("job" in result)) throw new Error(`no job: ${JSON.stringify(result)}`);
    return { rigId: up.result.rigId, nodeId: node.id, jobId: result.job.jobId };
  };
  const notesOf = async (jobId: string) =>
    ((await proc.engine.evaluate(jobsRepo.getByIdOrThrow(jobId))).outcome as { notes?: Record<string, unknown> }).notes ?? {};
  const slotsOf = (notes: Record<string, unknown>) => notes.slots as SlotNote[];
  const nodeOf = (rigId: string, logicalId: string) => rigRepo.getRig(rigId)!.nodes.find((n) => n.logicalId === logicalId);
  const events = (rigId: string, type: string) =>
    (db.prepare("SELECT seq FROM events WHERE rig_id = ? AND type = ? ORDER BY seq").all(rigId, type) as Array<{ seq: number }>).map((e) => e.seq);
  /** `rig down`, through the real teardown. */
  const down = async (rigId: string) => {
    const result = await teardown.teardown(rigId);
    expect(result.errors).toEqual([]);
    return result;
  };
  /** The slot's own `attempt_result`, as recorded. */
  const attemptResult = (modelNodeId: string) => JSON.parse(slots.forModel(modelNodeId)[0]!.attemptResult!) as Record<string, unknown>;
  /** The room the planner sees: `max` minus the slots that take room. */
  const room = (modelNodeId: string, max: number) => seatPoolRoom({ max }, readSeatPoolAgents(proc.deps, slots.forModel(modelNodeId)));
  /** Every call of the pool's checked stop carried `expected`, with a node and a session. */
  const everyStopExpected = () => stopSeat.mock.calls.every(([input]) =>
    typeof input.expected?.nodeId === "string" && input.expected.nodeId !== "" && typeof input.expected.sessionId === "string" && input.expected.sessionId !== "");
  /** `rig up` from the down's snapshot. */
  const up = (snapshotId: string) => restorer.restore(snapshotId, { adapters: { "claude-code": claude } });
  /** The pool's agents whose node's latest session runs, counted by sessions, not by slots. */
  const runningAgents = (rigId: string) => rigRepo.getRig(rigId)!.nodes
    .filter((n) => n.logicalId.startsWith("dev.impl-s") && latestOf(n.id)?.status === "running").length;
  /** The restore's single-node launch, as the daemon composes the comeback's (`launchSingleNode` with a snapshot id). */
  const launchOne = (rigId: string, logicalId: string, opts: ComebackLaunchOpts) =>
    restorer.launchSingleNode(rigId, logicalId, { ...opts, adapters: { "claude-code": claude } });
  return {
    db, bus, rigRepo, jobsRepo, slots, sessions, queue, idleAt, panes, tmux, upTmux, hooks, stopHooks, converge, launchHarness, stopSeat, comeback, clock, snapshotRepo, snapshotCapture,
    model, notesOf, slotsOf, nodeOf, events, down, up, launchOne, runningAgents, restart, composeComeback, sessionOf, latestOf, attemptResult, room, everyStopExpected,
    deps: () => proc.deps, executor: () => proc.executor,
  };
}

/** An add issued, then held before it materializes its node, `rig down`, then the add let go: it settles running after
 *  the down. */
async function addSettlingAfterDown(w: ReturnType<typeof stopWorld>, m: { rigId: string; jobId: string }) {
  const gate = deferred();
  w.hooks.beforeAdd = () => gate.promise;
  const issued = await w.notesOf(m.jobId);
  const attemptId = (issued.add as { issued: Array<{ attempt: { id: string } }> }).issued[0]!.attempt.id;
  const result = await w.down(m.rigId);
  const seq = w.events(m.rigId, "rig.stopped").at(-1)!;
  gate.resolve();
  await w.executor().idle();
  return { attemptId, seq, snapshotId: result.snapshotId };
}

/** The Variant's add (its node in the down's snapshot), settling running after `rig down` while the test holds the node's
 *  lifecycle lease from outside the pool: the compensating stop waits for it. `meanwhile` runs while the pool waits,
 *  then the lease is let go. */
async function stopWaitingForLease(w: ReturnType<typeof stopWorld>, m: { rigId: string; nodeId: string; jobId: string },
  meanwhile: (at: { nodeId: string; slotId: string; attemptId: string; seq: number }) => void) {
  const launching = deferred();
  const gate = deferred();
  const settleAdd = deferred();
  w.launchHarness.mockImplementationOnce(async () => { launching.resolve(); await gate.promise; return { ok: true as const, resumeToken: TOKEN, resumeType: "claude_id" }; });
  let downDone: ReturnType<typeof w.down> | undefined;
  w.hooks.afterAdd = async () => { await downDone; await settleAdd.promise; };
  const issued = await w.notesOf(m.jobId);
  const attemptId = (issued.add as { issued: Array<{ attempt: { id: string } }> }).issued[0]!.attempt.id;
  await launching.promise;
  const nodeId = w.nodeOf(m.rigId, "dev.impl-s1")!.id;
  downDone = w.down(m.rigId);
  await settle();
  gate.resolve();
  await downDone;
  const seq = w.events(m.rigId, "rig.stopped").at(-1)!;
  const inLease = deferred();
  const release = deferred();
  const held = w.tmux.deliveryGuard!.lifecycle([nodeId], async () => { inLease.resolve(); await release.promise; });
  await inLease.promise;
  // `meanwhile` runs once the pool has asked for the node's lease, so past the stop's first `restore.completed` check.
  const asked = deferred();
  w.hooks.lifecycle = (ids) => { if (ids.includes(nodeId)) asked.resolve(); };
  settleAdd.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("the pool never asked for the node's lifecycle lease")), 2000);
  });
  try { await Promise.race([asked.promise, timedOut]); } finally { clearTimeout(timer); }
  expect(w.stopSeat).not.toHaveBeenCalled();
  meanwhile({ nodeId, slotId: w.slots.forModel(m.nodeId)[0]!.slotId, attemptId, seq });
  release.resolve();
  await held;
  await w.executor().idle();
  return { nodeId, attemptId, seq };
}

describe("seat-pool compensating stop bound to the attempt (#3395 Piece 1)", () => {
  it("An add held before its materialize, then `rig down`, then the add settling running: the pool's `stopSeat` carries `expected` equal to `attempt_result`, and the slot is `drained`, its session stopped on purpose, reported as a successful stop that names the down.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    const { attemptId, seq } = await addSettlingAfterDown(w, m);
    const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;

    expect(w.stopSeat).toHaveBeenCalledTimes(1);
    const expected = w.attemptResult(m.nodeId);
    expect(w.stopSeat.mock.calls[0]![0].expected).toEqual(expected);
    expect(expected).toEqual({ nodeId: agent.id, sessionId: expect.any(String) });
    expect(w.sessionOf(expected.sessionId as string)).toMatchObject({ status: "exited", onPurpose: 1 });

    const notes = await w.notesOf(m.jobId);
    expect(notes.held).toEqual({ cause: "rig stopped", seq, message: `held: rig stopped (event ${seq})` });
    expect(notes.settled).toEqual([{
      slotNumber: 1, logicalId: "dev.impl-s1", nodeId: agent.id, attempt: { id: attemptId, status: "running" },
      stop: { cause: "rig_down", seq, result: "stopped" },
    }]);
    expect(w.slotsOf(notes)).toEqual([{
      slotNumber: 1, nodeId: agent.id, phase: "drained", attempt: { id: attemptId, status: "running" },
      stop: { cause: "rig_down", seq, result: "stopped" },
    }]);
    expect(w.everyStopExpected()).toBe(true);
  });

  it("A pool of one whose only agent's compensating stop is confirmed gets back to one agent after `rig up`: the stopped slot is `drained`, takes no room, and the pool starts an agent.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    // the comeback as the daemon composes it: the snapshot repository's selection and the restore's single-node launch
    w.comeback.select.mockImplementation((rigId: string, nodeId: string, logicalId: string) => w.snapshotRepo.selectComebackSnapshot(rigId, nodeId, logicalId));
    w.comeback.launch.mockImplementation((rigId: string, logicalId: string, opts: ComebackLaunchOpts) => w.launchOne(rigId, logicalId, opts));
    w.composeComeback();
    const { attemptId, seq, snapshotId } = await addSettlingAfterDown(w, m);
    const stopped = w.nodeOf(m.rigId, "dev.impl-s1")!;

    // the stop is confirmed: nothing of the attempt runs, and the slot no longer takes room under `max`
    expect(w.stopSeat).toHaveBeenCalledTimes(1);
    expect(w.slots.forModel(m.nodeId).map((s) => [s.slotNumber, s.phase, s.reuseHold])).toEqual([[1, "drained", null]]);
    expect(w.room(m.nodeId, 1)).toBe(1);
    const held = await w.notesOf(m.jobId);
    expect(w.slotsOf(held)).toEqual([{
      slotNumber: 1, nodeId: stopped.id, phase: "drained", attempt: { id: attemptId, status: "running" },
      stop: { cause: "rig_down", seq, result: "stopped" },
    }]);

    // `rig up` does not start the stopped node (created after the down, it is not in the down's snapshot); inside the
    // cooldown since the stop the pool takes no new number
    const up = await w.up(snapshotId!);
    expect(up.ok).toBe(true);
    expect(w.latestOf(stopped.id)?.status).not.toBe("running");
    expect(w.runningAgents(m.rigId)).toBe(0);
    // the `drained` change is the step the cooldown (`cooldown_s`, 60 by default) counts from
    const stepMs = Date.parse(w.slots.forModel(m.nodeId)[0]!.phaseChangedAt);
    w.clock.now = new Date(stepMs + 59_000);
    const cooling = await w.notesOf(m.jobId);
    await w.executor().idle();
    // the room is there and the pool is under its `min`: only the cooldown holds the add (the plan's reason is not in
    // the notes)
    expect(w.room(m.nodeId, 1)).toBe(1);
    expect(cooling.add).toBeUndefined();
    expect(w.slots.forModel(m.nodeId)).toHaveLength(1);
    expect(w.runningAgents(m.rigId)).toBe(0);
    // once the cooldown has passed, the pool is back at its `min`
    w.clock.now = new Date(stepMs + 60_000);
    await w.notesOf(m.jobId);
    await w.executor().idle();
    await w.notesOf(m.jobId);
    await w.executor().idle();
    const running = w.slots.forModel(m.nodeId)
      .filter((s) => s.phase === "live" && s.nodeId !== null && w.latestOf(s.nodeId)?.status === "running");
    expect(running).toHaveLength(1);
    // here the way back is a new number: no snapshot qualifies for a comeback of the stopped node, so the add holds
    // slot 1 (`no_qualifying_snapshot`) and starts slot 2
    expect(w.slots.forModel(m.nodeId).map((s) => [s.slotNumber, s.phase, s.nodeId === stopped.id, s.reuseHold === null ? null : JSON.parse(s.reuseHold).code]))
      .toEqual([[1, "drained", true, "no_qualifying_snapshot"], [2, "live", false, null]]);
    expect(w.latestOf(stopped.id)?.status).not.toBe("running");
    expect(w.runningAgents(m.rigId)).toBe(1);
    expect((await w.notesOf(m.jobId)).held).toBeUndefined();
    expect(w.everyStopExpected()).toBe(true);
  });

  /** An agent's session ends outside the pool, with no `rig down`: its latest session `exited` and, unless `keepPane` (its
   *  process exited, its tmux session still there), its pane gone. */
  function endOutsideThePool(w: ReturnType<typeof stopWorld>, nodeId: string, keepPane = false) {
    const session = w.latestOf(nodeId)!;
    if (!keepPane) w.panes.delete(session.name);
    w.db.prepare("UPDATE sessions SET status = 'exited' WHERE id = ?").run(session.id);
    return session.id;
  }

  /** The pool's one agent added and settled `live` and running, then its session ended outside the pool (see
   *  endOutsideThePool). With `snapshot`, a capture while it ran holds it for a comeback. */
  async function agentGoneOutsideThePool(w: ReturnType<typeof stopWorld>, m: { rigId: string; nodeId: string; jobId: string }, snapshot: boolean, keepPane = false) {
    await w.notesOf(m.jobId);
    await w.executor().idle();
    await w.notesOf(m.jobId);
    const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;
    expect(w.slots.forModel(m.nodeId).map((s) => [s.slotNumber, s.phase, s.reuseHold])).toEqual([[1, "live", null]]);
    expect(w.runningAgents(m.rigId)).toBe(1);
    if (snapshot) w.snapshotCapture.captureSnapshot(m.rigId, "manual");
    return { agent, sessionId: endOutsideThePool(w, agent.id, keepPane) };
  }

  /** The comeback's real select and launch (`launchSingleNode` with the chosen snapshot), composed. */
  function realComeback(w: ReturnType<typeof stopWorld>) {
    w.comeback.select.mockImplementation((rigId: string, nodeId: string, logicalId: string) => w.snapshotRepo.selectComebackSnapshot(rigId, nodeId, logicalId));
    w.comeback.launch.mockImplementation((rigId: string, logicalId: string, opts: ComebackLaunchOpts) => w.launchOne(rigId, logicalId, opts));
    w.composeComeback();
  }

  /** Each slot's number, phase and reuse hold code. */
  const rowsOf = (w: ReturnType<typeof stopWorld>, m: { nodeId: string }) =>
    w.slots.forModel(m.nodeId).map((s) => [s.slotNumber, s.phase, s.reuseHold === null ? null : JSON.parse(s.reuseHold).code]);

  /** The block re-applied with `drain` set, as a re-apply stores it. */
  const setDrain = (w: ReturnType<typeof stopWorld>, m: { nodeId: string }, drain: boolean) => {
    const stored = w.rigRepo.getNodePool(m.nodeId);
    if (!stored || !("spec" in stored)) throw new Error("no stored spec");
    w.rigRepo.setNodePool(m.nodeId, { spec: { ...stored.spec, drain } });
    reconcileSeatPoolNode({ db: w.db, rigRepo: w.rigRepo, jobsRepo: w.jobsRepo, warn: vi.fn() }, m.nodeId);
  };

  /** The clock once the cooldown (`cooldown_s`, 60 by default) since slot `n`'s last change has passed. */
  const pastCooldownOf = (w: ReturnType<typeof stopWorld>, m: { nodeId: string }, n: number) => {
    w.clock.now = new Date(Date.parse(w.slots.forModel(m.nodeId).find((s) => s.slotNumber === n)!.phaseChangedAt) + 60_000);
  };

  it("A pool of one whose only agent's session ends outside the pool, with no `rig down`, gets back to one agent: the slot is `drained` by the confirmed absence, takes no room, and once the cooldown since that drain has passed the pool brings the agent back from a capture that holds its node.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    w.comeback.select.mockImplementation((rigId: string, nodeId: string, logicalId: string) => w.snapshotRepo.selectComebackSnapshot(rigId, nodeId, logicalId));
    w.comeback.launch.mockImplementation((rigId: string, logicalId: string, opts: ComebackLaunchOpts) => w.launchOne(rigId, logicalId, opts));
    w.composeComeback();
    const { agent, sessionId } = await agentGoneOutsideThePool(w, m, true);
    expect(w.room(m.nodeId, 1)).toBe(0);

    // the next evaluation confirms the absence with the checked stop for the recorded session, and frees the room
    const drained = await w.notesOf(m.jobId);
    expect(drained.drains).toEqual([expect.objectContaining({ slotNumber: 1, outcome: "drained", phase: "drained", stop: expect.objectContaining({ result: "absent" }) })]);
    expect(w.stopSeat).toHaveBeenCalledTimes(1);
    expect(w.stopSeat.mock.calls[0]![0].expected).toEqual({ nodeId: agent.id, sessionId });
    expect(w.slots.forModel(m.nodeId).map((s) => [s.slotNumber, s.phase, s.reuseHold])).toEqual([[1, "drained", null]]);
    expect(w.room(m.nodeId, 1)).toBe(1);
    // the `drained` change is the step the cooldown (`cooldown_s`, 60 by default) counts from
    const stepMs = Date.parse(w.slots.forModel(m.nodeId)[0]!.phaseChangedAt);
    w.clock.now = new Date(stepMs + 59_000);
    const cooling = await w.notesOf(m.jobId);
    await w.executor().idle();
    expect(cooling.add).toBeUndefined();
    expect(w.runningAgents(m.rigId)).toBe(0);
    // once it has passed, the pool is back at its `min`: a comeback of slot 1, from the capture that holds its node
    w.clock.now = new Date(stepMs + 60_000);
    await w.notesOf(m.jobId);
    await w.executor().idle();
    await w.notesOf(m.jobId);
    await w.executor().idle();
    expect(w.slots.forModel(m.nodeId).map((s) => [s.slotNumber, s.phase, s.nodeId === agent.id, s.reuseHold])).toEqual([[1, "live", true, null]]);
    expect(w.runningAgents(m.rigId)).toBe(1);
    expect(w.everyStopExpected()).toBe(true);
  });

  it("An agent whose session ended outside the pool, drained with no snapshot to bring it back, frees its room under `max` for a new number: once the cooldown has passed the add takes `-s2`, and once `-s2` ends the same way, the add takes `-s3` (`cooldown_s` paces new numbers; nothing bounds them).", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 2, min: 1 });
    realComeback(w);
    await agentGoneOutsideThePool(w, m, false);
    await w.notesOf(m.jobId);
    expect(rowsOf(w, m)).toEqual([[1, "drained", null]]);

    // the comeback of slot 1 finds no snapshot that holds its node, and the add takes `-s2`
    pastCooldownOf(w, m, 1);
    const first = await w.notesOf(m.jobId);
    await w.executor().idle();
    await w.notesOf(m.jobId);
    expect((first.add as Record<string, unknown>).held).toBeUndefined();
    expect(rowsOf(w, m)).toEqual([[1, "drained", "no_qualifying_snapshot"], [2, "live", null]]);
    expect(w.runningAgents(m.rigId)).toBe(1);

    // `-s2` ends outside the pool too, with no snapshot: neither held slot keeps room, so the add takes `-s3`
    endOutsideThePool(w, w.nodeOf(m.rigId, "dev.impl-s2")!.id);
    await w.notesOf(m.jobId);
    expect(rowsOf(w, m)).toEqual([[1, "drained", "no_qualifying_snapshot"], [2, "drained", null]]);
    pastCooldownOf(w, m, 2);
    const next = await w.notesOf(m.jobId);
    await w.executor().idle();
    await w.notesOf(m.jobId);
    expect((next.add as Record<string, unknown>).held).toBeUndefined();
    expect(rowsOf(w, m)).toEqual([[1, "drained", "no_qualifying_snapshot"], [2, "drained", "no_qualifying_snapshot"], [3, "live", null]]);
    expect(w.runningAgents(m.rigId)).toBe(1);
  });

  it("A pool below its `min` whose agent's session ended outside the pool, with no snapshot to bring it back, still takes a new number within `max`: on `max: 3`, `min: 2`, once the cooldown has passed the add takes `-s3`, and two agents run, as on main, where `-s3` was taken in the evaluation that found `-s2` gone, with no cooldown.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 3, min: 2 });
    realComeback(w);
    for (let i = 0; i < 4 && w.runningAgents(m.rigId) < 2; i++) {
      await w.notesOf(m.jobId);
      await w.executor().idle();
    }
    await w.notesOf(m.jobId);
    expect(rowsOf(w, m)).toEqual([[1, "live", null], [2, "live", null]]);
    expect(w.runningAgents(m.rigId)).toBe(2);

    endOutsideThePool(w, w.nodeOf(m.rigId, "dev.impl-s2")!.id);
    await w.notesOf(m.jobId);
    expect(rowsOf(w, m)).toEqual([[1, "live", null], [2, "drained", null]]);
    pastCooldownOf(w, m, 2);
    const notes = await w.notesOf(m.jobId);
    await w.executor().idle();
    await w.notesOf(m.jobId);
    expect((notes.add as Record<string, unknown>).held).toBeUndefined();
    expect(rowsOf(w, m)).toEqual([[1, "live", null], [2, "drained", "no_qualifying_snapshot"], [3, "live", null]]);
    expect(w.nodeOf(m.rigId, "dev.impl-s3")).toBeDefined();
    expect(w.runningAgents(m.rigId)).toBe(2);
  });

  it("A gone slot with no snapshot takes no room under `max`: on `max: 2`, `min: 2`, with `-s1` running and `-s2` ended outside the pool with no snapshot to bring it back, once the cooldown has passed the add takes `-s3`, and two agents run.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 2, min: 2 });
    realComeback(w);
    for (let i = 0; i < 4 && w.runningAgents(m.rigId) < 2; i++) {
      await w.notesOf(m.jobId);
      await w.executor().idle();
    }
    await w.notesOf(m.jobId);
    expect(rowsOf(w, m)).toEqual([[1, "live", null], [2, "live", null]]);
    endOutsideThePool(w, w.nodeOf(m.rigId, "dev.impl-s2")!.id);
    await w.notesOf(m.jobId);
    expect(rowsOf(w, m)).toEqual([[1, "live", null], [2, "drained", null]]);
    pastCooldownOf(w, m, 2);
    const notes = await w.notesOf(m.jobId);
    await w.executor().idle();
    await w.notesOf(m.jobId);
    await w.executor().idle();
    expect((notes.add as Record<string, unknown>).held).toBeUndefined();
    expect(rowsOf(w, m)).toEqual([[1, "live", null], [2, "drained", "no_qualifying_snapshot"], [3, "live", null]]);
    expect(w.runningAgents(m.rigId)).toBe(2);
  });

  it("Gone slots with no snapshot take no room in the same evaluation either: on `max: 4`, `min: 3`, once `-s2` and `-s3` end with no snapshot, the add takes `-s4` and `-s5`, and three agents run.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 4, min: 3 });
    realComeback(w);
    for (let i = 0; i < 6 && w.runningAgents(m.rigId) < 3; i++) {
      await w.notesOf(m.jobId);
      await w.executor().idle();
    }
    await w.notesOf(m.jobId);
    expect(rowsOf(w, m)).toEqual([[1, "live", null], [2, "live", null], [3, "live", null]]);
    endOutsideThePool(w, w.nodeOf(m.rigId, "dev.impl-s2")!.id);
    endOutsideThePool(w, w.nodeOf(m.rigId, "dev.impl-s3")!.id);
    await w.notesOf(m.jobId);
    expect(rowsOf(w, m)).toEqual([[1, "live", null], [2, "drained", null], [3, "drained", null]]);
    pastCooldownOf(w, m, 3);
    for (let i = 0; i < 3; i++) {
      await w.notesOf(m.jobId);
      await w.executor().idle();
    }
    expect(w.nodeOf(m.rigId, "dev.impl-s4")).toBeDefined();
    expect(w.nodeOf(m.rigId, "dev.impl-s5")).toBeDefined();
    expect(rowsOf(w, m)).toEqual([[1, "live", null], [2, "drained", "no_qualifying_snapshot"], [3, "drained", "no_qualifying_snapshot"], [4, "live", null], [5, "live", null]]);
    expect(w.runningAgents(m.rigId)).toBe(3);
  });

  it("Under `drain`, an agent whose session ends outside the pool is drained as any other, as on main: once the drain is lifted and the cooldown has passed, a `max: 1` pool with no snapshot to bring it back takes `-s2`.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    realComeback(w);
    await w.notesOf(m.jobId);
    await w.executor().idle();
    await w.notesOf(m.jobId);
    expect(rowsOf(w, m)).toEqual([[1, "live", null]]);
    setDrain(w, m, true);
    endOutsideThePool(w, w.nodeOf(m.rigId, "dev.impl-s1")!.id);
    await w.notesOf(m.jobId);
    expect(rowsOf(w, m)).toEqual([[1, "drained", null]]);

    setDrain(w, m, false);
    pastCooldownOf(w, m, 1);
    for (let i = 0; i < 4; i++) {
      await w.notesOf(m.jobId);
      await w.executor().idle();
    }
    expect(w.nodeOf(m.rigId, "dev.impl-s2")).toBeDefined();
    expect(w.runningAgents(m.rigId)).toBe(1);
  });

  it("A gone agent whose first stop is unconfirmed after a kill attempt is stopped again by the next cycle: its slot is `drained`, and with no snapshot to bring it back it takes no room, so once the cooldown has passed a `max: 1` pool takes `-s2`.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    realComeback(w);
    const uncertain = { ok: false as const, code: "stop_uncertain", message: "Checked stop did not complete: the kill was not confirmed.", partialEffect: true };
    let once = true;
    w.stopHooks.result = () => { if (!once) return undefined; once = false; return uncertain; };
    // its process exited, its tmux session still there: the stop tries the kill
    const { agent } = await agentGoneOutsideThePool(w, m, false, true);
    await w.notesOf(m.jobId);
    const slot = w.slots.forModel(m.nodeId)[0]!;
    expect(slot.phase).toBe("draining");
    expect(w.slots.stopOutcome(slot.slotId)).toMatchObject({ result: "unconfirmed", code: "stop_uncertain", partialEffect: true });

    // the next cycle stops the same session again, and the kill succeeds
    await w.notesOf(m.jobId);
    expect(w.stopSeat).toHaveBeenCalledTimes(2);
    expect(rowsOf(w, m)).toEqual([[1, "drained", null]]);
    expect(w.slots.stopOutcome(slot.slotId)).toMatchObject({ result: "stopped" });

    pastCooldownOf(w, m, 1);
    const next = await w.notesOf(m.jobId);
    await w.executor().idle();
    await w.notesOf(m.jobId);
    expect((next.add as Record<string, unknown>).held).toBeUndefined();
    expect(rowsOf(w, m)).toEqual([[1, "drained", "no_qualifying_snapshot"], [2, "live", null]]);
    expect(w.nodeOf(m.rigId, "dev.impl-s2")).toBeDefined();
    expect(w.latestOf(agent.id)?.status).not.toBe("running");
    expect(w.everyStopExpected()).toBe(true);
  });

  /** What an operator's `rig seat launch` of `-s1` leaves on its node: a new session, running, with its pane, and with
   *  `startup` as its startup status. */
  let handPid = 50_000;
  function relaunchByHand(w: ReturnType<typeof stopWorld>, nodeId: string, startup: "ready" | "pending" = "ready") {
    const session = w.sessions.registerSession(nodeId, "dev-impl-s1@pool-rig");
    w.sessions.updateStatus(session.id, "running");
    w.sessions.updateStartupStatus(session.id, startup);
    w.panes.set("dev-impl-s1@pool-rig", handPid += 2);
    return session.id;
  }

  /** `n` evaluations, each followed by the settlement of what it issued. */
  const evaluations = async (w: ReturnType<typeof stopWorld>, m: { jobId: string }, n: number) => {
    for (let i = 0; i < n; i++) {
      await w.notesOf(m.jobId);
      await w.executor().idle();
    }
  };

  it("An agent relaunched by hand during the cooldown after its session ended outside the pool, with no snapshot to bring it back, is not held from its ready session: once the cooldown has passed its slot comes back `live` with no hold and no stop (`already_running`), a later unchanged evaluation leaves it so, no `-s2` is taken, and the agent receives work moved from the model.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    realComeback(w);
    const { agent } = await agentGoneOutsideThePool(w, m, false);
    await w.notesOf(m.jobId);
    const slot = w.slots.forModel(m.nodeId)[0]!;
    expect(rowsOf(w, m)).toEqual([[1, "drained", null]]);

    // during the cooldown, the agent is relaunched by hand: its new session reads ready, and its slot stays `drained`
    relaunchByHand(w, agent.id);
    await evaluations(w, m, 1);
    expect(rowsOf(w, m)).toEqual([[1, "drained", null]]);

    pastCooldownOf(w, m, 1);
    const back = await w.notesOf(m.jobId);
    await w.executor().idle();
    expect((back.add as Record<string, unknown>).comebacks).toEqual([{ slotNumber: 1, logicalId: "dev.impl-s1", nodeId: agent.id, code: "already_running" }]);
    expect((back.add as Record<string, unknown>).held).toBeUndefined();
    expect(rowsOf(w, m)).toEqual([[1, "live", null]]);
    expect(w.slots.stopOutcome(slot.slotId)).toBeNull();
    expect(w.comeback.launch).not.toHaveBeenCalled();
    // a later evaluation with nothing changed leaves the slot `live`, with no hold
    const unchanged = await w.notesOf(m.jobId);
    await w.executor().idle();
    expect(unchanged.add).toBeUndefined();
    expect(rowsOf(w, m)).toEqual([[1, "live", null]]);
    expect(w.nodeOf(m.rigId, "dev.impl-s2")).toBeUndefined();
    expect(w.runningAgents(m.rigId)).toBe(1);
    // and the agent, at its prompt, receives a row sent to the model
    w.idleAt.add(agent.id);
    const { qitemId } = await w.queue.create({ sourceSession: "lead@pool-rig", destinationSession: "dev-impl@pool-rig", body: "work", nudge: false });
    const work = await w.notesOf(m.jobId);
    await w.executor().idle();
    expect(work.moved).toEqual([{ qitemId, from: "dev-impl@pool-rig", to: "dev-impl-s1@pool-rig" }]);
    expect(w.queue.getById(qitemId)!.destinationSession).toBe("dev-impl-s1@pool-rig");
    expect(rowsOf(w, m)).toEqual([[1, "live", null]]);
  });

  it("A gone agent's slot whose comeback is held `conflicting_occupants` stays held when its agent was relaunched by hand during the cooldown: only a slot with no qualifying snapshot comes back `live` (`already_running`), so on `max: 1` the add takes `-s2`.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    w.comeback.select.mockImplementation((rigId: string, nodeId: string, logicalId: string) => {
      const s = w.snapshotRepo.selectComebackSnapshot(rigId, nodeId, logicalId);
      return { ...s, chosen: null, conflict: { snapshotId: "snap-x", candidateIds: ["a", "b"] } };
    });
    w.comeback.launch.mockImplementation((rigId: string, logicalId: string, opts: ComebackLaunchOpts) => w.launchOne(rigId, logicalId, opts));
    w.composeComeback();
    const { agent } = await agentGoneOutsideThePool(w, m, false);
    await w.notesOf(m.jobId);
    expect(rowsOf(w, m)).toEqual([[1, "drained", null]]);
    relaunchByHand(w, agent.id);
    pastCooldownOf(w, m, 1);
    const notes = await w.notesOf(m.jobId);
    await w.executor().idle();
    expect(rowsOf(w, m)).toEqual([[1, "drained", "conflicting_occupants"], [2, "live", null]]);
    expect(JSON.stringify((notes.add as Record<string, unknown>).comebacks)).not.toContain("already_running");
  });

  it("A drained slot whose only ready session is the one the pool's drain stopped is never brought back `live` from it: an agent drained when its executor was confirmed stopped, its session still recorded running and ready, is held `no_qualifying_snapshot` from that session once a newer identity verdict no longer confirms the stop, with no `already_running`.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    realComeback(w);
    await evaluations(w, m, 1);
    await w.notesOf(m.jobId);
    expect(rowsOf(w, m)).toEqual([[1, "live", null]]);
    const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;
    const session = w.latestOf(agent.id)!;
    expect(w.db.prepare("SELECT status, startup_status AS startup FROM sessions WHERE id = ?").get(session.id)).toEqual({ status: "running", startup: "ready" });
    const pane = (w.db.prepare("SELECT tmux_pane FROM bindings WHERE node_id = ?").get(agent.id) as { tmux_pane: string | null } | undefined)?.tmux_pane ?? null;
    const identity = new SeatIdentityStore(w.db);
    // its pane exits while its session is still recorded running and ready, and the identity sweep confirms its
    // executor stopped (`pane_exited`): the gone drain's stop finds the session absent and leaves its record as it was
    w.panes.delete(session.name);
    identity.upsert({
      nodeId: agent.id, sessionName: session.name, verdict: "pane_missing", reason: "pane_exited", evidenceSource: "tmux_session",
      evidence: { registeredPane: pane, observedPid: null, observedCommand: null, matchedLayer: null },
      observedAt: new Date(Date.now() + 1000).toISOString(),
    });
    expect(w.deps().confirmedStopped(agent.id)).toBe(true);
    await w.notesOf(m.jobId);
    const slot = w.slots.forModel(m.nodeId)[0]!;
    expect(rowsOf(w, m)).toEqual([[1, "drained", null]]);
    expect(w.slots.stopOutcome(slot.slotId)).toMatchObject({ result: "absent", code: "session_not_live", sessionId: session.id });
    expect(w.db.prepare("SELECT status, startup_status AS startup FROM sessions WHERE id = ?").get(session.id)).toEqual({ status: "running", startup: "ready" });

    // a newer verdict for the node no longer confirms the stop (tmux unavailable for that seat in a later sweep)
    identity.upsert(tmuxUnavailableIdentity({
      nodeId: agent.id, runtime: "claude-code", sessionName: session.name, registeredPane: pane,
      observedAt: new Date(Date.now() + 2000).toISOString(), db: w.db,
    }));
    expect(w.deps().confirmedStopped(agent.id)).toBe(false);
    expect(w.latestOf(agent.id)?.id).toBe(session.id);
    pastCooldownOf(w, m, 1);
    const notes = await w.notesOf(m.jobId);
    await w.executor().idle();
    expect(rowsOf(w, m)[0]).toEqual([1, "drained", "no_qualifying_snapshot"]);
    expect(w.attemptResult(m.nodeId)).toMatchObject({ held: true, sessionId: session.id });
    expect(JSON.stringify((notes.add as Record<string, unknown>).comebacks)).not.toContain("already_running");
  });

  it("On `max: 2`, an agent relaunched by hand during the cooldown after its session ended outside the pool, with no snapshot to bring it back, comes back `live` once the cooldown has passed, and no `-s2` is taken.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 2, min: 1 });
    realComeback(w);
    const { agent } = await agentGoneOutsideThePool(w, m, false);
    await w.notesOf(m.jobId);
    expect(rowsOf(w, m)).toEqual([[1, "drained", null]]);
    relaunchByHand(w, agent.id);
    pastCooldownOf(w, m, 1);
    await evaluations(w, m, 3);
    expect(rowsOf(w, m)).toEqual([[1, "live", null]]);
    expect(w.nodeOf(m.rigId, "dev.impl-s2")).toBeUndefined();
    expect(w.runningAgents(m.rigId)).toBe(1);
  });

  it("Under `drain`: an agent whose session ended outside the pool, drained under `drain: true` as on main, and relaunched by hand once the drain is lifted, during the cooldown, comes back `live` once the cooldown has passed, and a `max: 1` pool takes no `-s2`.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    realComeback(w);
    await evaluations(w, m, 1);
    await w.notesOf(m.jobId);
    expect(rowsOf(w, m)).toEqual([[1, "live", null]]);
    const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;
    setDrain(w, m, true);
    endOutsideThePool(w, agent.id);
    await w.notesOf(m.jobId);
    expect(rowsOf(w, m)).toEqual([[1, "drained", null]]);

    setDrain(w, m, false);
    relaunchByHand(w, agent.id);
    pastCooldownOf(w, m, 1);
    await evaluations(w, m, 3);
    expect(rowsOf(w, m)).toEqual([[1, "live", null]]);
    expect(w.nodeOf(m.rigId, "dev.impl-s2")).toBeUndefined();
    expect(w.runningAgents(m.rigId)).toBe(1);
  });

  it("A drained slot whose node's latest session reads running and ready while its executor is confirmed stopped is not brought back `live`: with no snapshot to bring it back it is held `no_qualifying_snapshot` and stays so across three evaluations.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    realComeback(w);
    const { agent } = await agentGoneOutsideThePool(w, m, false);
    await w.notesOf(m.jobId);
    expect(rowsOf(w, m)).toEqual([[1, "drained", null]]);
    // a session recorded running and ready, whose executor the identity sweep then confirms stopped (`pane_exited`)
    relaunchByHand(w, agent.id);
    const pane = (w.db.prepare("SELECT tmux_pane FROM bindings WHERE node_id = ?").get(agent.id) as { tmux_pane: string | null } | undefined)?.tmux_pane ?? null;
    new SeatIdentityStore(w.db).upsert({
      nodeId: agent.id, sessionName: "dev-impl-s1@pool-rig", verdict: "pane_missing", reason: "pane_exited", evidenceSource: "tmux_session",
      evidence: { registeredPane: pane, observedPid: null, observedCommand: null, matchedLayer: null },
      observedAt: new Date(Date.now() + 1000).toISOString(),
    });
    expect(w.deps().confirmedStopped(agent.id)).toBe(true);

    pastCooldownOf(w, m, 1);
    for (let i = 0; i < 3; i++) {
      await evaluations(w, m, 1);
      expect(rowsOf(w, m)[0]).toEqual([1, "drained", "no_qualifying_snapshot"]);
    }
  });

  it("An agent relaunched by hand after its slot's comeback was held `no_qualifying_snapshot` is a later change: the next evaluation brings the slot back `live` with no hold. The held slot took no room, so a `max: 1` pool took `-s2` in the evaluation that held it, and both agents run.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    realComeback(w);
    const { agent } = await agentGoneOutsideThePool(w, m, false);
    await w.notesOf(m.jobId);
    pastCooldownOf(w, m, 1);
    await evaluations(w, m, 1);
    expect(rowsOf(w, m)).toEqual([[1, "drained", "no_qualifying_snapshot"], [2, "live", null]]);
    expect(w.runningAgents(m.rigId)).toBe(1);

    relaunchByHand(w, agent.id);
    await evaluations(w, m, 1);
    expect(rowsOf(w, m)).toEqual([[1, "live", null], [2, "live", null]]);
    await evaluations(w, m, 2);
    expect(rowsOf(w, m)).toEqual([[1, "live", null], [2, "live", null]]);
    expect(w.runningAgents(m.rigId)).toBe(2);
  });

  it("An agent relaunched by hand during the cooldown whose session is still starting when its slot's comeback finds no qualifying snapshot is held from that session: the slot stays `drained` and held (taking no room, so a `max: 1` pool takes `-s2`), and once that session reads ready the next evaluation brings it back `live` with no hold.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    realComeback(w);
    const { agent } = await agentGoneOutsideThePool(w, m, false);
    await w.notesOf(m.jobId);
    const sessionId = relaunchByHand(w, agent.id, "pending");
    pastCooldownOf(w, m, 1);
    await evaluations(w, m, 2);
    expect(rowsOf(w, m)).toEqual([[1, "drained", "no_qualifying_snapshot"], [2, "live", null]]);

    w.sessions.updateStartupStatus(sessionId, "ready");
    await evaluations(w, m, 1);
    expect(rowsOf(w, m)).toEqual([[1, "live", null], [2, "live", null]]);
    await evaluations(w, m, 2);
    expect(rowsOf(w, m)).toEqual([[1, "live", null], [2, "live", null]]);
  });

  it("In a pool that isn't draining, a free agent stopped on purpose (`rig seat stop`) is not gone: its slot stays `live` and keeps its room, and across evaluations past the cooldown the pool stops nothing, brings nothing back and adds nothing, so a `max: 1` pool takes no `-s2`.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    realComeback(w);
    await evaluations(w, m, 1);
    await w.notesOf(m.jobId);
    expect(rowsOf(w, m)).toEqual([[1, "live", null]]);
    const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;
    w.snapshotCapture.captureSnapshot(m.rigId, "manual");
    // `rig seat stop` on it, through the real seat lifecycle service with no `expected` (the CLI's path)
    const session = w.latestOf(agent.id)!;
    const service = new SeatLifecycleService({ db: w.db, rigRepo: w.rigRepo, sessionRegistry: w.sessions, eventBus: w.bus, tmuxAdapter: w.tmux });
    expect(await service.stopSeat({ seatRef: session.name, reason: "operator" })).toMatchObject({ ok: true });
    expect(w.panes.has(session.name)).toBe(false);
    expect(w.sessionOf(session.id)).toMatchObject({ status: "exited", onPurpose: 1 });

    const notes = await w.notesOf(m.jobId);
    expect(notes.drains).toBeUndefined();
    expect(notes.notConfirmedGone).toBeUndefined();
    pastCooldownOf(w, m, 1);
    await evaluations(w, m, 3);
    expect(rowsOf(w, m)).toEqual([[1, "live", null]]);
    expect(w.room(m.nodeId, 1)).toBe(0);
    expect(w.stopSeat).not.toHaveBeenCalled();
    expect(w.comeback.launch).not.toHaveBeenCalled();
    expect(w.nodeOf(m.rigId, "dev.impl-s2")).toBeUndefined();
    expect(w.runningAgents(m.rigId)).toBe(0);
  });

  it("Under `drain`, a free agent stopped on purpose (`rig seat stop`) is drained as any other, as on main: its slot is `drained` by the confirmed absence.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    realComeback(w);
    await evaluations(w, m, 1);
    await w.notesOf(m.jobId);
    expect(rowsOf(w, m)).toEqual([[1, "live", null]]);
    const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;
    setDrain(w, m, true);
    const session = w.latestOf(agent.id)!;
    w.panes.delete(session.name);
    w.sessions.markIntentionallyStopped(session.id);
    w.sessions.clearBinding(agent.id);

    const notes = await w.notesOf(m.jobId);
    expect(notes.drains).toEqual([expect.objectContaining({ slotNumber: 1, outcome: "drained", phase: "drained", stop: expect.objectContaining({ result: "absent" }) })]);
    expect(w.stopSeat).toHaveBeenCalledTimes(1);
    expect(rowsOf(w, m)).toEqual([[1, "drained", null]]);
  });

  it("A free agent stopped on purpose (`rig seat stop`) after an evaluation read it gone, before the pool took its lifecycle lease, is not drained: the pool stops nothing, its slot is `live` again and keeps its room, reported `left` with `stopped_on_purpose`.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    realComeback(w);
    // its process exited, its tmux session still there, so `rig seat stop` still has a session to kill
    const { agent, sessionId } = await agentGoneOutsideThePool(w, m, false, true);
    const session = w.latestOf(agent.id)!;
    let once = true;
    w.hooks.lifecycle = (ids) => {
      if (!once || !ids.includes(agent.id)) return;
      once = false;
      // what `rig seat stop` leaves, run once the evaluation read the agent gone and before the pool holds its lease
      w.panes.delete(session.name);
      w.sessions.markIntentionallyStopped(sessionId);
      w.sessions.clearBinding(agent.id);
    };
    const notes = await w.notesOf(m.jobId);
    expect(once).toBe(false);
    expect(notes.drains).toEqual([{ slotNumber: 1, session: session.name, phase: "live", outcome: "left", code: "stopped_on_purpose" }]);
    expect(w.stopSeat).not.toHaveBeenCalled();
    expect(rowsOf(w, m)).toEqual([[1, "live", null]]);
    expect(w.room(m.nodeId, 1)).toBe(0);
    pastCooldownOf(w, m, 1);
    await evaluations(w, m, 2);
    expect(rowsOf(w, m)).toEqual([[1, "live", null]]);
    expect(w.stopSeat).not.toHaveBeenCalled();
    expect(w.nodeOf(m.rigId, "dev.impl-s2")).toBeUndefined();
  });

  it("Variant with the node already created: the down waits for the launch's lease and kills the session first, the pool's stop gets `session_not_live`, and the slot is `drained`, its session stopped on purpose by the down, and is reported `absent`, not as a successful stop.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    // the add's launch is held after its node is created, under the launch's lifecycle lease
    const launching = deferred();
    const gate = deferred();
    w.launchHarness.mockImplementationOnce(async () => { launching.resolve(); await gate.promise; return { ok: true as const, resumeToken: "00000000-0000-4000-8000-000000000088", resumeType: "claude_id" }; });
    let downDone: Promise<unknown> | undefined;
    w.hooks.afterAdd = async () => { await downDone; };
    const issued = await w.notesOf(m.jobId);
    const attemptId = (issued.add as { issued: Array<{ attempt: { id: string } }> }).issued[0]!.attempt.id;
    await launching.promise;
    const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;
    downDone = w.down(m.rigId);
    await settle();
    // the down waits for the launch's lease
    expect(w.events(m.rigId, "rig.stopped")).toEqual([]);
    gate.resolve();
    await downDone;
    await w.executor().idle();
    const seq = w.events(m.rigId, "rig.stopped").at(-1)!;

    const expected = w.attemptResult(m.nodeId);
    expect(expected).toEqual({ nodeId: agent.id, sessionId: expect.any(String) });
    expect(w.stopSeat).toHaveBeenCalledTimes(1);
    expect(w.stopSeat.mock.calls[0]![0].expected).toEqual(expected);
    expect(w.sessionOf(expected.sessionId as string)).toMatchObject({ status: "exited", onPurpose: 1 });
    const notes = await w.notesOf(m.jobId);
    const stop = { cause: "rig_down", seq, result: "absent", code: "session_not_live", message: expect.stringContaining("is absent in tmux") };
    expect(notes.settled).toEqual([{ slotNumber: 1, logicalId: "dev.impl-s1", nodeId: agent.id, attempt: { id: attemptId, status: "running" }, stop }]);
    expect(w.slotsOf(notes)).toEqual([{ slotNumber: 1, nodeId: agent.id, phase: "drained", attempt: { id: attemptId, status: "running" }, stop }]);
    expect(w.everyStopExpected()).toBe(true);
  });

  it("A `rig up` issued right after the compensating stop leaves the stopped slot `drained` (its node, created after the down, is not in the down's snapshot), and after the cooldown the pool is back at one agent.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    w.comeback.select.mockImplementation((rigId: string, nodeId: string, logicalId: string) => w.snapshotRepo.selectComebackSnapshot(rigId, nodeId, logicalId));
    w.comeback.launch.mockImplementation((rigId: string, logicalId: string, opts: ComebackLaunchOpts) => w.launchOne(rigId, logicalId, opts));
    w.composeComeback();
    // the C88 add: held before its materialize, `rig down`, then let go; its node is not in the down's snapshot
    const gate = deferred();
    w.hooks.beforeAdd = () => gate.promise;
    await w.notesOf(m.jobId);
    const { snapshotId } = await w.down(m.rigId);
    // a `rig up` issued from the test, outside the pool's lease, as soon as the checked stop returns
    const stopReturned = deferred();
    w.stopHooks.after = () => { stopReturned.resolve(); };
    gate.resolve();
    await stopReturned.promise;
    const upDone = w.up(snapshotId!);
    await w.executor().idle();
    expect(w.stopSeat).toHaveBeenCalledTimes(1);
    expect((await upDone).ok).toBe(true);
    const stopped = w.nodeOf(m.rigId, "dev.impl-s1")!;

    // the slot stays `drained`, with no agent, and the stop is reported a successful one
    expect(w.slots.forModel(m.nodeId).map((s) => [s.slotNumber, s.phase, s.reuseHold])).toEqual([[1, "drained", null]]);
    expect(w.slotsOf(await w.notesOf(m.jobId))[0]!.stop).toMatchObject({ cause: "rig_down", result: "stopped" });
    expect(w.runningAgents(m.rigId)).toBe(0);
    // after the cooldown the pool is back at its `min`, by a new number (no snapshot qualifies for the stopped node)
    w.clock.now = new Date(Date.parse(w.slots.forModel(m.nodeId)[0]!.phaseChangedAt) + 60_000);
    await w.notesOf(m.jobId);
    await w.executor().idle();
    await w.notesOf(m.jobId);
    await w.executor().idle();
    expect(w.slots.forModel(m.nodeId).map((s) => [s.slotNumber, s.phase, s.nodeId === stopped.id])).toEqual([[1, "drained", true], [2, "live", false]]);
    expect(w.runningAgents(m.rigId)).toBe(1);
    expect(w.everyStopExpected()).toBe(true);
  });

  it("A `rig up` that read the node's target before the compensating stop's kill cleared its binding is refused by the guard (`guard_target_changed`) before it restores anything; the same `rig up` run again reads the slot `drained` and keeps the stopped node down (`keptDown`), and after the cooldown the pool is back at one agent.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    w.comeback.select.mockImplementation((rigId: string, nodeId: string, logicalId: string) => w.snapshotRepo.selectComebackSnapshot(rigId, nodeId, logicalId));
    w.comeback.launch.mockImplementation((rigId: string, logicalId: string, opts: ComebackLaunchOpts) => w.launchOne(rigId, logicalId, opts));
    w.composeComeback();
    // the C88 add, its node bound to a pane; the checked stop waits for the test before its kill
    const gate = deferred();
    w.hooks.beforeAdd = () => gate.promise;
    await w.notesOf(m.jobId);
    const { snapshotId } = await w.down(m.rigId);
    const inStop = deferred();
    const kill = deferred();
    w.stopHooks.before = () => { inStop.resolve(); return kill.promise; };
    gate.resolve();
    await inStop.promise;
    const stopped = w.nodeOf(m.rigId, "dev.impl-s1")!;
    expect(w.db.prepare("SELECT count(*) AS n FROM bindings WHERE node_id = ?").get(stopped.id)).toEqual({ n: 1 });
    // a `rig up` issued from the test while the stop runs: it waits for the node's lease, its target read before the wait
    const upDone = w.up(snapshotId!).then(() => null, (error: unknown) => error as { code?: string });
    await settle();
    kill.resolve();
    expect((await upDone)?.code).toBe("guard_target_changed");
    await w.executor().idle();
    // refused before it restores anything: no restore event, and the slot is `drained` as the pool recorded it
    expect(w.events(m.rigId, "restore.started")).toEqual([]);
    expect(w.events(m.rigId, "restore.completed")).toEqual([]);
    expect(w.stopSeat).toHaveBeenCalledTimes(1);
    expect(w.slots.forModel(m.nodeId).map((s) => [s.slotNumber, s.phase, s.reuseHold])).toEqual([[1, "drained", null]]);
    expect(w.runningAgents(m.rigId)).toBe(0);
    expect(w.slotsOf(await w.notesOf(m.jobId))[0]!.stop).toMatchObject({ cause: "rig_down", result: "stopped" });

    // the same `rig up` again: it completes, reads the slot `drained` and keeps the stopped node down
    const again = await w.up(snapshotId!);
    expect(again.ok).toBe(true);
    expect((again as { result: { keptDown?: Array<{ logicalId: string }> } }).result.keptDown?.map((n) => n.logicalId)).toEqual(["dev.impl-s1"]);
    expect(w.latestOf(stopped.id)?.status).not.toBe("running");
    expect(w.runningAgents(m.rigId)).toBe(0);
    // after the cooldown the pool is back at its `min`, by a new number
    w.clock.now = new Date(Date.parse(w.slots.forModel(m.nodeId)[0]!.phaseChangedAt) + 60_000);
    await w.notesOf(m.jobId);
    await w.executor().idle();
    await w.notesOf(m.jobId);
    await w.executor().idle();
    expect(w.slots.forModel(m.nodeId).map((s) => [s.slotNumber, s.phase, s.nodeId === stopped.id])).toEqual([[1, "drained", true], [2, "live", false]]);
    expect(w.runningAgents(m.rigId)).toBe(1);
    expect(w.everyStopExpected()).toBe(true);
  });

  it("With the node in the down's snapshot, a `rig up` issued once the compensating stop returned, before the pool records it, waits for the node's lifecycle lease: it reads the slot `drained` and keeps that node down (`keptDown`), and after the cooldown the pool is back at one agent.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    w.comeback.select.mockImplementation((rigId: string, nodeId: string, logicalId: string) => w.snapshotRepo.selectComebackSnapshot(rigId, nodeId, logicalId));
    w.comeback.launch.mockImplementation((rigId: string, logicalId: string, opts: ComebackLaunchOpts) => w.launchOne(rigId, logicalId, opts));
    w.composeComeback();
    // the Variant's add: its node created, its launch held under the launch's lease while `rig down` waits for it
    const launching = deferred();
    const gate = deferred();
    w.launchHarness.mockImplementationOnce(async () => { launching.resolve(); await gate.promise; return { ok: true as const, resumeToken: TOKEN, resumeType: "claude_id" }; });
    let downDone: ReturnType<typeof w.down> | undefined;
    w.hooks.afterAdd = async () => { await downDone; };
    // the pool stays under the node's lease once the checked stop returns, until the test lets it record the stop
    const stopReturned = deferred();
    const record = deferred();
    w.stopHooks.after = () => { stopReturned.resolve(); return record.promise; };
    await w.notesOf(m.jobId);
    await launching.promise;
    const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;
    downDone = w.down(m.rigId);
    await settle();
    gate.resolve();
    const { snapshotId } = await downDone;
    const seq = w.events(m.rigId, "rig.stopped").at(-1)!;
    await stopReturned.promise;
    // a `rig up` issued from the test, outside the pool's lease, before the stop is recorded: it runs nothing yet
    const upDone = w.up(snapshotId!);
    await settle();
    expect(w.events(m.rigId, "restore.started")).toEqual([]);
    expect(w.slots.forModel(m.nodeId).map((s) => s.phase)).toEqual(["live"]);
    record.resolve();
    const up = await upDone;
    await w.executor().idle();
    expect(w.stopSeat).toHaveBeenCalledTimes(1);
    expect(up.ok).toBe(true);

    // the restore read the slot `drained` and kept its node down
    expect((up as { result: { keptDown?: Array<{ logicalId: string }> } }).result.keptDown?.map((n) => n.logicalId)).toEqual(["dev.impl-s1"]);
    expect(w.slots.forModel(m.nodeId).map((s) => [s.slotNumber, s.phase, s.reuseHold])).toEqual([[1, "drained", null]]);
    // the stop as recorded: `absent`, the down having killed the session first
    expect(w.slotsOf(await w.notesOf(m.jobId))[0]!.stop).toEqual({ cause: "rig_down", seq, result: "absent", code: "session_not_live", message: expect.stringContaining("is absent in tmux") });
    expect(w.runningAgents(m.rigId)).toBe(0);
    // after the cooldown the pool is back at its `min`, with one agent
    w.clock.now = new Date(Date.parse(w.slots.forModel(m.nodeId)[0]!.phaseChangedAt) + 60_000);
    await w.notesOf(m.jobId);
    await w.executor().idle();
    await w.notesOf(m.jobId);
    await w.executor().idle();
    // here by a comeback of slot 1: the down's snapshot qualifies for its node
    expect(w.slots.forModel(m.nodeId).map((s) => [s.slotNumber, s.phase, s.nodeId === agent.id, s.reuseHold])).toEqual([[1, "live", true, null]]);
    expect(w.runningAgents(m.rigId)).toBe(1);
    expect(w.everyStopExpected()).toBe(true);
  });

  it("With the node in the down's snapshot, a `rig up` that completes before the add settles relaunches the node: the pool stops nothing, and one agent runs.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    // the Variant's add, and a whole `rig up` between the down and the add's settlement
    const launching = deferred();
    const gate = deferred();
    w.launchHarness.mockImplementationOnce(async () => { launching.resolve(); await gate.promise; return { ok: true as const, resumeToken: TOKEN, resumeType: "claude_id" }; });
    let downDone: ReturnType<typeof w.down> | undefined;
    let upOk: boolean | undefined;
    w.hooks.afterAdd = async () => { const { snapshotId } = await downDone!; upOk = (await w.up(snapshotId!)).ok; };
    const issued = await w.notesOf(m.jobId);
    const attemptId = (issued.add as { issued: Array<{ attempt: { id: string } }> }).issued[0]!.attempt.id;
    await launching.promise;
    const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;
    downDone = w.down(m.rigId);
    await settle();
    gate.resolve();
    await downDone;
    await w.executor().idle();
    expect(upOk).toBe(true);
    expect(w.events(m.rigId, "restore.completed").at(-1)!).toBeGreaterThan(w.events(m.rigId, "rig.stopped").at(-1)!);

    // the `rig up` completed after the down: nothing is stopped, and the relaunched agent runs in slot 1
    expect(w.stopSeat).not.toHaveBeenCalled();
    expect(w.latestOf(agent.id)).toMatchObject({ status: "running" });
    const notes = await w.notesOf(m.jobId);
    expect(w.slotsOf(notes)).toEqual([{ slotNumber: 1, nodeId: agent.id, phase: "live", attempt: { id: attemptId, status: "running" } }]);
    w.clock.now = new Date(w.clock.now.getTime() + 3_600_000);
    await w.notesOf(m.jobId);
    await w.executor().idle();
    expect(w.slots.forModel(m.nodeId).map((s) => [s.slotNumber, s.phase])).toEqual([[1, "live"]]);
    expect(w.runningAgents(m.rigId)).toBe(1);
  });

  it("With the node in the down's snapshot, a `rig up` still in flight when the compensating stop asks for the node's lease relaunches the node first: the guard refuses the lease (its target changed), the pool sees the `rig up` completed and stops nothing, and one agent runs.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    // the Variant's add; its settlement waits for the test
    const launching = deferred();
    const gate = deferred();
    const settleAdd = deferred();
    w.launchHarness.mockImplementationOnce(async () => { launching.resolve(); await gate.promise; return { ok: true as const, resumeToken: TOKEN, resumeType: "claude_id" }; });
    let downDone: ReturnType<typeof w.down> | undefined;
    w.hooks.afterAdd = async () => { await downDone; await settleAdd.promise; };
    const issued = await w.notesOf(m.jobId);
    const attemptId = (issued.add as { issued: Array<{ attempt: { id: string } }> }).issued[0]!.attempt.id;
    await launching.promise;
    const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;
    downDone = w.down(m.rigId);
    await settle();
    gate.resolve();
    const { snapshotId } = await downDone;
    // a `rig up` issued from the test holds the rig's lifecycle leases while it relaunches the node
    const creating = deferred();
    const created = deferred();
    vi.mocked(w.upTmux.createSession).mockImplementationOnce(async () => { creating.resolve(); await created.promise; return { ok: true as const }; });
    const upDone = w.up(snapshotId!);
    await creating.promise;
    // the add settles running after the down: its compensating stop asks for the node's lease while the `rig up` holds it
    settleAdd.resolve();
    await settle();
    expect(w.events(m.rigId, "restore.completed")).toEqual([]);
    created.resolve();
    expect((await upDone).ok).toBe(true);
    await w.executor().idle();

    // nothing is stopped: the relaunched agent runs in slot 1, with no hold and no `stop`
    expect(w.stopSeat).not.toHaveBeenCalled();
    expect(w.latestOf(agent.id)).toMatchObject({ status: "running" });
    expect(w.slots.forModel(m.nodeId).map((s) => [s.slotNumber, s.phase, s.reuseHold])).toEqual([[1, "live", null]]);
    expect(w.slotsOf(await w.notesOf(m.jobId))).toEqual([{ slotNumber: 1, nodeId: agent.id, phase: "live", attempt: { id: attemptId, status: "running" } }]);
    expect(w.runningAgents(m.rigId)).toBe(1);
  });

  it("Under the node's lease the pool reads the slot again: a stop another daemon process recorded while the pool waited for the lease is not made again.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    const other = { cause: "rig_down", result: "absent", code: "session_not_live", message: "recorded by another process" };
    const { nodeId } = await stopWaitingForLease(w, m, ({ slotId, attemptId, seq }) => {
      expect(w.slots.recordCompensatingStop({ slotId, attemptId, holdCode: "compensating_stop", hold: null, stop: { ...other, seq }, drainedAt: w.clock.now.toISOString() })).toBe(true);
    });
    expect(w.stopSeat).not.toHaveBeenCalled();
    expect(w.slots.forModel(m.nodeId).map((s) => [s.slotNumber, s.nodeId === nodeId, s.phase, s.reuseHold])).toEqual([[1, true, "drained", null]]);
    expect(w.slotsOf(await w.notesOf(m.jobId))[0]!.stop).toMatchObject({ message: "recorded by another process" });
  });

  it("A `restore.completed` recorded while the pool waits for the node's lease (the guard's target unchanged) is read again under the lease: nothing is stopped, and the slot is `live` with no hold and no `stop`.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    await stopWaitingForLease(w, m, () => {
      w.bus.emit({ type: "restore.completed", rigId: m.rigId, snapshotId: "snap-up", result: { rigResult: "fully_restored", nodes: [] } } as unknown as Parameters<typeof w.bus.emit>[0]);
    });
    expect(w.stopSeat).not.toHaveBeenCalled();
    expect(w.slots.forModel(m.nodeId).map((s) => [s.slotNumber, s.phase, s.reuseHold])).toEqual([[1, "live", null]]);
    expect(w.slotsOf(await w.notesOf(m.jobId))[0]!.stop).toBeUndefined();
  });

  it("A job stopped while the pool waits for the node's lease is read again under the lease: nothing is stopped, and the stop stays `unconfirmed` and held, with `job_stopped`.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    const { nodeId, seq } = await stopWaitingForLease(w, m, () => {
      expect(w.jobsRepo.stop(m.jobId).state).toBe("stopped");
    });
    expect(w.stopSeat).not.toHaveBeenCalled();
    const slot = w.slots.forModel(m.nodeId)[0]!;
    expect(slot.nodeId).toBe(nodeId);
    expect([slot.phase, JSON.parse(slot.reuseHold!).code]).toEqual(["live", "compensating_stop"]);
    expect(JSON.parse(slot.attemptOutcome!).stop).toMatchObject({ cause: "rig_down", seq, result: "unconfirmed", code: "job_stopped" });
  });

  it("A job stopped once the checked stop runs is read again at its final step: nothing is killed, and the stop stays `unconfirmed` and held, with `job_stopped`.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    w.stopHooks.before = () => { w.jobsRepo.stop(m.jobId); };
    const { seq } = await addSettlingAfterDown(w, m);
    const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;
    expect(w.stopSeat).toHaveBeenCalledTimes(1);
    expect(w.panes.has("dev-impl-s1@pool-rig")).toBe(true);
    expect(w.latestOf(agent.id)).toMatchObject({ status: "running" });
    const slot = w.slots.forModel(m.nodeId)[0]!;
    expect([slot.phase, JSON.parse(slot.reuseHold!).code]).toEqual(["live", "compensating_stop"]);
    expect(JSON.parse(slot.attemptOutcome!).stop).toMatchObject({ cause: "rig_down", seq, result: "unconfirmed", code: "job_stopped" });
    expect(w.everyStopExpected()).toBe(true);
  });

  it("A stop that finds the session absent returns before its final step; a `restore.completed` recorded meanwhile leaves that absence standing: nothing of the attempt runs, and the slot is `drained` with the `absent` stop.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    w.stopHooks.before = () => {
      // the attempt's session ends, and a `rig up` completes, while the stop runs
      w.panes.delete("dev-impl-s1@pool-rig");
      w.bus.emit({ type: "restore.completed", rigId: m.rigId, snapshotId: "snap-up", result: { rigResult: "fully_restored", nodes: [] } } as unknown as Parameters<typeof w.bus.emit>[0]);
    };
    const { attemptId, seq } = await addSettlingAfterDown(w, m);
    const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;

    expect(w.stopSeat).toHaveBeenCalledTimes(1);
    expect(w.slots.forModel(m.nodeId)[0]!.reuseHold).toBeNull();
    expect(w.slotsOf(await w.notesOf(m.jobId))).toEqual([{
      slotNumber: 1, nodeId: agent.id, phase: "drained", attempt: { id: attemptId, status: "running" },
      stop: { cause: "rig_down", seq, result: "absent", code: "session_not_live", message: expect.any(String) },
    }]);
  });

  it("A lease the guard refuses (the node's target changed while the pool waited, with no `rig up`) stops nothing: the stop stays `unconfirmed` and held, with the guard's code, and a later cycle makes it.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    const { seq } = await stopWaitingForLease(w, m, ({ nodeId }) => {
      // the node gets a pane binding it did not have: the guard's target is no longer the one the pool read
      expect(w.db.prepare("INSERT INTO bindings (id, node_id, tmux_pane) VALUES ('binding-moved', ?, '%99')").run(nodeId).changes).toBe(1);
    });
    expect(w.stopSeat).not.toHaveBeenCalled();
    const slot = w.slots.forModel(m.nodeId)[0]!;
    expect([slot.phase, JSON.parse(slot.reuseHold!).code]).toEqual(["live", "compensating_stop"]);
    expect(w.slotsOf(await w.notesOf(m.jobId))[0]!.stop).toMatchObject({ cause: "rig_down", seq, result: "unconfirmed", code: "guard_target_changed" });
    await w.executor().idle();
    expect(w.stopSeat).toHaveBeenCalledTimes(1);
    expect(w.slots.forModel(m.nodeId).map((s) => [s.slotNumber, s.phase, s.reuseHold])).toEqual([[1, "drained", null]]);
    expect(w.slotsOf(await w.notesOf(m.jobId))[0]!.stop).toMatchObject({ cause: "rig_down", seq, result: "absent", code: "session_not_live" });
    expect(w.everyStopExpected()).toBe(true);
  });

  it("A replacement between settle and stop gives `selection_changed`, the newer session keeps running, and the pool stops nothing.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    let newer: string | undefined;
    // someone relaunches the agent after the add settled and before the pool's stop
    w.stopHooks.before = () => {
      if (newer !== undefined) return;
      const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;
      const session = w.sessions.registerSession(agent.id, "dev-impl-s1@pool-rig");
      w.sessions.updateStatus(session.id, "running");
      newer = session.id;
    };
    const { attemptId, seq } = await addSettlingAfterDown(w, m);
    const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;

    expect(w.stopSeat).toHaveBeenCalledTimes(1);
    const own = w.stopSeat.mock.calls[0]![0].expected!;
    expect(own).toEqual({ nodeId: agent.id, sessionId: expect.any(String) });
    expect(own.sessionId).not.toBe(newer);
    expect(w.latestOf(agent.id)).toMatchObject({ id: newer, status: "running" });
    expect(w.panes.has("dev-impl-s1@pool-rig")).toBe(true);
    const notes = await w.notesOf(m.jobId);
    expect(w.slotsOf(notes)).toEqual([{
      slotNumber: 1, nodeId: agent.id, phase: "live", attempt: { id: attemptId, status: "running" },
      stop: { cause: "rig_down", seq, result: "changed_owner", code: "selection_changed", message: expect.any(String) },
      reuseHold: { code: "changed_owner", seq },
    }]);
    // measured from the attempt's own session: the newer one is a later change, which the pool classifies by L13
    expect(w.attemptResult(m.nodeId)).toMatchObject({ held: true, nodeId: agent.id, sessionId: own.sessionId });
    expect(w.stopSeat).toHaveBeenCalledTimes(1);
    expect(w.everyStopExpected()).toBe(true);
  });

  it("A `changed_owner` slot that a later change holds for attention reports that hold: its attempt is `attention_required`, not `running`, and the stop stays under `stop`.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    let newer: string | undefined;
    w.stopHooks.before = () => {
      if (newer !== undefined) return;
      const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;
      const session = w.sessions.registerSession(agent.id, "dev-impl-s1@pool-rig");
      w.sessions.updateStatus(session.id, "running");
      newer = session.id;
    };
    const { attemptId, seq } = await addSettlingAfterDown(w, m);
    expect(w.slots.forModel(m.nodeId).map((s) => JSON.parse(s.reuseHold!).code)).toEqual(["changed_owner"]);
    // `rig up` completed (the down's hold ends), and the newer session now needs attention: a later change on the node
    w.bus.emit({ type: "restore.completed", rigId: m.rigId, snapshotId: "snap-up", result: { rigResult: "fully_restored", nodes: [] } } as unknown as Parameters<typeof w.bus.emit>[0]);
    w.db.prepare("UPDATE sessions SET startup_status = 'attention_required' WHERE id = ?").run(newer);
    const slot = w.slotsOf(await w.notesOf(m.jobId))[0]!;
    expect(slot).toMatchObject({
      phase: "live", attempt: { id: attemptId, status: "attention_required" },
      stop: { cause: "rig_down", seq, result: "changed_owner" },
      reuseHold: { code: "attention_required", sessionId: newer },
    });
  });

  it("A `changed_owner` slot whose newer session a later change reads ready has no hold: its attempt is reported `running`, and the stop stays under `stop`.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    let newer: string | undefined;
    w.stopHooks.before = () => {
      if (newer !== undefined) return;
      const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;
      const session = w.sessions.registerSession(agent.id, "dev-impl-s1@pool-rig");
      w.sessions.updateStatus(session.id, "running");
      newer = session.id;
    };
    const { attemptId, seq } = await addSettlingAfterDown(w, m);
    expect(w.slots.forModel(m.nodeId).map((s) => JSON.parse(s.reuseHold!).code)).toEqual(["changed_owner"]);
    // `rig up` completed (the down's hold ends), and the newer session now reads ready: a later change on the node
    w.bus.emit({ type: "restore.completed", rigId: m.rigId, snapshotId: "snap-up", result: { rigResult: "fully_restored", nodes: [] } } as unknown as Parameters<typeof w.bus.emit>[0]);
    w.db.prepare("UPDATE sessions SET startup_status = 'ready' WHERE id = ?").run(newer);
    const slot = w.slotsOf(await w.notesOf(m.jobId))[0]!;
    expect(w.slots.forModel(m.nodeId)[0]!.reuseHold).toBeNull();
    expect(slot).toEqual({
      slotNumber: 1, nodeId: expect.any(String), phase: "live", attempt: { id: attemptId, status: "running" },
      stop: { cause: "rig_down", seq, result: "changed_owner", code: "selection_changed", message: expect.any(String) },
    });
  });

  it("A replacement between the add's launch and its settlement is not the attempt's session: the pool's stop carries the session the add's launch produced, gets `selection_changed`, and the newer session keeps running.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    let launched: string | undefined;
    let newer: string | undefined;
    // someone relaunches the agent after the add's call returned and before the pool reads and settles it
    w.hooks.afterAdd = () => {
      const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;
      launched = w.latestOf(agent.id)!.id;
      const session = w.sessions.registerSession(agent.id, "dev-impl-s1@pool-rig");
      w.sessions.updateStatus(session.id, "running");
      w.db.prepare("UPDATE sessions SET startup_status = 'ready' WHERE id = ?").run(session.id);
      newer = session.id;
    };
    const { attemptId, seq } = await addSettlingAfterDown(w, m);
    const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;

    expect(launched).not.toBe(newer);
    expect(w.stopSeat).toHaveBeenCalledTimes(1);
    expect(w.stopSeat.mock.calls[0]![0].expected).toEqual({ nodeId: agent.id, sessionId: launched });
    expect(w.latestOf(agent.id)).toMatchObject({ id: newer, status: "running" });
    expect(w.sessionOf(newer!)).toMatchObject({ status: "running", onPurpose: 0 });
    expect(w.panes.has("dev-impl-s1@pool-rig")).toBe(true);
    const notes = await w.notesOf(m.jobId);
    expect(w.slotsOf(notes)).toEqual([{
      slotNumber: 1, nodeId: agent.id, phase: "live", attempt: { id: attemptId, status: "running" },
      stop: { cause: "rig_down", seq, result: "changed_owner", code: "selection_changed", message: expect.any(String) },
      reuseHold: { code: "changed_owner", seq },
    }]);
    expect(w.attemptResult(m.nodeId)).toMatchObject({ held: true, nodeId: agent.id, sessionId: launched });
    expect(w.everyStopExpected()).toBe(true);
  });

  it("An add whose launch settles running after `rig down` without telling the session it produced has no session of its own: the pool stops nothing and reports why.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    w.hooks.untold = true;
    const { attemptId } = await addSettlingAfterDown(w, m);
    const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;

    expect(w.stopSeat).not.toHaveBeenCalled();
    expect(w.latestOf(agent.id)).toMatchObject({ status: "running" });
    expect(w.slots.forModel(m.nodeId)[0]!.attemptResult).toBeNull();
    const notes = await w.notesOf(m.jobId);
    expect(notes.settled).toEqual([{
      slotNumber: 1, logicalId: "dev.impl-s1", nodeId: agent.id,
      attempt: { id: attemptId, status: "running", code: "own_session_unknown", message: expect.any(String) },
    }]);
    expect(JSON.stringify(notes)).not.toContain("\"stop\"");
  });

  it("An add with no session of its own keeps `own_session_unknown` in its attempt after the settled report, and across a daemon restart.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    w.hooks.untold = true;
    const { attemptId } = await addSettlingAfterDown(w, m);
    const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;
    const slot = {
      slotNumber: 1, nodeId: agent.id, phase: "live",
      attempt: { id: attemptId, status: "running", code: "own_session_unknown", message: expect.any(String) },
    };
    expect(w.slotsOf(await w.notesOf(m.jobId))).toEqual([slot]);
    // a later cycle, with the settled entry already reported
    expect(w.slotsOf(await w.notesOf(m.jobId))).toEqual([slot]);
    w.restart();
    expect(w.slotsOf(await w.notesOf(m.jobId))).toEqual([slot]);
    expect(w.stopSeat).not.toHaveBeenCalled();
    expect(w.slots.forModel(m.nodeId)[0]!.attemptResult).toBeNull();
  });

  it("A failed or uncertain compensating stop stays held and counted across a restart, reported with its real code and `message`.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    const uncertain = { ok: false as const, code: "stop_uncertain", message: "Checked stop did not complete: the kill was not confirmed.", partialEffect: true };
    w.stopHooks.result = () => uncertain;
    const { attemptId, seq } = await addSettlingAfterDown(w, m);
    const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;
    const held = {
      slotNumber: 1, nodeId: agent.id, phase: "live", attempt: { id: attemptId, status: "running" },
      stop: { cause: "rig_down", seq, result: "unconfirmed", code: "stop_uncertain", message: uncertain.message },
      reuseHold: { code: "compensating_stop", seq },
    };
    expect(w.slotsOf(await w.notesOf(m.jobId))).toEqual([held]);
    // every stop the first executor makes is over before the restart
    await w.executor().idle();
    const before = w.stopSeat.mock.calls.length;

    w.restart();
    const after = await w.notesOf(m.jobId);
    expect(after.held).toMatchObject({ cause: "rig stopped", seq });
    expect(w.slotsOf(after)).toEqual([held]);
    await w.executor().idle();
    // read again after the restart, and still unconfirmed: held, and it takes the pool's only room
    expect(w.slotsOf(await w.notesOf(m.jobId))).toEqual([held]);
    await w.executor().idle();
    expect(w.room(m.nodeId, 1)).toBe(0);
    // the new executor stops the same session again
    const own = w.attemptResult(m.nodeId);
    const again = w.stopSeat.mock.calls.slice(before);
    expect(again.length).toBeGreaterThan(0);
    expect(again.every(([input]) => input.expected?.nodeId === own.nodeId && input.expected?.sessionId === own.sessionId)).toBe(true);
    expect(w.stopSeat.mock.calls.every(([input]) => input.expected?.sessionId === own.sessionId)).toBe(true);
    expect(w.everyStopExpected()).toBe(true);
  });

  it("Control: `rig down` and a completed `rig up`, both before the add launches its session, make no `stopSeat` call.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    const gate = deferred();
    w.hooks.beforeAdd = () => gate.promise;
    const issued = await w.notesOf(m.jobId);
    const attemptId = (issued.add as { issued: Array<{ attempt: { id: string } }> }).issued[0]!.attempt.id;
    const result = await w.down(m.rigId);
    await w.up(result.snapshotId!);
    expect(w.events(m.rigId, "restore.completed").at(-1)!).toBeGreaterThan(w.events(m.rigId, "rig.stopped").at(-1)!);
    gate.resolve();
    await w.executor().idle();
    const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;

    expect(w.stopSeat).not.toHaveBeenCalled();
    const notes = await w.notesOf(m.jobId);
    expect(notes).not.toHaveProperty("held");
    expect(notes.settled).toEqual([{ slotNumber: 1, logicalId: "dev.impl-s1", nodeId: agent.id, attempt: { id: attemptId, status: "running" } }]);
    expect(w.slotsOf(notes)).toEqual([{ slotNumber: 1, nodeId: agent.id, phase: "live", attempt: { id: attemptId, status: "running" } }]);
    expect(JSON.stringify(notes)).not.toContain("\"stop\"");
    expect(w.runningAgents(m.rigId)).toBe(1);
  });

  it("An add issued before `rig down` whose result stays unknown leaves the slot `adding` and counted, and the pool makes no `stopSeat` call.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    // the add's session never reports its startup: its result can't be told
    w.hooks.afterAdd = () => {
      const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;
      w.db.prepare("UPDATE sessions SET startup_status = 'pending' WHERE node_id = ?").run(agent.id);
    };
    const { attemptId, seq } = await addSettlingAfterDown(w, m);
    const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;

    expect(w.stopSeat).not.toHaveBeenCalled();
    const notes = await w.notesOf(m.jobId);
    expect(notes.held).toMatchObject({ cause: "rig stopped", seq });
    expect(w.slotsOf(notes)).toEqual([{
      slotNumber: 1, nodeId: agent.id, phase: "adding",
      attempt: { id: attemptId, status: "unknown", code: "not_settled", message: expect.stringContaining("startup pending") },
    }]);
    expect(w.room(m.nodeId, 1)).toBe(0);
    await w.executor().idle();
    expect(w.stopSeat).not.toHaveBeenCalled();
    expect(JSON.stringify(notes)).not.toContain("\"stop\"");
  });

  it("With no `attempt_result` (an `alreadyRunning` result, or a session that can't be told apart) the pool issues no compensating stop and classifies the slot by L13.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    await w.notesOf(m.jobId);
    await w.executor().idle();
    const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;
    // the agent drained, then brought back by a comeback whose launch finds it already running, after `rig down`
    const slot = w.slots.forModel(m.nodeId)[0]!;
    expect(w.slots.setPhase({ slotId: slot.slotId, from: "live", to: "drained", at: new Date().toISOString() })).toBe(true);
    w.composeComeback();
    const launching = deferred();
    const gate = deferred<SeatPoolComebackLaunch>();
    w.comeback.launch.mockImplementationOnce(async () => { launching.resolve(); return gate.promise; });
    const issued = await w.notesOf(m.jobId);
    const comebackId = (issued.add as { comebacks: Array<{ attempt: { id: string } }> }).comebacks[0]!.attempt.id;
    await launching.promise;
    await w.down(m.rigId);
    gate.resolve({ ok: true, launched: [], alreadyRunning: [{ nodeId: agent.id, logicalId: "dev.impl-s1" }] });
    await w.executor().idle();

    expect(w.stopSeat).not.toHaveBeenCalled();
    expect(w.slots.forModel(m.nodeId)[0]!.attemptResult).toBeNull();
    const notes = await w.notesOf(m.jobId);
    expect(notes.settled).toEqual([{ slotNumber: 1, logicalId: "dev.impl-s1", nodeId: agent.id, attempt: { id: comebackId, status: "already_running" } }]);
    expect(w.slotsOf(notes)).toEqual([{ slotNumber: 1, nodeId: agent.id, phase: "live", attempt: { id: comebackId, status: "already_running" } }]);
    expect(JSON.stringify(notes)).not.toContain("\"stop\"");
  });

  it("A compensating stop that returned `stop_uncertain` is re-read on the next cycle; when tmux then confirms the session absent, the slot is reported `absent`, never `stopped`, and is no longer held.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    const uncertain = { ok: false as const, code: "stop_uncertain", message: "Checked stop did not complete: the kill was not confirmed.", partialEffect: true };
    let once = true;
    w.stopHooks.result = () => { if (!once) return undefined; once = false; return uncertain; };
    const { attemptId, seq } = await addSettlingAfterDown(w, m);
    const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;
    expect(w.stopSeat).toHaveBeenCalledTimes(1);
    const slot = w.slots.forModel(m.nodeId)[0]!;
    expect(JSON.parse(slot.reuseHold!)).toEqual({ code: "compensating_stop", seq });
    expect(JSON.parse(slot.attemptOutcome!).stop).toMatchObject({ cause: "rig_down", seq, result: "unconfirmed", code: "stop_uncertain", message: uncertain.message });
    // the kill did take effect: tmux has no such session now, and the next cycle reads the stop again
    w.panes.delete("dev-impl-s1@pool-rig");
    const reread = await w.notesOf(m.jobId);
    expect(w.slotsOf(reread)[0]).toMatchObject({
      phase: "live", stop: { cause: "rig_down", seq, result: "unconfirmed", code: "stop_uncertain", message: uncertain.message },
      reuseHold: { code: "compensating_stop", seq },
    });
    await w.executor().idle();
    const notes = await w.notesOf(m.jobId);
    expect(w.stopSeat).toHaveBeenCalledTimes(2);
    expect(w.slotsOf(notes)).toEqual([{
      slotNumber: 1, nodeId: agent.id, phase: "drained", attempt: { id: attemptId, status: "running" },
      stop: { cause: "rig_down", seq, result: "absent", code: "session_not_live", message: expect.stringContaining("is absent in tmux") },
    }]);
    expect(JSON.stringify(notes)).not.toContain("\"result\":\"stopped\"");
    expect(w.everyStopExpected()).toBe(true);
  });

  it("A compensating stop refused with `selection_changed` while the attempt's own session is still the node's latest is no change of owner: it stays `unconfirmed` and held with its real code and message, and the next cycle stops that session again.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    const refusal = { ok: false as const, code: "selection_changed", message: "The selected seat changed." };
    let once = true;
    w.stopHooks.result = () => { if (!once) return undefined; once = false; return refusal; };
    const { attemptId, seq } = await addSettlingAfterDown(w, m);
    const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;
    const own = w.attemptResult(m.nodeId);
    expect(w.latestOf(agent.id)?.id).toBe(own.sessionId);
    const slot = w.slots.forModel(m.nodeId)[0]!;
    expect(JSON.parse(slot.reuseHold!)).toEqual({ code: "compensating_stop", seq });
    expect(JSON.parse(slot.attemptOutcome!).stop).toMatchObject({ cause: "rig_down", seq, result: "unconfirmed", code: "selection_changed", message: refusal.message });

    // the next cycle stops the attempt's own session again
    await w.notesOf(m.jobId);
    await w.executor().idle();
    expect(w.stopSeat).toHaveBeenCalledTimes(2);
    expect(w.stopSeat.mock.calls[1]![0].expected).toEqual(own);
    expect(w.sessionOf(own.sessionId as string)).toMatchObject({ status: "exited", onPurpose: 1 });
    expect(w.slotsOf(await w.notesOf(m.jobId))).toEqual([{
      slotNumber: 1, nodeId: agent.id, phase: "drained", attempt: { id: attemptId, status: "running" },
      stop: { cause: "rig_down", seq, result: "stopped" },
    }]);
    expect(w.everyStopExpected()).toBe(true);
  });

  it("An unconfirmed compensating stop followed by a `rig up` that completes stops nothing more: the next cycle makes no `stopSeat` call, and the slot is `live` with no hold and no `stop`.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    const uncertain = { ok: false as const, code: "stop_uncertain", message: "Checked stop did not complete: the kill was not confirmed.", partialEffect: true };
    w.stopHooks.result = () => uncertain;
    const { attemptId, seq, snapshotId } = await addSettlingAfterDown(w, m);
    const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;
    expect(w.stopSeat).toHaveBeenCalledTimes(1);
    expect(JSON.parse(w.slots.forModel(m.nodeId)[0]!.reuseHold!)).toEqual({ code: "compensating_stop", seq });

    await w.up(snapshotId!);
    expect(w.events(m.rigId, "restore.completed").at(-1)!).toBeGreaterThan(seq);
    await w.notesOf(m.jobId);
    await w.executor().idle();
    const notes = await w.notesOf(m.jobId);
    expect(w.stopSeat).toHaveBeenCalledTimes(1);
    expect(notes).not.toHaveProperty("held");
    expect(w.slotsOf(notes)).toEqual([{ slotNumber: 1, nodeId: agent.id, phase: "live", attempt: { id: attemptId, status: "running" } }]);
    expect(w.everyStopExpected()).toBe(true);
  });

  it("A `restore.completed` recorded while the compensating stop runs is seen at the stop's final step: nothing is stopped, the agent keeps running, and the slot is `live` with no hold and no `stop`.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    let rigId: string | undefined;
    w.stopHooks.before = () => {
      w.bus.emit({ type: "restore.completed", rigId: rigId!, snapshotId: "snap-up", result: { rigResult: "fully_restored", nodes: [] } } as unknown as Parameters<typeof w.bus.emit>[0]);
    };
    rigId = m.rigId;
    const { attemptId } = await addSettlingAfterDown(w, m);
    const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;
    const own = w.attemptResult(m.nodeId);

    expect(w.stopSeat).toHaveBeenCalledTimes(1);
    expect(w.stopSeat.mock.calls[0]![0].expected).toEqual(own);
    expect(w.latestOf(agent.id)).toMatchObject({ id: own.sessionId, status: "running" });
    expect(w.panes.has("dev-impl-s1@pool-rig")).toBe(true);
    const notes = await w.notesOf(m.jobId);
    expect(notes.settled).toEqual([{ slotNumber: 1, logicalId: "dev.impl-s1", nodeId: agent.id, attempt: { id: attemptId, status: "running" } }]);
    expect(w.slotsOf(notes)).toEqual([{ slotNumber: 1, nodeId: agent.id, phase: "live", attempt: { id: attemptId, status: "running" } }]);
    expect(w.everyStopExpected()).toBe(true);
  });

  it("A comeback whose launch, held while `rig down` runs, settles running on its node is stopped through `stopSeat` with `expected` equal to its `attempt_result`, reported as a successful stop that names the down.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    await w.notesOf(m.jobId);
    await w.executor().idle();
    const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;
    const slot = w.slots.forModel(m.nodeId)[0]!;
    expect(w.slots.setPhase({ slotId: slot.slotId, from: "live", to: "drained", at: new Date().toISOString() })).toBe(true);
    w.composeComeback();
    const launching = deferred();
    const gate = deferred();
    let launchedSession: string | undefined;
    w.comeback.launch.mockImplementationOnce(async (_rigId: string, _logicalId: string, opts?: ComebackLaunchOpts): Promise<SeatPoolComebackLaunch> => {
      launching.resolve();
      await gate.promise;
      // the launch starts the agent's session after the down, and tells it as the restore's launch does
      const session = w.sessions.registerSession(agent.id, "dev-impl-s1@pool-rig");
      opts?.onSessionLaunched?.(agent.id, session.id);
      w.sessions.updateStatus(session.id, "running");
      w.panes.set("dev-impl-s1@pool-rig", 900);
      launchedSession = session.id;
      return { ok: true, launched: [{ nodeId: agent.id, logicalId: "dev.impl-s1", status: "launched" }] };
    });
    const issued = await w.notesOf(m.jobId);
    const comebackId = (issued.add as { comebacks: Array<{ attempt: { id: string } }> }).comebacks[0]!.attempt.id;
    await launching.promise;
    await w.down(m.rigId);
    const seq = w.events(m.rigId, "rig.stopped").at(-1)!;
    gate.resolve();
    await w.executor().idle();

    expect(w.attemptResult(m.nodeId)).toEqual({ nodeId: agent.id, sessionId: launchedSession });
    expect(w.stopSeat).toHaveBeenCalledTimes(1);
    expect(w.stopSeat.mock.calls[0]![0].expected).toEqual(w.attemptResult(m.nodeId));
    expect(w.sessionOf(launchedSession!)).toMatchObject({ status: "exited", onPurpose: 1 });
    const notes = await w.notesOf(m.jobId);
    const stop = { cause: "rig_down", seq, result: "stopped" };
    expect(notes.settled).toEqual([{ slotNumber: 1, logicalId: "dev.impl-s1", nodeId: agent.id, attempt: { id: comebackId, status: "running" }, stop }]);
    expect(w.slotsOf(notes)).toEqual([{ slotNumber: 1, nodeId: agent.id, phase: "drained", attempt: { id: comebackId, status: "running" }, stop }]);
    expect(w.everyStopExpected()).toBe(true);
  });

  it("A replacement between the comeback's launch and its settlement is not the attempt's session: the pool's stop carries the session the comeback's launch produced, gets `selection_changed`, and the newer session keeps running.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    let launched: string | undefined;
    let newer: string | undefined;
    const { agent, comebackId, seq } = await comebackSettlingAfterDown(w, m, (agentId, opts) => {
      const session = w.sessions.registerSession(agentId, "dev-impl-s1@pool-rig");
      opts?.onSessionLaunched?.(agentId, session.id);
      w.sessions.updateStatus(session.id, "running");
      w.panes.set("dev-impl-s1@pool-rig", 900);
      launched = session.id;
      // someone relaunches the agent before the launch returns and the pool settles it
      const replacement = w.sessions.registerSession(agentId, "dev-impl-s1@pool-rig");
      w.sessions.updateStatus(replacement.id, "running");
      newer = replacement.id;
    });

    expect(launched).not.toBe(newer);
    expect(w.stopSeat).toHaveBeenCalledTimes(1);
    expect(w.stopSeat.mock.calls[0]![0].expected).toEqual({ nodeId: agent.id, sessionId: launched });
    expect(w.latestOf(agent.id)).toMatchObject({ id: newer, status: "running" });
    expect(w.sessionOf(newer!)).toMatchObject({ status: "running", onPurpose: 0 });
    expect(w.panes.has("dev-impl-s1@pool-rig")).toBe(true);
    const notes = await w.notesOf(m.jobId);
    expect(w.slotsOf(notes)).toEqual([{
      slotNumber: 1, nodeId: agent.id, phase: "live", attempt: { id: comebackId, status: "running" },
      stop: { cause: "rig_down", seq, result: "changed_owner", code: "selection_changed", message: expect.any(String) },
      reuseHold: { code: "changed_owner", seq },
    }]);
    expect(w.attemptResult(m.nodeId)).toMatchObject({ held: true, nodeId: agent.id, sessionId: launched });
    expect(w.everyStopExpected()).toBe(true);
  });

  it("A comeback whose stop leaves the slot `changed_owner` keeps the `snapshotSelection` it was launched from in its attempt, as any running comeback.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    const selection = { snapshotId: "snap-back", mode: "automatic" as const };
    const { agent, comebackId, seq } = await comebackSettlingAfterDown(w, m, (agentId, opts) => {
      const session = w.sessions.registerSession(agentId, "dev-impl-s1@pool-rig");
      opts?.onSessionLaunched?.(agentId, session.id);
      w.sessions.updateStatus(session.id, "running");
      w.panes.set("dev-impl-s1@pool-rig", 900);
      // someone relaunches the agent before the launch returns and the pool settles it
      const replacement = w.sessions.registerSession(agentId, "dev-impl-s1@pool-rig");
      w.sessions.updateStatus(replacement.id, "running");
    }, selection);

    expect(w.slotsOf(await w.notesOf(m.jobId))).toEqual([{
      slotNumber: 1, nodeId: agent.id, phase: "live", attempt: { id: comebackId, status: "running", snapshotSelection: selection },
      stop: { cause: "rig_down", seq, result: "changed_owner", code: "selection_changed", message: expect.any(String) },
      reuseHold: { code: "changed_owner", seq },
    }]);
  });

  it("A comeback whose stop stays `unconfirmed` keeps the `snapshotSelection` it was launched from in its attempt, also after a daemon restart.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    const selection = { snapshotId: "snap-back", mode: "explicit" as const };
    const uncertain = { ok: false as const, code: "stop_uncertain", message: "Checked stop did not complete: the kill was not confirmed.", partialEffect: true };
    w.stopHooks.result = () => uncertain;
    const { agent, comebackId, seq } = await comebackSettlingAfterDown(w, m, (agentId, opts) => {
      const session = w.sessions.registerSession(agentId, "dev-impl-s1@pool-rig");
      opts?.onSessionLaunched?.(agentId, session.id);
      w.sessions.updateStatus(session.id, "running");
      w.panes.set("dev-impl-s1@pool-rig", 900);
    }, selection);
    const held = {
      slotNumber: 1, nodeId: agent.id, phase: "live", attempt: { id: comebackId, status: "running", snapshotSelection: selection },
      stop: { cause: "rig_down", seq, result: "unconfirmed", code: "stop_uncertain", message: uncertain.message },
      reuseHold: { code: "compensating_stop", seq },
    };
    expect(w.slotsOf(await w.notesOf(m.jobId))).toEqual([held]);
    await w.executor().idle();
    w.restart();
    expect(w.slotsOf(await w.notesOf(m.jobId))).toEqual([held]);
    await w.executor().idle();
  });

  it("The restore's single-node launch, which the comeback calls, tells the session it registers on the slot's node, and that session is the node's latest.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    await w.notesOf(m.jobId);
    await w.executor().idle();
    const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;
    const before = w.latestOf(agent.id)!.id;
    const { snapshotId } = await w.down(m.rigId);
    const told: Array<[string, string]> = [];
    const launched = await w.launchOne(m.rigId, "dev.impl-s1", { snapshotId: snapshotId!, onSessionLaunched: (nodeId, sessionId) => { told.push([nodeId, sessionId]); } });

    expect(launched.ok).toBe(true);
    expect(told).toHaveLength(1);
    expect(told[0]![0]).toBe(agent.id);
    expect(told[0]![1]).not.toBe(before);
    expect(w.latestOf(agent.id)!.id).toBe(told[0]![1]);
  });

  it("A comeback whose launch settles running after `rig down` without telling the session it produced has no session of its own: the pool stops nothing and reports why.", async () => {
    const w = stopWorld();
    const m = await w.model({ max: 1, min: 1 });
    const { agent, comebackId } = await comebackSettlingAfterDown(w, m, (agentId) => {
      const session = w.sessions.registerSession(agentId, "dev-impl-s1@pool-rig");
      w.sessions.updateStatus(session.id, "running");
      w.panes.set("dev-impl-s1@pool-rig", 900);
    });

    expect(w.stopSeat).not.toHaveBeenCalled();
    expect(w.latestOf(agent.id)).toMatchObject({ status: "running" });
    expect(w.slots.forModel(m.nodeId)[0]!.attemptResult).toBeNull();
    const notes = await w.notesOf(m.jobId);
    expect(notes.settled).toEqual([{
      slotNumber: 1, logicalId: "dev.impl-s1", nodeId: agent.id,
      attempt: { id: comebackId, status: "running", code: "own_session_unknown", message: expect.any(String) },
    }]);
    expect(JSON.stringify(notes)).not.toContain("\"stop\"");
    // the reason stays in the slot's attempt after a daemon restart
    w.restart();
    expect(w.slotsOf(await w.notesOf(m.jobId))).toEqual([{
      slotNumber: 1, nodeId: agent.id, phase: "live",
      attempt: { id: comebackId, status: "running", code: "own_session_unknown", message: expect.any(String) },
    }]);
  });
});

type ComebackLaunchOpts = { snapshotId: string; onSessionLaunched?: (nodeId: string, sessionId: string) => void };

/** The slot's agent drained, then brought back by a comeback whose launch is held while `rig down` runs; `start` is what
 *  the launch does on the node when it is let go, before it returns `launched` (with `snapshotSelection` when given). */
async function comebackSettlingAfterDown(w: ReturnType<typeof stopWorld>, m: { rigId: string; nodeId: string; jobId: string },
  start: (agentId: string, opts?: ComebackLaunchOpts) => void, snapshotSelection?: SeatPoolComebackLaunch["snapshotSelection"]) {
  await w.notesOf(m.jobId);
  await w.executor().idle();
  const agent = w.nodeOf(m.rigId, "dev.impl-s1")!;
  const slot = w.slots.forModel(m.nodeId)[0]!;
  expect(w.slots.setPhase({ slotId: slot.slotId, from: "live", to: "drained", at: new Date().toISOString() })).toBe(true);
  w.composeComeback();
  const launching = deferred();
  const gate = deferred();
  w.comeback.launch.mockImplementationOnce(async (_rigId: string, _logicalId: string, opts?: ComebackLaunchOpts): Promise<SeatPoolComebackLaunch> => {
    launching.resolve();
    await gate.promise;
    start(agent.id, opts);
    return { ok: true, launched: [{ nodeId: agent.id, logicalId: "dev.impl-s1", status: "launched" }], ...(snapshotSelection ? { snapshotSelection } : {}) };
  });
  const issued = await w.notesOf(m.jobId);
  const comebackId = (issued.add as { comebacks: Array<{ attempt: { id: string } }> }).comebacks[0]!.attempt.id;
  await launching.promise;
  await w.down(m.rigId);
  const seq = w.events(m.rigId, "rig.stopped").at(-1)!;
  gate.resolve();
  await w.executor().idle();
  return { agent, comebackId, seq };
}
