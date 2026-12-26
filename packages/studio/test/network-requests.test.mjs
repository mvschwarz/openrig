// A network agent's requests with other agents and people, in its Conversation beside its messages and this Studio's own sends: the host
// reads them from Core (GET /api/network/requests, by the agent's connection id) and the page places them by time, each "<sender> to
// <recipient> · request · <time>", the ask, then the answer when there is one, with its state. Read-only. A request this Studio's own
// seat sent is already in the thread as its own row, so it's never drawn twice. Invented answers; no real Core, hub or network service.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import { createHost } from "../server/host.mjs";
import { readNetworkRequests } from "../server/places/lib/network-requests.mjs";
import { threadEntries } from "../web/places/agents/network-messages.mjs";
import { REQ_WORDS, threadRequest, workLine, workOf, workAnsweredNone, workKey, UNREAD_WORK, READING_WORK } from "../web/places/agents/network-requests.mjs";
import { toHtml } from "./browser/tpl-string.mjs";
import createCoreNetwork from "../modules/network/core.mjs";

const AGENT_CON = `con${"q".repeat(26)}`;
const OWN = "team-lead@team@host-aaaa1111";
// One side exactly as Core's route sends it (network-installations.ts requestSide): names, the account's seat and address as given, and
// sender for a person's own side (named by the person's name only). Never a connection id.
const side = (seat, extra = {}) => ({ name: seat, seat, address: seat, app: "claude-code", kind: null, ...extra });
const CORE_REQUESTS = [
  { ref: "ref-3", created_at: "2026-12-19T08:09:00.000Z", updated_at: "2026-12-19T08:09:30.000Z", state: "open", reason: null,
    from: side(OWN, { display: "Team Lead" }), to: side("helper-two@team@host-b", { display: "Helper Two" }), request: { text: "Sent from here.", truncated: false }, answer: null },
  { ref: "ref-2", created_at: "2026-12-19T08:05:00.000Z", updated_at: "2026-12-19T08:06:00.000Z", state: "answered", reason: null,
    from: side("helper-two@team@host-b", { display: "Helper Two" }), to: side("helper-three@team@host-c", { label: "Helper Three" }),
    request: { text: "Can you check the menu?", truncated: false }, answer: { text: "Menu checked.", truncated: true, at: "2026-12-19T08:06:00.000Z" } },
  { ref: "ref-1", created_at: "2026-12-19T08:02:00.000Z", updated_at: "2026-12-19T08:02:00.000Z", state: "blocked", reason: null,
    from: { name: null, display: "Ada", app: null, kind: null, sender: true }, to: side("helper-two@team@host-b"), request: { text: "Please tidy the notes.", truncated: true }, answer: null },
];
const coreAnswer = (over = {}) => ({ status: 200, body: { enrollment: "neti-1", network: { id: "team-net" }, available: true, reason: null, requests: CORE_REQUESTS, next: null, ...over } });
// The network module answers { connection, network, ownSeats } (all from one roster read) or { why }.
const netWith = (over = {}) => ({ connectionOf: async (id) => (id === "agent-1" ? { connection: AGENT_CON, network: { id: "team-net" }, ownSeats: [OWN] } : { why: "unknown" }), ...over });

test("the read: by the agent's connection, through the network this Studio shows; names, text, answer and state only", async () => {
  const calls = [];
  const r = await readNetworkRequests({ net: netWith(), get: async (p) => { calls.push(p); return coreAnswer(); } }, "agent-1");
  assert.equal(calls.length, 1);
  const u = new URL(calls[0], "http://core.invalid");
  assert.equal(u.pathname, "/api/network/requests");
  assert.deepEqual(Object.fromEntries(u.searchParams), { connection: AGENT_CON, network: "team-net", limit: "20" });
  assert.deepEqual(r, { available: true, requests: [
    { id: "ref-3", at: "2026-12-19T08:09:00.000Z", from: "Team Lead", to: "Helper Two", fromAddress: OWN, toAddress: "helper-two@team@host-b", text: "Sent from here.", state: "open", fromHere: true },
    { id: "ref-2", at: "2026-12-19T08:05:00.000Z", from: "Helper Two", to: "Helper Three", fromAddress: "helper-two@team@host-b", toAddress: "helper-three@team@host-c",
      text: "Can you check the menu?", answer: "Menu checked.", answerTruncated: true, state: "answered" },
    { id: "ref-1", at: "2026-12-19T08:02:00.000Z", from: "Ada", to: "helper-two@team@host-b", toAddress: "helper-two@team@host-b", text: "Please tidy the notes.", truncated: true, state: "blocked" },
  ] });
  assert.doesNotMatch(JSON.stringify(r), /con[a-z2-7_]{6,}/, "no connection id reaches the page");
  assert.equal((await readNetworkRequests({ net: netWith(), get: async () => coreAnswer({ next: "k1766131260000.7" }) }, "agent-1")).more, true);
});

// The dedup: a request this Studio's own seat sent is in the thread already, as the local row its composer made (which carries its Waiting
// and settling). The network module says which seats are this Studio's own on the read that gave the agent's connection; only those are
// marked, by the side's seat or address, never by a name and never a person's own side.
test("the dedup: a request whose sender is this Studio's own seat is marked fromHere; no other is", async () => {
  const read = async (from, ownSeats = [OWN]) => (await readNetworkRequests({ net: netWith({ connectionOf: async () => ({ connection: AGENT_CON, network: { id: "team-net" }, ownSeats }) }),
    get: async () => coreAnswer({ requests: [{ ...CORE_REQUESTS[1], from }] }) }, "agent-1")).requests[0];
  assert.equal((await read(side(OWN))).fromHere, true, "by its seat and address");
  assert.equal((await read({ ...side(OWN), address: undefined })).fromHere, true, "by its seat alone");
  assert.equal((await read({ ...side("team-lead@team@host-moved"), seat: OWN })).fromHere, true, "by its seat, its address moved");
  assert.equal((await read({ ...side("helper-four@team@host-d"), address: OWN })).fromHere, true, "by its address");
  assert.equal((await read(side("helper-four@team@host-d"))).fromHere, undefined, "another agent's");
  assert.equal((await read(side("team-lead@team@host-bbbb2222", { display: "Team Lead" }))).fromHere, undefined, "the same name is never this Studio's seat");
  assert.equal((await read({ name: null, display: "Team Lead", sender: true, seat: OWN })).fromHere, undefined, "a person's own side never");
  assert.equal((await read(side(OWN), [])).fromHere, undefined, "no own seat known: nothing marked");
  assert.equal((await read(side(OWN), null)).fromHere, undefined, "none said: nothing marked");
  // A request TO this Studio's seat is the agent's own ask of it: drawn.
  const to = (await readNetworkRequests({ net: netWith(), get: async () => coreAnswer({ requests: [{ ...CORE_REQUESTS[1], to: side(OWN) }] }) }, "agent-1")).requests[0];
  assert.equal(to.fromHere, undefined);
  // The page draws none of the marked ones, and the rest among its own rows and messages by time.
  const entries = threadEntries([{ id: "qitem-local", at: "2026-12-19T08:09:00.000Z" }], [], (await readNetworkRequests({ net: netWith(), get: async () => coreAnswer() }, "agent-1")).requests);
  assert.deepEqual(entries.map(({ q }) => q.id), ["req:ref-1", "req:ref-2", "qitem-local"], "ref-3, sent from here, isn't drawn twice");
});

test("the read always names its network and the agent by its current connection; without either Core is never asked", async () => {
  let asked = 0;
  const get = async () => { asked++; return coreAnswer(); };
  for (const network of [undefined, null, {}, { id: "" }, { id: "bad id!" }]) {
    const connectionOf = async () => ({ connection: AGENT_CON, network, ownSeats: [OWN] });
    assert.deepEqual(await readNetworkRequests({ net: netWith({ connectionOf }), get }, "agent-1"), { available: false, requests: [], why: "unavailable" }, JSON.stringify(network));
  }
  const unknown = { available: false, requests: [], why: "connection_unknown" };
  for (const connectionOf of [async () => ({ why: "unknown" }), async () => { throw new Error("roster"); }, async () => ({ connection: "helper-one@team", network: { id: "team-net" } }), undefined])
    assert.deepEqual(await readNetworkRequests({ net: connectionOf ? { connectionOf } : {}, get }, "agent-1"), unknown);
  assert.deepEqual(await readNetworkRequests({ net: null, get }, "agent-1"), { available: false, requests: [], why: "unavailable" });
  assert.equal(asked, 0, "never an unnamed read, nor one by anything but the current connection");
});

test("none available, never an error: an older account, Core out of reach, an odd reason; partial and older pages say so", async () => {
  const none = (why) => ({ available: false, requests: [], why });
  const read = async (get) => readNetworkRequests({ net: netWith(), get }, "agent-1");
  assert.deepEqual(await read(async () => coreAnswer({ available: false, reason: "not_offered", requests: [] })), none("not_offered"));
  assert.deepEqual(await read(async () => ({ status: 404, body: { error: "not_found" } })), none("unavailable"), "a Core without the route");
  assert.deepEqual(await read(async () => { throw new Error("down"); }), none("unavailable"));
  assert.deepEqual(await read(async () => coreAnswer({ available: false, reason: "<b>odd</b>", requests: [] })), none("unavailable"));
  const partial = await read(async () => coreAnswer({ requests: [CORE_REQUESTS[1], { ...CORE_REQUESTS[2], created_at: "later" }] }));
  assert.deepEqual([partial.requests.map((q) => q.id), partial.partial], [["ref-2"], true], "one Studio can't show is left out, and the page is partial");
  assert.equal((await read(async () => coreAnswer({ partial: "over_limit" }))).partial, true);
  assert.equal((await read(async () => coreAnswer({ next: null, nextUnreadable: true }))).moreUnknown, true);
  const empty = await read(async () => coreAnswer({ requests: [] }));
  assert.deepEqual(empty, { available: true, requests: [] });
});

const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "op-token", workspace: "Northwind", lead: "team-lead@team", owner: { name: "Maya" }, writes: true, appsRoot: null, roots: {}, origins: [], dataDir: null };
async function hostWith(t, network, answer = coreAnswer) {
  const seen = [];
  const fetchImpl = async (u, init = {}) => {
    const p = String(u).replace(CFG.daemon, ""), method = init.method ?? "GET";
    seen.push({ method, p, auth: init.headers?.authorization ?? null });
    if (p.startsWith("/api/network/requests?") && method === "GET") { const a = answer(); return new Response(JSON.stringify(a.body), { status: a.status }); }
    return new Response("{}", { status: 404 });
  };
  const cfg = { ...CFG };
  const h = await createHost(cfg, { network, fetchImpl, accessGate: null }), server = http.createServer(h);
  await new Promise((r) => server.listen(0, "127.0.0.1", r)); cfg.port = server.address().port; t.after(() => server.close());
  return { origin: `http://127.0.0.1:${cfg.port}`, seen };
}

test("the host serves them read-only from Core with its bearer, never a connection id; anything but a good read is none", async (t) => {
  const { origin, seen } = await hostWith(t, netWith());
  const r = await fetch(`${origin}/api/studio/network/agent-1/work`);
  assert.equal(r.status, 200);
  const text = await r.text(), body = JSON.parse(text);
  assert.equal(body.available, true);
  assert.deepEqual(body.requests.map((q) => [q.id, q.from, q.to, q.text, q.fromHere ?? false]), [["ref-3", "Team Lead", "Helper Two", "Sent from here.", true],
    ["ref-2", "Helper Two", "Helper Three", "Can you check the menu?", false], ["ref-1", "Ada", "helper-two@team@host-b", "Please tidy the notes.", false]]);
  assert.ok(!text.includes(AGENT_CON), "never the agent's connection id");
  const core = seen.filter((x) => x.p.startsWith("/api/network/requests"));
  assert.equal(core.length, 1);
  assert.equal(core[0].auth, "Bearer op-token");
  const post = await fetch(`${origin}/api/studio/network/agent-1/work`, { method: "POST", body: "{}" });
  assert.notEqual(post.status, 200);
  assert.ok(seen.every((x) => x.method === "GET"), "a read writes nothing");
  assert.deepEqual(await (await fetch(`${origin}/api/studio/network/agent-9/work`)).json(), { available: false, requests: [], why: "connection_unknown" });
  const none = await hostWith(t, null);
  assert.deepEqual(await (await fetch(`${none.origin}/api/studio/network/agent-1/work`)).json(), { available: false, requests: [], why: "unavailable" });
  const older = await hostWith(t, netWith(), () => ({ status: 404, body: null }));
  assert.deepEqual(await (await fetch(`${older.origin}/api/studio/network/agent-1/work`)).json(), { available: false, requests: [], why: "unavailable" });
});

// With the real network module (modules/network/core.mjs) through Core's binding: the page's agent id gives its connection, its network and
// this Studio's own seat from one team read, and a request that seat sent is marked, by its seat as the hub lists it, wherever that is now.
test("through the real network module: this Studio's own seat comes from the binding, and its requests are marked fromHere", async () => {
  const NET = "netfixture0001", LEAD = "team-lead@team", LEAD_HUB = `${LEAD}@host-aaaa1111`, LEAD_MOVED = `${LEAD}@host-cccc3333`, PEER = "helper-two@team@host-bbbb2222";
  const binding = { id: "netb-0001", localSession: LEAD, hubUrl: "https://hub.example.test/n/bench/mcp", hubSeat: LEAD_HUB, connectionId: "con_lead", networkId: NET, state: "active" };
  const entry = (session, label, connection) => ({ session, label, participant: { app: "openrig", kind: "persistent" }, presence: {}, ...(connection ? { connection } : {}) });
  // The hub lists this Studio's seat under an address it moved to since the binding was made: the same connection, still this Studio's.
  const team = { rig: { name: NET, displayName: "Bench" }, seats: [entry(LEAD_MOVED, "team-lead", "con_lead"), entry(PEER, "Helper Two", "con_helper_two")], hostedMembers: [] };
  const asked = [];
  const get = async (p) => {
    if (p === "/api/network/bindings") return { status: 200, body: { bindings: [binding], installations: [] } };
    if (/^\/api\/network\/bindings\/[^/]+\/peers$/.test(p)) return { status: 200, body: { bindingId: "netb-0001", hubSeat: LEAD_HUB, team } };
    if (p.startsWith("/api/network/requests?")) {
      asked.push(new URL(p, "http://core.invalid").searchParams);
      return coreAnswer({ requests: [{ ...CORE_REQUESTS[1], ref: "ref-bound", from: side(LEAD_HUB) }, { ...CORE_REQUESTS[1], ref: "ref-moved", from: side(LEAD_MOVED) },
        { ...CORE_REQUESTS[1], ref: "ref-peer", from: side(PEER) }] });
    }
    return { status: 404, body: null };
  };
  const net = createCoreNetwork({}, { get, post: async () => ({ status: 500 }), lead: LEAD, ownSeats: () => [LEAD_HUB], secret: Buffer.alloc(32, 3), log: () => {} });
  const helper = (await net.agents()).agents.find((a) => a.name === "Helper Two");
  assert.ok(helper);
  const r = await readNetworkRequests({ net, get }, helper.id);
  assert.deepEqual(asked.map((q) => [q.get("connection"), q.get("network")]), [["con_helper_two", NET]]);
  assert.deepEqual(r.requests.map((q) => [q.id, q.fromHere ?? false]), [["ref-bound", true], ["ref-moved", true], ["ref-peer", false]]);
  assert.doesNotMatch(JSON.stringify(r), /con_/, "no connection id");
});

test("the thread: each request '<sender> to <recipient> · request · <time>', the ask, then the answer with its state", () => {
  const q = { id: "ref-2", at: "2026-12-19T08:05:00Z", from: "Helper Two", to: "Helper Three", fromAddress: "helper-two@team@host-b", text: "Can you check the menu?",
    answer: "Menu checked.", answerTruncated: true, state: "answered" };
  const h = toHtml(threadRequest(q, "08:05"));
  assert.match(h, /data-thread-request="ref-2"/);
  assert.match(h, /<span class="lab"><span title="helper-two@team@host-b" data-agent-address="helper-two@team@host-b">Helper Two<\/span> to <span>Helper Three<\/span> · request · 08:05<\/span>/);
  assert.match(h, /Can you check the menu\?.*data-request-answer.*Menu checked\..*Only the start of this answer shows here\..*data-request-state="answered">Answered</s);
  const open = toHtml(threadRequest({ id: "ref-1", from: "Ada", to: "Helper Two", text: "Please tidy the notes.", truncated: true, state: "blocked" }));
  assert.doesNotMatch(open, /data-request-answer/, "no answer yet: none drawn");
  assert.match(open, /Helper Two<\/span> · request<\/span>/, "no time: no trailing dot");
  assert.match(open, /Only the start of this request shows here\./);
  assert.match(open, /data-request-state="blocked">Waiting</);
  assert.match(toHtml(threadRequest({ id: "x", from: "A", to: "B", text: "", state: "some_new_state" })), /data-request-state="some_new_state">Some new state</);
  assert.match(toHtml(threadRequest({ id: "x", from: "A", to: "B", text: "", erased: true, state: "answered" })), /Its words are no longer kept\./);
  assert.doesNotMatch(toHtml(threadRequest({ ...q, text: "<img src=x onerror=alert(1)>", answer: "<script>x</script>" })), /<img|<script/, "text is text");
  assert.equal(workKey(q), "req:ref-2", "a request's key is never a local row's id or a message's");
  assert.equal(REQ_WORDS.line("A", "B", "08:05"), "A to B · request · 08:05");
});

test("the line above the thread: unread, reading, partial and older ones say so; only a read that answered none is none", () => {
  assert.match(toHtml(workLine(UNREAD_WORK)), /^<p class="sub" data-work-unread>Its requests with other agents can(?:&#39;|')t be shown right now\.<\/p>$/);
  assert.match(toHtml(workLine({ available: false, requests: [], why: "not_offered" })), /data-work-unread>Requests between agents aren(?:&#39;|')t available from this network yet\.<\/p>/);
  assert.match(toHtml(workLine(READING_WORK)), /^<p class="sub" data-work-reading>Loading its requests with other agents…<\/p>$/);
  assert.match(toHtml(workLine({ available: true, requests: [{ id: "r" }], more: true })), /data-work-more>Showing the most recent requests between agents; there are more\.<\/p>/);
  assert.match(toHtml(workLine({ available: true, requests: [{ id: "r" }], moreUnknown: true })), /data-work-more-unknown>/);
  assert.match(toHtml(workLine({ available: true, requests: [{ id: "r" }], partial: true })), /data-work-partial>Some requests between agents couldn(?:&#39;|')t be read, so they aren(?:&#39;|')t shown\.<\/p>/);
  assert.match(toHtml(workLine({ available: true, requests: [], partial: true })), /data-work-unread>/, "none readable: can't be shown");
  assert.equal(toHtml(workLine({ available: true, requests: [] })), "");
  assert.equal(toHtml(workLine(null)), "");
  assert.equal(workAnsweredNone({ available: true, requests: [] }), true);
  for (const not of [READING_WORK, UNREAD_WORK, null, { available: true, requests: [{ id: "r" }] }, { available: true, requests: [], more: true },
    { available: true, requests: [], moreUnknown: true }, { available: true, requests: [], partial: true }])
    assert.equal(workAnsweredNone(not), false, JSON.stringify(not));
  for (const failed of [{ ok: false, status: 502, why: "x" }, null, undefined, {}, { available: "yes", requests: [] }]) assert.deepEqual(workOf(failed), UNREAD_WORK, JSON.stringify(failed));
  const good = { available: true, requests: [] };
  assert.equal(workOf(good), good);
});

test("the Conversation reads them on their own pacer; Work doesn't, and nothing on the page writes them", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  const view = src.slice(src.indexOf("async function networkAgent("));
  assert.match(view, /const workUrl = `\/api\/studio\/network\/\$\{encodeURIComponent\(id\)\}\/work`;/);
  assert.match(view, /readWork = \(\) => [^\n]*\.then\(workOf, \(\) => UNREAD_WORK\)/, "a failed call is unread");
  assert.match(view, /if \(id && tab === "conv"\) void work\.now\(\);/, "only the Conversation tab reads them when the page opens");
  assert.match(view, /void work\.tick\(\)/, "the poll never awaits them");
  assert.match(view, /!workAnsweredNone\(r\.work\) \|\| !dmsAnsweredNone\(r\.dms\) \? nothing : html`<p class="muted small">No messages between you yet\.<\/p>`/, "the empty line only when every read answered none");
  assert.doesNotMatch(view, /workUrl, \{ method/, "never posted");
  const workTab = view.slice(view.indexOf('if (tab === "work")'), view.indexOf("render(html`<p class=\"sub\" id=\"nread-note\""));
  assert.doesNotMatch(workTab, /workUrl|readWork|workOf/, "the Work tab shows what you've sent only");
});
