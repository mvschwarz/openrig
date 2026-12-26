// release-0.4.7 intent-stage/scaffold-projection — T1 (helper unit vectors) +
// T6 (new outcome scaffold and legacy generic-triple compatibility).
//
// T1 derives its placeholder vectors FROM THE SHIPPED TEMPLATES (every
// proof-contract checkbox text and mini-reqs numbered item across
// scope-templates/*.md must classify placeholder) so template drift breaks
// these tests honestly instead of silently un-classifying a placeholder.
// T6 ensures new progress scaffolds do not invent an acceptance checklist,
// while preserving recognition of generic checkboxes emitted by older versions.

import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  isScaffoldPlaceholderText,
  GENERIC_SCAFFOLD_ACCEPTANCE,
} from "../src/domain/scope/scaffold-placeholder.js";
import { requirementsSection } from "../src/domain/scope/requirement-items.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const TEMPLATES_DIR = path.join(REPO_ROOT, "packages/cli/src/lib/scope-templates");

/** Body of a `## <heading>` section up to the next `#`-heading (test-local,
 *  line-anchored — mirrors the production extractors' section shape). */
function sectionBody(content: string, heading: string): string | null {
  const re = new RegExp(`^##\\s+${heading}\\s*$`, "mi");
  const m = re.exec(content);
  if (!m) return null;
  const rest = content.slice(m.index + m[0].length);
  const next = rest.search(/^#{1,6}\s/m);
  return next === -1 ? rest : rest.slice(0, next);
}

function checkboxTexts(body: string): string[] {
  const out: string[] = [];
  for (const line of body.split("\n")) {
    const m = line.match(/^\s*-?\s*\[(?:\s|x|X|~)\]\s+(.+)$/);
    if (m) out.push(m[1]!.trim());
  }
  return out;
}

function numberedTexts(body: string): string[] {
  const out: string[] = [];
  for (const line of body.split("\n")) {
    const m = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (m) out.push(m[1]!.trim());
  }
  return out;
}

// Derived from the shipped files, so a template that changes shape changes its cell. The slice templates now plan in `## Requirements`
// (numbered R promises); a template that still ships the older `## Mini-requirements` / `## Proof contract` keeps the old cells, since
// scope-audit and review compose still read older slices in that shape.
const TEMPLATE_FILES = fs.readdirSync(TEMPLATES_DIR).filter((f) => f.endsWith(".md")).sort();
const read = (file: string) => fs.readFileSync(path.join(TEMPLATES_DIR, file), "utf8");
const WITH_REQUIREMENTS = TEMPLATE_FILES.filter((f) => requirementsSection(read(f)) !== null);
const WITH_CONTRACT = TEMPLATE_FILES.filter((f) => sectionBody(read(f), "Proof contract") !== null);
const WITH_MINI_REQS = TEMPLATE_FILES.filter((f) => sectionBody(read(f), "Mini-requirements") !== null);
const SLICE_TEMPLATES = ["placeholder.md", "bug-fix.md", "research.md", "release-feature.md", "backlog-deprecation.md", "backlog-tech-debt.md"];
// Every comment out, an unclosed one to the end, until nothing changes: a removal can't join two halves into a new `<!--`.
const noComments = (s: string) => { let prev: string; do { prev = s; s = s.replace(/<!--[\s\S]*?(?:-->|$)/g, ""); } while (s !== prev); return s; };

describe("T1 — isScaffoldPlaceholderText unit vectors", () => {
  it("every shipped slice template plans in `## Requirements`, and an untouched one names no R (Work reads it as not written yet)", () => {
    for (const file of SLICE_TEMPLATES) expect(WITH_REQUIREMENTS, `${file} must have a ## Requirements section`).toContain(file);
    for (const file of WITH_REQUIREMENTS) {
      const section = requirementsSection(read(file))!;
      // The scaffold's example R sits in an HTML comment, which the shared reader drops: no promise until someone writes one.
      expect(section.items, `${file}: an untouched scaffold names no R`).toEqual([]);
      // Anything else left in the section is placeholder text, never an authored item.
      for (const line of section.body.split("\n").map((l) => l.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").trim()).filter(Boolean)) {
        expect(isScaffoldPlaceholderText(line), `${file}: ${line}`).toBe(true);
      }
    }
  });

  it("the shipped PROOF.md scaffold has no `## R<n>` section, and its residue line classifies placeholder", () => {
    const content = read("proof.md");
    expect(noComments(content)).not.toMatch(/^##\s+R\d+\s*$/m);
    const residue = sectionBody(content, "Residue / caveats \\(if any\\)");
    expect(residue, "proof.md must have its residue section").not.toBeNull();
    const texts = noComments(residue!).split("\n").map((l) => l.trim()).filter(Boolean);
    expect(texts.length).toBeGreaterThanOrEqual(1);
    for (const text of texts) expect(isScaffoldPlaceholderText(text), `proof.md: ${text}`).toBe(true);
  });

  it("a template still in the older shape: every proof-contract checkbox text classifies placeholder", () => {
    expect(WITH_CONTRACT, "implementation-prd.md still ships the older shape").toContain("implementation-prd.md");
    let vectors = 0;
    for (const file of WITH_CONTRACT) {
      for (const text of checkboxTexts(sectionBody(read(file), "Proof contract")!)) {
        expect(isScaffoldPlaceholderText(text), `${file}: ${text}`).toBe(true);
        vectors++;
      }
    }
    expect(vectors).toBeGreaterThanOrEqual(WITH_CONTRACT.length);
  });

  it("a template still in the older shape: every mini-reqs numbered item classifies placeholder", () => {
    expect(WITH_MINI_REQS).toContain("implementation-prd.md");
    let vectors = 0;
    for (const file of WITH_MINI_REQS) {
      for (const text of numberedTexts(sectionBody(read(file), "Mini-requirements")!)) {
        expect(isScaffoldPlaceholderText(text), `${file}: ${text}`).toBe(true);
        vectors++;
      }
    }
    expect(vectors).toBeGreaterThanOrEqual(WITH_MINI_REQS.length);
  });

  it("real text is NOT a placeholder", () => {
    expect(isScaffoldPlaceholderText("phone journey video")).toBe(false);
    expect(isScaffoldPlaceholderText("Implementation complete")).toBe(false);
    expect(isScaffoldPlaceholderText("1080p capture of the drawer opening")).toBe(false);
  });

  it("bracket edge: ANY character outside the brackets makes it real", () => {
    expect(isScaffoldPlaceholderText("[P0] ship the drawer")).toBe(false);
    expect(isScaffoldPlaceholderText("a [placeholder-looking] middle")).toBe(false);
    expect(isScaffoldPlaceholderText("[almost].")).toBe(false);
    expect(isScaffoldPlaceholderText("x[wrapped]")).toBe(false);
  });

  it("trims before classifying; degenerate `[]` is a placeholder", () => {
    expect(isScaffoldPlaceholderText("  [padded placeholder]  ")).toBe(true);
    expect(isScaffoldPlaceholderText("[]")).toBe(true);
  });

  it("`[a] and [b]` classifies placeholder — arch-grammar-faithful (starts `[`, ends `]`); deliberately NOT special-cased", () => {
    // The grammar is `^\[.*\]$` verbatim (no private grammar). A real
    // deliverable written this way is written in template grammar — the
    // documented honest edge, pinned here so a future "fix" is a decision.
    expect(isScaffoldPlaceholderText("[a] and [b]")).toBe(true);
  });
});

describe("T6 — progress records outcomes without a second acceptance checklist", () => {
  it("new scaffolds point to attributed proof and have no generic acceptance boxes", () => {
    const content = fs.readFileSync(path.join(TEMPLATES_DIR, "slice-progress.md"), "utf8");
    expect(content).toContain("rig proof show <slice>");
    expect(sectionBody(content, "Current state")).not.toBeNull();
    expect(sectionBody(content, "Outcomes")).not.toBeNull();
    expect(checkboxTexts(content)).toEqual([]);
  });

  it("retains the old generic triple for existing-file placeholder recognition", () => {
    expect([...GENERIC_SCAFFOLD_ACCEPTANCE]).toEqual([
      "Implementation complete", "Tests passing", "Review approved",
    ]);
  });
});

// ---------------------------------------------------------------------------
// release-0.4.7 placeholder-suppression completeness micro-bundle —
// T-B2 (isPlaceholderOnlyBlock unit vectors), T-A grammar
// (hasAuthoredNumberedItem unit vectors), T-C (prose/bullet-only suppression
// pin — asserts the arch-ruled, reviewer-L1 behavior).
// ---------------------------------------------------------------------------

import {
  hasAuthoredNumberedItem,
  isPlaceholderOnlyBlock,
} from "../src/domain/scope/scaffold-placeholder.js";

describe("T-B2 — isPlaceholderOnlyBlock (block-level 'nothing authored here')", () => {
  it("null/empty → false (absence is its own state; callers keep null handling)", () => {
    expect(isPlaceholderOnlyBlock(null)).toBe(false);
    expect(isPlaceholderOnlyBlock("")).toBe(false);
    expect(isPlaceholderOnlyBlock("   \n  \n")).toBe(false);
  });

  it("single fully-bracket-wrapped line → true (the shipped template Intent scaffold)", () => {
    expect(isPlaceholderOnlyBlock("[The recorded intent, verbatim — what was asked for and why.]")).toBe(true);
    expect(isPlaceholderOnlyBlock("\n  [padded placeholder]  \n")).toBe(true);
  });

  it("multi-line per-LINE case: `[a]\\n[b]` → true (the whole-string trim would miss this)", () => {
    expect(isPlaceholderOnlyBlock("[a]\n[b]")).toBe(true);
  });

  it("blank lines are ignored between placeholder lines", () => {
    expect(isPlaceholderOnlyBlock("[a]\n\n[b]\n")).toBe(true);
  });

  it("ANY authored line makes the block authored (mixed → false)", () => {
    expect(isPlaceholderOnlyBlock("[a]\nreal authored words")).toBe(false);
    expect(isPlaceholderOnlyBlock("The founder's exact words.")).toBe(false);
  });
});

describe("T-A grammar — hasAuthoredNumberedItem (the ONE authored-numbered-item grammar)", () => {
  it("dot-form and paren-form authored items both count (`1.` / `1)`)", () => {
    expect(hasAuthoredNumberedItem("1. Drawer opens from the right side.")).toBe(true);
    expect(hasAuthoredNumberedItem("1) Drawer opens from the right side.")).toBe(true);
  });

  it("placeholder-only numbered item → false (template `1. [...]` scaffold)", () => {
    expect(hasAuthoredNumberedItem("1. [The concise one-glance requirement tier.]")).toBe(false);
  });

  it("null → false", () => {
    expect(hasAuthoredNumberedItem(null)).toBe(false);
  });

  it("T-C: prose-only body → false (reviewer-L1 ruling — deliberately not-authored)", () => {
    expect(hasAuthoredNumberedItem("Some prose describing intent without structure.")).toBe(false);
  });

  it("T-C: bullet-only body → false (bullets are not the numbered requirement tier)", () => {
    expect(hasAuthoredNumberedItem("- bullet item one\n- bullet item two")).toBe(false);
  });

  it("T-C: mixed prose + one authored numbered item → true", () => {
    expect(hasAuthoredNumberedItem("Context prose first.\n\n1. One real observable outcome.")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// PM dogfood #1 (qitem-20260720015700-630eef64) — isPristineScaffoldSection:
// the SECTION-level pristine test (every non-blank line is scaffold
// placeholder content, allowing the template's structural list markers).
// Dynamic import so this file still collects while the predicate is unbuilt
// (the RED phase reads as assertion failures, not a module-load crash).
// ---------------------------------------------------------------------------

describe("isPristineScaffoldSection — section-level pristine grammar (PM dogfood #1)", () => {
  type Fn = (body: string | null) => boolean;
  const load = async (): Promise<Fn> => {
    const mod = (await import("../src/domain/scope/scaffold-placeholder.js")) as Record<string, unknown>;
    expect(typeof mod.isPristineScaffoldSection, "isPristineScaffoldSection must be exported from the twin module").toBe("function");
    return mod.isPristineScaffoldSection as Fn;
  };

  it("template mini-reqs row (numbered marker + bracket text) is pristine", async () => {
    const fn = await load();
    expect(fn("1. [The concise one-glance requirement tier — this is where approval starts.]")).toBe(true);
  });

  it("template proof-contract row (checkbox marker + bracket text) is pristine", async () => {
    const fn = await load();
    expect(fn("- [ ] [One promised deliverable, written as an observable outcome — captured.]")).toBe(true);
  });

  it("multi-row all-placeholder section (bare + bulleted + numbered) is pristine", async () => {
    const fn = await load();
    expect(fn("[intro placeholder]\n\n1. [one]\n- [ ] [two]\n- [three]")).toBe(true);
  });

  it("an authored numbered row makes the section NOT pristine", async () => {
    const fn = await load();
    expect(fn("1. first authored requirement")).toBe(false);
  });

  it("MIXED placeholder + authored rows is NOT pristine (mixed-authored stays canonical)", async () => {
    const fn = await load();
    expect(fn("1. [placeholder row]\n2. real authored outcome")).toBe(false);
  });

  it("authored prose is NOT pristine (malformed authored stays visible)", async () => {
    const fn = await load();
    expect(fn("authored prose, deliberately no numbered items")).toBe(false);
  });

  it("null and blank-only are NOT pristine (absence is its own state — never triggers fallback)", async () => {
    const fn = await load();
    expect(fn(null)).toBe(false);
    expect(fn("")).toBe(false);
    expect(fn("   \n \n")).toBe(false);
  });
});

describe("isAuthoredContractSection", () => {
  it("a section holding only comments authors nothing, even when removing one would join two halves into a new comment", async () => {
    const { isAuthoredContractSection } = await import("../src/domain/scope/scaffold-placeholder.js");
    expect(isAuthoredContractSection("\n<!-- checkboxes go here -->\n")).toBe(false);
    expect(isAuthoredContractSection("<!-<!-- x -->- y -->")).toBe(false);
    expect(isAuthoredContractSection("<!-- unclosed")).toBe(false);
    expect(isAuthoredContractSection("- [ ] A real promise. <!-- proof-item: a -->")).toBe(true);
  });

  it("the pristine scaffold placeholder with a comment beside it authors nothing, as the placeholder alone doesn't", async () => {
    const { isAuthoredContractSection, isPristineScaffoldSection } = await import("../src/domain/scope/scaffold-placeholder.js");
    expect(isPristineScaffoldSection("- [ ] [One promised deliverable]")).toBe(true);
    expect(isAuthoredContractSection("- [ ] [One promised deliverable]")).toBe(false);
    expect(isAuthoredContractSection("<!-- a note -->\n- [ ] [One promised deliverable]")).toBe(false);
    expect(isAuthoredContractSection("- [ ] [One promised deliverable] <!-- proof-item: a -->")).toBe(false);
  });
});
