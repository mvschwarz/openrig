import type { Migration } from "../migrate.js";

/** #5069: turning keep_alive on by command counts from the seat's next launch. The column holds the seat's latest session
 *  at that moment; while that session is still the latest, keep_alive leaves the seat alone. NULL holds nothing back. */
export const nodeKeepAliveHeldSessionSchema: Migration = {
  name: "245_node_keep_alive_held_session.sql",
  sql: `ALTER TABLE nodes ADD COLUMN keep_alive_held_session_id TEXT;`,
};
