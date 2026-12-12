import type { Migration } from "../migrate.js";

/** #4398: a rig's applied `watchdogs:` list, and on each job it registered the rig (name and current owner id) and the
 *  declaration id. The partial unique index keeps one active or stopped job per rig name and declaration id, so a
 *  repeated or concurrent apply can never leave two. Rows any other path registers leave the three columns NULL. */
export const rigDeclaredWatchdogsSchema: Migration = {
  name: "224_rig_declared_watchdogs.sql",
  sql: `
    ALTER TABLE rigs ADD COLUMN watchdogs_json TEXT;
    ALTER TABLE watchdog_jobs ADD COLUMN declared_rig_name TEXT;
    ALTER TABLE watchdog_jobs ADD COLUMN declared_rig_id TEXT;
    ALTER TABLE watchdog_jobs ADD COLUMN declaration_id TEXT;
    CREATE UNIQUE INDEX idx_watchdog_jobs_declared_live
      ON watchdog_jobs (declared_rig_name, declaration_id)
      WHERE declaration_id IS NOT NULL AND state IN ('active', 'stopped');
    CREATE INDEX idx_watchdog_jobs_declared_rig ON watchdog_jobs (declared_rig_id) WHERE declaration_id IS NOT NULL;
  `,
};
