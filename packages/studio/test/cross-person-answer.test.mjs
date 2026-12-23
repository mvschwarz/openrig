import test from "node:test";
import assert from "node:assert/strict";
import { toItem } from "../server/places/lib/items.mjs";
import { recordedAnswerAttribution, recordedAnswerHtml as answerTpl, endedWhoHtml as endedTpl, actorWords } from "../web/places/work/view.mjs";
import { toHtml } from "./browser/tpl-string.mjs";   // The one template-to-string helper
// These Work helpers return lit-html templates; the tests read the HTML they draw as text.
const recordedAnswerHtml = (...a) => toHtml(answerTpl(...a)), endedWhoHtml = (...a) => toHtml(endedTpl(...a));

const people = [{ id: "owner", name: "Alex" }, { id: "colleague", name: "Sam" }];
const row = { qitemId: "qitem-cross-person", state: "done", destinationSession: "colleague@external", sourceSession: "ops@team",
  summary: "Invented QA question", humanIntent: "decision", answers: [{ by: "owner@external", text: "Recorded", at: "2026-11-21T16:00:00Z",
    recordedIdentity: { provenance: null, principal: null } }] };
const item = (id) => toItem(row, { who: { person: { entityId: id }, people } });

test("an addressee's view retains who a cross-person answer was for, without creating provenance", () => {
  const i = item("colleague");
  assert.equal(i.answeredFor.name, "Sam");
  assert.equal(i.ask.recorded.provenance, null);
  assert.equal(recordedAnswerAttribution(i), "For Sam · answered as Alex");
  assert.match(recordedAnswerHtml(i), /For Sam · answered as Alex/);
  assert.match(endedWhoHtml(i), /^as Alex /);
  assert.equal(actorWords(i.ask.recorded.by, null), "someone", "generic unprovenanced identities are not promoted");
});

test("the answerer's view keeps the same addressee and labels its declaration as you", () => {
  assert.equal(recordedAnswerAttribution(item("owner")), "For Sam · answered as you");
});

test("a proven cross-person answer retains by, and an own answer gains no cross-person declaration", () => {
  const i = item("colleague"); i.ask.recorded.provenance = "principal:v1";
  assert.equal(recordedAnswerAttribution(i), "For Sam · answered by Alex");
  const own = toItem({ ...row, destinationSession: "owner@external" }, { who: { person: { entityId: "owner" }, people } });
  assert.equal(own.answeredFor, undefined);
  // The picked person's own answer, which Core recorded without stamping its principal, names them as declared ("as you").
  assert.equal(recordedAnswerAttribution(own), "as you");
});

test("an own answer names the picked person; a nameless person stays someone; a proven or Slack answer keeps its own words", () => {
  const base = { ...row, destinationSession: "owner@external" };
  const asPerson = toItem(base, { who: { person: { entityId: "someone-else" }, people } });
  assert.equal(recordedAnswerAttribution(asPerson), "as Alex", "another viewer reads the picked person's name");
  const nameless = toItem({ ...base, answers: [{ ...row.answers.at(-1), by: "owner@external" }] }, { who: { person: null, people: [] } });
  assert.equal(recordedAnswerAttribution(nameless), "someone", "a person with no name on record is never 'as someone'");
  const proven = toItem(base, { who: { person: { entityId: "owner" }, people } }); proven.ask.recorded.provenance = "principal:v1";
  assert.equal(recordedAnswerAttribution(proven), "you", "a proven answer reads plainly, with no 'as'");
  const slack = toItem(base, { who: { person: { entityId: "owner" }, people } }); slack.ask.recorded.via = "slack";
  assert.equal(recordedAnswerAttribution(slack), "you, in Slack");
});

test("declared names are escaped in the answer markup", () => {
  const i = item("colleague");i.ask.recorded.by.name = '<img src=x onerror="bad()">';
  const html = recordedAnswerHtml(i);
  assert.ok(!html.includes("<img"));assert.match(html, /&lt;img/);
});
