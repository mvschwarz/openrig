// The live-update scenario, every place: each test/browser/*.html harness draws its place with lit-html from recorded reads and runs its
// own checks (typing while rows arrive, a stale read, leaving and coming back, a disconnect, markup as text, keyed in-place updates, the
// Needs poll). The gate asserts every check passed.
import { test, expect } from "@playwright/test";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL("../../test/browser/", import.meta.url));
const pages = readdirSync(dir).filter((f) => f.endsWith(".html") && !f.startsWith("pilot-")).sort();   // pilot pages have their own spec

test("there is a harness for every place", () => {
  expect(pages).toEqual(expect.arrayContaining(["accounts.html", "agents.html", "apps.html", "conversation-live.html", "files.html", "home.html", "needs.html", "work.html"]));
});

for (const page of pages) {
  test(`harness: ${page}`, async ({ page: p }) => {
    const errors = []; p.on("pageerror", (e) => errors.push(String(e)));
    await p.goto(`/test/browser/${page}`);
    await p.waitForFunction(() => window.harnessReady === true || typeof window.harness?.run === "function");
    const results = await p.evaluate(() => window.harness.run());
    const failed = results.filter((r) => !r.ok).map((r) => `${r.name}${r.detail ? ` [${r.detail}]` : ""}`);
    expect(results.length, "the harness ran its checks").toBeGreaterThan(0);
    expect(failed, `${page}: failed checks`).toEqual([]);
    expect(errors, `${page}: page errors`).toEqual([]);
  });
}
