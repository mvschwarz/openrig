import type Database from "better-sqlite3";

/**
 * A person's `rig seat stop` on a seat that has never started. A stop of a started seat is recorded on its
 * session row; this one may have no session to go on, so it's kept per seat (migration 206).
 *
 * "Started" means one of the seat's sessions reached a ready startup: that record stays, so a start ends the stop for
 * good. Until then the stop is in force, and restore, `rig start`, queued-work cold start and keep_alive leave the seat
 * down. A first start that failed (a rolled-back launch, or a shell whose harness never started) doesn't end it. An
 * explicit start of the seat (`rig launch <rig> <seat>`, `rig launch <rig> --seats`, a restore that names it with
 * `--fresh`) still runs. No row, or a database without the table, is no stop.
 */
export interface StopBeforeStart { reason: string; operator: string | null; recordedAt: string }

const STARTED = "SELECT 1 FROM sessions s WHERE s.node_id = ? AND s.startup_status = 'ready'";

const hasTable = new WeakSet<Database.Database>();

function tableExists(db: Database.Database): boolean {
  if (hasTable.has(db)) return true;
  const found = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'seat_stops_before_start'").get();
  if (found) hasTable.add(db);
  return found;
}

/** The seat's stop before its first start, while it's in force; null otherwise. */
export function stopBeforeStart(db: Database.Database, nodeId: string): StopBeforeStart | null {
  if (!tableExists(db)) return null;
  return (db.prepare(`SELECT reason, operator, recorded_at AS recordedAt FROM seat_stops_before_start
    WHERE node_id = ? AND NOT EXISTS (${STARTED})`).get(nodeId, nodeId) as StopBeforeStart | undefined) ?? null;
}

/** The given seats whose stop before their first start is in force, for a restore preview. */
export function seatsStoppedBeforeStart(db: Database.Database, nodeIds: readonly string[]): Set<string> {
  return new Set(nodeIds.filter((nodeId) => stopBeforeStart(db, nodeId) !== null));
}

/** What a restore preview says about a seat it leaves down for that stop. */
export function stoppedBeforeStartReason(logicalId: string, rigName: string): string {
  return `${logicalId} was stopped before its first start, so restore leaves it down. Start it with: rig launch ${rigName} ${logicalId}`;
}

/** Whether the seat has a session other than rolled-back launches. A stop is recorded here only for a seat without one;
 *  a seat with an earlier session keeps the session's own stop and refusals. */
export function hasLaunchedSession(db: Database.Database, nodeId: string): boolean {
  return !!db.prepare("SELECT 1 FROM sessions WHERE node_id = ? AND status != 'superseded' LIMIT 1").get(nodeId);
}

/** Record the stop for a seat with no launched session, under the caller's lifecycle lease. A stop already recorded is
 *  kept as it was. Null when this database has no place for it. */
export function recordStopBeforeStart(db: Database.Database, nodeId: string, reason: string, operator: string | null):
  { stop: StopBeforeStart; alreadyRecorded: boolean } | null {
  if (!tableExists(db)) return null;
  const inserted = db.prepare("INSERT INTO seat_stops_before_start (node_id, reason, operator) VALUES (?, ?, ?) ON CONFLICT(node_id) DO NOTHING")
    .run(nodeId, reason, operator).changes > 0;
  const stop = stopBeforeStart(db, nodeId);
  return stop ? { stop, alreadyRecorded: !inserted } : null;
}
