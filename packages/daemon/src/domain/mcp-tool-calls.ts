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

/** Local per-tool counts for rig mcp serve, best-effort and never waiting: a call's count is added in memory and written
 *  on the next tick, with SQLite's busy timeout at zero for that one write (better-sqlite3 runs it synchronously, so no other
 *  statement on this connection sees the change), as the seat recap store's reservation does. While another writer holds the
 *  database, the counts stay in memory and the write is tried again a second later, so a count never makes the serving loop
 *  wait. At most MCP_TOOL_CALL_PENDING_LIMIT distinct counts wait; past that, a new kind of call isn't counted until they're
 *  written. Pruned past the retention as hours turn over. Shapes are checked so a malformed report can't grow the table with
 *  arbitrary text; nothing identifying is accepted. */
export const MCP_TOOL_CALL_PENDING_LIMIT = 1000;
/** Failed writes in a row (for a reason other than a busy database) after which the waiting counts are dropped. */
export const MCP_TOOL_CALL_FAILED_WRITES = 3;
export class McpToolCallStore {
  private prunedHour: string | null = null;
  private readonly pending = new Map<string, McpToolCallCount>();
  private scheduled: ReturnType<typeof setTimeout> | null = null;
  /** Writes that failed for a reason other than a busy database, since the last one that worked. */
  private failures = 0;
  private readonly logged = new Set<string>();
  constructor(private readonly db: Database.Database, private readonly now: () => Date = () => new Date(),
    private readonly retryMs = 1000) {}

  /** Counts one call. False, with nothing counted, when a field isn't the shape a tool name, profile or code takes. */
  record(input: { tool: unknown; profile: unknown; code: unknown }): boolean {
    const { tool, profile, code } = input;
    if (typeof tool !== "string" || !TOOL.test(tool) || typeof profile !== "string" || !PROFILE.test(profile)
      || typeof code !== "string" || !CODE.test(code)) return false;
    const hour = toolCallHour(this.now());
    const key = `${hour}\n${tool}\n${profile}\n${code}`;
    const held = this.pending.get(key);
    if (held) held.calls++;
    else if (this.pending.size < MCP_TOOL_CALL_PENDING_LIMIT) this.pending.set(key, { hour, tool, profile, code, calls: 1 });
    this.schedule(0);
    return true;
  }

  private schedule(ms: number): void {
    if (this.scheduled) return;
    this.scheduled = setTimeout(() => { this.scheduled = null; this.flushFromTimer(); }, ms);
    this.scheduled.unref?.();
  }

  /** The timer's write: a count is telemetry, so no failure may leave the timer (nothing catches it there, and the daemon would
   *  end). A busy database is tried again (flush schedules it); any other failure is logged once per kind and tried again,
   *  and after MCP_TOOL_CALL_FAILED_WRITES of them in a row the waiting counts are dropped, saying so. */
  private flushFromTimer(): void {
    try {
      if (this.flush()) this.failures = 0;
    } catch (error) {
      this.failures++;
      const why = error instanceof Error ? error.message : String(error);
      if (!this.logged.has(why)) { this.logged.add(why); console.error(`[mcp-tool-calls] couldn't write MCP tool call counts: ${why}`); }
      if (this.failures >= MCP_TOOL_CALL_FAILED_WRITES) {
        console.error(`[mcp-tool-calls] dropped ${this.pending.size} waiting MCP tool call count(s) after ${this.failures} failed writes; new calls are counted again from now`);
        this.pending.clear();
        this.failures = 0;
      } else this.schedule(this.retryMs);
    }
  }

  /** Writes the waiting counts if the database is free now; true when nothing is left waiting. Never waits on a lock. A
   *  failure other than a busy database is thrown to the caller (the timer's path catches it; a read's caller gets it). */
  flush(): boolean {
    if (this.pending.size === 0) return true;
    if (this.db.inTransaction) { this.schedule(this.retryMs); return false; }
    const prior = this.db.pragma("busy_timeout", { simple: true }) as number;
    this.db.pragma("busy_timeout = 0");
    try {
      const rows = [...this.pending.values()];
      const upsert = this.db.prepare(`INSERT INTO mcp_tool_calls (hour, tool, profile, code, calls) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (hour, tool, profile, code) DO UPDATE SET calls = calls + excluded.calls`);
      const hour = toolCallHour(this.now());
      this.db.transaction(() => {
        for (const r of rows) upsert.run(r.hour, r.tool, r.profile, r.code, r.calls);
        if (this.prunedHour !== hour) {
          const cutoff = toolCallHour(new Date(this.now().getTime() - MCP_TOOL_CALL_RETENTION_DAYS * 86_400_000));
          this.db.prepare("DELETE FROM mcp_tool_calls WHERE hour < ?").run(cutoff);
        }
      })();
      this.prunedHour = hour;
      this.pending.clear();
      return true;
    } catch (error) {
      // Another writer has the database: the counts wait in memory for a later try. Anything else is a real fault.
      if (!(error instanceof Error && "code" in error && String((error as { code: unknown }).code).startsWith("SQLITE_BUSY"))) throw error;
      this.schedule(this.retryMs);
      return false;
    } finally {
      this.db.pragma(`busy_timeout = ${prior}`);
    }
  }

  /** The kept counts from `sinceHour` on (all kept, without it), newest hour first, at most MCP_TOOL_CALL_READ_LIMIT rows.
   *  Counts that couldn't be written yet (the database was busy) aren't in it until they are. */
  list(sinceHour?: string): { counts: McpToolCallCount[]; truncated: boolean } {
    // Counts still waiting are written first when the database is free; a read never waits for that either.
    this.flush();
    // Never older than the retention, whether or not a write has pruned yet: the later of the asked hour and the cutoff.
    const cutoff = toolCallHour(new Date(this.now().getTime() - MCP_TOOL_CALL_RETENTION_DAYS * 86_400_000));
    const from = sinceHour !== undefined && sinceHour > cutoff ? sinceHour : cutoff;
    const rows = this.db.prepare(`SELECT hour, tool, profile, code, calls FROM mcp_tool_calls WHERE hour >= ?
      ORDER BY hour DESC, tool, profile, code LIMIT ?`).all(from, MCP_TOOL_CALL_READ_LIMIT + 1) as McpToolCallCount[];
    return { counts: rows.slice(0, MCP_TOOL_CALL_READ_LIMIT), truncated: rows.length > MCP_TOOL_CALL_READ_LIMIT };
  }
}
