// The browser harnesses (test/browser/*.html) as part of the Studio UI's own suite, so every whole-suite run (the gate before a merge)
// checks them. They used to run only in the Playwright gate, and nine had gone red unnoticed as their pages changed. Headless Chrome
// over its DevTools protocol, no dependencies (scripts/browser-harnesses.mjs); one test per harness, ~1.5 min for all of them, 4 at a time.
// No Chrome here: it fails and says so (CHROME_BIN picks one). STUDIO_UI_NO_BROWSER=1 skips it on purpose, never silently.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { runHarnesses, harnessPages, findChrome, resultLine } from "../scripts/browser-harnesses.mjs";

const skip = process.env.STUDIO_UI_NO_BROWSER === "1" ? "STUDIO_UI_NO_BROWSER=1: the browser harnesses were skipped on purpose" : false;

test("every browser harness passes in headless Chrome, with no page errors", { skip }, async (t) => {
  assert.ok(findChrome(), "No Chrome for the browser harnesses: set CHROME_BIN (or STUDIO_UI_NO_BROWSER=1 to skip them on purpose)");
  const pages = await harnessPages();
  assert.ok(pages.length >= 20, `found ${pages.length} harnesses`);
  const results = await runHarnesses({ pages });
  for (const r of results) {
    await t.test(r.page, () => {
      assert.equal(r.error, "", resultLine(r));
      assert.deepEqual(r.failed.map((c) => c.name), [], resultLine(r));
      assert.deepEqual(r.errors, [], resultLine(r));
      assert.ok(r.checks.length > 0, `${r.page}: the harness ran its checks`);
    });
  }
});

// A timer left pending kept npm test's process alive ~4 min after the harnesses finished. One quick harness, in a process
// of its own with no process.exit: it must end within seconds of its result.
test("a harness run leaves nothing pending: its process ends right after the result", { skip }, () => {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, ["--input-type=module", "-e",
    `const { runHarnesses } = await import(${JSON.stringify(new URL("../scripts/browser-harnesses.mjs", import.meta.url).href)}); const [x] = await runHarnesses({ pages: ["trust.html"] }); console.log(x.checks.length);`],
    { encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(Number(r.stdout.trim()) > 0, r.stdout);
  assert.ok(Date.now() - t0 < 30_000, `the process took ${Date.now() - t0} ms`);
});
