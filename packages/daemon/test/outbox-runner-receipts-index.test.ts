import { describe, it, expect, vi, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { outboxRunnerReceiptsIndexSchema } from "../src/db/migrations/203_outbox_runner_receipts_index.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";

// #4101: every connected native runner's channel reads its current run's receipts four times a second, and again on
// every outbox change. Without an index the runner queries could use, each read scanned and parsed the whole outbox,
// so the daemon's one thread filled as the outbox grew. Migration 203 adds a partial index the runner queries use.

const INDEX = "idx_outbox_entries_runner_receipts";
const dbs: Database.Database[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const db of dbs.splice(0)) db.close(); });

function schema(withIndex: boolean): Database.Database {
  const db = createDb();
  dbs.push(db);
  migrate(db, withIndex ? ALL_MIGRATIONS : ALL_MIGRATIONS.filter((m) => m.name !== outboxRunnerReceiptsIndexSchema.name));
  return db;
}

const admission = (id: string, nodeId: string, runId: string, kind: "input" | "wake" | "cancel" = "input") => ({
  outboxId: id, senderSession: "alice@rig", destinationSession: "bob@rig", body: `body ${id}`, nodeId, runId, kind,
  payload: kind === "cancel" ? { target: { runId, nativeTurnId: id } } : { text: `text ${id}` }, inputRoute: "native" as const,
});

/** Runner receipts for three nodes and two runs each, among ordinary outbox rows (other receipts, none, a bare row). */
function seed(db: Database.Database): OutboxHandler {
  const outbox = new OutboxHandler(db);
  const plain = db.prepare(`INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, ts_dispatched, guard_delivery)
    VALUES (?, 'alice@rig', 'bob@rig', 'plain', '2026-11-28T00:00:00Z', ?)`);
  for (let i = 0; i < 40; i++) plain.run(`plain-${i}`, i % 3 === 0 ? null : JSON.stringify({ ids: [`plain-${i}`], channel: "hook-bridge", state: "queued" }));
  for (const node of ["node-a", "node-b", "node-c"]) for (const run of ["run-1", "run-2"]) for (let i = 0; i < 4; i++) {
    outbox.admitRunner(admission(`${node}-${run}-${i}`, node, run, i === 3 ? "cancel" : "input"));
  }
  // A receipt that reached completion, one reconciled, and one offered, so recovery and the guard have something to read.
  const set = (id: string, patch: Record<string, unknown>) => db.prepare("UPDATE outbox_entries SET guard_delivery=? WHERE outbox_id=?")
    .run(JSON.stringify({ runner: { ...outbox.runnerReceipt(id), ...patch } }), id);
  set("node-a-run-1-0", { stage: "completed" });
  set("node-a-run-2-1", { reconciliation: "receiver_state_lost" });
  set("node-b-run-1-2", { stage: "offered" });
  return outbox;
}

/** Every SQL text the handler prepares while `fn` runs, for the runner queries (the ones keyed on the runner's node). */
function runnerStatements(db: Database.Database, fn: () => void): string[] {
  const seen: string[] = [];
  const prepare = db.prepare.bind(db);
  vi.spyOn(db, "prepare").mockImplementation(((sql: string) => { seen.push(sql); return prepare(sql); }) as typeof db.prepare);
  fn();
  vi.restoreAllMocks();
  return [...new Set(seen.filter((sql) => sql.includes("'$.runner.nodeId')=?")))];
}

function plan(db: Database.Database, sql: string): string {
  const params = Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => "x");
  return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>).map((r) => r.detail).join(" | ");
}

describe("#4101 runner receipts read through an index (migration 203)", () => {
  it("every runner query the handler prepares searches the new index, where without it each one scans the outbox", () => {
    const db = schema(true);
    const outbox = seed(db);
    const statements = runnerStatements(db, () => {
      outbox.runnerReceipts("node-a", "run-1");
      outbox.runnerReceipts("node-a");
      outbox.runnerRecovery("node-a");
      outbox.hasRunnerReconciliation("node-a", "run-1");
      outbox.replaceRunnerRun("node-c", "run-2");
    });
    // runnerReceipts with and without a run, runnerRecovery, hasRunnerReconciliation and replaceRunnerRun's other runs.
    expect(statements).toHaveLength(5);
    for (const sql of statements) {
      expect(plan(db, sql), sql).toMatch(new RegExp(`USING (COVERING )?INDEX ${INDEX}`));
      expect(plan(db, sql), sql).not.toMatch(/SCAN outbox_entries/);
    }
    const without = schema(false);
    for (const sql of statements) expect(plan(without, sql), sql).toMatch(/SCAN outbox_entries/);
  });

  it("the runner reads return the same receipts, recovery and guard, in the same order, with and without the index", () => {
    const read = (outbox: OutboxHandler) => ["node-a", "node-b", "node-c", "node-none"].map((node) => ({
      receipts: outbox.runnerReceipts(node),
      run1: outbox.runnerReceipts(node, "run-1"),
      recovery: outbox.runnerRecovery(node),
      guard: [outbox.hasRunnerReconciliation(node, "run-1"), outbox.hasRunnerReconciliation(node, "run-2")],
    }));
    const indexed = read(seed(schema(true)));
    expect(indexed).toEqual(read(seed(schema(false))));
    expect(indexed[0]!.run1.map((r) => r.sequence)).toEqual([1, 2, 3, 4]);
    expect(indexed[0]!.guard).toEqual([false, true]);
    expect(indexed[3]).toEqual({ receipts: [], run1: [], recovery: [], guard: [false, false] });
  });

  it("malformed rows do not stop migration or writes, but runner reads report unavailable custody", () => {
    const db = createDb();
    dbs.push(db);
    migrate(db, ALL_MIGRATIONS.filter((m) => m.name !== outboxRunnerReceiptsIndexSchema.name));
    const outbox = new OutboxHandler(db);
    outbox.admitRunner(admission("ok-1", "node-a", "run-1"));
    db.prepare(`INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, ts_dispatched, guard_delivery)
      VALUES ('bad-1', 'alice@rig', 'bob@rig', 'b', '2026-11-28T00:00:00Z', '{not json')`).run();
    expect(() => migrate(db, ALL_MIGRATIONS)).not.toThrow();
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get(INDEX)).toBeTruthy();
    expect(() => db.prepare("UPDATE outbox_entries SET guard_delivery='{still not json' WHERE outbox_id='bad-1'").run()).not.toThrow();
    for (const read of [
      () => outbox.runnerReceipts("node-a", "run-1"),
      () => outbox.runnerReceipts("node-a"),
      () => outbox.runnerRecovery("node-a"),
      () => outbox.hasRunnerReconciliation("node-a", "run-1"),
      () => outbox.replaceRunnerRun("node-a", "run-2"),
    ]) expect(read).toThrow(/bad-1/);
  });
});

describe("malformed native custody is never an empty run", () => {
  it("checks malformed entries through their partial index, without scanning the valid outbox", () => {
    const db = schema(true);
    seed(db);
    expect(plan(db, "SELECT outbox_id FROM outbox_entries WHERE guard_delivery IS NOT NULL AND NOT json_valid(guard_delivery) LIMIT 1"))
      .toContain("USING INDEX idx_outbox_entries_malformed_receipts");
  });

  it("cannot allocate a damaged receipt's sequence to a distinct, already-bound input", () => {
    const db = schema(true);
    const outbox = new OutboxHandler(db);
    const first = outbox.admitRunner(admission("first", "node-a", "run-1"));
    const saved = JSON.stringify({ runner: { ...first, reconciliation: "receiver_state_lost" } });
    db.prepare("UPDATE outbox_entries SET guard_delivery=? WHERE outbox_id='first'").run("{broken");
    const second = admission("second", "node-a", "run-1");
    outbox.bindInputRoute(second, "native");
    try {
      outbox.admitRunner(second);
      expect.unreachable("damaged custody must not allocate another sequence 1");
    } catch (error) {
      expect(error).toMatchObject({ code: "runner_receipt_unavailable", message: expect.stringContaining("first") });
    }
    expect(outbox.runnerReceipt("second")).toBeNull();
    expect(() => outbox.hasRunnerReconciliation("node-a", "run-1")).toThrow(/first/);
    expect(() => outbox.runnerRecovery("node-a")).toThrow(/first/);
    db.prepare("UPDATE outbox_entries SET guard_delivery=? WHERE outbox_id='first'").run(saved);
    expect(outbox.hasRunnerReconciliation("node-a", "run-1")).toBe(true);
    expect(outbox.runnerRecovery("node-a").map(r => r.requestId)).toEqual(["first"]);
    expect(outbox.admitRunner(second).sequence).toBe(2);
  });
});
