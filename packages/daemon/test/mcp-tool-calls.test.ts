// Local per-tool MCP counts: one row per hour, tool, profile and outcome, with only a count; the shape the network hub's
// tool_calls uses, with profile for its place. Malformed reports write nothing, and old hours are pruned.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { MCP_TOOL_CALL_READ_LIMIT, McpToolCallStore, toolCallHour } from "../src/domain/mcp-tool-calls.js";
import { mcpToolCallRoutes } from "../src/routes/mcp-tool-calls.js";
import Sqlite from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mcpToolCallsSchema } from "../src/db/migrations/241_mcp_tool_calls.js";

describe("MCP tool call counts", () => {
  let db: Database.Database;
  let now: Date;
  beforeEach(() => { db = cloneAllMigrationsTestDb(); now = new Date("2026-12-28T11:20:00Z"); });
  afterEach(() => db.close());

  it("counts calls per hour, tool, profile and outcome", () => {
    const store = new McpToolCallStore(db, () => now);
    for (let i = 0; i < 3; i++) expect(store.record({ tool: "rig_queue_create", profile: "lean", code: "" })).toBe(true);
    store.record({ tool: "rig_queue_create", profile: "lean", code: "actor_required" });
    now = new Date("2026-12-28T12:05:00Z");
    store.record({ tool: "rig_queue_create", profile: "lean", code: "" });
    expect(store.list().counts).toEqual([
      { hour: "2026-12-28T12", tool: "rig_queue_create", profile: "lean", code: "", calls: 1 },
      { hour: "2026-12-28T11", tool: "rig_queue_create", profile: "lean", code: "", calls: 3 },
      { hour: "2026-12-28T11", tool: "rig_queue_create", profile: "lean", code: "actor_required", calls: 1 },
    ]);
    expect(store.list("2026-12-28T12").counts).toHaveLength(1);
    expect(Object.keys(db.prepare("SELECT * FROM mcp_tool_calls LIMIT 1").get() as object).sort()).toEqual(["calls", "code", "hour", "profile", "tool"]);
  });

  it("writes nothing for a report that isn't a tool name, profile and code", () => {
    const store = new McpToolCallStore(db, () => now);
    for (const bad of [{ tool: "rig_x", profile: "full" }, { tool: "Bad Tool", profile: "full", code: "" }, { tool: "rig_x", profile: "full", code: "a code with spaces" },
      { tool: "rig_x", profile: "x".repeat(40), code: "" }, { tool: 3, profile: "full", code: "" }]) {
      expect(store.record(bad as never), JSON.stringify(bad)).toBe(false);
    }
    expect(store.list().counts).toEqual([]);
  });

  it("prunes hours past the retention as a new hour starts, and bounds a read", () => {
    const store = new McpToolCallStore(db, () => now);
    db.prepare("INSERT INTO mcp_tool_calls VALUES (?, 'rig_old', 'full', '', 7)").run(toolCallHour(new Date("2026-09-01T00:00:00Z")));
    db.prepare("INSERT INTO mcp_tool_calls VALUES (?, 'rig_kept', 'full', '', 2)").run(toolCallHour(new Date("2026-11-01T00:00:00Z")));
    store.record({ tool: "rig_status", profile: "full", code: "" });
    expect(store.list().counts.map((row) => row.tool).sort()).toEqual(["rig_kept", "rig_status"]);
    const insert = db.prepare("INSERT INTO mcp_tool_calls VALUES ('2026-12-01T00', ?, 'full', '', 1)");
    for (let i = 0; i <= MCP_TOOL_CALL_READ_LIMIT; i++) insert.run(`rig_t${i}`);
    const read = store.list();
    expect(read.counts).toHaveLength(MCP_TOOL_CALL_READ_LIMIT);
    expect(read.truncated).toBe(true);
  });

  it("POST counts one call (204) or refuses a malformed one (400); GET reads, with an hour to start from", async () => {
    const app = mcpToolCallRoutes({ db: () => db, now: () => now });
    const post = (body: unknown) => app.request("/", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    expect((await post({ tool: "rig_send", profile: "http", code: "" })).status).toBe(204);
    expect((await post({ tool: "rig_send", profile: "http" })).status).toBe(400);
    expect((await app.request("/", { method: "POST", body: "not json" })).status).toBe(400);
    const read = await app.request("/?since=2026-12-28T11");
    expect(await read.json()).toEqual({ ok: true, truncated: false, counts: [{ hour: "2026-12-28T11", tool: "rig_send", profile: "http", code: "", calls: 1 }] });
    expect((await app.request("/?since=yesterday")).status).toBe(400);
  });

  // A count is best-effort and never waits: while another writer holds the database (as a long queue write does), the
  // production route still answers at once, well inside the connection's busy timeout, and the count isn't lost: it's
  // written once the writer lets go.
  it("while another writer holds the database, a count answers at once and is written after the writer lets go", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-counts-"));
    const file = path.join(dir, "openrig.sqlite");
    const daemonDb = new Sqlite(file, { timeout: 5000 });
    daemonDb.pragma("journal_mode = WAL");
    daemonDb.exec(mcpToolCallsSchema.sql);
    const other = new Sqlite(file, { timeout: 0 });
    try {
      const app = mcpToolCallRoutes({ db: () => daemonDb, now: () => now });
      other.exec("BEGIN IMMEDIATE");
      const started = performance.now();
      const res = await app.request("/", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tool: "rig_send", profile: "http", code: "" }) });
      await new Promise((resolve) => setTimeout(resolve, 20)); // the write's own tick, which finds the database held
      expect(res.status).toBe(204);
      expect(performance.now() - started, "never waits through the 5 s busy timeout").toBeLessThan(2500);
      expect(other.prepare("SELECT COUNT(*) AS n FROM mcp_tool_calls").get()).toEqual({ n: 0 });
      other.exec("COMMIT");
      const read = await app.request("/?since=2026-12-28T11");
      expect((await read.json()).counts).toEqual([{ hour: "2026-12-28T11", tool: "rig_send", profile: "http", code: "", calls: 1 }]);
    } finally { other.close(); daemonDb.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  // A count is telemetry: a write that fails for a reason other than a busy database (a full disk, a read-only file) never
  // leaves the timer, which nothing would catch. It's said once, tried again, and after a few failures the counts are dropped.
  it("a count write that fails for another reason is logged once from the timer, never thrown, and dropped after a few tries", async () => {
    const store = new McpToolCallStore(db, () => now, 5);
    const real = db.prepare.bind(db);
    const full = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      if (sql.startsWith("INSERT INTO mcp_tool_calls")) throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
      return real(sql);
    }) as never);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const uncaught: unknown[] = [];
    const onUncaught = (e: unknown) => { uncaught.push(e); };
    process.on("uncaughtException", onUncaught);
    try {
      expect(store.record({ tool: "rig_send", profile: "http", code: "" })).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(uncaught).toEqual([]);
      expect(err.mock.calls.filter((c) => String(c[0]).includes("database or disk is full"))).toHaveLength(1);
      expect(err.mock.calls.some((c) => String(c[0]).includes("dropped 1 waiting"))).toBe(true);
    } finally { process.off("uncaughtException", onUncaught); full.mockRestore(); err.mockRestore(); }
    // Writes work again: new calls are counted.
    store.record({ tool: "rig_send", profile: "http", code: "" });
    expect(store.list().counts).toEqual([{ hour: "2026-12-28T11", tool: "rig_send", profile: "http", code: "", calls: 1 }]);
  });

  // A read never returns a count older than the retention, even before a write has pruned it.
  it("a read never returns counts past the 90-day retention, with nothing waiting to write", () => {
    const store = new McpToolCallStore(db, () => now);
    db.prepare("INSERT INTO mcp_tool_calls VALUES ('2026-09-01T00', 'rig_old', 'full', '', 7)").run();
    db.prepare("INSERT INTO mcp_tool_calls VALUES ('2026-12-01T00', 'rig_kept', 'full', '', 2)").run();
    expect(store.list().counts.map((row) => row.tool)).toEqual(["rig_kept"]);
    expect(store.list("2026-08-01T00").counts.map((row) => row.tool)).toEqual(["rig_kept"]);
    expect(store.list("2026-12-02T00").counts).toEqual([]);
  });
});
