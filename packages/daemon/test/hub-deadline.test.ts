import { describe, expect, it } from "vitest";
import { hubDeadline } from "../src/domain/network/hub-deadline.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// A hub call's deadline on a machine that can suspend: its timer counts only time running, so the wall clock decides too.
describe("a hub call's deadline", () => {
  it("ends within a check of the machine resuming, when the wall clock has moved past it", async () => {
    const wall = { ms: 1_000_000 };
    const d = hubDeadline(60_000, { wallNow: () => wall.ms, checkMs: 10 });
    await sleep(30);
    expect(d.expired()).toBe(false);
    wall.ms += 61_000; // suspended, then resumed
    expect(d.expired()).toBe(true);
    await sleep(50);
    expect(d.signal.aborted).toBe(true);
    d.end();
  });

  it("a wall clock set back doesn't end it early, and the running clock still ends it", async () => {
    const wall = { ms: 1_000_000 };
    const d = hubDeadline(120, { wallNow: () => wall.ms, checkMs: 10 });
    wall.ms -= 3_600_000;
    await sleep(40);
    expect(d.signal.aborted).toBe(false);
    await sleep(150);
    expect(d.signal.aborted).toBe(true);
  });

  it("follows the given signal, and once ended reads no clock", async () => {
    const stop = new AbortController();
    const d = hubDeadline(60_000, { signal: stop.signal, checkMs: 10 });
    stop.abort();
    expect(d.signal.aborted).toBe(true);
    const wall = { ms: 0 };
    const e = hubDeadline(60_000, { wallNow: () => wall.ms, checkMs: 10 });
    e.end();
    wall.ms += 120_000;
    await sleep(40);
    expect(e.signal.aborted).toBe(false);
  });
});
