// The composer under a typing terminal (web/places/agents/term-composer.mjs): words go to the prompt as Core's text frame then Enter; a
// picture Core can't take as it is (HEIC, over 9.5 MB) is redrawn first; base64 without a data: header.
import test from "node:test";
import assert from "node:assert/strict";
import { sendFrames, needsRedraw, base64Of, COMPOSER_WORDS, waitingOnChoice, freshAgent, composerSender } from "../web/places/agents/term-composer.mjs";
import { typingTakes } from "../web/places/agents/term-fit-phone.mjs";

test("composer typing uses the same guarded size take before Send, and detaches with the view", () => {
  const box = Object.assign(new EventTarget(), { value: "" }), ac = new AbortController();
  const sent = [], fits = [];
  const state = { typing: true, paired: false, holding: false, refused: "", lastTake: 0, now: 10000 };
  composerSender({ box, open: () => true, fresh: async () => null, send: (frame) => sent.push(frame), live() {}, say() {}, name: "Agent",
    typed: () => { if (typingTakes(state)) fits.push(1); }, signal: ac.signal });
  box.value = "draft"; box.dispatchEvent(new Event("input"));
  assert.equal(fits.length, 1); assert.deepEqual(sent, [], "typing takes the size without submitting the draft");
  for (const guard of [{ typing: false }, { paired: true }, { holding: true }, { refused: "fit_unavailable" }]) {
    const before = fits.length, saved = { ...state }; Object.assign(state, guard); box.dispatchEvent(new Event("input"));
    assert.equal(fits.length, before); Object.assign(state, saved);
  }
  ac.abort(); box.dispatchEvent(new Event("input")); assert.equal(fits.length, 1);
});

test("words become one text frame with submit (Enter tied to them); nothing for empty words; line endings normalised", () => {
  assert.deepEqual(sendFrames("yes, go ahead"), [{ type: "text", text: "yes, go ahead", submit: true }]);
  assert.deepEqual(sendFrames("a\r\nb  \n"), [{ type: "text", text: "a\nb", submit: true }]);
  assert.deepEqual(sendFrames("   "), []);
});

test("control characters other than newline and tab are dropped: a pasted escape can't arrive as keystrokes", () => {
  assert.deepEqual(sendFrames("before\x1b[201~after\tok\nnext\x07\x7f"), [{ type: "text", text: "before[201~after\tok\nnext", submit: true }]);
});

test("only PNG, JPEG, GIF and WebP under 9.5 MB go as they are", () => {
  assert.equal(needsRedraw({ type: "image/png", size: 2e6 }), false);
  assert.equal(needsRedraw({ type: "image/heic", size: 2e6 }), true);
  assert.equal(needsRedraw({ type: "image/png", size: 12e6 }), true);
});

test("base64 of a picture, with no data: header", async () => {
  assert.equal(await base64Of(new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])])), "iVBORw==");
  assert.match(COMPOSER_WORDS.pictureIn, /path is at the prompt/);
});

test("waiting on a choice: the roster's waiting state, or a prompt read as needs-input while the state stays running", () => {
  assert.equal(waitingOnChoice({ state: "waiting" }), true);
  assert.equal(waitingOnChoice({ state: "running", about: { activity: "needs-input" } }), true);
  assert.equal(waitingOnChoice({ state: "running", activity: "needs-input" }), true);
  assert.equal(waitingOnChoice({ state: "running", about: { activity: "working" } }), false);
  assert.equal(waitingOnChoice(null), false);
  assert.match(COMPOSER_WORDS.waitingWords("dev-coder"), /^dev-coder is waiting on a choice, so your words weren't sent/);
});

test("the agent as the roster has it now; the view's copy when the roster can't be read", async () => {
  const seen = { id: "a1", state: "running" };
  assert.deepEqual(await freshAgent({ api: async () => ({ agents: [{ id: "a1", state: "waiting" }] }) }, seen), { id: "a1", state: "waiting" });
  assert.equal(await freshAgent({ api: async () => { throw new Error("down"); } }, seen), seen);
});

test("a picture can go on its own: an empty Send with its path waiting at the prompt submits no words (Core's checked Enter, never a bare Enter key); otherwise nothing", () => {
  assert.deepEqual(sendFrames("", { pictureWaiting: true }), [{ type: "text", text: "", submit: true }]);
  assert.deepEqual(sendFrames("  ", { pictureWaiting: false }), []);
  assert.deepEqual(sendFrames("what's this?", { pictureWaiting: true }), [{ type: "text", text: "what's this?", submit: true }]);
});

/** A composer with a roster read the test lets go of, and what it sent and said. */
function composer({ open = true, waiting = false } = {}) {
  const box = { value: "" }, sent = [], said = [];
  let reads = [];
  const io = { box, open: () => open, send: (f) => sent.push(f), live: () => {}, say: (w) => said.push(w), name: "dev-coder",
    fresh: () => new Promise((r) => reads.push(() => r({ state: waiting ? "waiting" : "running" }))) };
  return { box, sent, said, sender: composerSender(io), answer: () => { const next = reads; reads = []; for (const r of next) r(); },
    frames: () => sent.map(({ id, ...f }) => { assert.match(id, /^[A-Za-z0-9_-]{1,40}$/); return f; }) };
}

test("Send sends what the box held when it was pressed: words written while the roster is read stay in the box", async () => {
  const c = composer();
  c.box.value = "first message";
  const sending = c.sender.submit();
  c.box.value = "second thought";   // the person keeps writing before the roster answers
  c.answer(); await sending;
  assert.deepEqual(c.frames(), [{ type: "text", text: "first message", submit: true, pictures: 0 }]);
  assert.equal(c.box.value, "second thought");
  // Core holds the first back (a menu came up): the box already has the newer words, so they stay; the next Send sends those.
  c.sender.held("choice_waiting", { id: c.sent[0].id });
  assert.equal(c.box.value, "second thought");
  assert.match(c.said.at(-1), /waiting on a choice/);
});

test("Send with the box unchanged clears it; a held-back Send puts its words back in an empty box", async () => {
  const c = composer();
  c.box.value = "go ahead";
  const sending = c.sender.submit(); c.answer(); await sending;
  assert.deepEqual(c.frames(), [{ type: "text", text: "go ahead", submit: true, pictures: 0 }]);
  assert.equal(c.box.value, "");
  c.sender.held("draft_waiting", { id: c.sent[0].id });
  assert.equal(c.box.value, "go ahead");
});

test("one Send at a time: a second tap while the first waits on the roster sends nothing more", async () => {
  const c = composer();
  c.box.value = "once";
  const a = c.sender.submit(), b = c.sender.submit();
  c.answer(); await Promise.all([a, b]);
  assert.deepEqual(c.frames(), [{ type: "text", text: "once", submit: true, pictures: 0 }]);
});

test("a picture's Send covers the pictures at the prompt when it was pressed; one delivered while the roster is read waits for the next", async () => {
  const c = composer();
  c.sender.pictureDelivered();
  const sending = c.sender.submit();
  c.sender.pictureDelivered();   // another picture reached the prompt meanwhile
  c.answer(); await sending;
  assert.deepEqual(c.frames(), [{ type: "text", text: "", submit: true, pictures: 1 }], "it says it covers one picture, so Core holds it if the prompt has two");
  assert.equal(c.sender.pictureWaiting, true);
  const again = c.sender.submit(); c.answer(); await again;
  assert.deepEqual(c.frames()[1], { type: "text", text: "", submit: true, pictures: 1 });
  assert.equal(c.sender.pictureWaiting, false);
  // Core held that one back: its picture is still at the prompt, waiting for the next Send.
  c.sender.held("draft_waiting", { id: c.sent[1].id });
  assert.equal(c.sender.pictureWaiting, true);
});

test("waiting on a choice: nothing is sent and the words stay in the box", async () => {
  const c = composer({ waiting: true });
  c.box.value = "hold on";
  const sending = c.sender.submit(); c.answer(); await sending;
  assert.deepEqual(c.sent, []);
  assert.equal(c.box.value, "hold on");
});

test("any failure of a Send comes back: words that never left return to an empty box; words already at the prompt don't come back twice", async () => {
  const c = composer();
  c.box.value = "refused before typing";
  let sending = c.sender.submit(); c.answer(); await sending;
  c.sender.held("input_guard_refused", { staged: false, id: c.sent[0].id });
  assert.equal(c.box.value, "refused before typing");
  assert.equal(c.said.at(-1), COMPOSER_WORDS.notSent("dev-coder"));
  c.box.value = "pasted, then no Enter";
  sending = c.sender.submit(); c.answer(); await sending;
  c.sender.held("unknown", { staged: true, id: c.sent[1].id });
  assert.equal(c.box.value, "", "the words are at the prompt already: they don't come back to the box too");
  // Enter was tried and its result is unknown: the words may have gone, so nothing says they didn't or asks for a second Send.
  assert.equal(c.said.at(-1), COMPOSER_WORDS.unconfirmed("dev-coder"));
  assert.doesNotMatch(c.said.at(-1), /wasn't pressed|weren't sent|Send again/);
});

test("Enter that was never pressed (a menu came up, or the terminal closed) is said plainly; only those say so", async () => {
  for (const why of ["choice_waiting", "terminal_closed"]) {
    const c = composer();
    c.box.value = "at the prompt";
    const sending = c.sender.submit(); c.answer(); await sending;
    c.sender.held(why, { staged: true, id: c.sent[0].id });
    assert.equal(c.box.value, "");
    assert.equal(c.said.at(-1), COMPOSER_WORDS.stagedWords("dev-coder"), why);
  }
});

test("a refusal of an earlier Send changes nothing once a newer one went: the newer words or draft stay as they are", async () => {
  const c = composer();
  c.box.value = "first";
  let sending = c.sender.submit(); c.answer(); await sending;
  const firstId = c.sent[0].id;
  c.box.value = "second";
  sending = c.sender.submit(); c.answer(); await sending;
  c.box.value = "a new draft";
  const said = c.said.length;
  c.sender.held("input_guard_refused", { staged: false, id: firstId });
  assert.equal(c.box.value, "a new draft");
  assert.equal(c.said.length, said, "nothing said about it");
});

test("Talk keeping a Send from the terminal: the words come back to the box and the page says Talk kept them", async () => {
  const c = composer();
  c.box.value = "!ls";
  const sending = c.sender.submit(); c.answer(); await sending;
  c.sender.held("talk_bang", { staged: false, id: c.sent[0].id });
  assert.equal(c.box.value, "!ls");
  assert.equal(c.said.at(-1), COMPOSER_WORDS.talkHeld("dev-coder"));
});
