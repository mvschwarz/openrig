// Work's slice table says Proven, Changed or Not yet under "Proven", never a count, "unknown"
// or a blank; and an empty Home teaches "workstream" once, while none exists.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { PROVEN_WORDS } from "../web/places/work/plan.mjs";
import { todayTpl, TWORDS } from "../web/places/home/index.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

test("a slice's proof: Proven when every promise has its proof, Changed when its words changed, otherwise Not yet", () => {
  assert.equal(PROVEN_WORDS.of({ scope: { paired: 3, total: 3 } }), "Proven");
  assert.equal(PROVEN_WORDS.of({ total: 2, proven: 2 }), "Proven");
  // The stage and counts sit at the slice's top level (derive, spread by work.mjs); work-proven-shapes.test.mjs builds them through the server.
  assert.equal(PROVEN_WORDS.of({ total: 3, proven: 1, stage: { key: "unknown", reason: "changed", why: "Can't count yet: R2 changed, and its proof isn't tied to the new wording." } }), "Changed");
  // By the stage's code, never its sentence: an unknown whose words say "changed" without the code is Not yet, and a reworded why still reads Changed.
  assert.equal(PROVEN_WORDS.of({ total: 3, proven: 1, stage: { key: "unknown", why: "The order changed while reading." } }), "Not yet");
  assert.equal(PROVEN_WORDS.of({ total: 3, proven: 1, stage: { key: "unknown", reason: "changed", why: "Reworded entirely." } }), "Changed");
  for (const s of [{ scope: { paired: 0, total: 3 } }, { scope: { total: 0 } }, {}, { stage: { key: "unknown", why: "The proof can't be read." } }, null])
    assert.equal(PROVEN_WORDS.of(s), "Not yet", JSON.stringify(s));
  const src = fs.readFileSync(new URL("../web/places/work/plan.mjs", import.meta.url), "utf8");
  assert.ok(src.includes('<th class="wk-c-proof" title=${PROVEN_WORDS.teach}>${PROVEN_WORDS.head}</th>'));
  assert.equal(PROVEN_WORDS.head, "Proven");
});

test("an empty Home says what a workstream is once, only while none exists", () => {
  const ctx = { href: () => "#" };
  const base = { name: "Hosted machine 1", lead: "advisor-lead@kernel", talk: "#", apps: [], done: [], needs: 0, foot: "", ctx };
  assert.ok(toHtml(todayTpl({ ...base, streamsNone: true })).includes(TWORDS.streamsTeach));
  assert.ok(!toHtml(todayTpl(base)).includes(TWORDS.streamsTeach), "one exists, or the list wasn't read: no line");
  assert.equal(TWORDS.streamsTeach, "A workstream gathers the posts about one line of work into a daily journal. Ask your Advisor to start one.");
});
