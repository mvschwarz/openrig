// A network agent's connection, from the hub's team read (0.8.2): an opaque id names the agent, and its join-issued connection is
// what its work and messages are kept under. One an agent this machine never exchanged with has too; this Studio's own seat has none.
import test from "node:test";
import assert from "node:assert/strict";
import createCoreNetwork from "../modules/network/core.mjs";

const NET = "netexample0000000000000000b2", HUB = "lead-agent@my-rig@host-abcd1234";
const entry = (session, label, connection) => ({ logicalId: "x.y", session, pod: "x", role: null, runtime: "openrig", kind: "agent", sessionStatus: "remote",
  activity: "unknown", reportsTo: [], delegatesTo: [], label, roster: `network-${NET}`, capabilities: [], useWhen: "", caveat: null,
  participant: { app: "openrig", kind: "" }, whose: { role: "yours" }, ...(connection === undefined ? {} : { connection }),
  presence: { lastCallAt: null, lastWake: null, checkIn: { status: "checking-in", lastCheckInAt: "2026-01-01T00:00:00.000Z", expectedMinutes: 1, onRequest: false } } });
const team = { rig: { id: "01T", name: NET, displayName: "Example team" }, lead: null, hostedMembers: [],
  seats: [entry(HUB, "lead", "con_lead"), entry("reader@chats@gemini", "Reader", "con_reader"), entry("builder-lead@workshop@host-ffff0000", "Builder", "con_builder"),
    entry("tester-lead@workshop@host-0000aaaa", "Tester")] };
const get = async (p) => (p === "/api/network/bindings" ? { status: 200, body: { bindings: [{ id: "netb-0000example0000000b", nodeId: "n1", localSession: "lead-agent@my-rig",
  hubSeat: HUB, connectionId: "con_lead", networkId: NET, state: "active" }], installations: [], connector: null } }
  : /\/peers$/.test(p) ? { status: 200, body: { bindingId: "netb-0000example0000000b", hubSeat: HUB, team } } : { status: 404, body: null });
const network = () => createCoreNetwork({}, { get, post: async () => ({ status: 500, body: null }), lead: "lead-agent@my-rig", ownSeats: () => [HUB],
  secret: Buffer.alloc(32, 9), log: () => {} });

test("each agent's id answers its own connection from the team read, kept exactly as the hub gave it, with that read's network", async () => {
  const n = network();
  const agents = (await n.agents()).agents;
  for (const [name, connection] of [["Reader", "con_reader"], ["Builder", "con_builder"]]) {
    const a = agents.find((x) => x.name === name); assert.ok(a, name);
    const r = await n.connectionOf(a.id);
    assert.deepEqual([r.connection, r.network?.id], [connection, NET], name);
  }
});

test("an agent the hub lists without a connection, and an unknown id, answer why instead of a guess", async () => {
  const n = network();
  const tester = (await n.agents()).agents.find((x) => x.name === "Tester"); assert.ok(tester);
  // Failure would look like: a connection derived from the address, or another agent's connection.
  const none = await n.connectionOf(tester.id);
  assert.equal(none.connection, undefined); assert.equal(typeof none.why, "string");
  const unknown = await n.connectionOf("seat-not-on-this-network");
  assert.equal(unknown.connection, undefined); assert.equal(typeof unknown.why, "string");
});

test("this Studio's own seat isn't an agent it can look up", async () => {
  const n = network();
  assert.equal((await n.agents()).agents.some((a) => a.name === "lead"), false);
});

test("an agent's group comes through the team read when the hub names one of the five; anything else is left out", async () => {
  const seats = [entry(HUB, "lead", "con_lead"), { ...entry("ann-notes@claudecode@claude", "Claude Code Project 1", "con_proj"), participant: { app: "claude", kind: "" }, group: "coding" },
    { ...entry("ann-chat1@chats@claude", "Trip planner", "con_chat"), participant: { app: "claude", kind: "" } }, { ...entry("odd@chats@claude", "Odd", "con_odd"), group: "admin" }];
  const getG = async (p) => (/\/peers$/.test(p) ? { status: 200, body: { bindingId: "netb-0000example0000000b", hubSeat: HUB, team: { ...team, seats } } } : get(p));
  const n = createCoreNetwork({}, { get: getG, post: async () => ({ status: 500, body: null }), lead: "lead-agent@my-rig", ownSeats: () => [HUB], secret: Buffer.alloc(32, 9), log: () => {} });
  const by = Object.fromEntries((await n.agents()).agents.map((a) => [a.name, a]));
  assert.equal(by["Claude Code Project 1"].group, "coding");
  assert.equal(by["Trip planner"].group, undefined);
  assert.equal(by.Odd.group, undefined, "only one of the five passes");
});
