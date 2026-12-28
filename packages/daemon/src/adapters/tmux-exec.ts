import { exec, execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { getDefaultOpenRigPath } from "../openrig-compat.js";
import { FENCED_WRITE_COMMANDS, TMUX_DEADLINE_MARK, tmuxExecTimeoutMs } from "./tmux-diagnostics.js";
import { withoutTmuxCredentialEnv } from "./tmux-credential-env.js";
import type { ArgvExecFn, ExecFn } from "./tmux.js";
import { mayStartTmuxServer, reportTmuxServerLimit, startsServerOnly, TMUX_SERVER_LIMIT_PREFIX, TMUX_SERVER_NO_SESSION_BUS,
  tmuxServerStartCommand } from "../tmux-server-start.js";

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);
// exec's 1 MiB default holds about a dozen 1000-line panes; a batched capture chains 24 (#161). A bound, not an allocation.
export const TMUX_MAX_BUFFER = 64 * 1024 * 1024;
export { setTmuxExecTimeoutMs, TMUX_ANSWER_CHECK_MS, TMUX_EXEC_TIMEOUT_MS, tmuxAnswerCheckMs } from "./tmux-diagnostics.js";

// The first client seeds tmux's global environment. Seat credentials still arrive through
// the explicit per-session config channel, never through the daemon's ambient credentials.
function tmuxClientEnvironment(): NodeJS.ProcessEnv {
  return withoutTmuxCredentialEnv(process.env);
}

const tmuxExecOptions = () => ({ windowsHide: true, maxBuffer: TMUX_MAX_BUFFER, timeout: tmuxExecTimeoutMs(), killSignal: "SIGKILL" as const });

/**
 * Options for the shell executor that serves non-tmux callers (Compose lifecycle, checkpoints).
 * They keep the raised output bound, because Compose logs and checkpoint output legitimately
 * exceed exec's 1 MiB default, but they deliberately carry no deadline: a detached
 * `docker compose up` may pull images and wait for containers well past the tmux client's
 * 30-second budget, and killing it there would report a slow start as a failure.
 */
const shellExecOptions = () => ({ windowsHide: true, maxBuffer: TMUX_MAX_BUFFER });

/** Where the tmux command starts in a client's argv, past the binary and its server flags. */
function commandIndex(argv: readonly string[]): number {
  let command = 1;
  while (argv[command]?.startsWith("-")) command += ["-L", "-S", "-f", "-c", "-T"].includes(argv[command]!) ? 2 : 1;
  return command;
}

function warnTmuxDeadline(err: unknown, started: number, argv: string[], timeoutMs = tmuxExecTimeoutMs()): void {
  const failure = err as { killed?: boolean; signal?: string } | null;
  if (!failure?.killed || failure.signal !== "SIGKILL" || performance.now() - started < timeoutMs) return;
  // Marked for callers (isTmuxDeadlineError): tmux didn't answer this client within its deadline.
  if (err && typeof err === "object") Object.assign(err, { [TMUX_DEADLINE_MARK]: timeoutMs });
  // A call with its own shorter deadline is a deliberate quick check; its caller reports what it found.
  if (timeoutMs < tmuxExecTimeoutMs()) return;
  const command = commandIndex(argv);
  const paneTarget = argv.indexOf("-t", command + 1);
  const sessionTarget = ["new-session", "detach-client"].includes(argv[command] ?? "") ? argv.indexOf("-s", command + 1) : -1;
  const target = paneTarget >= 0 ? paneTarget : sessionTarget;
  // Name the operation and target, never payloads, environment values or whole command lines.
  console.warn("[tmux] execution deadline exceeded; client killed", {
    command: argv[command] ?? argv[0], target: target < 0 ? "(server)" : argv[target + 1] ?? "(unknown)", timeoutMs: tmuxExecTimeoutMs(),
  });
  if (err instanceof Error) err.message = `tmux did not answer within ${tmuxExecTimeoutMs() / 1000} s and its client was ended; the write may still have happened. Check with rig capture before resending.\n` + err.message;
}

const WRITE_FENCE_NAME = "openrig-write-fence";

/** The small file a fenced write's client reads for tmux (in the OpenRig home's `run/tmux-staging`, mode 0600), made
 *  when missing. Null when it can't be made: the write then goes unfenced, as it did before the fence. */
function writeFenceFile(): string | null {
  const path = resolve(getDefaultOpenRigPath(join("run", "tmux-staging", WRITE_FENCE_NAME)));
  try {
    if (statSync(path).isFile()) return path;
  } catch { /* missing: made below */ }
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, "fence\n", { mode: 0o600 });
    return path;
  } catch {
    return null;
  }
}

/**
 * A paste or key write that runs only while the client sending it is alive. tmux (3.1 and later) has a command client
 * read a load-buffer file for the server, so a chain that starts with one stops there when that client is gone. A
 * client killed at its deadline while the server didn't answer has already written its command into the server's
 * socket, and the server runs it whenever it answers again: a paste the send reported failed, without the Enter it
 * never sent, or a key long after its moment. Fenced, the server stops that chain at the load-buffer once the client is
 * gone, so the write doesn't run late (shown on Linux tmux 3.6). It isn't the only safeguard: a client that had already
 * answered the server's read before it was ended may have left that answer queued, so for a typed Claude Code or Codex
 * message the next send still reads the box before it types. Where tmux reads the file itself (before 3.1) the fence is
 * a no-op, and a paste or key write that control mode (OPENRIG_TMUX_CONTROL=1) routes to its control client never comes
 * here: those writes behave as they did without it. Windows (psmux) is unchanged.
 */
function fencedWrite(argv: string[]): string[] {
  if (process.platform === "win32") return argv;
  const at = commandIndex(argv);
  if (!FENCED_WRITE_COMMANDS.has(argv[at] ?? "")) return argv;
  const fence = writeFenceFile();
  if (!fence) return argv;
  const buffer = `openrig_fence_${process.pid}_${randomUUID().replace(/-/g, "")}`;
  return [...argv.slice(0, at), "load-buffer", "-b", buffer, fence, ";", "delete-buffer", "-b", buffer, ";", ...argv.slice(at)];
}

/** A failed fenced write's error names the write it was asked for, as an unfenced or control-mode write's does: the fence's
 *  buffer steps (its buffer name, the fence file's path) are OpenRig's own and say nothing to the caller. tmux's own
 *  output (execStderr) is kept as it is. */
function withoutFence(err: unknown, sent: readonly string[], asked: readonly string[]): void {
  if (sent === asked || !(err instanceof Error)) return;
  const at = commandIndex(asked);
  const steps = `${sent.slice(at, at + sent.length - asked.length).join(" ")} `;
  err.message = err.message.replace(steps, "");
  const failed = err as { cmd?: unknown };
  if (typeof failed.cmd === "string") failed.cmd = failed.cmd.replace(steps, "");
}

/**
 * The first regular executable `name` on `pathEnv`, in execvp order. Null when there is none, or when an
 * entry before it is relative or empty: those depend on the cwd, so the bare name is left to the shell.
 */
export function resolveOnPath(name: string, pathEnv: string | undefined): string | null {
  for (const dir of (pathEnv ?? "").split(":")) {
    if (!isAbsolute(dir)) return null;
    const candidate = join(dir, name);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch { /* not here: the next entry */ }
  }
  return null;
}

// Looked up once per PATH value: a tmux installed earlier on PATH later is seen after a daemon restart.
let resolved: { name: string; pathEnv: string | undefined; file: string | null } | undefined;
function resolvedOnPath(name: string): string | null {
  const pathEnv = process.env.PATH;
  if (resolved?.name !== name || resolved.pathEnv !== pathEnv) resolved = { name, pathEnv, file: resolveOnPath(name, pathEnv) };
  return resolved.file;
}

/** The file could not be started at all (missing, not executable, a missing interpreter, no `#!` line): nothing ran. */
function isSpawnError(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.syscall?.startsWith("spawn") === true;
}

function extractExecOutput(err: unknown): string {
  if (!err || typeof err !== "object") return "";
  const stdout = typeof (err as { stdout?: unknown }).stdout === "string"
    ? (err as { stdout: string }).stdout.trim()
    : "";
  const stderr = typeof (err as { stderr?: unknown }).stderr === "string"
    ? (err as { stderr: string }).stderr.trim()
    : "";
  return [stdout, stderr].filter(Boolean).join("\n");
}

/** The exec error with its output appended for a human reader, and tmux's own stderr kept apart as `execStderr`: a
 *  chained capture prints the earlier panes to stdout before it fails, and that pane text must not classify it. */
function withExecOutput(err: unknown): unknown {
  if (!(err instanceof Error)) return err;
  const output = extractExecOutput(err);
  const thrown = output && !err.message.includes(output) ? new Error(`${err.message}\n${output}`) : err;
  const deadline = (err as unknown as Record<string, unknown>)[TMUX_DEADLINE_MARK];
  if (thrown !== err && deadline !== undefined) Object.assign(thrown, { [TMUX_DEADLINE_MARK]: deadline });
  const stderr = (err as { stderr?: unknown }).stderr;
  return typeof stderr === "string" ? Object.assign(thrown, { execStderr: stderr }) : thrown;
}

/**
 * Production ExecFn for TmuxAdapter.
 * Wraps child_process.exec (shell command string) and returns stdout.
 */
export const execCommand: ExecFn = async (cmd, options): Promise<string> => {
  const isTmux = /^tmux(?:\s|$)/.test(cmd);
  try {
    const { stdout, stderr } = await execAsync(tmuxStartShell(cmd), {
      ...(isTmux ? tmuxExecOptions() : shellExecOptions()),
      ...(!isTmux && options ? { timeout: options.timeoutMs, killSignal: "SIGKILL" as const } : {}),
      env: isTmux ? tmuxClientEnvironment() : process.env,
    });
    reportTmuxServerLimit(stderr);
    return stdout;
  } catch (err) {
    reportTmuxServerLimit((err as { stderr?: unknown }).stderr);
    throw withExecOutput(err);
  }
};

/**
 * Shell executor for callers whose command strings are not tmux clients (Compose lifecycle,
 * checkpoints). Unlike execCommand it never applies the tmux deadline, so a checkpoint command
 * that happens to start with `tmux` still runs past the tmux client's 30-second budget. The
 * tmux credential filter stays tied to the command prefix, not to the deadline, so such a
 * command still sees the filtered environment it had before. A caller's own deadline
 * (options.timeoutMs) still applies to a command that isn't a tmux client.
 */
export const execShellCommand: ExecFn = async (cmd, options): Promise<string> => {
  const isTmux = /^tmux(?:\s|$)/.test(cmd);
  try {
    const { stdout, stderr } = await execAsync(isTmux ? tmuxStartShell(cmd) : cmd, {
      ...shellExecOptions(),
      ...(!isTmux && options ? { timeout: options.timeoutMs, killSignal: "SIGKILL" as const } : {}),
      env: isTmux ? tmuxClientEnvironment() : process.env,
    });
    reportTmuxServerLimit(stderr);
    return stdout;
  } catch (err) {
    reportTmuxServerLimit((err as { stderr?: unknown }).stderr);
    throw withExecOutput(err);
  }
};

function tmuxStartShell(cmd: string, replaceShell = false): string {
  const creating = process.platform !== "win32" && /^tmux\s/.test(cmd)
    && /(?:^|\s)(?:new-session|start-server|attach-session|-D)(?:\s|$)/.test(cmd.replaceAll("'", ""))
    ? TMUX_SERVER_LIMIT_PREFIX : "";
  // #3253: the server a bare `tmux -D` start makes gets no session bus (Linux, where tmux may be built with systemd).
  const noBus = process.platform === "linux" && replaceShell && startsServerOnly(cmd) ? TMUX_SERVER_NO_SESSION_BUS : "";
  return creating + noBus + (replaceShell && /^tmux\s/.test(cmd) ? `exec ${cmd}` : cmd);
}

/** Replace the shell only for tmux clients; other adapter commands keep shell builtins such as kill. */
export const execTmuxCommand: ExecFn = async (cmd, options): Promise<string> => {
  const started = performance.now();
  const ownDeadline = !/^tmux(?:\s|$)/.test(cmd) ? options?.timeoutMs : undefined;
  try {
    const result = await execFileAsync("/bin/sh", ["-c", tmuxStartShell(cmd, true)], { ...tmuxExecOptions(),
      ...(ownDeadline !== undefined ? { timeout: ownDeadline } : {}), env: tmuxClientEnvironment() });
    reportTmuxServerLimit(result.stderr);
    return result.stdout;
  } catch (err) {
    reportTmuxServerLimit((err as { stderr?: unknown }).stderr);
    // Tokens are diagnostic labels only; the command is executed by the shell without rewriting its arguments.
    const labels = (cmd.match(/'[^']*'|"[^"]*"|\S+/g) ?? []).map(word => word.replace(/^(['"])(.*)\1$/, "$2"));
    if (ownDeadline === undefined) warnTmuxDeadline(err, started, labels);
    throw withExecOutput(err);
  }
};

/**
 * Production ArgvExecFn for TmuxAdapter.
 * Ordinary commands run directly via execFile. Server-creating POSIX commands
 * use a child shell to raise only their inherited soft file limit, then exec the
 * unchanged argv. Other POSIX commands use a resolved path to avoid libuv's
 * repeated PATH spawns on the event loop. Windows keeps the psmux alias on PATH.
 */
export const execArgvCommand: ArgvExecFn = async (asked, options): Promise<string> => {
  const argv = fencedWrite(asked);
  const [bin, ...args] = argv;
  if (!bin) throw new Error("execArgvCommand: empty argv");
  const started = performance.now();
  // Nothing ran when no file was found: a shell also finds tmux through an entry the lookup skips, such as a literal
  // `~/bin`, and reports a missing one as the shell transport does.
  let env: NodeJS.ProcessEnv = tmuxClientEnvironment();
  if (options?.env) {
    env={...env};
    for (const [key,value] of Object.entries(options.env)) {
      if (!key || /[=\0]/.test(key) || value?.includes("\0")) throw new Error("Invalid process environment entry");
      if (process.platform === "win32") for (const old of Object.keys(env)) if(old.toUpperCase()===key.toUpperCase())delete env[old];
      if(value===undefined)delete env[key];else env[key]=value;
    }
  }
  const opts: ReturnType<typeof tmuxExecOptions> & { env: NodeJS.ProcessEnv; signal?: AbortSignal } = { ...tmuxExecOptions(), env };
  if (options?.timeoutMs !== undefined) opts.timeout = Math.max(1, Math.min(opts.timeout, options.timeoutMs));
  // Ended early by its caller (the adapter's quick check got no answer): killed with the deadline's signal.
  if (options?.signal) opts.signal = options.signal;
  const run = async (file: string | null) => {
    const command = process.platform === "win32" ? { file: file ?? bin, args } : tmuxServerStartCommand(mayStartTmuxServer(args) ? bin : file ?? bin, args);
    const result = command.file !== "/bin/sh" && !file
      ? await execFileAsync("/bin/sh", ["-c", 'exec "$0" "$@"', bin, ...args], opts)
      : await execFileAsync(command.file, command.args, opts);
    reportTmuxServerLimit(result.stderr);
    return result;
  };
  try {
    if (process.platform === "win32") return (await execFileAsync(bin, args, opts)).stdout;
    const file = resolvedOnPath(bin);
    try {
      return (await run(file)).stdout;
    } catch (err) {
      if (!file || !isSpawnError(err)) throw err;
      // Nothing ran, so the shell runs it once and reaches tmux as the shell transport does. The next call looks up again,
      // so a reinstalled tmux is started directly once it is back.
      resolved = undefined;
      return (await run(null)).stdout;
    }
  } catch (err) {
    reportTmuxServerLimit((err as { stderr?: unknown }).stderr);
    warnTmuxDeadline(err, started, asked, opts.timeout);
    withoutFence(err, argv, asked);
    throw withExecOutput(err);
  }
};
execArgvCommand.supportsEnvironment = true;

/**
 * Starts a long-lived tmux client (the daemon's control client, tmux-control.ts) as execArgvCommand starts tmux: the
 * file resolved on PATH, else, or when that file could not be started, `/bin/sh` once. Resolves once the process runs,
 * and rejects with the spawn error when even the shell could not start. POSIX only, as control mode is.
 */
export async function spawnTmuxClient(args: string[]): Promise<ChildProcessWithoutNullStreams> {
  const opts = { stdio: "pipe" as const, windowsHide: true, env: tmuxClientEnvironment() };
  const started = (file: string | null) => new Promise<ChildProcessWithoutNullStreams>((resolve, reject) => {
    const command = tmuxServerStartCommand(mayStartTmuxServer(args) ? "tmux" : file ?? "tmux", args);
    const child = command.file !== "/bin/sh" && !file
      ? spawn("/bin/sh", ["-c", 'exec "$0" "$@"', "tmux", ...args], opts) : spawn(command.file, command.args, opts);
    if (mayStartTmuxServer(args)) {
      let notice = "";
      child.stderr.on("data", data => {
        notice = (notice + String(data)).slice(-512);
        reportTmuxServerLimit(notice);
      });
    }
    child.once("error", reject);
    child.once("spawn", () => {
      child.off("error", reject);
      resolve(child);
    });
  });
  const file = resolvedOnPath("tmux");
  try {
    return await started(file);
  } catch (err) {
    if (!file || !isSpawnError(err)) throw err;
    // Nothing ran: the next start looks tmux up again.
    resolved = undefined;
    return started(null);
  }
}
