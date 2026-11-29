// A claimed row whose owner's activity nothing here observes (a connected OpenRig's seat on a network hub)
// isn't stalled while that owner keeps reading its own pending queue: its connector does that every pass while its report
// of the item waits its turn. That's a bounded grace (the working ceiling), and an owner that stopped reading is raised
// as before, with its last read named.
import { describe, it, expect, vi } from "vitest";
import { derivePickup, INBOX_CHECKIN_WRITE_INTERVAL_MS, WORKING_ACTIVITY_CEILING_MINUTES, type PickupFacts } from "../src/domain/queue-pickup.js";

const now = new Date("2026-11-29T12:00:00.000Z");
const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000).toISOString();
const claimed = (over: Partial<PickupFacts> = {}): PickupFacts => ({
  state: "in-progress", claimedAt: minutesAgo(10), lastHeartbeat: null, postClaimMotionCount: 0,
  lastMeaningfulAt: minutesAgo(10), activity: undefined, now, thresholdMinutes: 3, ...over,
});

describe("an owner that picks up its work by polling", () => {
  it("is working while it checked its queue within the threshold, and says so", () => {
    expect(derivePickup(claimed({ inboxCheckInAt: () => minutesAgo(1) }))).toEqual({
      state: "working", grace: "polling-check-in",
      evidence: `owner checked its queue at ${minutesAgo(1)} (it picks up its work by polling; its activity isn't observed here); no queue change for 10 min (grace ${WORKING_ACTIVITY_CEILING_MINUTES} min)`,
    });
  });

  it("reads the same for activity reported as unknown", () => {
    expect(derivePickup(claimed({ activity: "unknown", inboxCheckInAt: () => minutesAgo(2) })).grace).toBe("polling-check-in");
  });

  it("under a threshold shorter than the check-in's write interval, a check-in still counts until twice that interval", () => {
    const writeSeconds = INBOX_CHECKIN_WRITE_INTERVAL_MS / 1000;
    const secondsAgo = (s: number) => new Date(now.getTime() - s * 1000).toISOString();
    // A seat polling every few seconds is written once a minute: its latest check-in can be nearly a minute old.
    expect(derivePickup(claimed({ thresholdMinutes: 0.5, inboxCheckInAt: () => secondsAgo(writeSeconds + 30) })).grace).toBe("polling-check-in");
    expect(derivePickup(claimed({ thresholdMinutes: 0.5, inboxCheckInAt: () => secondsAgo(2 * writeSeconds + 10) })).state).toBe("stalled-after-claim");
  });

  it("under the default threshold, a check-in counts for the threshold, as before", () => {
    expect(derivePickup(claimed({ thresholdMinutes: 3, inboxCheckInAt: () => minutesAgo(2.9) })).grace).toBe("polling-check-in");
    expect(derivePickup(claimed({ thresholdMinutes: 3, inboxCheckInAt: () => minutesAgo(3.1) })).state).toBe("stalled-after-claim");
  });

  it("is stalled when it stopped checking (a dead connector), and the stall names its last check-in", () => {
    const p = derivePickup(claimed({ inboxCheckInAt: () => minutesAgo(8) }));
    expect(p.state).toBe("stalled-after-claim");
    expect(p.grace).toBeUndefined();
    expect(p.evidence).toBe(`no meaningful queue change for 10 min; owner activity unknown (queue age does not prove idle); owner last checked its queue at ${minutesAgo(8)}`);
  });

  it("is stalled as before when it never checked in", () => {
    expect(derivePickup(claimed({ inboxCheckInAt: () => null }))).toEqual({
      state: "stalled-after-claim", evidence: "no meaningful queue change for 10 min; owner activity unknown (queue age does not prove idle)",
    });
  });

  it("past the working ceiling is stalled even while it keeps checking", () => {
    const age = WORKING_ACTIVITY_CEILING_MINUTES + 5;
    const p = derivePickup(claimed({ claimedAt: minutesAgo(age), lastMeaningfulAt: minutesAgo(age), inboxCheckInAt: () => minutesAgo(1) }));
    expect(p.state).toBe("stalled-after-claim");
    expect(p.evidence).toContain(`owner still checks its queue (last at ${minutesAgo(1)}), past its ${WORKING_ACTIVITY_CEILING_MINUTES} min ceiling (${age} min since the claim's last queue change)`);
  });

  it("an owner whose activity is observed keeps today's reading, and its check-in isn't read", () => {
    const read = vi.fn(() => minutesAgo(1));
    expect(derivePickup(claimed({ activity: "idle", inboxCheckInAt: read })).state).toBe("stalled-after-claim");
    expect(derivePickup(claimed({ activity: "working", inboxCheckInAt: read })).state).toBe("working");
    expect(read).not.toHaveBeenCalled();
  });

  it("is read only past the threshold", () => {
    const read = vi.fn(() => minutesAgo(1));
    expect(derivePickup(claimed({ lastMeaningfulAt: minutesAgo(1), inboxCheckInAt: read }))).toEqual({ state: "working" });
    expect(read).not.toHaveBeenCalled();
  });

  it("doesn't override a pending input: needs-input keeps the stall it rides on", () => {
    const p = derivePickup(claimed({ needsInput: 1, needsInputReason: "dialog owns input", inboxCheckInAt: () => minutesAgo(1) }));
    expect(p.state).toBe("needs-input");
    expect(p.stall).toContain("no meaningful queue change");
  });

  it("an unparseable check-in is no evidence", () => {
    expect(derivePickup(claimed({ inboxCheckInAt: () => "not a time" })).state).toBe("stalled-after-claim");
  });

  it("leaves unclaimed, parked and closed rows alone", () => {
    const fresh = { inboxCheckInAt: () => minutesAgo(1) };
    expect(derivePickup(claimed({ ...fresh, claimedAt: null })).state).toBe("unclaimed");
    expect(derivePickup(claimed({ ...fresh, state: "blocked" })).state).toBe("parked");
    expect(derivePickup(claimed({ ...fresh, state: "done" })).state).toBe("terminal");
  });
});
