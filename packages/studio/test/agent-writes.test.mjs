// The agent page's About: Restart and Remove through Core's own verbs: restart = seat stop,
// then launch that node; remove = DELETE the node, refused with open work unless the lead takes it (?fallback). Only this machine's agents,
// only where this Studio makes changes. Invented daemon and agents.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import { createHost } from "../server/host.mjs";

const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "op-token", workspace: "Northwind", lead: "lead@team", customer: "maya@team", owner: { name: "Maya" }, writes: true, appsRoot: null, roots: {} };
const AGENTS = [{ key: "agent-aaa", seat: "lead@team", runtime: "claude-code", logicalId: "lead.orch", available: true, conversation: "conv-1", state: "running" },
  { key: "agent-bbb", seat: "dev-qa@team", runtime: "codex", logicalId: "build.qa", available: true, conversation: "conv-2", state: "running" }];
const chat = { handle: async (req, verb) => verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }] : [200, { messages: [] }] };
const node = (seat, logicalId) => ({ rigName: "team", logicalId, canonicalSessionName: seat, nodeKind: "agent", runtime: "claude-code", sessionStatus: "running" });

function core({ receiver = undefined, stop = [200, { ok: true }], removeWork = 0, launch = [200, { status: "running" }], intended = "resume-original", recapCore = false, tokens = null, seatLaunchable = true, seatBlockers = [], seatWarnings = [], seatLaunch = [200, { ok: true }] } = {}) {
  const writes = [];
  let stopped = false;   // tokens: [before the stop, after the relaunch] for build.qa's resume token (Core's native conversation)
  const fetchImpl = async (u, init = {}) => {
    const p = String(u).replace(CFG.daemon, ""), method = init.method ?? "GET";
    if (method !== "GET") writes.push({ method, p, auth: init.headers?.authorization ?? null, body: init.body ? JSON.parse(init.body) : null });
    const path = p.split("?")[0];
    if (path === "/api/ps") return new Response(JSON.stringify([{ rigId: "rig-1", name: "team" }]), { status: 200 });
    if (path === "/api/config" && receiver !== undefined) return new Response(JSON.stringify({ entries: receiver === null ? [] : [{ key: "agents.default_receiver", value: receiver.value, visibility: receiver.visibility ?? "shown", source: receiver.source ?? "default" }] }), { status: 200 });
    if (path === "/api/rigs/rig-1/nodes" && method === "GET") return new Response(JSON.stringify([node("lead@team", "lead.orch"), { ...node("dev-qa@team", "build.qa"), ...(tokens ? { resumeToken: tokens[stopped ? 1 : 0] } : {}) }]), { status: 200 });
    if (path.startsWith("/api/seat/stop/")) { stopped = true; return new Response(JSON.stringify(stop[1]), { status: stop[0] }); }
    if (path === "/api/rigs/rig-1/launch-plan") return new Response(JSON.stringify({ nodes: [{ logicalId: "build.qa", intendedAction: intended }, { logicalId: "lead.orch", intendedAction: "leave-attached" }] }), { status: 200 });
    if (path.startsWith("/api/seat/launch-plan/")) return new Response(JSON.stringify({ ok: true, launchable: seatLaunchable, blockers: seatBlockers, ...(seatWarnings.length ? { warnings: seatWarnings } : {}), ...(recapCore ? { recap: { available: true, runtime: "codex" } } : {}) }), { status: 200 });
    if (path.startsWith("/api/seat/launch/")) { if (seatLaunch === "hang") throw new Error("timed out"); return new Response(JSON.stringify(seatLaunch[1]), { status: seatLaunch[0] }); }
    if (path.endsWith("/launch")) return new Response(JSON.stringify(launch[1]), { status: launch[0] });
    if (method === "DELETE") return removeWork && !p.includes("fallback=") ? new Response(JSON.stringify({ error: "active_qitems", qitems: Array.from({ length: removeWork }, (_, i) => `q${i}`) }), { status: 409 }) : new Response(JSON.stringify({ ok: true }), { status: 200 });
    return new Response("{}", { status: 404 });
  };
  return { writes, fetchImpl };
}
async function serve(t, d, cfg0 = CFG) {
  const cfg = { origins: [], dataDir: null, ...cfg0 };
  const h = await createHost(cfg, { boxChat: chat, accessGate: null, fetchImpl: d.fetchImpl }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  cfg.port = s.address().port;
  const origin = `http://127.0.0.1:${cfg.port}`;
  await (await fetch(`${origin}/api/studio/agents`)).json();   // the roster is served first, as the page does
  const post = async (/** @type {string} */ id, /** @type {string} */ what, body = {}) => { const r = await fetch(`${origin}/api/studio/agents/${encodeURIComponent(id)}/${what}`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  return Object.assign(post, { read: async () => (await fetch(`${origin}/api/studio/agents`)).json(),
    get: async (/** @type {string} */ id, /** @type {string} */ what) => (await fetch(`${origin}/api/studio/agents/${encodeURIComponent(id)}/${what}`)).json() });
}

test("Restart: seat stop, then launch that node by its rig id and logical id, with the operator's key", async (t) => {
  const d = core(), post = await serve(t, d);
  const r = await post("dev-qa@team", "restart");
  assert.equal(r.status, 200); assert.equal(r.body.ok, true, JSON.stringify(r.body));
  assert.deepEqual(d.writes.map((w) => [w.method, w.p]), [["POST", "/api/seat/stop/dev-qa%40team"], ["POST", "/api/rigs/rig-1/nodes/build.qa/launch"]]);
  assert.equal(d.writes[0].body.reason, "Restarted from Studio"); assert.ok(d.writes.every((w) => w.auth === "Bearer op-token"));
});

test("Restart that stops but doesn't start again says so", async (t) => {
  const d = core({ launch: [409, { code: "awaiting_decision", message: "it needs a decision before it starts" }] }), post = await serve(t, d);
  const r = await post("dev-qa@team", "restart");
  assert.deepEqual([r.body.ok, r.body.stopped, r.body.why], [false, true, "it needs a decision before it starts"]);
});

test("Remove: DELETE the node; with open work it refuses and names the lead, and the lead's fallback takes the work", async (t) => {
  const d = core({ removeWork: 2 }), post = await serve(t, d);
  const refused = await post("dev-qa@team", "remove");
  // 200 with ok:false, like the route's other refusals: the page's ctx.api drops `lead` from an HTTP error.
  assert.equal(refused.status, 200); assert.deepEqual([refused.body.ok, refused.body.kind, refused.body.count, refused.body.lead], [false, "has_work", 2, "lead"]);
  const r = await post("dev-qa@team", "remove", { fallback: true });
  assert.equal(r.body.ok, true);
  assert.equal(d.writes.at(-1).method, "DELETE"); assert.equal(d.writes.at(-1).p, "/api/rigs/rig-1/nodes/build.qa?fallback=lead%40team");
});

test("never another machine's agent, never where this Studio makes no changes, never a path Core's routes don't name", async (t) => {
  const d = core(), post = await serve(t, d);
  assert.equal((await post("m:laptop:builder@team", "restart")).status, 404, "another machine's agent opens on its own page");
  assert.equal((await post("nobody@team", "remove")).status, 404);
  assert.equal(d.writes.length, 0, "nothing reached Core");
  const ro = core(), postRo = await serve(t, ro, { ...CFG, writes: false });
  assert.equal((await postRo("dev-qa@team", "restart")).status, 403); assert.equal(ro.writes.length, 0);
  // This Studio's own lead is never removed from here; nothing reaches Core.
  const lead = await post("lead@team", "remove", { fallback: true });
  assert.deepEqual([lead.body.ok, lead.body.kind], [false, "lead"]); assert.equal(d.writes.length, 0, "no DELETE for the lead");
});

test("after Remove or Restart, the next roster read is the roster as it is now, never the served copy from before", async (t) => {
  // A removed agent could stay in Everything and the sidebar when the host served its roster copy from before the DELETE.
  const live = [...AGENTS];
  const chatLive = { handle: async (req, verb) => verb === "roster" ? [200, { groups: [{ agents: [...live] }] }] : [200, { messages: [] }] };
  const d = core(), del = d.fetchImpl;
  // Core answers the DELETE first and stops listing the node a moment later, so the host's re-read can still see it.
  d.fetchImpl = async (u, init = {}) => { const r = await del(u, init); if ((init.method ?? "GET") === "DELETE" && r.status === 200) setTimeout(() => live.splice(live.findIndex((a) => a.seat === "dev-qa@team"), 1), 300); return r; };
  const cfg = { origins: [], dataDir: null, ...CFG };
  const h = await createHost(cfg, { boxChat: chatLive, accessGate: null, fetchImpl: d.fetchImpl }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  cfg.port = s.address().port; const origin = `http://127.0.0.1:${cfg.port}`;
  const ids = async () => (await (await fetch(`${origin}/api/studio/agents`)).json()).agents.map((a) => a.id);
  assert.ok((await ids()).includes("dev-qa@team"));
  const r = await fetch(`${origin}/api/studio/agents/${encodeURIComponent("dev-qa@team")}/remove`, { method: "POST", headers: { "content-type": "application/json", origin }, body: "{}" });
  assert.equal((await r.json()).ok, true);
  assert.ok(!(await ids()).includes("dev-qa@team"), "the very next read no longer lists the removed agent");
});

// On a hosted box: after a Restart the owner couldn't tell it worked. The answer says when (`at`), and that it picked up the
// same conversation only when Core said so: Core's launch answers each launched node's status, and only 'resumed' means the same session.
test("Restart's answer: when, and 'resumed' only when Core's launch says this node resumed", async (t) => {
  const at = (r) => Number.isFinite(Date.parse(r.body.at ?? ""));
  const resumed = core({ launch: [201, { ok: true, logicalId: "build.qa", launched: [{ logicalId: "build.qa", status: "resumed" }] }] });
  const r1 = await (await serve(t, resumed))("dev-qa@team", "restart");
  assert.deepEqual([r1.body.ok, r1.body.state, r1.body.resumed, at(r1)], [true, "resumed", true, true], JSON.stringify(r1.body));
  const rebuilt = core({ launch: [201, { ok: true, logicalId: "build.qa", launched: [{ logicalId: "build.qa", status: "rebuilt" }] }] });
  const r2 = await (await serve(t, rebuilt))("dev-qa@team", "restart");
  assert.deepEqual([r2.body.ok, r2.body.state, r2.body.resumed, at(r2)], [true, "rebuilt", undefined, true], JSON.stringify(r2.body));
  // Another node's 'resumed' in the same answer isn't this one's.
  const other = core({ launch: [201, { ok: true, launched: [{ logicalId: "lead.orch", status: "resumed" }] }] });
  const r3 = await (await serve(t, other))("dev-qa@team", "restart");
  assert.equal(r3.body.resumed, undefined, JSON.stringify(r3.body));
  // A launcher that answers no status (a node outside a pod): unknown, so never 'resumed'.
  const plain = core({ launch: [201, { ok: true, sessionName: "dev-qa@team" }] });
  const r4 = await (await serve(t, plain))("dev-qa@team", "restart");
  assert.deepEqual([r4.body.ok, r4.body.resumed, at(r4)], [true, undefined, true], JSON.stringify(r4.body));
});

test("after a Restart, the served agent carries Core's record of it now, even when Core's nodes read is slower than the roster waits", async (t) => {
  // Core's /nodes is slow (longer than the roster's ENRICH_WAIT_MS), so the roster re-read after the restart serves the nodes from before
  // it; the restarted agent's own node is read again and put on the served copy.
  const before = "2026-12-04T08:24:00.000Z", after = new Date(Date.now() - 2000).toISOString();
  let slow = false, rec = { lastActivity: before, startupCompletedAt: "2026-12-04T03:41:00.000Z", activityState: { display: "working" } };
  const d = core({ launch: [201, { ok: true, launched: [{ logicalId: "build.qa", status: "resumed" }] }] }), base = d.fetchImpl;
  d.fetchImpl = async (u, init = {}) => {
    const p = String(u).replace(CFG.daemon, "").split("?")[0], method = init.method ?? "GET";
    if (p === "/api/rigs/rig-1/nodes" && method === "GET") {
      const now = { ...rec };   // what Core holds when the read starts
      if (slow) await new Promise((r) => setTimeout(r, 1700));
      return new Response(JSON.stringify([node("lead@team", "lead.orch"), { ...node("dev-qa@team", "build.qa"), ...now }]), { status: 200 });
    }
    if (p.endsWith("/launch")) rec = { lastActivity: after, startupCompletedAt: after, activityState: { display: "idle" } };
    return base(u, init);
  };
  const post = await serve(t, d);
  assert.equal((await post.read()).agents.find((a) => a.id === "dev-qa@team").about.lastActivity, before, "served from Core's record before");
  slow = true;
  const r = await post("dev-qa@team", "restart");
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
  const served = await post.read();
  const qa = served.agents.find((a) => a.id === "dev-qa@team");
  assert.deepEqual([qa.about.lastActivity, qa.about.startedAt, qa.about.activity], [after, after, "idle"], JSON.stringify(qa.about));
});

// Conversation continuity Core's forecast before anything stops, and the person's explicit
// "Start a new session" through Core's own fresh launch, never a silent fresh start.
test("Restart's forecast: Core's rig launch plan (read-only) for this node; nothing is stopped or launched by asking", async (t) => {
  for (const [intended, want] of [["awaiting-decision", "awaiting-decision"], ["fresh-primed", "fresh-primed"], ["resume-original", "resume-original"], ["mystery", null]]) {
    const d = core({ intended }), post = await serve(t, d);
    const r = await post.get("dev-qa@team", "restart-plan");
    assert.deepEqual([r.ok, r.intended], [true, want], intended + " " + JSON.stringify(r));
    assert.deepEqual(d.writes.map((w) => w.p), ["/api/rigs/rig-1/launch-plan"], "only the read-only plan");
  }
  const off = core(), post = await serve(t, off, { ...CFG, writes: false });
  assert.equal((await post.get("dev-qa@team", "restart-plan")).ok, false, "only where this Studio makes changes");
});

test("Start a new session: Core's fresh launch (previewed, stop first), the summary asked only where Core's plan names recaps; it reads fresh", async (t) => {
  const d = core(), post = await serve(t, d);
  const r = await post("dev-qa@team", "restart", { fresh: true });
  assert.deepEqual([r.body.ok, r.body.state, r.body.resumed], [true, "fresh", undefined], JSON.stringify(r.body));
  assert.deepEqual(d.writes.map((w) => w.p), ["/api/seat/launch-plan/dev-qa%40team", "/api/seat/launch/dev-qa%40team"], "no seat stop + node launch: Core's own fresh launch");
  const go = d.writes[1].body;
  assert.deepEqual([go.fresh, go.stop, go.reason, "recap" in go], [true, true, "Started a new session from Studio", false], "an older Core never sees recap");
  const n = core({ recapCore: true }), post2 = await serve(t, n);
  await post2("dev-qa@team", "restart", { fresh: true });
  assert.equal(n.writes.find((w) => w.p.startsWith("/api/seat/launch/")).body.recap, true, "where the plan names recaps, the summary is asked for");
  // A plain Restart is unchanged: seat stop, then the node launch.
  const plain = core(), post3 = await serve(t, plain);
  await post3("dev-qa@team", "restart");
  assert.deepEqual(plain.writes.map((w) => w.p), ["/api/seat/stop/dev-qa%40team", "/api/rigs/rig-1/nodes/build.qa/launch"]);
});

test("a launch Core calls 'resumed' that came back in a different conversation (its resume token changed) is never 'the same conversation'", async (t) => {
  const resumed = [200, { launched: [{ logicalId: "build.qa", status: "resumed" }] }];
  const same = core({ launch: resumed, tokens: ["native-current", "native-current"] }), p1 = await serve(t, same);
  assert.deepEqual([(await p1("dev-qa@team", "restart")).body.resumed, undefined], [true, undefined]);
  const other = core({ launch: resumed, tokens: ["native-current", "native-superseded"] }), p2 = await serve(t, other);
  const r = (await p2("dev-qa@team", "restart")).body;
  assert.deepEqual([r.ok, r.state, r.resumed, r.resumedOther], [true, "resumed", undefined, true], JSON.stringify(r));
  assert.equal(JSON.stringify(r).includes("native-"), false, "the tokens are compared on the server and never sent on");
});

test("Start a new session whose preview reads unknown (launchable null) goes ahead with Core's warnings; an unreadable preview still refuses", async (t) => {
  const warn = 'Required startup file "/dev/null" could not be verified; its availability is unknown.';
  const unknown = core({ seatLaunchable: null, seatWarnings: [warn] }), p1 = await serve(t, unknown);
  const r1 = (await p1("dev-qa@team", "restart", { fresh: true })).body;
  assert.deepEqual([r1.ok, r1.state, r1.warnings], [true, "fresh", [warn]], JSON.stringify(r1));
  assert.ok(unknown.writes.some((w) => w.p === "/api/seat/launch/dev-qa%40team"), "launched");
  const { restartSaid } = await import("../web/places/agents/agent-page.mjs");
  assert.equal(restartSaid("dev-qa", r1), `dev-qa started a new session. Some of what it needs couldn't be checked first: ${warn}`);
  const { previewAllows } = await import("../server/host.mjs");
  assert.deepEqual(previewAllows({ status: 200, body: { launchable: null } }), { go: true, warnings: [] }, "null with no warnings: still goes ahead");
  assert.deepEqual(previewAllows({ status: 503, body: null }), { go: false, warnings: [] }, "an unreadable preview never proves it's safe");
  assert.deepEqual(previewAllows({ status: 200, body: {} }), { go: false, warnings: [] }, "no answer on launchable: refused");
  assert.deepEqual(previewAllows({ status: 200, body: { launchable: false, blockers: [{ message: "x" }] } }).go, false, "an explicit false refuses, as #5247 made it");
});

test("Start a new session: refused by Core's preview, nothing is launched; failed after the stop, it says it stopped; no answer is no answer", async (t) => {
  const refused = core({ seatLaunchable: false, seatBlockers: [{ code: "startup_file_missing", message: "Restore agent.md before starting." }] }), p1 = await serve(t, refused);
  const r1 = (await p1("dev-qa@team", "restart", { fresh: true })).body;
  assert.equal(r1.ok, false); assert.equal(r1.stopped, undefined, "nothing was stopped");
  assert.equal(r1.why, "Restore agent.md before starting.", "the person gets Core's own blocker reason");
  assert.deepEqual(refused.writes.map((w) => w.p), ["/api/seat/launch-plan/dev-qa%40team"], "only the preview; no launch");
  const failed = core({ seatLaunch: [409, { ok: false, message: "the seat needs a decision" }] }), p2 = await serve(t, failed);
  const r2 = (await p2("dev-qa@team", "restart", { fresh: true })).body;
  assert.deepEqual([r2.ok, r2.stopped], [false, true], "sent with stop: true, so a failure may have left it stopped (never 'Nothing changed')");
  const hung = core({ seatLaunch: "hang" }), p3 = await serve(t, hung);
  const r3 = (await p3("dev-qa@team", "restart", { fresh: true })).body;
  assert.deepEqual([r3.ok, r3.status], [false, 504], "an answer that never came is no answer (the page says it can't tell)");
});

test("the read-only launch plan is allowed only in its exact shape", () => {
  const src = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  const writes = src.slice(src.indexOf("const NODE_WRITES"), src.indexOf("const nodeWrite"));
  assert.match(writes, /\["POST", \/\^\\\/api\\\/rigs\\\/\[\^\/\?\]\+\\\/launch-plan\$\/\]/, "anchored POST /api/rigs/<rig>/launch-plan, nothing longer");
  assert.match(writes, /\["POST", \/\^\\\/api\\\/seat\\\/continue\\\/\[\^\/\?\]\+\$\/\]/, "anchored POST /api/seat/continue/<seat>, nothing longer");
});

test("Restart proceeds after Core positively reports an already absent session, but not an unknown stop",async(t)=>{
 for(const code of ['already_stopped','session_not_live','tmux_unknown']){
  const d=core({stop:[409,{code,message:code}]}),post=await serve(t,d);
  const r=await post('dev-qa@team','restart');
  assert.equal(d.writes.filter(w=>w.p.endsWith('/launch')).length,code==='tmux_unknown'?0:1);
  assert.equal(r.body.ok,code!=='tmux_unknown');
 }
});

test("Remove's plan: whether this agent is Core's receiving agent, from Core's own receiver row; asking changes nothing", async (t) => {
  for (const [receiver, want] of [[{ value: "dev-qa@team" }, true], [{ value: "lead@team" }, false], [{ value: "" }, false],
    [{ value: "dev-qa@team", visibility: "withheld" }, null], [null, null]]) {
    const d = core({ receiver }), post = await serve(t, d);
    const r = await post.get("dev-qa@team", "remove-plan");
    assert.deepEqual([r.ok, r.receives], [true, want], JSON.stringify(receiver));
    assert.deepEqual(d.writes, [], "a read only: nothing removed, nothing set");
  }
  const off = core({ receiver: { value: "dev-qa@team" } }), post = await serve(t, off, { ...CFG, writes: false });
  assert.equal((await post.get("dev-qa@team", "remove-plan")).ok, false, "only where this Studio makes changes");
});

test("the Remove confirm's receiver line: removal chooses no other receiver, and names Core's remedy (the setting, or the Operator back)", async () => {
  const { RWORDS } = await import("../web/places/agents/agent-page.mjs");
  const line = RWORDS.removeReceiver("Operator");
  assert.match(line, /^Operator receives the answers and work nothing else is set to receive\./);
  assert.match(line, /chooses no other agent for that/);
  assert.match(line, /rig config set agents\.operator_session <agent>/);
  assert.match(line, /start the kernel's Operator again\.$/);
  assert.doesNotMatch(line, /Advisor/, "never a silent switch to the Advisor");
});

test("Remove's plan says whether the receiver is the one agents.operator_session sets; the confirm gives that remedy, the Operator's only when none is set", async (t) => {
  const set = core({ receiver: { value: "dev-qa@team", source: "file" } }), post = await serve(t, set);
  assert.deepEqual(await post.get("dev-qa@team", "remove-plan"), { ok: true, receives: true, configured: true });
  const dflt = core({ receiver: { value: "dev-qa@team", source: "default" } }), post2 = await serve(t, dflt);
  assert.deepEqual(await post2.get("dev-qa@team", "remove-plan"), { ok: true, receives: true, configured: false });
  const { RWORDS } = await import("../web/places/agents/agent-page.mjs");
  const chosen = RWORDS.removeReceiver("dev-qa", true);
  assert.match(chosen, /change or clear agents\.operator_session/);
  assert.doesNotMatch(chosen, /Operator again/, "a configured receiver's remedy never says start the Operator");
  assert.match(RWORDS.removeReceiver("Operator", false), /start the kernel's Operator again\.$/);
});

test("the Remove confirm reads Core's receiver fresh, never a cached answer from an earlier visit", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../web/places/agents/agent-page.mjs", import.meta.url), "utf8");
  assert.match(src, /remove-plan`, \{ signal, fresh: true \}\)/);
});
