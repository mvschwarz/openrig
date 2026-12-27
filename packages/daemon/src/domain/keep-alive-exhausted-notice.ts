import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { QueueRepository } from "./queue-repository.js";
import type { KeepAliveExhaustedIncident } from "./keep-alive-supervisor.js";
import { workflowHumanDestination } from "./workflow-human-destination.js";

/**
 * When a keep_alive seat's automatic recovery runs out (its attempts, or a launch that can't resume its original
 * conversation), the person gets one actionable Needs-you item: "stopped / recovery failed". It goes to the registered person
 * only, never to an agent: the seat that fell may be the very one that would receive it (the kernel Operator, the default
 * receiver). With no one registered yet nothing is sent; the supervisor offers it again on its next tick. One item per incident
 * (its id comes from the seat and the incident), and it closes itself when the incident ends.
 */
export const KEEP_ALIVE_EXHAUSTED_TAG = "keep-alive-exhausted";
const ACTOR = "keep-alive@system";
const OPEN = new Set(["pending", "in-progress", "blocked"]);

export function keepAliveExhaustedNoticeId(nodeId: string, incidentId: string): string {
  return `qitem-keep-alive-exhausted-${createHash("sha256").update(`${nodeId}\0${incidentId}`).digest("hex").slice(0, 20)}`;
}

/** The seat's address as people use it: its newest session's name, else `<pod>-<member>@<rig>`. */
function seatName(db: Database.Database, nodeId: string, logicalId: string, rigId: string): { seat: string; rig: string } {
  const rig = (db.prepare("SELECT name FROM rigs WHERE id = ?").get(rigId) as { name: string } | undefined)?.name ?? rigId;
  const session = db.prepare("SELECT session_name FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(nodeId) as { session_name: string } | undefined;
  return { seat: session?.session_name ?? `${logicalId.replace(".", "-")}@${rig}`, rig };
}

/** Records the item once. Returns its id, or null when there's no registered person to tell yet. */
export async function reportKeepAliveExhausted(
  db: Database.Database,
  queue: Pick<QueueRepository, "getById" | "create" | "acceptsDestination">,
  incident: KeepAliveExhaustedIncident,
  opts: { person?: () => string } = {},
): Promise<string | null> {
  const qitemId = keepAliveExhaustedNoticeId(incident.nodeId, incident.incidentId);
  if (queue.getById(qitemId)) return qitemId;
  let person: string;
  try { person = (opts.person ?? (() => workflowHumanDestination()))(); } catch { return null; }
  if (!queue.acceptsDestination(person)) return null;
  const { seat } = seatName(db, incident.nodeId, incident.logicalId, incident.rigId);
  const tried = `${incident.attempts} attempt${incident.attempts === 1 ? "" : "s"}`;
  await queue.create({
    qitemId, sourceSession: ACTOR, destinationSession: person, wakeTrigger: "openrig",
    tags: [KEEP_ALIVE_EXHAUSTED_TAG, `keep-alive-incident:${incident.incidentId}`],
    summary: `${seat}: stopped / recovery failed`,
    body: [
      `${seat} stopped, and OpenRig's automatic recovery didn't bring it back (${tried}${incident.lastError ? `; the last: ${incident.lastError}` : ""}).`,
      `OpenRig won't try again on its own, and it never starts it on a fresh conversation. Run rig seat status ${seat}: it shows the seat's state and the steps that bring it back on its own conversation.`,
      "This item closes itself when the seat is started or stopped. If you remove the seat, archive its rig or turn its keep_alive off instead, close this item yourself.",
    ].join("\n\n"),
  });
  return qitemId;
}

/** Closes the incident's item, if it's still open, when its incident ends. */
export function settleKeepAliveExhausted(
  queue: Pick<QueueRepository, "getById" | "update">,
  nodeId: string,
  incidentId: string,
): void {
  const qitemId = keepAliveExhaustedNoticeId(nodeId, incidentId);
  const row = queue.getById(qitemId);
  if (!row || !OPEN.has(row.state)) return;
  const note = "The seat was started or stopped, or came back and ran stable: this incident is over.";
  queue.update({ qitemId, actorSession: ACTOR, state: "done", closureReason: "no-follow-on", resolution: note, transitionNote: note });
}
