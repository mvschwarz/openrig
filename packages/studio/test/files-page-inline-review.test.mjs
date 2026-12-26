// Inlining a team's page, read by a single-pass scanner (comments and raw-text bodies untouched, attributes walked with their quotes), within a
// bound on what's added, and through the Files bridge's own socket responses (no arrayBuffer). Invented data only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { inlinePage, srcsetCandidates, scanTags, cssUrlSpans, INLINE_FILE_MAX, INLINE_OUTPUT_MAX } from "../server/places/lib/inline-page.mjs";
import { filesBridge, readBounded } from "../server/host.mjs";

const enc = (s) => new TextEncoder().encode(s);
const reader = (files) => async (p) => (Object.hasOwn(files, p) ? (typeof files[p] === "string" ? enc(files[p]) : files[p]) : null);
const A = "data:image/png;base64,QQ==";   // "A"

test("the Files bridge's own socket answer (text, json and a body stream, no arrayBuffer) is read, bounded", async (t) => {
  const socketLike = (buf, len = true) => ({ status: 200, ok: true, headers: new Headers({ "content-type": "text/css", ...(len ? { "content-length": String(buf.length) } : {}) }),
    text: async () => buf.toString("utf8"), json: async () => JSON.parse(buf.toString("utf8")), get body() { return Readable.toWeb(Readable.from([buf])); } });
  assert.deepEqual(Buffer.from(await readBounded(socketLike(Buffer.from("a{}")), 10)).toString(), "a{}");
  assert.equal(await readBounded(socketLike(Buffer.alloc(11)), 10), null, "past its bound: none");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-inline-sock-"));
  fs.writeFileSync(path.join(root, "p.html"), '<link rel="stylesheet" href="s.css">'); fs.writeFileSync(path.join(root, "s.css"), "a{}");
  const fetchImpl = async (u) => { const p = new URL(u).searchParams.get("path"); const b = fs.readFileSync(p); const r = socketLike(b); if (p.endsWith(".html")) r.headers.set("content-type", "text/html"); return r; };
  const bridge = filesBridge({ roots: { work: root }, writes: false }, 1, fetchImpl);
  const http = (await import("node:http")).default;
  const srv = http.createServer((req, res) => bridge(req, res, new URL(req.url, "http://x")));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r)); t.after(() => srv.close());
  assert.equal(await (await fetch(`http://127.0.0.1:${srv.address().port}/api/studio/files/page/work/p.html`)).text(), "<style>a{}</style>");
});

test("attributes are read and rewritten at their own place: a src inside a title is never the img's src", async () => {
  const { html } = await inlinePage(`<img title="tip src='wrong.png'" src="real.png">`, reader({ "real.png": "A", "wrong.png": "W" }));
  assert.equal(html, `<img title="tip src='wrong.png'" src="${A}">`);
});

test("comments and script bodies are never rewritten; a script's closing tag may carry a space", async () => {
  const page = `<!-- <img src="a.png"> --><script>const t = "<img src='a.png'>";</script ><img src="a.png">`;
  const { html } = await inlinePage(page, reader({ "a.png": "A" }));
  assert.equal(html, `<!-- <img src="a.png"> --><script>const t = "<img src='a.png'>";</script ><img src="${A}">`);
});

test("a long run of unclosed tags is read once, in linear time", () => {
  const t0 = Date.now(); scanTags("<div ".repeat(200000)); assert.ok(Date.now() - t0 < 1500, `${Date.now() - t0} ms`);
});

test("every copy counts against what may be added: one file named many times can't multiply the page past INLINE_OUTPUT_MAX", async () => {
  const big = new Uint8Array(INLINE_FILE_MAX - 1);
  const { html } = await inlinePage(`<img src="a.png">`.repeat(1000), reader({ "a.png": big }));
  assert.ok(html.length <= INLINE_OUTPUT_MAX + 1000 * 20, String(html.length));
  assert.ok(html.includes('<img src="a.png">'), "past the bound, the rest stay references");
});

test("an alternate, disabled or integrity-pinned stylesheet stays a link; a deferred, async, module or pinned script stays external", async () => {
  const r = reader({ "s.css": "a{}", "a.js": "x()" });
  for (const tag of [`<link rel="alternate stylesheet" href="s.css">`, `<link rel="stylesheet" disabled href="s.css">`, `<link rel="stylesheet" href="s.css" integrity="sha384-x">`,
    `<script defer src="a.js"></script>`, `<script async src="a.js"></script>`, `<script type="module" src="a.js"></script>`, `<script src="a.js" integrity="sha384-x"></script>`])
    assert.equal((await inlinePage(tag, r)).html, tag, tag);
  assert.equal((await inlinePage(`<script src="a.js" data-x="1"></script>`, r)).html, `<script data-x="1">x()</script>`, "a classic script inlines, its other attributes kept");
});

test("a stylesheet's reference left as written is rebased onto the stylesheet's folder; an SVG reference with a fragment stays", async () => {
  const { html } = await inlinePage(`<link rel="stylesheet" href="css/site.css">`, reader({ "css/site.css": "a{background:url(missing.png)} b{mask:url(icons.svg#m)}", "css/icons.svg": "<svg/>" }));
  assert.equal(html, `<style>a{background:url("css/missing.png")} b{mask:url("css/icons.svg#m")}</style>`);
});

test("an img's style url() inlines; a srcset's data: URL keeps its comma; an entity in a kept URL is escaped once", async () => {
  const r = reader({ "a.png": "A", "b.png": "A" });
  assert.equal((await inlinePage(`<img style="background:url(a.png)">`, r)).html, `<img style="background:url(&quot;${A}&quot;)">`);
  assert.deepEqual(srcsetCandidates("data:image/png;base64,AAAA 1x, b.png 2x"), [{ url: "data:image/png;base64,AAAA", desc: "1x" }, { url: "b.png", desc: "2x" }]);
  assert.deepEqual(srcsetCandidates("a.png 1x,b.png 2x"), [{ url: "a.png", desc: "1x" }, { url: "b.png", desc: "2x" }]);
  assert.equal((await inlinePage(`<img srcset="data:image/png;base64,AAAA 1x, b.png 2x">`, r)).html, `<img srcset="data:image/png;base64,AAAA 1x, ${A} 2x">`);
  const kept = `<div style="background:url(https://cdn.example/a.png?x=1&amp;y=2), url(a.png)">`;
  assert.equal((await inlinePage(kept, r)).html, `<div style="background:url(https://cdn.example/a.png?x=1&amp;y=2), url(&quot;${A}&quot;)">`);
});

// Each scan looks at a character a bounded number of times: 200k characters well inside a second (a quadratic scan takes many seconds here).
const quick = async (label, f) => { const t0 = Date.now(); await f(); const ms = Date.now() - t0; assert.ok(ms < 1000, `${label}: ${ms} ms`); };
test("a stylesheet's url( followed by a long run of spaces, and a srcset URL ending in a long run of commas, are read in linear time", async () => {
  await quick("css spaces", () => inlinePage(`<style>a{b:url(${" ".repeat(200000)}</style>`, reader({})));
  await quick("css url(url(", () => inlinePage(`<style>${'url("'.repeat(40000)}</style>`, reader({})));
  await quick("linked css", () => inlinePage(`<link rel="stylesheet" href="s.css">`, reader({ "s.css": `a{b:url(${" ".repeat(200000)}` })));
  await quick("srcset commas", () => inlinePage(`<img srcset="a.png${",".repeat(200000)}x">`, reader({ "a.png": "A" })));
  await quick("comments", () => inlinePage("<!-- -->".repeat(100000), reader({})));
});

test("a url( inside a CSS string or comment is the CSS's text, never a reference", async () => {
  assert.deepEqual(cssUrlSpans(`a{content:"url(a.png)"} /* url(a.png) */ b{c:url( 'a.png' )}`).map((u) => u.ref), ["a.png"]);
  assert.equal((await inlinePage(`<style>a{content:"url(a.png)"}</style>`, reader({ "a.png": "A" }))).html, `<style>a{content:"url(a.png)"}</style>`);
});

test("a script's end is found as a browser finds it: an escaped <script> inside <!-- … --> doesn't end it, and an end tag's quoted > doesn't end the tag", async () => {
  const r = reader({ "a.js": "x()" });
  const inert = `<script><!--<script></script><script src=a.js></script>--></script>`;
  assert.equal((await inlinePage(inert, r)).html, inert, "one inert script to a browser: nothing inlined into it");
  const endAttr = `</p a="><script src=a.js></script>">`;
  assert.equal((await inlinePage(endAttr, r)).html, endAttr, "inside an end tag's attribute: not a script");
  assert.equal((await inlinePage(`<!--><script src=a.js></script>`, r)).html, `<!--><script>x()</script>`, "<!--> is an empty comment");
  assert.equal((await inlinePage(`<!-- a --!><script src=a.js></script>`, r)).html, `<!-- a --!><script>x()</script>`, "--!> ends a comment");
});

test("a script whose text has <!-- or <script stays external: inline, it would change where the browser ends it", async () => {
  for (const js of ["var a = '<!--<script>';", "if (a <script) b()", "x = '<!--'"]) {
    const tag = `<script src="a.js"></script>`;
    assert.equal((await inlinePage(tag, reader({ "a.js": js }))).html, tag, js);
  }
});

test("a link with an id, title, event handler or a type other than text/css, and a script with an event handler, stay external", async () => {
  const r = reader({ "s.css": "a{}", "a.js": "x()" });
  for (const tag of [`<link rel="stylesheet" href="s.css" onload="go()">`, `<link rel="stylesheet" href="s.css" id="theme">`, `<link rel="stylesheet" href="s.css" title="Dark">`,
    `<link rel="stylesheet" href="s.css" type="text/plain">`, `<script src="a.js" onload="ready()"></script>`])
    assert.equal((await inlinePage(tag, r)).html, tag, tag);
  assert.equal((await inlinePage(`<link rel="stylesheet" type="text/css" href="s.css">`, r)).html, "<style>a{}</style>");
});

test("an image named past the budget is never encoded again for each reference, and an undecoded character reference is never read", async () => {
  let reads = 0; const big = new Uint8Array(INLINE_FILE_MAX - 1);
  await quick("16k refs", () => inlinePage(`<img src="a.png">`.repeat(16000), async (p) => { reads++; return p === "a.png" ? big : null; }));
  assert.equal(reads, 1);
  const asked = []; await inlinePage(`<img src="a&period;png"><img src="&sol;x.png">`, async (p) => { asked.push(p); return null; });
  assert.deepEqual(asked, []);
});

test("only an attribute's first copy is rewritten: a duplicate stays as the page wrote it", async () => {
  assert.equal((await inlinePage(`<img src="a.png" src="../b.png">`, reader({ "a.png": "A" }))).html, `<img src="${A}" src="../b.png">`);
  assert.equal((await inlinePage(`<script src="a.js" src="b.js"></script>`, reader({ "a.js": "x()" }))).html, `<script>x()</script>`, "a dropped src goes with its copy");
});

test("an attribute with a character reference this file doesn't decode is never rewritten, so a kept URL keeps it", async () => {
  const r = reader({ "a.png": "A" });
  for (const tag of [`<img srcset="a.png 1x, b.png?c=&copy; 2x">`, `<div style="background:url(a.png), url(b.png?c=&copy;)">`])
    assert.equal((await inlinePage(tag, r)).html, tag, tag);
  assert.equal((await inlinePage(`<img srcset="a.png 1x, b.png?c=&amp;d 2x">`, r)).html, `<img srcset="${A} 1x, b.png?c=&amp;d 2x">`, "a known one is decoded and written back");
});

test("a stylesheet linked many times is expanded once, and each link is still charged", async () => {
  let reads = 0; const css = `a{b:url(x.png)}${" ".repeat(200000)}`;
  await quick("2k links", () => inlinePage(`<link rel="stylesheet" href="s.css">`.repeat(2000), async (p) => { reads++; return p === "s.css" ? enc(css) : p === "x.png" ? enc("A") : null; }));
  assert.equal(reads, 2);
  const { html } = await inlinePage(`<link rel="stylesheet" href="s.css">`.repeat(40), reader({ "s.css": css, "x.png": "A" }));
  assert.ok(html.length <= 40 * 40 + INLINE_OUTPUT_MAX, String(html.length));
  assert.ok(html.includes(`<link rel="stylesheet" href="s.css">`), "past the budget, the rest stay links");
});

test("an expanded stylesheet is charged once: six copies of a large image that fit are inlined", async () => {
  const big = new Uint8Array(INLINE_FILE_MAX);
  const { html, inlined } = await inlinePage(`<link rel="stylesheet" href="s.css">`, reader({ "s.css": `a{b:${"url(a.png),".repeat(6)}none}`, "a.png": big }));
  assert.ok(html.startsWith("<style>"), "inlined"); assert.equal(inlined, 7);
});

test("a raw-text element's own style attribute inlines, its body untouched", async () => {
  assert.equal((await inlinePage(`<textarea style="background:url(a.png)"><img src="a.png"></textarea>`, reader({ "a.png": "A" }))).html,
    `<textarea style="background:url(&quot;${A}&quot;)"><img src="a.png"></textarea>`);
});

test("a stylesheet's rebased reference keeps its folder's encoding: themes%23dark stays a folder", async () => {
  const { html } = await inlinePage(`<link rel="stylesheet" href="themes%23dark/site.css">`, reader({ "themes#dark/site.css": "a{b:url(missing.png)}" }));
  assert.equal(html, `<style>a{b:url("themes%23dark/missing.png")}</style>`);
});

test("a crossorigin link or script stays external, and a page with a <base href> is left as it is", async () => {
  const r = reader({ "s.css": "a{}", "a.js": "x()", "a.png": "A" });
  for (const tag of [`<link rel="stylesheet" href="s.css" crossorigin>`, `<script src="a.js" crossorigin="anonymous"></script>`, `<base href="https://cdn.example/"><img src="a.png">`])
    assert.equal((await inlinePage(tag, r)).html, tag, tag);
});

test("inside a script's escape states only --> ends the escape; --!> doesn't (it ends a comment, not a script's escaped text)", async () => {
  const page = `<script><!--<script>--!></script><script src=a.js></script></script>`;
  assert.equal((await inlinePage(page, reader({ "a.js": "x()" }))).html, page);
});

test("an SVG named with a fragment stays as written by its decoded type: icons%2Esvg#mask too", async () => {
  const r = reader({ "icons.svg": "<svg/>", "s.css": "a{mask:url(icons%2Esvg#m)}" });
  const tag = `<div style="mask:url(icons%2Esvg#mask)">`;
  assert.equal((await inlinePage(tag, r)).html, tag);
  assert.equal((await inlinePage(`<link rel="stylesheet" href="s.css">`, r)).html, `<style>a{mask:url(icons%2Esvg#m)}</style>`);
  assert.equal((await inlinePage(`<img src="icons%2Esvg">`, r)).html, `<img src="data:image/svg+xml;base64,PHN2Zy8+">`, "no fragment: inlined as before");
});

test("a script or style element whose own body was inlined or rewritten keeps its style attribute as written: neither is drawn", async () => {
  const r = reader({ "app.js": "x()", "a.png": "A" });
  assert.equal((await inlinePage(`<script src="app.js" style="background:url(a.png)"></script>`, r)).html, `<script style="background:url(a.png)">x()</script>`);
  assert.equal((await inlinePage(`<style style="background:url(a.png)">b{c:url(a.png)}</style>`, r)).html, `<style style="background:url(a.png)">b{c:url("${A}")}</style>`);
});

test("an undecoded character reference is never read or rewritten in an img src, a stylesheet href or a script src either", async () => {
  const asked = [];
  const r = async (p) => { asked.push(p); return enc("x"); };   // would answer anything it's asked
  for (const tag of [`<img src="a&copy;.png">`, `<link rel="stylesheet" href="s&copy;.css">`, `<script src="a&copy;.js"></script>`])
    assert.equal((await inlinePage(tag, r)).html, tag, tag);
  assert.deepEqual(asked, [], "never read: inlineRef refuses the path");
});

// CodeRabbit review 6511698785 on #5536.
test("the read budget is checked before each read, and the reader is told what may still be read", async () => {
  const asked = [];
  const r = async (p, max) => { asked.push([p, max]); return new Uint8Array(Math.min(max, INLINE_FILE_MAX)); };
  const css = Array.from({ length: 20 }, (_, i) => `<link rel="stylesheet" href="s${i}.css">`).join("");
  await inlinePage(css, r);
  assert.ok(asked.length <= Math.ceil(2 * 1024 * 1024 / INLINE_FILE_MAX), `stops once the total is spent: ${asked.length} reads`);
  assert.ok(asked.every(([, max]) => max > 0 && max <= INLINE_FILE_MAX), JSON.stringify(asked.map((x) => x[1])));
});

test("a stylesheet's nonce goes onto its <style>; a CSS-escaped scheme is never rebased; a script with </script stays external", async () => {
  const r = reader({ "s.css": "a{}", "css/site.css": "a{b:url(\\68ttps://cdn.example/a.png)}", "raw.js": "x = String.raw`</script>`" });
  assert.equal((await inlinePage(`<link rel="stylesheet" nonce="YWJj" href="s.css">`, r)).html, `<style nonce="YWJj">a{}</style>`);
  // A relocated stylesheet with a CSS escape in a reference stays a link: rebasing can't keep what the escape means.
  assert.equal((await inlinePage(`<link rel="stylesheet" href="css/site.css">`, r)).html, `<link rel="stylesheet" href="css/site.css">`);
  const raw = `<script src="raw.js"></script>`;
  assert.equal((await inlinePage(raw, r)).html, raw);
});

test("an img with crossorigin keeps its src and srcset: it asked the browser to check it", async () => {
  const tag = `<img crossorigin="anonymous" src="a.png" srcset="a.png 2x">`;
  assert.equal((await inlinePage(tag, reader({ "a.png": "A" }))).html, tag);
});

test("the bridge sends a UTF-16 page, and a page with nothing inlined, as its original bytes", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-inline-bytes-"));
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<link rel="stylesheet" href="s.css">', "utf16le")]);
  const plainBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("<p>café</p>")]);
  fs.writeFileSync(path.join(root, "w.html"), utf16); fs.writeFileSync(path.join(root, "p.html"), plainBom); fs.writeFileSync(path.join(root, "s.css"), "a{}");
  const fetchImpl = async (u) => { const p = new URL(u).searchParams.get("path"); const b = fs.readFileSync(p);
    return new Response(b, { status: 200, headers: { "content-type": p.endsWith(".html") ? "text/html" : "text/css", "content-length": String(b.length) } }); };
  const bridge = filesBridge({ roots: { work: root }, writes: false }, 1, fetchImpl);
  const http = (await import("node:http")).default;
  const srv = http.createServer((req, res) => bridge(req, res, new URL(req.url, "http://x")));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r)); t.after(() => srv.close());
  const get = async (f) => Buffer.from(await (await fetch(`http://127.0.0.1:${srv.address().port}/api/studio/files/page/work/${f}`)).arrayBuffer());
  assert.ok((await get("w.html")).equals(utf16), "UTF-16: byte for byte, nothing rewritten");
  assert.ok((await get("p.html")).equals(plainBom), "nothing inlined: byte for byte, its BOM kept");
});

test("a viewer who leaves stops the assembly: no file read starts after their connection closes", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-inline-gone-"));
  const links = Array.from({ length: 20 }, (_, i) => `<link rel="stylesheet" href="s${i}.css">`).join("");
  fs.writeFileSync(path.join(root, "p.html"), links);
  for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(root, `s${i}.css`), `a${i}{}`);
  let left = 0; const started = [];
  const fetchImpl = async (u) => {
    const p = new URL(u).searchParams.get("path"), b = fs.readFileSync(p);
    if (p.endsWith(".css")) { started.push(Date.now()); await new Promise((r) => setTimeout(r, 50)); }
    return new Response(b, { status: 200, headers: { "content-type": p.endsWith(".html") ? "text/html" : "text/css", "content-length": String(b.length) } });
  };
  const bridge = filesBridge({ roots: { work: root }, writes: false }, 1, fetchImpl);
  const http = (await import("node:http")).default;
  const srv = http.createServer((req, res) => bridge(req, res, new URL(req.url, "http://x")));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r)); t.after(() => srv.close());
  const ac = new AbortController();
  setTimeout(() => { left = Date.now(); ac.abort(); }, 180);
  await fetch(`http://127.0.0.1:${srv.address().port}/api/studio/files/page/work/p.html`, { signal: ac.signal }).catch(() => {});
  await new Promise((r) => setTimeout(r, 1200));   // let anything still running finish
  assert.ok(left > 0 && started.length > 0, "it was assembling when the viewer left");
  assert.equal(started.filter((at) => at > left + 5).length, 0, `reads started after the viewer left: ${started.filter((at) => at > left + 5).length} of ${started.length}`);
});

const servePage = async (t, files, { delay = {}, headers = {}, timeoutMs = 300, assetType = "" } = {}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-inline-r6-"));
  for (const [f, b] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), b); }
  const started = [], aborted = [], cancelled = [];
  const fetchImpl = async (u, init = {}) => {
    const p = new URL(u).searchParams.get("path"), b = fs.readFileSync(p), name = path.relative(root, p);
    started.push([name, Date.now()]);
    // A header wait that ends early when the asker's signal aborts, as fetch's does.
    if (delay[name]) await new Promise((r, j) => { const tm = setTimeout(r, delay[name]);
      init.signal?.addEventListener("abort", () => { clearTimeout(tm); aborted.push(name); j(new Error("aborted")); }, { once: true }); });
    const type = p.endsWith(".html") ? "text/html" : assetType || (p.endsWith(".css") ? "text/css" : "application/octet-stream");
    const h = { "content-type": type, "content-length": String(b.length), ...(p.endsWith(".html") ? headers : {}) };
    // A body that stalls after its headers: it never ends, unless the reader gives up.
    if (delay[`${name}:body`]) return new Response(new ReadableStream({ start(c) { c.enqueue(b.subarray(0, 1)); }, cancel() { cancelled.push(name); } }), { status: 200, headers: h });
    return new Response(b, { status: 200, headers: h });
  };
  const bridge = filesBridge({ roots: { work: root }, writes: false }, 1, fetchImpl, { timeoutMs });
  const http = (await import("node:http")).default;
  const srv = http.createServer((req, res) => bridge(req, res, new URL(req.url, "http://x")));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r)); t.after(() => { srv.closeAllConnections?.(); srv.close(); });
  return { started, aborted, cancelled, url: (f) => `http://127.0.0.1:${srv.address().port}/api/studio/files/page/work/${f}` };
};

test("a page under its own Content Security Policy is left as it is: a meta policy, or a policy the file server sent", async (t) => {
  const r = reader({ "a.js": "go()", "s.css": "a{}", "a.png": "A" });
  for (const meta of [`<meta http-equiv="Content-Security-Policy" content="script-src 'unsafe-inline'">`, `<meta http-equiv=content-security-policy content="default-src 'self'">`]) {
    const page = `${meta}<script src="a.js"></script><link rel="stylesheet" href="s.css"><img src="a.png">`;
    assert.deepEqual(await inlinePage(page, r), { html: page, inlined: 0 });
  }
  const page = `<script src="a.js"></script>`;
  const s = await servePage(t, { "p.html": page, "q.html": page, "a.js": "go()" }, { headers: { "content-security-policy": "sandbox allow-scripts; script-src 'unsafe-inline'" } });
  assert.equal(await (await fetch(s.url("p.html"))).text(), page, "a header policy beyond the sandbox: as it came");
  const plain = await servePage(t, { "p.html": page, "a.js": "go()" }, { headers: { "content-security-policy": "sandbox allow-scripts" } });
  assert.equal(await (await fetch(plain.url("p.html"))).text(), `<script>go()</script>`, "the sandbox alone: inlined as before");
});

test("a rewritten page keeps its UTF-8 byte-order mark", async (t) => {
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const s = await servePage(t, { "p.html": Buffer.concat([bom, Buffer.from(`<p>café</p><link rel="stylesheet" href="s.css">`)]), "s.css": "a{}" });
  const got = Buffer.from(await (await fetch(s.url("p.html"))).arrayBuffer());
  assert.ok(got.equals(Buffer.concat([bom, Buffer.from("<p>café</p><style>a{}</style>")])), got.toString("hex").slice(0, 40));
});

test("a stylesheet whose nonce has a character reference this file doesn't decode stays a link", async () => {
  const tag = `<link rel="stylesheet" nonce="YW&plus;j" href="s.css">`;
  assert.equal((await inlinePage(tag, reader({ "s.css": "a{}" }))).html, tag);
});

test("a relocated stylesheet with an @import, an image-set or an escaped url( stays a link: its targets would move", async () => {
  for (const css of [`@import "theme.css";a{}`, `@import url(theme.css);a{}`, `a{b:image-set("a.png" 1x)}`, `a{b:\\75rl(img.png)}`, `a{b:url(im\\67.png)}`, `@\\69mport "t.css";`]) {
    const tag = `<link rel="stylesheet" href="css/site.css">`;
    assert.equal((await inlinePage(tag, reader({ "css/site.css": css, "css/img.png": "A", "css/a.png": "A" }))).html, tag, css);
  }
  // Beside the page, nothing moves: the same CSS inlines.
  assert.equal((await inlinePage(`<link rel="stylesheet" href="s.css">`, reader({ "s.css": `@import "theme.css";a{}` }))).html, `<style>@import "theme.css";a{}</style>`);
});

test("a viewer who left before the page's own answer came starts no file read", async (t) => {
  const links = Array.from({ length: 5 }, (_, i) => `<link rel="stylesheet" href="s${i}.css">`).join("");
  const files = { "p.html": links }; for (let i = 0; i < 5; i++) files[`s${i}.css`] = `a${i}{}`;
  const s = await servePage(t, files, { delay: { "p.html": 200 } });
  const ac = new AbortController(); setTimeout(() => ac.abort(), 60);
  await fetch(s.url("p.html"), { signal: ac.signal }).catch(() => {});
  await new Promise((r) => setTimeout(r, 600));
  assert.deepEqual(s.started.map(([n]) => n), ["p.html"]);
});

test("a body that stalls is given up at the page's deadline: a stylesheet stays a link, a page answers 503", async (t) => {
  const s = await servePage(t, { "p.html": `<link rel="stylesheet" href="s.css">`, "s.css": "a{}" }, { delay: { "s.css:body": 1 } });
  const t0 = Date.now(); const res = await fetch(s.url("p.html"), { signal: AbortSignal.timeout(3000) });
  assert.equal(await res.text(), `<link rel="stylesheet" href="s.css">`); assert.ok(Date.now() - t0 < 2000, `${Date.now() - t0} ms`);
  const q = await servePage(t, { "p.html": `<p>x</p>` }, { delay: { "p.html:body": 1 } });
  const res2 = await fetch(q.url("p.html"), { signal: AbortSignal.timeout(3000) });
  assert.equal(res2.status, 503);
});

test("a meta whose http-equiv has a reference this file doesn't decode (&#99 with no semicolon) is taken as a policy: the page is left as it is", async () => {
  const page = `<meta http-equiv="&#99ontent-security-policy" content="script-src 'unsafe-inline'"><script src="a.js"></script>`;
  assert.deepEqual(await inlinePage(page, reader({ "a.js": "go()" })), { html: page, inlined: 0 });
});

test("a file's header wait is bounded by what's left of the page's deadline, and ends when the viewer leaves", async (t) => {
  const page = `<link rel="stylesheet" href="s0.css"><link rel="stylesheet" href="s1.css">`;
  const s = await servePage(t, { "p.html": page, "s0.css": "a{}", "s1.css": "b{}" }, { delay: { "s0.css": 200, "s1.css": 200 } });
  const t0 = Date.now(); const got = await (await fetch(s.url("p.html"))).text(); const ms = Date.now() - t0;
  assert.equal(got, `<style>a{}</style><link rel="stylesheet" href="s1.css">`, "the second file's wait passed the deadline: it stays a link");
  assert.ok(ms < 380, `answered by the deadline: ${ms} ms`);
  assert.deepEqual(s.aborted, ["s1.css"], "the late wait was ended, not left running");
  const v = await servePage(t, { "p.html": `<link rel="stylesheet" href="s0.css">`, "s0.css": "a{}" }, { delay: { "s0.css": 2000 }, timeoutMs: 5000 });
  const ac = new AbortController(); setTimeout(() => ac.abort(), 100);
  await fetch(v.url("p.html"), { signal: ac.signal }).catch(() => {});
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(v.aborted, ["s0.css"], "the viewer left: the wait for the file was ended");
});

test("a stylesheet or script whose own encoding isn't UTF-8 (or can't be told) stays a link; a UTF-8 BOM is taken off as the browser does", async () => {
  const latin = Buffer.from([0x61, 0x7b, 0x63, 0x6f, 0x6e, 0x74, 0x65, 0x6e, 0x74, 0x3a, 0x22, 0xe9, 0x22, 0x7d]);   // a{content:"é"} in Latin-1
  const r = reader({ "l.css": latin, "c.css": `@charset "iso-8859-1";a{}`, "u.css": `@charset "UTF-8";a{}`, "w.js": "go()",
    "b.css": Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("a{}")]), "b.js": Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("go()")]),
    "x.js": Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("go()", "utf16le")]) });
  for (const tag of [`<link rel="stylesheet" href="l.css">`, `<link rel="stylesheet" href="c.css">`, `<script charset="windows-1252" src="w.js"></script>`, `<script src="x.js"></script>`])
    assert.equal((await inlinePage(tag, r)).html, tag, tag);
  assert.equal((await inlinePage(`<link rel="stylesheet" href="u.css">`, r)).html, `<style>@charset "UTF-8";a{}</style>`, "declared UTF-8: inlined");
  assert.equal((await inlinePage(`<script charset="utf-8" src="w.js"></script>`, r)).html, `<script charset="utf-8">go()</script>`);
  assert.equal((await inlinePage(`<link rel="stylesheet" href="b.css">`, r)).html, `<style>a{}</style>`, "the BOM is not a character of the CSS");
  assert.equal((await inlinePage(`<script src="b.js"></script>`, r)).html, `<script>go()</script>`);
});

test("the bridge leaves a file whose answer names another charset as a reference", async (t) => {
  const s = await servePage(t, { "p.html": `<link rel="stylesheet" href="s.css">`, "s.css": "a{}" }, { headers: {} });
  assert.equal(await (await fetch(s.url("p.html"))).text(), `<style>a{}</style>`, "no charset named: inlined");
  const q = await servePage(t, { "p.html": `<link rel="stylesheet" href="s.css">`, "s.css": "a{}" }, { assetType: "text/css; charset=iso-8859-1" });
  assert.equal(await (await fetch(q.url("p.html"))).text(), `<link rel="stylesheet" href="s.css">`);
});

test("an import map or speculation rules given by src stays external: the browser ignores them there, so inlined they'd take effect", async () => {
  const r = reader({ "m.js": `{"imports":{"x":"/y.js"}}`, "a.js": "go()" });
  for (const tag of [`<script type="importmap" src="m.js"></script>`, `<script type="speculationrules" src="m.js"></script>`, `<script type=" ImportMap " src="m.js"></script>`])
    assert.equal((await inlinePage(tag, r)).html, tag, tag);
  assert.equal((await inlinePage(`<script type="text/javascript" src="a.js"></script>`, r)).html, `<script type="text/javascript">go()</script>`, "a classic script still is");
});

test("a file body still coming when the viewer leaves is given up then, not at the page's deadline", async (t) => {
  const s = await servePage(t, { "p.html": `<link rel="stylesheet" href="s.css">`, "s.css": "a{}" }, { delay: { "s.css:body": 1 }, timeoutMs: 5000 });
  const ac = new AbortController(); setTimeout(() => ac.abort(), 150);
  await fetch(s.url("p.html"), { signal: ac.signal }).catch(() => {});
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(s.cancelled, ["s.css"], "the stalled body was cancelled when the viewer left, well before the 5 s deadline");
});

test("readBounded gives up a body when its signal aborts (its stream cancelled), as at its deadline", async () => {
  let cancelled = false;
  const res = { body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1])); }, cancel() { cancelled = true; } }) };
  const ac = new AbortController(); setTimeout(() => ac.abort(), 50);
  const t0 = Date.now();
  assert.equal(await readBounded(res, 10, Date.now() + 5000, ac.signal), null);
  assert.ok(Date.now() - t0 < 1000, "not held to the deadline"); assert.equal(cancelled, true);
  const pre = new AbortController(); pre.abort();
  assert.equal(await readBounded({ body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1])); } }) }, 10, Infinity, pre.signal), null, "already aborted: nothing read");
});
