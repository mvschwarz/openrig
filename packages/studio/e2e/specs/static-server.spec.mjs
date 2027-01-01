// The static fixture has no favicon; its automatic request must not hide real missing-resource errors.
import { test, expect } from "@playwright/test";

test("the fixture's automatic favicon request has no content or console error", async ({ page, request }) => {
  const errors = []; page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto("/web/kit/reference.html");
  const icon = await request.get("/favicon.ico");
  expect(icon.status()).toBe(204);
  expect((await icon.body()).length).toBe(0);
  expect(await page.evaluate(async () => (await fetch("/favicon.ico")).status)).toBe(204);
  expect(errors).toEqual([]);
});

test("another missing resource still returns 404 and produces a console error", async ({ page }) => {
  const errors = []; page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await page.goto("/web/kit/reference.html");
  expect(await page.evaluate(async () => (await fetch("/missing-fixture-resource.ico")).status)).toBe(404);
  await expect.poll(() => errors.some((m) => m.includes("404"))).toBe(true);
});
