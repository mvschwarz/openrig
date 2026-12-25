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

// Keys Core's terminal takes by name (tmux key names); everything else goes as literal text.
const NAMED = { "\r": "Enter", "\x7f": "BSpace", "\t": "Tab", "\x1b": "Escape", "\x03": "C-c", "\x04": "C-d", "\x1a": "C-z", "\x0c": "C-l",
  "\x1b[A": "Up", "\x1b[B": "Down", "\x1b[C": "Right", "\x1b[D": "Left", "\x1b[H": "Home", "\x1b[F": "End", "\x1b[3~": "DC", "\x1b[5~": "PPage", "\x1b[6~": "NPage" };
// Any other Ctrl-letter goes by name too (C-u, C-w, C-a, C-e, C-k…): as text Core pastes it, and the agent reads a pasted \x15 as
// nothing, so Ctrl-U never cleared the line.
const ctrlKey = (/** @type {string} */ d) => { const c = d.length === 1 ? d.charCodeAt(0) : 0; return c >= 1 && c <= 26 ? `C-${String.fromCharCode(96 + c)}` : null; };
export const frameFor = (data) => NAMED[data] ? { type: "keys", keys: [NAMED[data]] } : ctrlKey(data) ? { type: "keys", keys: [/** @type {string} */ (ctrlKey(data))] } : { type: "text", text: data };

const OPEN = 1;

/**
 * One terminal connection. `connect()` makes a WebSocket; `term` is the xterm instance; `typing` is Type mode. onState(state, info) hears
 * 'connecting' | 'open' | 'down', with info { everOpened, code, reason, error } on 'down' (everOpened: THIS attempt ever opened).
 * onGeometry: the pane's size, from Core's geometry frame (a BINARY frame of UTF-8 JSON {"type":"geometry","cols":N,"rows":M}, sent only to a
 * socket opened with ?geometry=1; output is always a text frame, so the two never mix). Never written to the terminal.
 * onTalk: Talk's lines from Core (a socket opened with ?talk=1; routes/terminal-ws.ts), as talkFrame reads them. Never written to the
 * terminal: a line there was wiped by the agent's next redraw.
 * @param {{ connect: () => any, term: any, typing: boolean, onState: (s: string, info?: any) => void, onGeometry?: ((cols: number, rows: number) => void) | null, onTalk?: ((f: any) => void) | null }} o
 */
export function termConnection({ connect, term, typing, onState, onGeometry = null, onTalk = null }) {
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
    if (onGeometry || onTalk) try { ws.binaryType = "arraybuffer"; } catch { /* a stub socket */ }
    ws.onopen = () => { if (my === gen) { opened = true; set("open"); } };
    ws.onmessage = (m) => {
      if (my !== gen) return;
      if (typeof m.data === "string") { term.write(m.data); return; }
      const g = onGeometry ? geometryFrame(m.data) : null;
      if (g) { onGeometry?.(g.cols, g.rows); return; }
      const t = onTalk ? talkFrame(m.data) : null;
      if (t) onTalk?.(t);
    };
    ws.onclose = (e) => {
      if (my !== gen) return;
      down({ code: Number(e?.code) || 0, reason: String(e?.reason ?? "") });
    };
    // An error is followed by a close; say 'down' now (a socket that never opened may only ever error).
    ws.onerror = () => { if (my === gen) down({ error: true, code: 0, reason: "" }); };
  };
  // Input only while THIS socket is open; never buffered (xterm doesn't fire onData while stdin is disabled, and this checks again).
  if (typing) term.onData((d) => { if (state === "open" && ws?.readyState === OPEN) ws.send(JSON.stringify(frameFor(d))); });
  open();
  return {
    /** A new socket (the old one, if any, is let go first and can't change the state any more). */
    reconnect() { const old = ws; gen++; try { old?.close(); } catch { /* closed */ } open(); },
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
