// Studio's Agents tree is the kit's one tree (kit/topology.mjs, through locations.mjs topologyOf): the same order, names and counts as the
// network's Agents page. Pods are Core's record (podNamespace through the chat provider and the paired read), never read out of a name when
// Core says; rigs, pods and seats go by name, and the lead is labelled, never moved first.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";
import { agentOf } from "../server/places/machines.mjs";
import { buildModel, topologyOf, rigsOf, LWORDS } from "../web/places/agents/locations.mjs";
import { walkTopology } from "../web/kit/topology.mjs";

const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Northwind", lead: null, customer: null, owner: { name: "Maya" }, writes: false, appsRoot: null, roots: {}, origins: [], dataDir: null };

async function rosterOf(t, agents) {
  const chat = { handle: async (_req, verb) => (verb === "roster" ? [200, { groups: [{ agents }] }] : [404, {}]) };
  const cfg = { ...CFG };
  const h = await createHost(cfg, { boxChat: chat, fetchImpl: async () => new Response("{}", { status: 404 }) });
  const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  cfg.port = s.address().port;
  return (await (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`)).json()).agents;
}

test("the roster takes each seat's pod as Core records it (from the chat provider); an older provider's seats keep the old reading", async (t) => {
  const seat = (name, logicalId, extra = {}) => ({ key: `k-${name}`, seat: `${name}@team`, runtime: "codex", logicalId, available: true, conversation: "c", state: "running", ...extra });
  const agents = await rosterOf(t, [seat("lead", "alpha.lead", { pod: "alpha" }), seat("helper", "dev.helper", { pod: null }), seat("old", "beta.old")]);
  assert.deepEqual(agents.map((a) => [a.name, a.pod]), [["lead", "alpha"], ["helper", ""], ["old", "beta"]],
    "a seat Core says is in no pod has none, whatever its name looks like");
});

test("a paired machine's seat takes its pod from Core's node row; one Core says is in no pod has none", () => {
  const n = (logicalId, extra = {}) => ({ canonicalSessionName: `${logicalId.replace(".", "-")}@team`, logicalId, runtime: "codex", ...extra });
  assert.equal(agentOf(n("alpha.lead", { podNamespace: "alpha" }), "m1").pod, "alpha");
  assert.equal(agentOf(n("dev.helper", { podNamespace: null }), "m1").pod, "");
  assert.equal(agentOf(n("beta.old"), "m1").pod, "beta", "an older Core with no podNamespace field: as before");
});

test("the tree is the kit's: machines by name with this one marked, rigs and seats by name (no pod level), yours by where they run, each person, Shared", () => {
  const a = (name, rig, pod, extra = {}) => ({ id: `${name}@${rig}`, name, rig, pod, app: "claude-code", state: "running", capabilities: {}, about: {}, ...extra });
  const net = { network: { name: "Harbor" }, agents: [
    { id: "n1", name: "ana-chatgpt", app: "chatgpt", owner: { label: "Ana", role: "member" } },
    { id: "n2", name: "my-claude", app: "claude", owner: { role: "yours", label: "You" } },
    { id: "n3", name: "librarian", app: "openrig", owner: { role: "shared" } },
    { id: "n4", name: "ben-codex", app: "codex", owner: { label: "Ben", role: "member" } }] };
  const model = buildModel({ hereName: "zed-box", agents: [a("zed-qa", "web", "zeta"), a("abe-lead", "web", "alpha"), a("solo", "ops", "")], net, owner: true });
  const t = topologyOf(model, { lead: "zed-qa@web" });
  assert.deepEqual(t.nodes.map((n) => [n.kind, n.name]), [["machine", "zed-box"], ["apps", "Chat agents"], ["person", "Ana"], ["person", "Ben"], ["shared", "Shared"]]);
  const [box] = t.nodes;
  assert.equal(box.here, true);
  assert.deepEqual(box.children.map((r) => r.name), ["ops", "web"]);
  const web = box.children[1];
  assert.deepEqual(web.children.map((s) => [s.kind, s.name, s.lead ?? false]), [["seat", "abe-lead", false], ["seat", "zed-qa", true]]);
  // Every seat and agent node carries its Row, so cards, table and selection keep working.
  for (const { node } of walkTopology(t.nodes)) if (node.kind === "seat" || node.kind === "app" || node.kind === "agent") assert.ok(model.rows.includes(node.state), node.id);
  // The one count: every agent the tree shows.
  assert.equal(t.count.agents, model.rows.length);
});

test("Cards and Table list rigs and pods by name too, with no lead first", () => {
  const r = (name, rig, pod) => ({ id: `${name}@${rig}`, name, rig, pod });
  const rigs = rigsOf(/** @type {any} */ ([r("z1", "zed", "b"), r("lead", "zed", "a"), r("x", "abc", ""), r("y", "abc", "p")]), "lead@zed");
  assert.deepEqual(rigs.map((g) => [g.rig, g.pods.map((p) => [p.pod, p.rows.map((x) => x.name)])]),
    [["abc", [["p", ["y"]], ["", ["x"]]]], ["zed", [["a", ["lead"]], ["b", ["z1"]]]]]);
  assert.ok(LWORDS.allAgents);
});

test("a paired machine's services sit with their rig in the tree, shown and not counted, never a row", () => {
  const seat = (name, pod) => ({ id: `m:shop-b:${name}@shop`, seat: `${name}@shop`, name, rig: "shop", pod, app: "claude-code", state: "running", capabilities: {}, about: {} });
  const others = [{ machine: { id: "shop-b", name: "Shop B" }, agents: [seat("build", "dev"), seat("qa", "dev")],
    services: [{ id: "m:shop-b:runner@shop", seat: "runner@shop", name: "runner", rig: "shop", pod: "ops", state: "running" },
      { id: "m:shop-b:build@shop", seat: "build@shop", name: "build", rig: "shop", pod: "ops", state: "detached" }] }];
  const model = buildModel({ hereName: "fleet", agents: [], others, owner: true });
  const t = topologyOf(model);
  const b = [...walkTopology(t.nodes)].map(({ node }) => node).find((n) => n.kind === "machine" && n.name === "Shop B");
  const shop = b.children.find((r) => r.name === "shop");
  assert.deepEqual(shop.children.map((s) => [s.name, s.service ?? false]),
    [["build", false], ["build", true], ["qa", false], ["runner", true]], "same-named seats stay apart: the second build is the service");
  assert.equal(t.count.agents, 2); assert.equal(t.count.services, 2);
  assert.equal(model.rows.length, 2, "services are never rows: not in cards, the table, counts, Needs you or Ask");
  const svc = shop.children.filter((s) => s.service).map((s) => s.state.svc);
  assert.deepEqual(svc.map((s) => [s.name, s.words, s.cls]), [["build", "Stopped unexpectedly", "lost"], ["runner", "Running", "idle"]]);
  for (const s of shop.children.filter((x) => x.service)) assert.ok(!("id" in s.state), "a service's state carries no row id, so the rig's count skips it");
});

test("two members with the same name stay two people where the network gives their ids; with no id, by name as before", () => {
  const net = { network: { name: "Harbor" }, agents: [
    { id: "n1", name: "ana-gpt", app: "chatgpt", owner: { label: "Ana", role: "member", id: "p1" } },
    { id: "n2", name: "ana-claude", app: "claude", owner: { label: "Ana", role: "member", id: "p2" } },
    { id: "n3", name: "ben-a", app: "codex", owner: { label: "Ben", role: "member" } },
    { id: "n4", name: "ben-b", app: "codex", owner: { label: "Ben", role: "member" } }] };
  const t = topologyOf(buildModel({ hereName: "box", agents: [], net, owner: true }));
  const people = t.nodes.filter((n) => n.kind === "person").map((n) => [n.name, n.children.map((c) => c.name)]);
  assert.deepEqual(people, [["Ana", ["ana-gpt"]], ["Ana", ["ana-claude"]], ["Ben", ["ben-a", "ben-b"]]]);
});
