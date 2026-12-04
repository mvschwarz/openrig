import type { Hono } from "hono";
import type { TmuxAdapter } from "../adapters/tmux.js";
import { constantTimeEqual } from "../middleware/auth-bearer-token.js";
import { resolvesToLocalHost } from "../domain/hosts/fanout-contract.js";
import { REMOTE_TERMINAL_CLOSE, remoteTerminalReach, type RemoteTerminalDeps } from "../domain/hosts/remote-terminal.js";
import {
  TerminalBrokerRegistry,
  type BrokerTmux,
  type TerminalSessionBroker,
  type TerminalSubscriber,
} from "../terminal/TerminalSessionBroker.js";

const MAX_EARLY_TERMINAL_FRAMES = 32;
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
 *  Frames sent before that socket opens wait, bounded as a local terminal's do. */
function remoteTerminalRelay(hostId: string, session: string, wantsGeometry: boolean, deps: RemoteTerminalDeps) {
  let upstream: ClientSocket | null = null;
  let closed = false;
  const waiting: string[] = [];
  let waitingBytes = 0;
  return {
    async onOpen(_evt: unknown, ws: RelaySocket) {
      const reach = await remoteTerminalReach(hostId, session, deps);
      if (closed) return;
      if (!reach.ok) {
        console.warn(`[terminal] ${session} on ${hostId}: ${reach.why} (${reach.detail})`);
        closed = true;
        try { ws.close(REMOTE_TERMINAL_CLOSE[reach.why], reach.why); } catch { /* already closed */ }
        return;
      }
      const socket = openClientSocket(wantsGeometry ? `${reach.socketUrl}?geometry=1` : reach.socketUrl,
        reach.token ? { Authorization: `Bearer ${reach.token}` } : {});
      socket.binaryType = "arraybuffer";
      upstream = socket;
      socket.onopen = () => {
        while (waiting.length > 0 && socket.readyState === socket.OPEN) socket.send(waiting.shift()!);
        waitingBytes = 0;
      };
      socket.onmessage = (event) => {
        try { ws.send(typeof event.data === "string" ? event.data : new Uint8Array(event.data as ArrayBuffer)); } catch { /* closed socket */ }
      };
      socket.onclose = (event) => {
        if (closed) return;
        closed = true;
        const [code, reason] = relayedClose(event.code, event.reason);
        try { ws.close(code, reason); } catch { /* already closed */ }
      };
    },

    onMessage(evt: { data: unknown }, ws: RelaySocket) {
      if (closed) return;
      const data = typeof evt.data === "string" ? evt.data : "";
      if (!data) return;
      if (upstream && upstream.readyState === upstream.OPEN) { upstream.send(data); return; }
      const bytes = Buffer.byteLength(data, "utf8");
      if (waiting.length >= MAX_EARLY_TERMINAL_FRAMES || waitingBytes + bytes > MAX_EARLY_TERMINAL_FRAME_BYTES) {
        closed = true;
        try { ws.close(1009, "terminal input before ready exceeded buffer limit"); } catch { /* already closed */ }
        upstream?.close();
        return;
      }
      waiting.push(data);
      waitingBytes += bytes;
    },

    onClose() {
      closed = true;
      try { upstream?.close(); } catch { /* already closing */ }
    },
  };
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

export function registerTerminalWs(
  app: Hono,
  upgradeWebSocket: Parameters<typeof import("@hono/node-ws").createNodeWebSocket>[0] extends { app: infer _A } ? never : never,
  opts: { bearerToken: string | null; fixedGeometry?: () => boolean },
): void;
export function registerTerminalWs(
  app: Hono,
  upgradeWebSocket: (createHandler: (c: unknown) => unknown) => unknown,
  opts: { bearerToken: string | null; livenessIntervalMs?: number; fixedGeometry?: () => boolean },
): void {
  const terminalAuth = terminalAuthMiddleware(opts);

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
      // `?host=<id>`: that seat is on a registered machine, so its own daemon serves this terminal through the relay.
      const hostParam = typeof c.req.query("host") === "string" ? c.req.query("host").trim() : "";
      if (hostParam && !resolvesToLocalHost(hostParam)) {
        return remoteTerminalRelay(hostParam, sessionName, wantsGeometry, {
          loadRegistry: c.get("hostRegistryLoader") as RemoteTerminalDeps["loadRegistry"],
          fetchImpl: c.get("remoteFetchImpl") as typeof fetch | undefined,
        });
      }
      let broker: TerminalSessionBroker | null = null;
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
      const earlyFrames: string[] = [];
      let earlyFrameBytes = 0;

      const handleFrame = async (data: string): Promise<void> => {
        if (!broker) return;
        let msg: Record<string, unknown>;
        try { msg = JSON.parse(data) as Record<string, unknown>; }
        catch { return; } // Malformed frames are not input attempts.
        try {
          if (msg.type === "keys" && Array.isArray(msg.keys)) {
            await broker.input({ type: "keys", keys: msg.keys as string[] });
          } else if (msg.type === "text" && typeof msg.text === "string") {
            await broker.input({ type: "text", text: msg.text });
          } else if (msg.type === "scroll" && typeof msg.offset === "number") {
            // OPR.0.4.0.39: per-subscriber scroll-back (tmux capture-pane window).
            // offset = lines above the live bottom; 0 = live. Per-connection so each
            // viewer scrolls independently (read-only on the shared pane).
            if (subscriber) await broker.scroll(subscriber, msg.offset);
          }
          // FR-7: there is intentionally NO resize branch. The broker owns the
          // fixed canonical geometry; a client-driven resize is ignored so
          // multiple viewers cannot shrink the shared pane.
        } catch (error) {
          const reason = (error as { code?: unknown })?.code;
          const code = typeof reason === "string" && /^[a-z0-9_]+$/.test(reason) ? reason : "terminal_input_failed";
          // Terminal frames are text, written directly by every viewer. Report to this sender only, without echoing input.
          try { subscriber?.send(`\r\n[OpenRig: terminal input was not sent (${code}).]\r\n`); } catch { /* disconnected */ }
        }
      };

      return {
        async onOpen(_evt: unknown, ws: { send(data: string | Uint8Array): void; close(code: number, reason: string): void }) {
          const tmux = c.get("tmuxAdapter") as TmuxAdapter | undefined;
          if (!tmux) { ws.close(1011, "tmux adapter unavailable"); return; }
          // Adapt the WebSocket to a broker subscriber. The broker owns the pipe,
          // the seed, the fanout, honest session-death close, and cleanup.
          const sub: TerminalSubscriber = {
            send: (data: string) => { try { ws.send(data); } catch { /* closed socket */ } },
            close: (code: number, reason: string) => { try { ws.close(code, reason); } catch { /* already closed */ } },
          };
          if (wantsGeometry) {
            sub.geometry = (cols: number, rows: number) => {
              try { ws.send(new TextEncoder().encode(JSON.stringify({ type: "geometry", cols, rows }))); } catch { /* closed socket */ }
            };
          }
          subscriber = sub;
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
          broker = b;
          // If the socket closed while attach was in flight, detach now so the
          // broker does not retain a dead subscriber (detach is idempotent).
          if (closed) { b.detach(sub); return; }
          // Drain any frames that arrived while attach was in flight, in order.
          while (earlyFrames.length > 0 && !closed) {
            const next = earlyFrames.shift()!;
            earlyFrameBytes -= Buffer.byteLength(next, "utf8");
            await handleFrame(next);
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
            earlyFrames.push(data);
            earlyFrameBytes += bytes;
            return;
          }
          await handleFrame(data);
        },

        async onClose() {
          closed = true;
          if (broker && subscriber) {
            broker.detach(subscriber);
          }
        },
      };
    }),
  );
}
