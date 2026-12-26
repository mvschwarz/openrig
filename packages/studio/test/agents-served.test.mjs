// The Agents roster is served at once from the last good read and refreshed behind (the
// sidebar used to sit empty ~6 s). See server/host.mjs servedAgents.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";

const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Northwind", lead: null, customer: null, owner: { name: "Maya" }, writes: false, appsRoot: null, roots: {}, origins: [], dataDir: null };
const seat = (name, state = "running") => ({ key: `k-${name}`, seat: `${name}@team`, runtime: "codex", logicalId: `x.${name}`, available: true, conversation: "c", state });

for (const [name, startup, activity, needsInput] of [
  ["startup awaiting Claude sign-in", { startupStatus: "attention_required", latestError: "Claude cannot continue until the user logs in." }, "needs-input", "sign_in"],
  ["provider auth failure after startup", { startupStatus: "ready", needsAttention: true, agentActivity: { reason: "provider_auth_error" } }, "needs-input", "sign_in"],
  ["ordinary ready seat", { startupStatus: "ready", needsAttention: false }, "idle", null],
]) test(`all-rigs discovery freshness preserves ${name}`, async (t) => {
  const freshAt = "2026-12-04T15:18:00.000Z";
  const node = { logicalId: "qa.lead", canonicalSessionName: "lead@team", runtime: "claude-code", lastActivity: "2026-12-04T15:00:00.000Z", ...startup };
  const cfg = { ...CFG, agentRigs: "all", lead: "lead@team" };
  const chat = { handle: async (_req, verb) => verb === "roster" ? [200, { groups: [{ agents: [{ ...seat("lead"), runtime: "claude-code", activity: { state: "idle", at: freshAt } }] }] }] : [404, {}] };
  const handler = await createHost(cfg, { boxChat: chat, fetchImpl: async (url) => new Response(JSON.stringify(String(url).endsWith("/api/ps") ? [node] : {}), { status: String(url).endsWith("/api/ps") ? 200 : 404 }) });
  const server = http.createServer(handler); await new Promise((r) => server.listen(0, "127.0.0.1", r)); t.after(() => server.close()); cfg.port = server.address().port;
  const response = await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`); assert.equal(response.status, 200);
  const about = (await response.json()).agents[0].about;
  assert.equal(about.activity, activity); assert.equal(about.needsInput ?? null, needsInput);
  assert.equal(about.signinNeeded ?? null, needsInput ? "claude" : null);
  assert.equal(about.lastActivity, freshAt, "the discovery timestamp remains fresh in every case");
});

// A discovery 'working' newer than the node read means the sign-in request it carries is over (the agent couldn't work while
// held), so discovery wins, request and all; a 'working' from before the node read, or an 'idle' after it, leaves the request standing.
for (const [name, state, at, wins] of [
  ["working after the node read: discovery wins", "working", "2026-12-04T15:18:00.000Z", true],
  ["working before the node read: the request stands", "working", "2026-12-04T15:05:00.000Z", false],
  ["idle after the node read: the request stands", "idle", "2026-12-04T15:18:00.000Z", false],
]) test(`all-rigs discovery against a sign-in request: ${name}`, async (t) => {
  const node = { logicalId: "qa.lead", canonicalSessionName: "lead@team", runtime: "claude-code", startupStatus: "attention_required", latestError: "Claude cannot continue until the user logs in." };
  const cfg = { ...CFG, agentRigs: "all", lead: "lead@team" };
  const chat = { handle: async (_req, verb) => verb === "roster" ? [200, { groups: [{ agents: [{ ...seat("lead"), runtime: "claude-code", activity: { state, at } }] }] }] : [404, {}] };
  const handler = await createHost(cfg, { boxChat: chat, now: () => Date.parse("2026-12-04T15:10:00.000Z"),
    fetchImpl: async (url) => new Response(JSON.stringify(String(url).endsWith("/api/ps") ? [node] : {}), { status: String(url).endsWith("/api/ps") ? 200 : 404 }) });
  const server = http.createServer(handler); await new Promise((r) => server.listen(0, "127.0.0.1", r)); t.after(() => server.close()); cfg.port = server.address().port;
  const about = (await (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`)).json()).agents[0].about;
  assert.equal(about.activity, wins ? "working" : "needs-input");
  assert.equal(about.needsInput ?? null, wins ? null : "sign_in"); assert.equal(about.signinNeeded ?? null, wins ? null : "claude");
  assert.equal(about.lastActivity, at);
});

// An agent out of usage on its plan sits at the limit's menu: Core holds the limit (activityState.usageLimit, activity unknown), and a
// discovery 'working' from before the node read isn't its state (it read "Working" on its card while its terminal waited). Only a
// 'working' newer than the node read ends it, and that clears the limit.
for (const [name, state, at, wins] of [
  ["working from before the node read: the limit holds", "working", "2026-12-20T12:05:00.000Z", false],
  ["idle after the node read: the limit holds", "idle", "2026-12-20T12:12:00.000Z", false],
  ["working after the node read (at work again): discovery wins, and the limit is over", "working", "2026-12-20T12:12:00.000Z", true],
]) test(`all-rigs discovery against a usage limit Core holds: ${name}`, async (t) => {
  const node = { logicalId: "dev.build", canonicalSessionName: "lead@team", runtime: "claude-code", sessionStatus: "running", startupStatus: "ready",
    activityState: { activity: "unknown", display: "unknown", needsInput: { count: 0, reason: null }, decidedBy: "hook", seq: 4, lastSwap: null,
      usageLimit: { rung: "hook", observedAt: "2026-12-20T12:00:00.000Z", resetsAt: "2026-12-20T17:40:00.000Z" } } };
  const cfg = { ...CFG, agentRigs: "all", lead: "lead@team" };
  const chat = { handle: async (_req, verb) => verb === "roster" ? [200, { groups: [{ agents: [{ ...seat("lead"), runtime: "claude-code", activity: { state, at } }] }] }] : [404, {}] };
  const handler = await createHost(cfg, { boxChat: chat, now: () => Date.parse("2026-12-20T12:10:00.000Z"),
    fetchImpl: async (url) => new Response(JSON.stringify(String(url).endsWith("/api/ps") ? [node] : {}), { status: String(url).endsWith("/api/ps") ? 200 : 404 }) });
  const server = http.createServer(handler); await new Promise((r) => server.listen(0, "127.0.0.1", r)); t.after(() => server.close()); cfg.port = server.address().port;
  const about = (await (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`)).json()).agents[0].about;
  assert.equal(about.activity, wins ? "working" : "unknown");
  assert.deepEqual(about.usageLimit ?? null, wins ? null : { resetsAt: "2026-12-20T17:40:00.000Z" });
});

// Core reported operator-agent at a permission prompt (activityState needs-input, permission_prompt) at
// once, but discovery's older 'working' (the tool call) won, so Needs you's card waited ~100 s. A prompt Core reports holds like a sign-in
// request: discovery replaces it only with a 'working' newer than the node read.
for (const [name, state, at, wins] of [
  ["working from before the node read (the tool call itself): the prompt holds", "working", "2026-12-08T15:09:00.000Z", false],
  ["idle after the node read: the prompt holds", "idle", "2026-12-08T15:12:00.000Z", false],
  ["working after the node read (answered, at work again): discovery wins", "working", "2026-12-08T15:12:00.000Z", true],
]) test(`all-rigs discovery against a permission prompt Core reports: ${name}`, async (t) => {
  const node = { logicalId: "operator.agent", canonicalSessionName: "lead@team", runtime: "claude-code", startupStatus: "ready",
    activityState: { display: "needs-input", needsInput: { reason: "permission_prompt" } } };
  const cfg = { ...CFG, agentRigs: "all", lead: "lead@team" };
  const chat = { handle: async (_req, verb) => verb === "roster" ? [200, { groups: [{ agents: [{ ...seat("lead"), runtime: "claude-code", activity: { state, at } }] }] }] : [404, {}] };
  const handler = await createHost(cfg, { boxChat: chat, now: () => Date.parse("2026-12-08T15:11:00.000Z"),
    fetchImpl: async (url) => new Response(JSON.stringify(String(url).endsWith("/api/ps") ? [node] : {}), { status: String(url).endsWith("/api/ps") ? 200 : 404 }) });
  const server = http.createServer(handler); await new Promise((r) => server.listen(0, "127.0.0.1", r)); t.after(() => server.close()); cfg.port = server.address().port;
  const about = (await (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`)).json()).agents[0].about;
  assert.equal(about.activity, wins ? "working" : "needs-input");
  assert.equal(about.needsInput ?? null, wins ? null : "permission_prompt");
  assert.equal(about.signinNeeded ?? null, null, "a permission prompt is never a sign-in");
});

// A failed roster read listed no rigs, so the next good read made every rig "new" and re-ran the Press check.
// The host now tells pressDuties only what a complete read lists, with a rig box-chat couldn't read counted as present.
test("the Press hears a roster's rigs only from a complete read; a rig it couldn't read still counts", async (t) => {
  const reads = [[500, { why: "box-chat is down" }],
    [200, { groups: [{ agents: [seat("lead")] }, { rig: "bakery", why: "bakery couldn't be read" }] }],
    [200, { groups: [{ why: "partial" }], partial: true }]];
  let n = 0;
  const chat = { handle: async (_req, verb) => verb === "roster" ? reads[Math.min(n++, reads.length - 1)] : [404, {}] };
  const clock = { t: 1_000_000 };
  const cfg = { ...CFG };
  const handler = await createHost(cfg, { boxChat: chat, now: () => clock.t, fetchImpl: async () => new Response("{}", { status: 404 }) });
  const heard = []; handler.pressDuties.noticeRigs = (rigs) => heard.push([...rigs].sort());
  const s = http.createServer(handler); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  for (let i = 0; i < 3; i++) { await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`); clock.t += 60_000; }
  assert.deepEqual(heard, [["bakery", "team"]], "only the complete read, with the unread bakery present; never the failed or partial read");
});

async function host(t, chat, clock) {
  const cfg = { ...CFG };
  const h = await createHost(cfg, { boxChat: chat, now: () => clock.t, fetchImpl: async () => new Response("{}", { status: 404 }) });
  const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  cfg.port = s.address().port;   // the host's own address check (requestGuard) reads it, as in host.test's serve()
  const base = `http://127.0.0.1:${cfg.port}`;
  return async () => { const r = await fetch(base + "/api/studio/agents"); assert.match(r.headers.get("server-timing") ?? "", /^agents;dur=\d+(\.\d)?;desc="(served|read)"$/); return { served: r.headers.get("x-studio-served"), body: await r.json() }; };
}

test("first read waits; within 5 s it's reused; later the last good roster answers at once while one refresh runs behind", async (t) => {
  const clock = { t: 1_000_000 }; let calls = 0, roster = [seat("lead")], gate = null;
  const chat = { handle: async (_req, verb) => { if (verb !== "roster") return [404, {}]; calls++; if (gate) await gate; return [200, { groups: [{ agents: roster }] }]; } };
  const get = await host(t, chat, clock);
  const a = await get(); assert.deepEqual(a.body.agents.map((x) => x.name), ["lead"]); assert.equal(a.served, null); assert.equal(calls, 1);
  clock.t += 3000; await get(); assert.equal(calls, 1, "fresh within 5 s: reused, no read");
  clock.t += 3000; roster = [seat("lead"), seat("qa")];
  let open; gate = new Promise((r) => { open = r; });
  const b = await get();
  assert.deepEqual(b.body.agents.map((x) => x.name), ["lead"], "the last good roster answers at once");
  assert.match(b.served ?? "", /^\d{4}-\d\d-\d\dT/, "marked as served (a header, so bodies stay comparable)");
  const c = await get(); assert.equal(calls, 2, "one refresh in flight, not two");
  open(); await new Promise((r) => setTimeout(r, 20));
  const d = await get(); assert.deepEqual(d.body.agents.map((x) => x.name), ["lead", "qa"], "the refresh landed");
  assert.equal(c.body.agents.length, 1);
});

test("a failed roster never replaces a good one; with none, the failure is said as before; past 10 min it waits again", async (t) => {
  const clock = { t: 5_000_000 }; let fail = false;
  const chat = { handle: async (_req, verb) => (verb !== "roster" ? [404, {}] : fail ? [503, { reason: "Core is busy." }] : [200, { groups: [{ agents: [seat("lead")] }] }]) };
  const get = await host(t, chat, clock);
  await get(); fail = true; clock.t += 6000;
  const a = await get(); assert.deepEqual(a.body.agents.map((x) => x.name), ["lead"]);
  await new Promise((r) => setTimeout(r, 20));
  clock.t += 1000;
  const b = await get(); assert.deepEqual(b.body.agents.map((x) => x.name), ["lead"], "the failed refresh kept the good roster");
  clock.t += 11 * 60_000;
  const c = await get(); assert.equal(c.body.why, "Core is busy.", "too old to serve: the read is waited for, and its failure said");
  const fresh = await host(t, { handle: async () => [503, { reason: "Core is busy." }] }, { t: 0 });
  assert.equal((await fresh()).body.why, "Core is busy.");
});

test("a bound lead never waits for the network name; the next refresh uses its last good name", async (t) => {
  const cfg = { ...CFG, lead: "lead@team" }, clock = { t: 1_000_000 };
  let release, netCalls = 0, bindings = 0;
  const gate = new Promise((r) => { release = r; });
  const h = await createHost(cfg, {
    now: () => clock.t,
    boxChat: { handle: async () => [200, { groups: [{ agents: [seat("lead")] }] }] },
    network: { agents: async () => { netCalls++; await gate; return { network: { name: "Example network" }, ownNames: { hub: "Listed lead" } }; } },
    fetchImpl: async (input) => {
      if (new URL(input).pathname === "/api/network/bindings") { bindings++; return new Response(JSON.stringify([{ localSession: cfg.lead, hubSeat: "hub" }])); }
      return new Response("[]");
    },
  });
  const server = http.createServer(h); await new Promise((r) => server.listen(0, "127.0.0.1", r));
  cfg.port = server.address().port; t.after(() => server.close());
  const get = async () => (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`)).json();
  try {
    const first = await Promise.race([get(), new Promise((r) => setTimeout(() => r(null), 500))]);
    assert.ok(first, "local roster returns while the network is still held");
    assert.equal(first.agents[0].about.network, undefined);
    assert.equal(netCalls, 1); assert.equal(bindings, 1, "one parallel binding read");
  } finally { release(); }
  await new Promise((r) => setTimeout(r, 20)); clock.t += 6000;
  await get(); await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual((await get()).agents[0].about.network, { name: "Example network", as: "Listed lead" });
});

// The first Agents read after a restart took 19.5 s with no network configured. The lead's bindings read and the nodes
// reads only enrich the list; a slow one is waited for at most ENRICH_WAIT_MS (1.5 s) and lands in a later read.
test("slow bindings and nodes never hold the local roster; their answers enrich a later read", async (t) => {
  const cfg = { ...CFG, lead: "lead@team" }, clock = { t: 1_000_000 };
  let release; const gate = new Promise((r) => { release = r; });
  let bindings = 0, ps = 0;
  const h = await createHost(cfg, {
    now: () => clock.t,
    boxChat: { handle: async () => [200, { groups: [{ agents: [seat("lead")] }] }] },
    fetchImpl: async (input) => {
      const p = new URL(input).pathname;
      if (p === "/api/network/bindings") { bindings++; await gate; return new Response(JSON.stringify([{ localSession: cfg.lead, hubSeat: "lead-hub" }])); }
      if (p === "/api/ps") { ps++; await gate; return new Response(JSON.stringify([{ rigName: "team", nodes: [{ logicalId: "x.lead", canonicalSessionName: "lead@team", model: "gpt-x" }] }])); }
      return new Response("[]");
    },
  });
  const server = http.createServer(h); await new Promise((r) => server.listen(0, "127.0.0.1", r));
  cfg.port = server.address().port; t.after(() => { release(); server.close(); });
  const get = async () => (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`)).json();
  const started = Date.now();
  const first = await get();
  const took = Date.now() - started;
  assert.deepEqual(first.agents.map((a) => a.name), ["lead"], "the local list answers");
  assert.ok(took < 3000, `bounded by one overlapping enrichment wait (1.5 s), not the daemon's 15 s (took ${took} ms)`);
  assert.equal(first.agents[0].about.networkAlias, null); assert.equal(first.agents[0].about.model, null);
  assert.equal(bindings, 1); assert.equal(ps, 1);
  release(); await new Promise((r) => setTimeout(r, 30));
  clock.t += 6000; await get(); await new Promise((r) => setTimeout(r, 30));
  const later = await get();
  assert.equal(later.agents[0].about.networkAlias, "lead-hub", "the bindings answer lands in a later read");
  assert.equal(later.agents[0].about.model, "gpt-x", "and so do the nodes");
  assert.equal(bindings, 2, "one read per refresh, never two at once"); assert.equal(ps, 2);
});

test("a failed network read keeps the lead's last good network name", async (t) => {
  const cfg = { ...CFG, lead: "lead@team" }, clock = { t: 1_000_000 };
  let fail = false;
  const h = await createHost(cfg, {
    now: () => clock.t,
    boxChat: { handle: async () => [200, { groups: [{ agents: [seat("lead")] }] }] },
    network: { agents: async () => (fail ? { agents: [], why: "The network couldn't be read." } : { network: { name: "Example network" }, ownNames: { hub: "Listed lead" } }) },
    fetchImpl: async (input) => new URL(input).pathname === "/api/network/bindings" ? new Response(JSON.stringify([{ localSession: cfg.lead, hubSeat: "hub" }])) : new Response("[]"),
  });
  const server = http.createServer(h); await new Promise((r) => server.listen(0, "127.0.0.1", r));
  cfg.port = server.address().port; t.after(() => server.close());
  const get = async () => (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`)).json();
  const refresh = async () => { clock.t += 6000; await get(); await new Promise((r) => setTimeout(r, 30)); };
  await get(); await new Promise((r) => setTimeout(r, 30)); await refresh();
  assert.deepEqual((await get()).agents[0].about.network, { name: "Example network", as: "Listed lead" });
  fail = true; await refresh(); await refresh();
  assert.deepEqual((await get()).agents[0].about.network, { name: "Example network", as: "Listed lead" }, "the failure never blanks the name");
});


test("failed or malformed per-rig details preserve the last good About model; a successful empty list clears it", async (t) => {
  const cfg = { ...CFG }, clock = { t: 1_000_000 };
  let kind = "good";
  const h = await createHost(cfg, {
    now: () => clock.t,
    boxChat: { handle: async () => [200, { groups: [{ agents: [seat("lead")] }] }] },
    fetchImpl: async (input) => {
      const p = new URL(input).pathname;
      if (p === "/api/ps") return new Response(JSON.stringify([{ rigName: "team", rigId: "invented" }]));
      if (p === "/api/rigs/invented/nodes") return kind === "failed" ? new Response("{}", { status: 503 }) : new Response(JSON.stringify(kind === "malformed" ? {} : kind === "empty" ? [] : [{ canonicalSessionName: "lead@team", model: "known-model" }]));
      return new Response("[]");
    },
  });
  const server = http.createServer(h); await new Promise((r) => server.listen(0, "127.0.0.1", r));
  cfg.port = server.address().port; t.after(() => server.close());
  const get = async () => (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`)).json();
  const refresh = async () => { clock.t += 6000; await get(); await new Promise((r) => setTimeout(r, 50)); return get(); };
  assert.equal((await get()).agents[0].about.model, "known-model");
  for (kind of ["failed", "malformed"]) assert.equal((await refresh()).agents[0].about.model, "known-model", kind);
  kind = "empty"; assert.equal((await refresh()).agents[0].about.model, null, "a qualified removal still clears the model");
});

test("lastGood lets only the newest read write; A -> B -> A never lands the first A over the newer one", async () => {
  const { lastGood } = await import("../server/host.mjs");
  const get = lastGood(50);
  const gates = [];
  const read = (v) => () => new Promise((ok) => gates.push(() => ok(v)));
  const a1 = get("A", read("A-old"));          // A's first read starts and waits
  const b = get("B", read("B"));               // the key moves to B
  const a2 = get("A", read("A-new"));          // and back to A: a new read
  await Promise.resolve();   // read() starts on a microtask; populate the gates before releasing one.
  gates[2](); assert.equal(await a2, "A-new");
  gates[0](); await new Promise((r) => setTimeout(r, 5));
  gates[1](); await Promise.all([a1, b]);
  assert.equal(await get("A", () => new Promise(() => {})), "A-new", "the older A answer never replaced the newer one");
  const slow = lastGood(20);
  assert.equal(await slow("K", () => new Promise(() => {})), null, "nothing known yet: null after the wait");
});

// Before any sign-in the roster can list no agent, so Home asked for Claude by the page's order. The answer now carries the lead's own
// coding agent, read from Core's nodes (leadApp); a listed roster, or no lead, carries none.
test("a roster that lists no agent carries the lead's runtime from Core (leadApp); a listed one doesn't; Core unread says nothing", async (t) => {
  const serve = async (rosterAnswer, nodes, lead = "advisor-lead@kernel") => {
    const cfg = { ...CFG, lead }, reads = [];
    const chat = { handle: async (_req, verb) => verb === "roster" ? rosterAnswer : [404, {}] };
    const fetchImpl = async (url) => { const u = String(url); reads.push(u.replace("http://daemon.invalid", ""));
      if (u.endsWith("/api/ps")) return nodes === null ? new Response("{}", { status: 503 }) : new Response(JSON.stringify([{ rigId: "rig-k", name: "kernel" }]), { status: 200 });
      if (u.endsWith("/api/rigs/rig-k/nodes")) return new Response(JSON.stringify(nodes ?? []), { status: 200 });
      return new Response("{}", { status: 404 }); };
    const h = await createHost(cfg, { boxChat: chat, fetchImpl });
    const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
    return { body: await (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`)).json(), reads };
  };
  const codexKernel = [{ canonicalSessionName: "advisor-lead@kernel", runtime: "codex" }, { canonicalSessionName: "operator-agent@kernel", runtime: "codex" }];
  const unread = [500, { why: "The Studio's team couldn't be read." }];
  assert.equal((await serve(unread, codexKernel)).body.leadApp, "codex");
  assert.equal((await serve(unread, [{ canonicalSessionName: "advisor-lead@kernel", runtime: "claude-code" }])).body.leadApp, "claude");
  assert.equal((await serve(unread, null)).body.leadApp, undefined, "Core unread: nothing said, never a guess");
  assert.equal((await serve(unread, [{ canonicalSessionName: "someone@kernel", runtime: "codex" }])).body.leadApp, undefined, "the lead isn't among the nodes");
  const listed = await serve([200, { groups: [{ agents: [{ ...seat("advisor-lead"), seat: "advisor-lead@kernel" }] }] }], codexKernel);
  assert.equal(listed.body.leadApp, undefined, "a roster that lists agents already says which apps they run");
});

// A machine before its first sign-in: Core lists no kernel rig yet, so the lead's node can't be read. The runtime Studio's config
// names (leadRuntime) answers then; Core's own node wins whenever it exists.
test("the lead's runtime: Core's node first; before its rig is up, the config's leadRuntime; neither, nothing", async (t) => {
  const serve = async (extra, psRigs, nodes) => {
    const cfg = { ...CFG, lead: "advisor-lead@kernel", ...extra };
    const chat = { handle: async (_req, verb) => verb === "roster" ? [500, { why: "The Studio's team couldn't be read." }] : [404, {}] };
    const fetchImpl = async (url) => { const u = String(url);
      if (u.endsWith("/api/ps")) return new Response(JSON.stringify(psRigs), { status: 200 });
      if (u.endsWith("/api/rigs/rig-k/nodes")) return new Response(JSON.stringify(nodes ?? []), { status: 200 });
      return new Response("{}", { status: 404 }); };
    const h = await createHost(cfg, { boxChat: chat, fetchImpl });
    const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
    return (await (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`)).json()).leadApp;
  };
  const onlyHosted = [{ rigId: "rig-h", name: "hosted" }], kernel = [{ rigId: "rig-k", name: "kernel" }];
  assert.equal(await serve({ leadRuntime: "codex" }, onlyHosted), "codex", "no kernel rig yet: the ordered runtime");
  assert.equal(await serve({}, onlyHosted), undefined, "no kernel rig and no config key: nothing, never a guess");
  assert.equal(await serve({ leadRuntime: "codex" }, kernel, [{ canonicalSessionName: "advisor-lead@kernel", runtime: "claude-code" }]), "claude", "Core's node wins");
  assert.equal(await serve({ leadRuntime: "gemini" }, onlyHosted), undefined, "an unknown value: nothing");
});

// Before the lead's first sign-in, Agents said "The Studio's team couldn't be read" (box-chat's roster
// can't read a team Core hasn't started). Core read fine and lists no node for the lead: the host says leadNotUp, and Agents says what's true.
test("before the lead's team is up (Core lists no node for it), the host says leadNotUp; with its node, or Core unread, it doesn't", async (t) => {
  const serve = async (psRigs, nodes, { psOk = true } = {}) => {
    const cfg = { ...CFG, lead: "advisor-lead@kernel", leadRuntime: "codex" };
    const chat = { handle: async (_req, verb) => verb === "roster" ? [500, { why: "The Studio's team couldn't be read." }] : [404, {}] };
    const fetchImpl = async (url) => { const u = String(url);
      if (u.endsWith("/api/ps")) return psOk ? new Response(JSON.stringify(psRigs), { status: 200 }) : new Response("{}", { status: 503 });
      if (u.endsWith("/api/rigs/rig-k/nodes")) return new Response(JSON.stringify(nodes ?? []), { status: 200 });
      return new Response("{}", { status: 404 }); };
    const h = await createHost(cfg, { boxChat: chat, fetchImpl });
    const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
    return (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`)).json();
  };
  const onlyHosted = [{ rigId: "rig-h", name: "hosted" }], kernel = [{ rigId: "rig-k", name: "kernel" }];
  const before = await serve(onlyHosted);
  assert.equal(before.leadNotUp, true, "no kernel rig yet: the team hasn't started");
  assert.equal(before.leadApp, "codex", "and the lead's app, for the sign-in");
  assert.equal((await serve(kernel, [{ canonicalSessionName: "advisor-lead@kernel", runtime: "codex" }])).leadNotUp, undefined, "the lead's node is up: a real read failure stays one");
  assert.equal((await serve(onlyHosted, null, { psOk: false })).leadNotUp, undefined, "Core unread: nothing said, never a guess");
});

// A lead whose node exists but is still starting (pending, or no session yet) has been created, so its team has started: that is no
// reason to send a person to Sign-ins. leadNotUp is only "Core lists no node for the lead"; whether it's ready is leadUp's business.
test("a lead node that exists but is still starting is not 'not up': no Sign-ins advice, and Home still says it's starting", async (t) => {
  const serve = async (nodes) => {
    const cfg = { ...CFG, lead: "advisor-lead@kernel", leadRuntime: "codex" };
    const chat = { handle: async (_req, verb) => verb === "roster" ? [500, { why: "The Studio's team couldn't be read." }] : [404, {}] };
    const fetchImpl = async (url) => { const u = String(url);
      if (u.endsWith("/api/ps")) return new Response(JSON.stringify([{ rigId: "rig-k", name: "kernel" }]), { status: 200 });
      if (u.endsWith("/api/rigs/rig-k/nodes")) return new Response(JSON.stringify(nodes), { status: 200 });
      return new Response("{}", { status: 404 }); };
    const h = await createHost(cfg, { boxChat: chat, fetchImpl });
    const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
    return (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`)).json();
  };
  for (const startupStatus of ["pending", null]) {
    const body = await serve([{ canonicalSessionName: "advisor-lead@kernel", runtime: "codex", startupStatus }]);
    assert.equal(body.leadNotUp, undefined, `the lead's node exists (startupStatus ${startupStatus}): its team has started, so no Sign-ins advice`);
    assert.equal(body.why, "The Studio's team couldn't be read.", "the roster's own reason stays");
  }
});

test("Agents says a team that hasn't started yet plainly, with Sign-ins, never 'couldn't be read'", async () => {
  const { buildModel, LWORDS } = await import("../web/places/agents/locations.mjs");
  const m = buildModel({ hereName: "Studio", agents: [], roster: { agents: [], why: "The Studio's team couldn't be read.", leadNotUp: true, leadApp: "codex" } });
  const note = (m.notes ?? []).find((n) => typeof n === "object");
  assert.deepEqual(note, { words: LWORDS.leadNotUp, href: "/accounts", go: LWORDS.openSignins });
  assert.equal(LWORDS.leadNotUp, "Your team starts once its lead is signed in.");
  assert.ok(!(m.notes ?? []).some((n) => typeof n === "string" && /couldn't be read/.test(n)), JSON.stringify(m.notes));
  const plain = buildModel({ hereName: "Studio", agents: [], roster: { agents: [], why: "The Studio's team couldn't be read." } });
  assert.ok((plain.notes ?? []).includes("The Studio's team couldn't be read."), "a real read failure is still said");
});

// A lead that isn't the kernel's, absent from a roster that lists other agents: its readiness comes from Core's node read (/api/ps), which
// can take up to its 15 s deadline. That read never holds the served roster past the 1.5 s the kernel's own readiness read is capped at;
// a read still on its way says nothing about readiness (unknown stays unknown), and its answer is used once it lands.
test("a slow readiness read for a non-kernel lead never holds the served roster past 1.5 s; until it answers, readiness is unknown", async (t) => {
  let clock = Date.parse("2026-12-19T10:00:00.000Z"), psDelay = 0;
  const cfg = { ...CFG, lead: "lead-agent@team" };
  const chat = { handle: async (_req, verb) => verb === "roster" ? [200, { groups: [{ agents: [seat("other")] }] }] : [404, {}] };
  const fetchImpl = async (url) => { const u = String(url);
    if (u.endsWith("/api/ps")) { if (psDelay) await new Promise((r) => setTimeout(r, psDelay)); return new Response(JSON.stringify([{ rigId: "rig-t", name: "team" }]), { status: 200 }); }
    if (u.endsWith("/api/rigs/rig-t/nodes")) return new Response(JSON.stringify([{ canonicalSessionName: "lead-agent@team", runtime: "codex", startupStatus: "ready" }]), { status: 200 });
    return new Response("{}", { status: 404 }); };
  const h = await createHost(cfg, { boxChat: chat, fetchImpl, now: () => clock });
  const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const get = async () => (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`)).json();
  assert.equal((await get()).leadUp, true, "a quick read: the lead's node says it's ready");
  // A minute on: the roster is served from the last good read, and the lead's readiness is read again, now slowly.
  clock += 61_000; psDelay = 4000;
  const t0 = Date.now(), slow = await get(), took = Date.now() - t0;
  assert.ok(took < 3000, `the served roster waited ${took} ms on the lead's readiness read`);
  assert.equal(slow.agents.length, 1, "the served roster");
  // The kept answer is older than its 60 s, so it says nothing either way until the new read lands.
  assert.equal(slow.leadUp, undefined, "readiness unknown while its read is on its way, never a guess");
  await new Promise((r) => setTimeout(r, psDelay + 500));
  psDelay = 0;
  assert.equal((await get()).leadUp, true, "the slow read's answer, once it landed");
});
