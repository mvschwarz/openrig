// One standalone surface: the <openrig-shell> element on its own page (web/shell/openrig-shell-demo.html), as a host page and an app use it.
// Places are links in a labelled nav with aria-current (never an ARIA menu), and a click on one is a cancelable navigation intent.
import { test, expect } from "@playwright/test";

test.beforeEach(async ({ page }) => { await page.goto("/web/shell/openrig-shell-demo.html"); await page.waitForFunction(() => !!customElements.get("openrig-shell")); });

test("places and the rail are links in labelled navs, the open one marked aria-current @smoke", async ({ page }) => {
  const navs = page.locator("openrig-shell").locator("nav");
  expect(await navs.count()).toBeGreaterThanOrEqual(2);
  for (const nav of await navs.all()) expect(await nav.getAttribute("aria-label")).toBeTruthy();
  await expect(page.locator('openrig-shell [slot="places"][aria-current="page"]')).toHaveCount(1);
  await expect(page.locator('openrig-shell [role="menu"]')).toHaveCount(0);
});

test("a place link click is a cancelable navigation intent; cancelled, the page stays", async ({ page }) => {
  const seen = await page.evaluate(() => new Promise((resolve) => {
    const shell = document.querySelector("openrig-shell");
    shell.addEventListener("openrig-shell-navigate", (e) => { e.preventDefault(); resolve({ href: e.detail?.href ?? null, from: e.detail?.from ?? null, cancelable: e.cancelable }); }, { once: true });
    const link = [...shell.querySelectorAll('[slot="places"][href]')].find((a) => a.getAttribute("aria-current") !== "page") ?? shell.querySelector('[slot="places"][href]');
    link.click();
  }));
  expect(seen.cancelable).toBe(true);
  expect(seen.from).toBe("places");
  expect(seen.href).toBeTruthy();
  expect(new URL(page.url()).pathname).toBe("/web/shell/openrig-shell-demo.html");
});

test("the shell by keyboard: Tab reaches the switcher, Enter opens it onto the place links, Escape closes it; the rail is reachable @smoke", async ({ page }) => {
  // Where focus is: a slotted link reports its slot; the shell's own switcher button reports "switcher".
  const where = () => page.evaluate(() => {
    const a = document.activeElement; if (!a) return null;
    if (a.localName === "openrig-shell") return a.shadowRoot?.activeElement?.getAttribute("part") === "switcher-button" ? "switcher" : "shell";
    return a.closest("[slot]")?.getAttribute("slot") ?? null;   // kit 1.8.0: the sidebar is one slotted block (a search and the tree)
  });
  let reachedSwitcher = false, reachedRail = false;
  for (let i = 0; i < 30 && !reachedSwitcher; i++) { await page.keyboard.press("Tab"); reachedSwitcher = (await where()) === "switcher"; }
  expect(reachedSwitcher, "Tab reaches the place switcher").toBe(true);
  const sw = page.locator('openrig-shell [part="switcher-button"]');
  await page.keyboard.press("Enter");
  await expect(sw).toHaveAttribute("aria-expanded", "true");
  let reachedPlace = false;
  for (let i = 0; i < 6 && !reachedPlace; i++) { await page.keyboard.press("Tab"); reachedPlace = (await where()) === "places"; }
  expect(reachedPlace, "the open switcher's place links take focus").toBe(true);
  await page.keyboard.press("Escape");
  await expect(sw).toHaveAttribute("aria-expanded", "false");
  for (let i = 0; i < 30 && !reachedRail; i++) { await page.keyboard.press("Tab"); reachedRail = ["rail", "sidebar"].includes(await where()); }
  expect(reachedRail, "Tab reaches the rail").toBe(true);
});
