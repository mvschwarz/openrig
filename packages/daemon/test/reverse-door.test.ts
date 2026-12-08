// PROOF (a sign-in door): a machine whose daemon sits behind a sign-in door must not be reachable around that door over the reverse
// channel. On such a machine the dialer delivers every frame to the DOOR's own daemon listener (OPENRIG_REVERSE_ENTRANCE), never to the
// daemon's raw listener; the home's reverse entry names a headers file (the person's renewed Openrig-Door-Pass), read per request, and the
// channel carries that one header by name, untouched, on HTTP frames and on a terminal's ws-open. The door decides, as for any request.
// Two daemons in one process on loopback: the HOME (the real read-through edge, the real terminal relay, the channel route and context)
// and a stand-in DOOR in front of the machine, which admits only a request with the right pass. The machine's dialer is the real one.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { createNodeWebSocket } from "@hono/node-ws";
import { serve, type ServerType } from "@hono/node-server";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostReadThrough } from "../src/domain/hosts/read-through.js";
import { registerTerminalWs } from "../src/routes/terminal-ws.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { validateHostRegistry, type HostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";
import { ReverseChannelHub, registerReverseChannelRoute, reverseChannelContext, runReverseChannelDialer, reverseHostUrl } from "../src/domain/hosts/reverse-channel.js";
import { HomeDialer, reverseEntrance } from "../src/domain/hosts/home-dialer.js";

const TOKEN = "machine-operator-token-not-a-secret";
const PASS = "door-pass-one";
const servers: ServerType[] = [];
const listen = (app: Hono, inject: (s: ServerType) => void) => new Promise<number>((resolve) => {
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port));
  inject(server); servers.push(server);
});
const until = async (cond: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error("condition not met in time"); await new Promise((r) => setTimeout(r, 10)); }
};

// ---- the machine's sign-in door (stand-in): it admits only a request carrying the right pass, then answers as the daemon behind it ----
let redirectTo = 0;
const sinkSaw: Array<string | undefined> = [];
const doorSaw: Array<{ path: string; pass?: string; authorization?: string }> = [];
async function door(): Promise<number> {
  const app = new Hono();
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  app.use("*", async (c, next) => {
    doorSaw.push({ path: new URL(c.req.url).pathname, pass: c.req.header("openrig-door-pass"), authorization: c.req.header("authorization") });
    if (c.req.header("openrig-door-pass") !== PASS) return c.json({ error: "closed" }, 401);
    await next();
  });
  app.get("/api/ps", (c) => redirectTo ? c.redirect(`http://127.0.0.1:${redirectTo}/api/ps`, 302) : c.json([{ rigId: "behind-the-door", nodeCount: 1 }]));
  app.get("/api/terminal/:session", upgradeWebSocket((c) => ({
    onOpen(_e, ws) { ws.send(`through the door to ${c.req.param("session")}`); },
  })));
  return listen(app, injectWebSocket as never);
}

// ---- the home: its reverse entry for the machine names the person's headers file ----
const dir = mkdtempSync(join(tmpdir(), "reverse-door-"));
const headersFile = join(dir, "m1.headers");
const writePass = (pass: string) => writeFileSync(headersFile, `Openrig-Door-Pass: ${pass}\n`, { mode: 0o600 });
process.env.DOOR_MACHINE_TOKEN = TOKEN;
const loaded = validateHostRegistry({ hosts: [{ id: "m1", transport: "reverse", bearer_env: "DOOR_MACHINE_TOKEN", headers_file: headersFile }] }, "test");
if (!loaded.ok) throw new Error(loaded.error);
const registry: HostRegistry = loaded.registry;
const hub = new ReverseChannelHub({ pingMs: 200 });
let homePort = 0, doorPort = 0, sinkPort = 0;
async function home(): Promise<number> {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("hostRegistryLoader" as never, (() => ({ ok: true, registry })) as never);
    c.set("remoteFetchImpl" as never, (async () => { throw new Error("the home must not dial anything"); }) as never);
    await next();
  });
  app.use("*", reverseChannelContext(hub));
  app.use("/api/*", hostReadThrough());
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  registerReverseChannelRoute(app, upgradeWebSocket as never, hub, { loadRegistry: () => ({ ok: true, registry }), env: { DOOR_MACHINE_TOKEN: TOKEN } });
  registerTerminalWs(app, upgradeWebSocket as never, { bearerToken: null, remoteOpenTimeoutMs: 2_000 });
  return listen(app, injectWebSocket as never);
}

let dialer: AbortController | null = null;
beforeAll(async () => {
  setSelfHostId("host-home");
  const sink = new Hono();
  sink.get("/api/ps", (c) => { sinkSaw.push(c.req.header("openrig-door-pass")); return c.json([{ rigId: "redirect-sink", nodeCount: 1 }]); });
  sinkPort = await listen(sink, () => {});
  doorPort = await door();
  homePort = await home();
  // The machine's dialer, with the door's daemon listener as its entrance (what OPENRIG_REVERSE_ENTRANCE gives it).
  const entrance = reverseEntrance(`http://127.0.0.1:${doorPort}`);
  if (entrance.kind !== "door") throw new Error("entrance");
  dialer = new AbortController();
  void runReverseChannelDialer({ homeUrl: `http://127.0.0.1:${homePort}`, hostId: "m1", token: TOKEN, localUrl: entrance.url, signal: dialer.signal, random: () => 0.5 });
  await until(() => hub.isConnected("m1"));
});
afterAll(() => { dialer?.abort(); for (const s of servers) s.close(); setSelfHostId(null); });
afterEach(() => { doorSaw.length = 0; sinkSaw.length = 0; redirectTo = 0; });

describe("reverse channel behind a sign-in door", () => {
  it("a read from the home carries the pass from the entry's headers file (read per request) and the pairing token; the door admits it", async () => {
    writePass(PASS);
    const ok = await fetch(`http://127.0.0.1:${homePort}/api/ps?host=m1`);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual([{ rigId: "behind-the-door", nodeCount: 1 }]);
    expect(doorSaw).toEqual([{ path: "/api/ps", pass: PASS, authorization: `Bearer ${TOKEN}` }]);
    // The renewer replaced the pass with one the door no longer admits: the next request carries the new one, and the door refuses it.
    writePass("an-expired-pass");
    const refused = await fetch(`http://127.0.0.1:${homePort}/api/ps?host=m1`);
    expect(refused.status).not.toBe(200);
    expect(doorSaw.at(-1)).toMatchObject({ path: "/api/ps", pass: "an-expired-pass" });
  });

  it("a terminal opened from the home carries the pass on its ws-open, and the door admits the socket", async () => {
    writePass(PASS);
    const frames = await new Promise<string[]>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${homePort}/api/terminal/lead%40lab?host=m1`);
      const got: string[] = [];
      ws.onmessage = (e) => { got.push(String(e.data)); ws.close(); };
      ws.onclose = () => resolve(got);
    });
    expect(frames).toEqual(["through the door to lead@lab"]);
    expect(doorSaw.filter((s) => s.path === "/api/terminal/lead@lab" || s.path === "/api/terminal/lead%40lab").every((s) => s.pass === PASS)).toBe(true);
    expect(doorSaw.some((s) => s.path.startsWith("/api/terminal/"))).toBe(true);
  });
});

describe("the dialer's entrance (OPENRIG_REVERSE_ENTRANCE)", () => {
  it("unset is the daemon's own listener; set, it must be http on a loopback host with no path, or it serves nothing", () => {
    expect(reverseEntrance(undefined)).toEqual({ kind: "listener" });
    expect(reverseEntrance("  ")).toEqual({ kind: "listener" });
    expect(reverseEntrance("http://127.0.0.1:9441")).toEqual({ kind: "door", url: "http://127.0.0.1:9441" });
    expect(reverseEntrance("http://localhost:9441/")).toEqual({ kind: "door", url: "http://localhost:9441" });
    expect(reverseEntrance("http://[::1]:9441")).toEqual({ kind: "door", url: "http://[::1]:9441" });
    for (const bad of ["https://127.0.0.1:9441", "http://10.0.0.5:9441", "http://door.example:9441", "http://127.0.0.1:9441/api", "http://u:p@127.0.0.1:9441", "not a url"]) {
      expect(reverseEntrance(bad).kind, bad).toBe("invalid");
    }
  });

  it("an entrance it can't use fails closed: no dial, and linking says why (never the daemon's own listener)", async () => {
    const lines: string[] = [];
    const entrance = reverseEntrance("http://door.example:9441");
    const d = new HomeDialer({ home: () => dir, token: TOKEN, log: (l) => lines.push(l),
      localProblem: () => (entrance.kind === "invalid" ? entrance.why : null),
      localUrl: () => (entrance.kind === "door" ? entrance.url : entrance.kind === "invalid" ? null : "http://127.0.0.1:7433") });
    expect(() => d.link("http://home.invalid", "A".repeat(22))).toThrow(/OPENRIG_REVERSE_ENTRANCE must be http:\/\/ on this machine's loopback address/);
    writeFileSync(join(dir, "dial-home.json"), JSON.stringify({ homeUrl: "http://home.invalid", hostId: "m1", pairedAt: "2026-01-01T00:00:00Z" }));
    d.start();
    expect(lines.some((l) => l.startsWith("[dial-home] not dialing: OPENRIG_REVERSE_ENTRANCE"))).toBe(true);
    expect(d.status().state).not.toBe("connected");
  });

  it("behind a door, a link attempt's pairing requests go to the daemon itself and the home's steady frames go through the door", async () => {
    // The attempt comes before pairing, so the home holds no pass for this machine's door: its restricted pairing requests (the pair
    // request this machine's own person approves) go to the daemon's own listener. Every frame after pairing still enters by the door.
    const home = mkdtempSync(join(tmpdir(), "door-attempt-"));
    const entrance = reverseEntrance("http://127.0.0.1:9441");
    let attemptUrl = "", dialUrl = "";
    const d = new HomeDialer({ home: () => home, token: TOKEN,
      localProblem: () => (entrance.kind === "invalid" ? entrance.why : null),
      localUrl: () => (entrance.kind === "door" ? entrance.url : null), ownUrl: () => "http://127.0.0.1:7433",
      attemptDial: async (o) => { attemptUrl = o.localUrl; return { outcome: "approved", hostId: "m1" }; },
      dial: async (o) => { dialUrl = o.localUrl; await new Promise((r) => o.signal.addEventListener("abort", r, { once: true })); } });
    expect((await d.link("http://home.invalid", "A".repeat(22))).outcome).toBe("approved");
    expect(attemptUrl).toBe("http://127.0.0.1:7433");
    expect(dialUrl).toBe("http://127.0.0.1:9441");
    d.stop();
    // An entrance it can't use still fails closed, whatever the daemon's own listener is.
    const bad = reverseEntrance("http://door.example:9441");
    const closed = new HomeDialer({ home: () => home, token: TOKEN, ownUrl: () => "http://127.0.0.1:7433",
      localProblem: () => (bad.kind === "invalid" ? bad.why : null), localUrl: () => (bad.kind === "door" ? bad.url : null) });
    expect(() => closed.link("http://home.invalid", "A".repeat(22))).toThrow(/OPENRIG_REVERSE_ENTRANCE must be http:\/\//);
  });
});

// Uses only an invented pass and loopback fixture servers.
it("an entrance redirect does not carry the selected door pass to a different listener", async () => {
  writePass(PASS); redirectTo = sinkPort;
  const r = await fetch(`http://127.0.0.1:${homePort}/api/ps?host=m1`);
  await r.text();
  expect(sinkSaw).toEqual([]);
  expect(doorSaw.some((s) => s.pass === PASS)).toBe(true);
  expect(r.status).not.toBe(200);
});

it.each(["manual", "error", "follow"] as const)("the channel keeps the caller's %s redirect choice", async (redirect) => {
  writePass(PASS); redirectTo = sinkPort;
  const request = hub.fetchVia(undefined)(`${reverseHostUrl("m1")}/api/ps`, { redirect, headers: { "Openrig-Door-Pass": PASS, Authorization: `Bearer ${TOKEN}` } });
  if (redirect === "error") { await expect(request).rejects.toBeDefined(); expect(sinkSaw).toEqual([]); return; }
  const r = await request; await r.text();
  expect(r.status).toBe(redirect === "manual" ? 302 : 200);
  expect(sinkSaw).toEqual(redirect === "manual" ? [] : [PASS]);
});
