import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { registeredApps } from "../server/host.mjs";

function fixture({ enabled = ["requests", "home", "architect", "team-notes"], shipped = ["requests", "home", "architect"] } = {}) {
  const studio = "/fixture/studio", catalog = path.join(studio, ".studio-release/current/studioApps"), files = new Map();
  const put = (p, value) => files.set(p, JSON.stringify(value));
  put(path.join(studio, "studio.json"), { appsRoot: catalog, apps: enabled });
  put(path.join(studio, ".studio-release/installed.json"), { descriptor: { components: { studioApps: { apps: shipped } } } });
  put(path.join(studio, ".studio-release/extensions.json"), { managed: true, generation: path.join(studio, ".studio-release/releases/fixture"), mounted: [] });
  for (const id of enabled) put(path.join(catalog, "apps", id, "app.json"), { name: "Released " + id, category: "studio" });
  put(path.join(studio, "extensions/apps/team-notes/app.json"), { name: "Team notes", category: "studio" }); // Category is free text, not provenance.
  const read = p => { if (files.has(p)) return files.get(p); throw Object.assign(new Error("missing"), { code: "ENOENT" }); };
  const cfg = { studioDir: studio, sdkRuntime: "http://127.0.0.1:8892", appsRoot: "/fixture/providers" };
  return { studio, catalog, files, put, read, cfg, list: () => registeredApps(cfg, read) };
}

test("a managed new catalog omits released surfaces but keeps a team app even with category studio", () => {
  const f = fixture();
  assert.deepEqual(f.list().map(a => [a.id, a.name]), [["team-notes", "Team notes"]]);
  assert.deepEqual(JSON.parse(f.read(path.join(f.studio, "studio.json"))).apps, ["requests", "home", "architect", "team-notes"], "the SDK's enabled registration stays available");
});

test("physical extensions and recorded composed extensions survive a released id collision", () => {
  const f = fixture({ enabled: ["requests", "files", "team-notes"], shipped: ["requests", "files"] });
  f.put(path.join(f.studio, "extensions/apps/requests/app.json"), { name: "Owner request helper", category: "studio" });
  f.put(path.join(f.catalog, "apps/files/app.json"), { name: "Team file helper", category: "studio" });
  f.put(path.join(f.studio, ".studio-release/extensions.json"), { managed: true, generation: path.join(f.studio, ".studio-release/releases/fixture"), mounted: [{ path: "apps/files", source: "/fixture/team/files" }] });
  assert.deepEqual(f.list().map(a => a.name), ["Owner request helper", "Team file helper", "Team notes"]);
});

test("unmanaged, missing and unreadable provenance preserves an unknown catalog instead of guessing by its labels", () => {
  for (const mode of ["unmanaged", "missing-install", "bad-install", "bad-extensions"]) {
    const f = fixture();
    if (mode === "unmanaged") f.put(path.join(f.studio, ".studio-release/extensions.json"), { managed: false, mounted: [] });
    if (mode === "missing-install") f.files.delete(path.join(f.studio, ".studio-release/installed.json"));
    if (mode === "bad-install") f.files.set(path.join(f.studio, ".studio-release/installed.json"), "bad json");
    if (mode === "bad-extensions") f.files.set(path.join(f.studio, ".studio-release/extensions.json"), "bad json");
    assert.equal(f.list().length, 4, mode);
  }
});

test("a separate manual catalog remains unknown, and the configured local preview stays visible", () => {
  const f = fixture();
  f.put(path.join(f.studio, "studio.json"), { appsRoot: "/fixture/manual", apps: ["home"] });
  f.put("/fixture/manual/apps/home/app.json", { name: "My home app", category: "studio" });
  f.put(path.join(f.studio, "data/project.json"), { name: "Photo sheet", environments: { local: { surface: "photo-sheet" } } });
  assert.deepEqual(f.list().map(a => a.name), ["Photo sheet", "My home app"]);
});

test("an unreadable extension masks its shipped namesake and stays visible with an honest descriptor state", () => {
  const f = fixture({ enabled: ["home"], shipped: ["home"] });
  f.files.set(path.join(f.studio, "extensions/apps/home/app.json"), "bad json");
  assert.deepEqual(f.list(), [{ id: "home", name: "home", sub: "Its description couldn't be read", folder: "", made: true }], "the team's own copy, so made by the team");
});
