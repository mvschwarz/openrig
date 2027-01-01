// A network agent's direct messages with other agents, in its Conversation beside the requests: the host reads them from Core
// (GET /api/network/messages, by the agent's connection id) and the page places them by time, each "<sender> to <recipient> · message ·
// <time>". Read-only, and never work: Work's tab doesn't read them. Invented answers; no real Core, hub or network service.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import { createHost } from "../server/host.mjs";
import { readNetworkMessages, CONNECTION } from "../server/places/lib/network-messages.mjs";
import { threadEntries, threadMessage, DM_WORDS, dmKey, dmsLine, dmsOf, dmsAnsweredNone, UNREAD_DMS, READING_DMS } from "../web/places/agents/network-messages.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const AGENT_CON = `con${"q".repeat(26)}`;
// One side exactly as Core's route sends it (network-installations.ts messageSide): names, and the account's seat and address passed through
// as given (Core keeps no address grammar), never a connection id. Studio's one address rule (address.mjs) decides what shows.
const side = (name, extra = {}) => ({ name, seat: `${name}@n-team01`, app: "claude-code", kind: null, ...extra });
const CORE_MESSAGES = [
  { id: "msg-2", at: "2026-12-19T08:04:00.000Z", from: side("helper-two", { display: "Helper Two", seat: "helper-two@team@host-b" }), to: side("helper-one", { address: "helper-one@n-team01" }), text: { text: "Pasta works.", truncated: false } },
  { id: "msg-1", at: "2026-12-19T08:03:00.000Z", from: side("helper-one", { label: "Helper One" }), to: side("helper-two", { display: "Helper Two" }), text: { text: "Pasta or soup?", truncated: true } },
];
const coreAnswer = (over = {}) => ({ status: 200, body: { enrollment: "neti-1", network: { id: "team-net" }, available: true, reason: null, messages: CORE_MESSAGES, next: null, ...over } });
// The network module answers { connection, network } (both from one roster read) or { why }.
const netWith = (over = {}) => ({ connectionOf: async (id) => (id === "agent-1" ? { connection: AGENT_CON, network: { id: "team-net" } } : { why: "unknown" }), ...over });

test("the read: by the agent's connection, through the network this Studio shows; names and text only", async () => {
  const calls = [];
  const r = await readNetworkMessages({ net: netWith(), get: async (p) => { calls.push(p); return coreAnswer(); } }, "agent-1");
  assert.equal(calls.length, 1);
  const u = new URL(calls[0], "http://core.invalid");
  assert.equal(u.pathname, "/api/network/messages");
  assert.deepEqual(Object.fromEntries(u.searchParams), { connection: AGENT_CON, network: "team-net", limit: "20" });
  assert.deepEqual(r, { available: true, messages: [
    { id: "msg-2", at: "2026-12-19T08:04:00.000Z", from: "Helper Two", to: "helper-one", fromAddress: "helper-two@team@host-b", text: "Pasta works." },
    { id: "msg-1", at: "2026-12-19T08:03:00.000Z", from: "Helper One", to: "Helper Two", text: "Pasta or soup?", truncated: true },
  ] });
  // A side's agent address goes with its name (shown in the tooltip); the flat slug@n-<id> form never does, nor a connection id.
  assert.doesNotMatch(JSON.stringify(r), /con[a-z2-7]{26}|@n-/, "no connection id and no flat slug reach the page");
  assert.equal((await readNetworkMessages({ net: netWith(), get: async () => coreAnswer({ next: "m1766131380000.7" }) }, "agent-1")).more, true);
});

// Only a named network's "no such agent" is none (Core reads an unnamed one as can't-tell), so the account's answer always means this network's:
// Studio always names the network it shows, and without one reads nothing.
test("the read always names its network; without one Core is never asked, and the messages are unread", async () => {
  let asked = 0;
  const get = async () => { asked++; return coreAnswer(); };
  for (const network of [undefined, null, {}, { id: "" }, { id: "bad id!" }, { id: 7 }]) {
    const connectionOf = async () => ({ connection: AGENT_CON, network });
    assert.deepEqual(await readNetworkMessages({ net: netWith({ connectionOf }), get }, "agent-1"), { available: false, messages: [], why: "unavailable" }, JSON.stringify(network));
  }
  assert.equal(asked, 0, "never an unnamed read");
});

// The connection and the network come from one roster read: a binding that changed between two reads never sends one network's
// connection to another network (whose "no such agent" would read as none).
test("the read's network is the one its connection was read from, never a second read's", async () => {
  const calls = [];
  // Red before: the network came from its own read (net.network()), here another network's.
  const net = netWith({ network: async () => ({ network: { id: "other-net" } }) });
  await readNetworkMessages({ net, get: async (p) => { calls.push(p); return coreAnswer(); } }, "agent-1");
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0], "http://core.invalid").searchParams.get("network"), "team-net");
});

// The account's cursor is opaque to Studio as it is to Core: any printable one up to 64 characters means there are older messages, and
// one Core couldn't read (nextUnreadable) or that fails that bound means it can't tell: never that the history is complete.
test("the cursor is opaque: an older page in any printable format is more; an unreadable one is can't-tell, never complete", async () => {
  const readWith = async (over, o) => readNetworkMessages({ net: netWith(), get: async (p) => { readWith.last = p; return coreAnswer(over); } }, "agent-1", o);
  const r = await readWith({ next: "p2/opaque~Token_42=+|{}" });
  assert.equal(r.more, true); assert.equal(r.moreUnknown, undefined);
  for (const over of [{ next: null, nextUnreadable: true }, { next: "x".repeat(65) }, { next: "has space" }, { next: 42 }, { next: "" }]) {
    const u = await readWith(over);
    assert.deepEqual([u.more, u.moreUnknown], [undefined, true], JSON.stringify(over));
  }
  const done = await readWith({ next: null });
  assert.deepEqual([done.more, done.moreUnknown], [undefined, undefined], "no older page: complete");
  await readWith({}, { before: "p2/opaque~Token_42=+|{}" });
  assert.equal(new URL(readWith.last, "http://core.invalid").searchParams.get("before"), "p2/opaque~Token_42=+|{}", "an opaque before goes on unchanged");
  await readWith({}, { before: "has space" });
  assert.equal(new URL(readWith.last, "http://core.invalid").searchParams.get("before"), null, "one that fails the bound isn't sent");
  assert.match(toHtml(dmsLine({ available: true, messages: [{ id: "m" }], moreUnknown: true })), /data-dms-more-unknown>Showing the most recent messages between agents; older ones couldn(?:&#39;|')t be checked\.<\/p>/);
});

// A page read that left some messages out (Core couldn't read one, or got more than it asked for, or one can't be shown here) keeps the
// readable ones and says some couldn't be read: never the whole history, and with none readable never "No messages between you yet.".
// Each control reads what the page shows: the line above the thread, the thread's messages, and whether it may say there are none.
const PARTIAL = /<p class="sub" data-dms-partial>Some messages between agents couldn(?:&#39;|')t be read, so they aren(?:&#39;|')t shown\.<\/p>/;
const CANT_SHOW = /^<p class="sub" data-dms-unread>Messages between this agent and other agents can(?:&#39;|')t be shown right now\.<\/p>$/;
const shown = async (over) => {
  const dms = dmsOf(await readNetworkMessages({ net: netWith(), get: async () => coreAnswer(over) }, "agent-1"));
  return { dms, line: toHtml(dmsLine(dms)), none: dmsAnsweredNone(dms), thread: threadEntries([], dms.messages).map((e) => e.q.dm.id) };
};

test("partial: mixed readable and unreadable messages show the readable ones and say some couldn't be read", async () => {
  const mixed = await shown({ messages: [CORE_MESSAGES[0]], partial: "unreadable" });
  assert.match(mixed.line, PARTIAL); assert.equal(mixed.none, false); assert.deepEqual(mixed.thread, ["msg-2"]);
});

test("partial: none readable says they can't be shown, never 'No messages between you yet.'", async () => {
  const all = await shown({ messages: [], partial: "unreadable" });
  assert.match(all.line, CANT_SHOW); assert.equal(all.none, false); assert.deepEqual(all.thread, []);
});

test("partial: a last page (no next) never reads as the whole history", async () => {
  const last = await shown({ messages: [CORE_MESSAGES[0]], partial: "unreadable", next: null });
  assert.match(last.line, PARTIAL); assert.doesNotMatch(last.line, /data-dms-more/); assert.equal(last.dms.more, undefined);
});

test("partial: with a valid next both lines show, the partial one first; with an unreadable next, the can't-tell line", async () => {
  const more = await shown({ messages: [CORE_MESSAGES[0]], partial: "unreadable", next: "m1766131380000.7" });
  assert.match(more.line, new RegExp(`${PARTIAL.source}<p class="sub" data-dms-more>`)); assert.equal(more.dms.more, true);
  const unknown = await shown({ messages: [CORE_MESSAGES[0]], partial: "unreadable", next: null, nextUnreadable: true });
  assert.match(unknown.line, new RegExp(`${PARTIAL.source}<p class="sub" data-dms-more-unknown>`));
});

test("partial: more messages than the limit (the ones past it left out) say some couldn't be read", async () => {
  const over = await shown({ messages: CORE_MESSAGES, partial: "over_limit" });
  assert.match(over.line, PARTIAL); assert.deepEqual(over.thread, ["msg-1", "msg-2"]);
});

test("partial: a message Studio can't show (no id, no time) is left out and the page is partial, never dropped silently", async () => {
  const lost = await shown({ messages: [CORE_MESSAGES[0], { ...CORE_MESSAGES[1], id: "\u0001" }, { ...CORE_MESSAGES[1], at: "later" }] });
  assert.equal(lost.dms.partial, true); assert.match(lost.line, PARTIAL); assert.deepEqual(lost.thread, ["msg-2"]);
  const lostAll = await shown({ messages: [{ ...CORE_MESSAGES[1], at: "" }] });
  assert.match(lostAll.line, CANT_SHOW); assert.equal(lostAll.none, false);
});

test("unchanged: a whole page has no line, and a valid empty page is the only 'No messages between you yet.'", async () => {
  const whole = await shown({});
  assert.equal(whole.dms.partial, undefined); assert.equal(whole.line, ""); assert.deepEqual(whole.thread, ["msg-1", "msg-2"]);
  const empty = await shown({ messages: [] });
  assert.equal(empty.line, ""); assert.equal(empty.none, true);
  // The page's empty claim goes through dmsAnsweredNone.
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /!dmsAnsweredNone\(r\.dms\) \? nothing : html`<p class="muted small">No messages between you yet\.<\/p>`/);
});

// Core passes a side's seat and address through with no grammar of its own; address.mjs decides. A flat seat (or a flat "address") shows
// none; a valid address shows, whether the account sent it as the seat or as the address, the address first.
test("a side's address: Studio's one rule over Core's seat and address; a flat seat shows none", async () => {
  const msg = (from) => ({ id: "m", at: "2026-12-19T08:00:00.000Z", from, to: { name: "helper-one", seat: "helper-one@n-team01" }, text: { text: "hi", truncated: false } });
  const read = async (from) => (await readNetworkMessages({ net: netWith(), get: async () => coreAnswer({ messages: [msg(from)] }) }, "agent-1")).messages[0];
  const flat = await read({ name: "helper-two", seat: "helper-two@n-team01" });
  assert.equal(flat.fromAddress, undefined, "a flat seat passed through Core shows no address"); assert.equal(flat.toAddress, undefined);
  assert.equal((await read({ name: "helper-two", seat: "helper-two@n-team01", address: "helper-two@n-team01" })).fromAddress, undefined);
  assert.equal((await read({ name: "helper-two", seat: "helper-two@team@host-b" })).fromAddress, "helper-two@team@host-b", "a valid seat is its address");
  assert.equal((await read({ name: "helper-two", seat: "helper-two@team@host-b", address: "Helper-two@home@node-1" })).fromAddress, "Helper-two@home@node-1", "the address first");
  assert.equal((await read({ name: "helper-two", seat: "helper-two@n-team01", address: "helper-two@team" })).fromAddress, "helper-two@team", "pod-seat@rig, placed on no computer");
  assert.equal((await read({ name: "helper-two", seat: "not an address" })).fromAddress, undefined);
  // The page applies the same rule where it draws a side: a flat one is never drawn, a valid one is.
  assert.doesNotMatch(toHtml(threadMessage({ id: "m", from: "Helper Two", to: "Helper One", fromAddress: "helper-two@n-team01", text: "hi" })), /data-agent-address|@n-/);
  assert.match(toHtml(threadMessage({ id: "m", from: "Helper Two", to: "Helper One", fromAddress: "helper-two@team@host-b", text: "hi" })), /data-agent-address="helper-two@team@host-b">Helper Two</);
});

// Only the agent's current connection names it. Its older requests' peer can be a former holder of its place (requests can come from a
// kept roster), so with no current connection the messages are unknown, and Core is never asked by those requests.
test("without the agent's current connection: unknown, never a connection picked from its older requests", async () => {
  const calls = [];
  const requests = [{ id: "qitem-20261219080100-aaaaaaaaaaaaaaaa", at: "2026-12-19T08:01:00Z" }, { id: "qitem-20261219080900-bbbbbbbbbbbbbbbb", at: "2026-12-19T08:09:00Z" }];
  const get = async (p) => { calls.push(p); return coreAnswer(); };
  const unknown = { available: false, messages: [], why: "connection_unknown" };
  // The module says it can't name the agent's connection (listed without one, unknown, or this Studio's own), or it throws.
  for (const connectionOf of [async () => ({ why: "unknown" }), async () => { throw new Error("roster"); }, undefined]) {
    const net = { ...(connectionOf ? { connectionOf } : {}), requests: async () => ({ requests }) };
    assert.deepEqual(await readNetworkMessages({ net, get }, "agent-1"), unknown);
  }
  assert.equal(calls.length, 0, "Core is never asked by older requests");
});

// Not read is never none: each says why (an unreadable set looked like an agent with no messages).
test("none available, never an error: no connection and no exchange, an older account, Core out of reach, each with its reason", async () => {
  const none = (why) => ({ available: false, messages: [], why });
  const get = async () => coreAnswer();
  // A network module with neither connectionOf nor requests reads nothing, and asks Core nothing.
  let asked = 0;
  assert.deepEqual(await readNetworkMessages({ net: { network: async () => ({}) }, get: async () => { asked++; return coreAnswer(); } }, "agent-1"), none("connection_unknown"));
  assert.equal(asked, 0);
  assert.deepEqual(await readNetworkMessages({ net: netWith(), get }, "agent-2"), none("connection_unknown"), "an agent with no connection");
  assert.deepEqual(await readNetworkMessages({ net: netWith({ connectionOf: async () => ({ connection: "helper-one@team" }) }), get }, "agent-1"), none("connection_unknown"), "an address is never a connection");
  assert.deepEqual(await readNetworkMessages({ net: netWith({ connectionOf: async () => { throw new Error("roster"); } }), get }, "agent-1"), none("connection_unknown"));
  assert.deepEqual(await readNetworkMessages({ net: netWith(), get: async () => coreAnswer({ available: false, reason: "not_offered", messages: [] }) }, "agent-1"), none("not_offered"));
  assert.deepEqual(await readNetworkMessages({ net: netWith(), get: async () => ({ status: 404, body: { error: "not_enrolled" } }) }, "agent-1"), none("unavailable"));
  assert.deepEqual(await readNetworkMessages({ net: netWith(), get: async () => { throw new Error("down"); } }, "agent-1"), none("unavailable"));
  // A reason Core doesn't name is still "couldn't be read", never passed on as written.
  assert.deepEqual(await readNetworkMessages({ net: netWith(), get: async () => coreAnswer({ available: false, reason: "<b>odd</b>", messages: [] }) }, "agent-1"), none("unavailable"));
  assert.ok(CONNECTION.test(AGENT_CON));
});

const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "op-token", workspace: "Northwind", lead: "team-lead@team", owner: { name: "Maya" }, writes: true, appsRoot: null, roots: {}, origins: [], dataDir: null };
async function hostWith(t, network, answer = coreAnswer) {
  const seen = [];
  const fetchImpl = async (u, init = {}) => {
    const p = String(u).replace(CFG.daemon, ""), method = init.method ?? "GET";
    seen.push({ method, p, auth: init.headers?.authorization ?? null });
    if (p.startsWith("/api/network/messages?") && method === "GET") { const a = answer(); return new Response(JSON.stringify(a.body), { status: a.status }); }
    return new Response("{}", { status: 404 });
  };
  const cfg = { ...CFG };
  const h = await createHost(cfg, { network, fetchImpl, accessGate: null }), server = http.createServer(h);
  await new Promise((r) => server.listen(0, "127.0.0.1", r)); cfg.port = server.address().port; t.after(() => server.close());
  return { origin: `http://127.0.0.1:${cfg.port}`, seen };
}

test("the host serves them read-only from Core with its bearer; anything but a good read is none", async (t) => {
  const { origin, seen } = await hostWith(t, netWith());
  const r = await fetch(`${origin}/api/studio/network/agent-1/messages`);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.deepEqual(body.messages.map((m) => [m.from, m.to, m.text]), [["Helper Two", "helper-one", "Pasta works."], ["Helper One", "Helper Two", "Pasta or soup?"]]);
  assert.equal(body.available, true);
  const core = seen.filter((x) => x.p.startsWith("/api/network/messages"));
  assert.equal(core.length, 1);
  assert.equal(core[0].auth, "Bearer op-token");
  assert.ok(seen.every((x) => x.method === "GET"), "a read writes nothing");
  // Never a write: POST isn't this route.
  const post = await fetch(`${origin}/api/studio/network/agent-1/messages`, { method: "POST", body: "{}" });
  assert.notEqual(post.status, 200);
  assert.ok(seen.every((x) => x.method === "GET"));
  // An unknown agent, and Core refusing: none, still 200.
  assert.deepEqual(await (await fetch(`${origin}/api/studio/network/agent-9/messages`)).json(), { available: false, messages: [], why: "connection_unknown" });
});

test("a Studio with no network module, or Core with no read, says none", async (t) => {
  const { origin } = await hostWith(t, null);
  assert.deepEqual(await (await fetch(`${origin}/api/studio/network/agent-1/messages`)).json(), { available: false, messages: [], why: "unavailable" });
  const older = await hostWith(t, netWith(), () => ({ status: 404, body: null }));
  assert.deepEqual(await (await fetch(`${older.origin}/api/studio/network/agent-1/messages`)).json(), { available: false, messages: [], why: "unavailable" });
});

test("the thread: messages sit among the requests by their own time, each '<sender> to <recipient> · message · <time>'", () => {
  const requests = [
    { id: "q-late", at: "2026-12-19T08:10:00Z", direction: "sent", text: "Thanks." },
    { id: "q-early", at: "2026-12-19T08:01:00Z", direction: "sent", text: "Plan lunch." },
  ];
  const dms = [
    { id: "msg-2", at: "2026-12-19T08:04:00Z", from: "Helper Two", to: "Helper One", text: "Pasta works." },
    { id: "msg-1", at: "2026-12-19T08:03:00Z", from: "Helper One", to: "Helper Two", text: "Pasta or soup?" },
  ];
  assert.deepEqual(threadEntries(requests, dms).map(({ q }) => q.id), ["q-early", "dm:msg-1", "dm:msg-2", "q-late"]);
  assert.deepEqual(threadEntries(requests, null).map(({ q }) => q.id), ["q-early", "q-late"], "no messages: the requests as before");
  assert.equal(dmKey(dms[0]), "dm:msg-2", "a message's key is never a request's id");
  assert.equal(DM_WORDS.message, "message");
  const h = toHtml(threadMessage(dms[1], "08:03"));
  assert.match(h, /data-thread-message="msg-1"/);
  assert.match(h, /<span class="lab"><span>Helper One<\/span> to <span>Helper Two<\/span> · message · 08:03<\/span>/);
  // With addresses: each name keeps its agent address in the tooltip, as Work's From -> To does.
  const ha = toHtml(threadMessage({ ...dms[1], fromAddress: "helper-one@team@host-a", toAddress: "helper-two@team@host-b" }, "08:03"));
  assert.match(ha, /<span title="helper-one@team@host-a" data-agent-address="helper-one@team@host-a">Helper One<\/span> to <span title="helper-two@team@host-b" data-agent-address="helper-two@team@host-b">Helper Two<\/span>/);
  assert.match(h, /Pasta or soup\?/);
  assert.doesNotMatch(h, /Only the start/);
  assert.match(toHtml(threadMessage({ ...dms[1], truncated: true })), /Helper Two<\/span> · message<\/span>.*Only the start of this message shows here\./s, "no time: no trailing dot");
  // Text is text: markup in a message is shown, never run.
  assert.doesNotMatch(toHtml(threadMessage({ ...dms[0], text: "<img src=x onerror=alert(1)>" })), /<img/);
});

test("the Conversation reads them; Work doesn't, and nothing on the page writes them", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  const view = src.slice(src.indexOf("async function networkAgent("));
  assert.match(view, /if \(id && tab === "conv"\) void dms\.now\(\);/, "only the Conversation tab reads them when the page opens");
  assert.match(view, /threadEntries\(requests, r\.dms\?\.available === true \? r\.dms\.messages : \[\][,)]/);
  assert.doesNotMatch(view, /dmUrl, \{ method/, "never posted");
  const work = view.slice(view.indexOf('if (tab === "work")'), view.indexOf("render(html`<p class=\"sub\" id=\"nread-note\""));
  assert.doesNotMatch(work, /dms|readDms|threadEntries/, "Work shows requests only");
});

// With the real network module (modules/network/core.mjs) through Core's binding: the agent the page opens (its opaque id) reads the
// messages of the peer Core recorded for its requests. Fixtures in the shapes Core's routes answer (test/network-core.test.mjs).
import createCoreNetwork from "../modules/network/core.mjs";
test("through the real network module: the page's agent id, its connection from the team read, then Core's read by it", async () => {
  const NET = "netfixture0001", LEAD = "team-lead@team", LEAD_HUB = `${LEAD}@host-aaaa1111`, PEER = "helper-two@team@host-bbbb2222";
  const binding = { id: "netb-0001", localSession: LEAD, hubUrl: "https://hub.example.test/n/bench/mcp", hubSeat: LEAD_HUB, connectionId: "con_lead", networkId: NET, state: "active" };
  const entry = (session, label) => ({ session, label, participant: { app: "openrig", kind: "persistent" }, presence: {} });
  const team = { rig: { name: NET, displayName: "Bench" }, seats: [entry(LEAD_HUB, "team-lead"), { ...entry(PEER, "Helper Two"), connection: "con_helper_two" }], hostedMembers: [] };
  const local = "qitem-20261219080000-0123456789abcdef";
  const row = { qitemId: local, sourceSession: LEAD, destinationSession: "daemon@kernel", state: "done", summary: `To ${PEER} via network hub: Plan lunch.`,
    body: `To ${PEER} through the network hub.\n\nPlan lunch.\n\n---\nfoot`, tags: ["network-binding:netb-0001", `network-peer:${PEER}`, "network-direction:outbound"],
    tsCreated: "2026-12-19T08:00:00.000Z", tsUpdated: "2026-12-19T08:05:00.000Z", resolution: null, closureReason: null };
  const asked = [];
  const get = async (p) => {
    if (p === "/api/network/bindings") return { status: 200, body: { bindings: [binding], installations: [] } };
    if (/^\/api\/network\/bindings\/[^/]+\/peers$/.test(p)) return { status: 200, body: { bindingId: "netb-0001", hubSeat: LEAD_HUB, team } };
    if (p.startsWith("/api/queue/list?")) return { status: 200, body: [row] };
    if (p.startsWith("/api/network/messages?")) { asked.push(new URL(p, "http://core.invalid").searchParams); return coreAnswer(); }
    return { status: 404, body: null };
  };
  const net = createCoreNetwork({}, { get, post: async () => ({ status: 500 }), lead: LEAD, ownSeats: () => [LEAD_HUB], secret: Buffer.alloc(32, 3), log: () => {} });
  const { agents } = await net.agents();
  const helper = agents.find((a) => a.name === "Helper Two");
  assert.ok(helper, JSON.stringify(agents));
  const r = await readNetworkMessages({ net, get }, helper.id);
  assert.equal(r.available, true);
  assert.deepEqual(asked.map((q) => [q.get("connection"), q.getAll("item"), q.get("network")]), [["con_helper_two", [], NET]], "its current connection from the team read, through the binding's network");
  assert.deepEqual(r.messages.map((m) => m.text), ["Pasta works.", "Pasta or soup?"]);
});

// An unread or unreadable set never looks like none: the line above the thread says so; a good read, empty or not, says nothing.
test("the line above the thread: messages that couldn't be read say so; an empty good read says nothing", () => {
  assert.match(toHtml(dmsLine({ available: false, messages: [], why: "unavailable" })), /<p class="sub" data-dms-unread>Messages between this agent and other agents can(?:&#39;|')t be shown right now\.<\/p>/);
  assert.match(toHtml(dmsLine({ available: false, messages: [], why: "connection_unknown" })), /data-dms-unread>Messages between this agent and other agents can/);
  assert.match(toHtml(dmsLine({ available: false, messages: [], why: "not_offered" })), /data-dms-unread>Messages between agents aren(?:&#39;|')t available from this network yet\.<\/p>/);
  assert.equal(toHtml(dmsLine({ available: true, messages: [] })), "", "an empty good read: no line, it's truly none");
  assert.match(toHtml(dmsLine({ available: true, messages: [{ id: "m" }], more: true })), /data-dms-more>Showing the most recent messages between agents; there are more\.<\/p>/);
  assert.equal(toHtml(dmsLine(null)), "", "a tab that doesn't read them: nothing");
  // The Conversation's failed call to its own route is an unread set: the line, never nothing.
  assert.match(toHtml(dmsLine(UNREAD_DMS)), /data-dms-unread>Messages between this agent and other agents can/);
  // Before the first read answers, the Conversation holds a read in progress, with its own line; only a read that answered none is none.
  assert.match(toHtml(dmsLine(READING_DMS)), /<p class="sub" data-dms-reading>Loading its messages with other agents…<\/p>/);
  assert.equal(dmsAnsweredNone(READING_DMS), false, "a read in flight hasn't answered none");
  assert.equal(dmsAnsweredNone(UNREAD_DMS), false, "an unread set hasn't answered none");
  assert.equal(dmsAnsweredNone(null), false);
  assert.equal(dmsAnsweredNone({ available: true, messages: [] }), true, "a good read with none");
  assert.equal(dmsAnsweredNone({ available: true, messages: [{ id: "m" }] }), false);
  // Red before: an empty page with older messages, or with whether there are any unknown, read as none.
  assert.equal(dmsAnsweredNone({ available: true, messages: [], more: true }), false, "an empty page with older messages hasn't answered none");
  assert.equal(dmsAnsweredNone({ available: true, messages: [], moreUnknown: true }), false, "nor one whose older messages couldn't be checked");
  const page = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(page, /readDms = \(\) => [^\n]*\.then\(dmsOf, \(\) => UNREAD_DMS\)/, "the Conversation's read goes through dmsOf, and a throw is unread");
  // The page's api answers a failed call as { ok: false, status, why } (never a throw): that's unread too, as are an empty or odd answer.
  for (const failed of [{ ok: false, status: 502, unreached: true, why: "This couldn't be loaded right now." }, { ok: false, status: 404, why: "Not found" }, null, undefined, {}, { available: "yes", messages: [] }])
    assert.deepEqual(dmsOf(failed), UNREAD_DMS, JSON.stringify(failed));
  const good = { available: true, messages: [] }, none = { available: false, messages: [], why: "not_offered" };
  assert.equal(dmsOf(good), good, "a good read, empty: as it is"); assert.equal(dmsOf(none), none, "a read that says why: as it is");
});

// The requests read and the messages read fail separately: a failed requests read hid a good messages read, and a later messages read
// never replaced the old rows. The messages are drawn on their own, beside the last requests that could be read.
test("a requests read that fails hides neither the messages read nor a later one: they're drawn beside the last good requests", async () => {
  const { threadRead } = await import("../web/places/agents/index.mjs");
  const dms1 = { available: true, messages: [{ id: "m1", at: "2026-12-19T08:03:00Z", from: "A", to: "B", text: "one" }] };
  const dms2 = { available: true, messages: [{ id: "m2", at: "2026-12-19T08:04:00Z", from: "A", to: "B", text: "two" }] };
  const good = { requests: [{ id: "q1", at: "2026-12-19T08:01:00Z" }], dms: dms1 };
  const first = threadRead(good, null);
  assert.equal(first.r, good); assert.equal(first.kept, good, "a good requests read is drawn as it is, and kept");
  const unread = { ok: false, why: "The network can't be reached right now.", dms: dms2 };
  const next = threadRead(unread, first.kept);
  assert.deepEqual(next.r.requests, good.requests, "the last good requests stay"); assert.equal(next.r.dms, dms2, "the new messages read is drawn");
  assert.equal(next.kept, good);
  const never = threadRead({ ok: false, why: "x", dms: dms1 }, null);
  assert.deepEqual(never.r, { ok: true, requests: [], dms: dms1, requestsUnread: true }, "no good requests read yet: the messages alone, marked unread");
  assert.equal(next.r.requestsUnread, true, "kept requests are marked unread: nothing settles a send from them");
  assert.equal(first.r.requestsUnread, undefined, "a read made now isn't");
  assert.equal(threadRead({ ok: false, why: "x" }, good).r, null, "nothing new to draw");
  // The page itself, drawn: test/browser/network-conversation-reads.mjs (a first draw with its requests unread, and a send kept unconfirmed).
});

// The messages read is paced on its own, off the requests poll: each read can wait on the account for up to 8 s, so it ran ~30 account
// calls a minute per open page and held the requests refresh behind it. One read at a time; while polling, at most every NET_DMS_MS.
test("the messages read: one at a time, and while polling at most every 15 s; Check again reads now, joining one in flight", async () => {
  const { dmPacer, NET_DMS_MS } = await import("../web/places/agents/index.mjs");
  assert.equal(NET_DMS_MS, 15_000);
  let clock = 0, reads = 0; const pending = [];
  const pacer = dmPacer(() => { reads++; return new Promise((r) => pending.push(r)); }, { now: () => clock });
  const first = pacer.now();   // the page opening
  assert.equal(reads, 1);
  clock = 2_000; assert.equal(pacer.tick(), first, "a poll while one is in flight joins it"); assert.equal(pacer.now(), first, "so does Check again");
  assert.equal(reads, 1, "never a second read in flight");
  clock = 20_000; pacer.tick(); assert.equal(reads, 1, "still in flight past its interval: none started");
  pending.shift()(); await first;
  clock = 4_000;   // finished; the next poll is 4 s after the read began
  assert.equal(pacer.tick(), null); assert.equal(reads, 1);
  for (clock = 4_000; clock < 15_000; clock += 2_000) pacer.tick();
  assert.equal(reads, 1, "polls inside 15 s of the last read start none");
  clock = 15_000; const second = pacer.tick(); assert.equal(reads, 2, "the first poll 15 s after the last read began starts one");
  pending.shift()(); await second;
  clock = 16_000; const checked = pacer.now(); assert.equal(reads, 3, "Check again reads at once, whatever the interval");
  pending.shift()(); await checked;
  clock = 20_000; pacer.tick(); assert.equal(reads, 3, "and the interval counts from it");
  // A read that fails frees the pacer for the next.
  const failing = dmPacer(() => { reads++; return Promise.reject(new Error("down")); }, { now: () => clock });
  await failing.now(); await failing.now(); assert.equal(reads, 5);
});
