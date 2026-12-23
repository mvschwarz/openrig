// The desktop-alert delivery for Needs you (#5338's shape): the person's own opt-in switch, the Notification calls, and the
// seen set that makes one alert per item. The rules live in needs-alert.mjs (pure) and the triggers in needs-watch.mjs; this
// module is the impure side that binds them to a page. A permission is asked exactly once — when the switch is turned on —
// and a denied, unsupported or insecure platform leaves Studio exactly as it is, with the one-line why.
import { alertable, seenKey } from "./needs-alert.mjs";

export const ALERTS_ON = "studio:needs-alerts";

/** @param {{ watch: any, read: () => any, go: (href: string) => void, openHref: (key: string) => string, viewer: () => any,
 *            isOnNeeds: () => boolean, win?: any, store?: Storage }} o */
export function needsAlerts({ watch, read, go, openHref, viewer, isOnNeeds, win = globalThis, store }) {
  const doc = win.document, nav = win.navigator;
  // The page's own localStorage unless a stand-in is handed in: the person's choice and their seen set must survive the
  // page (the whole point of the baseline and the per-person key). Access itself can throw in the most private modes — every
  // use below is guarded, and the no-op fallback keeps such a page working with this page's memory only.
  let ls = store ?? null;
  if (!ls) { try { ls = win.localStorage ?? null; } catch { /* as private a mode as it gets: this page's memory only */ } }
  if (!ls) ls = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const supported = typeof win.Notification === "function" && win.isSecureContext !== false;
  const flag = (v) => { try { ls.setItem(ALERTS_ON, v); } catch { /* private mode: this page's choice only */ } };
  let on = false, why = "";
  try { on = ls.getItem(ALERTS_ON) === "1"; } catch { /* as above */ }

  const loadSeen = (v) => { try { const raw = JSON.parse(ls.getItem(seenKey(v)) ?? "null"); return raw && typeof raw === "object" ? new Map(Object.entries(raw).map(([k, at]) => [k, Number(at) || 0])) : null; } catch { return null; } };
  const saveSeen = (v, seen) => { try { ls.setItem(seenKey(v), JSON.stringify(Object.fromEntries(seen))); } catch { /* no storage: this page's set only */ } };
  const clearSeen = (v) => { try { ls.removeItem(seenKey(v)); } catch { /* as above */ } };

  let lastViewer = viewer();
  const notify = (key, item) => {
    try {
      const n = new win.Notification("Needs you", { body: typeof item?.title === "string" ? item.title.slice(0, 200) : "", tag: key });
      n.onclick = () => { win.focus?.(); go(openHref(key)); n.close?.(); };
    } catch { /* a platform that throws on the call: no alert, and nothing else changes */ }
  };
  // One read's check-and-add, atomic across this browser's tabs where Web Locks exist; the notification's tag collapses any
  // duplicate a lock-less browser still lets through, named in the PR.
  const check = async (d) => {
    const v = viewer(), changed = v !== lastViewer; lastViewer = v;
    const run = () => {
      // No coalescing here: a missing stored set must reach alertable as null — that null IS the baseline signal
      // ("nothing stored for this person yet"), and `?? new Map()` would silently erase it.
      const seen = loadSeen(v);
      const r = alertable(d, { seen, chosen: v, viewerChanged: changed });
      saveSeen(v, r.seen);
      return r;
    };
    const r = nav.locks?.request ? await nav.locks.request("openrig-needs-alert", run).catch(() => null) : run();
    if (!r) return;
    // Quiet exactly when the person is looking at the Needs place: on it, the tab visible, the window focused. Anywhere
    // else — another place with focus, or a hidden tab — the alert sounds; the keys are added either way.
    const quiet = isOnNeeds() && doc?.visibilityState === "visible" && (doc?.hasFocus?.() ?? false);
    if (!quiet) for (const k of r.alerts) { const item = (Array.isArray(d?.items) ? d.items : []).find((x) => String(x?.id) === k); notify(k, item); }
  };
  const offWatch = watch.add((d) => void check(d));
  watch.arm(on);

  return {
    supported, isOn: () => on, why: () => why,
    /** The switch: the one place a permission may be asked. Denied, unsupported or not a secure context: off, with the why. */
    setOn: async (v) => {
      if (!v) { on = false; flag("0"); why = ""; watch.arm(false); return { ok: true }; }
      if (!supported) { why = "This browser doesn't support desktop alerts here."; return { ok: false, why }; }
      const p = win.Notification.permission;
      if (p === "denied") { why = "The browser said no to notifications, so it stays off."; return { ok: false, why }; }
      if (p !== "granted" && await win.Notification.requestPermission() !== "granted") { why = "The browser said no to notifications, so it stays off."; return { ok: false, why }; }
      on = true; why = ""; flag("1");
      clearSeen(viewer());   // turning alerts on starts from a baseline, never replays the backlog
      watch.arm(true);
      void read().then((d) => { if (d != null) void check(d); }).catch(() => {});
      return { ok: true };
    },
    /** The viewed person changed hands: the next read is their baseline, not the last one's continuation — even over a
     *  set they stored earlier. Forcing lastViewer unknown makes the next check's own changed flag do it; clearing the
     *  stored set would not be enough (a stored set would otherwise read as "continuing"). */
    reset() { lastViewer = undefined; },
    stop() { offWatch(); },
  };
}
