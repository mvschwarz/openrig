import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { withoutTmuxCredentialEnv } from "../adapters/tmux-credential-env.js";
import { readPlatformEnv } from "./platform-env.js";
import {
  launchExecutable,
  resolveCodexPosixArgv,
  resolveLaunchWrapperArgv,
  type SeatLaunchEnvironment,
} from "./seat-launch-environment.js";
import { prepareWindowsJobProcess } from "./windows-job-process.js";
import { resolveWindowsProviderCommand } from "./windows-provider-command.js";

const DEFAULT_VERSION_TIMEOUT_MS = 10_000;
const VERSION_PATTERN = /(\d+\.\d+(?:\.\d+)?(?:[a-z])?)/;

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

/** Codex 0.178.0 or later preserves saved workspace roots on resume and refuses `--add-dir` (and fork `network_access=true`). */
export function codexResumeKeepsSavedRoots(version?: string): boolean {
  if (!version) return false;
  const match = /^(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return false;
  return parseInt(match[1]!, 10) > 0 || parseInt(match[2]!, 10) >= 178;
}

function parseCodexVersionOutput(output: string): { version?: string; rawValue?: string } {
  const trimmed = output.trim();
  if (!trimmed) return {};
  const match = VERSION_PATTERN.exec(trimmed);
  return match ? { version: match[1] } : { rawValue: trimmed };
}

/** Build the scrubbed environment for probing `codex --version`, matching `codexPluginChildEnv` credential boundaries. */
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
        error instanceof Error
        && error.message === "Unsupported env shebang"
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
  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      deadline = setTimeout(() => reject(new Error(`codex --version timed out after ${timeoutMs} ms`)), timeoutMs);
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
          maxBuffer: 1024 * 1024,
        },
        (error, out) => {
          const missingCwd = ((error as NodeJS.ErrnoException | null)?.code === "ENOENT" || /\bENOENT\b/.test(String(error?.message)))
            && !existsSync(cwd);
          if (error) {
            reject(
              error.killed
                ? new Error(`codex --version timed out after ${timeoutMs} ms`)
                : missingCwd
                  ? new Error(`the seat's working directory ${cwd} doesn't exist`)
                  : error,
            );
          } else {
            resolve(String(out ?? ""));
          }
        },
      );
      child?.once("close", () => job?.dispose());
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
