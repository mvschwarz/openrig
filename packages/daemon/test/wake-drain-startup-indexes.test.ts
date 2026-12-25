import { afterEach, beforeEach, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

// The wake drain (at daemon start and on delivery-drain requests) must read only the few open wake intents it can act
// on (migration 240), not every open outbox entry, and must select exactly the rows the unindexed reads selected.

let db: Database.Database;
let repo: QueueRepository;
beforeEach(() => {
  db = createAllMigrationsTestDb();
  repo = new QueueRepository(db, new EventBus(db), { transport: { send: async () => ({ ok: true, verified: true }) } });
  repo.attachOutbox(new OutboxHandler(db));
});
afterEach(() => db.close());

const TS = "2026-12-01T00:00:00.000Z";
function item(id: string, state: string, destination = "b@r") {
  db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body)
    VALUES (?, ?, ?, 'a@r', ?, ?, 'x')`).run(id, TS, TS, destination, state);
}
function outbox(id: string, state: string, auditPointer: string | null, destination = "b@r", guardDelivery: string | null = null) {
  db.prepare(`INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, ts_dispatched, delivery_state, audit_pointer, guard_delivery)
    VALUES (?, 'a@r', ?, 'x', ?, ?, ?, ?)`).run(id, destination, TS, state, auditPointer, guardDelivery);
}

/** The drain's two reads as they were before migration 240. */
const OLD_DRAIN = `SELECT o.rowid AS id, o.outbox_id FROM outbox_entries o
  JOIN queue_items q ON q.qitem_id = o.audit_pointer AND (q.state = 'pending' OR substr(o.outbox_id, 1, 29) = 'wake-intent-claim-overridden-')
    AND q.destination_session = o.destination_session
  WHERE o.rowid > ? AND o.rowid <= ? AND substr(o.outbox_id, 1, 12) = 'wake-intent-'
    AND o.delivery_state IN ('pending','failed','indeterminate')
    AND json_extract(o.guard_delivery,'$.runner') IS NULL AND json_extract(o.guard_delivery,'$.nativeRequestId') IS NULL ORDER BY o.rowid LIMIT ?`;
const OLD_SUPERSEDED = `SELECT o.outbox_id FROM outbox_entries AS o
  WHERE delivery_state = 'pending' AND rowid <= ? AND substr(outbox_id, 1, 12) = 'wake-intent-'
    AND substr(outbox_id, 1, 29) != 'wake-intent-claim-overridden-'
    AND NOT EXISTS (SELECT 1 FROM queue_items q WHERE q.qitem_id = o.audit_pointer
      AND q.state = 'pending' AND q.destination_session = o.destination_session) ORDER BY o.outbox_id`;

/** Runs one unscoped drain and returns the SQL it prepared for its two outbox reads. */
async function drainSql(): Promise<{ drain: string; superseded: string }> {
  const seen: string[] = [];
  const prepare = db.prepare.bind(db);
  (db as { prepare: unknown }).prepare = (sql: string) => { seen.push(sql); return prepare(sql); };
  try { await repo.drainPendingWakeIntents(); } finally { (db as { prepare: unknown }).prepare = prepare; }
  const drain = seen.find((s) => s.includes("UNION") && s.includes("wake-intent-claim-overridden-"));
  const superseded = seen.find((s) => s.includes("queue:wake-superseded") && s.startsWith("UPDATE outbox_entries"));
  if (!drain || !superseded) throw new Error("the drain prepared neither of its outbox reads");
  return { drain, superseded };
}
const plan = (sql: string) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(sql.split("?").length - 1).fill(null)) as Array<{ detail: string }>)
  .map((r) => r.detail);
/** The retirement UPDATE's own WHERE, read as a SELECT so it can be compared without running the drain's sends. */
const asSelect = (update: string) => `SELECT o.outbox_id FROM outbox_entries AS o WHERE ${update.split(/\bWHERE\b/).slice(1).join("WHERE")} ORDER BY o.outbox_id`;

it("plans both reads through the small sides, never through every open outbox entry", async () => {
  const { drain, superseded } = await drainSql();
  const drainPlan = plan(drain);
  expect(drainPlan).toContain("SEARCH q USING INDEX idx_queue_items_state (state=?)");
  expect(drainPlan.some((d) => d.includes("idx_outbox_entries_open_claim_overridden_wake"))).toBe(true);
  expect(drainPlan.some((d) => d.includes("idx_outbox_entries_delivery_state"))).toBe(false);
  // The only walks are of the partial indexes, whose rows are the few open claim-override and pending wake intents.
  const walks = (p: string[]) => p.filter((d) => /^SCAN o\b/.test(d));
  expect(walks(drainPlan)).toEqual(["SCAN o USING INDEX idx_outbox_entries_open_claim_overridden_wake"]);
  const supersededPlan = plan(superseded);
  expect(walks(supersededPlan)).toEqual(["SCAN o USING INDEX idx_outbox_entries_pending_wake_intent"]);
  expect(supersededPlan.some((d) => d.includes("idx_outbox_entries_delivery_state"))).toBe(false);
});

it("selects exactly the rows the unindexed reads selected, in the same order", async () => {
  const { drain, superseded } = await drainSql(); // on the empty outbox: captures the SQL only
  item("pending-1", "pending");
  item("pending-2", "pending", "c@r");
  item("done-1", "done");
  item("closed-claimed", "handed-off");
  // Open wake intents of pending rows: listed.
  outbox("wake-intent-a1", "failed", "pending-1");
  outbox("wake-intent-a2", "indeterminate", "pending-1");
  outbox("wake-intent-a3", "pending", "pending-2", "c@r");
  // Not listed: another destination, a guard delivery, a settled state, not a wake, a row that isn't pending.
  outbox("wake-intent-x1", "failed", "pending-1", "other@r");
  outbox("wake-intent-x2", "failed", "pending-1", "b@r", JSON.stringify({ runner: "r" }));
  outbox("wake-intent-x3", "failed", "pending-1", "b@r", JSON.stringify({ nativeRequestId: "n" }));
  outbox("wake-intent-x4", "delivered", "pending-1");
  outbox("message-x5", "failed", "pending-1");
  for (let i = 0; i < 50; i++) outbox(`wake-intent-old-${i}`, "indeterminate", "done-1");
  // Claim-override wakes: listed for a row in any state, unless settled or for another destination.
  outbox("wake-intent-claim-overridden-c1", "indeterminate", "closed-claimed");
  outbox("wake-intent-claim-overridden-c2", "pending", "pending-1");
  outbox("wake-intent-claim-overridden-c3", "delivered", "closed-claimed");
  outbox("wake-intent-claim-overridden-c4", "failed", "closed-claimed", "other@r");
  // Pending wakes the retirement step looks at.
  outbox("wake-intent-p1", "pending", "done-1");
  outbox("wake-intent-p2", "pending", "pending-1");

  const horizon = (db.prepare("SELECT MAX(rowid) AS id FROM outbox_entries").get() as { id: number }).id;
  const now = db.prepare(drain).all(0, horizon, 12, "wake-intent-", 0, horizon, 12, "wake-intent-", 500);
  const before = db.prepare(OLD_DRAIN).all(0, horizon, 500);
  expect(now).toEqual(before);
  expect((now as Array<{ outbox_id: string }>).map((r) => r.outbox_id)).toEqual(
    ["wake-intent-a1", "wake-intent-a2", "wake-intent-a3", "wake-intent-claim-overridden-c1", "wake-intent-claim-overridden-c2", "wake-intent-p2"]);
  // Paging: each batch is the next rows after the cursor, as before.
  for (const cursor of [0, 3, 60]) {
    expect(db.prepare(drain).all(cursor, horizon, 12, "wake-intent-", cursor, horizon, 12, "wake-intent-", 2))
      .toEqual(db.prepare(OLD_DRAIN).all(cursor, horizon, 2));
  }

  // The retirement step's rows, before and after: the same.
  const retiredBefore = (db.prepare(OLD_SUPERSEDED).all(horizon) as Array<{ outbox_id: string }>).map((r) => r.outbox_id);
  expect(retiredBefore).toEqual(["wake-intent-p1"]);
  const retiredNow = (db.prepare(asSelect(superseded)).all(horizon, 12, "wake-intent-", 29, "wake-intent-claim-overridden-") as Array<{ outbox_id: string }>)
    .map((r) => r.outbox_id);
  expect(retiredNow).toEqual(retiredBefore);
});
