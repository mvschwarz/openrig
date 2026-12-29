// UX conformance: items as source checks, plus the behavior that can run in Node.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const src = (p) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");

test("no mockup 'Later' chip in the top bar; the mode is the approved tease; the shell's O mark replaces the placeholder 'O'", () => {
  const app = src("web/shell/app.mjs");
  assert.doesNotMatch(app, /class="prop"/); assert.doesNotMatch(app, /lbl2">Mode</);
  // The pill shows the default mode; the others are greyed 'Coming soon' and nothing is stored.
  // The one Studio shell: the mode is a row in the account menu (frame.mjs), its menu still the tease; the ring is the brand's mark.
  // Your mode is the account menu's segmented row (At my desk; Away, Coming soon), nothing stored; the mark is the
  // kit shell's own O (product="Studio", no brand slot).
  const frame = src("web/shell/frame.mjs");
  assert.match(frame, /data-mode><button type="button" aria-pressed="true">\$\{WORDS\.atDesk\}/); assert.match(frame, /soon: "Coming soon"/); assert.doesNotMatch(app, /api\("\/api\/studio\/mode/);
  assert.match(app, /<openrig-shell product="\$\{PRODUCT\}" home-href="\/home"/); assert.doesNotMatch(app + frame, /slot="brand"/);
  assert.doesNotMatch(app + frame, /aria-label="OpenRig">O</);
});

test("an HTTP failure's words never carry its status code; the status stays in .status", async () => {
  const was = globalThis.fetch; globalThis.fetch = async () => new Response("<html>bad gateway</html>", { status: 530 });
  try {
    const { api } = await import("../web/shell/api.mjs");
    const r = await api("/api/studio/apps");
    assert.equal(r.ok, false); assert.equal(r.status, 530); assert.doesNotMatch(r.why, /530|HTTP/);
  } finally { globalThis.fetch = was; }
  assert.match(src("web/places/apps/index.mjs"), /Apps can't be loaded right now\./); assert.match(src("web/places/apps/index.mjs"), /Check again/);
});

test("a message's time is local, with the date only when it isn't today", async () => {
  const { when } = await import("../web/places/agents/index.mjs");
  const now = new Date("2026-11-15T12:00:00");
  assert.doesNotMatch(when("2026-11-15T06:08:10.029", now), /2026|T|Z|Nov/, "today: the time only");
  assert.match(when("2026-11-14T06:08:10.029", now), /Nov/, "another day: the date too");
  assert.equal(when("not a time", now), "");
});

test("no raw queue id as an item's name; no made-up 'Owner not stated' header; the OpenRig ring for app openrig", async () => {
  const agents = src("web/places/agents/index.mjs");
  assert.doesNotMatch(agents, /About \$\{esc\(m\.about\.ref \|\| m\.about\.item\)\}/);
  assert.doesNotMatch(agents, /about\.title \|\| about\.item/);
  assert.doesNotMatch(agents.split("\n").filter((line) => !line.trimStart().startsWith("//")).join("\n"), /Owner not stated/);
  const { appIcon } = await import("../web/shell/icons.mjs");
  assert.match(appIcon("openrig"), /ring-sm/); assert.doesNotMatch(appIcon("openrig"), />O</);
  // Every agent type has a mark that reads on dark AND light; never the "·" tile.
  for (const app of ["claude-code", "codex", "claude", "chatgpt", "pi", "openrig", "studio", "some-new-app", "", null, undefined]) assert.doesNotMatch(appIcon(app), />·</, String(app));
  assert.match(appIcon("claude"), /fill="#d97757"/i, "Claude's spark in its terra cotta, not black (the kit's one Claude orange)");
  assert.match(appIcon("chatgpt"), /fill="currentColor"/, "the OpenAI blossom follows the ink colour");
  // Kit 1.7.0: the marks come from the kit's registry. Pi has its real mark there now (source and licence in the kit's NOTICE).
  assert.match(appIcon("studio"), /ring-sm/); assert.match(appIcon("pi"), /^<span class="pi" aria-hidden="true"><svg /); assert.match(appIcon("unknown-app"), /class="pi unk"/);
  assert.doesNotMatch(src("web/shell/icons.mjs"), /data:image\/png|<svg viewBox/, "no copied marks left: the kit's registry is the one source");
  assert.match(src("web/shell/studio.css"), /\.pi\{[^}]*color:var\(--ink\)/);
});

test("the scale, inset lines, no dead demo styles, no off-grid 10px spacing in the shell", () => {
  const css = src("web/shell/studio.css"), app = src("web/shell/app.mjs");
  assert.doesNotMatch(css, /font-size:15px/); assert.doesNotMatch(css, /#635bff/i);
  assert.doesNotMatch(css, /\.md-table th, \.md-table td \{[^}]*1px solid/);
  assert.doesNotMatch(css, /(padding|margin|gap)[a-z-]*:[^;}]*\b10px/);
  assert.doesNotMatch(app, /(padding|margin):[^;"]*\b10px/);
});
