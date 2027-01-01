import fs from "node:fs";
import { readBoundedText } from "./bounded-body.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { addAbortListener } from "node:events";
import { assessLocalDaemonOwner, ForeignLocalDaemonError, type LocalDaemonOwner } from "./local-daemon-owner.js";
export { ForeignLocalDaemonError } from "./local-daemon-owner.js";
import path from "node:path";
import { ConfigStore } from "./config-store.js";
import { getOpenRigHome, normalizeOpenRigUrl, readOpenRigEnv, readOpenRigUrl } from "./openrig-compat.js";
import { fetchWithTimeout, FetchTimeoutError } from "./fetch-with-timeout.js";
import { FETCH_HEADERS_TIMEOUT_MS, nodeHttpFetch } from "./long-request-fetch.js";
import { daemonFetch } from "./daemon-transport.js";
import { assertSelectedEndpoint, selectedEndpoint } from "./selected-endpoint.js";
import { readHostHeaders, redirectNotFollowed, redirectWithHeaders } from "@openrig/daemon/host-headers";
import { resolveSenderSession, type BindingCheck, type TmuxIdentityReader } from "./sender-identity.js";

export function terminalAuthHeaders(): Record<string, string> {
  const token = resolveTerminalToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** The credential for operator-gated writes (Mission Control actions, a pairing decision): an explicit bearer, else the
 *  daemon's operator bearer configured as OPENRIG_AUTH_BEARER_TOKEN, else the terminal credential (the same token on a
 *  daemon that aliases them; none where none is needed). */
export function operatorAuthHeaders(bearer?: string): Record<string, string> {
  const token = bearer?.trim() || process.env.OPENRIG_AUTH_BEARER_TOKEN?.trim();
  return token ? { Authorization: `Bearer ${token}` } : terminalAuthHeaders();
}

/** The header carrying the caller's seat identity, derived ONCE at the transport chokepoint. */
export const SENDER_IDENTITY_HEADER = "X-OpenRig-Session";

/** The caller's occupant generation from its managed seat environment. */
export const OCCUPANT_GENERATION_HEADER = "X-OpenRig-Occupant-Generation";

/** The managed process's generation; delegated callers never borrow it. */
function processGenerationHeaders(): Record<string, string> {
  const generation = process.env.OPENRIG_OCCUPANT_GENERATION?.trim();
  return generation && /^[0-9A-Za-z-]{1,64}$/.test(generation) ? { [OCCUPANT_GENERATION_HEADER]: generation } : {};
}

/**
 * P18 sender-provenance — derive the caller's identity from the seat ENV (never a request-body
 * claim). Routes that record authorship into the channel of record read ONLY this header, so a
 * buggy/stale caller cannot write false history by fat-fingering or stale-copying a body field.
 * Absent env ⇒ no header ⇒ the daemon DELIVERS and labels the write `claimed:v1` (P18 deliver-and-label;
 * a write with no actor at all is 400 actor_required — parameter completeness, not a refusal). One
 * chokepoint: `DaemonClient.fetch` stamps this on every request; callers never set it by hand. A client built for one
 * authenticated caller (`sessionName`) carries that caller's seat instead of the process env.
 */
export function senderIdentityHeaders(
  originSelfHostId?: string, sessionName?: string, tmuxReader?: TmuxIdentityReader, isBound?: BindingCheck,
): Record<string, string> {
  const session = (sessionName ?? resolveSenderSession(tmuxReader, isBound))?.trim();
  if (!session) return {};
  // Preserve qualified senders; append only a locally derived instance id.
  const value =
    originSelfHostId && originSelfHostId.length > 0 && session.split("@").length < 3
      ? `${session}@${originSelfHostId}`
      : session;
  // Slice 16: the caller's own occupant generation from its seat env, so the two processes of one seat during a
  // runtime switch can be told apart. Only a client acting for its own process carries it.
  return {
    [SENDER_IDENTITY_HEADER]: value,
    ...(sessionName === undefined ? processGenerationHeaders() : {}),
  };
}

/** The seat one MCP tool call acts as, when a connection whose credential names several seats chose one other than its
 *  own (rig_join's handle), and the connection's own seat it stands in for. For that call only, a client that acts for the
 *  connection (no seat of its own, or built for the connection's own seat) stamps the chosen seat instead. A client built
 *  for another session, such as the person a grant names, keeps that session: a person's answer stays the person's. */
const actingSeat = new AsyncLocalStorage<{ seat: string; insteadOf: string | undefined; nodeId?: string; ownProcess: boolean }>();

/** Run `fn` with the daemon requests it makes for the connection's own seat (`insteadOf`) stamped as `seat`'s. */
export function actingAsSeat<T>(seat: string, insteadOf: string | undefined, fn: () => T, nodeId?: string, ownProcess = false): T {
  return actingSeat.run({ seat, insteadOf, nodeId, ownProcess }, fn);
}

/** The seat the current call acts as, when one was chosen for it. */
export function currentActingSeat(): string | undefined {
  return actingSeat.getStore()?.seat;
}

/** Construct registered remote clients with the origin derived from this instance's durable store, and the seat that made
 *  the call when it isn't the process env's (the MCP host router builds one per caller). */
export function remoteDaemonClient(
  clientFactory: (baseUrl: string) => DaemonClient,
  url: string,
  originSelfHostId?: string,
  sessionName?: string,
): DaemonClient {
  const client = clientFactory(url);
  client.originSelfHostId = originSelfHostId;
  client.remoteTarget = true;
  if (sessionName) client.bindSender(sessionName);
  return client;
}

function resolveTerminalToken(): string | null {
  const env = process.env.OPENRIG_TERMINAL_BEARER_TOKEN?.trim();
  if (env) return env;
  try {
    const homeDir = getOpenRigHome();
    const tokenPath = path.join(homeDir, "terminal-token");
    const token = fs.readFileSync(tokenPath, "utf-8").trim();
    return token || null;
  } catch {
    return null;
  }
}

/** The OS code behind a failed connection (`EPERM`, `ECONNREFUSED`, …) when Node exposes one.
 *  `fetch` reports every connection failure as "fetch failed" and keeps the code on `cause`. */
export function connectionErrorCode(err: unknown): string | undefined {
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null | undefined;
  const code = e?.cause?.code ?? e?.code;
  return typeof code === "string" && code ? code : undefined;
}

/** A complete, identified entrance refusal: the request did not reach the daemon. */
export class DaemonHttpRefusalError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "DaemonHttpRefusalError";
  }
}

export class DaemonConnectionError extends Error {
  /** A write caller cannot infer nondelivery from losing the response. */
  writeOutcome?: "unknown";
  /** #275: the OS cause, so a connection this machine blocked is not rendered as a stopped daemon. */
  causeCode?: string;

  constructor(message: string, causeCode?: string) {
    super(message);
    this.name = "DaemonConnectionError";
    if (causeCode) this.causeCode = causeCode;
  }
}

/**
 * Slow-response: the request reached its bound without a reply. A SUBCLASS of
 * DaemonConnectionError so existing callers still catch it, but distinguishable
 * so the CLI can render "slow, not stopped" instead of daemon-down language.
 */
export class DaemonTimeoutError extends DaemonConnectionError {
  constructor(message: string) {
    super(message);
    this.name = "DaemonTimeoutError";
  }
}

/** The cause code given to a port Node's fetch refuses to use (its blocked-port list: 1, 7, 9 …). fetch rejects it before
 *  connecting, with a cause whose message is exactly "bad port" and no OS code, so the request never left. */
const FETCH_BAD_PORT = "ERR_FETCH_BAD_PORT";
function isFetchBadPort(err: unknown): boolean {
  const cause = (err as { cause?: { message?: unknown; code?: unknown } } | null | undefined)?.cause;
  return cause !== undefined && cause !== null && cause.message === "bad port" && cause.code === undefined;
}

/** Whether fetch refuses the port of `url` itself. A GET that doesn't follow redirects is refused before any connection when
 *  that port is on fetch's blocked list, and otherwise reaches the address, whose answer is ignored. After a "bad port"
 *  failure, this tells a blocked address from one that redirected to a blocked port. */
async function fetchRefusesPortOf(fetchImpl: typeof fetch, url: string, signal?: AbortSignal | null): Promise<boolean> {
  const timeout = AbortSignal.timeout(1_000);
  try {
    const response = await fetchImpl(new URL("/healthz", url), {
      method: "GET", redirect: "manual", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    await response.body?.cancel().catch(() => {});
    return false;
  } catch (probeError) {
    return isFetchBadPort(probeError);
  }
}

// Connection failures that prove the request never reached the target daemon. Codes the kernel can also report on a
// socket that already sent the request (route loss, an interface going down, a firewall change mid-flow: EHOSTUNREACH,
// ENETUNREACH, EHOSTDOWN, ENETDOWN, EPERM, EACCES) are left out, so they read as an unknown outcome.
const NOT_CONNECTED_CODES = new Set([
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EADDRNOTAVAIL", "UND_ERR_CONNECT_TIMEOUT", "ERR_INVALID_URL", FETCH_BAD_PORT,
]);

export function requestMayHaveArrived(err: unknown): boolean {
  if (err instanceof DaemonHttpRefusalError) return false;
  if (err instanceof DaemonTimeoutError) return true;
  if (err instanceof DaemonConnectionError) return err.causeCode === undefined || !NOT_CONNECTED_CODES.has(err.causeCode);
  return true;
}

/**
 * A remote answer of 202 unconfirmed (ok false, outcome "unconfirmed"): the daemon's convention for a request that may have arrived with
 * no usable answer (remote talk; the relay for a machine that dials in, when its channel dropped in flight). A remote client throws it
 * for every caller, so no reader takes it as success or as an empty result; it may have arrived (requestMayHaveArrived is true).
 */
export class RemoteOutcomeUnconfirmedError extends Error {
  readonly outcome = "unconfirmed" as const;
  readonly data: unknown;
  constructor(data: { error?: unknown } | null) {
    super(typeof data?.error === "string" && data.error ? data.error : "the remote outcome is unconfirmed");
    this.name = "RemoteOutcomeUnconfirmedError";
    this.data = data;
  }
}

/** Whether an answer is a 202 unconfirmed (status and parsed body): the one test every remote reader uses. */
export const unconfirmedAnswer = (status: number, data: unknown): data is { ok: false; outcome: "unconfirmed"; error?: unknown } =>
  status === 202 && !!data && typeof data === "object" && (data as { ok?: unknown }).ok === false && (data as { outcome?: unknown }).outcome === "unconfirmed";

/**
 * Bad-response: the daemon replied, but the body could not be read or parsed as JSON
 * (truncated / unparseable / non-JSON — a real symptom under daemon saturation).
 * DISTINCT from a stopped or unreachable daemon: the request WAS delivered and
 * the outcome is unknown, so this must never render as daemon-not-running.
 */
export class DaemonResponseError extends Error {
  readonly status: number;
  readonly bodySnippet: string;
  constructor(status: number, body: string) {
    super(`The daemon returned an unreadable response (HTTP ${status}).`);
    this.name = "DaemonResponseError";
    this.status = status;
    this.bodySnippet = body.slice(0, 200);
  }
}

export interface DaemonResponse<T = unknown> {
  status: number;
  data: T;
  headers?: Headers;
}

/**
 * Issue #425: wrap bare IPv6 literals in brackets for URL hosts. `::1` must
 * render as `[::1]` — `http://::1:7433` never parses in fetch. Hostnames,
 * IPv4, and already-bracketed literals pass through unchanged.
 */
export function formatDaemonHostForUrl(host: string): string {
  const trimmed = host.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) return trimmed;
  return trimmed.includes(":") ? `[${trimmed}]` : trimmed;
}

interface DaemonRequestOptions {
  timeoutMs?: number;
  /** Suppress only this request's retry/give-up lines on stderr; retries, deadlines and errors are unchanged. */
  suppressRetryLog?: boolean;
  /** Skip the one-time "Origin instance unknown" stderr line for this request only, and leave it pending for the next
   *  request that doesn't set this. The provenance headers are sent as before. For an advisory read whose answer may be
   *  discarded, so a discarded answer prints nothing; an actual operation's request keeps the line. */
  suppressOriginWarning?: boolean;
  /** Caller cancellation applies to the request and its finite response body. */
  signal?: AbortSignal;
  /** Per-call header overrides (e.g., `Authorization: Bearer ...`). */
  headers?: Record<string, string>;
  /** Absent: fetch's default (follow). "manual": a 3xx comes back as its status, not followed. */
  redirect?: "follow" | "manual" | "error";
  /** A JSON body over this many bytes is cancelled while it arrives, before it is decoded or parsed, and the request
   *  fails (DaemonResponseError). Absent: no cap, as before. */
  maxResponseBytes?: number;
}

interface DaemonClientOptions {
  ownerProbe?: (baseUrl: string, timeoutMs?: number, signal?: AbortSignal) => Promise<LocalDaemonOwner>;
  fetchImpl?: typeof fetch;
  /** For a request allowed FETCH_HEADERS_TIMEOUT_MS or longer, which fetch would cut; default: fetchImpl when given, else
   *  node:http. */
  longFetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** The seat this client acts as, for a client built per authenticated caller; default: the process env. */
  sessionName?: string;
  /** With sessionName: the caller whose grant the MCP adapter checked, sent as X-OpenRig-Principal (JSON of its source,
   *  id and, for a grant-service grant, grant id and version; never a credential). */
  principal?: { source: string; id: string; grant?: string; version?: number | string; label?: string };
  /** With sessionName: a scoped (non-owner) caller's shared roots, sent as X-OpenRig-File-Roots on every request so an
   *  evidence file it names is attached only within them. JSON null explicitly identifies an owner grant; absent for local calls without a grant. */
  fileRoots?: readonly string[] | null;
}

/** This home's own daemon: its recorded endpoint, else the configured one. Never OPENRIG_URL, which names a daemon to talk to and can be
 *  another home's. For a command that changes state this home's files also hold (the host registry), so both change in one place. */
export function homeDaemonUrl(): string {
  const local = selectedEndpoint() ?? localDaemonUrl();
  if (local) return local;
  const config = new ConfigStore().resolve();
  return `http://${formatDaemonHostForUrl(config.daemon.host)}:${config.daemon.port}`;
}

/** Routing state published by daemon start, not a health check or sibling-home discovery. */
export function localDaemonUrl(): string | undefined {
  try {
    // Resolve at construction time: embedders may change OPENRIG_HOME after import.
    return recordedDaemonUrl(JSON.parse(fs.readFileSync(path.join(getOpenRigHome(), "daemon.json"), "utf-8")));
  } catch {
    return undefined;
  }
}

/** The endpoint a parsed daemon.json records, or undefined when it isn't a usable record. */
export function recordedDaemonUrl(state: unknown): string | undefined {
  const record = state as { pid?: unknown; port?: unknown; host?: unknown } | null;
  if (!record || typeof record !== "object" || !Number.isSafeInteger(record.pid) || (record.pid as number) <= 0
    || !Number.isInteger(record.port) || (record.port as number) < 1 || (record.port as number) > 65535
    || (record.host !== undefined && (typeof record.host !== "string" || !record.host.trim()))) return undefined;
  // A stale PID must not redirect reads or writes to another configured daemon.
  // Keep the recorded endpoint; the request decides reachability, even after exit.
  return `http://${formatDaemonHostForUrl((record.host as string | undefined) ?? "127.0.0.1")}:${record.port}`;
}

async function untilAborted<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let listener: ReturnType<typeof addAbortListener> | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    listener = addAbortListener(signal, () => reject(signal.reason));
  });
  try {
    return await Promise.race([aborted, work()]);
  } finally {
    listener?.[Symbol.dispose]();
  }
}

/** Two URLs with the same scheme, host and port. Anything unparseable is never the same. */
function sameOrigin(a: string, b: string): boolean {
  try { return new URL(a).origin === new URL(b).origin; } catch { return false; }
}

/** The OPENRIG_HEADERS_FILE that applies to a request to baseUrl: only when baseUrl has OPENRIG_URL's origin, never another address. */
export function headersFileFor(baseUrl: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const file = readOpenRigEnv("OPENRIG_HEADERS_FILE", undefined, env), url = readOpenRigUrl(env);
  return file && url && sameOrigin(baseUrl, url) ? file : undefined;
}

/** That file's headers for a request to baseUrl (none when it doesn't apply); throws when it can't be read, so a request never goes
 *  without them. Carriers outside DaemonClient use this, with redirectWithHeaders for their redirect choice. */
export function openRigUrlHeaders(baseUrl: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const file = headersFileFor(baseUrl, env);
  if (!file) return {};
  const read = readHostHeaders({ id: "OPENRIG_URL", headers_file: file });
  if (!read.ok) throw new DaemonConnectionError(`OPENRIG_HEADERS_FILE: ${read.detail}`);
  return read.headers;
}

/** What a carrier outside DaemonClient says about a redirect it didn't follow because it sent those headers: the entrance (a
 *  sign-in door) answers that way when its pass has expired. Undefined for any other answer, or when no headers went. */
export function openRigUrlRedirectProblem(headers: Record<string, string>, status: number): string | undefined {
  return Object.keys(headers).length > 0 && status >= 300 && status < 400
    ? `${redirectNotFollowed(status)}; the pass in OPENRIG_HEADERS_FILE may need renewal` : undefined;
}

/** A 401 the daemon wrote: a JSON object with a string `error` or `code`. That's its bearer check's `unauthorized` body and each of its
 *  routes' own 401s (startup's terminal-token refusal, activity's, the hosts'). Its reason, in the daemon's words: what to do, else the
 *  message, hint, error or code. */
function daemonRefusal(body: string | undefined): string | undefined {
  try {
    const o = JSON.parse(body ?? "") as Record<string, unknown> | null;
    if (!o || typeof o !== "object" || Array.isArray(o) || (typeof o.error !== "string" && typeof o.code !== "string")) return undefined;
    const words = [o.what_to_do, o.message, o.hint, o.error, o.code].find((w): w is string => typeof w === "string" && w.trim() !== "");
    return words ?? "no reason given";
  } catch { return undefined; }
}

/** Who refused a 401 that came back with OPENRIG_HEADERS_FILE's headers. A sign-in door marks its own refusal with x-openrig-front-door
 *  (as the dial home reads it); the daemon's own is a JSON body with its error or code. With neither mark, either could have, so both
 *  are said. Its unmarked expired-pass 403 is recognized only by the distinctive JSON body below. */
function refusedBy(frontDoor: boolean, body: string | undefined, status = 401): string | undefined {
  if (status === 403) {
    // The door's naturally expired pass is unmarked: no front-door or WWW-Authenticate header.
    // A different 403 remains the caller's ordinary HTTP failure.
    try {
      const answer = JSON.parse(body ?? "") as Record<string, unknown> | null;
      if (answer && !Array.isArray(answer) && answer.ok === false && answer.why === "Sign in to this machine first.") {
        return "refused (HTTP 403) by the sign-in door in front of it; the pass in OPENRIG_HEADERS_FILE may have expired; renew the pass and retry";
      }
    } catch { /* An unreadable body does not identify the door. */ }
    return undefined;
  }
  if (status !== 401) return undefined;
  if (frontDoor) return "refused (HTTP 401) by the sign-in door in front of it; the pass in OPENRIG_HEADERS_FILE may need renewal";
  const own = daemonRefusal(body);
  return own ? `refused (HTTP 401) by the daemon itself: ${own}`
    : "refused (HTTP 401), by the sign-in door in front of it or by the daemon behind it; if by the door, the pass in OPENRIG_HEADERS_FILE may need renewal";
}

/** The raw carriers keep their existing 401 reading: marked by the door, else either side's. Only a 403 with the door's
 *  distinctive body identifies its expired-pass response. Without applicable headers nothing changes. */
export function openRigUrlRefusalProblem(headers: Record<string, string>, status: number, answer: { frontDoor?: boolean; body?: string } = {}): string | undefined {
  return Object.keys(headers).length > 0 ? refusedBy(answer.frontDoor === true, status === 403 ? answer.body : undefined, status) : undefined;
}

/** A redirect not followed, or a sign-in refusal, from OPENRIG_URL's entrance. */
export function openRigUrlEntranceProblem(headers: Record<string, string>, status: number, answer: { frontDoor?: boolean; body?: string } = {}): string | undefined {
  return openRigUrlRedirectProblem(headers, status) ?? openRigUrlRefusalProblem(headers, status, answer);
}

/** Only the new 403 case needs a body from a raw carrier. Bound this diagnostic read (4 KiB / 1.5 s), including on watches
 *  whose successful bodies are intentionally endless. An incomplete or oversized body leaves the ordinary HTTP failure. */
export async function readOpenRigUrlRefusalBody(headers: Record<string, string>, response: Response): Promise<string | undefined> {
  if (response.status !== 403 || Object.keys(headers).length === 0 || !response.body) return undefined;
  const reader = response.body.getReader();
  let timedOut = false;
  const timeout = setTimeout(() => { timedOut = true; void reader.cancel().catch(() => {}); }, 1_500);
  const decoder = new TextDecoder();
  let text = "", bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return timedOut ? undefined : text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > 4_096) return undefined;
      text += decoder.decode(value, { stream: true });
    }
  } catch { return undefined; }
  finally { clearTimeout(timeout); void reader.cancel().catch(() => {}); }
}

/** A seat launch's wait (launch, continue, restart, set-model, and a fork, which launches its successor): the daemon answers once the
 *  seat is up, which often takes longer than the default 5 s. */
export const SEAT_LAUNCH_TIMEOUT_MS = 120_000;

export class DaemonClient {
  readonly baseUrl: string;
  private fetchImpl: typeof fetch = fetch;
  private longFetchImpl: typeof fetch = nodeHttpFetch;
  private timeoutMs = 5_000;
  private ownerProbe: NonNullable<DaemonClientOptions["ownerProbe"]>;
  /** Set by remoteDaemonClient; absent origin is labelled explicitly on remote requests. */
  originSelfHostId?: string;
  remoteTarget = false;
  /** Identity headers per seat this client stamps: its own (key "") and any a call chose (actingAsSeat). */
  private readonly identities = new Map<string, Promise<Record<string, string>>>();
  private originUnknown = false;
  private sessionName?: string;
  private readonly principal?: DaemonClientOptions["principal"];
  private readonly fileRoots?: readonly string[] | null;
  /** OPENRIG_HEADERS_FILE: extra request headers for OPENRIG_URL's daemon (a sign-in door's pass in front of it, for example), in
   *  hosts.yaml headers_file's format, read at each request. Decided by ORIGIN: a client whose address is OPENRIG_URL's origin, however
   *  it was built (no address, OPENRIG_URL passed on, or status's kept origin), sends them; any other address never does. */
  private readonly headersFile?: string;

  /** Isolated terminal tools require this home's durable identity, even on loopback. */
  async isLocalInstance(): Promise<boolean> {
    return await this.localInstanceId() !== undefined;
  }

  /** This home's host id, when the daemon this client reaches answers /healthz with it; else undefined. */
  async localInstanceId(): Promise<string | undefined> {
    if (this.remoteTarget) return undefined;
    const origin = (await import("./local-origin.js")).readLocalOrigin();
    return origin && await this.matchesInstanceIdentity(origin) ? origin : undefined;
  }

  private async matchesInstanceIdentity(origin: string): Promise<boolean> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const target = await Promise.race([
        (async () => {
          // OPENRIG_HEADERS_FILE's headers too: an entrance in front of the daemon may want them for /healthz as well.
          const res = await this.fetchImpl(`${this.baseUrl.replace(/\/+$/, "")}/healthz`, { signal: controller.signal,
            ...(this.headersFile ? { headers: this.extraHeaders(), redirect: "manual" as const } : {}) });
          return res.ok ? (await res.json() as { selfHostId?: unknown }).selfHostId : undefined;
        })(),
        new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), Math.min(this.timeoutMs, 1000)); }),
      ]);
      return target === origin;
    } catch { return false; }
    finally { clearTimeout(timer); controller.abort(); }
  }

  /** The seat this request is stamped with: the one the current call chose, when this client acts for the connection's own
   *  seat (or has no seat of its own and stamps the process's); else the one this client was built for. */
  private session(): string | undefined {
    const acting = actingSeat.getStore();
    return acting && (this.sessionName === undefined || this.sessionName === acting.insteadOf) ? acting.seat : this.sessionName;
  }

  private callerNode(): string | undefined {
    const acting = actingSeat.getStore();
    return !this.remoteTarget && acting && (this.sessionName === undefined || this.sessionName === acting.insteadOf)
      ? acting.nodeId : undefined;
  }

  /** A mutable call name does not change whether this client speaks for its own managed process. */
  private ownProcessCaller(): boolean {
    return this.sessionName === undefined && (actingSeat.getStore()?.ownProcess ?? true);
  }

  private identityFor(): Promise<Record<string, string>> {
    const key = JSON.stringify([this.session(), this.callerNode(), this.ownProcessCaller()]);
    let identity = this.identities.get(key);
    if (!identity) {
      identity = this.identityHeaders();
      this.identities.set(key, identity);
    }
    return identity;
  }

  private async identityHeaders(): Promise<Record<string, string>> {
    const { headers: named, local } = await this.senderHeaders();
    // An explicit loopback URL may be forwarded too; reuse the principal header's own-host proof.
    const candidateNode = this.callerNode();
    const nodeId = candidateNode && local && await this.endpointIsThisHost() ? candidateNode : undefined;
    const sender = nodeId ? { ...named, "X-OpenRig-Caller-Node": nodeId } : named;
    // A scoped caller's roots go wherever its requests go: they can only narrow what a daemon attaches for it. Root names
    // are written as JSON with everything past ASCII escaped, as the principal is.
    const headers = this.fileRoots === undefined || this.session() === undefined ? sender
      : { ...sender, "X-OpenRig-File-Roots": JSON.stringify(this.fileRoots).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`) };
    // Only beside a seat this client was built for, and only to this host's own daemon: the endpoint itself must answer
    // as this host's instance, whichever way it was chosen (OPENRIG_URL, or an explicit URL such as rig mcp serve --port,
    // which can be a forwarded port). The daemon records it only on a direct, attributed request.
    if (!this.principal || this.session() === undefined || !local || !(await this.endpointIsThisHost())) return headers;
    // A header value can't carry characters beyond Latin-1 (fetch throws), and a grant name may hold any: everything past
    // ASCII travels as JSON's own \u escapes, which the daemon's JSON.parse reads back.
    const principal = JSON.stringify(this.principal).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
    return { ...headers, "X-OpenRig-Principal": principal };
  }

  /** Whether this client's endpoint answers /healthz with the id this host's own daemon minted. */
  private async endpointIsThisHost(): Promise<boolean> {
    if (this.remoteTarget) return false;
    // Imported here, not at the top: it loads better-sqlite3 and yaml.
    const origin = this.originSelfHostId ?? (await import("./local-origin.js")).readLocalOrigin();
    return !!origin && (await this.endpointSelfHostId()) === origin;
  }

  /** OPENRIG_HEADERS_FILE's headers for this client's requests: none when it doesn't apply here; throws when it can't be read. */
  private extraHeaders(): Record<string, string> {
    if (!this.headersFile) return {};
    const read = readHostHeaders({ id: "OPENRIG_URL", headers_file: this.headersFile });
    if (!read.ok) throw new DaemonConnectionError(`OPENRIG_HEADERS_FILE: ${read.detail}`);
    return read.headers;
  }

  /** The endpoint's own instance id from /healthz, or undefined when it doesn't answer within a second. */
  private async endpointSelfHostId(): Promise<unknown> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        (async () => {
          // OPENRIG_HEADERS_FILE's headers too: an entrance in front of the daemon may want them for /healthz as well.
          const res = await this.fetchImpl(`${this.baseUrl.replace(/\/+$/, "")}/healthz`, { signal: controller.signal,
            ...(this.headersFile ? { headers: this.extraHeaders(), redirect: "manual" as const } : {}) });
          return res.ok ? (await res.json() as { selfHostId?: unknown }).selfHostId : undefined;
        })(),
        new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), Math.min(this.timeoutMs, 1000)); }),
      ]);
    } catch { return undefined; }
    finally { clearTimeout(timer); controller.abort(); }
  }

  /** The sender headers, and whether the endpoint is this host's own daemon: no direct endpoint is configured, or the
   *  endpoint answered with this host's own instance id. */
  private async senderHeaders(): Promise<{ headers: Record<string, string>; local: boolean }> {
    const headersFor = (origin?: string): Record<string, string> => {
      const headers = senderIdentityHeaders(origin, this.session());
      return headers[SENDER_IDENTITY_HEADER] && this.ownProcessCaller() ? { ...headers, ...processGenerationHeaders() } : headers;
    };
    const localHeaders = headersFor();
    const session = localHeaders[SENDER_IDENTITY_HEADER];
    if (!session || session.split("@").length >= 3) return { headers: localHeaders, local: false };
    const directTarget = readOpenRigUrl();
    if (!this.remoteTarget && !directTarget) return { headers: localHeaders, local: true };
    // Imported here, not at the top: it loads better-sqlite3 and yaml, which only a seat on a direct endpoint needs.
    const origin = this.originSelfHostId ?? (await import("./local-origin.js")).readLocalOrigin();
    if (!origin) {
      this.originUnknown = true;
      return { headers: { ...localHeaders, "X-OpenRig-Origin-Unknown": "true" }, local: false };
    }
    // Loopback may be a forwarded endpoint. Only matching instance identity proves locality; unproved, the sender carries
    // the known origin, never the endpoint's identity.
    if (!this.remoteTarget && (await this.endpointSelfHostId()) === origin) return { headers: localHeaders, local: true };
    return { headers: headersFor(origin), local: false };
  }

  /** The sender this client stamps on its requests (the X-OpenRig-Session value, absent without a seat), and whether it marked
   *  the origin unknown. */
  async senderIdentity(): Promise<{ session: string | undefined; originUnknown: boolean }> {
    const headers = await this.identityFor();
    return { session: headers[SENDER_IDENTITY_HEADER], originUnknown: headers["X-OpenRig-Origin-Unknown"] === "true" };
  }

  /** Bind this client to the seat that made the call, for one built before that seat was known (the MCP host router builds a
   *  registered remote host's client from its URL, then binds the caller). Before the first request, so no identity is cached. */
  bindSender(sessionName: string): void {
    this.sessionName = sessionName;
    this.identities.clear();
  }

  constructor(baseUrl?: string, options?: DaemonClientOptions) {
    if (baseUrl) {
      this.baseUrl = normalizeOpenRigUrl(baseUrl);
    } else {
      const envUrl = readOpenRigUrl();
      if (envUrl) {
        this.baseUrl = envUrl;
      } else {
        // --port/--host can differ from configured startup defaults. Match the
        // lifecycle-aware commands by preferring this home's recorded endpoint.
        // #5755: a selected home's command keeps the endpoint it started with, even after its record is gone.
        const localUrl = selectedEndpoint() ?? localDaemonUrl();
        if (localUrl) {
          this.baseUrl = localUrl;
        } else {
          const config = new ConfigStore().resolve(); // env > file > defaults
          this.baseUrl = `http://${formatDaemonHostForUrl(config.daemon.host)}:${config.daemon.port}`;
        }
      }
    }

    assertSelectedEndpoint(this.baseUrl);
    this.headersFile = headersFileFor(this.baseUrl);
    this.fetchImpl = options?.fetchImpl ?? daemonFetch(this.baseUrl);
    this.longFetchImpl = options?.longFetchImpl ?? options?.fetchImpl ?? daemonFetch(this.baseUrl, nodeHttpFetch);
    this.ownerProbe = options?.ownerProbe ?? ((url, timeoutMs, signal) => assessLocalDaemonOwner(url, { fetchImpl: this.fetchImpl, timeoutMs, signal }));
    this.timeoutMs = options?.timeoutMs ?? 5_000;
    this.sessionName = options?.sessionName;
    this.principal = options?.principal;
    this.fileRoots = options?.fileRoots;
  }

  /** Shared with raw CLI data readers. Constructor URLs alone do not establish explicit intent. */
  localOwnerCheckEnabled(): boolean {
    if (this.remoteTarget) return false;
    const explicit = readOpenRigEnv("OPENRIG_URL", "RIGGED_URL");
    if (explicit && explicit.replace(/\/+$/, "") === this.baseUrl.replace(/\/+$/, "")) return false;
    let enabled = false;
    try { enabled = new ConfigStore().resolveWithSource("transport.local_user_guard").value === true; }
    catch { /* Unreadable owner evidence/config is not a new default-on refusal. */ }
    return enabled;
  }

  async assertLocalOwner(timeoutMs = 1000, signal?: AbortSignal): Promise<void> {
    if (!this.localOwnerCheckEnabled()) return;
    const owner = await this.ownerProbe(this.baseUrl, timeoutMs, signal);
    if (owner.state === "foreign") throw new ForeignLocalDaemonError(this.baseUrl, owner);
  }

  async get<T = unknown>(path: string, options?: DaemonRequestOptions): Promise<DaemonResponse<T>> {
    return this.requestJson<T>(path, { method: "GET" }, options);
  }

  async getText(path: string, options?: DaemonRequestOptions): Promise<DaemonResponse<string>> {
    return this.requestText(path, { method: "GET" }, options);
  }

  /** A GET whose answer is bytes, such as a shared file's /api/files/asset: the body as it came, with its headers. */
  async getBytes(path: string, options?: DaemonRequestOptions): Promise<DaemonResponse<Uint8Array>> {
    let data = new Uint8Array();
    let headers: Headers | undefined;
    const res = await this.fetch(path, { method: "GET" }, options, async (response) => {
      headers = response.headers;
      data = new Uint8Array(await response.arrayBuffer());
    });
    this.redirected(res.status, headers);
    return { status: res.status, data, headers };
  }

  async post<T = unknown>(path: string, body?: unknown, options?: DaemonRequestOptions): Promise<DaemonResponse<T>> {
    return this.requestJson<T>(path, {
      method: "POST",
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }, options);
  }

  async postText<T = unknown>(path: string, text: string, contentType = "text/yaml", extraHeaders?: Record<string, string>, options?: DaemonRequestOptions): Promise<DaemonResponse<T>> {
    return this.requestJson<T>(path, {
      method: "POST",
      headers: { "Content-Type": contentType, ...extraHeaders },
      body: text,
    }, options);
  }

  async postExpectText(path: string, body?: unknown, options?: DaemonRequestOptions): Promise<DaemonResponse<string>> {
    return this.requestText(path, {
      method: "POST",
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }, options);
  }

  async delete<T = unknown>(path: string, options?: DaemonRequestOptions): Promise<DaemonResponse<T>> {
    return this.requestJson<T>(path, {
      method: "DELETE",
      headers: options?.headers,
    }, options);
  }

  async put<T = unknown>(path: string, body?: unknown, options?: DaemonRequestOptions): Promise<DaemonResponse<T>> {
    const baseHeaders: Record<string, string> = body !== undefined ? { "Content-Type": "application/json" } : {};
    const headers = { ...baseHeaders, ...(options?.headers ?? {}) };
    return this.requestJson<T>(path, {
      method: "PUT",
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }, options);
  }

  private async fetch(path: string, init: RequestInit, options?: DaemonRequestOptions, consumeResponse?: (response: Response) => Promise<void>): Promise<Response> {
    const start = performance.now();
    const policy = new ConfigStore().resolveTransport();
    // One budget per call: its own deadline. A caller that wants a longer retry window asks for a longer timeout.
    const retry = policy.retryEnabled;
    const retryLog = !options?.suppressRetryLog;
    const budgetMs = options?.timeoutMs ?? this.timeoutMs;
    const attempts = retry ? policy.retryAttempts : 1;
    const remaining = () => Math.floor(start + budgetMs - performance.now());
    const url = `${this.baseUrl}${path}`;
    const timeoutMessage = (ms: number) => `Request to ${url} timed out after ${ms}ms`;
    const deadlineError = new FetchTimeoutError(timeoutMessage(budgetMs));
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(deadlineError), Math.max(0, remaining()));
    const caller = options?.signal;
    const signal = caller ? AbortSignal.any([caller, deadline.signal]) : deadline.signal;
    const read = init.method === "GET" || init.method === "HEAD";
    let lastError: DaemonConnectionError | undefined;
    let attemptsMade = 0;
    // The retry line announces an attempt before its wait; when the deadline ends during that wait, the attempt never runs.
    let announced = 0;
    const gaveUp = () => {
      const cut = announced > attemptsMade ? `: the deadline ended before attempt ${announced}` : "";
      if (retryLog && attempts > 1) process.stderr.write(`[openrig] Gave up after ${attemptsMade} attempt${attemptsMade === 1 ? "" : "s"} over ${Math.round((performance.now() - start) / 100) / 10}s${cut}; the last error follows.\n`);
    };
    try {
      const identity = await untilAborted(signal, () => this.identityFor());
      // OPENRIG_HEADERS_FILE's headers, read now so a renewed file applies at once. A file that can't be read fails the request,
      // as a host's headers_file does: it is never sent without the headers its owner configured. With them, a redirect isn't
      // followed, so they never reach another address. The reader refuses Authorization, Host, Content-* and X-OpenRig-*.
      const extra = this.extraHeaders();
      const headers = { ...(init.headers as Record<string, string> ?? {}), ...extra, ...options?.headers, ...identity };
      const redirect = this.headersFile ? redirectWithHeaders(extra, options?.redirect ?? "follow") : options?.redirect;
      const request = { ...init, headers, signal, ...(redirect ? { redirect } : {}) };
      const fetchImpl = budgetMs >= FETCH_HEADERS_TIMEOUT_MS ? this.longFetchImpl : this.fetchImpl;

      for (let attempt = 1; ; attempt++) {
        attemptsMade = attempt;
        if (remaining() <= 0) deadline.abort(deadlineError);
        signal.throwIfAborted();
        // Diagnostic health/status remains reachable even for a known foreign listener.
        if (path.split("?")[0] !== "/healthz") {
          await untilAborted(signal, () => this.assertLocalOwner(Math.min(1_000, remaining()), signal));
        }
        if (remaining() <= 0) deadline.abort(deadlineError);
        signal.throwIfAborted();
        const attemptMs = remaining();
        let receivedHeaders = false;
        try {
          return await this.fetchAttempt(fetchImpl, url, request, {
            timeoutMs: attemptMs,
            // The attempt gets whatever is left of the call's deadline, so its timer ends when the deadline does. Either
            // timer firing first, the person reads the deadline they asked for, not what was left when the attempt began.
            timeoutMessage: deadlineError.message,
            consumeResponse: async (response) => {
              receivedHeaders = true;
              await consumeResponse?.(response);
            },
          }, options?.suppressOriginWarning === true);
        } catch (err) {
          if (caller?.aborted || receivedHeaders || !(err instanceof DaemonConnectionError)) throw err;
          const retryable = !requestMayHaveArrived(err) || (read && (
            err instanceof DaemonTimeoutError || err.causeCode === "EHOSTUNREACH" || err.causeCode === "ENETUNREACH"
          ));
          // A port fetch refuses will be refused on every attempt: say so at once.
          if (!retryable || err.causeCode === FETCH_BAD_PORT) throw err;
          if (remaining() <= 0 || deadline.signal.aborted || attempt >= attempts) {
            gaveUp();
            throw err;
          }
          if (attempt >= attempts) throw err;
          lastError = err;
          // Spread attempts across the full window so callers don't hit the accept queue in lockstep.
          const windowMs = Math.min(policy.retryCapMs, policy.retryBaseMs * 2 ** (attempt - 1));
          const waitMs = Math.max(0, Math.min(remaining(), Math.floor(Math.random() * windowMs)));
          announced = attempt + 1;
          if (retryLog) process.stderr.write(`[openrig] Daemon request retry: attempt ${attempt + 1}/${attempts}, waiting ${waitMs}ms.\n`);
          if (waitMs > 0) {
            let waitTimer: ReturnType<typeof setTimeout> | undefined;
            try {
              await untilAborted(signal, () => new Promise<void>(resolve => { waitTimer = setTimeout(resolve, waitMs); }));
            } finally {
              clearTimeout(waitTimer);
            }
          }
        }
      }
    } catch (err) {
      if (lastError && signal.aborted && err === signal.reason) {
        if (!caller?.aborted) gaveUp();
        throw lastError;
      }
      if (err instanceof FetchTimeoutError) throw new DaemonTimeoutError(`The OpenRig daemon at ${this.baseUrl} did not respond in time: ${err.message}`);
      if (caller?.aborted && err === caller.reason) {
        throw new DaemonConnectionError(`Cannot connect to the OpenRig daemon at ${this.baseUrl}: ${String(err)}`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  // `options` stays the fourth argument (a test spies on this method and reads it there); the flag follows it and defaults
  // to the old behaviour, so a caller that doesn't pass it is unchanged.
  private async fetchAttempt(fetchImpl: typeof fetch, url: string, init: RequestInit, options: Parameters<typeof fetchWithTimeout>[3], quietOrigin = false): Promise<Response> {
    let responseStatus: number | undefined;
    try {
      const response = await fetchWithTimeout(
        fetchImpl,
        url,
        init,
        {
          ...options,
          consumeResponse: async (response) => {
            responseStatus = response.status;
            await options.consumeResponse?.(response);
          },
        },
      );
      init.signal?.throwIfAborted();
      // A node-aware local daemon names the caller at its effect, for the rest of this call's scopes and reply.
      const acting = actingSeat.getStore();
      const current = response.headers.get("X-OpenRig-Caller-Session");
      const sentNode = new Headers(init.headers).get("X-OpenRig-Caller-Node");
      if (acting && this.callerNode() && sentNode === this.callerNode() && current) acting.seat = current;
      // A request that asked to be quiet neither prints the line nor uses it up: the next ordinary request still says it.
      if (response.ok && this.originUnknown && !quietOrigin) {
        console.error("Origin instance unknown: local durable identity is unavailable; delivery continues with origin-unknown provenance.");
        this.originUnknown = false;
      }
      return response;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Slow-response (a timed-out request) is a DISTINCT class from no-connect:
      // the daemon may be up but saturated. Surface it as a subclass so callers
      // still catch DaemonConnectionError, but the CLI can say "slow, not stopped".
      if (err instanceof FetchTimeoutError) {
        throw new DaemonTimeoutError(`The OpenRig daemon at ${this.baseUrl} did not respond in time: ${msg}`);
      }
      // Headers prove that the daemon received the request, but not that a write
      // finished. A dropped body must preserve unknown-outcome guidance.
      if (responseStatus !== undefined) throw new DaemonResponseError(responseStatus, "");
      // A redirect to a blocked port fails with the same cause, though the address given may have taken the request, so the
      // blocked-port diagnosis (not delivered) needs that address's own port to be the one fetch refuses.
      if (!init.signal?.aborted && isFetchBadPort(err) && await fetchRefusesPortOf(fetchImpl, url, init.signal)) {
        const port = new URL(url).port;
        throw new DaemonConnectionError(
          `Cannot connect to the OpenRig daemon at ${this.baseUrl}: port ${port} is one Node's fetch refuses to connect to; pick another port in OPENRIG_URL or daemon.port`,
          FETCH_BAD_PORT,
        );
      }
      const causeCode = init.signal?.aborted ? undefined : connectionErrorCode(err);
      throw new DaemonConnectionError(
        `Cannot connect to the OpenRig daemon at ${this.baseUrl}: ${msg}${causeCode && !msg.includes(causeCode) ? ` (${causeCode})` : ""}`,
        causeCode,
      );
    }
  }

  /** With OPENRIG_HEADERS_FILE's headers a redirect isn't followed: say so (an entrance redirecting is often asking for its
   *  credential again), rather than report an unreadable answer. */
  private redirected(status: number, headers?: Headers, body?: string): void {
    if (this.headersFile && status >= 300 && status < 400) {
      throw new DaemonConnectionError(`The OpenRig daemon at ${this.baseUrl} ${redirectNotFollowed(status)} (the entrance in front of it may need OPENRIG_HEADERS_FILE's credential renewed)`);
    }
    // A 401 the door marked, or one with no daemon-shaped body, came from the entrance, or may have: name it, never as the daemon
    // failing. Any other 401 is the daemon's own and goes to the caller as before, with the daemon's reason and repair.
    const door = headers?.has("x-openrig-front-door") === true;
    const refused = this.headersFile && (status !== 401 || door || !daemonRefusal(body)) ? refusedBy(door, body, status) : undefined;
    if (refused) {
      const message = `A request to the OpenRig daemon at ${this.baseUrl} was ${refused}`;
      // Only the exact expired-pass 403 identifies a definite refusal here; keep the existing 401 handling.
      if (status === 403) throw new DaemonHttpRefusalError(status, message);
      throw new DaemonConnectionError(message);
    }
  }

  private async requestJson<T>(path: string, init: RequestInit, options?: DaemonRequestOptions): Promise<DaemonResponse<T>> {
    let text = "";
    const res = await this.fetch(path, init, options, async (response) => {
      text = options?.maxResponseBytes !== undefined ? await readBoundedText(response, options.maxResponseBytes) : await response.text();
    });
    this.redirected(res.status, res.headers, text);
    // Read the raw body once, THEN parse — so a truncated / unparseable response
    // (a real symptom under daemon saturation) surfaces as a typed
    // DaemonResponseError carrying the status + a bounded snippet, instead of a
    // raw SyntaxError bubbling to a cryptic (json) or silent (human) CLI exit.
    // A well-formed non-2xx body still parses and returns {status,data}; 204 has none.
    if (res.status === 204) return { status: res.status, data: undefined as T, headers: res.headers };
    let data: T;
    try {
      data = JSON.parse(text) as T;
    } catch {
      throw new DaemonResponseError(res.status, text);
    }
    if (this.remoteTarget && unconfirmedAnswer(res.status, data)) throw new RemoteOutcomeUnconfirmedError(data);
    return { status: res.status, data, headers: res.headers };
  }

  private async requestText(path: string, init: RequestInit, options?: DaemonRequestOptions): Promise<DaemonResponse<string>> {
    let data = "";
    let headers: Headers | undefined;
    const res = await this.fetch(path, init, options, async (response) => {
      headers = response.headers;
      data = await response.text();
    });
    this.redirected(res.status, headers, data);
    if (this.remoteTarget && res.status === 202) {
      let parsed: unknown = null; try { parsed = JSON.parse(data); } catch { /* a text answer */ }
      if (unconfirmedAnswer(res.status, parsed)) throw new RemoteOutcomeUnconfirmedError(parsed);
    }
    return { status: res.status, data, headers };
  }
}
