// ctx.api: fetch to this Studio's host. HTTP errors come back as {ok:false,status,why}; never thrown.
// Two look-alike flags: `unreached` is this page not reaching its host; `unreachable` is the host not reaching the network.
// The `unreachable: true` answer (the network couldn't be reached) used to be dropped here, so the composer said "Not sent: The network isn't
// reachable right now." instead of the designed "Not sent. <network> can't be reached right now. Your message is still here, so try again."
// (the host answered 409 with unreachable:true; the page never saw it).
// An error answer keeps a sleeping agent's refusal (asleep, cantWake, update and what it was about, for its queue request) and a
// maybe-filed request's unknown. It keeps the host's `waiting: true` (a send refused while the seat waits on a choice in its terminal): it
// was dropped here, so neither the agent page nor a Needs you card ever said where to answer it.
// An error answer keeps the host's short machine `reason` (e.g. People's "Add me" 409 reason "someone": another tab set someone up
// first). It was dropped here, so a page could only branch on a stub's reason, never the real one.
// It keeps a short machine `code` the same way (Files' save: "maybe_saved", a write whose outcome isn't known, so Save stays off). It was
// dropped here, so the page re-enabled Save after an uncertain write and a second press sent it again.
// Behind a door (server/door.md): its renew answer reloads the page once (renew.mjs), and its refusal marks this Studio signed out until a
// good answer comes back (session.mjs). The answer itself is returned as before, with signedOut: true on a refusal, so the page that asked
// can keep what the person typed and say why. A Studio with no door never answers either way.
import { noteReach } from "./update.mjs";
import { isRenew, renewOnce } from "./renew.mjs";
import { signedOutBy, setSignedOut } from "./session.mjs";
const GATEWAY_DOWN = new Set([502, 503, 504, 520, 521, 522, 523, 524, 530]);
const isObj = (/** @type {unknown} */ v) => !!v && typeof v === "object" && !Array.isArray(v);
// Each request's place in the order it was sent, and the latest one whose answer said whether the page is signed in: an answer changes
// that only when its request was sent after the one that last did, so a slow older success never undoes a newer sign-out (nor an older
// refusal a newer success).
let sent = 0, said = 0;
export async function api(path, init = {}) {
  const mine = ++sent;
  const opts = { ...init, headers: { accept: "application/json", ...(init.body && typeof init.body !== "string" ? { "content-type": "application/json" } : {}), ...(init.headers ?? {}) } };
  if (opts.body && typeof opts.body !== "string") opts.body = JSON.stringify(opts.body);
  let res;
  try { res = await fetch(path, { credentials: "same-origin", ...opts }); }
  catch (e) { if (!init.signal?.aborted && e?.name !== "AbortError") noteReach(0); return { ok: false, status: 0, why: "This machine isn't answering." }; }
  if (isRenew(res)) renewOnce();
  let body = null; try { body = await res.json(); } catch { /* not JSON */ }
  // Reach (update.mjs): any answer from this Studio means it's there. A gateway's own answer (cloudflared's 502 or Cloudflare's 52x/530 in
  // front of a Hosted Studio whose UI is restarting) means it isn't. Studio's own 5xx always carry its JSON (a `why`,
  // `error`, `ok`, `outcome` or `kind`); Cloudflare's edge 502 is JSON too, but its problem shape ({type, title, status, detail}) carries
  // none of them, so it counts as unreached.
  const studioAnswer = body !== null && typeof body === "object" && (typeof body.why === "string" || typeof body.error === "string"
    || typeof body.ok === "boolean" || typeof body.outcome === "string" || typeof body.kind === "string");
  const unreached = GATEWAY_DOWN.has(res.status) && !studioAnswer;
  noteReach(unreached ? 0 : res.status);
  const signedOut = signedOutBy(res, body);
  if ((signedOut || res.ok) && mine > said) { said = mine; setSignedOut(!!signedOut); }
  const terminalUnavailable = body?.code === 4503 && /^\/api\/studio\/machines\/[^/]+\/agents\/[^/]+\/terminal$/.test(path);
  if (!res.ok) return { ok: false, status: res.status, ...(unreached ? { unreached: true } : {}), ...(signedOut ? { signedOut: true } : {}), ...(terminalUnavailable ? { code: 4503 } : typeof body?.code === "string" && /^[a-z_]{1,40}$/.test(body.code) ? { code: body.code } : {}), ...(typeof body?.outcome === "string" ? { outcome: body.outcome } : {}), ...(body?.terminal === true ? { terminal: true } : {}), ...(body?.waiting === true ? { waiting: true } : {}), ...(body?.asleep === true ? { asleep: true } : {}), ...(body?.cantWake === true ? { cantWake: true } : {}), ...(body?.update === true ? { update: true } : {}), ...(body?.asleep === true && typeof body?.about === "string" && body.about.length <= 4000 ? { about: body.about } : {}), ...(body?.unknown === true ? { unknown: true } : {}), ...(body?.unreachable === true ? { unreachable: true } : {}), ...(typeof body?.kind === "string" && /^[a-z_]{1,40}$/.test(body.kind) ? { kind: body.kind } : {}), ...(typeof body?.reason === "string" && /^[a-z_-]{1,40}$/.test(body.reason) ? { reason: body.reason } : {}),
    // A refused write's own account of the item as it is now: Needs you's 409 'changed' carries the closed item (so the page can tell this
    // answer having landed from someone else's), where it was already answered, what happened next on another machine, and whether part
    // of a multi-part answer was taken. Dropping them made every such answer read "isn't waiting on you any more".
    ...(isObj(body?.item) ? { item: body.item } : {}), ...(isObj(body?.already) ? { already: body.already } : {}), ...(isObj(body?.next) ? { next: body.next } : {}),
    ...(body?.partlySent === true ? { partlySent: true } : {}),
    // A send the agent's typing guard holds (the host's 409 held): whether Core types it by itself once the agent's input clears, and the
    // held message's id for Cancel. The held route's answers: it already went, it was let go, a request that may have been filed. Dropped
    // here, the page never showed the held bubble.
    ...(body?.held === true ? { held: true } : {}), ...(body?.waits === true ? { waits: true } : {}),
    ...(typeof body?.heldId === "string" && /^guard-send-[A-Za-z0-9-]{8,80}$/.test(body.heldId) ? { heldId: body.heldId } : {}),
    ...(body?.went === true ? { went: true } : {}), ...(body?.retired === true ? { retired: true } : {}), ...(body?.unknown === true ? { unknown: true } : {}),
    // Why it's held (Core's reason code: a half-typed message, an input OpenRig couldn't read, behind an earlier one), and a Cancel that found
    // it already sent as a queue request (converted) or already taken off (taken).
    ...(body?.held === true && typeof body?.code === "string" && /^[a-z_]{1,60}$/.test(body.code) ? { code: body.code } : {}),
    ...(body?.converted === true ? { converted: true } : {}), ...(body?.taken === true ? { taken: true } : {}),
    ...(body?.onWay === true ? { onWay: true } : {}),
    // The line a held message carried before its words (an item, file or proposal it's about), so a queue request keeps it.
    ...(body?.held === true && typeof body?.about === "string" && body.about.length <= 4000 ? { about: body.about } : {}),
    // A retry that finds its answer already in (Needs you's 409 for a closed item holding it) carries the first send's receipt: where the answer
    // went, and how. Dropped here, the card lost its "Sent to … to judge." line.
    ...(typeof body?.sentTo === "string" ? { sentTo: body.sentTo } : {}), ...(body?.passedOn === true ? { passedOn: true } : {}),
    ...(body?.toConversation === true ? { toConversation: true } : {}), ...(body?.notNotified === true ? { notNotified: true } : {}),
    // A notes save Core never answered (it may have landed), or one refused because the notes changed: What I bring you reads each.
    // Dropped here, a save that landed read as someone else's newer notes.
    ...(body?.unconfirmed === true ? { unconfirmed: true } : {}), ...(body?.stale === true ? { stale: true } : {}),
    // A retried Accept on a context repair: Core's outcome (Fixed, Not fixed yet, Not applied). Dropped here, the card read a plain "Answered".
    ...(isObj(body?.repair) ? { repair: body.repair } : {}),
    // A preview's open that can't go ahead (not set up, not reachable from here, its worktree gone): the preview's own card, and whether it
    // opens from where the page is (with the command that shares it, on the tailnet). Dropped here, the page only said "no such preview".
    ...(isObj(body?.preview) ? { preview: body.preview } : {}), ...(isObj(body?.here) ? { here: body.here } : {}),
    // A pick that reached a seat's permission prompt after it ended (Needs you's 409 'ended'): the seat whose terminal may still take it, so
    // the line links it. Dropped here, the page said "answer in its terminal." with no link.
    ...(typeof body?.terminalOf === "string" && /^[^\s@/]{1,128}@[^\s@/]{1,128}$/.test(body.terminalOf) ? { terminalOf: body.terminalOf } : {}),
    why: body?.why ?? body?.error ?? "This couldn't be loaded right now." };   // the status stays in .status, never the words
  return body ?? { ok: true };
}
