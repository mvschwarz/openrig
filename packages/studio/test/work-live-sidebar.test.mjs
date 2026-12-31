// Live's two readings in the drawer (live-sidebar.mjs): a slice's chain and how long each agent has had it; what an agent has, what waits for
// it and what it finished. What the log doesn't hold is left out, never guessed.
import test from "node:test";
import assert from "node:assert/strict";
import { toHtml } from "./browser/tpl-string.mjs";
import { sliceModel, agentModel, sliceTpl, agentTpl, stateWords, span, isAgent, namesOf, peekClick, sliceRef, SIDEBAR_KINDS, EARLIER_MAX } from "../web/places/work/live-sidebar.mjs";

const NOW = Date.parse("2026-12-20T12:00:00Z"), min = (n) => NOW - n * 60_000, FROM = min(600);
const ctx = { href: (t) => (t.agent ? `/agents/${t.agent}${t.about ? `?about=${t.about}` : ""}` : `/work/mission/${t.work.mission}/${t.work.slice}`) };
const rq = (id, o) => ({ id, title: `Request ${id}`, from: "lead@bakery", to: "maker@bakery", mission: "site", slice: "02-orders", st: "wait", asked: min(60), since: min(60), backs: 0, how: null, ...o });
const map = (...rs) => new Map(rs.map((r) => [r.id, r]));
const built = rq("a", { st: "done", how: "handed_off", asked: min(300), claimedAt: min(280), doneAt: min(160), since: min(160) });
const check = rq("b", { from: "maker@bakery", to: "reviewer@bakery", asked: min(160), since: min(160) });
// Core's stuck judgement now (Work's rule, from /api/live/stuck): b is unclaimed past its backstop.
const CORE = new Map([["b", { kind: "unclaimed", since: new Date(min(160)).toISOString() }]]);

test("a slice: its requests oldest first, who has it, and how long each agent has had it, waiting apart from working", () => {
  const m = sliceModel(map(check, built, rq("z", { slice: "03-hours" })), { missions: ["site", "m.1"], names: ["02-orders"] }, NOW, CORE);
  assert.deepEqual(m.requests.map((r) => r.id), ["a", "b"]);
  assert.equal(m.cur.id, "b"); assert.equal(m.stuck, true, "Core judges it stuck");
  assert.equal(sliceModel(map(check, built), { missions: ["site"], names: ["02-orders"] }, NOW).stuck, false, "160 minutes alone isn't stuck: only Core's judgement is");
  assert.equal(sliceModel(map({ ...check, st: "claim", since: min(1) }, built), { missions: ["site"], names: ["02-orders"] }, NOW, CORE).stuck, false,
    "picked up since Core's last read (up to a minute old): the unclaimed judgement no longer holds");
  assert.deepEqual(m.held.map((h) => [h.address, h.wait / 60_000, h.work / 60_000]), [["maker@bakery", 20, 120], ["reviewer@bakery", 160, 0]]);
});

test("a request the log never saw picked up has no time with its agent, and doesn't say how long it took", () => {
  const r = rq("a", { st: "done", how: "done", since: min(5) });
  assert.deepEqual(sliceModel(map(r), { missions: ["site"], names: ["02-orders"] }, NOW).held, []);
  assert.equal(stateWords(r, NOW).text, "Done");
  assert.equal(stateWords(built, NOW).text, "Handed on · took 2h");
});

test("on hold is never stuck and never counted as waiting", () => {
  const blocked = rq("a", { hold: true, since: min(30) }), old = rq("b", { asked: min(3000), since: min(3000) });
  const m = sliceModel(map(blocked, old), { missions: ["site"], names: ["02-orders"] }, NOW);
  assert.equal(m.cur, null); assert.equal(m.stuck, false); assert.deepEqual(m.held, []);
  assert.equal(stateWords(blocked, NOW).text, "On hold");
  assert.equal(agentModel(map(blocked, old), "maker@bakery", NOW, FROM).hold, 2);
});

test("an agent: what it has, what waits (longest first), what it finished since the window opened (newest first), and when it was working", () => {
  const m = agentModel(map(built, rq("c", { st: "claim", asked: min(40), since: min(30), claimedAt: min(30) }), rq("d", { since: min(10) }), rq("e", { since: min(50) }),
    rq("f", { st: "done", how: "done", claimedAt: min(90), doneAt: min(70), since: min(70) }), rq("g", { st: "done", how: "done", doneAt: min(900), since: min(900) }), check), "maker@bakery", NOW, FROM);
  assert.deepEqual([m.has, m.waiting, m.done].map((l) => l.map((r) => r.id)), [["c"], ["e", "d"], ["f", "a"]]);
  assert.deepEqual(m.busy.map(([a, b]) => [(NOW - a) / 60_000, (NOW - b) / 60_000]), [[30, 0], [90, 70], [280, 160]]);
});

test("the slice's reading: names link to the agents, a stuck one offers to ask its agent, an untitled request says so", () => {
  const out = toHtml(sliceTpl({ read: "complete", requests: map(built, { ...check, title: null }), now: NOW, from: FROM, stuck: CORE, place: () => ({ title: "Online orders", missionTitle: "New website", step: "In review" }) }, "site/02-orders", ctx));
  assert.match(out, /New website · In review/); assert.match(out, /Waiting for reviewer for 2h 40m; nobody has picked it up\./); assert.match(out, /class="wait late"/);
  const quiet = toHtml(sliceTpl({ read: "complete", requests: map(built, { ...check, st: "claim", since: min(100) }), now: NOW, from: FROM, stuck: new Map([["b", { kind: "stalled", since: new Date(min(100)).toISOString() }]]) }, "site/02-orders", ctx));
  assert.match(quiet, /reviewer has had it for 1h 40m with no sign of work\./, "a claim Core reads as stalled");
  assert.doesNotMatch(toHtml(sliceTpl({ read: "complete", requests: map(built, check), now: NOW, from: FROM }, "site/02-orders", ctx)), /Ask reviewer|late/, "no judgement (a past moment, or not known): no stuck words");
  assert.match(out, /href="\/agents\/reviewer@bakery\?about=b">Ask reviewer about it</);
  assert.match(out, /href="\/agents\/maker@bakery"/); assert.match(out, /Untitled request/);
  assert.match(toHtml(sliceTpl({ read: "complete", requests: new Map(), now: NOW, from: FROM }, "site/09-none", ctx)), /Nobody has been asked yet\./);
});

test("two agents with one short name on different teams are told apart; everyone else stays short", () => {
  const name = namesOf(["qa@website", "qa@deliveries", "maker@bakery", "maker@bakery", null]);
  assert.deepEqual(["qa@website", "qa@deliveries", "maker@bakery", null].map(name), ["qa · website", "qa · deliveries", "maker", "someone"]);
  const out = toHtml(sliceTpl({ read: "complete", requests: map({ ...built, to: "qa@website" }, { ...check, to: "qa@deliveries" }), now: NOW, from: FROM, stuck: CORE }, "site/02-orders", ctx));
  assert.match(out, /Waiting for qa · deliveries for 2h 40m; nobody has picked it up\./); assert.match(out, /href="\/agents\/qa@website"[^>]*>qa · website</); assert.match(out, />lead</);
});

test("the agent's reading: each entry links to its slice, work in no slice says so, a long history is cut and counted, and text is escaped", () => {
  const many = Array.from({ length: EARLIER_MAX + 4 }, (_, i) => rq(`n${i}`, { st: "done", how: "done", since: min(20 + i), doneAt: min(20 + i) }));
  const out = toHtml(agentTpl({ read: "complete", requests: map(rq("x", { title: "<img src=x>", st: "claim", since: min(3), slice: null }), ...many), now: NOW, from: FROM }, "maker@bakery", ctx));
  assert.match(out, /Working on 1 thing\./); assert.match(out, /Not in a slice/); assert.match(out, /And 4 more\./);
  assert.match(out, /href="\/work\/mission\/site\/02-orders"/); assert.match(out, /&lt;img src=x&gt;/); assert.doesNotMatch(out, /<img/);
  assert.match(toHtml(agentTpl({ read: "complete", requests: new Map(), now: NOW, from: FROM }, "maker@bakery", ctx)), /Free right now\..*Nothing finished yet\./s);
});

test("a plain click opens the reading beside the page; a modified click follows the link; people have no reading", () => {
  const got = []; let stopped = 0; const c = { peek: (t) => got.push(t) }, e = (o = {}) => ({ button: 0, preventDefault: () => { stopped++; }, ...o });
  peekClick(c, SIDEBAR_KINDS[0], sliceRef("site", "02-orders"))(e()); peekClick(c, SIDEBAR_KINDS[1], "maker@bakery")(e({ metaKey: true }));
  assert.deepEqual(got, [{ kind: "live-slice", ref: "site/02-orders" }]); assert.equal(stopped, 1);
  assert.deepEqual(["maker@bakery", "maker@bakery@machine", "maya@external", "person:maya", "maker", null].map(isAgent), [true, true, false, false, false, false]);
  assert.deepEqual([0, 59, 60, 125, 1440 * 3].map((n) => span(n * 60_000)), ["0m", "59m", "1h", "2h 5m", "3d"]);
});


test("a cold slice link carries its project and never includes a namesake project's requests", () => {
  const requests = map(rq("green", { project: "green", title: "Green only" }), rq("blue", { project: "blue", title: "Blue only" }));
  assert.equal(sliceRef("site", "02-orders", "green"), "green/site/02-orders");
  const h = toHtml(sliceTpl({ read: "complete", requests, now: NOW, from: FROM }, "green/site/02-orders", ctx));
  assert.match(h, /Green only/); assert.doesNotMatch(h, /Blue only/);
});

test("Core's stuck judgement holds only while it still describes the request: a later hold, or a send-back and fresh claim, retires it", async () => {
  const { stuckNowOf } = await import("../web/places/work/live-stuck.mjs");
  const read = min(10);   // Core judged it 10 minutes ago: stalled since the claim 3 h ago
  const judged = new Map([["q", { kind: "stalled", since: new Date(min(180)).toISOString(), at: read }]]);
  const claim = rq("q", { st: "claim", since: min(180), claimedAt: min(180), movedAt: min(180) });
  assert.ok(stuckNowOf(judged, claim), "unchanged since the judgement: still stuck");
  assert.equal(stuckNowOf(judged, { ...claim, hold: true, movedAt: min(5) }), null, "parked after it: rightly quiet, not stuck");
  assert.equal(stuckNowOf(judged, { ...claim, since: min(2), movedAt: min(2) }), null, "sent back and claimed again after it: a fresh claim, not quiet for the old one's time");
  assert.equal(stuckNowOf(judged, { ...claim, st: "wait", movedAt: min(4) }), null, "sent back: no longer a stalled claim");
  assert.ok(stuckNowOf(new Map([["q", { kind: "stalled", since: "", at: null }]]), claim), "a judgement with no read time still holds in its own state");
  assert.equal(stuckNowOf(judged, { ...claim, hold: true }), null, "held at all: Work's rule leaves a hold out");
});

test("a stuck judgement is retired by a move from the second its reads began, as the daemon dates events (whole seconds, from its log)", async () => {
  const { stuckNowOf } = await import("../web/places/work/live-stuck.mjs");
  const { stepOf, applyLog } = await import("../web/live-log.mjs");
  // Event-bus shape: created_at "YYYY-MM-DD HH:MM:SS", whole seconds.
  const ev = (seq, type, at, o = {}) => ({ seq, type, qitemId: "q", createdAt: at, ...o });
  const asked = ev(1, "queue.created", "2026-12-21 07:00:00", { sourceSession: "lead@t", destinationSession: "maker@t", summary: "q", project: null, mission: null, slice: null, gates: [] });
  const claimed = ev(2, "queue.claimed", "2026-12-21 07:00:05", { destinationSession: "maker@t" });
  const back = (seq, at) => ev(seq, "queue.unclaimed", at, { destinationSession: "maker@t", reason: "x" });
  const reclaim = (seq, at) => ev(seq, "queue.claimed", at, { destinationSession: "maker@t" });
  const judged = (atIso) => new Map([["q", { kind: "stalled", since: "2026-12-21T07:00:05Z", at: Date.parse(atIso) }]]);
  const req = (evs) => applyLog(evs.map((e) => stepOf(e)).filter(Boolean)).requests.get("q");
  // The reads began at 10:00:00.100; the request was sent back and claimed again at .500 and .800, both logged as 10:00:00.
  const sameSecond = req([asked, claimed, back(3, "2026-12-21 10:00:00"), reclaim(4, "2026-12-21 10:00:00")]);
  assert.equal(stuckNowOf(judged("2026-12-21T10:00:00.100Z"), sameSecond), null, "a move in the read's own second: dropped, never kept for the old claim");
  // The reads began at 10:00:00.200 and took a while: the claimed list came back with the old claim, the send-back and fresh claim were
  // logged at 10:00:01 while the other list was still being read.
  const midRead = req([asked, claimed, back(3, "2026-12-21 10:00:01"), reclaim(4, "2026-12-21 10:00:01")]);
  assert.equal(stuckNowOf(judged("2026-12-21T10:00:00.200Z"), midRead), null, "moved while the reads were under way: dropped");
  const before = req([asked, claimed, back(3, "2026-12-21 09:59:58"), reclaim(4, "2026-12-21 09:59:59")]);
  assert.ok(stuckNowOf(new Map([["q", { kind: "stalled", since: "2026-12-21T09:59:59Z", at: Date.parse("2026-12-21T10:00:00.100Z") }]]), before), "moved before the reads began: Core judged this claim, so it stands");
  assert.ok(stuckNowOf(judged("2026-12-21T10:00:00.100Z"), req([asked, claimed])), "unchanged stalled claim: kept");
});

test("same-named agents are told apart by rig, and by machine too when their rigs share a name on two machines", () => {
  const name = namesOf(["qa@website@mac-mini", "qa@website@vps-2", "qa@shop", "maker@website@mac-mini"]);
  assert.deepEqual(["qa@website@mac-mini", "qa@website@vps-2", "qa@shop", "maker@website@mac-mini"].map(name), ["qa · website · mac-mini", "qa · website · vps-2", "qa · shop", "maker"]);
});

// The drawer shows the page's moment, and only what had happened by then: a request asked after that moment isn't there yet, however the
// moment and its requests were put together (never "Just asked" for one asked later).
test("a reading at a past moment leaves out requests asked after it", () => {
  const later = rq("c", { asked: NOW + 5 * 60_000, since: NOW + 5 * 60_000 });
  const slice = toHtml(sliceTpl({ read: "complete", requests: map(built, check, later), now: NOW, from: FROM }, "site/02-orders", ctx));
  assert.doesNotMatch(slice, /Request c|Just asked/, "the slice: not asked yet at this moment");
  assert.match(slice, /Request b/);
  const agent = toHtml(agentTpl({ read: "complete", requests: map(built, check, later), now: NOW, from: FROM }, "maker@bakery", ctx));
  assert.doesNotMatch(agent, /Request c|Just asked/, "the agent: not asked yet at this moment");
});
