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
import type { GuardTarget } from "../src/domain/seat-delivery-guard.js";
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
  // The seat's live recipient (node, session, occupant, pane), when a test sets one: a wake records it when written, and
  // the send refuses as the session transport does when a member's recorded recipient isn't the live one.
  let live: GuardTarget | null;
  // What the person registry reads as (people registered, by default).
  let humans: unknown;
  // When a test sets it, each send waits on it before answering: a send still in flight.
  let inFlight: Promise<void> | null;

  const build = () => {
    const r = new QueueRepository(db, new EventBus(db), {
      loadHumanRegistry: () => humans as never,
      transport: {
        send: async (session: string, text: string, opts?: { committedOutboxIds?: string[] }) => {
          sends.push({ session, text, outboxIds: [...(opts?.committedOutboxIds ?? [])] });
          if (inFlight) await inFlight;
          for (const id of opts?.committedOutboxIds ?? []) {
            const recorded = outbox.getById(id)?.guardBinding;
            if (live && recorded && JSON.stringify(recorded) !== JSON.stringify(live)) {
              return { ok: false, sessionName: session, sent: false, reason: "guard_target_changed",
                error: "Committed wake recipient identity changed; no input written." } as never;
            }
          }
          return reply as never;
        },
        deliveryTarget: () => live,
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
    live = null;
    humans = people;
    inFlight = null;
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

  // A queue wake never sent follows its seat to the current occupant: at its claim it takes that occupant's binding, so
  // the earlier occupant's row joins the window's one send to the current occupant, and each row's wake goes once.
  it("a seat relaunched or handed over while a window is open: each row's wake reaches the current occupant, together in the window's one send", async () => {
    windowSeconds(3);
    const nodeId = (db.prepare("SELECT id FROM nodes WHERE logical_id = 'writer'").get() as { id: string }).id;
    live = { nodeId, session: SEAT, occupant: "occupant-1", pane: "%1" };
    const a = await row("a");
    // The seat gets a new occupant (a fresh launch or a handover) before the window closes.
    live = { nodeId, session: SEAT, occupant: "occupant-2", pane: "%1" };
    const b = await row("b");
    expect(sends).toEqual([]);
    await advance(3000);
    // Both rows land in one send to the current occupant; the earlier occupant's row, never sent, follows the seat.
    expect(sends).toHaveLength(1);
    expect([...sends[0]!.outboxIds].sort()).toEqual([`wake-intent-${a}`, `wake-intent-${b}`].sort());
    for (const id of [a, b]) {
      expect(repo.getById(id)!.lastNudgeResult).toBe("verified");
      expect(wakeOf(id).state).toBe("delivered");
    }
  });

  it("a returned result correlated with an earlier row for the seat's old occupant: both wakes reach the current occupant in one send", async () => {
    windowSeconds(3);
    const nodeId = (db.prepare("SELECT id FROM nodes WHERE logical_id = 'writer'").get() as { id: string }).id;
    live = { nodeId, session: SEAT, occupant: "occupant-1", pane: "%1" };
    const a = await row("a");
    live = { nodeId, session: SEAT, occupant: "occupant-2", pane: "%1" };
    const b = await row("b");
    // Both wakes carry the same returned-result correlation, as a handed-back result and its resume do.
    for (const id of [a, b]) {
      db.prepare("UPDATE outbox_entries SET tags = ? WHERE outbox_id = ?").run(JSON.stringify(["queue:return:common"]), `wake-intent-${id}`);
    }
    await advance(3000);
    // Never sent, the earlier occupant's wake takes the current occupant at its claim, so the result and its resume go as one.
    expect(sends).toHaveLength(1);
    expect([...sends[0]!.outboxIds].sort()).toEqual([`wake-intent-${a}`, `wake-intent-${b}`].sort());
    expect(repo.getById(b)!.lastNudgeResult).toBe("verified");
    for (const id of [a, b]) expect(wakeOf(id).state).toBe("delivered");
  });

  it("a recovery pass while a window is open leaves its rows to the window's one wake", async () => {
    windowSeconds(3);
    const a = await row("a");
    const b = await row("b");
    await repo.drainPendingWakeIntents();
    expect(sends).toEqual([]);
    await advance(3000);
    expect(sends.map((s) => s.outboxIds)).toEqual([[`wake-intent-${a}`, `wake-intent-${b}`]]);
  });

  it("turned off while a window is open: a new row is woken at once, and the open window still closes on time", async () => {
    windowSeconds(3);
    windowSeconds(3, OTHER); // another seat keeps its window, so the daemon still has one set
    const a = await row("a");
    db.prepare("UPDATE seat_wake_window SET window_ms = 0 WHERE node_id = (SELECT id FROM nodes WHERE logical_id = 'writer')").run();
    const b = await row("b");
    expect(sends.map((s) => s.outboxIds)).toEqual([[`wake-intent-${b}`]]);
    await advance(3000);
    expect(sends.at(-1)!.outboxIds).toEqual([`wake-intent-${a}`]);
  });

  it("a window holds at most 20 rows: the 21st opens the next window", async () => {
    windowSeconds(3);
    const ids: string[] = [];
    for (let i = 0; i < 21; i++) ids.push(await row(`r${i}`));
    expect(sends).toEqual([]);
    await advance(3000);
    expect(sends.map((s) => s.outboxIds)).toEqual([ids.slice(0, 20).map((id) => `wake-intent-${id}`), [`wake-intent-${ids[20]}`]]);
  });

  it("a row a registered person creates for the seat through the queue route is woken at once, outside the window", async () => {
    windowSeconds(3);
    const a = await row("a");
    const fromPerson = await row("from a person", { sourceSession: PERSON });
    expect(sends.map((s) => s.outboxIds)).toEqual([[`wake-intent-${fromPerson}`]]);
    await advance(3000);
    expect(sends.at(-1)!.outboxIds).toEqual([`wake-intent-${a}`]);
  });

  it("a daemon stopping cancels the open window's send: its rows stay pending for the next start", async () => {
    windowSeconds(3);
    const a = await row("a");
    repo.stopWakeWindows();
    await advance(3000);
    expect(sends).toEqual([]);
    expect(wakeOf(a).state).toBe("pending");
    const restarted = build();
    expect(restarted.reconcileAbandonedWakeIntents()).toBe(0);
    await restarted.drainPendingWakeIntents();
    expect(sends.map((s) => s.outboxIds)).toEqual([[`wake-intent-${a}`]]);
    expect(restarted.getById(a)!.lastNudgeResult).toBe("verified");
  });

  it("after the windows stop, a recovery pass during the stop leaves a cancelled window's rows for the next start", async () => {
    windowSeconds(3);
    const a = await row("a");
    await repo.stopWakeWindows();
    // A drain that doesn't watch the stop, like the one a rig delivery drain starts.
    await repo.drainPendingWakeIntents({ eligible: (entry) => entry.deliveryState === "pending" });
    await settle();
    expect(sends).toEqual([]);
    expect(wakeOf(a).state).toBe("pending");
    const restarted = build();
    await restarted.drainPendingWakeIntents();
    expect(sends.map((s) => s.outboxIds)).toEqual([[`wake-intent-${a}`]]);
    expect(restarted.getById(a)!.lastNudgeResult).toBe("verified");
  });

  it("a daemon stopping waits for a window's send already in flight before it returns", async () => {
    windowSeconds(3);
    let finish!: () => void;
    inFlight = new Promise<void>((resolve) => { finish = resolve; });
    const a = await row("a");
    await advance(3000);
    expect(sends.map((s) => s.outboxIds)).toEqual([[`wake-intent-${a}`]]);
    expect(wakeOf(a).state).toBe("sending");
    let stopped = false;
    const stopping = Promise.resolve(repo.stopWakeWindows()).then(() => { stopped = true; });
    await settle();
    expect(stopped).toBe(false);
    finish();
    await stopping;
    expect(wakeOf(a).state).toBe("delivered");
    expect(repo.getById(a)!.lastNudgeResult).toBe("verified");
  });

  it("a pass offering pending wakes (a hold lifting) starts nothing once the daemon is stopping", async () => {
    windowSeconds(3);
    await repo.stopWakeWindows();
    const a = await row("a");                 // left pending by an earlier daemon's stop
    const restarted = build();
    await restarted.stopWakeWindows();        // this daemon is stopping too, with nothing of its own deferred
    await restarted.offerPendingWakes(entry => entry.deliveryState === "pending");
    expect(sends).toEqual([]);
    expect(wakeOf(a).state).toBe("pending");
  });

  it("a daemon stopping waits for that pass's send in flight, and it sends nothing more", async () => {
    windowSeconds(3);
    await repo.stopWakeWindows();
    const a = await row("a");
    const b = await row("b");
    const restarted = build();
    let finish!: () => void;
    inFlight = new Promise<void>((resolve) => { finish = resolve; });
    const pass = restarted.offerPendingWakes(entry => entry.deliveryState === "pending");
    await settle();
    expect(sends).toHaveLength(1);
    let stopped = false;
    const stopping = restarted.stopWakeWindows().then(() => { stopped = true; });
    await settle();
    expect(stopped).toBe(false);
    finish();
    await stopping;
    await pass;
    expect(sends).toHaveLength(1);
    expect([wakeOf(a).state, wakeOf(b).state].sort()).toEqual(["delivered", "pending"]);
  });

  it("once the daemon is stopping, a new row opens no window: its wake stays pending for the next start", async () => {
    windowSeconds(3);
    await repo.stopWakeWindows();
    const a = await row("a");
    await advance(3000);
    expect(sends).toEqual([]);
    expect(wakeOf(a).state).toBe("pending");
    const restarted = build();
    await restarted.drainPendingWakeIntents();
    expect(sends.map((s) => s.outboxIds)).toEqual([[`wake-intent-${a}`]]);
    expect(restarted.getById(a)!.lastNudgeResult).toBe("verified");
  });

  it("once shutdown has begun, before the windows stop, a new row opens no window: its wake stays pending", async () => {
    windowSeconds(3);
    repo.beginStoppingWakeWindows();
    const a = await row("a");
    await advance(3000);
    expect(sends).toEqual([]);
    expect(wakeOf(a).state).toBe("pending");
    await repo.stopWakeWindows();
    const restarted = build();
    await restarted.drainPendingWakeIntents();
    expect(sends.map((s) => s.outboxIds)).toEqual([[`wake-intent-${a}`]]);
    expect(restarted.getById(a)!.lastNudgeResult).toBe("verified");
  });

  it("once shutdown has begun, a recovery pass leaves a row kept for the next start: it isn't woken during the stop", async () => {
    windowSeconds(3);
    repo.beginStoppingWakeWindows();
    const a = await row("a");
    // A drain that doesn't watch the stop, like the one a rig delivery drain starts.
    await repo.drainPendingWakeIntents({ eligible: (entry) => entry.deliveryState === "pending" });
    await settle();
    expect(sends).toEqual([]);
    expect(wakeOf(a).state).toBe("pending");
    await repo.stopWakeWindows();
    const restarted = build();
    await restarted.drainPendingWakeIntents();
    expect(sends.map((s) => s.outboxIds)).toEqual([[`wake-intent-${a}`]]);
    expect(restarted.getById(a)!.lastNudgeResult).toBe("verified");
  });

  it("with nobody registered as a person yet, an agent's rows still share the window", async () => {
    humans = { ok: false, error: "No people are registered.", noHumans: true };
    windowSeconds(3);
    const a = await row("a");
    const b = await row("b");
    expect(sends).toEqual([]);
    await advance(3000);
    expect(sends.map((s) => s.outboxIds)).toEqual([[`wake-intent-${a}`, `wake-intent-${b}`]]);
  });

  it("a person registry that can't be read: a row's source can't be proved an agent, so it is woken at once", async () => {
    humans = { ok: false, error: "registry file unreadable" };
    windowSeconds(3);
    const a = await row("a");
    expect(sends.map((s) => s.outboxIds)).toEqual([[`wake-intent-${a}`]]);
  });
});
