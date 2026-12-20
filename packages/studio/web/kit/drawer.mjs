// OpenRig UI kit: <or-drawer>, the one right-hand panel (the app design's drawer).
//
//   <a href="#add-agent" data-drawer-open="add-agent" class="btn">Add an agent</a>
//   <or-drawer id="add-agent">
//     <div class="or-drawer" role="dialog" aria-modal="true" aria-labelledby="add-agent-title">
//       <div class="or-drawer-head"><h2 id="add-agent-title">Add an agent</h2>
//         <a class="or-drawer-close" href="#" data-drawer-close aria-label="Close"><svg class="or-icon">…close…</svg></a></div>
//       <div class="or-drawer-body">…</div>
//       <div class="or-drawer-foot">…</div>
//     </div>
//   </or-drawer>
//
// Two modes (reading beside the page, doing over it), one look (width, head, Close, motion; a full-width sheet on a phone):
//   modal (the default): DOING, a form that changes something (add an agent, invite, send, remove). role="dialog" aria-modal="true" on the
//     panel; a scrim; Tab stays inside until it's done or cancelled; the page behind doesn't scroll.
//   mode="beside": READING, details beside the page (an agent's, a machine's or a request's, a file, a decision). No scrim, no Tab trap, no
//     scroll lock: the page stays usable, and the consumer swaps the content when another row is chosen. The panel is a labelled region
//     (role="complementary" aria-labelledby its title), not a dialog. Esc (from inside it) and Close close it; focus goes in and comes back.
//
// Without the script the trigger's #id opens it through :target (components.css) and the close link (href="#") closes it. With the script:
// a scrim, open() / close() (and the open attribute), any [data-drawer-open="<id>"] opens it, Esc, the scrim and any [data-drawer-close]
// close it, Tab and Shift+Tab stay inside it, focus goes to its first control (or [autofocus]) and back to whatever opened it, and the
// page behind doesn't scroll. "or-drawer-open" and "or-drawer-close" events bubble from the element. Dependency-free; importing it
// defines the element once in a browser and does nothing on a server.

/** What each mode does: the scrim, the Tab trap and the page's scroll lock are the modal mode's only. */
export const MODES = Object.freeze({
  modal: Object.freeze({ scrim: true, trap: true, lock: true }),
  beside: Object.freeze({ scrim: false, trap: false, lock: false }),
});
/** A drawer's mode from its `mode` attribute: "beside", or the modal default for anything else. On a phone (narrow) both open as a
 *  full-screen sheet, so a beside drawer there covers the page and behaves as the modal one (Tab stays in, no page scroll). */
export const modeOf = (attr, narrow = false) => (attr === "beside" && !narrow ? "beside" : "modal");
/** The width below which a drawer is a full-screen sheet (components.css's phone rule). */
export const SHEET_MEDIA = "(max-width: 767px)";

export const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Where Tab should go inside the drawer: the index to focus, or null to let the browser move (focus stays inside). */
export function trapTab(n, current, shift) {
  if (n <= 0) return null;
  if (current < 0) return shift ? n - 1 : 0;
  if (!shift && current === n - 1) return 0;
  if (shift && current === 0) return n - 1;
  return null;
}

export function defineOrDrawer(registry = globalThis.customElements, doc = globalThis.document) {
  if (!registry || registry.get("or-drawer")) return;
  // The page's own overflow, saved when the first drawer locks the page and given back when the last one closes, in any order (for example:
  // each drawer saved its own, so the upper of two stacked drawers saved the lower's "hidden" and closing them lower-first locked the
  // page for good).
  let pageOverflow = null;
  registry.define("or-drawer", class OrDrawer extends HTMLElement {
    static get observedAttributes() { return ["open"]; }
    get panel() { return this.querySelector(":scope > .or-drawer"); }
    // Read when it opens (and kept while open, so a rotation mid-read doesn't half-change it). Named `rules`, not `mode`: a framework that
    // sets a custom element's props as properties (React 19) would otherwise assign the mode attribute's value to a getter and throw.
    get rules() { return this._mode ?? MODES[modeOf(this.getAttribute("mode"), !!globalThis.matchMedia?.(SHEET_MEDIA).matches)]; }
    connectedCallback() {
      if (this._wired) { doc.addEventListener("click", this._opener); if (this.isOpen && this.rules.lock) this.lock(); return; }   // moved: listeners and scrim stay; re-lock if open
      if (!this.panel) return;
      this._wired = true;
      this.setAttribute("data-enhanced", "");   // the :target fallback (components.css) is for a page without this script only
      if (!this.panel.hasAttribute("tabindex")) this.panel.setAttribute("tabindex", "-1");   // focusable itself when it holds no control
      this._scrim = doc.createElement("div"); this._scrim.className = "or-scrim"; this._scrim.hidden = true;
      this._scrim.addEventListener("click", () => this.close());
      this.prepend(this._scrim);
      this.addEventListener("click", (e) => { if (e.target.closest?.("[data-drawer-close]")) { e.preventDefault(); this.close(); } });
      this.addEventListener("keydown", (e) => {
        if (e.key === "Escape") { if (!e.defaultPrevented) { e.preventDefault(); this.close(); } return; }   // a menu inside handled its own Esc
        if (e.key !== "Tab" || !this.rules.trap) return;
        const items = this.focusables(), i = trapTab(items.length, items.indexOf(doc.activeElement), e.shiftKey);
        if (i !== null) { e.preventDefault(); items[i].focus(); }
      });
      this._opener = (e) => {
        const t = e.target.closest?.("[data-drawer-open]");
        if (t && t.getAttribute("data-drawer-open") === this.id) { e.preventDefault(); this.open(t); }
      };
      doc.addEventListener("click", this._opener);
      if (this.hasAttribute("open") || (this.id && doc.location?.hash === `#${this.id}`)) this.open();
    }
    // A move keeps its scrim and listeners (never doubled); only the document's listener goes, and the page scroll is given back.
    disconnectedCallback() { doc.removeEventListener("click", this._opener); if (this.isOpen && this.rules.lock) this.unlock(); }
    attributeChangedCallback(_n, was, now) { if (!this._wired || (was === null) === (now === null)) return; now === null ? this.close() : this.open(); }
    get isOpen() { return this.panel?.hasAttribute("data-open") ?? false; }
    // Only controls that are rendered (not in a closed <details>, hidden or display:none), so Tab never leaves through an unseen last item.
    focusables() { return [...(this.panel?.querySelectorAll(FOCUSABLE) ?? [])].filter((el) => !el.closest("[hidden]") && el.getClientRects().length > 0); }
    open(opener = doc.activeElement) {
      const p = this.panel;
      if (!p || this.isOpen) return;
      this._return = opener && opener !== doc.body ? opener : null;
      const m = this._mode = MODES[modeOf(this.getAttribute("mode"), !!globalThis.matchMedia?.(SHEET_MEDIA).matches)];
      this._scrim.hidden = !m.scrim; p.setAttribute("data-open", "");
      if (!this.hasAttribute("open")) this.setAttribute("open", "");
      if (m.lock) this.lock();
      (p.querySelector("[autofocus]") || this.focusables()[0] || p).focus?.();
      this.dispatchEvent(new CustomEvent("or-drawer-open", { bubbles: true }));
    }
    close() {
      const p = this.panel;
      if (!p || !this.isOpen) return;
      p.removeAttribute("data-open"); this._scrim.hidden = true;
      if (this.hasAttribute("open")) this.removeAttribute("open");
      if (this.rules.lock) this.unlock();
      this._mode = null;
      if (this.id && doc.location?.hash === `#${this.id}`) history.replaceState(null, "", doc.location.pathname + doc.location.search);
      this._return?.focus?.(); this._return = null;
      this.dispatchEvent(new CustomEvent("or-drawer-close", { bubbles: true }));
    }
    // Another drawer still open keeps the page from scrolling (closing the lower of two stacked drawers unlocked it).
    lock() { if (pageOverflow === null) pageOverflow = doc.body.style.overflow; doc.body.style.overflow = "hidden"; }
    unlock() {
      if ([...doc.querySelectorAll("or-drawer")].some((d) => d !== this && d.isOpen && d.rules?.lock)) return;   // another modal drawer still open keeps the lock
      doc.body.style.overflow = pageOverflow ?? ""; pageOverflow = null;
    }
  });
}
defineOrDrawer();
