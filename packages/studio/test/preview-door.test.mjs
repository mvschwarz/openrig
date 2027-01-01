// Previews behind a door. The list and the way into a preview (/api/studio/previews, /api/studio/previews/<id>/open) go through the
// door like every route; the slot listeners don't, and are guarded instead by the ticket only an admitted /open gives, which the slot
// swaps for its own cookie. A slot refuses anything without a valid ticket or cookie, and a request marked as coming through Funnel.
// The environment file's previews reach the UI's config as previews.slots. Invented folders, ports and people.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { createHost, attachHost, loadConfig, loadDoor, PUBLIC_WORDS, FUNNEL_MARKER } from "../server/host.mjs";
import { previewService } from "../server/preview-service.mjs";
import { PREVIEW_WORDS } from "../server/preview-gateway.mjs";

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
const freePort = async () => { const s = net.createServer(); const p = await listen(s); await new Promise((r) => s.close(r)); return p; };
// A free port that isn't one already handed out: a port freed by freePort can be the next one listen(0) draws, so Studio binds
// a port of its own, never the slot's.
const otherPort = async (taken) => { for (;;) { const p = await freePort(); if (!taken.includes(p)) return p; } };

// A door, as an operator would write one: a cookie s=ada is Ada's sign-in (and e=<seconds>, when there, its exp); anything else goes to
// the sign-in page.
const DOOR = `
  const exp = (req) => { const m = /(?:^|;\\s*)e=(\\d+)(?:;|$)/.exec(String(req.headers.cookie ?? "")); return m ? { exp: Number(m[1]) } : {}; };
  const who = (req) => /(?:^|;\\s*)s=ada(?:;|$)/.test(String(req.headers.cookie ?? "")) ? { person: "ada", email: "ada@example.test", ...exp(req) } : null;
  export default async function install() {
    return { describe: "a test sign-in", admission: {
      http(req, res, next) { const p = who(req); if (p) return next(p); res.writeHead(302, { location: "/sign-in" }); res.end(); },
      upgrade(req, socket, head, next) { const p = who(req); if (p) return next(p); socket.end("HTTP/1.1 401 Unauthorized\\r\\ncontent-length: 0\\r\\n\\r\\n"); },
    } };
  }`;
const SIGNED_IN = { cookie: "s=ada" };

async function world(t) {
  const dir = tmp("preview-door-"), root = fs.realpathSync(tmp("preview-door-work-")), data = tmp("preview-door-data-");
  t.after(() => { for (const d of [dir, root, data]) fs.rmSync(d, { recursive: true, force: true }); });
  const door = path.join(dir, "door.mjs"); fs.writeFileSync(door, DOOR); fs.chmodSync(door, 0o644);
  fs.mkdirSync(path.join(root, "shed")); fs.writeFileSync(path.join(root, "shed", "package.json"), JSON.stringify({ name: "shed-site" }));
  // The team's dev server, running from the work folder.
  const seen = [];
  const dev = http.createServer((req, res) => { seen.push(req.url); res.writeHead(200, { "content-type": "text/plain" }); res.end(`shed ${req.url}`); });
  const devPort = await listen(dev); t.after(() => { dev.closeAllConnections(); dev.close(); });
  const slotPort = await freePort();
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", owner: { name: "Owner" }, person: "owner", writes: false, roots: { work: root }, apps: [], origins: [],
    dataDir: data, door, doorTimeoutMs: 300, frontDoor: "desk", previews: { slots: [{ port: slotPort, origin: `http://127.0.0.1:${slotPort}`, origins: [`http://127.0.0.1:${slotPort}`] }] } };
  const previews = previewService(cfg, { listeners: async () => [{ port: devPort, pid: 1, cwd: path.join(root, "shed"), cmd: "next dev" }],
    git: async () => ({ top: path.join(root, "shed"), branch: "main", repo: "shed", main: path.join(root, "shed") }), everyMs: 0, key: crypto.randomBytes(32) });
  const fetchImpl = async (u) => (String(u).includes("/api/gateway/connections") ? new Response(JSON.stringify({ humans: [{ entityId: "ada", displayName: "Ada" }] })) : new Response("{}", { status: 404 }));
  const h = await createHost(cfg, { fetchImpl, previews });
  const asLocal = (fn) => (req, ...rest) => { req.openrigLocal = true; return fn(req, ...rest); };
  const s = attachHost(http.createServer(), Object.assign(asLocal(h), { upgrade: asLocal(h.upgrade), door: h.door }));
  cfg.port = await new Promise((r) => otherPort([slotPort]).then((p) => s.listen(p, "127.0.0.1", () => r(p))));
  // The slot listeners, started the way the host's main starts them.
  const slots = h.previews.listen(h.previewGuard); await new Promise((r) => setTimeout(r, 30));
  t.after(() => { slots.forEach((x) => { x.closeAllConnections(); x.close(); }); s.closeAllConnections(); s.close(); });
  const studio = `http://127.0.0.1:${cfg.port}`, slot = `http://127.0.0.1:${slotPort}`;
  return { cfg, studio, slot, slotPort, seen, get: (p, headers = {}) => fetch(studio + p, { headers, redirect: "manual" }) };
}

test("behind a door: the list and /open need admission; an admitted /open gives the slot's ticket, and the ticket lets the browser in", async (t) => {
  const w = await world(t);
  for (const p of ["/api/studio/previews", "/api/studio/previews/shed-site/main/open"]) {
    const r = await w.get(p);
    assert.equal(r.status, 302, `${p}: the door's own answer`); assert.equal(r.headers.get("location"), "/sign-in"); await r.body?.cancel();
  }
  const list = await (await w.get("/api/studio/previews", SIGNED_IN)).json();
  assert.deepEqual(list.previews.map((p) => [p.id, p.label, p.state]), [["shed-site/main", "shed-site · main", "running"]]);
  const open = await (await w.get("/api/studio/previews/shed-site/main/open", SIGNED_IN)).json();
  assert.equal(open.ok, true); assert.equal(open.origin, w.slot);
  const enter = await fetch(open.to, { redirect: "manual" });
  assert.equal(enter.status, 303);
  const cookie = (enter.headers.get("set-cookie") ?? "").split(";")[0];
  assert.match(cookie, new RegExp(`^openrig_preview_${w.slotPort}=`));
  assert.equal(await (await fetch(`${w.slot}/page`, { headers: { cookie } })).text(), "shed /page", "the team's dev server, on the slot's own origin");
  assert.equal(w.seen.filter((u) => u !== "/json/version").length, 1);
});

test("behind a door: the slot's cookie ends when the sign-in that opened the preview expires, if that's within 12 hours", async (t) => {
  const w = await world(t);
  const cookieFor = async (headers) => {
    const open = await (await w.get("/api/studio/previews/shed-site/main/open", headers)).json();
    const enter = await fetch(open.to, { redirect: "manual" });
    assert.equal(enter.status, 303);
    return Number(/;\s*Max-Age=(\d+)/.exec(enter.headers.get("set-cookie") ?? "")?.[1]);
  };
  const soon = await cookieFor({ cookie: `s=ada; e=${Math.floor(Date.now() / 1000) + 600}` });
  assert.ok(soon <= 600 && soon >= 590, `Max-Age ${soon}: the ten minutes the sign-in has left`);
  assert.equal(await cookieFor(SIGNED_IN), 12 * 3600, "a sign-in with no exp: 12 hours, as before");
});

test("a slot refuses a request without a valid ticket or cookie, and one marked as coming through Funnel; none reaches the app", async (t) => {
  const w = await world(t);
  // The listener is created on first open; no preview ticket is used for the unauthenticated requests below.
  await w.get("/api/studio/previews/shed-site/main/open", SIGNED_IN);
  const bare = await fetch(`${w.slot}/page`);
  assert.equal(bare.status, 403); assert.match((await bare.text()).replace(/&#39;/g, "'"), new RegExp(PREVIEW_WORDS.enter.replace(/[.']/g, (c) => `\\${c}`)));
  const forged = await fetch(`${w.slot}/_openrig/preview-enter?t=eyJzIjowLCJpZCI6InNoZWQtc2l0ZS9tYWluIiwiZXhwIjo5OTk5OTk5OTk5OTk5fQ.bad`, { redirect: "manual" });
  assert.equal(forged.status, 403, "a forged ticket");
  assert.equal((await fetch(`${w.slot}/page`, { headers: { cookie: `openrig_preview_${w.slotPort}=eyJ9.bad` } })).status, 403, "a forged cookie");
  assert.equal((await fetch(`${w.slot}/page`, { headers: SIGNED_IN })).status, 403, "Studio's own sign-in is not a way into a slot");
  // A good ticket, from an admitted /open: refused all the same when the request came in through Funnel.
  const open = await (await w.get("/api/studio/previews/shed-site/main/open", SIGNED_IN)).json();
  const marked = await fetch(open.to, { redirect: "manual", headers: { [FUNNEL_MARKER]: "true" } });
  assert.equal(marked.status, 403); assert.equal(await marked.text(), PUBLIC_WORDS.api);
  assert.deepEqual(w.seen.filter((u) => u !== "/json/version"), [], "nothing reached the app");
});

test("the UI's config keeps the previews slot list Core writes from the environment file", () => {
  const dir = tmp("preview-cfg-"); const f = path.join(dir, "studio-ui.json");
  const slots = [{ port: 24491, origin: "http://127.0.0.1:24491", origins: ["http://127.0.0.1:24491"] }];
  fs.writeFileSync(f, JSON.stringify({ port: 24440, frontDoor: "desk", previews: { slots } }));
  try {
    assert.deepEqual(loadConfig(f, { HOME: dir }, { log: () => {} }).previews, { slots });
    fs.writeFileSync(f, JSON.stringify({ port: 24440, previews: [24491] }));
    assert.equal(loadConfig(f, { HOME: dir }, { log: () => {} }).previews, null, "anything but an object is no list");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a door can name its sign-in cookies (kept from every preview); anything but a short list of cookie names refuses to start", async (t) => {
  const dir = tmp("preview-door-cookies-"); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Each door is the same fixed module; the names it returns are data in a JSON file beside it, never written into its code.
  const door = (cookies) => { const f = path.join(dir, `d${crypto.randomBytes(4).toString("hex")}.mjs`);
    if (cookies !== undefined) fs.writeFileSync(`${f}.json`, JSON.stringify(cookies));
    fs.writeFileSync(f, `import fs from "node:fs";
const at = new URL(import.meta.url).pathname + ".json";
export default () => ({ admission: { http() {}, upgrade() {} }, ...(fs.existsSync(at) ? { cookies: JSON.parse(fs.readFileSync(at, "utf8")) } : {}) });`); fs.chmodSync(f, 0o644); return f; };
  const check = (f) => f;
  assert.deepEqual((await loadDoor(door(["s", "__Host-sid"]), {}, { check })).cookies, ["s", "__Host-sid"]);
  assert.deepEqual((await loadDoor(door(undefined), {}, { check })).cookies, []);
  for (const bad of ["s", [""], ["a b"], ["s;x"], [1], Array.from({ length: 33 }, (_, i) => `c${i}`)])
    await assert.rejects(loadDoor(door(bad), {}, { check }), /cookies must be a list of up to 32 cookie names/);
});
