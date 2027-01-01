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

test("the items the keys move between include a checkbox or radio item (the agent page's 'Just you and <agent>'), not only plain ones", async () => {
  const { menuItems, MENU_ITEM } = await import("../web/kit/menu.mjs");
  const roles = MENU_ITEM.match(/role="([a-z]+)"/g).map((r) => r.slice(6, -1));
  const els = [{ role: "menuitemcheckbox", name: "just you" }, { role: "menuitem", name: "pin" }, { role: "menuitem", name: "pop out" }, { role: "menuitemradio", name: "one" }, { role: "none", name: "not an item" }];
  const panel = { querySelectorAll: (sel) => (sel === MENU_ITEM ? els.filter((e) => roles.includes(e.role)) : []) };
  assert.deepEqual(menuItems(panel).map((e) => e.name), ["just you", "pin", "pop out", "one"]);
});

test("menuItems leaves out a hidden item (and any inside a hidden part), so the keys never land on it", async () => {
  const { menuItems } = await import("../web/kit/menu.mjs");
  const item = (o) => ({ disabled: false, hidden: false, closest: () => null, ...o });
  const shown = item({ id: "a" }), hidden = item({ id: "b", hidden: true }), inside = item({ id: "c", closest: (sel) => (sel === "[hidden]" ? {} : null) });
  const panel = { querySelectorAll: () => [shown, hidden, inside] };
  assert.deepEqual(menuItems(panel).map((x) => x.id), ["a"]);
  const src = (await import("node:fs")).readFileSync(new URL("../web/kit/menu.mjs", import.meta.url), "utf8");
  assert.match(src, /if \(e\.target\.closest\?\.\(nav \? "a\[href\], button" : MENU_ITEM\)\) close\(false\);/, "a checkbox or radio item closes the menu too");
});

test("an item's typeahead name: its aria-label, else the words its aria-labelledby names, else its own words without the note", async () => {
  const { itemName } = await import("../web/kit/menu.mjs");
  const text = (t) => ({ nodeType: 3, textContent: t }), small = (t) => ({ nodeType: 1, localName: "small", textContent: t });
  const doc = { getElementById: (id) => ({ l1: { textContent: " Show the count " }, l2: { textContent: "on the app icon" } })[id] ?? null };
  const el = (attrs, kids = []) => ({ getAttribute: (k) => attrs[k] ?? null, childNodes: kids, ownerDocument: doc });
  // A void input (a switch) has no words of its own; its label is an attribute, or a sibling it points at.
  assert.equal(itemName(el({ "aria-label": " Badge on the app icon " })), "badge on the app icon");
  assert.equal(itemName(el({ "aria-labelledby": "l1 l2" })), "show the count on the app icon");
  assert.equal(itemName(el({ "aria-labelledby": "missing" }, [text("Pin")])), "pin", "a label that names nothing: its own words");
  assert.equal(itemName(el({}, [text("Rename "), small("its address stays")])), "rename", "its own words, without the note");
  assert.equal(itemName(el({ "aria-label": "  " }, [text("Pop out")])), "pop out", "a blank label: its own words");
  assert.equal(itemName({ childNodes: [text("Copy")] }), "copy", "an element with no getAttribute still reads");
});
