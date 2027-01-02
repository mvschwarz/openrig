// Kit 1.8.0: the small helpers behind the Studio v2 components (web/kit/sparkline.mjs, tabs.mjs, tree.mjs, copy.mjs), in Node with tiny
// fakes. Their look is components.css's (kit-manifest.test.mjs); their wiring in a page is the reference page's.
import test from "node:test";
import assert from "node:assert/strict";

const kit = (f) => new URL(`../web/kit/${f}`, import.meta.url);

// A minimal element: attributes, hidden, listeners, closest() up its parents, contains(), focus().
class El {
  constructor(attrs = {}, parent = null) { this.attrs = new Map(Object.entries(attrs)); this.parent = parent; this.hidden = false; this.listeners = {}; this.kids = []; parent?.kids.push(this); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  removeAttribute(k) { this.attrs.delete(k); }
  get id() { return this.getAttribute("id") ?? ""; }
  matches(sel) { return sel.split(",").some((s) => { s = s.trim(); if (s.startsWith(".")) return (this.getAttribute("class") ?? "").split(" ").includes(s.slice(1)); const m = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(s); return !!m && this.attrs.has(m[1]) && (m[2] === undefined || this.getAttribute(m[1]) === m[2]); }); }
  closest(sel) { for (let n = this; n; n = n.parent) if (n.matches(sel)) return n; return null; }
  contains(n) { for (; n; n = n.parent) if (n === this) return true; return false; }
  querySelectorAll(sel) { const out = []; const walk = (n) => { for (const k of n.kids) { if (k.matches(sel)) out.push(k); walk(k); } }; walk(this); return out; }
  addEventListener(t, fn) { (this.listeners[t] ??= []).push(fn); }
  removeEventListener(t, fn) { this.listeners[t] = (this.listeners[t] ?? []).filter((f) => f !== fn); }
  dispatchEvent(e) { for (let n = this; n; n = n.parent) for (const fn of n.listeners[e.type] ?? []) fn(e); return true; }
  focus() { El.focused = this; }
  get textContent() { return this.text ?? ""; }
}
const docOf = (...els) => ({ getElementById: (id) => els.find((e) => e.id === id) ?? null });
const event = (type, target, extra = {}) => ({ type, target, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra });
globalThis.CustomEvent ??= class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; this.bubbles = !!init.bubbles; } };

test("sparkline: points across the box, the scale is the data's own or the one given, one reading is a level line, non-numbers are skipped", async () => {
  const { sparkline, sparkPoints } = await import(kit("sparkline.mjs"));
  assert.equal(sparkPoints([0, 10, 5], { width: 100, height: 20, pad: 0 }), "0,20 50,0 100,10");
  assert.equal(sparkPoints([50], { width: 100, height: 20 }), "0,10 100,10", "one reading: a level line, mid-height");
  assert.equal(sparkPoints([3, 3, 3], { width: 10, height: 20 }), "0,10 5,10 10,10", "a flat series sits in the middle");
  assert.equal(sparkPoints([0, 50, 100], { width: 100, height: 34, min: 0, max: 100, pad: 2 }), "0,32 50,17 100,2", "a fixed scale (a percentage)");
  assert.equal(sparkPoints([150, -5], { width: 10, height: 10, min: 0, max: 100, pad: 0 }), "0,0 10,10", "values outside the scale are clamped");
  assert.equal(sparkPoints([1, null, "x", 3], { width: 30, height: 10, pad: 0 }), "0,10 30,0", "gaps are skipped; x keeps each reading's place");
  assert.equal(sparkPoints([]), ""); assert.equal(sparkPoints(undefined), "");
  const svg = sparkline([1, 2, 3, 2]);
  assert.match(svg, /^<svg class="or-spark" viewBox="0 0 200 34" preserveAspectRatio="none" aria-hidden="true" focusable="false"><polyline points="0,32 66\.7,17 133\.3,2 200,17" fill="none" stroke="currentColor" stroke-width="1\.5"[^>]*vector-effect="non-scaling-stroke"\/><\/svg>$/);
  assert.match(sparkline([1, 2], { label: 'CPU "last" 10 min' }), /role="img" aria-label="CPU &quot;last&quot; 10 min"/, "a label makes it an image, escaped");
  assert.doesNotMatch(sparkline([]), /polyline/, "nothing to draw: an empty box, never NaN");
  assert.doesNotMatch(sparkline([1, 2, 3]), /NaN|Infinity/);
});

test("tabs: Left and Right wrap, Home and End go to the ends; selecting sets aria-selected, the roving tabindex and the panels", async () => {
  const { tabMove, selectTab, installTabs } = await import(kit("tabs.mjs"));
  assert.equal(tabMove("ArrowRight", 4, 5), 0); assert.equal(tabMove("ArrowLeft", 0, 5), 4);
  assert.equal(tabMove("Home", 3, 5), 0); assert.equal(tabMove("End", 0, 5), 4);
  assert.equal(tabMove("ArrowDown", 1, 5), null, "a horizontal tablist: up and down aren't moves"); assert.equal(tabMove("ArrowRight", 0, 0), null);
  const list = new El({ role: "tablist" });
  const tabs = ["a", "b", "c"].map((k, i) => new El({ role: "tab", id: `t-${k}`, "aria-controls": `p-${k}`, "aria-selected": String(i === 1) }, list));
  const panels = ["a", "b", "c"].map((k) => new El({ id: `p-${k}` }));
  const doc = docOf(...panels);
  selectTab(tabs, 2, doc);
  assert.deepEqual(tabs.map((t) => [t.getAttribute("aria-selected"), t.getAttribute("tabindex")]), [["false", "-1"], ["false", "-1"], ["true", "0"]]);
  assert.deepEqual(panels.map((p) => p.hidden), [true, true, false]);
  // Installed: it starts on the tab marked selected; a key moves and selects, a click selects; each says which.
  tabs[2].setAttribute("aria-selected", "false"); tabs[1].setAttribute("aria-selected", "true");
  const seen = []; list.addEventListener("or-tabs-change", (e) => seen.push(e.detail));
  const off = installTabs(list, doc);
  assert.deepEqual(panels.map((p) => p.hidden), [true, false, true], "the selected tab's panel shows at once");
  const key = event("keydown", tabs[1], { key: "ArrowRight" }); list.dispatchEvent(key);
  assert.equal(key.defaultPrevented, true); assert.equal(El.focused, tabs[2]); assert.equal(tabs[2].getAttribute("aria-selected"), "true");
  list.dispatchEvent(event("click", tabs[0]));
  assert.equal(tabs[0].getAttribute("aria-selected"), "true"); assert.deepEqual(panels.map((p) => p.hidden), [false, true, true]);
  assert.deepEqual(seen, [{ index: 2, id: "t-c" }, { index: 0, id: "t-a" }]);
  const other = event("keydown", tabs[0], { key: "x" }); list.dispatchEvent(other); assert.equal(other.defaultPrevented, false, "other keys are the page's");
  off(); list.dispatchEvent(event("click", tabs[1])); assert.equal(tabs[1].getAttribute("aria-selected"), "false", "unwired");
});

test("tree: a toggle opens and closes the group it controls and says so; the row's link isn't the toggle", async () => {
  const { setExpanded, isExpanded, installTree } = await import(kit("tree.mjs"));
  const root = new El({ class: "or-tree" });
  const row = new El({ class: "or-tree-row" }, root);
  const toggle = new El({ class: "or-tree-toggle", "aria-expanded": "true", "aria-controls": "g1" }, row);
  const link = new El({ class: "or-tree-item", href: "/rig" }, row);
  const group = new El({ id: "g1", class: "or-tree-group" });
  const doc = docOf(group);
  assert.equal(setExpanded(toggle, false, doc), false); assert.equal(group.hidden, true); assert.equal(isExpanded(toggle), false);
  const seen = []; root.addEventListener("or-tree-toggle", (e) => seen.push(e.detail));
  const off = installTree(root, doc);
  root.dispatchEvent(event("click", toggle));
  assert.equal(isExpanded(toggle), true); assert.equal(group.hidden, false);
  const onLink = event("click", link); root.dispatchEvent(onLink);
  assert.equal(onLink.defaultPrevented, false, "the row's own link still navigates"); assert.equal(isExpanded(toggle), true);
  root.dispatchEvent(event("click", toggle));
  assert.deepEqual(seen, [{ id: "g1", open: true }, { id: "g1", open: false }]);
  off(); root.dispatchEvent(event("click", toggle)); assert.equal(isExpanded(toggle), false, "unwired");
});

test("copy: a click copies data-copy (else the words), marks it copied for a moment and says so; a refusal is said too", async () => {
  const { copyText, installCopy } = await import(kit("copy.mjs"));
  const ref = new El({ "data-copy": "REF-0023", class: "or-ref" }); ref.text = "REF-0023 (icon)";
  const plain = new El({ "data-copy": "" }); plain.text = "  rig network connect  ";
  assert.equal(copyText(ref), "REF-0023"); assert.equal(copyText(plain), "rig network connect"); assert.equal(copyText(null), "");
  const root = new El({}); ref.parent = root; plain.parent = root;
  const live = { textContent: "", setAttribute() {}, className: "" };
  const doc = { querySelector: () => live, createElement: () => live, body: { append() {} } };
  const copied = [];
  const off = installCopy(root, { doc, ms: 5, clipboard: { writeText: async (t) => { copied.push(t); } } });
  root.dispatchEvent(event("click", ref)); await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(copied, ["REF-0023"]); assert.equal(ref.getAttribute("data-copied"), ""); assert.equal(live.textContent, "Copied REF-0023");
  await new Promise((r) => setTimeout(r, 15)); assert.equal(ref.getAttribute("data-copied"), null, "the mark goes after a moment");
  off();
  const off2 = installCopy(root, { doc, clipboard: { writeText: async () => { throw new Error("denied"); } }, failed: (t) => `No copy of ${t}` });
  root.dispatchEvent(event("click", plain)); await new Promise((r) => setTimeout(r, 0));
  assert.equal(live.textContent, "No copy of rig network connect"); assert.equal(plain.getAttribute("data-copied"), null);
  off2();
  // A control can say its own words when copied (data-copy-said): a link copies its address but says "Link copied."
  const link = new El({ "data-copy": "https://studio.example/needs?ref=REF-0023", "data-copy-said": "Link copied." }); link.parent = root;
  const off3 = installCopy(root, { doc, clipboard: { writeText: async (t) => { copied.push(t); } } });
  root.dispatchEvent(event("click", link)); await new Promise((r) => setTimeout(r, 0));
  assert.equal(copied.at(-1), "https://studio.example/needs?ref=REF-0023"); assert.equal(live.textContent, "Link copied.");
  off3();
});
