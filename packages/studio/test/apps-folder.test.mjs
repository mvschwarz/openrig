// The Apps rail's folders the generic built-in category "studio" reads "Machine".
import { test } from "node:test";
import assert from "node:assert/strict";
import { folderOf } from "../web/places/apps/index.mjs";

test("folders: product is 'Your product', studio is 'Machine', none is 'Tools', any other category shows as itself", () => {
  assert.equal(folderOf({ folder: "product" }), "Your product");
  assert.equal(folderOf({ folder: "studio" }), "Machine");
  assert.equal(folderOf({ folder: "" }), "Tools"); assert.equal(folderOf({}), "Tools");
  assert.equal(folderOf({ folder: "design" }), "design");
});
