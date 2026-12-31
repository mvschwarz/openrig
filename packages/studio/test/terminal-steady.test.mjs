// The Terminal's view holds still: a refit never answers its own scrollbar change.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { refitWanted, REFIT_OWN_MS, REFIT_OWN_PX } from "../web/places/agents/index.mjs";

test("a box change within a scrollbar's width just after a refit is that refit's own, and doesn't refit again", () => {
  const last = { w: 900, h: 400, at: 10_000 };
  assert.equal(refitWanted(last, { w: 885, h: 400 }, 10_100), false, "a vertical scrollbar appearing");
  assert.equal(refitWanted(last, { w: 900, h: 385 }, 10_100), false, "a horizontal one");
  assert.equal(refitWanted(last, { w: 900 - REFIT_OWN_PX - 1, h: 400 }, 10_100), true, "a real narrowing refits");
  assert.equal(refitWanted(last, { w: 885, h: 400 }, 10_000 + REFIT_OWN_MS), true, "later, any change refits");
  assert.equal(refitWanted({ w: 0, h: 0, at: 0 }, { w: 900, h: 400 }, 5), true, "the first fit");
});

test("the first box report refits, then the observer guards both refit and the held size update", () => {
  const src = readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /new ResizeObserver\(\(\) => \{\s*if \(!boxObserved \|\| refitWanted\(fitBox, \{ w: tv\.clientWidth, h: tv\.clientHeight \}, Date\.now\(\)\)\) \{ boxObserved = true; refit\(\); resizeHeld\(\); \}\s*\}\)/);
});
