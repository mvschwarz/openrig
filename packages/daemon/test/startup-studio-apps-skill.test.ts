// Startup seeds the packaged building-studio-apps skill into the global skill roots only when this machine hasn't left it out
// (skills.core_leave_out). The plugin copy's move aside can fail and leave SKILL.md in place, so the seed reads the leave-out itself.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

const startup = readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");

describe("startup's building-studio-apps global seed", () => {
  it("checks the leave-out before the skill's file, and seeds only inside that check", () => {
    const guard = startup.indexOf('if (!leaveOut.includes("building-studio-apps")');
    const file = startup.indexOf('"building-studio-apps", "SKILL.md"', guard);
    const seed = startup.indexOf('ensureSkillGlobally("openrig-core", "building-studio-apps"', guard);
    expect(guard).toBeGreaterThan(-1);
    expect(file).toBeGreaterThan(guard);
    expect(seed).toBeGreaterThan(file);
    expect(startup.indexOf('ensureSkillGlobally("openrig-core", "building-studio-apps"')).toBe(seed);
    // The leave-out it reads is the one ensureVendored was given, earlier in the same block.
    const leaveOut = startup.indexOf('await vendorService.ensureVendored("openrig-core", leaveOut);');
    expect(leaveOut).toBeGreaterThan(-1);
    expect(leaveOut).toBeLessThan(guard);
  });
});
