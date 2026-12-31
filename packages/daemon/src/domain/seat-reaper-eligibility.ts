import { existsSync } from "node:fs";
import type Database from "better-sqlite3";
import { z } from "zod";
import type { NodeInventoryEntry } from "./types.js";
import type { SeatActivityService } from "./seat-activity-service.js";
import { isRosterReadyNotice } from "./roster-ready-notice.js";
import { isPoolAgent } from "./seat-standby.js";
import { SessionRegistry } from "./session-registry.js";
import { HOOK_BRIDGE_CHANNEL } from "./hook-bridge.js";
import { WAKE_INTENT_PREFIX, WATCHDOG_OCCURRENCE_PREFIX } from "./outbox-handler.js";

export type ReaperActivity = Pick<NonNullable<ReturnType<SeatActivityService["getSeatStateBySession"]>>,
  "activity" | "needsInput" | "backgroundWork" | "seq">;
export type ReapEligibility = ReturnType<typeof reapEligibility>;

const inboxRows = z.array(z.object({ qitem_id: z.string(), source_session: z.string() }));

/** `onDemand`: an on_demand seat sleeps once its work is done, so a row blocked on a dependency doesn't keep it awake (the
 *  answer or the dependency wakes it, as any new work does). Pending and in-progress rows still do. */
export function reapEligibility(db: Database.Database, seat: NodeInventoryEntry, activity: ReaperActivity | null, opts: { onDemand?: boolean } = {}) {
  const openStates = opts.onDemand ? "('pending','in-progress')" : "('pending','blocked','in-progress')";
  // Open work addressed to any name that reaches this seat blocks it, not only its canonical name: delivery and
  // the pool drain resolve a seat's logical address through the registry too, so a row sent to that alias is its inbox.
  const addresses = seat.canonicalSessionName ? new SessionRegistry(db).sessionAddresses(seat.canonicalSessionName) : [];
  const inbox = addresses.length === 0 ? 0 : inboxRows.parse(db.prepare(`SELECT qitem_id, source_session FROM queue_items
    WHERE destination_session IN (${addresses.map(() => "?").join(",")}) AND state IN ${openStates}`).all(...addresses))
    .filter(row => !isRosterReadyNotice(row)).length;
  // A plain message its hook bridge still owes the seat (accepted, queued for its next turn boundary or a typed fallback)
  // is work too: stopping the seat now would leave it to a fallback that finds the seat asleep, and it would be lost. A
  // queue wake or a watchdog retry isn't counted here: their own rows and rules carry them.
  const bridged = (db.prepare(`SELECT COUNT(*) AS n FROM outbox_entries WHERE delivery_state = 'sending'
      AND json_extract(guard_binding, '$.nodeId') = ? AND json_extract(guard_delivery, '$.channel') = ?
      AND json_extract(guard_delivery, '$.state') = 'queued'
      AND COALESCE(json_extract(guard_delivery, '$.queueWake'), 0) = 0 AND COALESCE(json_extract(guard_delivery, '$.automatic'), 0) = 0
      AND outbox_id NOT LIKE ? AND outbox_id NOT LIKE ?`)
    .get(seat.nodeId, HOOK_BRIDGE_CHANNEL, `${WAKE_INTENT_PREFIX}%`, `${WATCHDOG_OCCURRENCE_PREFIX}%`) as { n: number } | undefined)?.n ?? 0;
  const session = z.object({ id: z.string(), origin: z.string(), status: z.string(), resume_token: z.string().nullable(), restore_policy: z.enum(["resume_if_possible", "relaunch_fresh", "checkpoint_only"]).nullable() }).nullable()
    .parse(db.prepare("SELECT id,origin,status,resume_token,restore_policy FROM sessions WHERE node_id=? ORDER BY id DESC LIMIT 1").get(seat.nodeId) ?? null);
  const generation = z.object({ generation_uuid: z.string() }).nullable().parse(db.prepare(
    "SELECT generation_uuid FROM occupant_tenures WHERE node_id=? ORDER BY generation_ordinal DESC LIMIT 1").get(seat.nodeId) ?? null);
  const snapshot = {
    activity: activity?.activity ?? "unknown", needsInput: activity?.needsInput.count ?? null,
    backgroundWork: activity?.backgroundWork ?? null, inbox, bridged,
    restoreOutcome: seat.restoreOutcome, startupStatus: seat.startupStatus, runtime: seat.runtime,
    restorePolicy: seat.restorePolicy, lifecycleState: seat.lifecycleState, sessionStatus: session?.status ?? null,
    origin: session?.origin ?? null, generation: generation?.generation_uuid ?? null,
  };
  const eligible = activity?.activity === "idle-at-prompt" && activity.needsInput.count === 0 && !activity.backgroundWork
    && inbox === 0 && bridged === 0 && seat.runtime !== "terminal" && seat.nodeKind === "agent"
    && seat.restoreOutcome !== "awaiting-decision" && seat.startupStatus === "ready" && seat.lifecycleState === "running"
    && session?.origin === "launched" && session.status === "running" && !!generation && !!seat.canonicalSessionName
    && (seat.restorePolicy ?? session?.restore_policy ?? "resume_if_possible") === "resume_if_possible"
    // A built-in Pi seat has no resume token until Pi writes its conversation (#5224): there is nothing for the reap's
    // capture to match, and a stop would leave it waiting for a decision at its next start. Not a seat to reap yet. The
    // same holds while its stored token's file is gone, since the capture reads only a session file on disk.
    && (seat.runtime !== "pi" || (!!session?.resume_token && existsSync(session.resume_token)))
    && !isPoolAgent(db, seat.nodeId);
  return { eligible, snapshot, session, generation: generation?.generation_uuid ?? null, activitySeq: activity?.seq ?? 0 };
}

/** The runtimes whose input box the guard's composer reader can read (Claude's and Codex's prompts). A stop that would end
 *  a seat's agent waits for that box to read empty; on any other runtime (Pi, OMP and the rest) the box can't be read yet,
 *  so no input-box condition applies there, and a draft in it isn't protected until its prompt can be read. */
export const INPUT_BOX_RUNTIMES: ReadonlySet<string> = new Set(["claude-code", "codex"]);
export function inputBoxMustReadEmpty(runtime: string | null | undefined): boolean {
  return !!runtime && INPUT_BOX_RUNTIMES.has(runtime);
}
