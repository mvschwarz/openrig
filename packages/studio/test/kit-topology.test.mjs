// The kit's one topology tree (kit/topology.mjs): the same machines, rigs, pods and seats, names, order and counts on the network and in
// every Studio. Fixtures use the inventory's own seat shape (Core's fleet inventory, schema 1, with `pod`) and the network's agent rows.
import test from "node:test";
import assert from "node:assert/strict";
import { buildTopology, walkTopology, seatName, memberOf, hasPods, actionsFor, studioPath, TWORDS } from "../web/kit/topology.mjs";

const seat = (node, logicalId, extra = {}) => ({ node, seat: `${logicalId.replace(".", "-")}@kernel`, logicalId, pod: logicalId.includes(".") ? logicalId.split(".")[0] : null,
  kind: "agent", runtime: "claude-code", state: "running", ...extra });
const names = (nodes) => nodes.map((n) => n.name);
const find = (nodes, id) => { for (const { node } of walkTopology(nodes)) if (node.id === id) return node; return null; };

test("topology compares names numerically and uses IDs to break equivalent name ties", () => {
  const { nodes } = buildTopology({
    apps: [
      { id: "z-2", name: "desk2", app: "codex" },
      { id: "first", name: "Desk1", app: "codex" },
      { id: "last", name: "desk10", app: "codex" },
      { id: "a-2", name: "DESK02", app: "codex" },
    ],
  });
  assert.deepEqual(nodes[0].children.map((node) => node.id), ["net:first", "net:a-2", "net:z-2", "net:last"]);
});

test("a seat's one name: its session name before the @, else pod-member, never a dotted id when its pod is known", () => {
  assert.equal(seatName({ node: "n", seat: "dev-build@kernel", logicalId: "dev.build", pod: "dev" }), "dev-build");
  assert.equal(seatName({ node: "n", seat: null, logicalId: "dev.build", pod: "dev" }), "dev-build", "the pod is part of its name");
  assert.equal(seatName({ node: "n", seat: null, logicalId: "helper", pod: null }), "helper");
  assert.equal(memberOf({ node: "n", logicalId: "alpha.x.y", pod: "alpha" }), "x.y");
  // A name that only looks like a pod's isn't read as one.
  assert.equal(memberOf({ node: "n", logicalId: "dev.impl", pod: null }), "dev.impl");
  assert.equal(memberOf({ node: "n", logicalId: "dev.qa", pod: "other" }), "dev.qa");
});

test("order: your machines by name with reached machines nested, then Chat agents, Coding agents, Personal agents, Other agents, then people by name, then Shared; 'you're here' never moves", () => {
  const { nodes } = buildTopology({
    machines: [
      { id: "h-zed", name: "zed-box", rigs: [] }, { id: "h-alpha", name: "alpha-box", rigs: [] },
      { id: "h-reached", name: "station-b-host", through: "h-zed", rigs: [] }, { id: "h-lost", name: "lost", through: "h-gone", rigs: [] },
    ],
    apps: [{ id: "c2", name: "ChatGPT", app: "chatgpt" }, { id: "c1", name: "Claude", app: "claude" }, { id: "h1", name: "Hermes", app: "hermes" },
      { id: "x1", name: "builder", app: "codex" }, { id: "u1", name: "odd", app: null }],
    people: [{ id: "p2", name: "Zoe", agents: [] }, { id: "p1", name: "Maya", agents: [{ id: "a1", name: "Claude", app: "claude" }] }],
    shared: [{ id: "s1", name: "librarian", app: "openrig" }],
    here: "h-zed",
  });
  assert.deepEqual(names(nodes), ["alpha-box", "lost", "zed-box", TWORDS.chatApps, TWORDS.codingApps, TWORDS.personal, TWORDS.internet, "Maya", "Zoe", TWORDS.shared]);
  assert.deepEqual(names(nodes.find((n) => n.id === "apps:personal").children), ["Hermes"]);
  assert.deepEqual(names(nodes.find((n) => n.id === "apps:internet").children), ["odd"], "Other agents: only an app nobody recorded");
  // A group with nothing in it isn't shown.
  assert.deepEqual(names(buildTopology({ apps: [{ id: "c1", name: "Claude", app: "claude" }] }).nodes), [TWORDS.chatApps]);
  const zed = nodes.find((n) => n.id === "h-zed");
  assert.equal(zed.here, true);
  assert.deepEqual(names(zed.children), ["station-b-host"]);
  assert.deepEqual(names(nodes.find((n) => n.id === "apps:chat").children), ["ChatGPT", "Claude"]);
  assert.equal(find(nodes, "net:c1").line, "Claude · in your browser");
  assert.equal(find(nodes, "net:a1").line, "Claude · in Maya's browser");
});

test("inside a machine: rigs, then each rig's seats by name, with no pod level, whatever order the daemon lists them in", () => {
  // As a daemon might list them (launch order, not the spec's): helper is in no pod.
  const rigs = [{ id: "r2", name: "kernel", seats: [seat("n1", "zeta.lead"), seat("n2", "zeta.impl"), seat("n6", "zeta.late"), seat("n3", "alpha.qa"),
    seat("n4", "helper", { seat: null }), seat("n5", "alpha.impl")] }, { id: "r1", name: "build", seats: [] }];
  const { nodes } = buildTopology({ machines: [{ id: "h1", name: "box", rigs }] });
  const [box] = nodes;
  assert.deepEqual(names(box.children), ["build", "kernel"]);
  const kernel = box.children[1];
  // Location › rig › agent: the pod is the first part of each seat's name, so one pod's seats sit together.
  assert.deepEqual(kernel.children.map((c) => [c.kind, c.name]), [["seat", "alpha-impl"], ["seat", "alpha-qa"], ["seat", "helper"], ["seat", "zeta-impl"],
    ["seat", "zeta-late"], ["seat", "zeta-lead"]]);
  // The lead isn't moved first; it's labelled where the data knows it.
  const led = buildTopology({ machines: [{ id: "h1", name: "box", rigs: [{ id: "r", name: "k", seats: [seat("n1", "dev.qa"), seat("n2", "dev.lead", { lead: true })] }] }] });
  assert.deepEqual(led.nodes[0].children[0].children.map((c) => [c.name, c.lead ?? false]), [["dev-lead", true], ["dev-qa", false]]);
  const zed = buildTopology({ machines: [{ id: "h1", name: "box", rigs: [{ id: "r", name: "k", seats: [seat("n1", "dev.alpha"), seat("n2", "dev.zed", { lead: true })] }] }] });
  assert.deepEqual(names(zed.nodes[0].children[0].children), ["dev-alpha", "dev-zed"], "the lead isn't moved first");
});

test("an older publisher's seats (no pod field) list by name, with no pods read out of their names", () => {
  const old = [{ node: "n2", seat: "dev-qa@k", logicalId: "dev.qa", kind: "agent", runtime: "codex" }, { node: "n1", seat: "dev-build@k", logicalId: "dev.build", kind: "agent", runtime: "claude-code" }];
  assert.equal(hasPods({ id: "r", name: "k", seats: old }), false);
  const { nodes } = buildTopology({ machines: [{ id: "h1", name: "box", rigs: [{ id: "r", name: "k", seats: old }] }] });
  assert.deepEqual(nodes[0].children[0].children.map((c) => [c.kind, c.name]), [["seat", "dev-build"], ["seat", "dev-qa"]]);
});

test("same-named seats on two machines are two rows in two places, with origin-qualified ids and a card line that names the machine", () => {
  const m = (id, name) => ({ id, name, rigs: [{ id: "r", name: "kernel", seats: [seat("n1", "dev.build", { seat: "dev-build@kernel" })] }] });
  const { nodes, count } = buildTopology({ machines: [m("h1", "laptop"), m("h2", "station-b-host")] });
  const rows = [...walkTopology(nodes)].filter(({ node }) => node.kind === "seat").map(({ node }) => [node.id, node.name, node.line]);
  assert.deepEqual(rows, [["h1/n1", "dev-build", "Claude Code · kernel · laptop"], ["h2/n1", "dev-build", "Claude Code · kernel · station-b-host"]]);
  assert.equal(count.agents, 2);
});

test("one count: AI seats and chat apps count, a service is shown as Service and isn't counted", () => {
  const { nodes, count } = buildTopology({
    machines: [{ id: "h1", name: "box", rigs: [{ id: "r", name: "k", seats: [seat("n1", "dev.build"), seat("n2", "infra.term", { kind: "service", runtime: "terminal" })] }] }],
    apps: [{ id: "c1", name: "Claude", app: "claude" }], people: [{ id: "p1", name: "Maya", agents: [{ id: "a1", name: "Gemini", app: "gemini" }] }],
    shared: [{ id: "s1", name: "librarian" }],
  });
  assert.deepEqual(count, { agents: 4, services: 1 });
  const svc = find(nodes, "h1/n2");
  assert.equal(svc.service, true);
  assert.equal(svc.line, TWORDS.service);
});

test("a network agent that is a seat is that seat's one row: joined by machine and its network name, with the network name as a quiet alias", () => {
  const { nodes, count } = buildTopology({
    machines: [{ id: "h1", name: "box", rigs: [{ id: "r", name: "k", seats: [seat("n1", "dev.lead", { seat: "dev-lead@k", participant: { network: "net1", name: "studio-lead" } })] }] }],
    shared: [{ id: "x1", name: "studio-lead", machine: "h1" }, { id: "x2", name: "studio-lead", machine: "h9" }, { id: "x3", name: "Studio lead", joinName: "studio-lead", machine: "h1" }],
  });
  assert.equal(find(nodes, "net:x1"), null);
  assert.equal(find(nodes, "net:x3"), null, "joined by its network name when its shown name differs");
  assert.ok(find(nodes, "net:x2"), "the same name on another machine is another agent");
  assert.equal(find(nodes, "h1/n1").alias, "studio-lead");
  assert.equal(count.agents, 2);
});

test("network agents known to run on a machine with no seat to join sit under it after its rigs, by name, and count", () => {
  const { nodes, count } = buildTopology({ machines: [{ id: "h1", name: "rosa-mini", rigs: [{ id: "r", name: "k", seats: [seat("n1", "dev.build")] }],
    agents: [{ id: "x2", name: "zed-lead", app: "openrig" }, { id: "x1", name: "abel", app: "openrig" }] }] });
  assert.deepEqual(nodes[0].children.map((c) => [c.kind, c.name]), [["rig", "k"], ["agent", "abel"], ["agent", "zed-lead"]]);
  assert.equal(count.agents, 3);
});

test("actions: everything here; elsewhere a link to that machine's Studio when it reported an address, else a plain line, never a guessed address", () => {
  const withAddr = { id: "h2", name: "station-b-host", addresses: [{ url: "https://station-b.example.ts.net", kind: "tailnet" }] };
  const without = { id: "h3", name: "laptop", addresses: null };
  const here = actionsFor({ id: "h1", name: "box" }, new Set(["h1"]));
  assert.ok(Object.values(here).every((r) => r.mode === "here"));
  const link = actionsFor(withAddr, new Set(["h1"]));
  assert.deepEqual([link.Open.mode, link.Work.mode, link.Ask.mode], ["here", "link", "link"], "a seat the network doesn't reach: Work and Ask are in its Studio");
  const onNet = actionsFor(withAddr, new Set(), true);
  assert.deepEqual([onNet.Work.mode, onNet.Ask.mode, onNet.Terminal.mode], ["here", "here", "link"], "on the network: Work and Ask here, Terminal in its Studio");
  assert.deepEqual(link.Terminal, { mode: "link", machine: "h2", words: "Terminal · in station-b-host's Studio ↗",
    hint: "Opens station-b-host's Studio on this agent. It asks you to sign in only if that Studio has its own sign-in." });
  assert.deepEqual(actionsFor(without, new Set()).Files, { mode: "elsewhere", words: "Files is in laptop's own Studio. Open it there." });
  assert.equal(actionsFor({ id: "h4", name: "hosted-box", studioUrl: "https://abc.rigs.example/" }, new Set()).Terminal.mode, "link", "a Studio with one known address");
  // A Studio that operates a paired machine (its primary's relay) does those actions there too.
  assert.equal(actionsFor(without, new Set(["h3"])).Talk.mode, "here");
});

test("a seat on a machine reached through a primary opens through the primary's Studio, on its paired seat page; never 'its own Studio' for a machine with none", () => {
  const primary = { id: "rig:p", name: "Fleet", addresses: [{ url: "https://fleet.tail.ts.net", kind: "tailnet" }], rigs: [] };
  const reached = { id: "fleet:host:h9", name: "BOX-02", hostId: "host-99ad", through: "rig:p", rigs: [{ id: "r", name: "k", seats: [seat("n1", "dev.build", { seat: "dev-build@k" })] }] };
  const { nodes } = buildTopology({ machines: [primary, reached] });
  const s = find(nodes, "fleet:host:h9/n1");
  assert.deepEqual(s.actions.Terminal, { mode: "link", machine: "rig:p", hostId: "host-99ad", words: "Terminal · in Fleet's Studio ↗",
    hint: "Opens Fleet's Studio on this agent. It asks you to sign in only if that Studio has its own sign-in." });
  assert.equal(studioPath("dev-build@k", "Terminal", "host-99ad"), "/agents/m%3Ahost-99ad%3Adev-build%40k?tab=term", "the paired seat page there");
  // No entrance anywhere up the chain: the plain line names the machine that reaches it, never the reached one's own Studio.
  const { nodes: n2 } = buildTopology({ machines: [{ ...primary, addresses: null }, reached] });
  assert.equal(find(n2, "fleet:host:h9/n1").actions.Files.words, "Files is in Fleet's own Studio. Open it there.");
  // A Studio that runs the primary (operable) acts on its reached machines' seats there.
  assert.equal(buildTopology({ machines: [primary, reached], here: "rig:p" }).nodes[0].children.find((c) => c.kind === "machine").children[0].children[0].actions.Talk.mode, "here");
});

test("a link opens the machine's own Studio on the same seat and the action's tab, never its home page", () => {
  assert.equal(studioPath("dev-build@kernel", "Terminal"), "/agents/dev-build%40kernel?tab=term");
  assert.equal(studioPath("dev-build@kernel", "Talk"), "/agents/dev-build%40kernel?tab=conv");
  assert.equal(studioPath("dev-build@kernel", "Work"), "/agents/dev-build%40kernel?tab=work");
  assert.equal(studioPath("dev-build@kernel", "Open"), "/agents/dev-build%40kernel");
});

test("the four kinds of 'not here': not shared, not read yet, stale with its time; the node stays either way", () => {
  const { nodes } = buildTopology({
    time: (iso) => iso.slice(11, 16),
    machines: [
      { id: "a", name: "a-unshared", shared: false, read: "ok", complete: true, rigs: null },
      { id: "b", name: "b-never", read: "unreachable", complete: false, asOf: null },
      { id: "c", name: "c-stale", read: "unreachable", complete: false, asOf: "2026-12-08T22:41:00Z", rigs: [{ id: "r", name: "k", seats: [seat("n1", "dev.x")] }] },
      { id: "d", name: "d-fine", read: "ok", complete: true, asOf: "2026-12-08T22:50:00Z", rigs: [] },
    ],
  });
  // d-fine was read and holds nothing: it folds into Not connected at the end; the three unknown ones stay where they are.
  assert.deepEqual(nodes.map((n) => [n.name, n.note ?? "", n.detail ?? ""]), [["a-unshared", TWORDS.notShared, TWORDS.notShared], ["b-never", TWORDS.notReadYet, TWORDS.notReadYet],
    ["c-stale", "as of 22:41", "Couldn't read c-stale at the last check. Showing what it had at 22:41."], [TWORDS.notConnected, "", ""]]);
  assert.deepEqual(nodes[3].children.map((n) => [n.name, n.note ?? ""]), [["d-fine", ""]]);
  assert.equal(nodes[2].children[0].children[0].id, "c/n1", "what a stale machine had is still shown");
});

test("the same inputs build the same tree on both entrances; only the actions differ", () => {
  const input = { machines: [{ id: "h1", name: "box", addresses: [{ url: "https://box.ts.net", kind: "tailnet" }], rigs: [{ id: "r", name: "k", seats: [seat("n1", "dev.build")] }] }],
    apps: [{ id: "c1", name: "Claude", app: "claude" }] };
  const studio = buildTopology({ ...input, here: "h1" }), network = buildTopology({ ...input, here: null });
  const shape = (t) => [...walkTopology(t.nodes)].map(({ node, path }) => [path.join(">"), node.kind, node.id, node.name, node.line ?? ""]);
  assert.deepEqual(shape(studio), shape(network));
  assert.deepEqual(studio.count, network.count);
  assert.equal(find(studio.nodes, "h1/n1").actions.Terminal.mode, "here");
  assert.equal(find(network.nodes, "h1/n1").actions.Terminal.mode, "link");
});

test("one Not connected group at the end folds machines with nothing on them and agents disconnected for more than a week; still listed", async () => {
  const { buildTopology, TWORDS, NOT_CONNECTED_AFTER_MS } = await import("../web/kit/topology.mjs");
  const now = Date.parse("2026-12-10T00:00:00Z"), ago = (d) => new Date(now - d * 86400000).toISOString();
  const t = buildTopology({ now, here: "here",
    machines: [{ id: "here", name: "This Mac", rigs: [] }, { id: "host-a", name: "OpenRig host-a", read: "ok", complete: true, rigs: [], agents: [] },
      { id: "unread", name: "Unread box", read: "not-read", rigs: null }, { id: "box", name: "box", read: "ok", rigs: [{ id: "r", name: "r", seats: [{ node: "lead", logicalId: "lead", kind: "agent" }] }] }],
    apps: [{ id: "cc", name: "Claude Code", app: "claude-code", goneSince: ago(9) }, { id: "cur", name: "cursor", app: "cursor", goneSince: ago(10) },
      { id: "gpt", name: "chatgpt", app: "chatgpt" }, { id: "recent", name: "codex", app: "codex", goneSince: ago(2) }] });
  const top = t.nodes.map((n) => n.id);
  assert.equal(top.at(-1), "dormant", "at the end of the tree");
  const d = t.nodes.at(-1);
  assert.equal(d.name, TWORDS.notConnected); assert.equal(d.name, "Not connected");
  assert.deepEqual(d.children.map((n) => n.id), ["net:cc", "net:cur", "host-a"], "by name: the long-gone agents and the empty machine");
  assert.ok(top.includes("here"), "this Studio's own machine never folds, even with nothing on it");
  assert.ok(top.includes("unread"), "a machine not read yet is unknown, not empty");
  assert.ok(!top.includes("apps:internet"), "an app group the fold empties goes");
  assert.deepEqual(t.nodes.find((n) => n.id === "apps:coding").children.map((n) => n.id), ["net:recent"], "two days gone stays where it runs");
  assert.equal(NOT_CONNECTED_AFTER_MS, 7 * 86400000);
  assert.ok(!buildTopology({ apps: [{ id: "cc", name: "cc", app: "claude-code", goneSince: ago(30) }] }).nodes.some((n) => n.id === "dormant"), "no clock given: no agent folds");
});

test("'Not read yet' only while nothing on the machine reports: an active agent of it (Machine.live) drops the note", async () => {
  const { buildTopology, TWORDS } = await import("../web/kit/topology.mjs");
  const m = (live) => buildTopology({ machines: [{ id: "v", name: "vps-box-01", read: "not-read", complete: false, asOf: null, rigs: null, live,
    agents: [{ id: "lead", name: "shop-lead", app: "openrig" }] }] }).nodes[0];
  assert.equal(m(false).note, TWORDS.notReadYet);
  assert.equal(m(true).note, undefined, "its seat is Active: no machine note");
});

// 1.22.1: Mistral (Le Chat) and Grok (grok.com) are web chats a person connects, stored as their own apps, so they are chat apps like
// Claude, ChatGPT and Gemini, never "Other agents"; their kind word is "Chat agent".
test("kit 1.22.1: Mistral and Grok are chat apps; their kind is Chat agent", async () => {
  const { placeOf, APPS } = await import("../web/kit/topology.mjs");
  const { KINDS } = await import("../web/kit/agent-view.mjs");
  for (const app of ["mistral", "grok"]) { assert.equal(placeOf(app), "chat", app); assert.equal(KINDS[app], "Chat agent", app); }
  assert.deepEqual([APPS.mistral, APPS.grok], ["Mistral", "Grok"]);
  assert.equal(placeOf("hermes"), "personal", "Hermes is a personal agent"); assert.equal(placeOf("openclaw"), "personal"); assert.equal(placeOf("cursor"), "coding"); assert.equal(placeOf("mistral"), "chat"); assert.equal(placeOf("nobody-knows"), "internet", "an unknown app is Other agents")
});

// Kit 1.36.3: a Gemini CLI agent on a named computer read "on the internet".
test("Gemini CLI is a coding agent, grouped with Claude Code and Codex; the Gemini chat app stays a chat app", async () => {
  const { placeOf, CODING } = await import("../web/kit/topology.mjs");
  assert.ok(CODING.has("gemini-cli"));
  assert.equal(placeOf("gemini-cli"), "coding");
  assert.equal(placeOf("gemini"), "chat");
});
