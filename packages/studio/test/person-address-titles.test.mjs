// A person's customer id (<id>@external) reached Work titles: "<id>@external via Slack: answered 3
// questions" (a shape answeredTitle doesn't know), and the agent Work list didn't map "<id>@external answered: ..." at all. Every person's
// address in a title reads as this viewer's words: You, their recorded name, or Someone. Invented ids.
import test from "node:test"; import assert from "node:assert/strict";
import { toItem, displaySummary, namePeople } from "../server/places/lib/items.mjs";
const SAMID = "cus-aaaaaaaaaaaa01@external";
const people = [{ id: "cus-aaaaaaaaaaaa01", name: "Sam" }];
const row = (summary) => ({ qitemId: "qitem-human-answer-0000000000000000aaaa", summary, state: "done", sourceSession: SAMID, destinationSession: "workshop-lead@nwx", tags: [] });
const asSam = { person: { entityId: "cus-aaaaaaaaaaaa01" }, people }, asOther = { person: { entityId: "maya" }, people }, nobody = {};

test("a person's address never reaches a title: You for them, their name for others, Someone when no name is known", () => {
  const shapes = [`${SAMID} via Slack: answered 3 questions`, `${SAMID} answered: Studio test: next zine cover direction`];
  for (const s of shapes) {
    for (const who of [asSam, asOther, nobody]) {
      assert.ok(!toItem(row(s), { who }).title.includes("@external"), `toItem: ${s}`);
      assert.ok(!displaySummary(row(s), who).includes("@external"), `displaySummary (the agent Work list): ${s}`);
    }
  }
  assert.equal(toItem(row(shapes[0]), { who: asSam }).title, "You via Slack: answered 3 questions");
  assert.equal(toItem(row(shapes[0]), { who: asOther }).title, "Sam via Slack: answered 3 questions");
  assert.equal(displaySummary(row(shapes[0]), nobody), "Someone via Slack: answered 3 questions");
  assert.equal(displaySummary(row(shapes[1]), asOther), "Sam answered: Studio test: next zine cover direction");
  assert.equal(namePeople(`Ask ${SAMID} about the cover`, asOther), "Ask Sam about the cover");
  assert.equal(namePeople(`Ask ${SAMID} about the cover`, nobody), "Ask someone about the cover");
  assert.equal(namePeople("Fix the banner", nobody), "Fix the banner");
});

test("a network task's text, a nameless person, and an e-mail address", async () => {
  const { networkTitle } = await import("../server/places/lib/items.mjs");
  // A person's address inside a network request's task text.
  assert.equal(networkTitle(`From s-lead@team@host-1a2b3c4d via network hub: please ping ${SAMID}`, asOther).title, "please ping Sam");
  // A person whose recorded "name" is just their id reads Someone, never the bare id.
  const bare = { person: { entityId: "maya" }, people: [{ id: "cus-q1x9", name: "cus-q1x9" }] };
  assert.equal(displaySummary(row("cus-q1x9@external via Slack: answered 3 questions"), bare), "Someone via Slack: answered 3 questions");
  assert.equal(toItem(row("cus-q1x9@external answered: Pick a cover"), { who: bare }).title, "Someone answered: Pick a cover");
  // Low: an e-mail address on a real domain is left alone.
  assert.equal(namePeople("Write to bob@external.example about it", nobody), "Write to bob@external.example about it");
});

test("an email whose domain starts like a person's or old hub address stays as written; a network address reads as its pod-seat, full stop kept", () => {
  assert.equal(namePeople("Mail bob@external.example about it", asOther), "Mail bob@external.example about it");
  assert.equal(namePeople(`Ask ${SAMID}.`, asOther), "Ask Sam.");
  assert.equal(displaySummary(row("Reply to bob@n-tech.example today"), nobody), "Reply to bob@n-tech.example today");
  assert.equal(displaySummary(row("Ask lead-agent@acme@host-1a2b3c4d."), nobody), "Ask lead-agent.");
  assert.equal(displaySummary(row("Ask dev-impl@lab."), nobody), "Ask dev-impl@lab.", "a two-part local seat reads as it does");
  assert.equal(displaySummary(row("Reply to bob@n-te-ch.example and bob@external-mail.example"), nobody), "Reply to bob@n-te-ch.example and bob@external-mail.example");
  assert.equal(namePeople(`${SAMID}'s pick`, asOther), "Sam's pick");
});
