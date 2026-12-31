// Terminal typing: the host passes a WebSocket from Studio's own page to Core's terminal socket for THAT agent, adding the bearer itself.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { createHost } from "../server/host.mjs";
import { frameFor } from "../web/places/agents/index.mjs";

const AGENTS = [{ key: "agent-aaa", seat: "lead@team", runtime: "claude-code", available: true, conversation: "c1", state: "running" },
  { key: "agent-bbb", seat: "dev-qa@team", runtime: "codex", available: false, conversation: null, state: "stopped" }];
const chat = { handle: async (req, verb) => (req.viewer?.owner && verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }] : [403, {}]) };

async function world(t, extra = {}) {
  const seen = [];
  const daemon = net.createServer((s) => { let b = ""; s.on("data", (d) => { b += d; if (b.includes("\r\n\r\n")) { seen.push(b); s.end("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n"); } }); });
  await new Promise((r) => daemon.listen(0, "127.0.0.1", r)); t.after(() => daemon.close());
  const cfg = { port: 0, daemon: `http://127.0.0.1:${daemon.address().port}`, bearer: "", workspace: "W", lead: "lead@team", customer: "maya@team", owner: { name: "Maya" }, writes: false, appsRoot: null, roots: {}, origins: [], terminalWs: true, terminalBearer: "term-secret-for-test", ...extra };
  const h = await createHost(cfg, { boxChat: chat }); const s = http.createServer(h); s.on("upgrade", h.upgrade);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const up = (path, headers = {}) => new Promise((ok) => {
    const c = net.connect(cfg.port, "127.0.0.1", () => c.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${cfg.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${Object.entries({ Origin: `http://127.0.0.1:${cfg.port}`, ...headers }).filter(([, v]) => v !== null).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n`));
    let b = ""; c.on("data", (d) => { b += d; if (b.includes("\r\n\r\n")) { ok(b.split("\r\n")[0]); c.destroy(); } }); c.on("error", () => ok("error"));
  });
  return { up, seen, cfg };
}

test("the page's own socket for a running agent reaches Core's terminal for THAT seat, with the bearer added by the host", async (t) => {
  const w = await world(t);
  assert.match(await w.up("/api/studio/agents/lead%40team/terminal/ws"), /101/);
  const req = w.seen.at(-1);
  assert.match(req, /^GET \/api\/terminal\/lead%40team HTTP\/1\.1/);
  assert.match(req, /Authorization: Bearer term-secret-for-test/);
  assert.match(req, /Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==/);
});

// An agent that quit to its shell is still a pane: its socket opens, and Core's terminal socket decides what typing does there (Talk:
// view-only, said beside the terminal; Full terminal: as is). Refusing it here read "Couldn't connect" on a quit agent's tab.
test("a listed agent that isn't running still opens: Core says it quit, and Full terminal can type into its shell", async (t) => {
  const w = await world(t);
  assert.match(await w.up("/api/studio/agents/dev-qa%40team/terminal/ws"), /101/);
  assert.match(w.seen.at(-1), /^GET \/api\/terminal\/dev-qa%40team HTTP\/1\.1/);
});

test("refused: another site's page, no Origin, an unknown agent, a socket turned off", async (t) => {
  const w = await world(t);
  assert.match(await w.up("/api/studio/agents/lead%40team/terminal/ws", { Origin: "https://evil.example" }), /403/);
  assert.match(await w.up("/api/studio/agents/lead%40team/terminal/ws", { Origin: null }), /403/);
  assert.match(await w.up("/api/studio/agents/nobody%40team/terminal/ws"), /404/);
  assert.equal(w.seen.length, 0, "nothing reached Core");
  const off = await world(t, { terminalWs: false });
  assert.match(await off.up("/api/studio/agents/lead%40team/terminal/ws"), /404/);
});

test("typing: named keys go by tmux name, everything else as literal text", () => {
  assert.deepEqual(frameFor("\r"), { type: "keys", keys: ["Enter"] });
  assert.deepEqual(frameFor("\x03"), { type: "keys", keys: ["C-c"] });
  assert.deepEqual(frameFor("\x1b[A"), { type: "keys", keys: ["Up"] });
  assert.deepEqual(frameFor("ls -la"), { type: "text", text: "ls -la" });
  // Every other Ctrl-letter by name: as text Core pastes it, and Claude Code reads a pasted \x15 as nothing (Ctrl-U never cleared the line).
  assert.deepEqual(frameFor("\x15"), { type: "keys", keys: ["C-u"] });
  assert.deepEqual(frameFor("\x17"), { type: "keys", keys: ["C-w"] });
  assert.deepEqual(frameFor("\x01"), { type: "keys", keys: ["C-a"] });
  assert.deepEqual(frameFor("\t"), { type: "keys", keys: ["Tab"] }, "named keys keep their names");
  assert.deepEqual(frameFor("\x15x"), { type: "text", text: "\x15x" }, "only a key alone");
});
