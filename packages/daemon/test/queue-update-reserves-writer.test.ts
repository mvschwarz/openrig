// `rig queue update` and `rig queue block` run QueueRepository.update, a transaction that reads the row, then writes.
// Opened deferred, it took its read snapshot first; a commit on another connection between that read and the first write
// (the lifecycle heartbeat writes on its own connection) then failed the update with "database is locked"
// (SQLITE_BUSY_SNAPSHOT, which no busy timeout waits out). The update now reserves the writer first, as #4665 did for rig
// startup and teardown. This cell commits on a second connection at the update's first read.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";

describe("a queue update survives another connection's commit during it", () => {
  let home: string;
  let db: Database.Database;
  let other: Database.Database;
  let queue: QueueRepository;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "queue-update-writer-"));
    const file = join(home, "state.sqlite");
    db = createDb(file);
    migrate(db, ALL_MIGRATIONS);
    other = new Database(file, { timeout: 0 });
    other.exec("CREATE TABLE beat (n INTEGER)");
    queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true } as never);
  });
  afterEach(() => {
    db.close();
    other.close();
    rmSync(home, { recursive: true, force: true });
  });

  it("parks the row when a commit on another connection lands after the update's first read", async () => {
    const item = await queue.create({ sourceSession: "a@r", destinationSession: "b@r", body: "work", nudge: false } as never);
    const proto = Object.getPrototypeOf(db.prepare("SELECT 1")) as { get: (...args: unknown[]) => unknown };
    const get = proto.get;
    let interleaved: "committed" | "busy" | null = null;
    proto.get = function (this: { database: Database.Database }, ...args: unknown[]) {
      const value = get.apply(this, args);
      if (interleaved === null && this.database === db && db.inTransaction) {
        try {
          other.prepare("INSERT INTO beat VALUES (1)").run();
          interleaved = "committed";
        } catch (error) {
          if ((error as { code?: string }).code !== "SQLITE_BUSY") throw error;
          interleaved = "busy";
        }
      }
      return value;
    };
    try {
      const parked = queue.update({ qitemId: item.qitemId, actorSession: "b@r", state: "blocked", blockedOn: "c@r" } as never);
      expect(parked.state).toBe("blocked");
    } finally {
      proto.get = get;
    }
    // The other connection's write met a held writer and waited its turn, rather than committing under the update's snapshot.
    expect(interleaved).toBe("busy");
    expect(() => other.prepare("INSERT INTO beat VALUES (2)").run()).not.toThrow();
  });
});
