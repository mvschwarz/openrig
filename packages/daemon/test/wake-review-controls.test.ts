// Regressions for the wake records. They use the real decision, stores, reconciler, gate and watchdog delivery function,
// with stand-ins only for the transport and queue at their edges.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { performance } from "node:perf_hooks";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wakeAttemptsSchema } from "../src/db/migrations/233_wake_attempts.js";
import { seatProviderHoldsSchema } from "../src/db/migrations/234_seat_provider_holds.js";
import { migrate as runMigrations } from "../src/db/migrate.js";
import { decideWake } from "../src/domain/wake-decision.js";
import { ProviderHoldsStore, WakeAttemptsStore, wakeDecisionReader } from "../src/domain/wake-records.js";
import { ProviderHoldReconciler } from "../src/domain/provider-hold-reconciler.js";
import { WakeGate, recordWatchdogWakes } from "../src/domain/wake-gate.js";
import { makeWatchdogDeliver } from "../src/domain/watchdog-delivery.js";
import { sendReceipt } from "../src/domain/session-transport.js";
import { readWakeOutcome } from "../src/domain/connection-contract.js";

const at = (s: string) => new Date(`2026-05-16T${s}.000Z`);
const seat = { nodeId: "node-a", generation: "gen-a", sessionName: "a@fixture" };
const other = { nodeId: "node-b", generation: "gen-b", sessionName: "b@fixture" };
const migrations = [wakeAttemptsSchema, seatProviderHoldsSchema];

describe("wake records: regressions", () => {
  let db: Database.Database;
  let attempts: WakeAttemptsStore;
  let holds: ProviderHoldsStore;
  let reader: ReturnType<typeof wakeDecisionReader>;
  let gate: WakeGate;
  let reconciler: ProviderHoldReconciler;
  let liveGeneration: string | null;
  const request = (over: Record<string, unknown> = {}) => ({ seat, decider: "queue", kind: "work-wake" as const, subject: "q-fixture",
    evidenceKey: "created", now: at("10:00:00"), ...over });
  const report = (over: Record<string, unknown> = {}) => reconciler.onEvent({ type: "agent.activity", rigId: "rig-fixture", nodeId: seat.nodeId,
    sessionName: seat.sessionName, runtime: "claude-code", activity: { state: "idle", reason: "provider_error", sampledAt: at("10:02:00").toISOString(),
      eventAt: at("10:00:00").toISOString(), runtime: "claude-code", rawEvent: "StopFailure", rawSubtype: "server_error", generation: seat.generation, ...over } } as never);
  const running = (over: Record<string, unknown> = {}) => report({ state: "running", reason: "user_prompt_submit", rawEvent: "UserPromptSubmit", ...over });
  const rows = () => db.prepare("SELECT session_name, verdict, fact, route FROM wake_attempts ORDER BY rowid").all();

  beforeEach(() => {
    db = new Database(":memory:");
    runMigrations(db, migrations);
    attempts = new WakeAttemptsStore(db);
    holds = new ProviderHoldsStore(db);
    reader = wakeDecisionReader({ attempts, holds, drainHolds: () => false });
    gate = new WakeGate({ reader, attempts, now: () => at("10:02:00"),
      seatOf: (s) => (s === seat.sessionName ? seat : s === other.sessionName ? other : null) });
    liveGeneration = null;
    reconciler = new ProviderHoldReconciler({ holds, now: () => at("10:02:00"), random: () => 0, currentGeneration: () => liveGeneration });
  });
  afterEach(() => { db.close(); vi.restoreAllMocks(); });

  it("migrations are additive and rerun safely on a populated database", () => {
    const populated = new Database(":memory:");
    populated.exec("CREATE TABLE queue_items(qitem_id TEXT PRIMARY KEY, body TEXT); INSERT INTO queue_items VALUES ('old', 'keep');");
    runMigrations(populated, migrations); runMigrations(populated, migrations);
    expect(populated.prepare("SELECT * FROM queue_items").all()).toEqual([{ qitem_id: "old", body: "keep" }]);
    populated.close();
  });

  it("one recipient's acceptance doesn't mark another recipient already delivered", () => {
    const r = request(), id = attempts.record({ request: r, decision: decideWake(r, reader), enforced: false });
    attempts.complete(id, { fact: "accepted", reporter: "openrig-observed" }, at("10:00:01"));
    expect(decideWake(request({ seat: other }), reader).verdict.verdict).toBe("deliver");
    // The same seat's next occupant still doesn't get the same uncertain wake again (Root: no reset on a generation change).
    const u = request({ subject: "q-2" }), uid = attempts.record({ request: u, decision: decideWake(u, reader), enforced: false });
    attempts.complete(uid, { fact: "unknown", reporter: "openrig-observed" }, at("10:00:01"));
    expect(decideWake(request({ subject: "q-2", seat: { ...seat, generation: "gen-next" } }), reader).verdict.verdict).toBe("skip");
  });

  it("retention keeps an actual uncertain receipt whatever verdict was proposed", () => {
    const r = request();
    const id = attempts.record({ request: r, decision: { attemptKey: "key", verdict: { verdict: "hold", reason: "provider_error", holdId: "h", until: at("10:05:00").toISOString() } }, enforced: false });
    attempts.complete(id, { fact: "failed-effect-unknown", reporter: "openrig-observed" }, at("10:00:01"));
    expect(attempts.prune("2026-06-01T00:00:00Z", 100)).toBe(0);
  });

  it("a recorded skip with no receipt doesn't hide an earlier uncertain delivery", () => {
    const r = request(), id = attempts.record({ request: r, decision: decideWake(r, reader), enforced: false });
    attempts.complete(id, { fact: "unknown", reporter: "openrig-observed" }, at("10:00:01"));
    const next = request({ now: at("10:01:00") });
    attempts.record({ request: next, decision: decideWake(next, reader), enforced: false });
    expect(decideWake(request({ now: at("10:02:00") }), reader).verdict.verdict).toBe("skip");
    // Nor does a later attempt that positively wrote nothing: the first may still have reached the seat.
    const third = request({ now: at("10:03:00") });
    const tid = attempts.record({ request: third, decision: decideWake(third, reader), enforced: false });
    attempts.complete(tid, { fact: "not-delivered", reporter: "openrig-observed" }, at("10:03:01"));
    expect(decideWake(request({ now: at("10:04:00") }), reader).verdict).toMatchObject({ verdict: "skip", priorAttemptId: expect.any(String) });
  });

  it("a late, older running report doesn't clear a newer failure", () => {
    report(); running({ eventAt: at("09:59:00").toISOString() });
    expect(holds.active(seat, at("10:02:00"))).not.toBeNull();
  });

  it("a predecessor's running report doesn't clear the current occupant's hold", () => {
    report(); running({ generation: "old-gen" });
    expect(holds.active(seat, at("10:02:00"))).not.toBeNull();
    liveGeneration = seat.generation;
    running({ generation: "old-gen", eventAt: at("10:01:00").toISOString() });
    expect(holds.active(seat, at("10:02:00"))).not.toBeNull();
    running({ eventAt: at("10:01:00").toISOString() });
    expect(holds.active(seat, at("10:02:00"))).toBeNull();
  });

  it("a late failure doesn't reopen a hold after a newer recovery", () => {
    running({ eventAt: at("10:01:00").toISOString() }); report();
    expect(holds.active(seat, at("10:02:00"))).toBeNull();
  });

  it("a late predecessor failure doesn't replace the current occupant's hold", () => {
    report(); report({ generation: "old-gen", eventAt: at("09:59:00").toISOString() });
    expect(holds.active(seat, at("10:02:00"))).not.toBeNull();
    liveGeneration = seat.generation;
    report({ generation: "old-gen", eventAt: at("10:01:00").toISOString() });
    expect(holds.open(seat)).toMatchObject([{ generation: "gen-a" }]);
  });

  describe("watchdog attempts, through the real delivery function", () => {
    const job = { jobId: "job-fixture", policy: "idle-gate-qitem", occurrenceId: "occ-1" };
    const typed = { ok: true, outcome: "delivered", sent: true, inputPhase: "written", verified: true };

    it("names the recipient the delivery actually resolved", async () => {
      const sent: string[] = [];
      const deliver = recordWatchdogWakes(makeWatchdogDeliver({ sessionTransport: { send: async (name: string) => { sent.push(name); return typed; } } as never }), gate);
      await deliver({ targetSession: seat.sessionName, message: "fixture" }, { ...job, resolveTarget: () => other.sessionName } as never);
      expect(sent).toEqual([other.sessionName]);
      expect(rows()).toEqual([{ session_name: other.sessionName, verdict: "deliver", fact: "accepted", route: "terminal" }]);
    });

    it("records a positive no-input outcome as not delivered", async () => {
      const send = vi.fn();
      const deliver = recordWatchdogWakes(makeWatchdogDeliver({ sessionTransport: { send }, notificationCurrent: () => false } as never), gate);
      const result = await deliver({ targetSession: seat.sessionName, message: "fixture" }, job as never);
      expect(result).toMatchObject({ status: "failed", sent: false, inputPhase: "not_reached" });
      expect(send).not.toHaveBeenCalled();
      expect(rows()).toEqual([{ session_name: seat.sessionName, verdict: "deliver", fact: "not-delivered", route: null }]);
    });

    it("records a reminder that became a queue row or a note as queued, and a held one as held", async () => {
      const queueOnly = recordWatchdogWakes(makeWatchdogDeliver({ sessionTransport: { send: vi.fn() } as never, isQueueOnlySeat: () => true,
        createQueueRow: async (row: { qitemId: string }) => ({ qitemId: row.qitemId, state: "pending" }),
        noteQueuedRow: () => "q-open" } as never), gate);
      expect(await queueOnly({ targetSession: seat.sessionName, message: "fixture" }, job as never)).toMatchObject({ status: "ok", code: "noted_on_queued_row" });
      const held = recordWatchdogWakes(makeWatchdogDeliver({ sessionTransport: { send: async () => ({ ok: false, outcome: "retained", sent: false, inputPhase: "not_reached", reason: "typing_guard_enabled" }) } as never }), gate);
      expect(await held({ targetSession: seat.sessionName, message: "fixture" }, { ...job, occurrenceId: "occ-2" } as never)).toMatchObject({ status: "retained" });
      expect(rows().map((r: any) => r.fact)).toEqual(["queued-not-started", "held"]);
    });

    it("records a standby resume that wasn't confirmed as not delivered, and a thrown send as unknown", async () => {
      const standby = recordWatchdogWakes(makeWatchdogDeliver({ sessionTransport: { send: vi.fn() } as never, wakeStandby: () => Promise.resolve(false),
        resolveParkedRows: () => ["q-parked"] } as never), gate);
      await standby({ targetSession: seat.sessionName, message: "fixture" }, { ...job, policy: "periodic-reminder" } as never);
      const thrown = recordWatchdogWakes(makeWatchdogDeliver({ sessionTransport: { send: async () => { throw new Error("pane went away"); } } as never }), gate);
      await thrown({ targetSession: seat.sessionName, message: "fixture" }, { ...job, occurrenceId: "occ-3" } as never);
      expect(rows().map((r: any) => r.fact)).toEqual(["not-delivered", "unknown"]);
    });

    it("prunes the certain no-input rows and keeps only the uncertain one", async () => {
      const deliver = recordWatchdogWakes(makeWatchdogDeliver({ sessionTransport: { send: vi.fn() }, notificationCurrent: () => false } as never), gate);
      for (let i = 0; i < 3; i++) await deliver({ targetSession: seat.sessionName, message: "fixture" }, { ...job, occurrenceId: `occ-${i}` } as never);
      const thrown = recordWatchdogWakes(makeWatchdogDeliver({ sessionTransport: { send: async () => { throw new Error("x"); } } as never }), gate);
      await thrown({ targetSession: seat.sessionName, message: "fixture" }, { ...job, occurrenceId: "occ-u" } as never);
      expect(attempts.prune("2026-06-01T00:00:00Z", 100)).toBe(3);
      expect(rows().map((r: any) => r.fact)).toEqual(["unknown"]);
    });
  });

  it("a send deposited for the hook bridge is queued, on the bridge's route, in both readers", () => {
    expect(sendReceipt({ ok: true, outcome: "bridged" } as never)).toEqual({ fact: "queued-not-started", reporter: "openrig-observed", route: "hook-bridge" });
    expect(readWakeOutcome("bridged:queued")).toMatchObject({ fact: "queued-not-started" });
  });

  it("recording doesn't wait on the database writer in a wake's path", () => {
    const dir = mkdtempSync(join(tmpdir(), "wake-records-")), file = join(dir, "db.sqlite");
    const local = new Database(file, { timeout: 500 }), writer = new Database(file);
    try {
      local.pragma("journal_mode = WAL"); runMigrations(local, migrations);
      const a = new WakeAttemptsStore(local, { deferWrites: true }), h = new ProviderHoldsStore(local);
      const g = new WakeGate({ attempts: a, reader: wakeDecisionReader({ attempts: a, holds: h, drainHolds: () => false }), seatOf: () => seat });
      vi.spyOn(console, "error").mockImplementation(() => {});
      writer.exec("BEGIN IMMEDIATE");
      const start = performance.now();
      const asked = g.consider({ sessionName: seat.sessionName, decider: "queue", kind: "work-wake", subject: "q", evidenceKey: "e" });
      g.complete(asked.attemptId, { fact: "accepted", reporter: "openrig-observed" });
      const elapsed = performance.now() - start;
      expect(asked.attemptId).not.toBeNull();
      expect(elapsed).toBeLessThan(100);
      // The decision already reads the unwritten attempt, and once the writer is free the row is written.
      expect(a.latest(asked.decision!.attemptKey)).toMatchObject({ fact: "accepted" });
      writer.exec("COMMIT");
      a.flush();
      expect(local.prepare("SELECT fact FROM wake_attempts").all()).toEqual([{ fact: "accepted" }]);
    } finally { writer.close(); local.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("attaches the automatic wake paths to the one decision (wiring pin)", () => {
    const startup = readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");
    expect(startup).toMatch(/startupOrchestrator\.attachWakeGate\(wakeGate\)/);
    expect(startup).toMatch(/seatColdStarter\.attachWakeGate\(wakeGate\)/);
    expect(startup).toMatch(/decider: "model-divergence-notice"/);
    expect(startup).toMatch(/new WakeAttemptsStore\(db, \{ deferWrites: true \}\)/);
  });
});
