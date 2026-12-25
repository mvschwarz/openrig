// An opened app takes the whole main area (on a laptop-height window the app was a short
// card scrolled inside). The layout is checked by eye at 1280x720 and 390x844 (screenshots in the PR); this pins the rules that make it.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const css = fs.readFileSync(new URL("../web/shell/studio.css", import.meta.url), "utf8");
const rule = (sel) => { const i = css.indexOf(`${sel}{`); assert.ok(i >= 0, `no rule ${sel}`); return css.slice(i, css.indexOf("}", i)); };

test("the opened app: no card, no padding, the frame takes the height left under one thin row", () => {
  assert.match(rule(".ap-open"), /padding:0/);
  const f = rule(".ap-frame");
  assert.match(f, /flex:1 1 auto/); assert.match(f, /min-height:0/);
  assert.doesNotMatch(f, /480px|border-radius|box-shadow/);
  assert.match(rule(".ap-head"), /flex-wrap:nowrap/);
  assert.match(css, /#studio > openrig-shell:has\(\.ap-open\)::part\(main\)\{padding:0\}/, "the shell's gutter goes while an app is open");
});

test("on a phone: the screen between the top bar and the tool bar; the row is the name, Open in a new tab and a menu for the rest", () => {
  assert.match(rule("openrig-shell[narrow] .ap-open"), /height:calc\(100dvh - var\(--or-topbar\) - 72px/);
  assert.match(css, /openrig-shell\[narrow\] \.ap-actions \.or-btn:not\(\[data-app-newtab\]\)\{display:none\}/);
  assert.match(css, /openrig-shell\[narrow\] \.ap-more\{display:inline-block\}/, "Talk to and Archive stay reachable in the phone's menu");
  assert.match(css, /\.ap-more\{display:inline-block\}/, "the \u2026 menu shows at every width");
  assert.match(css, /\.ap-actions #archbtn\{display:none\}/, "Archive is only in the menu, never a stray click away in the row");
});

test("no apps yet, or an app that can't show here: a small centred block, not a lone line in the corner", async () => {
  const both = rule(".ap-none,.ap-frame > .ap-empty");
  for (const d of ["display:flex", "align-items:center", "justify-content:center", "text-align:center"]) assert.ok(both.includes(d), d);
  assert.match(rule(".ap-none"), /min-height:min\(50vh,420px\)/);
  assert.match(rule("\n.ap-frame > .ap-empty"), /flex:1 1 auto/);   // its own rule, at a line's start (the shared one names it too)
  assert.match(rule(".ap-none > .v2-sub,.ap-frame > .ap-empty"), /max-width:44ch/);
  const { toHtml } = await import("./browser/tpl-string.mjs");
  const { placeTpl } = await import("../web/places/apps/index.mjs");
  assert.match(toHtml(placeTpl({ apps: [], href: () => "" })), /<div class="ap-none"><p class="v2-sub">[^<]+<\/p><\/div>/);
});

// On a phone with an app open, the app's bar is the only top row (seen at 390x844 with Writing open): the
// shell draws no header (the kit's narrow-headless), ☰ comes first in the bar and opens the shell's folded sidebar with the network chooser,
// and the app's height follows the visual viewport, so an iPhone keyboard doesn't cover its lower part.
test("a phone with an app open: one top row with ☰, the shell headless, the height from the visual viewport, and the keyboard takes the bar", () => {
  const src = fs.readFileSync(new URL("../web/places/apps/index.mjs", import.meta.url), "utf8");
  assert.match(src, /<header class="ap-head"><button class="ap-menu" type="button" data-app-menu aria-label=\$\{AWORDS\.menu\} aria-expanded="false">/, "☰ first in the bar");
  assert.match(src, /sh\?\.setAttribute\("narrow-headless", ""\)/, "the shell draws no header while the bar is up");
  assert.match(src, /sh\?\.toggleRail\?\.\(\)/, "☰ opens the shell's folded sidebar");
  assert.match(rule(".ap-menu"), /display:none/, "wide: no ☰");
  assert.match(rule("openrig-shell[narrow] .ap-menu"), /display:inline-flex/);
  assert.match(rule("openrig-shell[narrow][narrow-headless] .ap-head"), /position:sticky;top:0/);
  assert.match(rule("openrig-shell[narrow][narrow-headless] .ap-open"), /height:calc\(var\(--ors-vvh, 100dvh\) - 72px/);
  assert.match(rule("openrig-shell[narrow][narrow-headless][keyboard] .ap-open"), /height:calc\(var\(--ors-vvh, 100dvh\) - 16px\)/);
  const shell = fs.readFileSync(new URL("../web/shell/app.mjs", import.meta.url), "utf8");
  assert.match(shell, /if \(!\(place\.id === "apps" && route\.app\)\) sh\.removeAttribute\("narrow-headless"\);/, "anywhere else, the header is back");
  assert.match(shell, /!mainEl\.querySelector\("\[data-app-menu\]"\)\) sh\.removeAttribute\("narrow-headless"\)/, "and on an app route that drew no bar");
});
