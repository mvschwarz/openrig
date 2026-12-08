import type Database from "better-sqlite3";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { SEAT_POOL_POLICY_NAME } from "./policies/seat-pool.js";
import type { PolicyJob } from "./policies/types.js";
import type { RigRepository } from "./rig-repository.js";
import type { SeatPoolExecutor } from "./seat-pool-executor.js";
import { deriveCanonicalSessionName, parseSessionName, validateSessionName } from "./session-name.js";
import { serializePoolBlock, type SeatPoolSpec } from "./seat-pool-spec.js";
import { formatWatchdogRegistrationError } from "./watchdog-auto-registration.js";
import {
  WatchdogJobsError,
  type EnsureAutoRegistrationInput,
  type WatchdogJob,
  type WatchdogJobsRepository,
} from "./watchdog-jobs-repository.js";

// #3395 (Piece 1): registering the `seat-pool` watchdog job, one per model member that has a `pool` block.
//
// The job is armed only when the composed executor has both the comeback (`SeatPoolExecutor.comeback`) and the
// attempt-bound compensating stop (`SeatPoolExecutor.compensatingStop`): then the daemon hands the policy to the watchdog
// engine, the instantiator calls `armSeatPoolOnLaunch` on launch and re-apply, and daemon start runs
// `reconcileSeatPoolsAtStartup`. With either missing, no seat-pool job is registered and the missing one is named.
//
// The job's identity is the model's canonical session, with no generation, registered by `daemon@kernel`; the
// model's other canonical session names in the same rig are passed as aliases, as the idle-gate registration passes
// them. Its spec carries the model node id, which is how the job (and any replacement) finds the pool's agents, and
// the pool block it was ensured with.
//
// Which rows are the model's job: a row belongs to the model `seatPoolModelOfJob` finds for it, the one the executor
// acts on. A row whose model is this one counts under any target (a hand-registered job included); a row whose model is
// gone, sits in an archived rig (the generation a re-import of the same spec archived) or that names none is adopted
// through the model's canonical names, so a model deleted, or re-imported, under the same target gets its job back; a
// row that belongs to another live model is never adopted: its name is left out, and when it holds a name that also
// holds this model's job, or the model's own canonical name, nothing is registered and the conflict is reported. Daemon
// start reconciles only models of rigs that are not archived.
//
// Outcomes of the ensure:
//   - an `active` job is refreshed with the new spec and keeps running;
//   - a `stopped` job gets the new spec and stays stopped (an operator's stop is never undone here);
//   - only a `terminal` job, or no job, means one new job;
//   - on launch and re-apply, an ambiguous or invalid state is reported and no job is picked: nothing is registered or
//     retired; at daemon start, more than one active or stopped job goes through the repository's stopped-row-wins
//     resolver, which keeps one (a stopped job wins) and retires the others with a warning that names them.
// A node with no block never gets a job, and a stored block that can't be read leaves the job as it is.
// Stopping the job while the pool has agents is allowed: the agents stay plain members.

/** Who registers the job. */
export const SEAT_POOL_REGISTRAR = "daemon@kernel";

/** How often the job is evaluated once armed, in seconds. */
export const SEAT_POOL_INTERVAL_SECONDS = 60;

export interface SeatPoolRegistrationDeps {
  db: Database.Database;
  rigRepo: Pick<RigRepository, "getNodePool">;
  jobsRepo: WatchdogJobsRepository;
  /** Where the start loop reports a node it could not ensure; console.warn by default. */
  warn?: (message: string) => void;
}

/** The model member a job is for: its node, its canonical session and that session's aliases. */
export interface SeatPoolModel {
  nodeId: string;
  rigName: string;
  sessionName: string;
  aliases: string[];
}

export type SeatPoolEnsureResult =
  | { outcome: "active"; job: WatchdogJob }
  | { outcome: "stopped"; job: WatchdogJob }
  | { outcome: "registered"; job: WatchdogJob; replaced: "none" | "terminal" }
  | {
    outcome: "ambiguous";
    code: "auto_registration_ambiguous" | "auto_registration_state_invalid";
    message: string;
    details?: Record<string, unknown>;
  }
  /** Another live model's job holds the model's canonical session, or a name that also holds a job of this model: nothing is registered or adopted. */
  | { outcome: "conflict"; message: string; jobs: Array<{ jobId: string; modelNodeId: string }> }
  /** Daemon start only: the repository's start resolver could not finish for this target and has warned why. */
  | { outcome: "unresolved" };

/** Whether the composed executor carries both entry points the job needs, and which one is missing. */
export type SeatPoolArming =
  | { armed: true }
  | { armed: false; missing: Array<"comeback" | "compensating stop"> };

export type SeatPoolReconcileResult =
  | ({ nodeId: string } & SeatPoolEnsureResult)
  | { nodeId: string; outcome: "no_block" }
  | { nodeId: string; outcome: "unusable"; error: string }
  | { nodeId: string; outcome: "no_model_session" }
  | { nodeId: string; outcome: "failed"; message: string };

interface ModelRow {
  node_id: string;
  logical_id: string;
  pod_id: string | null;
  rig_name: string | null;
}

/** The model member's canonical session and aliases, or null when the node is gone or has no pod-aware name. */
export function resolveSeatPoolModel(db: Database.Database, nodeId: string): SeatPoolModel | null {
  const row = db.prepare(
    `SELECT n.id AS node_id, n.logical_id AS logical_id, n.pod_id AS pod_id, r.name AS rig_name
       FROM nodes n LEFT JOIN rigs r ON r.id = n.rig_id
      WHERE n.id = ?`,
  ).get(nodeId) as ModelRow | undefined;
  if (!row || row.rig_name === null || row.pod_id === null) return null;
  const dot = row.logical_id.indexOf(".");
  if (dot <= 0 || dot === row.logical_id.length - 1) return null;
  const sessionName = deriveCanonicalSessionName(row.logical_id.slice(0, dot), row.logical_id.slice(dot + 1), row.rig_name);
  if (!isCanonicalInRig(sessionName, row.rig_name)) return null;
  const recorded = db.prepare(
    `SELECT session_name FROM sessions WHERE node_id = ? ORDER BY created_at ASC, id ASC`,
  ).all(nodeId) as Array<{ session_name: string }>;
  const aliases = [...new Set([...recorded.map((r) => r.session_name), sessionName])]
    .filter((candidate) => isCanonicalInRig(candidate, row.rig_name!));
  return { nodeId: row.node_id, rigName: row.rig_name, sessionName, aliases };
}

/** The model a job acts for, or why it has none. */
export type SeatPoolJobModel =
  | { found: true; modelNodeId: string; rigId: string; model: SeatPoolModel }
  /** The job's spec names no model node; `modelNodeId` is the spec's value as written (null when absent). */
  | { found: false; modelNodeId: unknown; cause: "no_model_node_id" }
  | { found: false; modelNodeId: string; cause: "node_gone" | "no_canonical_session" };

/**
 * The model a seat-pool job acts for: the node named by its spec's `context.model_node_id`, resolved the way the
 * ensure resolves it (resolveSeatPoolModel). The executor finds the model only through this, never by reading the spec
 * or the job's target itself.
 */
export function seatPoolModelOfJob(db: Database.Database, job: Pick<PolicyJob, "context">): SeatPoolJobModel {
  const id = job.context["model_node_id"];
  if (typeof id !== "string" || id === "") return { found: false, modelNodeId: id ?? null, cause: "no_model_node_id" };
  const node = db.prepare(
    "SELECT n.rig_id AS rig_id, r.archived_at AS archived_at FROM nodes n LEFT JOIN rigs r ON r.id = n.rig_id WHERE n.id = ?",
  ).get(id) as { rig_id: string; archived_at: string | null } | undefined;
  // a model in an archived rig (a re-import archived its stopped generation) is gone for the job, as a deleted one
  if (!node || node.archived_at !== null) return { found: false, modelNodeId: id, cause: "node_gone" };
  const model = resolveSeatPoolModel(db, id);
  if (!model) return { found: false, modelNodeId: id, cause: "no_canonical_session" };
  return { found: true, modelNodeId: id, rigId: node.rig_id, model };
}

function isCanonicalInRig(sessionName: string, rigName: string): boolean {
  if (!validateSessionName(sessionName)) return false;
  const parsed = parseSessionName(sessionName);
  return parsed.kind === "canonical" && parsed.rig === rigName;
}

/**
 * The activation check: the job arms only when the executor has the comeback and the attempt-bound compensating stop,
 * each through its named entry point. The `stopSeat` port is not a signal: the drain already uses it.
 */
export function seatPoolArming(executor: Partial<Pick<SeatPoolExecutor, "comeback" | "compensatingStop">>): SeatPoolArming {
  const missing: Array<"comeback" | "compensating stop"> = [];
  if (typeof executor.comeback !== "function") missing.push("comeback");
  if (typeof executor.compensatingStop !== "function") missing.push("compensating stop");
  return missing.length === 0 ? { armed: true } : { armed: false, missing };
}

/** "seat pool not armed: <comeback | compensating stop> missing", the text the launch warning and the start log share. */
export function seatPoolNotArmedText(arming: Extract<SeatPoolArming, { armed: false }>): string {
  return `seat pool not armed: ${arming.missing.join(" and ")} missing`;
}

/** The `context:` block of a job's stored spec, or an empty one when the spec has none or can't be read. */
export function specContext(specYaml: string): Record<string, unknown> {
  try {
    const parsed = parseYaml(specYaml) as unknown;
    const context = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>)["context"] : undefined;
    return context && typeof context === "object" && !Array.isArray(context) ? context as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/**
 * The names the model's ensure looks under: its canonical names, less any held by an active or stopped job of another
 * live model, plus the targets of the active or stopped jobs whose model is this one. A job of another live model on
 * the model's own canonical session, or on a name that also holds a job of this model, is a conflict. A model in an
 * archived rig is not live: its job is adopted like the job of a deleted model.
 */
export function seatPoolJobNames(
  deps: Pick<SeatPoolRegistrationDeps, "db" | "jobsRepo">,
  model: SeatPoolModel,
): { names: string[] } | { conflict: Extract<SeatPoolEnsureResult, { outcome: "conflict" }> } {
  const rows = deps.jobsRepo.listAll().filter((job) =>
    job.policy === SEAT_POOL_POLICY_NAME && job.targetGeneration === null && (job.state === "active" || job.state === "stopped"));
  const foreign = new Map<string, Array<{ jobId: string; modelNodeId: string }>>();
  const own = new Set<string>();
  for (const row of rows) {
    const owner = seatPoolModelOfJob(deps.db, { context: specContext(row.specYaml) });
    if (owner.found && owner.modelNodeId !== model.nodeId) {
      foreign.set(row.targetSession, [...(foreign.get(row.targetSession) ?? []), { jobId: row.jobId, modelNodeId: owner.modelNodeId }]);
    } else if (owner.found) {
      own.add(row.targetSession);
    }
  }
  const blocked = [...new Set([model.sessionName, ...own])].filter((name) => foreign.has(name));
  if (blocked.length > 0) {
    return { conflict: {
      outcome: "conflict",
      jobs: blocked.flatMap((name) => foreign.get(name)!),
      message: `${blocked.flatMap((name) => foreign.get(name)!.map((job) => `seat-pool job ${job.jobId} on ${name} belongs to model node_id="${job.modelNodeId}"`)).join("; ")}; nothing registered or adopted`,
    } };
  }
  return { names: [...new Set([...model.aliases.filter((name) => !foreign.has(name)), ...own])] };
}

/** The ensure input for a model's job: its identity, cadence and spec. */
export function seatPoolJobInput(model: SeatPoolModel, spec: SeatPoolSpec): EnsureAutoRegistrationInput {
  return {
    policy: SEAT_POOL_POLICY_NAME,
    targetSession: model.sessionName,
    targetGenerationUuid: null,
    registeredBySession: SEAT_POOL_REGISTRAR,
    intervalSeconds: SEAT_POOL_INTERVAL_SECONDS,
    activeWakeIntervalSeconds: null,
    scanIntervalSeconds: null,
    specYaml: stringifyYaml({
      policy: SEAT_POOL_POLICY_NAME,
      target: { session: model.sessionName },
      context: { model_node_id: model.nodeId, pool: serializePoolBlock(spec) },
    }),
  };
}

export interface SeatPoolEnsureOptions {
  /** Daemon start: duplicates go through the repository's stopped-row-wins resolver, which warns here. */
  atStartup?: { warn: (message: string) => void };
}

/** Ensure one job for a model with a usable block. Throws only what is not an ambiguous or invalid job state. */
export function ensureSeatPoolJob(
  deps: Pick<SeatPoolRegistrationDeps, "db" | "jobsRepo">,
  model: SeatPoolModel,
  spec: SeatPoolSpec,
  opts: SeatPoolEnsureOptions = {},
): SeatPoolEnsureResult {
  const resolved = seatPoolJobNames(deps, model);
  if ("conflict" in resolved) return resolved.conflict;
  const { names } = resolved;
  const endedBefore = () => names.some((name) =>
    deps.jobsRepo.listExactTuple(SEAT_POOL_POLICY_NAME, name, null).some((row) => row.state === "terminal"));
  if (opts.atStartup) {
    let existed: boolean;
    try {
      existed = deps.jobsRepo.findAutoRegistration(SEAT_POOL_POLICY_NAME, model.sessionName, null, names) !== null;
    } catch {
      existed = true; // more than one row, or a row in a state the resolver reports: there was a job before
    }
    const ended = existed ? false : endedBefore();
    const job = deps.jobsRepo.ensureAutoRegistrationAtStartup(seatPoolJobInput(model, spec), opts.atStartup.warn, names);
    if (!job) return { outcome: "unresolved" };
    if (existed) return { outcome: job.state === "stopped" ? "stopped" : "active", job };
    return { outcome: "registered", job, replaced: ended ? "terminal" : "none" };
  }
  try {
    const before = deps.jobsRepo.findAutoRegistration(SEAT_POOL_POLICY_NAME, model.sessionName, null, names);
    const job = deps.jobsRepo.ensureAutoRegistration(seatPoolJobInput(model, spec), names);
    if (before) return { outcome: job.state === "stopped" ? "stopped" : "active", job };
    return { outcome: "registered", job, replaced: endedBefore() ? "terminal" : "none" };
  } catch (error) {
    if (
      error instanceof WatchdogJobsError
      && (error.code === "auto_registration_ambiguous" || error.code === "auto_registration_state_invalid")
    ) {
      return { outcome: "ambiguous", code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) };
    }
    throw error;
  }
}

/** Reconcile one model node to its stored block. A node with no block, or a block that can't be read, is left alone. */
export function reconcileSeatPoolNode(
  deps: SeatPoolRegistrationDeps,
  nodeId: string,
  opts: SeatPoolEnsureOptions = {},
): SeatPoolReconcileResult {
  const stored = deps.rigRepo.getNodePool(nodeId);
  if (stored === undefined) return { nodeId, outcome: "no_block" };
  if (!("spec" in stored)) return { nodeId, outcome: "unusable", error: stored.error };
  const model = resolveSeatPoolModel(deps.db, nodeId);
  if (!model) return { nodeId, outcome: "no_model_session" };
  return { nodeId, ...ensureSeatPoolJob(deps, model, stored.spec, opts) };
}

/**
 * The launch and re-apply arm for one node: null when the node has no block, or when its job is in place (a block that
 * can't be used gets no job, and the launch already reports it); otherwise the launch warning. Unarmed, a node with any
 * stored block gets no job and the warning names the missing entry point, as the daemon start log does. Never throws: a failure is the warning, and the next
 * re-apply or daemon start reconciles the node again.
 */
export function armSeatPoolOnLaunch(deps: SeatPoolRegistrationDeps, nodeId: string, arming: SeatPoolArming): string | null {
  const logicalId = () =>
    (deps.db.prepare("SELECT logical_id FROM nodes WHERE id = ?").get(nodeId) as { logical_id: string } | undefined)?.logical_id ?? nodeId;
  let result: SeatPoolReconcileResult;
  try {
    if (!arming.armed) {
      const stored = deps.rigRepo.getNodePool(nodeId);
      return stored !== undefined ? `${logicalId()}: ${seatPoolNotArmedText(arming)}` : null;
    }
    result = reconcileSeatPoolNode(deps, nodeId);
  } catch (error) {
    return `${logicalId()}: seat-pool job not ensured: ${formatWatchdogRegistrationError(error)}`;
  }
  switch (result.outcome) {
    case "no_model_session":
      return `${logicalId()}: pool block but no canonical pod member session; no seat-pool job ensured`;
    case "ambiguous":
      return `${logicalId()}: seat-pool job not ensured (${result.code}); no job picked: ${result.message}`
        + (result.details ? `; details=${JSON.stringify(result.details)}` : "");
    case "conflict":
      return `${logicalId()}: seat-pool job not ensured: ${result.message}`;
    default:
      return null;
  }
}

/**
 * The daemon-start loop: every node with a stored block in a rig that is not archived, one at a time, each in its own
 * try/catch, so one node that throws never stops the others. Duplicate jobs go through the repository's
 * stopped-row-wins resolver. A failure and a conflict are warned with the node and the reason; a job state the resolver
 * can't settle, by the resolver, with the target and the job ids.
 */
export function reconcileSeatPoolsAtStartup(deps: SeatPoolRegistrationDeps): SeatPoolReconcileResult[] {
  const warn = deps.warn ?? ((message: string) => console.warn(message));
  const nodes = deps.db.prepare(
    `SELECT n.id AS id FROM nodes n JOIN rigs r ON r.id = n.rig_id
      WHERE n.pool IS NOT NULL AND r.archived_at IS NULL
      ORDER BY r.name, n.logical_id, n.id`,
  ).all() as Array<{ id: string }>;
  const results: SeatPoolReconcileResult[] = [];
  for (const { id } of nodes) {
    let result: SeatPoolReconcileResult;
    try {
      result = reconcileSeatPoolNode(deps, id, { atStartup: { warn } });
    } catch (error) {
      result = { nodeId: id, outcome: "failed", message: formatWatchdogRegistrationError(error) };
    }
    if (result.outcome === "failed") {
      warn(`[seat-pool] daemon start could not ensure the seat-pool job for node_id="${id}" and continued: ${result.message}`);
    } else if (result.outcome === "no_model_session") {
      warn(`[seat-pool] node_id="${id}" has a pool block but no canonical pod member session; no seat-pool job ensured`);
    } else if (result.outcome === "conflict") {
      warn(`[seat-pool] node_id="${id}": ${result.message}`);
    }
    results.push(result);
  }
  return results;
}
