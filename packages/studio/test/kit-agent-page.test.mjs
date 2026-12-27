// Kit 1.10.0: the parts an agent's page needs (Studio's v2 agent page): a conversation, lined facts, a select beside the search, and a
// stacked table's cells on a phone no longer held at the app's 38px row height. Rules read from components.css as shipped.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const css = fs.readFileSync(new URL("../web/kit/components.css", import.meta.url), "utf8");
const ref = fs.readFileSync(new URL("../web/kit/reference.html", import.meta.url), "utf8");
const rule = (sel) => new RegExp(`(^|\\n)${sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`).exec(css)?.[2] ?? "";

test("a stacked table's cell on a phone is as tall as its words, inside the app (after the 38px and .dense 33px rules)", () => {
  const at = css.indexOf("@media (max-width: 767px) { :where(openrig-shell, .or-app) .or-table.stack td { height: auto; } }");
  assert.ok(at > 0, "the phone rule, app-scoped and heavier than the row height");
  assert.ok(at > css.indexOf(":where(openrig-shell, .or-app) .or-table.dense td { height: 33px; }"), "after .dense, which has the same weight");
});

test("the conversation: the agent's label over plain text, yours a bubble on the right, a day's line, the composer on one row", () => {
  // 1.23.0, the design: 14px between messages; the person's bubble on control-on, at most 520px.
  assert.match(rule(".or-thread"), /display: flex; flex-direction: column; gap: 14px;/);
  assert.match(rule(".or-msg.me"), /align-self: flex-end; max-width: min\(520px, 85%\);/);
  assert.match(rule(".or-msg.me .or-msg-text"), /padding: 9px 12px; border-radius: var\(--or-radius-bubble, 10px\); background: var\(--or-control-on, #2a2a25\);/);
  assert.match(rule(".or-msg-text"), /color: var\(--or-text-agent, var\(--or-text\)\);/);
  assert.match(rule(".or-day"), /align-self: center;[^}]*color: var\(--or-muted\);/);
  assert.match(rule(".or-composer"), /display: flex;[^}]*box-shadow: inset 0 1px 0 var\(--or-line\);/);
  assert.match(css, /openrig-shell\[narrow\] \.or-composer \{ padding: 8px 12px; \}/);
});

test("lined facts and the select: a rule under each fact; the select 30px on the control ring, 16px on a phone", () => {
  assert.match(rule(".or-kv.lined > :is(dt, dd)"), /padding: 12px 0; box-shadow: var\(--or-edge-bottom\);/);
  assert.match(rule(".or-select"), /height: 30px;[\s\S]*box-shadow: var\(--or-edge\);[\s\S]*appearance: none;/);
  assert.doesNotMatch(rule(".or-select"), /url\(/, "the chevron is drawn in CSS, no image to load");
  assert.match(css, /@media \(max-width: 767px\) \{ \.or-select, \.or-select\.lg, \.or-composer textarea, \.or-cbox textarea \{ font-size: 16px; \} \}/);
  assert.match(rule(".or-searchbar > .or-select"), /margin-left: auto;/);
});

test("forced colours: the new parts keep their edges, and only in the final block", () => {
  const fc = css.slice(css.lastIndexOf("@media (forced-colors: active) {"));
  assert.equal(css.indexOf("@media (forced-colors: active) {"), css.lastIndexOf("@media (forced-colors: active) {"), "one block");
  assert.match(fc, /\.or-cbox \{ outline: 1px solid CanvasText;[^}]*\} \.or-cbox:focus-within \{ outline: 2px solid Highlight;/, "the chat box's edge and focus are outlines, as its shadows are dropped (1.35.3)");
  for (const s of [".or-select", ".or-msg.me .or-msg-text", ".or-composer { border-top", ".or-kv.lined > :is(dt, dd) { border-bottom"]) assert.ok(fc.includes(s), s);
});

test("the reference shows each new part", () => {
  for (const id of ["v2-conversation", "v2-kv-lined", "v2-select"]) assert.match(ref, new RegExp(`<h3 id="${id}">`));
  assert.match(ref, /<div class="or-msg me"><div class="or-msg-text">/);
  assert.match(ref, /<select class="or-select" aria-label="Order">/);
});

// Kit 1.11.0 (Studio's v2 pages 3-5): the document icon, chips that are links, actions in words.
test("1.11.0: 'document' is Lucide's file-text, its body the vendored file's paths", async () => {
  const { ICONS } = await import("../web/kit/icons.mjs");
  const svg = fs.readFileSync(new URL("../web/kit/icons/file-text.svg", import.meta.url), "utf8");
  assert.match(svg, /^<!-- @license lucide-static v1\.77\.0 - ISC -->/);
  const paths = [...svg.matchAll(/<path d="([^"]+)" \/>/g)].map((m) => `<path d="${m[1]}"/>`).join("");
  assert.equal(ICONS.document.file, "file-text.svg"); assert.equal(ICONS.document.body, paths);
});

test("1.11.0: a link chip has no underline and the chip's hover and focus; an action in words has none either and never goes under #8d8a82", () => {
  assert.match(rule("a.or-chip"), /text-decoration: none;/);
  assert.match(rule("a.or-chip:focus-visible"), /outline: var\(--or-focus\);/);
  assert.match(rule(".or-act"), /text-decoration: none;/);
  assert.match(rule(".or-act.main"), /color: var\(--or-signal\);/);
  assert.match(css, /\.or-act:is\(:disabled, \[aria-disabled="true"\]\) \{ color: var\(--or-placeholder, var\(--or-muted\)\);/);
  assert.doesNotMatch(css.slice(css.indexOf(".or-act {")), /\.or-act[^{]*\{[^}]*var\(--or-off\)/, "no --or-off text on an action");
  for (const id of ["v2-link-chips", "v2-acts"]) assert.match(ref, new RegExp(`<h3 id="${id}">`));
});

// Kit 1.12.0 (Studio's v2 Needs you and Work): held-back items, done rows, show more, a zero chip, steps, a folding tree group, the hash icon.
test("1.12.0: the held-back button is never a pill; the done row is one line; the zero chip and steps never go under #8d8a82 for words", () => {
  assert.match(rule(".or-held"), /border-radius: var\(--or-radius-control\);/);
  assert.doesNotMatch(rule(".or-held"), /999px/);
  assert.match(rule(".or-done-row"), /display: flex;/);
  assert.match(rule(".or-done-title"), /text-overflow: ellipsis; white-space: nowrap;/);
  assert.match(css, /\.or-chip:is\(\.zero, \[data-zero\]\), \.or-chip:is\(\.zero, \[data-zero\]\) \.or-chip-count \{ color: var\(--or-placeholder, var\(--or-muted\)\); \}/);
  assert.match(rule(".or-steps.warn > :is(span, i):is(.done, .on)"), /var\(--or-wait\)/);
  assert.match(rule(".or-more"), /width: 100%;/);
});

test("1.12.0: a folding tree group needs no script: its summary is a tree row with the toggle's chevron, turned when open", () => {
  assert.match(rule(".or-tree-fold > summary"), /list-style: none;/);
  assert.match(rule(".or-tree-fold[open] > summary::before"), /rotate\(135deg\)/);
  for (const id of ["v2-held", "v2-done-row", "v2-more", "v2-chip-zero", "v2-steps", "v2-tree-fold"]) assert.match(ref, new RegExp(`<h3 id="${id}">`));
  assert.match(ref, /<details class="or-tree-fold" open><summary class="or-tree-row" data-level="0">/);
});

test("1.12.0: 'hash' is Lucide's hash, its body the vendored file's lines", async () => {
  const { ICONS } = await import("../web/kit/icons.mjs");
  const svg = fs.readFileSync(new URL("../web/kit/icons/hash.svg", import.meta.url), "utf8");
  assert.match(svg, /^<!-- @license lucide-static v1\.77\.0 - ISC -->/);
  const lines = [...svg.matchAll(/<line ([^/]+?) \/>/g)].map((m) => `<line ${m[1]}/>`).join("");
  assert.deepEqual([ICONS.hash.file, ICONS.hash.body], ["hash.svg", lines]);
});

test("1.12.1: .or-act.danger is the spec's red, on hover too; the reference shows it", () => {
  assert.match(css, /\.or-act\.danger, \.or-act\.danger:hover \{ color: var\(--or-danger\); \}/);
  assert.ok(css.indexOf(".or-act.danger, .or-act.danger:hover") > css.indexOf(".or-act:hover {"), "after the plain hover, which would ink it");
  assert.match(ref, /<button class="or-act danger" type="button">Remove<\/button>/);
});

// Kit 1.13.0 (Studio's v2 Apps): a link card, a pressed button, and the search key's script.
test("1.13.0: a link card's one link stretches over it; other controls stay their own targets; a pressed button is raised on the ink's ring", () => {
  assert.match(rule(".or-card.link"), /position: relative;[^}]*padding: 0;/);
  assert.match(rule(".or-card-link::after"), /position: absolute; inset: 0;/);
  assert.match(css, /\.or-card\.link :is\(a, button\):not\(\.or-card-link\) \{ position: relative; z-index: 1; \}/);
  assert.match(css, /\.or-btn\[aria-pressed="true"\], \.or-btn\[aria-pressed="true"\]:hover \{ background: var\(--or-raised\); box-shadow: inset 0 0 0 1px var\(--or-text\);/);
  for (const id of ["v2-link-card", "v2-pressed"]) assert.match(ref, new RegExp(`<h3 id="${id}">`));
});

test("1.13.0 search-key.mjs: '/' focuses the search showing the key hint, never while typing, never with a modifier, never a hidden one", async () => {
  const { installSearchKey, searchKeyTarget, takesText } = await import("../web/kit/search-key.mjs");
  const input = (drawn = true) => ({ focused: false, disabled: false, focus() { this.focused = true; }, getClientRects: () => (drawn ? [1] : []) });
  const search = (inp, hint = true) => ({ querySelector: (s) => (s === ":scope > .or-key" ? (hint ? {} : null) : s === "input" ? inp : null) });
  const hidden = input(false), noHint = input(), shown = input();
  const root = { querySelectorAll: (s) => (s === ".or-search" ? [search(noHint, false), search(hidden), search(shown)] : []) };
  assert.equal(searchKeyTarget(root), shown, "the first DRAWN search that shows the hint");
  let listener = null;
  const doc = { addEventListener: (t, f) => { if (t === "keydown") listener = f; }, removeEventListener: (t, f) => { if (listener === f) listener = null; } };
  const off = installSearchKey(root, { doc });
  const press = (over = {}) => { const e = { key: "/", target: { closest: () => null }, defaultPrevented: false, prevented: false, preventDefault() { this.prevented = true; }, ...over }; listener(e); return e; };
  assert.equal(press({ ctrlKey: true }).prevented, false, "with a modifier: the browser's");
  assert.equal(press({ target: { closest: (s) => (s.includes("input") ? {} : null) } }).prevented, false, "while typing: the person's slash");
  assert.equal(press({ key: "?" }).prevented, false);
  assert.equal(shown.focused, false);
  assert.equal(press().prevented, true); assert.equal(shown.focused, true);
  assert.equal(takesText({ closest: () => null }), false);
  // A text field inside a shadow root reaches the document retargeted to its host; composedPath()[0] is the field.
  const host = { closest: () => null }, field = { closest: (q) => (q.includes("input") ? {} : null) };
  shown.focused = false;
  assert.equal(press({ target: host, composedPath: () => [field, host] }).prevented, false, "typing in a shadow-root field keeps its slash");
  assert.equal(press({ target: host, composedPath: () => [{ isContentEditable: true, closest: () => null }, host] }).prevented, false, "an editable region too");
  assert.equal(shown.focused, false);
  off(); assert.equal(listener, null, "unwired");
});

test("1.13.1: one step bar: .or-steps is defined once, segments are span or i, done is .done or .on", () => {
  assert.equal((css.match(/^\.or-steps \{/gm) ?? []).length, 1, "no second copy of the part");
  assert.match(rule(".or-steps > :is(span, i)"), /flex: 1; height: 4px;/);
  assert.match(rule(".or-steps > :is(span, i):is(.done, .on)"), /var\(--or-text-2\)/);
  assert.doesNotMatch(css, /max-width: 250px/, "the page sets its width");
});

// One rule per part (kit 1.13.1: 1.12.0 had added a second .or-steps beside the agent card's). A top-level class rule appears once in
// components.css; a variant or a scope (.x.y, :where(...) .x, a media block's indented rule) is its own selector, not a second copy.
test("every top-level class rule in components.css is defined once (no second copy of a part)", () => {
  const tops = [...css.matchAll(/^(\.[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*) \{/gm)].map((m) => m[1]);
  const twice = tops.filter((s, i) => tops.indexOf(s) !== i);
  assert.deepEqual([...new Set(twice)], [], `defined twice: ${[...new Set(twice)].join(", ")}`);
});

// Kit 1.14.0 (Studio's v2 Sign-ins): a state in its colour, a 36px logo, numbered steps of a flow.
test("1.14.0: the state word takes its dot's colour; .or-logo.md is 36px; .or-flow numbers an ol, apart from the .or-steps bar", () => {
  assert.match(rule(".or-status.ok"), /color: var\(--or-ok\);/);
  assert.match(rule(".or-status.off"), /color: var\(--or-muted\);/);
  assert.match(css, /\.or-logo\.md \{ width: 36px; height: 36px;/);
  assert.match(rule(".or-flow"), /counter-reset: or-flow;/);
  assert.match(css, /\.or-flow > li::before \{ content: counter\(or-flow\) "\.";/);
  assert.match(rule(".or-flow > li"), /align-items: baseline;/, "1.14.1: the number on the step's first line");
  assert.match(ref, /<h3 id="v2-signins">/);
  assert.match(ref, /<ol class="or-flow" role="list">/, "VoiceOver keeps a list-style:none list a list only with role=list");
});

test("1.14.2: the account button stays round as a menu's summary; the shell's Help turns the accent on hover or focus", () => {
  assert.match(css, /\.or-menu > summary\.or-avatar \{ min-width: 32px; width: 32px; height: 32px; padding: 0; border-radius: 50%; \}/);
  assert.ok(css.indexOf(".or-menu > summary.or-avatar {") > css.indexOf(".or-menu > summary {"));
  const shell = fs.readFileSync(new URL("../web/kit/openrig-shell.mjs", import.meta.url), "utf8");
  assert.match(shell, /\.ors-help ::slotted\(a:hover\), \.ors-help ::slotted\(a:focus-visible\)[^{]*\{ color: var\(--or-signal/);
});

test("1.15.0: an open tree row hides its count and dot (they give way to the rows it shows); a closed row keeps them", () => {
  assert.match(css, /\n\.or-tree-row:has\(> \.or-tree-toggle\[aria-expanded="true"\]\) > \.or-tree-item > :is\(\.or-tree-count, \.or-dot\) \{ display: none; \}/);
  assert.doesNotMatch(css, /aria-expanded="false"\]\) > \.or-tree-item > :is\(\.or-tree-count/, "only the open row");
});

test("1.16.0 reach.mjs: the own-computer check is the kit's, dependency-free, and Studio's shell path re-exports the same functions", async () => {
  const src = fs.readFileSync(new URL("../web/kit/reach.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /^\s*import\s/m, "no dependencies");
  const kit = await import("../web/kit/reach.mjs"), shell = await import("../web/shell/reach.mjs");
  for (const k of ["reachState", "shouldCheckQuietly", "localNetworkPermission", "studioMayFetch", "notReachablePanel", "NOT_REACHABLE", "BLOCKED", "BLOCKED_PANEL", "NOT_ALLOWED_PANEL", "TRY_AGAIN", "OPEN_TO_CHECK", "OLDER_CORE", "ADDRESSES_LINE"])
    assert.equal(shell[k], kit[k], k);
  assert.deepEqual(await kit.reachState(null, { id: "x" }), { state: "older" });
  assert.deepEqual(await kit.reachState([], { id: "x" }), { state: "unreachable" });
});


test("1.23.0, the agent head: the name 22/500 with a bare 20px mark, the state as a mono chip (padding 4px 8px, 0.1em, 6px dot), 12px crumbs", () => {
  assert.match(rule(".or-agent-title"), /gap: 8px 10px;[^}]*font: 500 22px\/28px var\(--or-sans\);/);
  assert.match(rule(".or-agent-mark :is(svg, img, .or-mark)"), /width: 20px; height: 20px;/);
  assert.match(rule(".or-chip.mono.or-agent-chip, .or-agent-chip"), /gap: 6px; padding: 4px 8px; letter-spacing: 0\.1em; line-height: 16px;/, "three classes, so the shell's mono rule doesn't win (1.23.1)");
  assert.match(rule(".or-agent-chip > .or-dot"), /width: 6px; height: 6px;/);
  assert.match(rule(".or-chip.mono"), /text-transform: uppercase;/, "the chip's capitals come from .or-chip.mono");
  assert.match(rule(".or-agent-crumbs"), /font-size: 12px;/);
  assert.doesNotMatch(rule("openrig-shell[narrow] .or-agent-title"), /font-size/, "the name stays 22px on a phone");
});
