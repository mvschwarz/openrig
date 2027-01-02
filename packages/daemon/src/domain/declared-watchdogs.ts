import type Database from "better-sqlite3";
import { parse as parseYaml, parseDocument, stringify as stringifyYaml } from "yaml";
import type { RigRepository } from "./rig-repository.js";
import { deriveCanonicalSessionName } from "./session-name.js";
import type { RigSpecWatchdog } from "./types.js";
import type { WatchdogJob, WatchdogJobsRepository } from "./watchdog-jobs-repository.js";

// #4398: the jobs a rig's `watchdogs:` list declares. A job's identity is the rig's name and the declaration's id (a
// partial unique index keeps one active or stopped row per pair), so applying the spec again, a daemon restart or a
// retry finds the same job, with its history and timing. Jobs registered any other way are never read or changed here.
//
// - A target's start (first start, restore, seat start) ensures its declarations: one new job, or the existing one with
//   the declared interval and message. A stopped job stays stopped unless `rig down` stopped it.
// - A changed target or policy retires the old job and registers its replacement in one transaction; a person's stop
//   carries over to the replacement.
// - `rig down` stops the rig's active declared jobs with RIG_DOWN_STOP_REASON; only those resume.
// - Archive and delete retire the rig's active and rig-down jobs (terminal, history kept); a later generation of the
//   same rig name, or the unarchived rig, puts the same job back when its target starts. A person's stop is left as is.
// - `rig remove` of a member retires the rig's active and rig-down jobs that target it, as archive does; if the member
//   is added back, its next start puts the same job back.
// - An apply retires the jobs of declarations the new spec no longer has; a rolled-back apply puts them back as they were.

/** Who registers a declared job. `rig watchdog update` refuses the daemon's jobs, so they are edited through the spec. */
export const DECLARED_WATCHDOG_REGISTRAR = "daemon@kernel";
/** The stop reason `rig down` records; only a job stopped for this reason resumes when its target starts again. */
export const RIG_DOWN_STOP_REASON = "rig down";
export const DECLARED_RETIRED_REASONS = ["rig archived", "rig deleted", "member removed"] as const;
export type DeclaredRetiredReason = (typeof DECLARED_RETIRED_REASONS)[number];

export interface DeclaredWatchdogDeps {
  db: Database.Database;
  rigRepo: Pick<RigRepository, "getRig" | "getRigWatchdogs">;
  jobsRepo: WatchdogJobsRepository;
}

/** A job an apply retired, with the state and reason it had before. */
export interface RetiredDeclaredJob {
  jobId: string;
  retiredReason: string;
  state: WatchdogJob["state"];
  terminalReason: string | null;
}

export type DeclaredEnsureOutcome = "registered" | "updated" | "unchanged" | "resumed" | "kept_stopped" | "replaced" | "revived";

/** The job's spec: the declared policy, target and message, plus where it came from. */
export function declaredWatchdogSpecYaml(decl: RigSpecWatchdog, rigName: string, targetSession: string): string {
  return stringifyYaml({
    policy: decl.policy,
    target: { session: targetSession },
    message: decl.message,
    context: { declared_by: "rigspec", rig: rigName, declaration_id: decl.id, target_member: decl.target },
  });
}

/** The `pod.member` a declared job's spec names, or null when its spec doesn't. */
function declaredTargetMember(specYaml: string): string | null {
  try {
    const member = (parseYaml(specYaml) as { context?: { target_member?: unknown } } | null)?.context?.target_member;
    return typeof member === "string" ? member : null;
  } catch {
    return null;
  }
}

/** The canonical session a `pod.member` target has in a rig. */
export function declaredTargetSession(target: string, rigName: string): string {
  const dot = target.indexOf(".");
  return deriveCanonicalSessionName(target.slice(0, dot), target.slice(dot + 1), rigName);
}

/** Rename updates both the declaration producer and its live/stopped job metadata in the caller's identity transaction.
 * Historical terminal jobs and authored reminder text keep their original bytes. */
export function renameDeclaredWatchdogTargets(rigId: string, before: string, after: string, deps: {
  rigRepo: Pick<RigRepository, "getRigWatchdogs" | "setRigWatchdogs">;
  jobsRepo: WatchdogJobsRepository;
}): void {
  const stored = deps.rigRepo.getRigWatchdogs(rigId);
  if ("error" in stored) throw new Error(`Cannot rename stored watchdog declarations: ${stored.error}`);
  if (stored.list.some(decl => decl.target === before)) {
    deps.rigRepo.setRigWatchdogs(rigId, stored.list.map(decl => decl.target === before ? { ...decl, target: after } : decl));
  }
  for (const job of deps.jobsRepo.listDeclaredOwnedBy(rigId)) {
    if (job.state === "terminal") continue;
    const document = parseDocument(job.specYaml);
    if (document.errors.length) throw new Error(`Cannot rename declared watchdog ${job.jobId}: unreadable spec`);
    if (document.getIn(["context", "target_member"]) !== before) continue;
    document.setIn(["context", "target_member"], after);
    deps.jobsRepo.rewriteDeclared(job.jobId, document.toString(), job.intervalSeconds);
  }
}

export class DeclaredWatchdogs {
  constructor(private readonly deps: DeclaredWatchdogDeps) {}

  /** Whether a rig row exists and isn't archived. A job owned by any other rig may be taken over by a rig of its name. */
  private ownerIsLive(rigId: string | null): boolean {
    if (!rigId) return false;
    const row = this.deps.db.prepare("SELECT archived_at FROM rigs WHERE id = ?").get(rigId) as { archived_at: string | null } | undefined;
    return row !== undefined && row.archived_at === null;
  }

  /**
   * After a node's target started: ensure every declaration that targets it. Returns warnings; never throws, so a
   * launch is never failed by its watchdogs.
   */
  armForNode(rigId: string, nodeId: string): string[] {
    let rig: ReturnType<DeclaredWatchdogDeps["rigRepo"]["getRig"]>;
    try {
      rig = this.deps.rigRepo.getRig(rigId);
    } catch (err) {
      return [`declared watchdogs not registered for rig ${rigId}: ${(err as Error).message}`];
    }
    const node = rig?.nodes.find((entry) => entry.id === nodeId);
    if (!rig || !node) return [];
    const stored = this.deps.rigRepo.getRigWatchdogs(rigId);
    if ("error" in stored) return [`${rig.rig.name}: declared watchdogs not registered: ${stored.error}`];
    const warnings: string[] = [];
    for (const decl of stored.list.filter((entry) => entry.target === node.logicalId)) {
      try {
        const result = this.ensure({ id: rig.rig.id, name: rig.rig.name }, decl);
        if ("conflict" in result) warnings.push(result.conflict);
      } catch (err) {
        warnings.push(`declared watchdog "${decl.id}" (${decl.target}) not registered: ${(err as Error).message}`);
      }
    }
    return warnings;
  }

  /** Ensure one declaration's job for a rig whose target has started. */
  ensure(rig: { id: string; name: string }, decl: RigSpecWatchdog): { outcome: DeclaredEnsureOutcome; job: WatchdogJob } | { conflict: string } {
    const { db, jobsRepo } = this.deps;
    return db.transaction(() => {
      const targetSession = declaredTargetSession(decl.target, rig.name);
      const specYaml = declaredWatchdogSpecYaml(decl, rig.name, targetSession);
      const rows = jobsRepo.listDeclared(rig.name).filter((row) => row.declarationId === decl.id);
      let current = rows.find((row) => row.state === "active" || row.state === "stopped") ?? null;
      if (current && current.declaredRigId !== rig.id && this.ownerIsLive(current.declaredRigId)) {
        return { conflict: `declared watchdog "${decl.id}" not registered: its job ${current.jobId} belongs to another rig named ${rig.name} (${current.declaredRigId})` };
      }
      let revived = false;
      if (!current) {
        const newest = rows[rows.length - 1];
        if (newest && newest.state === "terminal"
          && (DECLARED_RETIRED_REASONS as readonly string[]).includes(newest.terminalReason ?? "")
          && (newest.declaredRigId === rig.id || !this.ownerIsLive(newest.declaredRigId))
          && jobsRepo.reviveTerminal(newest.jobId, newest.terminalReason!)) {
          current = jobsRepo.getByIdOrThrow(newest.jobId);
          revived = true;
        }
      }
      const register = () => jobsRepo.register({
        policy: decl.policy,
        specYaml,
        targetSession,
        intervalSeconds: decl.intervalSeconds,
        registeredBySession: DECLARED_WATCHDOG_REGISTRAR,
        declared: { rigName: rig.name, rigId: rig.id, declarationId: decl.id },
      });
      if (!current) return { outcome: "registered" as const, job: register() };
      if (current.declaredRigId !== rig.id) jobsRepo.setDeclaredOwner(current.jobId, rig.id);

      if (current.policy !== decl.policy || current.targetSession !== targetSession) {
        const personStop = current.state === "stopped" && current.terminalReason !== RIG_DOWN_STOP_REASON
          ? (current.terminalReason ?? "operator_stopped") : null;
        jobsRepo.markTerminal(current.jobId,
          `declaration "${decl.id}" changed (${current.policy} -> ${decl.policy}, ${current.targetSession} -> ${targetSession}); replaced`);
        const job = register();
        if (personStop) jobsRepo.stop(job.jobId, personStop);
        return { outcome: "replaced" as const, job: jobsRepo.getByIdOrThrow(job.jobId) };
      }
      const changed = current.specYaml !== specYaml || current.intervalSeconds !== decl.intervalSeconds;
      jobsRepo.rewriteDeclared(current.jobId, specYaml, decl.intervalSeconds);
      const resumed = current.state === "stopped" && jobsRepo.resumeStopped(current.jobId, RIG_DOWN_STOP_REASON);
      const job = jobsRepo.getByIdOrThrow(current.jobId);
      const outcome: DeclaredEnsureOutcome = revived ? "revived" : resumed ? "resumed"
        : job.state === "stopped" ? "kept_stopped" : changed ? "updated" : "unchanged";
      return { outcome, job };
    })();
  }

  /** At apply: retire the jobs of this rig name whose declaration the rig's list no longer has. Returns what it retired,
   *  for `restoreRetired` if the apply is rolled back. */
  retireUndeclared(rigId: string, rigName: string, declared: readonly RigSpecWatchdog[]): RetiredDeclaredJob[] {
    const ids = new Set(declared.map((decl) => decl.id));
    const retired: RetiredDeclaredJob[] = [];
    for (const row of this.deps.jobsRepo.listDeclared(rigName)) {
      if (ids.has(row.declarationId ?? "")) continue;
      if (row.declaredRigId !== rigId && this.ownerIsLive(row.declaredRigId)) continue;
      // An archive or delete retirement would be put back by a later start; a removed declaration's never is.
      if (row.state === "terminal" && !(DECLARED_RETIRED_REASONS as readonly string[]).includes(row.terminalReason ?? "")) continue;
      const reason = `declaration "${row.declarationId}" removed from rig ${rigName}; was ${row.state}${row.terminalReason ? ` (${row.terminalReason})` : ""}`;
      this.deps.jobsRepo.markTerminal(row.jobId, reason);
      retired.push({ jobId: row.jobId, retiredReason: reason, state: row.state, terminalReason: row.terminalReason });
    }
    return retired;
  }

  /** A rolled-back apply: put each job `retireUndeclared` retired back as it was, unless something has changed it since. */
  restoreRetired(retired: readonly RetiredDeclaredJob[]): void {
    for (const job of retired) this.deps.jobsRepo.restoreTerminal(job.jobId, job.retiredReason, job.state, job.terminalReason);
  }

  /** `rig down`: stop the rig's active declared jobs, recording that the rig's lifecycle stopped them. */
  stopForRigDown(rigId: string): number {
    let stopped = 0;
    for (const row of this.deps.jobsRepo.listDeclaredOwnedBy(rigId)) {
      if (row.state !== "active") continue;
      this.deps.jobsRepo.stop(row.jobId, RIG_DOWN_STOP_REASON);
      stopped++;
    }
    return stopped;
  }

  /** Archive, delete and `rig remove`: retire the rig's active and rig-down jobs (only those declared for `targetMember`
   *  when given). A job a person stopped stays stopped. */
  retireForRig(rigId: string, reason: DeclaredRetiredReason, targetMember?: string): void {
    for (const row of this.deps.jobsRepo.listDeclaredOwnedBy(rigId)) {
      if (targetMember !== undefined && declaredTargetMember(row.specYaml) !== targetMember) continue;
      if (row.state === "active" || row.terminalReason === RIG_DOWN_STOP_REASON) this.deps.jobsRepo.markTerminal(row.jobId, reason);
    }
  }

  /** `rig remove`: retire the rig's jobs declared for the removed member. Matched on the member, not the session name:
   *  `a-b.c` and `a.b-c` share a session name. */
  retireForMember(rigId: string, logicalId: string): void {
    this.retireForRig(rigId, "member removed", logicalId);
  }

  /** The launch warning for each declaration whose target did not start: its job stays unregistered until it does. */
  static unstartedWarnings(declared: readonly RigSpecWatchdog[], started: ReadonlySet<string>): string[] {
    return declared.filter((decl) => !started.has(decl.target)).map((decl) =>
      `declared watchdog "${decl.id}" not registered: its target ${decl.target} did not start; it registers when ${decl.target} starts`);
  }
}
