import type { Migration } from "../migrate.js";

// A live turn report and Pi's usage entry describe the same turn with different clocks: the report is stamped
// when the runner sees the turn end, the usage entry with Pi's own entry time (which arrives earlier). The id of
// the ending assistant message entry is common to both, so it is stored here as the turn's real identity; the
// display then counts one turn once, and a failure episode keys one notice, whichever source arrives first.
export const turnResultEntryIdSchema: Migration = {
  name: "213_turn_result_entry_id.sql",
  sql: `ALTER TABLE seat_turn_results ADD COLUMN entry_id TEXT;`,
};
