import type { Migration } from "../migrate.js";

/** What a seat's agent is for, in one person-facing line: the resolved agent spec's `summary`, else the selected
 *  profile's, kept beside the resolved spec's name, version and hash. NULL = neither declared one, or a node from before
 *  this column. */
export const nodeAgentSummarySchema: Migration = {
  name: "228_node_agent_summary.sql",
  sql: "ALTER TABLE nodes ADD COLUMN agent_summary TEXT;",
};
