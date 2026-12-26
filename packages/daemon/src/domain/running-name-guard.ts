import type Database from "better-sqlite3";
import { isMissingTmuxServer, probeShowsNoServer, type SessionProbe } from "../adapters/tmux.js";
import { readCompleteProcessCensusNow, type ProcessTableCensus } from "./process-table.js";

/**
 * S5b (OPR.0.5.4.11) — the running-name guard, the FLOOR against duplicate rig
 * identity: `rig up` on a name whose rig is RUNNING must refuse before any
 * create/launch, because session addresses are name-keyed
 * (`{pod}-{member}@{rig}`) and a second running rig collides tmux names, queue
 * destinations, and transcripts while doubling seat launches on one namespace.
 *
 * RUNNING is derived exactly as the daemon already derives it — the rigs table
 * has no status column; a rig is running iff it has at least one sessions row
 * with status='running' (the classifier-lease liveness derivation,
 * startup.ts; the ps summary running-count uses the same predicate).
 *
 * Deliberately NOT here: global name uniqueness, stopped-generation reuse
 * semantics (plural-aware findRigsByName is load-bearing — a same-name rig
 * whose sessions are all non-running never trips this guard), any schema
 * change. The restore-vs-up name-reuse design is a 0.5.5 intake.
 */

export interface RunningRigIdentity {
  id: string;
  name: string;
  runningSessionCount: number;
}

export type RunningNameGuardVerdict =
  | { ok: true }
  | { ok: false; code: "rig_name_running"; message: string; runningRig: RunningRigIdentity };

export interface RunningNameGuardDeps {
  /** The repo's existing plural-aware name lookup (ORDER BY created_at). */
  findRigsByName(name: string): Array<{ id: string; name: string }>;
  /** Count of sessions rows with status='running' belonging to the rig's nodes. */
  countRunningSessions(rigId: string): number;
}

/** The one liveness read, shared by every caller: sessions joined through the
 *  rig's nodes, status='running' — the daemon's existing running-derivation. */
export function makeRunningSessionCounter(db: Database.Database): (rigId: string) => number {
  return (rigId: string): number => {
    const row = db.prepare(
      "SELECT COUNT(*) AS c FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE n.rig_id = ? AND s.status = 'running'",
    ).get(rigId) as { c: number };
    return row.c;
  };
}

/**
 * The ONE guard every instantiator create path calls before `createRig()`.
 * Returns ok when no same-name rig is running (including the all-stopped
 * generations case — reuse proceeds unchanged); otherwise a teaching refusal
 * naming the running rig, what was checked, that nothing was created or
 * launched, and the supported alternatives.
 */
export function checkRunningNameGuard(deps: RunningNameGuardDeps, name: string): RunningNameGuardVerdict {
  for (const rig of deps.findRigsByName(name)) {
    const runningSessionCount = deps.countRunningSessions(rig.id);
    if (runningSessionCount > 0) {
      return {
        ok: false,
        code: "rig_name_running",
        message:
          `A rig named "${name}" is already RUNNING: ${rig.id} with ${runningSessionCount} running session(s) ` +
          `(checked: existing rigs with this name for sessions in status 'running'). ` +
          `Nothing was created or launched. Alternatives: work with the running rig ` +
          `(rig ps --nodes / rig send), stop it first with 'rig down ${name}', ` +
          `or launch this spec under a different name.`,
        runningRig: { id: rig.id, name, runningSessionCount },
      };
    }
  }
  return { ok: true };
}

export type StoppedGenerationsVerdict =
  | { ok: true; rigIds: string[] }
  | { ok: false; rigId: string; reason: string };

/**
 * #141: before an explicit YAML import creates a replacement generation, find the unarchived same-name
 * generations it may archive. Each must have no running sessions (the guard above) and, for every
 * session name it has used, this daemon's tmux must report positive absence or, on the same socket the
 * launch uses, "no server running". Any other probe result is uncertainty, not absence. This is a
 * generation-management rule for the daemon's own tmux namespace, not proof that no process is alive.
 * `probe` is undefined when the adapter cannot probe; the caller then keeps its existing behavior.
 * With `startServer`, a missing socket file (a reboot's /tmp cleanup removes it) gets the keep_alive reconcile's answer:
 * when a fresh, complete process census (none hidden from this user, no hidepid on /proc) shows no tmux process at all,
 * server or client, start only an empty server on the launch socket and probe again for positive absence. A server that
 * only lost its socket keeps running seats, and an empty server beside it would "prove" them absent; a refused
 * connection may be a server in trouble. Both keep refusing.
 */
export async function confirmStoppedGenerations(
  db: Database.Database,
  unarchivedRigIds: string[],
  probe: (sessionName: string) => Promise<SessionProbe>,
  startServer?: () => Promise<{ ok: boolean }>,
  readProcessCensus: () => Promise<ProcessTableCensus | null> = readCompleteProcessCensusNow,
): Promise<StoppedGenerationsVerdict> {
  const running = makeRunningSessionCounter(db);
  const socketFileMissing = (probe: SessionProbe) =>
    probe.state === "transport_unavailable" && isMissingTmuxServer(probe) && /No such file or directory/.test(probe.cause);
  const noTmuxProcess = async () => {
    const census = await readProcessCensus().catch(() => null);
    return !!census && census.permissionHiddenPids.length === 0 && !census.rows.some((row) => /^tmux(?::|$)/.test(row.executableName));
  };
  for (const rigId of unarchivedRigIds) {
    if (running(rigId) > 0) return { ok: false, rigId, reason: "it has a running session" };
    const names = (db.prepare(`
      SELECT b.tmux_session AS name FROM bindings b JOIN nodes n ON n.id = b.node_id WHERE n.rig_id = ? AND b.tmux_session IS NOT NULL
      UNION SELECT s.session_name FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE n.rig_id = ?
    `).all(rigId, rigId) as Array<{ name: string }>).map((row) => row.name);
    for (const name of names) {
      let result: SessionProbe;
      try {
        result = await probe(name);
        if (startServer && socketFileMissing(result)
          && await noTmuxProcess() && (await startServer()).ok) {
          result = await probe(name);
        }
      } catch (err) {
        return { ok: false, rigId, reason: `tmux could not check session ${name}: ${(err as Error).message}` };
      }
      if (result.state === "absent") continue;
      if (probeShowsNoServer(result)) continue;
      return {
        ok: false,
        rigId,
        reason: result.state === "present"
          ? `tmux session ${name} still exists`
          : `tmux could not check session ${name}${result.cause ? `: ${result.cause}` : ""}`,
      };
    }
  }
  return { ok: true, rigIds: unarchivedRigIds };
}
