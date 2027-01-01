// Regressions for the wake records with deferred writes: buffered receipts, the deferred flush under a held writer, and
// the first automatic cold start of a seat that has never run.
import { describe, it, expect, vi } from "vitest";
import Database from "better-sqlite3";
import { performance } from "node:perf_hooks";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wakeAttemptsSchema } from "../src/db/migrations/233_wake_attempts.js";
import { seatProviderHoldsSchema } from "../src/db/migrations/234_seat_provider_holds.js";
import { migrate } from "../src/db/migrate.js";
import { decideWake } from "../src/domain/wake-decision.js";
import { WakeAttemptsStore, ProviderHoldsStore, wakeDecisionReader } from "../src/domain/wake-records.js";
import { WakeGate } from "../src/domain/wake-gate.js";
import { SeatColdStarter } from "../src/domain/seat-cold-start.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { physicalSessionName } from "../src/domain/session-registry.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
const seat = { nodeId: "n1", generation: "g1", sessionName: "dev-impl@fixture" };
const at = (n: number) => new Date(1800000000000 + n * 1000);
const eventTurn = () => new Promise<void>(resolve => setImmediate(resolve));
const setup = (db: Database.Database) => {
  migrate(db, [wakeAttemptsSchema, seatProviderHoldsSchema]);
  const attempts = new WakeAttemptsStore(db, { deferWrites: true });
  const reader = wakeDecisionReader({ attempts, holds: new ProviderHoldsStore(db), drainHolds: () => false });
  const request = (n: number) => ({ seat, decider: "queue", kind: "work-wake" as const,
    subject: "q-fixture", evidenceKey: "created", now: at(n) });
  const record = (n: number) => attempts.record({ request: request(n), decision: decideWake(request(n), reader), enforced: false });
  return { attempts, reader, request, record };
};

describe("wake records: deferred writes", () => {
  it("a buffered no-input receipt does not hide an older uncertain attempt", async () => {
    const db = new Database(":memory:");
    const { attempts, reader, request, record } = setup(db);
    try {
      const older = record(0);
      attempts.complete(older, { fact: "unknown", reporter: "openrig-observed" }, at(1));
      await eventTurn();
      const later = record(2);
      // Let a real event-loop flush persist the second attempt while its delivery is still in flight.
      await eventTurn();
      attempts.complete(later, { fact: "not-delivered", reporter: "openrig-observed" }, at(3));
      const before = decideWake(request(4), reader);
      await eventTurn();
      const after = decideWake(request(5), reader);
      expect(after.verdict.verdict).toBe("skip");
      expect(before.verdict.verdict).toBe("skip");
    } finally { await eventTurn(); db.close(); }
  });

  it.each([false, true])("scheduled flush preserves the next delivery continuation (writer held=%s)", async (held) => {
    const dir = mkdtempSync(join(tmpdir(), "wake-records-"));
    const db = new Database(join(dir, "db.sqlite"), { timeout: 180 });
    db.pragma("journal_mode = WAL");
    const { attempts, reader } = setup(db);
    const writer = new Database(join(dir, "db.sqlite"), { timeout: 0 });
    const gate = new WakeGate({ attempts, reader, seatOf: () => seat, now: () => at(0) });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      if (held) writer.exec("BEGIN IMMEDIATE");
      const started = performance.now();
      const result = gate.consider({ sessionName: seat.sessionName, decider: "queue", kind: "work-wake", subject: "q-fixture", evidenceKey: "created" });
      const considerMs = performance.now() - started;
      // The wake's async transport resumes on the next check phase, after the store's scheduled flush.
      await eventTurn();
      const continuationMs = performance.now() - started;
      expect(result.attemptId).not.toBeNull();
      expect(considerMs).toBeLessThan(80);
      expect(continuationMs).toBeLessThan(80);
    } finally {
      if (writer.inTransaction) writer.exec("ROLLBACK");
      attempts.flush();
      await eventTurn();
      log.mockRestore(); writer.close(); db.close(); rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([false, true])("automatic cold start is recorded (prior session=%s)", async (priorSession) => {
    const db = cloneAllMigrationsTestDb();
    db.exec(`INSERT INTO rigs(id,name) VALUES ('r1','fixture');
      INSERT INTO nodes(id,rig_id,logical_id,runtime) VALUES ('n1','r1','dev.impl','pi'),('n2','r1','dev.rev','pi');
      INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('b1','n1','dev-impl@fixture','%1'),('b2','n2','dev-rev@fixture','%2');
      INSERT INTO sessions(id,node_id,session_name,status,created_at,intentionally_stopped)
        VALUES ('s2','n2','dev-rev@fixture','running','2026-05-01T00:00:00Z',0);`);
    if (priorSession) db.exec(`INSERT INTO sessions(id,node_id,session_name,status,created_at,intentionally_stopped)
      VALUES ('s1','n1','dev-impl@fixture','exited','2026-05-01T00:00:00Z',0)`);
    const attempts = new WakeAttemptsStore(db, { deferWrites: true });
    const reader = wakeDecisionReader({ attempts, holds: new ProviderHoldsStore(db), drainHolds: () => false });
    // This is startup.ts's exact SQL and physical-name lookup; no fallback to nodes is added by this control.
    const wakeSeatNode = db.prepare("SELECT node_id FROM sessions WHERE session_name = ? ORDER BY id DESC LIMIT 1");
    const gate = new WakeGate({ reader, attempts, seatOf: (sessionName) => {
      const physical = physicalSessionName(db, sessionName);
      const row = wakeSeatNode.get(physical) as { node_id: string } | undefined;
      if (!row) return null;
      return { nodeId: row.node_id, generation: null, sessionName: physical };
    } });
    let launches = 0;
    const starter = new SeatColdStarter({ db, deliveryGuard: new SeatDeliveryGuard(db, t => resolveGuardTarget(db, t)),
      probeSession: async name => ({ state: name === "dev-rev@fixture" ? "present" : "absent" }),
      launchSingleNode: async () => { launches++; return { ok: true, launched: [{ logicalId: "dev.impl", status: "resumed" }] }; },
      getNodeLaunchRecipe: () => ({ rigSpec: { version: "0.2", name: "fixture", pods: [{ id: "dev", label: "Dev", members: [{
        id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "pi", cwd: ".", coldStart: true }], edges: [] }], edges: [] } } as never),
      log: () => {},
    });
    starter.attachWakeGate(gate);
    try {
      starter.notify("dev-impl@fixture");
      await vi.waitFor(() => expect(launches).toBe(1));
      await eventTurn();
      const rows = db.prepare("SELECT decider, node_id, fact FROM wake_attempts").all();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ decider: "cold-start", node_id: "n1", fact: "accepted" });
    } finally { attempts.flush(); await eventTurn(); db.close(); }
  });

  it.each([63, 64, 130])("%s newer buffered no-input receipts don't hide an older uncertain attempt before the flush", async (newer) => {
    const db = new Database(":memory:");
    const { attempts, reader, request, record } = setup(db);
    try {
      const older = record(0);
      attempts.complete(older, { fact: "unknown", reporter: "openrig-observed" }, at(1));
      await eventTurn();
      const later: Array<string | null> = [];
      for (let i = 0; i < newer; i++) later.push(record(2 + i));
      await eventTurn(); // the newer attempts reach the database with no receipt
      for (const id of later) attempts.complete(id, { fact: "not-delivered", reporter: "openrig-observed" }, at(500));
      expect(decideWake(request(1000), reader).verdict).toMatchObject({ verdict: "skip", priorAttemptId: older });
      await eventTurn();
      expect(decideWake(request(1001), reader).verdict).toMatchObject({ verdict: "skip", priorAttemptId: older });
    } finally { await eventTurn(); db.close(); }
  });
});
