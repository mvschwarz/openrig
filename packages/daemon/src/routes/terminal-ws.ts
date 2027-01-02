import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import * as fs from "node:fs";
import * as path from "node:path";
import { decodeImage, uploadsDir, seatUploadsDir, writeImage, IMAGE_MAX_BYTES, PASTED_NAME } from "../terminal/image-paste.js";
import { OPENRIG_HOME } from "../openrig-compat.js";
import type Database from "better-sqlite3";
import { physicalSessionName } from "../domain/session-registry.js";
import type { TmuxAdapter } from "../adapters/tmux.js";
import { constantTimeEqual } from "../middleware/auth-bearer-token.js";
import { resolvesToLocalHost } from "../domain/hosts/fanout-contract.js";
import { REMOTE_TERMINAL_CLOSE, REMOTE_TERMINAL_OPEN_TIMEOUT_MS, remoteTerminalReach, type RemoteTerminalDeps } from "../domain/hosts/remote-terminal.js";
import { loadHostRegistry, resolveHost } from "../domain/hosts/hosts-registry-reader.js";
import { remoteRawRequest } from "../domain/hosts/remote-daemon-http.js";
import { seatNamesFor, TYPING_OFF_LINE, typingOffFor } from "../domain/hosts/typing-off.js";
import {
  TerminalBrokerRegistry,
  type BrokerTmux,
  type TerminalSessionBroker,
  type TerminalSubscriber,
  type TerminalInputMessage,
} from "../terminal/TerminalSessionBroker.js";
import { OutputClock, TalkGate, TALK_WORDS, brokerCleanupSend, clearLine, talkLine, type TerminalMode } from "../terminal/talk-gate.js";
import { randomUUID } from "node:crypto";
import { inspectComposerInput } from "../domain/session-transport.js";
import { thisMachineName } from "../domain/hosts/machine-name.js";
import { readTerminalMode } from "../domain/terminal/terminal-mode.js";

const MAX_EARLY_TERMINAL_FRAMES = 32;
/** How often an open Talk viewer's socket looks at what's in front of the pane (one tmux read). */
const TALK_FRONT_MS = 3000;
const MAX_EARLY_TERMINAL_FRAME_BYTES = 256 * 1024;

type RelaySocket = { send(data: string | Uint8Array): void; close(code: number, reason: string): void };
// Node's WebSocket client (undici) takes handshake headers in its WebSocketInit, an undici extension the DOM type omits.
type ClientSocket = WebSocket;
const openClientSocket = (url: string, headers: Record<string, string>): ClientSocket =>
  new (WebSocket as unknown as new (url: string, init: { headers: Record<string, string> }) => ClientSocket)(url, { headers });

/** A close this side may send for that machine's close: its own when it's a code a server may send, else `unavailable`
 *  (1005 and 1006 only say the link ended without a close of its own). */
const relayedClose = (code: number, reason: string): [number, string] =>
  (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) || (code >= 3000 && code <= 4999)
    ? [code, reason] : [REMOTE_TERMINAL_CLOSE.unavailable, "unavailable"];

/** A terminal on a registered machine: this socket's frames pass to and from that machine's own terminal socket unchanged.
 *  Frames sent before that socket opens wait, bounded as a local terminal's do. Every way this ends (a confirmed refusal, an
 *  upstream that errors without closing, which undici does for a failed upgrade, an upgrade that isn't answered within its
 *  bound, its own close, or this side closing) goes through one settle: the client's socket closes once and no upstream,
 *  timer or queued input is kept. */
function remoteTerminalRelay(hostId: string, session: string, wantsGeometry: boolean, wantsTalk: boolean, deps: RemoteTerminalDeps) {
  let upstream: ClientSocket | null = null;
  let client: RelaySocket | null = null;
  let settled = false;
  let openTimer: ReturnType<typeof setTimeout> | null = null;
  const waiting: string[] = [];
  let waitingBytes = 0;
  // typing_off: for a seat on this registry entry's list, read for each frame (so turning it off or on applies to this open
  // socket's next frame), only scroll passes: keys and text get one line to this viewer, and any other frame isn't forwarded.
  // An unreadable registry isn't a confirmed choice, so frames pass as before. Output and geometry from that machine are untouched.
  // The choice follows the seat: the other names that machine knows it by are asked once, as the socket opens (a socket stays on
  // one seat), so the list can name either spelling. Until they're known, or if that machine can't say, the name asked decides.
  const loadRegistry = deps.loadRegistry ?? loadHostRegistry;
  let names: string[] = [];
  let told = false;
  let warnedUnknown = false;
  const admits = (data: string): boolean => {
    const off = typingOffFor(hostId, session, loadRegistry, names);
    if (off === null && !warnedUnknown) {
      warnedUnknown = true;
      console.warn(`[terminal] ${session} on ${hostId}: this daemon's registry couldn't be read for its typing_off choice, so input passes as before.`);
    }
    if (off !== true) { told = false; return true; }
    let type: unknown;
    try { type = (JSON.parse(data) as { type?: unknown } | null)?.type; } catch { type = undefined; }
    if (type === "scroll") return true;
    if ((type === "keys" || type === "text") && !told) {
      told = true;
      try { client?.send(`\r\n${TYPING_OFF_LINE}\r\n`); } catch { /* closed socket */ }
    }
    return false;
  };
  const settle = (code: number | null, reason: string) => {
    if (settled) return;
    settled = true;
    if (openTimer) { clearTimeout(openTimer); openTimer = null; }
    waiting.length = 0;
    waitingBytes = 0;
    const up = upstream;
    upstream = null;
    try { up?.close(); } catch { /* already closing */ }
    if (code !== null) { try { client?.close(code, reason); } catch { /* already closed */ } }
  };
  return {
    async onOpen(_evt: unknown, ws: RelaySocket) {
      client = ws;
      try {
        // Asked before that machine's socket opens, so input waiting for it is checked against the seat's every name at the flush.
        const [reach, seatNames] = await Promise.all([remoteTerminalReach(hostId, session, deps), seatNamesFor(hostId, session, { ...deps, loadRegistry })]);
        names = seatNames;
        if (settled) return;
        if (!reach.ok) console.warn(`[terminal] ${session} on ${hostId}: ${reach.why}. ${reach.detail}`);
        // A confirmed outcome stops here. A check with no usable answer still lets the real attempt decide.
        if (!reach.ok && !reach.open) { settle(REMOTE_TERMINAL_CLOSE[reach.why], reach.why); return; }
        const target = reach.ok ? reach : reach.open!;
        let socket: ClientSocket;
        try {
          // The seat's own machine runs Talk for it, under that machine's own Talk | Full terminal switch; its lines come back as frames.
          const query = [wantsGeometry ? "geometry=1" : "", wantsTalk ? "talk=1" : ""].filter(Boolean).join("&");
          socket = (deps.openSocket ?? openClientSocket)(query ? `${target.socketUrl}?${query}` : target.socketUrl,
            { ...(target.token ? { Authorization: `Bearer ${target.token}` } : {}), ...(target.headers ?? {}) });
        } catch {
          console.warn(`[terminal] ${session} on ${hostId}: invalid-entry. The terminal socket for that machine couldn't be opened from its registry entry.`);
          settle(REMOTE_TERMINAL_CLOSE["invalid-entry"], "invalid-entry");
          return;
        }
        socket.binaryType = "arraybuffer";
        upstream = socket;
        // That machine answered its check; an upgrade it never answers would otherwise wait on the client's own header timeout.
        openTimer = setTimeout(() => { settle(REMOTE_TERMINAL_CLOSE.unavailable, "unavailable"); }, deps.openTimeoutMs ?? REMOTE_TERMINAL_OPEN_TIMEOUT_MS);
        socket.onopen = () => {
          if (openTimer) { clearTimeout(openTimer); openTimer = null; }
          // Checked again here: input waiting from before typing was turned off isn't sent, and isn't kept.
          while (waiting.length > 0 && socket.readyState === socket.OPEN) {
            const next = waiting.shift()!;
            if (admits(next)) socket.send(next);
          }
          waitingBytes = 0;
        };
        socket.onmessage = (event) => {
          try { ws.send(typeof event.data === "string" ? event.data : new Uint8Array(event.data as ArrayBuffer)); } catch { /* closed socket */ }
        };
        socket.onerror = () => { settle(REMOTE_TERMINAL_CLOSE.unavailable, "unavailable"); };
        socket.onclose = (event) => { settle(...relayedClose(event.code, event.reason)); };
      } catch {
        settle(REMOTE_TERMINAL_CLOSE.unavailable, "unavailable");
      }
    },

    onMessage(evt: { data: unknown }) {
      if (settled) return;
      const data = typeof evt.data === "string" ? evt.data : "";
      if (!data) return;
      if (!admits(data)) return;
      if (upstream && upstream.readyState === upstream.OPEN) { upstream.send(data); return; }
      const bytes = Buffer.byteLength(data, "utf8");
      if (waiting.length >= MAX_EARLY_TERMINAL_FRAMES || waitingBytes + bytes > MAX_EARLY_TERMINAL_FRAME_BYTES) {
        settle(1009, "terminal input before ready exceeded buffer limit");
        return;
      }
      waiting.push(data);
      waitingBytes += bytes;
    },

    onClose() { settle(null, ""); },
  };
}

/** A local seat's working folder (its node's, as compaction finds it), by its session name or address; null when it isn't known. */
function seatCwd(db: Database.Database | undefined, sessionName: string): string | null {
  if (!db) return null;
  try {
    const one = (n: string) => (db.prepare("SELECT n.cwd AS cwd FROM sessions s JOIN nodes n ON s.node_id = n.id WHERE s.session_name = ? ORDER BY s.id DESC LIMIT 1").get(n) as { cwd: string | null } | undefined)?.cwd ?? null;
    return one(sessionName) ?? one(physicalSessionName(db, sessionName));
  } catch { return null; }
}
/** How long a paired machine has to save or read a picture. */
const REMOTE_IMAGE_TIMEOUT_MS = 30_000;
/** A paired machine reached over http, by its registered id, or why not. */
function pairedHost(hostId: string): { host: Extract<ReturnType<typeof resolveHost>, { ok: true }>["host"] & { transport: "http" } } | { error: "unknown_host" | "host_unreachable" } {
  const registry = loadHostRegistry();
  if (!registry.ok) return { error: "host_unreachable" };
  const resolved = resolveHost(registry.registry, hostId);
  if (!resolved.ok) return { error: "unknown_host" };
  if (resolved.host.transport !== "http") return { error: "host_unreachable" };
  return { host: resolved.host as never };
}

/** Terminal bearer authentication; server.ts applies the shared browser boundary before this route. */
export function terminalAuthMiddleware(opts: { bearerToken: string | null }) {
  return async (c: { req: { header(name: string): string | undefined; query(name: string): string | undefined }; json(data: unknown, status: number): unknown }, next: () => Promise<void>) => {
    const token = opts.bearerToken;
    if (!token) { await next(); return; }
    const header = c.req.header("Authorization") ?? c.req.header("authorization");
    if (header) {
      const match = /^Bearer\s+(.+)$/i.exec(header);
      if (match && constantTimeEqual(match[1]!.trim(), token)) { await next(); return; }
    }
    const queryToken = c.req.query("token");
    if (queryToken && constantTimeEqual(queryToken.trim(), token)) { await next(); return; }
    return c.json({ error: "unauthorized", hint: "Pass terminal token via Authorization header or ?token= query" }, 401);
  };
}

/** Registers the terminal route. Returns its shutdown cleanup: once the daemon's WebSocket clients are closed, it awaits
 *  every broker's teardown (a pipe still opening, a viewer's detach still finishing), and no new terminal starts. */
export function registerTerminalWs(
  app: Hono,
  upgradeWebSocket: Parameters<typeof import("@hono/node-ws").createNodeWebSocket>[0] extends { app: infer _A } ? never : never,
  opts: { bearerToken: string | null; fixedGeometry?: () => boolean; remoteOpenTimeoutMs?: number },
): () => Promise<void>;
export function registerTerminalWs(
  app: Hono,
  upgradeWebSocket: (createHandler: (c: unknown) => unknown) => unknown,
  opts: { bearerToken: string | null; livenessIntervalMs?: number; fixedGeometry?: () => boolean; remoteOpenTimeoutMs?: number; terminalMode?: () => TerminalMode },
): () => Promise<void> {
  // Talk (the default) or Full terminal, read for each frame so a change applies to open sockets at their next key.
  const modeNow = opts.terminalMode ?? (() => readTerminalMode().mode);
  const terminalAuth = terminalAuthMiddleware(opts);
  let shuttingDown = false;

  // One daemon-owned broker registry shared across every WebSocket connection,
  // created lazily from the first connection's tmux adapter (a daemon
  // singleton). This is what makes many viewers of one seat share ONE pipe and
  // a fanned-out stream instead of fighting over per-connection pipes.
  let registry: TerminalBrokerRegistry | null = null;
  const getRegistry = (tmux: BrokerTmux): TerminalBrokerRegistry => {
    if (!registry) {
      registry = new TerminalBrokerRegistry(tmux, { livenessMs: opts.livenessIntervalMs, fixedGeometry: opts.fixedGeometry });
    }
    return registry;
  };

  // Image paste (terminal/image-paste.ts): saves in the seat's usable working folder, with the daemon's state folder as fallback. Local
  // typing uses the same typing guard; delivered only once the path reached the prompt. Images only, 10 MB. A paired machine's seat forwards
  // to that machine's route with type: false, saving there without typing; a Conversation send carries the returned path.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (app as any).post(
    "/api/terminal/:sessionName/image",
    terminalAuth,
    bodyLimit({ maxSize: Math.ceil(IMAGE_MAX_BYTES / 3) * 4 + 64 * 1024, onError: (c: any) => c.json({ error: "image_too_large" }, 413) }),
    async (c: any) => {
      const sessionName = c.req.param("sessionName")!;
      const tmux = c.get("tmuxAdapter") as TmuxAdapter | undefined;
      if (!tmux) return c.json({ error: "tmux_unavailable" }, 503);
      const body = await c.req.json().catch(() => null) as { data?: unknown; type?: unknown } | null;
      const img = decodeImage(body?.data);
      if ("error" in img) return c.json({ error: img.error }, img.error === "image_too_large" ? 413 : 400);
      // A paired machine's seat (?host=<id>): the picture goes to that machine's own image route, with this daemon's credential for it
      // (as its terminal does), and its answer comes back as it is. Saved there, never typed from here: a paired seat takes type: false only.
      const hostParam = c.req.query("host")?.trim();
      const hostId = hostParam && !resolvesToLocalHost(hostParam) ? hostParam : "";
      if (hostId) {
        if (body?.type !== false) return c.json({ error: "image_not_delivered", reason: "paired_type_not_supported" }, 409);
        const host = pairedHost(hostId);
        if ("error" in host) return c.json({ error: host.error }, host.error === "unknown_host" ? 404 : 409);
        // That machine's Core must know type: false. A daemon with only the original upload route types the path at its seat's prompt and
        // ignores type, so ask first: only a Core with the read-back route answers a made-up name with image_not_found.
        const probe = await remoteRawRequest(host.host, `/api/terminal/${encodeURIComponent(sessionName)}/image/pasted-00000000T000000-none.png`, { timeoutMs: REMOTE_IMAGE_TIMEOUT_MS });
        let knows = false; try { knows = probe.ok && probe.status === 404 && JSON.parse(probe.bodyText ?? "")?.error === "image_not_found"; } catch { knows = false; }
        if (!knows) return c.json({ error: "image_route_unsupported", hostId }, probe.ok ? 404 : 502);
        const r = await remoteRawRequest(host.host, `/api/terminal/${encodeURIComponent(sessionName)}/image`, { method: "POST", body: JSON.stringify({ data: body.data, type: false }),
          headers: { "content-type": "application/json" }, timeoutMs: REMOTE_IMAGE_TIMEOUT_MS });
        if (!r.ok) return c.json({ error: "image_not_delivered", reason: `host_${r.kind}` }, 502);
        // A save there says which machine it reached (host), so a caller can tell it from a home daemon that ignored ?host= and saved here.
        let out: unknown = null; try { out = JSON.parse(r.bodyText); } catch { out = null; }
        if (r.status === 200 && out && typeof out === "object" && (out as { saved?: unknown }).saved === true) return c.json({ ...(out as object), host: hostId }, 200);
        return new Response(r.bodyText, { status: r.status, headers: { "content-type": r.contentType || "application/json" } });
      }
      if (!(await tmux.hasSession(sessionName))) return c.json({ error: "session_not_found" }, 404);
      // In the seat's own working folder (.openrig/uploads), which every runtime that reads its workspace can open; else, said in the answer,
      // the state folder's uploads/<seat> (a read-only or unknown working folder).
      const seatDir = seatUploadsDir(seatCwd(c.get("db" as never) as Database.Database | undefined, sessionName));
      let file: string;
      try { file = writeImage(seatDir ?? uploadsDir(OPENRIG_HOME, sessionName), img.bytes, img.ext); }
      catch { return c.json({ error: "image_write_failed" }, 500); }
      const where = seatDir ? "workspace" : "state";
      // type: false saves it and answers its path, typing nothing: a Conversation send carries the path in the person's own message.
      if (body?.type === false) return c.json({ ok: true, saved: true, path: file, where, type: img.type, bytes: img.bytes.length });
      // The path at the prompt, with a space after it so the person's next words don't run into it; no Enter.
      let inputIssued: boolean | undefined = false;
      // With a viewer open, the path is typed in the pane's input order (writeInOrder), so it can't land between a Talk cleanup's check
      // and its key. It's recorded as its own writer first as well, so that cleanup never takes it for the viewer's line (noted before
      // the write, since a failed write may still reach the pane). With no viewer there's no queue, and it's typed directly.
      const broker = getRegistry(tmux as unknown as BrokerTmux).get(sessionName);
      broker?.noteWrite("image-paste");
      const type = async () => {
        // Spaces escaped as a terminal's own drag-and-drop does, so a state folder with a space still reads as one path.
        inputIssued = undefined;
        const r = await tmux.sendText(sessionName, `${file.replace(/([\\ ])/g, "\\$1")} `);
        inputIssued = r.ok ? true : r.inputIssued;
        if (!r.ok) throw Object.assign(new Error(r.message ?? "not typed"), { code: r.code });
      };
      try {
        const deliver = () => typeof (tmux as any).humanInput === "function" ? (tmux as any).humanInput(sessionName, type) as Promise<void> : type();
        if (broker) await broker.writeInOrder("image-paste", deliver); else await deliver();
      } catch (error) {
        const failure = error as { code?: unknown; inputIssued?: boolean };
        const issued = failure?.inputIssued ?? inputIssued;
        const unconfirmed = issued !== false;
        return c.json({ error: unconfirmed ? "image_delivery_unconfirmed" : "image_not_delivered",
          reason: typeof failure?.code === "string" ? failure.code : "terminal_input_failed", path: file,
          ...(unconfirmed ? { unconfirmed: true } : {}), ...(typeof issued === "boolean" ? { inputIssued: issued } : {}) }, 409);
      }
      return c.json({ ok: true, delivered: true, path: file, type: img.type, bytes: img.bytes.length });
    },
  );

  // A picture this route saved for a session, read back by name (Studio shows it in the conversation): only a name this route makes, only in
  // that session's own folder, with the operator's token. Nothing else under the state folder is reachable here.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (app as any).get(
    "/api/terminal/:sessionName/image/:name",
    terminalAuth,
    async (c: any) => {
      const name = String(c.req.param("name") ?? "");
      if (!PASTED_NAME.test(name)) return c.json({ error: "image_not_found" }, 404);
      const hostParam = c.req.query("host")?.trim();
      const hostId = hostParam && !resolvesToLocalHost(hostParam) ? hostParam : "";
      if (hostId) {   // a paired machine's seat: read there, the bytes passed through as they came
        const host = pairedHost(hostId);
        if ("error" in host) return c.json({ error: "image_not_found" }, 404);
        const r = await remoteRawRequest(host.host, `/api/terminal/${encodeURIComponent(c.req.param("sessionName")!)}/image/${encodeURIComponent(name)}`, { as: "bytes", timeoutMs: REMOTE_IMAGE_TIMEOUT_MS });
        if (!r.ok || r.status !== 200 || !/^image\/(png|jpeg|gif|webp)$/.test(r.contentType)) return c.json({ error: "image_not_found" }, 404);
        return new Response(r.bodyBytes, { status: 200, headers: { "content-type": r.contentType, "cache-control": "private, max-age=3600", "x-content-type-options": "nosniff" } });
      }
      // The seat's working folder first (where it's saved now), then the state folder's (where it was, or where it falls back to); a real
      // file only, never through a link.
      const sessionName = c.req.param("sessionName")!, cwd = seatCwd(c.get("db" as never) as Database.Database | undefined, sessionName);
      const seatDir = seatUploadsDir(cwd, { create: false });   // only one that resolves inside the working folder, never made here
      const dirs = [...(seatDir ? [seatDir] : []), uploadsDir(OPENRIG_HOME, sessionName)];
      let bytes: Buffer | null = null;
      for (const d of dirs) {
        let fd: number | undefined;
        try {
          fd = fs.openSync(path.join(d, name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
          if (fs.fstatSync(fd).isFile()) { bytes = fs.readFileSync(fd); break; }
        } catch { /* not here */ }
        finally { if (fd !== undefined) fs.closeSync(fd); }
      }
      if (!bytes) return c.json({ error: "image_not_found" }, 404);
      const ext = name.split(".").pop() as string;
      const type = ({ png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp" } as Record<string, string>)[ext] ?? "application/octet-stream";
      return new Response(new Uint8Array(bytes), { status: 200, headers: { "content-type": type, "cache-control": "private, max-age=3600", "x-content-type-options": "nosniff" } });
    },
  );

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (app as any).get(
    "/api/terminal/:sessionName",
    terminalAuth,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (upgradeWebSocket as any)((c: any) => {
      const sessionName = c.req.param("sessionName")!;
      // `?geometry=1` opts this viewer in to the pane's size, sent as a BINARY frame holding UTF-8 JSON
      // `{"type":"geometry","cols":N,"rows":M}`. Terminal output is always a text frame, so the two can't be confused.
      // Without the flag, the frames on this socket are unchanged.
      const wantsGeometry = c.req.query("geometry") === "1";
      // `?talk=1` opts this viewer in to Talk's lines as BINARY frames of UTF-8 JSON, drawn beside the terminal, not in it (an agent's
      // redraw wiped a line written into the stream): `{"type":"talk","why","line"}` for refused input, and `{"type":"talk-front",
      // "shell":bool,"why"?,"line"?}` when what's in front of the pane changes (an agent that quit leaves a view-only command line).
      // Without the flag a refusal is a text line in the stream, as before.
      const wantsTalk = c.req.query("talk") === "1";
      // `?host=<id>`: that seat is on a registered machine, so its own daemon serves this terminal through the relay.
      const hostParam = typeof c.req.query("host") === "string" ? c.req.query("host").trim() : "";
      if (hostParam && !resolvesToLocalHost(hostParam)) {
        return remoteTerminalRelay(hostParam, sessionName, wantsGeometry, wantsTalk, {
          loadRegistry: c.get("hostRegistryLoader") as RemoteTerminalDeps["loadRegistry"],
          fetchImpl: c.get("remoteFetchImpl") as typeof fetch | undefined,
          openTimeoutMs: opts.remoteOpenTimeoutMs,
          openSocket: c.get("remoteSocketImpl") as RemoteTerminalDeps["openSocket"],
        });
      }
      // `broker` is set once early frames have drained, so new frames go to it directly. `attached` is set as soon as
      // attach succeeds, so a close during the drain detaches at once and the broker can drop input still queued.
      let broker: TerminalSessionBroker | null = null;
      let attached: TerminalSessionBroker | null = null;
      let subscriber: TerminalSubscriber | null = null;
      // The WebSocket can close DURING the async attach (before the broker
      // reference resolves). Without this flag, onClose would find broker===null
      // and skip detach, leaving a phantom subscriber + a leaked pipe once attach
      // finally resolves. The flag lets onOpen re-detach after the fact.
      let closed = false;
      // A client is allowed to send the moment its ws.onopen fires (the CHAT
      // initialText frame does exactly that — OPR.0.4.4.20 delta-C), which can
      // land here while onOpen is still awaiting attach. Buffer those frames and
      // drain them once the broker resolves; dropping them loses the one
      // pre-populated CHAT frame every time attach is slower than the client.
      // Each keeps the failure count of the session's broker when it arrived (see TerminalSessionBroker.input). Attach
      // registers this broker before any frame arrives, so a frame never counts against another one.
      const earlyFrames: { data: string; generation: number }[] = [];
      let earlyFrameBytes = 0;
      // This viewer's Talk gate (talk-gate.ts), made when the socket opens with the daemon's tmux adapter; its lines name this machine.
      let talk: TalkGate | null = null;
      // This viewer, as the pane's input queue records its writes: Talk's cleanup stops when another viewer writes to the pane.
      const viewerId = randomUUID();
      // The pane's write count when this viewer's current line began, before its first keystroke: cleanup's authority is that draft being this
      // viewer's alone since then. null: not known (Full terminal typed past Talk), so any other viewer's write ever ends a cleanup.
      let lineMark: number | null = null;
      // The seat's delivery lease (SeatDeliveryGuard.exclusive, the one typed deliveries take), when its adapter has a guard for this seat:
      // Talk clears a refused line under it. Set when the socket opens.
      let seatLease: (<T>(fn: () => Promise<T>) => Promise<T>) | null = null;
      // When the pane last wrote to this viewer on its own: Talk's sign that the agent is writing (a Codex answer streaming draws no
      // "working" row). The echo of this viewer's own frames isn't counted, or a Ctrl-C after typing would pass as if Codex were writing.
      const outClock = new OutputClock();
      let sendTalk: ((frame: Record<string, unknown>) => void) | null = null;
      let frontTimer: ReturnType<typeof setTimeout> | null = null;
      const settings = c.get("settingsStore") as { resolveOne?: (k: string) => { value: unknown; source: string } | undefined } | undefined;
      const rigRepo = c.get("rigRepo") as { listUnarchivedRigNames?: () => string[] } | undefined;
      const machineLabel = thisMachineName({ setting: () => (settings?.resolveOne?.("host.name") as never) ?? null, rigNames: () => rigRepo?.listUnarchivedRigNames?.() ?? [] }) ?? "this machine";
      // Input frames are judged and sent one at a time, in arrival order: the gate awaits a pane read, and frames aren't awaited by the
      // socket, so without this a later key could pass an earlier one (and the gate's line would be read out of order).
      let inputChain: Promise<void> = Promise.resolve();

      // `generation`: for a frame that waited for attach, the broker's failure count when it arrived (see input).
      const handleFrame = (target: TerminalSessionBroker, data: string, generation?: number): Promise<void> => {
        outClock.input();
        const run = inputChain.then(() => handleOne(target, data, generation)).finally(() => outClock.input());
        inputChain = run.catch(() => {});
        return run;
      };
      const handleOne = async (target: TerminalSessionBroker, data: string, generation?: number): Promise<void> => {
        let msg: Record<string, unknown>;
        try { msg = JSON.parse(data) as Record<string, unknown>; }
        catch { return; } // Malformed frames are not input attempts.
        try {
          // Talk: refused input gets one line to this viewer and never reaches the pane.
          const input: TerminalInputMessage | null = msg.type === "keys" && Array.isArray(msg.keys) ? { type: "keys", keys: (msg.keys as unknown[]).map(String) }
            : msg.type === "text" && typeof msg.text === "string" ? { type: "text", text: msg.text } : null;
          if (input && talk && modeNow() === "talk") {
            const startsLine = talk.lineIsEmpty();
            const d = await talk.admit(input);
            // This frame passes and its line was empty: the line begins here, so its mark is the pane's write count before this write.
            if (d.ok && startsLine) lineMark = target.writeMark();
            outClock.input();
            if (!d.ok) {
              // Refused at Enter: what this viewer typed on that line is in the agent's input, and the next message delivered to the agent
              // would be typed onto it and submitted with it (a "!" line run as shell commands). Talk empties it, past itself, and says so.
              let line = talkLine(d, machineLabel);
              if (d.clear) {
                // Under the seat's delivery lease (SeatDeliveryGuard.exclusive, the one typed deliveries take): a delivery arriving meanwhile
                // waits until the input is clear, never typed into it while it's cleared (its words wiped, its Enter submitting the rest).
                const gate = talk;
                // From the refusal on, another viewer's write to the pane ends the cleanup (drawn yet or not); each key's own check (the input
                // still holds the refused line) runs in that key's slot of the pane's input queue.
                const send = brokerCleanupSend(target, viewerId, lineMark ?? 0, generation);
                const clearNow = () => gate.clear(send);
                const done = await (seatLease ? seatLease(clearNow) : clearNow()).catch(() => ({ cleared: false as const, left: "unread" as const, text: null }));
                line = `${line} ${clearLine(done)}`;
              }
              if (sendTalk) sendTalk({ type: "talk", why: d.why, line, ...(d.quiet ? { quiet: true } : {}) });
              else if (!d.quiet) { try { subscriber?.send(`\r\n${line}\r\n`); } catch { /* disconnected */ } }
              return;
            }
          } else if (input && talk) {
            // Full terminal: the input goes to the pane without Talk, so Talk's own record of this viewer's line is stale from here; it reads
            // the screen when Talk resumes (CodeRabbit on #5770).
            talk.bypassed();
            lineMark = null;
          }
          if (msg.type === "keys" && Array.isArray(msg.keys)) {
            await target.input({ type: "keys", keys: msg.keys as string[] }, generation, viewerId);
          } else if (msg.type === "text" && typeof msg.text === "string") {
            await target.input({ type: "text", text: msg.text }, generation, viewerId);
          } else if (msg.type === "scroll" && typeof msg.offset === "number") {
            // OPR.0.4.0.39: per-subscriber scroll-back (tmux capture-pane window).
            // offset = lines above the live bottom; 0 = live. Per-connection so each
            // viewer scrolls independently (read-only on the shared pane).
            if (subscriber) await target.scroll(subscriber, msg.offset);
          }
          // FR-7: there is intentionally NO resize branch. The broker owns the
          // fixed canonical geometry; a client-driven resize is ignored so
          // multiple viewers cannot shrink the shared pane.
        } catch (error) {
          const failure = error as { code?: unknown; cancelQueued?: boolean; inputIssued?: boolean } | undefined;
          const reason = failure?.code;
          const code = typeof reason === "string" && /^[a-z0-9_]+$/.test(reason) ? reason : "terminal_input_failed";
          // A failed native Windows text (cancelQueued) may already be in the console.
          const status = failure?.cancelQueued && failure.inputIssued ? "may have been typed. Check the pane" : "was not sent";
          // Terminal frames are text, written directly by every viewer. Report to this sender only, without echoing input.
          try { subscriber?.send(`\r\n[OpenRig: terminal input ${status} (${code}).]\r\n`); } catch { /* disconnected */ }
        }
      };

      return {
        async onOpen(_evt: unknown, ws: { send(data: string | Uint8Array): void; close(code: number, reason: string): void }) {
          if (shuttingDown) { closed = true; ws.close(1001, "daemon shutting down"); return; }
          const tmux = c.get("tmuxAdapter") as TmuxAdapter | undefined;
          const guard = (tmux as { deliveryGuard?: { maybeTarget(name: string): { nodeId: string } | null; exclusive<T>(nodeId: string, fn: () => T | Promise<T>): Promise<T> } } | undefined)?.deliveryGuard;
          const seatNode = guard?.maybeTarget(sessionName)?.nodeId ?? null;
          seatLease = guard && seatNode ? (fn) => guard.exclusive(seatNode, fn) : null;
          if (!tmux) { ws.close(1011, "tmux adapter unavailable"); return; }
          // Adapt the WebSocket to a broker subscriber. The broker owns the pipe,
          // the seed, the fanout, honest session-death close, and cleanup.
          const sub: TerminalSubscriber = {
            send: (data: string) => { outClock.output(); try { ws.send(data); } catch { /* closed socket */ } },
            close: (code: number, reason: string) => { try { ws.close(code, reason); } catch { /* already closed */ } },
          };
          if (wantsGeometry) {
            sub.geometry = (cols: number, rows: number) => {
              try { ws.send(new TextEncoder().encode(JSON.stringify({ type: "geometry", cols, rows }))); } catch { /* closed socket */ }
            };
          }
          subscriber = sub;
          if (wantsTalk) sendTalk = (frame) => { try { ws.send(new TextEncoder().encode(JSON.stringify(frame))); } catch { /* closed socket */ } };
          // Async so a tmux without these reads (or one that throws) fails open inside the gate, never failing the frame.
          talk = new TalkGate({
            lastOutputAt: () => outClock.last(),
            foreground: async () => (typeof tmux.getPaneCommand === "function" ? tmux.getPaneCommand(sessionName, true) : null),
            screen: async () => (typeof tmux.capturePaneContent === "function" ? tmux.capturePaneContent(sessionName, 20, undefined, true) : null),
            composer: async () => {
              if (typeof tmux.captureSessionComposerSnapshot !== "function") return null;
              const input = inspectComposerInput(await tmux.captureSessionComposerSnapshot(sessionName));
              // With where its cursor is, so Talk checks a frame's text where it lands (CodeRabbit on #5770).
              return input.state === "empty" ? { text: "", at: 0 } : input.state === "text" ? { text: input.rows.join("\n"), at: input.cursorIndex ?? null } : null;
            },
          });
          let b: TerminalSessionBroker;
          try {
            b = await getRegistry(tmux as unknown as BrokerTmux).attach(sessionName, sub);
          } catch {
            // The WebSocket adapter does not await onOpen. Contain attach failures
            // here; the registry disposes the failed broker before rejecting.
            closed = true;
            earlyFrames.length = 0;
            earlyFrameBytes = 0;
            subscriber = null;
            sub.close(1011, "terminal attach failed");
            return;
          }
          // If the socket closed while attach was in flight, detach now so the
          // broker does not retain a dead subscriber (detach is idempotent).
          attached = b;
          if (closed) { b.detach(sub); return; }
          // The seed screen answered this socket opening; it isn't the agent writing.
          outClock.opened();
          // Drain any frames that arrived while attach was in flight, in order. The broker stays unset until the queue is
          // empty, so a frame that arrives during the drain is queued behind the earlier ones instead of passing them.
          // On native Windows a text that failed after a frame arrived, from any viewer, cancels it.
          while (earlyFrames.length > 0 && !closed) {
            const next = earlyFrames.shift()!;
            earlyFrameBytes -= Buffer.byteLength(next.data, "utf8");
            await handleFrame(b, next.data, next.generation);
          }
          broker = b;
          // What's in front of the pane, said when it changes (and once now), so the tab can say an agent quit before anyone types. Read in
          // either mode: Full terminal changes what input may do, not what's in front (CodeRabbit on #5770: Full reported an agent in front of a
          // shell, and Studio cleared its quit state). Read every few seconds while this socket is open.
          if (sendTalk && talk) {
            let said = "";
            const look = async () => {
              frontTimer = null;
              if (closed || !talk || !sendTalk) return;
              const f = await talk.front();
              if (closed) return;
              // Not read yet isn't a state to say: only the input it holds back says so.
              if (!(f.shell && f.why === "unread")) {
                const now = f.shell ? `shell:${f.why}` : "agent";
                // In Full terminal the line says what's there, not Talk's way out of it (typing already goes through).
                const full = modeNow() === "full";
                if (now !== said) { said = now; sendTalk(f.shell ? { type: "talk-front", shell: true, why: f.why, line: full && f.why !== "unread" ? TALK_WORDS[f.why === "quit" ? "quitFull" : "plainFull"] : talkLine(f, machineLabel) } : { type: "talk-front", shell: false }); }
              }
              frontTimer = setTimeout(look, TALK_FRONT_MS);
            };
            void look();
          }
        },

        async onMessage(evt: { data: unknown }, ws: { close(code: number, reason: string): void }) {
          if (closed) return;
          const data = typeof evt.data === "string" ? evt.data : "";
          if (!data) return;
          if (!broker) {
            const bytes = Buffer.byteLength(data, "utf8");
            if (
              earlyFrames.length >= MAX_EARLY_TERMINAL_FRAMES
              || earlyFrameBytes + bytes > MAX_EARLY_TERMINAL_FRAME_BYTES
            ) {
              closed = true;
              try { ws.close(1009, "terminal input before ready exceeded buffer limit"); } catch { /* already closed */ }
              return;
            }
            earlyFrames.push({ data, generation: registry?.get(sessionName)?.inputGeneration ?? 0 });
            earlyFrameBytes += bytes;
            return;
          }
          // The broker's failure count when this frame arrived, taken before the route's input queue and Talk's check: a text that
          // fails while this frame waits cancels it (native Windows), as for a frame that waited for attach.
          await handleFrame(broker, data, broker.inputGeneration);
        },

        async onClose() {
          closed = true;
          if (frontTimer) { clearTimeout(frontTimer); frontTimer = null; }
          if (attached && subscriber) {
            attached.detach(subscriber);
          }
        },
      };
    }),
  );

  return async () => {
    shuttingDown = true;
    await registry?.dispose();
  };
}
