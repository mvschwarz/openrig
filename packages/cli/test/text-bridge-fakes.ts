// Test-only fakes for the text bridge: a GL.iNet-style JSON-RPC router (challenge, login, call) with an in-memory inbox
// and sent list, and a recording daemon. Nothing here reaches a real device, account or network service: both listen on
// loopback ephemeral ports. Every number, password and token is a placeholder.
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowFetchTarget } from "./fetch-guard.js";
import { createGlinetBackend, type CryptFn } from "../src/text-bridge/backend-glinet.js";
import { createTextBridge, type TextBridge } from "../src/text-bridge/bridge.js";
import { loadBridgeConfig } from "../src/text-bridge/config.js";

export const ROUTER_USER = "root";
export const ROUTER_PASSWORD = "pat-router-pass";
export const OUTBOUND_TOKEN = "test-outbound-placeholder";
export const INBOUND_TOKEN = "test-inbound-placeholder";
export const PAT_NUMBER = "+15550100";
export const OTHER_NUMBER = "+15550111";
export const STRANGER_NUMBER = "+15550199";
export const JOIN_DELIVERY_ID = "text-verify:pat:phone-text:2026-12-17T00:00:00.000Z";
export const JOIN_TEXT = "OpenRig: texts are on for Pat. Reply A2 OK to confirm.";

/** A stand-in for `openssl passwd` that only tells the test's password from any other (no hashing: nothing here is a
 *  real credential). The fake router computes the expected login value the same way. */
export function stubCryptSync(alg: string, salt: string, password: string): string {
  return `$${alg}$${salt}$${password === ROUTER_PASSWORD ? "placeholder-match" : "placeholder-other"}`;
}
export const stubCrypt: CryptFn = async (alg, salt, password) => stubCryptSync(alg, salt, password);

async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ server: Server; url: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  allowFetchTarget(url);
  return { server, url };
}

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      try { resolve(JSON.parse(raw)); } catch { resolve(null); }
    });
  });
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(text);
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

export interface FakeRouter {
  url: string;
  /** Every JSON-RPC request, in order: method and params. */
  calls: Array<{ method: string; params: unknown }>;
  /** Texts the modem accepted. */
  sent: Array<{ phone_number: string; body: string }>;
  /** What get_sms_list returns as result.list. */
  inbox: Array<Record<string, unknown>>;
  /** Forget every session, as a router restart or session expiry would. */
  expireSessions(): void;
  /** The next send is accepted by the modem, then the HTTP answer is lost (the connection drops). */
  dropNextSendAnswer(): void;
  /** The next send is refused with an err_code. */
  refuseNextSend(): void;
  close(): Promise<void>;
}

export async function startFakeRouter(): Promise<FakeRouter> {
  const calls: FakeRouter["calls"] = [];
  const sent: FakeRouter["sent"] = [];
  const inbox: FakeRouter["inbox"] = [];
  const sessions = new Set<string>();
  let nonce = "";
  let counter = 0;
  let dropNext = false;
  let refuseNext = false;
  const { server, url } = await listen((req, res) => {
    void (async () => {
      if (req.method !== "POST" || req.url !== "/rpc") { reply(res, 404, {}); return; }
      const body = await readJson(req) as { id?: number; method?: string; params?: unknown } | null;
      const id = body?.id ?? null;
      const method = String(body?.method ?? "");
      calls.push({ method, params: body?.params });
      const ok = (result: unknown) => reply(res, 200, { jsonrpc: "2.0", id, result });
      const denied = () => reply(res, 200, { jsonrpc: "2.0", id, error: { code: -32000, message: "Access denied" } });
      if (method === "challenge") {
        counter += 1;
        nonce = `nonce-${counter}`;
        ok({ alg: 1, salt: "pat-salt", nonce, "hash-method": "md5" });
        return;
      }
      if (method === "login") {
        const params = body?.params as { username?: string; hash?: string };
        const expected = createHash("md5").update(`${ROUTER_USER}:${stubCryptSync("1", "pat-salt", ROUTER_PASSWORD)}:${nonce}`).digest("hex");
        if (params?.username !== ROUTER_USER || params?.hash !== expected) { denied(); return; }
        counter += 1;
        const sid = `sid-${counter}`;
        sessions.add(sid);
        ok({ sid, username: ROUTER_USER });
        return;
      }
      if (method === "call") {
        const [sid, module, fn, args] = body?.params as [string, string, string, Record<string, unknown>];
        if (!sessions.has(sid) || module !== "modem") { denied(); return; }
        if (fn === "send_sms") {
          if (refuseNext) { refuseNext = false; ok({ err_code: -1, err_msg: `send to ${String(args.phone_number)} failed` }); return; }
          sent.push({ phone_number: String(args.phone_number), body: String(args.body) });
          if (dropNext) { dropNext = false; req.socket.destroy(); return; }
          ok([]);
          return;
        }
        if (fn === "get_sms_list") { ok({ list: inbox }); return; }
      }
      reply(res, 200, { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
    })();
  });
  return {
    url, calls, sent, inbox,
    expireSessions: () => sessions.clear(),
    dropNextSendAnswer: () => { dropNext = true; },
    refuseNextSend: () => { refuseNext = true; },
    close: () => close(server),
  };
}

export interface FakeDaemon {
  url: string;
  requests: Array<{ path: string; auth: string | undefined; body: Record<string, unknown> }>;
  /** Scripted answers: return undefined to use the default. */
  script: Array<(path: string, body: Record<string, unknown>) => { status: number; body: unknown } | undefined>;
  close(): Promise<void>;
}

export async function startFakeDaemon(): Promise<FakeDaemon> {
  const requests: FakeDaemon["requests"] = [];
  const script: FakeDaemon["script"] = [];
  const { server, url } = await listen((req, res) => {
    void (async () => {
      const body = ((await readJson(req)) ?? {}) as Record<string, unknown>;
      const path = req.url ?? "/";
      requests.push({ path, auth: req.headers.authorization, body });
      const scripted = script.length ? script.shift()!(path, body) : undefined;
      if (scripted) { reply(res, scripted.status, scripted.body); return; }
      if (path === "/api/gateway/relay/inbound") { reply(res, 200, { ok: true, landed: "uncorrelated", deduplicated: false }); return; }
      if (path === "/api/gateway/relay/text-route/joined") {
        reply(res, 200, { ok: true, joined: true, deliveryId: JOIN_DELIVERY_ID, replyCode: "A2", text: JOIN_TEXT });
        return;
      }
      reply(res, 404, { error: "not_found" });
    })();
  });
  return { url, requests, script, close: () => close(server) };
}

export function writePrivate(path: string, text: string, mode = 0o600): void {
  writeFileSync(path, text);
  chmodSync(path, mode);
}

export interface Harness {
  dir: string;
  configPath: string;
  stateDir: string;
  router: FakeRouter;
  daemon: FakeDaemon;
  bridge: TextBridge;
  bridgeUrl: string;
  logs: string[];
  close(): Promise<void>;
}

export function baseConfig(dir: string, routerUrl: string, daemonUrl: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    daemonUrl,
    listen: { host: "127.0.0.1", port: 0 },
    relayEnvFile: join(dir, "relay.env"),
    people: { "pat-phone": PAT_NUMBER },
    join: null,
    backend: { kind: "glinet", url: routerUrl, username: ROUTER_USER, passwordFile: join(dir, "router-password"), bus: "1-1.2", pollSeconds: 15 },
    stateDir: join(dir, "state"),
    ...over,
  };
}

/** A running bridge wired to a fake router and a fake daemon, with polling left to the test. */
export async function startHarness(over: Record<string, unknown> = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "text-bridge-"));
  const router = await startFakeRouter();
  const daemon = await startFakeDaemon();
  writePrivate(join(dir, "relay.env"), `OPENRIG_RELAY_URL=http://127.0.0.1:1/outbound\nOPENRIG_RELAY_OUTBOUND_TOKEN=${OUTBOUND_TOKEN}\nOPENRIG_RELAY_INBOUND_TOKEN=${INBOUND_TOKEN}\n`);
  writePrivate(join(dir, "router-password"), `${ROUTER_PASSWORD}\n`);
  const configPath = join(dir, "bridge.json");
  writePrivate(configPath, JSON.stringify(baseConfig(dir, router.url, daemon.url, over), null, 2));
  const loaded = loadBridgeConfig(configPath);
  if (!loaded.ok) throw new Error(loaded.error);
  const backend = createGlinetBackend({ url: router.url, username: ROUTER_USER, password: () => ROUTER_PASSWORD, bus: "1-1.2",
    crypt: stubCrypt, timeoutMs: 3000, sendTimeoutMs: 3000 });
  const logs: string[] = [];
  const bridge = createTextBridge({ configPath, config: loaded.config, tokens: { outboundToken: OUTBOUND_TOKEN, inboundToken: INBOUND_TOKEN },
    backend, log: (line) => logs.push(line), autoPoll: false });
  const { port } = await bridge.start();
  const bridgeUrl = `http://127.0.0.1:${port}/outbound`;
  allowFetchTarget(bridgeUrl);
  return {
    dir, configPath, stateDir: loaded.config.stateDir, router, daemon, bridge, bridgeUrl, logs,
    async close() {
      await bridge.stop();
      await router.close();
      await daemon.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function textEnvelope(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    deliveryId: "text:nk-1#phone-text",
    qitemId: "qitem-1",
    notificationKey: "nk-1#text:phone-text",
    recipient: { handle: "pat-phone" },
    intent: "decision",
    outcome: "interrupt",
    summary: "[A7] orch asks: Ship the fix?",
    body: "[A7] orch asks: Ship the fix?\nReply A7 and your answer. The full ask is in Slack.",
    replyRef: null,
    ...over,
  };
}

export async function postOutbound(url: string, envelope: unknown, token: string | null = OUTBOUND_TOKEN): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token === null ? {} : { authorization: `Bearer ${token}` }) },
    body: JSON.stringify(envelope),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) as Record<string, unknown> : {} };
}

/** A received message as the router's list might show it (`type` marks it received). */
export function received(over: Record<string, unknown>): Record<string, unknown> {
  return { type: 1, phone_number: PAT_NUMBER, body: "A7 yes", date: "2026-12-17 10:00:00", ...over };
}
