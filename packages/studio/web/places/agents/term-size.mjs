// @ts-check
// Text size for an agent's terminal: a small "Aa" in the terminal's bar opens Smaller text and Larger text, remembered by this browser
// (the store's termTextSize, a step of one pixel either way). The terminal fills its box by font size (./term-fit.mjs), so a step moves
// that font: in Watch it only changes the drawing (larger than the box scrolls, as a wide pane does); in Type, where this screen's fit
// sets the agent's size, it changes the font the fit is sized for, so larger text gives the agent fewer columns and its lines wrap sooner.
import { FONT_MIN, FONT_MAX } from "./term-fit.mjs";

export const SIZE_WORDS = Object.freeze({
  button: "Aa", label: "Text size", smaller: "Smaller text", larger: "Larger text",
  note: (/** @type {string} */ name) => `Larger text gives ${name}'s terminal fewer columns, so its lines wrap sooner.`,
});
export const SIZE_KEY = "termTextSize", SIZE_MIN = -3, SIZE_MAX = 4;

/** The step this browser chose, a whole number in [SIZE_MIN, SIZE_MAX] (0 when unset or unreadable). @param {any} store */
export function textStep(store) {
  const n = Number(store?.get?.(SIZE_KEY, 0));
  return Number.isFinite(n) ? Math.max(SIZE_MIN, Math.min(SIZE_MAX, Math.round(n))) : 0;
}

/** The step after one press of Smaller (-1) or Larger (+1), inside the range. @param {number} step @param {number} by */
export const nextStep = (step, by) => Math.max(SIZE_MIN, Math.min(SIZE_MAX, step + by));

/** A font moved by the step, never below FONT_MIN and at most SIZE_MAX past FONT_MAX (larger than the fit is the person's choice).
 *  @param {number} font @param {number} step */
export const stepFont = (font, step) => Math.max(FONT_MIN, Math.min(FONT_MAX + SIZE_MAX, font + step));

/** The font a Type fit is sized for: the device's fit font moved by the step, inside [FONT_MIN, FONT_MAX]. @param {number} fit @param {number} step */
export const fitFontFor = (fit, step) => Math.max(FONT_MIN, Math.min(FONT_MAX, fit + step));
