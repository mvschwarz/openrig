// The place servers against an invented daemon: Needs you's join and every answer outcome, Later / Withdraw, Work's
// one home, and Home's editions and default Welcome. No real daemon, no real person.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handle as needs } from "../server/places/needs.mjs";
import { handle as work, queryFor } from "../server/places/work.mjs";
import { handle as home } from "../server/places/home.mjs";
import workPlace from "../web/places/work/index.mjs";
import { table as tableTpl } from "../web/places/work/view.mjs";
import { toHtml as tplHtml } from "./browser/tpl-string.mjs";
const table = (...a) => tplHtml(tableTpl(...a)).replace(/&#39;/g, "'");   // Read the template as a browser's HTML
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";
import { fakeEl, toHtml as htmlString } from './browser/tpl-string.mjs';   // Work draws with lit-html; this keeps its HTML as text

const ASK = "qitem-20261115000000-aaaaaaaa", BLOCKED = "qitem-20261115000001-bbbbbbbb", AGENTS_ITEM = "qitem-20261115000002-cccccccc";
function fakeDaemon({ rows: init, attention = true, capability = "supported", answerStatus = 200, annotateStatus = 200 } = {}) {
  const rows = new Map((init ?? [
    { qitemId: ASK, summary: "Approve the checkout flow", state: "pending", destinationSession: "maya@external", sourceSession: "dev-qa@team", tags: ["workstream:launch", "slice:checkout-stripe"],
      tsUpdated: "2026-11-15T00:00:00Z", decisionRevision: "dr1-a", humanIntent: "decision", humanQuestions: [{ id: "q1", question: "Approve?", options: [{ id: "yes", label: "Approve for staging", recommended: true }, { id: "no", label: "Ask for changes" }] }] },
    { qitemId: BLOCKED, summary: "Put checkout on staging", state: "blocked", blockedOn: ASK, destinationSession: "dev-impl@team", tags: ["slice:checkout-stripe"], tsUpdated: "2026-11-15T00:01:00Z" },
    { qitemId: AGENTS_ITEM, summary: "Draft email 3", state: "in-progress", destinationSession: "docs@team", tags: [], tsUpdated: "2026-11-15T00:02:00Z" },
  ]).map((r) => [r.qitemId, r]));
  const posts = [];
  const daemon = async (p) => {
    const u = new URL(p, "http://d");
    if (u.pathname === "/api/rigs") return { status: 200, body: [{ id: "rig-1", name: "team" }] };
    if (u.pathname === "/api/rigs/rig-1/nodes") return { status: 200, body: ["dev-qa@team", "dev-impl@team", "docs@team", "lead@team"].map((s) => ({ canonicalSessionName: s })) };
    if (u.pathname === "/api/team-operations/capabilities") return capability === null ? { status: 404, body: null } : { status: 200, body: { capabilities: { "needs-me.read": capability } } };
    if (u.pathname === "/api/attention") return attention ? { status: 200, body: { readAt: "2026-11-15T00:05:00Z", perspective: { basis: u.searchParams.get("view") === "maya" ? "chosen-here" : "unknown" },
      items: [...rows.values()].filter((r) => (r.destinationSession === "maya@external" || r.blockedOn === "maya@external") && ["pending", "in-progress", "blocked"].includes(r.state)).map((r) => ({ id: `queue:${r.qitemId}`, kind: "action", recipient: r.blockedOn === "maya@external" ? r.blockedOn : r.destinationSession, revision: r.decisionRevision, asker: r.sourceSession, about: [...rows.values()].filter((x) => x.blockedOn === r.qitemId).map((x) => x.qitemId) }))
        .concat([{ id: "health:x", kind: "update" }]), sources: [{ source: "queue", state: "available" }] } } : { status: 503, body: null };
    if (u.pathname === "/api/queue/list") {
      let out = [...rows.values()];
      const d = u.searchParams.get("destinationSession"); if (d) out = out.filter((r) => r.destinationSession === d);
      const st = u.searchParams.get("state"); if (st) out = out.filter((r) => r.state === st);
      if (u.searchParams.get("activeOnly") === "1") out = out.filter((r) => ["pending", "in-progress", "blocked"].includes(r.state));
      for (const t of u.searchParams.getAll("tag")) out = out.filter((r) => (r.tags ?? []).includes(t));
      return { status: 200, body: out.slice(0, Number(u.searchParams.get("limit") ?? 1000)) };
    }
    const m = u.pathname.match(/^\/api\/queue\/([^/]+)(\/transitions)?$/);
    if (m) { const r = rows.get(decodeURIComponent(m[1])); if (!r) return { status: 404, body: null }; return m[2] ? { status: 200, body: [{ ts: r.tsUpdated, state: r.state, actorSession: r.sourceSession }] } : { status: 200, body: r }; }
    return { status: 404, body: null };
  };
  daemon.post = async (p, body) => {
    posts.push({ p, body });
    if (body.verb === "annotate") return { status: annotateStatus, body: annotateStatus === 200 ? { ok: true } : { message: "refused" } };
    if (body.verb === "feedback") return { status: 200, body: { ok: true } };
    if (answerStatus !== 200) return { status: answerStatus, body: { message: answerStatus === 409 ? "stale revision" : "answer_not_recorded" } };
    const r = rows.get(body.qitemId);
    if (r.decisionRevision !== body.expectedRevision) return { status: 409, body: { message: "stale revision" } };
    rows.set(r.qitemId, { ...r, state: "done", humanAnswers: { q1: body.optionId ?? "typed" }, decisionRevision: "dr2-a" });
    return { status: 200, body: { ok: true } };
  };
  return { daemon, rows, posts };
}

const res = () => { const r = { code: 0, body: null }; return { r, json: (_res, code, body) => { r.code = code; r.body = body; return true; } }; };
const req = (method, url, body) => ({ method, url, body });
const readBody = async (rq) => JSON.stringify(rq.body ?? {});
let dirs = [];
const cfgOf = (o = {}) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "places-srv-")); dirs.push(d); return { daemon: `http://fake-${dirs.length}`, dataDir: path.join(d, "data"), daemonId: "daemon-test-01", roots: { work: d }, lead: "lead@team", ...o }; };
const MAYA = { owner: true, name: "Maya", entityId: "maya" };
async function call(h, { method = "GET", url, p, viewer = MAYA, body, d, cfg }) {
  const { r, json } = res();
  const handled = await h(req(method, url ?? `http://x/api/places/x/${p}`, body), {}, { path: p, viewer, daemon: d.daemon, json, readBody, cfg });
  return { handled, ...r };
}
test.afterEach(() => { _closeStores(); _resetAgents(); });

test("Needs you lists what Core says waits on the person, joined with the queue, with how much each holds up, and numbers it once", async () => {
  const d = fakeDaemon(), cfg = cfgOf();
  const a = await call(needs, { p: "items", url: "http://x/api/places/needs/items", d, cfg });
  assert.equal(a.code, 200); assert.equal(a.body.known, true);
  assert.equal(a.body.viewKey, "maya", "transient UI state follows the host-selected queue perspective");
  assert.deepEqual(a.body.items.map((i) => i.id), [ASK], "only action items, only the person's");
  const i = a.body.items[0];
  assert.equal(i.holdsUp, 1); assert.equal(i.assignee.kind, "you"); assert.equal(i.asker.kind, "agent");
  assert.equal(i.reference, null, "an item in an unregistered workstream gets no number until the stream has a code (never GEN)");
  assert.equal((await call(needs, { p: "badge", d, cfg })).body.count, 1);
});

test("nobody chosen, or a person Core doesn't know: the team's list, never a dead end; an old OpenRig says so", async () => {
  const d = fakeDaemon(), cfg = cfgOf();
  const anon = await call(needs, { p: "items", url: "http://x/api/places/needs/items", viewer: { owner: true, name: "?", entityId: null }, d, cfg });
  assert.equal(anon.body.known, true); assert.equal(anon.body.everyone, true, "the team's list, with the picker as a view"); assert.equal(anon.body.chooseWho, undefined);
  assert.match((await call(needs, { p: "items", url: "http://x/a/items", d: fakeDaemon({ capability: null }), cfg })).body.why, /newer version of OpenRig/);
  assert.equal((await call(needs, { p: "items", url: "http://x/a/items", viewer: { ...MAYA, entityId: "sam" }, d, cfg })).body.known, true, "a person Core doesn't list still sees the team's asks");
  assert.equal(typeof (await call(needs, { p: "badge", viewer: { owner: false }, d, cfg })).body.count, "number");
});

test("answering: one recorded answer, as the person, with the revision and an operation id; every other outcome is said as it is", async () => {
  const cfg = cfgOf();
  let d = fakeDaemon();
  const ok = await call(needs, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, revision: "dr1-a", choices: { q1: "yes" }, operationId: "op-0123456789" }, d, cfg });
  assert.equal(ok.body.outcome, "recorded");
  const sent = d.posts[0].body;
  assert.equal(sent.actorSession, "maya@external"); assert.equal(sent.expectedRevision, "dr1-a"); assert.equal(sent.auditNotes.operationId, "op-0123456789-q1");
  assert.equal(sent.authority, undefined, "never primary-user");
  d = fakeDaemon();
  assert.equal((await call(needs, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, revision: "dr0-old", choices: { q1: "yes" }, operationId: "op-0123456789" }, d, cfg })).body.outcome, "changed");
  assert.equal(d.posts.length, 0, "a stale view sends nothing");
  assert.equal((await call(needs, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, revision: "dr1-a", choices: { q1: "maybe" }, operationId: "op-0123456789" }, d, cfg })).body.outcome, "refused");
  assert.equal((await call(needs, { method: "POST", p: "answer", body: { viewKey: "maya", id: AGENTS_ITEM, revision: "x", text: "hi", operationId: "op-0123456789" }, d, cfg })).code, 409, "an agent's own row waits on nobody: nothing to answer (not a permission)");
  assert.equal(d.posts.length, 0);
  const nobody = await call(needs, { method: "POST", p: "answer", body: { viewKey: null, id: ASK, revision: "dr1-a", choices: { q1: "yes" }, operationId: "op-0123456789" }, viewer: { owner: true }, d, cfg });
  assert.equal(nobody.body.outcome, "recorded", "a viewer the host can't name as a person still acts (never refused for want of one)");
  assert.equal(d.posts.find((x) => x.body?.verb === "answer" && x.body.actorSession === "maya@external" && !x.body.auditNotes?.actedBy)?.body.actorSession, "maya@external", "as the card's own person");
  // The local UI acts as the primary user, attributed to the person the host resolved, whatever the page sends.
  const local = fakeDaemon();
  const la = await call(needs, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, revision: "dr1-a", choices: { q1: "yes" }, operationId: "op-local000001", actorSession: "someone-else@external" }, viewer: { owner: true, name: "Maya", entityId: "maya" }, d: local, cfg });
  assert.equal(la.body.outcome, "recorded"); assert.equal(local.posts[0].body.actorSession, "maya@external", "the actor is the host's person, never the page's");
  const down = await call(needs, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, revision: "dr1-a", text: "yes please", operationId: "op-0123456789" }, d: fakeDaemon({ answerStatus: 503 }), cfg });
  assert.equal(down.body.outcome, "unknown", "a failure after sending is never 'Decided'");
  const typed = fakeDaemon();
  assert.equal((await call(needs, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, revision: "dr1-a", text: "Ship it Monday", operationId: "op-abcdefgh12" }, d: typed, cfg })).body.outcome, "recorded");
  assert.equal(typed.posts[0].body.decision, "Ship it Monday");
});

test("Later and Withdraw are the person's own, durable; Withdraw tells the asker (Core's answer, 'Declined by …') and is recorded only if Core took it", async () => {
  const cfg = cfgOf(), d = fakeDaemon();
  assert.equal((await call(needs, { method: "POST", p: "layer", body: { viewKey: "maya", id: ASK, layer: "later" }, d, cfg })).body.ok, true);
  const later = await call(needs, { p: "items", url: "http://x/api/places/needs/items?layer=later", d, cfg });
  assert.deepEqual(later.body.items.map((i) => i.id), [ASK]); assert.equal(later.body.counts.current, 0);
  assert.equal(fs.existsSync(path.join(cfg.dataDir, "attention.json")), true, "stored in the Studio folder, not the browser");
  // Core moves the item on after it was set aside: it comes back for a fresh look.
  d.rows.set(ASK, { ...d.rows.get(ASK), tsUpdated: "2999-01-01T00:00:00Z" });
  assert.equal((await call(needs, { p: "items", url: "http://x/api/places/needs/items", d, cfg })).body.counts.current, 1);
  assert.equal((await call(needs, { method: "POST", p: "layer", body: { viewKey: "maya", id: ASK, layer: "withdrawn" }, d, cfg })).code, 400, "a reason is required");
  // Core's annotate tells nobody, so Withdraw answers through Core, so the asker gets one reply and the ask closes.
  const refused = fakeDaemon({ answerStatus: 403 });
  assert.equal((await call(needs, { method: "POST", p: "layer", body: { viewKey: "maya", id: ASK, layer: "withdrawn", reason: "not mine" }, d: refused, cfg })).body.ok, false);
  const w = await call(needs, { method: "POST", p: "layer", body: { viewKey: "maya", id: ASK, layer: "withdrawn", reason: "Asked twice" }, d, cfg });
  // The answer, then the person's own Decline teaches their notes (feedback, with the reason).
  const sentBack = d.posts.filter((x) => x.body?.verb !== "feedback");
  assert.equal(w.body.ok, true); assert.deepEqual([sentBack.at(-1).body.verb, sentBack.at(-1).body.decision], ["answer", "Declined by Maya: Asked twice"]);
  assert.deepEqual(((x) => [x.body.signal, x.body.annotation, x.body.actorSession])(d.posts.at(-1)), ["declined", "Asked twice", "maya@external"]);
  assert.equal(d.rows.get(ASK).state, "done", "Core closed the ask: a no with a reason is an answer"); assert.equal(w.body.tell.told, true);
});

test("workstreams: codes are unique and never GEN; reservations give an agent a number to tag a new item with", async () => {
  const cfg = cfgOf(), d = fakeDaemon();
  assert.equal((await call(needs, { method: "POST", p: "workstreams", body: { id: "launch", name: "Launch Northwind Pro", code: "NWX" }, d, cfg })).body.ok, true);
  assert.equal((await call(needs, { method: "POST", p: "workstreams", body: { id: "other", name: "Other", code: "NWX" }, d, cfg })).code, 409);
  assert.equal((await call(needs, { method: "POST", p: "workstreams", body: { id: "gen", name: "G", code: "GEN" }, d, cfg })).code, 400);
  const r = await call(needs, { method: "POST", p: "references", body: { workstream: "launch", requestKey: "agent-req-0001" }, d, cfg });
  assert.equal(r.body.ref, "NWX-0001"); assert.equal(r.body.tag, "ref:NWX-0001");
  assert.equal((await call(needs, { method: "POST", p: "references", body: { workstream: "launch", requestKey: "agent-req-0001" }, d, cfg })).body.ref, "NWX-0001");
  const items = await call(needs, { p: "items", url: "http://x/api/places/needs/items", d, cfg });
  assert.equal(items.body.items[0].reference.ref, "NWX-0002", "the registered workstream's code, after the reserved number");
});

test("Work: one home per item; the item page; views map to Core queries; nothing writes", async () => {
  const cfg = cfgOf(), d = fakeDaemon();
  assert.equal((await call(work, { p: `home/${ASK}`, d, cfg })).body.home, "needs");
  assert.equal((await call(work, { p: `home/${BLOCKED}`, d, cfg })).body.home, "work");
  assert.equal((await call(work, { p: "home/qitem-nope-0000", d, cfg })).body.home, null, "never a guessed home");
  const page = await call(work, { p: `item/${BLOCKED}`, d, cfg });
  assert.equal(page.body.waitingOn.id, ASK); assert.equal(page.body.waitingOn.yours, true); assert.equal(page.body.history.length, 1);
  const list = await call(work, { p: "list", url: "http://x/api/places/work/list?slice=checkout-stripe", d, cfg });
  assert.deepEqual(list.body.items.map((i) => i.id).sort(), [ASK, BLOCKED].sort()); assert.equal(list.body.items[0].body, undefined, "lists carry no bodies");
  const tree = await call(work, { p: "tree", url: "http://x/api/places/work/tree", d, cfg });
  assert.equal(tree.body.tree.views["in-flight"], 3); assert.equal(tree.body.tree.views["needs-you"], 1);
  assert.equal(String(queryFor({ stream: "launch" }, {})).includes("tag=workstream%3Alaunch"), true);
  assert.equal(queryFor({ view: "needs-you" }, { person: null }), "unknown-person");
  assert.equal(queryFor({ agent: "<script>" }, {}), null);
  assert.equal((await call(work, { method: "POST", p: "list", d, cfg })).handled, false);
  assert.equal(d.posts.length, 0);
});

test("Work never fetches typed holds as queue items, and preserves the full dependency key", async () => {
  const cfg = cfgOf(), original = fakeDaemon(), calls = [];
  const daemon = async (p) => { calls.push(p); return original.daemon(p); };
  const d = { ...original, daemon };
  for (const [blockedOn, expected] of [
    ["external:ops-memory-clearance", { kind: "external", words: "ops-memory-clearance" }],
    ["gate:review:final", { kind: "gate", words: "review:final" }],
    ["auth:owner", { kind: "auth", words: "owner" }],
    ["fold:branch", { kind: "fold", words: "branch" }],
    ["custom:<img onerror=bad>", { kind: "custom", words: "<img onerror=bad>" }],
  ]) {
    original.rows.get(BLOCKED).blockedOn = blockedOn;
    calls.length = 0;
    const page = await call(work, { p: `item/${BLOCKED}`, d, cfg });
    assert.deepEqual(page.body.waitingOn, expected);
    assert.equal(calls.some((p) => p.includes(encodeURIComponent(blockedOn))), false, blockedOn);
    assert.equal(d.posts.length, 0);
  }
});

test("Work draws external holds honestly in the list and item page, with an escaped complete identifier", async () => {
  const cfg = cfgOf(), d = fakeDaemon();
  d.rows.get(BLOCKED).blockedOn = "external:ops-memory-clearance";
  const page = await call(work, { p: `item/${BLOCKED}`, d, cfg });
  const el = fakeEl({ innerHTML: "", addEventListener() {} });
  const ctx = { api: async (p) => p.includes("/home/") ? { home: "work" } : page.body, href: (r) => r.item ? `/work/item/${r.item}` : "/agents/lead", lead: "lead@team" };
  await workPlace.main(el, { item: BLOCKED }, ctx, new AbortController().signal);
  // In plain words: what it waits on, that nothing is needed from the person, and when it moves.
  assert.match(el.innerHTML, /Waiting on ops memory clearance\. Nothing is needed from you; it moves on when that(&#39;|')s ready\./);
  assert.doesNotMatch(el.innerHTML, /another item \(not available here\)/);
  assert.match(table([page.body.item], ctx), /<span class="sub">on ops memory clearance<\/span>/, "the table's state names what it waits on, in words");
  page.body.waitingOn = { kind: "custom", words: "<img onerror=bad>:complete" };
  await workPlace.main(el, { item: BLOCKED }, ctx, new AbortController().signal);
  assert.match(el.innerHTML, /&lt;img onerror=bad&gt;:complete/);
  assert.doesNotMatch(el.innerHTML, /<img/);
});

test("Home (the Press): before the first post there's nothing to open; an old daily edition is its day's front page, its mentions resolved live", async () => {
  const d = fakeDaemon(), cfg = cfgOf();
  const w = await call(home, { p: "press", d, cfg });
  assert.equal(w.body.ok, true); assert.equal(w.body.empty, true); assert.equal(w.body.opening, null, "no invented page: Studio writes nothing");
  const dir = path.join(cfg.roots.work, "project", "briefings"); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "2026-11-14-r1.json"), JSON.stringify({ schema: "openrig.studio-briefing.v1", id: "2026-11-14-r1", date: "2026-11-14", revision: 1, kind: "daily", title: "Your briefing",
    author: "lead@team", writtenAt: "2026-11-14T07:00Z", fixture: true, sections: [{ id: "nwx", workstream: "launch", author: "lead@team", headline: "Waiting on [your OK](mention:1)",
      mentions: [{ kind: "item", target: ASK, text: "NWX-0142" }] }] }));
  const e = await call(home, { p: "press/piece/2026-11-14/front-page", url: "http://x/press/piece/2026-11-14/front-page", d, cfg });
  assert.equal(e.code, 200);
  assert.equal(e.body.older.edition.id, "2026-11-14-r1"); assert.equal(e.body.older.edition.fixture, true);
  assert.equal(e.body.older.edition.sections[0].mentions[0].resolved.home, "needs");
  assert.equal((await call(home, { p: "press/piece/2026-01-01/front-page", url: "http://x/press/piece/2026-01-01/front-page", d, cfg })).code, 404);
});

test("one home in its layer, parked items, already-answered questions, scope and stale perspective, Withdraw once", async () => {
  const PARKED = "qitem-20261115000003-dddddddd";
  const d = fakeDaemon(), cfg = cfgOf();
  d.rows.set(PARKED, { qitemId: PARKED, summary: "Waiting on Maya's go", state: "blocked", blockedOn: "maya@external", destinationSession: "dev-impl@team", tags: [], tsUpdated: "2026-11-15T00:03:00Z", decisionRevision: "dr1-p" });
  // One home: Needs you, in its own layer.
  assert.equal((await call(needs, { method: "POST", p: "layer", body: { viewKey: "maya", id: ASK, layer: "later" }, d, cfg })).body.ok, true);
  assert.deepEqual((await call(work, { p: `home/${ASK}`, d, cfg })).body, { home: "needs", layer: "later" });
  assert.deepEqual((await call(work, { p: `home/${PARKED}`, d, cfg })).body, { home: "needs", layer: "current" }, "a parked item's home is Needs you too");
  assert.equal((await call(work, { p: `home/${BLOCKED}`, d, cfg })).body.home, "work");
  // Parked: listed, but no answer of its own.
  const items = await call(needs, { p: "items", url: "http://x/api/places/needs/items", d, cfg });
  assert.equal(items.body.items.find((i) => i.id === PARKED).parked, true);
  const pa = await call(needs, { method: "POST", p: "answer", body: { viewKey: "maya", id: PARKED, revision: "dr1-p", text: "go", operationId: "op-parked0001" }, d, cfg });
  assert.equal(pa.code, 409); assert.equal(pa.body.outcome, "refused"); assert.match(pa.body.why, /Reply on this card, or in dev-impl.s conversation/); assert.equal(d.posts.filter((x) => x.body?.verb !== "feedback").length, 0, "only the Later's feedback was sent");
  // A stale perspective is redrawn, never acted on.
  const stale = await call(needs, { method: "POST", p: "answer", body: { viewKey: "sam", id: ASK, revision: "dr1-a", choices: { q1: "yes" }, operationId: "op-stale00001" }, d, cfg });
  assert.equal(stale.code, 409); assert.equal(stale.body.outcome, "changed"); assert.equal(d.posts.filter((x) => x.body?.verb !== "feedback").length, 0);
  // Later on an item that waits on nobody (an agent's own row) changes nothing; Bring back needs a record.
  assert.equal((await call(needs, { method: "POST", p: "layer", body: { viewKey: "maya", id: AGENTS_ITEM, layer: "later" }, d, cfg })).code, 409);
  assert.equal((await call(needs, { method: "POST", p: "layer", body: { viewKey: "maya", id: BLOCKED, layer: "current" }, d, cfg })).code, 409);
  // Withdraw twice with the same reason: one answer.
  const w1 = await call(needs, { method: "POST", p: "layer", body: { viewKey: "maya", id: ASK, layer: "withdrawn", reason: "Asked twice" }, d, cfg });
  const w2 = await call(needs, { method: "POST", p: "layer", body: { viewKey: "maya", id: ASK, layer: "withdrawn", reason: "Asked twice" }, d, cfg });
  assert.equal(w1.body.ok && w2.body.ok, true); assert.equal(d.posts.filter((x) => x.body.verb === "answer").length, 1, "one answer, sent once");
  assert.match(d.posts.find((x) => x.body.verb === "answer").body.auditNotes.operationId, /^wd-[0-9a-f]{32}$/);
});

test("a question Core already holds an answer for isn't sent again", async () => {
  const d = fakeDaemon(), cfg = cfgOf();
  const r = d.rows.get(ASK);
  d.rows.set(ASK, { ...r, humanQuestions: [...r.humanQuestions, { id: "q2", question: "When?", options: [{ id: "now", label: "Now" }, { id: "later", label: "Later" }] }], humanAnswers: { q1: "yes" } });
  const res = await call(needs, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, revision: "dr1-a", choices: { q1: "yes", q2: "now" }, operationId: "op-partial001" }, d, cfg });
  assert.equal(res.body.ok, true);
  // Answers only (the decision record, saved after a completed Decide, is a stream write, not an answer).
  assert.deepEqual(d.posts.filter((x) => x.p === "/api/mission-control/action").map((x) => x.body.questionId), ["q2"], "only the unanswered question");
  const d2 = fakeDaemon(); d2.rows.set(ASK, { ...d2.rows.get(ASK), humanAnswers: { q1: "yes" } });
  const again = await call(needs, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, revision: "dr1-a", choices: { q1: "yes" }, operationId: "op-again0001" }, d: d2, cfg });
  // Every question answered and the ask still open: its set hasn't gone back to its asker (a return that didn't finish, or a re-asked
  // park). The same answer goes to Core once, which finishes it; Core, not Studio, knows whether the set was returned.
  assert.equal(again.body.ok, true, JSON.stringify(again.body));
  assert.deepEqual(d2.posts.filter((x) => x.p === "/api/mission-control/action").map((x) => [x.body.questionId, x.body.optionId]), [["q1", "yes"]]);
});

// The guided tour's welcome (featuredUntil) no longer holds Home: on the Press a welcome edition is the lead's post on its day, and Home opens by
// the Press's one rule (today's front page, else the newest journal, else the newest post). A welcome and a
// daily on one day are both kept, the newest readable revision wins, any revision is a file of its own, and a newer file that can't be read
// is listed with its reasons.
test("old editions on the Press: a welcome and a daily on one day both kept, the newest readable revision, a broken newer file listed", async () => {
  const d = fakeDaemon(), cfg = cfgOf();
  const dir = path.join(cfg.roots.work, "project", "briefings"); fs.mkdirSync(dir, { recursive: true });
  const ed = (id, kind, extra = {}) => JSON.stringify({ schema: "openrig.studio-briefing.v1", id, date: id.slice(0, 10), revision: Number(id.split("-r")[1]), kind, title: kind === "welcome" ? "Welcome" : "Your briefing",
    author: "lead@team", writtenAt: "2026-11-14T07:00Z", sections: [{ id: "s1", workstream: null, author: "lead@team", headline: "Hello" }], ...extra });
  fs.writeFileSync(path.join(dir, "2026-11-13-r1.json"), ed("2026-11-13-r1", "daily"));
  fs.writeFileSync(path.join(dir, "2026-11-13-r2.json"), ed("2026-11-13-r2", "daily"));
  fs.writeFileSync(path.join(dir, "2026-11-13-r3.json"), ed("2026-11-13-r3", "welcome", { featuredUntil: "2026-12-01" }));
  fs.writeFileSync(path.join(dir, "2026-11-14-r1.json"), "{broken");
  const h = await call(home, { p: "press", url: "http://x/press?month=2026-11", d, cfg });
  const days = h.body.groups.flatMap((g) => g.days);
  const d13 = days.find((x) => x.date === "2026-11-13").day, d14 = days.find((x) => x.date === "2026-11-14").day;
  assert.equal(d13.front.title, "Your briefing"); assert.deepEqual(d13.other.map((x) => x.slug), ["welcome"], "the welcome is that day's post");
  assert.ok(d14.broken.some((b) => b.rel === "briefings/2026-11-14-r1.json" && b.reasons.some((w) => /isn't JSON/.test(w))), "the unreadable file is listed with its reason");
  const f = await call(home, { p: "press/piece/2026-11-13/front-page", url: "http://x/press/piece/2026-11-13/front-page", d, cfg });
  assert.equal(f.body.older.edition.id, "2026-11-13-r2", "the newest readable daily");
  assert.equal((await call(home, { p: "press/piece/%E0%A4%A", url: "http://x/press/piece/%E0%A4%A", d, cfg })).code, 404, "a bad address is a 404, not a crash");
});


// A CLOSED ask addressed to the person comes back 'changed' WITH the item, whoever closed it, so the page
// can confirm an answer that already landed and say a canceled one plainly. Before, the waiting-list check answered every closed ask
// "This isn't waiting on you" with no item: a landed answer never confirmed, and a canceled ask's words went with its card.
test("a closed ask of the person's: 'changed' with the item (answered, canceled or done), never a bare 'isn't waiting on you'; someone else's reads the same", async () => {
  const cfg = cfgOf(), d = fakeDaemon();
  const body = { viewKey: "maya", id: ASK, revision: "dr1-a", choices: { q1: "yes" }, operationId: "op-0123456789" };
  assert.equal((await call(needs, { method: "POST", p: "answer", body, d, cfg })).body.outcome, "recorded");
  const before = d.posts.length;
  const again = await call(needs, { method: "POST", p: "answer", body, d, cfg });
  assert.equal(again.code, 409); assert.equal(again.body.outcome, "changed");
  assert.equal(again.body.item.open, false); assert.equal(again.body.item.id, ASK);
  assert.equal(again.body.why, "This was already answered, so your answer wasn't sent.");
  // With Core's recorded answer on the row (answers[], as Core writes it), it rides along (already), so the page can say "Already
  // answered", when, and the words given, wherever it was given.
  d.rows.set(ASK, { ...d.rows.get(ASK), answers: [{ text: "Yes", by: "sam@external", at: "2026-12-09T02:40:00.000Z" }] });
  const told = await call(needs, { method: "POST", p: "answer", body, d, cfg });
  assert.equal(told.code, 409);
  assert.deepEqual(told.body.already, { place: "elsewhere", at: "2026-12-09T02:40:00.000Z", words: "Yes" });
  assert.equal(d.posts.length, before, "the re-send sent nothing to Core");
  const canceled = fakeDaemon(); canceled.rows.set(ASK, { ...canceled.rows.get(ASK), state: "done", closureReason: "canceled" });
  const c = await call(needs, { method: "POST", p: "answer", body, d: canceled, cfg });
  assert.equal(c.code, 409); assert.equal(c.body.item.canceled, true);
  assert.equal(c.body.why, "This was canceled, so your answer wasn't sent.");
  assert.equal(c.body.already, undefined, "a canceled ask has no recorded answer to show");
  assert.equal(canceled.posts.length, 0);
  // Someone else's closed ask reads the same way: 'changed', with the item (no walls inside).
  const other = fakeDaemon(); other.rows.set(ASK, { ...other.rows.get(ASK), state: "done", destinationSession: "sam@external" });
  const o = await call(needs, { method: "POST", p: "answer", body, d: other, cfg });
  assert.equal(o.code, 409); assert.equal(o.body.outcome, "changed"); assert.equal(o.body.item?.id, ASK); assert.equal(other.posts.length, 0);
});

// A FAILED read is never shown as nothing waiting. The badge says '?' (unread); an older OpenRig stays no badge, as before. Nobody chosen
// counts everything the team waits on.
test("the badge: a failed read is unread ('?'), never no badge; nobody chosen counts the team's", async () => {
  const cfg = cfgOf();
  const failed = await call(needs, { p: "badge", d: fakeDaemon({ attention: false }), cfg });
  assert.equal(failed.body.count, null); assert.equal(failed.body.unread, true);
  const nobody = await call(needs, { p: "badge", viewer: { owner: true, name: "?", entityId: null }, d: fakeDaemon(), cfg: cfgOf() });
  assert.ok(nobody.body.count > 0, "the team's count"); assert.equal(nobody.body.unread, undefined);
  const { default: place } = await import("../web/places/needs/index.mjs");
  assert.equal(await place.badge({ api: async () => ({ count: null, unread: true }) }), "?");
  assert.equal(await place.badge({ api: async () => ({ count: null }) }), null);
  assert.equal(await place.badge({ api: async () => ({ count: 0 }) }), null);
  assert.equal(await place.badge({ api: async () => ({ count: 2 }) }), 2);
});

test("what a person does with their own cards teaches their notes: Later, a Decline with its reason, and More or Fewer like this record one signal each in Core", async () => {
  const cfg = cfgOf();
  const d = fakeDaemon();
  const signals = () => d.posts.filter((x) => x.body?.verb === "feedback").map((x) => [x.body.qitemId, x.body.actorSession, x.body.signal, x.body.annotation ?? null]);
  assert.equal((await call(needs, { method: "POST", p: "layer", body: { viewKey: "maya", id: ASK, layer: "later" }, d, cfg })).body.ok, true);
  assert.deepEqual(signals(), [[ASK, "maya@external", "later", null]]);
  assert.equal((await call(needs, { method: "POST", p: "layer", body: { viewKey: "maya", id: ASK, layer: "current" }, d, cfg })).body.ok, true);
  assert.equal(signals().length, 1, "Bring back is no signal");
  assert.equal((await call(needs, { method: "POST", p: "layer", body: { viewKey: "maya", id: ASK, layer: "withdrawn", reason: "Not mine to decide" }, d, cfg })).body.ok, true);
  assert.deepEqual(signals().at(-1), [ASK, "maya@external", "declined", "Not mine to decide"]);
  // The pair, on any card of theirs, open or closed.
  const fewer = await call(needs, { method: "POST", p: "feedback", body: { viewKey: "maya", id: ASK, signal: "fewer", words: " routine approvals don't need me " }, d, cfg });
  assert.equal(fewer.code, 200); assert.equal(fewer.body.ok, true);
  assert.deepEqual(signals().at(-1), [ASK, "maya@external", "fewer", "routine approvals don't need me"]);
  assert.equal((await call(needs, { method: "POST", p: "feedback", body: { viewKey: "maya", id: ASK, signal: "more" }, d, cfg })).body.ok, true);
  assert.equal((await call(needs, { method: "POST", p: "feedback", body: { viewKey: "maya", id: ASK, signal: "later" }, d, cfg })).code, 400, "only More or Fewer here");
  assert.equal((await call(needs, { method: "POST", p: "feedback", body: { viewKey: "maya", id: BLOCKED, signal: "fewer" }, d, cfg })).code, 409, "not a card of theirs");
  // Someone acting in another person's view doesn't teach that person's notes.
  const n = signals().length;
  const visitor = { owner: true, name: "Rosa", entityId: "maya", actorEntityId: null, admittedEmail: "rosa@example.com" };
  const otherPerson = { owner: true, name: "Rosa", entityId: "maya", actorEntityId: "rosa" };
  await call(needs, { method: "POST", p: "feedback", body: { viewKey: "maya", id: ASK, signal: "fewer" }, viewer: otherPerson, d, cfg });
  await call(needs, { method: "POST", p: "feedback", body: { viewKey: "maya", id: ASK, signal: "fewer" }, viewer: visitor, d, cfg });
  assert.equal(signals().length, n);
});

test("a context repair OpenRig's context check asks about teaches no notes: its Later and Decline send no signal, and its pair is refused", async () => {
  const cfg = cfgOf();
  const d = fakeDaemon();
  d.rows.set(ASK, { ...d.rows.get(ASK), tags: ["context-repair:0123456789abcdef"] });
  const signals = () => d.posts.filter((x) => x.body?.verb === "feedback").length;
  assert.equal((await call(needs, { method: "POST", p: "layer", body: { viewKey: "maya", id: ASK, layer: "later" }, d, cfg })).body.ok, true, "Later still works");
  assert.equal((await call(needs, { method: "POST", p: "layer", body: { viewKey: "maya", id: ASK, layer: "current" }, d, cfg })).body.ok, true);
  assert.equal((await call(needs, { method: "POST", p: "layer", body: { viewKey: "maya", id: ASK, layer: "withdrawn", reason: "Not now" }, d, cfg })).body.ok, true, "Decline still works");
  assert.equal(signals(), 0, "no signal to the person's notes");
  const fewer = await call(needs, { method: "POST", p: "feedback", body: { viewKey: "maya", id: ASK, signal: "fewer" }, d, cfg });
  assert.equal(fewer.code, 409); assert.equal(fewer.body.outcome, "refused"); assert.match(fewer.body.why, /context check/);
  assert.equal(signals(), 0);
});
