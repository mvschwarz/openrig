// open-surface's hash (contract/shell-protocol.md): {t:"open-surface", id, hash} opens that app at a place, its page's fragment. The place is
// '#' then letters, digits and %._~!*'()=&-, at most 1024 characters; anything else is ignored (said once in the console). An app already
// open, or kept, has its frame's fragment moved without a reload.
import test from "node:test";
import assert from "node:assert/strict";
import * as A from "../web/places/apps/index.mjs";
const need = (k) => { assert.equal(typeof A[k], "function", `the place has ${k}`); return A[k]; };
const fragmentOf = (h) => need("fragmentOf")(h), atPlace = (s, p) => need("atPlace")(s, p), placeFrame = (f, s, p) => need("placeFrame")(f, s, p), surfaceTarget = (a, d) => A.surfaceTarget(a, d);
import { page, fakeWin, ORIGIN } from "./apps-frame-harness.mjs";

const FILES = { id: "files", name: "Files", frame: "/surfaces/files.html", archived: false };
const BOARD = { id: "board", name: "Board", frame: "/surfaces/board.html#start", archived: false };
const TAB = { id: "tab", name: "Big view", frame: "/surfaces/tab.html", archived: false, popout: true };

test("the place: '#' then the safe set, at most 1024 characters; anything else is no place", () => {
  for (const ok of ["#", "#open=notes%2Fa.md", "#i=ask-1&x=(y)*!~'_.-", "#" + "a".repeat(1023)]) assert.equal(fragmentOf(ok), ok, ok);
  for (const bad of ["open=x", "#a b", "#<b>", "#a/b", "#a?b", "#a#b", "#" + "a".repeat(1024), "https://x.example/#a", 7, null, undefined]) assert.equal(fragmentOf(bad), null, String(bad));
  assert.equal(atPlace("/surfaces/board.html#start", "#open=x"), "/surfaces/board.html#open=x", "its own fragment is replaced");
  assert.equal(atPlace("/surfaces/files.html", null), "/surfaces/files.html");
});

test("surfaceTarget: a listed app with a safe place carries it; an unsafe place ignores the whole message; no hash is as before", () => {
  const apps = [FILES];
  assert.deepEqual(surfaceTarget(apps, { t: "open-surface", id: "files", hash: "#open=a.md" }), { app: "files", hash: "#open=a.md" });
  assert.deepEqual(surfaceTarget(apps, { t: "open-surface", id: "files" }), { app: "files" });
  assert.match(surfaceTarget(apps, { t: "open-surface", id: "files", hash: "#a b" }).ignored, /isn't a safe fragment/);
  assert.match(surfaceTarget(apps, { t: "open-surface", id: "files", hash: "open=a" }).ignored, /isn't a safe fragment/);
  assert.deepEqual(surfaceTarget(apps, { t: "open-surface", id: "nope", hash: "#a" }), { missing: "nope" });
});

test("placeFrame moves a loaded frame's fragment with replace() and never touches its src; one it can't reach, or still loading, gets the address", () => {
  const f = { src: "/surfaces/files.html", contentWindow: fakeWin(`${ORIGIN}/surfaces/files.html?x=1#old`) };
  placeFrame(f, "/surfaces/files.html", "#open=b.md");
  assert.deepEqual(f.contentWindow.replaced, [`${ORIGIN}/surfaces/files.html?x=1#open=b.md`], "its page as it is now, with the new place");
  assert.equal(f.src, "/surfaces/files.html");
  const other = { src: "https://x.example/", contentWindow: { get location() { throw new Error("cross-origin"); } } };
  placeFrame(other, "https://x.example/#a", "#b"); assert.equal(other.src, "https://x.example/#b");
  const loading = { src: "/surfaces/files.html", contentWindow: fakeWin("about:blank") };
  placeFrame(loading, "/surfaces/files.html", "#c"); assert.equal(loading.src, "/surfaces/files.html#c"); assert.deepEqual(loading.contentWindow.replaced, []);
});

test("to an app not open yet: it opens with its frame at the place", async (t) => {
  const p = page([FILES, BOARD]); t.after(() => p.done());
  await p.open("files");
  p.send(p.frame("Files").contentWindow, { t: "open-surface", id: "board", hash: "#open=plan.md" });
  assert.deepEqual(p.went, [["/apps/board", false]]);
  await p.open("board");
  assert.equal(p.frame("Board").src, "/surfaces/board.html#open=plan.md");
  await p.open("files"); await p.open("board");
  assert.deepEqual(p.frame("Board").contentWindow.replaced, [], "the place was for that one open only");
});

test("to an app kept in the background: its fragment moves, without a reload; to the app on screen: it moves in place", async (t) => {
  const p = page([FILES, BOARD]); t.after(() => p.done());
  await p.open("board"); const board = p.frame("Board");
  await p.open("files"); const files = p.frame("Files");
  p.send(files.contentWindow, { t: "open-surface", id: "board", hash: "#open=b.md" });
  await p.open("board");
  assert.equal(p.frame("Board"), board, "the same frame"); assert.equal(board.src, "/surfaces/board.html#start", "src unchanged: no reload");
  assert.deepEqual(board.contentWindow.replaced, [`${ORIGIN}/surfaces/board.html#open=b.md`]);
  const went = p.went.length;
  p.send(board.contentWindow, { t: "open-surface", id: "board", hash: "#open=c.md" });
  assert.equal(p.went.length, went, "no navigation for the app already on screen");
  assert.deepEqual(board.contentWindow.replaced.at(-1), `${ORIGIN}/surfaces/board.html#open=c.md`);
});

test("an unsafe place: nothing opens, and the console says so once", async (t) => {
  const p = page([FILES, BOARD]); t.after(() => p.done());
  const warned = []; const warn = console.warn; console.warn = (m) => warned.push(String(m)); t.after(() => { console.warn = warn; });
  await p.open("files"); const win = p.frame("Files").contentWindow;
  p.send(win, { t: "open-surface", id: "board", hash: "javascript:alert(1)" });
  p.send(win, { t: "open-surface", id: "board", hash: "#<img>" });
  assert.deepEqual(p.went, []);
  assert.equal(warned.filter((w) => /open-surface ignored: the place isn't a safe fragment/.test(w)).length, 1);
});

test("a popout app opens in a new tab at the place", async (t) => {
  const p = page([FILES, TAB]); t.after(() => p.done());
  await p.open("files");
  p.send(p.frame("Files").contentWindow, { t: "open-surface", id: "tab", hash: "#view=2" });
  assert.deepEqual(p.opened, [["/surfaces/tab.html#view=2", "_blank", "noopener"]]); assert.deepEqual(p.went, []);
});

// A kept frame of this Studio's own path follows a new page fragment: /apps/files#open=b.md after a visit at #open=a.md moves its place
// (a link followed inside Apps, Back or Forward, a typed address). A revisit with the same fragment, or none, leaves it where it is.
test("a kept frame follows the page's new #… (the documented deep link); the same one, or none, leaves it where the person left it", (t) => {
  // The page's own fragment, as the Apps page reads it (location.hash), set here and put back after.
  const had = Object.getOwnPropertyDescriptor(globalThis, "location"), loc = { hash: "#open=a.md", origin: ORIGIN };
  Object.defineProperty(globalThis, "location", { value: loc, configurable: true, writable: true });
  t.after(() => { if (had) Object.defineProperty(globalThis, "location", had); else delete globalThis.location; });
  /** @type {any[]} */ const made = [];
  const stage = { append() {}, remove() {} };
  const st = A.frameStage(/** @type {any} */ (stage), (_a, src) => { const f = { src, hidden: false, remove() {}, contentWindow: fakeWin(`${ORIGIN}${src}`) }; made.push(f); return /** @type {any} */ (f); });
  const first = st.show(FILES);
  assert.equal(first.isNew, true); assert.equal(made[0].src, "/surfaces/files.html#open=a.md", "made at the page's place");
  loc.hash = ""; st.show(TAB); loc.hash = "#open=a.md"; st.show(FILES);
  assert.deepEqual(made[0].contentWindow.replaced, [], "kept, at the same place: not moved");
  loc.hash = "#open=b.md"; st.show(FILES);
  assert.deepEqual(made[0].contentWindow.replaced, [`${ORIGIN}/surfaces/files.html#open=b.md`], "kept, the page at a new place: moved there, without a reload");
  loc.hash = ""; st.show(FILES);
  assert.equal(made[0].contentWindow.replaced.length, 1, "no fragment: left where it is");
  loc.hash = "#open=b.md"; st.show(FILES, "#open=c.md");
  assert.equal(made[0].contentWindow.replaced.at(-1), `${ORIGIN}/surfaces/files.html#open=c.md`, "an asked place wins, and is recorded");
  st.show(FILES);
  assert.equal(made[0].contentWindow.replaced.at(-1), `${ORIGIN}/surfaces/files.html#open=b.md`, "so the page's #… moves it back");
  assert.equal(made.length, 2, "one frame per app throughout (Files and Big view)");
  st.clear();
});
