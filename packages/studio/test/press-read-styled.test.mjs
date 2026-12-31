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

test("styling is read tag by tag as a browser reads the page, never by removing text that can be reassembled", () => {
  // CodeQL on #5166: a removal pass can leave "<style" behind once a nested piece is taken out. Read as tags, these are what a browser sees.
  assert.equal(styled("<!--><style>p{color:red}</style>"), true, "<!--> ends the comment at once: the style after it is real");
  assert.equal(styled("<!-- x --!><p style=color:red>x</p>"), true, "--!> ends a comment too");
  assert.equal(styled("<scr<script>x</script>ipt><p>plain</p>"), false, "nothing reassembles into an element");
  assert.equal(styled("<textarea><style>p{}</style></textarea><p>plain</p>"), false, "a textarea's text isn't markup");
  assert.equal(styled('<a title="a > b" style="color:red">x</a>'), true, "a quoted > doesn't end the tag early");
  assert.equal(styled("<svg><title/><style>p{}</style></svg>"), true, "an SVG <title/> isn't a raw-text element");
  assert.equal(styled("<p data-style=1 stylex=2>x</p>"), false, "only the style attribute itself");
  assert.equal(styled(""), false); assert.equal(styled(/** @type {any} */ (null)), false);
});
