// After the agent terminal's
// socket closed, Studio's terminal kept taking keystrokes and pastes and silently dropped them, so a Hosted buyer's first action, pasting a
// sign-in code into the lead's terminal, did nothing. Now no input is ever accepted into a socket that isn't open: input is disabled the
// moment it isn't (never opened, closed, errored), the view says it's disconnected, and Reconnect opens a new one. Nothing typed while it
// was down is kept or sent later (a sign-in code must never arrive late). What's typed while a socket is still connecting (choosing Type
// reconnects) is kept in order and sent the moment it opens, so a line started as the terminal appears isn't cut short.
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

test("typing: what's typed while connecting goes out first when it opens, then typing goes straight out; the moment it closes input is refused (nothing kept or sent late)", () => {
  const term = fakeTerm(), { all, connect } = fakeSockets(), states = [];
  termConnection({ connect, term, typing: true, onState: (s, i) => states.push([s, i?.everOpened ?? null]) });
  assert.equal(all.length, 1);
  assert.equal(term.options.disableStdin, false, "typing is taken while it connects"); assert.equal(term.focused, true);
  term.type("Re"); term.type("ply");
  assert.deepEqual(all[0].sent, [], "nothing into a socket that isn't open");
  all[0].open();
  assert.deepEqual(all[0].sent.map((x) => JSON.parse(x)), [{ type: "text", text: "Reply" }], "kept keys first, in order: a run of typing is one frame");
  term.type("ab"); term.type("\r");
  assert.deepEqual(all[0].sent.map((x) => JSON.parse(x)).slice(1), [{ type: "text", text: "ab" }, { type: "keys", keys: ["Enter"] }], "then typing goes straight out");
  all[0].drop(4001, "Sign-in expired");
  assert.equal(term.options.disableStdin, true, "a closed socket refuses input"); assert.equal(term.focused, false, "and drops focus");
  term.type("sk-ant-oat01-SECRET-CODE");
  assert.equal(all[0].sent.length, 3, "nothing sent into the dead socket");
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
  term.type("x");   // typed while the new one connects: kept for it
  all[1].open(); term.type("y");
  assert.deepEqual(all[1].sent.map((x) => JSON.parse(x)), [{ type: "keys", keys: ["x"] }, { type: "keys", keys: ["y"] }], "nothing from while it was down");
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

test("what was kept while connecting is dropped, and counted, if that socket never opens; it never reaches the next one", () => {
  const term = fakeTerm(), { all, connect } = fakeSockets(), states = [];
  const c = termConnection({ connect, term, typing: true, onState: (s, i) => states.push([s, i]) });
  term.type("sk-ant-oat01-CODE");
  all[0].fail();
  assert.equal(states.at(-1)[0], "down"); assert.equal(states.at(-1)[1].dropped, "sk-ant-oat01-CODE".length, "the page can say it wasn't sent");
  assert.equal(term.options.disableStdin, true);
  c.reconnect(); all[1].open();
  assert.deepEqual(all[1].sent, [], "the dropped keys never reach the new socket");
  // A bounded amount: a line or a pasted code, not a session's worth. More than that, and none of this attempt's typing goes (part of a
  // line is never submitted): typed, a paste too big, then Enter sends nothing, and the open says what was dropped.
  const t2 = fakeTerm(), s2 = fakeSockets(), st2 = [];
  termConnection({ connect: s2.connect, term: t2, typing: true, onState: (s, i) => st2.push([s, i]) });
  t2.type("ls -la "); t2.type("a".repeat(5000)); t2.type("\r"); t2.type("b");
  s2.all[0].open();
  assert.deepEqual(s2.all[0].sent, [], "nothing of it, not the start of the line and not its Enter");
  assert.equal(st2.at(-1)[0], "open"); assert.ok(st2.at(-1)[1]?.dropped > 0, "the page can say it wasn't sent");
  t2.type("x");
  assert.deepEqual(s2.all[0].sent.map((x) => JSON.parse(x)), [{ type: "keys", keys: ["x"] }], "typing after the open goes as usual (a typed character as a key)");
});

test("the terminal's own Device Attributes replies (ESC[?1;2c) are never sent as typing, alone or inside other input", () => {
  const term = fakeTerm(), { all, connect } = fakeSockets();
  termConnection({ connect, term, typing: true, onState: () => {} });
  term.type("\x1b[?1;2c");   // kept nothing while connecting
  all[0].open();
  term.type("\x1b[?1;2c"); term.type("\x1b[>0;276;0c");
  term.type("ok\x1b[?1;2c");
  assert.deepEqual(all[0].sent.map((x) => JSON.parse(x)), [{ type: "text", text: "ok" }]);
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

test("CodeRabbit on #5770: what's typed while connecting stays within Core's 32 frames before attach; a refused flush says it was lost", () => {
  // 33 one-character events: one frame of 33 keys (a typed character goes as a key), never 33 frames (Core closes past 32 with 1009).
  const t = fakeTerm(), s = fakeSockets(), st = [];
  termConnection({ connect: s.connect, term: t, typing: true, onState: (x, i) => st.push([x, i]) });
  for (let i = 0; i < 33; i++) t.type("a");
  s.all[0].open();
  assert.deepEqual(s.all[0].sent.map((x) => JSON.parse(x)), [{ type: "keys", keys: Array(33).fill("a") }]);
  // Keys stay their own frames, so 32 of them are kept, and a 33rd frame drops the attempt's typing, counted (never part of a line).
  const t2 = fakeTerm(), s2 = fakeSockets(), st2 = [];
  termConnection({ connect: s2.connect, term: t2, typing: true, onState: (x, i) => st2.push([x, i]) });
  for (let i = 0; i < 16; i++) { t2.type("x"); t2.type("\x1b[A"); }
  t2.type("\x1b[A");
  s2.all[0].open();
  assert.deepEqual(s2.all[0].sent, [], "more frames than Core keeps: none of it goes");
  assert.ok(st2.at(-1)[1]?.dropped > 0, "and the page says so");
  // Core refused a flush anyway (1009): what was flushed is reported as dropped, not lost without a word.
  const t3 = fakeTerm(), s3 = fakeSockets(), st3 = [];
  termConnection({ connect: s3.connect, term: t3, typing: true, onState: (x, i) => st3.push([x, i]) });
  t3.type("hello");
  s3.all[0].open(); s3.all[0].drop(1009, "terminal input before ready exceeded buffer limit");
  assert.equal(st3.at(-1)[0], "down"); assert.equal(st3.at(-1)[1].dropped, 5);
});

test("CodeRabbit on #5770, second round: a 1011 before any output, after typing went at open, says it may not have arrived; after output it says nothing of it", () => {
  const t = fakeTerm(), s = fakeSockets(), st = [];
  termConnection({ connect: s.connect, term: t, typing: true, onState: (x, i) => st.push([x, i]) });
  t.type("hello");
  s.all[0].open(); s.all[0].drop(1011, "terminal attach failed");
  assert.equal(st.at(-1)[0], "down"); assert.equal(st.at(-1)[1].unsure, 5, "it may not have arrived"); assert.equal(st.at(-1)[1].dropped, undefined, "never claimed lost");
  // The pane's output came first: it was attached, and the close says nothing about what was typed.
  const t2 = fakeTerm(), s2 = fakeSockets(), st2 = [];
  termConnection({ connect: s2.connect, term: t2, typing: true, onState: (x, i) => st2.push([x, i]) });
  t2.type("hello");
  s2.all[0].open(); s2.all[0].onmessage({ data: "screen" }); s2.all[0].drop(1011, "terminal broker unavailable");
  assert.equal(st2.at(-1)[1].unsure, undefined);
  // Nothing typed while it connected: nothing to say.
  const s3 = fakeSockets(), st3 = [];
  termConnection({ connect: s3.connect, term: fakeTerm(), typing: true, onState: (x, i) => st3.push([x, i]) });
  s3.all[0].open(); s3.all[0].drop(1011, "terminal attach failed");
  assert.equal(st3.at(-1)[1].unsure, undefined);
  const page = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(page, /info\?\.dropped \? ` \$\{TERM_DOWN\.unsent\}` : info\?\.unsure \? ` \$\{TERM_DOWN\.unsure\}` : ""/, "the page says which");
});

test("characters typed one key at a time while it connects are kept as one frame, so a line doesn't run past Core's frame limit", () => {
  const term = fakeTerm(), { all, connect } = fakeSockets();
  termConnection({ connect, term, typing: true, onState: () => {} });
  for (const ch of "a line typed key by key, longer than thirty-two keys") term.type(ch);
  term.type("\r");
  all[0].open();
  const sent = all[0].sent.map((x) => JSON.parse(x));
  assert.deepEqual(sent, [{ type: "keys", keys: [..."a line typed key by key, longer than thirty-two keys"] }, { type: "keys", keys: ["Enter"] }]);
});
