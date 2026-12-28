// Files' music: a folder of songs plays straight through in one kept player (web/places/files/player.mjs). When a song ends the next one
// plays, Next and Previous step through the folder in its order, Play all starts from its first song, and the lock screen's skip buttons
// (Media Session) follow the same list. A song is the audio kind. Run with a stand-in document and Media Session; invented songs only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const take = (c, to) => { const was = c.parentNode; if (was && was !== to) was.children = was.children.filter((x) => x !== c); c.parentNode = to; };
const el = () => {
  const l = {};
  return { style: {}, dataset: {}, children: [], parentNode: null, hidden: false, isConnected: true, ended: false, src: "", attrs: {},
    addEventListener(t, f) { (l[t] ??= []).push(f); }, fire(t) { for (const f of l[t] ?? []) f(); },
    // A child has one parent: appending or replacing moves it there, out of where it was (as in a browser).
    setAttribute(k, v) { this.attrs[k] = v; },
    appendChild(c) { take(c, this); this.children.push(c); return c; }, replaceChildren(...c) { for (const x of this.children) x.parentNode = null; this.children = []; for (const x of c) take(x, this); this.children = c; },
    contains(c) { return this.children.includes(c); }, play() { this.playing = true; return Promise.resolve(); }, pause() { this.playing = false; }, remove() {} };
};
// Files' module (and the template library under it) loads before the stand-in document, which only the player uses.
const { KIND } = await import("../web/places/files/index.mjs");
const handlers = {};
globalThis.document = { createElement: () => el(), body: el() };
// Node has its own navigator (a getter), so the stand-in is defined over it.
Object.defineProperty(globalThis, "navigator", { configurable: true, value: { mediaSession: { setActionHandler(k, f) { handlers[k] = f; }, metadata: null, playbackState: "none" } } });
globalThis.MediaMetadata = class { constructor(o) { Object.assign(this, o); } };
globalThis.location = { href: "http://studio.invalid/files/music/album" };

const P = await import("../web/places/files/player.mjs");
const songs = ["1-dawn.mp3", "2-noon.m4a", "3-dusk.flac"].map((n) => ({ root: "music", path: `album/${n}`, name: n }));

test("a song is the audio kind: mp3, m4a, wav, ogg and flac", () => {
  for (const f of ["a.mp3", "b.m4a", "c.wav", "d.ogg", "e.FLAC"]) assert.equal(KIND(f), "audio", f);
  assert.equal(KIND("f.mp4"), "video"); assert.equal(KIND("g.txt"), "text");
});

test("Play all starts the folder's first song and opens its page; Next and Previous step in its order; the last song ends the folder", () => {
  P._resetPlayer();
  const opened = [];
  P.playAll(songs, "album", (t) => `/raw/${t.path}`, (t) => opened.push(t.name));
  assert.deepEqual(opened, ["1-dawn.mp3"]);
  assert.deepEqual(P.placeOf(songs[0]), { n: 1, m: 3, first: true, last: false });
  assert.equal(P.step(-1), false, "nothing before the first");
  assert.equal(P.step(1), true); assert.deepEqual(opened, ["1-dawn.mp3", "2-noon.m4a"]);
  assert.equal(P.step(1), true); assert.equal(P.step(1), false, "the last song ends the folder");
  assert.deepEqual(opened, ["1-dawn.mp3", "2-noon.m4a", "3-dusk.flac"]);
  assert.deepEqual(P.placeOf(songs[2]), { n: 3, m: 3, first: false, last: true });
});

test("when a song ends, the next one in the folder plays", () => {
  P._resetPlayer();
  const opened = [];
  P.playAll(songs, "album", (t) => `/raw/${t.path}`, (t) => opened.push(t.name));
  // The kept element Play all made waits in the document (parked); its "ended" plays the next song.
  const audio = [...document.body.children].flatMap((d) => d.children ?? []).find((x) => x.attrs?.["aria-label"] === "1-dawn.mp3");
  audio.fire("ended");
  assert.deepEqual(opened, ["1-dawn.mp3", "2-noon.m4a"]);
});

test("the lock screen's skip buttons follow the same list: no previous on the first song, no next on the last", () => {
  P._resetPlayer();
  P.playAll(songs, "album", (t) => `/raw/${t.path}`, () => {});
  assert.equal(handlers.previoustrack, null); assert.equal(typeof handlers.nexttrack, "function");
  assert.equal(navigator.mediaSession.metadata.title, "1-dawn"); assert.equal(navigator.mediaSession.metadata.album, "album");
  P.step(1); P.step(1);
  assert.equal(handlers.nexttrack, null); assert.equal(typeof handlers.previoustrack, "function");
});

test("Files' words for the music: Next, Previous, Play all and where a song sits", () => {
  assert.equal(P.MUSIC_WORDS.playAll, "Play all");
  assert.equal(P.MUSIC_WORDS.place(2, 3, "album"), "2 of 3 in album");
});

// Leaving and redrawing (attachPlayer, left and shown): a song's view is aborted on every redraw. If the address still shows its song, the
// element waits in the document and plays on; if it doesn't, the music stops and the lock screen's buttons are cleared.
const parked = (a) => [...document.body.children].some((d) => d.dataset?.filesMusicPark === "" && d.children.includes(a));
// tap: opened by the person's tap (navigator.userActivation), as a song's page or a quick look is; false: a redraw with no tap.
const opened = (track, url = `/raw/${track.path}`, { tap = true, go = () => {}, gained = undefined } = {}) => {
  const slot = el(), ctrl = new AbortController();
  navigator.userActivation = { isActive: tap };
  const a = P.attachPlayer(slot, { track, url, urlOf: (t) => `/raw/${t.path}`, go, signal: ctrl.signal, gained });
  navigator.userActivation = { isActive: false };
  return { slot, ctrl, a };
};

test("leaving the song stops it: paused, the lock screen's song and skip buttons cleared, its play state none", () => {
  P._resetPlayer();
  globalThis.location.href = "http://studio.invalid/files/music/album/2-noon.m4a";
  const { ctrl, a } = opened(songs[1]);
  P.setQueue(songs, "album");
  a.play(); a.fire("play");
  assert.equal(typeof handlers.nexttrack, "function"); assert.equal(typeof handlers.previoustrack, "function");
  globalThis.location.href = "http://studio.invalid/agents";
  ctrl.abort();
  assert.equal(a.playing, false);
  assert.equal(handlers.nexttrack, null); assert.equal(handlers.previoustrack, null);
  assert.equal(navigator.mediaSession.metadata, null); assert.equal(navigator.mediaSession.playbackState, "none");
  assert.equal(parked(a), false);
});

test("a redraw while the address still shows the song parks it in the document and it plays on: its page, or the quick look beside its folder", () => {
  const far = { root: "m:laptop:music", path: "album/2-noon.m4a", name: "2-noon.m4a" };
  for (const [track, href] of [
    [songs[1], "http://studio.invalid/files/music/album/2-noon.m4a"],
    [songs[1], "http://studio.invalid/files/music/album?peek=file:music:album/2-noon.m4a"],
    [far, "http://studio.invalid/files/m%3Alaptop%3Amusic/album/2-noon.m4a"],
    [far, "http://studio.invalid/files/m%3Alaptop%3Amusic/album?peek=file:m:laptop:music:album/2-noon.m4a"],
  ]) {
    P._resetPlayer();
    globalThis.location.href = href;
    const { ctrl, a } = opened(track);
    a.play(); a.fire("play");
    ctrl.abort();
    assert.equal(parked(a), true, href);
    assert.equal(a.playing, true, href);
    assert.equal(navigator.mediaSession.playbackState, "playing", href);
  }
});

test("the same song attached again keeps its source: the redrawn page takes over the playing element, nothing reloads", () => {
  P._resetPlayer();
  globalThis.location.href = "http://studio.invalid/files/music/album/2-noon.m4a";
  const first = opened(songs[1], "/raw/first");
  first.a.play(); first.a.fire("play");
  first.ctrl.abort();
  const again = opened(songs[1], "/raw/again");
  assert.equal(again.a, first.a, "one element");
  assert.equal(again.a.src, "/raw/first");
  assert.equal(again.a.playing, true);
  assert.deepEqual(again.slot.children, [first.a]);
});

test("parked by a redraw, then left before any view takes it over: within PARK_CHECK_MS it stops and the lock screen is cleared", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  P._resetPlayer();
  globalThis.location.href = "http://studio.invalid/files/music/album/2-noon.m4a";
  const { ctrl, a } = opened(songs[1]);
  P.setQueue(songs, "album");
  a.play(); a.fire("play");
  ctrl.abort();
  assert.equal(parked(a), true);
  t.mock.timers.tick(P.PARK_CHECK_MS);
  assert.equal(a.playing, true, "still its page: plays on while the redraw finishes");
  globalThis.location.href = "http://studio.invalid/agents";
  t.mock.timers.tick(P.PARK_CHECK_MS);
  assert.equal(a.playing, false);
  assert.equal(navigator.mediaSession.metadata, null); assert.equal(handlers.nexttrack, null); assert.equal(navigator.mediaSession.playbackState, "none");
  P._resetPlayer();
});

test("Play all on the song already open in the quick look keeps the player in that view; closing the quick look stops it", () => {
  P._resetPlayer();
  globalThis.location.href = "http://studio.invalid/files/music/album?peek=file:music:album/1-dawn.mp3";
  const { slot, ctrl, a } = opened(songs[0]);
  P.playAll(songs, "album", (x) => `/raw/again/${x.path}`, () => {});
  assert.deepEqual(slot.children, [a], "still in the quick look, with its controls");
  assert.equal(parked(a), false);
  assert.equal(a.src, "/raw/album/1-dawn.mp3", "not reloaded");
  assert.equal(a.playing, true);
  globalThis.location.href = "http://studio.invalid/files/music/album";
  ctrl.abort();
  assert.equal(a.playing, false);
  assert.equal(navigator.mediaSession.metadata, null); assert.equal(navigator.mediaSession.playbackState, "none");
});

test("a view whose song isn't playing any more neither replaces the queue nor steps it", () => {
  P._resetPlayer();
  const other = ["x.mp3", "y.mp3"].map((n) => ({ root: "music", path: `other/${n}`, name: n }));
  const look = opened(other[0]);
  const page = opened(songs[1]);
  assert.equal(page.a, look.a);
  P.setQueue(songs, "album", songs[1]);
  P.setQueue(other, "other", other[0]);   // the quick look's late folder read
  assert.deepEqual(P.placeOf(songs[1]), { n: 2, m: 3, first: false, last: false }, "the page's queue stays");
  assert.equal(navigator.mediaSession.metadata.album, "album");
  assert.equal(P.stepFor(other[0], 1), false, "the quick look's Next does nothing");
  assert.equal(P.stepFor(songs[1], 1), true);
  P._resetPlayer();
});

test("paused by being taken out of the document, the same song shown again plays on; a song that was left waits for a tap", () => {
  P._resetPlayer();
  globalThis.location.href = "http://studio.invalid/files/music/album/2-noon.m4a";
  const first = opened(songs[1]);
  first.a.play(); first.a.fire("play");
  first.a.isConnected = false; first.a.pause(); first.a.fire("pause"); first.a.isConnected = true;
  const again = opened(songs[1]);
  assert.equal(again.a.playing, true, "played on");
  globalThis.location.href = "http://studio.invalid/agents";
  again.ctrl.abort();
  again.a.isConnected = false; again.a.fire("pause"); again.a.isConnected = true;
  globalThis.location.href = "http://studio.invalid/files/music/album/2-noon.m4a";
  const later = opened(songs[1]);
  assert.equal(later.a.playing, false, "waits for a tap");
});

test("another view taking the player tells the view that had it (its Next and Previous go), and only that view", () => {
  P._resetPlayer();
  const other = ["x.mp3", "y.mp3"].map((n) => ({ root: "music", path: `other/${n}`, name: n }));
  const told = [];
  // Each view opened by a tap (the person opened the page, the quick look, the page again).
  const at = (track, who) => { navigator.userActivation = { isActive: true }; const a = P.attachPlayer(el(), { track, url: `/raw/${track.path}`, urlOf: (t) => `/raw/${t.path}`, go: () => {}, taken: () => told.push(who) }); navigator.userActivation = { isActive: false }; return a; };
  at(songs[1], "page");
  assert.deepEqual(told, [], "the first view takes it from nobody");
  at(other[0], "look");
  assert.deepEqual(told, ["page"], "the page lost it to the quick look");
  at(songs[1], "page again");
  assert.deepEqual(told, ["page", "look"], "and the quick look lost it back");
  P._resetPlayer();
});

test("a redraw of the page doesn't take the player from a quick look playing another song; a tap on Play this song instead does", () => {
  P._resetPlayer();
  const other = { root: "music", path: "other/x.mp3", name: "x.mp3" };
  globalThis.location.href = "http://studio.invalid/files/music/album/2-noon.m4a?peek=file:music:other/x.mp3";
  const page = opened(songs[1]);
  const look = opened(other);   // the quick look, opened by a tap: it plays x
  assert.deepEqual(look.slot.children, [look.a]);
  // The page redraws (no tap): its old view goes, a new one attaches for its own song.
  page.ctrl.abort();
  const pageGo = [], gained = [];
  const redrawn = opened(songs[1], undefined, { tap: false, go: (t) => pageGo.push(t.name), gained: () => { gained.push("page"); P.setQueue(songs, "album", songs[1]); } });
  assert.equal(redrawn.a, null, "the redraw didn't take it");
  assert.deepEqual(look.slot.children, [look.a], "the quick look keeps its player");
  assert.equal(look.a.src, "/raw/other/x.mp3", "still playing x");
  const here = redrawn.slot.children[0];
  assert.equal(here.textContent, "Play this song instead");
  assert.equal(here.attrs["aria-label"], "Play this song instead: 2-noon", "its accessible name starts with its visible words, then which song");
  // A click is a tap, even where the browser says nothing of one (no userActivation flag at all).
  look.a.playing = false;
  navigator.userActivation = undefined; here.fire("click"); navigator.userActivation = { isActive: false };
  assert.deepEqual(redrawn.slot.children, [look.a], "a click on it takes it");
  assert.equal(look.a.playing, true, "and plays it at once, with no second tap");
  assert.equal(look.a.src, "/raw/album/2-noon.m4a");
  assert.deepEqual(gained, ["page"], "then the page's own queue and steps");
  P.step(1);
  assert.deepEqual(pageGo, ["3-dusk.flac"], "Next goes on in the page's folder");
});

test("closing a quick look that holds the player over its own song's page gives the player back to the page, with its Next", () => {
  P._resetPlayer();
  const pageGo = [], lookGo = [];
  globalThis.location.href = "http://studio.invalid/files/music/album/2-noon.m4a?peek=file:music:album/2-noon.m4a";
  const gained = [];
  const page = opened(songs[1], undefined, { go: (t) => pageGo.push(t.name), gained: () => gained.push("page") });
  const look = opened(songs[1], undefined, { go: (t) => lookGo.push(t.name) });   // the same song: the quick look takes it
  assert.deepEqual(look.slot.children, [look.a]);
  P.setQueue(songs, "album");
  globalThis.location.href = "http://studio.invalid/files/music/album/2-noon.m4a";   // the quick look closes; the page stays
  look.ctrl.abort();
  assert.deepEqual(page.slot.children, [look.a], "back in the page's own slot, its controls showing");
  assert.deepEqual(gained, ["page"], "and its Next and Previous drawn again (its queue step)");
  assert.equal(parked(look.a), false, "never parked unseen");
  P.step(1);
  assert.deepEqual(pageGo, ["3-dusk.flac"], "Next opens the page's next song");
  assert.deepEqual(lookGo, [], "never the closed quick look's");
});

test("a play event that arrives after the song was stopped never rebuilds its lock screen", () => {
  P._resetPlayer();
  globalThis.location.href = "http://studio.invalid/files/music/album/2-noon.m4a";
  const { ctrl, a } = opened(songs[1]);
  a.play(); a.fire("play");
  globalThis.location.href = "http://studio.invalid/agents";
  ctrl.abort();   // left: stopped, the lock screen cleared
  a.paused = true; a.fire("play");   // a late one, queued before the stop
  assert.equal(navigator.mediaSession.playbackState, "none");
  assert.equal(navigator.mediaSession.metadata, null);
});

test("Files' song view gives the player its own queue step, so a view that gets the player later gets its folder and its steps", () => {
  const src = fs.readFileSync(new URL("../web/places/files/index.mjs", import.meta.url), "utf8");
  assert.match(src, /gained: \(\) => \{ void queueStep\(\); \} \}\);\s*await queueStep\(\);/, "run now, and again when it gets the player");
});

test.after(() => P._resetPlayer());
