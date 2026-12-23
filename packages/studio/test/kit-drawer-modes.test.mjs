// Kit 1.3.0: <or-drawer>'s two modes. DOING is modal (scrim, Tab trap, scroll lock);
// READING is beside the page (none of the three, so the page stays usable). On a phone both are a full-width sheet, and a beside drawer
// there behaves as the modal one. The element's DOM behaviour runs in the browser harness; this checks the rules it reads.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const kit = (f) => new URL(`../web/kit/${f}`, import.meta.url);

test("the modes: modal has the scrim, the Tab trap and the scroll lock; beside has none of them", async () => {
  const { MODES } = await import(kit("drawer.mjs"));
  assert.deepEqual(MODES.modal, { scrim: true, trap: true, lock: true });
  assert.deepEqual(MODES.beside, { scrim: false, trap: false, lock: false });
  assert.ok(Object.isFrozen(MODES) && Object.isFrozen(MODES.modal) && Object.isFrozen(MODES.beside));
});

test("mode=\"beside\" is beside; anything else, no attribute, or a phone is modal", async () => {
  const { modeOf, SHEET_MEDIA } = await import(kit("drawer.mjs"));
  assert.equal(modeOf("beside"), "beside");
  for (const a of [null, "", "modal", "Beside", "side"]) assert.equal(modeOf(a), "modal", String(a));
  assert.equal(modeOf("beside", true), "modal", "a full-width sheet on a phone covers the page: modal");
  assert.equal(SHEET_MEDIA, "(max-width: 767px)");
});

test("the element reads its mode for each of the three, and keeps it while open", () => {
  const src = fs.readFileSync(kit("drawer.mjs"), "utf8");
  assert.match(src, /this\._scrim\.hidden = !m\.scrim;/);
  assert.match(src, /if \(e\.key !== "Tab" \|\| !this\.rules\.trap\) return;/);
  assert.match(src, /if \(m\.lock\) this\.lock\(\);/);
  assert.match(src, /if \(this\.rules\.lock\) this\.unlock\(\);\n\s+this\._mode = null;/);
  assert.match(src, /d !== this && d\.isOpen && d\.rules\?\.lock/, "only another open MODAL drawer keeps the page locked");
  // No property named like an attribute a consumer sets (mode, open is the method the kit always had): React 19 assigns props as properties.
  assert.doesNotMatch(src, /get mode\(\)/);
});

test("one look: the beside panel's edge shadow and the phone sheet are in components.css; the reference page shows both modes", () => {
  const css = fs.readFileSync(kit("components.css"), "utf8");
  assert.match(css, /or-drawer\[mode="beside"\] > \.or-drawer \{ box-shadow:/);
  assert.match(css, /@media \(max-width: 767px\) \{ \.or-drawer \{ width: 100%; \} \}/);
  const ref = fs.readFileSync(kit("reference.html"), "utf8");
  assert.match(ref, /<or-drawer id="k-drawer"><div class="or-drawer" role="dialog" aria-modal="true"/);
  assert.match(ref, /<or-drawer id="k-beside" mode="beside"><div class="or-drawer" role="complementary" aria-labelledby="k-beside-title">/);
  // Its facts: label and value on one row (.or-kv), not a value indented under its label.
  assert.match(css, /\.or-kv \{ display: grid; grid-template-columns: minmax\(96px, max-content\) minmax\(0, 1fr\);/);
  assert.match(ref, /<div class="or-drawer-body"><dl class="or-kv"><dt>Runs in<\/dt>/);
});
