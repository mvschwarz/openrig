// Needs you reaches the person (needs-notify.mjs): a question waiting on this machine's person is mailed to the network's owner through
// the hub's reserved `person:owner` notice, once per card, after a short settle, with one link to the original card and never the
// question itself. Invented people, rows, ids and addresses; a stubbed Core and network, never the real ones.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { notifyPass, mailsOf, linkBase, requestIdOf, startNotify, NOTIFY_ON, ownerNoticeSummary, SETTLE_MS, RETRY_MS, MAX_ATTEMPTS, LOST_MS } from "../server/places/needs-notify.mjs";
import createCoreNetwork, { OWNER_NOTICE, ADDRESS, PERSON_SEAT } from "../modules/network/core.mjs";
import { storeFor, _closeStores } from "../server/places/lib/context.mjs";

const A = "qitem-20261212100001-aaaaaaaaaaaaaaaa", B = "qitem-20261212100002-bbbbbbbbbbbbbbbb";
const T0 = Date.parse("2026-12-12T10:00:00Z");

function world(t, { items = [A], origins = ["http://127.0.0.1:7433", "https://studio.example.test"], person = "owner@external", rows = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "needs-notify-"));
  t.after(() => { _closeStores(); fs.rmSync(dir, { recursive: true, force: true }); });
  const cfg = { dataDir: dir, origins };
  const state = { items: [...items], rows: { ...rows }, sends: /** @type {any[]} */ ([]), notify: /** @type {any} */ ({ ok: true }) };
  const get = async (/** @type {string} */ p) => {
    const u = new URL(p, "http://d");
    if (u.pathname === "/api/attention" && !u.searchParams.get("view")) return { status: 200, body: { items: [], perspective: { actingAs: { person } } } };
    if (u.pathname === "/api/attention") return { status: 200, body: { items: state.items.map((id) => ({ kind: "action", id: `queue:${id}`, asker: "build@team", summary: "Which author?", body: "question body: the conversation around it" })) } };
    const id = decodeURIComponent(u.pathname.split("/").pop() ?? "");
    if (u.pathname.startsWith("/api/queue/") && state.rows[id]) return { status: 200, body: { qitemId: id, ...state.rows[id] } };
    return { status: 404, body: null };
  };
  const net = { notifyOwner: async (/** @type {any} */ x) => { state.sends.push(x); return state.notify; } };
  let now = T0;
  const pass = (/** @type {any} */ more = {}) => notifyPass({ cfg, get, net, now: () => now, ...more });
  return { cfg, state, pass, at: (/** @type {number} */ t) => { now = t; } };
}

test("one question: nothing at first sight, one mail after the settle, never a second", async (t) => {
  const w = world(t);
  assert.deepEqual((await w.pass()).sent, [], "first seen now: left to settle (the person may answer it while here)");
  w.at(T0 + SETTLE_MS);
  const r = await w.pass();
  assert.deepEqual(r.sent, [A]);
  assert.deepEqual(w.state.sends, [{ requestId: requestIdOf("owner", [A], 1, T0 + SETTLE_MS), summary: "asker=build\nWhich author?", link: `https://studio.example.test/needs?open=${A}` }]);
  // The person's own question goes to their hub for the mail, never the conversation around it; the body stays the link.
  assert.doesNotMatch(JSON.stringify(w.state.sends), /question body|conversation/, "the question's text only, never what surrounds it");
  w.at(T0 + SETTLE_MS + 60_000); await w.pass();
  assert.equal(w.state.sends.length, 1, "the next pass never mails again");
  assert.deepEqual(mailsOf(w.cfg, "owner").get(A)?.state, "sending");
});

test("several new at once are ONE mail linking Needs you", async (t) => {
  const w = world(t, { items: [A, B] });
  await w.pass(); w.at(T0 + SETTLE_MS); await w.pass();
  assert.equal(w.state.sends.length, 1);
  assert.equal(w.state.sends[0].summary, "count=2\nbuild\tWhich author?", "the count, then one line per item, '<name>\\t<question>', exact repeats folded");
  assert.equal(w.state.sends[0].link, "https://studio.example.test/needs");
});

test("a card set to Later or Withdrawn is never mailed (the person has seen it)", async (t) => {
  const w = world(t, { items: [A, B] });
  await storeFor(w.cfg).update("attention", (d) => ({ data: { ...d, byPerson: { owner: { [A]: { layer: "later", at: "x" } } } }, result: null }));
  await w.pass(); w.at(T0 + SETTLE_MS); await w.pass();
  assert.deepEqual(w.state.sends.map((s) => s.link), [`https://studio.example.test/needs?open=${B}`]);
});

test("the hub's answer becomes the card's line; a mail that couldn't go is asked again later, at most MAX_ATTEMPTS times", async (t) => {
  const w = world(t);
  await w.pass(); w.at(T0 + SETTLE_MS); await w.pass();
  const first = w.state.sends[0].requestId;
  w.state.rows[first] = { state: "done", resolution: "Couldn't email the owner just now; it's still in Needs you.", tsUpdated: "2026-12-12T10:06:00Z" };
  w.at(T0 + SETTLE_MS + 60_000); await w.pass();
  assert.equal(mailsOf(w.cfg, "owner").get(A)?.state, "couldnt");
  assert.equal(w.state.sends.length, 1, "not before RETRY_MS");
  w.at(T0 + SETTLE_MS + RETRY_MS); await w.pass();
  assert.equal(w.state.sends.length, 2); assert.notEqual(w.state.sends[1].requestId, first, "a new attempt is a new request");
  w.state.rows[w.state.sends[1].requestId] = { state: "done", resolution: "Emailed the owner.", tsUpdated: "2026-12-12T11:06:00Z" };
  w.at(T0 + SETTLE_MS + RETRY_MS + 60_000); await w.pass();
  assert.deepEqual(mailsOf(w.cfg, "owner").get(A), { state: "emailed", at: "2026-12-12T11:06:00Z" });
  w.at(T0 + 10 * RETRY_MS); await w.pass();
  assert.equal(w.state.sends.length, 2, "emailed: done");
  assert.equal(MAX_ATTEMPTS, 3);
});

test("refused outright (a bad link, a revoked binding): the card says it couldn't, nothing is claimed", async (t) => {
  const w = world(t); w.state.notify = { ok: false, refused: true, why: "The network didn't accept it." };
  await w.pass(); w.at(T0 + SETTLE_MS); await w.pass();
  assert.equal(mailsOf(w.cfg, "owner").get(A)?.state, "couldnt");
});

test("the daily-email budget's held answer is final without claiming that mail was sent", async (t) => {
  const w = world(t);
  await w.pass(); w.at(T0 + SETTLE_MS); await w.pass();
  const first = w.state.sends[0].requestId;
  w.state.rows[first] = { state: "done", resolution: "The owner has had today's notices, so this goes in their daily email. It's in Needs you now.", tsUpdated: "2026-12-12T10:06:00Z" };
  w.at(T0 + SETTLE_MS + 60_000); await w.pass();
  assert.deepEqual(mailsOf(w.cfg, "owner").get(A), { state: "held", at: "2026-12-12T10:06:00Z" });
  w.at(T0 + 10 * RETRY_MS); await w.pass();
  assert.equal(w.state.sends.length, 1, "held for the daily email is not a delivery failure to retry");
  assert.deepEqual(w.state.items, [A], "the question stays in Needs you");
});

test("no mail without an https address, a network, or a person; mails are only ever about this person's own cards", async (t) => {
  assert.equal(linkBase({ origins: ["http://127.0.0.1:1", "https://localhost:2"] }), null);
  assert.equal(linkBase({ origins: ["https://a.example.test/x"] }), "https://a.example.test");
  const w = world(t, { origins: ["http://127.0.0.1:7433"] });
  assert.deepEqual(await w.pass(), { skipped: "no https address" });
  assert.deepEqual(await notifyPass({ cfg: w.cfg, get: async () => ({ status: 200 }), net: null }), { skipped: "no network" });
  const unattributed = world(t, { person: "human@host" });
  assert.deepEqual(await unattributed.pass(), { skipped: "no person" });
  assert.equal(mailsOf(w.cfg, "someone-else").size, 0);
});

test("the network module: one request to the hub's person:owner through Core's existing route, the link as its whole body", async () => {
  const posts = /** @type {any[]} */ ([]);
  const net = createCoreNetwork({}, { get: async () => ({ status: 200, body: [{ id: "bind-1", state: "active", hubSeat: "lead@team@host-1a2b3c4d", connectionId: "con_lead", networkId: "net-a", localSession: "lead@team" }] }),
    post: async (/** @type {string} */ p, /** @type {any} */ b) => { posts.push([p, b]); return { status: 201, body: { state: "sent", localQitemId: b.requestId } }; }, lead: "lead@team" });
  const req = requestIdOf("owner", [A], 1, T0);
  assert.deepEqual(await net.notifyOwner({ requestId: req, summary: "build is waiting for your answer", link: "https://studio.example.test/needs?open=x" }), { ok: true, id: req });
  assert.deepEqual(posts, [["/api/network/bindings/bind-1/requests", { peer: OWNER_NOTICE, requestId: req, body: "https://studio.example.test/needs?open=x", summary: "build is waiting for your answer" }]]);
  assert.equal(OWNER_NOTICE, "person:owner");
  assert.equal((await net.notifyOwner({ requestId: req, summary: "x", link: "http://studio.example.test/" })).ok, false, "never a plain-http link");
  assert.equal((await net.notifyOwner({ requestId: req, summary: "x", link: "javascript:alert(1)" })).ok, false);
});

test("the host's write guard: a person notice (person:owner, or person:<name>) passes only with one https link as the body", () => {
  const src = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  assert.ok(src.includes('(personNotice(b.peer) && typeof b.body === "string" && /^https:\\/\\/[^\\s<>"]{1,2000}$/.test(b.body))'));
});

test("the card's line: emailed with its time, or that it couldn't (still waiting here); nothing while sending", async () => {
  const { mailLine } = await import("../web/places/needs/index.mjs");
  const { toHtml } = await import("./browser/tpl-string.mjs");
  assert.match(toHtml(mailLine({ mail: { state: "emailed", at: "2026-12-12T10:06:00Z" } })), /data-mailed>Emailed the owner about this at /);
  assert.match(toHtml(mailLine({ mail: { state: "couldnt", at: "x" } })), /Couldn't email the owner about this yet\. It's still waiting here\./);
  assert.equal(toHtml(mailLine({ mail: { state: "sending", at: "x" } })), "");
  assert.equal(toHtml(mailLine({ mail: { state: "held", at: "x" } })), "", "no mail-sent claim, failure warning or extra held mark");
});

test("a stale link to a mailed card parked on the person (another agent's row) opens to its outcome, never 'no such card'", async (t) => {
  const { handle: needs, _resetNeedsCache } = await import("../server/places/needs.mjs");
  const { _resetAgents } = await import("../server/places/lib/context.mjs");
  const w = world(t);
  t.after(() => { _resetAgents(); _resetNeedsCache(); });
  await w.pass(); w.at(T0 + SETTLE_MS); await w.pass();   // A mailed to owner
  const row = { qitemId: A, sourceSession: "build@team", destinationSession: "lead@kernel", state: "canceled", tsUpdated: "2026-12-12T21:57:54Z", summary: "Which author?", tags: [] };
  const d = async (/** @type {string} */ p) => {
    const u = new URL(p, "http://d");
    if (u.pathname === "/api/rigs") return { status: 200, body: [] };
    if (u.pathname === `/api/queue/${A}`) return { status: 200, body: row };
    return { status: 404, body: null };
  };
  /** @type {any} */ (d).get = d;
  const call = async (/** @type {string} */ who) => {
    const r = { body: /** @type {any} */ (null) };
    await needs({ method: "GET", url: `http://x/api/places/needs/find?ref=${A}`, headers: {} }, {}, { path: "find", daemon: d, cfg: { ...w.cfg, daemon: "http://f", daemonId: "d-1" },
      viewer: { owner: true, entityId: who, viewEntityId: who, name: who, people: [], actorEntityId: who, actorLocal: false }, readBody: async () => "{}",
      json: (/** @type {any} */ _r, /** @type {number} */ _c, /** @type {any} */ b) => { r.body = b; return true; } });
    return r.body;
  };
  assert.deepEqual(await call("owner"), { found: true, closed: { at: "2026-12-12T21:57:54Z", state: "canceled" } });
  assert.deepEqual(await call("rev"), { found: true, closed: { at: "2026-12-12T21:57:54Z", state: "canceled" } }, "anyone admitted follows the link to what became of it, not only the person it was mailed to");
});

// The mail promises "If someone has already answered, the link shows what was decided" (the old link said only "This item
// was closed today", and between the answer and the close, wrongly, "still waiting on you"). Core's own shapes: the resolve transition is
// marked human-decision-resolved, its note the person's words (with "; by …" when someone answered on another's ask).
test("a mailed question's late link: still parked opens it; answered shows the answer, who, and what the agent did; moved on without one isn't 'waiting'", async (t) => {
  const { handle: needs, _resetNeedsCache } = await import("../server/places/needs.mjs");
  const { _resetAgents } = await import("../server/places/lib/context.mjs");
  const w = world(t);
  t.after(() => { _resetAgents(); _resetNeedsCache(); });
  await w.pass(); w.at(T0 + SETTLE_MS); await w.pass();   // A mailed to owner
  let row = /** @type {any} */ ({ qitemId: A, sourceSession: "dev-review@starter", destinationSession: "dev-review@starter", state: "blocked", blockedOn: "owner@external", tsUpdated: "2026-12-13T06:00:00Z", summary: "Ready to ship?", tags: [] });
  let hist = /** @type {any[]} */ ([]);
  const d = async (/** @type {string} */ p) => {
    const u = new URL(p, "http://d");
    if (u.pathname === "/api/rigs") return { status: 200, body: [] };
    if (u.pathname === `/api/queue/${A}/transitions`) return { status: 200, body: hist };
    if (u.pathname === `/api/queue/${A}`) return { status: 200, body: row };
    return { status: 404, body: null };
  };
  /** @type {any} */ (d).get = d;
  const call = async () => {
    const r = { body: /** @type {any} */ (null) };
    await needs({ method: "GET", url: `http://x/api/places/needs/find?ref=${A}`, headers: {} }, {}, { path: "find", daemon: d, cfg: { ...w.cfg, daemon: "http://f", daemonId: "d-1" },
      viewer: { owner: true, entityId: "owner", viewEntityId: "owner", name: "owner", people: [], actorEntityId: "owner", actorLocal: false }, readBody: async () => "{}",
      json: (/** @type {any} */ _r, /** @type {number} */ _c, /** @type {any} */ b) => { r.body = b; return true; } });
    return r.body;
  };
  assert.deepEqual(await call(), { found: true, open: true, id: A }, "still parked on the person: the card itself");
  // Answered (Core resolve), the agent working again.
  const RESOLVED = { ts: "2026-12-13T06:04:02.632Z", state: "in-progress", actorSession: "owner@external", transitionNote: "Ready; by owner@external, a registered person, on rev@external's ask", ownerNotificationKind: "human-decision-resolved" };
  row = { ...row, state: "in-progress", blockedOn: null, tsUpdated: RESOLVED.ts }; hist = [{ ts: "2026-12-13T05:59:00Z", state: "blocked", actorSession: "dev-review@starter" }, RESOLVED];
  let f = await call();
  assert.equal(f.found, true); assert.equal(f.item.layer, "decided"); assert.equal(f.item.open, false);
  assert.equal(f.item.ask.recorded.text, "Ready", "the person's words, without Core's attribution tail"); assert.equal(f.item.ask.recorded.at, RESOLVED.ts);
  assert.deepEqual({ done: f.item.resumed.done, result: f.item.resumed.result, agent: f.item.resumed.agent?.address }, { done: false, result: null, agent: "dev-review@starter" }, "never 'still waiting on you'");
  // Then the agent closes it with its result.
  row = { ...row, state: "done", resolution: "Person chose Ready, QA check complete", tsUpdated: "2026-12-13T06:04:14.494Z" };
  f = await call();
  assert.equal(f.item.ask.recorded.text, "Ready"); assert.equal(f.item.resumed.done, true); assert.equal(f.item.resumed.result, "Person chose Ready, QA check complete");
  // The person's own words that merely end like a tail stay whole: only Core's "; by …, on …'s ask|update" is taken off.
  hist = [{ ...RESOLVED, transitionNote: "Ship it; by Friday" }];
  assert.equal((await call()).item.ask.recorded.text, "Ship it; by Friday");
  // Moved on with no answer of theirs: not waiting on them (the page's own line), never "still waiting".
  row = { ...row, state: "in-progress", resolution: null }; hist = [];
  assert.deepEqual(await call(), { found: false });
  // Closed with no answer recorded: when, as before.
  row = { ...row, state: "canceled", tsUpdated: "2026-12-13T06:10:00Z" };
  assert.deepEqual(await call(), { found: true, closed: { at: "2026-12-13T06:10:00Z", state: "canceled" } });
});

test("the answered card says what the agent did and links its conversation", async () => {
  const { resumedHtml, RESUMED_WORDS } = await import("../web/places/needs/index.mjs");
  const { toHtml } = await import("./browser/tpl-string.mjs");
  const ctx = { href: (/** @type {any} */ x) => `/agents?agent=${x.agent}` };
  const h = toHtml(resumedHtml({ resumed: { agent: { kind: "agent", name: "dev-review", address: "dev-review@starter" }, done: true, result: "QA check complete", at: "2026-12-13T06:04:14Z" } }, ctx));
  assert.match(h, /dev-review finished it\./); assert.match(h, /dev-review&#39;s result|dev-review's result/); assert.match(h, /QA check complete/);
  assert.match(h, /href="\/agents\?agent=dev-review@starter">Open dev-review(&#39;|')s conversation →/);
  assert.equal(RESUMED_WORDS.working("dev-review"), "dev-review picked the work back up.");
  assert.equal(toHtml(resumedHtml({}, ctx)), "");
});

test("after MAX_ATTEMPTS mails that couldn't go, no more: the card keeps saying so", async (t) => {
  const w = world(t);
  await w.pass();
  let at = T0 + SETTLE_MS;
  for (let n = 1; n <= MAX_ATTEMPTS + 2; n++) {
    w.at(at); await w.pass();
    const last = w.state.sends.at(-1); if (last) w.state.rows[last.requestId] = { state: "done", resolution: "Couldn't email the owner just now; over the cap.", tsUpdated: new Date(at).toISOString() };
    w.at(at + 60_000); await w.pass();
    at += RETRY_MS + 60_000;
  }
  assert.equal(w.state.sends.length, MAX_ATTEMPTS);
  assert.equal(mailsOf(w.cfg, "owner").get(A)?.state, "couldnt");
});

test("the mail pass is on (the hub honours person:owner); turned off, starting it does nothing", async () => {
  assert.equal(NOTIFY_ON, true, "on since the hub's half went live");
  let calls = 0;
  const stop = startNotify({ cfg: {}, get: async () => { calls++; return { status: 200, body: {} }; }, net: { notifyOwner: async () => { calls++; return { ok: true }; } } }, { first: 1, every: 1, on: false });
  await new Promise((r) => setTimeout(r, 30)); stop();
  assert.equal(calls, 0, "no pass ran");
});

test("the link never uses an address Core marks public (Funnel), whatever the config order; a reported tailnet address comes first", () => {
  assert.equal(linkBase({ origins: ["https://box.example.ts.net", "https://door.example.test"], publicOrigins: ["https://box.example.ts.net"] }), "https://door.example.test", "the Funnel origin is listed first and still never used");
  assert.equal(linkBase({ origins: ["https://door.example.test", "https://box.example.ts.net"], publicOrigins: [] }), "https://box.example.ts.net", "a reported (tailnet) address first");
  assert.equal(linkBase({ origins: ["https://only.example.ts.net"], publicOrigins: ["https://only.example.ts.net"] }), null, "nothing but a public address: no link, no mail");
});

test("a send Core never wrote (an unknown answer, a crash after the record) doesn't stick at 'sending': it's asked again", async (t) => {
  const w = world(t); w.state.notify = { unknown: true };   // Core's answer was lost; it never wrote the row
  await w.pass(); w.at(T0 + SETTLE_MS); await w.pass();
  assert.equal(mailsOf(w.cfg, "owner").get(A)?.state, "sending");
  w.at(T0 + SETTLE_MS + LOST_MS); await w.pass();
  assert.equal(mailsOf(w.cfg, "owner").get(A)?.state, "couldnt", "no row after LOST_MS: it couldn't go");
  w.state.notify = { ok: true };
  w.at(T0 + SETTLE_MS + LOST_MS + RETRY_MS); await w.pass();
  assert.equal(w.state.sends.length, 2, "asked again under a new attempt");
});

test("a fresh card sent with a third retry keeps its own attempt count (one failure never makes it final)", async (t) => {
  const w = world(t, { items: [A] });
  await w.pass();
  let at = T0 + SETTLE_MS;
  for (let n = 1; n <= 2; n++) {   // A: two attempts that couldn't go
    w.at(at); await w.pass();
    w.state.rows[w.state.sends.at(-1).requestId] = { state: "done", resolution: "Couldn't email the owner just now; x", tsUpdated: new Date(at).toISOString() };
    w.at(at + 60_000); await w.pass(); at += RETRY_MS + 60_000;
  }
  w.state.items.push(B); w.at(at - SETTLE_MS - 60_000); await w.pass();   // B first seen; settles by the third try
  w.at(at); await w.pass();
  const last = w.state.sends.at(-1); assert.equal(last.summary, "count=2\nbuild\tWhich author?", "A's third try and B's first, in one mail");
  w.state.rows[last.requestId] = { state: "done", resolution: "Couldn't email the owner just now; x", tsUpdated: new Date(at).toISOString() };
  w.at(at + 60_000); await w.pass();
  w.at(at + RETRY_MS + 120_000); await w.pass();
  assert.equal(w.state.sends.at(-1).link, `https://studio.example.test/needs?open=${B}`, "B is asked again; A was final at its third");
});

// The hub's two shapes, pinned on both sides (the hub's tests pin the same): fields, never a sentence to parse, and never the question's words.
test("the owner notice's summary: 'asker=<name>' for one, 'count=<n>' and one name per line for several", async () => {
  assert.equal(ownerNoticeSummary({ askers: ["build"], count: 1 }), "asker=build");
  assert.equal(ownerNoticeSummary({ askers: ["build"], count: 1, question: "Which author?" }), "asker=build\nWhich author?", "one question: its text on the second line");
  assert.equal(ownerNoticeSummary({ askers: ["build"], count: 1, question: "a\nb  c" }), "asker=build\na b c", "one line, whatever the question held");
  assert.equal(ownerNoticeSummary({ askers: ["a", "b"], count: 2, question: "Which author?" }), "count=2\na\nb", "several: never a question");
  assert.equal(ownerNoticeSummary({ askers: [""], count: 1 }), "asker=", "an unknown asker: the hub's 'Your team' words");
  assert.equal(ownerNoticeSummary({ askers: ["builder", "reviewer", "builder", ""], count: 4 }), "count=4\nbuilder\nreviewer", "distinct, in the order asked");
  assert.equal(ownerNoticeSummary({ askers: ["a\nb", "x".repeat(80)], count: 2 }), `count=2\na b\n${"x".repeat(60)}`, "no line breaks inside a name; 60 at most");
  assert.equal(ownerNoticeSummary({ askers: Array.from({ length: 14 }, (_, i) => `s${i}`), count: 14 }).split("\n").length, 11, "ten names at most");
  // Through the network module, the lines reach Core as they are.
  const posts = /** @type {any[]} */ ([]);
  const net = createCoreNetwork({}, { get: async () => ({ status: 200, body: [{ id: "bind-1", state: "active", hubSeat: "lead@team@host-1a2b3c4d", connectionId: "con_lead", networkId: "net-a", localSession: "lead@team" }] }),
    post: async (/** @type {string} */ _p, /** @type {any} */ b) => { posts.push(b); return { status: 201, body: { state: "sent", localQitemId: b.requestId } }; }, lead: "lead@team" });
  const req = requestIdOf("owner", [A], 1, T0);
  await net.notifyOwner({ requestId: req, summary: "count=2\nbuilder\nreviewer", link: "https://studio.example.test/needs" });
  assert.equal(posts.at(-1)?.summary, "count=2\nbuilder\nreviewer");
  await net.notifyOwner({ requestId: req, summary: `asker=builder\n${"q".repeat(400)}`, link: "https://studio.example.test/needs" });
  assert.equal(posts.at(-1)?.summary, `asker=builder\n${"q".repeat(300)}`, "the question line keeps up to 300 (the hub quotes 120)");
});

// A seat stuck at a terminal prompt waits on the person too (a seat sat at a permission prompt for
// 3 h and nothing was mailed, because the pass read only Core's queued asks). Core's own node shape: activityState.display needs-input.
import { promptsOf, questionsOf } from "../server/places/needs-notify.mjs";
test("a seat at a terminal prompt is mailed like a question: kind=prompt, since, the link is Needs you; a sign-in hold isn't one; a cleared prompt can mail again", async (t) => {
  const nodes = [
    { canonicalSessionName: "dev-build@starter", activityState: { display: "needs-input", needsInput: { count: 1, reason: "permission_prompt" }, lastSwap: "2026-12-13T06:00:04Z" } },
    { canonicalSessionName: "dev-review@starter", activityState: { display: "idle" } },
    // A provider sign-in held at startup is the sign-in card's, never a prompt mail.
    { canonicalSessionName: "lead@kernel", startupStatus: "attention_required", latestError: "Claude Code isn't signed in", activityState: { display: "needs-input" } }];
  const core = async (/** @type {string} */ p) => p === "/api/ps" ? { status: 200, body: [{ rigId: "rig-1", rigName: "starter", nodes: [] }] } : p === "/api/rigs/rig-1/nodes" ? { status: 200, body: nodes } : { status: 404, body: null };
  const ps = await promptsOf(core);
  assert.deepEqual(ps, [{ id: "prompt:dev-build@starter", asker: "dev-build", prompt: true, since: "2026-12-13T06:00:04Z" }]);
  assert.equal(await promptsOf(async () => ({ status: 500, body: null })), null, "an unread Core is null, never 'none waiting'");
  // Through a pass: settles, then ONE mail with the prompt's fields and the Needs you link (the card there says "Answer in its terminal").
  let at = /** @type {any} */ (ps);
  const w = world(t, { items: [] });
  const deps = () => ({ prompts: async () => at });
  await w.pass(deps()); w.at(T0 + SETTLE_MS); await w.pass(deps());
  assert.equal(w.state.sends.length, 1);
  assert.equal(w.state.sends[0].summary, "asker=dev-build\nkind=prompt\nsince=2026-12-13T06:00:04.000Z");
  assert.equal(w.state.sends[0].link, "https://studio.example.test/needs");
  assert.doesNotMatch(JSON.stringify(w.state.sends), /permission_prompt|approve/i, "no prompt text, ever");
  w.at(T0 + SETTLE_MS + 60_000); await w.pass(deps()); assert.equal(w.state.sends.length, 1, "once per stop");
  // Answered (no longer at a prompt): its record goes. Stopped again later: a new mail after it settles.
  at = []; w.at(T0 + SETTLE_MS + 120_000); await w.pass(deps()); w.at(T0 + SETTLE_MS + 150_000); await w.pass(deps());   // away two reads in a row
  at = [{ ...ps[0], since: "2026-12-13T09:30:00Z" }]; w.at(T0 + SETTLE_MS + 180_000); await w.pass(deps());
  w.at(T0 + 2 * SETTLE_MS + 200_000); await w.pass(deps());
  assert.equal(w.state.sends.length, 2, "the next stop is mailed too");
  // One noisy read (not at a prompt for one pass) of the SAME stop never mails it again.
  at = []; w.at(T0 + 2 * SETTLE_MS + 230_000); await w.pass(deps());
  at = [{ ...ps[0], since: "2026-12-13T09:30:00Z" }]; w.at(T0 + 3 * SETTLE_MS + 240_000); await w.pass(deps());
  assert.equal(w.state.sends.length, 2, "the same since is the same stop: no second mail");
  // No since known: the record goes only after two clear reads in a row (one flicker keeps it).
  const ns = [{ id: "prompt:qa@starter", asker: "qa", prompt: true, since: null }];
  at = ns; w.at(T0 + 4 * SETTLE_MS); await w.pass(deps()); w.at(T0 + 5 * SETTLE_MS); await w.pass(deps());
  assert.equal(w.state.sends.length, 3, "qa's stop mailed once");
  at = []; w.at(T0 + 5 * SETTLE_MS + 60_000); await w.pass(deps());
  at = ns; w.at(T0 + 6 * SETTLE_MS + 60_000); await w.pass(deps());
  assert.equal(w.state.sends.length, 3, "one clear read: kept, not mailed again");
  // A Core read that failed keeps the records as they were (never a second mail for the same stop).
  at = null; w.at(T0 + 7 * SETTLE_MS); await w.pass(deps());
  at = [...ns, { ...ps[0], since: "2026-12-13T09:30:00Z" }]; w.at(T0 + 8 * SETTLE_MS); await w.pass(deps());
  assert.equal(w.state.sends.length, 3);
});

test("the seam: needs-notify's several-item summary reaches Core through notifyOwner with its tabs, each part cleaned", async () => {
  const posts = /** @type {any[]} */ ([]);
  const net = createCoreNetwork({}, { get: async () => ({ status: 200, body: [{ id: "bind-1", state: "active", hubSeat: "lead@team@host-1a2b3c4d", connectionId: "con_lead", networkId: "net-a", localSession: "lead@team" }] }),
    post: async (/** @type {string} */ _p, /** @type {any} */ b) => { posts.push(b); return { status: 201, body: { state: "sent", localQitemId: b.requestId } }; }, lead: "lead@team" });
  const summary = ownerNoticeSummary({ items: [{ asker: "build-lead", question: "Should I ship the release today or wait for QA" }, { asker: "reviewer", prompt: true }] });
  await net.notifyOwner({ requestId: requestIdOf("owner", [A], 1, T0), summary, link: "https://studio.example.test/needs" });
  const got = String(posts.at(-1)?.summary);
  assert.equal(got, "count=2\nbuild-lead\tShould I ship the release today or wait for QA\nreviewer\tprompt", "the tabs survive: the hub splits name from question");
  // The hub's parser (copied here so the two sides stay pinned): what
  // Studio sends parses back to both items, names and question intact.
  const fields = (/** @type {string} */ summary) => {
    const lines = summary.trim().split("\n"), many = /^count=(\d{1,3})$/.exec(lines[0] ?? ""); if (!many) return {};
    const items = []; for (const l of lines.slice(1)) { const [raw, ...rest] = l.split("\t"), name = raw.trim(), tail = rest.join("\t").trim(); if (!name || name.length > 60) continue;
      items.push(tail === "prompt" ? { asker: name, prompt: true } : tail ? { asker: name, question: tail } : { asker: name }); }
    return { count: Number(many[1]), items };
  };
  assert.deepEqual(fields(got), { count: 2, items: [{ asker: "build-lead", question: "Should I ship the release today or wait for QA" }, { asker: "reviewer", prompt: true }] });
  // A tab inside a part can't split it into a third field, and each part is still cleaned and cut.
  await net.notifyOwner({ requestId: requestIdOf("owner", [A], 2, T0), summary: `count=2\na\tq one\tq two\n${"n".repeat(80)}\t${"q".repeat(200)}`, link: "https://studio.example.test/needs" });
  assert.equal(String(posts.at(-1)?.summary), `count=2\na\tq one\n${"n".repeat(60)}\t${"q".repeat(120)}`);
});

test("a single prompt crosses notifyOwner with its stop time and no terminal text", async () => {
  const posts = /** @type {any[]} */ ([]);
  const net = createCoreNetwork({}, { get: async () => ({ status: 200, body: [{ id: "bind-1", state: "active", hubSeat: "lead@team@host-1a2b3c4d", connectionId: "con_lead", networkId: "net-a", localSession: "lead@team" }] }),
    post: async (/** @type {string} */ _p, /** @type {any} */ b) => { posts.push(b); return { status: 201, body: { state: "sent", localQitemId: b.requestId } }; }, lead: "lead@team" });
  // The single-item branch of the hub's parser.
  // The real notifyOwner runs here, not the formatter alone: a line notifyOwner drops shows only this way.
  const fields = (/** @type {string} */ summary) => {
    const lines = summary.trim().split("\n"), first = /^asker=([^\n]{0,60})$/.exec(lines[0] ?? "");
    if (!first) return {};
    const asker = first[1].trim(), who = asker ? { asker } : {};
    if (lines[1]?.trim() === "kind=prompt") {
      const since = /^since=(\d{4}-\d{2}-\d{2}T[0-9:.]+Z)$/.exec(lines[2]?.trim() ?? "")?.[1] ?? "";
      return { ...who, prompt: true, ...(since && Number.isFinite(Date.parse(since)) ? { since } : {}) };
    }
    const question = lines.slice(1).join("\n").trim();
    return { ...who, ...(question ? { question } : {}) };
  };
  const send = async (/** @type {string} */ summary) => {
    await net.notifyOwner({ requestId: requestIdOf("owner", [A], 1, T0), summary, link: "https://studio.example.test/needs" });
    return String(posts.at(-1)?.summary);
  };
  const since = "2026-12-13T10:22:17.098Z";
  const summary = ownerNoticeSummary({ items: [{ asker: "qa-probe", prompt: true, since }] });
  const got = await send(summary);
  assert.equal(got, `asker=qa-probe\nkind=prompt\nsince=${since}`, "the stop time survives the actual network transport");
  assert.deepEqual(fields(got), { asker: "qa-probe", prompt: true, since });
  assert.equal(await send(`${summary}\npython3 -c PRIVATE_COMMAND`), summary, "only three prompt fields, never terminal text");
  for (const bad of ["yesterday", "2026-13-13T10:22:17Z", `${since} private`, "x".repeat(100)]) {
    assert.equal(await send(`asker=qa-probe\nkind=prompt\nsince=${bad}`), "asker=qa-probe\nkind=prompt", "invalid time omitted, not passed as arbitrary text");
  }
  assert.equal(await send(`asker=${"n".repeat(80)}\nkind=prompt\nsince=${since}`), `asker=${"n".repeat(60)}\nkind=prompt\nsince=${since}`, "asker remains bounded");
  const question = await send(`asker=build\nWhich author?\nsince=${since}`);
  assert.equal(question, "asker=build\nWhich author?", "question summaries still keep two lines");
  assert.deepEqual(fields(question), { asker: "build", question: "Which author?" });
});

test("a prompt's stop time: Core's lastSwap is an occupant swap, never the prompt's start; with none, the mail says when Studio first saw it", async (t) => {
  // Core's real shape: lastSwap null, or { generation, at } on an occupant swap.
  for (const lastSwap of [null, { generation: 3, at: "2026-12-13T01:00:00Z" }]) {
    const core = async (/** @type {string} */ p) => p === "/api/ps" ? { status: 200, body: [{ rigId: "rig-1" }] } : { status: 200, body: [{ canonicalSessionName: "dev-build@starter", activityState: { display: "needs-input", lastSwap } }] };
    assert.equal((await promptsOf(core))?.[0]?.since, null, JSON.stringify(lastSwap));
  }
  // Core's real record of a prompt: agentActivity's needs-input sample, its eventAt the stop's time, fresh or aged.
  const REAL = { canonicalSessionName: "qa-probe@promptmail", startupStatus: "ready", activityState: { display: "needs-input", needsInput: { count: 1, reason: "permission_prompt" }, lastSwap: null },
    agentActivity: { state: "needs_input", reason: "permission_prompt", evidenceSource: "runtime_hook", eventAt: "2026-12-13T10:12:06.195Z", rawEvent: "PermissionPromptConfirmed", sampledAt: "2026-12-13T10:13:26.863Z", stale: false } };
  const one = (/** @type {any} */ node) => async (/** @type {string} */ p) => p === "/api/ps" ? { status: 200, body: [{ rigId: "rig-1" }] } : { status: 200, body: [node] };
  assert.equal((await promptsOf(one(REAL)))?.[0]?.since, "2026-12-13T10:12:06.195Z", "the prompt's own time");
  const AGED = { ...REAL, agentActivity: { ...REAL.agentActivity, state: "unknown", reason: "stale_runtime_hook", stale: true } };
  assert.equal((await promptsOf(one(AGED)))?.[0]?.since, "2026-12-13T10:12:06.195Z", "aged by time only: still the stop's time");
  const OTHER = { ...REAL, agentActivity: { ...REAL.agentActivity, state: "unknown", reason: "generation_mismatch", stale: true } };
  assert.equal((await promptsOf(one(OTHER)))?.[0]?.since, null, "another occupant's sample: never");
  const w = world(t, { items: [] });
  const deps = { prompts: async () => [{ id: "prompt:dev-build@starter", asker: "dev-build", prompt: true, since: null }] };
  await w.pass(deps); w.at(T0 + SETTLE_MS); await w.pass(deps);
  assert.equal(w.state.sends[0].summary, `asker=dev-build\nkind=prompt\nsince=${new Date(T0).toISOString()}`, "the time Studio first saw it at its prompt");
});

test("a held prompt recorded again with a later time is the SAME stop (a Codex pane re-verified): one mail, the first time named", async (t) => {
  const w = world(t, { items: [] });
  let at = [{ id: "prompt:coder@starter", asker: "coder", prompt: true, since: "2026-12-13T10:00:00Z" }];
  const deps = () => ({ prompts: async () => at });
  await w.pass(deps()); w.at(T0 + SETTLE_MS); await w.pass(deps());
  assert.equal(w.state.sends.length, 1); assert.match(w.state.sends[0].summary, /since=2026-12-13T10:00:00\.000Z$/);
  at = [{ ...at[0], since: "2026-12-13T10:03:00Z" }]; w.at(T0 + SETTLE_MS + 120_000); await w.pass(deps());
  w.at(T0 + 3 * SETTLE_MS); await w.pass(deps());
  assert.equal(w.state.sends.length, 1, "re-recorded while still held: no second mail");
  // Answered (a read not at a prompt), then a real new stop with a new time: mailed, naming that stop's time.
  at = []; w.at(T0 + 3 * SETTLE_MS + 60_000); await w.pass(deps()); w.at(T0 + 3 * SETTLE_MS + 90_000); await w.pass(deps());
  at = [{ ...at[0] ?? { id: "prompt:coder@starter", asker: "coder", prompt: true }, since: "2026-12-13T11:00:00Z" }]; w.at(T0 + 3 * SETTLE_MS + 120_000); await w.pass(deps());
  w.at(T0 + 5 * SETTLE_MS); await w.pass(deps());
  assert.equal(w.state.sends.length, 2); assert.match(w.state.sends[1].summary, /since=2026-12-13T11:00:00\.000Z$/);
});

test("several waiting at once: one mail, a line each for a question or a prompt", () => {
  assert.equal(ownerNoticeSummary({ items: [{ asker: "build", question: "Which author?" }, { asker: "dev-build", prompt: true }] }), "count=2\nbuild\tWhich author?\ndev-build\tprompt");
  assert.equal(ownerNoticeSummary({ items: [{ asker: "dev-build", prompt: true, since: "nonsense" }] }), "asker=dev-build\nkind=prompt", "a time that doesn't parse is left out");
});

// host.mjs's write gate caps a network-request summary's length, and a one-question owner mail (asker= plus its question, up to 367)
// must pass it. A stubbed post never meets the gate, so this pipes the real summaries through notifyOwner's own request into the gate's own definition, lifted from host.mjs.
test("the owner notice crosses host.mjs's write gate: one long question, several with questions, a prompt; other requests keep 120", async () => {
  const src = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  const def = src.slice(src.indexOf("const NET_REQUEST_FIELDS"), src.indexOf("const daemonPost"));
  const networkRequest = new Function("OWNER_NOTICE", "NETWORK_ADDRESS", "PERSON_SEAT", `${def}; return networkRequest;`)(OWNER_NOTICE, ADDRESS, PERSON_SEAT);
  const posts = /** @type {any[]} */ ([]);
  const net = createCoreNetwork({}, { get: async () => ({ status: 200, body: [{ id: "bind-1", state: "active", hubSeat: "lead@team@host-1a2b3c4d", connectionId: "con_lead", networkId: "net-a", localSession: "lead@team" }] }),
    post: async (/** @type {string} */ p, /** @type {any} */ b) => { posts.push([p, b]); return { status: 201, body: { state: "sent", localQitemId: b.requestId } }; }, lead: "lead@team" });
  const req = "qitem-20261213141500-0123456789abcdef";
  const cases = [
    ownerNoticeSummary({ items: [{ asker: "workshop-lead", question: "Which of the three logo directions should go into the client deck for Friday's review, and should the dark variant ship too?" + " more words".repeat(20) }] }),
    ownerNoticeSummary({ items: Array.from({ length: 12 }, (_, i) => ({ asker: `seat-${i}`, question: "q".repeat(200) })) }),
    ownerNoticeSummary({ items: [{ asker: "dev-build", prompt: true, since: "2026-12-13T10:22:17.098Z" }] })];
  for (const summary of cases) {
    await net.notifyOwner({ requestId: req, summary, link: "https://studio.example.test/needs" });
    const [p, body] = posts.at(-1);
    assert.ok(body.summary.length > 0);
    assert.equal(networkRequest(p, body), true, `the gate lets it through (${body.summary.length} characters)`);
  }
  assert.ok(posts[0][1].summary.length > 120, "the case that used to be refused");
  // Any other network request keeps the 120 cap; an owner notice still can't carry anything but its link.
  const other = { peer: "lead-agent@team@host-5e6f7a8b", requestId: req, body: "hello", summary: "x".repeat(121) };
  assert.equal(networkRequest("/api/network/bindings/bind-1/requests", other), false);
  assert.equal(networkRequest("/api/network/bindings/bind-1/requests", { ...other, summary: "x".repeat(120) }), true);
  assert.equal(networkRequest("/api/network/bindings/bind-1/requests", { ...posts[0][1], body: "https://x.example/needs plus words" }), false);
  assert.equal(networkRequest("/api/network/bindings/bind-1/requests", { ...posts[0][1], summary: "x".repeat(2201) }), false);
});

test("a card the old write gate refused (403) gets one fresh try, once; a real refusal keeps the usual rule", async (t) => {
  const w = world(t, { items: [A] });
  w.state.notify = { ok: false, why: "Core refused it (403 not_allowed)." };
  await w.pass(); w.at(T0 + SETTLE_MS); await w.pass();
  assert.equal(w.state.sends.length, 1); assert.equal(mailsOf(w.cfg, "owner").get(A)?.state, "couldnt");
  // The fix ships: the next pass gives it one fresh try (after the settle), and that one goes out.
  w.state.notify = { ok: true };
  w.at(T0 + SETTLE_MS + 60_000); await w.pass(); w.at(T0 + 2 * SETTLE_MS + 120_000); await w.pass();
  assert.equal(w.state.sends.length, 2, "one fresh try");
  // Refused again by the gate: never a loop of retries.
  w.state.notify = { ok: false, why: "Core refused it (403 not_allowed)." };
});

test("a new occupant is a new stop; Core's prompt-hook rule; away needs two reads", async (t) => {
  const node = (/** @type {any} */ aa, gen = "g1") => async (/** @type {string} */ p) => p === "/api/ps" ? { status: 200, body: [{ rigId: "r" }] }
    : { status: 200, body: [{ canonicalSessionName: "coder@starter", activityState: { display: "needs-input", lastSwap: null }, agentActivity: { generation: gen, ...aa } }] };
  const AT = "2026-12-13T14:00:00Z";
  // Which hooks start a prompt once the sample has aged (stale by time only).
  const aged = (/** @type {string} */ rawEvent, reason = "stale_runtime_hook") => ({ state: "unknown", reason, stale: true, rawEvent, eventAt: AT });
  assert.equal((await promptsOf(node(aged("PermissionPromptConfirmed"))))[0].since, AT);
  assert.equal((await promptsOf(node(aged("PermissionRequest"))))[0].since, AT);
  assert.equal((await promptsOf(node({ state: "needs_input", reason: "permission_prompt", rawEvent: "Notification", rawSubtype: "permission_prompt", eventAt: AT })))[0].since, AT);
  // Aged by time, a Notification counts by its rawSubtype (its reason is stale_runtime_hook then), permission_prompt or elicitation_dialog.
  for (const sub of ["permission_prompt", "elicitation_dialog"]) assert.equal((await promptsOf(node({ ...aged("Notification"), rawSubtype: sub })))[0].since, AT, sub);
  assert.equal((await promptsOf(node({ ...aged("Notification"), rawSubtype: "idle_prompt" })))[0].since, null, "an idle notification isn't a prompt");
  for (const raw of ["PermissionPromptCleared", "UserPromptSubmit"]) assert.equal((await promptsOf(node({ state: "needs_input", rawEvent: raw, eventAt: AT })))[0].since, null, raw);
  assert.equal((await promptsOf(node(aged("PermissionPromptConfirmed"))))[0].gen, "g1");
  // A new occupant and an away read, through a pass.
  const w = world(t, { items: [] });
  let at = /** @type {any[]} */ ([{ id: "prompt:coder@starter", asker: "coder", prompt: true, since: AT, gen: "g1" }]);
  const deps = () => ({ prompts: async () => at });
  await w.pass(deps()); w.at(T0 + SETTLE_MS); await w.pass(deps()); assert.equal(w.state.sends.length, 1);
  // One away read, then the same prompt reconfirmed later (a Codex clear-then-reconfirm): the same stop.
  at = []; w.at(T0 + SETTLE_MS + 60_000); await w.pass(deps());
  at = [{ ...at[0] ?? { id: "prompt:coder@starter", asker: "coder", prompt: true, gen: "g1" }, since: "2026-12-13T14:03:00Z" }]; w.at(T0 + 3 * SETTLE_MS); await w.pass(deps());
  w.at(T0 + 4 * SETTLE_MS + 60_000); await w.pass(deps());
  assert.equal(w.state.sends.length, 1, "one away read isn't an answer, even after the settle");
  // A restart puts a new occupant at a prompt, even with no away read between: a new stop.
  at = [{ id: "prompt:coder@starter", asker: "coder", prompt: true, since: "2026-12-13T14:03:00Z", gen: "g2" }]; w.at(T0 + 4 * SETTLE_MS + 120_000); await w.pass(deps());
  w.at(T0 + 6 * SETTLE_MS); await w.pass(deps());
  assert.equal(w.state.sends.length, 2, "a new occupant is a new stop");
});

// The box's questions mirrored to the network (mirrorPass): a request to a person's own network seat crosses the gate like an agent's, and
// the person's answer comes back only as Core's relayed answer on one item, attributed to an @external person, channel "network".
test("the write gate: a person's network seat is a request's peer; a relayed answer from the network crosses, nothing looser", () => {
  const src = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  const def = src.slice(src.indexOf("const NET_REQUEST_FIELDS"), src.indexOf("const daemonPost"));
  const [networkRequest, relayedAnswer] = new Function("OWNER_NOTICE", "NETWORK_ADDRESS", "PERSON_SEAT", `${def}; return [networkRequest, relayedAnswer];`)(OWNER_NOTICE, ADDRESS, PERSON_SEAT);
  const req = { peer: "person-0123456789abcdef-ab12@n-x1", requestId: "qitem-20261223040400-0123456789abcdef", body: "advisor asks:\n\nWhich day?", summary: "Which day?" };
  assert.equal(networkRequest("/api/network/bindings/netb-1/requests", req), true, "a suffixed person seat too");
  assert.equal(networkRequest("/api/network/bindings/netb-1/requests", { ...req, peer: "person-0123456789abcdef-ab12@n-x1 extra" }), false);
  const P = "/api/queue/qitem-20261223040300-aaaaaaaaaaaaaaaa/relayed-answer", ok = { attributedTo: "owner@external", channel: "network-request", text: "Saturday", questionId: "day", optionId: "sat", answeredAt: "2026-12-23T04:09:00.000Z", actor: "lead-agent@my-rig" };
  assert.equal(relayedAnswer(P, ok), true);
  for (const bad of [(({ actor, ...x }) => x)(ok), { ...ok, actor: "no-at-sign" }, { ...ok, channel: "slack" }, { ...ok, channel: "network" }, { ...ok, attributedTo: "lead@team" }, { ...ok, text: "" }, { ...ok, extra: 1 }, { ...ok, optionId: "a b" }, { ...ok, answeredAt: "soon" }])
    assert.equal(relayedAnswer(P, bad), false, JSON.stringify(bad));
  assert.equal(relayedAnswer("/api/queue/qitem-20261223040300-aaaaaaaaaaaaaaaa/answer", ok), false, "only the relayed-answer route");
  // What the relay says it saw (expect: the card's summary and questions, as mirrorPass reads them with questionsOf), for Core's check inside
  // its write. The exact body the relay builds crosses; a loose or oversized one doesn't.
  const card = { humanQuestions: JSON.stringify([{ id: "day", question: "Which day?", options: [{ id: "sat", label: "Saturday" }, { id: "sun", label: "Sunday", recommended: true }] }]) };
  const seen = { summary: "Which day?", humanQuestions: questionsOf(card) };
  assert.equal(relayedAnswer(P, { ...ok, expect: seen }), true, "the relay's own expect, as mirrorPass builds it");
  assert.equal(relayedAnswer(P, { ...ok, expect: { summary: "Publish the menu?", humanQuestions: [] } }), true, "a plain ask's");
  // Core sets no length on a card's summary and mirrorPass sends the whole of it, so the gate doesn't either: a long one crosses.
  for (const n of [5000, 70000]) assert.equal(relayedAnswer(P, { ...ok, expect: { summary: "x".repeat(n), humanQuestions: [] } }), true, `a ${n}-character summary`);
  for (const bad of [{ summary: 3, humanQuestions: [] }, { summary: "x" }, { summary: "x", humanQuestions: "no" }, { summary: "x", humanQuestions: [], extra: 1 },
    { summary: "x", humanQuestions: Array.from({ length: 5 }, () => seen.humanQuestions[0]) },
    { summary: "x", humanQuestions: [{ ...seen.humanQuestions[0], body: "y" }] }, { summary: "x", humanQuestions: [{ ...seen.humanQuestions[0], options: [{ id: "a", label: 3 }] }] }, "seen", null])
    assert.equal(relayedAnswer(P, { ...ok, expect: bad }), false, JSON.stringify(bad));
});
