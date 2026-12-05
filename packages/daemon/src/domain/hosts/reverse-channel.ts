// PROOF (C4, never merged): a reverse channel. A machine with no route in (a Mac mini behind NAT) DIALS its home daemon
// and holds one WebSocket; the home serves its EXISTING remote paths for that machine over it, as if the machine were
// reachable by http. Nothing new is built for the paths themselves: the home's read-through (read-through.ts), Talk
// (remote-talk.ts) and terminal relay (terminal-ws.ts) already take a fetch, a registry loader and (now) a socket opener
// from the request context. This module supplies all three:
//
// - a registry loader that projects each `transport: reverse` entry as an http entry whose URL is a reserved name under
//   `.invalid` (RFC 6761, never resolves) carrying the host id in its path, with no bearer (the channel is the credential);
// - a fetch that sends any request for that URL over the machine's channel, and passes every other URL to the fetch it
//   wraps unchanged (so existing http hosts behave exactly as before);
// - a socket opener that opens the machine's terminal socket over the channel, and real sockets for everything else.
//
// Framing: JSON text frames on one WebSocket, multiplexed by a random id per request or per relayed socket.
//   home -> peer: req {id, method, path, headers, body?} | cancel {id} | ws-open {id, path} | ws-data {id, s|b} |
//                 ws-close {id, code?, reason?} | hello {v} | ping
//   peer -> home: res {id, status, headers, body} | res-err {id, neverConnected} | ws-opened {id} | ws-data {id, s|b} |
//                 ws-close {id, code, reason} | pong
// Binary terminal frames (the geometry frame) ride as base64 in `b`.
//
// Honesty rules, the same as the http path's (remote-daemon-http.ts requestNeverConnected):
// - no channel, or a frame that could not be handed to the socket: the request never left this daemon. It fails with
//   cause code ECONNREFUSED, which every existing caller already reads as "never reached" (a send: `unavailable`).
// - a channel that drops after the frame left: every pending request fails with cause code OPENRIG_CHANNEL_LOST, which
//   is NOT a never-connected code, so a send reads as `unconfirmed` (202) and a read as unreachable. Nothing is retried,
//   and nothing is kept to replay on the next channel: the home keeps no request queue and the peer no response queue.
import { randomUUID } from "node:crypto";
import type { Context, Hono, Next } from "hono";
import { constantTimeEqual } from "../../middleware/auth-bearer-token.js";
import { runnerRedialDelayMs } from "../../adapters/pi-runner.js";
import { isReadThroughPath } from "./read-through.js";
import { resolveBearer } from "./remote-daemon-http.js";
import {
  loadHostRegistry,
  type HostRegistryLoadResult,
  type HttpHostEntry,
  type ReverseHostEntry,
} from "./hosts-registry-reader.js";

/** The reserved base a projected reverse host's URL sits under: `${REVERSE_CHANNEL_BASE}/<hostId>`. */
export const REVERSE_CHANNEL_BASE = "http://reverse-channel.openrig.invalid";
/** The route a machine dials: `/api/reverse-channel/<its id in this daemon's registry>`. A path segment, not `?host=`,
 *  which the read-through edge would claim. */
export const REVERSE_CHANNEL_ROUTE = "/api/reverse-channel/:hostId";
/** Origin answer headers a peer passes back (the read-through's page markers and the content type). */
const PASSED_ANSWER_HEADERS = ["content-type", "x-openrig-limit", "x-openrig-truncated"];
/** Request headers a peer passes to its own daemon. Authorization is never passed: the peer adds its own. */
const PASSED_REQUEST_HEADERS = ["content-type", "x-openrig-session", "x-openrig-relay"];
/** Frames a relayed terminal may queue before the peer's own terminal socket opens (the relay's own bound). */
const MAX_EARLY_FRAMES = 32;
/** Statuses a Response may not carry a body with. */
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);
/** Connection errors meaning the peer's own daemon was never reached (remote-daemon-http.ts NOT_CONNECTED_CODES). */
const PEER_NOT_CONNECTED_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EADDRNOTAVAIL", "UND_ERR_CONNECT_TIMEOUT"]);

type Frame = Record<string, unknown> & { t: string; id?: string };
/** The server side of one dialed-in WebSocket (@hono/node-ws's WSContext, narrowed). */
export interface ChannelWire { send(data: string): void; close(code?: number, reason?: string): void; readonly readyState: number }

export const reverseHostUrl = (hostId: string): string => `${REVERSE_CHANNEL_BASE}/${hostId}`;

/** The host id and the daemon path a projected URL names, or null for any other URL. */
export function parseReverseUrl(input: string): { hostId: string; path: string } | null {
  let url: URL;
  try { url = new URL(input); } catch { return null; }
  if (url.hostname !== "reverse-channel.openrig.invalid") return null;
  const m = /^\/([A-Za-z0-9][A-Za-z0-9._-]*)(\/.*)$/.exec(url.pathname);
  return m ? { hostId: m[1]!, path: `${m[2]}${url.search}` } : null;
}

const failure = (message: string, code: string): TypeError =>
  Object.assign(new TypeError(message), { cause: Object.assign(new Error(code), { code }) });

function headerRecord(init: ConstructorParameters<typeof Headers>[0], keep: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(init).forEach((value, name) => { if (keep.includes(name.toLowerCase())) out[name.toLowerCase()] = value; });
  return out;
}

/** A relayed terminal socket on the home side: the subset of WebSocket the terminal relay uses. */
class ChannelSocket {
  readonly CONNECTING = 0; readonly OPEN = 1; readonly CLOSING = 2; readonly CLOSED = 3;
  readyState = 0;
  binaryType: "arraybuffer" | "blob" = "arraybuffer";
  onopen: ((e: unknown) => void) | null = null;
  onmessage: ((e: { data: string | ArrayBuffer }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  constructor(readonly id: string, private readonly channel: HomeChannel | null) {}
  send(data: string | Uint8Array): void {
    if (this.readyState !== 1 || !this.channel) throw new Error("socket not open");
    this.channel.emit(typeof data === "string" ? { t: "ws-data", id: this.id, s: data } : { t: "ws-data", id: this.id, b: Buffer.from(data).toString("base64") });
  }
  close(): void {
    if (this.readyState >= 2) return;
    this.readyState = 3;
    this.channel?.forgetSocket(this.id);
    try { this.channel?.emit({ t: "ws-close", id: this.id }); } catch { /* channel gone */ }
  }
  /** Called by the channel. */
  opened(): void { if (this.readyState === 0) { this.readyState = 1; this.onopen?.({}); } }
  data(frame: Frame): void {
    if (this.readyState !== 1) return;
    if (typeof frame.s === "string") this.onmessage?.({ data: frame.s });
    else if (typeof frame.b === "string") { const buf = Buffer.from(frame.b, "base64"); this.onmessage?.({ data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) }); }
  }
  ended(code: number, reason: string): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

interface Pending { resolve: (r: Response) => void; reject: (e: unknown) => void; done: () => void }

/** One dialed-in machine's channel, on the home side. */
export class HomeChannel {
  private readonly pending = new Map<string, Pending>();
  private readonly sockets = new Map<string, ChannelSocket>();
  private closed = false;
  constructor(readonly hostId: string, private readonly wire: ChannelWire) {}

  get open(): boolean { return !this.closed && this.wire.readyState === 1; }

  emit(frame: Frame): void { this.wire.send(JSON.stringify(frame)); }
  /** Closes the underlying WebSocket from this side. */
  closeWire(code: number, reason: string): void { try { this.wire.close(code, reason); } catch { /* already closed */ } }
  forgetSocket(id: string): void { this.sockets.delete(id); }

  /** One request over the channel. Never-sent fails as ECONNREFUSED; a drop after sending as OPENRIG_CHANNEL_LOST. */
  fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const signal = init.signal ?? undefined;
    if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException("aborted", "AbortError"));
    if (!this.open) return Promise.reject(failure(`host '${this.hostId}' has no reverse channel connected`, "ECONNREFUSED"));
    const id = randomUUID();
    const body = typeof init.body === "string" ? init.body : init.body == null ? undefined : String(init.body);
    return new Promise<Response>((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        try { this.emit({ t: "cancel", id }); } catch { /* channel gone */ }
        reject(signal?.reason ?? new DOMException("aborted", "AbortError"));
      };
      const done = () => signal?.removeEventListener("abort", onAbort);
      this.pending.set(id, { resolve, reject, done });
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        this.emit({ t: "req", id, method: init.method ?? "GET", path, headers: headerRecord(init.headers, PASSED_REQUEST_HEADERS), ...(body !== undefined ? { body } : {}) });
      } catch {
        this.pending.delete(id); done();
        reject(failure(`host '${this.hostId}''s reverse channel could not take the request`, "ECONNREFUSED"));
      }
    });
  }

  openSocket(path: string): ChannelSocket {
    const id = randomUUID();
    const socket = new ChannelSocket(id, this);
    this.sockets.set(id, socket);
    try { this.emit({ t: "ws-open", id, path }); } catch { queueMicrotask(() => { socket.onerror?.({}); }); }
    return socket;
  }

  onFrame(raw: unknown): void {
    let frame: Frame;
    try { frame = JSON.parse(typeof raw === "string" ? raw : Buffer.from(raw as ArrayBuffer).toString("utf8")) as Frame; } catch { return; }
    if (frame.t === "ping") { try { this.emit({ t: "pong" }); } catch { /* gone */ } return; }
    const id = typeof frame.id === "string" ? frame.id : "";
    if (frame.t === "res" || frame.t === "res-err") {
      const p = this.pending.get(id);
      if (!p) return; // A late answer to a cancelled request: dropped.
      this.pending.delete(id); p.done();
      if (frame.t === "res-err") {
        p.reject(frame.neverConnected === true
          ? failure(`host '${this.hostId}''s own daemon wasn't reached`, "ECONNREFUSED")
          : failure(`host '${this.hostId}''s own daemon gave no usable answer; the outcome is unknown`, "OPENRIG_CHANNEL_INDETERMINATE"));
        return;
      }
      const status = typeof frame.status === "number" ? frame.status : 502;
      const headers = (frame.headers && typeof frame.headers === "object" ? frame.headers : {}) as Record<string, string>;
      p.resolve(new Response(NULL_BODY_STATUSES.has(status) ? null : String(frame.body ?? ""), { status, headers }));
      return;
    }
    const socket = this.sockets.get(id);
    if (!socket) return;
    if (frame.t === "ws-opened") socket.opened();
    else if (frame.t === "ws-data") socket.data(frame);
    else if (frame.t === "ws-close") { this.sockets.delete(id); socket.ended(typeof frame.code === "number" ? frame.code : 1006, String(frame.reason ?? "")); }
  }

  /** The channel ended: every request in flight has an unknown outcome, and every relayed socket ends as a dropped link. */
  drop(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [id, p] of this.pending) {
      this.pending.delete(id); p.done();
      p.reject(failure(`host '${this.hostId}''s reverse channel dropped with the request in flight; its outcome is unknown`, "OPENRIG_CHANNEL_LOST"));
    }
    for (const [id, s] of this.sockets) { this.sockets.delete(id); s.ended(1006, ""); }
  }
}

export interface ReverseChannelHubOptions {
  /** How often the home pings each channel, so a peer can tell a half-open channel from a quiet one. */
  pingMs?: number;
}

/** Every dialed-in machine's channel on this (home) daemon. */
export class ReverseChannelHub {
  private readonly channels = new Map<string, { channel: HomeChannel; ping?: ReturnType<typeof setInterval> }>();
  constructor(private readonly opts: ReverseChannelHubOptions = {}) {}

  isConnected(hostId: string): boolean { return this.channels.get(hostId)?.channel.open === true; }

  attach(hostId: string, wire: ChannelWire): HomeChannel {
    // One channel per machine: a new dial replaces the old one, whose requests in flight end as unknown.
    this.detach(hostId, 4000, "replaced by a newer channel");
    const channel = new HomeChannel(hostId, wire);
    const ping = this.opts.pingMs ? setInterval(() => { try { channel.emit({ t: "ping" }); } catch { /* gone */ } }, this.opts.pingMs) : undefined;
    ping?.unref?.();
    this.channels.set(hostId, { channel, ping });
    channel.emit({ t: "hello", v: 1, hostId });
    return channel;
  }

  /** Ends `hostId`'s channel if it is still `channel` (a replaced channel's late close never removes its successor). */
  release(hostId: string, channel: HomeChannel): void {
    const held = this.channels.get(hostId);
    if (held?.channel === channel) { if (held.ping) clearInterval(held.ping); this.channels.delete(hostId); }
    channel.drop();
  }

  /** Closes `hostId`'s channel from this side (a revoke, a replacement, a test's simulated drop). */
  detach(hostId: string, code = 1000, reason = ""): void {
    const held = this.channels.get(hostId);
    if (!held) return;
    if (held.ping) clearInterval(held.ping);
    this.channels.delete(hostId);
    held.channel.drop();
    held.channel.closeWire(code, reason);
  }

  /** A fetch that sends projected reverse URLs over their channel and everything else to `base`, unchanged. */
  fetchVia(base: typeof fetch | undefined): typeof fetch {
    return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const target = parseReverseUrl(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (!target) return (base ?? fetch)(input, init);
      const held = this.channels.get(target.hostId);
      if (!held) throw failure(`host '${target.hostId}' has no reverse channel connected`, "ECONNREFUSED");
      return held.channel.fetch(target.path, init);
    }) as typeof fetch;
  }

  /** A socket opener for the terminal relay: projected reverse URLs over their channel, everything else as `base` opens. */
  openSocketVia(base: ((url: string, headers: Record<string, string>) => WebSocket) | undefined) {
    return (url: string, headers: Record<string, string>): WebSocket => {
      const target = parseReverseUrl(url.replace(/^ws/, "http"));
      if (!target) {
        if (base) return base(url, headers);
        return new (WebSocket as unknown as new (u: string, i: { headers: Record<string, string> }) => WebSocket)(url, { headers });
      }
      const held = this.channels.get(target.hostId);
      if (held) return held.channel.openSocket(target.path) as unknown as WebSocket;
      const orphan = new ChannelSocket(randomUUID(), null);
      queueMicrotask(() => { orphan.onerror?.({}); });
      return orphan as unknown as WebSocket;
    };
  }

  /** A registry loader that adds each reverse host as an http entry at its projected URL, with no bearer. */
  registryVia(base: () => HostRegistryLoadResult): () => HostRegistryLoadResult {
    return () => {
      const loaded = base();
      if (!loaded.ok || !loaded.registry.reverseHosts?.length) return loaded;
      const projected: HttpHostEntry[] = loaded.registry.reverseHosts.map((r) => ({
        id: r.id, ...(r.hostId ? { hostId: r.hostId } : {}), transport: "http", url: reverseHostUrl(r.id),
      }));
      return { ok: true, registry: { ...loaded.registry, hosts: [...loaded.registry.hosts, ...projected] } };
    };
  }
}

/** Request-context middleware for the home: every remote path this daemon already serves reads its fetch, socket opener
 *  and registry from here, so a reverse host is served over its channel and every other host exactly as before. */
export function reverseChannelContext(hub: ReverseChannelHub) {
  return async (c: Context, next: Next) => {
    const get = (k: string) => c.get(k as never) as unknown;
    const set = c.set.bind(c) as (k: string, v: unknown) => void;
    set("remoteFetchImpl", hub.fetchVia(get("remoteFetchImpl") as typeof fetch | undefined));
    set("remoteSocketImpl", hub.openSocketVia(get("remoteSocketImpl") as ((u: string, h: Record<string, string>) => WebSocket) | undefined));
    set("hostRegistryLoader", hub.registryVia((get("hostRegistryLoader") as (() => HostRegistryLoadResult) | undefined) ?? loadHostRegistry));
    await next();
  };
}

/** The route a machine dials. The bearer it presents must equal its reverse entry's credential (resolved at call time,
 *  compared in constant time); anything else is a 401 before any upgrade, and no channel is attached. */
export function registerReverseChannelRoute(
  app: Hono,
  upgradeWebSocket: (createHandler: (c: Context) => unknown) => unknown,
  hub: ReverseChannelHub,
  opts: { loadRegistry?: () => HostRegistryLoadResult; env?: Record<string, string | undefined>; readFile?: (p: string) => string; refuse?: () => boolean } = {},
): void {
  const auth = async (c: Context, next: Next) => {
    if (opts.refuse?.()) return c.json({ error: "reverse_channel_unavailable" }, 503);
    const hostId = c.req.param("hostId") ?? "";
    const loaded = (opts.loadRegistry ?? loadHostRegistry)();
    const entry: ReverseHostEntry | undefined = loaded.ok ? loaded.registry.reverseHosts?.find((r) => r.id === hostId) : undefined;
    const presented = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "")?.[1]?.trim();
    const expected = entry ? resolveBearer(entry as unknown as HttpHostEntry, { env: opts.env, readFile: opts.readFile }) : null;
    if (!entry || !presented || !expected?.ok || !expected.token || !constantTimeEqual(presented, expected.token)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    await next();
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (app as any).get(REVERSE_CHANNEL_ROUTE, auth, (upgradeWebSocket as any)((c: Context) => {
    const hostId = c.req.param("hostId")!;
    let channel: HomeChannel | null = null;
    return {
      onOpen(_e: unknown, ws: ChannelWire) { channel = hub.attach(hostId, ws); },
      onMessage(e: { data: unknown }) { channel?.onFrame(e.data); },
      onClose() { if (channel) hub.release(hostId, channel); },
    };
  }));
}

// ---------------------------------------------------------------------------------------------------------------------
// The peer (the machine with no route in).

/** What the home may ask this machine for over the channel: the read-through allowlist, Talk's send and capture, and a
 *  terminal. The path is normalised first, so `..` can't walk out of an allowed prefix. This is the peer's own grant,
 *  checked on the peer, whatever the home sends. */
export function peerAllows(method: string, path: string, upgrade: boolean): { ok: true; path: string } | { ok: false } {
  let url: URL;
  try { url = new URL(path, "http://peer.invalid"); } catch { return { ok: false }; }
  if (url.origin !== "http://peer.invalid") return { ok: false };
  const p = url.pathname;
  const normalised = `${p}${url.search}`;
  const terminal = /^\/api\/terminal\/[^/]+$/.test(p);
  if (upgrade) return method === "GET" && terminal ? { ok: true, path: normalised } : { ok: false };
  if (method === "GET" && (isReadThroughPath(p) || terminal)) return { ok: true, path: normalised };
  if (method === "POST" && (p === "/api/transport/send" || p === "/api/transport/capture")) return { ok: true, path: normalised };
  return { ok: false };
}

export type DialerEvent =
  | { kind: "open" }
  | { kind: "closed"; failures: number; delayMs: number }
  | { kind: "discarded-answer"; id: string }
  | { kind: "refused"; method: string; path: string };

export interface ReverseDialerOptions {
  /** The home daemon's base URL (https in production, behind its tunnel). */
  homeUrl: string;
  /** This machine's id in the home's registry. */
  hostId: string;
  /** The link credential the home's reverse entry holds. */
  token: string;
  /** This machine's own daemon. */
  localUrl: string;
  /** This machine's own daemon's bearer, if it has one. Never sent to the home. */
  localToken?: string;
  signal: AbortSignal;
  random?: () => number;
  /** Close and redial when nothing arrives for this long (the home pings). Absent: no idle bound. */
  idleTimeoutMs?: number;
  onEvent?: (e: DialerEvent) => void;
}

function waitUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, ms);
    const stop = () => { clearTimeout(timer); resolve(); };
    signal.addEventListener("abort", stop, { once: true });
  });
}

const openSocket = (url: string, headers: Record<string, string>): WebSocket =>
  new (WebSocket as unknown as new (u: string, i: { headers: Record<string, string> }) => WebSocket)(url, { headers });

/** Dials the home and holds the channel; redials on any end with #4175's runner backoff (250 ms doubling to 8 s, times a
 *  random 0.5-1.5, a channel that delivers starting the count over). Never gives up until `signal` aborts. */
export async function runReverseChannelDialer(opts: ReverseDialerOptions): Promise<void> {
  let failures = 0;
  while (!opts.signal.aborted) {
    const delivered = await holdChannelOnce(opts);
    if (delivered) failures = 0;
    if (opts.signal.aborted) break;
    const delayMs = runnerRedialDelayMs(++failures, opts.random);
    opts.onEvent?.({ kind: "closed", failures, delayMs });
    await waitUnlessAborted(delayMs, opts.signal);
  }
}

/** One channel's life. Resolves when it ends, with whether the home ever said hello on it. */
function holdChannelOnce(opts: ReverseDialerOptions): Promise<boolean> {
  return new Promise((resolve) => {
    const wsBase = opts.homeUrl.replace(/\/$/, "").replace(/^http/, "ws");
    const localWsBase = opts.localUrl.replace(/\/$/, "").replace(/^http/, "ws");
    const localAuth: Record<string, string> = opts.localToken ? { Authorization: `Bearer ${opts.localToken}` } : {};
    let delivered = false;
    let ended = false;
    let idle: ReturnType<typeof setTimeout> | null = null;
    const inflight = new Map<string, AbortController>();
    const locals = new Map<string, { socket: WebSocket; early: string[] }>();
    let ws: WebSocket;
    try {
      ws = openSocket(`${wsBase}/api/reverse-channel/${encodeURIComponent(opts.hostId)}`, { Authorization: `Bearer ${opts.token}` });
    } catch { resolve(false); return; }
    const send = (frame: Frame): boolean => {
      if (ended || ws.readyState !== ws.OPEN) return false;
      try { ws.send(JSON.stringify(frame)); return true; } catch { return false; }
    };
    const armIdle = () => {
      if (!opts.idleTimeoutMs) return;
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => { try { ws.close(4408, "idle"); } catch { /* closing */ } finish(); }, opts.idleTimeoutMs);
    };
    const finish = () => {
      if (ended) return;
      ended = true;
      if (idle) clearTimeout(idle);
      opts.signal.removeEventListener("abort", onAbort);
      // GET reads in flight are abandoned; a POST already handed to this machine's daemon runs to its own end there, and
      // its answer is discarded (the home already reported it unknown). Nothing is kept for the next channel.
      for (const [, ac] of inflight) ac.abort();
      inflight.clear();
      for (const [, l] of locals) { try { l.socket.close(); } catch { /* closing */ } }
      locals.clear();
      resolve(delivered);
    };
    const onAbort = () => { try { ws.close(1000, "stopping"); } catch { /* closing */ } finish(); };
    opts.signal.addEventListener("abort", onAbort, { once: true });

    const handleRequest = async (frame: Frame) => {
      const id = String(frame.id);
      const method = String(frame.method ?? "GET").toUpperCase();
      const allowed = peerAllows(method, String(frame.path ?? ""), false);
      if (!allowed.ok) {
        opts.onEvent?.({ kind: "refused", method, path: String(frame.path) });
        send({ t: "res", id, status: 403, headers: { "content-type": "application/json" },
          body: JSON.stringify({ error: "reverse_channel_path_not_allowed", method, message: "This machine doesn't serve that path over its reverse channel." }) });
        return;
      }
      const ac = new AbortController();
      // Only a read is cancellable: a write handed to this daemon is left to finish, never half-cut by the channel.
      if (method === "GET") inflight.set(id, ac);
      const headers = { ...((frame.headers ?? {}) as Record<string, string>), ...localAuth };
      let res: Response;
      try {
        res = await fetch(`${opts.localUrl.replace(/\/$/, "")}${allowed.path}`, {
          method, headers, ...(typeof frame.body === "string" ? { body: frame.body } : {}), signal: ac.signal,
        });
      } catch (err) {
        inflight.delete(id);
        const cause = (err as { cause?: { code?: string } }).cause?.code;
        if (!send({ t: "res-err", id, neverConnected: cause !== undefined && PEER_NOT_CONNECTED_CODES.has(cause) })) opts.onEvent?.({ kind: "discarded-answer", id });
        return;
      }
      let body: string;
      try { body = await res.text(); } catch {
        inflight.delete(id);
        if (!send({ t: "res-err", id, neverConnected: false })) opts.onEvent?.({ kind: "discarded-answer", id });
        return;
      }
      inflight.delete(id);
      const answerHeaders: Record<string, string> = {};
      for (const name of PASSED_ANSWER_HEADERS) { const v = res.headers.get(name); if (v !== null) answerHeaders[name] = v; }
      if (!send({ t: "res", id, status: res.status, headers: answerHeaders, body })) opts.onEvent?.({ kind: "discarded-answer", id });
    };

    const handleSocketOpen = (frame: Frame) => {
      const id = String(frame.id);
      const allowed = peerAllows("GET", String(frame.path ?? ""), true);
      if (!allowed.ok) { send({ t: "ws-close", id, code: 4403, reason: "refused" }); return; }
      let socket: WebSocket;
      try { socket = openSocket(`${localWsBase}${allowed.path}`, localAuth); } catch { send({ t: "ws-close", id, code: 4503, reason: "unavailable" }); return; }
      socket.binaryType = "arraybuffer";
      const entry = { socket, early: [] as string[] };
      locals.set(id, entry);
      let closedSent = false;
      const closeOnce = (code: number, reason: string) => { if (closedSent) return; closedSent = true; locals.delete(id); send({ t: "ws-close", id, code, reason }); };
      socket.onopen = () => { send({ t: "ws-opened", id }); while (entry.early.length) socket.send(entry.early.shift()!); };
      socket.onmessage = (e) => {
        send(typeof e.data === "string" ? { t: "ws-data", id, s: e.data } : { t: "ws-data", id, b: Buffer.from(e.data as ArrayBuffer).toString("base64") });
      };
      socket.onerror = () => { closeOnce(4503, "unavailable"); };
      socket.onclose = (e) => { closeOnce(e.code === 1005 || e.code === 1006 ? 4503 : e.code, e.reason); };
    };

    ws.onopen = () => { armIdle(); };
    ws.onmessage = (e) => {
      armIdle();
      let frame: Frame;
      try { frame = JSON.parse(typeof e.data === "string" ? e.data : Buffer.from(e.data as ArrayBuffer).toString("utf8")) as Frame; } catch { return; }
      switch (frame.t) {
        case "hello": delivered = true; opts.onEvent?.({ kind: "open" }); return;
        case "ping": send({ t: "pong" }); return;
        case "req": void handleRequest(frame); return;
        case "cancel": inflight.get(String(frame.id))?.abort(); inflight.delete(String(frame.id)); return;
        case "ws-open": handleSocketOpen(frame); return;
        case "ws-data": {
          const l = locals.get(String(frame.id));
          if (!l) return;
          const data = typeof frame.s === "string" ? frame.s : null;
          if (data === null) return; // Terminal input is text.
          if (l.socket.readyState === l.socket.OPEN) l.socket.send(data);
          else if (l.early.length < MAX_EARLY_FRAMES) l.early.push(data);
          return;
        }
        case "ws-close": { const l = locals.get(String(frame.id)); locals.delete(String(frame.id)); try { l?.socket.close(); } catch { /* closing */ } return; }
      }
    };
    ws.onerror = () => { finish(); };
    ws.onclose = () => { finish(); };
  });
}
