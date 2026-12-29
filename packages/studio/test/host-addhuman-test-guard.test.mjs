// The host's own `rig gateway human add` never runs under node --test, so fixture people can't reach a real daemon
// from host tests without an addHuman stand-in. People's Add me is the route that runs it.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHost, attachHost } from "../server/host.mjs";

test("under node --test, Add me with no addHuman stand-in never reaches the real rig: nothing is added or written", async (t) => {
  assert.ok(process.env.NODE_TEST_CONTEXT, "node --test sets NODE_TEST_CONTEXT");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guard-host-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // PATH holds only a fake `rig` that records being run: if the guard failed, the host would exec it.
  const bin = path.join(dir, "bin"), ran = path.join(dir, "rig-ran"); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "rig"), `#!/bin/sh\necho "$@" >> "${ran}"\n`, { mode: 0o755 });
  const oldPath = process.env.PATH; process.env.PATH = bin; t.after(() => { process.env.PATH = oldPath; });
  const fetchImpl = async (u) => String(u).endsWith("/api/gateway/connections") ? new Response(JSON.stringify({ humans: [] }), { headers: { "content-type": "application/json" } }) : new Response("{}", { status: 404 });
  const cfg = { port: 0, frontDoor: "desk", daemon: "http://daemon.invalid", owner: { name: "Rosa" }, roots: {}, apps: [], origins: [], dataDir: dir, people: {} };
  const h = await createHost(cfg, { fetchImpl });
  const s = attachHost(http.createServer(), h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  cfg.port = s.address().port; const o = `http://127.0.0.1:${cfg.port}`;
  const r = await fetch(`${o}/api/studio/people/self`, { method: "POST", headers: { origin: o, "content-type": "application/json" }, body: JSON.stringify({ name: "Guard" }) });
  assert.equal(r.status, 502, "the guard refuses, so no one is added");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(fs.existsSync(ran), false, "the real rig was never run");
  assert.equal(fs.existsSync(path.join(dir, "people.json")), false, "nothing was written");
});
