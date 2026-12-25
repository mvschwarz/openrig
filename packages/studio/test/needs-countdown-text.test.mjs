// A held answer's countdown writes its span's text by hand each second ("Answering in 4 s ·", "Marking done in 4 s ·"). lit keeps a marker
// inside an element whose text is a child part, so a hand write deletes it and the next in-place redraw throws ("Cannot set properties of
// null (setting 'data')"). So both countdowns are bound as a property (.textContent), where lit keeps nothing inside the element.
// Pressing Decide writes "Sending…" into its button the same way, so its text is a property too.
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

test("the countdown span and the Decide button draw their text as a property, never as a child lit could lose", () => {
  assert.match(src, /<span role="status" data-answering=\$\{keyOf\(i\)\} \.textContent=\$\{ANSWER_WORDS\.answering\(secondsLeft\(held\)\)\}><\/span>/);
  assert.match(src, /data-decide=\$\{keyOf\(i\)\} \.textContent=\$\{verb\}><\/button>/);
});

test("a step's hold passes its delay and then its words: never a function where the delay goes (it would send at once, with no Undo)", () => {
  assert.match(src, /function holdAnswer\(k, send, ms = answerTiming\.undoMs, words = ANSWER_WORDS\.answering\) \{/);
  assert.match(src, /holdAnswer\(stepHold\(keyOf\(it\), ds\.q\), [^\n]*?, answerTiming\.undoMs, ANSWER_WORDS\.marking\)\)/);
  // Already done and a step don't answer on a list that just moved, as an option and Done don't.
  assert.match(src, /const it = find\(ds\.already\); if \(!it \|\| justMoved\(\)\) return;/);
  assert.match(src, /if \(!it \|\| stepDone\(it, ds\.q\) \|\| justMoved\(\)\) return;/);
});
