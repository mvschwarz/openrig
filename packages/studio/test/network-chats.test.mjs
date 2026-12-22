// Work's first-pass line counts the network's chats that report, and asks one that hasn't. The chats come from Studio's own network roster
// (the one team read Studio already makes, its binding choice and failure handling), and who has reported from Core's one read of the
// network's report items (GET /api/network/bindings/:id/reports), matched by the chat's connection, else its address. Invented values.
import test from "node:test";
import assert from "node:assert/strict";
import createCoreNetwork from "../modules/network/core.mjs";

const NET = "netexample0000000000000000c3", HUB = "lead-agent@my-rig@host-abcd1234", BINDING = "netb-0000example0000000c";
const entry = (session, label, connection, app, more = {}) => ({ logicalId: "x.y", session, pod: "x", role: null, runtime: app, kind: "agent", sessionStatus: "remote",
  activity: "unknown", reportsTo: [], delegatesTo: [], label, roster: `network-${NET}`, capabilities: [], useWhen: "", caveat: null,
  participant: { app, kind: "agent" }, whose: { role: "yours" }, ...(connection ? { connection } : {}), presence: { lastCallAt: null }, ...more });
const team = { rig: { id: "01T", name: NET, displayName: "Example team" }, lead: null, hostedMembers: [
  entry("maya-claude1@chats@claude", "Trip planner", "con_trip", "claude", { chatUrl: "https://claude.ai/chat/t" }),
  entry("maya-chatgpt1@chats@chatgpt", "ChatGPT 1", "con_gpt", "chatgpt", { chatUrl: "javascript:alert(1)" }),
  entry("maya-grok1@chats@grok", "Grok 1", "con_grok", "grok", { connected: false, disconnectedAt: "2026-12-01T00:00:00.000Z" }),
  entry("maya-gemini1@chats@gemini", "Gemini 1", null, "gemini")],
  seats: [entry(HUB, "lead", "con_lead", "openrig"), entry("builder-lead@workshop@host-ffff0000", "Builder", "con_builder", "claude-code")] };
function network(reports, { reads = [] } = {}) {
  const get = async (p) => { reads.push(p);
    return p === "/api/network/bindings" ? { status: 200, body: { bindings: [{ id: BINDING, nodeId: "n1", localSession: "lead-agent@my-rig", hubSeat: HUB, connectionId: "con_lead", networkId: NET, state: "active" }], installations: [], connector: null } }
      : /\/peers$/.test(p) ? { status: 200, body: { bindingId: BINDING, hubSeat: HUB, team } }
      : p === `/api/network/bindings/${BINDING}/reports` ? reports : { status: 404, body: null }; };
  return createCoreNetwork({}, { get, post: async () => ({ status: 500, body: null }), lead: "lead-agent@my-rig", ownSeats: () => [HUB], secret: Buffer.alloc(32, 7), log: () => {} });
}

test("the roster's connected chats, each reported by connection or address, with only a safe chat link; seats and left chats aren't chats", async () => {
  const reads = [];
  const n = network({ status: 200, body: { bindingId: BINDING, offered: true, complete: true, reporters: [{ address: "someone-else@chats@claude", connection: "con_trip" }, { address: "maya-gemini1@chats@gemini", connection: null }] } }, { reads });
  const chats = await n.chats();
  assert.deepEqual(chats.map((c) => [c.address, c.name, c.reported, c.chatUrl]), [
    ["maya-claude1@chats@claude", "Trip planner", true, "https://claude.ai/chat/t"],   // its connection reported (under an address it has since left)
    ["maya-chatgpt1@chats@chatgpt", "ChatGPT 1", false, null],                        // a javascript: link is never a link
    ["maya-gemini1@chats@gemini", "Gemini 1", true, null]]);                          // no connection: by address
  assert.equal(reads.filter((p) => p.endsWith("/reports")).length, 1, "one reports read, whatever the number of chats");
});

test("nothing is guessed: reports unread or not offered is null for every chat; a bounded read leaves the unmatched ones unknown", async () => {
  for (const reports of [{ status: 502, body: null }, { status: 200, body: { offered: false, complete: false, reporters: [] } }])
    assert.deepEqual((await network(reports).chats()).map((c) => c.reported), [null, null, null]);
  const bounded = await network({ status: 200, body: { offered: true, complete: false, reporters: [{ address: "maya-claude1@chats@claude", connection: "con_trip" }] } }).chats();
  assert.deepEqual(bounded.map((c) => c.reported), [true, null, null]);
});
