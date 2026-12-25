// The R promises of a slice's `## Requirements`, read exactly as Studio's Work reads SPEC.md (planproof.mjs parseSpec), so `rig proof
// add` and the review composer name the same promises the person sees in Work.
//
// PARITY CONTRACT: this file is a byte-equivalent twin. It exists identically at
//   packages/cli/src/lib/scope/requirement-items.ts
//   packages/daemon/src/domain/scope/requirement-items.ts
// and scope-audit-parity's CLASSIFIER_FILES checks that in CI. Change both together.

export interface RequirementItem {
  /** "R1": an R's number is a number, so `R01` is R1. */
  id: string;
  /** The bullet's first line as written, label included ("R1. Book a class. Observable: it shows under My bookings."). */
  text: string;
  /** The promise as Work shows it: after the label, before "Observable:", wrapped lines joined ("Book a class."). */
  promise: string;
  /** Its Observable check (after "Observable:"), or null when it has none. A judgment binds to it as well as to the promise. */
  observable: string | null;
  /** The bullet's 1-based line in the document as given, so a citation points at the authored R, never an example that repeats it. */
  line: number;
}

/**
 * The first requirements section of a document: its R items and its body (HTML comments and fenced blocks removed, as Work reads
 * it), or null when there's no such section. HTML comments and fenced blocks aren't the plan (the scaffold's own example sits in a
 * comment), the heading may carry a one-word qualifier ("Key requirements", never "Non-requirements"), a bullet is indented at most
 * three spaces, and a `**R1. …**` label loses its bold, read over the whole bullet (its wrapped lines joined first, as Work joins
 * them), so a bold label that wraps is still an R. A bracketed scaffold bullet (`- [R1. …]`) is not an R.
 */
export function requirementsSection(doc: string): { items: RequirementItem[]; body: string } | null {
  let fence: string | null = null, inReq = false, found = false;
  const items: RequirementItem[] = [], body: string[] = [];
  // The bullet being read: its first line as written, its whole text with wrapped lines joined, and its line number.
  let open: { first: string; whole: string; line: number } | null = null;
  const settle = () => {
    if (!open) return;
    const m = /^\s*R(\d{1,3})\b[.:)\s-]*(.*)$/.exec(open.whole.replace(/^\*\*(R\d+\b(?:[^`*]|`[^`]*`)*?)\*\*/, "$1"));
    if (m) {
      const [promise, observable] = m[2]!.split(/\*Observable:\*|\*\*Observable:\*\*|_Observable:_|(?<=[.!?])\s+Observable:/i);
      items.push({ id: `R${Number(m[1])}`, text: open.first, line: open.line, promise: promise!.trim(), observable: observable?.trim() || null });
    }
    open = null;
  };
  // HTML comments are removed as Work removes them (a wrapped line after one still joins its bullet); each remaining line keeps the
  // number of the line it starts on in the document as given.
  const lines: string[] = [], at: number[] = [];
  { let text = "", line = 1, start = 1;
    const push = () => { lines.push(text.replace(/\r$/, "")); at.push(start); text = ""; };
    for (const part of doc.split(/(<!--[\s\S]*?(?:-->|$))/)) {
      if (part.startsWith("<!--")) { line += (part.match(/\n/g) ?? []).length; continue; }
      const rows = part.split("\n");
      rows.forEach((row, i) => { if (i > 0) { push(); line += 1; start = line; } text += row; });
    }
    push(); }
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n]!;
    const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) { if (f && f[1]![0] === fence[0] && f[1]!.length >= fence.length && !f[2]!.trim()) fence = null; continue; }
    if (f) { fence = f[1]!; continue; }
    const h = /^##\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) {
      settle();
      if (inReq) break;   // Work reads the first requirements section only
      inReq = !found && /^(?!non[\s-])(?:[a-z]+[\s-])?requirements\b/i.test(h[1]!);
      found ||= inReq;
      continue;
    }
    if (!inReq) continue;
    body.push(line);
    const b = /^\s{0,3}[-*+]\s+(.*)$/.exec(line);
    if (!b) {
      if (open && /^\s{2,}\S/.test(line)) open.whole += " " + line.trim();   // a wrapped bullet, as Work joins it (a blank line doesn't end it)
      continue;
    }
    settle();
    const text = b[1]!.trim();
    open = { first: text, whole: text, line: at[n]! };
  }
  settle();
  return found ? { items, body: body.join("\n").trim() } : null;
}

/** Just the R items, or null when the document has no requirements section. */
export function parseRequirementItems(doc: string): RequirementItem[] | null {
  return requirementsSection(doc)?.items ?? null;
}
