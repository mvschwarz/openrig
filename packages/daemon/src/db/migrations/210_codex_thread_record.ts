import type { Migration } from "../migrate.js";

/** #4474: which Codex thread a seat's Codex process runs (`CodexThreadRecord`), recorded in OpenRig's own store when a
 *  resume launch names it or a log join first resolves it. JSON naming the process (pid and start time); it applies only
 *  to that process. Codex prunes the log rows that join a pid to its thread, so they can't stay the only source. */
export const codexThreadRecordSchema: Migration = {
  name: "210_codex_thread_record.sql",
  sql: `ALTER TABLE sessions ADD COLUMN codex_thread TEXT;`,
};
