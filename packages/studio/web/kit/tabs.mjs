// OpenRig UI kit: tabs, 1.8.0. The WAI-ARIA tabs pattern for an .or-tabs tablist (an agent's page: Conversation, Terminal, Work, What it
// knows, About). Markup (works as plain buttons without the script; the page shows the first panel):
//
//   <div class="or-tabs" role="tablist" aria-label="Agent">
//     <button type="button" role="tab" id="t-conv" aria-selected="true" aria-controls="p-conv">Conversation</button>
//     <button type="button" role="tab" id="t-term" aria-selected="false" aria-controls="p-term">Terminal</button>
//   </div>
//   <section class="or-tabpanel" role="tabpanel" id="p-conv" aria-labelledby="t-conv" tabindex="0">…</section>
//   <section class="or-tabpanel" role="tabpanel" id="p-term" aria-labelledby="t-term" tabindex="0" hidden>…</section>
//
// installTabs(tablist): a click selects a tab; Left and Right move between tabs (wrapping) and Home and End go to the ends, selecting as they
// go (automatic activation); only the selected tab is in the Tab order (a roving tabindex); each tab's panel (aria-controls) shows only
// while it is selected; an `or-tabs-change` event (bubbles; detail { index, id }) says which. A page whose tabs are links to their own
// addresses (aria-current="page") doesn't need this: those are navigation. Dependency-free.

/** The index to move to after a key, among n tabs, from the current one. null: the key isn't a move. */
export function tabMove(key, current, n) {
  if (!(n > 0)) return null;
  if (key === "ArrowRight") return current < 0 ? 0 : (current + 1) % n;
  if (key === "ArrowLeft") return current < 0 ? n - 1 : (current - 1 + n) % n;
  if (key === "Home") return 0;
  if (key === "End") return n - 1;
  return null;
}

/**
 * Select tab i of tabs: aria-selected and the roving tabindex on each, and each tab's panel (aria-controls) shown only for the selected one.
 * @param {Element[]} tabs
 * @param {number} i
 * @param {{ getElementById(id: string): (Element & { hidden: boolean }) | null } | null} [doc]
 */
export function selectTab(tabs, i, doc = globalThis.document) {
  tabs.forEach((t, k) => {
    const on = k === i;
    t.setAttribute("aria-selected", String(on));
    t.setAttribute("tabindex", on ? "0" : "-1");
    const id = t.getAttribute("aria-controls"), panel = id ? doc?.getElementById(id) : null;
    if (panel) panel.hidden = !on;
  });
}

/**
 * Wire one tablist. Returns a function that unwires it.
 * @param {HTMLElement} tablist
 * @param {Document} [doc]
 */
export function installTabs(tablist, doc = globalThis.document) {
  const tabs = () => [...tablist.querySelectorAll('[role="tab"]')].filter((t) => !(/** @type {HTMLButtonElement} */ (t)).disabled && t.getAttribute("aria-disabled") !== "true");
  const pick = (/** @type {HTMLElement} */ t, focus) => {
    const all = tabs(), i = all.indexOf(t); if (i < 0) return;
    selectTab(all, i, doc);
    if (focus) t.focus();
    tablist.dispatchEvent(new CustomEvent("or-tabs-change", { bubbles: true, detail: { index: i, id: t.id || null } }));
  };
  const onClick = (e) => { const t = e.target?.closest?.('[role="tab"]'); if (t && tablist.contains(t)) pick(t, false); };
  const onKey = (e) => {
    const all = tabs(), i = all.indexOf(e.target); if (i < 0) return;
    const j = tabMove(e.key, i, all.length); if (j === null) return;
    e.preventDefault(); pick(all[j], true);
  };
  const all = tabs(), at = all.findIndex((t) => t.getAttribute("aria-selected") === "true");
  selectTab(all, at < 0 ? 0 : at, doc);
  tablist.addEventListener("click", onClick);
  tablist.addEventListener("keydown", onKey);
  return () => { tablist.removeEventListener("click", onClick); tablist.removeEventListener("keydown", onKey); };
}
