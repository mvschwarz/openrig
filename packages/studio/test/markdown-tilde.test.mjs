import test from "node:test";
import assert from "node:assert/strict";
import { markdown } from "../web/shell/markdown.mjs";

const ctx = { href: () => "#", api: async () => ({ ok: false, status: 404 }) };
const md = (s, o = {}) => markdown(s, { ctx, ...o });

test("an answer naming two home paths isn't crossed out between them", async () => {
  const s = "I found no checkout code in ~/mproj, and the project spec (~/m/workspace/SPEC.md) doesn't mention pricing.";
  for (const breaks of [false, true]) {
    const h = await md(s, { breaks });
    assert.ok(!h.includes("<del>"), `nothing struck through (breaks ${breaks}): ${h}`);
    assert.ok(h.includes("~/mproj, and the project spec (~/m/workspace/SPEC.md)"), h);
  }
});

test("only ~~text~~ strikes through; a single ~ pair and a lone ~ stay as written", async () => {
  assert.match(await md("This is ~~gone~~ now."), /This is <del>gone<\/del> now\./);
  assert.match(await md("a ~b~ c"), /<p>a ~b~ c<\/p>/);
  assert.match(await md("about ~5 minutes, ~10 at most"), /<p>about ~5 minutes, ~10 at most<\/p>/);
  assert.match(await md("~~ not closed"), /<p>~~ not closed<\/p>/);
  assert.match(await md("~~**bold** gone~~"), /<del><strong>bold<\/strong> gone<\/del>/, "a strikethrough keeps its inner Markdown");
  assert.match(await md("`~/a` and ~/b and ~~old~~"), /<code>~\/a<\/code> and ~\/b and <del>old<\/del>/);
});
