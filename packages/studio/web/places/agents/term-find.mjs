// @ts-check
// Find in an agent's terminal: its whole history, not just the screen. xterm keeps no history here (the pane's is tmux's), so the page asks
// Core (a {"type":"find","text","index"} frame; TerminalSessionBroker.find), which scrolls only this viewer to the match and answers with a
// found frame: how many lines matched, which one this is (newest first), and the match's row in the view it painted. The page then selects
// the match there, so it shows in the terminal's selection colour. Opened with Cmd-F on a Mac and Ctrl-Shift-F elsewhere (plain Ctrl-F is
// the agent's key), or the Find button; Enter is the next (older) match, Shift-Enter the previous, Esc closes it and goes back to live.

export const FIND_WORDS = Object.freeze({
  button: "Find",
  tip: (/** @type {boolean} */ mac) => `Find in this terminal's history (${mac ? "Cmd-F" : "Ctrl-Shift-F"})`,
  placeholder: "Find in the terminal",
  prev: "Previous match", next: "Next match", close: "Close find",
  count: (/** @type {number} */ n, /** @type {number} */ total) => `${n} of ${total}`,
  /** searched: how many lines Core read (0: it couldn't say). */
  none: (/** @type {number} */ searched) => (searched > 0 ? `No matches in the last ${searched.toLocaleString("en-US")} lines` : "No matches"),
  down: "Can't search while the terminal is disconnected.",
  /** No answer at all: the machine's OpenRig is older than Find (a paired machine, say). managed: that machine is updated for its person. */
  old: (/** @type {string} */ machine, managed = false) => `Find needs a newer OpenRig on ${machine}. ${managed ? "It works after its next update." : "It works once that machine is updated."}`,
});
/** How long Find waits for Core's answer before saying the machine can't search. */
export const FIND_WAIT_MS = 4000;
/** The most characters Core searches for (TerminalSessionBroker.find, and the watcher frame check in protected-seats.mjs): the page cuts the
 *  words to the same, so what it highlights is what was searched. */
export const FIND_TEXT_MAX = 200;

/** The key that opens Find: Cmd-F on a Mac, Ctrl-Shift-F elsewhere. @param {{ key?: string, metaKey?: boolean, ctrlKey?: boolean, shiftKey?: boolean, altKey?: boolean }} e @param {boolean} mac */
export const isFindKey = (e, mac) => (e.key ?? "").toLowerCase() === "f" && !e.altKey
  && (mac ? !!e.metaKey && !e.ctrlKey && !e.shiftKey : !!e.ctrlKey && !!e.shiftKey && !e.metaKey);

/** Core's found frame ({"type":"found",total,index,offset,row,searched,text,asked}), or null for anything else. text and asked echo the
 *  Find it answers. @param {any} data */
export function foundFrame(data) {
  try {
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
    if (!bytes || bytes.byteLength > 2048) return null;
    const j = JSON.parse(new TextDecoder().decode(bytes));
    const int = (/** @type {unknown} */ n, min = 0) => Number.isInteger(n) && /** @type {number} */ (n) >= min;
    if (!(j?.type === "found" && int(j.total) && int(j.index) && int(j.offset) && int(j.row, -1) && int(j.searched))) return null;
    return { total: j.total, index: j.index, offset: j.offset, row: j.row, searched: j.searched,
      ...(typeof j.text === "string" ? { text: j.text } : {}), ...(Number.isInteger(j.asked) ? { asked: j.asked } : {}) };
  } catch { return null; }
}

/** The search's state: the words and which match it's on. Next and Previous move from Core's last answer (Core wraps either way).
 *  @param {{ send: (frame: { type: "find", text: string, index: number }) => void }} o */
export function finder({ send }) {
  let text = "", index = 0;
  return {
    get text() { return text; },
    /** New words start at the newest match; the same words again go to the next one. Cut to what Core searches. @param {string} words */
    search(words) {
      const w = String(words).slice(0, FIND_TEXT_MAX);
      if (!w.trim()) return false;
      if (w === text) index += 1; else { text = w; index = 0; }
      send({ type: "find", text, index }); return true;
    },
    /** Whether an answer is to the latest Find sent (an answer to an earlier one can arrive after it). A Core that doesn't echo: taken.
     *  @param {{ text?: string, asked?: number }} f */
    latest(f) { return (f.text === undefined || f.text === text) && (f.asked === undefined || f.asked === index); },
    next() { if (!text) return false; index += 1; send({ type: "find", text, index }); return true; },
    prev() { if (!text) return false; index -= 1; send({ type: "find", text, index }); return true; },
    /** Core's answer: where it really is (it wrapped, or found nothing). @param {{ index: number }} f */
    heard(f) { index = f.index; },
    reset() { text = ""; index = 0; },
  };
}

/** The cell column where `needle` starts on a drawn row (case-insensitive), or -1. Walks the cells, so a wide character (two cells) still
 *  lands the selection on the right column. @param {any} line xterm's IBufferLine @param {number} cols @param {string} needle */
export function matchCell(line, cols, needle) {
  if (!line || !needle) return -1;
  let s = "";
  /** @type {number[]} */ const at = [];
  for (let x = 0; x < cols; x++) {
    const c = line.getCell(x);
    if (!c) break;
    if (c.getWidth() === 0) continue;   // the second half of a wide character
    const t = c.getChars() || " ";
    for (let k = 0; k < t.length; k++) at.push(x);
    s += t;
  }
  const i = s.toLowerCase().indexOf(needle.toLowerCase());
  return i < 0 ? -1 : at[i];
}
