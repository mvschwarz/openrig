import type { Migration } from "../migrate.js";

/** The missed-duty pass lists the reports no notice has recorded yet (`owedMissedDutyReports`), synchronously, every few
 *  minutes. Its key range on outbox_id kept it to the watchdog's own occurrence receipts, but every one the outbox still
 *  keeps was read and its JSON parsed to find the few, usually none, with a report still owed. This index lists only
 *  those, so the read covers them alone.
 *  Its first WHERE term keeps a malformed guard_delivery out of the index, so neither this migration nor a later write can
 *  fail on one. Keep the WHERE byte-identical to OWED_MISSED_DUTY_ROWS in watchdog-delivery-receipts.ts: that is what lets
 *  SQLite use a partial index.
 *  After release, change this index with a new migration that drops and recreates it; don't edit this one. */
export const outboxOwedMissedDutyIndexSchema: Migration = {
  name: "245_outbox_owed_missed_duty_index.sql",
  sql: `
    CREATE INDEX IF NOT EXISTS idx_outbox_entries_owed_missed_duty ON outbox_entries(outbox_id)
      WHERE json_valid(guard_delivery) AND json_extract(guard_delivery,'$.watchdog.notice') IS NOT NULL;
  `,
};
