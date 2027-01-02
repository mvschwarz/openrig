// #5195 on the page: a project OpenRig registers with its folder outside the folders this Studio reads shows as that in Work's sidebar
// and on its own page, never "not set up", with the folder by name and how to add it; a catalog that couldn't be read is said, never
// "no project folder". The server's real answers, fed into the page; only the queue's tree (which projects have open work) is given.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createHost } from "../server/host.mjs";
import { toHtml } from "./browser/tpl-string.mjs";
import { makeRouter } from "../web/shell/router.mjs";
import work from "../web/places/work/index.mjs";
import { handle, forgetCatalog, readCatalog, CATALOG_MS } from "../server/places/work.mjs";
import hostfs from "../server/places/lib/hostfs.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";

const router = makeRouter([work]), dirs = [];
let saved;
test.beforeEach(() => {
  saved = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}), createElement: () => ({}), head: { appendChild() {} }, addEventListener() {}, removeEventListener() {}, visibilityState: "visible" };
  globalThis.location = { pathname: "/work", search: "" }; globalThis.CSS = { escape: (s) => s };
});
test.afterEach(() => {
  _closeStores(); _resetAgents(); forgetCatalog(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v;
});
function element() {
  const doc = { createElement: () => node() };
  function node() {
    const n = { style: {}, parentNode: null, ownerDocument: doc, children: [], html: null,
      replaceChildren(...children) { for (const c of children) c.parentNode = n; n.children = children; n.html = null; },
      get innerHTML() { return n.html ?? n.children.map((c) => c.innerHTML).join(""); },
      addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], closest: () => null,
      _$litPart$: { _$AI: (v) => { n.html = toHtml(v); } } };
    return n;
  }
  return node();
}
const tmp = (name) => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name))); dirs.push(d); return d; };
/** A file as a Studio names it to a person: its own path, the home folder written "~". */
const shown = (file) => { const home = os.homedir(); return file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file; };
/** A Studio OpenRig started (its config the one OpenRig composes from its studio.json) whose Files root holds nothing for "acme", and a
 *  Core whose catalog answers `catalog(acmeRoot)`. */
function fixture(catalog) {
  const root = tmp("outside-root-"), dataDir = tmp("outside-data-"), studio = tmp("outside-studio-"), acme = path.join(tmp("outside-elsewhere-"), "acme-app");
  fs.mkdirSync(acme); fs.writeFileSync(path.join(acme, "project.yaml"), "schema: openrig.project/v0alpha1\nkind: project\nmetadata:\n  id: acme\n");
  fs.writeFileSync(path.join(studio, "studio.json"), "{}\n");
  const cfg = { daemon: "http://invented", daemonId: `outside-${path.basename(root)}`, dataDir, studioDir: studio,
    configFile: path.join(studio, ".runtime", "core", "studio-ui.json"), roots: { workspace: root } };
  const daemon = async (u) => (u === "/api/scopes/projects" ? catalog(acme) : { status: 200, body: [] });
  const ctx = { href: router.href, has: () => false, go: () => {}, api: async (url) => {
    if (url === "/api/places/machines/") return { machines: [] };
    if (url === "/api/studio/agents") return { agents: [] };
    if (url.startsWith("/api/places/work/")) {
      let body; const u = new URL(url, "http://x");
      await handle({ method: "GET", url: u.href }, {}, { path: u.pathname.slice("/api/places/work".length), cfg, viewer: { owner: true, entityId: "maya" },
        json: (_req, _res, value) => { body = value; return true; }, daemon });
      // The server's own tree, with one open item's project added: acme has work tagged to it.
      if (url === "/api/places/work/tree" && body?.tree) body.tree.projects = [...(body.tree.projects ?? []), { id: "acme", count: 1, missions: [] }];
      return body;
    }
    return { ok: false, status: 404 };
  } };
  return { ctx, studio, daemon, named: shown(path.join(studio, "studio.json")) };
}
const registered = (acme) => ({ status: 200, body: { projects: [{ id: "acme", root: acme }] } });
const until = async (read, ok, ms = 3000) => { const end = Date.now() + ms; let v = read(); while (!ok(v) && Date.now() < end) { await new Promise((r) => setTimeout(r, 20)); v = read(); } return v; };

test("its page says it's registered with OpenRig, outside this Studio's folders, by its folder's name, and how to add that folder", async () => {
  const f = fixture(registered), el = element();
  await work.main(el, router.parse("http://x/work/project/acme").route, f.ctx, new AbortController().signal);
  const page = await until(() => el.innerHTML, (h) => h.includes("registered with OpenRig"));
  assert.match(page, /acme is registered with OpenRig, but its folder, acme-app, isn't one of the folders this Studio reads/);
  const file = path.join(f.studio, "studio.json"), home = os.homedir(), named = file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file;
  assert.ok(page.includes(`add that folder to &quot;roots&quot; in ${named}`) || page.includes(`add that folder to "roots" in ${named}`), page);
  assert.doesNotMatch(page, /has no project folder/);
  assert.doesNotMatch(page, /outside-elsewhere-/, "the project's own path is never shown, only its folder's name");
});

test("the sidebar names it 'outside Studio's folders', never 'not set up'", async () => {
  const f = fixture(registered), side = element();
  await work.sidebar(side, {}, f.ctx, new AbortController().signal);
  const html = await until(() => side.innerHTML, (h) => h.includes("outside Studio") || h.includes("not set up"));
  assert.match(html, /outside Studio(&#39;|&#x27;|')s folders/);
  assert.doesNotMatch(html, /not set up/);
  assert.doesNotMatch(html, /As of OpenRig/, "a list read well just now has no time to say");
});

test("after a failed read, the sidebar's outside row says in its title the time of the last good list it comes from", async () => {
  let up = true;
  const f = fixture((acme) => (up ? registered(acme) : { status: 503, body: { error: "down" } })), side = element(), t0 = Date.now();
  await readCatalog(f.daemon, t0);
  up = false; await readCatalog(f.daemon, t0 + CATALOG_MS + 1);
  await work.sidebar(side, {}, f.ctx, new AbortController().signal);
  const html = await until(() => side.innerHTML, (h) => h.includes("outside Studio") || h.includes("not set up"));
  assert.match(html, /outside Studio(&#39;|&#x27;|')s folders/);
  assert.match(html, new RegExp(`As of OpenRig(&#39;|&#x27;|')s list of projects at ${new Date(t0).toISOString()}`));
});

// The folder said and whether it's said as of an earlier list come from one catalog read: a good read that lands while the answer is
// being made (the Files roots' real paths are read on the way) never takes the time off a folder from the list before it.
test("a good catalog read landing while the answer is made never pairs the old list's folder with the new list's freshness", async (t) => {
  let state = "up";
  const f = fixture((acme) => (state === "up" ? registered(acme) : state === "moved" ? { status: 200, body: { projects: [{ id: "acme", root: path.join(path.dirname(acme), "acme-moved") }] } }
    : { status: 503, body: { error: "down" } }));
  const t0 = Date.now();
  await readCatalog(f.daemon, t0);
  state = "down"; await readCatalog(f.daemon, t0 + CATALOG_MS + 1);
  // hostfs's realpath, as the answer resolves a Files root: first a good read in which acme moved lands, then the path comes back.
  const realpath = hostfs.realpath; let landed = false;
  t.after(() => { hostfs.realpath = realpath; });
  hostfs.realpath = async (p) => {
    if (!landed && /\bcatalogPlace\b/.test(new Error().stack ?? "")) { landed = true; state = "moved"; await readCatalog(f.daemon, t0 + 3 * CATALOG_MS); }
    return realpath(p);
  };
  const plan = await f.ctx.api("/api/places/work/plan?project=acme&missions=1");
  assert.ok(landed, "the good read landed while the answer was being made");
  assert.deepEqual(plan, { ok: false, outside: true, folder: "acme-app", config: f.named, asOf: new Date(t0).toISOString() }, "the old list's folder, said as of that list");
  hostfs.realpath = realpath;
  assert.deepEqual(await f.ctx.api("/api/places/work/plan?project=acme&missions=1"), { ok: false, outside: true, folder: "acme-moved", config: f.named }, "the next answer is the new list's");
});

test("a catalog that couldn't be read is said on the page, never 'no project folder'", async () => {
  const f = fixture(() => ({ status: 503, body: { error: "down" } })), el = element();
  await work.main(el, router.parse("http://x/work/project/acme").route, f.ctx, new AbortController().signal);
  const page = await until(() => el.innerHTML, (h) => h.includes("couldn't read") || h.includes("couldn&#39;t read") || h.includes("no project folder"));
  assert.match(page, /Studio couldn(&#39;|&#x27;|')t read OpenRig(&#39;|&#x27;|')s list of projects just now/);
  assert.doesNotMatch(page, /has no project folder/);
});

// The host hands each place its own short config, so the studio.json named is the one this Studio was started with only if that
// config carries the Studio's folder and the config file it was started with: read through the real host, not the place alone.
test("through the real host, the way to add the folder names this Studio's own studio.json", async (t) => {
  const root = tmp("outside-root-"), dataDir = tmp("outside-data-"), studio = tmp("outside-studio-"), acme = path.join(tmp("outside-elsewhere-"), "acme-app");
  fs.writeFileSync(path.join(studio, "studio.json"), "{}\n");
  const cfg = { port: 0, origins: [], daemon: "http://daemon.invalid", daemonId: `outside-${path.basename(root)}`, workspace: "Desk", lead: "lead@team",
    owner: { name: "F" }, writes: false, roots: { workspace: root }, apps: [], appsRoot: null, dataDir, studioDir: studio };
  // Started by OpenRig: --config is the file OpenRig composes from studio.json.
  const configFile = path.join(studio, ".runtime", "core", "studio-ui.json");
  fs.mkdirSync(path.dirname(configFile), { recursive: true }); fs.writeFileSync(configFile, JSON.stringify(cfg));
  const host = await createHost(cfg, { configFile, fetchImpl: async (input) => new Response(JSON.stringify(
    new URL(input).pathname === "/api/scopes/projects" ? { projects: [{ id: "acme", root: acme }] } : [])) });
  const server = http.createServer(host); await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const origin = "http://127.0.0.1:" + server.address().port; cfg.port = server.address().port; cfg.origins = [origin];
  t.after(() => { host.close?.(); server.closeAllConnections(); server.close(); });
  const b = await (await fetch(origin + "/api/places/work/plan?project=acme&missions=1")).json();
  const file = path.join(studio, "studio.json"), home = os.homedir();
  assert.deepEqual({ outside: b.outside, folder: b.folder, config: b.config },
    { outside: true, folder: "acme-app", config: file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file });
});

test("a project OpenRig doesn't register keeps today's page: no project folder", async () => {
  const f = fixture(() => ({ status: 200, body: { projects: [] } })), el = element();
  await work.main(el, router.parse("http://x/work/project/acme").route, f.ctx, new AbortController().signal);
  const page = await until(() => el.innerHTML, (h) => h.includes("no project folder") || h.includes("registered with OpenRig"));
  assert.match(page, /This project has no project folder/);
});
