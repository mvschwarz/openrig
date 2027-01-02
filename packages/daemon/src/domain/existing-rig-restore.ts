// Restoring an existing rig from its latest restore-usable snapshot: what `rig up <rig> --existing`
// does (routes/up.ts), and what daemon start does for a kernel that a reboot left down (kernel-boot.ts).
// One copy, so the two cannot choose snapshots differently.

import { summarizeSnapshot, type SnapshotRepository } from "./snapshot-repository.js";
import type { SnapshotCapture } from "./snapshot-capture.js";
import { rollupRestoreRigResult, type RestoreOrchestrator } from "./restore-orchestrator.js";
import type { RigRepository } from "./rig-repository.js";
import type { RuntimeAdapter } from "./runtime-adapter.js";
import type Database from "better-sqlite3";
import type { SessionProbe } from "../adapters/tmux.js";
import type { RestoreSnapshotSelection, Snapshot } from "./types.js";
import { assessCurrentStateRehydrateEligibility, snapshotMatchesCurrentOccupants } from "./rehydrate-eligibility.js";
import { resolveActiveSnapshotSession } from "./active-occupant.js";
import { keepAliveIncidentAdopts } from "./keep-alive-supervisor.js";
import { SeatPoolSlotsRepository } from "./seat-pool-slots.js";
import { stopBeforeStart } from "./seat-stop-before-start.js";
import { restorableSeats, type InterruptedKernelRestore } from "./kernel-restore-recovery.js";
import { SessionRegistry } from "./session-registry.js";

/** What to do when an existing rig can't be restored as a whole: the same seats first (rig launch resumes each one's recorded
 *  conversation where its restore policy allows), and a fresh start only for a seat with none to resume and saved startup
 *  context. rig launch needs a usable snapshot too, so with none it says to take one first. Words only; nothing parses them. */
export function restoreRefusalNext(rig = "<rig>", opts: { noSnapshot?: boolean } = {}): string {
  return (opts.noSnapshot ? `rig launch needs a usable snapshot too: take one with rig snapshot ${rig}. Then bring` : "Bring")
    + ` each seat back with: rig launch ${rig} <seat>, one seat per command, which resumes its recorded conversation where its restore policy allows. `
    + "Start a seat fresh only when it has none to resume, and only if it has saved startup context (without it a fresh launch refuses): "
    + "rig seat launch <seat> --fresh --recap --reason \"<why>\"";
}

export interface ExistingRigRestoreDeps {
  rigRepo: RigRepository;
  snapshotRepo: SnapshotRepository;
  snapshotCapture: SnapshotCapture;
  restoreOrchestrator?: RestoreOrchestrator;
  runtimeAdapters?: Record<string, RuntimeAdapter>;
}

type Rig = NonNullable<ReturnType<RigRepository["getRig"]>>;

export type RestoreSnapshotChoice =
  | { ok: true; rig: Rig; snapshot: Snapshot | null; snapshotSelection: RestoreSnapshotSelection | undefined; staleSnapshot: boolean }
  | { ok: false; status: 404; body: { error: string; code: "rig_not_found" | "no_snapshot"; blockers?: unknown } };

/** L3b: prefers `auto-pre-down` when present but falls back to the latest manual snapshot whose
 *  structural metadata satisfies `RestoreOrchestrator.restore`'s pre-validation. A snapshot naming an
 *  older occupant is not used. `snapshot: null` means current DB state is eligible for rehydrate. */
export function chooseRestoreSnapshot(deps: ExistingRigRestoreDeps, rigId: string): RestoreSnapshotChoice {
  const rig = deps.rigRepo.getRig(rigId);
  if (!rig) {
    return { ok: false, status: 404, body: { error: `Rig ${rigId} not found`, code: "rig_not_found" } };
  }
  const automaticSelection = deps.snapshotRepo.selectRestoreUsable(rigId);
  let snapshot = automaticSelection.ok ? automaticSelection.snapshot : null;
  let snapshotSelection = automaticSelection.ok ? automaticSelection.selection : undefined;
  let staleSnapshot = false;
  if (snapshot && !snapshotMatchesCurrentOccupants(deps.snapshotRepo.db, rig, snapshot)) {
    snapshot = null;
    snapshotSelection = undefined;
    staleSnapshot = true;
  }
  if (!snapshot) {
    const eligibility = assessCurrentStateRehydrateEligibility(deps.snapshotRepo.db, rig);
    if (!eligibility.ok) {
      return {
        ok: false,
        status: 404,
        body: {
          error: `Rig exists but ${staleSnapshot ? "its selected restore snapshot does not match current occupant state" : "has no restore-usable snapshot"} and current DB state is insufficient for rehydrate. ${restoreRefusalNext(undefined, { noSnapshot: !staleSnapshot })}`,
          code: "no_snapshot",
          blockers: eligibility.blockers,
        },
      };
    }
  }
  return { ok: true, rig, snapshot, snapshotSelection, staleSnapshot };
}

/** Run the restore for a choice: capture current state as `auto-rehydrate` when no snapshot was usable,
 *  then restore from it. */
export async function runExistingRigRestore(
  deps: ExistingRigRestoreDeps,
  choice: Extract<RestoreSnapshotChoice, { ok: true }>,
  opts: {
    freshLogicalIds?: string[]; nonInterruptive?: boolean; exists: (path: string) => boolean;
    /** `rig up <rig> --existing --cwd <dir>`: launch every restored seat there, for this run only. */
    cwdOverride?: string;
    automatic?: boolean; interrupted?: InterruptedKernelRestore;
    onSnapshot?: (snapshotId: string) => void; onSessionLaunched?: (nodeId: string, sessionId: string) => void;
  },
) {
  let { snapshot, snapshotSelection } = choice;
  let capturedCurrentState = false;
  if (!snapshot) {
    snapshot = deps.snapshotCapture.captureSnapshot(choice.rig.rig.id, "auto-rehydrate");
    snapshotSelection = {
      ...summarizeSnapshot(snapshot),
      mode: "automatic",
      rationale: "automatic rehydrate captured current eligible state because no current-occupant snapshot was usable",
      newerUsableAlternative: null,
    };
    capturedCurrentState = true;
  }
  opts.onSnapshot?.(snapshot.id);
  if (!deps.restoreOrchestrator) {
    return { snapshot, capturedCurrentState, result: { ok: false as const, code: "restore_unavailable" as const, message: "Restore orchestrator not available" } };
  }
  const result = await deps.restoreOrchestrator.restore(snapshot.id, {
    adapters: deps.runtimeAdapters ?? {},
    fsOps: { exists: opts.exists },
    // OPR.0.3.4.2 — operation B opt-in seats from `rig up --existing --fresh`.
    freshLogicalIds: opts.freshLogicalIds,
    nonInterruptive: opts.nonInterruptive,
    ...(opts.cwdOverride ? { cwdOverride: opts.cwdOverride } : {}),
    snapshotSelection,
    onSessionLaunched: opts.onSessionLaunched,
    automatic: opts.automatic,
    interruptedKernelRestore: opts.interrupted,
    preserveStoppedInitial: !opts.automatic,
  });
  return { snapshot, capturedCurrentState, result };
}

/** Said in a response that reports daemon start's restore instead of running one of its own. */
export const JOINED_AUTOMATIC_RESTORE_WARNING =
  "Daemon start was already restoring this rig; this is that restore's outcome, and no second restore was started.";

export type ExistingRigRestoreOutcome =
  | { ok: false; choice: Extract<RestoreSnapshotChoice, { ok: false }> }
  | ({ ok: true; staleSnapshot: boolean } & Awaited<ReturnType<typeof runExistingRigRestore>>);

// Daemon start's unattended restore of each rig, per database: the latest attempt, kept after it
// returns. Requests that meet it coordinate with it (`joinAutomaticRestore`, `settleAutomaticRestore`)
// instead of colliding with its seat leases.
// `snapshotId` is the snapshot that restore runs from, known as soon as it has chosen or captured it.
// `launched` holds the session each seat's launch registered, recorded as its row is committed.
// `leftAlone` holds what each seat the restore leaves alone (external or unclaimed) held when it began (`seatHolds`).
type AutomaticRestore = {
  outcome: Promise<ExistingRigRestoreOutcome>;
  settled: ExistingRigRestoreOutcome | null;
  snapshotId: string | null;
  launched: Map<string, string>;
  leftAlone: Map<string, string>;
  hasSession?: (sessionName: string) => Promise<boolean>;
  probeSession?: (sessionName: string) => Promise<SessionProbe>;
};
const automaticRestores = new WeakMap<object, Map<string, AutomaticRestore>>();

function automaticRestore(db: Database.Database, rigId: string): AutomaticRestore | null {
  return automaticRestores.get(db)?.get(rigId) ?? null;
}

/** Wait for daemon start's restore of this rig, if one is running, to return. A stop then runs on
 *  what that restore left, under fresh leases, instead of failing on the seats it rebound. */
export async function settleAutomaticRestore(db: Database.Database, rigId: string): Promise<void> {
  const attempt = automaticRestore(db, rigId);
  if (attempt && !attempt.settled) await attempt.outcome.catch(() => undefined);
}

/** Whether daemon start's restore of this rig is still running (#2940: the keep_alive supervisor leaves the rig to it). */
export function automaticRestoreInProgress(db: Database.Database, rigId: string): boolean {
  const attempt = automaticRestore(db, rigId);
  return !!attempt && !attempt.settled;
}

/** Exact startup-owned occupant and operator target captured for one explicit replacement. */
export type AutomaticSeatReplacement = {
  nodeId: string; sessionId: string; resumeType: string | null; resumeToken: string | null;
  corrected: boolean;
};

/** Resolve explicit overrides before acquiring lifecycle leases. Merely editing a token never
 * invokes this: only an explicit restore/up asks to replace startup's exact occupant. */
export async function automaticRestoreOverrides(
  deps: Pick<ExistingRigRestoreDeps, "rigRepo" | "snapshotRepo">, rigId: string,
  opts?: { freshLogicalIds?: string[]; nonInterruptive?: boolean },
): Promise<{ replacements: AutomaticSeatReplacement[]; refusal?: string }> {
  const db = deps.snapshotRepo.db;
  const attempt = automaticRestore(db, rigId);
  const snapshot = attempt?.snapshotId ? deps.snapshotRepo.getSnapshot(attempt.snapshotId) : null;
  const rig = deps.rigRepo.getRig(rigId);
  if (!attempt || !snapshot || !rig) return { replacements: [] };
  const newest = (nodeId: string) => db.prepare(
    `SELECT id, resume_type AS resumeType, resume_token AS resumeToken, resume_provenance AS provenance
     FROM sessions WHERE node_id = ? AND status NOT IN ('superseded', 'exited') ORDER BY created_at DESC, id DESC LIMIT 1`,
  ).get(nodeId) as SeatRow | undefined;
  const requested = rig.nodes.flatMap(node => {
    const row = newest(node.id);
    const target = resolveActiveSnapshotSession(snapshot.data, node.id);
    const fresh = opts?.freshLogicalIds?.includes(node.logicalId) ?? false;
    const corrected = !opts?.freshLogicalIds?.length && row?.id === attempt.launched.get(node.id) && row?.provenance === "operator"
      && !!row.resumeToken && target.kind === "resolved"
      && (row.resumeType !== target.session.resumeType || row.resumeToken !== target.session.resumeToken);
    return fresh || corrected ? [{ nodeId: node.id, corrected, correction: corrected ? row : undefined }] : [];
  });
  // Never queue a lease behind a launch that will rebind that very lease's target.
  const completed = await attempt.outcome.then(() => true, () => false);
  if (!completed) return { replacements: [] };
  const stillLaunched = (nodeId: string, row: SeatRow | undefined) => !!row && row.id === attempt.launched.get(nodeId);
  if (opts?.nonInterruptive !== undefined && opts.nonInterruptive !== deps.rigRepo.getRigNonInterruptive(rigId)
    && rig.nodes.some(node => stillLaunched(node.id, newest(node.id)))) {
    return { replacements: [], refusal: "The running launch choice is unchanged. Stop the rig with 'rig down', then rerun with the requested non-interruptive choice." };
  }
  const replacements: AutomaticSeatReplacement[] = [];
  for (const request of requested) {
    const row = newest(request.nodeId);
    if (!stillLaunched(request.nodeId, row)) continue;
    if (request.correction && (request.correction.id !== row!.id || row!.provenance !== "operator"
      || row!.resumeType !== request.correction.resumeType || row!.resumeToken !== request.correction.resumeToken)) continue;
    replacements.push({ nodeId: request.nodeId, sessionId: row!.id, resumeType: row!.resumeType,
      resumeToken: row!.resumeToken, corrected: request.corrected });
  }
  return { replacements };
}

/** What a seat holds: its attachment and its newest session. */
function seatHolds(db: Database.Database, node: Rig["nodes"][number]): string {
  const newest = db.prepare("SELECT id, status FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1").get(node.id) as { id: string; status: string } | undefined;
  const { attachmentType, tmuxSession, externalSessionName } = node.binding ?? {};
  return JSON.stringify([attachmentType, tmuxSession, externalSessionName, newest?.id, newest?.status].map(value => value ?? null));
}

/** Whether every seat the attempt launched or leaves alone is still in the rig, and those it leaves alone hold what they
 *  held when it began. */
function attemptSeatsPresent(db: Database.Database, rig: Rig, attempt: AutomaticRestore): boolean {
  return [...attempt.launched.keys()].every(nodeId => rig.nodes.some(node => node.id === nodeId)) && [...attempt.leftAlone].every(([nodeId, held]) => {
    const node = rig.nodes.find(node => node.id === nodeId);
    return !!node && seatHolds(db, node) === held;
  });
}

type SeatRow = { id: string; resumeType: string | null; resumeToken: string | null; provenance: string | null };

/** Whether every seat still holds what the attempt left or is about to restore:
 *  - a seat the attempt has launched holds exactly that session, with no token yet, the snapshot's,
 *    or one its own launch reported (a resume that continued under a new id). An operator's
 *    correction to another token, or any other session, even one naming the same conversation, is
 *    not the attempt's;
 *  - a seat it has not launched still holds the session it is restoring, naming the snapshot's
 *    resume target, or, while the attempt runs, none: it stands the old session down before
 *    registering its own. A seat its result kept down for a stop before its first start holds none
 *    while that stop is in force (`keptDownStillHeld` checks the same occupant);
 *  - a seat it leaves alone holds exactly what it held when the attempt began. */
function seatsHeldByAttempt(db: Database.Database, rig: Rig, snapshot: Snapshot, attempt: AutomaticRestore, running: boolean,
  kept: readonly KeptDown[] = []): boolean {
  const newest = db.prepare(
    `SELECT id, resume_type AS resumeType, resume_token AS resumeToken, resume_provenance AS provenance FROM sessions
      WHERE node_id = ? AND status NOT IN ('superseded', 'exited')
      ORDER BY created_at DESC, id DESC LIMIT 1`,
  );
  return attemptSeatsPresent(db, rig, attempt) && rig.nodes.every((node) => {
    if (attempt.leftAlone.has(node.id)) return true;
    const row = newest.get(node.id) as SeatRow | undefined;
    const target = resolveActiveSnapshotSession(snapshot.data, node.id);
    const sameTarget = target.kind === "resolved" && !!row?.resumeToken
      && row.resumeType === (target.session.resumeType ?? null) && row.resumeToken === (target.session.resumeToken ?? null);
    const launched = attempt.launched.get(node.id);
    if (launched) return row?.id === launched && (!row.resumeToken || sameTarget || row.provenance !== "operator");
    if (!row) return running || (kept.some(k => k.nodeId === node.id && k.logicalId === node.logicalId) && stillStoppedBeforeStart(db, node.id));
    if (target.kind === "none") return !row.resumeToken;
    return sameTarget;
  });
}

type KeptDown = { nodeId: string; logicalId: string };

/** A seat kept down for its stop before its first start is still that seat while the stop is in force and no session of
 *  it is current: restore launches nothing for it, so a current session is someone else's start. A leftover shell that
 *  reconcile detached isn't current. A check that can't be read reads false. */
function stillStoppedBeforeStart(db: Database.Database, nodeId: string): boolean {
  try {
    return !!stopBeforeStart(db, nodeId) && !db.prepare(
      "SELECT 1 FROM sessions WHERE node_id = ? AND status NOT IN ('superseded', 'exited', 'detached') LIMIT 1",
    ).get(nodeId);
  } catch { return false; }
}

/** The agents an outcome's restore kept down, as its result names them. */
function keptDownOf(outcome: ExistingRigRestoreOutcome): KeptDown[] {
  return outcome.ok && outcome.result.ok ? outcome.result.result.keptDown ?? [] : [];
}

/** The exact-occupant counterpart of `seatsHeldByAttempt`'s not-launched clause, which only requires the same
 *  conversation: a kept-down agent must retain the captured session itself, its binding, and its drained slot.
 *  `stopped-during-check` is refused by `held(false)`'s exited-session filter, not this identity check.
 *  A slot or session that can't be read reads false. The statement is prepared once per join; every check reads anew. */
function keptDownStillHeld(db: Database.Database, node: Rig["nodes"][number], snapshot: Snapshot, newestStatement: Database.Statement | null): boolean {
  try {
    // A seat stopped before its first start: held while that stop is in force and nobody else has started it.
    if (stopBeforeStart(db, node.id)) return stillStoppedBeforeStart(db, node.id);
    if (!newestStatement || !new SeatPoolSlotsRepository(db).isDrainedPoolNode(node.id)) return false;
    const target = resolveActiveSnapshotSession(snapshot.data, node.id);
    const newest = newestStatement.get(node.id) as { id: string } | undefined;
    const saved = snapshot.data.nodes.find(saved => saved.id === node.id);
    return target.kind === "resolved" && newest?.id === target.session.id
      && (node.binding?.tmuxSession ?? null) === (saved?.binding?.tmuxSession ?? null);
  } catch { return false; }
}

/** Only the classified probe's positive absence proves a kept-down terminal is absent. The boolean presence view
 *  also returns false for an unavailable transport, which cannot establish absence. A seat stopped before its first
 *  start has no terminal OpenRig launched to probe; its stop still in force is what this check can say about it. */
async function keptDownTerminalAbsent(db: Database.Database, snapshot: Snapshot, nodeId: string, probeSession: AutomaticRestore["probeSession"]): Promise<boolean> {
  try { if (stopBeforeStart(db, nodeId)) return true; } catch { return false; }
  const target = resolveActiveSnapshotSession(snapshot.data, nodeId);
  if (target.kind !== "resolved" || !probeSession) return false;
  try { return (await probeSession(target.session.sessionName)).state === "absent"; }
  catch { return false; }
}

/** Launched terminals remain present; a pool agent this attempt kept down remains absent. The terminal of a seat it left
 *  alone, if any, isn't this attempt's.
 *  The synchronous ownership checks on either side of this await validate the retained seats. */
async function attemptTerminalsAsLeft(db: Database.Database, rig: Rig, snapshot: Snapshot, attempt: AutomaticRestore): Promise<boolean> {
  for (const node of rig.nodes) {
    if (attempt.leftAlone.has(node.id)) continue;
    const sessionId = attempt.launched.get(node.id);
    if (!sessionId) {
      if (!(await keptDownTerminalAbsent(db, snapshot, node.id, attempt.probeSession))) return false;
      continue;
    }
    if (!attempt.hasSession) continue;
    const row = sessionId
      ? db.prepare("SELECT session_name AS sessionName FROM sessions WHERE id = ?").get(sessionId) as { sessionName: string } | undefined
      : undefined;
    if (!row || !(await attempt.hasSession(row.sessionName))) return false;
  }
  return true;
}

/** Whether the finished attempt still owns its result: launched seats remain running and bound;
 *  only agents it explicitly kept down may remain unlaunched, with their original occupant and
 *  binding, still drained. Seats it left alone are `attemptSeatsPresent`'s to check; an external one makes the result
 *  partial, which is no shortfall of the attempt. Synchronous, so a caller can recheck after its last await. */
function attemptStillOwnsResult(db: Database.Database, rig: Rig, snapshot: Snapshot, attempt: AutomaticRestore, newestStatement: Database.Statement | null): boolean {
  const done = attempt.settled;
  if (!done?.ok || !done.result.ok) return false;
  const result = done.result.result;
  if (result.rigResult !== "fully_restored"
    && rollupRestoreRigResult(result.nodes.filter(node => node.status !== "left_attached")) !== "fully_restored") return false;
  return rig.nodes.every((node) => {
    if (attempt.leftAlone.has(node.id)) return true;
    const sessionId = attempt.launched.get(node.id);
    if (!sessionId) {
      return !!result.keptDown?.some(kept => kept.nodeId === node.id && kept.logicalId === node.logicalId)
        && keptDownStillHeld(db, node, snapshot, newestStatement);
    }
    const row = sessionId ? db.prepare(
      `SELECT s.status, s.session_name AS sessionName, b.tmux_session AS bound FROM sessions s
        LEFT JOIN bindings b ON b.node_id = s.node_id WHERE s.id = ?`,
    ).get(sessionId) as { status: string; sessionName: string; bound: string | null } | undefined : undefined;
    return !!row && row.status === "running" && row.bound === row.sessionName;
  });
}

/** The outcome of daemon start's restore of this rig, for a request that asks for the same restore
 *  (no --fresh seats, no non-interruptive choice, not a plan), or null when the request must take
 *  the ordinary path:
 *  - while that restore runs, the request waits for it, then gets its outcome if every seat still
 *    holds what it left (`seatsHeldByAttempt`) and every agent it kept down still is;
 *  - once it has returned, launched seats must still run their own sessions; agents the result
 *    explicitly kept down must still be drained with the same occupant and no terminal. A check that
 *    can't be answered never joins.
 *  Either way no second launch and no snapshot of its own. */
export async function joinAutomaticRestore(
  deps: Pick<ExistingRigRestoreDeps, "rigRepo" | "snapshotRepo">,
  rigId: string,
): Promise<ExistingRigRestoreOutcome | null> {
  const db = deps.snapshotRepo.db;
  const attempt = automaticRestore(db, rigId);
  const snapshot = attempt?.snapshotId ? deps.snapshotRepo.getSnapshot(attempt.snapshotId) : null;
  if (!attempt || !snapshot) return null;
  // Reuse the prepared statement, not its rows: ownership is read again after each awaited terminal check.
  let newestStatement: Database.Statement | null = null;
  try { newestStatement = db.prepare("SELECT id FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1"); }
  catch { /* The kept-down check reads false, as when its own prepare failed. */ }
  const rig = () => deps.rigRepo.getRig(rigId);
  const held = (running: boolean, kept: readonly KeptDown[] = []) => {
    const current = rig();
    return !!current && seatsHeldByAttempt(db, current, snapshot, attempt, running, kept);
  };
  if (!attempt.settled) {
    if (!held(true)) return null;
    const outcome = await attempt.outcome.catch(() => null);
    if (!outcome) return null;
    // An agent it kept down may have changed while the request waited: it must still be what the restore kept down.
    const kept = keptDownOf(outcome);
    if (!held(false, kept)) return null;
    const keptHeld = () => {
      const current = rig();
      return !!current && kept.every(k => {
        const node = current.nodes.find(node => node.id === k.nodeId && node.logicalId === k.logicalId);
        return !node || attempt.leftAlone.has(node.id) || keptDownStillHeld(db, node, snapshot, newestStatement);
      });
    };
    if (!keptHeld()) return null;
    for (const k of kept) if (!attempt.leftAlone.has(k.nodeId) && !(await keptDownTerminalAbsent(db, snapshot, k.nodeId, attempt.probeSession))) return null;
    // The terminal checks awaited: recheck.
    return held(false, kept) && keptHeld() ? outcome : null;
  }
  const settledKept = keptDownOf(attempt.settled);
  const current = rig();
  if (!current || !held(false, settledKept) || !attemptStillOwnsResult(db, current, snapshot, attempt, newestStatement)) return null;
  if (!(await attemptTerminalsAsLeft(db, current, snapshot, attempt))) return null;
  // The terminal check awaited: a stop or another occupant may have come meanwhile.
  const after = rig();
  return after && held(false, settledKept) && attemptStillOwnsResult(db, after, snapshot, attempt, newestStatement) ? attempt.settled : null;
}

/** Restore an existing rig with no operator present (daemon start bringing back a lost kernel) and
 *  reduce the outcome to the errors that kept it from restoring. A partial restore is not a
 *  failure: the seats' own status then decides ready or partial_ready. */
export function restoreExistingRigUnattended(
  deps: ExistingRigRestoreDeps & { tmuxAdapter?: { hasSession(name: string): Promise<boolean>; probeSession?(name: string): Promise<SessionProbe> } },
  rigId: string,
  exists: (path: string) => boolean,
  interrupted?: InterruptedKernelRestore,
): Promise<{ errors: string[] }> {
  const tmux = deps.tmuxAdapter;
  const probeSession = tmux?.probeSession?.bind(tmux);
  const entry: AutomaticRestore = {
    outcome: Promise.resolve(null as never), settled: null, snapshotId: null, launched: new Map(), leftAlone: new Map(),
    ...(tmux ? { hasSession: (name: string) => tmux.hasSession(name) } : {}),
    ...(probeSession ? { probeSession } : {}),
  };
  const outcome = (async (): Promise<ExistingRigRestoreOutcome> => {
    const current = deps.rigRepo.getRig(rigId);
    if (current) {
      const db = deps.snapshotRepo.db;
      const restored = new Set(restorableSeats(db, new SessionRegistry(db), current.nodes).map(node => node.id));
      for (const node of current.nodes) if (!restored.has(node.id)) entry.leftAlone.set(node.id, seatHolds(db, node));
    }
    const rig = interrupted && current;
    const selected = rig && deps.snapshotRepo.selectRestoreUsable(rigId, interrupted.snapshotId);
    if (interrupted && (!rig || !selected || !selected.ok)) {
      return { ok: false, choice: { ok: false, status: 404, body: {
        code: "no_snapshot", error: "The interrupted kernel restore's snapshot is unavailable.",
      } } };
    }
    const choice: RestoreSnapshotChoice = rig && selected?.ok
      ? { ok: true, rig, snapshot: selected.snapshot, snapshotSelection: {
        ...selected.selection, mode: "automatic", rationale: "continuing the snapshot selected by the interrupted automatic kernel restore",
      }, staleSnapshot: false }
      : chooseRestoreSnapshot(deps, rigId);
    if (!choice.ok) return { ok: false, choice };
    const run = runExistingRigRestore(deps, choice, {
      exists, automatic: true, interrupted,
      onSnapshot: (id) => { entry.snapshotId = id; },
      onSessionLaunched: (nodeId, sessionId) => {
        entry.launched.set(nodeId, sessionId);
        // #2940: this restore isn't a person's start, so a keep_alive incident on the seat carries on.
        keepAliveIncidentAdopts(deps.snapshotRepo.db, nodeId, sessionId);
      },
    });
    return { ok: true, staleSnapshot: choice.staleSnapshot, ...await run };
  })();
  entry.outcome = outcome;
  const db = deps.snapshotRepo.db;
  const attempts = automaticRestores.get(db) ?? new Map<string, AutomaticRestore>();
  automaticRestores.set(db, attempts);
  attempts.set(rigId, entry);
  outcome.then((done) => { entry.settled = done; }, () => { attempts.delete(rigId); });
  return outcome.then((done) => {
    if (!done.ok) return { errors: [done.choice.body.error] };
    const { result } = done;
    if (!result.ok) return { errors: [result.message] };
    const { rigResult, nodes } = result.result;
    if (rigResult !== "failed" && rigResult !== "not_attempted") return { errors: [] };
    const nodeErrors = nodes.filter((node) => node.error && node.status !== "left_attached").map((node) => `${node.logicalId}: ${node.error}`);
    return { errors: nodeErrors.length > 0 ? nodeErrors : [`restore ${rigResult}`] };
  });
}
