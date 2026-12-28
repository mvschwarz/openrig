import type Database from "better-sqlite3";

/** One hour's count of one tool's calls under one profile, ending one way ("" when it worked). */
export type McpToolCallCount = { hour: string; tool: string; profile: string; code: string; calls: number };

/** How long hourly counts are kept, and the most rows one read returns. */
export const MCP_TOOL_CALL_RETENTION_DAYS = 90;
export const MCP_TOOL_CALL_READ_LIMIT = 5000;

const TOOL = /^[a-z][a-z0-9_]{0,63}$/;
const PROFILE = /^[a-z][a-z0-9_-]{0,31}$/;
const CODE = /^[a-z0-9_.-]{0,64}$/;

/** The hour a moment falls in, as the hub writes it: YYYY-MM-DDTHH (UTC). */
export function toolCallHour(at: Date): string {
  return at.toISOString().slice(0, 13);
}

/** Local per-tool counts for rig mcp serve: one upsert per call, pruned past the retention as hours turn over. Shapes are
 *  checked so a malformed report can't grow the table with arbitrary text; nothing identifying is accepted. */
export class McpToolCallStore {
  private prunedHour: string | null = null;
  constructor(private readonly db: Database.Database, private readonly now: () => Date = () => new Date()) {}

  /** Counts one call. False, with nothing written, when a field isn't the shape a tool name, profile or code takes. */
  record(input: { tool: unknown; profile: unknown; code: unknown }): boolean {
    const { tool, profile, code } = input;
    if (typeof tool !== "string" || !TOOL.test(tool) || typeof profile !== "string" || !PROFILE.test(profile)
      || typeof code !== "string" || !CODE.test(code)) return false;
    const at = this.now();
    const hour = toolCallHour(at);
    this.db.prepare(`INSERT INTO mcp_tool_calls (hour, tool, profile, code, calls) VALUES (?, ?, ?, ?, 1)
      ON CONFLICT (hour, tool, profile, code) DO UPDATE SET calls = calls + 1`).run(hour, tool, profile, code);
    if (this.prunedHour !== hour) {
      this.prunedHour = hour;
      const cutoff = toolCallHour(new Date(at.getTime() - MCP_TOOL_CALL_RETENTION_DAYS * 86_400_000));
      this.db.prepare("DELETE FROM mcp_tool_calls WHERE hour < ?").run(cutoff);
    }
    return true;
  }

  /** The kept counts from `sinceHour` on (all kept, without it), newest hour first, at most MCP_TOOL_CALL_READ_LIMIT rows. */
  list(sinceHour?: string): { counts: McpToolCallCount[]; truncated: boolean } {
    const rows = this.db.prepare(`SELECT hour, tool, profile, code, calls FROM mcp_tool_calls WHERE hour >= ?
      ORDER BY hour DESC, tool, profile, code LIMIT ?`).all(sinceHour ?? "", MCP_TOOL_CALL_READ_LIMIT + 1) as McpToolCallCount[];
    return { counts: rows.slice(0, MCP_TOOL_CALL_READ_LIMIT), truncated: rows.length > MCP_TOOL_CALL_READ_LIMIT };
  }
}
