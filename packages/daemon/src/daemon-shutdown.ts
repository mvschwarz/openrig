import { writeFileSync, renameSync } from "node:fs";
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
}

interface ServerShutdownHandle {
  close(callback: (error?: Error) => void): unknown;
  closeIdleConnections?: () => void;
}

interface StreamResponse {
  getHeader(name: string): number | string | string[] | undefined;
  writeHead(statusCode: number, ...args: unknown[]): unknown;
  end(): unknown;
  once(event: "close" | "finish", listener: () => void): unknown;
}

const activeResponses = new WeakMap<object, {
  responses: Set<{ response: StreamResponse; contentType?: string }>;
  endLateStream?: (response: StreamResponse) => void;
}>();

/** Register before requests arrive so shutdown can end SSE without cutting ordinary requests. */
export function trackHttpServerResponses(server: {
  prependListener(event: "request", listener: (request: unknown, response: StreamResponse) => void): unknown;
}, observeRequest?: (request: unknown, response: unknown) => void): void {
  if (activeResponses.has(server)) return;
  const responses = new Set<{ response: StreamResponse; contentType?: string }>();
  const state: NonNullable<ReturnType<typeof activeResponses.get>> = { responses };
  activeResponses.set(server, state);
  server.prependListener("request", (_request, response) => {
    try { observeRequest?.(_request, response); } catch { /* Observation cannot change HTTP/shutdown. */ }
    const tracked: { response: StreamResponse; contentType?: string } = { response };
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
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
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

interface WebSocketServerShutdownHandle {
  clients: Iterable<{ close(code?: number, reason?: string): void; terminate(): void }>;
  close(callback: (error?: Error) => void): unknown;
}

/** Stop accepting WebSocket upgrades and give every connected client a normal going-away close (1001); terminate the
 *  clients still open after the grace period. Settles once every client is gone. An upgraded socket isn't one of the
 *  HTTP server's idle connections, so without this an open terminal holds the connections phase until the budget ends. */
export function closeWebSocketServer(server: WebSocketServerShutdownHandle, graceMs = DAEMON_HTTP_CONNECTION_GRACE_MS): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const terminateTimer = setTimeout(() => {
      for (const client of server.clients) {
        try { client.terminate(); } catch { /* already gone */ }
      }
    }, graceMs);
    try {
      server.close((error) => {
        clearTimeout(terminateTimer);
        if (error) reject(error);
        else resolve();
      });
      for (const client of server.clients) {
        try { client.close(1001, "daemon shutting down"); } catch { /* already closing */ }
      }
    } catch (error) {
      clearTimeout(terminateTimer);
      reject(error as Error);
    }
  });
}

/** One budget for the existing sequential cleanup, including its first await.
 * ponytail: this bounds asynchronous shutdown only; a synchronous event-loop
 * wedge still needs identity-checked operator recovery, not another supervisor. */
export function createDaemonShutdown(options: {
  phases: Array<[string, () => unknown]>;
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
    void (async () => {
      for (const [name, run] of options.phases) {
        if (finished) return;
        phase = name;
        try { await run(); } catch (error) { if (!finished) fail(error); }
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
