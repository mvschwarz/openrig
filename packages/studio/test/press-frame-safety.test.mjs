// The Press's reading and framing safety: a FIFO or other special file never blocks the host; links come from an
// allowlist that reads tags the way a browser does, so no page can keep a link that replaces the Studio tab with another site.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readDay, frameHtml, readTag, decodeRefs, cardsHtml, FRAME_HEADERS, _resetPressCache } from "../server/places/lib/press-read.mjs";
import { readRegular } from "../server/places/lib/read-regular.mjs";
import { readEditions } from "../server/places/lib/briefing.mjs";
import { handle as home } from "../server/places/home.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, "fixtures", "press");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "press-safe-"));
const fifo = (f) => execFileSync("mkfifo", [f]);

test("a frame keeps search and reading on Home links, preserves explicit link filters, and never sends them off-site", () => {
  const h = frameHtml('<a href="/home/2026-12-03/posts/checkout#details">post</a><a href="/home?q=own">own</a><a href="/needs?ref=ND-0141">need</a><a href="https://off.example/">off</a>', "studio.test", "/api/places/home/press/frame/2026-12-03/journals/booking?q=checkout&kind=post&ws=booking&author=writer%40harbor&read=2026-12-01&r=1");
  const urls = [...h.matchAll(/<a href="([^"]+)"/g)].map(m => new URL(decodeRefs(m[1]), "http://studio.test"));
  assert.deepEqual(Object.fromEntries(urls[0].searchParams), { q: "checkout", kind: "post", ws: "booking", author: "writer@harbor", read: "2026-12-01" });
  assert.equal(urls[0].hash, "#details");
  assert.equal(urls[1].searchParams.get("q"), "own");
  assert.equal(urls[2].search, "?ref=ND-0141");
  assert.equal(urls[3].search, "");
});

test("frame-carried filters use the route's bounds and URL encoding; unknown keys and the source revision never pass", () => {
  const html = '<a href="/home">Home</a>';
  const bad = new URLSearchParams({ q: "x".repeat(201), kind: "bad", ws: "Bad", author: "<bad>", read: "2026-02-30", evil: "ignored", r: "3" });
  const rejected = frameHtml(html, "studio.test", "/frame?" + bad);
  assert.match(rejected, /href="\/home"/);
  const q = '" & < > café';
  const kept = frameHtml(html, "studio.test", "/frame?" + new URLSearchParams({ q, kind: "post", ws: "booking", author: "pod:desk@harbor", read: "2026-12-01", evil: "ignored", r: "3" }));
  const href = decodeRefs(/<a href="([^"]+)"/.exec(kept)[1]);
  const params = new URL(href, "http://studio.test").searchParams;
  assert.equal(params.get("q"), q);
  assert.equal(params.get("author"), "pod:desk@harbor");
  assert.equal(params.has("evil"), false); assert.equal(params.has("r"), false);
  assert.equal(params.get("read"), "2026-12-01");
});

test("a FIFO in the Press folder is listed as not a regular file; the read never waits on it", () => {
  const root = tmp(); fs.cpSync(FIX, root, { recursive: true });
  const dir = path.join(root, "project", "press");
  fifo(path.join(dir, "2026-12-03", "posts", "hang.md"));
  _resetPressCache();
  const t0 = Date.now(), day = readDay(dir, "2026-12-03");
  assert.ok(Date.now() - t0 < 3000);
  assert.deepEqual(day.broken.find((b) => b.rel.endsWith("hang.md"))?.reasons, ["it isn't a regular file"]);
  assert.ok(day.pieces.length > 0, "the rest of the day still reads");
});

test("the frame route never opens a FIFO in a page's place", async () => {
  const root = tmp(); fs.cpSync(FIX, root, { recursive: true });
  const f = path.join(root, "project", "press", "2026-12-03", "front-page.r9.html");
  fifo(f);
  const r = { code: 0 };
  const res = { writeHead: (c) => { r.code = c; }, end: () => {} };
  const d = tmp();
  await home({ method: "GET", url: "/press/frame/2026-12-03/front-page?r=9", headers: { host: "studio.test" } }, res, { path: "/press/frame/2026-12-03/front-page",
    viewer: { owner: true }, daemon: async () => ({ status: 404, body: null }), json: () => true, readBody: async () => "{}", cfg: { roots: { work: root }, dataDir: path.join(d, "data"), daemon: "http://fake-fifo" } });
  assert.equal(r.code, 404);
});

test("readRegular: one descriptor; a link, a FIFO and a file over the cap are refused with their reasons", () => {
  const d = tmp(), f = path.join(d, "a.txt");
  fs.writeFileSync(f, "hello");
  assert.equal(readRegular(f, 10), "hello");
  assert.throws(() => readRegular(f, 4, "too big"), { code: "ETOOBIG", message: "too big" });
  fs.symlinkSync(f, path.join(d, "l.txt"));
  assert.throws(() => readRegular(path.join(d, "l.txt"), 10), { code: "ELOOP" });
  fifo(path.join(d, "p"));
  assert.throws(() => readRegular(path.join(d, "p"), 10), { code: "ENOTFILE", message: "it isn't a regular file" });
});

test("the old JSON editions get the same rule: a FIFO named like an edition is unreadable, never waited on", () => {
  const d = tmp();
  fifo(path.join(d, "2026-12-03-r1.json"));
  const r = readEditions(d);
  assert.deepEqual(r.editions[0]?.invalid, ["it can't be read (not a regular file)"]);
});

// ---- links ----
const HOST = "studio.test", AT = "/api/places/home/press/frame/2026-12-03/front-page";
/** Every <a>/<area> a browser would see in the framed bytes, read the browser's way. */
const links = (h) => [...h.matchAll(/<(?:a|area)(?=[\t\n\f\r />])/gi)].map((m) => readTag(h, m.index));
const attr = (t, n) => t.attrs.find((a) => a.name === n)?.raw;
/** No link goes anywhere with _top except a Studio place; everything else is a new tab. */
function assertSafe(h) {
  for (const t of links(h)) {
    const target = attr(t, "target");
    if (target === "_top") assert.match(decodeRefs(attr(t, "href") ?? attr(t, "xlink:href") ?? ""), /^\/(?:home|needs|agents|work|people|files|fleet|apps|accounts)\b/, h);
    else { assert.equal(target, "_blank", h); assert.equal(attr(t, "rel"), "noopener noreferrer", h); }
    assert.equal(t.attrs.filter((a) => a.name === "target").length, 1, "one target");
  }
}

test("the off-site rule can't be slipped past: each one opens a new tab", () => {
  const cases = [
    `<a href="//evil.example/x">a</a>`,
    `<a/href="https://evil.example/">b</a>`,
    `<a href="https://evil.example/" /target="_top">c</a>`,
    `<a target="_top" href="https://evil.example/" target="_top">d</a>`,
    `<a href="&#104;ttps://evil.example/">e</a>`,
    `<a href="http:evil.example">f</a>`,
    `<svg><a xlink:href="https://evil.example/">g</a></svg>`,
    `<a title=' href=/needs ' href="https://evil.example/">h</a>`,
    `<A HREF=https://evil.example/ TARGET=_top>i</A>`,
    `<a href="https://studio.test.evil.example/needs">k</a>`,
    `<a href="https://evil.example/" target='_top'>l</a>`,
  ];
  for (const c of cases) {
    const h = frameHtml(c, HOST, AT);
    assertSafe(h);
    assert.doesNotMatch(h, /target="_top"/, c);
  }
  // A repeated href: the first wins, as in a browser, and it's a Studio place.
  assert.match(frameHtml(`<a href="/needs?ref=ND-1" href="https://evil.example/">x</a>`, HOST, AT), /^.*<a href="\/needs\?ref=ND-1" target="_top">x<\/a>$/s);
});

test("a javascript: link loses its href however it's written", () => {
  for (const c of [`<a href="java&Tab;script:alert(1)">x</a>`, `<a href="javascript&colon;alert(1)">x</a>`, `<a href="&#x6A;avascript:alert(1)">x</a>`,
    `<a href=" JAVASCRIPT:alert(1)">x</a>`, `<a href="vbscript:x">x</a>`, `<a href="data:text/html,hi">x</a>`, `<a href="file:///etc/passwd">x</a>`]) {
    const h = frameHtml(c, HOST, AT);
    assert.doesNotMatch(h, /href/i, c);
    assertSafe(h);
  }
});

test("Studio places move the Studio page and keep their address; mailto opens a tab", () => {
  const h = frameHtml(`<a href="https://studio.test/home/2026-12-03/journals/booking?r=2#top">j</a><a href="/needs?ref=ND-0141&amp;x=1">n</a>
    <a href="mailto:rosa@example.com">m</a><a href="/api/places/home/press">api</a>`, HOST, AT);
  assert.match(h, /<a href="\/home\/2026-12-03\/journals\/booking\?r=2#top" target="_top">j<\/a>/);
  assert.match(h, /<a href="\/needs\?ref=ND-0141&amp;x=1" target="_top">n<\/a>/);
  assert.match(h, /<a href="mailto:rosa@example.com" target="_blank" rel="noopener noreferrer">m<\/a>/);
  assert.match(h, /<a href="\/api\/places\/home\/press" target="_blank" rel="noopener noreferrer">api<\/a>/, "not a place: a new tab");
  assertSafe(h);
});

test("a tag hidden inside another (a comment or an attribute a browser reads differently) can't keep its own link", () => {
  const c = `<p><!-- <a title=" --> <a href="https://evil.example/" target=_top>x</a> <!-- " --></p><div title="<a href=https://evil.example/ target=_top>">y</div>`;
  const h = frameHtml(c, HOST, AT);
  assertSafe(h);
  assert.match(h, /&lt;a title=/, "the outer one is text");
  // Every reading of every "<a" left in the page is safe, including ones a browser would see as text.
  for (const m of h.matchAll(/<a(?=[\t\n\f\r />])/gi)) { const t = readTag(h, m.index); assert.notEqual(attr(t, "target"), "_top", h); }
  // A tag the page ends inside is dropped with what follows, as a browser drops it.
  assert.equal(frameHtml(`<p>hi</p><a href="https://evil.example/" target=_top`, HOST, AT).endsWith("<p>hi</p>"), true);
});

test("meta refresh and base go however they're written; a page's own colour scheme is kept", () => {
  for (const c of [`<meta http-equiv="&#114;efresh" content="0;url=https://evil.example/">`, `<meta/http-equiv=refresh content=0>`,
    `<META HTTP-EQUIV=" Refresh " content=0>`, `<base/href="https://evil.example/">`, `<BASE HREF=https://evil.example/>`]) {
    const h = frameHtml(`<!doctype html><html><head>${c}</head><body><a href="/needs">n</a></body></html>`, HOST, AT);
    assert.doesNotMatch(h, /evil|refresh|content=0/i, c);
    assert.match(h, /<a href="\/needs" target="_top">n<\/a>/);
  }
  const own = frameHtml(`<!doctype html><head><meta name="color-scheme" content="light dark"></head>`, HOST, AT);
  assert.equal(own, `<!doctype html><base target="_blank"><head><meta name="color-scheme" content="light dark"></head>`);
});

test("the frame's colour scheme: light only for a page that sets its ink but no background; light dark for one with a background or no colour at all; nothing over the page's own", () => {
  const meta = (h) => /^(?:<!doctype html>)?<base target="_blank">(?:<meta name="color-scheme" content="([^"]*)">)?/i.exec(h)?.[1] ?? null;
  // Its own ink, no background: dark on white, as it was written.
  for (const c of [`<!doctype html><style>body{color:#222;font:16px serif}</style><p>ink only</p>`,
    `<!doctype html><style>:root{--background:#000} /* background: none */</style><p style="color:red">x</p>`,
    `<!doctype html><body bgcolor="white"><p>x</p>`, `<!doctype html><p><font color="#333">x</font></p>`])
    assert.equal(meta(frameHtml(c, HOST, AT)), "light", c);
  // No colour at all (the front page read white in dark mode): the browser's text and canvas follow Studio's scheme.
  for (const c of [`<!doctype html><p>plain</p>`, `<!doctype html><style>body{max-width:640px;margin:0 auto;font:16px/1.6 system-ui;border-color:red}</style><h1>Front page</h1>`,
    `<!doctype html><style>/* color: #000 */ p{margin:0}</style><p>x</p>`])
    assert.equal(meta(frameHtml(c, HOST, AT)), "light dark", c);
  // A background anywhere (body, a centred box, an attribute, a shorthand, written with a reference): the canvas follows Studio's scheme.
  for (const c of [`<!doctype html><style>body{background:#111;color:#eee}</style><p>x</p>`,
    `<!doctype html><style>main{max-width:720px;margin:0 auto;background-color:#1b1b1b;color:#ddd}</style><main>a box</main>`,
    `<!doctype html><div style="background: #222">x</div>`, `<!doctype html><div style='color:#eee;background-color:#000'>x</div>`,
    `<!doctype html><div style=background:#000>x</div>`, `<!doctype html><div style="background&#58;#000">x</div>`,
    `<!doctype html><STYLE media="screen">.box { BACKGROUND : #000 }</STYLE>`])
    assert.equal(meta(frameHtml(c, HOST, AT)), "light dark", c);
  // The page's own color-scheme meta wins, with or without a background.
  for (const c of [`<!doctype html><meta name="color-scheme" content="dark"><style>body{background:#000}</style>`, `<!doctype html><meta name="color-scheme" content="light"><p>x</p>`])
    assert.deepEqual(frameHtml(c, HOST, AT).match(/<meta name="color-scheme"[^>]*>/g), [c.match(/<meta name="color-scheme"[^>]*>/)[0]], c);
});

// ---- Cards: the cards document is built from the page's own bytes and goes through the same frame ----
test("the cards document passes the same rules: no _top except Studio places, every hostile link inside a story opens a tab or loses its href", async () => {
  // The sample's cards, from the route: served with the frame's headers, every link safe.
  const r = { code: 0, headers: null, raw: "" };
  const res = { writeHead: (c, h) => { r.code = c; r.headers = h; }, end: (b) => { r.raw = String(b ?? ""); } };
  const d = tmp();
  await home({ method: "GET", url: "/press/frame/2026-12-03/front-page?view=cards", headers: { host: HOST } }, res, { path: "/press/frame/2026-12-03/front-page",
    viewer: { owner: true }, daemon: async () => ({ status: 404, body: null }), json: () => true, readBody: async () => "{}", cfg: { roots: { work: FIX }, dataDir: path.join(d, "data"), daemon: "http://fake-cards" } });
  assert.equal(r.code, 200); assert.deepEqual(r.headers, FRAME_HEADERS);
  assertSafe(r.raw);
  assert.ok(links(r.raw).some((t) => attr(t, "target") === "_top"), "Read the story → moves the Studio page");
  // Cases each written inside a story, a brief, the band and the quiet line: cut out, rebuilt, then framed.
  const cases = [`<a href="//evil.example/x">a</a>`, `<a/href="https://evil.example/">b</a>`, `<a href="https://evil.example/" /target="_top">c</a>`,
    `<a href="&#104;ttps://evil.example/">e</a>`, `<svg><a xlink:href="https://evil.example/">g</a></svg>`, `<a title=' href=/needs ' href="https://evil.example/">h</a>`,
    `<A HREF=https://evil.example/ TARGET=_top>i</A>`, `<a href="java&Tab;script:alert(1)">j</a>`, `<p><!-- <a title=" --> <a href="https://evil.example/" target=_top>x</a> <!-- " --></p>`,
    `<base href="https://evil.example/"><meta http-equiv="refresh" content="0;url=https://evil.example/">`];
  for (const c of cases) {
    const page = `<!doctype html><section data-band>${c}</section><article data-story data-lead data-title="T" data-summary="S" data-workstream="booking">${c}</article><ul><li data-brief>${c}</li></ul><p data-quiet>${c}</p>`;
    const doc = cardsHtml(page, { date: "2026-12-03", author: "harbor-lead@harbor", journals: new Map([["booking", { name: "Booking journal", at: null, link: "/home/2026-12-03/journals/booking" }]]) });
    const h = frameHtml(doc, HOST, `${AT}?view=cards`);
    assertSafe(h);
    assert.doesNotMatch(h, /<base href|refresh/i, c);
    for (const t of links(h)) if (attr(t, "target") === "_top") assert.equal(decodeRefs(attr(t, "href")), "/home/2026-12-03/journals/booking", c);
    for (const m of h.matchAll(/<a(?=[\t\n\f\r />])/gi)) { const t = readTag(h, m.index); if (attr(t, "target") === "_top") assert.match(decodeRefs(attr(t, "href") ?? ""), /^\/home\//, c); }
  }
});

// A journal written as plain HTML showed in the browser's default serif at full width with default blue links. The frame route gives a
// page with no styling of its own a reading style; a page with any CSS of its own is shown exactly as written.
test("an unstyled page gets the reading style first; a styled page is untouched", async () => {
  const { withReader, READER_CSS, frameHtml: fh } = await import("../server/places/lib/press-read.mjs");
  const plain = "<!doctype html><html><body><h1>Day</h1><p>Words.</p></body></html>";
  const out = withReader(fh(plain), plain);
  assert.ok(out.startsWith(`<!doctype html><style>${READER_CSS}</style>`), out.slice(0, 120));
  for (const own of ["<style>body{color:red}</style><p>x</p>", '<p style="color:red">x</p>']) assert.equal(withReader(fh(own), own), fh(own));
  assert.doesNotMatch(READER_CSS, /<|url\(|@import/i, "nothing that loads or escapes the style element");
});
test("Studio's own workstreams.json in the Press folder is never a stray", async () => {
  const { listDays } = await import("../server/places/lib/press-read.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "press-strays-"));
  fs.mkdirSync(path.join(dir, "2026-12-16")); fs.writeFileSync(path.join(dir, "workstreams.json"), "{}"); fs.writeFileSync(path.join(dir, "notes.txt"), "x");
  const r = listDays(dir);
  assert.deepEqual(r.days, ["2026-12-16"]); assert.deepEqual(r.strays.map((x) => x.rel), ["notes.txt"]);
  fs.rmSync(dir, { recursive: true, force: true });
});
