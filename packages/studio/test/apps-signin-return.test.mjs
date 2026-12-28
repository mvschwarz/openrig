// The project app's sign-in round trip (a hosted app's first framed load was blocked by the Access
// redirect). The SDK project-app server's /_openrig/auth-return completes Access at top level on the app's own host and 303s back to
// <studio origin>/?s=<app>. The host gives the project app's id for that trip (its local surface), Apps links to the round trip, and the
// shell sends /?s=<app> to Apps with that app open.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHost } from "../server/host.mjs";
import { authReturnHref, appFor, shownAddress, keyOf } from "../web/places/apps/index.mjs";
import { registeredApps } from "../server/host.mjs";

const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Harbor", lead: null, customer: null, owner: { name: "Owner" }, writes: false, appsRoot: null, roots: {} };
async function serve(t, cfg0) {
  const cfg = { origins: [], dataDir: null, ...cfg0 };
  const h = await createHost(cfg, {}); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  const base = `http://127.0.0.1:${s.address().port}`; cfg.port = s.address().port;
  return (p) => fetch(base + p, { redirect: "manual" });
}
function studioWith(t, local) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-signin-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "data")); fs.writeFileSync(path.join(dir, "studio.json"), JSON.stringify({ apps: [] }));
  fs.writeFileSync(path.join(dir, "data", "project.json"), JSON.stringify({ name: "Signoff", environments: { local } }));
  return dir;
}

test("authReturnHref: the app's own origin, /_openrig/auth-return, and the Studio's /?s=<app> exactly as the SDK server expects", () => {
  const signoff = { id: "local-preview", own: true, url: "https://harbor-app.openrig.ai/", surface: "signoff" };
  assert.equal(authReturnHref(signoff, "https://harbor.openrig.ai"),
    "https://harbor-app.openrig.ai/_openrig/auth-return?studio=https%3A%2F%2Fharbor.openrig.ai%2F%3Fs%3Dsignoff", "the round-trip address the SDK server expects");
  assert.equal(authReturnHref({ ...signoff, url: "https://harbor-app.openrig.ai/deep/page?x=1" }, "https://harbor.openrig.ai"),
    "https://harbor-app.openrig.ai/_openrig/auth-return?studio=https%3A%2F%2Fharbor.openrig.ai%2F%3Fs%3Dsignoff", "only the app's origin, never its path");
  for (const [why, app, origin] of [
    ["not the project app", { ...signoff, own: undefined }, "https://harbor.openrig.ai"],
    ["no app id", { ...signoff, surface: undefined }, "https://harbor.openrig.ai"],
    ["a malformed app id", { ...signoff, surface: "../x" }, "https://harbor.openrig.ai"],
    ["plain http app", { ...signoff, url: "http://harbor-app.openrig.ai/" }, "https://harbor.openrig.ai"],
    ["no url", { ...signoff, url: null }, "https://harbor.openrig.ai"],
    ["an odd Studio origin", signoff, "null"],
    ["same origin as the Studio (Northwind's preview proxy)", { ...signoff, url: "https://cloud-ws01-ui.example.test/northwind-preview-assets/local-zine", surface: "northwind-preview" }, "https://cloud-ws01-ui.example.test"],
  ]) assert.equal(authReturnHref(app, origin), null, why);
});

test("appFor: /?s=<key> names an app by id first, else the project app by its round-trip id; anything else is not found", () => {
  const list = [{ id: "local-preview", own: true, surface: "signoff" }, { id: "files" }, { id: "gallery", surface: "files" }];
  assert.equal(appFor(list, "signoff").id, "local-preview");
  assert.equal(appFor(list, "files").id, "files", "an id wins");
  assert.equal(appFor(list, "local-preview").id, "local-preview");
  assert.equal(appFor(list, "gallery").id, "gallery");
  assert.equal(appFor(list, "nope"), null);
  assert.equal(appFor([{ id: "x", surface: "signoff" }], "signoff"), null, "only the project app is found by its round-trip id");
  const clash = [{ id: "signoff", name: "Other app" }, { id: "local-preview", own: true, surface: "signoff" }];
  assert.equal(appFor(clash, "signoff").id, "signoff", "ordinary navigation: the id wins");
  assert.equal(appFor(clash, "signoff", { returning: true }).id, "local-preview", "back from the round trip: the project app the SDK server returned to");
  assert.equal(appFor([{ id: "files" }], "files", { returning: true }).id, "files", "returning with no project app of that id: the id");
});

test("served: /api/studio/apps carries the project app's round-trip id only for the directly framed project app", async (t) => {
  const harbor = await serve(t, { ...CFG, studioDir: studioWith(t, { url: "https://harbor-app.openrig.ai/", surface: "signoff" }) });
  const a = (await (await harbor("/api/studio/apps")).json()).apps[0];
  assert.deepEqual([a.id, a.own, a.frame, a.surface], ["local-preview", true, "https://harbor-app.openrig.ai/", "signoff"]);
  const noSurface = await serve(t, { ...CFG, studioDir: studioWith(t, { url: "https://harbor-app.openrig.ai/" }) });
  assert.equal("surface" in (await (await noSurface("/api/studio/apps")).json()).apps[0], false, "no app id: no round trip, the old guidance");
  const viaSdk = await serve(t, { ...CFG, sdkRuntime: "http://127.0.0.1:9", studioDir: studioWith(t, { surface: "northwind-local" }) });
  const l = (await (await viaSdk("/api/studio/apps")).json()).apps[0];
  assert.equal(l.frame, "/surfaces/northwind-local.html"); assert.equal("surface" in l, false, "a same-origin surface needs no round trip");
  const other = await serve(t, { ...CFG, apps: [{ id: "team-tool", name: "Tool", url: "https://t.example/", frame: "https://t.example/", own: true, surface: "tool" }] });
  assert.equal("surface" in (await (await other("/api/studio/apps")).json()).apps[0], false, "never for anything but the project app");
});

// The Apps place draws through the template layer, so this check runs in a browser: test/browser/apps.html (harness.run()).

test("the shell sends /?s=<app> to Apps with that app open, and a bare / (or a malformed s) to Home", () => {
  const src = fs.readFileSync(new URL("../web/shell/app.mjs", import.meta.url), "utf8");
  assert.ok(src.includes('if (location.pathname === "/") {'), "the boot block is there");
  const start = src.indexOf('if (location.pathname === "/") {'), block = src.slice(start, src.indexOf("\n}\n", start) + 2);
  const run = (search, info = {}) => { let to = null; const kept = {}; new Function("location", "history", "URLSearchParams", "sessionStorage", "S", "landing", block)({ pathname: "/", search }, { replaceState: (_a, _b, u) => { to = u; } }, URLSearchParams, { setItem: (k, v) => { kept[k] = v; } },
    { info }, () => (info.machinePage ? "/accounts" : "/home")); return [to, kept["studio:apps:return"]]; };
  assert.deepEqual(run("?s=signoff"), ["/apps/signoff", JSON.stringify("signoff")], "the return is marked for Apps (read once there)");
  for (const [q, to] of [["", "/home"], ["?s=../evil", "/home"], ["?s=%2Fhome", "/home"], ["?x=1", "/home"]]) assert.deepEqual(run(q), [to, undefined], q);
  // A machine page: '/' opens Accounts, and there's no Apps to open an app in.
  assert.equal(run("", { machinePage: { studio: "https://x.example/" } })[0], "/accounts");
  assert.equal(run("?s=signoff", { machinePage: { studio: "https://x.example/" } })[0], "/accounts");
});

test("the project app's subtitle: 'Your product' at its own address, shown without https://; 'Local preview' only same-origin", () => {
  const files = { "/s/studio.json": JSON.stringify({ apps: [] }) };
  const read = (f) => { if (!(f in files)) throw new Error("no"); return files[f]; };
  const at = (local, origins = []) => { files["/s/data/project.json"] = JSON.stringify({ name: "Signoff", environments: { local } }); return registeredApps({ studioDir: "/s", sdkRuntime: "http://127.0.0.1:9", origins }, read)[0]; };
  assert.equal(at({ url: "https://harbor-app.openrig.ai", surface: "signoff" }, ["https://harbor.openrig.ai"]).sub, "Your product", "Harbor's Signoff: its own hosted address");
  assert.equal(at({ url: "https://cloud-ws01-ui.example.test/northwind-preview-assets/local-zine", surface: "northwind-preview" }, ["https://cloud-ws01-ui.example.test"]).sub, "Local preview", "Northwind: the Studio's own origin");
  assert.equal(at({ surface: "northwind-local" }).sub, "Local preview", "the SDK surface");
  assert.equal(shownAddress("https://harbor-app.openrig.ai/"), "harbor-app.openrig.ai");
  assert.equal(shownAddress("https://cloud-ws01-ui.example.test/northwind-preview-assets/local-zine"), "cloud-ws01-ui.example.test/northwind-preview-assets/local-zine");
  assert.equal(shownAddress("HTTP://x.example"), "x.example");
});

test("keyOf: the project app is addressed by its own id, unless a catalog app already has that id", () => {
  const own = { id: "local-preview", own: true, surface: "signoff" };
  assert.equal(keyOf(own, [own, { id: "files" }]), "signoff");
  assert.equal(keyOf(own, [own, { id: "signoff" }]), "local-preview", "a clash keeps both reachable");
  assert.equal(keyOf({ id: "local-preview", own: true }, []), "local-preview", "no round-trip id: its id");
  assert.equal(keyOf({ id: "files", surface: "x" }, []), "files", "only the project app is renamed");
});
