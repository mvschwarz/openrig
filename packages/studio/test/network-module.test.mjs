// The network module (modules/network/server.mjs) against a fake network MCP: the shapes it
// serves, the refusals, the key's custody, and a send that retries with the same request id.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import createNetwork, { checkBinding, readKey, CAVEAT_STATES, WHY, STUDIO_CAVEAT, ADDRESS_ONLY } from "../modules/network/server.mjs";

const RIG = "n-cus-aaaaaaaa01";
const KEY = "conn01.cus_AAAAAAAA01.s3cr3t-value-never-shown-0123456789";
const ME = `cus-aaaaaaaa01-studio-maya@${RIG}`;   // a Studio keeps its flat seat
// The network's agents by their addresses (pod-seat@rig@location): the one roster rule this module shares with core.mjs and the host.
const AT = "host-1a2b3c4d";
const LEAD = `cus-aaaaaaaa01-lead@${RIG}@${AT}`, TOMAS = `cus-aaaaaaaa01-invited-tomas-claude@${RIG}@${AT}`, GONE = `cus-aaaaaaaa01-gone@${RIG}@${AT}`;
const ENDPOINT = "https://network-mcp.openrig.ai/n/example01/mcp";

function keyFile(mode = 0o600, body = `${KEY}\n`) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "net-")); const f = path.join(dir, "studio.key");
  fs.writeFileSync(f, body); fs.chmodSync(f, mode); return f;
}
const binding = (over = {}) => ({ endpoint: ENDPOINT, keyFile: keyFile(), expectNetwork: RIG, seat: ME, ...over });

const TEAM = { rig: { name: RIG, displayName: "Northwind team" }, seats: [
  { session: ME, logicalId: "workshop.caller-me", runtime: "terminal", kind: "agent" },   // own entry (binding.seat): left out
  { session: LEAD, logicalId: "workshop.caller-1", runtime: "terminal", kind: "agent", sessionStatus: "running", activity: { state: "idle" },
    label: "lead", presence: { lastCallAt: null, lastWake: null, checkIn: { status: "checking", lastCheckInAt: "2026-11-15T00:01:00.000Z", expectedMinutes: 5, onRequest: false } } },
  { session: TOMAS, logicalId: "workshop.caller-2", runtime: "terminal", kind: "agent", sessionStatus: "running", activity: {},
    label: "tomas-claude (Tomas's assistant, invited)", caveat: "Not connected now: requests wait until its person reconnects it.",
    presence: { checkIn: { status: "no-check-in-yet", lastCheckInAt: null } } },
  { session: GONE, logicalId: "workshop.caller-3", runtime: "terminal", kind: "agent", sessionStatus: "detached", activity: {},
    caveat: "Its person is no longer on the team: it won't answer new requests." },
  { session: "someone@n-cus-bbbbbbbb02", logicalId: "x", sessionStatus: "running", activity: {} },
] };

/** A fake hub MCP: answers initialize, the initialized notification and tools/call, as JSON or SSE; records every call. */
function fakeHub({ tools = {}, status = 200, sse = false, calls = [], throwOn = new Set() } = {}) {
  let n = 0;
  return { calls, fetchImpl: async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, method: body.method, name: body.params?.name, args: body.params?.arguments, auth: init.headers.authorization, redirect: init.redirect });
    if (throwOn.has(body.params?.name ?? body.method) && n++ === 0) throw new Error("socket hang up");
    if (typeof status === "function" ? status(body) !== 200 : status !== 200) return new Response("no", { status: typeof status === "function" ? status(body) : status });
    if (!("id" in body)) return new Response(null, { status: 202 });
    let result;
    if (body.method === "initialize") result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "openrig" } };
    else {
      const t = tools[body.params.name];
      result = typeof t === "function" ? await t(body.params.arguments) : t ?? { content: [{ type: "text", text: "{}" }], isError: true, structuredContent: { ok: false, code: "not_offered", message: "no" } };
    }
    const msg = JSON.stringify({ jsonrpc: "2.0", id: body.id, result });
    return sse ? new Response(`event: message\ndata: ${msg}\n\n`, { status: 200, headers: { "content-type": "text/event-stream", "mcp-session-id": "s1" } })
      : new Response(msg, { status: 200, headers: { "content-type": "application/json" } });
  } };
}
const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: Array.isArray(data) ? { items: data } : data });

test("agents: only this network's other agents, with the hub's names and real check-ins; app and owner aren't stated", async () => {
  for (const sse of [false, true]) {
    const hub = fakeHub({ sse, tools: { rig_team: ok(TEAM) } });
    const r = await createNetwork({}, { binding: binding(), fetchImpl: hub.fetchImpl, log: () => {} }).agents();
    assert.equal(r.why, undefined);
    assert.equal(r.network.name, "Northwind team");
    assert.deepEqual(r.agents.map((a) => [a.name, a.app, a.owner, a.checkedInAt, a.connection]), [
      ["lead", null, null, "2026-11-15T00:01:00.000Z", null],
      ["tomas-claude (Tomas's assistant, invited)", null, null, null, "disconnected"],
      ["gone", null, null, null, "removed"],
    ]);
    for (const a of r.agents) { assert.match(a.id, /^[A-Za-z0-9_-]{22}$/); assert.ok(!JSON.stringify(a).includes("cus_") && !a.id.includes("cus-")); }
    assert.ok(hub.calls.every((c) => c.auth === `Bearer ${KEY}` && c.url === ENDPOINT && c.redirect === "error"));
    assert.deepEqual(hub.calls.find((c) => c.name === "rig_team").args, { rigId: RIG }, "names the network it expects");
    assert.deepEqual(hub.calls.map((c) => c.method), ["initialize", "notifications/initialized", "tools/call"]);
  }
});

test("agents (v3.7): the roster's label, capabilities, useWhen and caveat verbatim, and the last MCP call; requests: claimedAt", async () => {
  const team = { ...TEAM, seats: TEAM.seats.map((s) => s.session !== LEAD ? s : { ...s, capabilities: ["Sam's team lead", 42, "x".repeat(400)],
    useWhen: "Ask it about the project.", presence: { ...s.presence, lastCallAt: "2026-11-15T20:01:00.000Z" } }) };
  const hub = fakeHub({ tools: { rig_team: ok(team) } });
  const net = createNetwork({}, { binding: binding(), fetchImpl: hub.fetchImpl, log: () => {} });
  const r = await net.agents();
  const lead = r.agents.find((a) => a.name === "lead"), tomas = r.agents.find((a) => a.name.startsWith("tomas"));
  assert.deepEqual([lead.label, lead.capabilities, lead.useWhen, lead.caveat, lead.lastCallAt],
    ["lead", ["Sam's team lead", "x".repeat(300)], "Ask it about the project.", null, "2026-11-15T20:01:00.000Z"]);
  assert.deepEqual([tomas.caveat, tomas.lastCallAt, tomas.capabilities, tomas.useWhen],
    ["Not connected now: requests wait until its person reconnects it.", null, [], null]);
  assert.equal(r.agents.find((a) => a.name === "gone").label, null, "no label means none, not the session");
  const rows = [{ qitemId: "qitem-1", sourceSession: ME, destinationSession: LEAD, state: "in-progress", tsCreated: "2026-11-15T20:00:00.000Z", claimedAt: "2026-11-15T20:00:30.000Z" },
    { qitemId: "qitem-2", sourceSession: ME, destinationSession: LEAD, state: "pending", tsCreated: "2026-11-15T20:02:00.000Z", claimedAt: "not a time" }];
  const hub2 = fakeHub({ tools: { rig_team: ok(TEAM), rig_queue_list: ok(rows) } });
  const net2 = createNetwork({}, { binding: binding(), fetchImpl: hub2.fetchImpl, log: () => {} });
  const id = (await net2.agents()).agents.find((a) => a.name === "lead").id;
  const q = await net2.requests(id);
  assert.deepEqual(q.requests.map((x) => [x.at, x.claimedAt]).sort(([a], [b]) => a.localeCompare(b)), [["2026-11-15T20:00:00.000Z", "2026-11-15T20:00:30.000Z"], ["2026-11-15T20:02:00.000Z", null]]);
});

test("ownSeats (v3.7): this workspace's own lead binding is folded out of the list and can't be addressed through the network", async () => {
  const hub = fakeHub({ tools: { rig_team: ok(TEAM) } });
  let own = [LEAD];
  const net = createNetwork({}, { binding: binding(), fetchImpl: hub.fetchImpl, log: () => {}, ownSeats: () => own });
  const r = await net.agents();
  assert.ok(!r.agents.some((a) => a.name === "lead"), "the bound lead is local, not a network agent");
  assert.ok(r.agents.some((a) => a.name.startsWith("tomas")));
  const all = createNetwork({}, { binding: binding(), fetchImpl: fakeHub({ tools: { rig_team: ok(TEAM) } }).fetchImpl, log: () => {} });
  const leadId = (await all.agents()).agents.find((a) => a.name === "lead").id;
  assert.equal((await net.requests(leadId)).why, WHY.unknownAgent, "its id doesn't resolve through the network module");
  own = []; assert.ok((await net.agents()).agents.some((a) => a.name === "lead"), "read per call: a dropped binding shows it again");
  own = ["someone@n-cus-bbbbbbbb02", 42, null]; assert.ok((await net.agents()).agents.some((a) => a.name === "lead"), "only this network's seats count");
  const throwing = createNetwork({}, { binding: binding(), fetchImpl: fakeHub({ tools: { rig_team: ok(TEAM) } }).fetchImpl, log: () => {}, ownSeats: () => { throw new Error("daemon down"); } });
  assert.equal((await throwing.agents()).agents.length, 3, "an unreadable ownSeats folds nothing (the list stays honest)");
  assert.deepEqual((await throwing.agents()).ownNames, {});
});

test("ownNames: each folded own seat's listed name, names only, from the whole roster", async () => {
  const UNLABELLED = `cus-aaaaaaaa01-second-lead@${RIG}@${AT}`, MISSING = `cus-aaaaaaaa01-not-listed@${RIG}@${AT}`;
  const many = Array.from({ length: 205 }, (_, i) => ({ session: `cus-aaaaaaaa01-filler-${i}@${RIG}@${AT}`, label: `filler ${i}` }));
  const team = { ...TEAM, seats: [...TEAM.seats, ...many, { session: UNLABELLED, kind: "agent" }] };
  const net = createNetwork({}, { binding: binding(), fetchImpl: fakeHub({ tools: { rig_team: ok(team) } }).fetchImpl, log: () => {},
    ownSeats: () => [LEAD, UNLABELLED, MISSING, "someone@n-cus-bbbbbbbb02"] });
  const r = await net.agents();
  assert.equal(r.bounded, true, "the agents list is cut at its limit");
  assert.deepEqual(r.ownNames, { [LEAD]: "lead", [UNLABELLED]: "second-lead" },
    "the label, else the session's name without its account prefix; an own seat past the cut still has its name; unlisted and other-network seats have none");
  assert.ok(!r.agents.some((a) => a.name === "lead" || a.name === "second-lead"), "both stay folded out of the list");
  const plain = createNetwork({}, { binding: binding(), fetchImpl: fakeHub({ tools: { rig_team: ok(TEAM) } }).fetchImpl, log: () => {} });
  assert.deepEqual((await plain.agents()).ownNames, {}, "no own seats, no names");
});

test("agents: 'connected' is never claimed, and only the executor's exact caveat texts give a state", () => {
  assert.deepEqual(new Set(Object.values(CAVEAT_STATES)), new Set(["disconnected", "removed"]));
});

test("a different network, a key the hub won't take and an unreachable hub are each refused in plain words", async () => {
  const other = fakeHub({ tools: { rig_team: ok({ ...TEAM, rig: { name: "n-cus-bbbbbbbb02" } }) } });
  assert.equal((await createNetwork({}, { binding: binding(), fetchImpl: other.fetchImpl, log: () => {} }).agents()).why, WHY.wrongNetwork);
  const scoped = fakeHub({ tools: { rig_team: { content: [{ type: "text", text: "x" }], isError: true, structuredContent: { ok: false, code: "out_of_scope", message: "m" } } } });
  assert.equal((await createNetwork({}, { binding: binding(), fetchImpl: scoped.fetchImpl, log: () => {} }).agents()).why, WHY.wrongNetwork, "C's out_of_scope for the named rig");
  const closed = fakeHub({ status: 404 });
  assert.equal((await createNetwork({}, { binding: binding(), fetchImpl: closed.fetchImpl, log: () => {} }).agents()).why, WHY.gone, "a closed network's address: not 'unreachable'");
  const revoked = fakeHub({ status: 401 });
  assert.equal((await createNetwork({}, { binding: binding(), fetchImpl: revoked.fetchImpl, log: () => {} }).agents()).why, WHY.notAccepted);
  const down = { fetchImpl: async () => { throw new Error("ECONNREFUSED"); } };
  assert.equal((await createNetwork({}, { binding: binding(), fetchImpl: down.fetchImpl, log: () => {} }).agents()).why, WHY.unreachable);
  const garbled = { fetchImpl: async () => new Response("<html>", { status: 200, headers: { "content-type": "text/html" } }) };
  assert.equal((await createNetwork({}, { binding: binding(), fetchImpl: garbled.fetchImpl, log: () => {} }).agents()).why, WHY.answer);
  const slow = { fetchImpl: (u, init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted")))) };
  assert.equal((await createNetwork({}, { binding: binding(), fetchImpl: slow.fetchImpl, timeoutMs: 20, log: () => {} }).agents()).why, WHY.unreachable);
});

test("the binding: only an allowed https network address, an absolute key path and the network it must answer as", () => {
  assert.equal(checkBinding(binding()), null);
  assert.equal(checkBinding({ ...binding(), endpoint: "https://network-mcp.openrig.ai/mcp" }), null);
  for (const endpoint of ["http://network-mcp.openrig.ai/mcp", "https://evil.example/mcp", "https://network-mcp.openrig.ai:8443/mcp",
    "https://u:p@network-mcp.openrig.ai/mcp", "https://network-mcp.openrig.ai/mcp?x=1", "https://network-mcp.openrig.ai/api/queue"]) {
    assert.ok(checkBinding({ ...binding(), endpoint }), endpoint);
  }
  // Test setups only: loopback http needs testLoopback: true; nothing else is widened by it.
  const LOOP = "http://127.0.0.1:41733/n/example01/mcp";
  assert.ok(checkBinding({ ...binding(), endpoint: LOOP }), "loopback without the flag is refused");
  assert.equal(checkBinding({ ...binding(), endpoint: LOOP, testLoopback: true }), null);
  assert.equal(checkBinding({ ...binding(), endpoint: "http://[::1]:41733/mcp", testLoopback: true }), null);
  for (const endpoint of ["http://10.0.0.5:41733/mcp", "http://localhost:41733/mcp", "http://evil.example/mcp", "https://evil.example/mcp",
    "http://127.0.0.1:41733/api/queue", "http://u:p@127.0.0.1:41733/mcp", "http://127.0.0.1:41733/mcp?x=1"]) {
    assert.ok(checkBinding({ ...binding(), endpoint, testLoopback: true }), `${endpoint} stays refused with the flag`);
  }
  assert.ok(checkBinding({ ...binding(), endpoint: LOOP, testLoopback: "true" }), "only the boolean true");
  // A test hub on another box: testHost adds that one exact https host and nothing else.
  const TH = "hub-test.example.test", TEP = `https://${TH}/n/example01/mcp`;
  assert.ok(checkBinding({ ...binding(), endpoint: TEP }), "without testHost it's refused");
  assert.equal(checkBinding({ ...binding(), endpoint: TEP, testHost: TH }), null);
  for (const endpoint of [`http://${TH}/mcp`, `https://${TH}:8443/mcp`, `https://x.${TH}/mcp`, `https://${TH}.evil.example/mcp`, `https://${TH}/api/queue`,
    "https://evil.example/mcp"]) {
    assert.ok(checkBinding({ ...binding(), endpoint, testHost: TH }), `${endpoint} stays refused with testHost`);
  }
  for (const bad of ["", "https://x.example", "x.example/", "*.example.test", "localhost", 7, ["a.example"]]) {
    assert.ok(checkBinding({ ...binding(), testHost: bad }), `testHost ${JSON.stringify(bad)} refused`);
  }
  assert.equal(checkBinding({ ...binding(), testHost: TH }), null, "a LIVE endpoint still works with testHost set");
  assert.ok(checkBinding({ ...binding(), keyFile: "studio.key" }));
  assert.ok(checkBinding({ ...binding(), seat: undefined }), "the own seat is required");
  assert.ok(checkBinding({ ...binding(), seat: `x@n-cus-bbbbbbbb02` }), "and on that network");
  assert.ok(checkBinding({ ...binding(), expectNetwork: "" }));
  assert.ok(checkBinding(null));
});

test("a refused binding answers 'not set up' and calls nothing", async () => {
  const hub = fakeHub({ tools: { rig_team: ok(TEAM) } }); const logs = [];
  const net = createNetwork({}, { binding: { ...binding(), endpoint: "https://evil.example/mcp" }, fetchImpl: hub.fetchImpl, log: (l) => logs.push(l) });
  assert.equal((await net.agents()).why, WHY.setup); assert.equal((await net.send("x", { text: "hi" })).why, WHY.setup);
  assert.equal(hub.calls.length, 0); assert.ok(logs.some((l) => l.includes("binding refused")));
});

test("the key file: 0600, this user's, one line; anything else is refused, and the key is never in an answer or a log", async () => {
  assert.equal(readKey(keyFile()), KEY);
  assert.equal(readKey(keyFile(0o640)), null, "group-readable");
  assert.equal(readKey(keyFile(0o604)), null, "world-readable");
  assert.equal(readKey(keyFile(0o600, `${KEY}\n${KEY}\n`)), null, "two lines");
  assert.equal(readKey(keyFile(0o600, "short")), null);
  assert.equal(readKey("/nonexistent/studio.key"), null);
  const f = keyFile(); const link = `${f}.link`; fs.symlinkSync(f, link); assert.equal(readKey(link), null, "a symlink");
  assert.equal(readKey(f, { uid: 999999 }), null, "another user's file");
  const logs = [], hub = fakeHub({ status: 401 });
  const net = createNetwork({}, { binding: binding(), fetchImpl: hub.fetchImpl, log: (l) => logs.push(l) });
  const all = JSON.stringify([await net.agents(), await net.requests("abc"), await net.send("abc", { text: "x" }), logs]);
  assert.ok(!all.includes(KEY) && !all.includes("s3cr3t"));
});

test("requests: only this participant's items with that agent, the answer read from the closed request, ids opaque", async () => {
  const items = [
    { qitemId: "qitem-1", sourceSession: ME, destinationSession: LEAD, state: "done", summary: "Ship the pricing copy", body: "Ship the pricing copy", tsCreated: "t1", tsUpdated: "t2", resolution: "Copy shipped on /pricing." },
    { qitemId: "qitem-2", sourceSession: LEAD, destinationSession: ME, state: "pending", body: "Can you review?\nmore", tsCreated: "t3" },
    { qitemId: "qitem-3", sourceSession: ME, destinationSession: TOMAS, state: "pending", summary: "not this agent" },
    { qitemId: "qitem-4", sourceSession: ME, destinationSession: LEAD, state: "done", summary: "no answer recorded", body: "No answer recorded" },
  ];
  const hub = fakeHub({ tools: { rig_team: ok(TEAM), rig_queue_list: (a) => (assert.deepEqual(a, { mine: true, all: true, limit: 100 }), ok(items)) } });
  const net = createNetwork({}, { binding: binding(), fetchImpl: hub.fetchImpl, log: () => {} });
  const lead = (await net.agents()).agents.find((a) => a.name === "lead");
  const r = await net.requests(lead.id);
  assert.deepEqual(r.requests.map((x) => [x.summary, x.direction, x.state, x.answer ?? null]), [
    ["Ship the pricing copy", "sent", "done", "Copy shipped on /pricing."],
    ["Can you review?", "received", "pending", null],
    ["no answer recorded", "sent", "done", null],
  ]);
  assert.equal(hub.calls.filter((c) => c.name === "rig_queue_show").length, 0, "full rows need no extra detail read for their answers; compact-body reads are tested separately");
  assert.ok(r.requests.every((x) => /^[A-Za-z0-9_-]{22}$/.test(x.id) && !x.id.startsWith("qitem")));
  assert.equal((await net.requests("not-an-agent-id")).why, WHY.unknownAgent);
  assert.equal((await net.requests("../../etc")).why, WHY.unknownAgent);
});

test("a hub notice (its stuck sweep) is the hub's, never 'You sent' or 'Sent to you', even when Core gives it the owner's own source", async () => {
  // A stalled-after-claim finding on the owner's own request took that request's SOURCE (Core
  // queue-stuck-sweep.js:1465), so Studio listed it as the owner's message. The control is the owner's real request: same source, same agent, no tags.
  const items = [
    { qitemId: "qitem-own", sourceSession: ME, destinationSession: LEAD, state: "in-progress", summary: "Research the zine", tsCreated: "2026-11-16T08:30:51Z", tags: ["project:x"] },
    { qitemId: "qitem-recovery-aa11", sourceSession: ME, destinationSession: LEAD, state: "pending", summary: "Stuck sweep: stalled-after-claim on qitem-own (5 min)",
      tsCreated: "2026-11-16T08:37:39Z", tags: ["stuck-sweep-finding", "stuck-sweep:stalled-after-claim:qitem-own", "recovery-for:qitem-own"] },
    { qitemId: "qitem-recovery-bb22", sourceSession: LEAD, destinationSession: ME, state: "pending", summary: "Stuck sweep: undelivered wake",
      tsCreated: "2026-11-16T08:38:00Z", tags: ["recovery-for:qitem-other"] },
  ];
  const hub = fakeHub({ tools: { rig_team: ok(TEAM), rig_queue_list: () => ok(items) } });
  const net = createNetwork({}, { binding: binding(), fetchImpl: hub.fetchImpl, log: () => {} });
  const lead = (await net.agents()).agents.find((a) => a.name === "lead");
  const r = await net.requests(lead.id);
  assert.deepEqual(r.requests.map((x) => [x.summary, x.direction]), [["Research the zine", "sent"]], "only the owner's real request; neither notice, either way");
  const s = await net.sent();
  assert.deepEqual(s.sent.map((x) => x.agentName), ["lead"], "Sent lists the real request once, not the hub's notice");
  assert.ok(!JSON.stringify([r, s]).includes("Stuck sweep"), "no notice text reaches the page");
});

test("send: one request with a fresh id; a lost answer retries ONCE with the SAME id; still lost reads unknown, never sent", async () => {
  const creates = [];
  const hub = fakeHub({ throwOn: new Set(["rig_queue_create"]), tools: { rig_team: ok(TEAM), rig_queue_create: (a) => (creates.push(a), ok({ ok: true, qitemId: a.qitemId })) } });
  const net = createNetwork({}, { binding: binding(), fetchImpl: hub.fetchImpl, log: () => {} });
  const lead = (await net.agents()).agents.find((a) => a.name === "lead");
  const r = await net.send(lead.id, { text: "Please draft the launch post\nwith two options", about: "NWX-0142" });
  assert.equal(r.ok, true); assert.match(r.id, /^[A-Za-z0-9_-]{22}$/);
  const attempts = hub.calls.filter((c) => c.name === "rig_queue_create");
  assert.equal(attempts.length, 2, "the first attempt was lost, then one retry");
  assert.equal(attempts[0].args.qitemId, attempts[1].args.qitemId, "the same id");
  assert.match(attempts[0].args.qitemId, /^qitem-\d{14}-[0-9a-f]{16}$/);
  assert.equal(creates[0].destination, LEAD); assert.equal(creates[0].summary, "Please draft the launch post");
  assert.equal(creates[0].body, "Please draft the launch post\nwith two options\n\nAbout: NWX-0142");
  const lost = createNetwork({}, { binding: binding(), log: () => {}, fetchImpl: async (u, init) => {
    const b = JSON.parse(init.body); if (b.params?.name === "rig_queue_create") throw new Error("reset");
    return fakeHub({ tools: { rig_team: ok(TEAM) } }).fetchImpl(u, init); } });
  const lead2 = (await lost.agents()).agents.find((a) => a.name === "lead");
  const u = await lost.send(lead2.id, { text: "hi" });
  assert.equal(u.unknown, true); assert.equal(u.ok, undefined);
});

test("send: the hub's refusals come back as refusals: fair use with its retry time, a removed grant, a bad destination", async () => {
  const fair = { content: [{ type: "text", text: "limit" }], isError: true, structuredContent: { ok: false, code: "fair_use_retry_later", message: "m", retryAfterSeconds: 90, outcome: "not_written" } };
  const net = (create, status) => createNetwork({}, { binding: binding(), log: () => {}, fetchImpl: fakeHub({ status, tools: { rig_team: ok(TEAM), rig_queue_create: create } }).fetchImpl });
  const n1 = net(fair); const id = (await n1.agents()).agents[0].id;
  const r1 = await n1.send(id, { text: "x" }); assert.equal(r1.ok, false); assert.match(r1.why, /fair-use limit.*90 seconds.*Nothing was sent/);
  const notFound = { content: [{ type: "text", text: "x" }], isError: true, structuredContent: { ok: false, code: "destination_not_found", message: "m" } };
  const n2 = net(notFound); const id2 = (await n2.agents()).agents[0].id;
  assert.match((await n2.send(id2, { text: "x" })).why, /didn't accept this request/);
  assert.equal((await net(ok({}), 401).send(id2, { text: "x" })).why, WHY.notAccepted);
  assert.equal((await n2.send(id2, { text: "   " })).ok, false);
});

test("the hub's own agentId is the member's id, as given; a member without one (or with a malformed one) keeps this Studio's opaque id", async () => {
  const HUB_ID = "Ab3xQ9zK2mN7pR4sT8vW1y";
  const team = { ...TEAM, seats: TEAM.seats.map((s) => (s.session === LEAD ? { ...s, agentId: HUB_ID } : s.session === TOMAS ? { ...s, agentId: "not the hub's-id" } : s)) };
  const hub = fakeHub({ tools: { rig_team: () => ok(team), rig_queue_list: ok([]) } });
  const net = createNetwork({}, { binding: binding(), fetchImpl: hub.fetchImpl, log: () => {} });
  const byAddress = new Map((await net.agents()).agents.map((a) => [a.address, a.id]));
  assert.equal(byAddress.get(LEAD), HUB_ID, "the hub's id, as given");
  assert.notEqual(byAddress.get(TOMAS), "not the hub's-id"); assert.match(byAddress.get(TOMAS), /^[A-Za-z0-9_-]{22}$/);
  assert.equal((await net.requests(HUB_ID)).why, undefined, "the hub's id resolves to its seat");
});

test("a hub id carries this participant's old browser-storage id, never a route alias or raw connection", async () => {
  for (const connection of ["con_draft_reader", null]) {
    let team = { ...TEAM, seats: [{ ...TEAM.seats.find((s) => s.session === LEAD), connection }] };
    const hub = fakeHub({ tools: { rig_team: () => ok(team), rig_queue_list: ok([]) } });
    const make = () => createNetwork({}, { binding: binding(), fetchImpl: hub.fetchImpl, log: () => {} });
    const prior = (await make().agents()).agents[0];
    assert.equal(prior.legacyId, undefined);
    team = { ...team, seats: [{ ...team.seats[0], agentId: "Ab3xQ9zK2mN7pR4sT8vW1y" }] };
    const n = make(), a = (await n.agents()).agents[0];
    assert.equal(a.legacyId, prior.id);
    assert.notEqual(a.id, a.legacyId);
    assert.equal((await n.requests(prior.id)).why, WHY.unknownAgent);
    assert.ok(!JSON.stringify(a).includes("con_draft_reader"));
  }
});

test("an id from an earlier list still resolves after the cache ages; one the hub no longer lists doesn't", async () => {
  let team = TEAM;
  const hub = fakeHub({ tools: { rig_team: () => ok(team), rig_queue_list: ok([]) } });
  const net = createNetwork({}, { binding: binding(), fetchImpl: hub.fetchImpl, log: () => {} });
  const ids = (await net.agents()).agents.map((a) => a.id);
  team = { ...TEAM, seats: TEAM.seats.filter((s) => s.session !== GONE) };
  const realNow = Date.now; Date.now = () => realNow() + 120_000;
  try {
    assert.deepEqual((await net.requests(ids[0])).requests, []);
    assert.equal((await net.requests(ids[2])).why, WHY.unknownAgent);
  } finally { Date.now = realNow; }
});

test("send: C's own unknown outcome is retried once with the same id; only a not_written refusal says nothing was sent", async () => {
  const unknown = { content: [{ type: "text", text: "timeout" }], isError: true, structuredContent: { ok: false, code: "daemon_timeout", message: "m", outcome: "unknown" } };
  let n = 0; const ids = [];
  const flaky = (a) => (ids.push(a.qitemId), n++ === 0 ? unknown : ok({ qitemId: a.qitemId, state: "pending" }));
  const net = (create) => createNetwork({}, { binding: binding(), log: () => {}, fetchImpl: fakeHub({ tools: { rig_team: ok(TEAM), rig_queue_create: create } }).fetchImpl });
  const n1 = net(flaky); const id1 = (await n1.agents()).agents[0].id;
  assert.equal((await n1.send(id1, { text: "x" })).ok, true); assert.equal(ids.length, 2); assert.equal(ids[0], ids[1], "the same id");
  const n2 = net(() => unknown); const id2 = (await n2.agents()).agents[0].id;
  assert.equal((await n2.send(id2, { text: "x" })).unknown, true, "still unknown after one retry");
  const doubt = { content: [{ type: "text", text: "limit" }], isError: true, structuredContent: { ok: false, code: "fair_use_retry_later", message: "m", retryAfterSeconds: 60, outcome: "not_written", earlierAttempt: "unknown" } };
  const n3 = net(() => doubt); const id3 = (await n3.agents()).agents[0].id;
  const r3 = await n3.send(id3, { text: "x" }); assert.equal(r3.unknown, true, "an earlier attempt in doubt is never 'nothing sent'");
  const notFound = { content: [{ type: "text", text: "x" }], isError: true, structuredContent: { ok: false, code: "destination_not_found", message: "m" } };
  const n4 = net(() => notFound); const id4 = (await n4.agents()).agents[0].id;
  const r4 = await n4.send(id4, { text: "x" }); assert.equal(r4.ok, false); assert.doesNotMatch(r4.why, /Nothing was sent/);
  const empty = net(() => ok({})); const id5 = (await empty.agents()).agents[0].id;
  assert.equal((await empty.send(id5, { text: "x" })).unknown, true, "a 200 that doesn't name this id isn't proof it was written");
  const other = net((a) => ok({ qitemId: "qitem-someone-else" })); const id6 = (await other.agents()).agents[0].id;
  assert.equal((await other.send(id6, { text: "x" })).unknown, true);
});

test("one deadline per method: a slow hub can't hold a call past its budget", async () => {
  const slow = (u, init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))));
  const net = createNetwork({}, { binding: binding(), fetchImpl: slow, timeoutMs: 10_000, budgetMs: 50, log: () => {} });
  const t0 = Date.now(); const r = await net.agents();
  assert.equal(r.why, WHY.unreachable); assert.ok(Date.now() - t0 < 2_000, `took ${Date.now() - t0} ms`);
});

test("a request longer than the module's own cap is refused before anything is sent", async () => {
  const hub = fakeHub({ tools: { rig_team: ok(TEAM) } });
  const net = createNetwork({}, { binding: binding(), fetchImpl: hub.fetchImpl, log: () => {} });
  const id = (await net.agents()).agents[0].id; const before = hub.calls.length;
  const r = await net.send(id, { text: "x".repeat(4001) });
  assert.equal(r.ok, false); assert.match(r.why, /under 4000 characters/); assert.equal(hub.calls.length, before);
});

test("send to a network whose address no longer answers (404) says so, never 'unreachable' or 'unknown'", async () => {
  let gone = false;
  const hub = fakeHub({ status: () => (gone ? 404 : 200), tools: { rig_team: ok(TEAM), rig_queue_create: ok({}) } });
  const net = createNetwork({}, { binding: binding(), fetchImpl: hub.fetchImpl, log: () => {} });
  const id = (await net.agents()).agents[0].id; gone = true;
  assert.deepEqual(await net.send(id, { text: "x" }), { ok: false, why: WHY.gone });
});

test("another person's Studio (the executor's fixed caveat) is not an agent: left out of the list and can't be sent to", async () => {
  const OTHER = `cus-aaaaaaaa01-invited-lee-studio@${RIG}`;
  const team = { ...TEAM, seats: [...TEAM.seats, { session: OTHER, logicalId: "workshop.caller-9", runtime: "terminal", kind: "agent", sessionStatus: "running",
    activity: {}, label: "studio (Lee's Studio)", caveat: STUDIO_CAVEAT }] };
  const net = createNetwork({}, { binding: binding(), log: () => {}, fetchImpl: fakeHub({ tools: { rig_team: ok(team), rig_queue_create: (a) => ok({ qitemId: a.qitemId }) } }).fetchImpl });
  const r = await net.agents();
  assert.ok(!r.agents.some((a) => a.name.includes("Studio")), "not listed");
  assert.equal(r.agents.length, 3);
  const { createHmac } = await import("node:crypto");
  const forged = createHmac("sha256", KEY).update(`openrig studio network seat v1:${OTHER}`).digest("base64url").slice(0, 22);
  assert.equal((await net.send(forged, { text: "x" })).why, WHY.unknownAgent, "its id doesn't resolve for a send");
});


test("request answers: a complete long reply keeps paragraphs and its original send time through later work", async () => {
  const answer = "# Review\n\n" + "A bounded source check.\n".repeat(300) + "\nFINAL CHECK";
  const row = { qitemId: "qitem-long-answer", sourceSession: ME, destinationSession: LEAD,
    state: "pending", body: "The original message", tsCreated: "2026-11-15T19:26:53.000Z", tsUpdated: "2026-11-15T19:30:00.000Z", resolution: answer };
  const hub = fakeHub({ tools: { rig_team: ok(TEAM), rig_queue_list: () => ok([row]) } });
  const net = createNetwork({}, { binding: binding(), fetchImpl: hub.fetchImpl, log: () => {} });
  const id = (await net.agents()).agents[0].id;
  const first = (await net.requests(id)).requests[0];
  assert.equal(first.answer, answer, "the reply must include the end beyond 4,000 characters");
  assert.equal(first.answerLength, answer.length); assert.equal(first.answerTruncated, false);
  assert.equal(first.at, row.tsCreated);
  row.state = "done"; row.tsUpdated = "2026-11-15T19:50:46.117Z";
  const done = (await net.requests(id)).requests[0];
  assert.equal(done.at, first.at, "a claim, block or close does not move You sent");
  assert.equal(done.state, "done"); assert.equal(done.answer, answer);
  delete row.tsCreated;
  assert.equal((await net.requests(id)).requests[0].at, null, "missing creation does not borrow last update");
  assert.equal(hub.calls.filter((c) => c.name === "rig_queue_show").length, 0);
});

test("request answers: explicit per-answer and whole-list bounds, including a zero remainder and Unicode boundary", async () => {
  const answer = "a".repeat(65_535) + "😀" + "z".repeat(500);
  const items = Array.from({ length: 101 }, (_, i) => ({ qitemId: `qitem-overflow-${i}`, sourceSession: ME,
    destinationSession: LEAD, state: "done", body: "The original message", resolution: answer }));
  const hub = fakeHub({ tools: { rig_team: ok(TEAM), rig_queue_list: ok(items) } });
  const net = createNetwork({}, { binding: binding(), fetchImpl: hub.fetchImpl, log: () => {} });
  const r = await net.requests((await net.agents()).agents[0].id);
  assert.equal(r.requests.length, 100, "every paired exchange stays (≤100); only the detail reads are bounded"); assert.equal(r.bounded, true);
  assert.ok(r.requests.every((q) => typeof q.text === "string"), "full rows carry their own body: no read needed, none marked not loaded");
  assert.equal(r.requests[0].answer.length, 65_535, "no partial surrogate pair");
  assert.equal(r.requests.reduce((n, q) => n + q.answer.length, 0), 262_144);
  for (const q of r.requests) {
    assert.ok(q.answer.length <= 65_536);
    assert.equal(q.answerLength, answer.length); assert.equal(q.answerTruncated, true);
    assert.ok(!/[\ud800-\udbff]$/.test(q.answer));
  }
  assert.equal(r.requests[5].answer, "", "an exhausted budget is still an explicit shortened answer");
});

test("request answers: unrelated participants and agents stay outside the selected pair", async () => {
  const rows = [
    { qitemId: "qitem-outgoing", sourceSession: ME, destinationSession: LEAD },
    { qitemId: "qitem-incoming", sourceSession: LEAD, destinationSession: ME },
    { qitemId: "qitem-other-caller", sourceSession: TOMAS, destinationSession: LEAD, resolution: "private" },
    { qitemId: "qitem-other-recipient", sourceSession: LEAD, destinationSession: TOMAS, resolution: "private" },
    { qitemId: "qitem-other-agent", sourceSession: ME, destinationSession: TOMAS, resolution: "private" },
  ];
  const hub = fakeHub({ tools: { rig_team: ok(TEAM), rig_queue_list: ok(rows) } });
  const net = createNetwork({}, { binding: binding(), fetchImpl: hub.fetchImpl, log: () => {} });
  const r = await net.requests((await net.agents()).agents[0].id);
  assert.deepEqual(r.requests.map(q => q.direction), ["sent", "received"]);
  assert.ok(!JSON.stringify(r).includes("private"));
  const send = await net.send((await net.agents()).agents[0].id, { text: "x".repeat(4001) });
  assert.equal(send.ok, false, "the independent outgoing 4000-character limit stays");
  assert.equal(hub.calls.filter(c => c.name === "rig_queue_create").length, 0);
});

// The real hub lists compact rows. Full message text comes only from a bounded, paired detail read.
test('message text: compact paired rows hydrate only selected items and preserve paragraphs', async () => {
  const row={qitemId:'qitem-compact-message',sourceSession:ME,destinationSession:LEAD,state:'pending',tsCreated:'2026-11-15T01:00:00Z',fieldsElided:['body']};
  const foreign={...row,qitemId:'qitem-foreign-message',sourceSession:TOMAS};
  const full={...row,body:'First paragraph\n\nSENT FINAL PARAGRAPH',summary:'Short title',evidenceRef:'/private/unrelated',humanDetail:'NOT FOR THE PAGE'};
  const hub=fakeHub({tools:{rig_team:ok(TEAM),rig_queue_list:ok([row,foreign]),rig_queue_show:({qitemId})=>{assert.equal(qitemId,row.qitemId);return ok({item:full,transitions:[]});}}});
  const net=createNetwork({}, {binding:binding(),fetchImpl:hub.fetchImpl,log:()=>{}}),id=(await net.agents()).agents.find(a=>a.name==='lead').id;
  const r=await net.requests(id);assert.equal(r.requests.length,1);assert.equal(r.requests[0].text,full.body);assert.equal(r.requests[0].summary,'Short title');assert.equal(r.requests[0].textLength,full.body.length);assert.equal(r.requests[0].textTruncated,false);
  assert.equal(hub.calls.filter(c=>c.name==='rig_queue_show').length,1);assert(!JSON.stringify(r).includes('NOT FOR THE PAGE'));assert(!JSON.stringify(r).includes('/private/unrelated'));
});

test('message text: at most12 selected details,4 at a time, and a bounded version cache avoids polling fanout', async () => {
  let active=0,max=0,shows=0;
  const rows=Array.from({length:20},(_,i)=>({qitemId:'qitem-bounded-'+i,sourceSession:ME,destinationSession:LEAD,state:'pending',tsCreated:new Date(1763160000000+i*1000).toISOString(),tsUpdated:new Date(1763160000000+i*1000).toISOString(),fieldsElided:['body']}));
  const hub=fakeHub({tools:{rig_team:ok(TEAM),rig_queue_list:()=>ok(rows),rig_queue_show:async({qitemId})=>{shows++;active++;max=Math.max(max,active);await new Promise(r=>setTimeout(r,5));active--;return ok({item:{...rows.find(q=>q.qitemId===qitemId),body:'Full '+qitemId}});}}});
  const net=createNetwork({}, {binding:binding(),fetchImpl:hub.fetchImpl,log:()=>{}}),id=(await net.agents()).agents.find(a=>a.name==='lead').id;
  const first=await net.requests(id);assert.equal(first.requests.length,20,'the whole history stays');assert.equal(first.requests.filter(q=>q.textNotLoaded).length,8,'older, never-attempted rows say not loaded');assert.equal(first.requests.filter(q=>q.textUnavailable).length,0);assert.equal(first.bounded,undefined,'all 20 came back: not bounded, though only 12 were read');assert.equal(shows,12);assert(max<=4 && max>1);assert.equal(hub.calls.filter(c=>c.name==='rig_queue_show'&&Number(c.args.qitemId.split('-').at(-1))<8).length,0);
  await net.requests(id);assert.equal(shows,12,'same item versions use cached text');rows[19].tsUpdated='2026-11-16T01:05:00Z';await net.requests(id);assert.equal(shows,13,'a changed version is read again');
});

test('bounded means the hub list was cut: 99 rows are the whole history, 100 may not be', async () => {
  for (const [n, bounded] of [[99, undefined], [100, true]]) {
    const rows=Array.from({length:n},(_,i)=>({qitemId:'qitem-page-'+i,sourceSession:ME,destinationSession:LEAD,state:'pending',tsCreated:new Date(1763160000000+i*1000).toISOString(),tsUpdated:new Date(1763160000000+i*1000).toISOString(),fieldsElided:['body']}));
    const hub=fakeHub({tools:{rig_team:ok(TEAM),rig_queue_list:()=>ok(rows),rig_queue_show:async({qitemId})=>ok({item:{...rows.find(q=>q.qitemId===qitemId),body:'Full '+qitemId}})}});
    const net=createNetwork({}, {binding:binding(),fetchImpl:hub.fetchImpl,log:()=>{}}),id=(await net.agents()).agents.find(a=>a.name==='lead').id;
    const r=await net.requests(id);assert.equal(r.requests.length,n);assert.equal(r.bounded,bounded,n+' rows');assert.equal(r.requests.filter(q=>q.textNotLoaded).length,n-12);
  }
});

test("sent() (Work's 'Sent to network agents'): newest sent first, names and ids from the roster, no bodies or reads", async () => {
  const FORMER = `cus-aaaaaaaa01-former@${RIG}@${AT}`, STUDIO = `cus-aaaaaaaa01-studio-ana@${RIG}`, OWN = `cus-aaaaaaaa01-own-lead@${RIG}@${AT}`;
  const team = { ...TEAM, seats: [...TEAM.seats, { session: STUDIO, caveat: STUDIO_CAVEAT }, { session: OWN, label: "own lead" }] };
  const row = (id, dest, created, extra = {}) => ({ qitemId: 'qitem-sent-' + id, sourceSession: ME, destinationSession: dest, state: 'pending',
    tsCreated: created, tsUpdated: created, fieldsElided: ['body', 'summary'], ...extra });
  const rows = [
    row('lead-old', LEAD, '2026-11-16T01:00:00Z'),
    row('tomas-new', TOMAS, '2026-11-16T02:00:00Z', { state: 'done', resolution: 'Here is the answer.', claimedAt: '2026-11-16T02:01:00Z', summary: 'Ask Tomas', fieldsElided: ['body'] }),
    row('former', FORMER, '2026-11-16T01:30:00Z'),
    { ...row('received', ME, '2026-11-16T02:30:00Z'), sourceSession: LEAD },
    row('own', OWN, '2026-11-16T02:10:00Z'), row('studio', STUDIO, '2026-11-16T02:20:00Z'),
    row('other-net', 'someone@n-cus-bbbbbbbb02', '2026-11-16T02:40:00Z'), row('self', ME, '2026-11-16T02:50:00Z'),
  ];
  // The newest rows without a list summary are read; the lead's answers, the former recipient's read is refused.
  const show = async ({ qitemId }) => qitemId === 'qitem-sent-former' ? { content: [{ type: 'text', text: '{}' }], isError: true, structuredContent: { ok: false, code: 'out_of_scope', message: 'no' } }
    : ok({ item: { ...rows.find((q) => q.qitemId === qitemId), body: 'First line of the request\nthe rest stays on the hub', summary: undefined } });
  const hub = fakeHub({ tools: { rig_team: ok(team), rig_queue_list: () => ok(rows), rig_queue_show: show } });
  const net = createNetwork({}, { binding: binding(), fetchImpl: hub.fetchImpl, log: () => {}, ownSeats: () => [OWN] });
  const ids = Object.fromEntries((await net.agents()).agents.map((a) => [a.name, a.id]));
  const r = await net.sent();
  assert.equal(r.why, undefined); assert.equal(r.bounded, undefined);
  assert.deepEqual(r.sent.map((q) => q.agentName), ['tomas-claude (Tomas\'s assistant, invited)', 'former', 'lead'], 'newest sent first; only what I sent to agents on this network');
  const [tomas, former, lead] = r.sent;
  assert.equal(tomas.agentId, ids['tomas-claude (Tomas\'s assistant, invited)'], 'the same opaque id agents() gives, so Work links to the conversation');
  assert.equal(lead.agentId, ids.lead); assert.equal(tomas.agentApp, null); assert.equal(lead.agentApp, null);
  assert.equal(former.agentId, null, 'a recipient no longer listed keeps its row'); assert.equal(former.agentApp, null);
  assert.equal(tomas.summary, 'Ask Tomas', "the list's own summary, with no read"); assert.equal(lead.summary, 'First line of the request', 'read: the first line');
  assert.equal(lead.textNotLoaded, undefined); assert.equal(former.summary, null); assert.equal(former.textUnavailable, true, 'a refused read is unavailable, not guessed');
  assert.equal(tomas.state, 'done'); assert.equal(tomas.at, '2026-11-16T02:00:00Z'); assert.equal(tomas.claimedAt, '2026-11-16T02:01:00Z');
  assert.equal(tomas.answer, 'Here is the answer.'); assert.equal(tomas.answerTruncated, false); assert.equal(lead.answer, undefined);
  assert.ok(r.sent.every((q) => q.text === undefined && q.body === undefined), 'no bodies');
  assert.equal(lead.agentAddress, LEAD, "a listed recipient's address, for the name's tooltip"); assert.equal(former.agentAddress, undefined);
  assert.ok(!JSON.stringify(r).includes('qitem-sent-'), 'no item ids reach the page');
  assert.ok(!JSON.stringify(r).includes('the rest stays on the hub'), 'only a summary line, never the body');
  assert.deepEqual(hub.calls.filter((c) => c.name === 'rig_queue_show').map((c) => c.args.qitemId).sort(), ['qitem-sent-former', 'qitem-sent-lead-old'],
    'only my sent rows lacking a summary are read: not received, own, Studio or other-network items');
  let shows = 0, active = 0, max = 0;
  const pageRows = Array.from({ length: 100 }, (_, i) => row('page-' + i, LEAD, new Date(1763260000000 + i * 1000).toISOString()));
  const full = createNetwork({}, { binding: binding(), fetchImpl: fakeHub({ tools: { rig_team: ok(team), rig_queue_list: () => ok(pageRows),
    rig_queue_show: async ({ qitemId }) => { shows++; active++; max = Math.max(max, active); await new Promise((res) => setTimeout(res, 5)); active--;
      const q = pageRows.find((x) => x.qitemId === qitemId); return ok({ item: { ...q, body: 'Message ' + qitemId.split('-').at(-1) } }); } } }).fetchImpl, log: () => {} });
  const page = await full.sent(); assert.equal(page.bounded, true, 'a full page of 100 may have more'); assert.equal(page.sent.length, 100);
  assert.ok(Date.parse(page.sent[0].at) > Date.parse(page.sent[99].at));
  assert.equal(shows, 12, 'only the 12 newest are read'); assert.ok(max <= 4 && max > 1, 'at most 4 at a time');
  assert.equal(page.sent[0].summary, 'Message 99'); assert.ok(page.sent.slice(0, 12).every((q) => q.summary && !q.textNotLoaded));
  assert.ok(page.sent.slice(12).every((q) => q.summary === null && q.textNotLoaded === true && !q.textUnavailable), 'older rows: not loaded, never attempted');
  await full.sent(); assert.equal(shows, 12, 'the shared cache answers an unchanged version');
  const mismatch = createNetwork({}, { binding: binding(), fetchImpl: fakeHub({ tools: { rig_team: ok(team), rig_queue_list: () => ok([row('m', LEAD, '2026-11-16T01:00:00Z')]),
    rig_queue_show: async () => ok({ item: { ...row('m', TOMAS, '2026-11-16T01:00:00Z'), body: 'Someone else\'s text' } }) } }).fetchImpl, log: () => {} });
  const mm = await mismatch.sent(); assert.equal(mm.sent[0].summary, null); assert.equal(mm.sent[0].textUnavailable, true, 'a detail naming another session is unreadable');
  const down = createNetwork({}, { binding: binding(), fetchImpl: fakeHub({ tools: { rig_team: ok(team) }, throwOn: new Set(['rig_queue_list']) }).fetchImpl, log: () => {} });
  const d = await down.sent(); assert.deepEqual(d.sent, []); assert.ok(Object.values(WHY).includes(d.why), "a failed read uses the module's own words");
});

test('a row the deadline skipped says not loaded; only a read that was tried and failed says unavailable', async () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({ qitemId: 'qitem-late-' + i, sourceSession: ME, destinationSession: LEAD, state: 'pending',
    tsCreated: new Date(1763160000000 + i * 1000).toISOString(), tsUpdated: new Date(1763160000000 + i * 1000).toISOString(), fieldsElided: ['body', 'summary'] }));
  let shows = 0;
  const slow = async () => { shows++; await new Promise((res) => setTimeout(res, 600)); return ok({ item: {} }); };
  for (const method of ['requests', 'sent']) {
    shows = 0;
    const hub = fakeHub({ tools: { rig_team: ok(TEAM), rig_queue_list: () => ok(rows), rig_queue_show: slow } });
    const net = createNetwork({}, { binding: binding(), fetchImpl: hub.fetchImpl, log: () => {}, budgetMs: 300 });
    const id = (await net.agents()).agents.find((a) => a.name === 'lead').id;
    const out = method === 'sent' ? (await net.sent()).sent : (await net.requests(id)).requests;
    assert.equal(out.length, 20, method);
    assert.equal(shows, 4, method + ': one batch of 4 started before the deadline');
    assert.equal(out.filter((q) => q.textUnavailable).length, 4, method + ': the 4 tried and timed out are unavailable');
    assert.equal(out.filter((q) => q.textNotLoaded).length, 16, method + ': the 8 the deadline skipped and the 8 older are not loaded');
  }
});

test('summaryTruncated: set only when a summary was really cut, never splitting a surrogate pair', async () => {
  const long = 'Please check the one printer queue '.repeat(10).trim(), exact = 'x'.repeat(200), emoji = 'a'.repeat(199) + '😀' + 'tail';
  const at = (i) => new Date(1763160000000 + i * 1000).toISOString();
  const rows = [
    { qitemId: 'qitem-sum-long', sourceSession: ME, destinationSession: LEAD, state: 'pending', tsCreated: at(4), tsUpdated: at(4), summary: long, fieldsElided: ['body'] },
    { qitemId: 'qitem-sum-exact', sourceSession: ME, destinationSession: LEAD, state: 'pending', tsCreated: at(3), tsUpdated: at(3), summary: exact, fieldsElided: ['body'] },
    { qitemId: 'qitem-sum-emoji', sourceSession: ME, destinationSession: LEAD, state: 'pending', tsCreated: at(2), tsUpdated: at(2), summary: emoji, fieldsElided: ['body'] },
    { qitemId: 'qitem-sum-read', sourceSession: ME, destinationSession: LEAD, state: 'pending', tsCreated: at(1), tsUpdated: at(1), fieldsElided: ['body', 'summary'] },
  ];
  // Each detail carries its own row's summary; only the row with none in the list relies on the read for its (long) summary.
  const show = async ({ qitemId }) => { const q = rows.find((x) => x.qitemId === qitemId); return ok({ item: { ...q, summary: q.summary ?? long, body: 'Body' } }); };
  for (const method of ['sent', 'requests']) {
    const hub = fakeHub({ tools: { rig_team: ok(TEAM), rig_queue_list: () => ok(rows), rig_queue_show: show } });
    const net = createNetwork({}, { binding: binding(), fetchImpl: hub.fetchImpl, log: () => {} });
    const id = (await net.agents()).agents.find((a) => a.name === 'lead').id;
    const out = method === 'sent' ? (await net.sent()).sent : (await net.requests(id)).requests;
    const [l, x, e, r] = out;
    assert.equal(l.summary, long.slice(0, 200), method); assert.equal(l.summaryTruncated, true, method + ': a cut says so');
    assert.equal(x.summary, exact, method); assert.equal(x.summaryTruncated, undefined, method + ': exactly 200 is not cut');
    assert.equal(e.summary, 'a'.repeat(199), method + ': no half surrogate pair'); assert.equal(e.summaryTruncated, true, method);
    assert.equal(r.summary, long.slice(0, 200), method + ': a detail read'); assert.equal(r.summaryTruncated, true, method + ': a long detail summary is known to be cut');
    const again = method === 'sent' ? (await net.sent()).sent : (await net.requests(id)).requests;
    assert.equal(again[3].summaryTruncated, true, method + ': still known after a cache hit');
  }
});

test('message text: detail mismatch or grant refusal is unreadable and never retried or leaked', async () => {
  for(const bad of ['id','sender','recipient','refused']){
    const row={qitemId:'qitem-scope-message',sourceSession:ME,destinationSession:LEAD,state:'pending',fieldsElided:['body']};
    const item={...row,body:'FOREIGN SECRET',...(bad==='id'?{qitemId:'qitem-other-message'}:bad==='sender'?{sourceSession:TOMAS}:bad==='recipient'?{destinationSession:GONE}:{})};
    const hub=fakeHub({tools:{rig_team:ok(TEAM),rig_queue_list:ok([row]),rig_queue_show:bad==='refused'?{isError:true,structuredContent:{code:'out_of_scope'}}:ok({item})}});
    const net=createNetwork({}, {binding:binding(),fetchImpl:hub.fetchImpl,log:()=>{}}),id=(await net.agents()).agents.find(a=>a.name==='lead').id;
    const r=await net.requests(id);assert.equal(r.requests[0].textUnavailable,true,bad);assert(!JSON.stringify(r).includes('FOREIGN SECRET'));assert.equal(hub.calls.filter(c=>c.name==='rig_queue_show').length,1);
  }
});

test('message text: read caps are explicit, paragraph-safe and separate from the outgoing4000 limit', async () => {
  const rows=Array.from({length:5},(_,i)=>({qitemId:'qitem-long-message-'+i,sourceSession:ME,destinationSession:LEAD,state:'done',body:'x'.repeat(70000)}));
  const hub=fakeHub({tools:{rig_team:ok(TEAM),rig_queue_list:ok(rows)}}),net=createNetwork({}, {binding:binding(),fetchImpl:hub.fetchImpl,log:()=>{}}),id=(await net.agents()).agents.find(a=>a.name==='lead').id;
  const r=await net.requests(id);assert.deepEqual(r.requests.map(q=>q.text.length),[65536,65536,65536,65536,0]);assert(r.requests.every(q=>q.textLength===70000&&q.textTruncated));assert.equal(hub.calls.filter(c=>c.name==='rig_queue_show').length,0);
  const sent=await net.send(id,{text:'x'.repeat(4001)});assert.equal(sent.ok,false);assert.equal(hub.calls.filter(c=>c.name==='rig_queue_create').length,0);
});

test("hosted members: a lead bound from another host is listed and reachable like a seat, with its recorded app", async () => {
  const BOUND = `cus-aaaaaaaa01-bound-lead@${RIG}@${AT}`, OWNH = `cus-aaaaaaaa01-own-hosted@${RIG}@${AT}`, STUDIOH = `cus-aaaaaaaa01-studio-ben@${RIG}@${AT}`;
  const hosted = (session, extra = {}) => ({ session, roster: "network", capabilities: [], useWhen: null, caveat: null, pane: null, activity: "unknown", ...extra });
  const team = { ...TEAM, hostedMembers: [
    hosted(BOUND, { label: "Ana's lead", participant: { app: "claude-code", kind: "persistent" }, presence: { lastCallAt: "2026-11-20T06:00:00.000Z", checkIn: { lastCheckInAt: "2026-11-20T06:01:00.000Z" } } }),
    hosted(LEAD, { label: "a second entry for the lead", participant: { app: "codex" } }),   // also a seat: listed once, as the seat
    hosted(OWNH, { label: "my own lead", participant: { app: "codex" } }),                   // this workspace's own: folded out
    hosted(STUDIOH, { caveat: STUDIO_CAVEAT, participant: { app: "studio" } }),              // a person's Studio: not an agent
    hosted("someone@n-cus-bbbbbbbb02", { label: "elsewhere" }),
    hosted(`cus-aaaaaaaa01-odd@${RIG}@${AT}`, { label: "odd app", participant: { app: "Not A Token!" } }),
  ] };
  const creates = [];
  const rows = [{ qitemId: "qitem-to-bound", sourceSession: ME, destinationSession: BOUND, state: "pending", tsCreated: "2026-11-20T06:05:00Z", tsUpdated: "2026-11-20T06:05:00Z", summary: "Ask Ana's lead", body: "Hello" }];
  const hub = fakeHub({ tools: { rig_team: ok(team), rig_queue_list: () => ok(rows), rig_queue_create: (a) => (creates.push(a), ok({ ok: true, qitemId: a.qitemId })) } });
  const net = createNetwork({}, { binding: binding(), fetchImpl: hub.fetchImpl, log: () => {}, ownSeats: () => [OWNH] });
  const r = await net.agents();
  assert.equal(r.why, undefined);
  assert.deepEqual(r.agents.map((a) => [a.name, a.app]), [
    ["lead", null], ["tomas-claude (Tomas's assistant, invited)", null], ["gone", null],
    ["Ana's lead", "claude-code"], ["odd app", null],
  ], "seats first, then hosted members; a seat isn't repeated; own, Studio and other-network members are left out; an app that isn't a token is null");
  const bound = r.agents.find((a) => a.name === "Ana's lead");
  assert.match(bound.id, /^[A-Za-z0-9_-]{22}$/); assert.equal(bound.address, BOUND, "its address, to show");
  assert.equal(bound.checkedInAt, "2026-11-20T06:01:00.000Z"); assert.equal(bound.lastCallAt, "2026-11-20T06:00:00.000Z");
  assert.equal(bound.kind, undefined, "kind isn't a module field");
  assert.deepEqual(r.ownNames, { [OWNH]: "my own lead" }, "an own hosted member's listed name, for About");
  const conv = await net.requests(bound.id);
  assert.equal(conv.why, undefined); assert.deepEqual(conv.requests.map((q) => [q.direction, q.summary]), [["sent", "Ask Ana's lead"]]);
  const sent = await net.send(bound.id, { text: "One more thing" });
  assert.equal(sent.ok, true); assert.equal(creates.at(-1).destination, BOUND, "a send reaches the hosted member");
  const studioId = (await createNetwork({}, { binding: binding(), fetchImpl: fakeHub({ tools: { rig_team: ok({ ...TEAM, seats: [...TEAM.seats, { session: STUDIOH }] }) } }).fetchImpl, log: () => {} }).agents())
    .agents.find((a) => a.name === "studio-ben").id;
  assert.equal((await net.send(studioId, { text: "hi" })).ok, false, "a hosted Studio's id doesn't resolve for a send");
  const s = await net.sent();
  assert.deepEqual(s.sent.map((q) => [q.agentName, q.agentId === bound.id, q.agentApp]), [["Ana's lead", true, "claude-code"]], "Work names it, links it and shows its app");
  const old = await createNetwork({}, { binding: binding(), fetchImpl: fakeHub({ tools: { rig_team: ok(TEAM) } }).fetchImpl, log: () => {} }).agents();
  assert.equal(old.agents.length, 3, "a hub before 0.7.19 (no hostedMembers) lists its seats as before");
});

test("an unlabelled member is named without its session or account id, and an unread roster says the list may be incomplete", async () => {
  const BOUND = `cus-aaaaaaaa01-bound-lead@${RIG}@${AT}`, ODD = `cus-aaaaaaaa01-cus-zzz@${RIG}@${AT}`, BARE = `cus-aaaaaaaa01-@${RIG}@${AT}`;
  const hosted = (session, extra = {}) => ({ session, roster: "network", capabilities: [], useWhen: null, caveat: null, pane: null, activity: "unknown", ...extra });
  const team = { ...TEAM, hostedMembers: [hosted(BOUND), hosted(ODD, { label_problem: "label isn't plain text" }), hosted(BARE)], hostedMembersNote: "Some rosters couldn't be read, so hosted members may be missing." };
  const rows = [{ qitemId: "qitem-x-1", sourceSession: ME, destinationSession: BOUND, state: "pending", tsCreated: "2026-11-20T06:05:00Z", tsUpdated: "2026-11-20T06:05:00Z", summary: "s" },
    { qitemId: "qitem-x-2", sourceSession: ME, destinationSession: `cus-aaaaaaaa01-departed@${RIG}@${AT}`, state: "pending", tsCreated: "2026-11-20T06:04:00Z", tsUpdated: "2026-11-20T06:04:00Z", summary: "t" }];
  const net = createNetwork({}, { binding: binding(), fetchImpl: fakeHub({ tools: { rig_team: ok(team), rig_queue_list: () => ok(rows) } }).fetchImpl, log: () => {} });
  const r = await net.agents();
  assert.deepEqual(r.agents.slice(-3).map((a) => a.name), ["bound-lead", "Unnamed agent", "Unnamed agent"], "the account prefix comes off; anything still carrying an id is neutral");
  assert.equal(r.membersIncomplete, true, "Core's hostedMembersNote: the list may be missing members");
  const s2 = await net.sent();
  assert.deepEqual(s2.sent.map((q) => q.agentName), ["bound-lead", "departed"]);
  for (const out of [r.agents, s2.sent]) assert.ok(!/cus-|cus_|@/.test(JSON.stringify(out.map((x) => x.name ?? x.agentName))), "no session or account id in a name");
  const plain = await createNetwork({}, { binding: binding(), fetchImpl: fakeHub({ tools: { rig_team: ok(TEAM) } }).fetchImpl, log: () => {} }).agents();
  assert.equal(plain.membersIncomplete, undefined, "no note: not flagged");
});

test("nameFor: a hub seat's listed name for Work's titles, after a read; nothing before one, and never an address", async () => {
  const hub = fakeHub({ tools: { rig_team: ok(TEAM) } });
  const net = createNetwork({}, { binding: binding(), fetchImpl: hub.fetchImpl, log: () => {} });
  assert.equal(net.nameFor(TOMAS), null, "no read yet: unknown, so the page says 'From the network'");
  await net.agents();
  assert.equal(net.nameFor(TOMAS), "tomas-claude (Tomas's assistant, invited)");
  assert.equal(net.nameFor(GONE), "gone", "no label: the seat minus its account prefix, as the list shows it");
  assert.equal(net.nameFor(`cus-aaaaaaaa01-never-listed@${RIG}@${AT}`), null);
  assert.equal(net.nameFor("someone@n-cus-bbbbbbbb02"), null, "another network's seat isn't named");
  assert.equal(net.nameFor("not an address"), null);
});

// The hub's compact displayText is the LAST summary candidate in requests() and sent(), so an
// older row that isn't read (body elided, summary null) isn't blank. It costs no extra show call, and a hub without it changes nothing.
test('compact display: requests() shows an older unread row by the hub displayText, and still reads only the newest 12', async () => {
  let shows=0;
  const rows=Array.from({length:20},(_,i)=>({qitemId:'qitem-disp-'+i,sourceSession:ME,destinationSession:LEAD,state:'pending',summary:null,
    displayText:'Ask '+i+' about the deploy',tsCreated:new Date(1763160000000+i*1000).toISOString(),tsUpdated:new Date(1763160000000+i*1000).toISOString(),fieldsElided:['body']}));
  const hub=fakeHub({tools:{rig_team:ok(TEAM),rig_queue_list:()=>ok(rows),rig_queue_show:async({qitemId})=>{shows++;return ok({item:{...rows.find(q=>q.qitemId===qitemId),body:'Full '+qitemId}});}}});
  const net=createNetwork({}, {binding:binding(),fetchImpl:hub.fetchImpl,log:()=>{}}),id=(await net.agents()).agents.find(a=>a.name==='lead').id;
  const r=await net.requests(id), older=r.requests.filter(q=>q.textNotLoaded);
  assert.equal(older.length,8); assert.equal(shows,12,'DETAILS_MAX unchanged');
  for (const q of older) assert.match(q.summary,/^Ask \d+ about the deploy$/,'an older row is never blank');
  assert.ok(r.requests.filter(q=>!q.textNotLoaded).every(q=>/^Full qitem-disp-\d+$/.test(q.summary)),'a read row keeps its own text first');
  const bare=rows.map(({displayText,...q})=>q), hub2=fakeHub({tools:{rig_team:ok(TEAM),rig_queue_list:()=>ok(bare),rig_queue_show:async({qitemId})=>ok({item:{...bare.find(q=>q.qitemId===qitemId),body:'Full '+qitemId}})}});
  const net2=createNetwork({}, {binding:binding(),fetchImpl:hub2.fetchImpl,log:()=>{}}),id2=(await net2.agents()).agents.find(a=>a.name==='lead').id;
  assert.ok((await net2.requests(id2)).requests.filter(q=>q.textNotLoaded).every(q=>q.summary===''),'a hub without displayText: as before');
});

test('compact display: sent() shows an older unread sent row by the hub displayText, and still reads only the newest 12', async () => {
  let shows=0;
  const rows=Array.from({length:30},(_,i)=>({qitemId:'qitem-sentdisp-'+i,sourceSession:ME,destinationSession:LEAD,state:'pending',displayText:'Sent '+i+' to lead',
    tsCreated:new Date(1763260000000+i*1000).toISOString(),tsUpdated:new Date(1763260000000+i*1000).toISOString(),fieldsElided:['body','summary']}));
  const net=createNetwork({}, {binding:binding(),fetchImpl:fakeHub({tools:{rig_team:ok(TEAM),rig_queue_list:()=>ok(rows),
    rig_queue_show:async({qitemId})=>{shows++;return ok({item:{...rows.find(q=>q.qitemId===qitemId),body:'Message '+qitemId.split('-').at(-1)}});}}}).fetchImpl,log:()=>{}});
  const page=await net.sent();
  assert.equal(shows,12,'DETAILS_MAX unchanged'); assert.equal(page.sent[0].summary,'Message 29','a read row keeps its own text first');
  assert.ok(page.sent.slice(12).every((q)=>/^Sent \d+ to lead$/.test(q.summary) && !q.textNotLoaded && !q.textUnavailable),'older sent rows are never blank');
});


test("the hub's whose and connectedAt reach the page: Whose reads 'Rowan's' / 'Yours' / shared, and About's Connected since has its time", async () => {
  const { ownerOfWhose } = await import("../modules/network/core.mjs");
  assert.deepEqual(ownerOfWhose({ role: "member", label: "Rowan", id: "owner" }), { label: "Rowan", role: "member", id: "owner" });
  assert.deepEqual(ownerOfWhose({ role: "yours" }), { label: "You", role: "yours" });
  assert.deepEqual(ownerOfWhose({ role: "shared" }), { label: "OpenRig", role: "shared" });
  assert.equal(ownerOfWhose({ role: "member" }), null, "no name: the label is read as before");
  assert.equal(ownerOfWhose("owner"), null);
  const { netWhose, networkAboutRows } = await import("../web/places/agents/index.mjs");
  assert.equal(netWhose({ owner: { label: "Rowan", role: "member" } }), "Rowan's");
  assert.equal(netWhose({ owner: { label: "You", role: "yours" } }), "Yours");
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /\[W\.connected, a\.connectedAt && agoWords\(a\.connectedAt\) \? agoWords\(a\.connectedAt\) : missing\(NOT_SHARED\)\]/);
  const { agoWords: sinceWords } = await import("../web/shell/times.mjs");
  const now = Date.parse("2026-12-10T06:00:00Z");
  assert.equal(sinceWords("2026-12-10T01:18:50Z", now), "4 hours ago", "the network About's words, not a clock time");
  assert.equal(sinceWords("2026-12-10T05:59:30Z", now), "just now"); assert.equal(sinceWords("2026-12-08T06:00:00Z", now), "2 days ago");
  assert.equal(typeof networkAboutRows, "function");
  const host = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  assert.match(host, /\.\.\.\(iso\(a\.connectedAt\) \? \{ connectedAt: iso\(a\.connectedAt\) \} : \{\}\),/);
});

test("parity: the reader's own agent is named as the network's tree names it ('Claude Code'), not the roster's 'The owner's Claude Code'", async () => {
  const { yoursName } = await import("../modules/network/core.mjs");
  assert.equal(yoursName({ label: "The owner's Claude Code", whose: { role: "yours" } }), "Claude Code");
  assert.equal(yoursName({ label: "The network owner's ChatGPT", whose: { role: "yours" } }), "ChatGPT");
  assert.equal(yoursName({ label: "The owner's Claude Code", whose: { role: "member", label: "Rowan" } }), "The owner's Claude Code", "another's keeps its possessive");
  assert.equal(yoursName({ label: "Rowan's Claude", whose: { role: "yours" } }), "Rowan's Claude", "only the hub's own prefixes go");
  assert.equal(yoursName({ label: "The owner's Claude Code" }), "The owner's Claude Code", "no whose (an older hub): as before");
});

// 0.8.2: a network's agents move to their addresses (pod-seat@rig@location), each with its join-issued connection, while a Studio
// keeps its flat seat. Before this change the module took only flat <slug>@<network> seats, so it listed none of these agents.
const A_LEAD = "team-lead@acme@host-1a2b3c4d", A_LEAD_RENAMED = "team-lead@acme-labs@host-1a2b3c4d";
const A_TWIN = "team-lead@acme@box-c", A_CODER = "dev-coder@claudecode", A_CHAT = "chat-maya@chatgpt@cloud1";
const TEAM_082 = { rig: { name: RIG, displayName: "Northwind team" }, seats: [
  { session: ME, connection: "con_me0001", logicalId: "workshop.caller-me" },
  { session: A_LEAD, connection: "con_lead01", label: "lead" },
  { session: A_TWIN, connection: "con_twin01", label: "lead on the second computer" },
  { session: `cus-aaaaaaaa01-studio-ana@${RIG}`, connection: "con_studio1", caveat: STUDIO_CAVEAT },
  { session: "someone@n-cus-bbbbbbbb02", connection: "con_other1" },
], hostedMembers: [{ session: A_CODER, connection: "con_coder1", label: "coder" }, { session: A_CHAT, connection: "con_chat01", label: "Maya's chat" }] };

// A coding agent connected by sign-in whose computer the network doesn't know yet is listed with two parts, pod-seat@rig, until it
// says which computer it's on; its work is matched by its connection like any other.
test("0.8.2 addresses: one roster rule with core.mjs: three-part addresses and a two-part pod-seat@rig are listed, one agent per connection; a Studio, another network and this seat aren't", async () => {
  const net = createNetwork({}, { binding: binding(), fetchImpl: fakeHub({ tools: { rig_team: ok(TEAM_082) } }).fetchImpl, log: () => {} });
  const r = await net.agents();
  // Red before: the two-part "coder" was left out of both modules' lists, so it couldn't be seen or asked.
  assert.deepEqual(r.agents.map((a) => a.name).sort(), ["Maya's chat", "coder", "lead", "lead on the second computer"],
    "before this change none of these was listed: only flat seats on the network were");
  assert.equal(new Set(r.agents.map((a) => a.id)).size, 4, "the same seat name on two computers is two agents");
  assert.ok(!JSON.stringify(r).includes("con_"), "no connection reaches the page");
  assert.equal(r.agents.find((a) => a.name === "lead").address, A_LEAD, "each shows its address");
  assert.equal(net.nameFor(A_LEAD), "lead"); assert.equal(net.nameFor("someone@n-cus-bbbbbbbb02"), null); assert.equal(net.nameFor(A_CODER), "coder");
  assert.equal(net.matchSeats([A_LEAD, A_CODER, `cus-aaaaaaaa01-studio-ana@${RIG}`]).ids.length, 2, "a Studio isn't matched; the two-part agent is");
  // The same roster through Core's binding lists the same agents, and both read members by the one exported rule.
  const { default: createCoreNetwork, ADDRESS } = await import("../modules/network/core.mjs");
  const { NETWORK_ADDRESS } = await import("../modules/network/server.mjs");
  assert.equal(ADDRESS, NETWORK_ADDRESS, "one rule, not a copy");
  const core = createCoreNetwork({}, { get: async (p) => (p === "/api/network/bindings"
    ? { status: 200, body: [{ id: "netb-1", state: "active", localSession: "lead@team", hubSeat: "lead@team@host-0000aaaa", connectionId: "con_x", networkId: "netaaaa" }] }
    : /\/peers$/.test(p) ? { status: 200, body: { team: { ...TEAM_082, rig: { name: "netaaaa", displayName: "Northwind team" } } } } : { status: 404, body: null }),
  post: async () => ({ status: 500, body: null }), ownSeats: () => [], secret: Buffer.alloc(32, 7), log: () => {} });
  assert.deepEqual((await core.agents()).agents.map((a) => a.name).sort(), r.agents.map((a) => a.name).sort(), "both modules list the same members");
});

test("0.8.2 addresses: a renamed agent keeps its id and its conversation, and a send goes to its connection", async () => {
  let team = TEAM_082;
  const rows = [
    { qitemId: "qitem-before", sourceSession: ME, sourceConnection: "con_me0001", destinationSession: A_LEAD, destinationConnection: "con_lead01",
      state: "done", tsCreated: "2026-12-20T00:00:00.000Z", body: "before the rename" },
    { qitemId: "qitem-after", sourceSession: A_LEAD_RENAMED, sourceConnection: "con_lead01", destinationSession: ME, destinationConnection: "con_me0001",
      state: "pending", tsCreated: "2026-12-20T00:05:00.000Z", body: "after the rename" },
    { qitemId: "qitem-reused", sourceSession: ME, sourceConnection: "con_me0001", destinationSession: A_LEAD, destinationConnection: "con_new999",
      state: "pending", tsCreated: "2026-12-20T00:06:00.000Z", body: "to whoever holds the old address now" },
  ];
  const calls = [];
  const hub = fakeHub({ calls, tools: { rig_team: () => ok(team), rig_queue_list: () => ok(rows), rig_queue_create: async (args) => ok({ qitemId: args.qitemId }) } });
  const net = createNetwork({}, { binding: binding(), fetchImpl: hub.fetchImpl, log: () => {} });
  const before = (await net.agents()).agents.find((a) => a.name === "lead").id;
  team = { ...TEAM_082, seats: TEAM_082.seats.map((s) => s.session === A_LEAD ? { ...s, session: A_LEAD_RENAMED } : s) };
  const after = (await net.agents()).agents.find((a) => a.name === "lead").id;
  assert.equal(after, before, "the same connection keeps its id across the rename (before: the id came from the address, so it changed)");
  assert.equal((await net.agents()).agents.find((a) => a.id === after).address, A_LEAD_RENAMED, "what a person sees is its new address");
  const q = await net.requests(after);
  assert.deepEqual(q.requests.map((x) => [x.direction, x.text]).sort(), [["received", "after the rename"], ["sent", "before the rename"]],
    "both sides of the rename stay in one conversation; a row to another connection at the old address isn't this agent's");
  assert.equal((await net.send(after, { text: "Please review." })).ok, true);
  assert.equal(calls.find((c) => c.name === "rig_queue_create").args.destination, "con_lead01", "pinned to the connection, never the address");
});

test("0.8.2 addresses: this workspace's own agent, by its three-part hub seat, is folded out and named in ownNames", async () => {
  const net = createNetwork({}, { binding: binding(), fetchImpl: fakeHub({ tools: { rig_team: ok(TEAM_082) } }).fetchImpl, log: () => {}, ownSeats: () => [A_LEAD] });
  const r = await net.agents();
  assert.ok(!r.agents.some((a) => a.name === "lead"), "before: a three-part own seat was ignored, so the local lead showed as a network agent");
  assert.deepEqual(r.ownNames, { [A_LEAD]: "lead" });
});

test("0.8.2 addresses: sent() names a renamed recipient by its connection", async () => {
  const team = { ...TEAM_082, seats: TEAM_082.seats.map((s) => s.session === A_LEAD ? { ...s, session: A_LEAD_RENAMED } : s) };
  const rows = [{ qitemId: "qitem-sent-old-name", sourceSession: ME, destinationSession: A_LEAD, destinationConnection: "con_lead01", state: "pending",
    tsCreated: "2026-12-20T00:00:00.000Z", summary: "Ask the lead" }];
  const net = createNetwork({}, { binding: binding(), fetchImpl: fakeHub({ tools: { rig_team: ok(team), rig_queue_list: () => ok(rows) } }).fetchImpl, log: () => {} });
  const id = (await net.agents()).agents.find((a) => a.name === "lead").id;
  const r = await net.sent();
  assert.deepEqual(r.sent.map((x) => [x.agentName, x.agentId]), [["lead", id]], "before: the old address matched no one, so the row lost its name and link");
});

// The hub mints a connection as "con" and 26 base32 characters, with no underscore (its newId("con")). These are that shape.
const CON_A = "connv7hmoqdhnvetwcx5c3pq4gl3c", CON_B = "conzrksefaaj5ep7xfotjryv4cent", CON_ME = "conby5wf6qqw7cexh6paoepyv3s2d";
const A_NEW = "new-lead@acme@host-1a2b3c4d";   // an agent that later joins at A's freed address is B, at A_LEAD
const realTeam = (seats) => ({ rig: { name: RIG, displayName: "Northwind team" }, seats: [{ session: ME, connection: CON_ME }, ...seats] });

test("the hub's own connection format (con + 26 base32, no underscore) is kept: the id, the conversation and the send follow it", async () => {
  let team = realTeam([{ session: A_LEAD, connection: CON_A, label: "lead" }]);
  const rows = [
    { qitemId: "qitem-real-before", sourceSession: ME, sourceConnection: CON_ME, destinationSession: A_LEAD, destinationConnection: CON_A,
      state: "done", tsCreated: "2026-12-20T00:00:00.000Z", body: "before the rename" },
    { qitemId: "qitem-real-after", sourceSession: A_LEAD_RENAMED, sourceConnection: CON_A, destinationSession: ME, destinationConnection: CON_ME,
      state: "pending", tsCreated: "2026-12-20T00:05:00.000Z", body: "after the rename" },
    { qitemId: "qitem-real-reused", sourceSession: ME, sourceConnection: CON_ME, destinationSession: A_LEAD, destinationConnection: CON_B,
      state: "pending", tsCreated: "2026-12-20T00:06:00.000Z", body: "to the agent that holds the old address now" },
  ];
  const calls = [];
  const hub = fakeHub({ calls, tools: { rig_team: () => ok(team), rig_queue_list: () => ok(rows), rig_queue_create: async (args) => ok({ qitemId: args.qitemId }) } });
  const net = createNetwork({}, { binding: binding(), fetchImpl: hub.fetchImpl, log: () => {} });
  const a = (await net.agents()).agents.find((x) => x.name === "lead").id;
  // A renames (X -> Y) and B, a different connection, takes X.
  team = realTeam([{ session: A_LEAD_RENAMED, connection: CON_A, label: "lead" }, { session: A_LEAD, connection: CON_B, label: "new lead" }]);
  const listed = (await net.agents()).agents;
  // Red before: /^con_/ refused this id, so it was null: A's id came from its address (it changed on the rename, and B took A's old id),
  // its conversation was matched by address, and the send went to the address.
  assert.equal(listed.find((x) => x.name === "lead").id, a, "A keeps its id across the rename");
  const b = listed.find((x) => x.name === "new lead").id;
  assert.notEqual(b, a, "B, at A's old address, gets an id of its own");
  assert.deepEqual((await net.requests(a)).requests.map((x) => [x.direction, x.text]).sort(), [["received", "after the rename"], ["sent", "before the rename"]]);
  assert.deepEqual((await net.requests(b)).requests.map((x) => [x.direction, x.text]), [["sent", "to the agent that holds the old address now"]], "B never gets A's history");
  assert.equal((await net.send(a, { text: "Please review." })).ok, true);
  assert.equal(calls.find((c) => c.name === "rig_queue_create").args.destination, CON_A, "the send names A's connection, never the address");
  assert.ok(![CON_A, CON_B, CON_ME].some((c) => JSON.stringify(listed).includes(c)), "no connection reaches the page");
  const s = await net.sent();
  assert.deepEqual(s.sent.map((x) => [x.agentName, x.agentId]), [["new lead", b], ["lead", a]], "Sent attributes each row by its connection");
});

test("a sent row whose recipient left keeps that recipient's identity, never the agent that holds its old address now", async () => {
  let team = realTeam([{ session: A_LEAD, connection: CON_A, label: "lead" }]);
  const rows = [
    { qitemId: "qitem-to-a", sourceSession: ME, destinationSession: A_LEAD, destinationConnection: CON_A, state: "done", tsCreated: "2026-12-20T00:02:00.000Z", summary: "For A" },
    // Recorded before rows carried a connection: matched by its address alone, and its name says so.
    { qitemId: "qitem-legacy", sourceSession: ME, destinationSession: A_LEAD, state: "done", tsCreated: "2026-12-20T00:01:00.000Z", summary: "Older" },
  ];
  const hub = fakeHub({ tools: { rig_team: () => ok(team), rig_queue_list: () => ok(rows) } });
  const net = createNetwork({}, { binding: binding(), fetchImpl: hub.fetchImpl, log: () => {} });
  await net.agents();
  // A is removed; B joins at A's old address.
  team = realTeam([{ session: A_LEAD, connection: CON_B, label: "new lead" }]);
  const b = (await net.agents()).agents.find((x) => x.name === "new lead").id;
  const s = await net.sent();
  // Red before: listedConnections.get(A) missed, then listed.get(A's old address) answered B: the row read "new lead" and linked to B.
  assert.deepEqual(s.sent.map((x) => [x.summary, x.agentName, x.agentId]), [
    ["For A", "lead (not on the network's list now)", null],
    ["Older", "new lead (matched by address only)", b]]);
  assert.equal(s.sent[1].addressOnly, true); assert.equal(s.sent[0].addressOnly, undefined);
  // A Studio that never listed A says only that its recipient isn't on the list now.
  const fresh = createNetwork({}, { binding: binding(), fetchImpl: fakeHub({ tools: { rig_team: () => ok(team), rig_queue_list: () => ok(rows) } }).fetchImpl, log: () => {} });
  assert.deepEqual((await fresh.sent()).sent.map((x) => [x.agentName, x.agentId]), [["An agent not on the network's list now", null], ["new lead (matched by address only)", b]]);
  // And a title naming A's old address by A's connection keeps A's name and gives no id (nameFor/idFor).
  assert.equal(net.nameFor(A_LEAD, CON_A), "lead"); assert.equal(net.idFor(CON_A), null);
  assert.equal(net.nameFor(A_LEAD), "new lead", "by address alone (a row with no connection): the current holder, as before");
  assert.equal(net.idFor(CON_B), b);
});

// A row sent before the address change keeps its recipient's old flat seat (<slug>@<the network's rig>), which isn't an address now.
// Such a row can still record the recipient's connection, so it's that agent's; one with no connection can't be placed.
test("a sent row from before the address change, at an old flat seat, is in Sent under the agent its connection names", async () => {
  const team = realTeam([{ session: A_LEAD, connection: CON_A, label: "lead" }]);
  const flat = `cus-aaaaaaaa01-lead@${RIG}`;
  const rows = [
    { qitemId: "qitem-flat-keyed", sourceSession: ME, destinationSession: flat, destinationConnection: CON_A, state: "done", tsCreated: "2026-12-19T00:02:00.000Z", summary: "Before the change" },
    { qitemId: "qitem-flat-bare", sourceSession: ME, destinationSession: flat, state: "done", tsCreated: "2026-12-19T00:01:00.000Z", summary: "No connection" },
  ];
  const net = createNetwork({}, { binding: binding(), fetchImpl: fakeHub({ tools: { rig_team: () => ok(team), rig_queue_list: () => ok(rows) } }).fetchImpl, log: () => {} });
  const a = (await net.agents()).agents.find((x) => x.name === "lead").id;
  // Red before: both were left out, since the flat seat isn't an address, though the first records A's connection.
  assert.deepEqual((await net.sent()).sent.map((x) => [x.summary, x.agentName, x.agentId]), [["Before the change", "lead", a]]);
});

test("a received row with no connection is matched to the agent by address only, and says so; one with A's connection never reaches B", async () => {
  const team = realTeam([{ session: A_LEAD, connection: CON_B, label: "new lead" }]);
  const rows = [
    { qitemId: "qitem-from-a", sourceSession: A_LEAD, sourceConnection: CON_A, destinationSession: ME, destinationConnection: CON_ME, state: "pending", tsCreated: "2026-12-20T00:02:00.000Z", body: "from A" },
    { qitemId: "qitem-from-old", sourceSession: A_LEAD, destinationSession: ME, state: "pending", tsCreated: "2026-12-20T00:01:00.000Z", body: "from an older row" },
  ];
  const net = createNetwork({}, { binding: binding(), fetchImpl: fakeHub({ tools: { rig_team: () => ok(team), rig_queue_list: () => ok(rows) } }).fetchImpl, log: () => {} });
  const b = (await net.agents()).agents[0].id;
  // Red before: /^con_/ refused both real ids, so both rows were matched by address and both were B's, with nothing saying so.
  assert.deepEqual((await net.requests(b)).requests.map((x) => [x.text, x.addressOnly ?? false]), [["from an older row", true]]);
});

// A Studio that talks to the hub itself has one send, by id, to the agent's connection: no send by a typed address.
test("one send, by id: no send by a typed address; an id the list doesn't hold is never sent", async () => {
  const creates = [];
  const hub = fakeHub({ tools: { rig_team: ok(TEAM), rig_queue_create: (a) => { creates.push(a.destination); return ok({ qitemId: a.qitemId }); } } });
  const net = createNetwork({}, { binding: binding(), fetchImpl: hub.fetchImpl, log: () => {} });
  assert.equal(net.sendTo, undefined);
  await net.agents();
  assert.equal((await net.send("not-a-listed-id", { text: "x" })).why, WHY.unknownAgent);
  assert.equal(creates.length, 0);
});

test("this workspace's own seat the hub lists under another address (its location named since binding) is folded out by its connection", async () => {
  // The binding still holds team-lead@acme@host-1a2b3c4d; the hub lists the same connection under team-lead@acme-labs@host-1a2b3c4d.
  const team = { ...TEAM_082, seats: TEAM_082.seats.map((x) => (x.connection === "con_lead01" ? { ...x, session: A_LEAD_RENAMED } : x)) };
  const by = (o) => createNetwork({}, { binding: binding(), fetchImpl: fakeHub({ tools: { rig_team: ok(team) } }).fetchImpl, log: () => {}, ownSeats: () => [A_LEAD], ...o });
  assert.ok((await by({}).agents()).agents.some((a) => a.address === A_LEAD_RENAMED), "by address alone it comes back as a network agent");
  const net = by({ ownConnections: () => ["con_lead01"] }), r = await net.agents();
  assert.ok(!r.agents.some((a) => a.address === A_LEAD_RENAMED), "its connection says it's this workspace's own");
  assert.ok(r.agents.some((a) => a.address === A_TWIN), "another computer's lead of the same name stays");
  const broken = by({ ownConnections: () => { throw new Error("down"); } });
  assert.ok((await broken.agents()).agents.some((a) => a.address === A_LEAD_RENAMED), "an unreadable ownConnections folds nothing extra");
});

test("Sent: an older request to this workspace's own seat, recorded by address only at the address the hub now lists for it, keeps its row and name with no link Agents would refuse", async () => {
  // The hub lists the binding's seat (its connection con_lead01) under its renamed address; an older row recorded that address only.
  const team = { ...TEAM_082, seats: TEAM_082.seats.map((x) => (x.connection === "con_lead01" ? { ...x, session: A_LEAD_RENAMED } : x)) };
  const row = (id, dest, created) => ({ qitemId: `qitem-sent-${id}`, sourceSession: ME, destinationSession: dest, state: "pending", tsCreated: created, tsUpdated: created, summary: id });
  const rows = [row("to-own", A_LEAD_RENAMED, "2026-12-06T07:30:00Z"), row("to-twin", A_TWIN, "2026-12-06T07:20:00Z")];
  const net = createNetwork({}, { binding: binding(), fetchImpl: fakeHub({ tools: { rig_team: ok(team), rig_queue_list: () => ok(rows) } }).fetchImpl, log: () => {},
    ownSeats: () => [A_LEAD], ownConnections: () => ["con_lead01"] });
  const twin = (await net.agents()).agents.find((a) => a.address === A_TWIN).id;
  // Red before: the own seat's row carried that seat's id, so Work linked a conversation Agents opens on "This network agent isn't available here."
  assert.deepEqual((await net.sent()).sent.map((q) => [q.summary, q.agentName, q.agentId ?? null, q.addressOnly ?? false]), [
    ["to-own", `lead (${ADDRESS_ONLY})`, null, true],
    ["to-twin", `lead on the second computer (${ADDRESS_ONLY})`, twin, true],
  ]);
});

test("Sent: a request recorded with this workspace's own seat's connection, at an address its binding doesn't hold, stays listed by name with no link; one to the binding's own address stays left out", async () => {
  // The hub lists the binding's seat (its connection con_lead01) under its renamed address, where a request was sent to it.
  const team = { ...TEAM_082, seats: TEAM_082.seats.map((x) => (x.connection === "con_lead01" ? { ...x, session: A_LEAD_RENAMED } : x)) };
  const row = (id, dest, connection, created) => ({ qitemId: `qitem-sent-${id}`, sourceSession: ME, destinationSession: dest, destinationConnection: connection,
    state: "pending", tsCreated: created, tsUpdated: created, summary: id });
  const rows = [row("to-own", A_LEAD_RENAMED, "con_lead01", "2026-12-06T07:30:00Z"), row("to-own-bound", A_LEAD, "con_lead01", "2026-12-06T07:25:00Z"),
    row("to-twin", A_TWIN, "con_twin01", "2026-12-06T07:20:00Z")];
  const net = createNetwork({}, { binding: binding(), fetchImpl: fakeHub({ tools: { rig_team: ok(team), rig_queue_list: () => ok(rows) } }).fetchImpl, log: () => {},
    ownSeats: () => [A_LEAD], ownConnections: () => ["con_lead01"] });
  const twin = (await net.agents()).agents.find((a) => a.address === A_TWIN).id;
  // Red before: the request to the renamed address was left out of Sent, though it was sent there and the base listed it.
  assert.deepEqual((await net.sent()).sent.map((q) => [q.summary, q.agentName, q.agentId ?? null, q.addressOnly ?? false]), [
    ["to-own", "lead", null, false],
    ["to-twin", "lead on the second computer", twin, false],
  ]);
});

test("a kernel member's label is read for its name here too, so its whose never rides along in the Agents list, titles or Sent (#5330)", async () => {
  const KOP = `operator-agent@kernel@${AT}`;
  const team = { ...TEAM, seats: [...TEAM.seats, { session: KOP, logicalId: "kernel.operator", runtime: "terminal", kind: "agent", sessionStatus: "running", activity: {},
    label: "Night shift (Sam's agent, invited)" }] };
  const rows = [{ qitemId: "qitem-sent-kop", sourceSession: ME, destinationSession: KOP, state: "pending", tsCreated: "2026-11-16T03:00:00Z", tsUpdated: "2026-11-16T03:00:00Z",
    summary: "Ask the night shift", fieldsElided: ["body"] }];
  const hub = fakeHub({ tools: { rig_team: ok(team), rig_queue_list: () => ok(rows) } });
  const net = createNetwork({}, { binding: binding(), fetchImpl: hub.fetchImpl, log: () => {} });
  const agents = (await net.agents()).agents, k = agents.find((a) => a.address === KOP);
  assert.equal(k?.name, "Night shift"); assert.equal(k.label, "Night shift (Sam's agent, invited)", "the label itself stays verbatim, for whose");
  assert.equal(net.nameFor(KOP), "Night shift");
  assert.equal((await net.sent()).sent.find((q) => q.summary === "Ask the night shift")?.agentName, "Night shift");
  assert.equal(agents.find((a) => a.address === TOMAS)?.name, "tomas-claude (Tomas's assistant, invited)", "any other member's name is as before");
});

test("a kernel member here is named as the Core network module names one: '<Name> · <its machine>', else its location; this Studio's own reads its kernel name alone (#5330)", async () => {
  const KOP = "operator-agent@kernel@cloud1", KQW = "queue-worker@kernel@cloud2", KOWN = "advisor-lead@kernel@cloud3";
  const team = { ...TEAM, seats: [...TEAM.seats,
    { session: KOP, logicalId: "kernel.operator", runtime: "terminal", kind: "agent", sessionStatus: "running", activity: {}, label: "operator-agent", runsOn: { machine: "Mac mini" } },
    { session: KQW, logicalId: "kernel.queue", runtime: "terminal", kind: "agent", sessionStatus: "running", activity: {}, label: "queue-worker" },
    { session: KOWN, logicalId: "kernel.advisor", runtime: "terminal", kind: "agent", sessionStatus: "running", activity: {}, label: "advisor-lead" }] };
  const rows = [{ qitemId: "qitem-sent-kop2", sourceSession: ME, destinationSession: KOP, state: "pending", tsCreated: "2026-11-16T03:00:00Z", tsUpdated: "2026-11-16T03:00:00Z",
    summary: "Ask the Operator", fieldsElided: ["body"] }];
  const hub = fakeHub({ tools: { rig_team: ok(team), rig_queue_list: () => ok(rows) } });
  const net = createNetwork({}, { binding: binding(), fetchImpl: hub.fetchImpl, log: () => {}, ownSeats: () => [KOWN] });
  const r = await net.agents();
  assert.deepEqual([KOP, KQW].map((a) => r.agents.find((x) => x.address === a)?.name), ["Operator · Mac mini", "Queue worker · cloud2"]);
  assert.equal(net.nameFor(KOP), "Operator · Mac mini");
  assert.equal(r.ownNames?.[KOWN], "Advisor", "this Studio's own kernel agent: its kernel name alone");
  assert.equal((await net.sent()).sent.find((q) => q.summary === "Ask the Operator")?.agentName, "Operator · Mac mini");
});

// Exercise the documented adapter, not a send stub: its text-only transport must tell Studio when it omitted the picture.
test("the dedicated adapter reports an omitted picture through Host while still delivering the words", async (t) => {
  const { createHost } = await import("../server/host.mjs"); const http = await import("node:http");
  const hub = fakeHub({ tools: { rig_team: ok(TEAM), rig_queue_create: (args) => ok({ qitemId: args.qitemId }) } });
  const b = binding(); t.after(() => fs.rmSync(path.dirname(b.keyFile), { recursive: true, force: true }));
  const network = createNetwork({}, { binding: b, fetchImpl: hub.fetchImpl, log: () => {} });
  const id = (await network.agents()).agents.find((a) => a.name === "lead").id;
  const cfg = { port:0, daemon:"http://daemon.invalid", workspace:"W", lead:"lead@team", customer:"maya@team", owner:{name:"Maya"}, writes:true, appsRoot:null, roots:{}, origins:[] };
  const server = http.createServer(await createHost(cfg, { network, fetchImpl:async()=>Response.json({}, {status:404}) }));
  await new Promise((r) => server.listen(0,"127.0.0.1",r)); t.after(()=>server.close()); cfg.port=server.address().port;
  const base=`http://127.0.0.1:${cfg.port}`;
  const send=async(body)=>{ const response=await fetch(`${base}/api/studio/network/${id}/requests`,{method:"POST",headers:{origin:base,"content-type":"application/json"},body:JSON.stringify(body)});assert.equal(response.status,200);return response.json(); };
  const pictured=await send({text:"Look here",picture:{name:"screen.png",mimeType:"image/png",data:"iVBORw0KGgo="}});
  assert.equal(pictured.ok,true); assert.equal(pictured.pictureNotSent,true,"the words went, but the adapter cannot carry this picture");
  const words=await send({text:"Words only"});assert.equal(words.ok,true);assert.equal(words.pictureNotSent,undefined);
  const sent=hub.calls.filter((c)=>c.name==="rig_queue_create").map((c)=>c.args);
  assert.deepEqual(sent.map((a)=>a.body),["Look here","Words only"]);
  assert.ok(sent.every((a)=>!Object.hasOwn(a,"attachments")&&!Object.hasOwn(a,"picture")));
});
