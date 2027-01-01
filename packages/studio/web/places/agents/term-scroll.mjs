// @ts-check
// Scrolling back through what the agent printed. The history is tmux's (the agent's pane), not this page's: a wheel, a trackpad or a
// finger moves THIS viewer some lines above the live bottom, Core paints it that window of the pane's history (its per-viewer scroll,
// TerminalSessionBroker.scroll: nobody else's view moves), and says where it landed, so the count stops at the top of the history.
// Back at 0 the viewer is live again. Typing goes back to live first, as a terminal does.

export const SCROLL_WORDS = Object.freeze({
  live: "Back to live",
  /** What the button's line says while this viewer is looking back. */
  back: "You're looking back through earlier output.",
});

/** Whole lines for one wheel event, with the fraction carried to the next (a trackpad sends many small deltas). Up is positive (into the
 *  history). @param {{ deltaY: number, deltaMode?: number }} e @param {number} rowPx @param {number} rows @param {{ rest: number }} carry */
export function wheelLines(e, rowPx, rows, carry) {
  const lines = e.deltaMode === 1 ? -e.deltaY : e.deltaMode === 2 ? -e.deltaY * rows : -e.deltaY / Math.max(1, rowPx);
  const total = carry.rest + lines, whole = Math.trunc(total);
  carry.rest = total - whole;
  return whole;
}

/**
 * One viewer's place in the history. by(lines) moves it (up is positive) and asks Core for it, the latest ask only, a few times a second
 * at most; live() goes back to the bottom at once; heard(where) is Core's answer, which wins unless a newer ask is still on its way.
 * onChange(offset) after every change (0: live).
 * @param {{ send: (frame: { type: "scroll", offset: number }) => void, onChange: (offset: number) => void, everyMs?: number }} o
 */
export function scrollBack({ send, onChange, everyMs = 80 }) {
  let offset = 0, top = false, timer = /** @type {any} */ (null);
  const flush = () => { timer = null; send({ type: "scroll", offset }); };
  return {
    get offset() { return offset; },
    /** @param {number} lines */
    by(lines) {
      if (!lines || (lines > 0 && top)) return;
      const next = Math.max(0, offset + lines);
      if (next === offset) return;
      if (lines < 0) top = false;
      offset = next; onChange(offset);
      if (offset === 0) { clearTimeout(timer); timer = null; send({ type: "scroll", offset: 0 }); return; }
      timer ??= setTimeout(flush, everyMs);
    },
    live() {
      if (offset === 0 && !timer) return;
      clearTimeout(timer); timer = null; offset = 0; top = false;
      send({ type: "scroll", offset: 0 }); onChange(0);
    },
    /** A new socket is a new viewer, live at Core: back to 0 here too, asking nothing. */
    reset() {
      clearTimeout(timer); timer = null; top = false;
      if (offset !== 0) { offset = 0; onChange(0); }
    },
    /** @param {{ offset: number, top: boolean }} where */
    heard(where) {
      if (timer) return;   // a newer ask is on its way: its answer is the one that counts
      top = where.top && where.offset > 0;
      if (where.offset !== offset) { offset = where.offset; onChange(offset); }
    },
  };
}

/** Core's scroll frame (routes/terminal-ws.ts, ?geometry=1): { offset, top } from a binary frame {"type":"scroll","offset":N,"top":bool},
 *  or null for anything else. @param {any} data an ArrayBuffer or a typed array */
export function scrollFrame(data) {
  try {
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
    if (!bytes || bytes.byteLength > 256) return null;
    const j = JSON.parse(new TextDecoder().decode(bytes));
    return j?.type === "scroll" && Number.isInteger(j.offset) && j.offset >= 0 && typeof j.top === "boolean" ? { offset: j.offset, top: j.top } : null;
  } catch { return null; }
}

/**
 * The gestures on the terminal's box: the wheel (a mouse, a trackpad) and a vertical swipe. The box itself scrolls first where it can (a
 * pane too tall to show whole at a readable size is fitted by width, and the box scrolls to keep the cursor in view); past its edge, the
 * gesture moves through the history. Captured before xterm sees it, and the box is scrolled here, never left to the browser: xterm cancels
 * the wheel itself, so a box left to scroll on its own never moved, and nothing ever reached the history.
 * @param {HTMLElement} box @param {{ by: (lines: number) => void, offset: number }} back @param {() => number} rowPx @param {() => number} rows @param {AbortSignal} signal
 */
export function scrollGestures(box, back, rowPx, rows, signal) {
  /** Scroll the box by px (up negative), as far as it goes; the px it didn't take are left for the history. */
  const scrollBox = (/** @type {number} */ px) => {
    const before = box.scrollTop, max = Math.max(0, box.scrollHeight - box.clientHeight);
    box.scrollTop = Math.max(0, Math.min(max, before + px));
    if (box.scrollTop !== before) box.dataset.scrolledAt = String(Date.now());   // the page's cursor-follow waits a moment after it
    return px - (box.scrollTop - before);
  };
  const carry = { rest: 0 };
  box.addEventListener("wheel", (e) => {
    if (!e.deltaY || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;   // sideways: a wide screen's own scroll
    e.preventDefault(); e.stopPropagation();
    const px = e.deltaMode === 1 ? e.deltaY * rowPx() : e.deltaMode === 2 ? e.deltaY * box.clientHeight : e.deltaY;
    // Toward live, the history goes first (back to the bottom), then the box; into the history, the box goes first, then the history.
    if (e.deltaY > 0 && back.offset > 0) { const n = wheelLines(e, rowPx(), rows(), carry); if (n) back.by(n); return; }
    const left = scrollBox(px);
    if (Math.abs(left) < 0.5) return;
    const n = wheelLines({ deltaY: left, deltaMode: 0 }, rowPx(), rows(), carry);
    if (n) back.by(n);
  }, { capture: true, passive: false, signal });
  let y = /** @type {number | null} */ (null), x = 0, swiping = false;
  const tcarry = { rest: 0 };
  box.addEventListener("touchstart", (e) => { if (e.touches.length !== 1) { y = null; return; } y = e.touches[0].clientY; x = e.touches[0].clientX; swiping = false; tcarry.rest = 0; }, { capture: true, passive: true, signal });
  box.addEventListener("touchmove", (e) => {
    if (y === null || e.touches.length !== 1) return;
    const t = e.touches[0], dy = t.clientY - y;
    if (!swiping) {
      if (Math.abs(dy) < 8 || Math.abs(t.clientX - x) > Math.abs(dy)) return;   // a tap, or sideways
      swiping = true;
    }
    e.preventDefault(); e.stopPropagation();
    y = t.clientY;
    // A finger moving down shows earlier lines: the box first, then the history (toward live: the history first, then the box).
    if (dy < 0 && back.offset > 0) { const n = wheelLines({ deltaY: -dy }, rowPx(), rows(), tcarry); if (n) back.by(n); return; }
    const left = scrollBox(-dy);
    if (Math.abs(left) < 0.5) return;
    const n = wheelLines({ deltaY: left }, rowPx(), rows(), tcarry);
    if (n) back.by(n);
  }, { capture: true, passive: false, signal });
  box.addEventListener("touchend", () => { y = null; swiping = false; }, { capture: true, passive: true, signal });
}
