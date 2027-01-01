// "Open in Herdr". The SDK's /team/ (Herdr in the browser) reached through this host, same origin: the page and its socket only
// where this host reaches the SDK directly; otherwise neither, said plainly.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { createHost, herdrForwarded, SDK_PATH, teamUpgrade, terminalLayout } from "../server/host.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("herdrForwarded: a direct apps runtime, not the shared sign-in", () => {
  assert.equal(herdrForwarded({ sdkRuntime: "http://127.0.0.1:9" }), true);
  assert.equal(herdrForwarded({ sdkRuntime: "http://127.0.0.1:9", frontDoor: "access" }), true);
  assert.equal(herdrForwarded({ sdkRuntime: null }), false);
  assert.ok(SDK_PATH.test("/team/") && SDK_PATH.test("/team/ws") && SDK_PATH.test("/team/token"));
  assert.ok(!SDK_PATH.test("/teams/") && !SDK_PATH.test("/team"));
});

const AGENTS = [{ key: "agent-aaa", seat: "team-lead@team", runtime: "claude-code", available: true, conversation: "c1", state: "running" }];
const chat = { handle: async (req, verb) => (req.viewer?.owner && verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }] : [403, {}]) };

// An apps runtime stand-in: answers /team/ pages over HTTP and records /team/ws upgrades (answering 101).
async function world(t, extra = {}) {
  const seen = { http: [], ws: [] };
  const sdk = http.createServer((req, res) => { seen.http.push(req.url); res.writeHead(200, { "content-type": "text/html" }); res.end("<title>Herdr</title>"); });
  sdk.on("upgrade", (req, socket) => { seen.ws.push({ url: req.url, origin: req.headers.origin, assertion: req.headers["x-forwarded-email"] ?? null, cookie: req.headers.cookie ?? null });
    socket.end("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n"); });
  await new Promise((r) => sdk.listen(0, "127.0.0.1", r)); t.after(() => sdk.close());
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "W", lead: "team-lead@team", customer: "maya@team", owner: { name: "Maya" }, writes: false, appsRoot: null, roots: {},
    origins: [], terminalWs: true, paneGeometry: async () => null, sdkRuntime: `http://127.0.0.1:${sdk.address().port}`, ...extra };
  const h = await createHost(cfg, { boxChat: chat }); const s = http.createServer(h); s.on("upgrade", h.upgrade);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const up = (path, headers = {}) => new Promise((ok) => {
    const c = net.connect(cfg.port, "127.0.0.1", () => c.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${cfg.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${Object.entries({ Origin: `http://127.0.0.1:${cfg.port}`, ...headers }).filter(([, v]) => v !== null).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n`));
    let b = ""; c.on("data", (d) => { b += d; if (b.includes("\r\n\r\n")) { ok(b.split("\r\n")[0]); c.destroy(); } }); c.on("error", () => ok("error"));
  });
  const get = async (p) => { const r = await fetch(`http://127.0.0.1:${cfg.port}${p}`); return { status: r.status, door: r.headers.get("x-openrig-refused"), text: await r.text() }; };
  return { up, get, seen, cfg };
}

test("direct runtime: /team/ and its socket reach the SDK, same origin, with the browser's Origin and no cookie", async (t) => {
  const w = await world(t);
  const page = await w.get("/team/");
  assert.equal(page.status, 200); assert.match(page.text, /Herdr/); assert.deepEqual(w.seen.http, ["/team/"]);
  assert.match(await w.up("/team/ws", { Cookie: "orc_person=secret" }), /101/);
  assert.deepEqual(w.seen.ws, [{ url: "/team/ws", origin: `http://127.0.0.1:${w.cfg.port}`, assertion: null, cookie: null }]);
});

test("the socket is refused cross-origin, without an Origin, and on any other path", async (t) => {
  const w = await world(t);
  assert.match(await w.up("/team/ws", { Origin: "https://evil.example" }), /403/);
  assert.match(await w.up("/team/ws", { Origin: null }), /403/);
  assert.match(await w.up("/team/ws/x"), /404/);
  assert.equal(w.seen.ws.length, 0);
});

test("a viewer the host didn't admit gets 403 on /team/ws and never reaches the SDK", async (t) => {
  const seen = [];
  const sdk = http.createServer(); sdk.on("upgrade", (req, socket) => { seen.push(req.url); socket.end("HTTP/1.1 101 Switching Protocols\r\n\r\n"); });
  await new Promise((r) => sdk.listen(0, "127.0.0.1", r)); t.after(() => sdk.close());
  const cfg = { port: 0, origins: [], sdkRuntime: `http://127.0.0.1:${sdk.address().port}`, owner: { name: "Maya" } };
  const team = teamUpgrade(cfg, net.connect, () => ({ owner: false, name: "Sam" }));
  const s = http.createServer(); s.on("upgrade", team);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const line = await new Promise((ok) => {
    const c = net.connect(cfg.port, "127.0.0.1", () => c.write(`GET /team/ws HTTP/1.1\r\nHost: 127.0.0.1:${cfg.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nOrigin: http://127.0.0.1:${cfg.port}\r\n\r\n`));
    let b = ""; c.on("data", (d) => { b += d; if (b.includes("\r\n\r\n")) { ok(b.split("\r\n")[0]); c.destroy(); } }); c.on("error", () => ok("error"));
  });
  assert.match(line, /403/);
  assert.deepEqual(seen, [], "the SDK is never reached");
});

// On the owner's OWN computer, "Open all terminals" asks Core to open every rig in Herdr on this
// desktop (POST /api/terminal/open-all, the terminal token). Only the local Studio, only a browser at a loopback name with nothing proxying it, only
// while Core says Herdr is there and running.
async function desk(t, { herdr = { available: true, alive: true }, openAll = { ok: true, provider: "herdr", rigs: [{ rig: "team", opened: ["a", "b"], absent: [] }] }, extra = {}, strict = false, statusDelay = 0, preview = null, ps = null, server = null } = {}) {
  const seen = [];
  const core = http.createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c;
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization ?? null, body });
    // strict: as the real Core (terminalAuth), /api/terminal/* answers only the terminal token.
    if (strict && req.url.startsWith("/api/terminal/") && req.headers.authorization !== "Bearer term-token") {
      res.writeHead(401, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "unauthorized" }));
    }
    if (req.url.startsWith("/api/terminal/preview")) { res.writeHead(preview === "fail" ? 503 : 200, { "content-type": "application/json" }); return res.end(preview === "fail" ? "{}" : JSON.stringify(preview ?? PREVIEW)); }
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url.startsWith("/api/terminal/status")) { if (statusDelay) await new Promise((r) => setTimeout(r, statusDelay)); return res.end(JSON.stringify({ providers: [{ name: "herdr", status: { available: herdr.available }, liveness: { alive: herdr.alive } }] })); }
    if (req.url === "/api/terminal/open-all") return res.end(JSON.stringify(openAll));
    // Herdr for "Herdr in Studio" (Core's studio-runtime): whether this computer's Studio has it, and its start on a person's ask.
    if (req.url === "/api/terminal/herdr/server" && req.method === "GET") return res.end(JSON.stringify({ ok: true, available: server?.available ?? true, running: herdr.alive }));
    if (req.url === "/api/terminal/herdr/server" && req.method === "POST") return res.end(JSON.stringify(server?.start ?? { ok: true, started: true }));
    if (req.url === "/api/ps") return res.end(JSON.stringify(ps ?? [{ rigId: "rig-01", name: "team" }, { rigId: "rig-02", name: "research" }]));
    if (req.url === "/api/terminal/open") { const fs = JSON.parse(body || "{}").focusSeat; return res.end(JSON.stringify({ ok: true, provider: "herdr", opened: ["a", "b", "c"], absent: [{ seat: "d" }], ...(fs === "a@research" ? { focusedSeat: "a@research" } : {}) })); }
    res.end("{}");
  });
  await new Promise((r) => core.listen(0, "127.0.0.1", r)); t.after(() => core.close());
  const chatC = { handle: async (req, verb) => (verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }] : verb.endsWith("/curtain") ? [200, { text: "$ ls" }] : [403, {}]) };
  const cfg = { port: 0, daemon: `http://127.0.0.1:${core.address().port}`, bearer: "op-token", terminalBearer: "term-token", workspace: "W", lead: "team-lead@team", customer: "maya@team", owner: { name: "Maya" },
    writes: false, appsRoot: null, roots: {}, origins: [], terminalWs: true, paneGeometry: async () => null, sdkRuntime: null, ...extra };
  const h = await createHost(cfg, { boxChat: chatC }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const origin = () => `http://127.0.0.1:${cfg.port}`;
  const info = async (headers = {}) => await (await fetch(`${origin()}/api/studio/agents/team-lead%40team/terminal`, { headers })).json();
  const open = async (headers = {}, body = "{}") => { const r = await fetch(`${origin()}/api/studio/terminal/open-all`, { method: "POST", headers: { "content-type": "application/json", origin: origin(), ...headers }, body }); return { status: r.status, body: await r.json() }; };
  const where = async (headers = {}) => (await (await fetch(`${origin()}/api/studio/terminal/herdr`, { headers })).json()).herdr;
  const layout = async (rig) => { const r = await fetch(`${origin()}/api/studio/terminal/layout?${new URLSearchParams({ rig })}`); return { status: r.status, body: await r.json() }; };
  return { info, open, where, layout, seen, cfg };
}

test("desk + a browser on this computer + Herdr running: 'desktop'; open-all goes to Core with the TERMINAL token and says what opened", async (t) => {
  const w = await desk(t);
  // The attach's info route never reads Herdr (#5241): no field, no status probe; the button's answer is the Agents page's own read.
  assert.equal((await w.info()).herdr, undefined);
  assert.ok(!w.seen.some((x) => x.url.startsWith("/api/terminal/status")), "the info route never asks Core for Herdr's status");
  assert.equal(await w.where(), "desktop");
  const r = await w.open();
  assert.equal(r.status, 200); assert.deepEqual(r.body, { ok: true, opened: 2, absent: 0 });
  const call = w.seen.find((x) => x.url === "/api/terminal/open-all");
  assert.equal(call.method, "POST"); assert.equal(call.auth, "Bearer term-token"); assert.deepEqual(JSON.parse(call.body), { provider: "herdr", reuseLive: true }, "a second click reuses the live views");
});

// Core reads Herdr's status only with the terminal token (the operator bearer gets 401), and a local Studio always has a direct SDK
// runtime, so it also looks able to carry /team/ (herdrForwarded) while its place offers no /team/. A local Studio with Core's real token rule.
test("a local Studio (direct SDK runtime, Core strict about the terminal token): 'desktop', and open-all opens", async (t) => {
  const w = await desk(t, { strict: true, extra: { sdkRuntime: "http://127.0.0.1:9" } });
  assert.equal(await w.where(), "desktop");
  assert.equal(w.seen.find((x) => x.url.startsWith("/api/terminal/status"))?.auth, "Bearer term-token", "Herdr's status is read with the terminal token");
  const r = await w.open();
  assert.equal(r.status, 200); assert.deepEqual(r.body, { ok: true, opened: 2, absent: 0 });
  // Proxied, the same desk falls back to what it could carry (the client then shows /team/ only where the place offers it).
  assert.equal(await w.where({ "x-forwarded-for": "100.64.0.9" }), "forwarded");
});

test("not offered (and open-all refused, Core never asked to open): Herdr not running, proxied, or a hosted box", async (t) => {
  const off = await desk(t, { herdr: { available: true, alive: false } });
  assert.equal((await off.info()).watch, true, "the attach still answers while Herdr is down");
  assert.equal(await off.where(), null); const refused = await off.open(); assert.equal(refused.status, 409); assert.equal(refused.body.kind, "herdr_down");
  assert.ok(!off.seen.some((x) => x.url === "/api/terminal/open-all"), "Core is never asked to open");
  const proxied = await desk(t);
  assert.equal(await proxied.where({ "x-forwarded-for": "100.64.0.9" }), null);
  assert.equal((await proxied.open({ "cf-connecting-ip": "203.0.113.4" })).status, 409);
  assert.ok(!proxied.seen.some((x) => x.url === "/api/terminal/open-all"));
});

// The attach's critical path: a slow Herdr status read (Core's route timeout is 3 s, the transport probe 5 s; a Core that answers
// late stands in for a slow one) delays only the button's own read, never the terminal info route (#5241).
test("a slow Herdr status read delays the button's read, not the terminal attach", async (t) => {
  const w = await desk(t, { statusDelay: 800 });
  const t0 = performance.now();
  const info = await w.info();
  const attachMs = performance.now() - t0;
  assert.equal(info.watch, true); assert.ok(!("herdr" in info), "no herdr in the info route's answer");
  assert.ok(attachMs < 400, `the info route answered in ${attachMs.toFixed(0)} ms, not the status read's 800 ms`);
  assert.ok(!w.seen.some((x) => x.url.startsWith("/api/terminal/status")), "Core's Herdr status was never read for the attach");
  const t1 = performance.now();
  assert.equal(await w.where(), "desktop", "the button's data source still answers");
  assert.ok(performance.now() - t1 >= 550, "the button's own read pays the status delay");
});

// Everything's group action. 'Where Herdr opens' is its own small read, and { rig } opens that one rig: its id from Core's rig list,
// then Core's canonical open of view rig:<id> with the terminal token. A name that isn't a rig here is refused before Core is asked to open.
test("one rig: { rig } opens view rig:<id> through Core's open with the terminal token; Everything learns where Herdr opens", async (t) => {
  const w = await desk(t, { strict: true });
  assert.equal(await w.where(), "desktop");
  assert.equal(await w.where({ "x-forwarded-for": "100.64.0.9" }), null, "proxied: not this computer's desktop");
  const r = await w.open({}, JSON.stringify({ rig: "research" }));
  assert.equal(r.status, 200); assert.deepEqual(r.body, { ok: true, opened: 3, absent: 1 });
  const call = w.seen.find((x) => x.url === "/api/terminal/open");
  assert.equal(call.auth, "Bearer term-token"); assert.deepEqual(JSON.parse(call.body), { provider: "herdr", view: "rig:rig-02", reuseLive: true });
  assert.ok(!w.seen.some((x) => x.url === "/api/terminal/open-all"), "only that rig");
  for (const bad of ["nope", "../team", "a b"]) {
    const x = await w.open({}, JSON.stringify({ rig: bad }));
    assert.ok(x.status === 404 || x.status === 400, `${bad}: ${x.status}`); assert.equal(x.body.why, "That isn't a rig on this machine.");
  }
  assert.equal(w.seen.filter((x) => x.url === "/api/terminal/open").length, 1, "a name that isn't a rig never reaches Core's open");
  const off = await desk(t, { herdr: { available: true, alive: false } });
  assert.equal((await off.open({}, JSON.stringify({ rig: "team" }))).status, 409);
  assert.ok(!off.seen.some((x) => x.url === "/api/terminal/open"));
});

test("an agent's button: { rig, seat } asks Core for that agent alone (its pane focused where it's open, else it alone), and says whether it focused; a seat that isn't a session name is refused, never widened to the rig", async (t) => {
  const w = await desk(t, { strict: true });
  const r = await w.open({}, JSON.stringify({ rig: "research", seat: "a@research" }));
  assert.deepEqual(r.body, { ok: true, opened: 3, absent: 1, focused: true });
  const opens = () => w.seen.filter((x) => x.url === "/api/terminal/open").map((x) => JSON.parse(x.body));
  assert.deepEqual(opens()[0], { provider: "herdr", view: "rig:rig-02", reuseLive: true, focusSeat: "a@research", alone: true });
  assert.deepEqual((await w.open({}, JSON.stringify({ rig: "research", seat: "b@team" }))).body, { ok: true, opened: 3, absent: 1, focused: false });
  // Not a seat's session name (<name>@<rig>, the same check as every agent route): refused, and nothing opens.
  for (const seat of ["a b;rm", "a", ""]) {
    const bad = await w.open({}, JSON.stringify({ rig: "research", seat }));
    assert.equal(bad.status, 400, JSON.stringify(seat));
    assert.equal(bad.body.ok, false);
  }
  assert.equal(opens().length, 2, "a refused seat opens nothing, not the whole rig");
  // Core's longest seat name (a 40-character pod, a dash, a 40-character member) is still one agent.
  const longest = `${"p".repeat(40)}-${"m".repeat(40)}@research`;
  await w.open({}, JSON.stringify({ rig: "research", seat: longest }));
  assert.deepEqual(opens()[2], { provider: "herdr", view: "rig:rig-02", reuseLive: true, focusSeat: longest, alone: true });
  // No seat: the whole rig (Everything's group action).
  await w.open({}, JSON.stringify({ rig: "research" }));
  assert.deepEqual(opens()[3], { provider: "herdr", view: "rig:rig-02", reuseLive: true });
});

test("open-all: Core's failure is passed on as its reason; a partial open counts the absent", async (t) => {
  const bad = await desk(t, { openAll: { ok: false, provider: "herdr", rigs: [], code: "herdr_unavailable", error: "herdr exited with code 1" } });
  assert.deepEqual((await bad.open()).body, { ok: false, why: "herdr exited with code 1" });
  const some = await desk(t, { openAll: { ok: true, provider: "herdr", rigs: [{ rig: "team", opened: ["a"], absent: [{ seat: "b" }] }] } });
  assert.deepEqual((await some.open()).body, { ok: true, opened: 1, absent: 1 });
});

// ttyd serves its index.html gzipped; Node's fetch decodes it, so passing on the COMPRESSED content-length
// would leave the browser only the first bytes (the title). The decoded page must arrive whole.
test("a gzip answer from the SDK (ttyd's index.html) arrives whole through /team/, without the compressed length", async (t) => {
  const zlib = await import("node:zlib");
  const HTML = "<!doctype html><title>ttyd - Terminal</title><script>/*" + "x".repeat(20000) + "*/</script><div id=terminal-container></div>";
  const gz = zlib.gzipSync(HTML);
  const sdk = http.createServer((req, res) => { res.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip", "content-length": gz.length }); res.end(gz); });
  await new Promise((r) => sdk.listen(0, "127.0.0.1", r)); t.after(() => sdk.close());
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "W", lead: "team-lead@team", customer: "maya@team", owner: { name: "Maya" }, writes: false, appsRoot: null, roots: {},
    origins: [], terminalWs: true, paneGeometry: async () => null, sdkRuntime: `http://127.0.0.1:${sdk.address().port}` };
  const h = await createHost(cfg, { boxChat: chat }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const raw = await new Promise((ok) => http.get({ host: "127.0.0.1", port: cfg.port, path: "/team/", headers: { host: `127.0.0.1:${cfg.port}` } }, (res) => { let b = ""; res.setEncoding("utf8"); res.on("data", (c) => { b += c; }); res.on("end", () => ok({ headers: res.headers, body: b })); }));
  assert.equal(raw.body, HTML, "the whole decoded page");
  assert.notEqual(raw.headers["content-length"], String(gz.length), "never the compressed length");
});

// Core's own terminal plan for a rig, as the daemon's preview answers it (a 3-seat rig: a 2x2 grid with one blank; each pane's tmux
// command is Core's, and must never reach the page).
const pane = (label) => ({ type: "pane", label, command: ["sh", "-c", `env HERDR_AGENT=claude tmux -u attach -t =${label}`] });
const PREVIEW = {
  provider: "herdr", view: "rig:rig-01", planId: "plan-abc", rigViewer: true,
  composed: { pages: [[{ seat: "team-lead@team", label: "team.lead", runtime: "claude-code", paneCommand: "tmux attach -t =team-lead@team", readOnly: false },
    { seat: "team-r1@team", label: "team.r1", runtime: "codex", paneCommand: "tmux attach", readOnly: false },
    { seat: "team-qa@team", label: "team.qa", runtime: "claude-code", paneCommand: "ssh -t box tmux attach", readOnly: true, host: "box-1" }]],
    absent: [{ seat: "team-gone@team", host: null, reason: "no live tmux session" }] },
  grids: [{ root: { type: "split", direction: "down", ratio: 0.5, first: { type: "split", direction: "right", ratio: 0.5, first: pane("team.lead"), second: pane("team.r1") },
    second: { type: "split", direction: "right", ratio: 0.5, first: pane("team.qa"), second: { type: "pane", label: "", command: ["sh"] } } }, blanks: 1, columns: 2, rows: 2 }],
  status: { provider: "herdr", available: false },
};

test("a rig's terminals in Herdr's layout: Core's own plan (provider herdr, the terminal token), each leaf a seat or a blank, and no tmux command reaches the page", async (t) => {
  const w = await desk(t, { strict: true, herdr: { available: false, alive: false } });
  const r = await w.layout("team");
  assert.equal(r.status, 200);
  const call = w.seen.find((x) => x.url.startsWith("/api/terminal/preview"));
  assert.equal(call.auth, "Bearer term-token", "Core's plan is read with the terminal token");
  assert.deepEqual(Object.fromEntries(new URL(call.url, "http://x").searchParams), { view: "rig:rig-01", provider: "herdr" }, "the rig's id from Core's own list, Herdr's plan whether or not Herdr runs");
  assert.deepEqual(r.body, {
    ok: true, rig: "team", planId: "plan-abc",
    pages: [{ columns: 2, rows: 2, root: { type: "split", direction: "down", ratio: 0.5,
      first: { type: "split", direction: "right", ratio: 0.5, first: { type: "pane", seat: "team-lead@team", label: "team.lead", runtime: "claude-code", readOnly: false, remote: false }, second: { type: "pane", seat: "team-r1@team", label: "team.r1", runtime: "codex", readOnly: false, remote: false } },
      second: { type: "split", direction: "right", ratio: 0.5, first: { type: "pane", seat: "team-qa@team", label: "team.qa", runtime: "claude-code", readOnly: true, remote: true }, second: { type: "blank" } } } }],
    absent: [{ seat: "team-gone@team", why: "no live tmux session" }],
  });
  assert.doesNotMatch(JSON.stringify(r.body), /"command"|attach|ssh |HERDR_AGENT/, "the plan's commands stay on the host");
});

test("the layout route says what's wrong and asks Core nothing it shouldn't: a bad name, a rig that isn't here, Core's plan unread", async (t) => {
  const w = await desk(t);
  const bad = await w.layout("../etc");
  assert.equal(bad.status, 400); assert.match(bad.body.why, /isn't a rig/);
  assert.ok(!w.seen.some((x) => x.url.startsWith("/api/terminal/preview")), "a bad name never reaches Core");
  const none = await w.layout("nope");
  assert.equal(none.status, 404); assert.match(none.body.why, /isn't a rig on this machine/);
  const down = await desk(t, { preview: "fail" });
  const r = await down.layout("research");
  assert.equal(r.status, 503); assert.match(r.body.why, /couldn't be read just now/);
  // An inventory that answers 200 without a list wasn't read: "couldn't be read", never "that isn't a rig here".
  const odd = await desk(t, { ps: { error: "busy" } });
  const o = await odd.layout("team");
  assert.equal(o.status, 503); assert.match(o.body.why, /rigs couldn't be read just now/);
});

test("terminalLayout is bounded: odd nodes are blanks, a ratio outside (0,1) is 0.5, a labelled leaf past the page's panes is a blank", () => {
  const out = terminalLayout("team", [{ root: { type: "split", direction: "sideways", ratio: 7, first: { type: "pane", label: "x" }, second: { type: "split", direction: "right", ratio: 0.5, first: { type: "pane", label: "y" }, second: null } }, columns: 2, rows: 1 }],
    [[{ seat: "team-lead@team", label: "team.lead" }]], { planId: "p" });
  assert.deepEqual(out.pages[0].root, { type: "split", direction: "down", ratio: 0.5,
    first: { type: "pane", seat: "team-lead@team", label: "team.lead", runtime: "", readOnly: false, remote: false },
    second: { type: "split", direction: "right", ratio: 0.5, first: { type: "blank" }, second: { type: "blank" } } });
  let deep = { type: "pane", label: "team.lead" }; for (let i = 0; i < 60; i++) deep = { type: "split", direction: "right", ratio: 0.5, first: deep, second: { type: "pane", label: "" } };
  assert.doesNotThrow(() => terminalLayout("team", [{ root: deep }], [[{ seat: "team-lead@team", label: "team.lead" }]]));
  assert.equal(terminalLayout("team", Array.from({ length: 30 }, () => ({ root: null })), []).pages.length, 20, "at most 20 pages");
});

test("the Herdr app on this Studio: /api/studio/terminal/herdr says app, beside where Herdr itself opens; a Studio without it says nothing", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-app-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "studio.json"), JSON.stringify({ apps: ["files", "herdr"] }));
  const on = await desk(t, { herdr: { available: false, alive: false }, extra: { studioDir: dir } });
  assert.deepEqual(await (await fetch(`http://127.0.0.1:${on.cfg.port}/api/studio/terminal/herdr`)).json(), { herdr: null, installed: null, running: false, app: true }, "the app, Herdr silent (stopped or not installed: unknown, never false): shown nowhere");
  const off = await desk(t);
  assert.deepEqual(await (await fetch(`http://127.0.0.1:${off.cfg.port}/api/studio/terminal/herdr`)).json(), { herdr: "desktop", installed: true, running: true }, "no Studio folder: no app flag");
});

test("terminalLayout matches leaves to the page's panes by order, so two panes with one label draw their own seats; degraded seats are 'not shown'", () => {
  const leaf = (label) => ({ type: "pane", label, command: ["sh"] });
  const out = terminalLayout("team", [{ root: { type: "split", direction: "right", ratio: 0.5, first: leaf("dup"), second: leaf("dup") } }],
    [[{ seat: "a@team", label: "dup" }, { seat: "b@team", label: "dup" }]],
    { composed: { absent: [], degraded: [{ seat: "c@team", host: "box-9", reason: "pane_unconfirmed" }] } });
  assert.deepEqual([out.pages[0].root.first.seat, out.pages[0].root.second.seat], ["a@team", "b@team"]);
  assert.deepEqual(out.absent, [{ seat: "c@team", why: "pane_unconfirmed" }]);
});

// Herdr in Studio: the Terminal app opens a rig or an agent in Herdr's shared session (the one /team/ shows), for any admitted viewer
// wherever this host carries /team/, not only a browser on this computer. One rig or agent, never every rig; Herdr not answering yet is
// herdr_down, which the app asks again on.
test("Herdr in Studio: { rig, seat, inStudio } opens in the shared session for a viewer on another computer; never every rig; herdr_down until Herdr answers", async (t) => {
  const w = await desk(t, { strict: true, extra: { sdkRuntime: "http://127.0.0.1:9" } });
  const away = { "x-forwarded-for": "100.64.0.9" };
  assert.equal((await (await fetch(`http://127.0.0.1:${w.cfg.port}/api/studio/terminal/herdr`, { headers: away })).json()).team, true, "the host carries /team/");
  const r = await w.open(away, JSON.stringify({ rig: "research", seat: "a@research", inStudio: true }));
  assert.equal(r.status, 200); assert.deepEqual(r.body, { ok: true, opened: 3, absent: 1, focused: true });
  assert.deepEqual(JSON.parse(w.seen.find((x) => x.url === "/api/terminal/open").body), { provider: "herdr", view: "rig:rig-02", reuseLive: true, focusSeat: "a@research", alone: true });
  assert.equal((await w.open(away, JSON.stringify({ rig: "research" }))).status, 409, "without inStudio, another computer still can't open on this desktop");
  for (const bad of [{ inStudio: true }, { seat: "a@research", inStudio: true }]) assert.equal((await w.open(away, JSON.stringify(bad))).status, 400, JSON.stringify(bad));
  assert.ok(!w.seen.some((x) => x.url === "/api/terminal/open-all"), "never every rig");
  const starting = await desk(t, { herdr: { available: true, alive: false }, extra: { sdkRuntime: "http://127.0.0.1:9" } });
  const down = await starting.open(away, JSON.stringify({ rig: "team", inStudio: true }));
  assert.equal(down.status, 409); assert.equal(down.body.kind, "herdr_down"); assert.equal(down.body.starting, true);
  assert.ok(!starting.seen.some((x) => x.url === "/api/terminal/open"), "Core isn't asked to open before Herdr answers");
  // A host that can't carry /team/ (no direct apps runtime): refused, and it doesn't say team.
  const none = await desk(t);
  assert.equal((await none.open(away, JSON.stringify({ rig: "team", inStudio: true }))).status, 400);
  assert.equal((await (await fetch(`http://127.0.0.1:${none.cfg.port}/api/studio/terminal/herdr`)).json()).team, undefined);
});

test("Herdr in Studio isn't offered where this Studio turned the Terminal app off", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-term-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "studio.json"), JSON.stringify({ apps: ["files"] }));
  const off = await desk(t, { extra: { sdkRuntime: "http://127.0.0.1:9", studioDir: dir } });
  assert.equal((await (await fetch(`http://127.0.0.1:${off.cfg.port}/api/studio/terminal/herdr`)).json()).team, undefined);
  fs.writeFileSync(path.join(dir, "studio.json"), JSON.stringify({ apps: ["files", "terminal"] }));
  assert.equal((await (await fetch(`http://127.0.0.1:${off.cfg.port}/api/studio/terminal/herdr`)).json()).team, true);
});

// Herdr in Studio with Herdr installed but not running: the ask starts Herdr's own server (Core, with the terminal token), and the
// Terminal app asks again while it comes up. Core never starts it otherwise.
test("Herdr in Studio, Herdr not running: the open starts Herdr's server and says it's starting; offered as startable; not where the Studio has no Herdr", async (t) => {
  const away = { "x-forwarded-for": "100.64.0.9" };
  const w = await desk(t, { strict: true, herdr: { available: true, alive: false }, extra: { sdkRuntime: "http://127.0.0.1:9" } });
  const h = await (await fetch(`http://127.0.0.1:${w.cfg.port}/api/studio/terminal/herdr`, { headers: away })).json();
  assert.equal(h.team, true); assert.equal(h.startable, true);
  assert.ok(!w.seen.some((x) => x.method === "POST" && x.url === "/api/terminal/herdr/server"), "reading it starts nothing");
  const r = await w.open(away, JSON.stringify({ rig: "team", seat: "lead@team", inStudio: true }));
  assert.equal(r.status, 409); assert.deepEqual(r.body, { ok: false, kind: "herdr_down", starting: true, why: "Herdr is starting on this computer." });
  const start = w.seen.filter((x) => x.method === "POST" && x.url === "/api/terminal/herdr/server");
  assert.equal(start.length, 1); assert.equal(start[0].auth, "Bearer term-token");
  assert.ok(!w.seen.some((x) => x.url === "/api/terminal/open"), "nothing is opened before Herdr answers");
  // Without inStudio (the desktop open from another computer), Herdr is never started.
  assert.equal((await w.open(away, JSON.stringify({ rig: "team" }))).status, 409);
  assert.equal(w.seen.filter((x) => x.method === "POST" && x.url === "/api/terminal/herdr/server").length, 1);
  // Core can't start it (the binary changed): its words come through, and nothing opens.
  const changed = await desk(t, { herdr: { available: true, alive: false }, extra: { sdkRuntime: "http://127.0.0.1:9" }, server: { start: { ok: false, code: "herdr_changed", why: "Studio could not use the Herdr binary it found when it started. Check your Herdr installation, then restart Studio." } } });
  const c = await changed.open(away, JSON.stringify({ rig: "team", inStudio: true }));
  assert.equal(c.status, 409); assert.equal(c.body.why, "Studio could not use the Herdr binary it found when it started. Check your Herdr installation, then restart Studio."); assert.equal(c.body.kind, undefined);
  // This computer's Studio has no Herdr: no team, so no Herdr in Studio.
  const none = await desk(t, { extra: { sdkRuntime: "http://127.0.0.1:9" }, server: { available: false } });
  const n = await (await fetch(`http://127.0.0.1:${none.cfg.port}/api/studio/terminal/herdr`)).json();
  assert.equal(n.team, undefined); assert.equal(n.startable, undefined);
  // Running: team without startable.
  const running = await desk(t, { extra: { sdkRuntime: "http://127.0.0.1:9" } });
  const g = await (await fetch(`http://127.0.0.1:${running.cfg.port}/api/studio/terminal/herdr`)).json();
  assert.equal(g.team, true); assert.equal(g.startable, undefined);
});
