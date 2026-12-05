// PROOF (C4): a machine with no route in dials its home daemon and holds a reverse channel; the home serves its EXISTING
// remote paths for that machine over it. Two daemons in one process on loopback:
// - the HOME runs the real read-through edge, the real transport routes (Talk) and the real terminal relay, plus the
//   channel route and context. Its registry has NO URL for the peer (a `transport: reverse` entry), and its outbound fetch
//   is a spy that fails the test if the home ever dials anything: everything for the peer rides the channel.
// - the PEER's own daemon is a stand-in on loopback (its /api/ps, /api/queue/list, /api/transport/send and /capture, and a
//   terminal socket like terminal-remote-relay.test.ts's), with its own bearer. The peer's dialer is the real one.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createNodeWebSocket } from "@hono/node-ws";
import { serve, type ServerType } from "@hono/node-server";
import { hostReadThrough } from "../src/domain/hosts/read-through.js";
import { transportRoutes } from "../src/routes/transport.js";
import { registerTerminalWs } from "../src/routes/terminal-ws.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateHostRegistry, type HostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";
import { addHostEntry } from "../src/domain/hosts/hosts-registry-writer.js";
import {
  ReverseChannelHub, peerAllows, registerReverseChannelRoute, reverseChannelContext, runReverseChannelDialer,
  type DialerEvent,
} from "../src/domain/hosts/reverse-channel.js";

const LINK_TOKEN = "link-token-for-mini-not-a-secret";
const PEER_LOCAL_TOKEN = "peer-own-daemon-token-not-a-secret";
const servers: ServerType[] = [];
const listen = (app: Hono, inject: (s: ServerType) => void) => new Promise<number>((resolve) => {
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port));
  inject(server);
  servers.push(server);
});
const until = async (cond: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error("condition not met in time"); await new Promise((r) => setTimeout(r, 10)); }
};

// ---- the peer's own daemon (stand-in) ----
interface PeerCall { method: string; path: string; authorization?: string; session?: string; relay?: string; body?: Record<string, unknown> }
const peerCalls: PeerCall[] = [];
let holdSend: Promise<void> | null = null;
let holdRead: Promise<void> | null = null;
async function peerDaemon(): Promise<number> {
  const app = new Hono();
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  app.use("*", async (c, next) => {
    const body = c.req.method === "POST" ? await c.req.raw.clone().json().catch(() => undefined) as Record<string, unknown> : undefined;
    peerCalls.push({ method: c.req.method, path: c.req.url.replace(/^https?:\/\/[^/]+/, ""), authorization: c.req.header("authorization"),
      session: c.req.header("x-openrig-session"), relay: c.req.header("x-openrig-relay"), body });
    if (c.req.header("authorization") !== `Bearer ${PEER_LOCAL_TOKEN}`) return c.json({ error: "unauthorized" }, 401);
    await next();
  });
  app.get("/api/ps", async (c) => { if (holdRead) await holdRead; return c.json([{ rigId: "peer-rig", name: "peer-rig", nodeCount: 2 }]); });
  app.get("/api/queue/list", (c) => c.json({ rows: [{ qitemId: "q1", destinationSession: c.req.query("destinationSession") }] }, 200,
    { "X-OpenRig-Limit": c.req.query("limit") ?? "", "X-OpenRig-Truncated": "true" }));
  app.get("/api/admin-only", (c) => c.json({ secret: "should never cross" }));
  app.post("/api/transport/send", async (c) => {
    if (holdSend) await holdSend;
    const body = await c.req.json() as { session: string };
    return c.json({ ok: true, sessionName: body.session, sent: true, verified: false });
  });
  app.post("/api/transport/capture", async (c) => c.json({ ok: true, sessionName: (await c.req.json() as { session: string }).session, content: "peer screen" }));
  app.get("/api/terminal/:session", upgradeWebSocket((c) => ({
    onOpen(_e, ws) {
      ws.send(`screen of ${c.req.param("session")}`);
      if (c.req.query("geometry") === "1") ws.send(new TextEncoder().encode(JSON.stringify({ type: "geometry", cols: 120, rows: 40 })));
    },
    onMessage(e, ws) { ws.send(`typed ${String(e.data)}`); },
  })));
  return listen(app, injectWebSocket as never);
}

// ---- the home daemon ----
const REGISTRY_YAML_EQUIVALENT = {
  hosts: [
    { id: "mini", transport: "reverse", bearer_env: "MINI_LINK_TOKEN" },
    // An ordinary http host in the same registry: it must still go out through the ordinary fetch, untouched.
    { id: "vps", transport: "http", url: "http://vps.test:7433" },
  ],
};
const loaded = validateHostRegistry(REGISTRY_YAML_EQUIVALENT, "test");
if (!loaded.ok) throw new Error(loaded.error);
const registry: HostRegistry = loaded.registry;
const homeDialsOut: string[] = [];
const hub = new ReverseChannelHub({ pingMs: 100 });
let refuseDials = false;
let homePort = 0;
async function homeDaemon(): Promise<number> {
  const app = new Hono();
  // The home's own outbound world: anything it dials lands here. Only the http host may appear.
  const spyFetch = (async (input: RequestInfo | URL) => {
    homeDialsOut.push(String(input));
    return new Response(JSON.stringify({ from: "vps" }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  app.use("*", async (c, next) => {
    c.set("hostRegistryLoader" as never, (() => ({ ok: true, registry })) as never);
    c.set("remoteFetchImpl" as never, spyFetch as never);
    c.set("remoteSocketImpl" as never, ((url: string) => { homeDialsOut.push(url); throw new Error("home must not open sockets out"); }) as never);
    // This home's local transport must never be used for the peer's seats.
    c.set("sessionTransport" as never, { resolveSessions: vi.fn(async () => ({ ok: false, code: "not_found", error: "not here" })), send: vi.fn(), capture: vi.fn() } as never);
    await next();
  });
  app.use("*", reverseChannelContext(hub));
  app.use("/api/*", hostReadThrough());
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  registerReverseChannelRoute(app, upgradeWebSocket as never, hub, {
    loadRegistry: () => ({ ok: true, registry }), env: { MINI_LINK_TOKEN: LINK_TOKEN }, refuse: () => refuseDials,
  });
  registerTerminalWs(app, upgradeWebSocket as never, { bearerToken: null, remoteOpenTimeoutMs: 2_000 });
  app.route("/api/transport", transportRoutes());
  return listen(app, injectWebSocket as never);
}

let peerPort = 0;
let dialer: AbortController | null = null;
let events: DialerEvent[] = [];
function startDialer(over: Partial<Parameters<typeof runReverseChannelDialer>[0]> = {}) {
  dialer = new AbortController();
  events = [];
  void runReverseChannelDialer({
    homeUrl: `http://127.0.0.1:${homePort}`, hostId: "mini", token: LINK_TOKEN,
    localUrl: `http://127.0.0.1:${peerPort}`, localToken: PEER_LOCAL_TOKEN, signal: dialer.signal,
    random: () => 0.5, onEvent: (e) => events.push(e), ...over,
  });
}
async function stopDialer() { dialer?.abort(); dialer = null; await until(() => !hub.isConnected("mini")); }

beforeAll(async () => {
  setSelfHostId("host-home");
  peerPort = await peerDaemon();
  homePort = await homeDaemon();
});
afterAll(async () => { dialer?.abort(); for (const s of servers) s.close(); setSelfHostId(null); });
afterEach(async () => {
  holdSend = null; holdRead = null; refuseDials = false;
  await stopDialer().catch(() => {});
  // The home never dialed the peer: the only outbound call it may make is to the ordinary http host.
  expect(homeDialsOut.filter((u) => !u.startsWith("http://vps.test"))).toEqual([]);
  homeDialsOut.length = 0; peerCalls.length = 0;
});

const home = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${homePort}${path}`, init);
const sendTalk = (body: Record<string, unknown>) => home("/api/transport/send", { method: "POST",
  headers: { "Content-Type": "application/json", "X-OpenRig-Session": "lead@lab" }, body: JSON.stringify(body) });
function openTerminal(path: string, send: string[] = [], stop?: (f: Array<string | Uint8Array>) => boolean) {
  return new Promise<{ frames: Array<string | Uint8Array>; code?: number }>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${homePort}${path}`);
    ws.binaryType = "arraybuffer";
    const frames: Array<string | Uint8Array> = [];
    ws.onopen = () => { for (const s of send) ws.send(s); };
    ws.onmessage = (e) => {
      frames.push(typeof e.data === "string" ? e.data : new Uint8Array(e.data as ArrayBuffer));
      if (stop?.(frames)) { ws.close(); resolve({ frames }); }
    };
    ws.onclose = (e) => resolve({ frames, code: e.code });
  });
}

describe("reverse channel: what rides it", () => {
  it("reads: GET /api/ps and /api/queue/list for the peer are served over its channel, verbatim, with the page markers", async () => {
    startDialer();
    await until(() => hub.isConnected("mini"));
    const ps = await home("/api/ps?host=mini");
    expect(ps.status).toBe(200);
    expect(await ps.json()).toEqual([{ rigId: "peer-rig", name: "peer-rig", nodeCount: 2 }]);
    const list = await home("/api/queue/list?host=mini&destinationSession=dev%40lab&limit=1");
    expect(list.status).toBe(200);
    expect(list.headers.get("x-openrig-limit")).toBe("1");
    expect(list.headers.get("x-openrig-truncated")).toBe("true");
    expect(await list.json()).toEqual({ rows: [{ qitemId: "q1", destinationSession: "dev@lab" }] });
    // The host envelope was stripped; the peer's daemon saw its own bearer, never the link credential.
    expect(peerCalls.map((c) => c.path)).toEqual(["/api/ps", "/api/queue/list?destinationSession=dev%40lab&limit=1"]);
    expect(peerCalls.every((c) => c.authorization === `Bearer ${PEER_LOCAL_TOKEN}`)).toBe(true);
  });

  it("an ordinary http host in the same registry still goes out through the ordinary fetch, unchanged", async () => {
    const res = await home("/api/ps?host=vps");
    expect(await res.json()).toEqual({ from: "vps" });
    expect(homeDialsOut).toEqual(["http://vps.test:7433/api/ps"]);
  });

  it("the home's edge still refuses what it always refused, and the peer refuses anything outside its own grant", async () => {
    startDialer();
    await until(() => hub.isConnected("mini"));
    expect((await home("/api/admin-only?host=mini")).status).toBe(403); // the read-through allowlist, unchanged
    // A request crafted past the home's edge (straight onto the channel) meets the peer's own check.
    const direct = hub.fetchVia(undefined);
    const crafted = await direct("http://reverse-channel.openrig.invalid/mini/api/admin-only");
    expect(crafted.status).toBe(403);
    expect(await crafted.json()).toMatchObject({ error: "reverse_channel_path_not_allowed" });
    // A dot-segment walk out of an allowed prefix is normalised before the check, so it is the refused path it names.
    const walked = await direct("http://reverse-channel.openrig.invalid/mini/api/slices/a/doc/../../../admin-only");
    expect(walked.status).toBe(403);
    expect(peerCalls.filter((c) => c.path.startsWith("/api/admin-only"))).toEqual([]);
    // An encoded slash stays one segment under the allowed doc prefix: it reaches the peer's slice-doc route as that,
    // never /api/admin-only (what the real doc route does with it is that route's own business, as on the http path).
    const encoded = await direct("http://reverse-channel.openrig.invalid/mini/api/slices/a/doc/..%2F..%2F..%2Fadmin-only");
    expect(encoded.status).toBe(404);
    expect(peerCalls.map((c) => c.path)).toEqual(["/api/slices/a/doc/..%2F..%2F..%2Fadmin-only"]);
    expect(peerAllows("GET", "/api/slices/a/doc/../../../admin-only", false).ok).toBe(false);
    expect(peerAllows("POST", "/api/queue/create", false).ok).toBe(false);
  });

  it("Talk: a send and a capture to a peer seat are delivered by the peer's own transport routes, origin triple re-stamped", async () => {
    startDialer();
    await until(() => hub.isConnected("mini"));
    const res = await sendTalk({ host: "mini", session: "dev@lab", text: "Which audience?" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, host: "mini", session: "dev@lab", outcome: "delivered" });
    const call = peerCalls.find((c) => c.path === "/api/transport/send")!;
    expect(call.session).toBe("lead@lab@host-home");
    expect(call.relay).toBe("host-home");
    expect(String(call.body?.text).split("\n")[0]).toBe("From: lead@lab@host-home");
    const cap = await home("/api/transport/capture", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ host: "mini", session: "dev@lab" }) });
    expect(cap.status).toBe(200);
    expect(await cap.json()).toMatchObject({ content: "peer screen", host: "mini" });
  });

  it("stream: the peer seat's terminal is relayed both ways over the channel, the binary geometry frame included", async () => {
    startDialer();
    await until(() => hub.isConnected("mini"));
    const got = await openTerminal("/api/terminal/dev%40lab?host=mini&geometry=1", [JSON.stringify({ type: "text", text: "hi" })],
      (f) => f.length >= 3);
    expect(got.frames[0]).toBe("screen of dev@lab");
    expect(JSON.parse(new TextDecoder().decode(got.frames[1] as Uint8Array))).toEqual({ type: "geometry", cols: 120, rows: 40 });
    expect(got.frames[2]).toBe(`typed ${JSON.stringify({ type: "text", text: "hi" })}`);
  });
});

describe("reverse channel: offline and unknown outcomes", () => {
  it("with no channel: a read is 502 remote_read_failed (unreachable), a send is unavailable (never reached), a terminal closes 4503", async () => {
    expect(hub.isConnected("mini")).toBe(false);
    const read = await home("/api/ps?host=mini");
    expect(read.status).toBe(502);
    expect(await read.json()).toMatchObject({ error: "remote_read_failed", hostId: "mini", failureClass: "unreachable" });
    const send = await sendTalk({ host: "mini", session: "dev@lab", text: "hello?" });
    expect(send.status).toBe(502);
    expect(await send.json()).toMatchObject({ ok: false, outcome: "unavailable" });
    const term = await openTerminal("/api/terminal/dev%40lab?host=mini");
    expect(term.code).toBe(4503);
    expect(peerCalls).toEqual([]);
  });

  it("a channel that drops mid-send: the send is unconfirmed (202), never retried, and nothing replays after the redial", async () => {
    let release!: () => void;
    holdSend = new Promise<void>((r) => { release = r; });
    startDialer();
    await until(() => hub.isConnected("mini"));
    const inFlight = sendTalk({ host: "mini", session: "dev@lab", text: "deploy now?" });
    await until(() => peerCalls.some((c) => c.path === "/api/transport/send"));
    hub.detach("mini", 1012, "simulated drop"); // the link drops with the send handed to the peer's daemon
    const res = await inFlight;
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ ok: false, outcome: "unconfirmed" });
    // The dialer redials on its own and the channel is back.
    await until(() => hub.isConnected("mini") && events.filter((e) => e.kind === "open").length === 2);
    release();
    // The peer's daemon finished that one send; its answer had nowhere to go and was discarded, not carried over.
    await until(() => events.some((e) => e.kind === "discarded-answer"));
    await new Promise((r) => setTimeout(r, 300));
    expect(peerCalls.filter((c) => c.path === "/api/transport/send")).toHaveLength(1);
    // A read on the new channel works; nothing else crossed.
    expect((await home("/api/ps?host=mini")).status).toBe(200);
    expect(peerCalls.map((c) => c.path)).toEqual(["/api/transport/send", "/api/ps"]);
  });

  it("a channel that drops mid-read: the read is 502 unreachable, and the late answer is discarded", async () => {
    let release!: () => void;
    holdRead = new Promise<void>((r) => { release = r; });
    startDialer();
    await until(() => hub.isConnected("mini"));
    const pending = home("/api/ps?host=mini");
    await until(() => peerCalls.some((c) => c.path === "/api/ps"));
    hub.detach("mini", 1012, "simulated drop");
    const res = await pending;
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: "remote_read_failed", hostId: "mini", failureClass: "unreachable" });
    release();
    expect(peerCalls.filter((c) => c.path === "/api/ps")).toHaveLength(1);
  });

  it("a live terminal ends 4503 when the channel drops", async () => {
    startDialer();
    await until(() => hub.isConnected("mini"));
    const got = await openTerminal("/api/terminal/s1?host=mini", [], (f) => { if (f.length === 1) hub.detach("mini", 1012, "drop"); return false; });
    expect(got.frames[0]).toBe("screen of s1");
    expect(got.code).toBe(4503);
  });
});

describe("reverse channel: dialing", () => {
  it("redials with #4175's backoff (250 ms doubling, times the jitter factor) while refused, and a channel that opens starts the count over", async () => {
    refuseDials = true;
    startDialer(); // random 0.5 -> factor 1.0 exactly
    await until(() => events.filter((e) => e.kind === "closed").length >= 3, 5_000);
    expect(events.filter((e) => e.kind === "closed").slice(0, 3).map((e) => (e as { delayMs: number }).delayMs)).toEqual([250, 500, 1000]);
    refuseDials = false;
    await until(() => hub.isConnected("mini"), 5_000);
    const before = events.length;
    hub.detach("mini", 1012, "drop");
    await until(() => events.slice(before).some((e) => e.kind === "closed"));
    expect(events.slice(before).find((e) => e.kind === "closed")).toMatchObject({ failures: 1, delayMs: 250 });
    await until(() => hub.isConnected("mini"));
  });

  it("a jittered schedule spreads machines that failed together (factor 0.5-1.5 around the doubling)", async () => {
    const { runnerRedialDelayMs } = await import("../src/adapters/pi-runner.js");
    expect([runnerRedialDelayMs(1, () => 0), runnerRedialDelayMs(1, () => 0.999), runnerRedialDelayMs(9, () => 0.5)]).toEqual([125, 375, 8000]);
  });

  it("a wrong link credential is refused before any upgrade and attaches no channel", async () => {
    startDialer({ token: "not-the-link-token" });
    await until(() => events.filter((e) => e.kind === "closed").length >= 2);
    expect(hub.isConnected("mini")).toBe(false);
    expect(events.some((e) => e.kind === "open")).toBe(false);
    const res = await home("/api/reverse-channel/mini", { headers: { Authorization: "Bearer nope" } });
    expect(res.status).toBe(401);
  });

  it("a half-open channel (no pings arriving) is closed by the peer's idle bound and redialed", async () => {
    startDialer({ idleTimeoutMs: 40 }); // the hub pings every 100 ms, so 40 ms of silence trips it
    await until(() => events.filter((e) => e.kind === "open").length >= 2, 5_000);
    expect(events.some((e) => e.kind === "closed")).toBe(true);
  });
});

describe("reverse channel: registry", () => {
  it("a reverse entry takes no address and exactly one credential; it never appears among callable hosts", () => {
    expect(registry.hosts.map((h) => h.id)).toEqual(["vps"]);
    expect(registry.reverseHosts).toEqual([{ id: "mini", transport: "reverse", bearer_env: "MINI_LINK_TOKEN" }]);
    expect(validateHostRegistry({ hosts: [{ id: "m", transport: "reverse", url: "http://m", bearer_env: "T" }] }, "t").ok).toBe(false);
    expect(validateHostRegistry({ hosts: [{ id: "m", transport: "reverse" }] }, "t").ok).toBe(false);
    expect(validateHostRegistry({ hosts: [{ id: "m", transport: "reverse", bearer_env: "T", bearer_file: "/f" }] }, "t").ok).toBe(false);
    // A registry with no reverse entries comes back exactly as before (no new key).
    const plain = validateHostRegistry({ hosts: [{ id: "v", transport: "http", url: "http://v" }] }, "t");
    expect(plain.ok && Object.keys(plain.registry)).toEqual(["hosts", "pullReceivers"]);
  });

  it("a registry rewrite (rig host add) keeps a reverse entry, and its id stays taken", () => {
    const path = join(mkdtempSync(join(tmpdir(), "c4-reg-")), "hosts.yaml");
    writeFileSync(path, "hosts:\n  - id: mini\n    transport: reverse\n    bearer_env: MINI_LINK_TOKEN\n");
    expect(addHostEntry({ id: "vps", transport: "http", url: "http://vps:7433" }, path).ok).toBe(true);
    expect(readFileSync(path, "utf8")).toContain("transport: reverse");
    expect(addHostEntry({ id: "mini", transport: "http", url: "http://x" }, path).ok).toBe(false);
  });
});
