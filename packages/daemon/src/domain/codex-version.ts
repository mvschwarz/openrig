import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { withoutTmuxCredentialEnv } from "../adapters/tmux-credential-env.js";
import { readPlatformEnv } from "./platform-env.js";
import {
  UnsupportedCodexEnvShebangError,
  launchExecutable,
  resolveCodexPosixArgv,
  resolveLaunchWrapperArgv,
  type SeatLaunchEnvironment,
} from "./seat-launch-environment.js";
import { ACCOUNT_HOME_PROVIDER_ENV } from "./seat-runtime-home.js";
import { prepareWindowsJobProcess } from "./windows-job-process.js";
import { resolveWindowsProviderCommand } from "./windows-provider-command.js";

const DEFAULT_VERSION_TIMEOUT_MS = 10_000;
const MAX_PROBE_OUTPUT_BYTES = 1024 * 1024;
const CODEX_VERSION_LINE_PATTERN = /^codex(?:-cli)?\s+v?(\d+\.\d+(?:\.\d+)?(?:[a-z]|-[0-9A-Za-z.-]+)?)(?:\s|$)/i;
const PROVIDER_CREDENTIAL_ENV = new Set<string>(ACCOUNT_HOME_PROVIDER_ENV);
const PROVIDER_CREDENTIAL_ENV_UPPER = new Set(ACCOUNT_HOME_PROVIDER_ENV.map((key) => key.toUpperCase()));

export interface CodexVersionProbeResult {
  value?: string;
  /** Raw trimmed stdout when `--version` exited 0 with unparseable output. */
  rawValue?: string;
  /** Reason the probe or parser could not determine a Codex version. */
  error?: string;
}

export interface CodexVersionQuery {
  cwd?: string;
  launchPath?: string;
  codexHome?: string;
  launchWrapper?: readonly string[];
  daemonCwd?: string;
  platform?: NodeJS.Platform;
  baseEnv?: Readonly<Record<string, string | undefined>>;
  timeoutMs?: number;
}

export type CodexVersionDetector = (query: CodexVersionQuery) => Promise<CodexVersionProbeResult>;

/** Whether `version` parses as a Codex semantic version string (major.minor). */
export function hasParseableCodexVersion(version?: string): boolean {
  if (!version) return false;
  return /^(\d+)\.(\d+)/.test(version.trim());
}

/** The version a launch's binary reported, as the launch fact a printed recovery command reads to pick the same resume
 *  form (#5016). Nothing when the version wasn't read. */
export function codexLaunchVersionFact(version: CodexVersionProbeResult): { codexVersion?: string } {
  return hasParseableCodexVersion(version.value) ? { codexVersion: version.value!.trim() } : {};
}

/** The first 0.178.0 prerelease measured with the new resume (#5016): on Linux, 0.178.0-alpha.1 and alpha.4 accept --add-dir
 *  on resume and, with it left out, don't restore the saved folders; alpha.7 refuses it as 0.178.0 does. alpha.5 and
 *  alpha.6 weren't checked, so they keep --add-dir: a refusal is loud, a lost folder isn't. */
const FIRST_SAVED_ROOTS_0178_ALPHA = 7;

/** Codex 0.178.0 or later preserves saved workspace roots on resume and refuses `--add-dir` (and fork `network_access=true`).
 *  A prerelease of a later line (0.179.0-alpha.2, 0.180.0-alpha.8) counts as that line; a 0.178.0 prerelease counts only
 *  from 0.178.0-alpha.7 (see FIRST_SAVED_ROOTS_0178_ALPHA and codexPrereleaseNote). */
export function codexResumeKeepsSavedRoots(version?: string): boolean {
  if (!version) return false;
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?(.*)$/.exec(version.trim());
  if (!match) return false;
  const major = parseInt(match[1]!, 10);
  const minor = parseInt(match[2]!, 10);
  if (major > 0 || minor > 178) return true;
  if (minor < 178) return false;
  const patch = match[3] === undefined ? 0 : parseInt(match[3], 10);
  const suffix = match[4] ?? "";
  if (patch > 0 || !suffix) return true;
  const alpha = /^-alpha\.(\d+)(?:\.|$)/.exec(suffix);
  return alpha !== null && parseInt(alpha[1]!, 10) >= FIRST_SAVED_ROOTS_0178_ALPHA;
}

/** The launch note for a prerelease Codex (0.178.0-alpha.2, or a letter suffix such as 0.178.0a), judged by major.minor
 *  alone; only released versions were checked. Undefined for a release or an unparsed version. */
export function codexPrereleaseNote(action: "resume" | "fork", version?: string): string | undefined {
  const match = version ? /^(\d+)\.(\d+)(?:\.\d+)?(?:[a-z]|-[0-9A-Za-z.-]+)$/i.exec(version.trim()) : null;
  if (!match) return undefined;
  const line = `${match[1]}.${match[2]}`;
  if (!codexResumeKeepsSavedRoots(version)) {
    return `Codex ${version!.trim()} is a prerelease that OpenRig treats as older than 0.178.0, so it kept --add-dir on ${action}. Released Codex 0.178.0 and later refuse --add-dir there, and so do some 0.178.0 prereleases; if Codex refuses this ${action}, use a released Codex.`;
  }
  return `Codex ${version!.trim()} is a prerelease, so OpenRig treated it as ${line} and left out --add-dir on ${action}. Released Codex 0.178.0 and later refuse --add-dir there and restore the folders the conversation saved; a prerelease may do neither. If Codex refuses this ${action}, or the resumed seat can't write in a folder it had, use a released Codex.`;
}

function parseCodexVersionOutput(output: string): { version?: string; rawValue?: string } {
  const trimmed = output.trim();
  if (!trimmed) return {};
  const versions = new Set<string>();
  for (const line of trimmed.split(/\r?\n/)) {
    const match = CODEX_VERSION_LINE_PATTERN.exec(line.trim());
    if (match?.[1]) versions.add(match[1]);
  }
  if (versions.size === 1) return { version: [...versions][0] };
  return { rawValue: trimmed };
}

/** Build the scrubbed environment for probing `codex --version`, matching `codexPluginChildEnv` and isolated-account credential boundaries. */
export function buildProbeEnv(
  baseEnv: Readonly<Record<string, string | undefined>> | undefined,
  searchPath: string | undefined,
  codexHome: string | undefined,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const merged: Record<string, string | undefined> = { ...process.env };
  if (baseEnv) {
    for (const [key, value] of Object.entries(baseEnv)) {
      if (value !== undefined) merged[key] = value;
    }
  }
  const env: NodeJS.ProcessEnv = { ...withoutTmuxCredentialEnv(merged) };
  for (const key of Object.keys(env)) {
    if (platform === "win32" ? PROVIDER_CREDENTIAL_ENV_UPPER.has(key.toUpperCase()) : PROVIDER_CREDENTIAL_ENV.has(key)) {
      delete env[key];
    }
  }
  if (searchPath !== undefined) {
    if (platform === "win32") {
      for (const key of Object.keys(env)) {
        if (key.toUpperCase() === "PATH") delete env[key];
      }
    }
    env.PATH = searchPath;
  }
  if (codexHome) env.CODEX_HOME = codexHome;
  return env;
}

function resolveSeatCodexArgv(query: CodexVersionQuery): {
  file: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
} {
  const platform = query.platform ?? process.platform;
  const daemonCwd = query.daemonCwd ?? process.cwd();
  const cwd = query.cwd ?? daemonCwd;
  const searchPath = query.launchPath ?? readPlatformEnv(query.baseEnv ?? process.env, "PATH", platform) ?? "";
  const env = buildProbeEnv(query.baseEnv, searchPath, query.codexHome, platform);

  let codexArgv: string[];
  if (platform === "win32") {
    const selected = resolveWindowsProviderCommand("codex", env, cwd, platform);
    codexArgv = [selected.command, ...selected.prefix];
  } else {
    if (!searchPath) throw new Error("Seat launch requires codex on the daemon launch PATH.");
    try {
      codexArgv = resolveCodexPosixArgv(searchPath, cwd);
    } catch (error) {
      if (
        error instanceof UnsupportedCodexEnvShebangError
        && !query.launchWrapper?.length
      ) {
        codexArgv = [launchExecutable("codex", searchPath, cwd, false)];
      } else {
        throw error;
      }
    }
  }

  const wrapperArgv = query.launchWrapper?.length
    ? resolveLaunchWrapperArgv(query.launchWrapper, searchPath, daemonCwd, platform)
    : [];
  const fullArgv = [...wrapperArgv, ...codexArgv, "--version"];
  return { file: fullArgv[0]!, args: fullArgv.slice(1), cwd, env };
}

/** On POSIX the probe's command runs under this shell, which stays in the probe's process group after the command ends: it
 *  reports the command's exit status on descriptor 3, then waits on its input until the probe ends the group. So the probe's
 *  own child still holds the group's id whenever the probe signals it, and a background helper the command left in the group
 *  ends with it (#5016). */
const PROBE_GROUP_HOLDER = '"$@" </dev/null 3>&-; status=$?; printf \'%s\\n\' "$status" >&3; read -r held || :; exit "$status"';

/**
 * Probe the Codex binary's version using the same binary, wrapper, PATH, CODEX_HOME, and cwd
 * resolution as the seat's launch (#5016).
 */
export async function probeCodexVersion(query: CodexVersionQuery): Promise<CodexVersionProbeResult> {
  const timeoutMs = query.timeoutMs ?? DEFAULT_VERSION_TIMEOUT_MS;
  let resolved: ReturnType<typeof resolveSeatCodexArgv>;
  try {
    resolved = resolveSeatCodexArgv(query);
  } catch (error) {
    return { error: firstLine(error) };
  }

  const { file, args, cwd, env } = resolved;
  const platform = query.platform ?? process.platform;
  let job: ReturnType<typeof prepareWindowsJobProcess> | undefined;
  try {
    if (platform === "win32") job = prepareWindowsJobProcess(file, args, { cwd, env });
  } catch (error) {
    return { error: firstLine(error) };
  }

  let deadline: ReturnType<typeof setTimeout> | undefined;
  let posixPid: number | undefined;
  let timedOut = false;
  let closed = false;
  // Whether the group's id may no longer be this probe's: set once the probe's own child is reaped (its `exit`), and by the
  // probe's one signal, which ends that child. No signal goes after it.
  let groupReleased = false;
  const killPosixGroup = () => {
    if (platform === "win32" || posixPid === undefined || groupReleased) return;
    groupReleased = true;
    try { process.kill(-posixPid, "SIGKILL"); } catch { /* already exited */ }
  };
  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      let settled = false;
      const finishResolve = (out: string) => {
        if (settled) return;
        settled = true;
        resolve(out);
      };
      const finishReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      deadline = setTimeout(() => {
        timedOut = true;
        killPosixGroup();
        finishReject(new Error(`codex --version timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      if (platform === "win32") {
        const child = execFile(
          job?.file ?? file,
          job?.args ?? args,
          {
            env,
            cwd,
            ...job?.options,
            timeout: timeoutMs,
            killSignal: "SIGKILL",
            windowsHide: true,
            encoding: "utf-8",
            maxBuffer: MAX_PROBE_OUTPUT_BYTES,
          },
          (error, out) => {
            closed = true;
            const missingCwd = ((error as NodeJS.ErrnoException | null)?.code === "ENOENT" || /\bENOENT\b/.test(String(error?.message)))
              && !existsSync(cwd);
            if (error) {
              finishReject(
                error.killed
                  ? new Error(`codex --version timed out after ${timeoutMs} ms`)
                  : missingCwd
                    ? new Error(`the seat's working directory ${cwd} doesn't exist`)
                    : error,
              );
            } else {
              finishResolve(String(out ?? ""));
            }
          },
        );
        child?.once("close", () => {
          closed = true;
          job?.dispose();
        });
        return;
      }

      const child = spawn("/bin/sh", ["-c", PROBE_GROUP_HOLDER, "sh", file, ...args], {
        env,
        cwd,
        stdio: ["pipe", "pipe", "pipe", "pipe"],
        detached: true,
        windowsHide: true,
      });
      posixPid = child.pid;
      child.once("exit", () => { groupReleased = true; });
      // The command has ended when the holder reports its status: end the group now, while the holder still holds its id.
      let exitStatus: number | undefined;
      let statusText = "";
      const statusPipe = child.stdio[3] as import("node:stream").Readable | null;
      statusPipe?.setEncoding("utf8");
      statusPipe?.on("data", (chunk: string) => {
        statusText += chunk;
        if (exitStatus !== undefined || !statusText.includes("\n")) return;
        const parsed = Number.parseInt(statusText, 10);
        exitStatus = Number.isInteger(parsed) ? parsed : -1;
        killPosixGroup();
      });
      let stdoutText = "";
      let stderrText = "";
      let outputBytes = 0;
      const appendChunk = (chunk: string, isStdout: boolean) => {
        outputBytes += Buffer.byteLength(chunk);
        if (outputBytes > MAX_PROBE_OUTPUT_BYTES) {
          killPosixGroup();
          finishReject(new Error("codex --version output exceeded maxBuffer"));
          return;
        }
        if (isStdout) stdoutText += chunk;
        else stderrText += chunk;
      };
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => appendChunk(chunk, true));
      child.stderr?.on("data", (chunk: string) => appendChunk(chunk, false));
      child.once("error", (error) => {
        closed = true;
        killPosixGroup();
        const missingCwd = ((error as NodeJS.ErrnoException).code === "ENOENT" || /\bENOENT\b/.test(String(error.message)))
          && !existsSync(cwd);
        finishReject(missingCwd ? new Error(`the seat's working directory ${cwd} doesn't exist`) : error);
      });
      child.once("close", (code, signal) => {
        closed = true;
        groupReleased = true;
        if (timedOut) return;
        // The command's own exit status, as the holder reported it; the holder itself ends by the probe's signal.
        const status = exitStatus ?? (signal === null ? code : null);
        if (status === 0) {
          finishResolve(stdoutText);
          return;
        }
        const detail = [stderrText.trim(), stdoutText.trim()].filter(Boolean).join("\n");
        finishReject(new Error(
          `codex --version failed (${status !== null ? `exit ${status}` : `signal ${signal}`})${detail ? `: ${detail}` : ""}`,
        ));
      });
    });
    const parsed = parseCodexVersionOutput(stdout);
    if (parsed.version) return { value: parsed.version };
    return {
      ...(parsed.rawValue ? { rawValue: parsed.rawValue } : {}),
      error: parsed.rawValue
        ? `codex --version printed unparseable output (${parsed.rawValue.slice(0, 80)})`
        : "codex --version printed no version",
    };
  } catch (error) {
    return { error: firstLine(error) };
  } finally {
    clearTimeout(deadline);
    if (timedOut || !closed) killPosixGroup();
    job?.dispose();
  }
}

/**
 * Build a seat-scoped Codex version detector that deduplicates concurrent in-flight probes for
 * the exact same resolved binary, wrapper, PATH, CODEX_HOME, and cwd without keeping stale cross-launch cache.
 */
export function createCodexVersionDetector(defaults: {
  seatLaunchEnvironment?: SeatLaunchEnvironment;
  launchPath?: string;
  codexHome?: string;
  timeoutMs?: number;
} = {}): CodexVersionDetector {
  const inFlight = new Map<string, Promise<CodexVersionProbeResult>>();
  return (query) => {
    const ctx = defaults.seatLaunchEnvironment?.codexProbeContext?.();
    const merged: CodexVersionQuery = {
      ...query,
      launchPath: ctx?.searchPath ?? query.launchPath ?? defaults.launchPath,
      codexHome: query.codexHome ?? ctx?.codexHome ?? defaults.codexHome,
      daemonCwd: query.daemonCwd ?? ctx?.daemonCwd,
      platform: query.platform ?? ctx?.platform,
      baseEnv: query.baseEnv ?? ctx?.baseEnv,
      timeoutMs: query.timeoutMs ?? defaults.timeoutMs,
    };
    let key: string;
    try {
      const resolved = resolveSeatCodexArgv(merged);
      key = JSON.stringify([
        resolved.file,
        resolved.args,
        resolved.cwd,
        resolved.env.PATH ?? "",
        resolved.env.CODEX_HOME ?? "",
        resolved.env.HOME ?? "",
      ]);
    } catch {
      return probeCodexVersion(merged);
    }
    const existing = inFlight.get(key);
    if (existing) return existing;
    const pending = probeCodexVersion(merged).finally(() => {
      inFlight.delete(key);
    });
    inFlight.set(key, pending);
    return pending;
  };
}

/** Warning emitted when Codex version is unknown/unparseable and resume/fork keeps `--add-dir` (or fork network override). */
export function unknownCodexVersionAddDirWarning(
  action: "resume" | "fork",
  version: CodexVersionProbeResult,
  opts: { keptAddDirs?: boolean; keptNetworkArg?: boolean } = {},
): string | undefined {
  if (hasParseableCodexVersion(version.value)) return undefined;
  if (!opts.keptAddDirs && !opts.keptNetworkArg) return undefined;
  const raw = version.rawValue?.trim() || version.value?.trim();
  const detail = raw ? `"${raw}"` : version.error ? `unknown (${version.error})` : "unknown";
  const kept = opts.keptAddDirs && opts.keptNetworkArg
    ? "--add-dir and -c sandbox_workspace_write.network_access=true"
    : opts.keptNetworkArg
      ? "-c sandbox_workspace_write.network_access=true"
      : "--add-dir";
  const refused = action === "fork"
    ? "Codex 0.178.0 or later refuses --add-dir and -c sandbox_workspace_write.network_access=true on fork"
    : "Codex 0.178.0 or later refuses --add-dir on resume";
  return `OpenRig couldn't read this seat's Codex version (${detail}), so ${action} kept ${kept}; ${refused}.`;
}

function firstLine(error: unknown): string {
  return String(error instanceof Error ? error.message : error).split("\n")[0] ?? "unknown error";
}
