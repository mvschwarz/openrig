import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { DraftAwareDelivery } from "../src/domain/draft-aware-delivery.js";
import { SeatDeliveryGuard } from "../src/domain/seat-delivery-guard.js";
import { attachDraftHeldReoffer } from "../src/domain/draft-held-reoffer.js";
import { DRAFT_HELD_ELIGIBLE_TAG, HELD_QUOTA_COUNT, OutboxHandler, PASTE_REFUSED_TAG, WAKE_INTENT_PREFIX } from "../src/domain/outbox-handler.js";
import { getNodeInventory } from "../src/domain/node-inventory.js";
import { nativeSessionsForNode } from "../src/domain/native-session-history.js";
import { readStandbyStop } from "../src/domain/seat-standby.js";
import { STANDBY_WAKE_HELD_TAG, StandbySends, keptMessageWake, readSeatWake } from "../src/domain/standby-send.js";
import { ProviderHoldsStore, WakeAttemptsStore, wakeDecisionReader } from "../src/domain/wake-records.js";
import { WakeGate } from "../src/domain/wake-gate.js";
import { wakeAttemptKey } from "../src/domain/wake-decision.js";
import { transportRoutes } from "../src/routes/transport.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

// Wake on a send: a message to a seat the idle reaper stopped wakes it, is kept meanwhile, and is typed once it's awake.
const SENDER = "lead@team";
const SEAT = "worker@team";
const PANE = "%1";

describe("a send to a standby seat wakes it and keeps the message", () => {
  let db: Database.Database;
  let bus: EventBus;
  let outbox: OutboxHandler;
  let typed: Array<{ session: string; text: string; opts: Record<string, unknown> }>;
  let wake: ReturnType<typeof vi.fn>;
  let keeper: StandbySends;
  let queue: QueueRepository;
  let refusal: string | null;
  let transportSend: ReturnType<typeof vi.fn>;

  function recordReap(sessionId = "session-worker") {
    return db.transaction(() => bus.persistWithinTransaction({ type: "session.stopped", rigId: "rig", nodeId: "worker", sessionName: SEAT,
      sessionId, reason: "idle_reap", operator: "daemon:seat-reaper", standbyPane: `$7|4242|1700000000|${PANE}` } as never))().seq;
  }
  /** The woken seat: a new running session row on the same node, the reaper's stop no longer the latest. */
  function wakeUp(token = "conv-1") {
    db.prepare("INSERT INTO sessions (id,node_id,session_name,status,origin,startup_status,resume_token,resume_type,created_at) VALUES ('session-woken','worker',?,'running','launched','ready',?,'claude_id','2026-11-29T01:00:00Z')")
      .run(SEAT, token);
  }

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    bus = new EventBus(db);
    outbox = new OutboxHandler(db);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig', 'team')").run();
    for (const [node, session, status, stopped] of [["lead", SENDER, "running", 0], ["worker", SEAT, "exited", 1]] as const) {
      db.prepare("INSERT INTO nodes (id,rig_id,logical_id,runtime,cwd) VALUES (?, 'rig', ?, 'claude-code', '/tmp')").run(node, node);
      db.prepare("INSERT INTO sessions (id,node_id,session_name,status,intentionally_stopped,origin,resume_token,resume_type,created_at) VALUES (?,?,?,?,?,'launched','conv-1','claude_id','2026-11-29T00:00:00Z')")
        .run(`session-${node}`, node, session, status, stopped);
      db.prepare("INSERT INTO bindings (id,node_id,attachment_type,tmux_session,tmux_pane) VALUES (?,?,'tmux',?,?)").run(`binding-${node}`, node, session, PANE);
    }
    recordReap();
    typed = [];
    refusal = null;
    wake = vi.fn(() => new Promise<boolean>(() => {}));   // a wake that hasn't finished: the sender must not wait on it
    // The one held-message pass is the queue's: it types the kept messages through the (stand-in) guarded transport.
    queue = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    queue.attachOutbox(outbox);
    queue.attachTransport({ send: async (session: string, text: string, opts: Record<string, unknown>) => {
      typed.push({ session, text, opts });
      outbox.finalizeDelivery((opts.committedOutboxIds as string[])[0]!, "delivered");
      return { ok: true, sessionName: session, sent: true, verified: true, outcome: "delivered" };
    }, deliveryTarget: () => null } as never);
    keeper = new StandbySends({ db, wakeStandby: (d, owed) => wake(d, owed), wakeRefusal: () => refusal,
      deliverKept: session => queue.deliverStandbyKeptMessages(session), log: () => {} });
    transportSend = vi.fn(async () => ({ ok: true, sessionName: SEAT, sent: true, verified: true }));
  });
  afterEach(() => db.close());

  function app() {
    const a = new Hono();
    a.use("*", async (c, next) => {
      c.set("db" as never, db as never);
      c.set("sessionTransport" as never, { resolveSessions: async () => ({ ok: true, sessions: [{ sessionName: SEAT, rigName: "team", nodeLogicalId: "worker" }] }),
        send: transportSend } as never);
      c.set("outboxHandler" as never, outbox as never);
      c.set("standbySends" as never, keeper as never);
      await next();
    });
    a.route("/api/transport", transportRoutes());
    return a;
  }
  const send = (text: string, extra: Record<string, unknown> = {}, sender = SENDER) => app().request("/api/transport/send", { method: "POST",
    headers: { "Content-Type": "application/json", "X-OpenRig-Session": sender }, body: JSON.stringify({ session: SEAT, text, ...extra }) });
  const kept = () => db.prepare(`SELECT outbox_id, sender_session, body, delivery_state, identity_provenance FROM outbox_entries
    WHERE EXISTS (SELECT 1 FROM json_each(COALESCE(tags,'[]')) WHERE value = ?) ORDER BY ts_dispatched, rowid`).all(STANDBY_WAKE_HELD_TAG) as Array<Record<string, string>>;

  it("answers at once that it's kept and the seat is waking, starts the seat's wake, and types nothing yet", async () => {
    const response = await send("Please review the draft.");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ ok: true, outcome: "retained", sent: false, reason: "seat_waking", wakeState: "waking", standbyStopped: true });
    expect(body.warning).toContain("is asleep; OpenRig is waking it. Your message is kept");
    expect(wake).toHaveBeenCalledTimes(1);
    expect(wake.mock.calls[0]![0]).toBe(SEAT);
    expect((wake.mock.calls[0]![1] as () => boolean)()).toBe(true);   // the kept message is what the wake is owed for
    expect(transportSend).not.toHaveBeenCalled();
    expect(kept()).toEqual([expect.objectContaining({ body: "Please review the draft.", delivery_state: "retained" })]);
  });

  it("types each kept message once, oldest first, when the wake brings the seat back", async () => {
    let finish!: (woke: boolean) => void;
    wake.mockImplementation(() => new Promise<boolean>(resolve => { finish = resolve; }));
    await send("first");
    await send("second");   // the same sender's two messages: both kept, neither folded into the other
    expect(kept().map(r => r.delivery_state)).toEqual(["retained", "retained"]);
    wakeUp();
    finish(true);
    await vi.waitFor(() => expect(typed.map(t => t.text)).toEqual(["first", "second"]));
    await keeper.deliverHeld(SEAT);   // any later activity: nothing is typed twice
    expect(typed).toHaveLength(2);
    expect(kept().map(r => r.delivery_state)).toEqual(["delivered", "delivered"]);
  });

  it("a request its caller already cancelled keeps nothing and starts no wake, though the seat is asleep", async () => {
    const cancel = new AbortController(); cancel.abort();
    const response = await app().request(new Request("http://localhost/api/transport/send", { method: "POST", signal: cancel.signal,
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": SENDER }, body: JSON.stringify({ session: SEAT, text: "never mind" }) }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, reason: "caller_cancelled" });
    expect(kept()).toHaveLength(0);
    expect(wake).not.toHaveBeenCalled();
  });

  it("edge 1: past the seat's held-message quota the send is refused, says so, and nothing is kept or typed", async () => {
    for (let i = 0; i < HELD_QUOTA_COUNT; i++) {
      outbox.retain({ outboxId: `held-${i}`, senderSession: `other-${i}@team`, destinationSession: SEAT, body: "x" },
        { nodeId: "worker", session: SEAT, occupant: null, pane: PANE }, false, { coalesce: false });
    }
    const response = await send("one too many");
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body).toMatchObject({ ok: false, sent: false, reason: "retained_quota_full" });
    expect(body.error).toContain("held-message quota is full, so this message wasn't kept or sent");
    expect(kept()).toHaveLength(0);
    expect(wake).not.toHaveBeenCalled();
  });

  it("edge 2: the verified sender is kept on the message and types it, not the body's claim", async () => {
    let finish!: (woke: boolean) => void;
    wake.mockImplementation(() => new Promise<boolean>(resolve => { finish = resolve; }));
    await send("from the lead", { sender: "someone-else@team" });
    expect(kept()[0]).toMatchObject({ sender_session: SENDER, identity_provenance: "transport:v1" });
    wakeUp();
    finish(true);
    await vi.waitFor(() => expect(typed).toHaveLength(1));
    expect(typed[0]!.opts.actorSession).toBe(SENDER);
  });

  it("edge 3: a queue notification already owed to the seat goes first; the kept message waits behind it", async () => {
    outbox.record({ outboxId: `${WAKE_INTENT_PREFIX}earlier`, senderSession: "openrig@system", destinationSession: SEAT, body: "queue notice" });
    await new Promise(r => setTimeout(r, 5));
    await send("after the row");
    wakeUp();
    expect(await keeper.deliverHeld(SEAT)).toBe("behind_queue");
    expect(typed).toHaveLength(0);
    outbox.claimForDelivery(`${WAKE_INTENT_PREFIX}earlier`);
    outbox.finalizeDelivery(`${WAKE_INTENT_PREFIX}earlier`, "delivered");
    expect(await keeper.deliverHeld(SEAT)).toBe("done");
    expect(typed.map(t => t.text)).toEqual(["after the row"]);
  });

  it("edge 4: the sleeping seat's record reads asleep and waking, and reading it changes nothing", async () => {
    await send("hello");
    const stop = readStandbyStop(db, "worker")!;
    const started = new Date().toISOString();   // a wake under way now, inside its window
    db.prepare("INSERT INTO seat_cold_starts (node_id,last_attempt_at,last_outcome,consecutive_failures,standby_stop_seq) VALUES ('worker',?,'launching',0,?)")
      .run(started, stop.stopSeq);
    const before = db.prepare("SELECT count(*) AS n FROM seat_cold_starts").get();
    const entry = getNodeInventory(db, "rig").find(n => n.logicalId === "worker")!;
    expect(entry).toMatchObject({ standbyStopped: true, wakeState: "waking", wakeStartedAt: started });
    expect(db.prepare("SELECT count(*) AS n FROM seat_cold_starts").get()).toEqual(before);
    expect(wake).toHaveBeenCalledTimes(1);   // the send's own wake; reading the record started none
    expect(kept()).toHaveLength(1);
  });

  it("edge 5: a wake that failed for this stop is said, with its reason; the message is still kept", async () => {
    const stop = readStandbyStop(db, "worker")!;
    db.prepare("INSERT INTO seat_cold_starts (node_id,last_attempt_at,last_outcome,consecutive_failures,standby_stop_seq) VALUES ('worker','2026-11-29T00:30:00.000Z','awaiting_decision:the conversation file is gone',1,?)")
      .run(stop.stopSeq);
    const body = await (await send("still there?")).json();
    expect(body).toMatchObject({ ok: true, outcome: "retained", reason: "seat_wake_failed", wakeState: "wake_failed",
      wakeReason: "the conversation file is gone" });
    expect(body.warning).toContain("couldn't be woken: the conversation file is gone. Your message is kept");
    expect(kept()).toHaveLength(1);
    expect(readSeatWake(db, "worker")).toMatchObject({ wakeState: "wake_failed" });
    // An older stop's failed wake says nothing about a newer stop: that one is just asleep.
    db.prepare("UPDATE seat_cold_starts SET standby_stop_seq = ? WHERE node_id = 'worker'").run(stop.stopSeq - 1);
    expect(readSeatWake(db, "worker").wakeState).toBeUndefined();
  });

  it("a seat a person stopped isn't asleep: the send keeps today's path and wakes nothing", async () => {
    db.prepare("DELETE FROM events WHERE type = 'session.stopped'").run();
    db.transaction(() => bus.persistWithinTransaction({ type: "session.stopped", rigId: "rig", nodeId: "worker", sessionName: SEAT,
      sessionId: "session-worker", reason: "manual_stop", operator: "rig seat stop", standbyPane: `$7|4242|1700000000|${PANE}` } as never))();
    await send("hello");
    expect(wake).not.toHaveBeenCalled();
    expect(transportSend).toHaveBeenCalledTimes(1);
    expect(kept()).toHaveLength(0);
  });

  it("an urgent send to a sleeping seat is kept as urgent and typed with its mark", async () => {
    let finish!: (woke: boolean) => void;
    wake.mockImplementation(() => new Promise<boolean>(resolve => { finish = resolve; }));
    await send("now please", { urgent: true });
    expect(outbox.getById(kept()[0]!.outbox_id)?.urgency).toBe("urgent");
    wakeUp();
    finish(true);
    await vi.waitFor(() => expect(typed).toHaveLength(1));
    expect(typed[0]!.opts.urgent).toEqual({ by: SENDER });
  });

  it("a wake still recorded launching past its window reads failed, so the sender isn't told it's waking", async () => {
    const stop = readStandbyStop(db, "worker")!;
    db.prepare("INSERT INTO seat_cold_starts (node_id,last_attempt_at,last_outcome,consecutive_failures,standby_stop_seq) VALUES ('worker',?,'launching',0,?)")
      .run(new Date(Date.now() - 11 * 60_000).toISOString(), stop.stopSeq);
    expect(readSeatWake(db, "worker")).toMatchObject({ wakeState: "wake_failed", wakeReason: expect.stringContaining("didn't finish within 10 minutes") });
    const body = await (await send("anyone there?")).json();
    expect(body).toMatchObject({ outcome: "retained", reason: "seat_wake_failed", wakeState: "wake_failed" });
    expect(wake).not.toHaveBeenCalled();
    // Inside the window it's still waking.
    db.prepare("UPDATE seat_cold_starts SET last_attempt_at = ? WHERE node_id = 'worker'").run(new Date().toISOString());
    expect(readSeatWake(db, "worker").wakeState).toBe("waking");
  });

  it("a wake that can't start at all is answered as failed with why, not as waking", async () => {
    refusal = "it's a seat pool's agent, which is never woken this way";
    const body = await (await send("hello")).json();
    expect(body).toMatchObject({ outcome: "retained", reason: "seat_wake_failed", wakeReason: refusal });
    expect(wake).not.toHaveBeenCalled();
    expect(kept()).toHaveLength(1);
  });

  /** The keeper as startup wires it, with the wake record; and the record a kept message should leave. */
  function recordingKeeper() {
    const attempts = new WakeAttemptsStore(db);
    const gate = new WakeGate({ attempts, reader: wakeDecisionReader({ attempts, holds: new ProviderHoldsStore(db), drainHolds: () => false }),
      seatOf: (name) => ({ nodeId: "worker", generation: null, sessionName: name }) });
    keeper = new StandbySends({ db, wakeStandby: (d, owed) => wake(d, owed), wakeRefusal: () => refusal,
      deliverKept: session => queue.deliverStandbyKeptMessages(session), wakeGate: gate, log: () => {} });
    return {
      records: () => db.prepare("SELECT decider, kind, subject, attempt_key, verdict, fact, outbox_id FROM wake_attempts ORDER BY rowid").all(),
      recordOf: (id: string) => ({ decider: "rig-send", kind: "message", subject: SENDER, verdict: "deliver", fact: "held", outbox_id: id,
        attempt_key: wakeAttemptKey("rig-send", "worker", SENDER, keptMessageWake(SENDER, id).evidenceKey) }),
    };
  }

  it("records a kept message as its sender's explicit message, held, and types it after the wake under the same identity and entry", async () => {
    const { records, recordOf } = recordingKeeper();
    let finish!: (woke: boolean) => void;
    wake.mockImplementation(() => new Promise<boolean>(resolve => { finish = resolve; }));
    await send("Please review the draft.");
    const id = kept()[0]!.outbox_id!;
    expect(records()).toEqual([recordOf(id)]);
    wakeUp();
    finish(true);
    await vi.waitFor(() => expect(typed).toHaveLength(1));
    // The transport records this attempt (SessionTransport.send's wake), joined by the committed entry.
    expect(typed[0]!.opts).toMatchObject({ committedOutboxIds: [id], wake: keptMessageWake(SENDER, id) });
    expect(transportSend).not.toHaveBeenCalled();
  });

  it("an awake seat's next message, kept behind an earlier kept one, is recorded the same way, and each is typed once under its own", async () => {
    const { records, recordOf } = recordingKeeper();
    await send("first, kept while asleep");
    wakeUp();
    // A queue notification from before is still being sent, so the kept message hasn't gone yet when the next send arrives.
    outbox.record({ outboxId: `${WAKE_INTENT_PREFIX}inflight`, senderSession: "openrig@system", destinationSession: SEAT, body: "n" });
    db.prepare("UPDATE outbox_entries SET ts_dispatched = '2000-01-01T00:00:00.000Z' WHERE outbox_id = ?").run(`${WAKE_INTENT_PREFIX}inflight`);
    expect(await (await send("second, after it woke")).json()).toMatchObject({ outcome: "retained", reason: "kept_in_order" });
    const [first, second] = kept().map(r => r.outbox_id!);
    expect(records()).toEqual([recordOf(first!), recordOf(second!)]);
    outbox.claimForDelivery(`${WAKE_INTENT_PREFIX}inflight`);
    outbox.finalizeDelivery(`${WAKE_INTENT_PREFIX}inflight`, "delivered");
    await keeper.deliverHeld(SEAT);
    expect(typed.map(t => [t.text, t.opts.wake])).toEqual([["first, kept while asleep", keptMessageWake(SENDER, first!)],
      ["second, after it woke", keptMessageWake(SENDER, second!)]]);
    expect(transportSend).not.toHaveBeenCalled();
  });

  it("a send to the awake seat while kept messages remain goes behind them, so they arrive in order", async () => {
    await send("first, kept while asleep");
    wakeUp();
    // A queue notification from before is still being sent, so the kept message hasn't gone yet when the next send arrives.
    outbox.record({ outboxId: `${WAKE_INTENT_PREFIX}inflight`, senderSession: "openrig@system", destinationSession: SEAT, body: "n" });
    db.prepare("UPDATE outbox_entries SET ts_dispatched = '2000-01-01T00:00:00.000Z' WHERE outbox_id = ?").run(`${WAKE_INTENT_PREFIX}inflight`);
    const body = await (await send("second, after it woke")).json();
    expect(body).toMatchObject({ outcome: "retained", reason: "kept_in_order" });
    expect(transportSend).not.toHaveBeenCalled();
    outbox.claimForDelivery(`${WAKE_INTENT_PREFIX}inflight`);
    outbox.finalizeDelivery(`${WAKE_INTENT_PREFIX}inflight`, "delivered");
    await keeper.deliverHeld(SEAT);
    expect(typed.map(t => t.text)).toEqual(["first, kept while asleep", "second, after it woke"]);
  });

  it("a retried delivery ID that was already sent says so, and doesn't claim nothing was sent", async () => {
    let finish!: (woke: boolean) => void;
    wake.mockImplementation(() => new Promise<boolean>(resolve => { finish = resolve; }));
    await send("once", { deliveryId: "d-1" });
    wakeUp(); finish(true);
    await vi.waitFor(() => expect(typed).toHaveLength(1));
    // Asleep again (a later stop), and the same delivery is retried.
    db.prepare("UPDATE sessions SET status = 'exited', intentionally_stopped = 1 WHERE id = 'session-woken'").run();
    db.transaction(() => bus.persistWithinTransaction({ type: "session.stopped", rigId: "rig", nodeId: "worker", sessionName: SEAT,
      sessionId: "session-woken", reason: "idle_reap", operator: "daemon:seat-reaper", standbyPane: `$7|4242|1700000000|${PANE}` } as never))();
    const response = await send("once", { deliveryId: "d-1" });
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.reason).toBe("delivery_already_attempted");
    expect(body.error).toContain("was already sent");
    expect(body.error).not.toContain("Nothing was sent");
    expect(typed).toHaveLength(1);
  });

  it("a kept message the transport positively didn't write stays kept, and a later pass types it", async () => {
    let finish!: (woke: boolean) => void;
    wake.mockImplementation(() => new Promise<boolean>(resolve => { finish = resolve; }));
    await send("not yet");
    let refuse = true;
    queue.attachTransport({ send: async (session: string, text: string, opts: Record<string, unknown>) => {
      if (refuse) return { ok: false, sessionName: session, sent: false, inputPhase: "not_reached", reason: "target_runtime_not_running" };
      typed.push({ session, text, opts });
      outbox.finalizeDelivery((opts.committedOutboxIds as string[])[0]!, "delivered");
      return { ok: true, sessionName: session, sent: true, verified: true, outcome: "delivered" };
    }, deliveryTarget: () => null } as never);
    wakeUp(); finish(true);
    await vi.waitFor(async () => expect(await queue.deliverStandbyKeptMessages(SEAT)).toBe("held"));
    expect(kept()[0]!.delivery_state).toBe("retained");
    refuse = false;
    expect(await queue.deliverStandbyKeptMessages(SEAT)).toBe("done");
    expect(typed.map(t => t.text)).toEqual(["not yet"]);
  });

  it("a retry of a delivery ID whose send is under way changes nothing, so it's never typed twice", async () => {
    await send("only once", { deliveryId: "d-2" });
    outbox.reopenHeld("d-2"); outbox.claimForDelivery("d-2");   // the held pass has claimed it and is typing it
    const response = await send("only once", { deliveryId: "d-2" });
    expect(response.status).toBe(409);
    expect((await response.json()).reason).toBe("delivery_in_progress");
    expect(outbox.getById("d-2")?.deliveryState).toBe("sending");
  });

  it("the quota counts the sender's other held messages: a kept message is never folded into them", async () => {
    for (let i = 0; i < HELD_QUOTA_COUNT - 1; i++) {
      outbox.retain({ outboxId: `held-${i}`, senderSession: `other-${i}@team`, destinationSession: SEAT, body: "x" },
        { nodeId: "worker", session: SEAT, occupant: null, pane: PANE }, false, { coalesce: false });
    }
    // The sender's own ordinary held message: it stays held beside a kept one, so it isn't room for it.
    outbox.retain({ outboxId: "own-held", senderSession: SENDER, destinationSession: SEAT, body: "y" },
      { nodeId: "worker", session: SEAT, occupant: null, pane: PANE });
    const response = await send("one more");
    expect(response.status).toBe(409);
    expect((await response.json()).reason).toBe("retained_quota_full");
    expect(outbox.retentionUsage("worker").count).toBe(HELD_QUOTA_COUNT);
  });

  it("lastWokeAt keeps the last real wake through a later attempt, and isn't a time the seat was only seen running", () => {
    const stop = readStandbyStop(db, "worker")!;
    db.prepare("INSERT INTO seat_cold_starts (node_id,last_attempt_at,last_outcome,consecutive_failures,last_success_at,standby_stop_seq) VALUES ('worker',?,'launching',0,'2026-11-28T10:00:00.000Z',?)")
      .run(new Date().toISOString(), stop.stopSeq);
    expect(readSeatWake(db, "worker")).toMatchObject({ wakeState: "waking", lastWokeAt: "2026-11-28T10:00:00.000Z" });
    db.prepare("UPDATE seat_cold_starts SET last_outcome = 'observed_running' WHERE node_id = 'worker'").run();
    expect(readSeatWake(db, "worker").lastWokeAt).toBeUndefined();
  });

  it("a kept message claimed when the daemon stopped is uncertain at the next start, never typed again", async () => {
    await send("mid-claim");
    const id = kept()[0]!.outbox_id;
    outbox.reopenHeld(id); outbox.claimForDelivery(id);
    new DraftAwareDelivery(db, new SeatDeliveryGuard(db, () => null), async () => ({ ok: true }) as never).recover();
    expect(outbox.getById(id)?.deliveryState).toBe("indeterminate");
  });

  it("the periodic offer offers kept messages too, though the seat's activity reading never changes", async () => {
    let sweep: () => void = () => {};
    const offered: string[] = [];
    attachDraftHeldReoffer({ attachSweepCompleted: listener => { sweep = listener; }, paneActivity: () => undefined },
      { draftHeldSeats: () => [], deliverDraftHeldMessagesOnIdle: async () => "done", draftHeldWakeSeats: () => [],
        retryDraftHeldWakesOnIdle: async () => "done", standbyKeptSeats: () => queue.standbyKeptSeats(),
        deliverStandbyKeptMessages: async session => { offered.push(session); return "done"; } } as never, () => "idle");
    await send("kept");
    sweep();
    expect(offered).toEqual([SEAT]);
  });

  it("a kept message whose paste is refused for good doesn't hold the ones after it; it stays held and readable", async () => {
    let finish!: (woke: boolean) => void;
    wake.mockImplementation(() => new Promise<boolean>(resolve => { finish = resolve; }));
    await send("has\ta tab");
    await send("plain");
    queue.attachTransport({ send: async (session: string, text: string, opts: Record<string, unknown>) => {
      const id = (opts.committedOutboxIds as string[])[0]!;
      if (text.includes("\t")) {
        // The guard's permanent refusal (paste_controls): its settlement withdraws the message from automatic delivery.
        outbox.withdrawDraftHeld(id, { pasteRefused: true });
        return { ok: false, sessionName: session, sent: false, inputPhase: "not_reached", reason: "paste_controls" };
      }
      typed.push({ session, text, opts });
      outbox.finalizeDelivery(id, "delivered");
      return { ok: true, sessionName: session, sent: true, verified: true, outcome: "delivered" };
    }, deliveryTarget: () => null } as never);
    wakeUp(); finish(true);
    await vi.waitFor(() => expect(typed.map(t => t.text)).toEqual(["plain"]));
    const refused = db.prepare("SELECT delivery_state, tags FROM outbox_entries WHERE body = ?").get("has\ta tab") as { delivery_state: string; tags: string };
    expect(refused.delivery_state).toBe("retained");
    expect(JSON.parse(refused.tags)).not.toContain(STANDBY_WAKE_HELD_TAG);
  });

  it("a retry of a message refused for good says it wasn't sent and won't be, not that it's kept", async () => {
    await send("has\ta tab", { deliveryId: "d-4" });
    // The guard refused its paste for good: held, its kept tag withdrawn, marked refused, the refusal recorded.
    outbox.withdrawDraftHeld("d-4", { pasteRefused: true });
    db.prepare("UPDATE outbox_entries SET guard_delivery = ? WHERE outbox_id = 'd-4'").run(JSON.stringify({ result: { reason: "paste_controls" } }));
    const response = await send("has\ta tab", { deliveryId: "d-4" });
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body).toMatchObject({ ok: false, sent: false, reason: "delivery_already_attempted" });
    expect(body.error).toContain("can't be typed");
    expect(body.error).toContain("paste_controls");
    expect(outbox.getById("d-4")?.deliveryState).toBe("retained");
  });

  it("a retry of a message only held for another reason isn't told it won't be sent", async () => {
    // An ordinary held message (a hold mode, say): retained with neither tag, typed later.
    outbox.retain({ outboxId: "d-5", senderSession: SENDER, destinationSession: SEAT, body: "waiting" },
      { nodeId: "worker", session: SEAT, occupant: null, pane: PANE });
    const response = await send("waiting", { deliveryId: "d-5" });
    const body = await response.json();
    expect(body.reason).not.toBe("delivery_already_attempted");
    expect(JSON.stringify(body)).not.toContain("won't be");
  });

  it("only the guard's own-paste refusal marks a message refused: another withdrawal (a scrubbed queue notice) doesn't", () => {
    outbox.retain({ outboxId: "scrubbed", senderSession: "openrig@system", destinationSession: SEAT, body: "", tags: [DRAFT_HELD_ELIGIBLE_TAG] },
      { nodeId: "worker", session: SEAT, occupant: null, pane: PANE });
    outbox.withdrawDraftHeld("scrubbed");
    expect(outbox.getById("scrubbed")?.tags ?? []).not.toContain(PASTE_REFUSED_TAG);
    outbox.retain({ outboxId: "refused", senderSession: SENDER, destinationSession: SEAT, body: "a\tb", tags: [DRAFT_HELD_ELIGIBLE_TAG] },
      { nodeId: "worker", session: SEAT, occupant: null, pane: PANE });
    outbox.withdrawDraftHeld("refused", { pasteRefused: true });
    expect(outbox.getById("refused")?.tags).toContain(PASTE_REFUSED_TAG);
  });

  it("a later kept message waits while an earlier one is being sent by another pass", async () => {
    await send("A, first");
    await send("B, second");
    wakeUp();
    const [a] = kept();
    outbox.reopenHeld(a!.outbox_id); outbox.claimForDelivery(a!.outbox_id);   // another pass has A in flight
    expect(await queue.deliverStandbyKeptMessages(SEAT)).toBe("held");
    expect(typed).toEqual([]);
    outbox.finalizeDelivery(a!.outbox_id, "delivered");
    expect(await queue.deliverStandbyKeptMessages(SEAT)).toBe("done");
    expect(typed.map(t => t.text)).toEqual(["B, second"]);
  });

  it("a retry of a still-kept delivery ID after the seat woke gets the kept answer, not a false refusal", async () => {
    await send("again", { deliveryId: "d-3" });
    wakeUp();
    // The kept message hasn't gone yet: a queue notice from before is still owed.
    outbox.record({ outboxId: `${WAKE_INTENT_PREFIX}owed`, senderSession: "openrig@system", destinationSession: SEAT, body: "n" });
    db.prepare("UPDATE outbox_entries SET ts_dispatched = '2000-01-01T00:00:00.000Z' WHERE outbox_id = ?").run(`${WAKE_INTENT_PREFIX}owed`);
    const response = await send("again", { deliveryId: "d-3" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, outcome: "retained", outboxIds: ["d-3"] });
    expect(kept()).toHaveLength(1);
  });

  it("a send that waited through the seat's stop (seat_asleep, nothing typed) is kept and delivered once after the wake", async () => {
    // The seat is awake when the send arrives, so it goes to the transport; the daemon puts it to sleep while the send
    // waits for its lease, and the transport types nothing (seat_asleep). The seat's standby stop is recorded by then.
    db.prepare("UPDATE sessions SET status = 'running', intentionally_stopped = 0 WHERE id = 'session-worker'").run();
    let finish!: (woke: boolean) => void;
    wake.mockImplementation(() => new Promise<boolean>(resolve => { finish = resolve; }));
    transportSend.mockImplementation(async () => {
      db.prepare("UPDATE sessions SET status = 'exited', intentionally_stopped = 1 WHERE id = 'session-worker'").run();
      return { ok: false, sessionName: SEAT, sent: false, inputPhase: "not_reached", reason: "seat_asleep", error: "put to sleep" };
    });
    const body = await (await send("during the stop")).json();
    expect(body).toMatchObject({ ok: true, outcome: "retained", reason: "seat_waking" });
    expect(kept().map(r => r.body)).toEqual(["during the stop"]);
    wakeUp(); finish(true);
    await vi.waitFor(() => expect(typed.map(t => t.text)).toEqual(["during the stop"]));
    await keeper.deliverHeld(SEAT);
    expect(typed).toHaveLength(1);
  });

  it("edge 6: the resumed conversation is the same session in the seat's history, not a new one", async () => {
    await send("hello");
    wakeUp("conv-1");
    const page = nativeSessionsForNode(db, "worker")!;
    expect(page.sessions).toHaveLength(1);
  });
});
