// OpenRig UI kit: one-click copy, 1.8.0 (the ref chip, .or-ref; any element with data-copy). installCopy(root) copies an element's
// data-copy value (or, empty, its own words) to the clipboard on a click, marks it data-copied for a moment (the chip turns green), and says
// "Copied REF-0001" in a polite live region, so the result is heard as well as seen. If the clipboard refuses, it says so instead. The words
// are overridable. Dependency-free.

/** What a copy control copies: its data-copy value, else its own words, trimmed. */
export const copyText = (el) => String(el?.getAttribute?.("data-copy") || el?.textContent || "").trim();

/**
 * Wire every [data-copy] under root (one delegated listener). Returns a function that unwires it.
 * @param {HTMLElement | Document} [root]
 * @param {{ clipboard?: { writeText(text: string): Promise<void> }, ms?: number, copied?: (text: string) => string, failed?: (text: string) => string, doc?: Document }} [opts]
 */
export function installCopy(root = globalThis.document, opts = {}) {
  const doc = opts.doc ?? globalThis.document;
  const ms = opts.ms ?? 1500, copied = opts.copied ?? ((t) => `Copied ${t}`), failed = opts.failed ?? ((t) => `Couldn't copy ${t}`);
  const say = (words) => {
    let live = doc.querySelector("[data-or-copy-status]");
    if (!live) { live = doc.createElement("span"); live.className = "or-sr"; live.setAttribute("role", "status"); live.setAttribute("data-or-copy-status", ""); doc.body.append(live); }
    live.textContent = ""; live.textContent = words;
  };
  const onClick = async (e) => {
    const el = e.target?.closest?.("[data-copy]"); if (!el || !root.contains(el)) return;
    const text = copyText(el); if (!text) return;
    const clip = opts.clipboard ?? globalThis.navigator?.clipboard;
    try {
      if (!clip) throw new Error("no clipboard");
      await clip.writeText(text);
      el.setAttribute("data-copied", "");
      clearTimeout(el._orCopyTimer);
      el._orCopyTimer = setTimeout(() => el.removeAttribute("data-copied"), ms);
      say(el.getAttribute?.("data-copy-said") || copied(text));
    } catch { say(failed(text)); }
  };
  root.addEventListener("click", onClick);
  return () => root.removeEventListener("click", onClick);
}
