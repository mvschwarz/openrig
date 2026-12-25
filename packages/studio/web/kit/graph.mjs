// OpenRig UI kit: the agents graph, 1.9.0 (.or-graph in components.css). ONE graph for every product:
// the network page and Studio draw the same markup (locations as groups, agents inside, the people around a network) and this module adds
// what CSS can't: the lines between locations ("work together across locations", dashed) and the zoom. The lines inside a location (a lead
// to its rigs and pods) are CSS. Dependency-free; the pure parts (linkPath, fitScale, zoomLabel) run anywhere, the rest needs a DOM.
//
// Markup (the reference page has a whole sample):
//   <div class="or-graph" data-graph-links='[["a:lead","a:ada-chatgpt"]]'>        the canvas; the links are pairs of node ids
//     <div class="or-graph-stage">                                               what the zoom scales
//       ... .or-graph-loc panels, .or-graph-agent chips, each line's ends carry data-graph-node="<id>" ...
//       <svg class="or-graph-links" aria-hidden="true"></svg>                     drawn here
//     </div>
//     <div class="or-graph-zoom"><button data-graph-zoom="in">…</button><button data-graph-zoom="out">…</button>
//       <button data-graph-zoom="fit">Fit</button><output data-graph-zoom-label>100%</output></div>
//   </div>
// installGraph(root) draws the links, redraws them when the canvas resizes, and wires the zoom buttons. A link whose end isn't on the page
// (a filtered or collapsed agent) is left out, never drawn to nowhere. Without the script the graph is still whole: boxes, names and
// states, only the dashed links and the zoom are missing.

export const ZOOM = Object.freeze({ min: 0.4, max: 1.6, step: 0.1 });

/** A rect as { x, y, w, h }. */
const mid = (r) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });

/**
 * The path of one link: from the side of a facing b to the side of b facing a, a horizontal S-curve (dashed links run from a location's
 * lead out to an agent in the side column). Two boxes one above the other (overlapping in x) join top to bottom instead.
 * @param {{x:number,y:number,w:number,h:number}} a @param {{x:number,y:number,w:number,h:number}} b @returns {string} an SVG path's d
 */
export function linkPath(a, b) {
  const ma = mid(a), mb = mid(b), r = (n) => Math.round(n * 10) / 10;
  const apart = a.x + a.w <= b.x || b.x + b.w <= a.x;
  if (apart) {
    const right = mb.x > ma.x;
    const x1 = right ? a.x + a.w : a.x, x2 = right ? b.x : b.x + b.w, dx = Math.max(24, Math.abs(x2 - x1) / 2) * (right ? 1 : -1);
    return `M${r(x1)} ${r(ma.y)} C${r(x1 + dx)} ${r(ma.y)} ${r(x2 - dx)} ${r(mb.y)} ${r(x2)} ${r(mb.y)}`;
  }
  const down = mb.y > ma.y;
  const y1 = down ? a.y + a.h : a.y, y2 = down ? b.y : b.y + b.h, dy = Math.max(16, Math.abs(y2 - y1) / 2) * (down ? 1 : -1);
  return `M${r(ma.x)} ${r(y1)} C${r(ma.x)} ${r(y1 + dy)} ${r(mb.x)} ${r(y2 - dy)} ${r(mb.x)} ${r(y2)}`;
}

/** The scale that fits content of (w, h) into a view of (w, h), never above 1 (Fit only shrinks), within ZOOM's range. */
export function fitScale(view, content) {
  if (!(content.w > 0 && content.h > 0 && view.w > 0 && view.h > 0)) return 1;
  return clampZoom(Math.min(1, view.w / content.w, view.h / content.h));
}

export const clampZoom = (z) => { const n = z === null || z === "" ? NaN : Number(z); return Math.min(ZOOM.max, Math.max(ZOOM.min, Math.round((Number.isFinite(n) ? n : 1) * 100) / 100)); };

/** "100%": the zoom's own words. */
export const zoomLabel = (z) => `${Math.round(clampZoom(z) * 100)}%`;

/** The link pairs a graph declares (data-graph-links, JSON [[from, to], ...]); anything else is no links. */
export function linksOf(root) {
  try {
    const v = JSON.parse(root?.getAttribute?.("data-graph-links") || "[]");
    return Array.isArray(v) ? v.filter((p) => Array.isArray(p) && p.length === 2 && p.every((x) => typeof x === "string" && x)) : [];
  } catch { return []; }
}

/**
 * Draw the links into the stage's SVG, in the stage's own (unscaled) coordinates.
 * @param {HTMLElement} root the .or-graph
 */
export function drawLinks(root) {
  const stage = root.querySelector(".or-graph-stage"), svg = stage?.querySelector(".or-graph-links");
  if (!stage || !svg) return 0;
  const z = Number(root.dataset.graphZoom) || 1, base = stage.getBoundingClientRect();
  const box = (el) => { const b = el.getBoundingClientRect(); return { x: (b.left - base.left) / z, y: (b.top - base.top) / z, w: b.width / z, h: b.height / z }; };
  const at = new Map([...stage.querySelectorAll("[data-graph-node]")].map((el) => [el.getAttribute("data-graph-node"), el]));
  const paths = [];
  for (const [from, to] of linksOf(root)) {
    const a = at.get(from), b = at.get(to);
    if (!a || !b || !a.getClientRects().length || !b.getClientRects().length) continue;   // an end that isn't drawn: no line to nowhere
    paths.push(`<path class="or-graph-link" d="${linkPath(box(a), box(b))}" data-from="${esc(from)}" data-to="${esc(to)}"/>`);
  }
  svg.setAttribute("width", String(stage.scrollWidth)); svg.setAttribute("height", String(stage.scrollHeight));
  svg.innerHTML = paths.join("");
  return paths.length;
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

/** Set the zoom: the stage scales, the label says it, the links are redrawn. Returns the zoom applied. */
export function setZoom(root, z) {
  const v = clampZoom(z), stage = root.querySelector(".or-graph-stage");
  root.dataset.graphZoom = String(v);
  if (stage) stage.style.transform = v === 1 ? "" : `scale(${v})`;
  for (const out of root.querySelectorAll("[data-graph-zoom-label]")) out.textContent = zoomLabel(v);
  root.dispatchEvent(new CustomEvent("or-graph-zoom", { bubbles: true, detail: { zoom: v } }));
  return v;
}

/**
 * Wire a graph: draw its links now and whenever the canvas resizes, and its zoom buttons (+, −, Fit). Idempotent per element.
 * @param {HTMLElement} root the .or-graph @returns {() => void} undo
 */
export function installGraph(root) {
  if (!root || root.__orGraph) return root?.__orGraph ?? (() => {});
  const redraw = () => drawLinks(root);
  const onClick = (e) => {
    const b = e.target?.closest?.("[data-graph-zoom]");
    if (!b || !root.contains(b)) return;
    const z = Number(root.dataset.graphZoom) || 1, how = b.getAttribute("data-graph-zoom"), stage = root.querySelector(".or-graph-stage");
    const next = how === "in" ? z + ZOOM.step : how === "out" ? z - ZOOM.step
      : how === "fit" && stage ? fitScale({ w: root.clientWidth, h: root.clientHeight }, { w: stage.scrollWidth, h: stage.scrollHeight }) : 1;
    setZoom(root, next); redraw();
  };
  root.addEventListener("click", onClick);
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(redraw) : null;
  ro?.observe(root);
  redraw();
  const undo = () => { root.removeEventListener("click", onClick); ro?.disconnect(); delete root.__orGraph; };
  root.__orGraph = undo;
  return undo;
}
