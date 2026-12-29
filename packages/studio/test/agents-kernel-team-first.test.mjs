// The kernel IS the person's own team. On All agents its group comes first in its location,
// open, headed "Advisor and Operator" with one teaching line that folds after the first look.
import test from "node:test";
import assert from "node:assert/strict";
import { toHtml } from "./browser/tpl-string.mjs";
import { buildModel, parseScope, LWORDS, KERNEL_RIG } from "../web/places/agents/locations.mjs";
import { cardsTpl, firstAction, treeTpl, cardMeta } from "../web/places/agents/views.mjs";

const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
const agent = (name, rig, pod, extra = {}) => ({ id: `${name}@${rig}`, name, rig, pod, app: "claude-code", state: "running", capabilities: { conversation: true, terminal: true }, about: { activity: "idle" }, ...extra });
const ROSTER = [agent("advisor-lead", KERNEL_RIG, "advisor"), agent("operator-agent", KERNEL_RIG, "operator"), agent("queue-worker", KERNEL_RIG, "queue"),
  agent("dev-build", "starter", "dev", { about: { activity: "idle", lastActivity: ago(30) } }), agent("dev-review", "starter", "dev")];
const ctx = { lead: "dev-build@starter", href: (t) => (t.agent ? `/agents/${encodeURIComponent(t.agent)}` : "/"), has: () => false, store: { get: (_k, d) => d, set() {} } };

test("the words", () => {
  // One name per team: the kernel team is "Advisor and Operator" wherever a person reads it.
  assert.equal(LWORDS.kernelGroup, "Advisor and Operator");
  assert.equal(LWORDS.kernelTeach, "They come with OpenRig. Add more agents, or whole teams, any time.");
  assert.equal(LWORDS.talkTo("workshop-lead", "General team"), "Talk to workshop-lead, your General team's lead →");
  assert.equal(LWORDS.talkTo("dev-build", "starter", true), "Talk to dev-build, the starter rig's lead →", "a local rig by the product's word");
  assert.equal(LWORDS.talkTo("lead", "Marketing"), "Talk to lead, your Marketing team's lead →", "a Hosted team named without 'team'");
  assert.equal(LWORDS.talkTo("lead", "Your Design team"), "Talk to lead, your Design team's lead →", "a team named with its own Your: one 'your'");
  assert.equal(LWORDS.talkTo("lead", "Your Marketing"), "Talk to lead, your Marketing team's lead →");
  assert.equal(LWORDS.addFirstTeam, "Add a team to get started →");
  assert.equal(LWORDS.talkTo("Advisor", "kernel", true), "Talk to Advisor →");
});

test("the same team keeps its names in the sidebar, first action and card details", () => {
  const m = buildModel({ hereName: "Rowan", agents: ROSTER.slice(0, 3) });
  const h = toHtml(treeTpl(m, {}, { ...ctx, lead: "advisor-lead@kernel" }));
  assert.match(h, /Advisor and Operator/);
  assert.doesNotMatch(h, />kernel<|or-tree-meta">lead</);
  assert.equal(cardMeta(m.rows[0], "Rowan"), "Claude Code · Rowan");
});

test("All agents: the kernel is the person's own team, first in its location and open, with its one teaching line", () => {
  const m = buildModel({ hereName: "VPS (Preview)", agents: ROSTER });
  const h = toHtml(cardsTpl(m, m.rows, parseScope(""), ctx, "default"));
  const group = h.indexOf("data-kernel-team"), team = h.indexOf("dev-build");
  assert.ok(group > 0 && team > group, "the Advisor and Operator first, then the other teams' agents");
  assert.match(h, /<div class="v2-kernel" data-kernel-team="3"><p class="v2-sub v2-kernel-head">Advisor and Operator<\/p><details class="v2-teach" data-kernel-teach[^>]*><summary>What are they\?<\/summary><p>They come with OpenRig\. Add more agents, or whole teams, any time\.<\/p><\/details>/);
  for (const n of ["advisor-lead", "operator-agent", "queue-worker"]) assert.ok(h.indexOf(n) > group && h.indexOf(n) < team, `${n} is in the group`);
  assert.doesNotMatch(h, /keep your rigs running/, "the teaching line says what they are, never how they work");
});

test("the teaching line is open on this browser's first look at Agents and folded on later looks", async () => {
  const { kernelTeachFirst } = await import("../web/places/agents/views.mjs");
  const mem = new Map(), storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  assert.equal(kernelTeachFirst(storage), true); assert.equal(kernelTeachFirst(storage), false);
});

test("Pinned shows what the person pinned, kernel or not; a kernel agent that needs a look is up in Needs a look", () => {
  const m = buildModel({ hereName: "VPS (Preview)", agents: ROSTER });
  const pinned = toHtml(cardsTpl(m, m.rows.filter((r) => r.name === "operator-agent"), parseScope("pinned"), ctx, "default"));
  assert.ok(pinned.includes("operator-agent") && !pinned.includes("data-kernel-team"));
  const asking = [...ROSTER.slice(0, 2), agent("queue-worker", KERNEL_RIG, "queue", { about: { activity: "needs-input", lastActivity: ago(1) } }), ...ROSTER.slice(3)];
  const m2 = buildModel({ hereName: "VPS (Preview)", agents: asking });
  const h = toHtml(cardsTpl(m2, m2.rows, parseScope(""), ctx, "default"));
  assert.ok(h.indexOf("queue-worker") < h.indexOf("dev-build"), "a kernel agent that needs a look is shown first");
  assert.match(h, /data-kernel-team="2"/, "the rest of the kernel keeps its group");
});

test("the first action: this machine's lead; with no lead, add a team", () => {
  const m = buildModel({ hereName: "VPS (Preview)", agents: ROSTER });
  assert.deepEqual(firstAction(m, "dev-build@starter"), { kind: "talk", id: "dev-build@starter", name: "dev-build", team: "starter", rig: true });
  assert.deepEqual(firstAction(m, null), { kind: "add" });
  // The kernel's lead by its identity (its seat's rig), whatever its location is called and whether or not the row carries its rig.
  for (const where of ["Your Advisor and Operator", "Kernel (Manager)"]) for (const [seat, shown] of [["advisor-lead@kernel", "Advisor"], ["operator-agent@kernel", "Operator"]]) {
    const fa = firstAction({ locations: [{ key: "here", name: where, team: where, rows: [{ id: seat, name: shown, rig: "", last: ago(1) }] }] }, seat);
    assert.equal(LWORDS.talkTo(fa.name, fa.team, fa.rig), `Talk to ${shown} →`, `${where}: ${seat}`);
  }
  // A lead that isn't the kernel's, on a row with no rig: its team's name as before, never "the <rig> rig's lead" from its id.
  const team = firstAction({ locations: [{ key: "h:w1", name: "General team", team: "General team", rows: [{ id: "lead@workshop", name: "lead", rig: "", last: ago(1) }] }] }, "lead@workshop");
  assert.deepEqual(team, { kind: "talk", id: "lead@workshop", name: "lead", team: "General team", rig: false });
  assert.equal(LWORDS.talkTo(team.name, team.team, team.rig), "Talk to lead, your General team's lead →");
  const yours = firstAction({ locations: [{ key: "h:w2", name: "Your Design team", rows: [{ id: "lead@design", name: "lead", last: ago(1) }] }] }, "lead@design");
  assert.equal(LWORDS.talkTo(yours.name, yours.team, yours.rig), "Talk to lead, your Design team's lead →", "one 'your'");
  assert.deepEqual(firstAction(m, "advisor-lead@kernel").kind, "talk", "the lead Core names, whatever its rig");
  // A network agent is never the first action, even a more recently active one: its address (pod-seat@rig@location) doesn't say whether
  // it's a team's lead. (A Hosted machine's lead was known by its old network seat, ws-<id>-lead, which the network no longer has.)
  const model = { locations: [
    { key: "here", name: "VPS (Preview)", rows: [{ id: "dev-build@starter", name: "dev-build", rig: "starter", last: ago(120) }] },
    { key: "h:w1", name: "General team", rows: [{ id: "net:a1", name: "workshop-lead", net: true, hostedLead: true, last: ago(5) }] }] };
  assert.deepEqual(firstAction(model, "dev-build@starter"), { kind: "talk", id: "dev-build@starter", name: "dev-build", team: "starter", rig: true });
  // A network agent is never named, even with this machine's lead id.
  assert.deepEqual(firstAction({ locations: [{ key: "internet", name: "Other agents", rows: [{ id: "net:x", name: "ana-chatgpt", net: true, last: ago(1) }] }] }, "net:x"), { kind: "add" });
});

test("the kernel's Operator and Queue worker show what they're for and what they're doing, never their raw latest reply; the Advisor keeps its line", () => {
  const says = new Map([["advisor-lead@kernel", { says: "Your Cedar notes are ready.", log: [] }], ["operator-agent@kernel", { says: "Nothing to file, so I'll write the closing note to a file and close the row.", log: [{ at: ago(1), text: "close the row" }] }],
    ["queue-worker@kernel", { says: "Claimed qitem-1.", log: [] }], ["dev-build@starter", { says: "Merged the fix.", log: [] }]]);
  const m = buildModel({ hereName: "Rowan", agents: ROSTER, says });
  const row = (id) => m.rows.find((r) => r.id === id);
  assert.equal(row("operator-agent@kernel").says, ""); assert.deepEqual(row("operator-agent@kernel").log, []);
  assert.equal(row("queue-worker@kernel").says, "");
  assert.equal(row("advisor-lead@kernel").says, "Your Cedar notes are ready.");
  assert.equal(row("dev-build@starter").says, "Merged the fix.", "a team's agent keeps its line");
  assert.doesNotMatch(toHtml(cardsTpl(m, {}, ctx)), /close the row/);
});
