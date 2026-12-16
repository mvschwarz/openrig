import type { Migration } from "../migrate.js";

/** Issue #4219 — two more threshold units for the context-usage-threshold policy: the current occupant's own-compaction
 *  count, and the floor (tokens after its latest own compaction). Both nullable and additive. */
export const watchdogCompactionUnitsSchema: Migration = {
  name: "214_watchdog_compaction_units.sql",
  sql: `
    ALTER TABLE watchdog_jobs ADD COLUMN threshold_compactions INTEGER;
    ALTER TABLE watchdog_jobs ADD COLUMN threshold_floor_tokens INTEGER;
  `,
};
