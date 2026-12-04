import { describe, expect, it } from "vitest";
import type { RecentTurnResults } from "@openrig/daemon/health-detectors";
import { turnResultLine } from "../src/lib/turn-results.js";

const base = {
  state: "failed", source: "pi-usage", observedAt: "2026-12-03T08:00:00.000Z", episode: 1,
  counts: { failed: 1, succeeded: 0, stopped: 0 },
  history: { sampled: 1, limit: 32, oldestAt: "2026-12-03T08:00:00.000Z" }, attempts: [],
} as const;

const withNotices = (owed: number, reasons: string[]): RecentTurnResults =>
  ({ ...base, failureNotices: { owed, reasons } }) as unknown as RecentTurnResults;

describe("turnResultLine failure notices", () => {
  it("renders an owed notice count and its reason where a person reads it", () => {
    expect(turnResultLine("dev-impl@rig", withNotices(1, ["escalation owner unavailable"])))
      .toContain("1 failure notice owed (escalation owner unavailable)");
  });

  it("keeps ambiguous and unavailable escalation owners distinct", () => {
    const line = turnResultLine("dev-impl@rig", withNotices(2, ["ambiguous escalation owner", "escalation owner unavailable"]));
    expect(line).toContain("2 failure notices owed (ambiguous escalation owner, escalation owner unavailable)");
  });

  it("says nothing about notices when none are owed", () => {
    expect(turnResultLine("dev-impl@rig", withNotices(0, []))).not.toContain("notice");
  });

  it("still shows an owed notice on a seat with no turn sample", () => {
    const line = turnResultLine("dev-impl@rig",
      ({ ...base, state: "no-sample", source: null, observedAt: null, episode: null,
        failureNotices: { owed: 1, reasons: ["no escalation owner"] } }) as unknown as RecentTurnResults);
    expect(line).toContain("no sample");
    expect(line).toContain("1 failure notice owed (no escalation owner)");
  });
});
