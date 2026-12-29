// TEST ONLY: exact GET replay of a private capture. No Core filtering, live client, writes or background work.
// Bodies stay as captured bytes, including malformed JSON and error responses. Metadata alone is parsed here.
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const sha = (b) => createHash("sha256").update(b).digest("hex");
const within = (root, file) => file.startsWith(root + path.sep);

export async function readExport(manifestFile, { onOmission = () => {} } = {}) {
  const root = await fs.realpath(path.dirname(manifestFile));
  let manifest;
  try { manifest = JSON.parse(await fs.readFile(manifestFile, "utf8")); }
  catch { throw Error("The capture manifest could not be read."); }
  if (manifest?.schema !== "studio.read-capture/v1" || !Array.isArray(manifest.captures))
    throw Error("The capture manifest has an unsupported shape.");
  const routes = new Map();
  const bodyOf = async (entry) => {
    let body;
    try { body = await fs.readFile(entry.file); }
    catch { throw Error("A captured body could not be read."); }
    if (body.length !== entry.bytes || sha(body) !== entry.sha256) throw Error("A captured body changed or is incomplete.");
    return body;
  };
  for (const [i, c] of manifest.captures.entries()) {
    if (c?.method !== "GET" || typeof c.requestTarget !== "string" || !c.requestTarget.startsWith("/api/") || /[\r\n#]/.test(c.requestTarget)
        || !Number.isInteger(c.status) || c.status < 200 || c.status > 599 || typeof c.bodyFile !== "string" || path.isAbsolute(c.bodyFile)
        || !Number.isSafeInteger(c.bytes) || c.bytes < 0 || !/^[a-f0-9]{64}$/.test(c.sha256)
        || (c.contentType !== undefined && (typeof c.contentType !== "string" || /[\r\n]/.test(c.contentType))))
      throw Error(`Invalid captured response at entry ${i}.`);
    if (routes.has(c.requestTarget)) throw Error(`Duplicate captured request at entry ${i}.`);
    let file;
    try { file = await fs.realpath(path.resolve(root, c.bodyFile)); }
    catch { throw Error(`Missing captured body at entry ${i}.`); }
    if (!within(root, file)) throw Error(`Captured body outside the fixture at entry ${i}.`);
    const entry = { ...c, file };
    await bodyOf(entry); // Verify the whole capture before accepting any requests, one body at a time.
    routes.set(c.requestTarget, entry);
  }
  const stats = { captures: routes.size, requests: 0, matched: 0, omitted: 0, refusedWrites: 0, invalidBodies: 0, bytesServed: 0 };
  const send = (res, code, data, headers = {}) => {
    const body = Buffer.from(JSON.stringify(data));
    res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", "content-length": body.length, ...headers });
    res.end(body);
  };
  const handler = async (req, res) => {
    stats.requests++;
    if (req.method !== "GET") {
      stats.refusedWrites++; req.resume();
      return send(res, 405, { ok: false, error: "capture_read_only" }, { allow: "GET" });
    }
    // Deliberately use the raw target: ordering, repeated parameters and percent encoding are part of the captured query.
    const entry = routes.get(req.url);
    if (!entry) {
      stats.omitted++;
      onOmission({ method: req.method, requestTarget: req.url }); // Caller may record this ONLY in the private evidence route.
      return send(res, 501, { ok: false, error: "query_not_captured" });
    }
    let body;
    try { body = await bodyOf(entry); }
    catch { stats.invalidBodies++; return send(res, 503, { ok: false, error: "capture_body_unavailable" }); }
    stats.matched++; stats.bytesServed += body.length;
    res.writeHead(entry.status, { "content-type": entry.contentType ?? "application/json", "content-length": body.length, "cache-control": "no-store" });
    res.end(body);
  };
  return { handler, stats: () => ({ ...stats }) };
}

export async function serveReadExport(manifestFile, { port = 0, onOmission } = {}) {
  const capture = await readExport(manifestFile, { onOmission });
  const server = http.createServer((req, res) => {
    capture.handler(req, res).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
  return { server, origin: `http://127.0.0.1:${server.address().port}`, stats: capture.stats };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  if (!file) throw Error("Usage: node read-export.mjs <private manifest.json> [port]");
  const fixture = await serveReadExport(path.resolve(file), { port: Number(process.argv[3] ?? 7497) });
  console.log(JSON.stringify({ fixture: "captured-reads", origin: fixture.origin, captures: fixture.stats().captures }));
}
