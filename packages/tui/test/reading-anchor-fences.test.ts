import { describe, expect, it } from "vitest";
import { fileLines, type FileRead } from "../src/reading.js";

function readingLines(content: string, anchor?: string) {
  const read: FileRead = { root: "project", path: "guide.md", absolutePath: "/fixture/guide.md", content,
    mtime: "2026-10-10T00:00:00Z", contentHash: "fixture", size: content.length, totalBytes: content.length,
    truncated: false, truncatedAtBytes: null };
  return fileLines(read, { root: "project", path: "guide.md", anchor }, 100);
}

function shownFrom(content: string, anchor: string) {
  return readingLines(content, anchor).map((line) => line.text).join("\n");
}

function linkedPaths(content: string) {
  return readingLines(content).flatMap(({ action }) => action?.type === "file-open" ? [action.target.path] : []);
}

describe("file heading anchors inside fenced examples", () => {
  it.each(["```", "~~~~"]) ("keeps %s inside a four-backtick example", (inner) => {
    const content = ["````markdown", inner, "# Target", inner, "````", "# Target", "actual heading"].join("\n");
    expect(shownFrom(content, "target")).toContain("Showing from #target · source line 6");
  });
  it("ignores a matching marker followed by non-whitespace until a legal closing fence", () => {
    const content = ["~~~markdown", "~~~example", "# Target", "~~~", "# Target"].join("\n");
    expect(shownFrom(content, "target")).toContain("Showing from #target · source line 5");
  });
});

describe("file heading anchors with combining marks", () => {
  it.each([
    ["हिन्दी", "हिन्दी"],
    ["Cafe\u0301 notes", "cafe\u0301-notes"],
  ])("resolves heading %s by its slug %s", (heading, anchor) => {
    const content = ["intro", `## ${heading}`, "body"].join("\n");
    expect(shownFrom(content, anchor)).toContain(`Showing from #${anchor} · source line 2`);
  });
});

describe("file heading anchor collisions", () => {
  it.each([
    ["# Target\n# Target\n# Target-1\n", "target-1-1", 3],
    ["# Target\n# Target-1\n# Target\n", "target-2", 3],
    ["# Target\n# Target-1\n# Target\n# Target-2\n# Target\n", "target-3", 5],
  ])("resolves a unique anchor in %j", (content, anchor, line) => {
    expect(shownFrom(content, anchor)).toContain(`Showing from #${anchor} · source line ${line}`);
  });
});


describe("list-item fenced examples share heading and link state", () => {
  it.each([
    ["bullet", "- ~~~~markdown", "  ", "~~~~"],
    ["backticks", "+ ```markdown", "  ", "```"],
    ["ordered", "1. ~~~~markdown", "   ", "~~~~"],
    ["wide ordered marker", "12) ~~~~markdown", "    ", "~~~~"],
    ["nested bullet", "- outer\n  - ~~~~markdown", "    ", "~~~~"],
    ["nested ordered", "- outer\n\n  12) ~~~markdown", "      ", "~~~"],
    ["same-line nested markers", "- - ~~~", "    ", "~~~"],
    ["continuation block", "- item\n\n  ~~~", "  ", "~~~"],
    ["nested continuation block", "- outer\n  - item\n\n    ~~~", "    ", "~~~"],
    ["three spaces after marker", "-   ~~~", "    ", "~~~"],
    ["tab after marker", "-\t~~~", "\t", "~~~"],
    ["empty item", "-\n  ~~~", "  ", "~~~"],
  ])("%s keeps examples inert and navigation after them reachable", (_name, opener, indent, marker) => {
    const rows = [opener, indent + "# Target", indent + "[Inside](inside.md)",
      indent + marker, "# Target", "[Outside](outside.md)"];
    const content = rows.join("\n");
    expect(shownFrom(content, "target")).toContain(`Showing from #target · source line ${content.split("\n").length - 1}`);
    expect(linkedPaths(content)).toEqual(["outside.md"]);
  });

  it.each([
    ["nested closer with three extra spaces", "- outer\n  - ~~~", "       ~~~"],
    ["nested closer at its content column", "- outer\n  - ~~~", "    ~~~"],
  ])("%s closes relative to its list item", (_name, opener, closer) => {
    const content = [opener, "    [Inside](inside.md)", closer, "# Target", "[Outside](outside.md)"].join("\n");
    expect(shownFrom(content, "target")).not.toContain("Heading not found");
    expect(linkedPaths(content)).toEqual(["outside.md"]);
  });

  it("does not close on a fence four spaces beyond the list content column", () => {
    const content = ["- ~~~", "      ~~~", "  [Inside](inside.md)", "  ~~~",
      "# Target", "[Outside](outside.md)"].join("\n");
    expect(linkedPaths(content)).toEqual(["outside.md"]);
    expect(shownFrom(content, "target")).toContain("source line 5");
  });

  it.each([
    ["- ~~~", "  [Inside](inside.md)", "- [Sibling](sibling.md)", "# Target", "[Outside](outside.md)"],
    ["- outer", "  - ~~~", "    [Inside](inside.md)", "# Target", "[Outside](outside.md)"],
  ])("ends an unclosed fence when its list item ends: %j", (...rows) => {
    const content = rows.join("\n");
    expect(shownFrom(content, "target")).not.toContain("Heading not found");
    expect(linkedPaths(content)).toEqual(rows.some(row => row.includes("Sibling"))
      ? ["sibling.md", "outside.md"] : ["outside.md"]);
  });

  it.each(["- - -", "* * *"])("does not turn the thematic break %s into list context", (rule) => {
    const content = [rule, "  ~~~", "[Inside](inside.md)", "~~~", "# Target", "[Outside](outside.md)"].join("\n");
    expect(shownFrom(content, "target")).toContain("source line 5");
    expect(linkedPaths(content)).toEqual(["outside.md"]);
  });

  it("leaves four-space indented markers outside a list out of fence state", () => {
    expect(shownFrom("    - ~~~\n    ~~~\n# Target", "target")).toContain("source line 3");
  });

  it("keeps a too-short marker and a different marker inside a list fence", () => {
    const content = ["- ````", "  ```", "  ~~~~", "  [Inside](inside.md)", "  ````",
      "# Target", "[Outside](outside.md)"].join("\n");
    expect(linkedPaths(content)).toEqual(["outside.md"]);
  });
});


describe("list fences at paragraph boundaries", () => {
  it.each([
    ["non-1", "Prose", "2.", "   "],
    ["zero", "Prose", "0.", "   "],
    ["parenthesis", "Prose", "12)", "    "],
    ["nested", "- parent\n  Prose", "  2.", "     "],
    ["wide nested", "- outer", "  12)", "      "],
  ])("%s ordered marker cannot interrupt a paragraph", (_name, prose, marker, indent) => {
    const content = [prose, marker + " ~~~", indent + "[Visible](visible.md)", "# Target"].join("\n");
    expect(linkedPaths(content)).toEqual(["visible.md"]);
    expect(shownFrom(content, "target")).toContain(`source line ${content.split("\n").length}`);
  });

  it.each([["-", "  "], ["1.", "   "]])("empty %s cannot interrupt a paragraph and steal the next fence", (marker, indent) => {
    const content = ["Prose", marker, indent + "~~~", "[Inside](inside.md)", "~~~",
      "# Target", "[Outside](outside.md)"].join("\n");
    expect(linkedPaths(content)).toEqual(["outside.md"]);
    expect(shownFrom(content, "target")).toContain("source line 6");
  });

  it.each([
    ["start 1 interrupts", "Prose", "1.", "   "],
    ["after blank", "Prose\n", "2.", "   "],
    ["after heading", "# Before", "2.", "   "],
    ["after setext heading", "Before\n-", "2.", "   "],
    ["after fence", "~~~\nexample\n~~~", "2.", "   "],
    ["ordered sibling", "1. previous", "2.", "   "],
    ["parenthesis sibling", "1) previous", "2)", "   "],
    ["new delimiter after list", "1. previous", "2)", "   "],
    ["nested sibling", "- parent\n  1. previous", "  2.", "     "],
  ])("%s still opens a list fence", (_name, before, marker, indent) => {
    const content = [before, marker + " ~~~", indent + "[Inside](inside.md)", indent + "~~~",
      "# Target", "[Outside](outside.md)"].join("\n");
    expect(linkedPaths(content)).toEqual(["outside.md"]);
    expect(shownFrom(content, "target")).toContain(`source line ${content.split("\n").length - 1}`);
  });

  it("allows an empty sibling item after a list paragraph", () => {
    const content = ["- previous", "-", "  ~~~", "  [Inside](inside.md)", "  ~~~",
      "# Target", "[Outside](outside.md)"].join("\n");
    expect(linkedPaths(content)).toEqual(["outside.md"]);
    expect(shownFrom(content, "target")).toContain("source line 6");
  });
});


describe("empty and populated list items across blank rows", () => {
  // Whitespace-only blanks keep the conservative column-zero fallback too.
  it.each([
    ["empty bullet ends at blank", "-\n\n  ~~~\n[Inside](inside.md)\n~~~\n# Target\n[Outside](outside.md)\n"],
    ["empty star ends at blank", "*\n\n  ~~~\n[Inside](inside.md)\n~~~\n# Target\n[Outside](outside.md)\n"],
    ["empty plus ends at blank", "+\n\n  ~~~\n[Inside](inside.md)\n~~~\n# Target\n[Outside](outside.md)\n"],
    ["empty ordered ends at blank", "1.\n\n   ~~~\n[Inside](inside.md)\n~~~\n# Target\n[Outside](outside.md)\n"],
    ["empty parenthesized ends at blank", "1)\n\n   ~~~\n[Inside](inside.md)\n~~~\n# Target\n[Outside](outside.md)\n"],
    ["empty marker spaces ends at blank", "-   \n\n  ~~~\n[Inside](inside.md)\n~~~\n# Target\n[Outside](outside.md)\n"],
    ["empty marker tab ends at blank", "-\t\n\n  ~~~\n[Inside](inside.md)\n~~~\n# Target\n[Outside](outside.md)\n"],
    ["empty space blank ends at blank", "-\n   \n  ~~~\n[Inside](inside.md)\n~~~\n# Target\n[Outside](outside.md)\n"],
    ["empty tab blank ends at blank", "-\n\t\n  ~~~\n[Inside](inside.md)\n~~~\n# Target\n[Outside](outside.md)\n"],
    ["empty item followed by several blanks", "-\n\n\n  ~~~\n[Inside](inside.md)\n~~~\n# Target\n[Outside](outside.md)\n"],
    ["populated item keeps 1 blanks", "- content\n\n  ~~~\n  [Inside](inside.md)\n  ~~~\n# Target\n[Outside](outside.md)\n"],
    ["populated item keeps 2 blanks", "- content\n\n\n  ~~~\n  [Inside](inside.md)\n  ~~~\n# Target\n[Outside](outside.md)\n"],
    ["populated item keeps 3 blanks", "- content\n\n\n\n  ~~~\n  [Inside](inside.md)\n  ~~~\n# Target\n[Outside](outside.md)\n"],
    ["empty item continued immediately", "-\n  ~~~\n  [Inside](inside.md)\n  ~~~\n# Target\n[Outside](outside.md)\n"],
    ["empty item gains paragraph then blank", "-\n  content\n\n  ~~~\n  [Inside](inside.md)\n  ~~~\n# Target\n[Outside](outside.md)\n"],
    ["populated parent with empty child", "- parent\n\n  -\n\n    ~~~\n  [Inside](inside.md)\n  ~~~\n# Target\n[Outside](outside.md)\n"],
    ["empty parent gains empty child", "-\n  -\n\n    ~~~\n  [Inside](inside.md)\n  ~~~\n# Target\n[Outside](outside.md)\n"],
    ["same-line empty child", "- -\n\n    ~~~\n  [Inside](inside.md)\n  ~~~\n# Target\n[Outside](outside.md)\n"],
    ["empty child gains paragraph", "- parent\n\n  -\n    content\n\n    ~~~\n    [Inside](inside.md)\n    ~~~\n# Target\n[Outside](outside.md)\n"],
    ["populated nested item keeps several blanks", "- parent\n  - content\n\n\n    ~~~\n    [Inside](inside.md)\n    ~~~\n# Target\n[Outside](outside.md)\n"],
    ["empty sibling ends at blank", "- previous\n-\n\n  ~~~\n[Inside](inside.md)\n~~~\n# Target\n[Outside](outside.md)\n"],
    ["blank within an open fence", "- ~~~\n\n  [Inside](inside.md)\n  ~~~\n# Target\n[Outside](outside.md)\n"],
    ["nonblank NBSP content populates marker line", "- \u00a0\n\n    ~~~\n  [Inside](inside.md)\n  ~~~\n# Target\n[Outside](outside.md)\n"],
    ["nonblank NBSP continuation populates item", "-\n  \u00a0\n\n    ~~~\n  [Inside](inside.md)\n  ~~~\n# Target\n[Outside](outside.md)\n"],
  ])("%s preserves heading and link navigation", (_name, content) => {
    expect(linkedPaths(content)).toEqual(["outside.md"]);
    const targetLine = content.split("\n").indexOf("# Target") + 1;
    expect(shownFrom(content, "target")).toContain(`source line ${targetLine}`);
  });
});
