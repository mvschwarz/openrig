import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";

const roots: string[] = [];
const root = () => { const dir = fs.mkdtempSync(join(tmpdir(), "openrig-db-path-")); roots.push(dir); return dir; };
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("opening a custom database path", () => {
  it.each([false, true])("creates missing parent folders and keeps data on reopen (padded=%s)", (padded) => {
    const file = join(root(), "data", "nested", "openrig.sqlite");
    expect(fs.existsSync(dirname(file))).toBe(false);
    const db = createDb(padded ? `  ${file}  ` : file);
    try { db.exec("CREATE TABLE saved (value TEXT); INSERT INTO saved VALUES ('kept')"); }
    finally { db.close(); }
    const reopened = createDb(file);
    try { expect(reopened.prepare("SELECT value FROM saved").pluck().get()).toBe("kept"); }
    finally { reopened.close(); }
  });

  it("still opens a writable database if best-effort folder creation reports an error", () => {
    const file = join(root(), "openrig.sqlite");
    vi.spyOn(fs, "mkdirSync").mockImplementation(() => { throw new Error("directory probe failed"); });
    const db = createDb(file);
    try { expect(db.prepare("SELECT 42").pluck().get()).toBe(42); }
    finally { db.close(); }
  });

  it.each([undefined, ":memory:", "", "  :memory:  "])("keeps %s anonymous without trying to create a folder", (file) => {
    const mkdir = vi.spyOn(fs, "mkdirSync");
    const db = createDb(file);
    try {
      expect(db.prepare("PRAGMA database_list").get()).toMatchObject({ name: "main", file: "" });
      expect(mkdir).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it("keeps the database opener's error when a parent cannot be created", () => {
    const parent = join(root(), "not-a-directory");
    fs.writeFileSync(parent, "keep this file");
    const file = join(parent, "nested", "openrig.sqlite");
    let expected: Error | undefined;
    try { new Database(file).close(); } catch (error) { expected = error as Error; }
    expect(expected).toBeDefined();
    expect(() => createDb(file)).toThrow(expected!.message);
    expect(fs.readFileSync(parent, "utf8")).toBe("keep this file");
  });
});
