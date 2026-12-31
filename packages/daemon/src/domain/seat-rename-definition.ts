import type Database from "better-sqlite3";
import { PodRepository } from "./pod-repository.js";
import { RigRepository } from "./rig-repository.js";
import { reserveSeatStorage } from "./seat-storage-key.js";
import { renameDeclaredWatchdogTargets } from "./declared-watchdogs.js";
import { WatchdogJobsRepository } from "./watchdog-jobs-repository.js";
import { pinRenamedSlackSeat } from "./gateway/slack/seat-identity.js";
import { deriveCanonicalSessionName, tmuxRenamedSessionError, validateSessionComponents } from "./session-name.js";
import type { RigSpec } from "./types.js";
import { isEscalationTargetRef } from "./escalation-target-ref.js";

export function renameAddress(logicalId: string, rigName: string): { pod: string; member: string; session: string } {
  const parts = logicalId.split(".");
  if (parts.length !== 2 || parts.some(p => !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(p))) throw new Error("target must be pod.member on this rig");
  const [pod, member] = parts as [string, string];
  const errors = validateSessionComponents(pod, member, rigName);
  const session = deriveCanonicalSessionName(pod, member, rigName);
  const renamed = tmuxRenamedSessionError(session);
  if (errors.length || renamed) throw new Error(errors.join("; ") || renamed!);
  return { pod, member, session };
}

/** Change typed member/edge identities only. Author text, paths, environment and launch choices are not replacements. */
export function renamedRigSpec(spec: RigSpec, before: string, after: string): RigSpec {
  const out = structuredClone(spec);
  const fromPod = out.pods.find(p => before.startsWith(p.id + ".") && p.members.some(m => `${p.id}.${m.id}` === before));
  const selected = fromPod?.members.find(m => `${fromPod.id}.${m.id}` === before);
  const ref = (value: string) => value === before ? after : value;
  if (out.watchdogs) out.watchdogs = out.watchdogs.map(decl => ({ ...decl, target: ref(decl.target) }));
  out.edges = out.edges.map(e => ({ ...e, from: ref(e.from), to: ref(e.to) }));
  if (!fromPod || !selected) return out; // Another seat's partial launch recipe can hold only its own member.
  const { pod, member } = renameAddress(after, spec.name);
  let toPod = out.pods.find(p => p.id === pod);
  if (toPod && toPod.members.some(m => m.id === member && m !== selected)) throw new Error("target member exists in stored spec");
  if (toPod && toPod !== fromPod) {
    const defaults = (p: typeof fromPod) => JSON.stringify({ startup: p.startup, continuityPolicy: p.continuityPolicy, coldStart: p.coldStart });
    if (defaults(fromPod) !== defaults(toPod)) throw new Error("target pod has different startup or continuity defaults; rename would change behavior");
  }
  if (!toPod) {
    toPod = { ...structuredClone(fromPod), id: pod, members: [], edges: [] };
    out.pods.push(toPod);
  }
  // Edges touching the moved member become qualified cross-pod edges; unrelated local edges stay local.
  const touched = fromPod.edges.filter(e => e.from === selected.id || e.to === selected.id);
  fromPod.edges = fromPod.edges.filter(e => !touched.includes(e));
  for (const edge of touched) {
    const endpoint = (id: string) => id === selected.id ? after : isEscalationTargetRef(id) ? id : `${fromPod.id}.${id}`;
    const from = endpoint(edge.from), to = endpoint(edge.to);
    if (pod === fromPod.id) toPod.edges.push({ ...edge, from: from.slice(pod.length + 1), to: isEscalationTargetRef(edge.to) ? edge.to : to.slice(pod.length + 1) });
    else out.edges.push({ ...edge, from, to });
  }
  fromPod.members = fromPod.members.filter(m => m !== selected);
  toPod.members.push({ ...selected, id: member });
  out.pods = out.pods.filter(p => p.members.length > 0);
  // A cross-pod edge can become local when its moved endpoint joins the other endpoint's pod.
  out.edges = out.edges.filter(edge => {
    const localPod = out.pods.find(p => p.members.some(m => `${p.id}.${m.id}` === edge.from)
      && p.members.some(m => `${p.id}.${m.id}` === edge.to));
    if (!localPod) return true;
    localPod.edges.push({ ...edge, from: edge.from.slice(localPod.id.length + 1), to: edge.to.slice(localPod.id.length + 1) });
    return false;
  });
  return out;
}

/** Runs only inside the rename's identity transaction, with the old occupant stopped and the lifecycle lease held. */
export function renameSeatDefinition(db: Database.Database, nodeId: string, logicalId: string, sessionId: string): void {
  const repo = new RigRepository(db);
  const raw = db.prepare("SELECT * FROM nodes WHERE id=?").get(nodeId) as { rig_id: string; logical_id: string; pod_id: string | null } | undefined;
  if (!raw) throw new Error("rename node disappeared");
  const rig = repo.getRig(raw.rig_id);
  if (!rig) throw new Error("rename rig disappeared");
  const next = renameAddress(logicalId, rig.rig.name);
  const previous = (db.prepare("SELECT session_name FROM sessions WHERE id=? AND node_id=?").get(sessionId, nodeId) as
    { session_name: string } | undefined)?.session_name;
  if (!previous) throw new Error("rename session disappeared");
  pinRenamedSlackSeat(db, nodeId, previous);
  reserveSeatStorage(db, nodeId); // Before logical_id changes: every runtime keeps the same immutable placement.
  const pods = new PodRepository(db);
  const previousPod = raw.pod_id ? pods.getPod(raw.pod_id) : null;
  if (!previousPod) throw new Error("rename requires a pod-aware managed seat");
  const targetPod = pods.getPodByNamespace(raw.rig_id, next.pod) ?? pods.createPod(raw.rig_id, next.pod, previousPod.label,
    { summary: previousPod.summary ?? undefined, continuityPolicyJson: previousPod.continuityPolicyJson ?? undefined });
  // Every saved recipe keeps its other fields, including seat-private startup overrides and account references.
  for (const node of rig.nodes) {
    const recipe = repo.getNodeLaunchRecipe(node.id);
    if (!recipe) {
      if (node.id === nodeId) throw new Error("rename requires this seat's valid saved launch recipe");
      continue;
    }
    db.prepare("UPDATE nodes SET launch_recipe_json=? WHERE id=?")
      .run(JSON.stringify({ ...recipe, rigSpec: renamedRigSpec(recipe.rigSpec, raw.logical_id, logicalId) }), node.id);
  }
  db.prepare("UPDATE nodes SET logical_id=?,pod_id=? WHERE id=?").run(logicalId, targetPod.id, nodeId);
  // A session name is a current address, not a historical identity. Leaving older
  // registrations at the released name lets every name-based reader find this
  // node again. The release and rename ledgers retain the old address instead.
  const changed = db.prepare("UPDATE sessions SET session_name=? WHERE node_id=? AND session_name=?").run(next.session, nodeId, previous);
  if (changed.changes < 1) throw new Error("rename session changed");
  db.prepare("UPDATE bindings SET tmux_session=? WHERE node_id=? AND tmux_session IS NOT NULL").run(next.session, nodeId);
  // Node-ID edges already follow the seat. Full same-daemon escalation references retain their endpoint.
  db.prepare("UPDATE edges SET target_ref=? WHERE target_ref=? AND rig_id IN (SELECT id FROM rigs WHERE archived_at IS NULL)").run(next.session, previous);
  // The hub connection, credentials and hub-issued participant identity stay with the same node.
  db.prepare("UPDATE network_bindings SET local_session=? WHERE node_id=?").run(next.session, nodeId);
  renameDeclaredWatchdogTargets(raw.rig_id, raw.logical_id, logicalId, { rigRepo: repo, jobsRepo: new WatchdogJobsRepository(db) });
}
