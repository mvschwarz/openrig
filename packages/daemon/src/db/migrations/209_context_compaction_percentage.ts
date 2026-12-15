import type { Migration } from "../migrate.js";

/** #4002: Claude's own compaction percentage, kept beside the full-window `used_percentage`. */
export const contextCompactionPercentageSchema: Migration = {
  name: "209_context_compaction_percentage.sql",
  sql: "ALTER TABLE context_usage ADD COLUMN compaction_used_percentage REAL;",
};
