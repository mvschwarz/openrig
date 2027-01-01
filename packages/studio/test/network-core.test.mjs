// The network through Core's own binding (modules/network/core.mjs): a team's lead is bound to the network, and
// Studio reads and sends through that binding with the bearer it already holds. Fixtures copy the senders' real shapes: Core 0.7.29's
// GET /api/network/bindings and /peers (the hub's rig_team) and its outbound local row
// (packages/daemon/src/domain/network/network-requests.ts requestHead/requestFoot/summaryLead and tags).
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import createCoreNetwork, { WHY, PERSON_SEAT } from "../modules/network/core.mjs";
import { createHost, loadConfig } from "../server/host.mjs";

// 0.8.2's address: <pod-seat>@<rig>@<location>, a computer seat's Core session name and its machine's id; the binding carries its network.
const NET = "nett3orn85ga4spd1syzmgfnbylap";
const LEAD_LOCAL = "workshop-lead@hosted", LEAD_HUB = `${LEAD_LOCAL}@host-abcd1234`;
const DISCONNECTED_CAVEAT = "Not connected now: requests wait until its person reconnects it.";
const STUDIO_CAVEAT = "A person's own Studio: it isn't an agent and doesn't pick up requests.";
const binding = (over = {}) => ({ id: "netb-0001", nodeId: "node-1", localSession: LEAD_LOCAL, hubUrl: "https://hub.example.test/n/bench/mcp", hubSeat: LEAD_HUB,
  connectionId: "con_lead", networkId: NET, allowHttp: false, unencrypted: false, state: "active", stateReason: null, createdAt: "2026-12-06T06:00:00.000Z", updatedAt: "2026-12-06T06:00:00.000Z",
  lastContactAt: "2026-12-06T07:00:00.000Z", lastError: null, installationId: null, participantName: null, accountInstallationId: null, accountRemovedAt: null,
  provider: null, credentialRevision: 1, credentialCleanup: "complete", providerRemoval: null, providerRemovalRevision: null, providerRemovalReason: null,
  providerRemovalReceipt: null, closedElsewhere: [], accountRemoval: null, ...over });
// teamOf's entry: logicalId, session, pod, role, runtime, kind, sessionStatus, activity, reportsTo, delegatesTo, label, roster, capabilities,
// useWhen, caveat, participant, (connected:false, disconnectedAt, unavailable on a disconnected one), presence.
const entry = (session, label, over = {}) => ({ logicalId: "workshop.caller-0123456789ab", session, pod: "workshop", role: null, runtime: "terminal", kind: "infrastructure",
  sessionStatus: "remote", activity: "unknown", reportsTo: [], delegatesTo: [], label, roster: `network-${NET}`,
  capabilities: ["answers requests for the network's owner, who connected it"], useWhen: "Ask it something for the network's owner, who connected it.", caveat: null,
  participant: { app: "openrig", kind: "persistent" },
  presence: { lastCallAt: null, lastWake: null, lastWakeScope: "the latest ring among its 50 most recent rows",
    checkIn: { status: "checking-in", lastCheckInAt: "2026-12-06T07:20:00.000Z", expectedMinutes: 1, onRequest: false } }, ...over });
const ANSWERER = "qa-answerer@desk@host-1a2b3c4d", OTHER_LEAD = `${LEAD_LOCAL}@host-ffff0000`, GONE_LEAD = `${LEAD_LOCAL}@host-0000aaaa`, STUDIO = "maya-studio@studio@host-abcd1234";
const TEAM = { rig: { id: "01T3ORN85GA4SPD1SYZMGFNBYL", name: NET, displayName: "Bench" }, lead: null, leadNote: "No single lead: …",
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

test("this machine's own seat listed under another address (its location named after binding) is still its own, by its connection, and listed once", async () => {
  // The binding holds the address it was bound with; the hub lists the same connection under the newer one (pod-seat@rig@<named location>).
  const MOVED = `${LEAD_LOCAL}@north-box`;
  const team = { ...TEAM, seats: [entry(MOVED, "workshop-lead", { connection: "con_lead" }), entry(ANSWERER, "qa-answerer", { connection: "con_answerer" })] };
  const c = fakeCore({ team });
  const before = await createCoreNetwork({}, c.deps).agents();
  assert.deepEqual(before.agents.map((a) => a.address), [MOVED, ANSWERER], "by address alone, the machine's own seat comes back as a network agent (the twice-listed agents)");
  const n = createCoreNetwork({}, { ...c.deps, ownConnections: () => ["con_lead"] }), r = await n.agents();
  assert.deepEqual(r.agents.map((a) => a.address), [ANSWERER], "its connection says it's this machine's own: listed once, as a local agent");
  assert.equal(n.matchSeats([MOVED, ANSWERER]).ids.length, 1, "never placed under another machine either");
  assert.equal(n.addressFor("con_lead"), null); assert.equal(n.idFor("con_lead"), null);
  assert.equal(n.addressFor("con_answerer"), ANSWERER, "another agent's connection still names it");
  // The computer another agent runs on, as the hub says it (runsOn.machine), for Agents' "on <computer>".
  const placed = createCoreNetwork({}, { ...fakeCore({ team: { ...TEAM, seats: [entry(ANSWERER, "qa-answerer", { connection: "con_answerer", runsOn: { machine: "Mac mini" } })] } }).deps });
  assert.equal((await placed.agents()).agents[0].place, "Mac mini");
  assert.deepEqual(r.ownConnectionNames, { con_lead: "workshop-lead" }, "its listed name by its connection, for About");
});

test("Sent: a request to this machine's own seat listed under another address keeps its row and name, with no link Agents would refuse", async () => {
  const MOVED = `${LEAD_LOCAL}@north-box`;
  const team = { ...TEAM, seats: [entry(MOVED, "workshop-lead", { connection: "con_lead" }), entry(ANSWERER, "qa-answerer", { connection: "con_answerer" })] };
  const pinned = (r, connection) => ({ ...r, tags: [...r.tags, `network-peer-connection:${connection}`] });
  const rows = [pinned(row("qitem-20261206073000-0123456789abcdef", MOVED, "To the moved seat"), "con_lead"),
    row("qitem-20261206072000-fedcba9876543210", MOVED, "Older, by its address", { tsCreated: "2026-12-06T07:20:00.000Z" }),
    pinned(row("qitem-20261206071000-1111111111111111", ANSWERER, "To the answerer", { tsCreated: "2026-12-06T07:10:00.000Z" }), "con_answerer")];
  const c = fakeCore({ team, rows }), n = createCoreNetwork({}, { ...c.deps, ownConnections: () => ["con_lead"] });
  const moved = (await createCoreNetwork({}, c.deps).agents()).agents.find((a) => a.address === MOVED).id;
  assert.equal((await n.requests(moved)).why, WHY.unknownAgent, "its id is this machine's own, so Agents can't open it");
  const answerer = (await n.agents()).agents.find((a) => a.address === ANSWERER).id;
  const s = (await n.sent()).sent;
  assert.deepEqual(s.map((x) => [x.summary, x.agentName, x.agentId, x.agentAddress]), [["To the moved seat", "workshop-lead", null, undefined],
    ["Older, by its address", "workshop-lead (matched by address only)", null, undefined], ["To the answerer", "qa-answerer", answerer, ANSWERER]]);
});

test("agents: the network's agents through the lead's binding; own seat and people's Studios left out; the network's id and the agent a send comes from", async () => {
  const c = fakeCore(), n = createCoreNetwork({}, c.deps);
  const r = await n.agents();
  assert.deepEqual(r.network, { id: NET, name: "Bench", hub: "hub.example.test" }, "the hub's host rides with the id (Add a location's site)");
  assert.equal(r.sentAs, "workshop-lead", "Core records a Studio send as the lead's: the page says so before sending");
  assert.deepEqual(r.agents.map((a) => [a.name, a.connection]), [["workshop-lead", null], ["qa-answerer", null], ["workshop-lead", "disconnected"]]);
  assert.ok(!r.agents.some((a) => a.name === "Maya's Studio"), "a person's Studio isn't an agent");
  // Each keeps its opaque id (keyed by its connection) and shows its address, byte-exact: the one name a person sees for it.
  assert.ok(r.agents.every((a) => /^[A-Za-z0-9_-]{22}$/.test(a.id)), "ids stay opaque");
  assert.deepEqual(r.agents.map((a) => a.address), [OTHER_LEAD, ANSWERER, GONE_LEAD]);
  assert.equal(r.agents[2].disconnectedAt, "2026-12-05T16:30:00.000Z");
  assert.notEqual(r.agents[0].id, r.agents[2].id, "two agents with one name have different ids");
  assert.ok(r.agents.every((a) => !("machineKey" in a)), "no machine key: an address doesn't say whether it's a Hosted lead");
  assert.deepEqual(r.agents.map((a) => a.tellApart ?? null), [null, null, null], "two of one name are told apart by their addresses, shown with them");
  assert.equal(r.agents[2].unavailable, "workshop-lead is disconnected.", "the hub's own sentence for a disconnected one");
  assert.equal(n.nameFor(ANSWERER), "qa-answerer", "inbound titles name the seat from the roster");
  assert.equal(n.nameFor("someone@desk@host-1a2b3c4d"), null, "an address the roster doesn't list");
  assert.equal(n.nameFor("qa-answerer@desk"), null, "a two-part name the roster doesn't list");
  assert.deepEqual(c.calls.filter(([m]) => m === "GET").map(([, p]) => p), ["/api/network/bindings", "/api/network/bindings/netb-0001/peers"]);
});

test("a person's own seat (the hub's sender seat: person-<16>, or person-<16>-<6> for a member) is never an agent: the person is on People", async () => {
  const owner = entry("person-y80thga5ehlagoh5@people@hub", "The network's owner", { kind: "infrastructure", whose: { role: "yours" } });
  const member = entry("person-ab12cd34ef56gh78-9x8y7z@people@hub", "Blair");
  const lookalike = entry("person-builder@desk@host-1a2b3c4d", "person-builder");   // an agent someone named person-…, not the hub's shape
  const c = fakeCore({ team: { ...TEAM, seats: [...TEAM.seats, owner, member, lookalike] } }), n = createCoreNetwork({}, c.deps);
  const names = (await n.agents()).agents.map((a) => a.name);
  assert.ok(!names.includes("The network's owner") && !names.includes("Blair"), JSON.stringify(names));
  assert.ok(names.includes("person-builder"), "only the hub's exact person-seat shape is left out");
  assert.deepEqual(names.filter((x) => x === "workshop-lead" || x === "qa-answerer").length, 3, "every real agent still listed");
});

test("which binding: the lead's; else the only active one; several and none the lead's is no guess; none at all is 'not set up'", async () => {
  const two = [binding({ id: "netb-a", localSession: "x-1@r", hubSeat: "x-1@r@host-1a2b3c4d", networkId: "neta" }), binding({ id: "netb-b", localSession: LEAD_LOCAL })];
  assert.equal((await createCoreNetwork({}, fakeCore({ bindings: two }).deps).network()).network.id, NET, "the lead's binding wins");
  const others = [binding({ id: "netb-a", localSession: "x-1@r", hubSeat: "x-1@r@host-1a2b3c4d", networkId: "neta" }),
    binding({ id: "netb-c", localSession: "y-1@r", hubSeat: "y-1@r@host-1a2b3c4d", networkId: "netc" })];
  assert.equal((await createCoreNetwork({}, fakeCore({ bindings: others }).deps).agents()).why, WHY.several);
  // Several on ONE network (one machine whose seats all joined it): read through one, the same one every time.
  const same = [binding({ id: "netb-z", localSession: "zz-1@r", hubSeat: "zz-1@r@host-1a2b3c4d", networkId: "neta" }),
    binding({ id: "netb-y", localSession: "aa-1@r", hubSeat: "aa-1@r@host-1a2b3c4d", networkId: "neta" })];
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
  const desk = binding({ id: "netb-stage", localSession: LEAD_LOCAL, networkId: "netstage" });
  const team = [binding({ id: "netb-po", localSession: "coord-lead@ai", hubSeat: "coord-lead@ai@host-1a2b3c4d", networkId: "netteam" }),
    binding({ id: "netb-ow", localSession: "owner-a@ai", hubSeat: "owner-a@ai@host-1a2b3c4d", networkId: "netteam" })];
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

test("Studio shows a three-part binding: picked, with the network the binding carries (never read from its seat); a held one is shown held", async () => {
  // Core 0.8.2's binding: hubSeat is the three-part address the hub answered, networkId the bare network id beside it.
  const three = binding({ id: "netb-acme", localSession: "orch-lead@acme", hubSeat: "orch-lead@acme@box-c", connectionId: "con_alex", networkId: "net7f3a9c" });
  const c = fakeCore({ bindings: [three] }), n = createCoreNetwork({}, c.deps);
  const r = await n.network();
  assert.equal(r.why, undefined); assert.equal(r.network?.id, "net7f3a9c", "the binding's own networkId");
  assert.ok(c.calls.some(([m, p]) => m === "GET" && p === "/api/network/bindings/netb-acme/peers"), "read through that binding");
  assert.deepEqual((await n.presence()).network, { id: "net7f3a9c", name: "Bench", hub: "hub.example.test" });
  assert.equal((await createCoreNetwork({ networkBinding: "net7f3a9c" }, fakeCore({ bindings: [three] }).deps).network()).network?.id, "net7f3a9c", "a pin is that networkId");
  // A binding the network holds (its seat's name breaks the naming rule) is kept by Core, active, with its pre-0.8.2 seat: Studio
  // shows it as it is, held, in Core's own words, never as "not on a network", and never reads it as a network to show. Red before:
  // the flat seat failed SEAT, the binding was dropped, and agents() said WHY.none with notSetUp.
  const words = "research-helper@team can't join the network: its member 'research-helper' has a dash.";
  const heldCore = fakeCore({ bindings: [binding({ hubSeat: "workshop-lead@n-net7f3a9c", networkId: "net7f3a9c", installationId: "neti-1", held: words })] });
  const flat = await createCoreNetwork({}, heldCore.deps).agents();
  assert.equal(flat.why, words); assert.equal(flat.notSetUp, undefined);
  assert.ok(!heldCore.calls.some(([, p]) => /\/peers$/.test(p)), "a held binding's network isn't read through it");
  // Without Core's held words (an older read), a still-flat seat is held all the same, in its last error, else Studio's words.
  const lastError = await createCoreNetwork({}, fakeCore({ bindings: [binding({ hubSeat: "workshop-lead@n-net7f3a9c", lastError: words })] }).deps).agents();
  assert.equal(lastError.why, words);
  const bare = await createCoreNetwork({}, fakeCore({ bindings: [binding({ hubSeat: "workshop-lead@n-net7f3a9c" })] }).deps).agents();
  assert.equal(bare.why, WHY.held); assert.equal(bare.notSetUp, undefined);
  // A three-part binding Core says is held is held too; beside it, a binding that isn't is the one shown.
  const heldThree = binding({ id: "netb-held", localSession: "research-helper@team", hubSeat: "research-helper@team@box-c", held: words });
  assert.equal((await createCoreNetwork({}, fakeCore({ bindings: [heldThree] }).deps).agents()).why, words);
  assert.equal((await createCoreNetwork({}, fakeCore({ bindings: [heldThree, three] }).deps).network()).network?.id, "net7f3a9c");
  // A three-part binding the hub hasn't given its ids yet (its connection and network) is waiting for them, says so, and names no network;
  // two such are never taken as one network. Red before: it was picked as a network with no id and said nothing; two said WHY.several.
  const waiting = (id, local) => binding({ id, localSession: local, hubSeat: `${local}@host-1a2b3c4d`, connectionId: null, networkId: null });
  const w1 = await createCoreNetwork({}, fakeCore({ bindings: [waiting("netb-w1", "orch-lead@acme")] }).deps).presence();
  assert.equal(w1.why, WHY.waiting); assert.equal(w1.network, undefined);
  assert.equal((await createCoreNetwork({}, fakeCore({ bindings: [waiting("netb-w1", "orch-lead@acme"), waiting("netb-w2", "qa-lead@acme")] }).deps).agents()).why, WHY.waiting);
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
  assert.deepEqual(m.ids.sort(), good.agents.filter((a) => a.name === "qa-answerer" || (a.name === "workshop-lead" && a.connection === null)).map((a) => a.id).sort());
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

test("agents: the hub's own agentId is the agent's id (the network's Studio keys it the same), kept across a rename; a send finds it by that id", async () => {
  const HUB_ID = "Ab3xQ9zK2mN7pR4sT8vW1y";
  const named = (label, session = ANSWERER) => ({ ...TEAM, seats: TEAM.seats.map((s) => (s.session === ANSWERER ? { ...entry(session, label), connection: "con_answerer", agentId: HUB_ID } : s)) });
  const c = fakeCore({ team: named("qa-answerer") }), n = createCoreNetwork({}, c.deps);
  const a = (await n.agents()).agents.find((x) => x.name === "qa-answerer");
  assert.equal(a.id, HUB_ID, "the hub's id, as given");
  assert.ok((await n.agents()).agents.filter((x) => x.name !== "qa-answerer").every((x) => x.id !== HUB_ID && /^[A-Za-z0-9_-]{22}$/.test(x.id)), "members without one keep this Studio's own opaque id");
  const r = await n.send(HUB_ID, { text: "Summarize the open invoices." });
  assert.equal(r.ok, true);
  assert.equal(c.calls.find(([x]) => x === "POST")[2].peer, ANSWERER, "the id names its exact seat");
  // Renamed (a new address, the same connection and hub id): the same id, now at its new address.
  c.state.team = named("invoice-reader", "invoice-reader@desk@host-1a2b3c4d");
  const n2 = createCoreNetwork({}, c.deps), b = (await n2.agents()).agents.find((x) => x.name === "invoice-reader");
  assert.equal(b.id, HUB_ID); assert.equal(b.address, "invoice-reader@desk@host-1a2b3c4d");
  // Anything but 22 letters and digits isn't the hub's id: this Studio's own opaque id instead, never the value as given.
  for (const bad of ["con_answerer", "Ab3xQ9zK2mN7pR4sT8vW1y-", "Ab3x-9zK2mN7pR4sT8vW1y", 42]) {
    c.state.team = { ...TEAM, seats: TEAM.seats.map((s) => (s.session === ANSWERER ? { ...s, connection: "con_answerer", agentId: bad } : s)) };
    const x = (await createCoreNetwork({}, c.deps).agents()).agents.find((y) => y.name === "qa-answerer");
    assert.notEqual(x.id, bad); assert.notEqual(x.id, HUB_ID); assert.match(x.id, /^[A-Za-z0-9_-]{22}$/);
  }
});

test("a hub id also carries the previous browser-storage id, by connection or legacy address, without making it a send alias", async () => {
  for (const connection of ["con_answerer", null]) {
    const old = { ...TEAM, seats: [entry(ANSWERER, "Reader", { connection })] };
    const c = fakeCore({ team: old });
    const prior = (await createCoreNetwork({}, c.deps).agents()).agents[0].id;
    c.state.team = { ...old, seats: [{ ...old.seats[0], agentId: "Ab3xQ9zK2mN7pR4sT8vW1y" }] };
    const n = createCoreNetwork({}, c.deps), a = (await n.agents()).agents[0];
    assert.equal(a.legacyId, prior, "the exact id this browser used before the upgrade");
    assert.notEqual(a.id, prior);
    assert.equal((await n.send(prior, { text: "Do not send by a storage id." })).ok, false);
    assert.equal(c.calls.some(([method]) => method === "POST"), false);
    assert.ok(!JSON.stringify(a).includes("con_answerer"), "no raw connection id is exposed");
    assert.equal((await createCoreNetwork({}, fakeCore({ team: old }).deps).agents()).agents[0].legacyId, undefined);
  }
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
  assert.ok(![ANSWERER, LEAD_HUB].some((a) => JSON.stringify(r).includes(a)) && !JSON.stringify(r).includes("hub.example.test"), "no network address or hub URL on the page");
  const listed = c.calls.find(([m, p]) => m === "GET" && p.startsWith("/api/queue/list?"))[1];
  assert.deepEqual(new URLSearchParams(listed.split("?")[1]).getAll("tag"), ["network-direction:outbound", "network-binding:netb-0001", `network-peer:${ANSWERER}`]);
  const s = await n.sent();
  assert.deepEqual(s.sent.map((x) => [x.agentName, x.state, x.summary]), [["qa-answerer", "pending", "Summarize the open invoices."], ["qa-answerer", "done", "What changed today?"], ["workshop-lead", "pending", "Hello other lead"]]);
  assert.equal(s.sent[1].answerLength, "Two invoices were paid.".length);
  // Each listed recipient's address beside its id, for the name's tooltip; never this Studio's own seat.
  assert.deepEqual(s.sent.map((x) => x.agentAddress), [ANSWERER, ANSWERER, OTHER_LEAD]);
  assert.ok(!JSON.stringify(s).includes(LEAD_HUB));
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

test("host: browser-storage recovery id crosses the real HTTP projection without exposing raw connections", async (t) => {
  const team = { ...TEAM, seats: [entry(ANSWERER, "Reader", { connection: "con_answerer" })] }, c = fakeCore({ team });
  const prior = (await createCoreNetwork({}, c.deps).agents()).agents[0].id;
  c.state.team = { ...team, seats: [{ ...team.seats[0], agentId: "Ab3xQ9zK2mN7pR4sT8vW1y" }] };
  const cfg = { ...CFG }, network = createCoreNetwork({}, c.deps);
  const host = await createHost(cfg, { network, fetchImpl: async () => new Response("{}", { status: 404 }) });
  const server = http.createServer(host); await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close()); cfg.port = server.address().port;
  const result = await (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/network`)).json();
  assert.equal(result.agents[0].legacyId, prior, "the page can actually read the recovery id");
  assert.equal(result.agents[0].id, "Ab3xQ9zK2mN7pR4sT8vW1y");
  assert.ok(!JSON.stringify(result).includes("con_answerer"));
  const { projectNetworkAgents } = await import("../server/host.mjs");
  for (const legacyId of ["con_raw", "connection_012345678901234567890123", prior + "/", result.agents[0].id]) {
    assert.equal(projectNetworkAgents([{ id: result.agents[0].id, legacyId }])[0].legacyId, undefined);
  }
});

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
import { KERNEL_TEAM } from "../web/places/agents/kernel-team.mjs";
const KERNEL_TEAM_NAMES = Object.values(KERNEL_TEAM).map((m) => m.name);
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
  const net = { network: { id: NET, name: "Bench" }, agents: [{ id: "a1", name: "workshop-lead", app: "openrig" }, { id: "a2", name: "qa-answerer", app: "openrig" },
    { id: "a3", name: "workshop-lead", app: "openrig", connection: "disconnected", disconnectedAt: "2026-12-05T16:30:00.000Z" },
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
  assert.ok(!names.some((n) => /@/.test(n)), "never a seat fragment or address");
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
  // The name, and the address the row recorded beside it (a row with no connection: a page shows it muted or in the name's tooltip).
  assert.deepEqual(i.network, { from: null, to: "bench-answer", toAddress: ANSWERER });
  assert.equal(netFromWords(i.network), "Sent to bench-answer through the network");
  assert.equal(i.body, "What is the capital of Australia?");
  assert.equal(i.assignee.kind, "agent"); assert.equal(i.assignee.name, "bench-answer");
  const j = JSON.stringify(i);
  assert.ok(!j.includes("hub.example.test") && !j.includes("rig queue show") && !j.includes("daemon") && !j.includes(LEAD_HUB), j);
  // The address only as the recipient's: its network line (toAddress) and its party's naming address (networkAddress), never the
  // title or body, and never the party's .address (nothing local acts on it).
  assert.equal(j.split(ANSWERER).length - 1, 2, j);
  assert.equal(i.assignee.networkAddress, ANSWERER); assert.equal(i.assignee.address, "");
  assert.ok(!String(i.title).includes(ANSWERER) && !String(i.body).includes(ANSWERER), "never in the title or body");
  assert.equal(toItem(q, { who: {} }).network.to, "qa-answerer", "no roster read: the seat's own name, never the address");
  assert.equal(netFromWords({ from: "x" }), "From x via the network", "inbound words unchanged");
});
test("Work's table: a network agent with no namesake keeps the name the network lists for it, on its network line too", async () => {
  const { listModel, tableTpl } = await import("../web/places/work/list.mjs");
  const q = row("qitem-20261206073000-0123456789abcdef", ANSWERER, "What is the capital of Australia?", { state: "pending" });
  const i = toItem(q, { who: { netName: (s) => (s === ANSWERER ? "bench-answer" : null) } });
  const ctx = { href: (/** @type {any} */ x) => (x.item ? `/work/item/${x.item}` : "/") };
  const text = toHtml(tableTpl(/** @type {any} */ (listModel([i])), ctx)).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.match(text, /Sent to bench-answer through the network/);
  assert.doesNotMatch(text, /Sent to qa-answerer/, "never its pod-seat in place of its listed name");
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
  const r = await ask([{ id: "insmac", seats: [ANSWERER, "nobody@desk@host-9e9e9e9e"] }, { id: "wspffff0000rest", seats: [OTHER_LEAD] }, { id: "bad id!", seats: [GONE_LEAD] }]);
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
  const t = networkToTitle(`To ${OTHER_LEAD} via network hub: Which database?`, { netName: () => "workshop-lead", netId: () => "a1" });
  assert.deepEqual([t.to, t.toId], ["workshop-lead", "a1"]);
  assert.equal("toId" in networkToTitle("To x@desk@host-1a2b3c4d via network hub: Hi", { netName: () => "x", netId: () => "not ok!" }), false);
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
    summary: `From ${OTHER_LEAD} via network hub: Which database?`, body: "Which database?", tags: [], tsCreated: "2026-12-06T14:19:00.000Z", tsUpdated: "2026-12-06T14:19:00.000Z" };
  const who = { netName: (s) => (s === OTHER_LEAD ? "workshop-lead" : null), netId: (s) => (s === OTHER_LEAD ? "a1" : null) };
  const item = toItem(row, { who });
  assert.deepEqual(item.network, { from: "workshop-lead", fromId: "a1", fromAddress: OTHER_LEAD }, "the sender's id, and its address to show");
  assert.equal(item.title, "Which database?", "never the address in the title");
  assert.equal("fromId" in networkTitle("From x@desk@host-1a2b3c4d via network hub: Hi", { netName: () => "x", netId: () => "not ok!" }), false, "a bad id isn't carried");
  const agents = new Map([["workshop-lead@hosted", { name: "workshop-lead" }]]);
  const ctx = { workspace: "General team" };
  const same = await sameNameOf(item, agents, ctx);
  assert.deepEqual(same, { name: "workshop-lead", net: "workshop-lead", here: "workshop-lead · General team", dir: "from" });
  assert.equal(netFromWords({ ...item.network, [same.dir]: same.net }), "From workshop-lead via the network");
  assert.equal(await sameNameOf({ network: { from: "bench-answer", fromId: "a2" } }, agents, ctx), null, "no collision: as recorded");
  // The item page: "Assigned to" our own lead by this machine (never the same words twice).
  const src = fs.readFileSync(new URL("../web/places/work/index.mjs", import.meta.url), "utf8");
  assert.match(src, /netFromWords\(same \? \{ \.\.\.i\.network, \[same\.dir\]: same\.net \} : i\.network\)/);
  assert.match(src, /namedWords\(agent, named\)/);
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
  // The hub's rig_team lists every agent by its address, a chat's as a computer seat's. The four-part form (…@<network id>) is on the
  // network its fourth part names: this one is listed, another network's never is.
  const chat = (session, label, app) => entry(session, label, { runtime: app, kind: "agent", participant: { app } });
  const team = { ...TEAM, seats: [...TEAM.seats, chat("teamdesk@chats@claude", "Team desk", "claude"), chat("secondopinion@chats@chatgpt", "Second opinion", "chatgpt"),
    entry("cursor-2@desk@host-1a2b3c4d", "My editor", { participant: { app: "" } }), entry("notes@desk@host-1a2b3c4d", "Notes", { participant: { app: "" } }),
    entry("someone@chats@claude@netothernetwork", "Elsewhere", { participant: { app: "claude" } }),
    chat(`ada@chats@claude@${NET}`, "Ada", "claude"),
    entry("builder-lead@studio@laptop", "Builder", { participant: { app: "openrig", kind: "persistent" } })] };
  const c = fakeCore({ team }), n = createCoreNetwork({}, c.deps);
  const r = await n.agents(), by = (name) => r.agents.find((a) => a.name === name);
  assert.equal(by("Team desk")?.app, "claude", "a Claude chat is listed, with its app");
  assert.equal(by("Second opinion")?.app, "chatgpt", "a ChatGPT chat is listed, with its app");
  assert.equal(by("My editor")?.app, "cursor", "no recorded app, a name starting cursor: Cursor (the network's only signal today)");
  assert.equal(by("Notes")?.app, null, "no recorded app and no known name: none claimed");
  assert.equal(by("Elsewhere"), undefined, "a seat of another network is still never listed");
  assert.equal(by("Ada")?.app, "claude", "an address naming this network as its fourth part is this network's agent");
  assert.equal(n.nameFor("teamdesk@chats@claude"), "Team desk", "a chat agent's address names it in titles too");
  // A rig's seat on another computer has the same three-part shape: it's listed with its app, openrig, so the kit puts it under Other
  // computers, never Chat agents (a decision, not an accident).
  assert.equal(by("Builder")?.app, "openrig");
  const { placeOf } = await import("../web/kit/topology.mjs");
  assert.equal(placeOf(by("Builder")?.app), "elsewhere");
});

// 0.8.2: an agent is keyed by its join-issued connection, which a rename or a reused address never moves; the address is for words.
// The hub mints a connection as "con" and 26 base32 characters (its newId("con")): these fixtures are that shape.
const CON_A = "connv7hmoqdhnvetwcx5c3pq4gl3c", CON_B = "conzrksefaaj5ep7xfotjryv4cent";
const ADDR_X = "team-lead@acme@host-1a2b3c4d", ADDR_Y = "team-lead@acme-labs@host-1a2b3c4d";
// Core's outbound row with the recipient's pinned connection tagged beside its address (network-requests.ts, 0.8.2).
const peerRow = (id, peer, request, connection, over = {}) => { const r = row(id, peer, request, over); return { ...r, tags: [...r.tags, ...(connection ? [`network-peer-connection:${connection}`] : [])] }; };
const teamOf = (seats) => ({ ...TEAM, seats: [entry(LEAD_HUB, "workshop-lead"), ...seats] });

test("A at X renames to Y and B later takes X: A's id and history stay with A, B gets a new id, and a send carries A's connection", async () => {
  let t = 1_000_000;
  const c = fakeCore({ team: teamOf([entry(ADDR_X, "team-lead", { connection: CON_A })]),
    rows: [peerRow("qitem-20261220000000-aaaaaaaaaaaaaaaa", ADDR_X, "Before the rename", CON_A, { tsCreated: "2026-12-20T00:00:00.000Z" })] });
  const n = createCoreNetwork({}, { ...c.deps, now: () => t });
  const a = (await n.agents()).agents.find((x) => x.name === "team-lead").id;
  c.state.team = teamOf([entry(ADDR_Y, "team-lead", { connection: CON_A }), entry(ADDR_X, "new lead", { connection: CON_B })]);
  c.state.rows.push(peerRow("qitem-20261220000500-bbbbbbbbbbbbbbbb", ADDR_Y, "After the rename", CON_A, { tsCreated: "2026-12-20T00:05:00.000Z" }),
    peerRow("qitem-20261220000600-cccccccccccccccc", ADDR_X, "To the new holder", CON_B, { tsCreated: "2026-12-20T00:06:00.000Z" }));
  t += 20_000;
  const listed = (await n.agents()).agents;
  // Red before: the id was opaque("seat", <address>), so A's id changed on the rename and B took A's old id; requests() and sent() read
  // the network-peer:<address> tag, so A's history split and its first row read as B's; the send posted the address only.
  assert.equal(listed.find((x) => x.name === "team-lead").id, a, "A keeps its id across the rename");
  const b = listed.find((x) => x.name === "new lead").id;
  assert.notEqual(b, a, "B, at A's old address, gets an id of its own");
  assert.deepEqual((await n.requests(a)).requests.map((x) => x.summary), ["After the rename", "Before the rename"], "A's whole history, across the rename");
  assert.deepEqual((await n.requests(b)).requests.map((x) => x.summary), ["To the new holder"], "never A's");
  assert.deepEqual((await n.sent()).sent.map((x) => [x.summary, x.agentName, x.agentId]),
    [["To the new holder", "new lead", b], ["After the rename", "team-lead", a], ["Before the rename", "team-lead", a]]);
  assert.equal((await n.send(a, { text: "Please review." })).ok, true);
  const body = c.calls.filter(([m]) => m === "POST").at(-1)[2];
  assert.deepEqual([body.peer, body.peerConnection], [ADDR_Y, CON_A], "the address for Core's words, and the connection Core pins the request to");
  assert.ok(![CON_A, CON_B].some((v) => JSON.stringify(listed).includes(v)), "no connection on the page");
  // What a person sees moves with the rename: A shows its new address under the id it kept; B shows A's old one under its own.
  assert.deepEqual([listed.find((x) => x.id === a).address, listed.find((x) => x.id === b).address], [ADDR_Y, ADDR_X]);
  // Core refuses a connection no member holds now (peer_not_found, nothing recorded): said as the agent not being on the list, not retried.
  const left = fakeCore({ team: teamOf([entry(ADDR_X, "new lead", { connection: CON_B })]), post: () => ({ status: 404, body: { error: "peer_not_found", message: "gone" } }) });
  const ln = createCoreNetwork({}, left.deps);
  assert.deepEqual(await ln.send((await ln.agents()).agents.find((x) => x.name === "new lead").id, { text: "Hi" }), { ok: false, why: WHY.unknownAgent });
  assert.equal(left.calls.filter(([m]) => m === "POST").length, 1);
  // A title naming X by A's connection is A's (Work's lookups); by X alone, as before, the current holder.
  assert.deepEqual([n.nameFor(ADDR_X, CON_A), n.idFor(CON_A), n.nameFor(ADDR_X), n.idFor(CON_B)], ["team-lead", a, "new lead", b]);
  // The address a page shows beside a row's agent is where that agent is now, by its connection (addressFor): never X's new holder.
  assert.deepEqual([n.addressFor(CON_A), n.addressFor(CON_B), n.addressFor("con_nobody")], [ADDR_Y, ADDR_X, null]);
  // Through Core's binding: A leaves the list; its rows keep A's own name and no link, never B's.
  c.state.team = teamOf([entry(ADDR_X, "new lead", { connection: CON_B })]); t += 20_000;
  assert.deepEqual((await n.sent()).sent.map((x) => [x.agentName, x.agentId]),
    [["new lead", b], ["team-lead (not on the network's list now)", null], ["team-lead (not on the network's list now)", null]]);
  assert.equal(n.idFor(CON_A), null);
  assert.equal(n.addressFor(CON_A), null, "an agent the network doesn't list now has no address to show");
});

test("a request row from before Core tagged its recipient's connection is matched by its address only, and says so through the host", async (t) => {
  const team = teamOf([entry(ADDR_X, "new lead", { connection: CON_B })]);
  const rows = [row("qitem-20261219000000-eeeeeeeeeeeeeeee", ADDR_X, "Older request")];
  const n = createCoreNetwork({}, fakeCore({ team, rows }).deps);
  const b = (await n.agents()).agents.find((x) => x.name === "new lead").id;
  // Red before: the row was simply B's, with nothing saying the match rested on its address.
  assert.deepEqual((await n.requests(b)).requests.map((x) => [x.summary, x.addressOnly]), [["Older request", true]]);
  assert.deepEqual((await n.sent()).sent.map((x) => [x.agentName, x.agentId, x.addressOnly]), [["new lead (matched by address only)", b, true]]);
  const get = await serveCore(t, fakeCore({ team, rows }));
  const id = (await (await get("/api/studio/network")).json()).agents.find((x) => x.name === "new lead").id;
  assert.deepEqual((await (await get("/api/studio/network/sent")).json()).sent.map((x) => [x.agentName, x.addressOnly]), [["new lead (matched by address only)", true]]);
  assert.equal((await (await get(`/api/studio/network/${id}/requests`)).json()).requests[0].addressOnly, true);
  // A roster with no connections (an older hub) keys by address throughout: nothing extra to say.
  const plain = createCoreNetwork({}, fakeCore({ team: teamOf([entry(ADDR_X, "new lead")]), rows }).deps);
  const p = (await plain.agents()).agents.find((x) => x.name === "new lead").id;
  assert.equal((await plain.requests(p)).requests[0].addressOnly, undefined);
});

// The same older exchange, answered, as the page draws it: B's conversation and its wall tile name the answer's agent with the
// match's uncertainty, never as B. An exchange that records its connection reads as before.
test("an address-only exchange is drawn with its uncertainty in the conversation, the agent's Work tab and the wall, never as the current holder's", async () => {
  const { threadItem, byAddressOnly } = await import("../web/places/agents/index.mjs");
  const { exchangeMessages, tileMessages, netStatus } = await import("../web/places/agents/wall.mjs");
  const { toHtml } = await import("./browser/tpl-string.mjs"), { trusted } = await import("../web/shell/tpl.mjs");
  const team = teamOf([entry(ADDR_X, "new lead", { connection: CON_B })]);
  const rows = [row("qitem-20261219000000-eeeeeeeeeeeeeeee", ADDR_X, "Older request", { state: "done", resolution: "The answer A gave", tsUpdated: "2026-12-19T00:10:00.000Z" }),
    peerRow("qitem-20261220000600-cccccccccccccccc", ADDR_X, "To the new holder", CON_B, { tsCreated: "2026-12-20T00:06:00.000Z" })];
  const n = createCoreNetwork({}, fakeCore({ team, rows }).deps);
  const b = (await n.agents()).agents.find((x) => x.name === "new lead").id;
  const [mine, older] = (await n.requests(b)).requests;
  assert.deepEqual([mine.summary, mine.addressOnly, older.summary, older.addressOnly], ["To the new holder", undefined, "Older request", true]);
  const words = byAddressOnly("new lead");
  assert.equal(words, "new lead (matched by address only)", "the words Sent uses");
  const drawn = toHtml(threadItem(older, "new lead", trusted(`<div class="bub">${older.answer}</div>`)));
  // Red before: the answer's label was "new lead", saying B wrote A's answer.
  assert.match(drawn, /<span class="lab">new lead \(matched by address only\)<\/span><div class="bub">The answer A gave<\/div>/);
  assert.doesNotMatch(drawn, /<span class="lab">new lead<\/span>/);
  assert.match(toHtml(threadItem({ ...older, direction: "received", answer: undefined }, "new lead")), /<span class="lab">new lead \(matched by address only\)/);
  assert.match(toHtml(threadItem(mine, "new lead")), /You/, "an exchange with its connection reads as before");
  const tile = toHtml(tileMessages({ name: "new lead" }, exchangeMessages([mine, older])));
  // Red before: the tile's answer line read "new lead".
  assert.match(tile, /new lead \(matched by address only\)[^<]*<\/span><div class="wtx">The answer A gave/);
  assert.equal(netStatus({ name: "new lead" }, [{ ...older, direction: "sent", state: "in-progress", claimedAt: null, answer: undefined }]),
    "Claimed by new lead (matched by address only)", "a status that names the agent says so too");
});

test("only a binding Core holds, or an old flat seat with its ids, is told to rename; one still waiting for the hub's ids says that", async () => {
  // Red before: an account binding still on its old flat seat, waiting for its first identities answer (Core's held is null: its name
  // fits), fell through to WHY.held and was told to rename its seat.
  const flatWaiting = binding({ hubSeat: "workshop-lead@n-net7f3a9c", installationId: "neti-1", held: null, connectionId: null, networkId: null });
  const c = fakeCore({ bindings: [flatWaiting] }), r = await createCoreNetwork({}, c.deps).agents();
  assert.equal(r.why, WHY.waiting); assert.equal(r.notSetUp, undefined, "never 'not on a network'");
  assert.ok(!c.calls.some(([, p]) => /\/peers$/.test(p)), "not read as a network to show");
  const said = "Waiting for the hub's ids for this participant (its connection and network), so no work is taken yet.";
  assert.equal((await createCoreNetwork({}, fakeCore({ bindings: [{ ...flatWaiting, lastError: said }] }).deps).agents()).why, said, "Core's words for its last pass");
  const held = "research-helper@team can't join the network: its member 'research-helper' has a dash.";
  assert.equal((await createCoreNetwork({}, fakeCore({ bindings: [{ ...flatWaiting, held }] }).deps).agents()).why, held, "Core's held words win");
  assert.doesNotMatch(WHY.waiting, /renam/);
  // The held words for an agent, exactly.
  assert.equal(WHY.held, "This agent is held on the network: its name doesn't fit the network's naming rule (pod-seat, one dash, lowercase letters and digits), so it takes no network work until it's renamed in its rig.");
});

test("the pinned send and a person notice: the host's request check takes person:<name> as it takes person:owner, and a send's peerConnection beside an address", async () => {
  const { OWNER_NOTICE, ADDRESS } = await import("../modules/network/core.mjs");
  const src = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  const def = src.slice(src.indexOf("const NET_REQUEST_FIELDS"), src.indexOf("const daemonPost"));
  const networkRequest = new Function("OWNER_NOTICE", "NETWORK_ADDRESS", "PERSON_SEAT", `${def}; return networkRequest;`)(OWNER_NOTICE, ADDRESS, PERSON_SEAT);
  const p = "/api/network/bindings/netb-0001/requests", notice = { requestId: "qitem-20261220000000-0123456789abcdef", body: "https://studio.example.test/needs", summary: "asker=build" };
  // Red before: only person:owner passed, so every named person's notice (needs-notify's person:<name>) was refused by the host.
  assert.equal(networkRequest(p, { ...notice, peer: "person:Blair" }), true);
  assert.equal(networkRequest(p, { ...notice, peer: OWNER_NOTICE }), true);
  assert.equal(networkRequest(p, { ...notice, peer: "person:Blair", body: "hi" }), false, "one https link and nothing else");
  for (const peer of ["person:", "person: Blair", "person:Blair\n", `person:${"x".repeat(121)}`]) assert.equal(networkRequest(p, { ...notice, peer }), false, JSON.stringify(peer));
  // Red before: any fifth field was refused, so a send carrying the agent's connection never reached Core.
  const send = { peer: ADDR_X, requestId: notice.requestId, body: "Please review.", summary: "Please review." };
  assert.equal(networkRequest(p, send), true); assert.equal(networkRequest(p, { ...send, peerConnection: CON_A }), true);
  assert.equal(networkRequest(p, { ...notice, peer: "person:Blair", peerConnection: CON_A }), false, "never beside a person notice");
  for (const peerConnection of ["", "con a", 7]) assert.equal(networkRequest(p, { ...send, peerConnection }), false, JSON.stringify(peerConnection));
  assert.equal(networkRequest(p, { ...send, peerConnection: CON_A, extra: 1 }), false, "no other field");
  // Only a whole roster address (or a person notice) is a write this machine makes: a short one isn't.
  for (const peer of ["advisor-lead", "name-claude1@n-net7f3a9c"]) assert.equal(networkRequest(p, { ...send, peer }), false, peer);
});

test("an old flat hub seat in a row from before the address change is still redacted in free text, never read as an address", async () => {
  const { redactHub, displaySummary, networkTitle } = await import("../server/places/lib/items.mjs");
  // Red before: the address change dropped the flat form from redactHub, so these read as written, account id and all.
  assert.equal(redactHub("Ask cus-example0000001-northwind-research@n-cus-example0000001 for the copy"), "Ask a network agent for the copy");
  assert.equal(displaySummary({ qitemId: "qitem-x", summary: "Ask demo-agent@n-test01 for the copy" }), "Ask a network agent for the copy");
  assert.equal(redactHub("Reply to bob@n-tech.example today"), "Reply to bob@n-tech.example today", "an e-mail stays as written");
  assert.equal(redactHub("Ask lead-agent@acme@host-1a2b3c4d."), "Ask lead-agent.", "the address form reads as before");
  assert.equal(networkTitle("From claude-ai@n-netb0example00000000000000001 via network hub: x", {})?.from, null, "no name is read from it");
});

test("Work keys a network row's agent by the connection Core tagged it with (requester or recipient); an older row is named by its address", () => {
  // The host's lookups (netName/netId): by the row's connection when it has one, else by address.
  const byConnection = { [CON_A]: { name: "team-lead", id: "a1" } }, byAddress = { [ADDR_X]: { name: "new lead", id: "b1" } };
  const who = { netName: (s, c) => (c ? byConnection[c]?.name : byAddress[s]?.name) ?? null, netId: (s, c) => (c ? byConnection[c]?.id : byAddress[s]?.id) ?? null,
    netAddress: (s, c) => (c === CON_A ? ADDR_Y : null) };
  const incoming = { qitemId: "qitem-net-00000000000000000008", sourceSession: "daemon@kernel", destinationSession: "workshop-lead@hosted", state: "pending",
    summary: `From ${ADDR_X} via network hub: Which database?`, body: "Which database?", tags: [`network-requester:${ADDR_X}`, `network-requester-connection:${CON_A}`],
    tsCreated: "2026-12-20T00:00:00.000Z", tsUpdated: "2026-12-20T00:00:00.000Z" };
  // Red before: the lookups got the address only, so A's request read as from B, the agent at X now, and linked to B.
  // A's address now (Y, by its connection) is the one shown beside its name, never X, which B holds now.
  assert.deepEqual(toItem(incoming, { who }).network, { from: "team-lead", fromId: "a1", fromAddress: ADDR_Y });
  assert.deepEqual(toItem({ ...incoming, tags: [`network-requester:${ADDR_X}`] }, { who }).network, { from: "new lead", fromId: "b1", fromAddress: ADDR_X }, "no connection tag: by address, as before");
  assert.deepEqual(toItem(peerRow("qitem-20261220000000-dddddddddddddddd", ADDR_X, "Which database?", CON_A), { who }).network, { from: null, to: "team-lead", toId: "a1", toAddress: ADDR_Y });
  // A connection Studio can't name now: no id, and never B's name or link.
  const none = { netName: (s, c) => (c ? null : "new lead"), netId: (s, c) => (c ? null : "b1") };
  assert.deepEqual(toItem(incoming, { who: none }).network, { from: "team-lead" }, "the row's own address names it, with no link and no address shown");
});

// ---------- One send: the agent page's, to the agent its opaque id names, pinned to its connection ----------
// There is no send by a typed address. The agent page's send names the agent by its id; Core pins the request to that agent's connection.
const ANSWERER_CON = "con_answerer0001";
const pinnedTeam = { ...TEAM, seats: TEAM.seats.map((s) => (s.session === ANSWERER ? { ...s, connection: ANSWERER_CON } : s)) };

test("through the host: no typed-address send route; the agent page's send delivers to that agent, pinned to its connection", async (t) => {
  const core = fakeCore({ team: pinnedTeam });
  const get = await serveCore(t, core);
  const list = await (await get("/api/studio/network")).json();
  const typed = await get("/api/studio/network/requests", { method: "POST", body: JSON.stringify({ to: ANSWERER, text: "Please review." }) });
  assert.equal(typed.status, 404, "the typed-address send isn't a route");
  assert.equal(core.calls.filter(([m]) => m === "POST").length, 0, "nothing reached Core");
  const id = list.agents.find((a) => a.address === ANSWERER).id;
  const sent = await (await get(`/api/studio/network/${id}/requests`, { method: "POST", body: JSON.stringify({ text: "Please review." }) })).json();
  assert.equal(sent.ok, true);
  const [, path, body] = core.calls.filter(([m]) => m === "POST").at(-1);
  assert.equal(path, "/api/network/bindings/netb-0001/requests");
  assert.deepEqual([body.peer, body.peerConnection], [ANSWERER, ANSWERER_CON]);
});

test("the module has one send, by id; Core's address codes on it keep the send's own words", async () => {
  const c = fakeCore({ post: (_p, b) => (b.peer === ANSWERER ? { status: 404, body: { error: "peer_not_found", message: "none" } }
    : { status: 409, body: { error: "peer_ambiguous", message: "several", matches: [OTHER_LEAD, GONE_LEAD] } }) });
  const n = createCoreNetwork({}, c.deps);
  assert.equal(n.sendTo, undefined, "no send by a typed address");
  const agents = (await n.agents()).agents;
  // The agent left the network since this roster read: the send's own words, with or without a connection.
  assert.deepEqual(await n.send(agents.find((a) => a.address === ANSWERER).id, { text: "Hi" }), { ok: false, why: WHY.unknownAgent });
  assert.deepEqual(await n.send(agents.find((a) => a.address === OTHER_LEAD).id, { text: "Hi" }), { ok: false, why: "The network didn't accept this request." });
});

test("no active binding: the newest ended one that knows its network is shown, never the oldest by list order", async () => {
  const old = binding({ id: "netb-old0000000000000001", hubSeat: `ws-abcd1234-lead@n-${NET}`, networkId: null, connectionId: null, state: "revoked", updatedAt: "2026-12-03T18:28:21.176Z" });
  const newer = binding({ id: "netb-new0000000000000002", state: "disconnected", updatedAt: "2026-12-22T09:00:00.000Z" });
  for (const bindings of [[old, newer], [newer, old]]) {
    const r = await createCoreNetwork({}, fakeCore({ bindings }).deps).agents();
    assert.equal(r.ended?.state, "disconnected", JSON.stringify(r.ended)); assert.equal(r.ended?.at, "2026-12-22T09:00:00.000Z");
  }
});

test("a pinned network id still shows a binding waiting for its ids as waiting, never 'not on this machine'", async () => {
  const waiting = binding({ id: "netb-wait000000000000003", networkId: null, connectionId: null });
  const r = await createCoreNetwork({ networkBinding: NET }, fakeCore({ bindings: [waiting] }).deps).agents();
  assert.notEqual(r.notSetUp, true, JSON.stringify(r)); assert.ok(r.why && !/isn't on this machine/.test(r.why), r.why);
  // A pinned id still never shows another network's binding.
  const other = binding({ id: "netb-othr000000000000004", networkId: "netother000000000000000000" });
  const o = await createCoreNetwork({ networkBinding: NET }, fakeCore({ bindings: [other] }).deps).agents();
  assert.equal(o.notSetUp, true);
});

test("a pinned network's own ended binding is shown, never displaced by another binding still waiting for its ids", async () => {
  const ended = binding({ id: "netb-endd000000000000005", state: "disconnected", updatedAt: "2026-12-22T09:00:00.000Z" });
  const waiting = binding({ id: "netb-wait000000000000006", networkId: null, connectionId: null });
  for (const bindings of [[ended, waiting], [waiting, ended]]) {
    const r = await createCoreNetwork({ networkBinding: NET }, fakeCore({ bindings }).deps).agents();
    assert.equal(r.ended?.state, "disconnected", JSON.stringify(r)); assert.equal(r.ended?.network?.id, NET);
  }
});

test("ended bindings that both know their network: the newer wins in either order; a known network wins over a later unknown one", async () => {
  const older = binding({ id: "netb-oldr000000000000007", state: "revoked", updatedAt: "2026-12-10T09:00:00.000Z" });
  const newer = binding({ id: "netb-newr000000000000008", state: "disconnected", updatedAt: "2026-12-20T09:00:00.000Z" });
  for (const bindings of [[older, newer], [newer, older]]) {
    const r = await createCoreNetwork({}, fakeCore({ bindings }).deps).agents();
    assert.equal(r.ended?.state, "disconnected", JSON.stringify(r.ended));
  }
  const unknownLater = binding({ id: "netb-unkn000000000000009", hubSeat: `ws-abcd1234-lead@n-${NET}`, networkId: null, connectionId: null, state: "revoked", updatedAt: "2026-12-24T09:00:00.000Z" });
  for (const bindings of [[unknownLater, older], [older, unknownLater]]) {
    const r = await createCoreNetwork({}, fakeCore({ bindings }).deps).agents();
    assert.equal(r.ended?.at, "2026-12-10T09:00:00.000Z", JSON.stringify(r.ended));
  }
});

test("a pin with no binding of its own: another binding still waiting for its ids reads as unverified setup, with none of its own diagnostics", async () => {
  const waiting = binding({ id: "netb-wait00000000000000a", networkId: null, connectionId: null, lastError: "could not read /home/ana/.openrig/network/credentials.json", held: "" });
  const r = await createCoreNetwork({ networkBinding: NET }, fakeCore({ bindings: [waiting] }).deps).agents();
  assert.notEqual(r.notSetUp, true, JSON.stringify(r));
  assert.doesNotMatch(JSON.stringify(r), /credentials\.json|could not read/, "that binding's own error never shows for the pin");
  assert.match(r.why, /isn't confirmed yet whether it's this network/);
  // It's still a machine not on the network yet: both public reads say notYet (a send waits for the join), never "not set up".
  const n = createCoreNetwork({ networkBinding: NET }, fakeCore({ bindings: [waiting] }).deps);
  const seat = await n.ownerPersonSeat();
  assert.equal(seat.seat, null); assert.equal(seat.notYet, true, JSON.stringify(seat)); assert.notEqual(seat.none, true);
  const asked = await n.askPerson({ requestId: "qitem-20261230080000-0123456789abcdef", seat: "person-0123456789abcdef@kernel@host-aaaa0000", summary: "Is this the right file?", body: "The home page draft." });
  assert.equal(asked.ok, false); assert.equal(asked.notYet, true, JSON.stringify(asked)); assert.notEqual(asked.none, true);
  assert.doesNotMatch(JSON.stringify([seat, asked]), /credentials\.json|could not read/, "and still none of that binding's own diagnostics");
});

// A computer's Studio: its lead is the kernel's Operator, bound to the network. Another computer's kernel agents (the Advisor, the Operator, a
// listed Queue worker) take the network's label when it's a real name; otherwise "<Name> · <place>": the name the network gives its computer
// (runsOn.machine), unless that's only an id, else the address's location. The roster names no network's default Advisor, so none reads
// plain; this computer's own read their kernel names alone. The address stays the address. A send's line names the Operator that sends it,
// never "your team's lead agent". The hub's rig_team entries as it sends them.
const OP_LOCAL = "operator-agent@kernel", OP_HUB = `${OP_LOCAL}@host-abcd1234`, ADV_HUB = "advisor-lead@kernel@host-abcd1234";
const LABELLED = "advisor-lead@kernel@host-1a2b3c4d", NAMED = "advisor-lead@kernel@host-5e6f7a8b", UNNAMED = "advisor-lead@kernel@host-9c0d1e2f";
const BARE_LABEL = "advisor-lead@kernel@host-3a4b5c6d", THEIR_OP = "operator-agent@kernel@host-5e6f7a8b", DOTTED = "advisor-lead@kernel@host-7d8e9f0a";
const FRIENDLY_OP = "operator-agent@kernel@macmini", ID_MACHINE = "operator-agent@kernel@cloud1", THEIR_QUEUE = "queue-worker@kernel@host-5e6f7a8b";
const RENAMED_OP = "operator-agent@kernel@host-2b3c4d5e";
const kernelCore = () => {
  const team = { ...TEAM, seats: [entry(OP_HUB, "operator-agent"), entry(ADV_HUB, "advisor-lead"),
    entry(LABELLED, "Advisor · Mac mini", { connection: "con_adv1a2b", runsOn: { machine: "Mac mini" } }),
    entry(NAMED, "advisor-lead", { connection: "con_adv5e6f", runsOn: { machine: "Studio desk" } }),
    entry(UNNAMED, "advisor-lead", { connection: "con_adv9c0d" }),
    entry(BARE_LABEL, "Advisor", { connection: "con_adv3a4b", runsOn: { machine: "Work laptop" } }),
    entry(THEIR_OP, THEIR_OP, { connection: "con_op5e6f", runsOn: { machine: "Studio desk" } }),
    entry(DOTTED, "advisor.lead", { connection: "con_adv7d8e", runsOn: { machine: "Den" } }),
    entry(FRIENDLY_OP, "operator-agent", { connection: "con_opmacm" }),
    entry(ID_MACHINE, "Operator", { connection: "con_opcld1", runsOn: { machine: "host-77aa88bb" } }),
    entry(THEIR_QUEUE, "queue-worker", { connection: "con_qw5e6f", runsOn: { machine: "Studio desk" } }),
    entry(RENAMED_OP, "Night shift", { connection: "con_op2b3c", runsOn: { machine: "Attic" } })] };
  const c = fakeCore({ team, bindings: [binding({ localSession: OP_LOCAL, hubSeat: OP_HUB })] });
  c.deps.lead = OP_LOCAL; c.deps.ownSeats = () => [OP_HUB, ADV_HUB];
  return c;
};
const KERNEL_NAMES = [["Advisor · Mac mini", LABELLED], ["Advisor · Studio desk", NAMED], ["Advisor · host-9c0d1e2f", UNNAMED], ["Advisor · Work laptop", BARE_LABEL],
  ["Operator · Studio desk", THEIR_OP], ["Advisor · Den", DOTTED], ["Operator · macmini", FRIENDLY_OP], ["Operator · cloud1", ID_MACHINE],
  ["Queue worker · Studio desk", THEIR_QUEUE], ["Night shift", RENAMED_OP]];

test("kernel agents on another computer: the network's real label, else <Name> · <its computer's name>, else · <its location>; never plain", async () => {
  const n = createCoreNetwork({}, kernelCore().deps), r = await n.agents();
  assert.deepEqual(r.agents.map((a) => [a.name, a.address]), KERNEL_NAMES);
  assert.deepEqual([LABELLED, NAMED, UNNAMED, THEIR_OP, FRIENDLY_OP].map((x) => n.nameFor(x)),
    ["Advisor · Mac mini", "Advisor · Studio desk", "Advisor · host-9c0d1e2f", "Operator · Studio desk", "Operator · macmini"], "an inbound item names them the same way");
  // The roster says no network's default Advisor, so no other computer's kernel agent reads plain; a bare "Advisor" label is no name.
  for (const a of r.agents) assert.ok(!KERNEL_TEAM_NAMES.includes(a.name), `never plain: ${a.name}`);
  // A machine name that's only an id is never the place: the location stands in ("cloud1", not "host-77aa88bb").
  assert.ok(!r.agents.some((a) => a.name.includes("host-77aa88bb")));
  // This computer's own (the bound Operator, its Advisor) by their kernel names alone.
  assert.deepEqual([OP_HUB, ADV_HUB].map((x) => n.nameFor(x)), ["Operator", "Advisor"]);
  const other = buildModel({ hereName: "Studio", net: r }).locations.find((l) => l.kind === "elsewhere");
  assert.equal(other?.name, LWORDS.elsewhereNet);
  assert.deepEqual(other.rows.map((x) => [x.name, x.address]), KERNEL_NAMES, "each reads apart, with no '· #<id>'");
  // Live's rule (namesOf) is the local agents' and is left alone: this computer's own Advisor keeps its plain name beside them.
  const here = buildModel({ hereName: "Studio", agents: [{ id: "advisor-lead@kernel", name: "Advisor", rig: "kernel", pod: "advisor", app: "claude-code", state: "running", capabilities: { conversation: true }, about: {} }], net: r });
  assert.equal(here.rows.find((x) => x.id === "advisor-lead@kernel")?.name, "Advisor");
});

test("this computer's own kernel agent listed under another address is still its own by its connection: its plain kernel name, no place (CodeRabbit on #5330)", async () => {
  const c = kernelCore(); c.deps.ownConnections = () => ["con_adv5e6f"];   // NAMED is this computer's Advisor, listed under a new address
  const n = createCoreNetwork({}, c.deps); await n.agents();
  assert.equal(n.nameFor(NAMED), "Advisor", "not 'Advisor · Studio desk': it has no other place");
  assert.equal(n.nameFor(THEIR_OP), "Operator · Studio desk", "another computer's keeps its place");
});

test("this computer's own kernel agent: About's 'as' names it the same on both network modules, by its address or its connection (CodeRabbit on #5330)", async () => {
  const { leadNetworkOf } = await import("../server/host.mjs");
  const { default: createServerNetwork } = await import("../modules/network/server.mjs");
  // Core's module: the Advisor bound here (ADV_HUB, label "advisor-lead"), and NAMED, this computer's Advisor listed under another address.
  const c = kernelCore(); c.deps.ownConnections = () => ["con_adv5e6f"];
  const core = await createCoreNetwork({}, c.deps).agents();
  // The server module, given the same member as its own.
  const RIG = "n-cus-aaaaaaaa01", dir = fs.mkdtempSync(path.join(os.tmpdir(), "net-")), keyFile = path.join(dir, "studio.key");
  fs.writeFileSync(keyFile, "conn01.cus_AAAAAAAA01.s3cr3t-value-never-shown-0123456789\n"); fs.chmodSync(keyFile, 0o600);
  const team = { rig: { name: RIG, displayName: "Bench" }, seats: [{ session: ADV_HUB, logicalId: "kernel.advisor", runtime: "terminal", kind: "agent", sessionStatus: "running", activity: {}, label: "advisor-lead" }] };
  const fetchImpl = async (_u, init) => { const b = JSON.parse(init.body); if (!("id" in b)) return new Response(null, { status: 202 });
    const result = b.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "openrig" } }
      : b.params?.name === "rig_team" ? { content: [{ type: "text", text: JSON.stringify(team) }], structuredContent: team } : { content: [{ type: "text", text: "[]" }], structuredContent: { items: [] } };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, result }), { status: 200, headers: { "content-type": "application/json" } }); };
  const server = await createServerNetwork({}, { binding: { endpoint: "https://network-mcp.openrig.ai/n/example01/mcp", keyFile, expectNetwork: RIG, seat: `cus-aaaaaaaa01-studio-maya@${RIG}` },
    fetchImpl, log: () => {}, ownSeats: () => [ADV_HUB] }).agents();
  assert.equal(leadNetworkOf(server, [ADV_HUB])?.as, "Advisor", "the server module");
  assert.equal(leadNetworkOf(core, [ADV_HUB])?.as, "Advisor", "Core's module, by its address: never 'advisor-lead'");
  assert.equal(leadNetworkOf(core, ["advisor-lead@kernel@elsewhere"], ["con_adv5e6f"])?.as, "Advisor", "Core's module, by its connection");
});

test("a send from a computer's Studio: from your Operator (the bound seat, sentAsAddress), said by that name, never as the team's lead agent", async (t) => {
  const r = await createCoreNetwork({}, kernelCore().deps).agents();
  assert.deepEqual([r.sentAs, r.sentAsAddress], ["Operator", OP_HUB]);
  const get = await serveCore(t, kernelCore(), { lead: OP_LOCAL });
  const page = await (await get("/api/studio/network")).json();
  assert.deepEqual([page.sentAs, page.sentAsAddress], ["Operator", OP_HUB], "no new payload field: the bound seat decides");
  const { sentAsLine, bindingPair } = await import("../web/places/agents/index.mjs");
  const line = (address) => sentAsLine(page.agents.find((a) => a.address === address).name, page.sentAs, OP_LOCAL, "Bench", true, page.sentAsAddress);
  assert.equal(line(LABELLED), "Advisor · Mac mini sees this from your Operator.");
  assert.equal(line(NAMED), "Advisor · Studio desk sees this from your Operator.");
  assert.equal(line(UNNAMED), "Advisor · host-9c0d1e2f sees this from your Operator.");
  assert.equal(line(THEIR_OP), "Operator · Studio desk sees this from your Operator.");
  // A network that names their Operator plainly, as yours: "your" reads them apart, never Live's rule over two addresses' locations.
  assert.equal(bindingPair({ name: "Operator", address: THEIR_OP, sentAs: page.sentAs, sentAsAddress: page.sentAsAddress, lead: OP_LOCAL }).pair, null);
  assert.equal(sentAsLine("Operator", "Operator", OP_LOCAL, "Bench", true, OP_HUB), "Operator sees this from your Operator.");
  assert.equal(sentAsLine("Operator", "Advisor", null, "Bench", true, ADV_HUB), "Operator sees this from your Advisor.");
  assert.equal(NWORDS.sentAsKernel("Operator", "Advisor"), "Operator sees this from your Advisor.");
});

test("the composer's line for any other sender is 0.8.4's: a lead, a renamed lead, a machine with no lead, OpenRig's own sender", async () => {
  const { sentAsLine } = await import("../web/places/agents/index.mjs");
  assert.equal(sentAsLine("bench-answer", "workshop-lead", LEAD_LOCAL, "Bench", true, LEAD_HUB), "bench-answer sees this from workshop-lead, your team's lead agent.");
  assert.equal(sentAsLine("bench-answer", "workshop-lead-2", LEAD_LOCAL, "Bench", true, LEAD_HUB),
    "bench-answer sees this from your team's lead agent, workshop-lead, which is called workshop-lead-2 on Bench.");
  assert.equal(sentAsLine("bench-answer", "dev-build", null, "Bench", false, "dev-build@alpha@host-1a2b3c4d"), "bench-answer sees this from dev-build.");
  assert.equal(sentAsLine("bench-answer", "workshop-lead", LEAD_LOCAL, "Bench"), "bench-answer sees this from workshop-lead, your team's lead agent.", "no seat: as before");
  assert.equal(sentAsLine("bench-answer", "daemon", null, "Bench", false, "daemon@kernel@host-abcd1234"), "bench-answer sees this from daemon.", "OpenRig's own sender is no kernel member");
});

// #5330: a kernel row's generated name is kept whole on the server too, in Work's titles and the sent list.
test("a kernel agent's generated name stays whole in Work's titles and the sent list, on the server as on the page; another agent's label is still cut (#5330)", async (t) => {
  const { listedName } = await import("../web/places/agents/names.mjs");
  const KOP = "operator-agent@kernel@host-4c5d6e7f", PAT = "pat-codex@chats@codex", CON_K = "con_opacme1", CON_P = "con_patcdx1";
  const team = teamOf([entry(KOP, "operator-agent", { connection: CON_K, runsOn: { machine: "Acme's OpenRig team lead (acme)" } }),
    entry(PAT, "pat-codex (Pat's agent, invited)", { connection: CON_P })]);
  const rows = [peerRow("qitem-20261228160000-aaaaaaaaaaaaaaaa", KOP, "To the kernel's Operator", CON_K), peerRow("qitem-20261228160100-bbbbbbbbbbbbbbbb", PAT, "To Pat's", CON_P)];
  const whole = "Operator · Acme's OpenRig team lead (acme)";
  assert.equal(listedName(whole, KOP), whole, "a kernel address: never parsed");
  assert.equal(listedName("pat-codex (Pat's agent, invited)", PAT), "pat-codex");
  assert.equal(listedName(whole, null), "acme", "no address: read as any label, as before");
  const get = await serveCore(t, fakeCore({ team, rows }));
  const sent = (await (await get("/api/studio/network/sent")).json()).sent.map((x) => x.agentName).sort();
  assert.deepEqual(sent, [whole, "pat-codex"]);
  // Work's titles name an agent through the host's netName: the same helper, by the row's address.
  const host = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  assert.match(host, /const netName = \(session, connection\) => \{ try \{ const n = net\?\.nameFor\?\.\(session, connection\); return typeof n === "string" && n \? listedName\(n, session\) : null;/);
});

test("a kernel member whose network label is its seat with whose it is reads its generated name; a real label loses only its whose (#5330)", async () => {
  const A = "advisor-lead@kernel@host-6a7b8c9d", O = "operator-agent@kernel@host-6a7b8c9d";
  const team = teamOf([entry(A, "advisor-lead (the network owner's agent)", { connection: "con_adv6a7b", runsOn: { machine: "Back office" } }),
    entry(O, "Night shift (Sam's agent, invited)", { connection: "con_op6a7b", runsOn: { machine: "Back office" } })]);
  const n = createCoreNetwork({}, fakeCore({ team }).deps), r = await n.agents();
  assert.deepEqual([A, O].map((x) => r.agents.find((a) => a.address === x)?.name), ["Advisor · Back office", "Night shift"]);
  assert.deepEqual([A, O].map((x) => n.nameFor(x)), ["Advisor · Back office", "Night shift"]);
  // Whose it is still comes from the label, never from the name.
  assert.equal(r.agents.find((a) => a.address === A)?.label, "advisor-lead (the network owner's agent)");
});

test("which binding, when the lead has none: this Studio's one bound kernel seat's (a Studio led by its unbound Advisor shows the Operator's network); two kernel seats on two networks is still no guess", async () => {
  const advisor = "advisor-lead@kernel";
  const operator = binding({ id: "netb-op", localSession: "operator-agent@kernel", hubSeat: "operator-agent@kernel@host-1a2b3c4d", networkId: "netop" });
  const other = binding({ id: "netb-x", localSession: "x-1@r", hubSeat: "x-1@r@host-1a2b3c4d", networkId: "netx" });
  const c = fakeCore({ bindings: [other, operator] });
  const n = await createCoreNetwork({}, { ...c.deps, lead: advisor }).network();
  assert.equal(n.network?.id, "netop", "the bound kernel seat's network, not 'more than one network'");
  assert.ok(c.calls.some(([m, p]) => m === "GET" && p === "/api/network/bindings/netb-op/peers"));
  const twoKernel = [operator, binding({ id: "netb-k2", localSession: "other-seat@kernel", hubSeat: "other-seat@kernel@host-1a2b3c4d", networkId: "netk2" })];
  assert.equal((await createCoreNetwork({}, { ...fakeCore({ bindings: twoKernel }).deps, lead: advisor }).agents()).why, WHY.several);
});

test("an unbound lead with its kernel seat's binding history (an old revoked one and a newer disconnected one) shows that newer ended binding, as when that seat led", async () => {
  const old = binding({ id: "netb-op1", localSession: "operator-agent@kernel", hubSeat: "operator-agent@kernel@host-1a2b3c4d", networkId: "netold", state: "revoked", updatedAt: "2030-03-01T10:00:00.000Z" });
  const newer = binding({ id: "netb-op2", localSession: "operator-agent@kernel", hubSeat: "operator-agent@kernel@host-1a2b3c4d", networkId: "netnew", state: "disconnected", updatedAt: "2030-03-20T10:00:00.000Z" });
  const asLead = await createCoreNetwork({}, { ...fakeCore({ bindings: [old, newer] }).deps, lead: "operator-agent@kernel" }).network();
  const unbound = await createCoreNetwork({}, { ...fakeCore({ bindings: [old, newer] }).deps, lead: "advisor-lead@kernel" }).network();
  assert.equal(unbound.notSetUp, undefined, JSON.stringify(unbound));
  assert.deepEqual(unbound.ended, asLead.ended, "the same ended binding as when the Operator led");
  assert.equal(unbound.ended?.network?.id, "netnew");
});

test("the lead is read when the network is read, so a lead that changes on reload (an Advisor added after start) is followed without a restart", async () => {
  let now = "operator-agent@kernel";
  const op = binding({ id: "netb-op", localSession: "operator-agent@kernel", hubSeat: "operator-agent@kernel@host-1a2b3c4d", networkId: "netop" });
  const adv = binding({ id: "netb-adv", localSession: "advisor-lead@kernel", hubSeat: "advisor-lead@kernel@host-1a2b3c4d", networkId: "netadv" });
  let t = Date.parse("2030-04-01T10:00:00Z");
  const c = fakeCore({ bindings: [op, adv] }), n = createCoreNetwork({}, { ...c.deps, lead: () => now, now: () => t });
  assert.equal((await n.network()).network?.id, "netop");
  now = "advisor-lead@kernel"; t += 16_000;   // past the roster's 15 s cache, as a reload's next read is
  assert.equal((await n.network()).network?.id, "netadv", "the same network module, the lead read now");
});
