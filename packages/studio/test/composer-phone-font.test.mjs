// On a phone, a text box under 16px makes iOS zoom the page on focus, and it stays zoomed after Done (a conversation's message box at 15px,
// --or-body-size). The conversation's box and the first-message box take 16px below 768px, after the rule that sets their font, as the
// kit's own boxes do.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

test("the conversation's boxes are 16px on a phone, declared after their font", () => {
  const css = fs.readFileSync(new URL("../web/shell/studio.css", import.meta.url), "utf8");
  const rule = "@media (max-width: 767px){.v2a-composer .v2a-cbox textarea,.v2a-firstsend textarea{font-size:16px}}";
  assert.ok(css.includes(rule), "the phone rule");
  assert.ok(css.indexOf(rule) > css.indexOf(".v2a-composer .v2a-cbox textarea{flex:none;"), "after the font it corrects");
});
