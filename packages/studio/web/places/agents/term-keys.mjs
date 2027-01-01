// @ts-check
// Typing into an agent's terminal from a phone. A phone keyboard has no Esc, Tab, arrows or Ctrl, so an agent stopped at a menu (pick a model,
// approve a step) couldn't be moved from one. In Type, on a touch screen or while the phone keyboard is up, a row of those keys sits above the
// keyboard; each key goes the way the same key typed on a computer goes (./term-socket.mjs frameFor), so nothing new reaches Core.
//
// A key never takes the focus from the terminal: the press is taken on pointerdown with its default stopped, so the terminal's own input
// keeps the focus and the phone keyboard stays up. A key reached by Tab or a screen reader still works (its click).
import { html } from "../../shell/tpl.mjs";

export const KWORDS = Object.freeze({ row: "Keys a phone keyboard lacks" });

/** The row, in order: the keys a phone keyboard lacks, then 1-4 for a numbered menu. `data` is what xterm would hand on for that key. */
export const KEY_ROW = Object.freeze([
  { key: "esc", label: "Esc", name: "Escape", data: "\x1b" },
  { key: "tab", label: "Tab", name: "Tab", data: "\t" },
  { key: "up", label: "↑", name: "Up arrow", data: "\x1b[A" },
  { key: "down", label: "↓", name: "Down arrow", data: "\x1b[B" },
  { key: "left", label: "←", name: "Left arrow", data: "\x1b[D" },
  { key: "right", label: "→", name: "Right arrow", data: "\x1b[C" },
  { key: "ctrl-c", label: "Ctrl-C", name: "Control C", data: "\x03" },
  { key: "enter", label: "Enter", name: "Enter", data: "\r" },
  ...["1", "2", "3", "4"].map((d) => ({ key: d, label: d, name: d, data: d })),
].map((k) => Object.freeze(k)));

/** The key row (drawn only in Type; CSS shows it on a touch screen, or anywhere while the phone keyboard is up: [data-kb]). */
export const keyRowTpl = () => html`<div class="v2a-keys" role="toolbar" aria-label=${KWORDS.row} data-term-keys>${KEY_ROW.map((k) =>
  html`<button class="or-btn small v2a-key" type="button" data-term-key=${k.key} aria-label=${k.name}>${k.label}</button>`)}</div>`;

/**
 * Each key in `row` hands its data to send(). Pointer presses send on pointerdown and keep the focus where it is; the click that press brings
 * is that same press (however long it was held) and sends nothing. A click with no pointer press before it (Tab and Enter or Space, a screen
 * reader's activation) sends on click. A cancelled press (the finger slid off, a scroll took it) leaves no click to swallow.
 * @param {any} row @param {(data: string) => void} send @param {AbortSignal} [signal]
 */
export function wireKeyRow(row, send, signal) {
  if (!row || typeof row.addEventListener !== "function") return;
  const opts = signal ? { signal } : {};
  const dataOf = (/** @type {any} */ e) => { const b = e?.target?.closest?.("[data-term-key]"); return b && !b.disabled ? KEY_ROW.find((k) => k.key === b.dataset.termKey) ?? null : null; };
  // Pointer presses already sent, whose clicks are still to come and are swallowed, one each: a count, so two overlapping touches (two
  // thumbs, ↓ then Enter) each swallow their own click and neither key goes twice.
  let pressed = 0;
  row.addEventListener("pointerdown", (/** @type {any} */ e) => { const k = dataOf(e); if (!k) return; e.preventDefault(); pressed++; send(k.data); }, opts);
  row.addEventListener("pointercancel", () => { pressed = Math.max(0, pressed - 1); }, opts);
  // The mouse event a pointer press brings would move the focus too.
  row.addEventListener("mousedown", (/** @type {any} */ e) => { if (dataOf(e)) e.preventDefault(); }, opts);
  row.addEventListener("click", (/** @type {any} */ e) => { const k = dataOf(e); if (!k) return; e.preventDefault(); if (pressed) { pressed--; return; } send(k.data); }, opts);
}

/** While the phone keyboard covers this much of the screen or more, it's up. */
export const KEYBOARD_PX = 80;
/** Whether the visual viewport is at scale 1 (a pinch-zoom shrinks it too, but only the keyboard leaves its scale at 1). @param {any} vv */
const unzoomed = (/** @type {any} */ vv) => !!vv && !(typeof vv.scale === "number" && Math.abs(vv.scale - 1) >= 0.01);
/** How tall the phone keyboard is: how much shorter the visual viewport is than the window (iOS Safari doesn't shrink the page for it).
 *  Not less its offsetTop: iOS Safari PANS the page to keep the input in view (offsetTop ~300 with the keyboard up), and with the pan
 *  counted the keyboard read as 0 and the fit never engaged (walked in iOS Safari). Where the visible part sits is keyboardBelow.
 *  @param {{ innerHeight: number, vv: { height: number, offsetTop: number, scale?: number } | null | undefined }} o */
// A pinch-zoom shrinks the visual viewport too, but only the keyboard leaves its scale at 1: a zoomed view is no keyboard.
export const keyboardGap = ({ innerHeight, vv }) => (unzoomed(vv) ? Math.max(0, Math.round(innerHeight - vv.height)) : 0);
/** How far the bottom of what's in view sits above the window's bottom (where a row pinned to the bottom must be lifted to): the keyboard,
 *  less however far iOS panned the page. @param {{ innerHeight: number, vv: { height: number, offsetTop: number, scale?: number } | null | undefined }} o */
export const keyboardBelow = ({ innerHeight, vv }) => (unzoomed(vv) ? Math.max(0, Math.round(innerHeight - vv.height - vv.offsetTop)) : 0);
/** Keeps the row on top of the phone keyboard: marks it [data-kb] while the keyboard is up and gives it the keyboard's height (--v2a-kb).
 *  @param {any} row @param {AbortSignal} [signal] @param {any} [win] */
export function followKeyboard(row, signal, win = globalThis) {
  const vv = win?.visualViewport; if (!row || !vv || typeof vv.addEventListener !== "function") return;
  const place = () => {
    // Up by the keyboard's height; lifted by what's below the part in view (0 when iOS panned the page all the way).
    row.toggleAttribute("data-kb", keyboardGap({ innerHeight: win.innerHeight, vv }) >= KEYBOARD_PX);
    row.style.setProperty("--v2a-kb", `${keyboardBelow({ innerHeight: win.innerHeight, vv })}px`);
  };
  const opts = signal ? { signal } : {};
  vv.addEventListener("resize", place, opts); vv.addEventListener("scroll", place, opts);
  place();
}

/** The screens the key row shows on (studio.css: a touch screen); a computer's terminal never leaves the page. */
export const TOUCH_MEDIA = "(pointer: coarse), (hover: none)";
/** How long the visual viewport must hold still before the terminal moves (the keyboard slides in over several events), and the change
 *  too small to move it for (the suggestion bar's rounding, a pan by a pixel). */
export const KB_SETTLE_MS = 80, KB_TINY_PX = 4;
/**
 * Where the terminal goes while the phone keyboard is up in Type: the part of the screen still in view, as `top` and `height` px in the
 * page's fixed frame (the visual viewport; iOS Safari doesn't shrink the page for the keyboard). Null in Watch, or with no keyboard up: the
 * terminal stays in the page. The keyboard itself is the signal (the visual viewport KEYBOARD_PX or more shorter than the window), not a
 * touch media query: an iOS Simulator driven by a mouse reports a fine pointer, and the fit never engaged there. A
 * computer's window never has that gap, since resizing it moves innerHeight with the viewport. `touch` is kept for callers, and ignored.
 * @param {{ innerHeight: number, vv: { height: number, offsetTop: number } | null | undefined, typing: boolean, touch: boolean }} o
 */
export function keyboardFit({ innerHeight, vv, typing, touch }) {
  if (!typing || !vv || keyboardGap({ innerHeight, vv }) < KEYBOARD_PX) return null;
  return { top: Math.max(0, Math.round(vv.offsetTop)), height: Math.max(0, Math.round(vv.height)) };
}
/**
 * In Type on a phone, the keyboard and the key row covered most of the terminal, so the menu being answered (its bottom lines) was hidden.
 * While the keyboard is up, `frame` (the whole terminal: Watch | Type, the screen, the footer and the key row) is marked [data-kbfit] and
 * given the part of the screen still in view (--v2a-kbtop, --v2a-kbh; studio.css pins it there), so the terminal's box gets shorter and its
 * own fit (index.mjs refit, from its ResizeObserver) sizes the font and keeps the cursor's row in view. The agent's pane is never resized
 * (term-fit.mjs: a viewer never changes its rows). Moves only after the viewport holds still (KB_SETTLE_MS) and by more than KB_TINY_PX.
 * onChange(up) hears the keyboard come up (true) and go down (false). When it goes down the frame is back in the page as it was.
 * @param {any} frame @param {{ typing: boolean, signal?: AbortSignal, win?: any, onChange?: (up: boolean) => void, later?: (fn: () => void) => () => void }} o
 */
export function fitToKeyboard(frame, { typing, signal, win = globalThis, onChange = () => {}, later = (fn) => { const t = setTimeout(fn, KB_SETTLE_MS); return () => clearTimeout(t); } }) {
  const vv = win?.visualViewport;
  if (!typing || !frame || !vv || typeof vv.addEventListener !== "function") return;
  let cur = /** @type {{ top: number, height: number } | null} */ (null), cancel = /** @type {null | (() => void)} */ (null);
  const apply = () => {
    cancel = null;
    if (signal?.aborted) return;
    const f = keyboardFit({ innerHeight: win.innerHeight, vv, typing, touch: !!win.matchMedia?.(TOUCH_MEDIA)?.matches });
    if (!f && !cur) return;
    if (f && cur && Math.abs(f.top - cur.top) < KB_TINY_PX && Math.abs(f.height - cur.height) < KB_TINY_PX) return;
    const flipped = !f !== !cur; cur = f;
    if (f) { frame.style.setProperty("--v2a-kbtop", `${f.top}px`); frame.style.setProperty("--v2a-kbh", `${f.height}px`); }
    else { frame.style.removeProperty("--v2a-kbtop"); frame.style.removeProperty("--v2a-kbh"); }
    frame.toggleAttribute("data-kbfit", !!f);
    if (flipped) onChange(!!f);
  };
  const settle = () => { cancel?.(); cancel = later(apply); };
  const opts = signal ? { signal } : {};
  vv.addEventListener("resize", settle, opts); vv.addEventListener("scroll", settle, opts);
  signal?.addEventListener("abort", () => { cancel?.(); cancel = null; }, { once: true });
  apply();
}

/**
 * A character the phone typed that xterm never handed on. iOS Safari can report a key as keyCode 229 (its keyboard's own processing) and
 * put the character into xterm's input only in a later task. xterm 5.5 then looks for the change too early (a 0 ms timer from the keydown,
 * which finds nothing) and ignores the input event that follows (it expects the keydown to have handled it), so the character is dropped
 * (xterm.js #5835 traces this order on iOS). Here: after an input event that inserted text, if xterm handed on nothing since that key
 * began (count() unchanged), the text is sent. Checked a 0 ms timer after the input event, so it runs after any timer xterm set at the
 * keydown and never sends twice what xterm sent. Composition (an IME), pastes and autocorrect replacements are xterm's own.
 * @param {{ root: any, textarea: any, count: () => number, send: (data: string) => void, signal?: AbortSignal, later?: (fn: () => void) => void }} o
 */
export function typedFallback({ root, textarea, count, send, signal, later = (fn) => { setTimeout(fn, 0); } }) {
  if (!root || !textarea || typeof root.addEventListener !== "function") return;
  const capture = { capture: true, ...(signal ? { signal } : {}) }, bubble = signal ? { signal } : {};
  /** What count() was when the key began (its keydown, or the input event itself when there was none). */
  let began = /** @type {number | null} */ (null);
  root.addEventListener("keydown", (/** @type {any} */ e) => { if (e.target === textarea) began = count(); }, capture);
  root.addEventListener("keyup", (/** @type {any} */ e) => { if (e.target === textarea) began = null; }, capture);
  root.addEventListener("input", (/** @type {any} */ e) => { if (e.target === textarea && began === null) began = count(); }, capture);
  root.addEventListener("input", (/** @type {any} */ e) => {
    if (e.target !== textarea) return;
    const base = began ?? count(); began = null;
    if (e.inputType !== "insertText" || !e.data || e.isComposing) return;
    const data = String(e.data);
    later(() => { if (count() === base) send(data); });
  }, bubble);
}
