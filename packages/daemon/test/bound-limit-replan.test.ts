import { describe, it, expect, afterEach } from "vitest";
import Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { boundLimitsUnplanned } from "../src/db/bound-limit.js";

describe("boundLimitsUnplanned", () => {
  it("adds a plus to each parameter that is a LIMIT operand", () => {
    expect(boundLimitsUnplanned("SELECT * FROM t ORDER BY id LIMIT ?")).toBe("SELECT * FROM t ORDER BY id LIMIT +?");
    expect(boundLimitsUnplanned("SELECT * FROM t limit @n")).toBe("SELECT * FROM t limit +@n");
    expect(boundLimitsUnplanned("SELECT * FROM t LIMIT :n OFFSET $o")).toBe("SELECT * FROM t LIMIT +:n OFFSET +$o");
    expect(boundLimitsUnplanned("SELECT * FROM t LIMIT ?2, ?3")).toBe("SELECT * FROM t LIMIT +?2, +?3");
    expect(boundLimitsUnplanned("SELECT * FROM t LIMIT /* n */\n  ?")).toBe("SELECT * FROM t LIMIT /* n */\n  +?");
    expect(boundLimitsUnplanned("SELECT (SELECT id FROM t LIMIT ?) AS a, (SELECT id FROM u LIMIT ?) AS b"))
      .toBe("SELECT (SELECT id FROM t LIMIT +?) AS a, (SELECT id FROM u LIMIT +?) AS b");
  });

  it("leaves every other text as written", () => {
    for (const sql of [
      "SELECT * FROM t WHERE id = ?",
      "SELECT * FROM t LIMIT 5",
      "SELECT * FROM t LIMIT 5 OFFSET ?",
      "SELECT * FROM t LIMIT +?",
      "SELECT * FROM t LIMIT (? + 1)",
      "SELECT 'LIMIT ?' AS s FROM t",
      "SELECT \"limit\" FROM t WHERE \"limit\" = ?",
      "SELECT rate_limit FROM t WHERE rate_limit > ?",
      "SELECT * FROM t -- LIMIT ?\n",
      "SELECT * FROM t /* LIMIT ? */",
      "SELECT [limit] FROM t WHERE x = ?",
    ]) expect(boundLimitsUnplanned(sql)).toBe(sql);
  });
});

// The connection's statements keep the plan they were compiled with when a LIMIT is bound, so a new binding doesn't
// expire them and recompile on the next step, and they return what the driver returns.
describe("a bound LIMIT on the daemon's connection", () => {
  const dbs: Database.Database[] = [];
  afterEach(() => { for (const db of dbs.splice(0)) db.close(); });
  const fill = (db: Database.Database) => {
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); CREATE INDEX t_v ON t(v)");
    const insert = db.prepare("INSERT INTO t (v) VALUES (?)");
    for (const v of ["d", "b", "e", "a", "c"]) insert.run(v);
    dbs.push(db);
    return db;
  };
  const sql = "SELECT v FROM t ORDER BY v LIMIT ?";
  // Which statement each run of a shared (default-mode) statement executes: one compiled before an exact one-argument
  // g() existed calls the variadic g(). Registering a function under a new argument count expires no statement, so a
  // run reports "recompiled" only when SQLite compiled the text again for it.
  const runs = (db: Database.Database, text: string, bindings: unknown[][]) => {
    db.function("g", { varargs: true }, () => "compiled");
    const statement = db.prepare(text);
    const first = statement.all(...bindings[0]!);
    db.function("g", (_v: unknown) => "recompiled");
    return [first, ...bindings.slice(1).map((b) => statement.all(...b))]
      .map((rows) => (rows as Array<Record<string, string>>).map((r) => Object.values(r)[0]));
  };
  // Each LIMIT form, with bindings whose runs return 1, 2 and 3 rows.
  const forms: Array<[string, unknown[][]]> = [
    ["SELECT g(v) FROM t ORDER BY v LIMIT ?", [[1], [2], [3]]],
    ["SELECT g(v) FROM t ORDER BY v LIMIT ? OFFSET ?", [[1, 0], [2, 1], [3, 2]]],
    ["SELECT g(v) FROM t ORDER BY v LIMIT ?, ?", [[0, 1], [1, 2], [2, 3]]],
    ["SELECT g(v) FROM t ORDER BY v LIMIT @n", [[{ n: 1 }], [{ n: 2 }], [{ n: 3 }]]],
    ["SELECT g(v) FROM t ORDER BY v LIMIT :n OFFSET $o", [[{ n: 1, o: 0 }], [{ n: 2, o: 1 }], [{ n: 3, o: 2 }]]],
  ];

  it("runs the shared statement compiled at prepare whatever LIMIT is bound, in each LIMIT form", () => {
    for (const [text, bindings] of forms) {
      // The driver compiles each of these again when a new LIMIT is bound; the daemon's shared statement doesn't.
      expect(runs(fill(new Database(":memory:")), text, bindings)).toEqual([["compiled"], ["recompiled", "recompiled"], ["recompiled", "recompiled", "recompiled"]]);
      expect(runs(fill(createDb()), text, bindings)).toEqual([["compiled"], ["compiled", "compiled"], ["compiled", "compiled", "compiled"]]);
    }
  });

  it("returns the driver's rows and errors from the shared statement", () => {
    const raw = fill(new Database(":memory:"));
    const db = fill(createDb());
    const outcome = (d: Database.Database, text: string, ...args: unknown[]) => {
      try { return (d.prepare(text).all(...args) as Array<{ v: string }>).map((r) => r.v); } catch (error) { return (error as Error).message; }
    };
    for (const limit of [0, 1, 3, 10, -1, 2.5, "x", null, "2"]) expect(outcome(db, sql, limit)).toEqual(outcome(raw, sql, limit));
    for (const [limit, offset] of [[2, 1], [10, 3], [-1, 4], [1, "x"]]) {
      const text = "SELECT v FROM t ORDER BY v LIMIT ? OFFSET ?";
      expect(outcome(db, text, limit, offset)).toEqual(outcome(raw, text, limit, offset));
    }
    expect(outcome(db, "SELECT v FROM t ORDER BY v LIMIT ? OFFSET ?", 2, 1)).toEqual(["b", "c"]);
    expect(outcome(db, "SELECT v FROM t ORDER BY v LIMIT @n", { n: 2 })).toEqual(["a", "b"]);
    expect(outcome(db, "SELECT v FROM t ORDER BY v LIMIT @n", { n: "x" })).toEqual(outcome(raw, "SELECT v FROM t ORDER BY v LIMIT @n", { n: "x" }));
    expect(db.prepare(sql).source).toBe(sql);
  });

  it("returns the driver's rows and errors from a handle's own statement", () => {
    const raw = fill(new Database(":memory:"));
    const db = fill(createDb());
    const outcome = (d: Database.Database, limit: unknown) => {
      try { return d.prepare(sql).pluck().all(limit); } catch (error) { return (error as Error).message; }
    };
    for (const limit of [0, 1, 3, 10, -1, 2.5, "x", null, "2"]) expect(outcome(db, limit)).toEqual(outcome(raw, limit));
    expect(db.prepare("SELECT v FROM t ORDER BY v LIMIT @n").pluck().all({ n: 2 })).toEqual(["a", "b"]);
  });
});
