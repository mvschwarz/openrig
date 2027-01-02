// #275 — Codex seats get network access inside OpenRig's workspace-write floor by default, with an
// easy opt-out. Codex itself says whether anyone opted out: before a launch on the plain
// `-s workspace-write` floor, a one-shot `codex app-server` started with the seat's executable,
// PATH, HOME, CODEX_HOME and cwd answers `config/read` and `configRequirements/read`, then exits on
// stdin EOF. OpenRig adds `-c sandbox_workspace_write.network_access=true` to that one launch only
// when both answers positively show the plain floor, no network choice at any layer, and no
// requirement that could restrict it. Every other outcome (deadline, RPC error, unknown shape,
// policy or selection) adds nothing and the original launch continues, so network may stay off.
// There is no new refusal or prompt, no cache and no persistent process.
//
// Side effects: Codex startup may write its own state, system-skill and temp files in CODEX_HOME,
// read its auth store and fetch managed policy. The read and the launch are not atomic.

import { spawn } from "node:child_process";
import { killWindowsChildTree } from "./windows-child-tree.js";
import { resolveCodexCommand } from "./windows-provider-command.js";
import { spawnWindowsJobProcess } from "./windows-job-process.js";
import { shellQuote } from "../adapters/shell-quote.js";
import type { AppliedLaunchObservation } from "./permission-drift.js";
import { codexGuidanceSettings, type CodexGuidanceObservation } from "./codex-guidance-budget.js";
import type { CodexConfiguredWorkspaceWrite } from "./codex-thread-roots.js";

/** The override added to an eligible launch. */
export const CODEX_NETWORK_DEFAULT_OVERRIDE = "sandbox_workspace_write.network_access=true";

export type CodexNetworkDecision = { apply: true } | { apply: false; reason: string };
export type CodexNetworkDefault = CodexNetworkDecision & {
  elapsedMs: number;
  /** #5016: the workspace-write values Codex's configuration gives a `-s workspace-write` launch that doesn't override
   *  them, when its answers show them and no requirement that could change them. A fork on Codex 0.178.0 or later, which
   *  can't carry those overrides, runs with these. */
  configuredWorkspaceWrite?: CodexConfiguredWorkspaceWrite;
};
/** Reads the network default for a seat that would run in `cwd`. */
/** `codexHome` is the seat's own home when it has one; it wins over the reader's own. */
export type CodexNetworkDefaultReader = (cwd: string, codexHome?: string, guidance?: CodexGuidanceObservation) => Promise<CodexNetworkDefault>;

/** ConfigRequirements fields (app-server v2, 0.160.0) that cannot restrict network inside workspace-write. */
const UNRELATED_REQUIREMENTS = new Set([
  "modelProvider", "modelProviders", "allowedLoginMethods", "cliAuthCredentialsStore", "chatgptBaseUrl",
  "additionalDeveloperInstructions", "allowedApprovalPolicies", "allowedApprovalsReviewers",
  "allowedWindowsSandboxImplementations", "allowedWebSearchModes", "allowManagedHooksOnly",
  "allowBrowserAndComputerUse", "allowAppshots", "allowRemoteControl", "computerUse", "browserUse",
  "inAppBrowser", "hooks", "enforceResidency", "autoReview", "models", "sqliteHome", "logDir",
  "modelCatalogJson", "checkForUpdateOnStartup", "allowLoginShell", "feedback",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const no = (reason: string): CodexNetworkDecision => ({ apply: false, reason });

/**
 * Decides from the two RPC results alone. A missing origin is not proof of no policy (Codex leaves
 * requirement-pinned and packaged-default values out of `origins`), so the requirements answer and
 * the effective value are checked too, and anything unrecognized adds nothing.
 */
export function decideCodexNetworkDefault(configRead: unknown, requirementsRead: unknown): CodexNetworkDecision {
  if (!isRecord(configRead) || !isRecord(configRead.config) || !isRecord(configRead.origins)) {
    return no("config/read returned an unrecognized shape");
  }
  const { config, origins } = configRead;
  const sandboxOrigin = origins["sandbox_mode"];
  if (config.sandbox_mode !== "workspace-write" || !isRecord(sandboxOrigin) || !isRecord(sandboxOrigin.name)
    || sandboxOrigin.name.type !== "sessionFlags") {
    return no("the effective sandbox is not OpenRig's workspace-write launch flag");
  }
  if (config.profile != null) return no("a Codex configuration profile is selected");
  // A configured `default_permissions` does not select the launch's permissions: in Codex 0.175.0 an
  // explicit `-s workspace-write` takes precedence over it and selects the legacy sandbox. The
  // person's written network-off choice in that profile is still respected.
  if (config.default_permissions != null) {
    const permissions = isRecord(config.permissions) ? config.permissions : {};
    const named = typeof config.default_permissions === "string" ? permissions[config.default_permissions] : undefined;
    if (isRecord(named) && isRecord(named.network) && named.network.enabled === false) {
      return no("the default_permissions profile turns network off");
    }
  }
  if ("sandbox_workspace_write.network_access" in origins || "sandbox_workspace_write" in origins) {
    return no("network access is set explicitly in Codex configuration");
  }
  const workspaceWrite = config.sandbox_workspace_write;
  if (workspaceWrite != null) {
    if (!isRecord(workspaceWrite)) return no("config/read returned an unrecognized sandbox_workspace_write");
    if (workspaceWrite.network_access === true) return no("network access is already on");
    if (workspaceWrite.network_access != null && workspaceWrite.network_access !== false) {
      return no("config/read returned an unrecognized network_access value");
    }
  }
  const restriction = requirementRestriction(requirementsRead);
  return restriction ? no(restriction) : { apply: true };
}

/** Why the requirements answer may restrict network inside workspace-write, or undefined when it can't. */
function requirementRestriction(requirementsRead: unknown): string | undefined {
  if (!isRecord(requirementsRead) || !("requirements" in requirementsRead)) {
    return "configRequirements/read returned an unrecognized shape";
  }
  const requirements = requirementsRead.requirements;
  if (requirements === null) return undefined;
  if (!isRecord(requirements)) return "configRequirements/read returned an unrecognized shape";
  for (const [key, value] of Object.entries(requirements)) {
    if (value == null || UNRELATED_REQUIREMENTS.has(key)) continue;
    // Local-session admission is separate from network access; only the documented true value is unrelated.
    if (key === "allowLocal" && value === true) continue;
    if (key === "allowedSandboxModes" && Array.isArray(value) && value.includes("workspace-write")) continue;
    return `a managed requirement (${key}) may restrict network access`;
  }
  return undefined;
}

/** #5016: the effective `sandbox_workspace_write` values from the same two answers (each false when no layer sets it), or
 *  undefined when the answers don't show them or a requirement could change them. */
export function configuredWorkspaceWrite(configRead: unknown, requirementsRead: unknown): CodexConfiguredWorkspaceWrite | undefined {
  if (!isRecord(configRead) || !isRecord(configRead.config) || requirementRestriction(requirementsRead) !== undefined) return undefined;
  const table = configRead.config.sandbox_workspace_write;
  if (table != null && !isRecord(table)) return undefined;
  const read = (key: keyof CodexConfiguredWorkspaceWrite): boolean | undefined => {
    const value = table?.[key];
    return value == null ? false : typeof value === "boolean" ? value : undefined;
  };
  const values = { network_access: read("network_access"), exclude_tmpdir_env_var: read("exclude_tmpdir_env_var"),
    exclude_slash_tmp: read("exclude_slash_tmp") };
  return Object.values(values).every((value) => value !== undefined) ? values as CodexConfiguredWorkspaceWrite : undefined;
}

/** Whether a launch is the plain `-s workspace-write` floor, the only launch whose network choice the reader decides:
 *  a named profile, YOLO, full bypass and every permission envelope (which sends -a) are not. */
export function codexNetworkDefaultApplies(appliedLaunch: AppliedLaunchObservation): boolean {
  return appliedLaunch.state === "observed" && appliedLaunch.value === "workspace-write" && appliedLaunch.approvalPolicy == null;
}

/**
 * The segment a launch inserts right after its posture flag: the override when the reader applies
 * it, otherwise "". Only the plain `-s workspace-write` floor is read; a named profile, YOLO or full
 * bypass launch is left exactly as it was, and so is any launch without a reader.
 */
export async function codexNetworkDefaultArg(
  read: CodexNetworkDefaultReader | undefined,
  appliedLaunch: AppliedLaunchObservation,
  cwd: string,
  session: string,
  guidance?: CodexGuidanceObservation,
  codexHome?: string,
): Promise<string> {
  if (!read || !codexNetworkDefaultApplies(appliedLaunch)) {
    return "";
  }
  let result: CodexNetworkDefault;
  try {
    result = guidance ? await read(cwd, codexHome, guidance) : codexHome ? await read(cwd, codexHome) : await read(cwd);
  } catch (error) {
    const reason = `the reader failed: ${firstLine(error)}`;
    result = { ...no(reason), elapsedMs: 0 };
    if (guidance) guidance.configuration = { reason };
  }
  console.log(`[openrig] codex network default for ${session}: ${result.apply ? "applied" : `not applied (${result.reason})`}, ${result.elapsedMs} ms`);
  return result.apply ? ` -c ${shellQuote(CODEX_NETWORK_DEFAULT_OVERRIDE)}` : "";
}

export interface CodexNetworkReaderOptions {
  /** The PATH the seat's launch command runs with. */
  launchPath?: string;
  /** The HOME and CODEX_HOME the seat's session gets. */
  home?: string;
  codexHome?: string;
  /** Answers must arrive within this; then stdin EOF, and TERM/KILL of the reader's process group. */
  deadlineMs?: number;
  graceMs?: number;
  /** Largest stdout the reader buffers. */
  maxOutputBytes?: number;
}

export const CODEX_NETWORK_READER_DEADLINE_MS = 4_000;

/** The production reader: asynchronous, so the daemon keeps serving while Codex starts. */
export function codexNetworkDefaultReader(options: CodexNetworkReaderOptions = {}): CodexNetworkDefaultReader {
  return async (cwd, seatHome, guidance) => {
    const started = performance.now();
    const result = await readCodexConfiguration({ ...options, cwd, codexHome: seatHome ?? options.codexHome,
      args: ["-c", 'sandbox_mode="workspace-write"', "-c", "features.plugins=false", "-c", "features.apps=false"] });
    const decision = result.ok ? decideCodexNetworkDefault(result.configRead, result.requirementsRead) : no(result.reason);
    if (guidance) guidance.configuration = result.ok ? codexGuidanceSettings(result.configRead) : { reason: result.reason };
    const configured = result.ok ? configuredWorkspaceWrite(result.configRead, result.requirementsRead) : undefined;
    return { ...decision, elapsedMs: Math.round(performance.now() - started), ...(configured ? { configuredWorkspaceWrite: configured } : {}) };
  };
}

export type CodexConfigurationRead = { ok: true; configRead: unknown; requirementsRead: unknown } | { ok: false; reason: string };
const unread = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

/** A launch that wrote project guidance can reuse any existing response or read it once here. */
export async function readCodexGuidanceIfNeeded(
  guidance: CodexGuidanceObservation | undefined,
  options: CodexNetworkReaderOptions & { cwd: string },
): Promise<void> {
  if (!guidance?.written || guidance.configuration) return;
  try {
    const read = await readCodexConfiguration({ ...options, configurationOnly: true,
      args: ["-c", "features.plugins=false", "-c", "features.apps=false"] });
    guidance.configuration = read.ok ? codexGuidanceSettings(read.configRead) : { reason: read.reason };
  } catch (error) {
    guidance.configuration = { reason: `the reader failed: ${firstLine(error)}` };
  }
}

/** One native config read with the caller's launch overrides. No thread, turn or persistent server. */
export async function readCodexConfiguration(options: CodexNetworkReaderOptions & {
  cwd: string; args: readonly string[]; configurationOnly?: boolean;
}): Promise<CodexConfigurationRead> {
  const answers = await askCodexAppServer(options, [
    { method: "config/read", params: { includeLayers: true, cwd: options.cwd } },
    ...(options.configurationOnly ? [] : [{ method: "configRequirements/read", params: {} }]),
  ]);
  return answers.ok ? { ok: true, configRead: answers.results[0], requirementsRead: answers.results[1] } : answers;
}

/** The hooks a Codex started now in `cwd` would find, with Codex's own trust answer for each (`hooks/list`, #5208). It is a
 *  new process: it says nothing by itself about a Codex that is already running. */
export async function readCodexHookList(options: CodexNetworkReaderOptions & { cwd: string }): Promise<{ ok: true; list: unknown } | { ok: false; reason: string }> {
  const answers = await askCodexAppServer({ ...options, args: ["-c", "features.plugins=false", "-c", "features.apps=false"] },
    [{ method: "hooks/list", params: { cwds: [options.cwd] } }]);
  return answers.ok ? { ok: true, list: answers.results[0] } : answers;
}

type CodexAppServerRequest = { method: string; params: Record<string, unknown> };
type CodexAppServerAnswers = { ok: true; results: unknown[] } | { ok: false; reason: string };

/** Start one `codex app-server`, ask it `requests`, and stop it. */
async function askCodexAppServer(options: CodexNetworkReaderOptions & { cwd: string; args: readonly string[] }, requests: readonly CodexAppServerRequest[]): Promise<CodexAppServerAnswers> {
  const deadlineMs = options.deadlineMs ?? CODEX_NETWORK_READER_DEADLINE_MS;
  const graceMs = options.graceMs ?? 500;
  const maxOutputBytes = options.maxOutputBytes ?? 4 * 1024 * 1024;
  const { cwd, codexHome } = options;
  const env = {
    ...process.env,
    ...(options.launchPath ? { PATH: options.launchPath } : {}),
    ...(options.home ? { HOME: options.home } : {}),
    ...(codexHome ? { CODEX_HOME: codexHome } : {}),
  };
  // app-server serves stdio by default. The caller states the same permission overrides as its launch.
  const args = [...options.args, "app-server"];
  let child: ReturnType<typeof spawn>;
  try {
    // Its own process group, so cleanup reaches the reader's descendants and nothing else.
    const executable = resolveCodexCommand(env, cwd);
    child = (process.platform === "win32" ? spawnWindowsJobProcess : spawn)(executable.command, [...executable.prefix, ...args], { cwd, env, stdio: ["pipe", "pipe", "ignore"], detached: true });
  } catch (error) {
    return unread(`codex app-server could not start: ${firstLine(error)}`);
  }
  const decision = await converse(child, requests, deadlineMs, maxOutputBytes);
  await stopGroup(child, graceMs);
  return decision;
}

function converse(child: ReturnType<typeof spawn>, requests: readonly CodexAppServerRequest[], deadlineMs: number, maxOutputBytes: number): Promise<CodexAppServerAnswers> {
  return new Promise((resolve) => {
    const answers = new Map<number, Record<string, unknown>>();
    let buffered = "";
    let received = 0;
    let settled = false;
    const finish = (decision: CodexAppServerAnswers) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(decision);
    };
    const deadline = setTimeout(() => finish(unread(`codex app-server did not answer within ${deadlineMs} ms`)), deadlineMs);
    const send = (message: Record<string, unknown>) => {
      if (child.stdin?.writable) child.stdin.write(`${JSON.stringify(message)}\n`);
    };
    child.on("error", (error) => finish(unread(`codex app-server could not start: ${firstLine(error)}`)));
    child.on("exit", () => finish(unread("codex app-server exited before answering")));
    child.stdin?.on("error", () => finish(unread("codex app-server closed its input before answering")));
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      received += Buffer.byteLength(chunk);
      if (received > maxOutputBytes) return finish(unread("codex app-server answered with more output than expected"));
      buffered += chunk;
      let newline: number;
      while ((newline = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        if (!line) continue;
        let message: unknown;
        try { message = JSON.parse(line); } catch { continue; }
        // Only responses to our own requests: notifications and server requests carry a method.
        if (!isRecord(message) || typeof message.id !== "number" || "method" in message) continue;
        if (message.error !== undefined) return finish(unread(`codex app-server returned an error for request ${message.id}`));
        if (message.id === 1) {
          send({ method: "initialized", params: {} });
          requests.forEach((request, index) => send({ id: index + 2, ...request }));
          continue;
        }
        answers.set(message.id, message);
        if (requests.every((_, index) => answers.has(index + 2))) {
          return finish({ ok: true, results: requests.map((_, index) => answers.get(index + 2)?.result) });
        }
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "openrig_network_default", version: "1.0.0" }, capabilities: { experimentalApi: true } } });
  });
}

/** stdin EOF first; then TERM, then KILL, to the reader's own process group while any member remains. */
export async function stopGroup(child: ReturnType<typeof spawn>, graceMs: number): Promise<void> {
  child.stdin?.end();
  const pid = child.pid;
  if (pid === undefined) return;
  const reaped = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once("exit", () => resolve());
  });
  if (process.platform === "win32") {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([reaped, new Promise((resolve) => { timer = setTimeout(resolve, graceMs); })]);
    clearTimeout(timer);
    await killWindowsChildTree(child);
    await Promise.race([reaped, new Promise((resolve) => { timer = setTimeout(resolve, graceMs); })]);
    clearTimeout(timer);
    return;
  }
  for (const signal of [null, "SIGTERM", "SIGKILL"] as const) {
    if (signal) {
      try { process.kill(-pid, signal); } catch { break; }
    }
    if (await groupGone(pid, graceMs)) break;
  }
  // A dead reader leaves its group before Node reaps it; wait, bounded, for the reap too.
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([reaped, new Promise((resolve) => { timer = setTimeout(resolve, graceMs); })]);
  clearTimeout(timer);
}

async function groupGone(pid: number, withinMs: number): Promise<boolean> {
  const until = performance.now() + withinMs;
  for (;;) {
    try { process.kill(-pid, 0); } catch { return true; }
    if (performance.now() >= until) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const firstLine = (error: unknown) => String(error instanceof Error ? error.message : error).split("\n")[0];
