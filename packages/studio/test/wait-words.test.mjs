// "Waiting on an external dependency: team-digest-start-time" exposed an internal key and said neither whether
// the person must act nor when it moves. What an item waits on reads in plain words.
import test from "node:test";
import assert from "node:assert/strict";
import { waitWords, keyWords } from "../web/places/work/blocker.mjs";

test("a recorded key reads as words; words stay words", () => {
  assert.equal(keyWords("team-digest-start-time"), "team digest start time");
  assert.equal(keyWords("ops_memory.clearance"), "ops memory clearance");
  assert.equal(keyWords("a vendor reply"), "a vendor reply");
  assert.equal(keyWords("v2"), "v2");
});

test("outside the team: what it waits on, that nothing is needed from you, and when it moves; a gate and the rest plainly", () => {
  assert.equal(waitWords({ kind: "external", words: "team-digest-start-time" }), "Waiting on team digest start time. Nothing is needed from you; it moves on when that's ready.");
  assert.equal(waitWords({ kind: "external" }), "Waiting on something outside the team. Nothing is needed from you; it moves on when that's ready.");
  assert.equal(waitWords({ kind: "gate", words: "the sign-in" }), "Waiting at a gate: the sign-in.");
  assert.equal(waitWords({ kind: "dependency", words: "build-cache" }), "Waiting on build cache.");
  for (const w of [waitWords({ kind: "external", words: "x-y" }), waitWords({ kind: "gate" })]) assert.doesNotMatch(w, /external dependency|<code>/);
});
