import type Database from "better-sqlite3";
import { z } from "zod";
import type { RigSpec } from "./types.js";
import { lstartToMinTs } from "./codex-thread-id.js";

export function isPoolAgent(db: Database.Database, nodeId: string): boolean {
  return db.prepare("SELECT 1 FROM seat_pool_slots WHERE node_id = ? LIMIT 1").get(nodeId) !== undefined;
}

/** The daemon's standby stops, which keep the seat's pane identity for a resume: an idle seat reaped (`idle_reap`), and an
 *  on_demand seat put to sleep once its work was done (`work_done`). Both are the reaper's own, and any new work wakes either. */
export const STANDBY_STOP_REASONS = ["idle_reap", "work_done"] as const;
export type StandbyStopReason = (typeof STANDBY_STOP_REASONS)[number];
/** The same list as a SQL `IN (...)` body, for the queries that read a standby stop. */
export const STANDBY_REASONS_SQL = STANDBY_STOP_REASONS.map(reason => `'${reason}'`).join(", ");
export const isStandbyStopReason = (reason: string | null | undefined): reason is StandbyStopReason =>
  (STANDBY_STOP_REASONS as readonly string[]).includes(reason ?? "");

/** Attributed to a confirmed stop of the exact latest session, never to a reusable address. */
export function readStandbyStop(db: Database.Database, nodeId: string) {
  const row = db.prepare(`SELECT s.id AS sessionId, s.session_name AS session, b.tmux_pane AS pane,
      e.seq AS stopSeq, json_extract(e.payload, '$.standbyPane') AS identity
    FROM sessions s JOIN bindings b ON b.node_id = s.node_id AND b.tmux_session = s.session_name
    JOIN events e ON e.seq = (SELECT MAX(seq) FROM events WHERE node_id = s.node_id AND type = 'session.stopped')
    WHERE s.id = (SELECT id FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1)
      AND s.status = 'exited' AND s.intentionally_stopped = 1 AND s.stop_attempt IS NULL
      AND b.attachment_type = 'tmux' AND json_valid(e.payload)
      AND json_extract(e.payload, '$.sessionId') = s.id
      AND json_extract(e.payload, '$.operator') = 'daemon:seat-reaper'
      AND json_extract(e.payload, '$.reason') IN (${STANDBY_REASONS_SQL})`).get(nodeId);
  const result = z.object({ sessionId: z.string(), session: z.string(), pane: z.string(), stopSeq: z.number().int().positive(),
    identity: z.string().regex(/^\$\d+\|\d+\|\d+\|%\d+$/) }).safeParse(row);
  return result.success && result.data.identity.endsWith(`|${result.data.pane}`) ? { ...result.data, nodeId } : null;
}

export type StandbyStop = NonNullable<ReturnType<typeof readStandbyStop>>;

/** Whether a seat is on_demand in its saved launch recipe: the member's own flag, else its pod's. A seat with no recipe,
 *  or one no longer in it, isn't. */
export function onDemandInSpec(spec: RigSpec | null | undefined, logicalId: string | null | undefined): boolean {
  if (!spec || !logicalId) return false;
  const dot = logicalId.indexOf(".");
  const podId = dot > 0 ? logicalId.slice(0, dot) : logicalId;
  const memberId = dot > 0 ? logicalId.slice(dot + 1) : logicalId;
  const pod = spec.pods.find(p => p.id === podId);
  const member = pod?.members.find(m => m.id === memberId);
  return !!member && (member.onDemand ?? pod?.onDemand) === true;
}

/** The same, read straight from the node's stored recipe for the inventory: only a recipe that names onDemand is parsed. */
export function readSeatOnDemand(db: Database.Database, nodeId: string, logicalId: string | null | undefined): boolean {
  try {
    const row = db.prepare(`SELECT launch_recipe_json AS recipe FROM nodes WHERE id = ? AND launch_recipe_json LIKE '%"onDemand":true%'`)
      .get(nodeId) as { recipe: string } | undefined;
    if (!row) return false;
    const recipe = JSON.parse(row.recipe) as { rigSpec?: RigSpec };
    return onDemandInSpec(recipe.rigSpec, logicalId);
  } catch {
    return false;
  }
}

/** Positive evidence that the tmux server a standby stop kept its pane on has ended, read from the stop's own record of
 *  that server (its pid and start time, in `identity`): the process table reads, doesn't hide that pid, and shows no
 *  process with it, or only one started after the server did (the pid reused). False for anything else, a census that
 *  can't be read included: not evidence of an end. tmux's own "no server" or a missing socket isn't used: a server can
 *  outlive its socket. */
export async function standbyServerEnded(stop: Pick<StandbyStop, "identity">,
  census: () => Promise<import("./process-table.js").ProcessTableCensus | null>): Promise<boolean> {
  const [, pidText, startText] = stop.identity.split("|");
  const pid = Number(pidText), start = Number(startText);
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(start) || start <= 0) return false;
  const table = await census().catch(() => null);
  if (!table || table.permissionHiddenPids.includes(pid)) return false;
  const row = table.rows.find(r => r.pid === pid);
  if (!row) return true;
  const started = lstartToMinTs(row.startedAt);
  return started !== undefined && started > start;
}
