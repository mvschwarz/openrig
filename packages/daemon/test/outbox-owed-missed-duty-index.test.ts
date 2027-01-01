// The missed-duty pass asks for the reports no notice has recorded yet. Bound to the occurrence receipts' key range, that
// read still parsed every occurrence receipt the outbox keeps to find the few, usually none, that owe one. Migration 245's
// partial index lists only those. These cells pin the condition, the plan, the answers, and that a malformed receipt
// breaks neither the index nor the read.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { migrate } from "../src/db/migrate.js";
import { WATCHDOG_OCCURRENCE_PREFIX } from "../src/domain/outbox-handler.js";
import { acknowledgeMissedDutyReport, OWED_MISSED_DUTY_REPORTS_SQL, OWED_MISSED_DUTY_ROWS, owedMissedDutyReports } from "../src/domain/watchdog-delivery-receipts.js";
import { createAllMigrationsTestDb, createMigratedTestDb } from "./helpers/test-db-template.js";

const MIGRATION = "245_outbox_owed_missed_duty_index.sql";
const INDEX = "idx_outbox_entries_owed_missed_duty";
const RANGE = [WATCHDOG_OCCURRENCE_PREFIX, `${WATCHDOG_OCCURRENCE_PREFIX.slice(0, -1)}.`];

// The read as it was before 245: on valid receipts the answers must not change.
const PREVIOUS_SQL = `SELECT o.audit_pointer AS jobId, o.destination_session AS seat, o.guard_delivery AS gd, j.registered_by_session AS registeredBy
    FROM outbox_entries o LEFT JOIN watchdog_jobs j ON j.job_id = o.audit_pointer
    WHERE o.outbox_id >= ? AND o.outbox_id < ? AND json_extract(o.guard_delivery,'$.watchdog.notice') IS NOT NULL ORDER BY o.rowid`;

const plan = (db: Database.Database, sql = OWED_MISSED_DUTY_REPORTS_SQL) =>
  (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...RANGE) as Array<{ detail: string }>).map((r) => r.detail).join(" | ");

const notice = (occurrenceId: string, phase: "owed" | "missed" = "owed") => ({ occurrenceId, phase, dueAt: "2026-01-02T06:45:00.000Z",
  owedUntil: "2026-01-03T06:45:00.000Z", retryEverySeconds: 1800 });

const insert = (db: Database.Database, id: string, guardDelivery: string | null, jobId: string | null = "job-1") =>
  db.prepare(`INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, ts_dispatched, delivery_state, audit_pointer, guard_delivery)
    VALUES (?, 'watchdog@r', 'seat@r', 'b', '2026-01-02T06:45:00Z', 'failed', ?, ?)`).run(id, jobId, guardDelivery);

const occurrence = (db: Database.Database, id: string, receipt: Record<string, unknown>, jobId?: string) =>
  insert(db, WATCHDOG_OCCURRENCE_PREFIX + id, JSON.stringify({ watchdog: { attempts: 1, message: `text ${id}`, ...receipt } }), jobId);

const ids = (db: Database.Database) => owedMissedDutyReports(db).map((r) => r.duty.occurrenceId);

describe("migration 245: the owed missed-duty reports are read without the receipts that owe nothing", () => {
  let db: Database.Database;
  beforeEach(() => { db = createAllMigrationsTestDb(); });
  afterEach(() => { db.close(); });

  it("keeps the index condition byte-identical to OWED_MISSED_DUTY_ROWS", () => {
    const index = db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(INDEX) as { sql: string } | undefined;
    expect(index?.sql).toContain(`WHERE ${OWED_MISSED_DUTY_ROWS}`);
    expect(OWED_MISSED_DUTY_REPORTS_SQL).toContain(OWED_MISSED_DUTY_ROWS);
  });

  it("plans through the partial index, where the read before 245 walked every occurrence receipt", () => {
    expect(plan(db)).toContain(`USING INDEX ${INDEX} (outbox_id>? AND outbox_id<?)`);
    expect(plan(db)).not.toContain("sqlite_autoindex_outbox_entries_1");
    // Without the json_valid term SQLite can't prove the partial index covers the read, and keeps the old plan.
    expect(plan(db, PREVIOUS_SQL)).toContain("sqlite_autoindex_outbox_entries_1 (outbox_id>? AND outbox_id<?)");
  });

  it("returns the same reports, oldest first, as the read before 245, with and without the index", () => {
    db.prepare(`INSERT INTO watchdog_jobs (job_id, policy, spec_yaml, target_session, interval_seconds, registered_by_session, registered_at)
      VALUES ('job-1', 'periodic-reminder', '', 'seat@r', 86400, 'lead@r', '2026-01-01T00:00:00Z')`).run();
    // Ids out of insertion order, so the answer's order comes from ORDER BY, not the index.
    occurrence(db, "c", { notice: notice("c") });
    occurrence(db, "told", { told: ["owed"] });
    occurrence(db, "plain", {});
    occurrence(db, "null-notice", { notice: null });
    occurrence(db, "a", { notice: notice("a", "missed"), told: ["owed"] });
    occurrence(db, "b", { notice: notice("b") }, "job-gone");
    insert(db, `${WATCHDOG_OCCURRENCE_PREFIX}no-receipt`, null);
    insert(db, `${WATCHDOG_OCCURRENCE_PREFIX}no-job`, JSON.stringify({ watchdog: { attempts: 1, message: "m", notice: notice("no-job") } }), null);
    insert(db, "other-entry", JSON.stringify({ watchdog: { attempts: 1, message: "m", notice: notice("other-entry") } }));

    const previous = db.prepare(PREVIOUS_SQL).all(...RANGE);
    expect(previous).toHaveLength(4);
    expect(db.prepare(OWED_MISSED_DUTY_REPORTS_SQL).all(...RANGE)).toEqual(previous);
    const indexed = owedMissedDutyReports(db);
    expect(indexed).toEqual([
      { jobId: "job-1", seat: "seat@r", registeredBy: "lead@r", message: "text c", duty: notice("c") },
      { jobId: "job-1", seat: "seat@r", registeredBy: "lead@r", message: "text a", duty: notice("a", "missed") },
      { jobId: "job-gone", seat: "seat@r", message: "text b", duty: notice("b") },
    ]);
    db.exec(`DROP INDEX ${INDEX}`);
    expect(plan(db)).not.toContain(INDEX);
    expect(owedMissedDutyReports(db)).toEqual(indexed);
  });

  it("a report leaves the list once a notice records it, and comes back with a later report", () => {
    occurrence(db, "a", { notice: notice("a") });
    occurrence(db, "b", { notice: notice("b") });
    acknowledgeMissedDutyReport(db, "a", "owed");
    expect(ids(db)).toEqual(["b"]);
    db.prepare("UPDATE outbox_entries SET guard_delivery=json_set(guard_delivery,'$.watchdog.notice',json(?)) WHERE outbox_id=?")
      .run(JSON.stringify(notice("a", "missed")), `${WATCHDOG_OCCURRENCE_PREFIX}a`);
    expect(ids(db)).toEqual(["a", "b"]);
  });

  it("a malformed receipt stops neither the migration, nor a later write, nor the other reports", () => {
    const upgraded = createMigratedTestDb(ALL_MIGRATIONS.filter((m) => m.name !== MIGRATION));
    try {
      const bad = `${WATCHDOG_OCCURRENCE_PREFIX}bad`;
      occurrence(upgraded, "a", { notice: notice("a") });
      insert(upgraded, bad, "{not json");
      occurrence(upgraded, "b", { notice: notice("b") });
      // Before 245 this one receipt failed the whole read, so no report was offered.
      expect(() => upgraded.prepare(PREVIOUS_SQL).all(...RANGE)).toThrow(/malformed JSON/);
      expect(() => migrate(upgraded, ALL_MIGRATIONS)).not.toThrow();
      expect(upgraded.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(INDEX)).toBeTruthy();
      expect(ids(upgraded)).toEqual(["a", "b"]);
      expect(() => upgraded.prepare("UPDATE outbox_entries SET guard_delivery = '{still not json' WHERE outbox_id = ?").run(bad)).not.toThrow();
      expect(() => insert(upgraded, `${bad}-2`, "{")).not.toThrow();
      expect(ids(upgraded)).toEqual(["a", "b"]);
    } finally {
      upgraded.close();
    }
  });
});
