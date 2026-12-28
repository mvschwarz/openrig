// The reverse channel: a machine with no route in (behind NAT, no tailnet) dials its home daemon and holds one WebSocket;
// the home serves its existing remote paths for that machine over it, exactly as if the machine were reachable by http.
// Nothing new is built for the paths themselves: the home's read-through (read-through.ts), Talk (remote-talk.ts) and terminal
// relay (terminal-ws.ts) already take a fetch, a registry loader and a socket opener from the request context. This module
// supplies all three:
//
// - a registry loader that projects each `transport: reverse` entry as an http entry whose URL is a reserved name under
//   `.invalid` (RFC 6761, never resolves) carrying the host id in its path, with the entry's pairing token as its bearer;
// - a fetch that sends any request for that URL over the machine's channel, and passes every other URL to the fetch it
//   wraps unchanged (existing http and ssh hosts behave exactly as before);
// - a socket opener that opens the machine's terminal socket over the channel, and real sockets for everything else.
//
// The grant is today's: the machine dials with its own operator token, which pairing handed
// the home and the home keeps in the entry's bearer_file; every request the home sends carries that same token, and the
// machine's own per-route checks decide, exactly as for a paired http host. The channel reaches what that token reaches, no
// more and no less. A reverse entry never resolves to an address: there is no direct-dial fallback.
//
// Framing: JSON text frames on one WebSocket, multiplexed by a random id per request or per relayed socket.
//   home -> machine: req {id, method, path, headers, body?} | cancel {id} | ws-open {id, path, auth?} | ws-data {id, s|b} |
//                    ws-close {id, code?, reason?} | ws-ack {id, n} | hello {v, hostId, flow} | ping
//   machine -> home: res {id, status, headers, body} | res-err {id, neverConnected} | ws-opened {id} | ws-data {id, s|b} |
//                    ws-close {id, code, reason} | pong
// Binary terminal frames (the geometry frame) ride as base64 in `b`.
//
// Honesty, the same as the http path's (remote-daemon-http.ts requestNeverConnected):
// - no channel, or a frame that couldn't be handed to the socket: the request never left this daemon. It fails with cause code
//   ECONNREFUSED, which every existing caller already reads as "never reached" (a send: `unavailable`).
// - a channel that drops after the frame left: every pending request fails with cause code OPENRIG_CHANNEL_LOST, which is NOT a
//   never-connected code, so a send reads as `unconfirmed` (202) and a read as unreachable. Nothing is retried, and nothing is
//   kept to replay on the next channel: the home keeps no request queue and the machine no response queue.
//
// Liveness on both ends: the home pings every channel and closes one that answers nothing for 2.5 pings (4408); the machine
// closes and redials when nothing arrives for its idle bound.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import WsClient from "ws";
import type { Context, Hono, Next } from "hono";
import { constantTimeEqual } from "../../middleware/auth-bearer-token.js";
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
/** Origin answer headers a peer passes back (the read-through's page markers, the content type, and a file's range answer). */
const PASSED_ANSWER_HEADERS = ["content-type", "x-openrig-limit", "x-openrig-truncated", "content-range", "accept-ranges"];
/** The pass a sign-in door in front of a machine's daemon admits : the home sends it from that machine's headers_file,
 *  read per request; the channel carries it by name, untouched, and the machine never mints one. */
export const DOOR_PASS_HEADER = "openrig-door-pass";
/** What a reverse host's headers_file may set: the channel carries only the door's pass from it (the other carried names are the
 *  request's own), so readHostHeaders leaves any other name out and says so in a warning, rather than letting it vanish unsaid. */
export const REVERSE_HEADERS_CARRIED = ["Openrig-Door-Pass"] as const;
/** Request headers a machine passes to its own daemon: the home's pairing token among them, as an http host would receive it, and a
 *  door's pass when the home's entry carries one. A forwarded save's identity stamp (session, relay, provenance) and person, and a
 *  file read's byte range, cross as they do over http: without the provenance, the machine would record the relayed actor as
 *  claimed. */
const PASSED_REQUEST_HEADERS = ["authorization", "content-type", "x-openrig-session", "x-openrig-relay", "x-openrig-provenance",
  "x-openrig-by", "range", DOOR_PASS_HEADER];
/** Frames a relayed terminal may queue before the peer's own terminal socket opens (the relay's own bound). */
const MAX_EARLY_FRAMES = 32;
/** Backpressure on the machine's side: when the channel holds more than HIGH_WATER bytes the home hasn't taken (a link slower than this
 *  machine's terminal output), the relay stops reading its local terminal sockets, so their output waits in this daemon's own terminal
 *  path instead of in front of every other answer on the channel; below LOW_WATER it reads again. Measured on two daemons at a
 *  256 KB/s uplink: without it the channel buffered 1.77 MB and quick reads waited up to the 5 s deadline. */
export const CHANNEL_HIGH_WATER = 256 * 1024;
export const CHANNEL_LOW_WATER = 64 * 1024;
/** Credit on a relayed terminal: the home acknowledges each terminal frame as it relays it (ws-ack), and the machine keeps at most this
 *  many unacknowledged bytes of one terminal's output in flight, end to end. The socket buffers along the path (the machine's, the
 *  network's, the home's) are then bounded too, so an answer waits behind at most this much terminal output: measured on two
 *  daemons at 256 KB/s, the high-water mark alone left quick reads waiting up to 5 s behind those buffers. Only when the home says it
 *  acknowledges (hello `flow: 1`), so a newer machine never stalls on an older home. */
export const TERMINAL_CREDIT = 128 * 1024;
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
    let n = 0;
    if (typeof frame.s === "string") { n = Buffer.byteLength(frame.s); this.onmessage?.({ data: frame.s }); }
    else if (typeof frame.b === "string") { const buf = Buffer.from(frame.b, "base64"); n = buf.byteLength; this.onmessage?.({ data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) }); }
    // Relayed: the machine may send that much more of this terminal (its credit, TERMINAL_CREDIT).
    if (n > 0) { try { this.channel?.emit({ t: "ws-ack", id: this.id, n }); } catch { /* channel gone */ } }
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
  /** When the machine last sent anything (a pong counts): the home's half of liveness (rev 2: a half-open channel is noticed on both sides). */
  lastFrameAt = Date.now();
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
        this.emit({ t: "req", id, method: init.method ?? "GET", path, headers: headerRecord(init.headers, PASSED_REQUEST_HEADERS), ...(init.redirect ? { redirect: init.redirect } : {}), ...(body !== undefined ? { body } : {}) });
      } catch {
        this.pending.delete(id); done();
        reject(failure(`host '${this.hostId}''s reverse channel could not take the request`, "ECONNREFUSED"));
      }
    });
  }

  openSocket(path: string, headers: Record<string, string> = {}): ChannelSocket {
    const id = randomUUID();
    const socket = new ChannelSocket(id, this);
    this.sockets.set(id, socket);
    const auth = Object.entries(headers).find(([k]) => k.toLowerCase() === "authorization")?.[1];
    const pass = Object.entries(headers).find(([k]) => k.toLowerCase() === DOOR_PASS_HEADER)?.[1];
    try { this.emit({ t: "ws-open", id, path, ...(auth ? { auth } : {}), ...(pass ? { pass } : {}) }); } catch { queueMicrotask(() => { socket.onerror?.({}); }); }
    return socket;
  }

  onFrame(raw: unknown): void {
    let frame: Frame;
    try { frame = JSON.parse(typeof raw === "string" ? raw : Buffer.from(raw as ArrayBuffer).toString("utf8")) as Frame; } catch { return; }
    this.lastFrameAt = Date.now();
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
      const body = typeof frame.b64 === "string" ? Buffer.from(frame.b64, "base64") : String(frame.body ?? "");
      p.resolve(new Response(NULL_BODY_STATUSES.has(status) ? null : body, { status, headers }));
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
  /** Where each machine's last channel times are kept (JSON), so this daemon still knows after a restart that a machine connected before.
   *  Without it a restart made every dialed-in machine read "never-connected" until it dialed again, though each one connects to pair.
   *  Absent: kept in memory only. */
  historyFile?: string;
}

/** What the home can say about a reverse host right now (/api/hosts): connected since, down since its last channel, refused (its
 *  last dial presented a token this home's entry doesn't hold: link it again), or never connected (since this daemon started, unless it keeps a history file). */
export type ReverseHostStatus =
  | { state: "connected"; since: string }
  | { state: "down"; lastConnectedAt: string; endedAt: string }
  | { state: "refused"; at: string; lastConnectedAt: string | null }
  | { state: "never-connected" };

/** Every dialed-in machine's channel on this (home) daemon. */
export class ReverseChannelHub {
  private readonly channels = new Map<string, { channel: HomeChannel; ping?: ReturnType<typeof setInterval>; since: number }>();
  private readonly history = new Map<string, { lastConnectedAt?: number; endedAt?: number; refusedAt?: number }>();
  constructor(private readonly opts: ReverseChannelHubOptions & { now?: () => number } = {}) { this.load(); }
  private now(): number { return (this.opts.now ?? Date.now)(); }

  /** The history kept before this daemon started. A channel still up when it stopped has no end recorded: it ended no later than now, so
   *  it reads as down since now, never as down since it connected (days ago, for a machine that stayed connected) or as never connected. */
  private load(): void {
    const f = this.opts.historyFile;
    if (!f) return;
    let kept: unknown;
    try { kept = JSON.parse(readFileSync(f, "utf8")); } catch { return; }
    const hosts = (kept as { hosts?: unknown })?.hosts;
    if (!hosts || typeof hosts !== "object") return;
    const at = (v: unknown) => { const t = typeof v === "string" ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : undefined; };
    for (const [id, v] of Object.entries(hosts as Record<string, unknown>)) {
      if (!id || id.length > 128 || !v || typeof v !== "object") continue;
      const r = v as Record<string, unknown>, h = { lastConnectedAt: at(r.lastConnectedAt), endedAt: at(r.endedAt), refusedAt: at(r.refusedAt) };
      if (h.lastConnectedAt !== undefined && (h.endedAt === undefined || h.endedAt < h.lastConnectedAt)) h.endedAt = this.now();
      if (h.lastConnectedAt !== undefined || h.refusedAt !== undefined) this.history.set(id, Object.fromEntries(Object.entries(h).filter(([, t]) => t !== undefined)));
    }
  }
  /** Written after each change, whole and atomically; a failed write keeps the history for this run only. */
  private save(): void {
    const f = this.opts.historyFile;
    if (!f) return;
    const iso = (t: number | undefined) => (t === undefined ? undefined : new Date(t).toISOString());
    const hosts = Object.fromEntries([...this.history].map(([id, h]) => [id, { lastConnectedAt: iso(h.lastConnectedAt), endedAt: iso(h.endedAt), refusedAt: iso(h.refusedAt) }]));
    try {
      mkdirSync(dirname(f), { recursive: true });
      const tmp = `${f}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ hosts }, null, 1)}\n`, { mode: 0o600 });
      renameSync(tmp, f);
    } catch { /* kept for this run only */ }
  }

  isConnected(hostId: string): boolean { return this.channels.get(hostId)?.channel.open === true; }
  channelOf(hostId: string): HomeChannel | undefined { return this.channels.get(hostId)?.channel; }

  /** A dial for `hostId` was refused (401: the token it presented isn't the one this home holds for it). */
  noteRefused(hostId: string): void { this.history.set(hostId, { ...this.history.get(hostId), refusedAt: this.now() }); this.save(); }
  /** Forget: nothing more to say about this id until it pairs again. */
  forget(hostId: string): void { this.detach(hostId, 4410, "forgotten"); this.history.delete(hostId); this.save(); }

  status(hostId: string): ReverseHostStatus {
    const iso = (t: number) => new Date(t).toISOString();
    const held = this.channels.get(hostId), h = this.history.get(hostId) ?? {};
    if (held?.channel.open) return { state: "connected", since: iso(held.since) };
    // A refusal after the last good channel ended: the home no longer holds the token that machine presents.
    if (h.refusedAt !== undefined && (h.endedAt === undefined || h.refusedAt >= h.endedAt)) {
      return { state: "refused", at: iso(h.refusedAt), lastConnectedAt: h.lastConnectedAt !== undefined ? iso(h.lastConnectedAt) : null };
    }
    if (h.lastConnectedAt !== undefined) return { state: "down", lastConnectedAt: iso(h.lastConnectedAt), endedAt: iso(h.endedAt ?? h.lastConnectedAt) };
    return { state: "never-connected" };
  }

  private ended(hostId: string): void {
    const h = this.history.get(hostId) ?? {};
    this.history.set(hostId, { ...h, endedAt: this.now() });
    this.save();
  }

  attach(hostId: string, wire: ChannelWire): HomeChannel {
    // One channel per machine: a new dial replaces the old one, whose requests in flight end as unknown.
    this.detach(hostId, 4000, "replaced by a newer channel");
    const channel = new HomeChannel(hostId, wire);
    // Each ping also checks the last one was answered: nothing from the machine for 2.5 pings means a half-open channel, closed from here
    // so reads fail at once (unreachable) instead of waiting out each caller's deadline.
    const pingMs = this.opts.pingMs;
    const ping = pingMs ? setInterval(() => {
      if (Date.now() - channel.lastFrameAt > pingMs * 2.5) { this.detach(hostId, 4408, "no answer to pings"); return; }
      try { channel.emit({ t: "ping" }); } catch { /* gone */ }
    }, pingMs) : undefined;
    ping?.unref?.();
    const since = this.now();
    this.channels.set(hostId, { channel, ping, since });
    this.history.set(hostId, { lastConnectedAt: since });
    this.save();
    channel.emit({ t: "hello", v: 1, hostId, flow: 1 });
    return channel;
  }

  /** Ends `hostId`'s channel if it is still `channel` (a replaced channel's late close never removes its successor). */
  release(hostId: string, channel: HomeChannel): void {
    const held = this.channels.get(hostId);
    if (held?.channel === channel) { if (held.ping) clearInterval(held.ping); this.channels.delete(hostId); this.ended(hostId); }
    channel.drop();
  }

  /** Closes `hostId`'s channel from this side (a revoke, a replacement, a test's simulated drop). */
  detach(hostId: string, code = 1000, reason = ""): void {
    const held = this.channels.get(hostId);
    if (!held) return;
    if (held.ping) clearInterval(held.ping);
    this.channels.delete(hostId);
    this.ended(hostId);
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
      if (held) return held.channel.openSocket(target.path, headers) as unknown as WebSocket;
      const orphan = new ChannelSocket(randomUUID(), null);
      queueMicrotask(() => { orphan.onerror?.({}); });
      return orphan as unknown as WebSocket;
    };
  }

  /** A registry loader that adds each reverse host as an http entry at its projected URL, with its pairing token (rev 2: the
   *  home's requests carry it, as they would to an http host). Never an address for the machine itself: no direct-dial fallback. */
  registryVia(base: () => HostRegistryLoadResult): () => HostRegistryLoadResult {
    return () => {
      const loaded = base();
      if (!loaded.ok || !loaded.registry.reverseHosts?.length) return loaded;
      const projected: HttpHostEntry[] = loaded.registry.reverseHosts.map((r) => ({
        id: r.id, ...(r.hostId ? { hostId: r.hostId } : {}), transport: "http", url: reverseHostUrl(r.id),
        ...(r.bearer_file ? { bearer_file: r.bearer_file } : {}), ...(r.bearer_env ? { bearer_env: r.bearer_env } : {}),
        // Its extra headers (a door's pass): every remote path reads the file per request and sends them, as for an http host.
        ...(r.headers_file ? { headers_file: r.headers_file, headers_carried: REVERSE_HEADERS_CARRIED } : {}),
        // Its relay choice: input to these seats isn't sent over the channel either.
        ...(r.typing_off ? { typing_off: r.typing_off } : {}),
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
      if (entry) hub.noteRefused(hostId);
      return c.json({ error: "unauthorized" }, 401);
    }
    // Only a WebSocket upgrade is served here; anything else is refused after the token check, so a dialer's plain GET learns
    // "accepted" (426) from "refused" (401) without opening a channel.
    if ((c.req.header("upgrade") ?? "").toLowerCase() !== "websocket") return c.json({ error: "upgrade_required" }, 426);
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

/** The path the home asks this machine for, normalised and locked to this machine's own origin: its API and plain health diagnostic.
 *  The grant is today's paired token, which the request carries: the machine's own routes check it, exactly as when a paired
 *  home calls it over http. Only the shape is refused here: a path that leaves the origin, or an upgrade other than a GET. */
export function peerPath(method: string, path: string, upgrade: boolean): { ok: true; path: string } | { ok: false } {
  let url: URL;
  try { url = new URL(path, "http://machine.invalid"); } catch { return { ok: false }; }
  if (url.origin !== "http://machine.invalid" || (!url.pathname.startsWith("/api/") && (upgrade || url.pathname !== "/healthz"))) return { ok: false };
  if (upgrade && method !== "GET") return { ok: false };
  return { ok: true, path: `${url.pathname}${url.search}` };
}

export type DialerEvent =
  | { kind: "open" }
  /** The channel ended (or never opened). `refused`: the home answered 401, so it no longer holds this machine's token. `reason`, when it
   *  wasn't the home: its sign-in door refused the pass ("door": the door's own 401) or sent the dial elsewhere ("redirect"). */
  | { kind: "closed"; failures: number; delayMs: number; refused: boolean; reason?: "door" | "redirect" }
  | { kind: "discarded-answer"; id: string }
  | { kind: "invalid-path"; method: string; path: string };

/** How long the dialer waits before its next dial: 1 s doubling (times 0.8-1.2), capped at 30 s, and at 60 s after 10 failures in a
 *  row; a refusal (401) waits 30 s, since nothing changes until the machine is linked again. A healthy dialer opens at most 4 upgrades
 *  in the first 10 s after its home restarts, inside the edge's 10-per-10-s rate limit. */
export function dialRedialDelayMs(failures: number, refused: boolean, random: () => number = Math.random): number {
  const jitter = 0.8 + random() * 0.4;
  if (refused) return Math.round(30_000 * jitter);
  const cap = failures > 10 ? 60_000 : 30_000;
  return Math.round(Math.min(cap, 1_000 * 2 ** Math.max(0, failures - 1)) * jitter);
}

export interface ReverseDialerOptions {
  /** The home daemon's base URL (https in production, behind its tunnel). */
  homeUrl: string;
  /** This machine's id in the home's registry. */
  hostId: string;
  /** This machine's own operator token: the pairing grant the home holds in its entry's bearer file (rev 2). */
  token: string;
  /** This machine's own daemon. */
  localUrl: string;
  signal: AbortSignal;
  random?: () => number;
  /** Close and redial when nothing arrives for this long (the home pings every 15 s). Absent: no idle bound. */
  idleTimeoutMs?: number;
  /** For the refusal check (tests). */
  fetchImpl?: typeof fetch;
  /** A sign-in door in front of the home: its pass, read again for every dial and refusal check (the dial-home headers file), so a
   *  renewed pass is used at the next dial. Never the grant: the Authorization header is always this machine's token. */
  headers?: () => Record<string, string>;
  /** Hears each channel's socket as it opens, so a caller can report what it has buffered (HomeDialer's status). */
  onSocket?: (ws: WebSocket | null) => void;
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

/** Dials the home and holds the channel; redials on any end (dialRedialDelayMs), a channel that delivers starting the count over.
 *  Never gives up until `signal` aborts. */
export async function runReverseChannelDialer(opts: ReverseDialerOptions): Promise<void> {
  let failures = 0;
  while (!opts.signal.aborted) {
    const delivered = await holdChannelOnce(opts);
    if (delivered) failures = 0;
    if (opts.signal.aborted) break;
    // A dial that never got the home's hello: was it refused (401), or just not reached? One plain GET says, without a channel.
    const answer = delivered ? "none" : await homeAnswer(opts), refused = answer === "refused";
    const delayMs = dialRedialDelayMs(++failures, refused, opts.random);
    opts.onEvent?.({ kind: "closed", failures, delayMs, refused, ...(answer === "door" || answer === "redirect" ? { reason: answer } : {}) });
    await waitUnlessAborted(delayMs, opts.signal);
  }
}

/** The door's headers for one dial: the caller's reader, never allowed to replace this machine's own Authorization. */
function doorHeaders(opts: ReverseDialerOptions): Record<string, string> {
  let h: Record<string, string> = {};
  try { h = opts.headers?.() ?? {}; } catch { h = {}; }
  return Object.fromEntries(Object.entries(h).filter(([k]) => k.toLowerCase() !== "authorization"));
}

/** What the home's channel route answers a plain GET: "refused" only for the home's own 401 (its token isn't the one the home holds);
 *  "door" for the sign-in door's own 401 (x-openrig-front-door: no pass, or one it no longer takes); "redirect" for a 3xx (a door sending
 *  the dial to a sign-in page elsewhere); "none" otherwise, or when it can't be reached. Only "refused" changes the redial pace. */
async function homeAnswer(opts: ReverseDialerOptions): Promise<"refused" | "door" | "redirect" | "none"> {
  try {
    const r = await (opts.fetchImpl ?? fetch)(`${opts.homeUrl.replace(/\/$/, "")}/api/reverse-channel/${encodeURIComponent(opts.hostId)}`, {
      headers: { ...doorHeaders(opts), authorization: `Bearer ${opts.token}` }, signal: AbortSignal.any([opts.signal, AbortSignal.timeout(5_000)]),
      // Never followed: this check needs only the home's own answer, and a redirect (a sign-in door sending us to a sign-in page
      // elsewhere) would carry the door's pass to another address. A redirect isn't the home refusing this machine's grant.
      redirect: "manual" });
    // A sign-in door's own refusal (its x-openrig-front-door answer: no pass, or one it no longer takes) isn't the home refusing this
    // machine's grant: the dial waits and tries again with the file read anew, rather than saying the home forgot this machine. The
    // header's presence is the door's mark, whatever its value: an empty one is still the door's.
    if (r.status === 401) return r.headers.has("x-openrig-front-door") ? "door" : "refused";
    return r.status >= 300 && r.status < 400 ? "redirect" : "none";
  } catch { return "none"; }
}

/** One channel's life. Resolves when it ends, with whether the home ever said hello on it. */
function holdChannelOnce(opts: ReverseDialerOptions): Promise<boolean> {
  return new Promise((resolve) => {
    const wsBase = opts.homeUrl.replace(/\/$/, "").replace(/^http/, "ws");
    const localWsBase = opts.localUrl.replace(/\/$/, "").replace(/^http/, "ws");
    let delivered = false;
    let ended = false;
    let idle: ReturnType<typeof setTimeout> | null = null;
    const inflight = new Map<string, AbortController>();
    const locals = new Map<string, { socket: WsClient; early: string[]; paused: boolean; inflight: number }>();
    let credit = false;   // the home acknowledges relayed terminal frames (hello flow: 1)
    const mayRead = (l: { inflight: number }) => ws.bufferedAmount <= CHANNEL_LOW_WATER && (!credit || l.inflight <= TERMINAL_CREDIT / 2);
    // Resumes paused terminal reads once the channel has drained below the low-water mark.
    const drain = setInterval(() => {
      if (ended) return;
      for (const l of locals.values()) if (l.paused && mayRead(l)) { l.paused = false; try { l.socket.resume(); } catch { /* closing */ } }
    }, 25);
    drain.unref?.();
    let ws: WebSocket;
    try {
      ws = openSocket(`${wsBase}/api/reverse-channel/${encodeURIComponent(opts.hostId)}`, { ...doorHeaders(opts), Authorization: `Bearer ${opts.token}` });
    } catch { clearInterval(drain); resolve(false); return; }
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
      clearInterval(drain);
      if (idle) clearTimeout(idle);
      opts.onSocket?.(null);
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
      const allowed = peerPath(method, String(frame.path ?? ""), false);
      if (!allowed.ok) {
        opts.onEvent?.({ kind: "invalid-path", method, path: String(frame.path) });
        send({ t: "res", id, status: 403, headers: { "content-type": "application/json" },
          body: JSON.stringify({ error: "reverse_channel_path_invalid", method, message: "That isn't a path on this machine's API." }) });
        return;
      }
      const ac = new AbortController();
      // Only a read is cancellable: a write handed to this daemon is left to finish, never half-cut by the channel.
      if (method === "GET") inflight.set(id, ac);
      const headers = { ...((frame.headers ?? {}) as Record<string, string>) };   // rev 2: the home's own bearer, as sent
      let res: Response;
      try {
        res = await fetch(`${opts.localUrl.replace(/\/$/, "")}${allowed.path}`, {
          method, headers, ...(typeof frame.body === "string" ? { body: frame.body } : {}),
          ...(frame.redirect === "manual" || frame.redirect === "error" ? { redirect: frame.redirect } : {}), signal: ac.signal,
        });
      } catch (err) {
        inflight.delete(id);
        const cause = (err as { cause?: { code?: string } }).cause?.code;
        if (!send({ t: "res-err", id, neverConnected: cause !== undefined && PEER_NOT_CONNECTED_CODES.has(cause) })) opts.onEvent?.({ kind: "discarded-answer", id });
        return;
      }
      // The answer's bytes cross unchanged: text that is valid UTF-8 goes as itself, anything else (an image from the files
      // route) as base64 in `b64`, which the home turns back into the same bytes.
      let answerBody: { body: string } | { b64: string };
      try {
        const bytes = Buffer.from(await res.arrayBuffer());
        const text = bytes.toString("utf8");
        answerBody = Buffer.from(text, "utf8").equals(bytes) ? { body: text } : { b64: bytes.toString("base64") };
      } catch {
        inflight.delete(id);
        if (!send({ t: "res-err", id, neverConnected: false })) opts.onEvent?.({ kind: "discarded-answer", id });
        return;
      }
      inflight.delete(id);
      const answerHeaders: Record<string, string> = {};
      for (const name of PASSED_ANSWER_HEADERS) { const v = res.headers.get(name); if (v !== null) answerHeaders[name] = v; }
      if (!send({ t: "res", id, status: res.status, headers: answerHeaders, ...answerBody })) opts.onEvent?.({ kind: "discarded-answer", id });
    };

    const handleSocketOpen = (frame: Frame) => {
      const id = String(frame.id);
      const allowed = peerPath("GET", String(frame.path ?? ""), true);
      if (!allowed.ok) { send({ t: "ws-close", id, code: 4403, reason: "refused" }); return; }
      let socket: WsClient;
      // The home's pairing token and, behind a door, the door's pass: both passed as sent, never minted here.
      const wsHeaders: Record<string, string> = { ...(typeof frame.auth === "string" ? { Authorization: frame.auth } : {}),
        ...(typeof frame.pass === "string" ? { "Openrig-Door-Pass": frame.pass } : {}) };
      try { socket = new WsClient(`${localWsBase}${allowed.path}`, { headers: wsHeaders }); } catch { send({ t: "ws-close", id, code: 4503, reason: "unavailable" }); return; }
      const entry = { socket, early: [] as string[], paused: false, inflight: 0 };
      locals.set(id, entry);
      let closedSent = false;
      const closeOnce = (code: number, reason: string) => { if (closedSent) return; closedSent = true; locals.delete(id); send({ t: "ws-close", id, code, reason }); };
      socket.on("open", () => { send({ t: "ws-opened", id }); while (entry.early.length) socket.send(entry.early.shift()!); });
      socket.on("message", (data: Buffer, isBinary: boolean) => {
        const bytes = Buffer.from(data);
        send(isBinary ? { t: "ws-data", id, b: bytes.toString("base64") } : { t: "ws-data", id, s: bytes.toString("utf8") });
        entry.inflight += bytes.byteLength;
        if (!entry.paused && (ws.bufferedAmount > CHANNEL_HIGH_WATER || (credit && entry.inflight > TERMINAL_CREDIT))) { entry.paused = true; socket.pause(); }
      });
      socket.on("error", () => { closeOnce(4503, "unavailable"); });
      socket.on("close", (code: number, reason: Buffer) => { closeOnce(code === 1005 || code === 1006 ? 4503 : code, Buffer.from(reason ?? "").toString("utf8")); });
    };

    ws.onopen = () => { armIdle(); opts.onSocket?.(ws); };
    ws.onmessage = (e) => {
      armIdle();
      let frame: Frame;
      try { frame = JSON.parse(typeof e.data === "string" ? e.data : Buffer.from(e.data as ArrayBuffer).toString("utf8")) as Frame; } catch { return; }
      switch (frame.t) {
        case "hello": delivered = true; credit = frame.flow === 1; opts.onEvent?.({ kind: "open" }); return;
        case "ws-ack": {
          const l = locals.get(String(frame.id));
          if (l && typeof frame.n === "number") {
            l.inflight = Math.max(0, l.inflight - frame.n);
            if (l.paused && mayRead(l)) { l.paused = false; try { l.socket.resume(); } catch { /* closing */ } }
          }
          return;
        }
        case "ping": send({ t: "pong" }); return;
        case "req": void handleRequest(frame); return;
        case "cancel": inflight.get(String(frame.id))?.abort(); inflight.delete(String(frame.id)); return;
        case "ws-open": handleSocketOpen(frame); return;
        case "ws-data": {
          const l = locals.get(String(frame.id));
          if (!l) return;
          const data = typeof frame.s === "string" ? frame.s : null;
          if (data === null) return; // Terminal input is text.
          if (l.socket.readyState === WsClient.OPEN) l.socket.send(data);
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
