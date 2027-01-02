// The Needs you badge (which Home's line reads) converges in one read after a quiet stretch. Two kept copies sit between Core and the
// badge: the team's conditions (kept RECOVERY_MS, then refreshed) and the agent roster they're built from (fresh 5 s, kept 10 min).
// A condition read that built on the kept roster stayed 0 for about two refresh cycles while Agents already showed the prompt. Now the
// condition read waits for a roster within its own window, and the badge waits a moment for that read, else answers partial (n+), never
// a sure 0. See server/host.mjs recoveryFor and servedAgents, and server/places/needs.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createHost } from "../server/host.mjs";
import machinesPlace from "../server/places/machines.mjs";
import * as needsWeb from "../web/places/needs/index.mjs";   // a namespace, so this file loads on a page without settleBadge (the red run)
const needsPlace = needsWeb.default, settleBadge = (/** @type {any} */ ctx, /** @type {number[]} */ at) => (/** @type {any} */ (needsWeb).settleBadge?.(ctx, at) ?? Promise.resolve());

const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Northwind", lead: null, customer: null, owner: { name: "Maya" }, writes: false, appsRoot: null, roots: {}, origins: [], dataDir: null };
const T0 = Date.parse("2026-12-08T15:00:00.000Z");

/** A Studio host over a stand-in Core whose lead is or isn't at a prompt, with a controlled clock. */
async function studio(t, { coreDelayMs = 0 } = {}) {
  // The Machines place is one per process, with its own kept list and agents: each studio starts without box2's, and leaves none behind.
  machinesPlace.drop("box2"); t.after(() => machinesPlace.drop("box2"));
  const s = { clock: T0, prompt: false, psFails: false, psReads: 0, stopped: false, workFails: false, paired: /** @type {string | null} */ (null),
    // s.held: box2's agents read waits on it; s.answers: the queue's aggregate hears box2 answer ok (set by the held read as it starts).
    // s.heldFails: in "prompt" mode, the held read fails once it's let go.
    held: /** @type {Promise<void> | null} */ (null), answers: false, heldReads: 0, heldFails: false,
    // s.aggregateMs: the queue's aggregate answers this much later (real time), after the conditions' answer is already in.
    aggregateMs: 0,
    // s.notAsked: the queue's aggregate doesn't ask box2 (no subscription for it). s.forgotten: box2 was forgotten, so Core lists neither
    // its entry nor its subscription.
    notAsked: false, forgotten: false };
  const node = () => ({ logicalId: "x.lead", canonicalSessionName: "lead@team", runtime: "codex", startupStatus: "ready",
    activityState: s.prompt ? { display: "needs-input", needsInput: { reason: "selection_prompt" } } : { display: "idle" } });
  const cfg = { ...CFG, agentRigs: "all", lead: "lead@team" };
  const lead = { key: "k-lead", seat: "lead@team", runtime: "codex", logicalId: "x.lead", available: true, conversation: "c", state: "running", activity: { state: "idle", at: "2026-12-08T15:00:10.000Z" } };
  // s.rigUnread: box-chat lists the lead's rig as one it couldn't read this time (all rigs: { rig, why } and no agents).
  // s.stopped: the lead has stopped unexpectedly (a deliberate stop makes no card, so its work is never read); s.workFails: Core's queue read of its open work fails (the stopped-agent card can't be built).
  const chat = { handle: async (_req, verb) => verb === "roster" ? [200, { groups: [s.rigUnread ? { rig: "team", why: "That rig couldn't be read just now.", agents: [] } : { rig: "team", agents: [{ ...lead, state: s.stopped ? "detached" : lead.state }] }] }] : [404, {}] };
  const fetchImpl = async (url) => {
    const u = new URL(String(url)), p = u.pathname;
    // s.paired: one paired machine, box2, that the queue's aggregate asked and that answered ok with nothing waiting. Its own reads:
    // "ok" (no rigs), "fail" (its agents can't be read), "rigs" (a rig of it can't be read), "list" (home's machine list fails).
    if (s.paired) {
      // "never": box2 is paired but has never connected (it dials in, and its channel never came up); every read of it fails.
      if (p === "/api/hosts") return s.paired === "list" ? new Response("{}", { status: 503 })
        : new Response(JSON.stringify({ hosts: s.forgotten ? [] : [s.paired === "never" ? { id: "box2", transport: "reverse", status: "unreachable", name: "Box 2", link: { state: "never-connected" } }
          : { id: "box2", transport: "http", url: "http://box2.invalid", status: "reachable", name: "Box 2" }] }), { status: 200 });
      if (p === "/api/queue/attention-aggregate" && s.aggregateMs) await new Promise((r) => setTimeout(r, s.aggregateMs));
      if (p === "/api/queue/attention-aggregate") return new Response(JSON.stringify({ items: [], hosts: s.forgotten || s.notAsked ? [] : [{ hostId: "box2", status: s.paired === "never" && !s.answers ? "unreachable" : "ok" }] }), { status: 200 });
      if (s.paired === "never" && u.searchParams.get("host") === "box2") {
        if (s.held && p === "/api/ps") { s.heldReads++; s.answers = true; await s.held; }
        return new Response("{}", { status: 503 });
      }
      // "prompt": box2 reads whole, with one rig whose agent is at a prompt (a Current prompt card); s.held holds that agents read.
      if (s.paired === "prompt" && u.searchParams.get("host") === "box2") {
        if (p === "/api/ps") {
          if (s.held) { s.heldReads++; await s.held; if (s.heldFails) return new Response("{}", { status: 503 }); }
          return new Response(JSON.stringify([{ rigId: "r2", rigName: "r2" }]), { status: 200 });
        }
        if (p === "/api/rigs/r2/nodes") return new Response(JSON.stringify([{ logicalId: "x.worker", canonicalSessionName: "worker@r2", runtime: "codex", startupStatus: "ready",
          activityState: { display: "needs-input", needsInput: { reason: "selection_prompt" } } }]), { status: 200 });
      }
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
  s.get = get;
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
    // This host's slow refresh (coreDelayMs) ends before the next host starts: the machines place is one per process, so a read still out
    // would otherwise answer the next host's list (a Studio has one host; only this test makes several).
    await new Promise((r) => setTimeout(r, 1500));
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
  // A team on this machine (Core lists a rig), so a roster that can't be read is unread. With no team at all, see "no team" below.
  const nolead = async (answer) => {
    const cfg = { ...CFG, lead: null };
    const chat = { handle: async (_req, verb) => (verb === "roster" ? answer() : [404, {}]) };
    const fetchImpl = async (url) => { const p = new URL(String(url)).pathname; const body = ({ "/api/ps": [{ rigId: "r1", rigName: "team" }], "/api/rigs/r1/nodes": [], "/api/team-operations/capabilities": { capabilities: { "needs-me.read": "supported" } },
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

// 0.8.5 r2, a fresh install: the first Home's badge read came while the team's first conditions read was still running, with nothing
// kept, so it answered partial ("?"), rightly; but the shell reads other places' badges only on a navigation, so an idle Home kept "?". The
// badge now says it's refreshing, and its reader reads again until it isn't: the idle page converges with no navigation.
test("a fresh Studio: the first badge read is partial while the conditions are first read, says so, and an idle page's badge converges with no navigation", async (t) => {
  const s = await studio(t, { coreDelayMs: 1200 });   // no warm-up: nothing kept, and the first conditions read takes a while
  const shown = /** @type {any[]} */ ([]);
  const ctx = { person: null, api: (/** @type {string} */ p) => s.get(p), badge: (/** @type {any} */ n) => { shown.push(n); } };
  const first = await s.badge();
  assert.deepEqual(first, { count: 0, partial: true, refreshing: true }, "partial while the first read runs, and says it's still reading");
  assert.equal(await needsPlace.badge(ctx), "?", "the nav shows ? at first");
  // Nothing else happens on the page: badge() itself started the rereads (the page's 4 s, 9 s and 15 s).
  for (let i = 0; i < 100 && shown.at(-1) !== null; i++) await new Promise((r) => setTimeout(r, 200));
  assert.equal(shown.at(-1), null, `the idle page's badge becomes a sure nothing (no badge) once the read lands, with no navigation: ${JSON.stringify(shown)}`);
  assert.deepEqual(await s.badge(), { count: 0 });
});

test("a finished read that's genuinely unread stays partial and isn't refreshing, so the reader stops rereading (never a sure 0)", async (t) => {
  const s = await studio(t);
  s.psFails = true;   // the roster can't be read: the conditions read finishes unread
  await s.warm();
  s.clock = T0 + 20_000;
  const b = await s.badge();
  assert.equal(b.partial, true); assert.equal(b.refreshing, undefined, JSON.stringify(b));
  const shown = /** @type {any[]} */ ([]), asked = /** @type {string[]} */ ([]);
  const ctx = { person: null, api: async (/** @type {string} */ p) => { asked.push(p); return b; }, badge: (/** @type {any} */ n) => { shown.push(n); } };
  assert.equal(await needsPlace.badge(ctx), "?");
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(asked, ["/api/places/needs/badge"], "no rereads: nothing is still being read");
});

test("the badge's rereads: on the page's schedule while refreshing, setting the nav each time; they stop when it isn't, or when the viewer changes", async () => {
  const answers = [{ count: 0, partial: true, refreshing: true }, { count: 2, partial: true, refreshing: true }, { count: 3 }];
  const shown = /** @type {any[]} */ ([]);
  const ctx = { person: "maya", api: async () => answers.shift() ?? { count: 9 }, badge: (/** @type {any} */ n) => { shown.push(n); } };
  await settleBadge(ctx, [5, 10, 15]);
  assert.deepEqual(shown, ["?", "2+", 3], "each reread sets the nav; the sure answer ends them");
  const seen = /** @type {any[]} */ ([]), who = { person: "maya" };
  const ctx2 = { get person() { return who.person; }, api: async () => { who.person = "sam"; return { count: 1, partial: true, refreshing: true }; }, badge: (/** @type {any} */ n) => { seen.push(n); } };
  await settleBadge(ctx2, [5, 10]);
  assert.deepEqual(seen, [], "the viewer changed while it read: nothing set for the earlier one");
});

// A reread that fails: ctx.api answers an HTTP or network error with a truthy { ok: false, status } rather than throwing, and a reply can come
// with no usable count. Neither is a sure 0: the badge stays uncertain and is read again; a later valid 0 clears it.
test("a reread that fails (the api's HTTP-error and network-error shapes, a reply with no count) keeps the badge uncertain and reads again; a later valid 0 clears it", async () => {
  const answers = [{ ok: false, status: 503, why: "The badge couldn't be read." }, { ok: false, status: 0, why: "This machine isn't reached." }, { ok: true }, { count: 0 }];
  let calls = 0; const shown = /** @type {any[]} */ ([]);
  const ctx = { person: "maya", api: async () => { calls++; return answers.shift() ?? { count: 0 }; }, badge: (/** @type {any} */ n) => { shown.push([calls, n]); } };
  await settleBadge(ctx, [5, 10, 15, 20]);
  assert.deepEqual(shown, [[4, null]], `nothing set by the failed or unusable reads; the valid 0 (the 4th read) clears it: ${JSON.stringify(shown)}`);
  assert.equal(calls, 4);
});

// A new viewer: the person picker switches viewer while the earlier viewer's rereads are still pending. The new viewer's refreshing read
// gets rereads of its own and converges with no navigation; the earlier loop never writes after the switch.
test("a new viewer's refreshing read while the earlier viewer's rereads are pending gets its own rereads; the earlier one never writes after the switch", async () => {
  const who = { person: "maya" }, writes = /** @type {any[]} */ ([]);
  const ctxA = { get person() { return who.person; }, api: async () => ({ count: 1, partial: true, refreshing: true }), badge: (/** @type {any} */ n) => { writes.push(["maya's loop", who.person, n]); } };
  const loopA = settleBadge(ctxA, [40, 80, 120]);
  await new Promise((r) => setTimeout(r, 5));
  who.person = "sam";   // the picker switches to Sam while Maya's first reread is still waiting
  const answersB = [{ count: 0, partial: true, refreshing: true }, { count: 0 }], shownB = /** @type {any[]} */ ([]);
  const ctxB = { get person() { return who.person; }, api: async () => answersB.shift() ?? { count: 0 }, badge: (/** @type {any} */ n) => { shownB.push(n); } };
  const loopB = settleBadge(ctxB, [10, 20, 30]);
  await Promise.all([loopA, loopB]);
  assert.deepEqual(shownB, ["?", null], `Sam's badge settles with no navigation: ${JSON.stringify(shownB)}`);
  assert.deepEqual(writes, [], "Maya's loop never writes after the switch");
});

/** A Studio host with no lead over a Core that lists `ps` (no rigs: []), and a chat provider that answers `roster()`. */
async function noTeamStudio(t, roster, ps = []) {
  const cfg = { ...CFG, lead: null, agentRigs: "all" };
  const chat = { handle: async (_req, verb) => (verb === "roster" ? roster() : [404, {}]) };
  const fetchImpl = async (url) => { const p = new URL(String(url)).pathname; const body = ({ "/api/ps": ps, "/api/hosts": { hosts: [] }, "/api/team-operations/capabilities": { capabilities: { "needs-me.read": "supported" } },
    "/api/attention": { items: [], sources: [{ source: "queue", state: "complete" }] } })[p]; return new Response(JSON.stringify(body ?? {}), { status: body ? 200 : 404 }); };
  const handler = await createHost(cfg, { boxChat: chat, now: () => T0, fetchImpl });
  const server = http.createServer(handler); await new Promise((r) => server.listen(0, "127.0.0.1", r)); t.after(() => server.close()); cfg.port = server.address().port;
  return async () => (await fetch(`http://127.0.0.1:${cfg.port}/api/places/needs/badge`)).json();
}

// 0.8.5 r2, a fresh install with no team (no kernel, no rigs, no paired machines): every read was n+ for ever, where 0.8.4 read a
// sure 0. With no team on this machine there's nothing to recover, so its reading is known and empty, and kept like any reading.
test("no team (no lead, Core lists no rigs, no paired machines): a sure 0 at once and on every read, whatever the roster answered", async (t) => {
  for (const [label, roster] of [["the roster read throws", () => { throw new Error("box-chat is down"); }], ["conversations aren't set up (503)", () => [503, { reason: "Conversations aren't set up on this machine." }]],
    ["box-chat's own 'not configured'", () => [200, { why: "No lead is configured on this machine.", groups: [] }]]]) {
    const badge = await noTeamStudio(t, roster);
    for (let i = 0; i < 3; i++) assert.deepEqual(await badge(), { count: 0 }, `${label}, read ${i + 1}`);
  }
});

test("no lead but Core lists a rig, and the roster read fails: unread (n+), never a sure 0", async (t) => {
  const badge = await noTeamStudio(t, () => { throw new Error("box-chat is down"); }, [{ rigId: "r1", rigName: "team" }]);
  assert.equal((await badge()).partial, true);
});

test("no lead and Core's rig list can't be read: not 'no team', so a failed roster read stays n+", async (t) => {
  const cfg = { ...CFG, lead: null, agentRigs: "all" };
  const chat = { handle: async () => { throw new Error("box-chat is down"); } };
  const fetchImpl = async (url) => { const p = new URL(String(url)).pathname; if (p === "/api/ps") return new Response("{}", { status: 503 });
    const body = ({ "/api/hosts": { hosts: [] }, "/api/team-operations/capabilities": { capabilities: { "needs-me.read": "supported" } }, "/api/attention": { items: [], sources: [{ source: "queue", state: "complete" }] } })[p];
    return new Response(JSON.stringify(body ?? {}), { status: body ? 200 : 404 }); };
  const handler = await createHost(cfg, { boxChat: chat, now: () => T0, fetchImpl });
  const server = http.createServer(handler); await new Promise((r) => server.listen(0, "127.0.0.1", r)); t.after(() => server.close()); cfg.port = server.address().port;
  const b = await (await fetch(`http://127.0.0.1:${cfg.port}/api/places/needs/badge`)).json();
  assert.equal(b.partial, true, JSON.stringify(b));
});

// 0.8.5 r2, a fresh install with the kernel: partial for the 13-15 s the kernel took to come up. While Core says the kernel is still
// starting, a reading that isn't whole says refreshing, so the badge's reader reads again until it is; once the kernel is up, a sure count.
test("the kernel still starting: an unread reading says refreshing; once it's up and listed, a sure 0", async (t) => {
  let clock = T0, up = false;
  const cfg = { ...CFG, lead: "advisor-lead@kernel", agentRigs: "all" };
  const lead = { key: "k-lead", seat: "advisor-lead@kernel", runtime: "claude-code", logicalId: "advisor.lead", available: true, conversation: "c", state: "running", activity: { state: "idle", at: "2026-12-08T15:00:10.000Z" } };
  const chat = { handle: async (_req, verb) => (verb !== "roster" ? [404, {}] : up ? [200, { groups: [{ rig: "kernel", agents: [lead] }] }] : [200, { why: "The team lead isn't running yet." }]) };
  const fetchImpl = async (url) => {
    const p = new URL(String(url)).pathname;
    const body = ({ "/api/ps": up ? [{ rigId: "k", rigName: "kernel" }] : [], "/api/rigs/k/nodes": [{ logicalId: "advisor.lead", canonicalSessionName: "advisor-lead@kernel", runtime: "claude-code", startupStatus: "ready", activityState: { display: "idle" } }],
      "/api/hosts": { hosts: [] }, "/api/kernel/status": { kernel_state: up ? "ready" : "booting", agents: [{ session_name: "advisor-lead@kernel", runtime: "claude", startup_status: up ? "ready" : "pending" }] },
      "/api/team-operations/capabilities": { capabilities: { "needs-me.read": "supported" } }, "/api/attention": { items: [], sources: [{ source: "queue", state: "complete" }] } })[p];
    return new Response(JSON.stringify(body ?? {}), { status: body ? 200 : 404 });
  };
  const handler = await createHost(cfg, { boxChat: chat, now: () => clock, fetchImpl });
  const server = http.createServer(handler); await new Promise((r) => server.listen(0, "127.0.0.1", r)); t.after(() => server.close()); cfg.port = server.address().port;
  const badge = async () => (await fetch(`http://127.0.0.1:${cfg.port}/api/places/needs/badge`)).json();
  assert.deepEqual(await badge(), { count: 0, partial: true, refreshing: true }, "starting: not whole, and says it's settling");
  up = true; clock = T0 + 20_000;
  await badge(); await settle();
  assert.deepEqual(await badge(), { count: 0 }, "up and listed: a sure 0");
});

test("a paired machine that has never connected doesn't make the team's conditions unread: the badge is a sure count, not n+", async (t) => {
  const s = await studio(t); s.paired = "never";
  await s.warm(); await settle();
  await s.badge(); await settle();
  s.clock = T0 + 20_000;
  const b = await s.badge();
  assert.deepEqual(b, { count: 0 }, `an off machine is said in Needs you, never counted as couldn't be checked: ${JSON.stringify(b)}`);
});

test("an off machine heard from while its agents read is on its way: that read failing makes the badge partial, never a sure 0", async (t) => {
  const s = await studio(t); s.paired = "never";
  await s.warm(); await settle();
  await s.badge(); await settle();
  s.clock = T0 + 20_000;
  assert.deepEqual(await s.badge(), { count: 0 }, "steady off: a sure count, as before");
  await settle();
  // A new conditions read starts while box2 is still off; its agents read waits, and meanwhile the queue's aggregate hears box2 answer.
  let release = () => {}; s.held = new Promise((r) => { release = () => r(); });
  s.clock = T0 + 40_000;
  await s.badge();
  for (let n = 0; n < 50 && !s.heldReads; n++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(s.heldReads > 0, "box2's agents read began after box2 was read as off");
  s.clock = T0 + 41_000;
  await s.get("/api/places/needs/items");   // the aggregate's answer from box2 is noted
  release(); s.held = null; await settle();
  s.clock = T0 + 42_000;
  const b = await s.badge();
  assert.equal(b.partial, true, `box2 answered before its failed read finished: not a sure count: ${JSON.stringify(b)}`);
});

test("an off machine heard from after the conditions were read: the kept answer that excused it is handed out as partial, never a sure 0", async (t) => {
  const s = await studio(t); s.paired = "never";
  await s.warm(); await settle();
  await s.badge(); await settle();
  s.clock = T0 + 20_000;
  assert.deepEqual(await s.badge(), { count: 0 }, "steady off: a sure count");
  s.answers = true;   // box2 answers the queue's aggregate now; the kept conditions were read while it was off
  s.clock = T0 + 21_000;
  await s.get("/api/places/needs/items");
  const b = await s.badge();
  assert.equal(b.partial, true, `the kept answer excused box2, which has answered since: ${JSON.stringify(b)}`);
});

test("an off machine the queue's aggregate hears in the same read, after the conditions answered: that badge is partial, never a sure 0", async (t) => {
  const s = await studio(t); s.paired = "never";
  await s.warm(); await settle();
  await s.badge(); await settle();
  s.clock = T0 + 20_000;
  assert.deepEqual(await s.badge(), { count: 0 }, "steady off: a sure count");
  // The kept conditions (which excused box2) answer at once; the aggregate is slow, and this time it hears box2.
  s.answers = true; s.aggregateMs = 300;
  s.clock = T0 + 40_000;
  const b = await s.badge();
  assert.equal(b.partial, true, `box2 answered in this same read: not a sure count: ${JSON.stringify(b)}`);
});

test("a machine forgotten while it was off: the kept conditions that left it out stay a sure count, before and after the list is read again", async (t) => {
  const s = await studio(t); s.paired = "never";
  await s.warm(); await settle();
  await s.badge(); await settle();
  s.clock = T0 + 20_000;
  assert.deepEqual(await s.badge(), { count: 0 }, "steady off: a sure count");
  await settle();
  s.forgotten = true; machinesPlace.drop("box2");   // Forget: Core's entry and its subscription are gone
  s.clock = T0 + 21_000;
  assert.deepEqual(await s.badge(), { count: 0 }, "right after Forget, before the list is read again: a forgotten machine has nothing missing");
  await settle();
  s.clock = T0 + 22_000;
  assert.deepEqual(await s.badge(), { count: 0 }, "the list read again, without it");
});

test("a machine forgotten while its agents read is on its way: that read failing doesn't make the badge partial", async (t) => {
  const s = await studio(t); s.paired = "never";
  await s.warm(); await settle();
  await s.badge(); await settle();
  s.clock = T0 + 20_000;
  assert.deepEqual(await s.badge(), { count: 0 }, "steady off: a sure count");
  await settle();
  let release = () => {}; s.held = new Promise((r) => { release = () => r(); });
  s.clock = T0 + 40_000;
  await s.badge();
  for (let n = 0; n < 50 && !s.heldReads; n++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(s.heldReads > 0, "box2's agents read began before the Forget");
  s.forgotten = true; machinesPlace.drop("box2");   // Forget, while that read is out
  release(); s.held = null; await settle();
  s.clock = T0 + 41_000;
  assert.deepEqual(await s.badge(), { count: 0 }, "box2 is gone from the registry: its failed read leaves nothing uncertain");
});

test("a listed machine whose agents read answers with one at a prompt: its Current prompt card counts", async (t) => {
  const s = await studio(t); s.paired = "prompt";
  await s.warm(); await settle();
  await s.badge(); await settle();
  s.clock = T0 + 20_000;
  assert.deepEqual(await s.badge(), { count: 1 }, "box2's agent at a prompt, read whole while box2 is listed");
});

test("a machine forgotten while its agents read is on its way: that read answering adds no Current prompt card or count", async (t) => {
  const s = await studio(t); s.paired = "prompt";
  await s.warm(); await settle();
  await s.badge(); await settle();
  s.clock = T0 + 20_000;
  assert.deepEqual(await s.badge(), { count: 1 }, "listed: its prompt counts");
  await settle();
  // Its agents are kept for AGENTS_MS of real time (the test's clock doesn't move them): the next conditions read must read them again.
  machinesPlace.linked("box2");
  let release = () => {}; s.held = new Promise((r) => { release = () => r(); });
  s.clock = T0 + 40_000;
  await s.badge();
  for (let n = 0; n < 50 && !s.heldReads; n++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(s.heldReads > 0, "box2's agents read began before the Forget");
  s.forgotten = true; machinesPlace.drop("box2");   // Forget, while that read is out
  release(); s.held = null; await settle();
  s.clock = T0 + 41_000;
  assert.deepEqual(await s.badge(), { count: 0 }, "box2 is gone from the registry: the read that answered after the Forget adds nothing");
});

test("a machine forgotten while its agents read is on its way: that read failing keeps none of its cards, so its prompt no longer counts", async (t) => {
  const s = await studio(t); s.paired = "prompt";
  await s.warm(); await settle();
  await s.badge(); await settle();
  s.clock = T0 + 20_000;
  assert.deepEqual(await s.badge(), { count: 1 }, "listed: its prompt counts");
  await settle();
  machinesPlace.linked("box2");   // its agents are kept for AGENTS_MS of real time: the next conditions read reads them again
  let release = () => {}; s.held = new Promise((r) => { release = () => r(); }); s.heldFails = true;
  s.clock = T0 + 40_000;
  await s.badge();
  for (let n = 0; n < 50 && !s.heldReads; n++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(s.heldReads > 0, "box2's agents read began before the Forget");
  s.forgotten = true; machinesPlace.drop("box2");   // Forget, while that read is out; it then fails
  release(); s.held = null; await settle();
  s.clock = T0 + 41_000;
  assert.deepEqual(await s.badge(), { count: 0 }, "box2 is gone from the registry: its failed read doesn't keep its prompt card current");
  // A machine added again under the same id, whose first read fails: the forgotten machine's card was cleared, so it isn't brought back.
  s.forgotten = false; s.paired = "fail"; machinesPlace.linked("box2");
  s.clock = T0 + 60_000; await s.badge(); await settle();
  s.clock = T0 + 61_000;
  const b = await s.badge();
  assert.equal(b.count, 0, `the old machine's prompt card isn't kept as waiting for the new one: ${JSON.stringify(b)}`);
});

test("a machine forgotten after the conditions were read: the kept answer handed out leaves its cards out at once", async (t) => {
  const s = await studio(t); s.paired = "prompt";
  await s.warm(); await settle();
  await s.badge(); await settle();
  s.clock = T0 + 20_000;
  assert.deepEqual(await s.badge(), { count: 1 }, "listed: its prompt counts");
  s.forgotten = true; machinesPlace.drop("box2");   // Forget, with that answer kept for RECOVERY_MS
  s.clock = T0 + 21_000;
  assert.deepEqual(await s.badge(), { count: 0 }, "the kept answer no longer counts box2's card");
});

test("a machine last heard from days ago that answers its agents read now isn't taken for off: a rig of it unread makes the badge partial", async (t) => {
  const s = await studio(t); s.paired = "rigs"; s.notAsked = true;   // its list of rigs answers, one rig's agents don't; the aggregate doesn't ask it
  // Its last answer, as this Studio wrote it down two days ago: on that alone, it would read as off.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "badge-heard-")), keep = path.join(dir, "machine-names.json");
  fs.writeFileSync(keep, JSON.stringify({ names: {}, answered: { box2: new Date(Date.now() - 2 * 86_400_000).toISOString() } }));
  machinesPlace.useKeepFile(keep);
  t.after(() => { machinesPlace.drop("box2"); fs.rmSync(dir, { recursive: true, force: true }); });
  await s.warm(); await settle();
  await s.badge(); await settle();
  s.clock = T0 + 20_000;
  const b = await s.badge();
  assert.equal(b.partial, true, `box2 answered just now and one of its rigs couldn't be read: not a sure count: ${JSON.stringify(b)}`);
});
