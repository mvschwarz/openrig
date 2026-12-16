import type { Migration } from "../migrate.js";

// A failure episode's notice is an obligation, not a side effect of the report that
// first observed it: the queue write can fail, and the daemon stores only a strictly
// later sequence, so the same episode will never be reported again. The row is
// committed with the first failure and cleared only once its deterministic notice
// item exists. A later success still ends the episode in the turn-results
// projection; it does not cancel the pending notice.
export const seatTurnFailureNoticesPendingSchema: Migration = {
  name: "218_seat_turn_failure_notices_pending.sql",
  sql: `CREATE TABLE seat_turn_failure_notices_pending (
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    generation TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    observed_at TEXT NOT NULL,
    PRIMARY KEY (node_id, generation, sequence)
  ) WITHOUT ROWID;`,
};
