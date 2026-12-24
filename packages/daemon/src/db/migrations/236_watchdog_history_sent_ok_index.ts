import type { Migration } from "../migrate.js";

/** A watchdog job's latest accepted send to a seat (WatchdogHistoryLog.latestAcceptedSendTo) is read on its delivery
 *  path, synchronously. Planned through idx_watchdog_history_outcome_recent, it read every job's `sent` rows and sorted
 *  them. This index lists one job's `sent`/`ok` rows per target session in id order, so the read takes them newest first
 *  and stops at the first whose notes match. Keep its WHERE matching that read's literals. */
export const watchdogHistorySentOkIndexSchema: Migration = {
  name: "236_watchdog_history_sent_ok_index.sql",
  sql: `
    CREATE INDEX IF NOT EXISTS idx_watchdog_history_sent_ok ON watchdog_history(job_id, delivery_target_session, history_id)
      WHERE outcome = 'sent' AND delivery_status = 'ok';
  `,
};
