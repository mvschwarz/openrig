// Desk all-rigs: the Studio UI side over box-chat's opt-in roster across every local rig (Apps 0.2.58 agentRigs).
// A fake box-chat answers with one group per rig, the way box-chat does with agentRigs: "all".
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createHost, loadConfig, terminalUpgrade } from "../server/host.mjs";
import { filterAgents } from "../web/places/agents/wall.mjs";

const agent = (seat, extra = {}) => ({ key: "k-" + seat, seat, runtime: "claude-code", logicalId: "team." + seat.split("@")[0], available: true, conversation: "c-" + seat, state: "running", ...extra });
const GROUPS = () => [
  { group: "Your team", rig: "ops", agents: [agent("lead@ops"), agent("build@ops")] },
  { group: "lab", rig: "lab", agents: [agent("lead@lab"), agent("stopped@lab", { available: false, state: "stopped" })] },
];

async function serve(t, state) {
  const cfg = { ...(state.agentRigs ? { agentRigs: state.agentRigs } : {}), port: 0, origins: [], daemon: "http://daemon.invalid", workspace: "Desk", lead: "lead@ops", owner: { name: "Fixture" }, writes: true, roots: {}, apps: [], appsRoot: null, dataDir: null };
  const calls = [];
  const boxChat = { handle: async (req, verb, body, options) => {
    calls.push({ verb, conversation: req.headers?.["x-openrig-conversation"] ?? null, body: body ?? null, lookup: options?.rosterLookup ?? null });
    if (verb === "roster") return [200, { groups: state.groups() }];
    if (state.stale?.has(verb.split("/")[0])) return [409, { result: "unavailable", reason: "The original conversation changed." }];
    if (req.method === "POST") return [200, { result: "accepted", request_id: body?.request_id }];
    return [200, { messages: [{ from: "agent", text: "Hello from " + verb }] }];
  } };
  let clock = 1_000_000;
  const fetched = [];
  const host = await createHost(cfg, { now: () => clock, boxChat, fetchImpl: async (input) => {
    const p = new URL(input).pathname; fetched.push(p);
    if (p.includes("/generation-record")) return new Response(JSON.stringify({ generationId: "g-" + p, totalBytes: 1 }));
    return new Response("[]");
  } });
  const server = http.createServer(host); await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const origin = "http://127.0.0.1:" + server.address().port; cfg.port = server.address().port; cfg.origins = [origin];
  t.after(() => { host.close?.(); server.closeAllConnections(); server.close(); });
  const get = async (p) => (await fetch(origin + p)).json();
  // A fresh roster read: past the served roster's 5 s reuse, then until the refresh behind it lands.
  const refresh = async (until) => { clock += 6000; await get("/api/studio/agents"); const end = performance.now() + 1500; for (;;) { const r = await get("/api/studio/agents"); if (until(r)) return r; assert(performance.now() < end, "roster refresh must land"); await new Promise((ok) => setTimeout(ok, 5)); } };
  const post = async (p, body) => (await fetch(origin + p, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body) })).json();
  return { get, post, refresh, calls, origin, fetched, tick: (ms) => { clock += ms; } };
}

test("config: agentRigs 'all' is read from studio-ui.json and passed to box-chat; anything else leaves it unset", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-rigs-"));
  try {
    const f = path.join(dir, "c.json");
    fs.writeFileSync(f, JSON.stringify({ agentRigs: "all" })); assert.equal(loadConfig(f, { HOME: dir }).agentRigs, "all");
    for (const v of [undefined, "lead", true]) { fs.writeFileSync(f, JSON.stringify(v === undefined ? {} : { agentRigs: v })); assert.equal(Object.hasOwn(loadConfig(f, { HOME: dir }), "agentRigs"), false); }
    // The host hands box-chat its settings; a stub box-chat in an Apps root records them.
    const lib = path.join(dir, "apps", "providers", "studio-collab", "lib"); fs.mkdirSync(lib, { recursive: true });
    fs.writeFileSync(path.join(lib, "box-chat.mjs"), "export const seen = []; export function createBoxChat({ settings }) { return { handle: async () => { seen.push(settings()); return [503, { reason: 'stub' }]; } }; }\n");
    const { seen } = await import(path.join(lib, "box-chat.mjs"));
    for (const agentRigs of ["all", undefined]) {
      const cfg = { port: 0, origins: [], daemon: "http://daemon.invalid", workspace: "Desk", lead: "lead@ops", customer: "me@ops", owner: { name: "F" }, writes: false, roots: {}, apps: [], appsRoot: path.join(dir, "apps"), dataDir: null, ...(agentRigs ? { agentRigs } : {}) };
      const host = await createHost(cfg, { fetchImpl: async () => new Response("[]") });
      const server = http.createServer(host); await new Promise((r) => server.listen(0, "127.0.0.1", r));
      cfg.port = server.address().port; cfg.origins = [`http://127.0.0.1:${cfg.port}`];
      await fetch(`${cfg.origins[0]}/api/studio/agents`);
      host.close?.(); server.closeAllConnections(); server.close();
      assert.equal(seen.at(-1).agentRigs, agentRigs, "only the opt-in is passed");
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("roster: every rig's agents by exact seat; the same short name in two rigs stays two agents", async (t) => {
  const s = await serve(t, { groups: GROUPS });
  const r = await s.get("/api/studio/agents");
  assert.deepEqual(r.agents.map((a) => [a.id, a.name, a.rig]), [["lead@ops", "lead", "ops"], ["build@ops", "build", "ops"], ["lead@lab", "lead", "lab"], ["stopped@lab", "stopped", "lab"]]);
  assert.equal(Object.hasOwn(r, "unreadRigs"), false);
  const latest = await s.get("/api/studio/agents/latest?ids=lead%40lab&c=");
  assert.equal(latest.agents[0].id, "lead@lab"); assert.equal(latest.agents[0].chat.messages[0].text, "Hello from k-lead@lab");
  assert.equal(s.calls.find((c) => c.verb === "k-lead@lab").conversation, "c-lead@lab", "the read binds the exact seat's conversation");
});

test("an unreadable rig keeps its last listed agents, unknown with why; their tiles say why and read nothing; the rest are unchanged", async (t) => {
  const state = { groups: GROUPS }, s = await serve(t, state);
  await s.get("/api/studio/agents");
  state.groups = () => [GROUPS()[0], { group: "lab", rig: "lab", agents: [], why: "This rig's agents couldn't be read." }];
  const r = await s.refresh((x) => x.unreadRigs?.length);
  assert.deepEqual(r.unreadRigs, [{ rig: "lab", why: "This rig's agents couldn't be read." }]);
  const lab = r.agents.filter((a) => a.rig === "lab");
  assert.deepEqual(lab.map((a) => [a.id, a.state, a.why, a.capabilities.conversation, a.capabilities.terminal]), [
    ["lead@lab", "unknown", "This rig's agents couldn't be read.", true, true], ["stopped@lab", "unknown", "This rig's agents couldn't be read.", false, false]]);
  assert.deepEqual(r.agents.filter((a) => a.rig === "ops").map((a) => a.state), ["running", "running"]);
  const before = s.calls.length, latest = await s.get("/api/studio/agents/latest?ids=lead%40lab,lead%40ops&c=,");
  assert.deepEqual(latest.agents.map((a) => [a.id, a.gone ?? false, a.chat?.unavailable ?? null]), [["lead@lab", false, "unreadable"], ["lead@ops", false, null]]);
  assert.equal(latest.agents[0].chat.why, "This rig's agents couldn't be read.");
  assert.ok(!s.calls.slice(before).some((c) => c.verb === "k-lead@lab"), "no conversation read for an agent whose rig couldn't be read");
  // The rig reads again: authoritative for its own agents.
  state.groups = () => [GROUPS()[0], { group: "lab", rig: "lab", agents: [agent("lead@lab")] }];
  const back = await s.refresh((x) => !x.unreadRigs);
  assert.deepEqual(back.agents.map((a) => a.id), ["lead@ops", "build@ops", "lead@lab"]);
});

test("single-rig rosters (the default) are unchanged: no rig fields added, no unreadRigs", async (t) => {
  const s = await serve(t, { groups: () => [{ group: "Your team", agents: [agent("lead@ops"), agent("build@ops")] }] });
  const r = await s.get("/api/studio/agents");
  assert.deepEqual(r.agents.map((a) => a.id), ["lead@ops", "build@ops"]); assert.equal(Object.hasOwn(r, "unreadRigs"), false);
});

test("wall By rig: the lead's rig first, then rigs by name; other filters keep roster order", () => {
  const ag = [{ id: "a@zed", rig: "zed" }, { id: "b@lab", rig: "lab" }, { id: "lead@ops", rig: "ops" }, { id: "c@lab", rig: "lab" }];
  assert.deepEqual(filterAgents(ag, "rig", [], new Set(), null, "lead@ops").map((a) => a.id), ["lead@ops", "b@lab", "c@lab", "a@zed"]);
  assert.deepEqual(filterAgents(ag, "all", [], new Set(), null, "lead@ops").map((a) => a.id), ag.map((a) => a.id));
});

test('unreadable rigs report unavailable on direct conversation and Terminal routes, not absent',async t=>{
 const state={groups:GROUPS},s=await serve(t,state);await s.get('/api/studio/agents');
 state.groups=()=>[GROUPS()[0],{group:'lab',rig:'lab',agents:[],why:'Invented lab read failure'}];await s.refresh(x=>x.unreadRigs?.length);
 for(const action of ['conversation','terminal']){const r=await fetch(s.origin+'/api/studio/agents/lead%40lab/'+action);assert.equal(r.status,503);assert.equal((await r.json()).why,'Invented lab read failure');}
 state.groups=()=>[GROUPS()[0],{group:'lab',rig:'lab',agents:[]}];await s.refresh(x=>!x.unreadRigs&&!x.agents.some(a=>a.rig==='lab'));assert.equal((await fetch(s.origin+'/api/studio/agents/lead%40lab/conversation')).status,404);
});
test('unreadable rigs return unavailable for Terminal upgrades without opening a Core socket',async()=>{
 const cfg={port:1234,origins:['http://127.0.0.1:1234'],terminalWs:true,owner:{name:'Fixture'}};let response='';
 const upgrade=terminalUpgrade(cfg,async()=>({list:[],unread:[{rig:'lab',why:'Invented unreadable rig'}]}),()=>{throw new Error('must not connect');});
 await upgrade({url:'/api/studio/agents/lead%40lab/terminal/ws',headers:{host:'127.0.0.1:1234',origin:'http://127.0.0.1:1234','sec-websocket-key':'abcdefghijklmnop'}},{end:s=>{response=s;},destroy:()=>{}},Buffer.alloc(0));
 assert.match(response,/503 Service Unavailable/);
});

test('all-rigs direct conversation reuses the served key so box-chat can take its rig-scoped identity path',async t=>{
 const s=await serve(t,{groups:GROUPS,agentRigs:'all'});await s.get('/api/studio/agents');const before=s.calls.length;
 assert.equal((await s.get('/api/studio/agents/lead%40ops/conversation')).messages[0].text,'Hello from k-lead@ops');
 assert.deepEqual(s.calls.slice(before).map(x=>x.verb),['k-lead@ops']);
});

// A served key that's stale after a seat restart gets one roster refresh. Reads retry; a send never resends.
test("all-rigs direct routes: a stale served key refreshes the roster once; the read retries, the send doesn't resend", async (t) => {
  const state = { agentRigs: "all", groups: GROUPS }, s = await serve(t, state);
  await s.get("/api/studio/agents");
  state.groups = () => [GROUPS()[0], { group: "lab", rig: "lab", agents: [agent("lead@lab", { key: "k2-lead@lab", conversation: "c2-lead@lab" })] }];
  state.stale = new Set(["k-lead@lab"]);
  const r = await s.get("/api/studio/agents/lead%40lab/conversation");
  assert.equal(r.messages?.[0]?.text, "Hello from k2-lead@lab");
  assert.deepEqual(s.calls.filter((c) => c.verb.endsWith("lead@lab")).map((c) => c.verb), ["k-lead@lab", "k2-lead@lab"]);
  // A send on a stale key: refused, nothing resent; the next Send goes to the fresh binding.
  state.groups = () => [GROUPS()[0], { group: "lab", rig: "lab", agents: [agent("lead@lab", { key: "k3-lead@lab", conversation: "c3-lead@lab" })] }];
  state.stale = new Set(["k-lead@lab", "k2-lead@lab"]);
  const before = s.calls.length, first = await s.post("/api/studio/agents/lead%40lab/send", { text: "hello" });
  assert.equal(first.ok, false);
  assert.deepEqual(s.calls.slice(before).filter((c) => c.body).map((c) => c.verb), ["k2-lead@lab"], "one attempt, no automatic resend");
  const second = await s.post("/api/studio/agents/lead%40lab/send", { text: "hello" });
  assert.notEqual(second.ok, false); assert.equal(s.calls.filter((c) => c.body).at(-1).verb, "k3-lead@lab");
});

// In all-rigs mode the About enrichment is reused for 20 s, not re-read with every roster refresh.
test("all-rigs About enrichment is paced: one Core inventory read per 20 s across roster refreshes", async (t) => {
  const s = await serve(t, { agentRigs: "all", groups: GROUPS }), ps = () => s.fetched.filter((p) => p === "/api/ps").length;
  await s.get("/api/studio/agents"); const first = ps();
  assert.ok(first >= 1);
  await s.refresh((r) => r.agents?.length === 4); await s.refresh((r) => r.agents?.length === 4);
  assert.equal(ps(), first, "reused inside 20 s");
  s.tick(21_000); await s.refresh((r) => r.agents?.length === 4); await new Promise((ok) => setTimeout(ok, 30));
  assert.ok(ps() > first, "read again after it");
});

test('all-rigs activity comes from current discovery even while About inventory is reused',async t=>{
 const state={agentRigs:'all',groups:GROUPS},s=await serve(t,state);await s.get('/api/studio/agents');
 state.groups=()=>GROUPS().map(g=>({...g,agents:g.agents.map(a=>({...a,activity:{state:'working',at:'2026-11-18T21:00:00Z'}}))}));
 const r=await s.refresh(x=>x.agents?.[0]?.about?.activity==='working');assert.equal(r.agents[0].about.lastActivity,'2026-11-18T21:00:00Z');
 const x=await s.get('/api/studio/agents/latest?ids=lead%40ops&c=');assert.equal(x.agents[0].activity,'working');
});

// A send is never blocked by a read. An agent whose rig is still being read keeps its capabilities;
// its direct conversation and send go to box-chat with the seat named (a fresh scoped lookup there), never refused by the host.
test("all-rigs: an agent whose rig is unread still reads and sends through box-chat, with its seat named; the body says canSend", async (t) => {
  const state = { agentRigs: "all", groups: GROUPS }, s = await serve(t, state);
  const first = await s.get("/api/studio/agents"); assert.equal(first.canSend, true);
  state.groups = () => [GROUPS()[0], { group: "lab", rig: "lab", agents: [], why: "This rig's agents are still being read." }];
  const r = await s.refresh((x) => x.unreadRigs?.length);
  assert.equal(r.agents.find((a) => a.id === "lead@lab").capabilities.conversation, true);
  const conv = await s.get("/api/studio/agents/lead%40lab/conversation");
  assert.equal(conv.messages?.[0]?.text, "Hello from k-lead@lab");
  assert.deepEqual(s.calls.filter((c) => c.verb === "k-lead@lab").at(-1).lookup, { key: "k-lead@lab", seat: "lead@lab" });
  const sent = await s.post("/api/studio/agents/lead%40lab/send", { text: "hello" });
  assert.notEqual(sent.ok, false);
  const post = s.calls.filter((c) => c.body).at(-1);
  assert.equal(post.verb, "k-lead@lab"); assert.deepEqual(post.lookup, { key: "k-lead@lab", seat: "lead@lab" });
});
test("single-rig direct calls name no seat (unchanged)", async (t) => {
  const s = await serve(t, { groups: () => [{ group: "Your team", agents: [agent("lead@ops")] }] });
  await s.get("/api/studio/agents/lead%40ops/conversation");
  assert.equal(s.calls.filter((c) => c.verb === "k-lead@ops").at(-1).lookup, null);
});


test("all-rigs stale read time reaches only the affected agents and batch; single-rig shape unchanged",async(t)=>{
 const groups=()=>[GROUPS()[0],{...GROUPS()[1],stale:true,readAt:'2026-11-18T20:00:00Z'}];
 const s=await serve(t,{agentRigs:'all',groups}),r=await s.get('/api/studio/agents');
 assert.equal(r.agents.find(a=>a.id==='lead@lab').readAt,'2026-11-18T20:00:00.000Z');
 assert(!Object.hasOwn(r.agents.find(a=>a.id==='lead@ops'),'readAt'));
 const b=await s.get('/api/studio/agents/latest?ids=lead%40lab&c=');assert.equal(b.agents[0].readAt,'2026-11-18T20:00:00.000Z');
 const single=await serve(t,{groups});assert((await single.get('/api/studio/agents')).agents.every(a=>!Object.hasOwn(a,'readAt')));
});

// The typing socket asks for ITS seat, so the host can confirm it with a fresh scoped lookup in all-rigs mode.
test("the terminal socket confirms its own seat (the host scopes that lookup in all-rigs mode)", async () => {
  const cfg = { port: 1234, origins: ["http://127.0.0.1:1234"], terminalWs: true, owner: { name: "Fixture" } }; const asked = []; let response = "";
  const upgrade = terminalUpgrade(cfg, async (viewer, id) => { asked.push(id); return { list: [] }; }, () => { throw new Error("must not connect"); });
  await upgrade({ url: "/api/studio/agents/lead%40lab/terminal/ws", headers: { host: "127.0.0.1:1234", origin: "http://127.0.0.1:1234", "sec-websocket-key": "abcdefghijklmnop" } }, { end: (s) => { response = s; }, destroy: () => {} }, Buffer.alloc(0));
  assert.deepEqual(asked, ["lead@lab"]); assert.match(response, /404 Not Found/);
  const host = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  assert.match(host, /terminalUpgrade\(cfg, \(viewer, id\) => \{\n\s+const a = cfg\.agentRigs === "all" \? agentsList\?\.find\(\(x\) => x\.seat === id\) : null;\n\s+return a \? roster\(viewer, \{ key: a\.key, seat: id \}\) : roster\(viewer\);/);
});
