// @ts-check
// "How much reaches you": per day, the decisions that reached you
// (your answers, from Core's answer audit) and, beside it, the work shipped. It was on Home; when Home became the Press
// it moved to Work, under In flight, mounted the same way. Two measures with different scales are two small charts on the same days, never one chart with two axes; each
// axis starts at zero Real data only: a series that isn't known says why instead of drawing.
import { html, svg, render, nothing, mount } from "../../shell/tpl.mjs";
// An empty "Work shipped" chart shows only its heading and this line, as the trust chart does.
export const NOTHING_SHIPPED = "Nothing shipped in the last 7 days.";

const W = 560, H = 104, PAD_L = 28, PAD_T = 8, PAD_B = 18, GAP = 2;
const short = (day) => new Date(`${day}T00:00:00Z`).toLocaleDateString([], { month: "short", day: "numeric", timeZone: "UTC" });

/** One series as a small bar chart: bars from a zero baseline, the max on the axis, a hover title per day, and a table for screen readers. */
/** "the last 8 weeks" past 28 days in whole weeks, else "the last N days". */
export const spanOf = (n) => (n > 28 && n % 7 === 0 ? `the last ${n / 7} weeks` : `the last ${n} days`);
export function barsHtml(label, perDay, unit) {
  const max = Math.max(1, ...perDay.map((d) => d.n));
  const n = perDay.length, plotW = W - PAD_L, bw = Math.max(1, plotW / n - GAP), plotH = H - PAD_B;
  const y = (v) => plotH - (v / max) * (plotH - PAD_T);   // from zero at the baseline; the most in a day at the top, its label inside the box
  const bar = (d, i) => {
    const x = PAD_L + i * (plotW / n), top = y(d.n), h = plotH - top;
    // A 4px rounded data end at the top, square at the baseline; a zero day draws nothing (its hover target stays).
    const r = Math.min(2, bw / 2, h);
    const path = h > 0 ? `M${x},${plotH} V${top + r} Q${x},${top} ${x + r},${top} H${x + bw - r} Q${x + bw},${top} ${x + bw},${top + r} V${plotH} Z` : "";
    return svg`<g class="tday"><rect x=${x} y="0" width=${plotW / n} height=${plotH} fill="transparent"><title>${short(d.day)}: ${d.n} ${d.n === 1 ? unit.one : unit.many}</title></rect>${
      path ? svg`<path d=${path} class="tbar"></path>` : nothing}</g>`;
  };
  const total = perDay.reduce((a, d) => a + d.n, 0);
  // "· 283 in the last 8 weeks", in weeks once past 28 days.
  const span = spanOf(n);
  return html`<figure class="trust-chart"><figcaption><b>${label}</b><span class="sub"> · ${total} in ${span}</span></figcaption>
    <svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label=${`${label}: ${total} in ${span}; at most ${max} in a day.`}>
      <line x1=${PAD_L} x2=${W} y1=${plotH} y2=${plotH} class="taxis"></line>
      <text x=${PAD_L - 6} y=${plotH} class="ttick" text-anchor="end" dominant-baseline="middle">0</text>
      <text x=${PAD_L - 6} y=${y(max)} class="ttick" text-anchor="end" dominant-baseline="middle">${max}</text>
      <text x=${PAD_L} y=${H - 4} class="ttick">${short(perDay[0].day)}</text>
      <text x=${W} y=${H - 4} class="ttick" text-anchor="end">${short(perDay.at(-1).day)}</text>
      ${perDay.map(bar)}
    </svg>
    <details class="ttable"><summary>As a table</summary><table class="tbl"><thead><tr><th>Day</th><th>${label}</th></tr></thead><tbody>${
      perDay.slice().reverse().map((d) => html`<tr><td>${short(d.day)}</td><td>${d.n}</td></tr>`)}</tbody></table></details></figure>`;
}

/** The page's slot for this section: one element per page root, kept across its redraws (null where there's no document, as in tests). */
const slots = new WeakMap();
export function trustSlot(el) {
  if (slots.has(el)) return slots.get(el);
  const doc = el?.ownerDocument;
  const s = doc && typeof doc.createElement === "function" ? doc.createElement("div") : null;
  slots.set(el, s);
  return s;
}

/** The section: read /api/places/trust/days and draw both series, or say why not. A Studio without the route (404) draws nothing, so
 *  the page reads as it did. */
const roots = new WeakMap();
const rootOf = (el) => { const r = roots.get(el); if (r && r.parentNode === el) return r; const m = mount(el); roots.set(el, m); return m; };
export async function drawTrust(el, ctx, signal) {
  const r = await Promise.resolve(ctx.api("/api/places/trust/days?days=56")).catch(() => null);
  if (signal?.aborted) return;
  const root = rootOf(el);
  if (r?.status === 404) { render(nothing, root); return; }
  if (!r || r.ok === false || !r.known) { render(r?.chooseWho ? nothing : html`<section class="sec trust"><h3>How much reaches you</h3><p>${r?.why ?? "This can't be read right now."}</p></section>`, root); return; }
  const dec = r.decisions, shp = r.shipped;
  // Show only what exists; the shipped series joins when its source lands.
  render(html`<section class="sec trust"><h3>How much reaches you</h3><p>Decisions that reached you each day. As your agents learn, this should fall.</p>${
    // A count of 0 was a big empty axis taking half the page. Then only the line says so.
    !dec?.known ? html`<p>${dec?.why ?? "The decisions that reached you can't be read right now."}</p>`
      : dec.perDay.every((d) => !d.n) ? html`<p class="sub">Nothing has reached you in ${spanOf(dec.perDay.length)}.</p>`
      : barsHtml("Decisions that reached you", dec.perDay, { one: "decision", many: "decisions" })}${
    dec?.known && dec.partial ? html`<p class="sub">Some older days may be missing: there were more answers than one read covers.</p>` : nothing}${
    // At 0, the heading and one line, never a big empty axis (the decisions' rule above).
    shp?.known && !shp.perDay.some((d) => d.n) ? html`<figure class="trust-chart"><figcaption><b>Work shipped</b></figcaption><p class="sub">${NOTHING_SHIPPED}</p></figure>`
      : shp?.known ? barsHtml("Work shipped", shp.perDay, { one: "item shipped", many: "items shipped" }) : nothing}${
    // A count that didn't read every finished row says so (the words match the front page).
    shp?.known && shp.partial ? html`<p class="sub">Some couldn't be counted.</p>` : nothing}</section>`, root);
}
