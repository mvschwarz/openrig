import { describe, it, expect } from "vitest";
import { parseLogicalCheckboxes } from "../src/lib/scope/logical-checkbox.js";

import { parseProofContract } from "../src/commands/proof.js";

describe("proof-contract fenced examples", () => {
  it.each(["```", "~~~"])("selects the authored contract around %s example headings", marker => {
    const document = [`${marker}md`, "## Proof contract", "- [ ] example", marker,
      "## Proof contract", "- [ ] first", `${marker}md`, "## Nested example", "- [ ] example", marker,
      "- [ ] second", "## Next", "- [ ] unrelated"].join("\n");
    expect(parseProofContract(document)).toEqual(["first", "second"]);
  });
  it.each(["```", "~~~"])("excludes examples inside %s fences and keeps source lines", (marker) => {
    const block = [
      "- [ ] first promise",
      "  continued",
      `${marker}markdown`,
      "- [x] example only",
      marker,
      "- [x] second promise",
    ].join("\n");
    expect(parseLogicalCheckboxes(block)).toEqual([
      { checked: false, rawText: "first promise continued", sourceLine: 1 },
      { checked: true, rawText: "second promise", sourceLine: 6 },
    ]);
  });

  it("keeps shorter, mismatched and annotated closers inside the example", () => {
    const block = ["````md", "```", "~~~", "```` text", "- [ ] example", "`````", "- [ ] real"].join("\n");
    expect(parseLogicalCheckboxes(block)).toEqual([
      { checked: false, rawText: "real", sourceLine: 7 },
    ]);
  });

  it("does not treat inline backticks as an opener", () => {
    expect(parseLogicalCheckboxes("```inline```\n- [ ] real")).toEqual([
      { checked: false, rawText: "real", sourceLine: 2 },
    ]);
  });

  it("keeps evidence positions stable through the proof-contract reader", () => {
    const document = "## Proof contract\n- [ ] first\n```md\n- [x] example\n```\n- [ ] second\n";
    expect(parseProofContract(document)).toEqual(["first", "second"]);
  });

  it("indexes only visible promises around comment blocks", () => {
    const block = ["<!-- deferred", "- [ ] hidden", "```", "-->", "- [ ] shipped",
      "```md", "<!--", "```", "- [x] verified"].join("\n");
    expect(parseProofContract("## Proof contract\n" + block)).toEqual(["shipped", "verified"]);
    expect(parseLogicalCheckboxes(block).map(item => item.sourceLine)).toEqual([5, 9]);
  });

  it("preserves a nested item's continuation across an indented comment", () => {
    const block = ["  - [ ] ship", "    <!-- deferred", "    - [ ] hidden", "    -->",
      "    with tests", "<!-- outside -->", "    new paragraph"].join("\n");
    expect(parseLogicalCheckboxes(block)).toEqual([
      { checked: false, rawText: "ship with tests", sourceLine: 1 },
    ]);
  });

  it.each(["    ", "\t"])("does not open an HTML comment inside indented code (%j)", indent => {
    const block = [indent + "<!-- literal example", "", "- [ ] verified"].join("\n");
    expect(parseLogicalCheckboxes(block)).toEqual([
      { checked: false, rawText: "verified", sourceLine: 3 },
    ]);
  });

  it("ignores the remainder of an unclosed example", () => {
    expect(parseLogicalCheckboxes("~~~md\n- [ ] example")).toEqual([]);
  });
});
