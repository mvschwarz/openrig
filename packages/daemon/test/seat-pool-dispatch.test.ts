import { describe, it, expect, vi } from "vitest";
import type Database from "better-sqlite3";
import { ulid } from "ulid";
import { migrate } from "../src/db/migrate.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { nodeExecutorConfirmedStopped } from "../src/domain/node-inventory.js";
import { SeatIdentityStore } from "../src/domain/seat-identity-store.js";
import { SeatPoolSlotsRepository, type SeatPoolSlotPhase } from "../src/domain/seat-pool-slots.js";
import type { SeatPoolSpec } from "../src/domain/seat-pool-spec.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { WatchdogHistoryLog, type WatchdogHistoryEntry } from "../src/domain/watchdog-history-log.js";
import { WatchdogPolicyEngine } from "../src/domain/watchdog-policy-engine.js";
import { makeSeatPoolPolicy, planSeatPool, SEAT_POOL_OWNED_EVALUATIONS, seatPoolOwnedRows, type SeatPoolAgentFacts, type SeatPoolPendingRow } from "../src/domain/policies/seat-pool.js";
import { reconcileSeatPoolNode, resolveSeatPoolModel, type SeatPoolReconcileResult } from "../src/domain/seat-pool-registration.js";
import { makeSeatPoolExecutor, readSeatPoolState, seatPoolQueueEffects, type SeatPoolExecutorDeps } from "../src/domain/seat-pool-executor.js";
import type { ArbitratedSeatState } from "../src/domain/activity-taxonomy.js";
import { readSendOutcome } from "../src/domain/connection-contract.js";
import type { SeatPoolDispatchGuardInput, SeatPoolDispatchGuardVerdict } from "../src/domain/seat-pool-dispatch-guard.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";
import * as poolExecutor from "../src/domain/seat-pool-executor.js";
import { makeParkedOwnerConsumerPolicy, makeRigAnchor, PARKED_OWNER_POLICY_NAME } from "../src/domain/policies/parked-owner-consumer.js";
import type { PolicyJob } from "../src/domain/policies/types.js";

// #3395 (Piece 1): the seat-pool executor moves rows waiting for the model, or for a drained agent, to free pool agents.
// The job is unarmed in the daemon, so each test composes the executor and an engine that has the seat-pool policy.

const RIG = "pool-rig";
const SPEC: SeatPoolSpec = {
  max: 4, min: 0, dispatchAfterSeconds: 60, idleGraceSeconds: 300, cooldownSeconds: 60, dispatchTag: null, cwdTemplate: null, drain: false,
};
const IDLE_SINCE = "2026-11-18T10:00:00.000Z";
const FALLBACK_ACTOR = "system:queue-fallback";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

/** A seat at its prompt (or working), as the seat activity service arbitrates it. */
function seatState(nodeId: string, activity: string, changedAt: string): ArbitratedSeatState {
  return {
    seatNodeId: nodeId, activity, needsInput: { count: 0, reason: null }, needsInputEvidence: null, backgroundWork: null,
    decidedBy: null, seq: 1, changedAt, rungs: [], lastSwap: null,
  } as unknown as ArbitratedSeatState;
}

type AgentStatus = "running" | "idle" | "unknown" | "stopped" | "detached" | null;
type Model = { rigId: string; rigName: string; nodeId: string; logicalId: string; podId: string; session: string };
type Agent = { nodeId: string; session: string; sessionId: string | null };

/** Every migration: the pool reads the outbox's held messages and the engine writes its history. */
function fullDb(): Database.Database {
  const db = createAllMigrationsTestDb();
  return db;
}

/** `guardRunner: false` composes the executor without a dispatch guard runner. */
function poolWorld(db: Database.Database = fullDb(), opts: { guardRunner?: boolean } = {}) {
  const bus = new EventBus(db);
  const rigRepo = new RigRepository(db);
  const podRepo = new PodRepository(db);
  const slots = new SeatPoolSlotsRepository(db);
  const sessions = new SessionRegistry(db);
  /** Each seat's current occupant generation, as the queue stamps it on a claim. */
  const generations = new Map<string, string>();
  const queue = new QueueRepository(db, bus, {
    resolveSessionAddresses: (name) => sessions.sessionAddresses(name),
    resolveOccupantGeneration: (name) => generations.get(name) ?? null,
  });
  const outbox = new OutboxHandler(db);
  queue.attachOutbox(outbox); // a move's wake needs it
  const jobsRepo = new WatchdogJobsRepository(db);
  const history = new WatchdogHistoryLog(db);
  const guard = new SeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
  const activity = new Map<string, ArbitratedSeatState>();
  const clock = { now: new Date(Date.now() + 3_600_000) }; // past dispatch_after_s for rows created now
  /** beforeCustody runs when a cycle, its plan read, asks for the model's custody; afterMove after each real move,
   *  before the cycle sees its result. */
  const hooks: {
    beforeCustody?: () => void; afterMove?: () => void;
    /** The dispatch guard's answer for one move; unset: allow. */
    guard?: (input: SeatPoolDispatchGuardInput) => Promise<SeatPoolDispatchGuardVerdict>;
  } = {};
  /** Every call the executor made to the dispatch guard runner. */
  const guardCalls: SeatPoolDispatchGuardInput[] = [];
  const effects = seatPoolQueueEffects(queue);
  const deps: SeatPoolExecutorDeps = {
    db, rigRepo, slots, jobsRepo,
    queue: { ...effects, moveRow: async (input) => { const result = await effects.moveRow(input); hooks.afterMove?.(); return result; } },
    heldCount: (id) => outbox.heldCount(id),
    confirmedStopped: (id) => nodeExecutorConfirmedStopped(db, id),
    seatState: (id) => activity.get(id) ?? null,
    custody: (ids, fn) => { hooks.beforeCustody?.(); return guard.custody(ids, fn); },
    now: () => clock.now,
    ...(opts.guardRunner === false ? {} : {
      dispatchGuard: async (input: SeatPoolDispatchGuardInput) => {
        guardCalls.push(input);
        return hooks.guard ? hooks.guard(input) : { verdict: "allow" as const };
      },
    }),
  };
  const executor = makeSeatPoolExecutor(deps);
  const engine = new WatchdogPolicyEngine({
    jobsRepo, historyLog: history, eventBus: bus, deliver: async () => ({ status: "ok" }),
    additionalPolicies: [makeSeatPoolPolicy({ cycle: (job) => executor.cycle(job) })],
  });
  const reg = { db, rigRepo, jobsRepo, warn: vi.fn() };

  /** A model member with a stored block, in a rig of its own. */
  const model = (spec: SeatPoolSpec = SPEC, rigName = RIG): Model => {
    const rig = rigRepo.createRig(rigName);
    const pod = podRepo.createPod(rig.id, "dev", "Dev");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code", podId: pod.id, pool: { spec } });
    return { rigId: rig.id, rigName, nodeId: node.id, logicalId: node.logicalId, podId: pod.id, session: `dev-impl@${rigName}` };
  };
  /** A pool agent: its node, its slot row and, unless `status` is null, its session. */
  const agent = (m: Model, n: number, phase: SeatPoolSlotPhase, status: AgentStatus = "running", sessionName?: string): Agent => {
    const node = rigRepo.addNode(m.rigId, `${m.logicalId}-s${n}`, { runtime: "claude-code", podId: m.podId });
    slots.insert({ modelNodeId: m.nodeId, slotNumber: n, nodeId: node.id, phase, at: IDLE_SINCE });
    const canonical = `dev-impl-s${n}@${m.rigName}`;
    if (status === null) return { nodeId: node.id, session: canonical, sessionId: null };
    const session = sessions.registerSession(node.id, sessionName ?? canonical);
    if (status === "running" || status === "idle" || status === "unknown") sessions.updateStatus(session.id, status);
    else if (status === "stopped") sessions.markIntentionallyStopped(session.id);
    else sessions.markDetached(session.id);
    return { nodeId: node.id, session: canonical, sessionId: session.id };
  };
  const idle = (a: Agent, changedAt = IDLE_SINCE) => activity.set(a.nodeId, seatState(a.nodeId, "idle-at-prompt", changedAt));
  const working = (a: Agent) => activity.set(a.nodeId, seatState(a.nodeId, "working", IDLE_SINCE));
  const row = async (destination: string, tags?: string[]) => (await queue.create({
    sourceSession: `lead@${RIG}`, destinationSession: destination, body: "work", nudge: false, ...(tags ? { tags } : {}),
  })).qitemId;
  const jobFor = (m: Model) => {
    const result: SeatPoolReconcileResult = reconcileSeatPoolNode(reg, m.nodeId);
    if (!("job" in result)) throw new Error(`no job: ${JSON.stringify(result)}`);
    return result.job;
  };
  const evaluate = async (jobId: string) => (await engine.evaluate(jobsRepo.getByIdOrThrow(jobId))).outcome;
  const lastNotes = (jobId: string) => history.listForJob(jobId)[0]?.evaluationNotes as Record<string, unknown> | undefined;
  const read = (m: Model) => readSeatPoolState(deps, resolveSeatPoolModel(db, m.nodeId)!, slots.forModel(m.nodeId));
  const destinationOf = (qitemId: string) => queue.getById(qitemId)!.destinationSession;
  const rerouted = (qitemId: string) => queue.transitionLog.listForQitem(qitemId).filter((t) => t.actorSession === FALLBACK_ACTOR);
  /** A message held for an agent in the outbox. */
  const holdMessage = (a: Agent, id: string) => outbox.retain(
    { outboxId: id, senderSession: `lead@${RIG}`, destinationSession: a.session, body: "held" },
    { nodeId: a.nodeId, session: a.session, pane: null, occupant: null },
  );
  /** Hold the model's custody until the returned release: a cycle plans, then waits for the lease. */
  const holdModel = (m: Model) => {
    const gate = deferred();
    const planned = deferred();
    hooks.beforeCustody = () => planned.resolve();
    const lease = guard.custody([m.nodeId], () => gate.promise);
    return { planned: planned.promise, release: async () => { hooks.beforeCustody = undefined; gate.resolve(); await lease; } };
  };
  /** The node executor's confirmed stop for an agent's current session (the pane exited), as the identity reconciler
   *  records it. */
  const paneExited = (a: Agent) => new SeatIdentityStore(db).upsert({
    nodeId: a.nodeId, sessionName: a.session, verdict: "pane_missing", reason: "pane_exited", evidenceSource: "tmux_session",
    evidence: { registeredPane: null, observedPid: null, observedCommand: null, matchedLayer: null },
    observedAt: new Date(Date.now() + 1000).toISOString(),
  });
  return {
    db, bus, rigRepo, slots, sessions, generations, queue, outbox, jobsRepo, history, guard, activity, clock, hooks,
    guardCalls, deps, executor, engine, model, agent, idle, working, row, jobFor, evaluate, lastNotes, read, destinationOf,
    rerouted, holdMessage, holdModel, paneExited,
  };
}

describe("seat-pool dispatch: the move under the model's custody (#3395 Piece 1)", () => {
  it("A row claimed between the plan read and the move is skipped and logged, not counted as a failure, and left as it was.", async () => {
    const w = poolWorld();
    try {
      const m = w.model();
      const s1 = w.agent(m, 1, "live");
      w.idle(s1);
      const job = w.jobFor(m);
      const q = await w.row(m.session);

      const held = w.holdModel(m);
      const cycle = w.engine.evaluate(w.jobsRepo.getByIdOrThrow(job.jobId));
      await Promise.race([held.planned, cycle]);
      w.queue.claim({ qitemId: q, destinationSession: m.session });
      await held.release();
      await cycle;

      const notes = w.lastNotes(job.jobId)!;
      expect(notes.skipped).toEqual([{ qitemId: q, from: m.session, to: s1.session, code: "fallback_state_mismatch" }]);
      expect(notes).not.toHaveProperty("failed");
      expect(notes).not.toHaveProperty("moved");
      expect(w.history.listForJob(job.jobId)[0]).toMatchObject({ outcome: "skipped", skipReason: "seat_pool_report" });
      expect(w.queue.getById(q)).toMatchObject({ state: "in-progress", destinationSession: m.session });
      expect(w.rerouted(q)).toEqual([]);
      expect(w.db.prepare("SELECT outbox_id FROM outbox_entries WHERE outbox_id LIKE 'wake-intent-fallback-%'").all()).toEqual([]);
    } finally {
      w.db.close();
    }
  });

  it("A row rerouted elsewhere between the plan read and the move is skipped and logged, not counted as a failure.", async () => {
    const w = poolWorld();
    try {
      const m = w.model();
      const s1 = w.agent(m, 1, "live");
      w.idle(s1);
      const job = w.jobFor(m);
      const q = await w.row(m.session);

      const held = w.holdModel(m);
      const cycle = w.engine.evaluate(w.jobsRepo.getByIdOrThrow(job.jobId));
      await Promise.race([held.planned, cycle]);
      w.queue.routeToFallback(q, `other@${RIG}`, "operator");
      await held.release();
      await cycle;

      const notes = w.lastNotes(job.jobId)!;
      expect(notes.skipped).toEqual([{ qitemId: q, from: m.session, to: s1.session, code: "fallback_destination_mismatch" }]);
      expect(notes).not.toHaveProperty("failed");
      expect(notes).not.toHaveProperty("moved");
      expect(w.history.listForJob(job.jobId)[0]).toMatchObject({ outcome: "skipped", skipReason: "seat_pool_report" });
      expect(w.queue.getById(q)).toMatchObject({ state: "pending", destinationSession: `other@${RIG}` });
    } finally {
      w.db.close();
    }
  });
});

describe("seat-pool dispatch: also tested, without a numbered control", () => {
  it("The state reader's held messages and open rows keep an agent from receiving a row.", async () => {
    const w = poolWorld();
    try {
      const m = w.model();
      const s1 = w.agent(m, 1, "live");
      const s2 = w.agent(m, 2, "live");
      const s3 = w.agent(m, 3, "live");
      const s4 = w.agent(m, 4, "live");
      for (const a of [s1, s2, s3]) w.idle(a);
      w.working(s4);
      w.holdMessage(s2, "held-for-s2");
      const own = await w.row(s3.session);
      const job = w.jobFor(m);
      const q1 = await w.row(m.session);
      const q2 = await w.row(m.session);

      const agents = w.read(m).agents;
      expect(agents.map((a) => [a.slotNumber, a.heldCount, a.openRows])).toEqual([[1, 0, 0], [2, 1, 0], [3, 0, 1], [4, 0, 0]]);
      expect(agents.map((a) => a.idleAtPrompt)).toEqual([true, true, true, false]);

      await w.evaluate(job.jobId);
      const notes = w.lastNotes(job.jobId)!;
      expect(notes.moved).toHaveLength(1);
      expect(notes.moved).toEqual([{ qitemId: expect.any(String), from: m.session, to: s1.session }]);
      expect([w.destinationOf(q1), w.destinationOf(q2)].sort()).toEqual([m.session, s1.session].sort());
      expect(w.destinationOf(own)).toBe(s3.session);
      expect(w.queue.list({ destinationSession: s2.session, limit: 10 })).toEqual([]);
      expect(w.queue.list({ destinationSession: s4.session, limit: 10 })).toEqual([]);
    } finally {
      w.db.close();
    }
  });

  it("An agent that receives a held message between the plan read and the move does not receive the row, and the row stays where it was.", async () => {
    const w = poolWorld();
    try {
      const m = w.model();
      const s1 = w.agent(m, 1, "live");
      w.idle(s1);
      const job = w.jobFor(m);
      const q = await w.row(m.session);
      expect(w.read(m).agents[0]).toMatchObject({ heldCount: 0, idleAtPrompt: true, running: true });

      const held = w.holdModel(m);
      const cycle = w.engine.evaluate(w.jobsRepo.getByIdOrThrow(job.jobId));
      await Promise.race([held.planned, cycle]);
      w.holdMessage(s1, "held-in-between");
      await held.release();
      await cycle;

      const notes = w.lastNotes(job.jobId)!;
      expect(notes.skipped).toEqual([{ qitemId: q, from: m.session, to: s1.session, code: "agent_not_free" }]);
      expect(notes).not.toHaveProperty("moved");
      expect(notes).not.toHaveProperty("failed");
      expect(w.queue.getById(q)).toMatchObject({ state: "pending", destinationSession: m.session });
      expect(w.rerouted(q)).toEqual([]);

      // the message is still held: the next evaluation does not move the row either
      await w.evaluate(job.jobId);
      expect(w.history.listForJob(job.jobId)).toHaveLength(2);
      expect(w.history.listForJob(job.jobId).every((h) => !(h.evaluationNotes ?? {}).hasOwnProperty("moved"))).toBe(true);
      expect(w.queue.getById(q)).toMatchObject({ state: "pending", destinationSession: m.session });
    } finally {
      w.db.close();
    }
  });

  it("A pool agent whose latest session is `exited` (stopped on purpose) or `unknown` is not free and receives no row.", async () => {
    const w = poolWorld();
    try {
      const m = w.model();
      const s1 = w.agent(m, 1, "live", "stopped");
      const s2 = w.agent(m, 2, "live", "unknown");
      w.idle(s1);
      w.idle(s2);
      const job = w.jobFor(m);
      const q = await w.row(m.session);

      expect(w.read(m).agents).toEqual([
        expect.objectContaining({ slotNumber: 1, running: false, latestSessionStatus: "exited", idleAtPrompt: false, idleSince: null }),
        expect.objectContaining({ slotNumber: 2, running: false, latestSessionStatus: "unknown", idleAtPrompt: false, idleSince: null }),
      ]);
      await w.evaluate(job.jobId);
      expect(w.lastNotes(job.jobId)).not.toHaveProperty("moved");
      expect(w.queue.getById(q)).toMatchObject({ state: "pending", destinationSession: m.session });
      expect(w.rerouted(q)).toEqual([]);
    } finally {
      w.db.close();
    }
  });

  it("A pool agent whose latest session is `detached` is not free, is not drained, and its claimed rows are not moved.", async () => {
    const w = poolWorld();
    try {
      const spec = { ...SPEC, min: 0, idleGraceSeconds: 0 };
      const m = w.model(spec);
      const s1 = w.agent(m, 1, "live", "detached");
      w.idle(s1);
      const claimed = await w.row(s1.session);
      w.queue.claim({ qitemId: claimed, destinationSession: s1.session });
      // a second detached agent with no rows and no held messages: only the detached session keeps it from being free
      const s2 = w.agent(m, 2, "live", "detached");
      w.idle(s2);
      const job = w.jobFor(m);
      const q = await w.row(m.session);

      const read = w.read(m);
      expect(read.agents[0]).toMatchObject({ slotNumber: 1, running: false, latestSessionStatus: "detached", idleAtPrompt: false });
      expect(read.agents[1]).toMatchObject({ slotNumber: 2, running: false, latestSessionStatus: "detached", idleAtPrompt: false, openRows: 0, heldCount: 0 });
      expect(planSeatPool(spec, read, w.clock.now.getTime()).intents.filter((i) => i.kind === "drain")).toEqual([]);
      await w.evaluate(job.jobId);
      expect(w.lastNotes(job.jobId)).not.toHaveProperty("moved");
      expect(w.queue.getById(q)).toMatchObject({ state: "pending", destinationSession: m.session });
      expect(w.queue.getById(claimed)).toMatchObject({ state: "in-progress", destinationSession: s1.session });
      expect(w.rerouted(claimed)).toEqual([]);
    } finally {
      w.db.close();
    }
  });

  it("Every pool agent idle at its prompt is read with an `idleSince`, so the newest-first drain order never stalls behind a free agent with no idle time.", () => {
    const w = poolWorld();
    try {
      const spec = { ...SPEC, idleGraceSeconds: 0 };
      const m = w.model(spec);
      const s1 = w.agent(m, 1, "live");
      const s2 = w.agent(m, 2, "live");
      const s3 = w.agent(m, 3, "live");
      w.idle(s1, "2026-11-18T09:00:00.000Z");
      w.idle(s2, "2026-11-18T09:30:00.000Z");
      w.idle(s3, "");

      const read = w.read(m);
      expect(read.agents.filter((a) => a.idleAtPrompt).map((a) => a.idleSince)).toEqual([
        "2026-11-18T09:00:00.000Z", "2026-11-18T09:30:00.000Z", w.clock.now.toISOString(),
      ]);
      const plan = planSeatPool(spec, read, w.clock.now.getTime());
      expect(plan.surplus).toBeGreaterThan(0);
      // the newest free agent, the one with no readable idle time, is the first drained
      expect(plan.intents.filter((i) => i.kind === "drain")[0]).toEqual({ kind: "drain", slotNumber: 3, idleSince: w.clock.now.toISOString() });
    } finally {
      w.db.close();
    }
  });

  it("The state reader fills each agent's phase, running, idle state, open rows and held messages from the daemon's records, and a row's waiting time counts from its latest reroute.", async () => {
    const w = poolWorld();
    try {
      w.clock.now = new Date(); // the queue stamps rows and reroutes with the real clock
      const m = w.model();
      const s1 = w.agent(m, 1, "live");
      const s2 = w.agent(m, 2, "live");
      const s3 = w.agent(m, 3, "draining");
      const s4 = w.agent(m, 4, "drained", "stopped");
      const s5 = w.agent(m, 5, "adding", null);
      const s6 = w.agent(m, 6, "live");
      w.idle(s1, "2026-11-18T09:00:00.000Z");
      w.working(s2);
      w.idle(s6, "2026-11-18T09:10:00.000Z");
      w.holdMessage(s2, "held-for-s2");
      await w.row(s3.session);
      const job = w.jobFor(m);

      const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000).toISOString();
      const a = await w.row(m.session);
      const b = await w.row(`other@${RIG}`);
      w.db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id IN (?, ?)").run(twoHoursAgo, a, b);
      w.queue.routeToFallback(b, m.session, "operator");
      const reroute = w.rerouted(b).at(-1)!;

      const read = w.read(m);
      const base = { attemptState: null, openRows: 0, heldCount: 0 };
      expect(read.agents).toEqual([
        { ...base, slotNumber: 1, nodeId: s1.nodeId, sessionName: s1.session, phase: "live", running: true, latestSessionStatus: "running",
          idleAtPrompt: true, idleSince: "2026-11-18T09:00:00.000Z" },
        { ...base, slotNumber: 2, nodeId: s2.nodeId, sessionName: s2.session, phase: "live", running: true, latestSessionStatus: "running",
          idleAtPrompt: false, idleSince: null, heldCount: 1 },
        { ...base, slotNumber: 3, nodeId: s3.nodeId, sessionName: s3.session, phase: "draining", running: true, latestSessionStatus: "running",
          idleAtPrompt: false, idleSince: null, openRows: 1 },
        { ...base, slotNumber: 4, nodeId: s4.nodeId, sessionName: s4.session, phase: "drained", running: false, latestSessionStatus: "exited",
          idleAtPrompt: false, idleSince: null },
        { ...base, slotNumber: 5, nodeId: s5.nodeId, sessionName: s5.session, phase: "adding", running: false, latestSessionStatus: null,
          idleAtPrompt: false, idleSince: null },
        { ...base, slotNumber: 6, nodeId: s6.nodeId, sessionName: s6.session, phase: "live", running: true, latestSessionStatus: "running",
          idleAtPrompt: true, idleSince: "2026-11-18T09:10:00.000Z" },
      ]);
      const pendingA = read.pending.find((p) => p.qitemId === a)!;
      const pendingB = read.pending.find((p) => p.qitemId === b)!;
      expect(pendingA).toEqual({ qitemId: a, destination: m.session, waitingSince: twoHoursAgo, tags: [] });
      expect(pendingB.waitingSince).toBe(reroute.ts);
      expect(pendingB.waitingSince).not.toBe(twoHoursAgo);

      // two free agents: the row waiting two hours moves, the row rerouted to the model just now does not
      await w.evaluate(job.jobId);
      expect(w.lastNotes(job.jobId)!.moved).toEqual([{ qitemId: a, from: m.session, to: s1.session }]);
      expect(w.destinationOf(a)).toBe(s1.session);
      expect(w.destinationOf(b)).toBe(m.session);
    } finally {
      w.db.close();
    }
  });

  it("Rows waiting for a drained pool agent, addressed by any of its names, are moved to a free agent, and the move expects the destination the row was stored with.", async () => {
    const w = poolWorld();
    try {
      const m = w.model();
      const s1 = w.agent(m, 1, "live");
      w.idle(s1);
      const physical = "r01-impl-two";
      const s2 = w.agent(m, 2, "drained", "running", physical);
      w.sessions.updateBinding(s2.nodeId, { tmuxSession: physical });
      expect(w.sessions.sessionAddresses(s2.session)).toEqual(expect.arrayContaining([s2.session, physical]));
      const job = w.jobFor(m);
      const q = await w.row(physical);

      const pending = w.read(m).pending;
      expect(pending).toEqual([expect.objectContaining({ qitemId: q, destination: s2.session })]);
      expect(w.read(m).rawDestination.get(q)).toBe(physical);

      const route = vi.spyOn(w.queue, "routeToFallback");
      try {
        await w.evaluate(job.jobId);
        expect(route).toHaveBeenCalledWith(q, s1.session, expect.any(String),
          { expectState: "pending", expectDestination: physical, wake: true });
      } finally {
        route.mockRestore();
      }
      expect(w.lastNotes(job.jobId)!.moved).toEqual([{ qitemId: q, from: physical, to: s1.session }]);
      expect(w.destinationOf(q)).toBe(s1.session);
    } finally {
      w.db.close();
    }
  });

  it("A pool agent whose latest session is `running` but whose executor is confirmed stopped is not free, and one whose latest session is `idle` receives the row.", async () => {
    const w = poolWorld();
    try {
      const m = w.model();
      const s1 = w.agent(m, 1, "live", "running");
      const s2 = w.agent(m, 2, "live", "idle");
      w.idle(s1);
      w.idle(s2);
      w.paneExited(s1);
      expect(nodeExecutorConfirmedStopped(w.db, s1.nodeId)).toBe(true);
      expect(nodeExecutorConfirmedStopped(w.db, s2.nodeId)).toBe(false);
      const job = w.jobFor(m);
      const q = await w.row(m.session);

      expect(w.read(m).agents).toEqual([
        expect.objectContaining({ slotNumber: 1, running: false, latestSessionStatus: "running", idleAtPrompt: false, idleSince: null }),
        expect.objectContaining({ slotNumber: 2, running: true, latestSessionStatus: "idle", idleAtPrompt: true, idleSince: IDLE_SINCE }),
      ]);
      await w.evaluate(job.jobId);
      expect(w.lastNotes(job.jobId)!.moved).toEqual([{ qitemId: q, from: m.session, to: s2.session }]);
      expect(w.queue.list({ destinationSession: s1.session, limit: 10 })).toEqual([]);
    } finally {
      w.db.close();
    }
  });

  it.each([
    ["can't be read", "unreadable"],
    ["is cleared", "cleared"],
    ["gets a `dispatch_tag`", "tagged"],
  ] as const)("When a re-apply changes the stored block between two moves (it %s), the next move and the rest are skipped with `pool_block_changed` and the notes carry the block as read then.", async (_title, change) => {
    const w = poolWorld();
    try {
      const m = w.model();
      const s1 = w.agent(m, 1, "live");
      const s2 = w.agent(m, 2, "live");
      w.idle(s1);
      w.idle(s2);
      const job = w.jobFor(m);
      const q1 = await w.row(m.session);
      const q2 = await w.row(m.session);
      const tagged: SeatPoolSpec = { ...SPEC, dispatchTag: "pool" };

      let moves = 0;
      w.hooks.afterMove = () => {
        if (++moves !== 1) return;
        if (change === "unreadable") w.db.prepare("UPDATE nodes SET pool = ? WHERE id = ?").run(JSON.stringify({ max: 2, min: 5 }), m.nodeId);
        else if (change === "cleared") w.rigRepo.setNodePool(m.nodeId, null);
        else w.rigRepo.setNodePool(m.nodeId, { spec: tagged });
      };
      await w.evaluate(job.jobId);
      expect(moves).toBe(1);

      const notes = w.lastNotes(job.jobId)!;
      const moved = notes.moved as Array<{ qitemId: string; from: string; to: string }>;
      expect(moved).toHaveLength(1);
      const waiting = moved[0]!.qitemId === q1 ? q2 : q1;
      const otherAgent = moved[0]!.to === s1.session ? s2.session : s1.session;
      expect(notes.skipped).toEqual([{ qitemId: waiting, from: m.session, to: otherAgent, code: "pool_block_changed" }]);
      expect(notes).not.toHaveProperty("failed");
      expect(w.destinationOf(waiting)).toBe(m.session);
      expect(w.rerouted(waiting)).toEqual([]);
      if (change === "unreadable") {
        expect(notes).toMatchObject({ block: "unusable", held: { cause: "pool block unreadable", message: "held: pool block unreadable" } });
        expect(notes.advisory).toMatch(/^the stored pool block can't be read \(/);
      } else if (change === "cleared") {
        expect(notes.block).toBe("none");
        expect(notes).not.toHaveProperty("held");
        expect(notes).not.toHaveProperty("advisory");
      } else {
        expect(notes).toMatchObject({ block: "stored", spec: tagged });
        expect(notes).not.toHaveProperty("held");
      }
    } finally {
      w.db.close();
    }
  });

  it("A row planned under the block without a `dispatch_tag` is not moved when a re-apply adds the tag while the cycle waits for the model's custody.", async () => {
    const w = poolWorld();
    try {
      const m = w.model();
      const s1 = w.agent(m, 1, "live");
      w.idle(s1);
      const job = w.jobFor(m);
      const q = await w.row(m.session);
      const tagged: SeatPoolSpec = { ...SPEC, dispatchTag: "pool" };

      const held = w.holdModel(m);
      const cycle = w.engine.evaluate(w.jobsRepo.getByIdOrThrow(job.jobId));
      await Promise.race([held.planned, cycle]);
      w.rigRepo.setNodePool(m.nodeId, { spec: tagged });
      await held.release();
      await cycle;

      const notes = w.lastNotes(job.jobId)!;
      expect(notes.skipped).toEqual([{ qitemId: q, from: m.session, to: s1.session, code: "pool_block_changed" }]);
      expect(notes).toMatchObject({ block: "stored", spec: tagged });
      expect(notes).not.toHaveProperty("moved");
      expect(w.queue.getById(q)).toMatchObject({ state: "pending", destinationSession: m.session });
      expect(w.rerouted(q)).toEqual([]);
    } finally {
      w.db.close();
    }
  });
});

describe("seat-pool dispatch: the dispatch guard (#4061)", () => {
  const GUARD = ["/usr/local/bin/pool-guard", "--strict"];
  const GUARDED: SeatPoolSpec = { ...SPEC, dispatchGuard: GUARD };

  it("With no `dispatch_guard` in the block, the guard runner is never called and the rows move as before.", async () => {
    const w = poolWorld();
    try {
      const m = w.model();
      const s1 = w.agent(m, 1, "live");
      w.idle(s1);
      const job = w.jobFor(m);
      const q = await w.row(m.session);
      w.hooks.guard = async () => ({ verdict: "veto" });

      await w.evaluate(job.jobId);
      expect(w.guardCalls).toEqual([]);
      const notes = w.lastNotes(job.jobId)!;
      expect(notes.moved).toEqual([{ qitemId: q, from: m.session, to: s1.session }]);
      expect(notes).not.toHaveProperty("skipped");
      expect(notes).not.toHaveProperty("guardErrors");
    } finally {
      w.db.close();
    }
  });

  it("The guard is asked once per planned move, with the block's argv, the row, where it waits and the agent it would go to; a block that keeps the same guard is not read as changed between two moves.", async () => {
    const w = poolWorld();
    try {
      const m = w.model(GUARDED);
      const s1 = w.agent(m, 1, "live");
      const s2 = w.agent(m, 2, "live");
      w.idle(s1);
      w.idle(s2);
      const job = w.jobFor(m);
      const q1 = await w.row(m.session);
      const q2 = await w.row(m.session);

      await w.evaluate(job.jobId);
      const notes = w.lastNotes(job.jobId)!;
      const moved = notes.moved as Array<{ qitemId: string; to: string }>;
      expect(moved).toHaveLength(2);
      expect(w.guardCalls).toEqual(moved.map((mv) => ({ argv: GUARD, qitemId: mv.qitemId, from: m.session, to: mv.to })));
      expect(new Set(moved.map((mv) => mv.qitemId))).toEqual(new Set([q1, q2]));
      expect(new Set(moved.map((mv) => mv.to))).toEqual(new Set([s1.session, s2.session]));
      expect(notes).not.toHaveProperty("skipped");
      expect(notes).not.toHaveProperty("guardErrors");
    } finally {
      w.db.close();
    }
  });

  it("A veto skips just that move with `guard_refused`: the row stays pending where it was, with no transition and the same waiting clock, the other rows still move, and the next cycle plans it again with no cooldown.", async () => {
    const w = poolWorld();
    try {
      const m = w.model(GUARDED);
      const s1 = w.agent(m, 1, "live");
      const s2 = w.agent(m, 2, "live");
      w.idle(s1);
      w.idle(s2);
      const job = w.jobFor(m);
      const q1 = await w.row(m.session);
      const q2 = await w.row(m.session);
      const transitionsBefore = w.queue.transitionLog.listForQitem(q1);
      const waitingBefore = w.read(m).pending.find((p) => p.qitemId === q1)!.waitingSince;
      w.hooks.guard = async (input) => (input.qitemId === q1 ? { verdict: "veto", message: "leased by another seat" } : { verdict: "allow" });

      await w.evaluate(job.jobId);
      let notes = w.lastNotes(job.jobId)!;
      const vetoed = notes.skipped as Array<{ qitemId: string; from: string; to: string; code: string; message?: string }>;
      expect(vetoed).toHaveLength(1);
      expect(vetoed[0]).toMatchObject({ qitemId: q1, from: m.session, code: "guard_refused", message: "leased by another seat" });
      expect(notes.moved).toEqual([{ qitemId: q2, from: m.session, to: expect.any(String) }]);
      expect(notes).not.toHaveProperty("failed");
      expect(notes).not.toHaveProperty("guardErrors");
      expect(w.queue.getById(q1)).toMatchObject({ state: "pending", destinationSession: m.session });
      expect(w.queue.transitionLog.listForQitem(q1)).toEqual(transitionsBefore);
      expect(w.rerouted(q1)).toEqual([]);
      expect(w.read(m).pending.find((p) => p.qitemId === q1)!.waitingSince).toBe(waitingBefore);

      // the next cycle, the guard letting it go: planned again and moved, with no cooldown in between
      w.hooks.guard = async () => ({ verdict: "allow" });
      const freeAgent = vetoed[0]!.to;
      await w.evaluate(job.jobId);
      notes = w.lastNotes(job.jobId)!;
      expect(notes.moved).toEqual([{ qitemId: q1, from: m.session, to: freeAgent }]);
      expect(w.destinationOf(q1)).toBe(freeAgent);
    } finally {
      w.db.close();
    }
  });

  it.each([
    ["returns an error", "error"],
    ["throws", "throws"],
    ["is not composed", "missing"],
  ] as const)("When the guard runner %s, the move goes ahead and the notes name the guard error.", async (_title, mode) => {
    const w = poolWorld(undefined, { guardRunner: mode !== "missing" });
    try {
      const m = w.model(GUARDED);
      const s1 = w.agent(m, 1, "live");
      w.idle(s1);
      const job = w.jobFor(m);
      const q = await w.row(m.session);
      if (mode === "error") w.hooks.guard = async () => ({ verdict: "error", message: "timed out after 2000 ms" });
      if (mode === "throws") w.hooks.guard = async () => { throw new Error("runner broke"); };

      await w.evaluate(job.jobId);
      const notes = w.lastNotes(job.jobId)!;
      expect(notes.moved).toEqual([{ qitemId: q, from: m.session, to: s1.session }]);
      const message = { error: "timed out after 2000 ms", throws: "runner broke", missing: "no guard runner composed" }[mode];
      expect(notes.guardErrors).toEqual([{ qitemId: q, from: m.session, to: s1.session, code: "guard_error", message }]);
      expect(notes).not.toHaveProperty("skipped");
      expect(notes).not.toHaveProperty("failed");
      expect(w.destinationOf(q)).toBe(s1.session);
    } finally {
      w.db.close();
    }
  });

  it("A block changed while the cycle waits for the model's custody is read before the guard: the guard planned under the old block is never run, and the moves are skipped with `pool_block_changed`.", async () => {
    const w = poolWorld();
    try {
      const m = w.model(GUARDED);
      const s1 = w.agent(m, 1, "live");
      w.idle(s1);
      const job = w.jobFor(m);
      const q = await w.row(m.session);

      const held = w.holdModel(m);
      const cycle = w.engine.evaluate(w.jobsRepo.getByIdOrThrow(job.jobId));
      await Promise.race([held.planned, cycle]);
      w.rigRepo.setNodePool(m.nodeId, { spec: SPEC });
      await held.release();
      await cycle;

      expect(w.guardCalls).toEqual([]);
      const notes = w.lastNotes(job.jobId)!;
      expect(notes.skipped).toEqual([{ qitemId: q, from: m.session, to: s1.session, code: "pool_block_changed" }]);
      expect(notes).not.toHaveProperty("moved");
      expect(w.queue.getById(q)).toMatchObject({ state: "pending", destinationSession: m.session });
    } finally {
      w.db.close();
    }
  });

  it("A block changed while the guard runs ends the moves with `pool_block_changed`, even when that guard vetoed: the old guard's answer is not recorded.", async () => {
    const w = poolWorld();
    try {
      const m = w.model(GUARDED);
      const s1 = w.agent(m, 1, "live");
      w.idle(s1);
      const job = w.jobFor(m);
      const q = await w.row(m.session);
      w.hooks.guard = async () => {
        w.rigRepo.setNodePool(m.nodeId, { spec: SPEC });
        return { verdict: "veto", message: "old guard" };
      };

      await w.evaluate(job.jobId);
      const notes = w.lastNotes(job.jobId)!;
      expect(notes.skipped).toEqual([{ qitemId: q, from: m.session, to: s1.session, code: "pool_block_changed" }]);
      expect(notes).toMatchObject({ block: "stored", spec: SPEC });
      expect(w.queue.getById(q)).toMatchObject({ state: "pending", destinationSession: m.session });
    } finally {
      w.db.close();
    }
  });

  it.each([
    ["the agent starts working", "agent_not_free"],
    ["the row is claimed", "fallback_state_mismatch"],
    ["a re-apply changes the block", "pool_block_changed"],
  ] as const)("The guard runs before the final re-check, which stays as it is: when %s while the guard runs, the move is skipped with `%s`.", async (_title, code) => {
    const w = poolWorld();
    try {
      const m = w.model(GUARDED);
      const s1 = w.agent(m, 1, "live");
      w.idle(s1);
      const job = w.jobFor(m);
      const q = await w.row(m.session);
      w.hooks.guard = async () => {
        if (code === "agent_not_free") w.working(s1);
        else if (code === "fallback_state_mismatch") w.queue.claim({ qitemId: q, destinationSession: m.session });
        else w.rigRepo.setNodePool(m.nodeId, { spec: { ...GUARDED, dispatchTag: "pool" } });
        return { verdict: "allow" };
      };

      await w.evaluate(job.jobId);
      expect(w.guardCalls).toHaveLength(1);
      const notes = w.lastNotes(job.jobId)!;
      expect(notes.skipped).toEqual([{ qitemId: q, from: m.session, to: s1.session, code }]);
      expect(notes).not.toHaveProperty("moved");
      expect(notes).not.toHaveProperty("failed");
      expect(w.queue.getById(q)!.destinationSession).toBe(m.session);
      expect(w.rerouted(q)).toEqual([]);
    } finally {
      w.db.close();
    }
  });
});

describe("seat-pool dispatch: a handover's release restarts the waiting clock (#4061)", () => {
  /** A row to the model, created at `createdAt`, claimed by the model's retiring occupant and released by its handover. */
  const releasedByHandover = async (w: ReturnType<typeof poolWorld>, m: Model, createdAt: string) => {
    const q = await w.row(m.session);
    w.db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(createdAt, q);
    w.generations.set(m.session, "gen-retiring");
    w.queue.claim({ qitemId: q, destinationSession: m.session });
    const before = w.queue.transitionLog.listForQitem(q);
    expect(w.queue.releaseClaimsByGeneration("gen-retiring")).toBe(1);
    const release = w.queue.transitionLog.listForQitem(q).at(-1)!;
    return { q, before, release };
  };

  it("A row a handover released back to the model waits `dispatch_after_s` again from the release, and its creation time and history do not change.", async () => {
    const w = poolWorld();
    try {
      w.clock.now = new Date(); // the queue stamps rows and transitions with the real clock
      const m = w.model();
      const s1 = w.agent(m, 1, "live");
      w.idle(s1, w.clock.now.toISOString());
      const job = w.jobFor(m);
      const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000).toISOString();
      const { q, before, release } = await releasedByHandover(w, m, twoHoursAgo);

      expect(w.read(m).pending).toEqual([{ qitemId: q, destination: m.session, waitingSince: release.ts, tags: [] }]);
      w.clock.now = new Date(Date.parse(release.ts) + (SPEC.dispatchAfterSeconds - 1) * 1000);
      await w.evaluate(job.jobId);
      expect(w.lastNotes(job.jobId)).not.toHaveProperty("moved");
      expect(w.destinationOf(q)).toBe(m.session);

      w.clock.now = new Date(Date.parse(release.ts) + (SPEC.dispatchAfterSeconds + 1) * 1000);
      await w.evaluate(job.jobId);
      expect(w.lastNotes(job.jobId)!.moved).toEqual([{ qitemId: q, from: m.session, to: s1.session }]);
      expect(w.queue.getById(q)!.tsCreated).toBe(twoHoursAgo);
      const history = w.queue.transitionLog.listForQitem(q);
      expect(history.slice(0, before.length)).toEqual(before);
      expect(history[before.length]).toEqual(release);
    } finally {
      w.db.close();
    }
  });

  it("A released row goes behind a row that has waited longer at the model, even one created after it.", async () => {
    const w = poolWorld();
    try {
      w.clock.now = new Date();
      const m = w.model();
      const s1 = w.agent(m, 1, "live");
      w.idle(s1, w.clock.now.toISOString());
      const job = w.jobFor(m);
      const { q: released } = await releasedByHandover(w, m, new Date(Date.now() - 2 * 3_600_000).toISOString());
      const waiting = await w.row(m.session);
      w.db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(new Date(Date.now() - 30 * 60_000).toISOString(), waiting);

      w.clock.now = new Date(Date.now() + 3_600_000); // both rows past dispatch_after_s; one free agent
      await w.evaluate(job.jobId);
      expect(w.lastNotes(job.jobId)!.moved).toEqual([{ qitemId: waiting, from: m.session, to: s1.session }]);
      expect(w.destinationOf(released)).toBe(m.session);
    } finally {
      w.db.close();
    }
  });

  it("The latest of a reroute and a release restarts the clock, in either order.", async () => {
    const w = poolWorld();
    try {
      w.clock.now = new Date();
      const m = w.model();
      const threeHoursAgo = new Date(Date.now() - 3 * 3_600_000).toISOString();
      const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000).toISOString();
      const backdate = (transitionId: number) =>
        w.db.prepare("UPDATE queue_transitions SET ts = ? WHERE transition_id = ?").run(twoHoursAgo, transitionId);
      const rerouteAndBack = (q: string) => {
        w.queue.routeToFallback(q, `other@${RIG}`, "operator");
        w.queue.routeToFallback(q, m.session, "operator");
        return w.rerouted(q).at(-1)!;
      };

      // released two hours ago, then rerouted back to the model now: the reroute counts
      const { q: releasedFirst, release } = await releasedByHandover(w, m, threeHoursAgo);
      backdate(release.transitionId);
      const reroute = rerouteAndBack(releasedFirst);
      // rerouted back to the model two hours ago, then released now: the release counts
      const reroutedFirst = await w.row(m.session);
      w.db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(threeHoursAgo, reroutedFirst);
      backdate(rerouteAndBack(reroutedFirst).transitionId);
      w.queue.claim({ qitemId: reroutedFirst, destinationSession: m.session });
      expect(w.queue.releaseClaimsByGeneration("gen-retiring")).toBe(1);
      const lateRelease = w.queue.transitionLog.listForQitem(reroutedFirst).at(-1)!;

      const waiting = new Map(w.read(m).pending.map((p) => [p.qitemId, p.waitingSince]));
      expect(waiting.get(releasedFirst)).toBe(reroute.ts);
      expect(waiting.get(reroutedFirst)).toBe(lateRelease.ts);
      expect(lateRelease.ts).not.toBe(twoHoursAgo);
    } finally {
      w.db.close();
    }
  });

  it("Only the queue's own release restarts the clock: the release's note recorded by an identified caller, or with a state other than pending, does not.", async () => {
    const w = poolWorld();
    try {
      w.clock.now = new Date();
      const m = w.model();
      const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000).toISOString();
      const q = await w.row(m.session);
      w.db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(twoHoursAgo, q);
      const note = "released: claimant generation retired (seat handover)";
      w.queue.transitionLog.append({ qitemId: q, state: "pending", actorSession: "system", identityProvenance: "transport:v1", transitionNote: note });
      w.queue.transitionLog.append({ qitemId: q, state: "in-progress", actorSession: "system", transitionNote: note });

      expect(w.read(m).pending).toEqual([{ qitemId: q, destination: m.session, waitingSince: twoHoursAgo, tags: [] }]);
    } finally {
      w.db.close();
    }
  });
});

// #4502: the parked-owner reminder and the pool's dispatch window agree about who acts. A pending row the pool will move
// away from its model seat, by the pool's own tag matching, stays out of the model seat's reminder while it is inside the
// active pool's dispatch window (`dispatch_after_s` plus the job's next scheduled evaluation). #5158: while the pool is not
// draining and has a live agent within `max`, the row stays out whatever the pool's capacity, past the window too, unless
// an agent free for a whole evaluation could already have taken it. Once dispatch can't proceed because the pool is
// unavailable, draining, or full with no live agent, the row reminds again.
describe("seat-pool dispatch window and the parked-owner reminder (#4502)", () => {
  type World = ReturnType<typeof poolWorld>;

  type Past = { sent?: WatchdogHistoryEntry; told?: string[][]; generation?: string; history?: WatchdogHistoryLog };
  /** The parked-owner consumer as the daemon composes it, the model seat parked holding its open rows, with the pool's
   *  dispatch window read from this world. `past.sent` is the last reminder typed and sent to `gen-1` (`past.history`: the
   *  log to read it from instead), and `past.told` collects the rows each escalation names. */
  const reminderPolicy = (w: World, m: Model, seat = m.session, past: Past = {}) => {
    const open = () => w.queue.listOpenObligations(seat, 100);
    return makeParkedOwnerConsumerPolicy({
      diagnoseRig: () => ({ seats: [{
        sessionName: seat,
        parked: true,
        activity: { value: "idle-at-prompt", needsInput: { count: 0, reason: null } },
        obligations: { items: open().map((r) => ({ qitemId: r.qitemId, state: r.state, summary: null })), held: [] },
      }] }),
      history: past.history ?? {
        listForJob: () => (past.sent ? [past.sent] : []), countForJob: () => 0,
        latestAcceptedSendTo: (_job, target, generation) => past.sent?.deliveryTargetSession === target
          && past.sent.evaluationNotes?.["occupantGeneration"] === generation ? past.sent : null,
      },
      rows: {
        listTransitions: (qitemId) => w.queue.listTransitions(qitemId).map((t) => ({
          ts: t.ts, transitionNote: t.transitionNote ?? null, actorSession: t.actorSession, state: t.state, transitionId: t.transitionId,
        })),
        appendNote: (qitemId, note) => {
          w.queue.update({ qitemId, actorSession: "watchdog@system", transitionNote: note });
          // on this world's clock: the escalation is timed from the delivered note
          w.db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note = ?").run(w.clock.now.toISOString(), qitemId, note);
          return { ok: true };
        },
        recordNudgeResult: () => {},
        listOpenIds: () => open().map((r) => r.qitemId),
        inPoolDispatchWindow: (...asked) =>
          poolExecutor.readSeatPoolDispatchWindow({ ...w.deps, jobsRepo: w.jobsRepo }, ...asked),
      },
      occupantGeneration: () => past.generation ?? "gen-1",
      now: () => w.clock.now.getTime(),
      escalateUnclaimed: async ({ qitemIds }) => { past.told?.push([...qitemIds].sort()); return ["lead@pool-rig"]; },
    } as Parameters<typeof makeParkedOwnerConsumerPolicy>[0]);
  };
  const remind = async (w: World, m: Model, seat = m.session, past: Past = {}) => {
    const job = {
      jobId: "job-parked-owner", policy: PARKED_OWNER_POLICY_NAME, target: { session: makeRigAnchor(m.rigName) }, intervalSeconds: 120,
      activeWakeIntervalSeconds: null, scanIntervalSeconds: null, context: {}, lastEvaluationAt: null, lastFireAt: null,
      registeredBySession: "daemon@kernel", registeredAt: "2026-11-18T09:00:00.000Z",
    } as PolicyJob;
    const result = await reminderPolicy(w, m, seat, past).evaluate(job);
    return {
      action: result.action,
      named: result.action === "send" ? (result.notes as { obligations?: string[] }).obligations : undefined,
      skipped: (result as { notes?: { skippedSeats?: unknown } }).notes?.skippedSeats,
      notes: result.action === "send" ? result.notes : undefined,
    };
  };
  const LEFT_OUT = (m: Model, seat = m.session) => ({ action: "skip", named: undefined, skipped: [{ seat, why: "pool-dispatch-window" }] });
  /** The reminder `result` as the engine records it once typed and sent, now, to `gen-1`. */
  const sentNow = (w: World, m: Model, result: Awaited<ReturnType<typeof remind>>): WatchdogHistoryEntry => ({
    historyId: ulid(w.clock.now.getTime()), jobId: "job-parked-owner", evaluatedAt: w.clock.now.toISOString(), outcome: "sent",
    skipReason: null, deliveryTargetSession: m.session, deliveryStatus: "ok", deliveryMessage: "wake",
    evaluationNotes: { ...result.notes, deliveryFact: "accepted" },
  });
  /** The world's clock `seconds` after the row was created. */
  const at = (w: World, qitemId: string, seconds: number) => {
    w.clock.now = new Date(Date.parse(w.queue.getById(qitemId)!.tsCreated) + seconds * 1000);
  };

  it("Normal dispatch: inside the window the row is left out of the model seat's reminder, and the pool's next evaluation moves it to a free agent.", async () => {
    const w = poolWorld();
    try {
      const m = w.model();
      const s1 = w.agent(m, 1, "live");
      w.idle(s1);
      const job = w.jobFor(m);
      const q = await w.row(m.session);

      at(w, q, 10);
      expect(await remind(w, m)).toEqual(LEFT_OUT(m));
      // past dispatch_after_s, before the next evaluation: still the pool's
      at(w, q, SPEC.dispatchAfterSeconds + 30);
      expect(await remind(w, m)).toEqual(LEFT_OUT(m));
      await w.evaluate(job.jobId);
      expect(w.destinationOf(q)).toBe(s1.session);
    } finally {
      w.db.close();
    }
  });

  it("A row a free agent could have taken, still waiting once dispatch_after_s and the job's next scheduled evaluation have passed, reminds the model seat again.", async () => {
    const w = poolWorld();
    try {
      const m = w.model();
      w.idle(w.agent(m, 1, "live"));
      const job = w.jobFor(m);
      const q = await w.row(m.session);

      at(w, q, SPEC.dispatchAfterSeconds + job.intervalSeconds - 1);
      expect(await remind(w, m)).toEqual(LEFT_OUT(m));
      at(w, q, SPEC.dispatchAfterSeconds + job.intervalSeconds);
      expect(await remind(w, m)).toMatchObject({ action: "send", named: [q] });
    } finally {
      w.db.close();
    }
  });

  it("With no live agent, a row still waiting once dispatch_after_s and the job's next scheduled evaluation have passed reminds the model seat again.", async () => {
    const w = poolWorld();
    try {
      const m = w.model();
      w.agent(m, 1, "adding", null);
      const job = w.jobFor(m);
      const q = await w.row(m.session);

      at(w, q, SPEC.dispatchAfterSeconds + job.intervalSeconds - 1);
      expect(await remind(w, m)).toEqual(LEFT_OUT(m));
      at(w, q, SPEC.dispatchAfterSeconds + job.intervalSeconds);
      expect(await remind(w, m)).toMatchObject({ action: "send", named: [q] });
    } finally {
      w.db.close();
    }
  });

  it("A stalled pool whose job is stopped keeps the row visible.", async () => {
    const w = poolWorld();
    try {
      const m = w.model();
      w.idle(w.agent(m, 1, "live"));
      const job = w.jobFor(m);
      const q = await w.row(m.session);
      at(w, q, 10);
      expect(await remind(w, m)).toEqual(LEFT_OUT(m));

      w.jobsRepo.stop(job.jobId);
      expect(await remind(w, m)).toMatchObject({ action: "send", named: [q] });
    } finally {
      w.db.close();
    }
  });

  it("A stalled pool held by `rig.stopped` keeps the row visible.", async () => {
    const w = poolWorld();
    try {
      const m = w.model();
      w.idle(w.agent(m, 1, "live"));
      w.jobFor(m);
      const q = await w.row(m.session);
      at(w, q, 10);
      expect(await remind(w, m)).toEqual(LEFT_OUT(m));

      w.bus.emit({ type: "rig.stopped", rigId: m.rigId });
      expect(await remind(w, m)).toMatchObject({ action: "send", named: [q] });
    } finally {
      w.db.close();
    }
  });

  it("A draining pool keeps the row visible.", async () => {
    const w = poolWorld();
    try {
      const m = w.model();
      w.idle(w.agent(m, 1, "live"));
      w.jobFor(m);
      const q = await w.row(m.session);
      at(w, q, 10);
      expect(await remind(w, m)).toEqual(LEFT_OUT(m));

      w.rigRepo.setNodePool(m.nodeId, { spec: { ...SPEC, drain: true } });
      expect(await remind(w, m)).toMatchObject({ action: "send", named: [q] });
    } finally {
      w.db.close();
    }
  });

  it("A full pool with no live agent keeps the row visible: no free agent and no room under max.", async () => {
    const w = poolWorld();
    try {
      const m = w.model({ ...SPEC, max: 1 });
      const s1 = w.agent(m, 1, "live");
      w.idle(s1);
      w.jobFor(m);
      const q = await w.row(m.session);
      at(w, q, 10);
      expect(await remind(w, m)).toEqual(LEFT_OUT(m));

      w.paneExited(s1);
      expect(await remind(w, m)).toMatchObject({ action: "send", named: [q] });
    } finally {
      w.db.close();
    }
  });

  it("With no live agent and room for one row, the oldest is left out and the next one reminds.", async () => {
    const w = poolWorld();
    try {
      const m = w.model({ ...SPEC, max: 1 });
      w.agent(m, 1, "adding", null);
      w.jobFor(m);
      const older = await w.row(m.session);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const newer = await w.row(m.session);
      at(w, older, 10);

      expect(await remind(w, m)).toMatchObject({ action: "send", named: [newer] });
    } finally {
      w.db.close();
    }
  });

  it("Scale-up: with no free agent and no live agent but room under max, the row is left out inside the window while the pool adds an agent.", async () => {
    const w = poolWorld();
    try {
      const m = w.model({ ...SPEC, max: 2 });
      w.working(w.agent(m, 1, "draining"));
      w.jobFor(m);
      const q = await w.row(m.session);
      at(w, q, 10);

      expect(await remind(w, m)).toEqual(LEFT_OUT(m));
    } finally {
      w.db.close();
    }
  });

  it("With max reached by an agent still being added, the row is left out inside the window: that agent will take it.", async () => {
    const w = poolWorld();
    try {
      const m = w.model({ ...SPEC, max: 1 });
      w.agent(m, 1, "adding", null);
      w.jobFor(m);
      const q = await w.row(m.session);
      at(w, q, 10);

      expect(await remind(w, m)).toEqual(LEFT_OUT(m));
    } finally {
      w.db.close();
    }
  });

  it("An agent being added above a lowered max won't take the row: with no free agent and no live agent, the row reminds.", async () => {
    const w = poolWorld();
    try {
      const m = w.model({ ...SPEC, max: 1 });
      w.working(w.agent(m, 1, "draining"));
      w.agent(m, 2, "adding", null);
      w.jobFor(m);
      const q = await w.row(m.session);
      at(w, q, 10);

      expect(await remind(w, m)).toMatchObject({ action: "send", named: [q] });
    } finally {
      w.db.close();
    }
  });

  it("Scale-up the model member refuses (an `accountHome`): with no live agent, room under max adds no agent, so the row reminds.", async () => {
    const w = poolWorld();
    try {
      const m = w.model({ ...SPEC, max: 2 });
      w.working(w.agent(m, 1, "draining"));
      w.jobFor(m);
      w.db.prepare("UPDATE nodes SET account_home = '/accounts/second' WHERE id = ?").run(m.nodeId);
      const q = await w.row(m.session);
      at(w, q, 10);

      expect(await remind(w, m)).toMatchObject({ action: "send", named: [q] });
    } finally {
      w.db.close();
    }
  });

  it("Scale-up held by a failed add (settled `not_running`): with no live agent, room under max takes no new number, so the row reminds.", async () => {
    const w = poolWorld();
    try {
      const m = w.model({ ...SPEC, max: 3 });
      w.working(w.agent(m, 1, "draining"));
      const failed = w.agent(m, 2, "drained", null);
      // the outcome and the hold `settleAddNotRunning` writes (seat-pool-add-lifecycle.test.ts takes the real path)
      w.db.prepare(
        "UPDATE seat_pool_slots SET attempt_id = 'add-1', attempt_kind = 'add', attempt_state = 'settled', attempt_outcome = ?, reuse_hold = ? WHERE node_id = ?",
      ).run(
        JSON.stringify({ status: "not_running", observed: "exited", call: null }),
        JSON.stringify({ code: "not_running", observed: "exited" }),
        failed.nodeId,
      );
      w.jobFor(m);
      const q = await w.row(m.session);
      at(w, q, 10);

      expect(await remind(w, m)).toMatchObject({ action: "send", named: [q] });
    } finally {
      w.db.close();
    }
  });

  it("With `dispatch_tag`, only a tagged row is left out; an untagged row to the model seat still reminds.", async () => {
    const w = poolWorld();
    try {
      const m = w.model({ ...SPEC, dispatchTag: "pool" });
      w.idle(w.agent(m, 1, "live"));
      w.jobFor(m);
      const tagged = await w.row(m.session, ["pool"]);
      const untagged = await w.row(m.session);
      at(w, tagged, 10);

      expect(await remind(w, m)).toMatchObject({ action: "send", named: [untagged] });
    } finally {
      w.db.close();
    }
  });

  it("An agent being added that its own open row or held message occupies won't take the row: with max reached, the row reminds.", async () => {
    // A comeback stays `adding` with its own row still assigned to it; once it runs, that row keeps it from receiving.
    for (const occupy of ["own row", "held message"] as const) {
      const w = poolWorld();
      try {
        const m = w.model({ ...SPEC, max: 1 });
        const s1 = w.agent(m, 1, "adding", null);
        w.jobFor(m);
        const q = await w.row(m.session);
        at(w, q, 10);
        // empty, the agent being added still takes the row
        expect(await remind(w, m), occupy).toEqual(LEFT_OUT(m));

        if (occupy === "own row") await w.row(s1.session);
        else w.holdMessage(s1, "held-for-s1");
        expect(await remind(w, m), occupy).toMatchObject({ action: "send", named: [q] });
      } finally {
        w.db.close();
      }
    }
  });

  it("Once the pool has no live agent, room under max counts only when the cooldown lets an add happen before the row's wait ends; while it has one, the row is the pool's.", async () => {
    // dispatch_after_s 60, the job's 60 s interval and a 600 s cooldown: a row 90 s old waits until it is 120 s old.
    // The live agent's pane then exits: with a live agent the pool owns the row whatever its capacity.
    const cooling = async (drainedAfterRowSeconds: number) => {
      const w = poolWorld();
      const m = w.model({ ...SPEC, max: 2, cooldownSeconds: 600 });
      const s1 = w.agent(m, 1, "drained", null);
      const s2 = w.agent(m, 2, "live");
      w.idle(s2);
      const job = w.jobFor(m);
      expect(job.scanIntervalSeconds ?? job.intervalSeconds).toBe(60);
      const q = await w.row(m.session);
      const drainedAt = new Date(Date.parse(w.queue.getById(q)!.tsCreated) + drainedAfterRowSeconds * 1000).toISOString();
      w.db.prepare("UPDATE seat_pool_slots SET phase_changed_at = ? WHERE node_id = ?").run(drainedAt, s1.nodeId);
      at(w, q, 90);
      return { w, m, s2, q };
    };

    // the only slot drained 30 s ago: the cooldown ends 570 s from now, long after the row's wait
    const late = await cooling(60);
    try {
      expect(await remind(late.w, late.m)).toEqual(LEFT_OUT(late.m));
      late.w.paneExited(late.s2);
      expect(await remind(late.w, late.m)).toMatchObject({ action: "send", named: [late.q] });
    } finally {
      late.w.db.close();
    }

    // drained 590 s ago: the cooldown ends 10 s from now, before the row's wait does, so the room counts
    const early = await cooling(-500);
    try {
      early.w.paneExited(early.s2);
      expect(await remind(early.w, early.m)).toEqual(LEFT_OUT(early.m));
    } finally {
      early.w.db.close();
    }
  });

  it.each(["own row", "held message"] as const)("Room under max counts only the agents the plan adds before the row's wait ends: an agent being added that its %s occupies counts toward the size the plan wants, so with max 2 the plan adds none and the older row reminds.", async (occupy) => {
    const w = poolWorld();
    try {
      const spec = { ...SPEC, max: 2 };
      const m = w.model(spec);
      const s1 = w.agent(m, 1, "adding", null);
      const job = w.jobFor(m);
      const older = await w.row(m.session);
      if (occupy === "own row") await w.row(s1.session);
      else w.holdMessage(s1, "held-for-s1");
      const olderAt = Date.parse(w.queue.getById(older)!.tsCreated);
      const windowEnd = olderAt + (SPEC.dispatchAfterSeconds + (job.scanIntervalSeconds ?? job.intervalSeconds)) * 1000;
      /** The add the planner makes at `ms`, as the cycle reads the pool (no drain step on record, so no cooldown). */
      const added = (ms = w.clock.now.getTime()) => planSeatPool(spec, w.read(m), ms).intents.filter((i) => i.kind === "add");
      const named = async () => {
        const result = await remind(w, m);
        return { action: result.action, named: [...(result.named ?? [])].sort() };
      };

      // past dispatch_after_s, inside the window: the planner adds no agent, so the row reminds
      at(w, older, SPEC.dispatchAfterSeconds + 10);
      expect(added()).toEqual([]);
      expect(await named()).toEqual({ action: "send", named: [older] });

      // a row that can't move before the older row's window ends: until then the planner adds none, and both remind
      const late = await w.row(m.session);
      w.db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(new Date(olderAt + 70_000).toISOString(), late);
      expect(added(windowEnd - 1)).toEqual([]);
      expect(await named()).toEqual({ action: "send", named: [older, late].sort() });

      // a second row that can move: the planner adds one agent, which takes only the older row
      const newer = await w.row(m.session);
      w.db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(new Date(olderAt + 1_000).toISOString(), newer);
      expect(added()).toEqual([{ kind: "add", count: 1 }]);
      expect(await named()).toEqual({ action: "send", named: [newer, late].sort() });
    } finally {
      w.db.close();
    }
  });

  // A row the pool owns by its tag (pending, unclaimed, to the model) stays the pool's whatever its capacity now, while the
  // pool is not draining and has a live agent: the pool moves it once an agent frees up or it can add one.
  it.each(["at max", "in cooldown"] as const)("A pool with a live agent owns its dispatch-tagged row to the model with no capacity (%s): the model seat is not reminded, inside the window or past it.", async (full) => {
    const w = poolWorld();
    try {
      const m = w.model(full === "at max"
        ? { ...SPEC, max: 1, dispatchTag: "pool" }
        : { ...SPEC, max: 2, cooldownSeconds: 600, dispatchTag: "pool" });
      const drained = full === "in cooldown" ? w.agent(m, 1, "drained", null) : null;
      w.working(w.agent(m, drained ? 2 : 1, "live"));
      const job = w.jobFor(m);
      const q = await w.row(m.session, ["pool"]);
      // in cooldown: the pool's latest step, a drain, came as the row arrived, so the plan adds no agent for 600 s
      if (drained) w.db.prepare("UPDATE seat_pool_slots SET phase_changed_at = ? WHERE node_id = ?").run(w.queue.getById(q)!.tsCreated, drained.nodeId);

      at(w, q, 10);
      expect(await remind(w, m)).toEqual(LEFT_OUT(m));
      at(w, q, SPEC.dispatchAfterSeconds + (job.scanIntervalSeconds ?? job.intervalSeconds) + 30);
      expect(await remind(w, m)).toEqual(LEFT_OUT(m));
    } finally {
      w.db.close();
    }
  });

  it.each(["drains", "has no live agent"] as const)("The pool's dispatch-tagged row reminds the model seat once the pool can no longer move it: the pool %s.", async (gone) => {
    const w = poolWorld();
    try {
      const spec = { ...SPEC, max: 1, dispatchTag: "pool" };
      const m = w.model(spec);
      const s1 = w.agent(m, 1, "live");
      w.working(s1);
      w.jobFor(m);
      const q = await w.row(m.session, ["pool"]);
      at(w, q, 10);
      expect(await remind(w, m)).toEqual(LEFT_OUT(m));

      if (gone === "drains") w.rigRepo.setNodePool(m.nodeId, { spec: { ...spec, drain: true } });
      else w.paneExited(s1);
      expect(await remind(w, m)).toMatchObject({ action: "send", named: [q] });
    } finally {
      w.db.close();
    }
  });

  it("With no capacity, a row to the model seat without the pool's dispatch tag still reminds; the tagged row is the pool's.", async () => {
    const w = poolWorld();
    try {
      const m = w.model({ ...SPEC, max: 1, dispatchTag: "pool" });
      w.working(w.agent(m, 1, "live"));
      w.jobFor(m);
      const tagged = await w.row(m.session, ["pool"]);
      const untagged = await w.row(m.session);
      at(w, tagged, 10);

      expect(await remind(w, m)).toMatchObject({ action: "send", named: [untagged] });
    } finally {
      w.db.close();
    }
  });

  it("A dispatch-tagged row the model seat has claimed is not the pool's: it reminds.", async () => {
    const w = poolWorld();
    try {
      const m = w.model({ ...SPEC, max: 1, dispatchTag: "pool" });
      w.working(w.agent(m, 1, "live"));
      w.jobFor(m);
      const q = await w.row(m.session, ["pool"]);
      w.queue.claim({ qitemId: q, destinationSession: m.session });
      at(w, q, 10);

      expect(await remind(w, m)).toMatchObject({ action: "send", named: [q] });
    } finally {
      w.db.close();
    }
  });

  it("With no `dispatch_tag`, a pool with a busy live agent at max owns every row to the model seat, past the window too.", async () => {
    const w = poolWorld();
    try {
      const m = w.model({ ...SPEC, max: 1 });
      w.working(w.agent(m, 1, "live"));
      const job = w.jobFor(m);
      const q = await w.row(m.session);
      at(w, q, SPEC.dispatchAfterSeconds + (job.scanIntervalSeconds ?? job.intervalSeconds) + 30);

      expect(await remind(w, m)).toEqual(LEFT_OUT(m));
    } finally {
      w.db.close();
    }
  });

  it("A live agent above a lowered max can't take the row: with max 0, the pool owns nothing and the row reminds.", async () => {
    const w = poolWorld();
    try {
      const m = w.model({ ...SPEC, max: 0, dispatchTag: "pool" });
      w.working(w.agent(m, 1, "live"));
      w.jobFor(m);
      const q = await w.row(m.session, ["pool"]);
      at(w, q, 10);

      expect(await remind(w, m)).toMatchObject({ action: "send", named: [q] });
    } finally {
      w.db.close();
    }
  });

  it("A row the dispatch guard vetoes stays with the pool inside the window; once a free agent could have taken it, it reminds the model seat.", async () => {
    const w = poolWorld();
    try {
      const m = w.model({ ...SPEC, dispatchTag: "pool", dispatchGuard: ["/usr/local/bin/pool-guard"] });
      w.idle(w.agent(m, 1, "live"));
      const job = w.jobFor(m);
      const q = await w.row(m.session, ["pool"]);
      w.hooks.guard = async () => ({ verdict: "veto", message: "leased by another seat" });

      at(w, q, SPEC.dispatchAfterSeconds + 10);
      await w.evaluate(job.jobId);
      expect(w.destinationOf(q)).toBe(m.session);
      expect(await remind(w, m)).toEqual(LEFT_OUT(m));
      at(w, q, SPEC.dispatchAfterSeconds + (job.scanIntervalSeconds ?? job.intervalSeconds));
      expect(await remind(w, m)).toMatchObject({ action: "send", named: [q] });
    } finally {
      w.db.close();
    }
  });

  it("Rows behind a row the guard vetoes every evaluation remind too: once an agent has been free a whole evaluation, every row past its window is the model seat's.", async () => {
    const w = poolWorld();
    try {
      const m = w.model({ ...SPEC, dispatchTag: "pool", dispatchGuard: ["/usr/local/bin/pool-guard"] });
      w.idle(w.agent(m, 1, "live"));
      const job = w.jobFor(m);
      const front = await w.row(m.session, ["pool"]);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const behind = await w.row(m.session, ["pool"]);
      w.hooks.guard = async (input) => (input.qitemId === front ? { verdict: "veto", message: "leased by another seat" } : { verdict: "allow" });

      // both can move: the plan hands the free agent the front row, which the guard vetoes; the row behind gets no agent
      at(w, behind, SPEC.dispatchAfterSeconds + 10);
      await w.evaluate(job.jobId);
      expect([w.destinationOf(front), w.destinationOf(behind)]).toEqual([m.session, m.session]);
      at(w, behind, SPEC.dispatchAfterSeconds + (job.scanIntervalSeconds ?? job.intervalSeconds));
      const result = await remind(w, m);
      expect({ action: result.action, named: [...(result.named ?? [])].sort() }).toEqual({ action: "send", named: [front, behind].sort() });
    } finally {
      w.db.close();
    }
  });

  it("A live agent that never frees up keeps the row the pool's only for a bounded time: past SEAT_POOL_OWNED_EVALUATIONS evaluations after its window, the row reminds.", async () => {
    const w = poolWorld();
    try {
      const m = w.model({ ...SPEC, max: 1, dispatchTag: "pool" });
      w.working(w.agent(m, 1, "live"));
      const job = w.jobFor(m);
      const q = await w.row(m.session, ["pool"]);
      const cadence = job.scanIntervalSeconds ?? job.intervalSeconds;
      // SEAT_POOL_OWNED_EVALUATIONS (5) evaluations past the window
      const ownedFor = SPEC.dispatchAfterSeconds + (1 + 5) * cadence;

      at(w, q, ownedFor - 1);
      expect(await remind(w, m)).toEqual(LEFT_OUT(m));
      at(w, q, ownedFor);
      expect(await remind(w, m)).toMatchObject({ action: "send", named: [q] });
    } finally {
      w.db.close();
    }
  });

  // A pool whose cooldown is longer than the reminder's 15 min escalation bound. An agent free for a whole evaluation gives
  // the row back to the reminder, and then goes to work before the pool's hold on the row would have ended.
  const givenBack = async (w: World) => {
    const m = w.model({ ...SPEC, max: 1, cooldownSeconds: 3600, dispatchTag: "pool" });
    const s1 = w.agent(m, 1, "live");
    w.idle(s1);
    const job = w.jobFor(m);
    const q = await w.row(m.session, ["pool"]);
    const windowEnd = SPEC.dispatchAfterSeconds + (job.scanIntervalSeconds ?? job.intervalSeconds);
    at(w, q, windowEnd);
    return { m, s1, q, windowEnd };
  };

  // Alone, the reminder's rows are unchanged since it was delivered. Beside another row, a later one keeps the owner waiting
  // out its interval: the reminder's other escalation path.
  it.each(["alone", "beside another row"] as const)("A row given back to the reminder and named in it stays there when the free agent goes to work: unclaimed past the bound, it is escalated on time (%s).", async (rows) => {
    const w = poolWorld();
    try {
      const { m, s1, q, windowEnd } = await givenBack(w);
      const named = [q, ...(rows === "alone" ? [] : [await w.row(m.session)])].sort();
      const first = await remind(w, m);
      expect({ action: first.action, named: [...(first.named ?? [])].sort() }).toEqual({ action: "send", named });
      const sent = sentNow(w, m, first);
      if (rows === "beside another row") await w.row(m.session);
      w.working(s1);

      const told: string[][] = [];
      const why = rows === "alone" ? "unchanged-since-last-wake" : "owner-min-interval";
      for (let minutes = 2; minutes <= 20; minutes += 2) {
        at(w, q, windowEnd + minutes * 60);
        expect((await remind(w, m, m.session, { sent, told })).skipped, `${minutes} min`).toMatchObject([{ why }]);
        if (minutes === 14) expect(told).toEqual([]);
      }
      // every row the reminder named, once, 15 min after it
      expect(told).toEqual([named]);
    } finally {
      w.db.close();
    }
  });

  it("Only the rows the last reminder named to this occupant stay the model's, and only for that wait: a row it left out, a successor's rows and a row back from the pool are the pool's.", async () => {
    const w = poolWorld();
    try {
      const { m, s1, q, windowEnd } = await givenBack(w);
      const since = (qitemId: string, atMs: number) => w.db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?")
        .run(new Date(atMs).toISOString(), qitemId);
      // a second row, still inside its window when the reminder goes, so the reminder leaves it out
      const young = await w.row(m.session, ["pool"]);
      since(young, w.clock.now.getTime() - 30_000);
      const first = await remind(w, m);
      expect(first).toMatchObject({ action: "send", named: [q] });
      const sent = sentNow(w, m, first);
      const told: string[][] = [];

      w.working(s1);
      for (const minutes of [2, 18]) {
        at(w, q, windowEnd + minutes * 60);
        expect((await remind(w, m, m.session, { sent, told })).skipped).toMatchObject([{ why: "unchanged-since-last-wake" }]);
      }
      expect(told).toEqual([[q]]);
      // a successor in the model seat got no reminder
      expect(await remind(w, m, m.session, { sent, generation: "gen-2" })).toEqual(LEFT_OUT(m));

      // the pool moves the row to its agent and it comes back to the model: its wait starts again
      w.queue.routeToFallback(q, s1.session, "test: moved", { expectState: "pending" });
      w.queue.routeToFallback(q, m.session, "test: moved back", { expectState: "pending" });
      w.db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND actor_session = ?").run(w.clock.now.toISOString(), q, FALLBACK_ACTOR);
      w.clock.now = new Date(w.clock.now.getTime() + 30_000);
      expect(await remind(w, m, m.session, { sent })).toEqual(LEFT_OUT(m));
    } finally {
      w.db.close();
    }
  });

  // The engine keeps an attempt whose recipient couldn't be resolved before any input (#5449) in the reminder's history.
  it("An attempt that never reached the model seat isn't its last reminder: the row it named is the pool's again when the free agent goes to work, until a reminder is sent.", async () => {
    const w = poolWorld();
    try {
      const { m, s1, q, windowEnd } = await givenBack(w);
      let reaches = false;
      const engine = new WatchdogPolicyEngine({
        jobsRepo: w.jobsRepo, historyLog: w.history, eventBus: w.bus, now: () => w.clock.now, resolveTargetGeneration: () => "gen-1",
        additionalPolicies: [reminderPolicy(w, m, m.session, { history: w.history })],
        deliver: async () => reaches ? { status: "ok", fact: readSendOutcome({ ok: true }, "submitted") }
          : { status: "failed", inputPhase: "not_reached", recipientUnresolved: true, error: "recipient unresolved" },
      });
      const job = w.jobsRepo.register({ policy: PARKED_OWNER_POLICY_NAME, targetSession: makeRigAnchor(m.rigName),
        intervalSeconds: 120, registeredBySession: "daemon@kernel", specYaml: "interval_seconds: 120\n" });
      const scan = async (minutes: number) => {
        at(w, q, windowEnd + minutes * 60);
        return engine.evaluate(w.jobsRepo.getByIdOrThrow(job.jobId));
      };
      const leftOut = { action: "skip", notes: { skippedSeats: [{ seat: m.session, why: "pool-dispatch-window" }] } };

      expect((await scan(0)).history).toMatchObject({ outcome: "failed", evaluationNotes: {
        obligations: [q], occupantGeneration: "gen-1", deliveryInputPhase: "not_reached", deliveryRecipientUnresolved: true } });
      w.working(s1);
      expect((await scan(2)).outcome).toMatchObject(leftOut);

      // the agent is free again, and this time the reminder is typed and sent: the row stays the model's
      w.idle(s1);
      reaches = true;
      expect((await scan(4)).history).toMatchObject({ outcome: "sent", evaluationNotes: { obligations: [q] } });
      w.working(s1);
      expect((await scan(6)).outcome).toMatchObject({ action: "skip", notes: { skippedSeats: [{ why: "unchanged-since-last-wake" }] } });
    } finally {
      w.db.close();
    }
  });

  /** The model seat running in an adopted physical session (a tmux name of its own, outside the rig's canonical names), as
   *  adopting it records the session and its binding. */
  const adoptSeat = (w: World, nodeId: string, name: string) => {
    const session = w.sessions.registerClaimedSession(nodeId, name);
    w.sessions.updateBinding(nodeId, { tmuxSession: name, tmuxPane: "%1" });
    return session;
  };

  it("A model seat running in an adopted physical session: the rows the pool will move are left out of that seat's reminder, sent to either of its names, and the pool moves them.", async () => {
    const w = poolWorld();
    try {
      const m = w.model();
      adoptSeat(w, m.nodeId, "adopted-pane");
      const s1 = w.agent(m, 1, "live");
      w.idle(s1);
      const job = w.jobFor(m);
      const logical = await w.row(m.session);
      const physical = await w.row("adopted-pane");
      // the physical row is the younger, so the pool's one free agent takes the logical row
      w.db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?")
        .run(new Date(Date.parse(w.queue.getById(logical)!.tsCreated) + 1_000).toISOString(), physical);
      // the queue reads both rows as the adopted seat's, and as the model's
      const open = (name: string) => w.queue.listOpenObligations(name, 100).map((r) => r.qitemId).sort();
      expect(open("adopted-pane")).toEqual([logical, physical].sort());
      expect(open(m.session)).toEqual([logical, physical].sort());

      at(w, logical, 10);
      expect(await remind(w, m, "adopted-pane")).toEqual(LEFT_OUT(m, "adopted-pane"));
      // past dispatch_after_s, before the next evaluation: still the pool's, and its evaluation moves the older row
      at(w, logical, SPEC.dispatchAfterSeconds + 30);
      expect(await remind(w, m, "adopted-pane")).toEqual(LEFT_OUT(m, "adopted-pane"));
      await w.evaluate(job.jobId);
      expect(w.destinationOf(logical)).toBe(s1.session);
    } finally {
      w.db.close();
    }
  });

  it.each([
    ["another member's adopted physical session, which that member holds now", "adopted-pane", "other"],
    ["the model's former adopted session, which another member holds now", "adopted-pane", "former"],
    ["another member's canonical name, which no node holds now", "dev-other@pool-rig", "stopped"],
    ["a former canonical name of the model, among its aliases, which another member holds now", "dev-before@pool-rig", "alias"],
    ["a former canonical name of the model, among its aliases, which another member held after it and no node holds now", "dev-before@pool-rig", "released"],
  ] as const)("A name that isn't the model seat's now gets no dispatch window, even for the model's rows: %s.", async (_case, name, setup) => {
    const w = poolWorld();
    try {
      const m = w.model();
      const formerAlias = setup === "alias" || setup === "released";
      if (setup === "former") {
        const ended = adoptSeat(w, m.nodeId, name);
        // the model's adopted session ends and its binding goes
        w.sessions.markDetached(ended.id);
        w.db.prepare("DELETE FROM bindings WHERE node_id = ?").run(m.nodeId);
      }
      // the model ran under this canonical name before, so the name stays among its aliases
      if (formerAlias) w.sessions.markDetached(w.sessions.registerSession(m.nodeId, name).id);
      const other = w.rigRepo.addNode(m.rigId, "dev.other", { runtime: "claude-code", podId: m.podId });
      if (setup === "stopped") w.sessions.markIntentionallyStopped(w.sessions.registerSession(other.id, name).id);
      else if (formerAlias) {
        // the other member launched under that name: its session and its tmux binding
        const taken = w.sessions.registerSession(other.id, name);
        w.sessions.updateBinding(other.id, { tmuxSession: name, tmuxPane: "%2" });
        if (setup === "released") {
          // and its session ended and its binding went: no node holds the name now, and the other seat's session keeps it
          w.sessions.markDetached(taken.id);
          w.db.prepare("DELETE FROM bindings WHERE node_id = ?").run(other.id);
        }
      }
      else adoptSeat(w, other.id, name);
      if (formerAlias) expect(resolveSeatPoolModel(w.db, m.nodeId)!.aliases).toContain(name);
      w.idle(w.agent(m, 1, "live"));
      w.jobFor(m);
      const q = await w.row(m.session);
      at(w, q, 10);
      const window = (seat: string) => [...poolExecutor.readSeatPoolDispatchWindow({ ...w.deps, jobsRepo: w.jobsRepo }, seat, [q])];

      expect(window(m.session)).toEqual([q]);
      expect(window(name)).toEqual([]);
    } finally {
      w.db.close();
    }
  });
});

describe("seatPoolOwnedRows: the model's rows the pool owns whatever its capacity", () => {
  const MODEL = "dev-impl@r";
  const NOW = Date.parse("2026-11-18T12:00:00.000Z");
  /** `seconds` before NOW, as an ISO time. */
  const ago = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();
  const agentFacts = (over: Partial<SeatPoolAgentFacts> = {}): SeatPoolAgentFacts => ({
    slotNumber: 1, sessionName: "dev-impl-s1@r", phase: "live", attemptState: null, running: true, idleAtPrompt: false,
    idleSince: null, openRows: 1, heldCount: 0, ...over,
  });
  /** A free agent, idle at its prompt since `seconds` ago. */
  const freeFor = (seconds: number, over: Partial<SeatPoolAgentFacts> = {}) =>
    agentFacts({ idleAtPrompt: true, idleSince: ago(seconds), openRows: 0, ...over });
  const pending = (qitemId: string, waitedSeconds = 10, tags: string[] = ["pool"], destination = MODEL): SeatPoolPendingRow => ({
    qitemId, destination, waitingSince: ago(waitedSeconds), tags,
  });
  const spec = { drain: false, dispatchTag: "pool" as string | null, max: 1, dispatchAfterSeconds: 60, cooldownSeconds: 60 };
  /** The job's next scheduled evaluation, in seconds: a row's window is 60 + 60 s. */
  const EVAL = 60;
  const owned = (s: typeof spec, agents: SeatPoolAgentFacts[], rows: SeatPoolPendingRow[]) =>
    [...seatPoolOwnedRows(s, { modelSession: MODEL, agents, pending: rows }, EVAL, NOW)].sort();

  it("a busy live agent at max: every tagged row to the model is the pool's, past the window too; an untagged one and a drained agent's are not", () => {
    const agents = [agentFacts(), agentFacts({ slotNumber: 2, sessionName: "dev-impl-s2@r", phase: "drained", running: false, openRows: 0 })];
    const rows = [pending("q-tagged"), pending("q-late", 300), pending("q-untagged", 10, []), pending("q-drained", 10, ["pool"], "dev-impl-s2@r")];
    expect(owned(spec, agents, rows)).toEqual(["q-late", "q-tagged"]);
    expect(owned({ ...spec, dispatchTag: null }, agents, rows)).toEqual(["q-late", "q-tagged", "q-untagged"]);
  });

  it("none under drain, none with no live agent (adding, draining, drained or not running) and none when every live agent is above max", () => {
    const rows = [pending("q-1")];
    expect(owned({ ...spec, drain: true }, [agentFacts()], rows)).toEqual([]);
    for (const agent of [
      agentFacts({ phase: "adding", attemptState: "issued" }),
      agentFacts({ phase: "draining" }),
      agentFacts({ phase: "drained" }),
      agentFacts({ running: false }),
    ]) {
      expect(owned(spec, [agent], rows), agent.phase).toEqual([]);
    }
    expect(owned(spec, [], rows)).toEqual([]);
    expect(owned({ ...spec, max: 0 }, [agentFacts()], rows)).toEqual([]);
    // a live agent within max keeps the rows the pool's, even beside one above it
    expect(owned(spec, [agentFacts(), agentFacts({ slotNumber: 2, sessionName: "dev-impl-s2@r" })], rows)).toEqual(["q-1"]);
  });

  it("once an agent has been free a whole evaluation, every row past its window is the model's again", () => {
    const free = [freeFor(3600)];
    // inside its window the row stays the pool's, free agent or not
    expect(owned(spec, free, [pending("q-1", 119)])).toEqual(["q-1"]);
    // past its window, with that agent free all along: the pool did not move it, so it is the model's
    expect(owned(spec, free, [pending("q-1", 120)])).toEqual([]);
    // one such agent, two rows past their windows (the guard vetoes the older, say): both are the model's, the one behind
    // too, and a row inside its window stays the pool's
    expect(owned({ ...spec, max: 2 }, free, [pending("q-old", 300), pending("q-new", 200), pending("q-young", 30)])).toEqual(["q-young"]);
    // a row whose waiting time can't be read ahead of them changes nothing
    expect(owned(spec, free, [{ ...pending("q-bad"), waitingSince: "not a time" }, pending("q-1", 200)])).toEqual([]);
    // an agent free for less than an evaluation, or with no known idle time: the pool hasn't had its turn yet
    expect(owned(spec, [freeFor(EVAL - 1)], [pending("q-1", 300)])).toEqual(["q-1"]);
    expect(owned(spec, [freeFor(0, { idleSince: null })], [pending("q-1", 300)])).toEqual(["q-1"]);
  });

  it("no row stays the pool's for more than SEAT_POOL_OWNED_EVALUATIONS evaluations (or one cooldown) past its window, even with no free agent", () => {
    const ownedFor = spec.dispatchAfterSeconds + (1 + 5) * EVAL;
    expect(owned(spec, [agentFacts()], [pending("q-1", ownedFor - 1)])).toEqual(["q-1"]);
    expect(owned(spec, [agentFacts()], [pending("q-1", ownedFor)])).toEqual([]);
    expect(SEAT_POOL_OWNED_EVALUATIONS).toBe(5);
    // a cooldown longer than those evaluations holds the row until the pool can add again
    const cooling = { ...spec, cooldownSeconds: 600 };
    const ownedForCooling = spec.dispatchAfterSeconds + EVAL + 600;
    expect(owned(cooling, [agentFacts()], [pending("q-1", ownedForCooling - 1)])).toEqual(["q-1"]);
    expect(owned(cooling, [agentFacts()], [pending("q-1", ownedForCooling)])).toEqual([]);
  });

  it("a row whose waiting time can't be read never moves and is not owned", () => {
    expect(owned(spec, [agentFacts()], [{ ...pending("q-1"), waitingSince: "not a time" }])).toEqual([]);
  });
});
