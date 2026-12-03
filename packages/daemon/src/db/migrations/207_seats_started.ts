import type { Migration } from "../migrate.js";

/**
 * Whether a seat has ever started: a row once any of its sessions reaches a ready startup, whoever writes it (the startup
 * orchestrator, the context monitor, a person's attestation, an adopted session, or a handed-over or runtime-switched
 * successor, which is registered ready). A session's own readiness can be overwritten afterwards, and not every path
 * records a completion time, so a stop before a seat's first start (migration 206) reads this instead. Sessions that are
 * ready, timed or adopted when this runs are recorded too.
 */
export const seatsStartedSchema: Migration = {
  name: "207_seats_started.sql",
  sql: `
    CREATE TABLE IF NOT EXISTS seats_started (
      node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
      recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    INSERT OR IGNORE INTO seats_started (node_id)
      SELECT DISTINCT node_id FROM sessions
      WHERE startup_status = 'ready' OR startup_completed_at IS NOT NULL OR origin = 'claimed';
    CREATE TRIGGER IF NOT EXISTS seat_started_on_ready_insert AFTER INSERT ON sessions
      WHEN NEW.startup_status = 'ready' BEGIN
      INSERT OR IGNORE INTO seats_started (node_id) VALUES (NEW.node_id);
    END;
    CREATE TRIGGER IF NOT EXISTS seat_started_on_ready AFTER UPDATE OF startup_status ON sessions
      WHEN NEW.startup_status = 'ready' BEGIN
      INSERT OR IGNORE INTO seats_started (node_id) VALUES (NEW.node_id);
    END;
  `,
};
