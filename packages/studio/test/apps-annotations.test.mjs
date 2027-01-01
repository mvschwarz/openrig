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
// Events on a fake node or window: listeners by type, and fire() to call them.
const events = (o) => Object.assign(o, {
  on: {},
  addEventListener(t, fn) { (o.on[t] ??= []).push(fn); },
  removeEventListener(t, fn) { o.on[t] = (o.on[t] ?? []).filter((f) => f !== fn); },
  fire(t, e = {}) { for (const fn of [...(o.on[t] ?? [])]) fn(e); },
});
const flush = () => new Promise((r) => setImmediate(r));
// The page has its own clock (the module uses the window's timers): advance(ms) runs what falls due, letting each read finish.
function page() {
  const clock = { now: 0, seq: 0, timers: /** @type {{ id: number, at: number, fn: () => void }[]} */ ([]) };
  const observers = [];
  const win = events({ location: { origin: ORIGIN, href: `${ORIGIN}/apps/board` }, getComputedStyle: (el) => ({ position: el.computed ?? "static" }),
    setTimeout(fn, ms) { const id = ++clock.seq; clock.timers.push({ id, at: clock.now + ms, fn }); return id; },
    clearTimeout(id) { clock.timers = clock.timers.filter((t) => t.id !== id); },
    ResizeObserver: class { constructor(cb) { this.cb = cb; this.targets = []; this.disconnected = false; observers.push(this); } observe(el) { this.targets.push(el); } disconnect() { this.disconnected = true; } } });
  const doc = events({ defaultView: win, links: [], visibilityState: "visible", activeElement: null, createElement: (tag) => node(tag, doc), querySelector: (sel) => (sel === "link[data-studio-annotations]" ? doc.links[0] ?? null : null) });
  const advance = async (ms) => {
    const end = clock.now + ms;
    for (;;) {
      await flush();
      const due = clock.timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      clock.timers = clock.timers.filter((t) => t !== due); clock.now = due.at; due.fn();
    }
    clock.now = end; await flush();
  };
  return { win, doc, clock, observers, advance };
}
function node(tag, doc) {
  const el = {
    tagName: tag.toUpperCase(), ownerDocument: doc, children: [], parentNode: null, style: {}, attrs: {}, on: {}, classes: new Set(), textContent: "", type: "", className: "", title: "",
    classList: { toggle: (c, v) => { (v ?? !el.classes.has(c)) ? el.classes.add(c) : el.classes.delete(c); }, contains: (c) => el.classes.has(c) },
    setAttribute(k, v) { el.attrs[k] = String(v); }, getAttribute(k) { return el.attrs[k] ?? null; },
    append(...kids) { for (const k of kids) { k.parentNode = el; el.children.push(k); } },
    remove() { if (el.parentNode) { el.parentNode.children = el.parentNode.children.filter((k) => k !== el); el.parentNode = null; } },
    addEventListener(t, fn) { (el.on[t] ??= []).push(fn); }, removeEventListener(t, fn) { el.on[t] = (el.on[t] ?? []).filter((f) => f !== fn); },
    fire(t, e = {}) { for (const fn of [...(el.on[t] ?? [])]) fn(e); }, click() { for (const fn of el.on.click ?? []) fn(); },
    contains(other) { return other === el || el.children.some((k) => k.contains?.(other)); },
  };
  return el;
}
function frame(src, inner = null) {
  return { src, posted: [], getBoundingClientRect: () => ({ left: 5, top: 7, width: 800, height: 600 }), contentDocument: inner,
    contentWindow: { postMessage(m, o) { this.owner.posted.push([m, o]); } }, init() { this.contentWindow.owner = this; return this; } }.init();
}
// The SDK layer's attach shape, recording what it was given and hears.
function fakeLayer({ throws = false } = {}) {
  const seen = { shell: null, opts: null, markups: [], surfaces: [], refreshes: 0, refreshCalls: 0, loads: [], detached: false };
  // Like the SDK layer: a board is read when an app opens (onSurface), and only for a scope.
  const load = (shell, opts) => { if (opts.store && shell.scope()) seen.loads.push(opts.store.load(shell.scope())); };
  return { seen, mod: { attach(shell, opts) {
    if (throws) throw new TypeError("annotations need a studioShell with overlay, active(), onMarkup(), and onSurface()");
    seen.shell = shell; seen.opts = opts;
    shell.onMarkup((on) => seen.markups.push(on));
    shell.onSurface((id) => { seen.surfaces.push(id); load(shell, opts); });
    shell.onRefresh?.(() => { seen.refreshes++; });
    load(shell, opts);
    return { detach() { seen.detached = true; }, refresh() { seen.refreshCalls++; } };
  } } };
}
const M1 = { id: "m1", source: "agent", by: "builder@team", note: "Tighten this" };
// The runtime's boards, per scope (a scope never written reads as M1 alone); a confirmed write replaces that board, as the runtime does.
function api({ capable = true, persistence = "file", saveOk = true, readOk = true, boards = {}, holdWrites = false } = {}) {
  const calls = [], held = new Map(Object.entries(boards));
  // holdWrites: a write waits until release(), as one still on its way.
  let release = () => {}; const gate = holdWrites ? new Promise((r) => { release = r; }) : null;
  const copy = (v) => JSON.parse(JSON.stringify(v));
  const fn = async (p, init = {}) => {
    calls.push({ path: p, ...init });
    if (p === "/api/contract") return { ok: true, capabilities: capable ? ["annotations.read", "annotations.write"] : ["annotations.read"], annotations: { persistence, scopes: 0, writes: 0 } };
    if (p.startsWith("/api/annotations?scope=")) {
      if (!readOk) return { ok: false, status: 502, why: "The apps runtime isn't answering." };
      const scope = decodeURIComponent(p.split("=")[1]);
      return { ok: true, scope, records: copy(held.has(scope) ? held.get(scope) : [M1]) };
    }
    if (p === "/api/annotations") {
      if (!saveOk) return { ok: false, status: 400, why: "annotations write names no scope" };
      if (gate) await gate;
      // As this Studio's host does (pageBoardSave): a save with its base is applied to the board as it is now, in the board's turn; one
      // whose board can't be read is refused and nothing is written.
      const { scope, base, records } = init.body;
      if (Array.isArray(base)) {
        if (!readOk) return { ok: false, status: 502, why: "The apps runtime couldn't say which marks it holds, so nothing was saved." };
        const { mergeBoard } = await host();
        held.set(scope, copy(mergeBoard(held.has(scope) ? held.get(scope) : [M1], base, records)));
      } else held.set(scope, copy(records));
      return { ok: true, scope, records: held.get(scope) };
    }
    return { ok: false, status: 404 };
  };
  const reads = () => calls.filter((c) => c.path.startsWith("/api/annotations?")).length;
  const writes = () => calls.filter((c) => c.path === "/api/annotations");
  return { fn, calls, reads, writes, release: () => release(), board: (scope) => held.get(scope), setBoard: (scope, records) => { held.set(scope, copy(records)); },
    setReadOk: (v) => { readOk = v; } };
}
async function setup(o = {}) {
  const { win, doc, clock, observers, advance } = page();
  const stage = node("div", doc), slot = node("span", doc);
  // o.frames: the same frames again, as Apps hands a new layer the frames it kept.
  const frames = o.frames ?? { board: frame(`${ORIGIN}/surfaces/board.html`, o.inner ?? null), notes: frame(`${ORIGIN}/surfaces/notes.html`), own: frame("https://shop.example.com/") };
  let current = o.start === undefined ? "board" : o.start;
  const layer = fakeLayer(o.layer), a = api(o.api), ac = new AbortController();
  let slotted = 0;
  const handle = await (await host()).attachAnnotations({
    stage, frameOf: (id) => frames[id] ?? null, activeId: () => current, ctx: /** @type {any} */ ({ api: a.fn }), signal: ac.signal,
    onMarkupButton: (cb) => { slotted++; cb(slot); }, importLayer: o.importLayer ?? (async () => layer.mod),
  });
  return { handle, stage, slot, frames, layer, api: a, ac, doc, win, clock, observers, advance, slotted: () => slotted, show: (id) => { current = id; } };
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

test("the store is this Studio's /api/annotations: a fresh scoped read, a write of the board, and a refused write throws", async () => {
  const s = await setup();
  const records = await s.layer.seen.loads[0];
  assert.deepEqual(records, [{ id: "m1", source: "agent", by: "builder@team", note: "Tighten this" }], "records come back as stored, by and all");
  const read = s.api.calls.find((c) => c.path.startsWith("/api/annotations?"));
  assert.equal(read.path, "/api/annotations?scope=board"); assert.equal(read.fresh, true, "never the shared cache"); assert.equal(read.method, undefined);
  await s.layer.seen.opts.store.save("board", [{ id: "m2", shape: "circle" }]);
  const write = s.api.calls.find((c) => c.path === "/api/annotations");
  assert.equal(write.method, "POST");
  assert.deepEqual(write.body, { scope: "board", base: [{ id: "m1", source: "agent", by: "builder@team", note: "Tighten this" }], records: [{ id: "m2", shape: "circle" }] },
    "the save carries what this page last read, and this Studio applies it in the board's turn");
  const { annotationStore } = await host();
  const refused = annotationStore(/** @type {any} */ ({ api: api({ saveOk: false, boards: { "": [] } }).fn }));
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

// While marking, Esc is the layer's (it puts the drawing tool down). The shell closes a drawer on an Esc nobody handled, so without this
// the same key would also close the conversation beside the app. Marked handled only while markup is on; the key still reaches the layer.
test("Esc while marking is marked handled, so the chat beside the app stays open; with markup off it isn't touched", async () => {
  const s = await setup();
  const key = () => { const e = { key: "Escape", defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } }; s.win.fire("keydown", e); return e; };
  assert.equal(key().defaultPrevented, false, "markup off: Esc is the shell's");
  s.slot.children[0].click();
  assert.equal(key().defaultPrevented, true, "markup on: Esc is the layer's");
  s.handle.destroy();
  assert.equal(key().defaultPrevented, false, "gone with the layer");
});

// The chat beside the app (the shell's drawer, #viewer) keeps its own keys while marking: its composer's Esc is the drawer's, and typing a
// message isn't working on marks, so it doesn't hold back an agent's marks.
const inDrawer = { tagName: "TEXTAREA", closest: (sel) => (sel === "#viewer" ? {} : null) };
const onPage = { tagName: "BODY", closest: () => null };
test("while marking, an Esc in the chat beside the app is left to the chat; an Esc on the page is still the layer's", async () => {
  const s = await setup();
  const key = (target) => { const e = { key: "Escape", target, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } }; s.win.fire("keydown", e); return e; };
  s.slot.children[0].click();
  assert.equal(key(inDrawer).defaultPrevented, false, "the composer's Esc is the drawer's");
  assert.equal(key(onPage).defaultPrevented, true, "on the page, Esc puts the tool down and doesn't close the chat");
  s.handle.destroy();
});

test("while marking, typing in the chat beside the app or in a field outside it doesn't hold back the board; a key on the page does", async () => {
  const s = await setup();
  await s.layer.seen.loads[0];
  s.slot.children[0].click();
  s.api.setBoard("board", [M1, AGENT]);
  s.win.fire("keydown", { key: "a", target: inDrawer });
  await s.advance(2000);
  assert.deepEqual(s.layer.seen.surfaces, ["board"], "a message being typed beside the app: the agent's mark shows on the next poll");
  s.api.setBoard("board", [M1]);
  s.win.fire("keydown", { key: "a", target: { tagName: "INPUT", closest: () => null } });
  await s.advance(2000);
  assert.deepEqual(s.layer.seen.surfaces, ["board", "board"], "nor the sidebar's search");
  s.api.setBoard("board", [M1, AGENT]);
  s.win.fire("keydown", { key: "Delete", target: onPage });
  await s.advance(2000);
  assert.deepEqual(s.layer.seen.surfaces, ["board", "board"], "a shortcut on the page holds this poll");
  await s.advance(2000);
  assert.deepEqual(s.layer.seen.surfaces, ["board", "board", "board"]);
  s.handle.destroy();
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

// KpHtl: a new target keeps the same board, so it's the guarded reload a new document is: never while the person is drawing (it waits for
// a quiet poll), and over a board whose save failed only a re-measure, so the unsaved mark stays.
test("a same-board target change waits while the person draws, and over an unsaved board only re-measures", async () => {
  const inner = { getElementById: (id) => (id === "artifactFrame" ? { tagName: "IFRAME", contentDocument: { id: "in" }, getBoundingClientRect: () => ({ left: 0, top: 0, width: 1, height: 1 }) } : null) };
  const s = await setup({ inner, api: { saveOk: false } }), src = s.frames.board.contentWindow;
  await s.advance(0);
  s.stage.children[0].fire("pointerdown", {});                                  // the person is drawing
  s.handle.message({ t: "annotation-target", frame: "artifactFrame" }, src);
  assert.deepEqual(s.layer.seen.surfaces, [], "not while they draw");
  s.win.fire("pointerup", {});
  await s.advance(2000); await s.advance(2000);
  assert.deepEqual(s.layer.seen.surfaces, ["board"], "once they've stopped, at a quiet poll");
  // A board whose latest save failed: a target change re-measures and keeps the unsaved mark.
  await assert.rejects(s.layer.seen.opts.store.save("board", [{ id: "mine" }]));
  const refreshes = s.layer.seen.refreshes;
  s.handle.message({ t: "annotation-target", frame: null }, src);
  assert.deepEqual(s.layer.seen.surfaces, ["board"], "no reload over the unsaved mark");
  assert.equal(s.layer.seen.refreshes, refreshes + 1, "only a re-measure");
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

// Apps keeps a visited app's frame and attaches a new layer each time the app is shown again. The kept app doesn't load again, so it never
// declares again: what it declared has to outlive the layer, or coming back shows (and saves into) its default board.
test("what an app declared outlives its layer: a new layer over the same frame keeps its board and target; a new frame starts with nothing", async () => {
  const innerDoc = { id: "inner" }, nested = { tagName: "IFRAME", contentDocument: innerDoc, getBoundingClientRect: () => ({ left: 10, top: 20, width: 300, height: 200 }) };
  const outerDoc = { getElementById: (id) => (id === "artifactFrame" ? nested : null) };
  const s = await setup({ inner: outerDoc }), src = s.frames.board.contentWindow;
  s.handle.message({ t: "annotation-context", id: "page-2" }, src); s.handle.message({ t: "annotation-target", frame: "artifactFrame" }, src);
  s.ac.abort();   // the page went (another app was shown); the frame is kept
  const t = await setup({ frames: s.frames }), shell = t.layer.seen.shell;
  assert.equal(shell.scope(), "board\u0000page-2", "back to the same frame: still the board it declared");
  assert.equal(shell.active().context, "page-2");
  assert.equal(t.api.calls.find((c) => c.path.startsWith("/api/annotations?")).path, "/api/annotations?scope=board%00page-2", "the first board read is that one, never the default");
  assert.equal(shell.target().doc, innerDoc, "and marks still anchor inside the frame it named");
  t.ac.abort();
  const u = await setup({ frames: { ...s.frames, board: frame(`${ORIGIN}/surfaces/board.html`, outerDoc) } });
  assert.equal(u.layer.seen.shell.scope(), "board", "a new frame for the app is a new document: it inherits nothing");
  assert.equal(u.layer.seen.shell.target().doc, outerDoc);
  u.ac.abort();
});

test("when Apps drops an app's frame, what it declared goes with it", async (t) => {
  const A = await import("../web/places/apps/index.mjs"), H = await host();
  A._useAnnotations(H); t.after(() => A._useAnnotations(null));
  const { doc } = page(), st = A.frameStage(node("div", doc), (_a, src) => Object.assign(frame(src), { remove() {} }));
  const { el } = st.show({ id: "board", frame: "/surfaces/board.html" });
  const frames = { board: el };
  const s = await setup({ frames });
  s.handle.message({ t: "annotation-context", id: "page-2" }, el.contentWindow);
  s.ac.abort();
  const kept = await setup({ frames });
  assert.equal(kept.layer.seen.shell.scope(), "board\u0000page-2", "kept while the frame is kept");
  kept.ac.abort();
  st.drop("board");
  // The same element can't come back after a drop; reusing it here shows the declaration itself is gone, not only out of reach.
  const after = await setup({ frames });
  assert.equal(after.layer.seen.shell.scope(), "board", "dropped with the frame");
  after.ac.abort();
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

// ---- another side's marks, while the app is open -------------------------------------------------------------------------------------------
const AGENT = { id: "a1", source: "agent", by: "designer@team", note: "Say Publish" };

// The app itself can move what a mark is anchored to (an agent's drive op redraws a card), with nothing for the layer to notice: each quiet
// read re-measures the marks too, so a mark follows its element within a poll, in any app. A reload (a changed board) measures anyway.
test("each quiet board read re-measures the marks, so a mark follows its element when the app moves it", async () => {
  const s = await setup();
  await s.layer.seen.loads[0];
  const before = s.layer.seen.refreshes;
  await s.advance(2000);
  assert.equal(s.layer.seen.refreshes, before + 1, "an unchanged board: re-measured");
  await s.advance(2000);
  assert.equal(s.layer.seen.refreshes, before + 2, "and again on the next read");
  assert.deepEqual(s.layer.seen.surfaces, [], "never reloaded for it, so the person's undo stays");
});

test("an agent's mark shows on the open app without a reload: the board is read again every 2 s and the layer reloads it when it changed", async () => {
  const { BOARD_POLL_MS } = await host();
  assert.equal(BOARD_POLL_MS, 2000);
  const s = await setup();
  await s.layer.seen.loads[0];
  const reads = s.api.reads();
  await s.advance(2000);
  assert.equal(s.api.reads(), reads + 1, "one fresh read of the open board");
  assert.equal(s.api.calls.filter((c) => c.path.startsWith("/api/annotations?")).at(-1).fresh, true);
  assert.deepEqual(s.layer.seen.surfaces, [], "the same board: nothing reloads, and the person's undo stays");
  s.api.setBoard("board", [M1, AGENT]);
  await s.advance(2000);
  assert.deepEqual(s.layer.seen.surfaces, ["board"], "a changed board goes through the layer's own reload (onSurface)");
  assert.deepEqual(await s.layer.seen.loads.at(-1), [M1, AGENT], "and the layer reads the board with the agent's mark");
  await s.advance(2000);
  assert.deepEqual(s.layer.seen.surfaces, ["board"], "once shown, it isn't reloaded again");
  // The same marks in another order are the same board.
  s.api.setBoard("board", [AGENT, M1]);
  await s.advance(2000);
  assert.deepEqual(s.layer.seen.surfaces, ["board"]);
  s.handle.destroy();
});

test("never while the person is drawing or editing: a pressed pointer, activity since the last poll, or typing a note holds the reload", async () => {
  const s = await setup(), overlay = s.layer.seen.shell.overlay;
  await s.layer.seen.loads[0];
  s.api.setBoard("board", [M1, AGENT]);
  // Drawing: the pointer goes down on the overlay and stays down.
  overlay.fire("pointerdown");
  const reads = s.api.reads();
  await s.advance(6000);
  assert.deepEqual(s.layer.seen.surfaces, [], "no reload while a pointer is pressed");
  assert.equal(s.api.reads(), reads, "and no read either");
  // Released: the save that follows a stroke gets a whole poll before any reload.
  s.win.fire("pointerup");
  await s.advance(2000);
  assert.deepEqual(s.layer.seen.surfaces, [], "the poll right after the release waits");
  await s.advance(2000);
  assert.deepEqual(s.layer.seen.surfaces, ["board"], "then the board reloads");
  // Typing a note: the focus is in a text field inside the overlay.
  const note = s.doc.createElement("input"); overlay.append(note); s.doc.activeElement = note;
  s.api.setBoard("board", [M1]);
  await s.advance(6000);
  assert.deepEqual(s.layer.seen.surfaces, ["board"], "no reload while a note is being typed");
  s.doc.activeElement = null;
  await s.advance(2000);
  assert.deepEqual(s.layer.seen.surfaces, ["board", "board"]);
  // A key while markup is on (the layer's shortcuts) is activity too.
  s.slot.children[0].click();
  s.api.setBoard("board", [M1, AGENT]);
  s.win.fire("keydown");
  await s.advance(2000);
  assert.deepEqual(s.layer.seen.surfaces, ["board", "board"], "a shortcut just pressed holds this poll");
  await s.advance(2000);
  assert.deepEqual(s.layer.seen.surfaces, ["board", "board", "board"]);
  s.handle.destroy();
});

test("a save still on its way holds the reload; once it's confirmed, the merged board shows", async () => {
  const s = await setup({ api: { holdWrites: true } }), store = s.layer.seen.opts.store;
  await s.layer.seen.loads[0];
  s.api.setBoard("board", [M1, AGENT]);
  const saving = store.save("board", [M1, { id: "h1", source: "human", note: "mine" }]);
  await s.advance(0);
  assert.equal(s.api.writes().length, 1, "the write was sent and hasn't been answered");
  const reads = s.api.reads();
  await s.advance(6000);
  assert.deepEqual(s.layer.seen.surfaces, [], "no reload while it's on its way");
  assert.equal(s.api.reads(), reads, "and no poll read");
  s.api.release(); await saving;
  await s.advance(2000);
  assert.deepEqual(s.layer.seen.surfaces, ["board"], "the board now holds the agent's mark the page never had: it reloads");
  assert.deepEqual(await s.layer.seen.loads.at(-1), [M1, AGENT, { id: "h1", source: "human", note: "mine" }]);
  s.handle.destroy();
});

test("the poll runs only while an app is on screen and the page is visible; it stops on hide, on switching apps and on destroy", async () => {
  // Nothing on screen: no reads at all.
  const none = await setup({ start: null });
  await none.advance(10000);
  assert.equal(none.api.reads(), 0, "no app shown: no board is read");
  none.handle.destroy();

  const s = await setup();
  await s.layer.seen.loads[0];
  let reads = s.api.reads();
  // Hidden: the timer stops; nothing is read while the page can't be seen.
  s.doc.visibilityState = "hidden"; s.doc.fire("visibilitychange");
  await s.advance(10000);
  assert.equal(s.api.reads(), reads, "hidden: no reads");
  assert.equal(s.clock.timers.length, 0, "and no timer left");
  s.doc.visibilityState = "visible"; s.doc.fire("visibilitychange");
  await s.advance(2000);
  assert.equal(s.api.reads(), reads + 1, "visible again: the poll picks up");
  // Switching apps: the next app's board is the one read.
  s.show("notes"); s.handle.setActive("notes");
  await s.layer.seen.loads.at(-1);
  reads = s.api.reads();
  await s.advance(2000);
  assert.equal(s.api.reads(), reads + 1);
  assert.equal(s.api.calls.filter((c) => c.path.startsWith("/api/annotations?")).at(-1).path, "/api/annotations?scope=notes");
  assert.equal(s.clock.timers.length, 1, "one timer, for the app on screen");
  // Nothing shown any more.
  s.show(null); s.handle.setActive(null);
  reads = s.api.reads();
  await s.advance(10000);
  assert.equal(s.api.reads(), reads, "no app: the poll stops");
  // Destroyed: no timer, no reads, no listeners left.
  s.show("board"); s.handle.setActive("board");
  assert.equal(s.clock.timers.length, 1);
  s.handle.destroy();
  assert.equal(s.clock.timers.length, 0, "destroy clears the timer");
  reads = s.api.reads();
  s.doc.fire("visibilitychange");
  await s.advance(10000);
  assert.equal(s.api.reads(), reads, "nothing is read after destroy, even on visibilitychange");
  assert.deepEqual(s.doc.on.visibilitychange, [], "its listener is gone");
});

// ---- saves keep the other side's marks -----------------------------------------------------------------------------------------------------
test("a page's save applies only what it changed since its last read: an agent's mark added meanwhile is kept, not erased", async () => {
  const s = await setup({ api: { boards: { board: [AGENT] } } }), store = s.layer.seen.opts.store;
  assert.deepEqual(await s.layer.seen.loads[0], [AGENT], "the page holds the agent's mark");
  // Meanwhile another agent marks the app; the page never saw it.
  const LATER = { id: "a2", source: "agent", by: "reviewer@team", note: "Too tight" };
  s.api.setBoard("board", [AGENT, LATER]);
  // The person draws a box: the layer saves its whole list.
  const BOX = { id: "h1", source: "human", shape: "rect", note: "Bigger" };
  await store.save("board", [AGENT, BOX]);
  assert.deepEqual(s.api.board("board"), [AGENT, LATER, BOX], "the mark the page never saw stays; the person's box is added");
  // The person deletes the agent's mark and moves their box: only those two change.
  const MOVED = { ...BOX, anchor: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 } };
  await store.save("board", [MOVED]);
  assert.deepEqual(s.api.board("board"), [LATER, MOVED]);
  // An agent changes its mark; the page's save, which didn't touch it, leaves the agent's version.
  const EDITED = { ...LATER, note: "Too tight on phones" };
  s.api.setBoard("board", [EDITED, MOVED]);
  await store.save("board", [MOVED, { id: "h2", source: "human", note: "and here" }]);
  assert.deepEqual(s.api.board("board"), [EDITED, MOVED, { id: "h2", source: "human", note: "and here" }]);
  s.handle.destroy();
});

test("a save whose board can't be read throws, and nothing is written", async () => {
  const { annotationStore } = await host();
  const a = api({ readOk: false }), store = annotationStore(/** @type {any} */ ({ api: a.fn }));
  await assert.rejects(store.save("board", [{ id: "h1" }]), /couldn't say which marks it holds/);
  assert.equal(a.board("board"), undefined, "never a blind write over marks it couldn't see");
});

// ---- the app's area resizing ---------------------------------------------------------------------------------------------------------------
test("when the app's area resizes (the chat opening beside it), marks are re-measured once it has settled", async () => {
  const { RESIZE_SETTLE_MS } = await host();
  assert.equal(RESIZE_SETTLE_MS, 150);
  const s = await setup();
  const ro = s.observers.find((o) => o.targets.includes(s.stage));
  assert.ok(ro, "the stage's size is watched");
  ro.cb([]); await s.advance(100); ro.cb([]); await s.advance(100); ro.cb([]);
  assert.equal(s.layer.seen.refreshCalls, 0, "not while it's still changing");
  await s.advance(150);
  assert.equal(s.layer.seen.refreshCalls, 1, "once, after it stopped, through the layer's refresh()");
  assert.deepEqual(s.layer.seen.surfaces, [], "re-measured, never reloaded");
  ro.cb([]);
  s.handle.destroy();
  await s.advance(500);
  assert.equal(s.layer.seen.refreshCalls, 1, "a pending re-measure is dropped on destroy");
  assert.equal(ro.disconnected, true, "and the watch ends");
});

// A board read that fails isn't an empty board: the marks this page last held for it stay shown (and stay its base), and only an answer
// that says the board is empty is one.
test("a load whose read fails keeps the marks this page last held; only a real empty answer is an empty board", async () => {
  const { annotationStore } = await host();
  let ok = true, records = [{ id: "m1", source: "agent", note: "Tighten this" }];
  const store = annotationStore(/** @type {any} */ ({ api: async (p) => (p.startsWith("/api/annotations?") ? (ok ? { ok: true, records } : { ok: false, status: 502 }) : { ok: false }) }));
  assert.deepEqual(await store.load("board"), records);
  ok = false;
  assert.deepEqual(await store.load("board"), records, "a failed read keeps the last good marks");
  assert.deepEqual(store.held("board"), records, "and they stay the base for the next save");
  ok = true; records = [];
  assert.deepEqual(await store.load("board"), [], "a board that really is empty reads empty");
  ok = false;
  assert.deepEqual(await store.load("other"), [], "never read: nothing to keep");
  assert.equal(store.held("other"), null, "and no empty base is recorded for it");
});

// A declaration belongs to the document that sent it: a reload keeps the frame element but not its document, so the default board comes
// back until the new document declares. And one recorded before any layer is up (declare) is what the layer reads when it attaches.
test("an app's declared context is its document's: a reload goes back to the default board; one made before the layer starts is kept", async () => {
  const H = await host();
  const docA = { id: "A" }, docB = { id: "B" };
  const el = frame(`${ORIGIN}/surfaces/board.html`, docA);
  assert.equal(H.declare("board", el, { t: "annotation-context", id: "page-2" }), true);
  const s = await setup({ frames: { board: el } });
  assert.equal(s.layer.seen.shell.scope(), "board\u0000page-2", "declared before the layer was up, read when it attaches");
  el.contentDocument = docB;   // the app reloaded: same element, a new document
  assert.equal(s.layer.seen.shell.scope(), "board", "the old document's context no longer applies");
  s.handle.message({ t: "annotation-context", id: "page-3" }, el.contentWindow);
  assert.equal(s.layer.seen.shell.scope(), "board\u0000page-3", "the new document's own declaration does");
  s.ac.abort(); H.forgetDeclared("board");
});

// A kept frame follows its app's current declaration, not only its address: an app that now asks to be unmounted when hidden is, from
// its next switch away; one that now opens in its own tab (popout) loses its frame here at once.
test("the kept frames follow each app's lifecycle as the catalog says now: unmountOnBlur from the next switch, popout at once", async () => {
  const A = await import("../web/places/apps/index.mjs");
  const { doc } = page();
  let removed = [];
  const st = A.frameStage(node("div", doc), (_a, src) => Object.assign(frame(src), { remove() { removed.push(src); } }));
  const board = { id: "board", frame: "/surfaces/board.html" }, notes = { id: "notes", frame: "/surfaces/notes.html" };
  st.show(board); st.show(notes);
  // The catalog now says Board unmounts when hidden, and Notes opens in its own tab.
  st.prune([{ ...board, unmountOnBlur: true }, { ...notes, popout: true }]);
  assert.equal(st.frameOf("notes"), null, "a popout app's frame goes at once"); assert.ok(removed.some((s) => s.includes("notes")));
  assert.ok(st.frameOf("board"), "Board's frame stays until it's switched away from");
  removed = [];
  st.show({ ...board, unmountOnBlur: true }); st.show({ id: "other", frame: "/surfaces/other.html" });
  assert.equal(st.frameOf("board"), null, "switched away: an unmountOnBlur app's frame goes"); assert.ok(removed.some((s) => s.includes("board")));
});

// Saves of one board go one after another: each carries the baseline the save before it left, so an add and then a removal, made while
// the first is still on its way, never leaves the removed mark on the board.
test("saves of one board go one at a time, each from the last save's baseline: an add then a removal never brings the mark back", async () => {
  const { annotationStore } = await host();
  const a = api({ holdWrites: true }), store = annotationStore(/** @type {any} */ ({ api: a.fn }));
  a.setBoard("board", []); await store.load("board");
  const H1 = { id: "h1", source: "human", note: "Bigger" };
  const first = store.save("board", [H1]);           // still on its way (held)
  const second = store.save("board", []);            // the person removed it again
  await new Promise((r) => setImmediate(r));
  a.release(); await first; await second;
  assert.deepEqual(a.board("board"), [], "the removed mark stays removed");
});

// A board whose first read failed has no base, which isn't the same as an empty board; a later quiet read that works loads it, once.
test("a board whose first read failed is loaded by the next quiet read that works, and only once", async () => {
  const s = await setup({ api: { readOk: false } });
  assert.deepEqual(await s.layer.seen.loads[0], [], "the first read failed: nothing to show yet");
  s.api.setReadOk(true);
  await s.advance(2000);
  assert.deepEqual(s.layer.seen.surfaces, ["board"], "the next read that works goes through the layer's own reload");
  assert.deepEqual(await s.layer.seen.loads.at(-1), [M1]);
  await s.advance(2000);
  assert.deepEqual(s.layer.seen.surfaces, ["board"], "once loaded, it isn't reloaded again");
  s.handle.destroy();
});

// The app on screen loading a new document (a link inside it, a reload) is the same event as a new app: the layer is told, so it reads
// the board the new document is on (its default until it declares), never the old document's.
test("the app on screen loading a new document tells the layer, so it reads that document's board", async () => {
  const H = await host();
  const el = frame(`${ORIGIN}/surfaces/board.html`, { id: "A" });
  el.on = {}; el.addEventListener = (t, fn) => { (el.on[t] ??= []).push(fn); }; el.removeEventListener = (t, fn) => { el.on[t] = (el.on[t] ?? []).filter((f) => f !== fn); };
  H.declare("board", el, { t: "annotation-context", id: "page-2" });
  const s = await setup({ frames: { board: el } });
  assert.equal(s.layer.seen.shell.scope(), "board\u0000page-2");
  el.contentDocument = { id: "B" }; for (const fn of [...(el.on.load ?? [])]) fn({});
  assert.deepEqual(s.layer.seen.surfaces, ["board"], "told once the new document has loaded");
  assert.equal(s.layer.seen.shell.scope(), "board", "and its board is the new document's default");
  s.handle.destroy();
  assert.equal((el.on.load ?? []).length, 0, "let go with the layer");
  H.forgetDeclared("board");
});

// A mark drawn while the board couldn't be read (the runtime briefly away) is refused, and the layer keeps it: the next read that works
// never reloads over it before it's saved, whether nothing was held yet or another writer changed the board meanwhile.
test("a board whose latest save failed isn't reloaded over by the poll until a save or a load of it works", async () => {
  const s = await setup({ api: { readOk: false } });
  assert.deepEqual(await s.layer.seen.loads[0], [], "the first read failed: nothing held");
  await assert.rejects(s.layer.seen.opts.store.save("board", [{ id: "p1", source: "person", note: "drawn meanwhile" }]), "the save is refused while the board can't be read");
  s.api.setReadOk(true);
  await s.advance(2000);
  assert.deepEqual(s.layer.seen.surfaces, [], "the person's unsaved mark isn't replaced by the stored board");
  // Once a save of it works, the board is the page's again, and the poll follows other writers as before.
  await s.layer.seen.opts.store.save("board", [{ id: "p1", source: "person", note: "drawn meanwhile" }]);
  s.api.setBoard("board", [{ id: "p1", source: "person", note: "drawn meanwhile" }, AGENT]);
  await s.advance(2000);
  assert.deepEqual(s.layer.seen.surfaces, ["board"]);
  s.handle.destroy();
});

// A new document loading in the app's frame (a link, a reload) doesn't reload over a mark whose save failed either: on the same board it's
// only re-measured, whether the load comes at once or waits for the person to stop.
test("a new document loaded over a board whose save failed keeps the person's unsaved mark", async () => {
  const el = frame(`${ORIGIN}/surfaces/board.html`, { id: "A" });
  el.on = {}; el.addEventListener = (t, fn) => { (el.on[t] ??= []).push(fn); }; el.removeEventListener = (t, fn) => { el.on[t] = (el.on[t] ?? []).filter((f) => f !== fn); };
  const s = await setup({ frames: { board: el }, api: { readOk: false } }), overlay = s.layer.seen.shell.overlay;
  await s.layer.seen.loads[0];
  await assert.rejects(s.layer.seen.opts.store.save("board", [{ id: "p1", source: "person", note: "drawn meanwhile" }]));
  s.api.setReadOk(true);
  const load = () => { for (const fn of [...(el.on.load ?? [])]) fn({}); };
  let before = s.layer.seen.refreshes;
  el.contentDocument = { id: "B" }; load();
  assert.deepEqual(s.layer.seen.surfaces, [], "a load at once: the unsaved mark isn't replaced by the stored board");
  assert.ok(s.layer.seen.refreshes > before, "it's re-measured instead");
  overlay.fire("pointerdown"); el.contentDocument = { id: "C" }; load(); s.win.fire("pointerup");
  before = s.layer.seen.refreshes;
  await s.advance(2000); await s.advance(2000);
  assert.deepEqual(s.layer.seen.surfaces, [], "a load while drawing, told at the next quiet moment: still not replaced");
  assert.ok(s.layer.seen.refreshes > before);
  s.handle.destroy();
});

// An app that loads a new document while the person is drawing (its own timer, a live reload) doesn't drop the stroke under way: the
// layer is told at the next quiet moment.
test("a new document loaded while the person is drawing tells the layer only once they've stopped", async () => {
  const el = frame(`${ORIGIN}/surfaces/board.html`, { id: "A" });
  el.on = {}; el.addEventListener = (t, fn) => { (el.on[t] ??= []).push(fn); }; el.removeEventListener = (t, fn) => { el.on[t] = (el.on[t] ?? []).filter((f) => f !== fn); };
  const s = await setup({ frames: { board: el } }), overlay = s.layer.seen.shell.overlay;
  await s.layer.seen.loads[0];
  overlay.fire("pointerdown");
  el.contentDocument = { id: "B" }; for (const fn of [...(el.on.load ?? [])]) fn({});
  assert.deepEqual(s.layer.seen.surfaces, [], "not while the pointer is down");
  s.win.fire("pointerup");
  await s.advance(2000);
  assert.deepEqual(s.layer.seen.surfaces, [], "nor in the poll right after the stroke");
  await s.advance(2000);
  assert.deepEqual(s.layer.seen.surfaces, ["board"], "then, once quiet, the layer reads the new document's board");
  await s.advance(2000);
  assert.deepEqual(s.layer.seen.surfaces, ["board"], "once");
  s.handle.destroy();
});

// A store whose board reads wait until the test answers them (each read is a deferred, answered in order), and whose saves answer as `saves`
// says. For the load/save races: a read begun before a save, answered after it.
function heldApi({ boards = {}, saveOk = true, holdWrites = false } = {}) {
  const held = new Map(Object.entries(boards)), pending = [], writes = [];
  let release = () => {}, gate = holdWrites ? new Promise((r) => { release = r; }) : null;
  const copy = (v) => JSON.parse(JSON.stringify(v));
  const fn = async (p, init = {}) => {
    if (p.startsWith("/api/annotations?scope=")) {
      const scope = decodeURIComponent(p.split("=")[1]);
      let answer; const gate = new Promise((r) => { answer = r; });
      pending.push({ scope, answer: (records = held.get(scope) ?? []) => answer({ ok: true, scope, records: copy(records) }), fail: () => answer({ ok: false, status: 502 }) });
      return gate;
    }
    if (p === "/api/annotations") {
      writes.push(copy(init.body));
      if (gate) await gate;
      if (!saveOk) return { ok: false, status: 502, why: "The apps runtime isn't answering." };
      const { mergeBoard } = await host();
      held.set(init.body.scope, copy(mergeBoard(held.get(init.body.scope) ?? [], init.body.base, init.body.records)));
      return { ok: true };
    }
    return { ok: false, status: 404 };
  };
  return { fn, pending, writes, board: (scope) => held.get(scope), next: () => pending.shift(), setSaveOk: (v) => { saveOk = v; }, release: () => release() };
}

// KpHtY: a load begun before the person drew, answered after that mark's save failed, must not hand back the older board: the layer would
// replace its list with it and the unsaved mark would be gone from the page (the board never had it).
test("a load begun before a failed save, answered after it, keeps the page's newer unsaved marks and their unsaved state", async () => {
  const { annotationStore } = await host();
  const old = { id: "old", note: "kept" }, drawn = { id: "new", note: "drawn meanwhile" };
  const a = heldApi({ boards: { board: [old] }, saveOk: false }), store = annotationStore(/** @type {any} */ ({ api: a.fn }));
  const first = store.load("board"); await flush(); a.next().answer(); assert.deepEqual(await first, [old]);
  const reload = store.load("board"); await flush();                       // a poll's reload, still being read
  await assert.rejects(store.save("board", [old, drawn]));                   // the person draws; the save fails
  assert.equal(store.unsaved("board"), true);
  a.next().answer();                                                           // the older read answers now
  assert.deepEqual(await reload, [old, drawn], "the page's newer marks, not the older board");
  assert.equal(store.unsaved("board"), true, "still unsaved: the board doesn't have the new mark");
  assert.deepEqual(store.held("board"), [old], "the board as read stays the base for the next save");
  // A save that worked after the read began: the load answers the saved list, the newer one.
  a.setSaveOk(true);
  const again = store.load("board"); await flush();
  await store.save("board", [old, drawn]);
  a.next().answer([old]);
  assert.deepEqual(await again, [old, drawn], "the saved list, newer than the read");
  assert.equal(store.unsaved("board"), false);
});

// KpHtY: the older read answers while the save is still on its way (its POST not yet back). The page's list is the one
// being saved, not the board as read: handing back the older board drops the new mark, and the next save would then remove it from the
// board too (the base would carry it). Whether that save then works or fails, the mark stays.
for (const outcome of ["works", "fails"]) test(`an older load answered while a save is still on its way keeps the mark being saved (the save ${outcome})`, async () => {
  const { annotationStore } = await host();
  const old = { id: "old", note: "kept" }, drawn = { id: "new", note: "drawn meanwhile" };
  const a = heldApi({ boards: { board: [old] }, holdWrites: true, saveOk: outcome === "works" }), store = annotationStore(/** @type {any} */ ({ api: a.fn }));
  const first = store.load("board"); await flush(); a.next().answer(); assert.deepEqual(await first, [old]);
  const reload = store.load("board"); await flush();                       // a poll's reload, still being read
  const saving = store.save("board", [old, drawn]); await flush();            // the person draws; the save's POST is on its way
  a.next().answer();                                                           // the older read answers first
  assert.deepEqual(await reload, [old, drawn], "the list being saved, not the older board");
  a.release();
  if (outcome === "works") {
    await saving;
    assert.deepEqual(a.board("board"), [old, drawn]);
    assert.deepEqual(store.held("board"), [old, drawn], "the saved list is the base now");
  } else {
    await assert.rejects(saving);
    assert.equal(store.unsaved("board"), true, "the board doesn't have the mark, and the page still shows it");
    assert.deepEqual(store.held("board"), [old], "the board as read stays the base");
  }
});

// The SDK layer's own board handling (@openrig/studio 0.9.0-pre.6, app/annotations.js: loadSurface, add and write), over the real store:
// loadSurface moves state.scope to the new board BEFORE its read replaces state.records, and a mark added meanwhile is written with
// save(state.scope, state.records), so the new board's name with the old board's list. This drives that exact order.
function sdkLayer(store) {
  const state = { scope: null, records: [], loading: 0 };
  return {
    state,
    async loadSurface(scope) { const token = ++state.loading; state.scope = scope; state.records = JSON.parse(JSON.stringify(await store.load(scope))); return token === state.loading; },
    add(mark) { state.records.push(mark); return store.save(state.scope, JSON.parse(JSON.stringify(state.records))); },
    remove(id) { state.records = state.records.filter((r) => r.id !== id); return store.save(state.scope, JSON.parse(JSON.stringify(state.records))); },
  };
}

// KpHtb (Major): a mark drawn while the layer moves to another board is kept for the board it was drawn on, shown there once
// that board's read answers, and saved there; the old board's marks never move. No second draw.
test("a mark drawn during a switch to a new board lands on that board, shown without a redraw; the old board's marks never move", async () => {
  const { annotationStore } = await host();
  const old = { id: "old", note: "on the first page" }, drawn = { id: "new", note: "drawn during the switch" };
  const a = heldApi({ boards: { board: [old], "board\u0000page-2": [] } }), store = annotationStore(/** @type {any} */ ({ api: a.fn })), layer = sdkLayer(store);
  const first = layer.loadSurface("board"); await flush(); a.next().answer(); await first;
  const switching = layer.loadSurface("board\u0000page-2"); await flush();   // its read is on its way
  let settled = false;
  const saved = layer.add(drawn).then(() => { settled = true; });           // the person draws: save(new board, [old, new])
  await flush();
  assert.equal(a.writes.length, 0, "nothing written yet: that list is the old board's");
  assert.equal(store.unsaved("board\u0000page-2"), true, "truthfully not saved yet");
  assert.deepEqual(store.pending("board\u0000page-2"), [drawn], "kept for its own board");
  assert.equal(settled, false);
  a.next().answer();                                                          // the new board's read answers
  assert.equal(await switching, true);
  assert.deepEqual(layer.state.records, [drawn], "the layer shows the new board with the mark, no redraw");
  await saved;
  assert.equal(settled, true, "the person's save settles once it's on its board");
  assert.deepEqual(a.board("board\u0000page-2"), [drawn], "saved to the board it was drawn on");
  assert.deepEqual(a.board("board"), [old], "the first board keeps its own marks");
  assert.ok(a.writes.every((w) => !w.records.some((r) => r.id === "old") || w.scope === "board"), "no write ever carried the old board's mark to another board");
  assert.equal(store.unsaved("board\u0000page-2"), false);
});

test("a mark drawn while going back to a board read before lands there with that board's own marks; neither board takes the other's", async () => {
  const { annotationStore } = await host();
  const a1 = { id: "a1", note: "board A" }, b1 = { id: "b1", note: "board B" }, drawn = { id: "x", note: "drawn going back" };
  const a = heldApi({ boards: { A: [a1], B: [b1] } }), store = annotationStore(/** @type {any} */ ({ api: a.fn })), layer = sdkLayer(store);
  let l = layer.loadSurface("A"); await flush(); a.next().answer(); await l;
  l = layer.loadSurface("B"); await flush(); a.next().answer(); await l;
  const back = layer.loadSurface("A"); await flush();
  const saved = layer.add(drawn); await flush();                              // save(A, [b1, x])
  a.next().answer(); await back;
  assert.deepEqual(layer.state.records, [a1, drawn], "A's own mark and the new one");
  await saved;
  assert.deepEqual(a.board("A"), [a1, drawn]);
  assert.deepEqual(a.board("B"), [b1], "B keeps its own marks");
});

test("a mark drawn during a switch whose read fails is still saved to its board, adding only it; if that save fails it stays shown and unsaved", async () => {
  const { annotationStore } = await host();
  const old = { id: "old", note: "first page" }, there = { id: "there", note: "already on page 2" }, drawn = { id: "new", note: "drawn during the switch" };
  for (const saveOk of [true, false]) {
    const a = heldApi({ boards: { board: [old], "board\u0000page-2": [there] }, saveOk }), store = annotationStore(/** @type {any} */ ({ api: a.fn })), layer = sdkLayer(store);
    const first = layer.loadSurface("board"); await flush(); a.next().answer(); await first;
    const switching = layer.loadSurface("board\u0000page-2"); await flush();
    const saved = layer.add(drawn); await flush();
    a.next().fail();                                                          // the new board can't be read
    await switching;
    assert.deepEqual(layer.state.records, [drawn], "the page keeps showing the mark");
    if (saveOk) {
      await saved;
      assert.deepEqual(a.board("board\u0000page-2"), [there, drawn], "added to its board; the board's own mark stays (a base of none removes nothing)");
      assert.equal(store.unsaved("board\u0000page-2"), false);
    } else {
      await assert.rejects(saved);
      assert.equal(store.unsaved("board\u0000page-2"), true, "truthfully unsaved, and no poll reloads over it");
      assert.deepEqual(a.board("board\u0000page-2"), [there], "nothing written");
    }
    assert.deepEqual(a.board("board"), [old], "the first board keeps its own marks");
  }
});

test("a switch with nothing new drawn writes nothing anywhere; a same-board refresh saves as before", async () => {
  const { annotationStore } = await host();
  const old = { id: "old", note: "first page" };
  const a = heldApi({ boards: { board: [old], "board\u0000page-2": [] } }), store = annotationStore(/** @type {any} */ ({ api: a.fn })), layer = sdkLayer(store);
  const first = layer.loadSurface("board"); await flush(); a.next().answer(); await first;
  const switching = layer.loadSurface("board\u0000page-2"); await flush();
  await store.save("board\u0000page-2", [old]);                                  // the old list again, nothing new
  a.next().answer(); await switching;
  assert.equal(a.writes.length, 0, "nothing written: no mark of the old board moves");
  assert.deepEqual(layer.state.records, []);
  // A refresh of the board the layer shows: the normal save.
  const drawn = { id: "n", note: "on page 2" };
  await layer.add(drawn);
  assert.deepEqual(a.board("board\u0000page-2"), [drawn]);
});

// A mark drawn during the switch and then undone (or deleted) before the new board's read answers is gone: the layer's list is the
// truth, so nothing of it is kept, shown or saved, and the person's saves settle.
test("a mark drawn and then undone during a switch is neither shown nor saved once the new board's read answers", async () => {
  const { annotationStore } = await host();
  const old = { id: "old", note: "first page" }, drawn = { id: "new", note: "drawn, then undone" }, kept = { id: "kept", note: "drawn and kept" };
  const a = heldApi({ boards: { board: [old], "board\u0000page-2": [] } }), store = annotationStore(/** @type {any} */ ({ api: a.fn })), layer = sdkLayer(store);
  const first = layer.loadSurface("board"); await flush(); a.next().answer(); await first;
  const switching = layer.loadSurface("board\u0000page-2"); await flush();
  const drew = layer.add(drawn); await flush();
  const undid = layer.remove("new"); await flush();                           // undone before the read answers
  assert.deepEqual(store.pending("board\u0000page-2"), [], "nothing is waiting any more");
  await drew; await undid;                                                     // both of the person's saves settle
  a.next().answer(); await switching;
  assert.deepEqual(layer.state.records, [], "the undone mark doesn't come back");
  assert.equal(a.writes.length, 0, "and nothing is written");
  assert.equal(store.unsaved("board\u0000page-2"), false);
  // Two drawn, one removed: only the one still in the layer's list lands.
  const back = layer.loadSurface("board"); await flush(); a.next().answer(); await back;
  const again = layer.loadSurface("board\u0000page-2"); await flush();
  const one = layer.add(drawn), two = layer.add(kept); await flush();
  const three = layer.remove("new"); await flush();
  a.next().answer(); await again; await Promise.all([one, two, three]);
  assert.deepEqual(layer.state.records, [kept]);
  assert.deepEqual(a.board("board\u0000page-2"), [kept], "only the mark still drawn is saved");
  assert.deepEqual(a.board("board"), [old]);
});
