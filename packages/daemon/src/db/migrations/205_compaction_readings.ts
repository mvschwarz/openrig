import type { Migration } from "../migrate.js";

// Issue #4219, PR 1: the readings an observed compaction would otherwise lose. The compactions themselves are not stored
// here: a Claude compaction is an accepted SessionStart(compact) `agent.activity` event (not pruned: queue-retention keeps
// agent activity), a Pi compaction is a usage-bearing `compaction` row in pi_usage_entries. What neither keeps is the
// context size around it, so one row per compaction holds that, keyed to the event's `seq` (Claude) or to the Pi session
// and entry (own columns, so a lookup never matches a similar id). `observed_at` and `generation` are copied from the
// source record only to pair a later sample with its own compaction without re-reading events on every sample.
// A reading is NULL when unknown (never 0); each of before, after and window is unknown on its own.
// Rows are small, one per compaction, kept indefinitely (nothing prunes them) and removed with their node.
// Additive: a new table and three indexes; nothing existing changes.
export const compactionReadingsSchema: Migration = {
  name: "205_compaction_readings.sql",
  sql: `
    CREATE TABLE IF NOT EXISTS compaction_readings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
      source TEXT NOT NULL CHECK (source IN ('claude_session_start_compact', 'pi_compaction_entry')),
      event_seq INTEGER,
      pi_session_id TEXT,
      pi_entry_id TEXT,
      generation TEXT,
      observed_at TEXT NOT NULL,
      tokens_before INTEGER,
      window_tokens INTEGER,
      tokens_after INTEGER,
      after_at TEXT,
      after_basis TEXT,
      completed INTEGER,
      recorded_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_compaction_readings_event
      ON compaction_readings(node_id, event_seq) WHERE event_seq IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_compaction_readings_pi
      ON compaction_readings(pi_session_id, pi_entry_id) WHERE pi_session_id IS NOT NULL;
    -- The pairing lookups (a sample's compaction, a report's previous and duplicate) go by node, source and time; the
    -- two unique indexes above are partial and do not serve them.
    CREATE INDEX IF NOT EXISTS idx_compaction_readings_node_observed
      ON compaction_readings(node_id, source, observed_at);
  `,
};
