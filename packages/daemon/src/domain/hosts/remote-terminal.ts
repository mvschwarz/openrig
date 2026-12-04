// Terminal: a seat's terminal on a registered (paired) machine, relayed by this daemon. The client's socket stays on this
// daemon; this daemon opens that machine's own /api/terminal/:session with the registry entry's bearer and passes frames
// both ways unchanged, so that machine's terminal broker, its input handling and its closes are the ones that decide.
// The bearer is resolved here at call time, as Talk's is (remote-talk.ts), and is never sent to the client.
import { loadHostRegistry, resolveHost, type HostRegistryLoadResult } from "./hosts-registry-reader.js";
import { resolveBearer } from "./remote-daemon-http.js";

/** How long the check of that machine's terminal route may take before it reads as unavailable. */
export const REMOTE_TERMINAL_CHECK_TIMEOUT_MS = 5_000;

/** Why a remote terminal didn't open, as a close a client can tell apart (4000-4999 are the application's own codes). */
export const REMOTE_TERMINAL_CLOSE = {
  /** No registered machine has that id. */
  "unknown-host": 4404,
  /** That machine didn't answer, or the link to it dropped. The only one a retry can help. */
  unavailable: 4503,
  /** That machine rejected the credential this daemon presented. That says nothing more about either side's configuration. */
  refused: 4403,
  /** This daemon's credential for that machine is missing or unreadable here (its registry entry's bearer_env or bearer_file). */
  credential: 4401,
  /** That machine is registered over ssh only: a terminal needs an http registry entry. */
  "ssh-only": 4409,
} as const;
export type RemoteTerminalWhy = keyof typeof REMOTE_TERMINAL_CLOSE;

export interface RemoteTerminalDeps {
  loadRegistry?: () => HostRegistryLoadResult;
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  readFile?: (path: string) => string;
  timeoutMs?: number;
}

export type RemoteTerminalReach =
  | { ok: true; socketUrl: string; token?: string }
  | { ok: false; why: RemoteTerminalWhy; detail: string };

/** Whether this daemon can open `session`'s terminal on registered machine `hostId`, and where. The registry's credential is
 *  presented and that machine's own terminal check decides: its route is asked first with a plain GET (never an upgrade),
 *  so a rejection reads as `refused` and silence as `unavailable` before any socket is opened. Nothing is refused here on
 *  a guess about either side's configuration. */
export async function remoteTerminalReach(hostId: string, session: string, deps: RemoteTerminalDeps = {}): Promise<RemoteTerminalReach> {
  const registry = (deps.loadRegistry ?? loadHostRegistry)();
  if (!registry.ok) return { ok: false, why: "unavailable", detail: `The host registry can't be read: ${registry.error}` };
  const resolved = resolveHost(registry.registry, hostId);
  if (!resolved.ok) return { ok: false, why: "unknown-host", detail: resolved.error };
  const host = resolved.host;
  if (host.transport !== "http") {
    return { ok: false, why: "ssh-only", detail: `Host '${hostId}' is registered over ssh. Its terminals need an http registry entry (url; bearer optional).` };
  }
  const bearer = resolveBearer(host, { env: deps.env, readFile: deps.readFile });
  if (!bearer.ok) return { ok: false, why: "credential", detail: bearer.detail };
  const route = new URL(`/api/terminal/${encodeURIComponent(session)}`, host.url);
  try {
    const res = await (deps.fetchImpl ?? fetch)(route, {
      headers: bearer.token ? { Authorization: `Bearer ${bearer.token}` } : {},
      signal: AbortSignal.timeout(deps.timeoutMs ?? REMOTE_TERMINAL_CHECK_TIMEOUT_MS),
    });
    await res.body?.cancel();
    if (res.status === 401 || res.status === 403) {
      return { ok: false, why: "refused", detail: `Host '${hostId}' rejected the credential this daemon presented for its terminals (HTTP ${res.status}).` };
    }
  } catch (error) {
    return { ok: false, why: "unavailable", detail: `Host '${hostId}' didn't answer at ${host.url} (${(error as Error).message.slice(0, 160)}).` };
  }
  route.protocol = route.protocol === "https:" ? "wss:" : "ws:";
  return { ok: true, socketUrl: route.href, ...(bearer.token ? { token: bearer.token } : {}) };
}
