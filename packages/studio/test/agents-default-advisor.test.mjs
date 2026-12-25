// The network's default Advisor on Agents (Settings picks one agent for the network's default conversation, front page and catch-ups):
// its row says so after where it runs, "Mac mini · default Advisor" in the tree and "OpenRig · on Mac mini · default Advisor" on the card,
// whatever kind of agent holds the role. Its name stays its name. Through the host, the page's network answer carries the field.
import test from "node:test";
import assert from "node:assert/strict";
import { buildModel, LWORDS } from "../web/places/agents/locations.mjs";
import { cardMeta, treeTpl } from "../web/places/agents/views.mjs";
import { projectNetworkAgents } from "../server/host.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const ago = (/** @type {number} */ m) => new Date(Date.now() - m * 60000).toISOString();
const net = (agents) => ({ network: { id: "netg4", name: "OpenRig network" }, agents });
const ADV = { id: "o1", name: "Advisor", app: "openrig", address: "advisor-lead@kernel@host-5d3c2b1a", place: "Mac mini", owner: { label: "You", role: "yours" }, lastCallAt: ago(1), defaultAdvisor: true };
const OTHER_ADV = { id: "o2", name: "Advisor", app: "openrig", address: "advisor-lead@kernel@host-9f8e7d6c", place: "Attic", owner: { label: "You", role: "yours" }, lastCallAt: ago(1) };

test("the words", () => assert.equal(LWORDS.defaultMark, "default Advisor"));

test("another computer's Advisor that's the network's default: '· default Advisor' after its place, on the tree and the card; the other Advisor reads as before", () => {
  const m = buildModel({ hereName: "north-box", agents: [], net: net([ADV, OTHER_ADV]), owner: true });
  const el = m.locations.find((l) => l.key === "elsewhere");
  // Two Advisors of one name keep their tell-apart words; the mark is never in the name.
  assert.deepEqual(el.rows.map((r) => [/^Advisor\b/.test(r.name) && !/default/.test(r.name), r.defaultAdvisor === true]), [[true, true], [true, false]], "the name is unchanged");
  assert.equal(cardMeta(el.rows[0], el.name), "OpenRig · on Mac mini · default Advisor");
  assert.equal(cardMeta(el.rows[1], el.name), "OpenRig · on Attic");
  const tree = toHtml(treeTpl(m, { scope: "", agent: "" }, { href: () => "#", go: () => {} }, {})).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.match(tree, / Mac mini · default Advisor /); assert.match(tree, / Attic /);
  assert.equal((tree.match(/default Advisor/g) ?? []).length, 1, "only the default is marked");
});

test("a chat agent holding the role is marked too; a network that doesn't send the field marks nobody", () => {
  const chat = { id: "c1", name: "Trip planner", app: "claude", address: "maya-claude1@chats@claude", owner: { label: "You", role: "yours" }, lastCallAt: ago(1), defaultAdvisor: true };
  const m = buildModel({ hereName: "north-box", agents: [], net: net([chat]), owner: true });
  const row = m.rows.find((r) => r.id === "net:c1");
  assert.match(cardMeta(row, ""), / · default Advisor$/);
  const plain = buildModel({ hereName: "north-box", agents: [], net: net([{ ...ADV, defaultAdvisor: undefined }]), owner: true });
  assert.ok(!plain.rows.some((r) => r.defaultAdvisor));
  assert.ok(!/default Advisor/.test(toHtml(treeTpl(plain, { scope: "", agent: "" }, { href: () => "#", go: () => {} }, {}))));
});

test("through the host: the page's network answer carries defaultAdvisor only when it's true", () => {
  const out = projectNetworkAgents([{ ...ADV }, { ...OTHER_ADV, defaultAdvisor: "yes" }]);
  assert.deepEqual(out.map((a) => a.defaultAdvisor), [true, undefined]);
});
