// Offline from a cold cache: every request that isn't this Studio's own host is blocked, in a fresh browser context (nothing cached). The
// kit, the shell and every place harness must still draw, and none of them may even ask for an outside file (no CDN, no web fonts).
import { test, expect } from "@playwright/test";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const harnesses = readdirSync(fileURLToPath(new URL("../../test/browser/", import.meta.url))).filter((f) => f.endsWith(".html") && !f.startsWith("pilot-")).sort();   // pilot pages have their own spec
const PAGES = ["/web/kit/reference.html", "/web/shell/openrig-shell-demo.html", ...harnesses.map((f) => `/test/browser/${f}`)];

for (const path of PAGES) {
  test(`offline, cold cache: ${path}`, async ({ browser, baseURL }) => {
    const context = await browser.newContext({ baseURL, serviceWorkers: "block" });
    const own = new URL(baseURL).host, outside = [];
    // A harness's invented fixture origins (*.fixture.test: '.test' is reserved and never resolves, e.g. apps.html's app frame) are blocked
    // too but aren't outside files; whether such a frame asks before the check depended on the machine's load.
    const fixture = (u) => u.hostname.endsWith(".fixture.test");
    await context.route("**/*", (route) => { const u = new URL(route.request().url()); if (u.host === own || u.protocol === "data:" || u.protocol === "blob:") return route.continue(); if (!fixture(u)) outside.push(u.href); return route.abort("internetdisconnected"); });
    const page = await context.newPage(), errors = []; page.on("pageerror", (e) => errors.push(String(e)));
    const res = await page.goto(path);
    expect(res?.ok(), "the page itself loads").toBe(true);
    // networkidle is a settle, not a check: on a busy machine it can outlast its wait (kit/reference.html). Every request
    // is still seen by the route above, so a slow settle never hides one.
    await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
    if (path.startsWith("/test/browser/")) {
      await page.waitForFunction(() => typeof window.harness?.run === "function");
      const results = await page.evaluate(() => window.harness.run());
      expect(results.filter((r) => !r.ok).map((r) => r.name), "every check passes offline").toEqual([]);
    } else {
      await expect(page.locator("body")).not.toBeEmpty();
    }
    expect(outside, "no request left this Studio's host").toEqual([]);
    expect(errors, "no page errors").toEqual([]);
    await context.close();
  });
}
