// @ts-check
// A preview's id, the one rule shared by the server (discovery, the gateway, Work's result parser) and the pages (Apps, Work): "<project>/<branch>",
// two slugs neither of which can hold "/", so the id is also a plain two-segment path (/apps/preview/shed-app/tidy). Not "~": Markdown takes
// a pair of tildes on a line as strikethrough and eats them.
export const PREVIEW_ID = /^[a-z0-9][a-z0-9.-]{0,39}\/[a-z0-9][a-z0-9.-]{0,59}$/;

/** A text that STARTS "Preview: <project>/<branch>" (agents write it inline): { id, rest }, or null. The id ends at a letter or
 *  digit (Studio's ids never end in "." or "-"), so a sentence's own punctuation after it ("Preview: shed-app/tidy." or "…/tidy, then")
 *  stays in the rest, never in the link. */
export function previewToken(text) {
  const m = /^Preview:\s*([A-Za-z0-9.-]+\/[A-Za-z0-9.-]*[A-Za-z0-9])(?=$|[\s.,;:!?()[\]'"])([\s\S]*)$/i.exec(String(text ?? ""));
  return m && PREVIEW_ID.test(m[1].toLowerCase()) ? { id: m[1].toLowerCase(), rest: m[2] } : null;
}

/** A preview's Studio address, each segment encoded. */
export const previewHref = (/** @type {string} */ id) => `/apps/preview/${String(id).split("/").map(encodeURIComponent).join("/")}`;

/**
 * Markdown with each line that starts "Preview: <project>/<branch>" turned into a link to it (a work item's closing answer is
 * rendered as Markdown, where the bare token never links). A line already linking it is left as it is.
 */
export function previewLinked(text) {
  return String(text ?? "").split("\n").map((line) => {
    const lead = /^\s*/.exec(line)?.[0] ?? "", t = previewToken(line.slice(lead.length));
    return t ? `${lead}Preview: [${t.id}](${previewHref(t.id)})${t.rest}` : line;
  }).join("\n");
}
