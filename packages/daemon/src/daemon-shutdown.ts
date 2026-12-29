import { writeFileSync, renameSync } from "node:fs";
import { performance } from "node:perf_hooks";
export { requestWindowsDaemonStop, startWindowsDaemonControl } from "./windows-daemon-control.js";

export const DAEMON_SHUTDOWN_TIMEOUT_MS = 10_000;
export const DAEMON_STOP_WAIT_MS = DAEMON_SHUTDOWN_TIMEOUT_MS + 2_000;
// Shared lifecycle budgets: an async command caller must outlive the owned-child
// readiness wait, one probe, shutdown cleanup, and a small process/I/O margin.
// The readiness wait is the default of daemon.start_readiness_wait_seconds; the setting takes 1 to the max.
export const DAEMON_START_READINESS_WAIT_MS = 180_000;
export const DAEMON_START_PROBE_TIMEOUT_MS = 2_000;
const DAEMON_START_CALLER_MARGIN_MS = DAEMON_START_PROBE_TIMEOUT_MS + DAEMON_STOP_WAIT_MS + 5_000;
/** The budget of an async caller of a start whose readiness wait is `readinessWaitMs`. */
export function daemonStartCommandTimeoutMs(readinessWaitMs: number = DAEMON_START_READINESS_WAIT_MS): number {
  return readinessWaitMs + DAEMON_START_CALLER_MARGIN_MS;
}
/** The longest wait whose caller budget a Node timer can hold: setTimeout and execFile's `timeout` take at most
 *  2^31 - 1 ms (about 24.8 days); past it, Node fires the timer after 1 ms. 2147464 seconds. */
export const DAEMON_START_READINESS_WAIT_MAX_SECONDS = Math.floor((2 ** 31 - 1 - DAEMON_START_CALLER_MARGIN_MS) / 1000);
export const DAEMON_START_COMMAND_TIMEOUT_MS = daemonStartCommandTimeoutMs();
export const DAEMON_HTTP_CONNECTION_GRACE_MS = 250;
let markDaemonStopping: () => void = () => {};
/** Settles when the daemon starts shutting down. A request that waits for a change (a permission read's long-poll)
 *  answers then with what it has, so its connection doesn't hold the shutdown's connections phase. */
export const daemonStopping: Promise<void> = new Promise((resolve) => { markDaemonStopping = resolve; });
// A daemon whose listener failed to bind exits with this code (sysexits EX_UNAVAILABLE) after one
// `OPENRIG_LISTEN_FAILED <errno> <host:port> <guidance>` line, so a supervisor can tell a failed bind, which needs a
// look before another start, from a crash. It skips the shutdown: no shutdown receipt and no recorded stop.
export const DAEMON_LISTEN_FAILED_EXIT_CODE = 69;
/** The supervisor that runs the daemon entry, set in that supervisor's own job definition. `launchd`, the only value read:
 *  a launchd agent's KeepAlive can't leave one exit status unrestarted (systemd has RestartPreventExitStatus=69 for it), so
 *  under launchd a failed bind ends with 0, which KeepAlive's SuccessfulExit false doesn't restart. */
export const DAEMON_SUPERVISOR_ENV = "OPENRIG_DAEMON_SUPERVISOR";
/** Set by `rig daemon start` in its child's environment: that launcher publishes daemon.json once it has verified the
 *  child ready. A daemon run as the entry without it (a supervisor's foreground daemon) publishes its own (#4101). */
export const DAEMON_STATE_BY_LAUNCHER_ENV = "OPENRIG_DAEMON_STATE_BY_LAUNCHER";
/** The guidance for a held daemon port, shared by `rig daemon start` and the daemon's own listen-failure line. */
export function occupiedPortGuidance(port: number): string {
  return `Address already in use (EADDRINUSE) on port ${port}. Inspect the listener before stopping it, or run 'rig daemon start --port <unused-port>'.`;
}
export const DAEMON_SHUTDOWN_RECEIPT = "daemon-shutdown.json";
export interface DaemonShutdownReceipt {
  schema: "openrig.daemon-shutdown/v1";
  pid: number;
  startedAt: string;
  completedAt: string;
  outcome: "clean" | "failed" | "timed-out";
  phase: string;
  failures: Array<{ phase: string; error: string }>;
  requestId?: string;
  /** Diagnostic additions (compatible with v1 readers). Each phase that began: its start and elapsed time in ms from the
   *  callback's start; elapsedMs is null and result "pending" for the phase the budget ended in. */
  phases?: ShutdownPhaseTiming[];
  /** Only on a timed-out shutdown: the connection-close operations still unsettled when the budget ended, each HTTP
   *  listener and the managed WebSocket close separately. Empty when none was in flight. A pending operation says what
   *  was still open, not why. */
  pendingCloses?: ShutdownPendingClose[];
}

export interface ShutdownPhaseTiming { name: string; startMs: number; elapsedMs: number | null; result: "ok" | "failed" | "pending" }

/** The most requests one pending HTTP close lists; the counts cover all of them. */
export const SHUTDOWN_PENDING_REQUESTS_LISTED = 20;
const SHUTDOWN_PATH_CHARS = 200;

export type ShutdownPendingClose =
  | { kind: "http"; listener: string | null; closeAgeMs: number; activeRequests: number; admittedAfterCloseBegan: number;
      openSockets: number | null; requests: Array<{ method: string; path: string; ageMs: number; afterCloseBegan: boolean; eventStream: boolean }> }
  | { kind: "websocket"; closeAgeMs: number; serverClosed: boolean; terminateSent: boolean; openClients: number | null }
  | { kind: "unknown"; error: string };

// Close operations in flight, described only if the whole-shutdown budget ends while they are. Each removes itself when it settles.
const pendingCloses = new Set<() => ShutdownPendingClose>();
function describePendingCloses(): ShutdownPendingClose[] {
  return [...pendingCloses].map((describe) => {
    try { return describe(); } catch (error) { return { kind: "unknown" as const, error: String(error).slice(0, SHUTDOWN_PATH_CHARS) }; }
  });
}
/** Method and bare path only: no scheme, authority (user info, host), query string, fragment, headers or body. */
function requestLine(request: unknown): { method: string; path: string } {
  const { method, url } = (request ?? {}) as { method?: unknown; url?: unknown };
  return { method: String(method ?? "").slice(0, 16), path: barePath(String(url ?? "")) };
}
export function barePath(target: string): string {
  // An absolute-form target (http://user:pass@host/p) keeps only its path; any other form that isn't a path ("*",
  // host:port) is reported as that kind, never as text.
  const absolute = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i.exec(target);
  const rest = absolute ? target.slice(absolute[0].length) || "/" : target;
  if (!rest.startsWith("/")) return rest === "*" ? "*" : "(non-path target)";
  return rest.split(/[?#]/, 1)[0]!.slice(0, SHUTDOWN_PATH_CHARS);
}
const elapsed = (sinceMs: number) => Math.round(performance.now() - sinceMs);

interface ServerShutdownHandle {
  close(callback: (error?: Error) => void): unknown;
  closeIdleConnections?: () => void;
  address?: () => unknown;
}

interface StreamResponse {
  getHeader(name: string): number | string | string[] | undefined;
  writeHead(statusCode: number, ...args: unknown[]): unknown;
  end(): unknown;
  once(event: "close" | "finish", listener: () => void): unknown;
}

interface TrackedResponse {
  response: StreamResponse; contentType?: string;
  method: string; path: string; admittedMs: number; afterCloseBegan: boolean;
}
const activeResponses = new WeakMap<object, {
  responses: Set<TrackedResponse>;
  endLateStream?: (response: StreamResponse) => void;
  /** Diagnostics only. */
  closeBeganMs?: number;
  admittedAfterCloseBegan: number;
  openSockets?: number;
}>();

/** Register before requests arrive so shutdown can end SSE without cutting ordinary requests. */
export function trackHttpServerResponses(server: {
  // Method syntax: a server typed for the "request" event alone still fits; "connection" is registered best-effort.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  prependListener(event: "request" | "connection", listener: (...args: any[]) => void): unknown;
}, observeRequest?: (request: unknown, response: unknown) => void): void {
  if (activeResponses.has(server)) return;
  const responses = new Set<TrackedResponse>();
  const state: NonNullable<ReturnType<typeof activeResponses.get>> = { responses, admittedAfterCloseBegan: 0 };
  activeResponses.set(server, state);
  // Diagnostics only: the sockets this listener holds, upgraded ones included, for a timed-out shutdown's receipt.
  try {
    server.prependListener("connection", (socket: { once(event: "close", listener: () => void): unknown }) => {
      state.openSockets = (state.openSockets ?? 0) + 1;
      socket.once("close", () => { state.openSockets = (state.openSockets ?? 1) - 1; });
    });
  } catch { /* The count stays unknown. */ }
  server.prependListener("request", (_request: unknown, response: StreamResponse) => {
    try { observeRequest?.(_request, response); } catch { /* Observation cannot change HTTP/shutdown. */ }
    const afterCloseBegan = state.closeBeganMs !== undefined;
    if (afterCloseBegan) state.admittedAfterCloseBegan++;
    const tracked: TrackedResponse = { response, ...requestLine(_request), admittedMs: performance.now(), afterCloseBegan };
    responses.add(tracked);
    const writeHead = response.writeHead;
    response.writeHead = function (statusCode, ...args) {
      // writeHead's direct headers are not cached by getHeader (including Hono's adapter).
      const headers = typeof args[0] === "string" ? args[1] : args[0];
      const entries: [string, unknown][] = Array.isArray(headers)
        ? headers.flatMap((name, index) => index % 2 === 0 ? [[String(name), headers[index + 1]] as [string, unknown]] : [])
        : headers && typeof headers === "object" ? Object.entries(headers) : [];
      const directType = entries.find(([name]) => name.toLowerCase() === "content-type")?.[1];
      tracked.contentType = String(directType ?? response.getHeader("content-type") ?? "");
      const result = Reflect.apply(writeHead, this, [statusCode, ...args]);
      if (state.endLateStream && tracked.contentType.split(";")[0]!.trim().toLowerCase() === "text/event-stream") {
        // Let the handler finish its current synchronous writes before ending it.
        setImmediate(() => state.endLateStream?.(response));
      }
      return result;
    };
    response.once("close", () => responses.delete(tracked));
  });
}

/** Stop accepting requests and end SSE after the grace period. Ordinary requests
 * keep the existing whole-shutdown budget and cannot produce a premature clean stop. */
export function closeHttpServer(server: ServerShutdownHandle, graceMs = DAEMON_HTTP_CONNECTION_GRACE_MS): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const forceCloseTimer = setTimeout(() => {
      try {
        const state = activeResponses.get(server);
        if (state) state.endLateStream = (response) => {
          try { response.end(); } catch (error) { finish(error as Error); }
        };
        for (const { response, contentType: observedType } of state?.responses ?? []) {
          const contentType = String(observedType ?? response.getHeader("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
          if (contentType === "text/event-stream") response.end();
        }
        server.closeIdleConnections?.();
      } catch (error) { finish(error as Error); }
    }, graceMs);
    const closeBeganMs = performance.now();
    // Read before server.close(): a closed server's address() is null.
    const listener = listenerLabel(server);
    const tracking = activeResponses.get(server);
    if (tracking && tracking.closeBeganMs === undefined) tracking.closeBeganMs = closeBeganMs;
    const describe = (): ShutdownPendingClose => {
      const requests: Extract<ShutdownPendingClose, { kind: "http" }>["requests"] = [];
      for (const tracked of tracking?.responses ?? []) {
        if (requests.length >= SHUTDOWN_PENDING_REQUESTS_LISTED) break;
        requests.push({ method: tracked.method, path: tracked.path, ageMs: elapsed(tracked.admittedMs), afterCloseBegan: tracked.afterCloseBegan,
          eventStream: String(tracked.contentType ?? "").split(";")[0]!.trim().toLowerCase() === "text/event-stream" });
      }
      return { kind: "http", listener, closeAgeMs: elapsed(closeBeganMs), activeRequests: tracking?.responses.size ?? 0,
        admittedAfterCloseBegan: tracking?.admittedAfterCloseBegan ?? 0, openSockets: tracking?.openSockets ?? null, requests };
    };
    pendingCloses.add(describe);
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      pendingCloses.delete(describe);
      clearTimeout(forceCloseTimer);
      if (error) reject(error);
      else resolve();
    };
    try {
      for (const { response } of activeResponses.get(server)?.responses ?? []) {
        response.once("finish", () => setImmediate(() => server.closeIdleConnections?.()));
      }
      server.close(finish);
      server.closeIdleConnections?.();
    } catch (error) {
      finish(error as Error);
    }
  });
}

function listenerLabel(server: ServerShutdownHandle): string | null {
  try {
    const address = server.address?.();
    if (typeof address === "string") return address.slice(0, SHUTDOWN_PATH_CHARS);
    if (address && typeof address === "object") {
      const { address: host, port } = address as { address?: unknown; port?: unknown };
      return `${String(host)}:${String(port)}`;
    }
  } catch { /* unknown */ }
  return null;
}

interface WebSocketServerShutdownHandle {
  clients: Iterable<{ close(code?: number, reason?: string): void; terminate(): void }> & { size?: number };
  close(callback: (error?: Error) => void): unknown;
}

/** Stop accepting WebSocket upgrades and give every connected client a normal going-away close (1001); terminate the
 *  clients still open after the grace period. Settles once every client is gone. An upgraded socket isn't one of the
 *  HTTP server's idle connections, so without this an open terminal holds the connections phase until the budget ends. */
export function closeWebSocketServer(server: WebSocketServerShutdownHandle, graceMs = DAEMON_HTTP_CONNECTION_GRACE_MS): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const closeBeganMs = performance.now();
    let terminateSent = false;
    let serverClosed = false;
    const describe = (): ShutdownPendingClose => {
      // The client set's size, read without visiting a client; a collection without one counts as unknown.
      let openClients: number | null = null;
      try { if (typeof server.clients.size === "number") openClients = server.clients.size; } catch { /* unknown */ }
      return { kind: "websocket", closeAgeMs: elapsed(closeBeganMs), serverClosed, terminateSent, openClients };
    };
    pendingCloses.add(describe);
    const settle = () => { pendingCloses.delete(describe); };
    const terminateTimer = setTimeout(() => {
      terminateSent = true;
      for (const client of server.clients) {
        try { client.terminate(); } catch { /* already gone */ }
      }
    }, graceMs);
    try {
      server.close((error) => {
        serverClosed = true;
        settle();
        clearTimeout(terminateTimer);
        if (error) reject(error);
        else resolve();
      });
      for (const client of server.clients) {
        try { client.close(1001, "daemon shutting down"); } catch { /* already closing */ }
      }
    } catch (error) {
      settle();
      clearTimeout(terminateTimer);
      reject(error as Error);
    }
  });
}

/** What a phase can read about the shutdown it runs in. */
export interface ShutdownPhaseContext {
  /** The time left in the whole-shutdown budget now, in ms: 0 once it's spent. */
  remainingMs(): number;
}

/** One budget for the existing sequential cleanup, including its first await.
 * ponytail: this bounds asynchronous shutdown only; a synchronous event-loop
 * wedge still needs identity-checked operator recovery, not another supervisor. */
export function createDaemonShutdown(options: {
  phases: Array<[string, (shutdown: ShutdownPhaseContext) => unknown]>;
  markClean: () => void;
  receiptPath: string;
  timeoutMs?: number;
  exit?: (code: number) => void;
  log?: (message: string) => void;
}): (signal: string, requestId?: string) => void {
  let started = false;
  return (signal, requestId) => {
    if (started) return;
    started = true;
    markDaemonStopping();
    let finished = false;
    let phase = "starting";
    const startedAt = new Date().toISOString();
    const startedMs = performance.now();
    const phases: ShutdownPhaseTiming[] = [];
    const failures: DaemonShutdownReceipt["failures"] = [];
    const timeoutMs = options.timeoutMs ?? DAEMON_SHUTDOWN_TIMEOUT_MS;
    const log = options.log ?? console.error;
    const exit = options.exit ?? ((code) => process.exit(code));
    const fail = (error: unknown) => {
      failures.push({ phase, error: String(error) });
      log(`[shutdown] ${phase} failed: ${String(error)}`);
    };
    const finish = (outcome: DaemonShutdownReceipt["outcome"]) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      let code = outcome === "clean" ? 0 : 1;
      const receipt: DaemonShutdownReceipt = {
        schema: "openrig.daemon-shutdown/v1", pid: process.pid, startedAt,
        completedAt: new Date().toISOString(), outcome,
        phase: outcome === "clean" ? "complete" : phase, failures,
        ...(requestId ? { requestId } : {}),
        phases,
        ...(outcome === "timed-out" ? { pendingCloses: describePendingCloses() } : {}),
      };
      try {
        const temp = `${options.receiptPath}.${process.pid}.tmp`;
        writeFileSync(temp, JSON.stringify(receipt) + "\n");
        renameSync(temp, options.receiptPath);
      } catch (error) {
        log(`[shutdown] outcome receipt unavailable: ${String(error)}`);
        code = 1;
      }
      // The log keeps this run's timing after a later shutdown replaces the single receipt.
      log(`[shutdown] ${outcome}; phase=${receipt.phase}; budget=${timeoutMs}ms; exit=${code}; pid=${receipt.pid}; started=${startedAt}; completed=${receipt.completedAt}`);
      exit(code);
    };
    // Referenced deliberately: this must also enforce the bound with no servers.
    const timer = setTimeout(() => {
      fail(`whole-shutdown budget exhausted (${timeoutMs}ms); pending effects are unverified`);
      finish("timed-out");
    }, timeoutMs);
    // startedAt is when this callback ran, not when the kernel delivered the signal.
    log(`OpenRig daemon received ${signal}; shutting down (budget ${timeoutMs}ms); pid=${process.pid}; callback started ${startedAt}`);
    const context: ShutdownPhaseContext = { remainingMs: () => Math.max(0, timeoutMs - (performance.now() - startedMs)) };
    void (async () => {
      for (const [name, run] of options.phases) {
        if (finished) return;
        phase = name;
        const timing: ShutdownPhaseTiming = { name, startMs: elapsed(startedMs), elapsedMs: null, result: "pending" };
        phases.push(timing);
        const phaseStartMs = performance.now();
        try { await run(context); if (!finished) timing.result = "ok"; } catch (error) { if (!finished) { fail(error); timing.result = "failed"; } }
        if (!finished) timing.elapsedMs = elapsed(phaseStartMs);
      }
      if (finished) return;
      if (failures.length === 0) {
        phase = "lifecycle-stop";
        try { options.markClean(); } catch (error) { fail(error); }
      }
      if (failures.length) phase = failures[0]!.phase;
      finish(failures.length ? "failed" : "clean");
    })();
  };
}
