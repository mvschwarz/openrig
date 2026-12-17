// Agents' Graph as a network diagram: each rig its lead on top and its pods as columns, the lines its own shape only.
import test from "node:test";
import assert from "node:assert/strict";
import { layoutGraph, leadOf, G } from "../web/places/agents/graph-canvas.mjs";

const a = (name, pod, rig = "r") => ({ id: `${name}@${rig}`, name, pod, cls: "idle" });

test("a rig's lead is its member named lead (Core's pod.lead), else this Studio's lead when it's in the rig, else none", () => {
  assert.equal(leadOf([a("orch-peer", "orch"), a("orch-lead", "orch"), a("dev-impl", "dev")])?.name, "orch-lead");
  assert.equal(leadOf([a("dev-impl", "dev"), a("dev-qa", "dev")], "dev-qa@r")?.name, "dev-qa");
  assert.equal(leadOf([a("dev-impl", "dev")]), null);
  assert.equal(leadOf([a("lead", "")])?.name, "lead", "a member with no pod named lead");
});

test("the layout: the lead centred over its pods, each pod a column, lines from the lead to each pod and down each pod; no lines elsewhere", () => {
  const lay = layoutGraph([{ key: "here", title: "Computer 1", rigs: [{ key: "here|kernel", name: "kernel", rows: [a("advisor-lead", "advisor"), a("operator-agent", "operator"), a("queue-worker", "queue")] }] },
    { key: "net", title: "Elsewhere", rigs: [], loose: [a("writer-a", "", "x"), a("lab-lead", "", "x")] }]);
  const [reg, net] = lay.regions, rig = reg.rigs[0];
  assert.equal(rig.lead?.row.name, "advisor-lead");
  assert.deepEqual(rig.pods.map((p) => p.name), ["operator", "queue"]);
  assert.ok(Math.abs(rig.lead.x + G.nodeW / 2 - (rig.x + rig.w / 2)) < 1, "the lead is centred");
  assert.ok(rig.pods.every((p) => p.y > rig.lead.y + G.nodeH), "pods hang under the lead");
  assert.equal(lay.edges.length, 2 * 2 + 2, "two pods: a spine and a tick each, and a line from the lead to each");
  assert.equal(net.loose.length, 2, "the network's agents: nodes with no lines"); assert.equal(net.rigs.length, 0);
  assert.ok(net.y >= reg.y + reg.h, "regions stack, never overlap");
});

test("a pod with more agents than the cap shows the cap and says how many more; wide rigs wrap to a new row in their region", () => {
  const many = Array.from({ length: 14 }, (_, i) => a(`dev-${i}`, "dev"));
  const lay = layoutGraph([{ key: "h", title: "H", rigs: [{ key: "h|big", name: "big", rows: many }] }]);
  const pod = lay.regions[0].rigs[0].pods[0];
  assert.equal(pod.nodes.length, G.cap); assert.equal(pod.more, 14 - G.cap);
  const wide = Array.from({ length: 12 }, (_, i) => ({ key: `h|r${i}`, name: `r${i}`, rows: [a(`p${i}-x`, `p${i}`, `r${i}`)] }));
  const rigs = layoutGraph([{ key: "h", title: "H", rigs: wide }]).regions[0].rigs;
  assert.ok(new Set(rigs.map((r) => r.y)).size > 1, "they wrap");
  assert.ok(rigs.every((r) => r.x + r.w <= G.regionPad + G.maxRow + 1), "within the row's width");
});
