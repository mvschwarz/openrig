// Agents on this machine open the Studio's apps behind a door. The apps runtime gets Core's agent hooks (server/agent-hooks.mjs): the
// door's own admission for people, plus an owner-only socket on which the UI host sends an agent's app requests with the seat it
// checked, which reach the apps as that agent (x-openrig-identity: {"agent":"<seat>"}). People's requests go exactly as before.
// Invented data only.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import install, { agentHeaders, seatOf, DOOR_ENV, SOCKET_ENV, IDENTITY_ENV } from "../server/agent-hooks.mjs";
import { createHost, agentAppsSocketOf, AGENT_NO_APPS } from "../server/host.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "studio-agent-"));
/** A home folder of its own (0700), and the local socket's folder in it, as the UI host makes it. */
const homeWithFolder = () => {
  const home = path.join(tmp(), "h"); fs.mkdirSync(home, { mode: 0o700 });
  const dir = path.join(home, ".studio-ui"); fs.mkdirSync(dir, { mode: 0o700 });
  return { home, dir };
};
// A door: a person with the cookie s=ada is admitted as ada; anyone else is sent to sign in. It records what it was given.
const DOOR = `
  export const seen = { installs: 0, closed: 0, ctxRoute: null };
  export default async function install(ctx) {
    seen.installs++; seen.ctxRoute = typeof ctx.route;
    return { describe: "a test sign-in", marker: "kept",
      admission: {
        http(req, res, next) { if (/(?:^|;\\s*)s=ada(?:;|$)/.test(String(req.headers.cookie ?? ""))) return next({ person: "ada", email: "ada@example.test" }); res.writeHead(302, { location: "/sign-in" }); res.end(); },
        upgrade(req, socket) { socket.end("HTTP/1.1 401 Unauthorized\\r\\ncontent-length: 0\\r\\n\\r\\n"); } },
      label: "Ada's box",
      place() { return { label: this.label }; },
      transformShell(html) { return html + "<!-- door -->"; },
      child: { headers: () => ({ "x-test-child": "k" }) },
      close() { seen.closed++; } };
  }`;
const doorFile = (dir = tmp(), text = DOOR) => { const f = path.join(dir, "door.mjs"); fs.writeFileSync(f, text); fs.chmodSync(f, 0o644); return f; };
const socketRequest = (socketPath, p, { method = "GET", headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const r = http.request({ socketPath, path: p, method, headers }, (res) => { let b = ""; res.setEncoding("utf8"); res.on("data", (c) => { b += c; }); res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: b })); });
  r.on("error", reject); if (body) r.write(body); r.end();
});
const upgradeOn = (socketPath) => new Promise((resolve) => {
  const c = net.connect(socketPath, () => c.write("GET /x HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nx-openrig-session: dev-qa@team\r\n\r\n"));
  let b = ""; c.on("data", (d) => { b += d; }); c.on("end", () => resolve(b.split("\r\n")[0])); c.on("error", () => resolve("error"));
});

/** The hooks installed as the SDK would: ctx with env, route and log. route records each call and answers with what it saw. */
async function installed(t, { env = {}, door = doorFile() } = {}) {
  const { home, dir } = homeWithFolder(), sock = path.join(dir, "apps-agent.sock"), routed = [], logs = [];
  const route = (req, res, url, principal) => {
    routed.push({ url: url.pathname + url.search, principal, headers: { ...req.headers } });
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true }));
  };
  const hooks = await install({ env: { [DOOR_ENV]: door, [SOCKET_ENV]: sock, HOME: home, ...env }, config: {}, route, upgradeRoute: () => {}, log: (l) => logs.push(l) });
  t.after(() => { try { hooks?.close?.(); } catch { /* closed */ } });
  return { hooks, sock, dir, home, routed, logs, door };
}

test("agent hooks: people get the door's own admission, and the rest of what the door returns, unchanged", async (t) => {
  const w = await installed(t);
  const mod = await import(w.door);
  assert.equal(mod.seen.installs, 1); assert.equal(mod.seen.ctxRoute, "function", "the door is installed with the SDK's ctx");
  assert.equal(w.hooks.describe, "a test sign-in");
  // Admission: the door's object itself.
  let admitted = null;
  w.hooks.admission.http({ headers: { cookie: "s=ada" } }, {}, (p) => { admitted = p; });
  assert.deepEqual(admitted, { person: "ada", email: "ada@example.test" });
  const res = { writeHead(s, h) { this.s = s; this.h = h; }, end() { this.ended = true; } };
  w.hooks.admission.http({ headers: {} }, res, () => assert.fail("no one is admitted without the cookie"));
  assert.equal(res.s, 302);
  // The door's methods keep their own object as `this`; the child seam is the door's.
  assert.deepEqual(w.hooks.place({}), { label: "Ada's box" });
  assert.equal(w.hooks.transformShell("<p>"), "<p><!-- door -->");
  assert.deepEqual(w.hooks.child.headers(), { "x-test-child": "k" });
  // close closes the agent socket and calls the door's close.
  w.hooks.close();
  assert.equal(mod.seen.closed, 1);
  await new Promise((r) => setTimeout(r, 20));
  await assert.rejects(socketRequest(w.sock, "/x", { headers: { "x-openrig-session": "dev-qa@team" } }), /ENOENT|ECONNREFUSED/);
});

test("agent hooks: the socket is 0600 in a 0700 folder; a checked seat is routed as that agent with the identity header, forged identity dropped", async (t) => {
  const w = await installed(t);
  assert.ok(fs.lstatSync(w.sock).isSocket());
  assert.equal(fs.statSync(w.sock).mode & 0o777, 0o600);
  assert.equal(fs.statSync(w.dir).mode & 0o777, 0o700);
  assert.ok(w.logs.some((l) => l.includes(w.sock)), w.logs.join("\n"));
  const r = await socketRequest(w.sock, "/api/files/read?path=a.md", { headers: {
    host: "127.0.0.1:24450", accept: "application/json", origin: "http://127.0.0.1:24450", "x-openrig-conversation": "conv-1",
    "x-openrig-session": "dev-qa@team", "x-openrig-identity": "owner", "x-openrig-by": '{"person":"ada"}', cookie: "s=ada",
    authorization: "Bearer forged", "x-openrig-signin": "forged-pass", "x-forwarded-for": "203.0.113.9", "x-test-other": "x" } });
  assert.equal(r.status, 200, r.body);
  assert.equal(w.routed.length, 1);
  const seen = w.routed[0];
  assert.equal(seen.url, "/api/files/read?path=a.md");
  assert.deepEqual(seen.principal, { access: "agent", agent: "dev-qa@team" });
  assert.equal(seen.headers["x-openrig-identity"], '{"agent":"dev-qa@team"}', "the agent, by its seat, with the kind marker");
  for (const k of ["x-openrig-session", "x-openrig-by", "cookie", "authorization", "x-openrig-signin", "x-forwarded-for", "x-test-other"]) assert.equal(seen.headers[k], undefined, k);
  assert.equal(seen.headers.accept, "application/json"); assert.equal(seen.headers["x-openrig-conversation"], "conv-1");
  assert.equal(seen.headers.origin, "http://127.0.0.1:24450"); assert.equal(seen.headers.host, "127.0.0.1:24450");
});

test("agent hooks: no seat, a bad seat or two seats are refused and reach no app; upgrades are refused", async (t) => {
  const w = await installed(t);
  for (const headers of [{}, { "x-openrig-session": "" }, { "x-openrig-session": "owner" }, { "x-openrig-session": "a@b@c" }, { "x-openrig-session": "-x@team" },
    { "x-openrig-session": `${"a".repeat(82)}@team` }, { "x-openrig-identity": '{"agent":"dev-qa@team"}' }]) {
    const r = await socketRequest(w.sock, "/api/files/tree", { headers });
    assert.equal(r.status, 403, JSON.stringify(headers));
    assert.equal(JSON.parse(r.body).ok, false);
  }
  // Two values for the seat (a repeated header) are refused too, never joined.
  const two = await new Promise((resolve) => {
    const c = net.connect(w.sock, () => c.write("GET /api/files/tree HTTP/1.1\r\nHost: localhost\r\nx-openrig-session: dev-qa@team\r\nx-openrig-session: other@team\r\nConnection: close\r\n\r\n"));
    let b = ""; c.on("data", (d) => { b += d; }); c.on("end", () => resolve(b.split("\r\n")[0]));
  });
  assert.match(two, / 403 /);
  const bad = await socketRequest(w.sock, "//elsewhere/x", { headers: { "x-openrig-session": "dev-qa@team" } });
  assert.equal(bad.status, 400);
  assert.match(await upgradeOn(w.sock), / 403 /);
  assert.equal(w.routed.length, 0, "nothing reached an app");
  // Core's longest seat name (a 40-character pod, a dash and a 40-character member: 81 before the @) is a seat; one more is not (above).
  assert.notEqual((await socketRequest(w.sock, "/api/files/tree", { headers: { "x-openrig-session": `${"a".repeat(81)}@team` } })).status, 403);
});

// A door with its own child.env, whose admission records the identity header it was handed and admits anyone.
const DOOR_WITH_ENV = `
  export const seen = { identity: [] };
  export default async function install() {
    return { admission: {
        http(req, res, next) { seen.identity.push([req.headers["x-openrig-identity"], req.rawHeaders.some((h) => h.toLowerCase() === "x-openrig-identity")]); return next({ person: "ada" }); },
        upgrade(req, socket, head, next) { seen.identity.push([req.headers["x-openrig-identity"], null]); return next({ person: "ada" }); } },
      prefix: "door-",
      child: { env() { return { DOOR_SETTING: this.prefix + "set", ${IDENTITY_ENV}: "x-door-own" }; }, nodeArgs: () => ["--door-arg"], prefix: "door-" } };
  }`;

test("agent hooks: with the agent socket open, the SDK's children are told the identity header, after the door's own env, and no person's request brings one in", async (t) => {
  const w = await installed(t, { door: doorFile(tmp(), DOOR_WITH_ENV) });
  const mod = await import(w.door);
  assert.deepEqual(w.hooks.child.env(), { DOOR_SETTING: "door-set", [IDENTITY_ENV]: "x-openrig-identity" }, "the door's env kept, the identity header named last");
  assert.deepEqual(w.hooks.child.nodeArgs(), ["--door-arg"]);
  // A person's real request, through a listener as the SDK's: an identity header sent in (twice, too) is gone before the door sees it.
  const server = http.createServer((req, res) => w.hooks.admission.http(req, res, () => { res.writeHead(200); res.end(`identity: ${req.headers["x-openrig-identity"] ?? "none"}`); }));
  await new Promise((r) => server.listen(0, "127.0.0.1", r)); t.after(() => server.close());
  const sent = await new Promise((resolve, reject) => {
    const c = net.connect(server.address().port, "127.0.0.1", () => c.write("GET /api/files/tree HTTP/1.1\r\nHost: 127.0.0.1\r\nx-openrig-identity: {\"agent\":\"dev-qa@team\"}\r\nX-OpenRig-Identity: {\"agent\":\"other@team\"}\r\nConnection: close\r\n\r\n"));
    let b = ""; c.on("data", (d) => { b += d; }); c.on("end", () => resolve(b)); c.on("error", reject);
  });
  assert.match(sent.split("\r\n")[0], / 200 /);
  assert.match(sent, /identity: none/, "nothing reaches the apps as an identity");
  w.hooks.admission.upgrade({ headers: { "x-openrig-identity": '{"agent":"dev-qa@team"}' } }, {}, null, () => {});
  assert.deepEqual(mod.seen.identity, [[undefined, false], [undefined, null]], "the door never sees one either");
  // The agent socket still writes the identity from the checked seat.
  await socketRequest(w.sock, "/api/files/tree", { headers: { "x-openrig-session": "dev-qa@team" } });
  assert.equal(w.routed[0].headers["x-openrig-identity"], '{"agent":"dev-qa@team"}');
});

test("agent hooks: without the agent socket, the door's admission and child go on as they are: no identity header named", async (t) => {
  const { home } = homeWithFolder();
  const open = path.join(home, "open"); fs.mkdirSync(open, { mode: 0o755 }); fs.chmodSync(open, 0o755);
  const door = doorFile(tmp(), DOOR_WITH_ENV);
  const hooks = await install({ env: { [DOOR_ENV]: door, [SOCKET_ENV]: path.join(open, "apps-agent.sock"), HOME: home }, route: () => assert.fail("never routed"), log: () => {} });
  t.after(() => hooks.close());
  assert.deepEqual(hooks.child.env(), { DOOR_SETTING: "door-set", [IDENTITY_ENV]: "x-door-own" }, "the door's own env, untouched");
  const req = { headers: { "x-openrig-identity": "the door's to decide" }, rawHeaders: ["x-openrig-identity", "the door's to decide"] };
  hooks.admission.http(req, {}, () => {});
  assert.deepEqual((await import(door)).seen.identity, [["the door's to decide", true]]);
  // And a door with no child seam gets one only with the socket open.
  const w = await installed(t);
  assert.deepEqual(w.hooks.child.env(), { [IDENTITY_ENV]: "x-openrig-identity" });
  assert.deepEqual(w.hooks.child.headers(), { "x-test-child": "k" });
});

test("agent hooks: seatOf and agentHeaders on their own", () => {
  assert.equal(seatOf({ headers: { "x-openrig-session": "dev-qa@team" } }), "dev-qa@team");
  assert.equal(seatOf({ headers: {}, headersDistinct: { "x-openrig-session": ["a@b", "c@d"] } }), null);
  const req = { headers: { cookie: "c", "x-openrig-identity": "forged", accept: "*/*", "content-length": "2" } };
  agentHeaders(req, "dev-qa@team");
  assert.deepEqual(req.headers, { accept: "*/*", "content-length": "2", "x-openrig-identity": '{"agent":"dev-qa@team"}' });
});

test("agent hooks: a socket that can't be made leaves the door alone in place, with one log line; no door named stops the boot", async (t) => {
  const { home } = homeWithFolder();
  const open = path.join(home, "open"); fs.mkdirSync(open, { mode: 0o755 }); fs.chmodSync(open, 0o755);
  const logs = [];
  const hooks = await install({ env: { [DOOR_ENV]: doorFile(), [SOCKET_ENV]: path.join(open, "apps-agent.sock"), HOME: home }, route: () => assert.fail("never routed"), log: (l) => logs.push(l) });
  t.after(() => hooks.close());
  assert.equal(typeof hooks.admission.http, "function");
  assert.equal(fs.existsSync(path.join(open, "apps-agent.sock")), false);
  assert.equal(logs.length, 1); assert.match(logs[0], /no agent socket .*must have mode 0700.*agents find no apps here/);
  await assert.rejects(install({ env: { [SOCKET_ENV]: path.join(home, ".studio-ui", "a.sock"), HOME: home }, route: () => {}, log: () => {} }), /OPENRIG_STUDIO_DOOR must name the door module/);
  // A malformed door answer goes back as it came, so the SDK refuses it as it would the door alone.
  const malformed = await install({ env: { [DOOR_ENV]: doorFile(tmp(), "export default () => ({ describe: 'x' });"), [SOCKET_ENV]: path.join(home, ".studio-ui", "b.sock"), HOME: home }, route: () => {}, log: () => {} });
  assert.deepEqual(malformed, { describe: "x" });
  assert.equal(fs.existsSync(path.join(home, ".studio-ui", "b.sock")), false, "no socket for a door the SDK will refuse");
});

// ---- the UI host ---------------------------------------------------------------------------------------------------------------
async function freePort() { const s = net.createServer(); await new Promise((r) => s.listen(0, "127.0.0.1", r)); const p = s.address().port; await new Promise((r) => s.close(r)); return p; }
/** A loopback port held until free(): two held at once are two ports, and no other listen(0) draws one meanwhile. A port freed at once
 *  could come back from the next freePort(), or from a server started before it was bound. */
async function heldPort(t) {
  const s = net.createServer(); await new Promise((r) => s.listen(0, "127.0.0.1", r));
  let open = true; const free = () => (open ? (open = false, new Promise((r) => s.close(r))) : Promise.resolve());
  t.after(free);
  return { port: s.address().port, free };
}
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
/** A server that records each request (its path, method, headers and body) and answers JSON. */
const recorder = (seen) => http.createServer((req, res) => {
  let b = ""; req.setEncoding("utf8"); req.on("data", (c) => { b += c; });
  req.on("end", () => { seen.push({ url: req.url, method: req.method, headers: { ...req.headers }, body: b }); res.writeHead(200, { "content-type": "application/json", etag: '"e1"' }); res.end(JSON.stringify({ ok: true, from: "runtime" })); });
});

const DAEMON_KEY = "daemon-key-for-tests-0123456789";
/** What this machine's OpenRig sends for an agent (rig studio …): its key and the seat its transport proved, with no sign-in. */
const fromDaemon = (w, seat, key = DAEMON_KEY) => fetch(`http://127.0.0.1:${w.cfg.port}/api/studio/agent-write/notes/open`, { method: "POST", redirect: "manual",
  headers: { "content-type": "application/json", "x-openrig-daemon-key": key, "x-openrig-session": seat }, body: "{}" });
/** The host as Core starts it behind a door, in this process: an ingress port, the local socket and the agent port, with an apps runtime
 *  stand-in on TCP (where people's requests go) and one on the agent socket (where an agent's go). */
async function hostWorld(t, { agentSocket = true, tcpDoor = false, funnel = undefined } = {}) {
  const { dir } = homeWithFolder();
  const localSock = path.join(dir, "local.sock"), agentSock = path.join(dir, "apps-agent.sock");
  const tcpSeen = [], sockSeen = [];
  // tcpDoor: the runtime's TCP listener behind a door, which turns away a request with no person's credentials (as the door module does).
  const tcpRuntime = tcpDoor ? http.createServer((req, res) => { tcpSeen.push({ url: req.url, method: req.method }); req.resume(); res.writeHead(302, { location: "/.openrig/signin" }); res.end(); }) : recorder(tcpSeen); await new Promise((r) => tcpRuntime.listen(0, "127.0.0.1", r)); t.after(() => { tcpRuntime.closeAllConnections?.(); tcpRuntime.close(); });
  if (agentSocket) { const s = recorder(sockSeen); await new Promise((r) => s.listen(agentSock, r)); t.after(() => { s.closeAllConnections?.(); s.close(); }); }
  const ingress = await heldPort(t), agent = await heldPort(t), port = ingress.port, agentPort = agent.port;
  const cfg = { port, origins: [], daemon: await fakeDaemon(t), bearer: "", workspace: "W", owner: { name: "Owner" }, writes: false, appsRoot: null, roots: {},
    door: doorFile(), localSocket: localSock, agentPort, daemonKey: DAEMON_KEY, sdkRuntime: `http://127.0.0.1:${tcpRuntime.address().port}`,
    ...(agentSocket ? { agentAppsSocket: agentSock } : {}), ...(funnel ? { funnel } : {}), apps: [{ id: "notes", frame: "/surfaces/notes.html" }] };
  const h = await createHost(cfg); t.after(() => h.close());
  const serve = (mark, listen) => { const s = http.createServer((req, res) => { mark(req); return h(req, res); }); s.on("upgrade", (req, socket, head) => { mark(req); return h.upgrade(req, socket, head); }); return new Promise((r) => { listen(s, r); t.after(() => { s.closeAllConnections?.(); s.close(); }); }); };
  await ingress.free(); await serve((req) => { req.openrigLocal = true; }, (s, r) => s.listen(port, "127.0.0.1", r));
  await serve((req) => { req.openrigLocal = true; req.openrigLocalSocket = true; }, (s, r) => s.listen(localSock, r));
  await agent.free(); await serve((req) => { req.openrigAgentListener = true; }, (s, r) => s.listen(agentPort, "127.0.0.1", r));
  return { cfg, localSock, agentSock, tcpSeen, sockSeen, host: { host: `127.0.0.1:${port}` } };
}

test("host: a seat named on the local socket is refused; an agent's way in is the daemon's, which the door lets through only with its key", async (t) => {
  const w = await hostWorld(t);
  const r = await socketRequest(w.localSock, "/api/notes/list", { headers: { ...w.host, "x-openrig-session": "dev-qa@team" } });
  assert.equal(r.status, 403); assert.match(JSON.parse(r.body).why, /rig studio open/);
  assert.equal(w.sockSeen.length, 0); assert.equal(w.tcpSeen.length, 0);
  // The daemon's route with its key: past the door, no sign-in. A wrong key, or none, goes to the door like any request.
  const ok = await fromDaemon(w, "dev-qa@team"); assert.equal(ok.status, 200, await ok.clone().text()); await ok.body?.cancel();
  const wrong = await fromDaemon(w, "dev-qa@team", "not-the-key"); assert.equal(wrong.status, 302, "the door decides"); await wrong.body?.cancel();
  // A seat Core doesn't report running on this machine: refused even with the key.
  const stranger = await fromDaemon(w, "nobody@team"); assert.equal(stranger.status, 403); await stranger.body?.cancel();
});

test("host: rig studio open mints a single-use agent link; its session reaches the agent socket with the agent port's Host for the page's own Origin", async (t) => {
  const w = await hostWorld(t);
  const mint = await fromDaemon(w, "dev-qa@team");
  assert.equal(mint.status, 200, await mint.clone().text());
  const minted = await mint.json();
  assert.equal(minted.seat, "dev-qa@team"); assert.equal(minted.app, "notes");
  const link = new URL(minted.url);
  assert.equal(link.host, `127.0.0.1:${w.cfg.agentPort}`);
  const entry = await fetch(link, { redirect: "manual" });
  assert.equal(entry.status, 303); await entry.body?.cancel();
  const again = await fetch(link, { redirect: "manual" });
  assert.equal(again.status, 403, "single use"); await again.body?.cancel();
  const cookie = String(entry.headers.get("set-cookie")).split(";")[0];
  const agentOrigin = `http://127.0.0.1:${w.cfg.agentPort}`;
  const save = await fetch(`${agentOrigin}/api/notes/save`, { method: "POST", headers: { cookie, origin: agentOrigin, "content-type": "application/json", "x-openrig-session": "other@team", "x-openrig-identity": "owner" }, body: JSON.stringify({ text: "hi" }) });
  assert.equal(save.status, 200, await save.clone().text()); await save.body?.cancel();
  assert.equal(w.tcpSeen.length, 0);
  const got = w.sockSeen.at(-1);
  assert.equal(got.method, "POST"); assert.equal(got.body, JSON.stringify({ text: "hi" }));
  assert.equal(got.headers["x-openrig-session"], "dev-qa@team", "the link's seat, never the one the request named");
  assert.equal(got.headers["x-openrig-identity"], undefined);
  assert.equal(got.headers.cookie, undefined, "the agent port's own cookie stays here");
  assert.equal(got.headers.host, `127.0.0.1:${w.cfg.agentPort}`); assert.equal(got.headers.origin, agentOrigin);
});

test("host: a person's request behind the door goes over TCP with the door's credentials, as before, and never names a seat", async (t) => {
  const w = await hostWorld(t);
  const out = await fetch(`http://127.0.0.1:${w.cfg.port}/api/notes/list`, { redirect: "manual" });
  assert.equal(out.status, 302, "the door decides"); await out.body?.cancel();
  const r = await fetch(`http://127.0.0.1:${w.cfg.port}/api/notes/list`, { headers: { cookie: "s=ada", "x-openrig-session": "dev-qa@team", "x-openrig-identity": "owner" } });
  assert.equal(r.status, 200); await r.body?.cancel();
  assert.equal(w.sockSeen.length, 0, "never the agent socket");
  assert.equal(w.tcpSeen.length, 1);
  assert.equal(w.tcpSeen[0].headers.cookie, "s=ada", "the door's credentials, for the runtime's door");
  assert.equal(w.tcpSeen[0].headers["x-openrig-session"], undefined);
  assert.equal(w.tcpSeen[0].headers["x-openrig-identity"], undefined);
});

test("host: without the agent socket, rig studio open finds nothing to open; people are unaffected", async (t) => {
  const w = await hostWorld(t, { agentSocket: false });
  const r = await fromDaemon(w, "dev-qa@team");
  assert.equal(r.status, 404); assert.deepEqual(await r.json(), { ok: false, why: AGENT_NO_APPS });
  assert.equal(w.tcpSeen.length, 0);
  const person = await fetch(`http://127.0.0.1:${w.cfg.port}/api/notes/list`, { headers: { cookie: "s=ada" } });
  assert.equal(person.status, 200); await person.body?.cancel();
  assert.equal(w.tcpSeen.length, 1);
});

test("agentAppsSocketOf: only behind a door with a local socket, an agent port and the runtime, in the local socket's folder, never its socket or Files'", () => {
  const base = { door: "/d.mjs", localSocket: "/home/o/s/local.sock", agentPort: 24450, sdkRuntime: "http://127.0.0.1:1", agentAppsSocket: "/home/o/s/apps-agent.sock", port: 1 };
  assert.equal(agentAppsSocketOf(base), "/home/o/s/apps-agent.sock");
  for (const k of ["door", "localSocket", "agentPort", "sdkRuntime", "agentAppsSocket"]) assert.equal(agentAppsSocketOf({ ...base, [k]: null }), null, k);
  for (const s of ["/home/o/other/apps-agent.sock", "/home/o/s/local.sock", "/home/o/s/files.sock", "relative.sock"]) assert.equal(agentAppsSocketOf({ ...base, agentAppsSocket: s }), null, s);
});

/** What OpenRig sends for rig studio drive|focus|annotate: its key and the seat it names, to the app contract's verb. */
const verbFromDaemon = (w, verb, { method = "POST", body = "{}", query = "", headers = {} } = {}) => fetch(`http://127.0.0.1:${w.cfg.port}/api/studio/agent-write/notes/${verb}${query}`, { method, redirect: "manual",
  headers: { "content-type": "application/json", "x-openrig-daemon-key": DAEMON_KEY, "x-openrig-session": "dev-qa@team", ...headers }, ...(method === "POST" ? { body } : {}) });

test("host: behind a door, rig studio drive, focus and annotate reach the app over the agent socket as the seat, never the door's TCP listener", async (t) => {
  const w = await hostWorld(t, { tcpDoor: true });
  for (const [verb, o] of [["drive", { body: JSON.stringify({ action: "open", path: "a.md" }) }], ["focus", { method: "GET", query: "?since=2" }], ["focus", {}], ["annotations", { body: JSON.stringify({ text: "Checked" }) }]]) {
    const r = await verbFromDaemon(w, verb, o);
    assert.equal(r.status, 200, `${verb} ${o.method ?? "POST"}: ${await r.clone().text()}`); await r.body?.cancel();
  }
  assert.equal(w.tcpSeen.length, 0, "nothing went to the door's TCP listener");
  assert.equal(w.sockSeen.length, 4);
  for (const x of w.sockSeen) assert.equal(x.headers["x-openrig-session"], "dev-qa@team");
  assert.equal(JSON.parse(w.sockSeen[0].body).by, "dev-qa@team");
  assert.match(w.sockSeen[1].url, /since=2/);
});

test("host: behind a door with no agent socket, drive says there are no apps to open, and nothing reaches the door's listener", async (t) => {
  const w = await hostWorld(t, { tcpDoor: true, agentSocket: false });
  const r = await verbFromDaemon(w, "drive");
  assert.equal(r.status, 404); await r.body?.cancel();
  assert.equal(w.tcpSeen.length, 0);
});

test("host: the key never lets a request a Funnel relayed past the door", async (t) => {
  const w = await hostWorld(t);
  const r = await verbFromDaemon(w, "open", { headers: { "tailscale-funnel-request": "1" } });
  assert.notEqual(r.status, 200); await r.body?.cancel();
  assert.equal(w.sockSeen.length, 0);
});

test("host: while this machine is exposed on the internet, the key never lets a request past the door", async (t) => {
  const w = await hostWorld(t, { funnel: { overflow: true } });
  const r = await verbFromDaemon(w, "open");
  assert.notEqual(r.status, 200); await r.body?.cancel();
  assert.equal(w.sockSeen.length, 0);
});
