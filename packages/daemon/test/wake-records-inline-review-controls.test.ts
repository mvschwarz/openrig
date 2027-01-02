// Regressions for the inline review at the records-only head: a queue route that throws still completes its attempt, the
// bridge's settlement finds its deposit by an index and by decision time, a hold's first attribution starts that
// occupant's backoff from zero, and a watchdog reminder whose recipient moved keeps the transport's attempt id.
// Then the later review's: retention orders attempts in the same millisecond as latest() does; a provider report never
// waits for a database writer held elsewhere, and reports read late keep their order; a usage limit recorded before the
// hold store existed is read into a hold at startup; and startup attaches the transport's wake record before its sweep.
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
import type { AgentActivity, RigEvent } from "../src/domain/types.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createDb } from "../src/db/connection.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { providerHoldSeedSeats } from "../src/domain/provider-hold-reconciler.js";
import { activityRoutes } from "../src/routes/activity.js";

const at = (s: number) => new Date(Date.parse("2026-05-16T10:00:00.000Z") + s * 1000);
const eventTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
const seat = (generation: string | null) => ({ nodeId: "node-1", generation, sessionName: "seat-a@stub" });

describe("wake records: inline review controls", () => {
  let db: Database.Database;
  afterEach(async () => { await eventTurn(); db?.close(); });

  const gateFor = (seatOf: WakeGateDeps["seatOf"], attempts = new WakeAttemptsStore(db), now?: () => Date) =>
    new WakeGate({ attempts, reader: wakeDecisionReader({ attempts, holds: new ProviderHoldsStore(db), drainHolds: () => false }), seatOf,
      readSendResult: (result) => sendReceipt(result as SendResult), ...(now ? { now } : {}) });

  it("a queue wake whose route throws before any input route is completed as not delivered (M1), and the error still reaches the caller", async () => {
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
    // The original error reaches the caller: required, not only checked when something was thrown.
    try { await expect(queue.maybeNudge(item.qitemId, item.destinationSession, true, item.sourceSession)).rejects.toThrow("standby read failed"); }
    finally { log.mockRestore(); }
    expect(transport.send).not.toHaveBeenCalled();
    expect(db.prepare("SELECT fact, reporter, completed_at IS NOT NULL AS done FROM wake_attempts").get())
      .toEqual({ fact: "not-delivered", reporter: "openrig-observed", done: 1 });
  });

  it("a queue wake whose terminal send throws after the input route was called is completed as uncertain, not as not delivered (M1)", async () => {
    db = createFullTestDb();
    const rigRepo = new RigRepository(db);
    const registry = new SessionRegistry(db);
    const node = rigRepo.addNode(rigRepo.createRig("my-rig").id, "dev.impl", { role: "worker", runtime: "synth" });
    const session = registry.registerSession(node.id, "dev-impl@my-rig");
    registry.updateStatus(session.id, "running");
    registry.updateBinding(node.id, { tmuxSession: "dev-impl@my-rig" });
    // The send fails partway (not a timeout): the queue route folds it into `failed:`, but input may have been written.
    const transport = { send: vi.fn(async () => { throw new Error("pane write broke"); }) };
    const queue = new QueueRepository(db, new EventBus(db), { transport: transport as never, validateRig: () => true });
    queue.attachWakeGate(gateFor(() => ({ nodeId: node.id, generation: null, sessionName: "dev-impl@my-rig" })));
    const item = await queue.create({ sourceSession: "sender@my-rig", destinationSession: "dev-impl@my-rig", body: "task", nudge: false });
    await queue.maybeNudge(item.qitemId, item.destinationSession, true, item.sourceSession);
    expect(transport.send).toHaveBeenCalledTimes(1);
    expect(queue.getById(item.qitemId)!.lastNudgeResult).toBe("failed:pane write broke");
    expect(db.prepare("SELECT fact, reporter, completed_at IS NOT NULL AS done FROM wake_attempts").get())
      .toEqual({ fact: "failed-effect-unknown", reporter: "openrig-observed", done: 1 });
  });

  it("the bridge's settlement finds the deposit through an outbox index, not a scan", () => {
    db = cloneAllMigrationsTestDb();
    const plan = db.prepare(
      `EXPLAIN QUERY PLAN SELECT attempt_id, decided_at FROM wake_attempts WHERE outbox_id = ? AND fact = 'queued-not-started'
         AND route = 'hook-bridge'`,
    ).all("o-1") as Array<{ detail: string }>;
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

  it("a bridge end already written before the deposit's receipt exists still settles it (M4)", async () => {
    db = cloneAllMigrationsTestDb();
    let clock = 0;
    const attempts = new WakeAttemptsStore(db, { deferWrites: true });
    const gate = gateFor(() => seat("g1"), attempts, () => at(clock));
    const reader = wakeDecisionReader({ attempts, holds: new ProviderHoldsStore(db), drainHolds: () => false });
    const request: WakeRequest = { seat: seat("g1"), decider: "queue", kind: "work-wake", subject: "q-1", evidenceKey: "intent:o-1", now: at(9) };
    const deposit = gate.consider({ sessionName: "seat-a@stub", decider: "queue", kind: "work-wake", subject: "q-1", evidenceKey: "intent:o-1" }).attemptId;
    clock = 1;
    gate.bridgeEnded({ outboxId: "o-1", kind: "not-delivered" });
    await eventTurn(); // the end is written before the send's receipt arrives
    clock = 2;
    gate.complete(deposit, { fact: "queued-not-started", reporter: "openrig-observed", route: "hook-bridge", outboxId: "o-1" });
    expect(decideWake(request, reader).verdict).toMatchObject({ verdict: "deliver", reason: "retry-after-not-delivered" });
    await eventTurn();
    expect(db.prepare("SELECT fact FROM wake_attempts WHERE attempt_id = ?").get(deposit)).toEqual({ fact: "not-delivered" });
  });

  it("an entry reopened after its end and deposited again reads its own later end, not the earlier one (F1)", async () => {
    // The second decision lands after the first end at a later millisecond, and in the same millisecond (R1-C-F1).
    for (const [deferWrites, secondAt] of [[false, 6], [true, 6], [false, 5], [true, 5]] as const) {
      db = cloneAllMigrationsTestDb();
      let clock = 0;
      const attempts = new WakeAttemptsStore(db, { deferWrites });
      const gate = gateFor(() => seat("g1"), attempts, () => at(clock));
      const ask = { sessionName: "seat-a@stub", decider: "queue", kind: "work-wake", subject: "q-1", evidenceKey: "intent:o-1" } as const;
      const first = gate.consider(ask).attemptId;
      gate.complete(first, { fact: "queued-not-started", reporter: "openrig-observed", route: "hook-bridge", outboxId: "o-1" });
      // The typed fallback ends the entry retained, and the held entry is then reopened and deposited again.
      clock = 5;
      gate.bridgeEnded({ outboxId: "o-1", kind: "typed" });
      await eventTurn();
      clock = secondAt;
      const second = gate.consider({ ...ask, explicit: true }).attemptId;
      gate.complete(second, { fact: "queued-not-started", reporter: "openrig-observed", route: "hook-bridge", outboxId: "o-1" });
      const reader = wakeDecisionReader({ attempts, holds: new ProviderHoldsStore(db), drainHolds: () => false });
      expect(attempts.latest(decideWake({ seat: seat("g1"), ...ask, now: at(7) }, reader).attemptKey)?.fact).toBe("queued-not-started");
      clock = 8;
      gate.bridgeEnded({ outboxId: "o-1", kind: "handed-to-hook" });
      await eventTurn();
      expect(db.prepare("SELECT fact FROM wake_attempts ORDER BY rowid").all(), `deferWrites=${deferWrites} secondAt=${secondAt}`)
        .toEqual([{ fact: "unknown" }, { fact: "accepted" }]);
      db.close();
    }
  });

  it("a reopened deposit keeps its place after 10,000 later decisions, so its own end still settles it (R2-C-F1)", async () => {
    db = cloneAllMigrationsTestDb();
    let clock = 0;
    const attempts = new WakeAttemptsStore(db, { deferWrites: true });
    const gate = gateFor(() => seat("g1"), attempts, () => at(clock));
    const ask = { sessionName: "seat-a@stub", decider: "queue", kind: "work-wake", subject: "q-1", evidenceKey: "intent:o-1" } as const;
    const first = gate.consider(ask).attemptId;
    gate.complete(first, { fact: "queued-not-started", reporter: "openrig-observed", route: "hook-bridge", outboxId: "o-1" });
    clock = 5;
    gate.bridgeEnded({ outboxId: "o-1", kind: "typed" });
    const second = gate.consider({ ...ask, explicit: true }).attemptId;
    gate.complete(second, { fact: "queued-not-started", reporter: "openrig-observed", route: "hook-bridge", outboxId: "o-1" });
    await eventTurn();
    // Unrelated decisions, written as they go: more than the store keeps decision places for.
    for (let i = 0; i < 10_001; i++) {
      gate.consider({ sessionName: "seat-a@stub", decider: "queue", kind: "work-wake", subject: `filler-${i}`, evidenceKey: "e" });
      if (i % 1000 === 999) await eventTurn();
    }
    await eventTurn();
    const reader = wakeDecisionReader({ attempts, holds: new ProviderHoldsStore(db), drainHolds: () => false });
    expect(attempts.latest(decideWake({ seat: seat("g1"), ...ask, now: at(7) }, reader).attemptKey)?.fact).toBe("queued-not-started");
    clock = 8;
    gate.bridgeEnded({ outboxId: "o-1", kind: "handed-to-hook" });
    await eventTurn();
    expect(db.prepare("SELECT fact FROM wake_attempts WHERE attempt_id IN (?, ?) ORDER BY rowid").all(first, second))
      .toEqual([{ fact: "unknown" }, { fact: "accepted" }]);
  }, 60_000);

  it("a completed send lets its decision's place go, even when its receipt lands after the decision was written", async () => {
    db = cloneAllMigrationsTestDb();
    const attempts = new WakeAttemptsStore(db, { deferWrites: true });
    const gate = gateFor(() => seat("g1"), attempts, () => at(1));
    const ask = { sessionName: "seat-a@stub", decider: "queue", kind: "work-wake", subject: "q-1", evidenceKey: "intent:o-1" } as const;
    const waiting = gate.consider(ask).attemptId;
    await eventTurn();
    // 10,001 other sends, each decision written before its own (terminal) receipt lands, a thousand at a time.
    for (let batch = 0; batch < 11; batch++) {
      const ids = Array.from({ length: batch === 10 ? 1 : 1000 }, (_, i) =>
        gate.consider({ sessionName: "seat-a@stub", decider: "queue", kind: "work-wake", subject: `other-${batch}-${i}`, evidenceKey: "e" }).attemptId);
      await eventTurn();
      for (const id of ids) gate.complete(id, { fact: "accepted", reporter: "openrig-observed", route: "terminal" });
      await eventTurn();
    }
    gate.complete(waiting, { fact: "queued-not-started", reporter: "openrig-observed", route: "hook-bridge", outboxId: "o-1" });
    gate.bridgeEnded({ outboxId: "o-1", kind: "handed-to-hook" });
    await eventTurn();
    expect(db.prepare("SELECT fact FROM wake_attempts WHERE attempt_id = ?").get(waiting)).toEqual({ fact: "accepted" });
  }, 120_000);

  it("a deposit whose decision's place expired before its receipt reads unknown, never an end by guess (R3-C-F1)", async () => {
    for (const deferWrites of [false, true]) {
      db = cloneAllMigrationsTestDb();
      const attempts = new WakeAttemptsStore(db, { deferWrites });
      const gate = gateFor(() => seat("g1"), attempts, () => at(1));
      const ask = { sessionName: "seat-a@stub", decider: "queue", kind: "work-wake", subject: "q-1", evidenceKey: "intent:o-1" } as const;
      const attempt = gate.consider(ask).attemptId;
      await eventTurn();
      for (let i = 0; i < 10_001; i++) {
        gate.consider({ sessionName: "seat-a@stub", decider: "queue", kind: "work-wake", subject: `filler-${i}`, evidenceKey: "e" });
        if (i % 1000 === 999) await eventTurn();
      }
      await eventTurn();
      // The bridge's end arrives before the send's own deposit receipt.
      gate.bridgeEnded({ outboxId: "o-1", kind: "handed-to-hook" });
      await eventTurn();
      gate.complete(attempt, { fact: "queued-not-started", reporter: "openrig-observed", route: "hook-bridge", outboxId: "o-1" });
      const reader = wakeDecisionReader({ attempts, holds: new ProviderHoldsStore(db), drainHolds: () => false });
      expect(attempts.latest(decideWake({ seat: seat("g1"), ...ask, now: at(2) }, reader).attemptKey)?.fact, `deferWrites=${deferWrites}`).toBe("unknown");
      await eventTurn();
      expect(db.prepare("SELECT fact FROM wake_attempts WHERE attempt_id = ?").get(attempt), `deferWrites=${deferWrites}`).toEqual({ fact: "unknown" });
      db.close();
    }
  }, 120_000);

  it("an unplaced deposit stays unknown when its entry is begun again and a later deposit's end arrives (R4-C-F1)", async () => {
    for (const deferWrites of [false, true]) {
      db = cloneAllMigrationsTestDb();
      const attempts = new WakeAttemptsStore(db, { deferWrites });
      const gate = gateFor(() => seat("g1"), attempts, () => at(1));
      const ask = { sessionName: "seat-a@stub", decider: "queue", kind: "work-wake", subject: "q-1", evidenceKey: "intent:o-1" } as const;
      const deposit = (id: string | null) => gate.complete(id, { fact: "queued-not-started", reporter: "openrig-observed", route: "hook-bridge", outboxId: "o-1" });
      const unplaced = gate.consider(ask).attemptId;
      await eventTurn();
      for (let i = 0; i < 10_001; i++) {
        gate.consider({ sessionName: "seat-a@stub", decider: "queue", kind: "work-wake", subject: `filler-${i}`, evidenceKey: "e" });
        if (i % 1000 === 999) await eventTurn();
      }
      await eventTurn();
      deposit(unplaced);
      // Eight more deposits of the same entry before the next flush: the ninth waiting deposit begins the entry again.
      for (let i = 0; i < 8; i++) deposit(gate.consider({ ...ask, subject: `q-${i + 2}` }).attemptId);
      gate.bridgeEnded({ outboxId: "o-1", kind: "handed-to-hook" });
      await eventTurn();
      expect(db.prepare("SELECT fact FROM wake_attempts WHERE attempt_id = ?").get(unplaced), `deferWrites=${deferWrites}`).toEqual({ fact: "unknown" });
      db.close();
    }
  }, 120_000);

  it("an entry forgotten whole after 10,000 other entries leaves its reopened deposit for its own end, never the earlier one (R2-C-F1)", async () => {
    db = cloneAllMigrationsTestDb();
    let clock = 0;
    const attempts = new WakeAttemptsStore(db, { deferWrites: true });
    const gate = gateFor(() => seat("g1"), attempts, () => at(clock));
    const ask = { sessionName: "seat-a@stub", decider: "queue", kind: "work-wake", subject: "q-1", evidenceKey: "intent:o-1" } as const;
    const first = gate.consider(ask).attemptId;
    gate.complete(first, { fact: "queued-not-started", reporter: "openrig-observed", route: "hook-bridge", outboxId: "o-1" });
    clock = 5;
    gate.bridgeEnded({ outboxId: "o-1", kind: "typed" });
    const second = gate.consider({ ...ask, explicit: true }).attemptId;
    gate.complete(second, { fact: "queued-not-started", reporter: "openrig-observed", route: "hook-bridge", outboxId: "o-1" });
    await eventTurn();
    for (let i = 0; i < 10_001; i++) gate.bridgeEnded({ outboxId: `other-${i}`, kind: "not-delivered" });
    await eventTurn();
    const reader = wakeDecisionReader({ attempts, holds: new ProviderHoldsStore(db), drainHolds: () => false });
    expect(attempts.latest(decideWake({ seat: seat("g1"), ...ask, now: at(7) }, reader).attemptKey)?.fact).toBe("queued-not-started");
    clock = 8;
    gate.bridgeEnded({ outboxId: "o-1", kind: "handed-to-hook" });
    await eventTurn();
    expect(db.prepare("SELECT fact FROM wake_attempts WHERE attempt_id IN (?, ?) ORDER BY rowid").all(first, second))
      .toEqual([{ fact: "unknown" }, { fact: "accepted" }]);
  }, 60_000);

  it("a deposit and its own bridge end in the same millisecond settle, whichever receipt lands first (R1-C-F1)", async () => {
    for (const [deferWrites, receiptFirst] of [[false, true], [true, true], [false, false], [true, false]] as const) {
      db = cloneAllMigrationsTestDb();
      const attempts = new WakeAttemptsStore(db, { deferWrites });
      const gate = gateFor(() => seat("g1"), attempts, () => at(3));
      const deposit = gate.consider({ sessionName: "seat-a@stub", decider: "queue", kind: "work-wake", subject: "q-1", evidenceKey: "intent:o-1" }).attemptId;
      const receipt = () => gate.complete(deposit, { fact: "queued-not-started", reporter: "openrig-observed", route: "hook-bridge", outboxId: "o-1" });
      if (receiptFirst) receipt();
      gate.bridgeEnded({ outboxId: "o-1", kind: "handed-to-hook" });
      if (!receiptFirst) receipt();
      await eventTurn();
      expect(db.prepare("SELECT fact FROM wake_attempts WHERE attempt_id = ?").get(deposit), `deferWrites=${deferWrites} receiptFirst=${receiptFirst}`)
        .toEqual({ fact: "accepted" });
      db.close();
    }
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

describe("wake records: the later review's controls", () => {
  let db: Database.Database;
  const cleanups: Array<() => void> = [];
  afterEach(async () => { await eventTurn(); for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

  it("an uncertain attempt and an accepted one in the same millisecond age out together, as they do at distinct times", () => {
    db = cloneAllMigrationsTestDb();
    cleanups.push(() => db.close());
    const attempts = new WakeAttemptsStore(db);
    const reader = wakeDecisionReader({ attempts, holds: new ProviderHoldsStore(db), drainHolds: () => false });
    const ask = (s: number): WakeRequest => ({ seat: seat("g1"), decider: "queue", kind: "work-wake", subject: "q-1", evidenceKey: "e-1", now: at(s) });
    const attempt = (s: number, fact: "unknown" | "accepted") => {
      const id = attempts.record({ request: ask(s), decision: decideWake(ask(s), reader), enforced: false });
      attempts.complete(id, { fact, reporter: "openrig-observed" }, at(s));
    };
    const left = () => (db.prepare("SELECT fact FROM wake_attempts ORDER BY rowid").all() as Array<{ fact: string }>).map((row) => row.fact);
    const dayLater = at(86_400).toISOString();
    attempt(0, "unknown");
    attempt(0, "accepted");
    expect(attempts.prune(dayLater, 100)).toBe(2);
    expect(left()).toEqual([]);
    attempt(1, "unknown");
    attempt(2, "accepted");
    expect(attempts.prune(dayLater, 100)).toBe(2);
    // A genuinely newest uncertain attempt stays, in the same millisecond too: it was recorded after the accepted one.
    attempt(3, "accepted");
    attempt(3, "unknown");
    expect(attempts.prune(dayLater, 100)).toBe(1);
    expect(left()).toEqual(["unknown"]);
  });

  /** The daemon's own connection to a database file (busy timeout `busyMs`), and a second connection that can hold its writer. */
  const fileDb = (busyMs: number) => {
    const dir = mkdtempSync(join(tmpdir(), "provider-holds-"));
    const file = join(dir, "openrig.sqlite");
    const template = cloneAllMigrationsTestDb();
    writeFileSync(file, template.serialize());
    template.close();
    db = createDb(file);
    db.pragma(`busy_timeout = ${busyMs}`);
    const other = new Database(file);
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => db.close(), () => { if (other.inTransaction) other.exec("ROLLBACK"); other.close(); });
    return other;
  };
  const report = (activity: Partial<AgentActivity>): RigEvent => ({ type: "agent.activity", nodeId: "node-1", sessionName: "seat-a@stub",
    activity: { runtime: "claude-code", generation: "g1", ...activity } as AgentActivity } as RigEvent);
  const limitAt = (s: number) => report({ state: "idle", reason: "usage_limit", rawEvent: "StopFailure", rawSubtype: "rate_limit",
    resetsAt: at(3600).toISOString(), eventAt: at(s).toISOString(), sampledAt: at(s).toISOString() });
  const turnAt = (s: number) => report({ state: "running", rawEvent: "PreToolUse", eventAt: at(s).toISOString(), sampledAt: at(s).toISOString() });

  it("a provider report never waits for a database writer held elsewhere, and is read into its hold once the writer is free", async () => {
    const other = fileDb(400);
    const holds = new ProviderHoldsStore(db);
    const reconciler = new ProviderHoldReconciler({ holds, deferWrites: true, now: () => at(0), currentGeneration: () => "g1", random: () => 0.5 });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    other.exec("BEGIN IMMEDIATE");
    const started = performance.now();
    reconciler.onEvent(limitAt(-10));
    await eventTurn();
    // The report's turn came while the writer was held: it gave up at once rather than wait out the 400 ms busy timeout.
    expect(performance.now() - started).toBeLessThan(200);
    expect(holds.open(seat("g1"))).toEqual([]);
    other.exec("COMMIT");
    await vi.waitFor(() => expect(holds.open(seat("g1"))).toMatchObject([{ kind: "usage_limit", generation: "g1" }]), { timeout: 3000 });
    log.mockRestore();
  });

  it("a hold and the recovery after it, both read late behind a busy writer, keep their order: no stale hold comes back", async () => {
    const other = fileDb(400);
    const holds = new ProviderHoldsStore(db);
    const reconciler = new ProviderHoldReconciler({ holds, deferWrites: true, now: () => at(0), currentGeneration: () => "g1", random: () => 0.5 });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    other.exec("BEGIN IMMEDIATE");
    reconciler.onEvent(limitAt(-10));
    reconciler.onEvent(turnAt(-5));
    await eventTurn();
    other.exec("COMMIT");
    const cleared = () => db.prepare("SELECT cleared_by FROM seat_provider_holds").all();
    await vi.waitFor(() => expect(cleared()).toEqual([{ cleared_by: "seat-running" }]), { timeout: 3000 });
    expect(holds.active(seat("g1"), at(1))).toBeNull();
    // A report older than that recovery, arriving after it, opens nothing either.
    reconciler.onEvent(limitAt(-8));
    await eventTurn();
    expect(cleared()).toEqual([{ cleared_by: "seat-running" }]);
    expect(holds.active(seat("g1"), at(1))).toBeNull();
    log.mockRestore();
  });

  /** A Claude Code seat whose usage limit is recorded through the real hook route and store, before any hold store or
   *  reconciler exists (an upgrade), and the startup seed as the daemon runs it. */
  const upgraded = async () => {
    const clock = { now: Date.now() };
    db = createFullTestDb();
    cleanups.push(() => db.close());
    const rigs = new RigRepository(db);
    const node = rigs.addNode(rigs.createRig("limit-rig").id, "dev.lead", { runtime: "claude-code" });
    const sessions = new SessionRegistry(db);
    const sessionName = "dev-lead@limit-rig";
    const session = sessions.registerSession(node.id, sessionName);
    sessions.updateStatus(session.id, "running");
    db.prepare("UPDATE sessions SET resume_type = 'claude_id', resume_token = 'conv-dev-lead' WHERE node_id = ?").run(node.id);
    const generation = () => sessions.currentOccupantTenure(node.id)?.generationUuid ?? null;
    const eventBus = new EventBus(db);
    const store = new AgentActivityStore({ db, eventBus, now: () => new Date(clock.now),
      resolveOccupantGeneration: (id) => sessions.currentOccupantTenure(id)?.generationUuid ?? null,
      isRegisteredOccupantGeneration: (id, gen) => sessions.isOccupantGenerationRegistered(id, gen),
      isOccupantContinuedByAdoption: (id, gen) => sessions.isOccupantContinuedByAdoption(id, gen) });
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("agentActivityStore" as never, store as never);
      c.set("activityHookToken" as never, "fixture-token" as never);
      c.set("sessionRegistry" as never, sessions as never);
      c.set("eventBus" as never, eventBus as never);
      await next();
    });
    app.route("/api/activity", activityRoutes);
    const post = async (hookEvent: string, subtype: string | null, over: Record<string, unknown> = {}) => {
      const response = await app.request("/api/activity/hooks", { method: "POST",
        headers: { authorization: "Bearer fixture-token", "Content-Type": "application/json" },
        body: JSON.stringify({ sessionName, nodeId: node.id, generation: generation(), runtime: "claude-code", hookEvent, subtype,
          sessionId: "conv-dev-lead", occurredAt: new Date(clock.now).toISOString(), ...over }) });
      expect(response.status).toBe(200);
    };
    const holds = new ProviderHoldsStore(db);
    const startup = (at = clock.now) => new ProviderHoldReconciler({ holds, now: () => new Date(at), random: () => 0.5,
      currentGeneration: (id) => sessions.currentOccupantTenure(id)?.generationUuid ?? null,
      continuedByAdoption: (id, gen) => sessions.isOccupantContinuedByAdoption(id, gen) })
      .seed(providerHoldSeedSeats(db), (seat) => store.latestHeldUsageLimit(seat));
    const current = () => ({ nodeId: node.id, generation: generation(), sessionName });
    return { clock, reset: new Date(clock.now + 3 * 3600_000).toISOString(), node, sessions, sessionName, post, holds, startup, current };
  };

  it("a usage limit recorded before the hold store existed holds its seat after the upgrade's startup, until its reset", async () => {
    const f = await upgraded();
    await f.post("UserPromptSubmit", null);
    f.clock.now += 1000;
    await f.post("StopFailure", "rate_limit", { resetsAt: f.reset });
    expect(f.holds.active(f.current(), new Date(f.clock.now))).toBeNull();
    f.startup();
    expect(f.holds.active(f.current(), new Date(f.clock.now))).toMatchObject({ kind: "usage_limit" });
    expect(Date.parse(f.holds.active(f.current(), new Date(f.clock.now))!.holdUntil)).toBeGreaterThan(Date.parse(f.reset));
  });

  it("the startup seed opens nothing for a limit a newer turn ended, a predecessor's limit, or one past its reset", async () => {
    const ended = await upgraded();
    await ended.post("StopFailure", "rate_limit", { resetsAt: ended.reset });
    ended.clock.now += 1000;
    await ended.post("PreToolUse", null); // a turn that went on (a prompt alone ends nothing, S5)
    ended.startup();
    expect(ended.holds.open(ended.current())).toEqual([]);

    const predecessor = await upgraded();
    await predecessor.post("StopFailure", "rate_limit", { resetsAt: predecessor.reset });
    const next = predecessor.sessions.registerSession(predecessor.node.id, predecessor.sessionName, "handover");
    predecessor.sessions.updateStatus(next.id, "running");
    predecessor.startup();
    expect(predecessor.holds.open(predecessor.current())).toEqual([]);

    const past = await upgraded();
    await past.post("StopFailure", "rate_limit", { resetsAt: past.reset });
    past.startup(Date.parse(past.reset) + 5 * 60_000);
    expect(past.holds.open(past.current())).toEqual([]);
  });

  it("the startup seed keeps a limit across a no-launch adoption, under the adopted occupant", async () => {
    const f = await upgraded();
    await f.post("StopFailure", "rate_limit", { resetsAt: f.reset });
    // The same process adopted again: a new generation, continuing the one the limit was reported under.
    f.sessions.registerClaimedSession(f.node.id, f.sessionName, "adopt");
    f.startup();
    expect(f.holds.active(f.current(), new Date(f.clock.now))).toMatchObject({ kind: "usage_limit" });
  });

  it("startup attaches the transport's wake record before its bridge sweep or the queue can send, and seeds the holds", () => {
    const source = readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");
    const built = source.indexOf("const t = new SessionTransport(");
    const attached = source.indexOf("t.attachWakeGate(wakeGate);", built);
    expect(built).toBeGreaterThan(-1);
    expect(attached).toBeGreaterThan(built);
    expect(attached).toBeLessThan(source.indexOf("queueRepoInstance.attachTransport(t);", built));
    expect(attached).toBeLessThan(source.indexOf("t.sweepHookBridge()", built));
    expect(source).toContain("providerHoldReconciler.seed(providerHoldSeedSeats(db), (seat) => agentActivityStore.latestHeldUsageLimit(seat));");
    expect(source).toMatch(/new ProviderHoldReconciler\(\{ holds: providerHoldsStore, deferWrites: true,/);
  });
});

describe("wake records: the third review's controls", () => {
  let db: Database.Database;
  afterEach(async () => { await eventTurn(); db?.close(); });
  const ask = { sessionName: "seat-a@stub", decider: "queue", kind: "work-wake" as const, subject: "q-1", evidenceKey: "intent:o-1" };
  const request = (s: number): WakeRequest => ({ seat: seat("g1"), decider: "queue", kind: "work-wake", subject: "q-1", evidenceKey: "intent:o-1", now: at(s) });

  it.each([false, true])("a bridge end recorded before the deposit's own receipt reads settled at once, before any flush (attempt written=%s)", (written) => {
    db = cloneAllMigrationsTestDb();
    const attempts = new WakeAttemptsStore(db, { deferWrites: true });
    const reader = wakeDecisionReader({ attempts, holds: new ProviderHoldsStore(db), drainHolds: () => false });
    const gate = new WakeGate({ attempts, reader, seatOf: () => seat("g1"), now: () => at(0) });
    const deposit = gate.consider(ask).attemptId;
    if (written) attempts.flush();
    gate.bridgeEnded({ outboxId: "o-1", kind: "not-delivered" });
    gate.complete(deposit, { fact: "queued-not-started", reporter: "openrig-observed", route: "hook-bridge", outboxId: "o-1" });
    const decision = decideWake(request(1), reader);
    expect(attempts.latest(decision.attemptKey)).toMatchObject({ attemptId: deposit, fact: "not-delivered" });
    expect(decision.verdict).toMatchObject({ verdict: "deliver", reason: "retry-after-not-delivered" });
  });

  const limit = (generation: string): AgentActivity => ({ state: "idle", reason: "usage_limit", rawEvent: "StopFailure", rawSubtype: "rate_limit",
    resetsAt: at(3600).toISOString(), eventAt: at(-10).toISOString(), sampledAt: at(-10).toISOString(), runtime: "claude-code", generation } as AgentActivity);
  it("a report under a generation the ledger confirms the current occupant continues by adoption holds that occupant", () => {
    db = cloneAllMigrationsTestDb();
    const holds = new ProviderHoldsStore(db);
    const reconciler = new ProviderHoldReconciler({ holds, now: () => at(0), random: () => 0.5, currentGeneration: () => "g2",
      continuedByAdoption: (_node, generation) => generation === "g1" });
    reconciler.observe({ nodeId: "node-1", sessionName: "seat-a@stub", activity: limit("g1") });
    expect(holds.active(seat("g2"), at(1))).toMatchObject({ kind: "usage_limit" });
  });

  it("a replaced occupant's report, or one whose continuity can't be read, still holds nothing", () => {
    db = cloneAllMigrationsTestDb();
    const holds = new ProviderHoldsStore(db);
    const make = (continuedByAdoption: (node: string, generation: string) => boolean) => new ProviderHoldReconciler({ holds, now: () => at(0),
      random: () => 0.5, currentGeneration: () => "g2", continuedByAdoption });
    make(() => false).observe({ nodeId: "node-1", sessionName: "seat-a@stub", activity: limit("g0") });
    make(() => { throw new Error("ledger unreadable"); }).observe({ nodeId: "node-1", sessionName: "seat-a@stub", activity: limit("g1") });
    expect(holds.open(seat("g2"))).toEqual([]);
  });
});
