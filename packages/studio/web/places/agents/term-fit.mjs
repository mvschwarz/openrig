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

/**
 * Where a terminal taller than its box scrolls to (its scrollTop, px) when the whole screen can't be shown: the cursor's row (where the
 * agent takes input) and the two after it (Claude Code's status line), and on down to the screen's last row with text when that fits with
 * the cursor's row still in view. Claude Code parks its cursor on a menu's chosen option, so "Esc to cancel" rows below it was cut off on a
 * phone (a 24-row pane in a 198 px box at the 9 px floor). In a box too short for both, the cursor's own row wins: never past its top.
 * `cursor` and `lastText` are screen rows (0-based; `lastText` -1 for none), `rowH` the drawn row height, `boxH` the box's visible height.
 */
export function scrollToKeep({ cursor, lastText = -1, rowH, boxH, maxScroll }) {
  if (!(rowH > 0) || !(cursor >= 0)) return 0;
  const bottom = Math.max(cursor + 3, lastText + 1) * rowH;
  const t = Math.max(0, Math.min(maxScroll, cursor * rowH, bottom - boxH));
  // On a whole row where it can be, so the top row isn't cut by the box's edge (a 900x700 window showed a sliced top row): the next row
  // down when the box scrolls that far (the cursor's row and everything below stay in view), else the row above when the cursor's row and
  // the text below it still fit whole.
  const rows = t / rowH;
  if (t <= 0 || Math.abs(rows - Math.round(rows)) < 0.01) return t;
  const up = Math.ceil(rows) * rowH, down = Math.floor(rows) * rowH;
  if (up <= maxScroll && up <= cursor * rowH) return up;
  if (down + boxH >= Math.max(cursor + 1, lastText + 1) * rowH) return down;
  return t;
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
