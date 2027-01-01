// A Studio with no sign-in that Core reports shared through Tailscale Funnel where Tailscale's marker can't be relied on (a TCP forward,
// a Tailscale older than 1.72 or unknown, an entry Core couldn't read) serves nothing to anyone, reads included (Work, conversations,
// the Press, files), only its explanation page, /healthz and an info read carrying the exposure; its preview slots serve nothing. An HTTP proxy on 1.72+ is left to the marker; a funnel to someone else's listener is ignored.
// Core writes uiConfig.funnel only when something is funneled, and restarts Studio when it changes.
// What these tests can't prove: what Tailscale actually forwards. They test Studio against the shape Core reports.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { createHost, attachHost, funnelOf, funnelExposure, tailscaleAtLeast, surelyElsewhere, FUNNEL_MAX, EXPOSED_WORDS, FUNNEL_MARKER } from "../server/host.mjs";
import { mergeExposed } from "../web/shell/frame.mjs";
import { previewGateway } from "../server/preview-gateway.mjs";

// Core's own example (a TCP forward to the UI, an HTTP proxy to a preview slot).
const SAMPLE = { tailscaleVersion: "1.76.1", ports: [{ origin: "https://box.example.ts.net:10000", target: "127.0.0.1:9440", handler: "tcp" },
  { origin: "https://box.example.ts.net:8443", target: "localhost:9484", handler: "http" }] };

test("Core's funnel report is read as written; an entry Studio can't read stays the unsafe kind, never dropped", () => {
  assert.deepEqual(funnelOf(SAMPLE), SAMPLE);
  assert.equal(funnelOf(undefined), null); assert.equal(funnelOf({ ports: [] }), null, "nothing funneled");
  assert.deepEqual(funnelOf({ tailscaleVersion: "v1.7x", ports: [{ origin: 3, target: "not a target", handler: "smtp" }] }),
    { tailscaleVersion: null, ports: [{ origin: "", target: null, handler: "tcp" }] });
  assert.deepEqual(funnelOf({ tailscaleVersion: null, ports: [{ origin: "https://b.ts.net", target: "[::1]:9440", handler: "http" }] }).ports[0].target, "[::1]:9440");
  assert.equal(tailscaleAtLeast("1.72.0", [1, 72]), true); assert.equal(tailscaleAtLeast("1.71.9", [1, 72]), false);
  assert.equal(tailscaleAtLeast("2.0.0", [1, 72]), true); assert.equal(tailscaleAtLeast(null, [1, 72]), false);
});

test("exposure: a TCP forward, an older or unknown Tailscale, or an unreadable target reaching Studio's own listeners; not an HTTP proxy on 1.72+, not someone else's", () => {
  const mine = [9440, 9441, 9484];
  assert.deepEqual(funnelExposure(funnelOf(SAMPLE), mine).map((x) => x.target), ["127.0.0.1:9440"], "the TCP forward to the UI; the HTTP proxy on 1.76.1 is the marker's");
  assert.deepEqual(funnelExposure(funnelOf({ ...SAMPLE, tailscaleVersion: "1.70.0" }), mine).length, 2, "an older Tailscale: the HTTP proxy too");
  assert.deepEqual(funnelExposure(funnelOf({ ...SAMPLE, tailscaleVersion: null }), mine).length, 2, "an unknown Tailscale: the HTTP proxy too");
  const other = funnelOf({ tailscaleVersion: "1.76.1", ports: [{ origin: "https://b.ts.net", target: "127.0.0.1:3000", handler: "tcp" }, { origin: "https://b.ts.net:443", target: "10.0.0.5:9440", handler: "tcp" }] });
  assert.deepEqual(funnelExposure(other, mine), [], "another port, or a target not on loopback: not Studio's");
  assert.equal(funnelExposure(funnelOf({ tailscaleVersion: "1.76.1", ports: [{ origin: "https://b.ts.net", target: null, handler: "tcp" }] }), mine).length, 1, "unreadable: counted");
  for (const host of ["localhost", "[::1]", "127.0.0.1"]) assert.equal(funnelExposure(funnelOf({ tailscaleVersion: "1.76.1", ports: [{ origin: "o", target: `${host}:9441`, handler: "tcp" }] }), mine).length, 1, host);
  assert.deepEqual(funnelExposure(null, mine), []);
});

// The desk as production starts it (every TCP request marked local), on a port picked first so Core's report can name it.
async function free() { const s = net.createServer(); await new Promise((r) => s.listen(0, "127.0.0.1", r)); const p = s.address().port; await new Promise((r) => s.close(r)); return p; }
async function studio(t, { funnel, frontDoor = "desk", gate = null, files, sdkRuntime } = {}) {
  const port = await free();
  const cfg = { port, frontDoor, daemon: "http://127.0.0.1:1", owner: { name: "QA" }, roots: {}, apps: [], origins: [], funnel: funnelOf(typeof funnel === "function" ? funnel(port) : funnel),
    ...(sdkRuntime ? { sdkRuntime } : {}) };
  const h = await createHost(cfg, { accessGate: gate, ...(files ? { files } : {}) });
  const asLocal = (fn) => (req, ...rest) => { req.openrigLocal = true; return fn(req, ...rest); };
  const s = attachHost(http.createServer(), frontDoor === "desk" ? Object.assign(asLocal(h), { upgrade: asLocal(h.upgrade), door: h.door }) : h);
  await new Promise((r) => s.listen(port, "127.0.0.1", r)); t.after(() => s.close());
  return { origin: `http://127.0.0.1:${port}`, port, h };
}
const tcpToUi = (port) => ({ tailscaleVersion: "1.76.1", ports: [{ origin: "https://box.example.ts.net:10000", target: `127.0.0.1:${port}`, handler: "tcp" }] });
const raw = (port, text) => new Promise((resolve) => {
  const c = net.connect(port, "127.0.0.1", () => c.write(text)); let out = "";
  c.on("data", (d) => { out += d; }); c.on("end", () => resolve(out)); c.on("error", () => resolve(out)); setTimeout(() => { c.destroy(); resolve(out); }, 3000);
});

test("exposed: nothing is served to anyone, reads included; only the explanation page, /healthz and the exposure itself answer", async (t) => {
  const filesCalls = [];
  const s = await studio(t, { funnel: tcpToUi, files: (req, res) => { filesCalls.push(req.url); res.writeHead(200, { "content-type": "application/json" }); res.end('{"ok":true,"secret":"file body"}'); } });
  const post = await fetch(`${s.origin}/api/places/needs/workstreams`, { method: "POST", headers: { "content-type": "application/json", origin: s.origin }, body: "{}" });
  assert.equal(post.status, 403);
  assert.deepEqual(await post.json(), { ok: false, why: EXPOSED_WORDS.api, reason: "funnel_without_signin" });
  assert.equal(post.headers.get("x-openrig-refused"), "exposed");
  // Protected reads: Work, conversations, the Press, people, Files. Each the same fixed refusal, and Files' handler never runs.
  for (const path of ["/api/places/needs/workstreams", "/api/places/work/projects", "/api/places/press/latest", "/api/studio/people", "/api/studio/files/read?root=r&path=a.txt",
    "/api/studio/files/tree?root=r&path=.", "/api/studio/files/raw?root=r&path=a.txt", "/api/studio/files/roots"]) {
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      const r = await fetch(`${s.origin}${path}`, { method });
      assert.equal(r.status, 403, `${method} ${path}`); assert.equal(r.headers.get("x-openrig-refused"), "exposed", `${method} ${path}`);
      if (method === "GET") assert.deepEqual(await r.json(), { ok: false, why: EXPOSED_WORDS.api, reason: "funnel_without_signin" }, path);
    }
  }
  assert.deepEqual(filesCalls, [], "Files' handler never ran");
  // A page load: the fixed explanation, never the app. Its assets: the same refusal, never the code.
  for (const path of ["/", "/work"]) {
    // A browser's navigation (fetch() can't send sec-fetch-mode: navigate, so a plain request does).
    const r = await new Promise((resolve, reject) => http.get(`${s.origin}${path}`, { headers: { "sec-fetch-mode": "navigate", accept: "text/html" } }, (res) => {
      let b = ""; res.on("data", (d) => { b += d; }); res.on("end", () => resolve({ status: res.statusCode, text: async () => b })); }).on("error", reject));
    assert.equal(r.status, 403, path); const body = await r.text();
    assert.ok(body.includes("tailscale funnel reset"), path); assert.doesNotMatch(body, /<script/i, `${path}: no app`);
  }
  const asset = await fetch(`${s.origin}/shell/app.mjs`);
  assert.equal(asset.status, 403); assert.doesNotMatch(await asset.text(), /import /, "no app code");
  // What's left: the info read carrying only the exposure (an open tab shows the band), and /healthz.
  const info = await fetch(`${s.origin}/api/studio/info`);
  assert.equal(info.status, 200);
  assert.deepEqual(await info.json(), { exposed: { why: EXPOSED_WORDS.band } }, "nothing but the exposure: no workspace, person, owner or network");
  assert.equal((await fetch(`${s.origin}/api/studio/info`, { method: "POST", headers: { origin: s.origin } })).status, 403);
  assert.equal((await fetch(`${s.origin}/healthz`)).status, 200);
  const up = await raw(s.port, `GET /api/terminal/x HTTP/1.1\r\nHost: 127.0.0.1:${s.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`);
  assert.match(up, /^HTTP\/1\.1 403/, "no live connection");
  assert.match(EXPOSED_WORDS.band, /tailscale funnel reset/);
});

test("not exposed: an HTTP proxy on 1.72+ (the marker guards it), a funnel to another listener, or nothing funneled; reads and changes go on", async (t) => {
  for (const funnel of [
    (port) => ({ tailscaleVersion: "1.76.1", ports: [{ origin: "https://box.ts.net", target: `127.0.0.1:${port}`, handler: "http" }] }),
    () => ({ tailscaleVersion: "1.60.0", ports: [{ origin: "https://box.ts.net", target: "127.0.0.1:3000", handler: "tcp" }] }),
    undefined]) {
    const s = await studio(t, { funnel });
    const post = await fetch(`${s.origin}/api/places/needs/workstreams`, { method: "POST", headers: { "content-type": "application/json", origin: s.origin }, body: "{}" });
    assert.notEqual(post.headers.get("x-openrig-refused"), "exposed");
    const info = await (await fetch(`${s.origin}/api/studio/info`)).json();
    assert.equal(info.exposed, undefined); assert.ok("person" in info && "choosable" in info, "the whole info read");
    assert.notEqual((await fetch(`${s.origin}/api/places/needs/workstreams`)).headers.get("x-openrig-refused"), "exposed", "a protected read goes on");
  }
  // The marker still refuses on the local Studio, exposed or not.
  const s = await studio(t, { funnel: (port) => ({ tailscaleVersion: "1.76.1", ports: [{ origin: "https://box.ts.net", target: `127.0.0.1:${port}`, handler: "http" }] }) });
  assert.equal((await fetch(`${s.origin}/api/studio/info`, { headers: { [FUNNEL_MARKER]: "?1" } })).status, 403);
});

test("the preview slots take the same rule: the marker refused, and while exposed nothing at all, reads included; not exposed, the app answers", async (t) => {
  const app = http.createServer((req, res) => { res.writeHead(200, { "content-type": "text/plain" }); res.end(`app ${req.method}`); });
  await new Promise((r) => app.listen(0, "127.0.0.1", r)); t.after(() => app.close());
  // The host's own guard (createHost's previewGuard), exposed and not.
  const exposedHost = await studio(t, { funnel: (p) => ({ tailscaleVersion: "1.76.1", ports: [{ origin: "https://box.ts.net", target: `127.0.0.1:${p}`, handler: "tcp" }] }) });
  const quietHost = await studio(t, {});
  // The slot's port only now, with nothing else to start before it listens: a port freed before the two Studios started could be the
  // one either of them drew, and the slot then never listened (Studio answered in its place).
  const port = await free();
  const gw = previewGateway({ slots: [{ port, origins: [`http://127.0.0.1:${port}`] }], key: Buffer.alloc(32, 1),
    reg: { get: (id) => id === "app/main" ? { id, project: "app", branch: "main", worktree: "/work/app" } : null }, live: () => app.address().port });
  let exposedNow = true;
  const guard = (req) => (exposedNow ? exposedHost.h : quietHost.h).previewGuard(req);
  gw.listen(guard); t.after(() => gw.close());
  await gw.assign("app/main");   // listeners start when a preview is first opened
  const post = await fetch(`http://127.0.0.1:${port}/x`, { method: "POST", body: "a" });
  assert.equal(post.status, 403); assert.equal(await post.text(), EXPOSED_WORDS.api);
  assert.equal((await fetch(`http://127.0.0.1:${port}/x`, { headers: { [FUNNEL_MARKER]: "?1" } })).status, 403);
  const up = await raw(port, `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
  assert.match(up, /^HTTP\/1\.1 403/);
  const read = await fetch(`http://127.0.0.1:${port}/x`);
  assert.equal(read.status, 403); assert.equal(await read.text(), EXPOSED_WORDS.api, "exposed: a read of the person's preview is refused too");
  exposedNow = false;
  const entry = await fetch((await gw.openUrl("app/main")).to, { redirect: "manual" });
  const after = await fetch(`http://127.0.0.1:${port}/x`, { headers: { cookie: entry.headers.get("set-cookie").split(";")[0] } });
  assert.equal(after.status, 200);
  assert.equal(await after.text(), "app GET", "not exposed: the admitted preview reaches its own app");
});

test("a target counts unless its host is surely another computer: Core keeps the host as written ([::ffff:7f00:1], localhost., 0.0.0.0 all reach Studio)", () => {
  for (const h of ["127.0.0.1", "127.5.6.7", "localhost", "localhost.", "LOCALHOST", "[::1]", "[0:0:0:0:0:0:0:1]", "[::ffff:7f00:1]", "[::ffff:127.0.0.1]", "0.0.0.0", "[::]", "box.local"])
    assert.equal(surelyElsewhere(h), false, h);
  for (const h of ["10.0.0.5", "192.168.1.2", "[::ffff:a00:5]", "[fe80::1]", "[2001:db8::1]"]) assert.equal(surelyElsewhere(h), true, h);
  const mine = [9440];
  for (const t of ["[::ffff:7f00:1]:9440", "localhost.:9440", "0.0.0.0:9440", "[::]:9440"])
    assert.equal(funnelExposure(funnelOf({ tailscaleVersion: "1.76.1", ports: [{ origin: "o", target: t, handler: "tcp" }] }), mine).length, 1, t);
});

test("every funnel entry is read; past the limit, the report fails closed", () => {
  const many = (n, last) => ({ tailscaleVersion: "1.76.1", ports: [...Array.from({ length: n }, (_, i) => ({ origin: `https://b.ts.net:${i}`, target: `10.0.0.9:${3000 + i}`, handler: "http" })), last] });
  assert.equal(funnelExposure(funnelOf(many(64, { origin: "o", target: "127.0.0.1:9440", handler: "tcp" })), [9440]).length, 1, "the 65th entry reaching Studio counts");
  const over = funnelOf(many(FUNNEL_MAX, { origin: "o", target: "10.0.0.9:1", handler: "http" }));
  assert.equal(over.overflow, true); assert.equal(funnelExposure(over, [9440]).length, 1, "an overflowing report counts as exposure");
});

test("an open page's band follows every accepted info read: added, kept, removed; a failed read changes nothing", () => {
  const band = { why: EXPOSED_WORDS.band };
  let r = mergeExposed({ workspace: "W" }, { workspace: "W", exposed: band });
  assert.deepEqual([r.changed, r.info.exposed], [true, band]);
  assert.equal(mergeExposed(r.info, { exposed: band }).changed, false, "unchanged");
  r = mergeExposed(r.info, { workspace: "W" });
  assert.deepEqual([r.changed, "exposed" in r.info], [true, false], "cleared after the person fixes it");
  assert.equal(mergeExposed({ exposed: band }, { ok: false, why: "x" }).changed, false, "a failed read keeps what was shown");
  assert.equal(mergeExposed({ exposed: band }, null).changed, false);
});

test("an exposed Studio's refusal of an Expect: 100-continue change carries the same why and reason", async (t) => {
  const s = await studio(t, { funnel: tcpToUi });
  const body = "{}";
  const out = await raw(s.port, `POST /api/places/needs/workstreams HTTP/1.1\r\nHost: 127.0.0.1:${s.port}\r\nOrigin: ${s.origin}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nExpect: 100-continue\r\n\r\n`);
  assert.match(out, /^HTTP\/1\.1 403/);
  assert.match(out, /x-openrig-refused: exposed/i);
  const json = JSON.parse(/\{[\s\S]*\}/.exec(out.slice(out.indexOf("\r\n\r\n") + 4))[0]);   // the body, chunked or not
  assert.deepEqual(json, { ok: false, why: EXPOSED_WORDS.api, reason: "funnel_without_signin" });
});

test("the host with Core's own spelling of a loopback target ([::ffff:7f00:1]) refuses the change", async (t) => {
  const s = await studio(t, { funnel: (port) => ({ tailscaleVersion: "1.76.1", ports: [{ origin: "https://box.ts.net:10000", target: `[::ffff:7f00:1]:${port}`, handler: "tcp" }] }) });
  const post = await fetch(`${s.origin}/api/places/needs/workstreams`, { method: "POST", headers: { "content-type": "application/json", origin: s.origin }, body: "{}" });
  assert.equal(post.status, 403); assert.equal(post.headers.get("x-openrig-refused"), "exposed");
});

test("a funnel to the Studio SDK's port (Core's sdkRuntime) where the marker can't guard closes this page too, with the same band", async (t) => {
  const SDK = 47123;
  const tcp = (target) => () => ({ tailscaleVersion: "1.76.1", ports: [{ origin: "https://box.example.ts.net:10001", target, handler: "tcp" }] });
  const s = await studio(t, { funnel: tcp(`127.0.0.1:${SDK}`), sdkRuntime: `http://127.0.0.1:${SDK}` });
  const r = await fetch(`${s.origin}/api/places/needs/workstreams`);
  assert.equal(r.status, 403); assert.equal(r.headers.get("x-openrig-refused"), "exposed");
  assert.deepEqual(await (await fetch(`${s.origin}/api/studio/info`)).json(), { exposed: { why: EXPOSED_WORDS.band } });
  // An HTTP proxy to it on 1.72+ is the marker's (the SDK refuses a marked request itself); the SDK's keyed children (P+1 on) aren't counted.
  for (const funnel of [() => ({ tailscaleVersion: "1.76.1", ports: [{ origin: "https://box.ts.net", target: `127.0.0.1:${SDK}`, handler: "http" }] }), tcp(`127.0.0.1:${SDK + 1}`)]) {
    const q = await studio(t, { funnel, sdkRuntime: `http://127.0.0.1:${SDK}` });
    assert.notEqual((await fetch(`${q.origin}/api/places/needs/workstreams`)).headers.get("x-openrig-refused"), "exposed");
  }
  // Without an SDK runtime, that port is nobody's here.
  const none = await studio(t, { funnel: tcp(`127.0.0.1:${SDK}`) });
  assert.notEqual((await fetch(`${none.origin}/api/places/needs/workstreams`)).headers.get("x-openrig-refused"), "exposed");
});
