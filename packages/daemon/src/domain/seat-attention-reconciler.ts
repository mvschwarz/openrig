import { shellQuote } from "../adapters/shell-quote.js";
import { readPendingStartupContext } from "./startup-orchestrator.js";
// OPR.0.3.4.10 — seat attention reconciler: evidence-gated clear of stuck
// startup_status=attention_required. Managed writer + append-only audit.

import type Database from "better-sqlite3";
import { CLAUDE_RESUME_ROTATION_COLUMNS, claudeResumeRotation, codexResumeRotation, type SessionRegistry } from "./session-registry.js";
import type { EventBus } from "./event-bus.js";
import { latestHookPermissionPending, latestHookWaitsOnPerson, type AgentActivityStore } from "./agent-activity-store.js";
import type { AgentActivity, SeatIdentityVerdict } from "./types.js";
import type { TmuxAdapter } from "../adapters/tmux.js";
import { classifyPaneRuntimeMatch, tmuxUnavailableIdentity } from "./seat-identity-reconciler.js";
import { SeatIdentityStore } from "./seat-identity-store.js";
import { windowsClaudePaneLabel, mergeNativeProcessEvidence, nativeProcessEvidence, nativeProcessIdentityChanged, nativeProcessContradicts, explainNativeRejection, subtreeNamesClaudeExecutable, observeClaudeDelivery, observeClaudePaneProcess, observeClaudePaneRuntime, observeCodexPaneProcess, verifyClaudePaneProcess, verifyClaudePaneRuntime, verifyCodexPaneProcess, verifyPaneIdleShell, type NativeProcessRow, type NativeProcessLister, type ClaudeResumeRotation, findExactNativeResumeProcess, listNativeProcesses, listNativeProcessesOrThrow } from "./native-process-lineage.js";
import { readWindowsConsoleProcesses } from "./windows-process-facts.js";
import { isShellForeground } from "./shell-classifier.js";
import { communityHarnessOf } from "./built-in-runtimes.js";
import { sessionCommunityHarnessSelect } from "./session-registry.js";
import { readReadyFreshLaunchFences } from "./fresh-occupant-relation.js";
import type { HarnessLaunchResult } from "./runtime-adapter.js";

type PaneIdentityTmux = Pick<TmuxAdapter, "listPanes" | "getPanePid" | "getPaneCommand"> & Partial<Pick<TmuxAdapter, "isNativeWindows">>;
type ProcessRow = NativeProcessRow;
type LaunchedExecutable = Extract<HarnessLaunchResult, { ok: true }>["launchedExecutable"];

export type PaneIdentityReconcileResult =
  /** `nativeProcess`: the native runtime process the check matched, when it matched one (Codex, an exact-resume
   *  Claude). A caller that holds an earlier proof of a process compares against it (#1524). */
  | { ok: true; pane: string; pid: number; command: string | null; nativeProcess?: { pid: number; startedAt?: string } }
  | { ok: false; reason: "tmux_unavailable" | "identity_unverified"; detail: string };

/** The rotation recorded with the node's current stored token, when the caller is checking that
 *  stored token (#1077; #3484 for Codex). Exact-resume callers pass the rotation they mean to accept, if any. */
function storedRotation(db: Database.Database, nodeId: string, expectedToken: string, runtime: "claude-code" | "codex" = "claude-code"): ClaudeResumeRotation | null {
  try {
    const row = db.prepare(
      `SELECT ${CLAUDE_RESUME_ROTATION_COLUMNS} FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1`,
    ).get(nodeId) as Parameters<typeof claudeResumeRotation>[0];
    if (row?.resume_token !== expectedToken) return null;
    return runtime === "codex" ? codexResumeRotation(row) : claudeResumeRotation(row);
  } catch { return null; }
}

/** The node's current stored Codex conversation and the rotation recorded with it, read from one row. `null` when the node
 *  has no stored conversation (no row, or a NULL token: an empty string is a stored value and a record); `"unreadable"`
 *  when the row cannot be read. */
function storedCodexRecord(db: Database.Database, nodeId: string): { token: string; rotation: ClaudeResumeRotation | null } | null | "unreadable" {
  try {
    const row = db.prepare(
      `SELECT ${CLAUDE_RESUME_ROTATION_COLUMNS} FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1`,
    ).get(nodeId) as Parameters<typeof claudeResumeRotation>[0] | undefined;
    return row && row.resume_token !== null && row.resume_token !== undefined ? { token: row.resume_token, rotation: codexResumeRotation(row) } : null;
  } catch { return "unreadable"; }
}

/** A missing or unreadable token must fail the recheck even when there was no rotation. */
function storedClaudeRecordMatches(db: Database.Database, nodeId: string, token: string, rotation: ClaudeResumeRotation | null): boolean {
  try {
    const row = db.prepare(
      `SELECT ${CLAUDE_RESUME_ROTATION_COLUMNS} FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1`,
    ).get(nodeId) as Parameters<typeof claudeResumeRotation>[0];
    return row?.resume_token === token && JSON.stringify(claudeResumeRotation(row)) === JSON.stringify(rotation);
  } catch { return false; }
}

/** Data from a pane, a process or the seat's record is printed with control characters replaced, so it cannot move the
 *  cursor, overwrite earlier text or start a line of its own. */
function printable(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "?");
}

/** The seat's recorded conversation, by its first eight characters. Only the seat's own record is shown: a value the
 *  argv readers return is a heuristic (it can be a flag's value, or look like an id), so it is never reproduced. */
function recordedConversation(token: string): string {
  const characters = [...printable(token)];
  return characters.length > 8 ? `${characters.slice(0, 8).join("")}…` : characters.join("");
}

/** Which process check ran, so the explanation can run the same one on its snapshot. */
type LineageVariant = "codex" | "claude_conversation" | "claude_runtime" | "claude_exact_resume";

/** Which part of the process check failed, for the message. Outside Windows, the pane label only routes the check to the process
 *  tree; it is never the reason the check failed. The seat's recorded conversation is shown by its first eight
 *  characters; a conversation the check read from a launch is described, never printed (the readers are heuristics).
 *  The check is re-run on one snapshot of the process table: if it passes there, the process, pane or pid may have
 *  changed during the check (the snapshot cannot show which). If it fails, `explainNativeRejection` (which mirrors the check's own tests)
 *  says which test rejected. Anything it does not cover is "could not be verified", never a guessed cause.
 *  Null when the tree gives no better answer than the label did. */
async function describeLineageFailure(input: {
  variant: LineageVariant;
  runtime: "claude-code" | "codex";
  sessionName: string;
  target: string;
  tmux: PaneIdentityTmux;
  listProcesses?: NativeProcessLister;
  consoleProcesses?: typeof readWindowsConsoleProcesses;
  expectedToken: string | null;
  rotation: ClaudeResumeRotation | null;
  launchedExecutable?: LaunchedExecutable;
  /** The check required a resume (`requireExactResumeLineage`), not just a runtime. */
  exact: boolean;
  labelRule?: "startup" | "exact";
}): Promise<string | null> {
  const records = input.expectedToken ? `the seat records ${recordedConversation(input.expectedToken)}` : "the seat records no conversation";
  const agree = input.expectedToken ? ". Clearing needs the two to agree" : "";
  const runtimeName = input.runtime === "codex" ? "Codex" : "Claude";
  try {
    // One read serves every observation below, so the explanation costs one process-table read. A failed read
    // looks like an empty table (and a missing pane pid like no process), so neither may be reported as an absence.
    const pid = await input.tmux.getPanePid(input.target);
    const executable = input.launchedExecutable;
    const nativeOptions = { selectedExecutable: executable?.path, scriptLaunch: executable?.isScript, selectedScript: executable?.script };
    const rows = pid ? await Promise.resolve((input.listProcesses ?? (() => listNativeProcesses({
      frozenExecutable: executable?.path, claudeLaunchPaths: executable?.isScript === true })))()).catch((): NativeProcessRow[] => []) : [];
    if (!pid || !rows.some((row) => row.pid === pid)) return "The pane's process could not be found in the process listing (the listing may have failed), so the runtime could not be verified";
    const observation = { target: input.target, tmux: input.tmux, listProcesses: () => rows, ...nativeOptions };
    let checkedConsole = false;
    const consoleProcesses = (panePid: number) => {
      checkedConsole = true;
      return (input.consoleProcesses ?? readWindowsConsoleProcesses)(panePid);
    };
    const passes = input.variant === "codex" ? !!await observeCodexPaneProcess({ ...observation, expectedToken: input.expectedToken, requireResume: input.exact, requireArgv: true, rotation: input.rotation })
      : input.variant === "claude_conversation" ? !!await observeClaudePaneProcess({ ...observation, labelRule: input.labelRule, consoleProcesses, expectedToken: input.expectedToken, rotation: input.rotation })
      : input.variant === "claude_runtime" ? !!await observeClaudePaneRuntime(observation)
      : !!(input.expectedToken && findExactNativeResumeProcess(rows, pid, "claude-code", input.expectedToken, input.rotation));
    if (passes) {
      // The check also needs the session to hold one pane, and the pane's pid to stay the same; the re-run sees neither.
      const panes = await input.tmux.listPanes(input.sessionName).catch((): unknown[] => []);
      if (panes.length > 1) return `The session now has ${panes.length} panes, so the runtime could not be verified for the seat's pane`;
      return `A re-read now finds the ${runtimeName} process the check wanted, so the pane, pid or process may have changed during the check`;
    }
    if (checkedConsole) return "The Claude process could not be verified on the pane's console";
    // The exact-resume Claude check searches the pane's whole process subtree for a Claude executable anywhere in
    // argv, and reads argv its own way, so the single-process rejection tests below do not mirror it. It is worded
    // specifically only when that same recognizer finds no Claude row at all.
    if (input.variant === "claude_exact_resume") {
      if (subtreeNamesClaudeExecutable(rows, pid)) return "A process in the pane's tree names a Claude executable and could not be verified against the stored conversation";
      return await verifyPaneIdleShell({ ...observation, consoleProcesses: input.consoleProcesses })
        ? "The pane's foreground is an idle shell, and no process in its tree names a Claude executable"
        : "No process in the pane's process tree names a Claude executable";
    }
    const rejection = input.variant === "claude_runtime" ? { kind: "no_single_process" as const }
      : explainNativeRejection(rows, pid, input.runtime, input.expectedToken, input.exact, input.rotation,
        executable?.path, executable?.isScript);
    switch (rejection.kind) {
      case "no_single_process": {
        if (input.runtime === "claude-code") {
          const delivery = await observeClaudeDelivery({ ...observation, expectedToken: input.expectedToken, rotation: input.rotation },
            { unknownKeepsIdle: false, consoleProcesses: input.consoleProcesses });
          if (delivery.state === "idle_shell") return "The pane's foreground is an idle shell";
          if (delivery.state === "conflict") return delivery.detail;
          return "The pane's foreground does not hold exactly one process the check recognises as Claude";
        }
        return await verifyPaneIdleShell(observation)
          ? "The pane's foreground is an idle shell"
          : "The pane's foreground does not hold a single process the check recognises as Codex";
      }
      case "no_recorded_conversation": return `The seat records no conversation, so the running ${runtimeName} cannot be matched to one`;
      case "names_no_conversation": return input.runtime === "codex"
        ? `The check read no conversation after the running Codex's resume (${records})`
        : `The check could not read a conversation from the running Claude's launch, so it cannot be matched to the stored one (${records})`;
      case "not_a_resume": return `The check could not read a resume from the running Codex's launch, so it cannot be matched to a conversation (${records})`;
      case "conflicting_conversations": return "The check read different conversations from the Codex launcher chain";
      case "other_conversation": return input.runtime === "codex"
        ? `The check read a conversation from the running Codex's launch that does not match the seat's record; ${records}${agree}`
        : `The check read a conversation from the launch of the process it recognised as Claude that does not match the seat's record; ${records}${agree}`;
      case "rotation_process_mismatch": return `The check read a conversation the recorded rotation covers from the process it recognised as ${runtimeName}, but it is not the process that rotation recorded`;
      case "passes": return "The pane's process could not be verified against the stored conversation";
    }
  } catch { /* the label text below stands */ }
  return null;
}

/** Rebind one managed seat to the sole pane currently in its named tmux
 * session and positively identify its declared agent runtime. */
export async function rebindAndVerifyPaneIdentity(input: {
  db: Database.Database;
  sessionRegistry: SessionRegistry;
  tmux: PaneIdentityTmux;
  nodeId: string;
  sessionName: string;
  runtime: string | null;
  expectedResumeToken?: string | null;
  requireExactResumeLineage?: boolean;
  /** Exact-resume callers only (Claude's `findExactNativeResumeProcess`; a Codex caller passes its own too, or none): a
   *  recorded rotation into `expectedResumeToken`, accepted in the same per-process check. An ordinary caller reads the
   *  stored rotation instead. */
  resumeRotation?: ClaudeResumeRotation | null;
  listProcesses?: NativeProcessLister;
  consoleProcesses?: typeof readWindowsConsoleProcesses;
  /** The executable frozen by this launch, including its script form; never rediscover the launch choice. */
  launchedExecutable?: LaunchedExecutable;
  /** On a failed process check, read the process table again to say which part failed (default true).
   *  A caller that re-runs the check in a polling loop passes false until the attempt whose text it shows. */
  explainFailure?: boolean;
  now?: () => Date;
  /** Selected-history restore fences its exact launched binding after awaited observations. */
  assertCurrent?: () => boolean;
}): Promise<PaneIdentityReconcileResult> {
  // The ordinary Codex check proves a process against the stored conversation the caller read. The stored record is read
  // here, before the check waits on anything, so that what the check started from, and the rotation its proof uses, are
  // fixed before any await: a /clear, an operator's token write or a new session row during the waits below is then a
  // change from this record. `undefined`: a caller without an expected token (it skips both record reads), an exact-resume
  // caller (which passes its own token and rotation) or a runtime other than Codex; the final comparison does not apply to
  // those. Otherwise the record, `null` (no stored conversation), or `"unreadable"`.
  const entryRecord = input.runtime === "codex" && !input.requireExactResumeLineage && input.expectedResumeToken
    ? storedCodexRecord(input.db, input.nodeId) : undefined;
  const windowsClaude = input.runtime === "claude-code" && input.tmux.isNativeWindows === true;
  const windowsRotation = windowsClaude && !input.requireExactResumeLineage && input.expectedResumeToken
    ? storedRotation(input.db, input.nodeId, input.expectedResumeToken) : undefined;
  const now = () => (input.now ?? (() => new Date()))().toISOString();
  let observedAt: string;
  const identityStore = new SeatIdentityStore(input.db);
  let sessionObserved = false;
  /** `keepBlocking`: a stored verdict that keeps the pane in identity attention (keepsStoredVerdict, below) stays. */
  const unavailable = (error: unknown, keepBlocking = false): PaneIdentityReconcileResult => {
    const sampledAt = now();
    if ((!input.assertCurrent || input.assertCurrent()) && !(keepBlocking && keepsStoredVerdict())) {
      identityStore.upsert(tmuxUnavailableIdentity({ nodeId: input.nodeId, runtime: input.runtime,
        sessionName: input.sessionName, observedAt: sampledAt,
        registeredPane: input.sessionRegistry.getBindingForNode(input.nodeId)?.tmuxPane ?? null,
        db: input.db, retainStopped: !sessionObserved }));
    }
    return { ok: false, reason: "tmux_unavailable", detail: `tmux pane identity lookup failed: ${error instanceof Error ? error.message : String(error)}` };
  };
  // On native Windows, a Claude check that found no proof (`process_identity_ambiguous`) never replaces a stored verdict
  // that keeps the seat's pane in identity attention whatever its startup state (getActiveIdentityVerdict), nor moves the binding.
  const keepsStoredVerdict = () => {
    const stored = windowsClaude ? identityStore.getForNode(input.nodeId) : null;
    return !!stored && stored.sessionName === input.sessionName
      && stored.evidence.registeredPane === (input.sessionRegistry.getBindingForNode(input.nodeId)?.tmuxPane ?? null)
      && (stored.verdict === "mismatch" || stored.verdict === "pane_missing");
  };
  let panes: Awaited<ReturnType<PaneIdentityTmux["listPanes"]>>;
  try {
    panes = await input.tmux.listPanes(input.sessionName);
    observedAt = now();
    sessionObserved = panes.length > 0;
  } catch (error) {
    return unavailable(error);
  }
  if (panes.length !== 1) {
    if (input.assertCurrent && !input.assertCurrent()) return { ok: false, reason: "identity_unverified", detail: "Selected seat changed during native proof" };
    const registeredPane = input.sessionRegistry.getBindingForNode(input.nodeId)?.tmuxPane ?? null;
    identityStore.upsert({
      nodeId: input.nodeId,
      verdict: panes.length === 0 ? "pane_missing" : "mismatch",
      evidenceSource: "tmux_session",
      reason: panes.length === 0 ? "session_missing" : "pane_ambiguous",
      evidence: { registeredPane, observedPid: null, observedCommand: null, matchedLayer: null },
      sessionName: input.sessionName,
      observedAt,
    });
    return {
      ok: false,
      reason: "identity_unverified",
      detail: panes.length === 0
        ? `tmux session '${input.sessionName}' has no attachable pane`
        : `tmux session '${input.sessionName}' has ${panes.length} panes; exact seat pane is ambiguous`,
    };
  }

  const pane = panes[0]!;
  const unreadablePid = `PID of tmux pane '${printable(pane.id)}' could not be read`;
  let pid: number | null;
  let command: string | null;
  try {
    pid = await input.tmux.getPanePid(pane.id);
    // The adapter returns null after a read failure. Only the pane listing above proves absence.
    if (pid === null) return unavailable(unreadablePid);
    command = await input.tmux.getPaneCommand(pane.id);
    // Runner-backed seats use their own readiness evidence. For them the pane
    // command can contradict the expected state, but its absence is no signal.
    if (command === null && (input.runtime === "claude-code" || input.runtime === "codex" || input.runtime === "terminal")) {
      return unavailable(`foreground command of tmux pane '${printable(pane.id)}' could not be read`);
    }
    observedAt = now();
  } catch (error) {
    return unavailable(error);
  }
  let runtimeMatch = classifyPaneRuntimeMatch(command, input.runtime);
  const normalizedCommand = command?.trim().toLowerCase() ?? "";
  const commandContradicted = runtimeMatch === "mismatch" && !isShellForeground(normalizedCommand);
  let lineageMatch: ProcessRow | null = null;
  let paneStartedAt: string | undefined;
  const expectedResumeToken = input.expectedResumeToken ?? null;
  const strictNativeLineage = input.requireExactResumeLineage === true
    && expectedResumeToken !== null
    && (input.runtime === "claude-code" || input.runtime === "codex");
  const windowsLabel = windowsClaude ? windowsClaudePaneLabel(command) : null;
  const claudeWrapper = input.runtime === "claude-code"
    && runtimeMatch === "mismatch" && isShellForeground(normalizedCommand);
  // A native install may report its version as the pane label. This selects
  // exact process verification; the label itself is never identity evidence.
  const claudeVersionLabel = input.runtime === "claude-code"
    && input.requireExactResumeLineage !== true
    && /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(normalizedCommand);
  // A Node-run Claude (Windows npm's cli.js) labels its pane `node`. When this launch selected that Node and script, the
  // same exact process verification applies: it accepts only Node running that script, never Node alone.
  const claudeNodeScript = input.runtime === "claude-code"
    && input.requireExactResumeLineage !== true
    && !!input.launchedExecutable?.script
    && /^node(?:\.exe)?$/.test(normalizedCommand);
  const claudeChildLabel = (windowsLabel === "child" || windowsLabel === "node") && !claudeNodeScript && !input.requireExactResumeLineage
    && expectedResumeToken !== null;
  const claudeProcessProof = claudeWrapper || claudeVersionLabel || claudeNodeScript || claudeChildLabel;
  // As before, an exact resume is not proved behind a shell label: its caller can take the shell's prompt for Claude's.
  const labelRule = input.requireExactResumeLineage ? "exact" as const : claudeChildLabel ? "startup" as const : undefined;
  let processReadFailure: string | undefined;
  const processSamples: NativeProcessRow[][] = [];
  let nativeIdentityChanged = false;
  let observedNativePanePid: number | null = null;
  // Keep the existing verifier's two observations, including the positive
  // process change its null result would otherwise hide.
  const verifyObservedNative = async (observe: () => ReturnType<typeof observeCodexPaneProcess>) => {
    const first = await observe();
    if (!first) return null;
    const second = await observe();
    if (second && (first.panePid !== second.panePid || first.paneStartedAt !== second.paneStartedAt
      || first.process.pid !== second.process.pid || first.process.startedAt !== second.process.startedAt)) nativeIdentityChanged = true;
    if (!second && processSamples.length >= 2 && observedNativePanePid !== null
      && nativeProcessIdentityChanged(first, processSamples[processSamples.length - 1]!, observedNativePanePid,
        input.runtime === "codex" ? "codex" : "claude-code", input.launchedExecutable?.path, input.launchedExecutable?.isScript)) nativeIdentityChanged = true;
    return second && mergeNativeProcessEvidence(nativeProcessEvidence(first), nativeProcessEvidence(second)) ? second : null;
  };
  const listProcesses = async () => {
    try {
      const rows = await (input.listProcesses ?? (() => listNativeProcessesOrThrow(claudeProcessProof ? {
        claudeLaunchPaths: input.launchedExecutable?.isScript === true,
        frozenExecutable: input.launchedExecutable?.path,
      } : undefined)))();
      processSamples.push(rows);
      return rows;
    } catch (error) {
      // The native verifiers fold read failures into null for other callers.
      processReadFailure = `native process listing failed: ${error instanceof Error ? error.message : String(error)}`;
      throw error;
    }
  };
  let nativePidUnreadable = false;
  const observationTmux = {
    getPanePid: async (target: string) => {
      const observedPid = await input.tmux.getPanePid(target);
      observedNativePanePid = observedPid;
      if (observedPid === null) nativePidUnreadable = true;
      return observedPid;
    },
  };
  const recheckPane = async () => {
    try {
      const currentPanes = await input.tmux.listPanes(input.sessionName);
      if (currentPanes.length !== 1 || currentPanes[0]?.id !== pane.id) {
        return { ok: true as const, sameProcess: false };
      }
      const currentPid = await input.tmux.getPanePid(pane.id);
      if (currentPid === null || (currentPid === pid && nativePidUnreadable)) {
        return { ok: false as const, error: unreadablePid };
      }
      return { ok: true as const, sameProcess: currentPid === pid };
    } catch (error) { return { ok: false as const, error }; }
  };
  if (input.runtime === "codex") {
    // A shell/Node label describes the wrapper, not the native occupant.
    runtimeMatch = "match";
    // The ordinary check accepts the stored Codex rotation, as the send guard does; an exact-resume caller passes its own.
    // The ordinary check's rotation is the one read at entry and nothing read later: an empty or unreadable entry
    // supplies none.
    const sampledRotation = !expectedResumeToken ? null
      : input.requireExactResumeLineage ? input.resumeRotation ?? null
      : entryRecord && entryRecord !== "unreadable" && entryRecord.token === expectedResumeToken ? entryRecord.rotation : null;
    const native = await verifyObservedNative(() => observeCodexPaneProcess({ target: pane.id, tmux: observationTmux,
      listProcesses, expectedToken: expectedResumeToken,
      requireResume: input.requireExactResumeLineage === true, requireArgv: true, rotation: sampledRotation }));
    if (processReadFailure) return unavailable(processReadFailure);
    const current = await recheckPane();
    if (!current.ok) return unavailable(current.error);
    // The proof rests on `expectedResumeToken` (the stored conversation the caller read) and on `sampledRotation`. A /clear
    // that moved the stored conversation or its rotation away from those, before or during the awaits, leaves a proof of a
    // record the seat no longer holds: publish nothing, as the periodic sweep drops a verdict it can no longer vouch for. The
    // next check reads the new record. The check fails closed. With an expected token it publishes only when the record
    // can be read again and its token and rotation are the ones the proof used, whatever the entry read found (a record, no
    // record, or a failure). A caller without an expected token skips both record reads. An exact-resume caller's token
    // and rotation are its own, not the stored ones.
    if (entryRecord !== undefined) {
      const stored = storedCodexRecord(input.db, input.nodeId);
      const moved = stored === "unreadable" ? true
        : stored === null || stored.token !== expectedResumeToken || JSON.stringify(stored.rotation) !== JSON.stringify(sampledRotation);
      if (moved) return { ok: false, reason: "tmux_unavailable", detail: "The seat's recorded conversation changed while the identity check ran; the check was dropped and nothing was published." };
    }
    nativeIdentityChanged ||= !current.sameProcess;
    if (native?.panePid === pid && current.sameProcess) { lineageMatch = native.process; paneStartedAt = native.paneStartedAt; }
  } else if (claudeProcessProof) {
    // A known token always requires exact proof. Only non-strict, tokenless
    // wrappers and version labels may use runtime occupancy; this never proves resume continuity.
    runtimeMatch = "match";
    // A Windows pane's proof also reads the pane's foreground name (observeNativePaneProcess); without it, none passes.
    const observation = { target: pane.id, tmux: { ...observationTmux, getPaneCommand: (target: string) => input.tmux.getPaneCommand(target) },
      consoleProcesses: input.consoleProcesses, labelRule,
      listProcesses, selectedExecutable: input.launchedExecutable?.path, scriptLaunch: input.launchedExecutable?.isScript,
      selectedScript: input.launchedExecutable?.script };
    const native = expectedResumeToken !== null
      ? await verifyObservedNative(() => observeClaudePaneProcess({ ...observation, expectedToken: expectedResumeToken,
        rotation: windowsRotation !== undefined ? windowsRotation
          : input.requireExactResumeLineage ? input.resumeRotation ?? null : storedRotation(input.db, input.nodeId, expectedResumeToken) }))
      : !input.requireExactResumeLineage ? await verifyObservedNative(() => observeClaudePaneRuntime(observation)) : null;
    const current = await recheckPane();
    // Before anything is written, a failed read included: a check of a conversation the seat no longer holds is dropped.
    if (windowsRotation !== undefined && !storedClaudeRecordMatches(input.db, input.nodeId, expectedResumeToken!, windowsRotation)) {
      return { ok: false, reason: "identity_unverified", detail: "The seat's recorded conversation changed or could not be read. Nothing was published." };
    }
    // A failed listing, or a pane PID that can't be read again, is unknown, as on main: startup takes "unavailable" as a
    // warning. Under a child label it never replaces a stored mismatch or pane_missing.
    if (processReadFailure) return unavailable(processReadFailure, claudeChildLabel);
    if (!current.ok) return unavailable(current.error, claudeChildLabel);
    if (claudeChildLabel && !current.sameProcess) {
      return { ok: false, reason: "identity_unverified", detail: "The pane changed during the check. Nothing was published." };
    }
    nativeIdentityChanged ||= !current.sameProcess;
    if (native?.panePid === pid && current.sameProcess) { lineageMatch = native.process; paneStartedAt = native.paneStartedAt; }
  } else if (runtimeMatch === "match" && strictNativeLineage) {
    let rows: NativeProcessRow[];
    try {
      rows = await listProcesses();
    } catch (error) {
      return unavailable(processReadFailure ?? error);
    }
    // Full rows (process group, OS executable): the strict finder's launcher rules need them.
    lineageMatch = findExactNativeResumeProcess(rows, pid, input.runtime, expectedResumeToken!, input.resumeRotation);
    observedAt = now();
    if (lineageMatch) {
      const current = await recheckPane();
      if (!current.ok) return unavailable(current.error);
      if (!current.sameProcess) { nativeIdentityChanged = true; lineageMatch = null; }
      else paneStartedAt = rows.find((row) => row.pid === pid)?.startedAt;
    }
  }
  const runtimeAmbiguous = input.runtime === "codex" || claudeProcessProof ? lineageMatch === null : runtimeMatch === "match" && (strictNativeLineage
    ? lineageMatch === null
    : input.runtime === "claude-code" && (windowsClaude ? windowsLabel !== "claude" : !normalizedCommand.includes("claude")));
  // Reuse only the verifier's existing samples. An early null proof can leave
  // one sample: it can identify another runtime, but cannot prove an idle shell.
  const nativeRuntime = input.runtime === "codex" ? "codex" : "claude-code";
  const nativeRotation = (claudeProcessProof || input.runtime === "codex") && !input.requireExactResumeLineage && expectedResumeToken
    ? storedRotation(input.db, input.nodeId, expectedResumeToken, input.runtime === "codex" ? "codex" : "claude-code") : input.resumeRotation ?? null;
  const nativeContradicted = nativeIdentityChanged || (lineageMatch === null && (commandContradicted
    || (processSamples.length > 0 && processSamples.every(rows => nativeProcessContradicts(rows, pid, nativeRuntime,
      expectedResumeToken, nativeRotation, processSamples.length > 1)))));
  // A community harness's live pane is never proof of which session it runs. Only a session launched for that app
  // counts: the selection recorded on the session being rebound.
  const selected = (input.db.prepare(`SELECT ${sessionCommunityHarnessSelect(input.db, "sessions")} AS community_harness FROM sessions WHERE node_id = ? AND session_name = ? ORDER BY id DESC LIMIT 1`)
    .get(input.nodeId, input.sessionName) as { community_harness: string | null } | undefined)?.community_harness;
  const unconfirmed = runtimeMatch !== "mismatch" && !runtimeAmbiguous && !!communityHarnessOf(selected, input.runtime);
  const verdict: SeatIdentityVerdict = {
    nodeId: input.nodeId,
    verdict: runtimeMatch === "mismatch" || nativeContradicted
      ? "mismatch"
      : runtimeAmbiguous || unconfirmed ? "unconfirmed" : "verified",
    evidenceSource: "pane_process",
    reason: runtimeMatch === "mismatch" || nativeContradicted
      ? "process_identity_mismatch"
      : runtimeAmbiguous
        ? "process_identity_ambiguous"
        : unconfirmed ? "process_identity_unconfirmed" : null,
    evidence: {
      registeredPane: pane.id,
      observedPid: lineageMatch?.pid ?? pid,
      observedPanePid: pid,
      ...(lineageMatch?.startedAt ? { observedPidStartedAt: lineageMatch.startedAt } : {}),
      ...(paneStartedAt ? { observedPanePidStartedAt: paneStartedAt } : {}),
      observedCommand: lineageMatch?.command ?? command,
      matchedLayer: runtimeAmbiguous || unconfirmed ? null : 1,
    },
    sessionName: input.sessionName,
    observedAt,
  };

  if (input.assertCurrent && !input.assertCurrent()) return { ok: false, reason: "identity_unverified", detail: "Selected seat changed during native proof" };
  // A check that keeps the stored verdict publishes nothing, and still explains its refusal below.
  const kept = verdict.reason === "process_identity_ambiguous" && keepsStoredVerdict();
  // A rejected sample must leave the newer verdict and its binding together.
  const published = !kept && input.db.transaction(() => {
    if (!identityStore.upsert(verdict)) return false;
    input.sessionRegistry.updateBinding(input.nodeId, { tmuxSession: input.sessionName, tmuxPane: pane.id });
    return true;
  })();
  if (!published && !kept) {
    const newer = identityStore.getForNode(input.nodeId);
    const binding = input.sessionRegistry.getBindingForNode(input.nodeId);
    // A label-only sweep records the pane process in observedPid.
    const paneOnly = newer?.evidence.observedPanePid == null;
    const newerPaneStartedAt = paneOnly
      ? newer?.evidence.observedPidStartedAt
      : newer.evidence.observedPanePidStartedAt;
    const confirmed = verdict.verdict === "verified" && newer?.verdict === "verified"
      && newer.sessionName === input.sessionName && newer.evidence.registeredPane === pane.id
      && (newer.evidence.observedPanePid ?? newer.evidence.observedPid) === pid
      && (paneOnly || newer.evidence.observedPid === verdict.evidence.observedPid)
      && (!paneStartedAt || !newerPaneStartedAt || paneStartedAt === newerPaneStartedAt)
      && (paneOnly || !verdict.evidence.observedPidStartedAt || !newer.evidence.observedPidStartedAt
        || newer.evidence.observedPidStartedAt === verdict.evidence.observedPidStartedAt)
      && binding?.tmuxSession === input.sessionName && binding.tmuxPane === pane.id;
    if (!confirmed) return { ok: false, reason: "identity_unverified", detail: "A newer pane identity observation superseded this check" };
  }

  if (verdict.verdict === "mismatch" || runtimeAmbiguous) {
    if (runtimeAmbiguous) {
      // A process check ran for Codex, a Claude launch wrapper, version label or child label, and an exact-resume Claude: name the part that failed.
      const exact = input.requireExactResumeLineage === true;
      // The same variant, token and rotation the failed check used.
      const variant: LineageVariant | null = input.runtime === "codex" ? "codex"
        : claudeProcessProof ? (expectedResumeToken === null && !exact ? "claude_runtime" : "claude_conversation")
        : strictNativeLineage ? "claude_exact_resume" : null;
      const rotation = !expectedResumeToken ? null
        : (claudeProcessProof || input.runtime === "codex") && !exact ? storedRotation(input.db, input.nodeId, expectedResumeToken, input.runtime === "codex" ? "codex" : "claude-code")
        : input.resumeRotation ?? null;
      const failedCheck = input.explainFailure !== false && variant !== null && (input.runtime === "codex" || input.runtime === "claude-code")
        ? await describeLineageFailure({ variant, runtime: input.runtime, sessionName: input.sessionName, target: pane.id, tmux: input.tmux, listProcesses: input.listProcesses,
          consoleProcesses: input.consoleProcesses, labelRule,
          exact, expectedToken: expectedResumeToken, rotation, launchedExecutable: input.launchedExecutable })
        : null;
      return {
        ok: false,
        reason: "identity_unverified",
        detail: failedCheck
          ? `tmux pane '${printable(pane.id)}' (foreground command '${printable(command ?? "unknown")}') did not pass the process check for runtime '${input.runtime}': ${failedCheck}`
          : `tmux pane '${printable(pane.id)}' foreground command '${printable(command ?? "unknown")}' does not positively identify runtime '${input.runtime}'`,
      };
    }
    return {
      ok: false,
      reason: "identity_unverified",
      detail: `tmux pane '${printable(pane.id)}' foreground command '${printable(command ?? "unknown")}' contradicts runtime '${input.runtime ?? "unknown"}'`,
    };
  }
  return { ok: true, pane: pane.id, pid, command,
    ...(lineageMatch ? { nativeProcess: { pid: lineageMatch.pid, ...(lineageMatch.startedAt ? { startedAt: lineageMatch.startedAt } : {}) } } : {}) };
}

export interface ClearAttentionResult {
  ok: boolean;
  code?: "not_in_attention" | "not_demonstrably_responsive" | "cleared";
  from?: string;
  to?: string;
  clearedBy?: "evidence" | "operator_attestation";
  evidence?: { kind: string; state?: string; reason?: string };
  reason?: string;
  detail?: string;
  previousError?: string | null;
  clearedClasses?: ("startup_status" | "restore_outcome" | "pane_identity" | "needs_input_hook")[];
  /** A full restore's attention acknowledged on the person's word: recovery stays unproven, for the reason named. */
  acknowledgment?: { attemptId: number; from: "failed" | "attention_required"; unproven: AcknowledgedUnproven;
    /** The pane identity couldn't be proven either: that class stays, and only live evidence clears it. */
    paneIdentity?: "unverified" };
  derivedEvidence?: {
    source: string;
    kind?: string;
    state?: string;
    reason?: string;
    runtimeCwdVerified?: boolean;
    attemptId?: number;
    tmux?: boolean;
    fgProcess?: string;
    resumeTokenUsed?: boolean;
    paneState?: "usable";
  };
}

export interface SendVerifyFn {
  (sessionName: string, text: string, opts?: { verify?: boolean }): Promise<{ ok: boolean; outcome?: string; verified?: boolean }>;
}

/** The liveness probe's send through the transport: OpenRig's own message. Where the seat's interruption level would
 *  hold it, it isn't sent: a held probe proves nothing and would only fill the seat's held messages. */
export function attentionProbeSend(transport: () => {
  retentionTarget(session: string, input?: { source: "openrig" | "agent"; urgent: boolean }): unknown;
  send(session: string, text: string, opts: { verify?: boolean; openrigNotice?: true;
    wake?: { decider: string; kind: "notice"; subject: string; evidenceKey: string } }): Promise<{ ok: boolean; outcome?: string; verified?: boolean }>;
} | undefined): SendVerifyFn {
  return async (session, text, opts) => {
    const t = transport();
    if (!t) return { ok: false, outcome: "failed" };
    if (t.retentionTarget(session, { source: "openrig", urgent: false })) return { ok: false, outcome: "failed" };
    return t.send(session, text, { verify: opts?.verify, openrigNotice: true,
      wake: { decider: "attention-probe", kind: "notice", subject: session, evidenceKey: text } });
  };
}

export interface CaptureFn {
  (sessionName: string, opts?: { lines?: number }): Promise<{ ok: boolean; sessionName: string; content?: string; error?: string }>;
}

interface ClearAttentionDeps {
  sessionRegistry: SessionRegistry;
  eventBus: EventBus;
  agentActivityStore: AgentActivityStore;
  /** Settles the activity service's pending prompt for a session, so it agrees with a cleared hook. */
  settlePermissionPrompt?: (sessionName: string) => void;
  sendVerify?: SendVerifyFn;
  capture?: CaptureFn;
  db?: Database.Database;
  tmux?: PaneIdentityTmux;
  listProcesses?: NativeProcessLister;
  reconcileRestoreOutcome?: (rigId: string, nodeId: string) => Promise<
    | {
        ok: true;
        attemptId: number;
        from: "failed" | "attention_required";
        to: "operator_recovered";
        evidence: { tmux: boolean; fgProcess: string; resumeTokenUsed: boolean; paneState: "usable" };
      }
    | { ok: false; code: string; detail: string; attemptId?: number;
        probe?: import("./native-resume-probe-evidence.js").NativeResumeProbeEvidence }
  >;
}

const TOKEN_CORRECTION_GUIDANCE = "If the recorded native token needs correction and you know the actual token, use rig seat set-resume-token <session> --token-stdin --reason <explanation>, then rerun rig seat clear-attention <session> to check the live evidence. Setting a token or stopping/relaunching the seat alone does not prove continuity.";
const IDENTITY_RECOVERY_GUIDANCE = `--reason cannot bypass this attention class. ${TOKEN_CORRECTION_GUIDANCE}`;
const FULL_RESTORE_GUIDANCE = `If you've checked the seat yourself, --reason "<what you saw>" acknowledges this attention without claiming the conversation resumed, and reports what stays unproven. ${TOKEN_CORRECTION_GUIDANCE}`;

/** A pane-identity verdict that positively shows another process or no pane, as opposed to one that couldn't prove which
 *  (process_identity_ambiguous, recorded as `unconfirmed`, or as `mismatch` by an older daemon). */
function positiveIdentityFailure(verdict: SeatIdentityVerdict | null): boolean {
  return verdict !== null && verdict.reason !== "process_identity_ambiguous"
    && (verdict.verdict === "mismatch" || verdict.verdict === "pane_missing");
}

/** What the strict reconciler couldn't show when a person acknowledged a full restore's attention: its code and detail,
 *  and the native screen it read when it read one. */
type AcknowledgedUnproven = { code: string; detail: string; probe?: import("./native-resume-probe-evidence.js").NativeResumeProbeEvidence };

const POSITIVE_STATES = new Set(["running", "idle"]);
type DerivedAttentionOutcome = {
  status: "failed" | "attention_required";
  source: "restore.completed" | "restore.subset_completed";
  assistedStartupAttemptId?: number;
  /** The full restore's attempt (its restore.started seq), or the subset completion's own seq. */
  attemptSeq: number;
  /** A person acknowledged this full-restore attempt's attention for this session: it no longer asks for attention,
   *  but its recovery is still unproven, so a later proof can still settle it. */
  acknowledged?: true;
};

export class SeatAttentionReconciler {
  private deps: ClearAttentionDeps;

  constructor(deps: ClearAttentionDeps) {
    this.deps = deps;
  }

  /** Each session's last activity state seen by `onSeatActivity`. */
  private readonly lastActivity = new Map<string, string | undefined>();

  /** A seat a restore or subset launch stopped at a prompt (a resume-selection picker), or couldn't prove resumed at
   *  launch, keeps that outcome, and needs attention, until the strict reconciler proves the resume (#2622). Its activity turning to running or idle is when the person
   *  may have answered, so the reconciler runs then, once per such change. Its own proof decides. A failed check leaves
   *  the outcome uncleared, appending no reconciliation and emitting no refusal (unlike clearAttention's), though the
   *  check still records the identity evidence it reads. Returns whether the outcome was reconciled. */
  async onSeatActivity(sessionName: string, state: string | undefined): Promise<boolean> {
    const previous = this.lastActivity.get(sessionName);
    this.lastActivity.set(sessionName, state);
    if ((state !== "running" && state !== "idle") || state === previous) return false;
    return this.reconcileRestored(sessionName);
  }

  /** A seat can answer its prompt and settle while the rest of the rig still restores, before its outcome exists, and
   *  then report no further change; or its activity may never read running or idle (an unrecognized runtime version,
   *  say). When a restore or subset launch completes, check each of the rig's seats with a failed or attention outcome
   *  once, the same way, whatever its activity reads. A failed check changes nothing. Returns how many outcomes were
   *  reconciled. */
  async onRestoreCompleted(rigId: string): Promise<number> {
    const seats = this.deps.sessionRegistry.db.prepare(
      `SELECT s.session_name FROM sessions s JOIN nodes n ON n.id = s.node_id
        WHERE n.rig_id = ? AND s.id = (SELECT latest.id FROM sessions latest WHERE latest.node_id = n.id
          ORDER BY latest.created_at DESC, latest.id DESC LIMIT 1)`,
    ).all(rigId) as Array<{ session_name: string }>;
    let reconciled = 0;
    // One at a time: each check reads the seat's processes and pane.
    for (const seat of seats) if (await this.reconcileRestored(seat.session_name, rigId)) reconciled++;
    return reconciled;
  }

  private async reconcileRestored(sessionName: string, rigId?: string): Promise<boolean> {
    const reconcile = this.deps.reconcileRestoreOutcome;
    const session = reconcile ? this.findLatestSessionByName(sessionName) : null;
    if (!reconcile || !session || (rigId !== undefined && session.rigId !== rigId)) return false;
    const derived = this.getDerivedAttentionOutcome(session);
    // An assisted startup's own outcome keeps its established path.
    if (!derived || derived.assistedStartupAttemptId !== undefined) return false;
    const restored = await reconcile(session.rigId, session.nodeId).catch(() => null);
    return restored?.ok === true;
  }

  async clearAttention(sessionName: string, opts?: { reason?: string }): Promise<ClearAttentionResult> {
    const result = await this.clearAttentionUnchecked(sessionName, opts);
    const session = result.ok ? this.findLatestSessionByName(sessionName) : null;
    if (session && readPendingStartupContext(this.deps.sessionRegistry.db, session.nodeId, session.id)) {
      result.detail = `Automatic startup retry is stopped. Clearing attention sent no startup context. If you already supplied it by hand, no further action is needed; otherwise inspect the terminal and run:\nrig seat continue ${shellQuote(sessionName)}`;
    }
    return result;
  }

  private async clearAttentionUnchecked(
    sessionName: string,
    opts?: { reason?: string },
  ): Promise<ClearAttentionResult> {
    const { sessionRegistry, eventBus, agentActivityStore } = this.deps;

    // Resolve session -> node + current startup_status.
    const session = this.findLatestSessionByName(sessionName);
    if (!session) {
      return { ok: false, code: "not_in_attention", detail: `Session '${sessionName}' not found` };
    }

    const startupClassActive = session.startupStatus === "attention_required" || session.startupStatus === "failed";
    const derived = this.getDerivedAttentionOutcome(session);
    // An acknowledged full-restore outcome no longer asks for attention; its recovery stays unproven.
    const derivedOutcome = derived?.acknowledged ? null : derived;
    // An acknowledged full restore's pane identity stays unproven until live evidence clears it (the acknowledgment said so),
    // so it still needs that proof after its startup attention is cleared.
    const identityClassActive = this.getActiveIdentityVerdict(session, sessionName,
      startupClassActive || derivedOutcome?.source === "restore.subset_completed"
      || (derived?.acknowledged === true && derived.source === "restore.completed"));

    // The latest runtime hook still says the seat waits on a person (an approval, a picker, an elicitation) and nothing
    // newer was recorded. A prompt declined or answered with no hook after it reads that way for good, and sends stay
    // refused while the pane can't show the prompt ended. Only someone who saw it end can say so.
    const hook = agentActivityStore.getLatestForNode({
      nodeId: session.nodeId,
      sessionName,
      order: session.runtime === "claude-code" ? "source" : "arrival",
    });
    const hookClassActive = latestHookWaitsOnPerson(hook, session.runtime) || latestHookPermissionPending(hook, session.runtime);

    if (!startupClassActive && !derivedOutcome && !identityClassActive && !hookClassActive) {
      return { ok: false, code: "not_in_attention", detail: `Session startup_status is '${session.startupStatus}', restoreOutcome is not attention/failed, pane identity is not mismatched/missing, and its latest hook doesn't say it waits on a person — not in attention` };
    }
    if (hookClassActive && !startupClassActive && !derivedOutcome && !identityClassActive) {
      if (!opts?.reason) {
        return { ok: false, code: "not_demonstrably_responsive", detail: `Its latest hook (${hook!.rawEvent ?? hook!.reason}, ${hook!.eventAt ?? "time unknown"}) says it waits on a person, and nothing newer was recorded. OpenRig can't see that prompt end. If it's gone (declined or answered), rerun with --reason "<what you saw>"; a send still checks the pane for a prompt it recognizes.` };
      }
      this.clearWaitingHook(session, sessionName, hook!, opts.reason);
      return { ok: true, code: "cleared", from: session.startupStatus, to: "ready", clearedBy: "operator_attestation",
        reason: opts.reason, previousError: session.latestError ?? null, clearedClasses: ["needs_input_hook"] };
    }

    const previousError = session.latestError ?? null;
    const assistedRestore = opts?.reason && session.startupStatus === "attention_required" && !identityClassActive
      ? derivedOutcome?.assistedStartupAttemptId : undefined;

    // Full-restore outcomes belong to one immutable attempt. Generic activity,
    // send verification, and operator attestation cannot prove that lineage;
    // delegate to the restore owner that checks the exact native resume token
    // and appends the attempt-scoped reconciliation event. Subset restores do
    // not have a restore.started receipt and retain their established path.
    if (derivedOutcome?.source === "restore.completed" && assistedRestore === undefined) {
      // With --reason, an outcome the reconciler can't settle is acknowledged for the subject the person addressed.
      // The check below awaits native reads, so record that subject first and compare it after.
      const subject = opts?.reason ? this.restoreAckSubject(sessionName) : null;
      const acknowledge = (unproven: AcknowledgedUnproven) => opts?.reason
        ? this.acknowledgeFullRestore({ session, sessionName, outcome: derivedOutcome, reason: opts.reason, subject, unproven,
          startupClassActive, hook, hookClassActive, previousError })
        : null;
      const unacknowledged = (why: string | null) => why
        ? `Not acknowledged: ${why}.`
        : positiveIdentityFailure(identityClassActive) ? IDENTITY_RECOVERY_GUIDANCE : FULL_RESTORE_GUIDANCE;
      const reconcile = this.deps.reconcileRestoreOutcome;
      if (!reconcile) {
        const acknowledged = acknowledge({ code: "strict_reconciler_unavailable", detail: "the strict restore reconciler is unavailable" });
        if (acknowledged && typeof acknowledged !== "string") return acknowledged;
        eventBus.emit({
          type: "seat.attention_clear_refused",
          rigId: session.rigId,
          nodeId: session.nodeId,
          sessionId: session.id,
          sessionName,
          attentionClass: "restore_outcome",
          code: "strict_reconciler_unavailable",
        });
        return {
          ok: false,
          code: "not_demonstrably_responsive",
          detail: `Uncleared attention class restore_outcome (full restore): strict restore reconciler is unavailable. ${unacknowledged(acknowledged)}`,
        };
      }
      const restored = await reconcile(session.rigId, session.nodeId);
      if (!restored.ok) {
        const acknowledged = acknowledge({ code: restored.code, detail: restored.detail, ...(restored.probe ? { probe: restored.probe } : {}) });
        if (acknowledged && typeof acknowledged !== "string") return acknowledged;
        eventBus.emit({
          type: "seat.attention_clear_refused",
          rigId: session.rigId,
          nodeId: session.nodeId,
          sessionId: session.id,
          sessionName,
          attentionClass: "restore_outcome",
          code: restored.code,
          ...(restored.attemptId !== undefined ? { attemptId: restored.attemptId } : {}),
          ...(restored.probe ? { probe: restored.probe } : {}),
        });
        return {
          ok: false,
          code: "not_demonstrably_responsive",
          detail: `Uncleared attention class restore_outcome (full restore): ${restored.code}: ${restored.detail}. ${unacknowledged(acknowledged)}`,
        };
      }

      const evidence = { kind: "strict_restore_runtime_truth", state: "operator_recovered" };
      const clearedClasses: ("startup_status" | "restore_outcome" | "pane_identity")[] = ["restore_outcome"];
      if (identityClassActive) clearedClasses.push("pane_identity");
      if (startupClassActive) {
        sessionRegistry.updateStartupStatus(session.id, "ready", new Date().toISOString());
        eventBus.emit({
          type: "seat.attention_cleared",
          rigId: session.rigId,
          nodeId: session.nodeId,
          sessionName,
          from: session.startupStatus,
          to: "ready",
          clearedBy: "evidence",
          evidence,
          previousError,
        });
        clearedClasses.push("startup_status");
      }
      return {
        ok: true,
        code: "cleared",
        from: session.startupStatus,
        to: "ready",
        clearedBy: "evidence",
        evidence,
        previousError,
        clearedClasses,
        derivedEvidence: {
          source: "restore_runtime_truth",
          attemptId: restored.attemptId,
          ...restored.evidence,
        },
      };
    }

    // A pane-identity class can be cleared only by re-resolving the current
    // session to one concrete live pane. The same proof is strong enough to
    // clear any coexisting historical startup/restore attention class.
    if (identityClassActive) {
      if (!this.deps.db || !this.deps.tmux) {
        return {
          ok: false,
          code: "not_demonstrably_responsive",
          detail: `Uncleared attention class pane_identity: tmux identity verifier is unavailable. ${IDENTITY_RECOVERY_GUIDANCE}`,
        };
      }
      const identity = await rebindAndVerifyPaneIdentity({
        db: this.deps.db,
        sessionRegistry,
        tmux: this.deps.tmux,
        nodeId: session.nodeId,
        sessionName,
        runtime: session.runtime,
        expectedResumeToken: session.resumeToken,
        listProcesses: this.deps.listProcesses,
      });
      if (!identity.ok) {
        return {
          ok: false,
          code: "not_demonstrably_responsive",
          detail: `Uncleared attention class pane_identity: ${identity.detail}. ${IDENTITY_RECOVERY_GUIDANCE}`,
        };
      }
      return this.performEvidenceClear(
        session,
        sessionName,
        startupClassActive,
        derivedOutcome?.source === "restore.subset_completed" ? derivedOutcome.status : null,
        { kind: "pane_identity_reverified", state: identity.pane },
        previousError,
        true,
      );
    }

    // Operator attestation override (--reason).
    if (opts?.reason) {
      const clearedClasses: ("startup_status" | "restore_outcome" | "pane_identity" | "needs_input_hook")[] = [];
      if (hookClassActive) {
        this.clearWaitingHook(session, sessionName, hook!, opts.reason);
        clearedClasses.push("needs_input_hook");
      }
      const acknowledgeRestore = derivedOutcome?.source === "restore.subset_completed" || assistedRestore !== undefined;
      if (startupClassActive) {
        sessionRegistry.updateStartupStatus(session.id, "ready", new Date().toISOString());
        eventBus.emit({
          type: "seat.attention_cleared",
          rigId: session.rigId,
          nodeId: session.nodeId,
          sessionName,
          from: session.startupStatus,
          to: "ready",
          clearedBy: "operator_attestation",
          reason: opts.reason,
          previousError,
        });
        clearedClasses.push("startup_status");
      }
      if (derivedOutcome && acknowledgeRestore) {
        eventBus.emit({
          type: "restore.outcome_reconciled",
          rigId: session.rigId,
          nodeId: session.nodeId,
          attemptId: assistedRestore ?? 0,
          from: derivedOutcome.status,
          to: "operator_recovered",
          evidence: { source: "operator_attestation", reason: opts.reason, runtimeCwdVerified: false },
        });
        clearedClasses.push("restore_outcome");
      }
      return {
        ok: true,
        code: "cleared",
        from: session.startupStatus,
        to: "ready",
        clearedBy: "operator_attestation",
        reason: opts.reason,
        previousError,
        clearedClasses,
        derivedEvidence: acknowledgeRestore
          ? { source: "operator_attestation", reason: opts.reason, runtimeCwdVerified: false }
          : undefined,
      };
    }

    // Evidence-gated clear.
    const activity = agentActivityStore.getLatestForNode({
      nodeId: session.nodeId,
      sessionName,
      order: session.runtime === "claude-code" ? "source" : "arrival",
    });

    if (activity && activity.stale !== true && POSITIVE_STATES.has(activity.state)) {
      const evidence = { kind: "fresh_activity", state: activity.state, reason: activity.reason };
      return this.performEvidenceClear(
        session,
        sessionName,
        startupClassActive,
        derivedOutcome?.source === "restore.subset_completed" ? derivedOutcome.status : null,
        evidence,
        previousError,
      );
    }

    // Second evidence path: active send-verify round-trip.
    if (this.deps.sendVerify) {
      try {
        const probeText = `# OpenRig attention-clear liveness probe ${Date.now()}`;
        const sendResult = await this.deps.sendVerify(sessionName, probeText, { verify: true });
        if (sendResult.ok && (sendResult.outcome === "delivered" || sendResult.verified === true)) {
          const evidence = { kind: "send_verify_roundtrip", state: sendResult.outcome ?? "delivered" };
          return this.performEvidenceClear(
            session,
            sessionName,
            startupClassActive,
            derivedOutcome?.source === "restore.subset_completed" ? derivedOutcome.status : null,
            evidence,
            previousError,
          );
        }

        if (sendResult.ok && sendResult.outcome === "rendered-unconfirmed" && this.deps.capture) {
          try {
            const captureResult = await this.deps.capture(sessionName, { lines: 50 });
            if (captureResult.ok && captureResult.content && captureResult.content.includes(probeText)) {
              const evidence = { kind: "send_verify_capture_confirmed", state: "rendered-unconfirmed" };
              return this.performEvidenceClear(
                session,
                sessionName,
                startupClassActive,
                derivedOutcome?.source === "restore.subset_completed" ? derivedOutcome.status : null,
                evidence,
                previousError,
              );
            }
          } catch { /* Capture failed */ }
        }
      } catch { /* Send failed */ }
    }

    return {
      ok: false,
      code: "not_demonstrably_responsive",
      detail: `Uncleared attention class ${[
        ...(startupClassActive ? ["startup_status"] : []),
        ...(derivedOutcome ? ["restore_outcome (subset restore)"] : []),
      ].join(" and ")}: ${activity
        ? `Latest activity: state='${activity.state}', stale=${activity.stale ?? false}, reason='${activity.reason}' -- not positive evidence; send-verify also not confirmed`
        : "No recent agent activity found; send-verify also not confirmed"}. --reason can acknowledge this attention; acknowledgment does not prove resumed continuity.`,
    };
  }

  /** A fail-open acknowledgement: the person's --reason acknowledges a full restore's attention that the
   *  strict reconciler couldn't settle, and never records a recovery. It covers only the subject the person addressed,
   *  so a positive mismatch (the pane identity check, a binding that disagrees with the latest session) or a subject
   *  that changed while the reconciler checked is not acknowledged. Returns the result, or why it wasn't acknowledged. */
  private acknowledgeFullRestore(input: {
    session: { id: string; nodeId: string; rigId: string; runtime: string | null; startupStatus: string; latestError: string | null };
    sessionName: string;
    outcome: DerivedAttentionOutcome;
    reason: string;
    subject: string | null;
    unproven: AcknowledgedUnproven;
    startupClassActive: boolean;
    hook: AgentActivity | null;
    hookClassActive: boolean;
    previousError: string | null;
  }): ClearAttentionResult | string {
    const { session, sessionName, outcome, reason } = input;
    // Read after the check, which records the identity evidence it reads. An identity it couldn't prove is inability to
    // inspect, not a replacement: that class stays as it is, and the restore's attention is still acknowledged.
    const current = this.findLatestSessionByName(sessionName);
    // A full restore's attention needs identity proof, so an identity the check couldn't prove is read here too.
    const identity = current ? this.getActiveIdentityVerdict(current, sessionName, true) : null;
    if (positiveIdentityFailure(identity)) return `the pane identity is positively mismatched or missing. ${IDENTITY_RECOVERY_GUIDANCE}`;
    if (input.unproven.code === "binding_mismatch") {
      return "the seat's binding disagrees with its latest session, so OpenRig can't tell which occupant this acknowledges";
    }
    if (input.subject === null || this.restoreAckSubject(sessionName) !== input.subject) {
      return "the seat changed while it was checked (a newer occupant, binding or token, or a restore that includes it); rerun clear-attention for its current attention";
    }
    // The binding itself, whatever code the strict check ended with (it may not have reached its binding step): one that
    // already disagreed before the check didn't change during it, so the subject comparison above can't see it.
    const bound = this.deps.db ? (this.deps.db.prepare("SELECT tmux_session FROM bindings WHERE node_id = ?").get(session.nodeId) as
      { tmux_session: string | null } | undefined)?.tmux_session ?? null : null;
    if (bound !== null && bound !== sessionName) {
      return "the seat's binding disagrees with its latest session, so OpenRig can't tell which occupant this acknowledges";
    }
    const { sessionRegistry, eventBus } = this.deps;
    eventBus.emit({ type: "restore.outcome_acknowledged", rigId: session.rigId, nodeId: session.nodeId, attemptId: outcome.attemptSeq,
      from: outcome.status, sessionId: session.id, reason, unproven: input.unproven });
    const clearedClasses: NonNullable<ClearAttentionResult["clearedClasses"]> = ["restore_outcome"];
    const evidence = { kind: "restore_outcome_acknowledged", state: outcome.status, reason };
    // Only the hook the person saw: one recorded while the check ran (a new permission request) keeps its attention.
    const hookNow = input.hookClassActive && input.hook ? this.deps.agentActivityStore.getLatestForNode({
      nodeId: session.nodeId, sessionName, order: session.runtime === "claude-code" ? "source" : "arrival" }) : null;
    if (input.hookClassActive && input.hook && hookNow?.eventSeq === input.hook.eventSeq) {
      this.clearWaitingHook(session, sessionName, input.hook, reason);
      clearedClasses.push("needs_input_hook");
    }
    if (input.startupClassActive) {
      sessionRegistry.updateStartupStatus(session.id, "ready", new Date().toISOString());
      eventBus.emit({ type: "seat.attention_cleared", rigId: session.rigId, nodeId: session.nodeId, sessionName,
        from: session.startupStatus, to: "ready", clearedBy: "operator_attestation", evidence, reason, previousError: input.previousError });
      clearedClasses.push("startup_status");
    }
    return { ok: true, code: "cleared", from: session.startupStatus, to: "ready", clearedBy: "operator_attestation", evidence, reason,
      previousError: input.previousError, clearedClasses,
      acknowledgment: { attemptId: outcome.attemptSeq, from: outcome.status, unproven: input.unproven,
        ...(identity ? { paneIdentity: "unverified" as const } : {}) } };
  }

  /** What an acknowledgement addresses, read fresh: the latest session (a newer occupant is a new row), its token, the
   *  node's bound session, its full-restore outcome and attempt, and the newest later restore start that may include
   *  the node: the strict reconciler's own current-subject recheck, with the start narrowed to this node. A start whose
   *  recorded roster leaves the node out doesn't change its subject; every current start records its roster, and one
   *  that can't be read counts as including it. The pane isn't compared: the strict check's identity step can rebind
   *  it, and a mismatched pane is the identity class's to judge. Null when there's no full-restore outcome. */
  private restoreAckSubject(sessionName: string): string | null {
    const session = this.findLatestSessionByName(sessionName);
    if (!session || !this.deps.db) return null;
    const outcome = this.getDerivedAttentionOutcome(session);
    if (outcome?.source !== "restore.completed") return null;
    const db = this.deps.db;
    const binding = db.prepare("SELECT tmux_session FROM bindings WHERE node_id = ?").get(session.nodeId) as
      { tmux_session: string | null } | undefined;
    // Starts carry no node: read them as the outcome query does, through the node/type index.
    const starts = db.prepare(
      "SELECT seq, payload FROM events WHERE node_id IS NULL AND type = 'restore.started' AND +rig_id = ? AND seq > ? ORDER BY seq DESC",
    ).all(session.rigId, outcome.attemptSeq) as { seq: number; payload: string }[];
    const including = starts.find((start) => {
      try {
        const roster = JSON.parse(start.payload)?.intendedRoster;
        return !Array.isArray(roster) || roster.some((node: { nodeId?: unknown } | null) => node?.nodeId === session.nodeId);
      } catch { return true; }
    });
    return JSON.stringify([session.id, session.resumeToken, binding?.tmux_session ?? null, outcome.status, outcome.attemptSeq,
      including?.seq ?? null]);
  }

  /** Records the operator's word that the prompt the latest hook named is gone, as the "prompt cleared" hook the activity
   *  poller writes when it sees one go, and settles the poller's pending prompt, so the send gate, the wake ladder and the
   *  inventory stop reading the seat as waiting on a person. */
  private clearWaitingHook(session: { rigId: string; nodeId: string; runtime: string | null; latestError: string | null },
    sessionName: string, hook: AgentActivity, reason: string): void {
    this.deps.agentActivityStore.recordHookEvent({ sessionName, runtime: session.runtime, generation: hook.generation ?? null,
      hookEvent: "PermissionPromptCleared" });
    this.deps.settlePermissionPrompt?.(sessionName);
    this.deps.eventBus.emit({ type: "seat.attention_cleared", rigId: session.rigId, nodeId: session.nodeId, sessionName,
      from: "needs_input_hook", to: "ready", clearedBy: "operator_attestation",
      evidence: { kind: "needs_input_hook", state: hook.rawEvent ?? hook.state, reason: hook.reason }, reason, previousError: session.latestError });
  }

  private performEvidenceClear(
    session: { id: string; nodeId: string; rigId: string; startupStatus: string },
    sessionName: string,
    startupClassActive: boolean,
    subsetOutcome: "failed" | "attention_required" | null,
    evidence: { kind: string; state?: string; reason?: string },
    previousError: string | null,
    identityClassCleared = false,
  ): ClearAttentionResult {
    const { sessionRegistry, eventBus } = this.deps;
    const clearedClasses: ("startup_status" | "restore_outcome" | "pane_identity")[] = [];

    if (identityClassCleared) clearedClasses.push("pane_identity");

    if (startupClassActive) {
      sessionRegistry.updateStartupStatus(session.id, "ready", new Date().toISOString());
      eventBus.emit({
        type: "seat.attention_cleared",
        rigId: session.rigId,
        nodeId: session.nodeId,
        sessionName,
        from: session.startupStatus,
        to: "ready",
        clearedBy: "evidence",
        evidence,
        previousError,
      });
      clearedClasses.push("startup_status");
    }

    if (subsetOutcome) {
      eventBus.emit({
        type: "restore.outcome_reconciled",
        rigId: session.rigId,
        nodeId: session.nodeId,
        attemptId: 0,
        from: subsetOutcome,
        to: "operator_recovered",
        evidence: { source: "clear_attention_evidence", kind: evidence.kind, state: evidence.state, runtimeCwdVerified: false },
      });
      clearedClasses.push("restore_outcome");
    }

    return {
      ok: true,
      code: "cleared",
      from: session.startupStatus,
      to: "ready",
      clearedBy: "evidence",
      evidence,
      previousError,
      clearedClasses,
      derivedEvidence: subsetOutcome
        ? { source: "clear_attention_evidence", kind: evidence.kind, state: evidence.state, runtimeCwdVerified: false }
        : undefined,
    };
  }

  private findLatestSessionByName(sessionName: string): {
    id: string;
    nodeId: string;
    rigId: string;
    startupStatus: string;
    sessionStatus: string;
    runtime: string | null;
    communityHarness: string | null;
    resumeToken: string | null;
    bindingPane: string | null;
    latestError: string | null;
  } | null {
    const row = this.deps.sessionRegistry.db.prepare(
      `SELECT s.id, s.node_id, n.rig_id, n.runtime, s.resume_token, b.tmux_pane, s.startup_status, s.status,
              ${sessionCommunityHarnessSelect(this.deps.sessionRegistry.db)} AS community_harness,
              (SELECT e.payload FROM events e WHERE e.node_id = s.node_id AND e.type IN ('node.startup_attention_required','node.startup_failed') ORDER BY e.seq DESC LIMIT 1) as latest_error_payload
       FROM sessions s
       JOIN nodes n ON n.id = s.node_id
       LEFT JOIN bindings b ON b.node_id = s.node_id
       WHERE s.session_name = ?
       ORDER BY s.created_at DESC, s.id DESC LIMIT 1`
    ).get(sessionName) as {
      id: string;
      node_id: string;
      rig_id: string;
      startup_status: string;
      status: string;
      runtime: string | null;
      community_harness: string | null;
      resume_token: string | null;
      tmux_pane: string | null;
      latest_error_payload: string | null;
    } | undefined;

    if (!row) return null;

    let latestError: string | null = null;
    if (row.latest_error_payload) {
      try {
        const parsed = JSON.parse(row.latest_error_payload);
        latestError = parsed.error ?? parsed.message ?? row.latest_error_payload;
      } catch {
        latestError = row.latest_error_payload;
      }
    }

    return {
      id: row.id,
      nodeId: row.node_id,
      rigId: row.rig_id,
      startupStatus: row.startup_status ?? "pending",
      sessionStatus: row.status ?? "unknown",
      runtime: row.runtime,
      communityHarness: row.community_harness,
      resumeToken: row.resume_token,
      bindingPane: row.tmux_pane,
      latestError,
    };
  }

  private getActiveIdentityVerdict(session: {
    nodeId: string;
    sessionStatus: string;
    bindingPane: string | null;
    runtime: string | null;
  }, sessionName: string, needsIdentityProof = false): SeatIdentityVerdict | null {
    if (!this.deps.db || session.sessionStatus !== "running") return null;
    const verdict = new SeatIdentityStore(this.deps.db).getForNode(session.nodeId);
    if (!verdict) return null;
    if (verdict.sessionName !== sessionName) return null;
    if (verdict.evidence.registeredPane !== session.bindingPane) return null;
    // Uncertainty creates no attention on a ready seat. Existing startup or
    // subset-restore attention must keep the same identity proof route.
    const ambiguousNative = needsIdentityProof && (session.runtime === "codex" || session.runtime === "claude-code")
      && verdict.verdict === "unconfirmed" && verdict.reason === "process_identity_ambiguous";
    return verdict.verdict === "mismatch" || verdict.verdict === "pane_missing" || ambiguousNative ? verdict : null;
  }

  private getDerivedAttentionOutcome(session: { id: string; nodeId: string; rigId: string; sessionStatus: string; runtime: string | null; communityHarness: string | null }): DerivedAttentionOutcome | null {
    if (!this.deps.db) return null;

    // Shaped as in the inventory's buildRestoreOutcomeMap: the outcomes through their partial index, and starts (NULL
    // node_id) through the node/type index, so this doesn't scan the rig's event history on each activity change.
    const rows = this.deps.db.prepare(`
      SELECT seq, type, payload FROM events
        WHERE type IN ('restore.completed', 'restore.subset_completed', 'restore.outcome_reconciled') AND rig_id = ?
      UNION ALL
      SELECT seq, type, payload FROM events
        WHERE node_id IS NULL AND type = 'restore.started' AND +rig_id = ?
      ORDER BY seq DESC
    `).all(session.rigId, session.rigId) as { seq: number; type: string; payload: string }[];
    // As in the inventory projection: an attempt that started before the
    // node's ready fresh launch describes the retired occupant.
    const fence = readReadyFreshLaunchFences(this.deps.db, session.rigId).get(session.nodeId);
    const fenced = (attemptSeq: number) => fence !== undefined && attemptSeq < fence;

    let sawLegacyReconciliation = false;
    for (const row of rows) {
      if (row.type === "restore.started") continue;
      try {
        if (row.type === "restore.outcome_reconciled") {
          const ev = JSON.parse(row.payload) as { nodeId: string; attemptId?: number; to: "operator_recovered" };
          if (ev.nodeId !== session.nodeId) continue;
          // Before restore receipts, both whole and subset clears used the
          // unscoped attemptId 0. It remains terminal for a subset, but cannot
          // settle a whole restore whose exact attempt still needs proof.
          if (ev.attemptId === 0) {
            sawLegacyReconciliation = true;
            continue;
          }
          return null;
        }
        const ev = JSON.parse(row.payload) as { result: { nodes: Array<{ nodeId: string; status: string }> } };
        const n = ev.result.nodes.find((nd) => nd.nodeId === session.nodeId);
        if (!n) continue;
        // A full restore's attempt starts at its restore.started; a subset
        // restore records no start, so its completion is all there is.
        const attemptSeq = row.type === "restore.completed"
          ? rows.find((r) => r.type === "restore.started" && r.seq < row.seq)?.seq ?? row.seq
          : row.seq;
        if (fenced(attemptSeq)) return null;
        if (sawLegacyReconciliation && row.type === "restore.subset_completed") return null;
        // Mirror deriveNodeLifecycleState: attention_required regardless of
        // sessionStatus; failed only when sessionStatus=running.
        const source = row.type as DerivedAttentionOutcome["source"];
        if (n.status === "attention_required") {
          // Only this occupant's explicit assisted-startup outcome inside this attempt can be acknowledged.
          // Native identity failures and unrelated/stale community failures still require strict reconciliation.
          const assisted = source === "restore.completed" && communityHarnessOf(session.communityHarness, session.runtime)
            && this.assistedStartupInAttempt(session, attemptSeq, row.seq);
          if (assisted) return { status: "attention_required", source, attemptSeq, assistedStartupAttemptId: attemptSeq };
          return { status: "attention_required", source, attemptSeq,
            ...(source === "restore.completed" && this.acknowledged(session, attemptSeq, "attention_required") ? { acknowledged: true as const } : {}) };
        }
        if (n.status === "failed" && session.sessionStatus === "running") {
          return { status: "failed", source, attemptSeq,
            ...(source === "restore.completed" && this.acknowledged(session, attemptSeq, "failed") ? { acknowledged: true as const } : {}) };
        }
        return null;
      } catch { continue; }
    }
    return null;
  }

  /** Whether this session's person acknowledged this full-restore attempt's outcome. The node's latest
   *  acknowledgement, through the node/type index. */
  private acknowledged(session: { id: string; nodeId: string; rigId: string }, attemptSeq: number,
    status: "failed" | "attention_required"): boolean {
    const row = this.deps.db!.prepare(
      "SELECT payload FROM events WHERE node_id = ? AND type = 'restore.outcome_acknowledged' ORDER BY seq DESC LIMIT 1",
    ).get(session.nodeId) as { payload: string } | undefined;
    if (!row) return false;
    try {
      const ack = JSON.parse(row.payload);
      return ack.rigId === session.rigId && ack.attemptId === attemptSeq && ack.from === status && ack.sessionId === session.id;
    } catch { return false; }
  }

  private assistedStartupInAttempt(session: { id: string; nodeId: string }, attemptId: number, completedSeq: number): boolean {
    const latest = this.deps.db!.prepare(
      "SELECT seq, payload FROM events WHERE node_id = ? AND type IN ('node.startup_pending','node.startup_ready','node.startup_failed') ORDER BY seq DESC LIMIT 1",
    ).get(session.nodeId) as { seq: number; payload: string } | undefined;
    if (!latest || latest.seq <= attemptId || latest.seq >= completedSeq) return false;
    try {
      const event = JSON.parse(latest.payload);
      return event.type === "node.startup_failed" && event.sessionId === session.id && event.stage === "assisted_startup";
    } catch { return false; }
  }
}
