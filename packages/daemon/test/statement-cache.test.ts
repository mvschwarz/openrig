import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { STATEMENT_CACHE_MAX, withStatementCache } from "../src/db/statement-cache.js";

// Each SQL text is compiled once per connection; a handle never sees another handle's mode, parameters or iteration.
describe("statement cache", () => {
  const dbs: Database.Database[] = [];
  const open = () => {
    const raw = new Database(":memory:");
    let compiles = 0;
    const compile = raw.prepare.bind(raw);
    raw.prepare = ((source: string) => { compiles++; return compile(source); }) as typeof raw.prepare;
    const db = withStatementCache(raw);
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t (v) VALUES ('a'), ('b'), ('c')");
    dbs.push(db);
    return { db, compiles: () => compiles };
  };
  afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

  it("compiles a text once and reads fresh rows on every call", () => {
    const { db, compiles } = open();
    const read = () => db.prepare("SELECT v FROM t WHERE id = ?").get(1);
    expect(read()).toEqual({ v: "a" });
    db.prepare("UPDATE t SET v = 'z' WHERE id = 1").run();
    expect(read()).toEqual({ v: "z" });
    expect(compiles()).toBe(2);
  });

  it("keeps a handle's mode and parameters to itself", () => {
    const { db } = open();
    const sql = "SELECT v FROM t WHERE id = ?";
    const plucked = db.prepare(sql).pluck();
    expect(plucked.get(2)).toBe("b");
    expect(db.prepare(sql).get(2)).toEqual({ v: "b" });
    expect(plucked.get(3)).toBe("c");
    const bound = db.prepare(sql).bind(1);
    expect(bound.get()).toEqual({ v: "a" });
    expect(db.prepare(sql).get(3)).toEqual({ v: "c" });
    const expanded = db.prepare("SELECT id, v FROM t WHERE id = 1").expand();
    expect(expanded.get()).toEqual({ t: { id: 1, v: "a" } });
    expect(db.prepare("SELECT id, v FROM t WHERE id = 1").get()).toEqual({ id: 1, v: "a" });
  });

  it("runs the same text while an iteration of it is open", () => {
    const { db } = open();
    const sql = "SELECT id FROM t ORDER BY id";
    const seen: Array<[number, number]> = [];
    for (const row of db.prepare(sql).iterate() as IterableIterator<{ id: number }>) {
      seen.push([row.id, (db.prepare(sql).all() as unknown[]).length]);
    }
    expect(seen).toEqual([[1, 3], [2, 3], [3, 3]]);
    // An iteration ended early leaves the shared statement usable.
    for (const _ of db.prepare(sql).iterate()) break;
    expect(db.prepare(sql).all()).toHaveLength(3);
  });

  it("throws at prepare for SQL that doesn't compile, and compiles it once the table exists", () => {
    const { db } = open();
    expect(() => db.prepare("SELECT * FROM later")).toThrow(/no such table/);
    db.exec("CREATE TABLE later (x)");
    expect(db.prepare("SELECT count(*) AS n FROM later").get()).toEqual({ n: 0 });
  });

  it("follows a schema change in a cached statement", () => {
    const { db } = open();
    const sql = "SELECT * FROM t WHERE id = 1";
    expect(db.prepare(sql).get()).toEqual({ id: 1, v: "a" });
    db.exec("ALTER TABLE t ADD COLUMN w TEXT DEFAULT 'w'");
    expect(db.prepare(sql).get()).toEqual({ id: 1, v: "a", w: "w" });
  });

  it("throws at prepare when a cached text no longer compiles after a schema change, here or on another connection", () => {
    const { db } = open();
    db.exec("CREATE TABLE gone (n)");
    expect(db.prepare("SELECT * FROM gone").all()).toEqual([]);
    db.exec("DROP TABLE gone");
    expect(() => db.prepare("SELECT * FROM gone")).toThrow(/no such table: gone/);
    db.exec("CREATE TEMP TABLE scratch (n)");
    expect(db.prepare("SELECT * FROM scratch").all()).toEqual([]);
    db.exec("DROP TABLE scratch");
    expect(() => db.prepare("SELECT * FROM scratch")).toThrow(/no such table: scratch/);
  });

  it("matches the driver when another connection changes the schema", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stmt-cache-"));
    try {
      const file = path.join(dir, "db.sqlite");
      const db = withStatementCache(new Database(file));
      const raw = new Database(file);
      dbs.push(db, raw);
      db.exec("CREATE TABLE shared (n)");
      expect(db.prepare("SELECT * FROM shared").all()).toEqual([]);
      expect(raw.prepare("SELECT * FROM shared").all()).toEqual([]);
      const other = new Database(file);
      other.exec("DROP TABLE shared");
      other.close();
      // The driver compiles against the schema it last read, so it prepares and fails at the run: the cache does too.
      for (const conn of [raw, db]) {
        const statement = conn.prepare("SELECT * FROM shared");
        expect(() => statement.all()).toThrow(/no such table: shared/);
        expect(() => conn.prepare("SELECT * FROM shared")).toThrow(/no such table: shared/);
      }
    } finally {
      for (const db of dbs.splice(0)) db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("throws at prepare on a closed connection", () => {
    const { db } = open();
    expect(db.prepare("SELECT 1").get()).toEqual({ 1: 1 });
    dbs.splice(dbs.indexOf(db), 1);
    db.close();
    expect(() => db.prepare("SELECT 1")).toThrow(/not open/);
  });

  it("gives a statement prepared after a change of connection default that default, and keeps earlier ones as they were", () => {
    const { db } = open();
    const before = db.prepare("SELECT 1 AS n");
    expect(typeof (before.get() as { n: unknown }).n).toBe("number");
    expect(db.defaultSafeIntegers(true)).toBe(db);
    expect(typeof (db.prepare("SELECT 1 AS n").get() as { n: unknown }).n).toBe("bigint");
    expect(typeof (before.get() as { n: unknown }).n).toBe("number");
    db.defaultSafeIntegers(false);
    expect(typeof (db.prepare("SELECT 1 AS n").get() as { n: unknown }).n).toBe("number");
  });

  it("compiles a handle's own statement under the defaults the handle was prepared with", () => {
    const { db } = open();
    const sql = "SELECT 1 AS n";
    const configured = db.prepare(sql);
    const bound = db.prepare("SELECT ? AS n");
    const iterating = db.prepare(sql);
    const during = db.prepare(sql);
    expect(configured.get()).toEqual({ n: 1 });
    db.defaultSafeIntegers(true);
    // A mode, bound parameters or the shared statement being busy give a handle its own statement: still the old mode.
    expect(typeof configured.pluck().get()).toBe("number");
    expect(typeof (bound.bind(2).get() as { n: unknown }).n).toBe("number");
    for (const _ of iterating.iterate()) expect(typeof (during.get() as { n: unknown }).n).toBe("number");
    // And the other way: a handle prepared under the new default keeps it after the default is turned off.
    const later = db.prepare(sql);
    db.defaultSafeIntegers(false);
    expect(typeof later.pluck().get()).toBe("bigint");
  });

  it("keeps at most STATEMENT_CACHE_MAX texts", () => {
    const { db, compiles } = open();
    for (let i = 0; i <= STATEMENT_CACHE_MAX; i++) db.prepare(`SELECT ${i}`);
    const before = compiles();
    db.prepare(`SELECT ${STATEMENT_CACHE_MAX}`); // newest: still kept
    expect(compiles()).toBe(before);
    db.prepare("SELECT 0"); // oldest: dropped
    expect(compiles()).toBe(before + 1);
  });

  it("is installed on the daemon's connection, over the timing wrapper", () => {
    const db = createDb();
    dbs.push(db);
    const a = db.prepare("SELECT 1 AS one");
    expect(a.get()).toEqual({ one: 1 });
    expect(a.reader).toBe(true);
    expect(a.source).toBe("SELECT 1 AS one");
    expect(db.prepare("CREATE TABLE IF NOT EXISTS x (y)").reader).toBe(false);
  });
});
