// #99: a held usage limit in words. A daemon from before the reset state was served sends `resetsAt` without `reset`:
// the words then read the stated time against the clock, never assume it's still ahead.
import { describe, it, expect } from "vitest";
import { usageLimitResetState, usageLimitResetWords, usageLimitWords } from "../src/lib/seat-activity.js";

const NOW = new Date("2026-12-31T00:00:00.000Z");

describe("usage limit words", () => {
  it("keeps a reset state the daemon served", () => {
    expect(usageLimitResetState({ observedAt: "x", resetsAt: "2026-12-30T19:00:00.000Z", reset: "pending" }, NOW)).toBe("pending");
  });
  it("with no served state, reads the stated time against the clock: ahead, passed, or not readable", () => {
    expect(usageLimitResetState({ observedAt: "x", resetsAt: "2026-12-31T09:00:00.000Z" }, NOW)).toBe("pending");
    expect(usageLimitResetState({ observedAt: "x", resetsAt: "2026-12-30T19:00:00.000Z" }, NOW)).toBe("passed");
    expect(usageLimitResetState({ observedAt: "x", resetsAt: "soon" }, NOW)).toBe("unknown");
    expect(usageLimitResetState({ observedAt: "x", resetsAt: null }, NOW)).toBe("unknown");
    expect(usageLimitResetWords({ observedAt: "x", resetsAt: "2026-12-30T19:00:00.000Z" }, NOW)).toBe("reset 2026-12-30 19:00Z passed; not seen working since");
    expect(usageLimitWords({ observedAt: "x", resetsAt: "2026-12-31T09:00:00.000Z" }, NOW)).toBe("usage limit (resets 2026-12-31 09:00Z)");
  });
});
