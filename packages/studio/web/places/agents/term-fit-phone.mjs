// @ts-check
// "Fit to my phone" in Studio's terminal (Core's one exception to "no viewer resizes the agent's pane"; docs/reference/terminal-sessions.md).
// On a phone the agent's pane is far wider than the screen, and Claude Code or Codex hard-wrap at the pane's width, so shrinking the font
// can't make it readable. A person typing can choose to fit the pane to their screen: the agent redraws at that width for everyone, so the
// button says so, and every other viewer is told who holds the size, with a way to give it back.
// The size is held on a lease: renewed every few seconds while this page is showing and typing; a phone that locks or backgrounds the
// page stops renewing (iOS suspends it with no close), and Core gives the size back on its own.

export const FIT_WORDS = Object.freeze({
  fit: "Fit to my phone",
  fitTitle: "Makes the agent's terminal this screen's width for everyone watching, until you leave Type here.",
  fitted: "Fitted to this screen. Others see it this size until you leave Type.",
  undo: "Give the size back",
  // Not "while they type": an explicit Fit holds before any typing, until its screen leaves Type, gives the size back or goes idle.
  heldBy: (/** @type {string} */ who) => `Sized for ${who}.`,
  unavailable: "This terminal's size is fixed on its machine, so it can't be fitted.",
  badSize: "This screen's size is outside what a terminal can be fitted to.",
  label: (/** @type {string} */ ua) => (/iPhone/.test(ua) ? "an iPhone" : /iPad/.test(ua) ? "an iPad" : /Android/.test(ua) ? "an Android phone" : "a phone"),
  /** The explicit button's words for this screen (typing takes the size by itself; the button stays for a person who wants it first). */
  fitFor: (/** @type {string} */ device) => (/iPhone|Android phone|a phone/.test(device) ? "Fit to my phone" : "Fit to this screen"),
});

/** The screen a fit is named for, as every other viewer reads it ("Sized for an iPad while they type."). An iPad's Safari says
 *  Macintosh, so touch tells the two apart. @param {string} ua @param {number} touchPoints navigator.maxTouchPoints */
export function deviceLabel(ua, touchPoints = 0) {
  if (/iPhone/.test(ua)) return "an iPhone";
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && touchPoints > 1)) return "an iPad";
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? "an Android phone" : "an Android tablet";
  if (/Macintosh/.test(ua)) return "a Mac";
  return "a computer";
}

/** Whoever is typing sets the size: a key typed here, in Type, on this machine's own terminal, takes the fit when this page
 *  doesn't hold it, so the agent redraws at this screen's width; typing again after someone else took it takes it back (Core: the newest
 *  fit wins). Not on every key while a take is on its way (once a second), never while watching, and not again after Core said this
 *  terminal's size is fixed on its machine. A paired machine's older Core would ignore the request without a word, as the button's. */
export function typingTakes({ typing, paired, holding, refused = "", lastTake = 0, now = Date.now() }) {
  return !!typing && !paired && !holding && refused !== "fit_unavailable" && now - lastTake >= 1000;
}

/** The font a fitted terminal is drawn at: the smallest that reads comfortably on a phone. */
export const FIT_FONT = 13;
/** The font a fit is sized for: a phone's FIT_FONT on touch, a little larger with a mouse (a computer's screen is read from further away). */
export const fitFont = ({ coarse = !!globalThis.matchMedia?.("(pointer: coarse)").matches } = {}) => (coarse ? FIT_FONT : 14);
/** Core's accepted range (TerminalSessionBroker FIT_MIN/MAX). */
const LIMITS = { minCols: 20, maxCols: 300, minRows: 5, maxRows: 200 };

/** The grid that fills this view at FIT_FONT: { cols, rows }, inside Core's range. ratio: a character's width per px of font;
 *  rowRatio: a row's height per px of font. */
export function fitSize({ width, height, ratio, rowRatio = 1.2, font = FIT_FONT }) {
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, Math.floor(n)));
  return { cols: clamp(width / (font * ratio), LIMITS.minCols, LIMITS.maxCols), rows: clamp(height / (font * rowRatio), LIMITS.minRows, LIMITS.maxRows) };
}

/** Core's fit frame (binary UTF-8 JSON {"type":"fit","holder":<label>|null,"you":bool,"why"?:"fit_unavailable"|"fit_bad_size"}), or null
 *  for anything else. why: Core refused this viewer's fit. */
export function fitFrame(data) {
  try {
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
    if (!bytes || bytes.byteLength > 512) return null;
    const j = JSON.parse(new TextDecoder().decode(bytes));
    if (j?.type !== "fit" || !(j.holder === null || typeof j.holder === "string")) return null;
    const why = j.why === "fit_unavailable" || j.why === "fit_bad_size" ? j.why : null;
    return { holder: j.holder === null ? null : String(j.holder).slice(0, 40), you: j.you === true, ...(why ? { why } : {}) };
  } catch { return null; }
}

/**
 * The lease's renewals. start() asks Core for the fit and renews every intervalMs while `visible()`; stop() releases it. Renewal stops
 * by itself while the page is hidden (a locked or backgrounded phone): Core then gives the size back when the lease lapses, so a page that
 * comes back must choose Fit again. send: the terminal socket's send (a frame object), which drops a frame while the socket isn't open.
 * @param {{ send: (frame: any) => void, visible?: () => boolean, intervalMs?: number, setTimer?: typeof setInterval, clearTimer?: typeof clearInterval }} o
 */
export function fitLease({ send, visible = () => typeof document === "undefined" || !document.hidden, intervalMs = 3000, setTimer = setInterval, clearTimer = clearInterval }) {
  let timer = null, holding = false, lapsed = false;
  const tick = () => {
    if (!holding) return;
    if (!visible()) { lapsed = true; return; }   // hidden: no renewals; Core lets the lease lapse
    if (!lapsed) send({ type: "fit-renew" });
  };
  return {
    start(cols, rows, label) { holding = true; lapsed = false; send({ type: "fit", cols, rows, label }); clearTimer(timer); timer = setTimer(tick, intervalMs); },
    /** This page lets its own fit go (leaving Type, closing). Only while it still holds the lease: after a lapse Core has given the size
     *  back already, and a release then could only meet a fit someone else took since (Core releases only the sender's own anyway). */
    stop() { if (holding && !lapsed) send({ type: "fit-release" }); holding = false; clearTimer(timer); timer = null; },
    /** Core said someone else holds it, or nobody: this page no longer renews. */
    lost() { holding = false; clearTimer(timer); timer = null; },
    get holding() { return holding && !lapsed; },
  };
}
