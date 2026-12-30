// A page that brings no styling of its own gets Press's quiet reading style; only real markup counts as styling, never text that mentions it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { styled } from "../server/places/lib/press-read.mjs";

test("a <style> element or a style attribute is styling; the words in a header, a comment or a title aren't", () => {
  assert.equal(styled("<html><head><style>p{color:red}</style></head><body><p>x</p></body></html>"), true);
  assert.equal(styled('<p style="color:red">x</p>'), true);
  assert.equal(styled('<script type="application/json">{"title":"Working with <style>"}</script><p>plain</p>'), false);
  assert.equal(styled("<!-- a style= example --><p>plain</p>"), false);
  assert.equal(styled("<title>Using <style> well</title><p>plain</p>"), false);
  assert.equal(styled("<p>Write style= on an element to colour it.</p>"), false);
});
