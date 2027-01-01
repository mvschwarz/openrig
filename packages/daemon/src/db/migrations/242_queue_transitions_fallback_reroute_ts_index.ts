import type { Migration } from "../migrate.js";

/** A seat's idle history reads the fallback reroutes that moved its rows away (idle-lead-records' reroutedAwayAt): the
 *  newest first, since the later of its own last change and the notice's floor. These are the queue's fallback actor's
 *  transitions; this index holds only them, by time, so that read walks the reroutes since its bound in true time order
 *  with no sort, whatever order their ids were appended in. Keep the WHERE byte-identical to that read's actor literal. */
export const queueTransitionsFallbackRerouteTsIndexSchema: Migration = {
  name: "242_queue_transitions_fallback_reroute_ts_index.sql",
  sql: `
    CREATE INDEX IF NOT EXISTS idx_queue_transitions_fallback_reroute_ts ON queue_transitions(ts)
      WHERE actor_session = 'system:queue-fallback';
  `,
};
