import type { Migration } from "../migrate.js";

export const turnResultReporterSchema: Migration = {
  name: "211_turn_result_reporter.sql",
  sql: `ALTER TABLE seat_turn_results ADD COLUMN reporter_id TEXT NOT NULL DEFAULT '';
    ALTER TABLE seat_turn_results ADD COLUMN reporter_sequence INTEGER NOT NULL DEFAULT 0;
    UPDATE seat_turn_results SET reporter_sequence = sequence;`,
};
