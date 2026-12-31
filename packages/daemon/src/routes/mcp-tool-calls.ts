import { Hono } from "hono";
import type Database from "better-sqlite3";
import { McpToolCallStore } from "../domain/mcp-tool-calls.js";

/** POST /api/mcp/tool-calls counts one MCP tool call ({ tool, profile, code }); GET reads the hourly counts, optionally
 *  ?since=YYYY-MM-DDTHH. Counts only, kept on this machine. */
export function mcpToolCallRoutes(deps: { db: () => Database.Database; now?: () => Date }): Hono {
  const app = new Hono();
  let store: McpToolCallStore | null = null;
  const counts = () => store ??= new McpToolCallStore(deps.db(), deps.now);
  app.post("/", async (c) => {
    let body: unknown;
    try { body = await c.req.json(); } catch { body = null; }
    const fields = body && typeof body === "object" ? body as Record<string, unknown> : {};
    if (!counts().record({ tool: fields.tool, profile: fields.profile, code: fields.code })) {
      return c.json({ ok: false, code: "invalid_tool_call", error: "A tool call is counted as { tool, profile, code }: a tool name, a profile name and a refusal code (\"\" when it worked)." }, 400);
    }
    return c.body(null, 204);
  });
  app.get("/", (c) => {
    const since = c.req.query("since");
    if (since !== undefined && !/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(since)) {
      return c.json({ ok: false, code: "invalid_since", error: "since is an hour, YYYY-MM-DDTHH (UTC)." }, 400);
    }
    return c.json({ ok: true, ...counts().list(since) });
  });
  return app;
}
