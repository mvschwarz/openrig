// typing_off: an operator's choice on this daemon's registry entry for a machine, `typing_off: [member@rig, …]`,
// that input this daemon relays to those seats isn't sent: terminal keys and text, and sends and broadcasts (plain, enveloped,
// dangerouslyInteract or typeWithoutChecking), whichever way that machine is connected (it's called at an address, or it dials
// in and every request to it, the CLI's --host verbs included, goes through this daemon). It applies to every client of this daemon's relay, not to an authenticated
// identity. That machine isn't told and doesn't enforce it: its own terminal, its local users and anything that calls its
// daemon directly keep full input. Watching, capture, queue work with its ordinary wake, and actions on work items still pass.
import { loadHostRegistry, resolveHost, type HostRegistryLoadResult, type HttpHostEntry } from "./hosts-registry-reader.js";
import { remoteJsonRequest, type RemoteJsonDeps } from "./remote-daemon-http.js";

/** The line a viewer reads when its typing isn't sent (no code shown, input never echoed). */
export const TYPING_OFF_LINE = "[OpenRig: typing into this agent is off here. Nothing was sent.]";
/** The HTTP refusal's detail. `protected_target` stays the machine-readable code only. */
export const TYPING_OFF_DETAIL = "Typing into this agent is off here. Nothing was sent. Give it work through the queue instead.";

/** Whether `session` is on that machine's `typing_off` list, read from the registry now: so the supported update and a hand
 *  edit of hosts.yaml both apply to the next frame or send. Null when the registry can't be read or names no such machine:
 *  that is not a confirmed choice, and the relay's existing handling decides, as before. */
export function typingOffFor(hostId: string, session: string, loadRegistry: () => HostRegistryLoadResult = loadHostRegistry,
  names: readonly string[] = []): boolean | null {
  let loaded: HostRegistryLoadResult;
  try { loaded = loadRegistry(); } catch { return null; }
  if (!loaded.ok) return null;
  const resolved = resolveHost(loaded.registry, hostId);
  if (!resolved.ok) return null;
  return listsSeat(resolved.host, session, names);
}

/** A seat-name lookup's deadline. A slower answer is unknown, and unknown refuses nothing. */
export const SEAT_NAMES_TIMEOUT_MS = 5_000;

/** The requested seat as that machine's own seat status has it (GET /api/seat/status/:ref, which takes its tmux session or
 *  its address): the other names it knows the seat by, and the seat's rig and pod. Its transport delivers to one seat under
 *  either name, so the choice follows the seat, not the spelling a request uses. Null when that machine can't say (no
 *  answer, an error, a name it doesn't know or that matches two seats): not knowing refuses nothing. */
export async function seatOn(host: HttpHostEntry, session: string, deps: RemoteJsonDeps = {}):
  Promise<{ names: string[]; rig: string | null; pod: string | null } | null> {
  const asked = session.trim();
  let res: Awaited<ReturnType<typeof remoteJsonRequest>>;
  try {
    res = await remoteJsonRequest(host, `/api/seat/status/${encodeURIComponent(asked)}`, { method: "GET", timeoutMs: SEAT_NAMES_TIMEOUT_MS,
      fetchImpl: deps.fetchImpl, env: deps.env, readFile: deps.readFile });
  } catch { return null; }
  const seat = res.ok && res.payload && typeof res.payload === "object" ? res.payload as Record<string, unknown> : null;
  if (!seat) return null;
  const names: string[] = [];
  if (typeof seat.current_occupant === "string" && seat.current_occupant) names.push(seat.current_occupant);
  const rig = typeof seat.rig_name === "string" && seat.rig_name ? seat.rig_name : null;
  const logicalId = typeof seat.logical_id === "string" && seat.logical_id ? seat.logical_id : null;
  // The address as that machine's transport derives it (session-registry.ts senderAddress): every dot of the logical id a dash.
  if (logicalId && rig) names.push(`${logicalId.replaceAll(".", "-")}@${rig}`);
  // The pod as that machine's pod broadcast matches it (session-transport.ts resolveByPod): the logical id before its first dot.
  return { names: names.filter((name) => name !== asked), rig, pod: logicalId ? logicalId.split(".")[0]! : null };
}

/** The other names that machine knows the requested seat by (see seatOn); none when it can't say. */
export async function seatNamesOn(host: HttpHostEntry, session: string, deps: RemoteJsonDeps = {}): Promise<string[]> {
  return (await seatOn(host, session, deps))?.names ?? [];
}

/** The same lookup by host id, through this daemon's registry: none when the registry can't be read or the id names no
 *  http machine. */
export async function seatNamesFor(hostId: string, session: string, deps: RemoteJsonDeps & { loadRegistry?: () => HostRegistryLoadResult } = {}): Promise<string[]> {
  let loaded: HostRegistryLoadResult;
  try { loaded = (deps.loadRegistry ?? loadHostRegistry)(); } catch { return []; }
  if (!loaded.ok) return [];
  const resolved = resolveHost(loaded.registry, hostId);
  return resolved.ok && resolved.host.transport === "http" ? seatNamesOn(resolved.host, session, deps) : [];
}

/** GET /api/hosts' read-back: the configured seats and where the choice is enforced, which is this daemon's relay only.
 *  Nothing here claims that machine enforces it or that any deployment carries it. */
export function typingOffReadBack(host: object): { typingOff?: { seats: string[]; enforcedBy: "this-relay"; detail: string } } {
  const list = (host as { typing_off?: unknown }).typing_off;
  if (!Array.isArray(list) || list.length === 0) return {};
  // A machine that dials in has no address of its own: the CLI's --host verbs reach it through this daemon, so they're relayed.
  const dialsIn = (host as { transport?: unknown }).transport === "reverse";
  return { typingOff: { seats: list as string[], enforcedBy: "this-relay", detail: dialsIn
    ? "Input this daemon relays to these seats isn't sent, including rig send --host, rig broadcast --host and MCP rig_send with a host from this machine, since a machine that dials in is reached through this daemon. That machine isn't told and doesn't enforce it: its own terminal, and anything that calls its daemon directly, keep full input."
    : "Input this daemon relays to these seats isn't sent. That machine isn't told and doesn't enforce it: its own terminal, and anything that calls its daemon directly (including rig send --host, rig broadcast --host and MCP rig_send with a host from this machine), keep full input." } };
}

/** Whether a resolved registry entry lists `session`, or any other name that machine knows the same seat by. */
export function listsSeat(host: object, session: string, names: readonly string[] = []): boolean {
  const list = (host as { typing_off?: unknown }).typing_off;
  return Array.isArray(list) && [session.trim(), ...names].some((name) => list.includes(name));
}

// The checks below are the one place a relayed send or broadcast meets this choice, whichever entry relays it: Talk (this daemon's
// own transport routes) and the forwarder this daemon's clients reach a dial-home machine through (/api/hosts/<id>/via/<path>,
// which every CLI --host verb uses for such a machine).

/** Whether this relay's choice for that machine covers a send to `session`. The choice follows the seat: when the list names any
 *  seat and not this spelling, that machine is asked which other names it knows this seat by, since its transport delivers to
 *  the seat under each. Not knowing refuses nothing. */
export async function sendIsTypingOff(host: HttpHostEntry, session: string, deps: RemoteJsonDeps = {}): Promise<boolean> {
  if (!host.typing_off?.length) return false;
  return listsSeat(host, session) || listsSeat(host, session, await seatNamesOn(host, session, deps));
}

/** A relayed send's answer when its seat is listed: nothing is sent, and the text isn't echoed. */
export function typingOffSendRefusal(hostId: string, session: string): Record<string, unknown> {
  return { ok: false, host: hostId, session, sent: false, outcome: "refused", error: "protected_target", detail: TYPING_OFF_DETAIL };
}

/** A broadcast's target, as the broadcast route reads it: named seats, a pod (in a rig), a rig, or every seat on the machine. */
export type BroadcastTarget = { sessions: string[] } | { pod: string; rig?: string } | { rig: string } | { global: true };

/** The target a broadcast body names, read exactly as the broadcast route reads it, so the check judges the target that machine
 *  will resolve. */
export function broadcastTargetOf(body: { sessions?: string[]; pod?: string; rig?: string }): BroadcastTarget {
  return body.sessions && body.sessions.length > 0
    ? { sessions: body.sessions }
    : body.pod
      ? { pod: body.pod, rig: body.rig }
      : body.rig
        ? { rig: body.rig }
        : { global: true };
}

/** This relay's choice for a broadcast on that machine:
 *  - named seats on the list, by any name that machine knows them by, are left out, each reported as not sent, and the rest go;
 *  - a rig, pod or whole-machine broadcast that could reach a listed seat isn't sent at all, because that machine resolves
 *    the members and can't be told to skip one. The answer says so and names the way that works (name the seats).
 *  `send: false` carries the whole answer (nothing to forward); otherwise forward `target`, and add `leftOut` to the answer. */
export async function broadcastTypingOff(host: HttpHostEntry, hostId: string, spec: BroadcastTarget, deps: RemoteJsonDeps = {}):
  Promise<{ send: true; target: BroadcastTarget; leftOut: Array<Record<string, unknown>> } | { send: false; status: 200 | 403; body: Record<string, unknown> }> {
  const listed = host.typing_off ?? [];
  const base = { host: hostId };
  if ("sessions" in spec) {
    // As for a relayed send, the choice follows the seat: a name that isn't listed is looked up on that machine for the seat's
    // other names, and not knowing refuses nothing.
    const off = await Promise.all(spec.sessions.map(async (s) => listed.length > 0 && typeof s === "string"
      && (listsSeat(host, s) || listsSeat(host, s, await seatNamesOn(host, s, deps)))));
    const leftOut: Array<Record<string, unknown>> = [];
    const sessions = spec.sessions.filter((s, i) => { if (off[i]) leftOut.push(
      { ok: false, sessionName: s.trim(), sent: false, inputPhase: "not_reached", reason: "protected_target", error: TYPING_OFF_DETAIL }); return !off[i]; });
    if (sessions.length === 0) {
      return { send: false, status: 200, body: { ...base, total: leftOut.length, sent: 0, failed: leftOut.length, results: leftOut } };
    }
    return { send: true, target: { sessions }, leftOut };
  }
  // A whole-machine broadcast can reach every listed seat. A rig or pod broadcast reaches a listed seat in that rig or pod as
  // that machine's own seat status places it: a listed name isn't read as the seat's address just because it has an "@" (an
  // attached terminal's name can, while its seat is in another rig). When that machine can't place it, the listed name is
  // read as an ordinary address, pod-member@rig; a name that isn't one isn't counted, since not knowing refuses nothing.
  // An empty rig is no rig, as that machine's pod broadcast reads it (it then searches every rig).
  const rig = "rig" in spec && spec.rig ? spec.rig : undefined;
  const pod = "pod" in spec ? spec.pod : undefined;
  const inScope = async (seat: string): Promise<boolean> => {
    const known = await seatOn(host, seat, deps);
    if (known?.rig && (pod === undefined || known.pod)) {
      return (rig === undefined || known.rig === rig) && (pod === undefined || known.pod === pod);
    }
    const at = seat.lastIndexOf("@");
    if (at <= 0) return false;
    const member = seat.slice(0, at);
    return (rig === undefined || seat.slice(at + 1) === rig) && (pod === undefined || member === pod || member.startsWith(`${pod}-`));
  };
  const whole = rig === undefined && pod === undefined;
  const counted = whole ? [] : await Promise.all(listed.map(inScope));
  const reachable = whole ? listed : listed.filter((_, i) => counted[i]);
  if (reachable.length > 0) {
    const what = "pod" in spec ? `pod '${spec.pod}'${rig ? ` in rig '${rig}'` : ""}` : rig ? `rig '${rig}'` : "every seat";
    return { send: false, status: 403, body: { ok: false, ...base, total: 0, sent: 0, failed: 0, results: [], error: "protected_target",
      detail: `Nothing was sent to ${hostId}. Typing into ${reachable.join(", ")} is off here, and a broadcast to ${what} `
        + `on that machine can't leave ${reachable.length === 1 ? "it" : "them"} out. Send to the other seats by name instead.` } };
  }
  return { send: true, target: spec, leftOut: [] };
}

/** That machine's broadcast answer with the seats this relay left out added, each as not sent. */
export function withLeftOut(remote: Record<string, unknown> & { results: unknown[] }, leftOut: Array<Record<string, unknown>>): Record<string, unknown> {
  return { ...remote, total: Number(remote.total ?? remote.results.length) + leftOut.length,
    failed: Number(remote.failed ?? 0) + leftOut.length, results: [...remote.results, ...leftOut] };
}

/** Which relayed input a request to that machine's daemon is, by the path its transport routes match: the router reads the path
 *  without its query, decoded with decodeURI, exactly (no trailing slash dropped). `send` covers /send and /send-expected, which
 *  share one handler. Null for everything else, which this choice leaves alone. */
export function relayedInputOf(path: string): "send" | "broadcast" | null {
  const raw = path.split(/[?#]/, 1)[0] ?? "";
  let decoded = raw;
  try { decoded = decodeURI(raw); } catch { /* an undecodable path matches no route there either */ }
  if (decoded === "/api/transport/send" || decoded === "/api/transport/send-expected") return "send";
  return decoded === "/api/transport/broadcast" ? "broadcast" : null;
}

/** The seat a relayed seat command names (`POST /api/seat/command/<seat>`), read as that machine's router reads the path and then
 *  its parameter; null for any other path. A command of the `wake` type carries the caller's text to that seat as its input, so it
 *  meets the send check; a `cancel` carries no text, an action like a restart. */
export function relayedSeatCommandOf(path: string): string | null {
  const raw = path.split(/[?#]/, 1)[0] ?? "";
  let decoded: string;
  try { decoded = decodeURI(raw); } catch { return null; }
  const seat = /^\/api\/seat\/command\/([^/]+)$/.exec(decoded)?.[1];
  if (!seat) return null;
  try { return decodeURIComponent(seat); } catch { return seat; }
}
