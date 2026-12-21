// Core's network hub stores a request's summary as "From <address> via network hub: <task>" (0.8.2: <pod-seat>@<rig>@<location>).
// Work's title is the task; under it, "From <network agent name> via the network": the network read's name, else the address's pod-seat
// (the hub's own name for it), else "From the network". The address rides beside the name (network.fromAddress, which a page shows muted
// or in the name's tooltip), never in a title or body, and a read that later learns the name names it (looked up on every read, never stored).
import test from "node:test"; import assert from "node:assert/strict";
import { toItem, networkTitle, displaySummary } from "../server/places/lib/items.mjs";
import { table as tableTpl, netFromWords } from "../web/places/work/view.mjs";
import { toHtml } from "./browser/tpl-string.mjs";   // The one template-to-string helper
// These Work helpers return lit-html templates; the tests read the HTML they draw as text.
const table = (...a) => toHtml(tableTpl(...a));
const ctx = { href: (t) => "/x" + encodeURIComponent(JSON.stringify(t)) };
const HUB = "research-lead@northwind@host-1a2b3c4d";
const row = { qitemId: "qitem-net-00000000000000000008", summary: `From ${HUB} via network hub: Make one small useful Northwind app change and build a branch preview`,
  state: "pending", sourceSession: "daemon@kernel", destinationSession: "workshop-lead@nwx", tags: [], tsUpdated: "2026-11-20T22:00:00Z" };

test("the title is the task; the sender is a name from the network read, else its address's pod-seat; the address only beside the name", () => {
  let names = new Map();
  const who = { netName: (s) => names.get(s) ?? null };
  const a = toItem(row, { who });
  assert.equal(a.title, "Make one small useful Northwind app change and build a branch preview");
  assert.deepEqual(a.network, { from: "research-lead", fromAddress: HUB }, "no network read: the pod-seat, as the hub names it, and its address");
  assert.equal(netFromWords(a.network), "From research-lead via the network");
  const { network: _n, ...rest } = a;
  assert.ok(!JSON.stringify(rest).includes(HUB) && !JSON.stringify(rest).includes("@northwind@"), "the address only beside the name, never in a title or body");
  assert.equal(netFromWords({ from: null }), "From the network");
  names = new Map([[HUB, "ChatGPT"]]);
  const b = toItem(row, { who });
  assert.deepEqual(b.network, { from: "ChatGPT", fromAddress: HUB }, "a later read that knows the name names it");
  assert.equal(netFromWords(b.network), "From ChatGPT via the network");
  // A name that is itself an address is never shown: the pod-seat is.
  assert.deepEqual(networkTitle(row.summary, { netName: () => HUB }), { title: "Make one small useful Northwind app change and build a branch preview", from: "research-lead", fromAddress: HUB });
  // Other titles are unchanged.
  assert.equal(toItem({ ...row, summary: "Fix the banner" }, { who }).network, undefined);
  assert.equal(networkTitle("From me via network hub: x"), null, "only a hub seat address");
  // Only Core's connector's own rows (qitem-net-<20 hex>, from daemon@kernel) read as network requests; any other row with the
  // same words keeps its title as written, so it can't borrow a network agent's name.
  names = new Map([[HUB, "ChatGPT"]]);
  for (const other of [{ ...row, qitemId: "qitem-20261120220000-0123456789abcdef" }, { ...row, sourceSession: "workshop-lead@nwx" }, { ...row, qitemId: "qitem-net-xyz" }]) {
    const o = toItem(other, { who });
    assert.equal(o.network, undefined, other.qitemId + " " + other.sourceSession);
    assert.equal(o.title, row.summary.replace(HUB, "research-lead"), "its title is as written, with the network address read as its name");
  }
});

test("Work's table shows the task with the network line under it: the agent's name, its address in the name's tooltip", () => {
  const item = { ...toItem(row, { who: { netName: () => "ChatGPT" } }), stateWords: "Waiting", open: true };
  const h = table([item], ctx);
  assert.match(h, /Make one small useful Northwind app change and build a branch preview<\/b>/);
  assert.match(h, new RegExp(`<span class="sub">From <span title="${HUB}" data-agent-address="${HUB}">ChatGPT</span> via the network</span>`));
  assert.equal(h.split(HUB).length - 1, 2, "the address only in the name's tooltip, never as words");
  // A request this Studio sent: To keeps the name, the address in its tooltip; no address known, the name alone.
  const sent = { id: "q-out", title: "Review", network: { from: null, to: "Ada", toAddress: "ada-claude1@chats@claude" }, stateWords: "Waiting", open: true, assignee: { kind: "agent", name: "Ada" } };
  assert.match(table([sent], ctx), /Sent to <span title="ada-claude1@chats@claude" data-agent-address="ada-claude1@chats@claude">Ada<\/span> through the network/);
  assert.match(table([{ ...sent, network: { from: null, to: "Ada" } }], ctx), /Sent to <span>Ada<\/span> through the network/);
  assert.doesNotMatch(table([{ ...sent, network: { from: null, to: "Ada", toAddress: "ada@n-net7f3a9c" } }], ctx), /@n-/, "never the flat form");
});

// Core's connector writes a header line into the BODY with both hub seats, and with no task text a summary with no colon.
const OURS = "workshop-lead@nwx@host-abcd1234";
const coreBody = `From ${HUB} through the network hub https://hub.example.net/n/example01/mcp, as ${OURS} (hub item qitem-20261120220000-0123456789abcdef)\n\nMake one small useful Northwind app change and build a branch preview.\nReply here when it's built.`;
test("no hub address reaches any page: Core's body header, a no-colon summary, a successor's copied header, the Agents surfaces", () => {
  const a = toItem({ ...row, body: coreBody }, { who: {} });
  const { network: net, ...rest } = a;
  assert.equal(net.fromAddress, HUB, "the sender's address beside its name");
  assert.ok(!JSON.stringify(rest).includes(HUB) && !JSON.stringify(a).includes(OURS), "no address in the title or body, and never this Studio's own seat");
  assert.ok(!a.body.includes("through the network hub"), "Core's header line is dropped");
  assert.match(a.body, /^\nMake one small useful Northwind app change/);
  const bare = toItem({ ...row, summary: `From ${HUB} via network hub`, body: coreBody }, { who: {} });
  assert.equal(bare.title, "A network request"); assert.deepEqual(bare.network, { from: "research-lead", fromAddress: HUB });
  // A successor handed on without a new body copies Core's header, under an ordinary id: no network title, but no address either.
  const succ = toItem({ ...row, qitemId: "qitem-20261120230000-0123456789abcdef", sourceSession: "workshop-lead@nwx", summary: `From ${HUB} via network hub: Make it`, body: coreBody }, { who: {} });
  assert.equal(succ.network, undefined, "only Core's connector rows read as network requests");
  assert.equal(succ.title, "From research-lead via network hub: Make it");
  assert.ok(!JSON.stringify(succ).includes(HUB) && !JSON.stringify(succ).includes(OURS));
  // The wall's working line and an agent's Work list (host.mjs) use the same words.
  assert.equal(displaySummary(row), "Make one small useful Northwind app change and build a branch preview");
  assert.equal(displaySummary({ ...row, summary: `From ${HUB} via network hub` }), "A network request");
  assert.equal(displaySummary({ qitemId: "qitem-x", summary: `Ask ${HUB} for the copy` }), "Ask research-lead for the copy");
  assert.equal(displaySummary({ qitemId: "qitem-x", summary: "Fix the banner" }), "Fix the banner");
  assert.equal(displaySummary({ qitemId: "qitem-x", summary: "Ask demo-agent@test@host-0f0f0f0f@net7f3a9c for the copy" }), "Ask demo-agent for the copy", "the four-part form too");
  assert.equal(displaySummary({ qitemId: "qitem-x", summary: "Ask cus-abc123-lead@northwind@host-1a2b3c4d." }), "Ask a network agent.", "an account id is never a name");
  // Cloud's placeholder isn't a name: the address's own pod-seat is.
  assert.deepEqual(networkTitle(row.summary, { netName: () => "Unnamed agent" }).from, "research-lead");
});

test("no network read to name the sender (a rebuilt Hosted box): the address's pod-seat names it; never an account id or a placeholder", () => {
  const seat = "claude-ai@chats@claude";
  const r = { ...row, summary: `From ${seat} via network hub: Question: view-only album link for a non-account viewer, and can it be revoked?` };
  const a = toItem(r, { who: {} });
  assert.deepEqual(a.network, { from: "claude-ai", fromAddress: seat });
  assert.equal(netFromWords(a.network), "From claude-ai via the network");
  assert.equal(a.title, "Question: view-only album link for a non-account viewer, and can it be revoked?");
  const { network: _n, ...rest } = a;
  assert.ok(!JSON.stringify(rest).includes(seat), "the address only beside the name");
  // A listed name still wins over the pod-seat.
  assert.deepEqual(toItem(r, { who: { netName: () => "Sam's Claude" } }).network, { from: "Sam's Claude", fromAddress: seat });
  // An account-prefixed pod-seat, a person's seat id, or a placeholder, stays unnamed; so does the old flat seat, which is gone.
  for (const s of ["cus-example0000001-northwind-research@northwind@host-1a2b3c4d", "person-y80thga5ehlagoh5@people@hub", "unnamed@chats@claude", "unnamed-agent@chats@claude",
    "claude-ai@n-netb0example00000000000000001"]) assert.deepEqual(networkTitle(`From ${s} via network hub: x`, {})?.from, null, s);
  assert.equal(networkTitle("From hermes@bots@host-1a2b3c4d via network hub", {}).from, "hermes", "no task text: still named");
  assert.equal(networkTitle(`From hermes@bots@host-1a2b3c4d@net7f3a9c via network hub: x`, {}).from, "hermes", "the four-part form too");
});
