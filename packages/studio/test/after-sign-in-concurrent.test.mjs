import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";

for (const outcome of ["preview-refused", "launched", "launch-uncertain"]) test(`Accounts keeps the in-flight reservation and retries only a known preview refusal (${outcome})`, async (t) => {
  const seat = "dev-lead@qa", launches = [];
  let plans = 0, releasePlan, sawPlan;
  const pendingPlan = new Promise((resolve) => { releasePlan = resolve; });
  const planStarted = new Promise((resolve) => { sawPlan = resolve; });
  const cfg = { port: 0, daemon: "http://daemon.invalid", sdkRuntime: "http://signin.invalid", workspace: "QA", lead: seat,
    customer: "owner@qa", owner: { name: "Owner" }, origins: [], writes: true, appsRoot: null, roots: {}, dataDir: null,
    tokenWaitMs: 1, tokenPollMs: 1, settleMs: 20 };
  const fetchImpl = async (url) => {
    const u = new URL(url), json = (body) => new Response(JSON.stringify(body), { status: 200 });
    if (u.origin === cfg.sdkRuntime) return json({ current: { codex: { signedIn: true, since: "2026-11-30T12:00:00Z" } } });
    if (u.pathname === "/api/ps") return json([{ rigId: "qa" }]);
    if (u.pathname === "/api/rigs/qa/nodes") return json([{ canonicalSessionName: seat, runtime: "codex", startupStatus: "attention_required",
      startupCompletedAt: null, sessionStatus: "running", resumeTokenPresent: true }]);
    if (u.pathname.startsWith("/api/seat/launch-plan/")) {
      plans++;
      if (plans === 1) { sawPlan(); await pendingPlan; }
      return json({ ok: true, launchable: !(outcome === "preview-refused" && plans === 1) });
    }
    if (u.pathname.startsWith("/api/seat/launch/")) {
      launches.push(u.pathname);
      if (outcome === "launch-uncertain") throw new Error("The launch was dispatched but its answer was lost");
      return json({ ok: true });
    }
    return new Response("{}", { status: 404 });
  };
  const chat = { handle: async () => [200, { groups: [{ agents: [] }] }] };
  const host = await createHost(cfg, { fetchImpl, boxChat: chat, accessGate: null }), server = http.createServer(host);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { releasePlan(); server.close(); });
  cfg.port = server.address().port;
  const origin = `http://127.0.0.1:${cfg.port}`;
  const post = async () => (await fetch(origin + "/api/studio/agents/after-sign-in", { method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ provider: "codex" }), signal: AbortSignal.timeout(5000) })).json();
  const first = post();
  await planStarted;
  assert.deepEqual((await post()).relaunched, [], "another request cannot enter while the preview is in flight");
  assert.equal(plans, 1);
  releasePlan();
  assert.equal((await first).relaunched[0].launched, outcome === "launched");
  if (outcome === "preview-refused") {
    assert.equal(launches.length, 0, "a refused preview never dispatches the launch");
    assert.equal((await post()).relaunched[0]?.launched, true, "correcting the startup file permits retrying the same sign-in");
    assert.equal(plans, 2);
  }
  assert.deepEqual((await post()).relaunched, [], "an actual or uncertain launch keeps its one-shot protection");
  assert.equal(launches.length, 1);
});

for (const hadWorked of [false, true]) test(`two Accounts requests for one attempt ${hadWorked ? "wake a previously working seat" : "launch a banner-only seat"} once across the awaited conversation read`, async (t) => {
  const seat = "dev-lead@qa", launches = [], wakes = [];
  const cfg = { port: 0, daemon: "http://daemon.invalid", sdkRuntime: "http://signin.invalid", workspace: "QA", lead: seat,
    customer: "owner@qa", owner: { name: "Owner" }, origins: [], writes: true, appsRoot: null, roots: {}, dataDir: null,
    tokenWaitMs: 1, tokenPollMs: 1, settleMs: 20 };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url), json = (body) => new Response(JSON.stringify(body), { status: 200 });
    if (u.origin === cfg.sdkRuntime) return json({ current: { claude: { signedIn: true, since: "2026-11-30T12:00:00Z" } } });
    if (u.pathname === "/api/ps") return json([{ rigId: "qa" }]);
    if (u.pathname === "/api/rigs/qa/nodes") return json([{ canonicalSessionName: seat, runtime: "claude-code", startupStatus: "ready", startupCompletedAt: null, nodeKind: "agent", sessionStatus: "running" }]);
    if (u.pathname.startsWith("/api/seat/launch-plan/")) return json({ ok: true, launchable: true });
    if (u.pathname.startsWith("/api/seat/launch/")) { launches.push({ path: u.pathname, method: init.method }); return json({ ok: true }); }
    return new Response("{}", { status: 404 });
  };
  const chat = { handle: async (req, verb) => {
    if (verb === "roster") return [200, { groups: [{ agents: [{ key: "qa-key", seat, runtime: "claude-code", logicalId: "dev.lead", available: true, conversation: "qa-conversation", state: "running" }] }] }];
    if (req?.method === "POST") { wakes.push(verb); return [200, { delivery: "delivered" }]; }
    await new Promise((r) => setTimeout(r, 30));
    return [200, { messages: [...(hadWorked ? [{ from: "agent", text: "The work is finished." }] : []), { from: "agent", text: "Not logged in · Please run /login" }] }];
  } };
  const host = await createHost(cfg, { fetchImpl, boxChat: chat, accessGate: null }), server = http.createServer(host);
  await new Promise((r) => server.listen(0, "127.0.0.1", r)); t.after(() => server.close());
  cfg.port = server.address().port;
  const origin = `http://127.0.0.1:${cfg.port}`;
  const post = async () => { const r = await fetch(origin + "/api/studio/agents/after-sign-in", { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ provider: "claude" }) }); assert.equal(r.status, 200); return r.json(); };
  const answers = await Promise.all([post(), post()]);
  assert.equal(launches.length, hadWorked ? 0 : 1, "the awaited banner read must not let two requests both claim the same seat/attempt");
  assert.equal(wakes.length, hadWorked ? 1 : 0, "the wake guard must also admit only one send per seat/attempt");
  assert.equal(answers.flatMap((a) => a.relaunched).filter((a) => a.launched).length, hadWorked ? 0 : 1);
});

// The follow-up loop: the status and the attempt came from two Sign in reads. One request's failed attempt read keyed
// the guard by the seat alone while the other's had seat|runtime|attempt, so both relaunched (stop:true) the same seat. Now one read per
// request gives both; a failed read is "not signed in yet" for a login, so no request keys by the seat alone for a login's attempt.
for (const [failRead, together] of [[1, true], [3, true], [2, false]]) test(`follow-ups: ${together ? "concurrent" : "one-after-another"} after-sign-in asks for one sign-in, Sign in read #${failRead} failing, relaunch a waiting Codex seat at most once`, async (t) => {
  const seat = "dev-lead@qa", launches = []; let reads = 0, denySignin = false;
  const cfg = { port: 0, daemon: "http://daemon.invalid", sdkRuntime: "http://signin.invalid", workspace: "QA", lead: seat,
    customer: "owner@qa", owner: { name: "Owner" }, origins: [], writes: true, appsRoot: null, roots: {}, dataDir: null,
    tokenWaitMs: 1, tokenPollMs: 1, settleMs: 20 };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url), json = (body, status = 200) => new Response(JSON.stringify(body), { status });
    if (u.origin === cfg.sdkRuntime) { reads++; return (denySignin || reads === failRead) ? json({ error: "busy" }, 503) : json({ current: { codex: { signedIn: true, since: "2026-11-30T12:00:00Z" } } }); }
    if (u.pathname === "/api/ps") return json([{ rigId: "qa" }]);
    if (u.pathname === "/api/rigs/qa/nodes") return json([{ canonicalSessionName: seat, runtime: "codex", startupStatus: "attention_required", startupCompletedAt: null, nodeKind: "agent", sessionStatus: "running" }]);
    if (u.pathname.startsWith("/api/seat/launch-plan/")) return json({ ok: true, launchable: true });
    if (u.pathname.startsWith("/api/seat/launch/")) { launches.push(u.pathname); return json({ ok: true }); }
    return new Response("{}", { status: 404 });
  };
  const chat = { handle: async (req, verb) => verb === "roster" ? [200, { groups: [{ agents: [] }] }] : [200, { messages: [] }] };
  const host = await createHost(cfg, { fetchImpl, boxChat: chat, accessGate: null }), server = http.createServer(host);
  await new Promise((r) => server.listen(0, "127.0.0.1", r)); t.after(() => server.close());
  cfg.port = server.address().port;
  const origin = `http://127.0.0.1:${cfg.port}`;
  const post = async () => (await fetch(origin + "/api/studio/agents/after-sign-in", { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ provider: "codex" }) })).json();
  const answers = together ? await Promise.all([post(), post()]) : await (async () => { const first = await post(); denySignin = true; return [first, await post()]; })();
  assert.equal(launches.length, 1, JSON.stringify(answers));
  if (failRead === 1 || !together) assert.ok(answers.some((a) => a.why === "not signed in yet"), "the request whose one read failed relaunches nothing (never keyed by the seat alone)");
});
