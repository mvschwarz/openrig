import { randomUUID } from "node:crypto";
import { adoptedExitedText, exitedRecoveryText } from "../lib/exited-recovery.js";
import { usageLimitResetWords, usageLimitWords, type UsageLimitFields } from "../lib/seat-activity.js";
import { accountHomePlanMatches, switchOutcomeLines, switchPlanSettingLines } from "../lib/account-home-switch.js";
import { readFileSync } from "node:fs";
import { Command } from "commander";
import { DaemonClient, DaemonConnectionError, DaemonResponseError, DaemonTimeoutError, SEAT_LAUNCH_TIMEOUT_MS, terminalAuthHeaders } from "../client.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { shellQuote } from "../cross-host-executor.js";
import { localSelfHostId, originFor, runOnSshHost, type RunOnHostDeps } from "../lib/run-on-host.js";
import { readOpenRigEnv } from "../openrig-compat.js";
import { runFleetRestart, type FleetCliOptions } from "./seat-fleet-restart.js";
import { rigIdForHandle } from "../rig-handle.js";
import { seatLaunchAdditionLines, type SeatLaunchAdditionsView } from "../seat-launch-additions-lines.js";

export type SeatDeps = StatusDeps;

/** Read all of STDIN to EOF as a UTF-8 string. Used by set-resume-token so the
 *  credential never appears in argv / shell history / ps. Injectable for tests. */
async function defaultReadStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function resumeTokenStdinExample(session: string, reason: string): string {
  const command = `rig seat set-resume-token ${session} --token-stdin --reason "${reason}"`;
  // Windows PowerShell 5.1 sends ASCII to native commands by default. Pi and
  // OMP session paths can contain non-ASCII characters. Scope UTF-8 to the pipe.
  return process.platform === "win32"
    ? `& { $OutputEncoding = [System.Text.UTF8Encoding]::new($false); $RESUME_TOKEN | ${command} }`
    : `printf '%s' "$RESUME_TOKEN" | ${command}`;
}

interface SeatStatusResponse {
  nativeInput?: { input: boolean; wake: boolean; cancel: boolean; unresolved?: Record<string, unknown>[]; recovery?: string; target: { runId: string; nativeTurnId: string } | null };
  /** #5208: the seat declares Codex PreToolUse or PostToolUse hooks; where each stands is read from its own route. */
  declaresCodexToolHooks?: true;
  codexToolHooks?: Array<{ resource: string; event?: string; matcher?: string; command?: string; written: string; trusted: string; enabled: string; inEffect: string; detail: string }>;
  /** What OpenRig's own refocus hook has recorded for this seat (Claude and Codex seats). */
  refocus?: { lastRecordedAt: string | null; currentConversation: boolean | "unknown"; noIdentity?: true; detail: string };
  permission_stop?: { state: "unavailable"; command: "unavailable"; origin: "unknown" }
    | { state: "request_observed" | "completed"; command: string; origin: "harness";
        source: "PermissionRequest"; observed_at: string; actor: "main" | "subagent"; pending: "unknown" | false;
        suggested_rules?: { state: "missing" | "present" | "unavailable"; entries: unknown[]; unsupported: boolean; size_cut: boolean } };
  seat_ref: string;
  rig_id: string;
  rig_name: string;
  logical_id: string;
  pod_id: string | null;
  pod_namespace: string | null;
  runtime: string | null;
  /** Slice 16: an open runtime switch, or one recovery stopped short of finishing. */
  runtimeSwitch?: { id: string; phase: string; from: string; to: string; committed: boolean; startedAt: string; attention: string | null; outcome: string | null };
  compaction?: { stage: string; detail: string };
  /** #4219: compactions the runtime reported, by occupant; unknown for a runtime with no confirmed signal. */
  observed_compactions?: ({ status: "unknown"; reason: string } | { status: "known"; reader: string; lowerBound?: string;
    occupants: Array<{ occupantGeneration: string | null; current?: boolean; count: number; unresolvedCount?: number; foreignCount?: number }> }) & { managedAttemptContext?: { stage: string; detail: string } };
  /** #4003: launched by OpenRig, or adopted (claimed); absent from older daemons. */
  origin?: "launched" | "claimed" | null;
  current_occupant: string | null;
  /** #3253: the seat's process limits, read back from its process (applied; requested, not applied; unsupported; unknown;
   *  or invalid: the stored value can't be read). `readFrom` says which process was read. */
  processLimits?: { state: "applied" | "not_applied" | "unsupported" | "unknown" | "invalid";
    requested?: { tasksMax?: number; memoryMax?: number };
    reason?: string; pidsMax?: string; pidsCurrent?: number; limitHits?: number;
    memoryMax?: string; memoryCurrent?: number; memoryLimitHits?: number; oomKills?: number; memoryAccounting?: "job_commit"; scope?: string; readFrom?: string };
  typingGuard?: { desired: boolean; effective: boolean; pending: boolean; heldCount: number;
    desiredMode?: string; effectiveMode?: string; desiredLevel?: string; effectiveLevel?: string; };
  terminalPolicy?: {
    state: string; label?: string; source?: string; actor?: string | null; instruction?: string;
    helpers?: string[]; rules?: Record<string, Record<string, string>>; ownTeamOnly?: boolean;
    rigDefault?: { config: unknown; appliesTo: string };
    supported?: { compaction: string; model: string }; limits?: string; error?: string;
  };
  permissions?: {
    selectionState: "explicit" | "automatic" | "inherit" | "unknown";
    desired: { mode: string } | null;
    lastLaunchArguments: { value: string | null; approvalPolicy?: string; claudeNotesFolder?: string | null } | null;
    /** The mode Claude itself last reported from this occupant's hooks ("default" is Manual). */
    claudeModeNow?: { mode: string; observedAt: string | null };
    nativeEffect: "unverified";
    claudeDenyInsteadOfPrompting?: {
      saved: { state: string; value?: boolean; error?: string };
      lastLaunch: { state: string; value?: boolean; reason?: string };
      matchesLastLaunch: boolean | null; notes: string[];
    };
    claudeAutoMode?: {
      saved: { state: "recorded"; block: Record<string, unknown> } | { state: "none" } | { state: "unavailable"; error: string };
      lastLaunch: { state: "sent" | "none" | "unknown"; block?: Record<string, unknown>; reason?: "settings_file" };
      matchesLastLaunch: boolean | null; advisories: string[]; notes: string[]; inspect?: string;
    };
    claudeDeniedMcpServers?: {
      saved: { state: "recorded"; names: string[] } | { state: "none" } | { state: "unavailable"; error: string };
      lastLaunch: { state: "sent"; names: string[] } | { state: "none" } | { state: "unknown"; reason?: "settings_file" }
        | { state: "handwritten"; names?: string[] };
      matchesLastLaunch: boolean | null; notes: string[];
    };
    error?: string;
    effective?: {
      effectiveMode: string;
      source: string;
      fallbackReason?: string;
    };
    /** The daemon's planned account (permission-account.ts); older daemons don't send it. */
    account?: {
      summary: string;
      overrides: string[];
      openRigAdds: { claudeAllow: string[]; claudeAsk: string[]; claudeDeny?: string[]; notes: string[] };
      unknown: string[];
      controls: string[];
      advisories?: string[];
    };
  };
  session_status: string | null;
  activityState?: { display: string; needsInput: { count: number; reason: string | null };
    /** #99: the usage limit the activity oracle holds: when it was seen, its stated reset and where that reset stands. */
    usageLimit?: (UsageLimitFields & { rung?: string }) | null } | null;
  /** Beside a held usage limit only: the seat's current sign-in or billing failure, which the limit's reset won't fix. */
  agentActivity?: { reason?: string | null; rawSubtype?: string | null; eventAt?: string | null; sampledAt?: string | null } | null;
  external_attachment?: { liveness: "unknown"; lastOwnQueueAction: { at: string; qitemId: string; state: string } | null;
    lastOwnQueueActionRead?: "read" | "unavailable" };
  standby_stopped?: true;
  on_demand?: true;
  on_demand_sleep?: "on" | "seat_scale_off" | "observe_only" | "rig_protected" | "reaper_stopped" | "unknown";
  reaper_end?: string;
  reaper_decision?: string;
  /** The seat's state as `rig ps --nodes` shows it; absent from an older daemon. */
  lifecycle_state?: string;
  /** Beside the lifecycle: the identity check saw a shell in the pane's foreground and didn't verify the seat's agent. */
  agent_liveness?: { state: "not_verified"; reason: "shell_foreground"; command: string; observedAt: string }
    | { state: "exited"; reason: "agent_exited_to_shell"; command: string; observedAt: string };
  /** #4443: startup reads ready from the pane, while the conversation it was asked to resume isn't proven. */
  conversation_unverified?: { since: string; detail: string };
  launch_cwd?: string | null;
  permissions_to?: string | null;
  runner?: boolean;
  runtime_home?: {
    variable: string;
    home: string | null;
    source: "member" | "rig" | "daemon" | "native_default" | "account-switch";
    ignored?: { source: string; value: string };
    launchWrapper?: string[];
    effectiveHome?: "unverified";
  };
  claude_token?: { kind?: "api-key"; label: string; token_file: string; file: "readable" | "unusable"; problem?: string; notice?: string };
  /** A running Claude or Codex seat: when OpenRig wrote each block in its guidance file, before or after a recorded session
   *  moment (its startup finish, or when a claimed session was recorded). Chronology only, never what the agent read. */
  guidance?: { file: string; detail: string; blocks: Array<{ id: string; writtenAt: string | null; written: "before" | "after" | "unknown"; reason?: string }> };
  session_reason?: string | null;
  startup_status: string | null;
  occupant_lifecycle: string;
  continuity_outcome: string | null;
  handover_result: string | null;
  previous_occupant: string | null;
  handover_at: string | null;
  restore_outcome: string;
}

interface SeatStatusError {
  ok: false;
  code: string;
  message?: string;
  error?: string;
  guidance?: string;
  matches?: Array<{ rig_name: string; logical_id: string; current_occupant: string | null }>;
  clients?: Array<{ name: string; session: string }>;
  /** #3253: the process-limit notice of a failure after a launch that went on without the limit (or the refusal's problem). */
  processLimits?: Record<string, unknown>;
  /** #3915: a failed handover's warnings, raised before it failed. */
  warnings?: string[];
  /** Stop progress returned by Core when a later launch check refuses. */
  stopPhase?: string;
  partialEffect?: boolean;
}

interface SeatHandoverPlan {
  occupantExpectation?: { expected: string; current: string; matches: boolean };
  ok: true;
  dryRun: true;
  willMutate: false;
  seat: {
    ref: string;
    rigId: string;
    rigName: string;
    logicalId: string;
    podId: string | null;
    podNamespace: string | null;
    runtime: string | null;
  };
  source: {
    mode: "fresh" | "rebuild" | "fork" | "discovered";
    ref: string | null;
    raw: string;
    defaulted: boolean;
  };
  reason: string;
  operator: string | null;
  currentOccupant: string | null;
  currentStatus: {
    sessionStatus: string | null;
    startupStatus: string | null;
    occupantLifecycle: string;
    continuityOutcome: string | null;
    handoverResult: string | null;
    previousOccupant: string | null;
    handoverAt: string | null;
    restoreOutcome: string;
  };
  phases: Array<{
    id: "prepare" | "commit";
    title: string;
    bindingUnchangedUntilComplete: boolean;
    steps: Array<{ id: string; title: string; description: string; willMutate: false }>;
  }>;
}

interface SeatHandoverMutationResult {
  ok: true;
  dryRun: false;
  mutated: true;
  /** Legacy compatibility field, always false. Read currentStatus.continuityOutcome and sourceOutcome instead. */
  continuityTransferred: false;
  seat: SeatHandoverPlan["seat"];
  source: {
    mode: "fresh" | "rebuild" | "fork" | "discovered";
    ref: string | null;
    raw: string;
    defaulted: boolean;
  };
  reason: string;
  operator: string | null;
  previousOccupant: string;
  currentOccupant: string;
  previousSessionIdsSuperseded: string[];
  newSessionId: string;
  discovery: {
    id: string;
    status: "claimed";
    tmuxSession: string;
    tmuxPane: string | null;
  };
  currentStatus: SeatHandoverPlan["currentStatus"];
  handoverAt: string;
  eventSeq: number;
  /** What the successor was told on taking the seat, such as its held messages. */
  warnings?: string[];
  /** OPR.0.5.5.5 — per-source execution record (wire mirror of the daemon shape). */
  sourceOutcome?:
    | { mode: "fork"; forkedFrom: string; forkId?: "captured" | "pending" | "none"; limit?: string;
        claudeFork?: { source: "reopened"; successor: "interactive_only" | "stored" | "unknown" } }
    | { mode: "rebuild"; primedArtifacts: Array<{ address: string; label: string }>; gaps: string[]; emptyChainReason?: string; permissions?: { state: string; detail: string };
        model?: { requested: string | null; predecessorCompared: false } };
  /** A packet passed at launch or typed afterward, with its submission still unconfirmed. */
  restorePacket?: { status: "unconfirmed" | "accepted"; reason: string; firstInput?: { path: string; submission: "unconfirmed" }; consumption?: "unconfirmed" };
  /** #2456: the required startup files the successor started without, where a start would have failed. */
  startedWithoutRequired?: string[];
  /** #2985: this handover adopted the running successor of an earlier failed one (`--recover`). */
  recoveredFrom?: { attemptId: string; failedStep: string; failureCode: string; failedAt: string };
  sideEffects: {
    departingSessionKilled: false;
    /** Absent from an older daemon, whose receipt reported both side effects as a fixed false. */
    departingProcess?: "ended-graceful" | "ended-forced" | "not-touched" | "unknown";
    stagingCleanup?: { state: "leftover"; session: string; detail: string };
    /** #3901: what happened to the previous occupant, in a sentence (absent from older daemons). */
    departingProcessDetail?: string;
    startupContextDelivered: boolean;
    provenanceRecordWritten: boolean;
  };
}

const DEPARTING_PROCESS_LINES = {
  "ended-graceful": "The previous occupant wasn't forced to stop: it exited through its own shutdown, or had already exited. Its tmux session was kept, and the successor runs in the same pane.",
  "ended-forced": "The previous occupant was stopped by a signal: it didn't exit through its own shutdown, or that couldn't be confirmed. Its tmux session was kept, and the successor runs in the same pane.",
  "not-touched": "The previous occupant's process wasn't touched: the successor was an existing session.",
  "unknown": "The previous occupant's process outcome is unknown.",
} as const;

const STAGED_DEPARTING_PROCESS_LINES = {
  "ended-graceful": "The previous occupant's process exited without a forced stop, or had already exited.",
  "ended-forced": "The previous occupant's process was stopped by a signal.",
  "not-touched": "The previous occupant's process was left untouched.",
  "unknown": DEPARTING_PROCESS_LINES.unknown,
} as const;

interface SeatSwitchClientResponse {
  seat_ref: string;
  session: string;
  window: number;
  target: string;
  client: string;
  mutated: false;
  retargeted: true;
}

function display(value: string | null | undefined, empty = "none"): string {
  return value ?? empty;
}

function sessionReason(reason: string | null | undefined): string | null {
  return reason === "session_missing_tmux_unavailable"
    ? "tmux session last observed missing; latest tmux reading unavailable; restore or relaunch the seat"
    : reason === "session_missing" ? "tmux session missing; restore or relaunch the seat" : null;
}

const LEVEL_WORDS: Record<string, string> = {
  "openrig-urgent": "OpenRig's own messages and anything marked urgent type.",
  "urgent-only": "Only messages marked urgent type.",
  "sends-only": "Deliberate sends from people and agents type; OpenRig's own notices are held.",
  "queue-only": "Deliberate sends type, never over a draft; OpenRig's reminders arrive as queue rows, never typed.",
};

// JSON escapes C0; also escape C1, format/separator and default-ignorable characters.
// Escaping the serialized representation leaves JSON.parse's rule strings unchanged.
function terminalJson(value: unknown, space?: number): string {
  return JSON.stringify(value, null, space).replace(/[\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu,
    character => character.split("").map(unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""));
}

function printClaudePromptChoice(m: NonNullable<NonNullable<SeatStatusResponse["permissions"]>["claudeDenyInsteadOfPrompting"]>): void {
  console.log(`Claude deny instead of prompting: saved=${m.saved.state === "recorded" ? m.saved.value : m.saved.state === "none" ? "inherit" : "unavailable"}; last launch=${m.lastLaunch.state === "sent" ? m.lastLaunch.value : m.lastLaunch.state}`);
  if (m.saved.error) console.log(`  ${m.saved.error}`);
  for (const note of m.notes) console.log(`  ${note}`);
}

type SeatAutoModeStatus = NonNullable<NonNullable<SeatStatusResponse["permissions"]>["claudeAutoMode"]>;
type SeatDeniedMcpServersStatus = NonNullable<NonNullable<SeatStatusResponse["permissions"]>["claudeDeniedMcpServers"]>;

function autoModeCounts(block: Record<string, unknown>): string {
  const parts = ["environment", "allow", "soft_deny", "hard_deny"].filter(key => Array.isArray(block[key]))
    .map(key => `${key} ${(block[key] as unknown[]).length}${(block[key] as unknown[]).includes("$defaults") ? " (with $defaults)" : ""}`);
  if (typeof block["classifyAllShell"] === "boolean") parts.push(`classifyAllShell ${block["classifyAllShell"]}`);
  return parts.length ? parts.join(", ") : "empty block";
}

function printClaudeAutoMode(m: SeatAutoModeStatus): void {
  const saved = m.saved.state === "recorded" ? autoModeCounts(m.saved.block) : m.saved.state === "none" ? "none" : `unavailable: ${m.saved.error}`;
  const last = m.lastLaunch.state === "sent" && m.lastLaunch.block ? autoModeCounts(m.lastLaunch.block)
    : m.lastLaunch.state === "none" ? "none"
    : m.lastLaunch.reason === "settings_file" ? "unknown (that launch read --settings from a file OpenRig can't check)" : "unknown";
  const match = m.matchesLastLaunch === true ? "same as saved" : m.matchesLastLaunch === false ? "differs from saved" : "unknown whether it matches saved";
  console.log(`  Claude auto mode block (saved): ${saved}`);
  console.log(`  Claude auto mode block (last launch, observed): ${last}; ${match}`);
  for (const note of m.notes) console.log(`  ${note}`);
  for (const advisory of m.advisories) console.log(`  Warning: ${advisory}`);
  if (m.inspect) console.log(`  Effective lists where you run it: ${m.inspect}`);
  console.log("  The exact lists are in --json, under permissions.claudeAutoMode.");
}

function printClaudeDeniedMcpServers(m: SeatDeniedMcpServersStatus): void {
  const list = (names: string[]) => names.map(name => terminalJson(name)).join(", ");
  const saved = m.saved.state === "recorded" ? list(m.saved.names) : m.saved.state === "none" ? "none" : `unavailable: ${m.saved.error}`;
  const last = m.lastLaunch.state === "sent" ? list(m.lastLaunch.names)
    : m.lastLaunch.state === "none" ? "none"
    : m.lastLaunch.state === "handwritten" ? `kept, not sent by OpenRig${m.lastLaunch.names ? `: ${list(m.lastLaunch.names)}` : ""}`
    : m.lastLaunch.reason === "settings_file" ? "unknown (that launch read --settings from a file OpenRig can't check)" : "unknown";
  const match = m.matchesLastLaunch === true ? "same as saved" : m.matchesLastLaunch === false ? "differs from saved" : "unknown whether it matches saved";
  console.log(`  Claude denied MCP servers (saved): ${saved}`);
  console.log(`  Claude denied MCP servers (last launch, observed): ${last}; ${match}`);
  for (const note of m.notes) console.log(`  ${note}`);
}

/** Show configured seat state, including selected account references, without claiming the running login is verified. */
function printHuman(status: SeatStatusResponse): void {
  console.log(`Seat ${status.seat_ref}`);
  console.log(`Rig: ${status.rig_name}`);
  console.log(`Logical ID: ${status.logical_id}`);
  console.log(`Current occupant: ${display(status.current_occupant)}`);
  if (status.origin !== undefined) console.log(`Origin: ${status.origin === "claimed" ? "adopted (origin=claimed): OpenRig didn't launch this session, so stop, restart and clean refuse it" : status.origin === "launched" ? "launched by OpenRig" : "unknown"}`);
  if (status.nativeInput?.unresolved?.length) {
    console.log(`Native request evidence: ${terminalJson(status.nativeInput.unresolved)}`);
    if (status.nativeInput.recovery) console.log(status.nativeInput.recovery);
  }
  if (status.nativeInput?.target) console.log(`Native turn: ${terminalJson(status.nativeInput.target)}`);
  if (status.launch_cwd !== undefined) console.log(`Working directory for future launches: ${display(status.launch_cwd)}`);
  // A runner submits permission requests. A Claude Code seat that loads openrig-core has its own prompts asked of the
  // chosen person, else its work's return route, else no one (#3992); other seats' prompts are their harness's.
  const claudeSeat = status.runtime === "claude-code" && !status.runner;
  if (status.permissions_to || status.runner || claudeSeat) {
    console.log(claudeSeat
      ? `Own permission prompts asked of (with openrig-core loaded): ${status.permissions_to === "deny" ? "no one: they stay in the terminal (--deny)" : status.permissions_to ?? "its work's return route, else no one"}`
      : `Runner permission requests answered by: ${status.permissions_to === "deny" ? "no one: refused (--deny)" : status.permissions_to ?? "the default person"}`);
  }
  if (status.processLimits) {
    const l = status.processLimits;
    const read = l.pidsMax !== undefined ? ` (pids.max ${l.pidsMax}, current ${l.pidsCurrent ?? "?"}, limit hit ${l.limitHits ?? 0} times)` : "";
    const readMemory = l.memoryMax === undefined ? "" : l.memoryAccounting === "job_commit"
      ? ` (Windows Job committed-memory limit ${l.memoryMax} bytes; accounting differs from Linux cgroup memory)`
      : ` (memory.max ${l.memoryMax}, current ${l.memoryCurrent ?? "?"}, at the limit ${l.memoryLimitHits ?? 0} times, OOM kills ${l.oomKills ?? 0})`;
    const state = l.state === "not_applied" ? "requested, not applied" : l.state === "invalid" ? "stored value invalid" : l.state;
    const asked = askedLimits(l.requested);
    console.log(`Process limits: ${asked}: ${state}${read}${readMemory}${l.reason ? `; ${l.reason}` : ""}${l.readFrom ? ` (read from ${l.readFrom})` : ""}`);
  }
  if (status.runtime_home) {
    const h = status.runtime_home;
    const from = h.source === "member" || h.source === "rig" ? `the seat's own, from its ${h.source} env`
      : h.source === "account-switch" ? "the seat's selected account home"
      : h.source === "daemon" ? "the daemon's" : "the native default";
    const qualification = h.launchWrapper?.length
      ? `configured; launch_wrapper ${terminalJson(h.launchWrapper)} may override ${h.variable}; actual home and running login unverified`
      : "configured, not proof of the login a running session uses";
    console.log(`Runtime home (${h.variable}) for launches: ${display(h.home)} (${from}; ${qualification})`);
    if (h.ignored) console.log(`  Ignored: its ${h.ignored.source} env sets ${h.variable}=${h.ignored.value}, which isn't an absolute path`);
  }
  if (status.claude_token) {
    const t = status.claude_token;
    console.log(`Claude ${t.kind === "api-key" ? "API key" : "subscription token"}: ${t.label}, read from ${t.token_file} at each launch (${t.file === "readable" ? "readable now" : "won't apply at the next launch"})`);
    if (t.notice) console.log(`  ${t.notice}`);
  }
  if (status.guidance) console.log(`Guidance: ${status.guidance.detail}`);
  if (status.typingGuard) {
    const g = status.typingGuard;
    const mode = g.effectiveLevel ?? g.effectiveMode ?? (g.effective ? "on" : "off");
    const requested = g.desiredLevel ?? g.desiredMode ?? (g.desired ? "on" : "off");
    console.log(`Typing guard: ${mode === "hold" ? "on (hold)" : mode}${g.pending ? ` (activation pending; requested ${requested})` : ""}; ${g.heldCount} retained`);
    if (mode === "draft-aware") console.log(`Draft-aware sends return immediately; inspect held messages with rig seat held-messages ${status.seat_ref}.`);
    else if (LEVEL_WORDS[mode]) console.log(`${LEVEL_WORDS[mode]} Other automatic input is held, readable with rig seat held-messages ${status.seat_ref}. Changing it does not replay held messages.`);
    else if (mode === "off") console.log("Off: automatic input types as it arrives.");
    else console.log("Hold pauses all automatic input, including writing lifecycle. Changing mode does not replay held messages.");
  }
  // #3185: a bare shell or an unconfirmed pane process keeps the session record running; read the seat as rig ps does.
  const attached = status.external_attachment;
  if (attached) {
    // A seat joined with rig attach runs in someone else's program: OpenRig can't see its process, only what it writes.
    const last = attached.lastOwnQueueAction;
    console.log("Session: attached from an outside program (rig attach); OpenRig can't see its process, so whether it's running is unknown.");
    // A history OpenRig couldn't read says so: it's never "none recorded".
    console.log(`  Its own last queue action: ${attached.lastOwnQueueActionRead === "unavailable" ? "couldn't be read"
      : last ? `${last.state} on ${last.qitemId} at ${last.at}` : "none recorded"}. Work sent to it waits until that program reads its queue.`);
  } else {
    console.log(`Session: ${status.standby_stopped ? "asleep (queued work wakes it)" : status.session_status === "running" && status.lifecycle_state === "attention_required"
      ? "needs attention (its session record is running; rig ps shows it as att)"
      : status.lifecycle_state === "not_answering" ? "not answering (its session record is running, but its tmux server gives no answer)"
      : display(status.session_status, "unknown")}`);
    // An on_demand seat sleeps once its work is done: said beside its session, asleep or awake.
    if (status.on_demand) console.log(`On demand: yes, ${{
      on: "and it sleeps once its work is done; queued work wakes it into the same conversation",
      seat_scale_off: "but it doesn't sleep: seat scaling is off (policies.seat_scale.enabled)",
      observe_only: "but it doesn't sleep: seat scaling only observes (policies.seat_scale.observe)",
      rig_protected: "but it doesn't sleep: its rig is protected (policies.seat_scale.protected_rigs)",
      reaper_stopped: `but it doesn't sleep: the seat reaper has stopped (${status.reaper_end ?? "its recorded end"}) until that's cleared; see seat-scaling.md`,
      unknown: "but whether it sleeps here couldn't be read",
    }[status.on_demand_sleep ?? "unknown"]}`);
    // Awake, where it does sleep: why it isn't asleep now, as the reaper last decided.
    const notYet: Record<string, string> = {
      "input-not-empty": "its input box has text in it, or couldn't be read",
      "quiet-window": "it's waiting out its quiet window after its last turn",
      "pending-work": "it has work to do",
      "ineligible": "it isn't idle at its prompt, or it's a kind of seat that doesn't sleep (one OpenRig didn't start, a fresh-start restore policy, a pool seat)",
      "defer-probe-failed": "its activity or conversation couldn't be read",
      "post-compact-stage-owed": "it owes a post-compaction restore step",
      "guard-holds": "its typing protection keeps OpenRig from stopping it",
      "activity-moved": "it started working again just as it was going to sleep",
    };
    if (status.on_demand && status.on_demand_sleep === "on" && status.reaper_decision)
      console.log(`  Not asleep now: ${notYet[status.reaper_decision] ?? status.reaper_decision}.`);
  }
  // Beside the lifecycle, as rig ps shows it: a shell where the seat's agent should be, not proof the agent stopped.
  const agent = status.agent_liveness;
  if (agent?.state === "exited") {
    console.log(`Agent: exited: the pane holds an idle ${agent.command} with nothing running in it (identity check at `
      + `${agent.observedAt}). ${status.origin === "claimed" ? adoptedExitedText(status.seat_ref)
        : exitedRecoveryText({ seat: status.seat_ref, rig: status.rig_name, logicalId: status.logical_id })}`);
  }
  if (agent?.state === "not_verified") {
    console.log(`Agent: not verified: the pane's foreground is ${agent.command}, not a verified ${status.runtime ?? "agent"} agent `
      + `(identity check at ${agent.observedAt}). It may have exited to its shell, or run behind a wrapper; rig capture `
      + `${status.seat_ref} shows the pane.`);
  }
  if (status.activityState) {
    const reason = status.activityState.needsInput.count > 0 ? status.activityState.needsInput.reason : null;
    const limit = status.activityState.usageLimit;
    // #99: held at its usage limit, with when that was seen, so a reader can weigh how current it is. A question the oracle
    // counts is the activity; the limit it doesn't clear prints on its own line.
    // A current sign-in or billing failure beside the limit is the activity: waiting for the reset won't fix it, so the
    // reset prints on its own line under it.
    const failure = limit && !reason ? providerFailureWords(status.agentActivity) : null;
    if (failure) {
      console.log(`Activity: ${failure}; waiting for the usage limit's reset won't fix it`);
      console.log(`Usage limit: ${usageLimitResetWords(limit!)}; seen ${limit!.observedAt}`);
    } else if (limit && !reason) console.log(`Activity: ${usageLimitWords(limit)}; seen ${limit.observedAt}`);
    else {
      console.log(`Activity: ${status.activityState.display}${reason ? ` (${reason})` : ""}`);
      if (limit) console.log(`Usage limit: ${usageLimitResetWords(limit)}; seen ${limit.observedAt}`);
    }
  }
  const stop = status.permission_stop;
  if (stop && stop.state !== "unavailable") {
    console.log(`Latest permission observation at ${stop.observed_at}: ${stop.command}; harness permission request (${stop.source}, ${stop.actor})`);
    console.log(stop.state === "completed" ? "  Displayed actor's tool batch completed; this observation is no longer pending."
      : "  Displayed actor's pending status: unknown (an observation does not establish a waiting prompt).");
    console.log("  Other actors' pending state: unknown (only the latest observation is shown).");
    console.log("  Claude's suggested rules: read-only evidence; not applied or approved, effectiveness unknown.");
    console.log("  These are neither the exact command nor a complete list of dialog options.");
    const rules = stop.suggested_rules;
    if (!rules || rules.state === "unavailable") console.log("  Suggested-rule evidence: unavailable.");
    else if (rules.state === "missing") console.log("  Suggested-rule field: missing from the observed hook.");
    else {
      if (!rules.entries.length) console.log("  Supported suggested-rule entries: empty.");
      for (const entry of rules.entries) console.log(`  ${terminalJson(entry)}`);
    }
    if (rules?.unsupported) console.log("  Unsupported or malformed suggested-rule evidence was withheld.");
    if (rules?.size_cut) console.log("  Suggested-rule evidence is incomplete because of size bounds.");
  }
  if (status.compaction) console.log(`Managed compaction (${status.compaction.stage}): ${status.compaction.detail}`);
  const observed = status.observed_compactions;
  if (observed?.status === "known") {
    type Part = { count: number; unresolvedCount?: number; foreignCount?: number };
    // The definite count first; the reports that could not be confirmed are named beside it, never added to it.
    const part = (o: Part) => `${o.count === 0 ? "none" : o.count}${o.unresolvedCount ? `, ${o.unresolvedCount} unresolved` : ""}${o.foreignCount ? `, ${o.foreignCount} foreign` : ""}`;
    const current = observed.occupants.find((o) => o.current), earlier = observed.occupants.filter((o) => !o.current && o.occupantGeneration !== null), unknownOccupant = observed.occupants.find((o) => !o.current && o.occupantGeneration === null);
    console.log(`Observed compactions: current occupant ${current ? part(current) : "unknown"}`
      + `${earlier.length ? `; earlier: ${earlier.map((o) => `${part(o)} (occupant ${o.occupantGeneration})`).join(", ")}` : ""}`
      + `${observed.lowerBound ? ` (lower bound: ${observed.lowerBound})` : ""}; details in --json`);
    if (unknownOccupant) console.log(`  unknown occupant: ${part(unknownOccupant)}`);
  } else if (observed) console.log(`Observed compactions: unknown (${observed.reason})`);
  if (observed?.managedAttemptContext) console.log(`  Managed attempt (${observed.managedAttemptContext.stage}, not counted above): ${observed.managedAttemptContext.detail}`);
  if (status.refocus) console.log(`Refocus: ${status.refocus.detail}`);
  if (status.declaresCodexToolHooks && !status.codexToolHooks) console.log("Codex tool hooks: declared, but where they stand couldn't be read");
  for (const hook of status.codexToolHooks ?? []) {
    const what = !hook.event ? "" : ` ${hook.event}${hook.matcher !== undefined ? ` on ${terminalJson(hook.matcher)}` : ""} ${terminalJson(hook.command)} (${hook.event === "PreToolUse" ? "runs before the call and can stop it" : "runs after the call and can't prevent it"})`;
    console.log(`Codex tool hook ${terminalJson(hook.resource)}${what}: written ${hook.written}, trusted ${hook.trusted}, turned on ${hook.enabled}, in effect ${hook.inEffect}`);
    console.log(`  ${hook.detail}`);
  }
  const reason = sessionReason(status.session_reason);
  if (reason) console.log(`Reason: ${reason}`);
  if (status.permissions?.lastLaunchArguments?.claudeNotesFolder) {
    console.log(`Notes folder added at launch: ${terminalJson(status.permissions.lastLaunchArguments.claudeNotesFolder)}`);
  }
  if (status.permissions?.account) {
    const p = status.permissions;
    const a = p.account!;
    console.log("Permissions, planned for the next fresh managed launch (not observed):");
    console.log(`  ${a.summary}`);
    for (const advisory of a.advisories ?? []) console.log(`  ${advisory}`);
    if (a.overrides.length) console.log(`  This seat's choice is used instead of the ${a.overrides.join(" and the ")}.`);
    for (const note of a.openRigAdds.notes) console.log(`  ${note}`);
    if (a.openRigAdds.claudeDeny) console.log(`  Claude member rules (planned): ${a.openRigAdds.claudeDeny.length} denies; exact lists are in --json.`);
    if (a.openRigAdds.claudeAllow.length) console.log("  The exact allowance and ask lists are in --json, under permissions.account.openRigAdds.");
    if (p.claudeAutoMode) printClaudeAutoMode(p.claudeAutoMode);
    if (p.claudeDenyInsteadOfPrompting) printClaudePromptChoice(p.claudeDenyInsteadOfPrompting);
    if (p.claudeDeniedMcpServers) printClaudeDeniedMcpServers(p.claudeDeniedMcpServers);
    console.log(`  Last launch arguments (observed): ${p.lastLaunchArguments?.value ?? "unknown"}${p.lastLaunchArguments?.approvalPolicy ? `; approval=${p.lastLaunchArguments.approvalPolicy}` : ""}`);
    for (const item of a.unknown) console.log(`  Unknown: ${item}`);
    if (a.controls.length) {
      console.log("  To change it, for future launches only:");
      for (const control of a.controls) console.log(`    ${control}`);
    }
  } else if (status.permissions) {
    const p = status.permissions;
    const formatSource = (source: string): string => {
      if (source === "member_spec") return "from the member's permission_policy";
      if (source === "rig_spec") return "from the rig's permission_policy";
      if (source === "kernel_default") return "kernel operational default";
      if (source === "system_default") return "OpenRig default";
      return source;
    };
    // A seat on Claude's own mode launches with no permission flag.
    const modeName = (mode: string): string => mode === "claude_default"
      ? "Claude's own (a defaultMode in the person's settings, else Auto where available, else Manual)" : mode;
    const modeStr = p.desired?.mode && p.selectionState !== "automatic"
      ? `${p.desired.mode} (explicit)`
      : p.effective
      ? `${modeName(p.effective.effectiveMode)} (${formatSource(p.effective.source)}${p.effective.fallbackReason ? `; ${p.effective.fallbackReason}` : ""}${p.selectionState === "automatic" ? "; automatic default recorded" : ""})`
      : p.selectionState;
    console.log(`Permission mode for future launches: ${modeStr}`);
    console.log(`Last launch arguments: ${p.lastLaunchArguments?.value ?? "unknown"}${p.lastLaunchArguments?.approvalPolicy ? `; approval=${p.lastLaunchArguments.approvalPolicy}` : ""}`);
    console.log("Native permission effect: unverified by this status read");
    if (p.error) console.log(`Permission selection unavailable: ${p.error}`);
    if (p.claudeAutoMode) printClaudeAutoMode(p.claudeAutoMode);
    if (p.claudeDenyInsteadOfPrompting) printClaudePromptChoice(p.claudeDenyInsteadOfPrompting);
    if (p.claudeDeniedMcpServers) printClaudeDeniedMcpServers(p.claudeDeniedMcpServers);
  }
  // What Claude itself last reported from this occupant's hooks, with or without a planned account (every managed seat has one);
  // "default" is the mode Claude labels Manual.
  const modeNow = status.permissions?.claudeModeNow;
  if (modeNow) console.log(`Claude's mode now: ${modeNow.mode === "default" ? "Manual" : modeNow.mode === "auto" ? "Auto" : modeNow.mode} (reported by its hooks${modeNow.observedAt ? ` at ${modeNow.observedAt}` : ""})`);
  if (status.terminalPolicy) {
    const p = status.terminalPolicy;
    console.log(`Terminal interaction (${p.state}; managed checks): ${p.label ?? "unknown"}${p.source ? ` [${p.source}]` : ""}`);
    for (const [scope, rules] of Object.entries(p.rules ?? {}))
      console.log(`  ${scope}: compaction=${rules.compaction}; model/effort=${rules.model}`);
    if (p.helpers?.length) console.log(`  Named helpers: ${p.helpers.join(", ")}`);
    if (p.ownTeamOnly !== undefined) console.log(`  Caller's team starts/stops: ${p.ownTeamOnly ? "own team only" : "unrestricted (default)"}`);
    if (p.instruction) console.log(`  Instruction: ${p.instruction}${p.actor ? ` (recorded by ${p.actor})` : ""}`);
    if (p.rigDefault) console.log(`  Rig default (${p.rigDefault.appliesTo}): ${JSON.stringify(p.rigDefault.config)}`);
    if (p.supported) console.log(`  Compaction: ${p.supported.compaction}; model/effort: ${p.supported.model}`);
    console.log("  Enforced: managed compaction and saved model/effort changes. Other interventions: guidance-only.");
    if (p.ownTeamOnly !== undefined) console.log("  Team scope: whole-team starts, stops and fleet restore. Single-agent start, stop and restart in another team are not covered.");
    if (p.limits) console.log(`  ${p.limits}`);
    if (p.error) console.log(`  Unknown: ${p.error}`);
  }
  console.log(`Startup: ${display(status.startup_status, "unknown")}`);
  if (status.conversation_unverified) console.log(conversationUnverifiedLine(status.conversation_unverified));
  console.log(`Occupant lifecycle: ${status.occupant_lifecycle}`);
  console.log(`Continuity outcome: ${display(status.continuity_outcome, "unverified")}`);
  console.log(`Handover result: ${display(status.handover_result)}`);
  console.log(`Previous occupant: ${display(status.previous_occupant)}`);
  console.log(`Handover at: ${display(status.handover_at)}`);
  if (status.runtimeSwitch) {
    const sw = status.runtimeSwitch;
    // A finished or abandoned switch is history: who holds the seat now is the occupant fields above, not this record.
    const settled = sw.phase === "finished" || sw.phase === "abandoned";
    console.log(`Runtime switch: ${sw.from} -> ${sw.to} (switch ${sw.id}, started ${sw.startedAt}): ${settled ? sw.phase : sw.committed
      ? `committed; the ${sw.to} occupant holds the seat, ${sw.phase}` : `not committed; the ${sw.from} occupant holds the seat, ${sw.phase}`}`);
    if (sw.outcome) console.log(`  Outcome: ${sw.outcome}`);
    if (sw.attention) console.log(`  Needs attention: ${sw.attention} Finish it with rig seat set-runtime ${status.seat_ref} --recover.`);
  }
}

/** #4443: the runtime is ready, and the conversation it was asked to resume isn't proven yet. */
export function conversationUnverifiedLine(unverified: { since: string; detail: string }): string {
  return `Conversation: unverified since ${unverified.since}: the seat is running, but the conversation it was asked to `
    + `resume isn't proven. A later proof of that conversation marks it verified.${unverified.detail ? ` Startup said: ${unverified.detail}` : ""}`;
}

function printHumanHandoverPlan(plan: SeatHandoverPlan): void {
  console.log(`Seat handover dry run: ${plan.seat.ref}`);
  console.log(`Rig: ${plan.seat.rigName}`);
  console.log(`Logical ID: ${plan.seat.logicalId}`);
  console.log(`Source: ${plan.source.mode}${plan.source.ref ? `:${plan.source.ref}` : ""}`);
  console.log(`Reason: ${plan.reason}`);
  console.log(`Operator: ${display(plan.operator)}`);
  console.log(`Current occupant: ${display(plan.currentOccupant)}`);
  if (plan.occupantExpectation) {
    const comparison = plan.occupantExpectation;
    console.log(`Occupant generation: expected=${comparison.expected} current=${comparison.current} (${comparison.matches ? "matches" : "differs"}; preview only, checked again on execution)`);
  }
  console.log(`Current status: session=${display(plan.currentStatus.sessionStatus, "unknown")} startup=${display(plan.currentStatus.startupStatus, "unknown")} lifecycle=${plan.currentStatus.occupantLifecycle}`);
  for (const phase of plan.phases) {
    console.log(phase.title);
    for (const step of phase.steps) {
      console.log(`  - ${step.title}`);
    }
  }
  console.log("No changes were made.");
}

function printHumanHandoverResult(result: SeatHandoverMutationResult): void {
  // #2456: a successor that started without a required startup file isn't a plain success; a start would have failed.
  const withoutRequired = result.startedWithoutRequired ?? [];
  console.log(`Seat handover complete${withoutRequired.length > 0 ? ", degraded" : ""}: ${result.seat.ref}`);
  for (const file of withoutRequired) console.log(`The successor started without required file ${file}.`);
  if (withoutRequired.length > 0) console.log("rig ps --nodes shows the seat as needing attention until it's next launched.");
  console.log(`Rig: ${result.seat.rigName}`);
  console.log(`Logical ID: ${result.seat.logicalId}`);
  console.log(`Source: ${result.source.mode}${result.source.ref ? `:${result.source.ref}` : ""}`);
  console.log(`Reason: ${result.reason}`);
  console.log(`Operator: ${display(result.operator)}`);
  console.log(`Previous occupant: ${result.previousOccupant}`);
  console.log(`Current occupant: ${result.currentOccupant}`);
  console.log(`Handover result: ${display(result.currentStatus.handoverResult)}`);
  console.log("Seat binding and inventory provenance were updated.");
  for (const warning of result.warnings ?? []) console.warn(`Warning: ${warning}`);
  // An older daemon reports both side effects as a fixed false: say nothing rather than misreport them.
  if (result.sideEffects.departingProcess) {
    console.log(result.sideEffects.provenanceRecordWritten
      ? "The handover's lineage record (occupant tenure) was written."
      : "The handover's lineage record (occupant tenure) was NOT written; check the daemon log, which names the first such failure since the daemon started. The seat is already bound to the successor, so don't run the handover again.");
    const stagedFork = result.sourceOutcome?.mode === "fork" && result.sourceOutcome.claudeFork;
    if (stagedFork) console.log("The canonical seat now holds the verified successor pane.");
    console.log((stagedFork ? STAGED_DEPARTING_PROCESS_LINES : DEPARTING_PROCESS_LINES)[result.sideEffects.departingProcess]);
    if (result.sideEffects.departingProcessDetail) console.log(result.sideEffects.departingProcessDetail);
  }
  // OPR.0.5.5.5 — the per-source execution record: what actually carried context.
  if (result.sourceOutcome?.mode === "fork") {
    if (result.sourceOutcome.forkId === "none") {
      // #3044: a recovered fork successor on its parent's or the retiring occupant's conversation is not a distinct fork.
      console.log(`Fork of ${result.sourceOutcome.forkedFrom}: no distinct fork. ${result.sourceOutcome.limit ?? ""}`.trim());
    } else {
      console.log(`Native fork of ${result.sourceOutcome.forkedFrom}: the successor carries the incumbent conversation from its first byte.`);
      if (result.sourceOutcome.forkId === "pending") console.log(`Fork id: PENDING. ${result.sourceOutcome.limit ?? ""}`.trim());
      // #3044: a recovered fork whose parent couldn't be checked says so.
      else if (result.sourceOutcome.limit) console.log(result.sourceOutcome.limit);
      if (result.sourceOutcome.claudeFork) {
        const status = result.sourceOutcome.claudeFork.successor;
        const evidence = status === "stored" ? "A conversation file is present. Reopening this new fork has not been tested."
          : status === "interactive_only" ? "No saved conversation file was found for this new fork."
          : "Storage for this new fork could not be verified.";
        console.log(`Claude reopened the source and the fork reached its prompt. ${evidence}`);
      }
    }
  } else if (result.sourceOutcome?.mode === "rebuild") {
    const outcome = result.sourceOutcome;
    // #3044: a recovered rebuild successor on the retiring occupant's conversation resumed it (the warning says so).
    if (result.currentStatus?.continuityOutcome !== "resumed") console.log("Rebuild starts a new conversation; durable artifacts carry its context, not a native resume.");
    if (outcome.permissions) console.log(`Codex rebuild permissions: ${outcome.permissions.state}. ${outcome.permissions.detail}`);
    if (outcome.model) {
      console.log(`Codex rebuild model: ${outcome.model.requested ? `requested ${outcome.model.requested}` : "runtime configuration/default"}. The predecessor's in-pane model was not compared or carried.`);
    }
    if (outcome.primedArtifacts.length > 0) {
      const heading = result.restorePacket ? "Rebuild packet includes" : "Rebuild primed from";
      console.log(`${heading} ${outcome.primedArtifacts.length} durable artifact${outcome.primedArtifacts.length === 1 ? "" : "s"}:`);
      for (const artifact of outcome.primedArtifacts) console.log(`  - ${artifact.address} — ${artifact.label}`);
    }
    for (const gap of outcome.gaps) console.log(`  ! declared but missing on disk: ${gap}`);
    if (outcome.emptyChainReason) {
      console.log(`Rebuild chain was EMPTY: ${outcome.emptyChainReason}`);
    }
  }
  if (result.recoveredFrom) {
    // #2985: the successor was adopted as it runs; the recovery typed nothing into its pane.
    const r = result.recoveredFrom;
    console.log(`Adopted the running successor of the handover that failed at "${r.failedStep}" (${r.failureCode}, ${r.failedAt}); its conversation was kept and nothing was typed into its pane.`);
    if (!result.sideEffects.startupContextDelivered && result.restorePacket?.status !== "unconfirmed" && result.source.mode !== "fork") {
      console.log("The context packet that handover didn't deliver was not delivered now either: the successor started without it.");
      return;
    }
  }
  if (result.sideEffects.startupContextDelivered && result.restorePacket?.status === "accepted") {
    // Typed and submitted on a runtime whose input box isn't read: delivered as far as OpenRig can tell, no further.
    console.log(`The ${result.source.mode === "rebuild" ? "rebuild priming packet" : "captured startup context (restore packet)"} was typed and submitted to the successor; ${result.restorePacket.reason}.`);
    console.log("No conversation continuity was carried: the successor started a fresh conversation.");
  } else if (result.sideEffects.startupContextDelivered) {
    if (result.source.mode === "rebuild") {
      console.log("The rebuild priming packet was delivered to the successor.");
    } else {
      // fresh handover: the captured restore packet was delivered to the launched
      // live successor agent.
      console.log("The captured startup context (restore packet) was delivered to the successor.");
    }
    // #3044: a recovered successor on the retiring occupant's conversation resumed it (the result's warning says so).
    if (result.currentStatus?.continuityOutcome !== "resumed") console.log("No conversation continuity was carried: the successor started a fresh conversation.");
  } else if (result.restorePacket?.status === "unconfirmed") {
    // A launch input is not a pasted-and-submitted packet; keep its receipt distinct.
    if (result.restorePacket.firstInput) {
      console.log(`The restore packet was passed at launch through ${result.restorePacket.firstInput.path}; submission and consumption are unconfirmed.`);
      console.log("Do not resend the packet or repeat the handover because its uptake is unknown.");
    } else if (result.source.mode === "rebuild") {
      console.log(`The rebuild priming packet was sent to the successor, but its submission is unconfirmed: ${result.restorePacket.reason}.`);
      if (result.restorePacket.reason === "the prompt still looked staged in the input box") {
        console.log("Check the successor's current screen. Only if that exact packet is still staged, submit the existing packet once. Do not resend blindly or rerun the handover.");
      } else {
        console.log("Check the successor's screen before sending the priming packet again; it may already be working on it.");
      }
    } else {
      console.log(`The captured startup context (restore packet) was sent to the successor, but its submission is unconfirmed: ${result.restorePacket.reason}.`);
      console.log("Check the successor's screen before sending the context again; it may already be working on it.");
    }
    if (result.currentStatus?.continuityOutcome !== "resumed") console.log("No conversation continuity was carried: the successor started a fresh conversation.");
  } else if (result.source.mode === "fork") {
    // #3044: a fork recovered on its parent's or the retiring occupant's conversation carries that one, not a fork of it.
    if (!(result.sourceOutcome?.mode === "fork" && result.sourceOutcome.forkId === "none")) console.log("No packet delivery: fork context rides the native conversation itself.");
  } else {
    // discovered handover: the operator-prepared successor is already live, so no
    // separate context delivery is performed.
    console.log("OpenRig delivered no startup context and carried no conversation: the discovered successor was already running.");
  }
}

function printHumanSwitchClient(r: SeatSwitchClientResponse): void {
  console.log(`Retargeted client ${r.client} -> ${r.target} (seat ${r.seat_ref})`);
  console.log("View only: no routing, queue address, transcript, or seat binding was changed.");
}

function printSeatError(error: SeatStatusError, fallback: string): void {
  console.error(error.message ?? error.error ?? fallback);
  if (error.partialEffect === true) {
    console.error(`Stop progress: ${error.stopPhase?.replaceAll("_", " ") ?? "unknown"}; terminal changes may have occurred.`);
  }
  if (error.partialEffect === true) {
    console.error("Detached clients may need their terminal view reopened.");
  }
  if (error.guidance) {
    console.error(error.guidance);
  }
  // #3253: the JSON carries the process-limit notice; the plain output names it too (a handover's packet or
  // finalization failure after a successor that went on without its limit).
  const limits = failureProcessLimitsLine(error.processLimits);
  if (limits) console.error(limits);
  if (error.code === "seat_ambiguous" && error.matches?.length) {
    for (const match of error.matches) {
      console.error(`  ${match.logical_id}@${match.rig_name} (${display(match.current_occupant)})`);
    }
  }
  if (error.clients?.length) {
    console.error("Attached clients:");
    for (const cl of error.clients) {
      console.error(`  ${cl.name} (viewing ${display(cl.session)})`);
    }
  }
}

type SeatRuntimeSwitch = NonNullable<SeatStatusResponse["runtimeSwitch"]>;

/** #5018: `rig seat set-runtime --recover` or `--confirm` with `--dry-run` reads the seat's status, as `rig seat status` does, and
 *  says what the real command would meet. It sends no recovery and no confirmation. A status read that fails is a failure, not a
 *  preview of "no switch". */
async function previewRuntimeSwitchAction(client: ReturnType<SeatDeps["clientFactory"]>, seat: string, action: "recover" | "confirm",
  opts: { confirm?: string; note?: string; json?: boolean }): Promise<void> {
  const noAction = "No switch action was requested.";
  const res = await client.get<SeatStatusResponse | SeatStatusError>(`/api/seat/status/${encodeURIComponent(seat)}`);
  if (res.status >= 400) {
    const error = res.data as SeatStatusError;
    if (opts.json) {
      // Only the error fields that say what went wrong; a state, switch or request field in an error body is not passed on.
      console.log(terminalJson({ ok: false, code: error.code, message: error.message, error: error.error, guidance: error.guidance, matches: error.matches,
        dryRun: true, action, switchRequested: false, httpStatus: res.status, notice: noAction }, 2));
    } else {
      printSeatError(error, `Seat status failed (HTTP ${res.status})`);
      console.error(noAction);
    }
    process.exitCode = res.status >= 500 ? 2 : 1;
    return;
  }
  const status = res.data as SeatStatusResponse;
  const name = status.seat_ref;
  // Status shows the newest switch, finished ones too. The daemon's rule for an open one: preparing, confirmed or committed, or holding attention.
  const latest = status.runtimeSwitch;
  const open: SeatRuntimeSwitch | null = latest && (["preparing", "confirmed", "committed"].includes(latest.phase) || typeof latest.attention === "string")
    ? latest : null;
  const described = (sw: SeatRuntimeSwitch) => `Switch ${sw.id} (${sw.from} -> ${sw.to}, phase ${sw.phase})`;
  let state: string;
  let lines: string[];
  if (action === "recover") {
    if (open) {
      state = "would_recover";
      lines = [`${described(open)} is open and ${open.committed ? "committed" : "not committed"}.`,
        `Running it without --dry-run would ask the daemon to recover it. The daemon would ${open.committed
          ? `try to finish the change to the ${open.to} successor`
          : `try to keep or restore the ${open.from} occupant and retire the staged ${open.to} successor`}. Recovery is not promised to succeed.`];
      if (open.attention) lines.push(`Needs attention: ${open.attention}`);
      if (open.outcome) lines.push(`Outcome: ${open.outcome}`);
    } else {
      state = "nothing_to_recover";
      lines = [`No runtime switch needs recovery for ${name}.`];
    }
  } else if (!open) {
    state = "no_open_switch";
    lines = [`${name} has no open runtime switch, so there is nothing to confirm (asked for switch ${terminalJson(opts.confirm)}).`];
  } else if (open.id !== opts.confirm) {
    state = "switch_id_mismatch";
    lines = [`Asked to confirm switch ${terminalJson(opts.confirm)}, but the open switch of ${name} is ${open.id} (${open.from} -> ${open.to}, phase ${open.phase}). The ids do not match.`];
  } else if (open.phase === "preparing" && !open.committed) {
    state = "would_confirm";
    lines = [`${described(open)} is waiting for a confirmation.`,
      `Running it without --dry-run would send the confirmation with the note ${terminalJson(opts.note)}.`,
      `The daemon accepts a confirmation only from the staged successor of ${name}. This preview does not check who is asking.`];
  } else {
    state = "not_awaiting_confirmation";
    lines = [`${described(open)} is open but not waiting for a confirmation, so the daemon would refuse the confirmation.`];
  }
  lines.push(noAction);
  if (opts.json) {
    console.log(terminalJson({ ok: true, dryRun: true, action, switchRequested: false, state, message: lines.join(" "), switch: open,
      ...(action === "confirm" ? { requestedSwitchId: opts.confirm, note: opts.note } : {}) }, 2));
    return;
  }
  for (const line of lines) console.log(line);
}

/** Build seat lifecycle commands, requiring acknowledged plans before isolated account-home changes. */
export function seatCommand(depsOverride?: SeatDeps & { readStdin?: () => Promise<string>; host?: RunOnHostDeps }): Command {
  const cmd = new Command("seat")
    .description("Inspect OpenRig seat observability state");
  const getDeps = (): SeatDeps => depsOverride ?? {
    lifecycleDeps: realDeps(),
    clientFactory: (url: string) => new DaemonClient(url),
  };
  const readStdin = depsOverride?.readStdin ?? defaultReadStdin;

  const guardRequest = async (method: "GET" | "POST", path: string, body: Record<string, unknown> | undefined, json?: boolean) => {
    const deps = getDeps(); const daemon = await getDaemonStatus(deps.lifecycleDeps);
    if (!daemonStatusGuard(daemon, { json })) return;
    const client = deps.clientFactory(getDaemonUrl(daemon));
    const result = method === "GET" ? await client.get<Record<string, unknown>>(path) : await client.post<Record<string, unknown>>(path, body ?? {});
    console.log(JSON.stringify(result.data, null, json ? undefined : 2));
    if (result.status >= 400) process.exitCode = result.status >= 500 ? 2 : 1;
  };
  cmd.command("rename")
    .argument("<seat>", "Canonical session, logical id or exact durable node id on this daemon")
    .requiredOption("--to <pod.member>", "New logical name in the same rig; no alias remains")
    .option("--dry-run", "List stopped-seat readiness, files, work, timers, bindings and omissions without changing anything")
    .option("--rename-id <id>", "Retry this exact operation after a lost answer or an interrupted file move")
    .option("--reason <text>", "Why the seat is renamed; required for apply")
    .option("--operator <address>", "Operator when no managed sender identity is present")
    .option("--json", "Print JSON for agents")
    .description("Rename an intentionally stopped managed seat in place, preserving its identity and leaving its old name free")
    .action(async (source: string, opts: { to: string; dryRun?: boolean; renameId?: string; reason?: string; operator?: string; json?: boolean }) => {
      if (!opts.dryRun && !opts.reason?.trim()) { console.error("Apply needs --reason <text>; use --dry-run to inspect first."); process.exitCode = 1; return; }
      const deps = getDeps(), daemon = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(daemon, { json: opts.json })) return;
      const renameId = opts.dryRun ? undefined : opts.renameId ?? `rename-${randomUUID()}`;
      if (renameId) console.error(`Rename id: ${renameId}. If the answer is lost, repeat this command with --rename-id ${renameId}; its recorded node is used even if the old name is reused.`);
      try {
        const result = await deps.clientFactory(getDaemonUrl(daemon)).post<Record<string, unknown>>("/api/seat/rename", {
          source, to: opts.to, dryRun: !!opts.dryRun,
          ...(renameId ? { renameId } : {}), ...(opts.reason ? { reason: opts.reason } : {}), ...(opts.operator ? { operator: opts.operator } : {}),
        }, { timeoutMs: 60_000 });
        console.log(JSON.stringify(result.data, null, opts.json ? undefined : 2));
        if (result.status >= 400 || result.data.ok !== true) process.exitCode = 1;
      } catch (error) {
        console.error(`Rename outcome is unknown: ${error instanceof Error ? error.message : "daemon request failed"}. ${renameId ? `Retry the same command with --rename-id ${renameId}.` : "Preview again."}`);
        process.exitCode = 1;
      }
    });
  cmd.command("history")
    .requiredOption("--rig <rig>", "Rig name or ID")
    .requiredOption("--node-id <id>", "Exact durable node ID")
    .option("--snapshot-id <id>", "Validate a reference returned by this list")
    .option("--history-session-id <id>", "Validate a reference returned by this list")
    .option("--json", "Print the daemon response as JSON")
    .description("List captured resume choices and recorded OMP sessions, or validate a captured choice (read-only)")
    .action(async (opts: { rig: string; nodeId: string; snapshotId?: string; historySessionId?: string; json?: boolean }) => {
      if (!!opts.snapshotId !== !!opts.historySessionId) {
        console.error("Supply both --snapshot-id and --history-session-id to validate a history.");
        process.exitCode = 1;
        return;
      }
      const deps = getDeps(); const daemon = await getDaemonStatus(deps.lifecycleDeps, { cleanupStaleState: false });
      if (!daemonStatusGuard(daemon, { json: opts.json })) return;
      const client = deps.clientFactory(getDaemonUrl(daemon));
      // The daemon reads this route by rig ID only, and answers any miss as an unavailable seat.
      // So a rig name resolves here, and a shared or unknown name stops with what is actually wrong.
      const target = await rigIdForHandle(client, opts.rig);
      if (!target.ok || !target.known) {
        const refusal = target.ok
          ? { ok: false, code: "rig_not_found", message: `No active rig is named '${opts.rig}', and no rig has that ID. rig ps --json lists each rig's name and ID.` }
          : { ok: false, code: "rig_ambiguous", message: target.message, candidates: target.candidates };
        if (opts.json) console.log(JSON.stringify(refusal, null, 2));
        else console.error(refusal.message);
        process.exitCode = 1;
        return;
      }
      const path = `/api/startup/${encodeURIComponent(target.id)}/nodes/${encodeURIComponent(opts.nodeId)}/history`;
      const response = opts.snapshotId && opts.historySessionId
        ? await client.post<Record<string, unknown>>(`${path}/validate`, { snapshotId: opts.snapshotId, historySessionId: opts.historySessionId }, { headers: terminalAuthHeaders() })
        : await client.get<Record<string, unknown>>(path, { headers: terminalAuthHeaders() });
      if (opts.json || response.status >= 400) console.log(JSON.stringify(response.data, null, 2));
      else {
        const body = response.data as { snapshotId?: string | null; history?: { historySessionId: string; resumeType: string; tokenState: string }; histories?: Array<{ historySessionId: string; resumeType: string; tokenState: string }>; recordedHistories?: Array<{ historySessionId: string; resumeType: string }> };
        console.log(`Current snapshot: ${body.snapshotId ?? "none"}`);
        for (const item of body.history ? [body.history] : body.histories ?? []) console.log(`${item.historySessionId}  ${item.resumeType}  token: ${item.tokenState}`);
        if (!body.history && !body.histories?.length) console.log("No eligible captured histories.");
        for (const item of body.recordedHistories ?? []) console.log(`${item.historySessionId}  ${item.resumeType}  recorded session (inspection only)`);
      }
      if (response.status >= 400) process.exitCode = response.status >= 500 ? 2 : 1;
    });
  cmd.command("cancel").argument("<seat>")
    .requiredOption("--run-id <id>", "Actual run ID from current seat status")
    .requiredOption("--native-turn-id <id>", "Exact native invocation ID from current seat status")
    .requiredOption("--request-id <id>", "Opaque cancellation ID; repeat this ID to reconcile the saved result")
    .option("--json").description("Cancel one named native invocation after withdrawing its pending permissions")
    .action(async (seat: string, opts: { runId: string; nativeTurnId: string; requestId: string; json?: boolean }) => {
      await guardRequest("POST", `/api/seat/command/${encodeURIComponent(seat)}`, { type: "cancel", requestId: opts.requestId,
        target: { runId: opts.runId, nativeTurnId: opts.nativeTurnId } }, opts.json);
    });
  cmd.command("set-input-route").argument("<seat>")
    .requiredOption("--route <route>", "typed or native")
    .requiredOption("--reason <text>").option("--json")
    .description("Choose this seat's managed input route; native delivery needs a capable live runner")
    .action(async (seat: string, opts: { route: string; reason: string; json?: boolean }) => {
      if (!["typed", "native"].includes(opts.route) || !opts.reason.trim()) {
        console.error("Supply --route typed|native and a reason."); process.exitCode = 1; return;
      }
      await guardRequest("POST", `/api/seat/set-input-route/${encodeURIComponent(seat)}`, { route: opts.route, reason: opts.reason }, opts.json);
    });
  cmd.command("set-typing-guard").argument("<seat>")
    .option("--enabled <boolean>", "Compatibility: true selects hold; false selects off")
    .option("--mode <mode>", "off, draft-aware, openrig-urgent, urgent-only, sends-only, queue-only or hold; choose this or --enabled")
    .requiredOption("--reason <text>").option("--json").description("Choose how this seat's typing guard handles automatic input")
    .addHelpText("after", `
This one persistent guard defaults off. Hold pauses ALL automatic input, including
at an empty prompt; --enabled true keeps that existing behavior. Draft-aware holds
when the current input contains a draft or cannot be read. It returns the exact
reason and held message ID immediately, without automatic retry.
Off (--enabled false) permits new automatic sends.

This works from an ordinary terminal as well as from a seat's shell. From a
managed seat's shell (OPENRIG_SESSION_NAME set), the change is recorded under
that seat. From a terminal with no seat identity, it applies the same way and is
recorded as "unattributed (no seat identity)".

Between off (always interrupt) and hold (full quiet):
  openrig-urgent  OpenRig's own messages (watchdogs, scheduled wakes, notices) and
                  anything marked urgent type; other agents' messages are held.
  urgent-only     only messages marked urgent type (rig send --urgent, or a queue
                  item at priority urgent or critical).
  sends-only      deliberate sends from people and agents type; OpenRig's own
                  notices are held. A terminal member defaults to this.
  queue-only      for a seat a person types in: deliberate sends type as
                  draft-aware (never over a draft); OpenRig's notices, urgent
                  ones included, never type. A watchdog reminder becomes a cold
                  queue row with no nudge, or a note on each parked row it is
                  about; the parked-owner reminder is skipped and recorded once
                  as held on the row (the open rows already are the reminder);
                  other notices are held. A cold row wakes nobody: a person or
                  the seat's next turn picks it up.

For a Claude seat you type in, the opt-in hook bridge can deliver ordinary messages
at a turn boundary without typing into its input box; it takes effect at the next
launch or restore. See rig seat set-hook-bridge --help and:
https://github.com/mvschwarz/openrig/blob/main/docs/reference/seat-delivery.md#claude-hook-bridge-opt-in

What openrig-urgent, urgent-only and queue-only let through never types over a draft.
sends-only types like off: a terminal member's typing isn't protected, as today
(its shell input can't be read). Everything else is held, the sender is told, and
held messages stay readable. Lifecycle work is refused at openrig-urgent and
urgent-only, as at hold; at queue-only it goes ahead, managed compaction and its
restore included, and each of its writes waits rather than type over a draft.
Messages use the existing outbox. Uncertain writes never replay automatically.
Direct human input remains available. Other seats keep their own guard mode.

Activation can be pending while an already-started operation finishes. Read
rig seat status <seat> and wait for pending=false before relying on the requested mode.
Inspect retained bodies with rig seat held-messages <seat> (or --id <id>).
Changing modes never flushes held messages.
Retire a reviewed record with rig seat retire-held-message <seat> <id> --reason <text>.
Retirement preserves evidence and frees quota; it does not deliver or close work.

Active retention defaults: 100 records / 8 MiB per seat, 1 MiB per message.
New admissions refuse at capacity. Already-committed queue intent is preserved even
when a concurrent activation exceeds that cap; inspect and retire it explicitly.
Protection covers OpenRig's managed input paths, not external tmux tools or another
process writing directly to the terminal. Select off before writing lifecycle work
on an active pane; freshly created or respawned lifecycle shells have separate proof.

Examples:
  rig seat set-typing-guard dev-impl@my-rig --mode draft-aware --reason "preserve my draft"
  rig seat set-typing-guard review-r1@my-rig --mode urgent-only --reason "reviewing by hand"
  rig seat set-typing-guard dev-impl@my-rig --enabled true --reason "manual terminal"
`)
    .action(async (seat: string, opts: { enabled?: string; mode?: string; reason: string; json?: boolean }) => {
      if ((opts.enabled === undefined) === (opts.mode === undefined)
        || opts.enabled !== undefined && !["true", "false"].includes(opts.enabled)
        || opts.mode !== undefined && !["off", "draft-aware", "openrig-urgent", "urgent-only", "sends-only", "queue-only", "hold"].includes(opts.mode)) {
        console.error("Choose --enabled true|false or --mode off|draft-aware|openrig-urgent|urgent-only|sends-only|queue-only|hold.");
        process.exitCode = 1; return;
      }
      await guardRequest("POST", `/api/seat/set-typing-guard/${encodeURIComponent(seat)}`, {
        ...(opts.mode === undefined ? { enabled: opts.enabled === "true" } : { mode: opts.mode }), reason: opts.reason,
      }, opts.json);
    });
  cmd.command("set-hook-bridge").argument("<seat>")
    .requiredOption("--enabled <boolean>", "true opts this Claude seat in to its hook bridge; false opts it out")
    .requiredOption("--reason <text>").option("--json").description("Opt a Claude seat in or out of delivery through its launch-owned hook bridge")
    .addHelpText("after", `
Opted in, a Claude seat's next launch or restore adds three asyncRewake hooks (SessionStart, Stop, StopFailure) that
run one waiter for the seat, and a quick UserPromptSubmit marker. Messages to the seat are then queued and delivered
into its context at its next turn boundary: OpenRig doesn't type into its input box or touch a dialog. A seat mid-turn
gets them when the turn ends.

It takes effect only for an occupant launched with it, on Claude Code 2.1.287 or later, once its waiter has armed;
until then delivery is typed as before. With no live waiter (never armed, expired after the hook timeout, gone, or a
turn past 15 minutes), messages are typed after 20 s, and the sender is told the bridge wasn't available. The typing
guard's hold and levels still decide first. From a terminal with no seat identity, the change is recorded as
unattributed.

Each wake is one model turn on the seat's own login. A delivered message is recorded as handed to Claude's hook, not as
read or acted on: a queue row's claim and result stay with the agent.

Examples:
  rig seat set-hook-bridge dev-impl@my-rig --enabled true --reason "wake at turn boundaries"
  rig seat hook-bridge dev-impl@my-rig
`)
    .action(async (seat: string, opts: { enabled: string; reason: string; json?: boolean }) => {
      if (!["true", "false"].includes(opts.enabled)) { console.error("Choose --enabled true or false."); process.exitCode = 1; return; }
      await guardRequest("POST", `/api/hook-bridge/seat/${encodeURIComponent(seat)}`, { enabled: opts.enabled === "true", reason: opts.reason }, opts.json);
    });
  cmd.command("hook-bridge").argument("<seat>").option("--json")
    .description("Show a seat's hook bridge: opted in, effective for this occupant, its waiter, queued messages and wakes")
    .action(async (seat: string, opts: { json?: boolean }) => {
      await guardRequest("GET", `/api/hook-bridge/seat/${encodeURIComponent(seat)}`, undefined, opts.json);
    });
  cmd.command("set-wake-window").argument("<seat>")
    .requiredOption("--seconds <n>", "how long the first routine queue wake waits for others to share it, 1 to 20; 0 turns it off")
    .option("--reason <text>", "optional; the time and the requesting seat (or unattributed) are always recorded").option("--json").description("Set or turn off a seat's queue wake window (off by default)")
    .addHelpText("after", `
Off (the default), each queue row's wake goes as the row arrives. On, the seat's activity decides whether a window
opens: when a routine queue row that an agent creates or hands off (rig queue create, rig queue handoff) arrives for
this seat while it is observed idle at its prompt and no window is open, its wake waits this many seconds. Once open,
the routine rows that arrive for the seat join it until its fixed end or its cap of 20 rows, whatever the seat's
activity by then, and share the one wake; the wait is never extended. After the cap, the next row opens another window
only if the seat is idle. The rows themselves are recorded at once, as always. Turned off, the open window takes no more rows and still closes on time.

Urgent and critical rows skip the wait and are woken at once; the open window keeps its other rows. Direct sends,
explicit notifications, a registered person's rows and answers, OpenRig's own rows and notices, watchdog timers and
permission prompts never wait. The wake goes through
the usual queue delivery, typed or through the hook bridge, with the typing and draft guards unchanged; a row claimed,
closed or moved while it waited is left out of the wake, and a row for a new occupant of the seat (relaunched or handed
over while the window was open) never shares a wake with the previous occupant's rows. If the daemon stops with a window
open, its rows are woken at the next start, like any wake not yet delivered. The reason is optional; who made the change
and when are always recorded, and from a terminal with no seat identity the change is recorded as unattributed.

Examples:
  rig seat set-wake-window dev-impl@my-rig --seconds 3 --reason "bursts of handoffs"
  rig seat set-wake-window dev-impl@my-rig --seconds 0
  rig seat wake-window dev-impl@my-rig
`)
    .action(async (seat: string, opts: { seconds: string; reason?: string; json?: boolean }) => {
      if (!/^\d+$/.test(opts.seconds) || Number(opts.seconds) > 20) { console.error("Choose --seconds from 0 (off) to 20."); process.exitCode = 1; return; }
      await guardRequest("POST", `/api/seat/wake-window/${encodeURIComponent(seat)}`, { seconds: Number(opts.seconds), ...(opts.reason === undefined ? {} : { reason: opts.reason }) }, opts.json);
    });
  cmd.command("wake-window").argument("<seat>").option("--json")
    .description("Show a seat's queue wake window: its seconds (0 is off), who set it, when, and the reason if one was given")
    .action(async (seat: string, opts: { json?: boolean }) => {
      await guardRequest("GET", `/api/seat/wake-window/${encodeURIComponent(seat)}`, undefined, opts.json);
    });
  cmd.command("held-messages").argument("<seat>").option("--limit <n>", "Page size", "100").option("--offset <n>", "Page offset", "0").option("--id <id>", "Read one retained or retired record by ID").option("--json")
    .description("Read retained messages outside the protected terminal; reading never delivers them")
    .action(async (seat: string, opts: {limit: string; offset: string; id?: string; json?: boolean}) => {
      await guardRequest("GET", `/api/seat/held-messages/${encodeURIComponent(seat)}?limit=${encodeURIComponent(opts.limit)}&offset=${encodeURIComponent(opts.offset)}${opts.id ? `&id=${encodeURIComponent(opts.id)}` : ""}`, undefined, opts.json);
    });
  cmd.command("retire-held-message").argument("<seat>").argument("<id>").requiredOption("--reason <text>").option("--json")
    .description("Release one held message's active quota, preserving evidence; does not deliver or close work")
    .addHelpText("after", `
This works from an ordinary terminal as well as from a seat's shell. From a
managed seat's shell (OPENRIG_SESSION_NAME set), retirement is recorded under
that seat. Without a seat identity, it is recorded as "unattributed (no seat identity)".
The actor comes only from transport identity, never the request body or target.
Retirement requires a reason; it does not deliver, claim native consumption or close work.
`)
    .action(async (seat: string, id: string, opts: {reason: string; json?: boolean}) => {
      await guardRequest("POST", `/api/seat/retire-held-message/${encodeURIComponent(seat)}/${encodeURIComponent(id)}`, { reason: opts.reason }, opts.json);
    });


  cmd
    .command("status")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .option("--json", "JSON output for agents")
    .description("Show read-only seat handover observability status")
    .addHelpText("after", `
Examples:
  rig seat status spec-writer@openrig-pm
  rig seat status spec.writer@openrig-pm --json
  rig seat status spec.writer --json`)
    .action(async (seat: string, opts: { json?: boolean }) => {
      const deps = getDeps();
      const daemon = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(daemon, { json: opts.json })) return;

      const client = deps.clientFactory(getDaemonUrl(daemon));
      const res = await client.get<SeatStatusResponse | SeatStatusError>(`/api/seat/status/${encodeURIComponent(seat)}`);
      if (res.status < 400 && (res.data as SeatStatusResponse).declaresCodexToolHooks) {
        // The daemon asks Codex here, so it gets longer, and a failed read leaves the rest of the status as it is.
        const hooks = await client.get<{ hooks?: SeatStatusResponse["codexToolHooks"] }>(`/api/seat/codex-tool-hooks/${encodeURIComponent(seat)}`, { timeoutMs: 15_000 })
          .then((answer) => answer.status < 400 ? answer.data.hooks : undefined, () => undefined);
        if (hooks) (res.data as SeatStatusResponse).codexToolHooks = hooks;
      }

      if (opts.json) {
        console.log(terminalJson(res.data, 2));
        if (res.status >= 400) process.exitCode = res.status >= 500 ? 2 : 1;
        return;
      }

      if (res.status >= 400) {
        const error = res.data as SeatStatusError;
        printSeatError(error, `Seat status failed (HTTP ${res.status})`);
        process.exitCode = res.status >= 500 ? 2 : 1;
        return;
      }

      printHuman(res.data as SeatStatusResponse);
    });

  cmd
    .command("handover")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .option("--source <source>", "Source: fresh (default; launches a new agent), discovered:<id> (operator-prepared), fork:<seat> (native fork of that seat's conversation, by its session name), or rebuild (fresh agent primed from the seat's durable artifacts).")
    .option("--reason <reason>", "Why the handover is happening")
    .option("--operator <address>", "Operator initiating the handover")
    .option("--expect-occupant <generation>", EXPECT_OCCUPANT_HELP)
    .option("--dry-run", "Plan the handover without changing topology")
    .option("--recover", "Adopt the running successor of a handover that failed after launching it, keeping its conversation (needs --reason; not with --source or --dry-run)")
    .option("--json", "JSON output for agents")
    .description("Hand a seat to a successor (two-phase). Pass --dry-run to plan without changing topology.")
    .addHelpText("after", `
Examples:
  rig seat handover spec-writer@openrig-pm --reason context-wall --dry-run
  rig seat handover spec-writer@openrig-pm --source rebuild --reason context-wall --dry-run --json
  rig seat handover spec-writer@openrig-pm --source fork:0b0165d7 --reason successor-test --operator orch-lead@openrig-pm --dry-run
  rig seat handover spec-writer@openrig-pm --source discovered:01H... --reason mvp-proof --json
  rig seat handover spec-writer@openrig-pm --recover --reason "adopt the successor the failed handover left running"`)
    .action((seat: string, opts: HandoverActionOpts) => runSeatHandover(seat, opts, getDeps()));

  // OPR.0.4.3.26 — seat-recovery VIEW retarget. Points an already-attached tmux
  // client at the seat's canonical session/window. VIEW-ONLY: never mutates
  // routing/queue/transcript/identity, never launches an agent, never kills a
  // session. Composes AFTER reconcile-session / handover as a distinct step.
  cmd
    .command("switch-client")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .option("--to-window <n>", "Target window index (default: 0, the canonical seat window)")
    .option("--client <id>", "Target a specific attached tmux client (required when multiple are attached)")
    .option("--json", "JSON output for agents")
    .description("Retarget an attached tmux client's view to the seat's canonical session (view-only)")
    .addHelpText("after", `
Retargets what a client SEES; it never changes OpenRig routing, queue addresses,
transcripts, or seat bindings. Repair routing first with rig reconcile-session /
rig seat handover, THEN retarget the view. Examples:
  rig seat switch-client dev-impl@my-rig
  rig seat switch-client dev-impl@my-rig --to-window 1
  rig seat switch-client dev-impl@my-rig --client /dev/ttys003 --json`)
    .action(async (seat: string, opts: { toWindow?: string; client?: string; json?: boolean }) => {
      let toWindow: number | undefined;
      if (opts.toWindow != null) {
        const n = Number(opts.toWindow);
        if (!Number.isInteger(n) || n < 0) {
          const error: SeatStatusError = {
            ok: false,
            code: "invalid_window",
            message: `Invalid --to-window "${opts.toWindow}": must be a non-negative integer.`,
          };
          if (opts.json) {
            console.log(JSON.stringify(error, null, 2));
          } else {
            printSeatError(error, "Invalid --to-window");
          }
          process.exitCode = 2;
          return;
        }
        toWindow = n;
      }

      const deps = getDeps();
      const daemon = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(daemon, { json: opts.json })) return;

      const client = deps.clientFactory(getDaemonUrl(daemon));
      const res = await client.post<SeatSwitchClientResponse | SeatStatusError>(
        `/api/seat/switch-client/${encodeURIComponent(seat)}`,
        { client: opts.client, toWindow },
      );

      if (opts.json) {
        console.log(JSON.stringify(res.data, null, 2));
        if (res.status >= 400) process.exitCode = res.status >= 500 ? 2 : 1;
        return;
      }

      if (res.status >= 400) {
        printSeatError(res.data as SeatStatusError, `Seat switch-client failed (HTTP ${res.status})`);
        process.exitCode = res.status >= 500 ? 2 : 1;
        return;
      }

      printHumanSwitchClient(res.data as SeatSwitchClientResponse);
    });

  // OPR.0.3.4.10 — clear stuck attention_required / failed startup_status.
  cmd
    .command("clear-attention")
    .argument("<session>", "Canonical session name (e.g. dev-impl@my-rig)")
    .option("--reason <text>", "Attest startup or subset-restore attention, acknowledge a full restore's attention its checks can't settle (recovery stays unproven), or say a prompt the latest hook names is gone; cannot bypass pane-identity checks")
    .option("--json", "JSON output for agents")
    .description("Reconcile seat attention using the checks for its attention class")
    .addHelpText("after", `
Examples:
  rig seat clear-attention dev-impl@my-rig
  rig seat clear-attention dev-impl@my-rig --reason "founder re-authed, confirmed live"
  rig seat clear-attention dev-impl@my-rig --json

--reason can acknowledge startup-status and subset-restore attention. It can
also say a prompt is gone: when the seat's latest hook still says it waits on a
person (a permission prompt declined or answered with no hook after) and sends
are refused, --reason "<what you saw>" records the prompt cleared. Each send
still checks the pane for a prompt it recognizes. A full restore's attention is
first checked against the live seat; when that check can't settle it, --reason
acknowledges it and prints what stays unproven. The outcome stays as it was:
acknowledgment never records the conversation as resumed. It covers only the
attempt and occupant you addressed: a newer occupant, a changed binding or
token, or a restore that includes the seat while it was checked is not
acknowledged. It does not bypass pane-identity checks.
If the recorded native token needs correction and you know the actual token:
${process.platform === "win32" ? "In PowerShell:\n" : ""}  ${resumeTokenStdinExample("dev-impl@my-rig", "verified native token")}
Then rerun clear-attention to check the live evidence. Setting the token alone,
or stopping and relaunching the seat, does not prove continuity.
reconcile-session adopts a binding; it does not clear a failed full-restore
attempt. Use clear-attention for that: the recorded token must match the live
foreground process and its pane must be usable. This check sends no input.
Version-named Claude processes behind a shell need an OS executable-path
witness (Linux /proc or macOS proc_pidpath). If that read is unavailable, the
identity remains unverified; a version number alone cannot clear it.
`)
    .action(async (session: string, opts: { reason?: string; json?: boolean }) => {
      const deps = getDeps();
      const status = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(status, { json: opts.json })) return;
      const client = deps.clientFactory(getDaemonUrl(status));
      const res = await client.post<Record<string, unknown>>(
        `/api/sessions/${encodeURIComponent(session)}/clear-attention`,
        opts.reason ? { reason: opts.reason } : {},
        { headers: terminalAuthHeaders() },
      );
      if (opts.json) {
        console.log(JSON.stringify(res.data));
        if (res.status >= 400) process.exitCode = 1;
        return;
      }
      if (res.status >= 400) {
        const code = res.data["code"] as string | undefined;
        const detail = res.data["detail"] as string | undefined;
        console.error(`${code ?? "error"}: ${detail ?? String(res.data["error"] ?? "unknown")}`);
        process.exitCode = 1;
        return;
      }
      const ack = res.data["acknowledgment"] as { attemptId?: number; from?: string; unproven?: { code?: string; detail?: string };
        paneIdentity?: string } | undefined;
      if (ack) {
        console.log(`Acknowledged ${session}'s full-restore attention (attempt ${ack.attemptId}, ${ack.from}): recovery not proven (${ack.unproven?.code}: ${ack.unproven?.detail})`
          + (ack.paneIdentity === "unverified" ? ". Its pane identity is still unverified; only live evidence clears that." : ""));
        return;
      }
      const clearedBy = res.data["clearedBy"] as string | undefined;
      const from = res.data["from"] as string | undefined;
      console.log(`Cleared ${session}: ${from} -> ready (${clearedBy})`);
      if (typeof res.data["detail"] === "string") console.log(res.data["detail"]);
    });

  // S5 (OPR.0.5.4.7) — the seat-lifecycle verb surface: set-model / stop / clean.
  // Thin CLI over the daemon's SeatLifecycleService; refusals print message +
  // guidance + match list exactly as the daemon named them.
  const runLifecycleVerb = async (
    path: "set-terminal-policy" | "set-model" | "set-env" | "set-env-cas" | "set-startup-text" | "set-cwd" | "set-launch-wrapper" | "record-runtime-home" | "set-effort" | "set-statusline-throttle" | "set-permissions" | "set-permissions-to" | "launch" | "launch-plan" | "continue" | "stop" | "clean" | "restart" | "restart-plan" | "restart-verify",
    seat: string,
    body: Record<string, unknown>,
    opts: { json?: boolean },
    printOk: (data: Record<string, unknown>) => void,
    /** #3766: a Claude seat's restart answers plan_required with the plan it would run; this prints it and returns the
     *  body to send again with that plan's fingerprint. A Codex seat's restart never asks. */
    onPlanRequired?: (plan: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void> => {
    const deps = getDeps();
    const daemon = await getDaemonStatus(deps.lifecycleDeps);
    if (!daemonStatusGuard(daemon, { json: opts.json })) return;
    const client = deps.clientFactory(getDaemonUrl(daemon));
    let res;
    try {
      const route = `/api/seat/${path}/${encodeURIComponent(seat)}`;
      res = path === "stop" && body["stopScopes"] === true
        ? await client.post<Record<string, unknown>>(route, body, { timeoutMs: 150_000 })
        // set-model waits for any operation already holding the seat, such as a restart (it's saved after it).
        : path === "launch" || path === "continue" || path === "restart" || path === "restart-verify" || path === "set-model"
        ? await client.post<Record<string, unknown>>(route, body, { timeoutMs: SEAT_LAUNCH_TIMEOUT_MS })
        // #260: a dynamic Claude mode waits up to 5 s for the capability query before the
        // daemon answers, so the 5 s default deadline would abort before its refusal arrives.
        // A Codex profile change runs the native profile check (up to 10 s) before answering.
        : path === "set-permissions"
          ? await client.post<Record<string, unknown>>(route, body, { timeoutMs: (body as Record<string, unknown>)["codexProfile"] !== undefined ? 30_000 : 10_000 })
          // #3766: a Claude seat's plan reads the target's --help (2 s cap) and --version (5 s cap) and the bridge's own
          // version read, in series: a newly updated Claude's cold start can take longer than the 5 s default.
          : path === "restart-plan"
            ? await client.post<Record<string, unknown>>(route, body, { timeoutMs: 30_000 })
            : await client.post<Record<string, unknown>>(route, body);
      const plan = res.data["plan"];
      if (onPlanRequired && res.status === 400 && res.data["code"] === "plan_required" && plan && typeof plan === "object") {
        res = await client.post<Record<string, unknown>>(route, onPlanRequired(plan as Record<string, unknown>), { timeoutMs: SEAT_LAUNCH_TIMEOUT_MS });
      }
    } catch (err) {
      // #5036: a daemon older than compare-and-set has no /set-env-cas route and answers 404. Refuse loudly; never fall
      // back to the unconditional /set-env route, which would apply the write without the expectation. Only affirmative
      // framework-level 404 plain text counts as a missing route; an empty/unreadable body may be a current daemon's
      // business 404 whose answer was lost, so let it reach the generic handler instead of blaming an old daemon.
      if (path === "set-env-cas" && err instanceof DaemonResponseError && err.status === 404
        && /^(?:404\s+)?not\s*found$/i.test(err.bodySnippet.trim())) {
        const unsupported = {
          ok: false as const, code: "env_cas_unsupported", status: 404,
          message: "The daemon does not support compare-and-set for set-env (the /api/seat/set-env-cas endpoint is missing; it may be older than this CLI).",
          guidance: "Upgrade and restart the daemon, or remove --expect/--expect-absent and retry without a condition. Nothing was saved: the conditional request was not applied through the unconditional endpoint.",
        };
        if (opts.json) console.log(JSON.stringify(unsupported, null, 2));
        else printSeatError(unsupported as unknown as SeatStatusError, "Seat set-env failed (HTTP 404)");
        process.exitCode = 1;
        return;
      }
      // A record's answer can be lost in more ways than a timeout: a connection lost after the request was sent, or a
      // response that couldn't be read. Each may follow a recorded home, so each keeps the operation id.
      const recordAnswerLost = (path === "record-runtime-home" || path === "set-startup-text") && (err instanceof DaemonConnectionError || err instanceof DaemonResponseError);
      if ((path !== "launch" && path !== "launch-plan" && path !== "continue" && path !== "restart" && path !== "set-cwd" && path !== "set-startup-text"
        && path !== "record-runtime-home" && path !== "set-model") || !(err instanceof DaemonTimeoutError || recordAnswerLost)) throw err;
      const lost = err instanceof DaemonTimeoutError ? "The CLI timed out waiting for the daemon"
        : err instanceof DaemonResponseError ? "The daemon's answer couldn't be read" : "The connection to the daemon was lost";
      const error = path === "set-startup-text" ? {
        ok: false as const, code: "startup_text_outcome_unknown", status: "unknown",
        message: body["expectedRevision"] === undefined ? `${lost}; no change was requested.` : `${lost}; saved startup text may or may not have changed.`,
        guidance: `Inspect the saved revision and text before retrying: rig seat set-startup-text ${seat} --inspect`,
      } : path === "record-runtime-home" ? {
        ok: false as const,
        code: "record_runtime_home_outcome_unknown",
        status: "unknown",
        message: `${lost}; the runtime home may or may not have been recorded.`,
        guidance: `Run the same command again with --operation-id ${String(body["operationId"])}: it returns what was recorded, or records it once.`,
      } : path === "set-model" ? {
        ok: false as const,
        code: "set_model_outcome_unknown",
        status: "unknown",
        message: `${lost}. A model change waits for any operation holding the seat, such as a restart, so it may still be saved.`,
        guidance: "Running the same command again is safe: it waits its turn, then says whether the change was already saved.",
      } : path === "restart" ? {
        ok: false as const,
        code: "restart_outcome_unknown",
        status: "unknown",
        message: "The CLI timed out waiting for the daemon; the in-place restart may still be in progress.",
        guidance: `Check the outcome before running it again: rig seat restart ${seat} --keep-conversation --plan refuses with restart_in_progress while it is still running, then shows its result as lastRestart.`,
      } : {
        ok: false as const,
        code: path === "launch-plan" ? "launch_plan_timeout" : `${path.replaceAll("-", "_")}_outcome_unknown`,
        status: "unknown",
        message: path === "launch-plan" ? "The read-only launch preview timed out; no launch was requested." : `The CLI timed out waiting for the daemon; the ${path === "set-cwd" ? "directory change" : path === "continue" ? "continuation" : "launch"} may still be in progress.`,
        guidance: path === "launch-plan" ? "Retry the preview when the daemon responds." : `Check the outcome before retrying: rig seat status ${seat}`,
      };
      if (opts.json) console.log(JSON.stringify(error, null, 2));
      else printSeatError(error, error.message);
      process.exitCode = 1;
      return;
    }
    if (path === "stop" && body["stopScopes"] === true && res.status < 400 && !res.data["scopeStop"]) {
      res = { ...res, status: 502, data: { ...res.data, ok: false, code: "scope_cleanup_unreported",
        message: "The daemon did not report scope cleanup; the session may have stopped. Upgrade the daemon before using --stop-scopes." } };
    }
    if (path === "set-terminal-policy" && body["ownTeamOnly"] === true && res.status < 400
      && (res.data["config"] as { ownTeamOnly?: unknown } | undefined)?.ownTeamOnly !== true) {
      res = { ...res, status: 502, data: { ...res.data, ok: false, code: "team_scope_unconfirmed",
        message: "The daemon did not confirm the own-team restriction; other terminal policy choices may have been saved. Upgrade and restart the daemon, then read rig seat status before relying on this choice." } };
    }
    // #5036: a JSON 404 from an older daemon's missing CAS route is the same unsupported signal as a thrown 404.
    // A current daemon also answers 404 for a business error (seat_not_found) with a body code; that must surface as the
    // real error rather than being misreported as a missing route. Only a 404 without a business code means the route is absent.
    const casBusiness404 = res.status === 404
      && !!res.data && typeof res.data === "object"
      && typeof (res.data as { code?: unknown }).code === "string";
    if (path === "set-env-cas" && res.status === 404 && !casBusiness404) {
      const unsupported = {
        ok: false as const, code: "env_cas_unsupported", status: 404,
        message: "The daemon does not support compare-and-set for set-env (the /api/seat/set-env-cas endpoint is missing; it may be older than this CLI).",
        guidance: "Upgrade and restart the daemon, or remove --expect/--expect-absent and retry without a condition. Nothing was saved: the conditional request was not applied through the unconditional endpoint.",
      };
      if (opts.json) console.log(JSON.stringify(unsupported, null, 2));
      else printSeatError(unsupported as unknown as SeatStatusError, "Seat set-env failed (HTTP 404)");
      process.exitCode = 1;
      return;
    }
    // A restart that ran answers 200 with its outcome; only a verified replacement exits 0. Likewise
    // --verify answers 200 with its outcome, and only `moved` exits 0.
    // A Claude seat's restart (#3766) succeeds as restarted, or as nothing_to_change when it didn't need one.
    const restartOk = res.data["runtime"] === "claude-code"
      ? res.data["outcome"] === "restarted" || res.data["outcome"] === "nothing_to_change"
      : res.data["outcome"] === "restarted_account_unverified";
    const restartFailed = res.status < 400 && (
      (path === "restart" && !restartOk)
      || (path === "restart-verify" && (res.data["runtime"] === "claude-code"
        ? !(res.data["cutover"] as { state?: string } | undefined)?.state?.startsWith("verified") || (res.data["conversation"] as { state?: string } | undefined)?.state === "unproven"
        : res.data["outcome"] !== "moved")));
    if (opts.json) {
      console.log(JSON.stringify(res.data, null, 2));
      if (res.status >= 400) process.exitCode = res.status >= 500 ? 2 : 1;
      else if (restartFailed) process.exitCode = 1;
      return;
    }
    if (restartFailed) process.exitCode = 1;
    if (path === "launch" || path === "launch-plan" || path === "continue" || path === "restart" || path === "restart-plan" || path === "set-cwd" || path === "set-launch-wrapper") {
      for (const warning of (res.data["warnings"] as string[] | undefined) ?? []) console.warn(`Warning: ${warning}`);
    }
    if (res.status >= 400) {
      const error = path === "continue" && res.data["code"] === "continuation_unavailable"
        ? {
          ...res.data,
          message: "No verified pending startup-context delivery exists for this occupant. It is unknown whether context was already delivered or was never pending.",
          guidance: `Inspect its current state: rig seat status ${shellQuote(seat)}`,
        }
        : res.data;
      printSeatError(error as unknown as SeatStatusError, `Seat ${path === "set-env-cas" ? "set-env" : path} failed (HTTP ${res.status})`);
      process.exitCode = res.status >= 500 ? 2 : 1;
      return;
    }
    printOk(res.data);
  };

  const terminalPolicy = cmd.command("set-terminal-policy")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .requiredOption("--preset <preset>", "no-peer-interventions, help-within-instructions, full-control")
    .option("--helper <addresses...>", "Named helpers covered by the delegated instruction")
    .option("--rig-default", "Set this rig's default for newly added seats only, leaving existing seats unchanged")
    .option("--own-team-only", "Limit this caller's team starts and stops to its own team", false)
    .requiredOption("--reason <text>", "Delegating instruction and audit reason")
    .option("--operator <address>", "Audit attribution outside a managed seat")
    .option("--json", "JSON output for agents")
    .description("Choose terminal interventions and the caller's team start/stop scope")
    .addHelpText("after", "\nReplaces the complete choice. Exceptions take allow or deny; model covers effort too.\nPeer presets never change self/OpenRig authority unless its exception is supplied. No native permissions or interruption levels change.\n--own-team-only is off when omitted. It checks this caller's whole-team starts/stops and fleet restore by team ID; fresh generations are outside its own team.\nSingle-agent start, stop and restart in another team are not covered. Other interventions are guidance-only. The existing dangerous send override and its guards are unchanged.");
  for (const scope of ["peer", "self", "openrig"]) for (const action of ["compaction", "model"])
    terminalPolicy.option(`--${scope}-${action} <decision>`, `Explicit ${scope} ${action} exception: allow or deny`);
  terminalPolicy.action(async (seat: string, opts: Record<string, unknown> & { json?: boolean }) => {
    const exceptions: Record<string, Record<string, unknown>> = {};
    for (const scope of ["peer", "self", "openrig"]) for (const action of ["compaction", "model"]) {
      const value = opts[scope + action[0]!.toUpperCase() + action.slice(1)];
      if (value !== undefined) (exceptions[scope] ??= {})[action] = value;
    }
    await runLifecycleVerb("set-terminal-policy", seat, { preset: opts.preset, helpers: opts.helper ?? [],
      exceptions, ownTeamOnly: opts.ownTeamOnly === true, rigDefault: opts.rigDefault === true, reason: opts.reason, operator: opts.operator }, opts,
      data => { console.log(String(data["effect"])); console.log(`Read the account: rig seat status ${shellQuote(seat)}`); });
  });

  // #4420: move a seat's open queue rows to a differently named seat on this daemon.
  cmd
    .command("move-work")
    .argument("<source>", "The seat whose open work moves (canonical session name or logical id)")
    .requiredOption("--to <destination>", "The seat that receives it, on this daemon (another rig is fine)")
    .option("--dry-run", "Show the plan (each row's state and planned action, attached watchdog jobs, and what is left out) and change nothing; with --json, also row facts and job targets, hashes and attachments")
    .option("--plan <file>", "Move only the rows and watchdog jobs in this dry run's JSON output; changed entries are skipped and reported")
    .option("--strict", "With --plan: if any row or watchdog job changed or arrived since the preview, move nothing")
    .option("--move-id <id>", "Retry a move whose answer was lost: the same id finishes that move and never moves new work")
    .option("--reason <text>", "Why the work moves; recorded on each moved row")
    .option("--operator <address>", "Operator recorded when no session identity is present")
    .option("--json", "JSON output for agents")
    .description("Move a seat's open queue rows and eligible watchdog jobs to another seat on this daemon; the source keeps running and keeps its address")
    .action(async (source: string, opts: { to: string; dryRun?: boolean; plan?: string; strict?: boolean; moveId?: string; reason?: string; operator?: string; json?: boolean }) => {
      let plan: unknown;
      if (opts.plan !== undefined) {
        try {
          const parsed = JSON.parse(readFileSync(opts.plan, "utf8")) as { source?: { nodeId?: unknown }; destination?: { nodeId?: unknown }; members?: unknown; jobs?: unknown };
          if (typeof parsed.source?.nodeId !== "string" || typeof parsed.destination?.nodeId !== "string" || !Array.isArray(parsed.members)
            || (parsed.jobs !== undefined && !Array.isArray(parsed.jobs))) throw new Error("not a dry run");
          plan = { sourceNodeId: parsed.source.nodeId, destinationNodeId: parsed.destination.nodeId, members: parsed.members,
            ...(Array.isArray(parsed.jobs) ? { jobs: parsed.jobs } : {}) };
        } catch { console.error(`Cannot read a dry run's rows and watchdog jobs from ${opts.plan}; save the output of --dry-run --json and pass that file.`); process.exitCode = 1; return; }
      }
      if (opts.strict && plan === undefined) { console.error("--strict needs --plan <file>."); process.exitCode = 1; return; }
      const moveId = opts.dryRun ? undefined : opts.moveId ?? `move-${randomUUID()}`;
      // Printed before sending, so an interrupted caller still has it; on stderr in JSON mode, so stdout stays JSON.
      if (moveId) (opts.json ? console.error : console.log)(`Move id: ${moveId} (if the answer is lost, run the same command with --move-id ${moveId})`);
      const deps = getDeps();
      const daemon = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(daemon)) return;
      const client = deps.clientFactory(getDaemonUrl(daemon));
      let res;
      try {
        res = await client.post<Record<string, unknown>>("/api/seat/move-work", {
          source, destination: opts.to, dryRun: Boolean(opts.dryRun), ...(moveId ? { moveId } : {}),
          ...(plan !== undefined ? { plan } : {}), strict: Boolean(opts.strict),
          ...(opts.reason ? { reason: opts.reason } : {}), ...(opts.operator ? { operator: opts.operator } : {}),
        }, { timeoutMs: 60_000 });
      } catch (err) {
        if (moveId && (err instanceof DaemonTimeoutError || err instanceof DaemonConnectionError || err instanceof DaemonResponseError)) {
          console.error(`The move's answer was lost (${(err as Error).message}). Its outcome is unknown: run the same command with --move-id ${moveId} to finish it; nothing moves twice.`);
          process.exitCode = 1;
          return;
        }
        throw err;
      }
      const data = res.data;
      const refused = data["ok"] !== true || res.status >= 400;
      if (opts.json) { console.log(JSON.stringify(data, null, 2)); if (refused) process.exitCode = 1; return; }
      if (refused) {
        console.error(`${String(data["code"] ?? res.status)}: ${String(data["message"] ?? data["error"] ?? "the daemon refused the move")}`);
        for (const d of (data["drift"] as Array<{ qitemId?: string; jobId?: string; change: string }> | undefined) ?? []) console.error(`  ${d.qitemId ?? `watchdog ${d.jobId ?? "unknown"}`}: ${d.change}`);
        process.exitCode = 1;
        return;
      }
      const from = (data["source"] as { session: string }).session;
      const to = (data["destination"] as { session: string }).session;
      type Member = { qitemId: string; state: string; action: { kind: string; wake?: string; reason?: string } };
      type Outcome = { qitemId: string; outcome: string; state?: string; wake?: string; reason?: string; alreadyRecorded?: boolean; reconcile?: string };
      type JobPlan = { jobId: string; policy: string; action: { kind: string; reason?: string }; lastOccurrence?: { status: string; targetSession?: string | null; occurrenceId?: string } };
      type JobOutcome = { jobId: string; outcome: string; targetSession?: string; reason?: string; lastOccurrence?: JobPlan["lastOccurrence"] };
      const omitted = (data["omitted"] as Array<{ qitemId: string; state: string; reason: string }> | undefined) ?? [];
      const nothing = data["nothingToMove"] as { message: string } | undefined;
      if (nothing) { console.log(`${nothing.message.charAt(0).toUpperCase()}${nothing.message.slice(1)}. Nothing changed.`); return; }
      if (data["dryRun"]) {
        const members = data["members"] as Member[];
        const jobs = (data["jobs"] as JobPlan[] | undefined) ?? [];
        console.log(`Plan: move ${members.filter(m => m.action.kind === "move").length} of ${members.length} open row(s), retarget ${jobs.filter(j => j.action.kind === "move").length} of ${jobs.length} watchdog job(s) from ${from} to ${to}. Nothing changed.`);
        for (const m of members) console.log(`  ${m.qitemId} (${m.state}): ${m.action.kind === "move" ? `move; ${m.action.wake}` : `skip: ${m.action.reason}`}`);
        for (const j of jobs) {
          const last = j.lastOccurrence ? `; last occurrence ${j.lastOccurrence.status}${j.lastOccurrence.targetSession ? ` to ${j.lastOccurrence.targetSession}` : ""}` : "";
          console.log(`  watchdog ${j.jobId} (${j.policy}): ${j.action.kind === "move" ? `retarget to ${to}` : `skip: ${j.action.reason ?? "not eligible"}`}${last}`);
        }
        for (const o of omitted) console.log(`  ${o.qitemId} (${o.state}): left out: ${o.reason}`);
        return;
      }
      const outcomes = data["outcomes"] as Outcome[];
      const jobOutcomes = (data["jobOutcomes"] as JobOutcome[] | undefined) ?? [];
      console.log(`${data["retry"] ? "Retried" : "Moved"} ${outcomes.filter(o => o.outcome === "moved").length} of ${outcomes.length} row(s) and retargeted ${jobOutcomes.filter(o => o.outcome === "moved").length} of ${jobOutcomes.length} watchdog job(s) from ${from} to ${to} (move ${String(data["moveId"])}).`);
      for (const o of outcomes) console.log(`  ${o.qitemId}: ${o.outcome}${o.alreadyRecorded ? " (already recorded)" : ""}${o.outcome === "moved" ? `; ${o.wake ?? ""}` : `: ${o.reason ?? ""}`}`);
      for (const j of jobOutcomes) {
        const last = j.lastOccurrence ? `; last occurrence ${j.lastOccurrence.status}${j.lastOccurrence.targetSession ? ` to ${j.lastOccurrence.targetSession}` : ""}` : "";
        console.log(`  watchdog ${j.jobId}: ${j.outcome}${j.targetSession ? ` to ${j.targetSession}` : ""}${j.reason ? `: ${j.reason}` : ""}${last}`);
      }
      for (const d of (data["drift"] as Array<{ qitemId?: string; jobId?: string; change: string }> | undefined) ?? []) console.log(`  ${d.qitemId ?? `watchdog ${d.jobId ?? "unknown"}`}: changed since the preview: ${d.change}`);
      const notIncluded = (data["notIncluded"] as string[] | undefined) ?? [];
      if (notIncluded.length) console.log(`  Rows not in the plan, so not moved: ${notIncluded.join(", ")}`);
      const notIncludedJobs = (data["notIncludedJobs"] as string[] | undefined) ?? [];
      if (notIncludedJobs.length) console.log(`  Watchdog jobs not in the plan, so not retargeted: ${notIncludedJobs.join(", ")}`);
      for (const o of omitted) console.log(`  ${o.qitemId} (${o.state}): left out: ${o.reason}`);
      // An in-progress row gets no wake of its own: the move makes one pending row for the destination that lists them.
      const inProgress = outcomes.filter(o => o.outcome === "moved" && o.reconcile);
      if (inProgress.length) {
        console.log(`In progress, moved without a wake of their own; ${to} should check each before continuing:`);
        for (const o of inProgress) console.log(`  ${o.qitemId}: ${o.reconcile}`);
      }
      const notice = data["notice"] as { qitemId: string; alreadyRecorded?: boolean; erased?: boolean } | undefined;
      if (notice?.alreadyRecorded) console.log(`An earlier try of this move sent ${to} the queue row ${notice.qitemId} that lists them${notice.erased ? "; that row has since been erased" : ""}.`);
      else if (notice) console.log(`${to} has a new queue row that lists them: ${notice.qitemId}`);
    });

  cmd
    .command("set-permissions")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .option("--mode <mode>", "floor, full_bypass, inherit, or a Claude mode supported by the bound managed launch context")
    .option("--rules <file>", "JSON allow/ask/deny lists for this Claude seat; replaces its recorded rules without changing its mode")
    .option("--auto-mode <file>", "JSON Claude autoMode block for this seat; replaces its recorded block without changing its mode")
    .option("--deny-instead-of-prompting <true|false|inherit>", "Claude prompt handling at the next managed launch; inherit clears only this seat's choice")
    .option("--clear-auto-mode", "Clear this Claude seat's recorded autoMode block")
    .option("--denied-mcp-servers <names...>", "OpenRig passes these names to Claude Code as deniedMcpServers for this Claude seat; replaces its recorded list without changing its mode")
    .option("--clear-denied-mcp-servers", "Clear this Claude seat's recorded denied MCP server list")
    .option("--codex-permissions <file>", "JSON sandbox/approval envelope, or filesystem policy, for this Codex seat; replaces its recorded mode")
    .option("--codex-profile <name>", "Codex config profile for this seat, or inherit to clear it; approval stays with the envelope or session")
    .requiredOption("--reason <text>", "Reason for the audited future-launch selection")
    .option("--operator <address>", "Operator recorded on the audit event when no session identity is present")
    .option("--json", "JSON output for agents")
    .description("Select native permissions for future managed launches; no relaunch or work-posture change")
    .addHelpText("after", "\nUse inherit to clear this seat's explicit selection. Current native processes, history, rules and hooks remain unchanged. A later lifecycle action needs its own authorization.\nClaude --mode changes apply at the next managed launch, including a restore that resumes the conversation. In-place restart --keep-conversation uses the launch-time arguments, even with --restart-anyway: permission flags apply again; with none, Claude's own resume decides the mode. For a stopped seat, rig launch <rig> <node> --plan previews restore selection (requires a snapshot). Use the selected snapshot ID with rig launch <rig> <node> --snapshot-id <id>; a non-pod seat needs that explicit ID to restore rather than start a new session. A running seat is left unchanged. A fresh launch starts a new conversation; preview it without changes: rig seat launch <seat> --fresh --plan.\n--deny-instead-of-prompting true|false|inherit records only this Claude seat's choice for its next launch. Claude 2.1.319+ honors true from any user, managed or --settings source; false and inherit cannot cancel another true.\n--rules takes a JSON object with allow, ask and deny lists; ask lists rules Claude asks about before running, even when an allow rule also matches (its native permissions.ask). Use empty lists to clear the seat rules. It does not remove inherited grants or change the running process. An older OpenRig without ask rules refuses to launch a seat whose rules include ask: before downgrading, record the rules without ask.\n--auto-mode takes a JSON object with Claude's environment, allow, soft_deny and hard_deny lists of prose entries, and optionally classifyAllShell. Claude adds them to your user and managed auto mode settings. Without \"$defaults\", a list may replace Claude's built-in entries for that section, unless another scope (user or managed settings) keeps \"$defaults\" there; OpenRig warns but doesn't add it. claude auto-mode config shows the effective lists. --clear-auto-mode stops OpenRig passing a block; user and managed settings are unaffected.\n--denied-mcp-servers takes server names, each quoted if it has spaces, such as \"claude.ai Slack\". --clear-denied-mcp-servers stops OpenRig passing a list. In-place restart --keep-conversation keeps the list the running process was launched with.\n--codex-permissions takes a JSON object: sandbox (workspace-write or read-only), approval (never, on-request, or untrusted on Codex before 0.149.0), and for workspace-write network_access, writable_roots (absolute paths), exclude_tmpdir_env_var and exclude_slash_tmp. Or, in place of sandbox and those fields, filesystem: a nonempty mapping of absolute paths, ~/paths or native special paths such as :minimal and :workspace_roots to read, write or deny, with approval never or on-request and an optional network_access. It replaces a recorded mode; --mode replaces the envelope. Full access stays --mode full_bypass.\n--codex-profile reports an absent, changed or unchecked profile file without refusing; a profile that fails to load is refused.")
    .action(async (seat: string, opts: { mode?: string; rules?: string; autoMode?: string; clearAutoMode?: boolean; denyInsteadOfPrompting?: string; deniedMcpServers?: string[]; clearDeniedMcpServers?: boolean; codexPermissions?: string; codexProfile?: string; reason: string; operator?: string; json?: boolean }) => {
      if ([opts.mode, opts.rules, opts.autoMode, opts.clearAutoMode, opts.denyInsteadOfPrompting, opts.deniedMcpServers, opts.clearDeniedMcpServers, opts.codexPermissions, opts.codexProfile].filter(value => value !== undefined).length !== 1) {
        console.error("Choose exactly one of --mode, --rules <file>, --auto-mode <file>, --clear-auto-mode, --deny-instead-of-prompting <true|false|inherit>, --denied-mcp-servers <names...>, --clear-denied-mcp-servers, --codex-permissions <file> or --codex-profile <name>."); process.exitCode = 1; return;
      }
      if (opts.denyInsteadOfPrompting !== undefined && !["true", "false", "inherit"].includes(opts.denyInsteadOfPrompting)) {
        console.error("--deny-instead-of-prompting must be true, false or inherit."); process.exitCode = 1; return;
      }
      let autoMode: unknown;
      if (opts.autoMode !== undefined) {
        try { autoMode = JSON.parse(readFileSync(opts.autoMode, "utf8")); }
        catch { console.error(`Cannot read JSON from ${opts.autoMode}; provide an autoMode mapping.`); process.exitCode = 1; return; }
      }
      let rules: unknown;
      if (opts.rules !== undefined) {
        try { rules = JSON.parse(readFileSync(opts.rules, "utf8")); }
        catch { console.error(`Cannot read JSON rules from ${opts.rules}; provide an allow/ask/deny mapping.`); process.exitCode = 1; return; }
      }
      let codexPermissions: unknown;
      if (opts.codexPermissions !== undefined) {
        try { codexPermissions = JSON.parse(readFileSync(opts.codexPermissions, "utf8")); }
        catch { console.error(`Cannot read JSON from ${opts.codexPermissions}; provide a sandbox/approval or filesystem mapping.`); process.exitCode = 1; return; }
      }
      const choice = opts.rules !== undefined ? { rules } : opts.autoMode !== undefined ? { autoMode } : opts.clearAutoMode ? { autoMode: null }
        : opts.denyInsteadOfPrompting !== undefined ? { denyInsteadOfPrompting: opts.denyInsteadOfPrompting === "inherit" ? null : opts.denyInsteadOfPrompting === "true" }
        : opts.deniedMcpServers !== undefined ? { deniedMcpServers: opts.deniedMcpServers } : opts.clearDeniedMcpServers ? { deniedMcpServers: null }
        : codexPermissions !== undefined ? { codexPermissions }
        : opts.codexProfile !== undefined ? { codexProfile: opts.codexProfile } : { mode: opts.mode };
      await runLifecycleVerb("set-permissions", seat, { ...choice, reason: opts.reason, operator: opts.operator }, opts, data => {
        if (opts.denyInsteadOfPrompting !== undefined) {
          console.log(`Claude prompt choice ${data["changed"] === false ? "unchanged" : "recorded and audited"}: ${opts.denyInsteadOfPrompting}.`);
          console.log(String(data["effect"])); return;
        }
        if (opts.rules !== undefined) {
          console.log(`Claude tool rules ${data["changed"] === false ? "unchanged" : "recorded and audited"}.`);
          console.log(String(data["effect"])); return;
        }
        if (opts.autoMode !== undefined || opts.clearAutoMode) {
          console.log(`Claude auto mode block ${data["changed"] === false ? "unchanged" : opts.clearAutoMode || autoMode === null ? "cleared and audited" : "recorded and audited"}.`);
          for (const advisory of (data["advisories"] as string[] | undefined) ?? []) console.log(`Warning: ${advisory}`);
          console.log(String(data["effect"])); return;
        }
        if (opts.deniedMcpServers !== undefined || opts.clearDeniedMcpServers) {
          console.log(`Claude denied MCP servers ${data["changed"] === false ? "unchanged" : opts.clearDeniedMcpServers ? "cleared and audited" : "recorded and audited"}.`);
          for (const advisory of (data["advisories"] as string[] | undefined) ?? []) console.log(`Warning: ${advisory}`);
          console.log(String(data["effect"])); return;
        }
        if (codexPermissions !== undefined) {
          const replaced = data["replaced"] as { mode?: { mode?: string } } | undefined;
          console.log(`Codex permission envelope ${data["changed"] === false ? "unchanged" : "recorded and audited"}${replaced?.mode?.mode ? `; it replaces the recorded ${replaced.mode.mode} mode` : ""}.`);
          for (const advisory of (data["advisories"] as string[] | undefined) ?? []) console.log(`Warning: ${advisory}`);
          console.log(String(data["effect"])); return;
        }
        if (opts.codexProfile !== undefined) {
          const observed = data["observation"] as { file?: string; detail?: string; changedSinceRecorded?: boolean } | undefined;
          console.log(`Codex profile: ${(data["to"] as string | null) ?? "inherit"}${data["changed"] === false ? " (unchanged)" : " (audited)"}`);
          if (observed?.detail) console.log(`Profile file: ${observed.file ?? "unverified"}${observed.changedSinceRecorded ? ", changed since last recorded" : ""}. ${observed.detail}`);
          console.log(String(data["effect"])); return;
        }
        const selection = data["to"] as { mode: string } | null;
        console.log(`Permission mode: ${selection?.mode ?? "inherit"}${data["changed"] === false ? " (unchanged)" : " (audited)"}`);
        console.log(String(data["effect"]));
      });
    });

  cmd
    .command("set-effort")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .option("--effort <level>", "The runtime's own effort level (for example low, medium, high; Pi and OMP also accept off, minimal, xhigh, max)")
    .option("--clear", "Remove this seat's explicit choice and go back to its authored or default effort")
    .requiredOption("--reason <text>", "Audit reason recorded on the node.effort_changed event")
    .option("--operator <address>", "Operator recorded on the audit event")
    .option("--json", "JSON output for agents")
    .description("Save one seat's reasoning effort for its next managed continuation (audited); no restart")
    .addHelpText("after", `
Only this seat changes; its peers, model and account don't. The running process
keeps its current effort until the seat's next managed continuation. Whether the
native session then uses the level is a separate fact this command can't see.
Works on Claude Code, Codex, Pi and OMP seats; Pi and OMP get --thinking <level>. Levels
are the runtime's own and are not translated; an unfamiliar one is saved with a warning.
Examples:
  rig seat set-effort dev-impl@my-rig --effort high --reason "long refactor"
  rig seat set-effort dev.impl --clear --reason "back to the spec's effort" --json`)
    .action(async (seat: string, opts: { effort?: string; clear?: boolean; reason: string; operator?: string; json?: boolean }) => {
      if (Boolean(opts.clear) === (opts.effort !== undefined)) {
        console.error("Pass exactly one of --effort <level> or --clear.");
        process.exitCode = 1;
        return;
      }
      const body = opts.clear ? { clear: true, reason: opts.reason, operator: opts.operator } : { effort: opts.effort, reason: opts.reason, operator: opts.operator };
      await runLifecycleVerb("set-effort", seat, body, opts, (data) => {
        const s = data["seat"] as { logicalId?: string; rigName?: string } | undefined;
        const saved = data["saved"] as { choice: string | null; authored: string | null; effective: string | null; source: string };
        const name = `${s?.logicalId}@${s?.rigName}`;
        const level = saved.source === "seat_choice" ? `${saved.effective} (this seat's choice)`
          : saved.source === "authored" ? `${saved.effective} (authored)` : "no effort flag (runtime default)";
        console.log(data["changed"] === false ? `Effort for ${name} already resolves to ${level}. No change recorded.` : `Effort for ${name}: ${level}.`);
        console.log(String(data["effect"]));
        const running = data["running"] === "yes" ? "running now" : data["running"] === "no" ? "not running now" : `running state unknown (${String(data["runningDetail"] ?? "probe failed")})`;
        console.log(`Seat ${running}. Emitted at launch: not yet. Native effort: not observed.`);
        if (data["warning"]) console.log(`Warning: ${String(data["warning"])}`);
      });
    });

  cmd
    .command("set-statusline-throttle")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .option("--seconds <n>", "Run the context collector at most once every <n> seconds (1 to 120)")
    .option("--clear", "Remove the throttle: the collector runs on every status line update again")
    .requiredOption("--reason <text>", "Audit reason recorded on the node.statusline_throttle_changed event")
    .option("--operator <address>", "Operator recorded on the audit event")
    .option("--json", "JSON output for agents")
    .description("Throttle one Claude seat's status line collector from its next launch (audited); no restart")
    .addHelpText("after", `
Claude Code runs the seat's status line on each update of the conversation, and
each run starts Node for OpenRig's context collector. With a throttle, a short
shell check reads the update first and skips the collector when the last
collection was under <n> seconds ago in the same conversation and the context
isn't below that collection's reading; a reading below the last collected one
(a compaction), a new conversation, or an update the check can't read collects
at once. No throttle is the default. The spec key is statusline_throttle (0
clears it on a re-apply).

What a throttle costs: while the seat works, the context reading OpenRig keeps
can be up to <n> seconds behind, so managed compaction can see the seat cross its
threshold that much later; a seat that goes idle right after a skipped update
keeps the earlier reading until its next turn. The reading always keeps its real
sample time: nothing shows a skipped update as a current reading. The value is
capped at 120 seconds, well inside the 10 minutes after which a reading counts as
stale.

The throttle goes into the seat's own launch settings, never into the folder's
.claude/settings.local.json; a status line command of your own there wins, and the
launch says the throttle wasn't applied. It takes effect at the seat's next launch,
resume or restore; the running process is unchanged, and so is a relaunch that
reuses its launch settings (a provider or account switch that keeps them). A
launch rebuilt from the spec (a persisted fresh launch, or a restore's fresh
branch) writes the spec's statusline_throttle again over this value, as it does
for process limits: change the spec too to keep it.
Examples:
  rig seat set-statusline-throttle dev-impl@my-rig --seconds 30 --reason "90 seats on one host"
  rig seat set-statusline-throttle dev.impl --clear --reason "watching context closely" --json`)
    .action(async (seat: string, opts: { seconds?: string; clear?: boolean; reason: string; operator?: string; json?: boolean }) => {
      if (Boolean(opts.clear) === (opts.seconds !== undefined)) {
        console.error("Pass exactly one of --seconds <n> or --clear.");
        process.exitCode = 1;
        return;
      }
      const seconds = opts.seconds === undefined ? undefined : /^[0-9]+$/.test(opts.seconds) ? Number(opts.seconds) : Number.NaN;
      const body = opts.clear ? { clear: true, reason: opts.reason, operator: opts.operator } : { seconds, reason: opts.reason, operator: opts.operator };
      await runLifecycleVerb("set-statusline-throttle", seat, body, opts, (data) => {
        const s = data["seat"] as { logicalId?: string; rigName?: string } | undefined;
        const name = `${s?.logicalId}@${s?.rigName}`;
        const to = data["to"] as number | null;
        const state = to === null ? "no throttle" : `at most once every ${to} s`;
        console.log(data["changed"] === false ? `Status line throttle for ${name} is already ${state}. No change recorded.` : `Status line throttle for ${name}: ${state}.`);
        console.log(String(data["effect"]));
      });
    });

  cmd
    .command("set-env")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .argument("[assignments...]", "KEY=VALUE to save; the value is everything after the first =")
    .option("--unset <name>", "Remove a name from this seat's own env (repeatable)", (value: string, all: string[]) => [...all, value], [] as string[])
    .option("--expect <KEY=VALUE>", "Compare-and-set: write only if KEY currently equals VALUE (repeatable); mismatch changes nothing", (value: string, all: string[]) => [...all, value], [] as string[])
    .option("--expect-absent <KEY>", "Compare-and-set: write only if KEY is currently unset (repeatable)", (value: string, all: string[]) => [...all, value], [] as string[])
    .requiredOption("--reason <text>", "Audit reason recorded on the node.env_changed event")
    .option("--operator <address>", "Operator recorded on the audit event")
    .option("--json", "JSON output for agents")
    .description("Save one seat's launch environment for its next launch, restore or handover (audited); no restart")
    .addHelpText("after", `
Edits the seat's own env:, the member env: its rig spec declared, without a new
launch: other names keep their values, its peers and its rig's env: are
unchanged, and a seat value still wins over the rig's. Names and values follow
the spec's env: rules. The values are written on the seat's launch command line,
where local processes can read them, so never save a secret here.
For CLAUDE_CONFIG_DIR on Claude Code or CODEX_HOME on Codex, use
rig seat record-runtime-home with a replacement absolute path. This command
cannot unset those matching homes. Pi's PI_CODING_AGENT_DIR is editable.
Removing a member value exposes any rig default. A selected account home
still takes precedence.

The running process keeps the environment it started with. The seat gets the
saved values at its next managed launch, restore or handover: rig seat launch
<seat> --fresh --stop --reason <text> for this seat alone (a blank
conversation), rig seat handover <seat> --source fork:<seat> or rebuild, or a
restore of the whole rig (rig down, then rig up <rig> --existing). rig export
carries the saved values; a rig made again from a spec file takes that spec's
env: instead, so change the spec too to keep them there.
Examples:
  rig seat set-env dev-impl@my-rig CLAUDE_CODE_AUTO_COMPACT_WINDOW=180000 --reason "longer window"
  rig seat set-env dev.impl --unset HTTPS_PROXY --reason "proxy retired" --json
  rig seat set-env dev.impl RESOURCE_DIGEST=A --expect RESOURCE_DIGEST=B --reason "rollback"
  rig seat set-env dev.impl NEW_KEY=1 --expect-absent NEW_KEY --reason "claim once"`)
    .action(async (seat: string, assignments: string[], opts: { unset: string[]; expect: string[]; expectAbsent: string[]; reason: string; operator?: string; json?: boolean }) => {
      if (assignments.length === 0 && opts.unset.length === 0) {
        console.error("Pass at least one KEY=VALUE or --unset KEY.");
        process.exitCode = 1;
        return;
      }
      const cas = opts.expect.length > 0 || opts.expectAbsent.length > 0;
      await runLifecycleVerb(cas ? "set-env-cas" : "set-env", seat, {
        set: assignments, unset: opts.unset, reason: opts.reason, operator: opts.operator,
        ...(cas ? { expect: opts.expect, expectAbsent: opts.expectAbsent } : {}),
      }, opts, (data) => {
        const s = data["seat"] as { logicalId?: string; rigName?: string } | undefined;
        const name = `${s?.logicalId}@${s?.rigName}`;
        const listing = (env: Record<string, string>) => Object.keys(env).length === 0 ? "  (none)"
          : Object.entries(env).map(([key, value]) => `  ${key}=${terminalJson(value)}`).join("\n");
        console.log(data["changed"] === false ? `Launch environment for ${name} already says that. No change recorded.` : `Launch environment for ${name} saved.`);
        console.log(`This seat's own env:\n${listing(data["saved"] as Record<string, string>)}`);
        console.log(`Saved launch settings (including rig defaults and any selected account home; runtimes may override values):\n${listing(data["nextLaunch"] as Record<string, string>)}`);
        const rigDefaults = data["rigDefaults"] as string[] | undefined;
        if (rigDefaults?.length) console.log(`From the rig's env: now: ${rigDefaults.join(", ")}`);
        const running = data["running"] === "yes" ? "running now" : data["running"] === "no" ? "not running now" : `running state unknown (${String(data["runningDetail"] ?? "probe failed")})`;
        console.log(`Seat ${running}.`);
        console.log(String(data["effect"]));
      });
    });

  cmd
    .command("set-permissions-to")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .option("--to <person>", "The registered person who answers this seat's runner permission requests instead of the default person, such as ada@external")
    .option("--clear", "Remove the override: a runner's requests go to the default person again, and a Claude Code seat's own prompts to its work's return route, else to no one")
    .option("--deny", "Opt in to refusing every runner permission request on this seat; on a Claude Code seat, ask no one and leave its prompt in the terminal")
    .requiredOption("--reason <text>", "Audit reason recorded on the node.permissions_to_changed event")
    .option("--operator <address>", "Operator recorded on the audit event (required outside a managed seat)")
    .option("--json", "JSON output for agents")
    .description("Choose who answers a runner seat's permission requests instead of the default person, or opt in to refusing them (audited)")
    .addHelpText("after", `
A runner seat's agent can ask permission for a tool call. The runner sends the
request to OpenRig, and one person gets an ordinary ask with every option the agent
offered; the answer goes back to that one request. That person is the default person
(rig gateway default), unless this override names someone else. When no one can be
asked, OpenRig's default is to permit the request.

On a Claude Code seat that loads openrig-core, this also chooses who is asked the
seat's own permission prompt: the chosen person, else the return route of the work
it's running. With neither, no one is asked, not even the default person, so the
seat's usual prompt alert isn't held back. There, a prompt no one is asked isn't
permitted, and --deny stops the question: the prompt stays in the seat's terminal,
and nothing is refused.

Only a registered person can be chosen (rig gateway human list). A seat address is
refused. --clear removes the override. --deny is the opt-in for a seat whose requests
should all be refused. See docs/reference/harness-runner-contract.md, section 7.
Examples:
  rig seat set-permissions-to dev-runner@my-rig --to ada@external --reason "Ada approves tool calls"
  rig seat set-permissions-to dev-runner@my-rig --deny --reason "high-stakes repo: refuse every request"
  rig seat set-permissions-to dev-runner@my-rig --clear --reason "back to the default person" --json`)
    .action(async (seat: string, opts: { to?: string; clear?: boolean; deny?: boolean; reason: string; operator?: string; json?: boolean }) => {
      if ([Boolean(opts.clear), Boolean(opts.deny), opts.to !== undefined].filter(Boolean).length !== 1) {
        console.error("Pass exactly one of --to <person>, --clear or --deny.");
        process.exitCode = 1;
        return;
      }
      const body = opts.clear ? { clear: true, reason: opts.reason, operator: opts.operator }
        : opts.deny ? { deny: true, reason: opts.reason, operator: opts.operator }
        : { to: opts.to, reason: opts.reason, operator: opts.operator };
      await runLifecycleVerb("set-permissions-to", seat, body, opts, (data) => {
        const s = data["seat"] as { logicalId?: string; rigName?: string } | undefined;
        const name = `${s?.logicalId}@${s?.rigName}`;
        // The receipt doesn't know the seat's kind, so with no one chosen or --deny it names both: a runner's requests and,
        // on a Claude Code seat that loads openrig-core, its own prompts (#3992).
        const owner = (value: unknown) => value === "deny"
          ? "--deny (a runner's requests are refused; a Claude Code seat's own prompts stay in its terminal, asking no one)"
          : typeof value === "string" ? value
          : "no one chosen (a runner's requests go to the default person; a Claude Code seat's own prompts go to its work's return route, else to no one)";
        console.log(data["changed"] === false
          ? `${name}'s permission requests already go to ${owner(data["to"])}. No change recorded.`
          : `${name}'s permission requests: ${owner(data["from"])} -> ${owner(data["to"])} (audited).`);
      });
    });

  cmd
    .command("decide-permission")
    .argument("<request>", "The permission request's id (qitem-runner-permission-…), as the row handed to you names it")
    .requiredOption("--option <id>", "One of the options the agent offered, by its id")
    .option("--reason <text>", "Your decision for a runner request or under a condition or standing rule; use --relay for the person's chosen option only on a native permission-hook prompt")
    .option("--person-said <words>", "The person's own words, exactly as they gave them to you, recorded with the decision as your report of what they said")
    .option("--relay", "A native permission-hook prompt only: the person chose this option themselves, and you pass it on exactly; recorded as relayed by you, not your decision, and unconfirmed, since OpenRig didn't get it from them")
    .option("--json", "JSON output for agents")
    .description("Decide a seat's permission request that its person answered: one of the offered options")
    .addHelpText("after", `
When a person answers a runner seat's permission request, with a click or in their own
words, the request goes to this host's receiving agent to decide while the runner waits.
This records that agent's decision: one of the options the agent offered, which the runner
then gives its agent. For a runner request without a native permission hook, use
--reason and --person-said, without --relay (which it rejects as relay_unsupported).
It records your decision under their words, not a relay of their answer. A request
already decided, withdrawn or stale is reported as it is; tell them no new answer was
sent and why. See docs/reference/harness-runner-contract.md, section 7.

Choose by request kind, not its qitem-runner-permission- prefix: both kinds use it.
A native permission-hook ask has a permission-native-hook:<harness> tag. A seat's
own Claude Code prompt can come to you this way when your conversation handed it the
work it's running. For this native prompt, show your person the exact action, then:
- when they choose an option for this prompt, pass it on with --relay and --person-said,
  including a deny with an explanation ("Deny it; have it reviewed first"). Keep all their
  words. It is recorded as relayed by you, unconfirmed: OpenRig didn't get it from them.
  Their explanation doesn't turn their choice into your judgment;
- when you must judge whether this exact action meets a condition or standing rule,
  use --reason and --person-said without --relay. A deny takes their words back to the
  seat's agent; this is your judgment. If you can't tell what they meant, ask them again.
For an available ask, use this command for standing-rule decisions too, not a pane send. An ended or stale ask
isn't a reason to send keys instead. A task asking you to bring a particular question to
the person still needs their answer.
An answer after the prompt was answered in the seat's terminal, or after its window,
is too late and isn't sent. If the seat's permission hook isn't reading the ask (it was
stopped), the answer is recorded and the reply says it hasn't reached the prompt.
That is not a cancellation: a resumed hook can still consume it. Tell the person which
answer remains recorded and that delivery is unconfirmed. Don't solicit a conflicting
replacement as if the earlier answer were canceled, or claim a different answer took
effect before the earlier one is known to have ended.
Runner request without a native hook:
  rig seat decide-permission qitem-runner-permission-0123abcd --option deny --reason "person requested denial pending review" --person-said "Deny it; have it reviewed first"
Native Claude permission-hook prompt:
  rig seat decide-permission qitem-runner-permission-4567cdef --option allow --relay --person-said "yes"
  rig seat decide-permission qitem-runner-permission-4567cdef --option deny --relay --person-said "Deny it; have it reviewed first"
  rig seat decide-permission qitem-runner-permission-4567cdef --option allow --reason "read-only git action under their standing rule" --person-said "decide read-only git prompts"
  rig seat decide-permission qitem-runner-permission-4567cdef --option deny --reason "it writes to main" --person-said "only on a branch"`)
    .action(async (request: string, opts: { option: string; reason?: string; personSaid?: string; relay?: boolean; json?: boolean }) => {
      type Decided = { ok?: boolean; state?: string; optionId?: string; code?: string; error?: string;
        native?: { why?: string; message?: string; by?: string; unchanged?: boolean; notReached?: string } };
      let res: { status: number; data: Decided };
      try {
        res = await new DaemonClient().post<Decided>(`/api/activity/permission-requests/${encodeURIComponent(request.trim())}/decide`,
          { optionId: opts.option.trim(), reason: opts.reason ?? "",
            ...(opts.personSaid !== undefined ? { personSaid: opts.personSaid } : {}), ...(opts.relay ? { relay: true } : {}) });
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 1;
        return;
      }
      if (opts.json) console.log(JSON.stringify(res.data));
      if (res.status !== 200 || !res.data?.ok) {
        if (!opts.json) console.error(res.data?.error ?? `the decision failed (HTTP ${res.status})`);
        process.exitCode = 1;
        return;
      }
      if (opts.json) return;
      const state = res.data.state;
      const native = res.data.native;
      if (native) {
        const line = (...parts: Array<string | undefined>) => parts.filter((part) => part).join(" ");
        // notReached: the seat's hook isn't reading the ask (killed outright, say), so the recorded answer hasn't reached the prompt.
        console.log(native.unchanged && (state === "answered" || state === "refused")
          ? line(`Already answered${native.by ? ` by ${native.by}` : ""}: nothing was decided now.`, native.message, native.notReached)
          : state === "answered" ? line(`Decided: ${res.data.optionId}.`, native.message,
            native.notReached ?? "The seat's prompt gets it when its hook reads it, unless it was answered in the terminal first.")
          : state === "withdrawn" || state === "stale" ? `Too late, nothing was decided: the request is ${state}${native.why === "answered_in_terminal" ? ", already answered in the seat's terminal"
            : native.why === "answer_window_ended" ? ", past its window; the prompt is waiting in the seat's terminal" : native.why ? ` (${native.why})` : ""}.`
          : `Nothing was decided: the request is ${state}.`);
        return;
      }
      console.log(state === "answered" ? `Decided: ${res.data.optionId}. A runner waiting on the request gets it now; one that isn't gets it at its next read.`
        : state === "refused" ? "Decided: refused. A runner waiting on the request gets the refusal now; one that isn't gets it at its next read."
        : `Nothing was decided: the request is ${state}.`);
    });

  cmd
    .command("effort")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .option("--json", "JSON output for agents")
    .description("Show one seat's effort four ways: requested, saved, sent at launch, and what the native session records")
    .addHelpText("after", `
Read-only. The launch value is the flag on the running process's own command line.
The native value is the effort the session recorded for a turn since that process
started (Claude's transcript, Codex's rollout, Pi's thinkingLevel on its latest
successful assistant turn: the level after Pi's own cap, recorded by Pi 0.99.0 or
later); until the seat takes a turn, or where it can't be read, it is NOT VERIFIED,
never assumed from the flag.
Examples:
  rig seat effort dev-impl@my-rig
  rig seat effort dev.impl --json`)
    .action(async (seat: string, opts: { json?: boolean }) => {
      const deps = getDeps();
      const daemon = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(daemon, { json: opts.json })) return;
      const client = deps.clientFactory(getDaemonUrl(daemon));
      const res = await client.get<Record<string, unknown>>(`/api/seat/effort/${encodeURIComponent(seat)}`);
      if (opts.json) {
        console.log(JSON.stringify(res.data, null, 2));
        if (res.status >= 400) process.exitCode = res.status >= 500 ? 2 : 1;
        return;
      }
      if (res.status >= 400) {
        printSeatError(res.data as unknown as SeatStatusError, `Seat effort failed (HTTP ${res.status})`);
        process.exitCode = res.status >= 500 ? 2 : 1;
        return;
      }
      printEffortReport(res.data);
    });

  cmd
    .command("runtime-home")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .option("--json", "JSON output for agents")
    .description("Show the runtime home a seat's next launch uses, and what a recorded correction is made against")
    .addHelpText("after", `
Read-only, for Claude Code and Codex seats. Shows the home (CLAUDE_CONFIG_DIR or
CODEX_HOME) the seat's next launch, restore or resume uses and where it comes from,
the seat's current occupant generation and original conversation, and the revision
of its latest recorded home (0 when none). It's configuration: whether the running
process uses that home isn't checked. Pass these values to record-runtime-home.
Example:
  rig seat runtime-home dev-impl@my-rig`)
    .action(async (seat: string, opts: { json?: boolean }) => {
      const deps = getDeps();
      const daemon = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(daemon, { json: opts.json })) return;
      const client = deps.clientFactory(getDaemonUrl(daemon));
      const res = await client.get<Record<string, unknown>>(`/api/seat/runtime-home/${encodeURIComponent(seat)}`);
      if (opts.json) {
        console.log(JSON.stringify(res.data, null, 2));
        if (res.status >= 400) process.exitCode = res.status >= 500 ? 2 : 1;
        return;
      }
      if (res.status >= 400) {
        printSeatError(res.data as unknown as SeatStatusError, `Seat runtime-home failed (HTTP ${res.status})`);
        process.exitCode = res.status >= 500 ? 2 : 1;
        return;
      }
      const d = res.data;
      const s = d["seat"] as { logicalId?: string; rigName?: string } | undefined;
      const record = d["record"] as { revision: number; home: string; recordedAt: string } | null;
      const launchWrapper = Array.isArray(d["launchWrapper"]) && d["launchWrapper"].length > 0 ? d["launchWrapper"] as string[] : undefined;
      console.log(`${s?.logicalId}@${s?.rigName} (${String(d["runtime"])}): ${String(d["variable"])}=${d["home"] === null ? "(native default)" : String(d["home"])} from ${String(d["source"])}${launchWrapper ? " (configured)" : ""}`);
      if (launchWrapper) {
        console.log(`  Launch wrapper: ${terminalJson(launchWrapper)} (may override ${String(d["variable"])} at launch; actual home unverified)`);
      }
      const ignored = d["ignored"] as { source: string; value: string } | undefined;
      if (ignored) console.log(`  Ignored ${ignored.source} value (not an absolute path): ${ignored.value}`);
      console.log(`  Occupant generation: ${String(d["occupantGeneration"] ?? "none")}`);
      console.log(`  Original conversation: ${String(d["original"] ?? "none")}`);
      console.log(`  Recorded revision: ${String(d["revision"])}${record ? ` (${record.home}, ${record.recordedAt})` : ""}`);
      console.log(`To record a different home for this original:\n  rig seat record-runtime-home ${shellQuote(seat)} --home <absolute path> --expect-occupant ${String(d["occupantGeneration"] ?? "none")} --expect-original ${String(d["original"] ?? "none")} --expect-revision ${String(d["revision"])} --reason <text>`);
    });

  cmd
    .command("record-runtime-home")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .requiredOption("--home <directory>", "Absolute runtime home on the daemon's host (CLAUDE_CONFIG_DIR or CODEX_HOME)")
    .requiredOption("--expect-occupant <generation>", "The occupant generation you read with runtime-home, or none")
    .requiredOption("--expect-original <id>", "The original conversation you read with runtime-home, or none")
    .requiredOption("--expect-revision <n>", "The recorded revision you read with runtime-home (0 when none)")
    .requiredOption("--reason <text>", "Audit reason")
    .option("--operation-id <id>", "Reuse to retry safely after an unknown result; generated when omitted")
    .option("--operator <address>", "Operator recorded on the audit event when no session identity is present")
    .option("--json", "JSON output for agents")
    .description("Record the runtime home an existing seat's original conversation lives under, for its next launch")
    .addHelpText("after", `
Records where an existing seat's conversation lives, so its next resume or restore
launches from that home without a fresh conversation. Only that home and an audit
record change: no running process, pane, login, credential, conversation, model,
effort or cwd changes, nothing is copied and nothing is launched.

It's recorded against the occupant, original conversation and revision you read
with rig seat runtime-home. If any of them changed since, nothing is applied and
the current values are shown: read them again and decide for the current one.

It goes where the seat's home is decided today, so its credential handling is
unchanged: a seat on an account switch's home keeps that (provider credentials
unset at launch) with the new path; any other seat gets its own env value for the
home variable, as a seat that declares one in its spec has.

The result says whether the home exists and whether the original conversation's
record was found there. That doesn't show one copy is fresher than another, and
whether a running process uses the home isn't checked. A restore review shows the
recorded home, and a newer recording changes the review's revision, so a resume
reviewed before it doesn't run.
Example:
  rig seat record-runtime-home dev-impl@my-rig --home /home/me/.codex-b \\
    --expect-occupant 0f3c... --expect-original 019a... --expect-revision 0 --reason "home after recovery"`)
    .action(async (seat: string, opts: { home: string; expectOccupant: string; expectOriginal: string; expectRevision: string;
      reason: string; operationId?: string; operator?: string; json?: boolean }) => {
      const revision = /^\d+$/.test(opts.expectRevision) ? Number(opts.expectRevision) : Number.NaN;
      const orNull = (value: string) => value === "none" ? null : value;
      const operationId = opts.operationId ?? `runtime-home-${randomUUID()}`;
      await runLifecycleVerb("record-runtime-home", seat, { home: opts.home, expectedOccupant: orNull(opts.expectOccupant),
        expectedOriginal: orNull(opts.expectOriginal), expectedRevision: revision, operationId, reason: opts.reason, operator: opts.operator }, opts, data => {
        const s = data["seat"] as { logicalId?: string; rigName?: string } | undefined;
        const observation = data["observation"] as { home: string; original: string } | undefined;
        console.log(`Runtime home for ${s?.logicalId}@${s?.rigName}: ${String(data["to"])} (revision ${String(data["revision"])}, ${data["replayed"] ? "already recorded by this operation" : data["changed"] === false ? "same home, recorded" : "recorded"}; next launch).`);
        console.log(`  Home ${observation?.home ?? "unknown"}; original conversation ${observation?.original ?? "unknown"} there. The running process isn't checked.`);
        console.log(`  Operation id: ${operationId}`);
      });
    });

  cmd
    .command("set-startup-text")
    .argument("<seat>", "Seat reference")
    .option("--inspect", "List selectable actions and the saved revision")
    .option("--clear-override", "Preview or remove a seat-only source override")
    .option("--override-index <index>", "Override index from inspection, including stale overrides")
    .option("--layer <layer>", "Action layer: rig, pod, member, or context")
    .option("--recipe-index <index>", "Zero-based action index in the recipe layer")
    .option("--context-index <index>", "Zero-based action index in the saved startup context")
    .option("--text-file <path>", "UTF-8 file containing replacement text")
    .option("--expected-revision <revision>", "Apply only against this preview revision; omit to preview")
    .option("--json", "JSON output")
    .description("Preview or replace one seat's saved application startup text")
    .action(async (seat: string, opts: { inspect?: boolean; clearOverride?: boolean; overrideIndex?: string; layer?: string; recipeIndex?: string; contextIndex?: string; textFile?: string; expectedRevision?: string; json?: boolean }) => {
      if (opts.inspect) {
        await runLifecycleVerb("set-startup-text", seat, { inspect: true }, opts, data => console.log(JSON.stringify(data, null, 2)));
        return;
      }
      if (opts.clearOverride) {
        const contextIndex = opts.contextIndex && /^[0-9]+$/.test(opts.contextIndex) ? Number(opts.contextIndex) : -1;
        const overrideIndex = opts.overrideIndex === undefined ? undefined : /^[0-9]+$/.test(opts.overrideIndex) ? Number(opts.overrideIndex) : -1;
        await runLifecycleVerb("set-startup-text", seat, { clearOverride: true, contextIndex, overrideIndex, expectedRevision: opts.expectedRevision }, opts, data => {
          console.log(`${data["preview"] ? "Preview clear" : "Override cleared"}; revision: ${String(data["revision"])}.`);
          console.log("Saved startup context is unchanged; a recipe-resolved fresh launch uses its current source.");
        });
        return;
      }
      if (!opts.layer || !opts.recipeIndex || !opts.contextIndex || !opts.textFile) {
        console.error("Supply --layer, --recipe-index, --context-index and --text-file, or use --inspect."); process.exitCode = 1; return;
      }
      let value: string;
      try { value = readFileSync(opts.textFile, "utf8"); }
      catch { console.error(`Cannot read replacement text from ${opts.textFile}.`); process.exitCode = 1; return; }
      const recipeIndex = /^[0-9]+$/.test(opts.recipeIndex) ? Number(opts.recipeIndex) : -1;
      const contextIndex = /^[0-9]+$/.test(opts.contextIndex) ? Number(opts.contextIndex) : -1;
      await runLifecycleVerb("set-startup-text", seat, { layer: opts.layer, recipeIndex, contextIndex, value, expectedRevision: opts.expectedRevision }, opts, data => {
        console.log(data["preview"] ? "Preview (no changes):" : data["changed"] === false ? "Already saved; no changes:" : "Saved and read back:");
        console.log(`Revision: ${String(data["revision"])}`);
        console.log(`Old: ${JSON.stringify(data["from"])}\nNew: ${JSON.stringify(data["to"])}`);
        if (data["recipeText"] !== undefined) console.log(`Recipe readback: ${JSON.stringify(data["recipeText"])}`);
        console.log(`Applies on: ${JSON.stringify(data["appliesOn"])}; eligible for restore replay: ${String(data["restoreEligible"])}.`);
        if (data["overlap"]) console.log("Warning: this replacement overlaps another action; an ambiguous override will be skipped at start.");
        if (opts.layer === "context") console.log("If a saved override no longer matches uniquely, startup warns and uses its input text: current source for recipe-resolved starts, saved startup context for seat fresh launches.");
        console.log("Existing snapshots keep their captured text. The current conversation is unchanged; no launch was started.");
      });
    });

  cmd
    .command("set-model")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .option("--model <id>", "Target model id (e.g. the canonical id an alias pin migrates to)")
    .option("--clear", "Remove this seat's saved model; the running process is unchanged")
    .requiredOption("--reason <text>", "Audit reason recorded on the node.model_changed event")
    .option("--operator <address>", "Operator recorded on the audit event")
    .option("--json", "JSON output for agents")
    .description("Persist a seat's model id, or clear it (audited); no restart")
    .addHelpText("after", `
Session lineage is untouched — only nodes.model changes, and every managed
resume/successor launch reads it at call time. A Claude continuation that
reuses the running launch's arguments (an in-place restart, a provider
switch) keeps its own --model; with none, it carries the saved model.
--clear removes the saved model: a fresh start that a restore makes takes
the spec's model, else the runtime's default; rig seat launch --fresh
passes no model, so the runtime's default applies there. A restore doesn't
bring back an older snapshot's model. Words such as default are saved as model names,
not as a clear. A change asked while another operation holds the seat, such as a
restart, waits for it and is saved after it; a restart launches with the model it
read. Past the CLI's 120 s, it says the change may still be saved. Examples:
  rig seat set-model dev-impl@my-rig --model claude-fable-5 --reason "alias fable -> canonical"
  rig seat set-model dev.impl --model claude-fable-5 --reason "canonical migration" --json
  rig seat set-model dev.impl --clear --reason "stop pinning a model"`)
    .action(async (seat: string, opts: { model?: string; clear?: boolean; reason: string; operator?: string; json?: boolean }) => {
      if (Boolean(opts.clear) === (opts.model !== undefined)) {
        console.error("Pass exactly one of --model <id> or --clear.");
        process.exitCode = 1;
        return;
      }
      const body = opts.clear ? { clear: true, reason: opts.reason, operator: opts.operator } : { model: opts.model, reason: opts.reason, operator: opts.operator };
      await runLifecycleVerb("set-model", seat, body, opts, (data) => {
        const s = data["seat"] as { logicalId?: string; rigName?: string } | undefined;
        const cleared = data["to"] === null;
        if (data["changed"] === false) {
          console.log(cleared && data["recorded"] === true
            ? `Model for ${s?.logicalId}@${s?.rigName}: none saved already — the clear is recorded (audited), so a restore doesn't bring back an older snapshot's model.`
            : cleared ? `Model for ${s?.logicalId}@${s?.rigName}: none saved already — no change recorded.`
            : `Model for ${s?.logicalId}@${s?.rigName} already ${String(data["to"])} — no change recorded.`);
          if (cleared && data["effect"]) console.log(String(data["effect"]));
          return;
        }
        console.log(`Model for ${s?.logicalId}@${s?.rigName}: ${String(data["from"] ?? "none")} -> ${cleared ? "none (cleared)" : String(data["to"])} (audited).`);
        console.log(cleared && data["effect"] ? String(data["effect"]) : "The next managed resume/successor launch composes the new model.");
      });
    });

  cmd
    .command("set-runtime")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .option("--runtime <runtime>", "codex, claude-code, pi, omp, omp-tui, or an installed community harness (rig community-harness list)")
    .option("--reason <text>", "Why the seat moves; recorded with the switch")
    .option("--model <id>", "Target model; otherwise the seat's agent spec for the target, else the target's default")
    .option("--effort <level>", "Target effort, the target runtime's own level (not translated)")
    .option("--codex-config-profile <name>", "Codex configuration profile for a Codex successor")
    .option("--clear-account-home", "Return to member/rig/daemon/native login selection through a fresh successor")
    .option("--account-home <path>", "Target Codex/Claude home or Pi account directory containing auth.json; also permits a same-runtime successor")
    .option("--token-file <path>", "With a Claude account home, its required subscription token reference")
    .option("--account-label <label>", "With --token-file, the selected account's label")
    .option("--permission-mode <mode>", "Target native permission choice, or inherit for member and rig policy; default: an account move within one runtime keeps the seat's own choice, otherwise member and rig policy")
    .option("--confirm-timeout <seconds>", "How long the successor has to confirm the handover (default 180)")
    .option("--dry-run", "Show the plan and any Claude permission mode blocker without changing anything")
    .option("--confirm <switch-id>", "For the staged successor only: confirm the handover (with --note)")
    .option("--note <text>", "With --confirm: what you'll do first")
    .option("--recover", "Finish an interrupted switch from its record")
    .option("--json", "JSON output for agents")
    .description("Move a live Codex, Claude Code, Pi, OMP or community-harness seat to another runtime, successor first")
    .addHelpText("after", `
The seat keeps its address, connections, queue rows and claims. Its successor
starts on the target runtime beside the current occupant, reads a handover, and
confirms it; only then does the seat move to it and the old runtime retire.
Without a confirmation in time, nothing changes and the current occupant keeps
the seat. If a Claude Code successor asks a permission question while it starts,
the question goes where the seat's own questions go (its person's Needs you, or
its return route), and the switch waits up to an hour from its start for the
person, then gives the successor its usual time to confirm. Until the switch
ends, messages and queue wakes to the seat are held, not typed. The command
returns at once and names the question; rig seat status shows the switch and
how it ended.

Costs: a new conversation (history isn't converted, only the handover carries
over); the seat's pane and scrollback change; the team file isn't rewritten (a
later converge reports a deferred change_runtime); on a change of runtime, the
source runtime's model, effort, Codex profile and native permission choice are
cleared, not mapped (an account move within one runtime keeps them unless one is
given); two processes run
until cutover; messages sent to the seat during the switch are
held, not typed, and need sending again afterwards.
Codex, Claude Code, Pi, OMP RPC (omp), the native OMP UI (omp-tui) and installed community-harness seats, single-pane seats only. --dry-run lists the details.
A seat that has never started has no pane to switch: declare the other runtime for it in its rig spec and bring the team
up again from that spec. That's a new generation of the seat, without this seat's edges, settings or queued work.
--clear-account-home returns to configured member/rig/daemon/native selection; it does not restore historical credentials.
It uses a fresh successor and clears an account-home token reference only after confirmation. Do not combine it with
--account-home or a new token reference. Anthropic's global active/default profile is not isolated by CLAUDE_CONFIG_DIR.

A seat can switch itself (its CLI may end when it retires; the daemon finishes).
  rig seat set-runtime dev-impl@my-rig --runtime claude-code --reason "Codex limit" --dry-run
  rig seat set-runtime dev-impl@my-rig --runtime claude-code --reason "Codex limit"
  rig seat status dev-impl@my-rig            # an open or interrupted switch shows here
  rig seat set-runtime dev-impl@my-rig --recover`)
    .action(async (seat: string, opts: { runtime?: string; reason?: string; model?: string; effort?: string; codexConfigProfile?: string;
      permissionMode?: string; accountHome?: string; clearAccountHome?: boolean; tokenFile?: string; accountLabel?: string; confirmTimeout?: string; dryRun?: boolean; confirm?: string; note?: string; recover?: boolean; json?: boolean }) => {
      if (opts.clearAccountHome && (opts.accountHome !== undefined || opts.tokenFile !== undefined || opts.accountLabel !== undefined || opts.runtime === undefined)) {
        console.error("Use --clear-account-home with --runtime and without --account-home, --token-file or --account-label.");
        process.exitCode = 1; return;
      }
      const modes = [opts.confirm !== undefined, opts.recover === true, opts.runtime !== undefined].filter(Boolean).length;
      if (modes !== 1) {
        console.error("Pass exactly one of --runtime <runtime> (with --reason), --confirm <switch-id> (with --note), or --recover.");
        process.exitCode = 1;
        return;
      }
      if (opts.runtime !== undefined && !opts.reason?.trim()) {
        console.error("Pass --reason with --runtime; it is recorded with the switch.");
        process.exitCode = 1;
        return;
      }
      if (opts.confirm !== undefined && !opts.note?.trim()) {
        console.error('Pass --note with --confirm, saying what you\'ll do first.');
        process.exitCode = 1;
        return;
      }
      let confirmTimeoutSeconds: number | undefined;
      if (opts.confirmTimeout !== undefined) {
        confirmTimeoutSeconds = Number(opts.confirmTimeout);
        if (!Number.isInteger(confirmTimeoutSeconds) || confirmTimeoutSeconds < 10 || confirmTimeoutSeconds > 3600) {
          console.error("--confirm-timeout must be a whole number of seconds from 10 to 3600.");
          process.exitCode = 1;
          return;
        }
      }
      const deps = getDeps();
      const daemon = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(daemon)) return;
      const client = deps.clientFactory(getDaemonUrl(daemon));
      // A preview of --recover or --confirm reads the seat's status and sends no switch action (#5018).
      if (opts.dryRun && (opts.confirm !== undefined || opts.recover)) {
        await previewRuntimeSwitchAction(client, seat, opts.recover ? "recover" : "confirm", opts);
        return;
      }
      const base = `/api/seat/set-runtime/${encodeURIComponent(seat)}`;
      let res;
      let switchRequested = false;
      try {
        res = opts.confirm !== undefined
          ? await client.post<Record<string, unknown>>(`${base}/confirm`, { switchId: opts.confirm, note: opts.note })
          : opts.recover
            ? await client.post<Record<string, unknown>>(`${base}/recover`, {}, { timeoutMs: 60_000 })
            : await (async () => {
              const body = {
                runtime: opts.runtime, reason: opts.reason, dryRun: opts.dryRun === true,
                ...(opts.model !== undefined ? { model: opts.model } : {}), ...(opts.effort !== undefined ? { effort: opts.effort } : {}),
                ...(opts.codexConfigProfile !== undefined ? { codexConfigProfile: opts.codexConfigProfile } : {}),
                ...(opts.permissionMode !== undefined ? { permissionMode: opts.permissionMode } : {}),
                ...(opts.accountHome !== undefined ? { accountHome: opts.accountHome } : {}),
                ...(opts.clearAccountHome ? { clearAccountHome: true } : {}),
                ...(opts.tokenFile !== undefined ? { tokenFile: opts.tokenFile, accountLabel: opts.accountLabel ?? "selected-account" } : {}),
                ...(confirmTimeoutSeconds !== undefined ? { confirmTimeoutSeconds } : {}),
              };
              if (opts.accountHome !== undefined || opts.clearAccountHome) {
                const preview = await client.post<Record<string, unknown>>(base, { ...body, dryRun: true }, { timeoutMs: 30_000 });
                const token = opts.tokenFile ? { label: opts.accountLabel ?? "selected-account", tokenFile: opts.tokenFile } : undefined;
                if (!accountHomePlanMatches(preview.data, opts.clearAccountHome ? null : opts.accountHome!, token)) {
                  return { status: 409, data: { ok: false, code: "account_home_switch_unavailable",
                    message: preview.data["message"] ?? "The daemon did not acknowledge the selected account home and token. No switch was requested." } };
                }
                if (opts.dryRun) return preview;
              }
              switchRequested = true;
              return client.post<Record<string, unknown>>(base, body,
                { timeoutMs: opts.dryRun ? 30_000 : ((confirmTimeoutSeconds ?? 180) + 120) * 1000 });
            })();
      } catch (err) {
        if ((opts.accountHome !== undefined || opts.clearAccountHome) && !switchRequested) {
          const refusal = { ok: false, code: "account_home_preflight_failed", message: "The read-only account-home preflight failed; no switch was requested." };
          if (opts.json) console.log(JSON.stringify(refusal)); else console.error(refusal.message);
          process.exitCode = 1; return;
        }
        if (!(err instanceof DaemonTimeoutError) || opts.dryRun) throw err;
        const unknown = { ok: false as const, code: "runtime_switch_outcome_unknown", status: "unknown",
          message: "The CLI stopped waiting; the daemon may still be switching the seat.",
          guidance: `Check it before anything else: rig seat status ${shellQuote(seat)}` };
        if (opts.json) console.log(JSON.stringify(unknown, null, 2));
        else printSeatError(unknown, unknown.message);
        process.exitCode = 1;
        return;
      }
      if (opts.json) {
        console.log(JSON.stringify(res.data, null, 2));
        process.exitCode = res.status >= 500 ? 2 : res.status >= 400 || res.data["recoveryPending"] === true ? 1 : 0;
        return;
      }
      if (res.status >= 400) {
        printSeatError(res.data as unknown as SeatStatusError, `Runtime switch failed (HTTP ${res.status})`);
        for (const warning of (res.data["warnings"] as string[] | undefined) ?? []) console.warn(`Warning: ${warning}`);
        process.exitCode = res.status >= 500 ? 2 : 1;
        return;
      }
      const data = res.data;
      if (opts.confirm !== undefined || opts.recover) {
        console.log(String(data["message"] ?? data["outcome"] ?? "Done."));
        return;
      }
      const seatInfo = data["seat"] as { ref?: string } | undefined;
      const name = seatInfo?.ref ?? seat;
      // The successor's own permission question is waiting on a person; the switch goes on in the daemon.
      if (data["waiting"] === true) {
        console.log(String(data["message"]));
        for (const warning of (data["warnings"] as string[] | undefined) ?? []) console.warn(`Warning: ${warning}`);
        return;
      }
      if (data["changed"] === false) {
        console.log(`${name} already runs ${String(data["to"])}. Nothing changed.`);
        return;
      }
      if (data["dryRun"]) console.log(`Runtime switch plan for ${name}: ${String(data["from"])} -> ${String(data["to"])}. Nothing changes until you run it without --dry-run.`);
      else if (data["recoveryPending"] === true) console.log(`Recovery is still pending for ${name} (switch ${String(data["switchId"])}); the runtime switch is not complete.`);
      else console.log(`Switched ${name} from ${String(data["from"])} to ${String(data["to"])} (switch ${String(data["switchId"])}).`);
      if (data["accountHome"] === null) console.log("Selected account home: configured defaults (member/rig, then daemon, then native)");
      else if (data["accountHome"]) console.log(`Selected account home: ${String(data["accountHome"])}`);
      const accountToken = data["accountToken"] as { label: string; tokenFile: string } | undefined;
      if (accountToken) console.log(`Claude token reference: ${accountToken.label}, read from ${accountToken.tokenFile} at launch`);
      console.log(`Settings on ${String(data["to"])}:`);
      for (const line of switchPlanSettingLines(data)) console.log(line);
      const permissionCheck = data["permissionCheck"] as { status: string; mode?: string; fallback?: string; blocker?: { code: string; message: string } } | undefined;
      if (data["dryRun"] && permissionCheck?.blocker) {
        console.log(`Blocker (${permissionCheck.blocker.code}). ${permissionCheck.blocker.message}`);
      } else if (data["dryRun"] && permissionCheck?.fallback) {
        console.log(permissionCheck.fallback);
      } else if (data["dryRun"] && permissionCheck?.status === "offered") {
        console.log(`The installed Claude offers permission mode '${permissionCheck.mode}'.`);
      }
      const dropped = (data["dropped"] as Array<{ setting: string; value: string }> | undefined) ?? [];
      if (dropped.length) console.log(`Cleared from ${String(data["from"])}: ${dropped.map((d) => `${d.setting} ${d.value}`).join("; ")}.`);
      for (const line of (data["notRun"] as string[] | undefined) ?? []) console.log(`Not run: ${line}`);
      if (data["dryRun"]) {
        console.log("Costs:");
        for (const cost of (data["costs"] as string[] | undefined) ?? []) console.log(`  - ${cost}`);
        const children = data["retiringChildProcesses"] as Array<{ pid: number; name: string }> | null | undefined;
        if (children === null) console.log("Child processes could not be verified. Retiring the old occupant can stop running work.");
        else if (children?.length === 0) console.log("No child processes were observed under the verified occupant.");
        else if (children?.length) {
          console.log("Retiring the old occupant can stop these child processes:");
          for (const child of children) console.log(`  - ${child.name} (PID ${child.pid})`);
        }
      } else {
        for (const line of switchOutcomeLines(data)) console.log(line);
      }
      for (const warning of (data["warnings"] as string[] | undefined) ?? []) console.warn(`Warning: ${warning}`);
      if (data["recoveryPending"] === true) process.exitCode = 1;
    });

  cmd
    .command("set-launch-wrapper")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .option("--argv-file <path>", "JSON array of wrapper argument strings")
    .option("--clear", "Remove the seat's stored launch wrapper")
    .requiredOption("--reason <text>", "Audit reason for the future launch wrapper")
    .option("--operator <address>", "Operator recorded on the audit event when no session identity is present")
    .option("--json", "JSON output for agents")
    .description("Save or clear an existing seat's wrapper for its next launch or handover")
    .addHelpText("after", `
Saves only this seat's launch wrapper and an audit event. The running process is
untouched; the saved wrapper is used on the next launch, resume, restore or runtime switch.
Choose exactly one of --argv-file <path> or --clear. The file contains a JSON array
of strings, such as ["/usr/local/bin/wrapper", "--flag"]. Its first argument must
be an absolute executable path or a bare command on the daemon PATH. An empty
array or --clear removes the stored wrapper, so later launches use no wrapper.
Do not put credentials in the arguments: they are stored and recorded in the audit event.

Example:
  rig seat set-launch-wrapper dev@project --argv-file wrapper.json --reason "select launch environment"`)
    .action(async (seat: string, opts: { argvFile?: string; clear?: boolean; reason: string; operator?: string; json?: boolean }) => {
      if (Number(opts.argvFile !== undefined) + Number(opts.clear === true) !== 1) {
        console.error("Choose exactly one of --argv-file <path> or --clear.");
        process.exitCode = 1;
        return;
      }
      let wrapper: unknown;
      if (opts.argvFile !== undefined) {
        try {
          wrapper = JSON.parse(readFileSync(opts.argvFile, "utf8"));
          if (!Array.isArray(wrapper) || !wrapper.every(arg => typeof arg === "string")) throw new Error("Expected an array of strings.");
        } catch {
          console.error(`Cannot read a JSON array of argument strings from ${opts.argvFile}.`);
          process.exitCode = 1;
          return;
        }
      }
      const choice = opts.clear ? { clear: true } : { wrapper };
      await runLifecycleVerb("set-launch-wrapper", seat, { ...choice, reason: opts.reason, operator: opts.operator }, opts, data => {
        console.log(`Launch wrapper ${data["changed"] === false ? "unchanged" : data["to"] === null ? "cleared and audited" : "recorded and audited"}.`);
        console.log("The next fresh launch or rebuild handover uses the saved wrapper. The running process is untouched.");
      });
    });

  cmd
    .command("set-cwd")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .requiredOption("--cwd <directory>", "Absolute working directory on the daemon's host; created if missing")
    .requiredOption("--reason <text>", "Audit reason for the future launch directory")
    .option("--expected-node-id <id>", "Only change if the resolved seat still has this node id (from rig ps --nodes --full --json); refuses with cwd_baseline_changed before creating the folder or saving if it changed. An older daemon ignores this field.")
    .option("--expected-cwd <directory>", "Only change if the seat's saved launch directory still matches this absolute path on the daemon's host; refuses with cwd_baseline_changed before creating the folder or saving if it changed. An older daemon ignores this field.")
    .option("--operator <address>", "Operator recorded on the audit event when no session identity is present")
    .option("--json", "JSON output for agents")
    .description("Save an existing seat's working directory for its next fresh launch or rebuild handover")
    .addHelpText("after", `
Saves the directory (and an audit event) for this seat's next launch. The seat's
identity, address, queue and history are kept. set-cwd creates the folder if it's
missing and writes nothing else there: the next launch writes the startup files,
as it does today. Its preflight policy checks the resource copies and startup
skills that launch would place there, as they are now: an operator-edited file,
an unrecorded file with different content, or two sources for one destination
refuses the change, naming those paths. It's a point-in-time check, not a
guarantee against later changes; at adoption, launch applies its own policy.
(A refusal may leave the new folder created; nothing else changes.)

Pass --expected-node-id and/or --expected-cwd from an earlier inspection to guard
against a seat recreated or moved in between: if either no longer matches, set-cwd
refuses with cwd_baseline_changed before creating the new folder or saving anything.
An older daemon ignores these expectation fields.

The saved directory doesn't move the running process. Adopt it with
  rig seat launch <seat> --fresh --stop --reason <text>   (a blank conversation) or
  rig seat handover <seat> --source rebuild --reason <text>   (carries durable context)
Until then, background work can already use the saved directory. For a Claude
session OpenRig adopted (rig attach --self, adopt, bind or reconcile), for example,
collector provisioning merges .claude/settings.local.json there (under its existing
preservation rules; the collector script itself lives in instance state, not the
seat's folder); a managed Claude launch carries its collector in its own launch
settings instead. Managed compaction, manual or automatic, asks a seat to write its
restore map there, which may be outside its current workspace, where a seat
without bypass permissions may meet a write prompt. Adopting promptly is guidance; it doesn't protect against a poll or
a compaction that runs before your next command.
Before adopting, don't rig down/rig up or hand over by fork: those resume the
existing conversation in the saved directory, and Claude keeps conversations per
project directory, so a resume there may not find it (not run natively).
rig seat restart --keep-conversation (Codex) isn't adoption: it respawns in the
directory it observes from the running process.

Files in the old directory are left as they are; other seats may still use them.
Examples:
  rig seat set-cwd planning-lead@project --cwd /work/project/seats/planning-lead --reason "isolate planning"
  rig seat set-cwd planning-lead@project --cwd /work/project/seats/planning-lead --expected-node-id 01J... --expected-cwd /work/project --reason "isolate planning"`)
    .action(async (seat: string, opts: { cwd: string; reason: string; expectedNodeId?: string; expectedCwd?: string; operator?: string; json?: boolean }) => {
      await runLifecycleVerb("set-cwd", seat, {
        cwd: opts.cwd,
        reason: opts.reason,
        operator: opts.operator,
        ...(opts.expectedNodeId !== undefined ? { expectedNodeId: opts.expectedNodeId } : {}),
        ...(opts.expectedCwd !== undefined ? { expectedCwd: opts.expectedCwd } : {}),
      }, opts, data => {
        const s = data["seat"] as { logicalId?: string; rigName?: string } | undefined;
        console.log(`Launch directory for ${s?.logicalId}@${s?.rigName}: ${String(data["to"])}${data["changed"] === false ? " (already selected)" : " (audited)"}.`);
        console.log("set-cwd wrote nothing there but the folder: the next fresh launch or rebuild handover writes its startup files.");
        console.log("The running process keeps its current directory. Adopt the new one promptly with either:");
        console.log(`  rig seat launch ${seat} --fresh --stop --reason <text>   (a blank conversation)`);
        console.log(`  rig seat handover ${seat} --source rebuild --reason <text>   (carries durable context)`);
        console.log("Until then, background work can already use the saved directory, such as a Claude seat's managed compaction (see rig seat set-cwd --help).");
        console.log("Files in the previous directory are left as they are; other seats may still use them.");
      });
    });

  cmd
    .command("launch")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .requiredOption("--fresh", "Explicitly create a blank native occupant; no continuity source is used")
    .option("--reason <text>", "Audit reason (required when executing, optional with --plan)")
    .option("--plan", "Preview this fresh launch without changing any seat or starting tmux")
    .option("--stop", "Stop the current live managed occupant before launching fresh")
    .option("--recap", "Give the new session a recap of the seat's earlier session, read from its record; it stays a fresh session")
    .option("--operator <address>", "Operator recorded on the audit event")
    .option("--json", "JSON output for agents")
    .description("Launch a deliberate fresh occupant for exactly one existing seat")
    .addHelpText("after", `
No resume, fork, rebuild, snapshot, checkpoint, or restore packet is used.
With --recap, the new session's last startup input is a recap of the seat's earlier
session: its last few exchanges, read from the record of the seat's newest session
that has a recorded native id. The new session doesn't have the earlier conversation.
The result's recap field says what was seen of the send: consumed (Claude's input box
was seen to clear), accepted (submitted on Codex, whose input box isn't read),
unconfirmed (sent, but whether it was submitted wasn't seen) or none (nothing sent).
None of these says the agent read it. --plan shows whether a recap is available.
A live managed seat requires --stop; adopted and unmanaged sessions are refused.
A pane that holds only a shell after a failed start (the harness never started or
returned to the shell, and the pane is an idle shell now) is replaced without --stop.
Sibling seats stay attached and untouched. The runtime adapter composes a new
command from current settings; launch does not replay a stored wrapper command.
The seat launch environment and managed executable selection still apply.
Preview is a read-only snapshot, not a reservation or a native readiness check.
A successful preview exits 0; inspect launchable to decide whether launch is allowed.
Required startup files are checked, including inherited and culture files: missing
files block launch; an unverifiable file gives complete:false and a warning but doesn't
change launchable, since execution also warns and proceeds. Unknown tmux state gives
unknown eligibility unless already blocked. Execution rechecks files before stopping anything.
Examples:
  rig seat launch dev.impl --fresh --plan --json
  rig seat launch dev-impl@my-rig --fresh --reason "deliberate blank restart"
  rig seat launch dev.impl --fresh --stop --reason "replace managed occupant" --json
  rig seat launch dev.impl --fresh --stop --recap --reason "start over, with a recap"`)
    .action(async (seat: string, opts: { fresh: boolean; reason?: string; plan?: boolean; stop?: boolean; recap?: boolean; operator?: string; json?: boolean }) => {
      if (!opts.plan && !opts.reason?.trim()) {
        const error = { ok: false, code: "missing_reason", message: "Execution requires --reason; use --plan for a read-only preview." };
        if (opts.json) console.log(JSON.stringify(error, null, 2));
        else console.error(error.message);
        process.exitCode = 1;
        return;
      }
      await runLifecycleVerb(opts.plan ? "launch-plan" : "launch", seat, {
        fresh: opts.fresh === true,
        reason: opts.reason,
        stop: opts.stop === true,
        ...(opts.recap ? { recap: true } : {}),
        operator: opts.operator,
      }, opts, (data) => {
        if (opts.plan) {
          console.log(`Fresh launch preview: ${String(data["sessionName"])} (no changes made).`);
          console.log(`Current occupant: ${String(data["currentOccupant"])}.`);
          console.log(`Complete: ${String(data["complete"])}; launchable: ${data["launchable"] == null ? "unknown" : String(data["launchable"])}; stop required: ${data["stopRequired"] == null ? "unknown" : String(data["stopRequired"])}; would stop: ${data["wouldStop"] == null ? "unknown" : String(data["wouldStop"])}.`);
          for (const blocker of data["blockers"] as Array<{ message: string; guidance?: string }>) {
            console.log(`Blocked: ${blocker.message}`);
            if (blocker.guidance) console.log(blocker.guidance);
          }
          const startup = data["startup"] as { projectionCount: number; fileCount: number; actionCount: number };
          console.log(`Startup: ${startup.projectionCount} projections, ${startup.fileCount} files, ${startup.actionCount} actions.`);
          for (const sibling of data["siblings"] as Array<{ logicalId: string }>) console.log(`Sibling ${sibling.logicalId}: unchanged.`);
          // OPR.0.7.0.9: the seat's own launch additions, as the seat view shows them.
          for (const line of seatLaunchAdditionLines(data["launchAdditions"] as SeatLaunchAdditionsView | null | undefined)) console.log(line);
          const recap = data["recap"] as { available: boolean; reason?: string } | undefined;
          if (recap) console.log(recap.available ? "Recap: available with --recap." : `Recap: not available (${recap.reason}).`);
          return;
        }
        const s = data["seat"] as { logicalId?: string; rigName?: string } | undefined;
        const superseded = data["supersededSessionIds"] as string[] | undefined;
        console.log(`Fresh occupant ready: ${s?.logicalId}@${s?.rigName} (${String(data["sessionName"])}).`);
        console.log(`Generation: ${String(data["generation"])}; model: ${String(data["model"] ?? "none")}.`);
        console.log(`Startup policy: ${String(data["startupPolicyHash"])}; superseded sessions: ${superseded?.length ?? 0}.`);
        const recap = data["recap"] as string | undefined;
        console.log(recap === undefined || recap === "none"
          ? "No continuity source was used; siblings and durable work were preserved."
          : `A recap of the earlier session was sent (${recap}); the session is still a fresh one. Siblings and durable work were preserved.`);
      });
    });

  cmd
    .command("restart")
    .argument("[seat]", "Canonical session name or logical seat ref (omit with --rig or --all-rigs for the fleet form)")
    .option("--keep-conversation", "Resume the seat's own conversation in its own pane; never a fresh launch or fork (required, except with --follow or --cancel)")
    .option("--reason <text>", "Audit reason (required when executing)")
    .option("--plan", "Run every check and show what a restart would keep; nothing is stopped or restarted")
    .option("--verify", "With --keep-conversation: re-read the last restart's evidence, restarting nothing (Codex: after a real tool-using turn, check whether the restarted seat can be reported as moved)")
    .option("--restart-anyway", "Claude seats: restart even when the plan finds nothing to change")
    .option("--expect-account <text>", "Codex seats, with --verify: the account Codex's /status Account line must name")
    .option("--operator <address>", "Operator recorded on the audit event")
    .option("--host <id>", "Restart a seat on this registered machine, over its SSH entry, as this seat")
    .option("--rig <rig>", "Fleet form: plan every Claude Code seat in this rig (repeatable)", (value: string, previous: string[] = []) => [...previous, value])
    .option("--all-rigs", "Fleet form: plan every Claude Code seat on this machine's daemon")
    .option("--runtime <runtime>", "Fleet form: claude-code, the only runtime it supports (optional)")
    .option("--wait-for-idle <seconds>", "Fleet form: restart only seats confirmed idle, waiting up to this long for the whole run (suggested: 1800)")
    .option("--apply <digest>", "Fleet form: run exactly the plan with this digest, one seat at a time, then follow the run")
    .option("--detach", "Fleet form, with --apply: return the run's handle without following it")
    .option("--follow <handle>", "Fleet form: follow a run this daemon holds (Ctrl-C ends the following, not the run)")
    .option("--cancel <handle>", "Fleet form: start no further seat in this run (the plan lists the runs this daemon holds); a restart under way finishes")
    .option("--json", "JSON output for agents")
    .description("Restart one Codex or Claude Code seat in place, on its own conversation; or, with --rig/--all-rigs, this daemon's Claude Code seats, one at a time")
    .addHelpText("after", `
Claude Code seats: restarts Claude in the seat's own pane on the same conversation,
on the version its installation selects now, with OpenRig's own settings (hook
bridge, status-line throttle).
  --plan     shows what it keeps and changes, with three versions: running before
             (recorded at launch, else unknown), target (read now) and, after a
             run, observed after. Nothing is stopped.
  (a run)    shows the same plan and restarts only if the seat still matches it,
             else plan_changed. With nothing to change it returns
             nothing_to_change (--restart-anyway overrides); an unknown version
             or launcher restarts.
  --verify   re-reads the last restart: whether the new Claude still runs, its
             conversation, the settings it carries and its version. It restarts
             nothing.

A saved Claude permission mode applies at the next managed launch, including a
restore that resumes the conversation. This in-place restart uses the launch-time
arguments, even with --restart-anyway: permission flags apply again; with none,
Claude's own resume decides the mode. For a stopped seat, rig launch <rig> <node> --plan
previews restore selection (requires a snapshot). Use the selected snapshot ID with rig launch <rig> <node> --snapshot-id <id>; a non-pod seat needs that explicit ID to restore rather than start a new session. A running seat is left unchanged.
A fresh launch starts a new conversation; preview it without changes:
rig seat launch <seat> --fresh --plan.

It keeps the running options, config directory, folder and launch wrapper (and a
wrapper's own choice of Claude), and starts through the seat's recorded start
path: the claude its launch went through, a wrapper or shim the pane's shell found
first included. A claude that is a shell alias or function can't be run this way;
the plan says so. It doesn't choose an account: the relaunch uses
the seat's current auth reference, shown in the plan by name. It never installs an
update or retries. It keeps the running --model, and a launch with none carries
the seat's saved model (the plan's Model line says which). Afterwards only the new
Claude's hooks are accepted for the seat. Linux and macOS.

Results: restarted and nothing_to_change exit 0. not_started, incomplete and
native_unknown exit 1. incomplete and native_unknown give a recovery command where
one applies (none when the new process couldn't be identified: check the pane with
rig capture <seat>); not_started gives none, as the original Claude still runs. A refusal stops nothing and exits 1, or 2
when tmux or the daemon fails. If the CLI's wait times out, it reports
restart_outcome_unknown and sends nothing again: --plan refuses with
restart_in_progress while it runs, then shows its result as lastRestart.
More: "Restarting a Claude Code seat in place" in the RigSpec reference.

Claude Code and Codex seats alike: a restart is refused with restart_in_progress
while a restart of the seat is running in this daemon, or when another restart ran
while this request waited, even if that one has finished (read what --plan shows
first). A restart that started and never recorded a result, and isn't running in
this daemon, is shown as staleRestart; it does not block a new restart.
lastRestart is the last restart that recorded a result, so it can be older than a
staleRestart. --plan can also refuse before it shows either, for example with
resume_binding_unverified after a restart that left no replacement process: then
look at the pane with rig capture <seat>.

Codex seats: restarts so the seat reads its Codex home's current account.
The seat's own conversation resumes in its own pane with the settings the running
Codex uses now (model, effort, profile, permissions, cwd, Codex home), with one
exception: an explicit effort choice saved with rig seat set-effort is applied, and
--plan shows that change. With no saved choice (never set, or cleared with --clear),
an effort difference refuses as settings_drift, as a pending set-model does; the
next ordinary managed launch or resume resolves effort instead.
A developer_instructions command-line difference also doesn't refuse the restart.
Managed launches use that override for startup guidance, but a manual resume can
carry a person's own value too. This in-place restart doesn't preserve the override
or rebuild startup guidance; --plan and the result report when it changes. To
refresh startup guidance, or adopt new openrig-core in a home other seats share,
use the normal restore path together: rig down, then rig up --existing.
This never switches an account (use rig auth switch first), never reads credentials,
never launches fresh, forks or retries. Peers sharing the Codex home are reported,
not restarted. An openrig-core upgrade waiting in the seat's Codex home installs
between the old Codex's stop and the new one's start, unless another Codex seat still
runs there; then a warning names those seats.
Mid-turn activity and child processes are shown in --plan and the result; deciding
whether to interrupt them is the operator's call.
An adopted seat (origin=claimed) refuses with claimed_session. The stored conversation
must match the one the running Codex's command line names (or, when it names none, the
only one Codex has logged since it started); OpenRig can't tell which conversation
Codex is on now. If it was changed inside the running Codex, the restart may refuse or
resume the earlier one: check the pane with rig capture <seat> first.
--plan starts no Codex process: the network override, --no-daemon and add-dirs are
taken from the running Codex's own command line, not probed again. Building the
command can create OpenRig's own seat-bin link, as every managed launch does.
Linux and macOS: the running Codex's arguments, Codex home and working directory are
read from /proc on Linux, and on macOS from its launch record (KERN_PROCARGS2) and
lsof, for a Codex running as the daemon's own user. Elsewhere, or when the OS gives no
reading, it refuses with settings_unverified before anything is stopped.
Results: restarted_account_unverified, not_started (the original is still running),
incomplete (it exited; the resume was not proven; the pane may be held for recovery),
native_unknown (what happened could not be observed). Only --verify reports moved,
and only with a completed tool turn since the restart AND --expect-account matched.
With --host, the same restart runs on that machine against its daemon, over its SSH entry; the audit names this
seat as the operator unless --operator does, and the result is that machine's, as it reports it.
Fleet form (Claude Code seats on this machine's daemon, #3766): with --rig <rig>
(repeatable) or --all-rigs and no seat, it plans one row per Claude Code seat:
would restart (with its reasons and versions), nothing to change, not running,
refused (its single-seat refusal) or not included (the seat running this command,
with its own single-seat command). Nothing is stopped; the plan ends with a digest.
--plan may be given to the plan; beside --apply or --cancel it is refused.
  --apply <digest> --reason <text>
             runs exactly that plan: the daemon returns a run handle at once and
             this command follows it, printing each seat's result as it lands.
             Each seat is restarted as rig seat restart <seat> --keep-conversation
             restarts it, one at a time; an incomplete or unknown result is
             reported with its recovery and the others carry on. A plan that
             changed since restarts nothing and is shown again. Another run
             already going makes this one wait its turn.
  --wait-for-idle <seconds>
             (plan and apply alike) restarts only seats confirmed idle, passing
             over the others until the one deadline; each seat's pane is read once
             more under its lease before anything stops. Without it, activity is
             shown and not refused, as for one seat.
  --follow <handle>, --cancel <handle>
             follow a run again, or start no further seat (a restart under way
             finishes). Ctrl-C ends only the following. These two restart
             nothing, so they don't need --keep-conversation.
The run lives in the daemon's memory: results of seats that weren't restarted and
the live progress don't survive a daemon restart; a restarted seat's result stays
in its own journal: its plan shows it as lastRestart, naming the run. Nothing resumes or
retries by itself. Exit 0 when every seat ends restarted, nothing_to_change, not
running or not included; 1 otherwise; 2 when tmux or the daemon fails; 130 when
Ctrl-C ends the following before the run ends.
Examples:
  rig seat restart --rig my-rig --keep-conversation --wait-for-idle 1800
  rig seat restart --rig my-rig --keep-conversation --wait-for-idle 1800 --apply <digest> --reason "pick up the new Claude"
  rig seat restart dev.impl --keep-conversation --plan --json
  rig seat restart dev-impl@my-rig --keep-conversation --reason "take the home's new account"
  rig seat restart dev.impl --keep-conversation --verify --expect-account me@example.com
  rig seat restart dev-claude@my-rig --keep-conversation --reason "pick up the new Claude"
  rig seat restart dev-claude@my-rig --keep-conversation --verify`)
    .action(async (seat: string | undefined, opts: { keepConversation?: boolean; reason?: string; plan?: boolean; verify?: boolean; restartAnyway?: boolean; expectAccount?: string; operator?: string; host?: string; json?: boolean }
      & FleetCliOptions) => {
      // Every restart says it keeps the conversation; following or cancelling a fleet run restarts nothing.
      if (!opts.keepConversation && opts.follow === undefined && opts.cancel === undefined) {
        const error = { ok: false, code: "invalid_options",
          message: "rig seat restart takes --keep-conversation: it resumes the seat's own conversation in its own pane. Only --follow and --cancel go without it." };
        if (opts.json) console.log(JSON.stringify(error, null, 2));
        else console.error(error.message);
        process.exitCode = 1;
        return;
      }
      const fleet = opts.rig !== undefined || opts.allRigs || opts.runtime !== undefined || opts.waitForIdle !== undefined || opts.apply !== undefined
        || opts.follow !== undefined || opts.cancel !== undefined || opts.detach;
      if (fleet || seat === undefined) {
        const refusal = seat !== undefined ? "Name one seat, or select seats with --rig/--all-rigs; not both."
          : opts.verify || opts.restartAnyway || opts.expectAccount !== undefined || opts.host ? "--verify, --restart-anyway, --expect-account and --host are single-seat options."
          : !fleet ? "Name the seat to restart, or select seats with --rig <rig> or --all-rigs." : null;
        if (refusal) {
          const error = { ok: false, code: "invalid_options", message: refusal };
          if (opts.json) console.log(JSON.stringify(error, null, 2));
          else console.error(error.message);
          process.exitCode = 1;
          return;
        }
        const deps = getDeps();
        const daemon = await getDaemonStatus(deps.lifecycleDeps);
        if (!daemonStatusGuard(daemon, { json: opts.json })) return;
        await runFleetRestart(opts, { client: deps.clientFactory(getDaemonUrl(daemon)),
          caller: readOpenRigEnv("OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME")?.trim() || null });
        return;
      }
      if (opts.plan && opts.verify) {
        const error = { ok: false, code: "invalid_options", message: "--plan and --verify are separate steps; pass one." };
        if (opts.json) console.log(JSON.stringify(error, null, 2));
        else console.error(error.message);
        process.exitCode = 1;
        return;
      }
      if (!opts.plan && !opts.verify && !opts.reason?.trim()) {
        const error = { ok: false, code: "missing_reason", message: "A restart requires --reason; use --plan for a read-only preview." };
        if (opts.json) console.log(JSON.stringify(error, null, 2));
        else console.error(error.message);
        process.exitCode = 1;
        return;
      }
      if (opts.host) {
        const seatName = readOpenRigEnv("OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME")?.trim() || undefined;
        const origin = await originFor(seatName, depsOverride?.host?.selfHostId ?? (() => localSelfHostId(getDeps().lifecycleDeps)));
        const changes = !opts.plan && !opts.verify;
        const operator = opts.operator ?? (changes ? origin : undefined);
        await runOnSshHost(opts.host, "seat restart", [
          "seat", "restart", seat, "--keep-conversation",
          ...(opts.plan ? ["--plan"] : []),
          ...(opts.verify ? ["--verify"] : []),
          ...(opts.restartAnyway ? ["--restart-anyway"] : []),
          ...(opts.expectAccount !== undefined ? ["--expect-account", opts.expectAccount] : []),
          ...(opts.reason !== undefined ? ["--reason", opts.reason] : []),
          ...(operator ? ["--operator", operator] : []),
          ...(opts.json ? ["--json"] : []),
        ], {
          origin,
          json: opts.json,
          ...(changes ? { changes: { check: `rig seat restart ${seat} --keep-conversation --plan --host ${opts.host} (its lastRestart says whether this restart ran); don't restart it again on this result alone` } } : {}),
        }, depsOverride?.host);
        return;
      }
      if (opts.verify) {
        await runLifecycleVerb("restart-verify", seat, { expectAccount: opts.expectAccount }, opts, (data) => {
          if (data["runtime"] === "claude-code") { printClaudeRestartVerify(data); return; }
          console.log(`${String(data["outcome"])}: ${String(data["message"])}`);
          const turn = data["toolTurn"] as { completed: number; errors: number; state: string };
          console.log(`Tool turn since the restart: ${turn.state}, ${turn.completed} completed, ${turn.errors} errors.`);
          console.log(`Account evidence: ${(data["accountEvidence"] as { detail: string }).detail}`);
        });
        return;
      }
      const body = opts.plan ? {} : { reason: opts.reason, operator: opts.operator };
      await runLifecycleVerb(opts.plan ? "restart-plan" : "restart", seat, body, opts, (data) => {
        printRestartReport(data);
      }, opts.plan ? undefined : (plan) => {
        // The plan is shown before the run, and the run is tied to it: a seat that changed since is returned unrestarted.
        if (!opts.json) { printRestartReport(plan); console.log(""); }
        return { ...body, fingerprint: plan["fingerprint"], ...(opts.restartAnyway ? { restartAnyway: true } : {}) };
      });
    });

  cmd
    .command("continue")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .option("--json", "JSON output for agents")
    .description("Deliver pending startup context to the same fresh or forked conversation")
    .addHelpText("after", "\nResolve any native prompt first. A pending Codex fork must have a verified child identity. This reuses the existing occupant and does not relaunch or replay an attempted delivery.")
    .action(async (seat: string, opts: { json?: boolean }) => {
      await runLifecycleVerb("continue", seat, {}, opts, data => {
        console.log(String(data["message"]));
      });
    });

  cmd
    .command("stop")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .requiredOption("--reason <text>", "Audit reason recorded on the session.stopped event")
    .option("--operator <address>", "Operator recorded on the audit event")
    .option("--stop-scopes", "Also stop this seat's observed systemd scope (Linux only); no process-name search")
    .option("--json", "JSON output for agents")
    .description("Stop exactly one managed seat: kills only a live seat's tmux session, or keeps a seat never started down (audited)")
    .addHelpText("after", `
With --stop-scopes, also stop this seat's own systemd scope observed before the session kill (Linux only).
If no own scope or running process is observed, cleanup is skipped; no leftovers are searched for. An unloaded unit counts as stopped.
An already absent session succeeds with this flag, but cannot rediscover a scope from an earlier failed cleanup.
Siblings are untouched. Without that flag a dead seat is refused (use rig seat clean), except a
seat that declares keep_alive: its stop is recorded, so it stays down. A seat
that has never started (created without launching, or whose starts all ended
before they were ready) has nothing to kill: its stop and reason are recorded, so
restore, rig start, rig start --last, queued work and keep_alive leave it down
until a start of it is ready. Start it explicitly with rig launch <rig> <seat>.
Repeating the stop keeps the first record. An adopted
session is refused: to end only it, run rig unclaim <session> (it releases the
session and leaves its process running), then end that process and the
underlying tmux session, including any remaining shell. Closing only its
viewing window leaves the tmux session running. rig down <rig> leaves a
session OpenRig didn't start running.
A seat handed over (fresh, fork or rebuild) before OpenRig 0.7.9 was recorded as
adopted. Where retained handover records identify its successor unambiguously,
the upgrade records it as launched, so it stops like any other launched seat.
Missing or ambiguous records keep the adopted origin. rig seat status shows
each seat's recorded origin. Stopping ends that agent's session and any work in progress:
check it first (rig capture <seat>) and stop only a seat you own or were asked to
stop. rig seat launch <seat> --fresh --reason <text> starts
a fresh occupant there; it does not resume the stopped conversation.
To change only a setting such as the seat's model or launch environment, save
it first (rig seat set-model, rig seat set-env) and choose how the seat takes it
before you stop anything: rig seat handover <seat> --source fork:<seat> or
rebuild carries its work into a successor, and a restore of the whole rig
(rig down, then rig up <rig> --existing) resumes each conversation it can.
Whether a stopped seat's conversation can still be resumed depends on its runtime.
A community harness stop closes its managed pane; its native processes or compute
may outlive it. Inspect their own lifecycle receipts.
An intentionally stopped seat does not degrade an otherwise running rig.
Running counts still exclude the stopped seat; stopping every seat leaves the
rig stopped. Examples:
  rig seat stop dev-impl@my-rig --reason "wave boundary retirement"
  rig seat stop dev.impl --reason "stuck occupant" --json`)
    .action(async (seat: string, opts: { reason: string; operator?: string; json?: boolean; stopScopes?: boolean }) => {
      await runLifecycleVerb("stop", seat, { reason: opts.reason, operator: opts.operator, ...(opts.stopScopes ? { stopScopes: true } : {}) }, opts, (data) => {
        const s = data["seat"] as { logicalId?: string; rigName?: string } | undefined;
        const scope = data["scopeStop"] as { message?: string } | undefined;
        if (scope?.message) console.log(scope.message);
        if (data["alreadyDown"] || data["beforeFirstStart"]) {
          console.log(`${String(data["message"])} (seat ${s?.logicalId}@${s?.rigName})`);
          return;
        }
        console.log(`Stopped ${String(data["sessionName"])} (seat ${s?.logicalId}@${s?.rigName}).`);
        console.log("Session marked exited, binding cleared; siblings untouched. Relaunch via the normal launch surface.");
        if (data["paneOnly"]) console.log("Only the community seat viewer was closed. Native execution, storage and compute may remain; inspect the selected environment or harness lifecycle.");
      });
    });

  cmd
    .command("clean")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .requiredOption("--reason <text>", "Audit reason recorded on the session.cleaned event")
    .option("--operator <address>", "Operator recorded on the audit event")
    .option("--json", "JSON output for agents")
    .description("Return a DEAD seat to launchable (clears stale binding + session records; audited)")
    .addHelpText("after", `
Live owner state is preserved: the node row, session history (incl. resume
tokens), and the occupant-tenure ledger are untouched. A live seat is refused
(use rig seat stop). Examples:
  rig seat clean dev-impl@my-rig --reason "clean exit observed, relaunch wanted"
  rig seat clean dev.impl --reason "post-crash tidy" --json`)
    .action(async (seat: string, opts: { reason: string; operator?: string; json?: boolean }) => {
      await runLifecycleVerb("clean", seat, { reason: opts.reason, operator: opts.operator }, opts, (data) => {
        const s = data["seat"] as { logicalId?: string; rigName?: string } | undefined;
        const actions = data["actions"] as { sessionsExited?: string[]; bindingCleared?: boolean } | undefined;
        console.log(`Cleaned seat ${s?.logicalId}@${s?.rigName}.`);
        console.log(`Sessions marked exited: ${actions?.sessionsExited?.length ? actions.sessionsExited.join(", ") : "none (already terminal)"}; binding cleared: ${actions?.bindingCleared ? "yes" : "no"}.`);
        console.log("Owner state preserved (node, session history, tenure ledger). The seat is launchable again.");
      });
    });

  // OPR.0.4.0.22 — set a managed seat's durable resume token (attested + audited).
  // The token is read from STDIN ONLY (never a positional argv, which would leak
  // via shell history + argv/ps) and is NEVER echoed back.
  cmd
    .command("set-resume-token")
    .argument("<session>", "Canonical session name (e.g. dev-impl@my-rig)")
    .option("--token-stdin", "Read the resume token from STDIN (the only supported input path)")
    .requiredOption("--reason <text>", "Operator attestation recorded in the append-only audit event")
    .option("--json", "JSON output for agents")
    .description("Set a managed seat's durable resume token (token read from stdin; attested + audited)")
    .addHelpText("after", `
The token is read from STDIN only (never an argument).
${process.platform === "win32" ? "In PowerShell:" : "Examples:"}
  ${resumeTokenStdinExample("dev-impl@my-rig", "founder re-authed")}${process.platform === "win32" ? "" : '\n  pbpaste | rig seat set-resume-token dev-qa@my-rig --token-stdin --reason "manual codex thread id" --json'}
`)
    .action(async (session: string, opts: { tokenStdin?: boolean; reason: string; json?: boolean }) => {
      const deps = getDeps();
      if (!opts.tokenStdin) {
        console.error("set-resume-token requires --token-stdin: the token is read from stdin, never passed as an argument (it would leak via shell history / ps).");
        const hint = process.platform === "win32" ? "Pipe it in PowerShell" : "Pipe it in";
        console.error(`${hint}: ${resumeTokenStdinExample("'<session>'", "...")}`);
        process.exitCode = 2;
        return;
      }
      const token = (await readStdin()).trim();
      if (!token) {
        console.error("No resume token received on stdin.");
        process.exitCode = 2;
        return;
      }
      const status = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(status, { json: opts.json })) return;
      const client = deps.clientFactory(getDaemonUrl(status));
      const res = await client.post<Record<string, unknown>>(
        `/api/sessions/${encodeURIComponent(session)}/resume-token`,
        { token, reason: opts.reason },
        { headers: terminalAuthHeaders() },
      );
      // The token is NEVER echoed in either output mode (the daemon response is
      // already redacted).
      if (opts.json) {
        console.log(JSON.stringify(res.data));
        if (res.status >= 400) process.exitCode = 1;
        return;
      }
      if (res.status >= 400) {
        console.error(`error: ${String(res.data["message"] ?? res.data["error"] ?? "unknown")}`);
        process.exitCode = 1;
        return;
      }
      console.log(`Set resume token for ${session}: ${String(res.data["resumeType"] ?? "")} (provenance: operator). Token redacted.`);
    });

  return cmd;
}

interface HandoverActionOpts {
  expectOccupant?: string;
  source?: string;
  reason?: string;
  operator?: string;
  dryRun?: boolean;
  /** #2985: adopt the running successor of a failed handover instead of starting a new one. */
  recover?: boolean;
  json?: boolean;
}

const EXPECT_OCCUPANT_HELP = "Require this full occupant generation under the lifecycle lease (requires a supporting daemon). " +
  "For Claude Code or Codex, read it with rig seat runtime-home <seat> --json.";

function unsupportedCheckedHandover(opts: HandoverActionOpts): void {
  const error = { ok: false, code: "occupant_check_unavailable", noEffect: true,
    message: "This daemon does not expose checked handovers. No unchecked request was sent.",
    guidance: "Use a daemon that supports --expect-occupant; inspect the seat before making a new request." } satisfies SeatStatusError & { noEffect: true };
  if (opts.json) console.log(JSON.stringify(error, null, 2));
  else printSeatError(error, error.message);
  process.exitCode = 1;
}

/** Shared handover action for both `rig seat handover` and the top-level
 *  `rig handover` verb (OPR.0.4.3.04). Posts to the same daemon route. */
export async function runSeatHandover(seat: string, opts: HandoverActionOpts, deps: SeatDeps): Promise<void> {
  if (!opts.reason?.trim()) {
    const error: SeatStatusError = {
      ok: false,
      code: "missing_reason",
      message: "Missing required option: --reason <reason>",
      guidance: "Provide an explicit handover reason, for example: --reason context-wall",
    };
    if (opts.json) {
      console.log(JSON.stringify(error, null, 2));
    } else {
      printSeatError(error, "Missing required option: --reason <reason>");
    }
    process.exitCode = 2;
    return;
  }

  if (opts.recover === true && (opts.source !== undefined || opts.dryRun === true)) {
    const message = "--recover adopts the successor the failed handover launched; it takes no --source and has no --dry-run.";
    const error: SeatStatusError = { ok: false, code: "invalid_options", message,
      guidance: `Run: rig seat handover ${seat} --recover --reason "<why>"` };
    if (opts.json) console.log(JSON.stringify(error, null, 2));
    else printSeatError(error, message);
    process.exitCode = 2;
    return;
  }

  const daemon = await getDaemonStatus(deps.lifecycleDeps);
  if (!daemonStatusGuard(daemon)) return; // B8-1b: epistemic-matched

  const client = deps.clientFactory(getDaemonUrl(daemon));
  if (opts.recover === true) {
    await runSeatHandoverRecover(seat, opts, client);
    return;
  }
  const handoverRoute = `/api/seat/handover/${encodeURIComponent(seat)}${opts.expectOccupant !== undefined ? "/checked" : ""}`;
  const handoverBody = {
    ...(opts.expectOccupant !== undefined ? { expectOccupant: opts.expectOccupant } : {}),
    source: opts.source,
    reason: opts.reason,
    operator: opts.operator,
    dryRun: opts.dryRun === true,
  };
  let res;
  try {
    // #260: a mutating handover launches and readies the successor, so it gets the
    // launch request window. A dry run only plans, and keeps the default deadline.
    res = opts.dryRun === true
      ? await client.post<SeatHandoverPlan | SeatHandoverMutationResult | SeatStatusError>(handoverRoute, handoverBody)
      : await client.post<SeatHandoverPlan | SeatHandoverMutationResult | SeatStatusError>(handoverRoute, handoverBody, { timeoutMs: 120_000 });
  } catch (err) {
    if (opts.expectOccupant !== undefined && err instanceof DaemonResponseError && err.status === 404) {
      unsupportedCheckedHandover(opts);
      return;
    }
    // The daemon keeps working when the client stops waiting, so reaching the bound leaves a
    // mutating handover's outcome unknown. One request; no retry.
    if (opts.dryRun === true || !(err instanceof DaemonTimeoutError)) throw err;
    const error = {
      ok: false as const,
      code: "handover_outcome_unknown",
      status: "unknown",
      message: "The CLI stopped waiting for the daemon after 120 seconds, so the handover outcome is unknown. The daemon may still be working on it.",
      guidance: `Inspect the seat before considering another handover: rig seat status ${seat}. A handover result shown there may belong to an earlier attempt.`,
    };
    if (opts.json) console.log(JSON.stringify(error, null, 2));
    else printSeatError(error, error.message);
    process.exitCode = 1;
    return;
  }

  if (opts.expectOccupant !== undefined && res.status === 404) {
    const code = typeof res.data === "object" && res.data !== null && "code" in res.data ? res.data.code : undefined;
    if (code === undefined) { unsupportedCheckedHandover(opts); return; }
  }

  if (opts.json) {
    console.log(JSON.stringify(res.data, null, 2));
    if (res.status >= 400) process.exitCode = res.status >= 500 ? 2 : 1;
    return;
  }

  if (res.status >= 400) {
    printSeatError(res.data as SeatStatusError, `Seat handover failed (HTTP ${res.status})`);
    for (const warning of (res.data as SeatStatusError).warnings ?? []) console.error(`Warning: ${warning}`);
    process.exitCode = res.status >= 500 ? 2 : 1;
    return;
  }

  const data = res.data as SeatHandoverPlan | SeatHandoverMutationResult;
  if (data.dryRun) {
    printHumanHandoverPlan(data);
  } else {
    printHumanHandoverResult(data);
  }
}

/** #2985 / #2861: `--recover` adopts the running successor of a handover that failed after launching it. The daemon
 *  proves the pane's process is that launch before committing, and types nothing into the pane. */
async function runSeatHandoverRecover(seat: string, opts: HandoverActionOpts, client: ReturnType<SeatDeps["clientFactory"]>): Promise<void> {
  let res;
  try {
    // The proof waits for the seat's lifecycle lease and, when a first sample can't prove the successor, sleeps 3 s and
    // samples again before it can commit, so the 5 s default deadline is too short (as for `rig seat set-runtime --recover`).
    res = await client.post<SeatHandoverMutationResult | SeatStatusError>(`/api/seat/handover/${encodeURIComponent(seat)}${opts.expectOccupant !== undefined ? "/checked" : ""}/recover`,
      { reason: opts.reason, operator: opts.operator, ...(opts.expectOccupant !== undefined ? { expectOccupant: opts.expectOccupant } : {}) }, { timeoutMs: 60_000 });
  } catch (err) {
    if (opts.expectOccupant !== undefined && err instanceof DaemonResponseError && err.status === 404) {
      unsupportedCheckedHandover(opts);
      return;
    }
    // The daemon keeps working when the client stops waiting: the adoption may still commit. One request; no retry.
    if (!(err instanceof DaemonTimeoutError)) throw err;
    const error = {
      ok: false as const,
      code: "handover_outcome_unknown",
      status: "unknown",
      message: "The CLI stopped waiting for the daemon after 60 seconds, so the outcome of the handover recovery is unknown. The daemon may still be working on it.",
      guidance: `Inspect the seat with: rig seat status ${seat}. Running the recovery again is safe: it types nothing, and finds nothing left to adopt if this one committed. Another handover or a fresh launch ends the running successor.`,
    };
    if (opts.json) console.log(JSON.stringify(error, null, 2));
    else printSeatError(error, error.message);
    process.exitCode = 1;
    return;
  }
  if (opts.expectOccupant !== undefined && res.status === 404) {
    const code = typeof res.data === "object" && res.data !== null && "code" in res.data ? res.data.code : undefined;
    if (code === undefined) { unsupportedCheckedHandover(opts); return; }
  }

  if (opts.json) {
    console.log(JSON.stringify(res.data, null, 2));
    if (res.status >= 400) process.exitCode = res.status >= 500 ? 2 : 1;
    return;
  }
  if (res.status >= 400) {
    printSeatError(res.data as SeatStatusError, `Seat handover recovery failed (HTTP ${res.status})`);
    // #3915: the recovery's own warnings (an unread current conversation, a held note), as a failed handover prints its.
    for (const warning of (res.data as SeatStatusError).warnings ?? []) console.error(`Warning: ${warning}`);
    process.exitCode = res.status >= 500 ? 2 : 1;
    return;
  }
  printHumanHandoverResult(res.data as SeatHandoverMutationResult);
}

/**
 * OPR.0.4.3.04 — top-level `rig handover <seat>` verb: the operator-facing
 * surface for the full-cycle handover composer. Same route + behavior as
 * `rig seat handover`; hoisted to top-level for discoverability.
 */
export function handoverCommand(depsOverride?: SeatDeps): Command {
  const getDeps = (): SeatDeps => depsOverride ?? {
    lifecycleDeps: realDeps(),
    clientFactory: (url: string) => new DaemonClient(url),
  };
  return new Command("handover")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .option("--source <source>", "Successor source: fresh (default; launches a new agent), discovered:<id> (operator-prepared), fork:<seat> (native fork of that seat's conversation, by its session name), or rebuild (fresh agent primed from the seat's durable artifacts).")
    .option("--reason <reason>", "Why the handover is happening")
    .option("--operator <address>", "Operator initiating the handover")
    .option("--expect-occupant <generation>", EXPECT_OCCUPANT_HELP)
    .option("--dry-run", "Plan the handover without changing topology")
    .option("--recover", "Adopt the running successor of a handover that failed after launching it, keeping its conversation (needs --reason; not with --source or --dry-run)")
    .option("--json", "JSON output for agents")
    .description("Hand a seat to a successor: create -> deliver context -> verify continuity -> rebind")
    .addHelpText("after", `
All four sources execute (OPR.0.5.5.5): fresh delivers a captured restore
packet; discovered adopts an operator-prepared live session; fork:<seat> launches
a NATIVE FORK of that seat's conversation (the successor carries the incumbent
context from its first byte); rebuild launches fresh and primes from the seat's
durable artifact chain, recording exactly what it found. A source that cannot
proceed (e.g. fork with no discoverable native id) refuses honestly before any
mutation — a handover is never silently completed.

Examples:
  rig handover spec-writer@openrig-pm --reason context-wall --dry-run
  rig handover spec-writer@openrig-pm --source fresh --reason context-wall
  rig handover spec-writer@openrig-pm --source fork:spec-writer@openrig-pm --reason context-wall
  rig handover spec-writer@openrig-pm --source rebuild --reason degraded-incumbent
  rig handover spec-writer@openrig-pm --source discovered:01H... --reason mvp-proof --json`)
    .action((seat: string, opts: HandoverActionOpts) => runSeatHandover(seat, opts, getDeps()));
}

function printEffortReport(data: Record<string, unknown>): void {
  const seat = data["seat"] as { logicalId?: string; rigName?: string } | undefined;
  const requested = data["requested"] as { value: string | null; at: string; reason: string } | null;
  const saved = data["saved"] as { effective: string | null; source: string };
  const emitted = data["emitted"] as { state: string; value?: string | null; pid?: number; detail?: string };
  const observed = data["observed"] as { state: string; value?: string; at?: string; source?: string; outcome?: string; detail?: string };
  const precedence = data["precedence"] as { decided: boolean; detail: string };
  console.log(`Effort for ${seat?.logicalId}@${seat?.rigName} (${String(data["runtime"])}):`);
  console.log(`  Requested: ${requested ? `${requested.value ?? "cleared"} at ${requested.at} ("${requested.reason}")` : "never set with rig seat set-effort"}`);
  console.log(`  Saved:     ${saved.effective ? `${saved.effective} (${saved.source === "seat_choice" ? "this seat's choice" : "authored"})` : "no effort flag (runtime default)"}`);
  console.log(`  Launch:    ${emitted.state === "observed" ? `${emitted.value ?? "no effort flag"} (process ${emitted.pid})` : `unknown: ${emitted.detail}`}`);
  console.log(`  Native:    ${observed.state === "observed" ? `${observed.value} sent with the latest turn, ${observed.outcome} (${observed.source}, ${observed.at})` : `NOT VERIFIED: ${observed.detail}`}`);
  console.log(String(data["summary"]));
  if (!precedence.decided) console.log(`Note: ${precedence.detail}`);
}

/** #3253: a restart in place that can't keep or re-apply the seat's process limit says so, by what the restart did. */
type ProcessLimitsNoticeView = { state?: "not_applied" | "unknown"; kind: string; reason: string;
  requested?: { tasksMax?: number; memoryMax?: number }; ageSeconds?: number; retryable?: boolean };

/** What a seat's process limits ask for, from the keys present: `tasks_max 512`, `memory_max 4G` (bytes in the largest
 *  exact K, M, G or T suffix, else bytes), or both, comma-separated; `process_limits` when the request isn't known. */
function askedLimits(requested: { tasksMax?: number; memoryMax?: number } | undefined): string {
  const parts = [
    ...(requested?.tasksMax !== undefined ? [`tasks_max ${requested.tasksMax}`] : []),
    ...(requested?.memoryMax !== undefined ? [`memory_max ${sizeText(requested.memoryMax)}`] : []),
  ];
  return parts.length ? parts.join(", ") : "process_limits";
}

/** A byte count in the largest K, M, G or T suffix (base 1024) that divides it exactly, else bytes. */
function sizeText(bytes: number): string {
  for (const [suffix, size] of [["T", 2 ** 40], ["G", 2 ** 30], ["M", 2 ** 20], ["K", 2 ** 10]] as const) {
    if (bytes > 0 && bytes % size === 0) return `${bytes / size}${suffix}`;
  }
  return String(bytes);
}

/** The parts every process-limit line shares: what was asked, and why it wasn't applied. */
function processLimitsAskedWhy(notice: ProcessLimitsNoticeView): { asked: string; why: string } {
  const asked = askedLimits(notice.requested);
  const why = `${notice.kind}: ${notice.reason}${notice.ageSeconds !== undefined ? `, observed ${notice.ageSeconds}s ago` : ""}` +
    (notice.retryable ? "; this may be temporary" : "");
  return { asked, why };
}

/** The process-limit line of a failed seat command: what the launch it made runs under, in the restart line's form. */
function failureProcessLimitsLine(raw: Record<string, unknown> | undefined): string | null {
  if (!raw || typeof raw["kind"] !== "string" || typeof raw["reason"] !== "string") return null;
  const notice = raw as unknown as ProcessLimitsNoticeView;
  const { asked, why } = processLimitsAskedWhy(notice);
  if (notice.state === "unknown") {
    return `Process limits: ${asked}: unknown (${why}); whether what it started runs under the limit can't be told, and ` +
      "nothing was run a second time. The request stays stored, and a fresh launch applies it.";
  }
  if (notice.state === "not_applied") {
    return `Process limits: ${asked}: requested, not applied; what it started runs without it (${why}). The request stays ` +
      "stored, and a fresh launch applies it.";
  }
  return `Process limits: ${asked}: not applied (${why}).`;
}

function restartProcessLimitsLine(data: Record<string, unknown>): string | null {
  const notice = data["processLimits"] as (ProcessLimitsNoticeView & { state: "not_applied" | "unknown" }) | undefined;
  if (!notice) return null;
  const { asked, why } = processLimitsAskedWhy(notice);
  const outcome = data["outcome"] as string | undefined;
  if (notice.state === "unknown") {
    return `Process limits: ${asked}: unknown (${why}); whether the restarted seat runs under the limit can't be told, and ` +
      "nothing was run a second time. rig seat status reads where it stands; the request stays stored, and a fresh launch applies it.";
  }
  const what = !outcome ? "this restart would go on without it"
    : outcome === "not_started" ? "nothing was restarted, so the seat keeps the process it had; a restart would go on without it"
    : outcome === "restarted_account_unverified" || outcome === "moved" ? "the restart went on without it"
    : "the restart did not finish; what it started runs without it";
  return `Process limits: ${asked}: requested, not applied; ${what} (${why}). The request stays stored, and a fresh launch applies it.`;
}

function printRestartReport(data: Record<string, unknown>): void {
  if (data["runtime"] === "claude-code") { printClaudeRestartReport(data); return; }
  const seat = data["seat"] as { logicalId?: string; rigName?: string } | undefined;
  console.log(`${data["outcome"] ? String(data["outcome"]) : "preview"}: ${seat?.logicalId}@${seat?.rigName} (${String(data["sessionName"])}, pane ${String(data["pane"])}, ${String(data["paneShape"])}).`);
  console.log(String(data["message"]));
  console.log(`Conversation: ${String(data["conversationId"])} (proved by ${String(data["conversationProof"])}).`);
  const activity = data["activity"] as { state: string; detail: string };
  console.log(`Activity: ${activity.state}. ${activity.detail}`);
  const children = data["childProcesses"] as Array<{ pid: number; name: string }>;
  if (children.length > 0) console.log(`Child processes (stopped with Codex): ${children.map((child) => `${child.name} ${child.pid}`).join(", ")}.`);
  const settings = data["settings"] as { note?: string } | undefined;
  if (settings?.note) console.log(`Settings: ${settings.note}`);
  console.log(`Codex home: ${String(data["codexHome"])}.`);
  const noDaemon = data["codexNoDaemonFlag"] as { detail: string } | undefined;
  if (noDaemon) console.log(noDaemon.detail);
  const account = data["account"] as { credentialStore: { detail: string }; authFile: { detail: string }; startupGate: string | null; startupGateKind?: string | null };
  console.log(`Account: unverified. ${account.credentialStore.detail} ${account.authFile.detail}`);
  if (account.startupGate) console.log(`Codex startup gate${account.startupGateKind ? ` (${account.startupGateKind})` : ""}: ${account.startupGate}`);
  const stale = data["staleRestart"] as { startedAt: string; detail: string } | undefined;
  if (stale) console.log(`Stale restart from ${stale.startedAt}: ${stale.detail}`);
  const last = data["lastRestart"] as { outcome: string; finishedAt: string; fleetRun?: string } | undefined;
  if (last) console.log(`Last restart: ${last.outcome} at ${last.finishedAt}${last.fleetRun ? `, in fleet run ${last.fleetRun}` : ""}.`);
  const held = data["paneHeld"] as { detail: string } | undefined;
  if (held) console.log(`Pane held (remain-on-exit on): ${held.detail}`);
  const seen = data["observedAfterStop"] as { detail: string } | undefined;
  if (seen) console.log(`Observed after the stop: ${seen.detail}.`);
  const limits = restartProcessLimitsLine(data);
  if (limits) console.log(limits);
  if (data["remainingStep"]) console.log(`Remaining step: ${String(data["remainingStep"])}`);
  if (data["recoveryCommand"]) console.log(`Recovery command: ${String(data["recoveryCommand"])}`);
  for (const item of (data["couldNotSee"] as string[] | undefined) ?? []) console.log(`Could not see: ${item}`);
  for (const peer of data["peers"] as Array<{ logicalId: string; effect: string }>) console.log(`Peer ${peer.logicalId}: ${peer.effect}`);
}

/** #3766: a Claude seat's restart plan or result. Values that can hold secrets (settings, environment) are never printed:
 *  options by name, the config selector and auth reference by name. */
function printClaudeRestartReport(data: Record<string, unknown>): void {
  const seat = data["seat"] as { logicalId?: string; rigName?: string } | undefined;
  console.log(`${data["outcome"] ? String(data["outcome"]) : "plan"}: ${seat?.logicalId}@${seat?.rigName} (${String(data["sessionName"])}, pane ${String(data["pane"])}, ${String(data["paneShape"])}).`);
  console.log(String(data["message"]));
  const process = data["process"] as { pid: number; startedAt: string | null; executable: string | null };
  console.log(`Running Claude: process ${process.pid}${process.startedAt ? `, started ${process.startedAt}` : ""}${process.executable ? `, ${process.executable}` : ""}.`);
  const conversation = data["conversation"] as { requested: string; detail: string; observed?: string | null };
  console.log(`Conversation: ${conversation.requested}. ${conversation.detail}`);
  const launcher = data["launcher"] as { launcher: string | null; target: string | null; detail: string };
  console.log(`Launcher: ${launcher.launcher ?? "not recorded"}; target executable: ${launcher.target ?? "unknown"} (${launcher.detail}).`);
  const versions = data["versions"] as { runningBefore: { value: string | null; detail: string }; target: { value: string | null; detail: string };
    observedAfter?: { executable: string | null; detail: string } };
  console.log(`Running version: ${versions.runningBefore.value ?? "unknown"}. ${versions.runningBefore.detail}`);
  console.log(`Target version: ${versions.target.value ?? "unknown"}. ${versions.target.detail}`);
  if (versions.observedAfter) console.log(`After: ${versions.observedAfter.executable ?? "executable unknown"}. ${versions.observedAfter.detail}`);
  const launch = data["launch"] as { cwd: string; configDir: { value: string | null; detail: string }; auth: { reference: string | null; detail: string };
    model: string | null; modelNote?: string; effort: string | null; permissionMode: string | null; options: string[]; notCarried: string[]; wrapper: string[] | null };
  // A daemon that names the model's evidence says it on its own line; an older one reports only the running model.
  console.log(`Kept: cwd ${launch.cwd};${launch.modelNote ? "" : ` model ${launch.model ?? "(no flag)"};`} effort ${launch.effort ?? "(no flag)"}; permissions ${launch.permissionMode ?? "(no flag)"}.`);
  if (launch.modelNote) console.log(`Model: ${launch.modelNote}`);
  console.log(`Config: ${launch.configDir.value ?? "default"} (${launch.configDir.detail}) Auth: ${launch.auth.reference ?? "none of its own"} (${launch.auth.detail})`);
  if (launch.wrapper) console.log(`Launch wrapper: ${launch.wrapper.join(" ")}.`);
  console.log(`Options sent: ${launch.options.join(" ") || "(none)"}.`);
  if (launch.notCarried.length) console.log(`Not carried: ${launch.notCarried.join(", ")}.`);
  for (const setting of data["settings"] as Array<{ name: string; result: string; detail: string }>) console.log(`Setting ${setting.name}: ${setting.result}. ${setting.detail}`);
  // The model's own line already says a saved model isn't applied.
  for (const note of (data["savedNotApplied"] as string[] | undefined) ?? []) if (note !== launch.modelNote) console.log(`Saved choice: ${note}`);
  const change = data["change"] as { applies: boolean; reasons: string[]; unknown: string[] };
  console.log(change.applies ? "Something to change:" : "Nothing to change.");
  for (const reason of change.reasons) console.log(`  - ${reason}`);
  for (const unknown of change.unknown) console.log(`  - unknown: ${unknown}`);
  const activity = data["activity"] as { state: string; detail: string };
  console.log(`Activity: ${activity.state}. ${activity.detail}`);
  const children = data["childProcesses"] as Array<{ pid: number; name: string }>;
  if (children.length > 0) console.log(`Child processes (stopped with Claude): ${children.map((child) => `${child.name} ${child.pid}`).join(", ")}.`);
  const stale = data["staleRestart"] as { startedAt: string; detail: string } | undefined;
  if (stale) console.log(`Stale restart from ${stale.startedAt}: ${stale.detail}`);
  const last = data["lastRestart"] as { outcome: string; finishedAt: string; fleetRun?: string } | undefined;
  if (last) console.log(`Last restart: ${last.outcome} at ${last.finishedAt}${last.fleetRun ? `, in fleet run ${last.fleetRun}` : ""}.`);
  const held = data["paneHeld"] as { detail: string } | undefined;
  if (held) console.log(`Pane held (remain-on-exit on): ${held.detail}`);
  const stop = data["stop"] as { path: string; detail: string } | undefined;
  if (stop) console.log(`Stop: ${stop.path === "forced" ? "forced" : "graceful"}. ${stop.detail}`);
  const seen = data["observedAfterStop"] as { detail: string } | undefined;
  if (seen) console.log(`Observed after the stop: ${seen.detail}.`);
  if (data["remainingStep"]) console.log(`Remaining step: ${String(data["remainingStep"])}`);
  if (data["recoveryCommand"]) console.log(`Recovery command: ${String(data["recoveryCommand"])}`);
  for (const item of (data["couldNotSee"] as string[] | undefined) ?? []) console.log(`Could not see: ${item}`);
  if (data["outcome"] === "restarted") for (const item of (data["notVerified"] as string[] | undefined) ?? []) console.log(`Not verified: ${item}`);
}

function printClaudeRestartVerify(data: Record<string, unknown>): void {
  console.log(String(data["message"]));
  const cutover = data["cutover"] as { state: string; detail: string };
  console.log(`Cutover: ${cutover.state}. ${cutover.detail}`);
  const conversation = data["conversation"] as { state: string; detail: string };
  console.log(`Conversation: ${conversation.state}. ${conversation.detail}`);
  for (const setting of data["settings"] as Array<{ name: string; result: string; live: string; detail: string }>) {
    console.log(`Setting ${setting.name}: ${setting.result}, ${setting.live}. ${setting.detail}`);
  }
  const versions = data["versions"] as { target: string | null; observedAfter: { executable: string | null; sameAsTarget: boolean | null } };
  console.log(`Target version: ${versions.target ?? "unknown"}; the replacement runs ${versions.observedAfter.executable ?? "an executable that couldn't be read"}${versions.observedAfter.sameAsTarget === true ? " (the target)" : versions.observedAfter.sameAsTarget === false ? " (not the target)" : ""}.`);
}

/** The seat's current sign-in or billing failure in words, with Claude's own value when it's a plain identifier and when it
 *  was seen; null for anything else. */
function providerFailureWords(activity: SeatStatusResponse["agentActivity"]): string | null {
  const what = activity?.reason === "provider_auth_error" ? "sign-in failed" : activity?.reason === "provider_billing_error" ? "billing failed" : null;
  if (!what) return null;
  const raw = activity!.rawSubtype && /^[a-z0-9_]{1,64}$/.test(activity!.rawSubtype) ? `, ${activity!.rawSubtype}` : "";
  const at = activity!.eventAt ?? activity!.sampledAt;
  return `${what} (${activity!.reason}${raw})${at ? `; seen ${at}` : ""}`;
}
