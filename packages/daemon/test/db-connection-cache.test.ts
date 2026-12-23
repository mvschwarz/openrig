import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDb, DAEMON_SQLITE_CACHE_KIB, DAEMON_SQLITE_MMAP_BYTES } from "../src/db/connection.js";

describe("createDb page cache", () => {
  it("sizes the page cache beyond the better-sqlite3 default (-16000 KiB) on a file database", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-db-cache-"));
    const db = createDb(path.join(dir, "t.sqlite"));
    try {
      expect(db.pragma("cache_size", { simple: true })).toBe(-DAEMON_SQLITE_CACHE_KIB);
      expect(DAEMON_SQLITE_CACHE_KIB).toBeGreaterThan(16000);
      expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
      expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("maps a file database for reads, so a page-cache reset after another connection's commit rereads from memory", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-db-mmap-"));
    const file = path.join(dir, "t.sqlite");
    const db = createDb(file);
    try {
      // SQLite clamps the request to its compile-time maximum; any nonzero value means reads go through the mapping.
      const mapped = db.pragma("mmap_size", { simple: true }) as number;
      expect(mapped).toBeGreaterThan(0);
      expect(mapped).toBeLessThanOrEqual(DAEMON_SQLITE_MMAP_BYTES);
      db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t (v) VALUES ('a')");
      const other = new (db.constructor as new (f: string) => typeof db)(file);
      try {
        other.prepare("UPDATE t SET v = 'b' WHERE id = 1").run();
      } finally {
        other.close();
      }
      // The reset still happens; the mapped connection reads the other connection's commit.
      expect(db.prepare("SELECT v FROM t WHERE id = 1").get()).toEqual({ v: "b" });
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves an in-memory database unmapped", () => {
    const db = createDb();
    try {
      expect(db.pragma("mmap_size", { simple: true }) ?? 0).toBe(0); // an in-memory database reports no mmap_size
    } finally {
      db.close();
    }
  });
});
