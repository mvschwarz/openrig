// lit-html is vendored as pinned files (web/shell/vendor/lit-html, PROVENANCE.md has each sha256), and the
// Agents conversation draws through it. The live-update case itself runs in a browser: test/browser/conversation-live.html (harness.run()).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import crypto from "node:crypto";
import { messageKeys } from "../web/places/agents/index.mjs";

const V = new URL("../web/shell/vendor/lit-html/", import.meta.url);
test("the vendored lit-html files are exactly the pinned ones, with the licence", () => {
  const prov = fs.readFileSync(new URL("PROVENANCE.md", V), "utf8");
  assert.match(prov, /lit-html v3\.2\.1 \(BSD-3-Clause/);
  const pins = [...prov.matchAll(/^([0-9a-f]{64}) {2}(\S+)$/gm)];
  assert.ok(pins.length >= 7);
  for (const [, h, f] of pins) assert.equal(crypto.createHash("sha256").update(fs.readFileSync(new URL(f, V))).digest("hex"), h, f);
  assert.match(fs.readFileSync(new URL("LICENSE", V), "utf8"), /BSD 3-Clause License[\s\S]*Google LLC/);
});

test("message keys are stable for the same message and unique when two are alike", () => {
  const a = { from: "me", text: "hi", at: "2026-11-21T20:00:00Z" }, b = { from: "agent", text: "hello", at: "2026-11-21T20:01:00Z" };
  const k1 = messageKeys([a, b]), k2 = messageKeys([a, b, { from: "me", text: "new" }]);
  assert.deepEqual(k2.slice(0, 2), k1, "an appended message never changes the earlier keys");
  const twins = messageKeys([a, { ...a }]);
  assert.notEqual(twins[0], twins[1]);
  assert.equal(messageKeys([{ id: 7, text: "x" }])[0], "id:7");
});

test("the conversation draws through lit-html: no innerHTML writes and no hand escaping left in it", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  const conv = src.slice(src.indexOf("export async function conversation("), src.indexOf("// xterm.js (vendored"));
  assert.doesNotMatch(conv, /\.innerHTML\s*=/);
  assert.doesNotMatch(conv, /\besc\(/);
  // Keyed rows, one render per block (each loaded page and the newest window: the entries with day lines and asks, threadFlow; a run of
  // OpenRig notices is one entry).
  assert.match(conv, /const drawBlock = \(\/\*\* @type \{HTMLElement\} \*\/ el, \/\*\* @type \{any\[\]\} \*\/ items, unsure = false\) => render\(html`\$\{unsure \? html`<p class="sub" role="note" data-page-unsure>\$\{SESSION_WORDS\.unsure\}<\/p>` : nothing\}\$\{repeat\(items, \(e\) => e\.key, entry\)\}`, el\);/);
});
