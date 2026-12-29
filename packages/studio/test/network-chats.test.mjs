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

// A chat agent that takes over an address another connection used never inherits that connection's report; the same connection under an
// earlier address keeps its own; a report from before connections were recorded matches by address. Two connections, one address, in turn.
test("a report matches its connection, never another connection that later holds the same address; one without a connection, by address", async () => {
  const one = (reporter) => network({ status: 200, body: { bindingId: BINDING, offered: true, complete: true, reporters: [reporter] } }).chats()
    .then((cs) => cs.find((c) => c.address === "maya-claude1@chats@claude")?.reported);
  assert.equal(await one({ address: "old-claude1@chats@claude", connection: "con_trip" }), true, "same connection, an earlier address");
  assert.equal(await one({ address: "maya-claude1@chats@claude", connection: "con_previous" }), false, "a different connection at the same address");
  assert.equal(await one({ address: "maya-claude1@chats@claude", connection: null }), true, "a report with no connection, by address");
  const gemini = await network({ status: 200, body: { bindingId: BINDING, offered: true, complete: true, reporters: [{ address: "maya-gemini1@chats@gemini", connection: "con_any" }] } }).chats();
  assert.equal(gemini.find((c) => c.address === "maya-gemini1@chats@gemini")?.reported, true, "a chat the roster gives no connection: by address");
});

// An overdue roster (the hub slow past its refresh) is the last good one, not today's: the chats aren't said from it, so Work never keeps
// an old chat's status as a fresh read. A fresh roster answers as before.
test("an overdue roster says nothing of chats: unknown (null), never the old roster's chats as current", async () => {
  let t = 1_000_000, slow = false;
  const reports = { status: 200, body: { bindingId: BINDING, offered: true, complete: true, reporters: [] } };
  const get = async (p) => p === "/api/network/bindings" ? { status: 200, body: { bindings: [{ id: BINDING, nodeId: "n1", localSession: "lead-agent@my-rig", hubSeat: HUB, connectionId: "con_lead", networkId: NET, state: "active" }], installId: "i" } }
    : /\/peers$/.test(p) ? (slow ? new Promise(() => {}) : { status: 200, body: { bindingId: BINDING, hubSeat: HUB, team } })
    : p === `/api/network/bindings/${BINDING}/reports` ? reports : { status: 404, body: null };
  const n = createCoreNetwork({}, { get, post: async () => ({ status: 500, body: null }), lead: "lead-agent@my-rig", ownSeats: () => [HUB], secret: Buffer.alloc(32, 7), log: () => {}, now: () => t, quickMs: 0 });
  assert.equal((await n.chats())?.length, 3, "a fresh roster: its chats");
  t += 60_000; slow = true;
  assert.equal(await n.chats(), null, "past its refresh, with the hub slow: unknown");
});

test("CodeRabbit on #5331: a coding project's session comes through Claude's door (app claude) but is a coding agent (group coding): never a chat, never asked to report", async () => {
  const withProject = { ...team, hostedMembers: [...team.hostedMembers, entry("maya-proj1@code@claude", "Bakery site", "con_proj", "claude", { group: "coding" })] };
  const get = async (p) => (p === "/api/network/bindings" ? { status: 200, body: { bindings: [{ id: BINDING, nodeId: "n1", localSession: "lead-agent@my-rig", hubSeat: HUB, connectionId: "con_lead", networkId: NET, state: "active" }], installations: [], connections: [] } }
    : /\/peers$/.test(p) ? { status: 200, body: { bindingId: BINDING, hubSeat: HUB, team: withProject } }
    : p === `/api/network/bindings/${BINDING}/reports` ? { status: 200, body: { bindingId: BINDING, offered: true, complete: true, reporters: [] } } : { status: 404, body: null });
  const n = createCoreNetwork({}, { get, post: async () => ({ status: 500, body: null }), lead: "lead-agent@my-rig", ownSeats: () => [HUB], secret: Buffer.alloc(32, 7), log: () => {} });
  const chats = await n.chats();
  assert.ok(chats.some((c) => c.address === "maya-claude1@chats@claude"), "a Claude chat is still a chat");
  assert.ok(!chats.some((c) => c.address === "maya-proj1@code@claude"), "the coding project's session isn't");
});

// CodeRabbit on #5331: a roster read that's incomplete (a hosted member read failed: hostedMembersNote) or cut at its limit (bounded) lists
// only some chats, so the chats aren't said from it: unknown (null), never a count of the subset as the whole.
test("an incomplete or bounded roster says nothing of chats: unknown (null), never the subset as the full count", async () => {
  const reports = { status: 200, body: { bindingId: BINDING, offered: true, complete: true, reporters: [] } };
  const withTeam = (t) => createCoreNetwork({}, { get: async (p) => (p === "/api/network/bindings" ? { status: 200, body: { bindings: [{ id: BINDING, nodeId: "n1", localSession: "lead-agent@my-rig", hubSeat: HUB, connectionId: "con_lead", networkId: NET, state: "active" }], installations: [], connections: [] } }
    : /\/peers$/.test(p) ? { status: 200, body: { bindingId: BINDING, hubSeat: HUB, team: t } }
    : p === `/api/network/bindings/${BINDING}/reports` ? reports : { status: 404, body: null }), post: async () => ({ status: 500, body: null }), lead: "lead-agent@my-rig", ownSeats: () => [HUB], secret: Buffer.alloc(32, 7), log: () => {} });
  assert.equal(await withTeam({ ...team, hostedMembersNote: "Some members couldn't be read just now." }).chats(), null, "a hosted member read failed");
  const many = Array.from({ length: 205 }, (_, i) => entry(`maya-claude${i + 2}@chats@claude`, `Claude ${i + 2}`, `con_c${i}`, "claude"));
  assert.equal(await withTeam({ ...team, hostedMembers: [...team.hostedMembers, ...many] }).chats(), null, "the roster stopped at its limit");
  assert.equal((await withTeam(team).chats())?.length, 3, "CONTROL: a whole roster still lists its chats");
});
