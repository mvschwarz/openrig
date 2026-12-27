// A seat Core proved (transport:v1, as when a seat closes a row) that isn't on this Studio's roster reads by its seat name, the full address on hover; "someone" stays for unproven writes.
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
const hermes = classify("hermes@bakery");   // not on the roster: kind unknown

test("a proven seat off the roster reads by its name; a claim, no provenance, or a hub address never does", () => {
  assert.equal(hermes.kind, "unknown");
  for (const p of ["transport:v1", "relay:v1", "principal:v1"]) assert.equal(actorWords(hermes, p), "hermes", p);
  assert.equal(actorWords(hermes, "claimed:v1"), "someone", "a name claimed in the request body isn't proof");
  assert.equal(actorWords(hermes, null), "someone", "no provenance");
  assert.equal(actorWords(classify("cus-example0000001-northwind-research@northwind"), "transport:v1"), "someone", "an account id never becomes a name");
  assert.equal(actorWords(classify("research-lead@northwind@host-1a2b3c4d"), "transport:v1"), "someone", "nor does a whole network address here");
  assert.equal(actorWords(classify("helper@n-team"), "transport:v1"), "helper", "the old flat hub seat is gone: a rig named n-… is an ordinary rig");
  assert.equal(actorWords(classify("odd address"), "transport:v1"), "someone");
  // Rostered agents and people are unchanged.
  assert.equal(actorWords(classify("workshop-review@nwx", { agents: new Set(["workshop-review@nwx"]) }), "transport:v1"), "workshop-review");
  assert.equal(historyActor({ actor: hermes, provenance: "transport:v1" }, {}), "hermes");
});

test("Latest and Work's ended line name it, with the full address on hover", () => {
  const item = { id: "a", title: "Suggest a correction to the completed print-work description", state: "done", stateWords: "Done", open: false,
    updatedAt: "2026-11-20T07:16:41Z", closer: { actor: hermes, provenance: "transport:v1", reason: "no-follow-on" } };
  assert.equal(endedWhoHtml(item), '<span title="hermes@bakery">hermes</span>');
  // Home's Latest line for this item is checked in a browser: test/browser/home.html.
  assert.equal(endedWhoHtml({ ...item, closer: { ...item.closer, provenance: null } }), '<span class="muted">not recorded</span>');
});

test("Core's human terminal seats aren't named as agents; a proven daemon@kernel is OpenRig", () => {
  for (const a of ["human@kernel", "human-sam@host", "human-maya@kernel"]) assert.equal(actorWords(classify(a), "transport:v1"), "someone", a);
  assert.equal(actorWords(classify("daemon@kernel"), "transport:v1"), "OpenRig");
  assert.equal(actorWords(classify("daemon@kernel"), "claimed:v1"), "someone", "a claimed daemon isn't OpenRig");
  assert.equal(actorWords(classify("human-ops@nwx"), "transport:v1"), "human-ops", "only Core's own human seats, on kernel or host");
});
