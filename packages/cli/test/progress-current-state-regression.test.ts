import { describe, expect, it } from "vitest";
import { addProgressRow, setCurrentState } from "../src/lib/scope/progress-edit.js";

it("preserves an indented following heading and its body", () => {
  const input = "## Current state\n\nOld\n\n  ## Outcomes\n\nKeep\n";
  expect(setCurrentState(input, "Ready").content).toBe("## Current state\n\nReady\n\n  ## Outcomes\n\nKeep\n");
});

describe("current-state heading", () => {
  it.each([" ", "  ", "   "])("adds under the existing %j-indented heading and stops at an indented boundary", (indent) => {
    const input = `${indent}## Current state\n\nOld\n\n${indent}## Outcomes\n\nKeep\n`;
    const added = addProgressRow(input, { section: "Current state", text: "Reviewed", status: "done" });
    expect(added.content).toBe(input.replace("Old\n", "Old\n- [x] Reviewed\n"));
    expect(addProgressRow(added.content, { section: "Current state", text: "Reviewed", status: "done" }).changed).toBe(false);
    expect(setCurrentState(added.content, "Ready").content).toBe(input.replace("Old", "Ready"));
  });

  it.each([" ", "  ", "   "])("updates an existing heading with %j indentation", (indent) => {
    const input = `# Progress\n\n${indent}## Current state\n\nOld\n\n## Outcomes\n\nKeep\n`;
    const result = setCurrentState(input, "Ready");
    expect(result.content).toBe(input.replace("Old", "Ready"));
    expect(setCurrentState(result.content, "Ready")).toEqual({ content: result.content, changed: false });
  });

  it("preserves closing hashes, unrelated sections, and repeated updates", () => {
    const input = "# Progress\n\n## Current state ##\n\nOld\n\n## Other\n\nKeep\n";
    const first = setCurrentState(input, "Ready");
    expect(first.changed).toBe(true);
    expect(first.content).toContain("## Current state ##\n\nReady");
    expect(first.content).toContain("## Other\n\nKeep");
    const again = setCurrentState(first.content, "Ready");
    expect(again.changed).toBe(false);
    expect(again.content).toBe(first.content);
  });
});
