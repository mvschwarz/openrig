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

describe("database file permissions", () => {
  it.skipIf(process.platform === "win32")("creates the database file owner-only (0600)", () => {
    const file = join(root(), "nested", "owner-only.sqlite");
    const db = createDb(file);
    try {
      db.exec("CREATE TABLE t (value TEXT); INSERT INTO t VALUES ('kept')");
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    } finally { db.close(); }
  });

  it.skipIf(process.platform === "win32")("creates the file owner-only even when the parent directory already exists loosely", () => {
    const dir = root();
    fs.chmodSync(dir, 0o755);
    const file = join(dir, "loose-parent.sqlite");
    const db = createDb(file);
    try {
      db.exec("CREATE TABLE t (value TEXT)");
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    } finally { db.close(); }
  });

  it.skipIf(process.platform === "win32")("tightens the resolved target's sidecars when the database path is a symlink", () => {
    const dir = root();
    const real = join(dir, "real.sqlite");
    const link = join(dir, "link.sqlite");
    fs.symlinkSync(real, link);
    const db = createDb(link);
    try {
      db.exec("CREATE TABLE t (value TEXT); INSERT INTO t VALUES ('kept')");
      expect(fs.statSync(real).mode & 0o777).toBe(0o600);
      expect(fs.existsSync(`${real}-wal`)).toBe(true);
      expect(fs.statSync(`${real}-wal`).mode & 0o777).toBe(0o600);
    } finally { db.close(); }
  });

  it.skipIf(process.platform === "win32")("does not follow a symlinked sidecar to chmod an unrelated file", () => {
    const dir = root();
    const file = join(dir, "victim.sqlite");
    const unrelated = join(dir, "unrelated.txt");
    fs.writeFileSync(unrelated, "keep my mode", { mode: 0o644 });
    fs.chmodSync(unrelated, 0o644);
    const db = createDb(file);
    db.close();
    // The first open created a real -shm; replace it with the planted link so the
    // next open's tightening pass meets the symlink. SQLite itself may then refuse
    // the database because the link does not hold a valid shared-memory header, but
    // tightening runs before that pragma, so the unrelated file must keep its mode.
    fs.rmSync(`${file}-shm`, { force: true });
    fs.symlinkSync(unrelated, `${file}-shm`);
    try { createDb(file).close(); } catch { /* SQLite refuses the planted -shm; tightening already ran. */ }
    expect(fs.statSync(unrelated).mode & 0o777).toBe(0o644);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === "win32")("creates a dangling symlink's target owner-only before SQLite opens it", () => {
    const dir = root();
    const real = join(dir, "future.sqlite");
    const link = join(dir, "alias.sqlite");
    fs.symlinkSync(real, link);
    const db = createDb(link);
    try {
      db.exec("CREATE TABLE t (value TEXT)");
      expect(fs.statSync(real).mode & 0o777).toBe(0o600);
    } finally { db.close(); }
  });

  it.skipIf(process.platform === "win32")("does not create a file at the lexical path when a symlinked directory precedes ..", () => {
    const dir = root();
    const realDir = join(dir, "real", "sub");
    fs.mkdirSync(realDir, { recursive: true });
    const linkDir = join(dir, "link");
    fs.symlinkSync(realDir, linkDir);
    // link/.. is dir/real (the link target's parent), not dir (the lexical parent).
    const viaLink = join(linkDir, "..", "db.sqlite");
    const lexical = join(dir, "db.sqlite");
    const actual = join(dir, "real", "db.sqlite");
    const db = createDb(viaLink);
    try {
      db.exec("CREATE TABLE t (value TEXT)");
      expect(fs.existsSync(actual)).toBe(true);
      expect(fs.existsSync(lexical)).toBe(false);
      expect(fs.statSync(actual).mode & 0o777).toBe(0o600);
    } finally { db.close(); }
  });

  it.skipIf(process.platform === "win32")("skips sidecar tightening when another connection in this process is live", () => {
    const file = join(root(), "shared.sqlite");
    const first = createDb(file);
    const open = vi.spyOn(fs, "openSync");
    let second: Database.Database | undefined;
    try {
      first.exec("CREATE TABLE t (value TEXT)");
      second = createDb(file);
      // The second createDb must not open the live -shm/-wal: closing a descriptor
      // for them would release the first connection's POSIX record locks.
      const sidecarOpens = open.mock.calls.filter(([path]) => typeof path === "string" && /-(?:shm|wal)$/.test(path));
      expect(sidecarOpens).toEqual([]);
    } finally {
      second?.close();
      first.close();
    }
  });

  it.skipIf(process.platform === "win32")("does not widen an existing database file mode", () => {
    const file = join(root(), "existing.sqlite");
    fs.writeFileSync(file, "", { mode: 0o600 });
    const db = createDb(file);
    try { db.exec("CREATE TABLE t (value TEXT)"); }
    finally { db.close(); }
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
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
