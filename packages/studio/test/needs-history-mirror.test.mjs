// History on a box whose questions went to the network the "seat" way (an older Core): a card the box's agent closed with no answer recorded,
// while its network copy came back with the person's answer, is in History with that answer, said as given on the network; and History's
// count counts exactly what it lists, so a task closed "Signed in." is in neither. A count of 2 once sat beside
// "Nothing decided yet". Invented daemon, people and rows.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mirrorPass, MIRROR_SETTLE_MS } from "../server/places/needs-notify.mjs";
import { handle as needs, _resetNeedsCache } from "../server/places/needs.mjs";
import { recordedAnswerAttribution } from "../web/places/work/view.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";

const CARD = "qitem-20261223215911-1111111111111111", TASK = "qitem-20261223215400-2222222222222222";
const Q = [{ id: "colour", question: "Which colour for the launch banner?", options: [{ id: "blue", label: "Blue" }, { id: "green", label: "Green" }] }];
const T0 = Date.parse("2026-12-23T22:00:00Z");
test.afterEach(() => { _resetNeedsCache(); _closeStores(); _resetAgents(); });

function box(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "history-mirror-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = { dataDir: dir, daemon: `http://box-${path.basename(dir)}`, daemonId: "d-box", workspace: "Rosa's machine", roots: { work: dir }, needsMirror: true };
  /** @type {Record<string, any>} */
  const rows = {
    [CARD]: { qitemId: CARD, summary: "Which colour for the launch banner?", humanIntent: "decision", humanQuestions: Q, state: "pending", destinationSession: "owner@external",
      sourceSession: "advisor-lead@kernel", tags: [], answers: undefined, tsCreated: "2026-12-23T21:59:11.000Z", tsUpdated: "2026-12-23T21:59:11.000Z" },
    [TASK]: { qitemId: TASK, summary: "Your machine: sign in to Claude", humanIntent: null, state: "done", closureReason: "no-follow-on", resolution: "Signed in.",
      destinationSession: "owner@external", sourceSession: "operator-agent@kernel", tags: [], tsCreated: "2026-12-23T21:54:00.000Z", tsUpdated: "2026-12-23T21:56:32.000Z" },
  };
  let open = [CARD];
  let cleared = [];
  const reads = /** @type {string[]} */ ([]), failing = new Set();
  const d = async (/** @type {string} */ p) => {
    const u = new URL(p, "http://d");
    if (u.pathname === "/api/team-operations/capabilities") return { status: 200, body: { capabilities: { "needs-me.read": "supported" } } };
    if (u.pathname === "/api/attention" && !u.searchParams.get("view")) return { status: 200, body: { items: [], perspective: { actingAs: { person: "owner@external" } } } };
    if (u.pathname === "/api/attention") return { status: 200, body: { readAt: "x", perspective: { basis: "chosen-here" }, sources: [{ source: "queue", state: "available" }],
      items: open.map((id) => ({ kind: "action", id: `queue:${id}`, asker: "advisor-lead@kernel", summary: rows[id].summary })) } };
    if (u.pathname === "/api/queue/list") {
      let o = Object.values(rows);
      const dd = u.searchParams.get("destinationSession"), st = u.searchParams.get("state");
      if (dd) o = o.filter((r) => r.destinationSession === dd);
      if (st) o = o.filter((r) => st.split(",").includes(r.state));
      return { status: 200, body: o.map(({ answers, ...r }) => r) };
    }
    const m = u.pathname.match(/^\/api\/queue\/([^/]+)$/);
    if (m && failing.has(decodeURIComponent(m[1]))) return { status: 503, body: null };
    if (m) { if (m[1].startsWith("qitem-")) reads.push(m[1]); const r = rows[decodeURIComponent(m[1])]; return r ? { status: 200, body: r } : { status: 404, body: null }; }
    return { status: 404, body: null };
  };
  d.post = async () => ({ status: 200, body: { ok: true } });
  const net = { ownerPersonSeat: async () => ({ seat: "person-0123456789abcdef@n-example01", persons: 1 }), boundSeat: async () => "advisor-lead@kernel",
    askPerson: async () => ({ ok: true }) };   // the "seat" way: a plain request to the owner's person seat (no askOwnPerson on this Core)
  let now = T0;
  const pass = () => mirrorPass({ cfg, get: d, post: async () => ({ status: 200 }), net, now: () => now, mirror: true });
  const call = async (/** @type {string} */ p) => { const r = /** @type {any} */ ({}); await needs({ method: "GET", url: `http://x/api/places/needs/${p}` }, {}, { path: p.split("?")[0],
    viewer: { owner: true, entityId: "owner" }, daemon: d, cfg, json: (/** @type {any} */ _r, /** @type {number} */ c, /** @type {any} */ b) => { r.code = c; r.body = b; return true; },
    readBody: async () => "{}", recovery: async () => ({ current: [], cleared }) }); return r.body; };
  return { cfg, rows, reads, failing, pass, call, at: (/** @type {number} */ x) => { now = x; }, close: () => { open = []; },
    clearRecovery: () => { cleared = [{ id: "recovery:cleared", layer: "decided", title: "Recovered" }]; } };
}

test("a seat-way copy answered on the network, its card closed here first with no answer: in History with that answer, and the count agrees", async (t) => {
  const b = box(t);
  // The card goes to the network as a plain request (this Core has no askPerson): the mirror records it the "seat" way.
  await b.pass(); b.at(T0 + MIRROR_SETTLE_MS); await b.pass();
  const req = Object.keys(b.rows).find((id) => id !== CARD && id !== TASK);
  assert.ok(!req, "the copy itself is Core's row, read by its id from the mirror's record");
  // The box's Advisor closes the card first (the network's answer reached it as the request's answer), with no answer recorded on the card.
  Object.assign(b.rows[CARD], { state: "done", closureReason: "no-follow-on", resolution: null, humanAnswers: null, tsUpdated: "2026-12-23T23:42:54.000Z" });
  b.close();
  const { seatCopyOf } = await import("../server/places/needs-notify.mjs");
  const copy = seatCopyOf(b.cfg, CARD);
  assert.ok(copy, "the mirror kept the seat-way copy's request id");
  b.rows[copy] = { qitemId: copy, state: "done", closureReason: "no-follow-on", summary: "Answered: Which colour?", resolution: "Green, but a darker shade", destinationSession: "person-0123456789abcdef@n-example01",
    sourceSession: "advisor-lead@kernel", tsUpdated: "2026-12-23T23:42:38.000Z", tags: [] };
  const count = await b.call("items?layer=decided&count=1");
  const list = await b.call("items?layer=decided");
  assert.equal(count.count, 1, "the answered card only: the task closed 'Signed in.' is no decision");
  assert.deepEqual(list.items.map((/** @type {any} */ i) => i.id), [CARD], "the list shows what the count counts");
  const it = list.items[0];
  assert.equal(it.ask.recorded.text, "Green, but a darker shade", "the person's answer, from Core's row for the copy");
  assert.equal(it.ask.recorded.via, "network");
  assert.equal(recordedAnswerAttribution(it), "on the network", "said as given on the network, naming no one");
  // A second count reads no row again.
  const before = b.reads.length; await b.call("items?layer=decided&count=1"); assert.equal(b.reads.length, before);
});

test("a seat-way copy that closed without the person's answer (canceled, or no words) adds nothing to History", async (t) => {
  const b = box(t);
  await b.pass(); b.at(T0 + MIRROR_SETTLE_MS); await b.pass();
  Object.assign(b.rows[CARD], { state: "done", closureReason: "no-follow-on", resolution: null, tsUpdated: "2026-12-23T23:42:54.000Z" });
  b.close();
  const { seatCopyOf } = await import("../server/places/needs-notify.mjs");
  const copy = seatCopyOf(b.cfg, CARD);
  b.rows[copy] = { qitemId: copy, state: "done", closureReason: "canceled", resolution: "withdrawn by the sender", tsUpdated: "2026-12-23T23:42:38.000Z", tags: [] };
  assert.equal((await b.call("items?layer=decided&count=1")).count, 0);
  assert.deepEqual((await b.call("items?layer=decided")).items, []);
});

// A copy answered after a count saw its card (closed with no answer, the card unchanged since) is counted at the next count,
// as History lists it. A card waiting on its copy is never kept as "not decided".
test("a copy answered after a count saw its card closed with none: the next count counts it, as the list does", async (t) => {
  const b = box(t);
  await b.pass(); b.at(T0 + MIRROR_SETTLE_MS); await b.pass();
  Object.assign(b.rows[CARD], { state: "done", closureReason: "no-follow-on", resolution: null, tsUpdated: "2026-12-23T23:42:54.000Z" });
  b.close();
  const { seatCopyOf } = await import("../server/places/needs-notify.mjs");
  const copy = seatCopyOf(b.cfg, CARD);
  b.rows[copy] = { qitemId: copy, state: "pending", tsUpdated: "2026-12-23T23:40:00.000Z", tags: [] };
  assert.equal((await b.call("items?layer=decided&count=1")).count, 0, "the copy isn't answered yet");
  Object.assign(b.rows[copy], { state: "done", closureReason: "no-follow-on", summary: "Answered: Which colour?", resolution: "Green", tsUpdated: "2026-12-23T23:45:00.000Z" });
  assert.equal((await b.call("items?layer=decided&count=1")).count, 1, "counted once the copy is answered, the card unchanged");
  assert.deepEqual((await b.call("items?layer=decided")).items.map((/** @type {any} */ i) => i.id), [CARD]);
});

// The mirror's quick count covers local decision cards. The full History read also includes cleared recovery cards;
// opening History replaces either scoped quick count with the assembled card count.
test("mirrored quick count names local cards while full History includes a cleared recovery card", async (t) => {
  for (const on of [false, true]) {
    _resetNeedsCache();
    const b = box(t); b.cfg.needsMirror = on;
    Object.assign(b.rows[CARD], { state: "done", closureReason: "no-follow-on", resolution: "Closed by its agent.", tsUpdated: "2026-12-23T22:10:00.000Z" }); b.close();
    const side = await b.call("items?layer=decided&count=1"), list = await b.call("items?layer=decided");
    if (on) { assert.equal(side.countScope, "local-cards"); assert.equal(side.count, list.count); }
    else { assert.equal(side.countScope, "closed-items"); assert.equal(list.count, 0); assert.ok(side.count > list.count); }
  }
  const b = box(t);
  b.clearRecovery();
  const side = await b.call("items?layer=decided&count=1"), list = await b.call("items?layer=decided");
  assert.equal(side.countScope, "local-cards");
  assert.equal(side.count, 0);
  assert.equal(list.count, 1);
  Object.assign(b.rows[CARD], { state: "done", closureReason: "no-follow-on", resolution: "Green", humanAnswers: { colour: "green" }, tsUpdated: "2026-12-23T23:42:54.000Z" });
  b.close();
  const answered = await b.call("items?layer=decided&count=1"), assembled = await b.call("items?layer=decided");
  assert.equal(answered.count, 1, "the quick response counts the viewed person's local decision only");
  assert.equal(assembled.count, 2, "History also includes the cleared recovery card");
});

// A copy that can't be read (a 503) is an answer not known yet: History says it couldn't read everything (Check again), never "nothing".
test("a network copy that can't be read counts as unread in History, never as no answer", async (t) => {
  const b = box(t);
  await b.pass(); b.at(T0 + MIRROR_SETTLE_MS); await b.pass();
  Object.assign(b.rows[CARD], { state: "done", closureReason: "no-follow-on", resolution: null, humanAnswers: null, tsUpdated: "2026-12-23T23:42:54.000Z" }); b.close();
  const { seatCopyOf } = await import("../server/places/needs-notify.mjs");
  b.failing.add(seatCopyOf(b.cfg, CARD));
  const list = await b.call("items?layer=decided");
  assert.ok(list.recordedUnread >= 1, "said as unread");
});

// A decision read in this pass counts even when its verdict can't be kept (its detail read failed, the listed row's choices stand).
test("the mirror-on count counts a decision whose detail read failed", async (t) => {
  const b = box(t);
  Object.assign(b.rows[CARD], { state: "done", closureReason: "no-follow-on", resolution: "green", humanAnswers: { colour: "green" }, tsUpdated: "2026-12-23T23:42:54.000Z" }); b.close();
  b.failing.add(CARD);
  const side = await b.call("items?layer=decided&count=1"), list = await b.call("items?layer=decided");
  assert.equal(side.count, list.items.length, "the count is what the list shows");
  assert.equal(side.count, 1);
});

// The host hands the Needs place the mirror switch, so History's count follows it on a real Studio (not only when a test passes it in).
test("createHost passes needsMirror to the Needs place, and leaves it out when it's off", async (t) => {
  const http = (await import("node:http")).default;
  const { createHost } = await import("../server/host.mjs");
  for (const on of [true, false]) {
    let got = /** @type {any} */ (null);
    const cfg = { port: 0, origins: [], daemon: "http://daemon.invalid", bearer: "", owner: { name: "Sam" }, people: {}, roots: {}, appsRoot: null, ...(on ? { needsMirror: true } : {}) };
    const h = await createHost(cfg, { fetchImpl: async () => new Response("{}", { status: 404 }), accessGate: null,
      places: { needs: async (/** @type {any} */ _q, /** @type {any} */ _s, /** @type {any} */ args) => { got = args.cfg; return args.json(200, { ok: true }); } } });
    const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", () => r(null))); t.after(() => { s.close(); h.close?.(); });
    cfg.port = /** @type {any} */ (s.address()).port;
    await (await fetch(`http://127.0.0.1:${cfg.port}/api/places/needs/items?layer=decided&count=1`)).json();
    assert.equal(got?.needsMirror, on ? true : undefined, on ? "on: passed" : "off: left out");
  }
});
