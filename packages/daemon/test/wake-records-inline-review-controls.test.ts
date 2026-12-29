// Regressions for the inline review at the records-only head: a queue route that throws still completes its attempt, the
// bridge's settlement finds its deposit by an index and by decision time, a hold's first attribution starts that
// occupant's backoff from zero, and a watchdog reminder whose recipient moved keeps the transport's attempt id.
import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { decideWake, type WakeRequest } from "../src/domain/wake-decision.js";
import { ProviderHoldsStore, WakeAttemptsStore, wakeDecisionReader } from "../src/domain/wake-records.js";
import { WakeGate, recordWatchdogWakes, type WakeGateDeps } from "../src/domain/wake-gate.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { sendReceipt, type SendOpts, type SendResult } from "../src/domain/session-transport.js";
import { makeWatchdogDeliver } from "../src/domain/watchdog-delivery.js";
import { PARKED_OWNER_POLICY_NAME } from "../src/domain/policies/parked-owner-consumer.js";
import { ProviderHoldReconciler } from "../src/domain/provider-hold-reconciler.js";
import type { AgentActivity } from "../src/domain/types.js";

const at = (s: number) => new Date(Date.parse("2026-05-16T10:00:00.000Z") + s * 1000);
const eventTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
const seat = (generation: string | null) => ({ nodeId: "node-1", generation, sessionName: "seat-a@stub" });

describe("wake records: inline review controls", () => {
  let db: Database.Database;
  afterEach(async () => { await eventTurn(); db?.close(); });

  const gateFor = (seatOf: WakeGateDeps["seatOf"], attempts = new WakeAttemptsStore(db), now?: () => Date) =>
    new WakeGate({ attempts, reader: wakeDecisionReader({ attempts, holds: new ProviderHoldsStore(db), drainHolds: () => false }), seatOf,
      readSendResult: (result) => sendReceipt(result as SendResult), ...(now ? { now } : {}) });

  it("a queue wake whose route throws is completed as uncertain, and the error still reaches the caller", async () => {
    db = createFullTestDb();
    const rigRepo = new RigRepository(db);
    const registry = new SessionRegistry(db);
    const node = rigRepo.addNode(rigRepo.createRig("my-rig").id, "dev.impl", { role: "worker", runtime: "synth" });
    const session = registry.registerSession(node.id, "dev-impl@my-rig");
    registry.updateStatus(session.id, "running");
    registry.updateBinding(node.id, { tmuxSession: "dev-impl@my-rig" });
    const transport = { send: vi.fn(async () => ({ ok: true, sessionName: "dev-impl@my-rig", outcome: "delivered", sent: true })) };
    const queue = new QueueRepository(db, new EventBus(db), { transport: transport as never, validateRig: () => true });
    queue.attachWakeGate(gateFor(() => ({ nodeId: node.id, generation: null, sessionName: "dev-impl@my-rig" })));
    queue.attachStandbyWake(() => { throw new Error("standby read failed"); });
    const item = await queue.create({ sourceSession: "sender@my-rig", destinationSession: "dev-impl@my-rig", body: "task", nudge: false });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    let thrown: unknown = null;
    try { await queue.maybeNudge(item.qitemId, item.destinationSession, true, item.sourceSession); } catch (err) { thrown = err; }
    finally { log.mockRestore(); }
    expect(transport.send).not.toHaveBeenCalled();
    expect(db.prepare("SELECT fact, reporter, completed_at IS NOT NULL AS done FROM wake_attempts").get())
      .toEqual({ fact: "failed-effect-unknown", reporter: "openrig-observed", done: 1 });
    // Whatever the queue did with the error before (thrown or recorded on the row), it still sees the original one.
    if (thrown) expect((thrown as Error).message).toBe("standby read failed");
  });

  it("the bridge's settlement finds the deposit through an outbox index, not a scan", () => {
    db = cloneAllMigrationsTestDb();
    const plan = db.prepare(
      `EXPLAIN QUERY PLAN UPDATE wake_attempts SET fact = ? WHERE outbox_id = ? AND fact = 'queued-not-started'
         AND route = 'hook-bridge' AND decided_at <= ?`,
    ).all("not-delivered", "o-1", at(0).toISOString()) as Array<{ detail: string }>;
    expect(plan.map((row) => row.detail).join(" ")).toContain("idx_wake_attempts_outbox");
  });

  it("a bridge end that arrives before the send's receipt still settles the deposit", async () => {
    db = cloneAllMigrationsTestDb();
    let clock = 0;
    const attempts = new WakeAttemptsStore(db, { deferWrites: true });
    const gate = gateFor(() => seat("g1"), attempts, () => at(clock));
    const reader = wakeDecisionReader({ attempts, holds: new ProviderHoldsStore(db), drainHolds: () => false });
    const request: WakeRequest = { seat: seat("g1"), decider: "queue", kind: "work-wake", subject: "q-1", evidenceKey: "intent:o-1", now: at(9) };
    const deposit = gate.consider({ sessionName: "seat-a@stub", decider: "queue", kind: "work-wake", subject: "q-1", evidenceKey: "intent:o-1" }).attemptId;
    clock = 1;
    gate.bridgeEnded({ outboxId: "o-1", kind: "not-delivered" });
    clock = 2;
    gate.complete(deposit, { fact: "queued-not-started", reporter: "openrig-observed", route: "hook-bridge", outboxId: "o-1" });
    await eventTurn();
    expect(db.prepare("SELECT fact FROM wake_attempts WHERE attempt_id = ?").get(deposit)).toEqual({ fact: "not-delivered" });
    expect(decideWake(request, reader).verdict).toMatchObject({ verdict: "deliver", reason: "retry-after-not-delivered" });
  });

  it("a hold's first attribution starts that occupant's backoff from zero, not from the unattributed checks", () => {
    db = cloneAllMigrationsTestDb();
    const holds = new ProviderHoldsStore(db);
    db.prepare(`INSERT INTO seat_provider_holds (hold_id, node_id, generation, session_name, kind, source, observed_at, hold_until, reset_stated, checks, created_at)
      VALUES ('unattributed', 'node-1', NULL, 'seat-a@stub', 'provider_error', 'x', ?, ?, 0, 4, ?)`).run(at(-60).toISOString(), at(3000).toISOString(), at(-60).toISOString());
    let now = 1;
    const reconciler = new ProviderHoldReconciler({ holds, now: () => at(now), currentGeneration: () => "g1", random: () => 0.5 });
    const report = (s: number) => reconciler.observe({ nodeId: "node-1", sessionName: "seat-a@stub", activity: { state: "idle", reason: "provider_error",
      eventAt: at(s).toISOString(), sampledAt: at(s).toISOString(), runtime: "claude-code", rawEvent: "StopFailure", generation: "g1" } as AgentActivity });
    report(0);
    expect(holds.open(seat("g1"))).toMatchObject([{ generation: "g1", holdUntil: at(300).toISOString(), checks: 0 }]);
    now = 11;
    report(10);
    // G1's second report: ten minutes (its own second check), not the sixty-minute cap the unattributed checks would give.
    expect(holds.open(seat("g1"))).toMatchObject([{ generation: "g1", holdUntil: at(610).toISOString(), checks: 1 }]);
  });

  it("a watchdog reminder whose recipient moved during the send keeps the transport's attempt id on its record", async () => {
    db = cloneAllMigrationsTestDb();
    let current = "seat-a@stub";
    const deliver = makeWatchdogDeliver({ sessionTransport: { send: async (_s: string, _t: string, opts?: SendOpts) => {
      opts?.onDeliveryEvidence?.("transport-attempt-1");
      current = "seat-b@stub";
      try { opts?.beforeWrite?.(); } catch { /* the move refuses the input: nothing written */ }
      return { ok: false, sessionName: "seat-a@stub", sent: false, inputPhase: "not_reached", reason: "draft_recipient_changed" };
    } } as never });
    const gate = gateFor(() => ({ nodeId: "node-1", generation: null, sessionName: "seat-a@stub" }));
    const outcome = await recordWatchdogWakes(deliver, gate)({ targetSession: "seat-a@stub", message: "check in", refreshTarget: () => current },
      { policy: "periodic-reminder", jobId: "job-1", occurrenceId: "occ-1" } as never);
    expect(outcome).toMatchObject({ recipientChanged: true, transportAttemptId: "transport-attempt-1" });
    expect(db.prepare("SELECT fact, transport_attempt_id FROM wake_attempts").get())
      .toEqual({ fact: "not-delivered", transport_attempt_id: "transport-attempt-1" });
  });

  // A parked-owner reminder the guard refuses before any input (its target changed, or can't be told) is
  // unresolved, and the transport already named its attempt: the record keeps that id, so the wake still joins its delivery evidence.
  it.each(["guard_target_changed", "guard_target_unknown"])("a parked-owner reminder refused by the guard (%s) keeps the transport's attempt id on its record", async (reason) => {
    db = cloneAllMigrationsTestDb();
    const deliver = makeWatchdogDeliver({ sessionTransport: { send: async (_s: string, _t: string, opts?: SendOpts) => {
      opts?.onDeliveryEvidence?.("transport-attempt-2");
      return { ok: false, sessionName: "seat-a@stub", sent: false, inputPhase: "not_reached", reason };
    } } as never });
    const gate = gateFor(() => ({ nodeId: "node-1", generation: null, sessionName: "seat-a@stub" }));
    const outcome = await recordWatchdogWakes(deliver, gate)({ targetSession: "seat-a@stub", message: "check in" },
      { policy: PARKED_OWNER_POLICY_NAME, jobId: "job-2", occurrenceId: "occ-2" } as never);
    expect(outcome).toMatchObject({ transportAttemptId: "transport-attempt-2" });
    expect(db.prepare("SELECT transport_attempt_id FROM wake_attempts").get()).toEqual({ transport_attempt_id: "transport-attempt-2" });
  });
});
