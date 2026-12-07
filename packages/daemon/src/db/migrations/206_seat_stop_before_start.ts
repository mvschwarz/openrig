import type { Migration } from "../migrate.js";

/**
 * A person's `rig seat stop` on a seat that has never started: one row per seat, keyed by its node, so a replacement seat
 * sharing the name isn't covered. A stop of a started seat stays on its session row (`sessions.intentionally_stopped`);
 * this row exists because there is no started session to put it on.
 *
 * The stop ends when one of the seat's own sessions reaches a ready startup, and the triggers delete the row then, so
 * the end holds whoever writes `ready` and whatever later happens to that session (a later attention status, a
 * supersede, a rolled-back relaunch). A claimed session, adopted from outside, doesn't end it, and neither does a late
 * ready write on a session already superseded (a rolled-back launch), which isn't running.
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
    CREATE TRIGGER IF NOT EXISTS seat_stop_before_start_ends_on_ready_insert AFTER INSERT ON sessions
      WHEN NEW.startup_status = 'ready' AND NEW.status IS NOT 'superseded' AND NEW.origin IS NOT 'claimed' BEGIN
      DELETE FROM seat_stops_before_start WHERE node_id = NEW.node_id;
    END;
    CREATE TRIGGER IF NOT EXISTS seat_stop_before_start_ends_on_ready AFTER UPDATE OF startup_status ON sessions
      WHEN NEW.startup_status = 'ready' AND NEW.status IS NOT 'superseded' AND NEW.origin IS NOT 'claimed' BEGIN
      DELETE FROM seat_stops_before_start WHERE node_id = NEW.node_id;
    END;
  `,
};
