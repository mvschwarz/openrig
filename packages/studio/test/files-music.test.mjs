// Files' music: a folder of songs plays straight through in one kept player (web/places/files/player.mjs). When a song ends the next one
// plays, Next and Previous step through the folder in its order, Play all starts from its first song, and the lock screen's skip buttons
// (Media Session) follow the same list. A song is the audio kind. Run with a stand-in document and Media Session; invented songs only.
import test from "node:test";
import assert from "node:assert/strict";

const el = () => {
  const l = {};
  return { style: {}, dataset: {}, children: [], hidden: false, isConnected: true, ended: false, src: "", attrs: {},
    addEventListener(t, f) { (l[t] ??= []).push(f); }, fire(t) { for (const f of l[t] ?? []) f(); },
    setAttribute(k, v) { this.attrs[k] = v; }, appendChild(c) { this.children.push(c); return c; }, replaceChildren(...c) { this.children = c; },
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
