// @ts-check
// The agent terminal's socket, with honest input. A terminal that kept its focus after the socket closed would take every keystroke and
// paste and drop them silently (sending only while readyState is 1), so a person pasting a Claude or Codex sign-in code into the lead's
// terminal, often their first action on a new machine, would see nothing happen.
//
// Now input is accepted ONLY while this socket is open. Until it opens, and from the moment it closes, errors or never opens, the terminal's
// stdin is disabled and it loses focus, and the page is told 'down' so it can say so with a way to reconnect. Nothing typed while it's down
// is kept or replayed: a sign-in code typed into a dead socket must never arrive late.
//
// Why sockets close: a network drop, a host restart or Core can close it any time; every close is 'down'.

import { fitFrame } from "./term-fit-phone.mjs";
import { notWaitingNow } from "./term-composer.mjs";
import { KEY_ROW } from "./term-keys.mjs";
import { scrollFrame } from "./term-scroll.mjs";
import { foundFrame } from "./term-find.mjs";

// Keys Core's terminal takes by name (tmux key names); everything else goes as literal text.
const NAMED = { "\r": "Enter", "\x7f": "BSpace", "\t": "Tab", "\x1b": "Escape", "\x03": "C-c", "\x04": "C-d", "\x1a": "C-z", "\x0c": "C-l",
  "\x1b[A": "Up", "\x1b[B": "Down", "\x1b[C": "Right", "\x1b[D": "Left", "\x1b[H": "Home", "\x1b[F": "End", "\x1b[3~": "DC", "\x1b[5~": "PPage", "\x1b[6~": "NPage" };
// A lone character goes as a key too (tmux's name for a character is the character). Core puts text into the pane as a bracketed paste, and
// a full-screen agent reads a paste as a paste, not a key press: a digit typed at a numbered menu went in as a pasted "1" and the menu ignored
// it. As a key it selects, as it does in a real terminal, and a typed letter is one tmux call instead of a paste's two. One keystroke is one
// onData, so a typed character is always lone; a pasted word or number ("42") stays text, and so does what a phone's keyboard hands on at
// once (an autocorrected word, dictation). A pasted lone character never comes here: a paste goes as text (pasted(), below).
const ONE_KEY = /^[^\u0000-\u001f\u007f]$/u;
// Keys with Ctrl, Alt (Option) or Shift, as xterm encodes them, go by tmux's name too; as text they'd arrive as a paste of escape bytes,
// which an agent's input reads as literal text. Ctrl and a letter (C-a, C-e, C-k, C-u, C-w, C-r): the control byte. An arrow, Home, End,
// Delete or Page key with modifiers: "ESC [ 1 ; <m> X" or "ESC [ <n> ; <m> ~", m - 1 being Shift 1 + Alt 2 + Ctrl 4. Alt (Option) and a
// character: ESC then the character; Option-Backspace: ESC DEL (delete a word back). Option-Left/Right jump a word (M-b, M-f), as macOS
// terminals send them, which shells, readline and agents' inputs understand.
const CTRL_PUNCT = { "\x1c": "C-\\", "\x1d": "C-]", "\x1e": "C-^", "\x1f": "C-_" };
const CSI_KEY = { A: "Up", B: "Down", C: "Right", D: "Left", H: "Home", F: "End" }, TILDE_KEY = { 3: "DC", 5: "PPage", 6: "NPage" };
const withMods = (m, key) => {
  const b = m - 1;
  if (b === 2 && (key === "Left" || key === "Right")) return key === "Left" ? "M-b" : "M-f";
  return `${b & 4 ? "C-" : ""}${b & 2 ? "M-" : ""}${b & 1 ? "S-" : ""}${key}`;
};
/** The tmux key name for one keystroke xterm handed on, or null when it's text. @param {string} d */
export function keyFor(d) {
  if (NAMED[d]) return NAMED[d];
  if (ONE_KEY.test(d)) return d;
  if (d.length === 1) {
    const c = d.charCodeAt(0);
    if (c === 0) return "C-Space";
    if (c >= 1 && c <= 26) return `C-${String.fromCharCode(96 + c)}`;
    if (CTRL_PUNCT[d]) return CTRL_PUNCT[d];
    return null;
  }
  let m = /^\x1b\[1;([2-8])([ABCDHF])$/.exec(d);
  if (m) return withMods(Number(m[1]), CSI_KEY[m[2]]);
  m = /^\x1b\[([356]);([2-8])~$/.exec(d);
  if (m) return withMods(Number(m[2]), TILDE_KEY[m[1]]);
  if (d === "\x1b\x7f") return "M-BSpace";
  if (d.length === 2 && d[0] === "\x1b" && ONE_KEY.test(d[1])) return `M-${d[1]}`;
  return null;
}
export const frameFor = (data) => { const k = keyFor(data); return k ? { type: "keys", keys: [k] } : { type: "text", text: data }; };

const OPEN = 1;

/**
 * One terminal connection. `connect()` makes a WebSocket; `term` is the xterm instance; `typing` is Type mode. onState(state, info) hears
 * 'connecting' | 'open' | 'down', with info { everOpened, code, reason, error } on 'down' (everOpened: THIS attempt ever opened).
 * onGeometry: the pane's size, from Core's geometry frame (a BINARY frame of UTF-8 JSON {"type":"geometry","cols":N,"rows":M}, sent only to a
 * socket opened with ?geometry=1; output is always a text frame, so the two never mix). Never written to the terminal.
 * onFit: who holds "Fit to my phone" (./term-fit-phone.mjs), from Core's fit frame on the same binary channel.
 * onRefused: a composer submit from this socket didn't go (its binary frame {"type":"input","sent":false,"why":"choice_waiting",...}: a
 * menu on the screen, text in the input box, or any other failure), with whether its words are already at the prompt; the page says why.
 * onScroll: where this viewer's scroll-back landed (./term-scroll.mjs), from Core's scroll frame on the same binary channel.
 * onFound: what this viewer's Find found (./term-find.mjs), from Core's found frame on the same binary channel.
 * onInput: typing went out on this socket (a key, the key row, a character xterm dropped, a paste); never a control frame. The page uses
 * it so whoever is typing takes the size (term-fit-phone.mjs typingTakes).
 * @param {{ connect: () => any, term: any, typing: boolean, onState: (s: string, info?: any) => void, onGeometry?: ((cols: number, rows: number) => void) | null, onFit?: ((f: { holder: string | null, you: boolean }) => void) | null, onRefused?: ((why: string, o?: { staged: boolean, id: string | null }) => void) | null, onScroll?: ((where: { offset: number, top: boolean }) => void) | null, onFound?: ((f: { total: number, index: number, offset: number, row: number, searched: number, text?: string, asked?: number }) => void) | null, onInput?: (() => void) | null }} o
 */
export function termConnection({ connect, term, typing, onState, onGeometry = null, onFit = null, onRefused = null, onScroll = null, onFound = null, onInput = null }) {
  let ws = null, gen = 0, state = "", opened = false;
  const set = (s, info) => {
    state = s;
    if (typing) {
      term.options.disableStdin = s !== "open";
      if (s === "open") term.focus?.(); else term.blur?.();
    }
    onState(s, info);
  };
  const down = (info) => { if (state !== "down") set("down", { everOpened: opened, ...info }); };
  const open = () => {
    const my = ++gen; opened = false;
    set("connecting");
    ws = connect();
    if (onGeometry || onFit || onRefused || onScroll || onFound) try { ws.binaryType = "arraybuffer"; } catch { /* a stub socket */ }
    ws.onopen = () => { if (my === gen) { opened = true; set("open"); } };
    ws.onmessage = (m) => {
      if (my !== gen) return;
      if (typeof m.data === "string") { term.write(m.data); return; }
      const g = onGeometry ? geometryFrame(m.data) : null;
      if (g) { onGeometry(g.cols, g.rows); return; }
      const f = onFit ? fitFrame(m.data) : null;
      if (f) { onFit(f); return; }
      const i = onRefused ? inputFrame(m.data) : null;
      if (i) { onRefused(i.why, i); return; }
      const s = onScroll ? scrollFrame(m.data) : null;
      if (s) { onScroll(s); return; }
      const found = onFound ? foundFrame(m.data) : null;
      if (found) onFound(found);
    };
    ws.onclose = (e) => {
      if (my !== gen) return;
      down({ code: Number(e?.code) || 0, reason: String(e?.reason ?? "") });
    };
    // An error is followed by a close; say 'down' now (a socket that never opened may only ever error).
    ws.onerror = () => { if (my === gen) down({ error: true, code: 0, reason: "" }); };
  };
  // Input only while THIS socket is open; never buffered (xterm doesn't fire onData while stdin is disabled, and this checks again).
  // The phone's key row and the characters a phone's keyboard got past xterm (./term-keys.mjs) come in through the same door (input), so
  // they follow the same rule. typed: how many times xterm handed input on (typedFallback tells from it whether xterm took a character).
  let typed = 0;
  const open1 = () => typing && state === "open" && ws?.readyState === OPEN;
  const input = (/** @type {string} */ d) => { if (open1()) { ws.send(JSON.stringify(frameFor(d))); onInput?.(); } };
  // A paste is never a key press: what xterm hands on inside a paste event (pasted(), from the page's capture-phase paste listener) goes as
  // text, even one lone digit, so a "1" on the clipboard never picks option 1 at a menu. xterm hands a paste on within that same event, and
  // the mark lasts until the next task.
  let pasting = false;
  // Never xterm's own paste markers (ESC[200~ … ESC[201~): Core brackets the paste itself, and markers inside it arrive as literal text.
  if (typing) term.onData((d) => { typed++; if (pasting) { const t = d.replace(/\x1b\[20[01]~/g, ""); if (t && open1()) { ws.send(JSON.stringify({ type: "text", text: t })); onInput?.(); } } else input(d); });
  open();
  return {
    /** A new socket (the old one, if any, is let go first and can't change the state any more). */
    reconnect() { const old = ws; gen++; try { old?.close(); } catch { /* closed */ } open(); },
    /** A control frame (Fit to my phone's fit, renew and release), only into an OPEN socket; never buffered. */
    send(frame) { if (state === "open" && ws?.readyState === OPEN) ws.send(JSON.stringify(frame)); },
    /** Input from outside xterm (the key row, a character xterm dropped): sent as xterm's own would be, only in Type and while open. */
    input,
    /** A paste event is starting in the terminal: what xterm hands on until the next task is a paste, sent as text. */
    pasted() { pasting = true; setTimeout(() => { pasting = false; }, 0); },
    get typed() { return typed; },
    /** The tab is going away: let the socket go quietly. */
    close() { gen++; try { ws?.close(); } catch { /* closed */ } },
    get state() { return state; },
  };
}

/** Core's geometry frame (routes/terminal-ws.ts, ?geometry=1): { cols, rows } from a binary frame's UTF-8 JSON, or null for anything else
 *  (an unreadable frame, another type, a size outside what a terminal can be). @param {any} data an ArrayBuffer or a typed array */
export function geometryFrame(data) {
  try {
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
    if (!bytes || bytes.byteLength > 256) return null;
    const j = JSON.parse(new TextDecoder().decode(bytes));
    const ok = (n) => Number.isInteger(n) && n >= 2 && n <= 1000;
    return j?.type === "geometry" && ok(j.cols) && ok(j.rows) ? { cols: j.cols, rows: j.rows } : null;
  } catch { return null; }
}

/** Core's frame for a composer submit that didn't go (routes/terminal-ws.ts): { why, staged, id } from a binary frame
 *  {"type":"input","sent":false,"why":"choice_waiting","staged":false,"id":"…"}, or null for anything else. `why` is Core's code: a menu
 *  on the screen, text already in the input box, other text that joined the words, or any other failure. `staged`: the words are
 *  already at the prompt without Enter. `id`: the submit's own id, when it sent one. @param {any} data an ArrayBuffer or a typed array */
export function inputFrame(data) {
  try {
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
    if (!bytes || bytes.byteLength > 256) return null;
    const j = JSON.parse(new TextDecoder().decode(bytes));
    if (j?.type !== "input" || j.sent !== false || typeof j.why !== "string" || !/^[a-z0-9_]{1,60}$/.test(j.why)) return null;
    return { why: j.why, staged: j.staged === true, id: typeof j.id === "string" ? j.id : null };
  } catch { return null; }
}

/**
 * One press of an unstick button, decided apart from the page so it can be tested. Esc and 1-4 are refused only when the agent, read
 * again now (readAgent), positively isn't waiting (offline, working or idle): a key aimed at a menu that was answered elsewhere could
 * answer a new one nobody saw, or interrupt work. A read that fails, or one Core couldn't make (activity "unknown"), sends, since the tap
 * is the person's own act. Interrupt isn't checked: it's for an agent that's
 * working. -> outcome ("sent" | "failed" | "not-waiting") and keepRow: Esc or a digit that went answers the choice, so its row goes;
 * Interrupt doesn't (a dialog can ignore Ctrl-C), so its row stays; a key that didn't go keeps the row too.
 * @param {{ name: string, readAgent: () => Promise<any>, sendKeys: (keys: string[]) => Promise<boolean> }} o
 */
export async function pressUnstick({ name, readAgent, sendKeys }) {
  if (name !== "interrupt") {
    const now = await readAgent().catch(() => null);
    if (now && notWaitingNow(now)) return { outcome: "not-waiting", keepRow: false };
  }
  const ok = await sendKeys(UNSTICK_KEYS[name]).catch(() => false);
  return { outcome: ok ? "sent" : "failed", keepRow: !ok || name === "interrupt" };
}

/** How long Interrupt rests after a press: two Ctrl-Cs on an idle Claude Code quit it. */
export const INTERRUPT_REST_MS = 5000;
/** Whether Interrupt is still resting, from the press time kept in the conversation's state (so a redraw of the row can't re-enable it). */
export const interruptResting = (/** @type {number | undefined} */ at, now = Date.now()) => !!at && now - at < INTERRUPT_REST_MS;

/** The keys the conversation page's unstick buttons send: clear a menu (Escape), choose an option (1-4), or
 *  interrupt what the agent is doing (C-c, Ctrl-C). An interrupt is a key, never a stop of the seat: the agent keeps running. */
// The same keys as the terminal's phone row (term-keys.mjs KEY_ROW), named the way that row's keys go to Core (frameFor), so the two can't differ.
const rowKeys = (/** @type {string} */ k) => frameFor(/** @type {any} */ (KEY_ROW.find((x) => x.key === k)).data).keys;
export const UNSTICK_KEYS = Object.freeze({ escape: rowKeys("esc"), "1": rowKeys("1"), "2": rowKeys("2"), "3": rowKeys("3"), "4": rowKeys("4"), interrupt: rowKeys("ctrl-c") });

/**
 * Send keys through the terminal's own input path, Type mode's socket (Core's humanInput typing guard applies, as it does to a person
 * typing), then let the socket go. The keys go once the terminal has attached, which its first screen frame shows: Core drops input still
 * queued for an attach when the socket closes first. The socket stays open a moment after, so the key is written before the close.
 * Resolves true once sent; false when it never attached in time. Nothing is buffered or sent late.
 * @param {{ connect: () => any, keys: string[], timeoutMs?: number, lingerMs?: number }} o
 */
export function sendKeysOnce({ connect, keys, timeoutMs = 5000, lingerMs = 400 }) {
  return new Promise((resolve) => {
    let done = false, sent = false, ws = null;
    const finish = (ok) => { if (done) return; done = true; clearTimeout(t); try { ws?.close(); } catch { /* closed */ } resolve(ok); };
    const t = setTimeout(() => finish(false), timeoutMs);
    try { ws = connect(); } catch { finish(false); return; }
    ws.onmessage = (m) => {
      if (sent || typeof m?.data !== "string") return;   // a text frame is the screen: attached
      sent = true;
      try { ws.send(JSON.stringify({ type: "keys", keys })); } catch { finish(false); return; }
      setTimeout(() => finish(true), lingerMs);
    };
    ws.onerror = () => finish(sent);
    ws.onclose = () => finish(sent);
  });
}
