// Own computer: the host reports where its Studio answers (studio-reach.mjs), answers
// /.openrig/reach, widens the page's connect-src just enough, and the shell's check (web/shell/reach.mjs) picks the address that proves it's
// THAT computer.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { studioAddresses, studioReach, reachId, REPORT_EVERY_MS } from "../server/studio-reach.mjs";
import { createHost, originsOf, loadConfig } from "../server/host.mjs";
import { reachState, studioMayFetch, shouldCheckQuietly, localNetworkPermission, NOT_REACHABLE, BLOCKED, BLOCKED_PANEL, NOT_ALLOWED_PANEL, TRY_AGAIN, OPEN_TO_CHECK, OLDER_CORE, notReachablePanel, isLocalOnly, localOnlyWords } from "../web/shell/reach.mjs";

const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const SITE = "https://openrig.ai", SITE2 = "https://second.example.test";

// A Core home with installation keys: private ones, plus whatever the test makes open.
function home(t, keys) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "own-reach-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [id, { token, mode = 0o600 }] of Object.entries(keys)) {
    const d = path.join(dir, "network-secrets", id); fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "key.json"), JSON.stringify({ version: 1, token }), { mode }); fs.chmodSync(path.join(d, "key.json"), mode);
  }
  return dir;
}
const inst = (id, account, site = SITE) => ({ id, installationId: account, site, name: null, allowHttp: false, createdAt: "2026-12-04T00:00:00Z" });
const coreOf = (installations, selfHostId = "station-a-pc", bindings = []) => async (p) => p === "/api/network/bindings" ? { status: 200, body: { bindings, installations } }
  : p === "/healthz" ? { status: 200, body: { status: "ok", selfHostId } } : { status: 404, body: null };
function cloud(answer = () => new Response(null, { status: 204 })) {
  const puts = [];
  const fetchImpl = async (url, init) => { puts.push({ url: String(url), method: init.method, auth: init.headers.authorization, type: init.headers["content-type"], redirect: init.redirect, body: JSON.parse(init.body) }); return answer(String(url)); };
  return { puts, fetchImpl };
}

test("the addresses: the host's origins, classified and ordered tailnet, lan, localhost; anything else dropped (one rule)", () => {
  assert.deepEqual(studioAddresses(["http://127.0.0.1:9440", "http://localhost:9440", "https://station-b.example.ts.net", "http://192.168.1.20:9440",
    "https://abc-st.example.test", "http://station-b.local:9440", "http://100.101.102.103:9440", "https://100.101.102.103", "http://10.0.0.4:9440/x", "https://example.com",
    "http://[::1]:9440", "http://172.20.0.2:9440", "http://172.32.0.2:9440", "https://station-b.example.ts.net/"]), [
    { url: "https://station-b.example.ts.net", kind: "tailnet" }, { url: "https://100.101.102.103", kind: "tailnet" },
    { url: "http://192.168.1.20:9440", kind: "lan" }, { url: "http://station-b.local:9440", kind: "lan" }, { url: "http://172.20.0.2:9440", kind: "lan" },
    { url: "http://127.0.0.1:9440", kind: "localhost" },
  ], "a public tunnel, a public name, http on a tailnet, a path, 172.32/12's outside: dropped; a repeat once; at most 6 kept");
  // Today (Core writes no origins): the two loopbacks only.
  assert.deepEqual(studioAddresses(originsOf({ port: 9440, origins: [] })), [{ url: "http://127.0.0.1:9440", kind: "localhost" }, { url: "http://localhost:9440", kind: "localhost" }]);
  // A tailnet origin Core adds later flows through with no change: first.
  assert.deepEqual(studioAddresses(originsOf({ port: 9440, origins: ["https://station-b.example.ts.net"] })).map((a) => a.kind), ["tailnet", "localhost", "localhost"]);
});

test("the reporter: one PUT per installation, with its own key, { instance, addresses } in order; loopback-only today", async (t) => {
  const dir = home(t, { "neti-aaaaaaaaaaaaaaaaaaaa": { token: "key-one-0123456789" }, "neti-bbbbbbbbbbbbbbbbbbbb": { token: "key-two-0123456789" } });
  const { puts, fetchImpl } = cloud(), log = [];
  const r = studioReach({ daemon: coreOf([inst("neti-aaaaaaaaaaaaaaaaaaaa", "inst-one"), inst("neti-bbbbbbbbbbbbbbbbbbbb", "inst-two", SITE2)]), home: dir,
    origins: () => originsOf({ port: 9440, origins: [] }), fetchImpl, log: (l) => log.push(l) });
  const out = await r.report();
  assert.deepEqual(out.map((x) => x.outcome), ["sent", "sent"]);
  assert.deepEqual(puts.map((p) => [p.url, p.method, p.auth]), [[`${SITE}/api/connector/studio`, "PUT", "Bearer key-one-0123456789"], [`${SITE2}/api/connector/studio`, "PUT", "Bearer key-two-0123456789"]]);
  for (const p of puts) {
    assert.equal(p.type, "application/json"); assert.equal(p.redirect, "manual", "the key never follows a redirect");
    assert.deepEqual(p.body, { instance: "station-a-pc", addresses: [{ url: "http://127.0.0.1:9440", kind: "localhost" }, { url: "http://localhost:9440", kind: "localhost" }], client: null }, "no sign-in client: client null, never left out");
  }
  assert.deepEqual(log, [], "nothing said when it worked");
});

test("the reporter sends this Studio's sign-in client id when it has one (the join); none or a malformed one: client null", async (t) => {
  const dir = home(t, { "neti-aaaaaaaaaaaaaaaaaaaa": { token: "key-one-0123456789" } });
  const body = async (client) => {
    const { puts, fetchImpl } = cloud();
    await studioReach({ daemon: coreOf([inst("neti-aaaaaaaaaaaaaaaaaaaa", "inst-one")]), home: dir, origins: () => [], fetchImpl, log: () => {}, ...(client === undefined ? {} : { client: () => client }) }).report();
    return puts[0].body;
  };
  assert.equal((await body("client-0123456789abcdef")).client, "client-0123456789abcdef");
  // None, or not a client id: client: null, so openrig.ai ends an earlier link ; never left out, which would keep it.
  for (const c of [undefined, "", null, "has space", "x".repeat(65), "short", "client.0123456789", "client:0123456789"]) assert.equal((await body(c)).client, null, JSON.stringify(c));
});

test("the reporter: a key other users can read is never used; a failure doesn't throw, is said once, and is tried again", async (t) => {
  const dir = home(t, { "neti-aaaaaaaaaaaaaaaaaaaa": { token: "key-one-0123456789", mode: 0o644 }, "neti-bbbbbbbbbbbbbbbbbbbb": { token: "key-two-0123456789" } });
  let down = true; const log = [];
  const { puts, fetchImpl } = cloud(() => { if (down) throw new TypeError("fetch failed"); return new Response(null, { status: 204 }); });
  const r = studioReach({ daemon: coreOf([inst("neti-aaaaaaaaaaaaaaaaaaaa", "inst-one"), inst("neti-bbbbbbbbbbbbbbbbbbbb", "inst-two")]), home: dir,
    origins: () => ["http://127.0.0.1:9440"], fetchImpl, log: (l) => log.push(l) });
  assert.deepEqual((await r.report()).map((x) => x.outcome), ["no_key", "failed"]);
  assert.deepEqual((await r.report()).map((x) => x.outcome), ["no_key", "failed"]);
  assert.equal(puts.length, 2, "only the private key's installation was ever called");
  assert.ok(puts.every((p) => p.auth === "Bearer key-two-0123456789"));
  assert.equal(log.length, 2, "each problem said once, not at every tick");
  assert.ok(log.every((l) => !l.includes("key-one") && !l.includes("key-two")), "no key in a log line");
  down = false;
  assert.deepEqual((await r.report()).map((x) => x.outcome), ["no_key", "sent"], "the next tick sends");
  // Core down, Cloud refusing, a daemon that throws: never a throw.
  assert.equal(await studioReach({ daemon: async () => ({ status: 503, body: null }), home: dir, origins: () => [], fetchImpl, log: () => {} }).report(), null);
  assert.equal(await studioReach({ daemon: async () => { throw new Error("boom"); }, home: dir, origins: () => [], fetchImpl, log: () => {} }).report(), null);
  const refused = cloud(() => new Response(JSON.stringify({ error: "ended" }), { status: 403 }));
  assert.deepEqual((await studioReach({ daemon: coreOf([inst("neti-bbbbbbbbbbbbbbbbbbbb", "inst-two")]), home: dir, origins: () => [], fetchImpl: refused.fetchImpl, log: () => {} }).report()).map((x) => x.outcome), ["refused"]);
  // No host id from Core yet: nothing sent, said once.
  const quiet = cloud();
  assert.equal(await studioReach({ daemon: coreOf([inst("neti-bbbbbbbbbbbbbbbbbbbb", "inst-two")], null), home: dir, origins: () => [], fetchImpl: quiet.fetchImpl, log: () => {} }).report(), null);
  assert.equal(quiet.puts.length, 0);
});

test("the reporter's triggers: at start, on a config change once started, every 6 h on an unref'd timer", async (t) => {
  const dir = home(t, { "neti-aaaaaaaaaaaaaaaaaaaa": { token: "key-one-0123456789" } });
  const { puts, fetchImpl } = cloud();
  const r = studioReach({ daemon: coreOf([inst("neti-aaaaaaaaaaaaaaaaaaaa", "inst-one")]), home: dir, origins: () => [], fetchImpl, log: () => {}, everyMs: 20, checkMs: 5 });
  r.changed(); await new Promise((res) => setTimeout(res, 5));
  assert.equal(puts.length, 0, "no report before start");
  r.start(); t.after(() => r.stop());
  // Wait for the third report rather than a fixed 70 ms: a 20 ms timer slips under the whole suite's parallel load, though
  // it passes alone. The bound still fails a reporter that never ticks.
  for (const end = Date.now() + 2000; puts.length < 3 && Date.now() < end;) await new Promise((res) => setTimeout(res, 10));
  assert.ok(puts.length >= 3, `at start, then on the timer (${puts.length})`);
  r.stop(); const n = puts.length; r.changed(); await new Promise((res) => setTimeout(res, 5)); assert.equal(puts.length, n, "stopped: nothing more");
  assert.equal(REPORT_EVERY_MS, 6 * 60 * 60_000);
});

test("the reporter sends only what's new: nothing again until something changes or the heartbeat is due; a new enrolment or a failed send goes at the next check", async (t) => {
  const dir = home(t, { "neti-aaaaaaaaaaaaaaaaaaaa": { token: "key-one-0123456789" }, "neti-bbbbbbbbbbbbbbbbbbbb": { token: "key-two-0123456789" } });
  let list = [inst("neti-aaaaaaaaaaaaaaaaaaaa", "inst-one")], clock = 1_000, fail = false;
  const core = (p, ms) => coreOf(list)(p, ms);
  const { puts, fetchImpl: ok } = cloud();
  const fetchImpl = async (u, init) => (fail ? new Response(null, { status: 503 }) : ok(u, init));
  const r = studioReach({ daemon: core, home: dir, origins: () => [], fetchImpl, log: () => {}, now: () => clock });
  await r.report(); assert.equal(puts.length, 1, "the first report");
  await r.report(); clock += 60_000; await r.report(); assert.equal(puts.length, 1, "unchanged: nothing sent again");
  list = [...list, inst("neti-bbbbbbbbbbbbbbbbbbbb", "inst-two")];
  await r.report(); assert.equal(puts.length, 3, "a new enrolment: sent at the next check (one PUT per installation)");
  fail = true; await r.report(); fail = false;   // nothing new, so nothing sent: still 3
  assert.equal(puts.length, 3);
  clock += REPORT_EVERY_MS; fail = true; await r.report(); fail = false;   // the heartbeat is due and fails
  await r.report(); assert.equal(puts.length, 5, "a send that didn't land goes again at the next check");
  await r.report(); assert.equal(puts.length, 5, "then quiet again");
});

// A served desk host, Core faked behind fetchImpl.
async function serve(t, { installations, openrigHome, origins = [], publicOrigins = undefined, reloader = undefined, bindings = [], extra = {}, netName = "Harbor" }) {
  const core = coreOf(installations, "station-a-pc", bindings), puts = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.pathname === "/api/connector/studio" && (init.method ?? "GET") === "GET") return new Response(JSON.stringify({ network: { id: "net1", name: netName } }), { status: 200 });
    if (u.pathname === "/api/connector/studio") { puts.push({ url: u.href, auth: init.headers?.authorization, body: JSON.parse(init.body) }); return new Response(null, { status: 204 }); }
    const a = await core(u.pathname); return new Response(JSON.stringify(a.body), { status: a.status, headers: { "content-type": "application/json" } });
  };
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Desk", lead: null, writes: false, appsRoot: null, roots: {}, origins, ...(publicOrigins ? { publicOrigins } : {}), dataDir: null, openrigHome, paneGeometry: async () => null, ...extra };
  const h = await createHost(cfg, { fetchImpl, ...(reloader ? { reloader } : {}) }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => { h.close(); s.close(); });
  cfg.port = s.address().port;
  return { port: cfg.port, h, puts, get: (p, init = {}) => fetch(`http://127.0.0.1:${cfg.port}${p}`, { redirect: "manual", ...init }) };
}

test("/.openrig/reach?h=: { ok, match } for the one machine the caller names, never a list of ids; any origin, no credentials, never cached", async (t) => {
  const { get, port } = await serve(t, { installations: [inst("neti-aaaaaaaaaaaaaaaaaaaa", "inst-one"), inst("neti-bbbbbbbbbbbbbbbbbbbb", "inst-two", SITE2)], openrigHome: home(t, {}) });
  const r = await get(`/.openrig/reach?h=${sha("inst-two")}`, { headers: { origin: "https://openrig.ai" } });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, match: true });
  // A site that doesn't know a machine's id learns nothing stable. No h, a wrong h, or one that isn't a hash: match false, no ids.
  for (const q of ["", `?h=${sha("inst-three")}`, "?h=inst-one", `?h=${sha("inst-one").toUpperCase()}`, `?h=${sha("inst-one")}x`]) {
    const body = await (await get(`/.openrig/reach${q}`, { headers: { origin: "https://evil.example" } })).text();
    assert.deepEqual(JSON.parse(body), { ok: true, match: false }, q || "no h");
    assert.doesNotMatch(body, /[0-9a-f]{64}/, "no hash in any answer");
  }
  assert.equal(reachId("inst-one"), sha("inst-one"));
  assert.equal(r.headers.get("access-control-allow-origin"), "*");
  assert.equal(r.headers.get("access-control-allow-credentials"), null);
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.equal(r.headers.get("content-type"), "application/json");
  // At its other loopback name too (the Host check admits it); from a Hosted Studio's page as well.
  const other = await fetch(`http://localhost:${port}/.openrig/reach?h=${sha("inst-one")}`, { headers: { origin: "https://abc-st.example.test" } });
  assert.equal(other.status, 200); assert.equal(other.headers.get("access-control-allow-origin"), "*");
  // OPTIONS answers; nothing else does.
  const pre = await get("/.openrig/reach", { method: "OPTIONS", headers: { origin: "https://openrig.ai", "access-control-request-method": "GET" } });
  assert.equal(pre.status, 204); assert.equal(pre.headers.get("access-control-allow-origin"), "*"); assert.equal(pre.headers.get("access-control-allow-methods"), "GET");
  for (const method of ["POST", "PUT", "DELETE"]) assert.equal((await get("/.openrig/reach", { method, headers: { "content-type": "application/json", origin: "https://openrig.ai" } })).status, 405, method);
});

test("/.openrig/reach: an address this Studio doesn't answer at is refused, with no CORS header; no installations matches nothing", async (t) => {
  const { port } = await serve(t, { installations: [inst("neti-aaaaaaaaaaaaaaaaaaaa", "inst-one")], openrigHome: home(t, {}) });
  const r = await new Promise((res) => http.get({ host: "127.0.0.1", port, path: "/.openrig/reach", headers: { host: "evil.example", origin: "https://evil.example" } }, res));
  assert.equal(r.statusCode, 403); assert.equal(r.headers["access-control-allow-origin"], undefined); r.resume();
  const none = await serve(t, { installations: [], openrigHome: home(t, {}) });
  assert.deepEqual(await (await none.get(`/.openrig/reach?h=${sha("inst-one")}`)).json(), { ok: true, match: false });
});

test("the page's CSP: connect-src admits the tailnet and the loopbacks, and nothing broader", async (t) => {
  const { get } = await serve(t, { installations: [], openrigHome: home(t, {}) });
  for (const p of ["/", "/api/studio/info"]) {
    const csp = (await get(p)).headers.get("content-security-policy");
    assert.equal(/connect-src ([^;]*)/.exec(csp)[1], "'self' https://*.ts.net http://127.0.0.1:* http://localhost:*", p);
    assert.equal((csp.match(/\*/g) ?? []).length, 3, "the only wildcards are those three");
  }
});

test("the served host wires the reporter: nothing until it starts with the server; its own origins; again on a config change", async (t) => {
  const dir = home(t, { "neti-aaaaaaaaaaaaaaaaaaaa": { token: "key-one-0123456789" } });
  let changes = 0;
  const { h, puts, port, get } = await serve(t, { installations: [inst("neti-aaaaaaaaaaaaaaaaaaaa", "inst-one")], openrigHome: dir,
    origins: ["https://station-b.example.ts.net"], reloader: () => changes-- > 0 });
  await get("/.openrig/reach");
  assert.equal(puts.length, 0, "a host built without a server start reports nothing (tests, and before listen)");
  h.reach.start();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(puts.length, 1);
  assert.deepEqual(puts[0], { url: `${SITE}/api/connector/studio`, auth: "Bearer key-one-0123456789", body: { instance: "station-a-pc",
    addresses: [{ url: "https://station-b.example.ts.net", kind: "tailnet" }, { url: `http://127.0.0.1:${port}`, kind: "localhost" }, { url: `http://localhost:${port}`, kind: "localhost" }], client: null } });
  changes = 1; await get("/.openrig/reach"); await new Promise((r) => setTimeout(r, 30));
  assert.equal(puts.length, 2, "the config reloader applied a change: reported again");
  await get("/.openrig/reach"); await new Promise((r) => setTimeout(r, 30));
  assert.equal(puts.length, 2, "no change, no report");
});

test("an origin Core marks public (publicOrigins: Tailscale Funnel) is never reported, though it's also in origins", async (t) => {
  const FUN = "https://station-b.example.ts.net", SERVE = "https://other.example.ts.net";
  assert.deepEqual(studioAddresses([FUN, SERVE, "http://127.0.0.1:9440"], [FUN]).map((a) => a.url), [SERVE, "http://127.0.0.1:9440"]);
  assert.deepEqual(studioAddresses([FUN], [`${FUN}/`]), [], "the same origin however Core spells it");
  assert.deepEqual(studioAddresses([FUN, SERVE], ["not an origin", null]).map((a) => a.url), [FUN, SERVE], "a public list it can't read hides nothing else");
  // Through the served host: studio-ui.json's publicOrigins reaches the reporter; the PUT carries the rest.
  const dir = home(t, { "neti-aaaaaaaaaaaaaaaaaaaa": { token: "key-one-0123456789" } });
  const { h, puts, port } = await serve(t, { installations: [inst("neti-aaaaaaaaaaaaaaaaaaaa", "inst-one")], openrigHome: dir, origins: [FUN, SERVE], publicOrigins: [FUN] });
  h.reach.start(); await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(puts[0]?.body.addresses.map((a) => a.url), [SERVE, `http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  // loadConfig reads it from studio-ui.json.
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "own-reach-cfg-")); t.after(() => fs.rmSync(cfgDir, { recursive: true, force: true }));
  const file = path.join(cfgDir, "studio-ui.json"); fs.writeFileSync(file, JSON.stringify({ port: 9440, daemon: "http://127.0.0.1:7433", origins: [FUN], publicOrigins: [FUN] }));
  assert.deepEqual(loadConfig(file, {}, { log: () => {} }).publicOrigins, [FUN]);
});

// The shell's check.
test("reachState on Studio's own page: an address its CSP refuses is the person's to open, never 'not reachable'", async () => {
  for (const [url, ok] of [["https://station-b.example.ts.net", true], ["http://127.0.0.1:9440", true], ["http://localhost:9440", true], ["http://192.168.1.20:9440", false],
    ["https://100.101.102.103", false], ["https://localhost:9440", false], ["http://127.0.0.2:9440", false], ["http://[::1]:9440", false], ["not a url", false]]) assert.equal(studioMayFetch({ url, kind: "lan" }), ok, url);
  let called = 0; const none = async () => { called++; throw new TypeError("Failed to fetch"); };
  const IP = { url: "https://100.101.102.103", kind: "tailnet" };
  assert.deepEqual(await reachState([IP, LAN], { id: ID, fetchImpl: none, permissions: perms("granted") }), { state: "open-to-check", url: IP.url });
  assert.equal(called, 0, "nothing the browser would refuse is sent");
  assert.deepEqual(await reachState([IP, LOCAL], { id: ID, fetchImpl: reachAt({ [LOCAL.url]: [ID] }), permissions: perms("granted") }), { state: "reachable", url: LOCAL.url }, "a proof still wins");
});

const perms = (state, names = ["local-network-access"]) => ({ query: async ({ name }) => { if (!names.includes(name)) throw new TypeError(`no ${name}`); return { state }; } });
const ID = "inst-station-b";
const reachAt = (answers) => async (url, init) => {
  const u = new URL(url), a = answers[u.origin];
  assert.equal(u.pathname, "/.openrig/reach");
  assert.equal(init.mode, "cors"); assert.equal(init.credentials, "omit"); assert.equal(init.cache, "no-store");
  assert.equal(init.targetAddressSpace, /localhost|127\.0\.0\.1/.test(u.hostname) ? "loopback" : "local");
  if (a === "hang") return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
  if (!a) throw new TypeError("Failed to fetch");
  assert.match(u.searchParams.get("h") ?? "", /^[0-9a-f]{64}$/, "the page names the machine it's checking");
  return new Response(JSON.stringify({ ok: true, match: a.map(sha).includes(u.searchParams.get("h")) }), { status: 200 });
};
const TAIL = { url: "https://station-b.example.ts.net", kind: "tailnet" }, LAN = { url: "http://192.168.1.20:9440", kind: "lan" }, LOCAL = { url: "http://localhost:9440", kind: "localhost" };

test("reachState: the first address in list order that proves it's THIS computer wins", async () => {
  const fetchImpl = reachAt({ [TAIL.url]: [ID], [LAN.url]: [ID], [LOCAL.url]: [ID] });
  assert.deepEqual(await reachState([TAIL, LAN, LOCAL], { id: ID, fetchImpl, permissions: perms("granted"), mayFetch: () => true }), { state: "reachable", url: TAIL.url });
  const offTailnet = reachAt({ [LAN.url]: [ID], [LOCAL.url]: [ID] });
  assert.deepEqual(await reachState([TAIL, LAN, LOCAL], { id: ID, fetchImpl: offTailnet, permissions: perms("granted"), mayFetch: () => true }), { state: "reachable", url: LAN.url });
  // Slow first answer, but it proves it: order wins, not speed.
  const slowFirst = async (url, init) => { if (url.startsWith(TAIL.url)) await new Promise((r) => setTimeout(r, 30)); return reachAt({ [TAIL.url]: [ID], [LOCAL.url]: [ID] })(url, init); };
  assert.deepEqual(await reachState([TAIL, LOCAL], { id: ID, fetchImpl: slowFirst, permissions: perms("granted") }), { state: "reachable", url: TAIL.url });
});

test("reachState: a localhost that is ANOTHER computer's Studio (the laptop's own) is not this one: unreachable", async () => {
  const fetchImpl = reachAt({ [LOCAL.url]: ["inst-laptop"] });
  assert.deepEqual(await reachState([TAIL, LOCAL], { id: ID, fetchImpl, permissions: perms("granted") }), { state: "unreachable" });
  const bad = async () => new Response("nope", { status: 403 });
  assert.deepEqual(await reachState([LOCAL], { id: ID, fetchImpl: bad, permissions: perms("granted") }), { state: "local-only" }, "localhost alone: it opens only on that computer");
  assert.deepEqual(await reachState([], { id: ID, fetchImpl: bad, permissions: perms("granted") }), { state: "unreachable" }, "reported, none: unreachable");
});

test("reachState: an address that doesn't answer in time is given up on (one cap for all, in parallel)", async (t) => {
  // The fake fetch has no socket keeping Node alive; AbortSignal.timeout's timer is unref'd.
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const fetchImpl = reachAt({ [TAIL.url]: "hang", [LOCAL.url]: "hang" });
  const t0 = Date.now();
  assert.deepEqual(await reachState([TAIL, LOCAL], { id: ID, fetchImpl, permissions: perms("granted"), timeoutMs: 60 }), { state: "unreachable" });
  assert.ok(Date.now() - t0 < 1000, "both checks ran together under the cap");
  const late = reachAt({ [TAIL.url]: "hang", [LOCAL.url]: [ID] });
  assert.deepEqual(await reachState([TAIL, LOCAL], { id: ID, fetchImpl: late, permissions: perms("granted"), timeoutMs: 60 }), { state: "reachable", url: LOCAL.url });
});

test("reachState: blocked when the browser's local network permission is denied; open-to-check for a LAN http address it can't check", async () => {
  let called = 0; const counting = async () => { called++; throw new TypeError("Failed to fetch"); };
  assert.deepEqual(await reachState([TAIL, LOCAL], { id: ID, fetchImpl: counting, permissions: perms("denied") }), { state: "blocked" });
  assert.equal(called, 0, "no request the browser has already refused");
  // Split names (local-network / loopback-network): loopback allowed proves it; the local one denied doesn't hide that.
  const split = { query: async ({ name }) => ({ "local-network": { state: "denied" }, "loopback-network": { state: "granted" } })[name] ?? Promise.reject(new TypeError(name)) };
  assert.deepEqual(await reachState([TAIL, LOCAL], { id: ID, fetchImpl: reachAt({ [LOCAL.url]: [ID] }), permissions: split }), { state: "reachable", url: LOCAL.url });
  assert.deepEqual(await reachState([TAIL, LOCAL], { id: ID, fetchImpl: reachAt({}), permissions: split }), { state: "blocked" });
  // Firefox/Safari (no Local Network Access), an https page: a LAN http address can't be checked; offered to open.
  const noLna = { query: async ({ name }) => { throw new TypeError(name); } };
  const any = () => true;   // a page whose CSP admits a LAN address (openrig.ai's may); Studio's own is studioMayFetch (below)
  assert.deepEqual(await reachState([TAIL, LAN, LOCAL], { id: ID, fetchImpl: reachAt({}), permissions: noLna, protocol: "https:", mayFetch: any }), { state: "open-to-check", url: LAN.url });
  assert.deepEqual(await reachState([TAIL, LAN, LOCAL], { id: ID, fetchImpl: reachAt({ [LOCAL.url]: [ID] }), permissions: noLna, protocol: "https:", mayFetch: any }), { state: "reachable", url: LOCAL.url }, "a proof still wins");
  assert.deepEqual(await reachState([LAN], { id: ID, fetchImpl: reachAt({}), permissions: noLna, protocol: "http:", mayFetch: any }), { state: "unreachable" }, "from an http page it was checked");
  assert.deepEqual(await reachState([LAN], { id: ID, fetchImpl: reachAt({ [LAN.url]: [ID] }), permissions: perms("prompt"), protocol: "https:", mayFetch: any }), { state: "reachable", url: LAN.url }, "with LNA it's checked");
  // No Web Crypto (a plain-http LAN page): no proof possible; the person opens it.
  assert.deepEqual(await reachState([TAIL, LOCAL], { id: ID, fetchImpl: reachAt({}), permissions: perms("granted"), digest: async () => null }), { state: "open-to-check", url: TAIL.url });
});

test("reachState 1.17.0: not-allowed when the check fails and the permission still reads 'prompt' after it (the browser wasn't answered)", async () => {
  // A permission that reads one state before the check and another after it: the browser asked during the fetch.
  const turns = (before, after) => { let fetched = false;
    return { perms: { query: async ({ name }) => { if (name !== "local-network-access") throw new TypeError(name); return { state: fetched ? after : before }; } },
      fetchImpl: async () => { fetched = true; throw new TypeError("Failed to fetch"); } }; };
  const still = turns("prompt", "prompt");
  assert.deepEqual(await reachState([TAIL, LOCAL], { id: ID, fetchImpl: still.fetchImpl, permissions: still.perms }), { state: "not-allowed" });
  const allowed = turns("prompt", "granted");
  assert.deepEqual(await reachState([TAIL, LOCAL], { id: ID, fetchImpl: allowed.fetchImpl, permissions: allowed.perms }), { state: "unreachable" }, "allowed, and still no answer: not reachable");
  const refused = turns("prompt", "denied");
  assert.deepEqual(await reachState([TAIL, LOCAL], { id: ID, fetchImpl: refused.fetchImpl, permissions: refused.perms }), { state: "blocked" }, "refused during the check: blocked");
  const ok = turns("prompt", "granted");
  assert.deepEqual(await reachState([LOCAL], { id: ID, fetchImpl: reachAt({ [LOCAL.url]: [ID] }), permissions: ok.perms }), { state: "reachable", url: LOCAL.url }, "a proof wins");
  // Only an address that was checked counts: one this page can't fetch (studioMayFetch) stays the person's to open.
  const lan = turns("prompt", "prompt");
  assert.deepEqual(await reachState([LAN], { id: ID, fetchImpl: lan.fetchImpl, permissions: lan.perms }), { state: "open-to-check", url: LAN.url });
  assert.equal(NOT_ALLOWED_PANEL, "This browser hasn't been allowed to reach devices on your network. If you're on that computer, choose Try again and allow it when your browser asks.");
});

test("a denial during a failed check wins over another unanswered address space", async () => {
  for (const refused of ["local-network", "loopback-network"]) {
    let fetched = false;
    const permissions = { query: async ({ name }) => {
      if (!["local-network", "loopback-network"].includes(name)) throw new TypeError(name);
      return { state: fetched && name === refused ? "denied" : "prompt" };
    } };
    const result = await reachState([TAIL, LOCAL], { id: ID, permissions,
      fetchImpl: async () => { fetched = true; throw new TypeError("Failed to fetch"); } });
    assert.deepEqual(result, { state: "blocked" }, `${refused} was explicitly refused during the check`);
  }
});

test("reachState: an older Core (addresses null) is 'older'; the words are Studio's", async () => {
  assert.deepEqual(await reachState(null, { id: ID, fetchImpl: async () => { throw new Error("never"); }, permissions: null }), { state: "older" });
  assert.deepEqual(await reachState(undefined, { id: ID }), { state: "older" });
  assert.equal(NOT_REACHABLE, "your computer · not reachable from here");
  assert.equal(BLOCKED, "your computer · blocked by this browser");
  assert.equal(BLOCKED_PANEL, "This browser is stopping this site from reaching your computer. In the browser's settings for this site, allow local network access, then try again.");
  assert.equal(TRY_AGAIN, "Try again");
  assert.equal(OPEN_TO_CHECK, "your computer · open it to check");
  assert.equal(OLDER_CORE, "Open Studio on that computer. Newer versions of OpenRig let you open it from here.");
  assert.equal(notReachablePanel("Station B"), "Station B's Studio isn't reachable from this device. Open it on that computer, or connect this device to the same tailnet.");
});

test("shouldCheckQuietly: only when local network access is already granted (never a prompt because a list opened)", async () => {
  assert.equal(await shouldCheckQuietly(perms("granted")), true);
  assert.equal(await shouldCheckQuietly(perms("prompt")), false);
  assert.equal(await shouldCheckQuietly(perms("denied")), false);
  assert.equal(await shouldCheckQuietly({ query: async () => { throw new TypeError("unknown"); } }), false, "no LNA: on click");
  assert.equal(await shouldCheckQuietly(null), false);
  const half = { query: async ({ name }) => ({ "local-network": { state: "granted" }, "loopback-network": { state: "prompt" } })[name] ?? Promise.reject(new TypeError(name)) };
  assert.equal(await shouldCheckQuietly(half), false, "a loopback check could still prompt");
  assert.equal(await localNetworkPermission(perms("granted", ["local-network"]), "loopback"), "unsupported", "loopback isn't asked under the local name");
});

// A seat binding of an enrollment, as Core lists it: 'active' while connected there.
const bound = (installationId, state = "active") => ({ id: `nb-${installationId.slice(-4)}-${state}`, installationId, state });
test("a self-hosted Studio's networks: each enrollment named by openrig.ai with its own key, connected while a binding is active; kept", async (t) => {
  const A = "neti-aaaaaaaaaaaaaaaaaaaa", B = "neti-bbbbbbbbbbbbbbbbbbbb";
  const dir = home(t, { [A]: { token: "key-one-0123456789" }, [B]: { token: "key-two-0123456789" } });
  let answer = (u) => new Response(JSON.stringify({ network: { id: "n", name: u.startsWith(SITE2) ? "Rosa  lab" : " Harbor " } }), { status: 200 }), asked = [], clock = 1_000;
  const fetchImpl = async (url, init) => { asked.push({ url: String(url), auth: init.headers.authorization }); return answer(String(url)); };
  const one = studioReach({ daemon: coreOf([inst(A, "inst-one")], "station-a-pc", [bound(A)]), home: dir, origins: () => [], fetchImpl, now: () => clock });
  assert.deepEqual(await one.network(clock), { known: true, none: false, networks: [{ id: A, name: "Harbor", site: new URL(SITE).host, connected: true }] });
  assert.deepEqual(asked, [{ url: `${SITE}/api/connector/studio?instance=station-a-pc`, auth: "Bearer key-one-0123456789" }]);
  assert.equal((await one.network(clock + 60_000)).networks[0].name, "Harbor"); assert.equal(asked.length, 1, "kept, not asked again");
  answer = () => new Response("down", { status: 503 });
  assert.deepEqual((await one.network(clock + 11 * 60_000)).networks[0], { id: A, name: "Harbor", site: new URL(SITE).host, connected: true }, "an outage keeps the name it learned; still bound here");
  answer = () => new Response(JSON.stringify({ error: "ended" }), { status: 403 });
  assert.deepEqual((await one.network(clock + 22 * 60_000)).networks[0], { id: A, name: "Harbor", site: new URL(SITE).host, connected: false }, "ended there: not connected, its name kept");
  // Joined two, neither bound here (home lane): both listed, not connected; names as openrig.ai gives them.
  answer = (u) => new Response(JSON.stringify({ network: { name: u.startsWith(SITE2) ? "Rosa  lab" : "Harbor" } }), { status: 200 });
  const two = studioReach({ daemon: coreOf([inst(A, "inst-one"), inst(B, "inst-two", SITE2)], "station-a-pc", [bound(A, "revoked")]), home: dir, origins: () => [], fetchImpl });
  assert.deepEqual((await two.network()).networks.map((n) => [n.name, n.connected]), [["Harbor", false], ["Rosa lab", false]]);
  // Never enrolled: none, and openrig.ai isn't asked. Core not answering: unknown.
  const none = studioReach({ daemon: coreOf([]), home: dir, origins: () => [], fetchImpl });
  asked = []; assert.deepEqual(await none.network(), { known: true, none: true }); assert.equal(asked.length, 0);
  const silent = studioReach({ daemon: async () => ({ status: 0, body: null }), home: dir, origins: () => [], fetchImpl });
  assert.deepEqual(await silent.network(), { known: false });
});

test("cold start with openrig.ai out of reach: the last answer kept on this computer, stale, as of then; never known: not connected", async (t) => {
  const A = "neti-aaaaaaaaaaaaaaaaaaaa", dir = home(t, { [A]: { token: "key-one-0123456789" } }), keepFile = path.join(dir, "studio-data", "networks.json");
  const up = async () => new Response(JSON.stringify({ network: { name: "Harbor" } }), { status: 200 }), down = async () => { throw new TypeError("fetch failed"); };
  const core = coreOf([inst(A, "inst-one")], "station-a-pc", [bound(A)]);
  // A first run reaches openrig.ai: its answer is kept, this user's only.
  const first = studioReach({ daemon: core, home: dir, origins: () => [], fetchImpl: up, keepFile });
  assert.deepEqual((await first.network(5_000)).networks, [{ id: A, name: "Harbor", site: new URL(SITE).host, connected: true }]);
  assert.equal(fs.statSync(keepFile).mode & 0o077, 0, "kept file: this user's only");
  // A restart with openrig.ai out of reach: the kept name and state, stale, as of the first answer.
  const cold = studioReach({ daemon: core, home: dir, origins: () => [], fetchImpl: down, keepFile });
  assert.deepEqual(await cold.network(9_000), { known: true, none: false, networks: [{ id: A, name: "Harbor", site: new URL(SITE).host, connected: true }], stale: true, asOf: 5_000 });
  // While it stays out of reach: page loads that arrive together share one read, and a minute passes before the sites are asked again
  // (each ask can wait 10 s).
  let tries = 0; const counting = async () => { tries++; throw new TypeError("fetch failed"); };
  const busy = studioReach({ daemon: core, home: dir, origins: () => [], fetchImpl: counting, keepFile });
  await Promise.all([busy.network(20_000), busy.network(20_000), busy.network(20_000)]);
  assert.equal(tries, 1, "three page loads together: one ask");
  await busy.network(20_000 + 59_000); assert.equal(tries, 1, "within the minute: no ask");
  await busy.network(20_000 + 66_000); assert.equal(tries, 2, "after it (and past Core's 5 s recheck): asked again");
  // Core not answering either at a cold start: still the kept answer, never unknown.
  const quiet = studioReach({ daemon: async () => ({ status: 0, body: null }), home: dir, origins: () => [], fetchImpl: down, keepFile });
  assert.deepEqual(await quiet.network(), { known: true, none: false, networks: [{ id: A, name: "Harbor", site: new URL(SITE).host, connected: true }], stale: true, asOf: 5_000 });
  // Never known (no kept answer) and out of reach: listed, not connected, stale with no time.
  const fresh = studioReach({ daemon: core, home: dir, origins: () => [], fetchImpl: down, keepFile: path.join(dir, "none", "networks.json") });
  assert.deepEqual(await fresh.network(), { known: true, none: false, networks: [{ id: A, name: "", site: new URL(SITE).host, connected: false }], stale: true, asOf: null });
});

test("a hosted Studio (no desk mode, an account link) also names its networks from Core's enrollment; an unnamed one is marked", async (t) => {
  const A = "neti-aaaaaaaaaaaaaaaaaaaa", dir = home(t, { [A]: { token: "key-one-0123456789" } });
  const hosted = { account: { href: "https://app.openrig.ai/account?n=net1" } };   // an account link: the old rule skipped these
  const on = await serve(t, { installations: [inst(A, "inst-one")], bindings: [bound(A)], openrigHome: dir, extra: hosted });
  const i = await (await on.get("/api/studio/info")).json();
  assert.deepEqual(i.networks?.map((n) => [n.name, n.connected]), [["Harbor", true]], "hosted: the same enrollment path, no box network block");
  const blank = await serve(t, { installations: [inst(A, "inst-one")], bindings: [bound(A)], openrigHome: dir, extra: hosted, netName: "" });
  const j = await (await blank.get("/api/studio/info")).json();
  assert.deepEqual(j.networks?.map((n) => [n.name, n.connected, n.unnamed === true]), [["", true, true]], "answered with no name: unnamed (the page says Your network)");
});

test("a new enrollment or a seat connecting shows within seconds, not after the 10-minute answer (Core re-read, openrig.ai re-asked on a change)", async (t) => {
  const A = "neti-aaaaaaaaaaaaaaaaaaaa", dir = home(t, { [A]: { token: "key-one-0123456789" } });
  let installs = [], binds = [], asked = 0;
  const daemon = async (p) => p === "/api/network/bindings" ? { status: 200, body: { bindings: binds, installations: installs } } : p === "/healthz" ? { status: 200, body: { selfHostId: "station-a-pc" } } : { status: 404, body: null };
  const fetchImpl = async () => { asked++; return new Response(JSON.stringify({ network: { name: "Harbor" } }), { status: 200 }); };
  const r = studioReach({ daemon, home: dir, origins: () => [], fetchImpl });
  assert.deepEqual(await r.network(1_000), { known: true, none: true });
  installs = [inst(A, "inst-one")];
  assert.deepEqual(await r.network(2_000), { known: true, none: true }, "within Core's 5 s recheck: the same answer");
  assert.deepEqual((await r.network(7_000)).networks?.map((n) => [n.name, n.connected]), [["Harbor", false]], "enrolled: seen at the next recheck, not after ten minutes");
  assert.equal(asked, 1);
  await r.network(13_000); assert.equal(asked, 1, "nothing changed in Core: openrig.ai isn't asked again");
  binds = [bound(A)];
  assert.deepEqual((await r.network(19_000)).networks?.map((n) => [n.name, n.connected]), [["Harbor", true]], "a seat connected: Connected at the next recheck");
  assert.equal(asked, 2, "a change in Core's bindings asks openrig.ai again");
});

test("served: a self-hosted Studio's info lists its networks, connected first; never enrolled says none", async (t) => {
  const A = "neti-aaaaaaaaaaaaaaaaaaaa", B = "neti-bbbbbbbbbbbbbbbbbbbb";
  const dir = home(t, { [A]: { token: "key-one-0123456789" }, [B]: { token: "key-two-0123456789" } });
  const on = await serve(t, { installations: [inst(A, "inst-one"), inst(B, "inst-two", SITE2)], bindings: [bound(B)], openrigHome: dir });
  const i = await (await on.get("/api/studio/info")).json();
  assert.equal(i.network, true); assert.equal(i.networkUnknown, undefined); assert.equal(i.networkName, undefined, "the page names it from the list");
  assert.deepEqual(i.networks.map((n) => [n.id, n.connected]), [[B, true], [A, false]], "connected first: a stale enrollment never crowds the one in use");
  const off = await serve(t, { installations: [], openrigHome: dir });
  const j = await (await off.get("/api/studio/info")).json();
  assert.equal(j.network, undefined); assert.equal(j.networks, undefined); assert.equal(j.networkUnknown, undefined, "known: enrolled nowhere");
});

test("reachState 1.33.0: a computer that reports only localhost (Studio's default) and doesn't prove is 'local-only', with words that say where it opens", async () => {
  const bad = async () => new Response("nope", { status: 403 });
  const LOOP = { url: "http://127.0.0.1:9440", kind: "localhost" };
  assert.equal(isLocalOnly([LOCAL, LOOP]), true); assert.equal(isLocalOnly([TAIL, LOCAL]), false); assert.equal(isLocalOnly([]), false); assert.equal(isLocalOnly(null), false);
  assert.deepEqual(await reachState([LOCAL, LOOP], { id: ID, fetchImpl: bad, permissions: perms("granted") }), { state: "local-only" });
  // Proven still wins: the person IS at that computer.
  assert.deepEqual(await reachState([LOCAL], { id: ID, fetchImpl: reachAt({ [LOCAL.url]: [ID] }), permissions: perms("granted") }), { state: "reachable", url: LOCAL.url });
  // A browser that wasn't asked, or was refused, keeps its own answer: those panels say what to do in the browser.
  assert.deepEqual(await reachState([LOCAL], { id: ID, fetchImpl: bad, permissions: perms("denied") }), { state: "blocked" });
  // Another kind beside localhost is not local-only.
  assert.deepEqual(await reachState([LAN, LOCAL], { id: ID, fetchImpl: bad, permissions: perms("granted"), mayFetch: () => true }), { state: "unreachable" });
  const w = localOnlyWords("Station B");
  assert.equal(w.works, "This works on Station B itself. To open it from another computer, add Station B to your tailnet.");
  assert.equal(w.failed, "Station B's Studio didn't open from this browser. It opens only on Station B itself.");
  assert.equal(w.tailnet, "To open it from another computer, add Station B to your tailnet.");
  assert.equal(w.title, "Works on Station B itself.");
});
