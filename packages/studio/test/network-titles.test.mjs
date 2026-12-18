// Core's network hub stores a request's summary as "From <hub seat> via network hub: <task>".
// Work's title is the task; under it, "From <network agent name> via the network", else "From the network". The hub address never reaches
// the page, and a read that later learns the name names it (the name is looked up on every read, never stored).
import test from "node:test"; import assert from "node:assert/strict";
import { toItem, networkTitle, displaySummary } from "../server/places/lib/items.mjs";
import { table as tableTpl, netFromWords } from "../web/places/work/view.mjs";
import { toHtml } from "./browser/tpl-string.mjs";   // The one template-to-string helper
// These Work helpers return lit-html templates; the tests read the HTML they draw as text.
const table = (...a) => toHtml(tableTpl(...a));
const ctx = { href: (t) => "/x" + encodeURIComponent(JSON.stringify(t)) };
const HUB = "cus-example0000001-northwind-research@n-cus-example0000001";
const row = { qitemId: "qitem-net-00000000000000000008", summary: `From ${HUB} via network hub: Make one small useful Northwind app change and build a branch preview`,
  state: "pending", sourceSession: "daemon@kernel", destinationSession: "workshop-lead@nwx", tags: [], tsUpdated: "2026-11-20T22:00:00Z" };

test("the title is the task; the sender is a name from the network read, or unknown; the hub address is nowhere in the item", () => {
  let names = new Map();
  const who = { netName: (s) => names.get(s) ?? null };
  const a = toItem(row, { who });
  assert.equal(a.title, "Make one small useful Northwind app change and build a branch preview");
  assert.deepEqual(a.network, { from: null });
  assert.equal(netFromWords(a.network), "From the network");
  assert.ok(!JSON.stringify(a).includes("cus-"), "no hub address anywhere in the item");
  names = new Map([[HUB, "ChatGPT"]]);
  const b = toItem(row, { who });
  assert.deepEqual(b.network, { from: "ChatGPT" }, "a later read that knows the name names it");
  assert.equal(netFromWords(b.network), "From ChatGPT via the network");
  // A name that is itself an address is never shown.
  assert.deepEqual(networkTitle(row.summary, { netName: () => HUB }), { title: "Make one small useful Northwind app change and build a branch preview", from: null });
  // Other titles are unchanged.
  assert.equal(toItem({ ...row, summary: "Fix the banner" }, { who }).network, undefined);
  assert.equal(networkTitle("From me via network hub: x"), null, "only a hub seat address");
  // Only Core's connector's own rows (qitem-net-<20 hex>, from daemon@kernel) read as network requests; any other row with the
  // same words keeps its title as written, so it can't borrow a network agent's name.
  names = new Map([[HUB, "ChatGPT"]]);
  for (const other of [{ ...row, qitemId: "qitem-20261120220000-0123456789abcdef" }, { ...row, sourceSession: "workshop-lead@nwx" }, { ...row, qitemId: "qitem-net-xyz" }]) {
    const o = toItem(other, { who });
    assert.equal(o.network, undefined, other.qitemId + " " + other.sourceSession);
    assert.equal(o.title, row.summary.replace(HUB, "a network agent"), "its title is as written, with the hub address redacted");
  }
});

test("Work's table shows the task with the network line under it", () => {
  const item = { ...toItem(row, { who: { netName: () => "ChatGPT" } }), stateWords: "Waiting", open: true };
  const h = table([item], ctx);
  assert.match(h, /Make one small useful Northwind app change and build a branch preview<\/b>/);
  assert.match(h, /<span class="sub">From ChatGPT via the network<\/span>/);
  assert.ok(!h.includes("cus-"));
});

// Core's connector writes a header line into the BODY with both hub seats, and with no task text a summary with no colon.
const OURS = "cus-aaaaaaaa01-lead@n-cus-example0000001";
const coreBody = `From ${HUB} through the network hub https://network-mcp.openrig.ai/n/example01/mcp, as ${OURS} (hub item qitem-20261120220000-0123456789abcdef)\n\nMake one small useful Northwind app change and build a branch preview.\nReply here when it's built.`;
test("no hub address reaches any page: Core's body header, a no-colon summary, a successor's copied header, the Agents surfaces", () => {
  const a = toItem({ ...row, body: coreBody }, { who: {} });
  assert.ok(!JSON.stringify(a).includes("n-cus-"), "the item has no hub address anywhere");
  assert.ok(!a.body.includes("through the network hub"), "Core's header line is dropped");
  assert.match(a.body, /^\nMake one small useful Northwind app change/);
  const bare = toItem({ ...row, summary: `From ${HUB} via network hub`, body: coreBody }, { who: {} });
  assert.equal(bare.title, "A network request"); assert.deepEqual(bare.network, { from: null });
  // A successor handed on without a new body copies Core's header, under an ordinary id: no network title, but no address either.
  const succ = toItem({ ...row, qitemId: "qitem-20261120230000-0123456789abcdef", sourceSession: "workshop-lead@nwx", summary: `From ${HUB} via network hub: Make it`, body: coreBody }, { who: {} });
  assert.equal(succ.network, undefined, "only Core's connector rows read as network requests");
  assert.equal(succ.title, "From a network agent via network hub: Make it");
  assert.ok(!JSON.stringify(succ).includes("n-cus-"));
  // The wall's working line and an agent's Work list (host.mjs) use the same words.
  assert.equal(displaySummary(row), "Make one small useful Northwind app change and build a branch preview");
  assert.equal(displaySummary({ ...row, summary: `From ${HUB} via network hub` }), "A network request");
  assert.equal(displaySummary({ qitemId: "qitem-x", summary: `Ask ${HUB} for the copy` }), "Ask a network agent for the copy");
  assert.equal(displaySummary({ qitemId: "qitem-x", summary: "Fix the banner" }), "Fix the banner");
  assert.equal(displaySummary({ qitemId: "qitem-x", summary: "Ask demo-agent@n-test01 for the copy" }), "Ask a network agent for the copy", "another hub rig too");
  // Cloud's placeholder isn't a name.
  assert.deepEqual(networkTitle(row.summary, { netName: () => "Unnamed agent" }).from, null);
});

test("no network read to name the sender (a rebuilt Hosted box): the seat's own slug names it; never an account id or a placeholder", () => {
  const seat = "claude-ai@n-netb0example00000000000000001";
  const r = { ...row, summary: `From ${seat} via network hub: Question: view-only album link for a non-account viewer, and can it be revoked?` };
  const a = toItem(r, { who: {} });
  assert.deepEqual(a.network, { from: "claude-ai" });
  assert.equal(netFromWords(a.network), "From claude-ai via the network");
  assert.equal(a.title, "Question: view-only album link for a non-account viewer, and can it be revoked?");
  assert.ok(!JSON.stringify(a).includes("netb0zew"), "the hub address stays off the page");
  // A listed name still wins over the slug.
  assert.deepEqual(toItem(r, { who: { netName: () => "Sam's Claude" } }).network, { from: "Sam's Claude" });
  // An account-prefixed seat, or a placeholder slug, stays unnamed.
  for (const s of ["cus-example0000001-northwind-research@n-cus-example0000001", "unnamed@n-netb0", "unnamed-agent@n-netb0"])
    assert.deepEqual(networkTitle(`From ${s} via network hub: x`, {})?.from, null, s);
  assert.equal(networkTitle(`From hermes@n-netb0zew via network hub`, {}).from, "hermes", "no task text: still named");
});
