// The Needs-you count where a person sees it without opening Studio: the tab title's "(n)" prefix and, opt-in, the app icon's badge.
// The value is always the shell's one badge read (S.badges.needs via the place's badge()), never a second count: this module maps a
// value onto the page and schedules the read on the person's triggers — a live event that moves Needs you (the place's own floor,
// so a busy fleet never reads more often than that) and a return to the tab (the shell's 30 s floor). No timer of its own.
import { movesNeeds, NEEDS_EVENT_MIN_MS } from "../places/needs/index.mjs";

// Our prefix's exact shape, so only it is ever stripped: "(3) ", "(3+) ", "(?) " — never a title's own leading parentheses.
const PREFIX_RE = /^\((?:\d+\+?|\?)\) /;
// The icon badge is the person's choice, kept in localStorage, off until they say otherwise: the title alone is the default.
const ICON_ON = "studio:icon-badge";

/** The Needs-you badge value as the places return it: a number (exact), "n+" (a partial read), "?" (an unread one) or null
 *  (a confirmed nothing). A number or symbol only — never "you" or "yours": with nobody chosen, nothing claims the count is theirs.
 *  @param {any} v @returns {string} */
export const titlePrefixFor = (v) => (typeof v === "number" && v > 0) || (typeof v === "string" && (v === "?" || /^\d+\+$/.test(v))) ? `(${v}) ` : "";

/** One value, both surfaces: the prefix added to (never replacing) whatever the page's title is, and the icon's shape —
 *  a partial count its numeric portion, an unread one the last badge left as it was, a confirmed nothing cleared.
 *  @param {any} v @param {string} title @returns {{ title: string, icon: { act: "set" | "clear" | "keep", n?: number } }} */
export function titleAndIcon(v, title = "") {
  // undefined is "not read yet" (the boot draw, before any read answers): the icon keeps its last badge — only a confirmed
  // nothing clears it, and the viewer-change reset clears it explicitly. "?" (an unread or failed read) keeps it too.
  const icon = typeof v === "number" && v > 0 ? { act: "set", n: v }
    : typeof v === "string" && /^\d+\+$/.test(v) ? { act: "set", n: +v.slice(0, -1) }
    : (v === "?" || v === undefined) ? { act: "keep" }
    : { act: "clear" };
  return { title: titlePrefixFor(v) + String(title ?? "").replace(PREFIX_RE, ""), icon };
}

/** Everything the shell keeps for the title and the icon, made once per page. `read` is the shell's own badge read (it returns
 *  the value; its caller-side effects are its own), `live` the page's shared Live client (web/live.mjs) — passed in so tests
 *  and harnesses can mock both. `win` is likewise injectable: document, navigator and localStorage come from it.
 *  @param {{ read: () => any, live?: { listen: (fn: (msg: any) => void) => () => void } | null, moves?: (e: any) => boolean,
 *            minMs?: number, visibleFloorMs?: number, win?: any }} o */
export function titleSync({ read, live, moves = movesNeeds, minMs = NEEDS_EVENT_MIN_MS, visibleFloorMs = 30_000, win = globalThis }) {
  const doc = win.document, nav = win.navigator;
  const flag = (v) => { try { win.localStorage?.setItem(ICON_ON, v); } catch { /* private mode: this page's choice only */ } };
  let on = false; try { on = win.localStorage?.getItem(ICON_ON) === "1"; } catch { /* as above */ }
  let value = undefined, lastRead = 0, pending = null, choice = 0;
  // What we know about the icon's badge: true once a count or a plain mark was applied and no clear has SUCCEEDED since -
  // a failed clearAppBadge() leaves a badge live, and an enable over an unknown value must not wipe it.
  let badgeLive = false;
  // ...and whether a live badge is OURS: a viewer switch whose handoff clear failed leaves the previous person's count
  // live but known-wrong — stale. A stale badge is retried for cleanup on the next unknown value instead of preserved.
  let badgeStale = false;
  const supported = typeof nav?.setAppBadge === "function" && typeof nav?.clearAppBadge === "function";

  const apply = (v = value) => {
    value = v;
    const { title, icon } = titleAndIcon(v, doc?.title);
    if (doc) doc.title = title;
    if (!on || !supported) return;   // off (or nowhere to put it): the title alone, and no badge calls at all
    if (icon.act === "set") Promise.resolve(nav.setAppBadge(icon.n)).then(() => { badgeLive = true; badgeStale = false; }, () => {});   // the number, the numeric portion of a partial count
    else if (icon.act === "clear") Promise.resolve(nav.clearAppBadge()).then(() => { badgeLive = false; badgeStale = false; }, () => {});
    else if (badgeStale) Promise.resolve(nav.clearAppBadge()).then(() => { badgeLive = false; badgeStale = false; }, () => {});   // a live-but-stale badge (the previous viewer's, its handoff clear failed) is wrong data: retry the cleanup, not preserve
    // "keep": an unread or not-yet-read value never zeroes the icon's last badge
  };

  let readSeq = 0;   // newest START wins on overlapping reads: a slower older response publishes nothing (the cache's own keep() discipline)
  const refresh = async () => { const mySeq = ++readSeq; lastRead = Date.now(); try { const v = await read(); if (mySeq === readSeq) apply(v); } catch { if (mySeq === readSeq) apply("?"); } };
  // A burst of live events makes one fetch, not one per event: a pending read absorbs them, and the floor keeps
  // a busy fleet at the place's own pace.
  const soon = (ms) => { if (pending) return; pending = setTimeout(() => { pending = null; void refresh(); }, Math.max(ms, minMs - (Date.now() - lastRead))); pending?.unref?.(); };

  live?.listen((msg) => { if (msg.status === "gap") { soon(0); return; } if (msg.events?.some(moves)) soon(1000); });
  // The moment of return: the title is right before the person reads it, once, under the shell's floor.
  doc?.addEventListener?.("visibilitychange", () => { if (doc.visibilityState === "visible" && Date.now() - lastRead >= visibleFloorMs) void refresh(); });

  return {
    apply,
    /** The viewer changed hands: the whole state is the next person's, so the prefix drops and the icon clears — never the
     *  boot draw's "not read yet" keep. */
    reset() {
      value = undefined;
      if (doc) doc.title = String(doc?.title ?? "").replace(PREFIX_RE, "");
      if (on && supported) Promise.resolve(nav.clearAppBadge()).then(() => { badgeLive = false; badgeStale = false; }, () => { badgeStale = true; });   // the clear failed: the badge is live but the PREVIOUS viewer's
    },
    refresh,
    /** A needs badge read made outside this sync (the shell's own 30 s loop): it counts toward the visibility floor too. */
    markRead: () => { lastRead = Date.now(); },
    supported, isOn: () => on,
    /** The account menu's switch. Turning it on is the one moment a permission may be asked, where the platform needs one
     *  (Notification permission on some macOS browsers); refused puts it back off, with the why. Turning it off clears the
     *  badge it had set — leaving it would outlive the choice. @param {boolean} v @returns {Promise<{ ok: boolean, why?: string }>} */
    setIconOn: async (v) => {
      const seq = ++choice; const stale = () => seq !== choice;   // a later choice supersedes an in-flight permission ask
      const wasLive = badgeLive && !badgeStale;   // what the badge was before this enable's probe mark: a count whose clear failed stays live — a stale (previous viewer's) badge does not
      // Every refusal leaves the choice off in both places — memory and storage — or a persisted "1" from
      // before would keep the switch checked through a refusal that never granted anything (and survive a reload).
      const refuse = (why) => { if (stale()) return { ok: false, why: "" }; on = false; flag("0"); return { ok: false, why }; };
      if (!v) { on = false; flag("0"); try { await nav?.clearAppBadge?.(); badgeLive = false; badgeStale = false; } catch { /* already gone, or the clear failed: a badge may remain live */ } return { ok: true }; }
      if (!supported) return refuse("This browser doesn't support an app-icon badge.");
      const set = () => Promise.resolve(nav.setAppBadge()).then((r) => { badgeLive = true; badgeStale = false; return r; });   // a successful mark (or count) leaves the badge live, ours
      try { await set(); } catch (/** @type {any} */ e) {
        if (e?.name === "NotAllowedError" && typeof win.Notification?.requestPermission === "function") {
          if (await win.Notification.requestPermission() !== "granted") return refuse("The browser said no to the badge's permission, so it stays off.");
          if (stale()) return { ok: false, why: "" };   // a later choice (an off, typically) landed while the permission ask was out: the retry would re-mark the badge the off already cleared
          try { await set(); } catch { return refuse("The browser refused the app-icon badge."); }
        } else return refuse("The browser refused the app-icon badge.");
      }
      if (stale()) return { ok: false, why: "" };   // the choice changed while the permission ask was out: its answer commits nothing
      on = true; flag("1");
      if (titleAndIcon(value).icon.act === "keep" && !wasLive) Promise.resolve(nav.clearAppBadge()).then(() => { badgeLive = false; badgeStale = false; }, () => {});   // a plain mark over a clean state is not this page state - but a badge that was live before the enable survives the unknown
      else apply();
      return { ok: true };
    },
  };
}
