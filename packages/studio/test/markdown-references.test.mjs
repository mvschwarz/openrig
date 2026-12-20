import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { resolveFileReference } from "../server/file-reference.mjs";
import { createHost, filesBridge, registeredApps } from "../server/host.mjs";
import { markdown } from "../web/shell/markdown.mjs";
import { handle as home } from "../server/places/home.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";
function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "markdown-qa-"));
  t.after(() => { _closeStores(); _resetAgents(); fs.rmSync(tmp, { recursive: true, force: true }); });
  const work = path.join(tmp, "work"), assets = path.join(tmp, "assets"), outside = path.join(tmp, "outside");
  for (const d of [work, assets, outside, path.join(work, "docs"), path.join(work, "briefings")]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(work, "docs/guide.md"), "# Guide"); fs.writeFileSync(path.join(work, "root.md"), "# Root");
  fs.writeFileSync(path.join(assets, "diagram.png"), "synthetic image"); fs.writeFileSync(path.join(outside, "private.txt"), "outside synthetic control");
  fs.symlinkSync(outside, path.join(work, "escape"));
  const roots = { work, assets }, calls = [];
  const ctx = { href: ({ file, agent, peek }) => file ? `/files/${file.root}/${file.path}` : `/agents/${agent}?peek=${encodeURIComponent(`file:${peek.file.root}:${peek.file.path}`)}`,
    api: async (url) => { calls.push(url); const u = new URL(url, "http://fixture"); const file = resolveFileReference(roots, u.searchParams.get("target"), { root: u.searchParams.get("root"), path: u.searchParams.get("path") }); return file ? { file } : { ok: false, status: 404 }; } };
  return { tmp, roots, work, assets, outside, ctx, calls };
}
test("references resolve beside the current file, can walk upward within its root, and never escape it", (t) => {
  const f = fixture(t), r = (target) => resolveFileReference(f.roots, target, { root: "work", path: "docs/guide.md" });
  assert.deepEqual(r("../root.md"), { root: "work", path: "root.md" });
  assert.deepEqual(r("guide.md"), { root: "work", path: "docs/guide.md" });
  for (const target of ["../../outside/private.txt", "%2e%2e/%2e%2e/outside/private.txt", path.join(f.outside, "private.txt"), "../missing.md", "bad%XX", "//evil.invalid/file", "javascript:alert(1)"]) assert.equal(r(target), null, target);
});
test("symlinks out of the root are unavailable; an explicit absolute reference into another configured root works", (t) => {
  const f = fixture(t);
  for (const target of ["escape/private.txt", path.join(f.work, "escape/private.txt")]) assert.equal(resolveFileReference(f.roots, target), null);
  assert.deepEqual(resolveFileReference(f.roots, path.join(f.assets, "diagram.png")), { root: "assets", path: "diagram.png" });
  assert.equal(resolveFileReference(f.roots, "../assets/diagram.png", { root: "work" }), null);
  assert.deepEqual(resolveFileReference(f.roots, "root.md:15", { root: "work" }), { root: "work", path: "root.md" });
});
test("file anchors resolve to that file; a conversation-relative anchor cannot invent a root file", (t) => {
  const f = fixture(t);
  assert.deepEqual(resolveFileReference(f.roots, "#guide", { root: "work", path: "docs/guide.md" }), { root: "work", path: "docs/guide.md" });
  assert.equal(resolveFileReference(f.roots, "#guide"), null);
});
test("a folder cannot become a file link or quick-view target", async (t) => {
  const f = fixture(t);
  assert.equal(resolveFileReference(f.roots, "docs", { root: "work" }), null);
  assert.equal(resolveFileReference(f.roots, f.work), null);
  const html = await markdown('[Folder](docs)', { ctx: f.ctx });
  assert.match(html, /Folder <span class="gone">\(not available\)<\/span>/);
  assert.doesNotMatch(html, /href=/);
});
test("Markdown produces real headings, lists, code and scroll-contained GFM tables", async (t) => {
  const f = fixture(t);
  const html = await markdown("# Result\n\n- One\n- Two\n\n| A | B |\n|---|---|\n| `code` | **bold** |\n\n```js\n<script>not code</script>\n```", { ctx: f.ctx });
  assert.match(html, /<h1 id="result">Result<\/h1>/); assert.match(html, /<ul>/); assert.match(html, /<li>One<\/li>/);
  assert.match(html, /class="md-table"/); assert.match(html, /<table>/); assert.match(html, /<th>A<\/th>/); assert.match(html, /<code>code<\/code>/);
  assert.doesNotMatch(html, /<script>/); assert.match(html, /&lt;script&gt;/);
});
test("HTML, executable schemes, protocol-relative URLs and automatic image loads stay inert", async (t) => {
  const f = fixture(t);
  const src = '<script>globalThis.PWN=1</script>\n<img src=x onerror="globalThis.PWN=2">\n<svg onload="globalThis.PWN=3"></svg>\n\n[run](javascript:alert(1)) [entity](jav&#x61;script:alert(1)) [data](data:text/html,hi) [other](//evil.invalid/a) ![bad](https://evil.invalid/image.png)';
  const html = await markdown(src, { ctx: f.ctx });
  assert.doesNotMatch(html, /<(?:script|img|svg|iframe)\b/i);
  assert.doesNotMatch(html, /<[^>]+\son[a-z]+\s*=/i);
  assert.doesNotMatch(html, /href=["'](?:javascript|data):/i);
  assert.doesNotMatch(html, /href=["']\/\//i);
  assert.match(html, /&lt;script&gt;/); assert.match(html, /not available/);
  assert.match(html, /opens in a new tab/); // the external image is an explicit link, never an img request
});
test("external links get a new-tab cue and no availability fetch; local links open their resolved Files home", async (t) => {
  const f = fixture(t);
  const html = await markdown('[External](https://example.invalid/a?x=1&y=2) [Local](../root.md) [Missing](absent.md)', { ctx: f.ctx, file: { root: "work", path: "docs/guide.md" } });
  assert.match(html, /target="_blank" rel="noopener noreferrer"/); assert.match(html, /href="https:\/\/example.invalid\/a\?x=1&amp;y=2"/);
  assert.match(html, /href="\/files\/work\/root.md"/); assert.match(html, /Missing <span class="gone">\(not available\)<\/span>/);
  assert.equal(f.calls.length, 2);
});
test("conversation links use the workspace root and open the quick viewer through the supplied route", async (t) => {
  const f = fixture(t);
  const html = await markdown(`[Root](root.md) [Absolute](${path.join(f.work, "docs/guide.md")}:15)`, { ctx: f.ctx, toFile: (file) => f.ctx.href({ agent: "lead", peek: { file } }) });
  assert.match(html, /\/agents\/lead\?peek=file%3Awork%3Aroot.md/);
  assert.match(html, /file%3Awork%3Adocs%2Fguide.md/);
  assert.equal(html.includes(f.work), false);
});
test("duplicate link checks are shared within a render; an aborted render never returns partial HTML", async (t) => {
  const f = fixture(t), cache = new Map();
  await markdown('[One](root.md) [Two](root.md)', { ctx: f.ctx, cache });
  await markdown('[Three](root.md)', { ctx: f.ctx, cache }); assert.equal(f.calls.length, 1);
  const c = new AbortController(); c.abort(); assert.equal(await markdown('[One](root.md)', { ctx: f.ctx, signal: c.signal }), "");
});
test("the resolve route is guarded, GET-only, returns only an id/relative path and has a single unavailable response", async (t) => {
  const f = fixture(t); const cfg = { port: 0, origins: [], roots: f.roots, apps: [], owner: null, writes: true, daemon: "http://127.0.0.1:1", dataDir: path.join(f.tmp, "data") };
  const handler = await createHost(cfg, { files: filesBridge(cfg, 1), boxChat: { handle: async () => [200, { groups: [] }] } });
  const s = http.createServer(handler); await new Promise((r) => s.listen(0, "127.0.0.1", r)); cfg.port = s.address().port; t.after(() => s.close());
  const base = `http://127.0.0.1:${cfg.port}`, route = '/api/studio/files/resolve?target=root.md&root=work';
  assert.deepEqual(await (await fetch(base + route)).json(), { file: { root: "work", path: "root.md" } });
  for (const target of ["missing.md", "../outside/private.txt", path.join(f.outside, "private.txt")]) {
    const r = await fetch(base + '/api/studio/files/resolve?target=' + encodeURIComponent(target) + '&root=work'); assert.equal(r.status, 404); assert.deepEqual(await r.json(), { ok: false });
  }
  const foreignHost = await new Promise((resolve, reject) => { const rq = http.request(base + route, { headers: { host: "evil.invalid" } }, (r) => { r.resume(); resolve(r.statusCode); }); rq.on("error", reject); rq.end(); });
  assert.equal(foreignHost, 403);
  assert.equal((await fetch(base + route, { method: "POST", headers: { origin: base, "content-type": "application/json" }, body: '{}' })).status, 405);
});
test("Home file mentions use the same existence/root check while raw HTML remains data", async (t) => {
  const f = fixture(t), date = new Date().toISOString().slice(0, 10), id = date + "-r1";
  const edition = { schema: "openrig.studio-briefing.v1", id, date, revision: 1, kind: "daily", title: "QA fixture", author: "lead@fixture", writtenAt: new Date().toISOString(), sections: [{ id: "qa", workstream: "fixture", author: "lead@fixture", headline: '<script>unsafe</script>', done: '[Good](mention:1) [Missing](mention:2)', mentions: [{ kind: "file", target: "work:root.md", text: "Good" }, { kind: "file", target: "work:missing.md", text: "Missing" }] }] };
  fs.writeFileSync(path.join(f.work, "briefings", id + ".json"), JSON.stringify(edition));
  let body;
  const daemon = async (p) => ({ status: 200, body: p.startsWith('/api/team-operations/capabilities') ? { capabilities: { "needs-me.read": "supported" } } : p.startsWith('/api/attention') ? { items: [], sources: [{ source: "queue", state: "available" }] } : [] });
  // On the Press an old daily edition is its day's front page (an older piece); its mentions resolve when it's opened.
  await home({ method: "GET", url: `http://fixture/api/places/home/press/piece/${date}/front-page` }, {}, { path: `press/piece/${date}/front-page`, viewer: { owner: true, entityId: "maya" }, daemon, json: (_r, _c, b) => { body = b; }, cfg: { roots: f.roots, lead: "lead@fixture", daemonId: "fixture-1234", dataDir: path.join(f.tmp, "data"), home: { editions: { root: "work", path: "briefings" } } } });
  const e = body.older?.edition;
  assert.ok(e, 'fixture edition must be readable');
  assert.deepEqual(e.sections[0].mentions[0].resolved, { file: { root: "work", path: "root.md" } });
  assert.deepEqual(e.sections[0].mentions[1].resolved, { unavailable: true });
  assert.equal(e.sections[0].headline, '<script>unsafe</script>', 'content is data; the web renderer must escape it, verified in Chrome');
});

test("large documents bound availability reads and distinguish unchecked links from missing files", async (t) => {
  const f = fixture(t);
  const text = Array.from({ length: 130 }, (_, n) => `[File ${n}](missing-${n}.md)`).join(" ");
  const html = await markdown(text, { ctx: f.ctx });
  assert.equal(f.calls.length, 128);
  assert.match(html, /File 129 <span class="gone">\(not linked\)<\/span>/);
});

test("Apps uses the SDK catalog while providers stay pinned, with extension precedence and honest missing/unreadable state", (t) => {
  const f = fixture(t), studio = path.join(f.tmp, "studio"), catalog = path.join(studio, "catalog"), providers = path.join(f.tmp, "providers-only");
  for (const d of [path.join(catalog, "apps/shipped"), path.join(catalog, "apps/custom"), path.join(catalog, "apps/bad"), path.join(studio, "extensions/apps/custom"), providers]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(studio, "studio.json"), JSON.stringify({ appsRoot: "catalog", apps: ["shipped", "custom", "missing", "bad"] }));
  fs.writeFileSync(path.join(catalog, "apps/shipped/app.json"), JSON.stringify({ name: "Shipped", surface: { path: "/surfaces/shipped.html" } }));
  fs.writeFileSync(path.join(catalog, "apps/custom/app.json"), JSON.stringify({ name: "Old custom" }));
  fs.writeFileSync(path.join(studio, "extensions/apps/custom/app.json"), JSON.stringify({ name: "Current custom" }));
  fs.writeFileSync(path.join(catalog, "apps/bad/app.json"), "{bad json");
  const cfg = { studioDir: studio, appsRoot: providers, sdkRuntime: "http://127.0.0.1:8892" };
  const out = registeredApps(cfg);
  assert.deepEqual(out.map(a => a.id), ["shipped", "custom", "bad"]);
  assert.equal(out[0].frame, "/surfaces/shipped.html"); assert.equal(out[1].name, "Current custom");
  assert.match(out[2].sub, /description couldn.t be read/); assert.equal(out[2].frame, undefined);
  assert.equal(cfg.appsRoot, providers, "catalog reads must not change the provider or ownerGate pin");
  fs.writeFileSync(path.join(studio, "studio.json"), JSON.stringify({ appsRoot: "not-installed", apps: ["missing"] }));
  assert.deepEqual(registeredApps(cfg), [], "missing catalog folders are not installed, not errors");
  const tempBase = path.join(os.homedir(), "tmp"); fs.mkdirSync(tempBase, { recursive: true });
  const tilde = fs.mkdtempSync(path.join(tempBase, "catalog-qa-")); t.after(() => fs.rmSync(tilde, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tilde, "apps/tilde"), { recursive: true }); fs.writeFileSync(path.join(tilde, "apps/tilde/app.json"), JSON.stringify({ name: "Tilde app" }));
  fs.writeFileSync(path.join(studio, "studio.json"), JSON.stringify({ appsRoot: "~/" + path.relative(os.homedir(), tilde), apps: ["tilde"] }));
  assert.equal(registeredApps(cfg)[0].name, "Tilde app");
});

test("a Press post's Studio links (studioLinks) stay links into Studio, never file lookups; raw HTML stays text; without studioLinks nothing changes", async (t) => {
  const f = fixture(t);
  const src = '[ND-0141](/needs?ref=ND-0141) [Booking journal](/home/2026-12-03/journals/booking) [Local](root.md) <b>raw</b>';
  const html = await markdown(src, { ctx: f.ctx, studioLinks: true });
  assert.match(html, /<a class="lnkin" href="\/needs\?ref=ND-0141">ND-0141<\/a>/);
  assert.match(html, /<a class="lnkin" href="\/home\/2026-12-03\/journals\/booking">Booking journal<\/a>/);
  assert.match(html, /&lt;b&gt;raw&lt;\/b&gt;/);
  assert.equal(f.calls.length, 1, "only the file reference is looked up");
  const plain = await markdown('[ND-0141](/needs?ref=ND-0141)', { ctx: f.ctx });
  assert.doesNotMatch(plain, /href="\/needs/, "elsewhere a /needs path is still a file reference");
});
