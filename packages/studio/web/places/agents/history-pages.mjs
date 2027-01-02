// @ts-check
// The Conversation's loaded history as pages (index.mjs conversation()). Each page is one exact window of the record, [from, to) in
// record offsets, with the messages read from it; pages meet at line boundaries, oldest first. Loaded history stays near HISTORY_CAP
// messages: when it grows past that, whole pages farthest from the reader are dropped and only their windows are kept, so each can be
// read again exactly ("Show earlier messages" above the loaded run, "Show later messages" below it). The newest window is not a page and
// is never dropped. Pure functions only: index.mjs does the reads and the drawing.

/** About this many messages stay loaded above the newest window. */
export const HISTORY_CAP = 2000;
/** What the newest window leaves behind joins the last page (or the last dropped window) while that stays within this many messages. */
export const PAGE_MESSAGES = 200;

/** @typedef {{ id: number, from: number, to: number, messages: any[], v: number, unconfirmed?: boolean }} Page */
/** @typedef {{ from: number, to: number, n: number, open?: boolean }} Window */
// An open window is a stretch below the loaded run that was never read (a search hit opened in place: everything between it and the newest
// window). It is read forward, a page at a time (forwardPage), never back; what's left of it stays open below the page that was read.

/** How many messages the pages hold. @param {Page[]} pages */
export const loadedCount = (pages) => pages.reduce((n, p) => n + p.messages.length, 0);
/** A page's window, kept when its messages are dropped. @param {Page} p @returns {Window} */
export const windowOf = (p) => ({ from: p.from, to: p.to, n: p.messages.length });
/** The read that gets a kept window back exactly: from its end back to its start, never past it. A window that starts at the record's
 *  start (0) needs no stop. @param {{ from: number, to: number }} w @param {string} gen */
export const windowPage = (w, gen) => ({ before: w.to, ...(w.from > 0 ? { after: w.from } : {}), ...(gen ? { generation: gen } : {}) });

/** The read that gets the next page of an open window: forward from its start, stopped where it ends. @param {Window} w @param {string} gen */
export const forwardPage = (w, gen) => ({ forward: w.from, forwardUntil: w.to, ...(gen ? { generation: gen } : {}) });

/** Drop whole pages until the loaded messages are within cap (or one page is left). reader: where the reader is, as a page index
 *  (pages.length: the newest window, below every page); its page is never dropped. end: "top" or "bottom" drops only from that end
 *  (a press: never the page it just read); without it, each drop takes the end farther from the reader (a tie: the top).
 *  -> the kept pages, and the dropped ones from each end, oldest first.
 *  @param {Page[]} pages @param {{ cap?: number, reader?: number, end?: "" | "top" | "bottom" }} o */
export function capPages(pages, { cap = HISTORY_CAP, reader = pages.length, end = "" } = {}) {
  const list = pages.slice(), top = /** @type {Page[]} */ ([]), bottom = /** @type {Page[]} */ ([]);
  let n = loadedCount(list), r = reader;
  while (n > cap && list.length > 1) {
    const side = end || (r >= list.length - 1 - r ? "top" : "bottom");
    if (side === "top") {
      if (r === 0) break;
      const p = /** @type {Page} */ (list.shift()); top.push(p); n -= p.messages.length; r--;
    } else {
      if (r === list.length - 1) break;
      const p = /** @type {Page} */ (list.pop()); bottom.unshift(p); n -= p.messages.length;
    }
  }
  return { pages: list, top, bottom };
}

/** Kept windows that meet join while together they stay within PAGE_MESSAGES; busy (a window being read again) is never joined.
 *  @param {Window[]} list @param {Window[]} add @param {Window | null} busy @returns {Window[]} */
export function joinWindows(list, add, busy = null) {
  const out = list.slice();
  for (const w of add) {
    const last = out.at(-1);
    // An open window takes in what meets its end (still unread, still open); nothing else joins it.
    if (last?.open && last !== busy && last.to === w.from) out[out.length - 1] = { ...last, to: w.to };
    else if (last && !last.open && !w.open && last !== busy && last.to === w.from && last.n + w.n <= PAGE_MESSAGES) out[out.length - 1] = { from: last.from, to: w.to, n: last.n + w.n };
    else out.push({ from: w.from, to: w.to, n: w.n, ...(w.open ? { open: true } : {}) });
  }
  return out;
}

/** What the newest window left behind, read back page by page (gapPages' pages): with dropped windows below the loaded run, it becomes
 *  more of them (windows only); otherwise its messages join the end of the loaded run, the last page growing while it stays within
 *  PAGE_MESSAGES. mint(from, to, messages) makes a new page. -> { pages, below }.
 *  @param {{ pages: Page[], below: Window[] }} s @param {{ from: number, to: number, messages: any[] }[]} gap
 *  @param {(from: number, to: number, messages: any[]) => Page} mint @param {Window | null} busy */
export function addGap(s, gap, mint, busy = null) {
  if (s.below.length) return { pages: s.pages, below: joinWindows(s.below, gap.map((g) => ({ from: g.from, to: g.to, n: g.messages.length })), busy) };
  const pages = s.pages.slice();
  for (const g of gap) {
    const last = pages.at(-1);
    // Never onto an unconfirmed page (one an older reader sent without saying where it belongs): it's dropped whole later, and real messages
    // joined to it would go with it, a silent hole.
    if (last && !last.unconfirmed && last.to === g.from && last.messages.length + g.messages.length <= PAGE_MESSAGES) pages[pages.length - 1] = { ...last, to: g.to, messages: [...last.messages, ...g.messages], v: last.v + 1 };
    else pages.push(mint(g.from, g.to, g.messages));
  }
  return { pages, below: s.below };
}

/** The newest window grew back over what's below it (it now starts at from, its first message firstId): dropped windows it covers go
 *  (one it reaches into ends at from); once it covers them all, loaded messages from firstId on go, and pages left empty with them.
 *  -> the new { pages, below }, or null when the overlap can't be placed (start the paging again).
 *  @param {{ pages: Page[], below: Window[] }} s @param {number} from @param {any} firstId */
export function trimToWindow(s, from, firstId) {
  if (s.below.length && from >= s.below[0].from) {
    const below = s.below.filter((w) => w.from < from).map((w) => (w.to > from ? { ...w, to: from } : w));
    return { pages: s.pages, below };
  }
  if (firstId === undefined || firstId === null) return null;
  for (let i = s.pages.length - 1; i >= 0; i--) {
    const k = s.pages[i].messages.findIndex((m) => m?.id === firstId);
    if (k < 0) continue;
    const p = s.pages[i], pages = s.pages.slice(0, i);
    if (k > 0) pages.push({ ...p, to: from, messages: p.messages.slice(0, k), v: p.v + 1 });
    return { pages, below: [] };
  }
  return null;
}

/** @typedef {{ pages: Page[], above: Window[], below: Window[], from: number | undefined, frontier: number | undefined, gen: string }} History */

/** What a read of the newest window (it starts at from, in generation gen, its first message firstId) does to the loaded history:
 *  reset (a new record, or nothing loaded yet and the window moved: start again from the newest window), none, trim (it widened back
 *  over what's below it: the new pages and below), or gap (it moved on: read back from its new start, before, to frontier, after).
 *  @param {History} s @param {{ from: number | undefined, gen: string, firstId?: any }} r
 *  @returns {{ kind: "reset" } | { kind: "none" } | { kind: "trim", pages: Page[], below: Window[] } | { kind: "gap", before: number, after: number }} */
export function syncStep(s, { from, gen, firstId }) {
  if (!s.pages.length && !s.above.length && !s.below.length) return from !== s.frontier || gen !== s.gen ? { kind: "reset" } : { kind: "none" };
  if (gen !== s.gen || from === undefined || s.frontier === undefined) return { kind: "reset" };
  if (from < s.frontier) { const t = trimToWindow(s, from, firstId); return t ? { kind: "trim", ...t } : { kind: "reset" }; }
  if (from === s.frontier) return { kind: "none" };
  return { kind: "gap", before: from, after: s.frontier };
}
/** Show earlier messages' read: the last page let go above the loaded run, again with its own window; else a new page back, ending at
 *  from; null at the record's start. @param {History} s */
export function earlierRead(s) {
  const w = s.above.at(-1) ?? null;
  if (w) return { window: w, page: windowPage(w, s.gen) };
  return s.from === undefined ? null : { window: null, page: { before: s.from, ...(s.gen ? { generation: s.gen } : {}) } };
}
/** Show later messages' read: the page let go nearest below the loaded run, again with its own window (an open one: its next page forward,
 *  forward: true); null when none was. @param {History} s */
export const laterRead = (s) => {
  const w = s.below[0];
  if (!w) return null;
  return w.open ? { window: w, page: forwardPage(w, s.gen), forward: true } : { window: w, page: windowPage(w, s.gen) };
};
/** A search hit opened in place: the page read forward from it (from, to, its messages) is the whole loaded run, the newest window (from
 *  frontier) stays, what lies between them is one open window, and Show earlier messages pages back from the hit. -> the new pages, above,
 *  below and from. @param {number} frontier @param {Page} page */
export const jumpHistory = (frontier, page) => ({
  pages: [page], above: /** @type {Window[]} */ ([]),
  below: page.to < frontier ? [{ from: page.to, to: frontier, n: 0, open: true }] : /** @type {Window[]} */ ([]),
  from: page.from > 0 ? page.from : undefined,
});

/** The queue requests whose hand-off is in the record: the newest window's, and the loaded pages' above it while they're this record's for
 *  sure (not an uncertain page, nor a read that can't say it's the same record). Matched by the request's own id only, so a hand-off that
 *  left the newest window still retires its bubble (CodeRabbit on #5747). @param {any[]} messages @param {Page[]} pages @param {boolean} unsure */
export function filedHandoffs(messages, pages, unsure) {
  const sure = unsure ? [] : pages.filter((p) => !p.unconfirmed).flatMap((p) => p.messages);
  return new Set([...messages, ...sure].filter((m) => m?.handoff === true && typeof m.qitemId === "string").map((m) => m.qitemId));
}
