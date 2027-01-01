// Home's authors: one off this machine's roster reads by Live's naming rule over the roster and the page's authors,
// so a namesake on the roster or on the same page reads apart ("builder1 · lab"), and a lone one keeps its short name.
import test from "node:test";
import assert from "node:assert/strict";
import { authorName, authorsOf } from "../web/places/home/index.mjs";

const roster = new Map([["builder1@studio", { name: "builder1" }], ["advisor-lead@kernel", { name: "Advisor" }]]);

test("an off-roster author reads apart from its namesake on the roster; the roster's own keeps its name", () => {
  assert.equal(authorName(roster, "builder1@studio"), "builder1");
  assert.equal(authorName(roster, "builder1@lab"), "builder1 · lab");
  assert.equal(authorName(roster, "advisor-lead@kernel"), "Advisor");
  assert.equal(authorName(roster, "writer@lab"), "writer", "no namesake: just its short name");
});

test("two off-roster namesakes on one page read apart by the page's set; alone, by their short name", () => {
  const page = { days: [{ journals: [{ posts: [{ piece: { author: "builder2@lab" } }] }], other: [{ author: "builder2@ops" }] }] };
  const authors = authorsOf(page);
  assert.deepEqual([...authors].sort(), ["builder2@lab", "builder2@ops"]);
  assert.equal(authorName(roster, "builder2@lab", authors), "builder2 · lab");
  assert.equal(authorName(roster, "builder2@ops", authors), "builder2 · ops");
  assert.equal(authorName(roster, "builder2@lab"), "builder2", "without the page's set there's no namesake to read apart from");
});
