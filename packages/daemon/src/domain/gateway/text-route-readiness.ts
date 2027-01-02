// What `rig gateway human show` reports for a person's urgent text route, beside their primary channel's readiness.
// A report only: nothing gates on it (the primary channel's readiness is unchanged and still the only one any delivery
// decision reads).

import type Database from "better-sqlite3";
import type { HumanFragment } from "./human-registry.js";
import { loadRelayProfiles } from "./relay-config.js";
import { readTextRoutesFile, textRouteBindingProblem, type TextRoute } from "./text-routes.js";
import { TextRouteStore } from "./text-route-store.js";

export interface TextRouteReadiness {
  configured: boolean;
  /** Why the route can't send (no route file entry is `configured: false` with no problem), or, when `indeterminate`,
   *  why the route's record couldn't be read. */
  problem?: string;
  route?: TextRoute;
  relayProfileReady?: boolean;
  /** The bridge saw the person's join phrase from their phone. */
  joinedAt: string | null;
  /** The person replied to the test text's code: texts go out only after this. */
  verifiedAt: string | null;
  /** When the newest text to this route was prepared (its reply code stored). */
  lastTextAt: string | null;
  /** When the text bridge last accepted a text for this route. Accepted by the bridge is custody only, never arrival. */
  lastAcceptedAt: string | null;
  /** Never measured: the daemon does no network I/O to the bridge except to deliver. */
  bridgeReachable: "not measured";
  /** Why the route's record (its join, verification and texts) couldn't be read, whatever the state: a null time above
   *  is then unknown, never "not yet" or "none". Absent when it was read. */
  recordUnread?: string;
  /** `indeterminate`: the route's record (its join, verification and texts) couldn't be read, so whether texts go isn't known. */
  state: "not-configured" | "paused" | "not-ready" | "awaiting-join" | "awaiting-reply" | "verified" | "indeterminate";
}

export function textRouteReadiness(home: string, db: Database.Database | undefined, person: HumanFragment, entities: readonly HumanFragment[]): TextRouteReadiness {
  const base = { joinedAt: null, verifiedAt: null, lastTextAt: null, lastAcceptedAt: null, bridgeReachable: "not measured" as const };
  const routes = readTextRoutesFile(home);
  if (!routes.ok) return { ...base, configured: false, problem: routes.error, state: "not-ready", recordUnread: "the text routes file couldn't be read" };
  const route = routes.file.routes[person.entityId];
  if (!route) return { ...base, configured: false, state: "not-configured" };
  const bindingProblem = textRouteBindingProblem(route, person);
  const profiles = loadRelayProfiles(home, { entities });
  const profile = profiles.ok ? profiles.get(route.connectorRef) : undefined;
  let verification = { joinedAt: null as string | null, verifiedAt: null as string | null };
  let lastTextAt: string | null = null;
  let lastAcceptedAt: string | null = null;
  let unread: string | undefined = db ? undefined : "no database was available to read";
  if (db) {
    try {
      const store = new TextRouteStore(db);
      verification = store.verification(person.entityId, route.connectorRef);
      lastTextAt = (db.prepare("SELECT MAX(created_at) AS at FROM text_reply_codes WHERE entity_id = ? AND connector_ref = ?")
        .get(person.entityId, route.connectorRef) as { at: string | null }).at;
      // A text's receipt is this person's own: its notification key is the key of a text they were sent on this route,
      // `<baseKey>#text:<connectorRef>`, matched whole (so phone-text never reads phone-text2's, and another person's text
      // on the same item never reads as theirs).
      lastAcceptedAt = (db.prepare(`SELECT MAX(t.ts) AS at FROM (
        SELECT qitem_id, ts, transition_note FROM queue_transitions
        UNION ALL SELECT qitem_id, ts, transition_note FROM queue_transitions_archive
      ) t WHERE t.transition_note LIKE 'relay-owner-notification-accepted %'
        AND EXISTS (SELECT 1 FROM text_reply_codes c WHERE c.entity_id = ? AND c.connector_ref = ? AND c.qitem_id = t.qitem_id
          AND c.notification_key IS NOT NULL
          AND instr(t.transition_note || ' ', ' notification_key=' || c.notification_key || '#text:' || c.connector_ref || ' ') > 0)`)
        .get(person.entityId, route.connectorRef) as { at: string | null }).at;
    } catch (error) {
      unread = error instanceof Error ? error.message : String(error);
    }
  }
  const problem = bindingProblem ?? (profile?.ready === false || !profile ? `relay profile '${route.connectorRef}' isn't ready (rig gateway connections)` : undefined);
  // A record that couldn't be read is unknown, never "not joined yet".
  const state: TextRouteReadiness["state"] = route.paused ? "paused" : problem ? "not-ready" : unread !== undefined ? "indeterminate"
    : !verification.joinedAt ? "awaiting-join" : !verification.verifiedAt ? "awaiting-reply" : "verified";
  const shown = problem ?? (unread !== undefined ? `the route's record couldn't be read (${unread})` : undefined);
  return { ...base, ...verification, lastTextAt, lastAcceptedAt, configured: true, route, relayProfileReady: profile?.ready ?? false,
    ...(shown ? { problem: shown } : {}), ...(unread !== undefined ? { recordUnread: unread } : {}), state };
}
