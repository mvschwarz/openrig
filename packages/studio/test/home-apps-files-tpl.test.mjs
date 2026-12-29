// Home, Apps and Files draw through the template layer (shell/tpl.mjs). What a person meets runs in a browser:
// test/browser/home.html, apps.html and files.html (harness.run()). Here, the source is pinned: no innerHTML writes and no hand escaping.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const src = (place) => fs.readFileSync(new URL(`../web/places/${place}/index.mjs`, import.meta.url), "utf8");

for (const place of ["home", "apps", "files"]) {
  test(`${place} draws through the template layer: no innerHTML writes, no hand escaping, nothing from vendor/ directly`, () => {
    const s = src(place);
    assert.doesNotMatch(s, /\.innerHTML\s*=/);
    assert.doesNotMatch(s, /insertAdjacentHTML|outerHTML\s*=/);
    assert.doesNotMatch(s, /\besc\(/);
    assert.doesNotMatch(s, /vendor\/lit-html/);
    assert.match(s, /from "\.\.\/\.\.\/shell\/tpl\.mjs"/);
  });
}

test("live lists are keyed, and trusted() is used only where the template layer allows it", () => {
  // Home is the Press: the day spine's rows are keyed (each occurrence of a post under its own journal); Latest moved to Work, still keyed.
  assert.match(src("home"), /repeat\(rows, \(x\) => x\.k, \(x\) => x\.t\)/);
  assert.match(fs.readFileSync(new URL("../web/places/work/latest.mjs", import.meta.url), "utf8"), /repeat\(items, \(i, n\) => i\.id \?\? n, row\)/);
  assert.match(src("apps"), /repeat\(items, \(a\) => keyOf\(a, apps\), row\)/);
  assert.match(src("apps"), /repeat\(groups\.flatMap\(\(g\) => g\.items\), \(a\) => keyOf\(a, apps\), card\)/, "the cards are keyed the same way");
  // v2 Files: the browser's rows are keyed by kind and name.
  assert.match(src("files"), /repeat\(rows, \(r\) => `\$\{r\.dir \? "d" : "f"\}:\$\{r\.name\}`,/);
  // Files: markdown() output only. Home: Work's whoHtml/endedWhoHtml strings, which escape their own values (until Work draws them).
  const code = (n) => src(n).replace(/^\s*\/\/.*$/gm, "");   // the calls, not the comments that describe them
  // Files: trusted() only for markdown()'s output, the kit's own icon() SVG (a fixed or kind-chosen name, never a file's words), and the kit's
  // waiting() with fixed words (it escapes them).
  for (const [, arg] of code("files").matchAll(/trusted\(([^)]*)\)/g)) assert.ok(arg === "rendered" || /icon\((name|k|"[a-z-]+"), \{ size: 14 \}$/.test(arg) || /^waiting\("[^"]*"$/.test(arg), arg);
  // Home: trusted() only for the kit's own icon() SVG (a fixed name), markdown()'s escape-first output for a post (h), and the kit's waiting
  // mark with fixed words (its own escape).
  for (const [, arg] of code("home").matchAll(/trusted\(((?:[^()]|\([^()]*\))*)\)/g)) assert.ok(arg === "h" || /icon\((name|"[a-z-]+"), \{ size: 14 \}\)/.test(arg) || /^waiting\(("[^"]*"|PWORDS\.reading)\)$/.test(arg), arg);
  // Apps: trusted() only for markdown()'s output (an app's About page), as in Files; never an app's own name or words.
  const appsTrusted = [...code("apps").matchAll(/trusted\(([^)]*)\)/g)].map((m) => m[1]);
  assert.deepEqual(appsTrusted, ["rendered"]);
  assert.match(code("apps"), /const rendered = await markdown\(r\.text, \{ ctx, localFiles: false, appLinks: false, signal \}\)/);
});
