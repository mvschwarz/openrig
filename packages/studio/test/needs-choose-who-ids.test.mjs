// Needs you's people picker reads two people of one name apart, as the account menu does (personSub: their email,
// or their id for a viewer the host sends emails). Two plain "Dee" buttons can't be told apart.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

test("the team view's picker reads two people of one name apart, as the account menu does (personSub)", async () => {
  const { everyoneTpl } = await import("../web/places/needs/index.mjs");
  const { toHtml } = await import("./browser/tpl-string.mjs");
  const two = [{ id: "dee", name: "Dee" }, { id: "dee2", name: "Dee" }, { id: "mo", name: "Mo" }];
  const html = toHtml(everyoneTpl({ everyone: true, people: two }));
  assert.match(html, /data-person="dee"[^>]*>Dee <span class="muted">· dee<\/span>/);
  assert.match(html, /data-person="dee2"[^>]*>Dee <span class="muted">· dee2<\/span>/);
  assert.match(html, /data-person="mo"[^>]*>Mo<\/button>/, "a unique name needs nothing beside it");
  const { personSub } = await import("../web/shell/people.mjs");
  assert.deepEqual(two.map((p) => personSub(p, two, { ids: false })), ["", "", ""], "no ids for a viewer the host sends no emails");
});

test("People's sidebar reads two people of one name apart too (personSub beside Viewing as)", () => {
  const src = fs.readFileSync(new URL("../web/places/people/index.mjs", import.meta.url), "utf8");
  assert.match(src, /here\.map\(\(p\) => row\(`m:\$\{p\.id\}`, String\(p\.name \?\? ""\), \[personSub\(p, people\.people, \{ ids: !!people\.bound \}\), viewing && p\.id === viewing \? PWORDS\.viewingAs : ""\]\.filter\(Boolean\)\.join\(" · "\), ""\)\)/);
});
