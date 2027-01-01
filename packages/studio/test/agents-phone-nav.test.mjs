// An agent's page on a phone: "‹ Agents" back to the list the agent sits in, and a native select to switch to another agent of that list,
// both at the top of the header (phone-nav.mjs). The list is the tree's own model; these check the link, the options, the current one
// selected and that a choice goes through the router. The drawing in the real frame, at 390 px, is test/browser/agent-phone.html.
import test from "node:test";
import assert from "node:assert/strict";
import { switchOptions, phoneNavTpl, switchTo } from "../web/places/agents/phone-nav.mjs";
import { buildModel } from "../web/places/agents/locations.mjs";
import { headTpl, crumbsOf, PWORDS } from "../web/places/agents/agent-page.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const seat = (name, rig, pod, extra = {}) => ({ id: `${name}@${rig}`, name, rig, pod, app: "claude-code", state: "running", capabilities: { conversation: true }, ...extra });
const ROSTER = [seat("reviewer", "team", "dev"), seat("lead", "team", "lead"), seat("builder", "team", "dev")];
const PEER = { machine: { id: "peer", name: "Peer" }, agents: [{ id: "m:peer:worker@ops", seat: "worker@ops", name: "worker", rig: "ops", pod: "run", app: "codex", state: "running" }] };
const NET = { agents: [{ id: "planner", name: "Planner", app: "claude" }, { id: "reader", name: "Reader", app: "claude" }] };
const model = (o = {}) => buildModel({ hereName: "My Mac", agents: ROSTER, others: [PEER], net: NET, ...o });
const names = (groups) => groups.flatMap((g) => g.items.map((x) => x.name));

test("the options: this machine's agents by name, the agent open now among them; not another location's", () => {
  const g = switchOptions(model(), "here", { id: "builder@team", name: "builder" });
  assert.deepEqual(names(g), ["builder", "lead", "reviewer"]);
  assert.deepEqual(g.map((x) => x.label), [""], "one rig: no group heading");
  assert.ok(!names(g).includes("worker") && !names(g).includes("Planner"), "the paired machine's and the network's agents are their own lists");
});

test("the options: a paired machine's agents, and a network agent's place's", () => {
  assert.deepEqual(names(switchOptions(model(), "m:peer", { id: "m:peer:worker@ops", name: "worker" })), ["worker"]);
  const net = switchOptions(model(), "chat", { id: "net:planner", name: "Planner" });
  assert.deepEqual(names(net), ["Planner", "Reader"]);
  assert.deepEqual(net.flatMap((x) => x.items.map((i) => i.id)), ["net:planner", "net:reader"], "each option is the agent's own address");
});

test("the options: grouped by rig when the location has more than one", () => {
  const g = switchOptions(model({ agents: [...ROSTER, seat("scout", "lab", "field")] }), "here", { id: "lead@team", name: "lead" });
  assert.deepEqual(g.map((x) => x.label), ["lab", "team"]);
  assert.deepEqual(names(g), ["scout", "builder", "lead", "reviewer"]);
});

test("the options: the agent open now is listed first while the tree hasn't got it, and the tree's place for it wins over the page's guess", () => {
  const early = switchOptions(buildModel({ hereName: "My Mac" }), "here", { id: "builder@team", name: "builder" });
  assert.deepEqual(early, [{ label: "", items: [{ id: "builder@team", name: "builder" }] }]);
  // A network agent the page placed under Chat agents that the tree already put on its machine: the machine's list.
  const placed = switchOptions(model(), "elsewhere", { id: "builder@team", name: "builder" });
  assert.deepEqual(names(placed), ["builder", "lead", "reviewer"]);
});

test("the row: '‹ Agents' to the list, and the labelled switcher with the current agent selected", () => {
  const groups = switchOptions(model(), "here", { id: "lead@team", name: "lead" });
  const h = toHtml(phoneNavTpl({ back: "/agents?in=loc%3Ahere", groups, current: "lead@team", onPick: () => {} }));
  assert.match(h, /<a class="v2a-up" href="\/agents\?in=loc%3Ahere" data-phone-up><span aria-hidden="true">‹<\/span>Agents<\/a>/);
  assert.match(h, /<select data-phone-switch aria-label="Switch agent">/);
  assert.match(h, /<option value="lead@team" selected="">lead<\/option>/);
  assert.equal((h.match(/ selected/g) ?? []).length, 1, "one option selected");
  assert.match(h, /<option value="builder@team">builder<\/option>/);
  assert.match(h, /v2a-switchface" aria-hidden="true">Switch agent/, "its face says what it does; the select is what a screen reader hears");
  const grouped = toHtml(phoneNavTpl({ back: "/agents", groups: [{ label: "lab", items: [{ id: "a@lab", name: "a" }] }, { label: "team", items: [{ id: "b@team", name: "b" }] }], current: "b@team", onPick: () => {} }));
  assert.match(grouped, /<optgroup label="lab"><option value="a@lab">a<\/option><\/optgroup><optgroup label="team"><option value="b@team" selected="">b<\/option><\/optgroup>/);
});

test("the row: an agent alone in its list gets the way back and no switcher", () => {
  const h = toHtml(phoneNavTpl({ back: "/agents?in=loc%3Am%3Apeer", groups: switchOptions(model(), "m:peer", { id: "m:peer:worker@ops", name: "worker" }), current: "m:peer:worker@ops", onPick: () => {} }));
  assert.match(h, /data-phone-up/); assert.doesNotMatch(h, /<select/);
});

test("switching opens the other agent through the router, on the same tab", () => {
  const went = [], ctx = { go: (to) => went.push(to), href: (t) => `/agents/${encodeURIComponent(t.agent)}${t.tab ? `?tab=${t.tab}` : ""}` };
  switchTo(ctx, "reviewer@team", "term"); switchTo(ctx, "net:reader", "conv"); switchTo(ctx, "m:peer:worker@ops");
  assert.deepEqual(went, ["/agents/reviewer%40team?tab=term", "/agents/net%3Areader", "/agents/m%3Apeer%3Aworker%40ops"]);
});

test("the header holds the row's slot first, a phone-only part; the breadcrumb no longer repeats Agents", () => {
  const ctx = { lead: "lead@team", switcher: null };
  const h = toHtml(headTpl(seat("builder", "team", "dev"), ctx, { APP: { "claude-code": "Claude Code" }, mark: "", pinned: false }));
  assert.match(h, /<div class="v2a-headtext"><div class="v2a-phonenav v2-phone-only" data-phone-nav><\/div><div id="acrumbs"><\/div>/);
  assert.doesNotMatch(toHtml(crumbsOf(seat("builder", "team", "dev"), ctx)), new RegExp(`>${PWORDS.agents}<`));
  assert.equal(PWORDS.switchAgent, "Switch agent");
});
