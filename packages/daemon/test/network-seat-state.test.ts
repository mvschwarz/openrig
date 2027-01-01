import { describe, expect, it } from "vitest";
import type { ArbitratedSeatState } from "../src/domain/activity-taxonomy.js";
import { connectedSeatFacts } from "../src/domain/network/seat-state.js";

const now = new Date("2027-01-01T01:00:00Z");
const state = (patch: Partial<ArbitratedSeatState> = {}): ArbitratedSeatState => ({ seatNodeId: "node-a", activity: "working",
  needsInput: { count: 0, reason: null }, needsInputEvidence: { rung: "self-report", observedAt: now.toISOString() }, usageLimit: null, decidedBy: "self-report", seq: 1,
  changedAt: now.toISOString(), rungs: [], lastSwap: null, ...patch });
const facts = (activity: ArbitratedSeatState | null, stopped = false) => connectedSeatFacts({ activity, stopped }, now);

describe("the network's bounded projection of canonical execution state", () => {
  it("keeps known working/idle and Core's needs-input spelling", () => {
    expect(facts(state())).toMatchObject({ state: "unknown", activity: "working", prompt: null, usageLimit: null });
    expect(facts(state({ activity: "idle-at-prompt" }))?.activity).toBe("idle");
    expect(facts(state({ needsInput: { count: 1, reason: "selection_prompt" },
      needsInputEvidence: { rung: "self-report", observedAt: now.toISOString() } }))).toMatchObject({ activity: "needs-input", prompt: { reason: "selection_prompt", observedAt: now.toISOString() } });
  });
  it("omits missing/unknown evidence rather than clearing a held fact, while confirmed stopped wins", () => {
    expect(facts(null)).toBeNull();
    expect(facts(state({ activity: "unknown", decidedBy: null }))).toBeNull();
    expect(facts(state(), true)).toEqual({ version: 1, observedAt: now.toISOString(), state: "stopped", activity: "unknown", prompt: null, usageLimit: null });
  });
  it.each([null, "2027-01-01T00:00:00Z", "2027-01-02T00:00:00Z"])("keeps a held limit with reset %s, without sending its selection menu as a second question", resetsAt => {
    const usageLimit = { rung: "lifecycle-hooks" as const, observedAt: "2026-12-31T00:00:00Z", resetsAt };
    const report = facts(state({ activity: "unknown", usageLimit, needsInput: { count: 1, reason: "selection_prompt" },
      needsInputEvidence: { rung: "needs-input-chrome", observedAt: now.toISOString() } }));
    expect(report).toMatchObject({ activity: "unknown", prompt: null, usageLimit: { observedAt: "2026-12-31T00:00:00.000Z", resetsAt: resetsAt && new Date(resetsAt).toISOString() } });
  });
  it("copies only typed facts, and retains a real permission prompt ahead of a held limit", () => {
    const input = Object.assign(state({ usageLimit: { rung: "lifecycle-hooks", observedAt: now.toISOString(), resetsAt: null },
      needsInput: { count: 1, reason: "permission_prompt" }, needsInputEvidence: { rung: "needs-input-chrome", observedAt: now.toISOString() } }),
    { pane: "private pane", token: "private token", error: "private provider response" });
    const result = facts(input)!;
    expect(result.prompt?.reason).toBe("permission_prompt");
    expect(Object.keys(result).sort()).toEqual(["activity", "observedAt", "prompt", "state", "usageLimit", "version"]);
    expect(JSON.stringify(result)).not.toContain("private");
  });
  it.each(["working", "idle-at-prompt"] as const)("omits %s when the prompt observation is missing, including a draft after a prompt", activity => {
    expect(facts(state({ needsInput: { count: 1, reason: "selection_prompt" } }))?.prompt).not.toBeNull();
    expect(facts(state({ activity, needsInputEvidence: null }))).toBeNull();
  });
  it("does not turn older clear evidence beneath newer activity into a newer report", () => {
    expect(facts(state({ changedAt: now.toISOString(), needsInputEvidence: {
      rung: "needs-input-chrome", observedAt: "2027-01-01T00:59:59Z" } }))).toMatchObject({ observedAt: "2027-01-01T00:59:59.000Z" });
  });
  it("anchors a genuine complete clear to its source observation rather than a later getter time", () => {
    const clearAt = "2027-01-01T01:00:01.000Z";
    const report = connectedSeatFacts({ stopped: false, activity: state({ activity: "idle-at-prompt", changedAt: clearAt,
      needsInputEvidence: { rung: "needs-input-chrome", observedAt: clearAt } }) }, new Date("2027-01-01T01:00:30Z"));
    expect(report).toMatchObject({ activity: "idle", prompt: null, usageLimit: null, observedAt: clearAt });
  });
  it("omits an unsupported positive prompt reason instead of reporting it as clear", () => {
    expect(facts(state({ needsInput: { count: 1, reason: "unknown" } }))).toBeNull();
  });
  it("omits a complete report whose old clear cannot contain a newer limit within the wire timestamp bound", () => {
    expect(facts(state({ needsInputEvidence: { rung: "self-report", observedAt: "2027-01-01T00:54:00Z" },
      usageLimit: { rung: "lifecycle-hooks", observedAt: now.toISOString(), resetsAt: null } }))).toBeNull();
  });
  it("does not turn an unread typed limit into an explicit clear", () => {
    expect(facts(state({ usageLimit: { rung: "lifecycle-hooks", observedAt: "unread", resetsAt: null } }))).toBeNull();
  });
  it.each(["selection_prompt", "permission_prompt", "hook_trust_gate"] as const)(
    "omits an unread usage limit beneath a recognized %s instead of clearing it", reason => {
      expect(facts(state({ activity: "unknown", decidedBy: null, usageLimit: null,
        needsInput: { count: 1, reason }, needsInputEvidence: { rung: "needs-input-chrome", observedAt: now.toISOString() } }))).toBeNull();
    });
});
