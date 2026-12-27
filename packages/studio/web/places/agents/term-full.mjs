// The full-screen terminal on a phone on its side (studio.css: short and coarse, the keyboard down) covers the agent's tabs and the
// page. Turning the phone upright gives them back; so does Done, a small button in its top corner that fades after a few seconds (longer
// the first time it's seen) and comes back on a tap near the top or on keyboard focus. Done marks the terminal [data-unfull], which the
// full-screen rule skips, until the phone is turned upright again.

export const FULL_WORDS = Object.freeze({ done: "Done", leave: "Leave the full-screen terminal" });
/** The screens the full-screen terminal applies on (studio.css's own media query). */
export const FULL_MEDIA = "(pointer: coarse) and (max-height: 520px)";
/** How long Done stays before it fades: the first time it's seen, then after that or a tap near the top. */
export const FULL_FIRST_MS = 8000, FULL_FADE_MS = 3000;
/** A tap this close to the top of the terminal brings Done back. */
export const FULL_TOP_PX = 56;
const SEEN = "termFullDoneSeen";

/**
 * @param {any} term the terminal frame (.bigterm) @param {any} btn the Done button
 * @param {{ store: { get: (k: string, d: any) => any, set: (k: string, v: any) => void }, signal?: AbortSignal, mq?: any,
 *   later?: (fn: () => void, ms: number) => () => void }} o
 */
export function wireFullDone(term, btn, { store, signal, mq = globalThis.matchMedia?.(FULL_MEDIA), later = (fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); } }) {
  if (!term || !btn || !mq) return;
  let cancel = /** @type {null | (() => void)} */ (null);
  const full = () => mq.matches === true && !term.hasAttribute("data-unfull") && !term.hasAttribute("data-kbfit");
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
  // Upright again: the page is back by itself, and the next turn onto its side is full screen again, with Done.
  const turned = () => { if (!mq.matches) { term.removeAttribute("data-unfull"); cancel?.(); cancel = null; btn.removeAttribute("data-faded"); } else enter(); };
  if (typeof mq.addEventListener === "function") mq.addEventListener("change", turned, opts);
  signal?.addEventListener("abort", () => { cancel?.(); cancel = null; }, { once: true });
  enter();
}
