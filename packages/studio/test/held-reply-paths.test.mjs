// A held reply: its words aren't delivered yet, so its ASKER sees only the wait and can't
// approve or decline it, on every path (the served list per viewer, a request-row reply, a decline, "Viewing as", the Work item page, a paired
// machine, the shared read in either order), keyed on the verified actor. Everyone else sees the words and acts, recorded as themselves.
// Invented people and rows; a stubbed daemon (the world is needs-team's).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handle as needs, _resetNeedsCache, WITHDRAW_WORDS, NO_VIEW } from "../server/places/needs.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";
import { everyoneTpl } from "../web/places/needs/index.mjs";
import { NWORDS } from "../web/places/needs/filters.mjs";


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
    // A state asked for (History's closed rows) returns the rows in it, as Core does, so History's reads are exercised (CodeRabbit on #5747).
    if (u.pathname === "/api/queue/list") { const dest = u.searchParams.get("destinationSession"), st = u.searchParams.get("state");
      return { status: 200, body: [...rows.values()].filter((r) => (!dest || r.destinationSession === dest) && (st ? r.state === st : r.state === "pending")) }; }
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


const SEND = [{ id: "send", question: "Send this answer?", options: [{ id: "approve", label: "Approve" }, { id: "decline", label: "Decline" }] }];
const MAYA = { entityId: "maya", name: "Maya", actorEntityId: "maya", actorLocal: false };
const PAT = { entityId: "pat", name: "Pat", actorEntityId: "pat", actorLocal: false };
const SECRET = "THE-HELD-WORDS-64";
const REQ = "qitem-20261227182000-bbbb2222bbbb2222";
const seed = (rows,tag)=>{const id=qid(1),r0=rows.get(id); rows.set(id,{...r0,sourceSession:"helper@team",summary:"Approve reply?",body:SECRET,tags:["held-reply",tag],humanQuestions:SEND}); rows.set(REQ,{qitemId:REQ,sourceSession:"sam@external",destinationSession:"helper@team",state:"blocked",body:"how much?",tags:[],tsCreated:AT,tsUpdated:AT}); return id;};
const actions = (posts) => posts.filter((p) => p[0] === "/api/mission-control/action");
const hidden = (i) => !!i && i.heldWait === true && i.readOnly === true && i.ask?.questions == null && !JSON.stringify(i).includes(SECRET);

for (const [label, tag] of [["a chat's", "held-for:chat:sam@external"], ["a request row's", `held-for:${REQ}`]]) {
  // Its asker reads only the wait (the words aren't theirs yet). An answer or a Decline they send anyway goes to the agent holding the reply
  // through the ask's own route, recorded as them: the agent, under its owner's approval rule, decides; Studio refuses no one by identity.
  test(`${label} held reply: its asker's list shows only the wait; an answer or Decline they send goes to the agent, recorded as them`, async (t) => {
    const { call, rows, posts } = world(t); const id = seed(rows, tag);
    const card = (await call("items", SAM)).body.items.find((i) => i.id === id);
    assert.ok(hidden(card), JSON.stringify(card).slice(0, 300));
    assert.equal(card.body, "Waiting for Maya to approve helper's answer");
    const a = await call("answer", SAM, { method: "POST", body: { id, revision: card.revision, operationId: "op-held-0101", viewKey: "sam", choices: { send: "approve" } } });
    assert.notEqual(a.code, 409, JSON.stringify(a.body));
    assert.deepEqual(actions(posts).map((p) => [p[1].actorSession, p[1].optionId]), [["sam@external", "approve"]], "to the agent, as the asker, never as the owner");
    const w = await call("items", SAM, { url: "http://x/api/places/needs/items?layer=withdrawn" });
    assert.ok(!JSON.stringify(w.body).includes(SECRET), "the words never show to the asker, in Withdrawn either");
  });
  test(`${label} held reply: its asker "Viewing as" the owner is still recorded as its asker (the verified actor)`, async (t) => {
    const { call, rows, posts } = world(t); const id = seed(rows, tag);
    const view = { entityId: "maya", name: "Maya", actorEntityId: "sam", actorLocal: false };
    const card = (await call("items", view)).body.items.find((i) => i.id === id);
    assert.ok(hidden(card));
    await call("answer", view, { method: "POST", body: { id, revision: card.revision, operationId: "op-held-0102", viewKey: "maya", choices: { send: "approve" } } });
    assert.deepEqual(actions(posts).map((p) => p[1].actorSession), ["sam@external"], "never as the owner they view as");
  });
}

test("anyone but the asker sees the held words and acts, recorded as themselves, with no decision record", async (t) => {
  const w = world(t, { who: [...people(), { id: "pat", name: "Pat" }] }); const id = seed(w.rows, "held-for:chat:sam@external");
  const card = (await w.call("items", PAT)).body.items.find((i) => i.id === id);
  assert.equal(card.body, SECRET); assert.equal(card.ask.questions.length, 1); assert.notEqual(card.readOnly, true);
  const r = await w.call("answer", PAT, { method: "POST", body: { id, revision: card.revision, operationId: "op-held-0103", viewKey: "pat", choices: { send: "approve" } } });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  assert.deepEqual(actions(w.posts).map((p) => [p[1].actorSession, p[1].optionId]), [["pat@external", "approve"]]);
  assert.equal(r.body.decision, undefined); assert.equal(r.body.decisionWhy, undefined);
});

test("the shared read never carries one viewer's hiding: owner and asker reading at once, in either order", async (t) => {
  for (const [first, second] of [[MAYA, SAM], [SAM, MAYA]]) {
    const w = world(t); const id = seed(w.rows, "held-for:chat:sam@external");
    const [r1, r2] = await Promise.all([w.call("items", first), w.call("items", second)]);
    const seen = (v, r) => r.body.items.find((x) => x.id === id);
    const maya = first === MAYA ? seen(first, r1) : seen(second, r2), sam = first === SAM ? seen(first, r1) : seen(second, r2);
    assert.equal(maya.body, SECRET, `${first.entityId} first: the owner sees the words`); assert.ok(maya.ask.questions?.length);
    assert.ok(hidden(sam), `${first.entityId} first: the asker sees only the wait`);
    _resetNeedsCache();
  }
});

import { handle as work } from "../server/places/work.mjs";
for (const [label, tag] of [["a chat's", "held-for:chat:sam@external"], ["a request row's", `held-for:${REQ}`]]) {
  test(`the Work item page: ${label} held reply shows its asker only the wait`, async (t) => {
    const w = world(t); const id = seed(w.rows, tag);
    const d = async (p) => { const u = new URL(p, "http://d"); const m = u.pathname.match(/^\/api\/queue\/([^/]+)(\/transitions)?$/);
      if (m) { const x = w.rows.get(decodeURIComponent(m[1])); return x ? { status: 200, body: m[2] ? [] : x } : { status: 404, body: null }; }
      if (u.pathname === "/api/rigs") return { status: 200, body: [] };
      return { status: 404, body: null }; };
    d.get = d;
    const out = {};
    await work({ method: "GET", url: `http://x/api/places/work/item/${id}`, headers: {} }, {}, { path: `item/${id}`, viewer: { admitted: true, people: people(), ...SAM }, daemon: d, cfg: w.cfg,
      json: (_r, c, b) => { out.c = c; out.b = b; return true; }, readBody: async () => "{}" });
    assert.equal(out.c, 200, JSON.stringify(out.b).slice(0, 200));
    assert.ok(!JSON.stringify(out.b).includes(SECRET), "the words never reach the asker");
  });
}

test("a paired machine's held reply is hidden from its asker where it's served (the per-viewer copy), never in the shared read", async (t) => {
  const w = world(t);
  const { remoteAsks } = await import("../server/places/needs.mjs");
  const { requestContext } = await import("../server/places/lib/context.mjs");
  const d = async (p) => (p.startsWith("/api/rigs") ? { status: 200, body: [] } : { status: 404, body: null });
  const row = { hostId: "m-2", qitemId: qid(5), sourceSession: "helper@team", destinationSession: "maya@external", state: "pending", humanIntent: "decision", summary: "x", body: SECRET,
    tags: ["held-reply", "held-for:chat:sam@external"], humanQuestions: SEND, tsCreated: AT, tsUpdated: AT, decisionRevision: "r1" };
  const sam = await requestContext({ viewer: { people: people(), ...SAM }, daemon: d, cfg: w.cfg });
  const r = await remoteAsks(sam, d, { status: 200, body: { items: [row], hosts: [{ hostId: "m-2", status: "ok" }] } });
  assert.equal(r.items[0].body, SECRET, "the shared read keeps the words");
  assert.ok(hidden(sam.hideHeld(r.items[0])), "served to its asker: only the wait");
  const maya = await requestContext({ viewer: { people: people(), ...MAYA }, daemon: d, cfg: w.cfg });
  assert.equal(maya.hideHeld(r.items[0]).body, SECRET, "served to anyone else: the words");
});

// a request-row held reply on a PAIRED machine. Its request row lives on that machine, so it's read there (?host=),
// never from home's Core, where it isn't: read there, the asker came back unread, so the asker's own list showed the words.
test("a paired machine's request-row held reply: its asker is read on that machine, for the list", async () => {
  const { heldAsker } = await import("../server/places/needs.mjs");
  const req = { qitemId: REQ, sourceSession: "sam@external", destinationSession: "helper@team", state: "pending", tags: [] };
  const d = async (p) => { const u = new URL(p, "http://d");
    if (u.pathname === `/api/queue/${REQ}`) return u.searchParams.get("host") === "m-2" ? { status: 200, body: req } : { status: 404, body: null };
    return { status: 404, body: null }; };
  const held = { qitemId: qid(7), hostId: "m-2", sourceSession: "helper@team", destinationSession: "maya@external", body: SECRET, tags: ["held-reply", `held-for:${REQ}`], humanQuestions: SEND };
  const it = { id: held.qitemId, machine: "m-2", title: "x", heldReply: { for: REQ, asker: null, agent: "helper" } };
  await heldAsker(d, it, {}, { left: 2, rows: new Map() });
  assert.equal(it.heldReply.asker, "sam@external", "the list's card names its asker, so its asker's copy hides");
});

// A request-row held reply whose asker can't be read (the request row unreadable, or past the list's lookups) fails open, and says so: every
// viewer keeps the words and Approve and Decline, with "Couldn't check who asked this" on the card (review on #5747: an unknown asker
// is routine past 8 such replies, and hiding it took the actions from every teammate). A write's answer is the same per-viewer copy as the list.
test("a request row's held reply whose asker can't be read: everyone keeps the words and the actions, and the card says it couldn't check", async (t) => {
  const w = world(t, { who: [...people(), { id: "pat", name: "Pat" }] }); const id = seed(w.rows, `held-for:${REQ}`);
  w.rows.delete(REQ);   // the request row can't be read
  for (const v of [MAYA, SAM, PAT]) {
    const card = (await w.call("items", v)).body.items.find((i) => i.id === id);
    assert.equal(card.body, SECRET, `${v.entityId}: the words`); assert.ok(card.ask.questions?.length, `${v.entityId}: Approve and Decline`);
    assert.notEqual(card.readOnly, true); assert.equal(card.heldAskerUnknown, true, `${v.entityId}: said, never hidden`);
    _resetNeedsCache();
  }
  const d = async (p) => { const u = new URL(p, "http://d"); const m = u.pathname.match(/^\/api\/queue\/([^/]+)(\/transitions)?$/);
    if (m) { const x = w.rows.get(decodeURIComponent(m[1])); return x ? { status: 200, body: m[2] ? [] : x } : { status: 404, body: null }; }
    if (u.pathname === "/api/rigs") return { status: 200, body: [] };
    return { status: 404, body: null }; };
  d.get = d;
  const page = async (v) => { const out = {}; await work({ method: "GET", url: `http://x/api/places/work/item/${id}`, headers: {} }, {}, { path: `item/${id}`, viewer: { admitted: true, people: people(), ...v }, daemon: d, cfg: w.cfg,
    json: (_r, c, b) => { out.c = c; out.b = b; return true; }, readBody: async () => "{}" }); return out; };
  assert.ok(JSON.stringify((await page(PAT)).b).includes(SECRET), "Work: an unknown asker fails open there too");
  // With the request row readable again, a teammate who isn't its asker reads the words on Work (the raw item, then the asker's rule).
  w.rows.set(REQ, { qitemId: REQ, sourceSession: "sam@external", destinationSession: "helper@team", state: "blocked", body: "q", tags: [], tsCreated: AT, tsUpdated: AT });
  assert.ok(JSON.stringify((await page(PAT)).b).includes(SECRET), "Work: a teammate who isn't the asker reads the words");
  assert.ok(!JSON.stringify((await page(SAM)).b).includes(SECRET), "Work: its asker, once known, still only the wait");
});

test("an answer's response is the per-viewer copy: a stale or accepted write from the asker never returns the held words", async (t) => {
  const w = world(t); const id = seed(w.rows, `held-for:${REQ}`);
  const card = (await w.call("items", SAM)).body.items.find((i) => i.id === id);
  assert.ok(hidden(card));
  const stale = await w.call("answer", SAM, { method: "POST", body: { id, revision: "r0-stale", operationId: "op-held-0201", viewKey: "sam", choices: { send: "approve" } } });
  assert.equal(stale.code, 409, "the stale answer is refused");
  assert.ok(!JSON.stringify(stale.body).includes(SECRET), `a ${stale.code} answer to the asker: ${JSON.stringify(stale.body).slice(0, 200)}`);
  const ok = await w.call("answer", SAM, { method: "POST", body: { id, revision: card.revision, operationId: "op-held-0202", viewKey: "sam", choices: { send: "approve" } } });
  // The accepted write is really accepted (CodeRabbit on #5747: a second refusal would also have passed), and its item is the wait.
  assert.equal(ok.code, 200, JSON.stringify(ok.body).slice(0, 200)); assert.equal(ok.body.outcome, "recorded");
  assert.ok(actions(w.posts).some((p) => p[1].verb === "answer"), "an answer went to the agent");
  assert.ok(hidden(ok.body.item), `the accepted answer's item is the wait: ${JSON.stringify(ok.body.item).slice(0, 200)}`);
  assert.ok(!JSON.stringify(ok.body).includes(SECRET), `a ${ok.code} answer to the asker: ${JSON.stringify(ok.body).slice(0, 200)}`);
});

// CodeRabbit on #5747: History and the find read take an item as every other read does, with a request row's held reply resolved to its
// asker first, so the asker finds only the wait there too (their unresolved asker failed open and showed the words).
test("a request row's held reply, once answered: its asker finds only the wait, by its id and in the History of the owner they view as", async (t) => {
  const w = world(t); const id = seed(w.rows, `held-for:${REQ}`);
  const card = (await w.call("items", MAYA)).body.items.find((i) => i.id === id);
  const a = await w.call("answer", MAYA, { method: "POST", body: { id, revision: card.revision, operationId: "op-held-0301", viewKey: "maya", choices: { send: "approve" } } });
  assert.equal(a.code, 200, JSON.stringify(a.body));
  const found = await w.call("find", SAM, { url: `http://x/api/places/needs/find?ref=${id}` });
  assert.equal(found.body.found, true, JSON.stringify(found.body).slice(0, 200));
  assert.ok(!JSON.stringify(found.body).includes(SECRET), `find: ${JSON.stringify(found.body).slice(0, 300)}`);
  const asMaya = { entityId: "maya", name: "Maya", actorEntityId: "sam", actorLocal: false };
  const hist = await w.call("items", asMaya, { url: "http://x/api/places/needs/items?layer=decided" });
  const answered = (hist.body.items ?? []).find((/** @type {any} */ i) => i.id === id);
  assert.ok(answered, `the answered card is in Maya's History: ${JSON.stringify((hist.body.items ?? []).map((/** @type {any} */ i) => i.id))}`);
  assert.ok(hidden(answered), `its asker reads only the wait there: ${JSON.stringify(answered).slice(0, 300)}`);
  assert.ok(!JSON.stringify(hist.body).includes(SECRET), `History: ${JSON.stringify(hist.body).slice(0, 300)}`);
});

// CodeRabbit on #5747: the shared list's held-reply titles are worded for the card's own recipient, never for whoever started the read:
// "Approve helper's answer to you?" in Sam's read would reach Maya from the shared list.
test("a paired machine's held reply in the shared list is titled for its recipient, never for the viewer who started the read", async (t) => {
  const w = world(t);
  const { heldAsker } = await import("../server/places/needs.mjs");
  const { requestContext } = await import("../server/places/lib/context.mjs");
  const d = async (p) => (p.startsWith("/api/rigs") ? { status: 200, body: [] } : { status: 404, body: null });
  const sam = await requestContext({ viewer: { people: people(), ...SAM }, daemon: d, cfg: w.cfg });
  const it = { id: qid(6), machine: "m-2", title: "x", for: { id: "maya", name: "Maya", address: "maya@external" }, heldReply: { for: REQ, asker: null, agent: "helper" } };
  const reads = { left: 2, rows: new Map([[`m-2/${REQ}`, "sam@external"]]) };
  // The shared read's context is the recipient's (Maya's card), so the asker is named, not "you", whoever reads it.
  await heldAsker(d, it, sam.as({ entityId: "maya", name: "Maya" }).who, reads);
  assert.equal(it.title, "Approve helper's answer to Sam?");
  const src = fs.readFileSync(new URL("../server/places/needs.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /await heldAsker\(daemon, it, c\.who, heldReads\)/, "the remote loop never titles with the viewer's context");
});
