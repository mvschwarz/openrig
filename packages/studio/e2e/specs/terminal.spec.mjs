// What an agent's Terminal tab looks like, as screenshots. Each test draws one scenario with the harness
// (test/browser/terminal.mjs: a fake ctx and a scripted terminal socket, no daemon) and screenshots the tab. The checks behind these
// pictures (rows, font, wrap columns, the link) run in harnesses.spec.mjs; this file is the look, and the keys that leave the terminal.
import { test, expect } from "@playwright/test";

const C = { g: "\x1b[32m", y: "\x1b[33m", b: "\x1b[34m", m: "\x1b[35m", c: "\x1b[36m", r: "\x1b[31m", d: "\x1b[2m", B: "\x1b[1m", x: "\x1b[0m" };
// A shell session with colour, as an agent's pane shows it.
const SHELL = [
  `${C.g}builder@team${C.x}:${C.b}~/project${C.x}$ npm test\r\n`,
  `\r\n> project@1.4.0 test\r\n> node --test test/\r\n\r\n`,
  `${C.g}✔${C.x} terminal fits the box by font size ${C.d}(12.4ms)${C.x}\r\n`,
  `${C.g}✔${C.x} a long line wraps where the agent's terminal wraps it ${C.d}(3.1ms)${C.x}\r\n`,
  `${C.g}✔${C.x} the agent's own resize is followed ${C.d}(8.0ms)${C.x}\r\n`,
  `${C.r}✖${C.x} an example failure, in red ${C.d}(0.9ms)${C.x}\r\n`,
  `${C.c}ℹ${C.x} tests 4  ${C.g}pass 3${C.x}  ${C.r}fail 1${C.x}\r\n\r\n`,
  `${C.g}builder@team${C.x}:${C.b}~/project${C.x}$ git log --oneline -3\r\n`,
  `${C.y}1a2b3c4${C.x} Fit the terminal to its box by font size\r\n`,
  `${C.y}5d6e7f8${C.x} Wrap long lines where the agent's terminal wraps them\r\n`,
  `${C.y}9a0b1c2${C.x} Follow the agent's own resize\r\n\r\n`,
  `${C.g}builder@team${C.x}:${C.b}~/project${C.x}$ `,
];

async function draw(page, scenario, after) {
  await page.goto("/test/browser/terminal.html");
  await page.waitForFunction(() => window.harnessReady === true);
  await page.evaluate(async ({ s, tui }) => {
    if (tui) s.stream = window.harness.TUI(tui.cols, tui.rows);
    await window.harness.open(s);
  }, scenario);
  if (after) await after(page);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(200);   // xterm paints on its next frame
  return page.locator("#main");
}

test("wide: a 132-column pane fills a wide box", async ({ page }) => {
  const main = await draw(page, { s: { geometry: { cols: 132, rows: 40 }, width: 1100, height: 760, stream: SHELL } });
  await expect(main).toHaveScreenshot("wide.png");
});

test("narrow: the same 132 columns at phone width (smallest font, scrolls sideways)", async ({ page }) => {
  const main = await draw(page, { s: { geometry: { cols: 132, rows: 40 }, width: 390, height: 760, stream: SHELL } });
  await expect(main).toHaveScreenshot("narrow.png");
});

test("long-line wrap: 200 characters in an 80-column pane", async ({ page }) => {
  const line = Array.from({ length: 200 }, (_, i) => String(i % 10)).join("");
  const main = await draw(page, { s: { geometry: { cols: 80, rows: 24 }, width: 1100, height: 760, stream: ["$ printf '%.0s0123456789' {1..20}\r\n", line, "\r\n$ "] } });
  await expect(main).toHaveScreenshot("long-line-wrap.png");
});

test("resized: the agent's pane goes from 132x40 to 100x30 and the view follows", async ({ page }) => {
  const main = await draw(page, { s: { geometry: { cols: 132, rows: 40 }, width: 1100, height: 760, stream: SHELL } }, async (p) => {
    await p.evaluate(() => { window.harness.H.size = { cols: 100, rows: 30 }; });
    await p.waitForFunction(() => window.harness.rows().length === 30, null, { timeout: 6000 });
  });
  await expect(main).toHaveScreenshot("resized.png");
});

test("full-screen TUI: a Claude-Code-like 100x30 screen paints in place", async ({ page }) => {
  const main = await draw(page, { s: { geometry: { cols: 100, rows: 30 }, width: 1100, height: 760 }, tui: { cols: 100, rows: 30 } });
  await expect(main).toHaveScreenshot("full-screen-tui.png");
});

test("unknown size: 90 columns, and the tab says so", async ({ page }) => {
  const main = await draw(page, { s: { geometry: null, width: 1100, height: 760, stream: SHELL } });
  await expect(main).toHaveScreenshot("unknown-size.png");
});

test("Open all terminals: the link, where Herdr can be carried", async ({ page }) => {
  const main = await draw(page, { s: { geometry: { cols: 132, rows: 40 }, width: 1100, height: 760, stream: SHELL, herdr: "forwarded", team: "/team/" } }, async (p) => {
    await p.waitForSelector('#main a[href="/team/"]');
  });
  await expect(main).toHaveScreenshot("open-all-terminals.png");
});

// Here, not in the harness: a scripted key event never moves focus, only a real key press does.
for (const key of ["Tab", "Shift+Tab"]) test(`Watch: ${key} moves focus out of the terminal`, async ({ page }) => {
  await draw(page, { s: { stream: SHELL } });
  const input = page.getByRole("textbox", { name: "Terminal input" });
  await input.focus();
  await expect(input).toBeFocused();
  await page.keyboard.press(key);
  await expect(page.locator(".xterm :focus")).toHaveCount(0);
});
