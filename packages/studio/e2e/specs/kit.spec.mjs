// The kit's reference page (it loads the release's own files and declares the public API): its look against baselines the design
// owner approved, and the menu and drawer by keyboard. Tagged @smoke: these also run in the macOS smoke pass, where fonts differ.
import { test, expect } from "@playwright/test";

test.beforeEach(async ({ page }) => { await page.goto("/web/kit/reference.html"); await page.waitForFunction(() => customElements.get("or-menu") && customElements.get("or-drawer")); });

test("the reference page looks as approved @smoke", async ({ page }) => {
  await page.evaluate(() => document.fonts.ready);
  await expect(page).toHaveScreenshot("reference-full.png", { fullPage: true });
});

test("an action menu by keyboard: opens to its first item, arrows move, Escape closes back to its button @smoke", async ({ page }) => {
  const menu = page.locator('or-menu[label="Actions for mac-lead"]').first(), button = menu.locator("summary");
  await expect(menu.locator(".or-menu-panel")).toHaveAttribute("role", "menu");
  await expect(button).toHaveAttribute("aria-haspopup", "menu");
  await button.focus(); await page.keyboard.press("Enter");
  await expect(button).toHaveAttribute("aria-expanded", "true");
  const items = menu.locator('.or-menu-panel [role="menuitem"], .or-menu-panel a, .or-menu-panel button');
  await expect(items.first()).toBeFocused();
  await expect(items.first(), "the focused item shows the kit's ring").toHaveCSS("outline-style", "solid");
  if (await items.count() > 1) {
    await page.keyboard.press("ArrowDown"); await expect(items.nth(1)).toBeFocused();
    await expect(items.nth(1), "the ring moves with focus").toHaveCSS("outline-style", "solid");
    await expect(items.first(), "and leaves the item before").toHaveCSS("outline-style", "none");
  }
  await page.keyboard.press("Escape");
  await expect(button).toHaveAttribute("aria-expanded", "false");
  await expect(button).toBeFocused();
});

test("an action menu: a disabled item is reachable and heard but can't be chosen; typing a letter finds an item @smoke", async ({ page }) => {
  const menu = page.locator('or-menu[label="Actions for mac-lead"]').first(), button = menu.locator("summary");
  const name = () => page.evaluate(() => [...(document.activeElement?.childNodes ?? [])].filter((n) => n.nodeType === 3).map((n) => n.textContent).join("").trim());
  await button.focus(); await page.keyboard.press("Enter");
  await expect(menu.locator('[role="menuitem"]').first(), "focus moves into the menu once it opens").toBeFocused();
  await page.keyboard.press("ArrowDown"); await page.keyboard.press("ArrowDown");
  expect(await name(), "arrows reach the disabled item (WAI-ARIA APG)").toBe("Move to another rig");
  await expect(page.locator(":focus")).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Enter");
  await expect(button, "Enter on a disabled item leaves the menu open").toHaveAttribute("aria-expanded", "true");
  await page.locator(":focus").click({ force: true });   // force: Playwright itself won't click an aria-disabled element
  await expect(button, "a click on it too").toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Home"); await page.keyboard.press("r");
  expect(await name(), "r goes to Rename").toBe("Rename");
  await page.keyboard.press("r");   // "rr" cycles on, and so does a fresh "r": Remove either way, whatever the timing
  expect(await name(), "r again goes on to Remove").toBe("Remove");
  await page.keyboard.press("Escape");
});

test("a place switcher (kind=nav): its focused link and button show the ring @smoke", async ({ page }) => {
  await page.evaluate(() => document.body.insertAdjacentHTML("afterbegin",
    '<or-menu kind="nav" label="Places"><details class="or-menu left"><summary>Places</summary><nav class="or-menu-panel"><a href="#a">A</a><button type="button">B</button><form><button type="button">C</button></form></nav></details></or-menu>'));
  const menu = page.locator('or-menu[label="Places"]');
  await menu.locator("summary").focus(); await page.keyboard.press("Enter");
  for (const item of [menu.locator("a"), menu.locator("nav > button"), menu.locator("form > button")]) {
    await page.keyboard.press("Tab");
    await expect(item).toBeFocused();
    await expect(item).toHaveCSS("outline-style", "solid");
  }
});

test("one menu open at a time @smoke", async ({ page }) => {
  const [a, b] = [page.locator('or-menu[label="Actions for mac-lead"]').first(), page.locator('or-menu[label="Add to your network"]')];
  await a.locator("summary").click(); await expect(a.locator("details")).toHaveJSProperty("open", true);
  await b.locator("summary").click(); await expect(b.locator("details")).toHaveJSProperty("open", true);
  await expect(a.locator("details")).toHaveJSProperty("open", false);
});

test("the drawer by keyboard: focus moves in, Tab stays inside, Escape closes back to what opened it @smoke", async ({ page }) => {
  const opener = page.locator('[data-drawer-open="k-drawer"]'), drawer = page.locator("#k-drawer"), panel = drawer.locator(".or-drawer");
  await opener.focus(); await page.keyboard.press("Enter");
  await expect(drawer).toHaveAttribute("open", "");
  await expect(panel).toHaveAttribute("role", "dialog");
  const inside = () => page.evaluate(() => !!document.activeElement?.closest("#k-drawer .or-drawer"));
  expect(await inside(), "focus moved into the drawer").toBe(true);
  for (let i = 0; i < 12; i++) { await page.keyboard.press("Tab"); expect(await inside(), `Tab ${i + 1} stays inside`).toBe(true); }
  for (let i = 0; i < 4; i++) { await page.keyboard.press("Shift+Tab"); expect(await inside(), `Shift+Tab ${i + 1} stays inside`).toBe(true); }
  await page.keyboard.press("Escape");
  await expect(drawer).not.toHaveAttribute("open", "");
  await expect(opener).toBeFocused();
});
