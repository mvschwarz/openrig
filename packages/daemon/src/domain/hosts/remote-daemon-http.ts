// OPR.0.4.4.15 — the SHARED daemon→daemon HTTP core (arch cell 1, RATIFIED).
//
// Extracted from topology/remote-up-leaf.ts so the P4 aggregation fan-out
// does not mint a second copy of security-adjacent transport code (bearer
// resolution + bounded-abort discipline + status classification). The
// up-leaf is now a thin consumer that FORMATS this module's structured
// result into its shipped error strings (its tests byte-preserved).
//
// DEADLINE IS A REQUIRED ARGUMENT (arch sharpening, no module default):
// the up-leaf passes its 120s long-running rig-up budget at ITS call-site;
// the attention aggregator passes its 5s read-class deadline at ITS
// call-site. A buried default would invite the next consumer to silently
// inherit the wrong class.
//
// The G-R2B1-1 discipline is structural here: ONE deadline armed through
// the WHOLE exchange — request AND body parse (2xx or error body). A host
// that sends headers and never finishes the body yields a structured
// timeout, never a hung caller. The body race is explicit against the
// signal (a hand-built/proxied Response is not necessarily wired to the
// controller — no trust in fetch internals).

import { readFileSync } from "node:fs";
import type { HttpHostEntry } from "./hosts-registry-reader.js";
import { readHostHeaders, redirectNotFollowed, redirectWithHeaders } from "./host-headers.js";

export interface RemoteJsonDeps {
  /** Injected for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  readFile?: (path: string) => string;
}

export interface RemoteJsonOptions extends RemoteJsonDeps {
  method: "GET" | "POST";
  body?: unknown;
  /** REQUIRED — the caller names its deadline class explicitly. */
  timeoutMs: number;
  /** P21: extra request headers (e.g. the re-stamped X-OpenRig-Session + X-OpenRig-Relay on a
   *  cross-host forward). Merged AFTER Content-Type/Authorization so a forwarder's identity re-stamp
   *  is what the remote reads — never the inbound body claim. */
  headers?: Record<string, string>;
  /** Stop reading an answer larger than this many bytes (a failure, never parsed). Absent: no bound (today's default). */
  maxBytes?: number;
  /** Absent: fetch's default (follow). "manual": a 3xx comes back as the http failure it is, never followed, and its
   *  body isn't read. */
  redirect?: "follow" | "manual" | "error";
  /** The bearer resolution to send, made by the caller with `resolveBearer` right before this call, so the caller
   *  knows exactly which token went out. Absent: resolved here, as before. */
  resolvedBearer?: ReturnType<typeof resolveBearer>;
  /** The caller's own cancellation: when it fires, the request stops as it does at the deadline, so that machine sees its
   *  caller go away. Absent: only the deadline stops it. */
  signal?: AbortSignal;
}

export type RemoteJsonFailureKind = "bearer" | "timeout" | "network" | "http";

export interface RemoteJsonFailure {
  ok: false;
  kind: RemoteJsonFailureKind;
  /** Response interruption after request delivery cannot settle the operation outcome. */
  outcome?: "indeterminate";
  /** For kind=timeout: whether the deadline fired before headers
   *  ("request") or while reading the body ("body"). */
  phase?: "request" | "body";
  /** HTTP status when headers arrived (including body timeout or network failure). */
  status?: number;
  /** Bearer message / network error message / remote error text (may be ""). */
  detail: string;
  /** Parsed HTTP failure body for callers that need endpoint-specific detail. */
  payload?: unknown;
  /** The answer exceeded the caller's `maxBytes` and wasn't read further (kind "network"). */
  tooLarge?: true;
  /** For kind=network before any answer: the connection error's code (`ECONNREFUSED`, …), when it has one. */
  causeCode?: string;
}

/** Connection errors that prove the request never reached the remote daemon: the connection was never made. The same list
 *  as the CLI's `requestMayHaveArrived` (client.ts). A reset, an unreachable route or a lost interface on a socket that
 *  may already have sent the request is left out, so it reads as an unknown outcome. */
const NOT_CONNECTED_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EADDRNOTAVAIL", "UND_ERR_CONNECT_TIMEOUT", "ERR_INVALID_URL"]);

/** True only when the request provably never reached the remote daemon, so a write it carried didn't happen there. A
 *  timeout, a reset or an unreadable answer may have arrived, and a caller whose request writes must not read it as
 *  "not done". */
export function requestNeverConnected(result: RemoteJsonFailure): boolean {
  if (result.kind === "bearer") return true;
  return result.kind === "network" && result.status === undefined && result.outcome !== "indeterminate"
    && result.causeCode !== undefined && NOT_CONNECTED_CODES.has(result.causeCode);
}

/** The connection error's code, from fetch's `cause` (undici) or the error itself. */
function connectionCode(err: unknown): string | undefined {
  const cause = (err as { cause?: { code?: unknown } } | null)?.cause;
  const code = cause && typeof cause.code === "string" ? cause.code : (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

export type RemoteJsonResult = { ok: true; status: number; payload: unknown } | RemoteJsonFailure;

export interface RemoteRawOptions extends RemoteJsonDeps {
  /** REQUIRED — the caller names its deadline class explicitly. */
  timeoutMs: number;
  /** Origin response headers to return as they came (only those present), e.g. a list's page marker. */
  passHeaders?: readonly string[];
  /** Opt-in: the request method. Absent: GET, as before. */
  method?: "GET" | "POST";
  /** Opt-in: the request body, sent as given (a forwarded save's JSON text). */
  body?: string;
  /** Opt-in: extra request headers, merged after the bearer and the host's own headers (a forward's identity re-stamp,
   *  a byte range). Absent: none, as before. */
  headers?: Record<string, string>;
  /** Opt-in: "stream" returns the answer's bytes untouched as they arrive (`bodyStream`), never decoded or gathered first, for
   *  a file's raw bytes. `timeoutMs` then covers the far answer's headers; after them, the stream fails if a read waits more than
   *  `timeoutMs` for the far side's next bytes (a stalled answer), or if nobody reads it for `timeoutMs` after the headers; once
   *  the first read has been made, a reader that pauses isn't cut. Cancelling it aborts the far request. */
  as?: "text" | "stream";
}

// OPR.0.4.6.MH2 FR-2/FR-7 — the read-through's transport leg. Verbatim
// passthrough means STATUS + CONTENT-TYPE + BODY (arch P3): the origin's own
// 404/500 IS the answer, so unlike remoteJsonRequest this variant returns the
// full body TEXT for EVERY origin status and never collapses error bodies to
// a detail string. A caller can also name origin response headers to keep
// (`passHeaders`; the read-through keeps the queue list's page marker).
// Failure kinds stay transport-only (bearer/timeout/network)
// — an origin that ANSWERED is always ok:true here. Text by default; a caller
// that passes raw file bytes opts into `as: "stream"` and gets them untouched, as they arrive.
// A failure carries the connection error's code and marks an answer that broke
// mid-body as indeterminate, so a caller whose request writes can tell "never
// reached" (requestNeverConnected) from "may have landed".
export type RemoteRawFailure = {
  ok: false; kind: Exclude<RemoteJsonFailureKind, "http">; phase?: "request" | "body"; status?: number; detail: string;
  causeCode?: string; outcome?: "indeterminate";
};
export type RemoteRawResult =
  | { ok: true; status: number; contentType: string; bodyText: string; headers?: Record<string, string> }
  | RemoteRawFailure;
export type RemoteRawStreamResult =
  | { ok: true; status: number; contentType: string; bodyStream: ReadableStream<Uint8Array>; headers?: Record<string, string> }
  | RemoteRawFailure;

/** Mirrors the CLI's resolveRemoteBearer (host-registry.ts): at-most-one of
 *  bearer_env / bearer_file, resolved at call time. Neither configured is an
 *  anonymous (URL-only) host — a tokenless daemon; ok with no token, so no
 *  Authorization header is sent. A configured-but-unresolvable pointer still
 *  fails (fail-closed). */
export function resolveBearer(host: HttpHostEntry, deps: RemoteJsonDeps): { ok: true; token?: string } | { ok: false; detail: string } {
  const env = deps.env ?? process.env;
  const readFile = deps.readFile ?? ((p: string) => readFileSync(p, "utf-8"));
  if (host.bearer_env) {
    const token = env[host.bearer_env]?.trim();
    if (token) return { ok: true, token };
    return { ok: false, detail: `bearer env var ${host.bearer_env} is not set or empty for host ${host.id}` };
  }
  if (host.bearer_file) {
    try {
      const token = readFile(host.bearer_file).trim();
      if (token) return { ok: true, token };
      return { ok: false, detail: `bearer file ${host.bearer_file} is empty for host ${host.id}` };
    } catch {
      return { ok: false, detail: `bearer file ${host.bearer_file} not readable for host ${host.id}` };
    }
  }
  return { ok: true };
}

/** One bounded daemon→daemon JSON exchange. The single deadline covers
 *  request + body; every outcome is structured — this function never hangs
 *  and never throws. */
export async function remoteJsonRequest(host: HttpHostEntry, path: string, opts: RemoteJsonOptions): Promise<RemoteJsonResult> {
  const bearer = opts.resolvedBearer ?? resolveBearer(host, opts);
  if (!bearer.ok) return { ok: false, kind: "bearer", detail: bearer.detail };
  // The host's own extra headers (headers_file): with them, a redirect isn't followed, so they never reach another address.
  const extra = readHostHeaders(host, opts.readFile);
  if (!extra.ok) return { ok: false, kind: "bearer", detail: extra.detail };
  const redirect = redirectWithHeaders(extra.headers, opts.redirect, !!host.headers_file);

  const fetchImpl = opts.fetchImpl ?? fetch;
  const url = `${host.url.replace(/\/$/, "")}${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  const cancel = () => controller.abort();
  if (opts.signal?.aborted) controller.abort();
  else opts.signal?.addEventListener("abort", cancel, { once: true });
  const settle = () => { clearTimeout(timer); opts.signal?.removeEventListener("abort", cancel); };

  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: opts.method,
      headers: {
        ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(bearer.token ? { Authorization: `Bearer ${bearer.token}` } : {}),
        ...extra.headers,
        ...(opts.headers ?? {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      ...(redirect !== undefined ? { redirect } : {}),
      signal: controller.signal,
    });
  } catch (err) {
    settle();
    if (controller.signal.aborted) return { ok: false, kind: "timeout", phase: "request", detail: "" };
    const causeCode = connectionCode(err);
    return { ok: false, kind: "network", detail: (err as Error).message, ...(causeCode ? { causeCode } : {}) };
  }

  // A redirect the caller won't follow is classified on its status alone; its body is never read.
  if (redirect === "manual" && res.status >= 300 && res.status < 400) {
    settle();
    await res.body?.cancel().catch(() => {});
    return { ok: false, kind: "http", status: res.status, detail: opts.redirect === "manual" ? "" : redirectNotFollowed(res.status) };
  }

  // Body parse under the SAME still-armed deadline, raced explicitly.
  const abortRace = new Promise<never>((_resolve, reject) => {
    const onAbort = () => reject(new Error("body read aborted"));
    if (controller.signal.aborted) onAbort();
    else controller.signal.addEventListener("abort", onAbort, { once: true });
  });

  let payload: unknown;
  let bodyTimedOut = false;
  try {
    if (opts.maxBytes === undefined) payload = await Promise.race([res.json(), abortRace]);
    else {
      const text = await Promise.race([readBounded(res, opts.maxBytes), abortRace]);
      if (text === null) {
        return { ok: false, kind: "network", status: res.status, tooLarge: true, detail: `answer larger than ${opts.maxBytes} bytes` };
      }
      payload = JSON.parse(text);
    }
  } catch (err) {
    if (controller.signal.aborted) bodyTimedOut = true;
    else if (!(err instanceof SyntaxError)) {
      return { ok: false, kind: "network", status: res.status, outcome: "indeterminate",
        detail: `Response body could not be read after HTTP ${res.status}; operation outcome is unknown: ${err instanceof Error ? err.message : String(err)}` };
    }
    // Completed non-JSON body: payload stays undefined; status is the honest detail
  } finally {
    settle();
  }

  if (bodyTimedOut) return { ok: false, kind: "timeout", phase: "body", status: res.status, detail: "" };
  if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status, payload };

  const remoteError = payload && typeof payload === "object" && typeof (payload as { error?: unknown }).error === "string"
    ? (payload as { error: string }).error
    : "";
  return { ok: false, kind: "http", status: res.status, detail: remoteError, payload };
}

/** The body as text, or null once it passes `maxBytes` (the rest isn't read). */
async function readBounded(res: Response, maxBytes: number): Promise<string | null> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** One bounded daemon→daemon request (a GET unless the caller opts into a
 *  method and body), body passed through for ANY origin status (arch P3
 *  verbatim rule): as text by default, or as untouched bytes as they arrive
 *  with `as: "stream"`. Same bearer resolution + single-deadline + explicit
 *  body race discipline as remoteJsonRequest; never hangs, never throws. */
export function remoteRawRequest(host: HttpHostEntry, path: string, opts: RemoteRawOptions & { as: "stream" }): Promise<RemoteRawStreamResult>;
export function remoteRawRequest(host: HttpHostEntry, path: string, opts: RemoteRawOptions): Promise<RemoteRawResult>;
export async function remoteRawRequest(host: HttpHostEntry, path: string, opts: RemoteRawOptions): Promise<RemoteRawResult | RemoteRawStreamResult> {
  const bearer = resolveBearer(host, opts);
  if (!bearer.ok) return { ok: false, kind: "bearer", detail: bearer.detail };
  // With the host's extra headers, a redirect isn't followed: the origin's 3xx is passed through as it answered.
  const extra = readHostHeaders(host, opts.readFile);
  if (!extra.ok) return { ok: false, kind: "bearer", detail: extra.detail };
  const redirect = redirectWithHeaders(extra.headers, undefined, !!host.headers_file);

  const fetchImpl = opts.fetchImpl ?? fetch;
  const url = `${host.url.replace(/\/$/, "")}${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);

  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: opts.method ?? "GET",
      headers: { ...(bearer.token ? { Authorization: `Bearer ${bearer.token}` } : {}), ...extra.headers, ...(opts.headers ?? {}) },
      ...(opts.body !== undefined ? { body: opts.body } : {}),
      ...(redirect !== undefined ? { redirect } : {}),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (controller.signal.aborted) return { ok: false, kind: "timeout", phase: "request", detail: "" };
    const causeCode = connectionCode(err);
    return { ok: false, kind: "network", detail: (err as Error).message, ...(causeCode ? { causeCode } : {}) };
  }

  const headersOf = (): Record<string, string> | undefined => {
    if (!opts.passHeaders) return undefined;
    const kept: Record<string, string> = {};
    for (const name of opts.passHeaders) {
      const value = res.headers.get(name);
      if (value !== null) kept[name] = value;
    }
    return kept;
  };
  if (opts.as === "stream") {
    // The headers came within the deadline. From here the deadline is a stall guard: it runs while a read waits on the far side
    // (and from the start until the first read, so a stream nobody reads is let go), and aborts the far request when that wait passes
    // timeoutMs, which fails the stream. After the first read, it's off while the reader isn't asking. A reader that cancels aborts the
    // far request too.
    clearTimeout(timer);
    const contentType = res.headers.get("content-type") ?? "application/json";
    const headers = headersOf();
    // fetch decodes an encoded answer, so its declared length isn't the length of the bytes passed on: it's dropped then.
    if (headers && res.headers.has("content-encoding")) for (const name of Object.keys(headers)) if (name.toLowerCase() === "content-length") delete headers[name];
    const source = res.body;
    if (!source) return { ok: true, status: res.status, contentType, bodyStream: new ReadableStream({ start: (c) => c.close() }), ...(headers ? { headers } : {}) };
    const reader = source.getReader();
    let stall: ReturnType<typeof setTimeout> | undefined;
    const arm = () => { clearTimeout(stall); stall = setTimeout(() => controller.abort(new Error(`no bytes for ${opts.timeoutMs}ms`)), opts.timeoutMs); };
    const bodyStream = new ReadableStream<Uint8Array>({
      start: () => { arm(); },
      pull: async (out) => {
        // The guard runs while a read waits on the far side (and, from start, until the first read); after a chunk arrives it's off
        // while the reader isn't asking.
        arm();
        try {
          const { done, value } = await reader.read();
          clearTimeout(stall);
          if (done) { out.close(); return; }
          out.enqueue(value);
        } catch (err) {
          clearTimeout(stall);
          out.error(err);
        }
      },
      cancel: async (reason) => {
        clearTimeout(stall);
        controller.abort(reason);
        await reader.cancel(reason).catch(() => {});
      },
    }, { highWaterMark: 0 });
    return { ok: true, status: res.status, contentType, bodyStream, ...(headers ? { headers } : {}) };
  }

  const abortRace = new Promise<never>((_resolve, reject) => {
    const onAbort = () => reject(new Error("body read aborted"));
    if (controller.signal.aborted) onAbort();
    else controller.signal.addEventListener("abort", onAbort, { once: true });
  });

  let bodyText = "";
  let bodyTimedOut = false;
  try {
    bodyText = await Promise.race([res.text(), abortRace]);
  } catch (err) {
    if (controller.signal.aborted) bodyTimedOut = true;
    else return { ok: false, kind: "network", status: res.status, outcome: "indeterminate",
      detail: `Response body could not be read after HTTP ${res.status}; operation outcome is unknown: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    clearTimeout(timer);
  }

  if (bodyTimedOut) return { ok: false, kind: "timeout", phase: "body", status: res.status, detail: "" };
  const contentType = res.headers.get("content-type") ?? "application/json";
  const headers = headersOf();
  return { ok: true, status: res.status, contentType, bodyText, ...(headers ? { headers } : {}) };
}
