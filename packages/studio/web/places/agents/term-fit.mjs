// @ts-check
// A Studio terminal that looks like the agent's real terminal (the text used to never fill the full width, like floating text). The browser terminal takes the agent's pane size exactly (cols x rows), so every line wraps
// where the agent's terminal wraps it, and it fills the view by FONT SIZE, never by changing columns: Core never resizes the agent's pane
// for a viewer, and a viewer never squeezes it for others. Core's own UI does the same (FocusedTerminal: the font scales). The one
// exception is a person's explicit "Fit to my phone" (docs/reference/terminal-sessions.md), leased and shown to every viewer.

// Core's canonical terminal size (CANONICAL_COLS/ROWS), used when this machine can't report the agent's pane size.
export const FALLBACK_GEOMETRY = Object.freeze({ cols: 90, rows: 27 });
export const FONT_MIN = 9, FONT_MAX = 18;
/** Below this, fitting the whole screen is too small to read: fit the width and show the bottom rows. */
export const FONT_READABLE = 11;
export const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, \"Liberation Mono\", monospace";

/** The pane size the host reported, or null for anything that isn't a plausible terminal size. */
export function geometryOf(g) {
  const cols = g?.cols, rows = g?.rows;
  return Number.isInteger(cols) && Number.isInteger(rows) && cols >= 10 && cols <= 1000 && rows >= 3 && rows <= 500 ? { cols, rows } : null;
}

/**
 * The font size (px, to a quarter pixel) at which the agent's whole screen fits the box: `cols` monospace cells across `width` and, when
 * the box's `height` is known, `rows` rows down it (a full-screen app keeps its prompt on its last row, so the bottom must stay in view).
 * `ratio` is the font's cell width per pixel of font size and `rowRatio` its row height (both measured in the browser). Clamped to
 * [FONT_MIN, FONT_MAX]: past the minimum the terminal scrolls rather than shrink to unreadable; past the maximum it stops growing.
 */
export function fitFontSize({ width, cols, ratio = 0.6, height = 0, rows = 0, rowRatio = 1.2, min = FONT_MIN, max = FONT_MAX }) {
  if (!(width > 0) || !(cols > 0) || !(ratio > 0)) return min;
  let exact = width / (cols * ratio);
  if (height > 0 && rows > 0 && rowRatio > 0) exact = Math.min(exact, height / (rows * rowRatio));
  return Math.min(max, Math.max(min, Math.floor(exact * 4) / 4));
}

/**
 * The fit the Terminal tab uses: the whole screen when that stays readable (FONT_READABLE or more); otherwise the width alone, with the
 * view anchored to the bottom (`bottom: true`) the way a real terminal shows its newest lines, the top rows scrolled up out of view.
 */
export function fitTerminal({ width, cols, ratio = 0.6, height = 0, rows = 0, rowRatio = 1.2 }) {
  const whole = fitFontSize({ width, cols, ratio, height, rows, rowRatio });
  if (whole >= FONT_READABLE || !(height > 0)) return { font: whole, bottom: false };
  const wide = fitFontSize({ width, cols, ratio });
  return { font: wide, bottom: wide > whole };
}

/** The font's cell width per pixel of font size, measured once in the browser (0.6 when it can't be measured). */
export function charRatio(family = MONO, doc = globalThis.document) {
  try {
    const ctx = doc.createElement("canvas").getContext("2d");
    ctx.font = `100px ${family}`;
    const w = ctx.measureText("MMMMMMMMMM").width / 10;
    return w > 0 ? w / 100 : 0.6;
  } catch { return 0.6; }
}

// The terminal's colours, from the kit's tokens (web/kit/tokens.css) and Studio's terminal surface (studio.css --term / --term-ink), so a
// terminal reads like the rest of Studio.
export const TERM_THEME = Object.freeze({
  background: "#0c0d0b", foreground: "#cfd3c6",            // --term, --term-ink
  cursor: "#ff943d", cursorAccent: "#0c0d0b",              // --or-signal on --term
  selectionBackground: "rgba(255, 148, 61, 0.28)",         // --or-signal, translucent
  black: "#1f211d", brightBlack: "#6f6d65",                // --or-raised, --or-off
  red: "#ee7b65", brightRed: "#f39a88",                    // --or-danger
  green: "#a3c98b", brightGreen: "#bcdca8",                // --or-success
  yellow: "#e2c27a", brightYellow: "#ecd49c",              // --or-wait
  blue: "#8fb7ff", brightBlue: "#afcbff",                  // --prop
  magenta: "#c7a0d9", brightMagenta: "#d8bce6",
  cyan: "#8fc9c4", brightCyan: "#aedad6",
  white: "#cfd3c6", brightWhite: "#eeeae2",                // --term-ink, --or-text
});
export const ANSI_KEYS = Object.freeze(["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"]);
