// The Needs-you watch, shared by the place and the alerts: ONE items read, woken by the same two triggers
// the place has always had — a live event that moves Needs you (the place's own floor) and the poll floor (the only way
// other machines' items appear, the local stream never carrying them). The place's own loop is untouched while alerts are
// off (today's behaviour, exactly); while alerts are on, the watch runs wherever the person is — off the Needs place, and
// in a hidden tab (best effort; the browser's throttling is accepted) — and one read feeds every subscriber: the alert
// check, the place's redraw when it is mounted, and slice 02's badge (through titleSync's own read, never a second one).
// No timer exists that the place didn't already have: the poll is the same setTimeout chain, moved, not duplicated.
import { movesNeeds, NEEDS_EVENT_MIN_MS } from "../places/needs/index.mjs";

/** @param {{ live?: { listen: (fn: (msg: any) => void) => () => void } | null, read: () => any, onBadge?: () => void,
 *            minMs?: number, pollMs: () => number, win?: any, timing?: { now: () => number, delay: typeof setTimeout, clear: typeof clearTimeout } }} o */
export function needsWatch({ live, read, onBadge, minMs = NEEDS_EVENT_MIN_MS, pollMs, win = globalThis, doc = win.document, timing }) {
  // The default timing wraps the globals (never passes setTimeout itself: in a browser page it is a window method, and a
  // call detached from its receiver is an illegal invocation — Node's plain function hides that).
  const t = timing ?? { now: () => Date.now(), delay: (fn, ms) => setTimeout(fn, ms), clear: (j) => clearTimeout(j) };
  let armed = false, mounted = 0, lastRead = 0, pending = null, pollTimer = null, lastActive = t.now(), readSeq = 0;
  const subs = new Set();
  const starts = new Set();

  const running = () => armed || mounted > 0;
  const readAll = async () => {
    lastRead = t.now();
    for (const fn of [...starts]) { try { fn(); } catch { /* one subscriber's fault stays its own */ } }
    const seq = ++readSeq;   // only the newest read's completion is broadcast: an older one landing late is dropped, never delivered
    let d; try { d = await read(); } catch { d = null; }
    if (seq !== readSeq) return d;
    if (d != null) for (const fn of [...subs]) { try { fn(d); } catch { /* one subscriber's fault stays its own */ } }
    onBadge?.();
    return d;
  };
  const soon = (ms) => { if (pending || !running()) return; pending = t.delay(() => { pending = null; if (running() && (armed || doc?.visibilityState !== "hidden")) void readAll(); }, Math.max(ms, minMs - (t.now() - lastRead))); };
  const poll = () => { if (pollTimer || !running()) return; pollTimer = t.delay(() => { pollTimer = null; if (!running()) return;
    // While the person is away from Studio the poll slows to the idle floor, as the place's own always did; a hidden tab with
    // alerts on keeps the active cadence at best effort.
    if (!armed && doc?.visibilityState === "hidden") return void poll();
    void readAll().finally(poll); }, pollMs(t.now() - lastActive)); };

  const offLive = live?.listen((msg) => { if (msg.status === "gap") { soon(0); return; } if (msg.events?.some(movesNeeds)) soon(1000); });
  const onActive = () => { lastActive = t.now(); };
  for (const ev of ["pointerdown", "keydown", "wheel"]) doc?.addEventListener?.(ev, onActive, { passive: true });
  // Returning to the tab reads once: while armed that serves the alert wherever the person was; while only mounted it is the
  // place's own read-on-visible (its today behaviour) — the trigger is shared, never a second listener with its own fetch.
  const onVis = () => { if (doc.visibilityState === "visible" && running()) soon(0); };
  doc?.addEventListener?.("visibilitychange", onVis);

  return {
    /** The place on screen: today's loop (its own pausing while hidden, when alerts are off) plus the shared read. Unmounting
     *  stops the poll only when alerts are off too — with alerts on, the poll keeps reading wherever the person is. */
    mount() { mounted++; poll(); return () => { if (--mounted <= 0) { mounted = 0; if (!running()) { t.clear(pollTimer ?? null); pollTimer = null; } } }; },
    /** Alerts turned on: the watch reads wherever the person is, hidden included. Turned off, the poll stops only when the
     *  page is gone too — while the place is on screen, turning alerts off returns it to its own today behaviour, not to
     *  silence. */
    arm(on) { armed = !!on; if (armed) { poll(); } else if (!running()) { t.clear(pollTimer ?? null); pollTimer = null; } },
    /** A read's other consumers. @param {(d: any) => void} fn */
    add(fn) { subs.add(fn); return () => subs.delete(fn); },
    /** A read's start, before the fetch: a consumer captures the state the read begins under (stale-read guards, the viewer
     *  a response answers for) so a completion landing after that state changed can be judged against it. @param {() => void} fn */
    onStart(fn) { starts.add(fn); return () => starts.delete(fn); },
    /** The viewer changed hands (or was chosen from nobody): the alert side resets its baseline from the next read. */
    readAll: () => void readAll(),
    stop() { offLive?.(); for (const ev of ["pointerdown", "keydown", "wheel"]) doc?.removeEventListener?.(ev, onActive); doc?.removeEventListener?.("visibilitychange", onVis); subs.clear(); starts.clear(); t.clear(pending ?? null); t.clear(pollTimer ?? null); },
  };
}
