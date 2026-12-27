// A Studio that shows a network's agents, including one with no machine of its own (a network-only Studio): a network agent its network
// reports working reads Working, as a local agent does; with info's machine: false there is no "This machine" location; About names every
// app the views know; and on a phone About's labels sit above their values. Invented fixtures only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { stateOf, buildModel, topologyOf, inFilter, stateCounts } from "../web/places/agents/locations.mjs";
import { networkAboutRows, netApp, noMachine, networkAgent, networkList } from "../web/places/agents/index.mjs";
import { modelOf, _forgetLast } from "../web/places/agents/views.mjs";
import { walkTopology } from "../web/kit/topology.mjs";
import { projectNetworkAgents } from "../server/host.mjs";
import { toHtml, fakeEl } from "./browser/tpl-string.mjs";

const now = Date.parse("2026-03-04T10:00:00Z");
const at = (mins) => new Date(now - mins * 60_000).toISOString();

test("a network agent its network reports working is Working, with the time it took the work, and counts as working", () => {
  const s = stateOf({ kind: "", net: true, last: at(30), activity: "working", lastActivity: at(3) }, now);
  assert.deepEqual(s, { kind: "working", cls: "working", line: "", words: "Working \u00b7 3 min" }, "the same words and timing a local agent gets");
  assert.equal(stateOf({ kind: "working", last: at(3) }, now).words, s.words, "a local agent's words, for comparison");
  assert.equal(stateOf({ kind: "", net: true, activity: "working" }, now).words, "Working", "no time known: no time said");
  // Everything else is as before: no activity, another activity, a disconnected agent, a stale list.
  assert.equal(stateOf({ kind: "", net: true, last: at(3) }, now).words, "Active \u00b7 3 minutes ago");
  assert.equal(stateOf({ kind: "", net: true, last: at(30), activity: "idle" }, now).kind, "idle");
  assert.equal(stateOf({ kind: "", net: true, connection: "disconnected", activity: "working" }, now).kind, "disconnected");
  assert.equal(stateOf({ kind: "", seen: true, seenAt: at(5), net: true, activity: "working" }, now).kind, "stale");

  // buildModel reads the page's own clock.
  const recent = new Date(Date.now() - 60_000).toISOString();
  const net = { ok: true, agents: [
    { id: "w1", name: "builder", app: "claude", lastCallAt: recent, activity: "working", lastActivity: new Date().toISOString() },
    { id: "q1", name: "quiet", app: "claude", lastCallAt: recent }] };
  const m = buildModel({ hereName: "box", agents: [], net });
  const row = (id) => m.rows.find((r) => r.id === `net:${id}`);
  assert.equal(row("w1").kind, "working"); assert.equal(row("w1").words, "Working \u00b7 now");
  assert.ok(inFilter(row("w1"), "working") && !inFilter(row("w1"), "other"), "under the Working chip, never Other");
  assert.equal(row("q1").kind, "active", "an agent with no reported activity keeps its words");
  assert.equal(stateCounts(m.rows).working, 1, "counted in working now");
});

// Control: one agent, the same words everywhere it shows. The list said "Working \u00b7 3 min" while the agent's own page said Active or Idle,
// both when it opened and in its two-second update (the page's header chip is updated in place).
const minsAgo = (m) => new Date(Date.now() - m * 60_000).toISOString();
/** Opens a network agent's page (About) on a fake roster; update(agent) changes the roster and runs the page's two-second update. */
async function agentPage(t, agent) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let roster = { ok: true, network: { id: "net0b1c2d", name: "Team" }, agents: [agent] };
  const api = async (u) => (u === "/api/studio/network" ? roster : { ok: false, why: "not read in this test" });
  const chip = { kind: "", words: "", replaceChildren(_dot, text) { this.words = text.text; }, setAttribute(k, v) { if (k === "data-net-state") this.kind = v; }, classList: { toggle() {} } };
  const savedDoc = globalThis.document;
  globalThis.document = { createElement: () => ({ setAttribute() {} }), createTextNode: (text) => ({ text }) };
  t.after(() => { globalThis.document = savedDoc; });
  const body = { _$litPart$: { _$AI() {} } };
  const el = fakeEl({ innerHTML: "", querySelector: (q) => (q === "[data-net-state]" ? chip : q === "#nb" ? body : null) });
  const ac = new AbortController(); t.after(() => ac.abort());
  const ctx = { api, href: (x) => `/agents/${x.agent}?tab=${x.tab}`, go() {}, store: { get: (_k, d) => d, set() {} } };
  await networkAgent(el, agent.id, { agent: `net:${agent.id}`, tab: "about" }, ctx, ac.signal);
  const update = async (a) => {
    roster = { ...roster, agents: [a] }; await networkList({ api }, { maxAgeMs: 0 });
    t.mock.timers.tick(2000); for (let n = 0; n < 20; n++) await new Promise((r) => setImmediate(r));
  };
  return { el, chip, update, list: () => roster };
}
const builder = (id, more = {}) => ({ id, name: "builder", app: "claude", lastCallAt: minsAgo(30), activity: "working", lastActivity: minsAgo(3), ...more });

test("control: a network agent its network reports working reads Working in the list and on its own page as it opens", async (t) => {
  const a = builder("w0rk1ngAg3ntId0123456");
  const { el, list } = await agentPage(t, a);
  const row = buildModel({ hereName: "box", agents: [], net: list() }).rows.find((r) => r.id === `net:${a.id}`);
  assert.equal(row.words, "Working \u00b7 3 min", "the list");
  assert.match(el.innerHTML, /data-net-state="working"[^>]*>(?:<[^>]+>)*Working \u00b7 3 min</, "the page's header, the list's words");
});

test("control: an agent known as OpenRig's only by its label reads the same in the list and on its page", async (t) => {
  const a = { id: "l4b3lOnlyAg3ntId01234", name: "keeper", label: "OpenRig \u00b7 keeper", lastCallAt: minsAgo(30) };
  const { el, list } = await agentPage(t, a);
  const row = buildModel({ hereName: "box", agents: [], net: list() }).rows.find((r) => r.id === `net:${a.id}`);
  assert.equal(row.words, "Last seen 30 minutes ago");
  assert.match(el.innerHTML, /data-net-state="disconnected"[^>]*>(?:<[^>]+>)*Last seen 30 minutes ago</, "the page reads its app as the list does");
});

test("control: the agent page's two-second update reads Working as the list does, and keeps Disconnected first", async (t) => {
  const a = builder("upd4t1ngAg3ntId012345", { activity: undefined, lastActivity: undefined });
  const { el, chip, update } = await agentPage(t, a);
  assert.match(el.innerHTML, /data-net-state="idle"/, "quiet for half an hour: Idle as it opens");
  await update({ ...a, activity: "working", lastActivity: minsAgo(1) });
  assert.deepEqual([chip.kind, chip.words], ["working", "Working \u00b7 1 min"], "working now: the update says Working");
  await update({ ...a, activity: "working", lastActivity: minsAgo(4) });
  assert.equal(chip.words, "Working \u00b7 4 min", "its time moves on, as the list's row does");
  await update({ ...a, activity: "working", lastActivity: minsAgo(1), connection: "disconnected" });
  assert.equal(chip.kind, "disconnected", "a disconnected agent is Disconnected, whatever its activity");
});

test("the host passes a network agent's activity and its time through when the network sends them", () => {
  const [w, plain, bad] = projectNetworkAgents([
    { id: "w1", name: "builder", activity: "working", lastActivity: "2026-03-04T09:57:00Z" },
    { id: "p1", name: "plain" },
    { id: "b1", name: "odd", activity: "<b>working</b>", lastActivity: "not a time" }]);
  assert.equal(w.activity, "working"); assert.equal(w.lastActivity, "2026-03-04T09:57:00Z");
  assert.ok(!("activity" in plain) && !("lastActivity" in plain), "absent stays absent");
  assert.ok(!("activity" in bad) && !("lastActivity" in bad), "only a plain word and a real time");
});

test("a Studio with no machine of its own (info machine: false) has no This machine location and marks no machine in the tree", () => {
  const net = { ok: true, agents: [{ id: "c1", name: "helper", app: "claude", lastCallAt: at(1) }] };
  const roster = [{ id: "lead@team", name: "lead", rig: "team", pod: "", app: "claude-code", capabilities: {} }];
  // Default (the flag absent): this machine is a location, marked "here" in the tree.
  const before = buildModel({ hereName: "box", agents: roster, net });
  assert.ok(before.locations.some((l) => l.key === "here"));
  assert.ok([...walkTopology(topologyOf(before).nodes)].some(({ node }) => node.here === true));
  // No machine: only the network's agents, and no machine marked.
  const none = buildModel({ hereName: "box", agents: roster, net, machine: false });
  assert.ok(!none.locations.some((l) => l.key === "here" || l.kind === "here"));
  assert.deepEqual(none.rows.map((r) => r.id), ["net:c1"]);
  const topo = topologyOf(none);
  assert.ok(![...walkTopology(topo.nodes)].some(({ node }) => node.here === true || node.kind === "machine"));
  // The flag reaches Agents through the shell's ctx.lacks (info's <key>: false, as home: false hides Home).
  const ctx = (info) => ({ workspace: "box", has: (k) => info[k] === true, lacks: (k) => info[k] === false });
  assert.equal(noMachine(ctx({ machine: false })), true);
  assert.equal(noMachine(ctx({})), false, "absent: a machine, as before");
  assert.equal(noMachine({ workspace: "box" }), false, "an older shell without lacks: as before");
  const d = { roster: { ok: true, agents: roster }, others: [], net, needs: null };
  _forgetLast(); assert.ok(!modelOf(ctx({ machine: false }), d).locations.some((l) => l.kind === "here"), "Agents builds its model without it");
  _forgetLast(); assert.ok(modelOf(ctx({}), d).locations.some((l) => l.kind === "here"));
  _forgetLast();
  const shell = fs.readFileSync(new URL("../web/shell/app.mjs", import.meta.url), "utf8");
  assert.match(shell, /lacks: \(k\) => S\.info\?\.\[k\] === false,/);
});

test("About names an app the views know even when the network's short list doesn't (OpenClaw), and an unknown one still reads Not shared", () => {
  const row = (a, k) => toHtml(networkAboutRows(a).find(([x]) => x === k)?.[1] ?? "").replace(/<[^>]+>/g, "");
  assert.deepEqual(netApp({ name: "clawd", app: "openclaw" }), { id: "openclaw", name: "OpenClaw" });
  assert.equal(row({ id: "o1", name: "clawd", app: "openclaw" }, "App"), "OpenClawas the network records it");
  assert.deepEqual(netApp({ app: "claude" }), { id: "claude", name: "Claude app" }, "the short list still names its own apps first");
  assert.equal(netApp({ app: "unlisted" }), null);
  assert.equal(netApp({ app: "toString" }), null, "an object's own property names are never apps");
  assert.equal(row({ id: "u1", name: "x", app: "unlisted" }, "App"), "Not shared");
});

test("About's label column is fixed beside the value, and on a phone each label sits above its value", () => {
  const css = fs.readFileSync(new URL("../web/shell/studio.css", import.meta.url), "utf8");
  assert.match(css, /\.about-tbl \.about-k\{width:176px;white-space:nowrap\}/);
  assert.match(css, /openrig-shell\[narrow\] \.about-tbl tr,openrig-shell\[narrow\] \.about-tbl td\{display:block\}/);
  assert.match(css, /openrig-shell\[narrow\] \.about-tbl \.about-k\{width:auto;/);
  for (const f of ["index.mjs", "machines.mjs"]) {
    const src = fs.readFileSync(new URL(`../web/places/agents/${f}`, import.meta.url), "utf8");
    assert.match(src, /<table class="tbl about-tbl"><tbody>\$\{rows\.map\(\(\[k, v\]\) => html`<tr><td class="muted about-k">\$\{k\}<\/td><td>\$\{v\}<\/td><\/tr>`\)\}/, f);
    assert.doesNotMatch(src, /style="width:176px/, `${f}: no inline width a phone can't override`);
  }
});
