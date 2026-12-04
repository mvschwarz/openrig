import type { Migration } from "../migrate.js";

/** How each session started, whether a predecessor's recap reached it, and when it ended, kept on the session row so a
 *  seat's earlier native sessions can each say what they were. Before this, only the node held one overwritten outcome.
 *
 *  - continuity: what started this session (resumed, fresh, rebuilt, forked, failed or adopted), written by the start
 *    path that made the row. NULL means unknown: rows written before this migration are never backfilled.
 *  - recap: whether a predecessor's recap was delivered to this session's first input ('delivered' or 'none'). NULL is
 *    unknown.
 *  - ended_at: set once when the row first becomes superseded or exited, by any writer (a trigger, because several
 *    paths supersede rows with their own SQL). A detached row hasn't ended: tmux can show it again. */
export const sessionContinuitySchema: Migration = {
  name: "210_session_continuity.sql",
  sql: `
    ALTER TABLE sessions ADD COLUMN continuity TEXT
      CHECK (continuity IN ('resumed', 'fresh', 'rebuilt', 'forked', 'failed', 'adopted'));
    ALTER TABLE sessions ADD COLUMN recap TEXT CHECK (recap IN ('delivered', 'none'));
    ALTER TABLE sessions ADD COLUMN ended_at TEXT;
    CREATE TRIGGER IF NOT EXISTS session_ended_at AFTER UPDATE OF status ON sessions
      WHEN NEW.status IN ('superseded', 'exited') AND NEW.ended_at IS NULL BEGIN
      UPDATE sessions SET ended_at = datetime('now') WHERE id = NEW.id;
    END;
  `,
};
