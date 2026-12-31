// OpenRig UI kit: lineChart(chart), 1.38.0 (point words with their month, 1.38.1). A line chart over time as an SVG string, so a server-built page and a client page draw the
// same thing: labelled axes with round scales, one line per series, a gap where nothing was measured (never a 0), and a hollow point
// for a period still filling (never a drop). Pure: no DOM, no imports. The series take --or-series-0 … --or-series-3 (the signal colour,
// the second chart colour, then text and muted); a page sets them on .or-chart-card or any parent to colour its own meanings.
// sparkline.mjs is the tile-sized line with no axes; this is the chart a person reads values from.
//
//   lineChart({ title, yLabel, unit: "count" | "hours" | "percent", from, until,
//               series: [{ label, points: [{ t, v, partial }] }] }, { narrow, tzOffsetMin, xLabel })
//     → '<svg class="or-chart" viewBox="0 0 540 230" role="img" aria-label="…">…</svg>'
//   chartLegend(series) names the lines (only when there are two or more); chartValues(chart, opts) is the same numbers as a table
//   in a <details>, for anyone who'd rather read them. tzOffsetMin is minutes behind UTC (Date#getTimezoneOffset); 0 draws a UTC
//   axis, for figures counted by UTC day. Without it, the reader's own clock.

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
/** The steps a time axis may tick at, smallest first. */
export const TIME_STEPS = Object.freeze([5 * MIN, 10 * MIN, 15 * MIN, 30 * MIN, HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 2 * DAY, 7 * DAY, 14 * DAY]);

/** A value axis: from 0 to a round top, in round steps (1, 2, 2.5 or 5 times a power of ten), about `ticks` of them. */
export function valueTicks(max, ticks = 4) {
  if (!(max > 0)) return { top: 1, step: 0.25, values: [0, 0.25, 0.5, 0.75, 1] };
  const raw = max / ticks, p = 10 ** Math.floor(Math.log10(raw)), f = raw / p;
  const step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
  const top = Math.ceil(max / step - 1e-9) * step;
  const values = [];
  for (let v = 0; v <= top + step / 2; v += step) values.push(+v.toPrecision(12));
  return { top, step, values };
}

/** A whole-number axis (counts): steps of 1, 2 or 5 times a power of ten, never a fraction of an item. */
export function countTicks(max, ticks = 4) {
  if (!(max > 0)) return { top: 1, step: 1, values: [0, 1] };
  const raw = Math.max(1, max / ticks), p = 10 ** Math.floor(Math.log10(raw)), f = raw / p;
  const step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
  const top = Math.ceil(max / step) * step;
  return { top, step, values: Array.from({ length: top / step + 1 }, (_, i) => i * step) };
}

const offsetAt = (t, tzOffsetMin) => (Number.isFinite(tzOffsetMin) ? tzOffsetMin : new Date(t).getTimezoneOffset());

/** Where a time axis ticks: the smallest step that gives at most `most` ticks, on the given clock (a 6 h step falls on 00:00,
 *  06:00 …; a day step on midnight). On the reader's clock each tick takes its own offset, so a span across a daylight-saving
 *  change still ticks at midnight on both sides. */
export function timeTicks(from, until, most = 6, tzOffsetMin) {
  const span = Math.max(1, until - from);
  const step = TIME_STEPS.find((s) => span / s <= most) ?? TIME_STEPS.at(-1);
  // A span that isn't two finite times in order (a chart whose data didn't load) has no ticks: never a loop that can't end.
  if (!Number.isFinite(from) || !Number.isFinite(until) || !(until > from)) return { step, ticks: [] };
  const shift = (t) => -offsetAt(t, tzOffsetMin) * MIN; // clock = utc + shift
  const toUtc = (clock) => { const guess = clock - shift(clock - shift(from)); return clock - shift(guess); };
  const ticks = [];
  // At most `most` ticks fit by the step's choice; the cap is a backstop against a clock that never reaches `until`.
  for (let clock = Math.ceil((from + shift(from)) / step) * step, round = 0; round < most * 4 + 2; clock += step, round++) {
    const t = toUtc(clock);
    if (!(t <= until)) break;
    if (t >= from && t !== ticks.at(-1)) ticks.push(t);
  }
  return { step, ticks };
}

const two = (n) => String(n).padStart(2, "0");
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** A tick's words on the given clock: "14:00" under a day, "Mon 28" for day steps, "28 Dec" for a week or more; the first tick and
 *  each midnight also say the day ("Mon 28 00:00"), so the axis never leaves which day it is to guessing. */
export function tickWords(t, step, { first = false, tzOffsetMin } = {}) {
  const d = new Date(t - offsetAt(t, tzOffsetMin) * MIN);
  const day = `${DAYS[d.getUTCDay()]} ${d.getUTCDate()}`;
  if (step >= DAY) return step >= 7 * DAY ? `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}` : day;
  const hm = `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
  return first || (d.getUTCHours() === 0 && d.getUTCMinutes() === 0) ? `${day} ${hm}` : hm;
}

/** How a value reads in words, for a point's tip and the values table: "not measured" for a gap, never 0. */
export function valueWords(v, unit) {
  if (v === null || v === undefined || !Number.isFinite(v)) return "not measured";
  if (unit === "percent") return `${Math.round(v * 100)}%`;
  if (unit === "hours") return v < 1 ? `${Math.round(v * 60)} min` : `${+v.toFixed(1)} h`;
  return String(Math.round(v * 10) / 10);
}

const tickValue = (v, unit) => (unit === "percent" ? `${Math.round(v * 100)}%` : unit === "hours" ? `${+v.toFixed(v < 10 ? 1 : 0)}` : String(+v.toFixed(2)));
/** A point's own words, for its tip and the values table: the day with its month ("Mon 1 Dec"), and the time under a day's step
 *  ("Mon 1 Dec 14:30"), so days a month apart never read the same. */
export function pointWords(t, step, { tzOffsetMin } = {}) {
  const d = new Date(t - offsetAt(t, tzOffsetMin) * MIN);
  const day = `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
  return step < DAY ? `${day} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}` : day;
}
const pointWhen = (t, step, tzOffsetMin) => pointWords(t, step, { tzOffsetMin });

/**
 * One line chart.
 * @param {{ title: string, yLabel: string, xLabel?: string, unit?: "count" | "hours" | "percent", from: number, until: number,
 *   series: { label: string, points: { t: number, v: number | null, partial?: boolean }[] }[] }} c
 * @param {{ narrow?: boolean, tzOffsetMin?: number, xLabel?: string }} [opts]
 * A point with v null is "not measured": it breaks the line (none is drawn across it) and is marked on the baseline.
 * A partial point (a period still filling) is drawn hollow, so it never reads as a drop.
 */
export function lineChart(c, { narrow = false, tzOffsetMin, xLabel } = {}) {
  const unit = c.unit ?? "count";
  // Drawn at about the size it shows at (a card in a two-column grid, or a phone), so its text stays its CSS size.
  const W = narrow ? 340 : 540, H = narrow ? 210 : 230, L = narrow ? 52 : 60, R = 14, T = 14, B = narrow ? 48 : 46;
  const pw = W - L - R, ph = H - T - B;
  const from = c.from, until = Math.max(c.until, c.from + 1);
  const x = (t) => L + ((t - from) / (until - from)) * pw;
  const vals = c.series.flatMap((s) => s.points.map((p) => p.v).filter((v) => Number.isFinite(v)));
  const max = Math.max(0, ...vals);
  const yt = unit === "count" ? countTicks(max) : unit === "percent" ? valueTicks(Math.min(1, Math.max(max, 0.01))) : valueTicks(max);
  const y = (v) => T + ph - (v / yt.top) * ph;
  const tt = timeTicks(from, until, narrow ? 4 : 6, tzOffsetMin);
  const out = [`<svg class="or-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(`${c.title}: ${c.yLabel} over time`)}">`];
  // The value axis: a grid line and its value at each tick, and the axis's own name along it.
  for (const v of yt.values)
    out.push(`<line class="or-chart-grid${v === 0 ? " base" : ""}" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text class="or-chart-tick" x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${esc(tickValue(v, unit))}</text>`);
  out.push(`<text class="or-chart-axis" transform="translate(${narrow ? 12 : 14} ${T + ph / 2}) rotate(-90)" text-anchor="middle">${esc(c.yLabel)}</text>`);
  // The time axis: a tick at each step on the chosen clock, and its name under it.
  tt.ticks.forEach((t, i) =>
    out.push(`<line class="or-chart-xtick" x1="${x(t)}" x2="${x(t)}" y1="${T + ph}" y2="${T + ph + 4}"/><text class="or-chart-tick" x="${x(t)}" y="${T + ph + 17}" text-anchor="middle">${esc(tickWords(t, tt.step, { first: i === 0, tzOffsetMin }))}</text>`));
  out.push(`<text class="or-chart-axis" x="${L + pw / 2}" y="${H - 6}" text-anchor="middle">${esc(xLabel ?? c.xLabel ?? (tzOffsetMin === 0 ? "Time (UTC)" : "Time (your clock)"))}</text>`);
  c.series.forEach((s, si) => {
    let run = [];
    const flush = () => {
      if (run.length > 1) out.push(`<polyline class="or-chart-line s${si}" points="${run.map(([a, b]) => `${+a.toFixed(1)},${+b.toFixed(1)}`).join(" ")}"/>`);
      run = [];
    };
    for (const p of s.points) {
      if (Number.isFinite(p.v)) run.push([x(p.t), y(p.v)]);
      else flush();
    }
    flush();
    for (const p of s.points) {
      const tip = `<title>${esc(`${s.label}, ${pointWhen(p.t, tt.step, tzOffsetMin)}: ${valueWords(p.v, unit)}${p.partial ? " (still filling)" : ""}`)}</title>`;
      if (Number.isFinite(p.v))
        out.push(`<circle class="or-chart-pt s${si}${p.partial ? " partial" : ""}" cx="${+x(p.t).toFixed(1)}" cy="${+y(p.v).toFixed(1)}" r="${narrow ? 3 : 3.5}">${tip}</circle>`);
      else out.push(`<text class="or-chart-gap" x="${+x(p.t).toFixed(1)}" y="${T + ph - 3}" text-anchor="middle">·${tip}</text>`);
    }
  });
  out.push("</svg>");
  return out.join("");
}

/** The series' names, each in its line's colour, for a chart with two lines or more. */
export const chartLegend = (series) =>
  series.length > 1 ? `<p class="or-chart-legend">${series.map((s, i) => `<span class="s${i}"><i aria-hidden="true"></i>${esc(s.label)}</span>`).join("")}</p>` : "";

/** The same numbers as a table in a <details>, for anyone who'd rather read them (and screen readers). */
export function chartValues(c, { tzOffsetMin, summary = "Values" } = {}) {
  const unit = c.unit ?? "count";
  const times = [...new Set(c.series.flatMap((s) => s.points.map((p) => p.t)))].sort((a, b) => a - b);
  const step = times.length > 1 ? times[1] - times[0] : HOUR;
  const head = `<tr><th>When</th>${c.series.map((s) => `<th>${esc(s.label)}</th>`).join("")}</tr>`;
  const rows = times
    .map((t) => {
      const cells = c.series.map((s) => {
        const p = s.points.find((q) => q.t === t);
        return `<td>${esc(valueWords(p?.v ?? null, unit))}${p?.partial ? " (filling)" : ""}</td>`;
      });
      return `<tr><td>${esc(pointWhen(t, step, tzOffsetMin))}</td>${cells.join("")}</tr>`;
    })
    .join("");
  return `<details class="or-chart-values"><summary>${esc(summary)}</summary><div class="or-chart-scroll"><table><thead>${head}</thead><tbody>${rows}</tbody></table></div></details>`;
}
