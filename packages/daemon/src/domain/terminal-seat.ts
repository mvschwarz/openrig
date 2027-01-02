import type Database from "better-sqlite3";
import { listRigsByName, type NamedRigRow } from "./rig-repository.js";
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

function splitComposedCandidates(sessionName: string): Array<{ lhs: string; rigName: string }> {
  const out: Array<{ lhs: string; rigName: string }> = [];
  for (let i = sessionName.indexOf("@"); i !== -1; i = sessionName.indexOf("@", i + 1)) {
    if (i > 0 && i < sessionName.length - 1) {
      out.push({ lhs: sessionName.slice(0, i), rigName: sessionName.slice(i + 1) });
    }
  }
  return out;
}

function composedRowsForRigs(
  db: Database.Database,
  rigs: readonly NamedRigRow[],
  lhs: string,
): ComposedRow[] {
  if (rigs.length === 0) return [];
  const stmt = db.prepare(
    `SELECT n.id AS nodeId, n.logical_id AS logicalId, n.runtime AS runtime
      FROM nodes n
      WHERE n.rig_id = ? AND REPLACE(n.logical_id, '.', '-') = ?
      ORDER BY n.rowid DESC`,
  );
  const rows: ComposedRow[] = [];
  for (const rig of rigs) {
    const matched = stmt.all(rig.id, lhs) as Array<{ nodeId: string; logicalId: string; runtime: string | null }>;
    for (const row of matched) {
      rows.push({ nodeId: row.nodeId, logicalId: row.logicalId, rigName: rig.name, runtime: row.runtime });
    }
  }
  return rows;
}

/** A `runtime: terminal` node, by its newest session row or else its composed canonical name
 *  (`<logical id with dashes>@<rig>`). Active (unarchived) rigs win over archived rigs sharing
 *  the same name; archived rigs answer only when no active rig matches. Ambiguous composed
 *  matches naming different seats return `false`. A database that can't answer reads as not terminal. */
export function isTerminalSeat(db: Database.Database, sessionName: string): boolean {
  try {
    const hasArchivedAt = (db.prepare("PRAGMA table_info(rigs)").all() as Array<{ name: string }>)
      .some((c) => c.name === "archived_at");
    const splits = splitComposedCandidates(sessionName);

    if (!hasArchivedAt) {
      const exact = db.prepare(
        `SELECT n.runtime AS runtime FROM sessions s JOIN nodes n ON n.id = s.node_id
          WHERE s.session_name = ? ORDER BY s.id DESC LIMIT 1`,
      ).get(sessionName) as { runtime: string | null } | undefined;
      if (exact) return exact.runtime === "terminal";
      if (splits.length === 0) return false;
      const composed = splits.flatMap(({ lhs, rigName }) =>
        composedRowsForRigs(db, [...listRigsByName(db, rigName)].reverse(), lhs),
      );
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

    const splitRigs = splits.map(({ lhs, rigName }) => {
      const rigs = listRigsByName(db, rigName);
      return {
        lhs,
        live: rigs.filter((r) => r.archivedAt === null),
        archived: rigs.filter((r) => r.archivedAt !== null),
      };
    });

    if (splitRigs.length > 0) {
      const activeComposedRows = splitRigs.flatMap(({ lhs, live }) =>
        composedRowsForRigs(db, [...live].reverse(), lhs),
      );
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

    if (splitRigs.length === 0) return false;
    const archivedComposedRows = splitRigs.flatMap(({ lhs, live, archived }) =>
      live.length === 0 ? composedRowsForRigs(db, archived, lhs) : [],
    );
    return isUniqueComposedTerminal(archivedComposedRows);
  } catch {
    return false;
  }
}
