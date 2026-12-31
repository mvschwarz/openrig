// @ts-check
// Live's coverage of the event log: whether what a Live page shows is the whole log up to now. Both Live pages (Work's levels and the feed)
// read it the same way. Three facts, each cleared only by evidence that repairs it:
//   opening: the open snapshot was read whole (not failed, not cut short at its cap). A later read of the log can't stand in for it (old
//     open requests can predate every page), so it stays as it was read.
//   lost: a page said its range began below the events retention floor (pruned). Those events are gone; it's never repaired.
//   owed: the log from the cursor on hasn't been read to its end, because the opening history failed or reached its bound, or the stream had
//     a gap or came back. It's cleared when one read goes from the cursor to the end (a page with more: false).
// The cursor is the pages' own: each page's `next`, never an event that arrived on the stream while anything is owed (it may have come after a
// hole), so a hole is read, not stepped over; a page that filtered everything out but moved `next` on is read past. A gap while a read is
// under way stays owed and is read again once that read ends. Whole: opening, nothing lost, nothing owed and no read under way.

/**
 * @param {{ api: (path: string) => any }} ctx @param {AbortSignal} signal
 * @param {{ limit: number, pagesMax: number, add: (events: any[]) => void, changed?: () => void }} o
 */
export function coverage(ctx, signal, { limit, pagesMax, add, changed = () => {} }) {
  let cursor = /** @type {number | null} */ (null), first = "", opening = false, lost = false, owed = true, reading = false, again = false;
  const fill = async () => {
    if (reading) { again = true; return; }
    reading = true; changed();
    try {
      for (;;) {
        again = false;
        let q = cursor === null ? first : `after=${cursor}&limit=${limit}`, through = false;
        for (let i = 0; i < pagesMax && q; i++) {
          const p = await Promise.resolve(ctx.api(`/api/live/page?${q}`)).catch(() => null); if (signal.aborted) return;
          if (!p?.events) break;                                // failed: still owed
          if (p.pruned) lost = true;
          add(p.events);
          const next = Number(p.next), moved = Number.isFinite(next) && next >= 0 && (cursor === null || next > cursor);
          if (moved) cursor = next;
          if (!p.more) { through = true; break; }
          if (!moved) break;                                    // more, but no way on: still owed
          q = `after=${cursor}&limit=${limit}`;
        }
        if (through && !again) owed = false;
        if (!again || signal.aborted) break;
      }
    } finally { reading = false; if (!signal.aborted) changed(); }
  };
  return {
    /** Read the opening history (first: its page query, e.g. since=…&limit=…), with whether the open snapshot was read whole. */
    start: (/** @type {string} */ q, /** @type {boolean} */ openWhole) => { first = q; opening = openWhole; return fill(); },
    /** The stream had a gap or came back: what came meanwhile is owed, and read from the cursor. */
    gap: () => { owed = true; changed(); return fill(); },
    /** Events that came on the stream: contiguous only while nothing is owed and no read is under way, so only then do they move the cursor. */
    streamed: (/** @type {any[]} */ events) => { if (owed || reading) return; for (const e of events) { const s = Number(e?.seq); if (Number.isFinite(s) && (cursor === null || s > cursor)) cursor = s; } },
    /** Whether the page shows the whole log up to now. */
    whole: () => opening && !lost && !owed && !reading,
    /** Whether the log was read through to now, apart from the snapshot: nothing owed, no read under way, and nothing pruned. A pruned range
     *  breaks it too: a request already counted (from the snapshot, or an ask read before a long disconnect) can have lost its close there,
     *  so a count would include requests Core has closed. With it, a request counted from the log has its whole story there. */
    historyWhole: () => !owed && !reading && !lost,
    /** Whether something is missing that a read under way isn't about to fill: the snapshot, pruned events, or a read that ended short. */
    incomplete: () => !opening || lost || (owed && !reading),
    state: () => ({ opening, lost, owed, reading, cursor }),
  };
}
