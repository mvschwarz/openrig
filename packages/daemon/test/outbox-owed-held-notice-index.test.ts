// Each wake-ladder tick lists the held-row sender notices still owed. Read through the delivery-state index, that walked
// every pending and failed outbox entry of every kind and sorted the few notices among them. Migration 226's partial index
// lists only owed held-sender notices in dispatch order. These cells pin the condition, the plan and the answers.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { HELD_SENDER_NOTICE_PREFIX } from "../src/domain/outbox-handler.js";
import { OWED_HELD_SENDER_NOTICE_ROWS, OWED_HELD_SENDER_NOTICES_SQL } from "../src/domain/queue-repository.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

describe("the wake ladder's owed held-sender notice read covers only those notices", () => {
  let db: Database.Database;
  beforeEach(() => { db = createAllMigrationsTestDb(); });
  afterEach(() => { db.close(); });

  function entry(id: string, state: string, ts: string): void {
    db.prepare(`INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, ts_dispatched, delivery_state)
      VALUES (?, 'openrig@kernel', 'sender@r', 'body', ?, ?)`).run(id, ts, state);
  }

  it("keeps the index condition byte-identical to OWED_HELD_SENDER_NOTICE_ROWS, whose length matches the prefix", () => {
    const index = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'idx_outbox_entries_owed_held_sender_notice'").get() as { sql: string } | undefined;
    expect(index?.sql).toContain(`WHERE ${OWED_HELD_SENDER_NOTICE_ROWS}`);
    expect(OWED_HELD_SENDER_NOTICE_ROWS).toContain(`substr(outbox_id, 1, ${HELD_SENDER_NOTICE_PREFIX.length}) = '${HELD_SENDER_NOTICE_PREFIX}'`);
  });

  it("plans through the partial index with no sort and no other outbox index", () => {
    const details = (db.prepare(`EXPLAIN QUERY PLAN ${OWED_HELD_SENDER_NOTICES_SQL}`).all(null, null, null, 0, 50) as Array<{ detail: string }>)
      .map((r) => r.detail).join(" | ");
    expect(details).toContain("idx_outbox_entries_owed_held_sender_notice");
    expect(details).not.toContain("idx_outbox_entries_delivery_state");
    expect(details).not.toContain("TEMP B-TREE");
  });

  it("returns owed held-sender notices oldest first, paging after a cursor, and nothing else", () => {
    const p = HELD_SENDER_NOTICE_PREFIX;
    entry(`${p}q2-e1`, "failed", "2026-01-01T00:00:02Z");
    entry(`${p}q1-e1`, "pending", "2026-01-01T00:00:01Z");
    entry(`${p}q3-e1`, "pending", "2026-01-01T00:00:02Z"); // same ts as q2: rowid decides
    entry(`${p}q4-e1`, "delivered", "2026-01-01T00:00:00Z");
    entry(`${p}q5-e1`, "indeterminate", "2026-01-01T00:00:00Z");
    entry("wake-intent-q6", "pending", "2026-01-01T00:00:00Z");
    entry("held-sender-notic", "pending", "2026-01-01T00:00:00Z"); // shorter than the prefix
    for (let i = 0; i < 100; i++) entry(`outbox-${i}`, i % 2 ? "pending" : "failed", "2026-01-01T00:00:00Z");

    type Row = { rowid: number; outbox_id: string; ts_dispatched: string };
    const page = (cursor: { ts: string; rowid: number } | null, limit = 50) =>
      db.prepare(OWED_HELD_SENDER_NOTICES_SQL).all(cursor?.ts ?? null, cursor?.ts ?? null, cursor?.ts ?? null, cursor?.rowid ?? 0, limit) as Row[];

    expect(page(null).map((r) => r.outbox_id)).toEqual([`${p}q1-e1`, `${p}q2-e1`, `${p}q3-e1`]);
    const first = page(null, 2);
    const last = first[first.length - 1]!;
    expect(page({ ts: last.ts_dispatched, rowid: last.rowid }).map((r) => r.outbox_id)).toEqual([`${p}q3-e1`]);
  });
});
