import type { Migration } from "../migrate.js";

// #4420: `rig seat move-work` moves a seat's open work to a differently named seat on this daemon in two commits.
// The first records the accepted request and its member list (the manifest) and changes nothing else, so a retry with
// the same move id works on that list and never on work that arrived later. The second moves the members and records
// one outcome per member. A failure in the second commit leaves the first in place.
export const seatMoveAttemptsSchema: Migration = {
  name: "210_seat_move_attempts.sql",
  sql: `
    CREATE TABLE IF NOT EXISTS seat_move_attempts (
      move_id TEXT PRIMARY KEY,
      source_node_id TEXT NOT NULL,
      destination_node_id TEXT NOT NULL,
      request_json TEXT NOT NULL,
      manifest_json TEXT NOT NULL,
      actor_session TEXT NOT NULL,
      accepted_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS seat_move_outcomes (
      move_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('moved', 'skipped')),
      detail_json TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      PRIMARY KEY (move_id, member_id)
    );
  `,
};
