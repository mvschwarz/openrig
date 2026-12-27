// A watchdog job's delivery path ran two reads that visited every row the job had written: the held-reminder retire in
// OutboxHandler.retain (through the audit-pointer index, every outbox entry of the job) and
// WatchdogHistoryLog.latestAcceptedSendTo (through the outcome index, every job's `sent` rows, then a sort). Migrations
// 235 and 236 add partial indexes that cover only the rows those reads can return. These cells pin the plans and the answers.

import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { WatchdogHistoryLog } from "../src/domain/watchdog-history-log.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const RETIRE_SQL = `UPDATE outbox_entries SET delivery_state='retired', retired_at=?, retired_by=?, retirement_reason=?
          WHERE delivery_state='retained' AND sender_session=? AND audit_pointer=? AND json_extract(guard_binding,'$.nodeId')=?`;

const plan = (db: Database.Database, sql: string, ...params: unknown[]) =>
  (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>).map((r) => r.detail).join(" | ");

describe("migrations 235 and 236: a watchdog job's delivery reads cover only the rows they can return", () => {
  let db: Database.Database;
  beforeEach(() => { db = createAllMigrationsTestDb(); db.pragma("foreign_keys = OFF"); });
  afterEach(() => { db.close(); });

  it("the held-reminder retire is the statement in OutboxHandler.retain, and plans through the held-entry index", () => {
    const source = readFileSync(new URL("../src/domain/outbox-handler.ts", import.meta.url), "utf8");
    expect(source).toContain(RETIRE_SQL);
    const details = plan(db, RETIRE_SQL, "t", "w", "r", "watchdog@system", "job", "node");
    expect(details).toContain("idx_outbox_entries_retained_audit");
    expect(details).not.toContain("idx_outbox_entries_audit_pointer");
  });

  it("the latest accepted send plans through the sent/ok index, newest first, with no sort", () => {
    const sql = `SELECT * FROM watchdog_history WHERE job_id = ? AND delivery_target_session = ? AND outcome = 'sent'
           AND delivery_status = 'ok' AND json_extract(evaluation_notes, '$.deliveryFact') = 'accepted'
           AND json_extract(evaluation_notes, '$.occupantGeneration') = ?
         ORDER BY history_id DESC LIMIT 1`;
    const source = readFileSync(new URL("../src/domain/watchdog-history-log.ts", import.meta.url), "utf8");
    expect(source).toContain(sql);
    const details = plan(db, sql, "job", "seat@r", "g1");
    expect(details).toContain("idx_watchdog_history_sent_ok");
    expect(details).not.toContain("TEMP B-TREE");
  });

  it("retires exactly the job's held reminders for that node, as without the index", () => {
    const insert = db.prepare(`INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, ts_dispatched,
      delivery_state, audit_pointer, guard_binding) VALUES (?, ?, 'seat@r', 'b', '2026-01-01T00:00:00Z', ?, ?, ?)`);
    const states = ["retained", "retired", "delivered", "pending"];
    for (let i = 0; i < 400; i++) {
      insert.run(`o${i}`, i % 7 === 0 ? "someone@r" : "watchdog@system", states[i % 4], i % 3 === 0 ? "job-a" : "job-b",
        JSON.stringify({ nodeId: i % 5 === 0 ? "n2" : "n1" }));
    }
    const retire = (d: Database.Database) => {
      d.prepare(RETIRE_SQL).run("t", "watchdog@system", "r", "watchdog@system", "job-a", "n1");
      return (d.prepare("SELECT outbox_id FROM outbox_entries WHERE delivery_state='retired' AND retirement_reason='r' ORDER BY outbox_id").all() as Array<{ outbox_id: string }>).map((r) => r.outbox_id);
    };
    const withIndex = db.transaction(() => { const ids = retire(db); throw Object.assign(new Error("rollback"), { ids }); });
    let indexed: string[] = [];
    try { withIndex(); } catch (e) { indexed = (e as { ids: string[] }).ids; }
    db.exec("DROP INDEX idx_outbox_entries_retained_audit");
    expect(plan(db, RETIRE_SQL, "t", "w", "r", "watchdog@system", "job", "node")).toContain("idx_outbox_entries_audit_pointer");
    const expected = retire(db);
    expect(indexed.length).toBeGreaterThan(0);
    expect(indexed).toEqual(expected);
  });

  it("finds the same latest accepted send as without the index, past newer non-matching rows", () => {
    const log = new WatchdogHistoryLog(db);
    const at = "2026-01-01T00:00:00Z";
    const send = (job: string, target: string, status: string, notes: Record<string, unknown>, outcome = "sent") =>
      log.record({ jobId: job, evaluatedAt: at, outcome: outcome as never, deliveryTargetSession: target, deliveryStatus: status, evaluationNotes: notes });
    const ok = (gen: string) => ({ deliveryFact: "accepted", occupantGeneration: gen });
    send("job-a", "seat@r", "ok", ok("g1"));
    const want = send("job-a", "seat@r", "ok", ok("g1"));
    send("job-a", "seat@r", "ok", { deliveryFact: "retained", occupantGeneration: "g1" });
    send("job-a", "seat@r", "ok", ok("g2"));
    send("job-a", "seat@r", "failed", ok("g1"));
    send("job-a", "other@r", "ok", ok("g1"));
    send("job-b", "seat@r", "ok", ok("g1"));
    send("job-a", "seat@r", "ok", ok("g1"), "skipped");
    for (let i = 0; i < 200; i++) send(i % 2 ? "job-a" : "job-c", "seat@r", "ok", ok("g9"));

    const cases: Array<[string, string, string]> = [["job-a", "seat@r", "g1"], ["job-a", "seat@r", "g2"], ["job-a", "other@r", "g1"],
      ["job-b", "seat@r", "g1"], ["job-a", "seat@r", "g3"], ["job-z", "seat@r", "g1"]];
    const answers = () => cases.map(([j, t, g]) => log.latestAcceptedSendTo(j, t, g)?.historyId ?? null);
    const indexed = answers();
    expect(indexed[0]).toBe(want.historyId);
    db.exec("DROP INDEX idx_watchdog_history_sent_ok");
    expect(answers()).toEqual(indexed);
  });
});
