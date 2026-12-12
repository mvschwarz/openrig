// Each wake-ladder tick lists the seats that handed routed work on in the last hour. Read through the state index, the
// `done` arm of that filter walked every closed row in the queue. The routed-rows partial index (migration 172) holds only
// rows with a return route, so the read covers those rows alone. These cells pin the plan and the answer.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { HANDED_ON_ROUTED_SEATS_SQL } from "../src/domain/queue-wake-ladder.js";
import { HANDED_ON_STATE_SQL } from "../src/domain/return-route.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const PREVIOUS_SQL = `SELECT DISTINCT destination_session AS seat FROM queue_items WHERE ${HANDED_ON_STATE_SQL}
      AND return_route IS NOT NULL AND ts_updated >= ?`;

describe("the wake ladder's handed-on seat read covers only routed rows", () => {
  let db: Database.Database;
  beforeEach(() => { db = createAllMigrationsTestDb(); });
  afterEach(() => { db.close(); });

  let n = 0;
  function row(seat: string, state: string, opts: { closure?: string; route?: string | null; updated: string }): void {
    db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority,
        tags, body, closure_reason, return_route) VALUES (?, ?, ?, 'a@r', ?, ?, 'routine', '[]', 'body', ?, ?)`)
      .run(`qitem-handed-${++n}`, opts.updated, opts.updated, seat, state, opts.closure ?? null,
        opts.route === undefined ? "person@host" : opts.route);
  }

  it("plans through idx_queue_items_open_routed, never the state index or a scan", () => {
    const details = (db.prepare(`EXPLAIN QUERY PLAN ${HANDED_ON_ROUTED_SEATS_SQL}`).all("2026-01-01T00:00:00Z") as Array<{ detail: string }>)
      .map((r) => r.detail).join(" | ");
    expect(details).toContain("idx_queue_items_open_routed");
    expect(details).not.toContain("idx_queue_items_state");
    expect(details).not.toContain("SCAN queue_items");
  });

  it("returns the same seats as the previous read", () => {
    const since = "2026-01-01T12:00:00Z";
    const recent = "2026-01-01T12:30:00Z";
    const old = "2026-01-01T11:00:00Z";
    row("handoff@r", "handed-off", { updated: recent });
    row("complete@r", "done", { closure: "handed_off_to", updated: recent });
    row("canceled@r", "done", { closure: "canceled", updated: recent });
    row("unrouted@r", "handed-off", { route: null, updated: recent });
    row("stale@r", "handed-off", { updated: old });
    row("open@r", "pending", { updated: recent });
    row("handoff@r", "done", { closure: "handed_off_to", updated: recent }); // DISTINCT: one seat once
    for (let i = 0; i < 200; i++) row(`closed-${i}@r`, "done", { closure: "no-follow-on", route: null, updated: recent });

    const seats = (sql: string) => (db.prepare(sql).all(since) as Array<{ seat: string }>).map((r) => r.seat).sort();
    expect(seats(HANDED_ON_ROUTED_SEATS_SQL)).toEqual(["complete@r", "handoff@r"]);
    expect(seats(HANDED_ON_ROUTED_SEATS_SQL)).toEqual(seats(PREVIOUS_SQL));
  });
});
