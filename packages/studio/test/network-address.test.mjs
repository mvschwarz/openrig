// A network agent's address, pod-seat@rig@location (advisor-lead@kernel@cloud1, name-claude1@chats@claude), everywhere Studio shows a
// network agent, matching the network web app: the page's link, the head's line, About's first row with Copy, a card's line, Work's
// tooltip and drawer, Needs you's From line, People's chip tooltip. Byte-exact, never lowercased; the flat <slug>@n-<id> never shown.
// Underneath, Studio keys the agent by its join-issued connection (an opaque id), so a rename keeps its page state.
// This machine's own seats keep their names. Invented fixtures only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { NETWORK_ADDRESS, shownAddress, ADDRESS_WORDS, COPIED_MS } from "../web/places/agents/address.mjs";
import { addressLine, cardAddress, addressAfter, nameWithAddress, addressField, copyAddress } from "../web/places/agents/address-view.mjs";
import { personCard, peopleOf } from "../web/places/people/index.mjs";
import { netFromHtml, netFromWords } from "../web/places/work/view.mjs";
import agentsPlace, { networkAboutRows, networkList, netHref, netRowKey, netRowKeeper, netAgentOf, netAddressKey, followAddress } from "../web/places/agents/index.mjs";
import { buildModel } from "../web/places/agents/locations.mjs";
import { cardTpl } from "../web/places/agents/views.mjs";
import { projectNetworkAgents } from "../server/host.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const A = "advisor-lead@kernel@cloud1", CHAT = "name-claude1@chats@claude", CAPS = "tester-lead@workshop@HostSeven";

test("the address rule: three parts, four with a network id, or the two-part pod-seat@rig; never the flat <slug>@n-<id>", () => {
  for (const a of [A, CHAT, CAPS, "dev-coder@claudecode", `${A}@net0b1c2d`]) assert.equal(shownAddress(a), a, a);
  // Red before: name-claude1@n-net7f3a9c passed the roster rule as a two-part pod-seat@rig.
  for (const a of ["name-claude1@n-net7f3a9c", "lead@n-cus-aaaaaaaa01", "advisor-lead", "person:owner", "", null, 7]) assert.equal(shownAddress(a), "", String(a));
  assert.ok(!NETWORK_ADDRESS.test("name-claude1@n-net7f3a9c"), "the old flat seat is never an address");
  assert.equal(shownAddress(CAPS), CAPS, "byte-exact: a location's capitals are kept, never lowercased");
});

test("the address words are final: Address, Copy, Copied (for 2 s)", () => {
  assert.deepEqual({ ...ADDRESS_WORDS }, { address: "Address", copy: "Copy", copied: "Copied" });
  assert.equal(COPIED_MS, 2000);
});

test("the agent is keyed by its connection's opaque id; the address is what's shown, and the page's link names it", async () => {
  // The host passes each agent through by its opaque id, with its address beside it to show (never the flat form).
  const listed = projectNetworkAgents([{ id: "opaqueid0123456789abcd", address: A, name: "Advisor" }, { id: "otherid0123456789abcde", address: "name-claude1@n-net7f3a9c", name: "Old" },
    { id: A, address: A, name: "By address" }]);
  assert.deepEqual(listed.map((a) => [a.id, a.address]), [["opaqueid0123456789abcd", A], ["otherid0123456789abcde", undefined]], "an address is never an id");
  // The page's links carry the address once a list names it (net:<id> -> net:<address>), and the sidebar maps it back to the row's id.
  const ID = "kQ2m9Zp1Xr7Lb4Hc8Nd0Ts";
  await networkList({ api: async () => ({ network: { id: "net0b1c2d" }, agents: [{ id: ID, address: A, name: "Advisor" }] }) });
  assert.equal(netHref(`net:${ID}`), `net:${A}`);
  assert.equal(agentsPlace.href({ agent: `net:${ID}`, tab: "about" }), `/${encodeURIComponent(`net:${A}`)}?tab=about`);
  assert.equal(netRowKey(`net:${A}`), `net:${ID}`);
  assert.equal(netHref("builder@team"), "builder@team", "this machine's own agents link as before");
  // Renamed (same connection, so the same id): the links carry the new address, and the old one names no agent (the page's not-found state;
  // no redirect, no alias).
  const renamed = { network: { id: "net0b1c2d" }, agents: [{ id: ID, address: "advisor-lead@kernel@cloud2", name: "Advisor" }] };
  await networkList({ api: async () => renamed });
  assert.equal(netHref(`net:${ID}`), "net:advisor-lead@kernel@cloud2");
  assert.equal(netRowKey(`net:${A}`), `net:${A}`, "the old address maps to no row");
  assert.equal(netAgentOf(renamed, A), null);
  assert.equal(netAgentOf(renamed, "advisor-lead@kernel@cloud2")?.id, ID);
  assert.ok(netAddressKey(A) && !netAddressKey(ID), "an address in the page's link, or Studio's own id");
  // The link back to the network's page names the agent by its address (?view=agents&agent=<address>), never a slug or Studio's id.
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /networkAgentLink\(\{ network: netPage, seat: a\.address \?\? "",/);
  assert.match(src, /<div class="agentview v2a" data-agent-page=\$\{a\.address \?\? id\}>/);
  assert.match(src, /<form class="box" id="nreq">/, "the composer carries no typed address: a send goes by the agent's id");
});

// A rename while the page is open (same connection, so the same id): everything that names the agent by its address follows the new one.
// The tabs and the way back are drawn once, so they're relinked in place.
test("renamed while its page is open: the head's line, the page's key, its tabs and its way back carry the new address", () => {
  const node = (attrs = {}, text = "") => ({ attrs: { ...attrs }, textContent: text, removed: false,
    getAttribute(k) { return this.attrs[k] ?? null; }, setAttribute(k, v) { this.attrs[k] = v; }, remove() { this.removed = true; } });
  const pageOf = (withBack = true) => {
    const nodes = { line: node({}, A), page: node({ "data-agent-page": A }), tabs: ["conv", "work", "about"].map((t) => node({ "data-tab": t, href: `/agents/net:${A}?tab=${t}` })),
      back: withBack ? node({ href: `https://site.example/account?view=agents&agent=${A}` }) : null, code: node({}, A), copy: node({ "data-copy-address": A }, "Copy") };
    const field = { querySelector: (q) => ({ code: nodes.code, "[data-copy-address]": nodes.copy })[q] ?? null };
    const el = { querySelector: (q) => ({ "[data-agent-address]": nodes.line, "[data-agent-page]": nodes.page, "[data-network-agent-link]": nodes.back, "[data-address-field]": field })[q] ?? null,
      querySelectorAll: (q) => (q === ".v2a-tabs [data-tab]" ? nodes.tabs : []) };
    return { el, nodes };
  };
  const NEW = "advisor-lead@kernel@node2";
  const links = { tabHref: (t) => `/agents/net:${NEW}?tab=${t}`, refHref: (ref) => `/agents/net:${NEW}?ref=${ref}`, backHref: () => `https://site.example/account?view=agents&agent=${NEW}` };
  const { el, nodes } = pageOf();
  followAddress(el, NEW, links);
  assert.equal(nodes.line.textContent, NEW);
  assert.equal(nodes.page.getAttribute("data-agent-page"), NEW);
  // Red before: the tabs and the way back kept the old address, which names no agent now (or another one).
  assert.deepEqual(nodes.tabs.map((t) => t.getAttribute("href")), ["conv", "work", "about"].map((t) => `/agents/net:${NEW}?tab=${t}`));
  assert.equal(nodes.back.getAttribute("href"), `https://site.example/account?view=agents&agent=${NEW}`);
  // About's Address shows the new address, and its Copy copies it (red before: both kept the old one).
  assert.deepEqual([nodes.code.textContent, nodes.copy.getAttribute("data-copy-address"), nodes.copy.textContent], [NEW, NEW, "Copy"]);
  // An address the network page can't be opened by: no way back, never the old one.
  const none = pageOf();
  followAddress(none.el, NEW, { ...links, backHref: () => "" });
  assert.equal(none.nodes.back.removed, true);
  // What isn't an address changes nothing.
  const same = pageOf();
  for (const bad of ["name-claude1@n-net7f3a9c", "", undefined]) followAddress(same.el, bad, links);
  assert.deepEqual([same.nodes.line.textContent, same.nodes.page.getAttribute("data-agent-page"), same.nodes.tabs[1].getAttribute("href")], [A, A, `/agents/net:${A}?tab=work`]);
  // The page follows the roster by its id and relinks by the address the roster gives now, on every tab: the follower starts before
  // About and Work return (in a real browser: test/browser/network-address.mjs renames the agent while each is open).
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /followAddress\(el, now\.address, \{ tabHref: \(t\) => ctx\.href\(\{ agent: `net:\$\{now\.address\}`, tab: t \}\),\s*refHref: \(ref\) => ctx\.href\(\{ agent: `net:\$\{now\.address\}`, tab: "conv", ref \}\),\s*backHref: \(\) => networkAgentLinkHref\(\{ network: netPage, seat: now\.address, section: tab \}\) \}\);/);
  const view = src.slice(src.indexOf("export async function networkAgent("));
  const starts = view.indexOf("headTimer = setTimeout(followHead, 2000)");
  assert.ok(starts > 0 && starts < view.indexOf('if (tab === "about")') && starts < view.indexOf('if (tab === "work")'), "the roster follower starts before About and Work return");
  assert.match(view, /<a href=\$\{ctx\.href\(\{ agent: "net:" \+ id, tab: "conv", ref: q\.id \}\)\} data-net-ref=\$\{q\.id\}>/, "Work's item links are relinked too");
});

test("the sidebar keeps the open agent's row marked for the visit once found, through a rename; unfound, it asks again", async () => {
  const ID = "s1d3barId0123456789abc", NEW = "advisor-lead@kernel@node2";
  // One reader per visit (a page render's ctx.api); every read of it answers the agent where it is then.
  let at = NEW;
  const visit = { api: async () => ({ network: { id: "net0b1c2d" }, agents: [{ id: ID, address: at, name: "Advisor" }] }) };
  // Unfound at first (no list read yet names it): the link's key as it is, and asked again on the next draw.
  await networkList(visit);
  const rowKey = netRowKeeper(`net:${A}`, visit.api);
  assert.equal(rowKey(), `net:${A}`);
  at = A; await networkList(visit, { maxAgeMs: 0 });
  assert.equal(rowKey(), `net:${ID}`, "found once this visit's list names the address");
  // Red before: renamed while the page is open, the old address mapped to no row, and the sidebar marked none.
  at = NEW; await networkList(visit, { maxAgeMs: 0 });
  assert.equal(netRowKey(`net:${A}`), `net:${A}`, "the old address names no row now");
  assert.equal(rowKey(), `net:${ID}`, "the row found stays marked");
  const views = fs.readFileSync(new URL("../web/places/agents/views.mjs", import.meta.url), "utf8");
  assert.match(views, /const rowKey = netRowKeeper\(sel\.agent, ctx\.api\);\n\s*const draw = \(\) => \{[^\n]*\{ \.\.\.sel, agent: rowKey\(\) \}/);
});

test("the sidebar pins a row only from this visit's own list: an earlier visit's may give the address to another agent now", async () => {
  const OLD_HOLDER = "0ldH0lderId0123456789a", NOW_HOLDER = "n0wH0lderId0123456789a";
  // An earlier visit's list: the address was another agent's then.
  await networkList({ api: async () => ({ network: { id: "net0b1c2d" }, agents: [{ id: OLD_HOLDER, address: A, name: "Before" }] }) });
  const visit = { api: async () => ({ network: { id: "net0b1c2d" }, agents: [{ id: NOW_HOLDER, address: A, name: "Now" }] }) };
  const rowKey = netRowKeeper(`net:${A}`, visit.api);
  assert.equal(rowKey(), `net:${OLD_HOLDER}`, "the first draw marks what's known, before this visit's list answers");
  await networkList(visit);
  // Red before: the first draw pinned the earlier holder for the whole visit.
  assert.equal(rowKey(), `net:${NOW_HOLDER}`, "this visit's list decides, and its row is kept");
  await networkList({ api: async () => ({ network: { id: "net0b1c2d" }, agents: [{ id: OLD_HOLDER, address: A, name: "Before" }] }) });
  assert.equal(rowKey(), `net:${NOW_HOLDER}`, "kept for the visit once this visit's list found it");
});

test("the agent page's head: the title, then the address alone on a muted monospace line", () => {
  assert.equal(toHtml(addressLine(A)), `<p class="v2a-address or-address" data-agent-address>${A}</p>`);
  assert.equal(toHtml(addressLine("name-claude1@n-net7f3a9c")), "", "never the flat form");
  assert.equal(toHtml(addressLine(undefined)), "", "no address (this machine's own seat): no line");
  const css = fs.readFileSync(new URL("../web/shell/studio.css", import.meta.url), "utf8");
  assert.match(css, /\.or-address\{color:var\(--or-muted\);font:[^}]*var\(--or-mono\)/, "muted monospace");
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /\$\{crumbs\}\$\{title\}\$\{addressLine\(a\.address\)\}<p class="v2a-sub" data-subline>/, "under the title, before the sub line");
});

test("About's first row is Address: the kit's or-field-copy, the address as code and Copy, which reads Copied for 2 s", async (t) => {
  const rows = networkAboutRows({ id: A, address: A, name: "Advisor", app: "openrig" }, { network: "Bench" });
  assert.equal(rows[0][0], "Address");
  const field = toHtml(rows[0][1]);
  assert.match(field, new RegExp(`^<div class="or-field-copy" data-address-field><code>${A}</code><button class="or-btn small" type="button" data-copy-address="${A}" aria-live="polite">Copy</button></div>$`));
  assert.equal(rows[1][0], "App", "the kit's rows follow");
  assert.notEqual(networkAboutRows({ id: "x", name: "No address" })[0][0], "Address", "no address: no row");
  assert.equal(toHtml(addressField("lead@n-net7f3a9c")), "");
  // The click: copied, "Copied", then "Copy" again after 2 s.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let copied = "";
  const button = { textContent: "Copy", getAttribute: (k) => (k === "data-copy-address" ? A : null) };
  assert.equal(await copyAddress({ currentTarget: button }, { clipboard: { writeText: async (v) => { copied = v; } } }), true);
  assert.deepEqual([copied, button.textContent], [A, "Copied"]);
  t.mock.timers.tick(1999); assert.equal(button.textContent, "Copied");
  t.mock.timers.tick(1); assert.equal(button.textContent, "Copy");
  // A refused clipboard leaves the words as they were.
  const quiet = { textContent: "Copy", getAttribute: () => A };
  assert.equal(await copyAddress({ currentTarget: quiet }, { clipboard: { writeText: async () => { throw new Error("denied"); } } }), false);
  assert.equal(quiet.textContent, "Copy");
});

test("a card shows the address under the name, muted, with no label, keyed by the agent's id; this machine's own card has none", () => {
  const ID = "c4rdId0123456789abcdEF";
  // The page's model keys a network row by its id (net:<id>) and carries its address for the card; this machine's own rows have none.
  const model = buildModel({ hereName: "box", net: { network: { id: "net0b1c2d", name: "Bench" }, agents: [{ id: ID, address: CHAT, name: "Ada", app: "claude" }] }, owner: false });
  const net = model.locations.flatMap((l) => l.rows).find((r) => r.net);
  assert.deepEqual([net.id, net.address], [`net:${ID}`, CHAT]);
  const ctx = { href: (r) => `/agents/${encodeURIComponent(r.agent ?? "")}` };
  const row = (over) => ({ ...net, kind: "idle", cls: "idle", words: "Idle", line: "", ...over });
  const h = toHtml(cardTpl(row({}), ctx, "Chat agents", "default"));
  assert.match(h, new RegExp(`data-agent="net:${ID}"`), "keyed by its id");
  assert.match(h, new RegExp(`<span class="or-cover-text">Ada</span></a><div class="or-agent-card-address or-address" data-card-address>${CHAT}</div><div class="or-agent-card-meta">`));
  assert.doesNotMatch(h, /Address/, "no label");
  assert.doesNotMatch(toHtml(cardTpl(row({ id: "builder@team", address: undefined, net: false, loc: "here" }), ctx, "This computer", "default")), /data-card-address/);
  assert.equal(toHtml(cardAddress("name-claude1@n-net7f3a9c")), "");
});

test("Work: From and To keep names with the address in the tooltip; the item page shows it muted after the name", () => {
  assert.equal(toHtml(netFromHtml({ from: "Advisor", fromAddress: A })), `From <span title="${A}" data-agent-address="${A}">Advisor</span> via the network`);
  assert.equal(toHtml(netFromHtml({ from: null, to: "Ada", toAddress: CHAT })), `Sent to <span title="${CHAT}" data-agent-address="${CHAT}">Ada</span> through the network`);
  assert.equal(toHtml(netFromHtml({ from: "Advisor" })), "From <span>Advisor</span> via the network", "no address known: the name alone");
  assert.equal(toHtml(netFromHtml({ from: null })), netFromWords({ from: null }));
  assert.equal(toHtml(nameWithAddress("Old", "old@n-net7f3a9c")), "<span>Old</span>", "never the flat form, even in a tooltip");
  assert.equal(toHtml(addressAfter(A)), ` <span class="or-address" data-agent-address>${A}</span>`);
  const src = fs.readFileSync(new URL("../web/places/work/index.mjs", import.meta.url), "utf8");
  assert.match(src, /netFromWords\(same \? \{ \.\.\.i\.network, \[same\.dir\]: same\.net \} : i\.network\)\}\$\{\s*addressAfter\("to" in i\.network \? i\.network\.toAddress : i\.network\.fromAddress\)\}<\/p>/);
  assert.match(src, /nameWithAddress\(name, q\.agentAddress\)/, "Sent: the agent's name, its address in the tooltip");
  // Work's links to the agent stay keyed by its id (net:<id>); the place's href turns them into its address.
  assert.match(src, /ctx\.href\(\{ agent: "net:" \+ q\.agentId, tab: "conv", ref: q\.id \}\)/);
});

test("People: a network agent's chip has its address as its tooltip; this machine's agents keep their names", () => {
  const ID = "p30pl3Id0123456789abcd";
  const model = buildModel({ hereName: "box", net: { network: { id: "net0b1c2d", name: "Bench" }, agents: [{ id: ID, address: CHAT, name: "Ada", app: "claude", owner: { label: "Rosa", role: "member" } }] }, owner: false });
  const rosa = peopleOf({ model }).find((p) => p.name === "Rosa");
  const h = toHtml(personCard(rosa, { href: (r) => `/agents/${encodeURIComponent(r.agent ?? "")}` }));
  assert.match(h, new RegExp(`<a class="or-chip" href="/agents/${encodeURIComponent(`net:${ID}`)}" title="${CHAT}" data-agent-address="${CHAT}">`));
  const local = toHtml(personCard({ key: "you", name: "Sam", you: true, role: "", email: "", count: 1, locations: [], agents: [{ id: "builder@team", name: "builder", app: "" }] }, { href: () => "/x" }));
  assert.doesNotMatch(local, /title=|data-agent-address/);
});

test("the flat <slug>@n-<id> is never shown: not by the page's pieces or the host's list", () => {
  const flat = "name-claude1@n-net7f3a9c";
  for (const tpl of [addressLine, cardAddress, addressAfter, addressField]) assert.equal(toHtml(tpl(flat)), "", tpl.name);
  assert.deepEqual(projectNetworkAgents([{ id: "opaqueid0123456789abcd", address: flat, name: "x" }])[0].address, undefined);
});

test("an item's network agent shows its address where it is now: the host's lookup by the row's connection reaches every place", async () => {
  const src = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  assert.match(src, /const netAddress = \(_session, connection\) => \{ try \{ return connection \? shownAddress\(net\?\.addressFor\?\.\(connection\)\) \|\| null : null; \}/);
  assert.match(src, /handle\(req, res, \{ path: pm\[2\] \?\? "\/", viewer: v, netName, netId, netAddress,/);
  for (const place of ["needs", "work", "home", "trust"]) {
    const p = fs.readFileSync(new URL(`../server/places/${place}.mjs`, import.meta.url), "utf8");
    assert.match(p, /requestContext\(\{ viewer, daemon, cfg, netName: args\?\.netName,[^)]*netAddress: args\?\.netAddress \}\)/, place);
  }
  const { toItem } = await import("../server/places/lib/items.mjs");
  const row = { qitemId: "qitem-net-00000000000000000009", sourceSession: "daemon@kernel", destinationSession: "builder@team", state: "pending",
    summary: `From ${A} via network hub: Which database?`, body: "Which database?", tags: [`network-requester-connection:con_advisor01`] };
  assert.equal(toItem(row, { who: { netAddress: (_s, c) => (c === "con_advisor01" ? "advisor-lead@kernel@cloud2" : null) } }).network.fromAddress, "advisor-lead@kernel@cloud2", "renamed: its address now");
  assert.equal(toItem(row, { who: {} }).network.fromAddress, undefined, "not listed now: no address, never the one the row recorded");
});

test("a network agent's group passes through when it's one of the kit's five, and nothing else does", async () => {
  const { projectNetworkAgents } = await import("../server/host.mjs");
  const [a, b, c] = projectNetworkAgents([{ id: "p1", name: "Claude Code Project 1", app: "claude", group: "coding" }, { id: "c1", name: "Trip planner", app: "claude" },
    { id: "x1", name: "Odd", app: "claude", group: "admin" }]);
  assert.equal(a.group, "coding"); assert.equal(b.group, undefined); assert.equal(c.group, undefined);
});
