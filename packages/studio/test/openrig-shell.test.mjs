// <openrig-shell> (web/kit/openrig-shell.mjs; web/shell/openrig-shell.mjs re-exports it): the shared app shell's behaviour, in Node with a minimal DOM shim (no dependencies). The shim
// models what the element uses: elements and attributes, open shadow roots, named slots and their assignment, a composed event path, a
// custom-element registry and a ResizeObserver the test drives. Layout and styling are checked in a browser (the demo page's screenshots).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

// ---------- the shim ----------
class ShimEvent {
  constructor(type, init = {}) { Object.assign(this, { type, bubbles: !!init.bubbles, composed: !!init.composed, detail: init.detail ?? null, key: init.key, relatedTarget: init.relatedTarget ?? null }); this._path = []; this._stop = false; }
  composedPath() { return this._path.slice(); }
  stopPropagation() { this._stop = true; }
  preventDefault() { this.defaultPrevented = true; }
}
const parseSel = (sel) => sel.split(",").map((part) => {
  const s = part.trim(), m = { tag: null, attrs: [], classes: [], id: null };
  const re = /^([a-zA-Z][\w-]*)|\[([\w-]+)(?:([~]?=)['"]?([^'"\]]*)['"]?)?\]|\.([\w-]+)|#([\w-]+)/y;
  let x; re.lastIndex = 0;
  while (re.lastIndex < s.length && (x = re.exec(s))) {
    if (x[1]) m.tag = x[1].toLowerCase(); else if (x[2]) m.attrs.push([x[2], x[3], x[4]]); else if (x[5]) m.classes.push(x[5]); else if (x[6]) m.id = x[6];
  }
  return m;
});
class ShimNode {
  constructor() { this.parentNode = null; this.childNodes = []; this._listeners = {}; }
  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  append(...kids) { for (let k of kids) { if (typeof k === "string") k = new ShimText(k); k.parentNode?.removeChild(k); k.parentNode = this; this.childNodes.push(k); if (this.isConnected) connectTree(k); } }
  appendChild(k) { this.append(k); return k; }
  insertBefore(k, ref) { if (!ref) return this.append(k), k; k.parentNode?.removeChild(k); const i = this.childNodes.indexOf(ref); k.parentNode = this; this.childNodes.splice(i, 0, k); if (this.isConnected) connectTree(k); return k; }
  prepend(k) { return this.insertBefore(k, this.childNodes[0] ?? null); }
  removeChild(k) { const i = this.childNodes.indexOf(k); if (i >= 0) this.childNodes.splice(i, 1); k.parentNode = null; disconnectTree(k); return k; }
  remove() { this.parentNode?.removeChild(this); }
  get textContent() { return this.childNodes.map((n) => n.textContent).join(""); }
  set textContent(v) { this.childNodes = []; if (v !== "") this.append(String(v)); }
  get isConnected() { let n = this; while (n) { if (n === globalThis.document) return true; n = n.parentNode ?? n.host; } return false; }
  getRootNode() { let n = this; while (n.parentNode) n = n.parentNode; return n; }
  addEventListener(t, fn) { (this._listeners[t] ??= []).push(fn); }
  removeEventListener(t, fn) { this._listeners[t] = (this._listeners[t] ?? []).filter((f) => f !== fn); }
  dispatchEvent(e) {
    const path = []; let n = this;
    while (n) { path.push(n); n = eventParent(n); }
    e._path = path; e.target = this;
    for (const node of e.bubbles ? path : [this]) { for (const fn of node._listeners[e.type] ?? []) fn.call(node, e); if (e._stop) break; }
    return !e.defaultPrevented;
  }
  querySelectorAll(sel) { const out = [], walk = (n) => { for (const c of n.children) { if (c.matches(sel)) out.push(c); walk(c); } }; walk(this); return out; }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
}
class ShimText extends ShimNode { constructor(d) { super(); this.nodeType = 3; this.data = d; } get textContent() { return this.data; } set textContent(v) { this.data = String(v); } }
class ShimElement extends ShimNode {
  constructor(tag) { super(); this.nodeType = 1; this.tagName = (tag || "").toUpperCase(); this._attrs = new Map(); this.shadowRoot = null;
    const props = (this._props = new Map()); this.style = { setProperty: (k, v) => props.set(k, v), getPropertyValue: (k) => props.get(k) ?? "" }; }
  get localName() { return this.tagName.toLowerCase(); }
  getAttribute(k) { return this._attrs.has(k) ? this._attrs.get(k) : null; }
  hasAttribute(k) { return this._attrs.has(k); }
  setAttribute(k, v) { const was = this.getAttribute(k); this._attrs.set(k, String(v)); this._changed(k, was, String(v)); }
  removeAttribute(k) { if (!this._attrs.has(k)) return; const was = this._attrs.get(k); this._attrs.delete(k); this._changed(k, was, null); }
  toggleAttribute(k, force) { const on = force === undefined ? !this.hasAttribute(k) : !!force; if (on && !this.hasAttribute(k)) this.setAttribute(k, ""); else if (!on) this.removeAttribute(k); return on; }
  _changed(k, was, now) { if (this.constructor.observedAttributes?.includes(k) && this.attributeChangedCallback) this.attributeChangedCallback(k, was, now); }
  get hidden() { return this.hasAttribute("hidden"); }
  set hidden(v) { this.toggleAttribute("hidden", !!v); }
  get id() { return this.getAttribute("id") ?? ""; }
  get dataset() { const el = this; return new Proxy({}, { get: (_, k) => el.getAttribute(`data-${String(k)}`) ?? undefined, set: (_, k, v) => { el.setAttribute(`data-${String(k)}`, v); return true; } }); }
  matches(sel) {
    return parseSel(sel).some((m) => (!m.tag || m.tag === this.localName) && (!m.id || this.id === m.id)
      && m.classes.every((c) => (this.getAttribute("class") ?? "").split(/\s+/).includes(c))
      && m.attrs.every(([k, op, v]) => this.hasAttribute(k) && (!op || (op === "=" ? this.getAttribute(k) === v : this.getAttribute(k).split(/\s+/).includes(v)))));
  }
  attachShadow() { this.shadowRoot = new ShimShadowRoot(this); return this.shadowRoot; }
  getBoundingClientRect() { return { width: 1280, height: 900 }; }
  // Compare focus as a boolean (assert.equal(document.activeElement === x, true, ...)): a FAILING assert.equal of two of these stand-ins
  // makes node build a diff of huge circular objects that can run away with memory.
  focus() { globalThis.document.activeElement = this; }
  click() { this.dispatchEvent(new ShimEvent("click", { bubbles: true, composed: true })); }
  // Slots: the host's children whose slot attribute names this slot (or none, for the default slot).
  assignedNodes() {
    const root = this.getRootNode(); if (!(root instanceof ShimShadowRoot)) return [];
    const name = this.getAttribute("name") ?? "";
    return root.host.childNodes.filter((n) => (n.nodeType === 1 ? (n.getAttribute("slot") ?? "") : "") === name && (n.nodeType === 1 || name === ""));
  }
  assignedElements() { return this.assignedNodes().filter((n) => n.nodeType === 1); }
}
class ShimShadowRoot extends ShimNode { constructor(host) { super(); this.nodeType = 11; this.host = host; } }
class ShimDocument extends ShimNode {
  constructor() { super(); this.nodeType = 9; this.body = new ShimElement("body"); this.body.parentNode = this; this.childNodes.push(this.body); this.activeElement = this.body; }
  createElement(tag) { const C = registry.map.get(tag.toLowerCase()); if (C) { const el = new C(); el.tagName = tag.toUpperCase(); return el; } return new ShimElement(tag); }
  createElementNS(_ns, tag) { return new ShimElement(tag); }
}
function eventParent(n) {
  if (n instanceof ShimShadowRoot) return n.host;
  const p = n.parentNode;
  if (p && p.shadowRoot && n.nodeType === 1) {   // a slotted child's next stop is its slot
    const name = n.getAttribute("slot") ?? "";
    const slot = p.shadowRoot.querySelectorAll("slot").find((s) => (s.getAttribute("name") ?? "") === name);
    if (slot) return slot;
  }
  return p;
}
function connectTree(n) { if (n.connectedCallback) n.connectedCallback(); for (const c of n.childNodes) connectTree(c); }
function disconnectTree(n) { if (n.disconnectedCallback) n.disconnectedCallback(); for (const c of n.childNodes) disconnectTree(c); }
const registry = { map: new Map(), defines: 0, define(name, C) { if (this.map.has(name)) throw new Error(`already defined: ${name}`); this.defines++; this.map.set(name, C); }, get(name) { return this.map.get(name); } };
const observers = [];
class ShimResizeObserver { constructor(cb) { this.cb = cb; this.targets = []; observers.push(this); } observe(t) { this.targets.push(t); } disconnect() { this.targets = []; } }
const resize = (el, width) => { for (const o of observers) if (o.targets.includes(el)) o.cb([{ target: el, contentRect: { width } }]); };

globalThis.HTMLElement = ShimElement;
globalThis.document = new ShimDocument();
globalThis.customElements = registry;
globalThis.CustomEvent = ShimEvent;
globalThis.ResizeObserver = ShimResizeObserver;

const mod = await import("../web/kit/openrig-shell.mjs");
await import("../web/kit/openrig-shell.mjs?again");   // a second copy of the module, as a page that loads it twice would

// ---------- helpers ----------
function el(tag, attrs = {}, text) { const e = document.createElement(tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); if (text) e.append(text); return e; }
function mount(attrs = {}, { places = true } = {}) {
  const s = el("openrig-shell", { "place-name": "Northwind", "place-kind": "network", "place-label": "Northwind network · on the internet", "rail-label": "Network", ...attrs });
  s.append(el("a", { slot: "brand", href: "/" }, "Brand"), el("span", { slot: "header-actions" }, "Help"));
  if (places) s.append(el("h2", { slot: "places" }, "Your network"), el("a", { slot: "places", href: "/net", "aria-current": "page" }, "Northwind network"), el("a", { slot: "places", href: "/studio" }, "Northwind"));
  s.append(el("a", { slot: "rail", href: "/agents", "aria-current": "page" }, "Agents"), el("a", { slot: "rail", href: "/people" }, "People"));
  s.append(el("section", {}, "Main content"));
  document.body.append(s);
  const r = s.shadowRoot, q = (sel) => r.querySelector(sel);
  return { s, r, q, sw: q("[part=switcher-button]"), panel: q("[part=places]"), band: q("[part=band]"), nav: q("[part=rail]"), menu: q("[part=menu-button]") };
}
const events = (s) => { const log = []; for (const t of ["openrig-shell-place-open", "openrig-shell-place-close", "openrig-shell-rail-toggle"]) s.addEventListener(t, (e) => log.push([t.replace("openrig-shell-", ""), e.detail])); return log; };
const key = (k) => document.dispatchEvent(new ShimEvent("keydown", { key: k, bubbles: true }));

// ---------- tests ----------
test("defines openrig-shell once, even when the module is loaded twice; imports cleanly without a DOM", async () => {
  assert.equal(registry.defines, 1);
  assert.equal(registry.get("openrig-shell"), mod.OpenRigShell);
  const src = fs.readFileSync(new URL("../web/kit/openrig-shell.mjs", import.meta.url), "utf8");
  assert.match(src, /!globalThis\.customElements\.get\(TAG\)/);
  assert.match(src, /globalThis\.HTMLElement \?\? class \{\}/, "a server can import it without a DOM");
});

test("the landmarks hold the slots: header (brand, header-actions), the switcher's places, nav (rail) and main (default)", () => {
  const { s, r, q, nav } = mount();
  const header = q("header"), main = q("main");
  assert.ok(header && nav && main);
  assert.ok(header.querySelector("slot[name=brand]") && header.querySelector("slot[name=header-actions]"));
  assert.ok(nav.querySelector("slot[name=rail]"));
  assert.ok(q("[part=places]").querySelector("slot[name=places]"));
  const def = main.querySelector("slot"); assert.equal(def.getAttribute("name"), null, "main holds the default slot");
  assert.deepEqual(r.querySelector("slot[name=rail]").assignedElements().map((e) => e.textContent), ["Agents", "People"]);
  assert.deepEqual(r.querySelector("slot[name=places]").assignedElements().map((e) => e.textContent), ["Your network", "Northwind network", "Northwind"]);
  assert.deepEqual(def.assignedElements().map((e) => e.localName), ["section"]);
  assert.equal(r.querySelector("slot[name=brand]").assignedElements()[0].textContent, "Brand");
  assert.equal(nav.getAttribute("aria-label"), "Network", "rail-label names the nav");
  s.removeAttribute("rail-label"); assert.equal(nav.getAttribute("aria-label"), "Navigation", "a default when the consumer gives none");
  s.remove();
});

test("the band shows the consumer's words, and place-kind only picks its colour", () => {
  const { s, band, sw } = mount();
  assert.equal(band.hidden, false); assert.equal(band.textContent, "Northwind network · on the internet");
  assert.equal(band.dataset.kind, "network");
  assert.ok(sw.textContent.startsWith("Northwind"), "the switcher shows the place's name");
  s.setAttribute("place-kind", "studio"); s.setAttribute("place-label", "Northwind · a machine OpenRig hosts"); s.setAttribute("place-name", "Northwind");
  assert.equal(band.dataset.kind, "studio"); assert.equal(band.textContent, "Northwind · a machine OpenRig hosts");
  assert.ok(sw.textContent.startsWith("Northwind"));
  s.setAttribute("place-kind", "rig"); assert.equal(band.dataset.kind, "rig");
  s.setAttribute("place-kind", "mystery"); assert.equal(band.dataset.kind, "", "an unknown kind is neutral, never guessed");
  assert.equal(band.textContent, "Northwind · a machine OpenRig hosts", "the kind never changes the words");
  s.setAttribute("place-label", ""); assert.equal(band.hidden, true, "no words, no band");
  s.remove();
});

test("the switcher is a disclosure: click opens, Esc closes and returns focus, aria-expanded follows, events say why", () => {
  const { s, sw, panel } = mount(); const log = events(s);
  assert.equal(sw.localName, "button"); assert.equal(sw.getAttribute("type"), "button");
  assert.equal(sw.getAttribute("aria-controls"), panel.id); assert.ok(panel.id);
  assert.equal(sw.getAttribute("aria-expanded"), "false"); assert.equal(panel.hidden, true);
  sw.click();
  assert.equal(sw.getAttribute("aria-expanded"), "true"); assert.equal(panel.hidden, false); assert.ok(s.hasAttribute("places-open"));
  document.activeElement = document.body;
  key("Escape");
  assert.equal(sw.getAttribute("aria-expanded"), "false"); assert.equal(panel.hidden, true); assert.equal(s.hasAttribute("places-open"), false);
  assert.equal(document.activeElement, sw, "focus goes back to the switcher");
  sw.click(); sw.click();
  assert.deepEqual(log, [["place-open", {}], ["place-close", { reason: "escape" }], ["place-open", {}], ["place-close", { reason: "toggle" }]]);
  key("Enter"); assert.equal(log.length, 4, "other keys do nothing");
  s.remove();
});

test("an outside click closes the list; a click inside it doesn't; choosing a place does", () => {
  const { s, sw, r } = mount(); const log = events(s);
  const heading = s.querySelector("h2[slot=places]"), link = s.querySelector("a[slot=places][href='/studio']");
  sw.click(); heading.click();
  assert.equal(sw.getAttribute("aria-expanded"), "true", "a click on the list's label keeps it open");
  s.querySelector("section").click();
  assert.equal(sw.getAttribute("aria-expanded"), "false", "a click in the page closes it");
  sw.click(); document.body.click();
  assert.equal(sw.getAttribute("aria-expanded"), "false", "a click anywhere else closes it");
  sw.click(); link.click();
  assert.equal(sw.getAttribute("aria-expanded"), "false", "choosing a place closes it");
  assert.deepEqual(log.filter(([t]) => t === "place-close").map(([, d]) => d.reason), ["outside", "outside", "activate"]);
  // Tabbing out of the list closes it; tabbing between the button and its links doesn't.
  sw.click();
  r.querySelector("[part=switcher]").dispatchEvent(new ShimEvent("focusout", { bubbles: true, composed: true, relatedTarget: link }));
  assert.equal(sw.getAttribute("aria-expanded"), "true");
  r.querySelector("[part=switcher]").dispatchEvent(new ShimEvent("focusout", { bubbles: true, composed: true, relatedTarget: s.querySelector("a[slot=rail]") }));
  assert.equal(sw.getAttribute("aria-expanded"), "false");
  s.remove();
});

test("the places-open attribute and the methods drive the same disclosure", () => {
  const { s, sw } = mount();
  s.setAttribute("places-open", ""); assert.equal(sw.getAttribute("aria-expanded"), "true");
  s.closePlaces(); assert.equal(sw.getAttribute("aria-expanded"), "false");
  s.openPlaces(); assert.equal(sw.getAttribute("aria-expanded"), "true");
  s.removeAttribute("places-open"); assert.equal(sw.getAttribute("aria-expanded"), "false");
  s.remove();
});

test("with nothing in the places slot the switcher is the plain name, not a button", () => {
  const { s, sw, q } = mount({}, { places: false });
  assert.equal(sw.hidden, true);
  const plain = q(".ors-name"); assert.equal(plain.hidden, false); assert.equal(plain.textContent, "Northwind");
  s.openPlaces(); assert.equal(s.hasAttribute("places-open"), false, "nothing to open");
  s.remove();
});

test("narrow-menu (the 1.7 phone sidebar): below the breakpoint the rail folds behind a menu button, an accessible disclosure; widening unfolds it", () => {
  const { s, menu, nav } = mount({ "narrow-menu": "" }); const log = events(s);
  assert.equal(s.hasAttribute("narrow"), false); assert.equal(menu.hidden, true, "no menu button when wide");
  s.toggleRail(true); assert.equal(s.hasAttribute("rail-open"), false, "the rail can't fold open when it isn't folded");
  resize(s, 390);
  assert.equal(s.hasAttribute("narrow"), true); assert.equal(menu.hidden, false);
  assert.equal(menu.getAttribute("aria-controls"), nav.id); assert.equal(menu.getAttribute("aria-expanded"), "false");
  assert.equal(menu.getAttribute("aria-label"), "Menu");
  menu.click();
  assert.equal(s.hasAttribute("rail-open"), true); assert.equal(menu.getAttribute("aria-expanded"), "true");
  s.querySelector("a[slot=rail][href='/people']").click();
  assert.equal(s.hasAttribute("rail-open"), false, "choosing a view folds the rail again");
  menu.click(); key("Escape");
  assert.equal(menu.getAttribute("aria-expanded"), "false"); assert.equal(document.activeElement, menu, "Esc folds it and returns focus");
  menu.click(); resize(s, 1024);
  assert.equal(s.hasAttribute("narrow"), false); assert.equal(s.hasAttribute("rail-open"), false); assert.equal(menu.hidden, true);
  assert.deepEqual(log.map(([, d]) => d.open), [true, false, true, false, true, false]);
  s.setAttribute("breakpoint", "1100"); assert.equal(s.hasAttribute("narrow"), true, "the breakpoint is the consumer's to set");
  s.setAttribute("menu-label", "Views"); assert.equal(menu.getAttribute("aria-label"), "Views");
  s.remove();
});

test("disconnecting removes its document listeners", () => {
  const { s, sw } = mount();
  s.remove();
  const before = (document._listeners.click ?? []).length;
  assert.equal(before, 0); assert.equal((document._listeners.keydown ?? []).length, 0);
  sw.click(); assert.equal(sw.getAttribute("aria-expanded"), "true");
});

test("the file stays generic and self-contained: no imports, no product addresses or account words, no glyph icons, focus only on :focus-visible", () => {
  const src = fs.readFileSync(new URL("../web/kit/openrig-shell.mjs", import.meta.url), "utf8");
  const code = src.split("\n").filter((l) => !l.trimStart().startsWith("//")).join("\n");
  assert.doesNotMatch(code, /^\s*import\s/m, "no dependencies");
  assert.doesNotMatch(code, /openrig\.ai|https?:\/\/(?!www\.w3\.org\/2000\/svg)/, "no addresses baked in");
  assert.doesNotMatch(code, /billing|account|sign[ -]?in|subscription|hosted|plan\b/i, "no account, billing or hosted-only words");
  assert.doesNotMatch(code, /[←-⇿⌀-⏿■-◿☀-➿]/, "icons are inline SVG, not Unicode glyphs");
  for (const [, body] of code.matchAll(/:focus\s*\{([^}]*)\}/g)) assert.equal(body.trim(), "outline: none;", "the only visible ring is :focus-visible");
  assert.match(code, /:focus-visible \{ outline:/);
  assert.doesNotMatch(code, /inset\s+[2-9]px\s+0\s+0/, "no coloured left edges");
});

test("the places are links in a labelled nav (a disclosure), never an ARIA menu", () => {
  const { q, panel, sw } = mount({ "places-label": "Your places" });
  assert.equal(panel.localName, "nav");
  assert.equal(panel.getAttribute("aria-label"), "Your places");
  assert.equal(sw.getAttribute("aria-controls"), panel.id);
  assert.equal(q("[role=menu]"), null);
});

test("a plain click on a places or rail link fires a cancelable openrig-shell-navigate; the shell never routes", () => {
  const { s, r } = mount();
  const seen = [];
  const click = (link, mods = {}) => { const e = new CustomEvent("click", { bubbles: true, composed: true }); Object.assign(e, { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false }, mods); link.dispatchEvent(e); return e; };
  const rail = r.querySelector("slot[name=rail]").assignedElements(), places = r.querySelector("slot[name=places]").assignedElements();
  s.addEventListener("openrig-shell-navigate", (e) => { seen.push(e.detail); });
  const plain = click(rail[1]);
  assert.deepEqual(seen.at(-1), { href: "/people", from: "rail" });
  assert.equal(plain.defaultPrevented, undefined, "nobody routed it: the link navigates as usual");
  const routed = (e) => e.preventDefault();
  s.addEventListener("openrig-shell-navigate", routed);
  const handled = click(places[2]);
  assert.deepEqual(seen.at(-1), { href: "/studio", from: "places" });
  assert.equal(handled.defaultPrevented, true, "a page that routes it stops the link's default");
  const n = seen.length; click(rail[0], { metaKey: true });
  assert.equal(seen.length, n, "a modified click (a new tab) is the browser's, no intent");
  const src = fs.readFileSync(new URL("../web/kit/openrig-shell.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src.replace(/^\s*\/\/.*$/gm, ""), /\bfetch\(|XMLHttpRequest|history\.(push|replace)State|location\.(assign|href\s*=)|<iframe|createElement\("iframe"\)/, "presentation only");
});

// ---------- the one Studio shell (the one Studio shell): header switcher, tool strip, sidebar, drawer, one phone model ----------
function mountTools(n, attrs = {}) {
  const s = el("openrig-shell", { "place-name": "Northwind", "place-kind": "network", ...attrs });
  s.append(el("a", { slot: "brand", href: "/" }, "Brand"), el("button", { slot: "ask" }, "Ask"), el("span", { slot: "header-actions" }, "Help"));
  s.append(el("h2", { slot: "places" }, "Networks"), el("a", { slot: "places", href: "/net", "aria-current": "page" }, "Northwind network"));
  const tools = Array.from({ length: n }, (_, i) => el("a", { slot: "tools", href: `/s${i + 1}`, ...(i === 0 ? { "aria-current": "page" } : {}) }, `Section ${i + 1}`));
  s.append(...tools, el("a", { slot: "sidebar", href: "/wall" }, "Wall"), el("div", { slot: "drawer" }, "Drawer"), el("section", {}, "Main"));
  document.body.append(s);
  const r = s.shadowRoot, q = (sel) => r.querySelector(sel);
  return { s, r, q, tools, more: q("[part=more-button]"), strip: q("[part=tools]") };
}

test("the regions: the mark, the chooser, Help and the actions are in the header; the tool strip, the sidebar (sidebar and rail slots) and main in the frame; a drawer slot after it", () => {
  const { s, q, strip } = mountTools(5, { "tools-label": "Network sections" });
  const header = q("header");
  assert.ok(header.querySelector("[part=switcher]"), "the switcher is in the header now, at every width");
  assert.ok(header.querySelector("slot[name=brand]") && header.querySelector("slot[name=help]") && header.querySelector("slot[name=header-actions]"));
  assert.equal(header.querySelector("slot[name=ask]"), null, "no Ask slot: the header has no 'Ask your lead'");
  assert.equal(strip.localName, "nav"); assert.equal(strip.getAttribute("aria-label"), "Network sections");
  assert.ok(strip.querySelector("slot[name=tools]"));
  const nav = q("[part=rail]");
  assert.ok(nav.querySelector("slot[name=sidebar]") && nav.querySelector("slot[name=rail]"), "rail stays the sidebar's old name");
  assert.ok(q("[part=drawer]").querySelector("slot[name=drawer]"));
  assert.equal(s.hasAttribute("has-tools"), true); assert.equal(s.hasAttribute("has-sidebar"), true);
  assert.equal(mountTools(0).s.hasAttribute("has-tools"), false, "no sections: no strip");
});

test("narrow: the bar holds up to five sections as they are; more than five, four and a More button for the rest, marked data-ors-more", () => {
  const five = mountTools(5);
  resize(five.s, 390);
  assert.equal(five.more.hidden, true, "five fit: no More hiding one section");
  assert.ok(five.tools.every((t) => !t.hasAttribute("data-ors-more")));
  const seven = mountTools(7, { "more-label": "Everything else" });
  assert.equal(seven.more.hidden, true, "wide: no More, every section in the strip");
  resize(seven.s, 390);
  assert.equal(seven.more.hidden, false);
  assert.deepEqual(seven.tools.map((t) => t.hasAttribute("data-ors-more")), [false, false, false, false, true, true, true]);
  assert.match(seven.more.textContent, /Everything else/);
  resize(seven.s, 1024);
  assert.ok(seven.tools.every((t) => !t.hasAttribute("data-ors-more")), "widening clears the marks");
  assert.equal(seven.more.hidden, true);
});

test("More is a disclosure: opens and closes the sheet, Esc closes it and returns focus, choosing a section closes it; only narrow", () => {
  const { s, r, more, tools } = mountTools(7);
  const log = []; s.addEventListener("openrig-shell-more-toggle", (e) => log.push(e.detail.open));
  s.toggleMore(true); assert.equal(s.hasAttribute("more-open"), false, "never open when wide");
  resize(s, 390);
  more.click();
  assert.equal(s.hasAttribute("more-open"), true); assert.equal(more.getAttribute("aria-expanded"), "true");
  const strip = r.querySelector("[part=tools]");
  assert.ok(strip.id); assert.equal(more.getAttribute("aria-controls"), strip.id, "More names what it opens: the strip the rest show in");
  key("Escape");
  assert.equal(s.hasAttribute("more-open"), false); assert.equal(document.activeElement, more);
  more.click();
  const e = new CustomEvent("click", { bubbles: true, composed: true }); Object.assign(e, { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false });
  const seen = []; s.addEventListener("openrig-shell-navigate", (ev) => seen.push(ev.detail));
  tools[6].dispatchEvent(e);
  assert.deepEqual(seen.at(-1), { href: "/s7", from: "tools" }, "a section in the sheet reports its intent");
  assert.equal(s.hasAttribute("more-open"), false, "and the sheet closes");
  assert.deepEqual(log, [true, false, true, false]);
  resize(s, 1024); assert.equal(r.querySelector("[part=more-button]").hidden, true);
});

test("the sidebar collapses at wide widths (sidebar-collapsed / toggleSidebar); a sidebar link reports 'rail', a section 'tools'", () => {
  const { s, r, tools } = mountTools(3);
  assert.equal(s.toggleSidebar(), true); assert.equal(s.hasAttribute("sidebar-collapsed"), true);
  assert.equal(s.toggleSidebar(false), false); assert.equal(s.hasAttribute("sidebar-collapsed"), false);
  const seen = []; s.addEventListener("openrig-shell-navigate", (ev) => seen.push(ev.detail.from));
  const click = (n) => { const e = new CustomEvent("click", { bubbles: true, composed: true }); Object.assign(e, { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false }); n.dispatchEvent(e); };
  click(tools[1]); click(r.querySelector("slot[name=sidebar]").assignedElements()[0]);
  assert.deepEqual(seen, ["tools", "rail"]);
});

test("narrow: the places list hangs from the header inside the gutters, never from the switcher (it once ran off the screen at 390)", () => {
  const { r } = mount();
  const css = [...r.querySelectorAll("style")].map((x) => x.textContent).join("\n");
  assert.ok(css.includes(":host([narrow]) .ors-head { position: relative; }"));
  assert.ok(css.includes(":host([narrow]) .ors-switch { position: static; }"), "the switcher is no longer the list's containing block");
  assert.ok(css.includes(":host([narrow]) .ors-places { left: var(--_gutter); right: var(--_gutter); width: auto; max-width: none; }"));
});

// ---------- the header, the "No network" case, the phone frame ----------
test("v2 header: the O mark is the wordmark's first path in --or-mark, then the product's name; a link home that reports its intent", async () => {
  const { WORDMARK_PATHS } = await import("../web/kit/wordmark.mjs");
  assert.equal(mod.MARK_PATH, WORDMARK_PATHS[0], "one drawing: the O of the wordmark");
  const { s, r, q } = mount({ product: "Studio" });
  const home = q("[part=home]");
  assert.equal(home.localName, "a"); assert.equal(home.getAttribute("href"), "/");
  assert.ok(q("slot[name=brand]").querySelector("[part=home]"), "the mark is the brand slot's fallback, so a consumer's own brand still replaces it");
  assert.equal(home.querySelector("path").getAttribute("d"), WORDMARK_PATHS[0]);
  assert.equal(home.querySelector("svg").getAttribute("viewBox"), "8 -754 596 808");
  assert.equal(home.querySelector("svg").getAttribute("aria-hidden"), "true");
  assert.equal(home.textContent, "Studio"); assert.equal(home.getAttribute("aria-label"), "OpenRig Studio");
  s.setAttribute("home-href", "/studio/"); s.setAttribute("home-label", "Studio home");
  assert.equal(home.getAttribute("href"), "/studio/"); assert.equal(home.getAttribute("aria-label"), "Studio home");
  s.removeAttribute("product"); s.removeAttribute("home-label");
  assert.equal(home.textContent, ""); assert.equal(home.getAttribute("aria-label"), "OpenRig");
  const seen = []; s.addEventListener("openrig-shell-navigate", (e) => seen.push(e.detail));
  const e = new CustomEvent("click", { bubbles: true, composed: true }); Object.assign(e, { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false });
  home.dispatchEvent(e);
  assert.deepEqual(seen, [{ href: "/studio/", from: "home" }]);
  const css = [...r.querySelectorAll("style")].map((x) => x.textContent).join("\n");
  assert.match(css, /\.ors-mark \{[^}]*fill: var\(--_mark\)/); assert.match(css, /--_mark: var\(--or-mark, #ffb84d\)/);
  // 1.26.0: narrow keeps the product's own name, without "Studio"; a product with no name of its own still folds away.
  assert.match(css, /:host\(\[narrow\]\) \.ors-product:not\(\.named\), :host\(\[narrow\]\) \.ors-product-kind, :host\(\[narrow\]\) \.ors-product-sep \{ display: none; \}/, "the phone header names which Studio, not the word Studio");
  const named = mount({ product: "Studio · General team · Hosted machine 1" });
  const prod = named.r.querySelector(".ors-product");
  assert.equal(prod.getAttribute("class"), "ors-product named");
  assert.equal(prod.textContent, "Studio · General team · Hosted machine 1");
  assert.match(css, /:host\(\[narrow\]\) \.ors-help \{ display: none; \}/, "and no Help");
  s.remove();
});

test("v2 chooser: 34px on the control ring, no fill; open, raised with the stronger ring; the list is a 320px popover", () => {
  const { s, r } = mount();
  const css = [...r.querySelectorAll("style")].map((x) => x.textContent).join("\n");
  assert.match(css, /\.ors-sw, \.ors-name \{ height: 34px;[^}]*padding: 0 10px;[^}]*gap: 8px;[^}]*border-radius: var\(--_rk\);[^}]*font-size: 15px/);
  assert.match(css, /\.ors-sw \{[^}]*background: none; box-shadow: inset 0 0 0 1px var\(--_cring\)/);
  assert.match(css, /\.ors-sw\[aria-expanded="true"\] \{ background: var\(--_raised\); box-shadow: inset 0 0 0 1px var\(--_cring-open\); \}/);
  assert.match(css, /\.ors-places \{[^}]*width: 320px;[^}]*background: var\(--_pop\);[^}]*box-shadow: 0 0 0 1px var\(--_sring\)/);
  assert.match(css, /\.ors-places ::slotted\(\[aria-current="page"\]\)[^{]*\{ background: var\(--_selected\)/);
  s.remove();
});

test("Studio's header with no network reads Studio's words, not the shell's default", async () => {
  const { WORDS } = await import("../web/shell/frame.mjs");
  const { s, q } = mount({ "no-network": "", "no-network-label": WORDS.noNetwork, "place-name": "" }, { places: false });
  assert.equal(q(".ors-name").textContent, "Not on a network yet");
  s.remove();
});

test("No network: a self-hosted machine with none says so, with a hollow dot; the words are the consumer's to change; a network's state fills the dot", () => {
  const { s, sw, q, r } = mount({ "no-network": "", "place-name": "" }, { places: false });
  const plain = q(".ors-name");
  assert.equal(sw.hidden, true); assert.equal(plain.hidden, false, "shown even with no name and nothing to open");
  assert.equal(plain.textContent, "No network");
  s.setAttribute("no-network-label", "Not on a network"); assert.equal(plain.textContent, "Not on a network");
  s.setAttribute("place-name", "Ignored while no-network is set"); assert.equal(plain.textContent, "Not on a network");
  s.append(el("a", { slot: "places", href: "/create" }, "Create a network"));
  s.shadowRoot.querySelector("slot[name=places]").dispatchEvent(new ShimEvent("slotchange"));
  assert.equal(sw.hidden, false, "with something to open (Create a network), it is still the chooser button");
  assert.ok(sw.textContent.startsWith("Not on a network"));
  s.removeAttribute("no-network"); assert.ok(sw.textContent.startsWith("Ignored while no-network is set"), "unset, the name is back");
  const css = [...r.querySelectorAll("style")].map((x) => x.textContent).join("\n");
  assert.ok(css.includes(':host([place-state="off"]), :host([place-state="none"]), :host([no-network]) { --_dot: transparent; --_dot-ring: var(--_ph); }'), "no network: a hollow ring in the placeholder colour");
  assert.ok(css.includes(':host([place-state="ok"]) { --_dot: var(--or-ok, #a6d189); }'), "a connected network: the green dot");
  assert.match(css, /\.ors-dot \{[^}]*background: var\(--_dot\); box-shadow: inset 0 0 0 1\.5px var\(--_dot-ring\)/);
  s.remove();
});

test("v2 phone: no menu button and no sidebar by default (the page drills down); toggleRail does nothing without narrow-menu", () => {
  const { s, menu, r } = mount();
  resize(s, 390);
  assert.equal(s.hasAttribute("narrow"), true);
  assert.equal(menu.hidden, true, "the phone's Agents page has no menu button");
  s.toggleRail(true); assert.equal(s.hasAttribute("rail-open"), false);
  s.setAttribute("rail-open", ""); assert.equal(s.hasAttribute("rail-open"), false, "the attribute can't open it either");
  s.setAttribute("narrow-menu", ""); assert.equal(menu.hidden, false, "opting in brings the 1.7 menu button back");
  s.toggleRail(true); assert.equal(s.hasAttribute("rail-open"), true);
  s.removeAttribute("narrow-menu"); assert.equal(menu.hidden, true); assert.equal(s.hasAttribute("rail-open"), false, "and opting out folds it");
  const css = [...r.querySelectorAll("style")].map((x) => x.textContent).join("\n");
  assert.ok(css.includes(":host([narrow]:not([narrow-menu])) .ors-side { display: none; }") || /:host\(\[narrow\]:not\(\[narrow-menu\]\)\) \.ors-side/.test(css));
  s.remove();
});

test("v2 tool strip and bottom bar: 72px with 10x6 in; the bar 64px on the page colour, the open section ink with a 2px bar above it", () => {
  const { r } = mountTools(8);
  const css = [...r.querySelectorAll("style")].map((x) => x.textContent).join("\n");
  assert.match(css, /\.ors-tools \{[^}]*gap: 4px; width: var\(--or-toolstrip, 72px\);[^}]*padding: 10px 6px;/);
  assert.match(css, /\.ors-tools ::slotted\(a\), \.ors-tools ::slotted\(button\) \{[^}]*position: relative;[^}]*padding: 8px 0 7px;[^}]*font: 400 11px\/14px/);
  assert.match(css, /:host\(\[narrow\]\) \.ors-tools \{[^}]*background: var\(--_bg\); box-shadow: inset 0 1px 0 var\(--_line\)/);
  assert.match(css, /:host\(\[narrow\]\) \.ors-tools ::slotted\(\*\) \{[^}]*min-height: 64px;[^}]*color: var\(--_muted\)/);
  assert.match(css, /:host\(\[narrow\]\) \.ors-tools ::slotted\(\[aria-current="page"\]\)[^{]*\{[^}]*linear-gradient\(var\(--_signal\), var\(--_signal\)\) no-repeat top center \/ 40% 2px/);
  const comps = fs.readFileSync(new URL("../web/kit/components.css", import.meta.url), "utf8");
  assert.ok(comps.includes('openrig-shell > [slot="tools"] > .or-badge { position: absolute; top: 2px; right: 9px; }'), "the kit places a section's count badge");
  assert.match(comps, /\.or-badge \{[^}]*min-width: 16px; height: 16px;[^}]*border-radius: var\(--or-radius-badge, 4px\); background: var\(--or-wait\); color: var\(--or-on-signal\); font: 700 var\(--or-tag-size, 11px\)\/16px/);
});

test("1.15.0: a sidebar-foot slot pinned to the sidebar's bottom with a line above; drawn only when slotted; its links report 'rail'", () => {
  const plain = mountTools(2);
  assert.equal(plain.q("[part=side-foot]").hidden, true, "nothing slotted: not drawn");
  const s = el("openrig-shell", { "place-name": "Northwind", "place-kind": "network" });
  const add = el("a", { slot: "sidebar-foot", href: "/add" }, "Add a location");
  s.append(el("a", { slot: "sidebar", href: "/wall" }, "Wall"), add, el("section", {}, "Main"));
  document.body.append(s);
  const foot = s.shadowRoot.querySelector("[part=side-foot]");
  assert.equal(foot.hidden, false);
  assert.ok(foot.querySelector("slot[name=sidebar-foot]"));
  const side = s.shadowRoot.querySelector("[part=side]");
  assert.ok(foot.parentNode === side, "inside the sidebar");
  assert.ok(side.children.at(-1) === foot && side.children.at(-2) === s.shadowRoot.querySelector("[part=rail]"), "last, after the list");
  const seen = []; s.addEventListener("openrig-shell-navigate", (ev) => seen.push(ev.detail));
  const e = new CustomEvent("click", { bubbles: true, composed: true }); Object.assign(e, { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false });
  add.dispatchEvent(e);
  assert.deepEqual(seen.map((d) => d.from), ["rail"]);
  const src = fs.readFileSync(new URL("../web/kit/openrig-shell.mjs", import.meta.url), "utf8");
  assert.match(src, /\.ors-side-foot \{ position: relative; z-index: 2; flex: none; margin: auto [^}]*background: var\(--_bg\); box-shadow: inset 0 1px 0 var\(--_line\); \}/, "at the bottom, a line above, solid and above the list");
});

// 1.36.4: on a long sidebar (Work, a mission, Agents, Apps) the tree's labels and toggles (z-index 1) printed over a sticky "Get help". The list
// now scrolls inside itself and ends above the foot, so nothing scrolls under it; folded on a phone, the list scrolls with the page as before.
test("1.36.4: a long sidebar's list scrolls above its foot, never under it; folded, it's part of the page", () => {
  const src = fs.readFileSync(new URL("../web/kit/openrig-shell.mjs", import.meta.url), "utf8");
  assert.match(src, /\.ors-side > \.ors-rail \{ flex: 0 1 auto; min-height: 0; overflow-y: auto;/, "the list is the scroller, and shrinks to leave the foot room");
  assert.doesNotMatch(src, /\.ors-side-foot \{[^}]*position: sticky/, "the foot isn't sticky over the list any more");
  // Folded (a phone), the rail keeps its own height (flex: none): the open menu is capped, and a shrinking rail let a long list spill over the foot.
  assert.match(src, /:host\(\[narrow\]\) \.ors-side > \.ors-rail \{ flex: none; overflow: visible; \}/);
});

test("1.16.1: place-state='idle' (a network shown as last known) greys the chooser's name too, in the muted ink; the others keep its ink", () => {
  const src = fs.readFileSync(new URL("../web/kit/openrig-shell.mjs", import.meta.url), "utf8");
  assert.match(src, /:host\(\[place-state="idle"\]\) \.ors-label \{ color: var\(--_muted\); \}/);
  assert.doesNotMatch(src, /:host\(\[place-state="(ok|wait|bad|off|none)"\]\) \.ors-label/, "only idle greys the name");
});
test("1.36.4: a long sidebar's list scrolls above its foot, never under it; folded, it's part of the page", () => {
  const src = fs.readFileSync(new URL("../web/kit/openrig-shell.mjs", import.meta.url), "utf8");
  assert.match(src, /\.ors-side > \.ors-rail \{ flex: 0 1 auto; min-height: 0; overflow-y: auto;/, "the list is the scroller, and shrinks to leave the foot room");
  assert.doesNotMatch(src, /\.ors-side-foot \{[^}]*position: sticky/, "the foot isn't sticky over the list any more");
  // Folded (a phone), the rail keeps its own height (flex: none): the open menu is capped, and a shrinking rail let a long list spill over the foot.
  assert.match(src, /:host\(\[narrow\]\) \.ors-side > \.ors-rail \{ flex: none; overflow: visible; \}/);
});

test("a focused tool's label is placed when the strip becomes icon-only, and never in a phone's bar or with labels on", () => {
  const P = mod.OpenRigShell.prototype, set = {}, on = new Set(["narrow"]);
  const shell = { hasAttribute: (n) => on.has(n), toggleAttribute: (n, v) => { if (v) on.add(n); else on.delete(n); }, removeAttribute: (n) => on.delete(n), getAttribute: () => null,
    _syncMenu() {}, _syncRegions() {}, _placeSwitch() {}, _viewport() {}, _placeTip: P._placeTip, _focusedTip: P._focusedTip, getRootNode: () => ({ activeElement: tool }) };
  const tool = { parentElement: shell, style: { setProperty: (k, v) => { set[k] = v; } }, getBoundingClientRect: () => ({ right: 40, top: 100, height: 36 }), closest: () => tool };
  P._focusedTip.call(shell); assert.deepEqual(set, {}, "a phone's bar has no label to place");
  P._measure.call(shell, 1280); assert.deepEqual(set, { "--tip-x": "48px", "--tip-y": "118px" }, "wide again: beside its icon");
  delete set["--tip-x"]; delete set["--tip-y"]; on.add("tool-labels"); P._focusedTip.call(shell); assert.deepEqual(set, {}, "labels already on");
});

// ---------- 1.36.0: phone keyboard, the visual viewport, narrow-headless ----------
class ShimViewport { constructor() { this.height = 844; this.scale = 1; this._l = []; } addEventListener(t, fn) { if (t === "resize") this._l.push(fn); }
  removeEventListener(t, fn) { this._l = this._l.filter((f) => f !== fn); } set(h, scale = 1) { this.height = h; this.scale = scale; for (const fn of this._l) fn(); } }

test("focus moving into an app's frame closes the list, as a click outside it does", () => {
  const listeners = {}, had = { add: globalThis.addEventListener, remove: globalThis.removeEventListener };
  globalThis.addEventListener = (t, f) => { (listeners[t] ??= []).push(f); };
  globalThis.removeEventListener = (t, f) => { listeners[t] = (listeners[t] ?? []).filter((x) => x !== f); };
  try {
    const { s, sw } = mount(); const log = events(s);
    const frame = el("iframe", { title: "Writing" }); s.append(frame);
    const blur = () => (listeners.blur ?? []).forEach((f) => f(new ShimEvent("blur")));
    sw.click(); document.activeElement = document.body; blur();
    assert.equal(sw.getAttribute("aria-expanded"), "true", "a blur with focus not in a frame keeps it open");
    document.activeElement = frame; blur();
    assert.equal(sw.getAttribute("aria-expanded"), "false", "focus in the app's frame closes it");
    assert.deepEqual(log.filter(([t]) => t === "place-close").map(([, d]) => d.reason), ["outside"]);
    s.remove?.(); disconnectTree(s);
    assert.equal((listeners.blur ?? []).length, 0, "the listener goes with the shell");
  } finally { globalThis.addEventListener = had.add; globalThis.removeEventListener = had.remove; document.activeElement = document.body; }
});

test("narrow on a touch screen, a focused text field of the page hides the bottom bar though the viewport didn't shrink; leaving it brings the bar back", () => {
  const vv = new ShimViewport(); globalThis.visualViewport = vv; globalThis.innerHeight = 844;
  let coarse = true, fine = false; globalThis.matchMedia = (q) => ({ matches: (q === "(pointer: coarse)" && coarse) || (q === "(any-pointer: fine)" && fine) });
  const fire = (type, target, relatedTarget = null) => { const e = new ShimEvent(type, { bubbles: true }); e.relatedTarget = relatedTarget; e._path = [target, document]; for (const fn of document._listeners?.[type] ?? []) fn(e); return e; };
  try {
    const { s } = mount();
    const box = el("textarea", {}), check = el("input", { type: "checkbox" }), text = el("input", { type: "text" }), send = el("button", { type: "button" }, "Send");
    s.append(box, check, text, send);
    resize(s, 390);
    const focus = (n) => { const was = document.activeElement; if (was && was !== document.body) fire("focusout", was, n); document.activeElement = n; fire("focusin", n); };
    focus(box); assert.equal(s.hasAttribute("keyboard"), true, "the conversation's box: the keyboard is up");
    focus(send); assert.equal(s.hasAttribute("keyboard"), false, "Send: no keyboard");
    focus(text); assert.equal(s.hasAttribute("keyboard"), true, "a text input too");
    focus(check); assert.equal(s.hasAttribute("keyboard"), false, "a checkbox brings none up");
    focus(box); fire("focusout", box, null); document.activeElement = document.body; assert.equal(s.hasAttribute("keyboard"), false, "focus left the page's fields");
    coarse = false; focus(box); assert.equal(s.hasAttribute("keyboard"), false, "a mouse: a narrow desktop window keeps its bar");
    coarse = true; fine = true; focus(text); focus(box); assert.equal(s.hasAttribute("keyboard"), false, "a touch screen with a trackpad or mouse too (an iPad with its keyboard): no on-screen keyboard");
    fine = false;
    coarse = true; focus(box); resize(s, 1024); focus(text); assert.equal(s.hasAttribute("keyboard"), false, "wide: never");
    s.remove();
  } finally { delete globalThis.visualViewport; delete globalThis.innerHeight; delete globalThis.matchMedia; document.activeElement = document.body; }
});

test("narrow, an on-screen keyboard (the visual viewport well short of the window) hides the bottom bar; it comes back when the keyboard goes", () => {
  const vv = new ShimViewport(); globalThis.visualViewport = vv; globalThis.innerHeight = 844;
  try {
    const { s, r } = mount();
    resize(s, 390);
    assert.equal(s.style.getPropertyValue("--ors-vvh"), "844px", "the visual viewport's height, for the page to size a frame from");
    assert.equal(s.hasAttribute("keyboard"), false);
    vv.set(520); assert.equal(s.hasAttribute("keyboard"), true, "a keyboard took ~320px"); assert.equal(s.style.getPropertyValue("--ors-vvh"), "520px");
    vv.set(760); assert.equal(s.hasAttribute("keyboard"), false, "a browser toolbar's ~80px is no keyboard");
    vv.set(422, 2); assert.equal(s.hasAttribute("keyboard"), false, "zoomed in, the viewport is short too: not a keyboard");
    vv.set(520); resize(s, 1024); assert.equal(s.hasAttribute("keyboard"), false, "wide: never");
    const css = [...r.querySelectorAll("style")].map((x) => x.textContent).join("\n");
    assert.match(css, /:host\(\[narrow\]\[keyboard\]\) \.ors-tools \{ display: none; \}/);
    s.remove(); vv.set(300); assert.equal(vv._l.length, 0, "a removed shell stops listening");
  } finally { delete globalThis.visualViewport; delete globalThis.innerHeight; }
});


test("narrow-headless: narrow, no header; the menu opens the folded sidebar with the network chooser at its top; wide, it's back in the header", () => {
  const { s, r, q, sw } = mount({ "narrow-headless": "" });
  const chooser = q("[part=switcher]"), header = q("[part=header]"), side = q("[part=side]");
  assert.equal(chooser.parentNode, header, "wide: the chooser is in the header as always");
  resize(s, 390);
  assert.equal(chooser.parentNode, side, "narrow: it moves to the top of the sidebar"); assert.equal(side.childNodes[0], chooser);
  s.toggleRail(true); assert.equal(s.hasAttribute("rail-open"), true, "the consumer's own button opens the sidebar without narrow-menu");
  sw.click(); assert.equal(s.hasAttribute("places-open"), true, "and the chooser works from there");
  s.toggleRail(false); assert.equal(s.hasAttribute("places-open"), false, "folding the sidebar folds its list too");
  s.removeAttribute("narrow-headless"); assert.equal(chooser.parentNode, header, "turned off: back in the header");
  s.setAttribute("narrow-headless", ""); assert.equal(chooser.parentNode, side);
  resize(s, 1024); assert.equal(chooser.parentNode, header, "wide again: back in the header");
  const css = [...r.querySelectorAll("style")].map((x) => x.textContent).join("\n");
  assert.match(css, /:host\(\[narrow\]\[narrow-headless\]\) \.ors-head \{ display: none; \}/);
  s.remove();
});

test("on a phone, a tap below the open folded sidebar (the clear layer over the page) folds it; the layer is there only while it's open", () => {
  const { s, q, menu } = mount({ "narrow-menu": "" }); const log = events(s);
  const scrim = q(".ors-scrim");
  assert.ok(scrim, "the layer exists"); assert.equal(scrim.getAttribute("aria-hidden"), "true", "never read out");
  resize(s, 390); menu.click(); assert.equal(s.hasAttribute("rail-open"), true);
  scrim.click(); assert.equal(s.hasAttribute("rail-open"), false, "folded by a tap below it");
  scrim.click(); assert.equal(s.hasAttribute("rail-open"), false, "closed already: nothing");
  resize(s, 1024); scrim.click(); assert.equal(s.hasAttribute("rail-open"), false, "wide: nothing");
  assert.deepEqual(log.filter(([t]) => t === "rail-toggle").map(([, d]) => d.open), [true, false]);
  const css = String(s.shadowRoot.adoptedStyleSheets?.[0]?.cssText ?? s.shadowRoot.querySelector("style")?.textContent ?? "");
  if (css) { assert.match(css, /\.ors-scrim \{ display: none; \}/); assert.match(css, /:host\(\[narrow\]\[rail-open\]\) \.ors-scrim \{ display: block; position: absolute; inset: 0;/); }
  s.remove();
});


test("on a phone, a tap on a page row above the clear layer folds the open sidebar, except on a control (the row's ☰ and ⋯ do their own thing)", () => {
  const { s } = mount({ "narrow-headless": "" }); const log = events(s);
  const title = el("span", {}, "Writing"), more = el("button", { type: "button" }, "⋯"), field = el("input", {});
  const burger = el("button", { type: "button" }, "☰"); burger.addEventListener("click", () => s.toggleRail());
  const bar = el("div", { class: "ap-head" }); bar.append(burger, title, more, field); s.append(bar);
  resize(s, 390);
  burger.click(); assert.equal(s.hasAttribute("rail-open"), true, "☰ opens it");
  more.click(); assert.equal(s.hasAttribute("rail-open"), true, "⋯ is a control: it stays open");
  field.click(); assert.equal(s.hasAttribute("rail-open"), true, "a field too");
  title.click(); assert.equal(s.hasAttribute("rail-open"), false, "the title folds it");
  title.click(); assert.equal(s.hasAttribute("rail-open"), false, "closed already: nothing");
  burger.click(); burger.click(); assert.equal(s.hasAttribute("rail-open"), false, "☰ again closes it once, never twice over");
  resize(s, 1024); s.toggleRail(true); title.click(); assert.equal(s.hasAttribute("rail-open"), false, "wide: no folded sidebar to fold");
  assert.deepEqual(log.filter(([t]) => t === "rail-toggle").map(([, d]) => d.open), [true, false, true, false]);
  s.remove();
});

test("Studio's header with no network reads Studio's words, not the shell's default", async () => {
  const { WORDS } = await import("../web/shell/frame.mjs");
  const { s, q } = mount({ "no-network": "", "no-network-label": WORDS.noNetwork, "place-name": "" }, { places: false });
  assert.equal(q(".ors-name").textContent, "Not on a network yet");
  s.remove();
});

// narrow-headless (1.36.0): the header isn't drawn, so its menu button can't take focus back. The consumer's own button (an open app's ☰)
// opened the folded sidebar, so Escape folds it and gives focus back to that button; with the header drawn (narrow-menu), its menu as before.
test("narrow-headless: Escape folds the sidebar and returns focus to the button that opened it, not the hidden header's menu", () => {
  const { s, sw } = mount({ "narrow-headless": "" });
  resize(s, 390);
  const opener = el("button", { type: "button" }, "Menu"); s.append(opener);
  opener.focus(); s.toggleRail();
  assert.equal(s.hasAttribute("rail-open"), true);
  sw.focus(); key("Escape");
  assert.equal(s.hasAttribute("rail-open"), false, "Escape folds it");
  // A boolean, never the two elements: a failing assert.equal on these DOM stand-ins builds a diff of huge circular objects.
  assert.equal(document.activeElement === opener, true, "focus goes back to the button that opened it");
  s.remove();
});
