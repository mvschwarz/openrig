// Live's reads on a Studio that runs with its SDK runtime: the shape Core gives every managed local Studio
// (studio-local-composition.ts sets sdkRuntime). Live's /api/live/* are this host's own routes and must never reach the SDK,
// while the SDK keeps its apps' calls and /api/studio/place.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHost, loadConfig, SDK_PATH } from "../server/host.mjs";

const LIVE = ["/api/live/stream", "/api/live/usual", "/api/live/page", "/api/live/open", "/api/live/stuck", "/api/live/seen"];
// The UI config Core writes for a managed local Studio (daemon studio-local-composition.ts localStudioComposition's uiConfig): the same
// keys and values for a Studio on uiPort with its SDK on sdkPort, read back through this host's own loadConfig, as Core's start does.
function coreUiConfig(dir, uiPort, sdkPort) {
  const uiUrl = `http://127.0.0.1:${uiPort}`, origins = [uiUrl, `http://localhost:${uiPort}`];
  const c = { port: uiPort, frontDoor: "desk", daemon: "http://daemon.invalid", bearerEnv: "OPENRIG_AUTH_BEARER_TOKEN", terminalBearerEnv: "OPENRIG_TERMINAL_BEARER_TOKEN",
    terminalWs: true, workspace: "Northwind", owner: { name: "Maya" }, agentRigs: "all", writes: true, appsRoot: path.join(dir, "apps"),
    roots: {}, studioDir: dir, sdkRuntime: `http://127.0.0.1:${sdkPort}`, origins, publicOrigins: [],
    previews: { slots: [] } };
  const file = path.join(dir, "studio-ui.json"); fs.writeFileSync(file, JSON.stringify(c));
  return { ...loadConfig(file, { HOME: dir }, { log: () => {} }), paneGeometry: async () => null };
}

test("SDK_PATH leaves Live's routes to this host and still sends the SDK its apps' calls and /api/studio/place", () => {
  for (const p of LIVE) assert.equal(SDK_PATH.test(p), false, p);
  for (const p of ["/api/collab/approvals", "/api/studio/place", "/api/lively", "/api/liveness"]) assert.equal(SDK_PATH.test(p), true, p);
  for (const p of ["/api/studio/info", "/api/places/work/list"]) assert.equal(SDK_PATH.test(p), false, p);
});

test("with an SDK runtime configured, every Live read is answered here and none reaches the SDK", async (t) => {
  // The SDK stub answers 418 so an answer from it can't pass for one of ours.
  const seen = []; const sdk = http.createServer((q, r) => { seen.push(q.method + " " + q.url); r.writeHead(418, { "content-type": "application/json" }); r.end('{"ok":false,"error":"no such contract route"}'); });
  await new Promise((r) => sdk.listen(0, "127.0.0.1", r)); t.after(() => sdk.close());
  // A listener first, so the config names its real port, as Core's does.
  const s = http.createServer(); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => { s.closeAllConnections?.(); s.close(); });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "live-sdk-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = coreUiConfig(dir, s.address().port, sdk.address().port);
  assert.equal(cfg.sdkRuntime, `http://127.0.0.1:${sdk.address().port}`, "Core's config keeps its SDK runtime");
  const h = await createHost(cfg, {}); s.on("request", h); s.on("upgrade", h.upgrade);
  const base = `http://127.0.0.1:${s.address().port}`;

  const seenNow = await fetch(base + "/api/live/seen");
  assert.equal(seenNow.status, 200, "seen is this host's own answer");
  assert.equal((await fetch(base + "/api/live/seen", { method: "PUT", headers: { "content-type": "application/json", origin: base }, body: "{}" })).status, 400, "a PUT without a point is refused here, not by the SDK");
  for (const p of ["/api/live/usual", "/api/live/open", "/api/live/stuck", "/api/live/page?after=0"]) {
    const r = await fetch(base + p); await r.text();
    assert.notEqual(r.status, 418, `${p} was answered by the SDK`);
  }
  // The stream: once its headers arrive it is ours; an abort before then still proves the SDK never saw it (checked below).
  const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), 1500);
  try { const r = await fetch(base + "/api/live/stream", { signal: ac.signal }); assert.notEqual(r.status, 418, "the stream was answered by the SDK"); ac.abort(); } catch (e) { if (e?.name !== "AbortError") throw e; } finally { clearTimeout(timer); }

  // The SDK keeps what is its own.
  assert.equal((await fetch(base + "/api/collab/approvals")).status, 418);
  assert.equal((await fetch(base + "/api/studio/place")).status, 418);
  assert.deepEqual(seen, ["GET /api/collab/approvals", "GET /api/studio/place"], "no Live read reached the SDK");
});
