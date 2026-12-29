import type Database from "better-sqlite3";

/**
 * A person's `rig seat stop` on a seat that has never started. A stop of a started seat is recorded on its session row;
 * this one has no started session to go on, so it's kept per seat (migration 206).
 *
 * While its row exists the stop is in force, and restore, `rig start`, queued-work cold start and keep_alive leave the
 * seat down. An explicit start of the seat (`rig launch <rig> <seat>`, `rig launch <rig> --seats`, a restore that names it
 * with `--fresh`) still runs. Once one of the seat's own sessions reaches a ready startup, migration 206's triggers delete
 * the row, so the end holds whatever later happens to that session. A start that fails (a rolled-back launch, or a shell
 * whose harness never started) never reaches ready and leaves the stop in force. A database without the table has none.
 */
export interface StopBeforeStart { reason: string; operator: string | null; recordedAt: string }

const knownTables = new WeakMap<Database.Database, Set<string>>();

function tableExists(db: Database.Database, name = "seat_stops_before_start"): boolean {
  const known = knownTables.get(db) ?? new Set<string>();
  if (known.has(name)) return true;
  const found = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  if (found) knownTables.set(db, known.add(name));
  return found;
}

/** The seat's stop before its first start, while it's in force; null otherwise. */
export function stopBeforeStart(db: Database.Database, nodeId: string): StopBeforeStart | null {
  if (!tableExists(db)) return null;
  return (db.prepare("SELECT reason, operator, recorded_at AS recordedAt FROM seat_stops_before_start WHERE node_id = ?")
    .get(nodeId) as StopBeforeStart | undefined) ?? null;
}

/** The given seats whose stop before their first start is in force, for a restore preview. */
export function seatsStoppedBeforeStart(db: Database.Database, nodeIds: readonly string[]): Set<string> {
  return new Set(nodeIds.filter((nodeId) => stopBeforeStart(db, nodeId) !== null));
}

/** What a restore preview says about a seat it keeps down for that stop: the reason restore's result gives, and the
 *  command that starts it. */
export function stoppedBeforeStartReason(logicalId: string, rigName: string): string {
  return `stopped before its first start, not started. Start it with: rig launch ${rigName} ${logicalId}`;
}

/** Whether the seat has never started: none of its sessions ever reached a ready startup, and none is current. The first
 *  fact is migration 207's record, kept whoever wrote ready and whatever the session reads now (an attention prompt or
 *  the reaper can overwrite it), and 207 recorded every seat that had any session before it ran. So for a seat without
 *  that record, a superseded or exited session is a launch that ended before ready: rolled back, or a failed fresh launch
 *  whose shell was ended. Only such a seat's stop is recorded here; a seat that started keeps its session's own stop and
 *  refusals, and so does a database without that record. */
export function neverStarted(db: Database.Database, nodeId: string): boolean {
  if (!tableExists(db, "seats_started")) return false;
  if (db.prepare("SELECT 1 FROM seats_started WHERE node_id = ?").get(nodeId)) return false;
  return !db.prepare("SELECT 1 FROM sessions WHERE node_id = ? AND status NOT IN ('superseded', 'exited') LIMIT 1").get(nodeId);
}

/** Whether the seat was never occupied: no binding, no session of any kind (launched, adopted or claimed, ended or not)
 *  and no saved startup. Stricter than neverStarted: its first start is a new conversation OpenRig starts itself, the
 *  first start of a materialized seat (launchFirstMaterializedNode) and, through restore, `rig up --existing`. */
export function seatNeverOccupied(db: Database.Database, nodeId: string): boolean {
  return !db.prepare("SELECT 1 FROM bindings WHERE node_id = ? LIMIT 1").get(nodeId)
    && !db.prepare("SELECT 1 FROM sessions WHERE node_id = ? LIMIT 1").get(nodeId)
    && !db.prepare("SELECT 1 FROM node_startup_context WHERE node_id = ? LIMIT 1").get(nodeId);
}

/** Whether one of the seat's sessions ever reached a ready startup (migration 207's record, kept whatever the session
 *  reads now). A database without that record reads true, so a caller keeps its path for a seat that started. */
export function seatEverStarted(db: Database.Database, nodeId: string): boolean {
  if (!tableExists(db, "seats_started")) return true;
  return !!db.prepare("SELECT 1 FROM seats_started WHERE node_id = ?").get(nodeId);
}

/** Record the stop for a seat that has never started, under the caller's lifecycle lease. A stop already recorded is
 *  kept as it was. Null when this database has no place for it. */
export function recordStopBeforeStart(db: Database.Database, nodeId: string, reason: string, operator: string | null):
  { stop: StopBeforeStart; alreadyRecorded: boolean } | null {
  if (!tableExists(db)) return null;
  const inserted = db.prepare("INSERT INTO seat_stops_before_start (node_id, reason, operator) VALUES (?, ?, ?) ON CONFLICT(node_id) DO NOTHING")
    .run(nodeId, reason, operator).changes > 0;
  const stop = stopBeforeStart(db, nodeId);
  return stop ? { stop, alreadyRecorded: !inserted } : null;
}
