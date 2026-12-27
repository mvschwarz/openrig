// ObservationPass: begun-after-call listings, and the gather that lets participants share one.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObservationPass } from "../src/domain/process-observation-pass.js";

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); vi.setSystemTime(0); });
afterEach(() => { vi.useRealTimers(); });

/** A base listing that records when each listing began and returns that time as its only row. */
function counted(ms = 100) {
  const began: number[] = [];
  const base = vi.fn(async () => { const at = Date.now(); began.push(at); await sleep(ms); return [at]; });
  return { base, began };
}

describe("begunAfterCall", () => {
  it("never joins a listing in flight or reuses a finished one, though ORDER and FRESHNESS would allow it", async () => {
    const { base, began } = counted(100);
    const pass = new ObservationPass();
    const other = pass.lister(base), mine = pass.lister(base);
    const inFlight = other();
    await vi.advanceTimersByTimeAsync(50);
    const rows = mine({ begunAfterCall: true });
    await vi.advanceTimersByTimeAsync(500);
    expect(await rows).toEqual([50]);
    await inFlight;
    const again = mine({ begunAfterCall: true });
    await vi.advanceTimersByTimeAsync(500);
    // Asked at 550 ms, after the 50 ms listing finished at 150 ms: still a new listing, not that fresh one.
    expect(await again).toEqual([550]);
    expect(began).toEqual([0, 50, 550]);
  });

  it("outside participate, each request begins its own listing at once", async () => {
    const { base, began } = counted(100);
    const pass = new ObservationPass();
    const a = pass.lister(base)({ begunAfterCall: true });
    await vi.advanceTimersByTimeAsync(10);
    const b = pass.lister(base)({ begunAfterCall: true });
    await vi.advanceTimersByTimeAsync(500);
    expect([await a, await b]).toEqual([[0], [10]]);
    expect(began).toEqual([0, 10]);
  });
});

describe("gather", () => {
  it("participants share one listing begun after every waiter's call, released when the last running participant arrives", async () => {
    const { base, began } = counted(100);
    const pass = new ObservationPass({ gatherMaxWaitMs: 10_000 });
    const calls: number[] = [];
    const seat = (delay: number) => pass.participate(async () => {
      await sleep(delay);
      calls.push(Date.now());
      return pass.lister(base)({ begunAfterCall: true });
    });
    const rows = Promise.all([seat(10), seat(30), seat(70)]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await rows).toEqual([[70], [70], [70]]);
    expect(began).toEqual([70]);
    expect(Math.max(...calls)).toBeLessThanOrEqual(began[0]!);
  });

  it("a participant that finishes without asking releases the others", async () => {
    const { base, began } = counted(100);
    const pass = new ObservationPass({ gatherMaxWaitMs: 10_000 });
    const asking = pass.participate(async () => { await sleep(10); return pass.lister(base)({ begunAfterCall: true }); });
    const leaving = pass.participate(async () => { await sleep(200); return "done"; });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await asking).toEqual([200]);
    expect(await leaving).toBe("done");
    expect(began).toEqual([200]);
  });

  it("a participant still on its way holds the others no longer than gatherMaxWaitMs, then gets its own later listing", async () => {
    const { base, began } = counted(100);
    const pass = new ObservationPass({ gatherMaxWaitMs: 250 });
    const fast = pass.participate(async () => { await sleep(10); return pass.lister(base)({ begunAfterCall: true }); });
    const slow = pass.participate(async () => { await sleep(1000); return pass.lister(base)({ begunAfterCall: true }); });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await fast).toEqual([260]);
    expect(await slow).toEqual([1000]);
    expect(began).toEqual([260, 1000]);
  });

  it("a failed gathered listing: each waiter falls back to its own read, and that read's failure stands", async () => {
    let n = 0;
    const base = vi.fn(async () => { const k = ++n; await sleep(100); if (k === 1 || k === 3) throw new Error("listing failed"); return [k]; });
    const pass = new ObservationPass({ gatherMaxWaitMs: 10_000 });
    // Both participants are running before either asks (a lone participant has no one to gather with).
    const seat = () => pass.participate(async () => { await sleep(1); return pass.lister(base)({ begunAfterCall: true }).then(r => r, () => "failed"); });
    const rows = Promise.all([seat(), seat()]);
    await vi.advanceTimersByTimeAsync(5000);
    expect((await rows).sort()).toEqual([[2], "failed"].sort());
    expect(base).toHaveBeenCalledTimes(3);
  });

  it("a first (non begun-after-call) listing is not gated", async () => {
    const { base, began } = counted(100);
    const pass = new ObservationPass({ gatherMaxWaitMs: 10_000 });
    const first = pass.participate(() => pass.lister(base)());
    const holding = pass.participate(() => sleep(5000));
    await vi.advanceTimersByTimeAsync(200);
    expect(await first).toEqual([0]);
    expect(began).toEqual([0]);
    await vi.advanceTimersByTimeAsync(5000);
    await holding;
  });
});
