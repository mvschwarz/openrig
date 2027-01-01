// Apps' way to get an app is asking the team's lead. A fresh machine's lead is the kernel's Advisor, and its empty state said
// "Ask advisor-lead to build one": the address, a name nobody in Studio sees. Both places that offer it now say the lead as people know it.
import test from "node:test";
import assert from "node:assert/strict";
import { leadName, emptyTpl, AWORDS } from "../web/places/apps/index.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

test("the kernel's members by name, another team's lead by its short session name", () => {
  assert.equal(leadName("advisor-lead@kernel"), "your Advisor");
  assert.equal(leadName("operator-agent@kernel"), "your Operator");
  assert.equal(leadName("advisor-lead@kernel@mac-mini"), "Advisor · mac-mini", "another computer's: with its location, never 'your'");
  assert.equal(leadName("ops-lead@kitchen"), "ops-lead");
});

test("the empty state asks 'your Advisor', never the address", () => {
  const h = toHtml(emptyTpl({ lead: "advisor-lead@kernel", href: () => "/agents/a" }));
  assert.ok(h.includes(AWORDS.askTitle("your Advisor")));
  assert.doesNotMatch(h, />[^<]*advisor-lead/, "the address appears in no text");
  assert.equal(AWORDS.askTitle("your Advisor"), "Ask your Advisor to build one");
});
