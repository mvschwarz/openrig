// OpenRig UI kit: the sidebar tree's disclosures, 1.8.0 (.or-tree in components.css). A row's toggle is a real button with aria-expanded
// and aria-controls naming its group (<div class="or-tree-group" id>); installTree(root) opens and closes the group on a click and fires
// `or-tree-toggle` (bubbles; detail { id, open }) so the page can remember it. Without the script the page renders the state itself. The
// row's own link still opens the row's page; the toggle sits above it. Dependency-free.

/**
 * Open or close the group a toggle controls; returns the new state.
 * @param {Element} toggle
 * @param {boolean} open
 * @param {{ getElementById(id: string): (Element & { hidden: boolean }) | null } | null} [doc]
 */
export function setExpanded(toggle, open, doc = globalThis.document) {
  toggle.setAttribute("aria-expanded", String(!!open));
  const id = toggle.getAttribute("aria-controls"), group = id ? doc?.getElementById(id) : null;
  if (group) group.hidden = !open;
  return !!open;
}

/** Whether a toggle is open now (aria-expanded="true"). */
export const isExpanded = (toggle) => toggle?.getAttribute?.("aria-expanded") === "true";

/**
 * Wire every .or-tree-toggle under root (one delegated listener). Returns a function that unwires it.
 * @param {HTMLElement | Document} root
 * @param {Document} [doc]
 */
export function installTree(root, doc = globalThis.document) {
  const onClick = (e) => {
    const t = e.target?.closest?.(".or-tree-toggle"); if (!t || !root.contains(t)) return;
    e.preventDefault();
    const open = setExpanded(t, !isExpanded(t), doc);
    t.dispatchEvent(new CustomEvent("or-tree-toggle", { bubbles: true, detail: { id: t.getAttribute("aria-controls"), open } }));
  };
  root.addEventListener("click", onClick);
  return () => root.removeEventListener("click", onClick);
}
