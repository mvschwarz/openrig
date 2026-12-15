// A create with `--return-route auto` under a conversation key reuses the address OpenRig first issued that conversation.
// The read that finds it visited queue rows in creation order; migration 216's partial index lists only the rows that hold
// an issued address, so it covers those alone. These cells pin the plan and the answers.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { queueRoutes } from "../src/routes/queue.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const SEAT = "lead@team";
const LOCAL = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
type Reply = { returnRoute?: string; qitemId: string };

describe("an auto create finds its conversation's issued address among the issued rows only", () => {
  let db: Database.Database;
  let app: Hono;

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    const bus = new EventBus(db);
    const repo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-team', 'team')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('node-op', 'rig-team', 'lead', 'codex', '/tmp')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('sess-op', 'node-op', ?, 'running', '2026-12-02 18:00:00')").run(SEAT);
    app = new Hono();
    app.use("*", async (c, next) => {
      c.set("queueRepo" as never, repo as never); c.set("eventBus" as never, bus as never);
      await next();
    });
    app.route("/api/queue", queueRoutes());
  });
  afterEach(() => db.close());

  const post = async (body: Record<string, unknown>, session?: string): Promise<Reply> => {
    const res = await app.request("/api/queue/create", { method: "POST", headers: { "content-type": "application/json", ...(session ? { "x-openrig-session": session } : {}) },
      body: JSON.stringify({ destinationSession: SEAT, body: "Goal: add word counts", summary: "the goal", nudge: false, ...body }) }, LOCAL);
    expect(res.status).toBeLessThan(300);
    return await res.json() as Reply;
  };
  const auto = (key: string) => post({ returnRoute: "auto", tags: [`conversation-key:${key}`] });

  it("plans through the partial index, in the read's order, with no walk of every queue row", async () => {
    const sql: string[] = [];
    const original = db.prepare;
    (db as unknown as { prepare: (s: string) => unknown }).prepare = (s: string) => { sql.push(s); return original.call(db, s); };
    try { await auto("one"); } finally { (db as unknown as { prepare: typeof original }).prepare = original; }
    const statement = sql.find((s) => s.includes("return_route_basis IN ('issued', 'issued-actor')") && s.includes("json_each"));
    expect(statement).toBeDefined();
    const details = (db.prepare(`EXPLAIN QUERY PLAN ${statement}`).all("conversation-key:one") as Array<{ detail: string }>).map((row) => row.detail);
    expect(details.join(" | ")).toContain("idx_queue_items_issued_route");
    expect(details.join(" | ")).not.toContain("idx_queue_items_created");
    expect(details.join(" | ")).not.toContain("ORDER BY");
  });

  it("a conversation keeps the first address it was issued, and another conversation gets its own", async () => {
    await post({}, SEAT);
    const first = await auto("one");
    const other = await auto("two");
    await post({}, SEAT);
    // Rows with no issued address, and another conversation's, sit between the first handover and this one.
    const again = await auto("one");
    expect(again.returnRoute).toBe(first.returnRoute);
    expect(other.returnRoute).not.toBe(first.returnRoute);
    expect((await auto("two")).returnRoute).toBe(other.returnRoute);
    expect((await post({ returnRoute: "auto" })).returnRoute).not.toBe(first.returnRoute);
  });

  it("the earliest issued row decides, by creation time", async () => {
    const early = await auto("one");
    const late = await post({ returnRoute: "auto" });
    // A second address recorded for the same conversation, created later: the earlier one still answers.
    db.prepare("UPDATE queue_items SET tags = ?, ts_created = '2999-01-01T00:00:00.000Z' WHERE qitem_id = ?").run(JSON.stringify(["conversation-key:one"]), late.qitemId);
    expect((await auto("one")).returnRoute).toBe(early.returnRoute);
    // Made the earlier of the two, it answers instead.
    db.prepare("UPDATE queue_items SET ts_created = '2000-01-01T00:00:00.000Z' WHERE qitem_id = ?").run(late.qitemId);
    expect((await auto("one")).returnRoute).toBe(late.returnRoute);
  });
});
