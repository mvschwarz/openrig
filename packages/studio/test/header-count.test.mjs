// Node's default maxHeadersCount drops the headers past it on some versions (22.16 delivers about 1,023 pairs) and refuses the
// request on others (431). Tailscale's proxy adds its Funnel marker to the request, so a public request padded with filler
// headers could arrive at the local Studio without it. Every server Studio listens with (studioServer) delivers every header, bounded
// by a 16 KiB header size instead. These tests send real requests over real sockets: 1,500 filler headers, then the marker,
// both in one write and in small chunks.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import crypto from "node:crypto";
import { createHost, attachHost, PUBLIC_WORDS } from "../server/host.mjs";
import { studioServer, MAX_HEADER_BYTES } from "../server/http-server.mjs";
import { previewGateway } from "../server/preview-gateway.mjs";

const FILLERS = 1500;
const fillers = Array.from({ length: FILLERS }, (_, i) => `x${i}:1\r\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One request: the start line and host, the fillers, then the tail (the marker and the rest). Whole, or 20 fillers per write.
const send = (port, start, tail, chunked) => new Promise((resolve) => {
  let out = "";
  const c = net.connect(port, "127.0.0.1", async () => {
    c.setNoDelay(true);
    if (!chunked) return c.write(start + fillers.join("") + tail);
    c.write(start);
    for (let i = 0; i < fillers.length; i += 20) { c.write(fillers.slice(i, i + 20).join("")); await sleep(1); }
    c.write(tail);
  });
  c.on("data", (d) => { out += d; }); c.on("end", () => resolve(out)); c.on("error", () => resolve(out));
  setTimeout(() => { c.destroy(); resolve(out); }, 5000);
});
const MARKER = "Tailscale-Funnel-Request: ?1\r\n";

// The desk as production starts it (start()'s asLocal), on the server production listens with.
async function desk(t) {
  const cfg = { port: 0, frontDoor: "desk", daemon: "http://127.0.0.1:1", owner: { name: "QA" }, roots: {}, apps: [], origins: [] };
  const h = await createHost(cfg, { accessGate: null });
  const asLocal = (fn) => (req, ...rest) => { req.openrigLocal = true; return fn(req, ...rest); };
  const s = attachHost(studioServer(), Object.assign(asLocal(h), { upgrade: asLocal(h.upgrade), door: h.door }));
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => { s.closeAllConnections(); s.close(); });
  cfg.port = s.address().port;
  return s.address().port;
}

for (const chunked of [false, true]) {
  const how = chunked ? "in chunks" : "in one write";
  test(`a Funnel request padded with ${FILLERS} headers is still refused on the local Studio (${how}): read, page and upgrade`, async (t) => {
    const port = await desk(t);
    const host = `Host: 127.0.0.1:${port}\r\n`;
    const read = await send(port, `GET /api/studio/info HTTP/1.1\r\n${host}`, `${MARKER}Connection: close\r\n\r\n`, chunked);
    assert.match(read, /^HTTP\/1\.1 403/, read.slice(0, 200));
    assert.ok(read.includes(PUBLIC_WORDS.api), read.slice(0, 400));
    const page = await send(port, `GET / HTTP/1.1\r\n${host}Sec-Fetch-Mode: navigate\r\nAccept: text/html\r\n`, `${MARKER}Connection: close\r\n\r\n`, chunked);
    assert.match(page, /^HTTP\/1\.1 403/, page.slice(0, 200));
    assert.ok(page.includes(PUBLIC_WORDS.page));
    const up = await send(port, `GET /api/terminal/ws HTTP/1.1\r\n${host}Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n`, `${MARKER}\r\n`, chunked);
    assert.match(up, /^HTTP\/1\.1 403/, up.slice(0, 200));
    assert.match(up, /x-openrig-refused: public/i);
  });

  test(`/healthz still answers a padded request (${how}), and a preview slot refuses one with the marker`, async (t) => {
    const port = await desk(t);
    const health = await send(port, `GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n`, `${MARKER}Connection: close\r\n\r\n`, chunked);
    assert.match(health, /^HTTP\/1\.1 200/, health.slice(0, 200));
    // A preview slot with the local Studio's guard: the marker refuses (403) before anything reaches the app.
    const slotPort = await new Promise((r) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
    const gw = previewGateway({ slots: [{ port: slotPort, origin: `http://127.0.0.1:${slotPort}` }], key: crypto.randomBytes(32),
      reg: { get: (id) => id === "app/main" ? { id, project: "app", branch: "main", worktree: "/work/app" } : null }, live: async () => null, studioOrigin: "https://studio.example.test" });
    const servers = gw.listen((req) => (req.headers["tailscale-funnel-request"] !== undefined ? PUBLIC_WORDS.api : null));
    t.after(() => servers.forEach((s) => { s.closeAllConnections(); s.close(); }));
    await gw.assign("app/main");   // allocate the on-demand listener before sending the padded request
    const slot = await send(slotPort, `GET / HTTP/1.1\r\nHost: 127.0.0.1:${slotPort}\r\n`, `${MARKER}Connection: close\r\n\r\n`, chunked);
    assert.match(slot, /^HTTP\/1\.1 403/, slot.slice(0, 200));
    assert.ok(slot.includes(PUBLIC_WORDS.api));
  });

  test(`without the marker, every one of the ${FILLERS} headers reaches the handler (${how})`, async (t) => {
    const s = studioServer((req, res) => res.end(String(req.rawHeaders.length / 2)));
    await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => { s.closeAllConnections(); s.close(); });
    const out = await send(s.address().port, "GET / HTTP/1.1\r\nHost: a\r\n", "Connection: close\r\n\r\n", chunked);
    assert.match(out, /^HTTP\/1\.1 200/, out.slice(0, 200));
    assert.equal(out.split("\r\n\r\n").pop(), String(FILLERS + 2));
  });
}

test("headers past 16 KiB are still refused (431): the count is unlimited, the size isn't", async (t) => {
  assert.equal(MAX_HEADER_BYTES, 16384);
  const s = studioServer((req, res) => res.end("served"));
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => { s.closeAllConnections(); s.close(); });
  const big = await new Promise((resolve) => {
    let out = "";
    const c = net.connect(s.address().port, "127.0.0.1", () => c.write(`GET / HTTP/1.1\r\nHost: a\r\nx-big: ${"a".repeat(MAX_HEADER_BYTES)}\r\nConnection: close\r\n\r\n`));
    c.on("data", (d) => { out += d; }); c.on("end", () => resolve(out)); c.on("error", () => resolve(out));
  });
  assert.match(big, /^HTTP\/1\.1 431/);
});

test("every server Studio listens with is a studioServer: no bare HTTP server anywhere in server/ but the helper itself", () => {
  // Every server module, not a list of them: a listener added later (a place, a bridge) would otherwise get Node's default header count
  // without a red test. Comments don't count; the helper is the one place allowed to create the server.
  const root = new URL("../server/", import.meta.url);
  const files = fs.readdirSync(root, { recursive: true }).map(String).filter((f) => f.endsWith(".mjs") && f.split(/[\\/]/).pop() !== "http-server.mjs");
  assert.ok(files.length > 20, `read the server modules (${files.length})`);
  for (const f of files) {
    const code = fs.readFileSync(new URL(f.split(/[\\/]/).join("/"), root), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    assert.equal(code.match(/\bhttps?\.createServer\(|new\s+https?\.Server\b|\bcreateServer\(\s*\{[^}]*\}\s*,/g), null, `server/${f}`);
  }
});
