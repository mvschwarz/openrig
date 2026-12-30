// Studio's own shell on the OpenRig UI kit (web/kit/): the page loads the kit's tokens and components before Studio's stylesheet, Studio's
// short token names point at the kit's tokens, the rail draws kit icons by name (never Unicode glyphs), the rail's current place has no
// orange edge, the host serves the kit, and an app's frame never flashes white while it loads.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { createHost, indexHtml } from "../server/host.mjs";
import { ICONS } from "../web/kit/icons.mjs";
import { PLACES } from "../web/shell/registry.mjs";

const src = (p) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");

test("the page loads the kit's tokens and components first, each by content hash, then Studio's stylesheet", () => {
  const html = indexHtml();
  const at = (re) => { const m = re.exec(html); assert.ok(m, String(re)); return m.index; };
  const tokens = at(/href="\/kit\/tokens\.css\?v=[0-9a-f]{12}"/), comps = at(/href="\/kit\/components\.css\?v=[0-9a-f]{12}"/), studio = at(/href="\/shell\/studio\.css\?v=[0-9a-f]{12}"/);
  assert.ok(tokens < comps && comps < studio, "kit tokens, kit components, then Studio");
  assert.match(src("web/shell/app.mjs"), /^import "\.\.\/kit\/or-icon\.mjs";/m, "the shell defines <or-icon>");
});

test("Studio's short token names point at the kit's tokens; no second copy of a kit colour", () => {
  const css = src("web/shell/studio.css");
  const root = css.slice(css.indexOf(":root{"), css.indexOf("}", css.indexOf(":root{")));
  for (const [name, kit] of [["bg", "or-base"], ["panel", "or-panel"], ["ink", "or-text"], ["muted", "or-muted"], ["dim", "or-dim"], ["edge", "or-line"],
    ["accent", "or-signal"], ["on-accent", "or-on-signal"], ["accent-edge", "or-accent-edge"], ["ok", "or-ok"], ["wait", "or-wait"], ["bad", "or-danger"],
    ["sans", "or-sans"], ["mono", "or-mono"], ["r8", "or-radius-card"], ["r4", "or-radius-control"], ["raised", "or-raised"]]) {
    assert.match(root, new RegExp(`--${name}:var\\(--${kit}\\)`), `--${name} is the kit's --${kit}`);
  }
  for (const hex of ["#111210", "#191b18", "#1f211d", "#eeeae2", "#b1b3aa", "#34372f", "#ff943d"]) assert.ok(!root.includes(hex), `${hex} comes from the kit`);
});

test("the rail draws kit icons by name, never Unicode glyphs, and its current place has no orange edge", () => {
  for (const p of PLACES) assert.ok(ICONS[p.glyph], `${p.id}: "${p.glyph}" is in the kit's icon registry`);
  const app = src("web/shell/app.mjs");
  assert.match(app, /const icon = \(name\) => `<span class="g"><or-icon name="\$\{esc\(name\)\}" size="20"><\/or-icon><\/span>`;/);
  assert.doesNotMatch(app, /icon\("settings"\)|>Settings</, "no hand-made Settings button: Settings is a place (places/settings), drawn in the strip like every place (one Studio shell)");
  assert.doesNotMatch(app, /[⌂✎◎▦▤◧◈⚙⬡▾]/, "no glyph icons in the shell's chrome");
  // The one Studio shell: the open section is marked by <openrig-shell> (the strip and the phone's bar are its tools slot).
  const shellSrc = src("web/kit/openrig-shell.mjs");   // the element's home since kit 1.7.0 (web/shell/openrig-shell.mjs re-exports it)
  for (const sel of ['.ors-tools ::slotted([aria-current="page"])']) {
    const rule = shellSrc.slice(shellSrc.indexOf(sel), shellSrc.indexOf("}", shellSrc.indexOf(sel)));
    assert.ok(shellSrc.includes(sel) && rule.length > sel.length, sel); assert.doesNotMatch(rule, /signal|accent/, `${sel}: orange is only for actions`);
  }
  assert.doesNotMatch(src("web/shell/frame.mjs"), /[⌂✎◎▦▤◧◈⚙⬡▾]/, "no glyph icons in the frame's pieces either");
});

test("an app's frame is the theme's colour while it loads, then takes the page's own scheme", () => {
  const apps = src("web/places/apps/index.mjs");
  assert.doesNotMatch(apps, /background:#fff/);
  assert.match(apps, /min-height:0;background:var\(--bg\);color-scheme:normal"><\/iframe>/);
  assert.match(apps, /frame\?\.addEventListener\("load", \(\) => \{ frame\.style\.colorScheme = ""; \}\);/);
});

test("the host serves the kit's files as assets, and nothing outside it", async (t) => {
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "b", terminalBearer: "tb", workspace: "Northwind", lead: "lead@team", customer: "maya@team", owner: { name: "Maya" }, writes: true, appsRoot: null, roots: {}, origins: [], dataDir: null };
  const h = await createHost(cfg, { boxChat: { handle: async () => null }, fetchImpl: async () => new Response("[]") });
  const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const base = `http://127.0.0.1:${s.address().port}`;
  for (const [p, type] of [["/kit/tokens.css", /text\/css/], ["/kit/components.css", /text\/css/], ["/kit/or-icon.mjs", /text\/javascript/], ["/kit/icons.mjs", /text\/javascript/]]) {
    const r = await fetch(base + p); await r.text();
    assert.equal(r.status, 200, p); assert.match(r.headers.get("content-type"), type, p);
  }
  const missing = await fetch(base + "/kit/nope.css"); await missing.text();
  assert.equal(missing.status, 404);
});

// A Studio served place stylesheets with max-age=14400, so an upgrade's styles reached a person up to 4 h late. The page names
// each place stylesheet's content hash, and the place's loader links that URL (the same file as before, a new URL per content).
test("a place's stylesheet is linked by its content hash, which the page names; without the page's list it links as is", async () => {
  const html = indexHtml();
  const m = /<meta name="openrig-place-css" content="([^"]*)">/.exec(html); assert.ok(m, "the page names the place stylesheets");
  const needsV = /\/places\/needs\/needs\.css=([0-9a-f]{12})/.exec(m[1]); assert.ok(needsV, "needs.css has its hash");
  assert.match(m[1], /\/places\/home\/home\.css=[0-9a-f]{12}/);
  const { styles } = await import("../web/places/work/view.mjs");
  const links = [], doc = (meta) => ({ head: { appendChild: (l) => links.push(l) }, createElement: () => ({ dataset: {} }),
    querySelector: (q) => q.startsWith("meta") ? (meta == null ? null : { getAttribute: () => meta }) : links.find((l) => q.includes(`"${l.dataset.placeCss}"`)) ?? null });
  globalThis.document = doc(m[1]);
  try {
    styles("/places/needs/needs.css"); styles("/places/needs/needs.css");
    assert.equal(links.length, 1, "linked once");
    assert.equal(links[0].href, `/places/needs/needs.css?v=${needsV[1]}`);
    assert.equal(links[0].dataset.placeCss, "/places/needs/needs.css", "found again by its plain path");
    globalThis.document = doc(null); styles("/places/work/work.css");
    assert.equal(links[1].href, "/places/work/work.css");
  } finally { delete globalThis.document; }
});
