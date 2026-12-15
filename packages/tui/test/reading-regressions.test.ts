import { describe, expect, it } from "vitest";
import { referenceLines } from "../src/reading.js";
import { fieldLine, sectionRule, wrapDetailLines } from "../src/detail.js";
import { createViewState, emptySnapshot } from "../src/state.js";
import { columns } from "../src/visual-layout.js";

describe("installed Specs reading regressions", () => {
  it("lists each prose destination once, keeping different anchors", () => {
    const lines = referenceLines("Read [plan](./docs/plan.md#a), then docs/plan.md#b; see docs/plan.md#a and docs/plan.md#b again.",
      { root: "project", path: "spec.yaml" }, { prosePaths: true });
    expect(lines.map(line => line.action)).toEqual(["a", "b"].map(anchor => ({
      type: "file-open", target: { root: "project", path: "docs/plan.md", anchor },
    })));
  });

  it.each(["界".repeat(15), "👩‍💻".repeat(12), "e\u0301".repeat(15)])("wraps whole graphemes within terminal columns: %s", (text) => {
    const action = { type: "jump", section: "specs" } as const;
    const rows = wrapDetailLines([{ text, action }], 9);
    expect(rows.every((row) => columns(row.text) <= 9)).toBe(true);
    expect(rows.map((row, index) => index ? row.text.slice(4) : row.text).join("")).toBe(text);
    const segmenter = new Intl.Segmenter();
    expect(rows.flatMap((row, index) => [...segmenter.segment(index ? row.text.slice(4) : row.text)].map((part) => part.segment)))
      .toEqual([...segmenter.segment(text)].map((part) => part.segment));
    expect(rows[0]?.action).toEqual(action);
    expect(rows.slice(1).every((row) => row.action === undefined)).toBe(true);
  });
  it("wraps mixed prose at spaces and bounds a rule with a wide title", () => {
    expect(wrapDetailLines([{ text: "界界 first second third" }], 12).map((row) => row.text))
      .toEqual(["界界 first", "    second", "    third"]);
    const rows = wrapDetailLines([sectionRule("名称", 30)], 12);
    expect(rows).toHaveLength(1);
    expect(columns(rows[0]!.text)).toBe(12);
    expect(rows[0]!.text).toContain("名称");
  });
  it("keeps multiline YAML summaries in explicit terminal rows at both widths", () => {
    for (const width of [54, 106]) {
      const lines = wrapDetailLines([fieldLine({ label: "purpose", value: "A useful purpose.\nA second paragraph.\n" })], width);
      expect(lines.every((line) => !/[\r\n]/.test(line.text))).toBe(true);
      expect(lines.map((line) => line.text).join(" ")).toContain("A second paragraph.");
    }
  });
  it("keeps emoji intact when an unbroken detail value crosses a row boundary", () => {
    const text = "12345678😀abcdefgh😀ijklmnop";
    const rows = wrapDetailLines([{ text }], 9);
    expect(rows.every((row) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(row.text))).toBe(true);
    expect(rows.map((row, index) => index ? row.text.slice(4) : row.text).join("")).toBe(text);
    expect(rows.every((row) => row.text.length <= 9)).toBe(true);
  });
  it("can enter a named spec from a view whose snapshot did not load Specs", () => {
    const view = createViewState({ instanceId: "reading", getSnapshot: emptySnapshot });
    view.dispatch({ type: "jump", section: "config" });
    view.dispatch({ type: "drill", resource: "spec", name: "first-project" });
    expect(view.get()).toMatchObject({ section: "specs", drill: [{ kind: "spec", name: "first-project" }], lastError: null });
  });
});
