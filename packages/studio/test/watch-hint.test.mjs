// The Watch hint: typing or pasting into a Watch terminal says so, with Type, and sends
// nothing. Clicks, Tab, Esc and Ctrl/Cmd shortcuts stay quiet.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { typesKey, watchKeys, WATCH_WORDS } from "../web/places/agents/watch-hint.mjs";

test("the words, as written", () => {
  assert.equal(WATCH_WORDS.line("workshop-lead"), "You're watching workshop-lead. Choose Type to write to it.");
  assert.equal(WATCH_WORDS.type, "Type");
});

test("a key that would type is one; a modifier, Tab, Esc, a function key, a Ctrl/Cmd shortcut or an IME composition isn't", () => {
  for (const key of ["a", "Z", "1", " ", "é", "😀", "Enter", "Backspace", "Delete", "ArrowUp", "ArrowLeft"]) assert.equal(typesKey({ key }), true, key);
  assert.equal(typesKey({ key: "A", shiftKey: true }), true, "Shift is still typing");
  for (const e of [{ key: "Shift" }, { key: "Control" }, { key: "Meta" }, { key: "Alt" }, { key: "Tab" }, { key: "Escape" }, { key: "F5" }, { key: "PageDown" },
    { key: "c", metaKey: true }, { key: "c", ctrlKey: true }, { key: "a", metaKey: true }, { key: "v", ctrlKey: true }, { key: "a", isComposing: true }, {}, null])
    assert.equal(typesKey(e), false, JSON.stringify(e));
});

test("in Watch: a typing key or a paste shows the hint and is stopped there; other keys pass untouched; the signal ends it", () => {
  const box = new EventTarget(), ctrl = new AbortController(); let shown = 0;
  watchKeys(box, () => { shown++; }, ctrl.signal);
  const key = (k, extra = {}) => { const e = new Event("keydown", { cancelable: true }); Object.assign(e, { key: k, ...extra }); box.dispatchEvent(e); return e.defaultPrevented; };
  assert.equal(key("x"), true); assert.equal(shown, 1, "a letter: the hint, and the key goes nowhere");
  assert.equal(key("c", { metaKey: true }), false); assert.equal(key("Tab"), false); assert.equal(shown, 1, "copy and Tab: nothing said, nothing stopped");
  const paste = new Event("paste", { cancelable: true }); box.dispatchEvent(paste);
  assert.equal(paste.defaultPrevented, true); assert.equal(shown, 2, "a paste: the hint");
  ctrl.abort(); key("y"); assert.equal(shown, 2, "after leaving the page, nothing");
});

test("the terminal wires it only in Watch, where Studio can type, and its Type button switches like the Watch/Type control", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  const at = src.indexOf("term.open(tv);"), wired = src.indexOf("watchKeys(tv,", at);
  assert.ok(at > 0 && wired > at && wired - at < 600, "right after the terminal opens, inside the branch that has a socket (r.ws)");
  assert.ok(src.slice(at, wired).includes('if (mode !== "type")'), "only in Watch");
  assert.match(src, /data-watch-type @click=\$\{toType\}>\$\{WATCH_WORDS\.type\}<\/button>/, "Type is the same toType as the permission banner's");
  assert.match(src, /<div id="twatch" class="twatch" role="status" hidden><\/div>/);
  // Type goes through choose(), as the Watch/Type control does: a local terminal remembers termMode, a paired one takes the one-shot
  // flag (a paired terminal always opens in Watch).
  assert.match(src, /const toType = \(\) => choose\("type"\);/, "toType switches as the segmented control does");
  assert.match(src, /const choose = \([^)]*\) => \{ if \(paired\) pairedTypeChosen\(m === "type" \? pairedKey : ""\); else ctx\.store\.set\("termMode", m\);/);
});
