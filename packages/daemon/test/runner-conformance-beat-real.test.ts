import { describe, expect, it } from "vitest";
import { check, failing, hasTmux } from "./helpers/runner-conformance.js";

// The real-speed default-path control for the optional working beat (section 4). It takes about 90 s and reads no scaled
// clock, so it runs in the parallel pool; the scaled passes and breaks stay together in runner-conformance-beat.test.ts.
describe.skipIf(!hasTmux)("the runner conformance check at real speed", () => {
  // Case 3b's three launches take about 90 s, so it gets a longer bound.
  const CASE_3B_MS = 170_000;
  it("passes 3b for a runner that beats through a quiet turn, stops while a person is asked, and resolves before beating again", async () => {
    const { code, report } = await check(["--cases", "3b"], " --beat", [], CASE_3B_MS);
    expect(failing(report)).toEqual([]);
    expect(report.results.map((r) => [r.id, r.status])).toEqual([["3b", "pass"]]);
    expect(code).toBe(0);
  }, CASE_3B_MS + 10_000);
});
