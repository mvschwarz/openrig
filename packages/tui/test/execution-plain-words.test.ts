// The mission overview in the same plain words Studio's Work uses: what's recorded, said simply; what isn't, nothing or "not yet",
// never the view's own reasoning words. Text invented.
import { describe, expect, it } from "vitest";
import { executionContentLines, type ExecutionViewSnap } from "../src/execution/execution-model.js";

const text = (lines: Array<{ text: string }>) => lines.map(line => line.text).join("\n");
const seq = (id: string, extra: Record<string, unknown> = {}) => ({ slice_id: id, dir: id, depends_on: [], work_rows: [], planned_owners: [], ...extra });
function execution(q2: Array<Record<string, unknown>>, extra: Partial<ExecutionViewSnap> = {}): ExecutionViewSnap {
  return { view: "execution", mission: "trial", sources: {}, q1_lanes: [], q5_park: [], q2_sequencing: q2,
    q4_ladder: q2.map(s => ({ slice_id: s["slice_id"], dir: s["dir"] })), ...extra };
}
const overview = (e: ExecutionViewSnap) => text(executionContentLines(e, undefined, [], null, 120));

describe("the overview's plain words", () => {
  it("says progress as '<done> of <total> slices done', with working and waiting only when there are any, never 'proof unknown'", () => {
    const body = overview(execution([seq("one", { depends_on: "INDETERMINATE", next_up: "INDETERMINATE" }), seq("two"), seq("three")]));
    expect(body).toMatch(/^ {2}PROGRESS {2}0 of 3 slices done$/m);
    expect(body).not.toContain("proof unknown");
    expect(body).toContain("IN PROGRESS · 3 slices");
    expect(body).toMatch(/^ {2}NOW {7}Nothing in progress right now\.$/m);
    expect(body).toMatch(/^ {2}NEXT {6}one$/m); // no reason recorded: just the slice
    const working = execution([seq("one", { work_rows: [{ qitem_id: "q1", seat: "maker@fixture", state: "in-progress" }] }), seq("two")],
      { q1_lanes: [{ qitem_id: "q1", slice: "one", seat: "maker@fixture", activity: { activity: "working" } }] });
    expect(overview(working)).toMatch(/^ {2}PROGRESS {2}0 of 2 slices done · 1 working$/m);
  });

  it("a mission with no slices says 'NO SLICES YET', never 'IN PROGRESS' for work that doesn't exist", () => {
    const body = overview(execution([]));
    expect(body).toContain("NO SLICES YET");
    expect(body).not.toContain("IN PROGRESS");
  });

  it("hides the wave label when none is recorded, and says what a slice comes after as '—' (not recorded) or 'nothing'", () => {
    const body = overview(execution([seq("one", { depends_on: "INDETERMINATE" }), seq("two")]));
    expect(body).not.toMatch(/WAVE|no wave declared/);
    expect(body).toMatch(/^━ 2 slices · 2 planned/m);
    expect(body).toContain("After: —"); expect(body).toContain("After: nothing");
    const told = body.split("\n").filter(line => /^ {2}(NOW|NEXT|PROGRESS) |After:|━/.test(line)).join("\n");
    expect(told).not.toMatch(/eligibility|in this read|declared|unknown/);
    const page = text(executionContentLines(execution([seq("one")]), undefined, [], "slice:one", 120));
    expect(page).not.toMatch(/· wave\b|│ wave: /); // its identity line and dependencies card name no wave
  });

  it("says why nothing is next in plain words", () => {
    const busy = execution([seq("one", { work_rows: [{ qitem_id: "q1", seat: "maker@fixture", state: "in-progress" }] })]);
    expect(overview(busy)).toMatch(/^ {2}NEXT {6}Waiting on the work in progress\.$/m);
    expect(overview(execution([]))).toMatch(/^ {2}NEXT {6}Nothing lined up next yet\.$/m);
  });
});
