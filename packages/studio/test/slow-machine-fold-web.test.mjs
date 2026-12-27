// The slow-machine fold, on the page: a machine's list cut at the read's bounds says how much was shown (never as if whole), an agent left
// out of the part read isn't said to be gone from the machine, and a paired agent's Conversation keeps why it can't be typed into even when
// its conversation couldn't be read.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { MWORDS } from "../web/places/agents/machines.mjs";
import { pairedConversationApi } from "../web/places/agents/machine-seat.mjs";

let n = 0;
const fresh = async () => (await import(`../web/places/agents/machines.mjs?case=${++n}`)).otherMachinesAgents;
const src = (f) => fs.readFileSync(new URL(`../web/places/agents/${f}`, import.meta.url), "utf8");

test("F1: the read's cut reaches the page with the machine's agents", async () => {
  const ctx = { api: async (p) => (p === "/api/places/machines/" ? { machines: [{ id: "big", name: "Big box", reach: "reachable" }] }
    : { machine: { id: "big", name: "Big box" }, agents: [{ id: "m:big:a@r", seat: "a@r", name: "a", rig: "r", app: "claude-code", state: "running" }], truncated: { rigs: 0, nodes: 6 } }) };
  const others = await (await fresh())(ctx, undefined);
  assert.deepEqual(others[0].truncated, { rigs: 0, nodes: 6 });
});

test("F1: the words: how many of how many are shown, and an agent outside the part read", () => {
  assert.equal(MWORDS.cut(300, { rigs: 0, nodes: 6 }), "Showing 300 of 306 agents.");
  assert.equal(MWORDS.cut(300, { rigs: 2, nodes: 6 }), "Showing 300 of more than 306 agents; 2 more rigs weren't read.");
  assert.equal(MWORDS.cut(40, { rigs: 3, nodes: 0 }), "Showing 40 agents; 3 more rigs weren't read.");
  assert.equal(MWORDS.notInPart("Big box"), "This agent isn't in the part of Big box's agents Studio read: the list was cut short.");
  const page = src("machines.mjs");
  assert.match(page, /r\.truncated \? html`<p class="sub" style="padding:0 8px 8px" data-machine-cut>\$\{MWORDS\.cut\(agents\.length, r\.truncated\)\}/, "the group says the cut");
  assert.match(page, /r\?\.truncated \? MWORDS\.notInPart\(name\) : MWORDS\.notHere\(name\)/, "a missing agent in a cut list: not in the part read");
});

test("F5: a paired agent whose conversation couldn't be read still says why it can't be typed into", async () => {
  const who = { machine: "peer", seat: "work-builder@peerwork", agent: "work-builder", machineName: "Build VM" };
  for (const typing of ["off", "unknown"]) {
    const ctx = { api: async (u) => (/\/current$/.test(u) ? { ok: false, why: "Couldn't read it." } : /only=typing$/.test(u) ? { ok: true, typing } : null) };
    const r = await pairedConversationApi(ctx, who).read({});
    assert.equal(r.ok, false); assert.equal(r.typing, typing, typing); assert.equal(r.machine, "Build VM");
  }
  // The typing read failed too: unknown, never an empty reason.
  const none = await pairedConversationApi({ api: async () => null }, who).read({});
  assert.equal(none.typing, "unknown");
  assert.match(src("index.mjs"), /if \(!local && \(r\.ok !== false \|\| typeof r\.typing === "string"\)\) \{ typing = /, "the page takes the reason whether or not the conversation was read");
});
