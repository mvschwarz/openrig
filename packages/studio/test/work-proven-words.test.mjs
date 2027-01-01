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
  assert.ok(toHtml(todayTpl({ ...base, streamsNone: true })).includes(TWORDS.streamsTeach("your Advisor")));
  assert.ok(!toHtml(todayTpl(base)).includes("A workstream gathers"), "one exists, or the list wasn't read: no line");
  assert.equal(TWORDS.streamsTeach("your Advisor"), "A workstream gathers the posts about one line of work into a daily journal. Ask your Advisor to start one.");
});

// A slice Core counts no proof contract for (0 of 0, an older slice) whose own plan has every promise proven: its Where column says Proven,
// so its Proven column says it too, never "Not yet" beside it on the same row.
test("no proof contract in Core, every promise proven by Studio's own reading: Proven in both columns", async () => {
  const { whereWords } = await import("../web/places/work/plan.mjs");
  const s = { scope: { paired: 0, total: 0, stage: "active" }, stage: { key: "done" }, total: 2, proven: 2 };
  assert.equal(whereWords(s), "Proven");
  assert.equal(PROVEN_WORDS.of(s), "Proven");
  assert.equal(PROVEN_WORDS.of({ ...s, stage: { key: "build" } }), "Not yet", "not done: Not yet, as before");
});

// The mission summary (the overview and the board) carries the changed mark, so a slice whose work couldn't be read (its stage a plain
// unknown, no counts sent) still reads Changed there, as on its mission page.
test("the mission summary's changed mark reads Changed wherever the slice is drawn", async () => {
  const { proofChanged } = await import("../web/places/work/proof-changed.mjs");
  assert.equal(proofChanged({ changedProof: true, stage: { key: "unknown" } }), true);
  assert.equal(PROVEN_WORDS.of({ changedProof: true, scope: { paired: 2, total: 2 } }), "Changed");
  const work = fs.readFileSync(new URL("../server/places/work.mjs", import.meta.url), "utf8");
  assert.match(work, /\.\.\.\(proofChanged\(x\) \? \{ changedProof: true \} : \{\}\)/, "the summary sends it");
});

// Home's workstreams list is a hint (the one teaching line): it's read on its own, never in the reads that gate the lead's readiness and
// the Ask box, so a slow list (a paired machine's Press refreshing first) never holds them up.
test("Home reads the workstreams list on its own, outside the reads that gate the lead's readiness", () => {
  const home = fs.readFileSync(new URL("../web/places/home/index.mjs", import.meta.url), "utf8");
  const gate = /const \[ar, wr, nb, si, ro[^\]]*\] = await Promise\.all\(\[[\s\S]*?\]\);/.exec(home)?.[0] ?? "";
  assert.ok(gate, "the gating read is there");
  assert.doesNotMatch(gate, /needs\/workstreams/, "not in the gating read");
  assert.match(home, /Promise\.resolve\(ctx\.api\("\/api\/places\/needs\/workstreams"\)\)\.catch\(\(\) => null\)\.then\(/, "read on its own");
});
