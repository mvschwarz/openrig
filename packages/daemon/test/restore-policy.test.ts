import { describe, expect, it } from "vitest";
import { effectiveRestorePolicy } from "../src/domain/restore-policy.js";

describe("effectiveRestorePolicy", () => {
  it.each([
    ["relaunch_fresh", "resume_if_possible", "relaunch_fresh"],
    ["resume_if_possible", "relaunch_fresh", "resume_if_possible"],
    ["checkpoint_only", "resume_if_possible", "checkpoint_only"],
    [undefined, "relaunch_fresh", "relaunch_fresh"],
    [null, null, "resume_if_possible"],
  ])("declared %s, saved %s -> %s", (declaredRestorePolicy, saved, expected) => {
    expect(effectiveRestorePolicy({ declaredRestorePolicy, savedRuntime: "claude-code", currentRuntime: "claude-code", recordedSessions: [] }, saved)).toBe(expected);
  });

  it("keeps the ordinary-terminal exception and the history control", () => {
    const seat = { savedRuntime: "terminal", currentRuntime: "terminal", recordedSessions: [] };
    expect(effectiveRestorePolicy(seat, "resume_if_possible")).toBe("relaunch_fresh");
    expect(effectiveRestorePolicy({ ...seat, recordedSessions: [{ resumeToken: "history" }] }, "resume_if_possible")).toBe("resume_if_possible");
  });
});
