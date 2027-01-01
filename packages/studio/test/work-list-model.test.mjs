// Work: the list's model and words, its honesty rules (a step bar only where Core numbers the
// step, "paused" only when Core says the agent needs input, "Stuck" only from Core's pickup record), the chips, the notice, the table, the
// sidebar (find, kit tree rows, By agent with "at a prompt" and "stuck", All agents past eight, quiet workstreams), a view's page, the item
// page, and the server's stuck marks. Invented names only.
import test from "node:test"; import assert from "node:assert/strict";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { fakeEl, toHtml } from "./browser/tpl-string.mjs";
import { WKWORDS, agentsOf, progressOf, rowOf, listModel, summaryWords, chipsTpl, noticeTpl, tableTpl, stuckLine } from "../web/places/work/list.mjs";
import workPlace, { IN_FLIGHT_EMPTY } from "../web/places/work/index.mjs";
import { updatedWords } from "../web/shell/times.mjs";
import { handle } from "../server/places/work.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";

const NOW = Date.now(), ago = (m) => new Date(NOW - m * 60000).toISOString();
const agent = (address) => ({ kind: "agent", address, name: address.split("@")[0] });
const it = (id, x = {}) => ({ id, title: `Item ${id}`, state: "in-progress", stateWords: "In progress", open: true, assignee: agent("harbor@ship"), updatedAt: ago(5), ...x });
const ROSTER = { agents: [
  { id: "harbor@ship", name: "harbor", app: "claude-code", state: "running", capabilities: { terminal: true }, about: { activity: "needs-input" } },
  { id: "rosa@ship", name: "rosa", app: "codex", state: "running", capabilities: { terminal: true }, about: { activity: "working" } },
  { id: "quay@ship", name: "quay", app: "codex", state: "stopped", capabilities: { terminal: false }, about: { activity: "needs-input" } }] };
const ctx = { href: (t) => JSON.stringify(t), lead: "lead@ship" };

test("agentsOf: Core's needs-input is a prompt (a stopped seat isn't); the terminal only where Studio can open it", () => {
  const a = agentsOf(ROSTER);
  assert.equal(a.get("harbor@ship").prompt, true); assert.equal(a.get("harbor@ship").terminal, true);
  assert.equal(a.get("rosa@ship").prompt, false);
  assert.equal(a.get("quay@ship").prompt, false, "a stopped seat isn't waiting at a prompt");
  assert.equal(agentsOf(null).size, 0); assert.equal(agentsOf({ ok: false }).size, 0);
});

test("progress: the step and its bar only where Core numbers it; what holds it in the agent page's words", () => {
  assert.deepEqual(progressOf(it("a", { step: { label: "Build", k: 3, n: 5 } })), { words: "Step 3 of 5 · Build", tone: "", bar: { k: 3, n: 5 } });
  assert.deepEqual(progressOf(it("a", { step: { label: "Review" } })), { words: "In review", tone: "", bar: null }, "a step Core can't number: no bar");
  assert.deepEqual(progressOf(it("a")), { words: "In progress", tone: "", bar: null }, "no workflow: no invented step or bar");
  assert.deepEqual(progressOf(it("a", { step: { label: "Build", k: 2, n: 5 } }), { paused: true }), { words: "Step 2 of 5 · Build · paused at a prompt", tone: "warn", bar: { k: 2, n: 5 } });
  assert.equal(progressOf(it("a"), { paused: true }).words, "In progress · paused at a prompt");
  assert.deepEqual(progressOf(it("a", { state: "pending", stateWords: "Waiting on you", assignee: { kind: "you" } }), { you: true }), { words: "Waiting on you", tone: "warn", bar: null });
  assert.equal(progressOf(it("a", { state: "pending", stateWords: "Waiting to start" })).words, "Waiting to start");
  assert.equal(progressOf(it("a", { state: "pending", stateWords: "Waiting on Theo", assignee: { kind: "person", name: "Theo" } })).words, "Waiting on Theo");
  assert.equal(progressOf(it("a", { state: "blocked", blockedOn: "gate:the sign-in" })).words, "Waiting at a gate: the sign-in.");
  assert.equal(progressOf(it("a", { state: "blocked", blockedOn: "external:a vendor reply", step: { label: "Build", k: 2, n: 3 } })).words, "Step 2 of 3 · Build · waiting on a vendor reply. Nothing is needed from you; it moves on when that's ready.");
  assert.equal(progressOf(it("a", { state: "blocked", blockedOn: "qitem-20261204-abcdefgh" })).words, "Waiting on another item");
  assert.equal(progressOf(it("a", { state: "blocked" })).words, "Waiting on something else");
  const st = { kind: "stalled", since: ago(300) };
  assert.deepEqual(progressOf(it("a", { stuck: st }), { stuck: true }), { words: stuckLine(st), tone: "bad", bar: null });
  assert.match(stuckLine(st), /^Stuck · claimed 5 h ago, no progress since$/);
  assert.deepEqual(progressOf(it("a", { state: "done", stateWords: "Done", open: false, step: { label: "Ship", k: 5, n: 5 } })), { words: "Done", tone: "done", bar: null }, "an ended item shows no step");
  assert.equal(progressOf(it("a", { step: { label: "X", k: 2, n: 30 } })).bar, null, "a chain too long for a bar keeps its words only");
});

test("an item its person put on hold reads 'On hold at your request', never as waiting on them; its own chip and count", () => {
  const held = it("h", { state: "blocked", blockedOn: "external:owner-hold" });
  assert.equal(progressOf(held).words, "On hold at your request");
  assert.equal(progressOf(it("h2", { state: "blocked", blockedOn: "external:owner-hold", step: { label: "Build", k: 2, n: 3 } })).words, "Step 2 of 3 · Build · on hold at your request");
  assert.equal(progressOf(it("v", { state: "blocked", blockedOn: "external:a vendor reply" })).words, "Waiting on a vendor reply. Nothing is needed from you; it moves on when that's ready.", "other external waits: plain words, nothing needed from you");
  const r = rowOf(held, new Map());
  assert.deepEqual([r.onHold, r.you, r.stuck], [true, false, false], "a hold is neither waiting on them nor stuck");
  assert.equal(rowOf(it("d", { state: "done", open: false, blockedOn: "external:owner-hold" }), new Map()).onHold, false, "only while open");
  const m = listModel([held, it("a"), it("y", { assignee: { kind: "you" } })]);
  assert.deepEqual([m.counts.hold, m.counts.you], [1, 1]);
  assert.match(summaryWords(m), /1 on hold$/);
  assert.deepEqual(listModel([held, it("a")], { show: "hold" }).shown.map((x) => x.i.id), ["h"]);
  assert.match(toHtml(chipsTpl(m, () => {})), /data-show="hold"[^>]*>On hold <span class="or-chip-count">1</);
  assert.doesNotMatch(toHtml(chipsTpl(listModel([it("a")]), () => {})), /data-show="hold"/, "no chip when nothing is on hold");
});

test("the person's hold outranks stuck and its agent's stop or sign-in", () => {
  const held = it("h", { state: "blocked", blockedOn: "external:owner-hold", stuck: { kind: "blocked" } });
  const stopped = new Map([["harbor@ship", { held: { reason: "stopped" } }]]);
  const r = rowOf(held, stopped);
  assert.deepEqual([r.onHold, r.stuck, r.held], [true, false, null]);
  assert.equal(r.progress.words, "On hold at your request");
  const m = listModel([held], { agents: stopped });
  assert.deepEqual([m.counts.stuck, m.counts.hold, m.helds.length], [0, 1, 0], "not counted as stuck or as held by its agent");
});

test("a row is paused only when its agent waits at a prompt AND it's in progress; stuck only while open", () => {
  const a = agentsOf(ROSTER);
  assert.equal(rowOf(it("a"), a).paused, true);
  assert.equal(rowOf(it("a", { state: "pending", stateWords: "Waiting to start" }), a).paused, false, "a pending item of a waiting agent isn't paused by it");
  assert.equal(rowOf(it("a", { assignee: agent("rosa@ship") }), a).paused, false);
  assert.equal(rowOf(it("a", { open: false, state: "done", stuck: { kind: "blocked" } }), a).stuck, false);
});

test("the model: counts, the summary, the chips' filters, the find (a ref as typed) and the order", () => {
  const items = [
    it("p1", { reference: { ref: "PAY-0217" }, stream: { id: "payments", name: "Payments" } }),
    it("y1", { state: "pending", stateWords: "Waiting on you", assignee: { kind: "you" }, stream: { id: "payments", name: "Payments" }, updatedAt: ago(30) }),
    it("s1", { assignee: agent("rosa@ship"), stuck: { kind: "stalled", since: ago(400) }, stream: { id: "growth", name: "Growth" }, updatedAt: ago(2) }),
    it("n1", { assignee: agent("rosa@ship"), updatedAt: null }),
  ];
  const agents = agentsOf(ROSTER), m = listModel(items, { agents });
  assert.deepEqual(m.counts, { all: 4, you: 1, prompt: 1, stuck: 1, hold: 0, promptAgents: 1, streams: 2 });
  assert.equal(summaryWords(m), "4 items in 2 workstreams · 1 waiting on you · 1 agent waiting at a prompt · 1 stuck");
  assert.equal(summaryWords(listModel([it("x", { assignee: agent("rosa@ship") })], { agents })), "1 item", "only what's > 0; no workstream count without one");
  assert.deepEqual(m.shown.map((r) => r.i.id), ["s1", "p1", "y1", "n1"], "newest first; a time not recorded last");
  assert.deepEqual(listModel(items, { agents, oldest: true }).shown.map((r) => r.i.id), ["y1", "p1", "s1", "n1"], "oldest first; still last");
  assert.deepEqual(listModel(items, { agents, show: "you" }).shown.map((r) => r.i.id), ["y1"]);
  assert.deepEqual(listModel(items, { agents, show: "prompt" }).shown.map((r) => r.i.id), ["p1"]);
  assert.deepEqual(listModel(items, { agents, show: "stuck" }).shown.map((r) => r.i.id), ["s1"]);
  assert.deepEqual(listModel(items, { agents, show: "ws:growth" }).shown.map((r) => r.i.id), ["s1"]);
  assert.deepEqual(listModel(items, { agents, find: "pay-217" }).shown.map((r) => r.i.id), ["p1"], "a ref as typed, without its zeros");
  assert.deepEqual(listModel(items, { agents, find: "rosa" }).shown.map((r) => r.i.id), ["s1", "n1"], "by agent");
  assert.deepEqual(listModel(items, { agents, find: "growth" }).shown.map((r) => r.i.id), ["s1"], "by workstream");
});

test("the chips: All, then the states that have any, then the workstreams when the list spans more than one", () => {
  const agents = agentsOf(ROSTER);
  const one = toHtml(chipsTpl(listModel([it("a", { assignee: agent("rosa@ship"), stream: { id: "g", name: "Growth" } })], { agents }), () => {}));
  assert.match(one, /aria-pressed="true">All <span class="or-chip-count">1<\/span>/);
  assert.doesNotMatch(one, /Waiting on you|At a prompt|Stuck|Growth/, "no empty state chips, no lone workstream chip");
  const many = toHtml(chipsTpl(listModel([it("a", { stream: { id: "g", name: "Growth" } }), it("b", { assignee: { kind: "you" }, state: "pending", stream: { id: "p", name: "Payments" } })], { agents, show: "prompt" }), () => {}));
  assert.match(many, /class="or-chip warn" type="button" data-show="you" aria-pressed="false">Waiting on you <span class="or-chip-count">1/);
  assert.match(many, /data-show="prompt" aria-pressed="true">At a prompt <span class="or-chip-count">1/);
  assert.match(many, /data-show="ws:g"[^>]*>Growth/); assert.match(many, /data-show="ws:p"[^>]*>Payments/);
});

test("the notice: one agent by name with its ref and Open its terminal; none without a prompt; several in one line", () => {
  const agents = agentsOf(ROSTER);
  assert.equal(toHtml(noticeTpl(listModel([it("a", { assignee: agent("rosa@ship") })], { agents }), ctx, () => {})), "", "no agent at a prompt: no notice");
  const one = toHtml(noticeTpl(listModel([it("a", { reference: { ref: "PAY-0212" } })], { agents }), ctx, () => {}));
  assert.match(one, /<b>harbor<\/b> is waiting at a prompt in its terminal, so PAY-0212 is paused\./);
  assert.match(one, /href="\{&quot;agent&quot;:&quot;harbor@ship&quot;,&quot;tab&quot;:&quot;term&quot;\}">Open its terminal →/);
  assert.match(toHtml(noticeTpl(listModel([it("a"), it("b")], { agents }), ctx, () => {})), /<b>harbor<\/b> is waiting at a prompt in its terminal, so 2 items are paused\./, "two of its items: a count, no ref");
  assert.match(toHtml(noticeTpl(listModel([it("a")], { agents }), ctx, () => {})), /so one item is paused\./, "one item with no ref");
  const noTerm = agentsOf({ agents: [{ ...ROSTER.agents[0], capabilities: { terminal: false } }] });
  assert.doesNotMatch(toHtml(noticeTpl(listModel([it("a")], { agents: noTerm }), ctx, () => {})), /Open its terminal/, "no terminal here: no link that can't work");
  const two = agentsOf({ agents: [ROSTER.agents[0], { ...ROSTER.agents[1], about: { activity: "needs-input" } }] });
  const many = toHtml(noticeTpl(listModel([it("a"), it("b", { assignee: agent("rosa@ship") })], { agents: two }), ctx, () => {}));
  assert.match(many, /2 agents are waiting at a prompt in their terminals, so 2 items are paused\./); assert.match(many, /Show them →/);
});

test("the table: the kit's stacked table; no bar without Core's numbering; you with your initial; an ended item's who is who ended it", () => {
  const agents = agentsOf(ROSTER);
  const items = [it("a", { step: { label: "Build", k: 2, n: 5 }, reference: { ref: "PAY-0212" }, stream: { id: "p", name: "Payments" }, slice: "refunds" }),
    it("b", { assignee: agent("rosa@ship") }),
    it("y", { assignee: { kind: "you" }, state: "pending", stateWords: "Waiting on you" }),
    it("d", { state: "done", stateWords: "Done", open: false, assignee: agent("rosa@ship"), closer: { actor: agent("rosa@ship"), provenance: "transport:v1" } })];
  const h = toHtml(tableTpl(listModel(items, { agents }), ctx, { me: "maya" }));
  assert.match(h, /<table class="or-table stack wk-table"><thead><tr><th>Item<\/th><th>Progress<\/th><th>Who<\/th><th>Updated<\/th><\/tr><\/thead>/);
  assert.equal((h.match(/class="or-steps ?(?:warn|bad)?"/g) || []).length, 1, "one bar: only the numbered step");
  assert.match(h, /<i class="on"><\/i><i class="on"><\/i><i class=""><\/i><i class=""><\/i><i class=""><\/i>/, "2 of 5 filled");
  assert.match(h, /Step 2 of 5 · Build · paused at a prompt/);
  assert.match(h, /<span class="wk-ref">PAY-0212<\/span>Payments · <span class="wk-in">/);
  assert.match(h, /<span class="or-avatar wk-av" aria-hidden="true">M<\/span><b class="wk-you">you<\/b>/);
  assert.match(h, /data-item="d"[\s\S]*?class="wk-prog done"><span class="wk-progw">Done<\/span>[\s\S]*?rosa/);
  assert.doesNotMatch(h, /data-item="d"[\s\S]*?wk-you/, "never 'you' as an ended item's doer");
  assert.match(h, /class="or-row-link wk-title" href="\{&quot;item&quot;:&quot;a&quot;\}">Item a<\/a>/, "the whole row opens the item");
  assert.match(h, /title="[^"]+">5 min ago<\/span>/, "when it changed, the day and clock on hover");
});

test("updatedWords: relative within the hour, hours today, then the day first", () => {
  const now = new Date("2026-12-04T15:00:00"), at = (s) => new Date(s).toISOString();
  assert.equal(updatedWords(at("2026-12-04T14:59:40"), now), "just now");
  assert.equal(updatedWords(at("2026-12-04T14:48:00"), now), "12 min ago");
  assert.equal(updatedWords(at("2026-12-04T12:10:00"), now), "2 h ago");
  assert.match(updatedWords(at("2026-12-03T09:05:00"), now), /^Yesterday, 9:05\sAM$/);
  assert.match(updatedWords(at("2026-11-26T16:20:00"), now), /^26 Nov, 4:20\sPM$/);
  assert.equal(updatedWords(null, now), "");
});

// ---- the sidebar and the pages, through the place ----
const tree = (x = {}) => ({ ok: true, tree: { views: { "in-flight": 12, "needs-you": 1, "not-in-a-slice": 3 }, projects: [],
  workstreams: [{ id: "payments", name: "Payments", count: 3 }, { id: "growth", name: "Growth", count: 0 }],
  agents: [{ id: "rosa@ship", name: "rosa", count: 4 }, { id: "quay@ship", name: "quay", count: 2, stuck: 1 }, { id: "harbor@ship", name: "harbor", count: 1 },
    ...Array.from({ length: 8 }, (_, n) => ({ id: `deck${n}@ship`, name: `deck${n}`, count: 1 }))], ...x } });
const api = (over = {}) => async (p) => (p in over ? over[p] : p.endsWith("/tree") ? tree() : p === "/api/studio/agents" ? ROSTER : p.endsWith("/projects") ? { ok: true, projects: [] }
  : p.startsWith("/api/places/decisions/") ? { ok: true, active: 2 } : { ok: false, status: 404 });

test("the sidebar: the find first (with its / key), then the spine, then the views with Workstreams and By agent folded under them", async () => {
  const side = fakeEl({ innerHTML: "" });
  await workPlace.sidebar(side, { view: "in-flight" }, { ...ctx, api: api() }, new AbortController().signal);
  const H = side.innerHTML;
  assert.match(H, /^<div class="v2-side wk-side"><label class="or-search wk-find">/);
  assert.match(H, /placeholder="Find work or an agent"[^>]*><kbd class="or-key" aria-hidden="true">\/<\/kbd>/);
  assert.match(H, /<details class="or-tree-fold wk-fold wk-views"(?: open="")? data-views><summary class="or-tree-head wk-viewssum">Views<span class="or-tree-count">\d+<\/span><\/summary><div class="or-tree-row" data-level="0"><a class="or-tree-item" href="[^"]*" aria-current="page"><span class="or-tree-label"><span>In flight<\/span><\/span><span class="or-tree-count">12<\/span>/);
  assert.match(H, /<span>Decisions<\/span><\/span><span class="or-tree-count">2<\/span>/);
  assert.match(H, /<span>Payments<\/span>/); assert.doesNotMatch(H, /<span>Growth<\/span>/);
  // Filters fold under the views: Workstreams with work in flight, then By agent, each a fold with its count.
  assert.match(H, /<details class="or-tree-fold wk-fold"><summary class="or-tree-row wk-treesum" data-level="0"><span class="or-tree-label">Workstreams<\/span><span class="or-tree-count">1<\/span><\/summary>/);
  assert.ok(H.indexOf(">Views<") < H.indexOf(">Workstreams<") && H.indexOf(">Workstreams<") < H.indexOf(">By agent<"), "views, then their filters");
  // The views are one fold under the spine, open here because In flight is the page.
  assert.match(H, /<details class="or-tree-fold wk-fold wk-views" open="" data-views>/);
  assert.ok(H.indexOf(">harbor<") < H.indexOf(">quay<") && H.indexOf(">quay<") < H.indexOf(">rosa<"), "at a prompt first, then stuck, then by count");
  assert.match(H, /<span>harbor<\/span><\/span><span class="or-tree-meta wk-warn">at a prompt<\/span>/);
  assert.match(H, /<span>quay<\/span><\/span><span class="or-tree-meta wk-bad">stuck<\/span>/);
  assert.match(H, /<span>rosa<\/span><\/span><span class="or-tree-count">4<\/span>/);
  assert.match(H, /<details class="or-tree-fold wk-fold"><summary class="or-tree-row wk-treesum" data-level="0"><span class="or-tree-label">By agent<\/span><span class="dot hot" title="at a prompt"><\/span><span class="or-tree-count">11<\/span><\/summary>/, "By agent folds, every agent inside it, a dot when one waits");
  assert.match(H, /\+ New view…/, "the roster hasn't named the lead yet");
  assert.doesNotMatch(H, /your lead|Running|Needs me/);
});

test("a view's page: the title, the summary, the Order select, the chips, the notice and the table; an empty In flight says so", async () => {
  globalThis.document = { querySelector: () => ({}), createElement: () => ({}), head: { appendChild() {} } };
  try {
    const items = [it("qitem-20261204-0001", { reference: { ref: "PAY-0212" }, stream: { id: "payments", name: "Payments" } }), it("qitem-20261204-0002", { assignee: agent("rosa@ship"), updatedAt: ago(9) })];
    const el = fakeEl({ innerHTML: "" });
    await workPlace.main(el, { view: "in-flight" }, { ...ctx, me: { name: "Maya" }, api: api({ "/api/places/work/list?view=in-flight": { ok: true, items } }) }, new AbortController().signal);
    const H = el.innerHTML;
    assert.match(H, /<h1 class="v2-title">In flight<\/h1><p class="wk-sum" data-work-summary>2 items · 1 agent waiting at a prompt<\/p>/, "the workstream count only when it spans more than one");
    assert.match(H, /<select class="or-select" aria-label="Order" data-wk-sort><option value="newest">Newest first<\/option><option value="oldest">Oldest first<\/option><\/select>/);
    assert.match(H, /class="or-chip-row wk-chips"/); assert.match(H, /data-work-prompt/); assert.match(H, /<table class="or-table stack wk-table">/);
    assert.doesNotMatch(H, /<p class="v2-kicker">View/, "a view has no kicker (V-Work)");
    const empty = fakeEl({ innerHTML: "" });
    await workPlace.main(empty, { view: "in-flight" }, { ...ctx, api: api({ "/api/places/work/list?view=in-flight": { ok: true, items: [] } }) }, new AbortController().signal);
    assert.ok(empty.innerHTML.includes(IN_FLIGHT_EMPTY)); assert.doesNotMatch(empty.innerHTML, /wk-chips|<table/);
    const ws = fakeEl({ innerHTML: "" });
    await workPlace.main(ws, { stream: "payments" }, { ...ctx, api: api({ "/api/places/work/list?stream=payments": { ok: true, items } }) }, new AbortController().signal);
    assert.match(ws.innerHTML, /<p class="v2-kicker">Workstream · A theme across missions<\/p><h1 class="v2-title">Payments<\/h1>/, "a workstream by its recorded name");
  } finally { delete globalThis.document; }
});

test("the sidebar marks one current row: a mission's page isn't also its project's", async () => {
  const side = fakeEl({ innerHTML: "" });
  const listed = { ok: true, project: "dock", title: "Dock", missions: [{ id: "m1", ok: true, title: "Moorings", workshape: "sdlc", slices: [] }] };
  const t = tree({ projects: [{ id: "dock", count: 1, missions: [{ id: "m1", count: 1, slices: [] }] }] });
  await workPlace.sidebar(side, { mission: "m1", project: "dock" }, { ...ctx, api: api({ "/api/places/work/tree": t, "/api/places/work/plan?project=dock&missions=1&served=1&bounded=1": listed }) }, new AbortController().signal);
  assert.equal((side.innerHTML.match(/aria-current="page"/g) || []).length, 1);
  assert.match(side.innerHTML, /<span class="or-tree-spacer wk-lead"><span class="wk-ic" data-ic="mission" aria-hidden="true">⚑<\/span><\/span><a class="or-tree-item" href="[^"]*" aria-current="page"><span class="or-tree-label"><span class="nm">Moorings/);
});

test("a project on two paired machines is listed once per machine, named with its machine, and each copy is asked for by its key (call A)", async () => {
  const side = fakeEl({ innerHTML: "" }), asked = [];
  const t = tree({ projects: [] });
  const listed = (/** @type {string} */ key) => ({ ok: true, project: "ops", title: "Shop Ops", missions: [{ id: `m-${key.split("@")[1]}`, ok: true, title: `Accounts on ${key.split("@")[1]}`, workshape: "sdlc", slices: [] }] });
  const stub = api({ "/api/places/work/tree": t });
  const read = async (/** @type {string} */ p, /** @type {any} */ init) => {
    if (p === "/api/places/work/projects") return { ok: true, projects: ["ops"], perMachine: { ops: [{ key: "ops@station-b", machine: "Station B" }, { key: "ops@studio2", machine: "Studio Two" }] } };
    if (p.includes("missions=1")) { const key = new URLSearchParams(p.split("?")[1]).get("project") ?? ""; asked.push(key); return listed(key); }
    return stub(p, init);
  };
  await workPlace.sidebar(side, { view: "in-flight" }, { ...ctx, api: read }, new AbortController().signal);
  assert.deepEqual([...new Set(asked)].sort(), ["ops@station-b", "ops@studio2"], "each copy read by its key; never the bare id");
  // The row's name is the title; its machine is the row's meta (the label truncates; the meta never does), the whole label in its title.
  assert.match(side.innerHTML, /<b>Shop Ops<\/b><\/span>[\s\S]{0,200}?<span class="or-tree-meta" title="Shop Ops · Station B">Station B<\/span>/);
  assert.match(side.innerHTML, /<span class="or-tree-meta" title="Shop Ops · Studio Two">Studio Two<\/span>/);
  assert.doesNotMatch(side.innerHTML, /<b>Shop Ops · /, "never the machine inside the truncating name");
  assert.match(side.innerHTML, /Accounts on station-b/); assert.match(side.innerHTML, /Accounts on studio2/);
  // A copy that can't be read says which machine in its reason line.
  const side2 = fakeEl({ innerHTML: "" });
  const read2 = async (/** @type {string} */ p, /** @type {any} */ init) => (p.includes("missions=1") && p.includes("studio2") ? { ok: false, why: "Studio can't read it right now." } : read(p, init));
  await workPlace.sidebar(side2, { view: "in-flight" }, { ...ctx, api: read2 }, new AbortController().signal);
  assert.match(side2.innerHTML, /<p class="wk-rowwhy"[^>]*>On Studio Two: Studio can't read it right now\.<\/p>/);
});

test("while one copy of a project is still being read, its sidebar row names its machine, never a second plain row", async () => {
  const side = fakeEl({ innerHTML: "" });
  let release = () => {}; const slow = new Promise((r) => { release = r; });
  const listed = (/** @type {string} */ key) => ({ ok: true, project: "ops", title: "Shop Ops", missions: [{ id: `m-${key}`, ok: true, title: `Accounts ${key}`, workshape: "sdlc", slices: [] }] });
  const stub = api({ "/api/places/work/tree": tree({ projects: [] }) });
  const read = async (/** @type {string} */ p, /** @type {any} */ init) => {
    if (p === "/api/places/work/projects") return { ok: true, projects: ["ops"], perMachine: { ops: [{ key: "ops@station-b", machine: "Station B" }, { key: "ops@studio2", machine: "Studio Two" }] } };
    if (p.includes("missions=1")) { const key = new URLSearchParams(p.split("?")[1]).get("project") ?? ""; if (key === "ops@studio2") await slow; return listed(key); }
    return stub(p, init);
  };
  const done = workPlace.sidebar(side, { view: "in-flight" }, { ...ctx, api: read }, new AbortController().signal);
  await new Promise((r) => setTimeout(r, 50));
  assert.match(side.innerHTML, /<span class="or-tree-meta wk-late" title="ops · Studio Two: still reading">Studio Two<\/span>/, "the reading copy's row: its machine, the whole in its title");
  release(); await done;
  assert.doesNotMatch(side.innerHTML, /wk-late/);
});

test("a project still being read (the host's 'still reading') is asked again, joining that read, and then shows; never 'can't read'", async () => {
  const side = fakeEl({ innerHTML: "" }), asked = [];
  const listed = { ok: true, project: "dock", title: "Dock", missions: [{ id: "m1", ok: true, title: "Moorings", workshape: "sdlc", slices: [] }] };
  const t = tree({ projects: [{ id: "dock", count: 1, missions: [{ id: "m1", count: 1, slices: [] }] }] });
  const stub = api({ "/api/places/work/tree": t });
  const read = async (/** @type {string} */ p, /** @type {any} */ init) => {
    if (!p.includes("missions=1")) return stub(p, init);
    asked.push(p); return asked.length < 3 ? { ok: false, reading: true, why: "Still reading this project's missions." } : listed;
  };
  await workPlace.sidebar(side, { mission: "m1", project: "dock" }, { ...ctx, api: read }, new AbortController().signal);
  assert.equal(asked.length, 3);
  assert.ok(asked.every((p) => p.includes("bounded=1")), asked.join(" "));
  assert.ok(asked.slice(1).every((p) => p.includes("join=1")), "each ask after 'still reading' joins the read on its way");
  assert.match(side.innerHTML, /Moorings/); assert.doesNotMatch(side.innerHTML, /data-ic="warn"|wk-lead">!/);
});

test("the item page: crumbs, the title with its state chip and ref, who and when, the step, the notice when paused; the lead by name", async () => {
  const i = it("qitem-20261204-0001", { reference: { ref: "PAY-0212" }, stream: { id: "payments", name: "Payments" }, step: { label: "Build", k: 2, n: 5 }, body: "Do it." });
  const el = fakeEl({ innerHTML: "", addEventListener() {} });
  const c = { ...ctx, api: async (p) => (p.includes("/home/") ? { home: "work" } : p === "/api/studio/agents" ? ROSTER : { ok: true, item: i, history: [] }) };
  await workPlace.main(el, { item: i.id }, c, new AbortController().signal);
  const H = el.innerHTML;
  assert.match(H, /<nav class="or-crumbs" aria-label="Breadcrumb"><ol><li><a [^>]*>Work<\/a><\/li><li><a [^>]*>Payments<\/a><\/li><li><span>not in a slice<\/span><\/li><\/ol><\/nav>/);
  assert.match(H, /<h1 class="v2-title">Item qitem-20261204-0001<\/h1><span class="or-chip ok" data-state="in-progress">In progress<\/span><button class="or-ref" type="button" data-copy="PAY-0212"/);
  assert.match(H, /Assigned to <a [^>]*><span class="v2-mark"[\s\S]*?harbor<\/a> · Payments · Updated <span title="[^"]+">5 min ago<\/span>/);
  assert.match(H, /Step 2 of 5 · Build · paused at a prompt/);
  assert.match(H, /<b>harbor<\/b> is waiting at a prompt in its terminal, so this item is paused\./);
  assert.match(H, /Ask harbor about this/);
  const nobody = { ...i, assignee: { kind: "person", name: "Theo" }, step: null };
  const el2 = fakeEl({ innerHTML: "", addEventListener() {} });
  await workPlace.main(el2, { item: i.id }, { href: ctx.href, api: async (p) => (p.includes("/home/") ? { home: "work" } : { ok: true, item: nobody, history: [] }) }, new AbortController().signal);
  assert.match(el2.innerHTML, />Ask about this</, "no agent and no lead: never 'your lead'");
  assert.doesNotMatch(el2.innerHTML, /your lead|or-steps|data-work-prompt/);
});

// ---- the server: Core's own stuck record on the list's items and the tree's agents ----
const dirs = []; test.afterEach(() => { _closeStores(); _resetAgents(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
test("the list and tree carry Core's stuck record (stalled after its claim); an ordinary row carries none", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "work-v2-")); dirs.push(root);
  const cfg = { daemon: "http://invented", dataDir: path.join(root, ".data"), daemonId: "invented-work-v2", roots: {} };
  const rows = [{ qitemId: "qitem-20261204-00000001", summary: "Stalled one", state: "in-progress", tags: [], destinationSession: "rosa@ship", tsCreated: ago(600), tsUpdated: ago(400), claimedAt: ago(500), pickup: { state: "stalled-after-claim" } },
    { qitemId: "qitem-20261204-00000002", summary: "Fine one", state: "in-progress", tags: [], destinationSession: "rosa@ship", tsCreated: ago(60), tsUpdated: ago(5) }];
  const get = async (p) => { let body; await handle({ method: "GET", url: `http://x/api/places/work/${p}` }, {}, { path: `/${p.split("?")[0]}`, viewer: { owner: true, entityId: "maya" }, cfg,
    json: (_r, _s, b) => { body = b; return true; }, daemon: async (u) => { const p = new URL(u, "http://fake").pathname;
      return { status: 200, body: p === "/api/queue/list" ? rows : p === "/api/rigs" ? [{ id: "ship", name: "ship" }] : p === "/api/rigs/ship/nodes" ? [{ canonicalSessionName: "rosa@ship", runtime: "claude-code", rigName: "ship" }] : [] }; } }); return body; };
  const list = await get("list?view=in-flight");
  assert.deepEqual(list.items.find((i) => i.id.endsWith("1")).stuck, { kind: "stalled", since: ago(500) });
  assert.equal(list.items.find((i) => i.id.endsWith("2")).stuck, undefined);
  const t = await get("tree");
  assert.deepEqual(t.tree.agents, [{ id: "rosa@ship", name: "rosa", count: 2, stuck: 1 }], "By agent's 'stuck' comes from the same record");
});

test("Work teaches its own term: under MISSIONS, open the first time in this browser, folded after; a storage that throws keeps it open", async () => {
  const { teachMissionsOpen, TEACH_MISSIONS } = await import("../web/places/work/index.mjs");
  assert.equal(TEACH_MISSIONS, "A mission is one piece of work your team is carrying, like Client deck. Its slices are the steps.");
  const m = new Map(), st = { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) };
  assert.equal(teachMissionsOpen(st), true, "first time: open");
  assert.equal(teachMissionsOpen(st), false, "after: folded");
  assert.equal(teachMissionsOpen({ getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } }), true);
});

test("the Missions and Services overviews read each project now, never the sidebar's served answer", async () => {
  for (const r of [{ missions: "all" }, { services: "all" }]) {
    const calls = [];
    const el = fakeEl({ innerHTML: "", addEventListener() {} });
    const t = tree({ projects: [{ id: "dock", count: 0, missions: [] }] });
    const base = api({ "/api/places/work/tree": t });
    await workPlace.main(el, r, { ...ctx, api: async (p, o) => { calls.push(p); return base(p, o); } }, new AbortController().signal);
    const reads = calls.filter((p) => p.includes("missions=1"));
    assert.ok(reads.length >= 1, JSON.stringify(calls));
    assert.ok(reads.every((p) => !p.includes("served=")), JSON.stringify(reads));
  }
});

test("the Missions overview draws the projects read so far, says which are still being read, and adds the rest as each lands", async () => {
  const { setOverviewFirst } = await import("../web/places/work/index.mjs");
  setOverviewFirst(20);
  try {
    let release = () => {}; const slow = new Promise((r) => { release = r; });
    const el = fakeEl({ innerHTML: "", addEventListener() {} });
    const t = tree({ projects: [] });
    const base = api({ "/api/places/work/tree": t });
    const listed = (/** @type {string} */ id, /** @type {string} */ title) => ({ ok: true, project: id, title, missions: [{ id: `${id}-m`, ok: true, title: `${title} launch`, workshape: "sdlc", slices: [] }] });
    const read = async (/** @type {string} */ p, /** @type {any} */ o) => {
      if (p === "/api/places/work/projects") return { ok: true, projects: ["fast", "slow"], titles: { fast: "Fast Co", slow: "Slow Co" } };
      if (p.includes("missions=1")) return p.includes("project=slow") ? (await slow, listed("slow", "Slow Co")) : listed("fast", "Fast Co");
      return base(p, o);
    };
    const done = workPlace.main(el, { missions: "all" }, { ...ctx, api: read }, new AbortController().signal);
    await new Promise((r) => setTimeout(r, 80));
    assert.match(el.innerHTML, /Fast Co launch/, "the project read first is drawn without waiting for the slow one");
    assert.match(el.innerHTML, /<p class="sub wk-still" role="status" data-overview-reading title="Slow Co">Still reading Slow Co…<\/p>/, "and the one still out is said by its recorded name, in plain words");
    assert.doesNotMatch(el.innerHTML, /Slow Co launch/);
    release(); await done;
    assert.match(el.innerHTML, /Slow Co launch/); assert.match(el.innerHTML, /Fast Co launch/);
    assert.doesNotMatch(el.innerHTML, /data-overview-reading/, "nothing still being read: no line");
  } finally { setOverviewFirst(6_000); }
});

// A finished menu page handed back to the person's own coding-agent conversation read "Waiting to start" in In
// flight, as if someone would start it. A result sent to the person's conversation reads as sent; anything else pending still waits.
test("a result handed back to the person's conversation reads 'Sent to your conversation', never 'Waiting to start'", async () => {
  const { progressOf } = await import("../web/places/work/list.mjs");
  const sent = { open: true, state: "pending", assignee: { kind: "conversation", address: "conversation-0123456789ab@kernel", runtime: null } };
  assert.deepEqual(progressOf(sent), { words: "Sent to your conversation", tone: "", bar: null });
  assert.equal(progressOf({ open: true, state: "pending", assignee: { kind: "agent", address: "dev-build@starter" } }).words, "Waiting to start", "an agent's pending item still waits");
});

test("what's still being read: one or two projects by name, more as a count", async () => {
  const { stillReading } = await import("../web/places/work/index.mjs");
  assert.equal(stillReading(["Slow Co"]), "Slow Co"); assert.equal(stillReading(["Slow Co", "Fast Co"]), "Slow Co and Fast Co");
  assert.equal(stillReading(["a", "b", "c"]), "3 projects");
});
