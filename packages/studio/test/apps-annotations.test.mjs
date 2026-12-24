// Annotations in Apps: the Studio SDK's own layer (/annotations.js, /annotations.css), forwarded from the apps runtime and mounted over the
// open app by web/places/apps/annotations-host.mjs. The layer here is a fake with the SDK's attach(shell, { store, persistence }) shape, so
// these tests check what this Studio gives it: the shell object, the store on /api/annotations, the Mark up button, the four app messages
// (contract/shell-protocol.md) and switching apps.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHost, loadConfig, SDK_PATH, SDK_ROOT_FILES } from "../server/host.mjs";

// Loaded per test, so each one fails on its own when the module is missing.
const host = () => import("../web/places/apps/annotations-host.mjs");
const ORIGIN = "http://studio.test";

// ---- the forward ---------------------------------------------------------------------------------------------------------------------------
test("the SDK's annotation layer is one of the exact root files forwarded to the apps runtime, and nothing that only looks like it", () => {
  for (const p of ["/annotations.js", "/annotations.css"]) { assert.ok(SDK_PATH.test(p), p); assert.ok(SDK_ROOT_FILES.includes(p), p); }
  for (const p of ["/annotations", "/annotations.jsx", "/annotations.css.map", "/places/annotations.js", "/x/annotations.css", "/annotations.json"]) assert.ok(!SDK_PATH.test(p), p);
});

test("with an apps runtime, GET /annotations.js and /annotations.css reach it and come back as it answered", async (t) => {
  const seen = [];
  const sdk = http.createServer((q, r) => { seen.push(q.method + " " + q.url); r.writeHead(200, { "content-type": q.url.endsWith(".css") ? "text/css" : "text/javascript" }); r.end(q.url.endsWith(".css") ? ".studio-annotations{}" : "export function attach() {}"); });
  await new Promise((r) => sdk.listen(0, "127.0.0.1", r)); t.after(() => sdk.close());
  const s = http.createServer(); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => { s.closeAllConnections?.(); s.close(); });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apps-annotations-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const uiUrl = `http://127.0.0.1:${s.address().port}`;
  const c = { port: s.address().port, frontDoor: "desk", daemon: "http://daemon.invalid", bearerEnv: "OPENRIG_AUTH_BEARER_TOKEN", terminalBearerEnv: "OPENRIG_TERMINAL_BEARER_TOKEN",
    terminalWs: true, workspace: "Northwind", owner: { name: "Maya" }, agentRigs: "all", writes: true, appsRoot: path.join(dir, "apps"), roots: {}, studioDir: dir,
    sdkRuntime: `http://127.0.0.1:${sdk.address().port}`, origins: [uiUrl, `http://localhost:${s.address().port}`], publicOrigins: [], previews: { slots: [] } };
  const file = path.join(dir, "studio-ui.json"); fs.writeFileSync(file, JSON.stringify(c));
  const h = await createHost({ ...loadConfig(file, { HOME: dir }, { log: () => {} }), paneGeometry: async () => null }, {}); s.on("request", h); s.on("upgrade", h.upgrade);
  const js = await fetch(uiUrl + "/annotations.js");
  assert.equal(js.status, 200); assert.match(js.headers.get("content-type"), /javascript/); assert.equal(await js.text(), "export function attach() {}");
  const css = await fetch(uiUrl + "/annotations.css");
  assert.equal(css.status, 200); assert.match(css.headers.get("content-type"), /text\/css/); assert.equal(await css.text(), ".studio-annotations{}");
  assert.deepEqual(seen, ["GET /annotations.js", "GET /annotations.css"]);
});

// ---- a small page ----------------------------------------------------------------------------------------------------------------------------
function page() {
  const win = { location: { origin: ORIGIN, href: `${ORIGIN}/apps/board` }, getComputedStyle: (el) => ({ position: el.computed ?? "static" }) };
  const doc = { defaultView: win, links: [], createElement: (tag) => node(tag, doc), querySelector: (sel) => (sel === "link[data-studio-annotations]" ? doc.links[0] ?? null : null) };
  return { win, doc };
}
function node(tag, doc) {
  const el = {
    tagName: tag.toUpperCase(), ownerDocument: doc, children: [], parentNode: null, style: {}, attrs: {}, on: {}, classes: new Set(), textContent: "", type: "", className: "", title: "",
    classList: { toggle: (c, v) => { (v ?? !el.classes.has(c)) ? el.classes.add(c) : el.classes.delete(c); }, contains: (c) => el.classes.has(c) },
    setAttribute(k, v) { el.attrs[k] = String(v); }, getAttribute(k) { return el.attrs[k] ?? null; },
    append(...kids) { for (const k of kids) { k.parentNode = el; el.children.push(k); } },
    remove() { if (el.parentNode) { el.parentNode.children = el.parentNode.children.filter((k) => k !== el); el.parentNode = null; } },
    addEventListener(t, fn) { (el.on[t] ??= []).push(fn); }, click() { for (const fn of el.on.click ?? []) fn(); },
  };
  return el;
}
function frame(src, inner = null) {
  return { src, posted: [], getBoundingClientRect: () => ({ left: 5, top: 7, width: 800, height: 600 }), contentDocument: inner,
    contentWindow: { postMessage(m, o) { this.owner.posted.push([m, o]); } }, init() { this.contentWindow.owner = this; return this; } }.init();
}
// The SDK layer's attach shape, recording what it was given and hears.
function fakeLayer({ throws = false } = {}) {
  const seen = { shell: null, opts: null, markups: [], surfaces: [], refreshes: 0, loads: [], detached: false };
  return { seen, mod: { attach(shell, opts) {
    if (throws) throw new TypeError("annotations need a studioShell with overlay, active(), onMarkup(), and onSurface()");
    seen.shell = shell; seen.opts = opts;
    shell.onMarkup((on) => seen.markups.push(on));
    shell.onSurface((id) => { seen.surfaces.push(id); if (opts.store) seen.loads.push(opts.store.load(shell.scope())); });
    shell.onRefresh?.(() => { seen.refreshes++; });
    if (opts.store) seen.loads.push(opts.store.load(shell.scope()));
    return { detach() { seen.detached = true; }, refresh() {} };
  } } };
}
function api({ capable = true, persistence = "file", saveOk = true } = {}) {
  const calls = [];
  const fn = async (p, init = {}) => {
    calls.push({ path: p, ...init });
    if (p === "/api/contract") return { ok: true, capabilities: capable ? ["annotations.read", "annotations.write"] : ["annotations.read"], annotations: { persistence, scopes: 0, writes: 0 } };
    if (p.startsWith("/api/annotations?scope=")) return { ok: true, scope: decodeURIComponent(p.split("=")[1]), records: [{ id: "m1", source: "agent", by: "builder@team", note: "Tighten this" }] };
    if (p === "/api/annotations") return saveOk ? { ok: true, scope: init.body.scope, records: init.body.records } : { ok: false, status: 400, why: "annotations write names no scope" };
    return { ok: false, status: 404 };
  };
  return { fn, calls };
}
async function setup(o = {}) {
  const { win, doc } = page();
  const stage = node("div", doc), slot = node("span", doc);
  const frames = { board: frame(`${ORIGIN}/surfaces/board.html`, o.inner ?? null), notes: frame(`${ORIGIN}/surfaces/notes.html`), own: frame("https://shop.example.com/") };
  let current = o.start ?? "board";
  const layer = fakeLayer(o.layer), a = api(o.api), ac = new AbortController();
  let slotted = 0;
  const handle = await (await host()).attachAnnotations({
    stage, frameOf: (id) => frames[id] ?? null, activeId: () => current, ctx: /** @type {any} */ ({ api: a.fn }), signal: ac.signal,
    onMarkupButton: (cb) => { slotted++; cb(slot); }, importLayer: o.importLayer ?? (async () => layer.mod),
  });
  return { handle, stage, slot, frames, layer, api: a, ac, doc, win, slotted: () => slotted, show: (id) => { current = id; } };
}

// ---- the module ---------------------------------------------------------------------------------------------------------------------------------
test("it loads the layer and gives it the shell: an overlay over the stage, the open app, its board key, and markup off", async () => {
  const s = await setup();
  assert.ok(s.handle, "the layer attached");
  const { shell, opts } = s.layer.seen;
  assert.equal(shell.overlay.parentNode, s.stage, "the overlay is drawn in the stage");
  assert.deepEqual({ ...shell.overlay.style }, { position: "absolute", inset: "0", zIndex: "30", pointerEvents: "none" }, "an idle overlay takes no clicks");
  assert.equal(s.stage.style.position, "relative", "a static stage is made the overlay's positioned parent");
  assert.deepEqual(shell.active(), { id: "board", frame: s.frames.board, context: null });
  assert.equal(shell.scope(), "board"); assert.equal(shell.markup(), false);
  for (const k of ["onMarkup", "onSurface", "onRefresh", "target"]) assert.equal(typeof shell[k], "function", k);
  assert.equal(opts.persistence, "file", "the runtime's disclosure, as /api/contract reports it");
  assert.equal(s.win.studioAnnotations !== undefined, true, "the layer's handle, as on the SDK's own shell");
});

test("the store is this Studio's /api/annotations: a fresh scoped read, a whole-board write, and a refused write throws", async () => {
  const s = await setup();
  const records = await s.layer.seen.loads[0];
  assert.deepEqual(records, [{ id: "m1", source: "agent", by: "builder@team", note: "Tighten this" }], "records come back as stored, by and all");
  const read = s.api.calls.find((c) => c.path.startsWith("/api/annotations?"));
  assert.equal(read.path, "/api/annotations?scope=board"); assert.equal(read.fresh, true, "never the shared cache"); assert.equal(read.method, undefined);
  await s.layer.seen.opts.store.save("board", [{ id: "m2", shape: "circle" }]);
  const write = s.api.calls.find((c) => c.path === "/api/annotations");
  assert.equal(write.method, "POST"); assert.deepEqual(write.body, { scope: "board", records: [{ id: "m2", shape: "circle" }] });
  const { annotationStore } = await host();
  const refused = annotationStore(/** @type {any} */ ({ api: api({ saveOk: false }).fn }));
  await assert.rejects(refused.save("", []), /names no scope/);
  // A NUL in the key goes over the wire encoded.
  const a = api(); await annotationStore(/** @type {any} */ ({ api: a.fn })).load("board\u0000page-2");
  assert.equal(a.calls[0].path, "/api/annotations?scope=board%00page-2");
});

test("a runtime without the write capability gets no store, so the layer keeps marks for this session and says so", async () => {
  const s = await setup({ api: { capable: false, persistence: "memory" } });
  assert.equal(s.layer.seen.opts.store, null); assert.equal(s.layer.seen.opts.persistence, "memory");
  assert.equal(s.api.calls.some((c) => c.path.startsWith("/api/annotations")), false);
});

test("Mark up: a button in Apps' slot; pressing it turns markup on, tells the layer and sends {t:'markup', on} to the open app", async () => {
  const s = await setup();
  assert.equal(s.slotted(), 1); assert.equal(s.slot.children.length, 1);
  const b = s.slot.children[0];
  assert.equal(b.tagName, "BUTTON"); assert.equal(b.type, "button"); assert.equal(b.textContent, "Mark up"); assert.equal(b.getAttribute("aria-pressed"), "false");
  b.click();
  assert.equal(s.layer.seen.shell.markup(), true); assert.deepEqual(s.layer.seen.markups, [true]); assert.equal(b.getAttribute("aria-pressed"), "true");
  assert.deepEqual(s.frames.board.posted, [[{ t: "markup", on: true }, ORIGIN]], "to the app's window, at this Studio's origin");
  b.click();
  assert.deepEqual(s.frames.board.posted.at(-1), [{ t: "markup", on: false }, ORIGIN]); assert.deepEqual(s.layer.seen.markups, [true, false]);
});

test("an app on another origin is never sent the markup message", async () => {
  const s = await setup({ start: "own" });
  s.slot.children[0].click();
  assert.equal(s.layer.seen.shell.markup(), true); assert.deepEqual(s.frames.own.posted, []);
});

test("open-markup asks for markup (on:false asks it off), only from the open app; the button stays the truth", async () => {
  const s = await setup(), b = s.slot.children[0];
  assert.equal(s.handle.message({ t: "open-markup" }, s.frames.notes.contentWindow), true, "an annotation message, but not from the open app");
  assert.equal(s.layer.seen.shell.markup(), false, "a background frame is not heard");
  s.handle.message({ t: "open-markup" }, s.frames.board.contentWindow);
  assert.equal(s.layer.seen.shell.markup(), true); assert.equal(b.getAttribute("aria-pressed"), "true"); assert.deepEqual(s.frames.board.posted, [[{ t: "markup", on: true }, ORIGIN]]);
  s.handle.message({ t: "open-markup", on: false }, s.frames.board.contentWindow);
  assert.equal(s.layer.seen.shell.markup(), false); assert.equal(b.getAttribute("aria-pressed"), "false");
  assert.equal(s.handle.message({ t: "header", title: "x" }), false, "other messages are left to Apps");
});

test("annotation-context picks the board: a new key and a reload; the same context again does nothing; null goes back", async () => {
  const s = await setup(), src = s.frames.board.contentWindow;
  s.handle.message({ t: "annotation-context", id: "page-2" }, src);
  assert.equal(s.layer.seen.shell.scope(), "board\u0000page-2"); assert.equal(s.layer.seen.shell.active().context, "page-2");
  assert.deepEqual(s.layer.seen.surfaces, ["board"], "the same event as a new app: the layer reloads");
  s.handle.message({ t: "annotation-context", id: "page-2" }, src);
  assert.deepEqual(s.layer.seen.surfaces, ["board"], "a repeat declaration is a no-op");
  assert.equal(s.api.calls.filter((c) => c.path.startsWith("/api/annotations?")).at(-1).path, "/api/annotations?scope=board%00page-2");
  s.handle.message({ t: "annotation-context", id: null }, src);
  assert.equal(s.layer.seen.shell.scope(), "board"); assert.equal(s.layer.seen.surfaces.length, 2);
  s.handle.message({ t: "annotation-context", id: "elsewhere" }, s.frames.notes.contentWindow);
  assert.equal(s.layer.seen.shell.scope(), "board", "only the open app declares");
});

test("annotation-target: the layer looks inside the named same-origin frame, offsets added; cross-origin is spatial only; null goes back", async () => {
  const innerDoc = { id: "inner" }, nested = { tagName: "IFRAME", contentDocument: innerDoc, getBoundingClientRect: () => ({ left: 10, top: 20, width: 300, height: 200 }) };
  const outerDoc = { getElementById: (id) => (id === "artifactFrame" ? nested : null) };
  const s = await setup({ inner: outerDoc }), src = s.frames.board.contentWindow, shell = s.layer.seen.shell;
  assert.deepEqual(shell.target(), { doc: outerDoc, rect: { left: 5, top: 7, width: 800, height: 600 } }, "the app's own document by default");
  s.handle.message({ t: "annotation-target", frame: "artifactFrame" }, src);
  assert.deepEqual(shell.target(), { doc: innerDoc, rect: { left: 15, top: 27, width: 300, height: 200 } });
  assert.deepEqual(s.layer.seen.surfaces, ["board"], "re-anchored"); assert.equal(shell.scope(), "board", "the target never changes the board");
  s.handle.message({ t: "annotation-target", frame: "artifactFrame" }, src);
  assert.deepEqual(s.layer.seen.surfaces, ["board"], "a repeat declaration is a no-op");
  nested.contentDocument = null;   // a cross-origin frame's document can't be read
  assert.deepEqual(shell.target(), { spatialOnly: true, rect: { left: 5, top: 7, width: 800, height: 600 } });
  s.handle.message({ t: "annotation-target", frame: null }, src);
  assert.equal(shell.target().doc, outerDoc); assert.equal(s.layer.seen.surfaces.length, 2);
});

test("annotation-refresh re-measures without reloading the board", async () => {
  const s = await setup(), loads = s.layer.seen.loads.length;
  s.handle.message({ t: "annotation-refresh" }, s.frames.board.contentWindow);
  assert.equal(s.layer.seen.refreshes, 1); assert.deepEqual(s.layer.seen.surfaces, []); assert.equal(s.layer.seen.loads.length, loads);
  s.handle.message({ t: "annotation-refresh" }, s.frames.notes.contentWindow);
  assert.equal(s.layer.seen.refreshes, 1, "only the open app");
});

test("setActive: the next app's board loads, markup goes off for the app left behind, and its declarations stay its own", async () => {
  const s = await setup(), shell = s.layer.seen.shell;
  s.handle.message({ t: "annotation-context", id: "page-2" }, s.frames.board.contentWindow);
  s.slot.children[0].click();
  s.show("notes"); s.handle.setActive("notes");
  assert.deepEqual(s.layer.seen.surfaces.at(-1), "notes");
  assert.deepEqual(shell.active(), { id: "notes", frame: s.frames.notes, context: null }); assert.equal(shell.scope(), "notes");
  assert.equal(shell.markup(), false); assert.deepEqual(s.frames.board.posted.at(-1), [{ t: "markup", on: false }, ORIGIN], "the app left behind hears it");
  assert.equal(s.slot.children[0].getAttribute("aria-pressed"), "false");
  assert.equal(s.api.calls.filter((c) => c.path.startsWith("/api/annotations?")).at(-1).path, "/api/annotations?scope=notes");
  const n = s.layer.seen.surfaces.length; s.handle.setActive("notes");
  assert.equal(s.layer.seen.surfaces.length, n, "the same app and frame again is no change");
  s.show("board"); s.handle.setActive("board");
  assert.equal(shell.scope(), "board\u0000page-2", "back to the same frame: its context still holds");
  s.frames.board = frame(`${ORIGIN}/surfaces/board.html`); s.handle.setActive("board");
  assert.equal(shell.scope(), "board", "a new frame for the app is a new document: nothing declared yet");
});

test("destroy removes the layer, the overlay, the button and the handle; the place's signal does the same", async () => {
  const s = await setup();
  s.handle.destroy();
  assert.equal(s.layer.seen.detached, true); assert.equal(s.layer.seen.shell.overlay.parentNode, null); assert.deepEqual(s.slot.children, []);
  assert.equal(s.stage.style.position, undefined, "the stage's own position back"); assert.equal(s.win.studioAnnotations, undefined);
  assert.equal(s.handle.message({ t: "open-markup" }), false, "nothing is heard after");
  const t = await setup();
  t.ac.abort();
  assert.equal(t.layer.seen.detached, true); assert.deepEqual(t.slot.children, []);
});

test("when the layer can't load or attach, there's no layer, no button and nothing left in the stage", async () => {
  for (const o of [{ importLayer: async () => { throw new TypeError("Failed to fetch dynamically imported module"); } }, { importLayer: async () => ({}) }, { layer: { throws: true } }]) {
    const warn = console.warn; console.warn = () => {};
    try {
      const s = await setup(o);
      assert.equal(s.handle, null); assert.equal(s.slotted(), 0, "no Mark up button"); assert.deepEqual(s.slot.children, []); assert.deepEqual(s.stage.children, []);
      assert.equal(s.stage.style.position, undefined);
    } finally { console.warn = warn; }
  }
});
