import type { Migration } from "../migrate.js";

/**
 * A person's `rig seat stop` on a seat that has never had a launched session: one row per seat, keyed by its node, so a
 * replacement seat sharing the name isn't covered. A stop of a launched seat stays on its session row
 * (`sessions.intentionally_stopped`); this row exists because there is no session to put it on.
 */
export const seatStopBeforeStartSchema: Migration = {
  name: "206_seat_stop_before_start.sql",
  sql: `
    CREATE TABLE IF NOT EXISTS seat_stops_before_start (
      node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
      reason TEXT NOT NULL,
      operator TEXT,
      recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
  `,
};
