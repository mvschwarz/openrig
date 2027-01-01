// Desk all-rigs About: box-chat's roster has just read every rig's nodes (the Agents read asks it first), so the host reuses that discovery
// (Apps' box-chat discovery()) instead of a second fanout of /api/ps and every rig's /nodes. Only a discovery for box-chat's current
// settings, covering every wanted rig, younger than the enrichment window; otherwise (an older Apps, stale, partial) the host reads on its
// own, as before. A rig the discovery couldn't read keeps this host's last good nodes. Invented rigs, seats and models.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";

const agent = (seat) => ({ key: "k-" + seat, seat, runtime: "claude-code", logicalId: "team." + seat.split("@")[0], available: true, conversation: "c-" + seat, state: "running" });
const GROUPS = [{ group: "Your team", rig: "ops", agents: [agent("lead@ops")] }, { group: "lab", rig: "lab", agents: [agent("lead@lab")] }];
const node = (rig, model) => ({ nodeId: `${rig}-lead`, rigId: `rig-${rig}`, logicalId: "team.lead", canonicalSessionName: `lead@${rig}`, runtime: "claude-code", model, sessionStatus: "running", resumeToken: `rt-${rig}` });

async function serve(t, { discovery = undefined, groups = () => GROUPS, labNodes = () => [node("lab", "own-lab")] } = {}) {
  let clock = 1_000_000;
  const cfg = { agentRigs: "all", port: 0, origins: [], daemon: "http://daemon.invalid", workspace: "Desk", lead: "lead@ops", owner: { name: "F" }, writes: true, roots: {}, apps: [], appsRoot: null, dataDir: null };
  const boxChat = { handle: async (_req, verb) => (verb === "roster" ? [200, { groups: groups() }] : [200, { messages: [] }]),
    ...(discovery ? { discovery: () => discovery(clock) } : {}) };
  const reads = [];
  const host = await createHost(cfg, { now: () => clock, boxChat, fetchImpl: async (input) => {
    const p = new URL(input).pathname; reads.push(p);
    if (p === "/api/ps") return new Response(JSON.stringify([{ rigId: "rig-ops", rigName: "ops" }, { rigId: "rig-lab", rigName: "lab" }]));
    if (p === "/api/rigs/rig-ops/nodes") return new Response(JSON.stringify([node("ops", "own-ops")]));
    if (p === "/api/rigs/rig-lab/nodes") { const list = labNodes(); return list ? new Response(JSON.stringify(list)) : new Response("{}", { status: 500 }); }
    return new Response("[]");
  } });
  const server = http.createServer(host); await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const origin = "http://127.0.0.1:" + server.address().port; cfg.port = server.address().port; cfg.origins = [origin];
  t.after(() => { host.close?.(); server.closeAllConnections(); server.close(); });
  const agents = async () => (await (await fetch(origin + "/api/studio/agents")).json()).agents;
  const models = async () => Object.fromEntries((await agents()).map((a) => [a.id, a.about?.model ?? null]));
  const ownReads = () => reads.filter((p) => p === "/api/ps" || /\/api\/rigs\/[^/]+\/nodes$/.test(p)).length;
  // The Agents read serves its last answer and refreshes behind it: read until the refresh that's wanted has landed.
  const until = async (/** @type {(m: any) => boolean} */ ok) => { const end = performance.now() + 2000; for (;;) { const m = await models(); if (ok(m)) return m; assert(performance.now() < end, "refresh never landed"); await new Promise((r) => setTimeout(r, 20)); } };
  return { agents, models, until, ownReads, reads, tick: (ms) => { clock += ms; }, now: () => clock };
}
const fresh = (clock, over = {}) => ({ key: "k", at: clock - 1000, inflight: null, rigs: [
  { rigId: "rig-ops", rigName: "ops", nodes: [node("ops", "shared-ops")], at: clock - 1000, stale: false, failed: false },
  { rigId: "rig-lab", rigName: "lab", nodes: [node("lab", "shared-lab")], at: clock - 1000, stale: false, failed: false }], ...over });

test("a fresh discovery covering every rig fills About, with no fanout of the host's own", async (t) => {
  const s = await serve(t, { discovery: (clock) => fresh(clock) });
  assert.deepEqual(await s.models(), { "lead@ops": "shared-ops", "lead@lab": "shared-lab" });
  assert.equal(s.ownReads(), 0, "no /api/ps, no rig /nodes");
});

test("an older Apps (no discovery), a stale one, or one missing a rig: the host reads on its own, as before", async (t) => {
  for (const [why, discovery] of [["older Apps", undefined], ["stale", (/** @type {number} */ c) => fresh(c, { at: c - 25_000 })],
    ["missing a rig", (/** @type {number} */ c) => fresh(c, { rigs: fresh(c).rigs.slice(0, 1) })], ["nothing read yet", (/** @type {number} */ c) => fresh(c, { at: null, rigs: [] })]]) {
    const s = await serve(t, { discovery });
    assert.deepEqual(await s.models(), { "lead@ops": "own-ops", "lead@lab": "own-lab" }, why);
    assert.ok(s.ownReads() >= 3, `${why}: its own /api/ps and each rig's /nodes`);
  }
});

test("a discovery in flight is waited on, not raced", async (t) => {
  let landed = false, release = () => {};
  const inflight = new Promise((ok) => { release = () => { landed = true; ok(undefined); }; });
  const s = await serve(t, { discovery: (clock) => (landed ? fresh(clock) : { key: "k", at: null, rigs: [], inflight }) });
  setTimeout(release, 30);
  assert.deepEqual(await s.models(), { "lead@ops": "shared-ops", "lead@lab": "shared-lab" });
  assert.equal(s.ownReads(), 0);
});

test("a rig the discovery couldn't read keeps this host's last good nodes; the others come from the discovery", async (t) => {
  let mode = "none";
  const s = await serve(t, { discovery: (clock) => (mode === "none" ? null : fresh(clock, { rigs: [fresh(clock).rigs[0], { rigId: "rig-lab", rigName: "lab", nodes: null, at: null, stale: false, failed: true }] })) });
  assert.deepEqual(await s.models(), { "lead@ops": "own-ops", "lead@lab": "own-lab" }, "first, the host's own read (nothing shared)");
  mode = "partial"; s.tick(21_000);
  const before = s.ownReads();
  const m = await s.until((x) => x["lead@ops"] === "shared-ops");
  assert.equal(m["lead@lab"], "own-lab", "lab's last good stays: one rig never blanks another's About");
  assert.equal(s.ownReads(), before, "no fanout of its own for the rest");
});

test("kept no longer than the discovery's own age, never re-stamped as new", async (t) => {
  let calls = 0;
  const s = await serve(t, { discovery: (clock) => { calls++; return fresh(clock, { at: clock - 19_000, rigs: fresh(clock).rigs.map((r) => ({ ...r, at: clock - 19_000 })) }); } });
  await s.models(); const asked = calls;
  s.tick(6_000);   // past the served answer's reuse; the discovery it reused is now 25 s old, so the reuse ends with it
  await s.until(() => calls > asked);
  assert.ok(calls > asked, "asked again once the discovery it reused had aged out");
});

test("a discovery in flight that fails or hangs never fails or holds About: it reads on its own", async (t) => {
  // One promise per in-flight read, as box-chat hands out (the host asks discovery() again after waiting).
  const rejected = Promise.reject(new Error("box-chat failed")); rejected.catch(() => {});
  const failing = await serve(t, { discovery: () => ({ key: "k", at: null, rigs: [], inflight: rejected }) });
  assert.deepEqual(await failing.models(), { "lead@ops": "own-ops", "lead@lab": "own-lab" });
  const never = new Promise(() => {});
  const hung = await serve(t, { discovery: () => ({ key: "k", at: null, rigs: [], inflight: never }) });
  // The Agents read's own 1.5 s enrichment wait answers first without About, as for any slow read; the host's own read then fills it.
  const started = performance.now();
  const end = started + 8000;
  for (;;) { hung.tick(6000); const m = await hung.models(); if (m["lead@ops"] === "own-ops" && m["lead@lab"] === "own-lab") break; assert.ok(performance.now() < end, "it never stopped waiting"); await new Promise((r) => setTimeout(r, 250)); }
  assert.ok(performance.now() - started < 6000, "bounded: it stopped waiting and read on its own");
});

// A rig whose nodes read fails keeps its last good nodes. After a stop, a restart and a crash, that kept node still records the stop.
test("a kept node explains why a seat ended only for the roster's own session, so an earlier stop never explains a newer crash", async (t) => {
  const S1 = "2026-12-20T08:00:00.000Z", S2 = "2026-12-20T09:00:00.000Z";
  // before: the kept stop's session; now: the session the roster reports ended; ms: how long after the good read.
  const run = async ({ now: current, ms, provider = true }) => {
    let failed = false, session = S1;
    const s = await serve(t, { groups: () => [GROUPS[0], { ...GROUPS[1], agents: [{ ...agent("lead@lab"), available: false, state: "exited", activity: { state: null, at: session } }] }],
      labNodes: () => (failed ? null : [{ ...node("lab", "own-lab"), sessionStatus: "exited", intentionallyStopped: true, sessionStartedAt: S1 }]),
      // Too old for About to reuse, so the host reads the nodes itself; it still says which session the roster is about.
      ...(provider ? { discovery: (clock) => fresh(clock, { at: clock - 25_000, rigs: [fresh(clock).rigs[0], { ...fresh(clock).rigs[1], nodes: [{ ...node("lab", "x"), sessionStatus: "exited", sessionStartedAt: session }] }] }) } : {}) });
    const lab = async () => (await s.agents()).find((a) => a.id === "lead@lab");
    assert.equal((await lab()).state, "stopped", "the stop, read in its own session");
    failed = true; session = current; s.tick(ms);
    const seen = ms > 20_000 ? s.ownReads() + 3 : 0, end = performance.now() + 2000;
    // The refresh runs behind the served answer: wait until it has landed (its own activity time says so).
    const marked = async () => { const a = await lab(); return s.ownReads() >= seen && a.about.lastActivity === current ? a : null; };
    for (;;) { const a = await marked(); if (a) return (await lab()).state; assert(performance.now() < end, "refresh never landed"); await new Promise((r) => setTimeout(r, 20)); }
  };
  assert.equal(await run({ now: S2, ms: 6_000 }), "exited", "a newer session: the earlier stop says nothing about it");
  assert.equal(await run({ now: S2, ms: 25_000 }), "exited");
  assert.equal(await run({ now: S1, ms: 25_000 }), "stopped", "the same session: still a deliberate stop, however long the reads fail");
  assert.equal(await run({ now: S2, ms: 25_000, provider: false }), "exited", "no session to compare (an older Apps): only a recent node explains it");
});
