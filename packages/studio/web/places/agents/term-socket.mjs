// @ts-check
// The agent terminal's socket, with honest input. A terminal that kept its focus after the socket closed would take every keystroke and
// paste and drop them silently (sending only while readyState is 1), so a person pasting a Claude or Codex sign-in code into the lead's
// terminal, often their first action on a new machine, would see nothing happen.
//
// Input goes only to a live socket. While THIS attempt is connecting (choosing Type reconnects, a second or so), what's typed is kept in
// order and sent the moment it opens, so a line started as the terminal appears isn't cut short; more than it keeps, and none of it is
// sent (the page is told `dropped` with 'open'). From the moment it closes, errors or
// never opens, the terminal's stdin is disabled and it loses focus, what was kept is dropped (counted in 'down''s info as `dropped`, so the
// page can say it wasn't sent), and the page is told 'down' with a way to reconnect. Nothing typed while it's down is kept or replayed: a
// sign-in code typed into a dead socket must never arrive late.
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
/** This terminal's own answers to a program's "what terminal are you" queries (Device Attributes: ESC[?…c and ESC[>…c). tmux already
 *  answers them for the pane; this viewer's xterm answering too put "1;2c" into the agent's input, or the shell it left behind, as typed
 *  text (seen when Codex quit with the page in Type). No key a person presses makes these. */
const TERMINAL_REPLY = /\x1b\[[?>][0-9;]*c/g;
/** At most this much typed while a socket connects is kept for it (a line or a pasted code, not a session's worth). */
const EARLY_MAX_CHARS = 4096;
/** Core keeps at most this many frames before the pane is attached (routes/terminal-ws.ts MAX_EARLY_TERMINAL_FRAMES) and closes with 1009
 *  past it: typed text is kept as one frame per run of characters, so 4096 typed characters never become more frames than that (CodeRabbit
 *  on #5770: 33 one-character frames closed the socket and lost them). */
export const EARLY_MAX_FRAMES = 32;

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
 * onTalk: Talk's lines from Core (a socket opened with ?talk=1; routes/terminal-ws.ts), as talkFrame reads them. Never written to the
 * terminal: a line there was wiped by the agent's next redraw.
 * @param {{ connect: () => any, term: any, typing: boolean, onState: (s: string, info?: any) => void, onGeometry?: ((cols: number, rows: number) => void) | null, onFit?: ((f: { holder: string | null, you: boolean }) => void) | null, onRefused?: ((why: string, o?: { staged: boolean, id: string | null }) => void) | null, onScroll?: ((where: { offset: number, top: boolean }) => void) | null, onFound?: ((f: { total: number, index: number, offset: number, row: number, searched: number, text?: string, asked?: number }) => void) | null, onInput?: (() => void) | null, onTalk?: ((f: any) => void) | null }} o
 */
export function termConnection({ connect, term, typing, onState, onGeometry = null, onFit = null, onRefused = null, onScroll = null, onFound = null, onInput = null, onTalk = null }) {
  let ws = null, gen = 0, state = "", opened = false;
  /** What was typed while this attempt connects, in order (frames), sent when it opens. @type {any[]} */
  let early = [], earlyChars = 0, earlyOver = false;
  /** How much the last opening sent of what was typed while it connected: Core refusing it (1009) means it was all lost. */
  let flushed = 0;
  /** Whether this attempt has had output since it opened: Core sends the pane's screen once it's attached, so a 1011 before any output
   *  may be an attach that failed, and what was flushed may not have arrived (CodeRabbit on #5770). Output after an attach isn't required
   *  for one, so this is "may", never "lost". */
  let heard = false;
  const set = (s, info) => {
    state = s;
    if (typing) {
      // Typing is taken while open, and kept while connecting; never while down.
      term.options.disableStdin = s === "down";
      if (s === "down") term.blur?.(); else term.focus?.();
    }
    onState(s, info);
  };
  const down = (info) => {
    if (state === "down") return;
    const dropped = earlyChars + (earlyOver ? 1 : 0); early = []; earlyChars = 0; earlyOver = false;
    set("down", { everOpened: opened, ...info, ...(dropped ? { dropped } : {}) });
  };
  const open = () => {
    const my = ++gen; opened = false;
    set("connecting");
    ws = connect();
    if (onGeometry || onFit || onRefused || onScroll || onFound || onTalk) try { ws.binaryType = "arraybuffer"; } catch { /* a stub socket */ }
    ws.onopen = () => {
      if (my !== gen) return;
      opened = true; heard = false;
      // What was typed while it connected goes first, in order, then typing goes straight through. More than it keeps: none of it goes (part
      // of a line must never be submitted), and the page says so.
      const kept = earlyOver ? [] : early, dropped = earlyOver ? earlyChars + 1 : 0;
      flushed = earlyOver ? 0 : earlyChars;
      early = []; earlyChars = 0; earlyOver = false;
      let flushedAll = true;
      for (const f of kept) { try { ws.send(JSON.stringify(f)); } catch { flushedAll = false; break; } }
      set("open", dropped ? { dropped } : undefined);
      if (my === gen && state === "open" && flushedAll && kept.length) onInput?.();
    };
    ws.onmessage = (m) => {
      if (my !== gen) return;
      heard = true;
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
      if (found) { onFound(found); return; }
      const t = onTalk ? talkFrame(m.data) : null;
      if (t) onTalk(t);
    };
    ws.onclose = (e) => {
      if (my !== gen) return;
      const code = Number(e?.code) || 0;
      // Core refused what was typed while it connected (more than it keeps before the pane is attached): none of it reached the pane.
      if (code === 1009 && flushed > 0) { const lost = flushed; flushed = 0; earlyChars = lost; }
      // Core failed before any output came (an attach failure closes 1011): what went at open may not have reached the pane.
      const unsure = code === 1011 && flushed > 0 && !heard ? flushed : 0; flushed = 0;
      down({ code, reason: String(e?.reason ?? ""), ...(unsure ? { unsure } : {}) });
    };
    // An error is followed by a close; say 'down' now (a socket that never opened may only ever error).
    ws.onerror = () => { if (my === gen) down({ error: true, code: 0, reason: "" }); };
  };
  // Input to THIS socket while it's open; kept (bounded) while it connects; never while it's down (xterm doesn't fire onData while stdin is
  // disabled, and this checks again). The phone's key row and the characters a phone's keyboard got past xterm (./term-keys.mjs) come in
  // through the same door (input), so they follow the same rule. typed: how many times xterm handed input on (typedFallback tells from it
  // whether xterm took a character).
  let typed = 0;
  const open1 = () => typing && state === "open" && ws?.readyState === OPEN;
  /** Typed characters sent as keys (one keystroke each, ONE_KEY): kept while connecting, they join the frame before them. */
  const loneKeys = (/** @type {any} */ f) => f?.type === "keys" && f.keys.every((/** @type {string} */ k) => ONE_KEY.test(k));
  /** One frame of typing, `chars` long. */
  const typeFrame = (/** @type {any} */ f, /** @type {number} */ chars) => {
    if (!typing) return;
    if (open1()) { ws.send(JSON.stringify(f)); onInput?.(); return; }
    if (state !== "connecting" || earlyOver) return;
    if (earlyChars + chars > EARLY_MAX_CHARS) { earlyOver = true; return; }   // from here on nothing of this attempt's typing is kept
    const prev = early[early.length - 1];
    // A run of typed text, or of typed characters, is one frame (Core's limit counts frames); a named key (Enter, an arrow, Ctrl-C) stays
    // its own.
    if (f.type === "text" && prev?.type === "text") prev.text += f.text;
    else if (loneKeys(f) && loneKeys(prev)) prev.keys.push(...f.keys);
    else if (early.length >= EARLY_MAX_FRAMES) { earlyOver = true; return; }
    else early.push(f);
    earlyChars += chars;
  };
  const typedHere = (/** @type {string} */ raw) => { const d = String(raw).replace(TERMINAL_REPLY, ""); if (d) typeFrame(frameFor(d), d.length); };
  /** Input from outside xterm (the key row, a character xterm dropped): a person's tap, sent only while this socket is open, never kept. */
  const input = (/** @type {string} */ d) => { if (open1()) { ws.send(JSON.stringify(frameFor(d))); onInput?.(); } };
  // A paste is never a key press: what xterm hands on inside a paste event (pasted(), from the page's capture-phase paste listener) goes as
  // text, even one lone digit, so a "1" on the clipboard never picks option 1 at a menu. xterm hands a paste on within that same event, and
  // the mark lasts until the next task.
  let pasting = false;
  // Never xterm's own paste markers (ESC[200~ … ESC[201~): Core brackets the paste itself, and markers inside it arrive as literal text.
  if (typing) term.onData((d) => {
    typed++;
    if (!pasting) { typedHere(d); return; }
    const t = d.replace(TERMINAL_REPLY, "").replace(/\x1b\[20[01]~/g, "");
    if (t) typeFrame({ type: "text", text: t }, t.length);
  });
  open();
  return {
    /** A new socket (the old one, if any, is let go first and can't change the state any more). */
    reconnect() { const old = ws; gen++; early = []; earlyChars = 0; earlyOver = false; try { old?.close(); } catch { /* closed */ } open(); },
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
 * working. -> outcome ("sent" | "failed" | "uncertain" | "not-waiting") and keepRow: Esc or a digit that went answers the choice, so its row goes;
 * Interrupt doesn't (a dialog can ignore Ctrl-C), so its row stays; a key that didn't go keeps the row too.
 * @param {{ name: string, readAgent: () => Promise<any>, sendKeys: (keys: string[]) => Promise<boolean | "uncertain"> }} o
 */
export async function pressUnstick({ name, readAgent, sendKeys }) {
  if (name !== "interrupt") {
    const now = await readAgent().catch(() => null);
    if (now && notWaitingNow(now)) return { outcome: "not-waiting", keepRow: false };
  }
  const ok = await sendKeys(UNSTICK_KEYS[name]).catch(() => false);
  return { outcome: ok === true ? "sent" : ok === "uncertain" ? "uncertain" : "failed", keepRow: ok !== true || name === "interrupt" };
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
 * queued for an attach when the socket closes first. After attachment it waits for Core's input outcome under this key's own id.
 * True means Core confirmed the write; false means it never sent or Core refused it; "uncertain" means it went out but its write
 * couldn't be confirmed. Attachment and delivery have separate deadlines; no key is replayed.
 * @param {{ connect: () => any, keys: string[], timeoutMs?: number, deliveryTimeoutMs?: number }} o
 */
export function sendKeysOnce({ connect, keys, timeoutMs = 5000, deliveryTimeoutMs = 5000 }) {
  return new Promise((resolve) => {
    let done = false, sent = false, ws = null;
    let attachTimer = null, deliveryTimer = null;
    const id = `k${Date.now().toString(36)}${++keySends}`;
    const finish = (ok) => { if (done) return; done = true; clearTimeout(attachTimer); clearTimeout(deliveryTimer); try { ws?.close(); } catch { /* closed */ } resolve(ok); };
    attachTimer = setTimeout(() => finish(false), timeoutMs);
    try { ws = connect(); } catch { finish(false); return; }
    try { ws.binaryType = "arraybuffer"; } catch { /* stub socket */ }
    ws.onmessage = (m) => {
      if (done) return;
      if (!sent && typeof m?.data === "string") {
        sent = true;   // a text frame is the screen: attached
        clearTimeout(attachTimer);
        try { ws.send(JSON.stringify({ type: "keys", keys, id })); } catch { finish(false); return; }
        if (!done) deliveryTimer = setTimeout(() => finish("uncertain"), deliveryTimeoutMs);
        return;
      }
      if (!sent || typeof m?.data === "string") return;
      try {
        const bytes = m.data instanceof ArrayBuffer ? new Uint8Array(m.data) : ArrayBuffer.isView(m.data) ? new Uint8Array(m.data.buffer, m.data.byteOffset, m.data.byteLength) : null;
        if (!bytes || bytes.byteLength > 256) return;
        const result = JSON.parse(new TextDecoder().decode(bytes));
        if (result?.type !== "input" || result.id !== id) return;
        if (result.sent === true) finish(true);
        else if (result.sent === false) finish(result.uncertain === true ? "uncertain" : false);
      } catch { /* another frame, or unreadable */ }
    };
    ws.onerror = () => finish(sent ? "uncertain" : false);
    ws.onclose = () => finish(sent ? "uncertain" : false);
  });
}
let keySends = 0;

const TALK_WHY = new Set(["bang", "leave", "quit", "plain", "unread", "unchecked"]);
/** Core's Talk frames (routes/terminal-ws.ts, ?talk=1), from a binary frame's UTF-8 JSON:
 *  { kind: "refused", why, line } for input Talk didn't send; { kind: "front", shell: true, why, line } when a shell is in front of the pane
 *  (an agent that quit, or a plain terminal: view-only in Talk), { kind: "front", shell: false } when the agent is back. null for anything
 *  else. @param {any} data an ArrayBuffer or a typed array */
export function talkFrame(data) {
  try {
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
    if (!bytes || bytes.byteLength > 2048) return null;
    const j = JSON.parse(new TextDecoder().decode(bytes));
    const line = typeof j?.line === "string" && j.line.length > 0 && j.line.length <= 400 ? j.line : null;
    if (j?.type === "talk" && TALK_WHY.has(j.why) && line) return { kind: "refused", why: j.why, line, ...(j.quiet === true ? { quiet: true } : {}) };
    if (j?.type === "talk-front" && j.shell === false) return { kind: "front", shell: false };
    if (j?.type === "talk-front" && j.shell === true && (j.why === "quit" || j.why === "plain") && line) return { kind: "front", shell: true, why: j.why, line };
    return null;
  } catch { return null; }
}
