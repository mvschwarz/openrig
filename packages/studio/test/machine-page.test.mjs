// A machine page: an ADDED hosted machine's own page, not a second Studio. The host checks the config at load
// and says machinePage in its info (with no lead: the lead lives at home); the shell shows only Agents and Accounts, lands on Accounts, and its
// top bar names the machine with a way back to the account's Studio.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHost, loadConfig, machinePageOf } from "../server/host.mjs";

const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Acme", lead: "lead@acme", customer: null, owner: { name: "Owner" }, writes: false, appsRoot: null, roots: {} };
async function serve(t, cfg0) {
  const cfg = { origins: [], dataDir: null, ...cfg0 };
  const h = await createHost(cfg, {}); const s = http.createServer(h); s.on("upgrade", h.upgrade);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;   // the Host guard names the port
  return (p) => fetch(`http://127.0.0.1:${s.address().port}${p}`, { redirect: "manual" });
}

test("config: machinePage is { studio: https URL } or absent; anything else refuses to start", (t) => {
  assert.equal(machinePageOf(undefined), null); assert.equal(machinePageOf(null), null);
  assert.deepEqual(machinePageOf({ studio: "https://acme.openrig.ai" }), { studio: "https://acme.openrig.ai/" });
  for (const bad of [{ studio: "http://acme.openrig.ai" }, { studio: "javascript:alert(1)" }, { studio: "https://u:p@acme.openrig.ai" }, { studio: "https://acme.openrig.ai/#x" },
    { studio: "" }, {}, { studio: "https://acme.openrig.ai", extra: 1 }, "https://acme.openrig.ai"]) assert.throws(() => machinePageOf(bad), /machinePage must be/, JSON.stringify(bad));
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "ui-mp-")); t.after(() => fs.rmSync(d, { recursive: true, force: true })); const f = path.join(d, "ui.json");
  fs.writeFileSync(f, JSON.stringify({ studioDir: d, machinePage: { studio: "https://acme.openrig.ai" } }));
  assert.deepEqual(loadConfig(f, { HOME: d }, { log: () => {} }).machinePage, { studio: "https://acme.openrig.ai/" });
  fs.writeFileSync(f, JSON.stringify({ studioDir: d, machinePage: { studio: "http://acme.openrig.ai" } }));
  assert.throws(() => loadConfig(f, { HOME: d }, { log: () => {} }), /refusing to start/);
  fs.writeFileSync(f, JSON.stringify({ studioDir: d }));
  assert.equal(loadConfig(f, { HOME: d }, { log: () => {} }).machinePage, null, "an ordinary Studio");
});

test("info: a machine page says so, with the home Studio, and names no lead; an ordinary Studio says nothing about it", async (t) => {
  const mp = await (await (await serve(t, { ...CFG, machinePage: { studio: "https://acme.openrig.ai/" } }))("/api/studio/info")).json();
  assert.deepEqual(mp.machinePage, { studio: "https://acme.openrig.ai/" }); assert.equal(mp.lead, null, "the lead lives at home");
  const plain = await (await (await serve(t, CFG))("/api/studio/info")).json();
  assert.equal("machinePage" in plain, false);
});

test("shell: on a machine page only Agents and Accounts; '/' and any other place open Accounts; the top bar names the machine and leads home", () => {
  const src = fs.readFileSync(new URL("../web/shell/app.mjs", import.meta.url), "utf8");
  // Which places show and where '/' lands are the registry's pure shownPlacesFor / landingFor (behaviour: network-profile-places.test.mjs).
  const reg = fs.readFileSync(new URL("../web/shell/registry.mjs", import.meta.url), "utf8");
  assert.match(reg, /const MACHINE_PLACES = \["accounts", "agents"\];/);
  assert.match(reg, /if \(info\?\.machinePage\) return "\/accounts";/);
  assert.match(src, /const landing = \(\) => landingFor\(S\.info\);/);
  assert.match(src, /history\.replaceState\(null, "", ok && !S\.info\.machinePage \? `\/apps\/\$\{s\}` : landing\(\)\);/, "'/' opens Accounts there (no app launch)");
  // The one Studio shell: the chooser names the machine and leads home ("Back to your Studio", first in its list); the header has
  // no mode and no Account there, and no Ask your lead anywhere.
  // The machine's name is the setup copy; a machine page still says "<name> machine".
  assert.match(src, /const hereName = \(\) => \(S\.info\.machinePage\?\.studio \? MACHINE\.name\(workspaceName\(\) \|\| "This"\)/);
  // A workspace named by its folder reads by the folder's name in words, never the server path.
  assert.match(src, /const workspaceName = \(\) => \{ const w = String\(S\.info\.workspace \|\| ""\); if \(!w\.startsWith\("\/"\)\) return w;/);
  const places = src.slice(src.indexOf("function placesNodes("), src.indexOf("\n}\n", src.indexOf("function placesNodes(")));
  assert.match(places, /href="\$\{esc\(S\.info\.machinePage\.studio\)\}"/); assert.match(places, /MACHINE\.back/);
  const head = src.slice(src.indexOf("function headerNodes("), src.indexOf("\n}\n", src.indexOf("function headerNodes(")));
  assert.doesNotMatch(src, /askButton|slot="ask"/, "no Ask your lead anywhere"); assert.match(head, /mode: !mp/); assert.match(head, /account: ""/);
});

// An added hosted machine is named "Hosted machine 2" (the order job writes it as the workspace name),
// and its page's heading is exactly that name; any other workspace name still reads "<name> machine".
import { machineName } from "../web/shell/machine-name.mjs";
test("the machine page's heading: a name with the word 'machine' in it is shown as it is; any other gets ' machine'", () => {
  assert.equal(machineName("Hosted machine 2"), "Hosted machine 2");
  assert.equal(machineName("Hosted Machine"), "Hosted Machine");
  assert.equal(machineName("Hosted machine 12"), "Hosted machine 12");
  assert.equal(machineName("Northwind"), "Northwind machine");
  assert.equal(machineName("Machinery"), "Machinery machine", "only the whole word counts");
  assert.equal(machineName("  Build  box "), "Build box machine");
  assert.equal(machineName(""), "This machine", "no name: as before");
});
