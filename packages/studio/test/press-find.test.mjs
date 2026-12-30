// The Press, step 2: finding things. The index per day folder (what rebuilds it), search over headers and post text, grouping and the
// bound, the filters' counts and how they combine, "?" for a count Studio couldn't read, the address round trip, the filtered spine and
// the results' markup, and "Read these days" (its order, its last step's words and its unknown count). Invented cafés and seats only.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { indexPress, findIn, findPress, filtersOf, wordsOf, snippetOf, entriesOf, _resetFindIndex, findStats, PAGE, PAGE_MAX, FRESH_MS, STATS_MAX, SNIPPETS_MAX } from "../server/places/lib/press-find.mjs";
import { _resetPressCache, PRESS_IO, readFile } from "../server/places/lib/press-read.mjs";
import { handle as home } from "../server/places/home.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";
import pressPlace, { parseRoute, routeHref, homeHref, spineTpl, frameTpl, _resetHome, _resetFind } from "../web/places/home/index.mjs";
import { FWORDS, parseFind, carry, finding, cnt, authorQuery, authorLabel, findUrl, findBarTpl, findSpineTpl, resultsTpl, stepperTpl, needsCount, summaryWords, hits } from "../web/places/home/find.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, "fixtures", "press");
const cfgOf = (root) => ({ roots: { work: root } });
const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "press-find-")); dirs.push(d); return d; };
const copy = () => { const root = tmp(); fs.cpSync(FIX, root, { recursive: true }); return root; };
const reset = () => { _resetFindIndex(); findStats.built.length = 0; findStats.read.length = 0; };
test.beforeEach(reset);
test.afterEach(() => { _closeStores(); _resetAgents(); _resetPressCache(); _resetHome(); _resetFind(); });
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const find = (cfg, q, o = {}) => findPress(cfg, filtersOf(new URLSearchParams(q)), { today: "2026-12-03", fresh: 0, ...o });
const slugs = (f) => f.results.flatMap((g) => g.results.map((r) => `${r.kind}:${r.slug ?? ""}`));

// ---- the index ----
test("the index: built once per day folder; a changed file rebuilds its day (and the next, whose journals may nest its posts) and re-reads only that file; within FRESH_MS nothing is looked at", () => {
  const root = copy(), cfg = cfgOf(root), press = path.join(root, "project", "press");
  indexPress(cfg, { fresh: 0 });
  assert.deepEqual([...findStats.built].sort(), ["2026-12-01", "2026-12-02", "2026-12-03"], "every day built the first time");
  assert.equal(findStats.read.length, 13, "every Press file read once");
  reset(); indexPress(cfgOf(root), { fresh: 0 });   // a reset forgets everything: read again
  findStats.built.length = 0; findStats.read.length = 0;
  indexPress(cfg, { fresh: 0 });
  assert.deepEqual([findStats.built, findStats.read], [[], []], "nothing changed: nothing rebuilt, nothing read");
  fs.appendFileSync(path.join(press, "2026-12-03", "posts", "weekend.md"), "Brunch sells out too.\n");
  const idx = indexPress(cfg, { fresh: 0 });
  assert.deepEqual(findStats.built, ["2026-12-03"], "only the changed day");
  assert.deepEqual(findStats.read, ["2026-12-03/posts/weekend.md"], "only the changed file");
  assert.ok(idx.entries.some((e) => e.slug === "weekend" && e.text.includes("brunch sells out")), "its new text is searched");
  // A new file in another day: that day only.
  findStats.built.length = 0; findStats.read.length = 0;
  fs.writeFileSync(path.join(press, "2026-12-02", "posts", "late.md"), "---\nkind: post\ndate: 2026-12-02\nauthor: night-desk@harbor\ntitle: Late tables\n---\nTwo tables at 22:00.\n");
  indexPress(cfg, { fresh: 0 });
  assert.deepEqual([findStats.built, findStats.read], [["2026-12-03", "2026-12-02"], ["2026-12-02/posts/late.md"]], "its day, and the next morning's (it may nest the evening's posts)");
  // A removed file rebuilds its day (nothing to read).
  findStats.built.length = 0; findStats.read.length = 0;
  fs.rmSync(path.join(press, "2026-12-02", "posts", "late.md"));
  assert.ok(!indexPress(cfg, { fresh: 0 }).entries.some((e) => e.slug === "late"));
  assert.deepEqual([findStats.built, findStats.read], [["2026-12-03", "2026-12-02"], []]);
  // Within FRESH_MS of the last look, a search doesn't list or stat anything (typing never stats the folder per key).
  let looks = 0;
  const io = { ...PRESS_IO, readdir: (d) => { looks++; return PRESS_IO.readdir(d); }, stat: (f) => { looks++; return PRESS_IO.stat(f); } };
  indexPress(cfg, { io, now: 1_000_000, fresh: FRESH_MS }); const first = looks;
  assert.ok(first > 0);
  indexPress(cfg, { io, now: 1_000_000 + FRESH_MS - 1, fresh: FRESH_MS });
  assert.equal(looks, first, "within FRESH_MS: no look at the folder");
  indexPress(cfg, { io, now: 1_000_000 + FRESH_MS, fresh: FRESH_MS });
  assert.ok(looks > first, "after it: looked again");
});

test("the index holds headers for pages (never their HTML) and a post's text; the old JSON editions by their header", () => {
  const idx = indexPress(cfgOf(FIX), { fresh: 0 });
  const journal = idx.entries.find((e) => e.kind === "journal" && e.slug === "booking");
  assert.ok(journal.hay.includes("fewer steps, fuller tables") && journal.hay.includes("booking-lead@harbor"));
  assert.ok(!journal.hay.includes("900 bookings") && journal.text === null, "a page's own text isn't in the index");
  assert.ok(!idx.entries.filter((e) => e.kind !== "post").some((e) => /<|font:|margin:|max-width/.test(e.hay)), "no page's HTML or CSS anywhere in it");
  assert.ok(idx.entries.find((e) => e.slug === "calendar").text.includes("retries"), "a post's text is");
  const older = idx.entries.find((e) => e.date === "2026-12-01" && e.kind === "front-page");
  assert.equal(older.source, "older"); assert.equal(older.title, "Booking reached four cafés");
  assert.equal(idx.broken, 1, "the file that can't be read is counted, not indexed");
});

// ---- search ----
test("search matches each header field and a post's text: title, summary, author, workstream (id and name), text; every word must match", () => {
  const cfg = cfgOf(FIX);
  assert.deepEqual(slugs(find(cfg, "q=placeholders")), ["post:pages"], "title");
  assert.deepEqual(slugs(find(cfg, "q=first-time guests")), ["post:checkout"], "summary");
  assert.deepEqual(slugs(find(cfg, "q=refund-desk")), ["post:refunds"], "author");
  assert.ok(slugs(find(cfg, "q=payments")).includes("journal:payments"), "workstream id");
  assert.deepEqual(slugs(find(cfg, "q=sundays")), ["post:suppliers"], "a post's text");
  assert.deepEqual(slugs(find(cfg, "q=900 bookings")), [], "a page's own text isn't searched (its header is)");
  assert.deepEqual(slugs(find(cfg, "q=REFUND window")), ["post:refunds"], "any case; every word");
  assert.deepEqual(slugs(find(cfg, "q=refund nothing-like-this")), [], "every word must match");
  assert.deepEqual(wordsOf('"refund window" FAQ'), ["refund window", "faq"], "words in quotes stay together");
  // A workstream's registered name is searched too.
  const names = new Map([["booking", "Table booking"]]);
  const f = findIn(indexPress(cfg, { names, fresh: 0 }), filtersOf(new URLSearchParams("q=table booking")), { today: "2026-12-03", names });
  assert.ok(slugs(f).includes("journal:booking") && slugs(f).includes("post:calendar"), "the name of the workstream a post belongs to");
});

test("results: grouped by day, newest day first, in the order written within a day; each with its place, author and time; a post found by its text has a snippet", () => {
  const f = find(cfgOf(FIX), "q=harbor");
  assert.deepEqual(f.results.map((g) => g.date), ["2026-12-03", "2026-12-02", "2026-12-01"]);
  const day = f.results[0];
  assert.equal(day.label, "Thu 3 Dec"); assert.equal(day.count, day.results.length);
  const times = day.results.map((r) => Date.parse(r.at ?? "") || Infinity);
  assert.deepEqual(times, [...times].sort((a, b) => a - b), "within a day, oldest first (an unknown time last)");
  const checkout = day.results.find((r) => r.slug === "checkout");
  assert.deepEqual(checkout.place, ["Thu 3 Dec", "Booking journal"]);
  assert.equal(checkout.author, "checkout-lead@harbor"); assert.equal(checkout.link, "/home/2026-12-03/posts/checkout");
  assert.equal(checkout.hay, undefined, "no haystack goes to the page"); assert.equal(checkout.text, undefined);
  assert.deepEqual(day.results.find((r) => r.slug === "suppliers").place, ["Thu 3 Dec", "Other posts"]);
  assert.deepEqual(day.results.find((r) => r.kind === "front-page").place, ["Thu 3 Dec", "Front page"]);
  assert.deepEqual(day.results.find((r) => r.kind === "journal" && r.slug === "payments").place, ["Thu 3 Dec", "Payments journal"]);
  assert.deepEqual(f.results[1].results.find((r) => r.slug === "daily").place, ["Wed 2 Dec", "Other posts"]);
  const s = find(cfgOf(FIX), "q=sundays").results[0].results[0];
  assert.match(s.snippet, /Three suppliers deliver on Sundays/);
  assert.equal(find(cfgOf(FIX), "q=placeholders").results[0].results[0].snippet, undefined, "found in its title: no snippet");
  assert.equal(snippetOf("a ".repeat(100) + "needle " + "b ".repeat(100), ["needle"]).startsWith("…"), true);
});

test("the bound: at most limit results (50 by default), how many more is said, never silently cut", () => {
  const f = find(cfgOf(FIX), "q=harbor&limit=3");
  assert.equal(f.shown, 3); assert.equal(f.more, f.total - 3); assert.ok(f.total > 3);
  assert.equal(f.results.flatMap((g) => g.results).length, 3);
  assert.equal(filtersOf(new URLSearchParams("")).limit, PAGE);
  assert.equal(filtersOf(new URLSearchParams("limit=999999")).limit, PAGE_MAX);
  assert.equal(PAGE, 50);
  const all = find(cfgOf(FIX), "q=harbor");
  assert.equal(all.more, 0); assert.equal(all.shown, all.total);
});

// ---- the filters ----
test("filters combine (all must match); each chip's count keeps the other filters; a registered workstream with nothing shows 0", () => {
  const cfg = cfgOf(FIX), streams = [{ id: "growth", name: "Growth" }];
  const ws = find(cfg, "ws=booking", { streams });
  assert.deepEqual(slugs(ws).sort(), ["journal:booking", "post:calendar", "post:checkout", "post:pages"], "a workstream: its journal and the posts in it");
  assert.deepEqual(ws.counts.kind, { all: 4, "front-page": 0, journal: 1, post: 3 }, "Kind counts under the workstream");
  assert.equal(ws.counts.ws.find((s) => s.id === "growth").count, 0, "known 0, shown as 0");
  assert.equal(ws.counts.ws.find((s) => s.id === "payments").count, 3, "Workstream counts drop their own filter: payments journal, checkout, refunds");
  const both = find(cfg, "ws=booking&kind=post&author=checkout-lead@harbor");
  assert.deepEqual(slugs(both), ["post:checkout"]);
  assert.equal(both.counts.kind.journal, 0, "the journal's author isn't checkout-lead");
  assert.deepEqual(both.counts.authors.map((a) => [a.seat, a.count]).sort(), [["calendar-lead@harbor", 1], ["checkout-lead@harbor", 1], ["pages-lead@harbor", 1]], "Author counts keep kind and workstream");
  // A rig, and several seats (Home sends a pod as its seats).
  assert.equal(find(cfg, "author=@harbor").total, find(cfg, "").total);
  assert.deepEqual(slugs(find(cfg, "author=scout@harbor,refund-desk@harbor")).sort(), ["post:refunds", "post:suppliers"]);
  assert.deepEqual(slugs(find(cfg, "kind=front-page")), ["front-page:", "front-page:", "front-page:"], "each day's front page (the 1 Dec one an older edition)");
  // A post two journals drew on sits under the filtered workstream's journal only.
  const pay = find(cfg, "ws=payments").results[0].results.find((r) => r.slug === "checkout");
  assert.deepEqual(pay.under.map((j) => j.slug), ["payments"]); assert.deepEqual(pay.place, ["Thu 3 Dec", "Payments journal"]);
  // Malformed filters are left out.
  assert.deepEqual(filtersOf(new URLSearchParams("kind=magazine&ws=Bad Name&author=<x>&day=2026-02-30")), { q: "", kind: null, ws: null, author: [], day: null, limit: PAGE, open: [] });
});

test('a count Studio couldn\'t read: a folder that can\'t be listed makes every count partial; Home shows "n+", and "?" for a 0, never 0', () => {
  const io = { ...PRESS_IO, readdir: (d) => { if (d.endsWith(path.join("2026-12-02", "posts"))) { const e = new Error("no"); e.code = "EACCES"; throw e; } return PRESS_IO.readdir(d); } };
  const f = find(cfgOf(FIX), "ws=booking", { io });
  assert.equal(f.counts.partial, true);
  assert.match(f.unknown.whys.join(), /Wed 2 Dec: posts\/ can't be read \(EACCES\)/);
  const wed = f.groups.flatMap((g) => g.days).find((d) => d.date === "2026-12-02");
  assert.deepEqual([wed.count, wed.partial], [0, true], "the day that couldn't be read is listed, its count unknown");
  assert.equal(f.days, 1, "it isn't counted as a day with results");
  assert.equal(cnt(0, true), "?"); assert.equal(cnt(4, true), "4+"); assert.equal(cnt(0, false), 0);
  const h = toHtml(resultsTpl(f, { ws: "booking" }, { hrefFor: homeHref, agents: new Map(), seats: null, when: () => "", allStreams: true }));
  assert.match(h, /Front page <span class="or-chip-count">\?<\/span>/, "a 0 Studio couldn't be sure of is ?");
  assert.match(h, /Journals <span class="or-chip-count">1\+<\/span>/);
  assert.doesNotMatch(h, /or-chip-count">0</, "never a sure 0");
  assert.match(h, /Some of the Press couldn't be read \(Wed 2 Dec: posts\/ can't be read \(EACCES\)\), so counts may be higher\./);
  const sp = toHtml(findSpineTpl(f, { ws: "booking" }, { hrefFor: homeHref, agents: new Map(), open: (k, d) => d, today: "2026-12-03", current: () => false }));
  assert.match(sp, /Booking only · 1\+ journals, 3\+ posts/);
  assert.match(sp, /Wed 2 Dec<\/span><span class="or-tree-count">\?<\/span>/, "its count reads ?, never 0");
  // More days than are searched: said, and counts partial too.
  const b = findIn(indexPress(cfgOf(FIX), { fresh: 0, daysMax: 1 }), filtersOf(new URLSearchParams("")), { today: "2026-12-03" });
  assert.deepEqual(b.unknown.bounded, { days: 1, of: 3 }); assert.equal(b.counts.partial, true);
  assert.match(toHtml(resultsTpl(b, {}, { hrefFor: homeHref, agents: new Map(), seats: null, when: () => "", allStreams: true })), /Search covers the newest 1 days\./);
});

test("the find route: press/find answers from the index, with the workstream registry's names", async () => {
  const d = tmp(), cfg = { roots: { work: FIX }, dataDir: path.join(d, "data"), daemon: "http://fake-find", daemonId: "daemon-test-find" };
  const r = { code: 0, body: null };
  await home({ method: "GET", url: "/press/find?q=sundays", headers: {} }, {}, { path: "/press/find", viewer: { owner: true }, daemon: async () => ({ status: 404 }), json: (_res, code, body) => { r.code = code; r.body = body; return true; }, cfg });
  assert.equal(r.code, 200); assert.equal(r.body.ok, true); assert.equal(r.body.total, 1);
  assert.equal(r.body.results[0].results[0].slug, "suppliers");
});

// ---- the address ----
test("the address: search, filters and reading round-trip on every shape, a link keeps them, and anything malformed is left out", () => {
  const shapes = [
    { q: "refund window" }, { fkind: "journal", ws: "booking" }, { author: "pod:web@studio" }, { author: "@research" }, { author: "web-builder@studio", q: "x" },
    { date: "2026-12-03", ws: "booking" }, { date: "2026-12-03", kind: "journal", slug: "booking", ws: "booking", q: "steps" },
    { date: "2026-12-01", kind: "front-page", read: "2026-11-30" }, { date: "2026-12-02", read: "2026-11-30" },
  ];
  for (const r of shapes) {
    const href = pressPlace.href(r), [p, s = ""] = href.split("?");
    assert.deepEqual(pressPlace.parse(p.split("/").filter(Boolean), Object.fromEntries(new URLSearchParams(s))), r, href);
  }
  assert.equal(routeHref({ q: "refund window", ws: "booking" }), "?q=refund+window&ws=booking");
  assert.equal(homeHref({ date: "2026-12-03", kind: "post", slug: "checkout", fkind: "post" }), "/home/2026-12-03/posts/checkout?kind=post");
  assert.deepEqual(parseFind({ q: " ", kind: "magazine", ws: "Bad", author: "nobody", read: "2026-13-01" }), {});
  assert.deepEqual(parseFind({ author: "pod:web" }), {}, "a pod names its rig");
  assert.equal(finding({ read: "2026-11-30" }), false, "reading alone isn't a filter");
  assert.equal(carry("/home/2026-12-03/posts/checkout", { ws: "booking", q: "x" }), "/home/2026-12-03/posts/checkout?q=x&ws=booking");
  assert.equal(carry("/home/2026-12-03/front-page?r=1", { read: "2026-12-01" }), "/home/2026-12-03/front-page?r=1&read=2026-12-01");
  assert.equal(carry("/needs?ref=ND-0141", { ws: "booking" }), "/needs?ref=ND-0141", "another place's link is left alone");
  assert.equal(carry("/home?ws=payments", { ws: "booking" }), "/home?ws=payments", "a link that says its own filter keeps it");
  assert.equal(parseRoute(["2026-12-03"], { q: "x", broken: "2026-12-03/posts/x.md" })?.q, "x");
  // The server's find address: a pod goes as its seats (from the roster); one nobody can resolve is null (said, never "everyone").
  const seats = [{ id: "web-builder@studio", pod: "web", rig: "studio" }, { id: "web-widgets@studio", pod: "web", rig: "studio" }, { id: "scout@research", pod: "desk", rig: "research" }];
  assert.equal(authorQuery("pod:web@studio", seats), "web-builder@studio,web-widgets@studio");
  assert.equal(authorQuery("pod:web@studio", null), null); assert.equal(authorQuery("pod:none@studio", seats), null);
  assert.equal(authorQuery("@studio", null), "@studio");
  assert.equal(findUrl({ q: "a b", ws: "booking" }, { limit: 100, open: ["2026-11"] }), "/api/places/home/press/find?q=a+b&ws=booking&limit=100&open=2026-11");
  assert.deepEqual([authorLabel("pod:web@studio"), authorLabel("@research"), authorLabel("scout@research")], ["web pod · studio", "research rig", "scout"]);
});

// ---- the page ----
test("the sidebar: the search box and the Kind / Workstream / Author menus in step 1's slot, each item with its count; a chosen filter can be cleared", () => {
  const f = find(cfgOf(FIX), "ws=booking");
  const bar = toHtml(findBarTpl({ ws: "booking" }, f.counts, { hrefFor: homeHref, seats: null }));
  assert.match(bar, /<input type="search" data-pq placeholder="Search the Press"/);
  assert.match(bar, /<summary class="or-chip">Kind<span class="press-caret"/);
  assert.match(bar, /<summary class="or-chip on">Booking<\/summary>/, "the chosen workstream names itself");
  assert.match(bar, /<a class="press-fclear" href="\/home" aria-label="Clear Workstream">×<\/a>/);
  assert.match(bar, /<a href="\/home\?kind=journal&amp;ws=booking">Journals <span class="or-chip-count">1<\/span><\/a>/, "Kind items keep the workstream");
  assert.match(bar, /Anyone <small>a rig, a pod or an agent<\/small>/);
  assert.match(bar, /harbor rig <span class="or-chip-count">4<\/span>/);
  // Before any counts are read (nothing on, no menu opened yet), the menus draw no invented numbers.
  const bare = toHtml(findBarTpl({}, null, { hrefFor: homeHref, seats: null }));
  assert.doesNotMatch(bare, /or-chip-count/);
  // In step 1's spine, the slot holds it.
  const p = { ok: true, today: "2026-12-03", groups: [], has: {}, empty: false };
  assert.match(toHtml(spineTpl(p, {}, {}, new Map(), findBarTpl({}, null, { hrefFor: homeHref, seats: null }))), /<div class="press-find" data-press-find data-pfind-area><label class="or-search press-q">/);
});

test("the filtered spine: the matching days only, by day; a post under its journal, Other posts, the summary line (P-Workstream-Filter, P-Search)", () => {
  const f = find(cfgOf(FIX), "ws=booking");
  const h = toHtml(findSpineTpl(f, { ws: "booking" }, { hrefFor: homeHref, agents: new Map(), open: (k, d) => (k.startsWith("fj:") ? true : d), today: "2026-12-03", current: (p) => p.slug === "checkout" }));
  assert.match(h, /<p class="press-fsum" role="status">Booking only · 1 journal, 3 posts<\/p>/);
  assert.match(h, /<b>Thu 3 Dec<\/b><span class="or-tree-sub"> · today<\/span>/);
  assert.match(h, /href="\/home\/2026-12-03\/journals\/booking\?ws=booking"/, "links keep the filter");
  assert.match(h, /Booking<\/span><span class="or-tree-count">3<\/span>/);
  assert.match(h, /aria-current="page"[^>]*>.*Checkout is two steps now/s);
  assert.doesNotMatch(h, /Payments journal|Front page|Wed 2 Dec/, "only what matches");
  const q = find(cfgOf(FIX), "q=sundays");
  const hv = toHtml(findSpineTpl(q, { q: "sundays" }, { hrefFor: homeHref, agents: new Map(), open: (k, d) => d, today: "2026-12-03", current: () => false }));
  assert.match(hv, /1 match, under their days/);
  assert.match(hv, /Other posts<\/span><span class="or-tree-count">1<\/span>/);
  assert.match(hv, /Flour suppliers compared<span class="or-tree-sub"> · scout<\/span>/);
  assert.equal(summaryWords({ total: 14, counts: { partial: false } }, { q: "x" }), "14 matches, under their days");
  assert.match(toHtml(findSpineTpl({ ...find(cfgOf(FIX), "q=zzz"), groups: [] }, { q: "zzz" }, { hrefFor: homeHref, agents: new Map(), open: () => false, today: "2026-12-03", current: () => false })), /Nothing in the Press matches\./);
});

test("the results (P-Search): the search with Clear, 'N results across N days', the chip rows, rows by day with place › title › summary › author · time, and Show for more", () => {
  const f = find(cfgOf(FIX), "q=harbor&limit=3");
  const h = toHtml(resultsTpl(f, { q: "harbor" }, { hrefFor: homeHref, agents: new Map(), seats: null, when: () => "6:30 AM", allStreams: false }));
  assert.match(h, /<button class="or-act press-qclear" type="button" data-pclear>Clear<\/button>/);
  assert.match(h, new RegExp(`${f.total} results across 3 days`));
  // On a computer the search box is the sidebar's alone: the main area's box is a phone's, and the heading line reads
  // "N results across N days · Clear · Newest first".
  assert.match(h, /<label class="or-search lg press-q v2-phone-only">/);
  assert.match(h, new RegExp(`<span class="press-rcount">${f.total} results across 3 days</span><span class="press-rsep v2-desk-only" aria-hidden="true">·</span><button class="or-act press-rclear v2-desk-only" type="button" data-pclear>Clear</button><span class="press-rsep" aria-hidden="true">·</span><span class="press-order">Newest first</span>`));
  assert.equal((h.match(/<input type="search"/g) ?? []).length, 1);
  assert.doesNotMatch(toHtml(resultsTpl(find(cfgOf(FIX), "ws=booking"), { ws: "booking" }, { hrefFor: homeHref, agents: new Map(), seats: null, when: () => "", allStreams: true })), /press-rclear/, "no words: nothing for Clear to clear");
  assert.match(h, /Newest first/);
  assert.match(h, /<span class="or-chip-row-label">Kind<\/span><a class="or-chip on" href="\/home\?q=harbor" aria-current="true">All /);
  assert.match(h, /<span class="or-chip-row-label">Workstream<\/span>/); assert.match(h, /<span class="or-chip-row-label">Author<\/span>/);
  assert.match(h, /<h3 class="press-rdayh">Thu 3 Dec · today <span class="press-rdayn">\d+<\/span><\/h3>/);
  assert.match(h, /<span class="press-rplace">Thu 3 Dec › [^<]+<\/span><span class="press-rtitle">/);
  assert.match(h, /href="\/home\/2026-12-03\/[^"]*\?q=harbor"/, "a result keeps the search");
  assert.match(h, /harbor-lead · 6:30 AM|[a-z-]+ · 6:30 AM/);
  assert.match(h, new RegExp(`<div class="press-more"><span>${f.more} more results</span><button class="or-act main" type="button" data-pmore>Show →</button></div>`));
  assert.match(toHtml(hits("Refund questions halved", ["refund"])), /<mark class="press-hit">Refund<\/mark> questions halved/);
  const none = toHtml(resultsTpl(find(cfgOf(FIX), "q=zzz"), { q: "zzz" }, { hrefFor: homeHref, agents: new Map(), seats: null, when: () => "", allStreams: true }));
  assert.match(none, /Nothing in the Press matches\. <a class="or-act main" href="\/home">Clear<\/a>/);
  assert.doesNotMatch(none, /0 results/);
  for (const w of ["Edition", "Briefing", "digest", "Headlines", "read"]) assert.ok(!h.includes(` ${w} `), w);
});

// ---- "Read these days" ----
const dates = [{ date: "2026-11-27", label: "Fri 27 Nov" }, { date: "2026-11-30", label: "Mon 30 Nov" }, { date: "2026-12-01", label: "Tue 1 Dec" }, { date: "2026-12-03", label: "Thu 3 Dec" }, { date: "2026-12-02", label: "Wed 2 Dec" }];
test("Read these days: day chips oldest first from the chosen day through today, the day being read, Stop and Next day →, ending on Now · Needs you, <N> waiting", () => {
  const h = toHtml(stepperTpl({ dates, cur: "2026-12-01", read: "2026-11-30", needs: 14, hrefFor: homeHref, stopHref: "/home/2026-12-01/front-page" }));
  assert.match(h, /<span class="press-stepsk">Read these days<\/span>/);
  const order = [...h.matchAll(/<li class="press-step[^"]*"><a href="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(order, ["/home/2026-11-30?read=2026-11-30", "/home/2026-12-01?read=2026-11-30", "/home/2026-12-02?read=2026-11-30", "/home/2026-12-03?read=2026-11-30", "/needs"], "oldest first, from the chosen day, then Now");
  assert.doesNotMatch(h, /27 Nov/, "days before the chosen one aren't in it");
  assert.match(h, /<a href="\/home\/2026-12-01\?read=2026-11-30" aria-current="step">Tue 1 Dec<\/a>/);
  assert.match(h, /<li class="press-step done"><a href="\/home\/2026-11-30\?read=2026-11-30">/, "the day before is behind (by position only; nothing is remembered)");
  assert.match(h, /<a href="\/needs">Now · Needs you, 14 waiting<\/a>/);
  assert.match(h, /<a class="or-act" href="\/home\/2026-12-01\/front-page">Stop<\/a>/);
  assert.match(h, /<a class="or-btn primary small press-next" href="\/home\/2026-12-02\?read=2026-11-30">Next day →<\/a>/);
  // The last day: no Next day; Now is the step that leads.
  const last = toHtml(stepperTpl({ dates, cur: "2026-12-03", read: "2026-11-30", needs: 14, hrefFor: homeHref, stopHref: "/home/2026-12-03/front-page" }));
  assert.doesNotMatch(last, /Next day/);
  assert.match(last, /<li class="press-step press-now here"><a href="\/needs">Now · Needs you, 14 waiting<\/a>/);
  assert.equal(FWORDS.needsYou(14), "Needs you, 14 waiting");
});

test("Read these days: N is Needs you's own served count (the badge's read); unknown says no number, never 0", () => {
  assert.equal(needsCount({ count: 14 }), 14);
  assert.equal(needsCount({ count: 0 }), 0, "a known 0 is a 0");
  assert.equal(needsCount({ count: 3, partial: true }), "3+");
  assert.equal(needsCount({ count: 0, partial: true }), null, "a 0 Needs you couldn't be sure of is unknown");
  assert.equal(needsCount({ count: null }), null); assert.equal(needsCount(null), null);
  const h = toHtml(stepperTpl({ dates, cur: "2026-12-03", read: "2026-12-01", needs: null, hrefFor: homeHref, stopHref: "/home" }));
  assert.match(h, /<a href="\/needs">Now · Needs you<\/a>/);
  assert.doesNotMatch(h, /0 waiting|null|undefined/);
  // The same read the badge uses.
  const src = fs.readFileSync(new URL("../web/places/home/index.mjs", import.meta.url), "utf8");
  assert.match(src, /read\(ctx, "\/api\/places\/needs\/badge"\)\.then\(\(b\) => \{[^}]*needs = needsCount\(b\)/);
  // Each day folder has "Read from here", starting the stepper on that day.
  const p = { ok: true, today: "2026-12-03", groups: [{ key: "today", label: "Today", days: [{ date: "2026-12-03", label: "Thu 3 Dec", day: null }] }, { key: "week", label: "This week", days: [{ date: "2026-12-01", label: "Tue 1 Dec", day: null }] }], has: {}, empty: false };
  assert.match(toHtml(spineTpl(p, {}, {}, new Map())), /<a class="press-readfrom" href="\/home\/2026-12-01\?read=2026-12-01" data-pfind-area>Read from here<\/a>/);
});

test("a file read failure makes its day's zero and the filter counts unknown", () => {
  const io = { ...PRESS_IO, readFile: (file) => {
    if (file.endsWith(path.join("posts", "checkout.md"))) throw Object.assign(new Error("unreadable"), { code: "EACCES" });
    return PRESS_IO.readFile(file);
  } };
  const f = find(cfgOf(FIX), "q=first-time guests", { io });
  assert.equal(f.total, 0);
  assert.equal(f.counts.partial, true);
  assert.match(f.unknown.whys.join(), /checkout\.md.*EACCES/);
  const day = f.groups.flatMap(g => g.days).find(d => d.date === "2026-12-03");
  assert.deepEqual([day.count, day.partial], [0, true]);
});

test("an unreadable file is retried after recovery without a content change; other files stay cached", () => {
  let down = true;
  const io = { ...PRESS_IO, readFile: (file) => {
    if (down && file.endsWith(path.join("posts", "checkout.md"))) throw Object.assign(new Error("unreadable"), { code: "EACCES" });
    return PRESS_IO.readFile(file);
  } };
  const cfg = cfgOf(FIX);
  assert.equal(find(cfg, "q=first-time guests", { io }).total, 0);
  down = false; findStats.read.length = 0; findStats.built.length = 0;
  const f = find(cfg, "q=first-time guests", { io });
  assert.deepEqual(slugs(f), ["post:checkout"]);
  assert.equal(f.counts.partial, false);
  assert.deepEqual(findStats.read, ["2026-12-03/posts/checkout.md"]);
  assert.deepEqual(findStats.built, ["2026-12-03"]);
});

test("the piece reader also retries a failed read instead of caching it", () => {
  let down = true;
  const io = { ...PRESS_IO, readFile: file => {
    if (down) throw Object.assign(new Error("unreadable"), { code: "EACCES" });
    return PRESS_IO.readFile(file);
  } };
  const dir = path.join(FIX, "project", "press"), rel = "2026-12-03/posts/checkout.md";
  assert.equal(readFile(dir, rel, io).ok, false);
  down = false;
  assert.equal(readFile(dir, rel, io).ok, true);
});

test("a permission change invalidates a previously readable file without a content change", () => {
  let down = false;
  const io = { ...PRESS_IO, stat: file => {
    const st = PRESS_IO.stat(file);
    return down && file.endsWith("checkout.md") ? Object.assign(Object.create(st), { mode: st.mode & ~0o777 }) : st;
  }, readFile: file => {
    if (down && file.endsWith("checkout.md")) throw Object.assign(new Error("unreadable"), { code: "EACCES" });
    return PRESS_IO.readFile(file);
  } };
  const cfg = cfgOf(FIX);
  assert.equal(find(cfg, "q=first-time guests", { io }).total, 1);
  down = true;
  const unavailable = find(cfg, "q=first-time guests", { io });
  assert.deepEqual([unavailable.total, unavailable.counts.partial], [0, true]);
  down = false;
  assert.equal(find(cfg, "q=first-time guests", { io }).total, 1);
});

test("a framed page receives the active search, filters and reading in its own URL", () => {
  const h = toHtml(frameTpl({ frame: "/api/places/home/press/frame/2026-12-03/journals/booking?r=1", piece: { title: "Booking" } }, { q: "checkout", fkind: "post", ws: "booking", author: "writer@harbor", read: "2026-12-01" }));
  const src = /src="([^"]+)"/.exec(h)[1].replace(/&amp;/g, "&");
  const q = new URL(src, "http://studio.test").searchParams;
  assert.deepEqual(Object.fromEntries(q), { r: "1", q: "checkout", kind: "post", ws: "booking", author: "writer@harbor", read: "2026-12-01" });
});

test("legacy read failures also make counts unknown and retry without rereading other days", { skip: process.getuid?.() === 0 }, () => {
  const root = copy(), cfg = cfgOf(root), file = path.join(root, "project", "briefings", "2026-12-01-r1.json");
  fs.chmodSync(file, 0);
  try {
    const missing = find(cfg, "q=reached four");
    assert.deepEqual([missing.total, missing.counts.partial], [0, true]);
    assert.match(missing.unknown.whys.join(), /2026-12-01-r1\.json.*EACCES/);
  } finally { fs.chmodSync(file, 0o644); }
  findStats.built.length = 0;
  const recovered = find(cfg, "q=reached four");
  assert.deepEqual([recovered.total, recovered.counts.partial], [1, false]);
  assert.deepEqual(findStats.built, ["2026-12-01"]);
});

test("legacy folder recovery clears its previous unreadable result even when the empty folder's files do not change", { skip: process.getuid?.() === 0 }, () => {
  const root = copy(), cfg = cfgOf(root), folder = path.join(root, "project", "briefings", "teams");
  fs.mkdirSync(path.join(folder, "empty-team"), { recursive: true });
  fs.chmodSync(folder, 0);
  try { assert.equal(find(cfg, "q=reached four").counts.partial, true); }
  finally { fs.chmodSync(folder, 0o755); }
  const recovered = find(cfg, "q=reached four");
  assert.equal(recovered.counts.partial, false);
  assert.equal(recovered.unknown.broken, 1, "only the fixture's original invalid Press post remains");
});

test("entriesOf: a post belongs to its own workstream and to each journal's that drew on it; journals carry their name", () => {
  const piece = (kind, slug, extra = {}) => ({ kind, date: "2026-12-03", slug, rev: 1, title: slug, author: "a@b", at: null, link: `/home/2026-12-03/${kind}s/${slug}`, drewOn: [], ...extra });
  const j = piece("journal", "ops", { name: "Operations journal", drewOn: ["one"] });
  const day = { date: "2026-12-03", front: null, journals: [{ piece: j, posts: [{ piece: piece("post", "one", { workstream: "support" }), alsoIn: [] }] }], other: [piece("post", "two")], broken: [] };
  const es = entriesOf(day, new Map([["ops", "Operations"]]));
  assert.deepEqual(es.map((e) => [e.kind, e.slug, e.ws]), [["journal", "ops", ["ops"]], ["post", "one", ["support", "ops"]], ["post", "two", []]]);
  assert.equal(es[0].name, "Operations journal"); assert.ok(es[1].hay.includes("operations"), "the workstream's name is searched");
});

test("search's own index never opens a FIFO either: it's a file that can't be read, and the rest is found", async () => {
  const { execFileSync } = await import("node:child_process");
  const root = copy();
  execFileSync("mkfifo", [path.join(root, "project", "press", "2026-12-03", "posts", "hang.md")]);
  const t0 = Date.now(), r = find(cfgOf(root), "q=booking");
  assert.ok(Date.now() - t0 < 3000);
  assert.equal(r.total, 6, "the rest is still found");
});

// ---- the index's memory is bounded ----
const post = (date, slug, body) => `---\nkind: post\ndate: ${date}\nauthor: desk-lead@harbor\ntitle: ${slug} notes\n---\n${body}\n`;
function twoDays() {
  const root = tmp(), press = path.join(root, "project", "press");
  for (const [d, word] of [["2026-12-03", "pancakes"], ["2026-12-02", "waffles"]]) {
    fs.mkdirSync(path.join(press, d, "posts"), { recursive: true });
    fs.writeFileSync(path.join(press, d, "posts", "food.md"), post(d, "food", `Breakfast had ${word} all morning.`));
  }
  return root;
}

test("post text is kept newest day first up to the byte cap; older days are searched by their headers, with counts unknown and the reason said", () => {
  const cfg = cfgOf(twoDays()), room = "breakfast had pancakes all morning.".length;
  const capped = find(cfg, "q=waffles", { textMax: room });
  assert.equal(capped.total, 0, "an older day's text isn't kept, so a word only there isn't found");
  assert.equal(capped.counts.partial, true);
  const day = capped.groups.flatMap((g) => g.days).find((x) => x.date === "2026-12-02");
  assert.equal(day?.partial, true, "that day is listed with its count unknown, never hidden as no match");
  assert.match(capped.unknown.whys[0], /Wed 2 Dec: searched by title, summary, author and workstream only/);
  assert.equal(find(cfg, "q=pancakes", { textMax: room }).total, 1, "the newest day's text is kept");
  assert.equal(find(cfg, "q=food", { textMax: room }).total, 2, "headers are searched on every day");
  assert.equal(find(cfg, "", { textMax: room }).counts.partial, false, "no words: nothing missed, nothing said");
  // Room again (the cap raised, or newer days gone): the dropped day is read once more and its text is searched.
  findStats.read.length = 0;
  assert.equal(find(cfg, "q=waffles").total, 1);
  assert.deepEqual(findStats.read, ["2026-12-02/posts/food.md"], "only the day whose text was dropped is read again");
});

test("the test counters stay bounded: a file that stays unreadable on every search doesn't grow them forever", { skip: process.getuid?.() === 0 }, () => {
  const root = twoDays(), f = path.join(root, "project", "press", "2026-12-03", "posts", "food.md");
  fs.chmodSync(f, 0o000);
  try { for (let i = 0; i < STATS_MAX + 50; i++) find(cfgOf(root), "q=x"); } finally { fs.chmodSync(f, 0o644); }
  assert.ok(findStats.read.length <= STATS_MAX, `${findStats.read.length}`);
});

// ---- more search items ----
/** A Press folder with one day of n posts, each found by the word "lantern" in its text only. */
function manyPosts(n, date = "2026-12-03") {
  const root = tmp(), dir = path.join(root, "project", "press", date, "posts");
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < n; i++) fs.writeFileSync(path.join(dir, `p${String(i).padStart(3, "0")}.md`),
    `---\nkind: post\ndate: ${date}\nauthor: scout@harbor\ntitle: Note ${i}\nat: ${date}T0${i % 10}:${String(i % 60).padStart(2, "0")}:00Z\n---\nThe Lantern list for note ${i}.\n`);
  return root;
}

test("snippets are read for this answer only, never into the reader's cache, and at most SNIPPETS_MAX per answer", () => {
  const root = copy(), cfg = cfgOf(root), dir = path.join(root, "project", "press");
  let reads = 0;
  const io = { ...PRESS_IO, readFile: (f) => { if (f.endsWith("suppliers.md")) reads++; return PRESS_IO.readFile(f); } };
  find(cfg, "q=sundays", { io });
  reads = 0;
  assert.match(find(cfg, "q=sundays", { io }).results[0].results[0].snippet, /Sundays/);
  assert.equal(reads, 1, "read again for the snippet: it never entered a cache (the index itself keeps its own lowercased text)");
  // readFile: cache: false reads with the same rules each time; the default keeps its result.
  _resetPressCache(); reads = 0;
  readFile(dir, "2026-12-03/posts/suppliers.md", io, { cache: false }); readFile(dir, "2026-12-03/posts/suppliers.md", io, { cache: false });
  assert.equal(reads, 2);
  readFile(dir, "2026-12-03/posts/suppliers.md", io); readFile(dir, "2026-12-03/posts/suppliers.md", io);
  assert.equal(reads, 3, "cached: read once");
  // A page of 1000 text matches reads at most SNIPPETS_MAX texts.
  const many = cfgOf(manyPosts(SNIPPETS_MAX + 7));
  let texts = 0;
  const io2 = { ...PRESS_IO, readFile: (f) => { texts++; return PRESS_IO.readFile(f); } };
  find(many, "q=lantern", { io: io2 });
  texts = 0;
  const f = find(many, `q=lantern&limit=${PAGE_MAX}`, { io: io2 });
  assert.equal(f.total, SNIPPETS_MAX + 7);
  assert.equal(f.results.flatMap((g) => g.results).filter((r) => r.snippet).length, SNIPPETS_MAX);
  assert.equal(texts, SNIPPETS_MAX);
});

test("the spine's pieces are bounded like the results: at most limit across its days, and a day cut short says how many more", () => {
  const cfg = cfgOf(manyPosts(12));
  const f = find(cfg, "q=lantern&limit=5");
  const today = f.groups.find((g) => g.key === "today").days[0];
  assert.equal(today.count, 12); assert.equal(today.pieces.length, 5); assert.equal(today.more, 7);
  const h = toHtml(findSpineTpl(f, { q: "lantern" }, { hrefFor: homeHref, agents: new Map(), open: (k, d) => d, today: "2026-12-03", current: () => false }));
  assert.match(h, /<a class="or-tree-item" href="\/home\/2026-12-03\?q=lantern"><span class="or-tree-label"><span class="or-tree-sub">7 more results →<\/span><\/span><\/a>/);
  const whole = find(cfg, "q=lantern");
  assert.equal(whole.groups[0].days[0].pieces.length, 12); assert.equal(whole.groups[0].days[0].more, undefined);
});

test("words and haystacks compare in NFC: a query typed decomposed finds the composed title, and the other way round", () => {
  const root = tmp(), dir = path.join(root, "project", "press", "2026-12-03", "posts");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "cafe.md"), "---\nkind: post\ndate: 2026-12-03\nauthor: scout@harbor\ntitle: Caf\u00e9 hours\n---\nOpen late at the cr\u0065\u0300che.\n");
  const cfg = cfgOf(root);
  assert.equal(find(cfg, `q=${encodeURIComponent("cafe\u0301")}`).total, 1, "e + combining acute finds é");
  assert.equal(find(cfg, `q=${encodeURIComponent("cr\u00e8che")}`).total, 1, "è finds e + combining grave in the text");
  assert.deepEqual(wordsOf("CAFE\u0301"), ["caf\u00e9"]);
});

test("a snippet is cut where the match is, even after a character whose lowercase is longer (İ)", () => {
  const sn = snippetOf(`${"İ".repeat(20)} then the refund policy changed for good`, ["refund"], 12);
  assert.match(sn, /refund policy/);
  assert.equal(snippetOf("İstanbul İzmir: refund window", ["refund"]), "İstanbul İzmir: refund window");
});

test("the search words are capped at 200 characters (the address's own cap), and a legacy folder that can't be listed is named", () => {
  assert.equal(filtersOf(new URLSearchParams({ q: "a".repeat(250) })).q.length, 200);
  assert.equal(filtersOf(new URLSearchParams({ q: `  ${"b ".repeat(150)}` })).q.length, 200);
  // The briefings folder itself fails to list for the day's editions: its reason names it, never ": it can't be read".
  const root = copy(), briefings = path.join(root, "project", "briefings");
  let n = 0;
  const io = { ...PRESS_IO, readdir: (d) => { if (d === briefings && ++n > 1) throw Object.assign(new Error("denied"), { code: "EACCES" }); return PRESS_IO.readdir(d); } };
  const f = find(cfgOf(root), "q=reached", { io });
  assert.ok(f.unknown.whys.some((w) => /briefings\/: it can't be read \(EACCES\)/.test(w)), f.unknown.whys.join(" | "));
  assert.ok(!f.unknown.whys.some((w) => /(?:^|; ): it can't be read/.test(w)));
});

test("an evening post the next morning's journal drew on: listed once, on its own day, and in that journal's workstream for the filter", () => {
  reset(); _resetPressCache();
  const root = tmp(), dir = path.join(root, "project", "press"), Y = "2026-12-16", D = "2026-12-17";
  fs.mkdirSync(path.join(dir, Y, "posts"), { recursive: true }); fs.mkdirSync(path.join(dir, D, "journals"), { recursive: true });
  fs.writeFileSync(path.join(dir, Y, "posts", "rig-ops.md"), "---\nkind: post\ndate: 2026-12-16\nauthor: advisor-press@kernel\ntitle: Ops moved the shop site\nat: 2026-12-17T06:00:00Z\n---\nMoved.\n");
  fs.writeFileSync(path.join(dir, D, "journals", "shop-ops.html"), `<!doctype html><script type="application/openrig-press+json">${JSON.stringify({ kind: "journal", date: D, author: "ops-lead@ops", title: "Shop ops", workstream: "shop-ops", drewOn: [`${Y}/rig-ops`] })}</script><p>Words.</p>`);
  const posts = indexPress(cfgOf(root), { fresh: 0 }).entries.filter((e) => e.slug === "rig-ops");
  assert.deepEqual(posts.map((e) => [e.date, e.ws, e.journals.map((j) => j.slug)]), [[Y, ["shop-ops"], ["shop-ops"]]], "once, on its own day, tied to the morning's journal");
  assert.ok(JSON.stringify(findPress(cfgOf(root), filtersOf(new URLSearchParams("ws=shop-ops&kind=post")))).includes("rig-ops"), "the workstream filter finds it");
});

// ---- a workstream's journals (web/places/home/streams.mjs reads the search's results) ----
test("a workstream's journals: nine in an older month are all found, though the spine folds that month with no pieces", async () => {
  const { foundPieces } = await import("../web/places/home/streams.mjs");
  const root = copy(), press = path.join(root, "project", "press");
  for (let d = 1; d <= 9; d++) {
    const date = `2026-10-0${d}`, dir = path.join(press, date, "journals"); fs.mkdirSync(dir, { recursive: true });
    const head = { kind: "journal", date, author: "booking-lead@harbor", title: `Booking, ${date}`, summary: "A quiet day.", workstream: "booking", drewOn: [], at: `${date}T06:10:00-08:00` };
    fs.writeFileSync(path.join(dir, "booking.html"), `<!doctype html><html><head><script type="application/openrig-press+json">${JSON.stringify(head)}</script></head><body><h1>${head.title}</h1></body></html>`);
  }
  const f = find(cfgOf(root), "ws=booking&kind=journal&limit=30");
  const october = f.groups.find((g) => g.key === "2026-10");
  assert.ok(october?.folded, "the spine folds October");
  assert.equal(october.days.flatMap((d) => d.pieces ?? []).length, 0, "and carries none of its pieces: the old read found nothing there");
  const got = foundPieces(f);
  assert.equal(got.length, f.total, "every journal the search counted is read");
  assert.equal(got.filter((x) => x.date.startsWith("2026-10")).length, 9);
  assert.equal(got[0].date, "2026-12-03", "newest first: the workstream's newest journal leads");
  assert.equal(foundPieces({ ok: false }), null, "a failed search is unknown, never empty");
});
