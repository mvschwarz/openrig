// @ts-check
// Signed out of this Studio. Behind a door (server/door.md) a person's sign-in can end while a page is open: the door then refuses each
// request, and the page would only find out when an answer someone had just written failed to send. ctx.api (api.mjs) sees every answer,
// so it is the ONE place that notices: it sets this state, and anything that shows it (the shell's band, Needs you's Decide and Send)
// reads isSignedOut() and listens for session's "change". A good answer afterwards (signed in again, say in another tab) sets it back.
// A Studio with no door never answers like that, so there this stays signed in and nothing changes.
import { esc } from "./html.mjs";

/** The words. */
export const SIGNED_OUT = Object.freeze({
  band: "You've been signed out of this Studio. Sign in to answer anything here.",
  signIn: "Sign in",
  send: "Sign in to send",
  /** Above the buttons after a refused send: the bold part, then the rest. verb: the button to press again ("Decide", "Send"). */
  lead: "You've been signed out, so your answer wasn't sent.",
  /** The same, for a card's reply ("reply", never "answer", for a reply). */
  leadReply: "You've been signed out, so your reply wasn't sent.",
  /** The same, for a question asked from a card. */
  leadQuestion: "You've been signed out, so your question wasn't sent.",
  /** Where a refused read would show the door's own words. */
  read: "Sign in to see what needs you.",
  rest: (/** @type {string} */ verb) => `It's still here. Sign in, then press ${verb} again.`,
  /** The account menu's Sign out, when the door's sign-out didn't answer. */
  signOutFailed: "Signing out didn't finish. Try again.",
});

/** The sign-in shape of a refusal's JSON: { ok: false, why: "Sign in…" }. @param {any} body */
const signInWords = (body) => !!body && typeof body === "object" && body.ok === false && typeof body.why === "string" && /\bsign in\b/i.test(body.why);
/** A door's sign-in refusal: a 401 whose JSON is { ok: false, why: "Sign in…" }. Anything else (a 401 of another shape) isn't one.
 *  @param {number} status @param {any} body */
export const isSignInRefusal = (status, body) => status === 401 && signInWords(body);
/** A door's own word that the person's sign-in has ended: a 403 marked x-openrig-front-door: closed (beside renew and unavailable, which
 *  aren't), with the sign-in shape. A door that checks each sign-in with its issuer answers so once the person signed out elsewhere or was
 *  removed, while their pass itself is still good. A closed refusal of another shape (another site's page, say) isn't one.
 *  @param {{ status: number, headers?: { get?: (k: string) => string | null } }} res @param {any} body */
export const isClosedRefusal = (res, body) => res?.status === 403
  && String(res.headers?.get?.("x-openrig-front-door") ?? "").trim().toLowerCase() === "closed" && signInWords(body);

/** The host's mark on a request the door refused (x-openrig-refused: door) with 401 or 403: no one is admitted. A 503 with the same mark
 *  is the door not answering just now, which is not being signed out. @param {{ status: number, headers?: { get?: (k: string) => string | null } }} res */
export const isDoorRefusal = (res) => (res?.status === 401 || res?.status === 403) && res.headers?.get?.("x-openrig-refused") === "door";

let door = false;
/** Whether this Studio has a door in front (the host's info: door: true). Only then is a 401 of the sign-in shape read as signed out; the
 *  host's own door mark needs no such check, since only a door sets it. @param {boolean} v */
export const setBehindDoor = (v) => { door = v === true; };
export const behindDoor = () => door;

/** Signed out by this answer? @param {{ status: number, headers?: any }} res @param {any} body */
export const signedOutBy = (res, body) => isDoorRefusal(res) || (door && (isSignInRefusal(res?.status, body) || isClosedRefusal(res, body)));

/** The one shared signal: dispatches "change" when the state flips. */
export const session = new EventTarget();
let out = false;
export const isSignedOut = () => out;
/** @param {boolean} v */
export function setSignedOut(v) {
  v = v === true;
  if (v === out) return;
  out = v;
  session.dispatchEvent(new Event("change"));
}

/** The shell's band while signed out, with Sign in (data-signin); "" while signed in. */
export const signedOutBand = () => (isSignedOut() ? `<div class="or-notice warn band sob" role="status" data-signed-out><p>${esc(SIGNED_OUT.band)}</p><button class="or-btn small" type="button" data-signin>${esc(SIGNED_OUT.signIn)}</button></div>` : "");
/** Keeps the band in step with the state, in the shell `shellNow()` gives (just before its .vmain), in place: added when signed out, gone
 *  when signed in again. Returns its draw. @param {() => Element | null} shellNow */
export function keepSignedOutBand(shellNow) {
  const draw = () => {
    const sh = shellNow(); if (!sh) return;
    sh.querySelector(":scope > .sob")?.remove();
    if (isSignedOut()) sh.querySelector(":scope > .vmain")?.insertAdjacentHTML("beforebegin", signedOutBand());
  };
  session.addEventListener("change", draw);
  return draw;
}

/** Sign in: navigate to this very page (its open card is in the query), so the door signs the person in and brings them back here. Nothing
 *  is sent. The hash is left out, so the navigation always reaches the door. @param {{ pathname: string, search: string, assign(u: string): void }} [loc] */
export function signIn(loc = globalThis.location) {
  // Always a path on THIS origin: a pathname that starts with "//" would otherwise be a protocol-relative URL to another site. Leading
  // slashes and backslashes collapse to one "/".
  try { loc.assign(`/${String(loc.pathname ?? "").replace(/^[\/\\]+/, "")}${loc.search ?? ""}`); } catch { /* no navigation here (a test, a detached page) */ }
}

/** A link the door handles, as the host checks it (host.mjs doorLinkOf): a same-origin path ("/…", never "//…") or an https URL; else "".
 *  @param {unknown} v */
export function doorLink(v) {
  if (typeof v !== "string" || !v || v.length > 2048 || /[\u0000- \u007f\\]/.test(v)) return "";
  if (v.startsWith("/")) return v.startsWith("//") ? "" : v;
  // Written as an https URL ("https://…"): "https:host/…" parses, yet the browser reads it as a path on this Studio.
  if (!/^https:\/\//i.test(v)) return "";
  try { const u = new URL(v); return u.protocol === "https:" && !u.username && !u.password ? v : ""; } catch { return ""; }
}

/** Sign out (the host's info.signOut). On this Studio's own origin (a path, or a URL at this origin) the page POSTs to it, as a fetch the
 *  browser marks with this page's Origin, without following its redirect, and then goes to "/", which the door now answers with its
 *  sign-in. Not a <form>: the page's CSP limits where a form may go. Elsewhere (an https URL on another origin) the page goes there, and
 *  the door's own page there signs the person out. A failed POST says so and stays.
 *  @param {HTMLButtonElement | null} btn @param {{ to?: string, fetchImpl?: typeof fetch, go?: (u: string) => void, origin?: string, say?: (words: string) => void }} [o] */
export async function signOut(btn, { to = "", fetchImpl = globalThis.fetch, go = (u) => globalThis.location.assign(u), origin = globalThis.location?.origin ?? "", say = () => {} } = {}) {
  const link = doorLink(to); if (!link) return false;
  let here = link.startsWith("/");
  if (!here) { try { here = new URL(link).origin === origin; } catch { here = false; } }
  if (!here) { go(link); return true; }
  if (btn) btn.disabled = true;
  try {
    const r = await fetchImpl(link, { method: "POST", redirect: "manual", credentials: "same-origin" });
    if (r.type !== "opaqueredirect" && !(r.status >= 200 && r.status < 400)) throw new Error(String(r.status));
  } catch {
    if (btn) btn.disabled = false;
    say(SIGNED_OUT.signOutFailed);
    return false;
  }
  go("/");
  return true;
}
