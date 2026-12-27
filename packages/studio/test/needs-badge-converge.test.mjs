// The Needs you badge (which Home's line reads) converges in one read after a quiet stretch. Two kept copies sit between Core and the
// badge: the team's conditions (kept RECOVERY_MS, then refreshed) and the agent roster they're built from (fresh 5 s, kept 10 min).
// A condition read that built on the kept roster stayed 0 for about two refresh cycles while Agents already showed the prompt. Now the
// condition read waits for a roster within its own window, and the badge waits a moment for that read, else answers partial (n+), never
// a sure 0. See server/host.mjs recoveryFor and servedAgents, and server/places/needs.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";
import machinesPlace from "../server/places/machines.mjs";

const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Northwind", lead: null, customer: null, owner: { name: "Maya" }, writes: false, appsRoot: null, roots: {}, origins: [], dataDir: null };
const T0 = Date.parse("2026-12-08T15:00:00.000Z");

/** A Studio host over a stand-in Core whose lead is or isn't at a prompt, with a controlled clock. */
async function studio(t, { coreDelayMs = 0 } = {}) {
  // The Machines place is one per process, with its own kept list and agents: each studio starts without box2's, and leaves none behind.
  machinesPlace.drop("box2"); t.after(() => machinesPlace.drop("box2"));
  const s = { clock: T0, prompt: false, psFails: false, psReads: 0, stopped: false, workFails: false, paired: /** @type {string | null} */ (null) };
  const node = () => ({ logicalId: "x.lead", canonicalSessionName: "lead@team", runtime: "codex", startupStatus: "ready",
    activityState: s.prompt ? { display: "needs-input", needsInput: { reason: "selection_prompt" } } : { display: "idle" } });
  const cfg = { ...CFG, agentRigs: "all", lead: "lead@team" };
  const lead = { key: "k-lead", seat: "lead@team", runtime: "codex", logicalId: "x.lead", available: true, conversation: "c", state: "running", activity: { state: "idle", at: "2026-12-08T15:00:10.000Z" } };
  // s.rigUnread: box-chat lists the lead's rig as one it couldn't read this time (all rigs: { rig, why } and no agents).
  // s.stopped: the lead has stopped; s.workFails: Core's queue read of its open work fails (the stopped-agent card can't be built).
  const chat = { handle: async (_req, verb) => verb === "roster" ? [200, { groups: [s.rigUnread ? { rig: "team", why: "That rig couldn't be read just now.", agents: [] } : { rig: "team", agents: [{ ...lead, state: s.stopped ? "stopped" : lead.state }] }] }] : [404, {}] };
  const fetchImpl = async (url) => {
    const u = new URL(String(url)), p = u.pathname;
    // s.paired: one paired machine, box2, that the queue's aggregate asked and that answered ok with nothing waiting. Its own reads:
    // "ok" (no rigs), "fail" (its agents can't be read), "rigs" (a rig of it can't be read), "list" (home's machine list fails).
    if (s.paired) {
      if (p === "/api/hosts") return s.paired === "list" ? new Response("{}", { status: 503 }) : new Response(JSON.stringify({ hosts: [{ id: "box2", transport: "http", url: "http://box2.invalid", status: "reachable", name: "Box 2" }] }), { status: 200 });
      if (p === "/api/queue/attention-aggregate") return new Response(JSON.stringify({ items: [], hosts: [{ hostId: "box2", status: "ok" }] }), { status: 200 });
      if (u.searchParams.get("host") === "box2") {
        if (p === "/api/ps") return s.paired === "fail" ? new Response("{}", { status: 503 }) : new Response(JSON.stringify(s.paired === "rigs" ? [{ rigId: "r1", rigName: "r1" }] : []), { status: 200 });
        if (p === "/api/rigs/r1/nodes") return new Response("{}", { status: 503 });
      }
    }
    if (p === "/api/queue/list" && u.searchParams.get("destinationSession") === "lead@team") return s.workFails ? new Response("{}", { status: 503 }) : new Response("[]", { status: 200 });
    if (p === "/api/ps") {
      s.psReads++;
      if (coreDelayMs) await new Promise((r) => setTimeout(r, coreDelayMs));
      if (s.psFails) return new Response("{}", { status: 503 });
    }
    const body = ({ "/api/ps": [node()], "/api/team-operations/capabilities": { capabilities: { "needs-me.read": "supported" } },
      "/api/attention": { items: [], sources: [{ source: "queue", state: "complete" }] } })[p];
    return new Response(JSON.stringify(body ?? {}), { status: body ? 200 : 404 });
  };
  const handler = await createHost(cfg, { boxChat: chat, now: () => s.clock, fetchImpl });
  const server = http.createServer(handler); await new Promise((r) => server.listen(0, "127.0.0.1", r)); t.after(() => server.close()); cfg.port = server.address().port;
  const get = async (p, warm = false) => (await fetch(`http://127.0.0.1:${cfg.port}${p}`, warm ? { headers: { "x-studio-warm": "1" } } : {})).json();
  s.badge = () => get("/api/places/needs/badge");
  s.agents = () => get("/api/studio/agents");
  s.warm = async () => { await get("/api/studio/agents", true); await get("/api/places/needs/badge", true); await settle(); };
  return s;
}
const settle = () => new Promise((r) => setTimeout(r, 200));   // reads started behind an answer finish (real time; the clock is separate)

test("cold start: an agent already at a prompt counts at the first read", async (t) => {
  const s = await studio(t); s.prompt = true;
  assert.deepEqual(await s.badge(), { count: 1 });
});

test("warm reads with no prompt, a prompt, then the first view minutes later reads 1 at once", async (t) => {
  const s = await studio(t);
  await s.warm();
  assert.deepEqual(await s.badge(), { count: 0 }, "nothing at a prompt yet");
  s.clock = T0 + 20_000; s.prompt = true;
  s.clock = T0 + 245_000;   // nobody reads for about four minutes
  assert.deepEqual(await s.badge(), { count: 1 }, "the first view after the quiet stretch");
  assert.equal((await s.agents()).agents?.[0]?.about?.activity, "needs-input", "Agents and the badge agree");
});

test("an answered prompt clears within one read past the conditions' window", async (t) => {
  const s = await studio(t); s.prompt = true;
  assert.deepEqual(await s.badge(), { count: 1 });
  s.prompt = false; s.clock = T0 + 16_000;
  assert.deepEqual(await s.badge(), { count: 0 });
});

test("a roster that can't be read is partial (n+), never a sure 0", async (t) => {
  const s = await studio(t); s.psFails = true;
  const cold = await s.badge();
  assert.equal(cold.partial, true, `cold, unread: ${JSON.stringify(cold)}`);
  const s2 = await studio(t);
  await s2.warm();
  s2.psFails = true; s2.prompt = true; s2.clock = T0 + 245_000;
  const stale = await s2.badge();
  assert.equal(stale.partial, true, `kept 0, then a failed read: ${JSON.stringify(stale)}`);
});

test("a slow read: the badge waits only a moment, then a kept 0 answers a sure 0 and a kept count stays as it was", async (t) => {
  const s = await studio(t, { coreDelayMs: 900 });
  await s.warm(); await new Promise((r) => setTimeout(r, 1200));
  s.prompt = true; s.clock = T0 + 245_000;
  const t0 = Date.now(), b = await s.badge(), took = Date.now() - t0;
  assert.deepEqual(b, { count: 0 }, `a kept read with nothing in it is a sure 0 while the read runs (a slow, quiet machine read "?" for ever): ${JSON.stringify(b)}`);
  assert.ok(took < 800, `the badge doesn't wait for the whole read (${took} ms)`);
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepEqual(await s.badge(), { count: 1 }, "the read behind it lands");
  s.prompt = false; s.clock = T0 + 300_000;
  assert.deepEqual(await s.badge(), { count: 1 }, "a kept count stays while its read runs; the clearing shows at the next read");
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepEqual(await s.badge(), { count: 0 });
});

test("a stopped agent whose open work couldn't be read: kept, then a slow refresh, the badge stays partial; read fine and empty, a sure 0", async (t) => {
  for (const [workFails, partial] of [[true, true], [false, false]]) {
    const s = await studio(t, { coreDelayMs: 900 }); s.stopped = true; s.workFails = workFails;
    await s.warm(); await new Promise((r) => setTimeout(r, 1200));   // the first recovery read lands and is kept
    s.clock = T0 + 20_000;   // past its 15 s window, inside the 10 min it's kept: the refresh runs past the grace, the kept read answers
    const b = await s.badge();
    assert.deepEqual([b.count, b.partial === true], [0, partial], `${workFails ? "its open work unread: n+, never a sure 0" : "nothing open: a sure 0"}: ${JSON.stringify(b)}`);
  }
});

test("a paired machine read that isn't whole: kept, then a slow refresh, the badge stays partial; read whole and empty, a sure 0", async (t) => {
  // The queue's aggregate asked box2 and it answered ok with nothing waiting, so only the recovery read's own completeness decides.
  for (const [paired, partial] of [["fail", true], ["rigs", true], ["list", true], ["ok", false]]) {
    const s = await studio(t, { coreDelayMs: 900 }); s.paired = paired;
    await s.warm(); await new Promise((r) => setTimeout(r, 1200));   // the first recovery read lands and is kept
    s.clock = T0 + 20_000;   // past its 15 s window, inside the 10 min it's kept: the refresh runs past the grace, the kept read answers
    const b = await s.badge();
    assert.deepEqual([b.count, b.partial === true], [0, partial], `box2 ${paired}: ${JSON.stringify(b)}`);
  }
});

test("a paired machine read only as last seen (its agents kept from before) makes the read unread, so the badge is partial", { timeout: 40_000 }, async (t) => {
  const s = await studio(t); s.paired = "ok";
  await s.warm(); await settle();
  assert.deepEqual(await s.badge(), { count: 0 }, "read whole and empty: a sure 0");
  // The Machines place reuses a machine's agents 15 s by the real clock, then keeps the last good ones (marked with when) 10 min.
  s.paired = "fail"; await new Promise((r) => setTimeout(r, 15_500));
  s.clock = T0 + 60_000;   // and the conditions' own 15 s window has passed
  await s.badge(); await settle();   // this read finds box2's agents only as last seen
  s.clock = T0 + 80_000;
  const b = await s.badge();
  assert.deepEqual([b.count, b.partial === true], [0, true], JSON.stringify(b));
});

test("pacing: many badge reads in one window make one roster read, never stacked refreshes", async (t) => {
  const s = await studio(t);
  await s.warm();
  s.prompt = true; s.clock = T0 + 245_000;
  const before = s.psReads;
  const answers = await Promise.all(Array.from({ length: 8 }, () => s.badge()));
  assert.ok(answers.every((b) => b.count === 1), JSON.stringify(answers));
  await settle();
  assert.equal(s.psReads - before, 1, "one shared read for the window");
  for (const dt of [2_000, 6_000, 10_000]) { s.clock = T0 + 245_000 + dt; await s.badge(); }
  await settle();
  assert.equal(s.psReads - before, 1, "inside the conditions' window the kept answer serves");
});

/** A Studio host with a chat provider whose roster answers with a why (no conversations set up here), with or without a lead. */
async function rosterWhy(t, lead) {
  const cfg = { ...CFG, agentRigs: "all", lead };
  const chat = { handle: async (_req, verb) => (verb === "roster" ? [200, { why: "This app's agent isn't configured yet." }] : [404, {}]) };
  const fetchImpl = async (url) => {
    const body = ({ "/api/ps": [], "/api/team-operations/capabilities": { capabilities: { "needs-me.read": "supported" } },
      "/api/attention": { items: [], sources: [{ source: "queue", state: "complete" }] } })[new URL(String(url)).pathname];
    return new Response(JSON.stringify(body ?? {}), { status: body ? 200 : 404 });
  };
  const handler = await createHost(cfg, { boxChat: chat, now: () => T0, fetchImpl });
  const server = http.createServer(handler); await new Promise((r) => server.listen(0, "127.0.0.1", r)); t.after(() => server.close()); cfg.port = server.address().port;
  return async (p) => (await fetch(`http://127.0.0.1:${cfg.port}${p}`)).json();
}

test("a Studio with no lead of its own (its agents on paired machines): its roster's 'not configured' why is how it's set up, never n+", async (t) => {
  const get = await rosterWhy(t, null);
  assert.equal((await get("/api/studio/agents")).noLead, true, "the agents route says noLead");
  assert.deepEqual(await get("/api/places/needs/badge"), { count: 0 }, "a sure count, not 0+");
});

test("a Studio WITH a lead whose roster answers a why: that's an unread roster, so the badge is n+", async (t) => {
  const get = await rosterWhy(t, "lead@team");
  const b = await get("/api/places/needs/badge");
  assert.equal(b.partial, true, JSON.stringify(b));
});

test("no lead, but the roster read itself fails after a good one: answered from the kept roster, that's unread, so n+ (never hidden as no-lead)", async (t) => {
  let clock = T0, fail = false;
  const cfg = { ...CFG, agentRigs: "all", lead: null };
  const chat = { handle: async (_req, verb) => {
    if (verb !== "roster") return [404, {}];
    if (fail) throw new Error("box-chat is down");
    return [200, { groups: [{ agents: [{ key: "k-a", seat: "a@team", runtime: "codex", logicalId: "x.a", available: true, conversation: "c", state: "running",
      activity: { state: "idle", at: "2026-12-08T15:00:10.000Z" } }] }] }];
  } };
  const fetchImpl = async (url) => {
    const body = ({ "/api/ps": [], "/api/team-operations/capabilities": { capabilities: { "needs-me.read": "supported" } },
      "/api/attention": { items: [], sources: [{ source: "queue", state: "complete" }] } })[new URL(String(url)).pathname];
    return new Response(JSON.stringify(body ?? {}), { status: body ? 200 : 404 });
  };
  const handler = await createHost(cfg, { boxChat: chat, now: () => clock, fetchImpl });
  const server = http.createServer(handler); await new Promise((r) => server.listen(0, "127.0.0.1", r)); t.after(() => server.close()); cfg.port = server.address().port;
  const get = async (p) => (await fetch(`http://127.0.0.1:${cfg.port}${p}`)).json();
  assert.deepEqual(await get("/api/places/needs/badge"), { count: 0 }, "a good roster: a sure count");
  fail = true; clock = T0 + 20_000;
  const b = await get("/api/places/needs/badge");
  assert.equal(b.partial, true, `a failed read, answered from the kept roster: n+ (${JSON.stringify(b)})`);
  const a = await get("/api/studio/agents");
  assert.equal(a.noLead, undefined, "the agents route never calls a failed read the no-lead note");
  assert.equal(a.readFailed, true);
});

test("a rig the roster couldn't read keeps its cards as they were and makes the badge partial, never Cleared or a sure count (#5164 round: O4, H1)", async (t) => {
  const s = await studio(t); s.prompt = true;
  assert.deepEqual(await s.badge(), { count: 1 }, "the lead's prompt counts");
  s.rigUnread = true; s.clock = T0 + 60_000;   // past the window: the next read can't read the lead's rig
  const b = await s.badge();
  assert.equal(b.count, 1, `its card stays as it was, not Cleared: ${JSON.stringify(b)}`);
  assert.equal(b.partial, true, `and the count isn't a sure one: ${JSON.stringify(b)}`);
  s.rigUnread = false; s.prompt = false; s.clock = T0 + 120_000;
  assert.deepEqual(await s.badge(), { count: 0 }, "read again, the answered prompt clears");
});

test("a Studio with no lead: its roster read that fails without throwing is unread (n+); box-chat's own 'isn't configured' answer isn't (CodeRabbit 5031458569, 4992001105)", async (t) => {
  const nolead = async (answer) => {
    const cfg = { ...CFG, lead: null };
    const chat = { handle: async (_req, verb) => (verb === "roster" ? answer() : [404, {}]) };
    const fetchImpl = async (url) => { const p = new URL(String(url)).pathname; const body = ({ "/api/ps": [], "/api/team-operations/capabilities": { capabilities: { "needs-me.read": "supported" } },
      "/api/attention": { items: [], sources: [{ source: "queue", state: "complete" }] } })[p]; return new Response(JSON.stringify(body ?? {}), { status: body ? 200 : 404 }); };
    const handler = await createHost(cfg, { boxChat: chat, now: () => T0, fetchImpl });
    const server = http.createServer(handler); await new Promise((r) => server.listen(0, "127.0.0.1", r)); t.after(() => server.close()); cfg.port = server.address().port;
    return (await fetch(`http://127.0.0.1:${cfg.port}/api/places/needs/badge`)).json();
  };
  const failed = await nolead(() => [503, { reason: "Conversations aren't set up on this machine." }]);
  assert.equal(failed.partial, true, `a failed read: ${JSON.stringify(failed)}`);
  const configured = await nolead(() => [200, { why: "No lead is configured on this machine.", groups: [] }]);
  assert.equal(configured.partial, undefined, `box-chat's own answer: ${JSON.stringify(configured)}`);
});
