// A route with no sidebar (ctx.sideless): a place says so any time while its route is shown (Home after its read finds the Press empty), and
// the shell hides the column at wide widths without touching the person's own collapse choice (S.col: «, », ⌘B). While a route has no
// sidebar the toggles do nothing, so the next route with a sidebar opens as the person left it. A call from a route that has ended does
// nothing. The column's rules are web/shell/column.mjs; app.mjs runs the shell on import, so its wiring is checked in its source.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { column } from "../web/shell/column.mjs";

/** The shell's parts as plain objects: the kit shell's attributes, main's classes, and the » button. */
function parts() {
  const attrs = new Set(), classes = new Set(["vmain"]);
  const sh = { toggleAttribute: (/** @type {string} */ n, /** @type {boolean | undefined} */ f) => { const on = f ?? !attrs.has(n); if (on) attrs.add(n); else attrs.delete(n); return on; }, has: (/** @type {string} */ n) => attrs.has(n) };
  const main = { classList: { toggle: (/** @type {string} */ c, /** @type {boolean | undefined} */ f) => { const on = f ?? !classes.has(c); if (on) classes.add(c); else classes.delete(c); return on; }, has: (/** @type {string} */ c) => classes.has(c) } };
  const open = { hidden: true };
  return { sh, main, open, get: () => ({ sh, main, open }) };
}
/** A render, as app.mjs draws one: its route (a soft redraw of the same route keeps what it said), then the column applied. */
const routeOn = (/** @type {any} */ S, /** @type {any} */ c, /** @type {any} */ p, keep = false) => {
  const ac = new AbortController(), sideless = c.route(ac.signal, { keep });
  p.open.hidden = true; c.apply();   // a fresh » is drawn hidden; apply shows it per the column
  return { ac, sideless };
};

test("a place that says its route has no sidebar hides the column (the attribute, no ») while the person's choice stays", () => {
  for (const was of [false, true]) {
    const S = { col: was, sideless: false }, p = parts(), c = column(S, p.get);
    const r = routeOn(S, c, p);
    r.sideless(true);
    assert.equal(p.sh.has("sidebar-collapsed"), true, "the column is hidden");
    assert.equal(p.open.hidden, true, "nothing to show back: no »");
    assert.equal(p.main.classList.has("colpad"), false, "no room kept for »");
    assert.equal(S.col, was, "the person's own choice is untouched");
    r.sideless(false);
    assert.equal(p.sh.has("sidebar-collapsed"), was, "back as the person left it");
    assert.equal(p.open.hidden, !was); assert.equal(p.main.classList.has("colpad"), was);
  }
});

test("the next route (another place) has its column again, per the person's choice", () => {
  const S = { col: true, sideless: false }, p = parts(), c = column(S, p.get);
  const home = routeOn(S, c, p); home.sideless(true);
  home.ac.abort();
  routeOn(S, c, p);
  assert.equal(S.sideless, false, "a new route has a sidebar until it says otherwise");
  assert.equal(p.sh.has("sidebar-collapsed"), true, "the person had it collapsed: still collapsed");
  assert.equal(p.open.hidden, false, "» is there to bring it back");
  const S2 = { col: false, sideless: false }, p2 = parts(), c2 = column(S2, p2.get);
  routeOn(S2, c2, p2).sideless(true);
  routeOn(S2, c2, p2);
  assert.equal(p2.sh.has("sidebar-collapsed"), false, "open, as the person left it");
});

test("⌘B and « (the toggle) on a route with no sidebar change nothing", () => {
  for (const was of [false, true]) {
    const S = { col: was, sideless: false }, p = parts(), c = column(S, p.get);
    routeOn(S, c, p).sideless(true);
    assert.equal(c.toggle(), false); assert.equal(c.toggle(), false);
    assert.equal(S.col, was, "the choice stays"); assert.equal(p.sh.has("sidebar-collapsed"), true); assert.equal(p.open.hidden, true);
  }
  // A route with a sidebar still toggles.
  const S = { col: false, sideless: false }, p = parts(), c = column(S, p.get);
  routeOn(S, c, p);
  assert.equal(c.toggle(), true); assert.equal(S.col, true); assert.equal(p.sh.has("sidebar-collapsed"), true); assert.equal(p.open.hidden, false); assert.equal(p.main.classList.has("colpad"), true);
});

test("a soft redraw of the same route (a background refresh) keeps it hidden, and its new ctx.sideless works; a route change still resets", () => {
  for (const was of [false, true]) {
    const S = { col: was, sideless: false }, p = parts(), c = column(S, p.get);
    const first = routeOn(S, c, p); first.sideless(true);
    first.ac.abort();
    const again = routeOn(S, c, p, true);   // the cache's onChange: render({ soft: true }) of the same route
    assert.equal(S.sideless, true, "no flash: still no sidebar");
    assert.equal(p.sh.has("sidebar-collapsed"), true); assert.equal(p.open.hidden, true); assert.equal(p.main.classList.has("colpad"), false);
    assert.equal(S.col, was);
    first.sideless(false);
    assert.equal(S.sideless, true, "the ended render's call does nothing");
    again.sideless(false);
    assert.equal(p.sh.has("sidebar-collapsed"), was, "the redraw's own call works"); assert.equal(p.open.hidden, !was);
    again.sideless(true);
    again.ac.abort();
    routeOn(S, c, p);   // another route
    assert.equal(S.sideless, false, "a route change resets it"); assert.equal(p.sh.has("sidebar-collapsed"), was);
  }
});

test("a call from a route that has ended does nothing", () => {
  const S = { col: false, sideless: false }, p = parts(), c = column(S, p.get);
  const old = routeOn(S, c, p);
  old.ac.abort();
  routeOn(S, c, p);
  old.sideless(true);
  assert.equal(S.sideless, false); assert.equal(p.sh.has("sidebar-collapsed"), false, "the new route keeps its column");
});

test("the shell's wiring: each render gives its route ctx.sideless, the toggles go through the column, phones keep their rail", () => {
  const app = fs.readFileSync(new URL("../web/shell/app.mjs", import.meta.url), "utf8");
  const render = app.slice(app.indexOf("export async function render("), app.indexOf("// ---------- events ----------"));
  assert.match(render, /const ctx = ctxFor\(place, S\.read\);\n(\s+\/\/[^\n]*\n)*\s+const routeKey = location\.pathname \+ location\.search;\n\s+ctx\.sideless = col\.route\(signal, \{ keep: soft && S\.routeKey === routeKey \}\); S\.routeKey = routeKey;/,
    "before the place draws, on the render's own signal; kept only on a soft redraw of the same route");
  assert.ok(render.indexOf("ctx.sideless = col.route(signal,") < render.indexOf("place.main(mainEl, route, ctx, signal)"));
  // The column, colpad and » come from the column's apply (S.col and S.sideless), after » is drawn, never from S.col alone.
  assert.doesNotMatch(render, /toggleAttribute\("sidebar-collapsed", S\.col\)|colpad" : ""|\$\{S\.col \? "" : "hidden"\}/);
  assert.ok(render.indexOf("col.apply();") > render.indexOf('data-sidebar="show"') && render.indexOf("col.apply();") < render.indexOf("place.main(mainEl, route, ctx, signal)"));
  const toggle = app.slice(app.indexOf("function toggleSidebar("), app.indexOf("// The drawer closed itself"));
  assert.match(toggle, /if \(sh\.hasAttribute\("narrow"\)\) \{ sh\.toggleRail\(\); return; \}\n\s+if \(!col\.toggle\(\)\) return;/, "a phone's rail first, as today; then the column");
  assert.doesNotMatch(toggle, /S\.col = !S\.col/, "only the column flips the choice");
  assert.match(app, /const col = column\(S, \(\) => \(\{ sh: app\.querySelector\(":scope > openrig-shell"\), main: app\.querySelector\("\.vmain"\), open: app\.querySelector\('\[data-sidebar="show"\]'\) \}\)\);/);
  const types = fs.readFileSync(new URL("../web/types.d.ts", import.meta.url), "utf8");
  assert.match(types, /sideless\?\(on: boolean\): void;/);
});

// An agent's chat beside an app (a side-by-side view): the sidebar folds for the app's room while it's open, and the person's own choice
// comes back as it was when it closes.
test("a side-by-side view folds the column while it's open and gives the person's choice back when it closes", () => {
  for (const was of [false, true]) {
    const S = { col: was, sideless: false, held: null }, p = parts(), c = column(S, p.get);
    routeOn(S, c, p);
    assert.equal(typeof c.fold, "function", "the column folds for a side-by-side view");
    c.fold(true);
    assert.equal(p.sh.has("sidebar-collapsed"), true, "folded while the chat is open");
    assert.equal(p.open.hidden, false, "» is there to show it meanwhile"); assert.equal(p.main.classList.has("colpad"), true);
    c.fold(true);   // a redraw while it's open asks again
    c.fold(false);
    assert.equal(S.col, was, "the person's own choice, as it was"); assert.equal(p.sh.has("sidebar-collapsed"), was);
    assert.equal(S.held, null);
    c.fold(false);
    assert.equal(S.col, was, "closing again changes nothing");
  }
  // Shown with » while the chat is open: closing it still gives back the choice from before it opened.
  const S = { col: false, sideless: false, held: null }, p = parts(), c = column(S, p.get);
  routeOn(S, c, p); c.fold(true);
  assert.equal(c.toggle(), true); assert.equal(p.sh.has("sidebar-collapsed"), false, "» shows it while the chat is open");
  c.fold(false);
  assert.equal(S.col, false); assert.equal(p.sh.has("sidebar-collapsed"), false);
});

test("the shell's wiring: the drawer folds the column for a side-by-side kind, and another place drops a held fold", () => {
  const app = fs.readFileSync(new URL("../web/shell/app.mjs", import.meta.url), "utf8");
  assert.match(app, /function drawDrawer\(sh, peek\) \{\n\s+col\.fold\(sideBySide\(peek\)\);/, "every drawer draw, opened, changed or closed");
  assert.match(app, /if \(n\.place\.id !== cur\.place\.id\) \{ S\.col = false; S\.held = null; \}/, "another place opens its sidebar, never Apps' held fold");
});
