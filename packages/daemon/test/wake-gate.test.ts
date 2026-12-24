import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { ProviderHoldsStore, WakeAttemptsStore, wakeDecisionReader } from "../src/domain/wake-records.js";
import { WakeGate, recordWatchdogWakes } from "../src/domain/wake-gate.js";
import type { DeliveryFn, DeliveryOutcome } from "../src/domain/watchdog-policy-engine.js";

const seat = { nodeId: "node-1", generation: "gen-1", sessionName: "seat-a@stub" };

describe("wake gate", () => {
  let db: Database.Database;
  let attempts: WakeAttemptsStore;
  let holds: ProviderHoldsStore;
  let gate: WakeGate;
  let now = new Date("2026-05-16T10:00:00Z");
  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    attempts = new WakeAttemptsStore(db);
    holds = new ProviderHoldsStore(db);
    gate = new WakeGate({ reader: wakeDecisionReader({ drainHolds: () => false, holds, attempts }), attempts,
      seatOf: (name) => (name === seat.sessionName ? seat : null), now: () => now });
  });
  afterEach(() => db.close());

  const rows = () => db.prepare("SELECT verdict, reason, enforced, fact, route, decider, subject FROM wake_attempts ORDER BY rowid").all();

  it("records the verdict and, separately, what the route said happened", () => {
    const asked = gate.consider({ sessionName: seat.sessionName, decider: "queue", kind: "work-wake", subject: "q-1", evidenceKey: "e", route: "typed" });
    expect(asked.decision?.verdict.verdict).toBe("deliver");
    expect(rows()).toEqual([{ verdict: "deliver", reason: "ordinary", enforced: 0, fact: null, route: "typed", decider: "queue", subject: "q-1" }]);
    gate.complete(asked.attemptId, { fact: "failed-effect-unknown", reporter: "openrig-observed" });
    expect(rows()[0]).toMatchObject({ fact: "failed-effect-unknown" });
    // The same evidence again: the decision would skip it (an uncertain receipt isn't resent), and only records that.
    now = new Date("2026-05-16T11:00:00Z");
    expect(gate.consider({ sessionName: seat.sessionName, decider: "queue", kind: "work-wake", subject: "q-1", evidenceKey: "e" })
      .decision?.verdict.verdict).toBe("skip");
  });

  it("decides nothing for a session with no seat, and never throws into the wake path", () => {
    expect(gate.consider({ sessionName: "nobody", decider: "queue", kind: "work-wake", subject: "q", evidenceKey: "e" }))
      .toEqual({ decision: null, attemptId: null });
    db.exec("DROP TABLE wake_attempts");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = new WakeGate({ reader: wakeDecisionReader({ drainHolds: () => { throw new Error("boom"); }, holds, attempts }), attempts,
      seatOf: () => seat });
    expect(broken.consider({ sessionName: seat.sessionName, decider: "queue", kind: "work-wake", subject: "q", evidenceKey: "e" }))
      .toEqual({ decision: null, attemptId: null });
    expect(() => broken.complete("missing", { fact: "accepted", reporter: "openrig-observed" })).not.toThrow();
    err.mockRestore();
  });

  it("records each watchdog delivery by job and occurrence, keeping reconcile, and an unresolved recipient as not delivered", async () => {
    const outcomes: DeliveryOutcome[] = [
      { status: "ok", fact: { fact: "accepted", reporter: "openrig-observed", route: "typed", renderVerified: true } } as DeliveryOutcome,
      { status: "failed", recipientUnresolved: true } as DeliveryOutcome,
    ];
    const reconcile = () => null;
    const inner = Object.assign(vi.fn(async () => outcomes.shift()!), { reconcile }) as unknown as DeliveryFn;
    const deliver = recordWatchdogWakes(inner, gate);
    expect(deliver.reconcile).toBe(reconcile);
    await deliver({ targetSession: seat.sessionName, message: "m" }, { jobId: "job-1", policy: "periodic-reminder", occurrenceId: "o-1" });
    await deliver({ targetSession: seat.sessionName, message: "m" }, { jobId: "job-1", policy: "periodic-reminder", occurrenceId: "o-2" });
    expect(rows().map((r: any) => [r.decider, r.subject, r.fact])).toEqual([
      ["watchdog:periodic-reminder", "job-1", "accepted"],
      ["watchdog:periodic-reminder", "job-1", "not-delivered"],
    ]);
  });
});
