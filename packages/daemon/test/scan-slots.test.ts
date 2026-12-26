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
});
