import type { Migration } from "../migrate.js";

/** The seat pool's hold read (readSeatPoolHold, on each pool dispatch and its waits) and a node's restore attempt
 *  (RestoreOrchestrator) ask for a rig's latest `rig.stopped` and latest `restore.started`. Most rigs have neither, and
 *  idx_events_rig_seq can only walk the rig's whole history, newest first, looking for one: on a large events table that
 *  is most of a second with the event loop held, per read. Each of these indexes holds only its type's rows, so the read
 *  is one seek, found or not. A combined `type IN (...)` index wouldn't serve them: SQLite uses a partial index only
 *  when the query's WHERE contains the index's terms. */
export const eventsRigRestartMarkerIndexesSchema: Migration = {
  name: "227_events_rig_restart_marker_indexes.sql",
  sql: `
    CREATE INDEX IF NOT EXISTS idx_events_rig_stopped_rig_seq ON events(rig_id, seq DESC) WHERE type = 'rig.stopped';
    CREATE INDEX IF NOT EXISTS idx_events_restore_started_rig_seq ON events(rig_id, seq DESC) WHERE type = 'restore.started';
  `,
};
