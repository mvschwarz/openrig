// OPR.0.4.0.33 — pure markdown progress-edit helpers. These back the
// `rig scope ... progress` update verb. They must edit surgically:
// preserve the `# H1` title source + YAML frontmatter byte-for-byte,
// touch only the targeted section/row, and write the UI-valid shape
// (`- [ ]` / `- [x]` / `- [~]`) that progress-indexer.ts parses.

import { describe, expect, it } from "vitest";

import {
  addProgressRow,
  setProgressRow,
  statusIndicator,
} from "../src/lib/scope/progress-edit.js";
import { ScopeCliError } from "../src/lib/scope/types.js";

const SCAFFOLD = `---
id: OPR.0.4.0.1
stage: wip
verified: 2026-06-20 against scaffold
---
# Progress — Example Slice

## Acceptance

- [ ] Implementation complete
- [ ] Tests passing

## Notes

_Add progress notes here._
`;

describe("statusIndicator", () => {
  it("maps the three status words to indexer indicators", () => {
    expect(statusIndicator("active")).toBe(" ");
    expect(statusIndicator("done")).toBe("x");
    expect(statusIndicator("blocked")).toBe("~");
  });
});

describe("addProgressRow", () => {
  it("adds under an existing heading with closing hashes", () => {
    const original = "## Acceptance ###\n\n- [ ] First\n\n## Next\n";
    const opts = { section: "Acceptance", text: "Second", status: "done" } as const;
    const expected = original.replace("First\n", "First\n- [x] Second\n");
    expect(addProgressRow(original, opts).content).toBe(expected);
    expect(addProgressRow(expected, opts).changed).toBe(false);
  });

  it("appends a row under an existing section in UI-valid shape", () => {
    const { content, changed } = addProgressRow(SCAFFOLD, {
      section: "Acceptance",
      text: "Guard approved",
      status: "active",
    });
    expect(changed).toBe(true);
    // New row lands at the end of the Acceptance section, before ## Notes.
    expect(content).toMatch(/- \[ \] Tests passing\n- \[ \] Guard approved\n\n## Notes/);
    // Frontmatter + H1 untouched.
    expect(content.startsWith("---\nid: OPR.0.4.0.1\n")).toBe(true);
    expect(content).toContain("# Progress — Example Slice");
  });

  it.each(["Acceptance", "Rail"])("keeps CRLF when adding to %s", (section) => {
    const opts = { section, text: "Reviewed", status: "done" } as const;
    const crlf = SCAFFOLD.replaceAll("\n", "\r\n");
    const expected = addProgressRow(SCAFFOLD, opts).content.replaceAll("\n", "\r\n");
    expect(addProgressRow(crlf, opts).content).toBe(expected);
  });

  it("leaves existing mixed line endings in place", () => {
    const source = "# Progress\r\n## Rail\n- [ ] Existing\n\n## Notes\r\n";
    const { content } = addProgressRow(source, { section: "Rail", text: "Reviewed", status: "done" });
    expect(content).toBe(source.replace("Existing\n", "Existing\n- [x] Reviewed\n"));
  });

  it("writes the done/blocked indicators from --status", () => {
    const done = addProgressRow(SCAFFOLD, { section: "Acceptance", text: "Shipped", status: "done" });
    expect(done.content).toContain("- [x] Shipped");
    const blocked = addProgressRow(SCAFFOLD, { section: "Acceptance", text: "Waiting on QA", status: "blocked" });
    expect(blocked.content).toContain("- [~] Waiting on QA");
  });

  it("creates the section (## Rail default) when absent, appended after the last section", () => {
    const { content } = addProgressRow(SCAFFOLD, { section: "Rail", text: "First rail item", status: "active" });
    expect(content).toMatch(/## Rail\n\n- \[ \] First rail item/);
    // Appended after the pre-existing trailing section, not before it.
    expect(content.indexOf("## Notes")).toBeLessThan(content.indexOf("## Rail"));
  });

  it("is idempotent: adding an identical (section, text, status) row is a no-op", () => {
    const once = addProgressRow(SCAFFOLD, { section: "Acceptance", text: "Implementation complete", status: "active" });
    expect(once.changed).toBe(false);
    expect(once.content).toBe(SCAFFOLD);
  });

  it("refuses to create a conflicting duplicate: same text, different status → error pointing at --set", () => {
    expect(() =>
      addProgressRow(SCAFFOLD, { section: "Acceptance", text: "Implementation complete", status: "done" }),
    ).toThrow(ScopeCliError);
  });

  it("never rewrites unrelated lines or the frontmatter", () => {
    const { content } = addProgressRow(SCAFFOLD, { section: "Acceptance", text: "New thing", status: "active" });
    expect(content).toContain("verified: 2026-06-20 against scaffold");
    expect(content).toContain("_Add progress notes here._");
  });
});

describe("setProgressRow", () => {
  it("rewrites only the matched row's indicator, preserving the rest", () => {
    const { content, changed } = setProgressRow(SCAFFOLD, { text: "Tests passing", status: "done" });
    expect(changed).toBe(true);
    expect(content).toContain("- [x] Tests passing");
    // The sibling row is untouched.
    expect(content).toContain("- [ ] Implementation complete");
  });

  it("blocked status writes the ~ indicator", () => {
    const { content } = setProgressRow(SCAFFOLD, { text: "Implementation complete", status: "blocked" });
    expect(content).toContain("- [~] Implementation complete");
  });

  it("is idempotent: setting a row to its current status is a no-op", () => {
    const { content, changed } = setProgressRow(SCAFFOLD, { text: "Implementation complete", status: "active" });
    expect(changed).toBe(false);
    expect(content).toBe(SCAFFOLD);
  });

  it("errors when no row matches the exact trimmed text", () => {
    expect(() => setProgressRow(SCAFFOLD, { text: "nonexistent row", status: "done" })).toThrow(/nonexistent row/);
  });

  it("errors when more than one row matches (ambiguous; v0 refuses)", () => {
    const dup = SCAFFOLD.replace("- [ ] Tests passing", "- [ ] Dupe\n- [ ] Dupe");
    expect(() => setProgressRow(dup, { text: "Dupe", status: "done" })).toThrow(ScopeCliError);
  });
});

it("creates the requested H2 section when the document title has the same text", () => {
  const source = "# Rail\n\nDocument introduction.\n";
  expect(addProgressRow(source, { section: "Rail", text: "Release verified", status: "done" }).content)
    .toBe("# Rail\n\nDocument introduction.\n\n## Rail\n\n- [x] Release verified\n");
});

it("does not mistake a deeper subsection for the requested H2 section", () => {
  const source = "# Progress\n\n## Work\n\n### Rail\n\nExisting detail.\n";
  expect(addProgressRow(source, { section: "Rail", text: "Release verified", status: "done" }).content)
    .toBe(source + "\n## Rail\n\n- [x] Release verified\n");
});


describe("progress edits preserve HTML comments", () => {
  const comment = "<!--\n## Rail\n- [ ] Ship it\n```md\n-->";

  it("sets the visible row without treating a commented duplicate as ambiguous", () => {
    const content = `# Progress\n${comment}\n## Rail\n- [ ] Ship it\n`;
    expect(setProgressRow(content, { text: "Ship it", status: "done" }).content)
      .toBe(`# Progress\n${comment}\n## Rail\n- [x] Ship it\n`);
  });

  it("adds under the visible heading and outside a trailing comment", () => {
    const content = `# Progress\n${comment}\n## Rail\n<!--\n- [x] Ship it\n-->\n`;
    expect(addProgressRow(content, { section: "Rail", text: "Ship it", status: "active" }).content)
      .toBe(`# Progress\n${comment}\n## Rail\n- [ ] Ship it\n<!--\n- [x] Ship it\n-->\n`);
  });

  it("does not update a row inside an unclosed comment", () => {
    expect(() => setProgressRow("# Progress\n<!--\n- [ ] Hidden\n", { text: "Hidden", status: "done" }))
      .toThrow(/No progress row/);
  });
});

describe("progress edits preserve fenced examples", () => {
  it.each(["```md", "~~~md", "````md", "   ```md"])("sets only the real row after %s", (opening) => {
    const marker = opening.trimStart().startsWith("~") ? "~" : "`";
    const closing = marker.repeat(5);
    const example = [opening, "## Rail", "- [ ] Ship it", marker.repeat(2), "- [ ] Still an example", closing].join("\n");
    const content = `# Progress\n${example}\n## Rail\n- [ ] Ship it\n`;
    const result = setProgressRow(content, { text: "Ship it", status: "done" });
    expect(result.content).toBe(`# Progress\n${example}\n## Rail\n- [x] Ship it\n`);
  });

  it.each(["\n", "\r\n"])("does not update a row that exists only in a code block (%j)", (newline) => {
    const content = ["# Progress", "## Rail", "```md", "- [ ] Example", "```", ""].join(newline);
    expect(() => setProgressRow(content, { text: "Example", status: "done" })).toThrow(/No progress row/);
  });

  it("ignores example headings and duplicates when adding a row", () => {
    const example = "```md\n## Rail\n- [x] Ship it\n```";
    const content = `# Progress\n${example}\n## Rail\n${example}\n\n## Notes\nKeep this.\n`;
    const result = addProgressRow(content, { section: "Rail", text: "Ship it", status: "active" });
    expect(result.content).toBe(`# Progress\n${example}\n## Rail\n${example}\n- [ ] Ship it\n\n## Notes\nKeep this.\n`);
  });

  it("inserts outside an unclosed example at the end of the section", () => {
    const content = "# Progress\n## Rail\n- [ ] Existing\n\n```md\n## Example\n- [ ] Ship it\n";
    const result = addProgressRow(content, { section: "Rail", text: "Ship it", status: "active" });
    expect(result.content).toBe(content.replace("- [ ] Existing", "- [ ] Existing\n- [ ] Ship it"));
  });
});
