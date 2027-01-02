// The OpenRig UI kit's canonical home is web/kit/ (README.md there). Consumers pin byte copies by sha, so the manifest (web/kit/SHA256SUMS)
// must say exactly what the kit holds: every file listed, every listed file matching, nothing unlisted. Also checks the kit is whole: the
// generated files carry their sources, every icon body is its Lucide file, and the third-party licence travels with it.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const KIT = new URL("../web/kit/", import.meta.url);
const kit = (rel) => new URL(rel, KIT);
const read = (rel) => fs.readFileSync(kit(rel), "utf8");
const sha = (rel) => crypto.createHash("sha256").update(fs.readFileSync(kit(rel))).digest("hex");
const manifest = () => read("SHA256SUMS").trim().split("\n").map((l) => { const m = /^([0-9a-f]{64}) {2}(\S.*)$/.exec(l); assert.ok(m, `a manifest line: ${l}`); return [m[2], m[1]]; });
function files(dir = fs.realpathSync(KIT), base = "") {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => d.isDirectory() ? files(path.join(dir, d.name), `${base}${d.name}/`) : [`${base}${d.name}`]);
}

test("SHA256SUMS lists every kit file, and every listed file matches its sha", () => {
  const listed = new Map(manifest());
  const present = files().filter((f) => f !== "SHA256SUMS" && f !== "README.md" && f !== "release.json").sort();
  assert.deepEqual([...listed.keys()].sort(), present, "the manifest lists exactly the kit's files: refresh it (web/kit/README.md)");
  for (const [f, want] of listed) assert.equal(sha(f), want, `${f} changed: rebuild if generated, then refresh SHA256SUMS`);
});

test("the generated files carry their sources: tokens.mjs is tokens.css, components.mjs is components.css, reference.html shows both", async () => {
  const { TOKENS_CSS } = await import(kit("tokens.mjs"));
  const { COMPONENTS_CSS } = await import(kit("components.mjs"));
  assert.equal(TOKENS_CSS, read("tokens.css"), "run node web/kit/build.mjs");
  assert.equal(COMPONENTS_CSS, read("components.css"), "run node web/kit/build.mjs");
  // The reference page loads the release's own files (no inline copies, no inline script), so it shows what consumers get.
  const ref = read("reference.html");
  assert.ok(ref.includes('<link rel="stylesheet" href="./tokens.css">') && ref.includes('<link rel="stylesheet" href="./components.css">'), "reference.html links the real stylesheets");
  assert.ok(ref.includes('<script type="module" src="./reference.mjs"></script>') && !/<script>/.test(ref), "one module script, nothing inline (script-src 'self')");
  assert.ok(!ref.includes(read("tokens.css").slice(0, 400)), "tokens.css isn't copied inline any more");
});

test("every icon is its Lucide file, unchanged, and the licence travels with the kit", async () => {
  const { ICONS, iconBody } = await import(kit("icons.mjs"));
  const inner = (svg) => svg.replace(/<!--[\s\S]*?-->/g, "").replace(/^[\s\S]*?<svg[^>]*>/, "").replace(/<\/svg>\s*$/, "").replace(/\s*\/>/g, "/>").replace(/>\s+</g, "><").trim();
  for (const [name, { file, body }] of Object.entries(ICONS)) {
    const src = read(`icons/${file}`);
    assert.match(src, /@license lucide-static v[\d.]+ - ISC/, file);
    assert.equal(body, inner(src), `${name}: ${file}`);
    assert.equal(iconBody(name), body);
  }
  assert.match(read("icons/LICENSE"), /ISC License[\s\S]*Lucide Icons and Contributors[\s\S]*The MIT License/);
  assert.match(read("README.md"), /Canonical source of the OpenRig UI kit/);
});

test("the kit is fit to publish: no private paths, row ids or seat names in it", () => {
  for (const f of files().filter((x) => /\.(mjs|css|html|md)$/.test(x))) {
    const s = read(f).replace(/data:image\/[a-z]+;base64,[A-Za-z0-9+/=]+/g, "");
    assert.doesNotMatch(s, /\/Users\/|qitem-/, f);
  }
});

test("the build is self-contained: build.mjs reads and imports only the kit's own files", () => {
  const build = read("build.mjs");
  for (const [, p] of build.matchAll(/(?:read\(|new URL\(|import\(|from )\s*["'`]([^"'`]+)["'`]/g)) {
    if (/^node:/.test(p)) continue;
    assert.match(p, /^\.\/[\w./-]+$/, `build.mjs reaches outside the kit: ${p}`);
  }
  assert.doesNotMatch(build, /apps\/web|\.\.\//);
});

test("the kit carries its components: the button and its feel, the arrow link, the card, the disclosure and the logo tile", async () => {
  const css = read("components.css"), tokens = read("tokens.css"), ref = read("reference.html");
  assert.match(tokens, /--or-signal-hover: #ffa45b;/);
  for (const sel of [".or-btn", ".or-btn.primary", ".or-btn.danger", ".or-btn.small", ".or-btn.primary:hover", ".bf-stack", ".or-sr", ".or-progress",
    ".or-arrow", ".or-card", ".or-disclosure > summary", ".or-logo", ".or-ring"]) assert.ok(css.includes(`${sel} `) || css.includes(`${sel},`), sel);
  assert.match(css, /\.or-btn\.primary:hover[^{]*\{[^}]*var\(--or-signal-hover\)/, "the primary hover is the token");
  // The disabled look: one dashed outline for every kind, never a faded button; working keeps the normal look, never dimmed.
  assert.match(css, /:is\(:disabled, \[aria-disabled="true"\]\)[^{]*\{[^}]*border: 1px dashed var\(--or-muted\)[^}]*color: var\(--or-muted\)[^}]*cursor: not-allowed/);
  assert.doesNotMatch(css.replace(/\/\*[\s\S]*?\*\//g, ""), /opacity: 0\.(5|85)/);
  assert.match(css, /\.or-chip \{[^}]*border-radius: var\(--or-radius-control\)/, "chips have the control's corners, never a pill");
  assert.doesNotMatch(css, /999px/);
  // The kit doesn't restyle a page's own bare buttons or .btn unless the page opts in with .or-form.
  const selectors = [];
  for (const rule of css.replace(/\/\*[\s\S]*?\*\//g, "").split("}")) {
    const head = rule.split("{")[0]; let depth = 0, cur = "";
    for (const ch of head) { if (ch === "(") depth++; if (ch === ")") depth--; if (ch === "," && !depth) { selectors.push(cur.trim()); cur = ""; } else cur += ch; }
    selectors.push(cur.trim());
  }
  for (const sel of selectors) assert.doesNotMatch(sel, /^(button|\.btn)\b(?!\.or-)/, `an unscoped selector: ${sel}`);   // button.or-link is the kit's own class
  // The disclosure's own chevron is pure CSS (a strict CSP with img-src 'self' blocks data: images); a placed icon still comes first.
  const { ICONS } = await import(kit("icons.mjs"));
  assert.match(css, /\.or-disclosure > summary:not\(:has\(> \.or-icon:first-child, > or-icon:first-child\)\)::before \{[^}]*border-top: 1\.5px solid currentColor;[^}]*border-right: 1\.5px solid currentColor;[^}]*rotate\(45deg\)/);
  assert.match(css, /\.or-disclosure\[open\] > summary:not\(:has\(> \.or-icon:first-child, > or-icon:first-child\)\)::before \{[^}]*rotate\(135deg\)/, "as specific as the closed rule, so it wins");
  assert.match(css, /\.or-disclosure\[open\] > summary > :is\(\.or-icon, or-icon\):first-child \{[^}]*rotate\(90deg\)/);
  assert.ok(ICONS.forward && ICONS.forward.file === "arrow-right.svg", "the arrow link's icon form");
  // The reference page shows every new component, and the logo tile styling lives in components.css, not in the page.
  for (const cls of ["or-btn primary", "or-btn secondary", "or-btn danger", "or-btn small", "bf-stack", "or-arrow", "or-card", "or-disclosure"]) assert.ok(ref.includes(`class="${cls}`), cls);
  assert.doesNotMatch(read("build.mjs"), /\.or-logo \{/);
});

test("button-feel.mjs is generic: no imports, and a link styled .or-btn or .btn gets the working state", async () => {
  const src = read("button-feel.mjs");
  assert.doesNotMatch(src, /^import /m);
  const { BUTTON_FEEL_SCRIPT, BUTTON_FEEL_SCRIPT_TAG } = await import(kit("button-feel.mjs"));
  assert.ok(!BUTTON_FEEL_SCRIPT.includes("</"), "the script can sit in a script tag");
  assert.ok(BUTTON_FEEL_SCRIPT_TAG.startsWith("<script>(") && BUTTON_FEEL_SCRIPT_TAG.endsWith("</script>"));
  assert.ok(!/<\/script>/i.test(src), "the file itself can be inlined in a script element");
});

test("the dense-app additions: page head, tabs without orange, breadcrumbs drawn with the registry's chevron, scrim and shadow tokens", async () => {
  const css = read("components.css"), tokens = read("tokens.css"), ref = read("reference.html");
  for (const t of ["--or-raised: #1f211d;", "--or-scrim: rgba(0, 0, 0, 0.44);", "--or-shadow-1: 0 12px 30px rgba(0, 0, 0, 0.53);", "--or-shadow-2:"]) assert.ok(tokens.includes(t), t);
  // The menu and drawer use the tokens now, at the values they had.
  assert.match(css, /\.or-menu-panel \{[^}]*background: var\(--or-raised\)[^}]*var\(--or-shadow-1\)/);
  assert.match(css, /\.or-scrim \{[^}]*background: var\(--or-scrim\)/);
  assert.doesNotMatch(css, /rgba\(0, 0, 0, 0\.(44|53)\)/, "scrim and shadow values live in tokens.css");
  for (const sel of [".or-page-head", ".or-page-head .or-page-sub", ".or-tabs", ".or-tabs.segmented", ".or-crumbs"]) assert.ok(css.includes(`${sel} `), sel);
  // The public rules (at line start); the Studio app scope's own tab rules (1.6.0, ":where(openrig-shell, .or-app) .or-tabs …") are tested below.
  const on = [...css.matchAll(/^\.or-tabs(?:\.segmented)? > :is\(\[aria-selected="true"\][^{]*\{([^}]*)\}/gm)].map((m) => m[1]);
  assert.equal(on.length, 2, "the on tab and the on segment");
  for (const rule of on) { assert.doesNotMatch(rule, /signal|accent|#ff943d/, "the on state is never orange"); assert.match(rule, /var\(--or-raised\)/); assert.match(rule, /var\(--or-text\)/); }
  assert.match(on[0], /inset 0 -2px 0 var\(--or-text\)/, "tabs: a 2px ink underline");
  assert.match(on[1], /inset 0 0 0 1px var\(--or-text\)/, "segments: an ink outline");
  assert.match(css, /\.or-crumbs li \+ li::before \{[^}]*border-top: 1\.5px solid currentColor;[^}]*rotate\(45deg\)/, "breadcrumb separators are a CSS chevron");
  assert.doesNotMatch(css.replace(/\/\*[\s\S]*?\*\//g, ""), /›/);
  const { ICONS } = await import(kit("icons.mjs"));
  for (const [name, file] of [["play", "play.svg"], ["swap", "arrow-left-right.svg"], ["failed", "circle-x.svg"], ["busy", "loader-circle.svg"], ["check-circle", "circle-check.svg"], ["next", "chevron-right.svg"], ["down", "chevron-down.svg"]]) assert.equal(ICONS[name]?.file, file, name);
  for (const cls of ["or-page-head", "or-tabs", "or-tabs segmented", "or-crumbs"]) assert.ok(ref.includes(`class="${cls}"`), cls);
  assert.match(read("README.md"), /## Dense apps[\s\S]*\.or-btn\.small/);
});

test("the kit's CSS loads no images: no url() at all, so a strict Content-Security-Policy (img-src 'self') allows every rule", () => {
  const page = read("build.mjs");
  for (const [name, css] of [["components.css", read("components.css")], ["tokens.css", read("tokens.css")], ["build.mjs", page]]) {
    assert.doesNotMatch(css.replace(/\/\*[\s\S]*?\*\//g, ""), /url\(/, `${name} draws without images`);
  }
  assert.doesNotMatch(read("components.css"), /data:image|--or-icon-next-mask/);
});

test("the Apps' icons: media and arrows by meaning, and one app-<id> rail icon per app", async () => {
  const { ICONS } = await import(kit("icons.mjs"));
  const want = {
    "move-up": "arrow-up.svg", "move-down": "arrow-down.svg", pause: "pause.svg", record: "circle-dot.svg", cut: "scissors.svg", lock: "lock.svg",
    sound: "volume-2.svg", "panel-toggle": "panel-left.svg", collapse: "chevrons-left.svg", expand: "chevrons-right.svg", music: "music.svg", image: "image.svg",
    film: "film.svg", upload: "cloud-upload.svg", download: "arrow-down-to-line.svg", first: "skip-back.svg", last: "skip-forward.svg", target: "crosshair.svg",
    "app-calendar": "calendar.svg", "app-canvas": "pen-tool.svg", "app-connections": "plug.svg", "app-cutdown": "scissors.svg", "app-effects": "sparkles.svg",
    "app-factory": "factory.svg", "app-feed": "rss.svg", "app-gallery": "images.svg", "app-library": "library.svg", "app-media-manager": "folder-open.svg",
    "app-media-review": "clapperboard.svg", "app-mini-nle": "film.svg", "app-now": "clock.svg", "app-observatory": "telescope.svg", "app-operations": "gauge.svg",
    "app-provider-manager": "key-round.svg", "app-review": "message-square-text.svg", "app-rig-designer": "drafting-compass.svg", "app-scanner": "scan-line.svg",
    "app-seats": "armchair.svg", "app-steering": "compass.svg", "app-tldraw": "shapes.svg", "app-traction": "trending-up.svg", "app-architect": "blocks.svg", "app-build": "hammer.svg",
  };
  for (const [name, file] of Object.entries(want)) assert.equal(ICONS[name]?.file, file, name);
  assert.equal(ICONS.down.file, "chevron-down.svg", "the menu's down chevron keeps its name; the arrow is move-down");
  const ref = read("reference.html");
  for (const name of Object.keys(want)) assert.ok(ref.includes(`<or-icon name="${name}"`), `reference.html shows ${name}`);
});

test("forced colours draw real lines where the kit's lines are inset shadows (browsers drop box-shadow there)", () => {
  const css = fs.readFileSync(new URL("../web/kit/components.css", import.meta.url), "utf8");
  const block = /@media \(forced-colors: active\) \{([\s\S]*)\}\s*$/.exec(css)?.[1] ?? "";
  assert.ok(block, "a forced-colors block ends components.css");
  for (const sel of [".or-input", ".or-btn", ".or-card", ".or-chip", ".or-menu-panel", ".or-table th", ".or-tabs", ".or-notice", ".or-drawer"]) assert.ok(block.includes(sel), sel);
  assert.match(block, /outline: 1px solid CanvasText; outline-offset: -1px;/);
  assert.doesNotMatch(block, /box-shadow/, "nothing in forced colours relies on a shadow");
});


test("the kit is a versioned release: VERSION, a changelog entry, the notices, and release.json listing every file's sha256", async () => {
  const { manifest } = await import(kit("release.mjs"));
  const version = read("VERSION").trim();
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.match(read("CHANGELOG.md"), new RegExp(`^## ${version.replace(/\./g, "\\.")} \\(\\d{4}-\\d{2}-\\d{2}\\)$`, "m"), "CHANGELOG.md has an entry for VERSION");
  assert.match(read("NOTICE"), /Lucide[\s\S]*ISC[\s\S]*Feather[\s\S]*MIT[\s\S]*icons\/LICENSE/);
  const release = JSON.parse(read("release.json"));
  assert.deepEqual(release, manifest(fs.realpathSync(KIT)), "release.json is current: run node web/kit/release.mjs");
  assert.equal(release.version, version);
  for (const [f, h] of new Map(read("SHA256SUMS").trim().split("\n").map((l) => l.split(/\s+/).reverse()))) assert.equal(release.files[f], h, `SHA256SUMS agrees on ${f}`);
});

test("pin.mjs copies a release into a consumer's folder with its release.json, and refuses another version", async () => {
  const { execFileSync, spawnSync } = await import("node:child_process");
  const os = await import("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kit-pin-"));
  const pin = fs.realpathSync(kit("pin.mjs")), version = read("VERSION").trim();
  try {
    execFileSync(process.execPath, [pin, "--version", version, "--to", dir, "--files", "tokens.css,components.css,icons/"], { stdio: "pipe" });
    const release = JSON.parse(fs.readFileSync(path.join(dir, "release.json"), "utf8"));
    assert.equal(release.version, version);
    for (const f of ["tokens.css", "components.css", "icons/LICENSE"]) assert.equal(crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, f))).digest("hex"), release.files[f], f);
    assert.ok(!fs.existsSync(path.join(dir, "menu.mjs")), "only the files asked for");
    const wrong = spawnSync(process.execPath, [pin, "--version", "0.0.1", "--to", dir], { encoding: "utf8" });
    assert.notEqual(wrong.status, 0); assert.match(wrong.stderr, /refused: the kit here is/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


test("the reference page declares the public API: tokens, classes with their markup, elements with attributes and events", async () => {
  const ref = read("reference.html");
  assert.match(ref, /<h2 id="api">Public API<\/h2>/);
  for (const c of [".or-btn", ".or-link", ".or-arrow", ".or-card", ".or-chip", ".or-dot", ".or-table", ".or-field", ".or-tabs", ".or-menu", ".or-drawer", "input.or-check"]) assert.ok(ref.includes(`<td><code>${c}</code></td>`), c);
  for (const e of ["&lt;or-icon&gt;", "&lt;or-menu&gt;", "&lt;or-drawer&gt;"]) assert.ok(ref.includes(`<td><code>${e}</code></td>`), e);
  assert.ok(ref.includes("or-drawer-open, or-drawer-close"), "the drawer's events");
  assert.ok(ref.includes('kind="nav"') || ref.includes("kind=&quot;nav&quot;"), "or-menu's nav kind");
  const src = read("reference.mjs");
  for (const m of ["./or-icon.mjs", "./menu.mjs", "./drawer.mjs", "./button-feel.mjs"]) assert.ok(src.includes(`"${m}"`), m);
});


test("pin.mjs never wipes a folder: it refuses a non-empty folder that isn't a kit copy, a --files subset deletes nothing, and only files the old release listed are removed", async () => {
  const { execFileSync, spawnSync } = await import("node:child_process");
  const os = await import("node:os");
  const pin = fs.realpathSync(kit("pin.mjs")), version = read("VERSION").trim();
  const run = (...a) => spawnSync(process.execPath, [pin, "--version", version, ...a], { encoding: "utf8" });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kit-pin-safe-"));
  try {
    fs.writeFileSync(path.join(dir, "notes.txt"), "someone's file");
    const wrong = run("--to", dir);
    assert.notEqual(wrong.status, 0); assert.match(wrong.stderr, /isn't a kit copy/);
    assert.ok(fs.existsSync(path.join(dir, "notes.txt")), "nothing was touched");
    fs.rmSync(path.join(dir, "notes.txt"));
    execFileSync(process.execPath, [pin, "--version", version, "--to", dir, "--files", "tokens.css,components.css"], { stdio: "pipe" });
    fs.writeFileSync(path.join(dir, "local-extra.css"), "mine");
    execFileSync(process.execPath, [pin, "--version", version, "--to", dir, "--files", "tokens.css"], { stdio: "pipe" });
    assert.ok(fs.existsSync(path.join(dir, "components.css")) && fs.existsSync(path.join(dir, "local-extra.css")), "a --files subset deletes nothing");
    const rel = JSON.parse(fs.readFileSync(path.join(dir, "release.json"), "utf8"));
    rel.files["retired.css"] = "0".repeat(64); fs.writeFileSync(path.join(dir, "release.json"), JSON.stringify(rel)); fs.writeFileSync(path.join(dir, "retired.css"), "old");
    execFileSync(process.execPath, [pin, "--version", version, "--to", dir], { stdio: "pipe" });
    assert.ok(!fs.existsSync(path.join(dir, "retired.css")), "a file the old release listed and the new one lacks is removed");
    assert.ok(fs.existsSync(path.join(dir, "local-extra.css")), "a file no release listed is never touched");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("1.6.0: the Studio app scope gives the app the visual spec's values; the public tokens are unchanged", () => {
  const tokens = fs.readFileSync(new URL("../web/kit/tokens.css", import.meta.url), "utf8");
  const css = fs.readFileSync(new URL("../web/kit/components.css", import.meta.url), "utf8");
  const root = tokens.slice(tokens.indexOf(":root {"), tokens.indexOf("}", tokens.indexOf(":root {")));
  // Public: today's values stay exactly.
  for (const v of ["--or-base: #111210", "--or-signal: #ff943d", "--or-title-size: 48px", "--or-radius-card: 8px", "--or-serif: Georgia"]) assert.ok(root.includes(v), `public ${v}`);
  // The app scope: on <openrig-shell> or .or-app, with zero specificity, restating the composites and short names it changes.
  const at = tokens.indexOf(":where(openrig-shell, .or-app) {"); assert.ok(at > 0);
  const app = tokens.slice(at, tokens.indexOf("\n}", at));
  for (const v of ["--or-base: #121211", "--or-panel: #181816", "--or-muted: #9d9a91", "--or-line: #2a2a26", "--or-signal: #f39a4a", "--or-card-ring: #2e2e2a",
    "--or-row-line: #24241f", "--or-control-ring: #34342f", "--or-ok: #a6d189", "--or-wait: #e5c07b", "--or-danger: #e5907b", '--or-mono: "SF Mono", Menlo, monospace',
    "--or-serif: var(--or-sans)", "--or-title-size: 24px", "--or-body-size: 15px", "--or-radius-card: 8px", "--or-radius-badge: 4px", "--or-topbar: 52px",
    "--or-toolstrip: 72px", "--or-sidebar: 256px", "--or-drawer-w: 392px", "--or-edge: inset 0 0 0 1px var(--or-control-ring)", "--bg: var(--or-base)", "--line: var(--or-line)",
    // 1.7.1: the place kinds, so the shell and a product's own place dots share one colour per kind.
    "--or-place-network: var(--or-signal)", "--or-place-studio: #5ec4b6", "--or-place-rig: var(--or-muted)"])
    assert.ok(app.includes(v), `app ${v}`);
  // The app patterns sit before the forced-colours block, scoped, and the card falls back to the old edge outside the scope.
  assert.ok(css.indexOf(":where(openrig-shell, .or-app) .or-table {") > 0 && css.indexOf(":where(openrig-shell, .or-app) .or-table {") < css.indexOf("@media (forced-colors: active)"));
  assert.ok(css.includes("box-shadow: var(--or-card-edge, var(--or-edge));"));
  assert.ok(css.includes(":where(openrig-shell, .or-app) .or-tabs.segmented > :is([aria-selected=\"true\"], [aria-pressed=\"true\"], [aria-current=\"page\"]) { background: var(--or-control-on);"));
});


// ---------- 1.8.0: the v2 components ----------
const appScope = (tokens) => { const at = tokens.indexOf(":where(openrig-shell, .or-app) {"); return tokens.slice(at, tokens.indexOf("\n}", at)); };
const publicPart = (tokens) => { const at = tokens.indexOf(":where(openrig-shell, .or-app) {"); return tokens.slice(0, at) + tokens.slice(tokens.indexOf("\n}", at) + 2); };

test("1.8.0: the public tokens are byte-identical to 1.7.1's; only the app scope changed", () => {
  const tokens = read("tokens.css");
  // sha256 of tokens.css without the app scope block and without comments, as kit 1.7.1 shipped it: the public values never move
  // with an app change (comments may be reworded, as in 1.19.1). A public change is made on its own: never edit this hash for one.
  const bare = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ").trim();
  assert.equal(crypto.createHash("sha256").update(bare(publicPart(tokens))).digest("hex"), "3137fec46e97aa1bd8d1dc0d3dec74439077169aba99ef4b4977548083593e07");
});

test("a text field's border reaches 3:1 on every surface a field sits on (WCAG 1.4.11); .or-select keeps the quiet ring", () => {
  const app = appScope(read("tokens.css")), css = read("components.css");
  const hex = (name) => new RegExp(`${name}: (#[0-9a-f]{6});`).exec(app)?.[1] ?? assert.fail(`${name} isn't in the app scope`);
  const lum = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)).reduce((n, c, i) => n + c * [0.2126, 0.7152, 0.0722][i], 0);
  for (const bg of ["--or-base", "--or-panel", "--or-raised"]) {
    const [hi, lo] = [lum(hex("--or-field-ring")), lum(hex(bg))].sort((a, b) => b - a), r = (hi + 0.05) / (lo + 0.05);
    assert.ok(r >= 3, `--or-field-ring on ${bg}: ${r.toFixed(2)}:1`);
  }
  for (const sel of ["\\.or-input, :where\\(\\.or-form\\)[^{]*", ":where\\(openrig-shell, \\.or-app\\) \\.or-search input ", "\\n\\.or-cbox "]) assert.match(css, new RegExp(`${sel}\\{[^}]*box-shadow: var\\(--or-field-edge`));
  assert.match(css, /\n\.or-select \{[^}]*box-shadow: var\(--or-edge\)/);
});

test("1.8.0: the app tokens the v2 design uses, at its values", () => {
  const app = appScope(read("tokens.css"));
  for (const v of ["--or-mark: #ffb84d", "--or-idle: #5d5b55", "--or-selected: #262622", "--or-selected-ring: #3d3d36", "--or-popover: #1d1d1a",
    "--or-control-ring-open: #4a4a42", "--or-guide: #23231f", "--or-tile-ring-on: #6d6b62", "--or-meter-track: #2c2c28", "--or-chart-2: #8fb8de",
    "--or-ok-ring: #3d5a2e", "--or-tag-sm-size: 10px", "--or-tag-sm-lh: 12px", "--or-radius-lg: 8px",
    "--or-placeholder: #8d8a82", "--or-faint: #6f6d66"]) assert.ok(app.includes(v), `app ${v}`);
  // Illustration fills inside SVG art are not tokens.
  assert.doesNotMatch(read("tokens.css"), /#11110f|#8fc1a9/i);
});

test("1.8.0: no text below #8d8a82 in the app: no rule colours words with the faint tokens, and every public --or-off word is raised in the scope", () => {
  const css = read("components.css").replace(/\/\*[\s\S]*?\*\//g, "");
  const split = (head) => { const out = []; let d = 0, cur = ""; for (const ch of head) { if ("([".includes(ch)) d++; if (")]".includes(ch)) d--; if (ch === "," && !d) { out.push(cur.trim()); cur = ""; } else cur += ch; } out.push(cur.trim()); return out; };
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, head, body]) => ({ sels: split(head.trim()), body }));
  const colour = (body) => /(?:^|;)\s*color:\s*([^;]+)/.exec(body)?.[1]?.trim();
  for (const { sels, body } of rules) assert.doesNotMatch(colour(body) ?? "", /--or-(faint|idle)\b/, `faint is never a text colour: ${sels.join(", ")}`);
  const APP = ":where(openrig-shell, .or-app) ";
  for (const { sels, body } of rules) if (sels.every((x) => x.startsWith(APP))) assert.doesNotMatch(colour(body) ?? "", /--or-off\b/, `the app draws no words in --or-off: ${sels[0]}`);
  const raised = new Map(); for (const { sels, body } of rules) for (const x of sels) if (x.startsWith(APP)) raised.set(x, colour(body));
  const offText = rules.filter(({ sels, body }) => colour(body) === "var(--or-off)" && !sels[0].startsWith(APP)).flatMap(({ sels }) => sels);
  assert.ok(offText.length >= 6, "the placeholders, disabled words, disabled tabs and menu items and the crumb separator");
  for (const x of offText) assert.equal(raised.get(APP + x), "var(--or-placeholder)", `raised in the app scope: ${x}`);
  // The search field's icon and placeholder, and the tree's counts, in the placeholder colour (not the design's #6f6c64).
  assert.match(css, /:where\(openrig-shell, \.or-app\) \.or-search > :is\(\.or-icon, or-icon\):first-child \{[^}]*color: var\(--or-placeholder\)/);
  assert.match(css, /\.or-tree-count, \.or-tree-meta \{[^}]*color: var\(--or-placeholder\)/);
  assert.match(css, /\.or-key \{[^}]*color: var\(--or-placeholder, var\(--or-muted\)\)/);
  assert.doesNotMatch(read("components.css") + read("tokens.css"), /#6f6c64/i);
});

test("1.8.0: the v2 components are in components.css, each with a reference section, and a shipped file names no customer", () => {
  const css = read("components.css"), ref = read("reference.html");
  for (const sel of [".or-tree", ".or-tree-row", ".or-tree-toggle", ".or-tree-item", ".or-tree-count", ".or-tree-head", ".or-chip-row", ".or-chip-count",
    ".or-tiles", ".or-tile", ".or-tile-value", ".or-ref", ".or-agent-cards", ".or-agent-card", ".or-agent-card-says", ".or-table .or-row-link", ".or-dot.working",
    ".or-dot.offline", ".or-dot.connecting", ".or-key", ".or-notice.band", ".or-notice.stale", ".or-disclosure.section > summary", ".or-split", ".or-split-list",
    ".or-split-detail", ".or-metrics", ".or-metric", ".or-spark", ".or-meter", ".or-avatar", ".or-steps"]) assert.ok(css.includes(`${sel} `) || css.includes(`${sel},`), sel);
  // The tree's selected row: the selected surface, its ring and the 2px orange bar; 26px rows, 12px per level.
  assert.match(css, /\.or-tree-row \{[^}]*height: 26px;[^}]*padding: 0 6px 0 calc\(5px \+ 12px \* var\(--or-tree-level\)\)/);
  assert.match(css, /\.or-tree-row\.selected \{\s*background-color: var\(--or-selected\); box-shadow: inset 0 0 0 1px var\(--or-selected-ring\); \}/);
  assert.match(css, /\.or-tree-row\.selected::before \{\s*content: ""; position: absolute; left: 0; top: 5px; bottom: 5px; width: 2px;[^}]*background: var\(--or-signal\)/);
  // The v2 table has no action menus: a row is its link.
  assert.match(css, /\.or-table \.or-row-link::after \{ content: ""; position: absolute; inset: 0; \}/);
  // The app's chips are 28px; segments 5x11.
  assert.match(css, /:where\(openrig-shell, \.or-app\) \.or-chip \{ min-height: 28px;/);
  assert.match(css, /:where\(openrig-shell, \.or-app\) \.or-tabs\.segmented > :is\(button, a\) \{ min-height: 0; padding: 5px 11px;/);
  // Rings, not borders, for controls and cards: no border on a v2 control or card (structural lines only).
  for (const sel of [".or-tile {", ".or-ref {", ".or-agent-card {", ".or-avatar {", ".or-split-detail {", ".or-metric {"]) {
    const body = css.slice(css.indexOf(`\n${sel}`) + 1); assert.match(body.slice(0, body.indexOf("}")), /border: 0|box-shadow/, sel);
    assert.doesNotMatch(body.slice(0, body.indexOf("}")), /border: 1px/, sel);
  }
  for (const id of ["v2", "v2-tree", "v2-segmented", "v2-chips", "v2-tiles", "v2-ref", "v2-cards", "v2-table", "v2-dots", "v2-crumbs", "v2-tabs", "v2-metrics", "v2-band", "v2-section", "v2-split"]) assert.ok(ref.includes(`id="${id}"`), `reference.html shows ${id}`);
  assert.ok(ref.includes('class="or-agent-cards large"') && ref.includes('class="or-agent-cards small"'), "the three card sizes");
});

test("phones: every rule that sets an input's font size is followed by a 16px phone rule for it (under 16px, iOS zooms on focus)", () => {
  // 1.8.1: the app scope's .or-search.lg input set 14px after the plain phone rule and outweighed it (a phone-width check found it).
  const css = read("components.css");
  const phones = [...css.matchAll(/@media \(max-width: 767px\) \{([^{}]*)\{\s*font-size: 16px;\s*\}\s*\}/g)].map((m) => ({ at: m.index, sels: m[1].split(/,(?![^()]*\))/).map((x) => x.trim()) }));
  // 1.11.1: every control a person types into or picks from (input, textarea, select, .or-select), not inputs only: 1.10.0's .or-select.lg
  // set 14px and outweighed the phone rule's .or-select (a phone-width check found it, as it found 1.8.1's).
  const control = /\binput\b|\btextarea\b|\bselect\b/;
  for (const m of css.matchAll(/^([^@\n{}]*(?:\binput\b|\btextarea\b|\bselect\b)[^{}\n]*)\{([^}]*)\}/gm)) {
    if (!/\bfont(-size)?\s*:/.test(m[2]) || /::placeholder|:hover|:focus|\[type=/.test(m[1])) continue;
    const sels = m[1].split(/,(?![^()]*\))/).map((x) => x.trim()).filter((x) => control.test(x));
    // A selector made only of :where() has no weight, so a later phone rule that is also only :where() and names the same element wins.
    const zero = (x) => /^(?::where\((?:[^()]|\([^()]*\))*\)\s*)+$/.test(x), el = (x) => x.match(control)?.[0];
    const covers = (p, sel) => p.sels.includes(sel) || (zero(sel) && p.sels.some((x) => zero(x) && x.includes(el(sel))));
    for (const sel of sels) assert.ok(phones.some((p) => p.at > m.index && covers(p, sel)), `"${sel}" has no 16px phone rule after it`);
  }
});
