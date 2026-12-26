// The desktop-alert core for Needs you, pure: which items of a read deserve one alert each. The impure sides (the shared
// watcher that runs the read, the Notification calls, the switch) live around it; everything here is a function of its
// arguments, so the rules are testable without a browser.
import { incompleteOf, incompleteRead, keyOf } from "../places/needs/index.mjs";

// The badge's own population test, not a second derivation: with nobody chosen every current item counts (the badge's
// "everyone"); with a person chosen, the unattributed-and-theirs ones — which the server's view rewrite marks by carrying
// no `for` (it keeps `for`, rewritten, exactly on other people's asks).
export const countsAsYours = (item, chosen) => (chosen ? item?.for == null : true);
// A read is complete only when it is neither partial nor still running and its references are known; anything else alerts
// nothing and keeps the set (unknown references make the whole list's identity untrustworthy, so the baseline must not move).
// Exported for the impure side's turn-on baseline, which must apply the same rule before unioning anything into the set.
export const completeRead = (d) => d?.known !== false && d?.ok !== false && d?.referencesKnown !== false && !incompleteOf(d) && !incompleteRead(d);
const complete = completeRead;
// The seen set lives per viewed person; nobody chosen is its own stable key, not collidable with a real address.
export const VIEWER_DEFAULT = "~default";
export const seenKey = (viewer) => `openrig.needs.seen:${viewer || VIEWER_DEFAULT}`;
const SEEN_MAX_AGE_MS = 7 * 24 * 3600 * 1000;   // the drafts' bound: a set that never prunes grows without limit

/** One read's alerts and the set it leaves. The set's stamps are signed: positive is a real acknowledgement (the
 *  person was told); negative is a reopen's silent swallow (a page or viewer newly arriving over a stored set - never the
 *  same person's owed re-enable) - a key counts as already-alerted only on a positive stamp, so another tab watching a
 *  reopened item still hears it, and its own read then overwrites the stamp positive. A negative stamp the calling
 *  page itself wrote (mine) is silent for that page - only another tab delivers it.
 *  @param {any} d the Needs-you items read (the list response's shape)
 *  @param {{ seen: Map<string, number> | null, chosen?: string | null, viewerChanged?: boolean, now?: number }} o
 *  @returns {{ alerts: string[], seen: Map<string, number>, baseline: boolean }} */
export function alertable(d, { seen, chosen = null, viewerChanged = false, reopened = false, mine = null, now = Date.now() } = {}) {
  // An incomplete read keeps everything as it was: nothing stored stays nothing (an empty set written here would read as
  // "the person has nothing waiting" on the next complete read and replay the backlog), and a stored set is handed back
  // untouched. The incomplete marker tells the impure side to save nothing and consume no viewer change.
  const keep = () => ({ alerts: [], seen: seen ?? null, incomplete: true });
  if (!complete(d)) return keep();
  const items = Array.isArray(d.items) ? d.items : [];
  // The first complete read — no set stored yet, or the viewer changed hands — is the baseline: it fills the set silently, so
  // turning alerts on never replays the whole backlog, and a new person never inherits the last one's cards. A stored but
  // EMPTY set is not one: it means the person has nothing waiting, so the next new item must alert, not vanish into a baseline.
  const baseline = !seen || viewerChanged;
  const present = new Map();
  const alerts = [];
  for (const it of items) {
    if (it?.layer !== "current" || !countsAsYours(it, chosen)) continue;
    // The machine-qualified identity the page and server key a card by (keyOf/itemKey): two machines can hold the same raw
    // id, so the id alone would collapse them into one alert and one click target.
    const k = keyOf(it);
    if (k == null) continue;
    const was = seen?.get(k) ?? 0;
    // A reopen's swallow over a stored set signs its new stamps NEGATIVE - nobody was told, so another tab still
    // watching the same items delivers their alert; a real acknowledgement (positive) survives the swallow. A first-ever
    // establishment (no set stored, the setOn union's own case) and the same person's owed re-enable stamp positive like
    // a deliberate act, or the read after them would replay the whole backlog / the off-window.
    present.set(k, seen && reopened ? (was > 0 ? was : -now) : now);
    if (!baseline && !(was > 0) && !mine?.has(k)) alerts.push(k);   // mine: this page's own swallow - silent here, still delivered by any other watching tab
  }
  if (baseline) return { alerts: [], seen: present, baseline: true };
  return { alerts, seen: present, baseline: false };
}
