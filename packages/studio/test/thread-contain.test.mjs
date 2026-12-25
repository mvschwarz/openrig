// A conversation thread contains its own absolutely positioned descendants. Each external link in an answer carries a hidden
// "(opens in a new tab)" (.vh, position:absolute). Without a positioned ancestor inside the thread, those labels were laid out against
// .vmain and gave it a long blank scroll of its own beside the thread's (a 7,223-character sourced answer on a served Studio).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const src = (p) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");

test("the thread (.conv-b) is the positioned ancestor of what it holds", () => {
  const css = src("web/shell/studio.css");
  assert.match(css, /\.conv-b\{[^}]*overflow:auto[^}]*position:relative[^}]*\}/);
  // .vh stays the visually hidden pattern (it's why the thread must contain it).
  assert.match(css, /\.vh\{position:absolute;/);
  // The page's outer scroller is still positioned (its own absolute children rely on it); the thread now contains its own.
  assert.match(css, /\.vmain\{position:relative\}/);
});

test("a folded network answer clips its own hidden labels too (the fold is positioned)", () => {
  const agents = src("web/places/agents/index.mjs");
  assert.match(agents, /data-answer-body="\$\{i\}" style="position:relative\$\{long && !open \? ";max-height:144px;overflow:hidden" : ""\}"/);
});

test("external links in Markdown still carry the hidden new-tab words for screen readers", () => {
  assert.match(src("web/shell/markdown.mjs"), /<span class="vh"> \(opens in a new tab\)<\/span>/);
});
