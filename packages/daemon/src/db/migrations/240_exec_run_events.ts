import type { Migration } from "../migrate.js";

/** #4903: what an exec run's connector reported, for its event stream. A run is bound to its queue row's claim at its
 *  first batch (`claimed_at`): later batches are accepted only while that claim stands.
 *  `exec_run_events` keeps each numbered event once, bounded per run; `exec_run_gaps` says what isn't there and why
 *  (`trimmed` by the bound, `not-received` from the connector, `mixed` where gaps of both kinds were joined). Erasing the
 *  run's row deletes both and sets `erased_at`. */
export const execRunEventsSchema: Migration = {
  name: "240_exec_run_events.sql",
  sql: `
CREATE TABLE exec_runs (
  run_id TEXT PRIMARY KEY,
  qitem_id TEXT NOT NULL,
  session TEXT NOT NULL,
  claimed_at TEXT,
  first_kept_seq INTEGER NOT NULL DEFAULT 1,
  last_seq INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  ended_at TEXT,
  erased_at TEXT
);
CREATE INDEX idx_exec_runs_qitem ON exec_runs(qitem_id);
CREATE TABLE exec_run_events (
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  qitem_id TEXT NOT NULL,
  type TEXT NOT NULL,
  data_json TEXT NOT NULL,
  truncated INTEGER NOT NULL DEFAULT 0,
  permission_qitem_id TEXT,
  at TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
);
CREATE INDEX idx_exec_run_events_permission ON exec_run_events(permission_qitem_id) WHERE permission_qitem_id IS NOT NULL;
CREATE TABLE exec_run_gaps (
  run_id TEXT NOT NULL,
  from_seq INTEGER NOT NULL,
  to_seq INTEGER NOT NULL,
  reason TEXT NOT NULL,
  PRIMARY KEY (run_id, from_seq)
);
`,
};
