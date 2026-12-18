// @ts-check
// A card's text in its parts, so a person can see quickly what's going on and decide.
// Agents write a Needs you card in the parts agents are asked to use, each a paragraph led by a bold label:
// **The problem:**, **Question:**, **Why it's your call:**, **The facts:**, **What each answer leads to:**, and a closing
// **Asker and owner:**. The card reads the problem and the question open, puts each answer's result under its own option, and folds the
// background (why it's the person's call, the facts, who asked) behind one click. Text without these labels is read whole.

/** @typedef {"problem" | "question" | "why" | "facts" | "outcomes" | "asker" | "other"} PartKey */
/** @typedef {{ key: PartKey, label: string, text: string }} Part */

const LABEL = /^\*\*([^*\n]{2,48}?):?\*\*:?[ \t]*/;
// A known label written plain ("Asker and owner: admin-b@ops."), at a line's start: only the known ones, so an ordinary "Note: …" stays text.
const PLAIN = /^((?:the )?problem|(?:the )?question|why it'?s your call|(?:the )?facts|what each answer leads to|asker and owner|card by|asked by):[ \t]*/i;
/** @type {Array<[RegExp, PartKey]>} */
const KINDS = [
  [/^(?:the )?problem$/i, "problem"],
  [/^(?:the )?(?:question|decision|ask)$/i, "question"],
  [/^why (?:it'?s|this is) your call$/i, "why"],
  [/^(?:the )?facts$/i, "facts"],
  [/^what (?:each|your) answer(?:s)? leads? to$/i, "outcomes"],
  [/^(?:asker(?: and owner)?|owner|card by|asked by)$/i, "asker"],
];
const kindOf = (/** @type {string} */ label) => KINDS.find(([re]) => re.test(label.trim().replace(/[’]/g, "'")))?.[1] ?? "other";
/** The background parts, folded until asked for. */
export const BACKGROUND = /** @type {ReadonlySet<PartKey>} */ (new Set(["why", "facts", "asker"]));
/** What the fold says it holds, in the order it holds them. */
export const BG_WORDS = Object.freeze({ why: "why it's your call", facts: "the facts", asker: "who asked" });

/**
 * The card's parts, in the order written, or null when the text isn't written in parts (fewer than two known labels): then it's read whole.
 * Text before the first label is a part of its own ("other", no label).
 * @param {unknown} text @returns {Part[] | null}
 */
export function cardParts(text) {
  const src = String(text ?? "").replace(/\r\n?/g, "\n");
  if (!src.trim()) return null;
  /** @type {Part[]} */ const parts = [];
  /** @type {Part | null} */ let cur = null;
  let fence = false;
  for (const line of src.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const m = fence ? null : LABEL.exec(line) ?? PLAIN.exec(line);
    if (m) {
      if (cur) parts.push(cur);
      cur = { key: kindOf(m[1]), label: m[1].trim(), text: line };
    } else if (cur) cur.text += `\n${line}`;
    else cur = { key: "other", label: "", text: line };
  }
  if (cur) parts.push(cur);
  const out = parts.map((p) => ({ ...p, text: p.text.replace(/\s+$/, "") })).filter((p) => p.text.trim());
  return out.filter((p) => p.key !== "other").length >= 2 ? out : null;
}

const norm = (/** @type {string} */ s) => s.toLowerCase().replace(/[’]/g, "'").replace(/\((?:recommended|default)\)/g, "").replace(/[^a-z0-9' ]+/g, " ").replace(/\s+/g, " ").trim();
/**
 * The results the "What each answer leads to" part lists: one per line, "<answer>: <what happens>" (a list item or a plain line).
 * @param {string} text the part, its label included @returns {Array<{ answer: string, result: string }>}
 */
export function outcomesOf(text) {
  const body = String(text ?? "").replace(LABEL, "");
  /** @type {Array<{ answer: string, result: string }>} */ const out = [];
  for (const raw of body.split("\n")) {
    const line = raw.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").trim();
    const m = /^\**([^:*]{1,120}?)\**:\s+(.+)$/.exec(line);
    if (m) { const r = m[2].trim(); out.push({ answer: m[1].trim(), result: r.charAt(0).toUpperCase() + r.slice(1) }); }   // read on its own, under its option
  }
  return out;
}
/**
 * Each option's result: option id -> result. A result names its option by its words, or one starting with the other ("Yes" for
 * "Yes, permit + Stripe Tax"). The skill lists results in the options' order, so when there's one result per option and every result that
 * names an option sits at that option's place, the others take theirs by place. Otherwise null: the part is read where it was written,
 * whole, and nothing is guessed.
 * @param {Array<{ id: string, label: string }>} options @param {Array<{ answer: string, result: string }>} outcomes
 * @returns {Map<string, string> | null}
 */
export function resultsByOption(options, outcomes) {
  if (!outcomes.length || !options.length) return null;
  const at = outcomes.map((o) => {
    const a = norm(o.answer);
    const hits = options.map((x, i) => [i, norm(x.label)]).filter(([, l]) => !!l && !!a && (l === a || String(l).startsWith(a) || a.startsWith(String(l))));
    return hits.length === 1 ? Number(hits[0][0]) : -1;
  });
  const named = at.filter((i) => i >= 0);
  if (new Set(named).size !== named.length) return null;   // two results for one option
  if (named.length !== outcomes.length) {
    if (outcomes.length !== options.length || at.some((i, n) => i >= 0 && i !== n)) return null;
    for (let n = 0; n < at.length; n++) at[n] = n;
  }
  return new Map(at.map((i, n) => [options[i].id, outcomes[n].result]));
}
/**
 * The card's text split for reading: `main` (read open, in the order written), `background` (folded), `results` (option id -> what
 * happens, shown under each option), `folded` (the fold's words). `main` is the whole text when it isn't written in parts.
 * @param {unknown} text @param {Array<{ id: string, label: string }>} [options] the card's options (one question's)
 */
export function splitCard(text, options = []) {
  const parts = cardParts(text);
  if (!parts) return { main: String(text ?? ""), background: "", results: null, folded: [] };
  const oc = parts.find((p) => p.key === "outcomes");
  const results = oc ? resultsByOption(options, outcomesOf(oc.text)) : null;
  const main = parts.filter((p) => !BACKGROUND.has(p.key) && !(results && p === oc)).map((p) => p.text).join("\n\n");
  const bg = parts.filter((p) => BACKGROUND.has(p.key));
  const folded = [...new Set(bg.map((p) => BG_WORDS[/** @type {"why"|"facts"|"asker"} */ (p.key)]))];
  return { main, background: bg.map((p) => p.text).join("\n\n"), results, folded };
}
