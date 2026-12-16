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
  // Which statement a run executes: one compiled before an exact one-argument g() existed calls the variadic g().
  // Registering a function under a new argument count expires no statement, so a run reports "recompiled" only when
  // SQLite compiled the text again for it.
  const runs = (db: Database.Database) => {
    db.function("g", { varargs: true }, () => "compiled");
    const statement = db.prepare("SELECT g(v) FROM t ORDER BY v LIMIT ?");
    const first = statement.all(1);
    db.function("g", (_v: unknown) => "recompiled");
    return [first, statement.all(2), statement.all(3)].map((rows) => (rows as Array<Record<string, string>>).map((r) => Object.values(r)[0]));
  };

  it("runs the statement compiled at prepare whatever LIMIT is bound", () => {
    expect(runs(fill(new Database(":memory:")))).toEqual([["compiled"], ["recompiled", "recompiled"], ["recompiled", "recompiled", "recompiled"]]);
    expect(runs(fill(createDb()))).toEqual([["compiled"], ["compiled", "compiled"], ["compiled", "compiled", "compiled"]]);
  });

  it("returns the driver's rows and errors", () => {
    const raw = fill(new Database(":memory:"));
    const db = fill(createDb());
    const outcome = (d: Database.Database, limit: unknown) => {
      try { return d.prepare(sql).pluck().all(limit); } catch (error) { return (error as Error).message; }
    };
    for (const limit of [0, 1, 3, 10, -1, 2.5, "x", null, "2"]) expect(outcome(db, limit)).toEqual(outcome(raw, limit));
    expect(db.prepare("SELECT v FROM t ORDER BY v LIMIT ? OFFSET ?").pluck().all(2, 1)).toEqual(["b", "c"]);
    expect(db.prepare("SELECT v FROM t ORDER BY v LIMIT @n").pluck().all({ n: 2 })).toEqual(["a", "b"]);
    expect(db.prepare(sql).source).toBe(sql);
  });
});
