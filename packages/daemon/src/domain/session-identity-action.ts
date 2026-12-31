import type Database from "better-sqlite3";
import { withSeatNotesPointer } from "./seat-notes-pointer.js";
import type { RigSpecPod, RigSpecPodMember, StartupAction } from "./types.js";

export function buildSessionIdentityAction(input: {
  rigName: string;
  pod: Pick<RigSpecPod, "id" | "label">;
  member: Pick<RigSpecPodMember, "id" | "label">;
  runtime: string;
  sessionName: string;
  resolvedSpecName?: string | null;
}): StartupAction {
  const lines = [
    input.sessionName,
    "OpenRig session identity:",
    `- rig: ${input.rigName}`,
    `- pod: ${input.pod.id}`,
    `- pod_label: ${input.pod.label}`,
    `- member: ${input.member.id}`,
    input.member.label ? `- member_label: ${input.member.label}` : null,
    `- logical_id: ${input.pod.id}.${input.member.id}`,
    input.resolvedSpecName ? `- agent_spec: ${input.resolvedSpecName}` : null,
    `- runtime: ${input.runtime}`,
    `- session: ${input.sessionName}`,
    "This is your startup identity hint. For durable identity recovery after compaction, run:",
    "  rig whoami --json",
    "That command returns your full topology context: rig, pod, peers, edges, and transcript path.",
    "If its peersNote says some peers are not shown, rig whoami --json --all-peers lists them all.",
  ].filter((line): line is string => Boolean(line));

  return {
    type: "send_text",
    value: withSeatNotesPointer(lines.join("\n"), input),
    phase: "after_ready",
    appliesOn: ["fresh_start", "restore"],
    idempotent: true,
    builtin: "session_identity",
  };
}

/** Generated identity is current startup metadata, never authored snapshot content. A resumed conversation's
 * replay containment still decides whether any action is sent; this does not add an action to a native resume. */
export function currentSessionIdentityAction(db: Database.Database, nodeId: string, sessionName: string, runtime: string): StartupAction | null {
  const row = db.prepare(`SELECT n.logical_id,n.label,n.resolved_spec_name,r.name,p.namespace,p.label AS pod_label
    FROM nodes n JOIN rigs r ON r.id=n.rig_id JOIN pods p ON p.id=n.pod_id WHERE n.id=?`).get(nodeId) as
    { logical_id: string; label: string | null; resolved_spec_name: string | null; name: string; namespace: string; pod_label: string } | undefined;
  if (!row || !row.logical_id.startsWith(row.namespace + ".")) return null;
  return buildSessionIdentityAction({ rigName: row.name, pod: { id: row.namespace, label: row.pod_label },
    member: { id: row.logical_id.slice(row.namespace.length + 1), ...(row.label ? { label: row.label } : {}) },
    runtime, sessionName, resolvedSpecName: row.resolved_spec_name });
}
