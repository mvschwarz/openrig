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

type ComposedRow = { nodeId: string; logicalId: string; rigName: string; runtime: string | null };

/** Composed matches resolve only when every matching row names the same logical seat `(rigName, logicalId)`.
 *  When distinct seats compose to the same address (e.g. `a-b.c` and `a.b-c`), return `false` rather than
 *  guessing by recency, matching `resolveGuardTarget`'s unique-seat requirement. */
function isUniqueComposedTerminal(rows: readonly ComposedRow[]): boolean {
  if (rows.length === 0) return false;
  const first = rows[0]!;
  if (rows.some((row) => row.rigName !== first.rigName || row.logicalId !== first.logicalId)) return false;
  return first.runtime === "terminal";
}

/** A `runtime: terminal` node, by its newest session row or else its composed canonical name
 *  (`<logical id with dashes>@<rig>`). Active (unarchived) rigs win over archived rigs sharing
 *  the same name; archived rigs answer only when no active rig matches. Ambiguous composed
 *  matches naming different seats return `false`. A database that can't answer reads as not terminal. */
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
        `SELECT n.id AS nodeId, n.logical_id AS logicalId, r.name AS rigName, n.runtime AS runtime
          FROM nodes n JOIN rigs r ON r.id = n.rig_id
          WHERE (REPLACE(n.logical_id, '.', '-') || '@' || r.name) = ?
          ORDER BY ${rigRecency}, n.rowid DESC`,
      ).all(sessionName) as ComposedRow[];
      return isUniqueComposedTerminal(composed);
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
        `SELECT n.id AS nodeId, n.logical_id AS logicalId, r.name AS rigName, n.runtime AS runtime
          FROM nodes n JOIN rigs r ON r.id = n.rig_id
          WHERE (REPLACE(n.logical_id, '.', '-') || '@' || r.name) = ? AND r.archived_at IS NULL
          ORDER BY ${rigRecency}, n.rowid DESC`,
      ).all(sessionName) as ComposedRow[];
      const eligible = activeComposedRows.filter((row) => !hasOtherSeatHistory(db, sessionName, row.nodeId));
      if (eligible.length > 0) return eligible.length === 1 && eligible[0]!.runtime === "terminal";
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
    const archivedComposedRows = db.prepare(
      `SELECT n.id AS nodeId, n.logical_id AS logicalId, r.name AS rigName, n.runtime AS runtime
        FROM nodes n JOIN rigs r ON r.id = n.rig_id
        WHERE (REPLACE(n.logical_id, '.', '-') || '@' || r.name) = ? AND r.archived_at IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM rigs active WHERE active.name = r.name AND active.archived_at IS NULL)
        ORDER BY ${rigRecency}, n.rowid DESC`,
    ).all(sessionName) as ComposedRow[];
    return isUniqueComposedTerminal(archivedComposedRows);
  } catch {
    return false;
  }
}
