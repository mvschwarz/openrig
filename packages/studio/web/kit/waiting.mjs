// OpenRig UI kit: waiting(what) and waitFailed(why), 1.28.1. One way Studio says it's waiting on a read, wherever a view waits on data,
// above all a read from another machine or the network, which can take seconds. A person always knows something is happening and roughly
// what, and a slow read never looks broken or empty:
//   - at once, a calm three-dot mark (no spinner);
//   - after a few seconds (WAIT.slowMs), what it's waiting on, in the caller's words: "Reading your Mac mini…";
//   - after longer (WAIT.longMs), that it's still waiting and may be slow or out of reach (never an endless mark with nothing said).
// A screen reader hears the same order: the long line is hidden (visibility, in CSS) until it shows, so the live region never says
// "Still waiting" before a person could see it.
// A read that fails is the caller's to say, with waitFailed(why): the words and one Retry. A machine that can't be reached is named there.
// Pure: strings, no DOM, no imports, no timers. The reveals are CSS (animation-delay on .or-wait-what and .or-wait-long), so a redraw that
// keeps the node keeps its place. Reduced motion: the dots hold still, and the words still appear.
//
//   waiting("Reading your Mac mini…")   →  '<div class="or-wait" role="status" aria-live="polite">…</div>'
//   waitFailed("Your Mac mini couldn't be reached.", { attr: "data-retry-read" })  →  '<div class="or-wait" data-failed role="alert">…<button …>Retry</button></div>'

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** When the words appear, in ms (components.css .or-wait-what and .or-wait-long use the same delays). */
export const WAIT = Object.freeze({ slowMs: 2500, longMs: 15000 });

/** The kit's own words (a caller may pass its own). */
export const WAIT_WORDS = Object.freeze({ long: "Still waiting. It may be slow, or out of reach right now.", retry: "Retry" });

/** A data attribute name a caller's click handler looks for (data-*), else the default. @param {unknown} a */
const attrOf = (a) => (typeof a === "string" && /^data-[a-z][a-z0-9-]{0,40}$/.test(a) ? a : "data-retry");

/**
 * Waiting on a read: the mark at once, then what it waits on, then that it's still waiting.
 * @param {string} what what it's waiting on, in the person's words ("Reading your Mac mini…")
 * @param {{ long?: string, lines?: number[] }} [opts] the line after WAIT.longMs (default WAIT_WORDS.long); lines: grey placeholder lines below
 *   it, each as wide as the given percent (0 is a gap), where the content will be (a thread, a list), so the page keeps its shape while it reads
 */
export function waiting(what, { long = WAIT_WORDS.long, lines = [] } = {}) {
  const ph = lines.length ? `<span class="or-wait-lines" aria-hidden="true">${lines.map((w) => (w > 0 ? `<i style="width:${Math.min(100, Math.round(w))}%"></i>` : "<b></b>")).join("")}</span>` : "";
  return `<div class="or-wait${ph ? " or-wait-ph" : ""}" role="status" aria-live="polite"><span class="or-wait-mark" aria-hidden="true"><i></i><i></i><i></i></span>`
    + `<span class="or-wait-what">${esc(what)}</span><span class="or-wait-long">${esc(long)}</span>${ph}</div>`;
}

/**
 * A read that failed: what happened, and one Retry (a button carrying the caller's data attribute, for its click handler).
 * @param {string} why the reason in the person's words ("Your Mac mini couldn't be reached.")
 * @param {{ retry?: string, attr?: string, value?: string }} [opts] the button's words, its data-* attribute and that attribute's value
 */
export function waitFailed(why, { retry = WAIT_WORDS.retry, attr = "data-retry", value = "" } = {}) {
  return `<div class="or-wait" data-failed role="alert"><span class="or-wait-why">${esc(why)}</span>`
    + `<button class="or-btn small" type="button" ${attrOf(attr)}="${esc(value)}">${esc(retry)}</button></div>`;
}
