// Recent window plus "Show older": a recent window and the open items by default, older on demand.
// The server contract: a windowed read takes ?window=<days>|all (default 14) and answers
// window: { days, since, next }, where next is the next wider choice, or null once it shows everything. Open items are always included.
// A place calls windowed(): it draws the default window, then "Show older" asks for window=next and redraws. Each request carries the
// page's own signal, and nothing is shared across pages, so an aborted read is never reused.
import { esc } from "./html.mjs";

/** The url with ?window=<w>, or the url unchanged for the server's default window. */
export function windowUrl(url, w) {
  if (w === undefined || w === null || w === "") return url;
  return `${url}${url.includes("?") ? "&" : "?"}window=${encodeURIComponent(String(w))}`;
}

/** The line under a windowed list, (one home for the words): "Showing the last N days." with "Show older", or "Show
 *  everything" when the next choice is all. Open items are never windowed, so the line doesn't mention them. At the server's cap (window.bounded:
 *  { limit, total? }): "Showing the newest 2,000 of <n>." or, with no known total, "Showing the newest 2,000. Older ones aren't listed here."
 *  An unbounded 'all' needs no line. Nothing when the answer has no window. */
export function windowLine(w) {
  if (!w || typeof w !== "object") return "";
  const n = (v) => Number(v).toLocaleString("en-US");
  const b = w.bounded && typeof w.bounded === "object" && Number.isFinite(Number(w.bounded.limit)) ? w.bounded : null;
  const all = w.days === "all" || w.days === null || w.days === undefined;
  const what = b ? (Number.isFinite(Number(b.total)) && b.total !== null ? `Showing the newest ${n(b.limit)} of ${n(b.total)}.` : `Showing the newest ${n(b.limit)}. Older ones aren't listed here.`)
    : all ? "" : `Showing the last ${n(w.days)} ${Number(w.days) === 1 ? "day" : "days"}.`;
  const next = w.next !== null && w.next !== undefined ? w.next : null;
  const more = next === null ? "" : ` <button class="btn ghost sm" type="button" data-window="${esc(String(next))}">${next === "all" ? "Show everything" : "Show older"}</button>`;
  return what || more ? `<p class="sub win-line">${esc(what)}${more}</p>` : "";
}

/**
 * Draw a windowed list into el. render(data) returns the list's HTML for one answer; the window line follows it. Returns the last answer.
 * A failed "Show older" keeps the list on screen and says so under it.
 * @param {{ innerHTML: string, querySelector: Function }} el
 * @param {{ api: Function }} ctx
 * @param {string} url
 * @param {{ render: (data: any) => string, signal?: AbortSignal, start?: string|number }} opts
 */
export async function windowed(el, ctx, url, { render, signal, start } = {}) {
  let last = null;
  async function load(w) {
    const d = await ctx.api(windowUrl(url, w), signal ? { signal } : {});
    if (signal?.aborted) return last;
    if (d?.ok === false) {
      if (!last) { el.innerHTML = `<p class="sub">${esc(d.why ?? "This couldn't be loaded right now.")}</p>`; return null; }
      const line = el.querySelector(".win-line"); if (line) line.innerHTML = esc(`Older ones couldn't be shown: ${d.why ?? "try again"}`);
      return last;
    }
    last = d;
    el.innerHTML = render(d) + windowLine(d.window);
    const b = el.querySelector("[data-window]");
    if (b) b.onclick = () => { b.disabled = true; b.textContent = "Showing…"; return load(b.dataset?.window ?? b.getAttribute?.("data-window")); };
    return d;
  }
  return load(start);
}
