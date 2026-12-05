// The handover receipt's no-wake advice is for the person's conversation, so a create's reply says whether its creator is
// one: a conversation OpenRig issued an address, or one the daemon reads as a conversation. A seat that names a route isn't,
// and a create with no route says nothing about it.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { queueRoutes } from "../src/routes/queue.js";

const SEAT = "lead@team";
const LOCAL = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
type Reply = { returnRoute?: string; qitemId: string; sourceIsConversation?: boolean };

describe("a create's reply says whether its creator is the person's conversation", () => {
  let db: Database.Database;
  let app: Hono;

  beforeEach(() => {
    db = new Database(":memory:");
    migrate(db, ALL_MIGRATIONS);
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
    const res = await app.request("/api/queue/create", { method: "POST",
      headers: { "content-type": "application/json", ...(session ? { "x-openrig-session": session } : {}) }, body: JSON.stringify(body) }, LOCAL);
    expect(res.status).toBeLessThan(300);
    return await res.json() as Reply;
  };
  const task = (extra: Record<string, unknown>) => ({ destinationSession: SEAT, body: "Goal: add word counts", summary: "the goal", nudge: false, ...extra });

  it("the person's handover with auto is, and so is its next create naming its own address", async () => {
    const first = await post(task({ returnRoute: "auto" }));
    expect(first.sourceIsConversation).toBe(true);
    const again = await post(task({ returnRoute: first.returnRoute }), first.returnRoute);
    expect(again.returnRoute).toBe(first.returnRoute);
    expect(again.sourceIsConversation).toBe(true);
  });

  it("a seat naming the person's address, or its own, isn't", async () => {
    const { returnRoute: address } = await post(task({ returnRoute: "auto" }));
    const named = await post({ ...task({ returnRoute: address }), destinationSession: "dev-impl@team" }, SEAT);
    expect(named.returnRoute).toBe(address);
    expect(named.sourceIsConversation).toBe(false);
    const own = await post({ ...task({ returnRoute: "self" }), destinationSession: "dev-impl@team" }, SEAT);
    expect(own.returnRoute).toBe(SEAT);
    expect(own.sourceIsConversation).toBe(false);
  });

  it("a session that joined and named itself as its route is", async () => {
    const joined = await post(task({ returnRoute: "self" }), "front@home");
    expect(joined.returnRoute).toBe("front@home");
    expect(joined.sourceIsConversation).toBe(true);
  });

  it("a create with no route says nothing about it", async () => {
    const plain = await post({ ...task({}), destinationSession: "dev-impl@team" }, SEAT);
    expect(plain.returnRoute).toBeUndefined();
    expect(plain).not.toHaveProperty("sourceIsConversation");
  });
});
