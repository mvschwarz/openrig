import type { Migration } from "../migrate.js";

/** A repeated write of an already-ended status does not reveal its historical end. Replace the trigger in a new
 *  migration so databases that already applied the continuity schema receive the correction too. */
export const sessionEndTransition: Migration = {
  name: "211_session_end_transition.sql",
  sql: `
    DROP TRIGGER IF EXISTS session_ended_at;
    CREATE TRIGGER session_ended_at AFTER UPDATE OF status ON sessions
      WHEN NEW.status IN ('superseded', 'exited') AND OLD.status NOT IN ('superseded', 'exited') AND NEW.ended_at IS NULL BEGIN
      UPDATE sessions SET ended_at = datetime('now') WHERE id = NEW.id;
    END;
  `,
};
