// Terminal: a seat's terminal on a registered (paired) machine, relayed by this daemon. The client's socket stays on this
// daemon; this daemon opens that machine's own /api/terminal/:session with the registry entry's bearer and passes frames
// both ways unchanged, so that machine's terminal broker, its input handling and its closes are the ones that decide.
// The bearer is resolved here at call time, as Talk's is (remote-talk.ts), and is never sent to the client. Nothing here
// puts a credential, a registered URL or an exception's text into a result: a credential can sit in either.
import { loadHostRegistry, resolveHost, type HostRegistryLoadResult } from "./hosts-registry-reader.js";
import { resolveBearer } from "./remote-daemon-http.js";
import { readHostHeaders, redirectNotFollowed, redirectWithHeaders } from "./host-headers.js";

/** How long the check of that machine's terminal route may take before it reads as unavailable. */
export const REMOTE_TERMINAL_CHECK_TIMEOUT_MS = 5_000;
/** How long that machine may take to answer the terminal socket's upgrade once its check has answered. */
export const REMOTE_TERMINAL_OPEN_TIMEOUT_MS = 10_000;

/** Why a remote terminal didn't open, as a close a client can tell apart (4000-4999 are the application's own codes). */
export const REMOTE_TERMINAL_CLOSE = {
  /** No registered machine has that id. */
  "unknown-host": 4404,
  /** That machine is registered over ssh only: a terminal needs an http registry entry. */
  "ssh-only": 4409,
  /** This daemon's registry entry for that machine can't be used as written (its URL, or a credential that isn't a usable header value). */
  "invalid-entry": 4400,
  /** This daemon's credential for that machine is missing or unreadable here (its registry entry's bearer_env or bearer_file). */
  credential: 4401,
  /** That machine rejected the credential presented. That says nothing more about either side's configuration. */
  refused: 4403,
  /** No usable answer from that machine (no connection, a timeout, a server error), or the link dropped. A retry may help. */
  unavailable: 4503,
} as const;
export type RemoteTerminalWhy = keyof typeof REMOTE_TERMINAL_CLOSE;

export interface RemoteTerminalDeps {
  loadRegistry?: () => HostRegistryLoadResult;
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  readFile?: (path: string) => string;
  timeoutMs?: number;
  /** The upgrade's bound (REMOTE_TERMINAL_OPEN_TIMEOUT_MS when absent). */
  openTimeoutMs?: number;
  /** Opens that machine's terminal socket; absent, a real WebSocket (today's behaviour). The reverse channel passes one that opens
   *  it over the channel the machine dialed in on. */
  openSocket?: (url: string, headers: Record<string, string>) => WebSocket;
}

export type RemoteTerminalReach =
  | { ok: true; socketUrl: string; token?: string; headers?: Record<string, string> }
  | { ok: false; why: RemoteTerminalWhy; detail: string; open?: { socketUrl: string; token?: string; headers?: Record<string, string> } };

const fail = (why: RemoteTerminalWhy, detail: string, open?: { socketUrl: string; token?: string; headers?: Record<string, string> }): RemoteTerminalReach =>
  ({ ok: false, why, detail, ...(open ? { open } : {}) });

/** A bearer goes in an Authorization header, and the transport itself (undici, under Node's fetch and WebSocket) refuses to
 *  send a value holding any character outside tab, 0x20-0x7E and 0x80-0xFF: a line break, NUL or other control character, or
 *  one above U+00FF. Only that is named here, so a credential the transport does send (a space, a tab, a Latin-1 byte) still
 *  goes to that machine, whose own check decides. */
const transportRefusesHeader = (token: string): boolean => /[^\t\x20-\x7e\x80-\xff]/.test(token);

/** Whether this daemon can open `session`'s terminal on registered machine `hostId`, and where. The registry's credential is
 *  presented and that machine's own terminal check decides: its route is asked first with a plain GET (never an upgrade).
 *  Only a 401 or 403 reads as `refused`; no answer, a timeout or a server error reads as `unavailable`, which never stops the
 *  real attempt to open (the relay still tries). Nothing is refused on a guess about either side's configuration, and this
 *  never throws: every outcome, a malformed registry entry included, is a result. */
export async function remoteTerminalReach(hostId: string, session: string, deps: RemoteTerminalDeps = {}): Promise<RemoteTerminalReach> {
  try {
    const registry = (deps.loadRegistry ?? loadHostRegistry)();
    if (!registry.ok) return fail("unavailable", "The host registry can't be read.");
    const resolved = resolveHost(registry.registry, hostId);
    if (!resolved.ok) return fail("unknown-host", `No registered machine is named '${hostId}'.`);
    const host = resolved.host;
    if (host.transport !== "http") return fail("ssh-only", `Host '${hostId}' is registered over ssh; its terminals need an http registry entry.`);
    let route: URL;
    // The same join as the other remote calls (remote-daemon-http.ts), so a registered base path (a gateway's
    // https://gateway.example/rig-a) is kept and the terminal goes where every other remote route goes.
    try { route = new URL(`${host.url.replace(/\/$/, "")}/api/terminal/${encodeURIComponent(session)}`); } catch { route = new URL("invalid:"); }
    if ((route.protocol !== "http:" && route.protocol !== "https:") || route.username || route.password) {
      return fail("invalid-entry", `Host '${hostId}''s registry entry has a URL this daemon can't use (it needs http or https, with no user name or password in it).`);
    }
    const bearer = resolveBearer(host, { env: deps.env, readFile: deps.readFile });
    if (!bearer.ok) return fail("credential", `This daemon's credential for host '${hostId}' is missing or unreadable here.`);
    if (bearer.token !== undefined && transportRefusesHeader(bearer.token)) {
      return fail("invalid-entry", `This daemon's credential for host '${hostId}' can't be sent as a header value (it holds a line break, another control character, or a character above U+00FF).`);
    }
    // The host's own extra headers (headers_file) go on the check and the socket's handshake, to this host only.
    const extra = readHostHeaders(host, deps.readFile);
    if (!extra.ok) return fail("credential", `This daemon's extra headers for host '${hostId}' are missing or unreadable here.`);
    if (Object.values(extra.headers).some(transportRefusesHeader)) {
      return fail("invalid-entry", `A header in host '${hostId}''s headers file can't be sent as a header value (it holds a control character or a character above U+00FF).`);
    }
    const hasExtra = Object.keys(extra.headers).length > 0;
    // The same rule as the other requests to a host: a read headers file means no redirect is followed, even when nothing in it is
    // sent (a reverse host's file with no pass), so a door's redirect is reported rather than read as the terminal route.
    const redirect = redirectWithHeaders(extra.headers, undefined, !!host.headers_file);
    const socket = new URL(route.href);
    socket.protocol = route.protocol === "https:" ? "wss:" : "ws:";
    // Where the real attempt goes when this check has no usable answer: only a confirmed outcome stops it.
    const open = { socketUrl: socket.href, ...(bearer.token ? { token: bearer.token } : {}), ...(hasExtra ? { headers: extra.headers } : {}) };
    let status: number;
    try {
      const res = await (deps.fetchImpl ?? fetch)(route, {
        headers: { ...(bearer.token ? { Authorization: `Bearer ${bearer.token}` } : {}), ...extra.headers },
        // A redirect would carry the extra headers to the new address: it isn't followed. (The socket's handshake
        // doesn't follow one either.)
        ...(redirect ? { redirect } : {}),
        signal: AbortSignal.timeout(deps.timeoutMs ?? REMOTE_TERMINAL_CHECK_TIMEOUT_MS),
      });
      status = res.status;
      await res.body?.cancel().catch(() => {});
    } catch (error) {
      const timedOut = (error as Error)?.name === "TimeoutError" || (error as Error)?.name === "AbortError";
      return fail("unavailable", `Host '${hostId}' didn't answer${timedOut ? " in time" : ""}.`, open);
    }
    if (status === 401 || status === 403) return fail("refused", `Host '${hostId}' rejected the credential this daemon presented for its terminals (HTTP ${status}).`);
    if (redirect === "manual" && status >= 300 && status < 400) return fail("unavailable", `Host '${hostId}' ${redirectNotFollowed(status)}.`, open);
    if (status >= 500) return fail("unavailable", `Host '${hostId}' answered its terminal route with a server error (HTTP ${status}).`, open);
    return { ok: true, ...open };
  } catch {
    return fail("unavailable", `Host '${hostId}' couldn't be checked.`);
  }
}
