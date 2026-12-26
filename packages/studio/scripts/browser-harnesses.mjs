// Every browser harness (test/browser/*.html, not pilot-*) in headless Chrome, one bare tab each, a few at a time, as
// e2e/specs/harnesses.spec.mjs runs them: wait for window.harnessReady or harness.run, call harness.run(), and collect the failed checks and
// any page error. No dependencies (the Studio UI keeps none): a no-store static server here, and Chrome driven over its DevTools protocol with
// Node's own WebSocket. test/browser-harnesses.test.mjs runs it inside `npm test`, so the whole-suite run gates on the harnesses too,
// not only the Playwright gate.
//
// node scripts/browser-harnesses.mjs [page.html …]   (exit 1 on any failed check, page error or timeout)
// CHROME_BIN picks the browser; otherwise the usual places are tried.
import { createServer } from "node:http";
import { readFile, stat, readdir, mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { extname, join, normalize, sep } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TYPES = { ".html": "text/html; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".md": "text/plain; charset=utf-8" };
/** Longest a harness may take (conversation-live, the slowest, takes ~95 s headless). */
export const PAGE_MS = 240_000;

/** The harness pages, as the e2e spec lists them. */
export async function harnessPages(root = ROOT) {
  return (await readdir(join(root, "test/browser"))).filter((f) => f.endsWith(".html") && !f.startsWith("pilot-")).sort();
}

/** The repository root over loopback, never cached (a harness must see the files as they are), with e2e/serve.mjs's one mapping:
 *  /shell/... is web/shell/..., as the Studio UI host serves web/ at its root. -> { port, close } */
export function serveRoot(root = ROOT) {
  const server = createServer(async (req, res) => {
    const raw = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname), path = raw.startsWith("/shell/") ? "/web" + raw : raw;
    const file = normalize(join(root, path));
    if (!file.startsWith(root.endsWith(sep) ? root : root + sep)) { res.writeHead(403).end(); return; }
    try {
      if (!(await stat(file)).isFile()) throw new Error("not a file");
      res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
      res.end(await readFile(file));
    } catch { res.writeHead(404, { "content-type": "text/plain" }).end("not found"); }
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok({ port: /** @type {any} */ (server.address()).port, close: () => new Promise((r) => server.close(() => r(null))) })));
}

/** The Chrome to drive: CHROME_BIN, or the usual places (a Linux /usr/bin/google-chrome, a Mac's app). -> path or null */
export function findChrome(env = process.env) {
  const tries = [env.CHROME_BIN, "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"];
  return tries.find((p) => p && existsSync(p)) ?? null;
}

/** Headless Chrome on a throwaway profile; its DevTools socket. -> { cdp, close } */
async function launch(chrome) {
  const profile = await mkdtemp(join(tmpdir(), "harness-chrome-"));
  const proc = spawn(chrome, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check",
    "--disable-gpu", "--disable-extensions", "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
    ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []), "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  const url = await new Promise((ok, fail) => {
    let err = ""; const t = setTimeout(() => fail(new Error(`Chrome didn't start: ${err.slice(-400)}`)), 30_000);
    proc.stderr.on("data", (b) => { err += b; const m = /DevTools listening on (ws:\/\/\S+)/.exec(err); if (m) { clearTimeout(t); ok(m[1]); } });
    proc.on("exit", (code) => { clearTimeout(t); fail(new Error(`Chrome exited (${code}): ${err.slice(-400)}`)); });
  });
  const cdp = await connect(url);
  return { cdp, close: async () => { try { cdp.close(); } catch { /* gone */ } proc.kill(); await new Promise((r) => { proc.once("exit", r); setTimeout(r, 3000).unref(); }); await rm(profile, { recursive: true, force: true }).catch(() => {}); } };
}

/** A DevTools connection: send(method, params, sessionId) and on(sessionId, handler) for events. */
async function connect(url) {
  const ws = new WebSocket(url); let id = 0; const waiting = new Map(), listeners = new Map();
  await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = () => fail(new Error("DevTools socket didn't open")); });
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    if (m.id && waiting.has(m.id)) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.fail(new Error(m.error.message)) : w.ok(m.result); return; }
    if (m.method) listeners.get(m.sessionId ?? "")?.(m);
  };
  return {
    send: (method, params = {}, sessionId) => new Promise((ok, fail) => { const n = ++id; waiting.set(n, { ok, fail }); ws.send(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) })); }),
    on: (sessionId, fn) => listeners.set(sessionId, fn),
    off: (sessionId) => listeners.delete(sessionId),
    close: () => ws.close(),
  };
}

// In the page: wait for the harness (window.harnessReady or harness.run, up to 20 s), run it, return what the e2e spec asserts.
const RUN_IN_PAGE = `(async () => {
  for (let i = 0; i < 200 && !(window.harnessReady === true || typeof window.harness?.run === "function"); i++) await new Promise((r) => setTimeout(r, 100));
  if (typeof window.harness?.run !== "function") return { error: "the page never offered window.harness.run" };
  try { const r = await window.harness.run(); return { checks: r.map((x) => ({ name: String(x.name), ok: !!x.ok, detail: x.detail == null ? "" : String(x.detail).slice(0, 300) })) }; }
  catch (e) { return { error: String(e && e.stack || e).slice(0, 600) }; }
})()`;

/** One harness page in its own tab. -> { page, ms, checks, failed, errors, error } */
async function runPage(cdp, base, page) {
  const t0 = Date.now(), errors = []; let timer;
  // Its own browser context: harnesses share an origin, and one clears localStorage another reads, so tabs run side by side need their own.
  const { browserContextId } = await cdp.send("Target.createBrowserContext", { disposeOnDetach: true });
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  cdp.on(sessionId, (m) => { if (m.method === "Runtime.exceptionThrown") errors.push(String(m.params.exceptionDetails?.exception?.description ?? m.params.exceptionDetails?.text ?? "error").slice(0, 300)); });
  try {
    await cdp.send("Runtime.enable", {}, sessionId); await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Page.navigate", { url: `${base}/test/browser/${page}` }, sessionId);
    // Cleared in finally: a pending timer would keep npm test's process alive up to PAGE_MS after the harnesses finish.
    const timeout = new Promise((r) => { timer = setTimeout(() => r({ timedOut: true }), PAGE_MS); });
    const evaluated = (async () => {
      // Navigation replaces the page's context; evaluate once the harness's own document has loaded (about:blank also reads "complete").
      const here = `location.pathname.endsWith(${JSON.stringify("/" + page)}) && document.readyState === "complete"`;
      for (let i = 0; i < 200; i++) {
        const ready = await cdp.send("Runtime.evaluate", { expression: here, returnByValue: true }, sessionId).catch(() => null);
        if (ready?.result?.value === true) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      return cdp.send("Runtime.evaluate", { expression: RUN_IN_PAGE, awaitPromise: true, returnByValue: true }, sessionId);
    })();
    const out = /** @type {any} */ (await Promise.race([evaluated, timeout]));
    if (out.timedOut) return { page, ms: Date.now() - t0, checks: [], failed: [], errors, error: `timed out after ${PAGE_MS / 1000} s` };
    const v = out.result?.value ?? {};
    const checks = v.checks ?? [], failed = checks.filter((c) => !c.ok);
    return { page, ms: Date.now() - t0, checks, failed, errors, error: v.error ?? (out.exceptionDetails ? String(out.exceptionDetails.text) : (checks.length ? "" : "the harness ran no checks")) };
  } finally {
    clearTimeout(timer);
    cdp.off(sessionId);
    await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
    await cdp.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
  }
}

/** Run the harnesses. -> results, one per page, in page order. @param {{ root?: string, pages?: string[], concurrency?: number, chrome?: string }} o */
export async function runHarnesses({ root = ROOT, pages, concurrency = 4, chrome = findChrome() ?? "" } = {}) {
  if (!chrome) throw new Error("No Chrome found for the browser harnesses: set CHROME_BIN to a Chrome or Chromium binary.");
  const list = pages ?? (await harnessPages(root));
  const server = await serveRoot(root), browser = await launch(chrome), base = `http://127.0.0.1:${server.port}`;
  try {
    const results = new Array(list.length); let next = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, async () => {
      while (next < list.length) { const i = next++; results[i] = await runPage(browser.cdp, base, list[i]).catch((e) => ({ page: list[i], ms: 0, checks: [], failed: [], errors: [], error: String(e?.message ?? e) })); }
    }));
    return results;
  } finally { await browser.close(); await server.close(); }
}

/** One line per page: "ok  name  n checks  12.3 s", or what failed. */
export const resultLine = (/** @type {any} */ r) => {
  const bad = r.error || r.failed.length || r.errors.length;
  return `${bad ? "FAIL" : "ok  "} ${r.page.padEnd(26)} ${String(r.checks.length).padStart(3)} checks ${(r.ms / 1000).toFixed(1).padStart(6)} s`
    + (r.error ? `\n     ${r.error}` : "") + r.failed.map((c) => `\n     ✗ ${c.name}${c.detail ? ` [${c.detail.slice(0, 160)}]` : ""}`).join("") + r.errors.map((e) => `\n     page error: ${e}`).join("");
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const pages = process.argv.slice(2).filter((a) => a.endsWith(".html"));
  const t0 = Date.now(), results = await runHarnesses({ pages: pages.length ? pages : undefined });
  for (const r of results) console.log(resultLine(r));
  const bad = results.filter((r) => r.error || r.failed.length || r.errors.length);
  console.log(`\n${results.length} harnesses, ${results.reduce((n, r) => n + r.checks.length, 0)} checks, ${bad.length} failing, ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  process.exit(bad.length ? 1 : 0);
}
