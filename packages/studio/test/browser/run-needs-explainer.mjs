// Serve this repo statically and run test/browser/needs-explainer.html (the Needs you run + the triage run) in Chromium.
// Usage: PLAYWRIGHT_MODULE=/abs/path/playwright/index.mjs node test/browser/run-needs-explainer.mjs <repo root> [shot.png]
// Prints PASS/FAIL per check; exit 0 only when all pass and the page logged no errors.
import http from "node:http"; import fs from "node:fs"; import path from "node:path";
// Playwright from PLAYWRIGHT_MODULE (an absolute path to playwright/index.mjs), else a playwright installed beside this repo.
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const root = process.argv[2], shot = process.argv[3];
const types = { ".html": "text/html", ".mjs": "text/javascript", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
const srv = http.createServer((q, s) => {
  const u = decodeURIComponent(new URL(q.url, "http://x").pathname);
  let p = path.join(root, u); if (!fs.existsSync(p)) p = path.join(root, "web", u);   // the host serves web/ at its root
  if (!p.startsWith(root) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { s.writeHead(404); s.end(); return; }
  s.writeHead(200, { "content-type": types[path.extname(p)] ?? "application/octet-stream" }); fs.createReadStream(p).pipe(s);
}).listen(0, "127.0.0.1");
await new Promise((r) => srv.once("listening", r));
const b = await chromium.launch(); const pg = await b.newPage({ viewport: { width: 900, height: 900 } });
const errs = []; pg.on("pageerror", (e) => errs.push(e.message)); pg.on("console", (m) => m.type() === "error" && !/Failed to load resource/.test(m.text()) && errs.push(m.text())); pg.on("response", (r) => r.status() >= 400 && errs.push(`${r.status()} ${r.url()}`));
await pg.goto(`http://127.0.0.1:${srv.address().port}/test/browser/needs-explainer.html`);
await pg.waitForFunction(() => window.harness?.run, null, { timeout: 10000 });
if (shot) {
  await pg.evaluate(async () => { await window.harness.open("qitem-20261123000001-aaaaaaaa"); document.querySelector("[data-tstart]").click(); });
  await pg.waitForTimeout(800);
  await pg.evaluate(async () => { const t = document.querySelector("textarea[data-tq]"); t.value = "Is US$200 safe?"; t.dispatchEvent(new Event("input", { bubbles: true })); document.querySelector("[data-tsend]").click(); });
  await pg.waitForTimeout(7000);
  await pg.screenshot({ path: shot, fullPage: true });
  await pg.reload(); await pg.waitForFunction(() => window.harness?.run, null, { timeout: 10000 });
}
const out = [...await pg.evaluate(() => window.harness.run()), ...await pg.evaluate(() => window.harness.triage())];
for (const c of out) console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name}${c.ok ? "" : `  [${c.detail}]`}`);
if (errs.length) console.log("page errors:", errs);
await b.close(); srv.close();
process.exitCode = out.every((c) => c.ok) && !errs.length ? 0 : 1;
