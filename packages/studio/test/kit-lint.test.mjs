// The kit's lint on Studio's own code (kit 1.7.0): no px font sizes and no hex colours outside
// web/kit/, against a baseline that may only go down. The page rebuilds on the kit take it toward zero; a change that adds one fails here.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { lint, check, sources, uncomment } from "../web/kit/lint.mjs";

const root = new URL("../web/", import.meta.url).pathname, SKIP = ["kit", "shell/vendor", "shell/openrig-shell-demo.html"];
const baseline = JSON.parse(fs.readFileSync(new URL("./kit-lint.baseline.json", import.meta.url), "utf8"));

test("Studio's px font sizes and hex colours don't go past the baseline (it only goes down: node web/kit/lint.mjs --update)", () => {
  const r = check(lint(sources(root, SKIP)), baseline);
  assert.ok(r.ok, `went up: ${r.over.join(", ")} (${JSON.stringify(r.counts)} vs ${JSON.stringify(baseline)}); use the kit's tokens`);
});

test("what the lint counts: px font sizes in CSS, style objects and font shorthands; hex colours in a value position, never an anchor", () => {
  const hits = lint([{ rel: "a.css", text: ".a { font-size: 13px; color: #9d9a91 }\n.b { font: 500 12px/16px var(--or-sans); background: rgb(1 2 3) }" },
    { rel: "b.mjs", text: 'const s = { fontSize: 14, color: "#fff" };\nhtml`<a href="#add">Add</a><b style="font-size:11px">x</b>`;' }]);
  assert.deepEqual(hits.fontPx.map((h) => h.text), ["font-size: 13px", "font: 500 12px", "fontSize: 14", "font-size:11px"]);
  assert.deepEqual(hits.hex.map((h) => h.text), ["#9d9a91"], "a colour after ':'; the quoted '#fff' in a JS string and the #add anchor aren't counted");
  assert.deepEqual(check(hits, { fontPx: 4, hex: 1 }), { ok: true, counts: { fontPx: 4, hex: 1 }, baseline: { fontPx: 4, hex: 1 }, over: [], under: [] });
  assert.deepEqual(check(hits, { fontPx: 3, hex: 1 }).over, ["fontPx"]);
});

test("comments aren't counted (1.7.1): an issue number like #158 isn't a colour; line numbers hold; a glob or a URL isn't a comment", () => {
  const text = '// fixed in #158 (font-size: 13px)\n.a { color: #9d9a91 } /* was #3353 */\n{/* hydration error #418 */}<!-- #2855 -->\nconst g = "lib/**/x.css", u = "https://a.b/#c"; const c = { color: "#abc" }; .b { color: #fff }';
  assert.equal(uncomment(text).split("\n").length, 4);
  const hits = lint([{ rel: "a.tsx", text }]);
  assert.deepEqual(hits.fontPx, []);
  assert.deepEqual(hits.hex.map((h) => `${h.line} ${h.text}`), ["2 #9d9a91", "4 #fff"]);
});
