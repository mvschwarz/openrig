// Whoever is typing sets the size: in Type, the first key sends this screen's fit, so the
// agent redraws at this screen's width; typing again after someone else took it takes it back; watching never sends one. Built on "Fit to
// my phone" (term-fit-phone.mjs): the same one-holder lease, renewals and give-back.
import test from "node:test";
import assert from "node:assert/strict";
import { typingTakes, deviceLabel, fitFont, FIT_FONT, FIT_WORDS } from "../web/places/agents/term-fit-phone.mjs";
import { termConnection } from "../web/places/agents/term-socket.mjs";

test("typing takes the size: in Type, on this machine's terminal, when nobody's fit is ours, at most once a second", () => {
  const base = { typing: true, paired: false, holding: false, refused: "", lastTake: 0, now: 10_000 };
  assert.equal(typingTakes(base), true);
  assert.equal(typingTakes({ ...base, holding: true }), false, "already ours: renewals keep it");
  assert.equal(typingTakes({ ...base, typing: false }), false, "watching never sizes");
  assert.equal(typingTakes({ ...base, paired: true }), false, "another machine's older Core ignores a fit without a word");
  assert.equal(typingTakes({ ...base, refused: "fit_unavailable" }), false, "a size fixed on its machine isn't asked again on every key");
  assert.equal(typingTakes({ ...base, lastTake: 9_500 }), false, "not on every key while a take is on its way");
  assert.equal(typingTakes({ ...base, lastTake: 8_900 }), true, "a second later, again (someone else took it meanwhile)");
});

test("the screen is named for the person, a computer included", () => {
  assert.equal(deviceLabel("Mozilla/5.0 (iPhone; CPU iPhone OS 27_3 like Mac OS X)", 5), "an iPhone");
  assert.equal(deviceLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit Safari", 5), "an iPad", "an iPad's Safari says Macintosh, with touch");
  assert.equal(deviceLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome", 0), "a Mac");
  assert.equal(deviceLabel("Mozilla/5.0 (Linux; Android 16) Mobile", 5), "an Android phone");
  assert.equal(deviceLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64)", 0), "a computer");
  assert.equal(FIT_WORDS.fitFor("a Mac"), "Fit to this screen");
  assert.equal(FIT_WORDS.fitFor("an iPhone"), "Fit to my phone");
});

test("a fitted terminal draws at a phone's readable font on touch, a little larger on a computer", () => {
  assert.equal(fitFont({ coarse: true }), FIT_FONT);
  assert.ok(fitFont({ coarse: false }) > FIT_FONT);
});

test("the socket says when typing went out (onInput), never for a control frame, a paste aside, or while closed", () => {
  const sockets = [], inputs = [];
  let onData = null;
  const term = { options: {}, write() {}, focus() {}, blur() {}, onData(f) { onData = f; } };
  const conn = termConnection({ connect: () => { const ws = { readyState: 0, sent: [], send(d) { this.sent.push(d); }, close() {} }; sockets.push(ws); return ws; },
    term, typing: true, onState: () => {}, onInput: () => inputs.push(1) });
  const ws = sockets[0];
  onData("a"); conn.input("b");
  assert.equal(inputs.length, 0, "nothing goes, and nothing is said, before it opens");
  ws.readyState = 1; ws.onopen();
  assert.equal(inputs.length, 1, "the buffered typing notifies once after opening");
  onData("a"); conn.input("\r");
  conn.send({ type: "fit-renew" });
  assert.equal(inputs.length, 3, "the buffered typing, a typed key and the key row's Enter; a control frame isn't typing");
  conn.pasted(); onData("pasted words");
  assert.equal(inputs.length, 4, "a paste is the person's input too");
});
