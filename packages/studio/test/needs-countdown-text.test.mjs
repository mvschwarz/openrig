// A held answer's countdown writes its span's text by hand each second ("Answering in 4 s ·", "Marking done in 4 s ·"). lit keeps a marker
// inside an element whose text is a child part, so a hand write deletes it and the next in-place redraw throws ("Cannot set properties of
// null (setting 'data')"). So both countdowns are bound as a property (.textContent), where lit keeps nothing inside the element.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const src = fs.readFileSync(new URL("../web/places/needs/index.mjs", import.meta.url), "utf8");

test("both countdown spans draw their text as a property, never as a child lit could lose; the tick writes the hold's own words", () => {
  assert.match(src, /<span role="status" data-answering=\$\{keyOf\(i\)\} \.textContent=\$\{ANSWER_WORDS\.answering\(secondsLeft\(held\)\)\}><\/span>/);
  assert.match(src, /data-step-held=\$\{q\.id\} data-answering=\$\{hk\} \.textContent=\$\{ANSWER_WORDS\.marking\(secondsLeft\(held\)\)\}><\/span>/);
  assert.doesNotMatch(src, /data-answering=\$\{[^}]+\}>\$\{/, "no countdown span with its text as a child");
  assert.match(src, /at\.textContent = h\.words\(secondsLeft\(h\)\)/);
});
