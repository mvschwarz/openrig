// Any Studio shows the whole team. A person on one computer's Studio whose network has other machines sees every machine, each with its
// agents from the best read there is:
// - a machine this Core reaches (paired, or dialing in) is read live, as before;
// - a machine of the network with no route from here yet (Core's unrouted directory entry, e.g. a Hosted machine seen from a computer)
//   is a location of its own, with the agents the network places on it, said plainly as the network's knowledge;
// - a machine whose read failed says "Can't reach <machine> right now", never a count or "no agents" from that read.
// Invented machines and seats only.
import test from "node:test";
import assert from "node:assert/strict";
import { toHtml } from "./browser/tpl-string.mjs";
import { buildModel, topologyOf, LWORDS } from "../web/places/agents/locations.mjs";
import { locationTpl } from "../web/places/agents/views.mjs";
import { otherMachinesAgents, forgetMachines, MWORDS } from "../web/places/agents/machines.mjs";

const ago = (/** @type {number} */ m) => new Date(Date.now() - m * 60000).toISOString();
const seat = (/** @type {string} */ name, /** @type {string} */ rig) => ({ id: `${name}@${rig}`, name, rig, pod: "", app: "claude-code", state: "running",
  capabilities: { conversation: true, terminal: true }, about: { activity: "idle", lastActivity: ago(30) } });
const HERE = [seat("advisor-lead", "kernel"), seat("dev-build", "starter")];
const NET = { network: { id: "net1", name: "Maya's network" }, agents: [
  { id: "h1", name: "studio-lead", app: "openrig", place: "Hosted machine 1", lastCallAt: ago(2) },
  { id: "h2", name: "studio-builder", app: "openrig", place: "hosted machine 1 ", lastCallAt: ago(40) },
  { id: "t1", name: "twin-a", app: "openrig", place: "Twin", lastCallAt: ago(1) },
  { id: "v1", name: "vps-worker", app: "openrig", place: "Somewhere else", lastCallAt: ago(5) },
  { id: "c1", name: "ChatGPT 1", app: "chatgpt", place: "Hosted machine 1", lastCallAt: ago(3) }] };
const unrouted = (/** @type {string} */ id, /** @type {string} */ name, extra = {}) => ({ machine: { id: `directory:${id}`, name, machineId: id, kind: "hosted", ...extra }, agents: [], unrouted: true });

test("a machine of the network with no route from here is a location of its own, holding the OpenRig agents the network places on it", () => {
  const m = buildModel({ hereName: "Maya's Mac", agents: HERE, net: NET, others: [unrouted("host-aa25b3a4", "Hosted machine 1")] });
  const box = m.locations.find((l) => l.key === "m:directory:host-aa25b3a4");
  assert.ok(box, "the Hosted machine is listed"); assert.equal(box.name, "Hosted machine 1"); assert.equal(box.unrouted, true); assert.equal(box.kind, "machine");
  assert.equal(box.sub, LWORDS.seenThrough, "said as the network's knowledge, never 'not reachable' (nothing tried to reach it)");
  assert.deepEqual(box.rows.map((r) => r.name).sort(), ["studio-builder", "studio-lead"], "its OpenRig agents by name, whatever the case or spacing of the name");
  assert.ok(box.rows.every((r) => r.net && r.loc === box.key && r.conversation && !r.terminal), "talked to through the network, never a terminal from here");
  assert.ok(box.rows.every((r) => !/^(Working|Idle)/.test(r.words)), "never 'Working' or 'Idle': only a live read knows that");
  const other = m.locations.find((l) => l.key === "elsewhere");
  assert.deepEqual(other?.rows.map((r) => r.name).sort(), ["twin-a", "vps-worker"], "the rest stay in Other computers");
  assert.ok(m.locations.find((l) => l.key === "chat")?.rows.some((r) => r.name === "ChatGPT 1"), "a chat agent stays a chat agent");
  // The tree: the machine at top level (not under this machine: nothing reaches it through here), its agents under it.
  const node = topologyOf(m).nodes.find((n) => n.id === box.key);
  assert.ok(node, "the tree lists it"); assert.equal(node.children.length, 2);
});

test("an agent's machine is matched only when exactly one such machine has its name; an unnamed machine is never matched", () => {
  const twins = buildModel({ hereName: "Maya's Mac", agents: HERE, net: NET, others: [unrouted("box-a", "Twin"), unrouted("box-b", "Twin"),
    unrouted("box-c", "Unnamed machine", { unnamed: true })] });
  assert.ok(twins.locations.filter((l) => l.unrouted).every((l) => l.rows.length === 0), "two machines named Twin: neither guesses");
  assert.ok(twins.locations.find((l) => l.key === "elsewhere")?.rows.some((r) => r.name === "twin-a"));
  const none = buildModel({ hereName: "Maya's Mac", agents: HERE, net: { ...NET, agents: [{ id: "x", name: "y", app: "openrig", place: "Unnamed machine", lastCallAt: ago(1) }] },
    others: [unrouted("box-c", "Unnamed machine", { unnamed: true })] });
  assert.equal(none.locations.find((l) => l.unrouted)?.rows.length, 0);
});

test("its page says what the network knows, plainly: talk through the network, not operate from here; no resources and no count from a read that didn't happen", () => {
  const m = buildModel({ hereName: "Maya's Mac", agents: HERE, net: NET, others: [unrouted("host-aa25b3a4", "Hosted machine 1"), unrouted("vps-1", "Rosa's VPS")] });
  const ctx = { lead: "advisor-lead@kernel", has: () => true, cloud: {}, href: () => "/", store: { get: (/** @type {any} */ _k, /** @type {any} */ d) => d, set() {} } };
  const page = toHtml(locationTpl(m, m.locations.find((l) => l.key === "m:directory:host-aa25b3a4"), ctx));
  assert.match(page, /data-network-only/);
  assert.ok(page.includes(LWORDS.networkOnly("Hosted machine 1").replace(/'/g, "&#39;")) || page.includes(LWORDS.networkOnly("Hosted machine 1")), "the plain line");
  assert.match(page, /studio-lead/); assert.match(page, /studio-builder/);
  assert.doesNotMatch(page, /data-metric=|Running|Terminal/, "no resources, no 'Running', no terminal");
  const empty = toHtml(locationTpl(m, m.locations.find((l) => l.key === "m:directory:vps-1"), ctx));
  assert.ok(empty.includes(LWORDS.networkOnlyNone("Rosa's VPS").replace(/'/g, "&#39;")) || empty.includes(LWORDS.networkOnlyNone("Rosa's VPS")));
  assert.doesNotMatch(empty, /0 agents|No agents/, "never 'no agents' as if it were read");
});

test("a machine whose read failed: 'Can't reach <machine> right now', the one rule, whatever the server said; never 'Running · 0 agents'", () => {
  const failed = { machine: { id: "laptop", name: "Rosa's laptop" }, agents: [], why: "Rosa's laptop couldn't be reached just now." };
  const m = buildModel({ hereName: "Maya's Mac", agents: HERE, net: null, others: [failed] });
  const l = m.locations.find((x) => x.key === "m:laptop");
  assert.equal(l?.unreachable, true); assert.equal(l?.why, "Can't reach Rosa's laptop right now."); assert.equal(l?.why, MWORDS.cant("Rosa's laptop"));
  assert.equal(l?.sub, LWORDS.notReachable);
  const ctx = { lead: "advisor-lead@kernel", has: () => true, cloud: {}, href: () => "/", store: { get: (/** @type {any} */ _k, /** @type {any} */ d) => d, set() {} } };
  const page = toHtml(locationTpl(m, l, ctx));
  assert.match(page, /data-unreachable/); assert.ok(page.includes("Can&#39;t reach Rosa&#39;s laptop right now.") || page.includes("Can't reach Rosa's laptop right now."));
  assert.doesNotMatch(page, /Running|0 agents|data-metric=/, "no state, count or resources from a failed read");
  // Read before: its last good read is kept and said as of when ("Showing what it had at"), not "can't reach" over live-looking rows.
  const stale = buildModel({ hereName: "Maya's Mac", agents: HERE, net: null, others: [{ ...failed, agents: [seat("lap-dev", "lap")], lastSeen: ago(3) }] }).locations.find((x) => x.key === "m:laptop");
  assert.equal(stale?.rows.length, 1); assert.ok(stale?.readAt);
  // A refused dial-in keeps its own reason (what to do), not the generic rule.
  const refused = buildModel({ hereName: "Maya's Mac", agents: HERE, net: null, others: [{ machine: { id: "lap2", name: "Lap", link: "refused" }, agents: [], why: "x" }] }).locations.find((x) => x.key === "m:lap2");
  assert.equal(refused?.unreachable, undefined); assert.equal(refused?.why, MWORDS.dialRefused("Lap"));
});

test("the read: the server's unrouted machines come through as machines with nothing read from them; no read is made for them; a failed list brings none", async () => {
  forgetMachines();
  const asked = /** @type {string[]} */ ([]);
  const api = async (/** @type {string} */ p) => {
    asked.push(p);
    if (p === "/api/places/machines/") return { machines: [{ id: "laptop", name: "Rosa's laptop" }], unrouted: [{ id: "host-aa25b3a4", machineId: "host-aa25b3a4", name: "Hosted machine 1", kind: "hosted" },
      { id: "bad id", name: "x" }, { id: "vps-1", name: "" }] };
    if (p === "/api/places/machines/laptop/agents") return { agents: [{ id: "lap-dev@lap", seat: "lap-dev@lap", name: "lap-dev", state: "running" }] };
    return null;
  };
  const out = await otherMachinesAgents({ api }, undefined);
  assert.deepEqual(out.map((o) => o.machine.id), ["laptop", "directory:host-aa25b3a4"]);
  assert.deepEqual(out[1], { machine: { id: "directory:host-aa25b3a4", name: "Hosted machine 1", machineId: "host-aa25b3a4", kind: "hosted" }, agents: [], unrouted: true });
  assert.equal(asked.some((p) => p.includes("host-aa25b3a4") || p.includes("vps-1")), false, "nothing read through them");
  forgetMachines();
  const down = await otherMachinesAgents({ api: async (/** @type {string} */ p) => (p === "/api/places/machines/" ? { ok: false, why: "no list", unrouted: [{ id: "a1", name: "A" }] } : null) }, undefined);
  assert.equal(down.length, 0);
  forgetMachines();
});

test("a network agent on a machine this Studio reads, whose seat that read shows live as an agent, is listed once: under its machine, not also in Other computers", () => {
  // The home's Studio reads lane-comp over its link (host id host-8f6866f4): dev-late as an agent, dev-build as a service (a terminal seat).
  // The network also lists dev-build and dev-late at their addresses there, and one seat that machine's read doesn't show.
  const comp = { machine: { id: "lane-comp", name: "lane-comp", machineId: "host-8f6866f4", link: "connected" },
    agents: [{ ...seat("dev-late", "late"), id: "m:lane-comp:dev-late@late", seat: "dev-late@late" }],
    services: [{ seat: "dev-build@shop", name: "dev-build", rig: "shop", pod: "dev", state: "running" }] };
  const net = { network: { id: "net1", name: "Maya's network" }, agents: [
    { id: "n1", name: "dev-build", app: "openrig", place: "lane-comp", address: "dev-build@shop@host-8f6866f4", lastCallAt: ago(1) },
    { id: "n2", name: "dev-late", app: "openrig", place: "lane-comp", address: "dev-late@late@host-8f6866f4", lastCallAt: ago(1) },
    { id: "n3", name: "dev-gone", app: "openrig", place: "lane-comp", address: "dev-gone@late@host-8f6866f4", lastCallAt: ago(9) },
    { id: "n4", name: "dev-build", app: "openrig", place: "Rosa's VPS", address: "dev-build@shop@host-0000aaaa", lastCallAt: ago(2) }] };
  const m = buildModel({ hereName: "lane-home", agents: HERE, net, others: [comp] });
  const box = m.locations.find((l) => l.key === "m:lane-comp");
  assert.deepEqual(box?.rows.map((r) => r.name), ["dev-late"], "its live read stands");
  assert.deepEqual(box?.services?.map((s) => s.name), ["dev-build"]);
  const other = m.locations.find((l) => l.key === "elsewhere")?.rows.map((r) => r.address).sort();
  assert.deepEqual(other, ["dev-build@shop@host-0000aaaa", "dev-build@shop@host-8f6866f4", "dev-gone@late@host-8f6866f4"],
    "what no live agent row here offers stays in Other computers: a seat that machine doesn't list, a same-named seat elsewhere, and a service (a service row is no conversation)");
  // Its read failing, with its last good agents kept (or none): the network's live entry for dev-late stays, the one way to talk to it now.
  for (const failing of [{ ...comp, why: MWORDS.cant("lane-comp"), lastSeen: ago(3) }, { ...comp, agents: [], services: undefined, why: MWORDS.cant("lane-comp") },
    { ...comp, machine: { ...comp.machine, link: "down" }, why: "x", lastSeen: ago(3) }]) {
    const kept = buildModel({ hereName: "lane-home", agents: HERE, net, others: [failing] });
    assert.ok(kept.locations.find((l) => l.key === "elsewhere")?.rows.some((r) => r.address === "dev-late@late@host-8f6866f4"), "a kept or failed read hides no network entry");
  }
});

test("the machine's host id comes through the read itself, so the join holds end to end from the machines list", async () => {
  forgetMachines();
  const api = async (/** @type {string} */ p) => {
    if (p === "/api/places/machines/") return { machines: [{ id: "lane-comp", name: "lane-comp", reach: "reachable", link: "connected", machineId: "host-8f6866f4" },
      { id: "odd", name: "odd", machineId: "not a host id!" }], unrouted: [] };
    if (p === "/api/places/machines/lane-comp/agents") return { agents: [], services: [{ id: "m:lane-comp:dev-build@shop", seat: "dev-build@shop", name: "dev-build", rig: "shop", pod: "dev", state: "running" }] };
    return { agents: [] };
  };
  const out = await otherMachinesAgents({ api }, undefined);
  assert.equal(out.find((o) => o.machine.id === "lane-comp")?.machine.machineId, "host-8f6866f4");
  assert.equal(out.find((o) => o.machine.id === "odd")?.machine.machineId, undefined, "only a host id's shape is carried");
  const m = buildModel({ hereName: "lane-home", agents: HERE, others: out, net: { network: { id: "n", name: "N" },
    agents: [{ id: "n1", name: "dev-build", app: "openrig", place: "lane-comp", address: "dev-build@shop@host-8f6866f4", lastCallAt: ago(1) }] } });
  assert.deepEqual(m.locations.find((l) => l.key === "elsewhere")?.rows.map((r) => r.address), ["dev-build@shop@host-8f6866f4"], "a service keeps its network entry: the service row offers no conversation");
  const live = buildModel({ hereName: "lane-home", agents: HERE, others: [{ ...out.find((o) => o.machine.id === "lane-comp"), agents: [{ id: "m:lane-comp:dev-build@shop", seat: "dev-build@shop", name: "dev-build", rig: "shop", pod: "dev", app: "claude-code", state: "running" }], services: undefined }],
    net: { network: { id: "n", name: "N" }, agents: [{ id: "n1", name: "dev-build", app: "openrig", place: "lane-comp", address: "dev-build@shop@host-8f6866f4", lastCallAt: ago(1) }] } });
  assert.equal(live.locations.find((l) => l.key === "elsewhere"), undefined, "as a live agent there: only under lane-comp");
  forgetMachines();
});

// A network-only machine's location never shares an address with a paired machine's: a paired alias may be any host id ("net-vps-1"
// included), so the network-only ones live under directory:, which no alias can be (Core's own prefix for directory-only entries).
test("a network-only machine's location key can't collide with a paired machine's alias", async () => {
  forgetMachines();
  const api = async (/** @type {string} */ p) => p === "/api/places/machines/" ? { machines: [{ id: "net-vps-1", name: "Avery's box" }], unrouted: [{ id: "vps-1", machineId: "vps-1", name: "Rosa's VPS", kind: "own" }] }
    : p === "/api/places/machines/net-vps-1/agents" ? { agents: [] } : null;
  const out = await otherMachinesAgents({ api }, undefined);
  const m = buildModel({ hereName: "Maya's Mac", agents: HERE, net: null, others: out });
  const keys = m.locations.filter((l) => l.kind === "machine").map((l) => l.key);
  assert.equal(new Set(keys).size, keys.length, `distinct keys: ${keys.join(", ")}`);
  assert.equal(m.locations.find((l) => l.unrouted)?.key, "m:directory:vps-1");
  forgetMachines();
});

// The name is a fallback only when it names one machine of all this Studio knows: a paired machine and a network-only one both named Twin
// leave the agent in Other computers (its name can't say which), and so does an agent whose address names a machine read here.
test("the name match counts every machine, read or not: a paired machine with the same name leaves the agent in Other computers", () => {
  const paired = { machine: { id: "twin-a", name: "Twin", machineId: "host-1111aaaa" }, agents: [] };
  const m = buildModel({ hereName: "Maya's Mac", agents: HERE, net: NET, others: [paired, unrouted("box-b", "Twin")] });
  assert.equal(m.locations.find((l) => l.unrouted)?.rows.length, 0, "two machines named Twin: no guess");
  assert.ok(m.locations.find((l) => l.key === "elsewhere")?.rows.some((r) => r.name === "twin-a"));
  const here = buildModel({ hereName: "Twin", agents: HERE, net: NET, others: [unrouted("box-b", "Twin")] });
  assert.equal(here.locations.find((l) => l.unrouted)?.rows.length, 0, "this machine is named Twin too: no guess");
  const addressed = { ...NET, agents: [{ id: "t2", name: "twin-b", app: "openrig", place: "Twin", address: "twin-b@lab@host-1111aaaa", lastCallAt: ago(1) }] };
  const named = buildModel({ hereName: "Maya's Mac", agents: HERE, net: addressed, others: [{ ...paired, machine: { ...paired.machine, name: "Lab box" } }, unrouted("box-b", "Twin")] });
  assert.equal(named.locations.find((l) => l.unrouted)?.rows.length, 0, "its address names the paired machine: never placed under another by name");
});

// The client keeps the directory's own id rule (up to 128 characters), as the server lists them.
test("a network-only machine with a directory id up to 128 characters is shown", async () => {
  forgetMachines();
  const long = "a".repeat(128);
  const out = await otherMachinesAgents({ api: async (/** @type {string} */ p) => (p === "/api/places/machines/" ? { machines: [], unrouted: [{ id: long, name: "Avery's box", kind: "own" }, { id: "b".repeat(129), name: "Too long" }] } : null) }, undefined);
  assert.deepEqual(out.map((o) => o.machine.id), [`directory:${long}`]);
  forgetMachines();
});

// A read Studio never answers ends on its own: the next refresh after it asks again, never the stalled read for good, and a late answer
// from the stalled one doesn't replace the newer one.
test("a shared machine read that never answers is given up and read again, and its late answer is not kept", async () => {
  forgetMachines();
  const realNow = Date.now; let clock = 0; Date.now = () => realNow() + clock;
  try {
    /** @type {any[]} */ const calls = [];
    const api = (/** @type {string} */ p, /** @type {any} */ init) => {
      if (p !== "/api/places/machines/") return Promise.resolve(null);
      const n = calls.length;
      return new Promise((res) => { calls.push({ init, res }); if (n > 0) res({ machines: [{ id: "box-2", name: "Rosa's box" }] }); });
    };
    const bound = new AbortController();
    const first = otherMachinesAgents({ api }, bound.signal);
    await new Promise((r) => setTimeout(r, 5));
    assert.ok(calls[0].init?.signal instanceof AbortSignal, "the shared read has its own end");
    bound.abort(); await first;
    clock += 60_000;
    const second = await otherMachinesAgents({ api }, undefined);
    assert.equal(calls.length, 2, "asked again");
    assert.deepEqual(second.map((o) => o.machine.id), ["box-2"]);
    calls[0].res({ machines: [{ id: "old", name: "Old" }] }); await new Promise((r) => setTimeout(r, 5));
    const third = await otherMachinesAgents({ api }, undefined);
    assert.equal(calls.length, 2, "the newer read is kept, not the stalled one's late answer");
    assert.deepEqual(third.map((o) => o.machine.id), ["box-2"]);
  } finally { Date.now = realNow; forgetMachines(); }
});

// A good read carries when the server read it (readTime), under READ_TIME so redraw comparisons never see it, and "Showing what it had
// at" uses it.
test("a machine's good read carries its read time, and the kept agents are said as of it", async () => {
  forgetMachines();
  const { READ_TIME } = await import("../web/places/agents/machines.mjs");
  const { goodTimeOf } = await import("../web/places/agents/views.mjs");
  const readTime = ago(1);
  const out = await otherMachinesAgents({ api: async (/** @type {string} */ p) => (p === "/api/places/machines/" ? { machines: [{ id: "box-1", name: "Rosa's box" }] }
    : p === "/api/places/machines/box-1/agents" ? { agents: [seat("box-lead", "box")], readTime } : null) }, undefined);
  assert.equal(out[0][READ_TIME], readTime);
  assert.equal(JSON.stringify(out[0]).includes(readTime), false, "never part of what's compared");
  assert.equal(goodTimeOf(out[0]), readTime);
  assert.ok(Math.abs(Date.parse(goodTimeOf({ machine: { id: "x" } })) - Date.now()) < 5_000, "without one: now");
  forgetMachines();
});

// The machine list failing keeps the machines shown from before, so their rows are from before too: none of them hides the network's
// live entry for the same seat, which may be the one way to talk to it now.
test("after the machine list fails, a paired machine's kept rows hide no network entry", () => {
  const comp = { machine: { id: "lane-comp", name: "lane-comp", machineId: "host-8f6866f4", link: "connected" },
    agents: [{ ...seat("dev-late", "late"), id: "m:lane-comp:dev-late@late", seat: "dev-late@late" }] };
  const net = { network: { id: "net1", name: "Maya's network" }, agents: [{ id: "n2", name: "dev-late", app: "openrig", place: "lane-comp", address: "dev-late@late@host-8f6866f4", lastCallAt: ago(1) }] };
  const failedList = Object.assign([comp], { listWhy: MWORDS.listFailed });
  const m = buildModel({ hereName: "lane-home", agents: HERE, net, others: failedList });
  assert.ok(m.locations.find((l) => l.key === "elsewhere")?.rows.some((r) => r.address === "dev-late@late@host-8f6866f4"));
  const ok = buildModel({ hereName: "lane-home", agents: HERE, net, others: [comp] });
  assert.equal(ok.locations.find((l) => l.key === "elsewhere")?.rows.some((r) => r.address === "dev-late@late@host-8f6866f4") ?? false, false, "a current list: listed once");
});

// Only a live row is the same seat twice: a stopped, exited or detached one there leaves the network's entry, the way to talk to it now.
test("a seat the machine's read shows offline hides no network entry; a live one still does", () => {
  const comp = (/** @type {string} */ state) => ({ machine: { id: "lane-comp", name: "lane-comp", machineId: "host-8f6866f4", link: "connected" },
    agents: [{ ...seat("dev-late", "late"), id: "m:lane-comp:dev-late@late", seat: "dev-late@late", state }] });
  const net = { network: { id: "net1", name: "Maya's network" }, agents: [{ id: "n2", name: "dev-late", app: "openrig", place: "lane-comp", address: "dev-late@late@host-8f6866f4", lastCallAt: ago(1) }] };
  const inOther = (/** @type {any} */ o) => buildModel({ hereName: "lane-home", agents: HERE, net, others: [o] }).locations.find((l) => l.key === "elsewhere")?.rows.some((r) => r.address === "dev-late@late@host-8f6866f4") ?? false;
  for (const state of ["stopped", "exited", "detached"]) assert.equal(inOther(comp(state)), true, `${state}: the network's entry stays`);
  assert.equal(inOther(comp("running")), false, "running: listed once, under its machine");
});

// A read that answered without an agents list isn't a good empty read: it says it couldn't read, so the agents shown before are kept.
test("a machine read with no agents list is a failed read; an empty list is a good one", async () => {
  for (const [answer, failed] of [[{}, true], [{ ok: true }, true], [{ agents: "x" }, true], [{ agents: [] }, false]]) {
    forgetMachines();
    const out = await otherMachinesAgents({ api: async (/** @type {string} */ p) => (p === "/api/places/machines/" ? { machines: [{ id: "box-1", name: "Rosa's box" }] }
      : p === "/api/places/machines/box-1/agents" ? answer : null) }, undefined);
    assert.equal(!!out[0].why, failed, JSON.stringify(answer));
  }
  forgetMachines();
});

// A machine whose name the server says another of the network's machines shares (one the limit may have left out) never takes an agent by name.
test("a machine whose name is shared with one not listed takes no agent by name", async () => {
  const out = await otherMachinesAgents({ api: async (/** @type {string} */ p) => (p === "/api/places/machines/" ? { machines: [], unrouted: [{ id: "box-a", name: "Twin", kind: "own", sharedName: true }] } : null) }, undefined);
  assert.equal(out[0].machine.sharedName, true, "the mark comes through");
  const m = buildModel({ hereName: "Maya's Mac", agents: HERE, net: NET, others: out });
  assert.equal(m.locations.find((l) => l.unrouted)?.rows.length, 0, "no guess");
  assert.ok(m.locations.find((l) => l.key === "elsewhere")?.rows.some((r) => r.name === "twin-a"), "the agent stays in Other computers");
});
