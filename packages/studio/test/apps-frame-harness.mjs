// A small stand-in page for the Apps place's open app, for the Node tests: the main area (.vmain) the place's stage sits beside, the frames
// it keeps there, the app frames' windows (what they were sent, where their fragment was moved) and window messages. The place draws with
// lit-html; as in tpl-string.mjs, a template is read as the HTML a browser would hold, and the page's few named parts are plain objects.
// Real drawing in a browser is the test/browser harnesses' job.
import assert from "node:assert/strict";
import { toHtml } from "./browser/tpl-string.mjs";
import * as A from "../web/places/apps/index.mjs";   // a namespace: a test of a missing piece fails on its own, not at load
const apps = A.default, useAnnotations = (m) => A._useAnnotations?.(m);

export const ORIGIN = "http://studio.test";

/** An app frame's window: postMessage is recorded, and its location's replace() (a fragment move without a reload). */
export function fakeWin(href) {
  const w = { sent: [], replaced: [], location: { href, replace(u) { w.replaced.push(u); w.location.href = u; } }, postMessage(m, o) { w.sent.push([m, o]); } };
  return w;
}

function node(doc, tag) {
  const n = {
    tagName: tag.toUpperCase(), ownerDocument: doc, style: {}, dataset: {}, children: [], className: "", hidden: false, isConnected: false, parentElement: null, html: "", textContent: "",
    // lit-html's render() hands each value to a container's part: the HTML is kept as text.
    _$litPart$: { _$AI: (v) => { n.html = toHtml(v); } },
    append(c) { c.parentElement = n; c.isConnected = n.isConnected; n.children.push(c); },
    after(c) { const p = n.parentElement; c.parentElement = p; c.isConnected = true; p.children.splice(p.children.indexOf(n) + 1, 0, c); },
    remove() { const p = n.parentElement; if (p) p.children = p.children.filter((x) => x !== n); n.parentElement = null; n.isConnected = false; for (const c of n.children) c.isConnected = false; },
    replaceChildren(...c) { n.children = []; for (const x of c) n.append(x); },
    querySelector(sel) {
      if (sel !== "iframe") return null;
      const m = /<iframe title="([^"]*)" src="([^"]*)"/.exec(n.html);
      return m ? frameEl(m[1], m[2].replace(/&amp;/g, "&")) : null;
    },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    addEventListener() {}, closest: () => null,
    // Attributes set by hand after the page is drawn (a pressed button): kept here, read back by getAttribute.
    attrs: {}, setAttribute(k, v) { n.attrs[k] = String(v); }, getAttribute(k) { return n.attrs[k] ?? null; },
  };
  return n;
}
/** An iframe the place made: its title and address, hidden or shown, and its own window. */
// src is a property that counts its writes (srcWrites): assigning src, even the same address, navigates a real frame, so a kept frame
// that's shown again must see none (a reload would lose the app's state). loads counts load listeners, which a reload doesn't change.
function frameEl(title, src) {
  let at = src;
  const f = { tagName: "IFRAME", title, get src() { return at; }, set src(v) { f.srcWrites++; at = v; }, srcWrites: 0,
    hidden: false, style: {}, isConnected: false, parentElement: null, contentWindow: fakeWin(new URL(src, ORIGIN).href), loads: 0,
    addEventListener(t) { if (t === "load") f.loads++; },
    remove() { const p = f.parentElement; if (p) p.children = p.children.filter((x) => x !== f); f.parentElement = null; f.isConnected = false; } };
  return f;
}

/** A page: the shell's main area with the place's slot in it, the place's ctx, the window, and helpers to open an app, leave Apps and send
 *  a frame's message. list: the host's app list (/api/studio/apps). */
export function page(list, { agents = null, lead = "lead@team", annotations = { attachAnnotations: async () => null } } = {}) {
  const doc = { createElement: (tag) => node(doc, tag) };
  const shell = node(doc, "openrig-shell"); shell.isConnected = true;
  const vmain = node(doc, "div"); vmain.className = "vmain"; shell.append(vmain);
  // The place's slot: its page is the HTML of the root mount() made; its named parts are objects, new for each drawn page.
  let parts = new Map(), root = null;
  const el = {
    ownerDocument: doc, closest: (sel) => (sel === ".vmain" ? vmain : null),
    replaceChildren(r) { root = r; parts = new Map(); if (r) { r.parentNode = el; r.isConnected = true; } },
    get innerHTML() { return root?.html ?? ""; },
    querySelector(sel) {
      const html = root?.html ?? "";
      if (sel === "iframe") { const m = /<iframe title="([^"]*)" src="([^"]*)"/.exec(html); if (!m) return null; if (!parts.has(sel)) parts.set(sel, frameEl(m[1], m[2])); return parts.get(sel); }
      const id = /^#([\w-]+)$/.exec(sel)?.[1], cls = /^\.([\w-]+)$/.exec(sel)?.[1], attr = /^\[([\w-]+)\]$/.exec(sel)?.[1];
      const there = id ? html.includes(`id="${id}"`) : cls ? new RegExp(`class="[^"]*\\b${cls}\\b`).test(html) : attr ? html.includes(attr) : false;
      if (!there) return null;
      if (!parts.has(sel)) { const p = node(doc, "span"); p.isConnected = true; p.closest = (s) => (s === ".vmain" ? vmain : null); parts.set(sel, p); }
      return parts.get(sel);
    },
  };
  const listeners = new Set(), others = new Map(), went = [], peeks = [], opened = [], store = new Map();
  const ctx = {
    api: async (u) => (u === "/api/studio/apps" ? { apps: list, archive: { state: "available" } } : u === "/api/studio/agents" ? agents ?? { ok: false, why: "no roster" } : { ok: false }),
    href: (r) => (r.agent !== undefined ? `/agents/${r.agent}` : `/apps${r.app ? `/${r.app}` : ""}`) + (r.peek ? `?peek=${r.peek.kind}:${r.peek.ref}` : ""),
    go: (u, o) => went.push([u, o?.replace === true]), peek: (t) => peeks.push(t), lead,
    store: { get: (k, d = null) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) }, refreshSidebar() {},
  };
  const saved = { window: globalThis.window, location: globalThis.location, open: globalThis.open, navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator") };
  // Window events: frame messages, and the rest by type (the drawer's or-drawer-open and or-drawer-close bubble up to it); a listener added
  // with a signal goes when it aborts.
  globalThis.window = {
    addEventListener: (t, fn, o) => {
      if (t === "message") { listeners.add(fn); return; }
      if (!others.has(t)) others.set(t, new Set()); others.get(t).add(fn);
      o?.signal?.addEventListener("abort", () => others.get(t)?.delete(fn), { once: true });
    },
    removeEventListener: (t, fn) => { if (t === "message") listeners.delete(fn); else others.get(t)?.delete(fn); },
  };
  globalThis.location = { origin: ORIGIN, pathname: "/apps", search: "", href: `${ORIGIN}/apps` };
  globalThis.open = (u, name, features) => { opened.push([u, name, features]); return null; };
  let active = false;   // navigator.userActivation.isActive: a click just happened
  Object.defineProperty(globalThis, "navigator", { value: { userActivation: { get isActive() { return active; } } }, configurable: true, writable: true });
  useAnnotations(annotations);
  let ctrl = null;
  const at = (path, peek = "") => { globalThis.location.pathname = path; globalThis.location.search = peek ? `?peek=${peek}` : ""; globalThis.location.href = ORIGIN + path + globalThis.location.search; };
  return {
    el, ctx, doc, shell, vmain, went, peeks, opened, listeners,
    /** The stage beside the main area, if the place made one. */
    get stage() { return shell.children.find((c) => c.className === "ap-stage") ?? null; },
    /** Its frames, in order. */
    get frames() { return this.stage?.children.filter((c) => c.tagName === "IFRAME") ?? []; },
    part: (sel) => el.querySelector(sel),
    /** An app's frame by its title: kept in the stage, or drawn in the page. */
    frame(title) {
      const inline = el.querySelector("iframe"), f = this.frames.find((x) => x.title === title) ?? (inline?.title === title ? inline : null);
      assert.ok(f, `${title} has a frame here`); return f;
    },
    /** Open /apps/<key> (or the Apps page with ""), as the shell does: the address changes, the last draw is stopped, the place draws. */
    async open(key, { peek = "", click = false } = {}) {
      at(key ? `/apps/${key}` : "/apps", peek); ctrl?.abort(); ctrl = new AbortController(); active = click;
      await apps.main(el, { app: key }, ctx, ctrl.signal); active = false;
      await new Promise((r) => setTimeout(r, 0));   // what the page starts without waiting for (the annotation layer) settles too
    },
    /** Go to another place: Apps' draw is stopped there. */
    leave(path = "/home") { at(path); ctrl?.abort(); ctrl = null; },
    /** The shell's drawer opened on a reading (peek, e.g. "app-agent:keeper@team") or closed (peek null), as its event reaches the window. */
    drawer(peek) { const target = { id: "viewer", dataset: peek ? { peek } : {} }; for (const fn of [...(others.get(peek ? "or-drawer-open" : "or-drawer-close") ?? [])]) fn({ target }); },
    /** A frame's message, as the window gets it. */
    send(source, data, origin = ORIGIN) { for (const fn of [...listeners]) fn({ origin, source, data }); },
    done() {
      at("/home"); ctrl?.abort();   // leaving Apps lets its frames go, so the next page starts clean
      useAnnotations(null);
      globalThis.window = saved.window; globalThis.location = saved.location; globalThis.open = saved.open;
      if (saved.navigator) Object.defineProperty(globalThis, "navigator", saved.navigator); else delete globalThis.navigator;
    },
  };
}
