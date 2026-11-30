import type { Migration } from "../migrate.js";

// Issue #4219, PR 1: a durable record of OBSERVED compactions, per node and per occupant generation. A row is written
// only when the runtime itself reported a compaction (Claude: a SessionStart hook with source `compact`; Pi: a persisted
// `compaction` entry); a submitted /compact or a token drop never makes one. `tokens_before` / `tokens_after` are NULL
// when the runtime gave no reading (unknown, never 0); each of before, after and window is unknown on its own. The events table is not the record: its retention is opt-in.
// Additive: a new table and an index; nothing existing changes.
export const compactionObservationsSchema: Migration = {
  name: "205_compaction_observations.sql",
  sql: `
    CREATE TABLE IF NOT EXISTS compaction_observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id TEXT NOT NULL,
      occupant_generation TEXT,
      runtime TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('claude_session_start_compact', 'pi_compaction_entry')),
      source_key TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      tokens_before INTEGER,
      tokens_after INTEGER,
      window_tokens INTEGER,
      after_at TEXT,
      after_basis TEXT,
      recorded_at TEXT NOT NULL,
      UNIQUE (node_id, source_key)
    );
    CREATE INDEX IF NOT EXISTS idx_compaction_observations_node
      ON compaction_observations(node_id, occupant_generation, observed_at);
  `,
};
