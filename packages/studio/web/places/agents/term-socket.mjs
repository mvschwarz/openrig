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
// Why sockets close: a network drop, a host restart or Core can close it any time; every close is 'down'. Behind a door, a door that wants
// the person to sign in again closes it with 4005: that reloads the page once (shell/renew.mjs); when the guard refuses, it's 'down' too.
import { RENEW_CLOSE } from "../../shell/renew.mjs";

// Keys Core's terminal takes by name (tmux key names); everything else goes as literal text.
const NAMED = { "\r": "Enter", "\x7f": "BSpace", "\t": "Tab", "\x1b": "Escape", "\x03": "C-c", "\x04": "C-d", "\x1a": "C-z", "\x0c": "C-l",
  "\x1b[A": "Up", "\x1b[B": "Down", "\x1b[C": "Right", "\x1b[D": "Left", "\x1b[H": "Home", "\x1b[F": "End", "\x1b[3~": "DC", "\x1b[5~": "PPage", "\x1b[6~": "NPage" };
// Any other Ctrl-letter goes by name too (C-u, C-w, C-a, C-e, C-k…): as text Core pastes it, and the agent reads a pasted \x15 as
// nothing, so Ctrl-U never cleared the line.
const ctrlKey = (/** @type {string} */ d) => { const c = d.length === 1 ? d.charCodeAt(0) : 0; return c >= 1 && c <= 26 ? `C-${String.fromCharCode(96 + c)}` : null; };
export const frameFor = (data) => NAMED[data] ? { type: "keys", keys: [NAMED[data]] } : ctrlKey(data) ? { type: "keys", keys: [/** @type {string} */ (ctrlKey(data))] } : { type: "text", text: data };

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
 * renew: the reload-once guard for 4005 (it returns true when it reloaded).
 * onTalk: Talk's lines from Core (a socket opened with ?talk=1; routes/terminal-ws.ts), as talkFrame reads them. Never written to the
 * terminal: a line there was wiped by the agent's next redraw.
 * @param {{ connect: () => any, term: any, typing: boolean, onState: (s: string, info?: any) => void, renew?: () => boolean, onGeometry?: ((cols: number, rows: number) => void) | null, onTalk?: ((f: any) => void) | null }} o
 */
export function termConnection({ connect, term, typing, onState, renew = () => false, onGeometry = null, onTalk = null }) {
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
    if (onGeometry || onTalk) try { ws.binaryType = "arraybuffer"; } catch { /* a stub socket */ }
    ws.onopen = () => {
      if (my !== gen) return;
      opened = true; heard = false;
      // What was typed while it connected goes first, in order, then typing goes straight through. More than it keeps: none of it goes (part
      // of a line must never be submitted), and the page says so.
      const kept = earlyOver ? [] : early, dropped = earlyOver ? earlyChars + 1 : 0;
      flushed = earlyOver ? 0 : earlyChars;
      early = []; earlyChars = 0; earlyOver = false;
      for (const f of kept) { try { ws.send(JSON.stringify(f)); } catch { break; } }
      set("open", dropped ? { dropped } : undefined);
    };
    ws.onmessage = (m) => {
      if (my !== gen) return;
      heard = true;
      if (typeof m.data === "string") { term.write(m.data); return; }
      const g = onGeometry ? geometryFrame(m.data) : null;
      if (g) { onGeometry?.(g.cols, g.rows); return; }
      const t = onTalk ? talkFrame(m.data) : null;
      if (t) onTalk?.(t);
    };
    ws.onclose = (e) => {
      if (my !== gen) return;
      if (e?.code === RENEW_CLOSE) {
        if (typing) { term.options.disableStdin = true; term.blur?.(); }   // nothing goes in while the page reloads
        if (renew()) return;
      }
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
  // disabled, and this checks again).
  if (typing) term.onData((raw) => {
    const d = raw.replace(TERMINAL_REPLY, "");
    if (!d) return;
    if (state === "open" && ws?.readyState === OPEN) { ws.send(JSON.stringify(frameFor(d))); return; }
    if (state !== "connecting" || earlyOver) return;
    if (earlyChars + d.length > EARLY_MAX_CHARS) { earlyOver = true; return; }   // from here on nothing of this attempt's typing is kept
    const f = frameFor(d), prev = early[early.length - 1];
    // A run of typed text is one frame (Core's limit counts frames); a key (Enter, an arrow, Ctrl-C) stays its own.
    if (f.type === "text" && prev?.type === "text") prev.text += f.text;
    else if (early.length >= EARLY_MAX_FRAMES) { earlyOver = true; return; }
    else early.push(f);
    earlyChars += d.length;
  });
  open();
  return {
    /** A new socket (the old one, if any, is let go first and can't change the state any more). */
    reconnect() { const old = ws; gen++; early = []; earlyChars = 0; earlyOver = false; try { old?.close(); } catch { /* closed */ } open(); },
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
