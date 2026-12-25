// A machine linked without Tailscale whose key was refused showed only "Couldn't read
// dana-laptop at the last check. Showing what it had at …" for the ten minutes its last-seen agents are kept, never what to do. The list said
// link: "refused", but otherMachinesAgents rebuilt each machine as { id, name, page } and dropped it, so the location model's reason
// (MWORDS.dialRefused / dialWaiting) never fired.
import test from "node:test";
import assert from "node:assert/strict";
import { MWORDS } from "../web/places/agents/machines.mjs";
// Each case its own module instance: machines.mjs keeps the list it read for ten minutes (readKept), as the page does.
let n = 0;
const fresh = async () => (await import(`../web/places/agents/machines.mjs?case=${++n}`)).otherMachinesAgents;
import { buildModel } from "../web/places/agents/locations.mjs";

const lastSeen = "2026-12-05T16:16:30.875Z";
const ctxFor = (link) => ({
  api: async (p) => p === "/api/places/machines/"
    ? { machines: [{ id: "dana-laptop", name: "dana-laptop", reach: "unreachable", ...(link ? { link } : {}) }] }
    : { machine: { id: "dana-laptop", name: "dana-laptop" }, readAt: lastSeen, why: "dana-laptop couldn't be reached just now. These are its agents as last seen.",
        agents: [{ id: "m:dana-laptop:advisor-lead@kernel", seat: "advisor-lead@kernel", name: "advisor-lead", rig: "kernel", app: "claude-code", state: "running", activity: "idle" }] },
});

for (const [link, words] of [["refused", MWORDS.dialRefused("dana-laptop")], ["never-connected", MWORDS.dialWaiting("dana-laptop")]]) {
  test(`a ${link} link is the location's reason, even while its last-seen agents are kept`, async () => {
    const others = await (await fresh())(ctxFor(link), undefined);
    assert.equal(others[0].machine.link, link, "the link state rides along");
    const loc = buildModel({ hereName: "General team", others }).locations.find((l) => l.key === "m:dana-laptop");
    assert.equal(loc.why, words);
    assert.equal(loc.readAt, null, "no 'Can't reach … right now. Showing what it had' over a reason that says what to do");
    assert.equal(loc.rows.length, 1, "its agents still show, as last seen");
  });
}

test("a link that's just down keeps the last-seen note, and an odd link value isn't passed on", async () => {
  const down = await (await fresh())(ctxFor("down"), undefined);
  const loc = buildModel({ hereName: "General team", others: down }).locations.find((l) => l.key === "m:dana-laptop");
  assert.equal(loc.readAt, lastSeen);
  const odd = await (await fresh())(ctxFor("<b>x</b>"), undefined);
  assert.equal(odd[0].machine.link, undefined);
});

// The same dropped link also left Forget's confirm on the Tailscale words for a machine linked without Tailscale (views.mjs passes
// dial = typeof l.link === "string"; it read "… use Tailscale's access rules." for dana-laptop).
test("a connected machine that dials in carries its link, so Forget's confirm says its key is deleted", async () => {
  const ctx = { api: async (p) => p === "/api/places/machines/" ? { machines: [{ id: "dana-laptop", name: "dana-laptop", reach: "reachable", link: "connected" }] }
    : { machine: { id: "dana-laptop", name: "dana-laptop" }, agents: [{ id: "m:dana-laptop:advisor-lead@kernel", seat: "advisor-lead@kernel", name: "advisor-lead", rig: "kernel", state: "running" }] } };
  const others = await (await fresh())(ctx, undefined);
  const loc = buildModel({ hereName: "General team", others }).locations.find((l) => l.key === "m:dana-laptop");
  assert.equal(loc.link, "connected");
  assert.equal(loc.why, "", "a connected machine has no reason line");
});
