// After a failed dial, a runner waits before it dials the daemon again. Runners that failed together, on a busy daemon,
// used to redial together every 250 ms, more often than the daemon could accept them. The wait now starts short, doubles
// to a cap, and is spread by a random factor, and a stream that delivers starts the count over.
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectPiRunnerChannel, runnerRedialDelayMs, type RunnerCore } from "../src/adapters/pi-runner.js";

/** A seeded source, so a cohort's spread is the same on every run. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32; };
}

describe("a runner's redial after a failed dial", () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("starts quick, so a healthy daemon is reached at once", () => {
    expect(runnerRedialDelayMs(1, () => 0)).toBe(125);
    expect(runnerRedialDelayMs(1, () => 0.999999)).toBeLessThanOrEqual(375);
  });

  it("doubles after repeated failures up to a cap, and never gives up", () => {
    const middle = (failures: number) => runnerRedialDelayMs(failures, () => 0.5);
    expect([1, 2, 3, 4, 5, 6, 7].map(middle)).toEqual([250, 500, 1000, 2000, 4000, 8000, 8000]);
    expect(runnerRedialDelayMs(1_000_000, () => 0.999999)).toBeLessThanOrEqual(12_000);
    expect(Number.isFinite(runnerRedialDelayMs(1_000_000))).toBe(true);
  });

  it("spreads a cohort that failed together", () => {
    const random = seeded(4055);
    for (const failures of [1, 3, 6]) {
      const base = Math.min(8000, 250 * 2 ** (failures - 1));
      const delays = Array.from({ length: 45 }, () => runnerRedialDelayMs(failures, random));
      expect(Math.min(...delays)).toBeGreaterThanOrEqual(base * 0.5);
      expect(Math.max(...delays)).toBeLessThanOrEqual(base * 1.5);
      expect(Math.max(...delays) - Math.min(...delays)).toBeGreaterThan(base * 0.6);
      expect(new Set(delays).size).toBeGreaterThan(30);
    }
  });

  it("the channel waits that long between dials, and starts over once a stream delivers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const start = Date.now();
    const dials: string[] = [];
    let hellos = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const method = init?.method ?? "GET";
      dials.push(`${method}@${Date.now() - start}`);
      if (method === "GET") {
        // An idle stream's keepalive comment, then the daemon ends the stream.
        return new Response(new ReadableStream({ start(stream) { stream.enqueue(new TextEncoder().encode(": keepalive\n\n")); stream.close(); } }));
      }
      if (++hellos === 3) return new Response(JSON.stringify({ receipts: [] }));
      throw new Error("busy");
    });
    const core = { isReady: () => true, nativeChannelCapabilities: () => ({ input: true, wake: true, cancel: false }) } as unknown as RunnerCore;
    const controller = new AbortController();
    const connected = connectPiRunnerChannel(core, { baseUrl: "http://fixture", token: "fixture" }, "run", controller.signal);
    await vi.advanceTimersByTimeAsync(1_510);
    controller.abort();
    await vi.advanceTimersByTimeAsync(10_000);
    await connected;
    // Two failed hellos back off (250, 500); the third opens a stream that delivers, so the next wait is quick again.
    expect(dials).toEqual(["POST@0", "POST@250", "POST@750", "GET@750", "POST@1000", "POST@1500"]);
  });

  it("a stop during the longest wait ends the channel at once, with no timer left behind", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("busy"); });
    const core = { isReady: () => true, nativeChannelCapabilities: () => ({ input: true, wake: true, cancel: false }) } as unknown as RunnerCore;
    const controller = new AbortController();
    let ended = false;
    const connected = connectPiRunnerChannel(core, { baseUrl: "http://fixture", token: "fixture" }, "run", controller.signal).then(() => { ended = true; });
    // Six failed hellos (at 0, 250, 750, 1750, 3750 and 7750 ms); the sixth starts the capped 8 s wait.
    await vi.advanceTimersByTimeAsync(7_850);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0); // no time passes: only the abort's own settling
    expect(ended).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await connected;
  });
});
