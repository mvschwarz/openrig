// Regressions for the third review of the wake records: a hook-bridge deposit settled by the bridge's own end, occupant
// attribution when the ledger can't say who holds the seat, one durable recovery, a provider's stated reset that has
// passed, backoff that counts only the current occupant's checks, and one order for attempts decided at the same time.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { decideWake, type WakeRequest } from "../src/domain/wake-decision.js";
import { ProviderHoldsStore, WakeAttemptsStore, wakeDecisionReader } from "../src/domain/wake-records.js";
import { WakeGate, recordWatchdogWakes, wakeSeatResolver, type WakeGateDeps } from "../src/domain/wake-gate.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { SessionTransport, sendReceipt, type SendOpts, type SendResult } from "../src/domain/session-transport.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import Database from "better-sqlite3";
import { performance } from "node:perf_hooks";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "../src/db/migrate.js";
import { wakeAttemptsSchema } from "../src/db/migrations/233_wake_attempts.js";
import { seatProviderHoldsSchema } from "../src/db/migrations/234_seat_provider_holds.js";
import { SeatColdStarter, classifyColdStartLaunch, coldStartLaunchReceipt } from "../src/domain/seat-cold-start.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { makeWatchdogDeliver } from "../src/domain/watchdog-delivery.js";
import { transportRoutes } from "../src/routes/transport.js";
import { ProviderHoldReconciler } from "../src/domain/provider-hold-reconciler.js";
import type { AgentActivity } from "../src/domain/types.js";

const at = (s: number) => new Date(Date.parse("2026-05-16T10:00:00.000Z") + s * 1000);
const eventTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("wake records stay true to what happened and to whom", () => {
  let db: Database.Database;
  let holds: ProviderHoldsStore;
  beforeEach(() => { db = cloneAllMigrationsTestDb(); holds = new ProviderHoldsStore(db); });
  afterEach(async () => { await eventTurn(); db.close(); });

  const seat = (generation: string | null) => ({ nodeId: "node-1", generation, sessionName: "seat-a@stub" });
  const evidence = (generation: string | null, observed: number, until: number) => ({
    seat: seat(generation), kind: "provider_error" as const, source: "claude-code:StopFailure", observedAt: at(observed), holdUntil: at(until), resetStated: false });
  const openHolds = () => db.prepare("SELECT generation, observed_at AS observedAt, cleared_at AS clearedAt FROM seat_provider_holds ORDER BY rowid").all();

  describe("a hook-bridge deposit is settled by the bridge's own end", () => {
    const setup = (deferWrites: boolean) => {
      const attempts = new WakeAttemptsStore(db, { deferWrites });
      const reader = wakeDecisionReader({ attempts, holds, drainHolds: () => false });
      const gate = new WakeGate({ attempts, reader, seatOf: () => seat("g1"), now: () => at(0) });
      const ask = () => gate.consider({ sessionName: "seat-a@stub", decider: "queue", kind: "work-wake", subject: "q-1", evidenceKey: "intent:o-1" });
      const request: WakeRequest = { seat: seat("g1"), decider: "queue", kind: "work-wake", subject: "q-1", evidenceKey: "intent:o-1", now: at(9) };
      return { attempts, reader, gate, ask, request };
    };

    it.each([false, true])("a deposit the bridge reports not delivered reads not delivered, so the wake is owed again (deferred writes=%s)", async (deferWrites) => {
      const { gate, reader, ask, request } = setup(deferWrites);
      const first = ask().attemptId;
      gate.complete(first, { fact: "queued-not-started", reporter: "openrig-observed", route: "hook-bridge", outboxId: "o-1" });
      expect(decideWake(request, reader).verdict.verdict).toBe("skip");
      gate.bridgeEnded({ outboxId: "o-1", kind: "not-delivered" });
      expect(decideWake(request, reader).verdict).toMatchObject({ verdict: "deliver", reason: "retry-after-not-delivered" });
      await eventTurn();
      const row = db.prepare("SELECT fact, route, outbox_id FROM wake_attempts WHERE attempt_id = ?").get(first);
      expect(row).toEqual({ fact: "not-delivered", route: "hook-bridge", outbox_id: "o-1" });
    });

    it("a bridge handing the deposit to the hook reads accepted; one that never acknowledged reads unknown", async () => {
      const { gate, ask } = setup(false);
      const handed = ask().attemptId;
      gate.complete(handed, { fact: "queued-not-started", reporter: "openrig-observed", route: "hook-bridge", outboxId: "o-1" });
      gate.bridgeEnded({ outboxId: "o-1", kind: "handed-to-hook" });
      const facts = () => (db.prepare("SELECT fact FROM wake_attempts ORDER BY rowid").all() as Array<{ fact: string }>).map((r) => r.fact);
      expect(facts()).toEqual(["accepted"]);
      // Settled once: a second end for the same deposit changes nothing.
      gate.bridgeEnded({ outboxId: "o-1", kind: "not-delivered" });
      expect(facts()).toEqual(["accepted"]);
      const unacked = ask().attemptId;
      gate.complete(unacked, { fact: "queued-not-started", reporter: "openrig-observed", route: "hook-bridge", outboxId: "o-2" });
      gate.bridgeEnded({ outboxId: "o-2", kind: "claimed-unacked" });
      expect(facts()).toEqual(["accepted", "unknown"]);
    });

    it.each([false, true])("every attempt that observed the same pending deposit is settled by its one end (deferred writes=%s)", async (deferWrites) => {
      const { attempts, gate, reader, ask, request } = setup(deferWrites);
      const first = ask().attemptId;
      gate.complete(first, { fact: "queued-not-started", reporter: "openrig-observed", route: "hook-bridge", outboxId: "o-1" });
      attempts.flush(); // the first observation is written; the second still waits in memory
      const second = ask().attemptId;
      gate.complete(second, { fact: "queued-not-started", reporter: "openrig-observed", route: "hook-bridge", outboxId: "o-1" });
      gate.bridgeEnded({ outboxId: "o-1", kind: "not-delivered" });
      expect(decideWake(request, reader).verdict).toMatchObject({ verdict: "deliver", reason: "retry-after-not-delivered" });
      await eventTurn();
      attempts.flush();
      expect(decideWake(request, reader).verdict).toMatchObject({ verdict: "deliver", reason: "retry-after-not-delivered" });
      expect(db.prepare("SELECT fact FROM wake_attempts ORDER BY rowid").all()).toEqual([{ fact: "not-delivered" }, { fact: "not-delivered" }]);
    });

    it("an end for a deposit already written doesn't wait for a held database writer, reads at once, and is written once the writer is free", async () => {
      const dir = mkdtempSync(join(tmpdir(), "wake-settle-"));
      const file = new Database(join(dir, "db.sqlite"), { timeout: 1000 });
      file.pragma("journal_mode = WAL");
      migrate(file, [wakeAttemptsSchema, seatProviderHoldsSchema]);
      const writer = new Database(join(dir, "db.sqlite"), { timeout: 0 });
      const attempts = new WakeAttemptsStore(file, { deferWrites: true });
      const reader = wakeDecisionReader({ attempts, holds: new ProviderHoldsStore(file), drainHolds: () => false });
      const gate = new WakeGate({ attempts, reader, seatOf: () => seat("g1"), now: () => at(0) });
      const request: WakeRequest = { seat: seat("g1"), decider: "queue", kind: "work-wake", subject: "q-1", evidenceKey: "intent:o-1", now: at(9) };
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const deposit = gate.consider({ sessionName: "seat-a@stub", decider: "queue", kind: "work-wake", subject: "q-1", evidenceKey: "intent:o-1" }).attemptId;
        gate.complete(deposit, { fact: "queued-not-started", reporter: "openrig-observed", route: "hook-bridge", outboxId: "o-1" });
        attempts.flush();
        writer.exec("BEGIN IMMEDIATE");
        const started = performance.now();
        gate.bridgeEnded({ outboxId: "o-1", kind: "not-delivered" });
        expect(performance.now() - started).toBeLessThan(80);
        expect(decideWake(request, reader).verdict).toMatchObject({ verdict: "deliver", reason: "retry-after-not-delivered" });
        await eventTurn();
        expect(file.prepare("SELECT fact FROM wake_attempts").get()).toEqual({ fact: "queued-not-started" });
        writer.exec("ROLLBACK");
        await vi.waitFor(() => expect(file.prepare("SELECT fact FROM wake_attempts").get()).toEqual({ fact: "not-delivered" }), { timeout: 3000 });
      } finally {
        if (writer.inTransaction) writer.exec("ROLLBACK");
        log.mockRestore(); writer.close(); file.close(); rmSync(dir, { recursive: true, force: true });
      }
    });

    it("an end for an outbox entry that wasn't a bridge deposit leaves the attempt's receipt as it was", async () => {
      const { gate, ask } = setup(false);
      const typed = ask().attemptId;
      gate.complete(typed, { fact: "accepted", reporter: "openrig-observed", route: "terminal", outboxId: "o-1" });
      gate.bridgeEnded({ outboxId: "o-1", kind: "not-delivered" });
      expect(db.prepare("SELECT fact, route FROM wake_attempts").get()).toEqual({ fact: "accepted", route: "terminal" });
    });
  });

  describe("an occupant the ledger can't name is never taken for permission", () => {
    it("a newer report from another known occupant doesn't replace a hold while the current occupant is unknown", () => {
      holds.hold(evidence("g1", 0, 300), at(1));
      expect(holds.hold({ ...evidence("g0", 10, 600), generationConfirmed: false }, at(11))).toBeNull();
      expect(openHolds()).toEqual([{ generation: "g1", observedAt: at(0).toISOString(), clearedAt: null }]);
    });

    it("a confirmed current occupant's newer report still replaces a predecessor's hold", () => {
      holds.hold(evidence("g1", 0, 300), at(1));
      expect(holds.hold({ ...evidence("g2", 10, 600), generationConfirmed: true }, at(11))).not.toBeNull();
      expect(holds.open(seat("g2")).map((h) => h.generation)).toEqual(["g2"]);
    });

    it("an unattributed report doesn't re-date an attributed hold", () => {
      holds.hold(evidence("g1", 0, 300), at(1));
      expect(holds.hold(evidence(null, 10, 600), at(11))).toBeNull();
      expect(openHolds()).toEqual([{ generation: "g1", observedAt: at(0).toISOString(), clearedAt: null }]);
    });

    it("a newer attributed report keeps its generation on the hold it re-dates", () => {
      holds.hold(evidence(null, 0, 300), at(1));
      holds.hold({ ...evidence("g1", 10, 600), generationConfirmed: true }, at(11));
      expect(openHolds()).toEqual([{ generation: "g1", observedAt: at(10).toISOString(), clearedAt: null }]);
    });

    it("an unattributed recovery clears only unattributed holds", () => {
      holds.hold(evidence("g1", 0, 300), at(1));
      holds.hold({ ...evidence(null, 0, 300), kind: "signed_out" }, at(1));
      holds.clear("node-1", "seat-running", at(20), { observedAt: at(15), generation: null });
      expect(holds.open(seat("g1")).map((h) => [h.kind, h.generation])).toEqual([["provider_error", "g1"]]);
    });

    it("a seat whose occupant is unknown isn't held by another occupant's hold, nor a known occupant by an unattributed one", () => {
      holds.hold(evidence("g1", 0, 300), at(1));
      expect(holds.active(seat(null), at(2))).toBeNull();
      expect(holds.active(seat("g1"), at(2))).not.toBeNull();
      db.exec("DELETE FROM seat_provider_holds");
      holds.hold(evidence(null, 0, 300), at(1));
      expect(holds.active(seat("g1"), at(2))).toBeNull();
      // Two unknowns don't name the same occupant: an unattributed report stays evidence, and holds no seat whose
      // occupant is also unknown, even reported again across an occupant change the ledger didn't see.
      expect(holds.active(seat(null), at(2))).toBeNull();
      holds.hold(evidence(null, 10, 600), at(11));
      expect(holds.active(seat(null), at(12))).toBeNull();
      expect(openHolds()).toEqual([{ generation: null, observedAt: at(10).toISOString(), clearedAt: null }]);
    });

    it("the reconciler doesn't let a report from another occupant replace a hold while the ledger can't say who is current", () => {
      const reconciler = new ProviderHoldReconciler({ holds, now: () => at(20), currentGeneration: () => null, random: () => 0.5 });
      holds.hold(evidence("g1", 0, 900), at(1));
      reconciler.observe({ nodeId: "node-1", sessionName: "seat-a@stub", activity: { state: "idle", reason: "provider_error",
        eventAt: at(10).toISOString(), sampledAt: at(10).toISOString(), runtime: "claude-code", rawEvent: "StopFailure", generation: "g0" } as AgentActivity });
      expect(openHolds()).toEqual([{ generation: "g1", observedAt: at(0).toISOString(), clearedAt: null }]);
    });
  });

  it("a recovery and the holds it ends are one durable change: if clearing fails, no recovery is kept", () => {
    holds.hold(evidence("g1", 0, 300), at(1));
    db.exec(`CREATE TRIGGER fail_clear BEFORE UPDATE OF cleared_at ON seat_provider_holds BEGIN SELECT RAISE(ABORT, 'clear failed'); END`);
    expect(() => holds.clear("node-1", "seat-running", at(20), { observedAt: at(15), generation: "g1" })).toThrow(/clear failed/);
    expect(db.prepare("SELECT COUNT(*) AS n FROM seat_provider_recoveries").get()).toEqual({ n: 0 });
    expect(holds.recoveredSince("node-1", "g1", "provider_error", at(10))).toBe(false);
  });

  describe("the reconciler's dates", () => {
    const limitAt = (reconciler: ProviderHoldReconciler, resetsAt: string, generation = "g1") =>
      reconciler.observe({ nodeId: "node-1", sessionName: "seat-a@stub", activity: { state: "idle", reason: "usage_limit",
        eventAt: at(0).toISOString(), sampledAt: at(0).toISOString(), runtime: "claude-code", rawEvent: "StopFailure", rawSubtype: "rate_limit",
        resetsAt, generation } as AgentActivity });

    it("a stated reset that has passed, jitter included, holds nothing; one still inside its jitter holds to reset plus jitter", () => {
      const reconciler = new ProviderHoldReconciler({ holds, now: () => at(100), random: () => 0.5 });
      limitAt(reconciler, at(-200).toISOString());
      expect(holds.open(seat("g1"))).toEqual([]);
      limitAt(reconciler, at(50).toISOString());
      expect(holds.open(seat("g1"))).toMatchObject([{ kind: "usage_limit", resetStated: true, holdUntil: at(110).toISOString() }]);
    });

    it("backoff counts only the current occupant's checks, not a predecessor's", () => {
      db.prepare(`INSERT INTO seat_provider_holds (hold_id, node_id, generation, session_name, kind, source, observed_at, hold_until, reset_stated, checks, created_at)
        VALUES ('old', 'node-1', 'g0', 'seat-a@stub', 'provider_error', 'x', ?, ?, 0, 4, ?)`).run(at(-60).toISOString(), at(3000).toISOString(), at(-60).toISOString());
      const reconciler = new ProviderHoldReconciler({ holds, now: () => at(1), currentGeneration: () => "g1", random: () => 0.5 });
      reconciler.observe({ nodeId: "node-1", sessionName: "seat-a@stub", activity: { state: "idle", reason: "provider_error",
        eventAt: at(0).toISOString(), sampledAt: at(0).toISOString(), runtime: "claude-code", rawEvent: "StopFailure", generation: "g1" } as AgentActivity });
      expect(holds.open(seat("g1")).filter((h) => h.generation === "g1")).toMatchObject([{ holdUntil: at(300).toISOString(), checks: 0 }]);
    });
  });

  it("attempts decided at the same time read in one order before and after they are written", async () => {
    const attempts = new WakeAttemptsStore(db, { deferWrites: true });
    const reader = wakeDecisionReader({ attempts, holds, drainHolds: () => false });
    const request: WakeRequest = { seat: seat("g1"), decider: "queue", kind: "work-wake", subject: "q-1", evidenceKey: "e", now: at(0) };
    const record = () => attempts.record({ request, decision: decideWake(request, reader), enforced: false });
    // One written, the rest still waiting to be written: the read sees both.
    const ids = [record()];
    await eventTurn();
    ids.push(...Array.from({ length: 5 }, record));
    const before = attempts.latest(decideWake(request, reader).attemptKey)?.attemptId;
    await eventTurn();
    const after = attempts.latest(decideWake(request, reader).attemptKey)?.attemptId;
    expect(before).toBe(ids[ids.length - 1]);
    expect(after).toBe(ids[ids.length - 1]);
  });
});

describe("each wake path's attempt names its seat, its evidence and what the route established", () => {
  let db: Database.Database;
  afterEach(async () => { await eventTurn(); db?.close(); });

  const gateFor = (seatOf: WakeGateDeps["seatOf"], attempts = new WakeAttemptsStore(db)) =>
    new WakeGate({ attempts, reader: wakeDecisionReader({ attempts, holds: new ProviderHoldsStore(db), drainHolds: () => false }), seatOf,
      // As startup wires it: the transport's own reading of a send result.
      readSendResult: (result) => sendReceipt(result as SendResult) });

  it("a queue wake records what the transport established, not the queue's coarser nudge words", async () => {
    db = createFullTestDb();
    const rigRepo = new RigRepository(db);
    const registry = new SessionRegistry(db);
    const node = rigRepo.addNode(rigRepo.createRig("my-rig").id, "dev.impl", { role: "worker", runtime: "synth" });
    const session = registry.registerSession(node.id, "dev-impl@my-rig");
    registry.updateStatus(session.id, "running");
    registry.updateBinding(node.id, { tmuxSession: "dev-impl@my-rig" });
    // Text written and its Enter unconfirmed: the transport says the input may have landed, failed with effect unknown.
    const transport = { send: vi.fn(async () => ({ ok: false, sent: true, inputPhase: "written", reason: "submit_failed", error: "Enter unconfirmed" })) };
    const queue = new QueueRepository(db, new EventBus(db), { transport: transport as never, validateRig: () => true });
    queue.attachWakeGate(gateFor(() => ({ nodeId: node.id, generation: null, sessionName: "dev-impl@my-rig" })));
    const item = await queue.create({ sourceSession: "sender@my-rig", destinationSession: "dev-impl@my-rig", body: "task", nudge: false });
    await queue.maybeNudge(item.qitemId, item.destinationSession, true, item.sourceSession);
    expect(db.prepare("SELECT fact, route FROM wake_attempts").get()).toEqual({ fact: "failed-effect-unknown", route: "terminal" });
    // The queue's own record keeps its words.
    expect(queue.getById(item.qitemId)!.lastNudgeResult).toBe("indeterminate:Enter unconfirmed");
  });

  it("a queue wake the seat's hook bridge took joins the bridge's end through the outbox entry the send returned", async () => {
    db = createFullTestDb();
    const rigRepo = new RigRepository(db);
    const registry = new SessionRegistry(db);
    const node = rigRepo.addNode(rigRepo.createRig("my-rig").id, "dev.impl", { role: "worker", runtime: "synth" });
    const session = registry.registerSession(node.id, "dev-impl@my-rig");
    registry.updateStatus(session.id, "running");
    registry.updateBinding(node.id, { tmuxSession: "dev-impl@my-rig" });
    const transport = { send: vi.fn(async () => ({ ok: true, sessionName: "dev-impl@my-rig", outcome: "bridged", sent: false,
      inputPhase: "not_reached", outboxIds: ["outbox-b1"] })) };
    const queue = new QueueRepository(db, new EventBus(db), { transport: transport as never, validateRig: () => true });
    const gate = gateFor(() => ({ nodeId: node.id, generation: null, sessionName: "dev-impl@my-rig" }));
    queue.attachWakeGate(gate);
    const item = await queue.create({ sourceSession: "sender@my-rig", destinationSession: "dev-impl@my-rig", body: "task", nudge: false });
    await queue.maybeNudge(item.qitemId, item.destinationSession, true, item.sourceSession);
    expect(db.prepare("SELECT fact, route, outbox_id FROM wake_attempts").get())
      .toEqual({ fact: "queued-not-started", route: "hook-bridge", outbox_id: "outbox-b1" });
    gate.bridgeEnded({ outboxId: "outbox-b1", kind: "not-delivered" });
    expect(db.prepare("SELECT fact FROM wake_attempts").get()).toEqual({ fact: "not-delivered" });
  });

  it("a cold start that started the seat at a runtime prompt took the launch; one stopped for a decision before launching was held", () => {
    const outcome = (status: string) => classifyColdStartLaunch("dev.impl", { ok: true, launched: [{ logicalId: "dev.impl", status }] } as never);
    expect(coldStartLaunchReceipt(outcome("attention_required")).fact).toBe("accepted");
    expect(coldStartLaunchReceipt(outcome("awaiting-decision")).fact).toBe("held");
    expect(coldStartLaunchReceipt(outcome("resumed")).fact).toBe("accepted");
    expect(coldStartLaunchReceipt(outcome("left_attached")).fact).toBe("not-delivered");
    expect(coldStartLaunchReceipt(outcome("crashed")).fact).toBe("failed-effect-unknown");
  });

  it("a cold start's attempt names the seat's current occupant, as the ledger has it", async () => {
    db = cloneAllMigrationsTestDb();
    db.exec(`INSERT INTO rigs(id,name) VALUES ('r1','fixture');
      INSERT INTO nodes(id,rig_id,logical_id,runtime) VALUES ('n1','r1','dev.impl','pi'),('n2','r1','dev.rev','pi');
      INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('b1','n1','dev-impl@fixture','%1'),('b2','n2','dev-rev@fixture','%2');
      INSERT INTO sessions(id,node_id,session_name,status,created_at,intentionally_stopped)
        VALUES ('s2','n2','dev-rev@fixture','running','2026-05-01T00:00:00Z',0);
      INSERT INTO sessions(id,node_id,session_name,status,created_at,intentionally_stopped)
        VALUES ('s1','n1','dev-impl@fixture','exited','2026-05-01T00:00:00Z',0);`);
    let launches = 0;
    const starter = new SeatColdStarter({ db, deliveryGuard: new SeatDeliveryGuard(db, (t) => resolveGuardTarget(db, t)),
      probeSession: async (name) => ({ state: name === "dev-rev@fixture" ? "present" : "absent" }),
      launchSingleNode: async () => { launches++; return { ok: true, launched: [{ logicalId: "dev.impl", status: "resumed" }] }; },
      getNodeLaunchRecipe: () => ({ rigSpec: { version: "0.2", name: "fixture", pods: [{ id: "dev", label: "Dev", members: [{
        id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "pi", cwd: ".", coldStart: true }], edges: [] }], edges: [] } } as never),
      currentGeneration: (nodeId) => (nodeId === "n1" ? "gen-7" : null),
      log: () => {},
    });
    starter.attachWakeGate(gateFor(() => null));
    starter.notify("dev-impl@fixture");
    await vi.waitFor(() => expect(launches).toBe(1));
    await vi.waitFor(() => expect(db.prepare("SELECT generation, fact FROM wake_attempts").get()).toEqual({ generation: "gen-7", fact: "accepted" }));
  });

  it("a watchdog's typed wake carries the transport's delivery-evidence attempt and its outbox entry into its receipt", async () => {
    db = cloneAllMigrationsTestDb();
    const deliver = makeWatchdogDeliver({ sessionTransport: { send: async (_s: string, _t: string, opts?: SendOpts) => {
      opts?.onDeliveryEvidence?.("transport-attempt-1");
      return { ok: true, sessionName: "seat-a@stub", outcome: "delivered", sent: true, verified: false, outboxIds: ["outbox-1"] };
    } } as never });
    const gate = gateFor(() => ({ nodeId: "node-1", generation: null, sessionName: "seat-a@stub" }));
    const outcome = await recordWatchdogWakes(deliver, gate)({ targetSession: "seat-a@stub", message: "check in" },
      { policy: "periodic-reminder", jobId: "job-1", occurrenceId: "occ-1" } as never);
    expect(outcome.transportAttemptId).toBe("transport-attempt-1");
    expect(db.prepare("SELECT fact, transport_attempt_id, outbox_id FROM wake_attempts").get())
      .toEqual({ fact: "accepted", transport_attempt_id: "transport-attempt-1", outbox_id: "outbox-1" });
  });

  it("a fan-out rig send records one attempt per recipient, as a single send does; raw keystrokes record none", async () => {
    db = createFullTestDb();
    const rigRepo = new RigRepository(db);
    const registry = new SessionRegistry(db);
    const rig = rigRepo.createRig("my-rig");
    for (const name of ["a", "b"]) {
      const node = rigRepo.addNode(rig.id, `dev.${name}`, { role: "worker", runtime: "synth" });
      const session = registry.registerSession(node.id, `dev-${name}@my-rig`);
      registry.updateStatus(session.id, "running");
      registry.updateBinding(node.id, { tmuxSession: `dev-${name}@my-rig` });
      registry.recordCommunityHarnessSelection(session.id, "synth");
    }
    const screens: Record<string, string> = {};
    const tmux = {
      hasSession: async () => true, probeSession: async () => ({ state: "present" as const }),
      sendText: vi.fn(async (t: string, text: string) => { screens[t] = text; return { ok: true as const }; }),
      sendKeys: vi.fn(async () => ({ ok: true as const })), capturePaneContent: async (t: string) => screens[t] ?? "",
      listPanes: async () => [], getPaneCommand: async () => "node", isPaneInMode: async () => false,
      cancelPaneMode: async () => ({ ok: true as const }), getPanePid: async () => null,
    } as unknown as TmuxAdapter;
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry: registry, tmuxAdapter: tmux, sleep: async () => {}, eventBus: new EventBus(db) });
    transport.attachWakeGate(gateFor(wakeSeatResolver(db, () => null)));
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("sessionTransport" as never, transport); await next(); });
    app.route("/api/transport", transportRoutes());
    const post = (body: unknown) => app.request("/api/transport/broadcast", { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect((await post({ sessions: ["dev-a@my-rig", "dev-b@my-rig"], text: "hello both" })).status).toBe(200);
    await eventTurn();
    const rows = () => db.prepare("SELECT session_name, decider, kind FROM wake_attempts ORDER BY session_name").all();
    expect(rows()).toEqual([
      { session_name: "dev-a@my-rig", decider: "rig-send", kind: "message" },
      { session_name: "dev-b@my-rig", decider: "rig-send", kind: "message" },
    ]);
    await post({ sessions: ["dev-a@my-rig"], text: "raw keys", dangerouslyInteract: true, typeWithoutChecking: true, reason: "fixture" });
    await eventTurn();
    expect(rows()).toHaveLength(2);
  });

  it("a wake's seat is the target the delivery guard resolves, not the newest historical row with that name", () => {
    db = cloneAllMigrationsTestDb();
    db.exec(`INSERT INTO rigs(id,name,archived_at) VALUES ('old','fixture','2026-04-01T00:00:00Z');
      INSERT INTO rigs(id,name) VALUES ('cur','fixture2');
      INSERT INTO nodes(id,rig_id,logical_id,runtime) VALUES ('n-old','old','dev.impl','pi'),('n-cur','cur','dev.impl','pi');
      INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('b-old','n-old','dev-impl@fixture','%9'),('b-cur','n-cur','dev-impl@fixture','%1');
      INSERT INTO sessions(id,node_id,session_name,status,created_at,intentionally_stopped) VALUES ('1','n-cur','dev-impl@fixture','running','2026-05-01T00:00:00Z',0);
      INSERT INTO sessions(id,node_id,session_name,status,created_at,intentionally_stopped) VALUES ('2','n-old','dev-impl@fixture','exited','2026-05-02T00:00:00Z',0);`);
    expect(resolveGuardTarget(db, "dev-impl@fixture")?.nodeId).toBe("n-cur");
    const seatOf = wakeSeatResolver(db, (nodeId) => `gen-of-${nodeId}`);
    expect(seatOf("dev-impl@fixture")).toEqual({ nodeId: "n-cur", generation: "gen-of-n-cur", sessionName: "dev-impl@fixture" });
    // A name the guard can't resolve falls back to the newest session recorded with it.
    db.exec(`INSERT INTO sessions(id,node_id,session_name,status,created_at,intentionally_stopped) VALUES ('3','n-old','ext-session','running','2026-05-03T00:00:00Z',0)`);
    expect(seatOf("ext-session")).toMatchObject({ nodeId: "n-old" });
    expect(seatOf("nobody@nowhere")).toBeNull();
  });
});
