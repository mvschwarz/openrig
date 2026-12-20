// The host's /healthz: the one path open before the Funnel check. 200 while the SDK
// runtime answers its own /healthz 2xx, 503 otherwise; a fixed body, never the SDK's; nothing else opens, and a refused visitor stays refused.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost, attachHost } from "../server/host.mjs";

async function serve(t, { sdk = 200, gate = async () => ({ owner: false }) } = {}) {
  const asked = [];
  const cfg = { port: 0, origins: [], daemon: "http://127.0.0.1:1", workspace: "W", lead: "lead@w", owner: { name: "F" }, writes: false, roots: {}, apps: [], frontDoor: "desk", sdkRuntime: "http://127.0.0.1:9" };
  const fetchImpl = async (u) => { asked.push(String(u)); if (sdk === "down") throw new Error("ECONNREFUSED"); return new Response('{"ok":false,"secret":"x"}', { status: sdk }); };
  const h = await createHost(cfg, { accessGate: gate, fetchImpl });
  const srv = attachHost(http.createServer(), h); await new Promise((r) => srv.listen(0, "127.0.0.1", r)); cfg.port = srv.address().port;
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });
  const req = (p, { method = "GET", headers = {} } = {}) => new Promise((resolve, reject) => {
    const r = http.request(`http://127.0.0.1:${cfg.port}${p}`, { method, headers }, (res) => { let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => resolve({ status: res.statusCode, body: b, cache: res.headers["cache-control"] })); });
    r.on("error", reject); r.end();
  });
  return { req, asked };
}

test("/healthz is open before the Funnel check and reports the SDK's health as a fixed body", async (t) => {
  const up = await serve(t);
  const g = await up.req("/healthz"); assert.deepEqual([g.status, g.body, g.cache], [200, "ok\n", "no-store"]);
  assert.equal((await up.req("/healthz", { method: "HEAD" })).status, 200);
  assert.deepEqual(up.asked, ["http://127.0.0.1:9/healthz", "http://127.0.0.1:9/healthz"], "only the SDK's own health");
  const sick = await serve(t, { sdk: 503 }); const s = await sick.req("/healthz"); assert.deepEqual([s.status, s.body], [503, "unavailable\n"]);
  assert.ok(!s.body.includes("secret"), "never the SDK's body");
  const down = await serve(t, { sdk: "down" }); assert.equal((await down.req("/healthz")).status, 503);
});

