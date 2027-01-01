// OpenRig UI kit: <or-menu>, the one actions menu. It enhances a plain <details class="or-menu"> so the menu still
// opens and its links and forms still work with no script at all:
//
//   <or-menu label="Actions for mac-lead">
//     <details class="or-menu">
//       <summary aria-label="Actions for mac-lead"><svg class="or-icon">…more…</svg></summary>
//       <div class="or-menu-panel" role="menu">
//         <a role="menuitem" href="…">Rename<small>Shown on your network page</small></a>
//         <div role="separator"></div>
//         <form method="post" action="…"><button role="menuitem" class="danger">Remove</button></form>
//       </div>
//     </details>
//   </or-menu>
//
// With the script: the summary says it opens a menu (aria-haspopup, aria-expanded), the panel is a role=menu, the first item takes focus on
// open, the arrow keys, Home and End move between items, typing a letter goes to the next item whose name starts with it, Esc and Tab close
// it, a click outside closes it, choosing an item closes it, and focus goes back to the summary on Esc. A disabled item (aria-disabled)
// stays reachable, so its note is heard (WAI-ARIA APG), but Enter, Space or a click on it does nothing and the menu stays open. Only one kit menu is open at a time. Dependency-free; importing it defines the element once in a
// browser and does nothing on a server.
//
// A place switcher is navigation, not an actions menu (the WAI-ARIA disclosure-navigation pattern): give it kind="nav" and
// make the panel a <nav class="or-menu-panel">. Then the summary is a plain disclosure (aria-expanded and aria-controls, no aria-haspopup),
// the panel keeps no menu role, its items are ordinary links and buttons (no role=menuitem; the open place has aria-current), Tab moves
// through them and the arrow keys don't. Esc closes and returns focus, and a click outside, choosing an item or tabbing away closes it.

/** The index to focus after a key, among n items, from the current index (-1: none focused). null: the key isn't a move. */
export function menuMove(key, current, n) {
  if (n <= 0) return null;
  if (key === "ArrowDown") return current < 0 ? 0 : (current + 1) % n;
  if (key === "ArrowUp") return current < 0 ? n - 1 : (current - 1 + n) % n;
  if (key === "Home") return 0;
  if (key === "End") return n - 1;
  return null;
}

/** The items a keyboard can reach: every menu item that can take focus. A disabled one (aria-disabled) stays reachable so its note is heard
 *  (WAI-ARIA APG), and can't be chosen; only a natively disabled button is left out (it can't take focus). */
// Every kind of menu item: a plain one, and the checkbox and radio kinds (the agent page's "Just you and <agent>" is a menuitemcheckbox).
export const MENU_ITEM = '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]';
// A hidden item (the agent page's "Just you" on a tab that isn't the Conversation) isn't one: the keys never land on it.
export const menuItems = (panel) => [...(panel?.querySelectorAll(MENU_ITEM) ?? [])].filter((el) => !el.disabled && !el.hidden && !el.closest?.("[hidden]"));
const isOff = (el) => el?.getAttribute?.("aria-disabled") === "true";
/** An item's name for typeahead, lower-cased: its aria-label; else the words of what its aria-labelledby names (an input, such as a switch,
 *  whose words sit beside it); else its own words, without the note in its <small>. */
export const itemName = (el) => {
  const attr = (/** @type {string} */ k) => String(el?.getAttribute?.(k) ?? "").trim();
  const label = attr("aria-label");
  if (label) return label.toLowerCase();
  const doc = el?.ownerDocument, by = attr("aria-labelledby").split(/\s+/).filter(Boolean)
    .map((id) => String(doc?.getElementById?.(id)?.textContent ?? "").trim()).filter(Boolean).join(" ");
  if (by) return by.toLowerCase();
  return [...(el?.childNodes ?? [])].filter((n) => n.nodeType === 3 || (n.nodeType === 1 && n.localName !== "small"))
    .map((n) => n.textContent).join("").trim().toLowerCase();
};
/** Typeahead: the index of the item whose name starts with what was typed, searching after the current one and wrapping; null if none.
 *  One letter, or the same letter again and again, moves on to the next match; a longer word can stay on the current item. */
export function menuFind(names, typed, current) {
  const n = names.length, t = String(typed ?? "").toLowerCase(); if (!n || !t) return null;
  const repeat = [...t].every((c) => c === t[0]), q = repeat ? t[0] : t, start = repeat ? current + 1 : Math.max(current, 0);
  for (let k = 0; k < n; k++) { const i = (((start + k) % n) + n) % n; if (names[i].startsWith(q)) return i; }
  return null;
}

export function defineOrMenu(registry = globalThis.customElements, doc = globalThis.document) {
  if (!registry || registry.get("or-menu")) return;
  registry.define("or-menu", class OrMenu extends HTMLElement {
    connectedCallback() {
      const details = this.querySelector(":scope > details"), summary = details?.querySelector(":scope > summary");
      const panel = details?.querySelector(":scope > .or-menu-panel");
      if (this._wired) { if (this._outside) doc.addEventListener("pointerdown", this._outside); return; }   // moved: its own listeners are still there
      if (!details || !summary || !panel) return;
      this._wired = true;
      if (!panel.id) panel.id = `or-menu-${Math.random().toString(36).slice(2, 10)}`;
      const nav = this.getAttribute("kind") === "nav";
      summary.setAttribute("aria-controls", panel.id);
      if (nav) { summary.removeAttribute("aria-haspopup"); if (panel.getAttribute("role") === "menu") panel.removeAttribute("role"); }
      else { summary.setAttribute("aria-haspopup", "menu"); panel.setAttribute("role", "menu"); }
      const label = this.getAttribute("label"); if (label) panel.setAttribute("aria-label", label);
      const sync = () => summary.setAttribute("aria-expanded", String(details.open));
      const close = (refocus) => { if (!details.open) return; details.open = false; sync(); if (refocus) summary.focus(); };
      details.addEventListener("toggle", () => {
        sync();
        details.classList.remove("or-menu-flip");
        if (!details.open) return;
        // The panel hangs from the trigger's right edge; a trigger near the left edge would push it off the screen, so it flips to hang
        // from the left edge instead (and back on the next open).
        if (panel.getBoundingClientRect?.().left < 8) details.classList.add("or-menu-flip");
        for (const other of doc.querySelectorAll("or-menu details[open]")) if (other !== details) other.open = false;   // one open at a time
        if (!nav) menuItems(panel)[0]?.focus();   // a disclosure leaves focus on its button
      });
      panel.addEventListener("keydown", (e) => {
        if (nav) { if (e.key === "Escape") { e.preventDefault(); close(true); } return; }
        const items = menuItems(panel), current = items.indexOf(doc.activeElement), i = menuMove(e.key, current, items.length);
        if (i !== null) { e.preventDefault(); items[i].focus(); return; }
        if ((e.key === "Enter" || e.key === " ") && isOff(doc.activeElement)) { e.preventDefault(); return; }   // a disabled item can't be chosen
        if (e.key.length === 1 && e.key !== " " && !e.ctrlKey && !e.metaKey && !e.altKey) {   // typeahead
          clearTimeout(this._typedTimer); this._typed = (this._typed ?? "") + e.key; this._typedTimer = setTimeout(() => { this._typed = ""; }, 500);
          const j = menuFind(items.map(itemName), this._typed, current); if (j !== null) { e.preventDefault(); items[j].focus(); }
          return;
        }
        if (e.key === "Escape") { e.preventDefault(); close(true); }
        if (e.key === "Tab") close(false);
      });
      summary.addEventListener("keydown", (e) => { if (e.key === "Escape" && details.open) { e.preventDefault(); close(true); } });   // a drawer around it keeps open
      // A disabled item: its click (a mouse, or a key the browser turns into one) stops here, before the item's own handlers, and the menu stays open.
      if (!nav) panel.addEventListener("click", (e) => { if (isOff(e.target.closest?.(MENU_ITEM))) { e.preventDefault(); e.stopPropagation(); } }, true);
      panel.addEventListener("click", (e) => { if (e.target.closest?.(nav ? "a[href], button" : MENU_ITEM)) close(false); });
      if (nav) details.addEventListener("focusout", (e) => { if (e.relatedTarget && !this.contains(e.relatedTarget)) close(false); });
      this._outside = (e) => { if (details.open && !this.contains(e.target)) close(false); };
      doc.addEventListener("pointerdown", this._outside);
      sync();
    }
    // Only the document's listener is removed; the element's own stay with it, so a move never doubles them.
    disconnectedCallback() { if (this._outside) doc.removeEventListener("pointerdown", this._outside); }
  });
}
defineOrMenu();
