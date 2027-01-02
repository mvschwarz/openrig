// @ts-check
// Screen reader mode (xterm 5.5.0): its announcements, made to work while watching, and the input it drops.
const CLEAR_MS = 500;
const STILL_MS = 1000, LONGEST_WAIT_MS = 5000;
const MOST_LINES = 20;   // xterm announces no more than this until it's cleared
const LAST_LINES = 15;   // room for a permission prompt, its choices and the line under them

/** The last lines with words on the terminal's screen, wherever the person has scrolled to. @param {any} term */
export function lastLines(term) {
  const b = term.buffer.active, out = [];
  for (let y = b.baseY; y < b.baseY + term.rows; y++) {
    const text = b.getLine(y)?.translateToString(true).trim() ?? "";
    if (/[\p{L}\p{N}]/u.test(text)) out.push(text);
  }
  return out.slice(-LAST_LINES).join("\n");
}

/** xterm keeps what it announced until a key or a blur: it reads the backlog again with every new line, and drops everything past 20 lines.
 *  In Watch no key comes, so a waiting prompt went unheard. So: clear after each announcement, and when lines were dropped, say the end of the
 *  screen once the output is still (or after LONGEST_WAIT_MS, if it never is). Call it each time screenReaderMode is turned on.
 *  @param {any} term */
export function announceOutput(term) {
  const region = term.element.querySelector(".xterm-accessibility .live-region");
  // xterm's own, not public: each time the mode is turned on makes a new one. A made-up blur would clear it too, but can send the agent a focus code.
  const own = term._core._accessibilityManager.value, clear = () => own?._clearLiveRegion();
  let clearing = 0, waiting = 0, droppedAt = 0;
  const sayEnd = () => { droppedAt = 0; if (!region.isConnected) return; clear(); region.textContent = lastLines(term); };
  const whenStill = () => {
    if (!droppedAt) return;
    clearTimeout(waiting); waiting = window.setTimeout(sayEnd, Math.max(0, Math.min(STILL_MS, droppedAt + LONGEST_WAIT_MS - Date.now())));
  };
  new MutationObserver(() => {
    if (!region.textContent) return;
    if (own?._liveRegionLineCount > MOST_LINES) { droppedAt ||= Date.now(); whenStill(); }
    clearTimeout(clearing); clearing = window.setTimeout(clear, CLEAR_MS);
  }).observe(region, { childList: true });
  const written = term.onWriteParsed(() => (region.isConnected ? whenStill() : written.dispose()));
}

/** With screenReaderMode on, xterm drops text that comes without a key press: dictation, an emoji picker, some braille input. This sends it the
 *  way typing goes, through onData. What a key or a composition (an IME) enters, xterm sends itself, so that's left to it.
 *  Call it once for a terminal. @param {any} term */
export function sendInsertedText(term) {
  const box = term.textarea;
  let keyDown = false, composing = false;
  // A modifier or a shortcut enters no text, and the picker a shortcut opens can take its keyup.
  const entersText = (/** @type {KeyboardEvent} */ e) => !["Shift", "Control", "Alt", "AltGraph", "Meta"].includes(e.key) && !e.metaKey && (!e.ctrlKey || e.altKey);   // Ctrl+Alt is AltGr on Windows
  box.addEventListener("keydown", (/** @type {KeyboardEvent} */ e) => { if (entersText(e)) keyDown = true; });
  for (const over of ["keyup", "focus"]) box.addEventListener(over, () => { keyDown = false; });   // F6 moves the focus away, so its keyup never comes here
  box.addEventListener("compositionstart", () => { composing = true; });
  box.addEventListener("compositionend", () => setTimeout(() => { composing = false; }));   // xterm sends it in a timeout too, with any text that came after it
  box.addEventListener("input", (/** @type {InputEvent} */ e) => {
    if (term.options.screenReaderMode && e.inputType === "insertText" && e.data && !keyDown && !composing) term.input(e.data);
  });
}
