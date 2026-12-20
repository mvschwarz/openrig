// DNS rebinding: a page on another site can point its own name at 127.0.0.1 and reach this Studio over loopback, as "same origin".
// Its requests still carry its own Host, and a same-origin GET carries no Origin. So every page, API read, app path and socket must
// name one of this Studio's own addresses in Host, and a socket must also come from this Studio's own page (Origin).
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { createHost } from "../server/host.mjs";

const AGENTS = [{ key: "agent-aaa", seat: "lead@team", runtime: "claude-code", available: true, conversation: "c1", state: "running" }];
const chat = { handle: async (req, verb) => (req.viewer?.owner && verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }] : [200, {}]) };

async function world(t) {
  const core = [], sdk = [];
  const daemon = net.createServer((s) => { let b = ""; s.on("data", (d) => { b += d; if (b.includes("\r\n\r\n")) { core.push(b); s.end("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n"); } }); });
  await new Promise((r) => daemon.listen(0, "127.0.0.1", r)); t.after(() => daemon.close());
  const runtime = http.createServer((req, res) => { sdk.push(req.url); res.writeHead(200, { "content-type": "text/plain" }); res.end("from the apps runtime"); });
  runtime.on("upgrade", (req, socket) => { sdk.push(req.url); socket.end("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n"); });
  await new Promise((r) => runtime.listen(0, "127.0.0.1", r)); t.after(() => runtime.close());
  const cfg = { port: 0, daemon: `http://127.0.0.1:${daemon.address().port}`, bearer: "", workspace: "W", lead: "lead@team", customer: "maya@team", owner: { name: "Maya" },
    writes: false, appsRoot: null, roots: {}, origins: [], terminalWs: true, terminalBearer: "term-secret-for-test", sdkRuntime: `http://127.0.0.1:${runtime.address().port}` };
  const h = await createHost(cfg, { boxChat: chat }); const s = http.createServer(h); s.on("upgrade", h.upgrade);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const own = `127.0.0.1:${cfg.port}`;
  /** A loopback GET with the Host the browser would send. */
  const get = (path, host) => new Promise((ok, no) => {
    const r = http.request({ host: "127.0.0.1", port: cfg.port, path, headers: { host } }, (res) => { let b = ""; res.on("data", (d) => { b += d; }); res.on("end", () => ok({ status: res.statusCode, body: b })); });
    r.on("error", no); r.end();
  });
  /** A loopback WebSocket upgrade; the first status line back. */
  const up = (path, host, origin) => new Promise((ok) => {
    const c = net.connect(cfg.port, "127.0.0.1", () => c.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${origin ? `Origin: ${origin}\r\n` : ""}\r\n`));
    let b = ""; c.on("data", (d) => { b += d; if (b.includes("\r\n\r\n")) { ok(b.split("\r\n")[0]); c.destroy(); } }); c.on("error", () => ok("error"));
  });
  return { get, up, own, port: cfg.port, core, sdk };
}

test("a rebinding page's Host is refused on loopback: the page, a JSON read, an app path; this Studio's own names still answer", async (t) => {
  const w = await world(t);
  for (const host of [`evil.example:${w.port}`, "evil.example", `127.0.0.1.evil.example:${w.port}`, `localhost:${w.port + 1}`]) {
    for (const p of ["/", "/index.html", "/api/studio/info", "/api/studio/agents", "/vendor/x.js", "/api/files/list"]) {
      const r = await w.get(p, host);
      assert.equal(r.status, 403, `${host} ${p}`);
      assert.doesNotMatch(r.body, /Maya|lead@team|from the apps runtime|<html/i, `${host} ${p}: nothing of this Studio's`);
    }
  }
  assert.deepEqual(w.sdk, [], "nothing reached the apps runtime");
  // Positive control: this Studio's own names.
  for (const host of [w.own, `localhost:${w.port}`]) {
    assert.equal((await w.get("/", host)).status, 200, host);
    assert.equal((await w.get("/api/studio/info", host)).status, 200, host);
    assert.equal((await w.get("/vendor/x.js", host)).status, 200, host);
  }
});

test("a socket needs both: this Studio's Host and this Studio's own page as Origin", async (t) => {
  const w = await world(t);
  const term = "/api/studio/agents/lead%40team/terminal/ws", own = `http://${w.own}`;
  for (const p of [term, "/team/ws"]) {
    assert.match(await w.up(p, `evil.example:${w.port}`, own), /403/, `${p}: a rebinding Host, even with this Studio's Origin`);
    assert.match(await w.up(p, `evil.example:${w.port}`, `http://evil.example:${w.port}`), /403/, `${p}: a rebinding page as it really arrives`);
    assert.match(await w.up(p, w.own, `http://evil.example:${w.port}`), /403/, `${p}: another site's Origin`);
    assert.match(await w.up(p, w.own, null), /403/, `${p}: no Origin`);
  }
  assert.equal(w.core.length, 0, "nothing reached Core's terminal");
  assert.deepEqual(w.sdk, [], "nothing reached the apps runtime");
  // Positive control: this Studio's own page.
  assert.match(await w.up(term, w.own, own), /101/);
  assert.match(await w.up("/team/ws", w.own, own), /101/);
});
