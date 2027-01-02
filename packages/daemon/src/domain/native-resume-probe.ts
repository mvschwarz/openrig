import { claudeMcpPromptServer, currentClaudeMcpMenu } from "./claude-mcp-menu.js";
import { CODEX_BOX_RULE, codexBoxTop, codexRuledBoxPrompt } from "./codex-pane-patterns.js";
import { shellQuote } from "../adapters/shell-quote.js";
import { claudePostureFlag, codexPostureArg } from "../adapters/yolo-mode.js";
import { operationalLaunchArg } from "../adapters/kernel-authority.js";
import { claudeMcpArgs, type ClaudeMcp } from "./claude-mcp.js";
import { codexMemberEnvelope, codexMemberLaunch, type CodexMemberPermissions } from "./codex-member-permissions.js";
import { codexResumeEnvelopeArgs } from "./codex-rebuild-permissions.js";
import { codexReviewerArg } from "./codex-approvals.js";
import { CODEX_NETWORK_DEFAULT_OVERRIDE, codexNetworkDefaultApplies } from "./codex-network-default.js";
import { codexResumeKeepsSavedRoots } from "./codex-version.js";
import {
  observeCodexSandbox,
  type AppliedLaunchObservation,
  type CodexObservedApprovalPolicy,
} from "./permission-drift.js";

// L3 adds `attention_required` for the Claude resume-selection prompt proxy.
// Distinct from `inconclusive` (we don't know yet) and `failed` (terminal
// failure): the runtime is alive and recoverable but needs operator action.
export type NativeResumeProbeStatus = "resumed" | "failed" | "inconclusive" | "attention_required";

export interface NativeResumeProbeInput {
  runtime: string | null;
  paneCommand: string | null;
  paneContent: string | null;
  /** Only the managed adapter supplies this after exact, stable native-process proof. */
  claudeAutoIdentityVerified?: boolean;
  /** Only an exact --resume process-lineage proof may use the visible composer as readiness. */
  claudeResumeIdentityVerified?: boolean;
  /** Only a verified foreground Codex process may corroborate a non-gpt status footer. */
  codexProcessVerified?: boolean;
}

export interface NativeResumeProbeResult {
  status: NativeResumeProbeStatus;
  code: string;
  detail: string;
  loginRefusal?: { message: ClaudeLoginRefusal; row: "response" | "result" };
  /** Claude is the pane's foreground process, with nothing else seen. That shows a process is running, not that its
   *  conversation resumed: a resume of a missing conversation is in the foreground until it reports "No conversation
   *  found" and exits. A resume check keeps polling on it, and accepts it only when its wait ends. */
  foregroundOnly?: true;
}

/** The note a resume's result carries when its wait ended on a `foregroundOnly` verdict. */
export const CLAUDE_PROCESS_ONLY_RESUME = "Claude was running when the resume's wait ended, but nothing on its screen was recognized "
  + "yet (no prompt, reply or dialog), so this resume rests on the process alone.";

/** A resume whose conversation came back to Claude's login refusal as its latest reply (`login_required`): Claude is
 *  running and waits for its person to sign in, which won't happen by itself, so the launch is kept for them. A seat that
 *  got a working credential since, with no newer turn, shows the same refusal, and nothing on screen tells them apart (the
 *  "Not logged in" footer doesn't: a gateway seat always shows it), so the step is worded for either. It names the refusal
 *  Claude drew and never the screen's other text (the refused turn may be the seat's own startup text). */
export function claudeResumeSignInMessage(probe: Pick<NativeResumeProbeResult, "loginRefusal">): string {
  const refusal = probe.loginRefusal ? `Claude's login refusal ("${probe.loginRefusal.message}")` : "Claude's login refusal";
  return `The resumed Claude conversation's latest reply is ${refusal}. If this seat isn't signed in, open its terminal and run `
    + "/login there. The conversation was kept, and nothing was typed into it.";
}

/** The evidence a sign-in wait reports: the refusal row Claude drew, never the rest of the screen. */
export function claudeResumeSignInEvidence(probe: Pick<NativeResumeProbeResult, "loginRefusal">): string | undefined {
  return probe.loginRefusal ? `${probe.loginRefusal.row === "result" ? "  ⎿  " : "● "}${probe.loginRefusal.message}` : undefined;
}

// Claude's auto-mode footer row, which Claude draws under its composer.
const CLAUDE_AUTO_MODE_FOOTER = /^[ \t]*⏵⏵ auto mode on \(shift\+tab to cycle\)(?:[ \t]+·[^\r\n]*)?[ \t]*$/m;
// Claude's bypass-permissions footer row. Like the auto-mode footer it makes a headerless composer Claude's drawn screen.
const CLAUDE_BYPASS_FOOTER = /^[ \t]*⏵⏵ bypass permissions on \(shift\+tab to cycle\)(?:[ \t]+·[^\r\n]*)?[ \t]*$/m;

export interface ProbeShellReadyInput {
  paneCommand: string | null;
  paneContent: string | null;
}

/** Comparison outcome between the current occupant generation's recorded launch observation and current resume flags:
 *  - `recorded_match`: recorded sandbox and non-null approval match current flags, with no unrecorded `workspace-write` envelope options.
 *  - `recorded_difference`: recorded sandbox or approval differs from current resume flags.
 *  - `recorded_uncertain`: recorded launch matches as far as observed, or saved posture is empty, while unrecorded approval or unrecorded `workspace-write` envelope options (`writable_roots`, `network_access`, `exclude_*`) prevent proving a full match.
 *  - `no_recorded_launch`: no observed Codex sandbox launch record exists for the current occupant generation. */
export type CodexResumeLabelStatus =
  | "recorded_match"
  | "recorded_difference"
  | "recorded_uncertain"
  | "no_recorded_launch";

export interface CodexResumeDisplayInput {
  codexConfigProfile?: string | null;
  codexDaemonOptOut?: boolean;
  codexPermissions?: CodexMemberPermissions;
  resolvedPosture?: "floor" | "full_bypass" | "auto";
  /** True when the effective persisted restore posture is the empty string (""), so managed resume falls back to
   *  daemon OPENRIG_YOLO at restore time while the displayed command uses the normalized floor fallback. */
  emptySavedPosture?: boolean;
  nonInterruptive?: boolean;
  kernelAuthority?: boolean;
  teamPermissionDefault?: boolean;
  recordedLaunch?: AppliedLaunchObservation | null;
  launchWrapper?: readonly string[] | null;
}

export interface CodexResumeDisplay {
  command: string;
  status: CodexResumeLabelStatus;
  label: string | null;
}

const SHELL_COMMANDS = new Set(["bash", "fish", "nu", "sh", "tmux", "zsh"]);
// Provider model identifiers are not limited to the default gpt-* family.
// Keep the fallback structural so ordinary status prose cannot prove readiness.
const CODEX_MODEL_FIELD = /^[A-Za-z][A-Za-z0-9._:/@-]*[._:/@-]\d[A-Za-z0-9._:/@-]*(?: [A-Za-z][\w-]*)?(?:\s+⚠ \d+ warnings?)?$/i;
// Codex renders the model field as "{model_display_name} {effort_label}{ service_tier_name}" (codex-rs/tui
// chatwidget/status_surfaces.rs): an optional capitalized display word after the id, one of its effort labels
// (status_controls.rs; ReasoningEffort::as_str), then an optional tier, as in "GPT-6.1 Sol medium fast". Only that
// shape takes more than one word, so short prose after a model id ("GPT-6.1 is not ready") is not a footer.
const CODEX_EFFORT = "(?:default|none|minimal|low|medium|high|xhigh|max|ultra|persistent)";
const CODEX_DAYBREAK_FIELD = new RegExp(`^Daybreak Blue ${CODEX_EFFORT}$`);
const CODEX_RENDERED_SUFFIX = `(?: [A-Z][A-Za-z0-9]*)? ${CODEX_EFFORT}(?: [A-Za-z][\\w-]*)?`;
const CODEX_RENDERED_GPT_FIELD = new RegExp(`^[Gg][Pp][Tt]-\\d[\\w.-]*${CODEX_RENDERED_SUFFIX}$`);
const CODEX_RENDERED_MODEL_FIELD = new RegExp(`^[A-Za-z][A-Za-z0-9._:/@-]*[._:/@-]\\d[A-Za-z0-9._:/@-]*${CODEX_RENDERED_SUFFIX}(?:\\s+⚠ \\d+ warnings?)?$`);

const CODEX_PERMISSION_PROFILE_VALUE = "permissions:";

// A filesystem choice records its permission profile as the sandbox value; show the flag that selects it.
function codexSandboxFlag(sandbox: string): string {
  return sandbox.startsWith(CODEX_PERMISSION_PROFILE_VALUE)
    ? `-c default_permissions=${JSON.stringify(sandbox.slice(CODEX_PERMISSION_PROFILE_VALUE.length))}`
    : `-s ${sandbox}`;
}

function formatCurrentCodexFlags(
  sandbox: string,
  approval: CodexObservedApprovalPolicy | null | undefined,
): string {
  return approval ? `${codexSandboxFlag(sandbox)} -a ${approval}` : codexSandboxFlag(sandbox);
}

function formatRecordedCodexFlags(
  sandbox: string,
  approval: CodexObservedApprovalPolicy | null | undefined,
): string {
  // Historical launch observations (and floor launches without an explicit -a flag) store approval_policy as NULL;
  // never infer an approval value from current settings or claim NULL proves no -a flag was emitted.
  return approval ? `${codexSandboxFlag(sandbox)} -a ${approval}` : `${codexSandboxFlag(sandbox)} (approval unrecorded)`;
}

const CODEX_LAUNCH_WRAPPER_OMISSION_LABEL = "omits launch_wrapper (managed resume uses the wrapper)";

function composeCodexResumeLabel(baseLabel: string | null, hasLaunchWrapper: boolean): string | null {
  if (!hasLaunchWrapper) return baseLabel;
  return baseLabel ? `${baseLabel}; ${CODEX_LAUNCH_WRAPPER_OMISSION_LABEL}` : CODEX_LAUNCH_WRAPPER_OMISSION_LABEL;
}

export function buildCodexResumeDisplay(
  resumeToken: string,
  input: CodexResumeDisplayInput = {},
  opts?: { useLast?: boolean },
): CodexResumeDisplay {
  const profile = input.codexConfigProfile ?? null;
  const profileArg = profile ? ` -p ${shellQuote(profile)}` : "";
  const effectivePosture = input.resolvedPosture ?? "floor";
  const permissions = input.codexPermissions;
  const choice = permissions ? codexMemberLaunch(permissions) : undefined;
  // Derive displayed flags from the same three inputs adapters/codex-resume.ts uses (the member's permission choice,
  // envelope or filesystem; resolved posture with an empty env so ambient OPENRIG_YOLO never leaks; and operationalLaunchArg).
  // A workspace-write envelope prints the resume form of the Codex version the seat's last managed launch recorded, as the
  // managed resume picks its form from its own version (#5016). On Codex 0.178.0 and later an envelope with no writable
  // roots of its own leaves writable_roots out, as the managed resume does, so running the printed command keeps the
  // conversation's saved folders instead of replacing them; an older Codex gets writable_roots=[], so it doesn't take that
  // key from its configuration. With no recorded version the 0.178.0-and-later form is printed, and the recovery notes say
  // so (codexResumeDisplayNotes).
  const recordedVersion = input.recordedLaunch?.codexVersion;
  const keepsSavedRoots = recordedVersion === undefined || codexResumeKeepsSavedRoots(recordedVersion);
  const envelopeArgs = permissions && !("filesystem" in permissions) && permissions.sandbox === "workspace-write" && keepsSavedRoots
    ? codexResumeEnvelopeArgs(codexMemberEnvelope(permissions)) : choice?.args;
  const posture = choice ? profileArg + envelopeArgs : codexPostureArg(profileArg, {}, effectivePosture);
  // The plain floor's network choice is made at launch from Codex's own configuration (codexNetworkDefaultArg), so the
  // printed command repeats the choice the seat's last managed launch recorded, including a decision against it. With
  // none recorded it adds nothing, and the recovery notes say so.
  const networkArg = !choice && input.recordedLaunch?.networkOverride === true && codexNetworkDefaultApplies(observeCodexSandbox(posture))
    ? ` -c ${shellQuote(CODEX_NETWORK_DEFAULT_OVERRIDE)}` : "";
  // The managed resume names the person as the approvals reviewer on the floor and on-request, so the printed command does
  // too. It goes by the seat's settings alone: it can't read the seat's Codex config, where a reviewer the config names
  // makes the managed resume leave the flag out.
  const reviewerArg = codexReviewerArg(permissions ? permissions.approval
    : codexNetworkDefaultApplies(observeCodexSandbox(posture)) ? "floor" : undefined, []);
  const postureArg = posture + operationalLaunchArg(
    "codex",
    choice
      ? { nonInterruptive: input.nonInterruptive }
      : {
          kernelAuthority: input.kernelAuthority,
          teamPermissionDefault: input.teamPermissionDefault,
          nonInterruptive: input.nonInterruptive,
          launchPosture: effectivePosture,
        },
  ) + reviewerArg + networkArg;
  const daemonOptOut = (input.codexDaemonOptOut ?? input.recordedLaunch?.daemonOptOut) === true;
  const command = buildCodexResumeCore(
    resumeToken,
    profile,
    opts?.useLast,
    undefined,
    effectivePosture,
    undefined,
    postureArg,
    daemonOptOut,
  );
  const hasLaunchWrapper = Boolean(input.launchWrapper && input.launchWrapper.length > 0);

  let currentSandbox: string | null = null;
  let currentApproval: CodexObservedApprovalPolicy | null | undefined = null;
  let currentFlags: string;
  if (choice && permissions) {
    currentSandbox = choice.observation.value;
    // A filesystem on-request launch records no approval, so it can't prove a match; the flags still show it.
    currentApproval = choice.observation.approvalPolicy ?? null;
    currentFlags = formatCurrentCodexFlags(currentSandbox!, permissions.approval);
  } else {
    const obs = observeCodexSandbox(posture);
    if (obs.state === "observed" && obs.value) {
      currentSandbox = obs.value;
      currentApproval = obs.approvalPolicy ?? null;
      currentFlags = formatCurrentCodexFlags(currentSandbox, currentApproval);
    } else {
      currentFlags = posture.trim();
    }
  }

  const recorded = input.recordedLaunch ?? null;
  const hasObservedRecord = recorded !== null
    && recorded.runtime === "codex"
    && recorded.axis === "sandbox"
    && recorded.state === "observed"
    && recorded.value !== null;

  if (!choice && input.emptySavedPosture) {
    const fallbackClause = `saved posture empty, showing fallback ${currentFlags} (managed resume posture unknown)`;
    if (!hasObservedRecord) {
      return {
        command,
        status: "no_recorded_launch",
        label: composeCodexResumeLabel(fallbackClause, hasLaunchWrapper),
      };
    }
    const recordedFlags = formatRecordedCodexFlags(recorded.value!, recorded.approvalPolicy ?? null);
    return {
      command,
      status: "recorded_uncertain",
      label: composeCodexResumeLabel(`launched with ${recordedFlags}; ${fallbackClause}`, hasLaunchWrapper),
    };
  }

  if (!hasObservedRecord) {
    return {
      command,
      status: "no_recorded_launch",
      label: composeCodexResumeLabel("flags from current settings", hasLaunchWrapper),
    };
  }

  const recordedApproval = recorded.approvalPolicy ?? null;
  const recordedFlags = formatRecordedCodexFlags(recorded.value!, recordedApproval);
  // A filesystem launch records only the profile name, never its entries, so the same name can't prove the same policy.
  if (permissions && "filesystem" in permissions && recorded.value === currentSandbox && recordedApproval === currentApproval) {
    return {
      command,
      status: "recorded_uncertain",
      label: composeCodexResumeLabel(
        `launched with ${recordedFlags}; the launch record doesn't keep the filesystem entries; a resume now uses ${currentFlags}`,
        hasLaunchWrapper,
      ),
    };
  }

  // A NULL approval_policy cannot distinguish a plain floor launch without -a from a pre-upgrade envelope whose
  // on-request/untrusted approval was not recorded, so only a non-null recorded approval can prove recorded_match.
  if (
    currentSandbox !== null
    && recorded.value === currentSandbox
    && recordedApproval !== null
    && recordedApproval === currentApproval
  ) {
    // observeCodexEnvelope records only sandbox type and approval_policy, not sandbox_workspace_write.* options
    // (writable_roots, network_access, exclude_tmpdir_env_var, exclude_slash_tmp), so workspace-write envelopes retain
    // conservative uncertainty rather than claiming unrecorded workspace flags matched.
    if (permissions?.sandbox === "workspace-write") {
      return {
        command,
        status: "recorded_uncertain",
        label: composeCodexResumeLabel(
          "workspace-write options from current settings (not recorded at launch)",
          hasLaunchWrapper,
        ),
      };
    }
    return {
      command,
      status: "recorded_match",
      label: composeCodexResumeLabel(null, hasLaunchWrapper),
    };
  }

  const isSameSandboxUnrecordedApproval = currentSandbox !== null
    && recorded.value === currentSandbox
    && recorded.value !== "read-only"
    && recordedApproval === null
    && currentApproval === null;
  return {
    command,
    status: isSameSandboxUnrecordedApproval ? "recorded_uncertain" : "recorded_difference",
    label: composeCodexResumeLabel(`launched with ${recordedFlags}; a resume now uses ${currentFlags}`, hasLaunchWrapper),
  };
}

export const CODEX_NETWORK_CHOICE_NOT_RECORDED = "Not recorded whether this seat's last managed launch added "
  + "-c sandbox_workspace_write.network_access=true, so this command leaves network access to Codex's configuration, which "
  + "may keep it off; without it, rig in the seat can't reach the OpenRig daemon. The managed launch adds it only when "
  + "Codex's configuration sets no network choice and no managed requirement could restrict it; then add it right after "
  + "-s workspace-write, as the managed launch does.";

export const CODEX_RESUME_VERSION_NOT_RECORDED = "Not recorded which Codex version this seat last launched with, so this "
  + "command has the form Codex 0.178.0 and later take: it leaves writable_roots out, so Codex restores the folders the "
  + "conversation saved. With an older Codex, add -c 'sandbox_workspace_write.writable_roots=[]', as the managed resume "
  + "does there; without it, that Codex takes writable_roots from its configuration.";

/** What the printed Codex resume command can't repeat because the seat's last managed launch didn't record it (#5016),
 *  for the notes beside the command: the plain floor's network choice, and the Codex version that decides the
 *  writable_roots form of a workspace-write envelope with no writable roots of its own. A recorded fact gives no note. */
export function codexResumeDisplayNotes(input: CodexResumeDisplayInput = {}): string[] {
  const permissions = input.codexPermissions;
  if (!permissions) {
    const profileArg = input.codexConfigProfile ? ` -p ${shellQuote(input.codexConfigProfile)}` : "";
    const plainFloor = codexNetworkDefaultApplies(observeCodexSandbox(codexPostureArg(profileArg, {}, input.resolvedPosture ?? "floor")));
    return plainFloor && input.recordedLaunch?.networkOverride === undefined ? [CODEX_NETWORK_CHOICE_NOT_RECORDED] : [];
  }
  const rootsFormDiffers = !("filesystem" in permissions) && permissions.sandbox === "workspace-write"
    && !permissions.writable_roots?.length;
  return rootsFormDiffers && input.recordedLaunch?.codexVersion === undefined ? [CODEX_RESUME_VERSION_NOT_RECORDED] : [];
}

export function buildNativeResumeDisplay(
  runtime: string | null,
  resumeToken: string | null,
  sessionName?: string | null,
  codexConfigProfile?: string | null,
  /** Codex: the seat's recorded daemon choice; only a positive true adds --no-daemon (absent and false print as before). */
  codexDaemonOptOut?: boolean,
  claudeMcp?: ClaudeMcp | null,
  codexDisplay?: CodexResumeDisplayInput,
  launchWrapper?: readonly string[] | null,
): { command: string; label: string | null; status?: CodexResumeLabelStatus } | null {
  if (!resumeToken) return null;
  if (runtime === "claude-code") {
    const nameSuffix = sessionName ? ` --name ${shellQuote(sessionName)}` : "";
    const mcpSuffix = claudeMcpArgs(claudeMcp).map(arg => ` ${shellQuote(arg)}`).join("");
    return {
      command: `claude ${claudePostureFlag(process.env)} --resume ${shellQuote(resumeToken)}${nameSuffix}${mcpSuffix}`,
      label: null,
    };
  }
  if (runtime === "codex") {
    return buildCodexResumeDisplay(resumeToken, {
      ...codexDisplay,
      codexConfigProfile: codexDisplay?.codexConfigProfile !== undefined ? codexDisplay.codexConfigProfile : codexConfigProfile,
      codexDaemonOptOut: codexDisplay?.codexDaemonOptOut !== undefined ? codexDisplay.codexDaemonOptOut : codexDaemonOptOut,
      launchWrapper: codexDisplay?.launchWrapper !== undefined ? codexDisplay.launchWrapper : launchWrapper,
    });
  }
  return null;
}

export function buildNativeResumeCommand(
  runtime: string | null,
  resumeToken: string | null,
  sessionName?: string | null,
  codexConfigProfile?: string | null,
  /** Codex: the seat's recorded daemon choice; only a positive true adds --no-daemon (absent and false print as before). */
  codexDaemonOptOut?: boolean,
  claudeMcp?: ClaudeMcp | null,
  codexDisplay?: CodexResumeDisplayInput,
  launchWrapper?: readonly string[] | null,
): string | null {
  return buildNativeResumeDisplay(
    runtime,
    resumeToken,
    sessionName,
    codexConfigProfile,
    codexDaemonOptOut,
    claudeMcp,
    codexDisplay,
    launchWrapper,
  )?.command ?? null;
}

/** Managed Codex seats run tool commands in a non-login shell, so they keep the seat's own environment, including the
 *  OpenRig command folder at the front of PATH. Codex otherwise gives each command the user's login-shell environment
 *  and puts back only its own directories, so a login file that sets PATH outright drops that folder. */
export const CODEX_NON_LOGIN_SHELL_OVERRIDE = "allow_login_shell=false";
export const codexNonLoginShellArg = ` -c ${shellQuote(CODEX_NON_LOGIN_SHELL_OVERRIDE)}`;

export function buildCodexResumeCore(
  resumeToken: string,
  codexConfigProfile?: string | null,
  useLast?: boolean,
  extraArgs?: string,
  // OPR.0.4.8.3 Seam B: optional resolved posture — LAUNCH callers thread the seat's
  // persisted/bound posture; the shared non-launch consumers (node inventory,
  // resume-metadata) omit it and keep byte-identical behavior.
  resolvedPosture?: "floor" | "full_bypass" | "auto",
  // 0.5.2-07: the seat's SPEC-pinned model. LAUNCH callers (legacy restore) thread it so the
  // resumed seat boots on the spec model, not the runtime default; the non-launch consumers
  // (node inventory, resume-metadata) omit it and stay byte-identical.
  model?: string | null,
  /** Launch callers may pass the exact already-resolved segment they insert, avoiding a second policy decision. */
  precomputedPostureArg?: string,
  /** #69: launch callers pass true when the installed Codex supports `--no-daemon`. Absent → byte-identical. */
  daemonOptOut?: boolean,
  /** #75: optional reasoning effort for the seat. Emitted as -c 'model_reasoning_effort="<level>"'. */
  effort?: string | null,
): string {
  // OPR.0.4.8.2: the RESUME path uses the SAME posture decision (codexPostureArg) as fresh/fork.
  // YOLO forces -s danger-full-access (overriding even a named profile); otherwise a named profile
  // governs itself and the no-profile case is OpenRig's explicit -s workspace-write floor flag.
  const profileArg = codexConfigProfile ? ` -p ${shellQuote(codexConfigProfile)}` : "";
  const profileOrPosture = precomputedPostureArg ?? codexPostureArg(profileArg, process.env, resolvedPosture);
  // 0.5.2-07: -m is a top-level codex flag (matches the fresh-launch adapter), emitted before the
  // resume subcommand.
  const modelArg = model ? ` -m ${shellQuote(model)}` : "";
  const effortArg = effort ? ` -c ${shellQuote(`model_reasoning_effort="${effort}"`)}` : "";
  // Keep the identity before paths: process listings join argv without shell quoting.
  const suffix = extraArgs ? ` ${extraArgs}` : "";
  const tokenArg = useLast ? "--last" : shellQuote(resumeToken);
  const daemonArg = daemonOptOut ? " --no-daemon" : "";
  return `codex${daemonArg}${profileOrPosture}${modelArg}${effortArg} resume ${tokenArg}${suffix}`;
}

/** Whose "No conversation found" a resume's pane shows. A launch sent as a staged script (TmuxAdapter.sendShellCommand)
 *  is run by one typed line naming its script (TmuxAdapter.stagedLaunchTypedLine), and that script is unique to the launch:
 *  - while the pane's shell hasn't read the launch, Claude hasn't run, so no report is this launch's: "earlier";
 *  - once it has, only a report below the last place that whole typed line shows is this launch's: "this". One above it
 *    is an earlier launch's: "earlier", with `since`, the pane text below that line, which is what this launch has drawn.
 *    The script's name alone (in a later message, say) is output, not the typed line, and places nothing;
 *  - a typed line that doesn't show (scrolled out of the capture) can't place the report: "unknown".
 *  A launch typed inline (no typed line recorded) keeps any report as this launch's. A long typed line wraps in a narrow
 *  pane and the capture splits it into rows, which a joined capture (-J) doesn't rejoin when the shell's line editor did
 *  the wrapping, and a row that ends at a space loses it. So the line is matched with row breaks ignored and its spaces
 *  optional; every other character must match in order. */
export function noConversationFoundOwner(paneContent: string, launch: { typedLine?: string; unread: boolean }):
  { owner: "this" } | { owner: "earlier"; since?: string } | { owner: "unknown" } {
  if (launch.unread) return { owner: "earlier" };
  if (!launch.typedLine?.trim()) return { owner: "this" };
  const since = outputAfterStagedLaunch(paneContent, launch.typedLine);
  if (since === null) return { owner: "unknown" };
  return since.includes("No conversation found") ? { owner: "this" } : { owner: "earlier", since };
}

/** Return only output below a unique staged launch line, including in a narrow terminal that wrapped it. */
export function outputAfterStagedLaunch(paneContent: string, typedLine: string): string | null {
  const rows = paneContent.split("\n");
  const rowEnds: number[] = [];
  let joined = "";
  for (const row of rows) rowEnds.push((joined += row).length);
  const line = new RegExp(typedLine.trim().split(/\s+/).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s*"), "g");
  let lineEnd = -1;
  for (const match of joined.matchAll(line)) lineEnd = match.index + match[0].length;
  if (lineEnd < 0) return null;
  return rows.slice(rowEnds.findIndex((end) => end >= lineEnd) + 1).join("\n");
}

/** A fork verdict only uses output attributed to the exact launch and session. */
export function claudeForkRejection(paneContent: string, typedLine: string | undefined,
  unread: boolean, nativeId: string): boolean {
  if (unread || !typedLine?.trim()) return false;
  const output = outputAfterStagedLaunch(paneContent, typedLine);
  if (!output || hasClaudeDrawnInput(output)) return false;
  return output.split("\n").some(row => {
    const report = /^(?:Error: )?No conversation found with session ID: (\S+)$/.exec(row.trim());
    return report?.[1] === nativeId;
  });
}

export function assessNativeResumeProbe(
  input: NativeResumeProbeInput
): NativeResumeProbeResult {
  const runtime = input.runtime ?? "";
  const paneCommand = input.paneCommand ?? "";
  const paneContent = input.paneContent ?? "";

  if (runtime === "claude-code") {
    if (looksLikeClaudeBypassConsentPrompt(paneContent)) {
      return {
        status: "attention_required",
        code: "bypass_consent_gate",
        detail: "Claude is waiting for you to review its bypass-permissions warning and choose whether to accept. Startup context has not been sent.",
      };
    }
    if (paneContent.includes("No conversation found")) {
      return {
        status: "failed",
        code: "no_conversation_found",
        detail: "Claude reported that the requested session no longer exists.",
      };
    }
    if (looksLikeClaudeResumeSelectionPrompt(paneContent)) {
      return {
        status: "attention_required",
        code: "claude_resume_selection_prompt",
        detail: "Claude is at a resume-selection prompt; an operator must choose the conversation to continue.",
      };
    }
    // #2820 item 2: the gated-grants backstop is never answered by OpenRig (not even with
    // recovery.auto_drive_provider_prompts): its default choice declines the folder's pre-approved tool permissions or
    // exits, and approving them is the person's call. Checked before the plain trust prompt, whose texts it shares.
    const gatedGrants = claudeGatedGrantsPrompt(paneContent);
    if (gatedGrants === "live") {
      return {
        status: "attention_required",
        code: "claude_gated_grants_gate",
        detail: `Claude is at its workspace trust check that warns "This folder pre-approves N tool permissions" (from the folder's .claude/settings.json)${focusedChoice(paneContent)}. Review and choose in the seat's pane. OpenRig does not approve or bypass this review. No input was sent.`,
      };
    }
    if (gatedGrants === "partial") {
      return {
        status: "inconclusive",
        code: "awaiting_runtime",
        detail: "Claude is still drawing its workspace trust check for the folder's pre-approved tool permissions.",
      };
    }
    const additionalDirectory = claudeAdditionalDirectoryPrompt(paneContent);
    if (additionalDirectory === "live") {
      return {
        status: "attention_required",
        code: "claude_additional_directory_gate",
        detail: "Claude is asking whether to add a working directory. Review the directory and choose in the seat's terminal. OpenRig does not answer this prompt.",
      };
    }
    if (additionalDirectory === "partial") {
      return { status: "inconclusive", code: "awaiting_runtime", detail: "Claude is still drawing its additional-directory trust prompt." };
    }
    if (looksLikeClaudeTrustPrompt(paneContent)) {
      return {
        status: "inconclusive",
        code: "trust_gate",
        detail: "Claude is waiting for workspace trust approval before the session can become interactive.",
      };
    }
    // Whether a project's MCP server runs is the person's choice: OpenRig never answers this prompt. The prompt for one
    // server names it, so the reason does too.
    const mcpPrompt = currentClaudeMcpMenu(paneContent);
    if (mcpPrompt || looksLikeClaudeMcpApprovalPrompt(paneContent)) {
      const server = mcpPrompt ? claudeMcpPromptServer(mcpPrompt) : null;
      return {
        status: "inconclusive",
        code: "mcp_gate",
        detail: server
          ? `Claude is asking whether to use the project's MCP server "${server}"; answer in the seat's terminal. OpenRig doesn't answer it for you.`
          : "Claude is waiting for project MCP server approval before the session can become interactive.",
      };
    }
    const loginRefusal = currentClaudeLoginRefusal(paneContent);
    if (loginRefusal) {
      return {
        status: "failed",
        code: "login_required",
        detail: "Claude is running but cannot continue until the user logs in.",
        loginRefusal,
      };
    }
    if (looksLikeClaudeTui(paneContent)) {
      return {
        status: "resumed",
        code: "active_runtime",
        detail: "Claude is running with an active interactive TUI in the probe pane.",
      };
    }
    if (input.claudeResumeIdentityVerified && hasClaudeComposerPrompt(paneContent)) {
      return {
        status: "resumed",
        code: "verified_native_identity",
        detail: "Claude is at its interactive prompt and the exact managed resume process was verified.",
      };
    }
    const autoModeScreen = /(^|\n)\s*❯/.test(paneContent) && CLAUDE_AUTO_MODE_FOOTER.test(paneContent);
    const bypassScreen = /(^|\n)\s*❯/.test(paneContent) && CLAUDE_BYPASS_FOOTER.test(paneContent);
    if (paneCommand === "claude" && input.claudeResumeIdentityVerified !== false) {
      return {
        status: "resumed",
        code: "active_runtime",
        detail: "Claude is the active foreground process in the probe pane.",
        // An auto-mode or bypass composer whose header scrolled out is Claude's drawn screen, not the process alone.
        ...(autoModeScreen || bypassScreen ? {} : { foregroundOnly: true as const }),
      };
    }
    if (autoModeScreen) {
      return input.claudeAutoIdentityVerified
        ? { status: "resumed", code: "active_runtime", detail: "Claude auto-mode TUI and the exact managed native identity were verified." }
        : { status: "inconclusive", code: "claude_auto_identity_required", detail: "Auto-mode screen text requires proof of the launched Claude identity." };
    }
    if (SHELL_COMMANDS.has(paneCommand)) {
      return {
        status: "failed",
        code: "returned_to_shell",
        detail: "The probe pane returned to a shell instead of staying inside the runtime.",
      };
    }
    return {
      status: "inconclusive",
      code: "awaiting_runtime",
      detail: "Claude did not report an explicit failure, but it is not yet the active pane process.",
    };
  }

  if (runtime === "codex") {
    if (looksLikeCodexLoginPrompt(paneContent)) {
      // A wrapper must be verified and resampled before old chrome can prove readiness or drive a menu.
      if (paneCommand !== "codex" && input.codexProcessVerified !== true) {
        const shell = SHELL_COMMANDS.has(paneCommand);
        return {
          status: shell ? "failed" : "inconclusive",
          code: shell ? "returned_to_shell" : "awaiting_runtime",
          detail: shell
            ? "The probe pane returned to a shell instead of staying inside the runtime."
            : "Codex did not report an explicit failure, but an interactive conversation has not been observed.",
        };
      }
      return {
        status: "attention_required",
        code: "login_required",
        detail: "Codex needs you to sign in or configure provider credentials. Open this seat's terminal and complete Codex's sign-in prompt.",
      };
    }
    if (/requires a newer version of Codex/i.test(paneContent.replace(/\s+/g, " "))) {
      return {
        status: "attention_required", code: "codex_client_incompatible",
        detail: "The selected Codex client cannot use the configured model. Use a compatible client and retry; replacing history or changing credentials will not repair this prerequisite.",
      };
    }
    if (paneContent.includes("No saved session found")) {
      return {
        status: "failed",
        code: "no_saved_session",
        detail: "Codex reported that the requested saved session does not exist.",
      };
    }
    if (currentCodexAuthRefusal(paneContent, paneCommand)) {
      return {
        status: "attention_required",
        code: "codex_auth_refusal",
        detail: "Codex could not refresh the stored access token; an operator must sign in again before the session can resume.",
      };
    }
    if (looksLikeCodexModelSelectionPrompt(paneContent)) {
      return {
        status: "inconclusive",
        code: "model_selection_gate",
        detail: "Codex is waiting for model selection before the session can become interactive.",
      };
    }
    // Native review panels can overlay a normal Codex header. The header
    // alone does not prove the prompt can receive startup context.
    if (looksLikeCodexHookReviewPrompt(paneContent)) {
      return {
        status: "inconclusive",
        code: "hook_trust_gate",
        detail: "Codex is waiting for hook trust approval before the session can become interactive.",
      };
    }
    // Only the current-format panel can override TUI evidence. Legacy text
    // retains its existing position after the TUI check, including scrollback.
    const currentTrustPrompt = looksLikeCurrentCodexTrustPrompt(paneContent);
    const legacyTrustPrompt = looksLikeCodexTrustPrompt(paneContent);
    const dismissedLegacyTrustPrompt = paneContent.includes("OpenAI Codex (v")
      || legacyTrustPrompt && input.codexProcessVerified === true
        && hasCodexCustomModelFooterAfterComposer(paneContent.slice(lastLegacyTrustOptionRow(paneContent)));
    if (!currentTrustPrompt && (!legacyTrustPrompt || dismissedLegacyTrustPrompt)
      && looksLikeCodexTui(paneContent, input.codexProcessVerified === true)) {
      return {
        status: "resumed",
        code: "active_runtime",
        detail: "Codex is running with an active interactive TUI in the probe pane.",
      };
    }
    if (currentTrustPrompt || (legacyTrustPrompt && !dismissedLegacyTrustPrompt)) {
      return {
        status: "inconclusive",
        code: "trust_gate",
        detail: "Codex is waiting for workspace trust approval before the session can become interactive.",
      };
    }
    if (hasCodexUpdateHeader(paneContent) || paneContent.includes("Updating Codex")) {
      return {
        status: "inconclusive",
        code: "update_gate",
        detail: "Codex reached an update flow, so process-alive alone is not proof of a restored conversation.",
      };
    }
    if (SHELL_COMMANDS.has(paneCommand)) {
      return {
        status: "failed",
        code: "returned_to_shell",
        detail: "The probe pane returned to a shell instead of staying inside the runtime.",
      };
    }
    return {
      status: "inconclusive",
      code: "awaiting_runtime",
      detail: "Codex did not report an explicit failure, but an interactive conversation has not been observed.",
    };
  }

  return {
    status: "inconclusive",
    code: "unsupported_runtime",
    detail: "No native resume probe is defined for this runtime.",
  };
}

export function isProbeShellReady(input: ProbeShellReadyInput): boolean {
  const paneCommand = input.paneCommand ?? "";
  const paneContent = input.paneContent?.trim() ?? "";
  return SHELL_COMMANDS.has(paneCommand) && paneContent.length > 0;
}

function looksLikeClaudeTui(paneContent: string): boolean {
  const hasPrompt = hasClaudeComposerPrompt(paneContent);
  if (!hasPrompt) return false;

  return (
    paneContent.includes("Claude Code v")
    || paneContent.includes("accept edits on")
  );
}

function hasClaudeComposerPrompt(paneContent: string): boolean {
  return /(^|\n)\s*❯/.test(paneContent);
}

/** A fresh launch needs the last prompt inside Claude's complete input frame. Earlier
 * headers or frames can belong to the predecessor above the shell's launch command. */
export function hasClaudeDrawnInput(paneContent: string): boolean {
  const rows = paneContent.split(/\r?\n/);
  const prompt = rows.map(row => /^\s*❯/.test(row)).lastIndexOf(true);
  return prompt > 0 && hasClaudeInputFrame(rows.slice(prompt - 1));
}

function looksLikeClaudeBypassConsentPrompt(paneContent: string): boolean {
  // Plain capture of Claude's current consent menu. Labels in prose or a menu
  // followed by a new composer are not evidence of an active dialog.
  const lines = paneContent.trimEnd().split(/\r?\n/).filter(line => line.trim()).slice(-16);
  if (lines.at(-1)?.trim() !== "Enter to confirm · Esc to cancel") return false;
  const choices = lines.slice(-3, -1).map(line => line.trim());
  if (!(choices[0] === "❯ No, exit" && choices[1] === "Yes, I accept")
    && !(choices[0] === "No, exit" && choices[1] === "❯ Yes, I accept")) return false;
  return /\b(?:in|running in) Bypass Permissions mode\./.test(lines.slice(0, -3).join(" ").replace(/\s+/g, " "));
}

// Claude Code's "gated grants" backstop (2.1.319+, #2820 item 2). Its marks, which the plain workspace trust prompt
// lacks: the warning that the folder's .claude/settings.json pre-approves tool permissions, the note under the list
// ("These will apply without asking"), and the option that declines them. Its default choice declines them ("No,
// continue without these permissions") or exits ("No, exit"); in the "No, exit" variant only the warning and the note
// mark it, and a long permission list can scroll the warning out. The marks are read on the whitespace-joined screen
// too, so a row that a narrow pane wraps still counts.
const CLAUDE_GATED_GRANTS_MARK =
  /This folder pre-approves \d+ tool permissions?\b|These will apply without asking\b|No, continue without these permissions/;
// One row of the backstop's marks, or of a part of one that a narrow pane wrapped.
const CLAUDE_GATED_GRANTS_MARK_ROW =
  /This folder pre-approves\b|These will apply without\b|apply without asking\b|No, continue without\b|without these permissions\b/;
const CLAUDE_TRUST_FOOTER = "Enter to confirm · Esc to cancel";
const CLAUDE_TRUST_YES = "Yes, I trust this folder";
const CLAUDE_TRUST_EXIT = "No, exit";
const CLAUDE_DIRECTORY_HEADING = "Adding a new directory:";
const CLAUDE_DIRECTORY_YES = "Yes, add it";
const CLAUDE_DIRECTORY_NO = "No, start without it";
const CLAUDE_DIRECTORY_FOOTER = "enter to confirm · esc to exit";
// An option row of Claude's select: an optional cursor (❯ or ›), an optional "1." and a "Yes, …" or "No, …" label.
const CLAUDE_TRUST_OPTION_ROW = /^\s*([❯›]\s*)?(?:\d+\.\s+)?((?:Yes|No), .*?)\s*$/;

/** Claude 2.1.357's added-directory prompt is a separate review, never the auto-driven plain cwd trust prompt.
 *  Its options can remain visible after a long directory path scrolls the heading out of the capture. */
function claudeAdditionalDirectoryPrompt(paneContent: string): "live" | "partial" | null {
  const rows = claudeTrustRows(paneContent).filter(row => row.trim());
  const options = rows.map(row => CLAUDE_TRUST_OPTION_ROW.exec(row)?.[2]);
  const yes = options.includes(CLAUDE_DIRECTORY_YES), no = options.includes(CLAUDE_DIRECTORY_NO);
  if (!yes && !no && !rows.some(row => row.trim() === CLAUDE_DIRECTORY_HEADING)) return null;
  return yes && no && rows.at(-1)?.trim() === CLAUDE_DIRECTORY_FOOTER ? "live" : "partial";
}

/** The gated-grants backstop on Claude's current screen (claudeCurrentRows): "live" when it is complete ("Enter to
 *  confirm · Esc to cancel" is the last drawn row, with "Yes, I trust this folder" above it); "partial" while it is
 *  still being drawn; null when the current screen has none. A backstop left in the scrollback above a session that
 *  started is not current. The "Accessing workspace:" heading is not required: a long permission list can push it
 *  out of the capture. */
function claudeGatedGrantsPrompt(paneContent: string): "live" | "partial" | null {
  const rows = claudeCurrentRows(paneContent);
  if (!hasClaudeGatedGrantsMark(rows)) return null;
  const mark = rows.map(row => CLAUDE_GATED_GRANTS_MARK_ROW.test(row)).lastIndexOf(true);
  const drawn = rows.slice(Math.max(mark, 0)).filter(row => row.trim()).map(row => row.trim());
  if (drawn.at(-1) !== CLAUDE_TRUST_FOOTER) return "partial";
  return drawn.some(row => CLAUDE_TRUST_OPTION_ROW.exec(row)?.[2] === CLAUDE_TRUST_YES) ? "live" : "partial";
}

/** A mark of the gated-grants backstop in these rows: on their whitespace-joined text, so a row that a narrow pane
 *  wrapped still counts, or on a single row, so a warning still being drawn ("This folder pre-approves 2 tool" before
 *  the next row) counts too. */
function hasClaudeGatedGrantsMark(rows: string[]): boolean {
  return CLAUDE_GATED_GRANTS_MARK.test(rows.join(" ").replace(/\s+/g, " "))
    || rows.some(row => CLAUDE_GATED_GRANTS_MARK_ROW.test(row));
}

/** The rows Claude drew after its last own element (input frame, header or reply): the screen a prompt is on now.
 *  Text above a session that started (a scrollback, a reply quoting a prompt's words) never decides what is current,
 *  and neither does a draft in the input box: an input frame ends at its closing rule. */
function claudeCurrentRows(paneContent: string): string[] {
  return claudeCurrentScreen(paneContent).rows;
}

/** claudeCurrentRows, and whether they start right under a reply's ● row rather than under a header or an input frame. */
function claudeCurrentScreen(paneContent: string): { rows: string[]; afterReply: boolean } {
  const rows = claudeWithoutDrafts(paneContent.trimEnd().split(/\r?\n/));
  // A header-like row inside a trust dialog's content is the dialog's text, not Claude's header: it never ends the dialog.
  const scan = rows.map((row, at) => isClaudeVersionHeader(row) && insideClaudeTrustDialog(rows, at) ? "" : row);
  let current = rows;
  let afterReply = false;
  // Walking up, the first row whose suffix has Claude's own UI (claudeDrawnAfter(scan.slice(at))) is the row where that
  // UI starts: a header, a reply, or the opening rule of an input frame whose closing rule is below. Testing only that
  // row keeps the walk linear on a tall screen.
  let ruleBelow = false;
  for (let at = rows.length - 1; at >= 0; at--) {
    if (at + 2 < scan.length && CLAUDE_INPUT_RULE.test(scan[at + 2]!)) ruleBelow = true;
    const drawn = isClaudeVersionHeader(scan[at]!) || /^[●⏺]/.test(scan[at]!)
      || (ruleBelow && CLAUDE_INPUT_RULE.test(scan[at]!) && /^\s*❯/.test(scan[at + 1] ?? ""));
    if (!drawn) continue;
    const framed = CLAUDE_INPUT_RULE.test(rows[at]!) && /^\s*❯/.test(rows[at + 1] ?? "");
    const closing = framed ? rows.findIndex((row, index) => index > at + 1 && CLAUDE_INPUT_RULE.test(row)) : -1;
    current = rows.slice((closing >= 0 ? closing : at) + 1);
    afterReply = !framed && /^[●⏺]/.test(scan[at]!);
    break;
  }
  // An input frame still being drawn (its opening rule and the ❯ row, no closing rule yet) holds a draft, not a dialog.
  const opening = current.findIndex((row, index) => CLAUDE_INPUT_RULE.test(row) && /^\s*❯/.test(current[index + 1] ?? ""));
  return { rows: opening >= 0 ? current.slice(0, opening) : current, afterReply };
}

/** The current rows Claude's trust dialog can be on. Rows that start right under a reply begin with that reply's own
 *  continuation (blank rows and rows indented two columns or more), which is its text even when it quotes the dialog;
 *  the dialog starts under its own full-width rule, one column in. A dialog drawn straight under a reply, with no rule
 *  between and a reply's indentation, can't be told apart from a quote by this shape. */
function claudeTrustRows(paneContent: string): string[] {
  const { rows, afterReply } = claudeCurrentScreen(paneContent);
  if (!afterReply) return rows;
  const own = rows.findIndex(row => row.trim() !== "" && !/^ {2,}\S/.test(row));
  return own < 0 ? [] : rows.slice(own);
}

/** These rows with the text of every draft in Claude's input frames blanked (the ❯ kept), so a rule, a reply or a
 *  header pasted into a draft never reads as Claude's own UI. Claude draws the frame's rules from column 0 and a
 *  draft's continuation rows indented under the ❯, so a frame opens at a column-0 rule over the ❯ row and the first
 *  column-0 rule after it closes the frame; a frame with no closing rule yet holds a draft to the end. A frame quoted
 *  in a reply is indented like the reply: it blanks nothing. */
function claudeWithoutDrafts(rows: string[]): string[] {
  const shown = [...rows];
  for (let at = 0; at < rows.length; at++) {
    if (!CLAUDE_FRAME_RULE.test(rows[at]!) || !/^\s*❯/.test(rows[at + 1] ?? "")) continue;
    const closing = rows.findIndex((row, index) => index > at + 1 && CLAUDE_FRAME_RULE.test(row));
    const end = closing >= 0 ? closing : rows.length;
    shown[at + 1] = rows[at + 1]!.replace(/❯.*$/, "❯");
    for (let index = at + 2; index < end; index++) shown[index] = "";
    at = end - 1;
  }
  return shown;
}

/** ", with \"<label>\" highlighted" for the detail of the gated-grants gate, or nothing when no option is focused. */
function focusedChoice(paneContent: string): string {
  const label = claudeFocusedOption(paneContent);
  return label ? `, with "${label}" highlighted` : "";
}

/** The label of the focused option on Claude's current screen (the row with ❯ or ›), if one is drawn. */
function claudeFocusedOption(paneContent: string): string | null {
  const focused = claudeCurrentRows(paneContent).map(row => CLAUDE_TRUST_OPTION_ROW.exec(row)).filter(match => match?.[1]);
  return focused.at(-1)?.[2] ?? null;
}

/** The focus of Claude's plain workspace trust prompt (#2820 item 2), read from the rows after the current screen's last
 *  trust heading, so options an earlier prompt left above it never count. An allowlist:
 *  "yes" or "no" only when the prompt's options are exactly "No, exit" and "Yes, I trust this folder" (in either
 *  order, numbered or not) and one of them carries the cursor (❯ or ›): "yes" on "Yes, I trust this folder", "no" on
 *  "No, exit" (Claude Code 2.1.322 opens the plain prompt there). Anything else is "unknown": no current heading, another
 *  option set (the gated-grants backstop's "No, continue without these permissions" included), no cursor, or more than one. */
export function claudeTrustPromptFocus(paneContent: string): "yes" | "no" | "unknown" {
  const current = claudeTrustRows(paneContent);
  const heading = current.map(isClaudeTrustHeading).lastIndexOf(true);
  if (heading < 0) return "unknown";
  const rows = current.slice(heading + 1).filter(row => row.trim());
  const options = rows.map(row => CLAUDE_TRUST_OPTION_ROW.exec(row)).filter(match => match !== null);
  const labels = options.map(match => match[2]);
  if (labels.length !== 2 || !labels.includes(CLAUDE_TRUST_YES) || !labels.includes(CLAUDE_TRUST_EXIT)) return "unknown";
  const focused = options.filter(match => match[1]);
  if (focused.length !== 1) return "unknown";
  return focused[0]![2] === CLAUDE_TRUST_YES ? "yes" : "no";
}

function looksLikeClaudeTrustPrompt(paneContent: string): boolean {
  // #2820 item 2: read on Claude's current screen only, and a screen with the backstop's marks is never the plain
  // trust prompt, even still drawn: pressing Enter on it would decline the folder's grants or exit. The heading alone
  // counts: Claude draws it before the options. A reply quoting it isn't it.
  const current = claudeTrustRows(paneContent);
  return current.some(isClaudeTrustHeading) && !hasClaudeGatedGrantsMark(current);
}

const isClaudeTrustHeading = (row: string) => row.trim().startsWith("Accessing workspace:");

/** Whether Claude is still drawing its plain workspace trust prompt: the heading is on its current screen and fewer than
 *  its two options are drawn below it, so claudeTrustPromptFocus can't read the focus yet. */
export function claudeTrustPromptDrawing(paneContent: string): boolean {
  const current = claudeTrustRows(paneContent);
  const heading = current.map(isClaudeTrustHeading).lastIndexOf(true);
  return heading >= 0 && current.slice(heading + 1).filter(row => CLAUDE_TRUST_OPTION_ROW.test(row)).length < 2;
}

// Claude's resume-selection prompt appears when `claude --resume` finds multiple
// candidate conversations (or after a reboot when the conversation index is
// rebuilt). The prompt lists numbered options and asks the operator to pick.
//
// L3 invariant: do NOT auto-answer. Surface as `attention_required` and let an
// operator choose; later reconciliation upgrades to `operator_recovered` only
// when the operator reaches a usable state.
function looksLikeClaudeResumeSelectionPrompt(paneContent: string): boolean {
  if (currentClaudeResumePicker(paneContent)) return true;
  // Current Claude chooser (observed 2026-09-04) asks which fidelity to
  // resume with. Require the heading, both option rows after it, and a selection cursor;
  // prose containing the labels is intentionally insufficient. A chooser drawn
  // at the top of a tall pane sits above blank rows, so count from the last drawn row.
  // A chooser counts only while it is the last thing drawn: a composer, header or reply
  // after its options means it is history above a session that resumed.
  const drawn = paneContent.trimEnd().split("\n");
  const recentLines = drawn.slice(-30);
  const heading = recentLines.map((line) => line.trim() === "How would you like to resume?").lastIndexOf(true);
  if (heading >= 0) {
    const after = recentLines.slice(heading + 1);
    const options = after.map((line) => /^\s*(?:[❯›]\s+)?(?:Resume from summary|Resume full session as-is)\s*$/.test(line));
    const chosen = (test: (line: string) => boolean) => after.some((line, at) => options[at] && test(line));
    if (
      chosen((line) => /^\s*[❯›]\s+/.test(line))
      && chosen((line) => line.includes("Resume from summary"))
      && chosen((line) => line.includes("Resume full session as-is"))
      && !claudeDrawnAfter(after.slice(options.lastIndexOf(true) + 1))
    ) return true;
  }

  // Stable substring is the explicit "Choose ... conversation" verb plus the
  // numbered/arrow option marker that Claude prints after it. A long list can push the
  // heading above the window, so it's read from the whole capture; the last option must be
  // in the window, and nothing of Claude's own may be drawn after it.
  const verb = drawn.map((line) => /Choose (?:a|the) conversation|Select a conversation/.test(line)).lastIndexOf(true);
  if (verb < 0) return false;
  const recentStart = Math.max(verb + 1, drawn.length - 30);
  const lastOption = drawn.map((line, at) => at >= recentStart && /^\s*(?:[❯›»]\s*)?\d+\.\s+\S/.test(line)).lastIndexOf(true);
  if (lastOption < 0) return false;
  // A narrow pane wraps the last option's title onto the rows right under it, indented to the title's column; such a
  // row is the option's text even when it reads like Claude's header ("     ▐▛███▜▌   Claude Code v2.1.322 twice").
  const titleColumn = drawn[lastOption]!.search(/(?<=\d+\.\s+)\S/);
  let titleEnd = lastOption;
  while (drawn[titleEnd + 1]?.trim() && drawn[titleEnd + 1]!.search(/\S/) >= titleColumn) titleEnd++;
  // A draft's own numbered rows can read as the last options, so the input frame counts anywhere after the heading.
  return !claudeDrawnAfter(drawn.slice(titleEnd + 1)) && !hasClaudeInputFrame(drawn.slice(verb + 1));
}

/** Claude Code's "Resume session" picker (2.1.309), drawn when `claude --resume` has no exact session to open: a bare
 *  `--resume`, or a name that matches no session title or several. Its heading row (an optional detail follows, such as
 *  " (2 of 9)"), then its search box directly under it: `╭─…─╮`, a `│ ⌕` row, any rows a long query wraps to, `╰─…─╯`.
 *  The cards, the query and the hint row vary with the mode (a list, a search with no match, rename), so none of them
 *  is required. A paste or typed text goes into its search, and Enter resumes the focused card. The last picker drawn
 *  counts until Claude's framed input box or a reply (a column-0 ● or ⏺ row) follows its box, which makes it history.
 *  Claude's header text doesn't count here: a card's title can say "Claude Code v2.1.309" too, and a resumed session
 *  draws its input box. Returns the heading row, or null. */
export function currentClaudeResumePicker(paneContent: string): string | null {
  const rows = paneContent.trimEnd().split(/\r?\n/);
  for (let at = rows.length - 1; at >= 0; at--) {
    if (!/^\s*Resume session\b/.test(rows[at]!)) continue;
    const boxEnd = claudeSearchBoxEnd(rows, at + 1);
    if (boxEnd < 0) continue;
    const later = rows.slice(boxEnd + 1);
    return hasClaudeInputFrame(later) || later.some((line) => /^[●⏺]/.test(line)) ? null : rows[at]!.trim();
  }
  return null;
}

function claudeSearchBoxEnd(rows: string[], top: number): number {
  if (!/^\s*╭─+╮\s*$/.test(rows[top] ?? "") || !/^\s*│\s*⌕/.test(rows[top + 1] ?? "")) return -1;
  for (let at = top + 2; at < rows.length; at++) {
    if (/^\s*╰─+╯\s*$/.test(rows[at]!)) return at;
    if (!/^\s*│.*│\s*$/.test(rows[at]!)) return -1;
  }
  return -1;
}

/** Claude's own UI drawn after a chooser's options: its framed input box, its version header or a reply. A bare ❯ row
 *  doesn't count: it can sit under a live chooser, and a missed chooser reads resumed. Hint rows and blank rows under the
 *  options belong to the chooser. */
function claudeDrawnAfter(rows: string[]): boolean {
  return hasClaudeInputFrame(rows) || rows.some((line) => isClaudeVersionHeader(line) || /^[●⏺]/.test(line));
}

/** A row drawn like Claude's version header (CLAUDE_VERSION_HEADER). The substring test first lets every other row,
 *  a full-width rule of box characters included, skip the pattern. */
function isClaudeVersionHeader(line: string): boolean {
  return line.includes("Claude Code v") && CLAUDE_VERSION_HEADER.test(line);
}

/** Whether row `at` sits inside the content of a trust dialog drawn on these rows (#2820): below the dialog's heading
 *  (workspace access or an additional directory) or a mark of the gated-grants backstop, with no reply or input frame between
 *  them, and above the dialog's end. The dialog ends at its last footer ("Enter to confirm · Esc to cancel") before a
 *  reply or an input frame. A row with a footer below it is inside; a row with no footer below it is inside while the
 *  dialog is still being drawn, and outside once the footer of the dialog's options block, above the row, closed it:
 *  that is where Claude's real header sits. The dialog's text can read like an option or the footer ("No, exit",
 *  "Enter to confirm · Esc to cancel": a path, a title or a grant that a narrow pane wraps), and that text sits above
 *  the real options and footer, so it never ends the dialog. A path or a grant that forges the "Yes, I trust this
 *  folder" option and, anywhere below it, the footer, above a header-like row, captured before the real footer is
 *  drawn, is a known limit of a textual boundary. */
function insideClaudeTrustDialog(rows: string[], at: number): boolean {
  const isReply = (row: string) => /^[●⏺]/.test(row);
  let heading = -1;
  for (let index = at - 1; index >= 0 && heading < 0; index--) {
    const row = rows[index]!;
    if (isReply(row)) return false;
    if (row.trim() === "Accessing workspace:" || row.trim() === CLAUDE_DIRECTORY_HEADING || CLAUDE_GATED_GRANTS_MARK_ROW.test(row)) heading = index;
  }
  if (heading < 0 || hasClaudeInputFrame(rows.slice(heading, at))) return false;
  const additionalDirectory = rows[heading]!.trim() === CLAUDE_DIRECTORY_HEADING;
  const isFooter = (row: string) => row.trim() === (additionalDirectory ? CLAUDE_DIRECTORY_FOOTER : CLAUDE_TRUST_FOOTER);
  for (let index = at + 1; index < rows.length; index++) {
    const row = rows[index]!;
    if (isReply(row) || (CLAUDE_INPUT_RULE.test(row) && /^\s*❯/.test(rows[index + 1] ?? ""))) break;
    if (isFooter(row)) return true;
  }
  // No footer below: the dialog is still being drawn, unless a footer above the row closed it. Only the footer of the
  // dialog's own options block closes it, so it counts only below its affirmative option (workspace trust or
  // additional-directory approval); a row of the dialog's text equal to the footer, above the options, does not.
  const option = rows.findIndex((row, index) => index > heading && index < at
    && CLAUDE_TRUST_OPTION_ROW.exec(row)?.[2] === (additionalDirectory ? CLAUDE_DIRECTORY_YES : CLAUDE_TRUST_YES));
  return option < 0 || !rows.slice(option + 1, at).some(isFooter);
}

// Claude's version header row: "Claude Code v<x.y.z>" at column 0, or after Claude's logo or a box border (with any
// blanks around them), and a blank, a border or the row's end after it ("Claude Code v2.1.303",
// " ▐▛███▜▌   Claude Code v2.1.322", " ▐▛███▛█▄╱✦  Claude Code v2.1.323", "╭─── Claude Code v2.0.14 ───╮"). The same
// words elsewhere are not the header: a pre-approved grant ("Bash(echo Claude Code v*)"), the workspace path
// ("/tmp/Claude Code v2/lab"), or a path or a title that a narrow pane wraps onto an indented row ("   Claude Code
// v2.1.300 upgrade notes", the last option of a legacy chooser). A path wrapped onto a row that starts with one of the
// glyphs (" ─Claude Code v2.1.322 lab") still reads like the header: inside a trust dialog, insideClaudeTrustDialog
// keeps it the dialog's text. A logo glyph this list lacks only makes the header wait for Claude's input frame or a
// reply, the safe direction; add it here. The prefix has one way to match (blanks, then the first glyph, then
// anything of both), so a long row of glyphs never backtracks.
const CLAUDE_HEADER_GLYPHS = "▐▛▜▌▙▟▀▄█▝▘▗▖╭╮─│✻╱✦";
const CLAUDE_VERSION_HEADER = new RegExp(
  `^(?:\\s*[${CLAUDE_HEADER_GLYPHS}][\\s${CLAUDE_HEADER_GLYPHS}]*)?Claude Code v\\d+\\.\\d+\\.\\d+(?=$|[\\s─╮╯│])`, "u");

// On a named session Claude labels the frame's top rule (`─────…── probe-claude@rig ─`), so a rule may carry text after a space.
const CLAUDE_INPUT_RULE = /^\s*─{3,}(?:\s.*)?$/;
// The same rule drawn from column 0, as Claude draws its frame: a rule indented like a draft's row is the draft's.
const CLAUDE_FRAME_RULE = /^─{3,}(?:\s.*)?$/;

/** Claude's input frame: a rule, the ❯ row directly under it, and another rule below. A composer holding a draft that
 *  starts with "1." looks like a numbered option row; the frame is what tells them apart. */
function hasClaudeInputFrame(rows: string[]): boolean {
  return rows.some((line, at) => CLAUDE_INPUT_RULE.test(line) && /^\s*❯/.test(rows[at + 1] ?? "")
    && rows.slice(at + 2).some((row) => CLAUDE_INPUT_RULE.test(row)));
}

// Claude's interactive refusals of a request for a missing, expired or revoked login (code.claude.com/docs/en/errors).
// Only these exact messages count. A 401 reads "Please run /login · API Error: 401 …" with a varying tail, and a
// reply or tool output can start with the same words, so this input can't tell a real one apart.
const CLAUDE_LOGIN_REFUSALS = [
  "Not logged in · Please run /login",
  "Login expired · Please run /login",
  "OAuth token revoked · Please run /login",
] as const;
type ClaudeLoginRefusal = typeof CLAUDE_LOGIN_REFUSALS[number];

// A refusal blocks only as Claude's latest response. The persistent "Not logged in · Run /login" footer says only
// that Claude holds no credential of its own, and a gateway can still authenticate its requests. Claude starts a
// reply with ● or ⏺ at column 0 and a result with ⎿ two cells in, continuing either on indented rows up to a blank
// row; an indented marker is quoted text. The last ❯ row is the input box only when no response follows it;
// otherwise it is a submitted prompt and no box is drawn. A refusal counts when it is the last response after the
// last submitted prompt, so older scrollback, quoted text and a refusal followed by a newer reply or prompt do not.
function currentClaudeLoginRefusal(paneContent: string): NativeResumeProbeResult["loginRefusal"] {
  const lines = paneContent.split(/\r?\n/);
  const isPrompt = (line: string) => /^\s*❯/.test(line);
  const isResponse = (line: string) => /^[●⏺]/.test(line) || /^ {2}⎿/.test(line);
  const prompts: number[] = [];
  const responses: Array<{ at: number; text: string; row: "response" | "result" }> = [];
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at]!;
    if (isPrompt(line)) prompts.push(at);
    if (!isResponse(line)) continue;
    let text = line.replace(/^\s*[●⏺⎿]/, "");
    // Claude wraps its own rows with a short hanging indent; a right-aligned footer is not a continuation.
    for (let next = at + 1; next < lines.length && /^ {1,6}\S/.test(lines[next]!) && !isPrompt(lines[next]!)
      && !isResponse(lines[next]!); next++) text += ` ${lines[next]}`;
    responses.push({ at, text: text.replace(/\s+/g, " ").trim(), row: /^ {2}⎿/.test(line) ? "result" : "response" });
  }
  const lastPrompt = prompts.at(-1) ?? -1;
  const inputBox = responses.some(({ at }) => at > lastPrompt) ? lines.length : lastPrompt;
  const turnStart = prompts.filter((at) => at < inputBox).at(-1) ?? -1;
  const latest = responses.filter(({ at }) => at > turnStart && at < inputBox).at(-1);
  const message = CLAUDE_LOGIN_REFUSALS.find(message => message === latest?.text);
  return message && latest ? { message, row: latest.row } : undefined;
}

function looksLikeClaudeMcpApprovalPrompt(paneContent: string): boolean {
  return paneContent.includes("new MCP servers found in .mcp.json")
    && paneContent.includes("Select any you wish to enable")
    && paneContent.includes("Enter to confirm");
}

/** Header formats observed before and since Codex 0.160.0. */
export function hasCodexUpdateHeader(paneContent: string): boolean {
  // Preserve legacy-header behavior. A current-format header may instead be
  // quoted output above a later live composer. A footer alone does not end it.
  if (paneContent.includes("Update available!")) return true;
  const header = [...paneContent.matchAll(/^[ \t]*Update available · \S+ → \S+[ \t]*$/gm)].at(-1);
  return !!header && !hasCodexComposer(paneContent.slice(header.index! + header[0].length));
}

function hasCodexComposer(paneContent: string): boolean {
  return paneContent.split("\n").some((line) => {
    const text = line.trimStart();
    const hasPrompt = text.startsWith("›") || text.startsWith("»");
    return hasPrompt && !/^\d+\.\s/.test(text.slice(1).trimStart());
  });
}

function looksLikeCodexTui(paneContent: string, codexProcessVerified: boolean): boolean {
  const current = paneContent.slice(Math.max(0, paneContent.lastIndexOf("OpenAI Codex (v")));
  if (/model:\s*loading\b/i.test(current)) return false;
  const recentLines = current.trimEnd().split("\n").slice(-20).join("\n");
  const hasPromptLine = hasCodexComposer(recentLines);
  const hasDefaultModelFooter = /(^|\n)\s{2,}gpt-[^\n]+ · [^\n]+(?:\n|$)/.test(recentLines);
  const hasDelimitedModelFooter = recentLines.split("\n").some(isCodexGptModelFooterLine);
  // Custom status lines can put the model's display name in any field. Keep
  // corroboration structural: an indented status row and a whole model field,
  // not a model mentioned somewhere in conversation prose.
  // A custom row must not make an unresolved trust/update panel disappear.
  const verifiedCustomModelFooter = codexProcessVerified && hasCodexCustomModelFooterAfterComposer(recentLines);
  // A narrow pane can cut the footer to its model field. That needs the same process proof and, unlike a full
  // custom row above, never dismisses a trust panel.
  const verifiedTruncatedModelFooter = codexProcessVerified && hasCodexTruncatedModelFooterAfterComposer(recentLines);
  const activeLegacyTrustPrompt = looksLikeCodexTrustPrompt(current) && !verifiedCustomModelFooter;
  const hasCustomModelFooter = (hasDelimitedModelFooter || verifiedCustomModelFooter || verifiedTruncatedModelFooter)
    && !activeLegacyTrustPrompt
    && !hasCodexUpdateHeader(current) && !current.includes("Updating Codex");
  return hasPromptLine && (current.includes("OpenAI Codex (v") || hasDefaultModelFooter || hasCustomModelFooter);
}

// Codex prints these messages when its stored OAuth access token can no
// longer be refreshed — operator logged out elsewhere, account changed,
// device key revoked, etc. Operator recovers via `codex login`. Both
// anchors required: the access-token phrase distinguishes from generic
// errors; the operator-instruction phrase distinguishes from internal
// debug logs that may include the access-token phrase incidentally.
//
// Source verified at codex-cli 0.125.0 binary at
// /opt/homebrew/Caskroom/codex/0.125.0/codex-aarch64-apple-darwin:
//   "Your access token could not be refreshed because you have since
//    logged out or signed in to another account. Please sign in again."
//   "Your access token could not be refreshed. Please log out and sign
//    in again."
// codex-cli 0.162.1 has those two and three more ("... because your refresh token has expired / was already used / was
// revoked. Please log out and sign in again."), all starting the same way.
//
// The message starts its own row: printed by the CLI, perhaps after `Error:`, or drawn as a TUI error cell (`■`). A row
// that starts any other way (a reply, a prompt, an indented quote) isn't Codex's message. Inside a fenced block the pane
// leaves open, an unmarked row stays a quote and is excluded; a row carrying Codex's mark (CODEX_MARKED_REFUSAL_ROW) is
// eligible, subject to the instruction and tail checks, and may still be quoted text. The message's opening words must
// fit on its first row; the sign-in instruction may wrap onto any number of rows after it.
const CODEX_AUTH_REFUSAL_ROW = /^(?:■ |Error: |ERROR: )?Your access token could not be refreshed\b/;
const CODEX_AUTH_INSTRUCTIONS = ["Please sign in again", "Please log out and sign in again"];
const CODEX_INPUT_ROW = /^\s*[›»](?:\s|$)/;
const CODEX_MESSAGE_ROW = /^(?:[›»•■]|Error: |ERROR: )/;
// A shell's own prompt row ends like one. Other prompt endings aren't recognized.
const SHELL_PROMPT_END = /[$%#>❯]\s?$/;
const squeeze = (text: string): string => text.replace(/\s+/g, "");
// Codex's own marks on its message, at column 0: a TUI error cell or the CLI's error label. A row carrying one is Codex's
// message even inside a fenced block the pane leaves open (a reply cut off mid-block, or one whose opening marker
// scrolled above the probe's window, which makes its closer read as an opener). An unmarked row there stays a quote.
const CODEX_MARKED_REFUSAL_ROW = /^(?:■ |Error: |ERROR: )Your access token could not be refreshed\b/;
// Character wrap at a shell can leave the message's closing period alone on the next row.
const CLOSING_PUNCTUATION_ROW = /^\.\s*$/;

/** A fence marker row moves fenced-block state: three or more backticks or tildes open a block, and only the same family,
 *  at least as long, with nothing after it closes it. The state after the row, or undefined when it isn't a marker. */
function codexFenceAfter(fence: string, line: string): string | undefined {
  const marker = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
  if (!marker) return undefined;
  if (!fence) return marker[1]!;
  return marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim() ? "" : fence;
}

// A refusal blocks only as the newest thing Codex printed, as Claude's counts only as its latest response
// (`currentClaudeLoginRefusal`). The message runs from its first row to the row that completes its sign-in instruction;
// a blank, message or input row before that ends it without one. After it only blank rows may follow, then either
// Codex's composer (an input row that isn't a numbered option, with its model footer below it and no message), or, for a
// pane back at its shell, one row that ends like a shell prompt. Anything else (a prompt just submitted, a numbered
// chooser, a newer reply or error, unrecognized output) means the refusal isn't shown to be current, and the probe goes
// on to read the rest of the pane.
function currentCodexAuthRefusal(paneContent: string, paneCommand: string): boolean {
  const lines = paneContent.split(/\r?\n/);
  let at = -1;
  let fence = "";
  for (let i = 0; i < lines.length; i++) {
    const next = codexFenceAfter(fence, lines[i]!);
    if (next !== undefined) fence = next;
    else if (fence ? CODEX_MARKED_REFUSAL_ROW.test(lines[i]!) : CODEX_AUTH_REFUSAL_ROW.test(lines[i]!)) at = i;
  }
  if (at < 0) return false;
  let end = -1;
  for (let i = at; i < lines.length && end < 0; i++) {
    const line = lines[i]!;
    if (i > at && (line.trim() === "" || CODEX_MESSAGE_ROW.test(line) || CODEX_INPUT_ROW.test(line))) break;
    const message = squeeze(lines.slice(at, i + 1).join(""));
    if (CODEX_AUTH_INSTRUCTIONS.some((instruction) => message.includes(squeeze(instruction)))) end = i;
  }
  if (end < 0) return false;
  if (!lines[end]!.trimEnd().endsWith(".") && CLOSING_PUNCTUATION_ROW.test(lines[end + 1] ?? "")) end++;
  const after = lines.slice(end + 1);
  let inputAt = -1;
  for (let i = after.length - 1; i >= 0 && inputAt < 0; i--) {
    if (CODEX_BOX_RULE.test(after[i]!)) inputAt = codexRuledBoxPrompt(after, i);
    else if (CODEX_INPUT_ROW.test(after[i]!)) inputAt = i;
  }
  const below = inputAt < 0 ? [] : after.slice(inputAt + 1);
  const composer = inputAt >= 0 && hasCodexComposer(after[inputAt]!)
    && below.some(isCodexModelFooterLine) && !below.some((line) => CODEX_MESSAGE_ROW.test(line));
  const rows = (composer ? after.slice(0, codexBoxTop(after, inputAt)) : after).filter((line) => line.trim() !== "");
  if (rows.length === 0) return true;
  return !composer && rows.length === 1 && SHELL_COMMANDS.has(paneCommand)
    && !CODEX_MESSAGE_ROW.test(rows[0]!) && SHELL_PROMPT_END.test(rows[0]!);
}

function looksLikeCodexLoginPrompt(paneContent: string): boolean {
  const lines = paneContent.trimEnd().split(/\r?\n/);
  let welcome = -1;
  let fence = "";
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const next = codexFenceAfter(fence, line);
    if (next !== undefined) {
      fence = next;
      welcome = -1;
    } else if (!fence && line === "  Welcome to Codex, OpenAI's command-line coding agent") {
      welcome = index;
    }
  }
  if (welcome < 0) return false;
  const current = lines.slice(welcome + 1);
  if (hasCodexComposer(current.join("\n"))) return false;
  const panel = current.map(line => line.trim()).filter(Boolean);

  // Read the current complete panel only: a later prompt or menu must not lend an old login picker its footer.
  const legacyChooser = panel[0] === "Sign in with ChatGPT to use Codex as part of your paid plan"
    && panel[1] === "or connect an API key for usage-based billing";
  if ((panel[0] === "Choose how you want to use Codex." || legacyChooser)
    && panel.indexOf("Press enter to continue") === panel.length - 1) {
    const choices = panel.flatMap(line => {
      const choice = /^(> )?(\d+)\. (.+)$/.exec(line);
      return choice ? [{ selected: !!choice[1], number: Number(choice[2]), label: choice[3] }] : [];
    });
    const labels = legacyChooser
      ? ["Sign in with ChatGPT", "Sign in with Device Code", "Provide your own API key"]
      : ["Sign in with ChatGPT", "Sign in with Device Code", "Use an OpenAI API key", "Use Amazon Bedrock", "Sign in another way"];
    return choices.length >= 2 && (!legacyChooser || choices.length === labels.length)
      && choices.filter(choice => choice.selected).length === 1
      && choices.every((choice, index) => choice.number === index + 1
        && (legacyChooser ? choice.label === labels[index] : labels.includes(choice.label!)));
  }
  return panel[0] === "> Use your own OpenAI API key for usage-based billing"
    && panel.includes("Paste or type your API key below.")
    && panel.some(line => /^╭API key─+╮$/.test(line))
    && panel.indexOf("Press enter to save") === panel.length - 2
    && panel.at(-1) === "Press esc to go back";
}

function looksLikeCodexTrustPrompt(paneContent: string): boolean {
  // Preserve legacy wording semantics, including scrollback matching.
  return paneContent.includes("Do you trust the contents of this directory?")
    && paneContent.includes("Yes, continue");
}

/** Where the last legacy trust option row (`› 1. Yes, continue`) starts, or 0 when none is drawn. A draft that merely
 *  repeats the option text is not the option row, so the composer marker above it stays in view. */
function lastLegacyTrustOptionRow(paneContent: string): number {
  const rows = [...paneContent.matchAll(/^[ \t]*(?:[›»][ \t]*)?(?:\d+\.[ \t]+)?Yes, continue\b/gm)];
  return rows.at(-1)?.index ?? 0;
}

function isCodexModelFooterLine(line: string): boolean {
  // Preserve the existing default-footer shape, including multiple modifiers.
  if (/^\s{2,}gpt-[^\n]+ · [^\n]+$/.test(line)) return true;
  const fields = line.trim().split(" · ");
  return /^[ \t]{2,}\S/.test(line) && fields.length > 1 && fields.some(isCodexModelField);
}

function isCodexModelField(field: string): boolean {
  return CODEX_MODEL_FIELD.test(field) || CODEX_RENDERED_MODEL_FIELD.test(field) || CODEX_DAYBREAK_FIELD.test(field);
}

// At narrow widths Codex cuts the status row and ends it with "…", which can drop every " · " separator
// ("  GPT-6.2-Sol medium …" in a 22-column pane, #4895). Such a row counts only when the text before the cut is one
// whole model field.
function isCodexTruncatedModelFooterLine(line: string): boolean {
  const cut = /^[ \t]{2,}(\S.*?)(?:\s*·)?\s*…[ \t]*$/.exec(line);
  return cut !== null && isCodexModelField(cut[1]!);
}

function isCodexGptModelFooterLine(line: string): boolean {
  if (/^\s{2,}gpt-[^\n]+ · [^\n]+$/.test(line)) return true;
  const fields = line.trim().split(" · ");
  return /^[ \t]{2,}\S/.test(line) && fields.length > 1
    && fields.some((field) => /^gpt-\d[\w.-]*(?: [\w-]+)?$/i.test(field) || CODEX_RENDERED_GPT_FIELD.test(field));
}

function hasCodexGptModelFooter(paneContent: string): boolean {
  return /(^|\n)\s{2,}gpt-[^\n]+ · [^\n]+(?:\n|$)/i.test(paneContent)
    || paneContent.split("\n").some(isCodexGptModelFooterLine);
}

function linesAfterLastComposer(paneContent: string): string[] {
  const lines = paneContent.split("\n");
  let lastComposer = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (hasCodexComposer(lines[index]!)) lastComposer = index;
  }
  return lastComposer >= 0 ? lines.slice(lastComposer + 1) : [];
}

function hasCodexCustomModelFooterAfterComposer(paneContent: string): boolean {
  return linesAfterLastComposer(paneContent).some((line) =>
    isCodexModelFooterLine(line) && !isCodexGptModelFooterLine(line));
}

function hasCodexTruncatedModelFooterAfterComposer(paneContent: string): boolean {
  return linesAfterLastComposer(paneContent).some(isCodexTruncatedModelFooterLine);
}

function looksLikeCurrentCodexTrustPrompt(paneContent: string): boolean {
  const headings = [...paneContent.matchAll(/^[ \t]*Trust this folder\?/gm)];
  // A trailing partial redraw must not erase the latest complete panel.
  for (let index = headings.length - 1; index >= 0; index--) {
    const heading = headings[index]!;
    const start = heading.index! + heading[0].length;
    const panel = paneContent.slice(start, headings[index + 1]?.index);
    const choice = /^[ \t]*(?:[›»]\s*)?\d+\.\s+Trust and continue[ \t]*$/m.exec(panel);
    if (!choice) continue;
    const afterChoice = paneContent.slice(start + choice.index + choice[0].length);
    return !hasCodexComposer(afterChoice)
      && !hasCodexGptModelFooter(afterChoice);
  }
  return false;
}

export function looksLikeCodexHookReviewPrompt(paneContent: string): boolean {
  // A newer header supersedes a dismissed prompt retained in scrollback.
  const current = paneContent.slice(Math.max(0, paneContent.lastIndexOf("OpenAI Codex (v")));
  // Closing a review panel may redraw only the input prompt, without a new
  // header. A later non-menu conversation prompt supersedes that old panel.
  const gateEnd = Math.max(current.lastIndexOf("Press t to trust"), current.lastIndexOf("Trust all and continue"));
  if (gateEnd >= 0 && current.slice(gateEnd).split("\n").some((line) => /^\s*[›»](?:\s|$)/.test(line) && !/^\s*[›»]\s*\d+\.\s/.test(line))) return false;
  return (current.includes("Hooks need review") && current.includes("Trust all and continue"))
    || (/hooks? needs? review before (?:it|they) can run\./.test(current)
      && /Press t to trust(?: all)?;/.test(current));
}

function looksLikeCodexModelSelectionPrompt(paneContent: string): boolean {
  // A chooser drawn at the top of a tall pane sits above blank rows, so count from the last drawn row.
  const recentLines = paneContent.trimEnd().split("\n").slice(-20);
  const options = recentLines.map((line) => /^\s*(?:[›»]\s*)?\d+\.\s+/.test(line) && /\bgpt-[\w.-]+\b/i.test(line));
  if (options.filter(Boolean).length < 2) return false;
  // The options count only while they are the last thing drawn: a composer or a Codex header after
  // them means they are history above a session that resumed. The status footer belongs to the chooser.
  return !recentLines.slice(options.lastIndexOf(true) + 1)
    .some((line) => line.includes("OpenAI Codex (v") || hasCodexComposer(line));
}
