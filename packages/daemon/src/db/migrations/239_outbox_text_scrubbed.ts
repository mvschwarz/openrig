import type { Migration } from "../migrate.js";

/** The send log keeps a completed message's text for `retention.send_log_text_days` (default 90), then the retention
 *  runner removes the text and records when here. The sender, recipient, times, tags and delivery outcome stay. NULL = the
 *  text is still there. The partial index lists completed rows whose text is still there, oldest first. It also lists the
 *  completed rows the runner always keeps (queue notifications and native-route requests), so the runner walks it in
 *  bounded seeks from a cursor, and send_log_retention_marks keeps that cursor across sweeps and restarts (as the events
 *  pass keeps its resume point), so rows it always keeps are passed once a walk rather than reread every sweep. When this
 *  migration was applied (`schema_migrations.applied_at`) also starts the one-time archive window before any text is removed. */
export const outboxTextScrubbedSchema: Migration = {
  name: "239_outbox_text_scrubbed.sql",
  sql: `
    ALTER TABLE outbox_entries ADD COLUMN text_scrubbed_at TEXT;
    CREATE INDEX IF NOT EXISTS idx_outbox_entries_text_kept ON outbox_entries(ts_dispatched)
      WHERE text_scrubbed_at IS NULL AND delivery_state IN ('delivered', 'failed', 'indeterminate');
    CREATE TABLE IF NOT EXISTS send_log_retention_marks (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      resume_ts TEXT,
      resume_rowid INTEGER,
      updated_at TEXT NOT NULL
    );
  `,
};
