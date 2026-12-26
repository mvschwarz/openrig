// @ts-check
// What a Decide saves as, ONE rule for the card's "Saves as" line and the record the server writes (the card once guessed on its own
// and showed "<question>?: <answer>", and never the answer for a typed one). Pure, no DOM,
// importable from the browser and from the server (lib/decision-from-answer.mjs imports it: one copy).
// The rule (recordFromAnswer):
// - a proposed TOPIC (proposalOf's topicOnly: "Retry policy", or a template cut at its "<") left as proposed: "<topic>: <answer>";
// - a proposed FULL title left as proposed ("<topic>: <answer>", split at its last ": ", so "02:00" or a topic with a colon stays whole):
//   kept when its answer part is the answer given, or starts with it at a word boundary ("SQLite (in-memory for tests)" for SQLite), or
//   the answer is a plain yes to it ("Yes", "Approve"), case and an end stop aside; otherwise "<topic>: <the answer given>". A title never names an answer the person didn't give (once "Workspace scripts: Node" saved with decision Python; agents follow the title);
// - otherwise the person's own title, else the proposed title, else "<the item's subject>: <answer>";
// - the subject is the item's title (else its first question) on one line, without its trailing "?", ":" or ".", at most 70 characters;
// - the answer is the chosen options' labels joined by "; ", or the typed answer; the title is at most 120 characters.

/** @param {unknown} s */
export const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

/** At most n characters, with "…" when it's longer: cut at the last word boundary in its final stretch, never mid-word (not
 *  "do you have the menu i:"); a long last word (an answer with no space near the end) is cut at n instead, so the answer
 *  never drops out whole. @param {string} s @param {number} n */
export const clip = (s, n) => {
  if (s.length <= n) return s;
  const cut = s.slice(0, n - 1), at = cut.search(/\s+\S*$/);
  return `${(at >= n - 25 ? cut.slice(0, at) : cut).replace(/[\s,;:(]+$/, "")}…`;
};

/** @param {string | null | undefined} title @param {string | null | undefined} [firstQuestion] */
export const subjectOf = (title, firstQuestion) => clip(oneLine(title ?? firstQuestion ?? "Decision").replace(/[?:.]+$/, ""), 70);

/** The answer as recorded: chosen labels joined by "; ", else the typed words. @param {string[]} labels @param {string} [text] */
export const decisionText = (labels, text = "") => oneLine(labels.length ? labels.join("; ") : text);

/** The saved title. `sent`: the title the card sends (the person's edit, else the proposal's own title, as the card sends it back).
 *  @param {{ proposal?: { title?: string | null, topicOnly?: boolean } | null, sent?: string | null, decision?: string, subject?: string }} o */
export function savedTitle({ proposal = null, sent = "", decision = "", subject = "" }) {
  const p = proposal ?? {}, s = oneLine(sent), d = oneLine(decision), pt = oneLine(p.title);
  const asProposed = !!pt && (!s || s === pt);   // the person left the proposal's title as it came
  if (asProposed && p.topicOnly) return clip(`${pt}: ${d}`, 120);
  if (asProposed && d) {
    const cut = pt.lastIndexOf(": ");
    if (cut > 0 && !agrees(pt.slice(cut + 2), d)) return clip(`${pt.slice(0, cut)}: ${d}`, 120);
  }
  return clip(s || pt || `${subject}: ${d}`, 120);   // the 120 cap holds for an edited or proposed title too, at a word boundary
}

/** Answers that accept the proposal as it stands ("Retry policy: 3 tries then backoff" answered "Yes" keeps what was agreed
 *  to; "No" doesn't). The whole answer, case and an end stop aside: "Yes, but 5 tries" is the person's own words. */
const ACCEPT = new Set(["yes", "y", "ok", "okay", "approve", "approved", "agree", "agreed", "accept", "accepted", "confirm", "confirmed", "go ahead", "sounds good", "lgtm"]);
/** A proposed answer agrees with the one given: the same words, the given words then more ("SQLite (in-memory for tests)" for "SQLite";
 *  never "Node" for "No"), or a plain yes to it; case, spacing and an end stop aside. @param {string} proposed @param {string} given */
const agrees = (proposed, given) => {
  const n = (/** @type {string} */ x) => oneLine(x).replace(/[.!]+$/, "").toLowerCase(), a = n(proposed), b = n(given);
  return !!b && (a === b || ACCEPT.has(b) || (a.startsWith(b) && !/[\p{L}\p{N}]/u.test(a.charAt(b.length))));
};
