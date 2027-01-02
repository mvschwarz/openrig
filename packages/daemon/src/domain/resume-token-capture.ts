// OPR.0.4.3.04 B2 — the PURE, reusable resume-token DERIVE helper.
//
// This is the shared derivation core behind FR-3's adoption-boundary capture
// (ClaimService.captureResumeTokenOnAdoption) AND the seat-handover discovered-
// mode capture. It performs REUSE-ONLY, PURE READ derivation — no pane writes,
// no launch, no persistence, no event emission. The CALLER owns persistence
// (updateResumeToken) and event emission (captured / preserved / skipped), so
// each caller keeps its own provenance + audit semantics.
//
// The derived token is credential-class: it is NEVER logged, echoed, or placed
// in any returned message/error. Only the caller's redacted persistence path
// ever touches it. Honest failure = a structured skip reason (no token), never
// a fabricated value.
//
// FR-3's scope is UNCHANGED: this helper is derive-only and does not alter
// which lifecycle ops adopt. It only removes the duplication between the two
// derive sites the ruling asked us to share.

import { resumeTypeForRuntime, validateResumeToken, type ResumeType } from "./resume-token-validation.js";
import { ClaudeProcessReplacedError } from "./native-process-lineage.js";

export interface ResumeTokenCaptureDeps {
  contextUsageStore?: {
    readSidecar(sessionName: string): { ok: true; data: { session_id?: string; sampled_at?: string } } | { ok: false; reason: string };
  } | null;
  /** Start time (`ps` lstart) of the Claude process now in the seat's pane, or null when unknown. */
  claudeProcessStartedAt?: ((sessionName: string) => Promise<string | null>) | null;
  resumeTokenCapturer?: {
    /** `nodeId` lets the capture search the seat's own CODEX_HOME when it declares one. */
    captureCodexThreadId(sessionName: string, opts?: { nodeId?: string }): Promise<string | undefined>;
    /** Read the existing current-process session file when Claude's title-keyed sidecar cannot name the seat. */
    captureClaudeSessionId?(sessionName: string, opts?: { nodeId?: string; cwd?: string }): Promise<string | undefined>;
  } | null;
  /** OPR.0.4.6.PI1 FR-6 — reads the pi-runner's session-state sidecar (the
   *  runner persists sessionFile/sessionId from RPC get_state; a file read,
   *  same posture as the claude-code status-line sidecar). */
  piRunnerStateStore?: {
    readSessionFile(sessionName: string): { ok: true; sessionFile: string } | { ok: false; reason: string };
  } | null;
  ompTuiStateStore?: { readSessionFile(sessionName: string): Promise<{ ok: true; sessionFile: string } | { ok: false; reason: string }> } | null;
  /** Reads the separately rooted OMP runner sidecar; never reads Pi seat state. */
  ompRunnerStateStore?: {
    readSessionFile(sessionName: string): { ok: true; sessionFile: string } | { ok: false; reason: string };
  } | null;
}

export type ResumeTokenDeriveResult =
  /** Runtime has no resume token (terminal / unknown) — not a failure, no event. */
  | { outcome: "exempt" }
  /** A required derive dependency is absent (older wiring / test) — silent no-op. */
  | { outcome: "noop" }
  /** A live token was derived + format-validated. The caller persists it. */
  | { outcome: "captured"; resumeType: ResumeType; token: string }
  /** Derivation ran but produced no usable token — the caller emits a skip event. */
  | { outcome: "skipped"; reason: "missing_sidecar" | "parse_error" | "probe_timeout" | "process_unreadable" | "invalid_token" | "stale_sidecar" };

/**
 * A Claude sidecar outlives the process that wrote it (#421: a seat that keeps a user's own status
 * line never refreshes it). A sample taken before the pane's current Claude process started can
 * only come from an earlier process, so its session id is not this process's. True when both
 * times are known and the sample is earlier, or when the pane's Claude process was replaced while its start time was
 * read (the sample can't be shown to be the current process's; the next stable read decides). A start time that
 * can't be read otherwise never reads as stale.
 */
export async function isClaudeSidecarFromEarlierProcess(
  sampledAt: unknown,
  sessionName: string,
  claudeProcessStartedAt: ResumeTokenCaptureDeps["claudeProcessStartedAt"],
): Promise<boolean> {
  if (typeof sampledAt !== "string" || !claudeProcessStartedAt) return false;
  const sampled = Date.parse(sampledAt);
  if (Number.isNaN(sampled)) return false;
  let startedAt: string | null;
  try { startedAt = await claudeProcessStartedAt(sessionName); } catch (err) { return err instanceof ClaudeProcessReplacedError; }
  // `ps` lstart is local time to the second, so a sample from the current process is never earlier.
  const started = startedAt ? Date.parse(startedAt) : Number.NaN;
  return !Number.isNaN(started) && sampled < started;
}

/**
 * Derive a runtime's resume token from live, read-only sources:
 *   claude-code → the status-line sidecar's session_id (a file read)
 *   codex       → the thread id derived from live pid-keyed logs
 *   pi          → the pi-runner state sidecar's sessionFile (a file read)
 *   omp         → the OMP runner state sidecar's sessionFile (separate root)
 * Returns a structured outcome; never throws for a missing/invalid token
 * (those are honest skips). ANY unexpected throw from a dependency is the
 * caller's to swallow (capture must never fail or block its lifecycle op).
 */
export async function deriveResumeToken(
  input: { runtime: string | null; sessionName: string; nodeId?: string; cwd?: string },
  deps: ResumeTokenCaptureDeps,
): Promise<ResumeTokenDeriveResult> {
  const resumeType = resumeTypeForRuntime(input.runtime);
  if (!resumeType) return { outcome: "exempt" }; // terminal / unknown — exempt, not a failure

  const runtime = input.runtime as string; // non-null: resumeType resolves only for supported runtimes

  let token: string | undefined;
  if (runtime === "claude-code") {
    if (!deps.contextUsageStore) return { outcome: "noop" }; // dep absent — silent no-op
    const sidecar = deps.contextUsageStore.readSidecar(input.sessionName);
    if (!sidecar.ok) {
      if (sidecar.reason === "missing_sidecar") {
        token = await deps.resumeTokenCapturer?.captureClaudeSessionId?.(input.sessionName, { nodeId: input.nodeId, cwd: input.cwd });
      }
      if (!token) return { outcome: "skipped", reason: sidecar.reason === "parse_error" ? "parse_error" : "missing_sidecar" };
    } else {
      const sid = sidecar.data.session_id;
      if (typeof sid === "string" && sid.trim().length > 0) token = sid.trim();
      else return { outcome: "skipped", reason: "missing_sidecar" };
      if (await isClaudeSidecarFromEarlierProcess(sidecar.data.sampled_at, input.sessionName, deps.claudeProcessStartedAt)) {
        return { outcome: "skipped", reason: "stale_sidecar" };
      }
    }
  } else if (runtime === "codex") {
    if (!deps.resumeTokenCapturer) return { outcome: "noop" }; // dep absent — silent no-op
    try {
      token = await (input.nodeId
        ? deps.resumeTokenCapturer.captureCodexThreadId(input.sessionName, { nodeId: input.nodeId })
        : deps.resumeTokenCapturer.captureCodexThreadId(input.sessionName));
    } catch {
      // Same reason the capture log gives; the exception text stays out of the event.
      return { outcome: "skipped", reason: "process_unreadable" };
    }
    if (!token) return { outcome: "skipped", reason: "probe_timeout" };
  } else if (runtime === "pi" || runtime === "omp" || runtime === "omp-tui") {
    const stateStore = runtime === "pi" ? deps.piRunnerStateStore : runtime === "omp-tui" ? deps.ompTuiStateStore : deps.ompRunnerStateStore;
    if (!stateStore) return { outcome: "noop" }; // dep absent — silent no-op
    const state = await stateStore.readSessionFile(input.sessionName);
    if (!state.ok) {
      return { outcome: "skipped", reason: state.reason === "parse_error" ? "parse_error" : "missing_sidecar" };
    }
    if (state.sessionFile.trim().length > 0) token = state.sessionFile.trim();
    else return { outcome: "skipped", reason: "missing_sidecar" };
  } else {
    return { outcome: "noop" }; // resumeType set but runtime is not one we derive — defensive
  }

  // Defensive format validation before the caller persists — a malformed token
  // is an honest skip, never a bad write (validity-before-rank).
  const validation = validateResumeToken(runtime, token);
  if (!validation.ok) return { outcome: "skipped", reason: "invalid_token" };

  return { outcome: "captured", resumeType: validation.resumeType, token: validation.token };
}
