import { expect, it } from "vitest";
import { referenceLines } from "../src/reading.js";

const origin = { root: "project", path: "docs/index.md" };

it.each([
  ["[Plain](guide.md)", "docs/guide.md"],
  ['[Plain](guide.md "Read (draft)")', "docs/guide.md"],
  ["[Draft](guide(v2).md)", "docs/guide(v2).md"],
  ['[Draft](guide(v(2)).md "Read draft")', "docs/guide(v(2)).md"],
  ["[Draft](guide(v(2(a))).md)", "docs/guide(v(2(a))).md"],
  [String.raw`[Draft](guide\(v2\).md)`, "docs/guide(v2).md"],
])("preserves the complete destination in %s", (text, path) => {
  expect(referenceLines(text, origin).map(line => line.action)).toEqual([
    { type: "file-open", target: { root: "project", path } },
  ]);
});

it("preserves parentheses in an external URL", () => {
  expect(referenceLines("[Reference](https://example.org/guide(v2))", origin)[0]?.action)
    .toEqual({ type: "external-open", url: "https://example.org/guide(v2)" });
});

it("keeps bracketed destinations and suppresses duplicate prose-path actions", () => {
  const lines = referenceLines('[Draft](<guide (v2).md>) [Plain](guide(v2).md) and notes/next.md', origin, { prosePaths: true });
  expect(lines.map(line => line.action)).toEqual([
    { type: "file-open", target: { root: "project", path: "docs/guide (v2).md" } },
    { type: "file-open", target: { root: "project", path: "docs/guide(v2).md" } },
    { type: "file-open", target: { root: "project", path: "docs/notes/next.md" } },
  ]);
});

it("does not offer a truncated destination for unbalanced parentheses", () => {
  expect(referenceLines("[Draft](guide(v2.md)", origin)).toEqual([]);
});
