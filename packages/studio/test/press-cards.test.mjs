// Page | Cards: a front page laid out as cards from its story marks, drawn in the same sandboxed frame as the page
// (press-read.mjs cardsHtml, home.mjs frame ?view=cards), and Home's switch. Invented cafés, seats and days only; no real daemon.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cardsHtml, outerEnd, clockAt, frameHtml, FRAME_HEADERS, CWORDS, _resetPressCache } from "../server/places/lib/press-read.mjs";
import { MEDIA_TYPE } from "../server/places/lib/press.mjs";
import { handle as home } from "../server/places/home.mjs";
import { parseRoute, routeHref, homeHref, barTpl, frameTpl, viewsTpl, marksNoteTpl, hasCards, showsCards, PWORDS } from "../web/places/home/index.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, "fixtures", "press");
const FRONT = path.join(FIX, "project", "press", "2026-12-03", "front-page.r2.html");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "press-cards-"));
const ZONE = "America/Los_Angeles";
const cfgOf = (root = FIX) => ({ roots: { work: root }, dataDir: path.join(tmp(), "data"), daemon: "http://fake-cards", daemonId: "daemon-cards-01", owner: { timeZone: ZONE } });
async function get(cfg, p, { host = "studio.test" } = {}) {
  const r = { code: 0, body: null, headers: null, raw: null };
  const res = { writeHead: (code, h) => { r.code = code; r.headers = h; }, end: (b) => { r.raw = String(b ?? ""); } };
  const u = new URL(`http://x/api/places/home/${p}`);
  await home({ method: "GET", url: u.pathname.replace("/api/places/home", "") + u.search, headers: { host } }, res, { path: u.pathname.replace("/api/places/home", ""), viewer: { owner: true, name: "Rosa", entityId: "rosa" },
    daemon: async () => ({ status: 404, body: null }), json: (_res, code, body) => { r.code = code; r.body = body; return true; }, readBody: async () => "{}", cfg });
  return r;
}
const page = (body, h = {}) => `<!doctype html><html><head><script type="${MEDIA_TYPE}">${JSON.stringify({ kind: "front-page", date: "2026-12-03", author: "harbor-lead@harbor", title: "A day", ...h })}</script></head><body>${body}</body></html>`;
/** A Press folder copied from the fixture, with the 3 Dec front page replaced (as a correction, .r3). */
function withFront(html) {
  const root = tmp(); fs.cpSync(FIX, root, { recursive: true });
  fs.writeFileSync(path.join(root, "project", "press", "2026-12-03", "front-page.r3.html"), html);
  _resetPressCache();
  return root;
}
const J = new Map([["booking", { name: "Booking journal", at: "2026-12-03T06:10:00-08:00", link: "/home/2026-12-03/journals/booking" }]]);

// ---- the cards document ----
test("the sample's cards: the header line, the band, At risk, the lead first and full width, the other stories, In brief, the quiet line", async () => {
  const r = await get(cfgOf(), "press/frame/2026-12-03/front-page?view=cards&tz=America%2FLos_Angeles");
  assert.equal(r.code, 200);
  assert.deepEqual(r.headers, FRAME_HEADERS, "served exactly as a page is: the same sandbox headers");
  const h = r.raw, at = (s) => { const i = h.indexOf(s); assert.ok(i >= 0, s); return i; };
  assert.match(h, /<header class="orp-head"><h1>Thursday 3 December<\/h1><p>3 stories and 2 briefs, pulled from harbor-lead's front page<\/p><\/header>/);
  // Order: band, At risk, the lead, the next two stories, In brief, quiet.
  const order = [at("data-band"), at("data-at-risk"), at('<div class="orp-card orp-lead"><article data-story data-lead'), at('data-title="Online orders'), at('data-title="Refund questions'),
    at("<h2>In brief</h2>"), at('<div class="orp-card orp-quiet"><p data-quiet')];
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  // Each card is the article's own HTML: its chart, its Needs you link (rewritten by frameHtml), its off-site link (a new tab).
  assert.match(h, /aria-label="Bookings per day, launch week"/);
  assert.match(h, /<a href="\/needs\?ref=ND-0141&amp;back=%2Fhome%2F2026-12-03%2Ffront-page" target="_top">→<\/a>/);
  assert.match(h, /<a href="https:\/\/preview\.example\.com\/booking" target="_blank" rel="noopener noreferrer">/);
  // Footers: "<Workstream> journal · <time>" in the zone asked for, and Read the story → that day's journal (a Studio place: it moves the page).
  assert.match(h, /<\/article><footer class="orp-foot"><span>Booking journal · 6:10 AM<\/span><a href="\/home\/2026-12-03\/journals\/booking" target="_top">Read the story →<\/a><\/footer><\/div>/);
  assert.match(h, /<\/article><footer class="orp-foot"><span>Payments journal · 5:58 AM<\/span><a href="\/home\/2026-12-03\/journals\/payments" target="_top">Read the story →<\/a><\/footer><\/div>/);
  // The support story names a workstream with no journal that day: no footer at all.
  assert.match(h, /Nobody has had to wait more than four minutes\.<\/p>\s*<\/article><\/div>/);
  assert.equal((h.match(/class="orp-foot"/g) ?? []).length, 2);
  // The briefs, each the item's own HTML, under In brief.
  assert.match(h, /<section class="orp-card orp-briefs"><h2>In brief<\/h2><div class="orp-brief"><p data-brief data-workstream="payments"><b>Payments<\/b> Test orders came in from all twelve cafés\.<\/p><\/div><div class="orp-brief"><p data-brief data-workstream="support">/);
  // The page's own look rides along; Studio adds one style block; the header block and the page's script outside the stories don't.
  assert.match(h, /--accent:#e9824f/);
  assert.equal((h.match(/<style>/g) ?? []).length, 2);
  assert.doesNotMatch(h, /openrig-press\+json|alert\(1\)/);
  // The page sets a background, so the scheme is the page's ("light dark"), first in the document (frameHtml keeps it).
  assert.match(h, /^<!doctype html><base target="_blank"><html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="light dark">/);
});

test("the footer's time: the browser's zone when the frame says one, else the owner's; a journal written on another day says its day", async () => {
  const utc = await get({ ...cfgOf(), owner: { timeZone: "UTC" } }, "press/frame/2026-12-03/front-page?view=cards");
  assert.match(utc.raw, /Booking journal · 2:10 PM/);
  const asked = await get({ ...cfgOf(), owner: { timeZone: "UTC" } }, "press/frame/2026-12-03/front-page?view=cards&tz=America%2FLos_Angeles");
  assert.match(asked.raw, /Booking journal · 6:10 AM/);
  const bad = await get(cfgOf(), "press/frame/2026-12-03/front-page?view=cards&tz=Not%2FA_Zone");
  assert.match(bad.raw, /Booking journal · 6:10 AM/, "an unknown zone is ignored: the owner's");
  assert.equal(clockAt("2026-12-03T07:40:00Z", "2026-12-03", ZONE), "2 Dec, 11:40 PM", "Studio's clock, as Made by");
  assert.equal(clockAt("2026-12-03T14:10:00Z", "2026-12-03", ZONE), "6:10 AM");
  assert.equal(clockAt(null, "2026-12-03", ZONE), "");
});

test("?view=cards on a page with no stories is a 404 (Home shows no switch there); a journal has no Cards; Page is untouched", async () => {
  const cfg = cfgOf();
  const none = await get(cfg, "press/frame/2026-12-03/front-page?r=1&view=cards");   // the first version marks nothing
  assert.equal(none.code, 404); assert.deepEqual(none.headers, FRAME_HEADERS);
  assert.equal((await get(cfg, "press/frame/2026-12-03/journals/booking?view=cards")).code, 404);
  assert.equal((await get(cfg, "press/frame/2026-12-03/posts/checkout?view=cards")).code, 404);
  const pg = await get(cfg, "press/frame/2026-12-03/front-page?view=page");
  assert.equal(pg.code, 200); assert.match(pg.raw, /<script>alert\(1\)/, "any other view is the page as written");
  // Only checked bytes: a broken newest version has no Cards either.
  const root = withFront("<article data-story data-title=x data-summary=y>no header</article>");
  assert.equal((await get(cfgOf(root), "press/frame/2026-12-03/front-page?r=3&view=cards")).code, 404);
});

test("bad or missing marks: only the stories the checker accepts become cards; with none, no Cards", () => {
  const html = page(`<section data-story data-title="Not an article" data-summary="x">a</section>
    <article data-story data-summary="no title">b</article>
    <article data-story data-title="Good one" data-summary="Fine." data-workstream="booking">c</article>
    <article data-story data-title="Bad ws" data-summary="x" data-workstream="Not An Id">d</article>
    <li data-brief data-workstream="BAD">bad brief</li><li data-brief>good brief</li>`);
  const h = cardsHtml(html, { date: "2026-12-03", author: "harbor-lead@harbor", journals: J, tz: ZONE });
  assert.match(h, /<p>1 story and 1 brief, pulled from harbor-lead's front page<\/p>/);
  assert.equal((h.match(/class="orp-card"/g) ?? []).length, 1);
  assert.match(h, /<div class="orp-card"><article data-story data-title="Good one"[^>]*>c<\/article><footer class="orp-foot"><span>Booking journal · 6:10 AM<\/span>/);
  assert.doesNotMatch(h, />a<\/section>|>b<\/article>|>d<\/article>|bad brief/);
  assert.match(h, /<div class="orp-brief"><li data-brief>good brief<\/li><\/div>/);
  // No lead marked: no full-width card (the grid alone); no band, At risk or quiet line: none drawn.
  assert.doesNotMatch(h, /class="[^"]*(?:orp-lead|orp-top|orp-quiet)/);
  for (const x of [page("<p>no marks</p>"), page(`<article data-story>untitled</article>`), "", null, "<article data-story data-title=x"])
    assert.equal(cardsHtml(/** @type {any} */ (x), { date: "2026-12-03", author: "a@b" }), null, String(x));
});

test("the header line names the kernel's members by their names, as the roster does; anyone else by the seat", () => {
  const html = page(`<article data-story data-title="T" data-summary="S">x</article>`);
  assert.match(cardsHtml(html, { date: "2026-12-03", author: "operator-agent@kernel" }), /<p>1 story, pulled from Operator's front page<\/p>/);
  assert.match(cardsHtml(html, { date: "2026-12-03", author: "advisor-lead@kernel" }), /pulled from Advisor's front page/);
  assert.match(cardsHtml(html, { date: "2026-12-03", author: "operator-agent@harbor" }), /pulled from operator-agent's front page/, "only the kernel's own");
});

test("a story inside a story (or a brief inside one) is shown in that card, not again; a second lead stays a plain card", () => {
  const html = page(`<article data-story data-lead data-title="Outer" data-summary="o"><p>outer</p>
      <article data-story data-title="Inner" data-summary="i"><p>inner</p></article><p data-brief>brief in a story</p><p>after</p></article>
    <article data-story data-lead data-title="Second lead" data-summary="s">two</article><p data-brief>own brief</p>`);
  const h = cardsHtml(html, { date: "2026-12-03", author: "harbor-lead@harbor" });
  assert.match(h, /<p>2 stories and 1 brief,/);
  assert.equal((h.match(/<p>inner<\/p>/g) ?? []).length, 1);
  assert.equal((h.match(/brief in a story/g) ?? []).length, 1);
  assert.match(h, /<div class="orp-card orp-lead"><article data-story data-lead data-title="Outer"[^>]*><p>outer<\/p>[\s\S]*<p>after<\/p><\/article><\/div><div class="orp-card"><article data-story data-lead data-title="Second lead"/);
});

test("Studio's own words in the document are escaped (a workstream's registry name, the author), never written as markup", () => {
  const html = page(`<article data-story data-title="T" data-summary="S" data-workstream="booking">x</article>`);
  const h = cardsHtml(html, { date: "2026-12-03", author: "harbor-lead@harbor", journals: new Map([["booking", { name: `<img src=x onerror=alert(1)> "journal"`, at: null, link: `/home/2026-12-03/journals/booking"x` }]]) });
  assert.match(h, /<span>&lt;img src=x onerror=alert\(1\)&gt; &quot;journal&quot;<\/span><a href="\/home\/2026-12-03\/journals\/booking&quot;x">/);
  assert.doesNotMatch(h, /<img src=x/);
});

test("the cards document keeps the page's colour scheme: light for a page with ink but no background, though Studio's card style has one; light dark for no colour at all; the page's own meta wins", () => {
  const plain = cardsHtml(page(`<article data-story data-title="T" data-summary="S">x</article>`), { date: "2026-12-03", author: "a@b" });
  assert.match(frameHtml(plain, "studio.test", "/f"), /^<!doctype html><base target="_blank"><html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="light dark">/, "no colour of its own: Studio's scheme");
  const ink = cardsHtml(page(`<style>body{color:#1a1a1a}</style><article data-story data-title="T" data-summary="S">x</article>`), { date: "2026-12-03", author: "a@b" });
  assert.match(frameHtml(ink, "studio.test", "/f"), /^<!doctype html><base target="_blank"><html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="light">/);
  const box = cardsHtml(page(`<style>main{max-width:720px;margin:0 auto;background:#111;color:#eee}</style><main><article data-story data-title="T" data-summary="S">x</article></main>`), { date: "2026-12-03", author: "a@b" });
  assert.match(box, /<meta name="color-scheme" content="light dark">/);
  const own = cardsHtml(page(`<meta name="color-scheme" content="dark"><article data-story data-title="T" data-summary="S">x</article>`), { date: "2026-12-03", author: "a@b" });
  assert.match(own, /<meta name="color-scheme" content="dark">/);
  assert.equal((frameHtml(own, "studio.test", "/f").match(/name="color-scheme"/g) ?? []).length, 1);
  // Studio's style never paints a sheet of its own: only the page's own colour, mixed thin.
  assert.doesNotMatch(box, /background:\s*(?:#fff|white|var\()/i);
});

test("Cards keeps body's attributes and the whole common ancestor chain, with layout reset only on kept tags", () => {
  const h = cardsHtml(page(`<style>.sheet .cols{background:#112233;color:#eef2ff}.sheet .cols a{color:gold}</style><main class="sheet"><section class="cols" style="display:grid;width:300px"><p data-band>Band</p><article data-story data-title="T" data-summary="S">story</article></section></main>`).replace('<body>', '<body class="edition" onload="alert(1)">'), { date: "2026-12-03", author: "a@b" });
  assert.match(h, /<body data-orp-keep class="edition" onload="alert\(1\)"><main data-orp-keep class="sheet"><section data-orp-keep class="cols" style="display:grid;width:300px"><div class="orp-cards">/);
  assert.match(h, /\[data-orp-keep\]\{[^}]*display:block!important/);
  assert.match(h, /\.sheet \.cols a\{color:gold\}/);
  const split = cardsHtml(page(`<main class="not-common"><article data-story data-title="T" data-summary="S">story</article></main><p data-quiet>quiet</p>`), { date: "2026-12-03", author: "a@b" });
  assert.match(split, /<body data-orp-keep><div class="orp-cards">/);
  assert.doesNotMatch(split, /<main/);
  const bare = cardsHtml(page(`<article data-story data-title="T" data-summary="S">story</article>`), { date: "2026-12-03", author: "a@b" });
  assert.match(bare, /<body data-orp-keep><div class="orp-cards">/);
});

// ---- cutting an element out ----
test("outerEnd: the matching close tag, counting nested opens of the same name the frame's way; the common shapes", () => {
  const cut = (s, sel = "<") => s.slice(s.indexOf(sel), outerEnd(s, s.indexOf(sel)));
  // Nested articles.
  assert.equal(cut(`<article data-story>a<article>b</article>c</article><p>after</p>`), `<article data-story>a<article>b</article>c</article>`);
  // Case and attributes read as readTag reads them; a ">" inside a quoted attribute isn't the tag's end.
  assert.equal(cut(`<ARTICLE title="a > b">x<Article>y</ARTICLE >z</article>tail`), `<ARTICLE title="a > b">x<Article>y</ARTICLE >z</article>`);
  // A marked <p>: its own close, or where the next <p> starts (a browser closes it there).
  assert.equal(cut(`<p data-brief>one <b>bold</b></p><p>two</p>`), `<p data-brief>one <b>bold</b></p>`);
  assert.equal(cut(`<p data-brief>unclosed<p>next</p>`), `<p data-brief>unclosed`);
  // A marked <li>, with a nested list.
  assert.equal(cut(`<ul><li data-brief>a<ul><li>b</li></ul></li><li>c</li></ul>`, "<li data-brief"), `<li data-brief>a<ul><li>b</li></ul></li>`);
  // A <section data-band> holding child sections.
  assert.equal(cut(`<section data-band><section>1</section><section>2<section>2a</section></section></section><p>x</p>`), `<section data-band><section>1</section><section>2<section>2a</section></section></section>`);
  // Comments and the text of style and script are never read for tags.
  assert.equal(cut(`<article>a<!-- </article> --><style>.x::after{content:"</article>"}</style><script>"<article>"</script>b</article>c`), `<article>a<!-- </article> --><style>.x::after{content:"</article>"}</style><script>"<article>"</script>b</article>`);
  // It stops at the end of the input: never closed, a close tag cut off, a comment or a raw text that never ends.
  for (const s of [`<article>never closed<p>x`, `<article>x</article`, `<article>x<!-- open`, `<article>x<style>never`, `<article title="open`])
    assert.equal(outerEnd(s, 0), s.length, s);
  // A void element is its start tag.
  assert.equal(cut(`<img data-x src=a>after`), `<img data-x src=a>`);
});

// ---- Home's switch ----
const front = (marks) => ({ ok: true, kind: "front-page", date: "2026-12-03", frame: "/api/places/home/press/frame/2026-12-03/front-page?r=2", crumbs: [{ label: "Thu 3 Dec", link: "/home/2026-12-03" }, { label: "Front page" }],
  piece: { kind: "front-page", date: "2026-12-03", title: "Two steps to the table", author: "harbor-lead@harbor", at: null, link: "/home/2026-12-03/front-page" }, ...(marks ? { marks } : {}) });

test("the address: ?view=cards on a front page round-trips; anywhere else it's dropped; Page is the default", () => {
  const r = parseRoute(["2026-12-03", "front-page"], { view: "cards", r: "2", q: "booking" });
  assert.equal(r.view, "cards");
  assert.equal(routeHref(r), "/2026-12-03/front-page?r=2&view=cards&q=booking");
  assert.deepEqual(parseRoute(["2026-12-03", "front-page"], Object.fromEntries(new URL(`http://x${routeHref(r)}`).searchParams)), r);
  assert.equal(parseRoute(["2026-12-03", "front-page"], {}).view, undefined);
  assert.equal(parseRoute(["2026-12-03", "front-page"], { view: "grid" }).view, undefined);
  assert.equal(parseRoute(["2026-12-03", "journals", "booking"], { view: "cards" }).view, undefined);
  assert.equal(routeHref({ date: "2026-12-03", kind: "journal", slug: "booking", view: "cards" }), "/2026-12-03/journals/booking");
  assert.equal(homeHref({ date: "2026-12-03", view: "cards" }), "/home/2026-12-03");
});

test("the switch: only on a front page whose marks name a story; two links in the kit's segmented control, the current one marked", () => {
  assert.equal(hasCards(front({ stories: 3, why: [] })), true);
  for (const d of [front(null), front({ stories: 0, why: ["story 1: it has no data-title"] }), { ...front({ stories: 2, why: [] }), kind: "journal" },
    { ...front({ stories: 2, why: [] }), broken: { rel: "x", reasons: [] } }, { ...front({ stories: 2, why: [] }), older: {} }, { ...front({ stories: 2, why: [] }), frame: undefined }]) {
    assert.equal(hasCards(d), false);
    assert.doesNotMatch(toHtml(barTpl(d, new Map(), { date: "2026-12-03", kind: "front-page", view: "cards" })), /press-views/);
  }
  const d = front({ stories: 3, why: [] });
  const pageBar = toHtml(barTpl(d, new Map(), { date: "2026-12-03", kind: "front-page", q: "booking" }));
  assert.match(pageBar, /Made by <b>harbor-lead<\/b><\/span><nav class="or-tabs segmented press-views" aria-label="View"><a href="\/home\/2026-12-03\/front-page\?q=booking" aria-current="page">Page<\/a><a href="\/home\/2026-12-03\/front-page\?view=cards&amp;q=booking">Cards<\/a><\/nav>/);
  const cardsBar = toHtml(viewsTpl(d, { date: "2026-12-03", kind: "front-page", view: "cards", rev: 2 }));
  assert.match(cardsBar, /<a href="\/home\/2026-12-03\/front-page\?r=2">Page<\/a><a href="\/home\/2026-12-03\/front-page\?r=2&amp;view=cards" aria-current="page">Cards<\/a>/);
  // Home opened on the front page (no kind in the address): the switch still names the front page's own address.
  assert.match(toHtml(viewsTpl(d, {})), /href="\/home\/2026-12-03\/front-page\?view=cards"/);
  assert.equal(showsCards(d, { view: "cards" }), true); assert.equal(showsCards(front(null), { view: "cards" }), false, "asked for, but no stories: Page");
});

test("the frame follows the switch: view=cards and this browser's zone on Cards, the page's own frame otherwise", () => {
  const d = front({ stories: 3, why: [] });
  const cards = toHtml(frameTpl(d, { view: "cards", q: "booking" }));
  const src = new URL(/src="([^"]+)"/.exec(cards)[1].replace(/&amp;/g, "&"), "http://x");
  assert.equal(src.pathname, "/api/places/home/press/frame/2026-12-03/front-page");
  assert.equal(src.searchParams.get("view"), "cards"); assert.equal(src.searchParams.get("q"), "booking"); assert.equal(src.searchParams.get("r"), "2");
  assert.equal(src.searchParams.get("tz"), Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.match(cards, /title="Cards: Two steps to the table"/);
  assert.doesNotMatch(cards, /allow-scripts|allow-same-origin/);
  for (const [dd, r] of [[d, {}], [front(null), { view: "cards" }]]) assert.doesNotMatch(toHtml(frameTpl(dd, r)), /view=cards|tz=/);
});

test("what the checker left out: one quiet line under the switch in Cards, the count, the reasons when opened (agent text, escaped)", () => {
  const why = ['story 2 ("<b>bold</b> title"): it has no data-summary', "a brief's data-workstream \"X\" isn't a workstream id"];
  const d = front({ stories: 1, why });
  const h = toHtml(marksNoteTpl(d, { view: "cards" }));
  assert.match(h, /^<details class="press-marksnote"><summary>2 marks couldn't be used<\/summary><ul><li>story 2 \("&lt;b&gt;bold&lt;\/b&gt; title"\): it has no data-summary<\/li>/);
  assert.doesNotMatch(h, /<b>bold/);
  assert.equal(toHtml(marksNoteTpl(d, {})), "", "on Page: nothing");
  assert.equal(toHtml(marksNoteTpl(front({ stories: 1, why: [] }), { view: "cards" })), "");
  assert.equal(PWORDS.marksLeft(1), "1 mark couldn't be used");
});

test("one piece: a front page says how many stories its marks name and what was left out; a journal and an older page say nothing", async () => {
  const cfg = cfgOf();
  const f = await get(cfg, "press/piece/2026-12-03/front-page");
  assert.deepEqual(f.body.marks, { stories: 3, why: [] });
  assert.deepEqual((await get(cfg, "press/piece/2026-12-03/front-page?r=1")).body.marks, { stories: 0, why: [] }, "the first version marks none: no switch");
  assert.equal((await get(cfg, "press/piece/2026-12-03/journals/booking")).body.marks, undefined);
  assert.equal((await get(cfg, "press/piece/2026-12-01/front-page")).body.marks, undefined);
  const root = withFront(page(`<article data-story data-title="Ok" data-summary="Fine.">x</article><article data-story data-title="No summary">y</article>`));
  const bad = await get(cfgOf(root), "press/piece/2026-12-03/front-page");
  assert.deepEqual(bad.body.marks, { stories: 1, why: ['story 2 ("No summary"): it has no data-summary'] });
  assert.equal(CWORDS.head(1, 0, "x"), "1 story, pulled from x's front page");
});

// ---- bounded time and size, implied ends ----
test("a page of unmatched opens and closes builds Cards in linear time", () => {
  for (const n of [5000, 20000]) {
    const page = `<article data-story data-title="T" data-summary="S">x</article>${"<div>".repeat(n)}${"</span>".repeat(n)}`;
    const t0 = performance.now(); cardsHtml(page, { date: "2026-12-03", author: "a@b" }); const ms = performance.now() - t0;
    assert.ok(ms < 400, `${n}: ${ms.toFixed(0)} ms`);
  }
});

test("Cards never grows far past the page: a document over twice its size opens as Page only (null)", () => {
  // Thirty briefs each wrapping the rest of the page would repeat it thirty times; taken ranges and the size cap stop it.
  const briefs = Array.from({ length: 30 }, () => "<div data-brief>b").join("");
  const page = `<article data-story data-title="T" data-summary="S">x</article>${briefs}${"y".repeat(200000)}`;
  const doc = cardsHtml(page, { date: "2026-12-03", author: "a@b" });
  assert.ok(doc === null || doc.length <= page.length * 2 + 64 * 1024, `${doc?.length} vs ${page.length}`);
});

test("implied ends: an <li> ends at the next <li>, a <p> before a block, a story at its parent's close; unmarked content isn't lifted", () => {
  const li = "<ul><li data-brief>one<li>two, not a brief</ul>";
  assert.equal(outerEnd(li, li.indexOf("<li")), li.indexOf("<li>two"));
  const p = "<p data-quiet>Quiet today<div>a block</div>";
  assert.equal(outerEnd(p, 0), p.indexOf("<div>"));
  const parent = '<section><article data-story data-title="T" data-summary="S">story</section><p>after</p>';
  assert.equal(outerEnd(parent, parent.indexOf("<article")), parent.indexOf("</section>"));
  const nested = "<article><article>inner</article>still outer</article>tail";
  assert.equal(outerEnd(nested, 0), nested.indexOf("tail"));
  const svg = '<article><svg><path d="M0 0"/><rect/></svg><div/>open div</div>end</article>after';
  assert.equal(outerEnd(svg, 0), svg.indexOf("after"));
  const doc = cardsHtml(`<article data-story data-title="T" data-summary="S">story</article>${li}`, { date: "2026-12-03", author: "a@b" });
  assert.match(doc, /<div class="orp-brief"><li data-brief>one<\/div>/);
  assert.doesNotMatch(doc, /two, not a brief/);
});

test("comments end as a browser ends them, and raw text (xmp, template, plaintext…) holds no marks", () => {
  const page = '<!--><article data-story data-title="A" data-summary="S">a</article><!---><xmp><article data-story data-title="X" data-summary="S"></xmp>'
    + '<template><article data-story data-title="T" data-summary="S"></article></template><!-- x --!><svg><title/></svg><article data-story data-title="B" data-summary="S">b</article>';
  const doc = cardsHtml(page, { date: "2026-12-03", author: "a@b" });
  assert.match(doc, /2 stories, pulled from a/);
  assert.match(doc, /data-title="A"/); assert.match(doc, /data-title="B"/);
});

test("the kept container chain holds plain containers only (an <a href> or an <iframe> wrapper is left out)", () => {
  const page = '<body style="color:#eee"><main class="sheet" style="background:#123"><a href="https://evil.example/"><div class="cols"><article data-story data-title="T" data-summary="S">x</article></div></a></main></body>';
  const doc = cardsHtml(page, { date: "2026-12-03", author: "a@b" });
  assert.match(doc, /<main data-orp-keep class="sheet"/);
  assert.match(doc, /<div data-orp-keep class="cols">/);
  assert.doesNotMatch(doc, /<a data-orp-keep/);
});

// A quiet line that opens the page, before its first story ("A quiet night at Fernwood: …"), is the page's
// first thing, so Cards shows it first, under the band. One after the stories stays last, as before.
test("a quiet line before the first story comes first in Cards; one after the stories stays last", () => {
  const story = '<article data-story data-title="T" data-summary="S">the story</article>';
  const first = cardsHtml(page(`<div data-band>band</div><p data-quiet>A quiet night at Fernwood: one fix landed.</p>${story}<li data-brief>a brief</li>`), { date: "2026-12-05", author: "a@b" });
  const iBand = first.indexOf("band</div>"), iQuiet = first.indexOf("A quiet night at Fernwood"), iStory = first.indexOf("the story"), iBrief = first.indexOf("a brief");
  assert.ok(iBand < iQuiet && iQuiet < iStory && iStory < iBrief, "band, then the quiet verdict, then the story and In brief");
  assert.match(first, /class="orp-card orp-quiet orp-quiet-first"><p data-quiet/);
  assert.equal((first.match(/A quiet night at Fernwood/g) ?? []).length, 1, "shown once");
  const last = cardsHtml(page(`${story}<p data-quiet>Quiet today · nothing else.</p>`), { date: "2026-12-05", author: "a@b" });
  assert.ok(last.indexOf("Quiet today") > last.indexOf("the story"), "after the stories: still last");
  assert.doesNotMatch(last, /class="orp-card orp-quiet orp-quiet-first"/);
});
