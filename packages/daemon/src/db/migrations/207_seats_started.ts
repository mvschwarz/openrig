import type { Migration } from "../migrate.js";

/**
 * Whether a seat has ever started: a row once any of its sessions reaches a ready startup, whoever writes it (the startup
 * orchestrator, the context monitor, a person's attestation, an adopted session, or a handed-over or runtime-switched
 * successor, which is registered ready). A session's own readiness can be overwritten afterwards, and not every path
 * records a completion time, so a stop before a seat's first start (migration 206) reads this instead.
 *
 * Every seat that already has a session when this runs is recorded too. Earlier history can't show whether a superseded
 * session ever ran: a handed-over successor was registered with no completion time, and its readiness may since have
 * been overwritten, which reads the same as a launch rolled back before it was ready. So such a seat keeps the stop it
 * had (a session that isn't live is refused as before) rather than being called never started. A seat with no session
 * is unaffected, and from here on the triggers record each start exactly.
 */
export const seatsStartedSchema: Migration = {
  name: "207_seats_started.sql",
  sql: `
    CREATE TABLE IF NOT EXISTS seats_started (
      node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
      recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    INSERT OR IGNORE INTO seats_started (node_id)
      SELECT DISTINCT node_id FROM sessions;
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
