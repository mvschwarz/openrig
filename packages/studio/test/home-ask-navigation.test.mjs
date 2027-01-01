// A separate browser instance isolates the real shell's localStorage from the parallel page harnesses.
import test from "node:test";
import assert from "node:assert/strict";
import { findChrome, runHarnesses, resultLine } from "../scripts/browser-harnesses.mjs";
const skip = process.env.STUDIO_UI_NO_BROWSER === "1" ? "STUDIO_UI_NO_BROWSER=1: browser navigation deliberately skipped" : false;
test("Home Ask reaches the real Advisor Conversation with blocked and working localStorage", { skip }, async () => {
  assert.ok(findChrome(), "Set CHROME_BIN to run the Home-to-Conversation browser check");
  const [r] = await runHarnesses({ pages: ["pilot-home-ask-navigation.html"], concurrency: 1 });
  assert.equal(r.error, "", resultLine(r));
  assert.deepEqual(r.errors, [], resultLine(r));
  assert.ok(r.checks.length >= 30, resultLine(r));
  assert.deepEqual(r.failed, [], resultLine(r));
  console.log(resultLine(r));
});
