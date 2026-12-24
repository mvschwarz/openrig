// Home's Workstreams (web/places/home/streams.mjs): the routes, the list, one workstream (its journals and posts), and the New / Edit form
// a person fills or an agent's routes mirror. Templates drawn to strings; no browser.
import test from "node:test";
import assert from "node:assert/strict";
import { toHtml } from "./browser/tpl-string.mjs";
import { parseStreams, streamsHref, coversLine, idAndCode, listOf, listTpl, oneTpl, formTpl, bodyOf, SWORDS } from "../web/places/home/streams.mjs";
import { parseRoute, routeHref, spineTpl } from "../web/places/home/index.mjs";

const OPS = { id: "kitchen-ops", name: "Kitchen operations", code: "KO", coordinator: "kitchen-lead@ops", rigs: ["ops"], missions: ["test-capacity"], about: "Machines, accounts and the daemon." };
const agents = new Map([["kitchen-lead@ops", { name: "Ops lead", conversation: true }]]);
const ctx = { href: (/** @type {any} */ r) => (r.work ? `/work?stream=${r.work.stream}` : `/agents/${r.agent}`), lead: "advisor-lead@kernel" };

test("the routes: /home/workstreams, ?new=1, /<id>, /<id>?edit=1; anything else isn't one", () => {
  assert.deepEqual(parseRoute(["workstreams"], {}), { streams: true });
  assert.deepEqual(parseRoute(["workstreams"], { new: "1" }), { streams: true, creating: true });
  assert.deepEqual(parseRoute(["workstreams", "kitchen-ops"], { edit: "1" }), { streams: true, stream: "kitchen-ops", edit: true });
  assert.equal(parseRoute(["workstreams", "Bad Id"], {}), null);
  assert.equal(parseRoute(["workstreams", "a", "b"], {}), null);
  for (const r of [{ streams: true }, { streams: true, creating: true }, { streams: true, stream: "kitchen-ops" }, { streams: true, stream: "kitchen-ops", edit: true }])
    assert.deepEqual(parseStreams(routeHref(r).split("?")[0].split("/").filter(Boolean), Object.fromEntries(new URLSearchParams(routeHref(r).split("?")[1] ?? ""))), r);
  assert.equal(streamsHref({ streams: true, stream: "x", creating: true }), "/workstreams/x", "New is only on the list");
});

test("the list: what a workstream is, New, the ask line, and each workstream's lead, what it covers and its latest journal", () => {
  const latest = new Map([["kitchen-ops", { link: "/home/2026-12-17/journals/kitchen-ops", title: "Two machines back", place: ["Thu 17 Dec"] }]]);
  const h = toHtml(listTpl([OPS, { id: "growth", name: "Growth", code: "GRO" }], latest, { agents, lead: "advisor-lead@kernel", ctx }));
  assert.match(h, new RegExp(SWORDS.what.slice(0, 40)));
  assert.match(h, /href="\/home\/workstreams\?new=1"[^>]*>New workstream/);
  assert.match(h, /data-ws-ask="advisor-lead@kernel"[^>]*>Or ask Advisor to set one up/, "the kernel's Advisor by its name; the address stays the address");
  assert.match(h, /href="\/home\/workstreams\/kitchen-ops">Kitchen operations/);
  assert.match(h, /Lead Ops lead · Rigs ops · Missions test-capacity/);
  assert.match(h, /Latest journal: <a href="\/home\/2026-12-17\/journals\/kitchen-ops">Thu 17 Dec · Two machines back/);
  assert.match(h, /No lead yet, so no journal is written · Only work tagged with it/);
  assert.match(toHtml(listTpl([], new Map(), { agents })), /No workstreams yet\./);
});

test("a kernel lead reads by its name however it was written (its seat, its logical id with or without the rig); anyone else by the seat", () => {
  const leads = ["operator-agent@kernel", "operator.agent@kernel", "operator.agent", "advisor.lead@kernel", "builder@ops", "operator.agent@ops"];
  const h = toHtml(listTpl(leads.map((coordinator, i) => ({ id: `s${i}`, name: `S${i}`, code: `S${i}`, coordinator })), new Map(), { agents: new Map(), ctx }));
  assert.deepEqual([...h.matchAll(/Lead ([^·<]+?) ·/g)].map((m) => m[1]), ["Operator", "Operator", "Operator", "Advisor", "builder", "operator.agent"]);
  assert.match(toHtml(oneTpl({ ...OPS, coordinator: "operator.agent@kernel" }, { journals: [], posts: [], agents: new Map(), ctx })), /<dd>Operator<\/dd>/);
});

test("one workstream: its lead (to their conversation), what it covers, Edit, its work in Work, its journals and posts", () => {
  const journals = [{ link: "/home/2026-12-17/journals/kitchen-ops", title: "Two machines back", place: ["Thu 17 Dec"], author: "kitchen-lead@ops" }];
  const h = toHtml(oneTpl(OPS, { journals, posts: [], agents, ctx }));
  assert.match(h, /<a href="\/home\/workstreams">Workstreams<\/a>/);
  assert.match(h, /Machines, accounts and the daemon\./);
  assert.match(h, /<a href="\/agents\/kitchen-lead@ops">Ops lead<\/a>/);
  assert.match(h, /href="\/home\/workstreams\/kitchen-ops\?edit=1"[^>]*>Edit/);
  assert.match(h, /href="\/work\?stream=kitchen-ops">Its work in Work →/);
  assert.match(h, /<a href="\/home\/2026-12-17\/journals\/kitchen-ops">Two machines back<\/a><span class="ws-sub"> · Thu 17 Dec · Ops lead/);
  assert.match(h, /No post about it yet\./);
  assert.match(toHtml(oneTpl(OPS, { journals: null, posts: null, agents, ctx })), /couldn't be read just now/);
});

test("the form: New asks for an id and a code (derived when left empty); Edit doesn't, and offers Retire with a confirm, Keep it first", () => {
  const n = toHtml(formTpl(null));
  assert.match(n, /name="id"/); assert.match(n, /name="code"/); assert.match(n, />Create</);
  for (const k of ["rigs", "teams", "missions", "slices", "services", "tags"]) assert.match(n, new RegExp(`name="${k}"`));
  const e = toHtml(formTpl(OPS));
  assert.doesNotMatch(e, /name="id"/); assert.match(e, />Save</); assert.match(e, /data-ws-retire>Retire this workstream/);
  const c = toHtml(formTpl(OPS, { confirm: true }));
  assert.ok(c.indexOf("data-ws-keep") < c.indexOf("data-ws-retire-go"), "Keep it comes before the red verb");
  assert.match(toHtml(formTpl(OPS, { why: "The code FO is already used." })), /role="alert">The code FO is already used\./);
});

test("what the form sends: lists from comma-separated fields; New derives an id and an unused code", () => {
  assert.deepEqual(idAndCode("Kitchen operations", []), { id: "kitchen-operations", code: "KO" });
  assert.deepEqual(idAndCode("Kitchen operations", ["KO"]), { id: "kitchen-operations", code: "KIT" });
  assert.deepEqual(listOf(" ops, team-x ,ops,, "), ["ops", "team-x"]);
  const form = (/** @type {Record<string, string>} */ v) => ({ querySelector: (/** @type {string} */ q) => { const k = /name="(\w+)"/.exec(q)?.[1] ?? ""; return k in v ? { value: v[k] } : null; } });
  assert.deepEqual(bodyOf(form({ name: "Launch", id: "", code: "", coordinator: "", about: "", rigs: "team-x", missions: "mission-x, first-steps" }), null, ["LAU"]),
    { id: "launch", code: "LAUN", name: "Launch", coordinator: null, about: null, rigs: ["team-x"], teams: [], missions: ["mission-x", "first-steps"], slices: [], services: [], tags: [] });
  assert.deepEqual(bodyOf(form({ name: "Fleet ops", coordinator: "kitchen-lead@ops", rigs: "" }), OPS).rigs, [], "an emptied field clears that list");
  assert.equal(bodyOf(form({ name: "Fleet ops" }), OPS).id, "kitchen-ops", "Edit keeps the id");
});

test("the spine has a Workstreams row, current on its pages; no Press piece is current there", () => {
  const p = { today: "2026-12-17", groups: [], opening: "/home/2026-12-17/front-page", has: { front: true } };
  const h = toHtml(spineTpl(p, { streams: true }, {}, new Map()));
  assert.match(h, /href="\/home\/workstreams" aria-current="page"[^>]*>.*Workstreams/s);
});
