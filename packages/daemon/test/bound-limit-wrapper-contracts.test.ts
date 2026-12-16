import { describe, it, expect } from "vitest";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { configureSyncSiteRecorder } from "../src/domain/sync-site-wrap.js";

// A statement a caller holds shows the SQL as written, whichever wrapper path compiled it; only the cache's shared
// statements, which no caller sees, are compiled with the unplanned LIMIT (bound-limit.ts).
describe("the daemon connection's statements with a bound LIMIT", () => {
  const sql = "SELECT 1 AS v LIMIT ?";

  it("keep their source and string after ATTACH bypasses the statement cache", () => {
    const db = createDb();
    try {
      db.exec("ATTACH ':memory:' AS aux");
      const statement = db.prepare(sql);
      expect(statement.all(1)).toEqual([{ v: 1 }]);
      expect(statement.source).toBe(sql);
      expect(String(statement)).toBe(sql);
    } finally { db.close(); }
  });

  it("keep their source when the schema cookies can't be read", () => {
    const probe = new Database(":memory:");
    const proto = Object.getPrototypeOf(probe.prepare("SELECT 1")) as { get: (...args: unknown[]) => unknown };
    const get = proto.get;
    proto.get = function (this: Database.Statement, ...args: unknown[]) {
      if (this.source.startsWith("PRAGMA")) throw new Error("cookie read failed");
      return get.apply(this, args);
    };
    let db: Database.Database | undefined;
    try {
      db = createDb();
      const statement = db.prepare(sql);
      expect(statement.all(1)).toEqual([{ v: 1 }]);
      expect(statement.source).toBe(sql);
    } finally {
      proto.get = get;
      db?.close();
      probe.close();
    }
  });

  it("keep the driver's string for a handle with a mode or bound values", () => {
    const db = createDb();
    try {
      const plucked = db.prepare(sql).pluck();
      expect(plucked.all(1)).toEqual([1]);
      expect(String(plucked)).toBe(sql);
      const raw = new Database(":memory:");
      try {
        expect(String(db.prepare(sql).bind(2))).toBe(String(raw.prepare(sql).bind(2)));
      } finally { raw.close(); }
    } finally { db.close(); }
  });

  it("leave a text that isn't a string to the driver, which refuses it without converting it", () => {
    const db = createDb();
    let conversions = 0;
    try {
      const text = { toString() { conversions++; throw new Error("converted"); } };
      expect(() => db.prepare(text as unknown as string)).toThrow("Expected first argument to be a string");
      expect(conversions).toBe(0);
    } finally { db.close(); }
  });

  it("are timed under the tag of the SQL as written", () => {
    const db = createDb();
    const seen: string[] = [];
    configureSyncSiteRecorder({ recordSlowSync: (site: string) => seen.push(site) } as unknown as Parameters<typeof configureSyncSiteRecorder>[0]);
    const source = "SELECT pause() AS value LIMIT ?";
    try {
      db.function("pause", () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 270); return 1; });
      expect(db.prepare(source).get(1)).toEqual({ value: 1 });
      expect(seen).toEqual([`sqlite.get.select.s${crypto.createHash("sha256").update(source).digest("hex").slice(0, 8)}`]);
    } finally {
      configureSyncSiteRecorder(undefined);
      db.close();
    }
  });
});
