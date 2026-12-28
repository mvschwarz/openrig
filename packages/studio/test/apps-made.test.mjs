// Which apps the team made, for Home's Today ("<App>, made by your team"): /api/studio/apps marks them made: true. Made: an app installed
// under <studioDir>/extensions/apps (where a lead's install-app puts its apps), or one of the team's mounted extensions, and the team's own
// product preview. Never a shipped built-in the profile keeps (Set up, and Sign in and Connections with it): those carry no field.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { registeredApps, createHost } from "../server/host.mjs";

/** A Studio's files in memory: a managed release catalog with these shipped ids, the enabled apps, the profile's keeps and the mounts. */
function studio({ enabled, shipped = ["setup", "sign-in", "connections", "requests"], keep = [], mounted = [], managed = true, ext = [], preview = false }) {
  const dir = "/fixture/studio", catalog = path.join(dir, ".studio-release/current/studioApps"), files = new Map();
  const put = (/** @type {string} */ p, /** @type {any} */ v) => files.set(p, JSON.stringify(v));
  put(path.join(dir, "studio.json"), { appsRoot: catalog, apps: enabled, profileKeep: keep });
  put(path.join(dir, ".studio-release/installed.json"), { descriptor: { components: { studioApps: { apps: shipped } } } });
  put(path.join(dir, ".studio-release/extensions.json"), { managed, mounted: mounted.map((id) => ({ path: `apps/${id}` })) });
  for (const id of enabled) if (!ext.includes(id)) put(path.join(catalog, "apps", id, "app.json"), { name: id, category: "studio" });
  for (const id of ext) put(path.join(dir, "extensions/apps", id, "app.json"), { name: `Team ${id}`, category: "studio" });
  if (preview) put(path.join(dir, "data/project.json"), { name: "Signoff", environments: { local: { surface: "signoff" } } });
  const read = (/** @type {string} */ p) => { if (files.has(p)) return /** @type {string} */ (files.get(p)); throw Object.assign(new Error("missing"), { code: "ENOENT" }); };
  return registeredApps({ studioDir: dir, sdkRuntime: "http://127.0.0.1:8892" }, read) ?? [];
}
const made = (/** @type {any[]} */ apps) => apps.map((a) => [a.id, a.made === true ? "made" : "made" in a ? `made=${a.made}` : "-"]);

test("a team-installed app (the extension root) and a mounted team app are made", () => {
  assert.deepEqual(made(studio({ enabled: ["team-notes", "setup"], ext: ["team-notes"], mounted: ["setup"] })), [["team-notes", "made"], ["setup", "made"]]);
  // An extension copy of a shipped id is the team's own: made.
  assert.deepEqual(made(studio({ enabled: ["requests"], ext: ["requests"] })), [["requests", "made"]]);
});

test("a kept shipped Set up, and Sign in and Connections with it, carry no field", () => {
  assert.deepEqual(made(studio({ enabled: ["setup", "sign-in", "connections"], keep: ["setup"] })), [["setup", "-"], ["sign-in", "-"], ["connections", "-"]]);
  // Mounted too, it's still the kept built-in, not the team's.
  assert.deepEqual(made(studio({ enabled: ["setup"], keep: ["setup"], mounted: ["setup"] })), [["setup", "-"]]);
});

test("the team's own product preview is made", () => {
  assert.deepEqual(made(studio({ enabled: [], preview: true })), [["local-preview", "made"]]);
});

test("an unmanaged catalog (no release provenance) lists as before; only extension-root apps are made", () => {
  assert.deepEqual(made(studio({ enabled: ["setup", "requests", "team-notes"], managed: false, ext: ["team-notes"] })), [["setup", "-"], ["requests", "-"], ["team-notes", "made"]]);
});

test("served: GET /api/studio/apps passes made through, and only where it's true", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apps-made-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (/** @type {string} */ rel, /** @type {any} */ v) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v)); };
  const catalog = path.join(dir, ".studio-release/current/studioApps");
  put("studio.json", { appsRoot: catalog, apps: ["setup", "team-notes"], profileKeep: ["setup"] });
  put(".studio-release/installed.json", { descriptor: { components: { studioApps: { apps: ["setup"] } } } });
  put(".studio-release/extensions.json", { managed: true, mounted: [] });
  put(".studio-release/current/studioApps/apps/setup/app.json", { name: "Set up", surface: { path: "/surfaces/setup.html" } });
  put("extensions/apps/team-notes/app.json", { name: "Team notes", surface: { path: "/surfaces/team-notes.html" } });
  put("data/project.json", { name: "Signoff", environments: { local: { url: "https://signoff.invented.example/", surface: "signoff" } } });
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Harbor", lead: null, customer: null, owner: { name: "Owner" }, writes: false, appsRoot: null, roots: {}, origins: [], dataDir: null, studioDir: dir };
  const h = await createHost(cfg, {}); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = /** @type {any} */ (s.address()).port;
  const j = await (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/apps`)).json();
  assert.deepEqual(made(j.apps), [["local-preview", "made"], ["setup", "-"], ["team-notes", "made"]]);
});
