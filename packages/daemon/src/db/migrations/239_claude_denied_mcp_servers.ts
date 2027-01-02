import type { Migration } from "../migrate.js";

/** Saved denied MCP names and the names sent by the current occupant's last managed launch,
 *  with the saved list it left out when Claude's settings would have been too large. */
export const claudeDeniedMcpServersSchema: Migration = {
  name: "239_claude_denied_mcp_servers.sql",
  sql: `
    ALTER TABLE nodes ADD COLUMN claude_denied_mcp_servers_json TEXT;
    ALTER TABLE applied_launch_observations ADD COLUMN claude_denied_mcp_servers_json TEXT;
    ALTER TABLE applied_launch_observations ADD COLUMN claude_denied_mcp_not_applied_json TEXT;
  `,
};
