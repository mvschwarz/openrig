// @ts-check
// Renewing a sign-in behind a door (server/door.md). A door that wants an open page to sign in again answers its requests with 403 and
// `x-openrig-front-door: renew`, and may close its live connections with 4005. Only a top-level navigation goes back through the door, which
// can sign the person in again without asking, so the page reloads ONCE. A loop guard keeps it to one reload per RENEW_GAP_MS: if the
// reload doesn't renew, the page stays where it is and shows its usual answer, never a reload loop. Nothing is replayed; a refused request
// never ran. A Studio with no door never sends either, so this never reloads one.
export const RENEW_GAP_MS = 30_000;
const KEY = "openrig.renewAt";
/** @param {any} res a fetch Response */
export const isRenew = (res) => res?.status === 403 && res.headers?.get?.("x-openrig-front-door") === "renew";
/** A live connection's close code for the same. */
export const RENEW_CLOSE = 4005;
/** Reload once to renew the sign-in. Returns true when it reloaded.
 *  @param {{ loc?: { reload(): void }, store?: { getItem(k: string): string | null, setItem(k: string, v: string): void } | null, now?: number }} [o] */
export function renewOnce({ loc = globalThis.location, store, now = Date.now() } = {}) {
  // Without storage the guard can't survive the reload, so a page that can't remember never reloads by itself.
  try {
    if (store === undefined) store = globalThis.sessionStorage;
    if (!store) return false;
    const last = Number(store.getItem(KEY)) || 0;
    if (now >= last && now - last < RENEW_GAP_MS) return false;   // a stored time in the future (the clock stepped back) doesn't block
    store.setItem(KEY, String(now));
  } catch { return false; }
  try { loc.reload(); return true; } catch { return false; }
}
