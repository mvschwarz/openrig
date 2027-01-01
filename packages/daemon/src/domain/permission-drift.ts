import nodePath from "node:path";

export type AppliedLaunchAxis = "permission" | "sandbox" | "resource_trust" | "not_applicable";
export type AppliedLaunchState = "observed" | "unknown";
export type CodexObservedApprovalPolicy = "untrusted" | "on-request" | "never";

export interface AppliedLaunchObservation {
  runtime: string;
  axis: AppliedLaunchAxis;
  state: AppliedLaunchState;
  value: string | null;
  reason?: string;
  /** Emitted Codex approval argument; null/absent does not infer a native default. */
  approvalPolicy?: CodexObservedApprovalPolicy | null;
  /** Codex: true when the launch added --no-daemon, false when the probe found no such option; absent when not probed. */
  daemonOptOut?: boolean;
  /** Codex, plain `-s workspace-write` floor only: true when the launch decided to add
   *  -c sandbox_workspace_write.network_access=true, false when it decided not to (Codex's configuration then decides);
   *  absent when no decision was made or recorded. */
  networkOverride?: boolean;
  /** Codex: the version the launch's own binary reported, absent when it wasn't read. It decides the form a resume of the
   *  seat takes (codexResumeKeepsSavedRoots). */
  codexVersion?: string;
  /** Claude: the autoMode block this launch sent in --settings; null when it sent none, absent when not recorded. */
  claudeAutoMode?: import("./claude-auto-mode.js").AppliedClaudeAutoMode;
  claudeDenyInsteadOfPrompting?: import("./claude-permission-rules.js").AppliedClaudeDenyInsteadOfPrompting;
  claudeDeniedMcpServers?: import("./claude-denied-mcp-servers.js").AppliedClaudeDeniedMcpServers;
  /** Beside the list sent, never in its place: the saved list this launch left out. */
  claudeDeniedMcpNotApplied?: import("./claude-denied-mcp-servers.js").ClaudeDeniedMcpNotApplied;
  statusLineDecision?: import("./types.js").StatusLineDecision;
  /** The notes directory this launch actually added, after private settings composition succeeded. */
  claudeNotesFolder?: string | null;
}

export type TransportState = "healthy" | "connect" | "timeout" | "response";
export type CwdReadState = "visible" | "denied" | "unknown";
export type CommandPathState = "available" | "missing" | "unknown";
export type EnforcementState = "aligned" | "drift" | "unknown";

export interface EffectiveClaudePermission {
  defaultMode: string;
  allow: string[];
  ask: string[];
  deny: string[];
}

export interface RuntimeEnforcementDiagnostic {
  axis: AppliedLaunchAxis;
  state: EnforcementState;
  expected: string | null;
  effective: string | EffectiveClaudePermission | null;
  sourcePath: string | null;
  reason?: string;
}

export interface PermissionDriftDiagnostic {
  transport: { state: TransportState };
  cwdRead: { state: CwdReadState };
  commandPath: { state: CommandPathState };
  enforcement: RuntimeEnforcementDiagnostic;
  /** File comparison only; neither a settings file nor an argument proves native enforcement. */
  configuration?: {
    comparison: EnforcementState;
    expected: string | null;
    observed: EffectiveClaudePermission | null;
    sourcePath: string | null;
    reason?: string;
  };
  observedAt: string;
}

export interface PermissionDriftFs {
  readFile(path: string): string;
  cwdReadable(path: string): boolean | null;
  commandAvailable(command: string): boolean | null;
  /** Live harness-derived Claude permission-mode vocabulary. null = unresolved. */
  claudePermissionModes(): string[] | null;
}

export function parseClaudePermissionModes(help: string): string[] | null {
  const lines = help.split(/\r?\n/);
  const start = lines.findIndex(line => /^[ \t]*(?:-[A-Za-z0-9],[ \t]*)?--permission-mode[ \t]+<mode>(?=[ \t]|$)/.test(line));
  if (start < 0) return null;
  const option = lines[start]!;
  const indent = option.search(/\S/);
  const block = [option];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.search(/\S/) <= indent || /^[ \t]*--?[A-Za-z0-9]/.test(line)) break;
    block.push(line);
  }
  const choices = block.join("\n").match(/\bchoices:\s*([^)]+)\)/)?.[1];
  if (!choices) return null;
  const values: string[] = [];
  for (const entry of choices.replace(/,\s*default:\s*"[^"\r\n]*"\s*$/, "").split(",")) {
    const value = /^"([^"\r\n]+)"$/.exec(entry.trim())?.[1];
    if (!value) return null;
    values.push(value);
  }
  return values;
}

export function observeClaudePermission(flag: string): AppliedLaunchObservation {
  const selected = /^--permission-mode ([A-Za-z][A-Za-z0-9]*)$/.exec(flag.trim());
  if (selected) {
    return { runtime: "claude-code", axis: "permission", state: "observed", value: selected[1]!,
      reason: "emitted_launch_arguments" };
  }
  if (flag.trim() === "--dangerously-skip-permissions") {
    return { runtime: "claude-code", axis: "permission", state: "observed", value: "bypassPermissions", reason: "emitted_launch_arguments" };
  }
  // No flag is a seat on Claude's own mode (claudePostureFlag): the launch chose nothing, so the mode Claude started in
  // is known only from the seat itself (its hooks' permission_mode).
  if (flag.trim() === "") return { runtime: "claude-code", axis: "permission", state: "unknown", value: null, reason: "claude_own_mode" };
  return { runtime: "claude-code", axis: "permission", state: "unknown", value: null, reason: "unrecognized_launch_argument" };
}

export function observeCodexSandbox(arg: string): AppliedLaunchObservation {
  const normalized = arg.trim().replace(/\s+/g, " ");
  if (normalized === "-s workspace-write") {
    return { runtime: "codex", axis: "sandbox", state: "observed", value: "workspace-write", reason: "emitted_launch_arguments" };
  }
  if (normalized === "-s danger-full-access") {
    return { runtime: "codex", axis: "sandbox", state: "observed", value: "danger-full-access", reason: "emitted_launch_arguments" };
  }
  if (normalized === "-s danger-full-access -a never") {
    return { runtime: "codex", axis: "sandbox", state: "observed", value: "danger-full-access", approvalPolicy: "never", reason: "emitted_launch_arguments" };
  }
  if (normalized.startsWith("-p ")) {
    return { runtime: "codex", axis: "sandbox", state: "unknown", value: null, reason: "named_profile_unresolved" };
  }
  return { runtime: "codex", axis: "sandbox", state: "unknown", value: null, reason: "unrecognized_launch_argument" };
}

export function observePiResourceTrust(trust: "approve" | "no-approve"): AppliedLaunchObservation {
  return { runtime: "pi", axis: "resource_trust", state: "observed", value: trust };
}

export function observeOmpApprovalMode(arg: string): AppliedLaunchObservation {
  const mode = arg.trim().replace(/\s+/g, " ");
  if (mode === "--approval-mode yolo") {
    return { runtime: "omp", axis: "permission", state: "observed", value: "yolo" };
  }
  if (mode === "--approval-mode always-ask") {
    return { runtime: "omp", axis: "permission", state: "observed", value: "always-ask" };
  }
  return { runtime: "omp", axis: "permission", state: "unknown", value: null, reason: "unrecognized_launch_argument" };
}

function runtimeCommand(runtime: string): string | null {
  if (runtime === "claude-code") return "claude";
  if (runtime === "codex") return "codex";
  if (runtime === "pi") return "pi";
  if (runtime === "omp" || runtime === "omp-tui") return "omp";
  return null;
}

function cwdReadState(fs: PermissionDriftFs, cwd: string | null): CwdReadState {
  if (!cwd) return "unknown";
  try {
    const value = fs.cwdReadable(cwd);
    return value === true ? "visible" : value === false ? "denied" : "unknown";
  } catch {
    return "unknown";
  }
}

function commandPathState(fs: PermissionDriftFs, runtime: string): CommandPathState {
  const command = runtimeCommand(runtime);
  if (!command) return "unknown";
  try {
    const value = fs.commandAvailable(command);
    return value === true ? "available" : value === false ? "missing" : "unknown";
  } catch {
    return "unknown";
  }
}

function unknownEnforcement(
  axis: AppliedLaunchAxis,
  expected: string | null,
  sourcePath: string | null,
  reason: string,
): RuntimeEnforcementDiagnostic {
  return { axis, state: "unknown", expected, effective: null, sourcePath, reason };
}

function parseStringArray(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) return null;
  return [...value];
}

function inspectClaude(
  cwd: string | null,
  applied: AppliedLaunchObservation | null,
  fs: PermissionDriftFs,
): RuntimeEnforcementDiagnostic {
  const expected = applied?.state === "observed" ? applied.value : null;
  if (!cwd) {
    return unknownEnforcement("permission", expected, null, "cwd_unknown");
  }
  const sourcePath = nodePath.join(cwd, ".claude", "settings.local.json");
  if (!applied || applied.runtime !== "claude-code" || applied.axis !== "permission" || applied.state !== "observed" || !expected) {
    return unknownEnforcement("permission", expected, sourcePath, applied?.reason ?? "applied_launch_unknown");
  }
  let raw: string;
  try {
    raw = fs.readFile(sourcePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return unknownEnforcement("permission", expected, sourcePath, code === "ENOENT" ? "settings_missing" : "settings_unreadable");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return unknownEnforcement("permission", expected, sourcePath, "settings_unparseable");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return unknownEnforcement("permission", expected, sourcePath, "settings_invalid_shape");
  }

  const permissions = (parsed as Record<string, unknown>).permissions === undefined
    ? {} : (parsed as Record<string, unknown>).permissions;
  if (typeof permissions !== "object" || permissions === null || Array.isArray(permissions)) {
    return unknownEnforcement("permission", expected, sourcePath, "permissions_invalid_shape");
  }
  const record = permissions as Record<string, unknown>;
  // The explicit launch mode takes precedence over the person's manual-start default.
  // Keep that file value in configuration detail without calling it session drift.
  const defaultMode = record.defaultMode === undefined ? expected : record.defaultMode;
  if (typeof defaultMode !== "string") {
    return unknownEnforcement("permission", expected, sourcePath, "default_mode_invalid_shape");
  }
  let supportedModes: Set<string>;
  try {
    const liveModes = fs.claudePermissionModes();
    if (!liveModes || liveModes.length === 0) {
      return unknownEnforcement("permission", expected, sourcePath, "harness_semantics_unknown");
    }
    supportedModes = new Set(liveModes);
  } catch {
    return unknownEnforcement("permission", expected, sourcePath, "harness_semantics_unknown");
  }
  if (!supportedModes.has(expected)) {
    return unknownEnforcement("permission", expected, sourcePath, "unsupported_launch_mode");
  }
  const allow = parseStringArray(record.allow);
  const ask = parseStringArray(record.ask);
  const deny = parseStringArray(record.deny);
  if (!allow || !ask || !deny) {
    return unknownEnforcement("permission", expected, sourcePath, "permission_rules_invalid_shape");
  }
  const denySet = new Set(deny);
  if (allow.some((entry) => denySet.has(entry))) {
    return unknownEnforcement("permission", expected, sourcePath, "conflicting_rules");
  }

  const effective: EffectiveClaudePermission = { defaultMode, allow, ask, deny };
  return {
    axis: "permission",
    state: "aligned",
    reason: "emitted_launch_arguments",
    expected,
    effective,
    sourcePath,
  };
}

function inspectLaunchBoundRuntime(
  runtime: string,
  applied: AppliedLaunchObservation | null,
): RuntimeEnforcementDiagnostic {
  const axis: AppliedLaunchAxis = runtime === "codex" ? "sandbox" : runtime === "pi" ? "resource_trust" : runtime === "omp" || runtime === "omp-tui" ? "permission" : "not_applicable";
  if (!applied || applied.runtime !== runtime || applied.axis !== axis || applied.state !== "observed" || !applied.value) {
    return unknownEnforcement(axis, null, null, applied?.reason ?? "applied_launch_unknown");
  }
  return {
    axis,
    state: "aligned",
    expected: applied.value,
    effective: applied.value,
    sourcePath: null,
    reason: "generation_matched_launch_effect",
  };
}

export function diagnoseRuntimePosture(input: {
  runtime: string;
  cwd: string | null;
  applied: AppliedLaunchObservation | null;
  fs: PermissionDriftFs;
  now?: () => Date;
}): PermissionDriftDiagnostic {
  // This store records launch arguments, including older records without a reason.
  // Preserve their bytes; generation matching does not prove native enforcement.
  const applied = input.applied;
  const launchArguments = applied?.state === "observed" && applied.runtime === input.runtime
    && (input.runtime === "claude-code" || input.runtime === "codex");
  const enforcement = launchArguments
    ? unknownEnforcement(applied.axis, applied.value, null,
      applied.runtime === "codex" && applied.reason?.startsWith("policy not verified:") ? applied.reason : "native_permission_effect_unverified")
    : input.runtime === "claude-code"
    ? inspectClaude(input.cwd, input.applied, input.fs)
    : inspectLaunchBoundRuntime(input.runtime, input.applied);
  const config = input.runtime === "claude-code" && launchArguments
    ? inspectClaude(input.cwd, input.applied, input.fs) : null;
  return {
    transport: { state: "healthy" },
    cwdRead: { state: cwdReadState(input.fs, input.cwd) },
    commandPath: { state: commandPathState(input.fs, input.runtime) },
    enforcement,
    ...(config ? { configuration: {
      comparison: config.state,
      expected: config.expected,
      observed: typeof config.effective === "object" ? config.effective : null,
      sourcePath: config.sourcePath,
      ...(config.reason ? { reason: config.reason } : {}),
    } } : {}),
    observedAt: (input.now?.() ?? new Date()).toISOString(),
  };
}

export function renderPermissionDriftSummary(diagnostic: PermissionDriftDiagnostic): string {
  const axisLabel = diagnostic.enforcement.axis === "resource_trust"
    ? "resource trust"
    : diagnostic.enforcement.axis;
  const effective = typeof diagnostic.enforcement.effective === "object" && diagnostic.enforcement.effective !== null
    ? diagnostic.enforcement.effective.defaultMode
    : diagnostic.enforcement.effective;
  const pieces = [
    `transport: ${diagnostic.transport.state}`,
    `cwd/read: ${diagnostic.cwdRead.state}`,
    `command/PATH: ${diagnostic.commandPath.state}`,
    `${axisLabel}: ${diagnostic.enforcement.state.toUpperCase()}`,
  ];
  if (diagnostic.enforcement.expected) pieces.push(`expected=${diagnostic.enforcement.expected}`);
  if (effective) pieces.push(`effective=${effective}`);
  if (diagnostic.enforcement.sourcePath) pieces.push(`source=${diagnostic.enforcement.sourcePath}`);
  if (diagnostic.enforcement.reason) pieces.push(`reason=${diagnostic.enforcement.reason}`);
  return pieces.join(" · ");
}
