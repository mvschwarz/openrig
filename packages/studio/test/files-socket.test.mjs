// Files (Apps' studio-host) is never on a network port: a unix socket in a private (0700) folder, reached only through Studio's own
// handler, behind its checks. A loopback port of its own would be a path straight to the person's files that a Tailscale
// Funnel (a TCP forward, or any HTTP one: studio-host never reads the Funnel marker) could reach past every check Studio makes.
// The launch test runs the real server/host.mjs, as Core starts it, with a stand-in studio-host that records how it was started.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { filesTarget, studioHostTakesSocket } from "../server/host.mjs";

const HOST = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "server", "host.mjs");

test("Files' place: a socket beside the local socket when there is one (or a refusal), else a private socket in the home; never a port", () => {
  assert.deepEqual(filesTarget({ frontDoor: "desk", localSocket: "/home/w/.studio-ui/local.sock", port: 9440 }), { socket: "/home/w/.studio-ui/files.sock" });
  assert.deepEqual(filesTarget({ frontDoor: "desk", localSocket: null, port: 9440 }, { home: "/Users/p" }), { socket: "/Users/p/.openrig-studio/files-9440.sock" });
  for (const cfg of [{ frontDoor: "desk", port: 9440 }, { port: 9440 }, { frontDoor: "desk", localSocket: "/h/.s/l.sock", port: 9440 }])
    assert.equal(filesTarget(cfg, { home: "/Users/p" }).port, undefined, JSON.stringify(cfg));
});

test("only a studio-host that takes --socket is started (Apps 0.2.100 and later); an older one would open its own port", () => {
  assert.equal(studioHostTakesSocket("/apps", { read: () => 'const SOCKET = arg("--socket", "");' }), true);
  assert.equal(studioHostTakesSocket("/apps", { read: () => 'const PORT = Number(arg("--port", 8797));' }), false);
  assert.equal(studioHostTakesSocket("/apps", { read: () => { throw new Error("ENOENT"); } }), false);
});

async function free() { const s = net.createServer(); await new Promise((r) => s.listen(0, "127.0.0.1", r)); const p = s.address().port; await new Promise((r) => s.close(r)); return p; }
const listening = (port) => new Promise((resolve) => { const c = net.connect(port, "127.0.0.1"); c.on("connect", () => { c.destroy(); resolve(true); }); c.on("error", () => resolve(false)); });
/** A stand-in studio-host: records its argv, then answers on the socket (or, the old kind, on its port). */
function fakeApps(dir, { socketAware }) {
  const f = path.join(dir, "providers", "studio-host", "host-server.mjs"); fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, `import http from "node:http"; import fs from "node:fs";
const a = process.argv.slice(2), arg = (k, d) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : d; };
${socketAware ? 'const SOCKET = arg("--socket", "");' : 'const SOCKET = "";'}
fs.writeFileSync(process.env.FAKE_ARGV, JSON.stringify(a));
const s = http.createServer((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, dirs: [], files: [{ name: "a.txt", size: 5 }] })); });
if (SOCKET) s.listen(SOCKET); else s.listen(Number(arg("--port", 8797)), "127.0.0.1");
`);
}
async function launch(t, { socketAware }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "fs-")), home = path.join(base, "h"), apps = path.join(base, "apps"), work = path.join(base, "work");
  fs.mkdirSync(home, { mode: 0o700 }); fs.mkdirSync(work); fakeApps(apps, { socketAware });
  const port = await free(), argvFile = path.join(base, "argv.json"), cfgFile = path.join(base, "studio-ui.json");
  fs.writeFileSync(cfgFile, JSON.stringify({ port, frontDoor: "desk", daemon: "http://127.0.0.1:1", workspace: "QA", owner: { name: "QA" }, appsRoot: apps, roots: { work } }));
  const child = spawn(process.execPath, [HOST, "--config", cfgFile], { env: { ...process.env, HOME: home, FAKE_ARGV: argvFile }, stdio: ["ignore", "ignore", "pipe"] });
  let err = ""; child.stderr.on("data", (d) => { err += d; });
  t.after(() => { try { child.kill(); } catch { /* gone */ } fs.rmSync(base, { recursive: true, force: true }); });
  for (let i = 0; i < 100 && !(await listening(port)); i++) await new Promise((r) => setTimeout(r, 100));
  for (let i = 0; i < 30 && socketAware && !fs.existsSync(argvFile); i++) await new Promise((r) => setTimeout(r, 100));
  return { port, home, argvFile, stderr: () => err };
}

test("the local Studio as Core starts it: studio-host on a private socket, nothing on port+1, Files answering through Studio", async (t) => {
  const s = await launch(t, { socketAware: true });
  const argv = JSON.parse(fs.readFileSync(s.argvFile, "utf8")), sock = path.join(s.home, ".openrig-studio", `files-${s.port}.sock`);
  assert.equal(argv[argv.indexOf("--socket") + 1], sock); assert.ok(!argv.includes("--port"), "never a port");
  assert.equal(fs.statSync(path.dirname(sock)).mode & 0o777, 0o700, "a private folder");
  for (let i = 0; i < 30 && !fs.existsSync(sock); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(fs.lstatSync(sock).isSocket());
  assert.equal(await listening(s.port + 1), false, "nothing listens on port+1");
  const r = await fetch(`http://127.0.0.1:${s.port}/api/studio/files/tree?root=work&path=`);
  assert.equal(r.status, 200, s.stderr()); assert.deepEqual((await r.json()).entries, [{ name: "a.txt", dir: false, size: 5 }], "Files answers through Studio's handler");
});

test("an older studio-host (no --socket): Files stays off and Studio says so; nothing is opened on a port", async (t) => {
  const s = await launch(t, { socketAware: false });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(fs.existsSync(s.argvFile), false, "studio-host wasn't started");
  // Not started at all, so nothing of its own can listen (its default port isn't checked here: on a shared machine another process may hold it).
  assert.equal(await listening(s.port + 1), false);
  assert.match(s.stderr(), /can't listen on a private socket .* so Files is off/);
  const r = await fetch(`http://127.0.0.1:${s.port}/api/studio/files/roots`);
  assert.equal(r.status, 200); assert.equal((await r.json()).none, true, "the Files place says no folder is shared here");
});
