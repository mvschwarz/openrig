// An app this Studio frames can ask the Studio SDK who it's being shown to (GET /api/context). The SDK reads that from one header the
// host sets on every request it passes to the SDK: the person this request acts as (actorOf: the configured person, else Core's only
// person), never the "Viewing as" pick (a view), and never anything the browser sent. With no one to name, the header is absent.
// It names; it grants nothing.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHost, attachHost, PERSON_HEADER, PERSON_ID_MAX } from "../server/host.mjs";

let peopleReads = 0;
const people = (list) => async (u) => {
  if (!String(u).includes("/api/gateway/connections")) return new Response("{}", { status: 404 });
  peopleReads++;
  return list === "hang" ? new Promise(() => {}) : Response.json({ humans: list });
};

async function host(t, humans, extra = {}) {
  const seen = [];
  const sdk = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, person: req.headers[PERSON_HEADER] ?? null });
    // A board read answers with its marks (none), as the runtime's GET /api/annotations does; anything else with an empty answer.
    res.writeHead(200, { "content-type": "application/json" }); res.end(req.method === "GET" && req.url.startsWith("/api/annotations") ? '{"records":[]}' : "{}");
  });
  await new Promise((r) => sdk.listen(0, "127.0.0.1", r)); t.after(() => sdk.close());
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Harbor", lead: null, owner: { name: "Owner" }, writes: false, appsRoot: null,
    roots: {}, origins: [], dataDir: null, sdkRuntime: `http://127.0.0.1:${sdk.address().port}`, ...extra };
  const h = await createHost(cfg, { fetchImpl: people(humans) }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const get = async (p, headers = {}) => { await fetch(`http://127.0.0.1:${cfg.port}${p}`, { headers }); const x = seen.at(-1); return x && { url: x.url, person: x.person }; };
  const post = async (p, body) => (await fetch(`http://127.0.0.1:${cfg.port}${p}`, { method: "POST",
    headers: { "content-type": "application/json", origin: `http://127.0.0.1:${cfg.port}` }, body: JSON.stringify(body) })).status;
  return { get, post, seen };
}

test("the header's name is the one Core starts the SDK with", () => {
  assert.equal(PERSON_HEADER, "x-openrig-person");
});

test("Core's only person is named on every request to the SDK, whatever the browser sends", async (t) => {
  const h = await host(t, [{ entityId: "owner", displayName: "jdoe", address: "owner@external" }], { apps: [{ id: "observatory", name: "Observatory", frame: "/surfaces/observatory.html" }] });
  assert.deepEqual(await h.get("/api/context"), { url: "/api/context", person: "owner" });
  assert.deepEqual(await h.get("/api/context", { [PERSON_HEADER]: "someone-else" }), { url: "/api/context", person: "owner" }, "a browser's copy never passes");
  // The "Viewing as" pick is a view of someone else's queue, never who is looking.
  assert.deepEqual(await h.get("/api/context", { cookie: "studio_person=sam" }), { url: "/api/context", person: "owner" });
  // An app's page and its assets never read who's looking (only its API reads do), so they never wait on the people read for it.
  assert.deepEqual(await h.get("/surfaces/observatory.html"), { url: "/surfaces/observatory.html", person: null });
});

test("the configured person stands for this port's owner; several people and none configured names no one", async (t) => {
  const two = [{ entityId: "owner", displayName: "jdoe" }, { entityId: "sam", displayName: "Sam" }];
  assert.equal((await (await host(t, two, { person: "sam" })).get("/api/context")).person, "sam");
  const none = await host(t, two);
  assert.equal((await none.get("/api/context")).person, null, "nobody assumed");
  assert.equal((await none.get("/api/context", { [PERSON_HEADER]: "owner" })).person, null, "and a browser can't fill the gap");
});

test("an id that isn't plain ASCII is sent percent-encoded (header values are bytes)", async (t) => {
  const h = await host(t, [{ entityId: "renée", displayName: "Renée" }]);
  assert.equal((await h.get("/api/context")).person, "ren%C3%A9e");
});

// The fake's people read never settles: with a timeout, a host that waited on it fails here instead of hanging the run.
test("an app's request never waits on Core's people read: a hung read sends it on at once, naming no one yet; a configured person reads nothing", { timeout: 5000 }, async (t) => {
  const hung = await host(t, "hang");
  const t0 = Date.now();
  assert.deepEqual(await hung.get("/api/context"), { url: "/api/context", person: null });
  assert.ok(Date.now() - t0 < 1000, `waited ${Date.now() - t0} ms on the people read`);
  // A configured person stands while Core's list can't be read (unknown, not gone), within the same bound.
  const configured = await host(t, "hang", { person: "sam" });
  const t1 = Date.now();
  assert.equal((await configured.get("/api/context")).person, "sam");
  assert.ok(Date.now() - t1 < 1000, `waited ${Date.now() - t1} ms`);
});

test("a configured person Core no longer lists is no one, as actorOf decides (configGone); one it lists is named", async (t) => {
  assert.equal((await (await host(t, [{ entityId: "rosa", displayName: "Rosa" }], { person: "sam" })).get("/api/context")).person, null);
  assert.equal((await (await host(t, [{ entityId: "rosa", displayName: "Rosa" }, { entityId: "sam", displayName: "Sam" }], { person: "sam" })).get("/api/context")).person, "sam");
});

test("an id longer than the one bound for a Core person id is never sent: it names no one; one at the bound is named", async (t) => {
  assert.equal(PERSON_ID_MAX, 160);
  const at = "a".repeat(PERSON_ID_MAX), over = "a".repeat(PERSON_ID_MAX + 1);
  assert.equal((await (await host(t, [{ entityId: at, displayName: "At the bound" }])).get("/api/context")).person, at);
  assert.equal((await (await host(t, [{ entityId: over, displayName: "Over it" }])).get("/api/context")).person, null);
});

// Behind a door the app is shown to the person the door admitted, as actorOf acts: its registered person, never the configured one;
// an admitted principal who isn't a registered person names no one.
async function doorHost(t, principal, humans, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-viewer-door-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seen = [];
  const sdk = http.createServer((req, res) => { seen.push(req.headers[PERSON_HEADER] ?? null); res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
  await new Promise((r) => sdk.listen(0, "127.0.0.1", r)); t.after(() => { sdk.closeAllConnections?.(); sdk.close(); });
  const door = path.join(dir, "door.mjs");
  fs.writeFileSync(door, `export default () => ({ admission: { http(req, res, next) { if (req.headers.cookie === "s=in") return next(${JSON.stringify(principal)}); res.writeHead(403).end(); },
    upgrade(req, socket, head, next) { socket.destroy(); } } });\n`);
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", owner: { name: "Owner" }, writes: false, roots: {}, apps: [], origins: [],
    sdkRuntime: `http://127.0.0.1:${sdk.address().port}`, door, ...extra };
  const h = await createHost(cfg, { fetchImpl: people(humans) }); t.after(() => h.close?.());
  const local = (fn) => (req, ...args) => { req.openrigLocal = true; return fn(req, ...args); };
  const s = attachHost(http.createServer(), Object.assign(local(h), { upgrade: local(h.upgrade), door: h.door }));
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => { s.closeAllConnections?.(); s.close(); }); cfg.port = s.address().port;
  return async () => { const r = await fetch(`http://127.0.0.1:${s.address().port}/api/context`, { headers: { cookie: "s=in" }, redirect: "manual" }); return [r.status, seen.at(-1)]; };
}

test("behind a door: the admitted registered person, never the configured one; an admitted principal who isn't a person here names no one", async (t) => {
  const listed = [{ entityId: "ada", displayName: "Ada" }, { entityId: "owner", displayName: "Owner" }];
  assert.deepEqual(await (await doorHost(t, { person: "ada" }, listed, { person: "owner" }))(), [200, "ada"]);
  assert.deepEqual(await (await doorHost(t, { person: "unregistered" }, listed, { person: "owner" }))(), [200, null]);
  // By email, when the principal gives no person: the registered person whose email it is.
  assert.deepEqual(await (await doorHost(t, { email: "Ada@Example.test" }, [{ entityId: "ada", displayName: "Ada", email: "ada@example.test" }], { person: "owner" }))(), [200, "ada"]);
});

test("once the people read has answered, later requests use what it said without asking again", async (t) => {
  const h = await host(t, [{ entityId: "owner", displayName: "jdoe" }]);
  assert.equal((await h.get("/api/context")).person, "owner");
  const before = peopleReads;
  for (let i = 0; i < 5; i++) await h.get("/api/context");
  assert.ok(peopleReads - before <= 1, `${peopleReads - before} people reads for five app requests`);
});


// A page's marks save (POST /api/annotations with what the page last read) is merged here, in its board's turn, with its own requests to the
// runtime: the board read and the write. Both name who the page is shown to, as every app API request does, so the runtime records the
// marks as that person's; a save without a base goes straight through, naming them too.
test("a page's marks save names who it's shown to on the board read and the write, and on a save passed straight through", async (t) => {
  const h = await host(t, [{ entityId: "owner", displayName: "jdoe" }], { writes: true });
  const from = h.seen.length;
  assert.equal(await h.post("/api/annotations", { scope: "notes", base: [], records: [{ id: "m1", note: "mine" }] }), 200);
  const merged = h.seen.slice(from).filter((x) => x.url.startsWith("/api/annotations"));
  assert.deepEqual(merged.map((x) => [x.method, x.person]), [["GET", "owner"], ["POST", "owner"]]);
  const at = h.seen.length;
  assert.equal(await h.post("/api/annotations", { scope: "notes", records: [] }), 200);
  assert.deepEqual(h.seen.slice(at).map((x) => [x.method, x.person]), [["POST", "owner"]], "no base: passed straight through, still named");
});
