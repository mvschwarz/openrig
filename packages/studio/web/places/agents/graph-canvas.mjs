// @ts-check
// Agents' Graph as a network diagram: the layout, the rigs and how their agents connect, which agent is the lead, and a canvas to zoom
// and drag around. Each machine is a region on one canvas; each rig is a small diagram inside it: its lead at the top, its pods as columns
// under it, each pod's agents down a spine, the lines drawn from the lead to each pod and from a pod to its agents. Agents elsewhere on
// the network (no rig here) sit in their own region, without lines. No line is made up: the only lines are a rig's own shape (its lead,
// its pods, their members), never which agents talk to each other.
//
// layoutGraph() is pure (numbers in, boxes and paths out) so a test runs it; installCanvas() adds what needs a DOM: drag to move,
// ⌘/Ctrl + scroll (or a pinch) and the buttons to zoom, Fit, and a click that follows a node's link only when the pointer didn't move.

/** The sizes the diagram is laid out on (canvas px at 100%). */
export const G = Object.freeze({ nodeW: 176, nodeH: 30, rowGap: 8, colGap: 20, pad: 16, rigHead: 34, leadGap: 34, podHead: 22, podGap: 10,
  rigGap: 32, regionPad: 24, regionHead: 44, regionGap: 48, maxRow: 1680, cap: 10 });

/**
 * Which agent leads a rig: the member named "lead" in its pod (Core's logical id pod.lead, the seat "<pod>-lead"), else this Studio's own
 * lead when it's in the rig, else none. @param {any[]} rows a rig's agents @param {string | null} [lead] ctx.lead
 */
export function leadOf(rows, lead = null) {
  const member = (/** @type {any} */ r) => { const n = String(r.name ?? ""), p = String(r.pod ?? ""); return p && n.startsWith(`${p}-`) ? n.slice(p.length + 1) : n; };
  return rows.find((r) => member(r) === "lead") ?? (lead ? rows.find((r) => r.id === lead) : null) ?? null;
}

/**
 * The diagram's layout. regions: [{ key, title, sub, x, y, w, h, rigs: [{ key, name, href?, x, y, w, h, lead?: node, pods: [{ name, x, y, w,
 * nodes: [node], more: n }] }], loose: [node] }]; node: { row, x, y, w, h }; edges: SVG path strings. w, h: the whole canvas.
 * @param {{ key: string, title: string, sub?: string, rigs: { key: string, name: string, rows: any[] }[], loose?: any[] }[]} regions
 * @param {string | null} [lead]
 */
export function layoutGraph(regions, lead = null) {
  const out = [], edges = [];
  let y = 0, width = 0;
  for (const reg of regions) {
    const rx = 0, ry = y;
    let cx = rx + G.regionPad, cy = ry + G.regionHead, rowH = 0, regW = 0;
    const rigs = [];
    for (const rig of reg.rigs) {
      const l = leadOf(rig.rows, lead);
      const pods = new Map();
      for (const r of rig.rows) { if (r === l) continue; const p = r.pod || ""; if (!pods.has(p)) pods.set(p, []); pods.get(p).push(r); }
      const cols = [...pods.entries()].sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }));
      const nCols = Math.max(1, cols.length);
      const innerW = nCols * G.nodeW + (nCols - 1) * G.colGap;
      const w = innerW + 2 * G.pad;
      const tallest = Math.max(0, ...cols.map(([, rs]) => Math.min(rs.length, G.cap) + (rs.length > G.cap ? 1 : 0)));
      const top = G.rigHead + (l ? G.nodeH + G.leadGap : 0);
      const h = top + (cols.length ? G.podHead + tallest * (G.nodeH + G.rowGap) : 0) + G.pad - (cols.length ? G.rowGap : 0) + 4;
      if (cx > rx + G.regionPad && cx + w > rx + G.regionPad + G.maxRow) { cx = rx + G.regionPad; cy += rowH + G.rigGap; rowH = 0; }
      const x = cx, ry0 = cy;
      const leadNode = l ? { row: l, x: x + (w - G.nodeW) / 2, y: ry0 + G.rigHead, w: G.nodeW, h: G.nodeH } : null;
      const podBoxes = cols.map(([name, rs], i) => {
        const px = x + G.pad + i * (G.nodeW + G.colGap), py = ry0 + top;
        const shown = rs.slice(0, G.cap);
        const nodes = shown.map((r, j) => ({ row: r, x: px, y: py + G.podHead + j * (G.nodeH + G.rowGap), w: G.nodeW, h: G.nodeH }));
        // The pod's spine: from under its label down its agents, a short tick into each.
        if (nodes.length) {
          const sx = px + 8, last = nodes[nodes.length - 1];
          edges.push(`M${sx} ${py + G.podHead - 4}V${last.y + G.nodeH / 2}`);
          for (const n of nodes) edges.push(`M${sx} ${n.y + G.nodeH / 2}H${n.x + 16}`);
        }
        // The lead to each pod: down from the lead, across, down to the pod's label.
        if (leadNode) { const lx = leadNode.x + G.nodeW / 2, ly = leadNode.y + G.nodeH, mid = ly + G.leadGap / 2; edges.push(`M${lx} ${ly}V${mid}H${px + 8}V${py + 2}`); }
        return { name, x: px, y: py, w: G.nodeW, nodes, more: rs.length - shown.length };
      });
      rigs.push({ key: rig.key, name: rig.name, x, y: ry0, w, h, lead: leadNode, pods: podBoxes });
      cx += w + G.rigGap; rowH = Math.max(rowH, h); regW = Math.max(regW, cx - G.rigGap - rx);
    }
    // Agents with no rig here (the network's): a grid of nodes, no lines.
    const loose = [];
    const looseRows = reg.loose ?? [];
    if (looseRows.length) {
      if (rigs.length) { cy += rowH + G.rigGap; rowH = 0; }
      const perRow = Math.max(1, Math.min(looseRows.length, Math.floor((G.maxRow + G.colGap) / (G.nodeW + G.colGap))));
      looseRows.forEach((r, i) => loose.push({ row: r, x: rx + G.regionPad + (i % perRow) * (G.nodeW + G.colGap), y: cy + Math.floor(i / perRow) * (G.nodeH + G.rowGap), w: G.nodeW, h: G.nodeH }));
      const rowsN = Math.ceil(looseRows.length / perRow);
      rowH = rowsN * (G.nodeH + G.rowGap) - G.rowGap;
      regW = Math.max(regW, G.regionPad + perRow * (G.nodeW + G.colGap) - G.colGap);
    }
    const h = cy - ry + rowH + G.regionPad, w = Math.max(regW + G.regionPad, 360);
    out.push({ key: reg.key, title: reg.title, sub: reg.sub ?? "", x: rx, y: ry, w, h, rigs, loose });
    width = Math.max(width, w); y += h + G.regionGap;
  }
  return { regions: out, edges, w: width, h: Math.max(0, y - G.regionGap) };
}

/**
 * The canvas's moves: drag to move, ⌘/Ctrl + scroll (a trackpad's pinch) to zoom at the pointer, scroll to move, the buttons, + − 0 keys.
 * A node's link opens only on a click that didn't move. Returns its undo. @param {HTMLElement} root .gc-canvas
 */
export function installCanvas(root) {
  const stage = /** @type {HTMLElement | null} */ (root.querySelector(".gc-stage"));
  if (!stage || /** @type {any} */ (root).__gc) return () => {};
  /** @type {any} */ (root).__gc = true;
  // The content's size is read at each fit: a redraw (the roster landing) can grow it after this ran.
  const dims = () => { const c = /** @type {HTMLElement | null} */ (root.querySelector(".gc-content")); return { cw: Number(c?.dataset.w) || 1, ch: Number(c?.dataset.h) || 1 }; };
  const kept = /** @type {any} */ (root).__gcView;
  let x = kept?.x ?? 0, y = kept?.y ?? 0, k = kept?.k ?? 1, moved = false, touched = !!kept?.touched;
  const label = root.querySelector("[data-gc-zoom-label]");
  const apply = () => { stage.style.transform = `translate(${x}px, ${y}px) scale(${k})`; if (label) label.textContent = `${Math.round(k * 100)}%`; /** @type {any} */ (root).__gcView = { x, y, k, touched }; };
  const view = () => root.getBoundingClientRect();
  const fit = () => { const v = view(); if (v.width < 50 || v.height < 50) return; const { cw, ch } = dims();
    k = Math.max(0.2, Math.min(1, (v.width - 48) / cw, (v.height - 48) / ch)); x = (v.width - cw * k) / 2; y = Math.max(24, (v.height - ch * k) / 2); apply(); };
  // Until the person moves or zooms it, the diagram keeps fitting: when the canvas resizes and when its content changes size.
  let lastDims = "";
  // The first view reads: the width fitted (never under 55%), from the top; Fit shows the whole diagram.
  const start = () => { const v = view(); if (v.width < 50 || v.height < 50) return; const { cw } = dims();
    k = Math.max(0.55, Math.min(1, (v.width - 48) / cw)); x = cw * k <= v.width - 48 ? (v.width - cw * k) / 2 : 24; y = 24; apply(); };
  const refit = () => { if (touched) return; lastDims = `${dims().cw}x${dims().ch}`; start(); };
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => refit()) : null; ro?.observe(root);
  const content = root.querySelector(".gc-content"); const mo = typeof MutationObserver === "function" && content ? new MutationObserver(() => refit()) : null;
  mo?.observe(/** @type {Node} */ (content), { attributes: true, attributeFilter: ["data-w", "data-h"] });
  const zoomAt = (/** @type {number} */ f, /** @type {number} */ px, /** @type {number} */ py) => { touched = true; const nk = Math.max(0.2, Math.min(2.5, k * f)); x = px - (px - x) * (nk / k); y = py - (py - y) * (nk / k); k = nk; apply(); };
  if (kept) apply(); else start();
  /** @type {{ id: number, sx: number, sy: number, x0: number, y0: number } | null} */ let drag = null;
  const down = (/** @type {PointerEvent} */ e) => { if (e.button !== 0 || /** @type {Element} */ (e.target).closest?.(".gc-ctl")) return; drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, x0: x, y0: y }; moved = false; };
  const move = (/** @type {PointerEvent} */ e) => { if (!drag || e.pointerId !== drag.id) return; const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
    if (!moved && Math.hypot(dx, dy) > 4) { moved = true; root.setPointerCapture?.(e.pointerId); root.classList.add("dragging"); }
    if (moved) { touched = true; x = drag.x0 + dx; y = drag.y0 + dy; apply(); } };
  const up = () => { drag = null; root.classList.remove("dragging"); };
  const click = (/** @type {MouseEvent} */ e) => { if (moved) { e.preventDefault(); e.stopPropagation(); moved = false; } };
  const wheel = (/** @type {WheelEvent} */ e) => { e.preventDefault(); const r = view();
    if (e.ctrlKey || e.metaKey) zoomAt(Math.exp(-e.deltaY / 300), e.clientX - r.left, e.clientY - r.top); else { touched = true; x -= e.deltaX; y -= e.deltaY; apply(); } };
  const btn = (/** @type {MouseEvent} */ e) => { const b = /** @type {HTMLElement | null} */ (/** @type {Element} */ (e.target).closest?.("[data-gc-zoom]")); if (!b) return; const v = view();
    const z = b.dataset.gcZoom; if (z === "fit") { touched = false; fit(); } else zoomAt(z === "in" ? 1.25 : 0.8, v.width / 2, v.height / 2); };
  const key = (/** @type {KeyboardEvent} */ e) => { const v = view();
    if (e.key === "+" || e.key === "=") zoomAt(1.25, v.width / 2, v.height / 2); else if (e.key === "-") zoomAt(0.8, v.width / 2, v.height / 2); else if (e.key === "0") fit(); else return; e.preventDefault(); };
  root.addEventListener("pointerdown", down); root.addEventListener("pointermove", move); root.addEventListener("pointerup", up); root.addEventListener("pointercancel", up);
  root.addEventListener("click", click, true); root.addEventListener("wheel", wheel, { passive: false }); root.addEventListener("click", btn); root.addEventListener("keydown", key);
  return () => { ro?.disconnect(); mo?.disconnect(); for (const [t, f] of /** @type {[string, any][]} */ ([["pointerdown", down], ["pointermove", move], ["pointerup", up], ["pointercancel", up], ["wheel", wheel], ["click", btn], ["keydown", key]])) root.removeEventListener(t, f);
    root.removeEventListener("click", click, true); /** @type {any} */ (root).__gc = false; };
}
