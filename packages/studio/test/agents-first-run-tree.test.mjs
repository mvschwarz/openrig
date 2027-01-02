// A Hosted customer's first Agents view: "Kernel (Manager)" stays; the Queue worker folds under it, off the
// first view; Core's launch team reads by its name, "Starter team", never the rig id.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { LWORDS } from "../web/places/agents/locations.mjs";

const V = fs.readFileSync(new URL("../web/places/agents/views.mjs", import.meta.url), "utf8");

test("the kernel's Queue worker folds under the Advisor and Operator, one click away", () => {
  assert.equal(LWORDS.kernelGroup, "Kernel (Manager)");
  assert.equal(LWORDS.kernelMore(["Queue worker"]), "Also in your team: Queue worker");
  assert.ok(V.includes('const behind = kernel.filter(isQueueWorker), front = kernel.filter((r) => !behind.includes(r));'));
  assert.ok(V.includes('<details class="v2-kernel-more" data-kernel-more=${behind.length}>'), "folded, never dropped");
  assert.ok(V.includes('r?.a?.about?.logicalId === "queue.worker" || kernelNameOf(parseMachineAgent(r?.id)?.seat ?? r?.id) === "Queue worker"'));
});

test("a machine's line names its launch team by its name, not the rig id", () => {
  assert.ok(V.includes('machine ? rigs.map((/** @type {string} */ g) => rigName(g, l)).join(", ")'));
  assert.equal(LWORDS.team("starter"), "Starter team");
  assert.equal(LWORDS.team("kernel"), "Kernel (Manager)");
  assert.equal(LWORDS.team("acme-site"), "acme-site", "a team a person named keeps its name");
  assert.equal(LWORDS.talkTo("dev-build", "Starter team", true), "Talk to dev-build, the Starter team's lead →");
});

test("the Queue worker folds under 'Also in your team' on a paired machine too, read from its seat in the machine's id", async () => {
  const { isQueueWorker } = await import("../web/places/agents/views.mjs");
  const { KERNEL_RIG } = await import("../web/places/agents/locations.mjs");
  assert.equal(isQueueWorker({ rig: KERNEL_RIG, id: "queue-worker@kernel" }), true, "here");
  assert.equal(isQueueWorker({ rig: KERNEL_RIG, id: "m:box:queue-worker@kernel" }), true, "a paired machine's row");
  assert.equal(isQueueWorker({ rig: KERNEL_RIG, id: "m:box:advisor@kernel" }), false);
});

test("a team named like an object's built-in key reads as its own name", async () => {
  const { LWORDS } = await import("../web/places/agents/locations.mjs");
  for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) assert.equal(LWORDS.team(name), name, name);
});

test("on a paired machine's cards, its Queue worker is drawn under 'Also in your team', not beside the Advisor and Operator", async () => {
  const { toHtml } = await import("./browser/tpl-string.mjs");
  const { buildModel, parseScope, KERNEL_RIG } = await import("../web/places/agents/locations.mjs");
  const { cardsTpl } = await import("../web/places/agents/views.mjs");
  const seat = (name, pod) => ({ id: `m:box:${name}@${KERNEL_RIG}`, seat: `${name}@${KERNEL_RIG}`, name, rig: KERNEL_RIG, pod, app: "claude-code", state: "running", activity: "idle", capabilities: { conversation: true, terminal: true } });
  const m = buildModel({ hereName: "here", agents: [], others: [{ machine: { id: "box", name: "Box" }, agents: [seat("advisor-lead", "advisor"), seat("operator-agent", "operator"), seat("queue-worker", "queue")] }] });
  const ctx = { lead: null, href: (t) => (t.agent ? `/agents/${encodeURIComponent(t.agent)}` : "/"), has: () => false, store: { get: (_k, d) => d, set() {} } };
  const h = toHtml(cardsTpl(m, m.rows, parseScope(""), ctx, "default"));
  const team = h.indexOf("data-kernel-team"), more = h.indexOf("data-kernel-more"), end = h.indexOf("</details>", more);
  assert.ok(team > 0 && more > team, "the machine's kernel group, with its fold");
  assert.match(h.slice(more, end), /Also in your team: queue-worker|Also in your team: Queue worker/, "the fold names it");
  assert.ok(h.indexOf("queue-worker", more) > more && h.indexOf("queue-worker", more) < end, "its card is inside the fold");
  for (const n of ["advisor-lead", "operator-agent"]) { const i = h.indexOf(n, team); assert.ok(i > team && i < more, `${n} is in front, before the fold`); }
});
