// OpenRig UI kit: sparkline(points), 1.8.0. The line in a metric tile (.or-metric, a location's CPU and memory over the last minutes), as an
// SVG string, so a server-built page and a client page draw the same thing. Pure: no DOM, no imports. It stretches to its box
// (preserveAspectRatio none) and keeps a 1.5px line at any width (non-scaling stroke); its colour is currentColor (.or-spark takes the
// tile's --or-metric-colour). A value that isn't a number is skipped. Without a label it is hidden from assistive tech: say the figure in
// words beside it (the tile's big number does).
//
//   sparkline([12, 18, 30, 22], { width: 200, height: 34 })  →  '<svg class="or-spark" viewBox="0 0 200 34" …><polyline points="…"/></svg>'
//   options: width, height (the viewBox; defaults 200 x 34), min, max (the scale; default the data's own), pad (px kept above
//   and below the line, default 2), label (an accessible name: then role="img").

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const r1 = (n) => Math.round(n * 10) / 10;

/**
 * The points of a sparkline in its viewBox, as "x,y x,y …" (one decimal), or "" with nothing to draw.
 * @param {Array<number|string|null|undefined>} points
 * @param {{ width?: number, height?: number, min?: number, max?: number, pad?: number }} [opts]
 */
export function sparkPoints(points, { width: w, height: h, min, max, pad = 2 } = {}) {
  const width = Number(w) || 200, height = Number(h) || 34;
  const vals = (Array.isArray(points) ? points : []).map((v) => (v === null || v === undefined || v === "" ? NaN : Number(v)));
  const finite = vals.filter(Number.isFinite);
  if (!finite.length) return "";
  const lo = Number.isFinite(min) ? min : Math.min(...finite), hi = Number.isFinite(max) ? max : Math.max(...finite);
  const y = (v) => (hi === lo ? height / 2 : pad + (height - 2 * pad) * (1 - (Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo)));
  if (finite.length === 1) { const at = r1(y(finite[0])); return `0,${at} ${width},${at}`; }   // one reading: a level line
  const step = vals.length > 1 ? width / (vals.length - 1) : 0;
  return vals.map((v, i) => (Number.isFinite(v) ? `${r1(i * step)},${r1(y(v))}` : null)).filter(Boolean).join(" ");
}

/**
 * A sparkline as SVG markup (class or-spark).
 * @param {Array<number|string|null|undefined>} points
 * @param {{ width?: number, height?: number, min?: number, max?: number, pad?: number, label?: string }} [opts]
 */
export function sparkline(points, opts = {}) {
  const { label } = opts, width = Number(opts.width) || 200, height = Number(opts.height) || 34;   // coerced: a bad size falls back to the default
  const pts = sparkPoints(points, opts);
  const a11y = label ? `role="img" aria-label="${esc(label)}"` : `aria-hidden="true"`;
  const line = pts ? `<polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>` : "";
  return `<svg class="or-spark" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" ${a11y} focusable="false">${line}</svg>`;
}
