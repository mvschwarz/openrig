// "Fit to my phone" in Studio's terminal (web/places/agents/term-fit-phone.mjs, term-socket.mjs): the size that fills a phone, Core's fit
// frame, and the lease's renewals, which stop while the page is hidden so Core gives the size back by itself.
import test from "node:test";
import assert from "node:assert/strict";
import { fitSize, fitFrame, fitLease, FIT_WORDS } from "../web/places/agents/term-fit-phone.mjs";
import { termConnection } from "../web/places/agents/term-socket.mjs";

const bin = (o) => new TextEncoder().encode(JSON.stringify(o)).buffer;

test("the grid that fills a phone at a readable font, inside Core's range", () => {
  assert.deepEqual(fitSize({ width: 390, height: 600, ratio: 0.6, rowRatio: 1.2 }), { cols: 50, rows: 38 });
  assert.deepEqual(fitSize({ width: 50, height: 20, ratio: 0.6 }), { cols: 20, rows: 5 }, "never below Core's minimum");
  assert.deepEqual(fitSize({ width: 99999, height: 99999, ratio: 0.6 }), { cols: 300, rows: 200 });
});

test("Core's fit frame is read; anything else isn't", () => {
  assert.deepEqual(fitFrame(bin({ type: "fit", holder: "an iPhone", you: false })), { holder: "an iPhone", you: false });
  assert.deepEqual(fitFrame(bin({ type: "fit", holder: null, you: false })), { holder: null, you: false });
  assert.equal(fitFrame(bin({ type: "geometry", cols: 80, rows: 24 })), null);
  assert.equal(fitFrame(bin({ type: "fit", holder: 5 })), null);
  // Core refused this viewer's fit: why comes back, so the page says it in words instead of a terminal code.
  assert.deepEqual(fitFrame(bin({ type: "fit", holder: null, you: false, why: "fit_unavailable" })), { holder: null, you: false, why: "fit_unavailable" });
  assert.deepEqual(fitFrame(bin({ type: "fit", holder: null, you: false, why: "<script>" })), { holder: null, you: false });
  assert.equal(fitFrame("text"), null);
});

test("the lease: start asks, renews while visible, stops renewing while hidden; after a lapse, leaving sends nothing", () => {
  const sent = [], ticks = [];
  let visible = true;
  const lease = fitLease({ send: (f) => sent.push(f), visible: () => visible, setTimer: (fn) => { ticks.push(fn); return ticks.length; }, clearTimer: () => {} });
  lease.start(46, 30, "an iPhone");
  assert.deepEqual(sent.shift(), { type: "fit", cols: 46, rows: 30, label: "an iPhone" });
  ticks[0](); ticks[0]();
  assert.deepEqual(sent.splice(0), [{ type: "fit-renew" }, { type: "fit-renew" }]);
  visible = false; ticks[0](); visible = true; ticks[0]();
  assert.deepEqual(sent.splice(0), [], "after a hidden spell it never renews again: Core has let it go, and the person chooses Fit again");
  assert.equal(lease.holding, false);
  lease.stop();
  assert.deepEqual(sent.splice(0), [], "a lapsed page's leave sends no release: Core gave the size back, and someone else may hold a fit now");
  // Still holding: leaving releases this page's own fit, once.
  lease.start(46, 30, "an iPhone"); sent.splice(0);
  lease.stop();
  assert.deepEqual(sent.splice(0), [{ type: "fit-release" }]);
  lease.stop();
  assert.deepEqual(sent, [], "released once");
  // Told it isn't the holder (lost): leaving sends nothing either.
  lease.start(46, 30, "an iPhone"); sent.splice(0); lease.lost(); lease.stop();
  assert.deepEqual(sent, []);
});

test("the socket hands fit frames to onFit and sends control frames only while open", () => {
  const sockets = [], fits = [];
  const term = { options: {}, write() {}, focus() {}, blur() {}, onData() {} };
  const conn = termConnection({ connect: () => { const ws = { readyState: 0, sent: [], send(d) { this.sent.push(d); }, close() {} }; sockets.push(ws); return ws; },
    term, typing: true, onState: () => {}, onGeometry: () => {}, onFit: (f) => fits.push(f) });
  const ws = sockets[0];
  conn.send({ type: "fit-renew" });
  assert.deepEqual(ws.sent, [], "not before it opens");
  ws.readyState = 1; ws.onopen();
  conn.send({ type: "fit-renew" });
  assert.deepEqual(ws.sent.map((d) => JSON.parse(d)), [{ type: "fit-renew" }]);
  ws.onmessage({ data: bin({ type: "fit", holder: "a phone", you: true }) });
  assert.deepEqual(fits, [{ holder: "a phone", you: true }]);
});

test("Core's held-input frame reaches onRefused; a fit or geometry frame doesn't, and onFit never hears it", async () => {
  const { inputFrame } = await import("../web/places/agents/term-socket.mjs");
  assert.deepEqual(inputFrame(bin({ type: "input", sent: false, why: "choice_waiting" })), { why: "choice_waiting", staged: false, id: null });
  assert.equal(inputFrame(bin({ type: "input", sent: true, why: "choice_waiting" })), null);
  assert.equal(inputFrame(bin({ type: "input", sent: false, why: "something else" })), null);
  for (const why of ["draft_waiting", "words_changed"]) assert.deepEqual(inputFrame(bin({ type: "input", sent: false, why })), { why, staged: false, id: null });
  // Any other failure of a composer submit comes through too, with whether its words reached the prompt and the submit's own id.
  assert.deepEqual(inputFrame(bin({ type: "input", sent: false, why: "input_guard_refused", staged: false, id: "s1" })), { why: "input_guard_refused", staged: false, id: "s1" });
  assert.deepEqual(inputFrame(bin({ type: "input", sent: false, why: "unknown", staged: true, id: "s2" })), { why: "unknown", staged: true, id: "s2" });
  assert.equal(inputFrame(bin({ type: "fit", holder: null, you: false })), null);
  const sockets = [], fits = [], held = [];
  const term = { options: {}, onData() {}, write() {}, focus() {}, blur() {} };
  termConnection({ connect: () => { const ws = { readyState: 0, sent: [], send(d) { this.sent.push(d); }, close() {} }; sockets.push(ws); return ws; },
    term, typing: true, onState: () => {}, onGeometry: () => {}, onFit: (f) => fits.push(f), onRefused: (why) => held.push(why) });
  const ws = sockets[0];
  ws.readyState = 1; ws.onopen();
  ws.onmessage({ data: bin({ type: "input", sent: false, why: "choice_waiting" }) });
  ws.onmessage({ data: bin({ type: "fit", holder: "a phone", you: true }) });
  assert.deepEqual(held, ["choice_waiting"]);
  assert.deepEqual(fits, [{ holder: "a phone", you: true }]);
});

test("the words name the phone and say the size is shared", () => {
  assert.equal(FIT_WORDS.label("Mozilla/5.0 (iPhone; CPU iPhone OS 27_3 like Mac OS X)"), "an iPhone");
  assert.match(FIT_WORDS.fitTitle, /for everyone watching/);
  assert.equal(FIT_WORDS.heldBy("an iPhone"), "Sized for an iPhone.");
});

test("unstick: a key goes only once the terminal has attached (its first screen frame), then the socket closes; never sent late", async () => {
  const { sendKeysOnce, UNSTICK_KEYS } = await import("../web/places/agents/term-socket.mjs");
  assert.deepEqual(UNSTICK_KEYS.interrupt, ["C-c"]);
  let ws;
  const p = sendKeysOnce({ connect: () => (ws = { sent: [], closed: false, send(d) { this.sent.push(d); }, close() { this.closed = true; } }), keys: ["Escape"] });
  ws.onopen?.();
  assert.deepEqual(ws.sent, [], "open isn't attached yet");
  ws.onmessage({ data: new ArrayBuffer(16) });
  assert.deepEqual(ws.sent, [], "a binary frame (geometry, fit) isn't the screen: Core may still be attaching, and drops input queued for it");
  ws.onmessage({ data: "\x1b[H screen" });
  const frame = JSON.parse(ws.sent[0]);
  assert.equal(typeof frame.id, "string");
  assert.deepEqual(frame, { type: "keys", keys: ["Escape"], id: frame.id });
  assert.equal(ws.closed, false, "the key waits for its write acknowledgement");
  ws.onmessage({ data: new TextEncoder().encode(JSON.stringify({ type: "input", sent: true, id: frame.id })).buffer });
  assert.equal(await p, true); assert.equal(ws.closed, true);
  let ws2;
  const q = sendKeysOnce({ connect: () => (ws2 = { sent: [], send(d) { this.sent.push(d); }, close() {} }), keys: ["1"], timeoutMs: 20 });
  assert.equal(await q, false, "never attached: nothing sent");
  assert.deepEqual(ws2.sent, []);
});

test("unstick: Esc and digits go only while the agent, read again at the press, still waits; Interrupt keeps its row", async () => {
  const { pressUnstick } = await import("../web/places/agents/term-socket.mjs");
  const sent = [];
  const sendKeys = async (keys) => { sent.push(keys); return true; };
  const waiting = { id: "a1", state: "running", about: { activity: "needs-input" } }, working = { id: "a1", state: "running", about: { activity: "working" } };
  // The menu was answered elsewhere: the roster no longer reads a choice. No key goes, and the row goes away.
  assert.deepEqual(await pressUnstick({ name: "1", readAgent: async () => working, sendKeys }), { outcome: "not-waiting", keepRow: false });
  assert.deepEqual(sent, [], "no keys frame for a choice that isn't there any more");
  // Still waiting: the digit goes, and it answered the choice, so the row goes.
  assert.deepEqual(await pressUnstick({ name: "1", readAgent: async () => waiting, sendKeys }), { outcome: "sent", keepRow: false });
  assert.deepEqual(sent.splice(0), [["1"]]);
  // A reading Core couldn't make ("unknown", or none) says nothing either way: the tap goes.
  assert.deepEqual(await pressUnstick({ name: "1", readAgent: async () => ({ id: "a1", state: "running", about: { activity: "unknown" } }), sendKeys }), { outcome: "sent", keepRow: false });
  assert.deepEqual(await pressUnstick({ name: "2", readAgent: async () => ({ id: "a1", state: "running" }), sendKeys }), { outcome: "sent", keepRow: false });
  assert.deepEqual(sent.splice(0), [["1"], ["2"]]);
  // Positively not waiting: idle, or offline, refuses like working.
  assert.equal((await pressUnstick({ name: "3", readAgent: async () => ({ id: "a1", state: "running", about: { activity: "idle" } }), sendKeys })).outcome, "not-waiting");
  assert.equal((await pressUnstick({ name: "3", readAgent: async () => ({ id: "a1", state: "exited" }), sendKeys })).outcome, "not-waiting");
  assert.deepEqual(sent, []);
  // A read that fails sends anyway (the tap is the person's own act).
  assert.deepEqual(await pressUnstick({ name: "escape", readAgent: async () => { throw new Error("down"); }, sendKeys }), { outcome: "sent", keepRow: false });
  assert.deepEqual(sent.splice(0), [["Escape"]]);
  // Interrupt isn't checked against a choice, and its row stays: a dialog can ignore Ctrl-C, and Esc must stay reachable.
  assert.deepEqual(await pressUnstick({ name: "interrupt", readAgent: async () => working, sendKeys }), { outcome: "sent", keepRow: true });
  assert.deepEqual(sent.splice(0), [["C-c"]]);
  // A key that didn't reach the terminal keeps the row.
  assert.deepEqual(await pressUnstick({ name: "2", readAgent: async () => waiting, sendKeys: async () => false }), { outcome: "failed", keepRow: true });
});

test("Interrupt's rest is kept as a press time, so a redrawn row still holds it off for the whole rest", async () => {
  const { interruptResting, INTERRUPT_REST_MS } = await import("../web/places/agents/term-socket.mjs");
  const pressed = 1_000_000;
  assert.equal(interruptResting(undefined, pressed), false);
  assert.equal(interruptResting(pressed, pressed + 1000), true, "a redraw a second later: still resting");
  assert.equal(interruptResting(pressed, pressed + INTERRUPT_REST_MS - 1), true);
  assert.equal(interruptResting(pressed, pressed + INTERRUPT_REST_MS), false);
  assert.ok(INTERRUPT_REST_MS >= 3000, "longer than Claude Code's and Codex's double-press-to-exit window");
});
