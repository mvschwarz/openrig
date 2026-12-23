import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import {
  EventLoopMonitor,
  evaluateEventLoopHealthy,
  EVENT_LOOP_LAG_UNHEALTHY_MS,
  LAST_TICK_STALE_MS,
} from "../src/domain/event-loop-monitor.js";
import { stepWallClock } from "./helpers/wall-step.js";

// OPR.0.4.3.21 — the named thresholds are PROVEN here (no magic numbers): the
// pure verdict is exercised at its exact boundaries, and the last-tick stall
// signal is proven deterministically against an injected clock.

describe("evaluateEventLoopHealthy — named thresholds proven at the boundary", () => {
  it("healthy when both lag and last-tick are strictly under threshold", () => {
    expect(
      evaluateEventLoopHealthy({
        lagMeanMs: EVENT_LOOP_LAG_UNHEALTHY_MS - 1,
        lastTickAgeMs: LAST_TICK_STALE_MS - 1,
      }),
    ).toBe(true);
  });

  it("unhealthy exactly AT the lag threshold", () => {
    expect(
      evaluateEventLoopHealthy({ lagMeanMs: EVENT_LOOP_LAG_UNHEALTHY_MS, lastTickAgeMs: 0 }),
    ).toBe(false);
  });

  it("unhealthy exactly AT the last-tick stale threshold", () => {
    expect(
      evaluateEventLoopHealthy({ lagMeanMs: 0, lastTickAgeMs: LAST_TICK_STALE_MS }),
    ).toBe(false);
  });
});

describe("EventLoopMonitor — last-tick age grows while the loop does not tick", () => {
  it("reports rising last-tick age and flips healthy=false past the stale threshold", () => {
    let clock = 1_000;
    const monitor = new EventLoopMonitor({ now: () => clock, autoStart: false });
    monitor.recordTick(); // tick recorded at clock=1000

    // Just under the stale threshold: still healthy.
    clock = 1_000 + LAST_TICK_STALE_MS - 1;
    let snap = monitor.snapshot();
    expect(snap.lastTickAgeMs).toBe(LAST_TICK_STALE_MS - 1);
    expect(snap.healthy).toBe(true);

    // Loop stalled: the interval could not fire, so no recordTick — age reaches
    // the stale threshold and the verdict flips.
    clock = 1_000 + LAST_TICK_STALE_MS;
    snap = monitor.snapshot();
    expect(snap.lastTickAgeMs).toBe(LAST_TICK_STALE_MS);
    expect(snap.healthy).toBe(false);

    monitor.stop();
  });

  it("snapshot has a finite, non-negative shape even before the histogram warms up", () => {
    const monitor = new EventLoopMonitor({ autoStart: false });
    const snap = monitor.snapshot();
    expect(Number.isFinite(snap.lagMeanMs)).toBe(true);
    expect(Number.isFinite(snap.lagP99Ms)).toBe(true);
    expect(snap.lastTickAgeMs).toBeGreaterThanOrEqual(0);
    expect(typeof snap.healthy).toBe("boolean");
    monitor.stop();
  });
});

describe("EventLoopMonitor — real histogram captures a synthetic block", () => {
  it("records measurable event-loop delay after a synchronous block", async () => {
    const monitor = new EventLoopMonitor();
    // Block the loop synchronously so the histogram's internal timer fires late.
    const until = Date.now() + 200;
    while (Date.now() < until) { /* busy-wait */ }
    // Let the delayed timer sample land in the histogram.
    await new Promise((r) => setTimeout(r, 30));
    const snap = monitor.snapshot();
    // Loose assertion (real timing is non-deterministic) — proves capture works.
    expect(snap.lagP99Ms).toBeGreaterThan(0);
    monitor.stop();
  });
});

// #4342 — the recent window. Every case is driven by injected clocks and an injected utilization reading, with the
// window W = 600_000 ms and the 250 ms tick written as literals (the numbers are the contract). Only setInterval is
// faked, so `start()` cannot fire a real tick in the middle of a case.
const W = 600_000;

function windowRig() {
  const clock = { mono: 0, active: 0, idle: 0, eluReads: 0 };
  const monitor = new EventLoopMonitor({
    autoStart: false,
    now: () => clock.mono,
    monotonicNow: () => clock.mono,
    eventLoopUtilization: () => { clock.eluReads++; return { active: clock.active, idle: clock.idle }; },
  });
  /** One finished tick `ms` after the previous one, `busyMs` of it busy. */
  const tick = (ms: number, busyMs = 0) => {
    clock.mono += ms;
    clock.active += busyMs;
    clock.idle += ms - busyMs;
    monitor.recordTick();
  };
  const ticks = (count: number, ms = 250, busyMs = 0) => { for (let i = 0; i < count; i++) tick(ms, busyMs); };
  const recent = () => monitor.snapshot().recent;
  return { monitor, clock, tick, ticks, recent };
}

describe("EventLoopMonitor — recent window (#4342)", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] }); });
  afterEach(() => { vi.useRealTimers(); });

  it("keeps a gap while its end is inside the window, then ages it out exactly at the edge", () => {
    const { monitor, clock, tick, ticks, recent } = windowRig();
    monitor.start();
    ticks(2);
    tick(1_430);
    const gapEnd = clock.mono;
    tick(300);

    clock.mono = gapEnd + 1_000;
    expect(recent().maxGapMs).toBe(1_430);
    clock.mono = gapEnd + W - 1; // the gap's end is one ms inside the window
    expect(recent().maxGapMs).toBe(1_430);
    clock.mono = gapEnd + W; // the window is (now - W, now]: the end is no longer inside it
    expect(recent().maxGapMs).toBe(300);
    clock.mono = gapEnd + 300 + W; // every interval has aged out
    expect(recent().maxGapMs).toBeNull();
    monitor.stop();
  });

  it("counts a finished gap at its full length even when it began before the window", () => {
    const { monitor, clock, tick, ticks, recent } = windowRig();
    monitor.start();
    tick(900_000, 900_000); // fully busy, ended 1,000 ms before the read below
    ticks(3, 250, 50); // three short intervals: 50 ms busy, 200 ms idle each
    clock.mono += 250; // the read is 1,000 ms after the gap ended
    const r = recent();
    expect(r.maxGapMs).toBe(900_000);
    expect(r.observedMs).toBe(750); // only the three; the long gap is not wholly inside the window
    expect(r.utilization).toBeCloseTo(150 / 750, 10); // from those three alone, not the busy gap
    expect(r.warmingUp).toBe(false);
    monitor.stop();
  });

  it("reads a long gap on a young monitor as no coverage, not as a quiet window", () => {
    const { monitor, ticks, tick, recent } = windowRig();
    monitor.start();
    ticks(200); // 50 s
    tick(650_000); // ends at 700 s
    const r = recent();
    expect(r.maxGapMs).toBe(650_000);
    expect(r.observedMs).toBe(0);
    expect(r.utilization).toBeNull();
    expect(r.ageMs).toBe(W);
    expect(r.warmingUp).toBe(false);
    monitor.stop();
  });

  it("counts a delayed tick in full: the late interval is observed time, not lost time", () => {
    const { monitor, tick, recent } = windowRig();
    monitor.start();
    tick(250);
    tick(1_000);
    expect(recent()).toMatchObject({ observedMs: 1_250, maxGapMs: 1_000, ageMs: 1_250, warmingUp: true });
    monitor.stop();
  });

  it("leaves a block still in progress out of every figure and shows it as missing coverage", () => {
    const { monitor, clock, ticks, recent } = windowRig();
    monitor.start();
    ticks(2_400); // exactly one window of 250 ms ticks
    clock.mono += 3_000; // 3 s with no tick: the block has no end yet
    const snap = monitor.snapshot();
    expect(snap.lastTickAgeMs).toBe(3_000);
    expect(snap.recent.maxGapMs).toBe(250); // the unfinished 3 s is not a gap
    // 3,000 ms unfinished plus the left-edge interval that is excluded by the window rule
    expect(W - snap.recent.observedMs).toBe(3_250);
    expect(recent().observedMs).toBe(596_750);
    monitor.stop();
  });

  it("gives two readers the same figures and consumes nothing", () => {
    const a = windowRig();
    const b = windowRig();
    for (const r of [a, b]) {
      r.monitor.start();
      r.ticks(40, 250, 100);
    }
    const resetA = vi.spyOn((a.monitor as unknown as { histogram: { reset(): void } }).histogram, "reset");
    const first = a.monitor.snapshot();
    const again = a.monitor.snapshot();
    expect(again.recent).toEqual(first.recent);
    a.ticks(4, 250, 100); // new ticks between reads of a, none for b's earlier read
    b.ticks(4, 250, 100);
    a.monitor.snapshot();
    a.monitor.snapshot();
    expect(a.recent()).toEqual(b.recent()); // b was read once, at the end; reads left a's history intact
    expect(a.recent().observedMs).toBe(11_000);
    expect(resetA).not.toHaveBeenCalled();
    a.monitor.stop();
    b.monitor.stop();
  });

  it("rolls over an aged monitor in constant memory and sums only what the window holds", () => {
    const { monitor, ticks, recent } = windowRig();
    monitor.start();
    const ring = () => (monitor as unknown as { ring: Float64Array }).ring;
    const bytes = ring().byteLength;
    expect(bytes).toBeLessThan(100_000);
    ticks(2_400, 250, 250); // a whole window fully busy ...
    ticks(7_200, 250, 62.5); // ... then three windows at 25% busy
    expect(ring().byteLength).toBe(bytes);
    const r = recent();
    expect(r.observedMs).toBe(599_750); // 2,399 intervals start after the cutoff
    expect(r.utilization).toBeCloseTo(0.25, 10); // the busy window is gone, not averaged in
    expect(r.maxGapMs).toBe(250);
    monitor.stop();
  });

  it("weights utilization by time (a ratio of sums), and reads null only when no time was read", () => {
    const mixed = windowRig();
    mixed.monitor.start();
    mixed.tick(250, 250); // fully busy
    mixed.tick(750, 0); // fully idle, three times as long
    expect(mixed.recent().utilization).toBeCloseTo(0.25, 10); // not the mean of 1 and 0

    const idleOnly = windowRig();
    idleOnly.monitor.start();
    idleOnly.tick(250, 0);
    expect(idleOnly.recent().utilization).toBe(0); // observed and idle is 0, not missing

    const unread = windowRig();
    unread.monitor.start();
    unread.clock.mono += 250; // a finished interval whose utilization reading did not move
    unread.monitor.recordTick();
    expect(unread.recent()).toMatchObject({ observedMs: 250, utilization: null });
    for (const r of [mixed, idleOnly, unread]) r.monitor.stop();
  });

  it("starts a new window on restart: age and coverage begin again and nothing reads as quiet", () => {
    const { monitor, clock, ticks, recent } = windowRig();
    monitor.start();
    ticks(10);
    expect(recent()).toMatchObject({ warmingUp: true, ageMs: 2_500, observedMs: 2_500, maxGapMs: 250 });
    monitor.stop();
    clock.mono += 5_000;
    monitor.start();
    expect(recent()).toEqual({ windowMs: W, ageMs: 0, observedMs: 0, warmingUp: true, maxGapMs: null, utilization: null });
    ticks(2);
    expect(recent()).toMatchObject({ ageMs: 500, observedMs: 500, warmingUp: true });
    monitor.stop();
  });

  it("empties as time moves once stopped, and never reads zero for no data", () => {
    const { monitor, clock, ticks, recent } = windowRig();
    monitor.start();
    ticks(40, 250, 100); // 10 s
    monitor.stop();
    expect(recent().observedMs).toBe(10_000);
    clock.mono = W + 5_000; // cutoff 5,000: the 19 intervals that start after it (5,250 to 9,750) remain
    expect(recent()).toMatchObject({ observedMs: 4_750, ageMs: W, warmingUp: false });
    clock.mono = 10_000 + W; // every end is at or before the cutoff
    expect(recent()).toMatchObject({ observedMs: 0, maxGapMs: null, utilization: null });
  });

  it("does not record intervals before start()", () => {
    const { monitor, ticks, recent } = windowRig();
    ticks(5);
    expect(recent()).toEqual({ windowMs: W, ageMs: 0, observedMs: 0, warmingUp: true, maxGapMs: null, utilization: null });
    monitor.stop();
  });

  it("keeps the old fields as they were (passes on the code before the window, by design)", () => {
    const { monitor, tick } = windowRig();
    monitor.start();
    tick(900_000, 900_000); // a long recovered stall
    const old = Object.fromEntries(Object.entries(monitor.snapshot()).filter(([key]) => key !== "recent")) as Record<string, unknown>;
    expect(Object.keys(old).sort()).toEqual(["healthy", "lagMeanMs", "lagP99Ms", "lastTickAgeMs", "utilization"]);
    expect(old.lastTickAgeMs).toBe(0);
    expect(old.healthy).toBe(true);
    monitor.stop();
  });

  it("never lets recent feed the verdict: a long recovered stall in the window leaves healthy true", () => {
    const { monitor, tick } = windowRig();
    monitor.start();
    tick(900_000, 900_000);
    const snap = monitor.snapshot();
    expect(snap.recent.maxGapMs).toBe(900_000);
    expect(snap.healthy).toBe(true);
    monitor.stop();
  });

  it("takes one utilization reading per tick and stays cheap to record and to read", () => {
    const { monitor, clock, ticks } = windowRig();
    monitor.start();
    const before = clock.eluReads;
    ticks(100);
    expect(clock.eluReads - before).toBe(100);

    ticks(3_000); // fill the ring so every read walks every interval
    const t0 = performance.now();
    ticks(20_000);
    for (let i = 0; i < 200; i++) monitor.snapshot();
    // A generous aggregate budget: it catches an accidental quadratic walk, not a slow machine, and it says nothing
    // about allocation. The retained ring size is pinned separately in the rollover case.
    expect(performance.now() - t0).toBeLessThan(2_000);
    monitor.stop();
  });
});

it("a wall-clock step does not read as a stalled event loop", () => {
  const wall = stepWallClock();
  const monitor = new EventLoopMonitor({ autoStart: false });
  try {
    monitor.start();
    monitor.recordTick();
    wall.step();
    const snap = monitor.snapshot();
    expect(snap.lastTickAgeMs).toBeLessThan(LAST_TICK_STALE_MS);
    expect(snap.healthy).toBe(true);
  } finally {
    vi.unstubAllGlobals();
    monitor.stop();
  }
});
