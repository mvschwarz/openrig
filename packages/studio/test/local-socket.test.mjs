// Behind a door, Studio's local socket (0600, in a 0700 folder) and its agent port beside it: processes on this machine reach the socket
// without a sign-in, so its requests skip the door, and an agent's single-use links are made there. Without a door both are refused, and
// nothing changes. The digests scripts reach a Studio behind a door over its socket, never its door's TCP port. Invented data only.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHost, loadConfig, LOCAL_SOCKET_REFUSED } from "../server/host.mjs";
import { studioGet, studioPost, studioRouteOf } from "../../daemon/assets/plugins/openrig-core/skills/digests/scripts/press-pieces.mjs";

const HOST = fileURLToPath(new URL("../server/host.mjs", import.meta.url));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "studio-sock-"));
const quiet = { log: () => {} };
const DOOR = `
  export default async function install() {
    return { describe: "a test sign-in", admission: {
      http(req, res, next) { if (/(?:^|;\\s*)s=ada(?:;|$)/.test(String(req.headers.cookie ?? ""))) return next({ person: "ada" }); res.writeHead(302, { location: "/sign-in" }); res.end(); },
      upgrade(req, socket) { socket.end("HTTP/1.1 401 Unauthorized\\r\\ncontent-length: 0\\r\\n\\r\\n"); } } };
  }`;
const doorFile = (dir = tmp()) => { const f = path.join(dir, "door.mjs"); fs.writeFileSync(f, DOOR); fs.chmodSync(f, 0o644); return f; };
const configAt = (d, c) => { const f = path.join(d, "studio-ui.json"); fs.writeFileSync(f, JSON.stringify({ port: 0, daemon: "http://127.0.0.1:9", ...c })); return f; };

test("loadConfig reads a local socket and an agent port behind a door; without a door a local socket refuses to start", () => {
  const d = tmp(), door = doorFile(d);
  const c = loadConfig(configAt(d, { door, localSocket: "~/.studio-ui/local.sock", agentPort: 24450 }), { HOME: d }, quiet);
  assert.equal(c.localSocket, path.join(d, ".studio-ui", "local.sock"), "~ is the home folder");
  assert.equal(c.agentPort, 24450);
  assert.equal(loadConfig(configAt(d, { door, localSocket: "/srv/s/local.sock" }), { HOME: d }, quiet).localSocket, "/srv/s/local.sock");
  assert.equal(loadConfig(configAt(d, { door }), { HOME: d }, quiet).localSocket, null, "none named: none");
  assert.throws(() => loadConfig(configAt(d, { door, localSocket: "relative/local.sock" }), { HOME: d }, quiet), /localSocket must be an absolute path/);
  for (const c2 of [{ localSocket: "~/.studio-ui/local.sock" }, { localSocket: "/srv/s/local.sock", agentPort: 24450 }])
    assert.throws(() => loadConfig(configAt(d, c2), { HOME: d }, quiet), (e) => e.message === LOCAL_SOCKET_REFUSED, JSON.stringify(c2));
  // Without a door and without a socket, nothing changes: no socket, and the agent port is read as before (createHost then refuses it).
  assert.equal(loadConfig(configAt(d, {}), { HOME: d }, quiet).localSocket, null);
});

test("createHost: a local socket only with a door; the agent port only beside a local socket, and never the ingress port", async () => {
  const d = tmp(), door = doorFile(d), sock = path.join(d, "s", "local.sock");
  const base = { port: 24440, origins: [], daemon: "http://127.0.0.1:9" };
  const h = await createHost({ ...base, door, localSocket: sock, agentPort: 24450 });
  assert.equal(typeof h, "function"); h.close();
  await assert.rejects(createHost({ ...base, localSocket: sock }), (e) => e.message === LOCAL_SOCKET_REFUSED);
  await assert.rejects(createHost({ ...base, localSocket: sock, agentPort: 24450 }), (e) => e.message === LOCAL_SOCKET_REFUSED);
  await assert.rejects(createHost({ ...base, door, agentPort: 24450 }), /an agent port is configured without a local socket/);
  await assert.rejects(createHost({ ...base, agentPort: 24450 }), /an agent port is configured without a local socket/);
  await assert.rejects(createHost({ ...base, door, localSocket: sock, agentPort: 24440 }), /the agent port can't be the ingress port/);
});

test("the digests scripts' way to Studio: a socket the config names, alone once it's there; else the port, then the default sockets", () => {
  const there = (...paths) => (p) => paths.includes(p);
  const home = "/home/owner", fallback = "/home/owner/.studio-ui/local.sock";
  assert.deepEqual(studioRouteOf("/home/owner/s/l.sock", { exists: there("/home/owner/s/l.sock"), home }), { socket: "/home/owner/s/l.sock", port: false });
  assert.deepEqual(studioRouteOf("/home/owner/s/l.sock", { exists: there(fallback), home }), { socket: null, port: true }, "named but not there: the port, never the default socket");
  assert.deepEqual(studioRouteOf(undefined, { exists: there(fallback), home }), { socket: null, port: true, fallbacks: [fallback] }, "none named: the port, the default socket only after it");
  const runSock = "/home/owner/.openrig/studio/run/local.sock";
  assert.deepEqual(studioRouteOf(undefined, { exists: there(runSock, fallback), home }), { socket: null, port: true, fallbacks: [fallback, runSock] }, "both default sockets, in their order");
  assert.deepEqual(studioRouteOf("/home/owner/s/l.sock", { exists: there(fallback, runSock), home }), { socket: null, port: true }, "named but not there: neither default socket");
  assert.deepEqual(studioRouteOf(undefined, { exists: there(), home }), { socket: null, port: true });
});

test("a named socket that answers is the answer: its error isn't retried on the port", async (t) => {
  const d = tmp(), sock = path.join(d, "l.sock");
  let tcpHits = 0;
  const tcp = http.createServer((_req, res) => { tcpHits++; res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
  await new Promise((r) => tcp.listen(0, "127.0.0.1", r)); t.after(() => tcp.close());
  const seen = [];
  const local = http.createServer((req, res) => { seen.push({ method: req.method, host: req.headers.host }); res.writeHead(500, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: false, why: "broken" })); });
  await new Promise((r) => local.listen(sock, r)); t.after(() => local.close());
  const port = tcp.address().port;
  await assert.rejects(studioGet("/api/places/needs/items?layer=current", { port, socket: sock }), /Studio answered 500/);
  assert.deepEqual(await studioPost("/api/places/needs/workstreams", { id: "x" }, { port, socket: sock }), { status: 500, body: { ok: false, why: "broken" } });
  assert.equal(tcpHits, 0, "the port was never asked");
  assert.deepEqual(seen, [{ method: "GET", host: `127.0.0.1:${port}` }, { method: "POST", host: `127.0.0.1:${port}` }], "the port as Host, as the UI's own page sends it");
});

// ---- the real host, as Core starts it behind a door ----------------------------------------------------------------------------
async function freePort() { const s = net.createServer(); await new Promise((r) => s.listen(0, "127.0.0.1", r)); const p = s.address().port; await new Promise((r) => s.close(r)); return p; }
const listening = (port) => new Promise((resolve) => { const c = net.connect(port, "127.0.0.1"); c.on("connect", () => { c.destroy(); resolve(true); }); c.on("error", () => resolve(false)); });
/** A GET on a unix socket, with the Host and headers given; resolves { status, headers, body }. */
const socketGet = (socketPath, p, headers) => new Promise((resolve, reject) => {
  const r = http.get({ socketPath, path: p, headers }, (res) => { let b = ""; res.setEncoding("utf8"); res.on("data", (c) => { b += c; }); res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: b })); });
  r.on("error", reject);
});
/** Core, invented: one rig with one live agent. */
async function fakeDaemon(t) {
  const s = http.createServer((req, res) => {
    const p = String(req.url).split("?")[0], ok = (b) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(b)); };
    if (p === "/api/ps") return ok([{ rigId: "rig-1", name: "team" }]);
    if (p === "/api/rigs/rig-1/nodes") return ok([{ rigName: "team", logicalId: "build.qa", canonicalSessionName: "dev-qa@team", nodeKind: "agent", sessionStatus: "running" }]);
    res.writeHead(404, { "content-type": "application/json" }); res.end("{}");
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => { s.closeAllConnections?.(); s.close(); });
  return `http://127.0.0.1:${s.address().port}`;
}

test("the real host behind a door: the socket (0600 in a 0700 folder) skips the door, agents reach their routes there, and the agent port listens on loopback", async (t) => {
  const base = tmp(), home = path.join(base, "h");
  fs.mkdirSync(home, { mode: 0o700 });
  // The fake daemon first, then two ports that differ: a port freed before another listen(0), or a second freePort(), could be the same
  // one, and the host then refuses to start (the agent port can't be the ingress port) or can't bind.
  const daemon = await fakeDaemon(t), port = await freePort();
  let agentPort = port; while (agentPort === port) agentPort = await freePort();
  const cfgFile = configAt(base, { port, daemon, workspace: "QA", owner: { name: "Owner" }, door: doorFile(base), localSocket: "~/.studio-ui/local.sock", agentPort });
  const child = spawn(process.execPath, [HOST, "--config", cfgFile], { env: { PATH: process.env.PATH, HOME: home }, stdio: ["ignore", "ignore", "pipe"] });
  let err = ""; child.stderr.on("data", (d) => { err += d; });
  t.after(() => { try { child.kill(); } catch { /* gone */ } });
  const sock = path.join(home, ".studio-ui", "local.sock");
  for (let i = 0; i < 100 && !((await listening(port)) && fs.existsSync(sock) && (await listening(agentPort))); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(fs.lstatSync(sock).isSocket(), err);
  assert.equal(fs.statSync(path.dirname(sock)).mode & 0o777, 0o700, "a private folder");
  for (let i = 0; i < 20 && (fs.statSync(sock).mode & 0o777) !== 0o600; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(fs.statSync(sock).mode & 0o777, 0o600);
  const host = { host: `127.0.0.1:${port}` };

  // The TCP port: the door decides (no sign-in, its redirect); signed in, served.
  const tcp = await fetch(`http://127.0.0.1:${port}/api/studio/info`, { redirect: "manual" });
  assert.equal(tcp.status, 302); await tcp.body?.cancel();
  // The socket: no sign-in, and the door isn't asked.
  const info = await socketGet(sock, "/api/studio/info", host);
  assert.equal(info.status, 200, info.body);
  assert.equal(JSON.parse(info.body).door, true);
  // The digests scripts read it the same way: over the socket the config names, never the door's port.
  assert.equal((await studioGet("/api/studio/info", { port, socket: sock })).door, true);
  // A seat named on this socket is refused, live or not: agents have one way in, the daemon's (rig studio …, agent-apps.test.mjs).
  for (const seat of ["dev-qa@team", "nobody@team"]) {
    const agent = await socketGet(sock, "/api/studio/agent", { ...host, "x-openrig-session": seat });
    assert.equal(agent.status, 403, agent.body);
    assert.match(JSON.parse(agent.body).why, /rig studio open/);
  }
  // The agent port: 127.0.0.1 only, its own Host, and nothing without a link's session.
  const wrongHost = await new Promise((resolve, reject) => { const r = http.get({ host: "127.0.0.1", port: agentPort, path: "/", headers: { host: `localhost:${agentPort}` } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); }); r.on("error", reject); });
  assert.equal(wrongHost, 403);
  const noLink = await fetch(`http://127.0.0.1:${agentPort}/vendor/x.js`);
  assert.equal(noLink.status, 403); await noLink.body?.cancel();
});

test("the real host without a door: a local socket stops it with one plain line, and nothing listens", async (t) => {
  const base = tmp(), home = path.join(base, "h");
  fs.mkdirSync(home, { mode: 0o700 });
  const port = await freePort();
  const cfgFile = configAt(base, { port, localSocket: "~/.studio-ui/local.sock" });
  const child = spawn(process.execPath, [HOST, "--config", cfgFile], { env: { PATH: process.env.PATH, HOME: home }, stdio: ["ignore", "pipe", "pipe"] });
  let err = "", out = ""; child.stderr.on("data", (d) => { err += d; }); child.stdout.on("data", (d) => { out += d; });
  t.after(() => { try { child.kill(); } catch { /* gone */ } });
  const code = await new Promise((r) => child.on("exit", r));
  assert.equal(code, 1);
  assert.deepEqual(err.trim().split("\n"), [`studio-ui: ${LOCAL_SOCKET_REFUSED}`]);
  assert.doesNotMatch(out, /studio-ui: http:/, "it never listened");
  assert.equal(fs.existsSync(path.join(home, ".studio-ui")), false, "no socket folder was made");
});

test("the real host behind a door: a local socket outside the home folder stops it with one plain line, and nothing listens", async (t) => {
  const base = tmp(), home = path.join(base, "h");
  fs.mkdirSync(home, { mode: 0o700 });
  const port = await freePort();
  const cfgFile = configAt(base, { port, door: doorFile(base), localSocket: path.join(base, "elsewhere", "local.sock") });
  const child = spawn(process.execPath, [HOST, "--config", cfgFile], { env: { PATH: process.env.PATH, HOME: home }, stdio: ["ignore", "pipe", "pipe"] });
  let err = "", out = ""; child.stderr.on("data", (d) => { err += d; }); child.stdout.on("data", (d) => { out += d; });
  t.after(() => { try { child.kill(); } catch { /* gone */ } });
  assert.equal(await new Promise((r) => child.on("exit", r)), 1);
  assert.deepEqual(err.trim().split("\n"), [`studio-ui: the local socket must be inside the Studio user's home (${path.resolve(home)})`]);
  assert.doesNotMatch(out, /studio-ui: http:/, "it never listened");
});
