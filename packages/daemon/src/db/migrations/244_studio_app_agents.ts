import type { Migration } from "../migrate.js";

/** Each Studio app's agent (the app skills contract): the seat, by its rig and logical id so a resume, a handover or a runtime switch keeps
 *  it, that gets the app's skills. Any admitted person may pick or change it; set_by is attribution only. No row: no agent, so nobody gets
 *  the app's skills. */
export const studioAppAgentsSchema: Migration = {
  name: "244_studio_app_agents.sql",
  sql: `
    CREATE TABLE IF NOT EXISTS studio_app_agents (
      app_id TEXT PRIMARY KEY,
      rig_id TEXT NOT NULL,
      logical_id TEXT NOT NULL,
      set_at TEXT NOT NULL,
      set_by TEXT NOT NULL DEFAULT ''
    );
  `,
};
