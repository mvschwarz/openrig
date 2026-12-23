// The lead names a finished request in its ask by its whole id ("Request: qitem-…"). A Needs you card shows
// that request's TITLE linked to Work, never the raw id; "a request" while the title can't be read; another machine's item has no page here.
import test from "node:test";
import assert from "node:assert/strict";
import { requestIdsIn, withRequestLinks, previewWithoutIds, cardPreview } from "../web/places/needs/index.mjs";

const A = "qitem-20261205191500-0000000000000001", B = "qitem-20261205-zz99";
test("the ids an ask names, once each, at most five", () => {
  assert.deepEqual(requestIdsIn(`Request: ${A}\nsee ${A} and ${B}`), [A, B]);
  assert.deepEqual(requestIdsIn("no ids here"), []);
});
test("each id becomes its title linked to Work; brackets in a title are escaped; unknown is 'a request'; a remote item isn't linked", () => {
  const titles = new Map([[A, "Ship [the] report"]]), href = (id) => `/work/item/${id}`;
  assert.equal(withRequestLinks(`Request: ${A}`, titles, href), `Request: [Ship \\[the\\] report](/work/item/${A})`);
  assert.equal(withRequestLinks(`and ${B}`, titles, href), `and [a request](/work/item/${B})`);
  assert.equal(withRequestLinks(`Request: ${A}`, titles, href, false), "Request: Ship \\[the\\] report");
});
test("the closed card's preview line never shows a raw id", () => {
  assert.equal(previewWithoutIds(`Request: ${A}`), "Request: a request");
});
test("the closed card's line skips a start that only repeats the title; nothing left, no line", () => {
  assert.equal(cardPreview("Approve the launch copy: the hero line changed.", "Approve the launch copy"), "the hero line changed.");
  assert.equal(cardPreview("**Approve the launch copy**\n\nThe hero line changed.", "Approve the launch copy"), "The hero line changed.");
  assert.equal(cardPreview("approve THE launch copy", "Approve the launch copy"), "");
  assert.equal(cardPreview("Approve the launch copy \u2014", "Approve the launch copy"), "");
  assert.equal(cardPreview("Shipping the report today", "Ship"), "Shipping the report today", "only a whole-word repeat is skipped");
  assert.equal(cardPreview("The hero line changed.", "Approve the launch copy"), "The hero line changed.");
  assert.equal(cardPreview(`Request: ${A}`, null), "Request: a request");
  assert.equal(cardPreview("", "Anything"), "");
});
