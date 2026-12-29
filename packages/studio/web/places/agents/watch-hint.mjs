// @ts-check
// The Watch hint. In Watch the terminal takes no input, and a person who typed into
// it got nothing back. Now a key that would have typed, or a paste, says so right there, with Type one click away. Nothing they typed is ever
// sent: Watch stays Watch until they choose Type. Plain clicks, Tab, Esc and Ctrl/Cmd shortcuts (copy, select all) say nothing, because people
// click and copy while they watch.

export const WATCH_WORDS = Object.freeze({
  line: (/** @type {string} */ name) => `You're watching ${name}. Choose Type to write to it.`,
  type: "Type",
  // A paired agent this Studio doesn't type into (its machine's list): no Type, and
  // the line says where its work goes instead.
  off: (/** @type {string} */ name) => `Nothing was sent. Typing into ${name} is off in this Studio. Use Ask to send it work.`,
  // That machine's list can't be read now: typing stays off until it can.
  unchecked: (/** @type {string} */ machine) => `Typing is off until ${machine} answers. Studio can't check this agent's settings right now.`,
  // This machine offers no shell, and the agent has dropped to its shell: typing there would be typing into a shell, so it's off; Restart
  // is above.
  gone: (/** @type {string} */ name) => `Nothing was sent. ${name} has stopped. Restart it above to write to it again.`,
  // This machine offers no shell and Studio can't tell right now whether the agent or a shell is in front: typing waits until it can.
  unsure: (/** @type {string} */ name) => `Nothing was sent. Studio can't tell right now whether ${name} is running, so typing is off until it can.`,
});

const TYPING_KEYS = new Set(["Enter", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);

/** Would this keydown have typed into the agent's terminal in Type? A character (Shift and Alt variants too), Enter, Backspace, Delete or an
 *  arrow. Not a modifier on its own, Tab, Esc, a function key, a Ctrl/Cmd shortcut, or a key mid-composition (an IME).
 *  @param {{ key?: string, ctrlKey?: boolean, metaKey?: boolean, isComposing?: boolean } | null | undefined} e */
export function typesKey(e) {
  if (!e || e.isComposing || e.ctrlKey || e.metaKey) return false;
  const k = String(e.key ?? "");
  return [...k].length === 1 || TYPING_KEYS.has(k);
}

/** In Watch: a typing key or a paste inside `target` calls show(), and goes nowhere else. Copying and clicking are left alone.
 *  @param {EventTarget} target @param {() => void} show @param {AbortSignal} [signal] */
export function watchKeys(target, show, signal) {
  const opts = { capture: true, ...(signal ? { signal } : {}) };
  target.addEventListener("keydown", (e) => { if (typesKey(/** @type {any} */ (e))) { e.preventDefault(); show(); } }, opts);
  target.addEventListener("paste", (e) => { e.preventDefault(); show(); }, opts);
}
