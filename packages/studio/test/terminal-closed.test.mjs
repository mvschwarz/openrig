// After the agent terminal's
// socket closed, Studio's terminal kept taking keystrokes and pastes and silently dropped them, so a Hosted buyer's first action, pasting a
// sign-in code into the lead's terminal, did nothing. Now no input is ever accepted into a socket that isn't open: input is disabled the
// moment it isn't (never opened, closed, errored), the view says it's disconnected, and Reconnect opens a new one. Nothing typed while it
// was down is kept or sent later (a sign-in code must never arrive late).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { termConnection, frameFor } from "../web/places/agents/term-socket.mjs";

function fakeTerm() {
  const t = { options: { disableStdin: false }, focused: false, written: [], listeners: [] };
  t.onData = (f) => { t.listeners.push(f); return { dispose() {} }; };
  t.type = (d) => { if (!t.options.disableStdin) for (const f of t.listeners) f(d); };   // xterm fires onData only while stdin is enabled
  t.write = (s) => t.written.push(s);
  t.focus = () => { t.focused = true; };
  t.blur = () => { t.focused = false; };
  return t;
}
function fakeSockets() {
  const all = [];
  const connect = () => {
    const s = { readyState: 0, sent: [], closed: false };
    s.send = (x) => { if (s.readyState !== 1) throw new Error("sent into a socket that isn't open"); s.sent.push(x); };
    s.close = () => { s.closed = true; };
    s.open = () => { s.readyState = 1; s.onopen?.(); };
    s.drop = (code = 1006, reason = "") => { s.readyState = 3; s.onclose?.({ code, reason }); };
    s.fail = () => { s.readyState = 3; s.onerror?.({}); s.onclose?.({ code: 1006, reason: "" }); };
    all.push(s); return s;
  };
  return { all, connect };
}

test("typing: input waits for the socket to open, goes out while it's open, and is refused the moment it closes (nothing kept or sent late)", () => {
  const term = fakeTerm(), { all, connect } = fakeSockets(), states = [];
  termConnection({ connect, term, typing: true, onState: (s, i) => states.push([s, i?.everOpened ?? null]) });
  assert.equal(all.length, 1);
  assert.equal(term.options.disableStdin, true, "no input before the socket opens");
  term.type("x");
  all[0].open();
  assert.equal(term.options.disableStdin, false); assert.equal(term.focused, true);
  term.type("ab"); term.type("\r");
  assert.deepEqual(all[0].sent.map((x) => JSON.parse(x)), [{ type: "text", text: "ab" }, { type: "keys", keys: ["Enter"] }], "only what was typed while open");
  all[0].drop(4001, "Sign-in expired");
  assert.equal(term.options.disableStdin, true, "a closed socket refuses input"); assert.equal(term.focused, false, "and drops focus");
  term.type("sk-ant-oat01-SECRET-CODE");
  assert.equal(all[0].sent.length, 2, "nothing sent into the dead socket");
  assert.deepEqual(states.at(-1), ["down", true]);
  assert.deepEqual(states.map((s) => s[0]), ["connecting", "open", "down"]);
});

test("Reconnect opens a NEW socket; what was typed while down never reaches it; a socket that never opened, and an error, are 'down' too", () => {
  const term = fakeTerm(), { all, connect } = fakeSockets(), states = [];
  const c = termConnection({ connect, term, typing: true, onState: (s, i) => states.push([s, i]) });
  all[0].open(); all[0].drop(1006);
  term.type("typed while down");
  c.reconnect();
  assert.equal(all.length, 2, "a new socket");
  assert.equal(term.options.disableStdin, true, "still no input until the new one opens");
  all[1].open(); term.type("y");
  assert.deepEqual(all[1].sent.map((x) => JSON.parse(x)), [{ type: "keys", keys: ["y"] }], "nothing from while it was down");
  // The new socket's old twin can't move the state any more.
  all[0].onclose?.({ code: 1006, reason: "" });
  assert.equal(c.state, "open");
  // Never opened (refused at the door, or the network): down, with everOpened false for that attempt.
  all[1].drop(1006); c.reconnect(); all[2].fail();
  assert.equal(c.state, "down"); assert.equal(states.at(-1)[1].everOpened, false);
  assert.equal(term.options.disableStdin, true);
  // A close before the first output: down, and nothing was ever written.
  const t2 = fakeTerm(), s2 = fakeSockets(), c2 = termConnection({ connect: s2.connect, term: t2, typing: true, onState: () => {} });
  s2.all[0].drop(1011, "Core closed");
  assert.equal(c2.state, "down"); assert.deepEqual(t2.written, []); assert.equal(t2.options.disableStdin, true);
});

test("watching: no input path at all; output is written while open; a close still says it's down", () => {
  const term = fakeTerm(), { all, connect } = fakeSockets(), states = [];
  termConnection({ connect, term, typing: false, onState: (s) => states.push(s) });
  assert.equal(term.listeners.length, 0, "no onData in Watch");
  all[0].open(); all[0].onmessage?.({ data: "hello" }); all[0].onmessage?.({ data: new ArrayBuffer(2) });
  assert.deepEqual(term.written, ["hello"]);
  all[0].drop(1006);
  assert.equal(states.at(-1), "down");
  assert.equal(term.options.disableStdin, false, "Watch never had input to switch off");
});

test("the agents page uses it: no keystroke sent on readyState alone, the overlay over the terminal, Reconnect, the agreed words", () => {
  const page = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(page, /termConnection\(/);
  assert.doesNotMatch(page, /if \(ws\.readyState === 1\) ws\.send/, "the silent drop is gone");
  assert.match(page, /id="tdown"/); assert.match(page, /TERM_DOWN\./);
  assert.equal(frameFor("\r").keys[0], "Enter");
});
