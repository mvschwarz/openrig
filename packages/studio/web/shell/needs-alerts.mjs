// The desktop-alert delivery for Needs you: the person's own opt-in switch, the Notification calls, and the seen set that
// seen set that makes one alert per item. The rules live in needs-alert.mjs (pure) and the triggers in needs-watch.mjs; this
// module is the impure side that binds them to a page. A permission is asked exactly once — when the switch is turned on —
// and a denied, unsupported or insecure platform leaves Studio exactly as it is, with the one-line why.
import { alertable, seenKey, completeRead, countsAsYours } from "./needs-alert.mjs";
import { keyOf } from "../places/needs/index.mjs";

export const ALERTS_ON = "studio:needs-alerts";

/** @param {{ watch: any, read: () => any, go: (href: string) => void, openHref: (key: string) => string, viewer: () => any,
 *            isOnNeeds: () => boolean, win?: any, store?: Storage, writes?: () => any }} o */
export function needsAlerts({ watch, read, go, openHref, viewer, isOnNeeds, win = globalThis, store, writes = () => 0 }) {
  const doc = win.document, nav = win.navigator;
  // The page's own localStorage unless a stand-in is handed in: the person's choice and their seen set must survive the
  // page (the whole point of the baseline and the per-person key). Access itself can throw in the most private modes — every
  // use below is guarded, and an in-memory fallback keeps such a page working with this page's memory only (the seen set still dedupes within the page).
  // The page-local fallback a refused store degrades to: this page's memory only, the same shape the private-mode path builds.
  const memoryStore = () => { const memory = new Map(); return { getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => { memory.set(k, String(v)); }, removeItem: (k) => { memory.delete(k); } }; };
  let ls = store ?? null;
  if (!ls) { try { ls = win.localStorage ?? null; } catch { /* as private a mode as it gets: this page's memory only */ } }
  if (!ls) ls = memoryStore();
  const supported = typeof win.Notification === "function" && win.isSecureContext !== false;
  const flag = (v) => { try { ls.setItem(ALERTS_ON, v); } catch { /* private mode: this page's choice only */ } };
  let on = false, why = "", setOnSeq = 0;
  let gen = 0;   // the meaning of "on" and "whose": a check queued across a choice change or a viewer reset writes and delivers nothing
  const mySwallows = new Set();   // the keys THIS page's own reopen baseline swallowed: silent here, still delivered by any other watching tab
  try { on = ls.getItem(ALERTS_ON) === "1"; } catch { /* as above */ }
  // A choice kept from before is only as good as the platform now: an unsupported browser, or a permission denied since the
  // choice was made, puts it back off with the why — in memory and in storage, the same as a refusal at turn-on, so neither
  // a checked switch nor a reload keeps a choice the platform no longer honours.
  if (on && !supported) { on = false; why = "This browser doesn't support desktop alerts here."; flag("0"); }
  else if (on && win.Notification.permission === "denied") { on = false; why = "The browser said no to notifications, so it stays off."; flag("0"); }

  const loadSeen = (v) => { try { const raw = JSON.parse(ls.getItem(seenKey(v)) ?? "null"); return raw && typeof raw === "object" ? new Map(Object.entries(raw).map(([k, at]) => [k, Number(at) || 0])) : null; } catch { return null; } };
  const saveSeen = (v, seen) => { try { ls.setItem(seenKey(v), JSON.stringify(Object.fromEntries(seen))); } catch { /* no storage: this page's set only */ } };

  // The viewer state starts unknown on purpose: the first complete read after Studio opens (or reopens) is the baseline,
  // whether or not a person is chosen — the info read can land after the first items read — and navigation within Studio
  // never re-baselines, because only a page load constructs this. A viewer change mid-session resets to the same unknown.
  let lastViewer = undefined, pendingBaseline = false;   // an enable whose baseline read never completed keeps the next complete read a baseline
  // The item's summary line for the notification's body, falling back to its identity (the machine-qualified key the
  // click opens) when the item carries no title.
  const bodyOf = (item, key) => (typeof item?.title === "string" && item.title ? item.title.slice(0, 200) : String(key));
  const notify = (key, item) => {
    try {
      const n = new win.Notification("Needs you", { body: bodyOf(item, key), tag: key });
      n.onclick = () => { win.focus?.(); go(openHref(key)); n.close?.(); };
    } catch { /* a platform that throws on the call: no alert, and nothing else changes */ }
  };
  // One read's check-and-add, atomic across this browser's tabs where Web Locks exist; the notification's tag collapses any
  // duplicate a lock-less browser still lets through, so a person never hears the same item twice.
  const check = async (d) => {
    if (!on) return;   // the watch keeps reading while Needs is mounted: only the opt-in decides what is stored or delivered
    // The host names the person it resolved THIS read for (another tab's cookie switch can leave this tab's own viewer() stale
    // between reads); that's authoritative over this tab's copy whenever the response carries it, so a response for a person this
    // tab doesn't yet know it's viewing still keys and saves under that person, not under the stale local one.
    const hostNamed = d != null && typeof d === "object" && "resolvedPersonId" in d;
    const v = hostNamed ? d.resolvedPersonId : viewer(), g = gen, changed = v !== lastViewer || pendingBaseline;   // an owed baseline reads as a change: the first complete read after a re-enable is silent
    if (!hostNamed && readViewer !== undefined && readViewer !== v) return;   // a person change happened mid-read (older host, no field to trust instead): the response is the previous person's, and the next read judges the change itself
    if (writes() !== startGen) return;   // the response predates the person's own write (a move, an answer): the page rejects exactly such reads, and so does the desktop path
    const run = () => {
      if (g !== gen) return null;   // queued across a choice change or a viewer reset: the captured state is void
      // No coalescing here: a missing stored set must reach alertable as null — that null IS the baseline signal
      // ("nothing stored for this person yet"), and `?? new Map()` would silently erase it.
      const seen = loadSeen(v);
      const r = alertable(d, { seen, chosen: v, viewerChanged: changed, reopened: v !== lastViewer, mine: mySwallows });   // a reopen (a page or viewer newly arriving) signs its swallow; the same person's owed re-enable does not
      if (!r.incomplete) saveSeen(v, r.seen);   // an incomplete read keeps what was stored as it was — nothing stays nothing
      return r;
    };
    const r = nav.locks?.request ? await nav.locks.request("openrig-needs-alert", run).catch(() => null) : run();
    if (!r || r.incomplete) return;   // and it consumes no viewer change: the next complete read judges the change itself
    if (g !== gen) return;   // the lock's wait crossed a choice change or a viewer reset: nothing is written, nothing delivered
    if (r.baseline) for (const [k, stamp] of r.seen) if (stamp < 0) mySwallows.add(k);   // OUR swallow: silent here, still alertable for a watching sibling
    lastViewer = v;
    pendingBaseline = false;   // this read settled whatever baseline was owed
    // Quiet exactly when the person is looking at the Needs place: on it, the tab visible, the window focused. Anywhere
    // else — another place with focus, or a hidden tab — the alert sounds; the keys are added either way.
    const quiet = isOnNeeds() && doc?.visibilityState === "visible" && (doc?.hasFocus?.() ?? false);
    if (!quiet) for (const k of r.alerts) { mySwallows.delete(k); const item = (Array.isArray(d?.items) ? d.items : []).find((x) => keyOf(x) === k); notify(k, item); }   // delivered: the read already overwrote the stamp positive
  };
  let readViewer, startGen = 0;   // the viewer and the write generation the in-flight read started under: a response answers for the person it was read for, at the writes it left
  const offStart = watch.onStart?.(() => { readViewer = viewer(); startGen = writes(); });
  const offWatch = watch.add((d) => void check(d));
  watch.arm(on);

  // Another tab's switch reaches this one too: the choice lives in the one storage key every tab of this origin shares.
  // Off adopts unconditionally (a tab with alerts off has nothing to lose by agreeing); on adopts only when THIS tab
  // already has permission granted — never asking here, since a permission ask stays the switch's own one place.
  const onStorage = (e) => {
    if (e?.key !== ALERTS_ON) return;
    ++setOnSeq;   // this storage-driven choice supersedes any permission ask this tab has in flight, like a later local choice would
    if (e.newValue === "1") {
      if (!supported || win.Notification.permission !== "granted") return;   // not adopted: this tab would need its own ask, which only the switch gives
      on = true; why = ""; gen++; pendingBaseline = true; watch.arm(true);
    } else {
      on = false; why = ""; gen++; watch.arm(false);
    }
  };
  win.addEventListener?.("storage", onStorage);

  return {
    supported, isOn: () => on, why: () => why,
    /** The switch: the one place a permission may be asked. Denied, unsupported or not a secure context: off, with the why. */
    setOn: async (v) => {
      const seq = ++setOnSeq; const stale = () => seq !== setOnSeq;   // a later choice supersedes an in-flight permission ask
      if (!v) { on = false; flag("0"); why = ""; gen++; watch.arm(false); return { ok: true }; }
      if (!supported) { why = "This browser doesn't support desktop alerts here."; return { ok: false, why }; }
      const p = win.Notification.permission;
      if (p === "denied") { why = "The browser said no to notifications, so it stays off."; return { ok: false, why }; }
      if (p !== "granted") {
        // The ask itself can reject (a platform that fails the dialog rather than answering it): caught here, the switch
        // reports off with the reason instead of leaving a checked box over a rejected promise.
        let asked; try { asked = await win.Notification.requestPermission(); } catch { asked = "denied"; }
        if (stale()) return { ok: false, why: "", superseded: true };   // the choice changed while the ask was out: its answer commits nothing
        if (asked !== "granted") { why = "The browser said no to notifications, so it stays off."; return { ok: false, why }; }
      }
      if (stale()) return { ok: false, why: "", superseded: true };
      on = true; why = ""; flag("1"); gen++;
      try { const probe = "studio:needs-alerts.probe"; ls.setItem(probe, "1"); const roundTrip = ls.getItem(probe) === "1"; ls.removeItem(probe); if (!roundTrip) throw new Error("unreadable"); }
      catch { ls = memoryStore(); }   // a store that exists but refuses every write: this page's memory only, like the private-mode precedent
      pendingBaseline = true;   // this enable owes a baseline: the read below commits it, or the next complete read does if that one is incomplete
      watch.arm(true);
      // The baseline read is awaited, not fired and forgotten: "on" must mean the baseline is established (or the read
      // answered and failed, keeping nothing stored) — a check racing a subscriber's read made the first item's alert
      // depend on microtask order. The baseline is a UNION, never a replacement: a sibling tab's stored acknowledgements
      // for items no longer present survive the turn-on (re-alerting them here would be noise the person already
      // dismissed elsewhere), while everything present ends up seen, so nothing alerts on this read either way.
      try {
        const startedViewer = viewer(); const d = await read();   // local: the enable's own read, never clobbering the in-flight watch read's viewer
        if (d != null) {
          const hostNamed = typeof d === "object" && "resolvedPersonId" in d;
          const v = hostNamed ? d.resolvedPersonId : viewer();
          if (hostNamed || startedViewer === v) {
            const union = () => {
              if (!on || stale()) return;   // turned off or superseded while the read was out: no baseline write, the off path's preserved set stands
              if (!completeRead(d)) return;   // an incomplete read keeps whatever was stored, exactly as it was
              const seen = loadSeen(v) ?? new Map();
              for (const it of Array.isArray(d?.items) ? d.items : []) {
                if (it?.layer !== "current" || !countsAsYours(it, v)) continue;
                const k = keyOf(it);
                if (k != null) seen.set(k, Date.now());
              }
              saveSeen(v, seen);
              lastViewer = v;
              pendingBaseline = false;   // the owed baseline is committed
            };
            if (nav.locks?.request) await nav.locks.request("openrig-needs-alert", union).catch(() => null);
            else union();
          }
        }
      } catch { /* the turn-on read is best effort */ }
      if (stale()) return { ok: true, superseded: true };   // a later choice landed while the baseline read was out: this answer belongs to it
      return { ok: true };
    },
    /** The viewed person changed hands: the next read is their baseline, not the last one's continuation — even over a
     *  set they stored earlier. Forcing lastViewer unknown makes the next check's own changed flag do it; clearing the
     *  stored set would not be enough (a stored set would otherwise read as "continuing"). */
    reset() { lastViewer = undefined; gen++; mySwallows.clear(); },
    stop() { offWatch(); offStart?.(); win.removeEventListener?.("storage", onStorage); },
  };
}
