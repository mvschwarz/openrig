// @ts-check
// The full-screen terminal on a phone (studio.css: on its side in Watch and Type, upright in Type; the keyboard down) covers the agent's
// tabs and the page. Done gives them back: a small button in its top corner that fades after a few seconds (longer the first time it's
// seen) and comes back on a tap near the top or on keyboard focus. Done marks the terminal [data-unfull], which the full-screen rules skip,
// until the phone turns (or the terminal is drawn again: Watch/Type). Sideways, turning upright gives the page back too.

export const FULL_WORDS = Object.freeze({ done: "Done", leave: "Leave the full-screen terminal" });
/** Heard for a turn of the phone. Two lists, not one OR'd query: a phone matches "short or narrow" both upright and on its side, so that
 *  never changes on a turn; the short screen and the orientation each flip. */
export const FULL_MEDIA = ["(pointer: coarse) and (max-height: 520px)", "(orientation: portrait)"];
/** How long Done stays before it fades: the first time it's seen, then after that or a tap near the top. */
export const FULL_FIRST_MS = 8000, FULL_FADE_MS = 3000;
/** A tap this close to the top of the terminal brings Done back. */
export const FULL_TOP_PX = 56;
const SEEN = "termFullDoneSeen";

/**
 * @param {any} term the terminal frame (.bigterm) @param {any} btn the Done button
 * @param {{ store: { get: (k: string, d: any) => any, set: (k: string, v: any) => void }, signal?: AbortSignal, mqs?: any[],
 *   later?: (fn: () => void, ms: number) => () => void }} o
 */
export function wireFullDone(term, btn, { store, signal, mqs = FULL_MEDIA.map((q) => globalThis.matchMedia?.(q)).filter(Boolean), later = (fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); } }) {
  if (!term || !btn || !mqs.length) return;
  let cancel = /** @type {null | (() => void)} */ (null);
  // Full screen is whatever studio.css made it (fixed to the screen): sideways in either mode, upright only in Type.
  const fixed = () => { const cs = term.ownerDocument?.defaultView?.getComputedStyle?.(term); return cs ? cs.position === "fixed" : mqs[0].matches === true; };
  const full = () => !term.hasAttribute("data-unfull") && !term.hasAttribute("data-kbfit") && fixed();
  const show = (/** @type {number} */ ms) => { cancel?.(); btn.removeAttribute("data-faded"); cancel = later(() => { cancel = null; btn.setAttribute("data-faded", ""); }, ms); };
  const enter = () => {
    if (!full()) return;
    const first = !store.get(SEEN, false);
    if (first) store.set(SEEN, true);
    show(first ? FULL_FIRST_MS : FULL_FADE_MS);
  };
  const opts = signal ? { signal } : {};
  btn.addEventListener("click", () => { cancel?.(); cancel = null; term.setAttribute("data-unfull", ""); }, opts);
  btn.addEventListener("focus", () => { if (full()) show(FULL_FADE_MS); }, opts);
  term.addEventListener("pointerdown", (/** @type {any} */ e) => {
    if (!full() || !btn.hasAttribute("data-faded")) return;
    const top = term.getBoundingClientRect?.().top ?? 0;
    if (Number(e?.clientY) - top <= FULL_TOP_PX) show(FULL_FADE_MS);
  }, opts);
  // A turn: whatever Done set is let go, and the screen the phone turned to decides again (full screen shows Done).
  const turned = () => { term.removeAttribute("data-unfull"); cancel?.(); cancel = null; btn.removeAttribute("data-faded"); enter(); };
  for (const mq of mqs) if (typeof mq.addEventListener === "function") mq.addEventListener("change", turned, opts);
  signal?.addEventListener("abort", () => { cancel?.(); cancel = null; }, { once: true });
  enter();
}
