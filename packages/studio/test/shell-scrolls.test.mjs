// Back used to restore the story but reset its scroll to the top:
// the main area's scroll is kept per address for this tab and put back only when Back or Forward brings that address again.
// render()'s own `scrolls` hid the module's store, so every Back threw mid-draw; the source match below didn't run it.
// Now render's actual lines are run on the Back path, and render may never declare the store's names.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createScrolls, createBackRestore } from "../web/shell/scrolls.mjs";

const memory = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), m }; };
const SRC = fs.readFileSync(new URL("../web/shell/app.mjs", import.meta.url), "utf8");

test("an address keeps its scroll; 0 forgets it; the newest addresses are kept up to the cap", () => {
  const st = memory(), s = createScrolls({ storage: st, cap: 3 });
  s.save("/home/2026-12-05/posts/fernwood", 380.4);
  assert.equal(s.at("/home/2026-12-05/posts/fernwood"), 380);
  assert.equal(s.at("/work/item/x"), 0, "a page never scrolled starts at the top");
  s.save("/home/2026-12-05/posts/fernwood", 0);
  assert.equal(s.at("/home/2026-12-05/posts/fernwood"), 0);
  for (const [u, t] of [["/a", 1], ["/b", 2], ["/c", 3], ["/d", 4]]) s.save(u, t);
  assert.deepEqual([s.at("/a"), s.at("/b"), s.at("/c"), s.at("/d")], [0, 2, 3, 4], "past the cap, the oldest goes");
});

test("storage that can't be used just means nothing is restored", () => {
  const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
  const s = createScrolls({ storage: broken });
  s.save("/x", 100);
  assert.equal(s.at("/x"), 0);
  assert.equal(createScrolls({ storage: null }).at("/x"), 0);
});

test("Back's restore: armed by Back or Forward, taken once by the next full draw for its address; never by a push or a soft redraw", () => {
  const store = createScrolls({ storage: memory() }), back = createBackRestore({ store });
  store.save("/home/2026-12-05/posts/fernwood", 380);
  assert.equal(back.take("/home/2026-12-05/posts/fernwood", false), 0, "a push: a new visit starts at the top");
  back.arm();
  assert.equal(back.take("/home/2026-12-05/posts/fernwood", true), 0, "a soft redraw doesn't take it");
  assert.equal(back.take("/home/2026-12-05/posts/fernwood", false), 380, "Back: the same place");
  assert.equal(back.take("/home/2026-12-05/posts/fernwood", false), 0, "once");
  assert.equal(createBackRestore({ store, armed: true }).take("/home/2026-12-05/posts/fernwood", false), 380, "a document Back reloaded");
});

test("render's own lines on the Back path run without throwing and put the scroll back after the draw", async () => {
  const lines = SRC.split("\n");
  const decl = lines.find((l) => /const scrolls = soft \?/.test(l)).trim();
  const at = lines.findIndex((l) => /const backTop = backRestore\.take\(/.test(l));
  assert.ok(at > 0, "render takes Back's scroll from backRestore");
  const restore = lines.slice(at, at + 5).join("\n");
  const store = createScrolls({ storage: memory() }); store.save("/home/2026-12-05/posts/fernwood", 380);
  const backRestore = createBackRestore({ store }); backRestore.arm();
  const main = { scrollTop: 0 };
  const run = new Function("backRestore", "main", `return (async () => {
    const soft = false, app = { querySelectorAll: () => [], querySelector: () => main }, location = { pathname: "/home/2026-12-05/posts/fernwood", search: "" };
    const drawn = Promise.resolve(), signal = { aborted: false }, requestAnimationFrame = (f) => f();
    ${decl}
    ${restore}
    await drawn; await null; return main.scrollTop;
  })();`);
  assert.equal(await run(backRestore, main), 380);
});

test("the shell: saved before a push and as the page is left; armed on popstate; render never declares the store's names", () => {
  assert.match(SRC, /if \(!replace\) saveScroll\(\);/, "go(): before a push, never on an in-place swap");
  assert.match(SRC, /addEventListener\("pagehide", saveScroll\);/, "a frame's link loads a new document: saved as this one goes");
  // Back to a page arms the scroll restore and draws it; Back that only closes or opens a reading draws the drawer alone.
  assert.match(SRC, /addEventListener\("popstate", \(\) => \{ if \(S\.page && S\.page === pageOf\(location\.href\)\) \{ drawDrawer\(shell\(\), parse\(\)\.peek\); return; \} backRestore\.arm\(\); render\(\); \}\);/);
  assert.match(SRC, /getEntriesByType\("navigation"\)\[0\]\?\.type === "back_forward"/, "a document Back reloaded restores too");
  const body = SRC.slice(SRC.indexOf("export async function render("));
  const end = body.indexOf("\n}\n");
  const renderSrc = body.slice(0, end);
  assert.doesNotMatch(renderSrc, /\b(?:const|let|var)\s+(?:backScrollStore|backRestore)\b/, "render must not hide the module's store");
  assert.equal((SRC.match(/\bconst backScrollStore\b/g) ?? []).length, 1);
});
