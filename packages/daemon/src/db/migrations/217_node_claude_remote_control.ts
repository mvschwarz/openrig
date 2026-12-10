import type { Migration } from "../migrate.js";

/** #3871: a Claude seat's spec `claude_remote_control` (1 = on, 0 = off); NULL = not set, so the launch sends nothing. */
export const nodeClaudeRemoteControlSchema: Migration = {
  name: "217_node_claude_remote_control.sql",
  sql: "ALTER TABLE nodes ADD COLUMN claude_remote_control INTEGER CHECK (claude_remote_control IN (0, 1));",
};
