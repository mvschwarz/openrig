// Apps says above Signoff why this Studio has two apps. The box's owner sets one short line on the preview
// (project.json environments.local.note); the host passes it as the app's note, plain short text only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { registeredApps, createHost } from "../server/host.mjs";
const LINE = "Signoff is an app this team already built and runs. Greystone, the app in the tour, is the one you can ask the team to build.";
function studioWith(t, local) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-note-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "data")); fs.writeFileSync(path.join(dir, "studio.json"), JSON.stringify({ apps: [] }));
  fs.writeFileSync(path.join(dir, "data", "project.json"), JSON.stringify({ name: "Signoff", environments: { local } }));
  return dir;
}
test("the preview's note travels as the app's note; unsafe or long text is left out", (t) => {
  const base = { url: "https://harbor-app.openrig.ai/", surface: "signoff" };
  assert.equal(registeredApps({ studioDir: studioWith(t, { ...base, note: `  ${LINE}  ` }), origins: [] })[0].note, LINE);
  for (const note of [undefined, "", "x".repeat(241), "a <b>", "two\nlines", 42]) assert.equal("note" in registeredApps({ studioDir: studioWith(t, { ...base, note }), origins: [] })[0], false, JSON.stringify(note));
});

test("served: GET /api/studio/apps carries the preview's note (the response's field list once dropped it)", async (t) => {
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Harbor", lead: null, customer: null, owner: { name: "Owner" }, writes: false, appsRoot: null, roots: {}, origins: [], dataDir: null,
    studioDir: studioWith(t, { url: "https://harbor-app.openrig.ai/", surface: "signoff", note: LINE }) };
  const h = await createHost(cfg, {}); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const j = await (await fetch(`http://127.0.0.1:${s.address().port}/api/studio/apps`)).json();
  assert.equal(j.apps[0].id, "local-preview"); assert.equal(j.apps[0].note, LINE);
});
