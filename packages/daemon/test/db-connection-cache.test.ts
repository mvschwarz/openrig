import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDb, DAEMON_SQLITE_CACHE_KIB } from "../src/db/connection.js";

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
});
