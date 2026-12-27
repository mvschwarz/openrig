// A slow or cut machine read, on the page: a machine's list cut at the read's bounds says how much was shown (never as if whole), an agent left
// out of the part read isn't said to be gone from the machine, and a paired agent's Conversation keeps why it can't be typed into even when
// its conversation couldn't be read.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { MWORDS } from "../web/places/agents/machines.mjs";
import { pairedConversationApi } from "../web/places/agents/machine-seat.mjs";
import { buildModel } from "../web/places/agents/locations.mjs";
import { locationTpl } from "../web/places/agents/views.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

let n = 0;
const fresh = async () => (await import(`../web/places/agents/machines.mjs?case=${++n}`)).otherMachinesAgents;
const src = (f) => fs.readFileSync(new URL(`../web/places/agents/${f}`, import.meta.url), "utf8");

test("the read's cut reaches the page with the machine's agents", async () => {
  const ctx = { api: async (p) => (p === "/api/places/machines/" ? { machines: [{ id: "big", name: "Big box", reach: "reachable" }] }
    : { machine: { id: "big", name: "Big box" }, agents: [{ id: "m:big:a@r", seat: "a@r", name: "a", rig: "r", app: "claude-code", state: "running" }], truncated: { rigs: 0, agents: 6, services: 0 } }) };
  const others = await (await fresh())(ctx, undefined);
  assert.deepEqual(others[0].truncated, { rigs: 0, agents: 6, services: 0 });
});

test("the words: how many are shown and how many the read left out, and an agent outside the part read", () => {
  assert.equal(MWORDS.cut(300, { rigs: 0, agents: 6, services: 0 }), "Showing 300 agents; 6 more were left out of this read.");
  assert.equal(MWORDS.cut(300, { rigs: 0, agents: 1, services: 0 }), "Showing 300 agents; 1 more was left out of this read.");
  assert.equal(MWORDS.cut(300, { rigs: 2, agents: 6, services: 0 }), "Showing 300 agents; 6 more were left out of this read, and 2 more rigs weren't read.");
  assert.equal(MWORDS.cut(40, { rigs: 3, agents: 0, services: 0 }), "Showing 40 agents; 3 more rigs weren't read.");
  assert.equal(MWORDS.cut(2, { rigs: 0, agents: 0, services: 1 }), "Showing 2 agents; some of this machine's services weren't read.", "services are never counted as agents");
  assert.equal(MWORDS.notInPart("Big box"), "This agent isn't in the part of Big box's agents Studio read: the list was cut short.");
  const page = src("machines.mjs");
  assert.match(page, /r\.truncated \? html`<p class="sub" style="padding:0 8px 8px" data-machine-cut>\$\{MWORDS\.cut\(agents\.length, r\.truncated\)\}/, "the group says the cut");
  assert.match(page, /r\?\.truncated\?\.agents \|\| r\?\.truncated\?\.rigs \? MWORDS\.notInPart\(name\) : MWORDS\.notHere\(name\)/,
    "a missing agent in a list cut short of agents or rigs: not in the part read; a services-only cut is a whole agent list, so it's gone");
});

test("a paired agent whose conversation couldn't be read still says why it can't be typed into", async () => {
  const who = { machine: "peer", seat: "work-builder@peerwork", agent: "work-builder", machineName: "Build VM" };
  for (const typing of ["off", "unknown"]) {
    const ctx = { api: async (u) => (/\/current$/.test(u) ? { ok: false, why: "Couldn't read it." } : /only=typing$/.test(u) ? { ok: true, typing } : null) };
    const r = await pairedConversationApi(ctx, who).read({});
    assert.equal(r.ok, false); assert.equal(r.typing, typing, typing); assert.equal(r.machine, "Build VM");
  }
  // The typing read failed too: unknown, never an empty reason.
  const none = await pairedConversationApi({ api: async () => null }, who).read({});
  assert.equal(none.typing, "unknown");
  // Typing is on, but the conversation couldn't be read: Send stays (it can be typed into), never a locked box with no reason.
  const on = await pairedConversationApi({ api: async (u) => (/\/current$/.test(u) ? { ok: false, why: "Couldn't read it." } : /only=typing$/.test(u) ? { ok: true, typing: "on" } : null) }, who).read({});
  assert.equal(on.ok, false); assert.equal(on.canSend, true, "typing on rides along with the failed read");
  assert.match(src("index.mjs"), /if \(!local && \(r\.ok !== false \|\| typeof r\.typing === "string"\)\) \{ typing = /, "the page takes the reason whether or not the conversation was read");
  assert.match(src("index.mjs"), /if \(r\.ok !== false \|\| typeof r\.canSend === "boolean"\) canSend = r\.canSend === true;/, "and whether it can be typed into");
});

test("a machine's Location page says its list was cut, as its group does", () => {
  const others = [{ machine: { id: "big", name: "Big box" }, agents: [{ id: "m:big:a@r", seat: "a@r", name: "a", rig: "r", app: "claude-code", state: "running" }],
    truncated: { rigs: 0, agents: 6, services: 0 } }];
  const m = buildModel({ hereName: "General team", others }), loc = m.locations.find((l) => l.key === "m:big");
  assert.deepEqual(loc.truncated, { rigs: 0, agents: 6, services: 0 }, "the Location carries the cut");
  const ctx = { href: () => "#", lead: null, has: () => false, cloud: {}, workspace: "General team" };
  assert.match(toHtml(locationTpl(m, loc, ctx)), /data-location-cut>Showing 1 agent; 6 more were left out of this read\.</);
});

test("a services cut beside a rig that couldn't be read never says 'all' agents", () => {
  const others = [{ machine: { id: "big", name: "Big box" }, agents: [{ id: "m:big:a@r", seat: "a@r", name: "a", rig: "r", app: "claude-code", state: "running" },
    { id: "m:big:b@r", seat: "b@r", name: "b", rig: "r", app: "claude-code", state: "running" }], unreadRigs: ["lab"], truncated: { rigs: 0, agents: 0, services: 1 } }];
  const m = buildModel({ hereName: "General team", others }), loc = m.locations.find((l) => l.key === "m:big");
  const h = toHtml(locationTpl(m, loc, { href: () => "#", lead: null, has: () => false, cloud: {}, workspace: "General team" }));
  assert.match(h, /data-location-cut>Showing 2 agents; some of this machine&#39;s services weren&#39;t read\.<|data-location-cut>Showing 2 agents; some of this machine's services weren't read\.</);
  assert.doesNotMatch(h, /Showing all/);
});

test("an agent cut beside a rig that couldn't be read says how many were left out, never a total", () => {
  // One rig read 306 agents (300 kept, 6 counted past the bound); another failed for a reason that isn't a timeout, so its agents are
  // unknown and 306 is no total for the machine.
  const others = [{ machine: { id: "big", name: "Big box" }, agents: [{ id: "m:big:a@r", seat: "a@r", name: "a", rig: "r", app: "claude-code", state: "running" }],
    unreadRigs: ["lab"], truncated: { rigs: 0, agents: 6, services: 0 } }];
  const m = buildModel({ hereName: "General team", others }), loc = m.locations.find((l) => l.key === "m:big");
  const h = toHtml(locationTpl(m, loc, { href: () => "#", lead: null, has: () => false, cloud: {}, workspace: "General team" }));
  assert.match(h, /data-location-cut>Showing 1 agent; 6 more were left out of this read\.</);
  assert.doesNotMatch(h, /Showing \d+ of /, "no total that isn't known");
  assert.match(h, /lab/, "the rig that couldn't be read is still named");
});

test("a paired agent whose typing check fails still says why its box is locked, even when its conversation was read", async () => {
  const who = { machine: "peer", seat: "work-builder@peerwork", agent: "work-builder", machineName: "Build VM" };
  const ctx = { api: async (u) => (/\/current$/.test(u) ? { ok: true, messages: [] } : /only=typing$/.test(u) ? { ok: false, status: 503 } : null) };
  const r = await pairedConversationApi(ctx, who).read({});
  assert.equal(r.canSend, false); assert.equal(r.typing, "unknown"); assert.equal(r.machine, "Build VM");
  const off = await pairedConversationApi({ api: async (u) => (/\/current$/.test(u) ? { ok: true, messages: [] } : { ok: true, typing: "off" }) }, who).read({});
  assert.equal(off.typing, "off", "an explicit off stays off");
});
