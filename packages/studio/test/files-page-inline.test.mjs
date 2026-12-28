// A team's page opened in Studio runs sandboxed (an opaque origin): its own requests for style.css, app.js and images carry no sign-in
// cookie, so behind a sign-in they were refused and the page drew bare. Its document request does carry the
// cookie, so the page's own files go into that document. Only relative references inside the page's folder, by the types a page loads,
// within bounds; anything else stays as the page wrote it. Invented data only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inlinePage, inlineRef, inlineType, breakClose, INLINE_FILE_MAX } from "../server/places/lib/inline-page.mjs";
import { filesBridge } from "../server/host.mjs";

const enc = (s) => new TextEncoder().encode(s);
const reader = (files) => async (p) => (Object.hasOwn(files, p) ? (typeof files[p] === "string" ? enc(files[p]) : files[p]) : null);

test("a page's reference: relative, inside its folder, each segment decoded once; never outside, absolute, a dot file or '..'", () => {
  assert.equal(inlineRef("style.css"), "style.css");
  assert.equal(inlineRef("css/site.css?v=2#x"), "css/site.css");
  assert.equal(inlineRef("img/a%20b.png"), "img/a b.png");
  assert.equal(inlineRef("../fonts/a.woff2", "css"), null, "out of the folder, even from a stylesheet below");
  assert.equal(inlineRef("bg.png", "css"), "css/bg.png", "a stylesheet's url() resolves beside the stylesheet");
  for (const bad of ["https://cdn.example/x.css", "//cdn.example/x.css", "/abs.css", "data:text/css,x", "../x.css", "a/../b.css", ".env", "a/.git/config", "%2e%2e/x.css", "a%2Fb.css", "a%5Cb.css", "", "#top", "javascript:alert(1)"]) assert.equal(inlineRef(bad), null, bad);
  assert.equal(inlineType("a.CSS"), "text/css"); assert.equal(inlineType("a.mjs"), "text/javascript"); assert.equal(inlineType("v.mp4"), null); assert.equal(inlineType("a.html"), null);
});

test("a page's stylesheets, scripts and images go into the document; what can't be inlined stays as written", async () => {
  const files = { "style.css": "body{background:url('img/bg.png')} .f{src:url(fonts/a.woff2)}", "app.js": "document.title='x'", "img/a.png": "PNG", "img/a@2x.png": "PNG2", "img/bg.png": "BG", "fonts/a.woff2": "WOFF" };
  const html = `<html><head><link rel="stylesheet" href="style.css" media="screen"><link rel="stylesheet" href="https://cdn.example/x.css"><script src="app.js"></script><script src="https://cdn.example/y.js"></script></head>
<body><img src="img/a.png" srcset="img/a.png 1x, img/a@2x.png 2x" alt="a"><img src="missing.png"><div style="background:url(img/bg.png)">x</div><style>.h{background:url("img/bg.png")}</style></body></html>`;
  const { html: out, inlined } = await inlinePage(html, reader(files));
  assert.ok(inlined >= 6, String(inlined));
  assert.match(out, /<style media="screen">body\{background:url\("data:image\/png;base64,Qkc="\)\} \.f\{src:url\("data:font\/woff2;base64,V09GRg=="\)\}<\/style>/);
  assert.match(out, /<link rel="stylesheet" href="https:\/\/cdn\.example\/x\.css">/, "an outside stylesheet stays");
  assert.match(out, /<script>document\.title='x'<\/script>/);
  assert.match(out, /<script src="https:\/\/cdn\.example\/y\.js"><\/script>/, "an outside script stays");
  assert.match(out, /<img src="data:image\/png;base64,UE5H" srcset="data:image\/png;base64,UE5H 1x, data:image\/png;base64,UE5HMg== 2x" alt="a">/);
  assert.match(out, /<img src="missing\.png">/, "a file that isn't there stays as written");
  assert.match(out, /<div style="background:url\(&quot;data:image\/png;base64,Qkc=&quot;\)">x<\/div>/, "an inline style's url()");
  assert.match(out, /<style>\.h\{background:url\("data:image\/png;base64,Qkc="\)\}<\/style>/, "a <style> block's url()");
});

test("an inlined body can't close its tag early; a page with nothing to inline is returned as it is", async () => {
  assert.equal(breakClose("a</script>b</SCRIPT>", "script"), "a<\\/script>b<\\/SCRIPT>");
  const { html } = await inlinePage(`<script src="a.js"></script><link rel="stylesheet" href="s.css">`, reader({ "a.js": "x='</script><img src=x onerror=alert(1)>'", "s.css": "a{}</style><script>alert(1)</script>" }));
  // A script whose text has "</script" stays external (escaping it would change a raw template's value); a stylesheet's own closing tag
  // is broken, so the browser ends the <style> only at the one Studio wrote (a "</script>" inside a <style> body is inert text there).
  assert.equal(html, `<script src="a.js"></script><style>a{}<\\/style><script>alert(1)</script></style>`);
  const plain = "<p>Hello</p>";
  assert.deepEqual(await inlinePage(plain, reader({})), { html: plain, inlined: 0 });
});

test("bounds: a file past INLINE_FILE_MAX, or past the page's total, stays as written", async () => {
  const big = new Uint8Array(INLINE_FILE_MAX + 1);
  const { html } = await inlinePage(`<img src="big.png"><img src="ok.png">`, reader({ "big.png": big, "ok.png": "OK" }));
  assert.match(html, /<img src="big\.png">/); assert.match(html, /<img src="data:image\/png;base64,T0s=">/);
  const many = Array.from({ length: 12 }, (_, i) => `<img src="i${i}.png">`).join("");
  const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`i${i}.png`, new Uint8Array(INLINE_FILE_MAX)]));
  const out = (await inlinePage(many, reader(files))).html;
  assert.equal((out.match(/data:image/g) || []).length, 8, "2 MB in all: eight 256 KB images, the rest as written");
});

test("through Files' page route: the page's own files inline from its folder only; a symlink out, a dot file and a Range read stay out", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-inline-"));
  fs.mkdirSync(path.join(root, "site", "img"), { recursive: true });
  fs.writeFileSync(path.join(root, "secret.css"), "body{--secret:1}");
  fs.writeFileSync(path.join(root, "site", "index.html"), '<link rel="stylesheet" href="style.css"><link rel="stylesheet" href="out.css"><link rel="stylesheet" href=".hidden.css"><img src="img/a.png">');
  fs.writeFileSync(path.join(root, "site", "style.css"), "body{color:red}");
  fs.writeFileSync(path.join(root, "site", ".hidden.css"), "body{--hidden:1}");
  fs.writeFileSync(path.join(root, "site", "img", "a.png"), "PNG");
  fs.symlinkSync(path.join(root, "secret.css"), path.join(root, "site", "out.css"));
  const asked = [];
  // studio-host as Apps answers it: a file's bytes by its absolute path, html with its sandbox policy.
  const fetchImpl = async (u) => { const q = new URL(u); const p = q.searchParams.get("path"); asked.push(p);
    if (!fs.existsSync(p)) return new Response("", { status: 404 });
    const html = p.endsWith(".html"), b = fs.readFileSync(p); return new Response(b, { status: 200, headers: { "content-length": String(b.length), "content-type": html ? "text/html" : p.endsWith(".css") ? "text/css" : "image/png", ...(html ? { "content-security-policy": "sandbox allow-scripts" } : {}) } }); };
  const files = filesBridge({ roots: { work: root }, writes: false }, 1, fetchImpl);
  const http = (await import("node:http")).default;
  const srv = http.createServer((req, res) => files(req, res, new URL(req.url, "http://x")));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r)); t.after(() => srv.close());
  const call = async (p, headers = {}) => { const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/studio/files/page/work/${p}`, { headers });
    return { status: r.status, hdrs: Object.fromEntries(r.headers), body: await r.text() }; };
  const r = await call("site/index.html");
  assert.equal(r.status, 200);
  assert.match(r.body, /<style>body\{color:red\}<\/style>/);
  assert.match(r.body, /<link rel="stylesheet" href="out\.css">/, "a symlink out of the folder stays as written");
  assert.match(r.body, /<link rel="stylesheet" href="\.hidden\.css">/, "a dot file stays as written");
  assert.match(r.body, /<img src="data:image\/png;base64,UE5H">/);
  assert.ok(!asked.some((p) => /secret|hidden/.test(p)), "nothing outside the rules was read");
  assert.match(String(r.hdrs["content-security-policy"] ?? r.hdrs["Content-Security-Policy"] ?? ""), /sandbox/, "the page keeps its sandbox");
  const ranged = await call("site/index.html", { range: "bytes=0-10" });
  assert.doesNotMatch(ranged.body, /<style>/, "a part read is served as it is");
});

test("an inline style's url() is rewritten in the style attribute itself, never the same text in another attribute", async () => {
  const { html } = await inlinePage(`<div title="background: url(a.png)" style="background: url(a.png)">x</div>`, reader({ "a.png": "A" }));
  assert.equal(html, `<div title="background: url(a.png)" style="background: url(&quot;data:image/png;base64,QQ==&quot;)">x</div>`);
});

test("the style attribute the scan matched is the one rewritten, even when an earlier attribute holds 'style=' in its text", async () => {
  const { html } = await inlinePage(`<div title="tip style='x'" style="background: url(a.png)">x</div>`, reader({ "a.png": "A" }));
  assert.equal(html, `<div title="tip style='x'" style="background: url(&quot;data:image/png;base64,QQ==&quot;)">x</div>`);
});

test("the tag's own style attribute is rewritten when 'style=' text comes after it, in a later attribute's value", async () => {
  const r = reader({ "a.png": "A", "b.png": "B" });
  assert.equal((await inlinePage(`<div style="background: url(a.png)" title="tip style='x'">x</div>`, r)).html,
    `<div style="background: url(&quot;data:image/png;base64,QQ==&quot;)" title="tip style='x'">x</div>`);
  assert.equal((await inlinePage(`<div style="background: url(a.png)" title="tip style='background: url(b.png)'">x</div>`, r)).html,
    `<div style="background: url(&quot;data:image/png;base64,QQ==&quot;)" title="tip style='background: url(b.png)'">x</div>`, "the title is never touched");
});

/** Files' page route over a stand-in studio-host whose answers say their size only for the paths in `sized`. */
async function sizedBridge(t, files, sized, reads = { page: 0 }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-inline-len-"));
  for (const [p, body] of Object.entries(files)) fs.writeFileSync(path.join(root, p), body);
  const fetchImpl = async (u) => { const p = new URL(u).searchParams.get("path"), b = fs.readFileSync(p), rel = path.relative(root, p);
    const r = new Response(b, { status: 200, headers: { "content-type": p.endsWith(".html") ? "text/html" : "text/css", ...(sized.includes(rel) ? { "content-length": String(b.length) } : {}) } });
    // A page read whole by the bridge (text()) is counted; a page streamed on isn't.
    if (p.endsWith(".html")) { const text = r.text.bind(r); r.text = () => { reads.page++; return text(); }; }
    return r; };
  const bridge = filesBridge({ roots: { work: root }, writes: false }, 1, fetchImpl);
  const http = (await import("node:http")).default;
  const srv = http.createServer((req, res) => bridge(req, res, new URL(req.url, "http://x")));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r)); t.after(() => srv.close());
  return async (p) => (await fetch(`http://127.0.0.1:${srv.address().port}/api/studio/files/page/work/${p}`)).text();
}

test("a page whose size isn't said streams as it is, though its files' sizes are", async (t) => {
  const get = await sizedBridge(t, { "p.html": '<link rel="stylesheet" href="s.css">', "s.css": "a{}" }, ["s.css"]);
  assert.equal(await get("p.html"), '<link rel="stylesheet" href="s.css">');
});

test("in a page whose size is said, a file whose size isn't stays a reference while a sibling whose size is said inlines", async (t) => {
  const get = await sizedBridge(t, { "p.html": '<link rel="stylesheet" href="a.css"><link rel="stylesheet" href="b.css">', "a.css": "a{}", "b.css": "b{}" }, ["p.html", "b.css"]);
  assert.equal(await get("p.html"), '<link rel="stylesheet" href="a.css"><style>b{}</style>');
});

test("a page past INLINE_PAGE_MAX streams as it is, its size said", async (t) => {
  const { INLINE_PAGE_MAX } = await import("../server/places/lib/inline-page.mjs");
  const big = '<link rel="stylesheet" href="s.css">' + " ".repeat(INLINE_PAGE_MAX);
  const reads = { page: 0 };
  const get = await sizedBridge(t, { "p.html": big, "s.css": "a{}" }, ["p.html", "s.css"], reads);
  const out = await get("p.html");
  assert.equal(reads.page, 0, "the bridge never read the page whole: its own cap kept it streaming");
  assert.equal(out.length, big.length); assert.ok(out.startsWith('<link rel="stylesheet" href="s.css">'), "not inlined");
});

// A page's fetch of its own data file (fetch("stops.json")) from its sandbox: answered from the page itself, never by opening the sandbox.
test("the data files a page's scripts name are answered from the page: inside its folder, of data types, within the bounds", async () => {
  const { inlinePage, fetchShim, INLINE_FILE_MAX } = await import("../server/places/lib/inline-page.mjs");
  const files = { "stops.json": '{"stops":["Porto"]}', "data/rows.csv": "a,b\n1,2\n", "big.json": "x".repeat(INLINE_FILE_MAX + 1) };
  const asked = [];
  const read = async (p) => { asked.push(p); return files[p] !== undefined ? new TextEncoder().encode(files[p]) : null; };
  const page = `<!doctype html><html><head><title>t</title></head><body><script>fetch("stops.json");fetch('./data/rows.csv?v=2');fetch("../secret.json");fetch("/etc/x.json");fetch("https://x.example/a.json");fetch("big.json");fetch("gone.json")</script></body></html>`;
  const r = await inlinePage(page, read);
  assert.match(r.html, /^<!doctype html><html><head><script>\(\(\)=>\{const F=\{"stops\.json":\["application\/json","/, "at the top of <head>, before the page's own scripts");
  assert.match(r.html, /"\.\/data\/rows\.csv":\["text\/csv"/, "keyed by the name as the page wrote it");
  assert.ok(!/secret|etc\/x|x\.example|"big\.json"|"gone\.json"/.test(r.html.slice(0, r.html.indexOf("</script>"))), "never outside its folder, absolute, another site, past a bound, or missing");
  assert.ok(!asked.some((p) => /secret|etc/.test(p)), "a path out of the folder is never read");
  assert.equal(r.inlined, 2);
  assert.equal(await fetchShim("<p>no scripts</p>", read, { left: 1e6, room: 1e6 }), null, "nothing named: the page as it is");
  const tight = await fetchShim(page, read, { left: 5, room: 1e6 });
  assert.equal(tight, null, "past what's left to read: nothing");
});

// Only the page's own script code names what's answered: a link or the page's text names nothing, and names that can't be read don't use up
// the files it may answer.
test("a page that only links to a data file embeds nothing; sixteen missing names before its fetch don't crowd it out", async () => {
  const { inlinePage, fetchShim } = await import("../server/places/lib/inline-page.mjs");
  const read = async (p) => (p === "stops.json" || p === "week-52.md" ? new TextEncoder().encode(p === "stops.json" ? '{"s":1}' : "# Week") : null);
  const linked = `<html><head></head><body><a href="week-52.md">Week 52</a><p>See "notes.md".</p><!-- "x.json" --></body></html>`;
  assert.equal((await inlinePage(linked, read)).inlined, 0, "a link, a quote in the text and a comment are never read");
  const missing = Array.from({ length: 16 }, (_, i) => `fetch("gone-${i}.json");`).join("");
  const r = await fetchShim(`<html><head></head><body><script>${missing}fetch("stops.json")</script></body></html>`, read, { left: 1e6, room: 1e6 });
  assert.ok(r && /"stops\.json":\["application\/json"/.test(r.html) && r.n === 1, r?.html.slice(0, 120));
  const inComment = await fetchShim(`<html><!-- <head> --><head></head><body><script>fetch("stops.json")</script></body></html>`, read, { left: 1e6, room: 1e6 });
  assert.match(inComment.html, /<!-- <head> --><head><script>\(\(\)=>/, "the real <head>, not one inside a comment");
});

test("the fetch answer goes after the page's own <meta charset>, so the charset stays near the top", async () => {
  const { fetchShim } = await import("../server/places/lib/inline-page.mjs");
  const read = async (p) => (p === "stops.json" ? new TextEncoder().encode("{}") : null);
  const r = await fetchShim(`<!doctype html><html><head><meta charset="utf-8"><title>t</title></head><body><script>fetch("stops.json")</script></body></html>`, read, { left: 1e6, room: 1e6 });
  assert.match(r.html, /<head><meta charset="utf-8"><script>\(\(\)=>/);
});

// The shim itself, run as the page runs it (a window with a fetch, a document with its address).
const runShim = async (html) => {
  const vm = await import("node:vm");
  const src = /<script>(\(\(\)=>\{const F=[\s\S]*?)<\/script>/.exec(html)[1];
  const passed = [];
  const win = { fetch: async (i, o) => { passed.push([i, o]); return "network"; } };
  vm.runInNewContext(src, { window: win, document: { baseURI: "https://page.example/dir/index.html" }, URL, Request, Response, Uint8Array, atob, btoa, Promise, String, JSON, DOMException, TypeError, Math, crypto: globalThis.crypto, Object });
  return { fetch: win.fetch, passed };
};

test("the shim: names only from scripts that run; before the first one; a URL key kept apart from its file path", async () => {
  const { fetchShim } = await import("../server/places/lib/inline-page.mjs");
  const asked = []; const read = async (p) => { asked.push(p); return new TextEncoder().encode(`{"p":"${p}"}`); };
  const r = await fetchShim(`<html><head><script type="application/ld+json">{"logo":"brand.json"}</script><script type="text/template">"tpl.json"</script><script src="lib.js"></script><meta charset="utf-8"></head><body><script type="module">fetch("stops.json")</script></body></html>`, read, { left: 1e6, room: 1e6 });
  assert.deepEqual(asked, ["stops.json"], "a data block or a template names nothing");
  assert.ok(r.html.indexOf("const F=") < r.html.indexOf('<script type="application/ld+json">'), "the shim comes before the page's first script, even ahead of a later <meta charset>");
  const named = await fetchShim(`<html><head></head><body><script>fetch("week%2052.json");fetch("a%2525.json")</script></body></html>`, read, { left: 1e6, room: 1e6 });
  assert.deepEqual(asked.slice(1), ["week 52.json", "a%25.json"], "read by the decoded path");
  const { fetch } = await runShim(named.html);
  assert.equal(await (await fetch("week%2052.json")).text(), '{"p":"week 52.json"}', "answered at the address the page wrote");
  assert.equal(await (await fetch("a%2525.json")).text(), '{"p":"a%25.json"}', "a percent in a name isn't decoded twice");
});

test("the shim: an unmatched request goes on untouched before its options are read; an aborted one rejects like fetch", async () => {
  const { fetchShim } = await import("../server/places/lib/inline-page.mjs");
  const read = async () => new TextEncoder().encode("{}");
  const r = await fetchShim(`<html><head></head><body><script>fetch("stops.json")</script></body></html>`, read, { left: 1e6, room: 1e6 });
  const { fetch, passed } = await runShim(r.html);
  const touchy = { get method() { throw Error("read"); } };
  assert.equal(await fetch("https://other.example/x", touchy), "network", "another URL: passed on, its options never read");
  assert.equal(passed.length, 1);
  const ac = new AbortController(); ac.abort();
  await assert.rejects(fetch("stops.json", { signal: ac.signal }), (e) => e?.name === "AbortError", "an aborted signal rejects");
  await assert.rejects(fetch(new Request("https://page.example/dir/stops.json", { signal: ac.signal })), (e) => e?.name === "AbortError", "a Request's own aborted signal too");
  assert.equal(await (await fetch("stops.json")).text(), "{}");
});

test("the shim: a data-type attribute isn't the script's type; moved ahead of a late charset declaration, a copy of it goes first", async () => {
  const { fetchShim } = await import("../server/places/lib/inline-page.mjs");
  const asked = []; const read = async (p) => { asked.push(p); return new TextEncoder().encode("{}"); };
  await fetchShim(`<html><head></head><body><script data-type="x">fetch("a.json")</script></body></html>`, read, { left: 1e6, room: 1e6 });
  assert.deepEqual(asked, ["a.json"], "a script with only data-type runs, so its names count");
  const late = await fetchShim(`<html><head><script>fetch("a.json")</script><meta charset="utf-8"><title>é</title></head></html>`, read, { left: 1e6, room: 1e6 });
  assert.match(late.html, /^<html><head><meta charset="utf-8"><script>\(\(\)=>\{const F=/, "the charset first, then the answer, then the page's own script");
  assert.match(late.html, /<\/script><script>fetch\("a\.json"\)<\/script><meta charset="utf-8">/, "the page's own declaration stays where it was");
  const equiv = await fetchShim(`<html><head><script>fetch("a.json")</script><meta http-equiv="Content-Type" content="text/html; charset=utf-8"></head></html>`, read, { left: 1e6, room: 1e6 });
  assert.match(equiv.html, /^<html><head><meta http-equiv="Content-Type" content="text\/html; charset=utf-8"><script>\(\(\)=>/, "the http-equiv form too");
  const early = await fetchShim(`<html><head><meta charset="utf-8"><script>fetch("a.json")</script></head></html>`, read, { left: 1e6, room: 1e6 });
  assert.equal((early.html.match(/<meta charset/g) ?? []).length, 1, "a charset already first isn't copied");
});

test("the shim: a GET with a body goes to fetch; the answer carries the request's URL; an integrity value is checked against the bytes", async () => {
  const { fetchShim } = await import("../server/places/lib/inline-page.mjs");
  const body = '{"a":1}', read = async () => new TextEncoder().encode(body);
  const r = await fetchShim(`<html><head></head><body><script>fetch("stops.json")</script></body></html>`, read, { left: 1e6, room: 1e6 });
  const { fetch, passed } = await runShim(r.html);
  assert.equal(await fetch("stops.json", { method: "GET", body: "x" }), "network", "a GET given a body: fetch itself decides (it refuses one)");
  assert.equal(passed.length, 1);
  const got = await fetch("stops.json?v=2");
  assert.equal(got.url, "https://page.example/dir/stops.json?v=2", "the answer's URL is the request's");
  const crypto = await import("node:crypto");
  const sri = (alg) => `${alg}-${crypto.createHash(alg).update(body).digest("base64")}`;
  assert.equal(await (await fetch("stops.json", { integrity: sri("sha384") })).text(), body, "a matching integrity value: answered");
  assert.equal(await (await fetch("stops.json", { integrity: `sha256-AAAA ${sri("sha512")}` })).text(), body, "the strongest named algorithm decides");
  await assert.rejects(fetch("stops.json", { integrity: "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" }), TypeError, "a mismatch rejects, as fetch does");
  assert.equal(await (await fetch("stops.json", { integrity: "md5-whatever" })).text(), body, "no algorithm it knows: not checked, as fetch does");
});
