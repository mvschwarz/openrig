// A person's chosen conversation for one goal: the return route a goal row records when it's handed over with
// `rig queue create --return-route`, the successors its handoffs carry it to, and the escalations that deliver to it.
import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { isHumanSeatSessionRef, parseSessionName } from "./session-name.js";
import { getSelfHostId } from "./hosts/fanout-contract.js";
import { CONVERSATION_KEY_TAG_PREFIX } from "../conversation-key-surface.js";

/** How a row's return route was established:
 *  - `issued`: OpenRig issued it for this create (or earlier, to the conversation this create names by its key), and the
 *    caller's own identity is still the row's source;
 *  - `issued-actor`: OpenRig issued it for a caller with no identity, so it's also the row's declared source (claimed:v1);
 *  - `caller`: the caller's own identity (`self`);
 *  - `named`: an address the caller named;
 *  - `inherited`: the route of the routed work the creating seat holds (`inheritedReturnRoute`). */
export type ReturnRouteBasis = "issued" | "issued-actor" | "caller" | "named" | "inherited";
export const RETURN_ROUTE_BASES: readonly ReturnRouteBasis[] = ["issued", "issued-actor", "caller", "named", "inherited"];

export { issuedReturnAddress, RETURN_ROUTE_RIG } from "./issued-conversation-address.js";

/** A `conversation-key:` tag: the key of a person's own conversation (Claude Code or Codex), which only OpenRig writes,
 *  beside the address it issued that conversation. The routes keep it only from a client on this machine. */
export function isConversationKeyTag(tag: unknown): tag is string {
  return typeof tag === "string" && tag.startsWith(CONVERSATION_KEY_TAG_PREFIX);
}

/** The address OpenRig already issued the conversation a create names by its key (the `conversation-key:` tag that
 *  `rig queue create --return-route auto` and the MCP server's create record beside an issued address): the first one it
 *  was issued. So a conversation keeps one address however often it hands work over with `auto`, and its seats' prompts
 *  and its own wait read one route. Null when the create names no conversation, or several, when that conversation has no
 *  address yet, or when the record can't be read: the create then issues its own. */
export function conversationIssuedAddress(db: Database.Database, tags: unknown): string | null {
  if (!Array.isArray(tags)) return null;
  const keys = [...new Set(tags.filter((tag): tag is string => isConversationKeyTag(tag) && tag.length > CONVERSATION_KEY_TAG_PREFIX.length))];
  if (keys.length !== 1) return null;
  try {
    const row = db.prepare(`SELECT return_route FROM queue_items WHERE return_route_basis IN ('issued', 'issued-actor')
        AND EXISTS (SELECT 1 FROM json_each(queue_items.tags) WHERE value = ?) ORDER BY ts_created, rowid LIMIT 1`)
      .get(keys[0]) as { return_route: string | null } | undefined;
    const route = row?.return_route ?? null;
    return route && splitRoute(route).host === null && isRouteAddress(route) ? route : null;
  } catch { return null; }
}

export { isIssuedConversationAddress } from "./issued-conversation-address.js";

/** Every route note starts with this. They're delivery machinery, never someone picking the row up. */
export const RETURN_ROUTE_NOTE_PREFIX = "return-route ";
/** Recorded on the escalation a relay task carries, when an agent at the route claims that task: pickup only. */
export const RELAY_CLAIMED_PREFIX = `${RETURN_ROUTE_NOTE_PREFIX}relay-claimed`;
export const RELAY_TAG = "return-route-relay";
export const RELAY_FOR_PREFIX = "relay-for:";
export const RELAY_KEY_PREFIX = "relay-notification-key:";
/** The escalation and notification key of OpenRig's own relay task, read from its one `relay-for:` and one notification-key
 *  tag and checked against its id and source (isEpisodeRelay). Null for any other row, one that copies a relay's tags
 *  included. */
export function genuineRelayOf(row: { qitemId: string; sourceSession: string; tags?: string[] | null }, openRigSender: string):
  { escalationId: string; notificationKey: string } | null {
  const tags = row.tags ?? [];
  const escalations = tags.filter((tag) => tag.startsWith(RELAY_FOR_PREFIX));
  const keys = tags.filter((tag) => tag.startsWith(RELAY_KEY_PREFIX));
  if (!tags.includes(RELAY_TAG) || escalations.length !== 1 || keys.length !== 1) return null;
  const escalationId = escalations[0]!.slice(RELAY_FOR_PREFIX.length), notificationKey = keys[0]!.slice(RELAY_KEY_PREFIX.length);
  return isEpisodeRelay(row, escalationId, notificationKey, openRigSender) ? { escalationId, notificationKey } : null;
}

/** A prompt alert raised for routed work stuck at a seat's prompt (held by the seat, or waiting on it) names that row. */
export const PROMPT_ROUTED_WORK_PREFIX = "prompt-routed-work:";

/** One relay task per delivery episode: the id comes from the episode's notification key. */
export function relayTaskId(notificationKey: string): string {
  return `qitem-route-relay-${createHash("sha256").update(notificationKey).digest("hex").slice(0, 24)}`;
}

/** Whether a row is this episode's relay task: at the episode's relay id, from OpenRig, and tagged for this escalation and
 *  key. Any other row that happens to hold the id isn't the relay, and it's never treated as one. */
export function isEpisodeRelay(row: { qitemId: string; sourceSession: string; tags?: string[] | null } | null,
  escalationId: string, notificationKey: string, openRigSender: string): boolean {
  if (!row || row.qitemId !== relayTaskId(notificationKey) || row.sourceSession !== openRigSender) return false;
  const tags = row.tags ?? [];
  return tags.includes(RELAY_TAG) && tags.includes(`${RELAY_FOR_PREFIX}${escalationId}`) && tags.includes(`${RELAY_KEY_PREFIX}${notificationKey}`);
}

/** A seat named its own address as a create's route while it holds a person's conversation's work. The route stays as
 *  named, since that may be the person's choice; the create says whose it isn't (routes/queue.ts). */
export const RETURN_ROUTE_OWN_ADDRESS = "return_route_own_address";
export function ownAddressRouteMessage(own: string, personRoute: string): string {
  return `${own} is your own address: this work's questions and its seat's prompts come to you, not to ${personRoute}, the `
    + "person's conversation whose work you hold. If that was not their choice, coordinate with the receiver to retire this task before creating a replacement with "
    + `--return-route ${personRoute}: it keeps that route, and its result still comes back to you when its seat hands it back.`;
}

/** Said on a cross-host create or handoff whose return route couldn't go with it: the work goes, without the route. */
export const RETURN_ROUTE_NOT_CARRIED = "return_route_not_carried";
export const RETURN_ROUTE_NOT_CARRIED_TAG = "return-route-not-carried";
export function routeNotCarriedMessage(route: string): string {
  return `The return route ${route} wasn't carried: this daemon doesn't know its own host id, so the route couldn't say which ` +
    `host the conversation is on. The work went on without it, and its escalations there take that host's usual route.`;
}
/** Said on a create whose named or self return route is a registered person's address: the work goes, without the route. */
export function routeIsPersonMessage(route: string): string {
  return `The return route ${route} wasn't kept: it's a registered person's address, and a person is reached through the ` +
    `gateway, not a return route. The work went on without it, and its escalations take this host's usual route. For a ` +
    `return route, use auto or an agent conversation's address.`;
}

/** What kind of prompt a seat's activity reports: a choice (a selection menu, such as a usage-limit dialog), a permission
 *  prompt, or a kind it doesn't say. Read from the reason the activity already records; nothing new is probed. */
export type PromptKind = "choice" | "permission" | "unknown";
export function promptKindFromReason(reason: string | null | undefined): PromptKind {
  return reason === "selection_prompt" ? "choice" : reason === "permission_prompt" ? "permission" : "unknown";
}

/** A route's address, and the host it names when it was carried from another host (`member@rig@host`). */
export function splitRoute(route: string): { address: string; host: string | null } {
  const parts = route.split("@");
  return parts.length === 3 ? { address: `${parts[0]}@${parts[1]}`, host: parts[2]! } : { address: route, host: null };
}

/** A route's address when the conversation is on this host; null when it names another host, which this daemon doesn't
 *  deliver to. */
export function routeOnThisHost(route: string): string | null {
  const { address, host } = splitRoute(route);
  return host === null || host === getSelfHostId() ? address : null;
}

/** An agent conversation's queue address (member@rig, or member@rig@host carried from another host). A person's address
 *  isn't one: a person is reached through the gateway. */
export function isRouteAddress(value: string): boolean {
  if (value !== value.trim() || /\s/.test(value)) return false;
  const parts = value.split("@");
  if (parts.length === 3 && !parts[2]) return false;
  if (parts.length < 2 || parts.length > 3) return false;
  const { address } = splitRoute(value);
  return parseSessionName(address).kind === "canonical" && !isHumanSeatSessionRef(address);
}

export type RouteResolution =
  | { kind: "route"; route: string; anchors: string[] }
  | { kind: "conflict"; routes: string[]; anchors: string[] }
  | { kind: "none" };

/** All work in progress must name the same usable route. Unrouted and own-address rows count too: dropping them would
 *  attach another task's conversation to work whose context is unknown. This is not a relatedness test for a new create.
 *  Keep every supporting row for attribution, rather than choosing a newest task. */
export function currentWorkReturnRoute(db: Database.Database, holder: string): { route: string; rows: string[] } | null {
  try {
    const rows = db.prepare(`SELECT qitem_id, return_route FROM queue_items WHERE destination_session = ? AND state = 'in-progress'`)
      .all(holder) as Array<{ qitem_id: string; return_route: string | null }>;
    const route = rows[0]?.return_route;
    if (!route || !isRouteAddress(route) || routeOnThisHost(route) === holder
      || rows.some((row) => row.return_route !== route)) return null;
    return { route, rows: rows.map((row) => row.qitem_id) };
  } catch { return null; }
}

/** Ordinary seats inherit only from unambiguous work in progress. Conversations keep their distinct open-work reading:
 *  they need not claim the work returned to them, and their own address is the person's route. A task addressed to its
 *  local route gets none, so an escalation cannot loop back to itself. Foreign host qualification stays intact. */
export function inheritedReturnRoute(db: Database.Database, holder: string, destination: string, holderIsConversation: boolean): string | null {
  if (holderIsConversation) return heldWorkReturnRoute(db, holder, destination, true);
  const route = currentWorkReturnRoute(db, holder)?.route;
  if (!route) return null;
  const local = routeOnThisHost(route);
  return local !== null && local === (routeOnThisHost(destination) ?? destination) ? null : route;
}

/** The existing open-work reading for conversations and the advisory own-address note only. A note can point out a
 *  parked goal's route without making that goal the source of implicit inheritance for an ordinary seat. */
export function heldWorkReturnRoute(db: Database.Database, holder: string, destination: string, holderIsConversation: boolean): string | null {
  try {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('queue_items') WHERE name = 'return_route'").get()) return null;
    const open = db.prepare(`SELECT DISTINCT return_route, state = 'in-progress' AS working FROM queue_items WHERE destination_session = ?
        AND state IN ('pending','in-progress','blocked') AND return_route IS NOT NULL`).all(holder) as Array<{ return_route: string; working: number }>;
    const rows = holderIsConversation ? open : open.filter((row) => routeOnThisHost(row.return_route) !== holder);
    const held = [...new Set(rows.map((row) => row.return_route))];
    const working = [...new Set(rows.filter((row) => row.working).map((row) => row.return_route))];
    const route = held.length === 1 ? held[0]! : working.length === 1 ? working[0]! : null;
    if (route === null) return null;
    const local = routeOnThisHost(route);
    return local !== null && local === (routeOnThisHost(destination) ?? destination) ? null : route;
  } catch { return null; }
}

/** How long after a seat hands its routed work on its prompts still go to that work's route. */
export const HANDED_ON_ROUTE_MINUTES = 60;

/** A row its seat handed on: by a handoff (`handed-off`), or by handoff-and-complete (`done` with closure handed_off_to). */
export const HANDED_ON_STATE_SQL = "(state = 'handed-off' OR (state = 'done' AND closure_reason = 'handed_off_to'))";
export function isHandedOnRow(row: { state: string; closureReason?: string | null }): boolean {
  return row.state === "handed-off" || (row.state === "done" && row.closureReason === "handed_off_to");
}

/** The newest routed row a seat handed on within HANDED_ON_ROUTE_MINUTES, when it holds no open routed work and nothing in
 *  progress: a seat that just handed its work on (a builder to its reviewer, say) still works for that conversation, and its
 *  next prompt is about that work (in the 0.7.26 walk, one came 4 minutes after the handoff). A seat's prompt is about the work
 *  in its hands, so work it has claimed since, with a route or without, takes over. The native ask and the prompt alert's
 *  relay both read it. */
export function handedOnRoutedRow(db: Database.Database, seat: string, nowMs = Date.now()): { qitemId: string; route: string; minutes: number } | null {
  // Delivery's reading: a read error is no route, as it always was. The routing report uses the strict reading below.
  try {
    const row = handedOnRoutedRowStrict(db, seat, nowMs);
    return row ? { qitemId: row.qitemId, route: row.route, minutes: row.minutes } : null;
  } catch { return null; }
}

/** handedOnRoutedRow's reading with the same eligibility, for a report that must tell "no route" from "couldn't read":
 *  either read's error is thrown, never returned as null. It also carries the selected row's update time and rowid, so
 *  rows from several seats can be ordered newest first. */
export function handedOnRoutedRowStrict(db: Database.Database, seat: string, nowMs = Date.now()):
{ qitemId: string; route: string; minutes: number; tsUpdated: string; rowid: number } | null {
  if (db.prepare(`SELECT 1 FROM queue_items WHERE destination_session = ? AND (state = 'in-progress'
      OR (state IN ('pending','blocked') AND return_route IS NOT NULL)) LIMIT 1`).get(seat)) return null;
  const row = db.prepare(`SELECT qitem_id, return_route, ts_updated, rowid FROM queue_items WHERE destination_session = ?
      AND ${HANDED_ON_STATE_SQL} AND return_route IS NOT NULL ORDER BY ts_updated DESC, rowid DESC LIMIT 1`).get(seat) as
    { qitem_id: string; return_route: string; ts_updated: string; rowid: number } | undefined;
  if (!row || routeOnThisHost(row.return_route) === seat) return null;
  // The window is exact, as the wake ladder's cutoff is; only the reported minutes are rounded.
  const elapsedMs = nowMs - Date.parse(row.ts_updated);
  return Number.isFinite(elapsedMs) && elapsedMs >= 0 && elapsedMs <= HANDED_ON_ROUTE_MINUTES * 60_000
    ? { qitemId: row.qitem_id, route: row.return_route, minutes: Math.floor(elapsedMs / 60_000), tsUpdated: row.ts_updated, rowid: row.rowid }
    : null;
}

/** The open rows blocked on one row that carry a route: the work that waits on it. */
const WAITERS_SQL = "SELECT qitem_id, return_route FROM queue_items WHERE blocked_on = ? AND state = 'blocked' AND return_route IS NOT NULL";

/** The return route an escalation reaches through its actual work. It reads the rows the escalation concerns (itself, the rows
 *  its `recovery-for:` tags carry, and routed work stuck at the prompted seat), each by its own route or else by the routed
 *  rows blocked on it. No other row is read, so two conversations on one team stay distinct whatever else is open. Several
 *  distinct routes are a conflict, never a choice. */
export function resolveEscalationReturnRoute(db: Database.Database, row: { qitemId: string; tags?: string[] | null }): RouteResolution {
  try {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('queue_items') WHERE name = 'return_route'").get()) return { kind: "none" };
  } catch { return { kind: "none" }; }
  const concerned = [row.qitemId];
  for (const tag of row.tags ?? []) {
    if (typeof tag !== "string") continue;
    if (tag.startsWith("recovery-for:")) concerned.push(tag.slice("recovery-for:".length));
    if (tag.startsWith(PROMPT_ROUTED_WORK_PREFIX)) concerned.push(tag.slice(PROMPT_ROUTED_WORK_PREFIX.length));
  }
  const own = db.prepare("SELECT return_route FROM queue_items WHERE qitem_id = ?");
  const waiters = db.prepare(WAITERS_SQL);
  const routes = new Map<string, string[]>();
  const add = (route: string, anchor: string) => {
    if (!routes.has(route)) routes.set(route, []);
    if (!routes.get(route)!.includes(anchor)) routes.get(route)!.push(anchor);
  };
  for (const id of [...new Set(concerned)]) {
    const route = (own.get(id) as { return_route: string | null } | undefined)?.return_route;
    if (route) { add(route, id); continue; }
    for (const waiter of waiters.all(id) as Array<{ qitem_id: string; return_route: string }>) add(waiter.return_route, waiter.qitem_id);
  }
  if (routes.size === 0) return { kind: "none" };
  const anchors = [...new Set([...routes.values()].flat())];
  if (routes.size > 1) return { kind: "conflict", routes: [...routes.keys()].sort(), anchors };
  return { kind: "route", route: [...routes.keys()][0]!, anchors };
}
