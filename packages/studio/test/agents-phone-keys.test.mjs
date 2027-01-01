// Fleet on a phone: an agent's terminal in Type has the keys a phone keyboard lacks (Esc, Tab, arrows, Ctrl-C, Enter, 1-4), each sent as
// the same frame a computer's key sends; a digit typed at a numbered menu goes as a key, not as a paste; a character iOS Safari types that
// xterm drops still goes; and the main Agents view has a search that works with the chips.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { toHtml, fakeEl } from "./browser/tpl-string.mjs";
import { frameFor, termConnection } from "../web/places/agents/term-socket.mjs";
import { KEY_ROW, KWORDS, keyRowTpl, wireKeyRow, typedFallback, keyboardGap, keyboardBelow, KEYBOARD_PX, followKeyboard, keyboardFit, fitToKeyboard, TOUCH_MEDIA, KB_TINY_PX } from "../web/places/agents/term-keys.mjs";
import { terminal } from "../web/places/agents/index.mjs";
import { buildModel, LWORDS, findRows, matcher, search } from "../web/places/agents/locations.mjs";
import { agentsMain, shownRows, mainFindTpl, VWORDS, _setMainQuery } from "../web/places/agents/views.mjs";
import { forgetMachines } from "../web/places/agents/machines.mjs";

// ---- the digit at a numbered menu ------------------------------------------------------------------------------------------------------
test("a lone digit goes as a key (Core pastes text, and a menu ignores a paste); a pasted number and letters stay text", () => {
  for (const d of "0123456789") assert.deepEqual(frameFor(d), { type: "keys", keys: [d] }, `digit ${d}`);
  assert.deepEqual(frameFor("42"), { type: "text", text: "42" }, "a pasted number is still a paste");
  for (const c of ["y", "A", " ", ";", "-", "é", "\u{1F600}"]) assert.deepEqual(frameFor(c), { type: "keys", keys: [c] }, `a typed ${JSON.stringify(c)} is a key`);
  assert.deepEqual(frameFor("yes"), { type: "text", text: "yes" }, "a word a phone's keyboard hands on at once is text");
  // Ctrl, Alt (Option) and Shift go by tmux's names, never as a paste of escape bytes.
  const keys = (d) => frameFor(d).keys?.[0] ?? `text:${JSON.stringify(frameFor(d).text)}`;
  assert.deepEqual(["\x01", "\x05", "\x0b", "\x15", "\x17", "\x12", "\x00", "\x1f"].map(keys), ["C-a", "C-e", "C-k", "C-u", "C-w", "C-r", "C-Space", "C-_"]);
  assert.deepEqual(["\x1b[1;3D", "\x1b[1;3C", "\x1b[1;5D", "\x1b[1;5C", "\x1b[1;2A", "\x1b[1;6H", "\x1b[3;5~", "\x1b[5;2~"].map(keys),
    ["M-b", "M-f", "C-Left", "C-Right", "S-Up", "C-S-Home", "C-DC", "S-PPage"], "modified arrows: Option jumps a word, Ctrl and Shift by name");
  assert.deepEqual(["\x1b\x7f", "\x1bb", "\x1b.", "\x1b;"].map(keys), ["M-BSpace", "M-b", "M-.", "M-;"], "Option-Backspace and Alt with a character");
  assert.deepEqual(["\x1b[200~", "\x1b[1;9D", "ab\x01"].map(keys), ['text:"\\u001b[200~"', 'text:"\\u001b[1;9D"', 'text:"ab\\u0001"'], "anything else stays text");
  assert.deepEqual(frameFor("1\r"), { type: "text", text: "1\r" });
  assert.deepEqual(frameFor("\x1b"), { type: "keys", keys: ["Escape"] }, "the named keys are as before");
});

// ---- the key row -------------------------------------------------------------------------------------------------------------------------
test("the key row: Esc, Tab, the four arrows, Ctrl-C, Enter and 1-4, each as the frame a computer's key sends", () => {
  const frames = Object.fromEntries(KEY_ROW.map((k) => [k.key, frameFor(k.data)]));
  assert.deepEqual(KEY_ROW.map((k) => k.label), ["Esc", "Tab", "↑", "↓", "←", "→", "Ctrl-C", "Enter", "1", "2", "3", "4"]);
  assert.deepEqual(frames, {
    esc: { type: "keys", keys: ["Escape"] }, tab: { type: "keys", keys: ["Tab"] },
    up: { type: "keys", keys: ["Up"] }, down: { type: "keys", keys: ["Down"] }, left: { type: "keys", keys: ["Left"] }, right: { type: "keys", keys: ["Right"] },
    "ctrl-c": { type: "keys", keys: ["C-c"] }, enter: { type: "keys", keys: ["Enter"] },
    1: { type: "keys", keys: ["1"] }, 2: { type: "keys", keys: ["2"] }, 3: { type: "keys", keys: ["3"] }, 4: { type: "keys", keys: ["4"] },
  });
});

test("the key row is a labelled toolbar of buttons, each with a name a screen reader says", () => {
  const h = toHtml(keyRowTpl());
  assert.match(h, new RegExp(`^<div class="v2a-keys" role="toolbar" aria-label="${KWORDS.row}" data-term-keys>`));
  assert.equal((h.match(/<button class="or-btn small v2a-key" type="button"/g) ?? []).length, 12);
  for (const [key, name, label] of [["esc", "Escape", "Esc"], ["up", "Up arrow", "↑"], ["ctrl-c", "Control C", "Ctrl-C"], ["3", "3", "3"]])
    assert.ok(h.includes(`data-term-key="${key}" aria-label="${name}">${label}</button>`), key);
});

/** A stand-in for the row: its listeners, and buttons that know their key and whether they're disabled. */
function fakeRow() {
  const on = {};
  const button = (key, disabled = false) => ({ dataset: { termKey: key }, disabled, closest() { return this; } });
  const ev = (target) => ({ target, prevented: false, preventDefault() { this.prevented = true; } });
  return { on, button, ev, addEventListener: (type, fn) => { (on[type] ??= []).push(fn); }, fire(type, e) { for (const fn of on[type] ?? []) fn(e); return e; } };
}

test("a key sends on pointerdown and keeps the focus (default stopped); its click isn't a second press; a keyboard's click sends", () => {
  const row = fakeRow(), sent = []; let t = 1000;
  wireKeyRow(row, (d) => sent.push(d));
  const down = row.fire("pointerdown", row.ev(row.button("up")));
  assert.equal(down.prevented, true, "the terminal keeps the focus and the phone keyboard stays up");
  assert.equal(row.fire("mousedown", row.ev(row.button("up"))).prevented, true, "the mouse event a press brings doesn't move the focus either");
  t += 120; row.fire("click", row.ev(row.button("up")));
  assert.deepEqual(sent, ["\x1b[A"], "one press, one key");
  t += 5000; row.fire("click", row.ev(row.button("enter")));
  assert.deepEqual(sent, ["\x1b[A", "\r"], "Tab to it and press Enter (or a screen reader's activation): it sends");
  row.fire("pointerdown", row.ev(row.button("esc", true)));
  assert.deepEqual(sent, ["\x1b[A", "\r"], "a disabled key (the terminal is down) sends nothing");
  row.fire("pointerdown", row.ev({ closest: () => null }));
  assert.equal(sent.length, 2, "a press between the keys is nothing");
});

test("a press held over a second still sends once (the guard is the press, not a timer); a cancelled press leaves no click to swallow", () => {
  const row = fakeRow(), sent = [];
  wireKeyRow(row, (d) => sent.push(d));
  row.fire("pointerdown", row.ev(row.button("enter")));
  row.fire("click", row.ev(row.button("enter")));   // its click, however late
  assert.deepEqual(sent, ["\r"], "a held press is one key");
  row.fire("pointerdown", row.ev(row.button("up")));
  row.fire("pointercancel", {});                     // a scroll took the press
  row.fire("click", row.ev(row.button("enter")));    // a later keyboard activation
  assert.deepEqual(sent, ["\r", "\x1b[A", "\r"], "after a cancel, the next click is its own press");
});

test("the row rides on the phone keyboard: marked while it covers the screen, with its height", () => {
  assert.equal(keyboardGap({ innerHeight: 844, vv: { height: 508, offsetTop: 0 } }), 336);
  assert.equal(keyboardGap({ innerHeight: 844, vv: { height: 844, offsetTop: 0 } }), 0);
  assert.equal(keyboardGap({ innerHeight: 844, vv: null }), 0);
  const attrs = new Map(), style = new Map(), vvOn = {};
  const row = { toggleAttribute: (n, on) => (on ? attrs.set(n, "") : attrs.delete(n)), style: { setProperty: (k, v) => style.set(k, v) } };
  const vv = { height: 844, offsetTop: 0, addEventListener: (t, fn) => { vvOn[t] = fn; } };
  followKeyboard(row, undefined, { innerHeight: 844, visualViewport: vv });
  assert.equal(attrs.has("data-kb"), false, "no keyboard: in its place under the terminal");
  vv.height = 844 - KEYBOARD_PX - 256; vvOn.resize();
  assert.equal(attrs.has("data-kb"), true); assert.equal(style.get("--v2a-kb"), `${KEYBOARD_PX + 256}px`);
  vv.height = 844; vvOn.resize(); assert.equal(attrs.has("data-kb"), false, "the keyboard went down");
});

// ---- the terminal above the phone keyboard -------------------------------------------------------------------------------------------
test("with the keyboard up in Type on a phone, the terminal takes the part of the screen still in view; otherwise it stays in the page", () => {
  const up = { height: 508, offsetTop: 0 }, phone = { innerHeight: 844, vv: up, typing: true, touch: true };
  assert.deepEqual(keyboardFit(phone), { top: 0, height: 508 }, "844 tall, a 336 px keyboard: the top 508 px");
  assert.deepEqual(keyboardFit({ ...phone, vv: { height: 420.4, offsetTop: 87.6 } }), { top: 88, height: 420 }, "iOS scrolled the page for the input: the visible part, wherever it is");
  assert.equal(keyboardFit({ ...phone, typing: false }), null, "Watch: never");
  assert.deepEqual(keyboardFit({ ...phone, touch: false }), { top: 0, height: 508 }, "the keyboard is the signal, not a touch media query (an iOS Simulator driven by a mouse reports a fine pointer)");
  assert.equal(keyboardFit({ ...phone, innerHeight: 508 }), null, "a computer's window made short: innerHeight moves with the viewport, so no gap, never moved");
  assert.equal(keyboardFit({ ...phone, vv: { height: 844, offsetTop: 0 } }), null, "no keyboard");
  assert.equal(keyboardFit({ ...phone, vv: { height: 422, offsetTop: 0, scale: 2 } }), null, "a pinch-zoom (scale 2) shrinks the viewport too, but it is no keyboard");
  assert.equal(keyboardGap({ innerHeight: 844, vv: { height: 422, offsetTop: 0, scale: 2 } }), 0, "and the key row isn't raised for it");
  assert.deepEqual(keyboardFit({ ...phone, vv: { height: 508, offsetTop: 0, scale: 1 } }), { top: 0, height: 508 }, "the keyboard keeps scale 1");
  assert.equal(keyboardFit({ ...phone, vv: { height: 844 - KEYBOARD_PX + 1, offsetTop: 0 } }), null, "less than a keyboard (the address bar moving)");
  assert.equal(keyboardFit({ ...phone, vv: null }), null, "no visual viewport");
});

/** A terminal frame, a visual viewport whose events the test fires, and the settle timer the test runs. */
function phoneKb({ typing = true, touch = true } = {}) {
  const attrs = new Set(), style = new Map(), on = {}, timers = [], heard = [];
  const frame = { toggleAttribute: (n, v) => (v ? attrs.add(n) : attrs.delete(n)), style: { setProperty: (k, v) => style.set(k, v), removeProperty: (k) => style.delete(k) } };
  const vv = { height: 844, offsetTop: 0, addEventListener: (t, fn) => { (on[t] ??= []).push(fn); } };
  const win = { innerHeight: 844, visualViewport: vv, matchMedia: (q) => ({ matches: q === TOUCH_MEDIA && touch }) };
  const ac = new AbortController();
  fitToKeyboard(frame, { typing, signal: ac.signal, win, onChange: (u) => heard.push(u), later: (fn) => { const t = { fn, live: true }; timers.push(t); return () => { t.live = false; }; } });
  const fire = (type, h, top = 0) => { vv.height = h; vv.offsetTop = top; for (const fn of on[type] ?? []) fn(); };
  const settle = () => { const due = timers.splice(0); for (const t of due) if (t.live) t.fn(); return due.filter((t) => t.live).length; };
  return { attrs, style, on, heard, fire, settle, ac };
}

test("the keyboard comes up: after it settles the frame is pinned to the visible part; it goes down: the frame is back as it was", () => {
  const k = phoneKb();
  assert.equal(k.attrs.has("data-kbfit"), false, "no keyboard: in the page");
  k.fire("resize", 700); k.fire("resize", 560); k.fire("resize", 508);   // the keyboard slides in over several events
  assert.equal(k.attrs.has("data-kbfit"), false, "nothing moves while it's still sliding");
  assert.equal(k.settle(), 1, "the events made one move, after the last");
  assert.equal(k.attrs.has("data-kbfit"), true);
  assert.equal(k.style.get("--v2a-kbtop"), "0px"); assert.equal(k.style.get("--v2a-kbh"), "508px");
  assert.deepEqual(k.heard, [true], "told once that it came up (the view goes to the newest lines)");
  k.fire("scroll", 508, 120); k.settle();
  assert.equal(k.style.get("--v2a-kbtop"), "120px", "the page panned under the keyboard: it follows");
  k.fire("resize", 844, 0); k.settle();
  assert.equal(k.attrs.has("data-kbfit"), false, "the keyboard went down");
  assert.equal(k.style.has("--v2a-kbtop") || k.style.has("--v2a-kbh"), false, "and nothing of the fit is left on the frame");
  assert.deepEqual(k.heard, [true, false]);
});

test("a change of a few pixels while the keyboard is up doesn't move the terminal (no refit storm)", () => {
  const k = phoneKb(); let writes = 0;
  k.fire("resize", 508); k.settle();
  const set = k.style.set.bind(k.style); k.style.set = (a, b) => { writes++; return set(a, b); };
  k.fire("resize", 508 - (KB_TINY_PX - 1)); k.settle(); k.fire("scroll", 508, KB_TINY_PX - 1); k.settle();
  assert.equal(writes, 0, "under KB_TINY_PX: left as it is");
  assert.equal(k.style.get("--v2a-kbh"), "508px");
  k.fire("resize", 508 - 44); k.settle();   // the suggestion bar came up: a real change
  assert.equal(k.style.get("--v2a-kbh"), "464px");
  assert.deepEqual(k.heard, [true], "still up: no second 'came up'");
});

test("in Watch the terminal never leaves the page; a closed tab leaves nothing pending", () => {
  const watch = phoneKb({ typing: false });
  assert.equal(watch.on.resize, undefined, "Watch: not even listening");
  const k = phoneKb();
  k.fire("resize", 508); k.ac.abort();
  assert.equal(k.settle(), 0, "the pending move was let go with the tab");
  assert.equal(k.attrs.has("data-kbfit"), false);
});

test("a phone on its side with the keyboard up: the bar and the footer step aside, so the terminal keeps the room (it had one row or none)", () => {
  const css = readFileSync(new URL("../web/shell/studio.css", import.meta.url), "utf8");
  // A landscape phone leaves ~175-190 px above the keyboard: frame padding, the bar (36), the footer (32-44), the keys (34) and the composer
  // (40) left the terminal 28 px on an iPhone 16 and 1 px on an SE, walked in Chrome with a phone keyboard's height.
  const short = css.match(/@media \(max-height: (\d+)px\)\{ \.v2a-term\[data-kbfit\] :is\(\.v2a-termbar,\.in\)\{display:none\} \}/);
  assert.ok(short, "while the keyboard is up on a short screen, the bar and the footer are hidden");
  assert.ok(Number(short[1]) >= 430 && Number(short[1]) < 568, "every phone on its side, never one upright (an SE stands 568-667 tall)");
  assert.doesNotMatch(short[0], /v2a-keys|v2a-compose|#tv/, "the terminal, the keys and the composer stay");
  // While the terminal's own input has the focus, the composer steps aside as well; with the focus in the composer, it stays.
  const typingHere = css.match(/@media \(max-height: (\d+)px\)\{ \.v2a-term\[data-kbfit\]:has\(#tv:focus-within\) :is\(\.v2a-compose,#tcsaid\)\{display:none\} \}/);
  assert.ok(typingHere, "the composer steps aside only while the terminal has the focus");
  assert.equal(typingHere[1], short[1], "on the same short screens");
});

// ---- the connection's one door -----------------------------------------------------------------------------------------------------------
function fakeTerm() {
  let handler = null;
  return { options: {}, focus() {}, blur() {}, write() {}, onData: (fn) => { handler = fn; }, type: (d) => handler?.(d) };
}
function fakeSocket() {
  const s = { sent: [], readyState: 0, send: (d) => s.sent.push(JSON.parse(d)), close() { s.readyState = 3; } };
  return s;
}

test("the key row and a dropped character go through the terminal's door: only in Type and while open, as xterm's own keys go", () => {
  const term = fakeTerm(), ws = fakeSocket();
  const conn = termConnection({ connect: () => ws, term, typing: true, onState: () => {} });
  conn.input("\x1b"); assert.deepEqual(ws.sent, [], "nothing goes before the socket opens");
  ws.readyState = 1; ws.onopen();
  conn.input("\x1b"); conn.input("2"); term.type("\x1b[B");
  assert.deepEqual(ws.sent, [{ type: "keys", keys: ["Escape"] }, { type: "keys", keys: ["2"] }, { type: "keys", keys: ["Down"] }]);
  assert.equal(conn.typed, 1, "typed counts what xterm handed on, not the key row");
  ws.onclose({ code: 1006, reason: "" }); conn.input("\r");
  assert.equal(ws.sent.length, 3, "nothing goes once it's down, and nothing is kept for later");
  const watch = fakeSocket(), wconn = termConnection({ connect: () => watch, term: fakeTerm(), typing: false, onState: () => {} });
  watch.readyState = 1; watch.onopen(); wconn.input("\r");
  assert.deepEqual(watch.sent, [], "Watch sends nothing, whatever asks");
});

// ---- the character iOS Safari types that xterm drops ---------------------------------------------------------------------------------
/** A terminal's box with xterm's input inside it: listeners by phase; xterm's own handling runs at the target, between them. */
function fakeBox() {
  const textarea = { id: "xterm-helper-textarea" }, cap = {}, bub = {};
  let xtermAt = {};
  const later = [];
  return {
    textarea, later, xterm: (type, fn) => { xtermAt[type] = fn; },
    addEventListener: (type, fn, o) => { ((o?.capture ? cap : bub)[type] ??= []).push(fn); },
    fire(type, e = {}) { const ev = { target: textarea, ...e }; for (const fn of cap[type] ?? []) fn(ev); xtermAt[type]?.(ev); for (const fn of bub[type] ?? []) fn(ev); },
    run() { while (later.length) later.shift()(); },
  };
}

test("iOS Safari's order (keyCode 229, the input a task later): xterm sends nothing, so the character is sent once", () => {
  const box = fakeBox(), sent = []; let count = 0;
  typedFallback({ root: box, textarea: box.textarea, count: () => count, send: (d) => sent.push(d), later: (fn) => box.later.push(fn) });
  box.fire("keydown", { keyCode: 229 }); box.run();   // xterm's own 0 ms look finds nothing yet
  box.fire("input", { inputType: "insertText", data: "1" }); box.fire("keyup");
  box.run();
  assert.deepEqual(sent, ["1"]);
});

test("where xterm takes the key itself (a computer, Android's order, no keydown at all), nothing is sent twice", () => {
  const box = fakeBox(), sent = []; let count = 0;
  typedFallback({ root: box, textarea: box.textarea, count: () => count, send: (d) => sent.push(d), later: (fn) => box.later.push(fn) });
  // A computer: xterm sends on the keydown and stops the input.
  box.xterm("keydown", () => { count++; }); box.fire("keydown", { keyCode: 49 }); box.fire("keyup"); box.run();
  // Android: keydown 229 sets xterm's 0 ms look, the input lands before it runs, and xterm's look sends it first.
  box.xterm("keydown", () => { box.later.push(() => { count++; }); });
  box.fire("keydown", { keyCode: 229 }); box.fire("input", { inputType: "insertText", data: "2" }); box.run(); box.fire("keyup");
  // No keydown: xterm's own input handler sends it.
  box.xterm("input", () => { count++; }); box.fire("input", { inputType: "insertText", data: "3" }); box.run();
  assert.deepEqual(sent, [], "xterm sent each one");
  assert.equal(count, 3);
});

test("composition, pastes and autocorrect are xterm's own; the fallback leaves them", () => {
  const box = fakeBox(), sent = [];
  typedFallback({ root: box, textarea: box.textarea, count: () => 0, send: (d) => sent.push(d), later: (fn) => box.later.push(fn) });
  for (const e of [{ inputType: "insertCompositionText", data: "に" }, { inputType: "insertText", data: "x", isComposing: true }, { inputType: "insertFromPaste", data: "abc" },
    { inputType: "insertReplacementText", data: "the" }, { inputType: "deleteContentBackward", data: null }]) { box.fire("keydown"); box.fire("input", e); box.run(); box.fire("keyup"); }
  assert.deepEqual(sent, []);
});

// ---- the key row is Type's only ----------------------------------------------------------------------------------------------------------
async function drawTerminal(mode) {
  const el = fakeEl({ querySelector: () => null, querySelectorAll: () => [] }), ac = new AbortController();
  // The terminal's own script never loads in node: the tab is drawn, then waits for it (and is let go).
  globalThis.document ??= /** @type {any} */ ({ createElement: () => ({}), head: { append() {} }, addEventListener() {}, hidden: false });
  const ctx = { store: { get: (k, d) => (k === "termMode" ? mode : d), set() {} }, go() {},
    api: async () => ({ watch: true, type: true, ws: "/api/studio/agents/lead%40team/terminal/ws", text: "", geometry: { cols: 80, rows: 24 } }) };
  terminal(el, { id: "lead@team", name: "lead", state: "running" }, ctx, ac.signal).catch(() => {});
  await new Promise((r) => setTimeout(r, 20)); ac.abort();
  return el.innerHTML;
}

test("the key row is drawn in Type only, never in Watch", async () => {
  const type = await drawTerminal("type"), watch = await drawTerminal("watch");
  assert.match(type, /data-wm="type" aria-pressed="true"/); assert.match(type, /data-term-keys/);
  assert.match(watch, /data-wm="watch" aria-pressed="true"/); assert.doesNotMatch(watch, /data-term-keys|v2a-key/);
});

// ---- Agents search on a phone ------------------------------------------------------------------------------------------------------------
const agent = (name, rig, extra = {}) => ({ id: `${name}@${rig}`, name, rig, pod: "dev", app: "codex", state: "running", capabilities: { conversation: true, terminal: true }, about: {}, ...extra });
const ROSTER = [agent("ferry.lead", "voyage", { about: { activity: "working" } }), agent("ferry.check", "voyage"), agent("web-builder", "desk", { about: { activity: "working" } }), agent("scout", "research")];
const model = () => buildModel({ hereName: "harbor-box", hereSub: LWORDS.hosted, agents: ROSTER, net: null, list: null });

test("the search uses the sidebar's own matching (name or id, any case) and works with the chips", () => {
  const all = model().rows, names = (rows) => rows.map((r) => r.name).sort();
  assert.deepEqual(names(findRows(all, "FER")), ["ferry.check", "ferry.lead"]);
  assert.deepEqual(names(findRows(all, "  voyage ")), ["ferry.check", "ferry.lead"], "the id holds the rig");
  assert.equal(findRows(all, "").length, all.length, "nothing typed: everyone");
  const both = shownRows(all, "fer", "working");
  assert.deepEqual(names(both.found), ["ferry.check", "ferry.lead"], "the chips count what the search finds");
  assert.deepEqual(names(both.rows), ["ferry.lead"], "search AND chip");
  assert.deepEqual(names(shownRows(all, "", "working").rows), ["ferry.lead", "web-builder"], "a chip alone, as before");
  // One matcher: the tree's search finds the same seats.
  const seats = search(model(), "fer").filter((f) => f.type === "seat").map((f) => f.row.name).sort();
  assert.deepEqual(seats, names(findRows(all, "fer")));
  assert.equal(matcher("   "), null);
});

test("the search field is the kit's, on a phone only, said for a screen reader, with no autocorrect", () => {
  const h = toHtml(mainFindTpl("fer", () => {}));
  assert.match(h, /^<label class="or-search v2-mainfind v2-phone-only">/);
  assert.match(h, new RegExp(`<input type="search" data-main-find placeholder="${VWORDS.find}" aria-label="${VWORDS.find}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="search">`));
});

async function drawMain(q, filter = "all") {
  forgetMachines(); _setMainQuery(q);
  const store = new Map([["filter", filter]]);
  const ctx = { lead: "ferry.lead@voyage", workspace: "harbor-box", has: () => false, cloud: {}, live() {},
    href: (t) => (t.agent ? `/agents/${encodeURIComponent(t.agent)}` : "/"), store: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) },
    api: async (p) => p === "/api/studio/agents" ? { ok: true, agents: structuredClone(ROSTER) } : p === "/api/places/machines/" ? { machines: [] }
      : p === "/api/places/needs/items" ? { items: [] } : p.startsWith("/api/studio/agents/latest") ? { agents: [] } : {} };
  const el = fakeEl({}), ac = new AbortController();
  const p = agentsMain(el, { in: "", view: "cards", size: "" }, ctx, ac.signal);
  await new Promise((r) => setTimeout(r, 20)); ac.abort(); await p.catch(() => {});
  _setMainQuery("");
  return el.innerHTML;
}

test("All agents on a phone: the locations fold into one row, so the agents show first; a pinned agent keeps its row", async () => {
  const h = await drawMain("");
  assert.match(h, /<details class="or-disclosure v2-places v2-phone-only"><summary><span class="or-tree-label">Locations<\/span><span class="or-tree-count">\d+<\/span>/, "folded, with its count");
  assert.doesNotMatch(h, /data-key="all"|data-key="pinned"/, "the title says All agents, and only the lead is pinned (by default), which the Talk button already is");
  assert.ok(h.indexOf("v2-places") < h.indexOf("v2-chips") && h.indexOf("v2-chips") < h.indexOf("or-agent-card"), "the fold, the chips, then the cards");
  const { phoneTopTpl } = await import("../web/places/agents/views.mjs");
  const loc = { key: "here", name: "harbor-box", kind: "here", rows: [], sub: "" };
  const none = toHtml(phoneTopTpl([{ key: "all", count: 0 }, { key: "pinned", count: 0 }, { head: "Locations" }, { key: "add", label: "Add a location", href: "/agents/add-machine" }], { rows: [], locations: [loc] }, true, false, () => {}));
  assert.match(none, /<details [^>]*\bopen\b/, "no agents yet: the rows stand open, adding is the thing to do"); assert.match(none, /data-key="add"/);
  const pinned = toHtml(phoneTopTpl([{ key: "pinned", label: "Pinned", count: 2, href: "/agents?in=pinned" }, { head: "Locations" }], { rows: [{ needsMe: true, stuck: false }], locations: [loc] }, true, false, () => {}));
  assert.match(pinned, /data-key="pinned"[\s\S]*<details/, "pinned agents keep their own row, above the fold"); assert.match(pinned, /<summary>[\s\S]*or-dot waiting[\s\S]*<\/summary>/, "what needs you inside shows on the folded row");
  const css = readFileSync(new URL("../web/shell/studio.css", import.meta.url), "utf8");
  assert.match(css, /openrig-shell\[narrow\] \.v2-chips\{flex-wrap:nowrap;overflow-x:auto/, "the chips keep to one line"); assert.match(css, /openrig-shell\[narrow\] \.v2-chips > \.v2-chip-zero\{display:none\}/);
  assert.match(css, /\.v2-chips > \.or-chip\[aria-pressed="true"\]\{position:sticky;left:0;right:0/, "the picked chip stays in sight");
});

test("the main view: the search above the chips; typing narrows the cards and the chips' counts; nothing found says what was typed", async () => {
  const none = await drawMain("");
  assert.match(none, /data-main-find[\s\S]*v2-drill[\s\S]*v2-chips/, "the search, then the levels, then the chips");
  assert.match(none, /data-filter="all" aria-pressed="true">All <span class="or-chip-count">4<\/span>/);
  const fer = await drawMain("fer");
  assert.match(fer, /data-filter="all" aria-pressed="true">All <span class="or-chip-count">2<\/span>/, "the chips count what it finds");
  assert.match(fer, /ferry\.lead/); assert.match(fer, /ferry\.check/); assert.doesNotMatch(fer, /web-builder|scout/);
  assert.doesNotMatch(fer, /v2-drill/, "while it holds words, the levels give way to what it finds");
  const working = await drawMain("fer", "working");
  assert.match(working, /ferry\.lead/); assert.doesNotMatch(working, /ferry\.check/, "search AND chip");
  const nothing = await drawMain("zzz");
  assert.ok(nothing.includes(`<p class="v2-none" role="status" data-main-none>No agents match 'zzz'</p>`), "nothing found says what was typed");
  assert.equal(VWORDS.noneFound("zzz"), "No agents match 'zzz'");
});

test("a paste is never a key press: one pasted digit goes as text, while a typed one picks", async () => {
  const term = fakeTerm(), ws = fakeSocket();
  const conn = termConnection({ connect: () => ws, term, typing: true, onState: () => {} });
  ws.readyState = 1; ws.onopen();
  conn.pasted(); term.type("1");
  assert.deepEqual(ws.sent, [{ type: "text", text: "1" }], "a clipboard holding '1' doesn't choose option 1");
  await new Promise((r) => setTimeout(r, 5));
  term.type("1");
  assert.deepEqual(ws.sent.at(-1), { type: "keys", keys: ["1"] }, "after the paste, a typed digit is a key again");
  assert.equal(conn.typed, 2);
});

test("two overlapping touches on the key row: each swallows its own click, so neither key goes twice", () => {
  const row = fakeRow(), sent = [];
  wireKeyRow(row, (d) => sent.push(d));
  row.fire("pointerdown", row.ev(row.button("down"))); row.fire("pointerdown", row.ev(row.button("enter")));
  row.fire("click", row.ev(row.button("down"))); row.fire("click", row.ev(row.button("enter")));
  assert.deepEqual(sent, ["\x1b[B", "\r"], "two presses, two keys, never a third");
  row.fire("click", row.ev(row.button("tab")));
  assert.deepEqual(sent, ["\x1b[B", "\r", "\t"], "a keyboard's click afterwards still sends");
});

test("a phone on its side with the keyboard down: the terminal takes the screen in Watch as in Type (Watch had a 38-62 px sliver)", () => {
  const css = readFileSync(new URL("../web/shell/studio.css", import.meta.url), "utf8");
  const at = css.indexOf("@media (pointer: coarse) and (max-height: 520px){\n  :root .agentview.v2a .bigterm");
  assert.ok(at > 0, "the short-and-coarse block (a phone on its side)");
  const block = css.slice(at, css.indexOf("\n}\n", at));
  const full = block.match(/:root \.agentview\.v2a \.bigterm\.v2a-term:not\(\[data-kbfit\]\)([^{]*)\{position:fixed;inset:0/);
  assert.ok(full, "the terminal is fixed to the whole screen there");
  assert.doesNotMatch(full[1], /v2a-typing|v2a-watching/, "in Watch and in Type alike, not only while typing");
  assert.match(full[1], /:not\(\[data-unfull\]\)/, "until Done takes it out of full screen");
  assert.match(block, /\.v2a-term:not\(\[data-unfull\]\) :is\(\.v2a-live,\.herdr\)\{display:none\}/, "the path line and Open all terminals step aside in both");
  assert.doesNotMatch(block, /v2a-termbar\{display:none|\.in\{display:none/, "the bar, with Watch/Type, stays");
  assert.match(block, /:not\(\[data-unfull\]\) > \.v2a-full-done\{display:inline-flex;position:absolute;top:6px;right:8px/, "Done shows in its top corner only while it's full screen");
  assert.match(css, /^\.v2a-full-done\{display:none\}$/m, "and nowhere else");
  assert.match(block, /\.v2a-full-done\[data-faded\]\{opacity:0;pointer-events:none\}/, "faded, it takes no taps");
});

test("iOS Safari pans the page for the keyboard instead of shrinking it: the keyboard still reads as up, and the fit engages", () => {
  // An iPhone, 664 px tall, a 303 px keyboard, the page panned 303 px to keep the input in view (visualViewport.offsetTop ~303).
  const ios = { innerHeight: 664, vv: { height: 361, offsetTop: 303, scale: 1 } };
  assert.equal(keyboardGap(ios), 303, "the keyboard's height, whatever the pan");
  assert.deepEqual(keyboardFit({ ...ios, typing: true, touch: true }), { top: 303, height: 361 }, "the terminal goes to the part in view");
  assert.equal(keyboardBelow(ios), 0, "panned all the way: nothing below what's in view, so a bottom row isn't lifted twice");
  assert.equal(keyboardBelow({ innerHeight: 844, vv: { height: 508, offsetTop: 0 } }), 336, "not panned: lifted by the keyboard");
  const attrs = new Set(), style = new Map();
  const row = { toggleAttribute: (n, on) => (on ? attrs.add(n) : attrs.delete(n)), style: { setProperty: (k, v) => style.set(k, v) } };
  followKeyboard(row, undefined, { innerHeight: 664, visualViewport: { ...ios.vv, addEventListener() {} } });
  assert.ok(attrs.has("data-kb"), "the key row knows the keyboard is up"); assert.equal(style.get("--v2a-kb"), "0px", "and sits at the bottom of what's in view");
  assert.equal(keyboardGap({ innerHeight: 664, vv: { height: 664, offsetTop: 120, scale: 1 } }), 0, "a page scrolled with no keyboard: none");
});

test("Done on the full-screen terminal: back to the tabs as turning upright does; fades after a while (longer the first time), back on a tap near the top", async () => {
  const { wireFullDone, FULL_WORDS, FULL_FIRST_MS, FULL_FADE_MS, FULL_TOP_PX } = await import("../web/places/agents/term-full.mjs");
  assert.equal(FULL_WORDS.leave, "Leave the full-screen terminal"); assert.equal(FULL_WORDS.done, "Done");
  const el = () => { const attrs = new Set(), on = {}; return { attrs, on, hasAttribute: (n) => attrs.has(n), setAttribute: (n) => attrs.add(n), removeAttribute: (n) => attrs.delete(n),
    addEventListener: (t, f) => { on[t] = f; }, getBoundingClientRect: () => ({ top: 0 }) }; };
  const term = el(), btn = el(), kv = new Map(), store = { get: (k, d) => (kv.has(k) ? kv.get(k) : d), set: (k, v) => kv.set(k, v) };
  const mq = { matches: true, on: null, addEventListener(_t, f) { this.on = f; } }, portrait = { matches: false, on: null, addEventListener(_t, f) { this.on = f; } };
  let timers = []; const later = (fn, ms) => { const t = { fn, ms, off: false }; timers.push(t); return () => { t.off = true; }; };
  const fire = () => { for (const t of timers.splice(0)) if (!t.off) t.fn(); };
  wireFullDone(term, btn, { store, mqs: [mq, portrait], later });
  assert.equal(timers.at(-1)?.ms, FULL_FIRST_MS, "the first time it's seen, it stays longer");
  assert.ok(!btn.attrs.has("data-faded")); fire(); assert.ok(btn.attrs.has("data-faded"), "then it fades");
  term.on.pointerdown({ clientY: FULL_TOP_PX + 40 }); assert.ok(btn.attrs.has("data-faded"), "a tap lower down leaves it faded (the tap is the terminal's)");
  term.on.pointerdown({ clientY: 10 }); assert.ok(!btn.attrs.has("data-faded"), "a tap near the top brings it back");
  assert.equal(timers.at(-1)?.ms, FULL_FADE_MS, "for a few seconds");
  btn.on.click(); assert.ok(term.attrs.has("data-unfull"), "Done: out of full screen, back to the tabs");
  mq.matches = false; mq.on(); assert.ok(!term.attrs.has("data-unfull"), "turning upright resets it");
  mq.matches = true; timers = []; mq.on(); assert.equal(timers.at(-1)?.ms, FULL_FADE_MS, "onto its side again: full screen, Done for a few seconds (seen before)");
  // A turn heard only by the orientation list (the short list doesn't change): Done's choice is let go all the same.
  btn.on.click(); assert.ok(term.attrs.has("data-unfull")); portrait.matches = true; portrait.on();
  assert.ok(!term.attrs.has("data-unfull"), "a turn heard by the orientation list resets it too");
});

test("the terminal's screen keeps xterm's layers inside it, so Back to live and the other bars over it take clicks (WebGL's link layer sat over them)", () => {
  const css = readFileSync(new URL("../web/shell/studio.css", import.meta.url), "utf8");
  assert.match(css, /^\.bigterm \.tv\{[^}]*isolation:isolate[^}]*\}$/m);
});

test("a phone upright, in Type with the keyboard down: the terminal takes the screen too, with Done; Watch upright keeps the page (Type had 49 px at 393x659)", async () => {
  const css = readFileSync(new URL("../web/shell/studio.css", import.meta.url), "utf8");
  const at = css.indexOf("@media (pointer: coarse) and (max-width: 520px) and (min-height: 521px){");
  assert.ok(at > 0, "a block for a phone held upright (narrow and coarse, not short)");
  const block = css.slice(at, css.indexOf("\n}\n", at));
  assert.match(block, /\.bigterm\.v2a-term:not\(\[data-kbfit\]\):not\(\[data-unfull\]\):has\(\.v2a-typing\)\{position:fixed;inset:0/, "in Type, fixed to the whole screen until Done");
  assert.doesNotMatch(block, /v2a-watching[^{]*\{position:fixed|\.bigterm\.v2a-term:not\(\[data-kbfit\]\):not\(\[data-unfull\]\)\{position:fixed/, "never full screen in Watch upright");
  assert.match(block, /:has\(\.v2a-typing\) > \.v2a-full-done\{display:inline-flex/, "Done shows there");
  assert.match(block, /\.bigterm\.v2a-term:not\(\[data-kbfit\]\):not\(:has\(\.v2a-typing\)\)\{min-height:max\(320px,60dvh\)!important\}/, "Watch upright: a terminal at least ~60% of the screen tall, the page scrolling");
  assert.match(css, /#studio > openrig-shell > \.vmain\{[^}]*overflow:auto/, "the page that scrolls");
  assert.match(block, /\.agentview\.v2a:has\(\.bigterm\.v2a-term:not\(\[data-kbfit\]\) #tl\.v2a-watching\) \.v2a-body\{flex:none;overflow:visible\}/,
    "and in Watch upright the body below the tabs doesn't scroll on its own (the header and tabs scroll away with the page, not pinned over the terminal)");
  const { FULL_MEDIA, wireFullDone } = await import("../web/places/agents/term-full.mjs");
  assert.deepEqual(FULL_MEDIA, ["(pointer: coarse) and (max-height: 520px)", "(orientation: portrait)"], "two lists, each flipping on a turn (one OR'd query matches upright and sideways alike, so it never changes)");
  // Full screen is what the page made it: upright Watch isn't fixed, so Done doesn't show there.
  const el = (pos) => { const attrs = new Set(); return { attrs, hasAttribute: (n) => attrs.has(n), setAttribute: (n) => attrs.add(n), removeAttribute: (n) => attrs.delete(n), addEventListener() {},
    getBoundingClientRect: () => ({ top: 0 }), ownerDocument: { defaultView: { getComputedStyle: () => ({ position: pos }) } } }; };
  const timers = []; const later = (fn, ms) => { timers.push(ms); return () => {}; };
  const store = { get: () => true, set() {} }, mq = { matches: true, addEventListener() {} };
  wireFullDone(el("static"), el(""), { store, mqs: [mq], later }); assert.equal(timers.length, 0, "upright Watch: not full screen, no Done");
  wireFullDone(el("fixed"), el(""), { store, mqs: [mq], later }); assert.equal(timers.length, 1, "upright Type: full screen, Done for a few seconds");
});

test("studio.css never nests :has() inside :has() (the spec forbids it, so a browser drops the whole rule)", () => {
  const css = readFileSync(new URL("../web/shell/studio.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const nested = [];
  for (let i = css.indexOf(":has("); i >= 0; i = css.indexOf(":has(", i + 5)) {
    let depth = 0, j = i + 4;
    for (; j < css.length; j++) { if (css[j] === "(") depth++; else if (css[j] === ")" && --depth === 0) break; }
    if (css.slice(i + 5, j).includes(":has(")) nested.push(css.slice(i, j + 1).slice(0, 120));
  }
  assert.deepEqual(nested, []);
});
