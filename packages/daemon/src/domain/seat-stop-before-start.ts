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
  return (db.prepare("SELECT reason, operator, recorded_at AS recordedAt FROM seat_stops_before_start WHERE node_id = ?")
    .get(nodeId) as StopBeforeStart | undefined) ?? null;
}

/** The given seats whose stop before their first start is in force, for a restore preview. */
export function seatsStoppedBeforeStart(db: Database.Database, nodeIds: readonly string[]): Set<string> {
  return new Set(nodeIds.filter((nodeId) => stopBeforeStart(db, nodeId) !== null));
}

/** What a restore preview says about a seat it leaves down for that stop. */
export function stoppedBeforeStartReason(logicalId: string, rigName: string): string {
  return `${logicalId} was stopped before its first start, so restore leaves it down. Start it with: rig launch ${rigName} ${logicalId}`;
}

/** Whether the seat has never started: no session other than rolled-back launches, none that ever reached a ready
 *  startup, and none adopted from outside. A session's readiness can be overwritten after it was ready (an attention
 *  prompt, or the reaper after an uncertain stop), so an earlier start is also read from `startup_completed_at`, which
 *  every timed ready write sets and nothing clears. Only such a seat's stop is recorded here; a seat that started keeps
 *  its session's own stop and refusals. */
export function neverStarted(db: Database.Database, nodeId: string): boolean {
  return !db.prepare(`SELECT 1 FROM sessions WHERE node_id = ? AND (status != 'superseded' OR startup_status = 'ready'
    OR startup_completed_at IS NOT NULL OR origin = 'claimed') LIMIT 1`).get(nodeId);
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
