import type { Migration } from "../migrate.js";

export const turnResultsSchema: Migration = {
  name: "209_seat_turn_results.sql",
  sql: `CREATE TABLE seat_turn_results (
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    generation TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    source TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    marker TEXT NOT NULL,
    episode INTEGER,
    PRIMARY KEY (node_id, generation, sequence)
  ) WITHOUT ROWID;`,
};
