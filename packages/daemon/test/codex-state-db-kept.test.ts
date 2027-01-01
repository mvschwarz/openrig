// The context monitor reads every Codex seat's thread on every poll. The store keeps its readonly connections to
// Codex state databases in the selected home, and still answers as a fresh read would.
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

function store(dir: string): ContextUsageStore {
  return new ContextUsageStore(db, { stateDir: root, codexHome: dir });
}

const rollout = (s: ContextUsageStore, id: string) => s.readCodexTranscriptPath(id);

describe("Codex state database reads kept across a poll", () => {
  it("sees rows written after the connection was opened, in rollback and WAL databases", () => {
    for (const wal of [false, true]) {
      const dir = home(wal ? "wal" : "rollback", [["first", "/r/first"]], wal);
      declare(dir);
      const s = store(dir);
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
    const s = store(dir);
    expect(rollout(s, "t")).toBe("/r/old");
    const next = home("next", [["t", "/r/new"]]);
    renameSync(join(next, "state_5.sqlite"), join(dir, "state_5.sqlite"));
    expect(rollout(s, "t")).toBe("/r/new");
  });

  it("recovers when a database disappears or is not a database", () => {
    const dir = home("a", [["t", "/r/a"]]);
    declare(dir);
    const s = store(dir);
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
    const live = home("live", [["t-live", "/r/live"]]);
    const s = store(gone);
    expect(rollout(s, "t-gone")).toBe("/r/gone");
    const held = keptFor(s, gone);
    expect(held?.open).toBe(true);
    // This home is no longer read; other selected-home lookups still sweep its idle reader.
    db.prepare("DELETE FROM nodes WHERE id = 'gone'").run();
    rmSync(gone, { recursive: true, force: true });
    for (let poll = 1; poll <= 5; poll++) {
      vi.setSystemTime(Date.now() + 30_000);
      expect(s.readCodexTranscriptPath("t-live", live)).toBe("/r/live");
    }
    expect(held?.open).toBe(false);
    expect(keptFor(s, gone)).toBeUndefined();
  });

  it("closes an idle reader even when no selected database remains", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const gone = home("removed", [["t", "/r/gone"]]);
    const s = store(gone);
    expect(rollout(s, "t")).toBe("/r/gone");
    const held = keptFor(s, gone);
    expect(held?.open).toBe(true);
    rmSync(gone, { recursive: true, force: true });
    for (let poll = 0; poll < 5; poll++) {
      vi.setSystemTime(Date.now() + 30_000);
      expect(rollout(s, "t")).toBeNull();
    }
    expect(held?.open).toBe(false);
  });

  it("keeps the connection of a seat read on every poll", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const dir = home("a", [["t-a", "/r/a"]]);
    declare(dir);
    const s = store(dir);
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
    const s = store(dir);
    expect(rollout(s, "t")).toBe("/r/old");
    newerStateDb(dir, [["t", "/r/new"]]);
    expect(rollout(s, "t")).toBe("/r/new");
    // The newer database's connection is then kept and reused.
    const newer = kept(s).find(d => d.name.endsWith("state_6.sqlite"));
    expect(rollout(s, "t")).toBe("/r/new");
    expect(kept(s).find(d => d.name.endsWith("state_6.sqlite"))).toBe(newer);
    expect(newer?.open ?? true).toBe(true);
    expect(s.readCodexTranscriptPath("t", dir)).toBe("/r/new");
  });

  it("notices the folder change even when its listing had settled", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const dir = home("a", [["t", "/r/old"]]);
    declare(dir);
    // Well after the folder's last change, so the listing counts as settled and only the folder's time can show the new file.
    vi.setSystemTime(Date.now() + 10_000);
    const s = store(dir);
    expect(rollout(s, "t")).toBe("/r/old");
    newerStateDb(dir, [["t", "/r/new"]]);
    expect(rollout(s, "t")).toBe("/r/new");
  });

  it("keeps an explicit read to its own home and an unqualified read to the daemon's", () => {
    const a = home("a", [["t", "/r/a"]]);
    declare(a);
    const b = home("b", [["t", "/r/b"]]);
    const s = store(a);
    expect(s.readCodexTranscriptPath("t", b)).toBe("/r/b");
    expect(s.readCodexTranscriptPath("t")).toBe("/r/a");
  });
});
