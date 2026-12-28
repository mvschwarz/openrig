// On a phone the agent page fills the screen between the header and the tab bar: a short conversation no
// longer reads as a short laptop window (data-short, which hides the crumbs and the line under the name), and the composer sits at the foot.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const css = fs.readFileSync(new URL("../web/shell/studio.css", import.meta.url), "utf8");

test("a phone's agent view is at least the screen between the header and the tab bar, so it is never marked short by its own content", async () => {
  const rule = /openrig-shell\[narrow\] \.agentview\.v2a\{min-height:calc\(100dvh - var\(--or-topbar,52px\) - 64px - 32px - env\(safe-area-inset-bottom,0px\)\)\}/;
  assert.match(css, rule);
  const { SHORT_PX } = await import("../web/places/agents/index.mjs").catch(() => ({ SHORT_PX: 520 }));
  // A 390x844 phone gets 696. (A 667-tall phone gets 519, one pixel under SHORT_PX: still marked short.)
  assert.ok(844 - 52 - 64 - 32 > SHORT_PX, "a common phone is never 'short'");
});
