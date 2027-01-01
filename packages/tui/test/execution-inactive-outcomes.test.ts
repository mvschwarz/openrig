// Inactive members (#5949's follow-up): Core's execution view puts each shown slice's own outcome on its ladder row, inactive ones too,
// while mission readiness stays active-only. The TUI counts done from that row, as Studio's Work does, from the same snapshots
// (studio/test/fixtures/inactive-slice-outcomes.json). No scope records are passed, so only the row can say an inactive slice is done.
import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { executionContentLines, type ExecutionViewSnap } from "../src/execution/execution-model.js";

type Fixture = { name: string; execution: ExecutionViewSnap; expected: { complete: number; total: number; state: string; next: string } };
const fixtures = (): Fixture[] => JSON.parse(readFileSync(new URL("../../studio/test/fixtures/inactive-slice-outcomes.json", import.meta.url), "utf8")).fixtures;
const counts = (execution: ExecutionViewSnap) => {
  const text = executionContentLines(execution, undefined, [], null, 200, false, undefined, undefined, "UTC").map(line => line.text).join("\n");
  const [, complete, total] = /(\d+) of (\d+) slices done/.exec(text) ?? [];
  return { complete: Number(complete), total: Number(total), state: /\bDONE\b/.test(text) ? "done" : /IN PROGRESS/.test(text) ? "in-progress" : "unknown",
    next: ["Every slice is done.", "Nothing lined up next yet.", "Waiting on the work in progress."].find(words => text.includes(words)) ?? null };
};

it.each(fixtures().map(f => [f.name, f] as const))("%s: an inactive member's accepted outcome counts it done; closed-only and unconfigured ones don't", (_name, f) => {
  expect(counts(f.execution)).toEqual(f.expected);
});

it("controls: a rejected outcome isn't done, and no active members still counts what's shown", () => {
  const [mixed, whole] = fixtures();
  const rejected = structuredClone(mixed!.execution);
  const two = (rejected.q4_ladder as Record<string, any>[]).find(l => l["dir"] === "two")!;
  for (const item of two["readiness"].items) item.state = "rejected";
  expect(counts(rejected)).toEqual({ complete: 1, total: 3, state: "in-progress", next: "Nothing lined up next yet." });
  const resting = structuredClone(whole!.execution);
  resting.readiness = { ...resting.readiness!, activeSlices: 0, slices: [], state: "not-ready" };
  expect(counts(resting)).toEqual({ complete: 2, total: 2, state: "done", next: "Every slice is done." });
});
