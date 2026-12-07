// A seat's terminal on a registered (paired) machine, through this daemon's own terminal socket: GET /api/terminal/:session
// with `?host=<id>`. A real primary daemon app relays to a real second app standing in for that machine's terminal socket,
// both over loopback. That machine's frames and closes pass through unchanged; why a terminal didn't open is a close a
// client can tell apart; the registry's credential is sent there and never to the client.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createNodeWebSocket } from "@hono/node-ws";
import { serve, type ServerType } from "@hono/node-server";
import net from "node:net";
import { registerTerminalWs } from "../src/routes/terminal-ws.js";
import { hostReadThrough } from "../src/domain/hosts/read-through.js";
import type { HostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";

const TARGET_TOKEN = "target-terminal-token-not-a-secret";
// A credential the transport carries as it is (a space, a tab, a Latin-1 byte), which the target's own check takes.
const SPACED_TOKEN = "target token with spaces\tand a tab and é";
const servers: ServerType[] = [];
const listen = (app: Hono, inject: (s: ServerType) => void) => new Promise<number>((resolve) => {
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port));
  inject(server);
  servers.push(server);
});

// That machine's terminal socket: its own token check, a first screen, an echo of each input frame, the geometry frame when
// asked, and the broker's own close for a seat that isn't running.
const seen: { authorization: string | undefined; path: string }[] = [];
async function targetMachine(token: string | null, basePath = ""): Promise<number> {
  const app = new Hono();
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  app.get(`${basePath}/api/terminal/:session`, async (c, next) => {
    seen.push({ authorization: c.req.header("authorization"), path: c.req.url.replace(/^https?:\/\/[^/]+/, "") });
    if (token && c.req.header("authorization") !== `Bearer ${token}`) return c.json({ error: "unauthorized" }, 401);
    const upgrade = c.req.header("upgrade")?.toLowerCase() === "websocket";
    // A route that takes the credential but fails the upgrade itself, and one whose plain GET is a server error.
    if (c.req.param("session") === "noupgrade" && upgrade) return c.text("upgrade failed", 500);
    if (c.req.param("session") === "busy" && !upgrade) return c.text("busy", 503);
    // One that answers the check but never the upgrade.
    if (c.req.param("session") === "hang" && upgrade) return new Promise<Response>(() => {});
    await next();
  }, upgradeWebSocket((c) => ({
    onOpen(_evt, ws) {
      const session = c.req.param("session");
      if (session === "stopped") { ws.close(1011, "terminal attach failed"); return; }
      ws.send(`screen of ${session}`);
      if (c.req.query("geometry") === "1") ws.send(new TextEncoder().encode(JSON.stringify({ type: "geometry", cols: 120, rows: 40 })));
    },
    onMessage(evt, ws) { ws.send(`typed ${String(evt.data)}`); },
  })));
  return listen(app, injectWebSocket as never);
}

let primaryPort = 0;
let registry: HostRegistry;
async function primaryDaemon(): Promise<number> {
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("hostRegistryLoader" as never, (() => ({ ok: true, registry })) as never); await next(); });
  app.use("/api/*", hostReadThrough());
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  registerTerminalWs(app, upgradeWebSocket as never, { bearerToken: null, remoteOpenTimeoutMs: 1_000 });
  app.get("/api/terminal/status", (c) => c.json({ local: true }));
  return listen(app, injectWebSocket as never);
}

let tokenTarget = 0, openTarget = 0, closedPort = 0, spacedTarget = 0, basePathTarget = 0;
beforeAll(async () => {
  tokenTarget = await targetMachine(TARGET_TOKEN);
  spacedTarget = await targetMachine(SPACED_TOKEN);
  basePathTarget = await targetMachine(null, "/rig-a");
  openTarget = await targetMachine(null);
  closedPort = await new Promise<number>((resolve) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); }); });
  primaryPort = await primaryDaemon();
});
afterAll(() => { for (const s of servers) s.close(); });
afterEach(() => { vi.unstubAllEnvs(); seen.length = 0; });

function useRegistry(hosts: HostRegistry["hosts"]) { registry = { hosts }; }

/** Opens this daemon's terminal socket and collects what arrives until it closes or `until` holds. */
function openTerminal(path: string, send: string[] = [], until?: (frames: Array<string | Uint8Array>) => boolean) {
  return new Promise<{ frames: Array<string | Uint8Array>; code?: number; reason?: string }>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${primaryPort}${path}`);
    ws.binaryType = "arraybuffer";
    const frames: Array<string | Uint8Array> = [];
    const done = (extra: { code?: number; reason?: string } = {}) => { resolve({ frames, ...extra }); };
    ws.onopen = () => { for (const s of send) ws.send(s); };
    ws.onmessage = (e) => {
      frames.push(typeof e.data === "string" ? e.data : new Uint8Array(e.data as ArrayBuffer));
      if (until?.(frames)) { ws.close(); done(); }
    };
    ws.onclose = (e) => done({ code: e.code, reason: e.reason });
  });
}

describe("a seat's terminal on a registered machine", () => {
  it("relays that machine's terminal both ways when its own terminal token equals the registry credential, which never reaches the client", async () => {
    vi.stubEnv("PAIR_BEARER", TARGET_TOKEN);
    useRegistry([{ id: "pair", transport: "http", url: `http://127.0.0.1:${tokenTarget}`, bearer_env: "PAIR_BEARER" }]);
    const got = await openTerminal("/api/terminal/dev-impl%40lab?host=pair", [JSON.stringify({ type: "text", text: "hi" })],
      (frames) => frames.length >= 2);
    expect(got.frames).toEqual(["screen of dev-impl@lab", `typed ${JSON.stringify({ type: "text", text: "hi" })}`]);
    expect(seen.filter((s) => s.authorization === `Bearer ${TARGET_TOKEN}`).length).toBeGreaterThan(0);
    expect(JSON.stringify(got.frames)).not.toContain(TARGET_TOKEN);
  });

  it("passes the geometry frame through as binary when asked", async () => {
    vi.stubEnv("PAIR_BEARER", TARGET_TOKEN);
    useRegistry([{ id: "pair", transport: "http", url: `http://127.0.0.1:${tokenTarget}`, bearer_env: "PAIR_BEARER" }]);
    const got = await openTerminal("/api/terminal/s1?host=pair&geometry=1", [], (frames) => frames.length >= 2);
    expect(got.frames[0]).toBe("screen of s1");
    expect(got.frames[1]).toBeInstanceOf(Uint8Array);
    expect(JSON.parse(new TextDecoder().decode(got.frames[1] as Uint8Array))).toEqual({ type: "geometry", cols: 120, rows: 40 });
    expect(seen.at(-1)?.path).toContain("geometry=1");
  });

  it("works with no token at all on a tokenless machine with a URL-only entry", async () => {
    useRegistry([{ id: "open", transport: "http", url: `http://127.0.0.1:${openTarget}` }]);
    const got = await openTerminal("/api/terminal/s2?host=open", [], (frames) => frames.length >= 1);
    expect(got.frames).toEqual(["screen of s2"]);
    expect(seen.every((s) => s.authorization === undefined)).toBe(true);
  });

  it("sends a credential the transport carries (a space, a tab, a Latin-1 byte) as it is, and that machine's terminal opens", async () => {
    vi.stubEnv("PAIR_BEARER", SPACED_TOKEN);
    useRegistry([{ id: "pair", transport: "http", url: `http://127.0.0.1:${spacedTarget}`, bearer_env: "PAIR_BEARER" }]);
    const got = await openTerminal("/api/terminal/s6?host=pair", [], (frames) => frames.length >= 1);
    expect(got.frames).toEqual(["screen of s6"]);
    expect(seen.filter((s) => s.authorization === `Bearer ${SPACED_TOKEN}`).length).toBe(2); // the check, then the upgrade
  });

  it("keeps a registered base path: the check and the terminal both go under it, and the terminal opens", async () => {
    useRegistry([{ id: "gw", transport: "http", url: `http://127.0.0.1:${basePathTarget}/rig-a` }]);
    const got = await openTerminal("/api/terminal/s8?host=gw", [], (frames) => frames.length >= 1);
    expect(got.frames).toEqual(["screen of s8"]);
    expect(seen.map((s) => s.path)).toEqual(["/rig-a/api/terminal/s8", "/rig-a/api/terminal/s8"]); // the check, then the upgrade
  });

  it("settles at its bound when that machine answers the check but never the upgrade", async () => {
    useRegistry([{ id: "open", transport: "http", url: `http://127.0.0.1:${openTarget}` }]);
    const started = Date.now();
    const got = await openTerminal("/api/terminal/hang?host=open", [JSON.stringify({ type: "text", text: "queued" })]);
    const elapsed = Date.now() - started;
    expect({ code: got.code, reason: got.reason, frames: got.frames }).toEqual({ code: 4503, reason: "unavailable", frames: [] });
    expect(elapsed).toBeGreaterThanOrEqual(900); // this primary bounds the upgrade at 1 s
    expect(elapsed).toBeLessThan(5_000);
  });

  it("gives a wrong credential of that kind that machine's own rejection (4403), not a refusal here", async () => {
    vi.stubEnv("PAIR_BEARER", "a wrong token\twith é");
    useRegistry([{ id: "pair", transport: "http", url: `http://127.0.0.1:${spacedTarget}`, bearer_env: "PAIR_BEARER" }]);
    const got = await openTerminal("/api/terminal/s7?host=pair");
    expect({ code: got.code, reason: got.reason }).toEqual({ code: 4403, reason: "refused" });
    expect(seen.length).toBe(1); // that machine's check answered; nothing was refused before it
  });

  it.each([
    ["that machine rejects the credential presented (a different or wrong token)", "pair", 4403, "refused"],
    ["this daemon's credential for that machine is missing here", "nocred", 4401, "credential"],
    ["no registered machine has that id", "nowhere", 4404, "unknown-host"],
    ["that machine doesn't answer", "gone", 4503, "unavailable"],
    ["that machine is registered over ssh only", "ssh", 4409, "ssh-only"],
  ] as const)("closes with a code a client can tell apart when %s", async (_case, host, code, reason) => {
    vi.stubEnv("PAIR_BEARER", "the-wrong-token");
    useRegistry([
      { id: "pair", transport: "http", url: `http://127.0.0.1:${tokenTarget}`, bearer_env: "PAIR_BEARER" },
      { id: "nocred", transport: "http", url: `http://127.0.0.1:${tokenTarget}`, bearer_env: "PAIR_BEARER_NOT_SET_HERE" },
      { id: "gone", transport: "http", url: `http://127.0.0.1:${closedPort}` },
      { id: "ssh", transport: "ssh", target: "ssh.test", user: "me" } as never,
    ]);
    const got = await openTerminal(`/api/terminal/s3?host=${host}`);
    expect({ code: got.code, reason: got.reason, frames: got.frames }).toEqual({ code, reason, frames: [] });
  });

  it("passes that machine's own close through (a seat that isn't running)", async () => {
    useRegistry([{ id: "open", transport: "http", url: `http://127.0.0.1:${openTarget}` }]);
    const got = await openTerminal("/api/terminal/stopped?host=open");
    expect({ code: got.code, reason: got.reason }).toEqual({ code: 1011, reason: "terminal attach failed" });
  });

  it("settles the client promptly when the check passes but that machine's upgrade fails, keeping no upstream", async () => {
    useRegistry([{ id: "open", transport: "http", url: `http://127.0.0.1:${openTarget}` }]);
    const started = Date.now();
    const got = await openTerminal("/api/terminal/noupgrade?host=open", [JSON.stringify({ type: "text", text: "queued" })]);
    expect({ code: got.code, reason: got.reason, frames: got.frames }).toEqual({ code: 4503, reason: "unavailable", frames: [] });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(seen.filter((s) => s.path.startsWith("/api/terminal/noupgrade")).length).toBe(2); // the check, then the one upgrade
  });

  it("still makes the real attempt when the check gets a server error, and the terminal opens", async () => {
    useRegistry([{ id: "open", transport: "http", url: `http://127.0.0.1:${openTarget}` }]);
    const got = await openTerminal("/api/terminal/busy?host=open", [], (frames) => frames.length >= 1);
    expect(got.frames).toEqual(["screen of busy"]);
  });

  it.each([
    ["a credential with a line break in it", { id: "pair", transport: "http" as const, url: "TARGET", bearer_env: "PAIR_BEARER" }, "tok-part-one\nsecret-part-two"],
    ["a credential with another control character in it", { id: "pair", transport: "http" as const, url: "TARGET", bearer_env: "PAIR_BEARER" }, "tok-part-one\x01secret-part-two"],
    ["a credential with a character above U+00FF in it", { id: "pair", transport: "http" as const, url: "TARGET", bearer_env: "PAIR_BEARER" }, "tok-part-one€secret-part-two"],
    ["a URL with a user name and password in it", { id: "pair", transport: "http" as const, url: "http://someone:url-secret-part@127.0.0.1:1" }, ""],
    ["a URL that isn't one", { id: "pair", transport: "http" as const, url: "not a url at all: url-secret-part" }, ""],
  ])("closes 4400 invalid-entry for %s, and no credential or URL bytes reach the log", async (_case, entry, credential) => {
    if (credential) vi.stubEnv("PAIR_BEARER", credential);
    useRegistry([{ ...entry, url: entry.url === "TARGET" ? `http://127.0.0.1:${tokenTarget}` : entry.url }]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const got = await openTerminal("/api/terminal/s5?host=pair");
      expect({ code: got.code, reason: got.reason }).toEqual({ code: 4400, reason: "invalid-entry" });
      const logged = warn.mock.calls.flat().join(" ");
      expect(logged).toContain("invalid-entry");
      for (const piece of ["tok-part-one", "secret-part-two", "url-secret-part", "someone"]) expect(logged).not.toContain(piece);
    } finally { warn.mockRestore(); }
  });

  it("keeps a plain GET on a terminal path with a remote host refused at the edge", async () => {
    useRegistry([{ id: "open", transport: "http", url: `http://127.0.0.1:${openTarget}` }]);
    const res = await fetch(`http://127.0.0.1:${primaryPort}/api/terminal/status?host=open`);
    expect(res.status).not.toBe(200);
    expect(await res.text()).not.toContain('"local":true');
  });
});
