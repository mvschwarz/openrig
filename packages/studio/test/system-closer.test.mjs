// An item OpenRig itself closed (Core's stuck sweep: actorSession stuck-sweep@system, no
// provenance) read "done, someone" in Home's Latest. It names OpenRig, the same way Core's wake notices read "From OpenRig".
import test from "node:test"; import assert from "node:assert/strict";
import { actorWords, endedWhoHtml as endedTpl, historyActor } from "../web/places/work/view.mjs";
// These Work helpers return lit-html templates; the tests read the HTML they draw as text.
const endedWhoHtml = (...a) => toHtml(endedTpl(...a));
import { latest as latestTpl } from "../web/places/work/latest.mjs";
import { toHtml as tplText } from "./browser/tpl-string.mjs";
const latestHtml = (...a) => tplText(latestTpl(...a));   // Latest (on Work since the Press) returns a template
import { classify } from "../server/places/lib/items.mjs";
import { toHtml } from "./browser/tpl-string.mjs";   // The one template-to-string helper
const ctx = { href: (t) => "/x" + encodeURIComponent(JSON.stringify(t)) };

test("Core's own actors read OpenRig, whatever the provenance; a seat or an unproven name still doesn't", () => {
  for (const a of ["stuck-sweep@system", "daemon@kernel"]) {
    assert.equal(actorWords(classify(a), null), "OpenRig", a);
    assert.equal(actorWords(a, null), "OpenRig", `${a} as a plain address`);
  }
  assert.equal(actorWords(classify("workshop-lead@bakery"), null), "someone", "an unproven seat stays someone");
  for (const a of ["system", "system:watchdog"]) assert.equal(actorWords(classify(a), null), "OpenRig", a);
  // A real seat on a rig named "system" keeps its name; a claimed or proven write is never OpenRig's.
  const agents = new Set(["dev-impl@system"]);
  assert.equal(actorWords(classify("dev-impl@system", { agents }), "transport:v1"), "dev-impl", "a proven seat on a rig named system");
  assert.equal(actorWords(classify("dev-impl@system", { agents }), null), "someone", "a known agent, unproven: someone, never OpenRig");
  assert.equal(actorWords(classify("stuck-sweep@system"), "claimed:v1"), "someone", "the name claimed through the API isn't OpenRig");
  assert.equal(actorWords("stuck-sweep@system", "transport:v1"), "someone", "a proven write is a seat's, not OpenRig's");
  for (const a of ["@system", "x@system@y", "stuck-sweep@systems", "daemon@kernel2", "Stuck-Sweep@System", "system:", "systems"]) assert.equal(actorWords(classify(a), null), "someone", a);
});

test("Home's Latest and the item's history name OpenRig for a sweep-closed item", () => {
  const item = { id: "r1", title: "Stuck sweep: stalled-after-claim", state: "done", stateWords: "Done", open: false, updatedAt: "2026-11-20T12:44:11Z",
    closer: { actor: classify("stuck-sweep@system"), provenance: null, reason: "no-follow-on" } };
  assert.equal(endedWhoHtml(item), "OpenRig");
  // Home's Latest line for this item is checked in a browser: test/browser/home.html.
  assert.equal(historyActor({ actor: classify("stuck-sweep@system"), provenance: null }, {}), "OpenRig");
});
