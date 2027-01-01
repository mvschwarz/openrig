// The reading drawer: a file being read says so; a plain click outside closes it; a redraw never replays its opening.
import test from "node:test"; import assert from "node:assert/strict";
import fs from "node:fs";
const app = fs.readFileSync(new URL("../web/shell/app.mjs", import.meta.url), "utf8");
const files = fs.readFileSync(new URL("../web/places/files/index.mjs", import.meta.url), "utf8");

test("a file in the drawer shows the kit's waiting mark while it's read, never an empty page", () => {
  // Fixed words (Files' trusted() rule): the file's name is already in the drawer's head.
  assert.match(files, /<div id="pv">\$\{trusted\(waiting\("Reading the file…"\)\)\}<\/div>/);
  assert.match(files, /function draw\(el, tpl\) \{ if \(slots\.get\(el\)\?\.parentNode !== el\) slots\.set\(el, mount\(el\)\)/, "the file's own draw replaces it (mount clears the slot)");
});

test("a plain click outside the drawer closes it; a link, button or field inside the page does its own thing", () => {
  const src = app.slice(app.indexOf("export const closesDrawer"), app.indexOf("document.addEventListener(\"or-drawer-close\""));
  const closesDrawer = new Function(`${src.replace("export const closesDrawer", "const closesDrawer").split("document.addEventListener")[0]}; return closesDrawer;`)();
  const el = (inside) => ({ closest: (sel) => (inside.some((x) => sel.includes(x)) ? {} : null) });
  assert.equal(closesDrawer(el([])), true, "the page's background");
  assert.equal(closesDrawer(el(["or-drawer"])), false, "inside the drawer");
  for (const c of ["a[href]", "button", "input", "summary", "[role=\"button\"]"]) assert.equal(closesDrawer(el([c])), false, c);
  assert.equal(closesDrawer(null), false);
  assert.match(app, /const peek = parse\(\)\.peek;\s*if \(!peek \|\| sideBySide\(peek\) \|\| e\.defaultPrevented \|\| e\.button !== 0 \|\| !closesDrawer\(e\.target\)\) return;\s*go\(withPeek\(null\), \{ replace: true \}\);/);
});

test("a side-by-side view (an agent's chat beside an app) isn't closed by a click on the page: only its ✕ or Esc closes it", async () => {
  const line = app.match(/const sideBySide = [^\n]+/)?.[0];
  assert.ok(line, "the shell knows a side-by-side kind");
  const apps = (await import("../web/places/apps/index.mjs")).default, other = { peekKinds: ["decision"] };
  const R = { peekPlace: (k) => (apps.peekKinds.includes(k) ? apps : k === "decision" ? other : null) };
  const sideBySide = new Function("R", `${line}; return sideBySide;`)(R);
  assert.equal(sideBySide({ kind: "app-agent", ref: "keeper@team" }), true, "the chat beside an app: drawing a mark or clicking its header leaves it open");
  assert.equal(sideBySide({ kind: "app-about", ref: "board" }), false, "an app's About is a reading: a click outside closes it, as before");
  assert.equal(sideBySide({ kind: "decision", ref: "d1" }), false);
  assert.equal(sideBySide({ file: { root: "work", path: "a.md" } }), false);
  assert.equal(sideBySide(null), false);
  // Esc (from the page, and from inside the drawer) and ✕ still close it.
  assert.match(app, /if \(e\.key === "Escape" && parse\(\)\.peek && !e\.defaultPrevented && !e\.target\?\.closest\?\.\("or-drawer"\)\) \{ e\.preventDefault\(\); go\(withPeek\(null\), \{ replace: true \}\); \}/);
  assert.match(app, /if \(t\.id === "vx"\) \{ go\(withPeek\(null\), \{ replace: true \}\); return; \}/);
});

test("the same reading already open stays as it is across a redraw: no second opening, read again only if its read didn't finish", () => {
  assert.match(app, /const same = !!peek && !!old\?\.isOpen && old\.dataset\.peek === key && \(old\.dataset\.page \?\? ""\) === besidePage;/);
  assert.match(app, /if \(!same\) \{\s*if \(old\?\.isOpen && !peek\)/);
  assert.match(app, /if \(owner && !\(same && dr\.dataset\.loaded === key\)\)/);
  assert.match(app, /if \(!same\) requestAnimationFrame\(\(\) => \{ if \(!signal\.aborted\) dr\.open\?\.\(\); \}\);/);
  const peekKey = new Function(`${app.match(/const peekKey = [^\n]+/)[0]}; return peekKey;`)();
  assert.equal(peekKey({ file: { root: "work", path: "m/NOTES.md" } }), "file:work:m/NOTES.md");
  assert.equal(peekKey({ kind: "decision", ref: "d1" }), "decision:d1"); assert.equal(peekKey(null), "");
});

test("opening or closing a reading changes only the drawer: the page and its sidebar aren't drawn again", () => {
  assert.match(app, /const was = location\.pathname \+ location\.search;\s*history\[replace \? "replaceState" : "pushState"\]/, "go() notes the address before it changes");
  assert.match(app, /if \(S\.page && S\.page === pageOf\(location\.href\) && location\.pathname \+ location\.search !== was\) \{ drawDrawer\(shell\(\), n\.peek\); return; \}/,
    "go(): a peek-only change draws the drawer alone; the same address again draws the page (a terminal's Type, a Reconnect)");
  assert.match(app, /addEventListener\("popstate", \(\) => \{ if \(S\.page && S\.page === pageOf\(location\.href\)\) \{ drawDrawer\(shell\(\), parse\(\)\.peek\); return; \}/, "Back and Forward too");
  assert.match(app, /S\.page = pageOf\(location\.href\);\s*drawDrawer\(sh, peek\);/, "a page render records its page and draws the drawer");
  const pageOf = new Function("location", `${app.match(/const pageOf = [^\n]+/)[0]}; return pageOf;`)({ origin: "http://x" });
  assert.equal(pageOf("http://x/work/mission/m?project=p&peek=file%3Awork%3Aa"), "/work/mission/m?project=p");
  assert.equal(pageOf("http://x/work/mission/m?project=p"), "/work/mission/m?project=p");
  assert.equal(pageOf("http://x/work/project/p?as=agents&live=1"), pageOf("http://x/work/project/p?live=1&as=agents&peek=live-slice%3Ap%2Fm%2Fs"), "the same page keeps its replay when link generation reorders different keys");
  assert.notEqual(pageOf("http://x/work?tag=a&tag=b"), pageOf("http://x/work?tag=b&tag=a"), "repeated values keep their order and meaning");
  assert.notEqual(pageOf("http://x/work?filter=a"), pageOf("http://x/work?filter=b"), "other query state stays part of page identity");
});
test("a page redraw never stops the same reading half way (a slow file can't stay empty)", () => {
  assert.match(app, /if \(peek && cur\?\.isOpen && cur\.dataset\.peek === k && S\.peekKey === k && \(cur\.dataset\.page \?\? ""\) === besidePage\) return;/);
  assert.match(app, /S\.peekCtrl\?\.abort\(\); S\.peekCtrl = new AbortController\(\); const signal = S\.peekCtrl\.signal;/, "the reading's own abort, not the page's");
});
test("a link whose own handler took the click isn't followed too (a card opened its reading, then the page went to Files)", () => {
  assert.match(app, /if \(t\.tagName === "A" && !e\.defaultPrevented && t\.dataset\.networkLink === undefined\) \{\s*const h = t\.getAttribute\("href"\)/);
});

// A side-by-side drawer (an agent's chat beside an app) belongs to the page beside it too: Back to the same chat beside another app draws
// it again, so its return label ("‹ <app>") names the app now under it, never the one before.
test("a side-by-side drawer is the same one only beside the same page: its return label follows the app under it", () => {
  const app = fs.readFileSync(new URL("../web/shell/app.mjs", import.meta.url), "utf8");
  assert.match(app, /const besidePage = sideBySide\(peek\) \? location\.pathname : "";/, "a side-by-side peek is keyed by the page beside it");
  assert.match(app, /cur\.dataset\.peek === k && S\.peekKey === k && \(cur\.dataset\.page \?\? ""\) === besidePage\) return;/, "the early same-reading guard checks it");
  assert.match(app, /old\.dataset\.peek === key && \(old\.dataset\.page \?\? ""\) === besidePage;/, "and so does the redraw's");
  assert.match(app, /dr\.dataset\.page = besidePage;/);
});
