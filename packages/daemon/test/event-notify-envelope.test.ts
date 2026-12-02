import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import type { PersistedEvent } from "../src/domain/types.js";

describe("W2b exact-set notify envelope", () => {
  let db: Database.Database;
  let bus: EventBus;

  beforeEach(() => {
    db = createFullTestDb();
    bus = new EventBus(db);
  });

  afterEach(() => db.close());

  function persisted(label: string) {
    return bus.persistWithinTransaction({
      type: "view.changed",
      viewName: label,
      cause: "w2b-test",
    });
  }

  it("registers inertly while the transaction is open, then delivers after commit in seq order", () => {
    const received: PersistedEvent[] = [];
    bus.subscribe((event) => {
      expect(db.inTransaction).toBe(false);
      received.push(event);
    });

    bus.withNotifyEnvelope((register) => {
      const first = persisted("first");
      register(first);
      expect(received).toEqual([]);
      const second = persisted("second");
      register(second);
      expect(received).toEqual([]);
    });

    expect(received.map((event) => event.seq)).toEqual([
      received[0]!.seq,
      received[1]!.seq,
    ]);
    expect(received[0]!.seq).toBeLessThan(received[1]!.seq);
    expect(received.map((event) => event.type)).toEqual(["view.changed", "view.changed"]);
  });

  it.each([
    [
      "overwritten result",
      () => {
        let token = persisted("overwritten-a");
        token = persisted("overwritten-b");
        return [token];
      },
    ],
    [
      "switch-gated collection",
      () => {
        const token = persisted("switch");
        const registered: ReturnType<typeof persisted>[] = [];
        switch ("other") {
          case "register":
            registered.push(token);
            break;
        }
        return registered;
      },
    ],
    [
      "loop continue bypass",
      () => {
        const registered: ReturnType<typeof persisted>[] = [];
        for (const label of ["skip", "keep"]) {
          const token = persisted(label);
          if (label === "skip") continue;
          registered.push(token);
        }
        return registered;
      },
    ],
    [
      "wider initializer transform",
      () => {
        const registered = [persisted("initializer-a"), persisted("initializer-b")]
          .filter((token) => token.type === "view.changed")
          .slice(1);
        return registered;
      },
    ],
  ])("rejects the %s discriminator by effect", (_name, build) => {
    expect(() =>
      bus.withNotifyEnvelope((register) => {
        for (const token of build()) register(token);
      }),
    ).toThrow(/notify envelope.*persisted.*registered/i);

    expect(db.prepare("SELECT COUNT(*) AS count FROM events").get()).toEqual({ count: 0 });
  });

  it("compares exact token identity, not cardinality", () => {
    expect(() =>
      bus.withNotifyEnvelope((register) => {
        const dropped = persisted("dropped");
        const duplicated = persisted("duplicated");
        void dropped;
        register(duplicated);
        register(duplicated);
      }),
    ).toThrow(/notify envelope.*persisted.*registered/i);

    expect(db.prepare("SELECT COUNT(*) AS count FROM events").get()).toEqual({ count: 0 });
  });

  it("preserves the current miss as a rollback-producing validation failure", async () => {
    const queueRepo = new QueueRepository(db, bus);
    const item = await queueRepo.create({
      sourceSession: "source@w2b-rig",
      destinationSession: "owner@w2b-rig",
      body: "current miss",
      nudge: false,
    });

    expect(() =>
      bus.withNotifyEnvelope(() => {
        queueRepo.updateWithinTransaction({
          qitemId: item.qitemId,
          actorSession: "owner@w2b-rig",
          state: "in-progress",
          transitionNote: "intentionally omitted registration",
        });
      }),
    ).toThrow(/notify envelope.*persisted.*registered/i);

    expect(queueRepo.getById(item.qitemId)?.state).toBe("pending");
  });

  it("accepts a canonical registration loop and a zero-event transaction", () => {
    expect(() => bus.withNotifyEnvelope(() => undefined)).not.toThrow();

    const received: PersistedEvent[] = [];
    bus.subscribe((event) => received.push(event));
    bus.withNotifyEnvelope((register) => {
      const tokens = [persisted("a"), persisted("b")];
      for (const token of tokens) register(token);
    });

    expect(received.map((event) => (event as { viewName?: string }).viewName)).toEqual(["a", "b"]);
  });

  it("joins a nested queue create and keeps re-entrant subscriber writes in sequence order", async () => {
    const queueRepo = new QueueRepository(db, bus);
    const parentId = "qitem-notify-envelope-parent";
    const childId = "qitem-notify-envelope-child";
    const first: PersistedEvent[] = [];
    const second: PersistedEvent[] = [];
    let childCreate: Promise<unknown> | undefined;

    bus.subscribe((event) => {
      first.push(event);
      if (event.type === "queue.created" && event.qitemId === parentId && !childCreate) {
        childCreate = queueRepo.create({
          qitemId: childId,
          sourceSession: "source@w2b-rig",
          destinationSession: "child@w2b-rig",
          body: "child",
          nudge: false,
        });
      }
    });
    bus.subscribe((event) => second.push(event));

    let parentCreate: Promise<unknown> | undefined;
    bus.withNotifyEnvelope(() => {
      parentCreate = queueRepo.create({
        qitemId: parentId,
        sourceSession: "source@w2b-rig",
        destinationSession: "owner@w2b-rig",
        body: "parent",
        blockedOn: "external:release",
        wakeAfterSeconds: 30,
        nudge: false,
      });
    });

    const parentResult = parentCreate;
    expect(parentResult).toBeDefined();
    await parentResult;
    const childResult = childCreate;
    expect(childResult).toBeDefined();
    await childResult;
    const replayed = bus.replayAll(0);
    const expected = replayed.map((event) => event.seq);
    const parentIndexes = replayed.flatMap((event, index) => event.qitemId === parentId ? [index] : []);
    const childIndex = replayed.findIndex((event) => event.qitemId === childId);
    expect(parentIndexes.length).toBeGreaterThan(1);
    expect(childIndex).toBeGreaterThan(Math.max(...parentIndexes));
    expect(first.map((event) => event.seq)).toEqual(expected);
    expect(second.map((event) => event.seq)).toEqual(expected);
    expect(first.map((event) => event.qitemId)).toEqual(second.map((event) => event.qitemId));
  });

  it("drops a transient published inside a nested envelope that rolls back", () => {
    const seen: string[] = [];
    bus.subscribe((event) => { if (event.type === "view.changed") seen.push(event.viewName); });
    bus.withNotifyEnvelope((register) => {
      register(persisted("outer"));
      expect(() => bus.withNotifyEnvelope(() => {
        bus.publishTransient({ type: "view.changed", viewName: "rolled_back", cause: "test" });
        throw new Error("abort inner");
      })).toThrow("abort inner");
    });
    expect(seen).toEqual(["outer"]);
  });

  it("fails a validation that examined zero envelope transactions", () => {
    expect(() => bus.assertNotifyEnvelopeExercised()).toThrow(/zero notify envelope transactions/i);
    bus.withNotifyEnvelope(() => undefined);
    expect(() => bus.assertNotifyEnvelopeExercised()).not.toThrow();
  });

  it("records malformed rows durably, advances the watermark, and reports unparseable", () => {
    const received: PersistedEvent[] = [];
    bus.subscribe((event) => received.push(event));
    let malformedSeq = 0;

    bus.withNotifyEnvelope(() => {
      malformedSeq = Number(
        db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, ?, ?)")
          .run(null, null, "malformed.fixture", "{not-json")
          .lastInsertRowid,
      );
    });

    const status = bus.getNotifyDrainStatus();
    expect(status.state).toBe("unparseable");
    expect(status.watermark).toBeGreaterThanOrEqual(malformedSeq);
    expect(status.lastPoison).toMatchObject({ seq: malformedSeq });
    expect(status.lastPoison?.payloadSha).toMatch(/^[a-f0-9]{64}$/);
    expect(status.lastPoison?.error).toBe("invalid event payload JSON");
    expect(received.some((event) => event.type === "malformed.fixture")).toBe(false);
    expect(received.filter((event) => event.type === "event.delivery_poisoned")).toHaveLength(1);

    const poison = db.prepare("SELECT payload FROM events WHERE type = 'event.delivery_poisoned'").get() as {
      payload: string;
    };
    expect(JSON.parse(poison.payload)).toMatchObject({
      type: "event.delivery_poisoned",
      poisonedSeq: malformedSeq,
      payloadSha: status.lastPoison?.payloadSha,
    });
  });

  it.each([
    ["null", "null"],
    ["array", "[]"],
    ["missing type", "{}"],
    ["non-string type", '{"type":17}'],
  ])("treats parseable-but-malformed %s payload as the unparseable third state", (_label, payload) => {
    const received: PersistedEvent[] = [];
    bus.subscribe((event) => received.push(event));

    bus.withNotifyEnvelope(() => {
      db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, ?, ?)")
        .run(null, null, "malformed.fixture", payload);
    });

    expect(bus.getNotifyDrainStatus()).toMatchObject({
      state: "unparseable",
      lastPoison: { error: "invalid event payload shape" },
    });
    expect(received.filter((event) => event.type === "event.delivery_poisoned")).toHaveLength(1);
    expect(received.some((event) => (event as { type?: unknown }).type === 17)).toBe(false);
  });

  it("starts at MAX(seq) so legacy malformed rows remain replay-only", () => {
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, ?, ?)")
      .run(null, null, "legacy.malformed", "{not-json");
    const freshBus = new EventBus(db);
    const received: PersistedEvent[] = [];
    freshBus.subscribe((event) => received.push(event));

    freshBus.withNotifyEnvelope((register) => {
      register(freshBus.persistWithinTransaction({
        type: "view.changed",
        viewName: "fresh",
        cause: "post-boot",
      }));
    });

    expect(freshBus.getNotifyDrainStatus().state).toBe("healthy");
    expect(received.map((event) => event.type)).toEqual(["view.changed"]);
  });

  it("delivers the row-derived value so live and replay payloads are identical", () => {
    const received: PersistedEvent[] = [];
    bus.subscribe((event) => received.push(event));

    bus.withNotifyEnvelope((register) => {
      register(bus.persistWithinTransaction({
        type: "view.changed",
        viewName: "parity",
        cause: "row-derived",
        transient: undefined,
      } as Parameters<EventBus["persistWithinTransaction"]>[0]));
    });

    expect(received).toEqual(bus.replayAll(0));
    expect(received[0]).not.toHaveProperty("transient");
  });

  it("delivers an orphan row normally without consulting live topology", () => {
    const received: PersistedEvent[] = [];
    bus.subscribe((event) => received.push(event));

    bus.withNotifyEnvelope((register) => {
      register(
        bus.persistWithinTransaction({
          type: "rig.deleted",
          rigId: "rig-that-does-not-exist",
        }),
      );
    });

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ type: "rig.deleted", rigId: "rig-that-does-not-exist" });
  });
  it("drains a committed tail in bounded SQL pages without reordering nested or poison events", () => {
    const received: PersistedEvent[] = [], second: number[] = [], transactions: boolean[] = [];
    bus.subscribe((event) => {
      received.push(event);
      transactions.push(db.inTransaction);
      if (event.type !== "view.changed") return;
      if (event.viewName === "tail-0") bus.emit({ type: "view.changed", viewName: "nested-emit", cause: "subscriber" });
      if (event.viewName === "tail-998") bus.withNotifyEnvelope(register => register(persisted("nested-envelope")));
    });
    bus.subscribe(event => second.push(event.seq));

    // Count rows returned by the real SQLite reads, so slicing an unbounded result cannot pass.
    const readSizes: number[] = [], prepare = db.prepare.bind(db);
    const reads = vi.spyOn(db, "prepare").mockImplementation(sql => {
      const statement = prepare(sql);
      if (/FROM events WHERE seq > \? ORDER BY seq/.test(sql)) {
        const all = statement.all.bind(statement);
        vi.spyOn(statement, "all").mockImplementation((...params: unknown[]) => {
          const rows = all(...params);
          readSizes.push(rows.length);
          return rows;
        });
      }
      return statement;
    });
    let poisonSeq = 0;
    try {
      bus.withNotifyEnvelope(register => {
        for (let i = 0; i < 1002; i++) {
          register(persisted(`tail-${i}`));
          if (i === 498) poisonSeq = Number(db.prepare("INSERT INTO events (type, payload) VALUES (?, ?)")
            .run("malformed.fixture", "{not-json").lastInsertRowid);
        }
        expect(received).toEqual([]);
      });
      bus.withNotifyEnvelope(() => undefined); // A second drain must not redeliver committed rows.
    } finally {
      reads.mockRestore();
    }

    const stored = db.prepare("SELECT seq FROM events WHERE seq != ? ORDER BY seq").all(poisonSeq) as Array<{ seq: number }>;
    const expected = stored.map(row => row.seq);
    expect(received.map(event => event.seq)).toEqual(expected);
    expect(second).toEqual(expected);
    expect(expected).toHaveLength(1005); // 1002 originals, two nested events and one poison notification.
    expect(transactions.some(Boolean)).toBe(false);
    expect(received.filter(event => event.type === "event.delivery_poisoned")).toHaveLength(1);
    expect(bus.getNotifyDrainStatus()).toMatchObject({
      state: "unparseable", watermark: expected.at(-1), lastPoison: { seq: poisonSeq, error: "invalid event payload JSON" },
    });
    // replayAll remains a full replay; the new bound belongs only to notification draining.
    const replay = bus.replayAll(poisonSeq).map(event => event.seq);
    expect(replay).toEqual(expected.filter(seq => seq > poisonSeq));
    expect(replay.length).toBeGreaterThan(500);
    expect(Math.max(...readSizes)).toBeLessThanOrEqual(500);
    expect(readSizes.filter(size => size > 0).length).toBeGreaterThan(2);
  });

});
