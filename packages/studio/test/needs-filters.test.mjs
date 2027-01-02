// Needs you's one filter system: the left views are the lists; inside a view, chip rows with live counts where every row must
// match (a row only when it would change the list), one search across ref/title/asker/text, Newest first by default and Most important
// first only when some card has the asker's priority, ref chips with copy, History with its own count, new items held behind
// "N new · Show", and the filters in the address. Honest data: Core has no approve or review kind, no deadline and no rank, so there's no
// Approve or Review chip, no To approve or Overdue tile, and the important order uses the asker's priority alone.
import test from "node:test";
import fs from "node:fs";
import assert from "node:assert/strict";
import needs from "../web/places/needs/index.mjs";
import { NWORDS, kindKey, sourceOf, streamKey, isNew, searchHit, passes, facets, sortItems, findRef, anyPriority, liveChips, rowWorthShowing, choseWords, unseen, activeFilters } from "../web/places/needs/filters.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";

const NOW = Date.parse("2026-12-04T12:00:00Z");
const ago = (m) => new Date(Date.now() - m * 60000).toISOString();
const q1 = { id: "q1", question: "Ship it?", options: [{ id: "yes", label: "Ship it", recommended: true }, { id: "no", label: "Not yet" }] };
/** An item as the server sends it (invented names). */
const it = (id, o = {}) => ({ id, title: `Plan ${id}`, revision: "dr-1", layer: "current", open: true, assignee: { kind: "you", address: "maya@external" },
  from: { kind: "agent", name: "harbor-lead", address: "harbor-lead@harbor", rig: "harbor" }, ask: { intent: "decision", questions: [q1], answers: null }, createdAt: ago(10), updatedAt: ago(10), ...o });

test("a card's kind, workstream and source are what Studio knows: Core's intent and questions, the tag, the asker's rig or location", () => {
  assert.equal(kindKey(it("a")), "decide");
  assert.equal(kindKey(it("b", { ask: { intent: null, questions: [] } })), "todo");
  assert.equal(kindKey(it("c", { ask: { intent: "update", questions: null } })), "fyi");
  assert.deepEqual(sourceOf(it("a")), { key: "rig:harbor", label: "harbor" }, "home's agent: its rig");
  assert.deepEqual(sourceOf(it("a", { from: { kind: "agent", name: "x", address: "x@reef" } })), { key: "rig:reef", label: "reef" }, "the rig from the address when classify gave none");
  assert.deepEqual(sourceOf(it("m", { machine: "m-mini", machineName: "rosa-mini" })), { key: "loc:m-mini", label: "rosa-mini" }, "another location: its machine, by name");
  assert.deepEqual([sourceOf(it("u1", { machine: "m-a", machineName: "Unnamed machine" })), sourceOf(it("u2", { machine: "m-b" }))].map((s) => s.key), ["loc:unnamed", "loc:unnamed"],
    "machines with no name share one chip, never two chips with the same words, and never their ids");
  assert.deepEqual(sourceOf(it("n", { network: { from: null } })), { key: "net", label: "Chat apps" }, "the network's chat apps");
  assert.equal(sourceOf(it("p", { from: { kind: "person", name: "Kai", address: "kai@external" } })), null, "a person isn't a rig or a location: All only");
  assert.equal(sourceOf(it("q", { asker: { kind: "agent", name: "a", address: "a@tide", rig: "tide" }, from: { kind: "unknown", address: "z" } })).key, "rig:tide", "the asker first (a parked row)");
  assert.equal(streamKey(it("a", { workstream: "pay" })), "pay");
  assert.equal(streamKey(it("a")), "none", "no workstream: Not linked");
});

test("New (24 h) is asked in the last day; search needs every word, across the ref, title, who asked and the text", () => {
  assert.ok(isNew({ createdAt: new Date(NOW - 23 * 3600e3).toISOString() }, NOW));
  assert.ok(!isNew({ createdAt: new Date(NOW - 25 * 3600e3).toISOString() }, NOW));
  assert.ok(!isNew({ createdAt: null }, NOW), "no time: not new (never guessed)");
  const i = it("s", { title: "Turn on the refund rule", reference: { ref: "PAY-0146" }, ask: { intent: "decision", questions: [q1], detail: "The card processor asks first." } });
  for (const q of ["refund", "pay-0146", "harbor-lead", "processor", "REFUND rule", "ship it", ""]) assert.ok(searchHit(i, q), q);
  assert.ok(!searchHit(i, "refund stripe"), "every word must match");
});

test("chip rows count live, every row but their own: all rows must match", () => {
  const items = [it("1", { workstream: "pay" }), it("2", { workstream: "pay", ask: { intent: "update", questions: null } }), it("3", { workstream: "web" }),
    it("4", { machine: "m-mini", machineName: "rosa-mini" }), it("5", { network: { from: null }, ask: { intent: null, questions: [] } })];
  const streams = [{ id: "web", name: "Website" }, { id: "pay", name: "Payments" }];
  const f = facets(items, { kind: "decide" }, { streams });
  assert.deepEqual(f.kind.map((k) => [k.label, k.count]), [["Decide", 3], ["To do", 1], ["FYI", 1]], "Kind counts ignore the kind chosen");
  assert.deepEqual(f.stream.map((s) => [s.label, s.count]), [["Website", 1], ["Payments", 1], ["Not linked", 1]], "registered order, Not linked last; counted under Decide");
  assert.deepEqual(f.from.map((s) => [s.key, s.count]), [["rig:harbor", 2], ["loc:m-mini", 1], ["net", 0]], "rigs, then locations, then Chat apps");
  assert.equal(f.all.stream, 3);
  const g = facets(items, { kind: "decide", stream: "pay" }, { streams });
  assert.equal(g.kind.find((k) => k.key === "decide").count, 1, "Kind under Payments");
  assert.equal(g.from.find((s) => s.key === "rig:harbor").count, 1, "From under Payments and Decide");
  assert.ok(passes(items[0], { kind: "decide", stream: "pay", from: "rig:harbor", q: "plan" }));
  assert.ok(!passes(items[1], { kind: "decide", stream: "pay" }));
  assert.deepEqual(facets([], { stream: "gone" }).stream.map((s) => s.key), ["gone"], "a chosen value always stays, so it can be cleared");
  assert.deepEqual(activeFilters({ stream: "pay", kind: "decide", q: " ", fresh: false }), ["stream", "kind"], "a blank search isn't a filter");
});

test("Newest first by when it was asked; Most important first by the asker's priority only, then newest", () => {
  const items = [it("old", { createdAt: ago(300) }), it("new", { createdAt: ago(1) }), it("crit", { createdAt: ago(900), urgency: "critical" }),
    it("urg", { createdAt: ago(600), urgency: "urgent" })];
  assert.deepEqual(sortItems(items).map((i) => i.id), ["new", "old", "urg", "crit"]);
  assert.deepEqual(sortItems(items, "important").map((i) => i.id), ["crit", "urg", "new", "old"]);
  // A card that holds up other work, or has a later update, isn't lifted by a score Studio made up.
  assert.deepEqual(sortItems([it("a", { createdAt: ago(5), holdsUp: 9 }), it("b", { createdAt: ago(2), updatedAt: ago(100) })], "important").map((i) => i.id), ["b", "a"]);
});

test("Go to a ref finds a card however the ref is typed", () => {
  const items = [it("a", { reference: { ref: "PAY-0146" } }), it("b", { reference: { ref: "GEN-0007" } })];
  for (const t of ["PAY-0146", "pay-0146", "#PAY-0146", "pay-146", "pay146", "0146", "146"]) assert.equal(findRef(items, t)?.id, "a", t);
  assert.equal(findRef(items, "gen-7")?.id, "b");
  assert.equal(findRef(items, "WEB-0146"), null, "another code isn't this card");
  assert.equal(findRef(items, ""), null);
});

test("a chip or a row shows only when it changes the list; the order only when some card has a priority; who chose what, from Core's record", () => {
  const done = (id, m, o = {}) => it(id, { open: false, ask: { intent: "decision", questions: [q1], answers: { q1: "yes" }, recorded: { text: "Ship it", at: ago(m), by: { kind: "you" } } }, ...o });
  const xs = [{ key: "decide", count: 3 }, { key: "todo", count: 0 }, { key: "fyi", count: 1 }];
  assert.deepEqual(liveChips(xs, "").map((x) => x.key), ["decide", "fyi"], "no chip with nothing behind it");
  assert.deepEqual(liveChips(xs, "todo").map((x) => x.key), ["decide", "todo", "fyi"], "the chosen one stays, so it can be cleared");
  assert.equal(rowWorthShowing([{ key: "decide", count: 4 }, { key: "todo", count: 0 }], ""), false, "one value: the row would change nothing");
  assert.equal(rowWorthShowing([{ key: "decide", count: 4 }], "decide"), true, "while chosen");
  assert.equal(rowWorthShowing(xs, ""), true);
  assert.equal(anyPriority([it("a"), it("b")]), false);
  assert.equal(anyPriority([it("a"), it("b", { urgency: "urgent" })]), true);
  assert.equal(choseWords(done("a", 1)), "You chose: Ship it");
  assert.equal(choseWords(it("k", { ask: { intent: "decision", questions: null, answers: null, recorded: { text: "Yes, but on Monday", by: { kind: "person", name: "Kai" } } } })), "Kai chose: Yes, but on Monday");
  assert.equal(choseWords(it("z", { ask: { intent: "decision", questions: null, answers: null, recorded: null } })), "", "nothing recorded: nothing said");
});

test("new items wait behind 'N new · Show': only cards this entry hasn't shown, never the open one", () => {
  const seen = new Set(["a", "b"]);
  assert.deepEqual(unseen([{ id: "a" }, { id: "c" }, { id: "d" }], seen, (i) => i.id, "d"), ["c"]);
  assert.equal(NWORDS.held(3), "3 new · Show");
});

test("a first read still reading the team's conditions isn't finished: the cards its rereads bring are shown, not held as new (22 vs 17 vs '5 new')", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../web/places/needs/index.mjs", import.meta.url), "utf8");
  assert.match(src, /function unfinished\(\/\*\* @type \{any\} \*\/ x\) \{ return x\?\.refresh === "running" \|\| x\?\.refreshing === true \|\| x\?\.conditionsRefreshing === true; \}/,
    "one test for an unfinished read: its own refresh or the team's conditions still running");
  assert.match(src, /if \(unfinished\(d\)\) for \(const ms of REREAD_MS\)/, "the same test schedules the rereads");
  assert.match(src, /export const REREAD_MS = \[4000, 9000, 15000\];/, "at 4, 9 and 15 s (the badge's rereads use the same schedule)");
  assert.match(src, /settling = unfinished\(d\);\n/, "the first read marks itself unfinished when it says so");
  assert.match(src, /if \(settling\) \{ for \(const i of d\.items \?\? \[\]\) seen\.add\(keyOf\(i\)\); settling = unfinished\(d\); return; \}/,
    "while settling, a reread's cards join what's shown (so the heading, tiles and badge count the same), until a read finishes them");
  assert.ok(src.indexOf("if (settling)") < src.indexOf("for (const k of unseen(d.items ?? [], seen, keyOf, r.open)) held.add(k);"), "before anything is held");
});

// ---- the page ----
const signal = new AbortController().signal;
const withGlobals = async (fn) => {
  const before = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) };
  globalThis.CSS = { escape: (s) => s };
  globalThis.location = { pathname: "/needs", search: "" };
  try { return await fn(); } finally { for (const [k, v] of Object.entries(before)) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; } }
};
const listOf = (items, extra = {}) => ({ known: true, viewKey: "maya", items, counts: { current: items.length, later: 2, withdrawn: 1 }, canWrite: true, canAnswer: true, layersKnown: true,
  workstreams: [{ id: "pay", name: "Payments", code: "PAY", count: 2 }, { id: "web", name: "Website", code: "WEB", count: 0 }], unregistered: [], none: 1, ...extra });
const ctxOf = (items, { decided = [], extra = {} } = {}) => ({ api: async (u) => (String(u).includes("layer=decided") ? { known: true, items: decided } : listOf(items, extra)),
  href: (t) => `/needs?${new URLSearchParams(Object.entries(t.needs ?? {}).filter(([, v]) => v !== undefined && v !== "")).toString()}`,
  badge() {}, go() {}, store: { get: () => null, set() {} }, lead: "harbor-lead@harbor" });
const el = () => fakeEl({ innerHTML: "", addEventListener() {}, contains: () => true, querySelector: () => null, querySelectorAll: () => [] });
const tick = () => new Promise((r) => setTimeout(r, 0));
/** The cards drawn, in order, by id (another machine's card's key is '<machine>/<id>'). */
const cards = (h) => [...h.matchAll(/data-open="(?:[^"/]*\/)?([a-z])"/g)].map((m) => m[1]);
const items = () => [it("a", { workstream: "pay", stream: { id: "pay", name: "Payments" }, reference: { ref: "PAY-0001" }, createdAt: ago(5) }),
  it("b", { workstream: "pay", stream: { id: "pay", name: "Payments" }, reference: { ref: "PAY-0002" }, ask: { intent: null, questions: [] }, createdAt: ago(3000) }),
  it("c", { machine: "m-mini", machineName: "rosa-mini", reference: { ref: "GEN-0003" }, ask: { intent: "update", questions: null }, createdAt: ago(30) })];

test("the page: no tiles (the views are the lists), chip rows with live counts, search, refs with copy; never Approve, Review or Overdue", () => withGlobals(async () => {
  const e = el();
  await needs.main(e, { layer: "current", stream: "all", open: "" }, ctxOf(items()), signal);
  const h = e.innerHTML;
  assert.match(h, /<h1 class="v2-title">Needs you<\/h1>/);
  assert.doesNotMatch(h, /data-tile=|or-tiles|To decide|New \(24 h\)/, "one filter system: no tiles beside the views and chips");
  for (const [f, v, words] of [["kind", "decide", "Decide"], ["kind", "todo", "To do"], ["kind", "fyi", "FYI"], ["stream", "pay", "Payments"], ["stream", "none", "Not linked"], ["from", "rig:harbor", "harbor"], ["from", "loc:m-mini", "rosa-mini"]])
    assert.match(h, new RegExp(`data-f="${f}" data-v="${v}" aria-pressed="false"[^>]*>${words} <span class="or-chip-count">\\d</span>`), `${f} ${v}`);
  assert.match(h, /<span class="or-chip-row-label">Kind<\/span>[\s\S]*<span class="or-chip-row-label">Workstream<\/span>[\s\S]*<span class="or-chip-row-label">From<\/span>/, "the rows, in the board's order, never folded on a computer");
  assert.match(h, /placeholder="Search words, a ref, or who asked"/);
  assert.doesNotMatch(h, /data-sort=/, "no card has a priority, so the order has nothing to change");
  const u = el();
  await needs.main(u, { layer: "current", stream: "all", open: "" }, ctxOf([...items(), it("u", { urgency: "urgent", createdAt: ago(60) })]), signal);
  assert.match(u.innerHTML, /data-sort="newest" aria-pressed="true">Newest first</, "Newest first by default");
  assert.match(u.innerHTML, /data-sort="important" aria-pressed="false"[^>]*>Most important first</);
  // The card's code chip shows the code, and copies a link that opens this card (the same as the C key).
  assert.match(h, /<button class="or-ref" type="button" data-copy="\/needs\?layer=current&amp;open=a" data-copy-said="Link copied\." title="Copy a link to this card" aria-label="Copy a link to this card">PAY-0001 /);
  assert.match(h, /↑↓ move · Enter open · A answer as recommended · L later · C copy link/);
  for (const never of ["To approve", "Overdue", ">Approve <", ">Review <", "Needs me"]) assert.ok(!h.includes(never), never);
  // Newest first, by workstream (the cards span two): Payments a (5 min), b (2 days); then Not linked c (30 min).
  assert.deepEqual(cards(h), ["a", "b", "c"]);
  assert.deepEqual([...h.matchAll(/data-needs-group>([^<]+)</g)].map((m) => m[1]), ["Payments · 2", "Not linked · 1"]);
}));

test("filters from the address: only matching cards, the line says which and how many, with Clear filters; a workstream alone keeps the summary", () => withGlobals(async () => {
  const e = el();
  await needs.main(e, { layer: "current", stream: "pay", open: "", kind: "decide" }, ctxOf(items()), signal);
  assert.match(e.innerHTML, /data-needs-summary tabindex="-1">Payments · Decide · 1 of 3 · <button class="or-act main" type="button" data-clear>Clear filters<\/button>/);
  assert.deepEqual(cards(e.innerHTML), ["a"]);
  assert.match(e.innerHTML, /data-f="kind" data-v="decide" aria-pressed="true"/, "the chip says what's chosen");
  const s = el();
  await needs.main(s, { layer: "current", stream: "pay", open: "" }, ctxOf(items()), signal);
  assert.match(s.innerHTML, /data-needs-summary tabindex="-1">Payments · 2 waiting/, "the summary's own words for a workstream");
  const q = el();
  await needs.main(q, { layer: "current", stream: "all", open: "", q: "rosa-mini" }, ctxOf(items()), signal);
  assert.deepEqual(cards(q.innerHTML), ["c"], "search reaches the location's name");
  const none = el();
  await needs.main(none, { layer: "current", stream: "all", open: "", q: "nothing-like-this" }, ctxOf(items()), signal);
  assert.match(none.innerHTML, /Nothing here matches these filters\./, "never 'Nothing is waiting on you' while filters hide cards");
  // Nothing here, but an answered card matches: the line says where, one click away (search finds answered cards in History).
  const done = it("h", { open: false, title: "Refund rule for annual plans", ask: { intent: "decision", questions: [q1], answers: { q1: "yes" }, recorded: { text: "Ship it", at: ago(40), by: { kind: "you" } } } });
  const elsewhere = el();
  await needs.main(elsewhere, { layer: "current", stream: "all", open: "", q: "refund annual" }, ctxOf(items(), { decided: [done] }), signal);
  await new Promise((r) => setTimeout(r, 450));   // a search looks in the other views once typing pauses (SEARCH_PAUSE_MS)
  assert.match(elsewhere.innerHTML, /<a class="lnk" data-elsewhere href="\/needs\?layer=decided&amp;q=refund\+annual">1 card matches in History\.<\/a>/);
}));

test("a count that couldn't be read whole is n+ or ?, never a sure number or 0", () => withGlobals(async () => {
  const e = el();
  await needs.main(e, { layer: "current", stream: "all", open: "" }, ctxOf(items(), { extra: { partial: "OpenRig showed only part of the list." } }), signal);
  assert.match(e.innerHTML, /data-f="kind" data-v="todo"[^>]*>To do <span class="or-chip-count">1\+<\/span>/);
  assert.match(e.innerHTML, /data-f="kind" data-v="fyi"[^>]*>FYI <span class="or-chip-count">1\+<\/span>/);
  assert.match(e.innerHTML, /data-f="stream" data-v="none"[^>]*>Not linked <span class="or-chip-count">\d\+<\/span>/);
  assert.ok(!/or-chip-count">0</.test(e.innerHTML), "no 0 over a partial read");
}));

test("answered cards are History's, never Current's: no Answered group under the list; History's count is in the sidebar", () => withGlobals(async () => {
  const done = it("d", { open: false, reference: { ref: "PAY-0009" }, title: "Ship on Thursday?", ask: { intent: "decision", questions: [q1], answers: { q1: "yes" }, recorded: { text: "Ship it", at: ago(40), by: { kind: "you" } } } });
  const e = el();
  await needs.main(e, { layer: "current", stream: "all", open: "" }, ctxOf(items(), { decided: [done] }), signal);
  await tick();
  assert.doesNotMatch(e.innerHTML, /nd-answered|Ship on Thursday|for a day after/, "Current holds what waits, nothing answered");
  const s = el();
  await needs.sidebar(s, { layer: "current", stream: "all", open: "" }, ctxOf(items(), { decided: [done, it("e", { open: false })] }), signal);
  await tick(); await tick();
  assert.match(s.innerHTML, /data-key="decided"[^>]*><a class="or-tree-item" href="[^"]*"><span class="or-tree-label">History<\/span><span class="or-tree-count">\d+<\/span>/, "History has its count");
}));

test("a long list shows its first cards, then 'Show N more waiting, oldest last'; a card opened by its address is always shown", () => withGlobals(async () => {
  const many = Array.from({ length: 25 }, (_, n) => it(`k${String(n).padStart(2, "0")}`, { createdAt: ago(n + 1) }));
  const e = el();
  await needs.main(e, { layer: "current", stream: "all", open: "" }, ctxOf(many), signal);
  assert.equal([...e.innerHTML.matchAll(/data-open="k/g)].length, 10);
  assert.match(e.innerHTML, /data-more-cards>Show 15 more waiting, oldest last<\/button>/);
  const o = el();
  await needs.main(o, { layer: "current", stream: "all", open: "k20" }, ctxOf(many), signal);
  assert.equal([...o.innerHTML.matchAll(/data-open="k/g)].length, 25);
}));

test("the address holds the filters, and parse leaves them out when unset (Back and a workstream link restore them)", () => {
  const r = needs.parse([], { stream: "pay", kind: "decide", from: "rig:harbor", q: "refund rule", sort: "important", new: "1", open: "x" });
  assert.deepEqual(r, { stream: "pay", layer: "current", open: "x", kind: "decide", from: "rig:harbor", q: "refund rule", sort: "important", new: "1" });
  assert.deepEqual(needs.parse([], { stream: "pay" }), { stream: "pay", layer: "current", open: "" }, "nothing extra when unset");
  assert.deepEqual(needs.parse([], { kind: "approve", sort: "score", new: "yes", from: "<x>" }), { stream: "all", layer: "current", open: "" }, "only the kinds and orders Studio has");
  assert.equal(needs.href(r), "?stream=pay&kind=decide&from=rig%3Aharbor&q=refund+rule&sort=important&new=1&open=x");
});

test("the sidebar: the views (Saved for later is the Later layer, History is Decided), the workstreams with what waits; one search, on the list", () => withGlobals(async () => {
  const e = el();
  await needs.sidebar(e, { layer: "current", stream: "pay", open: "", kind: "decide", q: "x" }, ctxOf(items()), signal);
  const h = e.innerHTML;
  assert.doesNotMatch(h, /Go to a ref|nd-goref/, "no second search box");
  assert.match(h, /data-key="decided"><a class="or-tree-item" href="\/needs\?stream=pay&amp;layer=decided"/, "a view is its own list: the workstream stays, chips and search don't");
  for (const [key, words] of [["current", "Current"], ["later", "Saved for later"], ["withdrawn", "Declined"], ["fyi", "FYI"], ["decided", "History"], ["replies", "Your replies"]])
    assert.match(h, new RegExp(`data-key="${key}"[^>]*><a class="or-tree-item" href="[^"]*"[^>]*><span class="or-tree-label">${words}<`), words);
  assert.match(h, /data-key="ws:pay"><a class="or-tree-item" href="\/needs\?layer=current&amp;stream=all" aria-current="page"><span class="or-tree-label">Payments<\/span><span class="or-tree-count">2</, "the chosen one clears");
  assert.match(h, /data-key="ws:none"[\s\S]*Not linked/);
  assert.match(h, /1 more workstream, nothing waiting/);
  assert.ok(!h.includes(">Website<"), "a quiet workstream is counted, not listed");
}));

test("Decline says what it does: it tells the asker; the view is Declined; Save for later stays view-only", async () => {
  const { WITHDRAW } = await import("../web/places/needs/index.mjs");
  assert.equal(WITHDRAW.tell("booking-web"), "Decline it. Say why; we'll tell booking-web.");
  assert.equal(WITHDRAW.done("booking-web"), "Declined. booking-web is told you won't answer this.");
  const src = (await import("node:fs")).readFileSync(new URL("../web/places/needs/index.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src.replace(/\/\/.*$/gm, ""), />Withdraw</, "no button says Withdraw");
});

test("too little to filter: two cards show alone, with no views, workstreams, tiles, chips, search, sort or keys; they come back with more or a filter", () => withGlobals(async () => {
  const quiet = { counts: { current: 2, later: 0, withdrawn: 0 } };
  const two = items().slice(0, 2);
  const e = el();
  await needs.main(e, { layer: "current", stream: "all", open: "" }, ctxOf(two, { extra: quiet }), signal);
  let h = e.innerHTML;
  assert.deepEqual(cards(h), ["a", "b"], "the cards are all there");
  for (const never of ["data-tile=", "or-chip-row", "data-q ", "data-sort=", "↑↓ move", "nd-views"]) assert.ok(!h.includes(never), never);
  const side = el();
  await needs.sidebar(side, { layer: "current", stream: "all", open: "" }, ctxOf(two, { extra: quiet }), signal);
  h = side.innerHTML;
  assert.match(h, /data-key="current"[\s\S]*Current[\s\S]*data-key="decided"[\s\S]*History/, "Current and History only");
  for (const never of ["Workstreams", "Saved for later", "Declined", "Go to a ref", "New workstream", "ws:pay"]) assert.ok(!h.includes(never), never);
  // Enough to filter (five waiting), or something saved for later, or a filter chosen: everything is back.
  const five = [...items(), it("d"), it("e")];
  const many = el();
  await needs.main(many, { layer: "current", stream: "all", open: "" }, ctxOf(five, { extra: { counts: { current: 5, later: 0, withdrawn: 0 } } }), signal);
  assert.match(many.innerHTML, /data-q /); assert.match(many.innerHTML, /↑↓ move/);
  const later = el();
  await needs.main(later, { layer: "current", stream: "all", open: "" }, ctxOf(two, { extra: { counts: { current: 2, later: 1, withdrawn: 0 } } }), signal);
  assert.match(later.innerHTML, /data-q /, "something saved for later: the views keep their way there");
  const chosen = el();
  await needs.main(chosen, { layer: "current", stream: "all", open: "", kind: "decide" }, ctxOf(two, { extra: quiet }), signal);
  assert.match(chosen.innerHTML, /data-clear/, "a filter from a link keeps its Clear filters"); assert.match(chosen.innerHTML, /data-q /);
}));

// Every card sat under "Not linked", the only group, on a team with no
// workstreams yet. Alone it groups nothing, so there's no stream row and no sidebar row; it comes back with a named workstream.
test("a fresh team with no workstreams: no lone 'Not linked' group; it returns beside a named one, or while chosen", async () => {
  const none = (id) => ({ id, title: id, layer: "current", open: true, ask: { intent: "decision", questions: [] } });
  assert.deepEqual(facets([none("a"), none("b")], {}, { streams: [] }).stream, [], "only Not linked: no stream row");
  assert.equal(facets([none("a")], { stream: "none" }, { streams: [] }).stream.length, 1, "while chosen it stays, so it can be cleared");
  const named = facets([none("a"), { ...none("b"), workstream: "pay" }], {}, { streams: [{ id: "pay", name: "Payments", count: 1 }] });
  assert.deepEqual(named.stream.map((s) => s.label), ["Payments", "Not linked"], "beside a named one it's there");
});

test("the sidebar's Not linked row, drawn: none on a fresh team; there while chosen, and beside a named workstream", () => withGlobals(async () => {
  const fresh = { workstreams: [], unregistered: [], none: 2 };
  const draw = async (r, extra) => { const e = el(); await needs.sidebar(e, { layer: "current", stream: "all", open: "", ...r }, ctxOf(items(), { extra }), signal); return e.innerHTML; };
  assert.doesNotMatch(await draw({}, fresh), /data-key="ws:none"/, "a fresh team: no Not linked row");
  assert.match(await draw({ stream: "none" }, fresh), /data-key="ws:none"[\s\S]*Not linked/, "while chosen it's there, so it can be cleared");
  assert.match(await draw({}, {}), /data-key="ws:none"[\s\S]*Not linked/, "beside a named workstream it's there");
}));

// From an open card the person can drop down to the agent that sent it, already back at work.
test("an open card links down to the terminal of the agent that sent it; not for another machine's card, nor twice", () => withGlobals(async () => {
  const draw = async (item) => { const e = el(), c = ctxOf([item, it("z")]), needsHref = c.href;
    c.href = (t) => (t.agent ? `/agents?agent=${encodeURIComponent(t.agent)}&tab=${t.tab ?? ""}` : needsHref(t));
    await needs.main(e, { layer: "current", stream: "all", open: item.id }, c, signal); return e.innerHTML; };
  const h = await draw(it("a"));
  assert.match(h, /data-sender-terminal><a class="lnk" href="\/agents\?agent=harbor-lead%40harbor&amp;tab=term">Open harbor-lead(?:'|&#39;)s terminal →<\/a>/, "the sender's terminal, from the open card");
  assert.equal([...h.matchAll(/data-sender-terminal/g)].length, 1, "only the open card carries it");
  assert.doesNotMatch(await draw(it("m", { machine: "m-mini", machineName: "rosa-mini" })), /data-sender-terminal/, "another machine's agent isn't here to open");
  assert.doesNotMatch(await draw(it("p", { from: { kind: "person", name: "Maya", address: "maya@external" } })), /data-sender-terminal/, "a person has no terminal");
  assert.doesNotMatch(await draw(it("t", { inTerminal: true })), /data-sender-terminal/, "an ask raised in the terminal already links it");
}));

// A gone asker's card: no thread from before they left is read or offered (no Ask box, no Ask a follow-up), and no link
// to their terminal. The same card from a present agent reopens its thread and links its terminal.
test("a gone asker's card reads no earlier thread, offers no Ask, and no terminal link", () => withGlobals(async () => {
  const draw = async (item) => {
    const e = el(), c = ctxOf([item]), needsHref = c.href, reads = [];
    c.href = (t) => (t.agent ? `/agents?agent=${encodeURIComponent(t.agent)}&tab=${t.tab ?? ""}` : needsHref(t));
    const list = c.api;
    c.api = async (u, o) => { reads.push(String(u));
      return String(u).includes("/conversation") ? { messages: [{ from: "me", about: { item: item.id }, text: "Is Friday fine?" }, { from: "agent", text: "Yes." }] } : list(u, o); };
    await needs.main(e, { layer: "current", stream: "all", open: item.id }, c, signal);
    await new Promise((r) => setTimeout(r, 20));
    return { h: e.innerHTML, conv: reads.filter((u) => u.includes("/conversation")).length };
  };
  const here = await draw(it("thread-here"));
  assert.match(here.h, /data-sender-terminal/, "a present agent: its terminal");
  assert.ok(here.conv >= 1, "and its earlier thread is read");
  const gone = await draw(it("thread-gone", { senderGone: { note: "harbor-lead was removed from Harbor." } }));
  assert.doesNotMatch(gone.h, /data-sender-terminal/, "no terminal to open");
  assert.equal(gone.conv, 0, "the gone agent's conversation isn't read");
  assert.doesNotMatch(gone.h, /data-tq=|data-tsend=|data-tfollow=|Ask a follow-up/, "no Ask box, no follow-up");
  // A thread already being read when its asker left stops at its next tick, rather than reading on unseen for up to ten minutes.
  const src = fs.readFileSync(new URL("../web/places/needs/index.mjs", import.meta.url), "utf8");
  const poll = src.slice(src.indexOf("const threadPoll = () => {"), src.indexOf("threadTimer?.unref?.();"));
  assert.match(poll, /if \(d\?\.items\?\.find\(\(x\) => keyOf\(x\) === r\.open\)\?\.senderGone\) return;/, "the poll's tick checks senderGone");
  assert.ok(poll.indexOf("senderGone) return;") < poll.indexOf("await threadRead("), "before it reads");
}));

test("a thread restored on opening a card isn't, when its asker left while the conversation was read", () => withGlobals(async () => {
  const open = async (id, leaves) => {
    const e = el(), item = it(id);
    let release; const held = new Promise((r) => { release = r; });
    const c = ctxOf([item]), list = c.api; let reads = 0;
    c.api = async (u, o) => String(u).includes("/conversation") ? (reads++, held) : list(u, o);
    await needs.main(e, { layer: "current", stream: "all", open: item.id }, c, signal);
    await new Promise((r) => setTimeout(r, 5));
    if (leaves) item.senderGone = { note: "harbor-lead was removed from Harbor." };   // a newer read marks the card while the conversation is read
    release({ messages: [{ from: "me", about: { item: item.id }, text: "Is Friday fine?" }, { from: "agent", text: "Yes." }] });
    await new Promise((r) => setTimeout(r, 20));
    return { h: e.innerHTML, reads };
  };
  const stays = await open("thread-stays", false), left = await open("thread-left", true);
  assert.match(stays.h, /Is Friday fine/, "an agent still here: its thread comes back");
  assert.ok(stays.reads >= 2, "and it's read on, as an open thread is");
  assert.doesNotMatch(left.h, /Is Friday fine|Ask a follow-up/, "an agent that left meanwhile: no thread comes back");
  assert.equal(left.reads, 1, "and its conversation isn't read again: the thread isn't opened");
}));

test("a card in two workstreams (the one rule's alsoIn) is under both: the filter keeps it and both chips count it, as Work does", () => {
  const items = [it("a", { workstream: "pay", alsoIn: ["ops"] }), it("b", { workstream: "ops" }), it("c")];
  assert.deepEqual(items.filter((i) => passes(i, { stream: "ops" })).map((i) => i.id), ["a", "b"]);
  assert.deepEqual(items.filter((i) => passes(i, { stream: "pay" })).map((i) => i.id), ["a"]);
  const chips = Object.fromEntries(facets(items, {}, { streams: [{ id: "pay", name: "Payments" }, { id: "ops", name: "Ops" }] }).stream.map((x) => [x.key, x.count]));
  assert.deepEqual([chips.pay, chips.ops, chips.none], [1, 2, 1]);
});

test("an ask whose agent has left (Item.senderGone): the card says so, Decline says nobody is told and the reason is a note for yourself, and no Ask", () => withGlobals(async () => {
  const { WITHDRAW } = await import("../web/places/needs/index.mjs");
  const note = "harbor-lead was removed from Harbor, so it won't see an answer. Finish it or close it, as you see fit.";
  const gone = el(), here = el();
  await needs.main(gone, { layer: "current", stream: "all", open: "a" }, ctxOf([it("a", { senderGone: { note } })]), signal);
  await needs.main(here, { layer: "current", stream: "all", open: "a" }, ctxOf([it("a")]), signal);
  const g = gone.innerHTML, h = here.innerHTML;
  assert.ok(g.includes(`data-sender-gone>${note}<`), "the server's words on the card");
  assert.ok(g.includes(WITHDRAW.gone("harbor-lead")) && g.includes(`data-wd-gone>${WITHDRAW.note}<`), "Decline: nobody is told");
  assert.equal(WITHDRAW.note, "A note for yourself", "true on either server: Core's route wants a reason");
  assert.ok(!g.includes(WITHDRAW.tell("harbor-lead")));
  assert.doesNotMatch(g, />Ask harbor-lead/, "no one to ask");
  // A present agent's card keeps its own words and Ask.
  assert.ok(!h.includes("data-sender-gone") && h.includes(WITHDRAW.tell("harbor-lead")));
  assert.match(h, />Ask harbor-lead/);
  assert.equal(WITHDRAW.gone("harbor-lead"), "Decline it. harbor-lead isn't here now, so it won't be told.");
}));
