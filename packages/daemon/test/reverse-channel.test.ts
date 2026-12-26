// PROOF: a machine with no route in dials its home daemon and holds a reverse channel; the home serves its EXISTING
// remote paths for that machine over it. Two daemons in one process on loopback:
// - the HOME runs the real read-through edge, the real transport routes (Talk), the real queue routes (Needs you's
//   attention aggregate) and the real terminal relay, plus the channel route and context. Its registry has NO URL for the peer (a `transport: reverse` entry), and its outbound fetch
//   is a spy that fails the test if the home ever dials anything: everything for the peer rides the channel.
// - the PEER's own daemon is a stand-in on loopback (its /api/ps, /api/queue/list, /api/transport/send and /capture, and a
//   terminal socket like terminal-remote-relay.test.ts's), with its own bearer. The peer's dialer is the real one.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createNodeWebSocket } from "@hono/node-ws";
import { serve, type ServerType } from "@hono/node-server";
import { hostReadThrough } from "../src/domain/hosts/read-through.js";
import { transportRoutes } from "../src/routes/transport.js";
import { queueRoutes } from "../src/routes/queue.js";
import { registerTerminalWs } from "../src/routes/terminal-ws.js";
import { LOCAL_HOST_ID, setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateHostRegistry, type HostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";
import { addHostEntry } from "../src/domain/hosts/hosts-registry-writer.js";
import {
  ReverseChannelHub, peerPath, dialRedialDelayMs, TERMINAL_CREDIT, registerReverseChannelRoute, reverseChannelContext, runReverseChannelDialer, reverseHostUrl,
  type DialerEvent,
} from "../src/domain/hosts/reverse-channel.js";

// ONE token, today's pairing grant. The machine's own operator token is what pairing handed the home, the home
// holds it in its reverse entry's bearer, the machine presents it on the upgrade, and the home's requests carry it to the machine's routes.
const PEER_LOCAL_TOKEN = "peer-own-daemon-token-not-a-secret";
const LINK_TOKEN = PEER_LOCAL_TOKEN;
process.env.MINI_LINK_TOKEN = LINK_TOKEN;
/** A PNG's signature plus bytes that aren't valid UTF-8: decoding them as text would change them. */
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0xc3]);   // the home resolves its entry's bearer from its own environment, as for an http host
/** An open question on each side, as each daemon's own attention read returns it. */
const HOME_QUESTION = { qitemId: "home-ask", tier: "human-gate", destinationSession: "human-operator@external", summary: "Ship the home's change?" };
const PEER_QUESTION = { qitemId: "peer-ask", tier: "human-gate", destinationSession: "human-operator@external", summary: "Ship the machine's change?" };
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
interface PeerCall { method: string; path: string; authorization?: string; session?: string; relay?: string; provenance?: string; by?: string;
  range?: string; body?: Record<string, unknown> }
const peerCalls: PeerCall[] = [];
/** The peer's shared-folder conflict answer, which must come back to the home's caller byte for byte. */
const PEER_CONFLICT = '{"ok":false,"conflict":true,"content":"peer words\\n","mtime":1797200009999}';
let holdSend: Promise<void> | null = null;
let holdWrite: Promise<void> | null = null;
let holdRead: Promise<void> | null = null;
async function peerDaemon(): Promise<number> {
  const app = new Hono();
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  app.use("*", async (c, next) => {
    const body = c.req.method === "POST" ? await c.req.raw.clone().json().catch(() => undefined) as Record<string, unknown> : undefined;
    peerCalls.push({ method: c.req.method, path: c.req.url.replace(/^https?:\/\/[^/]+/, ""), authorization: c.req.header("authorization"),
      session: c.req.header("x-openrig-session"), relay: c.req.header("x-openrig-relay"), provenance: c.req.header("x-openrig-provenance"),
      by: c.req.header("x-openrig-by"), range: c.req.header("range"), body });
    if (c.req.header("authorization") !== `Bearer ${PEER_LOCAL_TOKEN}`) return c.json({ error: "unauthorized" }, 401);
    await next();
  });
  app.get("/api/ps", async (c) => { if (holdRead) await holdRead; return c.json([{ rigId: "peer-rig", name: "peer-rig", nodeCount: 2 }]); });
  app.get("/api/queue/list", (c) => c.req.query("attention") === "1" ? c.json([PEER_QUESTION])
    : c.json({ rows: [{ qitemId: "q1", destinationSession: c.req.query("destinationSession") }] }, 200,
      { "X-OpenRig-Limit": c.req.query("limit") ?? "", "X-OpenRig-Truncated": "true" }));
  app.get("/api/admin-only", (c) => c.json({ secret: "should never cross" }));
  app.get("/api/files/asset", (c) => {
    const m = /^bytes=(\d+)-(\d+)$/.exec(c.req.header("range") ?? "");
    if (!m) return new Response(PNG_BYTES, { headers: { "content-type": "image/png", "accept-ranges": "bytes" } });
    const [start, end] = [Number(m[1]), Number(m[2])];
    return new Response(PNG_BYTES.subarray(start, end + 1), { status: 206,
      headers: { "content-type": "image/png", "accept-ranges": "bytes", "content-range": `bytes ${start}-${end}/${PNG_BYTES.length}` } });
  });
  app.post("/api/files/write", async () => {
    if (holdWrite) await holdWrite;
    return new Response(PEER_CONFLICT, { status: 409, headers: { "content-type": "application/json" } });
  });
  app.post("/api/transport/send", async (c) => {
    if (holdSend) await holdSend;
    const body = await c.req.json() as { session: string };
    return c.json({ ok: true, sessionName: body.session, sent: true, verified: false });
  });
  app.post("/api/transport/capture", async (c) => c.json({ ok: true, sessionName: (await c.req.json() as { session: string }).session, content: "peer screen" }));
  // A terminal that floods: 2 MB in 64 KB frames as soon as it opens (the credit window must let all of it through, in order).
  app.get("/api/terminal/flood", upgradeWebSocket(() => ({
    onOpen(_e, ws) { for (let i = 0; i < 32; i++) ws.send(`${String(i).padStart(4, "0")}${"x".repeat(64 * 1024 - 4)}`); },
  })));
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
    // The home's own open question, and Needs you subscribed to both machines.
    c.set("queueRepo" as never, { listAttention: () => [HOME_QUESTION] } as never);
    c.set("settingsStore" as never, { listFeedHostSubscriptions: () => [{ hostId: "mini", enabled: true }, { hostId: "vps", enabled: true }] } as never);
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
  app.route("/api/queue", queueRoutes());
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
    localUrl: `http://127.0.0.1:${peerPort}`, signal: dialer.signal,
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
  holdSend = null; holdRead = null; holdWrite = null; refuseDials = false;
  await stopDialer().catch(() => {});
  // The home never dialed the peer: the only outbound call it may make is to the ordinary http host.
  expect(homeDialsOut.filter((u) => new URL(u).host !== "vps.test:7433")).toEqual([]);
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
    // The host envelope was stripped; the machine's daemon saw the pairing token (its own operator token), as from a paired http home.
    expect(peerCalls.map((c) => c.path)).toEqual(["/api/ps", "/api/queue/list?destinationSession=dev%40lab&limit=1"]);
    expect(peerCalls.every((c) => c.authorization === `Bearer ${PEER_LOCAL_TOKEN}`)).toBe(true);
  });

  it("Needs you: the attention aggregate reads the machine's questions over its channel, beside local and the http host", async () => {
    startDialer();
    await until(() => hub.isConnected("mini"));
    const all = await home("/api/queue/attention-aggregate");
    expect(all.status).toBe(200);
    expect(await all.json()).toEqual({
      items: [{ ...HOME_QUESTION, hostId: LOCAL_HOST_ID }, { ...PEER_QUESTION, hostId: "mini" }],
      hosts: [{ hostId: LOCAL_HOST_ID, status: "ok" }, { hostId: "mini", status: "ok" }, { hostId: "vps", status: "ok" }],
    });
    const one = await home("/api/queue/attention-aggregate?host=mini");
    expect(one.status).toBe(200);
    expect(await one.json()).toEqual({ items: [{ ...PEER_QUESTION, hostId: "mini" }], hosts: [{ hostId: "mini", status: "ok" }] });
    // The machine answered its own attention read with the pairing token; the http host went out through the ordinary fetch.
    expect(peerCalls.map((c) => c.path)).toEqual(["/api/queue/list?attention=1", "/api/queue/list?attention=1"]);
    expect(peerCalls.every((c) => c.authorization === `Bearer ${PEER_LOCAL_TOKEN}`)).toBe(true);
    expect(homeDialsOut).toEqual(["http://vps.test:7433/api/queue/list?attention=1"]);
  });

  it("an answer's bytes cross unchanged: an image (not UTF-8) arrives byte for byte, and JSON still arrives as text", async () => {
    startDialer();
    await until(() => hub.isConnected("mini"));
    const via = hub.fetchVia(undefined);
    const image = await via(`${reverseHostUrl("mini")}/api/files/asset?root=r&path=a.png`, { headers: { authorization: `Bearer ${LINK_TOKEN}` } });
    expect(image.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await image.arrayBuffer()).equals(PNG_BYTES)).toBe(true);
    const ps = await via(`${reverseHostUrl("mini")}/api/ps`, { headers: { authorization: `Bearer ${LINK_TOKEN}` } });
    expect(await ps.json()).toEqual([{ rigId: "peer-rig", name: "peer-rig", nodeCount: 2 }]);
  });

  it("a save to the peer's shared folder rides the channel with its stamp and person, and the peer's 409 comes back unchanged", async () => {
    startDialer();
    await until(() => hub.isConnected("mini"));
    const by = '{"person":"pat"}';
    const res = await home("/api/files/write?host=mini", { method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "lead@lab", "x-openrig-by": by },
      body: JSON.stringify({ root: "writing", path: "a.md", content: "words from b", baseMtime: 1 }) });
    expect(res.status).toBe(409);
    expect(await res.text()).toBe(PEER_CONFLICT);
    const call = peerCalls.find((c) => c.path === "/api/files/write")!;
    // The provenance crosses too, so the peer records relay:v1 rather than downgrading the actor to a claim.
    expect(call).toMatchObject({ method: "POST", authorization: `Bearer ${PEER_LOCAL_TOKEN}`, session: "lead@lab", relay: "host-home",
      provenance: "transport:v1", by });
    expect(call.body).toEqual({ root: "writing", path: "a.md", content: "words from b", baseMtime: 1 });
  });

  it("a file's raw bytes through the home's edge: identical bytes, whole and as a range", async () => {
    startDialer();
    await until(() => hub.isConnected("mini"));
    const whole = await home("/api/files/asset?root=r&path=a.png&host=mini");
    expect(whole.status).toBe(200);
    expect(whole.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await whole.arrayBuffer()).equals(PNG_BYTES)).toBe(true);
    const part = await home("/api/files/asset?root=r&path=a.png&host=mini", { headers: { Range: "bytes=8-11" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes 8-11/${PNG_BYTES.length}`);
    expect(part.headers.get("accept-ranges")).toBe("bytes");
    expect(Buffer.from(await part.arrayBuffer()).equals(PNG_BYTES.subarray(8, 12))).toBe(true);
    expect(peerCalls.map((c) => c.range)).toEqual([undefined, "bytes=8-11"]);
  });

  it("a channel that drops with a save in flight: the save is indeterminate, never 'not saved'", async () => {
    let release!: () => void;
    holdWrite = new Promise<void>((r) => { release = r; });
    startDialer();
    await until(() => hub.isConnected("mini"));
    const inFlight = home("/api/files/write?host=mini", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ root: "writing", path: "a.md", content: "x", baseMtime: 1 }) });
    await until(() => peerCalls.some((c) => c.path === "/api/files/write"));
    hub.detach("mini", 1012, "simulated drop");
    const res = await inFlight;
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: "remote_write_indeterminate", outcome: "indeterminate", hostId: "mini" });
    release();
  });

  it("an ordinary http host in the same registry still goes out through the ordinary fetch, unchanged", async () => {
    const res = await home("/api/ps?host=vps");
    expect(await res.json()).toEqual({ from: "vps" });
    expect(homeDialsOut).toEqual(["http://vps.test:7433/api/ps"]);
  });

  it("the home's edge still refuses what it always refused; on the channel the machine's own routes decide, and only the shape is refused", async () => {
    startDialer();
    await until(() => hub.isConnected("mini"));
    expect((await home("/api/admin-only?host=mini")).status).toBe(403); // the read-through allowlist, unchanged
    // A request crafted onto the channel carries no bearer of its own (only the home's entry adds the pairing token), so the
    // machine's own route check refuses it: the channel adds reach, never authority.
    const direct = hub.fetchVia(undefined);
    const crafted = await direct("http://reverse-channel.openrig.invalid/mini/api/admin-only");
    expect(crafted.status).toBe(401);
    // The same path with the pairing token is the machine's to answer, exactly as for a paired http host (today's grant, rev 2).
    const granted = await direct("http://reverse-channel.openrig.invalid/mini/api/admin-only", { headers: { authorization: `Bearer ${LINK_TOKEN}` } });
    expect(granted.status).toBe(200);
    // A dot-segment walk out of /api is refused on the machine before its daemon sees anything.
    const walked = await direct("http://reverse-channel.openrig.invalid/mini/api/../admin-only", { headers: { authorization: `Bearer ${LINK_TOKEN}` } });
    expect(walked.status).toBe(403);
    expect(await walked.json()).toMatchObject({ error: "reverse_channel_path_invalid" });
    expect(peerCalls.map((c) => c.path)).toEqual(["/api/admin-only", "/api/admin-only"]);
    expect(peerPath("GET", "/api/slices/a/doc/../../../admin-only", false)).toEqual({ ok: true, path: "/api/admin-only" });
    expect(peerPath("GET", "/api/../etc", false).ok).toBe(false);
    expect(peerPath("GET", "http://elsewhere.test/api/ps", false).ok).toBe(false);
    expect(peerPath("POST", "/api/terminal/x", true).ok).toBe(false);
    expect(peerPath("POST", "/api/queue/create", false)).toEqual({ ok: true, path: "/api/queue/create" });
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

describe("reverse channel: flow control", () => {
  it("a terminal flood arrives whole and in order through the credit window (the home acknowledges each frame it relays)", async () => {
    startDialer();
    await until(() => hub.isConnected("mini"));
    const got = await openTerminal("/api/terminal/flood?host=mini", [], (f) => f.length >= 32);
    expect(got.frames).toHaveLength(32);
    expect(got.frames.map((f) => String(f).slice(0, 4))).toEqual(Array.from({ length: 32 }, (_, i) => String(i).padStart(4, "0")));
    expect(got.frames.reduce((n, f) => n + String(f).length, 0)).toBe(32 * 64 * 1024);
    expect(TERMINAL_CREDIT).toBe(128 * 1024);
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

  it("with no channel: Needs you says the machine couldn't be checked, and still shows local and the http host", async () => {
    expect(hub.isConnected("mini")).toBe(false);
    const res = await home("/api/queue/attention-aggregate");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      items: [{ ...HOME_QUESTION, hostId: LOCAL_HOST_ID }],
      hosts: [
        { hostId: LOCAL_HOST_ID, status: "ok" },
        { hostId: "mini", status: "unreachable", error: "host 'mini' has no reverse channel connected", failedStep: "remote-daemon-unreachable" },
        { hostId: "vps", status: "ok" },
      ],
    });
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
  it("redials 1 s after a channel that never opened (not refused), and a channel that opens starts the count over", async () => {
    refuseDials = true;   // the route answers 503 (not 401): unreachable, not refused
    startDialer(); // random 0.5 -> factor 1.0 exactly
    await until(() => events.some((e) => e.kind === "closed"), 5_000);
    expect(events.find((e) => e.kind === "closed")).toMatchObject({ failures: 1, delayMs: 1000, refused: false });
    refuseDials = false;
    await until(() => hub.isConnected("mini"), 5_000);
    const before = events.length;
    hub.detach("mini", 1012, "drop");
    await until(() => events.slice(before).some((e) => e.kind === "closed"));
    expect(events.slice(before).find((e) => e.kind === "closed")).toMatchObject({ failures: 1, delayMs: 1000, refused: false });
    await until(() => hub.isConnected("mini"), 5_000);
  });

  it("the redial schedule: 1 s doubling (0.8-1.2 jitter) capped at 30 s, 60 s after 10 failures, and 30 s once refused", () => {
    expect([dialRedialDelayMs(1, false, () => 0), dialRedialDelayMs(1, false, () => 0.999), dialRedialDelayMs(3, false, () => 0.5)]).toEqual([800, 1200, 4000]);
    expect([dialRedialDelayMs(6, false, () => 0.5), dialRedialDelayMs(10, false, () => 0.5), dialRedialDelayMs(11, false, () => 0.5)]).toEqual([30000, 30000, 60000]);
    expect(dialRedialDelayMs(1, true, () => 0.5)).toBe(30000);
    // At most 4 upgrades in the first 10 s after a home restart (the edge allows 10 per 10 s per IP): dials at 0, ~1, ~3 and ~7 s.
    let t = 0, n = 1;
    for (let f = 1; t + dialRedialDelayMs(f, false, () => 0) <= 10_000; f++) { t += dialRedialDelayMs(f, false, () => 0); n++; }
    expect(n).toBeLessThanOrEqual(4);
  });

  it("a wrong link credential is refused (401) before any upgrade: no channel, the dialer knows it's refused, and the home says so", async () => {
    startDialer({ token: "not-the-link-token" });
    await until(() => events.some((e) => e.kind === "closed"));
    expect(hub.isConnected("mini")).toBe(false);
    expect(events.some((e) => e.kind === "open")).toBe(false);
    expect(events.find((e) => e.kind === "closed")).toMatchObject({ refused: true, delayMs: 30000 });
    expect(hub.status("mini")).toMatchObject({ state: "refused" });
    expect((await home("/api/reverse-channel/mini", { headers: { Authorization: "Bearer nope" } })).status).toBe(401);
    // The right token without an upgrade: accepted, but only a WebSocket is served there.
    expect((await home("/api/reverse-channel/mini", { headers: { Authorization: `Bearer ${LINK_TOKEN}` } })).status).toBe(426);
    expect((await home("/api/reverse-channel/nobody", { headers: { Authorization: `Bearer ${LINK_TOKEN}` } })).status).toBe(401);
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
    // A headers file (a door's pass) is allowed, as a path, never an address.
    expect(validateHostRegistry({ hosts: [{ id: "m", transport: "reverse", bearer_env: "T", headers_file: "/h/m.headers" }] }, "t").ok).toBe(true);
    expect(validateHostRegistry({ hosts: [{ id: "m", transport: "reverse", bearer_env: "T", headers_file: "" }] }, "t").ok).toBe(false);
    // A registry with no reverse entries comes back exactly as before (no new key).
    const plain = validateHostRegistry({ hosts: [{ id: "v", transport: "http", url: "http://v" }] }, "t");
    expect(plain.ok && Object.keys(plain.registry)).toEqual(["hosts", "pullReceivers"]);
  });

  it("projected for the home's own paths, a reverse host's headers file goes on with the one name its channel carries", () => {
    const base = () => validateHostRegistry({ hosts: [
      { id: "m", transport: "reverse", bearer_env: "T", headers_file: "/h/m.headers" },
      { id: "n", transport: "reverse", bearer_env: "T" },
    ] }, "t");
    const loaded = new ReverseChannelHub().registryVia(base)();
    const projected = loaded.ok ? loaded.registry.hosts : [];
    expect(projected.find((h) => h.id === "m")).toMatchObject({ transport: "http", headers_file: "/h/m.headers", headers_carried: ["Openrig-Door-Pass"] });
    expect(projected.find((h) => h.id === "n")).not.toHaveProperty("headers_carried");
  });

  it("projected for the home's own paths, a reverse host's typing_off goes with it, so the relay choice holds over its channel", () => {
    const base = () => validateHostRegistry({ hosts: [
      { id: "m", transport: "reverse", bearer_env: "T", typing_off: ["lead-desk@team"] },
      { id: "n", transport: "reverse", bearer_env: "T" },
    ] }, "t");
    const loaded = new ReverseChannelHub().registryVia(base)();
    const projected = loaded.ok ? loaded.registry.hosts : [];
    expect(projected.find((h) => h.id === "m")).toMatchObject({ transport: "http", typing_off: ["lead-desk@team"] });
    expect(projected.find((h) => h.id === "n")).not.toHaveProperty("typing_off");
  });

  it("a registry rewrite (rig host add) keeps a reverse entry, and its id stays taken", () => {
    const path = join(mkdtempSync(join(tmpdir(), "reverse-reg-")), "hosts.yaml");
    writeFileSync(path, "hosts:\n  - id: mini\n    transport: reverse\n    bearer_env: MINI_LINK_TOKEN\n");
    expect(addHostEntry({ id: "vps", transport: "http", url: "http://vps:7433" }, path).ok).toBe(true);
    expect(readFileSync(path, "utf8")).toContain("transport: reverse");
    expect(addHostEntry({ id: "mini", transport: "http", url: "http://x" }, path).ok).toBe(false);
  });
});

// The home's half of liveness (found on a two-daemon run: a frozen path left the home waiting out each read's 5 s
// deadline). The home pings; a machine that answers nothing for 2.5 pings is closed from the home, so reads fail at once.
describe("the home notices a half-open channel", () => {
  const wire = (answer: boolean) => {
    const w = { readyState: 1, closed: null as null | [number?, string?], ch: null as null | { onFrame(r: unknown): void },
      send(data: string) { if (answer && JSON.parse(data).t === "ping") queueMicrotask(() => w.ch?.onFrame(JSON.stringify({ t: "pong" }))); },
      close(code?: number, reason?: string) { w.closed = [code, reason]; w.readyState = 3; } };
    return w;
  };
  it("closes a channel that stops answering pings (4408), and keeps one that answers", async () => {
    const hub = new ReverseChannelHub({ pingMs: 40 });
    const silent = wire(false), live = wire(true);
    hub.attach("silent", silent);
    live.ch = hub.attach("live", live);
    await until(() => silent.closed !== null, 2_000);
    expect(silent.closed).toEqual([4408, "no answer to pings"]);
    expect(hub.isConnected("silent")).toBe(false);
    await new Promise((r) => setTimeout(r, 250));
    expect(live.closed).toBeNull();
    expect(hub.isConnected("live")).toBe(true);
    hub.detach("live");
  });
});
