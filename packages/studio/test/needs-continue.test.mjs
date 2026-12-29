// A question from another machine, answered in Needs you, and the work it held up carrying on there. Home's Core reads that machine's
// rows through its queue read-through (GET /api/queue/<id> and /api/queue/list with ?host=, Core 0.7.29+) and forwards the answer by
// hostId. At the origin Core answers as it does a local ask: a reply row to the asker (tagged human-answer, replyTo the ask) and every row
// parked on the ask back to pending with its blockedOn cleared. An older home Core refuses the read-through paths (403
// read_through_path_not_allowed) and Needs you keeps its aggregate read. Invented daemon and machines.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handle as needs } from "../server/places/needs.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";

const dirs = [];
test.afterEach(() => { _closeStores(); _resetAgents(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const ASK = "qitem-20261209010000-aaaaaaaa", HELD = "qitem-20261209005900-bbbbbbbb", OTHER = "qitem-20261209005800-cccccccc";
const REPLY = "qitem-human-answer-0123456789abcdef0123";
const ask = (extra = {}) => ({ qitemId: ASK, summary: "Which database for the importer?", state: "pending", destinationSession: "maya@external",
  sourceSession: "builder@team", tags: [], tsUpdated: "2026-12-09T01:00:00Z", decisionRevision: "dr1-aaaa", humanIntent: "decision",
  humanQuestions: [{ id: "q1", question: "Which database?", options: [{ id: "a", label: "SQLite" }, { id: "b", label: "Postgres" }] }], ...extra });
const held = () => ({ qitemId: HELD, summary: "Build the importer", state: "blocked", blockedOn: ASK, destinationSession: "builder@team", sourceSession: "lead@team", tags: [], tsUpdated: "2026-12-09T00:59:00Z" });
const other = () => ({ qitemId: OTHER, summary: "Unrelated work", state: "in-progress", destinationSession: "builder@team", sourceSession: "lead@team", tags: [], tsUpdated: "2026-12-09T00:58:00Z" });

/** Home's Core with one paired machine, "laptop". readThrough: whether home's Core carries the queue read-through (0.7.29+). */
function fake({ readThrough = true } = {}) {
  const home = new Map([
    // A same-named seat at home with a row parked on a same-id ask: never mistaken for the laptop's.
    [HELD, { ...held(), summary: "Home's own work" }],
  ]);
  const laptop = new Map([[ASK, ask()], [HELD, held()], [OTHER, other()]]);
  const posts = [], reads = [];
  const bare = (r) => { const { decisionRevision: _r, ...rest } = r; return rest; };
  const d = async (p) => {
    const u = new URL(p, "http://d"); reads.push(u.pathname + u.search);
    const host = u.searchParams.get("host");
    if (host && !readThrough && /^\/api\/queue\/(list|[^/]+)$/.test(u.pathname)) return { status: 403, body: { error: "read_through_path_not_allowed" } };
    const where = host === "laptop" ? laptop : host ? null : home;
    if (u.pathname === "/api/team-operations/capabilities") return { status: 200, body: { capabilities: { "needs-me.read": "supported" } } };
    if (u.pathname === "/api/attention") return { status: 200, body: { readAt: "x", perspective: { basis: "chosen-here" }, items: [], sources: [{ source: "queue", state: "available" }] } };
    if (u.pathname === "/api/queue/attention-aggregate") {
      // As Core answers: the aggregate's rows carry no decisionRevision, open rows only.
      // Core's attention list: rows to a person, and rows parked on a person (blocked on <name>@external), whoever they are.
      const items = [...laptop.values()].filter((r) => r.state !== "done" && (/@external$/.test(r.destinationSession) || (r.state === "blocked" && /@external$/.test(r.blockedOn ?? "")))).map((r) => ({ ...bare(r), hostId: "laptop" }));
      return { status: 200, body: { items, hosts: [{ hostId: "local", status: "ok" }, { hostId: "laptop", status: "ok" }] } };
    }
    if (!where) return { status: 502, body: { error: "host_unknown" } };
    // As Core lists: by destination and state, newest first, at most `limit`.
    if (u.pathname === "/api/queue/list") { const dd = u.searchParams.get("destinationSession"), st = u.searchParams.get("state"), lim = Number(u.searchParams.get("limit") ?? 100);
      return { status: 200, body: [...where.values()].filter((r) => (!dd || r.destinationSession === dd) && (!st || r.state === st)).sort((a, b) => String(b.tsUpdated).localeCompare(String(a.tsUpdated))).slice(0, lim) }; }
    const m = u.pathname.match(/^\/api\/queue\/([^/]+)$/);
    if (m) { const r = where.get(decodeURIComponent(m[1])); return r ? { status: 200, body: r } : { status: 404, body: { error: "qitem_not_found" } }; }
    return { status: 404, body: null };
  };
  d.post = async (_p, b) => {
    posts.push(b);
    const where = b.hostId === "laptop" ? laptop : home, r = where.get(b.qitemId);
    if (!r) return { status: 404, body: { error: "not found" } };
    if (b.verb === "answer") {
      if (r.state === "done") return { status: 409, body: { error: "qitem_already_terminal", message: "Already answered" } };
      if (b.expectedRevision !== undefined && r.decisionRevision !== b.expectedRevision) return { status: 409, body: { error: "decision_revision_changed", message: "stale" } };
      // The origin's answerAsk: the reply row to the asker, the ask closed, every row parked on it back to pending (blockedOn cleared).
      where.set(REPLY, { qitemId: REPLY, summary: "Answer: Which database for the importer?", state: "pending", replyTo: b.qitemId, tags: ["human-answer"], destinationSession: r.sourceSession, sourceSession: "maya@external", tsUpdated: "2026-12-09T01:05:00Z" });
      // Core records the answer on the ask (an option as its label), by the person it was sent as.
      const label = (r.humanQuestions ?? []).flatMap((q) => q.options ?? []).find((o) => o.id === b.optionId)?.label;
      where.set(b.qitemId, { ...r, state: "done", decisionRevision: "dr1-bbbb", closureReason: "no-follow-on", answers: [{ text: b.decision ?? label ?? "", by: b.actorSession, at: "2026-12-09T01:05:00Z" }] });
      for (const [id, x] of where) if (x.blockedOn === b.qitemId && x.state === "blocked") where.set(id, { ...x, state: "pending", blockedOn: null });
    }
    // The connection dropped after Core took it (d.dropAfter): the answer landed, the page never heard.
    return d.dropAfter ? { status: 0, body: null } : { status: 200, body: { ok: true } };
  };
  return { d, home, laptop, posts, reads };
}
const cfgOf = () => { const x = fs.mkdtempSync(path.join(os.tmpdir(), "needs-continue-")); dirs.push(x); return { daemon: `http://f-${path.basename(x)}`, dataDir: path.join(x, "data"), daemonId: "d-continue", roots: { work: x } }; };
async function call(d, cfg, { method = "GET", p, body }) {
  const r = {};
  await needs({ method, url: `http://x/api/places/needs/${p}`, body }, {}, { path: p.split("?")[0], viewer: { owner: true, entityId: "maya" }, daemon: d, cfg,
    json: (_r, c, b) => { r.code = c; r.body = b; return true; }, readBody: async () => JSON.stringify(body ?? {}) });
  return r;
}
const OP = (n) => `op-continue-${String(n).padStart(4, "0")}`;
const listed = async (f, cfg) => (await call(f.d, cfg, { p: "items" })).body.items.find((i) => i.id === ASK);

test("answered on another machine: Core's own revision goes with it, and the card hears what happened next there", async () => {
  const f = fake(), cfg = cfgOf();
  const it = await listed(f, cfg);
  assert.equal(it.machine, "laptop");
  const r = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, choices: { q1: "a" }, operationId: OP(1) } });
  assert.equal(r.body.outcome, "recorded", JSON.stringify(r.body));
  const sent = f.posts.find((b) => b.verb === "answer");
  assert.equal(sent.hostId, "laptop");
  assert.equal(sent.expectedRevision, "dr1-aaaa", "Core's revision, read on that machine, so Core checks it and replays a retry");
  // What happened next: the agent's answer row, and the work the ask was holding up, back in its queue (read before it was un-parked).
  assert.equal(r.body.next.machine, "laptop");
  assert.equal(r.body.next.asker, "builder@team");
  assert.deepEqual(r.body.next.reply, { id: REPLY, title: "Answer: Which database for the importer?", state: "pending" });
  assert.deepEqual(r.body.next.held, [{ id: HELD, title: "Build the importer", state: "pending" }], "the laptop's row, never home's same-id row");
  assert.equal(r.body.item.open, false, "the closed ask as that machine has it, not guessed from its absence");
});

test("the agent picking the answer up shows on the next read; unrelated work isn't listed as held", async () => {
  const f = fake(), cfg = cfgOf();
  const it = await listed(f, cfg);
  f.laptop.set(OTHER, { ...other(), blockedOn: "qitem-20261209000000-ffffffff", state: "blocked" });
  const r = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, choices: { q1: "b" }, operationId: OP(2) } });
  assert.deepEqual(r.body.next.held.map((h) => h.id), [HELD], "only rows parked on THIS ask");
});

test("a second answer (a retry, another tab) writes nothing twice: Core says it's already answered", async () => {
  const f = fake(), cfg = cfgOf();
  const it = await listed(f, cfg);
  await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, choices: { q1: "a" }, operationId: OP(3) } });
  const n = f.posts.length;
  const again = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, choices: { q1: "a" }, operationId: OP(3) } });
  assert.equal(again.code, 409);
  assert.equal(again.body.outcome, "changed", "the closed ask comes back as it is, not answered again");
  assert.equal(f.posts.length, n, "no second write");
});

test("an older home Core (no queue read-through): the answer still goes as before, and next says it can't be shown yet", async () => {
  const f = fake({ readThrough: false }), cfg = cfgOf();
  const it = await listed(f, cfg);
  assert.match(it.revision, /^s1:/, "Studio's own revision, as before");
  const r = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, choices: { q1: "a" }, operationId: OP(4) } });
  assert.equal(r.body.outcome, "recorded", JSON.stringify(r.body));
  assert.equal(f.posts.find((b) => b.verb === "answer").expectedRevision, undefined);
  assert.deepEqual(r.body.next, { machine: "laptop", asker: "builder@team", older: true, machineName: r.body.next.machineName });
});

test("a home ask is untouched: no machine, no next", async () => {
  const f = fake(), cfg = cfgOf();
  f.home.set(ASK, ask({ destinationSession: "maya@external" }));
  const before = f.reads.length;
  const r = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, revision: "dr1-aaaa", choices: { q1: "a" }, operationId: OP(5) } });
  assert.equal(r.body.next, undefined);
  assert.ok(!f.reads.slice(before).some((x) => /host=/.test(x)), "no read on another machine for a home ask");
});

test("a question that changed there after the page drew it is still refused, and nothing is sent", async () => {
  const f = fake(), cfg = cfgOf();
  const it = await listed(f, cfg);
  f.laptop.set(ASK, ask({ summary: "Which database for the importer (reworded)?", tsUpdated: "2026-12-09T01:02:00Z", decisionRevision: "dr1-cccc" }));
  const r = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, choices: { q1: "a" }, operationId: OP(6) } });
  assert.equal(r.code, 409);
  assert.equal(r.body.outcome, "changed");
  assert.ok(!f.posts.some((b) => b.verb === "answer"), "nothing sent");
});

test("Decided finds another machine's answer again after a reload: read back there, with Open the work on the row it held up", async () => {
  const f = fake(), cfg = cfgOf();
  const it = await listed(f, cfg);
  await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, choices: { q1: "a" }, operationId: OP(7) } });
  // Core's recorded answer on that machine (the row's answers), as a reload reads it.
  f.laptop.set(ASK, { ...f.laptop.get(ASK), answers: [{ text: "SQLite", at: "2026-12-09T01:05:00Z", by: "maya@external" }] });
  const d = await call(f.d, cfg, { p: "items?layer=decided" });
  const got = d.body.items.find((i) => i.id === ASK);
  assert.ok(got, JSON.stringify(d.body.items.map((i) => i.id)));
  assert.equal(got.machine, "laptop");
  assert.equal(got.ask.recorded.text, "SQLite", "Core's own recorded answer, read on that machine");
  assert.deepEqual(got.workAt, { machine: "laptop", seat: "builder@team", item: HELD });
  assert.equal(got.unreadNow, undefined, "read back there: nothing to say");
  // Read once, it's kept: the machine going away later changes nothing.
  f.laptop.clear();
  assert.equal((await call(f.d, cfg, { p: "items?layer=decided" })).body.items.find((i) => i.id === ASK)?.ask?.recorded?.text, "SQLite");
  // Another Studio's answer whose machine can't be read when Decided first reads it: Studio's note shows it, with the person's words.
  const g = fake(), cfg2 = cfgOf();
  const it2 = await listed(g, cfg2);
  await call(g.d, cfg2, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it2.revision, choices: { q1: "a" }, operationId: OP(70) } });
  g.laptop.clear();
  const kept = (await call(g.d, cfg2, { p: "items?layer=decided" })).body.items.find((i) => i.id === ASK);
  assert.equal(kept?.ask?.recorded?.text, "SQLite");
  assert.equal(kept.title, "Which database for the importer?");
  assert.equal(kept.unreadNow, true, "said on the card: that machine couldn't be read now");
});

test("another person's Decided never shows this person's answers on other machines", async () => {
  const f = fake(), cfg = cfgOf();
  const it = await listed(f, cfg);
  await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, choices: { q1: "a" }, operationId: OP(8) } });
  const r = {};
  await needs({ method: "GET", url: "http://x/api/places/needs/items?layer=decided" }, {}, { path: "items", viewer: { owner: true, entityId: "sam" }, daemon: f.d, cfg,
    json: (_r, c, b) => { r.code = c; r.body = b; return true; }, readBody: async () => "{}" });
  assert.ok(!(r.body.items ?? []).some((i) => i.id === ASK));
});

test("an agent's row on another machine parked on the person shows as theirs, waiting on them; one parked on someone else shows too, for them", async () => {
  const f = fake(), cfg = cfgOf();
  const P1 = "qitem-20261209005700-dddddddd", P2 = "qitem-20261209005600-eeeeeeee";
  f.laptop.set(P1, { qitemId: P1, summary: "Need the staging password", state: "blocked", blockedOn: "maya@external", destinationSession: "builder@team", sourceSession: "lead@team", tags: [], tsUpdated: "2026-12-09T00:57:00Z" });
  f.laptop.set(P2, { qitemId: P2, summary: "Sam's call", state: "blocked", blockedOn: "sam@external", destinationSession: "builder@team", sourceSession: "lead@team", tags: [], tsUpdated: "2026-12-09T00:56:00Z" });
  const items = (await call(f.d, cfg, { p: "items" })).body.items;
  const p1 = items.find((i) => i.id === P1);
  assert.ok(p1, items.map((i) => i.id).join(","));
  assert.equal(p1.machine, "laptop");
  assert.equal(p1.parked, true);
  assert.deepEqual([p1.assignee.kind, p1.assignee.name, p1.assignee.address], ["agent", "builder", "builder@team"]);
  assert.equal(p1.for, undefined, "Maya's own: no 'For' label");
  const p2 = items.find((i) => i.id === P2);
  assert.ok(p2, "parked on another person: in the team's list too");
  assert.deepEqual([p2.for?.id, p2.parked], ["sam", true], "labelled with whose it is");
  // It has no answer of its own in Needs you: an answer post says where to answer it (advice, never a permission refusal).
  const r = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: P1, machine: "laptop", revision: p1.revision, text: "hunter2", operationId: OP(9) } });
  assert.equal(r.code, 409); assert.equal(r.body.outcome, "refused"); assert.match(r.body.why, /builder's own work, waiting on an answer\. Reply on this card/);
  assert.ok(!f.posts.some((b) => b.qitemId === P1), "nothing sent");
});

test("the person's own words on a question in two parts answer the whole of it (closeAsk); on a one-part question nothing extra goes", async () => {
  const f = fake(), cfg = cfgOf();
  f.laptop.set(ASK, ask({ humanQuestions: [...ask().humanQuestions, { id: "q2", question: "When?", options: [{ id: "n", label: "Now" }, { id: "l", label: "Later" }] }] }));
  let it = await listed(f, cfg);
  await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, text: "SQLite, and start now", operationId: OP(10) } });
  assert.equal(f.posts.find((b) => b.verb === "answer").closeAsk, true);
  const g = fake(), cfg2 = cfgOf();
  it = await listed(g, cfg2);
  await call(g.d, cfg2, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, text: "SQLite", operationId: OP(11) } });
  assert.equal(g.posts.find((b) => b.verb === "answer").closeAsk, undefined);
});

test("a reply (a note) on another machine's question or a row parked on the person goes there; a question changed since it was drawn is still refused", async () => {
  // The page drew both from the aggregate (Studio's revision); the reply reads them there directly (Core's), so it must check the same way
  // an answer does, or every note on another machine's card reads "changed" and nothing is ever sent.
  const f = fake(), cfg = cfgOf();
  const P1 = "qitem-20261209005700-dddddddd";
  f.laptop.set(P1, { qitemId: P1, summary: "Need the staging password", state: "blocked", blockedOn: "maya@external", destinationSession: "builder@team", sourceSession: "lead@team", tags: [], tsUpdated: "2026-12-09T00:57:00Z" });
  const items = (await call(f.d, cfg, { p: "items" })).body.items;
  for (const [n, id] of [[11, ASK], [12, P1]]) {
    const it = items.find((i) => i.id === id);
    const r = await call(f.d, cfg, { method: "POST", p: "reply", body: { viewKey: "maya", id, machine: "laptop", revision: it.revision, text: "Thanks, on it.", operationId: OP(n) } });
    assert.equal(r.body.outcome, "sent", `${id}: ${JSON.stringify(r.body)}`);
    const note = f.posts.find((b) => b.verb === "annotate" && b.qitemId === id);
    assert.ok(note, `${id}: a note was posted`);
    assert.equal(note.hostId, "laptop");
  }
  const it = items.find((i) => i.id === ASK);
  f.laptop.set(ASK, ask({ summary: "Which database for the importer (reworded)?", tsUpdated: "2026-12-09T01:02:00Z", decisionRevision: "dr1-cccc" }));
  const n0 = f.posts.length;
  const r = await call(f.d, cfg, { method: "POST", p: "reply", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, text: "Another note.", operationId: OP(13) } });
  assert.equal(r.code, 409);
  assert.equal(r.body.outcome, "changed");
  assert.equal(f.posts.length, n0, "nothing sent");
});

test("an answer that landed while the page didn't hear back: its check finds it, says what happened next, and Decided keeps it", async () => {
  const f = fake(), cfg = cfgOf();
  const it = await listed(f, cfg);
  f.d.dropAfter = true;
  const first = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, choices: { q1: "a" }, operationId: OP(12) } });
  assert.equal(first.body.outcome, "unknown", "not confirmed: it may have landed");
  f.d.dropAfter = false;
  // The page's check: the same answer again. Core holds it closed with this person's answer, so it isn't sent twice.
  const n = f.posts.length;
  const check = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, choices: { q1: "a" }, operationId: OP(12) } });
  assert.equal(check.code, 409);
  assert.equal(f.posts.length, n, "nothing sent again");
  assert.equal(check.body.next?.reply?.id, REPLY, "what happened next: the agent has the answer");
  const dec = await call(f.d, cfg, { p: "items?layer=decided" });
  assert.ok(dec.body.items.some((i) => i.id === ASK && i.machine === "laptop"), "Decided keeps it");
});

test("a question closed by someone else's answer isn't kept as this person's", async () => {
  const f = fake(), cfg = cfgOf();
  const it = await listed(f, cfg);
  f.laptop.set(ASK, { ...f.laptop.get(ASK), state: "done", answers: [{ text: "Postgres", by: "sam@external", at: "2026-12-09T01:04:00Z" }] });
  const r = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, choices: { q1: "a" }, operationId: OP(13) } });
  assert.equal(r.code, 409);
  assert.equal(r.body.next, undefined);
  assert.equal(r.body.already?.words, "Postgres", "where it was answered, with the words given there, kept beside next");
  const dec = await call(f.d, cfg, { p: "items?layer=decided" });
  assert.ok(!dec.body.items.some((i) => i.id === ASK));
});

test("an older held row isn't missed: the rows parked on the question are read from the asker's blocked rows, and each read by its id after", async () => {
  const f = fake(), cfg = cfgOf();
  for (let n = 0; n < 60; n++) { const id = `qitem-20261209010${String(n).padStart(3, "0")}-aaaa${String(n).padStart(4, "0")}`; f.laptop.set(id, { ...other(), qitemId: id, summary: `Newer work ${n}`, tsUpdated: `2026-12-09T01:${String(n).padStart(2, "0")}:30Z` }); }
  const it = await listed(f, cfg);
  const r = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, choices: { q1: "a" }, operationId: OP(20) } });
  assert.deepEqual(r.body.next.held.map((h) => [h.id, h.state]), [[HELD, "pending"]], "found though 60 newer rows came after it");
});

test("Decided credits who actually answered: a collaborator answering in this person's view is kept as them", async () => {
  const f = fake(), cfg = cfgOf();
  const it = await listed(f, cfg);
  const r = {};
  await needs({ method: "POST", url: "http://x/api/places/needs/answer" }, {}, { path: "answer", viewer: { owner: true, entityId: "maya", actorEntityId: "sam" }, daemon: f.d, cfg,
    json: (_r, c, b) => { r.code = c; r.body = b; return true; }, readBody: async () => JSON.stringify({ viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, choices: { q1: "a" }, operationId: OP(21) }) });
  assert.equal(r.body.outcome, "recorded", JSON.stringify(r.body));
  f.laptop.clear();   // read from Studio's note now
  const d = await call(f.d, cfg, { p: "items?layer=decided" });
  assert.equal(d.body.items.find((i) => i.id === ASK)?.ask?.recorded?.by?.address, "sam@external");
});

test("Decided reads another machine's closed answer once, not on every visit", async () => {
  const f = fake(), cfg = cfgOf();
  const it = await listed(f, cfg);
  await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, choices: { q1: "a" }, operationId: OP(22) } });
  await call(f.d, cfg, { p: "items?layer=decided" });
  const before = f.reads.filter((x) => x.startsWith(`/api/queue/${ASK}?host=`)).length;
  await call(f.d, cfg, { p: "items?layer=decided" });
  assert.equal(f.reads.filter((x) => x.startsWith(`/api/queue/${ASK}?host=`)).length, before, "kept: a closed row doesn't change");
});

test("Withdraw on a question in two parts closes the whole of it (closeAsk), as typed words do", async () => {
  const f = fake(), cfg = cfgOf();
  f.laptop.set(ASK, ask({ humanQuestions: [...ask().humanQuestions, { id: "q2", question: "When?", options: [{ id: "n", label: "Now" }, { id: "l", label: "Later" }] }] }));
  await listed(f, cfg);
  const r = await call(f.d, cfg, { method: "POST", p: "layer", body: { viewKey: "maya", id: ASK, machine: "laptop", layer: "withdrawn", reason: "Not needed now" } });
  const sent = f.posts.find((b) => b.verb === "answer");
  assert.ok(sent, JSON.stringify(r.body));
  assert.equal(sent.closeAsk, true);
});

test("Already done: Core's answer with the words 'Already done.' (closeAsk on a question in two parts); no option, no other words", async () => {
  const f = fake(), cfg = cfgOf();
  f.laptop.set(ASK, ask({ humanQuestions: [...ask().humanQuestions, { id: "q2", question: "When?", options: [{ id: "n", label: "Now" }, { id: "l", label: "Later" }] }] }));
  let it = await listed(f, cfg);
  const r = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, already: true, choices: { q1: "a" }, text: "SQLite", operationId: OP(40) } });
  assert.equal(r.body.outcome, "recorded", JSON.stringify(r.body));
  const sent = f.posts.filter((b) => b.verb === "answer");
  assert.equal(sent.length, 1, "one answer");
  assert.equal(sent[0].decision, "Already done."); assert.equal(sent[0].closeAsk, true); assert.equal(sent[0].optionId, undefined); assert.equal(sent[0].questionId, undefined);
  // A one-question card: the same words, nothing extra.
  const g = fake(), cfg2 = cfgOf();
  it = await listed(g, cfg2);
  await call(g.d, cfg2, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, already: true, operationId: OP(41) } });
  const one = g.posts.find((b) => b.verb === "answer");
  assert.equal(one.decision, "Already done."); assert.equal(one.closeAsk, undefined);
});

// Two steps ticked one after the other both land, though the page sent both at the revision it read (the first moved
// Core's revision). A step's tick answers only that step, so it's taken at Core's current revision while the step is still open; any other
// answer at a stale revision is still refused.
test("steps: two ticks sent at the revision the page read both land; a real question's answer at that stale revision is still refused", async () => {
  const f = fake(), cfg = cfgOf();
  const step = (id, q) => ({ id, question: q, options: [{ id: "done", label: "Done" }, { id: "not-yet", label: "Not yet" }] });
  f.laptop.set(ASK, ask({ humanQuestions: [step("copy", "Copy the archive"), step("check", "Check the backup ran"), step("nas", "Connect the NAS")], humanAnswers: {} }));
  // Core as it is for a partial answer: the one question recorded, the revision moved, the ask open until every question has one.
  f.d.post = async (_p, b) => {
    f.posts.push(b);
    const r = f.laptop.get(b.qitemId);
    if (b.expectedRevision !== undefined && r.decisionRevision !== b.expectedRevision) return { status: 409, body: { error: "decision_revision_changed", message: "stale" } };
    const answers = { ...(r.humanAnswers ?? {}), [b.questionId]: b.optionId }, n = Object.keys(answers).length;
    // As Core does: tsUpdated moves with the answer (so Studio's own revision of an aggregate row moves too).
    f.laptop.set(b.qitemId, { ...r, humanAnswers: answers, decisionRevision: `dr1-step${n}`, tsUpdated: `2026-12-09T01:0${n}:30Z`, ...(n === r.humanQuestions.length ? { state: "done" } : {}) });
    return { status: 200, body: { ok: true, outcome: "recorded" } };
  };
  const it = await listed(f, cfg);
  // The page sends the ask's shape it drew with a step's tick (CodeRabbit A1 on #5538): the step is taken at Core's revision only with it.
  const one = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, shape: it.shape, seen: it.ask?.answers ?? {}, choices: { copy: "done" }, operationId: OP(50) } });
  const two = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, shape: it.shape, seen: it.ask?.answers ?? {}, choices: { check: "done" }, operationId: OP(51) } });
  assert.equal(one.body.outcome, "partial", JSON.stringify(one.body)); assert.equal(two.body.outcome, "partial", JSON.stringify(two.body));
  assert.deepEqual(f.laptop.get(ASK).humanAnswers, { copy: "done", check: "done" });
  // Words, or "not-yet" on a step, at the stale revision: refused as before (only a step's own Done is taken at Core's current revision).
  const stale = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, choices: { nas: "not-yet" }, operationId: OP(52) } });
  assert.equal(stale.body.outcome, "changed");
  assert.deepEqual(f.laptop.get(ASK).humanAnswers, { copy: "done", check: "done" });
});

// CodeRabbit on #5538 (12:44Z): a step's tick is taken at Core's current revision only while the ask reads as the person saw it; two ticks
// in flight at once both land; a tick Core already recorded, sent again by the page's check, reads as landed.
function stepsFake() {
  const f = fake();
  const step = (id, q) => ({ id, question: q, options: [{ id: "done", label: "Done" }, { id: "not-yet", label: "Not yet" }] });
  f.laptop.set(ASK, ask({ humanQuestions: [step("copy", "Copy the archive"), step("check", "Check the backup ran"), step("nas", "Connect the NAS")], humanAnswers: {} }));
  f.d.post = async (_p, b) => {
    f.posts.push(b);
    // Both requests read the row before either writes (the overlap), then Core checks each revision as it comes.
    await new Promise((r) => setImmediate(r));
    const r = f.laptop.get(b.qitemId);
    if (b.expectedRevision !== undefined && r.decisionRevision !== b.expectedRevision) return { status: 409, body: { error: "decision_revision_changed", message: "stale" } };
    const answers = { ...(r.humanAnswers ?? {}), [b.questionId]: b.optionId }, n = Object.keys(answers).length;
    f.laptop.set(b.qitemId, { ...r, humanAnswers: answers, decisionRevision: `dr1-step${n}`, tsUpdated: `2026-12-09T01:0${n}:30Z`, ...(n === r.humanQuestions.length ? { state: "done" } : {}) });
    return { status: 200, body: { ok: true, outcome: "recorded" } };
  };
  return f;
}
test("steps: two ticks in flight at once (both at the revision read before either wrote) both land; Core's refusal of the second is retried", async () => {
  const f = stepsFake(), cfg = cfgOf();
  const it = await listed(f, cfg);
  const [one, two] = await Promise.all([
    call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, shape: it.shape, seen: it.ask?.answers ?? {}, choices: { copy: "done" }, operationId: OP(60) } }),
    call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, shape: it.shape, seen: it.ask?.answers ?? {}, choices: { check: "done" }, operationId: OP(61) } })]);
  assert.deepEqual([one.body.outcome, two.body.outcome], ["partial", "partial"], JSON.stringify([one.body, two.body]));
  assert.deepEqual(f.laptop.get(ASK).humanAnswers, { copy: "done", check: "done" });
});
test("steps: a tick on an ask reworded since the page read it is refused as changed; a tick with no shape keeps the revision check", async () => {
  const f = stepsFake(), cfg = cfgOf();
  const it = await listed(f, cfg);
  f.laptop.set(ASK, { ...f.laptop.get(ASK), summary: "Set up the office storage, and the second site too", decisionRevision: "dr1-reworded" });
  const r = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, shape: it.shape, seen: it.ask?.answers ?? {}, choices: { copy: "done" }, operationId: OP(62) } });
  assert.equal(r.body.outcome, "changed", JSON.stringify(r.body)); assert.equal(f.posts.filter((b) => b.verb === "answer").length, 0, "nothing sent");
  const g = stepsFake(), cfg2 = cfgOf(), it2 = await listed(g, cfg2);
  g.laptop.set(ASK, { ...g.laptop.get(ASK), humanAnswers: { nas: "done" }, decisionRevision: "dr1-other", tsUpdated: "2026-12-09T01:05:00Z" });   // as Core moves both
  const bare = await call(g.d, cfg2, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it2.revision, choices: { copy: "done" }, operationId: OP(63) } });
  assert.equal(bare.body.outcome, "changed", "the Conversation card sends no shape: its stale revision is refused, as before");
});
test("steps: a tick Core already recorded (its answer lost on the way) reads as landed on the page's check, never as changed", async () => {
  const f = stepsFake(), cfg = cfgOf();
  const it = await listed(f, cfg);
  const body = { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, shape: it.shape, seen: it.ask?.answers ?? {}, choices: { copy: "done" }, operationId: OP(64) };
  await call(f.d, cfg, { method: "POST", p: "answer", body });   // recorded; say the page never got this answer
  const again = await call(f.d, cfg, { method: "POST", p: "answer", body });   // the page's check: the same answer, the same revision
  assert.equal(again.body.ok, true, JSON.stringify(again.body)); assert.equal(again.body.outcome, "already");
  assert.equal(again.body.item.ask.answers.copy, "done");
  assert.equal(f.posts.filter((b) => b.verb === "answer").length, 1, "never sent twice");
});

// CodeRabbit's 15:01Z review of #5538.
test("steps: a tick on an ask whose evidence changed while another step was done is refused as changed: the evidence is in the shape, so the tick keeps Core's revision check", async () => {
  const f = stepsFake(), cfg = cfgOf();
  f.laptop.set(ASK, { ...f.laptop.get(ASK), evidenceRef: "old-backup.png" });
  const it = await listed(f, cfg);
  // Another step done and the evidence replaced: Core's revision moves with both (it covers the evidence pointer).
  f.laptop.set(ASK, { ...f.laptop.get(ASK), evidenceRef: "new-backup.png", humanAnswers: { check: "done" }, decisionRevision: "dr1-new-evidence", tsUpdated: "2026-12-09T01:08:00Z" });
  const r = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, shape: it.shape, seen: it.ask?.answers ?? {}, choices: { copy: "done" }, operationId: OP(70) } });
  assert.equal(r.body.outcome, "changed", JSON.stringify(r.body)); assert.equal(f.posts.filter((b) => b.verb === "answer").length, 0, "nothing sent");
});
test("steps: a relay that moved Core's revision with no step newly done keeps the exact-revision check: the stale tick is refused", async () => {
  const f = stepsFake(), cfg = cfgOf();
  const it = await listed(f, cfg);
  f.laptop.set(ASK, { ...f.laptop.get(ASK), decisionRevision: "dr1-relayed", tsUpdated: "2026-12-09T01:09:00Z" });   // a relay Studio can't see
  const r = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, shape: it.shape, seen: it.ask?.answers ?? {}, choices: { copy: "done" }, operationId: OP(71) } });
  assert.equal(r.body.outcome, "changed", JSON.stringify(r.body)); assert.equal(f.posts.filter((b) => b.verb === "answer").length, 0);
});
test("steps: the last tick Core already holds, on a complete set still open (its return didn't finish), calls Core's resume, never a bare success", async () => {
  const f = stepsFake(), cfg = cfgOf();
  const it = await listed(f, cfg);
  f.laptop.set(ASK, { ...f.laptop.get(ASK), humanAnswers: { copy: "done", check: "done", nas: "done" }, decisionRevision: "dr1-step3", tsUpdated: "2026-12-09T01:03:30Z" });   // saved, still open
  const post = f.d.post;
  f.d.post = async (p, b) => {
    if (b.verb === "answer" && b.questionId === undefined && b.optionId === undefined && b.decision === undefined) {   // Core's resume
      f.posts.push(b); f.laptop.set(b.qitemId, { ...f.laptop.get(b.qitemId), state: "done" });
      return { status: 200, body: { ok: true, createdQitemId: "qitem-20261209010400-reply0001", answer: { outcome: "answered", unanswered: [] } } };
    }
    return post(p, b);
  };
  const r = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, shape: it.shape, seen: it.ask?.answers ?? {}, choices: { nas: "done" }, operationId: OP(72) } });
  const sent = f.posts.filter((b) => b.verb === "answer");
  assert.equal(sent.length, 1, "one call: the resume"); assert.equal(sent[0].questionId, undefined); assert.equal(sent[0].optionId, undefined);
  assert.equal(r.body.outcome, "recorded", JSON.stringify(r.body)); assert.equal(f.laptop.get(ASK).state, "done");
});

// CodeRabbit's 16:28Z review of #5538.
test("steps: an agent's relay on another question, beside a step newly done, keeps the tick on Core's revision check: the stale tick is refused", async () => {
  const f = stepsFake(), cfg = cfgOf();
  const it = await listed(f, cfg);
  f.laptop.set(ASK, { ...f.laptop.get(ASK), humanAnswers: { check: "done" }, decisionRevision: "dr1-relay-and-step", tsUpdated: "2026-12-09T01:09:00Z",
    relayedAnswers: { relays: [{ kind: "relay", questionId: "copy", optionId: "not-yet", by: "dev-build@team", at: "2026-12-09T01:08:00Z" }], corrections: [], returnId: null } });
  const r = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, shape: it.shape, seen: it.ask?.answers ?? {}, choices: { copy: "done" }, operationId: OP(80) } });
  assert.equal(r.body.outcome, "changed", JSON.stringify(r.body)); assert.equal(f.posts.filter((b) => b.verb === "answer").length, 0, "nothing sent");
});
test("steps: a typed answer the page drew is the same answer when its contents are: the tick is still taken at Core's revision", async () => {
  const f = stepsFake(), cfg = cfgOf();
  f.laptop.set(ASK, { ...f.laptop.get(ASK), humanAnswers: { nas: { text: "Use the old one", placement: "typed" } } });
  const it = await listed(f, cfg);
  f.laptop.set(ASK, { ...f.laptop.get(ASK), humanAnswers: { nas: { text: "Use the old one", placement: "typed" }, check: "done" }, decisionRevision: "dr1-check", tsUpdated: "2026-12-09T01:09:00Z" });
  const r = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, shape: it.shape, seen: JSON.parse(JSON.stringify(it.ask?.answers ?? {})), choices: { copy: "done" }, operationId: OP(81) } });
  assert.notEqual(r.body.outcome, "changed", JSON.stringify(r.body)); assert.equal(f.laptop.get(ASK).humanAnswers.copy, "done");
});
test("steps: a complete set still open is resumed when the tick's seen already matches Core, and when the retry finds it complete", async () => {
  const resumeOn = (f) => { const post = f.d.post; f.d.post = async (p, b) => {
    if (b.verb === "answer" && b.questionId === undefined && b.optionId === undefined && b.decision === undefined) {
      f.posts.push(b); f.laptop.set(b.qitemId, { ...f.laptop.get(b.qitemId), state: "done" });
      return { status: 200, body: { ok: true, createdQitemId: "qitem-20261209011000-reply0002", answer: { outcome: "answered", unanswered: [] } } };
    }
    return post(p, b); }; };
  // Seen equals Core's whole map: nothing new, so no revision bypass, but the open complete set is still resumed.
  const f = stepsFake(), cfg = cfgOf(); resumeOn(f);
  f.laptop.set(ASK, { ...f.laptop.get(ASK), humanAnswers: { copy: "done", check: "done", nas: "done" }, decisionRevision: "dr1-all3" });
  const it = await listed(f, cfg);
  const r = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, shape: it.shape, seen: it.ask?.answers ?? {}, choices: { nas: "done" }, operationId: OP(82) } });
  assert.equal(f.posts.filter((b) => b.verb === "answer" && b.questionId === undefined).length, 1, JSON.stringify(r.body)); assert.equal(f.laptop.get(ASK).state, "done");
  // Another request stores the last step (its return lost) while this one is in flight: the handler reads the set incomplete, its own POST
  // meets Core's refusal (the other request moved the revision), and the retry's read finds the set complete and open, so it resumes it.
  const g = stepsFake(), cfg2 = cfgOf(); resumeOn(g);
  g.laptop.set(ASK, { ...g.laptop.get(ASK), humanAnswers: { copy: "done", check: "done" }, decisionRevision: "dr1-two" });
  const it2 = await listed(g, cfg2);
  const inner = g.d.post; let raced = false;
  g.d.post = async (p, b) => {
    if (!raced && b.verb === "answer" && b.questionId === "nas") {
      raced = true; g.posts.push(b);
      g.laptop.set(ASK, { ...g.laptop.get(ASK), humanAnswers: { copy: "done", check: "done", nas: "done" }, decisionRevision: "dr1-three-open", tsUpdated: "2026-12-09T01:09:30Z" });
      return { status: 409, body: { error: "decision_revision_changed", message: "stale" } };
    }
    return inner(p, b);
  };
  const r2 = await call(g.d, cfg2, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it2.revision, shape: it2.shape, seen: it2.ask?.answers ?? {}, choices: { nas: "done" }, operationId: OP(83) } });
  const sent2 = g.posts.filter((b) => b.verb === "answer");
  assert.deepEqual(sent2.map((b) => b.questionId ?? "resume"), ["nas", "resume"], JSON.stringify(r2.body));
  assert.equal(g.laptop.get(ASK).state, "done");
});
