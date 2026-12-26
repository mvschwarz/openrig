// An app's deep link (/apps/herdr#rig=pm&seat=…, from "Open all terminals" and an agent's "<rig> rig in Herdr") reaches the app: the
// Studio's in-page navigation keeps the address's hash, which the Apps place passes into the app's frame. Copyright 2026 mvschwarz.
// Licensed under the Apache License, Version 2.0.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const app = readFileSync(new URL("../web/shell/app.mjs", import.meta.url), "utf8");

test("go() keeps the address's hash when it moves to another page in the Studio", () => {
  const go = app.match(/export function go\(to, \{ replace = false \} = \{\}\) \{[^]*?\n\}/)[0];
  assert.match(go, /\(null, "", next\.pathname \+ next\.search \+ next\.hash\)/, "the hash goes with the address");
});
