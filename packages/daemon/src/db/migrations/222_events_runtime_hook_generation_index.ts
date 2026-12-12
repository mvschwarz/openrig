import type { Migration } from "../migrate.js";

/** occupantRuntimeHookRecorded() asks which generations a node's runtime hooks have reported. Read from the
 *  node/type/seq index, that walked the node's whole agent.activity history and parsed every payload: seconds of
 *  synchronous reads for a busy node on a large events table, on the typed-send path. Indexing the generation of each
 *  runtime-hook row lets it step from one distinct generation to the next with one index seek each. The partial
 *  WHERE is the query's own filter, so the index holds exactly the rows it reads. */
export const eventsRuntimeHookGenerationIndexSchema: Migration = {
  name: "222_events_runtime_hook_generation_index.sql",
  sql: `
    CREATE INDEX IF NOT EXISTS idx_events_runtime_hook_generation
      ON events(node_id, json_extract(payload, '$.activity.generation'))
      WHERE type = 'agent.activity' AND json_valid(payload)
        AND json_extract(payload, '$.activity.evidenceSource') = 'runtime_hook'
        AND json_type(payload, '$.activity.generation') = 'text';
  `,
};
