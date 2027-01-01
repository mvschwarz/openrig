// The box's questions on the network's Needs you (needs-notify.mjs mirrorPass): a question an agent here asks this machine's person is also
// filed to the network, once, after a short settle, as a request to the owner's own person seat with the asker, the question and its choices.
// An answer given there is recorded on the box card as the owner's (Core's relayed answer, channel "network-request", relayed by the bound
// seat), only while the network lists one person.
// Invented people, rows, ids and addresses; a stubbed Core (its relayed-answer refuses a write with no identity, as Core's route does) and a
// stubbed network, never the real ones. The real route was exercised against Core's own queueRoutes when this was written.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mirrorPass, mirrorIdOf, mirrorBody, relayOf, questionsOf, answerOfRow, committedVs, noteMirroredFrom, MIRROR_SETTLE_MS, MIRROR_RETRY_MS, RELAY_MAX_TRIES } from "../server/places/needs-notify.mjs";
import { storeFor, _closeStores } from "../server/places/lib/context.mjs";
import { workBookkeeping } from "../server/places/lib/housekeeping.mjs";
import createCoreNetwork from "../modules/network/core.mjs";

const A = "qitem-20261223040300-aaaaaaaaaaaaaaaa", B = "qitem-20261223040400-bbbbbbbbbbbbbbbb", C = "qitem-20261223040500-cccccccccccccccc";
const SEAT = "person-0123456789abcdef@n-example01", BOUND = "lead-agent@my-rig";
const T0 = Date.parse("2026-12-23T04:03:00Z");
const Q = [{ id: "day", question: "Which opening day?", options: [{ id: "fri", label: "Friday" }, { id: "sat", label: "Saturday" }, { id: "sun", label: "Sunday" }] }];

function world(t, { items = [A], seat = { seat: SEAT, persons: 1 } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "needs-mirror-"));
  t.after(() => { _closeStores(); fs.rmSync(dir, { recursive: true, force: true }); });
  const cfg = { dataDir: dir, workspace: "Rosa's machine" };
  const state = { items: [...items], rows: /** @type {Record<string, any>} */ ({
    [A]: { summary: "Which opening day?", humanQuestions: JSON.stringify(Q), body: "the conversation around it" },
    [B]: { summary: "Publish the menu?", body: "Can I publish the menu? It's in /home/rosa/menu.md, token sk-xxxx" },
    [C]: { humanQuestions: [...Q, { id: "and", question: "Publish too?", options: [{ id: "y", label: "Yes" }, { id: "n", label: "No" }] }] } }),
    asks: /** @type {any[]} */ ([]), posts: /** @type {any[]} */ ([]), ask: /** @type {any} */ ({ ok: true }), relay: /** @type {any} */ (null),
    summaries: /** @type {Record<string, string>} */ ({}), rewordAtWrite: /** @type {string | null} */ (null), gate: /** @type {any} */ (null) };
  const get = async (/** @type {string} */ p) => {
    const u = new URL(p, "http://d");
    if (u.pathname === "/api/attention" && !u.searchParams.get("view")) return { status: 200, body: { items: [], perspective: { actingAs: { person: "owner@external" } } } };
    if (u.pathname === "/api/attention") return { status: 200, body: { items: state.items.map((id) => ({ kind: "action", id: `queue:${id}`, asker: "advisor-lead@kernel", summary: state.summaries[id] ?? (state.rows[id]?.summary || (id === A ? "Which opening day?" : id === B ? "Publish the menu?" : "Day and publish?")) })) } };
    const id = decodeURIComponent(u.pathname.split("/").pop() ?? "");
    // A card's own row: an open ask from the Advisor to this machine's person unless the test says otherwise (Core's relay takes only those).
    if (u.pathname.startsWith("/api/queue/") && state.rows[id]) return { status: 200, body: { qitemId: id, ...(state.items.includes(id) ? { state: "pending", destinationSession: "owner@external", sourceSession: "advisor-lead@kernel" } : {}), ...state.rows[id] } };
    return { status: 404, body: null };
  };
  // Core's relayed-answer: no X-OpenRig-Session and no actor is its 400 (requireSenderIdentity).
  // Core's relayed-answer, as it now is: an expect that no longer matches the card (reworded after the caller read it) is refused, 409
  // subject_changed, and nothing is written. rewordAtWrite: the card is reworded just before the POST arrives (the race CodeRabbit named).
  const post = async (/** @type {string} */ p, /** @type {any} */ b) => {
    // state.gate: Studio's own write gate in front (host.mjs daemonPost answers a write no gate admits 403, and it never reaches Core).
    if (state.gate && !state.gate(p, b)) return { status: 403, body: { error: "not a write this machine makes" } };
    const id = decodeURIComponent(p.split("/")[3] ?? "");
    if (state.rewordAtWrite && id) { state.summaries[id] = state.rewordAtWrite; if (state.rows[id]) state.rows[id].summary = state.rewordAtWrite; state.rewordAtWrite = null; }
    // Core compares what it stores (the row's summary, "" when none), as writeRelayedAnswer does.
    if (b?.expect && b.expect.summary !== (state.rows[id]?.summary ?? "")) return { status: 409, body: { error: "subject_changed" } };
    state.posts.push({ p, b }); return state.relay ?? (typeof b?.actor === "string" && b.actor ? { status: 200 } : { status: 400 });
  };
  const net = { ownerPersonSeat: async () => seat, boundSeat: async () => BOUND, askPerson: async (/** @type {any} */ x) => { state.asks.push(x); return state.ask; } };
  let now = T0;
  const pass = () => mirrorPass({ cfg, get, post, net, now: () => now, mirror: true });
  return { cfg, state, pass, net, at: (/** @type {number} */ x) => { now = x; } };
}
const settled = async (w) => { await w.pass(); w.at(T0 + MIRROR_SETTLE_MS); await w.pass(); };

test("a box question goes to the owner's network person seat once, after the settle, with the asker, the question and its choices", async (t) => {
  const w = world(t);
  assert.deepEqual((await w.pass()).mirrored, [], "first seen: left to settle (answered here at once, it never goes)");
  w.at(T0 + MIRROR_SETTLE_MS);
  assert.deepEqual((await w.pass()).mirrored, [A]);
  const ask = w.state.asks[0];
  assert.equal(ask.seat, SEAT); assert.equal(ask.requestId, mirrorIdOf(A, 1)); assert.equal(ask.summary, "Which opening day?");
  assert.equal(ask.body, "Advisor asks:\n\nWhich opening day?\n1. Friday\n2. Saturday\n3. Sunday\nAnswer with one of these, or in your own words.\n\nYou can also answer it in Needs you on Rosa's machine.");
  w.at(T0 + MIRROR_SETTLE_MS + 120_000); await w.pass();
  assert.equal(w.state.asks.length, 1, "never a second copy");
});

test("a plain ask sends its summary, never the row's body (paths, tokens, the conversation around it)", async (t) => {
  const w = world(t, { items: [B] }); await settled(w);
  assert.equal(w.state.asks[0].body, "Advisor asks:\n\nPublish the menu?\n\nYou can also answer it in Needs you on Rosa's machine.");
  assert.doesNotMatch(JSON.stringify(w.state.asks), /menu\.md|sk-xxxx/);
});

test("the person's answer on the network is recorded on the box card as theirs, relayed by the bound seat, a choice by its option", async (t) => {
  const w = world(t); await settled(w);
  w.state.rows[w.state.asks[0].requestId] = { state: "done", summary: "Answered: Which opening day?", closureReason: "no-follow-on", resolution: "Saturday", tsUpdated: "2026-12-23T04:09:00.000Z" };
  w.at(T0 + MIRROR_SETTLE_MS + 120_000);
  assert.deepEqual((await w.pass()).relayed, [A]);
  assert.deepEqual(w.state.posts, [{ p: `/api/queue/${A}/relayed-answer`, b: { attributedTo: "owner@external", channel: "network-request", text: "Saturday", questionId: "day", optionId: "sat", answeredAt: "2026-12-23T04:09:00.000Z", actor: BOUND,
    expect: { summary: "Which opening day?", humanQuestions: questionsOf(w.state.rows[A]) } } }]);
  await w.pass(); assert.equal(w.state.posts.length, 1, "recorded once");
});

test("a canceled, refused or wordless close of the network copy is never recorded as the person's answer", async (t) => {
  for (const row of [{ state: "done", closureReason: "canceled", resolution: "Withdrawn by the sender" }, { state: "done", closureReason: "denied", resolution: "Not mine to answer" },
    { state: "done", closureReason: "no-follow-on", resolution: "Closed without a stated result." }]) {
    const w = world(t); await settled(w);
    w.state.rows[w.state.asks[0].requestId] = row; w.at(T0 + MIRROR_SETTLE_MS + 120_000);
    assert.deepEqual((await w.pass()).relayed, [], JSON.stringify(row)); assert.deepEqual(w.state.posts, []);
  }
  assert.equal(answerOfRow({ state: "done", summary: "Answered: Which day?", resolution: "Friday" }), "Friday"); assert.equal(answerOfRow({ state: "in-progress", resolution: "x" }), "");
});

test("a relay Core refuses is tried again next pass, at most three times, then given up and said", async (t) => {
  const lines = [], was = console.error; console.error = (...a) => { lines.push(a.join(" ")); }; t.after(() => { console.error = was; });
  const w = world(t); await settled(w);
  w.state.rows[w.state.asks[0].requestId] = { state: "done", summary: "Answered: Which opening day?", resolution: "Friday" }; w.state.relay = { status: 409 };
  for (let i = 1; i <= RELAY_MAX_TRIES + 1; i++) { w.at(T0 + MIRROR_SETTLE_MS + i * 120_000); await w.pass(); }
  assert.equal(w.state.posts.length, RELAY_MAX_TRIES, "three tries, then no more");
  assert.ok(lines.some((l) => /tried again next pass/.test(l))); assert.ok(lines.some((l) => /given up: it's in the network's Work/.test(l)));
});

// Core never replaces a committed answer with a relay. A card answered here between the pass's read and its relay is settled by what it holds:
// the same answer is a retry that already landed; a different one stands, the network's words stay with its copy, and nothing is tried again.
test("a relay refused because the card was answered here meanwhile: the same answer settles, a different one stands; never retried", async (t) => {
  const lines = [], was = console.error; console.error = (...a) => { lines.push(a.join(" ")); }; t.after(() => { console.error = was; });
  for (const [held, expect] of [[{ humanAnswers: { day: "sat" } }, "same"], [{ humanAnswers: { day: "fri" } }, "other"], [{ state: "done", resolution: "Saturday" }, "same"], [{ state: "done", resolution: "Sunday, please" }, "other"]]) {
    const w = world(t); await settled(w);
    w.state.rows[w.state.asks[0].requestId] = { state: "done", summary: "Answered: Which opening day?", resolution: "Saturday", tsUpdated: "2026-12-23T04:09:00.000Z" };
    w.state.relay = { status: 409 }; Object.assign(w.state.rows[A], held);
    w.at(T0 + MIRROR_SETTLE_MS + 120_000);
    // The card still reads open in this pass's list (the answer landed after it), so the relay is tried once and refused.
    await w.pass(); assert.equal(w.state.posts.length, 1, JSON.stringify(held));
    for (let i = 2; i <= RELAY_MAX_TRIES + 1; i++) { w.at(T0 + MIRROR_SETTLE_MS + i * 120_000); await w.pass(); }
    assert.equal(w.state.posts.length, 1, `settled at once, never retried: ${JSON.stringify(held)}`);
    assert.equal(lines.filter((l) => /a different one given here: the answer here stands/.test(l)).length, expect === "other" ? 1 : 0);
    lines.length = 0;
  }
  assert.equal(committedVs({ humanAnswers: { day: { kind: "typed-reply", text: "saturday" } } }, { text: "Saturday", questionId: "day", optionId: "sat" }), "same");
  assert.equal(committedVs({ relayedAnswers: { relays: [{ questionId: "day", optionId: "fri", text: "Friday" }] } }, { text: "Saturday", questionId: "day", optionId: "sat" }), "other");
  assert.equal(committedVs({ state: "pending", humanAnswers: {} }, { text: "Saturday", questionId: "day", optionId: "sat" }), null);
});

// Every copy out is read within a few passes, however many there are: least recently checked first, never only the newest CHECKS_MAX.
test("with more copies out than one pass reads, the oldest copy's answer still comes back", async (t) => {
  const ids = Array.from({ length: 22 }, (_, i) => `qitem-20261223${String(50000 + i).padStart(6, "0")}-${(i + 1).toString(16).padStart(16, "0")}`);
  // The oldest card is seen first, the other 21 later, so the mirror's record keeps it last (newest first).
  const w = world(t, { items: [ids[0]] }); for (const id of ids) w.state.rows[id] = { body: "x" };
  await settled(w); w.state.items = ids; w.at(T0 + MIRROR_SETTLE_MS + 60_000); await w.pass();
  for (let i = 1; w.state.asks.length < ids.length && i < 10; i++) { w.at(T0 + 2 * MIRROR_SETTLE_MS + i * 120_000); await w.pass(); }
  assert.equal(w.state.asks.length, ids.length, "all 22 filed");
  for (const a of w.state.asks) w.state.rows[a.requestId] = { state: "pending" };
  w.state.rows[w.state.asks[0].requestId] = { state: "done", summary: "Answered: Which opening day?", resolution: "Yes", tsUpdated: "2026-12-23T05:00:00.000Z" };
  let relayed = [];
  for (let i = 0; i < 3 && !relayed.length; i++) { w.at(T0 + 2 * MIRROR_SETTLE_MS + (20 + i) * 120_000); relayed = (await w.pass()).relayed; }
  assert.equal(relayed.length, 1, "the oldest copy's answer is read and relayed");
});

// A card that drops off the open list (a short or partial read) isn't retired while the card itself is still open: its answer still comes back.
test("a card that only dropped off the list keeps its copy followed; only a card that reads closed retires it", async (t) => {
  const w = world(t); await settled(w);
  w.state.items = []; w.at(T0 + MIRROR_SETTLE_MS + 120_000); await w.pass();
  w.state.items = [A]; w.state.rows[w.state.asks[0].requestId] = { state: "done", summary: "Answered: Which opening day?", resolution: "Saturday", tsUpdated: "2026-12-23T04:09:00.000Z" };
  w.at(T0 + MIRROR_SETTLE_MS + 240_000);
  assert.deepEqual((await w.pass()).relayed, [A], "relayed once it's back");
});

// The network copy's answer says only which seat it was addressed to. With more than one person on the network it can't say who answered,
// so this way never files there, and an answer that comes back after a second person joined is never credited here.
test("more than one person on the network: nothing is filed; an answer after a second person joined stays on the network", async (t) => {
  const lines = [], was = console.error; console.error = (...a) => { lines.push(a.join(" ")); }; t.after(() => { console.error = was; });
  const w = world(t, { seat: { seat: SEAT, persons: 2 } }); await settled(w);
  assert.deepEqual(w.state.asks, [], "never filed");
  assert.equal(lines.filter((l) => /more than one person is on this network/.test(l)).length, 1, "said once");
  const seat = { seat: SEAT, persons: 1 }, v = world(t, { seat }); await settled(v);
  assert.equal(v.state.asks.length, 1);
  seat.persons = 2; v.state.rows[v.state.asks[0].requestId] = { state: "done", summary: "Answered: Which opening day?", resolution: "Saturday" };
  v.at(T0 + MIRROR_SETTLE_MS + 120_000); await v.pass(); v.at(T0 + MIRROR_SETTLE_MS + 240_000); await v.pass();
  assert.deepEqual(v.state.posts, [], "never relayed as this machine's person");
  assert.ok(lines.some((l) => /can't be credited here; the question stays open here/.test(l)));
});

test("a copy the network failed (or one that never reached Core) is sent again later as a new attempt", async (t) => {
  const w = world(t); await settled(w);
  w.state.rows[w.state.asks[0].requestId] = { state: "failed", resolution: "hub refused" };
  w.at(T0 + MIRROR_SETTLE_MS + 120_000); await w.pass(); assert.equal(w.state.asks.length, 1, "not at once");
  w.at(T0 + MIRROR_SETTLE_MS + 120_000 + MIRROR_RETRY_MS); await w.pass();
  assert.equal(w.state.asks.length, 2); assert.equal(w.state.asks[1].requestId, mirrorIdOf(A, 2));
});

test("several questions on one card stay on the box (one answer can't say which it answers); Later never goes; answered here is left", async (t) => {
  const w = world(t, { items: [A, B, C] });
  await storeFor(w.cfg).update("attention", (d) => ({ data: { ...d, byPerson: { owner: { [B]: { layer: "later", at: "x" } } } }, result: null }));
  await settled(w);
  assert.deepEqual(w.state.asks.map((x) => x.summary), ["Which opening day?"], "C has two questions, B is Later");
  w.state.items = [B, C]; Object.assign(w.state.rows[A], { state: "done", closureReason: "no-follow-on", resolution: "Saturday" });   // A answered on the box
  w.state.rows[w.state.asks[0].requestId] = { state: "done", summary: "Answered: Which opening day?", resolution: "Friday" };
  w.at(T0 + MIRROR_SETTLE_MS + 120_000); await w.pass();
  assert.deepEqual(w.state.posts, [], "nothing relayed onto a card that's no longer open");
});

test("the request id is the card's and the attempt's alone: lost records re-send under the same id (Core's 'already sent')", () => {
  assert.equal(mirrorIdOf(A, 1), mirrorIdOf(A, 1)); assert.notEqual(mirrorIdOf(A, 1), mirrorIdOf(A, 2));
  assert.match(mirrorIdOf(A, 1), /^qitem-20261223040300-[0-9a-f]{16}$/); assert.match(mirrorIdOf("qitem-x-short1", 1), /^qitem-[0-9]{14}-[0-9a-f]{16}$/);
});

test("relayOf and mirrorBody", () => {
  // A label that matches exactly wins over a position: options "4", "2", "1", and the answer "1" is the option labelled 1.
  const nums = [{ id: "q", question: "How many?", options: [{ id: "four", label: "4" }, { id: "two", label: "2" }, { id: "one", label: "1" }] }];
  assert.deepEqual(relayOf("1", nums), { text: "1", questionId: "q", optionId: "one" });
  assert.deepEqual(relayOf("3", nums), { text: "1", questionId: "q", optionId: "one" }, "no label 3: the third option");
  assert.deepEqual(relayOf("  saturday ", Q), { text: "Saturday", questionId: "day", optionId: "sat" });
  assert.deepEqual(relayOf("3", Q), { text: "Sunday", questionId: "day", optionId: "sun" });
  assert.deepEqual(relayOf("Saturday, if the oven's in", Q), { text: "Saturday, if the oven's in", questionId: "day" });
  assert.deepEqual(relayOf("Yes, go ahead", []), { text: "Yes, go ahead" });
  assert.deepEqual(questionsOf({ humanQuestions: "not json" }), []); assert.equal(questionsOf({ humanQuestions: Q })[0].options.length, 3);
  assert.equal(mirrorBody({ asker: "", summary: "Publish the menu?", questions: [] }), "An agent asks:\n\nPublish the menu?\n\nYou can also answer it in this computer's Needs you.");
});

test("no owner person seat, or a refused copy: said in the log, never a tight retry; again later, at most three times", async (t) => {
  const lines = [], was = console.error; console.error = (...a) => { lines.push(a.join(" ")); }; t.after(() => { console.error = was; });
  const none = world(t, { seat: { seat: null, why: "The network lists no person seat for this machine's owner." } });
  await settled(none); assert.equal(none.state.asks.length, 0);
  assert.ok(lines.some((l) => /weren't put on the network's Needs you: The network lists no person seat/.test(l)));
  const w = world(t); w.state.ask = { ok: false, refused: true, why: "The hub refused it." };
  await settled(w); assert.equal(w.state.asks.length, 1);
  assert.ok(lines.some((l) => /couldn't be put on the network's Needs you: The hub refused it\./.test(l)));
  w.at(T0 + MIRROR_SETTLE_MS + 60_000); await w.pass(); assert.equal(w.state.asks.length, 1, "not again at once");
  w.at(T0 + MIRROR_SETTLE_MS + MIRROR_RETRY_MS); await w.pass(); assert.equal(w.state.asks.length, 2);
  w.at(T0 + MIRROR_SETTLE_MS + 2 * MIRROR_RETRY_MS); await w.pass();
  w.at(T0 + MIRROR_SETTLE_MS + 4 * MIRROR_RETRY_MS); await w.pass(); assert.equal(w.state.asks.length, 3, "three attempts, then it stays here");
});

test("on the box's Work, only the mirror's own network copy is bookkeeping; a team agent's request to a person's seat stays work", async (t) => {
  const w = world(t); await settled(w);
  const tags = ["network-direction:outbound", `network-peer:${SEAT}`, "network-hub-item:qitem-netout-x"];
  assert.equal(workBookkeeping({ qitemId: w.state.asks[0].requestId, sourceSession: BOUND, destinationSession: BOUND, tags }), "relay");
  assert.equal(workBookkeeping({ qitemId: "qitem-20261223050000-dddddddddddddddd", sourceSession: "advisor-lead@kernel", destinationSession: "advisor-lead@kernel", tags }), null, "an agent's own");
});

// The owner's person seat is the one the hub reads as the bound seat's own person (whose role "yours"); none or two is null, never guessed.
// askPerson posts exactly { peer, requestId, body, summary } to Core's binding requests, the summary cut at 120; boundSeat is the binding's.
function net(persons, posts = []) {
  const NET = "netexample0000000000000000c3", HUB = "lead-agent@my-rig@host-abcd1234", BINDING = "netb-0000example0000000c";
  const entry = (session, whose) => ({ logicalId: "x.y", session, pod: "x", role: null, runtime: "openrig", kind: "agent", sessionStatus: "remote", activity: "unknown",
    reportsTo: [], delegatesTo: [], label: "Person", roster: `network-${NET}`, capabilities: [], useWhen: "", caveat: null, participant: { app: "openrig", kind: "agent" }, ...(whose ? { whose } : {}), presence: { lastCallAt: null } });
  const team = { rig: { id: "01T", name: NET, displayName: "Example team" }, lead: null, hostedMembers: persons.map(([s, w]) => entry(s, w)), seats: [entry(HUB, { role: "yours" })] };
  const get = async (p) => p === "/api/network/bindings" ? { status: 200, body: { bindings: [{ id: BINDING, nodeId: "n1", localSession: BOUND, hubSeat: HUB, connectionId: "con_lead", networkId: NET, state: "active" }], installations: [], connector: null } }
    : /\/peers$/.test(p) ? { status: 200, body: { bindingId: BINDING, hubSeat: HUB, team } } : { status: 404, body: null };
  const post = async (p, b) => { posts.push({ p, b }); return { status: 201, body: { state: "sent" } }; };
  return createCoreNetwork({}, { get, post, lead: BOUND, ownSeats: () => [HUB], secret: Buffer.alloc(32, 7), log: () => {} });
}
test("the owner's person seat: the one the hub calls yours; none or two is null; askPerson posts the request; boundSeat is the binding's", async () => {
  const other = "person-fedcba9876543210@n-example01";
  assert.deepEqual(await net([[SEAT, { role: "yours" }], [other, { role: "member", label: "Sam", id: "x1" }]]).ownerPersonSeat(), { seat: SEAT, persons: 2 }, "the network's person seats are counted: anyone of them can answer there");
  assert.deepEqual(await net([[SEAT, { role: "member", label: "Owner", id: "owner" }]]).ownerPersonSeat(), { seat: SEAT, persons: 1 }, "or the person seat whose is the owner's");
  assert.equal((await net([[SEAT, { role: "yours" }], [other, { role: "yours" }]]).ownerPersonSeat()).seat, null, "two: never guessed");
  assert.equal((await net([[other, { role: "member", label: "Sam", id: "x1" }]]).ownerPersonSeat()).seat, null, "none");
  const posts = [], n = net([[SEAT, { role: "yours" }]], posts);
  assert.equal(await n.boundSeat(), BOUND);
  const r = await n.askPerson({ requestId: "qitem-20261223040400-0123456789abcdef", seat: SEAT, summary: "x".repeat(200), body: "advisor asks:\n\nWhich day?" });
  assert.deepEqual(r, { ok: true, id: "qitem-20261223040400-0123456789abcdef" });
  assert.deepEqual(posts, [{ p: "/api/network/bindings/netb-0000example0000000c/requests", b: { peer: SEAT, requestId: "qitem-20261223040400-0123456789abcdef", body: "advisor asks:\n\nWhich day?", summary: "x".repeat(120) } }]);
  assert.equal((await n.askPerson({ requestId: "qitem-20261223040400-0123456789abcdef", seat: "build-lead@workshop@host-aaaa0000", summary: "s", body: "b" })).ok, false, "only a person's seat");
});

import { mirrorOn, loadConfig } from "../server/host.mjs";
// The mirror runs only where the config turns it on (mirrorOn: needsMirror: true). Off by default, so a Studio whose own Needs you is where
// its person steers never copies every card to the network.
test("the mirror is opt-in: only where the config says needsMirror: true", async (t) => {
  const w = world(t); await w.pass(); w.at(T0 + MIRROR_SETTLE_MS);
  assert.deepEqual(await mirrorPass({ cfg: w.cfg, get: async () => ({ status: 500 }), post: async () => ({ status: 500 }), net: {}, now: () => T0 + MIRROR_SETTLE_MS }), { skipped: "off" });
  assert.equal(mirrorOn({ needsMirror: true }), true, "turned on by config");
  assert.equal(mirrorOn({}), false, "off by default");
  assert.equal(mirrorOn({ needsMirror: false }), false, "turned off by config");
  assert.equal(mirrorOn({ needsMirror: "yes" }), false, "only true turns it on");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "needs-mirror-cfg-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = path.join(dir, "studio-ui.json"); fs.writeFileSync(f, JSON.stringify({ port: 9440, daemon: "http://127.0.0.1:1", roots: {}, needsMirror: false }));
  assert.equal(loadConfig(f, {}, { log: () => {} }).needsMirror, false, "the config key is read");
  fs.writeFileSync(f, JSON.stringify({ port: 9440, daemon: "http://127.0.0.1:1", roots: {}, needsMirror: true }));
  assert.equal(loadConfig(f, {}, { log: () => {} }).needsMirror, true, "and true");
  fs.writeFileSync(f, JSON.stringify({ port: 9440, daemon: "http://127.0.0.1:1", roots: {}, needsMirror: "yes" }));
  assert.equal(loadConfig(f, {}, { log: () => {} }).needsMirror, undefined, "only a boolean");
});

// ---- A stubbed Core with network bindings, reached through the real network module and the host's own write gate, so every write here is
// one the gate admits.
import { OWNER_NOTICE, ADDRESS, PERSON_SEAT } from "../modules/network/core.mjs";
import { _resetMirrorSaid } from "../server/places/needs-notify.mjs";
const HOST_SRC = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
const gate = new Function("OWNER_NOTICE", "NETWORK_ADDRESS", "PERSON_SEAT",
  `${HOST_SRC.slice(HOST_SRC.indexOf("const NET_REQUEST_FIELDS"), HOST_SRC.indexOf("const daemonPost"))}; return { networkRequest, relayedAnswer };`)(OWNER_NOTICE, ADDRESS, PERSON_SEAT);
const admitted = (p, b) => Object.values(gate).some((f) => f(p, b));
const Q2 = [...Q, { id: "and", question: "Publish too?", options: [{ id: "y", label: "Yes" }, { id: "n", label: "No" }] }];

function core(t, { items = [A] } = {}) {
  _resetMirrorSaid();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "needs-mirror-ask-"));
  t.after(() => { _closeStores(); fs.rmSync(dir, { recursive: true, force: true }); });
  const lines = /** @type {string[]} */ ([]), was = console.error; console.error = (...a) => { lines.push(a.join(" ")); }; t.after(() => { console.error = was; });
  const cfg = { dataDir: dir, workspace: "Rosa's machine" };
  const NET = "netexample0000000000000000c3", HUB = "lead-agent@my-rig@host-abcd1234", BINDING = "netb-0000example0000000c";
  const card = (id, qs, summary) => ({ qitemId: id, state: "pending", destinationSession: "owner@external", sourceSession: "advisor-lead@kernel", summary, ...(qs ? { humanQuestions: qs } : {}), body: "the conversation around it" });
  const s = { items: [...items], rows: /** @type {Record<string, any>} */ ({ [A]: card(A, Q, "Which opening day?"), [B]: card(B, null, "Publish the menu?"), [C]: card(C, Q2, "Day and publish?") }),
    writes: /** @type {any[]} */ ([]), refused: /** @type {any[]} */ ([]), unread: "",
    /** The team's network join: "joined" (the default), "none" (not joined yet: no binding), "waiting" (joined, no network ids yet), "ended". */
    join: "joined", lastError: "" };
  const team = { rig: { id: "01T", name: NET, displayName: "Example team" }, lead: null, seats: [{ session: HUB, whose: { role: "yours" }, label: "Lead" }],
    hostedMembers: [{ session: SEAT, whose: { role: "yours" }, label: "Rosa", roster: `network-${NET}` }] };
  const get = async (/** @type {string} */ p) => {
    const u = new URL(p, "http://d");
    if (u.pathname === "/api/attention" && !u.searchParams.get("view")) return { status: 200, body: { items: [], perspective: { actingAs: { person: "owner@external" } } } };
    if (u.pathname === "/api/attention") return { status: 200, body: { items: s.items.map((id) => ({ kind: "action", id: `queue:${id}`, asker: "advisor-lead@kernel", summary: s.rows[id].summary })) } };
    if (u.pathname === "/api/network/bindings") return { status: 200, body: { bindings: s.join === "none" ? [] : s.join === "waiting" ? [{ id: BINDING, nodeId: "n1", localSession: BOUND, hubSeat: HUB, state: "active", ...(s.lastError ? { lastError: s.lastError } : {}) }]
      : [{ id: BINDING, nodeId: "n1", localSession: BOUND, hubSeat: HUB, connectionId: "con_lead", networkId: NET, state: s.join === "ended" ? "revoked" : "active" }] } };
    if (/\/peers$/.test(u.pathname)) return { status: 200, body: { bindingId: BINDING, hubSeat: HUB, team } };
    const m = /^\/api\/queue\/([^/]+)$/.exec(u.pathname), id = m ? decodeURIComponent(m[1]) : "";
    if (m && s.unread === id) return { status: 500, body: null };
    if (m && s.rows[id]) return { status: 200, body: structuredClone(s.rows[id]) };
    return { status: 404, body: null };
  };
  const post = async (/** @type {string} */ p, /** @type {any} */ b) => {
    if (!admitted(p, b)) { s.refused.push({ p, b }); return { status: 403, body: { error: "not a write this machine makes" } }; }
    s.writes.push({ p, b });
    if (p === `/api/network/bindings/${BINDING}/requests`) {
      s.rows[b.requestId] ??= { qitemId: b.requestId, state: "blocked", summary: `To ${b.peer} via network hub: ${b.summary}`, tags: ["network-direction:outbound", `network-peer:${b.peer}`] };
      return { status: 201, body: { state: "sent", localQitemId: b.requestId } };
    }
    const ra = /^\/api\/queue\/([^/]+)\/relayed-answer$/.exec(p);
    if (ra) {
      const c = s.rows[decodeURIComponent(ra[1])];
      Object.assign(c, { state: "done", closureReason: "relayed-answer" }); s.items = s.items.filter((x) => x !== c.qitemId);
      return { status: 200, body: { item: c } };
    }
    return { status: 404, body: null };
  };
  const net = createCoreNetwork({}, { get, post, lead: BOUND, ownSeats: () => [HUB], secret: Buffer.alloc(32, 7), log: () => {} });
  let now = T0;
  const pass = () => mirrorPass({ cfg, get, post, net, now: () => now, mirror: true });
  const asks = () => s.writes.filter((w) => w.p.endsWith("/requests"));
  const relays = () => s.writes.filter((w) => w.p.endsWith("/relayed-answer"));
  /** The person answers the network copy: Core closes its row with the person's words. */
  const answer = (req, { resolution = "Answered on the network.", closureReason = "no-follow-on" } = {}) => {
    // As Core closes it from the hub (network-requests.ts): its summary says how the hub item ended, and Core's own sender closes it.
    const how = closureReason === "canceled" ? "Canceled" : closureReason === "denied" ? "Refused" : "Answered";
    Object.assign(s.rows[req], { state: "done", closureReason, resolution, summary: `${how}: ${s.rows[req].summary}`, closingTransition: { actorSession: "daemon@kernel" }, tsUpdated: "2026-12-23T04:09:00.000Z" });
  };
  const settle = async () => { await pass(); now = T0 + MIRROR_SETTLE_MS; await pass(); };
  return { cfg, s, pass, settle, asks, relays, answer, lines, at: (/** @type {number} */ x) => { now = x; }, later: (/** @type {number} */ n = 1) => { now += n * 120_000; }, now: () => now };
}
const rec = (w, id) => storeFor(w.cfg).read("mirror").data.cards[id];

test("a card raised before the team joins its network goes at the first pass after the join: no attempt spent, no long wait, said once", async (t) => {
  // waiting, with Core's words for its last pass: still waiting (matched by a flag, never by its words).
  for (const before of ["none", "waiting", "waiting with Core's words"]) {
    const w = core(t, { items: [A] }); w.s.join = before === "none" ? "none" : "waiting";
    if (before === "waiting with Core's words") w.s.lastError = "The hub hasn't named this agent's connection yet.";
    await w.settle();
    assert.equal(w.asks().length, 0, `${before}: nothing sent while not on the network`);
    assert.equal(rec(w, A).sent, null); assert.equal(rec(w, A).failed, undefined, `${before}: no attempt spent`); assert.equal(rec(w, A).retryAt, undefined);
    w.later(3); await w.pass(); w.later(3); await w.pass();
    assert.equal(w.asks().length, 0);
    assert.equal(w.lines.filter((l) => /once this machine's team is on its network/.test(l)).length, 1, `${before}: said once`);
    assert.ok(!w.lines.some((l) => /couldn't be put on the network's Needs you/.test(l)), `${before}: never said as a failure`);
    // The team joins: the next pass, minutes later, sends it, as attempt 1.
    w.s.join = "joined"; w.later(3);
    const r = await w.pass();
    assert.deepEqual(r.mirrored, [A], before);
    assert.deepEqual(w.asks().map((x) => [x.b.peer, x.b.requestId]), [[SEAT, mirrorIdOf(A, 1)]]);
  }
});

test("a network connection that ended: nothing is sent and nothing is spent; it's said; the card goes once the team is on the network again", async (t) => {
  const w = core(t, { items: [A] }); w.s.join = "ended";
  await w.settle();
  assert.equal(w.asks().length, 0); assert.equal(rec(w, A).failed, undefined, "no attempt spent");
  assert.ok(w.lines.some((l) => /weren't put on the network's Needs you/.test(l)));
  w.s.join = "joined"; w.later(3); await w.pass();
  assert.equal(w.asks().length, 1);
});

// The answer the mirror brought back reads as given on the network, by the network's one person, never as a declaration made here.
import { toItem } from "../server/places/lib/items.mjs";
import { recordedAnswerAttribution } from "../web/places/work/view.mjs";
test("a card answered through the mirror reads 'answered on the network by <name>'; any other relay reads as before", () => {
  const AT = "2026-12-23T04:09:00.000Z", WHO = { person: { entityId: "sam" }, people: [{ id: "owner", name: "Rosa Owner" }, { id: "sam", name: "Sam Lee" }] };
  const relay = (channel) => ({ kind: "relayed-answer", by: "owner@external", at: AT, recordedBy: BOUND, questionId: "day", channel, text: "Saturday", optionId: "sat", qitemId: "qitem-human-answer-0123456789abcdef0123" });
  const row = (r) => ({ qitemId: A, sourceSession: "advisor-lead@kernel", destinationSession: "owner@external", humanIntent: "decision", state: "done", closureReason: "relayed-answer",
    summary: "Which opening day?", body: "x", humanQuestions: Q, humanAnswers: null, relayedAnswers: { relays: [r], corrections: [], returnId: r.qitemId }, resolution: "RELAYED answer", tags: [], tsCreated: AT, tsUpdated: AT, answers: [r] });
  const m = toItem(row(relay("network-request")), { who: WHO });
  assert.equal(m.ask.recorded.via, "network");
  assert.match(recordedAnswerAttribution(m), /^on the network by Rosa Owner$/);
  const s = toItem(row(relay("slack")), { who: WHO });
  assert.notEqual(s.ask.recorded.via, "network"); assert.doesNotMatch(recordedAnswerAttribution(s), /network/);
});

// ---- Review fold: fresh roster, eligibility, closed cards, kept copies, history-only relays, ids at start ----
import { relayable, loadMirrored, _trimMirror } from "../server/places/needs-notify.mjs";
import { isMirrored } from "../server/places/lib/mirrored.mjs";

test("the person count reads a fresh roster each time: a second person who joins a moment later counts at once", async () => {
  const NET = "netexample0000000000000000c3", HUB = "lead-agent@my-rig@host-abcd1234", BINDING = "netb-0000example0000000c";
  const entry = (session, whose) => ({ logicalId: "x.y", session, pod: "x", role: null, runtime: "openrig", kind: "agent", sessionStatus: "remote", activity: "unknown", reportsTo: [], delegatesTo: [],
    label: "Person", roster: `network-${NET}`, capabilities: [], useWhen: "", caveat: null, participant: { app: "openrig", kind: "agent" }, whose, presence: { lastCallAt: null } });
  let persons = [entry(SEAT, { role: "yours" })], reads = 0;
  const get = async (p) => p === "/api/network/bindings" ? { status: 200, body: { bindings: [{ id: BINDING, nodeId: "n1", localSession: BOUND, hubSeat: HUB, connectionId: "con_lead", networkId: NET, state: "active" }], installations: [] } }
    : /\/peers$/.test(p) ? (reads++, { status: 200, body: { bindingId: BINDING, hubSeat: HUB, team: { rig: { id: "01T", name: NET, displayName: "Example team" }, lead: null, hostedMembers: persons, seats: [entry(HUB, { role: "yours" })] } } }) : { status: 404, body: null };
  const n = createCoreNetwork({}, { get, post: async () => ({ status: 500 }), lead: BOUND, ownSeats: () => [HUB], secret: Buffer.alloc(32, 7), log: () => {} });
  assert.equal((await n.ownerPersonSeat()).persons, 1);
  persons = [...persons, entry("person-fedcba9876543210@n-example01", { role: "member", id: "x1" })];
  assert.equal((await n.ownerPersonSeat()).persons, 2, "never a kept roster");
  assert.equal(reads, 2);
});

test("only an ordinary ask from an agent to this machine's person is copied; one parked right now waits; a closed card isn't", async (t) => {
  const ask = { state: "pending", destinationSession: "owner@external", sourceSession: "advisor-lead@kernel", tags: [] };
  assert.equal(relayable(ask, "owner"), "yes");
  assert.equal(relayable({ ...ask, destinationSession: "human@host" }, "owner"), "yes", "a bare human seat is this machine's person too (Core's rule)");
  for (const [why, row] of [["a conversation's question", { ...ask, destinationSession: "advisor-lead@kernel" }], ["another person's", { ...ask, destinationSession: "sam@external" }],
    ["from a person", { ...ask, sourceSession: "sam@external" }], ["from a bare human seat", { ...ask, sourceSession: "human@host" }], ["host pairing", { ...ask, sourceSession: "host-pair@kernel" }],
    ["a permission request", { ...ask, tags: ["runner-permission"] }], ["a prompt alert", { ...ask, tags: ["wake-prompt-refusal"] }], ["an update", { ...ask, humanIntent: "update" }]])
    assert.equal(relayable(row, "owner"), "never", why);
  for (const [why, row] of [["parked", { ...ask, blockedOn: "x@y" }], ["not open right now", { ...ask, state: "in-progress" }]]) assert.equal(relayable(row, "owner"), "later", why);
  const lines = [], was = console.error; console.error = (...a) => { lines.push(a.join(" ")); }; t.after(() => { console.error = was; });
  const w = world(t, { items: [A, B] }); w.state.rows[A] = { ...w.state.rows[A], tags: ["runner-permission"] }; w.state.rows[B] = { ...w.state.rows[B], state: "done" };
  await settled(w);
  assert.deepEqual(w.state.asks, [], "neither is copied");
  assert.equal(lines.filter((l) => /its answer couldn't come back from the network/.test(l)).length, 1, "the permission request is said once");
});

// A card parked just as the pass reads it isn't settled for good: once it's an open ask again, it goes.
test("a card parked when the pass reads it is copied once it's open again", async (t) => {
  const w = world(t); w.state.rows[A] = { ...w.state.rows[A], blockedOn: "someone@else" };
  await settled(w); assert.deepEqual(w.state.asks, [], "parked: not now");
  delete w.state.rows[A].blockedOn; w.at(T0 + MIRROR_SETTLE_MS + 120_000); await w.pass();
  assert.equal(w.state.asks.length, 1, "open again: copied");
});

// With 500 copies still out, a new card still ages into a send: the cap drops settled records, never an open card's settle clock.
test("with 500 copies still out, a newly seen card is still copied after its settle", async (t) => {
  const w = world(t); const cards = {};
  for (let i = 0; i < 500; i++) cards[`qitem-20261223${String(70000 + i).padStart(6, "0")}-${(i + 1).toString(16).padStart(16, "0")}`] = { person: "owner", seen: "2026-12-23T03:00:00Z", sent: { how: "seat", req: `qitem-20261223${String(80000 + i).padStart(6, "0")}-${(i + 1).toString(16).padStart(16, "0")}`, at: "2026-12-23T03:01:00Z", attempt: 1 } };
  await storeFor(w.cfg).update("mirror", (d) => ({ data: { ...d, cards }, result: null }));
  await w.pass(); w.at(T0 + MIRROR_SETTLE_MS); await w.pass();
  assert.equal(w.state.asks.length, 1, "A is copied");
  assert.equal(Object.keys(storeFor(w.cfg).read("mirror").data.cards).length, 501, "all 500 copies kept, and A's");
});

test("trimming the mirror's record never drops a copy still out; the cap bounds the rest", () => {
  const cards = {};
  for (let i = 0; i < 600; i++) cards[`qitem-done-${i}`] = { seen: `2026-12-23T00:${String(i % 60).padStart(2, "0")}:00Z`, done: { at: "x" } };
  cards["qitem-out-old"] = { seen: "2026-01-01T00:00:00Z", sent: { req: "qitem-20261223040300-0123456789abcdef", at: "x" } };
  const kept = _trimMirror(cards, new Set());
  assert.ok(kept["qitem-out-old"], "the oldest copy still out is kept");
  assert.equal(Object.keys(kept).length, 500);
});

test("a relay Core keeps in a moved question's history only isn't a delivered answer: said once, settled, never called relayed", async (t) => {
  const lines = [], was = console.error; console.error = (...a) => { lines.push(a.join(" ")); }; t.after(() => { console.error = was; });
  const w = world(t); await settled(w);
  w.state.rows[w.state.asks[0].requestId] = { state: "done", summary: "Answered: Which opening day?", resolution: "Saturday", tsUpdated: "2026-12-23T04:09:00.000Z" };
  w.state.relay = { status: 200, body: { historyOnly: true } };
  w.at(T0 + MIRROR_SETTLE_MS + 120_000);
  assert.deepEqual((await w.pass()).relayed, [], "not relayed");
  assert.ok(lines.some((l) => /kept only in its question's history/.test(l)));
  w.at(T0 + MIRROR_SETTLE_MS + 240_000); await w.pass(); assert.equal(w.state.posts.length, 1, "settled: not posted again");
});

test("the mirror's recorded copies are known to the box's Work at start, whatever the notify loop does", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "needs-mirror-ids-")); t.after(() => { _closeStores(); fs.rmSync(dir, { recursive: true, force: true }); });
  const cfg = { dataDir: dir }, req = "qitem-20261223040300-00000000000000aa";
  await storeFor(cfg).update("mirror", (d) => ({ data: { ...d, cards: { [A]: { seen: "x", sent: { req, at: "x" } } } }, result: null }));
  assert.equal(isMirrored(req), false);
  loadMirrored(cfg);
  assert.equal(isMirrored(req), true);
});

// Only an answer the network gave counts: Core's hub close says "Answered: …" and is Core's own write. A copy's row closed here with words
// (a seat tidying its queue with the standard close) is never the person's answer.
test("a copy closed here with words is never the person's answer; only the hub's close is", async (t) => {
  const w = world(t); await settled(w);
  w.state.rows[w.state.asks[0].requestId] = { state: "done", closureReason: "no-follow-on", summary: "To you via network hub: Which opening day?", resolution: "Tidied my queue.", closingTransition: { actorSession: BOUND } };
  w.at(T0 + MIRROR_SETTLE_MS + 120_000);
  assert.deepEqual((await w.pass()).relayed, []); assert.deepEqual(w.state.posts, [], "nothing recorded on the card");
  assert.equal(answerOfRow({ state: "done", summary: "To you via network hub: x", resolution: "Friday" }), "", "no hub mark");
  assert.equal(answerOfRow({ state: "done", summary: "Answered: x", resolution: "Friday", closingTransition: { actorSession: "lead@team" } }), "", "the mark, but closed by a seat");
  assert.equal(answerOfRow({ state: "done", summary: "Answered: x", resolution: "Friday", closingTransition: { actorSession: "daemon@kernel" } }), "Friday");
});

// A write outage here (a 5xx, or no answer) isn't a refusal: the answer waits on the network and is tried again, never given up for it.
test("a relay that meets a write outage waits and tries again without spending its tries", async (t) => {
  const w = world(t); await settled(w);
  w.state.rows[w.state.asks[0].requestId] = { state: "done", summary: "Answered: Which opening day?", resolution: "Friday" }; w.state.relay = { status: 503 };
  for (let i = 1; i <= RELAY_MAX_TRIES + 2; i++) { w.at(T0 + MIRROR_SETTLE_MS + i * 120_000); await w.pass(); }
  w.state.relay = null; w.at(T0 + MIRROR_SETTLE_MS + 20 * 120_000);
  assert.deepEqual((await w.pass()).relayed, [A], "relayed once writes work again");
});

// New cards are looked at in turn: ten that can't be read (or are parked) never keep the next one from being copied.
test("ten new cards that can't be read yet never keep a later card from being copied", async (t) => {
  const blockers = Array.from({ length: 10 }, (_, i) => `qitem-20261223040600-${String(i).padStart(16, "0")}`);
  const w = world(t, { items: [...blockers, A] }); await settled(w);
  for (let i = 1; i <= 2; i++) { w.at(T0 + MIRROR_SETTLE_MS + i * 120_000); await w.pass(); }
  assert.equal(w.state.asks.length, 1, "the card behind them is copied within a pass or two");
});

// A long answer given on the network comes back: the relay is held to Studio's 65,536-character bound, not a send's 4,000.
test("a long answer given on the network is admitted for relay, up to Studio's 65,536-character bound", () => {
  const b = { attributedTo: "owner@external", channel: "network-request", text: "x".repeat(5000), actor: BOUND };
  assert.equal(admitted(`/api/queue/${A}/relayed-answer`, b), true, "5,000 characters");
  assert.equal(admitted(`/api/queue/${A}/relayed-answer`, { ...b, text: "x".repeat(65_537) }), false, "past 65,536");
});

// The mirror's request ids outlive the 500-card trim, so after a restart an old copy's row is still bookkeeping in the box's Work.
test("a copy's request id stays in the mirror's record after its card is trimmed, and a restart knows it", async (t) => {
  const w = world(t);
  const old = "qitem-20261222000000-00000000000000ff";
  const cards = { "qitem-trimmed-0": { seen: "2026-01-01T00:00:00Z", sent: { req: old, at: "x" }, done: { at: "x", relayed: true } } };
  for (let i = 1; i < 600; i++) cards[`qitem-trimmed-${i}`] = { seen: `2026-12-23T00:${String(i % 60).padStart(2, "0")}:00Z`, sent: { req: `qitem-20261222000000-${String(i).padStart(16, "0")}`, at: "x" }, done: { at: "x" } };
  await storeFor(w.cfg).update("mirror", (d) => ({ data: { ...d, cards }, result: null }));
  await w.pass();
  const rec = storeFor(w.cfg).read("mirror").data;
  assert.ok(Object.keys(rec.cards).length <= 500, "the cards stay capped");
  assert.equal(rec.cards["qitem-trimmed-0"], undefined, "the oldest settled card is trimmed");
  assert.ok((rec.reqs ?? []).includes(old), "its request id is kept");
  const fresh = "qitem-20261222000000-0000000000000abc";
  noteMirroredFrom({ read: () => ({ ok: true, data: { cards: {}, reqs: [fresh] } }) });
  assert.equal(isMirrored(fresh), true, "a restart reads the kept ids");
});

// Every copy's id outlives any trim, however many copies follow it: no count of later copies makes an old one ordinary work again.
test("a copy's request id is kept after 5,000 more copies are filed", async (t) => {
  const w = world(t);
  const old = "qitem-20261222000000-00000000000000ee";
  const reqs = [old, ...Array.from({ length: 5000 }, (_, i) => `qitem-20261222000001-${String(i).padStart(16, "0")}`)];
  await storeFor(w.cfg).update("mirror", (d) => ({ data: { ...d, cards: {}, reqs }, result: null }));
  await w.pass();
  assert.ok(storeFor(w.cfg).read("mirror").data.reqs.includes(old), "the oldest id is still recorded");
});

// The write that records a send trims the cards too, so it keeps their ids first: a stop right after it loses no copy's identity.
test("recording a send keeps every trimmed card's request ids, before the pass's last write", async (t) => {
  const ids = Array.from({ length: 501 }, (_, i) => `qitem-20261223040600-${String(i).padStart(16, "0")}`);
  const w = world(t, { items: ids });
  const olds = ids.map((_, i) => `qitem-20261222000002-${String(i).padStart(16, "0")}`);
  const cards = Object.fromEntries(ids.map((id, i) => [id, { seen: "2026-12-23T00:00:00Z", failed: 1, retryAt: "2026-12-23T00:00:00Z", reqs: [olds[i]] }]));
  for (const id of ids) w.state.rows[id] = { humanQuestions: JSON.stringify(Q) };
  await storeFor(w.cfg).update("mirror", (d) => ({ data: { ...d, cards }, result: null }));
  /** What the record holds when the first copy is asked for: what a restart would read if the process stopped there. */
  let atAsk = null;
  const ask = (/** @type {any} */ x) => { if (!atAsk) atAsk = structuredClone(storeFor(w.cfg).read("mirror").data); w.state.asks.push(x); return w.state.ask; };
  w.net.askPerson = async (x) => ask(x);
  w.at(T0 + MIRROR_SETTLE_MS); await w.pass();
  assert.ok(atAsk, "a copy was asked for");
  const kept = new Set([...(atAsk.reqs ?? []), ...Object.values(atAsk.cards).flatMap((c) => c?.reqs ?? [])]);
  assert.deepEqual(olds.filter((r) => !kept.has(r)), [], "no earlier attempt's id is lost");
});

test("an answer given on the network is never applied to a question that changed after its copy went: the new question goes again", async (t) => {
  const w = world(t, { items: [B] }); await settled(w);
  assert.equal(w.state.asks[0].summary, "Publish the menu?");
  // The same card, still pending, now asks something else (a summary-only update keeps its id and state).
  w.state.summaries[B] = "Publish the drinks list?"; w.state.rows[B].summary = "Publish the drinks list?";
  w.state.rows[w.state.asks[0].requestId] = { state: "done", summary: "Answered: Publish the menu?", closureReason: "no-follow-on", resolution: "Yes", tsUpdated: "2026-12-23T04:09:00.000Z" };
  w.at(T0 + MIRROR_SETTLE_MS + 120_000);
  const r = await w.pass();
  assert.deepEqual(r.relayed, [], "the 'Yes' answered the menu, not the drinks list");
  assert.deepEqual(w.state.posts, [], "nothing recorded on the card");
  assert.equal(w.state.asks.length, 2, "the changed question goes to the network again");
  assert.equal(w.state.asks[1].summary, "Publish the drinks list?");
  assert.equal(w.state.asks[1].requestId, mirrorIdOf(B, 2), "as a new copy");
});

test("an unchanged question's answer still comes back (the subject the copy went with matches)", async (t) => {
  const w = world(t, { items: [B] }); await settled(w);
  w.state.rows[w.state.asks[0].requestId] = { state: "done", summary: "Answered: Publish the menu?", closureReason: "no-follow-on", resolution: "Yes", tsUpdated: "2026-12-23T04:09:00.000Z" };
  w.at(T0 + MIRROR_SETTLE_MS + 120_000);
  assert.deepEqual((await w.pass()).relayed, [B]);
});

test("a question reworded between the check and Core's write: Core refuses the answer, it stays on the network, the new question goes next pass", async (t) => {
  const w = world(t, { items: [B] }); await settled(w);
  w.state.rows[w.state.asks[0].requestId] = { state: "done", summary: "Answered: Publish the menu?", closureReason: "no-follow-on", resolution: "Yes", tsUpdated: "2026-12-23T04:09:00.000Z" };
  w.state.rewordAtWrite = "Publish the drinks list?";   // lands after this pass read the card, before its write reaches Core
  w.at(T0 + MIRROR_SETTLE_MS + 120_000);
  const r = await w.pass();
  assert.deepEqual(r.relayed, [], "the 'Yes' isn't recorded on the drinks list");
  assert.deepEqual(w.state.posts, [], "Core wrote nothing");
  assert.equal(w.state.asks.length, 1, "not re-asked from this pass's stale list");
  w.at(T0 + MIRROR_SETTLE_MS + 180_000);
  await w.pass();
  assert.equal(w.state.asks.length, 2, "the next pass asks the new question");
  assert.equal(w.state.asks[1].summary, "Publish the drinks list?");
});

test("the relay tells Core what it saw (expect), so Core can refuse a reworded card inside its write", async (t) => {
  const w = world(t); await settled(w);
  w.state.rows[w.state.asks[0].requestId] = { state: "done", summary: "Answered: Which opening day?", closureReason: "no-follow-on", resolution: "Saturday", tsUpdated: "2026-12-23T04:09:00.000Z" };
  w.at(T0 + MIRROR_SETTLE_MS + 120_000);
  assert.deepEqual((await w.pass()).relayed, [A]);
  assert.deepEqual(w.state.posts[0].b.expect, { summary: "Which opening day?", humanQuestions: questionsOf(w.state.rows[A]) });
});

test("the relay's write, through Studio's own write gate as production sends it: a copy's answer with expect crosses the gate", async (t) => {
  // host.mjs's gate (relayedAnswer), extracted as the gate's own test does, in front of the stand-in Core: a body the gate refuses never
  // reaches Core, as daemonPost answers it 403. (The mirror's other tests post straight to the stand-in.)
  const src = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  const def = src.slice(src.indexOf("const NET_REQUEST_FIELDS"), src.indexOf("const daemonPost"));
  const gate = new Function("OWNER_NOTICE", "NETWORK_ADDRESS", "PERSON_SEAT", `${def}; return relayedAnswer;`)(OWNER_NOTICE, ADDRESS, PERSON_SEAT);
  const w = world(t);
  w.state.gate = gate;
  await settled(w);
  w.state.rows[w.state.asks[0].requestId] = { state: "done", summary: "Answered: Which opening day?", closureReason: "no-follow-on", resolution: "Saturday", tsUpdated: "2026-12-23T04:09:00.000Z" };
  w.at(T0 + MIRROR_SETTLE_MS + 120_000);
  assert.deepEqual((await w.pass()).relayed, [A], "the answer came back through the gate");
  assert.ok(w.state.posts[0].b.expect, "with its expect");
});

test("a card stored with a blank summary (listed under its body's first line): its unchanged question's answer comes back", async (t) => {
  const w = world(t, { items: [B] });
  w.state.rows[B].summary = "";   // Core stores "" for an ask filed with none; the list shows "Publish the menu?" for it
  w.state.summaries[B] = "Publish the menu?";
  await settled(w);
  w.state.rows[w.state.asks[0].requestId] = { state: "done", summary: "Answered: Publish the menu?", closureReason: "no-follow-on", resolution: "Yes", tsUpdated: "2026-12-23T04:09:00.000Z" };
  w.at(T0 + MIRROR_SETTLE_MS + 120_000);
  assert.deepEqual((await w.pass()).relayed, [B], "not withheld as if it had changed");
  assert.equal(w.state.posts[0].b.expect.summary, "", "Core is told the summary it stores");
});

test("a question that changes after its third copy still goes again: a changed question keeps its budget, and the new copy takes a new id", async (t) => {
  const w = world(t, { items: [B] }); await settled(w);
  // Two copies the network failed: each is sent again, as a new attempt, after the retry wait.
  let at = T0 + MIRROR_SETTLE_MS;
  for (let i = 1; i <= 2; i++) {
    w.state.rows[w.state.asks.at(-1).requestId] = { state: "failed" };
    at += 120_000; w.at(at); await w.pass();   // the failure is seen
    at += MIRROR_RETRY_MS; w.at(at); await w.pass();   // and the card goes again after the retry wait
  }
  assert.equal(w.state.asks.length, 3, "the third copy is out");
  assert.equal(w.state.asks[2].requestId, mirrorIdOf(B, 3));
  w.state.summaries[B] = "Publish the drinks list?"; w.state.rows[B].summary = "Publish the drinks list?";
  w.state.rows[w.state.asks[2].requestId] = { state: "done", summary: "Answered: Publish the menu?", closureReason: "no-follow-on", resolution: "Yes", tsUpdated: "2026-12-23T05:09:00.000Z" };
  at += 120_000; w.at(at); await w.pass();
  assert.deepEqual(w.state.posts, [], "the menu's 'Yes' isn't applied");
  assert.equal(w.state.asks.length, 4, "the changed question goes again");
  assert.equal(w.state.asks[3].requestId, mirrorIdOf(B, 4), "as a new copy with a new id");
  assert.equal(w.state.asks[3].summary, "Publish the drinks list?");
});

test("a new copy starts its own relay tries: an old copy's refusals never end the new copy's answer", async (t) => {
  const w = world(t, { items: [B] }); await settled(w);
  // The first copy's answer is refused twice (Core refuses the relay: two of its three tries).
  w.state.rows[w.state.asks[0].requestId] = { state: "done", summary: "Answered: Publish the menu?", closureReason: "no-follow-on", resolution: "Yes", tsUpdated: "2026-12-23T04:09:00.000Z" };
  w.state.relay = { status: 409, body: { error: "relayed_answer_refused" } };
  w.at(T0 + MIRROR_SETTLE_MS + 120_000); await w.pass(); await w.pass();
  // Then the question changes: a new copy.
  w.state.relay = null;
  w.state.summaries[B] = "Publish the drinks list?"; w.state.rows[B].summary = "Publish the drinks list?";
  w.at(T0 + MIRROR_SETTLE_MS + 240_000); await w.pass(); await w.pass();
  assert.equal(w.state.asks.length, 2, "the new question went");
  // Its answer meets one refusal, then goes through: it wasn't given up after that one.
  w.state.rows[w.state.asks[1].requestId] = { state: "done", summary: "Answered: Publish the drinks list?", closureReason: "no-follow-on", resolution: "No", tsUpdated: "2026-12-23T04:19:00.000Z" };
  w.state.relay = { status: 409, body: { error: "relayed_answer_refused" } };
  w.at(T0 + MIRROR_SETTLE_MS + 360_000); await w.pass();
  w.state.relay = null;
  w.at(T0 + MIRROR_SETTLE_MS + 480_000);
  assert.deepEqual((await w.pass()).relayed, [B], "the new copy's answer came back");
});
