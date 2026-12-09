// STAGE (Root's O1, D1-D3): an operator's choice on this daemon's registry entry for a machine, `typing_off: [member@rig, …]`,
// that input this daemon relays to those seats isn't sent: terminal keys and text, and sends (plain, enveloped,
// dangerouslyInteract or typeWithoutChecking). It applies to every client of this daemon's relay, not to an authenticated
// identity. That machine isn't told and doesn't enforce it: its own terminal, its local users and anything that calls its
// daemon directly keep full input. Watching, capture, queue work with its ordinary wake, and actions on work items still pass.
import { loadHostRegistry, resolveHost, type HostRegistryLoadResult } from "./hosts-registry-reader.js";

/** The line a viewer reads when its typing isn't sent (program-ux's words; no code shown, input never echoed). */
export const TYPING_OFF_LINE = "[OpenRig: typing into this agent is off here. Nothing was sent.]";
/** The HTTP refusal's detail. `protected_target` stays the machine-readable code only. */
export const TYPING_OFF_DETAIL = "Typing into this agent is off here. Nothing was sent. Give it work through the queue instead.";

/** Whether `session` is on that machine's `typing_off` list, read from the registry now: so the supported update and a hand
 *  edit of hosts.yaml both apply to the next frame or send. Null when the registry can't be read or names no such machine:
 *  that is not a confirmed choice, and the relay's existing handling decides, as before. */
export function typingOffFor(hostId: string, session: string, loadRegistry: () => HostRegistryLoadResult = loadHostRegistry): boolean | null {
  let loaded: HostRegistryLoadResult;
  try { loaded = loadRegistry(); } catch { return null; }
  if (!loaded.ok) return null;
  const resolved = resolveHost(loaded.registry, hostId);
  if (!resolved.ok) return null;
  return listsSeat(resolved.host, session);
}

/** GET /api/hosts' read-back: the configured seats and where the choice is enforced, which is this daemon's relay only.
 *  Nothing here claims that machine enforces it or that any deployment carries it. */
export function typingOffReadBack(host: object): { typingOff?: { seats: string[]; enforcedBy: "this-relay"; detail: string } } {
  const list = (host as { typing_off?: unknown }).typing_off;
  if (!Array.isArray(list) || list.length === 0) return {};
  return { typingOff: { seats: list as string[], enforcedBy: "this-relay",
    detail: "Input this daemon relays to these seats isn't sent. That machine isn't told and doesn't enforce it: its own terminal, and anything that calls its daemon directly (including rig send --host from this machine's command line), keep full input." } };
}

/** Whether a resolved registry entry lists `session`. */
export function listsSeat(host: object, session: string): boolean {
  const list = (host as { typing_off?: unknown }).typing_off;
  return Array.isArray(list) && list.includes(session.trim());
}
