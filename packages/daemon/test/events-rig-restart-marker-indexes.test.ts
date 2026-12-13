import { describe, it, expect, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { readSeatPoolHold } from "../src/domain/seat-pool-executor.js";

const STOPPED = "SELECT seq FROM events WHERE rig_id = ? AND type = 'rig.stopped' ORDER BY seq DESC LIMIT 1";
const STARTED = "SELECT seq FROM events WHERE rig_id = ? AND type = 'restore.started' ORDER BY seq DESC LIMIT 1";

// A rig's latest rig.stopped / restore.started is one seek of its own partial index, not a walk of the rig's history.
describe("rig restart-marker event indexes (227)", () => {
  let db: Database.Database;
  afterEach(() => db.close());

  const plan = (sql: string) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("r") as Array<{ detail: string }>).map(r => r.detail).join(" | ");
  const add = (rig: string, type: string) =>
    Number(db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, NULL, ?, '{}')").run(rig, type).lastInsertRowid);

  it("reads each marker from its own index", () => {
    db = createFullTestDb();
    expect(plan(STOPPED)).toMatch(/COVERING INDEX idx_events_rig_stopped_rig_seq \(rig_id=\?\)/);
    expect(plan(STARTED)).toMatch(/COVERING INDEX idx_events_restore_started_rig_seq \(rig_id=\?\)/);
  });

  it("leaves the seat pool's hold read as it was", () => {
    db = createFullTestDb();
    for (let i = 0; i < 50; i++) add("r", "agent.activity");
    expect(readSeatPoolHold(db, "r")).toEqual({ stoppedSeq: null, seatsLaunchedSeq: null, unfinishedRestoreSeq: null });
    const started = add("r", "restore.started");
    add("other", "restore.completed");
    expect(readSeatPoolHold(db, "r")).toEqual({ stoppedSeq: null, seatsLaunchedSeq: null, unfinishedRestoreSeq: started });
    add("r", "restore.completed");
    expect(readSeatPoolHold(db, "r").unfinishedRestoreSeq).toBeNull();
    const stopped = add("r", "rig.stopped");
    add("other", "rig.stopped");
    expect(readSeatPoolHold(db, "r")).toEqual({ stoppedSeq: stopped, seatsLaunchedSeq: null, unfinishedRestoreSeq: null });
    const launched = add("r", "restore.subset_completed");
    expect(readSeatPoolHold(db, "r")).toEqual({ stoppedSeq: stopped, seatsLaunchedSeq: launched, unfinishedRestoreSeq: null });
  });
});
