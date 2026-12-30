// A Mac mini as a collaborator sees it: the Mac's own 7 agents idle, and the
// network's 3 agents OpenRig runs (on other computers). With no machine match, those agents read as on the network.
// (a) Those 3 aren't "Other agents": they're "Other computers", the computer icon, in the kit's tree and Studio's locations alike.
// (b) The chips add up to All: what Studio can't call working or idle (Active, Connected, Running, Last seen) is Other, never in no chip.
import test from "node:test";
import assert from "node:assert/strict";
import { buildModel, inFilter, stateCounts, FILTERS, FILTER_WORDS, topologyOf } from "../web/places/agents/locations.mjs";
import { cardMeta } from "../web/places/agents/views.mjs";
import { placeOf, TWORDS } from "../web/kit/topology.mjs";

const ago = (/** @type {number} */ m) => new Date(Date.now() - m * 60000).toISOString();
const seat = (/** @type {string} */ name, /** @type {string} */ rig) => ({ id: `${name}@${rig}`, name, rig, pod: "", app: "claude-code", state: "running",
  capabilities: { conversation: true, terminal: true }, about: { activity: "idle", lastActivity: ago(30) } });
const MAC = [["advisor-lead", "kernel"], ["operator-agent", "kernel"], ["queue-worker", "kernel"], ["dev-build", "starter"], ["dev-review", "starter"],
  ["dev-build", "todo-count"], ["dev-review", "todo-count"]].map(([n, r]) => seat(n, r));
const NET = { network: { id: "netg4", name: "OpenRig network" }, agents: [
  { id: "v1", name: "vps-builder", app: "openrig", lastCallAt: ago(0.2) }, { id: "v2", name: "vps-reviewer", app: "openrig", lastCallAt: ago(1) },
  { id: "w1", name: "workshop-lead", app: "openrig", lastCallAt: ago(0.1) }] };

test("(a) the network's OpenRig agents are 'Other computers', never 'Other agents'", () => {
  const m = buildModel({ hereName: "Mac mini", agents: MAC, net: NET, owner: false });
  const keys = m.locations.map((l) => l.key);
  assert.ok(!keys.includes("internet"), "nothing on the internet");
  const el = m.locations.find((l) => l.key === "elsewhere");
  assert.equal(el?.name, "Other computers"); assert.deepEqual(el?.rows.map((r) => r.name).sort(), ["vps-builder", "vps-reviewer", "workshop-lead"]);
  assert.equal(cardMeta(el.rows[0], el.name), "OpenRig · on another computer", "the card's line, not 'on the internet'");
  // The sidebar tree (the kit's one model) groups them the same way.
  const tree = topologyOf(m);
  const group = tree.nodes.find((n) => n.id === "apps:elsewhere");
  assert.equal(group?.name, TWORDS.elsewhere); assert.equal(group?.children.length, 3);
  assert.equal(tree.nodes.some((n) => n.id === "apps:internet"), false);
  assert.equal(placeOf("openrig"), "elsewhere"); assert.equal(placeOf("hermes"), "personal", "Hermes is a personal agent"); assert.equal(placeOf("nobody-knows"), "internet", "only an app nobody recorded is Other agents");
  assert.equal(placeOf("chatgpt"), "chat"); assert.equal(placeOf("codex"), "coding");
});

test("(b) the chips add up to All: 7 Idle + 3 Other = 10, and Other shows only when it holds one", () => {
  const m = buildModel({ hereName: "Mac mini", agents: MAC, net: NET });
  const c = stateCounts(m.rows);
  assert.equal(m.rows.length, 10); assert.equal(c.idle, 7); assert.equal(c.other, 3, "Active network agents: Other, as Studio can't call them working");
  assert.equal(c.working + c.idle + c.offline + c.other + m.rows.filter((r) => (r.needsMe || r.stuck) && !["working", "idle", "offline", "disconnected"].includes(r.kind)).length, 10);
  assert.deepEqual(FILTERS.at(-1), "other"); assert.equal(FILTER_WORDS.other, "Other");
  // Each row is in exactly one of Working, Idle, Offline and Other unless it needs you or is stuck.
  for (const r of m.rows) assert.equal(["working", "idle", "offline", "other"].filter((f) => inFilter(r, f)).length, 1, r.name);
});

import { otherPlaceOf } from "../web/places/agents/locations.mjs";
import { treeTpl } from "../web/places/agents/views.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

test("another computer's agents say where they run: its person's name for it, else a readable location, else 'another computer', never 'OpenRig'", () => {
  assert.equal(otherPlaceOf({ place: "Mac mini", address: "advisor-lead@kernel@host-5d3c2b1a" }), "Mac mini");
  assert.equal(otherPlaceOf({ address: "dev-build@starter@cloud1" }), "cloud1", "a readable location is its name");
  for (const a of ["dev-build@starter@host-9f8e7d6c", "x@y@vps-1c2d3e4f", "x@y@box-1234567", "dev-build@starter", undefined]) assert.equal(otherPlaceOf({ address: a }), "another computer", String(a));
  // The network's own name is held to the same rule: a box's hostname stored as its name never shows (a joined Linux computer named vps-…).
  for (const place of ["vps-0b1c2d3e", "host-1a2b3c4d", "Mac-mini.local", "box-02.lan"]) assert.equal(otherPlaceOf({ place, address: "x@y@host-5d3c2b1a" }), "another computer", place);
  assert.equal(otherPlaceOf({ place: "vps-0b1c2d3e", address: "x@y@cloud1" }), "cloud1", "an unreadable name falls through to a readable location");
  assert.equal(otherPlaceOf({ place: "Rowans-MacBook-Pro" }), "Rowans-MacBook-Pro", "a readable OS hostname is how its person knows it");
  // Same-named agents on this computer and on two others: the others read by their place in the tree, never the app's name.
  const net = { network: { id: "netg4", name: "OpenRig network" }, agents: [
    { id: "o1", name: "Advisor", app: "openrig", address: "advisor-lead@kernel@host-5d3c2b1a", place: "Mac mini", owner: { label: "You", role: "yours" }, lastCallAt: ago(1) },
    { id: "o2", name: "dev-build", app: "openrig", address: "dev-build@starter@host-9f8e7d6c", owner: { label: "You", role: "yours" }, lastCallAt: ago(1) }] };
  const m = buildModel({ hereName: "north-box", agents: MAC, net, owner: true });
  const el = m.locations.find((l) => l.key === "elsewhere");
  assert.deepEqual(el.rows.map((r) => [r.name, r.place]), [["Advisor", "Mac mini"], ["dev-build", "another computer"]]);
  assert.equal(cardMeta(el.rows[0], el.name), "OpenRig · on Mac mini"); assert.equal(cardMeta(el.rows[1], el.name), "OpenRig · on another computer");
  const tree = toHtml(treeTpl(m, { scope: "", agent: "" }, { href: () => "#", go: () => {} }, {})).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.match(tree, /Other computers .*Advisor Mac mini .*dev-build another computer/);
  assert.doesNotMatch(tree.slice(tree.indexOf("Other computers")), /\bOpenRig\b/, "never the app's name as a place");
});

test("an agent's group can come from its network: a coding project's session sits with the coding agents in the list and the tree", async () => {
  const { groupOf, GROUPS } = await import("../web/kit/topology.mjs");
  assert.equal(groupOf({ app: "claude", group: "coding" }), "coding");
  assert.equal(groupOf({ app: "claude" }), "chat", "no group: its app's");
  assert.equal(groupOf({ app: "claude", group: "somewhere" }), "chat", "a group that isn't one of the five: its app's");
  assert.deepEqual([...GROUPS], ["chat", "coding", "personal", "elsewhere", "internet"]);
  const net = { network: { id: "netg4", name: "OpenRig network" }, agents: [
    { id: "p1", name: "Claude Code Project 1", app: "claude", group: "coding", lastCallAt: ago(0.2) }, { id: "c1", name: "Trip planner", app: "claude", lastCallAt: ago(0.3) }] };
  const m = buildModel({ hereName: "Mac mini", agents: MAC, net, owner: false });
  assert.deepEqual(m.locations.find((l) => l.key === "coding")?.rows.map((r) => r.name), ["Claude Code Project 1"]);
  assert.deepEqual(m.locations.find((l) => l.key === "chat")?.rows.map((r) => r.name), ["Trip planner"]);
  const tree = topologyOf(m);
  assert.deepEqual(tree.nodes.find((n) => n.id === "apps:coding")?.children.map((c) => c.name), ["Claude Code Project 1"]);
  assert.deepEqual(tree.nodes.find((n) => n.id === "apps:chat")?.children.map((c) => c.name), ["Trip planner"]);
});

test("a network agent's own page places it by the same rule (its breadcrumb names the group it's listed in)", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src.slice(src.indexOf("function networkAgent(")), /where = groupOf\(\{ app: app\?\.id \?\? a\.app \?\? null, group: a\.group \}\)/);
});
