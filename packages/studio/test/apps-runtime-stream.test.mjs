// An app's live stream through this Studio (the apps runtime's /api/events, which the SDK's signal.js watches): the host's time limit is
// for the runtime's answer, not for the whole stream. It used to cover the body too, so every app's stream was cut at 30 s and the app
// fell to "polling fallback" and back, over and over, on the person's screen. A runtime that doesn't answer still gets 502 in time.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHost } from "../server/host.mjs";

async function host(t, sdkHandler, answerMs) {
  const sdk = http.createServer(sdkHandler);
  await new Promise((r) => sdk.listen(0, "127.0.0.1", r)); t.after(() => { sdk.closeAllConnections?.(); sdk.close(); });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apps-stream-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Harbor", lead: null, owner: { name: "Owner" }, writes: false, appsRoot: null, roots: {},
    origins: [], dataDir: null, studioDir: dir, sdkRuntime: `http://127.0.0.1:${sdk.address().port}`, sdkAnswerMs: answerMs };
  const h = await createHost(cfg, {}); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => { s.closeAllConnections?.(); s.close(); }); cfg.port = s.address().port;
  return cfg;
}

test("an app's event stream outlives the host's answer time limit", async (t) => {
  const cfg = await host(t, (req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" }); res.write(": connected\n\n");
    const late = setTimeout(() => res.write("event: change\ndata: {}\n\n"), 600); res.on("close", () => clearTimeout(late));
  }, 200);
  // The deadline interrupts a read that's waiting (a stream left open with nothing sent), not only the loop between reads.
  const deadline = AbortSignal.timeout(3000);
  const r = await fetch(`http://127.0.0.1:${cfg.port}/api/events`, { signal: deadline });
  assert.equal(r.status, 200);
  const rd = r.body.getReader(); let got = "";
  try {
    while (!got.includes("event: change")) { const { done, value } = await rd.read(); if (done) break; got += Buffer.from(value).toString(); }
  } catch { /* the deadline ended the read: what arrived is checked below */ } finally { await rd.cancel().catch(() => {}); }
  assert.match(got, /event: change/, `the event sent after the time limit arrives; got ${JSON.stringify(got)}`);
});

test("a runtime that doesn't answer within the limit is still 502, not a hung request", async (t) => {
  const cfg = await host(t, () => { /* never answers */ }, 200);
  const at = Date.now(); const r = await fetch(`http://127.0.0.1:${cfg.port}/api/events`, { signal: AbortSignal.timeout(2500) });
  assert.equal(r.status, 502); assert.ok(Date.now() - at < 2500, "answered in time");
  assert.deepEqual(await r.json(), { ok: false, why: "The apps runtime isn't answering." });
});
