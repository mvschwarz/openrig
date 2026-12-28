// @ts-check
// Files' music: one <audio> element kept across file pages, so a folder of songs plays straight through. When a song ends, the next one
// in the folder plays (the folder's own order, as its page lists it); Next and Previous step through it; and on a phone the lock screen
// shows the song with its own skip buttons (Media Session), which follow the same order.
// Moving to another song is a page change, so its address, tab title and header follow it. The same element carries the sound over: it
// gets the new song and plays before the page is drawn, and waits in the document (parked) while the page is redrawn, so it never stops,
// even with the phone locked. On iPhone the element is unlocked by the first tap on play, so later songs need no tap.
// Every redraw of the page (a soft one too) aborts the view first and then rebuilds it, so on that abort the element is parked at once while
// the address still shows its song (the same page drawn again, or the next song), and it never leaves the document. Leaving the song (another
// page, the quick look closed) stops the music and clears the lock screen's buttons, also while it waits parked with no view holding it. Should a removal ever pause it anyway, the same song
// shown again plays on.

/** @typedef {{ root: string, path: string, name: string }} Track */

export const MUSIC_WORDS = {
  next: "Next",
  previous: "Previous",
  playInstead: "Play this song instead",
  /** Its accessible name: the visible words first, then which song plays. @param {string} song */
  playInsteadName: (song) => `Play this song instead: ${song}`,
  playAll: "Play all",
  /** @param {number} n @param {number} m @param {string} folder */
  place: (n, m, folder) => `${n} of ${m} in ${folder}`,
};

const keyOf = (/** @type {{ root: string, path: string }} */ t) => `${t.root}\u0000${t.path}`;
/** @type {{ el: HTMLAudioElement | null, park: HTMLElement | null, cur: string, name: string, folder: string, list: Track[],
 *  urlOf: (t: Track) => string, go: (t: Track) => void, resume: boolean, gone: boolean }} */
const S = { el: null, park: null, cur: "", name: "", folder: "", list: [], urlOf: () => "", go: () => {}, resume: false, gone: false };
/** While the element waits parked, with no view holding it: the address is checked every PARK_CHECK_MS, and the song stops once it isn't
 *  shown (the person left before a view took it over, or the quick look it played beside was closed). */
export const PARK_CHECK_MS = 500;
/** @type {ReturnType<typeof setInterval> | null} */
let watch = null;
/** The view that holds the element now, told when another view takes it (its Next and Previous go: they'd step a song it no longer has). */
/** @type {{ slot: HTMLElement, taken?: () => void, signal?: AbortSignal } | null} */
let holder = null;
/** Every live song view, by its slot: its song, and how it opens the next one. When the view holding the player goes while another view still
 *  shows the same song (a quick look closed over its own song's page), the player goes back to that view, with its Next. */
const views = new Map();
const liveView = (/** @type {any} */ v, /** @type {HTMLElement} */ slot) => !!v && slot.isConnected !== false && !v.signal?.aborted;
const unwatch = () => { if (watch) { clearInterval(watch); watch = null; } };

/** iPhone: a page's sound plays through the silent switch only as "playback". Set before anything plays. */
function playback() {
  try { const s = /** @type {any} */ (globalThis.navigator)?.audioSession; if (s && s.type !== "playback") s.type = "playback"; } catch { /* not this browser */ }
}

function element() {
  if (S.el) return S.el;
  playback();
  const a = document.createElement("audio");
  a.controls = true; a.preload = "metadata"; a.style.cssText = "width:100%;max-width:480px";
  // A song that ends: the next in the folder, if there is one. The last song ends the folder.
  a.addEventListener("ended", () => { step(1); });
  // A play event that arrives while the element is paused is a stale one (queued before a stop): it never rebuilds a stopped song's lock screen.
  a.addEventListener("play", () => { if (a.paused) return; playback(); session(); S.resume = false; S.gone = false; playState("playing"); });
  // Paused by being taken out of the document while it played (not by the person): played on when the same song is shown again.
  // A song left (left() below) stays "none": its own pause event comes a moment later and mustn't put a play button back.
  // Its own pause after left() isn't a removal either: a song left waits for a tap when it's opened again.
  a.addEventListener("pause", () => { if (!a.isConnected && !a.ended && !S.gone) S.resume = true; if (!S.gone) playState("paused"); });
  S.el = a;
  return a;
}

/** Where the element waits while a page is redrawn: in the document, so it keeps playing (a media element taken out of the document
 *  stops). */
function park() {
  if (!S.el) return;
  if (!S.park?.isConnected) { const d = document.createElement("div"); d.hidden = true; d.dataset.filesMusicPark = ""; document.body.appendChild(d); S.park = d; }
  S.park.appendChild(S.el);
  if (!watch) watch = setInterval(() => { if (!S.el || S.el.parentNode !== S.park) unwatch(); else if (!shown(S.cur)) stop(); }, PARK_CHECK_MS);
}

const at = () => S.list.findIndex((t) => keyOf(t) === S.cur);
/** The lock screen's play state (Media Session): iPhone's play/pause there follows it more reliably when it's set. */
function playState(/** @type {"playing" | "paused" | "none"} */ v) {
  try { const ms = /** @type {any} */ (globalThis.navigator)?.mediaSession; if (ms) ms.playbackState = v; } catch { /* not supported */ }
}

/** Load a song into the element and play it; then show its page. The element plays first, so the sound goes on while the page is drawn. */
function playTrack(/** @type {Track} */ t) {
  const a = element();
  // Play all on the song a view already shows (its quick look open beside the folder): that view keeps the element, its controls and
  // its cleanup; the shell doesn't draw the same song again.
  const held = keyOf(t) === S.cur && !!a.parentNode && a.parentNode !== S.park && a.isConnected;
  S.cur = keyOf(t); S.name = t.name;
  if (!held) a.src = S.urlOf(t);
  a.setAttribute("aria-label", t.name);
  playback();
  void a.play().catch(() => { /* the browser wants a tap: the page shows the player */ });
  session();
  if (!held) park();
  S.go(t);
}

/** The next (1) or previous (-1) song in the folder; false at either end. */
export function step(/** @type {number} */ d) {
  const t = S.list[at() + d];
  if (at() < 0 || !t) return false;
  playTrack(t);
  return true;
}

/** The lock screen's song and its skip buttons (Media Session), from the same list Next and Previous use. */
function session() {
  const ms = /** @type {any} */ (globalThis.navigator)?.mediaSession;
  if (!ms || !S.cur) return;
  try { ms.metadata = new /** @type {any} */ (globalThis).MediaMetadata({ title: S.name.replace(/\.[^.]+$/, ""), album: S.folder }); } catch { /* no metadata here */ }
  const i = at();
  try { ms.setActionHandler("nexttrack", i >= 0 && i < S.list.length - 1 ? () => step(1) : null); } catch { /* not supported */ }
  try { ms.setActionHandler("previoustrack", i > 0 ? () => step(-1) : null); } catch { /* not supported */ }
}

/** Does the address now show this song (its page, or the quick look beside its folder)? The shell has set the new address before it
 *  aborts the old view. */
function shown(/** @type {string} */ k) {
  try {
    const u = new URL(globalThis.location.href);
    const segs = u.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (segs[0] === "files" && keyOf({ root: segs[1] ?? "", path: segs.slice(2).join("/") }) === k) return true;
    const pk = u.searchParams.get("peek") ?? "";
    return pk.startsWith("file:") && (() => { const f = pk.slice(5).split(":"), r = f[0] === "m" && f.length >= 4 ? 3 : 1;
      return keyOf({ root: f.slice(0, r).join(":"), path: f.slice(r).join(":") }) === k; })();
  } catch { return false; }
}

/** The view showing the player went away: parked if its song is still shown (a redraw, or the next song's page), else stopped. */
function left(/** @type {HTMLElement} */ slot) {
  const a = S.el; if (!a || !slot.contains(a)) return;
  if (shown(S.cur)) {
    // Another live view of this same song (its page, under the quick look that just closed): the player goes back there, never parked unseen.
    for (const [s, v] of views) if (s !== slot && v.key === S.cur && liveView(v, s)) {
      s.replaceChildren(a); holder = { slot: s, taken: v.taken, signal: v.signal }; S.go = v.go; S.urlOf = v.urlOf; unwatch(); v.gained?.(); return;
    }
    park(); return;
  }
  stop();
}

/** The song left: paused, and the lock screen's song and skip buttons cleared. */
function stop() {
  unwatch();
  const a = S.el; if (!a) return;
  a.pause(); S.resume = false; S.gone = true; playState("none");
  const ms = /** @type {any} */ (globalThis.navigator)?.mediaSession;
  if (ms) { try { ms.metadata = null; ms.setActionHandler("nexttrack", null); ms.setActionHandler("previoustrack", null); } catch { /* not supported */ } }
}

/** Is this the song the player has now? A view's late folder read, or its Next and Previous, act only for the current song. */
export const isCurrent = (/** @type {{ root: string, path: string }} */ t) => keyOf(t) === S.cur;

/**
 * A song's page: the player for it, in slot. The element is the one kept across pages: the same song carries on as it was (playing or
 * not); another song starts when opened by a tap, while that tap's activation is still live. Without a tap (a reload or a link
 * opened directly), it only loads. Returns the element, or null when another song plays in another live view and this is a redraw, not a
 * tap: the slot then offers Play this song instead.
 * @param {HTMLElement} slot @param {{ track: Track, url: string, urlOf: (t: Track) => string, go: (t: Track) => void, signal?: AbortSignal, taken?: () => void, gained?: () => void, tapped?: boolean }} o
 *   gained: the view's own queue step, run when it gets the player later (a tap on Play this song instead, a hand-back); tapped: a click, so no
 *   browser tap flag is asked
 */
export function attachPlayer(slot, { track, url, urlOf, go, signal, taken, gained, tapped = false }) {
  views.set(slot, { key: keyOf(track), go, urlOf, taken, gained, signal });
  signal?.addEventListener("abort", () => { if (views.get(slot)?.signal === signal) views.delete(slot); }, { once: true });
  // Another song plays in another live view (a quick look beside this page): a redraw of this view doesn't take it. Only a tap does (the
  // person chose this song): "Play this song instead".
  if (!tapped && S.cur && S.cur !== keyOf(track) && holder && holder.slot !== slot && liveView(holder, holder.slot) && !globalThis.navigator?.userActivation?.isActive) {
    const b = document.createElement("button");
    b.className = "or-btn small"; b.type = "button"; b.dataset.musicPlayInstead = ""; b.textContent = MUSIC_WORDS.playInstead;
    b.setAttribute("aria-label", MUSIC_WORDS.playInsteadName(track.name.replace(/\.[^.]+$/, "")));
    // A click is a tap (whatever the browser's own tap flag says): this view takes the player, then its folder's queue and steps (gained).
    b.addEventListener("click", () => { if (attachPlayer(slot, { track, url, urlOf, go, signal, taken, gained, tapped: true })) gained?.(); });
    slot.replaceChildren(b);
    return null;
  }
  const a = element();
  if (holder && holder.slot !== slot) holder.taken?.();
  holder = { slot, taken, signal };
  S.urlOf = urlOf; S.go = go;
  const same = S.cur === keyOf(track);
  if (!same) { S.cur = keyOf(track); S.name = track.name; S.resume = false; a.src = url; a.setAttribute("aria-label", track.name); }
  slot.replaceChildren(a);
  unwatch();
  if (!same && (tapped || globalThis.navigator?.userActivation?.isActive)) {
    playback();
    void a.play().catch(() => { /* the browser wants another tap: the page shows the player */ });
  }
  if (same && S.resume) { S.resume = false; void a.play().catch(() => { /* a tap plays it */ }); }
  signal?.addEventListener("abort", () => left(slot), { once: true });
  session();
  return a;
}

/** The folder's songs, in its order, once its listing is read; and the folder's name for the lock screen. */
export function setQueue(/** @type {Track[]} */ list, /** @type {string} */ folder, /** @type {{ root: string, path: string } | undefined} */ forTrack = undefined) {
  // A view's folder read that lands after another view took the player (the page beside a quick look) leaves the queue as it is.
  if (forTrack && !isCurrent(forTrack)) return false;
  S.list = list; S.folder = folder;
  session();
  return true;
}

/** A view's Next or Previous: steps only while that view's song is the one playing, else does nothing. */
export const stepFor = (/** @type {{ root: string, path: string }} */ t, /** @type {number} */ d) => isCurrent(t) && step(d);

/** Where the current song sits in its folder ({ n, m }), or null when it isn't in the list read. */
export function placeOf(/** @type {{ root: string, path: string }} */ t) {
  const i = S.list.findIndex((x) => keyOf(x) === keyOf(t));
  return i < 0 ? null : { n: i + 1, m: S.list.length, first: i === 0, last: i === S.list.length - 1 };
}

/** A folder's Play all: its first song, started by this tap (so iPhone lets it play), then its page. */
export function playAll(/** @type {Track[]} */ list, /** @type {string} */ folder, /** @type {(t: Track) => string} */ urlOf, /** @type {(t: Track) => void} */ go) {
  if (!list.length) return;
  S.list = list; S.folder = folder; S.urlOf = urlOf; S.go = go;
  playTrack(list[0]);
}

/** For tests: forget the kept element and its state. */
export function _resetPlayer() {
  unwatch(); holder = null; views.clear(); S.el?.pause?.(); S.el?.remove?.(); S.park?.remove?.();
  Object.assign(S, { el: null, park: null, cur: "", name: "", folder: "", list: [], urlOf: () => "", go: () => {}, resume: false, gone: false });
}
