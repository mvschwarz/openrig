// A door: one server hooks module (the Studio SDK's contract/server-hooks.md) that the UI host and the SDK both load, deciding every
// request and upgrade. Admitted: served, and writes act as the person it admitted. Refused, thrown, hung or no principal: never served.
// A redirect is the door's own answer. Live connections close when the sign-in ends. Without a door, nothing changes. Invented data only.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHost, attachHost, loadConfig, loadDoor, checkDoorFile, doorOf, holdSession, registeredApps, principalPerson, signinCurrent, DOOR_CREDENTIALS, NO_SHELL, DOOR_TIMEOUT_MS } from "../server/host.mjs";
import { loadServerHooks } from "@openrig/studio/tools/server-hooks.mjs";

const HOST = fileURLToPath(new URL("../server/host.mjs", import.meta.url));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "studio-door-"));
// Every socket these tests open or accept, upgraded ones included (a server's closeAllConnections doesn't track those), closed after.
const sockets = new Set();
const tracked = (server) => { server.on("connection", (c) => { sockets.add(c); c.once("close", () => sockets.delete(c)); }); return server; };
test.after(() => { for (const c of sockets) c.destroy(); });

// Doors, as a self-hoster would write them. A cookie s=ada is Ada's sign-in; the test flips globalThis.__door to change its mind.
const DOORS = {
  cookie: `
    const who = (req) => /(?:^|;\\s*)s=ada(?:;|$)/.test(String(req.headers.cookie ?? "")) && !globalThis.__door?.ended ? { person: "ada", email: "Ada@Example.test", ...(globalThis.__door?.principal ?? {}) } : null;
    export default async function install(ctx) {
      (globalThis.__doorInstalls ??= []).push(ctx);
      return {
        describe: "a test sign-in",
        admission: {
          http(req, res, next) { const p = who(req); if (p) return next(p); res.writeHead(302, { location: "/sign-in?next=" + encodeURIComponent(req.url) }); res.end(); },
          upgrade(req, socket, head, next) { const p = who(req); if (p) return next(p); socket.end("HTTP/1.1 401 Unauthorized\\r\\ncontent-length: 0\\r\\n\\r\\n"); },
        },
        close() { globalThis.__doorClosed = true; },
      };
    }`,
  refuses: `export default () => ({ admission: { http(req, res) { res.writeHead(401, { "content-type": "text/plain" }); res.end("sign in first"); }, upgrade(req, socket) { socket.end("HTTP/1.1 401 Unauthorized\\r\\n\\r\\n"); } } });`,
  throws: `export default () => ({ admission: { http() { throw new Error("broken"); }, async upgrade() { throw new Error("broken"); } } });`,
  hangs: `export default () => ({ admission: { http() { return new Promise(() => {}); }, upgrade() { return new Promise(() => {}); } } });`,
  nobody: `export default () => ({ admission: { http(req, res, next) { next(); }, upgrade(req, socket, head, next) { next(null); } } });`,
  noInstall: `export const admission = {};`,
};
const doorFile = (kind) => { const d = tmp(), f = path.join(d, `${kind}.mjs`); fs.writeFileSync(f, DOORS[kind]); fs.chmodSync(f, 0o644); return f; };

// A stand-in for the SDK runtime: records what reached it, answers requests, and accepts WebSocket upgrades and keeps them open.
async function fakeSdk(t) {
  const seen = [], upstreams = [];
  const s = tracked(http.createServer((req, res) => { seen.push({ url: req.url, headers: req.headers }); res.writeHead(200, { "content-type": "text/plain", "set-cookie": "sdk=1" }); res.end("from the apps"); }));
  s.on("upgrade", (req, socket) => { seen.push({ url: req.url, headers: req.headers, upgrade: true }); upstreams.push(socket); socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n"); socket.on("error", () => {}); });
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => { s.closeAllConnections?.(); s.close(); });
  return { url: `http://127.0.0.1:${s.address().port}`, seen, upstreams };
}

// Core, invented: two registered people, one agent, and the seat verbs a Restart uses (the operator field is who acted).
function fakeCore() {
  const writes = [];
  const fetchImpl = async (u, init = {}) => {
    const p = String(u).replace("http://daemon.invalid", "").split("?")[0], method = init.method ?? "GET";
    if (method !== "GET") writes.push({ p, body: init.body ? JSON.parse(init.body) : null });
    const ok = (b) => new Response(JSON.stringify(b), { status: 200 });
    if (p === "/api/gateway/connections") return ok({ humans: [{ entityId: "ada", displayName: "Ada" }, { entityId: "owner", displayName: "Owner" }] });   // Core's list carries no email
    if (p === "/api/ps") return ok([{ rigId: "rig-1", name: "team" }]);
    if (p === "/api/rigs/rig-1/nodes") return ok([{ rigName: "team", logicalId: "build.qa", canonicalSessionName: "dev-qa@team", nodeKind: "agent", runtime: "codex", sessionStatus: "running" }]);
    if (p.startsWith("/api/seat/stop/")) return ok({ ok: true });
    if (p === "/api/rigs/rig-1/launch-plan") return ok({ nodes: [{ logicalId: "build.qa", intendedAction: "resume-original" }] });
    if (p.endsWith("/launch")) return ok({ status: "running" });
    return new Response("{}", { status: 404 });
  };
  return { writes, fetchImpl };
}
const chat = { handle: async (_req, verb) => (verb === "roster" ? [200, { groups: [{ agents: [{ key: "agent-b", seat: "dev-qa@team", runtime: "codex", logicalId: "build.qa", available: true, conversation: "c-2", state: "running" }] }] }] : [200, { messages: [] }]) };

// The host as production starts it (every TCP request marked local, attachHost gating every event), on a real port.
async function studio(t, extra = {}) {
  const core = fakeCore(), sdk = await fakeSdk(t);
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "op-token", owner: { name: "Owner" }, person: "owner", writes: true, roots: {}, apps: [], origins: [], sdkRuntime: sdk.url, doorTimeoutMs: 300, ...extra };
  const h = await createHost(cfg, { boxChat: chat, fetchImpl: core.fetchImpl });
  const asLocal = (fn) => (req, ...rest) => { req.openrigLocal = true; return fn(req, ...rest); };
  const s = attachHost(tracked(http.createServer()), Object.assign(asLocal(h), { upgrade: asLocal(h.upgrade), door: h.door }));
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => { s.closeAllConnections?.(); s.close(); });
  cfg.port = s.address().port;
  const origin = `http://127.0.0.1:${cfg.port}`;
  const get = (p, headers = {}) => fetch(origin + p, { headers, redirect: "manual" });
  const restart = (headers = {}) => fetch(`${origin}/api/studio/agents/${encodeURIComponent("dev-qa@team")}/restart`, { method: "POST", headers: { "content-type": "application/json", origin, ...headers }, body: "{}" });
  return { cfg, origin, port: cfg.port, get, restart, core, sdk, host: h };
}
const SIGNED_IN = { cookie: "s=ada" };
// A raw upgrade to `p`, answered with the first response's head; `keep` leaves the socket open and gives it back.
const upgrade = (port, p, headers = {}, keep = false) => new Promise((resolve) => {
  const c = net.connect(port, "127.0.0.1", () => c.write(`GET ${p} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: http://127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n`));
  sockets.add(c);
  let out = ""; const t = setTimeout(() => { c.destroy(); resolve({ head: out }); }, 3000);
  c.on("data", (d) => { out += d; if (keep && out.includes("\r\n\r\n")) { clearTimeout(t); resolve({ head: out, socket: c }); } });
  c.on("end", () => { clearTimeout(t); resolve({ head: out }); }); c.on("error", () => { clearTimeout(t); resolve({ head: out }); });
});
// Every byte a socket receives from now until it closes (or `ms` passes).
const received = (socket, ms = 3000) => new Promise((resolve) => { const parts = []; const done = () => { clearTimeout(t); resolve(Buffer.concat(parts)); }; const t = setTimeout(done, ms); socket.on("data", (d) => parts.push(d)); socket.once("close", done); });
// A server's close frame (RFC 6455 5.5.1): FIN + opcode 8, unmasked, the code then the reason.
const frame = (code, reason) => Buffer.concat([Buffer.from([0x88, 2 + Buffer.byteLength(reason), code >> 8, code & 0xff]), Buffer.from(reason)]);
const closed = (socket, ms = 3000) => new Promise((resolve) => { if (socket.destroyed) return resolve(true); const t = setTimeout(() => resolve(false), ms); socket.once("close", () => { clearTimeout(t); resolve(true); }); });

test("a door that admits: pages, Studio's API and the apps are served, and writes act as the admitted person", async (t) => {
  globalThis.__door = {};
  const s = await studio(t, { door: doorFile("cookie") });
  const page = await s.get("/", SIGNED_IN);
  assert.equal(page.status, 200); await page.body?.cancel();
  const info = await s.get("/api/studio/info", SIGNED_IN);
  assert.equal(info.status, 200); await info.body?.cancel();
  await (await s.get("/api/studio/agents", SIGNED_IN)).json();
  const r = await s.restart(SIGNED_IN);
  assert.equal(r.status, 200, await r.clone().text());
  const stop = s.core.writes.find((w) => w.p.startsWith("/api/seat/stop/"));
  assert.equal(stop.body.operator, "ada@external", "acted as Ada (the person the door named), not the configured person");
  // The apps: forwarded to the SDK with the credentials its own copy of the door reads, and the SDK's Set-Cookie isn't passed on.
  const app = await s.get("/vendor/x.js", SIGNED_IN);
  assert.equal(await app.text(), "from the apps");
  assert.equal(app.headers.get("set-cookie"), null);
  assert.equal(s.sdk.seen.at(-1).headers.cookie, "s=ada");
  // A sign-in proxy's pass (x-openrig-signin) goes on too, since a door may decide by it alone; a header outside the credentials never does.
  const passed = await s.get("/vendor/x.js", { ...SIGNED_IN, "x-openrig-signin": "pass-abc", "x-other": "no" });
  await passed.body?.cancel();
  assert.equal(s.sdk.seen.at(-1).headers["x-openrig-signin"], "pass-abc");
  assert.equal(s.sdk.seen.at(-1).headers["x-other"], undefined);
});

test("an admitted principal that names no registered person is served but acts as no one, never as the configured person", async (t) => {
  // An unregistered id, an id that isn't one, an email alone (Core's people carry none), and nothing at all.
  for (const principal of [{ person: "stranger" }, { person: "Ada@x" }, { person: undefined, email: "ada@example.test" }, { person: undefined, email: undefined }]) {
    globalThis.__door = { principal };
    const s = await studio(t, { door: doorFile("cookie") });
    await (await s.get("/api/studio/agents", SIGNED_IN)).json();
    assert.equal((await s.restart(SIGNED_IN)).status, 200);
    const stop = s.core.writes.find((w) => w.p.startsWith("/api/seat/stop/"));
    assert.equal(stop.body.operator, undefined, JSON.stringify(principal));
  }
  globalThis.__door = {};
});

test("principalPerson takes only a person id in the people list's shape", () => {
  assert.equal(principalPerson({ person: "ada" }), "ada");
  assert.equal(principalPerson({ person: "a.b_c-1" }), "a.b_c-1");
  for (const p of [null, "ada", {}, { person: "" }, { person: "Ada" }, { person: "ada@external" }, { person: "-ada" }, { person: "a/../b" }, { person: 1 }, { person: "a".repeat(161) }])
    assert.equal(principalPerson(p), null, JSON.stringify(p));
});

test("a door's redirect is a 302, for pages, static files and the API alike", async (t) => {
  globalThis.__door = {};
  const s = await studio(t, { door: doorFile("cookie") });
  for (const p of ["/", "/kit/mark.mjs", "/api/studio/info", "/vendor/x.js"]) {
    const r = await s.get(p);
    assert.equal(r.status, 302, p);
    assert.equal(r.headers.get("location"), `/sign-in?next=${encodeURIComponent(p)}`);
  }
  assert.equal(s.sdk.seen.length, 0, "nothing reached the apps");
});

test("a door that refuses, throws, hangs or admits no one: never served", async (t) => {
  for (const [kind, status] of [["refuses", 401], ["throws", 503], ["hangs", 503], ["nobody", 403]]) {
    const s = await studio(t, { door: doorFile(kind) });
    for (const p of ["/", "/api/studio/info", "/vendor/x.js"]) {
      const r = await s.get(p);
      assert.equal(r.status, status, `${kind} ${p}`);
      const text = await r.text();
      assert.doesNotMatch(text, /<script|from the apps/, `${kind} ${p}`);
    }
    // A write never runs either.
    assert.equal((await s.restart()).status, status, kind);
    assert.equal(s.core.writes.length, 0, kind);
    assert.equal(s.sdk.seen.length, 0, kind);
  }
});

test("the health check is never put behind the door", async (t) => {
  const s = await studio(t, { door: doorFile("throws"), sdkRuntime: null });
  const r = await s.get("/healthz");
  assert.equal(r.status, 200); assert.equal(await r.text(), "ok\n");
});

test("a hung door is refused on time: 2 s by default, never let through", () => {
  assert.equal(DOOR_TIMEOUT_MS, 2000);
});

test("WebSocket upgrades go through the door: refused without a sign-in, passed on with its credentials with one", async (t) => {
  globalThis.__door = {};
  const s = await studio(t, { door: doorFile("cookie") });
  const no = await upgrade(s.port, "/team/ws");
  assert.match(no.head, /^HTTP\/1\.1 401/);
  assert.equal(s.sdk.seen.length, 0);
  const yes = await upgrade(s.port, "/team/ws", { Cookie: "s=ada" }, true);
  assert.match(yes.head, /^HTTP\/1\.1 101/);
  assert.equal(s.sdk.seen.at(-1).headers.cookie, "s=ada");
  yes.socket.destroy();
  for (const kind of ["throws", "hangs"]) {
    const h = await studio(t, { door: doorFile(kind) });
    assert.match((await upgrade(h.port, "/team/ws", SIGNED_IN)).head, /^HTTP\/1\.1 503/, kind);
  }
  const nobody = await studio(t, { door: doorFile("nobody") });
  assert.match((await upgrade(nobody.port, "/team/ws", SIGNED_IN)).head, /^HTTP\/1\.1 403/);
});

test("a live session ends: its open connection closes when the door ends the session or at exp, and the next request is refused", async (t) => {
  const sessions = new Map();
  globalThis.__door = { principal: { session: "sess-1", sessions: { register: (id, onClose) => { sessions.set(id, onClose); return () => sessions.delete(id); } } } };
  const s = await studio(t, { door: doorFile("cookie") });
  const open = await upgrade(s.port, "/team/ws", SIGNED_IN, true);
  assert.match(open.head, /^HTTP\/1\.1 101/);
  assert.ok(sessions.has("sess-1"), "the connection registered with the principal's session");
  globalThis.__door = { ended: true };
  const ended = received(open.socket);
  sessions.get("sess-1")({ code: 4003, reason: "Your account signed out." });
  assert.deepEqual(await ended, frame(4003, "Your account signed out."), "a close frame with the session's code and reason, then the end");
  assert.equal(await closed(open.socket), true, "the open connection closed");
  assert.equal((await s.get("/api/studio/info", SIGNED_IN)).status, 302, "and the next request is asked again and refused");
  // exp: closed when it passes, with 4001; already past, never opened.
  globalThis.__door = { principal: { exp: Math.floor(Date.now() / 1000) + 1 } };
  const timed = await upgrade(s.port, "/team/ws", SIGNED_IN, true);
  assert.match(timed.head, /^HTTP\/1\.1 101/);
  assert.deepEqual(await received(timed.socket, 3500), frame(4001, "sign-in expired"));
  assert.equal(await closed(timed.socket), true);
  globalThis.__door = { principal: { exp: Math.floor(Date.now() / 1000) - 1 } };
  assert.match((await upgrade(s.port, "/team/ws", SIGNED_IN)).head, /^HTTP\/1\.1 403/);
  globalThis.__door = {};
});

test("a session that ends mid-frame: the upstream's frame under way finishes, then the close frame, and nothing after it", async (t) => {
  const sessions = new Map();
  globalThis.__door = { principal: { session: "sess-2", sessions: { register: (id, onClose) => { sessions.set(id, onClose); return () => sessions.delete(id); } } } };
  const s = await studio(t, { door: doorFile("cookie") });
  const open = await upgrade(s.port, "/team/ws", SIGNED_IN, true);
  assert.match(open.head, /^HTTP\/1\.1 101/);
  const up = s.sdk.upstreams.at(-1), got = received(open.socket);
  let seen = 0; open.socket.on("data", (d) => { seen += d.length; });
  up.write(Buffer.from([0x82, 4, 0x61, 0x62]));   // a binary frame of 4 bytes, 2 of them sent
  for (let i = 0; i < 100 && seen < 4; i++) await new Promise((r) => setTimeout(r, 10));
  sessions.get("sess-2")({ code: 4005, reason: "Signing you in again" });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(open.socket.destroyed, false, "held open until the frame under way is whole");
  up.write(Buffer.concat([Buffer.from([0x63, 0x64]), Buffer.from([0x81, 1, 0x7a])]));   // its last 2 bytes, then another frame
  assert.deepEqual(await got, Buffer.concat([Buffer.from([0x82, 4, 0x61, 0x62, 0x63, 0x64]), frame(4005, "Signing you in again")]));
  assert.equal(await closed(open.socket), true);
  globalThis.__door = {};
});

test("holdSession: before the upgrade is answered it closes outright; a code outside 4000-4999 is 4000; no boundary in the grace, it closes anyway", async () => {
  const pair = () => new Promise((resolve) => {
    let client;
    const srv = net.createServer({ allowHalfOpen: true }, (server) => { sockets.add(server); srv.close(); resolve({ server, client }); });
    srv.listen(0, "127.0.0.1", () => { client = net.connect(srv.address().port, "127.0.0.1"); sockets.add(client); });
  });
  const held = (server) => { let end; assert.equal(holdSession(server, { sessions: { register: (_id, onClose) => { end = onClose; return () => {}; } } }, Date.now, { graceMs: 100 }), true); return (why) => end(why); };
  const head = "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\n\r\n";
  // No 101 written yet: no WebSocket to frame.
  const a = await pair(), aGot = received(a.client);
  held(a.server)({ code: 4003, reason: "x" });
  assert.deepEqual(await aGot, Buffer.alloc(0));
  // An odd code and reason, after the 101 (written in two pieces, with a whole frame behind it).
  const b = await pair(), endB = held(b.server), bGot = received(b.client);
  b.server.write(head.slice(0, 20)); b.server.write(Buffer.from(head.slice(20) + "\x81\x02hi", "latin1"));
  endB({ code: 1000, reason: "caf\u00e9\n" });
  assert.deepEqual(await bGot, Buffer.concat([Buffer.from(head + "\x81\x02hi", "latin1"), frame(4000, "caf")]));
  // Mid-frame, and the rest never comes: closed after the grace, with no close frame inside the frame.
  const c = await pair(), endC = held(c.server), cGot = received(c.client);
  c.server.write(head); c.server.write(Buffer.from([0x82, 10, 1, 2]));
  endC({ code: 4003, reason: "x" });
  assert.deepEqual(await cGot, Buffer.concat([Buffer.from(head, "latin1"), Buffer.from([0x82, 10, 1, 2])]));
});

test("holdSession: a principal with neither exp nor sessions keeps the connection; a bad exp or a throwing register refuses", () => {
  const socket = new net.Socket();
  assert.equal(holdSession(socket, {}), true);
  assert.equal(holdSession(socket, { exp: "soon" }), false);
  assert.equal(holdSession(socket, { sessions: { register() { throw new Error("x"); } } }), false);
  socket.destroy();
});

test("the SDK loads the same door through its own server hooks loader, and it decides there the same way", async () => {
  globalThis.__door = {};
  const file = doorFile("cookie"), studioDir = tmp();
  const hooks = await loadServerHooks({ config: {}, env: { STUDIO_SERVER_HOOKS: file }, studioDir, ctx: { log: () => {} }, ports: () => [1] });
  assert.equal(hooks.local, false); assert.equal(hooks.describe, "a test sign-in");
  const ask = (cookie) => new Promise((resolve) => {
    const res = { writeHead: (code, h) => resolve({ code, location: h.location }), end: () => {} };
    hooks.admission.http({ url: "/", headers: { cookie, host: "127.0.0.1:1" } }, res, (principal) => resolve({ principal }));
  });
  assert.deepEqual(await ask("s=ada"), { principal: { person: "ada", email: "Ada@Example.test" } });
  assert.deepEqual(await ask(""), { code: 302, location: "/sign-in?next=%2F" });
  // The UI host loads the very same file the same way.
  const ui = await loadDoor(file, { log: () => {} });
  assert.equal(ui.describe, "a test sign-in"); assert.equal(typeof ui.admission.upgrade, "function");
});

test("a door that can't be used stops the host: not absolute, missing, world-writable, or not install(ctx)", async () => {
  assert.throws(() => doorOf("door.mjs"), /absolute path/);
  assert.equal(doorOf(undefined), null);
  assert.throws(() => checkDoorFile(path.join(tmp(), "absent.mjs")), /can't be read/);
  const open = doorFile("cookie"); fs.chmodSync(open, 0o666);
  assert.throws(() => checkDoorFile(open), /writable by every user/);
  const owner = fs.statSync(open).uid;
  fs.chmodSync(open, 0o644);
  if (owner !== 0) assert.throws(() => checkDoorFile(open, { uid: owner + 1 }), /belongs to another user/);
  await assert.rejects(loadDoor(doorFile("noInstall"), {}), /default export must be install/);
  await assert.rejects(createHost({ port: 0, origins: [], daemon: "http://127.0.0.1:9", door: open + ".missing" }), /refusing to start/);
});

test("the real host with an unusable door stops with one plain line and never listens", () => {
  const d = tmp(), bad = doorFile("cookie"); fs.chmodSync(bad, 0o666);
  const f = path.join(d, "studio-ui.json"); fs.writeFileSync(f, JSON.stringify({ port: 0, daemon: "http://127.0.0.1:9", door: bad }));
  const r = spawnSync(process.execPath, [HOST, "--config", f], { env: { PATH: process.env.PATH, HOME: d }, encoding: "utf8", timeout: 20_000 });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stderr.trim().split("\n").length, 1, r.stderr);
  assert.match(r.stderr, /writable by every user on this computer: refusing to start/);
  assert.doesNotMatch(r.stdout, /studio-ui: http:/);
});

test("origins: an https address the environment file names is accepted as Host and Origin, behind the door", async (t) => {
  globalThis.__door = {};
  const s = await studio(t, { door: doorFile("cookie"), origins: ["https://studio.example.test"] });
  const raw = (headers) => new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port: s.port, path: "/api/studio/info", headers }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", () => resolve(0)); req.end();
  });
  assert.equal(await raw({ host: "studio.example.test", cookie: "s=ada" }), 200);
  assert.equal(await raw({ host: "elsewhere.example.test", cookie: "s=ada" }), 403);
});

test("noShell: the Terminal app is left out, /terminal/ says it isn't available here, and its socket is refused", async (t) => {
  const studioDir = tmp();
  for (const id of ["files", "terminal"]) { fs.mkdirSync(path.join(studioDir, "extensions", "apps", id), { recursive: true }); fs.writeFileSync(path.join(studioDir, "extensions", "apps", id, "app.json"), JSON.stringify({ name: id, surface: { path: `/surfaces/${id}.html` } })); }
  fs.writeFileSync(path.join(studioDir, "studio.json"), JSON.stringify({ apps: ["files", "terminal"] }));
  assert.deepEqual(registeredApps({ studioDir, sdkRuntime: "http://127.0.0.1:1" }).map((a) => a.id), ["files", "terminal"]);
  assert.deepEqual(registeredApps({ studioDir, sdkRuntime: "http://127.0.0.1:1", noShell: true }).map((a) => a.id), ["files"]);
  const s = await studio(t, { noShell: true, studioDir });
  const pageLoad = await s.get("/terminal/", { "sec-fetch-mode": "navigate", accept: "text/html" });
  assert.equal(pageLoad.status, 404); assert.ok((await pageLoad.text()).includes(NO_SHELL));
  const framed = await s.get("/surfaces/terminal.html");
  assert.equal(framed.status, 404); await framed.body?.cancel();
  const sock = (await upgrade(s.port, "/terminal/ws")).head;
  assert.match(sock, /^HTTP\/1\.1 404/); assert.doesNotMatch(sock, /x-openrig-refused/i, "not labelled as the door's refusal");
  assert.equal(s.sdk.seen.length, 0, "nothing reached the SDK's shell");
  const apps = await (await s.get("/api/studio/apps")).json();
  assert.deepEqual(apps.apps.map((a) => a.id), ["files"]);
});

test("loadConfig reads door and noShell; without them, nothing changes", () => {
  const d = tmp(), door = doorFile("cookie");
  const at = (c) => { const f = path.join(d, "c.json"); fs.writeFileSync(f, JSON.stringify({ port: 0, ...c })); return loadConfig(f, { HOME: d }); };
  assert.deepEqual([at({}).door, at({}).noShell], [null, false]);
  assert.deepEqual([at({ door, noShell: true }).door, at({ door, noShell: true }).noShell], [door, true]);
  assert.throws(() => at({ door: "relative.mjs" }), /absolute path/);
});

test("without a door: served as before, to the configured person, and the apps get no credentials", async (t) => {
  const s = await studio(t);
  assert.equal((await s.get("/api/studio/info")).status, 200);
  await (await s.get("/api/studio/agents")).json();
  assert.equal((await s.restart({ cookie: "s=ada" })).status, 200);
  assert.equal(s.core.writes.find((w) => w.p.startsWith("/api/seat/stop/")).body.operator, "owner@external");
  await (await s.get("/vendor/x.js", { cookie: "s=ada", authorization: "Bearer x" })).text();
  assert.equal(s.sdk.seen.at(-1).headers.cookie, undefined);
  assert.equal(s.sdk.seen.at(-1).headers.authorization, undefined);
  const ws = await upgrade(s.port, "/team/ws", { Cookie: "s=ada" }, true);
  assert.match(ws.head, /^HTTP\/1\.1 101/);
  assert.equal(s.sdk.seen.at(-1).headers.cookie, undefined);
  ws.socket.destroy();
});

test("behind a door, the host's Sign in read carries the person's credentials, and isn't made without them (unknown, never signed out)", async () => {
  const seen = [];
  const fetchImpl = async (u, init) => { seen.push(init.headers); return new Response(JSON.stringify({ current: { claude: { signedIn: true } } }), { status: 200 }); };
  const cfg = { sdkRuntime: "http://127.0.0.1:1", door: "/d.mjs" };
  assert.equal(await signinCurrent(cfg, { fetchImpl }), "failed"); assert.equal(seen.length, 0, "no read without a person behind it");
  assert.equal(await signinCurrent(cfg, { fetchImpl, creds: {} }), "failed"); assert.equal(seen.length, 0);
  const got = await signinCurrent(cfg, { fetchImpl, creds: { cookie: "s=ada", "x-openrig-signin": "pass-abc" } });
  assert.notEqual(got, "failed"); assert.equal(seen[0].cookie, "s=ada"); assert.equal(seen[0]["x-openrig-signin"], "pass-abc");
  // No door: as before, no credentials ever go on.
  await signinCurrent({ sdkRuntime: "http://127.0.0.1:1" }, { fetchImpl, creds: { cookie: "s=ada" } });
  assert.equal(seen[1].cookie, undefined);
  assert.deepEqual([...DOOR_CREDENTIALS], ["cookie", "authorization", "x-openrig-signin"]);
});

// A conversation backend that records the viewer each call reached it with, and answers as box-chat does: a send is made as the
// viewer's verified person (viewer.human.address), else the configured caller; a read's viewer.address is who this viewer's sends are made as.
function recordingChat() {
  const seen = [];
  const agent = { key: "agent-b", seat: "dev-qa@team", runtime: "codex", logicalId: "build.qa", available: true, conversation: "c-2", state: "running" };
  const handle = async (req, verb) => {
    const viewer = JSON.parse(JSON.stringify(req.viewer));
    seen.push({ verb, method: req.method, viewer });
    if (verb === "roster") return [200, { groups: [{ agents: [agent] }] }];
    const address = viewer.human?.address ?? (viewer.localPrimary ? "owner@team" : undefined);
    const who = { ...(viewer.human ? { human: viewer.human } : {}), ...(address ? { address } : {}) };
    if (req.method === "POST") return [200, { delivery: "delivered", author: viewer.human?.address ?? "owner@team", viewer: who }];
    return [200, { viewer: who, messages: [{ from: "user", text: "from ada", by: "ada@external" }, { from: "user", text: "from the owner", by: "owner@external" }, { from: "agent", text: "ok" }] }];
  };
  return { seen, handle };
}
async function talkStudio(t, extra = {}) {
  const core = fakeCore(), chat = recordingChat();
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "op-token", owner: { name: "Owner" }, person: "owner", customer: "owner@team", writes: true, roots: {}, apps: [], origins: [], doorTimeoutMs: 300, ...extra };
  const h = await createHost(cfg, { boxChat: chat, fetchImpl: core.fetchImpl });
  const asLocal = (fn) => (req, ...rest) => { req.openrigLocal = true; return fn(req, ...rest); };
  const s = attachHost(tracked(http.createServer()), Object.assign(asLocal(h), { upgrade: asLocal(h.upgrade), door: h.door }));
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => { s.closeAllConnections?.(); s.close(); });
  cfg.port = s.address().port;
  const origin = `http://127.0.0.1:${cfg.port}`, agentPath = `${origin}/api/studio/agents/${encodeURIComponent("dev-qa@team")}`;
  const send = (headers = {}) => fetch(`${agentPath}/send`, { method: "POST", headers: { "content-type": "application/json", origin, ...headers }, body: JSON.stringify({ text: "hello" }) });
  const read = (headers = {}) => fetch(`${agentPath}/conversation`, { headers });
  return { chat, send, read };
}

test("behind a door, a colleague's message to an agent goes as them, never as the machine's configured caller, and only their own sends read 'You'", async (t) => {
  globalThis.__door = {};
  const s = await talkStudio(t, { door: doorFile("cookie") });
  const r = await s.send(SIGNED_IN);
  assert.equal(r.status, 200, await r.clone().text());
  assert.equal((await r.json()).delivered, true);
  const sent = s.chat.seen.find((x) => x.method === "POST");
  assert.notEqual(sent.viewer.localPrimary, true, "not the local page's trusted caller");
  assert.equal(sent.viewer.human?.address, "ada@external", "box-chat gets Ada as the sender");
  assert.equal(sent.viewer.email, "ada@example.test");
  // The read is made as Ada too: her own send reads "You", another person's reads by name.
  const c = await (await s.read(SIGNED_IN)).json();
  const read = s.chat.seen.filter((x) => x.method === "GET" && x.verb === "agent-b").at(-1);
  assert.notEqual(read.viewer.localPrimary, true);
  assert.equal(read.viewer.human?.address, "ada@external");
  const mine = c.messages.find((m) => m.text === "from ada"), theirs = c.messages.find((m) => m.text === "from the owner");
  assert.equal(mine.by, "you");
  assert.notEqual(theirs.by, "you"); assert.equal(theirs.byName, "Owner");
});

test("behind a door, someone with no registered person sends nothing (never as the configured caller), and no send reads 'You'", async (t) => {
  for (const principal of [{ person: "stranger" }, { person: undefined, email: "visitor@example.test" }]) {
    globalThis.__door = { principal };
    const s = await talkStudio(t, { door: doorFile("cookie") });
    const r = await s.send(SIGNED_IN);
    assert.equal(r.status, 409, JSON.stringify(principal));
    assert.match((await r.json()).why, /isn't linked|hasn't linked/);
    assert.equal(s.chat.seen.filter((x) => x.method === "POST").length, 0, "nothing reached the conversation backend");
    const c = await (await s.read(SIGNED_IN)).json();
    assert.ok(c.messages.every((m) => m.by !== "you"), JSON.stringify(c.messages));
  }
  globalThis.__door = {};
});

test("without a door, a message to an agent is this computer's owner on its own page, exactly as before", async (t) => {
  const s = await talkStudio(t);
  const r = await s.send();
  assert.equal(r.status, 200, await r.clone().text());
  const sent = s.chat.seen.find((x) => x.method === "POST");
  assert.deepEqual(sent.viewer, { admitted: true, owner: true, name: "Owner", email: null, localPrimary: true });
  await (await s.read()).json();
  const read = s.chat.seen.filter((x) => x.method === "GET" && x.verb === "agent-b").at(-1);
  assert.deepEqual(read.viewer, { admitted: true, owner: true, name: "Owner", email: null, localPrimary: true });
});

test("behind a door, the Viewing as pick never decides who a write goes as", async () => {
  const { writerFor } = await import("../server/places/needs.mjs");
  const { senderOf } = await import("../server/places/library.mjs");
  const viewed = { entityId: "ada", name: "Ada" };
  assert.equal(writerFor({ actor: null, person: viewed }), "ada@external", "on this computer, the viewed person (unchanged)");
  assert.equal(writerFor({ actor: null, person: viewed, door: true }), "human@host");
  assert.equal(writerFor({ actor: null, person: viewed, door: true }, { for: { address: "sam@external" } }), "sam@external", "the item's own person");
  const v = { entityId: "ada", viewEntityId: "ada", actorEntityId: null, actorSession: null, people: [{ id: "ada", name: "Ada" }] };
  assert.equal(senderOf({ ...v, actorLocal: false, admittedEmail: "visitor@example.test" }).actor, "human@host");
  assert.equal(senderOf({ ...v, actorLocal: false, admittedEmail: "visitor@example.test" }).actedBy, "visitor@example.test");
});
