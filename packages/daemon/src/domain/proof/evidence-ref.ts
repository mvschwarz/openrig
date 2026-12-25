/** How an artifact's `evidences:` ref names a promise, the one rule for every reader of a slice's proof (the review composer's
 *  DELIVERED and the scope view's paired count), matching what `rig proof add` accepts and writes. */
export interface EvidenceTarget {
  /** The promise as shown: a checkbox item's text, or an R's promise. */
  text: string;
  /** The authored bullet as written (an R's whole bullet, wrapped lines joined), when it differs from `text`. */
  rawText?: string;
  /** A SPEC.md R item's number ("R1"), when the promises are Studio's R list. */
  rId?: string;
}

/** Whether `ref` names `targets[index]`. An R is named by its number (which names that R alone), else by a position ("01" is the
 *  first R; a number in range names that R alone), else by its text, which covers only the first R written that way, so two Rs with
 *  one promise and different checks are never both covered by one ref. A checkbox item is named by its text or its 1-based position. */
export function refMatches(ref: string, targets: readonly EvidenceTarget[], index: number): boolean {
  const trimmed = ref.trim();
  const p = targets[index]!;
  if (p.rId) {
    // An R's id names that R only: an earlier R whose promise reads "R2" is never covered by the ref "R2".
    const named = targets.findIndex((q) => q.rId !== undefined && q.rId === trimmed.toUpperCase());
    if (named >= 0) return named === index;
    // A number in range is a position, as `rig proof add` reads it: an earlier R whose promise reads "2" is never covered by "2".
    const position = /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : 0;
    if (position >= 1 && position <= targets.length) return position === index + 1;
    const byText = (q: EvidenceTarget) => trimmed === q.text || trimmed === q.rawText;
    return byText(p) && targets.findIndex(byText) === index;
  }
  return trimmed === p.text.trim() || trimmed === String(index + 1);
}
