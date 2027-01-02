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
import { mirrorPass, mirrorIdOf, mirrorBody, relayOf, questionsOf, answerOfRow, committedVs, noteMirroredFrom, MIRROR_SETTLE_MS, MIRROR_RETRY_MS, RELAY_MAX_TRIES, CLOSE_GIVE_UP_MS, askCopies } from "../server/places/needs-notify.mjs";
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
  `${HOST_SRC.slice(HOST_SRC.indexOf("const NET_REQUEST_FIELDS"), HOST_SRC.indexOf("const daemonPost"))}; return { networkRequest, relayedAnswer, askOwnPersonWrite, answeredElsewhereWrite };`)(OWNER_NOTICE, ADDRESS, PERSON_SEAT);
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
    // This harness is an older Core, the seat way's: it reads no askPerson with mirrorOf and wants a peer (askCore below is the newer one).
    if (p === `/api/network/bindings/${BINDING}/requests` && b?.mirrorOf) return { status: 400, body: { error: "invalid_peer", message: "Name the peer to send to." } };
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

// The "ask" way (Core's askPerson with mirrorOf): this branch's tests.
// A newer Core (askPerson with mirrorOf), or with old: true the older one: this branch's harness.
function askCore(t, { old = false, items = [A] } = {}) {
  _resetMirrorSaid();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "needs-mirror-ask-"));
  t.after(() => { _closeStores(); fs.rmSync(dir, { recursive: true, force: true }); });
  const lines = /** @type {string[]} */ ([]), was = console.error; console.error = (...a) => { lines.push(a.join(" ")); }; t.after(() => { console.error = was; });
  const cfg = { dataDir: dir, workspace: "Rosa's machine" };
  const NET = "netexample0000000000000000c3", HUB = "lead-agent@my-rig@host-abcd1234", BINDING = "netb-0000example0000000c";
  const card = (id, qs, summary) => ({ qitemId: id, state: "pending", destinationSession: "owner@external", sourceSession: "advisor-lead@kernel", summary, ...(qs ? { humanQuestions: qs } : {}), body: "the conversation around it" });
  const s = { items: [...items], rows: /** @type {Record<string, any>} */ ({ [A]: card(A, Q, "Which opening day?"), [B]: card(B, null, "Publish the menu?"), [C]: card(C, Q2, "Day and publish?") }),
    writes: /** @type {any[]} */ ([]), refused: /** @type {any[]} */ ([]), mirrorOf: /** @type {Record<string, string>} */ ({}), takenSays: /** @type {((card: string, req: string) => string) | null} */ (null),
    elsewhere: /** @type {any[]} */ ([]), elsewhereStatus: /** @type {any[]} */ ([]), askRefusal: /** @type {any} */ (null), unread: "",
    /** The team's network join: "joined" (the default), "none" (not joined yet: no binding), "waiting" (joined, no network ids yet), "ended". */
    join: "joined", lastError: "" };
  const team = { rig: { id: "01T", name: NET, displayName: "Example team" }, lead: null, seats: [{ session: HUB, whose: { role: "yours" }, label: "Lead" }],
    hostedMembers: [{ session: SEAT, whose: { role: "yours" }, label: "Rosa", roster: `network-${NET}` }] };
  const get = async (/** @type {string} */ p) => {
    const u = new URL(p, "http://d");
    if (u.pathname === "/api/attention" && !u.searchParams.get("view")) return { status: 200, body: { items: [], perspective: { actingAs: { person: "owner@external" } } } };
    if (u.pathname === "/api/attention") return { status: 200, body: { items: s.items.map((id) => ({ kind: "action", id: `queue:${id}`, asker: "advisor-lead@kernel", summary: s.rows[id].summary })) } };
    if (u.pathname === "/api/network/bindings") return { status: 200, body: { bindings: s.join === "none" ? [] : s.join === "waiting" ? [{ id: s.listed ?? BINDING, nodeId: "n1", localSession: BOUND, hubSeat: HUB, state: "active", ...(s.lastError ? { lastError: s.lastError } : {}) }]
      : [{ id: s.listed ?? BINDING, nodeId: "n1", localSession: BOUND, hubSeat: HUB, connectionId: "con_lead", networkId: NET, state: s.join === "ended" ? "revoked" : "active" },
        ...(s.more ?? []).map((id) => ({ id, nodeId: "n1", localSession: BOUND, hubSeat: HUB, connectionId: "con_lead", networkId: NET, state: "active" }))] } };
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
      if (old && !b.peer) return { status: 400, body: { error: "invalid_peer", message: "Name the peer as rig network peers lists it." } };
      if (b.askPerson && s.askRefusal) { const r = s.askRefusal; s.askRefusal = r.again ? r : null; return r; }
      if (b.askPerson) {
        const c = s.rows[b.mirrorOf];
        if (!c) return { status: 404, body: { error: "mirror_not_found", message: `${b.mirrorOf} isn't here.` } };
        // Failed (or refused) earlier copies no longer block; a live one does, and is named.
        const live = Object.entries(s.mirrorOf).find(([req, of]) => of === b.mirrorOf && req !== b.requestId && s.rows[req]?.state !== "failed");
        if (live) return { status: 409, body: { error: "mirror_taken", message: (s.takenSays ?? takenMessage)(b.mirrorOf, live[0]) } };
        s.mirrorOf[b.requestId] = b.mirrorOf;
        s.rows[b.requestId] ??= { qitemId: b.requestId, state: "blocked", summary: `To your person via network hub: ${c.summary}`, ...(c.humanQuestions ? { humanQuestions: c.humanQuestions } : {}),
          tags: ["network-direction:outbound", "network-peer:your person"] };
        return { status: 201, body: { state: "sent", localQitemId: b.requestId, askPerson: true } };
      }
      s.rows[b.requestId] ??= { qitemId: b.requestId, state: "blocked", summary: `To ${b.peer} via network hub: ${b.summary}`, tags: ["network-direction:outbound", `network-peer:${b.peer}`] };
      return { status: 201, body: { state: "sent", localQitemId: b.requestId } };
    }
    const ae = /^\/api\/network\/bindings\/([^/]+)\/requests\/([^/]+)\/answered-elsewhere$/.exec(p);
    if (ae) {
      const req = decodeURIComponent(ae[2]); s.elsewhere.push(req);
      // Core looks the request up on the binding named (WHERE local_qitem_id = ? AND binding_id = ?): not its owner, not found there.
      if (s.owner && decodeURIComponent(ae[1]) !== s.owner) return { status: 404, body: { error: "request_not_found" } };
      if (old) return { status: 404, body: null };
      if (s.elsewhereStatus.length) return s.elsewhereStatus.shift();
      // As Core decides it: by the card's own row, never by whether Needs you lists it.
      if (["pending", "in-progress", "blocked"].includes(s.rows[s.mirrorOf[req]]?.state)) return { status: 409, body: { error: "mirror_still_open" } };
      Object.assign(s.rows[req], { state: "done", closureReason: "canceled" });
      return { status: 200, body: { outcome: "answered-here", already: s.elsewhere.filter((x) => x === req).length > 1 } };
    }
    const ra = /^\/api\/queue\/([^/]+)\/relayed-answer$/.exec(p);
    if (ra) {
      // Core's own channel: the route refuses it on a Core that has askPerson. An older Core takes it (the "seat" way).
      if (b.channel === "network" && !old) return { status: 400, body: { error: "network_channel_reserved" } };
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
  /** The person answers the network copy. A new Core records the answer on the card itself (one relay per question, with its own network
   *  field), then closes the copy; placed: false is a card it couldn't record it on (the card stays open). An older Core only closes its
   *  row with the person's words, as it closes it from the hub (network-requests.ts): its summary says how the hub item ended, and Core's
   *  own sender closes it. */
  const answer = (req, { by = "owner@external", name = "Rosa Owner", placed = true, resolution = "Answered on the network.", closureReason = "no-follow-on" } = {}) => {
    const id = s.mirrorOf[req], c = id ? s.rows[id] : null;
    if (!old && c && placed && closureReason === "no-follow-on") {
      const qs = Array.isArray(c.humanQuestions) ? c.humanQuestions : [];
      c.relayedAnswers = { relays: (qs.length ? qs : [{ id: null, options: [{ id: undefined, label: resolution }] }]).map((q) => ({ kind: "relayed-answer", by, recordedBy: BOUND, channel: "network",
        questionId: q.id, ...(q.options[0].id ? { optionId: q.options[0].id } : {}), text: q.options[0].label, network: { hubQitemId: "qitem-netout-0123456789abcdef", answeredByName: name } })) };
      Object.assign(c, { state: "done", closureReason: "relayed-answer" }); s.items = s.items.filter((x) => x !== id);
    }
    const how = closureReason === "canceled" ? "Canceled" : closureReason === "denied" ? "Refused" : "Answered";
    Object.assign(s.rows[req], { state: "done", closureReason, resolution, summary: `${how}: ${s.rows[req].summary ?? ""}`, closingTransition: { actorSession: "daemon@kernel" }, tsUpdated: "2026-12-23T04:09:00.000Z" });
  };
  const settle = async () => { await pass(); now = T0 + MIRROR_SETTLE_MS; await pass(); };
  return { cfg, s, pass, settle, asks, relays, answer, lines, at: (/** @type {number} */ x) => { now = x; }, later: (/** @type {number} */ n = 1) => { now += n * 120_000; }, now: () => now };
}

const EARLIER = "qitem-20261223040300-ffffffffffffffff";
const takenMessage = (card, req) => `${card} is already copied to the network by request ${req}. Retry that request with its own id; nothing was recorded.`;
async function historyStarvation(t, { unreadable = false } = {}) {
  _resetNeedsCache(); t.after(() => { _resetAgents(); _resetNeedsCache(); });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "needs-mirror-hist-")); t.after(() => { _closeStores(); fs.rmSync(dir, { recursive: true, force: true }); });
  const cfg = { dataDir: dir, daemon: "http://f-hist", daemonId: "daemon-hist-01", roots: { work: dir } };
  const id = (i) => `qitem-20261223${String(60000 + i).padStart(6, "0")}-${(i + 1).toString(16).padStart(16, "0")}`;
  const openIds = Array.from({ length: 20 }, (_, i) => id(i)), done = id(20), cards = {};
  // The store lists open cards first (the mirror keeps them ahead of settled ones): the answered card comes last.
  for (const c of openIds) cards[c] = { person: "owner", seen: "2026-12-23T04:00:00Z", sent: { how: "ask", req: mirrorIdOf(c, 1), at: "2026-12-23T04:01:00Z" } };
  cards[done] = { person: "owner", seen: "2026-12-22T04:00:00Z", sent: { how: "ask", req: mirrorIdOf(done, 1), at: "2026-12-22T04:01:00Z" } };
  await storeFor(cfg).update("mirror", (d) => ({ data: { ...d, cards }, result: null }));
  const AT2 = "2026-12-23T05:00:00.000Z";
  const relay = { kind: "relayed-answer", by: "sam@external", at: AT2, recordedBy: BOUND, questionId: "day", channel: "network", text: "Saturday", optionId: "sat",
    network: { hubQitemId: "qitem-netout-0123456789abcdef", answeredByName: "Sam Lee" }, qitemId: "qitem-human-answer-25f22375f25fda17ac3b" };
  const rows = Object.fromEntries(openIds.map((c) => [c, { qitemId: c, state: "pending", destinationSession: "owner@external", sourceSession: "advisor-lead@kernel", humanIntent: "decision", summary: "Q?", humanQuestions: Q, tags: [], tsCreated: AT2, tsUpdated: AT2 }]));
  rows[done] = { qitemId: done, sourceSession: "advisor-lead@kernel", destinationSession: "owner@external", humanIntent: "decision", state: "done", closureReason: "relayed-answer", summary: "Which opening day?", body: "x",
    humanQuestions: Q, humanAnswers: null, relayedAnswers: { relays: [relay], corrections: [], returnId: relay.qitemId }, resolution: "RELAYED answer", tags: [], tsCreated: AT2, tsUpdated: AT2, answers: [relay] };
  const PEOPLE = [{ entityId: "owner", displayName: "Rosa Owner" }, { entityId: "sam", displayName: "Sam Lee" }];
  const daemon = async (/** @type {string} */ p) => { const u = new URL(p, "http://d");
    if (u.pathname === "/api/rigs") return { status: 200, body: [] };
    if (u.pathname === "/api/team-operations/capabilities") return { status: 200, body: { capabilities: { "needs-me.read": "supported" } } };
    if (u.pathname === "/api/attention") return { status: 200, body: { scope: "instance", items: [], sources: [{ source: "queue", state: "available" }] } };
    if (u.pathname === "/api/gateway/connections") return { status: 200, body: { humans: PEOPLE } };
    if (u.pathname === "/api/queue/list") return { status: 200, body: [] };
    const m = /^\/api\/queue\/([^/]+)$/.exec(u.pathname), r = m ? rows[decodeURIComponent(m[1])] : null;
    if (/\/transitions$/.test(u.pathname)) return { status: 200, body: [] };
    return r ? { status: 200, body: r } : { status: 404, body: null }; };
  /** @type {any} */ (daemon).get = daemon; /** @type {any} */ (daemon).post = async () => ({ status: 500, body: null });
  const visit = async () => { const r = { code: 0, body: /** @type {any} */ (null) };
    await needsPlace({ method: "GET", url: "http://x/api/places/needs/items?layer=decided", headers: {} }, {}, { path: "items", viewer: { entityId: "sam", people: PEOPLE.map((p) => ({ id: p.entityId, name: p.displayName })) }, daemon, cfg,
      json: (/** @type {any} */ _r, /** @type {number} */ c, /** @type {any} */ b) => { r.code = c; r.body = b; return true; }, readBody: async () => "{}" });
    return (r.body?.items ?? []).map((/** @type {any} */ i) => i.id); };
  if (unreadable) for (const c of openIds) delete rows[c];   // the twenty can't be read at all
  return { visit, done };
}


test("askPerson: the copy names its card and nothing else, whatever the card holds (Core builds its words); two questions go too", async (t) => {
  const w = askCore(t, { items: [A, B, C] }); await w.settle();
  assert.deepEqual(w.s.refused, [], "every write crossed the gate");
  assert.deepEqual(w.asks().map((x) => x.b), [A, B, C].map((id) => ({ askPerson: true, requestId: mirrorIdOf(id, 1), mirrorOf: id })), "no peer, no summary, body or questions");
  assert.deepEqual([A, B, C].map((id) => rec(w, id).sent.how), ["ask", "ask", "ask"]);
  assert.doesNotMatch(JSON.stringify(w.asks()), /conversation around it|Which opening day/);
  assert.ok(askCopies(w.cfg).includes(A), "History finds the card from this Studio's own record");
  w.later(); await w.pass(); assert.equal(w.asks().length, 3, "never a second copy");
});

test("askPerson: answered on the network, Core records it on the card itself; Studio posts no relay and closes nothing there", async (t) => {
  const w = askCore(t, { items: [A, C] }); await w.settle();
  w.answer(mirrorIdOf(C, 1), { by: "sam@external", name: "Sam Lee" }); w.later();
  const r = await w.pass();
  assert.deepEqual(r.network, [C]); assert.deepEqual(r.relayed, []);
  assert.deepEqual(w.relays(), [], "no relay posted"); assert.deepEqual(w.s.elsewhere, [], "nor a close: Core closed the copy");
  assert.deepEqual(rec(w, C).done, { at: new Date(w.now()).toISOString(), network: true, closed: "no-follow-on" });
  w.later(); await w.pass(); w.later(); await w.pass();
  assert.deepEqual(w.relays(), []); assert.deepEqual(w.s.elsewhere, []); assert.deepEqual(w.s.refused, []);
});

test("askPerson: a network answer Core couldn't record on the card leaves it open here, said once, never relayed; a stale list isn't that", async (t) => {
  const w = askCore(t); await w.settle();
  w.answer(mirrorIdOf(A, 1), { placed: false }); w.later();
  await w.pass();
  assert.deepEqual(w.relays(), []); assert.equal(rec(w, A).done.unplaced, true); assert.equal(rec(w, A).done.network, true);
  assert.equal(w.lines.filter((l) => /couldn't record that answer on it/.test(l)).length, 1);
  w.later(); await w.pass(); w.s.items = []; w.s.rows[A].state = "done"; w.later(); await w.pass();
  assert.equal(w.lines.filter((l) => /couldn't record that answer on it/.test(l)).length, 1, "said once");
  assert.deepEqual(w.s.elsewhere, [], "a copy Core already closed isn't closed again");
  // The pass's list read from before Core recorded the answer: the card itself, read again, is closed: settled, not "couldn't".
  const v = askCore(t); await v.settle();
  v.answer(mirrorIdOf(A, 1)); v.s.items = [A]; v.later();
  assert.deepEqual((await v.pass()).network, [A]); assert.equal(rec(v, A).done.unplaced, undefined);
  assert.equal(v.lines.some((l) => /couldn't record/.test(l)), false);
  // Its card unread: next pass. A copy withdrawn on the network (canceled) leaves the card here, without a word.
  const u = askCore(t); await u.settle(); u.answer(mirrorIdOf(A, 1), { placed: false }); u.s.unread = A; u.later(); await u.pass();
  assert.equal(rec(u, A).done, undefined);
  const x = askCore(t); await x.settle(); x.answer(mirrorIdOf(A, 1), { closureReason: "canceled" }); x.later(); await x.pass();
  assert.deepEqual([rec(x, A).done.closed, rec(x, A).done.unplaced], ["canceled", undefined]); assert.equal(x.lines.some((l) => /couldn't record/.test(l)), false);
});

test("a copy whose request now lives on another binding is closed there: not found on the recorded one, the others are tried", async (t) => {
  // The receipt was carried to a successor binding (Core's reconcile): the recorded one answers request_not_found, the preferred finds it.
  const w = askCore(t); await w.settle();
  w.s.listed = "netb-0000example0000000d"; w.s.owner = "netb-0000example0000000d";
  w.s.items = []; w.s.rows[A].state = "done"; w.later(); await w.pass();
  assert.equal(rec(w, A).done?.closed, "answered-here", "closed, not refused");
  assert.deepEqual(w.s.writes.filter((x) => /answered-elsewhere$/.test(x.p)).map((x) => x.p.split("/")[4]), ["netb-0000example0000000c", "netb-0000example0000000d"]);
  // A copy with no binding recorded (filed uncertain, or adopted), the preferred one not its owner: every listed binding is tried.
  const v = askCore(t); await v.settle();
  await storeFor(v.cfg).update("mirror", (d) => { const { binding: _b, ...sent } = d.cards[A].sent; return { data: { ...d, cards: { ...d.cards, [A]: { ...d.cards[A], sent } } }, result: null }; });
  assert.equal(rec(v, A).sent.binding, undefined, "kept with no binding, as a copy filed before bindings were recorded");
  v.s.more = ["netb-0000example0000000e"]; v.s.owner = "netb-0000example0000000e";
  v.s.items = []; v.s.rows[A].state = "done"; v.later(); await v.pass();
  assert.equal(rec(v, A).done?.closed, "answered-here");
  // Found on none of them: refused, as before.
  const u = askCore(t); await u.settle(); u.s.owner = "netb-0000example0000000f";
  u.s.items = []; u.s.rows[A].state = "done"; u.later(); await u.pass();
  assert.equal(rec(u, A).done?.closed, "refused");
});

test("a copy is closed through the binding that filed it, though the preferred binding changed since", async (t) => {
  const w = askCore(t); await w.settle();
  assert.equal(rec(w, A).sent.binding, "netb-0000example0000000c", "the filing binding is recorded");
  w.s.listed = "netb-0000example0000000d";   // another binding is preferred now
  w.s.items = []; w.s.rows[A].state = "done"; w.later(); await w.pass();
  assert.equal(w.s.writes.at(-1).p, `/api/network/bindings/netb-0000example0000000c/requests/${mirrorIdOf(A, 1)}/answered-elsewhere`);
  assert.equal(rec(w, A).done?.closed, "answered-here");
});

test("a card gone from Needs you's list but still open in Core isn't closed on the network: Core says it's still open, and it's asked again", async (t) => {
  const w = askCore(t); await w.settle();
  w.s.items = []; w.later(); await w.pass();   // off the list, its row still pending
  assert.equal(rec(w, A).done, undefined, "not done: the card is still open");
  assert.equal(rec(w, A).stillOpen, 1);
  w.s.rows[A].state = "done"; w.later(); await w.pass();
  assert.equal(rec(w, A).done?.closed, "answered-here", "closed once the card is");
});

test("the network copy still open there, or its close unconfirmed: nothing is marked done, and it's asked again", async (t) => {
  const w = askCore(t); await w.settle(); w.s.items = []; w.s.rows[A].state = "done";
  w.s.elsewhereStatus = [{ status: 200, body: { outcome: "network-open" } }, { status: 200, body: { outcome: "network-unconfirmed" } }];
  w.later(); await w.pass();
  assert.equal(rec(w, A).done, undefined, "network-open isn't closed");
  assert.equal(rec(w, A).closeTries, undefined, "and it's no close failure: no give-up window");
  w.later(); await w.pass();
  assert.equal(rec(w, A).done, undefined, "unconfirmed isn't closed either");
  assert.equal(rec(w, A).closeTries, 1, "it counts as a try the hub didn't answer");
  w.later(); await w.pass();
  assert.equal(rec(w, A).done?.closed, "answered-here");
});

test("answered here: the network copy is closed once, from Core's record, with an empty body; the hub out of reach is tried a few times", async (t) => {
  const w = askCore(t); await w.settle();
  w.s.items = []; w.s.rows[A].state = "done"; w.later();
  assert.deepEqual((await w.pass()).closed, [A]);
  assert.deepEqual(w.s.elsewhere, [mirrorIdOf(A, 1)]);
  assert.deepEqual(w.s.writes.at(-1), { p: `/api/network/bindings/netb-0000example0000000c/requests/${mirrorIdOf(A, 1)}/answered-elsewhere`, b: {} }, "an empty body");
  assert.deepEqual(rec(w, A).done, { at: new Date(w.now()).toISOString(), here: true, closed: "answered-here" });
  w.later(); await w.pass(); w.later(); await w.pass();
  assert.equal(w.s.elsewhere.length, 1, "never again");
  // The hub out of reach: RELAY_MAX_TRIES passes in a row, then every MIRROR_RETRY_MS (not given up after a few minutes, or a copy
  // stays open on the network for good); when the hub answers again, the copy closes.
  const u = askCore(t); await u.settle(); u.s.items = []; u.s.rows[A].state = "done";
  u.s.elsewhereStatus = Array.from({ length: RELAY_MAX_TRIES + 1 }, () => ({ status: 503, body: { error: "hub_unavailable" } }));
  for (let i = 0; i < 6; i++) { u.later(); await u.pass(); }
  assert.equal(u.s.elsewhere.length, RELAY_MAX_TRIES, "three quick tries, then it waits");
  assert.equal(rec(u, A).done, undefined, "not given up"); assert.ok(rec(u, A).closeAfter);
  u.at(Date.parse(rec(u, A).closeAfter) + 1); await u.pass();
  assert.equal(u.s.elsewhere.length, RELAY_MAX_TRIES + 1, "tried again after the wait"); assert.equal(rec(u, A).done, undefined);
  u.at(Date.parse(rec(u, A).closeAfter) + 1); await u.pass();
  assert.deepEqual([u.s.elsewhere.length, rec(u, A).done?.closed], [RELAY_MAX_TRIES + 2, "answered-here"], "the hub back: closed");
  // Out of reach for a whole CLOSE_GIVE_UP_MS: then given up, and said.
  const g = askCore(t); await g.settle(); g.s.items = []; g.s.rows[A].state = "done";
  g.s.elsewhereStatus = Array.from({ length: 200 }, () => ({ status: 503, body: { error: "hub_unavailable" } }));
  const start = g.now(); g.later(); await g.pass();
  while (!rec(g, A).done && g.now() - start < CLOSE_GIVE_UP_MS + 2 * MIRROR_RETRY_MS) { g.at(Math.max(g.now() + 120_000, Date.parse(rec(g, A).closeAfter ?? 0) + 1)); await g.pass(); }
  assert.equal(rec(g, A).done?.closed, "gave up"); assert.ok(g.now() - start >= CLOSE_GIVE_UP_MS, "only after a day");
  assert.ok(g.lines.some((l) => /couldn't be closed in the network's Needs you .*given up/.test(l)));
  // Any other refusal: recorded, never asked again.
  const x = askCore(t); await x.settle(); x.s.items = []; x.s.rows[A].state = "done"; x.s.elsewhereStatus = [{ status: 409, body: { error: "not_a_mirrored_ask" } }];
  x.later(); await x.pass(); x.later(); await x.pass();
  assert.equal(x.s.elsewhere.length, 1); assert.deepEqual([rec(x, A).done.closed, rec(x, A).done.code], ["refused", "not_a_mirrored_ask"]);
});

test("a card open again whose copy failed is filed anew with a fresh close window: the old close tries aren't carried to the new copy", async (t) => {
  const w = askCore(t); await w.settle();
  // A close the hub didn't answer: counted, with its window's start.
  w.s.items = []; w.s.rows[A].state = "done"; w.s.elsewhereStatus = [{ status: 503, body: { error: "hub_unavailable" } }];
  w.later(); await w.pass();
  assert.equal(rec(w, A).closeTries, 1); assert.ok(rec(w, A).closeSince);
  // Open again here, and the network couldn't keep its copy: it's filed again later, as a new attempt, with no close tries of its own.
  w.s.items = [A]; w.s.rows[A].state = "pending"; w.s.rows[rec(w, A).sent.req] = { ...w.s.rows[rec(w, A).sent.req], state: "failed" };
  w.later(); await w.pass();
  assert.equal(rec(w, A).sent, null, "filed again later");
  assert.deepEqual([rec(w, A).closeTries, rec(w, A).closeSince], [undefined, undefined], "the new copy starts its own close window");
});

test("still open in Core (mirror_still_open) isn't a failure: never given up, asked every pass a few times, then every MIRROR_RETRY_MS", async (t) => {
  const w = askCore(t); await w.settle(); w.s.items = []; w.s.rows[A].state = "done";
  w.s.elsewhereStatus = Array.from({ length: 20 }, () => ({ status: 409, body: { error: "mirror_still_open" } }));
  for (let i = 0; i < 8; i++) { w.later(); await w.pass(); }
  assert.equal(w.s.elsewhere.length, RELAY_MAX_TRIES, "a few passes in a row, then it waits");
  assert.equal(rec(w, A).done, undefined, "never given up"); assert.equal(rec(w, A).closeTries, undefined, "nor counted as a try");
  w.later(MIRROR_RETRY_MS / 120_000); await w.pass();
  assert.equal(w.s.elsewhere.length, RELAY_MAX_TRIES + 1, "asked again after MIRROR_RETRY_MS");
  w.later(); await w.pass(); assert.equal(w.s.elsewhere.length, RELAY_MAX_TRIES + 1, "and then waits again");
  w.s.elsewhereStatus = []; w.later(MIRROR_RETRY_MS / 120_000);
  assert.deepEqual((await w.pass()).closed, [A], "closed once the card closes in Core");
  assert.equal(w.lines.some((l) => /given up/.test(l)), false);
});

test("mirror_taken: the card follows the live copy Core names, and closing the card here closes THAT copy", async (t) => {
  const w = askCore(t); w.s.mirrorOf[EARLIER] = A; w.s.rows[EARLIER] = { qitemId: EARLIER, state: "blocked", tags: ["network-peer:your person"] };
  await w.settle();
  assert.deepEqual(w.asks().map((x) => x.b), [{ askPerson: true, requestId: mirrorIdOf(A, 1), mirrorOf: A }], "asked once, never again without naming the card");
  assert.deepEqual([rec(w, A).sent.req, rec(w, A).sent.adopted], [EARLIER, true]);
  assert.ok(rec(w, A).reqs.includes(EARLIER));
  assert.equal(workBookkeeping({ qitemId: EARLIER, sourceSession: BOUND, destinationSession: BOUND, tags: ["network-direction:outbound", "network-peer:your person"] }), "relay", "on Work it's the mirror's");
  w.s.items = []; w.s.rows[A].state = "done"; w.later(); assert.deepEqual((await w.pass()).closed, [A]);
  assert.deepEqual(w.s.elsewhere, [EARLIER], "the copy on the network is the one closed");
  // An earlier copy that failed doesn't block (Core): the new one goes under its own id.
  const v = askCore(t); v.s.mirrorOf[EARLIER] = A; v.s.rows[EARLIER] = { qitemId: EARLIER, state: "failed" }; await v.settle();
  assert.equal(rec(v, A).sent.req, mirrorIdOf(A, 1));
  // A message that names no request (or only the card itself): kept here, said, never asked again.
  const u = askCore(t, { items: [A, B] }); u.s.mirrorOf[EARLIER] = A; u.s.rows[EARLIER] = { qitemId: EARLIER, state: "blocked" };
  u.s.takenSays = (card) => `${card} is already copied to the network.`;
  await u.settle(); u.later(); await u.pass();
  assert.equal(u.asks().filter((x) => x.b.mirrorOf === A).length, 1); assert.equal(rec(u, A).done.kept, "mirror_taken"); assert.equal(rec(u, B).sent.req, mirrorIdOf(B, 1));
  assert.ok(u.lines.some((l) => /stays in this computer's Needs you only: Core refused it \(409 mirror_taken\)/.test(l)));
});

test("a card Core won't copy (not an ordinary ask to a person, or words that differ) stays here, said once; never re-sent", async (t) => {
  const w = askCore(t, { items: [A, B] }); w.s.askRefusal = { status: 409, body: { error: "mirror_not_person_ask", message: "a permission request, not an ordinary ask to a person" }, again: true };
  await w.settle(); w.later(); await w.pass(); w.later(); await w.pass();
  assert.equal(w.asks().length, 2, "each card asked once"); assert.deepEqual([rec(w, A).done.kept, rec(w, B).done.kept], ["mirror_not_person_ask", "mirror_not_person_ask"]);
  assert.equal(w.lines.filter((l) => /mirror_not_person_ask/.test(l)).length, 1, "said once");
  const v = askCore(t); v.s.askRefusal = { status: 400, body: { error: "mirror_words_differ", message: "the summary given differs" } };
  await v.settle(); v.later(); await v.pass();
  assert.equal(v.asks().length, 1); assert.equal(rec(v, A).done.kept, "mirror_words_differ");
  const x = askCore(t); x.s.askRefusal = { status: 409, body: { error: "mirror_not_person_ask", message: "isn't an ask to a person" } };
  await x.settle(); x.later(); await x.pass();
  assert.equal(x.asks().length, 1, "never again"); assert.deepEqual(rec(x, A).done.kept, "mirror_not_person_ask");
});

test("an older Core: the box's questions go the old way, unchanged (its relay too); several questions stay here; said once; nothing closed there", async (t) => {
  const w = askCore(t, { old: true, items: [A, B, C] }); await w.settle();
  assert.deepEqual(w.s.refused, []);
  const old = w.asks().filter((x) => !x.b.askPerson).map((x) => x.b);
  assert.deepEqual(old.map((x) => x.peer), [SEAT, SEAT], "A and B to the owner's person seat; C stays here");
  assert.equal(old[0].body, "Advisor asks:\n\nWhich opening day?\n1. Friday\n2. Saturday\n3. Sunday\nAnswer with one of these, or in your own words.\n\nYou can also answer it in Needs you on Rosa's machine.");
  assert.deepEqual(old.map((x) => x.requestId), [mirrorIdOf(A, 1), mirrorIdOf(B, 1)], "the same ids the ask would have had");
  assert.deepEqual([rec(w, A).sent.how, rec(w, B).sent.how, rec(w, C).done.kept], ["seat", "seat", "several questions"]);
  assert.equal(w.lines.filter((l) => /can't ask the person there with buttons/.test(l)).length, 1, "said once");
  w.answer(mirrorIdOf(A, 1), { resolution: "2" }); w.later(); await w.pass();
  // With what the pass saw of the card (expect), for Core's own subject check at the write.
  assert.deepEqual(w.relays().map((x) => x.b), [{ attributedTo: "owner@external", channel: "network-request", text: "Saturday", questionId: "day", optionId: "sat", answeredAt: "2026-12-23T04:09:00.000Z", actor: BOUND,
    expect: { summary: "Which opening day?", humanQuestions: Q } }],
    "today's relay from the words, as the owner's, with no network field of Core's");
  w.s.items = [C]; w.s.rows[B].state = "done"; w.later(); await w.pass();
  assert.deepEqual(w.s.elsewhere, [], "a copy sent the old way is never closed from here");
  assert.equal(rec(w, B).done.here, true);
  // The same with a new Core whose hub can't: ask_person_unsupported.
  const v = askCore(t); v.s.askRefusal = { status: 409, body: { error: "ask_person_unsupported", message: "This network's hub doesn't take a question to your person" }, again: true };
  await v.settle(); assert.deepEqual(v.asks().map((x) => x.b.peer ?? "ask"), ["ask", SEAT]);
  v.s.items.push(B); v.later(); await v.pass(); v.later(MIRROR_SETTLE_MS / 60_000); await v.pass();
  assert.deepEqual(v.asks().map((x) => x.b.peer ?? "ask"), ["ask", SEAT, "ask", SEAT], "each new card tries the ask first (Core may have been upgraded)");
  assert.equal(v.lines.filter((l) => /can't ask the person there with buttons/.test(l)).length, 1, "said once a process, not once a pass");
  // Its answer still lands: the old way's relay names its own channel, never "network" (a new Core keeps that word for itself).
  v.answer(mirrorIdOf(A, 1), { resolution: "2" }); v.later(); await v.pass();
  assert.deepEqual(v.relays().map((x) => [x.b.channel, x.b.optionId]), [["network-request", "sat"]]);
  assert.equal(rec(v, A).done?.relayed, true, "recorded on the card, not refused as network_channel_reserved");
});

test("the write gate admits the ask and the close by their exact shapes, nothing looser", () => {
  const { askOwnPersonWrite: ask, answeredElsewhereWrite: closeIt, networkRequest } = gate;
  const P = "/api/network/bindings/netb-1/requests", ok = { askPerson: true, requestId: "qitem-20261223040400-0123456789abcdef", mirrorOf: A };
  assert.equal(ask(P, ok), true);
  for (const bad of [{ ...ok, body: "Advisor asks:\n\nDay?" }, { ...ok, summary: "Day?" }, { ...ok, humanQuestions: Q }, (({ mirrorOf, ...x }) => x)(ok),
    { ...ok, extra: 1 }, { ...ok, peer: SEAT }, { ...ok, askPerson: "true" }, { ...ok, askPerson: false }, { ...ok, requestId: "qitem-x" }, { ...ok, mirrorOf: "../x" }, { ...ok, mirrorOf: 7 },
    { ...ok, body: "Advisor asks:", summary: "Day?", humanQuestions: Q }, [], null])
    assert.equal(ask(P, bad), false, JSON.stringify(bad)?.slice(0, 120));
  assert.equal(ask("/api/network/bindings/netb-1/requests/x", ok), false);
  assert.equal(networkRequest(P, ok), false, "the agent request's check doesn't take it either");
  const E = "/api/network/bindings/netb-1/requests/qitem-20261223040400-0123456789abcdef/answered-elsewhere";
  assert.equal(closeIt(E, {}), true);
  for (const bad of [{ resolution: "Yes" }, { answeredBy: "sam" }, { x: 1 }, [], null]) assert.equal(closeIt(E, bad), false, JSON.stringify(bad));
  for (const p of ["/api/network/bindings/netb-1/requests/qitem-x/answered-elsewhere", "/api/network/bindings/netb-1/requests/qitem-20261223040400-0123456789abcdef/answered", "/api/network/bindings/a/b/requests/qitem-20261223040400-0123456789abcdef/answered-elsewhere"])
    assert.equal(closeIt(p, {}), false, p);
});

test("a close with no binding recorded looks on every listed binding even when none is preferred, and an unread list keeps it retryable", async () => {
  const req = "qitem-20261223040400-0123456789abcdef";
  const bind = (id, net, session) => ({ id, nodeId: "n1", localSession: session, hubSeat: "lead-agent@my-rig@host-abcd1234", connectionId: "c", networkId: net, state: "active" });
  const world = ({ list, owner }) => {
    const posts = [];
    const n = createCoreNetwork({}, { get: async (p) => (p === "/api/network/bindings" ? list() : { status: 404, body: null }),
      post: async (p) => { posts.push(p); const on = p.split("/")[4]; return on === owner ? { status: 200, body: { outcome: "answered-here" } } : { status: 404, body: { error: "request_not_found" } }; },
      lead: "nobody-here", ownSeats: () => [], secret: Buffer.alloc(32, 7), log: () => {} });
    return { n, posts };
  };
  // Two active bindings on different networks, neither this Studio's lead: none is preferred for new work. An adopted copy (no binding
  // recorded) is still looked for on both, and found on the second.
  const two = { status: 200, body: { bindings: [bind("netb-a", "netexample0000000000000000a1", "a@r"), bind("netb-b", "netexample0000000000000000b2", "b@r")] } };
  const w = world({ list: () => two, owner: "netb-b" });
  assert.deepEqual(await w.n.answeredElsewhere(req), { ok: true, id: req, outcome: "answered-here", already: false });
  assert.deepEqual(w.posts.map((p) => p.split("/")[4]), ["netb-a", "netb-b"]);
  // The list couldn't be read: not found on the binding it was filed on isn't a refusal, since it may live on one not read; asked again.
  const u = world({ list: () => ({ status: 503, body: null }), owner: "netb-elsewhere" });
  const r = await u.n.answeredElsewhere(req, "netb-filed");
  assert.equal(r.unknown, true, JSON.stringify(r)); assert.equal(r.refused, undefined);
  // A whole list read, found on none: refused, as before.
  const x = world({ list: () => two, owner: "netb-elsewhere" });
  assert.equal((await x.n.answeredElsewhere(req, "netb-a")).refused, true);
});

test("the network module: askOwnPerson and answeredElsewhere through Core's binding, mirror_taken's named copy, and an older Core read as unsupported", async () => {
  const posts = [], replies = [];
  const n = createCoreNetwork({}, { get: async (p) => p === "/api/network/bindings" ? { status: 200, body: { bindings: [{ id: "netb-1", nodeId: "n1", localSession: BOUND, hubSeat: "lead-agent@my-rig@host-abcd1234", connectionId: "c", networkId: "netexample0000000000000000c3", state: "active" }] } } : { status: 404, body: null },
    post: async (p, b) => { posts.push({ p, b }); return replies.shift(); }, lead: BOUND, ownSeats: () => [], secret: Buffer.alloc(32, 7), log: () => {} });
  const req = "qitem-20261223040400-0123456789abcdef", args = { requestId: req, mirrorOf: A };
  const taken = (message) => [{ status: 409, body: { error: "mirror_taken", message } }];
  const cases = [[{ status: 201, body: { state: "sent" } }, { ok: true, id: req, binding: "netb-1" }],
    [{ status: 409, body: { error: "ask_person_unsupported", message: "This network's hub doesn't take a question to your person" } }, "unsupported"],
    [{ status: 400, body: { error: "invalid_peer", message: "Name the peer as rig network peers lists it." } }, "unsupported"],
    [{ status: 400, body: { error: "unknown_field", message: "askPerson isn't a field this route takes" } }, "unsupported"],
    [{ status: 409, body: { error: "mirror_closed", message: "already done" } }, { ok: false, refused: true, why: "Core refused it (409 mirror_closed).", code: "mirror_closed" }],
    [{ status: 400, body: { error: "mirror_words_differ", message: "A copy of x carries that ask's own words; the summary given differs. Leave it out." } }, { ok: false, refused: true, why: "Core refused it (400 mirror_words_differ).", code: "mirror_words_differ" }],
    [taken(takenMessage(A, EARLIER))[0], { ok: false, refused: true, why: "Core refused it (409 mirror_taken).", code: "mirror_taken", taken: EARLIER }],
    [taken(`${A} is already copied to the network.`)[0], { ok: false, refused: true, why: "Core refused it (409 mirror_taken).", code: "mirror_taken", taken: null }],
    [taken(`${A} is already copied to the network by request ${A}. Retry …`)[0], { ok: false, refused: true, why: "Core refused it (409 mirror_taken).", code: "mirror_taken", taken: null }],
    [taken(`${A} is already copied to the network by request ${EARLIER}0. Retry …`)[0], { ok: false, refused: true, why: "Core refused it (409 mirror_taken).", code: "mirror_taken", taken: null }],
    [{ status: 503, body: { error: "hub_unavailable" } }, { unknown: true, id: req, binding: "netb-1" }]];
  for (const [reply, want] of cases) {
    replies.push(reply); const r = await n.askOwnPerson(args);
    if (want === "unsupported") assert.equal(r.unsupported, true, JSON.stringify(reply)); else assert.deepEqual(r, want, JSON.stringify(reply));
  }
  assert.deepEqual(posts[0], { p: "/api/network/bindings/netb-1/requests", b: { askPerson: true, requestId: req, mirrorOf: A } }, "exactly these three");
  assert.equal(posts.every((x) => Object.keys(x.b).length === 3), true);
  assert.equal((await n.askOwnPerson({ ...args, mirrorOf: "nope" })).ok, false); assert.equal((await n.askOwnPerson({ requestId: req })).ok, false, "a copy names its card");
  const ends = [[{ status: 200, body: { outcome: "withdrawn-here", already: true } }, { ok: true, id: req, outcome: "withdrawn-here", already: true }],
    [{ status: 409, body: { error: "mirror_still_open" } }, { ok: false, why: "The card is still open here.", code: "mirror_still_open" }],
    [{ status: 404, body: null }, "unsupported"], [{ status: 405, body: null }, "unsupported"],
    [{ status: 404, body: { error: "request_not_found" } }, { ok: false, refused: true, why: "Core refused it (404 request_not_found).", code: "request_not_found" }],
    [{ status: 503, body: { error: "hub_unavailable" } }, { unknown: true, id: req }]];
  for (const [reply, want] of ends) { replies.push(reply); const r = await n.answeredElsewhere(req); if (want === "unsupported") assert.equal(r.unsupported, true); else assert.deepEqual(r, want); }
  assert.deepEqual(posts.at(-1), { p: `/api/network/bindings/netb-1/requests/${req}/answered-elsewhere`, b: {} });
});

test("on the box's Work, a copy sent as a question to the person (Core's askPerson tags) is the mirror's bookkeeping too", async (t) => {
  const w = askCore(t); await w.settle();
  const tags = ["network-direction:outbound", "network-peer:your person", "network-hub-item:qitem-netout-x"];
  assert.equal(workBookkeeping({ qitemId: mirrorIdOf(A, 1), sourceSession: BOUND, destinationSession: BOUND, tags }), "relay");
  assert.equal(workBookkeeping({ qitemId: "qitem-20261223050000-dddddddddddddddd", sourceSession: BOUND, destinationSession: BOUND, tags }), null, "an agent's own ask stays work");
});

// History and the card's recorded line. Core records the network's answer on the card as a RELAY (closureReason relayed-answer; answers[]
// carries { kind: "relayed-answer", channel: "network", network: { hubQitemId, answeredByName }, by }), with no answer row of the person's
// own. `by` is the registered person here whose id the network names, else the binding's seat (crediting no one here). The card says it
// was answered on the network, by whom; the person Core credited finds it in their History (from this Studio's own record of its copies), and
// nobody else is credited. Only Core's own `network` field says "network": a relay whose channel merely says so is an ordinary relay.
// The row is Core's own shape (that Core's queue routes: GET /api/queue/<id> serves answersForAsk's relays as they're journaled).
import { handle as needsPlace, _resetNeedsCache } from "../server/places/needs.mjs";
import { _resetAgents } from "../server/places/lib/context.mjs";
import { endedWhoHtml } from "../web/places/work/view.mjs";
import { choseWords } from "../web/places/needs/filters.mjs";
import { toHtml } from "./browser/tpl-string.mjs";
const AT = new Date(Date.now() - 3600_000).toISOString();
const PEOPLE = [{ entityId: "owner", displayName: "Rosa Owner" }, { entityId: "sam", displayName: "Sam Lee" }, { entityId: "kai", displayName: "Kai Park" }];
const netRelay = (by, name, extra = {}) => ({ kind: "relayed-answer", by, at: AT, recordedBy: BOUND, questionId: "day", channel: "network", text: "Saturday", optionId: "sat",
  network: { hubQitemId: "qitem-netout-0123456789abcdef", answeredByName: name }, qitemId: "qitem-human-answer-25f22375f25fda17ac3b", ...extra });
const answeredRow = (relay) => ({ qitemId: A, sourceSession: "advisor-lead@kernel", destinationSession: "owner@external", humanIntent: "decision", state: "done", closureReason: "relayed-answer",
  summary: "Which opening day?", body: "x", humanQuestions: Q, humanAnswers: null, relayedAnswers: { relays: [relay], corrections: [], returnId: relay.qitemId },
  resolution: "RELAYED answer", tags: [], tsCreated: AT, tsUpdated: AT, answers: [relay] });
const WHO = { person: { entityId: "owner" }, people: PEOPLE.map((p) => ({ id: p.entityId, name: p.displayName })) };

test("the card's recorded answer says \"network\" only from Core's own field, and by whom the network named, never the seat or the owner", () => {
  // A relay whose channel says "network" but that Core didn't record (no network field: any relayer can write a channel): not "network".
  const { network, ...forged } = netRelay("sam@external", "Sam Lee", { recordedBy: "rogue-agent@other-rig" });
  const f = toItem(answeredRow(forged), { who: WHO });
  assert.equal(f.ask.recorded.via, undefined); assert.doesNotMatch(recordedAnswerAttribution(f), /network/);
  // Core's own relay for a person here: "on the network by Sam Lee".
  const s = toItem(answeredRow(netRelay("sam@external", "Sam Lee")), { who: WHO });
  assert.equal(s.ask.recorded.via, "network");
  assert.match(recordedAnswerAttribution(s), /answered on the network by Sam Lee$/);
  // The network's answerer is no one here: Core records the binding's seat with the network's name. The line names them, from the network.
  const p = toItem(answeredRow(netRelay(BOUND, "Pat Doe")), { who: WHO });
  assert.deepEqual([p.ask.recorded.via, p.ask.recorded.networkName], ["network", "Pat Doe"]);
  const line = recordedAnswerAttribution(p);
  assert.equal(line, "For Rosa Owner · answered on the network by Pat Doe", "the card was Rosa's; Pat answered it there"); assert.doesNotMatch(line, /someone|lead-agent|by you|as you/i);
  assert.equal(recordedAnswerAttribution({ ask: { recorded: { via: "network", by: { kind: "unknown", address: BOUND }, networkName: "Pat Doe", text: "x" } } }), "on the network by Pat Doe");
  assert.equal(recordedAnswerAttribution({ ask: { recorded: { via: "network", by: { kind: "unknown", address: BOUND }, text: "x" } } }), "on the network", "the network named no one: no name, never someone");
  assert.equal(recordedAnswerAttribution({ ask: { recorded: { via: "network", by: { kind: "you" }, text: "x" } } }), "on the network by you", "the person's own answer, given there");
  // Work's ended line and Needs you's "chose" line say the same.
  assert.equal(toHtml(endedWhoHtml(p)).replace(/<[^>]+>/g, ""), "Pat Doe · answered on the network");
  assert.equal(choseWords(p), "Pat Doe chose: Saturday");
  // A two-question card answered on the network: one relay per question; the card's answer is both, in its questions' order
  // (History once showed only "Paper").
  const Q2 = [{ id: "crust", question: "Crust?", options: [{ id: "light", label: "Light" }, { id: "change", label: "Change" }] }, { id: "bag", question: "Bag?", options: [{ id: "paper", label: "Paper" }, { id: "none", label: "None" }] }];
  const two = { ...answeredRow(netRelay("owner@external", "Rosa Owner")), humanQuestions: Q2,
    answers: [netRelay("owner@external", "Rosa Owner", { questionId: "bag", optionId: "paper", text: "Paper" }), netRelay("owner@external", "Rosa Owner", { questionId: "crust", optionId: "change", text: "Change" })] };
  assert.equal(toItem(two, { who: WHO }).ask.recorded.text, "Change, Paper");
  // Relays from two different network answers aren't joined: the last stands.
  const apart = { ...two, answers: [two.answers[0], netRelay("owner@external", "Rosa Owner", { questionId: "crust", text: "Change", network: { hubQitemId: "qitem-netout-ffffffffffffffff", answeredByName: "Rosa Owner" } })] };
  assert.equal(toItem(apart, { who: WHO }).ask.recorded.text, "Change");
  assert.equal(choseWords(s), "Sam Lee chose: Saturday");
  assert.equal(toItem(answeredRow(netRelay(BOUND, "Pat\u0007  Doe ")), { who: WHO }).ask.recorded.networkName, "Pat Doe", "the name as plain words");
});

test("History: a card answered on the network is in the answering person's History and its own person's, never credited to anyone else", async (t) => {
  const w = askCore(t); await w.settle();   // this Studio copied a card the "ask" way (History only then reads Core's copies)
  t.after(() => { _resetAgents(); _resetNeedsCache(); });
  const copy = { qitemId: mirrorIdOf(A, 1), state: "done", sourceSession: BOUND, destinationSession: BOUND, summary: "To your person via network hub: Which opening day?", tags: ["network-direction:outbound", "network-peer:your person"], tsUpdated: AT };
  const history = async (/** @type {any} */ row, /** @type {any} */ viewer, /** @type {string} */ q = "") => {
    const { answers, ...listRow } = row;
    const daemon = async (/** @type {string} */ p) => { const u = new URL(p, "http://d");
      if (u.pathname === "/api/rigs") return { status: 200, body: [] };
      if (u.pathname === "/api/team-operations/capabilities") return { status: 200, body: { capabilities: { "needs-me.read": "supported" } } };
      if (u.pathname === "/api/attention") return { status: 200, body: { scope: "instance", items: [], sources: [{ source: "queue", state: "available" }] } };
      if (u.pathname === "/api/gateway/connections") return { status: 200, body: { humans: PEOPLE } };
      if (u.pathname === "/api/queue/list") {
        return { status: 200, body: u.searchParams.get("destinationSession") === "owner@external" && u.searchParams.get("state") === "done" ? [listRow] : [] };
      }
      if (u.pathname === `/api/queue/${A}/transitions`) return { status: 200, body: [] };
      if (u.pathname === `/api/queue/${A}`) return { status: 200, body: { ...row, answers } };
      return { status: 404, body: null }; };
    /** @type {any} */ (daemon).get = daemon; /** @type {any} */ (daemon).post = async () => ({ status: 500, body: null });
    const r = { code: 0, body: /** @type {any} */ (null) };
    _resetNeedsCache();
    await needsPlace({ method: "GET", url: `http://x/api/places/needs/items?layer=decided${q}`, headers: {} }, {}, { path: "items", viewer, daemon,
      cfg: { ...w.cfg, daemon: "http://f-mirror", daemonId: "daemon-mirror-01", roots: { work: w.cfg.dataDir } },
      json: (/** @type {any} */ _r, /** @type {number} */ c, /** @type {any} */ b) => { r.code = c; r.body = b; return true; }, readBody: async () => "{}" });
    assert.equal(r.code, 200); return r.body.items;
  };
  const people = PEOPLE.map((p) => ({ id: p.entityId, name: p.displayName }));
  const owner = { owner: true, entityId: "owner", people }, sam = { entityId: "sam", people }, kai = { entityId: "kai", people };
  // Answered on the network by Sam, a person here: Sam's History has it (a card for Rosa, answered by Sam); Rosa's has it as hers, by Sam.
  const bySam = answeredRow(netRelay("sam@external", "Sam Lee"));
  const own = await history(bySam, owner);
  assert.deepEqual(own.map((/** @type {any} */ i) => i.id), [A], "in the card's person's History");
  assert.equal(own[0].ask.recorded.via, "network");
  assert.equal(recordedAnswerAttribution(own[0]), "For Rosa Owner · answered on the network by Sam Lee", "never \"as you\": Sam answered it, on the network");
  const samSees = await history(bySam, sam);
  assert.deepEqual(samSees.map((/** @type {any} */ i) => i.id), [A], "and in the answerer's own History, found from Core's copy");
  assert.equal(recordedAnswerAttribution(samSees[0]), "For Rosa Owner · answered on the network by you");
  assert.deepEqual((await history(bySam, kai)).map((/** @type {any} */ i) => i.id), [], "never anyone else's");
  // Answered on the network by someone who's no one here: no one here is credited. Rosa's History (her card) says who the network named;
  // nobody else's has it.
  const byPat = answeredRow(netRelay(BOUND, "Pat Doe"));
  const own2 = await history(byPat, owner);
  assert.deepEqual(own2.map((/** @type {any} */ i) => i.id), [A]);
  assert.equal(recordedAnswerAttribution(own2[0]), "For Rosa Owner · answered on the network by Pat Doe", "not Rosa's own answer, and not someone");
  assert.notEqual(own2[0].ask.recorded.by?.kind, "you");
  assert.deepEqual((await history(byPat, sam)).map((/** @type {any} */ i) => i.id), []);
  // History's window holds for them too: a card answered on the network 30 days ago isn't in Sam's default 14 days, and is with "all".
  const old = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const bySamLong = { ...answeredRow(netRelay("sam@external", "Sam Lee")), tsCreated: old, tsUpdated: old };
  assert.deepEqual((await history(bySamLong, sam)).map((/** @type {any} */ i) => i.id), [], "outside the default window");
  assert.deepEqual((await history(bySamLong, sam, "&window=all")).map((/** @type {any} */ i) => i.id), [A], "in it once the window is all");
});

// A new box's first questions come during setup, before its team has joined the network (once, two cards failed just before
// the join, and the mirror waited MIRROR_RETRY_MS, spending an attempt each time).

test("the ask way, with a network connection that ended (revoked): nothing is sent and nothing is spent; it's said; the card goes once the team is on the network again", async (t) => {
  const w = askCore(t, { items: [A] }); w.s.join = "ended";
  await w.settle();
  assert.equal(w.asks().length, 0); assert.equal(rec(w, A).failed, undefined, "no attempt spent");
  assert.ok(w.lines.some((l) => /weren't put on the network's Needs you: This Studio's network connection isn't active/.test(l)));
  w.s.join = "joined"; w.later(3); await w.pass();
  assert.equal(w.asks().length, 1, "at the first pass after it's back");
});

// The answer the mirror brought back reads as given on the network, by the network's one person, never as a declaration made here.

test("twenty open ask-way copies never keep a card answered on the network out of its answerer's History, ten minutes between visits", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-26T09:00:00Z") });
  const { visit, done } = await historyStarvation(t);
  const seen = [await visit()]; t.mock.timers.tick(10 * 60_000); seen.push(await visit()); t.mock.timers.tick(10 * 60_000); seen.push(await visit());
  assert.ok(seen.some((ids) => ids.includes(done)), "within three visits ten minutes apart, Sam's History has the card Sam answered on the network");
});

test("twenty unreadable ask-way copies don't stay ahead of an answered one", async (t) => {
  const { visit, done } = await historyStarvation(t, { unreadable: true });
  const seen = [await visit(), await visit()];
  assert.ok(seen.some((ids) => ids.includes(done)), "the unreadable copies take their turn behind it");
});

// ---- Review fold: fresh roster, eligibility, closed cards, kept copies, history-only relays, ids at start ----
