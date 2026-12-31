import type { Migration } from "../migrate.js";

/** #5132: an operator's pause of a watchdog job (`rig watchdog pause`). The job stays `active`, so its id, history,
 *  target and queue attachments, and every reader of active jobs, are unchanged; the scheduler leaves it out while
 *  paused_at is set. paused_until, when set, is when the scheduler resumes it (stored as an ISO UTC string);
 *  pause_reason is the operator's note. The partial index serves the scheduler's per-pass read of pauses that have ended. */
export const watchdogPauseSchema: Migration = {
  name: "239_watchdog_pause.sql",
  sql: `
    ALTER TABLE watchdog_jobs ADD COLUMN paused_at TEXT;
    ALTER TABLE watchdog_jobs ADD COLUMN paused_until TEXT;
    ALTER TABLE watchdog_jobs ADD COLUMN pause_reason TEXT;
    CREATE INDEX IF NOT EXISTS idx_watchdog_jobs_paused_until ON watchdog_jobs(paused_until) WHERE paused_until IS NOT NULL;
  `,
};
