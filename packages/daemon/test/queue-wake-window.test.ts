import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import type { ActivityValue } from "../src/domain/activity-taxonomy.js";
import { EventBus } from "../src/domain/event-bus.js";
import { InboxHandler } from "../src/domain/inbox-handler.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { queueRoutes } from "../src/routes/queue.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

// #4490: a seat's optional wake window. Off is today's delivery: one wake per queue row, as it arrives. On, the first
// routine queue wake to a seat observed idle waits a fixed window, and the routine rows that arrive in it share that one
// wake. The rows are written at once; only the wake waits, and it goes through the existing queue delivery.

const SEAT = "writer@demo";
const OTHER = "reviewer@demo";
const PERSON = "human-test@external";
const people = { ok: true as const, entities: [{ entityId: "human-test", class: "human" as const, displayName: "Test person",
  address: PERSON, connectorBindings: [], prefs: { deliveryClass: "A" as const } }] };

type Reply = Record<string, unknown>;

describe("a seat's queue wake window", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let reply: Reply;
  let sends: Array<{ session: string; text: string; outboxIds: string[] }>;
  let outbox: OutboxHandler;
  let activity: ActivityValue | null;
  let waitingOnInput: number;

  const build = () => {
    const r = new QueueRepository(db, new EventBus(db), {
      loadHumanRegistry: () => people,
      transport: {
        send: async (session: string, text: string, opts?: { committedOutboxIds?: string[] }) => {
          sends.push({ session, text, outboxIds: [...(opts?.committedOutboxIds ?? [])] });
          return reply as never;
        },
      },
    });
    outbox = new OutboxHandler(db);
    r.attachOutbox(outbox);
    r.attachActivityReader(() => activity === null ? null
      : { activity, needsInput: { count: waitingOnInput, reason: waitingOnInput ? "permission prompt" : null }, decidedBy: null });
    return r;
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    db = createAllMigrationsTestDb();
    const rigs = new RigRepository(db);
    const rig = rigs.createRig("demo");
    const registry = new SessionRegistry(db);
    for (const member of ["writer", "reviewer"]) {
      const node = rigs.addNode(rig.id, member, { runtime: "claude-code" });
      registry.updateStatus(registry.registerSession(node.id, `${member}@demo`).id, "running");
      registry.updateBinding(node.id, { tmuxSession: `${member}@demo`, tmuxPane: member === "writer" ? "%1" : "%2" });
    }
    reply = { ok: true, verified: true };
    sends = [];
    activity = "idle-at-prompt";
    waitingOnInput = 0;
    repo = build();
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    db.close();
  });

  /** Opt the seat in, as `rig seat set-wake-window` records it. */
  const windowSeconds = (seconds: number, seat = SEAT) => {
    db.prepare(`INSERT INTO seat_wake_window (node_id, window_ms, actor, reason, changed_at)
      SELECT n.id, ?, 'human@demo', 'bursts', '2026-12-06T00:00:00.000Z' FROM nodes n WHERE n.logical_id = ?`)
      .run(seconds * 1000, seat.split("@")[0]);
  };
  /** Let the post-commit wake work (microtasks, the transport's promise) run, without moving the clock. */
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };
  const advance = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await settle(); };
  const row = async (summary: string, extra: Record<string, unknown> = {}) => {
    // As the queue create route records an agent's own row: with the internal mark that lets its wake share a window.
    const created = await repo.create({ sourceSession: "pm@demo", destinationSession: SEAT, body: summary, summary, wakeWindow: true, ...extra });
    await settle();
    return created.qitemId;
  };
  const wakeOf = (qitemId: string) => db.prepare("SELECT delivery_state AS state, tags FROM outbox_entries WHERE outbox_id = ?")
    .get(`wake-intent-${qitemId}`) as { state: string; tags: string | null };

  it("off (the default): each routine row is woken as it arrives, as today", async () => {
    const a = await row("a");
    const b = await row("b");
    await advance(1000);
    const c = await row("c");
    expect(sends.map((s) => s.outboxIds)).toEqual([[`wake-intent-${a}`], [`wake-intent-${b}`], [`wake-intent-${c}`]]);
    for (const id of [a, b, c]) expect(repo.getById(id)!.lastNudgeResult).toBe("verified");
  });

  it("control: a seat that isn't observed idle is woken at once, as today", async () => {
    windowSeconds(3);
    activity = "working";
    const a = await row("a");
    activity = null; // unreadable activity is not idle either
    const b = await row("b");
    expect(sends.map((s) => s.outboxIds)).toEqual([[`wake-intent-${a}`], [`wake-intent-${b}`]]);
  });

  it("control: a seat idle at its prompt but waiting on input (a permission prompt) is woken at once", async () => {
    windowSeconds(3);
    waitingOnInput = 1;
    const a = await row("a");
    expect(sends.map((s) => s.outboxIds)).toEqual([[`wake-intent-${a}`]]);
    waitingOnInput = 0;
    const b = await row("b");
    expect(sends).toHaveLength(1);
    await advance(3000);
    expect(sends.at(-1)!.outboxIds).toEqual([`wake-intent-${b}`]);
  });

  it("only an agent's own row through the queue routes waits: an internal create or handoff, unmarked, is woken at once", async () => {
    windowSeconds(3);
    const a = await row("a");
    // Unmarked, as OpenRig's own producers create and hand on rows (a runner's permission answer handed to its decider,
    // a reroute, a sweep): woken at once, outside the open window.
    const internal = await repo.create({ sourceSession: "pm@demo", destinationSession: SEAT, body: "internal", summary: "internal" });
    await settle();
    const parent = await repo.create({ sourceSession: "pm@demo", destinationSession: OTHER, body: "review", summary: "review" });
    await settle();
    const handed = repo.handoff({ qitemId: parent.qitemId, fromSession: OTHER, toSession: SEAT, body: "decide", summary: "decide" });
    const created = (await handed).created.qitemId;
    await settle();
    expect(sends.map((s) => s.outboxIds)).toEqual([[`wake-intent-${internal.qitemId}`], [`wake-intent-${parent.qitemId}`], [`wake-intent-${created}`]]);
    await advance(3000);
    expect(sends.at(-1)!.outboxIds).toEqual([`wake-intent-${a}`]);
  });

  it("a person's answer to the seat's ask wakes it at once, outside the open window", async () => {
    windowSeconds(3);
    const ask = await repo.create({ sourceSession: SEAT, destinationSession: PERSON, body: "Ship it?", summary: "Ship it?",
      humanIntent: "decision", nudge: false });
    const a = await row("a");
    const answer = await repo.createHumanAnswer({ sourceSession: PERSON, destinationSession: SEAT, body: "Yes", summary: "Yes",
      inboundReplyTo: ask.qitemId, wakeWindow: true });
    await settle();
    expect(sends.map((s) => s.outboxIds)).toEqual([[`wake-intent-${answer.qitemId}`]]);
    await advance(3000);
    expect(sends.at(-1)!.outboxIds).toEqual([`wake-intent-${a}`]);
  });

  it("through the routes: rows agents create, hand off, and hand off and complete for the seat share its one wake", async () => {
    windowSeconds(3);
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("db" as never, db as never);
      c.set("eventBus" as never, new EventBus(db) as never);
      c.set("queueRepo" as never, repo as never);
      c.set("inboxHandler" as never, new InboxHandler(db, new EventBus(db), repo) as never);
      c.set("outboxHandler" as never, outbox as never);
      await next();
    });
    app.route("/api/queue", queueRoutes());
    const post = async (path: string, from: string, body: Record<string, unknown>) => {
      const res = await app.request(`/api/queue/${path}`, { method: "POST", body: JSON.stringify(body),
        headers: { "content-type": "application/json", "X-OpenRig-Session": from } });
      expect(res.status, await res.clone().text()).toBeLessThan(300);
      return res.json() as Promise<Record<string, any>>;
    };
    const review = { sourceSession: "pm@demo", destinationSession: OTHER, body: "review", summary: "review" };
    const first = await post("create", "pm@demo", review);
    const second = await post("create", "pm@demo", review);
    await settle();
    expect(sends).toHaveLength(2); // the other seat has no window
    const a = await post("create", "pm@demo", { sourceSession: "pm@demo", destinationSession: SEAT, body: "a", summary: "a" });
    const handed = await post(`${first.qitemId}/handoff`, OTHER, { toSession: SEAT, body: "fix", summary: "fix" });
    const done = await post(`${second.qitemId}/handoff-and-complete`, OTHER, { toSession: SEAT, body: "ship", summary: "ship", resolution: "reviewed" });
    await settle();
    expect(sends).toHaveLength(2);
    await advance(3000);
    expect(sends).toHaveLength(3);
    expect(sends.at(-1)!.outboxIds).toEqual([`wake-intent-${a.qitemId}`, `wake-intent-${handed.created.qitemId}`, `wake-intent-${done.created.qitemId}`]);
  });

  it("on: rows at 0 s, 2 s and 2.9 s share one wake at 3 s; none of them extends the window", async () => {
    windowSeconds(3);
    const a = await row("a");
    await advance(2000);
    const b = await row("b");
    await advance(900);
    const c = await row("c");
    // Recorded at once, every one; only the wake waits.
    for (const id of [a, b, c]) expect(repo.getById(id)).toMatchObject({ state: "pending", lastNudgeResult: null });
    expect(sends).toEqual([]);
    await advance(99);
    expect(sends).toEqual([]);
    await advance(1);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.outboxIds).toEqual([`wake-intent-${a}`, `wake-intent-${b}`, `wake-intent-${c}`]);
    for (const id of [a, b, c]) expect(sends[0]!.text).toContain(`Queue handoff: ${id}`);
    for (const id of [a, b, c]) {
      expect(repo.getById(id)!.lastNudgeResult).toBe("verified");
      expect(wakeOf(id).state).toBe("delivered");
    }
  });

  it("on: a row after the window closed starts the next window, and a handoff joins one like a create", async () => {
    windowSeconds(3);
    const a = await row("a");
    await advance(3000);
    const parent = await repo.create({ sourceSession: "pm@demo", destinationSession: OTHER, body: "review", summary: "review" });
    await settle();
    const b = await row("b");
    const handed = await repo.handoff({ qitemId: parent.qitemId, fromSession: OTHER, toSession: SEAT, body: "fix", summary: "fix", wakeWindow: true });
    await settle();
    expect(sends.map((s) => s.outboxIds)).toEqual([[`wake-intent-${a}`], [`wake-intent-${parent.qitemId}`]]);
    await advance(3000);
    expect(sends.at(-1)!.outboxIds).toEqual([`wake-intent-${b}`, `wake-intent-${handed.created.qitemId}`]);
  });

  it.each(["urgent", "critical"] as const)("an %s row skips only the added wait: it is woken at once, alone, and the window keeps its rows and close time", async (priority) => {
    windowSeconds(3);
    const a = await row("a");
    await advance(1000);
    const u = await row("u", { priority });
    expect(sends.map((s) => s.outboxIds)).toEqual([[`wake-intent-${u}`]]);
    expect(repo.getById(u)!.lastNudgeResult).toBe("verified");
    const b = await row("b");
    await advance(1999);
    expect(sends).toHaveLength(1);
    await advance(1);
    expect(sends.map((s) => s.outboxIds)).toEqual([[`wake-intent-${u}`], [`wake-intent-${a}`, `wake-intent-${b}`]]);
  });

  it("before sending, rows claimed, closed or moved during the window are left out of the wake", async () => {
    windowSeconds(3);
    const kept = await row("kept");
    const claimed = await row("claimed");
    const closed = await row("closed");
    const moved = await row("moved");
    repo.claim({ qitemId: claimed, destinationSession: SEAT });
    repo.update({ qitemId: closed, actorSession: "pm@demo", state: "canceled" });
    const handed = await repo.handoff({ qitemId: moved, fromSession: SEAT, toSession: OTHER, body: "yours", summary: "yours", wakeWindow: true });
    await settle();
    expect(sends.map((s) => s.outboxIds)).toEqual([[`wake-intent-${handed.created.qitemId}`]]); // the other seat has no window
    await advance(3000);
    expect(sends.at(-1)!.outboxIds).toEqual([`wake-intent-${kept}`]);
    expect(sends.at(-1)!.text).not.toMatch(new RegExp(`${claimed}|${closed}|${moved}`));
    for (const id of [claimed, closed, moved]) {
      expect(wakeOf(id).state).toBe("failed");
      expect(JSON.parse(wakeOf(id).tags ?? "[]")).toContain("queue:wake-superseded");
    }
  });

  it.each([
    [{ ok: true, verified: false }, "delivered-ack-pending", "indeterminate"],
    [{ ok: false, sent: true, inputPhase: "attempted", reason: "delivery_indeterminate" }, "indeterminate:delivery_indeterminate", "indeterminate"],
    [{ ok: false, sent: false, inputPhase: "not_reached", error: "target_needs_input" }, "failed:target_needs_input", "failed"],
  ] as const)("an uncertain or failed shared wake isn't counted as delivered on any of its rows (%j)", async (result, word, state) => {
    windowSeconds(3);
    reply = result as Reply;
    const a = await row("a");
    const b = await row("b");
    await advance(3000);
    expect(sends).toHaveLength(1);
    for (const id of [a, b]) {
      expect(repo.getById(id)!.lastNudgeResult).toBe(word);
      expect(wakeOf(id).state).toBe(state);
    }
  });

  it.each([
    [{ ok: true, outcome: "retained", reason: "target_has_draft" }, "retained:draft_aware"],
    [{ ok: true, outcome: "retained", reason: "typing_guard_enabled" }, "retained:typing_guard"],
    [{ ok: true, outcome: "bridged", sent: false, verified: false, inputPhase: "not_reached" }, "bridged:queued"],
  ] as const)("the shared wake keeps the guards' and the hook bridge's outcome on every row (%j)", async (result, word) => {
    windowSeconds(3);
    reply = result as Reply;
    const a = await row("a");
    const b = await row("b");
    await advance(3000);
    expect(sends).toHaveLength(1);
    for (const id of [a, b]) {
      expect(repo.getById(id)!.lastNudgeResult).toBe(word);
      expect(wakeOf(id).state).not.toBe("delivered");
    }
  });

  it("OpenRig's own rows are woken at once, outside the window", async () => {
    windowSeconds(3);
    const a = await row("a");
    const notice = await row("notice", { wakeTrigger: "openrig" });
    expect(sends.map((s) => s.outboxIds)).toEqual([[`wake-intent-${notice}`]]);
    await advance(3000);
    expect(sends.at(-1)!.outboxIds).toEqual([`wake-intent-${a}`]);
  });

  it("a daemon that stops with a window open loses no wake: the next start's recovery wakes its rows", async () => {
    windowSeconds(3);
    const a = await row("a");
    const b = await row("b");
    expect(sends).toEqual([]);
    // The daemon stops before the window closes; a new process starts on the same database.
    vi.clearAllTimers();
    const restarted = build();
    restarted.reconcileAbandonedWakeIntents();
    await restarted.drainPendingWakeIntents();
    expect(sends.flatMap((s) => s.outboxIds).sort()).toEqual([`wake-intent-${a}`, `wake-intent-${b}`].sort());
    for (const id of [a, b]) expect(restarted.getById(id)!.lastNudgeResult).toBe("verified");
  });
});
