// An app's declared header half (the SDK's {t:"header"} contract,
// contract/shell-protocol.md) is rendered in the Apps place's bar, and its clicks go back to that frame as {t:"header-action", id}.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { headerState, HEADER_ACTIONS_MAX } from "../web/places/apps/index.mjs";

test("header: every field optional; an absent crumb keeps the default, an empty one clears it; malformed actions are skipped", () => {
  assert.equal(headerState({ t: "open-surface", id: "x" }), null); assert.equal(headerState(null), null); assert.equal(headerState("header"), null);
  assert.deepEqual(headerState({ t: "header" }), { actions: [], dropped: [], declared: 0 });
  const files = headerState({ t: "header", title: "Files", actions: [{ id: "save", label: "Save" }, { id: "raw", label: "Raw", on: true }, { id: "download", label: "Download" }] });
  assert.equal(files.title, "Files"); assert.equal("crumb" in files, false, "Files omits the crumb on purpose: the default stays");
  assert.deepEqual(files.actions, [{ id: "save", label: "Save", on: false }, { id: "raw", label: "Raw", on: true }, { id: "download", label: "Download", on: false }]);
  assert.equal(headerState({ t: "header", crumb: "" }).crumb, "", "an empty crumb is not an absent one");
  assert.deepEqual(headerState({ t: "header", actions: [{ id: "a" }, { label: "B" }, { id: "", label: "C" }, 7, { id: "ok", label: "OK" }] }).actions, [{ id: "ok", label: "OK", on: false }]);
});

test("header: at most six actions; the rest are named as dropped, with how many were declared", () => {
  const eight = Array.from({ length: 8 }, (_, i) => ({ id: `a${i}`, label: `A${i}` }));
  const h = headerState({ t: "header", actions: eight });
  assert.equal(HEADER_ACTIONS_MAX, 6); assert.equal(h.actions.length, 6); assert.deepEqual(h.dropped, ["a6", "a7"]); assert.equal(h.declared, 8);
});

test("the place answers it only from its own frame and origin, replies to that frame, and warns + tells the app on overflow", () => {
  const src = fs.readFileSync(new URL("../web/places/apps/index.mjs", import.meta.url), "utf8");
  assert.match(src, /if \(e\.source !== frame\.contentWindow \|\| e\.origin !== location\.origin\) return;\n\s+const h = headerState\(e\.data\);/, "the same guard as open-surface");
  assert.match(src, /const reply = \(m\) => frame\.contentWindow\?\.postMessage\(m, location\.origin\);/);
  assert.match(src, /@click=\$\{\(\) => reply\(\{ t: "header-action", id: x\.id \}\)\}/);
  assert.match(src, /reply\(\{ t: "header-overflow", limit: HEADER_ACTIONS_MAX, declared: h\.declared, dropped: h\.dropped \}\)/);
  assert.match(src, /console\.warn\(`\$\{a\.name\}: the header shows at most/);
  assert.match(src, /if \(frame && !a\.own\) \{/, "never for the project app on its own origin");
});
