// The daemon's connection reserves the writer when a transaction begins (createDb in connection.ts). The
// lifecycle heartbeat writes on its own connection; a deferred read-then-write transaction met a heartbeat commit
// between its read and its write as SQLITE_BUSY_SNAPSHOT ("database is locked"), after its callback had run up to the
// write. These cells use a second connection in place of the heartbeat.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";

describe("a createDb connection's transactions reserve the writer by default", () => {
  let home: string;
  let db: Database.Database;
  let other: Database.Database;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "writer-reserved-"));
    const file = join(home, "state.sqlite");
    db = createDb(file);
    db.exec("CREATE TABLE t (k TEXT PRIMARY KEY, v INTEGER); INSERT INTO t VALUES ('a', 0); CREATE TABLE beat (n INTEGER)");
    other = new Database(file, { timeout: 0 });
  });
  afterEach(() => {
    db.close();
    other.close();
    rmSync(home, { recursive: true, force: true });
  });

  /** Reads, lets the other connection try to commit, then writes. Returns what the other connection's write met. */
  function readOtherWrite(txn: (fn: () => string) => () => string): { met: string; ran: number } {
    let ran = 0;
    const met = txn(() => {
      ran++;
      db.prepare("SELECT v FROM t WHERE k = 'a'").get();
      let met = "committed";
      try { other.prepare("INSERT INTO beat VALUES (1)").run(); } catch (e) { met = (e as { code?: string }).code ?? "error"; }
      db.prepare("UPDATE t SET v = v + 1 WHERE k = 'a'").run();
      return met;
    })();
    return { met, ran };
  }

  it("a read-then-write transaction survives another connection's write between its read and its write", () => {
    const { met, ran } = readOtherWrite((fn) => db.transaction(fn));
    expect(met).toBe("SQLITE_BUSY"); // the other connection met a held writer instead of committing under the snapshot
    expect(ran).toBe(1);
    expect((db.prepare("SELECT v FROM t").get() as { v: number }).v).toBe(1);
  });

  it("an explicit .deferred() keeps the old behaviour: the other commit lands and the write fails", () => {
    expect(() => readOtherWrite((fn) => db.transaction(fn).deferred)).toThrow(/database is locked/);
    expect((db.prepare("SELECT v FROM t").get() as { v: number }).v).toBe(0);
  });

  it("when the writer is held elsewhere, the transaction fails at BEGIN, before its callback runs", () => {
    db.pragma("busy_timeout = 0");
    other.exec("BEGIN IMMEDIATE");
    let ran = 0;
    expect(() => db.transaction(() => { ran++; db.prepare("UPDATE t SET v = 9").run(); })()).toThrow(/database is locked/);
    expect(ran).toBe(0);
    other.exec("ROLLBACK");
  });

  it("nested transactions stay savepoints, and .immediate/.deferred/.exclusive are still offered", () => {
    const outer = db.transaction(() => {
      db.transaction(() => { db.prepare("UPDATE t SET v = 5").run(); })();
      expect(db.inTransaction).toBe(true);
    });
    expect(typeof outer.deferred).toBe("function");
    expect(typeof outer.immediate).toBe("function");
    expect(typeof outer.exclusive).toBe("function");
    outer();
    expect((db.prepare("SELECT v FROM t").get() as { v: number }).v).toBe(5);
  });
});
