// Needs you is the whole team's list: one read of every person's asks, each card labelled with whose it is ("For Maya"). Anyone admitted
// answers, declines, sets aside or replies to any card; who acted is recorded (their own person, or the email they signed in with beside
// the card's person). The pick is a view and a sort (yours first), never a filter, and there's no cap on how many people are read. Invented
// people, rows and addresses; a stubbed daemon, never the real one.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handle as needs, _resetNeedsCache, WITHDRAW_WORDS, NO_VIEW } from "../server/places/needs.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";
import { everyoneTpl } from "../web/places/needs/index.mjs";
import { NWORDS } from "../web/places/needs/filters.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const AT = new Date(Date.now() - 3600_000).toISOString();
const qid = (/** @type {number} */ n) => `qitem-20261212100${String(n).padStart(3, "0")}-${"ab".repeat(8)}`;
/** People 0..n-1 ("p0", "p1", …), plus Sam and Maya; each has one open ask addressed to them. */
function people(n = 0) { return [{ id: "sam", name: "Sam" }, { id: "maya", name: "Maya" }, ...Array.from({ length: n }, (_, i) => ({ id: `p${i}`, name: `P${i}` }))]; }
const rowFor = (/** @type {string} */ who, /** @type {number} */ n) => ({ qitemId: qid(n), sourceSession: "lead@team", destinationSession: `${who}@external`, humanIntent: "decision", state: "pending",
  summary: `A question for ${who}`, body: "Your call.", tags: [], tsCreated: AT, tsUpdated: AT, decisionRevision: "r1" });

function world(t, { who = people(), hidden = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "needs-team-"));
  t.after(() => { _closeStores(); _resetAgents(); _resetNeedsCache(); fs.rmSync(dir, { recursive: true, force: true }); });
  const rows = new Map(who.map((p, i) => [qid(i), rowFor(p.id, i)]));
  const posts = [], views = [], reads = [];
  const d = async (/** @type {string} */ p) => {
    const u = new URL(p, "http://d"); reads.push(p);
    if (u.pathname === "/api/rigs") return { status: 200, body: [] };
    if (u.pathname === "/api/team-operations/capabilities") return { status: 200, body: { capabilities: { "needs-me.read": "supported" } } };
    if (u.pathname === "/api/attention") {
      views.push(u.searchParams.get("view"));
      const open = [...rows.values()].filter((r) => r.state === "pending");
      return { status: 200, body: { scope: "instance", perspective: { basis: "all", actingAs: { person: "sam@external" } }, readAt: AT, sources: [{ source: "queue", state: "available" }],
        items: open.map((r) => ({ kind: "action", id: `queue:${r.qitemId}`, recipient: r.destinationSession, asker: r.sourceSession, about: [], revision: r.decisionRevision })) } };
    }
    if (u.pathname === "/api/queue/list") { const dest = u.searchParams.get("destinationSession"); return { status: 200, body: u.searchParams.get("state") ? [] : [...rows.values()].filter((r) => r.destinationSession === dest && r.state === "pending") }; }
    const m = u.pathname.match(/^\/api\/queue\/([^/]+)(\/transitions)?$/);
    if (m) { const r = rows.get(decodeURIComponent(m[1])); return r ? { status: 200, body: m[2] ? [] : r } : { status: 404, body: null }; }
    return { status: 404, body: null };
  };
  /** @type {any} */ (d).get = d;
  /** @type {any} */ (d).post = async (/** @type {string} */ p, /** @type {any} */ b) => {
    posts.push([p, b]);
    if (b.verb === "answer") { const r = rows.get(b.qitemId); if (r) rows.set(b.qitemId, { ...r, state: "done", decisionRevision: "r2", answers: [{ text: b.decision ?? "x", by: b.actorSession, at: AT }] }); }
    return { status: 200, body: { ok: true, outcome: "recorded" } };
  };
  const cfg = { daemon: `http://f-${path.basename(dir)}`, dataDir: path.join(dir, "data"), daemonId: "daemon-team-0001", roots: { work: dir }, writes: true };
  const call = async (/** @type {string} */ sub, /** @type {any} */ viewer, { url = `http://x/api/places/needs/${sub}`, method = "GET", body = null } = {}) => {
    const r = { code: 0, body: /** @type {any} */ (null) };
    await needs({ method, url, headers: {} }, {}, { path: sub, viewer: { admitted: true, people: who, ...(hidden.length ? { hiddenPeople: hidden } : {}), ...viewer }, daemon: d, cfg,
      readBody: async () => JSON.stringify(body ?? {}), json: (/** @type {any} */ _r, /** @type {number} */ c, /** @type {any} */ b) => { r.code = c; r.body = b; return true; } });
    return r;
  };
  return { call, posts, rows, views, reads, cfg };
}
const SAM = { entityId: "sam", name: "Sam", actorEntityId: "sam", actorLocal: false };
const VISITOR = { entityId: null, actorEntityId: null, actorLocal: false, admittedEmail: "visitor@example.com" };

test("one read of every person's asks (no view), each card labelled with whose it is; nobody chosen is the team's view", async (t) => {
  const { call, views } = world(t);
  const r = await call("items", VISITOR);
  assert.equal(r.code, 200); assert.equal(r.body.known, true); assert.equal(r.body.everyone, true);
  assert.deepEqual(views, [null], "Core's attention read names no person");
  assert.deepEqual(r.body.items.map((/** @type {any} */ i) => i.for?.id).sort(), ["maya", "sam"]);
  assert.equal(r.body.canAnswer, true); assert.equal(r.body.answerWhy, null);
  assert.equal((await call("badge", VISITOR)).body.count, 2, "nobody chosen: everything counts");
});

test("someone chosen: the whole team's list, theirs first and unlabelled; the badge is routing (theirs only)", async (t) => {
  const { call } = world(t);
  const r = await call("items", SAM);
  assert.equal(r.body.everyone, undefined);
  assert.deepEqual(r.body.items.map((/** @type {any} */ i) => [i.title, i.for?.id ?? null]), [["A question for sam", null], ["A question for maya", "maya"]], "yours first, the team's after, each labelled");
  assert.equal(r.body.yours, 1);
  assert.equal((await call("badge", SAM)).body.count, 1, "Sam's badge counts what waits on Sam");
});

test("someone else's card reads in the viewer's words: 'Waiting on Maya', never 'you'; the viewer's own address is 'you'", async (t) => {
  const { call, rows } = world(t);
  const mayaQ = [...rows.values()].find((r) => r.destinationSession === "maya@external");
  rows.set(mayaQ.qitemId, { ...mayaQ, sourceSession: "sam@external" });   // Sam asked Maya
  const card = (await call("items", SAM)).body.items.find((/** @type {any} */ i) => i.id === mayaQ.qitemId);
  assert.deepEqual([card.assignee.kind, card.assignee.name, card.stateWords], ["person", "Maya", "Waiting on Maya"]);
  assert.equal(card.from.kind, "you", "Sam asked it: from you");
  const maya = { entityId: "maya", name: "Maya", actorEntityId: "maya", actorLocal: false };
  const own = (await call("items", maya)).body.items.find((/** @type {any} */ i) => i.id === mayaQ.qitemId);
  assert.deepEqual([own.assignee.kind, own.stateWords, own.from.kind, own.for], ["you", "Waiting on you", "person", undefined], "Maya's own card: 'you' is Maya");
  const src = fs.readFileSync(new URL("../web/places/needs/index.mjs", import.meta.url), "utf8");
  assert.ok(src.includes('${i.askedIn === "conversation" && !i.for ? ` · ${NWORDS.forYou}` : ""}'), "a conversation question for someone else never says 'for you'");
});

test("no cap on people: fifteen people's asks all show, from the same one read", async (t) => {
  const { call, views } = world(t, { who: people(13) });
  const r = await call("items", VISITOR);
  assert.equal(r.body.items.length, 15); assert.equal(views.length, 1); assert.equal(r.body.partial, null, "nobody 'not shown'");
});

test("a non-owner admitted person answers someone else's card: no refusal, recorded as themselves", async (t) => {
  const { call, posts } = world(t);
  const card = (await call("items", SAM)).body.items.find((/** @type {any} */ i) => i.for?.id === "maya");
  const r = await call("answer", SAM, { method: "POST", body: { id: card.id, revision: card.revision, operationId: "op-team-0001", viewKey: "sam", text: "The lower price." } });
  assert.equal(r.code, 200, JSON.stringify(r.body)); assert.equal(r.body.outcome, "recorded");
  const sent = posts.find(([p]) => p === "/api/mission-control/action")?.[1];
  assert.equal(sent.qitemId, card.id); assert.equal(sent.actorSession, "sam@external", "the record names Sam (Core: answered by Sam on Maya's ask)");
  assert.equal(sent.auditNotes.actedBy, undefined, "Sam is a person here: no email needed");
});

test("an answer reads only its own ask (Core's attention opened at that item), never the whole team's list", async (t) => {
  const { call, reads } = world(t, { who: people(20) });
  const card = (await call("items", SAM)).body.items.find((/** @type {any} */ i) => i.for?.id === "p7");
  reads.length = 0;
  const r = await call("answer", SAM, { method: "POST", body: { id: card.id, revision: card.revision, operationId: "op-team-0011", viewKey: "sam", text: "Yes." } });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  assert.equal(reads.filter((x) => x.startsWith("/api/queue/list")).length, 0, "no per-person list reads");
  assert.ok(reads.some((x) => x.startsWith("/api/attention") && x.includes(`item=queue%3A${card.id}`)), "one read of that ask");
});

test("someone with no person of their own (no pick) answers as the card's person, with their email as who acted", async (t) => {
  const { call, posts } = world(t);
  const card = (await call("items", VISITOR)).body.items.find((/** @type {any} */ i) => i.for?.id === "maya");
  const r = await call("answer", VISITOR, { method: "POST", body: { id: card.id, revision: card.revision, operationId: "op-team-0002", viewKey: null, text: "Yes." } });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  const sent = posts.find(([p, b]) => p === "/api/mission-control/action" && b.verb === "answer")?.[1];
  assert.equal(sent.actorSession, "maya@external"); assert.equal(sent.auditNotes.actedBy, "visitor@example.com", "never as if Maya did it");
});

test("this computer with no actor set answers too, as the card's person, recorded as Core's person at the terminal", async (t) => {
  const { call, posts } = world(t);
  const local = { entityId: null, actorEntityId: null, actorSession: null, actorLocal: true };
  const card = (await call("items", local)).body.items[0];
  const r = await call("answer", local, { method: "POST", body: { id: card.id, revision: card.revision, operationId: "op-team-0003", viewKey: null, text: "Yes." } });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  assert.equal(posts.find(([p, b]) => p === "/api/mission-control/action" && b.verb === "answer")?.[1].auditNotes.actedBy, "human@host");
});

test("Decline on someone else's card names who declined, for whom; it goes as the actor", async (t) => {
  const { call, posts } = world(t);
  const card = (await call("items", SAM)).body.items.find((/** @type {any} */ i) => i.for?.id === "maya");
  const r = await call("layer", SAM, { method: "POST", body: { id: card.id, layer: "withdrawn", reason: "Not now", viewKey: "sam" } });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  const sent = posts.at(-1)[1];
  assert.equal(sent.decision, "Declined by Sam for Maya: Not now"); assert.equal(sent.actorSession, "sam@external");
  // Someone else's Decline teaches nobody's notes: no feedback act, as Sam or anyone, on Maya's card.
  assert.equal(posts.filter(([p, b]) => p === "/api/mission-control/action" && b.verb === "feedback").length, 0);
  assert.equal(WITHDRAW_WORDS.decision("Maya", "Not now"), "Declined by Maya: Not now", "your own: no 'for'");
  // A visitor's Decline names their email.
  const w2 = world(t); const c2 = (await w2.call("items", VISITOR)).body.items.find((/** @type {any} */ i) => i.for?.id === "sam");
  await w2.call("layer", VISITOR, { method: "POST", body: { id: c2.id, layer: "withdrawn", reason: "Wrong week", viewKey: null } });
  assert.equal(w2.posts.at(-1)[1].decision, "Declined by visitor@example.com for Sam: Wrong week");
});

test("Later is the viewer's own view of any card; with nobody chosen it goes to the actor's own list, never the card's person's", async (t) => {
  const { call } = world(t);
  const maya = { entityId: "maya", name: "Maya", actorEntityId: "maya", actorLocal: false };
  const inMaya = async (id) => (await call("items", maya)).body.items.some((/** @type {any} */ i) => i.id === id);
  const card = (await call("items", SAM)).body.items.find((/** @type {any} */ i) => i.for?.id === "maya");
  const r = await call("layer", SAM, { method: "POST", body: { id: card.id, layer: "later", viewKey: "sam" } });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  assert.ok(!(await call("items", SAM)).body.items.some((/** @type {any} */ i) => i.id === card.id), "out of Sam's Current");
  assert.ok(await inMaya(card.id), "Maya's own view is untouched");
  // Nobody chosen, and no person of their own: no list to keep it in. Said plainly; Maya's card stays in her Current and badge.
  const v = await call("layer", VISITOR, { method: "POST", body: { id: card.id, layer: "later", viewKey: null } });
  assert.equal(v.code, 409); assert.equal(v.body.why, NO_VIEW);
  assert.ok(await inMaya(card.id)); assert.equal((await call("badge", maya)).body.count, 1, "Maya's badge keeps her card");
  // Nobody chosen, but the actor has a person of their own (this computer's configured seat, Sam): it's Sam's list.
  const seat = { entityId: null, actorEntityId: null, actorSession: "sam@external", actorLocal: true };
  const s2 = await call("layer", seat, { method: "POST", body: { id: card.id, layer: "later", viewKey: null } });
  assert.equal(s2.code, 200, JSON.stringify(s2.body));
  assert.ok(await inMaya(card.id), "still in Maya's Current"); assert.equal((await call("badge", maya)).body.count, 1);
  assert.match(NO_VIEW, /viewing as/); assert.doesNotMatch(NO_VIEW, /can't|owner|yours/i);
});

test("a Decline with nobody chosen still declines (Core), and lands in nobody else's Declined list", async (t) => {
  const { call, cfg } = world(t);
  const card = (await call("items", VISITOR)).body.items.find((/** @type {any} */ i) => i.for?.id === "maya");
  const r = await call("layer", VISITOR, { method: "POST", body: { id: card.id, layer: "withdrawn", reason: "Wrong week", viewKey: null } });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  const { storeFor } = await import("../server/places/lib/context.mjs");
  assert.equal(storeFor(cfg).read("attention").data?.byPerson?.maya, undefined, "never written into Maya's view");
});

test("a hidden (routing-only) person's asks are in the team's list, labelled; they stay out of the picker", async (t) => {
  const who = [...people(), { id: "router", name: "Router" }];
  const { call } = world(t, { who, hidden: ["router"] });
  const r = await call("items", VISITOR);
  assert.ok(r.body.items.some((/** @type {any} */ i) => i.for?.id === "router"), "the router's ask is visible");
  assert.deepEqual(r.body.people.map((/** @type {any} */ p) => p.id), ["sam", "maya"], "not offered to view as");
});

test("a stale view is redrawn, never acted on (correctness, not a permission)", async (t) => {
  const { call, posts } = world(t);
  const card = (await call("items", SAM)).body.items[0];
  const r = await call("answer", SAM, { method: "POST", body: { id: card.id, revision: card.revision, operationId: "op-team-0009", viewKey: "maya", text: "x" } });
  assert.equal(r.code, 409); assert.equal(posts.length, 0);
});

test("the page: one line with the people to pick (yours first), no ?for= on any write, plain words", () => {
  const html = toHtml(everyoneTpl({ everyone: true, people: people() }));
  assert.match(html, /These need someone on your team\. To see yours first, pick your name:/);
  assert.match(html, /data-person="sam"[^>]*>Sam<\/button>/);
  assert.equal(NWORDS.yours(2), "2 for you");
  const src = fs.readFileSync(new URL("../web/places/needs/index.mjs", import.meta.url), "utf8");
  assert.ok(!src.includes("for=${encodeURIComponent"), "writes never name a person in the address");
  for (const w of ['writeApi("/api/places/needs/answer", ', 'writeApi("/api/places/needs/reply", ', 'writeApi("/api/places/needs/layer", ']) assert.ok(src.includes(w), w);
  assert.ok(src.includes('${i.for ? html`<span class="chip nd-for" data-for=${i.for.id}>${NWORDS.forName(i.for.name)}</span>` : nothing}'), "each card says who it's for");
  assert.doesNotMatch(src + fs.readFileSync(new URL("../web/places/needs/filters.mjs", import.meta.url), "utf8"), /You can't answer|only yours|isn't yours|not yours/);
});

test("served: the host ignores ?for= (writes act on the card itself) and hands the place the people its config hides", async (t) => {
  const { createHost } = await import("../server/host.mjs");
  const http = await import("node:http");
  /** @type {any[]} */ const seen = [];
  const cfg = { port: 0, origins: [], daemon: "http://daemon.invalid", bearer: "", owner: { name: "Sam" }, people: {}, roots: {}, appsRoot: null, hiddenPeople: ["router"] };
  const handler = await createHost(cfg, {
    fetchImpl: async (/** @type {any} */ u) => (String(u).includes("/api/gateway/connections") ? new Response(JSON.stringify({ humans: [{ entityId: "sam", displayName: "Sam" }, { entityId: "maya", displayName: "Maya" }, { entityId: "router", displayName: "Router" }] })) : new Response("{}", { status: 404 })),
    accessGate: null,
    places: { needs: async (/** @type {any} */ _q, /** @type {any} */ _s, /** @type {any} */ args) => { seen.push(args.viewer); return args.json(200, { ok: true }); } },
  });
  const server = http.createServer(handler); await new Promise((r) => server.listen(0, "127.0.0.1", () => r(null)));
  t.after(() => { server.close(); handler.close?.(); });
  cfg.port = /** @type {any} */ (server.address()).port;
  await (await fetch(`http://127.0.0.1:${cfg.port}/api/places/needs/items?for=maya`)).json();
  const v = seen.at(-1);
  assert.deepEqual(v.hiddenPeople, ["router"]); assert.equal(v.viaFor, undefined); assert.notEqual(v.entityId, "maya");
  assert.equal(v.admitted, true); assert.equal("machineOwner" in v, false);
});

test("someone with no person of their own decides on Maya's card: the Decisions record never takes Maya's id or name", async (t) => {
  for (const [viewer, named] of [[{ ...VISITOR, admittedEmail: undefined }, "Someone signed in to this Studio"], [VISITOR, "visitor@example.com"]]) {
    const { call, posts } = world(t);
    const card = (await call("items", viewer)).body.items.find((/** @type {any} */ i) => i.for?.id === "maya");
    assert.ok(card, "Maya's card, labelled hers");
    const r = await call("answer", viewer, { method: "POST", body: { id: card.id, revision: card.revision, operationId: `op-team-dec-${named.length}`, viewKey: null, text: "Use SQLite.", decision: { kind: "one-time", title: "Importer database" } } });
    assert.equal(r.code, 200, JSON.stringify(r.body));
    const emit = posts.filter(([p]) => /\/api\/stream\//.test(p)).at(-1)?.[1];
    assert.ok(emit, "a decision record was written");
    const rec = JSON.parse(emit.body);
    assert.notEqual(rec.decidedBy?.entityId, "maya", JSON.stringify(rec.decidedBy));
    assert.equal(rec.decidedBy?.name, named, "named as who acted, never Maya");
  }
});
