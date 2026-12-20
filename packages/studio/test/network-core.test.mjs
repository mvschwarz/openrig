// The network through Core's own binding (modules/network/core.mjs): a team's lead is bound to the network, and
// Studio reads and sends through that binding with the bearer it already holds. Fixtures copy the senders' real shapes: Core 0.7.29's
// GET /api/network/bindings and /peers (the hub's rig_team) and its outbound local row
// (packages/daemon/src/domain/network/network-requests.ts requestHead/requestFoot/summaryLead and tags).
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import createCoreNetwork, { WHY } from "../modules/network/core.mjs";
import { createHost, loadConfig } from "../server/host.mjs";

const NET = "nett3orn85ga4spd1syzmgfnbylap", RIG = `n-${NET}`;
const LEAD_LOCAL = "workshop-lead@hosted", LEAD_HUB = `ws-abcd1234-lead@${RIG}`;
const DISCONNECTED_CAVEAT = "Not connected now: requests wait until its person reconnects it.";
const STUDIO_CAVEAT = "A person's own Studio: it isn't an agent and doesn't pick up requests.";
const binding = (over = {}) => ({ id: "netb-0001", nodeId: "node-1", localSession: LEAD_LOCAL, hubUrl: "https://hub.example.test/n/bench/mcp", hubSeat: LEAD_HUB,
  allowHttp: false, unencrypted: false, state: "active", stateReason: null, createdAt: "2026-12-06T06:00:00.000Z", updatedAt: "2026-12-06T06:00:00.000Z",
  lastContactAt: "2026-12-06T07:00:00.000Z", lastError: null, installationId: null, participantName: null, accountInstallationId: null, accountRemovedAt: null,
  provider: null, credentialRevision: 1, credentialCleanup: "complete", providerRemoval: null, providerRemovalRevision: null, providerRemovalReason: null,
  providerRemovalReceipt: null, closedElsewhere: [], accountRemoval: null, ...over });
// teamOf's entry: logicalId, session, pod, role, runtime, kind, sessionStatus, activity, reportsTo, delegatesTo, label, roster, capabilities,
// useWhen, caveat, participant, (connected:false, disconnectedAt, unavailable on a disconnected one), presence.
const entry = (session, label, over = {}) => ({ logicalId: "workshop.caller-0123456789ab", session, pod: "workshop", role: null, runtime: "terminal", kind: "infrastructure",
  sessionStatus: "remote", activity: "unknown", reportsTo: [], delegatesTo: [], label, roster: `network-${RIG}`,
  capabilities: ["answers requests for the network's owner, who connected it"], useWhen: "Ask it something for the network's owner, who connected it.", caveat: null,
  participant: { app: "openrig", kind: "persistent" },
  presence: { lastCallAt: null, lastWake: null, lastWakeScope: "the latest ring among its 50 most recent rows",
    checkIn: { status: "checking-in", lastCheckInAt: "2026-12-06T07:20:00.000Z", expectedMinutes: 1, onRequest: false } }, ...over });
const ANSWERER = `qa-answerer@${RIG}`, OTHER_LEAD = `ws-ffff0000-lead@${RIG}`, GONE_LEAD = `ws-0000aaaa-lead@${RIG}`, STUDIO = `ws-abcd1234-studio@${RIG}`;
const TEAM = { rig: { id: "01T3ORN85GA4SPD1SYZMGFNBYL", name: RIG, displayName: "Bench" }, lead: null, leadNote: "No single lead: …",
  seats: [entry(LEAD_HUB, "workshop-lead"), entry(OTHER_LEAD, "workshop-lead"), entry(ANSWERER, "qa-answerer"),
    entry(GONE_LEAD, "workshop-lead", { caveat: DISCONNECTED_CAVEAT, connected: false, disconnectedAt: "2026-12-05T16:30:00.000Z", unavailable: "workshop-lead is disconnected." }),
    entry(STUDIO, "Maya's Studio", { caveat: STUDIO_CAVEAT, participant: { app: "studio" } })], hostedMembers: [] };
// Core's outbound local row for a request (requestHead + body + requestFoot; summaryLead; tags), blocked while the hub works on it.
const row = (id, peer, request, over = {}) => ({ qitemId: id, sourceSession: LEAD_LOCAL, destinationSession: "daemon@kernel", state: "blocked",
  summary: `To ${peer} via network hub: ${request.split("\n")[0]}`,
  body: `To ${peer} through the network hub https://hub.example.test/n/bench/mcp, as ${LEAD_HUB} (hub item qitem-netout-0123456789abcdef0123).\n\n${request}\n\n---\nWhen the hub item closes, OpenRig closes this item with its answer and says who gave it. Read it with rig queue show ${id}.`,
  tags: ["network-binding:netb-0001", `network-peer:${peer}`, "network-hub-item:qitem-netout-0123456789abcdef0123", "network-direction:outbound"],
  tsCreated: "2026-12-06T07:30:00.000Z", tsUpdated: "2026-12-06T07:30:00.000Z", resolution: null, closureReason: null, ...over });

function fakeCore({ bindings = [binding()], team = TEAM, rows = [], post = null, installations = [] } = {}) {
  const calls = [];
  const state = { bindings, team, rows, bindingsStatus: 200, peersStatus: 200 };
  const get = async (p) => {
    calls.push(["GET", p]);
    if (p === "/api/network/bindings") return state.bindingsStatus === 200 ? { status: 200, body: { bindings: state.bindings, installations, connector: null } } : { status: state.bindingsStatus, body: null };
    const m = p.match(/^\/api\/network\/bindings\/([^/]+)\/peers$/);
    if (m) return state.peersStatus === 200 ? { status: 200, body: { bindingId: decodeURIComponent(m[1]), hubSeat: LEAD_HUB, team: state.team } } : { status: state.peersStatus, body: { error: "hub_unreachable" } };
    if (p.startsWith("/api/queue/list?")) {
      const tags = new URLSearchParams(p.split("?")[1]).getAll("tag");
      return { status: 200, body: state.rows.filter((r) => tags.every((t) => r.tags.includes(t))) };
    }
    return { status: 404, body: null };
  };
  const postFn = async (p, b) => { calls.push(["POST", p, b]); return post ? post(p, b) : { status: 201, body: { localQitemId: b.requestId, hubQitemId: "qitem-netout-x", peer: b.peer, state: "sent", message: "sent", sourceSession: LEAD_LOCAL } }; };
  return { state, calls, deps: { get, post: postFn, lead: LEAD_LOCAL, ownSeats: () => [LEAD_HUB], secret: Buffer.alloc(32, 7), log: () => {} } };
}

test("agents: the network's agents through the lead's binding; own seat and people's Studios left out; the network's id and the agent a send comes from", async () => {
  const c = fakeCore(), n = createCoreNetwork({}, c.deps);
  const r = await n.agents();
  assert.deepEqual(r.network, { id: NET, name: "Bench", hub: "hub.example.test" }, "the hub's host rides with the id (Add a location's site)");
  assert.equal(r.sentAs, "workshop-lead", "Core records a Studio send as the lead's: the page says so before sending");
  assert.deepEqual(r.agents.map((a) => [a.name, a.connection]), [["workshop-lead", null], ["qa-answerer", null], ["workshop-lead", "disconnected"]]);
  assert.ok(!r.agents.some((a) => a.name === "Maya's Studio"), "a person's Studio isn't an agent");
  assert.ok(!JSON.stringify(r.agents).includes("@n-"), "no hub address reaches the list");
  assert.equal(r.agents[2].disconnectedAt, "2026-12-05T16:30:00.000Z");
  assert.notEqual(r.agents[0].id, r.agents[2].id, "two agents with one name have different ids");
  assert.deepEqual(r.agents.map((a) => a.machineKey ?? null), ["ffff0000", null, "0000aaaa"], "a Hosted lead carries its workspace fragment, so the page can name its machine");
  assert.deepEqual(r.agents.map((a) => a.tellApart ?? null), [null, null, null], "no seat or account fragment as a name");
  assert.equal(r.agents[2].unavailable, "workshop-lead is disconnected.", "the hub's own sentence for a disconnected one");
  assert.equal(n.nameFor(ANSWERER), "qa-answerer", "inbound titles name the seat from the roster");
  assert.equal(n.nameFor(`someone@${RIG}`), null);
  assert.deepEqual(c.calls.filter(([m]) => m === "GET").map(([, p]) => p), ["/api/network/bindings", "/api/network/bindings/netb-0001/peers"]);
});

test("a person's own seat (the hub's sender seat: person-<16>, or person-<16>-<6> for a member) is never an agent: the person is on People", async () => {
  const owner = entry(`person-y80thga5ehlagoh5@${RIG}`, "The network's owner", { kind: "infrastructure", whose: { role: "yours" } });
  const member = entry(`person-ab12cd34ef56gh78-9x8y7z@${RIG}`, "Blair");
  const lookalike = entry(`person-builder@${RIG}`, "person-builder");   // an agent someone named person-…, not the hub's shape
  const c = fakeCore({ team: { ...TEAM, seats: [...TEAM.seats, owner, member, lookalike] } }), n = createCoreNetwork({}, c.deps);
  const names = (await n.agents()).agents.map((a) => a.name);
  assert.ok(!names.includes("The network's owner") && !names.includes("Blair"), JSON.stringify(names));
  assert.ok(names.includes("person-builder"), "only the hub's exact person-seat shape is left out");
  assert.deepEqual(names.filter((x) => x === "workshop-lead" || x === "qa-answerer").length, 3, "every real agent still listed");
});

test("which binding: the lead's; else the only active one; several and none the lead's is no guess; none at all is 'not set up'", async () => {
  const two = [binding({ id: "netb-a", localSession: "x@r", hubSeat: `x-1@n-neta` }), binding({ id: "netb-b", localSession: LEAD_LOCAL })];
  assert.equal((await createCoreNetwork({}, fakeCore({ bindings: two }).deps).network()).network.id, NET, "the lead's binding wins");
  const others = [binding({ id: "netb-a", localSession: "x@r", hubSeat: `x-1@n-neta` }), binding({ id: "netb-c", localSession: "y@r", hubSeat: `y-1@n-netc` })];
  assert.equal((await createCoreNetwork({}, fakeCore({ bindings: others }).deps).agents()).why, WHY.several);
  // Several on ONE network (one machine whose seats all joined it): read through one, the same one every time.
  const same = [binding({ id: "netb-z", localSession: "zz@r", hubSeat: `zz-1@n-neta` }), binding({ id: "netb-y", localSession: "aa@r", hubSeat: `aa-1@n-neta` })];
  const c1 = fakeCore({ bindings: same }), c2 = fakeCore({ bindings: [...same].reverse() });
  const n1 = await createCoreNetwork({}, c1.deps).network(), n2 = await createCoreNetwork({}, c2.deps).network();
  assert.equal(n1.why, undefined, "no 'doesn't pick one'"); assert.equal(n1.network?.id, "neta");
  assert.ok(c1.calls.some(([m, p]) => m === "GET" && p === "/api/network/bindings/netb-y/peers"), "read through the first by local session");
  assert.ok(c2.calls.some(([m, p]) => m === "GET" && p === "/api/network/bindings/netb-y/peers"), "whatever order Core lists them");
  assert.equal(n1.sentAs, n2.sentAs, "the same seat sends either way");
  assert.equal(WHY.several, "This team's agents are on more than one network, so Studio doesn't show one network's agents here.");
  const none = await createCoreNetwork({}, fakeCore({ bindings: [] }).deps).agents();
  assert.equal(none.notSetUp, true); assert.equal(none.why, WHY.none);
});

test("networkBinding: a Studio whose lead is bound to a test network shows the team's network it's set to; an exact binding id wins; nothing matching says so", async () => {
  // This Studio's lead's own binding is on a test network; the team's network has several other seats on it.
  const desk = binding({ id: "netb-stage", localSession: LEAD_LOCAL, hubSeat: "desk-1@n-netstage" });
  const team = [binding({ id: "netb-po", localSession: "coord-lead@ai", hubSeat: "po-1@n-netteam" }),
    binding({ id: "netb-ow", localSession: "owner-a@ai", hubSeat: "ow-1@n-netteam" })];
  const all = [desk, ...team];
  const peersOf = (c) => c.calls.filter(([m, p]) => m === "GET" && /\/peers$/.test(p)).map(([, p]) => p);
  // Control: with no setting, the lead's binding wins (the test network), exactly as before.
  const c0 = fakeCore({ bindings: all });
  assert.equal((await createCoreNetwork({}, c0.deps).network()).network?.id, "netstage");
  // A network id: that network's bindings only, chosen by the usual rules (here the first by local session), never the lead's test one.
  const c1 = fakeCore({ bindings: all });
  const n1 = await createCoreNetwork({ networkBinding: "netteam" }, c1.deps).network();
  assert.equal(n1.network?.id, "netteam");
  assert.deepEqual(peersOf(c1), ["/api/network/bindings/netb-po/peers"]);
  // A binding id: exactly that binding.
  const c2 = fakeCore({ bindings: all });
  assert.equal((await createCoreNetwork({ networkBinding: "netb-ow" }, c2.deps).network()).network?.id, "netteam");
  assert.deepEqual(peersOf(c2), ["/api/network/bindings/netb-ow/peers"]);
  // Nothing matching (a binding gone, a mistyped id): said plainly, and no other network is read in its place.
  const c3 = fakeCore({ bindings: all });
  const gone = await createCoreNetwork({ networkBinding: "netb-nope" }, c3.deps).agents();
  assert.equal(gone.why, WHY.pinnedMissing); assert.equal(gone.notSetUp, true);
  assert.deepEqual(peersOf(c3), []);
});

test("unavailable: a revoked binding names its state and network; an unreachable hub keeps the last view's time; unread bindings before any read is 'not set up'", async () => {
  const ended = await createCoreNetwork({}, fakeCore({ bindings: [binding({ state: "revoked", updatedAt: "2026-12-06T07:40:00.000Z" })] }).deps).agents();
  assert.equal(ended.why, WHY.notActive); assert.deepEqual(ended.ended, { state: "revoked", network: { id: NET }, at: "2026-12-06T07:40:00.000Z" });
  let t = 1_000_000;
  const c = fakeCore(); const n = createCoreNetwork({}, { ...c.deps, now: () => t });
  assert.equal((await n.agents()).agents.length, 3);
  t += 20_000; c.state.peersStatus = 502;
  const down = await n.agents();
  assert.equal(down.why, WHY.unreachable); assert.equal(down.asOf, new Date(1_000_000).toISOString(), "as of the last good read");
  const c2 = fakeCore(); c2.state.bindingsStatus = 503;
  assert.equal((await createCoreNetwork({}, c2.deps).agents()).notSetUp, true);
});

test("the hub can't be read after a good read: the last good read's agents, stale and as of then, placed by that read; another network's why shows nothing old", async () => {
  let t = 1_000_000;
  const c = fakeCore(), n = createCoreNetwork({}, { ...c.deps, now: () => t });
  const good = await n.agents();
  assert.equal(good.stale, undefined);
  t += 20_000; c.state.peersStatus = 502;
  const down = await n.agents();
  assert.equal(down.why, WHY.unreachable); assert.equal(down.stale, true);
  assert.equal(down.asOf, new Date(1_000_000).toISOString());
  assert.deepEqual(down.agents.map((a) => [a.id, a.name]), good.agents.map((a) => [a.id, a.name]), "the same agents, same ids: never an empty list under 'as of'");
  assert.deepEqual(down.network, good.network); assert.equal(down.sentAs, good.sentAs);
  // Placement from that same read, past a fresh read's window: the ids, said stale, never a refusal that leaves the machines empty.
  t += 60_000;
  const m = n.matchSeats([ANSWERER, OTHER_LEAD]);
  assert.equal(m.known, true); assert.equal(m.stale, true); assert.equal(m.asOf, new Date(1_000_000).toISOString());
  assert.deepEqual(m.ids.sort(), good.agents.filter((a) => a.name === "qa-answerer" || a.machineKey === "ffff0000").map((a) => a.id).sort());
  // The hub back: fresh again, nothing stale.
  c.state.peersStatus = 200; t += 20_000;
  const back = await n.agents();
  assert.equal(back.stale, undefined); assert.equal(back.why, undefined);
  assert.equal(n.matchSeats([ANSWERER]).stale, undefined);
  // A why that isn't this network being unreachable (its binding ended since): nothing old is shown for it.
  c.state.bindings = [binding({ state: "revoked", updatedAt: "2026-12-06T07:40:00.000Z" })]; t += 20_000;
  const ended = await n.agents();
  assert.equal(ended.why, WHY.notActive); assert.deepEqual(ended.agents, []); assert.equal(ended.stale, undefined);
  // No good read ever: nothing to show, as before.
  const c3 = fakeCore(); c3.state.peersStatus = 502;
  const never = await createCoreNetwork({}, c3.deps).agents();
  assert.deepEqual(never.agents, []); assert.equal(never.stale, undefined);
});

test("send: Core's network request through the binding, the exact seat, a minted id; unknown retried once with the same id; refusals say so", async () => {
  const c = fakeCore(), n = createCoreNetwork({}, c.deps);
  const id = (await n.agents()).agents.find((a) => a.name === "qa-answerer").id;
  const r = await n.send(id, { text: "Summarize the open invoices.\nOne line each." });
  assert.equal(r.ok, true); assert.match(r.id, /^qitem-[0-9]{14}-[0-9a-f]{16}$/);
  const [m, p, b] = c.calls.find(([x]) => x === "POST");
  assert.equal(m, "POST"); assert.equal(p, "/api/network/bindings/netb-0001/requests");
  assert.deepEqual(Object.keys(b).sort(), ["body", "peer", "requestId", "summary"], "exactly the host's gated shape");
  assert.equal(b.peer, ANSWERER); assert.equal(b.requestId, r.id); assert.equal(b.summary, "Summarize the open invoices.");
  let tries = 0; const flaky = fakeCore({ post: (pp, bb) => (++tries === 1 ? { status: 503, body: null } : { status: 201, body: { localQitemId: bb.requestId, state: "sent" } }) });
  const fn = createCoreNetwork({}, flaky.deps), fid = (await fn.agents()).agents[1].id;
  assert.equal((await fn.send(fid, { text: "Hi" })).ok, true);
  const ids = flaky.calls.filter(([x]) => x === "POST").map(([, , bb]) => bb.requestId);
  assert.equal(ids.length, 2); assert.equal(ids[0], ids[1], "the retry uses the same id, so Core never sends twice");
  const lost = fakeCore({ post: () => ({ status: 503, body: null }) }), ln = createCoreNetwork({}, lost.deps);
  assert.equal((await ln.send((await ln.agents()).agents[1].id, { text: "Hi" })).unknown, true);
  const off = fakeCore({ post: () => ({ status: 409, body: { error: "binding_not_active" } }) }), on = createCoreNetwork({}, off.deps);
  assert.deepEqual(await on.send((await on.agents()).agents[1].id, { text: "Hi" }), { ok: false, why: WHY.notActive });
  assert.equal(off.calls.filter(([x]) => x === "POST").length, 1, "a refusal isn't retried");
  assert.deepEqual(await n.send("not-a-listed-id", { text: "Hi" }), { ok: false, why: WHY.unknownAgent });
  assert.equal((await n.send(id, { text: "  " })).ok, false);
});

test("requests and Sent: read back from Core's own rows, so leaving and coming back finds the original and its answer; no address on the page", async () => {
  const rows = [row("qitem-20261206073000-0123456789abcdef", ANSWERER, "Summarize the open invoices.\nOne line each."),
    row("qitem-20261206072000-fedcba9876543210", ANSWERER, "What changed today?", { state: "done", resolution: "Two invoices were paid.", tsUpdated: "2026-12-06T07:25:00.000Z", tsCreated: "2026-12-06T07:20:00.000Z" }),
    row("qitem-20261206071000-1111111111111111", OTHER_LEAD, "Hello other lead", { tsCreated: "2026-12-06T07:10:00.000Z" })];
  const c = fakeCore({ rows }), n = createCoreNetwork({}, c.deps);
  const id = (await n.agents()).agents.find((a) => a.name === "qa-answerer").id;
  const r = await n.requests(id);
  assert.deepEqual(r.requests.map((x) => [x.id, x.state, x.summary]), [["qitem-20261206073000-0123456789abcdef", "pending", "Summarize the open invoices."],
    ["qitem-20261206072000-fedcba9876543210", "done", "What changed today?"]]);
  assert.equal(r.requests[0].text, "Summarize the open invoices.\nOne line each.", "the request text without Core's header and footer");
  assert.equal(r.requests[1].answer, "Two invoices were paid."); assert.equal(r.requests[1].answeredAt, "2026-12-06T07:25:00.000Z");
  assert.ok(!JSON.stringify(r).includes("@n-") && !JSON.stringify(r).includes("hub.example.test"), "no hub address or URL on the page");
  const listed = c.calls.find(([m, p]) => m === "GET" && p.startsWith("/api/queue/list?"))[1];
  assert.deepEqual(new URLSearchParams(listed.split("?")[1]).getAll("tag"), ["network-direction:outbound", "network-binding:netb-0001", `network-peer:${ANSWERER}`]);
  const s = await n.sent();
  assert.deepEqual(s.sent.map((x) => [x.agentName, x.state, x.summary]), [["qa-answerer", "pending", "Summarize the open invoices."], ["qa-answerer", "done", "What changed today?"], ["workshop-lead", "pending", "Hello other lead"]]);
  assert.equal(s.sent[1].answerLength, "Two invoices were paid.".length);
  assert.ok(!JSON.stringify(s).includes("@n-"));
});

// The host: loaded by default when studio-ui.json has no network key; its one write is exactly the network request; a Core with no
// binding answers as before.
const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "op-bearer-test", workspace: "Bench box", lead: LEAD_LOCAL, owner: { name: "Maya" }, writes: true, appsRoot: null,
  roots: {}, origins: [], dataDir: null };
const chat = { handle: async (req, verb) => (verb === "roster" ? [200, { groups: [{ agents: [{ key: "agent-lead", seat: LEAD_LOCAL, runtime: "claude-code", logicalId: "lead", available: true, conversation: null, state: "running" }] }] }] : [200, {}]) };
async function serveCore(t, core, over = {}) {
  const fetchImpl = async (u, init = {}) => {
    const p = String(u).replace(CFG.daemon, "");
    const r = init.method === "POST" ? await core.deps.post(p, JSON.parse(init.body)) : await core.deps.get(p);
    return new Response(JSON.stringify(r.body), { status: r.status });
  };
  const cfg = { ...CFG, ...over };
  const h = await createHost(cfg, { fetchImpl, boxChat: chat }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  cfg.port = s.address().port;   // the host answers only at its own address (as host.test's serve)
  const base = `http://127.0.0.1:${s.address().port}`;
  return (p, init = {}) => fetch(base + p, { ...init, headers: { ...(init.method === "POST" ? { "content-type": "application/json", origin: base } : {}) } });
}

test("host: no network key loads the Core module; the page gets the network's id, sentAs and agents; a send goes through the one gated write", async (t) => {
  const core = fakeCore({ rows: [] }), get = await serveCore(t, core);
  const r = await (await get("/api/studio/network")).json();
  assert.deepEqual(r.network, { name: "Bench", id: NET }); assert.equal(r.sentAs, "workshop-lead");
  assert.deepEqual(r.agents.map((a) => a.name), ["workshop-lead", "qa-answerer", "workshop-lead"]);
  const info = await (await get("/api/studio/info")).json();
  assert.equal(info.network, true, "info and the routes agree");
  assert.equal(info.networkName, "Bench", "the bound network by name, so the menu can say it for anyone who opens this Studio");
  const id = r.agents[1].id;
  const sent = await (await get(`/api/studio/network/${id}/requests`, { method: "POST", body: JSON.stringify({ text: "Summarize the open invoices." }) })).json();
  assert.equal(sent.ok, true);
  const post = core.calls.find(([m]) => m === "POST");
  assert.equal(post[1], "/api/network/bindings/netb-0001/requests"); assert.equal(post[2].peer, ANSWERER);
});

test("host: a Core with no network binding answers exactly as with no module (notSetUp, 404s)", async (t) => {
  const get = await serveCore(t, fakeCore({ bindings: [] }));
  const list = await get("/api/studio/network");
  assert.equal(list.status, 200); assert.equal((await list.json()).notSetUp, true);
  assert.equal((await get("/api/studio/network/abc/requests")).status, 404);
  assert.equal((await get("/api/studio/network/abc/requests", { method: "POST", body: JSON.stringify({ text: "Hi" }) })).status, 404);
  assert.equal((await get("/api/studio/network/sent")).status, 404);
  assert.notEqual((await (await get("/api/studio/info")).json()).network, true);
});

test("network: false is a Studio with no network: an ENDED binding Core still lists reads 'not set up', never 'isn't active … Reconnect'", async (t) => {
  const ended = () => fakeCore({ bindings: [binding({ state: "revoked", updatedAt: "2026-12-11T15:30:00.000Z" })] });
  // Through the config file, as a box boots (loadConfig had turned false into null, so the host still discovered Core's binding).
  const file = (o) => { const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "netcfg-")), "studio-ui.json"); fs.writeFileSync(f, JSON.stringify({ port: 9440, daemon: CFG.daemon, workspace: "Fleet", lead: LEAD_LOCAL, owner: { name: "Maya" }, roots: {}, ...o })); return f; };
  const loaded = loadConfig(file({ network: false }), {}, { log: () => {} });
  assert.equal(loaded.network, false, "the file's false survives loading");
  assert.equal(loadConfig(file({}), {}, { log: () => {} }).network, null, "no key: null, as before");
  const off = ended(), get = await serveCore(t, off, { network: loaded.network });
  const list = await get("/api/studio/network");
  assert.equal(list.status, 200);
  const body = await list.json();
  assert.equal(body.notSetUp, true); assert.notEqual(body.why, WHY.notActive);
  assert.equal(JSON.stringify(body).includes("isn't active"), false);
  assert.equal((await get("/api/studio/network/sent")).status, 404);
  assert.notEqual((await (await get("/api/studio/info")).json()).network, true, "the menu and People say no network, not Not connected");
  assert.equal(off.calls.some(([m, p]) => m === "GET" && /\/peers$/.test(p)), false, "nothing read through a binding");
  // A Studio that really was on a network (no network key) keeps today's line.
  const was = await serveCore(t, ended());
  assert.equal((await (await was("/api/studio/network")).json()).why, WHY.notActive);
  // A local Studio with Core enrolled somewhere: network: false lists none of the enrollments either.
  const enrolled = () => fakeCore({ bindings: [binding({ state: "revoked" })], installations: [{ id: "inst1", site: "https://app-rebuild-test.rigs.example" }] });
  const desk = await serveCore(t, enrolled(), { network: false, frontDoor: "desk" });
  const di = await (await desk("/api/studio/info")).json();
  assert.notEqual(di.network, true, "no network, even with an enrollment");
  assert.equal("networks" in di, false, "the menu lists no network");
  const deskOn = await (await (await serveCore(t, enrolled(), { frontDoor: "desk" }))("/api/studio/info")).json();
  assert.equal(deskOn.network, true, "without the key the Studio still lists its enrollment, as before");
});

// The page: who a request comes from, the wrong network, same-named agents, the last view's time. The words are pinned exactly.
import { NWORDS } from "../web/places/agents/network-words.mjs";
import { threadItem as threadItemTpl } from "../web/places/agents/index.mjs";
import { buildModel, LWORDS } from "../web/places/agents/locations.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

test("words: sent as the lead, From <lead>, word for word", () => {
  assert.equal(NWORDS.sentAs("qa-answerer", "workshop-lead"), "qa-answerer sees this from workshop-lead, your team's lead agent.");
  assert.equal(NWORDS.fromLead("workshop-lead", "07:30"), "From workshop-lead · 07:30");
  // The hub out of reach: the outage line; any other why keeps its own words.
  assert.equal(NWORDS.asOf("The network isn't reachable right now.", "7:30 AM"), "Can't reach the network right now. Showing it as of 7:30 AM.");
  assert.equal(NWORDS.asOf("The network isn't reachable right now.", ""), "Can't reach the network right now.");
  assert.equal(NWORDS.asOf("Core's answer couldn't be read.", "7:30 AM"), "Core's answer couldn't be read. Showing the list as of 7:30 AM.");
  const html = toHtml(threadItemTpl({ id: "q1", summary: "Hi", state: "pending", direction: "sent", at: "2026-12-06T07:30:00Z" }, "qa-answerer", "", "", null, "workshop-lead"));
  assert.match(html, />From workshop-lead · /, "a sent row through Core's binding says whose it is");
  assert.match(toHtml(threadItemTpl({ id: "q1", summary: "Hi", state: "pending", direction: "sent", at: "2026-12-06T07:30:00Z" }, "x")), />You · /, "without it, as before");
});


test("Locations: same-named agents apart by when, or a short id; a failed read after a good one says as of when", () => {
  const net = { network: { id: NET, name: "Bench" }, agents: [{ id: "a1", name: "workshop-lead", app: "openrig", machineKey: "ffff0000" }, { id: "a2", name: "qa-answerer", app: "openrig" },
    { id: "a3", name: "workshop-lead", app: "openrig", machineKey: "0000aaaa", connection: "disconnected", disconnectedAt: "2026-12-05T16:30:00.000Z" },
    { id: "a4", name: "workshop-lead", app: "openrig", tellApart: "#a4xx" }] };
  const right = buildModel({ hereName: "box", net, owner: true });
  const names = right.rows.filter((r) => r.net).map((r) => r.name);
  assert.ok(names.includes("workshop-lead"), "the live one, once the others are told apart, by its name");
  assert.ok(names.some((n) => /^workshop-lead · disconnected \S/.test(n)), "a removed machine's lead by when it disconnected");
  // Removed leads that all disconnected "yesterday" read apart by their time, and any still alike by a short id.
  const four = { network: { id: NET, name: "Bench" }, agents: ["16:30", "18:30", "18:30", "22:30"].map((t, i) => ({ id: `a${i}bcdefgh`, name: "workshop-lead", app: "openrig",
    connection: "disconnected", disconnectedAt: `2026-12-05T${t}:00.000Z` })) };
  const fourNames = buildModel({ hereName: "box", net: four, owner: true }).rows.filter((r) => r.net).map((r) => r.name);
  assert.equal(new Set(fourNames).size, 4, `four distinct names: ${fourNames.join(" | ")}`);
  assert.ok(fourNames.every((n) => /^workshop-lead · disconnected .+\d/.test(n)), "each carries its time");
  assert.ok(names.includes("workshop-lead · #a4xx"), "else the module's short id");
  assert.ok(names.includes("qa-answerer"), "a unique name carries nothing");
  assert.ok(!names.some((n) => /ws-|@/.test(n)), "never a seat fragment or address");
  // With the last good read's list shown (stale): as of then. With nothing shown, never a list it doesn't show.
  const stale = buildModel({ hereName: "box", net: { network: { id: NET, name: "Bench" }, agents: [{ id: "a1", name: "qa-answerer", app: "openrig" }], why: "The network isn't reachable right now.", asOf: "2026-12-06T07:30:00.000Z", stale: true }, owner: true });
  assert.ok(stale.notes.some((n) => /^Can't reach the network right now\. Showing it as of /.test(n)), "the outage line");
  const empty = buildModel({ hereName: "box", net: { network: { id: NET, name: "Bench" }, agents: [], why: "The network isn't reachable right now.", asOf: "2026-12-06T07:30:00.000Z" }, owner: true });
  assert.ok(empty.notes.includes("Can't reach the network right now."), "nothing kept: the outage line alone");
  assert.ok(LWORDS);
});




import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { attachHost } from "../server/host.mjs";

// Work shows a request this Studio sent as its task, the agent it went to and the request alone; the
// composer's "Waiting" goes once its request has an outcome.
import { toItem } from "../server/places/lib/items.mjs";
import { requestsEnded } from "../web/places/agents/index.mjs";
import { netFromWords } from "../web/places/work/view.mjs";
test("Work: an outbound network row reads as its task, Sent to <agent> through the network, with no hub URL, command or daemon", () => {
  const q = row("qitem-20261206073000-0123456789abcdef", ANSWERER, "What is the capital of Australia?", { state: "done", resolution: "Canberra." });
  const i = toItem(q, { who: { netName: (s) => (s === ANSWERER ? "bench-answer" : null) } });
  assert.equal(i.title, "What is the capital of Australia?");
  assert.deepEqual(i.network, { from: null, to: "bench-answer" });
  assert.equal(netFromWords(i.network), "Sent to bench-answer through the network");
  assert.equal(i.body, "What is the capital of Australia?");
  assert.equal(i.assignee.kind, "agent"); assert.equal(i.assignee.name, "bench-answer");
  const j = JSON.stringify(i);
  assert.ok(!j.includes("hub.example.test") && !j.includes("rig queue show") && !j.includes("daemon") && !j.includes("@n-"), j);
  assert.equal(toItem(q, { who: {} }).network.to, "qa-answerer", "no roster read: the seat's own name, never the address");
  assert.equal(netFromWords({ from: "x" }), "From x via the network", "inbound words unchanged");
});
test("composer: Waiting ends when its own request is answered, failed or withdrawn; not for another request", () => {
  assert.equal(requestsEnded([{ id: "q1", state: "pending" }], "q1"), false);
  assert.equal(requestsEnded([{ id: "q1", state: "done" }], "q1"), true);
  assert.equal(requestsEnded([{ id: "q2", state: "done" }], "q1"), false);
  assert.equal(requestsEnded(null, "q1"), false);
});

// The network's default label for an owner's agents is "<name> (the network owner's agent)": People shows that owner as a person.
import { peopleOf } from "../web/places/people/index.mjs";
test("People: the network's 'the network owner's agent' shows its owner as a person", () => {
  const net = { network: { id: NET, name: "" }, agents: [{ id: "h1", name: "helper-lead (the network owner's agent)", app: "openrig" }] };
  const model = buildModel({ hereName: "box", net, owner: false });
  assert.deepEqual(peopleOf({ model, you: { name: "Sam" } }).map((p) => p.name), ["Sam", "The network owner"]);
});

// A send to a disconnected agent is kept by the hub until it reconnects, and the page says so.
import { offlineLine } from "../web/places/agents/index.mjs";
test("composer: a disconnected agent's line says a request waits for its reconnect (the hub's own sentence first); nothing when connected", () => {
  assert.equal(offlineLine({ connection: "disconnected" }, "helper-lead"), "helper-lead isn't connected now. A request waits until it reconnects.");
  assert.equal(offlineLine({ connection: "disconnected", unavailable: "helper-lead hasn't been connected since 8:35 AM." }, "x"), "helper-lead hasn't been connected since 8:35 AM.");
  assert.equal(offlineLine({ connection: null }, "x"), "");
});

// One machine, one place for its agents: given each machine's hub seats, this host turns them into the module's agent ids.
test("host: POST /api/studio/network/machines turns each machine's seats into the agent ids the page has; never a seat it wasn't sent", async (t) => {
  const get = await serveCore(t, fakeCore());
  const agents = (await (await get("/api/studio/network")).json()).agents;
  const idOf = (name, i = 0) => agents.filter((a) => a.name === name)[i].id;
  const ask = async (machines) => (await get("/api/studio/network/machines", { method: "POST", body: JSON.stringify({ machines }) })).json();
  const r = await ask([{ id: "insmac", seats: [ANSWERER, "nobody@n-elsewhere"] }, { id: "wspffff0000rest", seats: [OTHER_LEAD] }, { id: "bad id!", seats: [GONE_LEAD] }]);
  assert.deepEqual(r, { machineOf: { [idOf("qa-answerer")]: "insmac", [idOf("workshop-lead", 0)]: "wspffff0000rest" } });
  assert.ok(!JSON.stringify(r).includes("@"), "no seat in the answer");
  // This Studio's own lead is never a network agent of a machine (own seats stay local).
  assert.deepEqual(await ask([{ id: "wspabcd1234rest", seats: [LEAD_HUB] }]), { machineOf: {} });
  assert.deepEqual(await ask("not a list"), { machineOf: {} });
  // One agent, two machines naming it (a stale list): the first machine keeps it, so it's listed once.
  assert.deepEqual(await ask([{ id: "insmac", seats: [ANSWERER] }, { id: "insother", seats: [ANSWERER] }]), { machineOf: { [idOf("qa-answerer")]: "insmac" } });
});

test("host: the hub unreachable after a good read: GET /api/studio/network says stale with the last good agents and asOf; the machines route places them, stale", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-06T13:59:00Z") });
  const core = fakeCore(), get = await serveCore(t, core);
  const good = await (await get("/api/studio/network")).json();
  assert.equal(good.stale, undefined);
  core.state.peersStatus = 502; t.mock.timers.tick(61_000);
  const down = await (await get("/api/studio/network")).json();
  assert.equal(down.why, WHY.unreachable); assert.equal(down.stale, true); assert.equal(down.asOf, "2026-12-06T13:59:00.000Z");
  assert.deepEqual(down.agents.map((a) => a.id), good.agents.map((a) => a.id), "the page gets the list its note promises");
  const r = await (await get("/api/studio/network/machines", { method: "POST", body: JSON.stringify({ machines: [{ id: "insmac", seats: [ANSWERER] }] }) })).json();
  assert.deepEqual(r, { machineOf: { [good.agents.find((a) => a.name === "qa-answerer").id]: "insmac" }, stale: true, asOf: "2026-12-06T13:59:00.000Z" });
});


test("Locations with the network's agents: this machine and where they run, no blank and no 'couldn't read'", () => {
  const net = { network: { id: NET, name: "Bench" }, agents: [{ id: "a1", name: "mac-lead", app: "openrig" }] };
  const after = buildModel({ hereName: "box", net, owner: true });
  assert.deepEqual(after.locations.map((l) => [l.key, l.why, l.rows.length]), [["here", "", 0], ["elsewhere", "", 1]]);
  assert.ok(!after.notes.some((n) => /Couldn't read/.test(n)));
});









// Two agents, one name (this box's lead and the rig's agent are both "workshop-lead", so the item's
// history read "Pending by workshop-lead · … · Done by workshop-lead"). Anywhere flat, "<agent> · <machine>".
test("same name: a work item names this Studio's own agent by this machine; the composer says the network name once", async () => {
  const { sameNameOf } = await import("../web/places/work/index.mjs");
  const { historyRuns } = await import("../web/places/work/view.mjs");
  const { sentAsLine } = await import("../web/places/agents/index.mjs");
  const { networkToTitle } = await import("../server/places/lib/items.mjs");
  const agents = new Map([["workshop-lead@hosted", { name: "workshop-lead" }]]);
  const ctx = { workspace: "General team" };
  const item = { network: { from: null, to: "workshop-lead", toId: "a1" } };
  assert.deepEqual(await sameNameOf(item, agents, ctx), { name: "workshop-lead", net: "workshop-lead", here: "workshop-lead · General team", dir: "to" });
  assert.equal(await sameNameOf({ network: { from: null, to: "bench-answer", toId: "a2" } }, agents, ctx), null, "no collision: names as they are");
  // History: which doer is the network's (net) and which is ours.
  const d = (state, actor) => ({ state, at: "2026-12-06T13:00:00Z", by: true, actor, provenance: actor === "daemon@kernel" ? null : "transport:v1" });
  const runs = historyRuns([{ ...d("pending", { kind: "agent", name: "workshop-lead", address: "workshop-lead@hosted" }) }, d("done", "daemon@kernel")], { network: item.network }, { reason: "no-follow-on" });
  assert.deepEqual(runs.map((r) => [r.label, r.who, r.net === true]), [["Pending", "workshop-lead", false], ["Done", "workshop-lead", true]]);
  const { historyWho } = await import("../web/places/work/index.mjs");
  const same = await sameNameOf(item, agents, ctx);
  assert.deepEqual(runs.map((r) => historyWho(r, same)), ["workshop-lead · General team", "workshop-lead"],
    "Pending by this box's lead, Done by the network's agent: two agents, never one asking and answering itself");
  assert.deepEqual(runs.map((r) => historyWho(r, null)), ["workshop-lead", "workshop-lead"], "no collision: as recorded");
  // The composer, word for word.
  assert.equal(sentAsLine("workshop-lead", "workshop-lead-2", "workshop-lead@hosted", "Bench"),
    "workshop-lead sees this from your team's lead agent, workshop-lead, which is called workshop-lead-2 on Bench.");
  assert.equal(sentAsLine("bench-answer", "workshop-lead", "workshop-lead@hosted", "Bench"), "bench-answer sees this from workshop-lead, your team's lead agent.");
  // The item carries the agent's id through the host's lookup (never the seat).
  const t = networkToTitle(`To workshop-lead@${RIG} via network hub: Which database?`, { netName: () => "workshop-lead", netId: () => "a1" });
  assert.deepEqual([t.to, t.toId], ["workshop-lead", "a1"]);
  assert.equal("toId" in networkToTitle(`To x@${RIG} via network hub: Hi`, { netName: () => "x", netId: () => "not ok!" }), false);
});

// Network agents on a box, through the model the pages draw from.
import { stateOf as rowState, needsLook as rowNeedsLook } from "../web/places/agents/locations.mjs";
import { cardMeta } from "../web/places/agents/views.mjs";
import { hhmm as clock } from "../web/places/agents/machines.mjs";

const WALK_NET = (over = {}) => ({ network: { id: NET, name: "Bench" }, agents: [
  { id: "a1", name: "benchhelper-lead", app: "openrig", checkedInAt: "2026-12-06T13:58:00.000Z" },
  { id: "a2", name: "bench-answer", app: "openrig", checkedInAt: "2026-12-06T13:58:00.000Z" },
  { id: "a3", name: "workshop-lead", app: "openrig", checkedInAt: "2026-12-06T13:58:00.000Z" },
  { id: "a4", name: "wren", app: "chatgpt", lastCallAt: "2026-12-06T13:50:00.000Z" }], ...over });



test("network agents: an agent OpenRig runs, silent for more than 10 minutes, is 'Last seen <t>' grouped as a disconnect, never 'Idle since'; a chat app stays Idle", async () => {
  const now = Date.parse("2026-12-06T14:05:00Z");
  const core = rowState({ kind: "", net: true, last: "2026-12-06T02:12:00.000Z", app: "openrig" }, now);
  assert.equal(core.kind, "disconnected"); assert.equal(core.cls, "offline"); assert.equal(core.words, "Last seen 11 hours ago"); assert.ok(!/Idle/.test(core.words));
  // The header and About answer "when did I last hear from it?" in one style: an evening check-in seen after midnight is "2 hours ago" in
  // both, never "Last seen yesterday" beside "Last check-in 2 hours ago".
  const { agoWords } = await import("../web/shell/times.mjs");
  const late = "2026-12-06T23:20:00.000Z", after = Date.parse("2026-12-07T01:20:00Z");
  assert.equal(rowState({ kind: "", net: true, last: late, app: "openrig" }, after).words, `Last seen ${agoWords(late, after)}`);
  assert.equal(agoWords(late, after), "2 hours ago");
  assert.equal(rowState({ kind: "", net: true, last: "2026-12-06T14:00:00.000Z", app: "openrig" }, now).kind, "active", "heard from in ten minutes: Active");
  assert.equal(rowState({ kind: "", net: true, last: "2026-12-06T02:12:00.000Z", app: "chatgpt" }, now).kind, "idle", "a chat app calls only when used: Idle");
  assert.equal(rowState({ kind: "", net: true, last: "2026-12-06T02:12:00.000Z", app: "openrig", connection: "disconnected" }, now).words, "Disconnected", "a disconnect keeps its own word");
  assert.equal(rowNeedsLook({ needsMe: false, stuck: false, kind: core.kind, last: "2026-12-06T02:12:00.000Z" }, now), true, "Needs a look for a day, then Offline");
});




test("network agents: 'Showing the list as of <t>' only when that list is shown (a stale read); a why with no list says the why alone", () => {
  const ended = buildModel({ hereName: "General team", net: { network: { id: NET }, agents: [], why: WHY.notActive, asOf: "2026-12-06T13:59:00.000Z" }, owner: true });
  assert.ok(ended.notes.includes(WHY.notActive)); assert.ok(!ended.notes.some((n) => /Showing the list/.test(n)), "nothing promised that isn't there");
  const stale = buildModel({ hereName: "General team", net: WALK_NET({ why: WHY.unreachable, asOf: "2026-12-06T13:59:00.000Z", stale: true }), owner: true });
  assert.ok(stale.notes.some((n) => /^Can't reach the network right now\. Showing it as of /.test(n)), "the outage line");
});

test("a stale match (the last good roster) is for placing greyed agents only: Needs and Follow treat it as unknown, as before", () => {
  const src = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  const rel = src.slice(src.indexOf("const networkRelationships = (addresses) => {"), src.indexOf("const networkRelationships = (addresses) => {") + 900);
  assert.match(rel, /if \(r\?\.known === true && r\.stale !== true\) return \{ networkIds:/);
  const readme = fs.readFileSync(new URL("../modules/network/README.md", import.meta.url), "utf8");
  assert.match(readme, /Only machine placement \(`POST \/api\/studio\/network\/machines`\) uses a stale match/);
});

// An inbound network item whose sender has this box's lead's name: the assignee reads by this machine, the sender as the network names it.
test("same name, received: this Studio's own assignee by this machine; the item carries the sender's id from Core's connector row", async () => {
  const { sameNameOf } = await import("../web/places/work/index.mjs");
  const { networkTitle } = await import("../server/places/lib/items.mjs");
  const { netFromWords } = await import("../web/places/work/view.mjs");
  // Core's connector row (network-connector.ts): qitem-net-<20 hex>, from daemon@kernel, "From <seat> via network hub: <task>".
  const row = { qitemId: "qitem-net-00000000000000000007", sourceSession: "daemon@kernel", destinationSession: "workshop-lead@hosted", state: "pending",
    summary: `From workshop-lead@${RIG} via network hub: Which database?`, body: "Which database?", tags: [], tsCreated: "2026-12-06T14:19:00.000Z", tsUpdated: "2026-12-06T14:19:00.000Z" };
  const who = { netName: (s) => (s === `workshop-lead@${RIG}` ? "workshop-lead" : null), netId: (s) => (s === `workshop-lead@${RIG}` ? "a1" : null) };
  const item = toItem(row, { who });
  assert.deepEqual(item.network, { from: "workshop-lead", fromId: "a1" }, "the sender's id, never its seat");
  assert.ok(!JSON.stringify(item).includes("@n-"));
  assert.equal("fromId" in networkTitle(`From x@${RIG} via network hub: Hi`, { netName: () => "x", netId: () => "not ok!" }), false, "a bad id isn't carried");
  const agents = new Map([["workshop-lead@hosted", { name: "workshop-lead" }]]);
  const ctx = { workspace: "General team" };
  const same = await sameNameOf(item, agents, ctx);
  assert.deepEqual(same, { name: "workshop-lead", net: "workshop-lead", here: "workshop-lead · General team", dir: "from" });
  assert.equal(netFromWords({ ...item.network, [same.dir]: same.net }), "From workshop-lead via the network");
  assert.equal(await sameNameOf({ network: { from: "bench-answer", fromId: "a2" } }, agents, ctx), null, "no collision: as recorded");
  // The item page: "Assigned to" our own lead by this machine (never the same words twice).
  const src = fs.readFileSync(new URL("../web/places/work/index.mjs", import.meta.url), "utf8");
  assert.match(src, /netFromWords\(same \? \{ \.\.\.i\.network, \[same\.dir\]: same\.net \} : i\.network\)/);
  assert.match(src, /same && agent\.name === same\.name \? \(same\.dir === "to" \? same\.net : same\.here\) : agent\.name/);
});

test("a send while the network can't be reached: refused as unreachable, nothing sent; the composer says the outage line", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-06T15:08:00Z") });
  const core = fakeCore(), get = await serveCore(t, core);
  const id = (await (await get("/api/studio/network")).json()).agents.find((a) => a.name === "qa-answerer").id;
  core.state.peersStatus = 502; t.mock.timers.tick(61_000);
  const r = await get(`/api/studio/network/${id}/requests`, { method: "POST", body: JSON.stringify({ text: "Which database?" }) });
  assert.equal(r.status, 409);
  assert.deepEqual(await r.json(), { ok: false, why: WHY.unreachable, unreachable: true });
  assert.equal(core.calls.filter(([m]) => m === "POST").length, 0, "nothing reached Core's send");
  assert.equal(NWORDS.notSentUnreachable("Bench"), "Not sent. Bench can't be reached right now. Your message is still here, so try again.");
  assert.equal(NWORDS.notSentUnreachable(""), "Not sent. The network can't be reached right now. Your message is still here, so try again.");
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /else if \(r\.ok === false\) failed\(r\.unreachable === true \? NWORDS\.notSentUnreachable\(networkName\) : String\(r\.why \?\? ""\)\);/);
});

test("the agents table fits a 390 px screen: fixed layout at phone width, long names and states wrap (State was clipped at 398 px)", () => {
  const css = fs.readFileSync(new URL("../web/shell/studio.css", import.meta.url), "utf8");
  assert.match(css, /openrig-shell\[narrow\] \.v2-table\{table-layout:fixed;width:100%\}/);
  assert.match(css, /openrig-shell\[narrow\] \.v2-table :is\(td,th\)\{overflow-wrap:anywhere\}/);
  assert.match(css, /openrig-shell\[narrow\] \.v2-table \.v2-state\{white-space:normal\}/);
});

test("an ENDED binding names no network for the menu (it says Not connected); a live binding during a hub outage keeps its name", async (t) => {
  const ended = fakeCore({ bindings: [binding({ state: "revoked", updatedAt: "2026-12-06T15:30:00.000Z" })] });
  const g1 = await serveCore(t, ended);
  const i1 = await (await g1("/api/studio/info")).json();
  assert.equal(i1.network, true, "it was on a network: the page says so, as before");
  assert.equal("networkName" in i1, false, "no live connection: no name, so the menu reads Not connected");
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-06T15:08:00Z") });
  const live = fakeCore(), g2 = await serveCore(t, live);
  await g2("/api/studio/network");
  live.state.peersStatus = 502; t.mock.timers.tick(61_000);
  assert.equal((await (await g2("/api/studio/info")).json()).networkName, "Bench", "still on Bench; the page says the network can't be reached");
});

// Local work during a network outage.
test("outage: the hub out of reach after a good read: this machine's own Sent and requests still show, as of then; a send is still refused", async () => {
  let t = 1_000_000;
  const rows = [row("qitem-20261206073000-0123456789abcdef", ANSWERER, "Summarize the open invoices.")];
  const c = fakeCore({ rows }), n = createCoreNetwork({}, { ...c.deps, now: () => t });
  const id = (await n.agents()).agents.find((a) => a.name === "qa-answerer").id;
  t += 20_000; c.state.peersStatus = 502;
  const r = await n.requests(id);
  assert.deepEqual(r.requests.map((x) => x.id), ["qitem-20261206073000-0123456789abcdef"], "the history that's on this machine, never an empty list");
  assert.deepEqual([r.stale, r.why, r.asOf], [true, WHY.unreachable, new Date(1_000_000).toISOString()]);
  const s = await n.sent();
  assert.deepEqual(s.sent.map((x) => [x.agentName, x.agentId]), [["qa-answerer", id]]); assert.deepEqual([s.stale, s.why], [true, WHY.unreachable]);
  const posts = c.calls.filter(([m]) => m === "POST").length;
  assert.deepEqual(await n.send(id, { text: "x" }), { ok: false, why: WHY.unreachable, unreachable: true }, "the refusal stands");
  assert.equal(c.calls.filter(([m]) => m === "POST").length, posts, "nothing sent");
  // An ended binding is another network's state: nothing old (lastGood's same-network rule).
  c.state.bindings = [binding({ state: "revoked" })]; t += 20_000;
  assert.deepEqual((await n.sent()).sent, []); assert.deepEqual((await n.requests(id)).requests, []);
  // No good read ever: nothing old to show, as before.
  const c2 = fakeCore({ rows }); c2.state.peersStatus = 502;
  assert.deepEqual((await createCoreNetwork({}, c2.deps).sent()).sent, []);
});

test("outage: one hub read at a time, and a failed one kept briefly, so a hanging hub costs one wait, not one per caller", async () => {
  let t = 1_000_000, release = () => {};
  const c = fakeCore(), get0 = c.deps.get;
  let peers = 0, hang = false;
  const get = async (p) => { if (p.endsWith("/peers")) { peers++; if (hang) await new Promise((r) => { release = r; }); } return get0(p); };
  const n = createCoreNetwork({}, { ...c.deps, get, now: () => t });
  await n.agents(); assert.equal(peers, 1);
  t += 20_000; hang = true; c.state.peersStatus = 502;
  const all = Promise.all([n.agents(), n.network(), n.sent()]);
  await new Promise((r) => setTimeout(r, 10)); assert.equal(peers, 2, "three callers, one hub read in flight"); release(); await all;
  hang = false; t += 1_000;
  await n.agents(); await n.network(); assert.equal(peers, 2, "a failed read is kept a few seconds");
  t += 6_000; await n.agents(); assert.equal(peers, 3, "then read again");
  c.state.peersStatus = 200; t += 6_000; assert.equal((await n.agents()).stale, undefined, "back: fresh");
});

test("outage: presence() says whether this Studio has a network from Core's own binding, never waiting on the hub", async () => {
  const c = fakeCore(), get0 = c.deps.get; let peers = 0;
  const n = createCoreNetwork({}, { ...c.deps, get: async (p) => { if (p.endsWith("/peers")) peers++; return get0(p); } });
  assert.equal((await n.presence()).network.id, NET); assert.equal(peers, 0, "no hub read");
  await n.agents(); assert.equal((await n.presence()).network.name, "Bench", "the name from a good read of the same network");
  c.state.bindings = []; assert.equal((await n.presence()).notSetUp, true);
  c.state.bindings = [binding({ state: "revoked" })]; assert.equal((await n.presence()).why, WHY.notActive);
});

test("outage, host: a hub that hangs never takes the network off info for the visit, and info answers within one short wait", async (t) => {
  const core = fakeCore({ rows: [] }), get0 = core.deps.get;
  let hang = true; const held = [];
  core.deps.get = async (p) => { if (hang && p.endsWith("/peers")) await new Promise((r) => held.push(r)); return get0(p); };
  t.after(() => { hang = false; for (const r of held) r(); });
  const get = await serveCore(t, core);
  const t0 = Date.now(), info = await (await get("/api/studio/info")).json(), took = Date.now() - t0;
  assert.equal(info.network, true, "this Studio has a network: Core's own binding says so");
  assert.ok(took < 2500, `one short wait, not two in a row (${took} ms)`);
});

test("outage: a send Core saved but the hub didn't confirm is that request (its id, saved), never a draft to send again; no answer from Core stays unknown", async () => {
  let n = 0;
  const c = fakeCore({ post: (p, b) => { n++; return { status: 201, body: { localQitemId: b.requestId, peer: b.peer, state: "unknown", message: "hub didn't answer" } }; } });
  const net = createCoreNetwork({}, c.deps);
  const id = (await net.agents()).agents.find((a) => a.name === "qa-answerer").id;
  const r = await net.send(id, { text: "Summarize the open invoices." });
  assert.equal(r.unknown, true); assert.equal(r.saved, true); assert.match(r.id, /^qitem-\d{14}-[0-9a-f]{16}$/);
  const posts = c.calls.filter(([m]) => m === "POST");
  assert.equal(posts.length, 2, "retried once"); assert.equal(posts[0][2].requestId, posts[1][2].requestId, "with the same id");
  assert.equal(r.id, posts[0][2].requestId);
  const c2 = fakeCore({ post: () => null }), net2 = createCoreNetwork({}, c2.deps);
  const id2 = (await net2.agents()).agents.find((a) => a.name === "qa-answerer").id;
  const r2 = await net2.send(id2, { text: "x" });
  assert.deepEqual([r2.unknown, r2.saved, r2.id], [true, undefined, undefined], "Core didn't answer: nothing known");
});

test("outage, host: the saved-but-unconfirmed send reaches the page as {unknown, saved, id}", async (t) => {
  const core = fakeCore({ post: (p, b) => ({ status: 201, body: { localQitemId: b.requestId, peer: b.peer, state: "unknown" } }) }), get = await serveCore(t, core);
  const id = (await (await get("/api/studio/network")).json()).agents.find((a) => a.name === "qa-answerer").id;
  const r = await (await get(`/api/studio/network/${id}/requests`, { method: "POST", body: JSON.stringify({ text: "Summarize the open invoices." }) })).json();
  assert.equal(r.unknown, true); assert.equal(r.saved, true); assert.equal(r.id, core.calls.find(([m]) => m === "POST")[2].requestId);
});

test("info reports hub loss and recovery on the first tick, keeping the local binding as authority", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-06T15:00:00Z") });
  const core = fakeCore(), get0 = core.deps.get;
  core.deps.get = async p => { if (p.endsWith("/peers")) await new Promise(r => setTimeout(r, 10)); return get0(p); };
  const get = await serveCore(t, core);
  await get("/api/studio/network");
  core.state.peersStatus = 502; t.mock.timers.tick(20000);
  const lost = await (await get("/api/studio/info")).json();
  assert.equal(lost.network, true);
  assert.equal(lost.networkUnreachable, true, "this tick waits briefly for its own hub check");
  core.state.peersStatus = 200; t.mock.timers.tick(20000);
  const back = await (await get("/api/studio/info")).json();
  assert.equal(back.network, true);
  assert.equal("networkUnreachable" in back, false, "no extra tick showing the previous failure");
});

test("host: Core's binding read hanging past info's wait is said unread (core), never 'no network'", async (t) => {
  const core = fakeCore({ rows: [] }), get0 = core.deps.get; let hang = true; const held = [];
  core.deps.get = async (p) => { if (hang && p === "/api/network/bindings") await new Promise((r) => held.push(r)); return get0(p); };
  t.after(() => { hang = false; for (const r of held) r(); });
  const get = await serveCore(t, core);
  const info = await (await get("/api/studio/info")).json();
  assert.ok(info.networkUnread.includes("core"), JSON.stringify(info.networkUnread));   // the enrollment read waits on the same Core: desk too
});

// A slow hub: one that HANGS after a good read never makes Sent, a network agent's requests or the
// agent list wait for it. They answer from the kept roster after a short wait, a fresh read runs behind, and once that read fails they say
// stale; a refusal is still answered as it is, at once.
test("slow hub: a hanging hub after a good read answers from the kept roster after a short wait, never the hub's whole timeout", async () => {
  let t = 1_000_000, hang = false; const held = [];
  const rows = [row("qitem-20261206073000-0123456789abcdef", ANSWERER, "Summarize the open invoices.")];
  const c = fakeCore({ rows }), get0 = c.deps.get;
  const get = async (p) => { if (hang && p.endsWith("/peers")) await new Promise((r) => held.push(r)); return get0(p); };
  const n = createCoreNetwork({}, { ...c.deps, get, now: () => t, quickMs: 20 });
  const id = (await n.agents()).agents.find((a) => a.name === "qa-answerer").id;
  t += 20_000; hang = true;
  const t0 = Date.now();
  const [agents, sent, reqs] = await Promise.all([n.agents(), n.sent(), n.requests(id)]);
  assert.ok(Date.now() - t0 < 500, `answered from what's known (${Date.now() - t0} ms), not the hub's timeout`);
  assert.ok(agents.agents.length > 0 && sent.sent.length === 1 && reqs.requests.length === 1);
  assert.equal(held.length, 1, "one hub read behind, shared");
  // That read fails (Core's bound): now it's said stale, as of the last good read.
  c.state.peersStatus = 502; for (const r of held.splice(0)) r(); await new Promise((r) => setTimeout(r, 5));
  hang = false;
  const after = await n.agents();
  assert.deepEqual([after.stale, after.why], [true, WHY.unreachable]);
});

test("slow hub: later readers share the current flight's spent quick wait", async (t0) => {
  let clock = 1_000_000, hang = false; const held = [];
  const c = fakeCore({ rows: [row("qitem-20261206073000-0123456789abcdef", ANSWERER, "Summarize the open invoices.")] }), get0 = c.deps.get;
  const n = createCoreNetwork({}, { ...c.deps, now: () => clock, quickMs: 200,
    get: async (p) => { if (hang && p.endsWith("/peers")) await new Promise((r) => held.push(r)); return get0(p); } });
  t0.after(() => { hang = false; for (const r of held) r(); });
  const id = (await n.agents()).agents.find((a) => a.name === "qa-answerer").id;
  clock += 20_000; hang = true;
  await n.network();
  const started = performance.now();
  const reqs = await n.requests(id);
  const sent = await n.sent();
  assert.equal(reqs.requests.length, 1); assert.equal(sent.sent.length, 1);
  assert.equal(held.length, 1, "the same unfinished hub read");
  assert.ok(performance.now() - started < 100, "later readers must not each spend the 200 ms wait again");
});


test("slow hub, host: requests use one quick wait across preflight and history", async (t) => {
  let hang = false; const held = [];
  const core = fakeCore({ rows: [row("qitem-20261206073000-0123456789abcdef", ANSWERER, "Summarize the open invoices.")] }), get0 = core.deps.get;
  core.deps.get = async (p) => { if (hang && p.endsWith("/peers")) await new Promise((r) => held.push(r)); return get0(p); };
  t.after(() => { hang = false; for (const r of held) r(); });
  const get = await serveCore(t, core);
  const id = (await (await get("/api/studio/network")).json()).agents.find((a) => a.name === "qa-answerer").id;
  await new Promise((r) => setTimeout(r, 15_100)); // Expire the host-owned roster without replacing its clock.
  hang = true;
  const started = performance.now();
  const r = await get(`/api/studio/network/${id}/requests`), d = await r.json();
  assert.equal(r.status, 200); assert.equal(d.requests.length, 1);
  assert.equal(held.length, 1, "one real host hub read is still unfinished");
  assert.ok(performance.now() - started < 1600, "the host's sequential reads share one 1 s quick wait");
});

// A healthy hub takes 4-5 s, longer than the quick wait, so a send past the roster's TTL must wait for the real read
// and refuse an agent that has left; reads that answered from that roster say what time it's from.
test("slow but healthy hub: a send waits for the real read and refuses an agent who left; the agent list answered meanwhile says its time", async () => {
  let t = 1_000_000; const held = [];
  const c = fakeCore(), get0 = c.deps.get;
  let slow = false;
  const get = async (p) => { if (slow && p.endsWith("/peers")) await new Promise((r) => held.push(r)); return get0(p); };
  const n = createCoreNetwork({}, { ...c.deps, get, now: () => t, quickMs: 20 });
  const id = (await n.agents()).agents.find((a) => a.name === "qa-answerer").id;
  t += 20_000; slow = true;
  // The answerer leaves; the hub will say so, slowly.
  c.state.team = { ...TEAM, seats: TEAM.seats.filter((s) => s.session !== ANSWERER) };
  const listed = await n.agents();
  assert.ok(listed.agents.some((a) => a.name === "qa-answerer"), "the list answers from the roster it has");
  assert.equal(listed.asOf, new Date(1_000_000).toISOString(), "said as of that roster's time");
  let sent = null;
  const sending = n.send(id, { text: "Hi" }).then((r) => (sent = r));
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(sent, null, "the send waits for the hub, not the quick wait");
  slow = false; for (const r of held.splice(0)) r();
  await sending;
  assert.notEqual(sent.ok, true, "never posted to an agent who left");
  assert.equal(c.calls.filter(([m]) => m === "POST").length, 0);
});

// A desk Studio whose openrig.ai enrollments read stale and disconnected while its team's Core binding is live:
// info carries the bound network's name and id beside the list, and the header names that network, connected. The list stays as it is.
test("info: stale, disconnected enrollments beside a live binding: the bound network rides with the list and the header says it, connected", async (t) => {
  const { chooserOf } = await import("../web/shell/frame.mjs");
  const core = fakeCore({ rows: [] });
  const fetchImpl = async (u, init = {}) => {
    const p = String(u).replace(CFG.daemon, "");
    const r = init.method === "POST" ? await core.deps.post(p, JSON.parse(init.body)) : await core.deps.get(p);
    return new Response(JSON.stringify(r.body), { status: r.status });
  };
  const cfg = { ...CFG };
  const h = await createHost(cfg, { fetchImpl, boxChat: chat });
  const enrollments = [{ id: "neti-stage", name: "", site: "app-stage.rigs.example", connected: false }, { id: "neti-live", name: "", site: "app.openrig.ai", connected: false }];
  h.reach.network = async () => ({ known: true, networks: enrollments, stale: true, asOf: Date.now() - 60_000 });
  const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  cfg.port = s.address().port;
  const info = await (await fetch(`http://127.0.0.1:${s.address().port}/api/studio/info`)).json();
  // The list is the list: both enrollments, disconnected, stale, said as they are.
  assert.deepEqual(info.networks.map((n) => [n.id, n.connected]), [["neti-stage", false], ["neti-live", false]]);
  assert.equal(info.networksStale, true);
  // And the live binding beside it, the one the network page reads.
  assert.equal(info.networkName, "Bench"); assert.equal(info.networkBoundId, NET);
  const pill = (i) => chooserOf({ list: null, read: true, hasNetwork: i.network === true, networks: i.networks, stale: i.networksStale === true, bound: i.networkName ?? "", boundId: i.networkBoundId ?? "" });
  assert.deepEqual(pill(info), { name: "Bench", none: false, state: "ok" }, "the live network, connected: never 'Not connected'");
  // Control: the same list with no live binding is still honest: Not connected.
  assert.deepEqual(pill({ ...info, networkName: undefined, networkBoundId: undefined }), { name: "Not connected", none: false, state: "off" });
  // The hub out of reach (Core answers its last roster, stale): no live binding beside the Studio's own list, so the header says what the list says
  // ("Not connected" here) and never calls a network connected that isn't. Without a desk list, the outage keeps its own words.
  const { deskBoundInfo, boundInfo } = await import("../server/host.mjs");
  const staleCore = { network: { name: "Bench", id: NET }, stale: true, asOf: "2026-12-15T02:00:00Z" };
  assert.deepEqual(deskBoundInfo(staleCore), {});
  assert.deepEqual(pill({ ...info, networkName: undefined, networkBoundId: undefined, ...deskBoundInfo(staleCore) }), { name: "Not connected", none: false, state: "off" });
  assert.deepEqual(deskBoundInfo({ network: { name: "Bench", id: NET } }), { networkName: "Bench", networkBoundId: NET }, "read live: named");
  assert.equal(boundInfo(staleCore).networkUnreachable, true, "the non-desk path still says the hub is out of reach");
  // A connected, current enrollment still names the header (the live binding only fills a list with nothing connected, or a stale one).
  assert.equal(chooserOf({ list: null, read: true, hasNetwork: true, networks: [{ id: "a", name: "Harbor", site: "openrig.ai", connected: true }], bound: "Bench" }).name, "Harbor");
});

test("chat agents by their own address (<pod-seat>@<rig>@<location>) are this network's agents; Cursor and VS Code read from their name", async () => {
  // The hub's rig_team lists a chat agent by its chat address, never <name>@n-<network>: a Studio that kept only n- seats dropped every chat.
  const chat = (session, label, app) => entry(session, label, { runtime: app, kind: "agent", participant: { app } });
  const team = { ...TEAM, seats: [...TEAM.seats, chat("teamdesk@chats@claude", "Team desk", "claude"), chat("secondopinion@chats@chatgpt", "Second opinion", "chatgpt"),
    entry(`cursor-2@${RIG}`, "My editor", { participant: { app: "" } }), entry(`notes@${RIG}`, "Notes", { participant: { app: "" } }),
    entry("someone@n-othernetwork", "Elsewhere", { participant: { app: "claude" } }),
    entry("builder-lead@studio@laptop", "Builder", { participant: { app: "openrig", kind: "persistent" } })] };
  const c = fakeCore({ team }), n = createCoreNetwork({}, c.deps);
  const r = await n.agents(), by = (name) => r.agents.find((a) => a.name === name);
  assert.equal(by("Team desk")?.app, "claude", "a Claude chat is listed, with its app");
  assert.equal(by("Second opinion")?.app, "chatgpt", "a ChatGPT chat is listed, with its app");
  assert.equal(by("My editor")?.app, "cursor", "no recorded app, a name starting cursor: Cursor (the network's only signal today)");
  assert.equal(by("Notes")?.app, null, "no recorded app and no known name: none claimed");
  assert.equal(by("Elsewhere"), undefined, "a seat of another network is still never listed");
  assert.equal(n.nameFor("teamdesk@chats@claude"), "Team desk", "a chat agent's address names it in titles too");
  // A rig's seat on another computer has the same three-part shape: it's listed with its app, openrig, so the kit puts it under Other
  // computers, never Chat agents (a decision, not an accident).
  assert.equal(by("Builder")?.app, "openrig");
  const { placeOf } = await import("../web/kit/topology.mjs");
  assert.equal(placeOf(by("Builder")?.app), "elsewhere");
});
