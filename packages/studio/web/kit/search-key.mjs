// OpenRig UI kit: the search key, 1.13.0. A .or-search that shows the key hint (<kbd class="or-key">/</kbd>) takes "/" from anywhere on
// the page that isn't already taking text: installSearchKey(root) moves focus into that field. The hint promised it; until 1.13.0 the
// kit drew it and nothing answered. Dependency-free.

/** Whether an element is something the person is typing in (an input, a textarea, a select or an editable region). */
export const takesText = (target) => !!(target?.isContentEditable || target?.closest?.("input, textarea, select, [contenteditable]"));
/** The element the key press really started on: at the document, e.target is retargeted to a shadow host, so a text field inside an app's
 *  web component would read as its host; composedPath()[0] is the field itself. */
export const keyOrigin = (e) => e?.composedPath?.()?.[0] ?? e?.target;

/** The input "/" moves to: the first .or-search under root that shows the key hint and is drawn (an input that isn't rendered is skipped). */
export function searchKeyTarget(root) {
  for (const s of root?.querySelectorAll?.(".or-search") ?? []) {
    if (!s.querySelector(":scope > .or-key")) continue;
    const input = s.querySelector("input");
    if (input && !input.disabled && input.getClientRects().length > 0) return input;
  }
  return null;
}

/**
 * Wire "/" to the page's search (one listener on the document). Returns a function that unwires it.
 * @param {ParentNode} [root] where to look for the search (the shell, a page); the document by default
 * @param {{ doc?: Document }} [opts]
 */
export function installSearchKey(root = globalThis.document, opts = {}) {
  const doc = opts.doc ?? globalThis.document;
  const onKey = (e) => {
    if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || takesText(keyOrigin(e)) || takesText(e.target)) return;
    const input = searchKeyTarget(root);
    if (!input) return;
    e.preventDefault();
    input.focus();
  };
  doc.addEventListener("keydown", onKey);
  return () => doc.removeEventListener("keydown", onKey);
}
