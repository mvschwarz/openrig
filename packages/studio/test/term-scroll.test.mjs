// Scrolling back through the agent's history (web/places/agents/term-scroll.mjs): whole lines from wheel and trackpad deltas, the latest
// ask only, Core's answer at the top of the history stopping the count, and back to live at once.
import test from "node:test";
import assert from "node:assert/strict";
import { wheelLines, scrollBack, scrollFrame } from "../web/places/agents/term-scroll.mjs";

test("wheel deltas become whole lines, up into the history, a trackpad's fractions carried", () => {
  const carry = { rest: 0 };
  assert.equal(wheelLines({ deltaY: -3, deltaMode: 1 }, 16, 24, carry), 3, "a mouse notch in lines");
  assert.equal(wheelLines({ deltaY: 2, deltaMode: 1 }, 16, 24, carry), -2, "down is toward live");
  assert.equal(wheelLines({ deltaY: -1, deltaMode: 2 }, 16, 24, carry), 24, "a page is the screen's rows");
  const pad = { rest: 0 };
  const got = [-6, -6, -6, -6].map((d) => wheelLines({ deltaY: d, deltaMode: 0 }, 16, 24, pad));
  assert.deepEqual(got, [0, 0, 1, 0], "24 px of small trackpad deltas at 16 px rows: one line, when it adds up");
});

test("the latest ask only, a few times a second; Core's answer wins unless a newer ask is on its way; live at once", async () => {
  const sent = [], seen = [];
  const back = scrollBack({ send: (f) => sent.push(f.offset), onChange: (o) => seen.push(o), everyMs: 20 });
  back.by(3); back.by(2);
  assert.deepEqual(sent, [], "nothing yet: one ask for the two turns");
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(sent, [5]);
  back.heard({ offset: 4, top: true });   // the top of the history is 4 lines up
  assert.equal(back.offset, 4);
  back.by(3);
  assert.equal(back.offset, 4, "at the top, more up does nothing");
  back.by(-1); await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(sent, [5, 3]);
  back.by(2); back.heard({ offset: 1, top: false });   // an older answer while a newer ask is waiting
  assert.equal(back.offset, 5, "an answer for an older ask doesn't move it back");
  back.live();
  assert.deepEqual(sent.at(-1), 0); assert.equal(back.offset, 0); assert.equal(seen.at(-1), 0);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(sent.at(-1), 0, "the cancelled ask never goes after live");
  const before = sent.length; back.live();
  assert.equal(sent.length, before, "live when already live asks nothing");
});

test("Core's scroll frame is read only in its own shape", () => {
  const frame = (j) => new TextEncoder().encode(JSON.stringify(j)).buffer;
  assert.deepEqual(scrollFrame(frame({ type: "scroll", offset: 7, top: false })), { offset: 7, top: false });
  for (const bad of [{ type: "scroll", offset: -1, top: false }, { type: "scroll", offset: 1.5, top: true }, { type: "scroll", offset: 2 }, { type: "fit", offset: 2, top: true }]) {
    assert.equal(scrollFrame(frame(bad)), null, JSON.stringify(bad));
  }
  assert.equal(scrollFrame("not binary"), null);
});
