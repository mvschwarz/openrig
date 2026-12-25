// The network's default Advisor on Agents (Settings picks one agent for the network's default conversation, front page and catch-ups):
// its row says so after where it runs, "Mac mini · default Advisor" in the tree and "OpenRig · on Mac mini · default Advisor" on the card,
// whatever kind of agent holds the role. Its name stays its name. Through the host, the page's network answer carries the field.
import test from "node:test";
import assert from "node:assert/strict";
import { buildModel, LWORDS } from "../web/places/agents/locations.mjs";
import { cardMeta, treeTpl } from "../web/places/agents/views.mjs";
import { projectNetworkAgents, ownLocalOf } from "../server/host.mjs";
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

// This computer's own Advisor as the network's default (the network leaves its own seats out of its agents, so the page is told
// which local seat it is: ownDefaultAdvisor). Its row on this computer reads as every other Studio marks it.
const seat = (/** @type {string} */ name, /** @type {string} */ rig, /** @type {string} */ pod) => ({ id: `${name}@${rig}`, name, rig, pod, app: "claude-code", state: "running",
  capabilities: { conversation: true, terminal: true }, about: { activity: "idle", lastActivity: ago(30) } });
test("this computer's own Advisor as the default: its local row is marked on the tree and the card; nothing else is", () => {
  const here = [seat("advisor-lead", "kernel", "advisor"), seat("operator-agent", "kernel", "operator")];
  const m = buildModel({ hereName: "north-box", agents: here, net: { ...net([OTHER_ADV]), ownDefaultAdvisor: "advisor-lead@kernel" }, owner: true });
  const rows = m.locations.find((l) => l.key === "here").rows;
  assert.deepEqual(rows.map((r) => [r.id, r.defaultAdvisor === true]), [["advisor-lead@kernel", true], ["operator-agent@kernel", false]]);
  assert.match(cardMeta(rows[0], "north-box"), / · default Advisor$/); assert.doesNotMatch(cardMeta(rows[1], "north-box"), /default Advisor/);
  const tree = toHtml(treeTpl(m, { scope: "", agent: "" }, { href: () => "#", go: () => {} }, {})).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.equal((tree.match(/default Advisor/g) ?? []).length, 1, "the one default");
  // Without the field, or naming a seat that isn't here, nothing is marked.
  const none = buildModel({ hereName: "north-box", agents: here, net: { ...net([]), ownDefaultAdvisor: "nobody@kernel" }, owner: true });
  assert.ok(!none.rows.some((r) => r.defaultAdvisor));
});

test("the host maps the network's own default seat to this computer's session by the bindings (its hub seat, else its connection)", () => {
  const bindings = [{ localSession: "advisor-lead@kernel", hubSeat: "advisor-lead@kernel@host-5d3c2b1a", connectionId: "con_adv" },
    { localSession: "operator-agent@kernel", hubSeat: "operator-agent@kernel@host-5d3c2b1a", connectionId: "con_op" }, { localSession: "someone-else@x", hubSeat: "y@z@w", connectionId: "con_x" }];
  const own = ownLocalOf(bindings, ["advisor-lead@kernel", "operator-agent@kernel"]);
  assert.equal(own({ seat: "advisor-lead@kernel@host-5d3c2b1a" }), "advisor-lead@kernel");
  assert.equal(own({ seat: "advisor-lead@kernel@moved", connection: "con_adv" }), "advisor-lead@kernel", "by its connection when the address moved");
  assert.equal(own({ seat: "y@z@w", connection: "con_x" }), null, "never a seat that isn't this workspace's");
  assert.equal(own(null), null);
});

// When the default is the Advisor of a machine this Studio is linked to: That machine's row (from its own roster) is
// marked when its Core machine id is known and the network's default is that seat there; with no machine id known, nothing is guessed.
test("a linked machine's Advisor as the default: its row under that machine is marked by its seat and machine id; no id, no mark", () => {
  const linkedSeat = { id: "m:shop-b:advisor-lead@kernel", seat: "advisor-lead@kernel", name: "Advisor", rig: "kernel", pod: "advisor", app: "claude-code", state: "running",
    capabilities: { conversation: true, terminal: true }, about: { activity: "idle", lastActivity: ago(30) } };
  const m = buildModel({ hereName: "north-box", agents: [], others: [{ machine: { id: "shop-b", name: "Shop B", machineId: "host-5d3c2b1a" }, agents: [linkedSeat] }], net: net([ADV]), owner: true });
  const row = m.locations.find((l) => l.key === "m:shop-b").rows[0];
  assert.equal(row.defaultAdvisor, true); assert.match(cardMeta(row, "Shop B"), / · default Advisor$/);
  const unknown = buildModel({ hereName: "north-box", agents: [], others: [{ machine: { id: "shop-b", name: "Shop B" }, agents: [linkedSeat] }], net: net([ADV]), owner: true });
  assert.equal(unknown.locations.find((l) => l.key === "m:shop-b").rows[0].defaultAdvisor, undefined);
  const other = buildModel({ hereName: "north-box", agents: [], others: [{ machine: { id: "shop-b", name: "Shop B", machineId: "host-9f8e7d6c" }, agents: [linkedSeat] }], net: net([ADV]), owner: true });
  assert.equal(other.locations.find((l) => l.key === "m:shop-b").rows[0].defaultAdvisor, undefined, "another machine's Advisor isn't this one");
});

// The host's lookup reads only this workspace's live bindings, by connection first (one binding holds a connection; a cached roster's
// hub seat may since be another session's), and a linked computer's row keeps its Core machine id through the page's own reader.
test("the own-seat lookup: an ended binding never wins over an active one for the same connection, and the connection is read before the hub seat", () => {
  const A = { localSession: "advisor-lead@kernel", hubSeat: "advisor-lead@kernel@host-5d3c2b1a", connectionId: "con_adv", state: "active" };
  const B = { localSession: "old-advisor@kernel", hubSeat: "old-advisor@kernel@host-5d3c2b1a", connectionId: "con_adv", state: "disconnected" };
  const own = ownLocalOf([A, B], ["advisor-lead@kernel", "old-advisor@kernel"]);
  assert.equal(own({ connection: "con_adv" }), "advisor-lead@kernel", "the active binding, though the ended one is listed later");
  // A seat now bound to another session, the connection still A's: the connection decides.
  const moved = ownLocalOf([A, { localSession: "other@kernel", hubSeat: "advisor-lead@kernel@host-5d3c2b1a", connectionId: "con_other", state: "active" }], ["advisor-lead@kernel", "other@kernel"]);
  assert.equal(moved({ seat: "advisor-lead@kernel@host-5d3c2b1a", connection: "con_adv" }), "advisor-lead@kernel");
  // Only ended bindings for it: still the one this workspace holds, so a reconnecting seat isn't lost.
  assert.equal(ownLocalOf([B], ["old-advisor@kernel"])({ connection: "con_adv" }), "old-advisor@kernel");
});

test("a linked computer's Advisor as the default, through the page's machines reader: its Core machine id survives, and its row is marked", async () => {
  const { otherMachinesAgents } = await import(`../web/places/agents/machines.mjs?case=default-advisor`);
  const linked = { id: "advisor-lead@kernel", seat: "advisor-lead@kernel", name: "Advisor", rig: "kernel", pod: "advisor", app: "claude-code", state: "running",
    capabilities: { conversation: true, terminal: true }, about: { activity: "idle", lastActivity: ago(30) } };
  const ctx = { api: async (p) => p === "/api/places/machines/" ? { machines: [{ id: "shop-b", name: "Shop B", machineId: "host-5d3c2b1a", reach: "reachable" }] }
    : { ok: true, agents: [linked], readAt: ago(1) } };
  const others = await otherMachinesAgents(ctx, undefined);
  assert.equal(others[0].machine.machineId, "host-5d3c2b1a");
  const m = buildModel({ hereName: "north-box", agents: [], others, net: net([ADV]), owner: true });
  assert.equal(m.locations.find((l) => l.key === "m:shop-b").rows[0].defaultAdvisor, true);
});

// The active holder decides the lookup before "is it on this computer's list": a rig that couldn't be read hides the active binding's
// session, and an ended binding for the same connection must not take the mark in its place.
test("the own-seat lookup: an active holder that isn't listed here blocks an ended binding of a listed session; no row is marked", () => {
  const ACTIVE = { localSession: "advisor-lead@kernel", hubSeat: "advisor-lead@kernel@host-5d3c2b1a", connectionId: "con_adv", state: "active" };
  const ENDED = { localSession: "old-advisor@kernel", hubSeat: "old-advisor@kernel@host-5d3c2b1a", connectionId: "con_adv", state: "disconnected" };
  const own = ownLocalOf([ACTIVE, ENDED], ["old-advisor@kernel"]);
  assert.equal(own({ connection: "con_adv" }), null, "the active holder isn't listed here, so nothing is marked");
  assert.equal(own({ seat: "advisor-lead@kernel@host-5d3c2b1a" }), null);
  // With no active holder, the ended binding this computer holds still counts (a reconnecting seat isn't lost).
  assert.equal(ownLocalOf([ENDED], ["old-advisor@kernel"])({ connection: "con_adv" }), "old-advisor@kernel");
});

// A linked machine's row takes the mark only from a network read that's current: the last good list, served while the hub can't be read,
// can't say who holds the role now, so the linked row shows none (the network's own rows still show that list, greyed, as of its time).
test("a linked machine's Advisor: no mark from a stale network list; the mark comes back with a current read", () => {
  const linkedSeat = { id: "m:shop-b:advisor-lead@kernel", seat: "advisor-lead@kernel", name: "Advisor", rig: "kernel", pod: "advisor", app: "claude-code", state: "running",
    capabilities: { conversation: true, terminal: true }, about: { activity: "idle", lastActivity: ago(30) } };
  const others = [{ machine: { id: "shop-b", name: "Shop B", machineId: "host-5d3c2b1a" }, agents: [linkedSeat] }];
  const staleNet = { ...net([ADV]), stale: true, asOf: ago(10), why: "The network isn't reachable right now." };
  const m = buildModel({ hereName: "north-box", agents: [], others, net: staleNet, owner: true });
  assert.equal(m.locations.find((l) => l.key === "m:shop-b").rows[0].defaultAdvisor, undefined);
  const fresh = buildModel({ hereName: "north-box", agents: [], others, net: net([ADV]), owner: true });
  assert.equal(fresh.locations.find((l) => l.key === "m:shop-b").rows[0].defaultAdvisor, true);
});

// This computer's own row follows the linked rows' rule: the mark only from a current network read. The host names its own default seat
// from the module's ownDefault whether the read is current or the last good copy, so the page decides, for every row, by the one flag.
test("this computer's own Advisor: no mark from a stale network read; a current read marks it", () => {
  const here = [seat("advisor-lead", "kernel", "advisor")];
  const stale = buildModel({ hereName: "north-box", agents: here, net: { ...net([]), stale: true, asOf: ago(10), why: "The network isn't reachable right now.", ownDefaultAdvisor: "advisor-lead@kernel" }, owner: true });
  assert.equal(stale.locations.find((l) => l.key === "here").rows[0].defaultAdvisor, undefined);
  const fresh = buildModel({ hereName: "north-box", agents: here, net: { ...net([]), ownDefaultAdvisor: "advisor-lead@kernel" }, owner: true });
  assert.equal(fresh.locations.find((l) => l.key === "here").rows[0].defaultAdvisor, true);
});
