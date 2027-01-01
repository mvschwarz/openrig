// The shell's chrome words are one copy (kit/shell-words.mjs): Studio's frame takes every shared word from the kit, so Studio and openrig.ai's
// network shell (which pins the same file) can't drift again; and the account menu's network line keeps its role rule.
import test from "node:test";
import assert from "node:assert/strict";
import { SHELL_WORDS, menuNetworkLine } from "../web/kit/shell-words.mjs";
import { WORDS } from "../web/shell/frame.mjs";

test("Studio's frame takes every shared chrome word from the kit, and the chooser's heading is the kit's", () => {
  for (const [k, v] of Object.entries(SHELL_WORDS)) assert.equal(WORDS[k], v, `WORDS.${k}`);
  assert.equal(WORDS.places, SHELL_WORDS.networks, "the chooser's heading");
  assert.equal(SHELL_WORDS.allNetworks, "My networks →");
  assert.equal(SHELL_WORDS.allNetworksMenu, "My networks");
  assert.ok(Object.isFrozen(SHELL_WORDS) && Object.isFrozen(WORDS));
});

test("the account menu's network line: Owner for an owner, Member for any other role, the network alone without one", () => {
  assert.equal(menuNetworkLine("Greystone", "owner"), "Greystone · Owner");
  assert.equal(menuNetworkLine("Greystone", "member"), "Greystone · Member");
  assert.equal(menuNetworkLine("Greystone", "collaborator"), "Greystone · Member");
  assert.equal(menuNetworkLine("Greystone"), "Greystone");
  assert.equal(menuNetworkLine("  ", "owner"), "Owner");
});

test("Studio's header label names its machine: 'OpenRig Studio · <machine>' once known, plain 'OpenRig Studio' before; the header refresh sets it", async () => {
  const { productLabel } = await import("../web/shell/frame.mjs");
  assert.equal(productLabel("General team"), "OpenRig Studio · General team");
  assert.equal(productLabel("  "), "OpenRig Studio");
  assert.equal(productLabel(undefined), "OpenRig Studio");
  const fs = await import("node:fs");
  const app = fs.readFileSync(new URL("../web/shell/app.mjs", import.meta.url), "utf8");
  assert.match(app, /function drawHeader\(\) \{[\s\S]*?sh\.setAttribute\("product", productLabel\(workspaceName\(\)\)\);/);
});
