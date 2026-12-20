// The context monitor reads every Codex seat's newest token_count on each poll, synchronously, from the last 4 MB of
// its rollout. The read now starts with a short tail and widens it: its answer must be the whole tail's in every case.
import { afterEach, describe, expect, it, vi } from "vitest";
import BetterSqlite3 from "better-sqlite3";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, openSync, readSync, closeSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";

// A filesystem error injected into the store's read only (everything else passes through): the close error comes after
// the real close, so no descriptor is left open.
type Fault = "open" | "stat" | "read" | "close" | "read+close";
const fault = vi.hoisted(() => ({ on: null as Fault | null }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const eio = (name: string) => Object.assign(new Error(`injected ${name}`), { code: "EIO" });
  return { ...fs,
    openSync: ((...args: Parameters<typeof fs.openSync>) => { if (fault.on === "open") throw eio("openSync"); return fs.openSync(...args); }) as typeof fs.openSync,
    statSync: ((...args: Parameters<typeof fs.statSync>) => { if (fault.on === "stat") throw eio("statSync"); return fs.statSync(...args); }) as typeof fs.statSync,
    fstatSync: ((...args: Parameters<typeof fs.fstatSync>) => { if (fault.on === "stat") throw eio("fstatSync"); return fs.fstatSync(...args); }) as typeof fs.fstatSync,
    readSync: ((...args: Parameters<typeof fs.readSync>) => { if (fault.on === "read" || fault.on === "read+close") throw eio("readSync"); return fs.readSync(...args); }) as typeof fs.readSync,
    closeSync: ((fd: number) => { fs.closeSync(fd); if (fault.on === "close" || fault.on === "read+close") throw eio("closeSync"); }) as typeof fs.closeSync,
  };
});

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** The read before the change: decode the whole 4 MB tail, scan it newest first. */
function wholeTailRead(file: string): unknown {
  const size = statSync(file).size, start = Math.max(0, size - 4_000_000);
  const buffer = Buffer.alloc(size - start), fd = openSync(file, "r");
  try { readSync(fd, buffer, 0, buffer.length, start); } finally { closeSync(fd); }
  for (const line of buffer.toString("utf-8").trimEnd().split("\n").reverse()) {
    if (!line.includes("\"token_count\"")) continue;
    try {
      const parsed = JSON.parse(line) as { payload?: { type?: string; info?: unknown; rate_limits?: unknown } };
      if (parsed.payload?.type === "token_count") {
        if (parsed.payload.info == null && parsed.payload.rate_limits != null) continue;
        return parsed;
      }
    } catch { continue; }
  }
  return null;
}

function seat(text: string, injected: Fault | null = null) {
  const root = mkdtempSync(join(tmpdir(), "codex-token-tail-")); roots.push(root);
  const home = join(root, ".codex"); mkdirSync(home);
  const rollout = join(home, "rollout.jsonl");
  writeFileSync(rollout, text);
  const native = new BetterSqlite3(join(home, "state_5.sqlite"));
  native.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)");
  native.prepare("INSERT INTO threads VALUES (?, ?)").run("thread", rollout);
  native.close();
  const db = new BetterSqlite3(":memory:");
  const store = new ContextUsageStore(db, { stateDir: root, codexHomeDir: root });
  fault.on = injected;
  let usage: ReturnType<ContextUsageStore["readCodexAndNormalize"]>;
  try { usage = store.readCodexAndNormalize({ threadId: "thread", sessionName: "seat@rig" }); }
  finally { fault.on = null; db.close(); }
  return { usage, rollout };
}

const token = (total: number, at: string) => JSON.stringify({ timestamp: at, type: "event_msg",
  payload: { type: "token_count", info: { last_token_usage: { input_tokens: total, output_tokens: 1, total_tokens: total }, model_context_window: 1000 } } });
const quota = (at: string) => JSON.stringify({ timestamp: at, type: "event_msg", payload: { type: "token_count", info: null, rate_limits: { primary: { used_percent: 9 } } } });
/** A line of about `bytes` bytes that mentions no token count, with multibyte text so a window can cut a character. */
const filler = (bytes: number, i: number) => JSON.stringify({ type: "response_item", i, text: "é—✓ ".repeat(Math.max(1, Math.floor(bytes / 9))) });
const at = (minute: number) => `2026-10-10T12:${String(minute).padStart(2, "0")}:00.000Z`;

describe("the Codex token read from a widening tail", () => {
  const cases: Array<[string, string[]]> = [
    ["newest token among the last lines", [token(100, at(1)), filler(200_000, 1), token(300, at(2)), filler(500, 2)]],
    ["newest token behind more than the first window", [token(100, at(1)), token(200, at(2)), filler(150_000, 1)]],
    ["newest token behind about 1 MB", [token(200, at(2)), ...Array.from({ length: 10 }, (_, i) => filler(100_000, i))]],
    ["quota-only updates after the measured one, across windows", [token(400, at(3)), filler(70_000, 1), quota(at(4)), filler(300_000, 2), quota(at(5))]],
    ["a token line straddling the first window's edge", [token(100, at(1)), token(500, at(6)) + " ".repeat(0), filler(65_536 - 40, 1)]],
    ["only token older than the 4 MB tail", [token(100, at(1)), ...Array.from({ length: 45 }, (_, i) => filler(100_000, i))]],
    ["no token at all", [filler(10_000, 1)]],
    ["a short file", [token(700, at(7))]],
  ];
  it.each(cases)("%s: the same answer as the whole-tail read", (_name, lines) => {
    const { usage, rollout } = seat(lines.join("\n") + "\n");
    const expected = wholeTailRead(rollout) as { timestamp?: string; payload?: { info?: { last_token_usage?: { input_tokens?: number } } } } | null;
    if (expected === null) {
      expect(usage.availability).toBe("unknown");
    } else {
      expect(usage).toMatchObject({ availability: "known", sampledAt: expected.timestamp, totalInputTokens: expected.payload?.info?.last_token_usage?.input_tokens });
    }
  });

  it("finds the newest of many measured lines at every distance from the end", () => {
    for (const fillerBytes of [0, 1_000, 60_000, 66_000, 250_000, 270_000, 1_100_000, 3_900_000, 4_100_000]) {
      const { usage, rollout } = seat([token(100, at(1)), token(250, at(2)), filler(fillerBytes, 0)].join("\n") + "\n");
      const expected = wholeTailRead(rollout) as { timestamp?: string } | null;
      expect(usage.availability === "known" ? usage.sampledAt : null, `filler ${fillerBytes}`).toBe(expected?.timestamp ?? null);
    }
  });

  it("decodes a short tail, not 4 MB, when the newest measurement is near the end", () => {
    const decode = Buffer.prototype.toString;
    let largest = 0;
    const spy = vi.spyOn(Buffer.prototype, "toString").mockImplementation(function (this: Buffer, ...args: Parameters<Buffer["toString"]>) {
      largest = Math.max(largest, this.length);
      return decode.apply(this, args);
    });
    try {
      const lines = [...Array.from({ length: 45 }, (_, i) => filler(100_000, i)), token(300, at(9)), filler(2_000, 99)];
      const { usage } = seat(lines.join("\n") + "\n");
      expect(usage).toMatchObject({ availability: "known", sampledAt: at(9) });
    } finally { spy.mockRestore(); }
    expect(largest).toBeLessThanOrEqual(64 * 1024);
  });

  it("a failure to open, stat, read or close the rollout is no reading (unknown, no_data), never an error, as before", () => {
    const text = [token(100, at(1)), token(800, at(8))].join("\n") + "\n";
    // What the read gives, or the error it lets out.
    const outcome = (injected: Fault | null) => {
      try { const { usage } = seat(text, injected); return { availability: usage.availability, reason: usage.reason, sampledAt: usage.sampledAt }; }
      catch (error) { return { escaped: (error as Error).message }; }
    };
    expect(outcome(null), "no fault: the newest measurement").toEqual({ availability: "known", reason: null, sampledAt: at(8) });
    for (const injected of ["open", "stat", "read", "close", "read+close"] as const) {
      expect(outcome(injected), injected).toEqual({ availability: "unknown", reason: "no_data", sampledAt: null });
    }
  });
});
