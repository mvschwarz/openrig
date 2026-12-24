// A Studio with no sign-in never serves a request that came in from the public internet through Tailscale Funnel. Tailscale's
// proxy sets Tailscale-Funnel-Request on those and deletes any copy a caller sends, so its presence refuses: pages, reads,
// live connections and Expect: 100-continue alike, whatever its value or case. Without it, the local Studio serves as before (this
// computer, the tailnet).
// What these tests can't prove: that a public request always carries the marker. That rests on Tailscale's proxy (an HTTP handler,
// 1.72 and later); a TCP forward or an older Tailscale sends none, which is why a Studio with no sign-in stays off a public address.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { createHost, attachHost, PUBLIC_WORDS, FUNNEL_MARKER } from "../server/host.mjs";

// The local Studio as production starts it: every TCP request is marked local before the handler (start()'s asLocal).
async function desk(t) {
  const cfg = { port: 0, frontDoor: "desk", daemon: "http://127.0.0.1:1", owner: { name: "QA" }, roots: {}, apps: [], origins: [] };
  const h = await createHost(cfg, { accessGate: null });
  const asLocal = (fn) => (req, ...rest) => { req.openrigLocal = true; return fn(req, ...rest); };
  const s = attachHost(http.createServer(), Object.assign(asLocal(h), { upgrade: asLocal(h.upgrade), door: h.door }));
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  cfg.port = s.address().port;   // the local Studio answers only at its own address
  return { origin: `http://127.0.0.1:${cfg.port}`, port: cfg.port };
}
const raw = (port, text) => new Promise((resolve) => {
  const c = net.connect(port, "127.0.0.1", () => c.write(text)); let out = "";
  c.on("data", (d) => { out += d; }); c.on("end", () => resolve(out)); c.on("error", () => resolve(out)); setTimeout(() => { c.destroy(); resolve(out); }, 3000);
});

test("the marker's name is Tailscale's own header, lowercased as Node gives it", () => {
  assert.equal(FUNNEL_MARKER, "tailscale-funnel-request");
});

test("the local Studio refuses a read that came in through Funnel, whatever the marker's value", async (t) => {
  const { origin } = await desk(t);
  for (const v of ["?1", "?0", "1", "", "anything"]) {
    const r = await fetch(origin + "/api/studio/info", { headers: { "Tailscale-Funnel-Request": v } });
    assert.equal(r.status, 403, JSON.stringify(v));
    assert.equal(r.headers.get("x-openrig-refused"), "public");
    assert.deepEqual(await r.json(), { ok: false, why: PUBLIC_WORDS.api, reason: "public_without_signin" });
  }
});

test("a page load through Funnel gets plain words, never the Studio", async (t) => {
  const { port } = await desk(t);
  // A browser's navigation (fetch() would send sec-fetch-mode: cors, which isn't a page load).
  const out = await raw(port, `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nSec-Fetch-Mode: navigate\r\nAccept: text/html\r\nTailscale-Funnel-Request: ?1\r\nConnection: close\r\n\r\n`);
  assert.match(out, /^HTTP\/1\.1 403/);
  assert.ok(out.includes(PUBLIC_WORDS.page), out.slice(0, 400));
  assert.doesNotMatch(out, /<script/);
});

test("a live connection (an upgrade) and an Expect: 100-continue through Funnel are refused before anything runs", async (t) => {
  const { port } = await desk(t);
  const up = await raw(port, "GET /api/terminal/ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nTailscale-Funnel-Request: ?1\r\n\r\n");
  assert.match(up, /^HTTP\/1\.1 403/); assert.match(up, /x-openrig-refused: public/i);
  const cont = await raw(port, "POST /api/work/anything HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 2\r\nExpect: 100-continue\r\nTAILSCALE-FUNNEL-REQUEST: ?1\r\n\r\n");
  assert.match(cont, /^HTTP\/1\.1 403/); assert.doesNotMatch(cont, /100 Continue/);
  assert.match(cont, /public_without_signin/);
});

test("without the marker the local Studio serves as before: this computer, and tailnet requests with Tailscale's identity headers", async (t) => {
  const { origin } = await desk(t);
  for (const headers of [{}, { "tailscale-user-login": "someone@example.invalid", "x-forwarded-for": "100.64.0.9" }]) {
    const r = await fetch(origin + "/api/studio/info", { headers });
    assert.notEqual(r.status, 403, JSON.stringify(headers));
    assert.equal(r.headers.get("x-openrig-refused"), null);
    await r.body?.cancel();
  }
});

