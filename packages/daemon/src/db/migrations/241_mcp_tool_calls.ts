import type { Migration } from "../migrate.js";

/** How often each MCP tool was called, per hour, by the profile it was listed under and how the call ended: counts only,
 *  never arguments, bodies, callers or ids. The same shape as the network hub's tool_calls, with profile where the hub has
 *  place, so the two can be read side by side. `code` is "" for a call that worked, else its refusal code, or
 *  exception. Written by rig mcp serve through POST /api/mcp/tool-calls; kept locally and never sent anywhere. */
export const mcpToolCallsSchema: Migration = {
  name: "241_mcp_tool_calls.sql",
  sql: `
    CREATE TABLE IF NOT EXISTS mcp_tool_calls (
      hour TEXT NOT NULL,
      tool TEXT NOT NULL,
      profile TEXT NOT NULL,
      code TEXT NOT NULL,
      calls INTEGER NOT NULL,
      PRIMARY KEY (hour, tool, profile, code)
    );
  `,
};
