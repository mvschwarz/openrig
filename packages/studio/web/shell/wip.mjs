// @ts-check
// The work-in-progress line: until launch, the top of every Studio
// page says OpenRig is still a work in progress, as app.openrig.ai does (one product). Quiet: muted text on a thin band, no link, no badge,
// no apology. Its × hides it for this browser session; it's back on the next visit.
// ONE SWITCH, REMOVE AT LAUNCH: WORK_IN_PROGRESS (false turns it off).
export const WORK_IN_PROGRESS = false;   // off: the public 0.8.0 Studio is its launch
export const WIP_WORDS = Object.freeze({
  line: "OpenRig is still a work in progress, so expect some disruptions while we build it.",
  short: "A work in progress: expect some disruptions.",
  hide: "Hide for now",
});
/** sessionStorage: hidden for this browser session. */
export const WIP_KEY = "openrig:wip-hidden";
const hiddenNow = () => { try { return globalThis.sessionStorage?.getItem(WIP_KEY) === "1"; } catch { return false; } };
/** The band's HTML (the shell slots it above the page, beside its other bands), or "" when off or hidden. */
export const wipBand = (on = WORK_IN_PROGRESS) => (!on || hiddenNow() ? ""
  : `<div class="wip-line" role="note" data-wip><span class="wip-long">${WIP_WORDS.line}</span><span class="wip-short">${WIP_WORDS.short}</span><button type="button" class="wip-hide" data-wip-hide aria-label="${WIP_WORDS.hide}" title="${WIP_WORDS.hide}">×</button></div>`);
/** Its × (once per page): remembered for the session, and the band goes. @param {Document} [doc] */
export function installWip(doc = globalThis.document) {
  doc?.addEventListener("click", (e) => {
    const b = /** @type {Element | null} */ (e.target instanceof Element ? e.target : null)?.closest("[data-wip-hide]");
    if (!b) return;
    try { globalThis.sessionStorage?.setItem(WIP_KEY, "1"); } catch { /* hidden on this page only */ }
    b.closest("[data-wip]")?.remove();
  });
}
