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

/** The links in `term` follow these rules, both kinds:
 *  - the agent's own links (OSC 8 hyperlinks, which Claude Code writes), through xterm's linkHandler, so they never get xterm's own
 *    "Do you want to navigate…?" confirm and its unchecked open;
 *  - URLs in plain text, through the web-links addon when it's given (null: it couldn't load, and the agent's links still follow the rules).
 *  -> the addon, or null (disposed with the terminal).
 *  @param {any} term @param {any} Addon the addon's class, or null
 *  @param {{ mac?: boolean, touch?: boolean, open?: (url: string) => void }} [opts] */
export function wireLinks(term, Addon, { mac = isMacLike(), touch = !!globalThis.matchMedia?.(LINK_TOUCH_MEDIA)?.matches, open = (url) => { globalThis.open?.(url, "_blank", "noopener,noreferrer"); } } = {}) {
  const hint = touch ? "" : mac ? LINK_WORDS.mac : LINK_WORDS.other;
  const activate = (/** @type {MouseEvent} */ e, /** @type {string} */ uri) => {
    const url = safeLink(uri);
    if (!url || !linkOpens(e, { mac, touch })) return;
    e.preventDefault?.();
    open(url);
  };
  const hover = () => { if (hint && term.element) term.element.title = hint; };
  const leave = () => { term.element?.removeAttribute("title"); };
  if (term.options) term.options.linkHandler = { activate, hover, leave };
  if (!Addon) return null;
  const addon = new Addon(activate, { hover, leave });
  term.loadAddon(addon);
  return addon;
}
