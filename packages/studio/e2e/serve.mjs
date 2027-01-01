// A static server for the gate: the Studio UI's repository root, as the browser harnesses expect it (/web/..., /test/browser/...,
// /server/places/lib/items.mjs). Local files only; nothing here reaches a daemon. PORT from the environment (default 8791).
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const TYPES = { ".html": "text/html; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".md": "text/plain; charset=utf-8" };
const port = Number(process.env.PORT) || 8791;

createServer(async (req, res) => {
  // Chrome asks for this even on a fixture with no icon. It has none; other missing files still fail loudly.
  if (new URL(req.url, "http://x").pathname === "/favicon.ico") { res.writeHead(204).end(); return; }
  // /shell/... is web/shell/..., as the Studio UI host serves web/ at its root (the Terminal tab loads /shell/vendor/xterm/xterm.js).
  const raw = decodeURIComponent(new URL(req.url, "http://x").pathname), path = raw.startsWith("/shell/") ? "/web" + raw : raw;
  const file = normalize(join(root, path));
  if (!file.startsWith(root.endsWith(sep) ? root : root + sep)) { res.writeHead(403).end(); return; }
  try {
    const s = await stat(file); if (!s.isFile()) throw new Error("not a file");
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
    res.end(await readFile(file));
  } catch { res.writeHead(404, { "content-type": "text/plain" }).end("not found"); }
}).listen(port, "127.0.0.1", () => console.log(`e2e static server on http://127.0.0.1:${port}`));
