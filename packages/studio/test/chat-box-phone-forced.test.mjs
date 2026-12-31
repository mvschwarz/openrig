// Studio's own chat box (.v2a-cbox, the agent page's and the first message's) keeps the two fixes the kit gave its .or-cbox (1.35.1, 1.35.3):
// 16px on a phone, so iOS doesn't zoom the page when the box is tapped (it was 15px), and an edge and a focus that
// forced colors can draw (the edge and the ring are shadows, which that mode drops: the box and its focus vanished).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const css = fs.readFileSync(new URL("../web/shell/studio.css", import.meta.url), "utf8");

test("on a phone the conversation's box and the first message's box are 16px", () => {
  assert.match(css, /@media \(max-width: 767px\)\{\.v2a-composer \.v2a-cbox textarea,\.v2a-firstsend textarea\{font-size:16px\}\}/);
});

test("in forced colors the chat box draws its edge and its focus as outlines", () => {
  const forced = css.match(/@media \(forced-colors: active\)\{([^}]*\}[^}]*\})[^}]*\}/)?.[1] ?? "";
  assert.match(forced, /\.v2a-composer \.box\.v2a-cbox\{outline:1px solid CanvasText;outline-offset:-1px\}/);
  assert.match(forced, /\.v2a-composer \.box\.v2a-cbox:focus-within\{outline:2px solid Highlight;outline-offset:-2px\}/);
});
