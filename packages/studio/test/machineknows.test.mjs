// What it knows for an agent on a paired machine: its seat's LEARNED.md and RECAP.md are kept on that machine. This version of OpenRig can't
// read them from there (its Core answers a ?host= read from THIS machine's folders), so nothing is asked and the tab says where they show.
// Invented machines and seats.
import test from "node:test";
import assert from "node:assert/strict";
import { createMachineKnows, KNOWS_WORDS } from "../server/places/machineknows.mjs";

const machines = { machines: async () => ({ machines: [{ id: "laptop", name: "Rosa's laptop" }] }) };
// Core's answer to any read: THIS machine's seat files, as a Core without the relay gives them for a ?host= read.
const LOCAL = { status: 200, body: { rig: "team", seat: "builder-1", files: [{ name: "RECAP.md", source: "canonical", content: "this computer's recap" }] } };
function call(path = "/laptop/builder-1%40team/knows", method = "GET", url = "") {
  const asked = [];
  const daemon = { get: async (/** @type {string} */ u) => { asked.push(u); return LOCAL; } };
  let out = null;
  const json = (/** @type {number} */ code, /** @type {any} */ body) => { out = { code, body }; };
  return createMachineKnows({ machines })({ method, url }, null, { path, daemon, json }).then((handled) => ({ handled, out, asked }));
}

test("a paired seat: nothing is read (Core would answer with this machine's files); the tab says where the knowledge is and shows", async () => {
  const { handled, out, asked } = await call();
  assert.equal(handled, true);
  assert.ok(!asked.some((u) => u.startsWith("/api/context-packs")), "no seat-knowledge read for another machine");
  assert.equal(out.code, 200);
  assert.deepEqual(out.body, { ok: false, why: KNOWS_WORDS.elsewhere("Rosa's laptop") });
  assert.doesNotMatch(JSON.stringify(out.body), /this computer's recap/);
  assert.match(KNOWS_WORDS.elsewhere("Rosa's laptop"), /kept on Rosa's laptop and shows in Rosa's laptop's own Studio/);
  const one = await call(undefined, "GET", "/api/places/machineknows/laptop/builder-1%40team/knows?name=RECAP.md");
  assert.deepEqual(one.out.body, { ok: false, why: KNOWS_WORDS.elsewhere("Rosa's laptop") }, "one of its files: the same answer");
});

test("a machine home doesn't list, a bad seat, another verb: refused", async () => {
  const none = await call("/elsewhere/builder-1%40team/knows");
  assert.equal(none.out.code, 404); assert.equal(none.out.body.why, KNOWS_WORDS.machine);
  const bad = await call("/laptop/..%2Fetc%40team/knows");
  assert.equal(bad.out.body.ok, false); assert.equal(bad.out.body.why, KNOWS_WORDS.seat);
  const post = await call("/laptop/builder-1%40team/knows", "POST");
  assert.equal(post.out.code, 405);
  const other = await call("/laptop/builder-1%40team/talk");
  assert.equal(other.handled, false, "not this place's route");
});
