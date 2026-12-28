import { describe, it, expect } from "vitest";
import { createScanSlots } from "../src/domain/scan-slots.js";

describe("scan slots: at most two record scans at once per daemon", () => {
  it("gives two at once, makes the third wait for a release, and tells a fourth no after the wait", async () => {
    const slots = createScanSlots(2, 50);
    const a = await slots.take(), b = await slots.take();
    expect(a && b).toBeTruthy();
    expect(slots.active).toBe(2);
    const third = slots.take();
    expect(slots.waiting).toBe(1);
    a!();
    const c = await third;
    expect(c).toBeTruthy();
    expect(slots.active).toBe(2);
    expect(await slots.take()).toBeNull();   // waited 50 ms, none came free
    expect(slots.waiting).toBe(0);
    b!(); c!();
    expect(slots.active).toBe(0);
  });

  // An abandoned request (its reader gone) never takes a slot from another conversation's search, and the line has a cap.
  it("a waiter whose signal aborts leaves the line, and a full line tells a newcomer no at once", async () => {
    const slots = createScanSlots(1, 5_000, 2);
    const a = await slots.take();
    const gone = new AbortController(), stays = slots.take(gone.signal), next = slots.take();
    expect(slots.waiting).toBe(2);
    expect(await slots.take()).toBeNull();   // the line is full: no at once, no wait
    gone.abort();
    expect(await stays).toBeNull();
    expect(slots.waiting).toBe(1);
    a!();
    const n = await next;
    expect(n).toBeTruthy();                  // the slot went to the one still waiting, never to the abandoned one
    expect(slots.active).toBe(1);
    n!();
    const already = new AbortController(); already.abort();
    expect(await slots.take(already.signal)).toBeNull();
    expect(slots.active).toBe(0);
  });
});
