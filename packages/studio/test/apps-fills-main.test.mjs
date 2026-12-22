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

test("on a phone: the screen between the top bar and the tool bar; the row is the name, Open in a new tab and a menu for the rest, as at every width", () => {
  assert.match(rule("openrig-shell[narrow] .ap-open"), /height:calc\(100dvh - var\(--or-topbar\) - 72px/);
  assert.match(css, /openrig-shell\[narrow\] \.ap-actions \.or-btn:not\(\[data-app-newtab\]\)\{display:none\}/);
  assert.match(css, /\.ap-more\{display:inline-block\}/, "the \u2026 menu shows at every width");
  assert.doesNotMatch(css, /#archbtn|data-app-talk-menu/, "no row copy of a menu item to hide: About, Talk to and Archive are only in the menu");
});

// With Writing open there were two headers, Studio's and the app's own. Studio's is one short row: Apps › the name, an
// "archived" chip when it is, Open in a new tab and "…" (About, Talk to <keeper>, Archive). The summary, keeper and address are in About.
test("the open app's row is one line: no summary line; About, Talk to and Archive in the menu; the summary reachable in About", async () => {
  const src = fs.readFileSync(new URL("../web/places/apps/index.mjs", import.meta.url), "utf8");
  const row = src.slice(src.indexOf('fresh(el, html`<div class="ap-open"><header class="ap-head">'), src.indexOf("</header>", src.indexOf('<div class="ap-open"><header class="ap-head">')));
  assert.ok(row.length > 100, "found the open app's row");
  assert.doesNotMatch(row, /ap-sub|ap-part|a\.sub|AWORDS\.keptBy/, "no subtitle line, summary or Kept by in the row");
  const menu = row.slice(row.indexOf('<div class="or-menu-panel" role="menu"'));
  for (const hook of ["data-app-about=", "data-app-talk>", 'id="archbtn"']) assert.ok(menu.includes(hook), `${hook} is in the menu`);
  assert.equal((row.match(/class="or-btn small"/g) ?? []).length, 1, "the row's one button is Open in a new tab");
  assert.match(row, /title=\$\{shownAddress\(a\.url\)\} data-app-newtab/, "its address is the new tab's tooltip");
  assert.match(row, /<span class="or-chip ap-chip" id="archstate">/, "archived stays visible on the line, as a chip");
  assert.match(rule(".ap-crumb:empty,.ap-chip:empty"), /display:none/);
  const { toHtml } = await import("./browser/tpl-string.mjs");
  const { aboutOf } = await import("../web/places/apps/index.mjs");
  const writing = { id: "writing", name: "Writing", folder: "media", sub: "Posts on their way out.", by: "rosa@team", url: "https://w.fixture.test/", readme: false };
  const asked = [], ctx = { api: async (u) => { asked.push(u); return { apps: [writing], archive: { state: "available" } }; } };
  const v = await aboutOf("writing", ctx);
  const h = toHtml(v.tpl);
  assert.deepEqual(v.head, { kind: "About", name: "Writing" });
  assert.match(h, /<p class="ap-desc" data-app-about-summary>Posts on their way out\.<\/p>/, "the summary, at the top of About");
  assert.match(h, /Kept by rosa/); assert.match(h, /href="https:\/\/w\.fixture\.test\/" target="_blank" rel="noopener" data-app-about-url>w\.fixture\.test</);
  assert.doesNotMatch(h, /no About page/, "an app with a summary has an About, README or not");
  assert.deepEqual(asked, ["/api/studio/apps"], "no README read for an app the list says has none");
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
