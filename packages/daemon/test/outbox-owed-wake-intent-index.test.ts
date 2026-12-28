// When a returned result's wake is claimed, the wake-intent drain gathers the destination's other owed wake intents for
// the same return inside the claim's transaction. Read through the destination index, that walked every outbox entry ever
// sent to the destination and sorted the owed wake intents among them. Migration 238's partial index lists only owed wake
// intents per destination, in outbox_id order. These cells pin the condition, the plan and the answers.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { WAKE_INTENT_PREFIX } from "../src/domain/outbox-handler.js";
import { OWED_WAKE_INTENT_ROWS, WAKE_INTENT_GROUP_PEERS_SQL } from "../src/domain/queue-repository.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

// The read as it was before 238, with the prefix bound: the answers must not change.
const PREVIOUS_PEERS_SQL = `SELECT outbox_id FROM outbox_entries
          WHERE delivery_state IN ('pending','failed','indeterminate') AND destination_session = ? AND substr(outbox_id, 1, ?) = ?
          AND EXISTS (SELECT 1 FROM json_each(outbox_entries.tags) WHERE value = ?)
          ORDER BY outbox_id`;

const plan = (db: Database.Database) =>
  (db.prepare(`EXPLAIN QUERY PLAN ${WAKE_INTENT_GROUP_PEERS_SQL}`).all("seat@r", "queue:return:q1") as Array<{ detail: string }>)
    .map((r) => r.detail).join(" | ");

describe("migration 238: the group claim's peers read covers only the destination's owed wake intents", () => {
  let db: Database.Database;
  beforeEach(() => { db = createAllMigrationsTestDb(); });
  afterEach(() => { db.close(); });

  it("keeps the index condition byte-identical to OWED_WAKE_INTENT_ROWS, whose length matches the prefix", () => {
    const index = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'idx_outbox_entries_owed_wake_intent'").get() as { sql: string } | undefined;
    expect(index?.sql).toContain(`WHERE ${OWED_WAKE_INTENT_ROWS}`);
    expect(OWED_WAKE_INTENT_ROWS).toContain(`substr(outbox_id, 1, ${WAKE_INTENT_PREFIX.length}) = '${WAKE_INTENT_PREFIX}'`);
  });

  it("plans through the partial index in outbox_id order, with no sort and not through the destination index", () => {
    const details = plan(db);
    expect(details).toContain("idx_outbox_entries_owed_wake_intent (destination_session=?)");
    expect(details).not.toContain("idx_outbox_entries_destination");
    expect(details).not.toContain("TEMP B-TREE");
  });

  it("returns the same peers, in the same order, as the read before 238, with and without the index", () => {
    const insert = db.prepare(`INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, ts_dispatched, delivery_state, tags)
      VALUES (?, 'sender@r', ?, 'b', '2026-01-01T00:00:00Z', ?, ?)`);
    const states = ["pending", "failed", "indeterminate", "delivered", "sending", "retained", "retired"];
    const prefixes = [WAKE_INTENT_PREFIX, `${WAKE_INTENT_PREFIX}claim-overridden-`, "held-sender-notice-", "wake-intent", "x-"];
    const tagSets = [["queue:return:q1"], ["queue:return:q1", "other"], ["queue:return:q2"], [], null, ["queue:return:q1x"]];
    let n = 0;
    for (const destination of ["seat@r", "other@r"]) {
      for (const state of states) for (const prefix of prefixes) for (const tags of tagSets) {
        // Ids out of insertion order, so the answer's order comes from ORDER BY, not rowid.
        insert.run(`${prefix}${String((n++ * 7919) % 1000).padStart(4, "0")}-${n}`, destination, state, tags === null ? null : JSON.stringify(tags));
      }
    }
    const previous = (destination: string, tag: string) =>
      (db.prepare(PREVIOUS_PEERS_SQL).all(destination, WAKE_INTENT_PREFIX.length, WAKE_INTENT_PREFIX, tag) as Array<{ outbox_id: string }>).map((r) => r.outbox_id);
    const current = (destination: string, tag: string) =>
      (db.prepare(WAKE_INTENT_GROUP_PEERS_SQL).all(destination, tag) as Array<{ outbox_id: string }>).map((r) => r.outbox_id);
    const cases: Array<[string, string]> = [["seat@r", "queue:return:q1"], ["seat@r", "queue:return:q2"], ["other@r", "queue:return:q1"], ["none@r", "queue:return:q1"]];
    const indexed = cases.map(([d, t]) => current(d, t));
    // 3 owed states x 2 wake-intent prefixes x 2 tag sets carrying q1.
    expect(indexed[0]).toHaveLength(12);
    expect(indexed[0]).toEqual([...indexed[0]!].sort());
    for (const [i, [d, t]] of cases.entries()) expect(indexed[i]).toEqual(previous(d, t));
    db.exec("DROP INDEX idx_outbox_entries_owed_wake_intent");
    expect(plan(db)).toContain("idx_outbox_entries_destination");
    for (const [i, [d, t]] of cases.entries()) expect(current(d, t)).toEqual(indexed[i]);
  });
});
