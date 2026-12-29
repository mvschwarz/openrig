// The Terminal app's shell. The SDK serves ttyd at /terminal/ (its page, token and socket at /terminal/ws); this host carries them
// for the owner, same origin, as it carries Herdr's /team/: the page and its socket reach the SDK, and nothing else changes.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { createHost, SDK_PATH, shellUpgrade } from "../server/host.mjs";

test("SDK_PATH carries the shell's page, token and socket, and nothing that only starts with the word", () => {
  for (const p of ["/terminal/", "/terminal/ws", "/terminal/token", "/terminal/auth_token.js"]) assert.ok(SDK_PATH.test(p), p);
  // An agent's own terminal socket stays Studio's (the agent-terminal handler), never the SDK's.
  for (const p of ["/terminal", "/terminals/", "/api/studio/agents/a/terminal/ws"]) assert.ok(!SDK_PATH.test(p), p);
});

const AGENTS = [{ key: "agent-aaa", seat: "team-lead@team", runtime: "claude-code", available: true, conversation: "c1", state: "running" }];
const chat = { handle: async (req, verb) => (req.viewer?.owner && verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }] : [403, {}]) };

// An apps runtime stand-in: answers /terminal/ over HTTP as ttyd's page and records socket upgrades (answering 101). agent: every
// request reaches the host as the agents' listener marks it.
async function world(t, { agent = false } = {}) {
  const seen = { http: [], ws: [] };
  const sdk = http.createServer((req, res) => { seen.http.push(req.url); res.writeHead(200, { "content-type": "text/html" }); res.end("<title>ttyd - Terminal</title>"); });
  sdk.on("upgrade", (req, socket) => { seen.ws.push({ url: req.url, origin: req.headers.origin, protocol: req.headers["sec-websocket-protocol"] ?? null, cookie: req.headers.cookie ?? null });
    socket.end("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n"); });
  await new Promise((r) => sdk.listen(0, "127.0.0.1", r)); t.after(() => sdk.close());
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "W", lead: "team-lead@team", customer: "maya@team", owner: { name: "Maya" }, writes: false, appsRoot: null, roots: {},
    origins: [], terminalWs: true, paneGeometry: async () => null, sdkRuntime: `http://127.0.0.1:${sdk.address().port}` };
  const h = await createHost(cfg, { boxChat: chat });
  const mark = (req) => { if (agent) req.openrigAgentListener = true; };
  const s = http.createServer((req, res) => { mark(req); return h(req, res); }); s.on("upgrade", (req, socket, head) => { mark(req); return h.upgrade(req, socket, head); });
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const up = (path, headers = {}) => new Promise((ok) => {
    const c = net.connect(cfg.port, "127.0.0.1", () => c.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${cfg.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${Object.entries({ Origin: `http://127.0.0.1:${cfg.port}`, "Sec-WebSocket-Protocol": "tty", ...headers }).filter(([, v]) => v !== null).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n`));
    let b = ""; c.on("data", (d) => { b += d; if (b.includes("\r\n\r\n")) { ok(b.split("\r\n")[0]); c.destroy(); } }); c.on("error", () => ok("error"));
  });
  const get = async (p) => { const r = await fetch(`http://127.0.0.1:${cfg.port}${p}`); return { status: r.status, text: await r.text() }; };
  return { up, get, seen, cfg };
}

test("the Terminal app's /terminal/ and its socket reach the SDK, same origin, with the browser's Origin and ttyd's protocol and no cookie", async (t) => {
  const w = await world(t);
  const page = await w.get("/terminal/");
  assert.equal(page.status, 200); assert.match(page.text, /ttyd - Terminal/, "ttyd's page, not Studio's own"); assert.deepEqual(w.seen.http, ["/terminal/"]);
  assert.match(await w.up("/terminal/ws", { Cookie: "orc_person=secret" }), /101/);
  assert.deepEqual(w.seen.ws, [{ url: "/terminal/ws", origin: `http://127.0.0.1:${w.cfg.port}`, protocol: "tty", cookie: null }]);
});

test("the shell's socket is refused cross-origin, without an Origin, and on any other path; the SDK is never reached", async (t) => {
  const w = await world(t);
  assert.match(await w.up("/terminal/ws", { Origin: "https://evil.example" }), /403/);
  assert.match(await w.up("/terminal/ws", { Origin: null }), /403/);
  assert.match(await w.up("/terminal/ws/x"), /404/);
  assert.equal(w.seen.ws.length, 0);
});

test("an agent gets neither the shell's page nor its socket, as before", async (t) => {
  const w = await world(t, { agent: true });
  // Refused either way: the agents' listener turns away a request with no agent claim (403) before the apps check would (404).
  assert.ok([403, 404].includes((await w.get("/terminal/")).status));
  assert.match(await w.up("/terminal/ws"), /403/);
  assert.deepEqual(w.seen, { http: [], ws: [] }, "the SDK is never reached");
});

test("a viewer the host didn't admit gets 403 on /terminal/ws and never reaches the SDK", async (t) => {
  const seen = [];
  const sdk = http.createServer(); sdk.on("upgrade", (req, socket) => { seen.push(req.url); socket.end("HTTP/1.1 101 Switching Protocols\r\n\r\n"); });
  await new Promise((r) => sdk.listen(0, "127.0.0.1", r)); t.after(() => sdk.close());
  const cfg = { port: 0, origins: [], sdkRuntime: `http://127.0.0.1:${sdk.address().port}`, owner: { name: "Maya" } };
  const shell = shellUpgrade(cfg, net.connect, () => ({ owner: false, name: "Sam" }));
  const s = http.createServer(); s.on("upgrade", shell);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const line = await new Promise((ok) => {
    const c = net.connect(cfg.port, "127.0.0.1", () => c.write(`GET /terminal/ws HTTP/1.1\r\nHost: 127.0.0.1:${cfg.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nOrigin: http://127.0.0.1:${cfg.port}\r\n\r\n`));
    let b = ""; c.on("data", (d) => { b += d; if (b.includes("\r\n\r\n")) { ok(b.split("\r\n")[0]); c.destroy(); } }); c.on("error", () => ok("error"));
  });
  assert.match(line, /403/);
  assert.deepEqual(seen, [], "the SDK is never reached");
});

test("with no apps runtime here, /terminal/ is not forwarded and its socket isn't opened", async (t) => {
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "W", lead: "team-lead@team", customer: "maya@team", owner: { name: "Maya" }, writes: false, appsRoot: null, roots: {},
    origins: [], terminalWs: true, paneGeometry: async () => null, sdkRuntime: null };
  const h = await createHost(cfg, { boxChat: chat }); const s = http.createServer(h); s.on("upgrade", h.upgrade);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const line = await new Promise((ok) => {
    const c = net.connect(cfg.port, "127.0.0.1", () => c.write(`GET /terminal/ws HTTP/1.1\r\nHost: 127.0.0.1:${cfg.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nOrigin: http://127.0.0.1:${cfg.port}\r\n\r\n`));
    let b = ""; c.on("data", (d) => { b += d; if (b.includes("\r\n\r\n")) { ok(b.split("\r\n")[0]); c.destroy(); } }); c.on("error", () => ok("error"));
  });
  assert.match(line, /404/);
});
