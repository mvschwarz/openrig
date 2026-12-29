// Kit 1.2.0: or-menu's keys (web/kit/menu.mjs). The element's wiring is checked in a browser (e2e/specs/kit.spec.mjs); these are its pure
// parts: moving between items, and typeahead. A disabled item is one of the items (it stays reachable, WAI-ARIA APG).
import test from "node:test";
import assert from "node:assert/strict";
import { menuMove, menuFind } from "../web/kit/menu.mjs";

const NAMES = ["copy its instructions", "rename", "move to another rig", "remove"];

test("arrows wrap, Home and End go to the ends", () => {
  assert.equal(menuMove("ArrowDown", 3, 4), 0); assert.equal(menuMove("ArrowUp", 0, 4), 3);
  assert.equal(menuMove("Home", 2, 4), 0); assert.equal(menuMove("End", 0, 4), 3); assert.equal(menuMove("x", 0, 4), null);
});

test("typeahead: a letter goes to the next item starting with it, wrapping; repeating it cycles; a longer word matches in place", () => {
  assert.equal(menuFind(NAMES, "r", 0), 1, "r from Copy: Rename");
  assert.equal(menuFind(NAMES, "r", 1), 3, "r again from Rename: Remove");
  assert.equal(menuFind(NAMES, "rr", 1), 3, "the same letter twice cycles on");
  assert.equal(menuFind(NAMES, "r", 3), 1, "and wraps");
  assert.equal(menuFind(NAMES, "rem", 1), 3, "a longer word: Remove");
  assert.equal(menuFind(NAMES, "ren", 1), 1, "a longer word can stay on the current item");
  assert.equal(menuFind(NAMES, "m", -1), 2, "the disabled item is reachable by typing too");
  assert.equal(menuFind(NAMES, "z", 0), null);
});
