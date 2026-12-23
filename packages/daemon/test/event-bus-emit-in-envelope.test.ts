import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { EventBus, NotifyEnvelopeError } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { TMUX_GENERIC_RUNG_INVENTORY } from "../src/domain/activity-taxonomy.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { RigEvent } from "../src/domain/types.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { createDaemon } from "../src/startup.js";

// EventBus.emit is a standalone announcement. Reached inside a notify envelope (a seat-activity read during a queue
// write re-arbitrates the seat and announces the change), it used to be stored as an unregistered token and announced
// to subscribers before commit, so the envelope's exact-set check refused the whole write with a 500.

type Received = { type: string; seq: number; inTransaction: boolean; payloadSeq?: unknown };

function view(label: string): RigEvent {
  return { type: "view.changed", viewName: label, cause: "emit-envelope-test" } as RigEvent;
}

function activityChanged(seatSeq: number): RigEvent {
  return { type: "seat.activity_changed", seatNodeId: "seat", sessionName: "seat-w1@stub", seq: seatSeq, at: "t" } as never;
}

describe("EventBus.emit inside a notify envelope", () => {
  let db: Database.Database;
  let bus: EventBus;
  let received: Received[];

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    bus = new EventBus(db);
    received = [];
    bus.subscribe((event) => {
      received.push({ type: event.type, seq: event.seq, inTransaction: db.inTransaction,
        payloadSeq: (event as unknown as { payloadSeq?: unknown }).payloadSeq });
    });
  });
  afterEach(() => db.close());

  const stored = (type: string) => (db.prepare("SELECT seq, payload FROM events WHERE type = ? ORDER BY seq").all(type) as
    Array<{ seq: number; payload: string }>).map((r) => ({ seq: r.seq, payload: JSON.parse(r.payload) as Record<string, unknown> }));

  it("joins the envelope: nothing reaches a subscriber before commit, then all are delivered once, in seq order", () => {
    bus.withNotifyEnvelope((register) => {
      register(bus.persistWithinTransaction(view("before")));
      bus.emit(activityChanged(7));
      register(bus.persistWithinTransaction(view("after")));
      expect(received).toEqual([]);
    });
    expect(received.map((e) => e.type)).toEqual(["view.changed", "seat.activity_changed", "view.changed"]);
    expect(received.every((e) => !e.inTransaction)).toBe(true);
    expect(received.map((e) => e.seq)).toEqual([...received.map((e) => e.seq)].sort((a, b) => a - b));
    expect(stored("seat.activity_changed").map((r) => r.payload.seq)).toEqual([7]);
  });

  it("keeps the exact-set check: a writer's unregistered token still refuses the write, and no subscriber saw it", () => {
    let thrown: unknown;
    try {
      bus.withNotifyEnvelope(() => {
        bus.emit(activityChanged(3));
        bus.persistWithinTransaction(view("forgotten"));
        expect(received).toEqual([]);
      });
    } catch (err) { thrown = err; }
    expect(thrown).toBeInstanceOf(NotifyEnvelopeError);
    expect((thrown as NotifyEnvelopeError).code).toBe("notify_registration_mismatch");
    expect((thrown as Error).message).toBe("notify envelope persisted 2 token(s) but registered 1 exact token(s)");
    // The writer's work is gone; the emitter's announcement is stored again on its own, after the rollback.
    expect(stored("view.changed")).toEqual([]);
    expect(stored("seat.activity_changed").map((r) => r.payload.seq)).toEqual([3]);
    expect(received.map((e) => [e.type, e.inTransaction])).toEqual([["seat.activity_changed", false]]);
  });

  it("on rollback announces nothing uncommitted, and stores and delivers the emitted event once afterwards", () => {
    expect(() => bus.withNotifyEnvelope((register) => {
      register(bus.persistWithinTransaction(view("work")));
      bus.emit(activityChanged(1));
      bus.emit(activityChanged(2));
      expect(received).toEqual([]);
      throw new Error("writer failed");
    })).toThrow("writer failed");
    expect(stored("view.changed")).toEqual([]);
    expect(stored("seat.activity_changed").map((r) => r.payload.seq)).toEqual([1, 2]);
    expect(received.map((e) => e.type)).toEqual(["seat.activity_changed", "seat.activity_changed"]);
    expect(received.every((e) => !e.inTransaction)).toBe(true);
    expect(received.map((e) => e.seq)).toEqual(stored("seat.activity_changed").map((r) => r.seq));
  });

  it("orders nested envelopes and savepoints: a committed nested emit in seq order, a rolled-back one after commit", () => {
    bus.withNotifyEnvelope((register) => {
      register(bus.persistWithinTransaction(view("outer-1")));
      bus.withNotifyEnvelope(() => { bus.emit(activityChanged(10)); });
      expect(() => bus.withNotifyEnvelope((inner) => {
        inner(bus.persistWithinTransaction(view("inner-rolled-back")));
        bus.emit(activityChanged(11));
        throw new Error("inner failed");
      })).toThrow("inner failed");
      expect(() => bus.discardOnThrow(() => { bus.emit(activityChanged(12)); throw new Error("savepoint failed"); }))
        .toThrow("savepoint failed");
      register(bus.persistWithinTransaction(view("outer-2")));
      expect(received).toEqual([]);
    });
    const views = stored("view.changed");
    expect(views.map((r) => r.payload.viewName)).toEqual(["outer-1", "outer-2"]);
    const seats = stored("seat.activity_changed");
    expect(seats.map((r) => r.payload.seq)).toEqual([10, 11, 12]);
    // outer-1, the committed nested emit, outer-2 by seq; then the two rolled-back emits, stored again after commit.
    expect(received.map((e) => e.type)).toEqual(["view.changed", "seat.activity_changed", "view.changed",
      "seat.activity_changed", "seat.activity_changed"]);
    expect(received.map((e) => e.seq)).toEqual([views[0]!.seq, seats[0]!.seq, views[1]!.seq, seats[1]!.seq, seats[2]!.seq]);
    expect(received.every((e) => !e.inTransaction)).toBe(true);
  });

  it("stores again an announcement a caught plain savepoint rolled back, after commit, even when its seq was reused", () => {
    bus.withNotifyEnvelope((register) => {
      register(bus.persistWithinTransaction(view("outer-1")));
      try {
        db.transaction(() => { bus.emit(activityChanged(20)); throw new Error("staging failed"); })();
      } catch { /* the caller accepts the failure and goes on, as a create's wake staging does */ }
      // The writer's next event takes the seq the rolled-back announcement held; so does a later emit of the same event.
      register(bus.persistWithinTransaction(view("outer-2")));
      try {
        db.transaction(() => { bus.emit(activityChanged(21)); throw new Error("staging failed again"); })();
      } catch { /* accepted */ }
      bus.emit(activityChanged(21));
      expect(received).toEqual([]);
    });
    expect(stored("view.changed").map((r) => r.payload.viewName)).toEqual(["outer-1", "outer-2"]);
    // 21 (kept) in the envelope; 20 and the rolled-back 21 stored again after commit, in emission order.
    expect(stored("seat.activity_changed").map((r) => r.payload.seq)).toEqual([21, 20, 21]);
    expect(received.map((e) => e.type)).toEqual(["view.changed", "view.changed", "seat.activity_changed",
      "seat.activity_changed", "seat.activity_changed"]);
    expect(received.every((e) => !e.inTransaction)).toBe(true);
    expect(received.map((e) => e.seq)).toEqual([...received.map((e) => e.seq)].sort((a, b) => a - b));
  });

  it("outside an envelope is unchanged: delivered at once, and inside a plain transaction as before", () => {
    const token = bus.emit(activityChanged(4));
    expect(received).toEqual([{ type: "seat.activity_changed", seq: token.seq, inTransaction: false, payloadSeq: undefined }]);
    db.transaction(() => { bus.emit(activityChanged(5)); })();
    // A plain caller-managed transaction has no envelope: emit keeps its existing immediate delivery there.
    expect(received.map((e) => [e.type, e.inTransaction])).toEqual([["seat.activity_changed", false], ["seat.activity_changed", true]]);
  });

  it("logs, and doesn't throw over the caller's error, when an announcement can't be stored again", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const persist = bus.persistWithinTransaction.bind(bus);
    let failAfterRollback = false;
    vi.spyOn(bus, "persistWithinTransaction").mockImplementation((event) => {
      if (failAfterRollback) throw new Error("disk full");
      return persist(event);
    });
    expect(() => bus.withNotifyEnvelope(() => { bus.emit(activityChanged(6)); failAfterRollback = true; throw new Error("writer failed"); }))
      .toThrow("writer failed");
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("could not be stored again"), expect.any(Error));
    spy.mockRestore();
  });

  describe("an event object its caller changes after emitting it", () => {
    let names: string[];
    beforeEach(() => {
      names = [];
      bus.subscribe((event) => { if (event.type === "view.changed") names.push((event as { viewName: string }).viewName); });
    });
    const storedNames = () => stored("view.changed").map((r) => r.payload.viewName);
    const emitTwiceChangingBetween = () => {
      const event = view("a") as { viewName: string } & RigEvent;
      bus.emit(event);
      event.viewName = "b";
      bus.emit(event);
    };

    it("commits what each emit held: a, then b", () => {
      bus.withNotifyEnvelope(() => { emitTwiceChangingBetween(); });
      expect(storedNames()).toEqual(["a", "b"]);
      expect(names).toEqual(["a", "b"]);
    });

    it("recovers the same a, then b, when the envelope rolls back", () => {
      expect(() => bus.withNotifyEnvelope(() => { emitTwiceChangingBetween(); throw new Error("writer failed"); }))
        .toThrow("writer failed");
      expect(storedNames()).toEqual(["a", "b"]);
      expect(names).toEqual(["a", "b"]);
    });

    it("recovers the same a, then b, when a caught savepoint inside a committed envelope rolls back", () => {
      bus.withNotifyEnvelope(() => {
        try { db.transaction(() => { emitTwiceChangingBetween(); throw new Error("staging failed"); })(); } catch { /* caught */ }
      });
      expect(storedNames()).toEqual(["a", "b"]);
      expect(names).toEqual(["a", "b"]);
    });
  });
});

describe("a queue create whose wake staging observes a seat's activity change", () => {
  let db: Database.Database;
  let bus: EventBus;
  let repo: QueueRepository;
  let svc: SeatActivityService;
  let nowMs: number;
  let received: Received[];
  let baseline: number;
  const lastActivity: Record<string, number | null> = {};

  beforeEach(async () => {
    db = cloneAllMigrationsTestDb();
    bus = new EventBus(db);
    repo = new QueueRepository(db, bus);
    repo.attachOutbox(new OutboxHandler(db));
    repo.attachTransport({ async send() { return { ok: true, verified: true }; } } as never);
    nowMs = Date.parse("2026-05-16T10:00:00.000Z");
    const tmux = { readPaneLastActivity: vi.fn(async (pane: string) => lastActivity[pane] ?? null) } as unknown as TmuxAdapter;
    svc = new SeatActivityService({ tmux, defaultWindowSeconds: 3, now: () => new Date(nowMs), eventBus: bus });
    svc.declareRungInventory({ seatNodeId: "w1", sessionName: "seat-w1@stub" }, TMUX_GENERIC_RUNG_INVENTORY);
    lastActivity["seat-w1@stub"] = nowMs / 1000;
    await svc.pollSeat("seat-w1@stub");
    repo.attachActivityReader((session) => svc.getSeatStateBySession(session) as never);
    baseline = (db.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM events").get() as { m: number }).m;
    received = [];
    bus.subscribe((event) => { received.push({ type: event.type, seq: event.seq, inTransaction: db.inTransaction }); });
  });
  afterEach(() => db.close());

  it("commits, and announces the change after commit (a stall's time-based change, read inside the write)", async () => {
    const before = svc.getSeatState("w1")!;
    expect(before.activity).toBe("working");
    nowMs += 28_000; // the stall: the seat's activity evidence ages out without a new poll
    const item = await repo.create({ qitemId: "emit-envelope-natural", sourceSession: "seat-boss@stub", destinationSession: "seat-w1@stub", body: "b" });
    expect(item.qitemId).toBe("emit-envelope-natural");
    expect(db.prepare("SELECT COUNT(*) AS n FROM queue_items WHERE qitem_id = 'emit-envelope-natural'").get()).toEqual({ n: 1 });
    // The create announced the change: the log and the subscribers have it before anything else reads the seat.
    const changes = db.prepare("SELECT payload FROM events WHERE type = 'seat.activity_changed' AND seq > ?").all(baseline) as Array<{ payload: string }>;
    expect(changes).toHaveLength(1);
    expect(received.map((e) => e.type)).toEqual(expect.arrayContaining(["queue.created", "seat.activity_changed"]));
    const after = svc.getSeatState("w1")!;
    expect(after.seq).toBeGreaterThan(before.seq);
    expect(changes.map((r) => JSON.parse(r.payload).seq)).toEqual([after.seq]);
    expect(received.every((e) => !e.inTransaction)).toBe(true);
    expect(received.map((e) => e.seq)).toEqual([...received.map((e) => e.seq)].sort((a, b) => a - b));
  });

  it("keeps the announcement when the create's wake staging savepoint rolls back (held-message quota full)", async () => {
    const before = svc.getSeatState("w1")!;
    nowMs += 28_000;
    const outbox = (repo as unknown as { outbox: OutboxHandler }).outbox;
    const record = vi.spyOn(outbox, "record").mockImplementationOnce(() => {
      throw Object.assign(new Error("the seat's held messages are full"), { code: "retained_quota_full" });
    });
    const item = await repo.create({ qitemId: "emit-envelope-quota", sourceSession: "seat-boss@stub", destinationSession: "seat-w1@stub", body: "b" });
    expect(record).toHaveBeenCalledTimes(1);
    expect(item.lastNudgeResult).toContain("the seat's held messages are full");
    expect(db.prepare("SELECT COUNT(*) AS n FROM queue_items WHERE qitem_id = 'emit-envelope-quota'").get()).toEqual({ n: 1 });
    // Checked before anything else reads the seat: the savepoint took the first stored announcement back, and the
    // envelope stored it again on its own after commit.
    const changes = db.prepare("SELECT seq, payload FROM events WHERE type = 'seat.activity_changed' AND seq > ?").all(baseline) as Array<{ seq: number; payload: string }>;
    expect(changes).toHaveLength(1);
    const created = db.prepare("SELECT seq FROM events WHERE type = 'queue.created' AND seq > ?").all(baseline) as Array<{ seq: number }>;
    expect(changes[0]!.seq).toBeGreaterThan(created[0]!.seq);
    expect(received.filter((e) => e.type === "seat.activity_changed")).toEqual([{ type: "seat.activity_changed", seq: changes[0]!.seq, inTransaction: false }]);
    expect(received.every((e) => !e.inTransaction)).toBe(true);
    const after = svc.getSeatState("w1")!;
    expect(after.seq).toBeGreaterThan(before.seq);
    expect(JSON.parse(changes[0]!.payload).seq).toBe(after.seq);
  });

  it("recovers the activity projection after a write rolls back: the change is announced once, with the seat's seq", () => {
    nowMs += 28_000;
    expect(() => bus.withNotifyEnvelope((register) => {
      register(bus.persistWithinTransaction(view("work")));
      expect(svc.getSeatState("w1")!.activity).not.toBe("working"); // the read inside the write changes the seat
      throw new Error("writer failed");
    })).toThrow("writer failed");
    const state = svc.getSeatState("w1")!;
    const changes = db.prepare("SELECT seq, payload FROM events WHERE type = 'seat.activity_changed' AND seq > ?").all(baseline) as Array<{ seq: number; payload: string }>;
    expect(changes.map((r) => JSON.parse(r.payload).seq)).toEqual([state.seq]);
    expect(received).toEqual([{ type: "seat.activity_changed", seq: changes[0]!.seq, inTransaction: false }]);
    // A later read with no further change announces nothing more.
    svc.getSeatState("w1");
    expect(received).toHaveLength(1);
  });
});

describe("the HTTP reproduction: a seat-activity change announced during a create's wake staging", () => {
  let daemon: Awaited<ReturnType<typeof createDaemon>> | undefined;
  afterEach(() => { daemon?.db.close(); daemon = undefined; });

  it("returns 201 for the control and for the create that observes the change, with its row and transition", async () => {
    daemon = await createDaemon({ dbPath: ":memory:", tmuxExec: async () => "", cmuxExec: async () => "" } as Parameters<typeof createDaemon>[0]);
    const deps = daemon.deps as unknown as { rigRepo: any; sessionRegistry: any; seatActivityService: any; eventBus: EventBus };
    const rig = deps.rigRepo.createRig("stub");
    for (const m of ["boss", "w1"]) {
      const node = deps.rigRepo.addNode(rig.id, `seat.${m}`, { runtime: "terminal", role: "worker" });
      deps.sessionRegistry.registerSession(node.id, `seat-${m}@stub`);
    }
    const post = (body: unknown) => daemon!.app.request("/api/queue/create", { method: "POST",
      headers: { "content-type": "application/json", "x-openrig-session": "seat-boss@stub" }, body: JSON.stringify(body) });
    const count = (table: string, id: string) =>
      (daemon!.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE qitem_id = ?`).get(id) as { n: number }).n;

    const control = await post({ qitemId: "emit-envelope-control", sourceSession: "seat-boss@stub", destinationSession: "seat-w1@stub", body: "b" });
    expect(control.status).toBe(201);

    // The changed branch of SeatActivityService.arbitrate, taken once, as a stall's time-based change takes it: the
    // announcement emitActivityChanged makes, then the real read.
    const svc = deps.seatActivityService;
    const real = svc.getSeatState.bind(svc);
    let reads = 0;
    vi.spyOn(svc, "getSeatState").mockImplementation((nodeId: unknown) => {
      reads += 1;
      if (reads === 1) svc.eventBus?.emit({ type: "seat.activity_changed", seatNodeId: nodeId, sessionName: "seat-w1@stub", seq: 1, at: "t" });
      return real(nodeId);
    });
    const res = await post({ qitemId: "emit-envelope-x", sourceSession: "seat-boss@stub", destinationSession: "seat-w1@stub", body: "b" });
    expect(reads).toBeGreaterThan(0);
    expect({ status: res.status, rows: count("queue_items", "emit-envelope-x"), transitions: count("queue_transitions", "emit-envelope-x") })
      .toEqual({ status: 201, rows: 1, transitions: 1 });
    expect((daemon.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'seat.activity_changed'").get() as { n: number }).n).toBe(1);
  }, 60_000);
});

