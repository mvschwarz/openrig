// A door: one server hooks module (the Studio SDK's contract/server-hooks.md) that the UI host and the SDK both load, deciding every
// request and upgrade. Admitted: served, and writes act as the person it admitted. Refused, thrown, hung or no principal: never served.
// A redirect is the door's own answer. Live connections close when the sign-in ends. Without a door, nothing changes. Invented data only.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHost, attachHost, loadConfig, loadDoor, checkDoorFile, doorOf, doorLinkOf, doorTimeoutOf, viewerOf, holdSession, holdResponse, registeredApps, principalPerson, signinCurrent, DOOR_CREDENTIALS, NO_SHELL, DOOR_TIMEOUT_MS } from "../server/host.mjs";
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
function fakeCore(people = [{ entityId: "ada", displayName: "Ada" }, { entityId: "owner", displayName: "Owner" }]) {
  const writes = [];
  const fetchImpl = async (u, init = {}) => {
    const p = String(u).replace("http://daemon.invalid", "").split("?")[0], method = init.method ?? "GET";
    if (method !== "GET") writes.push({ p, body: init.body ? JSON.parse(init.body) : null });
    const ok = (b) => new Response(JSON.stringify(b), { status: 200 });
    if (p === "/api/gateway/connections") return ok({ humans: people });   // Core's list carries no email unless a test gives one
    if (p === "/api/ps") return ok([{ rigId: "rig-1", name: "team" }]);
    if (p === "/api/rigs/rig-1/nodes") return ok([{ rigName: "team", logicalId: "build.qa", canonicalSessionName: "dev-qa@team", nodeKind: "agent", runtime: "codex", sessionStatus: "running" }]);
    if (p.startsWith("/api/seat/retire-held-message/")) return ok({ ok: true });
    if (p === "/api/queue/create") return ok({ qitemId: JSON.parse(init.body).qitemId });
    if (p.startsWith("/api/seat/stop/")) return ok({ ok: true });
    if (p === "/api/rigs/rig-1/launch-plan") return ok({ nodes: [{ logicalId: "build.qa", intendedAction: "resume-original" }] });
    if (p.endsWith("/launch")) return ok({ status: "running" });
    return new Response("{}", { status: 404 });
  };
  return { writes, fetchImpl };
}
const chat = { handle: async (_req, verb) => (verb === "roster" ? [200, { groups: [{ agents: [{ key: "agent-b", seat: "dev-qa@team", runtime: "codex", logicalId: "build.qa", available: true, conversation: "c-2", state: "running" }] }] }] : [200, { messages: [] }]) };

// The host as production starts it (every TCP request marked local, attachHost gating every event), on a real port.
async function studio(t, extra = {}, people = undefined) {
  const core = fakeCore(people), sdk = await fakeSdk(t);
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

test("a door's person id that isn't registered acts as no one, never as another person who carries its email", async (t) => {
  // Ada's entry keeps her email; the door names her new id, which Core doesn't list yet.
  globalThis.__door = { principal: { person: "ada-new", email: "ada@example.test" } };
  const ada = { entityId: "ada", displayName: "Ada", email: "Ada@Example.test" }, owner = { entityId: "owner", displayName: "Owner" };
  const before = await studio(t, { door: doorFile("cookie") }, [ada, owner]);
  assert.equal((await before.restart(SIGNED_IN)).status, 200);
  assert.equal(before.core.writes.find((w) => w.p.startsWith("/api/seat/stop/")).body.operator, undefined, "not as Ada through her email");
  // Once the new id is listed, it acts as that id.
  const after = await studio(t, { door: doorFile("cookie") }, [ada, owner, { entityId: "ada-new", displayName: "Ada" }]);
  assert.equal((await after.restart(SIGNED_IN)).status, 200);
  assert.equal(after.core.writes.find((w) => w.p.startsWith("/api/seat/stop/")).body.operator, "ada-new@external");
  // A person value the door gave in a shape that isn't an id (an address, mixed case) is still a person given: no one, never Ada by email.
  for (const person of ["ada-new@external", "Ada"]) {
    globalThis.__door = { principal: { person, email: "ada@example.test" } };
    const bad = await studio(t, { door: doorFile("cookie") }, [ada, owner]);
    assert.equal((await bad.restart(SIGNED_IN)).status, 200);
    assert.equal(bad.core.writes.find((w) => w.p.startsWith("/api/seat/stop/")).body.operator, undefined, person);
  }
  // With no person id, the email still names who acts.
  globalThis.__door = { principal: { person: undefined, email: "ada@example.test" } };
  const byEmail = await studio(t, { door: doorFile("cookie") }, [ada, owner]);
  assert.equal((await byEmail.restart(SIGNED_IN)).status, 200);
  assert.equal(byEmail.core.writes.find((w) => w.p.startsWith("/api/seat/stop/")).body.operator, "ada@external");
  globalThis.__door = {};
});

test("a person the door just registered is named as themselves while a Viewing as pick is set, not from the kept people list", async (t) => {
  t.after(() => { globalThis.__door = {}; });
  const people = [{ entityId: "ada", displayName: "Ada" }, { entityId: "owner", displayName: "Owner" }];
  const s = await studio(t, { door: doorFile("cookie") }, people);
  const picked = { cookie: "s=ada; studio_person=owner" };
  globalThis.__door = {};
  assert.deepEqual((await (await s.get("/api/studio/info", picked)).json()).me?.name, "Ada", "the people list is read and kept");
  // The door now names a person Core has only just listed; the kept list doesn't have them yet.
  people.push({ entityId: "ada-new", displayName: "Ada Lovelace" });
  globalThis.__door = { principal: { person: "ada-new", email: "ada@example.test" } };
  const info = await (await s.get("/api/studio/info", picked)).json();
  assert.equal(info.me?.name, "Ada Lovelace", JSON.stringify(info.me));
});

test("a held queue conversion uses the admitted actor, not the person selected for viewing", async (t) => {
  t.after(() => { globalThis.__door = {}; });
  for (const [person, expected] of [["ada", "ada@external"], ["guest", "human@host"]]) {
    globalThis.__door = { principal: { person, email: `${person}@example.test` } };
    const s = await studio(t, { door: doorFile("cookie"), customer: "owner@team" });
    const r = await fetch(`${s.origin}/api/studio/agents/dev-qa%40team/held`, {
      method: "POST", headers: { "content-type": "application/json", origin: s.origin, cookie: "s=ada; studio_person=owner" },
      body: JSON.stringify({ heldId: "guard-send-0b1c2d3e-door", as: "request", text: "Check the draft" }),
    });
    assert.equal(r.status, 200, await r.text());
    const queued = s.core.writes.find(w => w.p === "/api/queue/create");
    assert.deepEqual(queued?.body.tags, person === "guest" ? ["studio-ask", "acted-by:guest@example.test"] : ["studio-ask"]);
    assert.equal(queued?.body.sourceSession, expected, `${person}: a view pick or configured customer never supplies the actor behind a door`);
    const retired = s.core.writes.find(w => w.p.startsWith("/api/seat/retire-held-message/"));
    assert.ok(retired?.body.reason.endsWith(`by ${expected}.`), retired?.body.reason);
  }
});

// CodeRabbit on #5747: a sleeping agent's queue request goes as the admitted actor, with who acted beside the terminal's person, as a held
// message's conversion does (door.md: attribution beside a fallback write).
test("a sleeping agent's queue request behind a door uses the admitted actor, and records who acted beside the terminal's person", async (t) => {
  t.after(() => { globalThis.__door = {}; });
  for (const [person, expected] of [["ada", "ada@external"], ["guest", "human@host"]]) {
    globalThis.__door = { principal: { person, email: `${person}@example.test` } };
    const s = await studio(t, { door: doorFile("cookie"), customer: "owner@team" });
    const r = await fetch(`${s.origin}/api/studio/agents/dev-qa%40team/wake-request`, {
      method: "POST", headers: { "content-type": "application/json", origin: s.origin, cookie: "s=ada; studio_person=owner" },
      body: JSON.stringify({ text: "Check the draft", id: "0123456789abcdef01234567" }),
    });
    assert.equal(r.status, 200, await r.text());
    const queued = s.core.writes.find(w => w.p === "/api/queue/create");
    assert.equal(queued?.body.sourceSession, expected, `${person}: the admitted actor`);
    assert.deepEqual(queued?.body.tags, person === "guest" ? ["studio-ask", "acted-by:guest@example.test"] : ["studio-ask"], `${person}: who acted, beside the terminal's person`);
  }
});

test("held conversion keeps an admitted long guest email in full and retains the no-email fallback", async (t) => {
  t.after(() => { globalThis.__door = {}; });
  const address = `${"p".repeat(64)}@${Array(3).fill("a".repeat(60)).join(".")}.test`;
  assert.equal(address.length, 252);
  for (const email of [address, null]) {
    globalThis.__door = { principal: { person: "guest", email } };
    const s = await studio(t, { door: doorFile("cookie"), customer: "owner@team" });
    const r = await fetch(`${s.origin}/api/studio/agents/dev-qa%40team/held`, {
      method: "POST", redirect: "manual", headers: { "content-type": "application/json", origin: s.origin, cookie: "s=ada; studio_person=owner" },
      body: JSON.stringify({ heldId: "guard-send-longguest01", as: "request", text: "Check the draft" }),
    });
    assert.equal(r.status, 200, await r.text());
    const queued = s.core.writes.find(w => w.p === "/api/queue/create");
    assert.equal(queued?.body.sourceSession, "human@host");
    assert.deepEqual(queued?.body.tags, ["studio-ask", `acted-by:${email ?? "Someone signed in to this Studio"}`]);
    if (email) assert.equal(queued.body.tags[1].slice("acted-by:".length), address, "no truncation of the admitted identity");
  }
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

// Live's event stream (SSE) at `p`, read as it arrives: { status, opened, ended } where opened resolves once the first bytes came and
// ended resolves when the response closes (true) or `ms` passes (false).
const stream = (port, headers = {}, ms = 4000) => new Promise((resolve) => {
  const req = http.get({ host: "127.0.0.1", port, path: "/api/live/stream", headers: { accept: "text/event-stream", ...headers } }, (res) => {
    let first; const opened = new Promise((r) => { first = r; });
    const ended = new Promise((r) => { const t = setTimeout(() => { req.destroy(); r(false); }, ms); const done = () => { clearTimeout(t); r(true); }; res.once("close", done); res.once("aborted", done); res.on("error", () => {}); });
    res.on("data", () => first(true));
    resolve({ status: res.statusCode, opened, ended });
  });
  req.on("error", () => resolve({ status: 0, opened: Promise.resolve(false), ended: Promise.resolve(true) }));
});
test("Live's event stream is held to the sign-in as a live socket is: it ends when the session ends or at exp, and the next one is refused", async (t) => {
  const sessions = new Map();
  globalThis.__door = { principal: { session: "sess-live", sessions: { register: (id, onClose) => { sessions.set(id, onClose); return () => sessions.delete(id); } } } };
  const s = await studio(t, { door: doorFile("cookie") });
  const open = await stream(s.port, SIGNED_IN);
  assert.equal(open.status, 200);
  assert.equal(await open.opened, true, "the stream began");
  assert.ok(sessions.has("sess-live"), "the stream registered with the principal's session");
  globalThis.__door = { ended: true };
  sessions.get("sess-live")({ code: 4003, reason: "Your account signed out." });
  assert.equal(await open.ended, true, "the stream ended when the session did");
  assert.equal(sessions.has("sess-live"), false, "and its session was let go");
  assert.equal((await stream(s.port, SIGNED_IN)).status, 302, "the page's reconnect is asked again and refused");
  // exp: ended when it passes; already past, never started.
  globalThis.__door = { principal: { exp: Math.floor(Date.now() / 1000) + 1 } };
  const timed = await stream(s.port, SIGNED_IN);
  assert.equal(timed.status, 200);
  assert.equal(await timed.ended, true, "the stream ended at exp");
  globalThis.__door = { principal: { exp: Math.floor(Date.now() / 1000) - 1 } };
  const late = await stream(s.port, SIGNED_IN);
  assert.equal(late.status, 403, "a sign-in already past never opens a stream");
  await late.ended;
  globalThis.__door = {};
});
test("Live's event stream: with no exp or session the door's stream stays open, and without a door nothing holds it", async (t) => {
  const s = await studio(t, { door: doorFile("cookie") });
  const kept = await stream(s.port, SIGNED_IN, 1500);
  assert.equal(kept.status, 200);
  assert.equal(await kept.ended, false, "a principal with neither keeps the stream as before");
  const plain = await studio(t);
  const open = await stream(plain.port, {}, 1500);
  assert.equal(open.status, 200);
  assert.equal(await open.opened, true);
  assert.equal(await open.ended, false, "no door: the stream stays open as before");
});
test("holdResponse: ended at exp or when the session ends, its timer and session let go when the answer goes; a bad exp or a throwing register refuses", async () => {
  const fake = () => { const res = new (class extends EventEmitter {})(); res.destroyed = false; res.destroy = () => { if (res.destroyed) return; res.destroyed = true; res.emit("close"); }; return res; };
  let end, gone = 0;
  const a = fake();
  assert.equal(holdResponse(a, { session: "x", sessions: { register: (_id, onClose) => { end = onClose; return () => { gone++; }; } } }), true);
  end({ code: 4003, reason: "signed out" });
  assert.equal(a.destroyed, true, "the session's end ended the answer");
  assert.equal(gone, 1, "and unregistered it");
  const b = fake();
  assert.equal(holdResponse(b, { exp: (Date.now() + 50) / 1000 }), true);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(b.destroyed, true, "exp ended the answer");
  assert.equal(holdResponse(fake(), {}), true);
  assert.equal(holdResponse(fake(), { exp: "soon" }), false);
  assert.equal(holdResponse(fake(), { exp: Date.now() / 1000 - 1 }), false);
  assert.equal(holdResponse(fake(), { sessions: { register() { throw new Error("x"); } } }), false);
});

// A connected pair of sockets on a real port (the server side may stay half-open, as an upgraded socket may), and holdSession on the server side
// with a session the test ends itself.
const pair = () => new Promise((resolve) => {
  let client;
  const srv = net.createServer({ allowHalfOpen: true }, (server) => { sockets.add(server); srv.close(); resolve({ server, client }); });
  srv.listen(0, "127.0.0.1", () => { client = net.connect(srv.address().port, "127.0.0.1"); client.on("error", () => {}); sockets.add(client); });
});
const held = (server, graceMs = 100) => { let end; assert.equal(holdSession(server, { sessions: { register: (_id, onClose) => { end = onClose; return () => {}; } } }, Date.now, { graceMs }), true); return (why) => end(why); };
const WS_HEAD = "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\n\r\n";
// A browser's text frame (masked, as a browser sends it): "ls".
const TYPED = Buffer.from([0x81, 0x80 | 2, 0, 0, 0, 0, 0x6c, 0x73]);

test("holdSession: before the upgrade is answered it closes outright; a code outside 4000-4999 is 4000; no boundary in the grace, it closes anyway", async () => {
  const head = WS_HEAD;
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

test("a session ends: from that moment nothing the browser sends reaches the upstream, even a browser that ignores the close frame and keeps typing", async (t) => {
  const sessions = new Map();
  globalThis.__door = { principal: { session: "sess-3", sessions: { register: (id, onClose) => { sessions.set(id, onClose); return () => sessions.delete(id); } } } };
  const s = await studio(t, { door: doorFile("cookie") });
  // A browser that stays half-open: it never hangs up on its own.
  const c = net.connect({ port: s.port, host: "127.0.0.1", allowHalfOpen: true }); sockets.add(c); c.on("error", () => {});
  await new Promise((r) => c.once("connect", r));
  c.write(`GET /team/ws HTTP/1.1\r\nHost: 127.0.0.1:${s.port}\r\nOrigin: http://127.0.0.1:${s.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\ncookie: s=ada\r\n\r\n`);
  let head = ""; await new Promise((r) => { const on = (d) => { head += d; if (head.includes("\r\n\r\n")) { c.off("data", on); r(); } }; c.on("data", on); });
  assert.match(head, /^HTTP\/1\.1 101/);
  const up = s.sdk.upstreams.at(-1);
  // Before the session ends, typing reaches the upstream.
  const first = new Promise((r) => up.once("data", r));
  c.write(TYPED);
  assert.deepEqual(await first, TYPED);
  let after = 0, endedAt = 0; up.on("data", (d) => { if (endedAt) after += d.length; });
  const got = received(c, 4000);
  endedAt = Date.now(); sessions.get("sess-3")({ code: 4003, reason: "signed out" });
  const typing = setInterval(() => { if (!c.destroyed) c.write(TYPED); }, 50);
  t.after(() => clearInterval(typing));
  assert.deepEqual(await got, frame(4003, "signed out"), "the close frame, then the end");
  assert.equal(await closed(c, 3500), true, "dropped at the deadline, since it never hung up");
  clearInterval(typing);
  const ms = Date.now() - endedAt;
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(after, 0, "no byte from the browser reached the upstream after the session ended");
  assert.ok(ms < 2800, `one deadline from the close request, not two (closed after ${ms} ms)`);
  globalThis.__door = {};
});

test("holdSession: the browser's bytes stop at the close request, and the socket goes at one deadline from it, even mid-frame", async () => {
  // The browser's side piped to an upstream stand-in, as the host does; the upstream's frame stalls mid-way.
  const p = await pair(), end = held(p.server, 300);
  let toUp = 0, closedAt = 0;
  const upstream = new (await import("node:stream")).Writable({ write(chunk, _enc, cb) { toUp += chunk.length; cb(); } });
  p.server.pipe(upstream);
  p.server.write(WS_HEAD); p.server.write(Buffer.from([0x82, 100, 1, 2]));
  p.client.write(TYPED);
  for (let i = 0; i < 100 && toUp < TYPED.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(toUp, TYPED.length, "passed on before the close");
  const at = Date.now();
  end({ code: 4003, reason: "x" });
  p.server.once("close", () => { closedAt = Date.now(); });
  const typing = setInterval(() => { if (!p.client.destroyed) p.client.write(TYPED); }, 20);
  assert.equal(await closed(p.server, 2000), true);
  clearInterval(typing);
  assert.equal(toUp, TYPED.length, "nothing after the close request");
  assert.ok(closedAt - at < 550, `closed ${closedAt - at} ms after the close request (grace 300), once`);
});

test("holdSession: a long frame under way isn't waited for; an onClose reason that can't be read still closes; a 101 with no reason phrase is a WebSocket", async () => {
  // A frame of 2^62 bytes under way at the close: destroyed at once, nothing more of it goes out, and no close frame inside it.
  const a = await pair(), endA = held(a.server, 1000), aGot = received(a.client);
  const huge = Buffer.from([0x82, 127, 0x40, 0, 0, 0, 0, 0, 0, 0]);
  a.server.write(WS_HEAD); a.server.write(Buffer.concat([huge, Buffer.alloc(16)]));
  const at = Date.now();
  endA({ code: 4003, reason: "x" });
  a.server.write(Buffer.alloc(1024));
  assert.deepEqual(await aGot, Buffer.concat([Buffer.from(WS_HEAD, "latin1"), huge, Buffer.alloc(16)]));
  assert.ok(Date.now() - at < 500, "at once, not at the deadline");
  // The same, when the long frame's header only arrives after the close: its bytes are dropped, not sent.
  const b = await pair(), endB = held(b.server, 1000), bGot = received(b.client);
  b.server.write(WS_HEAD); b.server.write(Buffer.from([0x82]));
  endB({ code: 4003, reason: "x" });
  b.server.write(Buffer.concat([huge.subarray(1), Buffer.alloc(4096)]));
  assert.deepEqual(await bGot, Buffer.concat([Buffer.from(WS_HEAD, "latin1"), Buffer.from([0x82])]));
  // A code getter and a reason that throw: 4000, "session ended".
  const c = await pair(), endC = held(c.server), cGot = received(c.client);
  c.server.write(WS_HEAD);
  endC({ get code() { throw new Error("no"); }, reason: { toString() { throw new Error("no"); } } });
  assert.deepEqual(await cGot, Buffer.concat([Buffer.from(WS_HEAD, "latin1"), frame(4000, "session ended")]));
  // "HTTP/1.1 101" followed directly by the line end.
  const d = await pair(), endD = held(d.server), dGot = received(d.client);
  d.server.write("HTTP/1.1 101\r\nupgrade: websocket\r\n\r\n");
  endD({ code: 4002, reason: "y" });
  assert.deepEqual(await dGot, Buffer.concat([Buffer.from("HTTP/1.1 101\r\nupgrade: websocket\r\n\r\n", "latin1"), frame(4002, "y")]));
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

test("a door that can't be used stops the host: not absolute, missing, or not install(ctx)", async () => {
  assert.throws(() => doorOf("door.mjs"), /absolute path/);
  assert.equal(doorOf(undefined), null);
  assert.throws(() => checkDoorFile(path.join(tmp(), "absent.mjs")), /can't be read/);
  const open = doorFile("cookie");
  await assert.rejects(loadDoor(doorFile("noInstall"), {}), /default export must be install/);
  await assert.rejects(createHost({ port: 0, origins: [], daemon: "http://127.0.0.1:9", door: open + ".missing" }), /refusing to start/);
});

// The shared table of door-module file cases (daemon/test/fixtures/door-file-cases.json): Studio's check and Core's agree on every one.
test("the door file cases, as Core checks them: what can't be used stops the host, and an owner or mode only warns", () => {
  const { cases } = JSON.parse(fs.readFileSync(new URL("../../daemon/test/fixtures/door-file-cases.json", import.meta.url), "utf8"));
  for (const c of cases) {
    const d = tmp(), dir = path.join(d, "door"); fs.mkdirSync(dir);
    let file = path.join(dir, "door.mjs");
    if (c.directory) fs.mkdirSync(file);
    else if (!c.missing) { fs.writeFileSync(file, "export default () => ({ admission: { http() {}, upgrade() {} } });\n"); fs.chmodSync(file, parseInt(c.file, 8)); }
    if (c.dir) fs.chmodSync(dir, parseInt(c.dir, 8));
    if (c.link) { const l = path.join(d, "link.mjs"); fs.symlinkSync(file, l); file = l; }
    const owner = c.missing || c.directory ? 0 : fs.statSync(file).uid;
    if (c.owner === "other" && owner === 0) continue;   // root's file is always accepted
    if (c.unreadable && process.getuid?.() === 0) continue;   // root reads any file
    const warned = [];
    const run = () => checkDoorFile(file, { uid: c.owner === "other" ? owner + 1 : owner, warn: (line) => warned.push(line) });
    try {
      if (!c.ok) { assert.throws(run, (e) => String(e?.message).includes(c.why), c.name); continue; }
      const real = run();
      assert.equal(real, fs.realpathSync(file), c.name);
      assert.equal(warned.length, c.warnings.length, `${c.name}: ${JSON.stringify(warned)}`);
      for (const w of c.warnings) assert.ok(warned.some((x) => x.includes(w)), `${c.name}: warns ${w}`);
    } finally { if (c.dir) fs.chmodSync(dir, 0o755); }
  }
});

test("the real host with an unusable door stops with one plain line and never listens", () => {
  const d = tmp(), bad = path.join(d, "door-folder.mjs"); fs.mkdirSync(bad);
  const f = path.join(d, "studio-ui.json"); fs.writeFileSync(f, JSON.stringify({ port: 0, daemon: "http://127.0.0.1:9", door: bad }));
  const r = spawnSync(process.execPath, [HOST, "--config", f], { env: { PATH: process.env.PATH, HOME: d }, encoding: "utf8", timeout: 20_000 });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stderr.trim().split("\n").length, 1, r.stderr);
  assert.match(r.stderr, /isn't a regular file: refusing to start/);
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

test("loadConfig reads doorTimeoutMs (a whole number of ms from 500 to 30000) and pressDuties: false; otherwise the defaults", () => {
  for (const ok of [500, 2000, 30000]) assert.equal(doorTimeoutOf(ok), ok);
  for (const bad of [undefined, null, 0, 499, 30001, 1500.5, "2000", -1, Infinity]) assert.equal(doorTimeoutOf(bad), null, String(bad));
  const d = tmp();
  const at = (c) => { const f = path.join(d, "c.json"); fs.writeFileSync(f, JSON.stringify({ port: 0, ...c })); return loadConfig(f, { HOME: d }); };
  assert.equal(at({}).doorTimeoutMs, null);
  assert.equal(at({ doorTimeoutMs: 8000 }).doorTimeoutMs, 8000);
  assert.equal(at({ doorTimeoutMs: 100 }).doorTimeoutMs, null);
  assert.equal(at({}).pressDuties, undefined);
  assert.equal(at({ pressDuties: false }).pressDuties, false);
  assert.equal(at({ pressDuties: true }).pressDuties, undefined);
});

test("behind a door, who is viewing is the admitted person: their email, and Core's name for the person the door named; never the owner", async (t) => {
  globalThis.__door = {};
  const s = await studio(t, { door: doorFile("cookie") });
  const info = await (await s.get("/api/studio/info", SIGNED_IN)).json();
  assert.deepEqual(info.me, { name: "Ada", email: "ada@example.test" });
  assert.equal(info.door, true);
  assert.equal(info.signOut, undefined, "no sign-out offered unless configured");
  assert.equal(info.invite, undefined, "no invite offered unless configured");
  // An email alone (Core's people carry none here): the email, and no name; never the owner's.
  globalThis.__door = { principal: { person: undefined } };
  const s2 = await studio(t, { door: doorFile("cookie") });
  assert.deepEqual((await (await s2.get("/api/studio/info", SIGNED_IN)).json()).me, { name: null, email: "ada@example.test" });
  // Neither a registered person nor an email: no one named.
  globalThis.__door = { principal: { person: "stranger", email: undefined } };
  const s3 = await studio(t, { door: doorFile("cookie") });
  assert.deepEqual((await (await s3.get("/api/studio/info", SIGNED_IN)).json()).me, { name: null, email: null });
  globalThis.__door = {};
});

test("behind a door, signOut and invite reach the info answer when configured and usable; without a door, never", async (t) => {
  globalThis.__door = {};
  const s = await studio(t, { door: doorFile("cookie"), signOut: "/door/sign-out", invite: "https://people.example.test/invite" });
  const info = await (await s.get("/api/studio/info", SIGNED_IN)).json();
  assert.equal(info.signOut, "/door/sign-out");
  assert.equal(info.invite, "https://people.example.test/invite");
  const bad = await studio(t, { door: doorFile("cookie"), signOut: "//elsewhere.example.test/out", invite: "http://people.example.test/invite" });
  const b = await (await bad.get("/api/studio/info", SIGNED_IN)).json();
  assert.equal(b.signOut, undefined); assert.equal(b.invite, undefined);
  const plain = await studio(t, { signOut: "/door/sign-out", invite: "/people" });
  const p = await (await plain.get("/api/studio/info")).json();
  assert.deepEqual(p.me, { name: "Owner" }, "no door: this computer's owner, as before");
  assert.equal(p.door, undefined); assert.equal(p.signOut, undefined); assert.equal(p.invite, undefined);
});

test("viewerOf: behind a door the principal's email and no owner name; with no door, the owner", () => {
  const cfg = { owner: { name: "Owner" } };
  assert.deepEqual(viewerOf({}, cfg), { admitted: true, owner: true, name: "Owner" });
  assert.deepEqual(viewerOf({ openrigPrincipal: { person: "ada", email: " Ada@Example.test " } }, cfg), { admitted: true, owner: true, name: null, admittedEmail: "ada@example.test" });
  assert.deepEqual(viewerOf({ openrigPrincipal: { person: "ada" } }, cfg), { admitted: true, owner: true, name: null });
  assert.deepEqual(viewerOf({ openrigPrincipal: null }, cfg), { admitted: true, owner: true, name: "Owner" });
});

test("doorLinkOf and loadConfig: signOut and invite are a same-origin path or an https URL, else nothing", () => {
  for (const ok of ["/out", "/door/sign-out?next=%2F", "https://studio.example.test/out", "https://people.example.test/i#x"]) assert.equal(doorLinkOf(ok), ok);
  for (const bad of [undefined, null, "", 42, "//elsewhere.example.test", "/\\elsewhere", "/a b", "http://studio.example.test/out", "javascript:alert(1)",
    "https://user:pw@studio.example.test/", "out", "/x\u0000", `/${"x".repeat(2048)}`,
    // An https URL that isn't written as one: a browser reads it as a path on this Studio, so it would never reach the door.
    "https:people.example.test/out", "https:/people.example.test/out"]) assert.equal(doorLinkOf(bad), null, JSON.stringify(bad));
  const d = tmp();
  const at = (c) => { const f = path.join(d, "c.json"); fs.writeFileSync(f, JSON.stringify({ port: 0, ...c })); return loadConfig(f, { HOME: d }); };
  assert.deepEqual([at({}).signOut, at({}).invite], [null, null]);
  assert.deepEqual([at({ signOut: "/out", invite: "https://people.example.test/i" }).signOut, at({ signOut: "/out", invite: "https://people.example.test/i" }).invite], ["/out", "https://people.example.test/i"]);
  assert.deepEqual([at({ signOut: "//x.example.test", invite: "http://x.example.test" }).signOut, at({ signOut: "//x.example.test", invite: "http://x.example.test" }).invite], [null, null]);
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

test("holdSession: an exp further off than a timer can wait (about 24.8 days) waits in steps and closes only once it has passed", async (t) => {
  const a = await pair();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let clock = Date.parse("2026-12-25T00:00:00Z");
  const day = 86_400_000, exp = (clock + 30 * day) / 1000;
  assert.equal(holdSession(a.server, { exp }, () => clock), true);
  clock += 2 ** 31 - 1; t.mock.timers.tick(2 ** 31 - 1);
  assert.equal(a.server.destroyed, false, "still signed in at about 24.8 days");
  clock = exp * 1000 + 1; t.mock.timers.tick(30 * day - (2 ** 31 - 1) + 1);
  t.mock.timers.reset();
  for (let i = 0; i < 20 && !a.server.destroyed; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(a.server.destroyed, true, "closed once exp passed");
});

test("holdSession: the moment the sign-in ends, the socket says so to whatever filters its input (openrig-revoked), before the grace ends", async () => {
  const a = await pair();
  let revoked = 0; a.server.on("openrig-revoked", () => { revoked++; });
  a.server.write(WS_HEAD);
  held(a.server, 5000)({ code: 4001, reason: "sign-in expired" });
  assert.equal(revoked, 1);
});
