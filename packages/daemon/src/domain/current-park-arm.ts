import type Database from "better-sqlite3";

/** #1933 follow-up: a person's deliberate clear of a held row's own timer (one `queue_park_wake_retirements` row per
 *  clear) ends that arm's currency exactly as leaving `blocked` does, so every reader of "the row's current wake"
 *  agrees. A later park that arms a new wake writes a newer arm, which is current again. A schema without the table
 *  (before its migration) has no retirements. */
// Cached per database handle on the first call, so a call made before migration 208 ran on that handle caches `false`.
const retirementTables = new WeakMap<Database.Database, boolean>();
export function hasParkWakeRetirements(db: Database.Database | undefined): boolean {
  if (!db) return false;
  let has = retirementTables.get(db);
  if (has === undefined) {
    has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'queue_park_wake_retirements'").get() !== undefined;
    retirementTables.set(db, has);
  }
  return has;
}

/** SQL: the arm aliased `alias` has no later retirement. Empty on a schema without the table. */
export function parkWakeNotRetiredSql(db: Database.Database | undefined, alias = "w"): string {
  return hasParkWakeRetirements(db) ? `AND NOT EXISTS (
      SELECT 1 FROM queue_park_wake_retirements r
       WHERE r.qitem_id = ${alias}.qitem_id AND r.transition_id > ${alias}.transition_id
    )` : "";
}

/** Missing new history evidence keeps the prior wake selection. If that
 * selection also fails, its original failure still reaches the caller. */
export function readWithCurrentParkBoundary<T>(read: (boundary: string) => T, db?: Database.Database): T {
  const retirement = parkWakeNotRetiredSql(db);
  try {
    return read(`AND NOT EXISTS (
      SELECT 1 FROM queue_transitions t
       WHERE t.qitem_id = w.qitem_id AND t.transition_id > w.transition_id AND t.state <> 'blocked'
    ) ${retirement}`);
  } catch {
    return read(retirement);
  }
}

export function localQueueWakeSource(db: Database.Database): string {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'queue_transfer_transition_origins'").get()
    ? "(SELECT * FROM queue_transition_wakes WHERE transition_id NOT IN (SELECT transition_id FROM queue_transfer_transition_origins))"
    : "queue_transition_wakes";
}
