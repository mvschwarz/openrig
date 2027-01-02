import { describe, expect, it } from "vitest";
import { hubFingerprint, ReportWatch, WATCH_STEPS_MS } from "../src/domain/network/report-watch.js";

// How often a pass reads a hub item it only watches: due at once the first time, then 30 s, 1, 2, 5 and 15 minutes while it reads the
// same, and back to 30 s on any change.
describe("report watch", () => {
  it("steps up while unchanged, caps at 15 minutes, and starts again on a change", () => {
    const w = new ReportWatch();
    const t0 = 1_000_000;
    expect(w.due("k", t0)).toBe(true);
    let t = t0;
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) {
      w.saw("k", "same", t);
      let wait = 0;
      while (!w.due("k", t + wait)) wait += 1_000;
      waits.push(wait);
      t += wait;
    }
    expect(waits).toEqual([30_000, 60_000, 120_000, 300_000, 900_000, 900_000, 900_000]);
    w.saw("k", "changed", t);
    expect(w.due("k", t + 29_000)).toBe(false);
    expect(w.due("k", t + 30_000)).toBe(true);
    expect(WATCH_STEPS_MS.at(-1)).toBe(900_000);
  });
  it("a fingerprint changes with what reporting acts on, and the hub's change time", () => {
    const base = { qitemId: "q", sourceSession: "", destinationSession: "", state: "pending" };
    expect(hubFingerprint(base)).toBe(hubFingerprint({ ...base, body: "other words" }));
    for (const change of [{ state: "in-progress" }, { claimedByConnection: "con_x" }, { blockedOn: "q2" }, { updatedAt: "2026-11-02T10:00:00Z" }])
      expect(hubFingerprint({ ...base, ...change })).not.toBe(hubFingerprint(base));
    const w = new ReportWatch();
    w.saw("a", "x", 0);
    w.forget("a");
    expect(w.due("a", 1)).toBe(true);
  });
});
