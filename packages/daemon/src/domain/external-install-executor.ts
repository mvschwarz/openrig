import type Database from "better-sqlite3";
import { ulid } from "ulid";
import type { ExecFn } from "../adapters/tmux.js";
import type { ExternalInstallAction } from "./external-install-planner.js";

/** A tagged action with its approval decision */
export interface TaggedAction {
  action: ExternalInstallAction;
  approved: boolean;
}

/**
 * Byte ceiling for installer text retained in the bootstrap journal. Applies to
 * successful stdout and to failure diagnostics alike: the shared executor may
 * attach up to its capture bound to a thrown error, and the journal must not
 * persist that whole volume on the failure path either.
 */
export const INSTALL_STDOUT_JOURNAL_MAX_BYTES = 1024 * 1024;

/** Keep only the last `maxBytes` of installer output, on a UTF-8 boundary. */
function capStdoutBytes(stdout: string, maxBytes: number): string {
  const bytes = Buffer.from(stdout, "utf8");
  if (bytes.length <= maxBytes) return stdout;
  let start = bytes.length - maxBytes;
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start += 1;
  return bytes.subarray(start).toString("utf8");
}

/** Result of executing a single action */
export interface ExecutionResult {
  actionId: string;
  requirementName: string;
  status: "completed" | "failed" | "skipped";
  command: string | null;
  stdout: string | null;
  errorMessage: string | null;
  durationMs: number;
}

/** Summary of all executed actions */
export interface ExecutionSummary {
  results: ExecutionResult[];
  completed: ExecutionResult[];
  failed: ExecutionResult[];
  skipped: ExecutionResult[];
}

/**
 * Executes approved external install actions via injected ExecFn.
 * Journals everything to bootstrap_actions table.
 * On failure: marks failed, continues to next (no global abort).
 * No automatic uninstall rollback.
 */
export class ExternalInstallExecutor {
  private exec: ExecFn;
  readonly db: Database.Database;

  constructor(deps: { exec: ExecFn; db: Database.Database }) {
    this.exec = deps.exec;
    this.db = deps.db;
  }

  /**
   * Execute tagged actions. All actions are journaled (including skipped).
   * @param bootstrapId - links journal entries to a bootstrap run
   * @param taggedActions - full action set with approval decisions
   */
  async execute(bootstrapId: string, taggedActions: TaggedAction[], startSeq: number = 1): Promise<ExecutionSummary> {
    const results: ExecutionResult[] = [];

    for (let i = 0; i < taggedActions.length; i++) {
      const { action, approved } = taggedActions[i]!;
      const seq = startSeq + i;
      const actionId = ulid();

      // Skip: unapproved, manual_only (defense in depth), or no command
      if (!approved || action.classification === "manual_only" || !action.commandPreview) {
        const result: ExecutionResult = {
          actionId,
          requirementName: action.requirementName,
          status: "skipped",
          command: action.commandPreview,
          stdout: null,
          errorMessage: null,
          durationMs: 0,
        };
        this.journal(actionId, bootstrapId, seq, action, "skipped", { stdout: null, errorMessage: null, durationMs: 0 });
        results.push(result);
        continue;
      }

      // Execute
      const start = Date.now();
      try {
        const rawStdout = await this.exec(action.commandPreview);
        const stdout = rawStdout === null || rawStdout === undefined ? rawStdout : capStdoutBytes(rawStdout, INSTALL_STDOUT_JOURNAL_MAX_BYTES);
        const durationMs = Date.now() - start;
        const result: ExecutionResult = {
          actionId,
          requirementName: action.requirementName,
          status: "completed",
          command: action.commandPreview,
          stdout: stdout ?? null,
          errorMessage: null,
          durationMs,
        };
        this.journal(actionId, bootstrapId, seq, action, "completed", { stdout: stdout ?? null, errorMessage: null, durationMs });
        results.push(result);
      } catch (err) {
        const durationMs = Date.now() - start;
        const rawMessage = (err as Error).message ?? "unknown error";
        const errorMessage = capStdoutBytes(rawMessage, INSTALL_STDOUT_JOURNAL_MAX_BYTES);
        const result: ExecutionResult = {
          actionId,
          requirementName: action.requirementName,
          status: "failed",
          command: action.commandPreview,
          stdout: null,
          errorMessage,
          durationMs,
        };
        this.journal(actionId, bootstrapId, seq, action, "failed", { stdout: null, errorMessage, durationMs });
        results.push(result);
        // Continue to next — no abort
      }
    }

    return {
      results,
      completed: results.filter((r) => r.status === "completed"),
      failed: results.filter((r) => r.status === "failed"),
      skipped: results.filter((r) => r.status === "skipped"),
    };
  }

  private journal(
    id: string,
    bootstrapId: string,
    seq: number,
    action: ExternalInstallAction,
    status: string,
    detail: { stdout: string | null; errorMessage: string | null; durationMs: number },
  ): void {
    this.db.prepare(
      `INSERT INTO bootstrap_actions (id, bootstrap_id, seq, action_kind, subject_type, subject_name, provider, command_preview, status, detail_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      bootstrapId,
      seq,
      "external_install",
      action.kind,
      action.requirementName,
      action.provider,
      action.commandPreview,
      status,
      JSON.stringify(detail),
    );
  }
}
