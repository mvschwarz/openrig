// Network outage: a person's own
// Studio keeps working when openrig.ai or the network hub drops. Invented answers; no real Core, hub or Cloud.
import test from "node:test";
import assert from "node:assert/strict";
import { noAnswerTo, readBackSaid, restartSaid } from "../web/places/agents/agent-page.mjs";

test("Restart: a gateway's own answer or Core's timeout is no answer (it may have run), never 'Nothing changed'", () => {
  for (const r of [null, { ok: false, status: 0 }, { ok: false, status: 524, unreached: true }, { ok: false, status: 503, unreached: true }, { ok: false, status: 530, unreached: true },
    { ok: false, status: 504, why: "" }, { ok: false, stopped: true, status: 504, why: "" }]) {
    assert.equal(noAnswerTo(r), true, JSON.stringify(r));
    assert.equal(restartSaid("writer", r), "Studio didn't hear back, so it can't say whether writer restarted.", JSON.stringify(r));
  }
  // Studio's own answers stay what they say: the door's unavailable (the request never ran) and Core's refusal.
  assert.equal(noAnswerTo({ ok: false, status: 503, why: "Studio can't confirm your sign-in right now." }), false);
  assert.match(restartSaid("writer", { ok: false, why: "Core didn't stop it, so nothing changed." }), /nothing changed/);
});

test("Restart's read-back says the outcome plainly, and 'restarted' only with evidence", () => {
  const run = (startedAt) => ({ state: "running", about: { startedAt } });
  assert.equal(readBackSaid("writer", run("2026-12-06T17:10:00Z"), { wasOffline: true, startedAt: null }), "writer restarted.", "stopped when pressed, running now");
  assert.equal(readBackSaid("writer", run("2026-12-06T17:10:00Z"), { wasOffline: false, startedAt: "2026-12-06T09:00:00Z" }), "writer restarted.", "a new start time");
  assert.equal(readBackSaid("writer", run("2026-12-06T09:00:00Z"), { wasOffline: false, startedAt: "2026-12-06T09:00:00Z" }), "", "running all along: Studio can't say");
  assert.equal(readBackSaid("writer", run(null), { wasOffline: false, startedAt: null }), "", "no start time: can't say");
  // Stopped may be a launch Core is still running: no outcome yet (the read-back holds, then can't tell).
  assert.equal(readBackSaid("writer", { state: "stopped", about: {} }, { wasOffline: false }), "");
  assert.equal(readBackSaid("writer", null, { wasOffline: true }), "", "the read failed: can't say");
});

// The host's side: Core not answering the stop or the launch in time is no answer (the page reads back); Core refusing is still "nothing changed".
import http from "node:http";
import { createHost } from "../server/host.mjs";
const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "op-token", workspace: "Northwind", lead: "team-lead@team", owner: { name: "Maya" }, writes: true, appsRoot: null, roots: {}, origins: [], dataDir: null };
const AGENTS = [{ key: "agent-bbb", seat: "dev-qa@team", runtime: "codex", logicalId: "build.qa", available: true, conversation: "conv-2", state: "running" }];
const chat = { handle: async (req, verb) => verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }] : [200, { messages: [] }] };
const timeout = () => { const e = new Error("The operation was aborted due to timeout"); e.name = "TimeoutError"; throw e; };
async function restartWith(t, { stop, launch }) {
  const writes = [];
  const fetchImpl = async (u, init = {}) => {
    const p = String(u).replace(CFG.daemon, ""), method = init.method ?? "GET";
    if (method !== "GET") writes.push(p);
    if (p === "/api/ps") return new Response(JSON.stringify([{ rigId: "rig-1", name: "team" }]), { status: 200 });
    if (p === "/api/rigs/rig-1/nodes") return new Response(JSON.stringify([{ rigName: "team", logicalId: "build.qa", canonicalSessionName: "dev-qa@team", nodeKind: "agent", runtime: "codex", sessionStatus: "running" }]), { status: 200 });
    if (p.startsWith("/api/seat/stop/")) return stop();
    if (p.endsWith("/launch")) return launch();
    return new Response("{}", { status: 404 });
  };
  const cfg = { ...CFG }, h = await createHost(cfg, { boxChat: chat, accessGate: null, fetchImpl }), s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  const o = `http://127.0.0.1:${s.address().port}`; cfg.port = s.address().port;
  await (await fetch(`${o}/api/studio/agents`)).json();
  const r = await fetch(`${o}/api/studio/agents/dev-qa%40team/restart`, { method: "POST", headers: { "content-type": "application/json", origin: o }, body: "{}" });
  return { body: await r.json(), writes, origin: o };
}
const ok = (b = { ok: true }) => () => new Response(JSON.stringify(b), { status: 200 });
test("host Restart: Core's stop or launch timing out is no answer, never 'nothing changed'; Core's refusal or a lost connection still is", async (t) => {
  let r = await restartWith(t, { stop: timeout, launch: ok({ status: "resumed" }) });
  assert.deepEqual([r.body.ok, r.body.status, r.body.why], [false, 504, ""]); assert.equal(r.writes.some((p) => p.endsWith("/launch")), false, "no launch after a stop with no answer");
  r = await restartWith(t, { stop: ok(), launch: timeout });
  assert.deepEqual([r.body.ok, r.body.stopped, r.body.status], [false, true, 504]);
  r = await restartWith(t, { stop: () => new Response(JSON.stringify({ code: "busy", message: "the seat is busy" }), { status: 409 }), launch: ok() });
  assert.deepEqual([r.body.ok, r.body.why], [false, "the seat is busy"]);
  r = await restartWith(t, { stop: () => { throw new TypeError("fetch failed"); }, launch: ok() });
  assert.deepEqual([r.body.ok, r.body.why], [false, "Core didn't stop it, so nothing changed."], "Core not reachable at all: the stop never ran");
});

test("words: the page's outage why is the host's own (one sentence in two places)", async () => {
  const { WHY } = await import("../modules/network/core.mjs");
  const { NET_UNREACHABLE } = await import("../web/places/agents/network-words.mjs");
  assert.equal(NET_UNREACHABLE, WHY.unreachable);
});

// The chooser and its list: the hub out of reach keeps the network's name with a hollow dot, and the list says
// "<network> · can't be reached · as of <time>"; never "No network" or "Not connected". Fields from the periodic info read move the page.
import { chooserOf, placesHtml, mergeNetworkInfo, workspaceKeyOf } from "../web/shell/frame.mjs";
test("chooser: the hub can't be reached: the bound network's name, hollow; back: as before", () => {
  assert.deepEqual(chooserOf({ hasNetwork: true, read: true, bound: "Bench", unreachable: true }), { name: "Bench", none: false, state: "off" });
  assert.deepEqual(chooserOf({ hasNetwork: true, read: true, unreachable: true }), { name: "Your network", none: false, state: "off" }, "never 'Not connected' for can't be reached");
  assert.deepEqual(chooserOf({ hasNetwork: true, read: true, bound: "Bench" }), { name: "Bench", none: false, state: "ok" });
});

test("the periodic info read: network fields move the page only when they change; one it leaves out is cleared (no stale 'can't be reached')", () => {
  const a = mergeNetworkInfo({ workspace: "Bench box", network: true }, { network: true, networkUnreachable: true, networkAsOf: "2026-12-06T17:00:00Z" });
  assert.equal(a.changed, true); assert.equal(a.info.networkUnreachable, true); assert.equal(a.info.workspace, "Bench box", "other fields untouched");
  assert.equal(mergeNetworkInfo(a.info, { network: true, networkUnreachable: true, networkAsOf: "2026-12-06T17:00:00Z" }).changed, false, "same: nothing redraws");
  const back = mergeNetworkInfo(a.info, { network: true });
  assert.equal(back.changed, true); assert.equal("networkUnreachable" in back.info, false); assert.equal("networkAsOf" in back.info, false);
});

import { updateWatch } from "../web/shell/update.mjs";
test("the 60 s info read hands a good answer to the shell, and a failed one nothing (one missed read never flips an open tab)", async () => {
  const answers = [{ ok: true, uiVersion: "1", uiCommit: "a", network: true, networkUnreachable: true }, { ok: false, status: 0 }, null, { ok: false, status: 503, why: "x" }, { ok: true, uiVersion: "1", uiCommit: "a", network: true }];
  const got = []; let fire = null;
  const w = updateWatch({ readInfo: async () => answers.shift(), setTimer: (fn) => { fire = fn; return 1; }, clearTimer: () => {}, onInfo: (i) => got.push(i) });
  w.start({ uiVersion: "1", uiCommit: "a" });
  for (let i = 0; i < 5; i++) await fire();
  assert.deepEqual(got.map((i) => i.networkUnreachable === true), [true, false], "only the two good answers");
});

test("a network agent's page: the hub out of reach after a good read shows its exchanges under the outage line; anything else its why alone", async () => {
  const { netReadOf } = await import("../web/places/agents/index.mjs");
  const stale = netReadOf({ requests: [{ id: "q1" }], stale: true, why: "The network isn't reachable right now.", asOf: "2026-12-06T07:30:00.000Z" });
  assert.equal(stale.rows, true); assert.match(stale.notice, /^Can't reach the network right now\. Showing it as of .+\.$/);
  assert.deepEqual(netReadOf({ requests: [], why: "This Studio's team isn't connected to the network now." }), { rows: false, notice: "This Studio's team isn't connected to the network now." });
  assert.deepEqual(netReadOf({ ok: false }), { rows: false, notice: "Its exchanges couldn't be read." });
  assert.deepEqual(netReadOf({ requests: [{ id: "q1" }] }), { rows: true, notice: "" });
});

test("words: a saved-but-unconfirmed network send says it goes when the network is back, and not to send it again", async () => {
  const { NET_SAVED } = await import("../web/places/agents/index.mjs");
  assert.equal(NET_SAVED, "Saved, but not confirmed yet. It goes when the network is back, so there's no need to send it again.");
});

// The HTTP projection is part of the path: module -> host -> the same readers the page uses.
import workPlace from "../web/places/work/index.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";
import { netReadOf } from "../web/places/agents/index.mjs";
test("the served stale history keeps its age and rows for Exchanges and the real Sent view", async (t) => {
  const asOf = "2026-12-06T07:30:00.000Z";
  const rows = [{ id: "q1", summary: "Keep the answered request", state: "done", text: "Original request", answer: "Original answer" },
    { id: "q2", summary: "Keep the pending request", state: "pending", text: "Pending request" }];
  const network = {
    requests: async () => ({ requests: rows, stale: true, why: "The network isn't reachable right now.", asOf }),
    sent: async () => ({ sent: rows.map(x => ({ ...x, agentId: "a1", agentName: "Sam" })), stale: true, why: "The network isn't reachable right now.", asOf }),
  };
  const cfg = { ...CFG, daemon: "http://127.0.0.1:1" };
  const h = await createHost(cfg, { network, fetchImpl: async () => new Response("{}", { status: 404 }) });
  const server = http.createServer(h);
  await new Promise(r => server.listen(0, "127.0.0.1", r)); cfg.port = server.address().port;
  t.after(() => server.close());
  const origin = "http://127.0.0.1:" + cfg.port;
  const req = await (await fetch(origin + "/api/studio/network/a1/requests")).json();
  assert.equal(req.stale, true); assert.equal(req.asOf, asOf);
  assert.equal(netReadOf(req).rows, true, "the page renders both existing exchanges");
  assert.deepEqual(req.requests.map(x => x.id), ["q1", "q2"]);
  assert.equal(req.requests[0].answer, "Original answer");
  const oldDoc = globalThis.document;
  globalThis.document = { querySelector: () => ({}), createElement: () => ({}), head: { appendChild() {} } };
  t.after(() => { globalThis.document = oldDoc; });
  const main = fakeEl({ innerHTML: "", querySelector: () => null });
  const ctx = { api: async p => p === "/api/studio/agents" ? { agents: [] } : await (await fetch(origin + p)).json(), href: () => "/fixture" };
  await workPlace.main(main, { view: "sent-network" }, ctx, new AbortController().signal);
  const text = main.innerHTML.replace(/&#39;/g, "'");
  assert.match(text, /Can't reach the network right now\. Showing it as of/);
  assert.ok(text.indexOf("data-net-outage") < text.indexOf("Keep the answered request"));
  assert.match(text, /Keep the pending request/);
  assert.doesNotMatch(text, /isn't reachable right now/);
});

test("an info part that ran out of its wait keeps the tab's kept values; network itself is never taken away", () => {
  const kept = { network: true, networkName: "Bench", networkUnreachable: true, networkAsOf: "2026-12-06T18:00:00Z", networks: [{ id: "n1" }], networksStale: true, networksAsOf: "2026-12-06T17:00:00Z" };
  const core = mergeNetworkInfo(kept, { networkUnread: ["core"], networks: [{ id: "n1" }], networksStale: true, networksAsOf: "2026-12-06T17:00:00Z" });
  assert.equal(core.changed, false, "Core's part unread: nothing moves");
  assert.deepEqual([core.info.network, core.info.networkName, core.info.networkUnreachable], [true, "Bench", true]);
  const desk = mergeNetworkInfo(kept, { networkUnread: ["desk"], network: true, networkName: "Bench" });
  assert.deepEqual([desk.info.networks, desk.info.networksStale, "networkUnreachable" in desk.info], [[{ id: "n1" }], true, false], "openrig.ai's part kept; Core's read moves its own (the hub back)");
  assert.equal(mergeNetworkInfo(kept, { networkUnread: ["desk", "core"] }).info.network, true, "never 'No network' from an unknown");
});

import createCoreNetwork, { WHY } from "../modules/network/core.mjs";
test("a Studio started while the hub is down says can't be reached (no time), never green", async () => {
  const binding = { id: "netb-1", nodeId: "n", localSession: "lead@hosted", hubUrl: "https://hub.example.test/n/x/mcp", hubSeat: "lead@hosted@host-abcd1234", connectionId: "con_lead", networkId: "netx", state: "active" };
  const deps = { get: async (p) => p === "/api/network/bindings" ? { status: 200, body: { bindings: [binding] } } : p.endsWith("/peers") ? { status: 503, body: { error: "hub_unavailable" } } : { status: 404, body: null },
    post: async () => null, lead: "lead@hosted", ownSeats: () => [], secret: Buffer.alloc(32, 1), log: () => {} };
  const n = createCoreNetwork({}, deps);
  assert.equal((await n.presence()).why, undefined, "no hub read yet: nothing claimed");
  await n.network();
  const p = await n.presence();
  assert.deepEqual([p.why, p.stale, p.asOf], [WHY.unreachable, true, undefined]);
});

test("a Restart whose stop Core didn't answer in time keeps the agent held; a second Restart is refused meanwhile", async (t) => {
  let stops = 0;
  const r = await restartWith(t, { stop: () => { stops++; timeout(); }, launch: ok({ status: "resumed" }) });
  assert.equal(r.body.status, 504);
  const again = await fetch(`${r.origin}/api/studio/agents/dev-qa%40team/restart`, { method: "POST", headers: { "content-type": "application/json", origin: r.origin }, body: "{}" });
  assert.equal(again.status, 409, "held: Core may still be stopping it"); assert.equal(stops, 1);
});

// A computer that joins a network takes the name the network gives it ("Computer 1"); an open page's periodic read carries it, so the
// header says it without a reload. A read without a name keeps the one it has.
test("an open page takes this Studio's new name from its periodic read, and a read without one keeps it", () => {
  const joined = mergeNetworkInfo({ workspace: "linux-box-7", network: true }, { workspace: "Computer 1", network: true });
  assert.deepEqual([joined.changed, joined.info.workspace], [true, "Computer 1"]);
  assert.equal(mergeNetworkInfo(joined.info, { workspace: "Computer 1", network: true }).changed, false, "the same name: nothing redraws");
  const none = mergeNetworkInfo(joined.info, { network: true });
  assert.deepEqual([none.changed, none.info.workspace], [false, "Computer 1"], "no name in the read: the name stays");
  assert.equal(mergeNetworkInfo(joined.info, { workspace: "  ", network: true }).info.workspace, "Computer 1", "a blank one isn't a name");
});

// What this browser keeps per workspace (drafts, pins, open rows) is keyed by the workspace's name: a rename in an open page changes
// only the name shown, never the key, so nothing already kept seems to vanish and a composer open since keeps writing where it's read.
test("the key for what this browser keeps stays the page's first workspace name through a rename; a reload takes the new one", () => {
  const kept = {};
  assert.equal(workspaceKeyOf(kept, { workspace: "" }), "", "no name yet: no key");
  assert.equal(workspaceKeyOf(kept, { workspace: "linux-box-7" }), "linux-box-7");
  const joined = mergeNetworkInfo({ workspace: "linux-box-7", network: true }, { workspace: "Computer 1", network: true });
  assert.equal(joined.info.workspace, "Computer 1", "the name shown changes");
  assert.equal(workspaceKeyOf(kept, joined.info), "linux-box-7", "the key doesn't");
  assert.equal(workspaceKeyOf({}, joined.info), "Computer 1", "a new page (after a reload) keys on the name it reads");
});
