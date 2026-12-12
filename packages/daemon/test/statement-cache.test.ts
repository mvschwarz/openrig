import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { STATEMENT_CACHE_MAX, attachesDatabase, withStatementCache } from "../src/db/statement-cache.js";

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

  it("prepares as the driver does, uncached, when the schema cookies can't be read", () => {
    // A cookie read can fail where a prepare wouldn't (a busy timeout or an I/O error on the read): injected here at
    // the driver's Statement.get, which the cache takes at setup for its own reads.
    const raw = new Database(":memory:");
    const proto = Object.getPrototypeOf(raw.prepare("SELECT 1")) as { get: (...args: unknown[]) => unknown };
    let failCookies = false;
    const original = proto.get;
    const spy = vi.spyOn(proto, "get").mockImplementation(function (this: Database.Statement, ...args: unknown[]) {
      if (failCookies && this.source.includes("schema_version")) throw new Error("SQLITE_BUSY: database is locked");
      return original.apply(this, args);
    });
    try {
      const db = withStatementCache(raw);
      dbs.push(db);
      db.exec("CREATE TABLE t (v); INSERT INTO t VALUES ('a')");
      failCookies = true;
      expect(db.prepare("SELECT v FROM t").get()).toEqual({ v: "a" });
      db.exec("DROP TABLE t");
      expect(() => db.prepare("SELECT v FROM t")).toThrow(/no such table: t/);
    } finally {
      spy.mockRestore();
    }
  });

  it("drops a cached statement on any failure, so the prepare after it throws as the driver's would", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stmt-cache-"));
    try {
      const file = path.join(dir, "db.sqlite");
      const db = withStatementCache(new Database(file));
      dbs.push(db);
      const dropElsewhere = (table: string) => { const other = new Database(file); other.exec(`DROP TABLE ${table}`); other.close(); };
      // A handle's own statement fails.
      db.exec("CREATE TABLE a (n); CREATE TABLE b (n)");
      expect(db.prepare("SELECT n FROM a").all()).toEqual([]);
      dropElsewhere("a");
      const plucked = db.prepare("SELECT n FROM a").pluck();
      expect(() => plucked.all()).toThrow(/no such table: a/);
      expect(() => db.prepare("SELECT n FROM a")).toThrow(/no such table: a/);
      // An iteration fails at its first step.
      expect(db.prepare("SELECT n FROM b").all()).toEqual([]);
      dropElsewhere("b");
      const rows = db.prepare("SELECT n FROM b").iterate();
      expect(() => rows.next()).toThrow(/no such table: b/);
      expect(() => db.prepare("SELECT n FROM b")).toThrow(/no such table: b/);
    } finally {
      for (const db of dbs.splice(0)) db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("forwards the driver's other Statement functions, toString included", () => {
    const { db } = open();
    const statement = db.prepare("SELECT v FROM t");
    expect(statement.toString()).toBe("SELECT v FROM t");
    const unbound = statement.toString;
    expect(unbound()).toBe("SELECT v FROM t");
    expect(`${statement}`).toBe("SELECT v FROM t");
  });

  it("reports busy for the handle whose iteration is open, not its siblings", () => {
    const { db } = open();
    const sql = "SELECT id FROM t ORDER BY id";
    const iterating = db.prepare(sql);
    const sibling = db.prepare(sql);
    const rows = iterating.iterate();
    rows.next();
    expect(iterating.busy).toBe(true);
    expect(sibling.busy).toBe(false);
    rows.return!();
    expect(iterating.busy).toBe(false);
    for (const _ of iterating.iterate()) { /* to the end */ }
    expect(iterating.busy).toBe(false);
  });

  it("lets a mode or parameters be set after a drop or close, and fails at the run, as the driver does", () => {
    const { db } = open();
    db.exec("CREATE TABLE soon_gone (n)");
    const plucked = db.prepare("SELECT n FROM soon_gone WHERE n = ?");
    const bound = db.prepare("SELECT n AS b FROM soon_gone WHERE n = ?");
    const expanded = db.prepare("SELECT n AS e FROM soon_gone WHERE n = ?");
    const raw = Object.getPrototypeOf(db).prepare.call(db, "SELECT n AS r FROM soon_gone WHERE n = ?") as Database.Statement;
    db.exec("DROP TABLE soon_gone");
    expect(() => raw.pluck()).not.toThrow();
    expect(() => plucked.pluck()).not.toThrow();
    expect(() => bound.bind(1)).not.toThrow();
    expect(() => plucked.get(1)).toThrow(/no such table: soon_gone/);
    expect(() => bound.get()).toThrow(/no such table: soon_gone/);
    expect(() => raw.get(1)).toThrow(/no such table: soon_gone/);
    dbs.splice(dbs.indexOf(db), 1);
    db.close();
    expect(() => expanded.expand()).not.toThrow();
    expect(() => expanded.get(1)).toThrow(/not open/);
  });

  it("binds the values given at bind(), checks them there, and reports a setter's error at the setter", () => {
    const { db } = open();
    db.exec("CREATE TABLE later (n)");
    const sql = "SELECT ? AS n FROM later";
    const statement = db.prepare(sql);
    const named = db.prepare("SELECT $v AS n FROM later");
    db.exec("DROP TABLE later");
    const values = [1];
    statement.bind(values);
    values[0] = 2;
    const params = { v: 1 };
    // A second handle of a text whose statement is already taken can't be compiled now: see the next test.
    db.exec("CREATE TABLE later (n); INSERT INTO later VALUES (0)");
    named.bind(params);
    params.v = 2;
    expect(statement.get()).toEqual({ n: 1 });
    expect(named.get()).toEqual({ n: 1 });
    // The driver's setter-time checks: too many values, binding twice, a mode for a statement that returns no data.
    expect(() => db.prepare("SELECT ? AS n").bind(1, 2)).toThrow(RangeError);
    const once = db.prepare("SELECT ? AS n").bind(1);
    expect(() => once.bind(1)).toThrow(/only be invoked once/);
    expect(() => db.prepare("DELETE FROM later").pluck()).toThrow(/only for statements that return data/);
  });

  it("keeps one limit: only the first handle of a text configured after it stops compiling takes the prepared statement", () => {
    const { db } = open();
    db.exec("CREATE TABLE gone_twice (n)");
    const sql = "SELECT n FROM gone_twice";
    const first = db.prepare(sql);
    const second = db.prepare(sql);
    db.exec("DROP TABLE gone_twice");
    expect(() => first.pluck()).not.toThrow();
    // The driver's second statement would take the mode and fail at the run; here the compile error comes at the setter.
    expect(() => second.pluck()).toThrow(/no such table: gone_twice/);
    expect(() => first.get()).toThrow(/no such table: gone_twice/);
  });

  it("stops reusing statements once a database is attached, since the cookies cover only main and temp", () => {
    const { db, compiles } = open();
    db.exec("ATTACH ':memory:' AS aux; CREATE TABLE aux.x (n)");
    expect(db.prepare("SELECT n FROM aux.x").all()).toEqual([]);
    db.exec("DROP TABLE aux.x");
    expect(() => db.prepare("SELECT n FROM aux.x")).toThrow(/no such table: aux.x/);
    const before = compiles();
    db.prepare("SELECT v FROM t");
    db.prepare("SELECT v FROM t");
    expect(compiles()).toBe(before + 2);
  });

  it("sees an ATTACH behind comments, and takes no ATTACH from a name or a string", () => {
    expect(attachesDatabase("/* note */ ATTACH ':memory:' AS aux")).toBe(true);
    expect(attachesDatabase("-- note\nattach ':memory:' AS aux")).toBe(true);
    expect(attachesDatabase("SELECT 1; /* a */ -- b\n  ATTACH ':memory:' AS aux")).toBe(true);
    expect(attachesDatabase("SELECT attachment_type FROM bindings")).toBe(false);
    expect(attachesDatabase("SELECT 'x; attach' AS s, \"attach\" FROM t")).toBe(false);
    expect(attachesDatabase("SELECT '--'; ATTACH ':memory:' AS aux")).toBe(true);
    const { db } = open();
    db.prepare("/* aux */ ATTACH ':memory:' AS aux").run();
    db.exec("CREATE TABLE aux.y (n)");
    expect(db.prepare("SELECT n FROM aux.y").all()).toEqual([]);
    db.exec("DROP TABLE aux.y");
    expect(() => db.prepare("SELECT n FROM aux.y")).toThrow(/no such table: aux.y/);
  });

  it("ends a failed iteration's hold, so a sibling's iteration doesn't make it read busy", () => {
    const { db } = open();
    db.function("fail_on", (id: number) => { if (id === 2) throw new Error("step failed"); return id; });
    const sql = "SELECT fail_on(id) AS x FROM t ORDER BY id";
    // Both handles run the one shared statement: the sibling was prepared before the failure dropped it from the cache.
    const handleA = db.prepare(sql);
    const handleB = db.prepare(sql);
    const iterA = handleA.iterate();
    iterA.next();
    expect(() => iterA.next()).toThrow(/step failed/);
    expect(handleA.busy).toBe(false);
    const iterB = handleB.iterate();
    iterB.next();
    expect(handleA.busy).toBe(false);
    expect(handleB.busy).toBe(true);
    iterB.return!();
  });

  it("tracks an ATTACH prepared while the schema cookies can't be read (a real lock)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stmt-cache-"));
    try {
      const file = path.join(dir, "db.sqlite");
      const db = withStatementCache(new Database(file, { timeout: 0 }));
      dbs.push(db);
      db.exec("CREATE TABLE t (n)");
      const other = new Database(file);
      other.exec("BEGIN EXCLUSIVE");
      // The cookie read is refused under the lock; the prepare is the driver's own, and its ATTACH is still seen.
      expect(() => db.prepare("PRAGMA main.schema_version").get()).toThrow(/locked|busy/i);
      const attach = db.prepare("ATTACH ':memory:' AS aux");
      other.exec("COMMIT");
      other.close();
      attach.run();
      db.exec("CREATE TABLE aux.x (n)");
      expect(db.prepare("SELECT n FROM aux.x").all()).toEqual([]);
      db.exec("DROP TABLE aux.x");
      expect(() => db.prepare("SELECT n FROM aux.x")).toThrow(/no such table: aux.x/);
    } finally {
      for (const db of dbs.splice(0)) db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stays busy while its iteration of the shared statement is open, whatever else the handle runs", () => {
    const { db } = open();
    const sql = "SELECT id FROM t ORDER BY id";
    const read = db.prepare(sql);
    const rows = read.iterate();
    rows.next();
    expect(read.get()).toEqual({ id: 1 }); // runs on the handle's own statement
    expect(read.busy).toBe(true);
    expect(rows.next().value).toEqual({ id: 2 });
    rows.return!();
    expect(read.busy).toBe(false);
    const configured = db.prepare(sql);
    const open2 = configured.iterate();
    open2.next();
    configured.pluck();
    expect(configured.busy).toBe(true);
    open2.return!();
    expect(configured.busy).toBe(false);
  });

  it("keeps a later iteration's hold when a finished one is called again", () => {
    const { db } = open();
    const read = db.prepare("SELECT id FROM t ORDER BY id");
    const first = read.iterate();
    for (;;) if (first.next().done) break;
    const second = read.iterate();
    second.next();
    expect(read.busy).toBe(true);
    first.next();
    first.return!();
    expect(read.busy).toBe(true);
    second.return!();
    expect(read.busy).toBe(false);
  });

  it("shows an unbound handle's own text, not a sibling's bound values, after the sibling took the statement", () => {
    const { db } = open();
    db.exec("CREATE TABLE named (n)");
    const sql = "SELECT $v AS n FROM named";
    const adopter = db.prepare(sql);
    const sibling = db.prepare(sql);
    db.exec("DROP TABLE named");
    adopter.bind({ v: 123 });
    expect(String(adopter)).toBe("SELECT 123.0 AS n FROM named");
    expect(String(sibling)).toBe(sql);
    expect(sibling.toString()).toBe(sql);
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
