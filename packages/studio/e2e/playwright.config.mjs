// The Studio UI's browser gate, run on a Linux CI runner (Chromium) and as a short macOS smoke pass.
// - Screenshots compare against baselines a reviewer approved. A missing or changed baseline FAILS; nothing is ever written or accepted by
//   a run (updateSnapshots: "none"). New baselines come only from an explicit --update-snapshots run whose images a reviewer approves.
// - A fixed allowance (50 pixels), never a ratio: on a page 16,000px tall, even 0.2% is ~42,000 pixels, room for a changed sentence.
// - Baselines are per platform (system fonts differ by OS): e2e/baselines/<platform>/<spec>/<name>.png.
import { defineConfig, devices } from "@playwright/test";

const PORT = Number(process.env.PORT) || 8791;
export default defineConfig({
  testDir: "./specs",
  timeout: 120_000,
  expect: { timeout: 10_000, toHaveScreenshot: { maxDiffPixels: 50, animations: "disabled", caret: "hide" } },
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: [["list"], ["html", { open: "never", outputFolder: "playwright-report" }]],
  updateSnapshots: "none",
  snapshotPathTemplate: "{testDir}/../baselines/{platform}/{testFileName}/{arg}{ext}",
  use: { baseURL: `http://127.0.0.1:${PORT}`, colorScheme: "dark", locale: "en-US", timezoneId: "UTC", trace: "retain-on-failure" },
  // Never reuse a server already on the port (another worktree's would be tested by mistake); PORT moves it.
  webServer: { command: `node serve.mjs`, env: { PORT: String(PORT) }, url: `http://127.0.0.1:${PORT}/web/kit/reference.html`, reuseExistingServer: false },
  projects: [
    // The whole gate.
    { name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 900 } } },
    // The macOS smoke pass: the reference page's screenshots and the keyboard checks, on a Mac's own fonts.
    { name: "macos-smoke", grep: /@smoke/, use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 900 } } },
  ],
});
