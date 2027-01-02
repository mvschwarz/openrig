// Decisions you can point to. A person's Decide in Needs you becomes a record in Core's stream; Work › Decisions lists it with
// where it's been cited; a change writes a replacement and tells the rows that cited the old one; an agent's page lists what it uses.
// The fake Core's stream follows Core's own rules (v0.7.15-0.7.21 routes/stream.ts, stream-store.ts, stream-reader-actions.ts):
// - emit is idempotent by id and answers an existing id with the OLD item;
// - act needs the linked queue row to exist;
// - archive hides an item from plain lists;
// - list is chronological, filters by one hint tag, and pages by afterSortKey.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { handle as decisions, NOTICE } from "../server/places/decisions.mjs";
import { handle as needs } from "../server/places/needs.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";
import { recordFromAnswer } from "../server/places/lib/decision-from-answer.mjs";
import { writeRecord, clip } from "../server/places/lib/decisions.mjs";
import { createHost } from "../server/host.mjs";

const dirs = [];
test.afterEach(() => { _closeStores(); _resetAgents(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const ASK = "qitem-20261123044100-aaaaaaaa", BUILD = "qitem-20261123045000-bbbbbbbb", REVIEW = "qitem-20261123045500-cccccccc", DONE_ROW = "qitem-20261123040000-dddddddd";
const askRow = () => ({
  qitemId: ASK, summary: "Importer database", body: "Which database should the importer use?\nDecision title: Importer database: SQLite\nStanding: yes",
  state: "pending", destinationSession: "maya@external", sourceSession: "dev-review@greystone", humanIntent: "decision",
  humanQuestions: [{ id: "q1", question: "Which database should the importer use?", options: [{ id: "sqlite", label: "SQLite" }, { id: "pg", label: "Postgres" }] }],
  tags: ["project:importer"], tsUpdated: "2026-11-23T04:41:00Z", decisionRevision: "r1", answers: [],
});

export function fakeCore() {
  const rows = new Map([[ASK, askRow()],
    // The lead's body names the decision too: it's the lead's words, so it's never shown as the citing agent's.
    [BUILD, { qitemId: BUILD, summary: "Importer tests", body: "Move the importer tests over, per Importer database: SQLite.", state: "in-progress", destinationSession: "dev-build@greystone", sourceSession: "lead@greystone", tags: ["project:importer"], tsUpdated: "2026-11-23T04:50:00Z",
      notes: [{ by: "lead@greystone", text: "created", state: "pending" }, { by: "dev-build@greystone", text: "Switched the importer tests to SQLite, per Importer database: SQLite. Next: CI.", state: "in-progress" }] }],
    // Closed by its agent with a note: the note is that agent's words.
    [REVIEW, { qitemId: REVIEW, summary: "README", body: "Update the README.", resolution: "Done.", state: "done", destinationSession: "dev-review@greystone", sourceSession: "lead@greystone", tags: [], tsUpdated: "2026-11-23T04:55:00Z",
      notes: [{ by: "lead@greystone", text: "created", state: "pending" }, { by: "dev-review@greystone", text: "README now says no database setup is needed, per Importer database: SQLite.", state: "done" }] }],
    [DONE_ROW, { qitemId: DONE_ROW, summary: "old", state: "done", destinationSession: "x@greystone", sourceSession: "y@greystone", tags: [] }]]);
  const stream = [], actions = [], posts = [];
  let seq = 0;
  const d = async (p) => {
    const u = new URL(p, "http://d");
    if (u.pathname === "/api/team-operations/capabilities") return { status: 200, body: { capabilities: { "needs-me.read": "supported" } } };
    if (u.pathname === "/api/attention") return { status: 200, body: { readAt: "x", perspective: { basis: "chosen-here" }, items: [...rows.values()].filter((r) => r.state === "pending" && r.destinationSession === "maya@external").map((r) => ({ id: `queue:${r.qitemId}`, kind: "action", asker: r.sourceSession, revision: r.decisionRevision })), sources: [{ source: "queue", state: "available" }] } };
    if (u.pathname === "/api/stream/list") {
      const tag = u.searchParams.get("hintTag"), inc = u.searchParams.get("includeArchived") === "true", lim = Number(u.searchParams.get("limit") ?? 100), after = u.searchParams.get("afterSortKey");
      let list = stream.filter((s) => (!tag || (s.hintTags ?? []).includes(tag)) && (inc || !s.archivedAt));
      if (after) list = list.filter((s) => s.streamSortKey > after);
      return { status: 200, body: list.slice(0, lim).map((s) => ({ ...s })) };
    }
    let m = u.pathname.match(/^\/api\/stream\/([^/]+)\/actions$/);
    if (m) { const id = decodeURIComponent(m[1]); const history = actions.filter((a) => a.streamItemId === id); return { status: 200, body: { streamItemId: id, current: history, history } }; }
    if (u.pathname === "/api/queue/list") {
      const dd = u.searchParams.get("destinationSession"), st = u.searchParams.get("state");
      return { status: 200, body: [...rows.values()].filter((r) => (!dd || r.destinationSession === dd) && (!st || r.state === st)) };
    }
    m = u.pathname.match(/^\/api\/queue\/([^/]+)\/transitions$/);
    if (m) { const r = rows.get(decodeURIComponent(m[1])); return r ? { status: 200, body: (r.notes ?? []).map((n, k) => ({ transitionId: k + 1, qitemId: r.qitemId, transitionNote: n.text ?? null, actorSession: n.by, ...(n.state ? { state: n.state } : {}) })) } : { status: 404, body: null }; }
    m = u.pathname.match(/^\/api\/queue\/([^/]+)$/);
    if (m) { const r = rows.get(decodeURIComponent(m[1])); return r ? { status: 200, body: r } : { status: 404, body: null }; }
    return { status: 404, body: null };
  };
  d.post = async (p, b) => {
    posts.push({ p, b });
    if (p === "/api/stream/emit") {
      const had = stream.find((s) => s.streamItemId === b.streamItemId);
      if (had) return { status: 201, body: { ...had } };   // Core: the same id returns the OLD item, body unchanged
      const it = { streamItemId: b.streamItemId, streamSortKey: String(++seq).padStart(8, "0"), tsEmitted: new Date().toISOString(), sourceSession: b.sourceSession, body: b.body, hintType: b.hintType, hintTags: b.hintTags, archivedAt: null };
      stream.push(it); return { status: 201, body: { ...it } };
    }
    let m = p.match(/^\/api\/stream\/([^/]+)\/act$/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      if (!stream.some((s) => s.streamItemId === id)) return { status: 404, body: { error: "stream_item_not_found" } };
      if (b.action === "act" && !rows.has(b.workQitemId)) return { status: 404, body: { error: "work_not_found" } };
      if (b.action === "decline" && !b.reason) return { status: 400, body: { error: "reason_required" } };
      actions.push({ streamItemId: id, readerSession: b.reader, action: b.action, workQitemId: b.action === "act" ? b.workQitemId : null, reason: b.reason ?? null, actedAt: new Date().toISOString() });
      return { status: 201, body: { ok: true } };
    }
    m = p.match(/^\/api\/stream\/([^/]+)\/archive$/);
    if (m) { const s = stream.find((x) => x.streamItemId === decodeURIComponent(m[1]) && !x.archivedAt); if (!s) return { status: 404, body: { error: "not found or already archived" } }; s.archivedAt = new Date().toISOString(); return { status: 200, body: { ok: true } }; }
    if (p === "/api/queue/create") {   // Core: a row needs a destination and a body; it's delivered to the destination's terminal
      if (!b.destinationSession || !b.body) return { status: 400, body: { error: "destination_and_body_required" } };
      const q = `qitem-20261123050000-${String(rows.size).padStart(8, "0")}`;
      rows.set(q, { qitemId: q, state: "pending", sourceSession: b.sourceSession, destinationSession: b.destinationSession, summary: b.summary, body: b.body, tags: b.tags ?? [], tsUpdated: new Date().toISOString() });
      return { status: 201, body: { qitemId: q } };
    }
    if (p === "/api/mission-control/action") {
      const r = rows.get(b.qitemId); if (!r) return { status: 404, body: { error: "not found" } };
      if (b.verb === "answer") { if (b.expectedRevision !== undefined && b.expectedRevision !== r.decisionRevision) return { status: 409, body: { message: "stale" } }; rows.set(r.qitemId, { ...r, state: "done", decisionRevision: "r2", humanAnswers: { [b.questionId]: b.optionId }, answers: [{ by: b.actorSession, at: "2026-11-23T04:41:07Z", text: "SQLite" }] }); }
      return { status: 200, body: { ok: true } };
    }
    return { status: 403, body: { error: "not a write this machine makes" } };
  };
  // An agent cites a decision as the skill says: `rig stream act <id> --work <row>`.
  const cite = (id, reader, work) => actions.push({ streamItemId: id, readerSession: reader, action: "act", workQitemId: work, actedAt: new Date().toISOString() });
  return { d, rows, stream, actions, posts, cite };
}

const cfgOf = () => { const x = fs.mkdtempSync(path.join(os.tmpdir(), "decisions-")); dirs.push(x); return { daemon: `http://f-${path.basename(x)}`, dataDir: path.join(x, "data"), daemonId: "d-decisions", roots: { work: x } }; };
const viewer = { owner: true, entityId: "maya", actorEntityId: "maya", people: [{ id: "maya", name: "Maya" }, { id: "ada", name: "Ada" }] };
async function call(place, d, cfg, { method = "GET", p, body, who = viewer }) {
  const r = {};
  // The host's shape (server/host.mjs): the path a place gets has no query; the query is only on req.url.
  await place({ method, url: `http://x/api/places/x${p}` }, {}, { path: p.split("?")[0], viewer: who, daemon: d, cfg,
    json: (_r, c, b) => { r.code = c; r.body = b; return true; }, readBody: async () => JSON.stringify(body ?? {}) });
  return r;
}

async function decideInNeeds(core, cfg, decision) {
  const items = await call(needs, core.d, cfg, { p: "/items" });
  const it = items.body.items.find((i) => i.id === ASK);
  assert.ok(it, "the ask is in Needs you");
  // As the card does: it sends the kind it showed (this ask proposes "Standing: yes", which the card prefills), unless the test says otherwise,
  // and for Standing the level on its "Applies to" line, read from the names route as the card reads it (a test that names `reach`, even
  // as undefined, sends that instead).
  const sent = decision === null ? undefined : { kind: "standing", ...(decision ?? {}) };
  if (sent?.kind === "standing" && !("reach" in sent)) {
    const from = typeof it.from?.address === "string" && !it.from.address.endsWith("@external") ? it.from.address : "";
    const q = new URLSearchParams({ ...(it.project ? { project: it.project } : {}), ...(it.mission ? { mission: it.mission } : {}), ...(it.mission && it.slice ? { slice: it.slice } : {}), ...(from ? { asker: from } : {}) });
    const names = await call(decisions, core.d, cfg, { p: `/names?${q}` });
    if (names.body?.reach) sent.reach = names.body.reach;
  }
  return call(needs, core.d, cfg, { method: "POST", p: "/answer", body: { id: ASK, revision: it.revision, choices: { q1: "sqlite" }, operationId: "op-decide-0001", viewKey: "maya", ...(sent ? { decision: sent } : {}) } });
}

test("the list marks the viewer's own decisions as theirs (Decisions says 'you'); another viewer's read of the same record doesn't", async () => {
  const core = fakeCore(), cfg = cfgOf();
  assert.equal((await decideInNeeds(core, cfg)).body.outcome, "recorded");
  const own = await call(decisions, core.d, cfg, { p: "/" });
  assert.equal(own.body.decisions[0].decidedBy.you, true, "maya decided it, maya reads it");
  const other = await call(decisions, core.d, cfg, { p: "/", who: { ...viewer, entityId: "ada", actorEntityId: "ada" } });
  assert.equal(other.body.decisions[0].decidedBy.you, undefined, "ada reads Maya's decision by her name");
  assert.equal(other.body.decisions[0].decidedBy.name, "Maya");
});

test("a Decide in Needs you becomes a record: the agent's proposed title and Standing, who decided, the source row, kept by Core", async () => {
  const core = fakeCore(), cfg = cfgOf();
  const r = await decideInNeeds(core, cfg);
  assert.equal(r.code, 200); assert.equal(r.body.outcome, "recorded");
  assert.equal(r.body.decision.title, "Importer database: SQLite");
  assert.match(r.body.decision.id, /^decision-\d{8}-\d{4}-importer-database$/);
  const item = core.stream.find((s) => s.streamItemId === r.body.decision.id);
  assert.deepEqual(item.hintTags, ["decision", "standing", "scope:importer", "rig:greystone"]);
  assert.equal(item.sourceSession, "maya@external");
  const rec = JSON.parse(item.body);
  assert.equal(rec.decision, "SQLite"); assert.equal(rec.decidedBy.name, "Maya"); assert.equal(rec.askedBy, "dev-review@greystone"); assert.equal(rec.source.qitemId, ASK);
  // Linked to its source row, so Core's retention keeps it at any age.
  assert.deepEqual(core.actions.map((a) => [a.streamItemId, a.readerSession, a.workQitemId]), [[rec.id, "maya@external", ASK]]);
});

test("the person's edits on the card win over the agent's proposal", async () => {
  const core = fakeCore(), cfg = cfgOf();
  const r = await decideInNeeds(core, cfg, { title: "Importer DB: SQLite for local", kind: "one-time", reason: "No setup for people trying it." });
  const rec = JSON.parse(core.stream.find((s) => s.streamItemId === r.body.decision.id).body);
  assert.equal(rec.title, "Importer DB: SQLite for local"); assert.equal(rec.kind, "one-time"); assert.equal(rec.reason, "No setup for people trying it.");
});

test("Work › Decisions lists it with its status and cite count; the detail shows CITED IN with each agent's sentence", async () => {
  const core = fakeCore(), cfg = cfgOf();
  const id = (await decideInNeeds(core, cfg)).body.decision.id;
  core.cite(id, "dev-build@greystone", BUILD); core.cite(id, "dev-review@greystone", REVIEW);
  const list = await call(decisions, core.d, cfg, { p: "/" });
  assert.equal(list.code, 200);
  assert.equal(list.body.decisions.length, 1);
  assert.equal(list.body.decisions[0].status, "active"); assert.equal(list.body.decisions[0].cited, 2, "the writer's own source link isn't a citation");
  const one = await call(decisions, core.d, cfg, { p: `/${id}` });
  assert.deepEqual(one.body.decision.citedIn.map((c) => [c.agent, c.sentence]), [
    ["dev-build@greystone", "Switched the importer tests to SQLite, per Importer database: SQLite."],
    ["dev-review@greystone", "README now says no database setup is needed, per Importer database: SQLite."]]);
  assert.deepEqual(one.body.decision.history.map((h) => h.id), [id]);
});

test("Change writes a replacement (the old one reads changed), tells only the OPEN rows that cited it, and keeps the history", async () => {
  const core = fakeCore(), cfg = cfgOf();
  const id = (await decideInNeeds(core, cfg)).body.decision.id;
  core.cite(id, "dev-build@greystone", BUILD); core.cite(id, "dev-review@greystone", REVIEW);
  const ch = await call(decisions, core.d, cfg, { method: "POST", p: `/${id}/change`, body: { viewKey: "maya", title: "Importer database: Postgres", decision: "Postgres everywhere.", reason: "Parity with production." }, who: { ...viewer, actorEntityId: "ada" } });
  assert.equal(ch.code, 200, JSON.stringify(ch.body)); assert.equal(ch.body.outcome, "changed");
  const nu = ch.body.decision;
  assert.equal(nu.replaces, id); assert.equal(nu.decidedBy.name, "Ada", "the verified actor is recorded, not the viewed person");
  assert.deepEqual(ch.body.told, { told: 1, missed: 0 }, "the open row is told; the done one isn't");
  const note = core.posts.find((x) => x.b?.verb === "annotate");
  assert.equal(note.b.qitemId, BUILD);
  assert.equal(note.b.annotation, NOTICE.changed({ title: "Importer database: SQLite", id }, nu, "Ada"));
  // The agent working that row is actually told: a queue row from the person, which Core delivers to its terminal (an annotate alone
  // reaches no one). The done row's owner gets nothing.
  const sent = core.posts.filter((x) => x.p === "/api/queue/create");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].b.destinationSession, "dev-build@greystone"); assert.equal(sent[0].b.sourceSession, "ada@external", "from the verified actor");
  assert.equal(sent[0].b.summary, "Decision changed: Importer database: Postgres");
  assert.ok(sent[0].b.body.startsWith(note.b.annotation)); assert.match(sent[0].b.body, new RegExp(`Your open row ${BUILD} \\("Importer tests"\\) cited it`));
  assert.deepEqual(sent[0].b.tags, ["project:importer", "decision-notice"]);
  const list = (await call(decisions, core.d, cfg, { p: "/" })).body.decisions;
  assert.deepEqual(list.map((x) => [x.id, x.status]), [[nu.id, "active"], [id, "changed"]]);
  assert.equal(list[1].replacedBy, nu.id);
  const one = await call(decisions, core.d, cfg, { p: `/${nu.id}` });
  assert.deepEqual(one.body.decision.history.map((h) => h.id), [nu.id, id]);
  // A changed one can't be changed again; the newer one is the one to change.
  const again = await call(decisions, core.d, cfg, { method: "POST", p: `/${id}/change`, body: { viewKey: "maya", decision: "x" } });
  assert.equal(again.code, 409);
});

test("Retire archives it: it reads retired, citing open rows are told, and agents no longer get it", async () => {
  const core = fakeCore(), cfg = cfgOf();
  const id = (await decideInNeeds(core, cfg)).body.decision.id;
  core.cite(id, "dev-build@greystone", BUILD);
  const r = await call(decisions, core.d, cfg, { method: "POST", p: `/${id}/retire`, body: { viewKey: "maya" } });
  assert.equal(r.code, 200); assert.equal(r.body.outcome, "retired"); assert.deepEqual(r.body.told, { told: 1, missed: 0 });
  assert.equal(core.posts.find((x) => x.b?.verb === "annotate").b.annotation, NOTICE.retired({ title: "Importer database: SQLite", id }, "Maya"));
  const sent = core.posts.filter((x) => x.p === "/api/queue/create");
  assert.deepEqual(sent.map((x) => [x.b.destinationSession, x.b.summary]), [["dev-build@greystone", "Decision retired: Importer database: SQLite"]]);
  assert.equal((await call(decisions, core.d, cfg, { p: "/" })).body.decisions[0].status, "retired");
  // Who retired it is kept in Core (a decline by the person, since archive records nobody) and shown on the detail.
  const one = (await call(decisions, core.d, cfg, { p: `/${id}` })).body.decision;
  assert.equal(one.retiredBy, "Maya"); assert.ok(one.retiredAt);
  assert.equal(one.cited, 1, "the retirement record isn't a citation");
  assert.deepEqual((await call(decisions, core.d, cfg, { p: "/agent/dev-build@greystone" })).body.decisions, []);
});

test("an agent's decisions: Standing ones covering its open work or rig, plus any it cited; one-time ones only when cited", async () => {
  const core = fakeCore(), cfg = cfgOf();
  const id = (await decideInNeeds(core, cfg)).body.decision.id;   // Standing, scope project:importer
  // A one-time decision in the same project: not inherited, but listed for the agent that cited it.
  const one = await writeRecord(core.d, { title: "v0.4 release notes: publish", decision: "Publish them.", kind: "one-time", "decided-by": "Maya", at: "2026-11-23T04:40:00Z", source: DONE_ROW, project: "importer" }, "maya@external");
  assert.equal(one.ok, true);
  core.cite(one.id, "dev-review@greystone", REVIEW);
  const build = (await call(decisions, core.d, cfg, { p: "/agent/dev-build@greystone" })).body;
  assert.deepEqual(build.decisions.map((x) => [x.id, x.uses]), [[id, ["scope"]]], "its open row is in project importer");
  // dev-review has no open work in project importer, so the project's Standing decision isn't its to inherit; it cited the one-time one.
  const review = (await call(decisions, core.d, cfg, { p: "/agent/dev-review@greystone" })).body;
  assert.deepEqual(review.decisions.map((x) => [x.id, x.uses]), [[one.id, ["cited"]]]);
  assert.ok(review.decisions[0].lastCitedAt);
  const stranger = (await call(decisions, core.d, cfg, { p: "/agent/ops@elsewhere" })).body;
  assert.deepEqual(stranger.decisions, []);
});

test("two decisions with the same title in one minute get separate ids; a retried write is the same record, not a second", async () => {
  const core = fakeCore();
  const input = { title: "Importer database: SQLite", decision: "SQLite.", kind: "one-time", "decided-by": "Maya", at: "2026-11-23T04:41:00Z", source: ASK };
  const a = await writeRecord(core.d, input, "maya@external");
  const again = await writeRecord(core.d, input, "maya@external");
  const b = await writeRecord(core.d, { ...input, decision: "Postgres." }, "maya@external");
  assert.equal(again.id, a.id, "the same body under the same id is the earlier write");
  assert.equal(b.id, `${a.id}-2`, "Core answered the taken id with the old item, so the writer took the next suffix");
  assert.equal(core.stream.length, 2);
});

test("nothing invalid reaches Core: a bad record is refused before any write", async () => {
  const core = fakeCore();
  const r = await writeRecord(core.d, { title: "", decision: "x", kind: "one-time", "decided-by": "Maya", at: "2026-11-23T04:41:00Z" }, "maya@external");
  assert.equal(r.ok, false); assert.equal(core.posts.length, 0);
});

test("an update or an answer on another machine writes no record; a Decide's answer stands even when Decisions can't be saved", async () => {
  const core = fakeCore();
  assert.equal((await recordFromAnswer(core.d, { it: { id: ASK, ask: { intent: "update" } }, choices: {}, person: { entityId: "maya" }, name: "Maya", actor: "maya@external" })).ok, false);
  // Core refusing the emit: the answer is still recorded, and the response says the decision wasn't saved.
  const cfg = cfgOf(), post = core.d.post;
  core.d.post = async (p, b) => (p === "/api/stream/emit" ? { status: 500, body: null } : post(p, b));
  const r = await decideInNeeds(core, cfg);
  assert.equal(r.body.outcome, "recorded"); assert.equal(r.body.decision, undefined); assert.match(r.body.decisionWhy, /didn't save/);
});

test("Change and Retire need no pick: anyone admitted retires, recorded by who they are; a stale view does nothing", async () => {
  const core = fakeCore(), cfg = cfgOf();
  const id = (await decideInNeeds(core, cfg)).body.decision.id;
  const before = core.posts.length;
  assert.equal((await call(decisions, core.d, cfg, { method: "POST", p: `/${id}/retire`, body: { viewKey: "ada" } })).code, 409);
  assert.equal(core.posts.length, before, "a stale view: nothing sent");
  const visitor = { owner: true, actorEntityId: null, actorLocal: false, admittedEmail: "visitor@example.com" };
  const r = await call(decisions, core.d, cfg, { method: "POST", p: `/${id}/retire`, body: { viewKey: null }, who: visitor });
  assert.equal(r.code, 200, JSON.stringify(r.body)); assert.equal(r.body.decision.retiredBy, "visitor@example.com", "who retired it is the email they signed in with");
  assert.ok(core.posts.length > before);
});

test("behind a door, someone admitted with no person and no email who views as Maya: the decision never names Maya", async () => {
  const core = fakeCore(), cfg = cfgOf();
  const id = (await decideInNeeds(core, cfg)).body.decision.id;
  const visitor = { owner: true, entityId: "maya", viewEntityId: "maya", name: "Maya", people: [{ id: "maya", name: "Maya" }], actorEntityId: null, actorSession: null, actorLocal: false };
  const r = await call(decisions, core.d, cfg, { method: "POST", p: `/${id}/retire`, body: { viewKey: "maya" }, who: visitor });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  assert.equal(r.body.decision.retiredBy, "Someone signed in to this Studio");
  assert.notEqual(r.body.decision.retiredBy, "Maya");
});

// Behind a door, a visitor with no person of their own changes or retires with no decider id, as a Decide already does: never this
// computer's person (human@host), whose id the record would otherwise carry beside "Someone signed in to this Studio" or the visitor's email.
test("behind a door, a visitor with no person changes or retires a decision with no decider id, never this computer's person", async () => {
  const core = fakeCore(), cfg = cfgOf();
  const id = (await decideInNeeds(core, cfg)).body.decision.id;
  const visitor = { owner: true, actorEntityId: null, actorSession: null, actorLocal: false, admittedEmail: "visitor@example.com" };
  const ch = await call(decisions, core.d, cfg, { method: "POST", p: `/${id}/change`, body: { viewKey: null, title: "Importer database: Postgres", decision: "Postgres everywhere.", reason: "Parity." }, who: visitor });
  assert.equal(ch.code, 200, JSON.stringify(ch.body));
  const rec = JSON.parse(core.stream.find((x) => x.streamItemId === ch.body.decision.id).body);
  assert.ok(!rec["decided-by-id"] && !rec.decidedBy?.entityId, `no decider id: ${JSON.stringify(rec.decidedBy ?? rec["decided-by-id"])}`);
  assert.doesNotMatch(JSON.stringify(rec), /human@host/, "never this computer's person");
  assert.equal(rec.decidedBy?.name ?? rec["decided-by"], "visitor@example.com", "who decided is the email they signed in with");
  const rt = await call(decisions, core.d, cfg, { method: "POST", p: `/${ch.body.decision.id}/retire`, body: { viewKey: null }, who: visitor });
  assert.equal(rt.code, 200, JSON.stringify(rt.body));
  assert.ok(!core.stream.some((x) => /human@host/.test(String(x.body ?? ""))), "no stored record carries this computer's person");
});

// Keep Studio light on the daemon: Work's count reads no actions, and screens within CACHE_MS share one set of reads.
test("light on the daemon: the count reads only the list; screens share the reads; a write drops the cache", async () => {
  const core = fakeCore(), cfg = cfgOf();
  const id = (await decideInNeeds(core, cfg)).body.decision.id;
  const reads = [], d = Object.assign(async (p) => { reads.push(new URL(p, "http://d").pathname); return core.d(p); }, { post: core.d.post });
  const n = (p) => reads.filter((x) => x === p).length;
  const light = await call(decisions, d, cfg, { p: "/?light=1" });
  assert.deepEqual(light.body, { ok: true, active: 1 });
  assert.equal(n("/api/stream/list"), 1); assert.equal(n(`/api/stream/${id}/actions`), 0, "the count reads no actions");
  await call(decisions, d, cfg, { p: "/" }); await call(decisions, d, cfg, { p: "/agent/dev-build@greystone" }); await call(decisions, d, cfg, { p: "/" });
  assert.equal(n("/api/stream/list"), 1, "one list read serves the count, the list and the agent column");
  assert.equal(n(`/api/stream/${id}/actions`), 1, "one actions read per decision, shared");
  // Change reads fresh and drops the cache, so the next screen sees the new decision at once.
  const ch = await call(decisions, d, cfg, { method: "POST", p: `/${id}/change`, body: { viewKey: "maya", decision: "Postgres." } });
  assert.equal(ch.code, 200);
  const after = await call(decisions, d, cfg, { p: "/" });
  assert.deepEqual(after.body.decisions.map((x) => x.status), ["active", "changed"]);
});

// Option B (on the measured cost): citations are read only for the loaded rows, 50 at a time.
test("option B: the list loads the newest 50 with their citations, then the next page; the agent column reads at most 50", async () => {
  const core = fakeCore(), cfg = cfgOf();
  for (let i = 0; i < 120; i++) {
    const w = await writeRecord(core.d, { title: `Topic ${i}: choice`, decision: "Choice.", kind: "standing", "decided-by": "Maya", at: new Date(Date.UTC(2026, 10, 23, 0, i)).toISOString(), source: BUILD, project: "importer" }, "maya@external");
    assert.equal(w.ok, true);
  }
  const reads = [], d = Object.assign(async (p) => { reads.push(new URL(p, "http://d").pathname); return core.d(p); }, { post: core.d.post });
  const actions = () => reads.filter((x) => /^\/api\/stream\/[^/]+\/actions$/.test(x)).length;
  const first = (await call(decisions, d, cfg, { p: "/" })).body;
  assert.equal(first.decisions.length, 50); assert.equal(first.total, 120); assert.equal(first.more, true); assert.equal(first.activeTotal, 120);
  assert.equal(first.decisions[0].title, "Topic 119: choice", "newest first");
  assert.equal(actions(), 50, "citations read for the loaded rows only");
  const last = (await call(decisions, d, cfg, { p: "/?from=100" })).body;
  assert.deepEqual([last.decisions.length, last.from, last.more], [20, 100, false]);
  assert.equal(last.decisions.at(-1).title, "Topic 0: choice");
  reads.length = 0; const { invalidateDecisions } = await import("../server/places/lib/decisions.mjs"); invalidateDecisions();
  const agent = (await call(decisions, d, cfg, { p: "/agent/dev-build@greystone" })).body;
  assert.ok(actions() <= 50, `the agent column read ${actions()} actions`);
  assert.equal(agent.decisions.length, 120, "Standing ones covering its work are all listed (no citations needed for that)");
});

// On a real Studio Work never showed the Decisions count. The host hands a place its path WITHOUT the query
// (url.pathname), so '?light=1' never reached the decisions server: Work got the whole list (with one actions read per decision) and no
// 'active'. Through the real host this time.
test("through the host: Work's count (?light=1) gets 'active' and reads no actions", async (t) => {
  const core = fakeCore(), cfg0 = cfgOf();
  const id = (await decideInNeeds(core, cfg0)).body.decision.id;
  const reads = [];
  const cfg = { port: 0, origins: [], daemon: "http://daemon.invalid", bearer: "", owner: { name: "Maya" }, person: "maya",
    people: {}, roots: {}, appsRoot: null, dataDir: cfg0.dataDir };
  const handler = await createHost(cfg, {
    fetchImpl: async (u) => {
      const url = new URL(String(u)); reads.push(url.pathname);
      if (url.pathname === "/api/humans" || url.pathname.startsWith("/api/gateway/humans")) return new Response(JSON.stringify({ humans: [{ entityId: "maya", displayName: "Maya" }] }));
      const r = await core.d(url.pathname + url.search);
      return new Response(JSON.stringify(r.body), { status: r.status });
    },
    accessGate: null,
    places: { decisions },
  });
  const server = http.createServer(handler); await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close()); cfg.port = server.address().port;
  const light = await (await fetch(`http://127.0.0.1:${cfg.port}/api/places/decisions/?light=1`)).json();
  assert.deepEqual(light, { ok: true, active: 1 }, "the count, not the list");
  assert.equal(reads.filter((p) => p === `/api/stream/${id}/actions`).length, 0, "the count reads no actions");
});

test("the host lets a place create only a decision notice: tagged decision-notice, with one of its two summaries", async (t) => {
  const creates = [], results = [];
  const cfg = { port: 0, origins: [], daemon: "http://daemon.invalid", bearer: "", owner: { name: "Maya" }, person: "maya",
    people: {}, roots: {}, appsRoot: null, dataDir: null };
  const tries = [
    { tags: ["decision-notice"], summary: "Decision changed: Importer database: Postgres" },
    { tags: ["project:importer", "decision-notice"], summary: "Decision retired: Importer database: SQLite" },
    { tags: ["project:importer"], summary: "Decision changed: x" },
    { tags: ["decision-notice"], summary: "Deploy to production" },
    { summary: "Decision changed: x" },
  ];
  const handler = await createHost(cfg, {
    fetchImpl: async (u, init) => {
      const url = new URL(String(u));
      if (url.pathname === "/api/queue/create") { creates.push(JSON.parse(init.body)); return new Response(JSON.stringify({ qitemId: "q" }), { status: 201 }); }
      return new Response(JSON.stringify({ humans: [{ entityId: "maya", displayName: "Maya" }] }));
    },
    accessGate: null,
    places: { probe: async (_req, _res, args) => {
      for (const b of tries) results.push((await args.daemon.post("/api/queue/create", { destinationSession: "a@b", body: "x", ...b })).status);
      return args.json(200, { ok: true });
    } },
  });
  const server = http.createServer(handler); await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close()); cfg.port = server.address().port;
  await fetch(`http://127.0.0.1:${cfg.port}/api/places/probe/`);
  assert.deepEqual(results, [201, 201, 403, 403, 403]);
  assert.deepEqual(creates.map((b) => b.summary), [tries[0].summary, tries[1].summary]);
});

// Real agents say it in their notes on the row (`rig queue update --note`), not in its body or resolution, so every
// citation on a real Studio read "(no sentence names it)".
test("cited in: the citing agent's sentence is found in its own notes on the row", async () => {
  const core = fakeCore(), cfg = cfgOf();
  const id = (await decideInNeeds(core, cfg)).body.decision.id;
  const NOTED = "qitem-20261123045800-eeeeeeee";
  core.rows.set(NOTED, { qitemId: NOTED, summary: "CI job", body: "Write the CI job.", state: "blocked", destinationSession: "dev-ci@greystone", sourceSession: "lead@greystone", tags: ["project:importer"],
    notes: [{ by: "lead@greystone", text: "created" }, { by: "someone@greystone", text: "Mentions Importer database: SQLite but isn't the agent." },
      { by: "dev-ci@greystone", text: "Wrote ci/test-db.yml. The job uses SQLite, per Importer database: SQLite. Waiting on Maya." }] });
  core.cite(id, "dev-ci@greystone", NOTED);
  const one = await call(decisions, core.d, cfg, { p: `/${id}` });
  assert.deepEqual(one.body.decision.citedIn.map((c) => [c.agent, c.sentence]), [["dev-ci@greystone", "The job uses SQLite, per Importer database: SQLite."]]);
});

// A lead's body, a resolution someone else closed with, an answer or another agent's note can name the decision: none is the citing
// agent's words, so none is shown under its name; with no words of its own, the page's neutral line is shown.
test("cited in: only the citing agent's own words are its sentence, never the lead's body, another's resolution or another agent's note", async () => {
  const core = fakeCore(), cfg = cfgOf();
  const id = (await decideInNeeds(core, cfg)).body.decision.id;
  const MIXED = "qitem-20261123045900-ffffffff", NONE = "qitem-20261123045901-abababab";
  core.rows.set(MIXED, { qitemId: MIXED, summary: "CI job", body: "Use Importer database: SQLite for this job.", state: "in-progress", destinationSession: "dev-ci@greystone", sourceSession: "lead@greystone", tags: ["project:importer"],
    notes: [{ by: "lead@greystone", text: "created", state: "pending" }, { by: "dev-ci@greystone", text: "The job uses SQLite, per Importer database: SQLite.", state: "in-progress" },
      { by: "someone@greystone", text: "Also on Importer database: SQLite, someone else.", state: "in-progress" }, { by: "lead@greystone", text: "Lead again: Importer database: SQLite stands.", state: "in-progress" }] });
  core.rows.set(NONE, { qitemId: NONE, summary: "Docs", body: "Write it up per Importer database: SQLite.", resolution: "Closed by the lead per Importer database: SQLite.", state: "done",
    answers: [{ text: "An answer naming Importer database: SQLite." }], destinationSession: "dev-docs@greystone", sourceSession: "lead@greystone", tags: [],
    notes: [{ by: "lead@greystone", text: "created", state: "pending" }, { by: "dev-docs@greystone", text: "Working on it.", state: "in-progress" }, { by: "lead@greystone", state: "done" }] });
  core.cite(id, "dev-ci@greystone", MIXED); core.cite(id, "dev-docs@greystone", NONE);
  const one = await call(decisions, core.d, cfg, { p: `/${id}` });
  const by = Object.fromEntries(one.body.decision.citedIn.map((c) => [c.agent, c.sentence]));
  assert.equal(by["dev-ci@greystone"], "The job uses SQLite, per Importer database: SQLite.", "its own note, not the lead's body or a later note by others");
  assert.equal(by["dev-docs@greystone"] ?? null, null, "no words of its own: no sentence, so the page shows its neutral line");
});

// A resolution isn't proof of who wrote it: a later note keeps the row's closed state under its own author, and a reopened row's resolution
// keeps the earlier closer's words ahead of the new outcome.
test("cited in: a lead's resolution is never the citing agent's sentence, after the agent's own closed-state note or after a reopen it closed", async () => {
  const core = fakeCore(), cfg = cfgOf();
  const id = (await decideInNeeds(core, cfg)).body.decision.id;
  const NOTED = "qitem-20261123050000-cdcdcdcd", REOPENED = "qitem-20261123050001-efefefef";
  core.rows.set(NOTED, { qitemId: NOTED, summary: "Fixtures", body: "Fix the fixtures.", resolution: "Closed per Importer database: SQLite.", state: "done", destinationSession: "dev-fx@greystone", sourceSession: "lead@greystone", tags: [],
    notes: [{ by: "lead@greystone", text: "created", state: "pending" }, { by: "lead@greystone", state: "done" }, { by: "dev-fx@greystone", text: "Read the result.", state: "done" }] });
  core.rows.set(REOPENED, { qitemId: REOPENED, summary: "Seeds", body: "Seed the data.", resolution: "Closed per Importer database: SQLite.\nReopened and finished: seeded.", state: "done", destinationSession: "dev-seed@greystone", sourceSession: "lead@greystone", tags: [],
    notes: [{ by: "lead@greystone", text: "created", state: "pending" }, { by: "lead@greystone", state: "done" }, { by: "lead@greystone", text: "reopened", state: "pending" },
      { by: "dev-seed@greystone", text: "Seeded it.", state: "done" }] });
  core.cite(id, "dev-fx@greystone", NOTED); core.cite(id, "dev-seed@greystone", REOPENED);
  const one = await call(decisions, core.d, cfg, { p: `/${id}` });
  const by = Object.fromEntries(one.body.decision.citedIn.map((c) => [c.agent, c.sentence ?? null]));
  assert.deepEqual(by, { "dev-fx@greystone": null, "dev-seed@greystone": null }, "neither gets the lead's resolution: the page shows its neutral line");
});

// In a walk, one agent that cited again on the same row filled Cited in with the same line 50 times, and pushed the other agents' citations
// out of the newest 50.
test("cited in: one entry per agent and row, at its latest citation; the rest counted are other citations, not repeats", async () => {
  const core = fakeCore(), cfg = cfgOf();
  const id = (await decideInNeeds(core, cfg)).body.decision.id;
  core.cite(id, "dev-review@greystone", REVIEW);
  for (let i = 0; i < 60; i++) core.cite(id, "dev-build@greystone", BUILD);
  core.cite(id, "dev-review@greystone", BUILD);
  const one = await call(decisions, core.d, cfg, { p: `/${id}` });
  assert.deepEqual(one.body.decision.citedIn.map((c) => [c.agent, c.qitemId]), [["dev-review@greystone", REVIEW], ["dev-build@greystone", BUILD], ["dev-review@greystone", BUILD]]);
  assert.equal(one.body.decision.citedMore, undefined, "nothing is hidden: three distinct citations");
  assert.equal(one.body.decision.cited, 62, "the count is still every act");
});

test("cited in: a long sentence is cut at a word and marked, never mid-word", () => {
  const long = `Following Importer database: SQLite, I ${"rewrote the fixtures, ".repeat(30)}and the noticeboard.`;
  const out = clip(long);
  assert.ok(out.length <= 400, String(out.length));
  assert.match(out, / (rewrote|the|fixtures)…$/, out.slice(-30));
  assert.equal(clip("Short, per Importer database: SQLite."), "Short, per Importer database: SQLite.");
  assert.match(clip("x".repeat(500)), /^x{399}…$/, "one long word is cut at the limit");
  // A surrogate pair across the cut is never split: the cut backs off one unit, still within 400 units, and the result is well-formed.
  const split = clip("x".repeat(398) + "😀" + " tail".repeat(5));
  assert.equal(split, "x".repeat(398) + "…");
  assert.ok(split.length <= 400 && split.isWellFormed());
  const whole = clip("x".repeat(397) + "😀" + "y".repeat(20));
  assert.equal(whole, "x".repeat(397) + "😀" + "…", "a pair wholly inside the cut stays");
  const emoji = clip("😀".repeat(300));
  assert.ok(emoji.isWellFormed() && emoji.length <= 400 && emoji.endsWith("…"), "a long run of emoji leaves no half pair");
});

test("a write that doesn't name the view it was made from is refused, like a stale one; nothing changes", async () => {
  const core = fakeCore(), cfg = cfgOf();
  const id = (await decideInNeeds(core, cfg)).body.decision.id;
  const before = core.posts.length;
  for (const body of [{ decision: "Postgres." }, { viewKey: "ada", decision: "Postgres." }, { viewKey: null, decision: "Postgres." }]) {
    const r = await call(decisions, core.d, cfg, { method: "POST", p: `/${id}/change`, body });
    assert.equal(r.code, 409, JSON.stringify(body)); assert.equal(r.body.outcome, "changed");
  }
  assert.equal((await call(decisions, core.d, cfg, { method: "POST", p: `/${id}/retire`, body: {} })).code, 409);
  assert.equal(core.posts.length, before, "no write reached Core");
  assert.equal((await call(decisions, core.d, cfg, { p: `/${id}` })).body.decision.status, "active");
});

test("a proposed topic (or template) is completed by the person's answer; a full proposed title is kept when it was the answer, else takes the answer", async () => {
  const core = fakeCore();
  const it = (body) => ({ id: ASK, title: "Importer retry policy?", from: { address: "builder@importer" }, body, ask: { intent: "decision", questions: [] }, project: "importer" });
  const r1 = await recordFromAnswer(core.d, { it: it("Need a call. Decision title: Importer retry policy: <attempts> tries. Standing: yes"), text: "5 tries, exponential from 30s", edit: { kind: "standing", reach: "project" }, person: { entityId: "maya" }, name: "Maya", actor: "maya@external" });   // the card sends the kind it showed (and its reach) (the inline proposal's, proposalOf's test)
  assert.equal(r1.ok, true, JSON.stringify(r1)); assert.equal(r1.decision.title, "Importer retry policy: 5 tries, exponential from 30s"); assert.equal(r1.decision.kind, "standing");
  const r2 = await recordFromAnswer(core.d, { it: it("Decision title: Importer retry policy: 3 tries\nStanding: no"), text: "3 tries", person: { entityId: "maya" }, name: "Maya", actor: "maya@external", now: Date.now() + 120e3 });
  assert.equal(r2.decision.title, "Importer retry policy: 3 tries"); assert.equal(r2.decision.kind, "one-time");
  // The card sends the proposal back as the title when the person leaves it; a title they changed is theirs.
  const r3 = await recordFromAnswer(core.d, { it: it("Decision title: Importer retry policy. Standing: yes"), text: "5 tries", edit: { title: "Importer retry policy", kind: "standing", reach: "project" }, person: { entityId: "maya" }, name: "Maya", actor: "maya@external", now: Date.now() + 240e3 });
  assert.equal(r3.decision.title, "Importer retry policy: 5 tries");
  const r4 = await recordFromAnswer(core.d, { it: it("Decision title: Importer retry policy. Standing: yes"), text: "5 tries", edit: { title: "Import retries: five", kind: "standing", reach: "project" }, person: { entityId: "maya" }, name: "Maya", actor: "maya@external", now: Date.now() + 360e3 });
  assert.equal(r4.decision.title, "Import retries: five");
  // A full proposed title answered otherwise was saved as proposed ("Workspace scripts: Node" with
  // decision "Python"). The card sends the proposal back unchanged; the record takes its topic and the answer given.
  const r5 = await recordFromAnswer(core.d, { it: { ...it("Decision title: Workspace scripts: Node\nStanding: yes"), title: "Workspace scripts: Node or Python?", ask: { intent: "decision", questions: [{ id: "q", question: "Which?", options: [{ id: "n", label: "Node" }, { id: "p", label: "Python" }] }] } }, choices: { q: "p" }, edit: { title: "Workspace scripts: Node", kind: "standing", reach: "project" }, person: { entityId: "maya" }, name: "Maya", actor: "maya@external", now: Date.now() + 480e3 });
  assert.equal(r5.decision.title, "Workspace scripts: Python"); assert.equal(r5.decision.decision, "Python");
});

// A Standing decision applies to the whole mission unless the person picks otherwise, a one-time
// one keeps the ask's tags, and the reach can be changed later within the ask's area, by the real names.
function sliceAsk(core) {
  const r = core.rows.get(ASK);
  core.rows.set(ASK, { ...r, tags: ["project:importer", "mission:cli", "slice:s2-cli"] });
}
function projectFiles(cfg) {
  const root = cfg.roots.work, m = path.join(root, "importer", "missions", "cli");
  fs.mkdirSync(path.join(m, "slices", "s2-cli"), { recursive: true });
  fs.writeFileSync(path.join(root, "importer", "project.yaml"), "schema: openrig.project/v0alpha1\nkind: project\nmetadata:\n  id: importer\n  name: Importer\n");
  fs.writeFileSync(path.join(m, "mission.yaml"), "apiVersion: openrig.mission/v0alpha1\nmetadata:\n  id: cli\nslices:\n  - ref: s2-cli\n");
  fs.writeFileSync(path.join(m, "SPEC.md"), "---\ntitle: Command line\n---\n# Command line\n");
  fs.writeFileSync(path.join(m, "slices", "s2-cli", "SPEC.md"), "---\ntitle: Import from a file\n---\n# Import from a file\n");
}
const recOf = (core, id) => JSON.parse(core.stream.find((s) => s.streamItemId === id).body);

test("a Standing Decide applies to the whole mission by default; the person can pick the slice or the project; one-time keeps the ask's tags", async () => {
  for (const [decision, scope] of [[undefined, { project: "importer", mission: "cli", rig: "greystone" }],
    [{ reach: "slice" }, { project: "importer", mission: "cli", slice: "s2-cli", rig: "greystone" }],
    [{ reach: "project" }, { project: "importer", rig: "greystone" }],
    [{ kind: "one-time", reach: "project" }, { project: "importer", mission: "cli", slice: "s2-cli", rig: "greystone" }]]) {
    const core = fakeCore(), cfg = cfgOf(); sliceAsk(core);
    const r = await decideInNeeds(core, cfg, decision);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    const rec = recOf(core, r.body.decision.id);
    assert.deepEqual(rec.scope, scope, JSON.stringify(decision));
    assert.deepEqual(rec.askedIn, { project: "importer", mission: "cli", slice: "s2-cli" }, "the ask's whole area is kept");
  }
});

test("the detail says where it applies by the real names; changing only that keeps the decision, moves the scope and tells citers", async () => {
  const core = fakeCore(), cfg = cfgOf(); sliceAsk(core); projectFiles(cfg);
  const id = (await decideInNeeds(core, cfg)).body.decision.id;
  core.cite(id, "dev-build@greystone", BUILD);
  const one = await call(decisions, core.d, cfg, { p: `/${id}` });
  assert.equal(one.body.decision.reach, "mission");
  assert.deepEqual(one.body.decision.reaches, ["slice", "mission", "project"]);
  assert.deepEqual(one.body.decision.names, { project: "Importer", mission: "Command line", slice: "Import from a file" });
  const names = await call(decisions, core.d, cfg, { p: "/names?project=importer&mission=cli&slice=s2-cli" });
  assert.deepEqual(names.body.names, one.body.decision.names, "the card reads the same names");
  assert.equal((await call(decisions, core.d, cfg, { p: "/names?project=../x" })).code, 400);
  const same = await call(decisions, core.d, cfg, { method: "POST", p: `/${id}/change`, body: { viewKey: "maya", reach: "mission" } });
  assert.equal(same.code, 400); assert.equal(same.body.why, "It already applies there.");
  const ch = await call(decisions, core.d, cfg, { method: "POST", p: `/${id}/change`, body: { viewKey: "maya", reach: "project" } });
  assert.equal(ch.code, 200, JSON.stringify(ch.body));
  const nu = recOf(core, ch.body.decision.id), old = recOf(core, id);
  assert.equal(nu.replaces, id);
  assert.deepEqual([nu.title, nu.decision, nu.kind, nu.reason], [old.title, old.decision, old.kind, old.reason], "the decision itself is unchanged");
  assert.deepEqual(nu.scope, { project: "importer", rig: "greystone" });
  assert.deepEqual(nu.askedIn, old.askedIn, "the area is kept, so it can be narrowed again");
  assert.deepEqual(ch.body.told, { told: 1, missed: 0 }, "the open citing row is told it changed");
  const back = await call(decisions, core.d, cfg, { method: "POST", p: `/${ch.body.decision.id}/change`, body: { viewKey: "maya", reach: "slice" } });
  assert.deepEqual(recOf(core, back.body.decision.id).scope, { project: "importer", mission: "cli", slice: "s2-cli", rig: "greystone" });
});

test("a one-time decision, or work with no project, offers no reach and refuses one", async () => {
  const core = fakeCore(), cfg = cfgOf(); sliceAsk(core);
  const id = (await decideInNeeds(core, cfg, { kind: "one-time" })).body.decision.id;
  const one = await call(decisions, core.d, cfg, { p: `/${id}` });
  assert.equal(one.body.decision.reach, undefined); assert.equal(one.body.decision.names, undefined);
  const ch = await call(decisions, core.d, cfg, { method: "POST", p: `/${id}/change`, body: { viewKey: "maya", reach: "project" } });
  assert.equal(ch.code, 400); assert.equal(ch.body.why, "It can't apply there.");
});

// A Withdraw is the person taking the question back; nobody decided,
// so it never becomes a decision record, however it reaches Core (an annotate, or mission control's answer 'Declined by <person>: …' with
// a 'wd-' operation id). Only Needs you's answer route writes records (decide), and Withdraw is its own route.
test("a Withdraw writes no decision record, whichever way it reaches Core", async () => {
  const core = fakeCore(), cfg = cfgOf();
  const items = await call(needs, core.d, cfg, { p: "/items" });
  const it = items.body.items.find((i) => i.id === ASK);
  assert.ok(it, "the ask is in Needs you");
  const r = await call(needs, core.d, cfg, { method: "POST", p: "/layer", body: { id: ASK, layer: "withdrawn", reason: "Not needed any more.", viewKey: "maya" } });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  assert.ok(core.posts.some((x) => x.p === "/api/mission-control/action" && ["annotate", "answer"].includes(x.b?.verb) && x.qitemId !== null), "the Withdraw really reached Core");
  assert.equal(core.stream.length, 0, "nothing emitted to the stream");
  assert.ok(!core.posts.some((x) => x.p === "/api/stream/emit"), "no decision write was attempted");
  const list = await call(decisions, core.d, cfg, { p: "/" });
  assert.deepEqual(list.body.decisions ?? [], []);
});

// At the server too: a Standing decision is never saved unless the person chose it. An answer that sends no kind
// (a quick path, a script) is a one-time record even when the asker proposed "Standing: yes"; the proposal's title is still used.
test("an answer that says no kind saves a one-time decision, whatever the asker proposed", async () => {
  const core = fakeCore(), cfg = cfgOf();
  const r = await decideInNeeds(core, cfg, null);
  assert.equal(r.code, 200); assert.equal(r.body.outcome, "recorded");
  const item = core.stream.find((s) => s.streamItemId === r.body.decision.id);
  const rec = JSON.parse(item.body);
  assert.equal(rec.kind, "one-time"); assert.equal(rec.title, "Importer database: SQLite", "the proposed title still stands");
  assert.ok(item.hintTags.includes("one-time") && !item.hintTags.includes("standing"), JSON.stringify(item.hintTags));
});


// On the path agents take: Core's messaging skill tags nothing, so an ask can carry no work tags of its own. Its area is
// the asker's open work (decision-area.mjs): the record reaches that mission, and the card's names route names it.
import { _resetAskerAreas } from "../server/places/lib/decision-area.mjs";
const SIB = "qitem-20261123044000-eeeeeeee";
function untaggedAsk(core, asksOwnRows) {
  _resetAskerAreas();
  core.rows.set(ASK, { ...core.rows.get(ASK), tags: [] });
  for (const [i, tags] of asksOwnRows.entries())
    core.rows.set(`${SIB.slice(0, -1)}${i}`, { qitemId: `${SIB.slice(0, -1)}${i}`, summary: "Set up the importer tests", state: "in-progress", destinationSession: "dev-review@greystone", sourceSession: "lead@greystone", tags, tsUpdated: "2026-11-23T04:40:00Z" });
}
test("an ask with no work tags: a Standing Decide reaches the mission of the asker's own open work, and keeps that area", async () => {
  const core = fakeCore(), cfg = cfgOf();
  untaggedAsk(core, [["project:importer", "mission:m1-import", "slice:s1-tests"]]);
  const r = await decideInNeeds(core, cfg);
  assert.equal(r.code, 200); assert.equal(r.body.outcome, "recorded");
  const rec = JSON.parse(core.stream.find((s) => s.streamItemId === r.body.decision.id).body);
  assert.deepEqual([rec.scope?.project ?? rec.project, rec.scope?.mission ?? rec.mission, rec.scope?.slice ?? rec.slice], ["importer", "m1-import", undefined], JSON.stringify(rec));
  const names = await call(decisions, core.d, cfg, { p: "/names?asker=dev-review%40greystone" });
  assert.equal(names.code, 200);
  assert.deepEqual(names.body.area, { project: "importer", mission: "m1-import", slice: "s1-tests" });
  assert.deepEqual(names.body.reaches, ["slice", "mission", "project"]);
});

test("the asker's work only names an area it agrees on: two slices give the mission, two missions the project, two projects or none give no area (the rig, as before)", async () => {
  let core = fakeCore(), cfg = cfgOf();
  untaggedAsk(core, [["project:importer", "mission:m1-import", "slice:s1-tests"], ["project:importer", "mission:m1-import", "slice:s2-cli"]]);
  let names = await call(decisions, core.d, cfg, { p: "/names?asker=dev-review%40greystone" });
  assert.deepEqual(names.body.area, { project: "importer", mission: "m1-import" });
  assert.deepEqual(names.body.reaches, ["mission", "project"]);
  // Two missions of one project: their common project, never one row's mission picked at random.
  core = fakeCore(); cfg = cfgOf();
  untaggedAsk(core, [["project:importer", "mission:m1-import", "slice:s1-tests"], ["project:importer", "mission:m2-export"]]);
  names = await call(decisions, core.d, cfg, { p: "/names?asker=dev-review%40greystone" });
  assert.deepEqual(names.body.area, { project: "importer" });
  assert.deepEqual(names.body.reaches, ["project"]);
  // No open rows: no area, so the rig, as before.
  core = fakeCore(); cfg = cfgOf(); untaggedAsk(core, []);
  names = await call(decisions, core.d, cfg, { p: "/names?asker=dev-review%40greystone" });
  assert.equal(names.body.area, null);
  core = fakeCore(); cfg = cfgOf();
  untaggedAsk(core, [["project:importer", "mission:m1-import"], ["project:billing"]]);
  names = await call(decisions, core.d, cfg, { p: "/names?asker=dev-review%40greystone" });
  // no area means the asker's whole rig, and the card is told so (it shows it, with no choice).
  assert.deepEqual(names.body, { ok: true, names: { rig: "greystone" }, reaches: [], area: null, reach: "rig" });
  const r = await decideInNeeds(core, cfg);
  const rec = JSON.parse(core.stream.find((s) => s.streamItemId === r.body.decision.id).body);
  assert.equal(rec.scope?.project ?? rec.project, undefined, "no project: the rig, as before");
  // An ask that has its own tags keeps them, whatever the asker's other work says.
  core = fakeCore(); cfg = cfgOf(); _resetAskerAreas();
  core.rows.set(`${SIB}`, { qitemId: SIB, summary: "x", state: "in-progress", destinationSession: "dev-review@greystone", sourceSession: "lead@greystone", tags: ["project:billing"], tsUpdated: "2026-11-23T04:40:00Z" });
  const r2 = await decideInNeeds(core, cfg);
  const rec2 = JSON.parse(core.stream.find((s) => s.streamItemId === r2.body.decision.id).body);
  assert.equal(rec2.scope?.project ?? rec2.project, "importer");
});

// Narrowing where a decision applies can leave a citing row outside it. That row is told so, never "follow it from now
// on"; a row still inside gets the usual notice. (Otherwise an agent told "follow" keeps citing a decision that no longer
// covers its slice.)
test("a change of where it applies tells each open citing row what it means for ITS work: outside, not 'follow it'", async () => {
  const core = fakeCore(), cfg = cfgOf();
  core.rows.set(ASK, { ...core.rows.get(ASK), tags: ["project:importer", "mission:m1-import", "slice:s1-tests"] });
  const S1 = "qitem-20261123045100-ffffff01", S2 = "qitem-20261123045200-ffffff02";
  core.rows.set(S1, { qitemId: S1, summary: "Test fixtures", state: "in-progress", destinationSession: "dev-build@greystone", sourceSession: "lead@greystone", tags: ["project:importer", "mission:m1-import", "slice:s1-tests"], tsUpdated: "2026-11-23T04:51:00Z" });
  core.rows.set(S2, { qitemId: S2, summary: "CLI export", state: "in-progress", destinationSession: "dev-cli@greystone", sourceSession: "lead@greystone", tags: ["project:importer", "mission:m1-import", "slice:s2-cli"], tsUpdated: "2026-11-23T04:52:00Z" });
  const id = (await decideInNeeds(core, cfg)).body.decision.id;
  core.cite(id, "dev-build@greystone", S1); core.cite(id, "dev-cli@greystone", S2);
  const ch = await call(decisions, core.d, cfg, { method: "POST", p: `/${id}/change`, body: { viewKey: "maya", reach: "slice" } });
  assert.equal(ch.code, 200, JSON.stringify(ch.body)); assert.deepEqual(ch.body.told, { told: 2, missed: 0 });
  const nu = ch.body.decision, old = { title: "Importer database: SQLite", id };
  const sent = Object.fromEntries(core.posts.filter((x) => x.p === "/api/queue/create").map((x) => [x.b.destinationSession, x.b]));
  const notes = Object.fromEntries(core.posts.filter((x) => x.b?.verb === "annotate").map((x) => [x.b.qitemId, x.b.annotation]));
  assert.equal(sent["dev-build@greystone"].summary, "Decision changed: Importer database: SQLite", "inside: the usual notice");
  assert.equal(notes[S1], NOTICE.changed(old, nu, "Maya"));
  assert.equal(sent["dev-cli@greystone"].summary, "Decision changed: Importer database: SQLite", "the host's own notice summary (its guard allows only its two)");
  assert.equal(notes[S2], NOTICE.uncovered(old, nu, "Maya", "s1-tests"), "outside: where it applies now, and that it settles nothing on this row");
  assert.doesNotMatch(notes[S2], /from now on/);
  assert.ok(sent["dev-cli@greystone"].body.startsWith(notes[S2]));
});

// A citing row with no project tag has no known work, so a narrowing never tells it it's outside; it gets the
// plain notice (being told "this doesn't include your work" would be a guess).
test("a citing row with no work tags gets the plain notice when a decision is narrowed, never 'outside'", async () => {
  const core = fakeCore(), cfg = cfgOf();
  core.rows.set(ASK, { ...core.rows.get(ASK), tags: ["project:importer", "mission:m1-import", "slice:s1-tests"] });
  const S3 = "qitem-20261123045300-ffffff03";
  core.rows.set(S3, { qitemId: S3, summary: "Untagged work", state: "in-progress", destinationSession: "dev-misc@greystone", sourceSession: "lead@greystone", tags: [], tsUpdated: "2026-11-23T04:53:00Z" });
  const id = (await decideInNeeds(core, cfg)).body.decision.id;
  core.cite(id, "dev-misc@greystone", S3);
  const ch = await call(decisions, core.d, cfg, { method: "POST", p: `/${id}/change`, body: { viewKey: "maya", reach: "slice" } });
  assert.equal(ch.code, 200, JSON.stringify(ch.body)); assert.deepEqual(ch.body.told, { told: 1, missed: 0 });
  const note = core.posts.find((x) => x.b?.verb === "annotate" && x.b.qitemId === S3)?.b.annotation;
  assert.equal(note, NOTICE.changed({ title: "Importer database: SQLite", id }, ch.body.decision, "Maya"), "the plain notice");
});

// ---- Review follow-ups ----
const recOfId = (core, id) => JSON.parse(core.stream.find((s) => s.streamItemId === id).body);

test("a Change records the ACTOR as who decided, name and id, not the viewed person", async () => {
  const core = fakeCore(), cfg = cfgOf();
  const id = (await decideInNeeds(core, cfg)).body.decision.id;
  const ch = await call(decisions, core.d, cfg, { method: "POST", p: `/${id}/change`, body: { viewKey: "maya", decision: "Postgres." }, who: { ...viewer, actorEntityId: "ada" } });
  assert.equal(ch.code, 200, JSON.stringify(ch.body));
  assert.deepEqual(recOfId(core, ch.body.decision.id).decidedBy, { name: "Ada", entityId: "ada" });
});

test("with no work area a Standing answer reaches the rig only when the person was shown it; the page says so", async () => {
  // An untagged ask from a seat with no tagged open work: no area.
  let core = fakeCore(), cfg = cfgOf();
  core.rows.set(ASK, { ...core.rows.get(ASK), tags: [] });
  const names = await call(decisions, core.d, cfg, { p: "/names?asker=dev-review%40greystone" });
  assert.deepEqual([names.body.reach, names.body.names, names.body.reaches], ["rig", { rig: "greystone" }, []], "the card is told: the whole rig");
  const quiet = await decideInNeeds(core, cfg, { kind: "standing", reach: undefined });   // a Standing answer that didn't acknowledge the rig
  assert.equal(recOfId(core, quiet.body.decision.id).kind, "one-time", "never a reach the person wasn't shown");
  core = fakeCore(); cfg = cfgOf();
  core.rows.set(ASK, { ...core.rows.get(ASK), tags: [] });
  const shown = await decideInNeeds(core, cfg, { kind: "standing", reach: "rig" });
  const rec = recOfId(core, shown.body.decision.id);
  assert.deepEqual([rec.kind, rec.scope], ["standing", { rig: "greystone" }]);
  const one = await call(decisions, core.d, cfg, { p: `/${rec.id}` });
  assert.deepEqual([one.body.decision.reach, one.body.decision.names, one.body.decision.reaches], ["rig", { rig: "greystone" }, []], "the detail shows it, with no choice");
});

test("two Changes at the same moment leave one active replacement; the later one is told it was changed meanwhile", async () => {
  const core = fakeCore(), cfg = cfgOf();
  const id = (await decideInNeeds(core, cfg)).body.decision.id;
  const [a, b] = await Promise.all([
    call(decisions, core.d, cfg, { method: "POST", p: `/${id}/change`, body: { viewKey: "maya", title: "Importer database: Postgres", decision: "Postgres." } }),
    call(decisions, core.d, cfg, { method: "POST", p: `/${id}/change`, body: { viewKey: "maya", title: "Importer database: DuckDB", decision: "DuckDB." } })]);
  assert.deepEqual([a.code, b.code].sort(), [200, 409], `${a.code} ${b.code}`);
  const list = await call(decisions, core.d, cfg, { p: "/" });
  const actives = list.body.decisions.filter((d) => d.status === "active" && d.replaces === id);
  assert.equal(actives.length, 1, "one replacement stands");
  assert.equal(actives[0].id, (a.code === 200 ? a : b).body.decision.id);
});

test("right after a Change, the list and the new decision's page find it (the cache is dropped after the write too)", async () => {
  const core = fakeCore(), cfg = cfgOf();
  const id = (await decideInNeeds(core, cfg)).body.decision.id;
  // A read lands while the Change's emit is still in flight, and caches the list from before the write.
  const post = core.d.post;
  let emitting = null;
  core.d.post = async (p, b) => { if (p === "/api/stream/emit") { emitting = new Promise((r) => setTimeout(r, 30)); await emitting; } return post(p, b); };
  const changing = call(decisions, core.d, cfg, { method: "POST", p: `/${id}/change`, body: { viewKey: "maya", decision: "Postgres." } });
  while (!emitting) await new Promise((r) => setTimeout(r, 1));
  await call(decisions, core.d, cfg, { p: "/" });   // mid-write: caches the old list
  const ch = await changing;
  core.d.post = post;
  const page = await call(decisions, core.d, cfg, { p: `/${ch.body.decision.id}` });
  assert.equal(page.code, 200, JSON.stringify(page.body));
});

test("a multi-question ask answered over two requests records both answers, in question order", async () => {
  const core = fakeCore();
  const it = { id: ASK, title: "Importer setup", from: { address: "dev-review@greystone" }, project: "importer",
    ask: { intent: "decision", answers: { q1: "sqlite" }, questions: [{ id: "q1", question: "Database?", options: [{ id: "sqlite", label: "SQLite" }] }, { id: "q2", question: "Retries?", options: [{ id: "five", label: "5 tries" }] }] } };
  const r = await recordFromAnswer(core.d, { it, choices: { q2: "five" }, edit: { kind: "one-time" }, person: { entityId: "maya" }, name: "Maya", actor: "maya@external" });
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.decision.decision, "SQLite; 5 tries");
});

test("notices reach at most 25 citing rows (the rest counted); a detail page reads at most 50 citations (the rest counted)", async () => {
  const core = fakeCore(), cfg = cfgOf();
  const id = (await decideInNeeds(core, cfg)).body.decision.id;
  for (let i = 0; i < 60; i++) {
    const q = `qitem-20261123060000-${String(i).padStart(8, "0")}`;
    core.rows.set(q, { qitemId: q, summary: `row ${i}`, state: "in-progress", destinationSession: `dev-${i}@greystone`, sourceSession: "lead@greystone", tags: ["project:importer"], tsUpdated: "2026-11-23T06:00:00Z" });
    core.cite(id, `dev-${i}@greystone`, q);
  }
  const one = await call(decisions, core.d, cfg, { p: `/${id}` });
  assert.deepEqual([one.body.decision.cited, one.body.decision.citedIn.length, one.body.decision.citedMore], [60, 50, 10]);
  const ch = await call(decisions, core.d, cfg, { method: "POST", p: `/${id}/change`, body: { viewKey: "maya", decision: "Postgres." } });
  assert.deepEqual(ch.body.told, { told: 25, missed: 0, skipped: 35 });
});


// Through Change: a decision with no work area becomes Standing only when the page showed it reaches the whole
// rig and sent reach 'rig'; otherwise the Change is refused with the reason, never saved with a reach nobody saw.
test("via Change: making a no-area decision Standing needs reach 'rig'; with it, it applies to the rig", async () => {
  const core = fakeCore(), cfg = cfgOf();
  core.rows.set(ASK, { ...core.rows.get(ASK), tags: [] });
  const id = (await decideInNeeds(core, cfg, { kind: "one-time" })).body.decision.id;
  const quiet = await call(decisions, core.d, cfg, { method: "POST", p: `/${id}/change`, body: { viewKey: "maya", decision: "SQLite.", kind: "standing" } });
  assert.equal(quiet.code, 400); assert.match(quiet.body.why, /all of the rig's work/);
  const shown = await call(decisions, core.d, cfg, { method: "POST", p: `/${id}/change`, body: { viewKey: "maya", decision: "SQLite.", kind: "standing", reach: "rig" } });
  assert.equal(shown.code, 200, JSON.stringify(shown.body));
  assert.deepEqual([recOfId(core, shown.body.decision.id).kind, recOfId(core, shown.body.decision.id).scope], ["standing", { rig: "greystone" }]);
});

// On a local Studio the person who decides is the configured person's seat, or human@host when none is registered. The writer's own link
// to the ask row is theirs, not an agent citing it, so Cited in and the count leave it out.
for (const person of ["owner@shop", "human@host"]) {
  test(`cited in: the person's own link to the ask row isn't a citation (decided as ${person})`, async () => {
    const core = fakeCore(), cfg = cfgOf();
    const w = await writeRecord(core.d, { title: "Pages: one file", decision: "One file.", kind: "one-time", "decided-by": "Maya", at: "2026-11-23T04:40:00Z", source: ASK, project: "importer" }, person);
    assert.equal(w.ok, true);
    assert.deepEqual(core.actions.map((a) => a.readerSession), [person], "the writer linked the ask row");
    core.cite(w.id, "dev-build@greystone", BUILD);
    const one = await call(decisions, core.d, cfg, { p: `/${w.id}` });
    assert.deepEqual(one.body.decision.citedIn.map((c) => c.agent), ["dev-build@greystone"]);
    assert.equal(one.body.decision.cited, 1);
  });
}

// Opening a decision reads each citation's row for its sentence; opening it again (or its drawer) within the cache window doesn't.
test("cited in: reopening the detail reads no citation's row again", async () => {
  const core = fakeCore(), cfg = cfgOf();
  const id = (await decideInNeeds(core, cfg)).body.decision.id;
  core.cite(id, "dev-review@greystone", REVIEW);
  core.cite(id, "dev-build@greystone", BUILD);
  let rowReads = 0;
  const counted = Object.assign(async (p, ...rest) => { if (p.startsWith("/api/queue/") && (p.includes(REVIEW) || p.includes(BUILD))) rowReads++; return core.d(p, ...rest); }, core.d);
  const first = await call(decisions, counted, cfg, { p: `/${id}` });
  assert.equal(first.body.decision.citedIn.length, 2);
  const afterFirst = rowReads;
  assert.ok(afterFirst >= 2, String(afterFirst));
  const again = await call(decisions, counted, cfg, { p: `/${id}` });
  assert.deepEqual(again.body.decision.citedIn.map((c) => c.sentence), first.body.decision.citedIn.map((c) => c.sentence));
  assert.equal(rowReads, afterFirst, "the second open reads no row");
});

test("a multi-question ask whose earlier part was answered in words (Core keeps them as a typed answer) records those words at that question's place", async () => {
  const core = fakeCore();
  const qs = [{ id: "when", question: "When?", options: [{ id: "now", label: "Now" }, { id: "change", label: "Change" }] },
    { id: "who", question: "Who?", options: [{ id: "me", label: "Me" }, { id: "team", label: "The team" }] }];
  // The first request picked "Change" and wrote words for "when": Core holds that question's answer as a typed reply, "<label>: <words>".
  const it = { id: ASK, title: "Release timing", from: { address: "builder@importer" }, project: "importer",
    ask: { intent: "decision", questions: qs, answers: { when: { kind: "typed-reply", text: "Change: Only weekdays", placement: "explicit" } } } };
  const r = await recordFromAnswer(core.d, { it, choices: { who: "team" }, person: { entityId: "maya" }, name: "Maya", actor: "maya@external" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.decision.decision, "Change: Only weekdays; The team", "the earlier words aren't dropped from what was decided");
});

test("a stale pick from another tab for a question Core already holds never replaces what Core holds in the saved Decision", async () => {
  const core = fakeCore();
  const qs = [{ id: "when", question: "When?", options: [{ id: "now", label: "Now" }, { id: "change", label: "Change" }] },
    { id: "who", question: "Who?", options: [{ id: "me", label: "Me" }, { id: "team", label: "The team" }] }];
  // Another tab answered "when" in words; this tab still carries its old pick "Now" for it and finishes "who". Studio didn't send "when".
  const it = { id: ASK, title: "Release timing", from: { address: "builder@importer" }, project: "importer",
    ask: { intent: "decision", questions: qs, answers: { when: { kind: "typed-reply", text: "Change: Only weekdays", placement: "explicit" } } } };
  const r = await recordFromAnswer(core.d, { it, choices: { when: "now", who: "team" }, person: { entityId: "maya" }, name: "Maya", actor: "maya@external" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.decision.decision, "Change: Only weekdays; The team", "what Core holds for it, not the tab's old pick");
  // A pick Core already holds, and a different stale pick for it: Core's wins too.
  const picked = await recordFromAnswer(core.d, { it: { ...it, id: "q-picked", ask: { ...it.ask, answers: { when: "change" } } }, choices: { when: "now", who: "me" }, person: { entityId: "maya" }, name: "Maya", actor: "maya@external" });
  assert.equal(picked.decision.decision, "Change; Me");
});

test("a Decision too long for its line keeps every pick there, shortens only the words (marked), and keeps the person's full words", async () => {
  const core = fakeCore();
  const qs = [{ id: "when", question: "When?", options: [{ id: "now", label: "Now" }, { id: "change", label: "Change" }] },
    { id: "who", question: "Who?", options: [{ id: "me", label: "Me" }, { id: "team", label: "The team" }] }];
  const long = `Change: ${"Only on weekdays, and never during the close. ".repeat(16).trim()}`;
  const it = { id: ASK, title: "Release timing", from: { address: "builder@importer" }, project: "importer",
    ask: { intent: "decision", questions: qs, answers: { when: { kind: "typed-reply", text: long, placement: "explicit" } } } };
  const r = await recordFromAnswer(core.d, { it, choices: { who: "team" }, person: { entityId: "maya" }, name: "Maya", actor: "maya@external" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(long.length + "; The team".length > 600, "the joined answer is over the line's 600");
  assert.ok(r.decision.decision.length <= 600, r.decision.decision.length);
  assert.ok(r.decision.decision.endsWith("…; The team"), "the later pick stays whole, and the shortened words say so");
  assert.equal(r.decision.words, long, "the record keeps every word the person wrote");
  // A typed answer alone, too long for the line, is kept whole in the words too.
  const typed = "We ship on weekdays only. ".repeat(30).trim();
  const t = await recordFromAnswer(core.d, { it: { ...it, id: "q-typed", ask: { intent: "decision", questions: [] } }, text: typed, person: { entityId: "maya" }, name: "Maya", actor: "maya@external" });
  assert.equal(t.ok, true, JSON.stringify(t));
  assert.ok(t.decision.decision.length <= 600 && t.decision.decision.endsWith("…"));
  assert.equal(t.decision.words, typed);
});

test("a long answer over several parts still saves its Decision: its words fit the record's 4,000, each part shortened fairly and marked", async () => {
  const core = fakeCore();
  const q = (id) => ({ id, question: `${id}?`, options: [{ id: "a", label: "A" }] });
  const qs = [q("one"), q("two"), q("three"), q("four")];
  // Three parts in the person's words, each near the card's 4,000 per box, and a short one: 12,000+ characters in all.
  const said = (n) => `${n}: ${"We keep the release on weekdays only. ".repeat(100).trim()}`;
  const answers = { one: { kind: "typed-reply", text: said("First"), placement: "explicit" }, two: { kind: "typed-reply", text: "Short and whole.", placement: "explicit" },
    three: { kind: "typed-reply", text: said("Third"), placement: "explicit" } };
  const it = { id: ASK, title: "Release timing", from: { address: "builder@importer" }, project: "importer", ask: { intent: "decision", questions: qs, answers } };
  const r = await recordFromAnswer(core.d, { it, choices: {}, text: said("Fourth"), person: { entityId: "maya" }, name: "Maya", actor: "maya@external" });
  assert.equal(r.ok, true, JSON.stringify(r));
  const words = r.decision.words;
  assert.ok(words.length <= 4000, words.length);
  const lines = words.split("\n");
  assert.equal(lines.length, 4, "every part keeps its place");
  assert.equal(lines[1], "Short and whole.", "a short part is never cut to make room");
  for (const [i, n] of [[0, "First"], [2, "Third"], [3, "Fourth"]]) {
    assert.ok(lines[i].startsWith(`${n}: We keep`) && lines[i].endsWith("…"), lines[i].slice(0, 40));
    assert.ok(lines[i].length > 1200, `each long part keeps a fair share: ${lines[i].length}`);
  }
  // Under the limit nothing is shortened.
  const short = await recordFromAnswer(core.d, { it: { ...it, id: "q-short", ask: { ...it.ask, answers: { one: answers.two } } }, choices: { two: "a", three: "a", four: "a" }, text: "", person: { entityId: "maya" }, name: "Maya", actor: "maya@external" });
  assert.equal(short.decision.words, "Short and whole.");
});

test("who a decision record names: behind a door, a visitor with no person is never given the card's person, even when the write goes as them", async () => {
  const { decidedBy } = await import("../server/places/needs.mjs");
  const people = [{ id: "maya", name: "Maya" }];
  // The write goes as Maya's address (her card, answered for her); the record must not copy it.
  // A door visitor with no person and no email carries "Someone signed in to this Studio" as who acted (actedByOf).
  assert.deepEqual(decidedBy({ door: true, verified: false, actedBy: "Someone signed in to this Studio", person: { entityId: "maya", name: "Maya" }, who: { people } }, "maya@external"),
    { actorId: null, name: "Someone signed in to this Studio" });
  assert.deepEqual(decidedBy({ door: true, verified: false, actedBy: "visitor@example.com", person: null, who: { people } }, "maya@external"),
    { actorId: null, name: "visitor@example.com" });
  // A verified person behind a door, and the local route, read as before.
  assert.deepEqual(decidedBy({ door: true, verified: true, actedBy: null, person: null, who: { people } }, "maya@external"), { actorId: "maya", name: "Maya" });
  assert.deepEqual(decidedBy({ door: false, verified: false, actedBy: null, person: { entityId: "maya", name: "Maya" }, who: { people } }, "maya@external"), { actorId: "maya", name: "Maya" });
});

test("Already done on a Decide card records the person's 'Already done.' and writes no Decisions record: it isn't a decision", async () => {
  const core = fakeCore(), cfg = cfgOf();
  const items = await call(needs, core.d, cfg, { p: "/items" });
  const it = items.body.items.find((i) => i.id === ASK);
  // The page sends what the card showed, as for any quick answer; the server keeps the words its own and records nothing in Decisions.
  const r = await call(needs, core.d, cfg, { method: "POST", p: "/answer", body: { id: ASK, revision: it.revision, already: true, text: "anything the page sent", operationId: "op-already-0001", viewKey: "maya", decision: { kind: "one-time" } } });
  assert.equal(r.code, 200, JSON.stringify(r.body)); assert.equal(r.body.outcome, "recorded");
  assert.equal(r.body.decision, undefined); assert.equal(r.body.decisionWhy, undefined);
  assert.equal(core.stream.filter((s) => (s.hintTags ?? []).includes("decision")).length, 0, "no decision record");
});

test("a card of steps (each question has a 'done' option) writes no Decisions record when its last step is ticked: steps aren't decisions", async () => {
  const core = fakeCore(), cfg = cfgOf();
  core.rows.set(ASK, { ...core.rows.get(ASK), humanQuestions: [{ id: "nas", question: "Connect the NAS", options: [{ id: "done", label: "Done" }, { id: "not-yet", label: "Not yet" }] }] });
  const it = (await call(needs, core.d, cfg, { p: "/items" })).body.items.find((i) => i.id === ASK);
  const r = await call(needs, core.d, cfg, { method: "POST", p: "/answer", body: { id: ASK, revision: it.revision, choices: { nas: "done" }, operationId: "op-steps-0001", viewKey: "maya", decision: { kind: "one-time" } } });
  assert.equal(r.body.outcome, "recorded", JSON.stringify(r.body));
  assert.equal(r.body.decision, undefined); assert.equal(r.body.decisionWhy, undefined);
  assert.equal(core.stream.filter((s) => (s.hintTags ?? []).includes("decision")).length, 0);
});

// CodeRabbit on #5538 (thread at needs/index.mjs:1647, A3): a card with a real question beside a step saves its Decision at the person's
// Decide, with the settings and the person of that Decide, while the step is still open; the step's tick that closes it saves nothing.
// Core as it is for a set: each answer recorded, the revision moved, the ask closed (and the answer returned as a new row) by the last one.
function mixedCore() {
  const core = fakeCore(), r0 = core.rows.get(ASK);
  core.rows.set(ASK, { ...r0, humanQuestions: [r0.humanQuestions[0], { id: "nas", question: "Connect the NAS", options: [{ id: "done", label: "Done" }, { id: "not-yet", label: "Not yet" }] }], humanAnswers: {} });
  const post = core.d.post; let n = 0;
  core.d.post = async (p, b) => {
    if (p !== "/api/mission-control/action" || b.verb !== "answer" || !b.questionId) return post(p, b);
    core.posts.push({ p, b });
    const r = core.rows.get(b.qitemId);
    if (b.expectedRevision !== undefined && b.expectedRevision !== r.decisionRevision) return { status: 409, body: { message: "stale" } };
    const answers = { ...(r.humanAnswers ?? {}), [b.questionId]: b.optionId }, done = Object.keys(answers).length === r.humanQuestions.length;
    core.rows.set(r.qitemId, { ...r, humanAnswers: answers, decisionRevision: `rm${++n}`, ...(done ? { state: "done", answers: [{ by: b.actorSession, at: "2026-11-23T04:41:07Z", text: "set" }] } : {}) });
    // Core's answer: a new row back to the asker, or the ask's own id. Its own id comes back for a kept answer (the asker's rig unknown here,
    // with Core's "Your answer is kept on …" message) and for a runner's permission request or a host pairing ask (answered in the ask).
    return { status: 200, body: { ok: true, ...(done ? { createdQitemId: core.kept || core.ownAsk ? b.qitemId : "qitem-20261123050000-reply0001",
      answer: { outcome: "answered", unanswered: [], ...(core.kept ? { message: `Your answer is kept on ${b.qitemId}. It couldn't go back to dev-review@greystone: this OpenRig doesn't know that seat's rig, and the ask's history says so.` } : {}) } } : {}) } };
  };
  return core;
}
test("a mixed card: the person's Decide saves its Decision with their settings while the step is open; the step's tick that closes it saves nothing", async () => {
  const core = mixedCore(), cfg = cfgOf();
  const it = (await call(needs, core.d, cfg, { p: "/items" })).body.items.find((i) => i.id === ASK);
  const d = await call(needs, core.d, cfg, { method: "POST", p: "/answer", body: { id: ASK, revision: it.revision, choices: { q1: "sqlite" }, operationId: "op-mixed-0001", viewKey: "maya", decision: { title: "Importer database: SQLite, for now", kind: "one-time" } } });
  assert.equal(d.body.outcome, "partial", JSON.stringify(d.body));
  assert.ok(d.body.decision?.id, "saved at the Decide, though the step is open");
  const rec = JSON.parse(core.stream.find((s) => s.streamItemId === d.body.decision.id).body);
  assert.equal(rec.title, "Importer database: SQLite, for now", "the person's own title"); assert.equal(rec.decidedBy.name, "Maya");
  assert.equal(rec.decision, "SQLite", "the real question's answer only, never a step's Done");
  const now = (await call(needs, core.d, cfg, { p: "/items" })).body.items.find((i) => i.id === ASK);
  const tick = await call(needs, core.d, cfg, { method: "POST", p: "/answer", body: { id: ASK, revision: now.revision, shape: now.shape, seen: now.ask?.answers ?? {}, choices: { nas: "done" }, operationId: "op-mixed-0002", viewKey: "maya" } });
  assert.equal(tick.body.outcome, "recorded", JSON.stringify(tick.body)); assert.equal(tick.body.decision, undefined); assert.equal(tick.body.decisionWhy, undefined);
  assert.equal(core.stream.filter((s) => (s.hintTags ?? []).includes("decision")).length, 1, "one record, the Decide's");
  assert.equal(tick.body.delivered, true, "Core returned the answer as a new row: delivered");
});
test("an answer Core kept on the ask (the asker's rig unknown here) is said kept, never delivered (CodeRabbit A2 on #5538)", async () => {
  const core = mixedCore(), cfg = cfgOf(); core.kept = true;
  core.rows.set(ASK, { ...core.rows.get(ASK), humanAnswers: { q1: "sqlite" } });
  const it = (await call(needs, core.d, cfg, { p: "/items" })).body.items.find((i) => i.id === ASK);
  const r = await call(needs, core.d, cfg, { method: "POST", p: "/answer", body: { id: ASK, revision: it.revision, shape: it.shape, seen: it.ask?.answers ?? {}, choices: { nas: "done" }, operationId: "op-kept-0001", viewKey: "maya" } });
  assert.equal(r.body.outcome, "recorded", JSON.stringify(r.body));
  assert.equal(r.body.kept, true); assert.equal(r.body.delivered, undefined);
});

test("a runner's permission prompt answered in its ask (Core's own id, no kept message) is never said kept (CodeRabbit A2 on #5538)", async () => {
  const core = mixedCore(), cfg = cfgOf(); core.ownAsk = true;
  core.rows.set(ASK, { ...core.rows.get(ASK), tags: [...(core.rows.get(ASK).tags ?? []), "runner-permission"], humanAnswers: { q1: "sqlite" } });
  const it = (await call(needs, core.d, cfg, { p: "/items" })).body.items.find((i) => i.id === ASK);
  const r = await call(needs, core.d, cfg, { method: "POST", p: "/answer", body: { id: ASK, revision: it.revision, shape: it.shape, seen: it.ask?.answers ?? {}, choices: { nas: "done" }, operationId: "op-perm-0001", viewKey: "maya" } });
  assert.equal(r.body.outcome, "recorded", JSON.stringify(r.body));
  assert.equal(r.body.kept, undefined, "answered in its ask, where its runner reads it: not kept"); assert.equal(r.body.delivered, undefined);
  // The same own id with no runner tag but no kept message either (a host pairing ask): not kept.
  const core2 = mixedCore(), cfg2 = cfgOf(); core2.ownAsk = true;
  core2.rows.set(ASK, { ...core2.rows.get(ASK), humanAnswers: { q1: "sqlite" } });
  const it2 = (await call(needs, core2.d, cfg2, { p: "/items" })).body.items.find((i) => i.id === ASK);
  const r2 = await call(needs, core2.d, cfg2, { method: "POST", p: "/answer", body: { id: ASK, revision: it2.revision, shape: it2.shape, seen: it2.ask?.answers ?? {}, choices: { nas: "done" }, operationId: "op-pair-0001", viewKey: "maya" } });
  assert.equal(r2.body.kept, undefined, "Core's own id alone never means kept");
});

// A kernel's asks carry a mission (and slice) tag but no project. A mission with no project is still an area: the card offers the
// mission or the slice, defaulting to the mission, and the save keeps the reach the card showed, so "from now on" reaches the team's next
// slice. Card and save get it from one function (askReach), so a reach the person wasn't shown is never saved.
import { covers } from "../server/places/lib/decision-record.mjs";
test("a kernel ask (a mission and slice, no project): the card offers mission or slice, mission by default, and the save keeps that reach", async () => {
  for (const [sent, want] of [[{}, { mission: "m1-import", rig: "greystone" }], [{ reach: "slice" }, { mission: "m1-import", slice: "s1-tests", rig: "greystone" }], [{ reach: "project" }, { mission: "m1-import", rig: "greystone" }]]) {
    const core = fakeCore(), cfg = cfgOf();
    untaggedAsk(core, [["mission:m1-import", "slice:s1-tests"]]);
    core.rows.set(ASK, { ...core.rows.get(ASK), tags: ["mission:m1-import", "slice:s1-tests"] });
    const names = await call(decisions, core.d, cfg, { p: "/names?mission=m1-import&slice=s1-tests&asker=dev-review%40greystone" });
    assert.equal(names.code, 200, JSON.stringify(names.body));
    assert.deepEqual(names.body.reaches, ["slice", "mission"]);
    assert.equal(names.body.reach, "mission", "the card's default is the mission");
    assert.equal(names.body.names.mission, "m1-import");
    const r = await decideInNeeds(core, cfg, sent);
    assert.equal(r.body.outcome, "recorded", JSON.stringify(r.body));
    const rec = JSON.parse(core.stream.find((s) => s.streamItemId === r.body.decision.id).body);
    assert.equal(rec.kind, "standing");
    assert.deepEqual(rec.scope, want, JSON.stringify(sent));
    if (!want.slice) {
      assert.equal(covers(rec.scope, { mission: "m1-import", slice: "s2-next", rig: "greystone" }), true, "the team's next slice is covered");
      assert.equal(covers(rec.scope, { mission: "m1-import", slice: "s2-next", rig: "starter" }), true, "the team the kernel started, in its own rig, is covered too");
      assert.equal(covers(rec.scope, { mission: "m2-other", slice: "s1", rig: "starter" }), false, "another mission isn't");
    }
  }
});

test("an untagged ask whose asker's open rows carry a mission and no project (a kernel's): that mission is the area", async () => {
  const core = fakeCore(), cfg = cfgOf();
  untaggedAsk(core, [["mission:m1-import", "slice:s1-tests"]]);
  const names = await call(decisions, core.d, cfg, { p: "/names?asker=dev-review%40greystone" });
  assert.deepEqual(names.body.area, { mission: "m1-import", slice: "s1-tests" });
  assert.deepEqual(names.body.reaches, ["slice", "mission"]); assert.equal(names.body.reach, "mission");
  const r = await decideInNeeds(core, cfg);
  const rec = JSON.parse(core.stream.find((s) => s.streamItemId === r.body.decision.id).body);
  assert.deepEqual(rec.scope, { mission: "m1-import", rig: "greystone" });
  assert.deepEqual(rec.askedIn, { mission: "m1-import", slice: "s1-tests" }, "the area is kept, so Work can narrow it to the slice later");
  // Rows that mix a project and none agree on no area: the rig, as before.
  const c2 = fakeCore(), cfg2 = cfgOf();
  untaggedAsk(c2, [["mission:m1-import"], ["project:importer", "mission:m1-import"]]);
  assert.equal((await call(decisions, c2.d, cfg2, { p: "/names?asker=dev-review%40greystone" })).body.reach, "rig");
});

// In a walk, Work's "Change where it applies" refused every kernel decision ("With no project, this would apply to all of the rig's
// work"): the change route still read a mission with no project as no area. It changes within its mission like any other.
test("a kernel decision (a mission, no project) can be narrowed to its slice, widened back, and reworded as Standing", async () => {
  const core = fakeCore(), cfg = cfgOf();
  untaggedAsk(core, [["mission:m1-import", "slice:s1-tests"]]);
  core.rows.set(ASK, { ...core.rows.get(ASK), tags: ["mission:m1-import", "slice:s1-tests"] });
  const r = await decideInNeeds(core, cfg, {});
  assert.equal(r.body.outcome, "recorded", JSON.stringify(r.body));
  const narrow = await call(decisions, core.d, cfg, { method: "POST", p: `/${r.body.decision.id}/change`, body: { viewKey: "maya", reach: "slice" } });
  assert.equal(narrow.code, 200, JSON.stringify(narrow.body));
  const nrec = JSON.parse(core.stream.find((s) => s.streamItemId === narrow.body.decision.id).body);
  assert.deepEqual(nrec.scope, { mission: "m1-import", slice: "s1-tests", rig: "greystone" });
  assert.equal(covers(nrec.scope, { mission: "m1-import", slice: "s2-next", rig: "starter" }), false, "narrowed, the next slice isn't covered");
  const wide = await call(decisions, core.d, cfg, { method: "POST", p: `/${narrow.body.decision.id}/change`, body: { viewKey: "maya", reach: "mission" } });
  assert.equal(wide.code, 200, JSON.stringify(wide.body));
  const reworded = await call(decisions, core.d, cfg, { method: "POST", p: `/${wide.body.decision.id}/change`, body: { viewKey: "maya", kind: "standing", decision: "Postgres everywhere." } });
  assert.equal(reworded.code, 200, JSON.stringify(reworded.body));
  assert.deepEqual(JSON.parse(core.stream.find((s) => s.streamItemId === reworded.body.decision.id).body).scope, { mission: "m1-import", rig: "greystone" });
});

// A mission-only decision (a kernel's) never covers another project's mission that happens to share its id: unknown never reads wider.
test("a mission-only scope doesn't cover a project's work with the same mission id", () => {
  assert.equal(covers({ mission: "m1-import", rig: "kernel" }, { mission: "m1-import", slice: "s2", rig: "starter" }), true);
  assert.equal(covers({ mission: "m1-import", rig: "kernel" }, { project: "importer", mission: "m1-import", slice: "s2", rig: "starter" }), false);
});

// An asker whose open rows can't be read gives no area and says so: the card offers no reach (never the whole rig), and the save is one-time.
test("an untagged ask whose asker's rows can't be read: no reach offered, and a Standing Decide saves one-time", async () => {
  const core = fakeCore(), cfg = cfgOf();
  untaggedAsk(core, [["mission:m1-import", "slice:s1-tests"]]);
  const d0 = core.d;
  const d = Object.assign(async (p) => String(p).startsWith("/api/queue/list?destinationSession=dev-review") ? { status: 503, body: null } : d0(p), d0);
  const names = await call(decisions, d, cfg, { p: "/names?asker=dev-review%40greystone" });
  assert.equal(names.code, 200);
  assert.deepEqual(names.body, { ok: true, names: {}, reaches: [], area: null, unread: true });
  const r = await decideInNeeds({ ...core, d }, cfg, { reach: "rig" });
  assert.equal(r.body.outcome, "recorded", JSON.stringify(r.body));
  const rec = JSON.parse(core.stream.find((s) => s.streamItemId === r.body.decision.id).body);
  assert.equal(rec.kind, "one-time", "an unread area is never saved as the whole rig");
});

// A card whose names read failed once shows no "Applies to" line and sends Standing with no reach; the Decide's own read may then
// succeed. Never a reach the person wasn't shown: with no reach sent, it's saved one-time.
test("a card read that failed once, then a Decide read that succeeds: Standing sent with no reach saves one-time", async () => {
  const core = fakeCore(), cfg = cfgOf();
  untaggedAsk(core, [["mission:m1-import", "slice:s1-tests"]]);
  const d0 = core.d;
  let fail = 1;
  const d = Object.assign(async (p) => String(p).startsWith("/api/queue/list?destinationSession=dev-review") && fail-- > 0 ? { status: 503, body: null } : d0(p), d0);
  assert.equal((await call(decisions, d, cfg, { p: "/names?asker=dev-review%40greystone" })).body.unread, true, "the card's read failed");
  const r = await decideInNeeds({ ...core, d }, cfg, { reach: undefined });   // the card showed no line, so it sends no reach
  assert.equal(r.body.outcome, "recorded", JSON.stringify(r.body));
  const rec = JSON.parse(core.stream.find((s) => s.streamItemId === r.body.decision.id).body);
  assert.equal(rec.kind, "one-time");
});

// A network's decision, as the connector copies it into the stream (the network's own record, scope.network set). It applies to the work
// that network sent an agent here (rows tagged network:<id>), and nowhere else; its detail says so, and a Change keeps it the network's.
test("a network's decision: an agent with that network's work uses it, the detail says where it applies, and a Change keeps it the network's", async () => {
  const core = fakeCore(), cfg = cfgOf();
  const id = "decision-20261225-1002-refund-window";
  await core.d.post("/api/stream/emit", { streamItemId: id, sourceSession: "dev-build@greystone", format: "json", hintType: "decision", hintTags: ["decision", "network:net_harbor"],
    body: JSON.stringify({ schema: "openrig.decision/v1", id, title: "Refund window", decision: "Keep it at 30 days", reason: null, kind: "standing",
      decidedBy: { name: "Rosa", entityId: "con_rosa" }, at: "2026-12-25T10:02:00.000Z", scope: { network: "net_harbor" }, source: { network: "net_harbor", via: "chat", app: null }, words: null }) });
  const uses = async () => (await call(decisions, core.d, cfg, { p: "/agent/dev-build@greystone" })).body.decisions.filter((x) => x.id === id).map((x) => x.uses);
  assert.deepEqual(await uses(), [], "its own work (project importer) came from no network");
  const NET_ROW = "qitem-20261225100500-ffffffff";
  core.rows.set(NET_ROW, { qitemId: NET_ROW, summary: "Refund question", body: "Can we refund after 40 days?", state: "in-progress", destinationSession: "dev-build@greystone",
    sourceSession: "network-connector@local", tags: ["network-binding:bind_1", "network:net_harbor"], tsUpdated: "2026-12-25T10:05:00Z" });
  assert.deepEqual(await uses(), [["scope"]]);
  const one = (await call(decisions, core.d, cfg, { p: `/${id}` })).body.decision;
  assert.equal(one.reach, "network"); assert.deepEqual(one.reaches, []);
  const ch = await call(decisions, core.d, cfg, { method: "POST", p: `/${id}/change`, body: { viewKey: "maya", decision: "Keep it at 45 days.", kind: "standing" } });
  assert.equal(ch.code, 200, JSON.stringify(ch.body));
  const now = recOfId(core, ch.body.decision.id);
  assert.deepEqual([now.kind, now.scope, now.replaces], ["standing", { network: "net_harbor" }, id]);
});

// A Standing network decision that also names a work node, given a new reach within it, keeps its network: it stays that network's work's
// decision, never one for every network's (and no network's) work in that project.
test("changing where a network's decision applies keeps its network", async () => {
  const core = fakeCore(), cfg = cfgOf();
  const id = "decision-20261225-1005-refund-window";
  await core.d.post("/api/stream/emit", { streamItemId: id, sourceSession: "maya@external", format: "json", hintType: "decision", hintTags: ["decision", "network:net_harbor"],
    body: JSON.stringify({ schema: "openrig.decision/v1", id, title: "Refund window", decision: "Keep it at 30 days", reason: "", kind: "standing",
      decidedBy: { name: "Rosa", entityId: "con_rosa" }, at: "2026-12-25T10:05:00.000Z", scope: { network: "net_harbor", project: "importer", mission: "m1" }, words: "" }) });
  const ch = await call(decisions, core.d, cfg, { method: "POST", p: `/${id}/change`, body: { viewKey: "maya", reach: "project" } });
  assert.equal(ch.code, 200, JSON.stringify(ch.body));
  assert.deepEqual(recOfId(core, ch.body.decision.id).scope, { project: "importer", network: "net_harbor" });
});

// A network's decision keeps its id from the hub (a slug of up to 97 characters), plus -n<8 hex> when another item already holds it:
// Studio opens, changes and retires every id its record check lists, through its own routes and the host's.
test("a network decision with a long id, kept under its network's id, opens, changes and retires", async (t) => {
  const core = fakeCore(), cfg = cfgOf();
  const id = `decision-20261225-1000-${"refund-window-for-the-spring-launch-of-greystone-ab".padEnd(55, "c")}-n1a2b3c4d`;
  const body = JSON.stringify({ schema: "openrig.decision/v1", id, title: "Refund window: 30 days", decision: "Keep the refund window at 30 days", reason: null, kind: "standing",
    decidedBy: { name: "June" }, at: "2026-12-25T10:00:00.000Z", scope: { network: "net1" }, source: { network: "net1", via: "chat", app: "claude", decision: id.slice(0, -10) }, words: null });
  core.stream.push({ streamItemId: id, streamSortKey: "00000001", tsEmitted: "2026-12-25T10:00:00.000Z", sourceSession: "s@r", body, hintType: "decision", hintTags: ["decision", "network:net1"], archivedAt: null });
  assert.equal((await call(decisions, core.d, cfg, { p: "/" })).body.decisions.some((x) => x.id === id), true, "listed");
  const one = await call(decisions, core.d, cfg, { p: `/${id}` });
  assert.equal(one.code, 200, "opens"); assert.equal(one.body.decision.id, id);
  const ch = await call(decisions, core.d, cfg, { method: "POST", p: `/${id}/change`, body: { viewKey: "maya", decision: "Keep it at 14 days" } });
  assert.equal(ch.code, 200, "changes");
  const newId = ch.body.decision?.id ?? ch.body.id;
  const r = await call(decisions, core.d, cfg, { method: "POST", p: `/${newId}/retire`, body: { viewKey: "maya" } });
  assert.equal(r.code, 200, "retires");
  // The host passes a place's act and archive of that id to Core.
  const seen = [];
  const hcfg = { port: 0, origins: [], daemon: "http://daemon.invalid", bearer: "", owner: { name: "Maya" }, person: "maya", people: {}, roots: {}, appsRoot: null, dataDir: null };
  const handler = await createHost(hcfg, {
    fetchImpl: async (u) => { const url = new URL(String(u)); seen.push(url.pathname); return new Response(JSON.stringify(url.pathname.endsWith("/archive") ? { ok: true } : { humans: [{ entityId: "maya", displayName: "Maya" }] }), { status: 200 }); },
    accessGate: null,
    places: { probe: async (_req, _res, args) => args.json(200, { status: (await args.daemon.post(`/api/stream/${id}/archive`, {})).status }) },
  });
  const server = http.createServer(handler); await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close()); hcfg.port = server.address().port;
  const got = await (await fetch(`http://127.0.0.1:${hcfg.port}/api/places/probe/`)).json();
  assert.equal(got.status, 200, "the host lets the archive through"); assert.ok(seen.includes(`/api/stream/${id}/archive`));
});

test("words sent with a pick are saved at their own question, as Core holds them (\"Label: words\"), whichever request carried them", async () => {
  const core = fakeCore();
  const qs = [{ id: "when", question: "When?", options: [{ id: "now", label: "Now" }, { id: "change", label: "Change" }] },
    { id: "who", question: "Who?", options: [{ id: "me", label: "Me" }, { id: "team", label: "The team" }] }];
  const it = { id: ASK, title: "Release timing", from: { address: "builder@importer" }, project: "importer", ask: { intent: "decision", questions: qs, answers: {} } };
  const r = await recordFromAnswer(core.d, { it, choices: { when: "change", who: "team" }, text: "Only weekdays", textFor: "when", person: { entityId: "maya" }, name: "Maya", actor: "maya@external" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.decision.decision, "Change: Only weekdays; The team", "the same line as when an earlier request carried them");
  assert.equal(r.decision.words, "Change: Only weekdays", "the words name the option they qualify, once");
  // Words for a question with no pick of its own stand alone at its place.
  const alone = await recordFromAnswer(core.d, { it: { ...it, id: "q-alone" }, choices: { who: "team" }, text: "Only weekdays", textFor: "when", person: { entityId: "maya" }, name: "Maya", actor: "maya@external" });
  assert.equal(alone.decision.decision, "Only weekdays; The team");
});

test("words alone that close an ask after an earlier part in words are in the Decision line, after it", async () => {
  const core = fakeCore();
  const qs = [{ id: "when", question: "When?", options: [{ id: "now", label: "Now" }, { id: "change", label: "Change" }] },
    { id: "who", question: "Who?", options: [{ id: "me", label: "Me" }, { id: "team", label: "The team" }] }];
  const held = { when: { kind: "typed-reply", text: "Change: Only weekdays" } };
  const it = { id: ASK, title: "Release timing", from: { address: "builder@importer" }, project: "importer", ask: { intent: "decision", questions: qs, answers: held } };
  const r = await recordFromAnswer(core.d, { it, text: "Whoever is on call", person: { entityId: "maya" }, name: "Maya", actor: "maya@external" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.decision.decision, "Change: Only weekdays; Whoever is on call");
  assert.equal(r.decision.words, "Change: Only weekdays\nWhoever is on call");
});
test("a re-send carrying the words Core already holds for their question, with the pick that completes the set, saves the words once", async () => {
  const core = fakeCore();
  const qs = [{ id: "when", question: "When?", options: [{ id: "now", label: "Now" }, { id: "change", label: "Change" }] },
    { id: "who", question: "Who?", options: [{ id: "me", label: "Me" }, { id: "team", label: "The team" }] }];
  const held = { when: { kind: "typed-reply", text: "Change: Only weekdays" } };
  const it = { id: ASK, title: "Release timing", from: { address: "builder@importer" }, project: "importer", ask: { intent: "decision", questions: qs, answers: held } };
  const again = await recordFromAnswer(core.d, { it, choices: { when: "change", who: "team" }, text: "Only weekdays", textFor: "when", person: { entityId: "maya" }, name: "Maya", actor: "maya@external" });
  assert.equal(again.decision.decision, "Change: Only weekdays; The team");
  assert.equal(again.decision.words, "Change: Only weekdays");
});

test("an admitted email longer than the record's 120 characters is shortened as who decided, never the reason the decision is lost", async () => {
  const core = fakeCore();
  const it = { id: ASK, title: "Importer retry policy?", from: { address: "builder@importer" }, body: "Decision title: Importer retry policy: 3 tries\nStanding: no", ask: { intent: "decision", questions: [] }, project: "importer" };
  const long = `${"a".repeat(130)}@example.com`;
  const r = await recordFromAnswer(core.d, { it, text: "3 tries", person: { entityId: null }, name: long, actor: "maya@external" });
  assert.equal(r.ok, true, JSON.stringify(r));
  const rec = JSON.parse(core.stream.find((s) => s.streamItemId === r.id).body);
  assert.ok(Array.from(rec.decidedBy?.name ?? rec["decided-by"] ?? "").length <= 120, JSON.stringify(rec.decidedBy));
  assert.match(rec.decidedBy?.name ?? rec["decided-by"], /^a{100}.*…$/, "its start kept, shortened");
});

test("a Change by an admitted email longer than the record's 120 characters is saved, its who-decided shortened", async () => {
  const core = fakeCore(), cfg = cfgOf();
  const id = (await decideInNeeds(core, cfg)).body.decision.id;
  const long = `${"a".repeat(130)}@example.com`;
  const visitor = { owner: true, actorEntityId: null, actorLocal: false, admittedEmail: long };
  const ch = await call(decisions, core.d, cfg, { method: "POST", p: `/${id}/change`, body: { viewKey: null, decision: "Postgres everywhere." }, who: visitor });
  assert.equal(ch.code, 200, JSON.stringify(ch.body)); assert.equal(ch.body.outcome, "changed");
  assert.ok(ch.body.decision.decidedBy.name.length <= 120, ch.body.decision.decidedBy.name);
  assert.match(ch.body.decision.decidedBy.name, /^a{100}.*…$/, "its start kept, shortened");
});

test("an admitted email with characters outside the basic plane, within 120 characters but over 120 UTF-16 units, is shortened whole and the decision kept", async () => {
  const { withinName } = await import("../server/places/lib/decision-from-answer.mjs");
  const core = fakeCore();
  const it = { id: ASK, title: "Importer retry policy?", from: { address: "builder@importer" }, body: "Decision title: Importer retry policy: 3 tries\nStanding: no", ask: { intent: "decision", questions: [] }, project: "importer" };
  const astral = `${"\u{1F600}".repeat(70)}@example.com`;   // 82 characters, 152 UTF-16 units
  assert.ok(Array.from(astral).length <= 120 && astral.length > 120);
  const r = await recordFromAnswer(core.d, { it, text: "3 tries", person: { entityId: null }, name: astral, actor: "maya@external" });
  assert.equal(r.ok, true, JSON.stringify(r));
  const kept = withinName(astral);
  assert.ok(kept.length <= 120, `${kept.length} units`);
  assert.ok(kept.endsWith("…"));
  assert.ok(!/[\uD800-\uDBFF]…$/.test(kept), "never a split pair before the ellipsis");
  assert.equal(withinName("maya@example.com"), "maya@example.com", "a name that fits is unchanged");
  assert.equal(withinName("a".repeat(120)), "a".repeat(120), "exactly 120 fits");
});

test("a mixed Decide's record holds what Core holds: a real question Core already answered keeps that answer, never a different pick that wasn't sent (CodeRabbit on #5538)", async () => {
  const core = mixedCore(), cfg = cfgOf(), r0 = core.rows.get(ASK);
  const q2 = { id: "q2", question: "Where should the archive go?", options: [{ id: "a", label: "Archive share" }, { id: "b", label: "Backups share" }] };
  core.rows.set(ASK, { ...r0, humanQuestions: [r0.humanQuestions[0], q2, r0.humanQuestions[1]], humanAnswers: { q1: "sqlite" } });
  const it = (await call(needs, core.d, cfg, { p: "/items" })).body.items.find((i) => i.id === ASK);
  const d = await call(needs, core.d, cfg, { method: "POST", p: "/answer", body: { id: ASK, revision: it.revision, choices: { q1: "pg", q2: "a" }, operationId: "op-mixed-0101", viewKey: "maya", decision: { kind: "one-time" } } });
  assert.equal(d.body.outcome, "partial", JSON.stringify(d.body)); assert.ok(d.body.decision?.id, JSON.stringify(d.body));
  assert.deepEqual(core.posts.filter((x) => x.b?.verb === "answer").map((x) => x.b.questionId), ["q2"], "q1 isn't sent again");
  const rec = JSON.parse(core.stream.find((s) => s.streamItemId === d.body.decision.id).body);
  assert.match(rec.decision, /SQLite/); assert.doesNotMatch(rec.decision, /Postgres/);
});

test("a mixed Decide's record keeps a typed answer Core holds for another real question (CodeRabbit on #5538)", async () => {
  const core = mixedCore(), cfg = cfgOf(), r0 = core.rows.get(ASK);
  const q2 = { id: "q2", question: "Where should the archive go?", options: [{ id: "a", label: "Archive share" }, { id: "b", label: "Backups share" }] };
  core.rows.set(ASK, { ...r0, humanQuestions: [r0.humanQuestions[0], q2, r0.humanQuestions[1]],
    humanAnswers: { q1: { kind: "typed-reply", text: "Use the legacy database", placement: "explicit" } } });
  const it = (await call(needs, core.d, cfg, { p: "/items" })).body.items.find((i) => i.id === ASK);
  const d = await call(needs, core.d, cfg, { method: "POST", p: "/answer", body: { id: ASK, revision: it.revision, choices: { q2: "a" }, operationId: "op-mixed-0201", viewKey: "maya", decision: { kind: "one-time" } } });
  assert.ok(d.body.decision?.id, JSON.stringify(d.body));
  const rec = JSON.parse(core.stream.find((s) => s.streamItemId === d.body.decision.id).body);
  assert.match(rec.decision, /Use the legacy database/); assert.match(rec.decision, /Archive share/);
});

test("a mixed Decide's record is the answer set Core holds after it: another person's answer that completed the real questions is in it (CodeRabbit on #5538)", async () => {
  const core = mixedCore(), cfg = cfgOf(), r0 = core.rows.get(ASK);
  const q2 = { id: "q2", question: "Where should the archive go?", options: [{ id: "a", label: "Archive share" }, { id: "b", label: "Backups share" }] };
  core.rows.set(ASK, { ...r0, humanQuestions: [r0.humanQuestions[0], q2, r0.humanQuestions[1]], humanAnswers: {} });
  const it = (await call(needs, core.d, cfg, { p: "/items" })).body.items.find((i) => i.id === ASK);
  // Maya answers q1; before Studio reads the ask back, someone else's answer fills q2.
  const inner = core.d.post;
  core.d.post = async (p, b) => { const r = await inner(p, b);
    if (p === "/api/mission-control/action" && b.verb === "answer" && b.questionId === "q1") { const row = core.rows.get(ASK); core.rows.set(ASK, { ...row, humanAnswers: { ...row.humanAnswers, q2: "b" }, decisionRevision: "rm-other" }); }
    return r; };
  const d = await call(needs, core.d, cfg, { method: "POST", p: "/answer", body: { id: ASK, revision: it.revision, choices: { q1: "sqlite" }, operationId: "op-mixed-0202", viewKey: "maya", decision: { kind: "one-time" } } });
  assert.ok(d.body.decision?.id, JSON.stringify(d.body));
  const rec = JSON.parse(core.stream.find((s) => s.streamItemId === d.body.decision.id).body);
  assert.match(rec.decision, /SQLite/); assert.match(rec.decision, /Backups share/, "the answer set the completeness check saw");
});

test("a mixed Decide's record follows a correction Core holds by its post-write read, over the choice that was sent (CodeRabbit on #5538)", async () => {
  const core = mixedCore(), cfg = cfgOf(), r0 = core.rows.get(ASK);
  const q2 = { id: "q2", question: "Where should the archive go?", options: [{ id: "a", label: "Archive share" }, { id: "b", label: "Backups share" }] };
  core.rows.set(ASK, { ...r0, humanQuestions: [r0.humanQuestions[0], q2, r0.humanQuestions[1]], humanAnswers: {} });
  const it = (await call(needs, core.d, cfg, { p: "/items" })).body.items.find((i) => i.id === ASK);
  // Maya answers both real questions; before Studio reads the ask back, another answer corrects q1.
  const inner = core.d.post;
  core.d.post = async (p, b) => { const r = await inner(p, b);
    if (p === "/api/mission-control/action" && b.verb === "answer" && b.questionId === "q2") { const row = core.rows.get(ASK); core.rows.set(ASK, { ...row, humanAnswers: { ...row.humanAnswers, q1: "pg" }, decisionRevision: "rm-fix" }); }
    return r; };
  const d = await call(needs, core.d, cfg, { method: "POST", p: "/answer", body: { id: ASK, revision: it.revision, choices: { q1: "sqlite", q2: "a" }, operationId: "op-mixed-0203", viewKey: "maya", decision: { kind: "one-time" } } });
  assert.ok(d.body.decision?.id, JSON.stringify(d.body));
  assert.equal(d.body.item.ask.answers.q1, "pg", "the page gets the corrected answer");
  const rec = JSON.parse(core.stream.find((s) => s.streamItemId === d.body.decision.id).body);
  assert.match(rec.decision, /Postgres/, "the record says what the page got"); assert.doesNotMatch(rec.decision, /SQLite/);
  assert.match(rec.decision, /Archive share/);
});

test("malformed percent-encoding in decision or agent path segments returns 400 instead of throwing URIError", async () => {
  const core = fakeCore(), cfg = cfgOf();
  const id = (await decideInNeeds(core, cfg)).body.decision.id;

  for (const bad of ["%E0%A4%A", "%ZZ", "%"]) {
    const agentRes = await call(decisions, core.d, cfg, { p: `/agent/${bad}` });
    assert.deepEqual(agentRes, { code: 400, body: { ok: false, why: "Which agent?" } });

    const detailRes = await call(decisions, core.d, cfg, { p: `/${bad}` });
    assert.deepEqual(detailRes, { code: 400, body: { ok: false, why: "Which decision?" } });

    const changeRes = await call(decisions, core.d, cfg, { method: "POST", p: `/${bad}/change`, body: { viewKey: "maya", decision: "Postgres" } });
    assert.deepEqual(changeRes, { code: 400, body: { ok: false, why: "Which decision?" } });

    const retireRes = await call(decisions, core.d, cfg, { method: "POST", p: `/${bad}/retire`, body: { viewKey: "maya" } });
    assert.deepEqual(retireRes, { code: 400, body: { ok: false, why: "Which decision?" } });
  }

  // Valid percent-encoded paths keep working identically.
  const okAgent = await call(decisions, core.d, cfg, { p: `/agent/${encodeURIComponent("dev-build@greystone")}` });
  assert.equal(okAgent.code, 200);
  assert.equal(okAgent.body.agent, "dev-build@greystone");
  const okDetail = await call(decisions, core.d, cfg, { p: `/${encodeURIComponent(id)}` });
  assert.equal(okDetail.code, 200);
  assert.equal(okDetail.body.decision.id, id);
});

test("through the host: malformed percent-encoding on decisions routes returns 400 instead of 500", async (t) => {
  const core = fakeCore(), cfg0 = cfgOf();
  await decideInNeeds(core, cfg0);
  const cfg = { port: 0, origins: [], daemon: "http://daemon.invalid", bearer: "", owner: { name: "Maya" }, person: "maya",
    people: {}, roots: {}, appsRoot: null, dataDir: cfg0.dataDir };
  const handler = await createHost(cfg, {
    fetchImpl: async (u) => {
      const url = new URL(String(u));
      if (url.pathname === "/api/humans" || url.pathname.startsWith("/api/gateway/humans")) return new Response(JSON.stringify({ humans: [{ entityId: "maya", displayName: "Maya" }] }));
      const r = await core.d(url.pathname + url.search);
      return new Response(JSON.stringify(r.body), { status: r.status });
    },
    accessGate: null,
    places: { decisions },
  });
  const server = http.createServer(handler); await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close()); cfg.port = server.address().port;
  const base = `http://127.0.0.1:${cfg.port}`;

  const agentRes = await fetch(`${base}/api/places/decisions/agent/%E0%A4%A`);
  assert.equal(agentRes.status, 400);
  assert.deepEqual(await agentRes.json(), { ok: false, why: "Which agent?" });

  const detailRes = await fetch(`${base}/api/places/decisions/%E0%A4%A`);
  assert.equal(detailRes.status, 400);
  assert.deepEqual(await detailRes.json(), { ok: false, why: "Which decision?" });

  for (const action of ["change", "retire"]) {
    const postRes = await fetch(`${base}/api/places/decisions/%E0%A4%A/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ viewKey: "maya", decision: "Postgres" }),
    });
    assert.equal(postRes.status, 400);
    assert.deepEqual(await postRes.json(), { ok: false, why: "Which decision?" });
  }
});
