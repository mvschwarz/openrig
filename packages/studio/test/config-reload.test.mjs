// A new lead without a restart. The host re-reads ONLY lead, customer, owner and
// humanPrincipals from its config file when the file changes; everything else waits for a restart, and a bad file keeps the last good
// values. The package says so to Core with the capability "config-reload:lead".
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configReloader, RELOADABLE, createHost, loadConfig, filesBridge } from "../server/host.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cfg-reload-"));
const write = (f, o, mtime) => { fs.writeFileSync(f, typeof o === "string" ? o : JSON.stringify(o)); if (mtime) fs.utimesSync(f, mtime, mtime); };
const base = { port: 9440, daemon: "http://127.0.0.1:1", workspace: "Greystone", lead: "lead@team", customer: "maya@team", owner: { name: "Maya" }, roots: {} };

test("the package declares the capability Core checks before restarting the UI", () => {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.deepEqual(pkg.openrig?.capabilities, ["config-reload:lead", "config-reload:roots"]);
  assert.deepEqual([...RELOADABLE], ["lead", "customer", "owner", "humanPrincipals"]);
});

test("a changed lead, customer, owner or humanPrincipals applies at the next check, in the same cfg object", () => {
  const d = tmp(), f = path.join(d, "studio-ui.json"); write(f, base, 1000);
  const cfg = loadConfig(f, {}, { log: () => {} }), same = cfg;
  let t = 0; const check = configReloader(cfg, f, { now: () => t, log: () => {} });
  assert.equal(check(), false, "nothing changed yet");
  write(f, { ...base, lead: "newlead@team", customer: "june@team", owner: { name: "June" }, humanPrincipals: ["june"] }, 2000); t += 1000;
  assert.equal(check(), true);
  assert.equal(cfg, same, "updated in place: handlers holding cfg see it");
  assert.equal(cfg.lead, "newlead@team"); assert.equal(cfg.customer, "june@team"); assert.deepEqual(cfg.owner, { name: "June" }); assert.deepEqual(cfg.humanPrincipals, ["june"]);
  write(f, { ...base, lead: "newlead@team" }, 3000); t += 1000;
  assert.equal(check(), true); assert.equal(Object.hasOwn(cfg, "humanPrincipals"), false, "a removed humanPrincipals is removed");
  fs.rmSync(d, { recursive: true, force: true });
});

test("anything else in the file waits for a restart, and roots wait too when this host can't apply them", () => {
  const d = tmp(), f = path.join(d, "studio-ui.json"); write(f, base, 1000);
  const cfg = loadConfig(f, {}, { log: () => {} }); let t = 0;
  const check = configReloader(cfg, f, { now: () => t, log: () => {} });
  write(f, { ...base, port: 1234, daemon: "http://elsewhere:9", workspace: "Other", bearerEnv: "X", lead: "next@team", roots: { project: d } }, 2000); t += 1000;
  assert.equal(check(), true);
  assert.equal(cfg.lead, "next@team");
  assert.equal(cfg.port, 9440); assert.equal(cfg.daemon, "http://127.0.0.1:1"); assert.equal(cfg.workspace, "Greystone"); assert.equal(cfg.bearer, "");
  assert.deepEqual(cfg.roots, {}, "no onRoots: roots stay as they started");
  fs.rmSync(d, { recursive: true, force: true });
});

test("a half-written or malformed file keeps the last good values, says so once, and is read again when it's whole", () => {
  const d = tmp(), f = path.join(d, "studio-ui.json"); write(f, base, 1000);
  const cfg = loadConfig(f, {}, { log: () => {} }); let t = 0; const said = [];
  const check = configReloader(cfg, f, { now: () => t, log: (l) => said.push(l) });
  write(f, '{"lead": "half', 2000); t += 1000;
  assert.equal(check(), false); assert.equal(cfg.lead, "lead@team");
  t += 1000; assert.equal(check(), false); assert.equal(said.length, 1, "said once for this change");
  write(f, "[]", 2500); t += 1000; assert.equal(check(), false); assert.equal(cfg.lead, "lead@team", "not an object");
  write(f, { ...base, lead: "whole@team" }, 3000); t += 1000;
  assert.equal(check(), true); assert.equal(cfg.lead, "whole@team");
  fs.rmSync(f); t += 1000;
  assert.equal(check(), false); assert.equal(cfg.lead, "whole@team", "a missing file keeps the values");
  fs.rmSync(d, { recursive: true, force: true });
});

test("it looks at most once per second; no config file means no checks", () => {
  const d = tmp(), f = path.join(d, "studio-ui.json"); write(f, base, 1000);
  let stats = 0, t = 0;
  const check = configReloader({ ...base }, f, { now: () => t, statSync: (p) => { stats++; return fs.statSync(p); }, log: () => {} });
  stats = 0; check(); check(); check(); t += 999; check();
  assert.equal(stats, 1);
  t += 1; check(); assert.equal(stats, 2);
  assert.equal(configReloader({}, null)(), false);
  fs.rmSync(d, { recursive: true, force: true });
});

test("the host runs the check at the start of every request, and a failing check never breaks one", async () => {
  let n = 0;
  const host = await createHost({ ...base, frontDoor: "desk", roots: {} }, { reloader: () => { n++; throw new Error("boom"); }, fetchImpl: async () => new Response("{}", { status: 503 }) });
  const res = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k] = v; }, writeHead(c, h) { this.statusCode = c; Object.assign(this.headers, h ?? {}); return this; }, end() { this.ended = true; } };
  await host({ method: "GET", url: "/healthz", headers: { host: "127.0.0.1:9440" }, socket: {}, openrigLocal: true }, res);
  assert.equal(n, 1); assert.equal(res.ended, true);
});

// The human check on chat sends was chosen at startup; a box that gains humanPrincipals by reload must be checked at once.
test("humanPrincipals gained by reload makes the next shared send human-checked; dropped, it isn't (no restart)", async () => {
  const d = tmp(), apps = path.join(d, "apps", "providers", "studio-collab", "lib"); fs.mkdirSync(apps, { recursive: true });
  // Stand-ins for Apps' box-chat (captures the gate the host gives it) and workspace-human (marks every send it checks).
  fs.writeFileSync(path.join(apps, "box-chat.mjs"), "export const captured = {};\nexport function createBoxChat(o) { captured.gate = o.gate; return { handle: async () => false }; }\nexport function createSendLog() { return {}; }\n");
  fs.writeFileSync(path.join(apps, "workspace-human.mjs"), "export function workspaceHumanGate({ gate }) { return async (req) => ({ ...(await gate(req)), human: 'checked' }); }\n");
  const f = path.join(d, "studio-ui.json"); write(f, { ...base, appsRoot: path.join(d, "apps") }, 1000);
  const cfg = loadConfig(f, {}, { log: () => {} }); let t = 0;
  const reloader = configReloader(cfg, f, { now: () => t, log: () => {} });
  // The host holds this cfg object; the reloader updates it in place.
  await createHost(cfg, { reloader, fetchImpl: async () => new Response("{}", { status: 503 }) }).catch(() => null);
  const { captured } = await import(path.join(apps, "box-chat.mjs"));
  const send = { method: "POST", viewer: { email: "june@x" } };
  assert.equal((await captured.gate(send)).human, undefined, "no humanPrincipals at boot: the plain gate");
  write(f, { ...base, appsRoot: path.join(d, "apps"), humanPrincipals: { "june@x": "june@external" } }, 2000); t += 1000; assert.equal(reloader(), true);
  assert.equal((await captured.gate(send)).human, "checked", "gained by reload: the next send is human-checked");
  // A viewer with no link of their own keeps the plain gate: attribution never becomes a gate.
  assert.equal((await captured.gate({ method: "POST", viewer: { email: "someone@x" } })).human, undefined, "an unlinked viewer: the plain gate");
  write(f, { ...base, appsRoot: path.join(d, "apps") }, 3000); t += 1000; assert.equal(reloader(), true);
  assert.equal((await captured.gate(send)).human, undefined, "dropped by reload: plain again");
  fs.rmSync(d, { recursive: true, force: true });
});

// Core makes each team's launch folders Files roots and rewrites the config as teams come and go. With onRoots (the real
// host's: restart only Files' studio-host with the new list), roots apply in place, so a team's launch never restarts the page.
test("changed roots apply in place and restart only Files' host; unchanged roots, or another key's change, call nothing", () => {
  const d = tmp(), f = path.join(d, "studio-ui.json"), proj = path.join(d, "proj");
  write(f, { ...base, roots: { project: d } }, 1000);
  const cfg = loadConfig(f, { HOME: d }, { log: () => {} }), calls = [];
  let t = 0; const check = configReloader(cfg, f, { now: () => t, log: () => {}, env: { HOME: d }, onRoots: (r) => calls.push(r) });
  write(f, { ...base, roots: { project: d }, lead: "other@team" }, 2000); t += 1000;
  assert.equal(check(), true); assert.equal(calls.length, 0, "a lead change isn't a roots change");
  write(f, { ...base, roots: { project: d, shop: "~/proj" } }, 3000); t += 1000;
  assert.equal(check(), true);
  assert.deepEqual(cfg.roots, { project: d, shop: proj }, "the same resolution as at start: ~ is the home folder");
  assert.deepEqual(calls, [{ project: d, shop: proj }]);
  write(f, { ...base, roots: { project: d, shop: "~/proj" }, lead: "x@team" }, 4000); t += 1000;
  check(); assert.equal(calls.length, 1, "the same roots again: Files' host isn't restarted");
  write(f, { ...base, roots: { project: d } }, 5000); t += 1000;
  check(); assert.deepEqual(calls.at(-1), { project: d }, "a team that's gone takes its root with it");
});

test("Files' root list follows a reload: the bridge reads the roots it has now, not the ones it started with", async () => {
  const d = tmp(), proj = path.join(d, "proj"); fs.mkdirSync(proj);
  const cfg = { roots: { project: d } }, bridge = filesBridge(cfg, 1, async () => new Response("{}"));
  const roots = async () => { let body = ""; const res = { writeHead() {}, setHeader() {}, end: (b) => { body = String(b ?? ""); } }; await bridge({ method: "GET", headers: {} }, res, new URL("http://x/api/studio/files/roots")); return JSON.parse(body).roots.map((r) => r.id); };
  assert.deepEqual(await roots(), ["project"]);
  cfg.roots = { project: d, shop: proj };
  assert.deepEqual(await roots(), ["project", "shop"]);
});

test("the real host restarts only studio-host on a roots change, on the same socket or port, the old one gone first", () => {
  const HOST = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  assert.ok(HOST.includes('handler = await createHost(cfg, { files, configFile, ...(restartFiles ? { onRoots: restartFiles } : {}) });'));
  assert.ok(HOST.includes('if (!old || old.exitCode !== null || old.signalCode !== null) next(); else { old.once("exit", next); try { old.kill(); } catch { next(); } }'));
  assert.ok(HOST.includes("const reloadConfig = reloader ?? configReloader(cfg, configFile, { onRoots });"));
});

test("roots are a plain object of names to folders: anything else names none", async () => {
  const { rootsOf } = await import("../server/host.mjs");
  assert.deepEqual(rootsOf({ roots: "abc" }, { HOME: "/h" }), {});
  assert.deepEqual(rootsOf({ roots: ["/a"] }, { HOME: "/h" }), {});
  assert.deepEqual(rootsOf({ roots: { a: "/x", b: { y: 1 }, c: "", d: 7 } }, { HOME: "/h" }), { a: "/x" });
  assert.deepEqual(rootsOf({ roots: { home: "~" } }, { HOME: "/h" }), { home: "/h" });
});

test("a reload whose roots aren't a plain object keeps Files' folders and says so once; a good one after it applies", () => {
  const d = tmp(), f = path.join(d, "studio-ui.json"), logs = [];
  write(f, { ...base, roots: { project: d } }, 1000);
  const cfg = loadConfig(f, { HOME: d }, { log: () => {} }), calls = [];
  let t = 0; const check = configReloader(cfg, f, { now: () => t, log: (l) => logs.push(l), env: { HOME: d }, onRoots: (r) => calls.push(r) });
  write(f, { ...base, roots: "oops" }, 2000); t += 1000; check();
  assert.deepEqual(cfg.roots, { project: d }); assert.equal(calls.length, 0); assert.equal(logs.filter((l) => /keeping the Files folders/.test(l)).length, 1);
  write(f, { ...base, roots: { project: d, shop: d } }, 3000); t += 1000; check();
  assert.deepEqual(calls, [{ project: d, shop: d }]);
});
