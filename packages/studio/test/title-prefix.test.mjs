// The tab title's Needs-you prefix and the app-icon badge's shape: one pure mapping, so the title, the tool strip's badge and the
// Needs page can never disagree (the same value feeds all three). The prefix is added to and removed from whatever the page's
// title is — a number or a symbol only, never "you": with nobody chosen, nothing claims the count is the viewer's.
import test from "node:test";
import assert from "node:assert/strict";
import { titleAndIcon, titlePrefixFor } from "../web/shell/title.mjs";

test("an exact count prefixes the title and sets the icon to that number", () => {
  assert.deepEqual(titleAndIcon(3, "OpenRig Studio"), { title: "(3) OpenRig Studio", icon: { act: "set", n: 3 } });
  assert.equal(titlePrefixFor(1), "(1) ");
});

test("a confirmed zero or no badge removes the prefix and clears the icon", () => {
  assert.deepEqual(titleAndIcon(null, "(3) OpenRig Studio"), { title: "OpenRig Studio", icon: { act: "clear" } });
  assert.deepEqual(titleAndIcon(0, "OpenRig Studio"), { title: "OpenRig Studio", icon: { act: "clear" } });
  assert.equal(titlePrefixFor(null), "");
});

test("a partial count keeps its plus in the title and gives the icon a plain mark, never the number", () => {
  assert.deepEqual(titleAndIcon("3+", "OpenRig Studio"), { title: "(3+) OpenRig Studio", icon: { act: "set" } });
  assert.equal(titlePrefixFor("12+"), "(12+) ");
});

test("an unknown read shows (?) in the title, never zero, and leaves the icon's last badge as it was", () => {
  assert.deepEqual(titleAndIcon("?", "OpenRig Studio"), { title: "(?) OpenRig Studio", icon: { act: "keep" } });
  assert.equal(titlePrefixFor("?"), "(?) ");
});

test("the prefix rides a non-default title: added to it, removed from it, never replacing it", () => {
  assert.equal(titleAndIcon(2, "Deep work · Studio").title, "(2) Deep work · Studio");
  assert.equal(titleAndIcon(null, "(2) Deep work · Studio").title, "Deep work · Studio");
  assert.equal(titleAndIcon("?", "(4+) Elsewhere").title, "(?) Elsewhere");
});

test("a viewer change resets to the plain title whatever the value was (the reset path: no badge yet)", () => {
  assert.equal(titleAndIcon(undefined, "(7) OpenRig Studio").title, "OpenRig Studio");
  assert.equal(titleAndIcon(undefined, "(?) Custom").title, "Custom");
});

test("only our own prefix shape is ever stripped: a title that merely starts with parentheses keeps its words", () => {
  assert.equal(titleAndIcon(null, "(just words) OpenRig Studio").title, "(just words) OpenRig Studio");
});
