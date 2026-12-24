// Needs you shows the cards alone when there's too little to filter (filters.mjs fewToFilter), and the filters otherwise.
import test from "node:test";
import assert from "node:assert/strict";
import { fewToFilter, FEW_CARDS } from "../web/places/needs/filters.mjs";

const cur = { layer: "current" }, none = {};
const read = (n, extra = {}) => ({ counts: { current: n }, ...extra });

test("too little to filter: Current, nothing chosen, fewer than FEW_CARDS, nothing later or declined, a complete read", () => {
  assert.equal(FEW_CARDS, 5);
  assert.equal(fewToFilter(read(4), cur, none), true);
  assert.equal(fewToFilter(read(0), cur, none), true);
  assert.equal(fewToFilter(read(5), cur, none), false, "five or more: the filters");
  assert.equal(fewToFilter(read(2), { layer: "later" }, none), false, "another view");
  assert.equal(fewToFilter(read(2, { counts: { current: 2, later: 1 } }), cur, none), false, "something saved for later");
  assert.equal(fewToFilter(read(2, { counts: { current: 2, withdrawn: 1 } }), cur, none), false, "something declined");
});

// A partial read sees only some of what waits, so "fewer than five" isn't known, and
// hiding the filters then also hid its lower-bound counts ("4+", "?").
test("a partial read keeps its filters, whatever it saw", () => {
  assert.equal(fewToFilter(read(1, { partial: "an incomplete read" }), cur, none), false);
  assert.equal(fewToFilter({ partial: "an incomplete read" }, cur, none), false, "no counts at all");
});
