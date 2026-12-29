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

  it("a failed gathered listing: its waiters share ONE fallback read, begun after the failure", async () => {
    const began: number[] = [];
    let concurrent = 0, peak = 0;
    const base = vi.fn(async () => {
      const k = began.push(Date.now());
      concurrent++; peak = Math.max(peak, concurrent);
      try { await sleep(100); if (k === 1) throw new Error("listing failed"); return [k]; } finally { concurrent--; }
    });
    const pass = new ObservationPass({ gatherMaxWaitMs: 10_000 });
    const calls: number[] = [];
    // Four participants, all running before any asks (a lone participant has no one to gather with).
    const seat = (d: number) => pass.participate(async () => { await sleep(d); calls.push(Date.now()); return pass.lister(base)({ begunAfterCall: true }); });
    const rows = Promise.all([seat(1), seat(2), seat(3), seat(4)]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await rows).toEqual([[2], [2], [2], [2]]);
    // One gathered listing at 4 ms (after the last call), failed at 104 ms; one fallback begun then, not four.
    expect(began).toEqual([4, 104]);
    expect(Math.max(...calls)).toBeLessThanOrEqual(began[0]!);
    expect(peak).toBe(1);
  });

  it("a failed gathered listing whose shared fallback also fails: the failure stands for every waiter", async () => {
    const base = vi.fn(async (): Promise<number[]> => { await sleep(100); throw new Error("listing failed"); });
    const pass = new ObservationPass({ gatherMaxWaitMs: 10_000 });
    const seat = () => pass.participate(async () => { await sleep(1); return pass.lister(base)({ begunAfterCall: true }).then(r => r, () => "failed"); });
    const rows = Promise.all([seat(), seat(), seat(), seat()]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await rows).toEqual(["failed", "failed", "failed", "failed"]);
    expect(base).toHaveBeenCalledTimes(2);
  });

  it("spread arrivals: one gathered listing at a time; a gather due while one runs stays open, later seats join it", async () => {
    const began: number[] = [];
    let concurrent = 0, peak = 0;
    const base = vi.fn(async () => {
      const at = Date.now(); began.push(at);
      concurrent++; peak = Math.max(peak, concurrent);
      try { await sleep(1600); return [at]; } finally { concurrent--; }
    });
    const pass = new ObservationPass({ gatherMaxWaitMs: 250 });
    const asked: number[] = [];
    // Seats ask 10, 400, 800 and 1200 ms in: every gap is wider than the 250 ms gather limit.
    const seat = (d: number) => pass.participate(async () => { await sleep(d); asked.push(Date.now()); return pass.lister(base)({ begunAfterCall: true }); });
    const rows = Promise.all([seat(10), seat(400), seat(800), seat(1200)]);
    await vi.advanceTimersByTimeAsync(10_000);
    // The first gather releases at 260 ms; the second is due at 650 ms but waits for the first listing to end
    // (1860 ms), gathering the seats asking at 800 and 1200 ms on the way.
    expect(await rows).toEqual([[260], [1860], [1860], [1860]]);
    expect(began).toEqual([260, 1860]);
    expect(peak).toBe(1);
    (await rows).forEach((r, i) => expect(asked[i]!).toBeLessThanOrEqual(r[0]!));
  });

  it("two fallbacks on one failed gathered listing: the next gather waits for both", async () => {
    const began: Array<[string, number]> = [];
    let n = 0;
    const base = vi.fn(async () => { const k = ++n; began.push(["base", Date.now()]); await sleep(100); if (k === 1) throw new Error("listing failed"); return [k]; });
    const slow = vi.fn(async () => { began.push(["slow", Date.now()]); await sleep(300); return [-1]; });
    const quick = vi.fn(async () => { began.push(["quick", Date.now()]); await sleep(50); return [-2]; });
    const pass = new ObservationPass({ gatherMaxWaitMs: 10 });
    const a = pass.participate(async () => { await sleep(1); return pass.lister(base, slow)({ begunAfterCall: true }); });
    const b = pass.participate(async () => { await sleep(2); return pass.lister(base, quick)({ begunAfterCall: true }); });
    // Asks after the failure; its gather is due at 160 ms, while the slow fallback still runs.
    const c = pass.participate(async () => { await sleep(150); return pass.lister(base)({ begunAfterCall: true }); });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await Promise.all([a, b, c])).toEqual([[-1], [-2], [2]]);
    expect(began).toEqual([["base", 11], ["slow", 111], ["quick", 111], ["base", 411]]);
  });

  it("a non-participant is never held behind a gathered listing", async () => {
    const { base, began } = counted(1000);
    const pass = new ObservationPass({ gatherMaxWaitMs: 10_000 });
    const seats = [1, 2].map(() => pass.participate(async () => { await sleep(1); return pass.lister(base)({ begunAfterCall: true }); }));
    await vi.advanceTimersByTimeAsync(100);
    const outside = pass.lister(base)({ begunAfterCall: true });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await Promise.all(seats)).toEqual([[1], [1]]);
    expect(await outside).toEqual([100]);
    expect(began).toEqual([1, 100]);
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
