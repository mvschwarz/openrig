import type Database from "better-sqlite3";
import { resolveGuardTarget } from "./seat-delivery-guard.js";
import { hasOtherSeatHistory } from "./session-registry.js";

/** Exact-text selection needs the same unique current target as input delivery,
 * plus a binding to the actual tmux address. Historical rows and unbound
 * canonical names alone do not establish what is receiving this input. */
export function isBoundTerminalSeat(db: Database.Database, sessionName: string): boolean {
  try {
    const target = resolveGuardTarget(db, sessionName);
    if (!target) return false;
    const current = db.prepare(
      `SELECT n.runtime AS runtime FROM nodes n JOIN bindings b ON b.node_id = n.id
        WHERE n.id = ? AND (b.tmux_session = ? OR b.tmux_pane = ?)`,
    ).get(target.nodeId, sessionName, sessionName) as { runtime: string | null } | undefined;
    return current?.runtime === "terminal";
  } catch {
    return false;
  }
}

/** A `runtime: terminal` node, by its newest session row or else its composed canonical name
 *  (`<logical id with dashes>@<rig>`). Active (unarchived) rigs win over archived rigs sharing
 *  the same name; archived rigs answer only when no active rig matches. A database that can't
 *  answer reads as not terminal. */
export function isTerminalSeat(db: Database.Database, sessionName: string): boolean {
  try {
    const rigCols = new Set(
      (db.prepare("PRAGMA table_info(rigs)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    const hasArchivedAt = rigCols.has("archived_at");
    const rigRecency = rigCols.has("created_at") ? "r.created_at DESC, r.rowid DESC" : "r.rowid DESC";
    const hasComposed = sessionName.includes("@");

    if (!hasArchivedAt) {
      const exact = db.prepare(
        `SELECT n.runtime AS runtime FROM sessions s JOIN nodes n ON n.id = s.node_id
          WHERE s.session_name = ? ORDER BY s.id DESC LIMIT 1`,
      ).get(sessionName) as { runtime: string | null } | undefined;
      if (exact) return exact.runtime === "terminal";
      if (!hasComposed) return false;
      const composed = db.prepare(
        `SELECT n.runtime AS runtime FROM nodes n JOIN rigs r ON r.id = n.rig_id
          WHERE (REPLACE(n.logical_id, '.', '-') || '@' || r.name) = ?
          ORDER BY ${rigRecency}, n.rowid DESC LIMIT 1`,
      ).get(sessionName) as { runtime: string | null } | undefined;
      return composed?.runtime === "terminal";
    }

    const activeExact = db.prepare(
      `SELECT n.runtime AS runtime FROM sessions s
        JOIN nodes n ON n.id = s.node_id
        JOIN rigs r ON r.id = n.rig_id
        WHERE s.session_name = ? AND r.archived_at IS NULL
        ORDER BY s.id DESC LIMIT 1`,
    ).get(sessionName) as { runtime: string | null } | undefined;
    if (activeExact) return activeExact.runtime === "terminal";

    if (hasComposed) {
      const activeComposedRows = db.prepare(
        `SELECT n.id AS nodeId, n.runtime AS runtime FROM nodes n JOIN rigs r ON r.id = n.rig_id
          WHERE (REPLACE(n.logical_id, '.', '-') || '@' || r.name) = ? AND r.archived_at IS NULL
          ORDER BY ${rigRecency}, n.rowid DESC`,
      ).all(sessionName) as Array<{ nodeId: string; runtime: string | null }>;
      const activeComposed = activeComposedRows.find((row) => !hasOtherSeatHistory(db, sessionName, row.nodeId));
      if (activeComposed) return activeComposed.runtime === "terminal";
    }

    const archivedExact = db.prepare(
      `SELECT n.runtime AS runtime FROM sessions s
        JOIN nodes n ON n.id = s.node_id
        JOIN rigs r ON r.id = n.rig_id
        WHERE s.session_name = ? AND r.archived_at IS NOT NULL
        ORDER BY s.id DESC LIMIT 1`,
    ).get(sessionName) as { runtime: string | null } | undefined;
    if (archivedExact) return archivedExact.runtime === "terminal";

    if (!hasComposed) return false;
    const archivedComposed = db.prepare(
      `SELECT n.runtime AS runtime FROM nodes n JOIN rigs r ON r.id = n.rig_id
        WHERE (REPLACE(n.logical_id, '.', '-') || '@' || r.name) = ? AND r.archived_at IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM rigs active WHERE active.name = r.name AND active.archived_at IS NULL)
        ORDER BY ${rigRecency}, n.rowid DESC LIMIT 1`,
    ).get(sessionName) as { runtime: string | null } | undefined;
    return archivedComposed?.runtime === "terminal";
  } catch {
    return false;
  }
}
