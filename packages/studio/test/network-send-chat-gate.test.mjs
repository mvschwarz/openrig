// Every send to a chat agent was refused: host.mjs's write gate let a network request through only to an <name>@n-<network> seat, and
// the network lists chat agents by their own address (<pod-seat>@<rig>@<location>), so the host answered its own 403 "not a write this
// machine makes" before Core was asked. The send tests stubbed the post, so none met the gate. This pipes real sends
// (to a chat agent and to a seat) through the gate's own definition, lifted from host.mjs.
// 0.8.2: every agent's address is <pod-seat>@<rig>@<location> (a computer seat's location is its machine's id, which may carry
// uppercase or a dot from host.name), or with the network's id as a fourth part; the gate reads them with core.mjs's one ADDRESS rule.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import createCoreNetwork, { OWNER_NOTICE, ADDRESS, PERSON_SEAT } from "../modules/network/core.mjs";

const src = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
const def = src.slice(src.indexOf("const NET_REQUEST_FIELDS"), src.indexOf("const daemonPost"));
const networkRequest = new Function("OWNER_NOTICE", "NETWORK_ADDRESS", "PERSON_SEAT", `${def}; return networkRequest;`)(OWNER_NOTICE, ADDRESS, PERSON_SEAT);

const NET = "netexample0000000000000000a1", HUB = "lead-agent@my-rig@host-abcd1234";
const entry = (session, label, app) => ({ logicalId: "x.y", session, pod: "x", role: null, runtime: app, kind: "agent", sessionStatus: "remote", activity: "unknown",
  reportsTo: [], delegatesTo: [], label, roster: `network-${NET}`, capabilities: [], useWhen: "", caveat: null, participant: { app, kind: "" }, whose: { role: "yours" },
  presence: { lastCallAt: null, lastWake: null, checkIn: { status: "checking-in", lastCheckInAt: "2026-01-01T00:00:00.000Z", expectedMinutes: 1, onRequest: false } } });
const team = { rig: { id: "01T", name: NET, displayName: "Example team" }, lead: null, hostedMembers: [],
  seats: [entry(HUB, "lead", "openrig"), entry("reader@chats@gemini", "Reader", "gemini"), entry("critic@chats@chatgpt", "Critic", "chatgpt"), entry("builder-lead@workshop@host-ffff0000", "Builder", "openrig"),
    entry("tester-lead@workshop@HostSeven", "Tester", "openrig"), entry(`helper-lead@workshop@host-0000aaaa@${NET}`, "Helper", "openrig")] };

test("a send to a chat agent (its own address) crosses the host's write gate, as a send to a seat does", async () => {
  const posts = [];
  const get = async (p) => (p === "/api/network/bindings" ? { status: 200, body: { bindings: [{ id: "netb-0000example0000000a", nodeId: "n1", localSession: "lead-agent@my-rig", hubSeat: HUB, connectionId: "con_alex", networkId: NET, state: "active" }], installations: [], connector: null } }
    : /\/peers$/.test(p) ? { status: 200, body: { bindingId: "netb-0000example0000000a", hubSeat: HUB, team } } : { status: 404, body: null });
  const post = async (p, b) => { posts.push([p, b]); return { status: 201, body: { state: "sent", localQitemId: b.requestId } }; };
  const n = createCoreNetwork({}, { get, post, lead: "lead-agent@my-rig", ownSeats: () => [HUB], secret: Buffer.alloc(32, 7), log: () => {} });
  const agents = (await n.agents()).agents;
  for (const name of ["Reader", "Critic", "Builder", "Tester", "Helper"]) {
    const a = agents.find((x) => x.name === name); assert.ok(a, name);
    assert.equal((await n.send(a.id, { text: "Please read the attached plan and summarize it." })).ok, true, name);
    const [p, body] = posts.at(-1);
    assert.equal(networkRequest(p, body), true, `${name}: the gate lets it through (peer ${body.peer})`);
  }
  assert.deepEqual(posts.map(([, b]) => b.peer), ["reader@chats@gemini", "critic@chats@chatgpt", "builder-lead@workshop@host-ffff0000", "tester-lead@workshop@HostSeven",
    `helper-lead@workshop@host-0000aaaa@${NET}`]);
});

test("the gate still refuses what isn't an agent's address", () => {
  const base = { requestId: "qitem-20260101000000-0123456789abcdef", body: "hi", summary: "hi" }, p = "/api/network/bindings/netb-1/requests";
  // The old flat seat (<slug>@n-<network>) isn't an agent's address: gone, with no dual read.
  for (const peer of ["Reader A@chats@gemini", "a@b", "a@b@c@d@e", "a@b@c@Net_1", "../x@chats@claude", "x@chats", "lead@n-netexample0000000000000000a1", "", "person:mike"]) {
    assert.equal(networkRequest(p, { ...base, peer }), false, peer);
  }
  // A coding agent whose computer the network doesn't know yet has two parts, pod-seat@rig, the network's name rule: it's an
  // agent's address, with its connection beside it. Red before: refused as not a write this machine makes.
  assert.equal(networkRequest(p, { ...base, peer: "dev-coder@claudecode" }), true);
  assert.equal(networkRequest(p, { ...base, peer: "dev-coder@claudecode", peerConnection: "con_coder1" }), true);
  assert.equal(networkRequest(p, { ...base, peer: "reader@chats@gemini", extra: 1 }), false, "exactly the four fields");
  assert.equal(networkRequest("/api/network/bindings/netb-1/other", { ...base, peer: "reader@chats@gemini" }), false);
});
