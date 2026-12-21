// People as a person reads it: the Viewing as pointer only where there's a choice; an empty machine list that
// never contradicts a person shown above it; the page's status lines as one notice, with the way to the network's people; no server
// reason as page text.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { toHtml } from "./browser/tpl-string.mjs";
import { peopleTpl, PWORDS } from "../web/places/people/index.mjs";

const one = { state: "ok", people: [{ id: "p1", name: "Dee" }] }, two = { state: "ok", people: [{ id: "p1", name: "Dee" }, { id: "p2", name: "Sam" }] };
const none = { state: "ok", people: [] };

test("the Viewing as pointer shows only with two or more people on this machine", () => {
  for (const [people, shown] of [[none, false], [one, false], [two, true]]) {
    const h = toHtml(peopleTpl({ network: "", invite: "", owner: false, people }));
    assert.equal(h.includes(PWORDS.viewingHow), shown, `${people.people.length} people`);
    assert.ok(!h.includes("Choose whose Needs you to see, under Viewing as in the account menu.") || shown);
  }
});

test("an empty machine list says what the list is, not that no one is here", () => {
  const h = toHtml(peopleTpl({ network: "Lab", invite: "", owner: false, people: none }));
  assert.ok(h.includes(PWORDS.hereEmpty));
  assert.ok(!h.includes("No one is set up on this machine yet."));
});

test("the status lines are one notice, and the openrig.ai line links to the network's people", () => {
  const notes = [PWORDS.netElsewhere("Lab"), "The agents on this machine can't be read right now."];
  const link = "https://app.invented.example/account?n=net1&view=people";
  const h = toHtml(peopleTpl({ network: "Lab", invite: "", owner: false, people: one, notes, netLink: link }));
  assert.equal((h.match(/class="or-notice pp-notes"/g) || []).length, 1);
  assert.ok(h.includes(`href="${link.replace(/&/g, "&amp;")}"`) && h.includes(PWORDS.netLink));
  const without = toHtml(peopleTpl({ network: "Lab", invite: "", owner: false, people: one, notes }));
  assert.ok(!without.includes(PWORDS.netLink), "no link without the network's address");
});

test("a server's reason never reaches the page: the agents line is the page's own words", () => {
  const src = fs.readFileSync(new URL("../web/places/people/index.mjs", import.meta.url), "utf8");
  assert.ok(!src.includes("roster?.why ||"), "the roster's why isn't shown");
  assert.ok(src.includes("model.notes.map((n) => (typeof n === \"string\" ? n : n.words)).filter((n) => n !== roster?.why)"), "nor through the agents model's notes (a note with a step, by its words)");
});
