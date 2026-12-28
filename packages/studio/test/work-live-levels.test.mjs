// Live inside Work (live-work.mjs): the route keeps Calm / Live and By agent on every level; a slice's requests are its pieces; Rows and the
// Diagram read the step board's own rule; a step change in scope reads the records again; the level line names every level.
import test from "node:test";
import assert from "node:assert/strict";
import { toHtml } from "./browser/tpl-string.mjs";
import work from "../web/places/work/index.mjs";
import { piecesOf, piecesTpl, workspaceTpl, missionModel, missionAt, stoodBy, movesScope, levelLine, rowsTpl, boardTpl, diagramTpl, feedTpl, setPlaces, placeOf, liveParams, holderOf, latestOf, viewOf, sayTpl, agentsTpl, feedRows } from "../web/places/work/live-work.mjs";
import { stepOf, applyLog, mergeSteps } from "../web/live-log.mjs";
import { sliceStep, executionHtml } from "../web/places/work/plan.mjs";
import { runNext } from "../server/places/work.mjs";

const ctx = { href: (t) => `/work${work.href(t.work ?? {})}` };
const reqs = (evs) => applyLog(evs.map((e) => stepOf(e)).filter(Boolean)).requests;
const ev = (o) => ({ seq: o.seq, type: o.type ?? "queue.created", createdAt: "2026-12-20T10:00:00Z", qitemId: o.id, sourceSession: "a@x", destinationSession: "b@x", ...o });

test("the route: ?live=1 and ?as=rows|board|diagram round-trip on All work, a project and a mission, and nowhere else", () => {
  for (const r of [{ missions: "all", live: true }, { project: "bakery", live: true, as: "diagram" }, { project: "bakery", as: "board" }, { mission: "site", project: "bakery", live: true, as: "rows" }]) {
    const [path, q = ""] = work.href(r).split("?"), back = work.parse(path.split("/").filter(Boolean).map(decodeURIComponent), Object.fromEntries(new URLSearchParams(q)));
    assert.deepEqual(back, r, work.href(r));
  }
  assert.equal(work.href({ view: "in-flight", live: true }), "/view/in-flight", "a view has no Live switch of its own");
  assert.deepEqual(liveParams({ live: "yes", as: "map" }), {}, "only the exact words count");
  assert.equal(work.href({ project: "bakery", as: "rows" }), "/project/bakery", "a level's own default view isn't written");
  assert.equal(viewOf({ project: "p" }), "rows"); assert.equal(viewOf({ mission: "m" }), "board");
});

test("pieces: a slice's requests (by its key, id or alias), a mission's own in no slice, oldest first", () => {
  const r = reqs([ev({ seq: 1, id: "q1", mission: "site", slice: "02-orders" }), ev({ seq: 2, id: "q2", mission: "m.site", slice: "m1.2" }), ev({ seq: 3, id: "q3", mission: "site" }),
    ev({ seq: 4, id: "q4", mission: "other", slice: "02-orders" }), ev({ seq: 5, type: "queue.claimed", id: "q1" })]);
  assert.deepEqual(piecesOf(r, { mission: ["site", "m.site"], slice: ["02-orders", "m1.2"] }).map((x) => [x.id, x.st]), [["q1", "claim"], ["q2", "wait"]]);
  assert.deepEqual(piecesOf(r, { mission: ["site"] }).map((x) => x.id), ["q3"]);
});

test("the workspace draws a request once when recorded names equal the mission and slice folder names", () => {
  const now = Date.now(), m = { id: "orders", recordedId: "orders", key: "orders", slices: [{ key: "checkout", id: "checkout", aliases: ["checkout"], run: {} }] };
  const requests = new Map([["q1", { id: "q1", project: "shop", mission: "orders", slice: "checkout", st: "wait", since: now, asked: now, hold: true }]]);
  const h = toHtml(workspaceTpl({ groups: [{ project: "shop", title: "Shop", missions: [m], services: [] }], requests, r: {}, ctx, now }));
  assert.equal((h.match(/<i class="hold"><\/i>/g) ?? []).length, 1, h);
});

test("request pieces name on-hold work for screen readers, including old claimed requests", () => {
  const now = Date.now();
  const rs = [{ id: "blocked", st: "wait", hold: true, since: now }, { id: "old", st: "claim", since: now - 2 * 86_400_000 }, { id: "new", st: "wait", since: now }];
  const h = toHtml(piecesTpl(rs, { now }));
  assert.match(h, /aria-label="1 waiting, 2 on hold"/);
  assert.equal((h.match(/class="hold"/g) ?? []).length, 2);
});

test("projects with the same mission and slice names keep their requests and latest events apart", () => {
  const steps = [ev({ seq: 1, id: "green", project: "green", mission: "release", slice: "draft" }), ev({ seq: 2, id: "blue", project: "blue", mission: "release", slice: "draft" })].map((e) => stepOf(e));
  const requests = applyLog(steps).requests;
  assert.deepEqual(piecesOf(requests, { project: "green", mission: ["release"], slice: ["draft"] }).map((q) => q.id), ["green"]);
  assert.equal(latestOf(steps).size, 2);
});

test("a request filed by mission alone (no project tag) still shows in its mission on a project's pages; another project's stays out", () => {
  // Asked a minute ago: the page judges quiet and on hold against now, so the requests are dated from now, never a fixed day that ages out.
  const at = new Date(Date.now() - 60_000).toISOString();
  const steps = [ev({ seq: 1, id: "bare", mission: "release", slice: "draft", createdAt: at }), ev({ seq: 2, id: "blue", project: "blue", mission: "release", slice: "draft", createdAt: at }),
    ev({ seq: 3, id: "bare2", mission: "release", summary: "No project, no slice", createdAt: at })].map((e) => stepOf(e));
  const requests = applyLog(steps).requests;
  assert.deepEqual(piecesOf(requests, { project: "green", mission: ["release"], slice: ["draft"] }).map((q) => q.id), ["bare"]);
  const m = { id: "release", project: "green", title: "Release", slices: [{ key: "draft", title: "Draft", run: { open: 1 } }] };
  const ws = toHtml(workspaceTpl({ groups: [{ project: "green", title: "Green", missions: [m], services: [] }], requests: new Map([...requests].filter(([id]) => id !== "blue")), r: {}, ctx, now: Date.now() }));
  assert.doesNotMatch(ws, /Not in a mission or service/, "work filed by mission alone isn't unfiled");
  assert.match(ws, /data-lw-slice="release\/draft"[\s\S]*?<i class="wait/, "it lights its slice's block");
  const h = toHtml(feedTpl({ rows: [], latest: latestOf(steps), live: true, ctx, project: "green", r: { project: "green", mission: "release" }, within: [{ id: "release" }], key: {} }));
  assert.match(h, /No project, no slice/);
});

test("unfiled feed rows and slice places use the selected project as well as the mission", () => {
  const steps = [ev({ seq: 1, id: "green", project: "green", mission: "release", summary: "Only green" }), ev({ seq: 2, id: "blue", project: "blue", mission: "release", summary: "Only blue" })].map((e) => stepOf(e));
  const h = toHtml(feedTpl({ rows: [], latest: latestOf(steps), live: true, ctx, project: "green", r: { project: "green", mission: "release" }, within: [{id: "release"}], key: {} }));
  assert.match(h, /Only green/); assert.doesNotMatch(h, /Only blue/);
  setPlaces([{ id: "release", project: "green", title: "Green", slices: [{ key: "draft" }] }, { id: "release", project: "blue", title: "Blue", slices: [{ key: "draft" }] }]);
  assert.equal(placeOf("release", "draft", "blue")?.project, "blue");
});

test("Rows and the Diagram read the step board's rule: closed and paused fold away; each agent stands under the step most of its slices are at", () => {
  const m = { id: "site", title: "New website", slices: [{ key: "a", title: "A", scope: { total: 1, paired: 1 } }, { key: "b", title: "B", run: { open: 1, owner: { kind: "agent", name: "maker1@x" } } },
    { key: "c", title: "C", run: { open: 1, owner: { kind: "agent", name: "rev@x" } }, reviewLinked: true }, { key: "d", title: "D", run: { noOne: true } }, { key: "e", title: "E", scope: { status: "closed" } }] };
  const mm = missionModel(m);
  assert.deepEqual(mm.slices.map((s) => [s.key, s.step, s.holder]), [["a", "proven", null], ["b", "building", "maker1"], ["c", "review", "rev"]]);
  assert.equal(mm.folded, 2);
  assert.equal(holderOf({ run: { owner: { kind: "you", name: "Maya" } } }), null, "a person isn't an agent holding it");
  const rows = toHtml(rowsTpl({ missions: [m], services: [], requests: new Map(), project: "p", r: {}, ctx }));
  assert.match(rows, /data-lw-slice="site\/b" style="--c:1"/); assert.match(rows, /data-lw-slice="site\/c" style="--c:2"/); assert.match(rows, /data-lw-slice="site\/a" style="--c:4"/);
  const dg = toHtml(diagramTpl({ missions: [m], requests: new Map(), ctx }));
  assert.match(dg, /data-step="review"><div class="lw-ab" data-lw-agent="rev"/);
  assert.match(dg, /data-step="proven"><div class="lw-ab quiet" data-lw-agent="~done"/);
});

test("a step in scope reads the records again; one elsewhere, or a message, doesn't", () => {
  const s = new Set(["site"]);
  assert.equal(movesScope([{ k: "claim", mission: "site" }], s), true);
  assert.equal(movesScope([{ k: "claim", mission: "flyers" }], s), false);
  assert.equal(movesScope([{ k: "message" }], s), false);
  assert.equal(movesScope([{ k: "done", mission: null }], s), true, "a step that doesn't say its mission may be this one's");
});

test("the level line: the levels above are links that keep Live, this one marked, the ones below named", () => {
  const h = toHtml(levelLine({ at: 2, project: "bakery", projectTitle: "Bakery", mission: "site", missionTitle: "New website", r: { live: true }, ctx }));
  assert.match(h, /href="\/work\/workspace\?live=1"/); assert.match(h, /href="\/work\/project\/bakery\?live=1"/);
  assert.match(h, /aria-current="page"><span class="lab">Mission<\/span><b>New website<\/b>/);
  assert.match(h, /class="un nx"><span class="lab">Slice/); assert.match(h, /class="un"><span class="lab">Request/);
});

test("the feed's latest step on each slice follows a request filed into it later", () => {
  const steps = [ev({ seq: 1, id: "q1", mission: "site", slice: null }), ev({ seq: 2, type: "queue.updated", id: "q1", fromState: "pending", toState: "pending", mission: "site", slice: "02-orders" }),
    ev({ seq: 3, type: "queue.claimed", id: "q1", destinationSession: "maker1@x" })].map((e) => stepOf(e)).filter(Boolean);
  const l = latestOf(steps);
  assert.equal(l.get("site/02-orders")?.s.k, "claim");
  assert.equal(l.size, 1);
});

test("the Diagram falls back to teams where most held slices have no recorded step; an agent with many slices shows two and a count", () => {
  const own = (n) => ({ owner: { kind: "agent", name: `${n}@core`, address: `${n}@core` } });
  const m = { id: "m", title: "M", slices: [
    { key: "a", title: "A", run: own("maker") }, { key: "b", title: "B", run: own("maker") }, { key: "c", title: "C", run: own("maker") },
    { key: "d", title: "D", run: { owner: { kind: "agent", name: "writer@docs", address: "writer@docs" } } }] };
  const dg = toHtml(diagramTpl({ missions: [m], requests: new Map(), ctx }));
  assert.match(dg, /lw-byteam/); assert.match(dg, /no recorded steps, so agents are shown by team/);
  assert.match(dg, /data-step="core"><div class="lw-ab" data-lw-agent="maker"/); assert.match(dg, /data-step="docs"><div class="lw-ab" data-lw-agent="writer"/);
  assert.match(dg, /and 1 more/);
  assert.equal((dg.match(/class="lw-cp"/g) ?? []).length, 4, "the third is behind 'and 1 more', still there");
});

test("a project with more than four missions: Rows fold proven and not-started slices into a line; its Board uses the workspace's compact lines", () => {
  const sl = (k, o) => ({ key: k, title: k.toUpperCase(), ...o });
  const ms = Array.from({ length: 5 }, (_, i) => ({ id: `m${i}`, title: `M${i}`, slices: [sl("a", { scope: { total: 1, paired: 1 } }), sl("b", { run: { open: 1, owner: { kind: "agent", name: "x@y" } } }), sl("c", { run: {} })] }));
  const rows = toHtml(rowsTpl({ missions: ms, services: [], requests: new Map(), project: "p", r: {}, ctx }));
  assert.match(rows, /<summary class="sub">1 proven, 1 not started<\/summary>/);
  assert.equal((rows.match(/data-lw-slice="m0\//g) ?? []).length, 3, "folded, not gone");
  const board = toHtml(boardTpl({ missions: ms, requests: new Map(), project: "p", r: {}, ctx }));
  assert.match(board, /class="lw-wsv"/); assert.doesNotMatch(board, /class="lw-bd"/);
  assert.doesNotMatch(toHtml(rowsTpl({ missions: ms.slice(0, 4), services: [], requests: new Map(), project: "p", r: {}, ctx })), /lw-fold/, "four or fewer: nothing folds");
});


test("project sentences, agent rows and refresh decisions use project plus mission", () => {
  const now = Date.now();
  const requests = new Map(["green", "blue"].map((project) => [project, { id: project, project, mission: "release", slice: "draft", title: project, to: project + "@rig", st: "wait", asked: now, since: now }]));
  const r = { project: "green" }, scope = new Set(["release"]);
  const words = toHtml(sayTpl({ requests, now, scope, live: true, r, ctx }));
  assert.match(words, /1 request is waiting/); assert.doesNotMatch(words, /2 requests/);
  const agents = toHtml(agentsTpl({ requests, now, scope, r, ctx }));
  assert.match(agents, /green@rig/); assert.doesNotMatch(agents, /blue@rig/);
  assert.equal(movesScope([{ k: "ask", project: "blue", mission: "release" }], scope, "green"), false);
  assert.equal(movesScope([{ k: "claim", project: "green", mission: "release" }], scope, "green"), true);
});


test("the sentence's stuck is Core's judgement only: said when it's known, in Work's words for each kind; nothing when it isn't", () => {
  const now = Date.parse("2026-12-21T10:00:00Z"), ago = (m) => now - m * 60_000;
  const q = (id, o) => ({ id, project: "p", mission: "m", slice: "s", title: id, to: "maker@rig", st: "wait", asked: ago(300), since: ago(300), ...o });
  const requests = new Map([["a", q("Payment page")], ["b", q("Menu", { st: "claim", since: ago(200) })], ["c", q("Hours", { since: ago(500) })]].map(([k, v]) => [k, { ...v, id: k }]));
  const say = (stuck) => toHtml(sayTpl({ requests, now, scope: new Set(["m"]), live: true, r: { project: "p" }, ctx, stuck }));
  const core = new Map([["a", { kind: "unclaimed", since: new Date(ago(300)).toISOString() }], ["b", { kind: "stalled", since: new Date(ago(180)).toISOString() }]]);
  const h = say(core);
  assert.match(h, /2 are stuck\./); assert.match(h, /“Payment page” has waited 5 h for <a[^>]*>maker<\/a>; nobody has picked it up\./);
  assert.match(h, /<a[^>]*>maker<\/a> has had “Menu” for 3 h with no sign of work\./);
  assert.doesNotMatch(h, /Hours/, "waiting 8 h but not judged stuck by Core: not stuck");
  assert.match(say(new Map()), /Nothing is stuck\./);
  assert.doesNotMatch(say(null), /stuck/, "not known (a past moment, or the read failed): nothing said about stuck");
});

test("the feed chooses the newest event across project-tagged and mission-only work", () => {
  const m = { id: "release", project: "green", title: "Release", slices: [{ key: "draft", title: "Draft", run: { open: 1 } }] };
  const events = [ev({ seq: 1, id: "scoped", project: "green", mission: "release", slice: "draft", summary: "Older scoped work" }),
    ev({ seq: 2, id: "bare", mission: "release", slice: "draft", summary: "Newer mission-only work", createdAt: "2026-12-20T10:01:00Z" }),
    ev({ seq: 3, id: "other", project: "blue", mission: "release", slice: "draft", summary: "Other project work", createdAt: "2026-12-20T10:01:00Z" })];
  const draw = () => toHtml(feedTpl({ rows: feedRows([m], "green"), latest: latestOf(events.map((e) => stepOf(e))), live: true, ctx, project: "green", key: {} }));
  let h = draw(); assert.match(h, /Newer mission-only work/); assert.doesNotMatch(h, /Older scoped work|Other project work/);
  events.push(ev({ seq: 4, id: "same-clock", project: "green", mission: "release", slice: "draft", summary: "Later event at the same time", createdAt: "2026-12-20T10:01:00Z" }));
  h = draw(); assert.match(h, /Later event at the same time/); assert.doesNotMatch(h, /Newer mission-only work|Other project work/);
});

test("Agents: two agents with one short name read apart (their team added); others stay short", () => {
  const steps = [ev({ seq: 1, id: "a", mission: "release", destinationSession: "qa@website" }), ev({ seq: 2, id: "b", mission: "release", destinationSession: "qa@deliveries" }),
    ev({ seq: 3, id: "c", mission: "release", destinationSession: "maker@website" })].map((e) => stepOf(e));
  const h = toHtml(agentsTpl({ requests: applyLog(steps).requests, r: {}, ctx, now: Date.now() }));
  assert.match(h, />qa · website</); assert.match(h, />qa · deliveries</); assert.match(h, />maker</);
});

test("the workspace: a project with nothing to show (no open mission, no busy service) leaves no empty title", () => {
  const m = { id: "m1", title: "M1", slices: [{ key: "a", title: "A", run: { open: 1 } }] };
  const h = toHtml(workspaceTpl({ groups: [{ project: "busy", title: "Busy", missions: [m], services: [] }, { project: "empty", title: "Empty", missions: [{ ...m, id: "m2", ended: true }], services: [] }],
    requests: new Map(), r: {}, ctx, now: Date.now() }));
  assert.match(h, /data-lw-project="busy"/); assert.doesNotMatch(h, /data-lw-project="empty"/);
});

test("a slice being worked by an agent this computer doesn't know as a seat names that agent, never 'No one'", () => {
  assert.equal(holderOf({ run: { owner: null, next: { state: "in-progress", who: { kind: "unknown", address: "builder2@website" } } } }), "builder2");
  assert.equal(holderOf({ run: { owner: null, next: { state: "pending", who: { kind: "unknown", address: "builder2@website" } } } }), null, "waiting work has no holder yet");
  assert.equal(holderOf({ run: { owner: { kind: "agent", name: "lead@x" }, next: { state: "in-progress", who: { address: "other@x" } } } }), "lead", "a recorded owner wins");
});

test("a slice Core has no proof contract for (0 of 0) whose own proof is all proven stands under Proven; Core's count still decides when it has one", () => {
  assert.equal(sliceStep({ scope: { total: 0, paired: 0 }, stage: { key: "done" }, run: { open: 0 } }), "proven");
  assert.equal(sliceStep({ scope: { total: 2, paired: 1 }, stage: { key: "done" }, run: { open: 1 } }), "building", "Core's own count wins");
  assert.equal(sliceStep({ scope: { total: 0, paired: 0 }, stage: { key: "build" }, run: { open: 1 } }), "building");
});


// The replay: a past moment shows only what the log establishes. Each test drives daemon events through the
// log (stepOf, applyLog) into missionAt and the renderer, never a hand-made history.
const T = (h, m = 0) => `2026-12-20T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00Z`, at = (h, m = 0) => Date.parse(T(h, m));
const site = { id: "site", title: "Website", project: "p", slices: [{ key: "01-menu", title: "Menu", scope: { total: 1, paired: 1 }, run: { open: 0, owner: { kind: "agent", address: "tester@b" } } }] };
const logAt = (evs, h, m = 0) => applyLog(evs.map((e) => stepOf(e)).filter(Boolean), at(h, m)).requests;
const placed = (evs, h, m = 0, mission = site) => missionModel(missionAt(mission, logAt(evs, h, m))).slices.map((s) => [s.key, s.step, s.holder]);

test("a reroute moves the holder at its time; before it, the first agent had it (never today's assignee painted back)", () => {
  const evs = [ev({ gates: [], seq: 1, id: "a", mission: "site", slice: "01-menu", project: "p", destinationSession: "alice@b", createdAt: T(9) }),
    ev({ seq: 2, id: "a", type: "queue.claimed", destinationSession: "alice@b", createdAt: T(9, 5) }),
    ev({ seq: 3, id: "a", type: "qitem.fallback_routed", originalDestination: "alice@b", rerouteDestination: "bob@b", createdAt: T(10) }),
    ev({ seq: 4, id: "b", mission: "site", slice: "01-menu", project: "p", destinationSession: "rev@b", gates: ["review"], createdAt: T(11) })];
  assert.deepEqual(placed(evs, 9, 30), [["01-menu", "building", "alice"]]);
  assert.deepEqual(placed(evs, 10, 30), [["01-menu", "building", "bob"]]);
  assert.deepEqual(placed(evs, 11, 30), [["01-menu", "review", "bob"]], "the review is dated by its own event's gates");
});

test("closed then opened again: open from the reopen, never one interval from creation to its last update", () => {
  const evs = [ev({ gates: [], seq: 1, id: "a", mission: "site", slice: "01-menu", project: "p", destinationSession: "maker@b", createdAt: T(9) }),
    ev({ seq: 2, id: "a", type: "queue.updated", fromState: "pending", toState: "done", actorSession: "maker@b", createdAt: T(10) }),
    ev({ seq: 3, id: "a", type: "queue.updated", fromState: "done", toState: "pending", actorSession: "lead@b", createdAt: T(12) })];
  assert.deepEqual([9, 11, 13].map((h) => placed(evs, h)[0][1]), ["building", "qa", "building"], "built, finished (awaiting proof), reopened");
});

test("a request known only from today's rows (the opening snapshot) is open then, but its step and holder then aren't known: said, not placed", () => {
  const evs = [ev({ seq: 0, id: "o", mission: "site", slice: "01-menu", project: "p", destinationSession: "today@b", createdAt: T(8), opening: true }),
    ev({ seq: 0, id: "o", type: "queue.claimed", destinationSession: "today@b", createdAt: T(8, 30), opening: true })];
  const then = missionAt(site, logAt(evs, 9));
  assert.deepEqual([then.slices[0].past, then.slices[0].run.owner], ["unknown", null], "open, but its step and holder then aren't recorded: not placed");
  const rows = toHtml(rowsTpl({ missions: [then], services: [], requests: new Map(), project: "p", r: {}, ctx }));
  assert.doesNotMatch(rows, /today|No one/, "no name, and nobody said to be missing");
  assert.match(rows, /isn't recorded/);
});

test("proof that came after the last QA entry is never shown early; the last supported observation stands (In QA, awaiting proof)", () => {
  const evs = [ev({ seq: 1, id: "q", mission: "site", slice: "01-menu", project: "p", destinationSession: "tester@b", gates: ["qa"], createdAt: T(9) }),
    ev({ seq: 2, id: "q", type: "queue.updated", fromState: "in-progress", toState: "done", actorSession: "tester@b", createdAt: T(10) })];
  assert.deepEqual(placed(evs, 9, 30), [["01-menu", "qa", "tester"]]);
  assert.deepEqual(placed(evs, 10, 30), [["01-menu", "qa", null]], "today's proof (paired 1 of 1) doesn't date it: never Proven in the past");
});

test("a slice with nothing in the log yet isn't placed in today's step; the page says how many", () => {
  const two = { ...site, slices: [...site.slices, { key: "02-hours", title: "Hours", run: { open: 1, owner: { kind: "agent", address: "today@b" } }, reviewLinked: true }] };
  const evs = [ev({ gates: [], seq: 1, id: "a", mission: "site", slice: "01-menu", project: "p", destinationSession: "maker@b", createdAt: T(9) })];
  const then = missionAt(two, logAt(evs, 9, 30));
  assert.deepEqual(missionModel(then).slices.map((s) => s.key), ["01-menu"]);
  assert.equal(missionModel(then).unknown, 1);
  const rows = toHtml(rowsTpl({ missions: [then], services: [], requests: new Map(), project: "p", r: {}, ctx }));
  assert.match(rows, /data-lw-unknown/); assert.match(rows, /Where 1 slice stood at this moment isn't recorded, so it isn't placed\./); assert.doesNotMatch(rows, /today/);
  assert.match(toHtml(workspaceTpl({ groups: [{ project: "p", title: "P", missions: [then], services: [] }], requests: new Map(), r: {}, ctx, now: at(9, 30) })), /Where 1 slice stood at this moment isn't recorded/);
});

test("canceled-only work reads Planned through the renderer; failed work had begun", () => {
  // Core's drop: state done with closureReason canceled (the event carries both); a superseded ask is recorded as state canceled.
  const cancel = [ev({ gates: [], seq: 1, id: "c", mission: "site", slice: "01-menu", project: "p", destinationSession: "maker@b", createdAt: T(9) }),
    ev({ seq: 2, id: "c", type: "queue.updated", fromState: "pending", toState: "done", closureReason: "canceled", closureTarget: "not needed", actorSession: "lead@b", summary: null, createdAt: T(9, 30) })];
  assert.deepEqual(placed(cancel, 10), [["01-menu", "planned", null]]);
  const superseded = [cancel[0], ev({ seq: 2, id: "c", type: "queue.updated", fromState: "pending", toState: "canceled", closureReason: "superseded", closureTarget: null, actorSession: "lead@b", summary: null, createdAt: T(9, 30) })];
  assert.deepEqual(placed(superseded, 10), [["01-menu", "planned", null]]);
  const finished = [cancel[0], ev({ seq: 2, id: "c", type: "queue.updated", fromState: "pending", toState: "done", closureReason: "no-follow-on", closureTarget: null, actorSession: "maker@b", summary: null, createdAt: T(9, 30) })];
  assert.deepEqual(placed(finished, 10), [["01-menu", "qa", null]], "finished: In QA, awaiting proof");
  const rows = toHtml(rowsTpl({ missions: [missionAt(site, logAt(cancel, 10))], services: [], requests: new Map(), project: "p", r: {}, ctx }));
  assert.match(rows, /--c:0/, "Planned's column"); assert.doesNotMatch(rows, /Paused|No one/);
  assert.equal(stoodBy([{ st: "done", how: "failed" }])[0], "building");
  assert.equal(stoodBy([{ st: "done", how: "unseen" }])[0], "unknown", "closed out of sight: done or canceled isn't known");
  assert.equal(stoodBy([{ st: "claim", gates: null, known: true, to: "m@b" }])[0], "unknown", "an older daemon's event: its gates aren't known");
});

test("a request seen only in today's rows isn't placed by today's filing: before a dated filing it may not have been there", () => {
  // The opening snapshot as the Studio host writes it (server/live.mjs open()): today's tags, dated at the request's creation last week.
  const opening = { type: "queue.created", qitemId: "o", createdAt: "2026-12-13T10:00:00Z", sourceSession: "lead@b", destinationSession: "maker@b", summary: "Old work", project: "p", mission: "site", slice: "01-menu", opening: true };
  // Core's filing event (rig queue tag adding the place tags, no gate tag): state unchanged, the place and where it came from.
  const filing = { seq: 7, type: "queue.updated", qitemId: "o", createdAt: T(10), fromState: "pending", toState: "pending", closureReason: null, closureTarget: null, actorSession: "lead@b", summary: "Old work",
    project: "p", mission: "site", slice: "01-menu", filedFrom: { project: null, mission: null, slice: null } };
  const steps = [opening, filing];
  const pastAt = (evs, h, m = 0) => missionAt(site, logAt(evs, h, m)).slices.map((s) => [s.key, s.past]);
  assert.deepEqual(pastAt(steps, 9), [["01-menu", "unknown"]], "at 09:00, before the filing: not placed in the slice as Building");
  assert.deepEqual(placed(steps, 9), [], "an unknown slice isn't drawn in a step (the page says it isn't recorded)");
  assert.equal(logAt(steps, 9).get("o").placed, false);
  assert.equal(logAt(steps, 10, 30).get("o").placed, true, "the dated filing places it from 10:00");
  assert.deepEqual(pastAt(steps, 10, 30), [["01-menu", "unknown"]], "placed, but its gates then aren't recorded: still not a step");
  const gate = { ...filing, seq: 8, createdAt: T(10, 15), project: undefined, mission: undefined, slice: undefined, filedFrom: undefined, gates: [] };
  assert.deepEqual(placed([opening, filing, { ...gate, gates: ["qa"] }], 10, 30), [["01-menu", "qa", null]], "a dated gate on a placed request decides it");
});

test("a QA gate added before a request's dated filing doesn't put today's slice at QA: only a placed request can establish QA there", () => {
  const opening = { type: "queue.created", qitemId: "o", createdAt: "2026-12-13T10:00:00Z", sourceSession: "lead@b", destinationSession: "maker@b", summary: "Old work", project: "p", mission: "site", slice: "01-menu", opening: true };
  // Core's tag-add of gate:qa alone: state unchanged, the gates after the add, no place fields.
  const gate = { seq: 6, type: "queue.updated", qitemId: "o", createdAt: T(9), fromState: "pending", toState: "pending", closureReason: null, closureTarget: null, actorSession: "lead@b", summary: "Old work", gates: ["qa"] };
  const filing = { seq: 7, type: "queue.updated", qitemId: "o", createdAt: T(10), fromState: "pending", toState: "pending", closureReason: null, closureTarget: null, actorSession: "lead@b", summary: "Old work",
    project: "p", mission: "site", slice: "01-menu", filedFrom: { project: null, mission: null, slice: null } };
  const pastAt = (evs, h, m = 0) => missionAt(site, logAt(evs, h, m)).slices.map((s) => s.past);
  assert.deepEqual(pastAt([opening, gate, filing], 9, 30), ["unknown"], "gated at 09:00, filed at 10:00: at 09:30 it wasn't established here");
  assert.deepEqual(pastAt([opening, gate, filing], 10, 30), ["qa"], "after the dated filing, its QA gate places the slice");
  const placedQa = ev({ seq: 2, id: "k", mission: "site", slice: "01-menu", project: "p", destinationSession: "qa@b", createdAt: T(8), gates: ["qa"] });
  assert.deepEqual(pastAt([opening, gate, placedQa], 9, 30), ["qa"], "a separately placed QA request still decides it, whatever the unplaced one is");
});

test("a dated filing places only what it says: a project with no mission is no mission, not today's", () => {
  const opening = { type: "queue.created", qitemId: "o", createdAt: "2026-12-13T10:00:00Z", sourceSession: "lead@b", destinationSession: "maker@b", summary: "Old work", project: "p", mission: "site", slice: "01-menu", opening: true };
  // Core's tag-add of project:p and gate:review: every place field said (null when untagged), and the gates.
  const toProject = { seq: 6, type: "queue.updated", qitemId: "o", createdAt: T(9), fromState: "pending", toState: "pending", closureReason: null, closureTarget: null, actorSession: "lead@b", summary: "Old work",
    project: "p", mission: null, slice: null, filedFrom: { project: null, mission: null, slice: null }, gates: ["review"] };
  const toSlice = { ...toProject, seq: 7, createdAt: T(10), mission: "site", slice: "01-menu", filedFrom: { project: "p", mission: null, slice: null }, gates: undefined };
  const r = logAt([opening, toProject, toSlice], 9, 30).get("o");
  assert.deepEqual([r.project, r.mission, r.slice, r.placed], ["p", null, null, true], "at 09:30: in the project, in no mission yet");
  assert.deepEqual(missionAt(site, logAt([opening, toProject, toSlice], 9, 30)).slices.map((s) => s.past), ["unknown"], "not In review in today's slice");
  assert.deepEqual(missionAt(site, logAt([opening, toProject, toSlice], 10, 30)).slices.map((s) => s.past), ["review"]);
});

test("an ask that says where it was asked keeps it (null included); only an older daemon's ask, which doesn't say, takes today's place, unplaced", () => {
  const snapshot = { type: "queue.created", qitemId: "a", createdAt: T(9), sourceSession: "lead@b", destinationSession: "maker@b", summary: "W", project: "p", mission: "site", slice: "01-menu", opening: true };
  const said = { seq: 3, type: "queue.created", qitemId: "a", createdAt: T(9), sourceSession: "lead@b", destinationSession: "maker@b", summary: "W", project: null, mission: null, slice: null, gates: [] };
  const older = { seq: 3, type: "queue.created", qitemId: "a", createdAt: T(9), sourceSession: "lead@b", destinationSession: "maker@b", summary: "W" };
  const at = (real) => applyLog(mergeSteps([stepOf(snapshot)], [stepOf(real)]), at10).requests.get("a"), at10 = Date.parse(T(10));
  const a = at(said); assert.deepEqual([a.project, a.mission, a.slice, a.placed], [null, null, null, true], "asked unfiled: today's filing isn't backfilled");
  const b = at(older); assert.deepEqual([b.project, b.mission, b.slice, b.placed], ["p", "site", "01-menu", false], "doesn't say: today's place, not established");
});

test("a row a service carries out has both homes: it stays in its own mission's slice, shows in the service too, and counts once", () => {
  const asked = ev({ gates: [], seq: 1, id: "d", mission: "site", missions: ["site"], slice: "01-menu", project: "p", destinationSession: "maker@b", createdAt: T(9) });
  const claimed = ev({ seq: 2, id: "d", type: "queue.claimed", destinationSession: "maker@b", createdAt: T(9, 10) });
  // Core's tag-add when the service's receiver takes it on: mission is the newest tag (the service), missions both.
  const toService = ev({ seq: 3, id: "d", type: "queue.updated", fromState: "in-progress", toState: "in-progress", closureReason: null, closureTarget: null, actorSession: "support-lead@b", summary: "d",
    project: "p", mission: "support", missions: ["site", "support"], slice: "01-menu", filedFrom: { project: "p", mission: "site", slice: "01-menu" }, createdAt: T(9, 30) });
  const requests = logAt([asked, claimed, toService], 10);
  assert.deepEqual(missionAt(site, requests).slices.map((s) => [s.key, s.past]), [["01-menu", "building"]], "still in its own mission's slice");
  const svc = (reqs) => (toHtml(workspaceTpl({ groups: [{ project: "p", title: "P", missions: [site], services: [{ id: "support", title: "Support", workshape: "service" }] }], requests: reqs, all: reqs, end: at(10), r: { live: true }, ctx, now: at(10) }))
    .match(/data-lw-svc="support"[\s\S]*?<span class="lw-ds">([\s\S]*?)<\/span>/)?.[1] ?? "").match(/<i /g)?.length ?? 0;
  assert.equal(svc(requests), 1, "and in the service it's carried out by");
  const words = toHtml(sayTpl({ requests, now: at(10), scope: new Set(["site", "support"]), live: true, r: { project: "p" }, ctx }));
  assert.match(words, /1 request is being worked on/, "counted once across both homes");
  // Without the missions list (an older daemon), the newest tag is all there is: the one-home reading.
  const older = logAt([asked, claimed, { ...toService, missions: undefined }], 10);
  assert.equal(svc(older), 1);
  assert.deepEqual(missionAt(site, older).slices.map((s) => s.past), ["unknown"], "one home: moved to the service, so the slice has nothing in the log");
});

test("a request whose close the log never read is unknown at every moment, not open before Live opened", () => {
  const evs = [ev({ gates: [], seq: 1, id: "u", mission: "site", slice: "01-menu", project: "p", destinationSession: "maker@b", createdAt: T(9) }),
    ev({ seq: 2, id: "u", type: "queue.claimed", destinationSession: "maker@b", createdAt: T(9, 10) })];
  const steps = [...evs.map((e) => stepOf(e)), { seq: 0, t: at(12), id: "u", k: "done", how: "unseen", by: null }];
  const pastAt = (h) => missionAt(site, applyLog(steps, at(h)).requests).slices.map((s) => s.past);
  assert.deepEqual(pastAt(10), ["unknown"], "at 10:00 it may already have closed: not Building");
  assert.deepEqual(pastAt(13), ["unknown"], "after Live opened: closed out of sight");
  assert.deepEqual(missionAt(site, applyLog(evs.map((e) => stepOf(e)), at(10)).requests).slices.map((s) => s.past), ["building"], "with its close not missing, it's Building");
});

test("unrecorded gates are unknown, never read as no gates: a review elsewhere or ungated work beside them doesn't place the slice", () => {
  const claim = (/** @type {any} */ o) => ({ st: "claim", known: true, to: "m@b", ...o });
  assert.equal(stoodBy([claim({ gates: ["review"] }), claim({ gates: null })])[0], "unknown", "an open request without gates could be at QA");
  assert.equal(stoodBy([claim({ gates: [] }), { st: "done", how: "done", gates: null }])[0], "unknown", "a closed request without gates could have asked for a review");
  assert.equal(stoodBy([claim({ gates: ["qa"] }), claim({ gates: null })])[0], "qa", "a request known to be at QA places it there");
  assert.equal(stoodBy([claim({ gates: [] }), { st: "done", how: "done", gates: ["review"] }])[0], "review", "a review known from the log");
  assert.equal(stoodBy([claim({ gates: [] }), { st: "done", how: "done", gates: [] }])[0], "building", "every gate recorded, none asked");
});

test("a slice closed today that was open at the moment shown stands where the log puts it, on Rows and on the mission board", () => {
  const closed = { ...site, slices: [{ key: "01-menu", title: "Menu", scope: { total: 1, paired: 1, status: "done" }, run: { open: 0 } }] };
  const evs = [ev({ gates: [], seq: 1, id: "a", mission: "site", slice: "01-menu", project: "p", destinationSession: "maker@b", createdAt: T(9) })];
  assert.deepEqual(missionModel(closed).slices, [], "today: closed, folded");
  const then = missionAt(closed, logAt(evs, 9, 30));
  assert.deepEqual(missionModel(then).slices.map((s) => [s.step, s.holder]), [["building", "maker"]]);
  const board = toHtml(executionHtml({ mission: { id: "site", title: "Website" }, slices: then.slices, execution: { open: true, total: 1, waves: [], closed: [{ dir: "01-menu" }] } }, ctx));
  assert.match(board, /data-step="building"[^]*data-step-slice="01-menu"/, "today's closed folder doesn't hide it");
});

test("the missions read carries the next item's state and holder, and the page's holder reads it from that response", () => {
  const run = { owner: null, open: 1, next: { state: "in-progress", who: { kind: "unknown", name: "builder2", address: "builder2@website" }, title: "not sent", id: "q1" } };
  const sent = runNext(run);
  assert.deepEqual(sent, { next: { state: "in-progress", who: { kind: "unknown", name: "builder2", address: "builder2@website" } } }, "only the state and who, nothing else of the item");
  const slice = { key: "01-a", title: "A", run: { owner: null, open: 1, ...sent } };
  assert.equal(missionModel({ id: "m", title: "M", slices: [slice] }).slices[0].holder, "builder2");
  assert.deepEqual(runNext({ owner: null, open: 0 }), {}, "no next item: nothing sent");
});

test("the replay keeps every line in its place: a mission that was quiet then is listed from the start, and so is the No slice column", () => {
  const now = Date.now(), from = now - 12 * 3_600_000, m = (id) => ({ id, title: id, project: "p", slices: [{ key: "01-a", title: "A", run: { open: 1 } }] });
  const q = (id, o) => [id, { id, project: "p", title: id, from: "lead@t", to: "maker@t", mission: "early", slice: "01-a", st: "wait", asked: from, since: from, ...o }];
  const then = new Map([q("a", {})]), all = new Map([...then, q("b", { mission: "late", asked: now - 60_000, since: now - 60_000 }), q("c", { mission: "late", slice: null, asked: now - 60_000, since: now - 60_000 })]);
  const draw = (o) => toHtml(workspaceTpl({ groups: [{ project: "p", title: "P", missions: [m("early"), m("late")], services: [] }], requests: then, r: {}, ctx, now: from + 1_000, ...o }));
  const alone = draw({}), replay = draw({ all, end: now });
  assert.match(alone, /1 quiet mission/); assert.doesNotMatch(alone, /lw-wsv nos/);
  assert.doesNotMatch(replay, /quiet mission/); assert.match(replay, /lw-wsv nos/); assert.match(replay, /data-lw-mission="late"/);
});

// All work's Missions table at a past moment: each row is that moment (its slices where the log puts them, no stuck or needs-you, which
// nothing records for the past, its last move by the clock), and keeps today's place in the table.
import { missionRowAt } from "../web/places/work/live-work.mjs";
import * as svcT from "../web/places/work/services.mjs";

test("a mission's row at a past moment: its slices from the log, today's flags gone, its last move the log's latest up to then", () => {
  const evs = [ev({ gates: [], seq: 1, id: "a", mission: "site", slice: "01-menu", project: "p", destinationSession: "alice@b", createdAt: T(9) }),
    ev({ seq: 2, id: "a", type: "queue.claimed", destinationSession: "alice@b", createdAt: T(9, 5) }),
    ev({ gates: [], seq: 3, id: "o", mission: "other", project: "p", destinationSession: "bob@b", createdAt: T(9, 20) })];
  const today = { ...site, health: { open: 1, stuck: 1, needsYou: 1, last: T(12) } };
  const row = missionRowAt(today, logAt(evs, 9, 10));
  assert.equal(row.slices[0].past, "building", "the menu was being built then, though it's proven today");
  assert.equal(row.health, null, "today's stuck and needs-you aren't the past's");
  assert.equal(row.lastAt, at(9, 5), "its last move up to then: the claim, not another mission's request at 9:20");
  assert.equal(missionRowAt(today, logAt(evs, 8)).lastAt, null, "nothing in the log yet");
});

test("the Missions table at a past moment draws the moment, in today's order", () => {
  const sl = (key, o) => ({ key, title: key, ...o });
  const missions = [
    { id: "calm", title: "Calm", health: { open: 1, stuck: 0, needsYou: 0, last: "2026-12-20T11:00:00Z" }, slices: [sl("a", { scope: { paired: 0, total: 1 }, run: { open: 1 } })] },
    { id: "hot", title: "Hot", health: { open: 1, stuck: 1, needsYou: 1, last: "2026-12-20T12:00:00Z" }, slices: [sl("a", { scope: { paired: 1, total: 1 } }), sl("b", { run: { open: 1, stuck: 1 } })] },
  ];
  const past = (m) => ({ ...m, health: null, lastAt: m.id === "hot" ? Date.parse("2026-12-20T09:05:00Z") : null,
    slices: m.slices.map((s, i) => ({ ...s, past: i === 0 ? "building" : "unknown" })) });
  const h = toHtml(svcT.missionsOverview([{ project: "p", title: "P", missions }], { href: (t) => JSON.stringify(t) }, null, { moving: () => "", at: past }));
  const t = h.replace(/<(td|th)\b[^>]*>/g, " | ").replace(/<[^>]*>/g, "").replace(/\s+/g, " ");
  assert.deepEqual([...h.matchAll(/data-mission="([^"]+)"/g)].map((m) => m[1]), ["hot", "calm"], "today's order: the stuck one first");
  assert.match(t, /Hot \| 1 Building · 1 not placed \|/, "Hot's slices then: the menu building, the unrecorded one counted apart as not placed (the note under the table says why)");
  assert.doesNotMatch(t, /stuck|needs you|Proven/, "nothing today's in a past row");
  assert.match(t, /Hot \| 1 Building · 1 not placed \| — \| \| \d{1,2}:\d{2}/, "no flags (—); its last move by the clock");
  assert.match(t, /Calm \| 1 Building \| — \| \| —/, "nothing moved there yet: —");
});

test("a level's feed names two agents who share a short name apart, by their team", () => {
  const steps = [ev({ seq: 1, id: "x1", project: "green", mission: "release", sourceSession: "builder1@lab@host-1a2b3c4d", destinationSession: "lead@green", summary: "From the lab" }),
    ev({ seq: 2, id: "x2", project: "green", mission: "release", sourceSession: "builder1@green", destinationSession: "lead@green", summary: "From green" })].map((e) => stepOf(e));
  const h = toHtml(feedTpl({ rows: [], latest: latestOf(steps), live: true, ctx, project: "green", r: { project: "green", mission: "release" }, within: [{ id: "release" }], key: {} })).replace(/<!--[^>]*-->/g, "");
  assert.match(h, /builder1 · lab<\/b> asked/); assert.match(h, /builder1 · green<\/b> asked/);
  assert.match(h, /<b>lead<\/b>/, "a name no one shares stays short");
});

test("in the replay, the Missions table says how many slices it can't place at that moment, never 'No slices yet'", () => {
  const sl = (key) => ({ key, title: key, run: { open: 1 } });
  const missions = [{ id: "some", title: "Some", health: { open: 1 }, slices: [sl("a"), sl("b"), sl("c")] }, { id: "none", title: "None", health: { open: 1 }, slices: [sl("a"), sl("b")] },
    { id: "empty", title: "Empty", health: { open: 0 }, slices: [] }];
  const past = (m) => ({ ...m, health: null, lastAt: null, slices: m.slices.map((s, i) => ({ ...s, past: m.id === "some" && i === 0 ? "building" : "unknown" })) });
  const t = toHtml(svcT.missionsOverview([{ project: "p", title: "P", missions }], { href: (x) => JSON.stringify(x) }, null, { moving: () => "", at: past }))
    .replace(/<(td|th)\b[^>]*>/g, " | ").replace(/<[^>]*>/g, "").replace(/\s+/g, " ");
  assert.match(t, /Some \| 1 Building · 2 not placed \|/);
  assert.match(t, /None \| 2 not placed \|/, "none of its slices placed: said, not 'No slices yet'");
  assert.match(t, /Empty \| No slices yet \|/, "a mission with no slices still says so");
});

test("the Missions overview says once when it couldn't check what's past its pickup deadline", () => {
  const why = "Studio couldn't check whether open items are past their pickup deadline, so some stuck items may not be marked.";
  const missions = [{ id: "a", title: "A", health: { open: 1, stuck: 0 }, stuckWhy: why, slices: [] }, { id: "b", title: "B", health: { open: 1, stuck: 0 }, stuckWhy: why, slices: [] }];
  const h = toHtml(svcT.missionsOverview([{ project: "p", title: "P", missions }], { href: (x) => JSON.stringify(x) }, null));
  assert.equal(h.split("couldn't check whether open items").length - 1, 1, "said once, under the table");
  assert.doesNotMatch(toHtml(svcT.missionsOverview([{ project: "p", title: "P", missions: missions.map(({ stuckWhy, ...m }) => m) }], { href: (x) => JSON.stringify(x) }, null)), /couldn't check/);
});

// A stuck read cut short only in its waiting list (readStuck keeps the stalled claims) still says it couldn't check what waits past its
// deadline: never "Nothing is stuck", and a count is said as what was found, not the whole. From the reader to the sentence, with every
// open request known (a whole open snapshot).
import { readStuck } from "../web/places/work/live-stuck.mjs";
test("a waiting-cut stuck read never reads as 'Nothing is stuck', and its count says more may be", async () => {
  const now = Date.parse("2026-12-21T10:00:00Z"), ago = (m) => now - m * 60_000, iso = (m) => new Date(ago(m)).toISOString();
  const q = (id, o) => ({ id, project: "p", mission: "m", slice: "s", title: id, to: "maker@rig", st: "wait", asked: ago(300), since: ago(300), ...o });
  const requests = new Map([["w", q("Waiting long")], ["c", q("Claimed", { st: "claim", since: ago(200) })], ["x", q("Elsewhere", { st: "claim", since: ago(200), mission: "other" })]].map(([k, v]) => [k, { ...v, id: k }]));
  const read = (stuck) => readStuck({ api: async () => ({ stuck, at: iso(1), more: true, cut: { waiting: true, claimed: false } }) });
  const say = async (stuck) => toHtml(sayTpl({ requests, now, scope: new Set(["m"]), live: true, r: { project: "p" }, ctx, stuck: await read(stuck) }));
  const none = await say({});
  assert.doesNotMatch(none, /Nothing is stuck/, "no stalled claim at all: not 'nothing stuck'");
  assert.match(none, /couldn&#39;t check whether waiting requests are past their pickup deadline|couldn't check whether waiting requests are past their pickup deadline/);
  const some = await say({ c: { kind: "stalled", since: iso(180), at: iso(1) } });
  assert.match(some, /1 is stuck/); assert.match(some, /more may be/);
  const outside = await say({ x: { kind: "stalled", since: iso(180), at: iso(1) } });
  assert.doesNotMatch(outside, /Nothing is stuck/, "a stalled claim only outside this scope: still not 'nothing stuck' here");
  assert.match(outside, /couldn.*check whether waiting requests are past their pickup deadline/);
  const whole = toHtml(sayTpl({ requests, now, scope: new Set(["m"]), live: true, r: { project: "p" }, ctx, stuck: await readStuck({ api: async () => ({ stuck: {}, at: iso(1), more: false }) }) }));
  assert.match(whole, /Nothing is stuck\./, "a whole read with nothing stuck still says so");
});

test("the Diagram's own grouping keeps two holders with one short name apart: a box each, named by their rig, never one merged box", () => {
  const own = (a) => ({ owner: { kind: "agent", name: a, address: a } });
  const m = { id: "m", title: "M", slices: [
    { key: "a", title: "A", run: own("dev-build@alpha") }, { key: "b", title: "B", run: own("dev-build@alpha") },
    { key: "c", title: "C", run: own("dev-build@beta") }, { key: "d", title: "D", run: own("writer@docs") }] };
  const dg = toHtml(diagramTpl({ missions: [m], requests: new Map(), ctx }));
  const boxes = [...dg.matchAll(/data-lw-agent="([^"]+)"/g)].map((x) => x[1]).sort();
  assert.deepEqual(boxes, ["dev-build · alpha", "dev-build · beta", "writer"], "one box per holder; the namesakes by their rig, a lone agent by its short name");
  const count = (name) => Number(new RegExp(`data-lw-agent="${name}"[^]*?<span class="sub"> · (\\d+)</span>`).exec(dg)?.[1]);
  assert.equal(count("dev-build · alpha"), 2); assert.equal(count("dev-build · beta"), 1);
  // Alone on the page, a dev-build holder needs no rig.
  const one = toHtml(diagramTpl({ missions: [{ id: "m", title: "M", slices: [{ key: "a", title: "A", run: own("dev-build@alpha") }] }], requests: new Map(), ctx }));
  assert.match(one, /data-lw-agent="dev-build"/);
});

test("the unfiled row carries one muted line: a choice to show, not an error", () => {
  const q = { id: "qitem-u1", st: "waiting", since: Date.now() - 60_000, summary: "A one-off ask" };
  const line = /<p class="sub lw-unf-line" data-lw-unfiled-line>Requests no one put in a mission\. That's fine for one-off asks\.<\/p>/;
  const rows = toHtml(rowsTpl({ missions: [], services: [], requests: new Map([[q.id, q]]), project: null, r: {}, ctx }));
  assert.match(rows, /Not in a mission or service/); assert.match(rows, line);
  assert.doesNotMatch(rows, /warn|lw-red|danger/, "no warning colour");
  const wall = toHtml(workspaceTpl({ groups: [], requests: new Map([[q.id, q]]), r: {}, ctx }));
  assert.match(wall, line);
  assert.doesNotMatch(toHtml(rowsTpl({ missions: [], services: [], requests: new Map(), project: null, r: {}, ctx })), /data-lw-unfiled-line/, "no unfiled requests: no line");
});

test("Rows' unfiled row holds only requests outside every mission and service the project has; a mission page draws none", () => {
  const filed = { id: "qitem-s1", st: "waiting", since: Date.now() - 60_000, summary: "Help desk ask", mission: "help-desk", project: "p" };
  const other = { id: "qitem-m1", st: "claimed", since: Date.now() - 60_000, summary: "Release work", mission: "launch", project: "p" };
  const requests = new Map([[filed.id, filed], [other.id, other]]);
  const site = { id: "site", title: "New website", slices: [] };
  const every = [site, { id: "help-desk", workshape: "service" }, { id: "launch", shape: { shape: "release" } }];
  // The project page draws its other missions, and knows every one: a service's or a release's request isn't "in no mission".
  const page = toHtml(rowsTpl({ missions: [site], services: [], requests, project: "p", r: {}, ctx, everyMission: every }));
  assert.doesNotMatch(page, /Not in a mission or service|data-lw-unfiled-line/);
  // Without the whole list (before), the same requests read as unfiled.
  assert.match(toHtml(rowsTpl({ missions: [site], services: [], requests, project: "p", r: {}, ctx })), /data-lw-unfiled-line/);
  // A mission page is about its mission: no unfiled row, even with a request truly in none.
  const loose = { id: "qitem-u2", st: "waiting", since: Date.now() - 60_000, summary: "One-off", project: "p" };
  assert.doesNotMatch(toHtml(rowsTpl({ missions: [site], services: [], requests: new Map([[loose.id, loose]]), project: "p", r: {}, ctx, unfiled: false })), /Not in a mission or service/);
  // A request truly in none still shows, with its line, on the project page.
  assert.match(toHtml(rowsTpl({ missions: [site], services: [], requests: new Map([[loose.id, loose]]), project: "p", r: {}, ctx, everyMission: every })), /data-lw-unfiled-line/);
});

test("Board's folded view (five or more missions) counts a request as unfiled only outside every mission and service the project has", () => {
  const now = Date.now();
  const filed = { id: "qitem-s2", st: "waiting", since: now - 60_000, summary: "Help desk ask", mission: "help-desk", project: "p" };
  const other = { id: "qitem-m2", st: "claimed", since: now - 60_000, summary: "Release work", mission: "launch", project: "p" };
  const old = { id: "qitem-c2", st: "waiting", since: now - 60_000, summary: "Left in a closed mission", mission: "spring", project: "p" };
  // Another project's request: the machine's open list carries every project's, and a project page counts only its own (as Rows does).
  const theirs = { id: "qitem-x2", st: "waiting", since: now - 60_000, summary: "Their work", mission: "elsewhere", project: "other" };
  const requests = new Map([[filed.id, filed], [other.id, other], [old.id, old], [theirs.id, theirs]]);
  const drawn = ["a", "b", "c", "d", "e"].map((id) => ({ id, title: `Mission ${id}`, slices: [] }));
  const every = [...drawn, { id: "help-desk", workshape: "service" }, { id: "launch", shape: { shape: "release" } }, { id: "spring", ended: true }];
  const board = (o) => toHtml(boardTpl({ missions: drawn, requests, project: "p", r: {}, ctx, now, ...o }));
  assert.match(board({}), /lw-wsv/, "five missions: the workspace's compact lines");
  // Before: the fold knew only the drawn missions, so a service's, a release's and a closed mission's requests read as in no mission.
  assert.match(board({}), /Not in a mission or service/);
  // With the whole list, as the project page passes it (plan.missions), none of them is unfiled, and another project's request isn't either.
  assert.doesNotMatch(board({ everyMission: every }), /Not in a mission or service|data-lw-unfiled-line/);
  // A request truly in none still shows, with its line.
  const loose = { id: "qitem-u3", st: "waiting", since: now - 60_000, summary: "One-off", project: "p" };
  assert.match(toHtml(boardTpl({ missions: drawn, requests: new Map([...requests, [loose.id, loose]]), project: "p", r: {}, ctx, now, everyMission: every })), /data-lw-unfiled-line/);
});
