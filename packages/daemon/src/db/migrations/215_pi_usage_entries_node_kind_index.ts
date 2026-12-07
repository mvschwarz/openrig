import type { Migration } from "../migrate.js";

/** Issue #4219 — the Pi reading of a seat's compactions asks, on every evaluation, whether the node has any usage rows and
 *  for its own compaction entries; only the seat-and-session index exists, so both scanned the whole table. One index on
 *  (node_id, kind) serves both: the first by its node_id prefix, the second by node_id and kind. Needs pi_usage_entries
 *  (migration 107), which every shipped database has. */
export const piUsageEntriesNodeKindIndexSchema: Migration = {
  name: "215_pi_usage_entries_node_kind_index.sql",
  sql: `
    CREATE INDEX IF NOT EXISTS idx_pi_usage_entries_node_kind ON pi_usage_entries(node_id, kind);
  `,
};
