// The context monitor reads every Codex seat's thread on every poll. The store keeps its readonly connections to
// Codex state databases and reuses one poll's search list, and still answers as a fresh search would.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import BetterSqlite3 from "better-sqlite3";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";

let root: string;
let db: BetterSqlite3.Database;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "codex-state-kept-"));
  db = new BetterSqlite3(":memory:");
  db.exec("CREATE TABLE rigs(id TEXT, env_json TEXT); CREATE TABLE nodes(id TEXT, rig_id TEXT, env_json TEXT, runtime TEXT, account_home TEXT);");
});

afterEach(() => {
  vi.useRealTimers();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

function home(name: string, threads: Array<[string, string]>, wal = false): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const state = new BetterSqlite3(join(dir, "state_5.sqlite"));
  if (wal) state.pragma("journal_mode = WAL");
  state.exec("CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)");
  for (const [id, rollout] of threads) state.prepare("INSERT OR REPLACE INTO threads VALUES (?, ?)").run(id, rollout);
  state.close();
  return dir;
}

function declare(dir: string, id = dir): void {
  db.prepare("INSERT INTO nodes (id, rig_id, env_json, runtime) VALUES (?, 'rig', ?, 'codex')").run(id, JSON.stringify({ CODEX_HOME: dir }));
}

function store(): ContextUsageStore {
  return new ContextUsageStore(db as never, { stateDir: root, codexHomeDir: join(root, "no-user-home") });
}

const rollout = (s: ContextUsageStore, id: string) => (s as unknown as { readCodexThread(id: string): { rollout_path: string } | null })
  .readCodexThread(id)?.rollout_path ?? null;

describe("Codex state database reads kept across a poll", () => {
  it("answers like a fresh search for threads in any declared home, and for none", () => {
    declare(home("a", [["t-a", "/r/a"]]));
    declare(home("b", [["t-b", "/r/b"], ["shared", "/r/b-shared"]]));
    const s = store();
    for (let i = 0; i < 3; i++) {
      expect(rollout(s, "t-a")).toBe("/r/a");
      expect(rollout(s, "t-b")).toBe("/r/b");
      expect(rollout(s, "shared")).toBe("/r/b-shared");
      expect(rollout(s, "missing")).toBeNull();
    }
  });

  it("does not search the declared homes again for each seat within a poll", () => {
    for (const n of ["a", "b", "c"]) declare(home(n, [[`t-${n}`, `/r/${n}`]]));
    const s = store();
    const prepare = vi.spyOn(db, "prepare");
    for (const n of ["a", "b", "c", "a", "b", "c"]) expect(rollout(s, `t-${n}`)).toBe(`/r/${n}`);
    const searches = prepare.mock.calls.filter(([sql]) => String(sql).includes("env_json")).length;
    expect(searches).toBe(1);
  });

  it("searches afresh on the next poll", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    declare(home("a", [["t-a", "/r/a"]]));
    const s = store();
    expect(rollout(s, "t-a")).toBe("/r/a");
    const prepare = vi.spyOn(db, "prepare");
    vi.setSystemTime(Date.now() + 30_000);
    expect(rollout(s, "t-a")).toBe("/r/a");
    expect(prepare.mock.calls.filter(([sql]) => String(sql).includes("env_json")).length).toBe(1);
  });

  it("finds a thread in a home declared after the list was made", () => {
    declare(home("a", [["t-a", "/r/a"]]));
    const s = store();
    expect(rollout(s, "t-a")).toBe("/r/a");
    declare(home("late", [["t-late", "/r/late"]]));
    expect(rollout(s, "t-late")).toBe("/r/late");
  });

  it("sees rows written after the connection was opened, in rollback and WAL databases", () => {
    for (const wal of [false, true]) {
      const dir = home(wal ? "wal" : "rollback", [["first", "/r/first"]], wal);
      declare(dir);
      const s = store();
      expect(rollout(s, "first")).toBe("/r/first");
      expect(rollout(s, "later")).toBeNull();
      home(wal ? "wal" : "rollback", [["later", "/r/later"]], wal);
      expect(rollout(s, "later")).toBe("/r/later");
      db.exec("DELETE FROM nodes");
    }
  });

  it("reads a database replaced at the same path, not the file it had open", () => {
    const dir = home("a", [["t", "/r/old"]]);
    declare(dir);
    const s = store();
    expect(rollout(s, "t")).toBe("/r/old");
    const next = home("next", [["t", "/r/new"]]);
    renameSync(join(next, "state_5.sqlite"), join(dir, "state_5.sqlite"));
    expect(rollout(s, "t")).toBe("/r/new");
  });

  it("recovers when a database disappears or is not a database", () => {
    const dir = home("a", [["t", "/r/a"]]);
    declare(dir);
    const s = store();
    expect(rollout(s, "t")).toBe("/r/a");
    rmSync(join(dir, "state_5.sqlite"));
    expect(rollout(s, "t")).toBeNull();
    writeFileSync(join(dir, "state_5.sqlite"), "not a database");
    expect(rollout(s, "t")).toBeNull();
    rmSync(join(dir, "state_5.sqlite"));
    home("a", [["t", "/r/back"]]);
    expect(rollout(s, "t")).toBe("/r/back");
  });

  // The kept connections, by the database file each has open.
  const kept = (s: ContextUsageStore) => [...((s as unknown as { codexStateReaders?: Map<string, { db: BetterSqlite3.Database }> }).codexStateReaders?.values() ?? [])].map(r => r.db);
  const keptFor = (s: ContextUsageStore, dir: string) => kept(s).find(d => d.name.startsWith(join(dir, "")));

  it("closes a kept connection that hasn't been read for a while, such as a retired seat's deleted home", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const gone = home("gone", [["t-gone", "/r/gone"]]);
    declare(gone, "gone");
    declare(home("live", [["t-live", "/r/live"]]), "live");
    const s = store();
    expect(rollout(s, "t-gone")).toBe("/r/gone");
    const held = keptFor(s, gone);
    expect(held?.open).toBe(true);
    // The seat retires: its home is no longer declared, and its folder is removed.
    db.prepare("DELETE FROM nodes WHERE id = 'gone'").run();
    rmSync(gone, { recursive: true, force: true });
    for (let poll = 1; poll <= 5; poll++) {
      vi.setSystemTime(Date.now() + 30_000);
      expect(rollout(s, "t-live")).toBe("/r/live");
    }
    expect(held?.open).toBe(false);
    expect(keptFor(s, gone)).toBeUndefined();
  });

  it("keeps the connection of a seat read on every poll", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const dir = home("a", [["t-a", "/r/a"]]);
    declare(dir);
    const s = store();
    expect(rollout(s, "t-a")).toBe("/r/a");
    const first = keptFor(s, dir);
    for (let poll = 1; poll <= 10; poll++) {
      vi.setSystemTime(Date.now() + 30_000);
      expect(rollout(s, "t-a")).toBe("/r/a");
    }
    expect(keptFor(s, dir)).toBe(first);
    expect(first?.open).toBe(true);
  });

  // A newer state database in the same, still-declared home is preferred at once, as a fresh discovery would.
  function newerStateDb(dir: string, threads: Array<[string, string]>): void {
    const state = new BetterSqlite3(join(dir, "state_6.sqlite"));
    state.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)");
    for (const [id, path] of threads) state.prepare("INSERT INTO threads VALUES (?, ?)").run(id, path);
    state.close();
  }

  it("prefers a newer state database that appears in a home after a warm read, at once", () => {
    const dir = home("a", [["t", "/r/old"]]);
    declare(dir);
    const s = store();
    expect(rollout(s, "t")).toBe("/r/old");
    newerStateDb(dir, [["t", "/r/new"]]);
    expect(rollout(s, "t")).toBe("/r/new");
    // The newer database's connection is then kept and reused.
    const newer = kept(s).find(d => d.name.endsWith("state_6.sqlite"));
    expect(rollout(s, "t")).toBe("/r/new");
    expect(kept(s).find(d => d.name.endsWith("state_6.sqlite"))).toBe(newer);
    expect(newer?.open ?? true).toBe(true);
    // A qualified read of the same home agrees.
    const q = s as unknown as { readCodexThread(id: string, home?: string): { rollout_path: string } | null };
    expect(q.readCodexThread("t", dir)?.rollout_path).toBe("/r/new");
  });

  it("notices the folder change even when its listing had settled", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const dir = home("a", [["t", "/r/old"]]);
    declare(dir);
    // Well after the folder's last change, so the listing counts as settled and only the folder's time can show the new file.
    vi.setSystemTime(Date.now() + 10_000);
    const s = store();
    expect(rollout(s, "t")).toBe("/r/old");
    newerStateDb(dir, [["t", "/r/new"]]);
    expect(rollout(s, "t")).toBe("/r/new");
  });

  it("keeps a qualified read to its own home", () => {
    declare(home("a", [["t", "/r/a"]]));
    const b = home("b", [["t", "/r/b"]]);
    const s = store() as unknown as { readCodexThread(id: string, home?: string): { rollout_path: string } | null };
    expect(s.readCodexThread("t", b)?.rollout_path).toBe("/r/b");
    expect(s.readCodexThread("t")?.rollout_path).toBe("/r/a");
  });
});
