// Kit 1.9.0: the agents graph's script (web/kit/graph.mjs): the link paths between two boxes, Fit's scale, the zoom's words and range, the
// declared links, and drawLinks/setZoom on tiny fakes (an end that isn't drawn gets no line). Its look is components.css's (.or-graph).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const kit = (f) => new URL(`../web/kit/${f}`, import.meta.url);
const { linkPath, fitScale, clampZoom, zoomLabel, linksOf, drawLinks, setZoom, ZOOM } = await import(kit("graph.mjs"));

test("linkPath: side by side, an S-curve from the facing sides; one above the other, top to bottom; whole tenths", () => {
  const lead = { x: 100, y: 40, w: 160, h: 24 }, chat = { x: 600, y: 20, w: 200, h: 24 };
  assert.equal(linkPath(lead, chat), "M260 52 C430 52 430 32 600 32");
  assert.equal(linkPath(chat, lead), "M600 32 C430 32 430 52 260 52", "the other way: from chat's left side");
  const top = { x: 100, y: 0, w: 100, h: 20 }, below = { x: 120, y: 200, w: 100, h: 20 };
  assert.equal(linkPath(top, below), "M150 20 C150 110 170 110 170 200");
  assert.match(linkPath({ x: 0.33, y: 0.33, w: 10, h: 10 }, { x: 50, y: 0, w: 10, h: 10 }), /^M10\.3 5\.3 /);
  const near = linkPath({ x: 0, y: 0, w: 10, h: 10 }, { x: 12, y: 0, w: 10, h: 10 });
  assert.equal(near, "M10 5 C34 5 -12 5 12 5", "a short gap still curves by at least 24");
});

test("fitScale only shrinks (never above 1) and stays in the zoom's range; zoom words", () => {
  assert.equal(fitScale({ w: 800, h: 600 }, { w: 1600, h: 600 }), 0.5);
  assert.equal(fitScale({ w: 800, h: 600 }, { w: 400, h: 300 }), 1);
  assert.equal(fitScale({ w: 100, h: 100 }, { w: 5000, h: 100 }), ZOOM.min);
  assert.equal(fitScale({ w: 0, h: 0 }, { w: 10, h: 10 }), 1);
  assert.deepEqual([clampZoom(9), clampZoom(0), clampZoom("x"), clampZoom(1.234)], [ZOOM.max, ZOOM.min, 1, 1.23]);
  assert.equal(zoomLabel(0.8), "80%");
});

test("linksOf reads the canvas's pairs and nothing else", () => {
  const root = (v) => ({ getAttribute: () => v });
  assert.deepEqual(linksOf(root('[["a:x","a:y"],["a:z"],[1,2],"nope",["a:p","a:q"]]')), [["a:x", "a:y"], ["a:p", "a:q"]]);
  assert.deepEqual(linksOf(root("{not json")), []);
  assert.deepEqual(linksOf(root(null)), []);
});

// A fake graph: nodes with boxes (in screen px) under a stage at (10, 20); hidden = not drawn.
function fakeGraph(links, nodes, zoom = 1) {
  const el = (id, b, hidden = false) => ({ getAttribute: () => id, getBoundingClientRect: () => b, getClientRects: () => (hidden ? [] : [b]) });
  const svg = { attrs: {}, innerHTML: "", setAttribute(k, v) { this.attrs[k] = v; } };
  const stage = { scrollWidth: 900, scrollHeight: 500, style: {}, getBoundingClientRect: () => ({ left: 10, top: 20 }),
    querySelector: (s) => (s === ".or-graph-links" ? svg : null),
    querySelectorAll: (s) => (s === "[data-graph-node]" ? nodes.map((n) => el(n.id, n.box, n.hidden)) : []) };
  const labels = [{ textContent: "" }], events = [];
  const root = { dataset: { graphZoom: String(zoom) }, getAttribute: () => JSON.stringify(links),
    querySelector: (s) => (s === ".or-graph-stage" ? stage : null), querySelectorAll: (s) => (s === "[data-graph-zoom-label]" ? labels : []),
    dispatchEvent: (e) => events.push(e) };
  return { root, svg, stage, labels, events };
}
globalThis.CustomEvent ??= class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } };

test("drawLinks: a dashed path per declared link, in the stage's own coordinates (zoom undone); an end that isn't drawn gets no line", () => {
  const g = fakeGraph([["a:lead", "a:chat"], ["a:lead", "a:hidden"], ["a:lead", "a:gone"]], [
    { id: "a:lead", box: { left: 110, top: 60, width: 160, height: 24 } },
    { id: "a:chat", box: { left: 610, top: 40, width: 200, height: 24 } },
    { id: "a:hidden", box: { left: 0, top: 0, width: 0, height: 0 }, hidden: true }]);
  assert.equal(drawLinks(g.root), 1);
  assert.equal(g.svg.innerHTML, '<path class="or-graph-link" d="M260 52 C430 52 430 32 600 32" data-from="a:lead" data-to="a:chat"/>');
  assert.deepEqual(g.svg.attrs, { width: "900", height: "500" });
  const z = fakeGraph([["a:lead", "a:chat"]], [{ id: "a:lead", box: { left: 60, top: 40, width: 80, height: 12 } }, { id: "a:chat", box: { left: 310, top: 30, width: 100, height: 12 } }], 0.5);
  drawLinks(z.root);
  assert.match(z.svg.innerHTML, /d="M260 52 C430 52 430 32 600 32"/, "at 50% the same stage coordinates");
});

test("setZoom: the stage scales, the label says it, an event tells the page; the range holds", () => {
  const g = fakeGraph([], []);
  assert.equal(setZoom(g.root, 0.8), 0.8);
  assert.deepEqual([g.stage.style.transform, g.labels[0].textContent, g.root.dataset.graphZoom, g.events[0].type, g.events[0].detail.zoom], ["scale(0.8)", "80%", "0.8", "or-graph-zoom", 0.8]);
  assert.equal(setZoom(g.root, 1), 1); assert.equal(g.stage.style.transform, "", "100%: no transform");
  assert.equal(setZoom(g.root, 99), ZOOM.max);
});

test("the CSS draws every part the board has, and the lines sit under the boxes", () => {
  const css = fs.readFileSync(kit("components.css"), "utf8");
  for (const c of [".or-graph ", ".or-graph-stage", ".or-graph-loc ", ".or-graph-lead", ".or-graph-rigs", ".or-graph-rig.selected", ".or-graph-tag", ".or-graph-pod ",
    ".or-graph-agent ", ".or-graph-agent.needs", ".or-graph-more", ".or-graph-collapsed", ".or-graph-people", ".or-graph-link ", ".or-graph-legend", ".or-graph-zoom", ".or-metric.unreported"])
    assert.ok(css.includes(c), c);
  assert.match(css, /\.or-graph-link \{ fill: none; stroke: var\(--or-signal\); stroke-width: 1\.25; stroke-dasharray: 4 4; \}/);
  assert.match(css, /\.or-graph-links \{ position: absolute; inset: 0; z-index: 1;/);
  assert.match(css, /:is\(\.or-graph-agent, \.or-graph-rig, \.or-graph-person, \.or-graph-loc-head[^)]*\) \{ position: relative; z-index: 2; \}/, "boxes over the lines");
  assert.match(css, /\.or-graph-loc \{[^}]*background: none;/, "a location is open ground: a link may cross it");
});
