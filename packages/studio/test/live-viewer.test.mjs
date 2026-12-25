// Live's viewer: /api/live/open says who is looking, so "waiting on you" counts only their own person's
// requests and another person's read by name. The host resolves the person as every place does (the pick, the config person, the only
// human); with people registered and none resolved, nobody is "you"; with no one registered, this machine's one person is.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHost, loadConfig } from "../server/host.mjs";

async function liveOpen(t, { humans, person = undefined }) {
  const fetchImpl = async (url) => {
    const p = new URL(String(url)).pathname;
    const body = p === "/api/gateway/connections" ? { humans } : p === "/api/queue/list" ? [] : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  const s = http.createServer(); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => { s.closeAllConnections?.(); s.close(); });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "live-viewer-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const uiUrl = `http://127.0.0.1:${s.address().port}`;
  const c = { port: s.address().port, frontDoor: "desk", daemon: "http://daemon.invalid", workspace: "Northwind", owner: { name: "Maya" }, agentRigs: "all",
    writes: true, appsRoot: path.join(dir, "apps"), roots: {}, studioDir: dir, origins: [uiUrl], publicOrigins: [], previews: { slots: [] }, ...(person ? { person } : {}) };
  const file = path.join(dir, "studio-ui.json"); fs.writeFileSync(file, JSON.stringify(c));
  const h = await createHost({ ...loadConfig(file, { HOME: dir }, { log: () => {} }), paneGeometry: async () => null }, { fetchImpl });
  s.on("request", h);
  const r = await fetch(uiUrl + "/api/live/open");
  assert.equal(r.status, 200);
  return r.json();
}
const MAYA = { entityId: "maya", displayName: "Maya" }, ROSA = { entityId: "rosa", displayName: "Rosa" };

test("the one person here is the viewer, and every person is named", async (t) => {
  const b = await liveOpen(t, { humans: [MAYA] });
  assert.deepEqual(b.viewer, { known: true, address: "maya@external", name: "Maya" });
  assert.deepEqual(b.people, { "maya@external": "Maya" });
});

test("two people: the configured person is the viewer; with none chosen, nobody is you", async (t) => {
  assert.deepEqual((await liveOpen(t, { humans: [MAYA, ROSA], person: "rosa" })).viewer, { known: true, address: "rosa@external", name: "Rosa" });
  const none = await liveOpen(t, { humans: [MAYA, ROSA] });
  assert.deepEqual(none.viewer, { known: false });
  assert.deepEqual(none.people, { "maya@external": "Maya", "rosa@external": "Rosa" }, "still named, so a request reads 'needs Maya'");
});

test("no one registered: this machine's one person is every person request's", async (t) => {
  assert.deepEqual((await liveOpen(t, { humans: [] })).viewer, { known: true, everyone: true });
});

test("a configured person nobody registered: still this machine's one person", async (t) => {
  assert.deepEqual((await liveOpen(t, { humans: [], person: "pat" })).viewer, { known: true, everyone: true });
});
