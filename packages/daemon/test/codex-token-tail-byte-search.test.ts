// The Codex token read decodes only the lines that name token_count. Its answer must stay the 4 MB tail's, as the
// read that decoded every window whole gave it, and it must not decode the whole tail to find a far or absent token.
import { afterEach, describe, expect, it, vi } from "vitest";
import BetterSqlite3 from "better-sqlite3";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, openSync, readSync, closeSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** The read before any windowing: decode the whole 4 MB tail, scan it newest first. It keeps the tail's first line
 *  even when the tail starts mid-file, as the production read's final window always has. */
function wholeTailRead(file: string): unknown {
  const size = statSync(file).size, start = Math.max(0, size - 4_000_000);
  const buffer = Buffer.alloc(size - start), fd = openSync(file, "r");
  try { readSync(fd, buffer, 0, buffer.length, start); } finally { closeSync(fd); }
  const lines = buffer.toString("utf-8").trimEnd().split("\n");
  for (const line of lines.reverse()) {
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

function reader() {
  const root = mkdtempSync(join(tmpdir(), "codex-token-bytes-")); roots.push(root);
  const store = new ContextUsageStore(new BetterSqlite3(":memory:"), { stateDir: root, codexHomeDir: root });
  const read = (store as unknown as { readLatestCodexTokenCount(path: string): unknown }).readLatestCodexTokenCount.bind(store);
  return { root, read };
}

const token = (total: number, i: number) => JSON.stringify({ timestamp: `t${i}`, type: "event_msg",
  payload: { type: "token_count", info: { last_token_usage: { input_tokens: total, output_tokens: 1, total_tokens: total }, model_context_window: 1000 } } });
const quota = (i: number) => JSON.stringify({ timestamp: `q${i}`, type: "event_msg", payload: { type: "token_count", info: null, rate_limits: { primary: { used_percent: 9 } } } });
/** Lines that mention the marker without being a token count: quoted in tool output, as another payload type, or torn. */
const decoys = [
  (i: number) => JSON.stringify({ type: "response_item", i, output: "grep found \"token_count\" in the log é✓" }),
  (i: number) => JSON.stringify({ type: "event_msg", i, payload: { type: "agent_message", note: "\"token_count\"" } }),
  (i: number) => token(7, i).slice(0, 40),
  (i: number) => `not json "token_count" ${i} —✓`,
];
const filler = (bytes: number, i: number) => JSON.stringify({ type: "response_item", i, text: "é—✓ ".repeat(Math.max(1, Math.floor(bytes / 9))) });

/** A deterministic pseudo-random generator, so a failing seed can be replayed. */
function rng(seed: number) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }

describe("the Codex token read decodes only token_count lines", () => {
  it("gives the whole-tail answer on generated rollouts, near, far, beyond the tail and absent", () => {
    const { root, read } = reader();
    for (let seed = 1; seed <= 60; seed++) {
      const r = rng(seed), lines: string[] = [];
      const target = [20_000, 100_000, 600_000, 2_500_000, 5_000_000][seed % 5]!;
      let bytes = 0, i = 0;
      while (bytes < target) {
        const pick = r(), line = pick < 0.08 ? token(Math.floor(r() * 1e6), i) : pick < 0.14 ? quota(i)
          : pick < 0.2 ? decoys[i % decoys.length]!(i) : filler(Math.floor(r() * 90_000), i);
        lines.push(line); bytes += Buffer.byteLength(line) + 1; i++;
      }
      // Some rollouts end in quota-only and filler lines only, so the newest measured token is far or past the tail.
      if (seed % 3 === 0) for (let k = 0; k < 40; k++) lines.push(k % 7 ? filler(80_000, i + k) : quota(i + k));
      const ending = ["", "\n", "\u00a0", "\u00a0\n \n", "\ufeff\n"][seed % 5]!;
      const file = join(root, `rollout-${seed}.jsonl`);
      writeFileSync(file, lines.join("\n") + ending);
      expect(read(file), `seed ${seed}`).toEqual(wholeTailRead(file));
    }
  });

  it("keeps the 4 MB tail's first line when the tail starts exactly at a token line", () => {
    const { root, read } = reader();
    const first = token(4321, 0), rest: string[] = [];
    let bytes = Buffer.byteLength(first) + 1, i = 1;
    while (bytes < 4_000_000 - 100_000) { const line = filler(60_000, i++); rest.push(line); bytes += Buffer.byteLength(line) + 1; }
    const pad = "x".repeat(4_000_000 - bytes - 1);
    const file = join(root, "rollout-cap-start.jsonl");
    writeFileSync(file, [filler(50_000, 999), first, ...rest, pad].join("\n") + "\n");
    expect(statSync(file).size - 4_000_000).toBe(Buffer.byteLength(filler(50_000, 999)) + 1);
    expect(read(file)).toEqual(JSON.parse(first));
    expect(wholeTailRead(file)).toEqual(JSON.parse(first));
  });

  it("trims the window's end as the whole-window read did, and only there", () => {
    const { root, read } = reader();
    const cases: Array<[string, string, boolean]> = [
      ["NBSP after the final line", token(1, 1) + "\u00a0", true],
      ["vertical tab after the final line", token(1, 1) + "\u000b", true],
      ["BOM after the final line", token(1, 1) + "\ufeff", true],
      ["line separator after the final line", token(1, 1) + "\u2028", true],
      ["NBSP, then only blank and space lines", token(1, 1) + "\u00a0\n \n\u3000\n\n", true],
      ["NBSP on a line that isn't last (rejected)", token(1, 1) + "\u00a0\n{}\n", false],
      ["NBSP on an older line, a valid newer one", token(1, 1) + "\u00a0\n" + token(2, 2) + "\n", true],
      ["NBSP on the newest marked line before a later decoy", token(1, 1) + "\u00a0\n" + decoys[0]!(3) + "\n", false],
      ["plain final line and newline (control)", token(1, 1) + "\n", true],
    ];
    for (const [name, text, found] of cases) {
      const file = join(root, "edge.jsonl");
      writeFileSync(file, text);
      expect(read(file), name).toEqual(wholeTailRead(file));
      expect(read(file) !== null, name).toBe(found);
    }
  });

  it("decodes only the marked lines when the newest token is past the 4 MB tail", () => {
    const { root, read } = reader();
    const file = join(root, "far.jsonl");
    writeFileSync(file, [token(5, 0), ...Array.from({ length: 60 }, (_, i) => i % 10 ? filler(80_000, i) : quota(i))].join("\n") + "\n");
    expect(statSync(file).size).toBeGreaterThan(4_000_000);
    const decoded: number[] = [];
    const original = Buffer.prototype.toString;
    vi.spyOn(Buffer.prototype, "toString").mockImplementation(function (this: Buffer, ...args: Parameters<Buffer["toString"]>) {
      const [, start = 0, end = this.length] = args as [unknown, number?, number?];
      decoded.push(Math.max(0, Math.min(end, this.length) - start));
      return original.apply(this, args);
    });
    const answer = read(file);
    vi.restoreAllMocks();
    expect(answer).toEqual(wholeTailRead(file));
    expect(answer).toBeNull();
    // Only the quota-only lines are decoded (each well under 1 KB), not the 4 MB of filler.
    expect(decoded.reduce((a, b) => a + b, 0)).toBeLessThan(20_000);
  });
});
