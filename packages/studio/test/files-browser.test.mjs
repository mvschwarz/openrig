// Files: one browser. The sidebar lists only the top-level places; the main area is the browser with a
// breadcrumb; a file opens in the main area or beside it for a quick look. Only what the host reads is shown.
// (The browser behaviour, in place, is test/browser/files.mjs.)
import test from "node:test";
import assert from "node:assert/strict";
import { toHtml } from "./browser/tpl-string.mjs";
import { sizeWords, table, sidebarTpl, crumbsTpl, FWORDS, KIND, pageTpl, pageUrl } from "../web/places/files/index.mjs";
import { filesBridge } from "../server/host.mjs";

const href = ({ file, peek }) => `/files/${file.root}${file.path ? `/${file.path}` : ""}${peek?.file ? `?peek=file:${peek.file.root}:${peek.file.path}` : ""}`;
const ctx = { href, workspace: "harbor-box", store: { get: () => null, set() {} } };

test("sizes in words: B, KB, MB, GB; unknown is empty, never 0", () => {
  assert.deepEqual([0, 812, 3174, 11_674, 43_830_000, 137_438_953_472, 1_300_000_000].map(sizeWords), ["0 B", "812 B", "3.1 KB", "11.4 KB", "41.8 MB", "128 GB", "1.2 GB"]);
  assert.equal(sizeWords(undefined), ""); assert.equal(sizeWords(-1), ""); assert.equal(sizeWords("12"), "");
});

test("the rows are the kit's table; Changed and Size only when some row has them (a folder's own aren't read)", () => {
  const h = toHtml(table([{ name: "flow", dir: true, href: "/files/work/flow" }, { name: "notes.md", dir: false, href: "/files/work?peek=file:work:notes.md", size: "3.1 KB", changed: "Today, 5:52 AM", look: true }]));
  assert.match(h, /<table class="or-table fl-table"><thead><tr><th scope="col">Name<\/th><th scope="col" class="fl-changed">Changed<\/th><th scope="col" class="num">Size<\/th><\/tr><\/thead>/);
  assert.match(h, /<a class="fl-name" href="\/files\/work\/flow">.*<span>flow<\/span><\/a><\/td><td class="muted nowrap fl-changed"><\/td><td class="num muted nowrap"><\/td>/s);
  assert.match(h, /<a class="fl-name" href="\/files\/work\?peek=file:work:notes\.md" title="Quick look at notes\.md">/);
  assert.doesNotMatch(h, /Changed by|CHANGED BY/i, "who changed a file isn't read, so there's no such column");
  const roots = toHtml(table([{ name: "work", dir: true, href: "/files/work" }]));
  assert.doesNotMatch(roots, /Changed|Size/);
});

test("the sidebar: Pinned (when any), then Locations: this location with its shared folders; no folder's contents", () => {
  const h = toHtml(sidebarTpl({ roots: [{ id: "work", name: "work" }, { id: "media" }] }, { root: "work", path: "docs" }, ctx));
  assert.doesNotMatch(h, /Pinned/);
  assert.match(h, /<h3 class="or-tree-head">Locations<\/h3><div class="or-tree-row" data-level="0" data-key="here"><a class="or-tree-item" href="\/files">.*<b>harbor-box<\/b><\/span>/s);
  assert.match(h, /data-key="root:work"><a class="or-tree-item" href="\/files\/work" aria-current="true">/);
  assert.match(h, /data-key="root:media"><a class="or-tree-item" href="\/files\/media">/);
  const pinned = toHtml(sidebarTpl({ roots: [] }, { root: "work", path: "docs" }, { ...ctx, store: { get: (k) => (k === "files:pins" ? [{ root: "work", path: "docs" }] : null), set() {} } }));
  assert.match(pinned, /<h3 class="or-tree-head">Pinned<\/h3><div class="or-tree-row" data-level="0" data-key="pin:work:docs"><a class="or-tree-item" href="\/files\/work\/docs" aria-current="page">.*<b>docs<\/b><\/span><span class="or-tree-meta">work<\/span>/s);
  assert.match(toHtml(sidebarTpl({ ok: false, why: "No folders are shared on this machine." }, { root: "", path: "" }, ctx)), /No folders are shared on this machine\./);
});

test("the breadcrumb: location · kind, the shared folder, each folder; the last is the current page", () => {
  const h = toHtml(crumbsTpl(ctx, "work", ["docs", "plans"]));
  assert.match(h, /<nav class="or-crumbs fl-crumbs" aria-label="Where"><ol><li><a href="\/files">harbor-box<\/a><\/li><li><a href="\/files\/work">work<\/a><\/li><li><a href="\/files\/work\/docs">docs<\/a><\/li><li><span aria-current="page">plans<\/span><\/li><\/ol><\/nav>/);
  assert.match(toHtml(crumbsTpl(ctx, "", [])), /<li><span aria-current="page">harbor-box<\/span><\/li><\/ol>/);
  assert.equal(FWORDS.counts(2, 6), "2 folders, 6 files"); assert.equal(FWORDS.counts(0, 1), "1 file"); assert.equal(FWORDS.counts(0, 0), "");
});

test("the host passes a file's last change (studio-host's mtime) as 'changed'; none when it isn't given", async () => {
  const cfg = { roots: { work: "/tmp/harbor-work" } };
  const up = async () => new Response(JSON.stringify({ ok: true, dirs: [{ name: "flow" }], files: [{ name: "a.md", size: 12, mtime: Date.UTC(2026, 11, 3, 9, 21) }, { name: "b.md", size: 3 }] }));
  const bridge = filesBridge(cfg, 1, up);
  let body = "";
  const res = { writeHead() {}, setHeader() {}, end(b) { body = String(b ?? ""); } };
  await bridge({ headers: {} }, res, new URL("http://x/api/studio/files/tree?root=work&path="));
  assert.deepEqual(JSON.parse(body).entries, [{ name: "flow", dir: true }, { name: "a.md", dir: false, size: 12, changed: "2026-12-03T09:21:00.000Z" }, { name: "b.md", dir: false, size: 3 }]);
});

test("a web page a team made shows as the page in a sandboxed frame (its scripts, never same-origin), with Open the page and its source one click away", () => {
  assert.equal(KIND("project/booking.html"), "page"); assert.equal(KIND("a/INDEX.HTM"), "page"); assert.equal(KIND("a/site.css"), "text");
  for (const f of ["a/take.mp3", "a/take.M4A", "a/take.wav", "a/take.ogg", "a/take.flac"]) assert.equal(KIND(f), "audio", f);
  const h = toHtml(pageTpl("booking.html", "/api/studio/files/raw?root=work&path=booking.html", '<h1>Bikes</h1><script>alert(1)</script>'));
  assert.match(h, /<iframe title="booking\.html" src="\/api\/studio\/files\/raw\?root=work&amp;path=booking\.html" sandbox="allow-scripts allow-forms allow-modals" referrerpolicy="no-referrer"/);
  assert.doesNotMatch(h, /allow-same-origin/, "never both: a page's scripts never run as Studio");
  assert.match(h, /<a class="or-link" href="\/api\/studio\/files\/raw\?root=work&amp;path=booking\.html" target="_blank" rel="noopener">Open the page/);
  assert.match(h, /<details><summary>Show the source<\/summary><pre[^>]*>&lt;h1&gt;Bikes&lt;\/h1&gt;&lt;script&gt;/, "the source is text, never markup");
  assert.doesNotMatch(h, /<script>/);
  assert.match(toHtml(pageTpl("p.html", "/x", "<p>", true)), /Showing the start of this file\./);
  // In the side viewer (compact) its head offers Open full, so the page offers no second way out; the source stays.
  const side = toHtml(pageTpl("p.html", "/x", "<p>", false, { compact: true }));
  assert.doesNotMatch(side, /Open the page/); assert.match(side, /Show the source/); assert.match(side, /<iframe title="p\.html"/);
});

test("the raw route opens a page or picture sandboxed when the file server sends no policy, and keeps one it sends", async (t) => {
  const http = await import("node:http");
  const serve = async (headers) => {
    const bridge = filesBridge({ roots: { work: "/synthetic" } }, 1, async () => new Response("<p>hi</p>", { status: 200, headers }));
    const s = http.createServer((req, res) => bridge(req, res, new URL(req.url, "http://fixture"))); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
    return (p) => fetch(`http://127.0.0.1:${s.address().port}/api/studio/files/raw?root=work&path=${p}`);
  };
  const bare = await serve({ "content-type": "text/html" });
  assert.equal((await bare("booking.html")).headers.get("content-security-policy"), "sandbox");
  assert.equal((await bare("logo.svg")).headers.get("content-security-policy"), "sandbox");
  assert.doesNotMatch((await bare("notes.txt")).headers.get("content-security-policy") ?? "", /^sandbox/, "other files keep Studio's own policy");
  const own = await serve({ "content-type": "text/html", "content-security-policy": "sandbox allow-scripts" });
  // A page whose scripts run gets its forms too, or a form with a preventDefault submit listener does nothing.
  assert.equal((await own("booking.html")).headers.get("content-security-policy"), "sandbox allow-scripts allow-forms allow-modals");
  const svg = await serve({ "content-type": "image/svg+xml", "content-security-policy": "sandbox allow-scripts" });
  assert.equal((await svg("logo.svg")).headers.get("content-security-policy"), "sandbox allow-scripts", "a picture gets no forms");
});

test("formsWithScripts: forms only where scripts already run; plain sandbox and other directives as they are", async () => {
  const { formsWithScripts } = await import("../server/host.mjs");
  assert.equal(formsWithScripts("sandbox allow-scripts"), "sandbox allow-scripts allow-forms allow-modals", "forms, and print (allow-modals)");
  assert.equal(formsWithScripts("sandbox"), "sandbox");
  assert.equal(formsWithScripts("sandbox allow-scripts allow-forms"), "sandbox allow-scripts allow-forms allow-modals");
  assert.equal(formsWithScripts("sandbox allow-scripts allow-forms allow-modals"), "sandbox allow-scripts allow-forms allow-modals");
  assert.equal(formsWithScripts("default-src 'none'; sandbox allow-scripts"), "default-src 'none'; sandbox allow-scripts allow-forms allow-modals");
  assert.equal(formsWithScripts("default-src 'self'"), "default-src 'self'");
});

// A team's result was index.html + style.css + app.js. Opened from raw?root=…&path=…, its
// relative links resolved to /api/studio/files/style.css (404): unstyled, scripts dead, and its form went to raw?name=… (404 outside_files).
// Open the page now uses page/<root>/<path>, where those links land beside the page, served the same way as raw.
test("a page opens at its own address: its relative style.css and app.js load beside it, sandboxed like raw; a form's query is ignored", async (t) => {
  const http = await import("node:http");
  const asked = [];
  const bridge = filesBridge({ roots: { "seed-swap": "/synthetic/seed-swap" } }, 1, async (u) => {
    const p = new URL(u).searchParams.get("path"); asked.push(p);
    const type = p.endsWith(".css") ? "text/css" : p.endsWith(".js") ? "text/javascript" : "text/html";
    return new Response(`/* ${p} */`, { status: 200, headers: { "content-type": type, ...(type === "text/html" ? { "content-security-policy": "sandbox allow-scripts" } : {}) } });
  });
  const s = http.createServer((req, res) => bridge(req, res, new URL(req.url, "http://fixture"))); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  const base = `http://127.0.0.1:${s.address().port}`;
  const href = pageUrl("seed-swap", "index.html");
  assert.equal(href, "/api/studio/files/page/seed-swap/index.html");
  const page = await fetch(base + href);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("content-security-policy"), "sandbox allow-scripts allow-forms allow-modals", "the same policy raw gives a page");
  for (const rel of ["style.css", "app.js", "img/a b.png"]) {
    const r = await fetch(new URL(rel, base + href));   // the browser's own resolution of the page's relative links
    assert.equal(r.status, 200, rel); await r.arrayBuffer();
  }
  const form = await fetch(new URL("?name=Ari&seeds=3", base + href));   // a form with no action, submitting to itself
  assert.equal(form.status, 200); await form.arrayBuffer();
  assert.deepEqual(asked.map((p) => p.split("/").slice(-2).join("/")), ["seed-swap/index.html", "seed-swap/style.css", "seed-swap/app.js", "img/a b.png", "seed-swap/index.html"]);
  for (const bad of ["/api/studio/files/page/seed-swap/..%2F..%2Fetc/passwd", "/api/studio/files/page/nope/index.html", "/api/studio/files/page/seed-swap/%E0%A4%A",
    "/api/studio/files/page/constructor/x", "/api/studio/files/raw?root=__proto__&path=x", "/api/studio/files/raw?root=toString&path=x"]) {
    const r = await fetch(base + bad); assert.equal(r.status, 404, bad); await r.arrayBuffer();
  }
  assert.match(toHtml(pageTpl("index.html", href, "<p>")), /<a class="or-link" href="\/api\/studio\/files\/page\/seed-swap\/index\.html" target="_blank" rel="noopener">Open the page/);
  const fs = await import("node:fs");
  assert.match(fs.readFileSync(new URL("../web/places/files/index.mjs", import.meta.url), "utf8"), /draw\(el, pageTpl\(name, pageUrl\(root, path\)/, "Files' page view opens the page at its own address");
});

// A Press page written on a paired machine links that machine's own folders by their plain names (/files/team-x/…). On a Studio that
// reads that machine, the plain name is the folder of that name on the ONE paired machine that shares it.
test("a plain folder name this Studio doesn't share opens the paired machine's folder of that name, never a guess", async () => {
  const { pairedRootOf } = await import("../web/places/files/index.mjs");
  const fake = (/** @type {any} */ answers) => ({ api: async (/** @type {string} */ u) => (u in answers ? answers[u] : { ok: false, status: 404 }) });
  const machines = (ids) => ({ "/api/places/machines/": { machines: ids.map((id) => ({ id, name: id })) } });
  const roots = (id, names) => ({ [`/api/places/machinefiles/${id}/roots`]: { roots: names.map((n) => ({ id: `m:${id}:${n}`, name: n })) } });
  const none = { "/api/studio/files/roots": { roots: [] } };
  // This Studio has no folders of its own; the paired machine shares that folder.
  assert.equal(await pairedRootOf(fake({ ...none, ...machines(["station-b-host"]), ...roots("station-b-host", ["workspace", "team-x"]) }), "team-x"), "m:station-b-host:team-x");
  // A Studio with no Files at all (its explicit none) reads the same way.
  assert.equal(await pairedRootOf(fake({ "/api/studio/files/roots": { ok: false, none: true }, ...machines(["station-b-host"]), ...roots("station-b-host", ["team-x"]) }), "team-x"), "m:station-b-host:team-x");
  // This Studio shares it: its own, never a paired machine's.
  assert.equal(await pairedRootOf(fake({ "/api/studio/files/roots": { roots: [{ id: "team-x", name: "team-x" }] }, ...machines(["station-b-host"]), ...roots("station-b-host", ["team-x"]) }), "team-x"), null);
  // Its own folder known by that name under another id: still its own.
  assert.equal(await pairedRootOf(fake({ "/api/studio/files/roots": { roots: [{ id: "r1", name: "team-x" }] }, ...machines(["station-b-host"]), ...roots("station-b-host", ["team-x"]) }), "team-x"), null);
  // Two machines share a folder of that name: not a guess.
  assert.equal(await pairedRootOf(fake({ ...none, ...machines(["a", "b"]), ...roots("a", ["drafts"]), ...roots("b", ["drafts"]) }), "drafts"), null);
  // No paired machine shares it; no machines; a machine's own root id; its own list unreadable (a 503): nothing.
  assert.equal(await pairedRootOf(fake({ ...none, ...machines(["station-b-host"]), ...roots("station-b-host", ["workspace"]) }), "team-notes"), null);
  assert.equal(await pairedRootOf(fake({ ...none, "/api/places/machines/": { machines: [] } }), "team-x"), null);
  assert.equal(await pairedRootOf(fake({}), "m:station-b-host:team-x"), null);
  assert.equal(await pairedRootOf(fake({ "/api/studio/files/roots": { ok: false, status: 503 }, ...machines(["station-b-host"]), ...roots("station-b-host", ["team-x"]) }), "team-x"), null);
  // One machine unreachable, the other shares it: that one.
  assert.equal(await pairedRootOf(fake({ ...none, ...machines(["a", "b"]), "/api/places/machinefiles/a/roots": { ok: false, status: 503 }, ...roots("b", ["team-x"]) }), "team-x"), "m:b:team-x");
});

test("the Files page asks paired machines for a plain folder name only after this Studio's own answer says it isn't here", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../web/places/files/index.mjs", import.meta.url), "utf8");
  const at = src.indexOf('const folder = await ctx.api(filesUrl("tree", root, path)'), hook = src.indexOf("pairedRootOf(ctx, root, signal)", at);
  assert.ok(at > 0 && hook > at, "after the tree read");
  assert.match(src.slice(at, hook), /if \(!mr && folder\?\.ok === false && folder\.status === 404\)/);
  // It goes there through the shell, in place of this address, never by drawing the other folder under this one.
  assert.match(src.slice(hook, hook + 200), /if \(alt\) \{ ctx\.go\(ctx\.href\(\{ file: \{ root: alt, path \} \}\), \{ replace: true \}\); return; \}/);
  assert.doesNotMatch(src, /replaceState/);
});
