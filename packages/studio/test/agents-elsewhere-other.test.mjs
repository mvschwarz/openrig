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
