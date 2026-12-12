// typing_off: an operator's choice on this daemon's registry entry for a machine, `typing_off: [member@rig, …]`,
// that input this daemon relays to those seats isn't sent: terminal keys and text, and sends (plain, enveloped,
// dangerouslyInteract or typeWithoutChecking). It applies to every client of this daemon's relay, not to an authenticated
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
  return { typingOff: { seats: list as string[], enforcedBy: "this-relay",
    detail: "Input this daemon relays to these seats isn't sent. That machine isn't told and doesn't enforce it: its own terminal, and anything that calls its daemon directly (including rig send --host, rig broadcast --host and MCP rig_send with a host from this machine), keep full input." } };
}

/** Whether a resolved registry entry lists `session`, or any other name that machine knows the same seat by. */
export function listsSeat(host: object, session: string, names: readonly string[] = []): boolean {
  const list = (host as { typing_off?: unknown }).typing_off;
  return Array.isArray(list) && [session.trim(), ...names].some((name) => list.includes(name));
}
