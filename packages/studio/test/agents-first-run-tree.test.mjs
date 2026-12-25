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
