// @ts-check
// Links in an agent's terminal open in a new tab (xterm's web-links addon, vendored beside xterm). With a mouse, Cmd-click on a Mac and
// Ctrl-click elsewhere, as in a desktop terminal, so a plain click still selects text or focuses the terminal; hovering a link says so. On a
// touch screen a tap opens it, with no hint. Only http and https open, never with this page as the opener.

/** A touch screen as the primary pointer (a phone, a tablet): only there does a plain tap open a link. Not "no hover": a computer with no
 *  pointing device reported (a headless or remote browser) matches that too, and there a plain click must still only select. */
export const LINK_TOUCH_MEDIA = "(pointer: coarse)";

export const LINK_WORDS = Object.freeze({ mac: "Cmd-click to open", other: "Ctrl-click to open" });

/** A Mac, an iPhone or an iPad (where Cmd is the modifier), from the browser's platform and user agent. */
export const isMacLike = (ua = globalThis.navigator?.userAgent ?? "", platform = globalThis.navigator?.platform ?? "") =>
  /Mac|iPhone|iPad|iPod/.test(platform) || /Macintosh|iPhone|iPad|iPod/.test(ua);

/** Whether a click on a link opens it: any tap on a touch screen; with a mouse, Cmd-click on a Mac, Ctrl-click elsewhere.
 *  @param {{ metaKey?: boolean, ctrlKey?: boolean }} e @param {{ mac: boolean, touch: boolean }} where */
export const linkOpens = (e, { mac, touch }) => touch || (mac ? !!e.metaKey : !!e.ctrlKey);

/** The link to open, or null for anything but http(s) (the addon's own pattern only matches those; this keeps it so). @param {string} uri */
export const safeLink = (uri) => {
  try { const u = new URL(uri); return u.protocol === "http:" || u.protocol === "https:" ? u.href : null; } catch { return null; }
};

/** Loads the links addon into `term`. -> the addon (disposed with the terminal).
 *  @param {any} term @param {any} Addon the addon's class
 *  @param {{ mac?: boolean, touch?: boolean, open?: (url: string) => void }} [opts] */
export function wireLinks(term, Addon, { mac = isMacLike(), touch = !!globalThis.matchMedia?.(LINK_TOUCH_MEDIA)?.matches, open = (url) => { globalThis.open?.(url, "_blank", "noopener,noreferrer"); } } = {}) {
  const hint = touch ? "" : mac ? LINK_WORDS.mac : LINK_WORDS.other;
  const addon = new Addon(
    (/** @type {MouseEvent} */ e, /** @type {string} */ uri) => {
      const url = safeLink(uri);
      if (!url || !linkOpens(e, { mac, touch })) return;
      e.preventDefault?.();
      open(url);
    },
    {
      hover: () => { if (hint && term.element) term.element.title = hint; },
      leave: () => { term.element?.removeAttribute("title"); },
    });
  term.loadAddon(addon);
  return addon;
}
