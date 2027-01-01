import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { decodeImage, uploadsDir, writeImage, IMAGE_MAX_BYTES } from "../terminal/image-paste.js";
import { OPENRIG_HOME } from "../openrig-compat.js";
import type { TmuxAdapter } from "../adapters/tmux.js";
import { constantTimeEqual } from "../middleware/auth-bearer-token.js";
import { resolvesToLocalHost } from "../domain/hosts/fanout-contract.js";
import { REMOTE_TERMINAL_CLOSE, REMOTE_TERMINAL_OPEN_TIMEOUT_MS, remoteTerminalReach, type RemoteTerminalDeps } from "../domain/hosts/remote-terminal.js";
import { loadHostRegistry } from "../domain/hosts/hosts-registry-reader.js";
import { seatNamesFor, TYPING_OFF_LINE, typingOffFor } from "../domain/hosts/typing-off.js";
import {
  TerminalBrokerRegistry,
  refusedBeforeTyping,
  type BrokerTmux,
  type TerminalSessionBroker,
  type TerminalSubscriber,
  type TerminalInputMessage,
} from "../terminal/TerminalSessionBroker.js";
import { OutputClock, TalkGate, talkLine, type TerminalMode } from "../terminal/talk-gate.js";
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
    if (type === "scroll" || type === "find") return true;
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
  opts: { bearerToken: string | null; fixedGeometry?: () => boolean; sizing?: () => "lease" | "latest"; remoteOpenTimeoutMs?: number },
): () => Promise<void>;
export function registerTerminalWs(
  app: Hono,
  upgradeWebSocket: (createHandler: (c: unknown) => unknown) => unknown,
  opts: { bearerToken: string | null; livenessIntervalMs?: number; fixedGeometry?: () => boolean; sizing?: () => "lease" | "latest"; remoteOpenTimeoutMs?: number; terminalMode?: () => TerminalMode },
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
      registry = new TerminalBrokerRegistry(tmux, { livenessMs: opts.livenessIntervalMs, fixedGeometry: opts.fixedGeometry, ...(opts.sizing ? { sizing: opts.sizing } : {}) });
    }
    return registry;
  };

  // Image paste (terminal/image-paste.ts): the image is written under the daemon's state folder and its path typed at the agent's prompt,
  // through the same typing guard; delivered only once the path reached the prompt. Images only, 10 MB, a local seat only.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (app as any).post(
    "/api/terminal/:sessionName/image",
    terminalAuth,
    bodyLimit({ maxSize: Math.ceil(IMAGE_MAX_BYTES / 3) * 4 + 64 * 1024, onError: (c: any) => c.json({ error: "image_too_large" }, 413) }),
    async (c: any) => {
      const sessionName = c.req.param("sessionName")!;
      const tmux = c.get("tmuxAdapter") as TmuxAdapter | undefined;
      if (!tmux) return c.json({ error: "tmux_unavailable" }, 503);
      const body = await c.req.json().catch(() => null) as { data?: unknown } | null;
      const img = decodeImage(body?.data);
      if ("error" in img) return c.json({ error: img.error }, img.error === "image_too_large" ? 413 : 400);
      if (!(await tmux.hasSession(sessionName))) return c.json({ error: "session_not_found" }, 404);
      let file: string;
      try { file = writeImage(uploadsDir(OPENRIG_HOME, sessionName), img.bytes, img.ext); }
      catch { return c.json({ error: "image_write_failed" }, 500); }
      // The path at the prompt, with a space after it so the person's next words don't run into it; no Enter.
      const type = async () => {
        // Spaces escaped as a terminal's own drag-and-drop does, so a state folder with a space still reads as one path.
        const r = await tmux.sendText(sessionName, `${file.replace(/([\\ ])/g, "\\$1")} `);
        if (!r.ok) throw Object.assign(new Error(r.message ?? "not typed"), { code: r.code });
      };
      try {
        await getRegistry(tmux as unknown as BrokerTmux).externalInput(sessionName, async () => {
          if (typeof (tmux as any).humanInput === "function") await (tmux as any).humanInput(sessionName, type); else await type();
        });
      } catch (error) {
        const code = (error as { code?: unknown })?.code;
        return c.json({ error: "image_not_delivered", reason: typeof code === "string" ? code : "terminal_input_failed", path: file }, 409);
      }
      return c.json({ ok: true, delivered: true, path: file, type: img.type, bytes: img.bytes.length });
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
      // When the pane last wrote to this viewer on its own: Talk's sign that the agent is writing (a Codex answer streaming draws no
      // "working" row). The echo of this viewer's own frames isn't counted, or a Ctrl-C after typing would pass as if Codex were writing.
      const outClock = new OutputClock();
      let sendTalk: ((frame: Record<string, unknown>) => void) | null = null;
      let sendInput: ((frame: Record<string, unknown>) => void) | null = null;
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
        if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
        // A composer submit: its outcome goes back to the composer that sent it, under the id it chose (never the words themselves).
        const submit = msg.type === "text" && msg.submit === true;
        const oneShot = msg.type === "keys" && typeof msg.id === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(msg.id);
        const sendId = (submit || oneShot) && typeof msg.id === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(msg.id) ? msg.id : undefined;
        try {
          // Talk: refused input gets one line to this viewer and never reaches the pane. A composer submit is judged with the Enter it
          // ends with (the broker presses it after the words), so what it would submit is checked, and Talk's line stays in step.
          const input: TerminalInputMessage | null = msg.type === "keys" && Array.isArray(msg.keys) ? { type: "keys", keys: (msg.keys as unknown[]).map(String) }
            : msg.type === "text" && typeof msg.text === "string" ? { type: "text", text: submit ? `${msg.text}\r` : msg.text } : null;
          if (input && talk && modeNow() === "talk") {
            const d = await talk.admit(input);
            outClock.input();
            if (!d.ok) {
              // The composer hears it too, so its words come back to its box (nothing of them reached the pane).
              if (submit && subscriber?.refused) subscriber.refused(`talk_${d.why}`, { staged: false, ...(sendId ? { id: sendId } : {}) });
              if (oneShot) sendInput?.({ type: "input", sent: false, why: `talk_${d.why}`, id: sendId, uncertain: false });
              if (sendTalk) sendTalk({ type: "talk", why: d.why, line: talkLine(d, machineLabel), ...(d.quiet ? { quiet: true } : {}) });
              else if (!d.quiet) { try { subscriber?.send(`\r\n${talkLine(d, machineLabel)}\r\n`); } catch { /* disconnected */ } }
              return;
            }
          } else if (input && talk) {
            // Full terminal: the input goes to the pane without Talk, so Talk's own record of this viewer's line is stale from here; it reads
            // the screen when Talk resumes (CodeRabbit on #5770).
            talk.bypassed();
          }
          if (msg.type === "keys" && Array.isArray(msg.keys)) {
            await target.input({ type: "keys", keys: msg.keys as string[] }, subscriber ?? undefined, generation);
            if (oneShot) sendInput?.(target.isTorndown
              ? { type: "input", sent: false, why: "terminal_closed", id: sendId, uncertain: true }
              : { type: "input", sent: true, id: sendId });
          } else if (msg.type === "text" && typeof msg.text === "string") {
            // submit: the composer's words then Enter, as one guarded write (Enter only once the words landed).
            const pictures = submit && Number.isInteger(msg.pictures) && (msg.pictures as number) >= 0 && (msg.pictures as number) <= 50 ? msg.pictures as number : undefined;
            await target.input({ type: "text", text: msg.text, ...(submit ? { submit: true } : {}), ...(pictures !== undefined ? { pictures } : {}) }, subscriber ?? undefined, generation);
          } else if (msg.type === "fit" && subscriber && typeof msg.cols === "number" && typeof msg.rows === "number") {
            // FR-7's one exception, "Fit to my phone": an explicit request by this viewer (the person chose it), held on a lease.
            // A refusal goes back to the asker as a fit frame with why, so the page can say it in words.
            try { await target.fitTo(subscriber, msg.cols, msg.rows, typeof msg.label === "string" ? msg.label : ""); }
            catch (error) {
              const why = (error as { code?: unknown })?.code;
              if ((why === "fit_unavailable" || why === "fit_bad_size") && subscriber.fit) { subscriber.fit(target.fitHolder(), false, why); return; }
              throw error;
            }
          } else if (msg.type === "fit-renew" && subscriber) {
            target.renewFit(subscriber);
          } else if (msg.type === "fit-release" && subscriber) {
            // This viewer letting its own fit go (leaving Type, closing): never someone else's.
            await target.releaseFit(subscriber, "released");
          } else if (msg.type === "fit-give-back" && subscriber) {
            // Any viewer choosing "Give the size back": a person's explicit act, so it gives back whoever holds it.
            await target.releaseFit(subscriber, "given-back");
          } else if (msg.type === "scroll" && typeof msg.offset === "number") {
            // OPR.0.4.0.39: per-subscriber scroll-back (tmux capture-pane window).
            // offset = lines above the live bottom; 0 = live. Per-connection so each
            // viewer scrolls independently (read-only on the shared pane).
            if (subscriber) await target.scroll(subscriber, msg.offset);
          } else if (msg.type === "find" && typeof msg.text === "string") {
            // Find in the pane's history: read-only, this viewer's view only (the broker scrolls it to the match and says what it found).
            if (subscriber) await target.find(subscriber, msg.text, typeof msg.index === "number" ? msg.index : 0);
          }
          // FR-7: there is intentionally NO resize branch. The broker owns the
          // fixed canonical geometry; a client-driven resize is ignored so
          // multiple viewers cannot shrink the shared pane. Its one exception is
          // "Fit to my phone" above: chosen by a person, one holder, leased, shown
          // to every other viewer, and given back (TerminalSessionBroker fitTo).
        } catch (error) {
          const failure = error as { code?: unknown; cancelQueued?: boolean; inputIssued?: boolean } | undefined;
          const reason = failure?.code;
          const code = typeof reason === "string" && /^[a-z0-9_]+$/.test(reason) ? reason : "terminal_input_failed";
          if (oneShot) {
            sendInput?.({ type: "input", sent: false, why: code, id: sendId, uncertain: failure?.inputIssued === true || !refusedBeforeTyping(error) });
            return;
          }
          // A composer submit that didn't go hears why on the control channel, whatever stopped it, and whether its words are already at
          // the prompt (staged: an Enter that wasn't pressed after them), so the page puts back only words that never left it.
          if (submit && subscriber?.refused) {
            // Which hold fired, once per held submit (the words themselves are never logged).
            console.warn(`[terminal] ${target.sessionName}: a composer send was held back (${code}).`);
            subscriber.refused(code, { staged: failure?.inputIssued === true, ...(sendId ? { id: sendId } : {}) });
            return;
          }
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
          if (!tmux) { ws.close(1011, "tmux adapter unavailable"); return; }
          sendInput = (frame) => { try { ws.send(new TextEncoder().encode(JSON.stringify(frame))); } catch { /* closed socket */ } };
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
            // Who holds "Fit to my phone", in the same binary JSON frames as the geometry (never mixed into terminal text).
            sub.fit = (holder: string | null, you: boolean, why?: string) => {
              try { ws.send(new TextEncoder().encode(JSON.stringify({ type: "fit", holder, you, ...(why ? { why } : {}) }))); } catch { /* closed socket */ }
            };
            // Input this viewer sent that wasn't written (choice_waiting), on the same channel.
            sub.refused = (why: string, o?: { staged?: boolean; id?: string }) => {
              try { ws.send(new TextEncoder().encode(JSON.stringify({ type: "input", sent: false, why, staged: o?.staged === true, ...(o?.id ? { id: o.id } : {}) }))); } catch { /* closed socket */ }
            };
            // Where this viewer's scroll-back landed (lines above the live bottom, and whether that's the top of the history).
            sub.scrolled = (offset: number, top: boolean) => {
              try { ws.send(new TextEncoder().encode(JSON.stringify({ type: "scroll", offset, top }))); } catch { /* closed socket */ }
            };
            // What this viewer's Find found, on the same channel.
            sub.found = (result) => {
              try { ws.send(new TextEncoder().encode(JSON.stringify({ type: "found", ...result }))); } catch { /* closed socket */ }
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
                if (now !== said) { said = now; sendTalk(f.shell ? { type: "talk-front", shell: true, why: f.why, line: talkLine(f, machineLabel) } : { type: "talk-front", shell: false }); }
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
