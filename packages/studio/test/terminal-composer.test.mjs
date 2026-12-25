// The composer under a typing terminal (web/places/agents/term-composer.mjs): words go to the prompt as Core's text frame then Enter; a
// picture Core can't take as it is (HEIC, over 9.5 MB) is redrawn first; base64 without a data: header.
import test from "node:test";
import assert from "node:assert/strict";
import { sendFrames, needsRedraw, base64Of, COMPOSER_WORDS, waitingOnChoice, freshAgent } from "../web/places/agents/term-composer.mjs";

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

test("a picture can go on its own: an empty Send with its path waiting at the prompt presses Enter alone; otherwise nothing", () => {
  assert.deepEqual(sendFrames("", { pictureWaiting: true }), [{ type: "keys", keys: ["Enter"] }]);
  assert.deepEqual(sendFrames("  ", { pictureWaiting: false }), []);
  assert.deepEqual(sendFrames("what's this?", { pictureWaiting: true }), [{ type: "text", text: "what's this?", submit: true }]);
});
