import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CodexThreadIdResolver, lstartToMinTs } from "../src/domain/codex-thread-id.js";

// The OS's open-file read is scripted as lsof (the reader every platform but Linux uses); the SQLite reads are real.
const lsof = vi.hoisted(() => vi.fn<(file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>>());
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  return { ...actual, execFile: Object.assign(vi.fn(), { [promisify.custom]: lsof }) };
});

// better-sqlite3 picks its binary by platform on first use: load it before a test claims another one.
new Database(":memory:").close();

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const roots: string[] = [];
beforeEach(() => {
  lsof.mockReset();
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
});
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const identity = "Sun Sep  6 23:52:32 2026";
const start = lstartToMinTs(identity)!;
const later = "Sun Sep  6 23:59:59 2026";

function codexHome(rowsFor?: number): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-open-cache-")); roots.push(home);
  const logs = new Database(path.join(home, "logs_2.sqlite"));
  logs.exec("CREATE TABLE logs (id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER, process_uuid TEXT, thread_id TEXT)");
  const state = new Database(path.join(home, "state_5.sqlite"));
  state.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT, rollout_path TEXT)");
  if (rowsFor !== undefined) {
    logs.prepare("INSERT INTO logs (ts,ts_nanos,process_uuid,thread_id) VALUES (?,0,?,'moved-thread')").run(start + 1000, `pid:${rowsFor}:native`);
    state.prepare("INSERT INTO threads VALUES ('moved-thread','cli',?)").run(path.join(home, "moved.jsonl"));
  }
  logs.close(); state.close();
  return home;
}

const holds = (home: string) => async () => ({ stdout: `p1\nn${path.join(home, "logs_2.sqlite")}\n`, stderr: "" });

/** Each read builds its own resolver, as the generation-record route does. */
const read = (declared: string, pid: number, startedAt = identity, now?: () => number) =>
  new CodexThreadIdResolver({ codexHome: declared, now }).resolveWithHome(pid, startedAt, true);

it("scans a process's open files once across resolvers, and again when its pid is reused", async () => {
  const declared = codexHome(), actual = codexHome(101);
  lsof.mockImplementation(holds(actual));
  for (let poll = 0; poll < 3; poll++) expect(await read(declared, 101)).toEqual({ thread: "moved-thread", codexHome: actual });
  expect(lsof).toHaveBeenCalledTimes(1);
  await read(declared, 101, later);
  expect(lsof).toHaveBeenCalledTimes(2);
});

it("shares one scan between reads made while it runs", async () => {
  const declared = codexHome(), actual = codexHome(102);
  lsof.mockImplementation(holds(actual));
  const found = await Promise.all([read(declared, 102), read(declared, 102)]);
  expect(found.map(result => result.thread)).toEqual(["moved-thread", "moved-thread"]);
  expect(lsof).toHaveBeenCalledTimes(1);
});

it("waits out a backoff before scanning again after a scan that failed", async () => {
  const declared = codexHome(), actual = codexHome(103);
  let clock = (start + 60) * 1000;
  const now = () => clock;
  lsof.mockRejectedValueOnce(Object.assign(new Error("lsof timed out"), { killed: true })).mockImplementation(holds(actual));
  expect(await read(declared, 103, identity, now)).toEqual({});
  clock += 29_000;
  expect(await read(declared, 103, identity, now)).toEqual({});
  expect(lsof).toHaveBeenCalledTimes(1);
  clock += 1_000;
  expect((await read(declared, 103, identity, now)).thread).toBe("moved-thread");
  expect(lsof).toHaveBeenCalledTimes(2);
});

it("does not keep an answer read inside the process's start second past the backoff", async () => {
  const declared = codexHome(), actual = codexHome(104);
  let clock = start * 1000 + 500;
  const now = () => clock;
  lsof.mockImplementation(holds(actual));
  await read(declared, 104, identity, now);
  clock += 30_000;
  await read(declared, 104, identity, now);
  expect(lsof).toHaveBeenCalledTimes(2);
});
