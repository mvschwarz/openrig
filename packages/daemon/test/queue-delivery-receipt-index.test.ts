import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { queueTransitionsDeliveryReceiptIndexSchema } from "../src/db/migrations/225_queue_transitions_delivery_receipt_index.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

describe("queue delivery receipt reads", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  const ids = ['q%_\\"', "second", "no-receipt"];
  const prefixes = [
    "slack-owner-notification-posted ",
    "relay-owner-notification-accepted ",
    "slack-owner-notification-transport-failed ",
    "relay-owner-notification-transport-failed ",
  ];

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    repo = new QueueRepository(db, new EventBus(db), { loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    const insert = db.prepare(`INSERT INTO queue_items
      (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body)
      VALUES (?, '2026-01-01', '2026-01-01', 'sender@r', 'worker@r', 'pending', 'work')`);
    for (const id of ids) insert.run(id);
  });
  afterEach(() => { vi.restoreAllMocks(); db.close(); });

  function note(id: string, text: string | null, ts = "2026-01-01"): void {
    db.prepare(`INSERT INTO queue_transitions (qitem_id, ts, state, actor_session, transition_note)
      VALUES (?, ?, 'pending', 'daemon@kernel', ?)`).run(id, ts, text);
  }

  /** Capture the real listing query rather than a separate copy of its SQL. */
  function listingRead(): { sql: string; args: unknown[] } {
    const prepare = db.prepare.bind(db);
    let read: { sql: string; args: unknown[] } | undefined;
    const spy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      const statement = prepare(sql);
      if (/^SELECT qitem_id, transition_note FROM queue_transitions/.test(sql)) {
        const all = statement.all.bind(statement);
        statement.all = (...args: unknown[]) => { read = { sql, args }; return all(...args); };
      }
      return statement;
    });
    try { repo.list({ compact: true, limit: 1000 }); } finally { spy.mockRestore(); }
    expect(read).toBeDefined();
    return read!;
  }

  it("seeks only receipt entries and reads their notes without table lookups", () => {
    db.transaction(() => {
      for (let n = 0; n < 1000; n++) note(ids[n % ids.length]!, "ordinary transition");
      for (const prefix of prefixes) note(ids[0]!, `${prefix}notification_key=fixture`);
    })();
    const { sql, args } = listingRead();
    const details = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>).map(row => row.detail);
    expect(details).toContain("SEARCH queue_transitions USING COVERING INDEX idx_queue_transitions_delivery_receipt (qitem_id=?)");
    expect(details).not.toContain("SCAN queue_transitions");
    expect(db.prepare(sql).all(...args)).toHaveLength(prefixes.length);
  });

  it("indexes existing and later receipts with the same filtering and newest-first order", () => {
    db.exec("DROP INDEX idx_queue_transitions_delivery_receipt");
    for (const prefix of prefixes) {
      note(ids[0]!, `${prefix}old`);
      note(ids[1]!, `${prefix}second`);
      note(ids[0]!, `${prefix}new`, "2025-01-01"); // insertion order wins over the wall clock
    }
    note(ids[0]!, "SLACK-OWNER-NOTIFICATION-POSTED upper"); // preserve LIKE's case behavior
    for (const text of [null, "ordinary", "slack-owner-notification-posted", " slack-owner-notification-posted x"]) note(ids[2]!, text);
    const { sql, args } = listingRead();
    const legacy = db.prepare(sql.replace("FROM queue_transitions", "FROM queue_transitions NOT INDEXED"));
    const before = legacy.all(...args);
    expect(before).toHaveLength(13);
    db.exec(queueTransitionsDeliveryReceiptIndexSchema.sql);
    db.exec(queueTransitionsDeliveryReceiptIndexSchema.sql); // safe to apply again
    expect(db.prepare(sql).all(...args)).toEqual(before);
    note(ids[0]!, `${prefixes[0]}newest`, "2024-01-01");
    const after = db.prepare(sql).all(...args);
    expect(after).toEqual(legacy.all(...args));
    expect(after[0]).toEqual({ qitem_id: ids[0], transition_note: `${prefixes[0]}newest` });
    expect(repo.list({ compact: true, limit: 1000 }).find(row => row.qitemId === ids[0])?.deliveryOutcome).toBe("posted");
  });
});
