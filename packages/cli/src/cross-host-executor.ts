import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { HostEntry } from "./host-registry.js";

/**
 * Structured result of a cross-host command. Distinguishes SSH-layer failures
 * (couldn't reach the remote shell) from remote-command failures (reached the
 * remote shell, but the command itself returned non-zero). This distinction
 * is load-bearing: collapsing both into "failed" hides the operational
 * difference between "fix your SSH" and "fix your remote rig daemon."
 */
export type CrossHostResult =
  | { ok: true; failedStep: "none"; stdout: string; stderr: string; remoteExitCode: 0 }
  | { ok: false; failedStep: "ssh-unreachable"; sshStderr: string }
  | { ok: false; failedStep: "permission-gate"; sshStderr: string; hint?: string }
  | { ok: false; failedStep: "remote-daemon-unreachable"; stdout: string; stderr: string; remoteExitCode: number }
  | { ok: false; failedStep: "remote-command-failed"; stdout: string; stderr: string; remoteExitCode: number }
  // D13 — the remote shell could not RESOLVE the command (exit 127 / command not found):
  // its own step with a teaching hint, never a generic remote-command-failed.
  | { ok: false; failedStep: "remote-command-not-found"; stdout: string; stderr: string; remoteExitCode: number; hint: string };

export type { FailedStep } from "./cross-host-types.js";

/** #3269: how long an ssh process has to close after the timeoutMs SIGTERM before it gets SIGKILL. */
export const KILL_GRACE_MS = 2_000;

/**
 * Pluggable spawn function for testing. The default uses Node's
 * `child_process.spawn` directly. Tests inject a mock that returns a
 * controllable process-like object.
 */
export type SpawnFn = (
  command: string,
  args: readonly string[],
) => ChildProcess;

/** Set on a `rig send` the SSH relay runs on the seat's host for a caller on this one: that `rig send` tells its daemon the
 *  send came from another host, so the receipt printed back here offers no queue create made from here (routes/transport.ts). */
export const SEND_FROM_ANOTHER_HOST_ENV = "OPENRIG_SEND_FROM_ANOTHER_HOST";

/** Set on a `rig ps` the SSH relay runs on another host for `rig ps --host <id>` here: `<id>`, this caller's id for that host.
 *  A restart step the `rig ps --nodes` there gives (its lines and its JSON) then ends in `--host <id>`, so run here it
 *  reaches that host's daemon. */
export const VIA_HOST_ENV = "OPENRIG_VIA_HOST";

/** #5755: what a remote CLI reads to find its daemon besides its home: the address (OPENRIG_URL), the parts it builds one
 *  from (OPENRIG_PORT, OPENRIG_HOST), their legacy RIGGED_ names, and the headers file sent to that address. An ssh entry
 *  with a remote_home or remote_url unsets them all before its own settings, so the daemon is the one the entry selects. */
export const INHERITED_DAEMON_ADDRESS_ENV = [
  "OPENRIG_URL", "RIGGED_URL", "OPENRIG_PORT", "RIGGED_PORT", "OPENRIG_HOST", "RIGGED_HOST", "OPENRIG_HEADERS_FILE",
] as const;

/** #5755: what a remote CLI reads in place of its home's own state: the terminal credential (OPENRIG_TERMINAL_BEARER_TOKEN
 *  before the home's terminal-token file), the operator credential (OPENRIG_AUTH_BEARER_TOKEN before the terminal one) and
 *  the database (OPENRIG_DB and its legacy RIGGED_DB before the home's config and launch record; it holds the home's host
 *  id). An ssh entry with a remote_home unsets them too, so the selected home's own are read. With an address alone the home
 *  is still the login shell's, so they are kept. */
export const INHERITED_HOME_STATE_ENV = [
  "OPENRIG_TERMINAL_BEARER_TOKEN", "OPENRIG_AUTH_BEARER_TOKEN", "OPENRIG_DB", "RIGGED_DB",
] as const;

/** #5755: set to `1` on the remote `rig` command of an ssh entry that selects a home and no daemon address. The remote CLI
 *  then requires that home to name its own daemon and stops otherwise (selected-home.ts). An older remote CLI ignores it. */
export const REQUIRE_HOME_DAEMON_ENV = "OPENRIG_REQUIRE_HOME_DAEMON";

/** #5755: the remote CLI's host selection (host-selection.ts reads it before the home's config). An ssh entry with a
 *  remote_home or remote_url sets it to `local` there, so the command runs against the daemon the entry selects. */
const HOST_SELECTED_ENV = "OPENRIG_HOST_SELECTED";

export interface RunCrossHostCommandOpts {
  /** Optional stdin to write to the spawned ssh process (forwarded to remote stdin). */
  stdin?: string;
  /** Inject a non-default spawn function (used in tests). */
  spawn?: SpawnFn;
  /** Connect timeout in seconds for the underlying ssh invocation. Default: 10. */
  connectTimeoutSeconds?: number;
  /**
   * A2 (P23) HTTP/SSH origin parity: the ORIGIN's identity triple (member@rig@selfHostId), composed by
   * the caller from the seat env + this host's selfHostId (an upstream triple preserved verbatim, never
   * re-stamped). When present, it is prefixed as `OPENRIG_SESSION_NAME=<triple>` INSIDE the remote
   * `sh -lc` line so the remote's DaemonClient stamps the ORIGIN identity (matching A4's HTTP header) —
   * the SSH relay would otherwise resolve its OWN seat and degrade attribution. Absent ⇒ no prefix
   * (byte-unchanged). This is a DERIVED origin, never a caller-supplied identity claim.
   */
  originTriple?: string;
  /** #3269: stop the ssh process after this long and report `ssh-unreachable` (timed out), for a caller that must not
   *  wait on one host for ever. Absent: no limit beyond the connect timeout (unchanged). A remote command that changed
   *  something before the limit may still have done so. */
  timeoutMs?: number;
  /** A `rig send` relayed for a caller on this host: prefixed as `OPENRIG_SEND_FROM_ANOTHER_HOST=1` inside the remote
   *  `sh -lc` line, after any origin, so the remote CLI tells its daemon (see SEND_FROM_ANOTHER_HOST_ENV). Absent ⇒ no
   *  prefix. An older remote CLI ignores the variable. */
  fromAnotherHost?: boolean;
  /** `rig ps --host <id>`: the caller's id for this host, prefixed as `OPENRIG_VIA_HOST=<id>` inside the remote `sh -lc` line,
   *  after any other prefix (see VIA_HOST_ENV). Absent ⇒ no prefix. An older remote CLI ignores the variable. */
  viaHost?: string;
  /** #3628: each piece of the remote command's stdout as it arrives, for a command that waits (a sign-in shows its link
   *  and code while it waits). The whole stdout is still returned at the end. Absent ⇒ stdout is only returned. */
  onStdout?: (text: string) => void;
  /** Stops the ssh process (SIGTERM, then SIGKILL after KILL_GRACE_MS) when it aborts, for a caller that was itself
   *  interrupted: reported as `ssh-unreachable`, since the remote command may still be running. */
  signal?: AbortSignal;
}

/**
 * Run a remote rig command via single-hop ssh. Returns a structured result
 * that maps each failure mode named in the dossier to a distinct
 * `failedStep` value.
 *
 * Important: this function does NOT collapse remote `--verify` semantics into
 * the SSH exit code. Callers that pass `--verify` get the remote command's
 * stdout (containing `Verified: yes`/`no`) verbatim; the remote rig is
 * authoritative on verification. SSH success (exit 0) just means "we reached
 * the remote shell and it ran the command", not "the verify passed."
 */
export async function runCrossHostCommand(
  host: HostEntry,
  argv: readonly string[],
  opts: RunCrossHostCommandOpts = {},
): Promise<CrossHostResult> {
  if (host.transport !== "ssh") {
    return {
      ok: false,
      failedStep: "ssh-unreachable",
      sshStderr: `host '${host.id}': transport '${host.transport}' is not ssh; use HTTP transport for this host`,
    };
  }
  const sshHost = host;
  if (argv.length === 0) {
    return {
      ok: false,
      failedStep: "ssh-unreachable",
      sshStderr: "internal: empty argv passed to runCrossHostCommand",
    };
  }

  const sshOpts: string[] = [];
  if (host.user) {
    sshOpts.push("-l", host.user);
  }
  const connectTimeout = opts.connectTimeoutSeconds ?? 10;
  sshOpts.push("-o", `ConnectTimeout=${connectTimeout}`);
  // No BatchMode — operators may legitimately use password / interactive auth.
  // Stay deferential to ~/.ssh/config defaults.

  // D13 — ssh runs the remote command in a NON-login shell (no operator PATH → `rig`
  // exits 127 on nvm/npm-global installs). Run it under `sh -lc` so the operator's own
  // login PATH resolves it — one exec, zero config; `sh` exists everywhere POSIX.
  // A2 (P23): when the caller supplies the ORIGIN triple, prefix `OPENRIG_SESSION_NAME=<triple>`
  // INSIDE the sh -lc line so the remote's rig derives the ORIGIN identity, not its own seat. The
  // prefix rides the SAME shellQuote layer as the argv; absent ⇒ byte-unchanged from D13.
  // #5755: an entry may name the installation on that machine. Its validated settings (host-registry.ts) go into a `rig`
  // command as data, one quoted word each: the home and daemon address as the variables the remote CLI reads, the CLI path in
  // place of `rig`. A home or an address first unsets every daemon address the login shell may carry
  // (INHERITED_DAEMON_ADDRESS_ENV), so none of another installation's is left, and sets the host selection to this machine
  // (OPENRIG_HOST_SELECTED=local, which outranks a selection in the home's config), so a selection saved there can't send the
  // command to another host first: a home alone then reaches the daemon that home records. A home also unsets the state the
  // login shell names in place of that home's own (INHERITED_HOME_STATE_ENV: its credentials and its database). A home with
  // no address also sets REQUIRE_HOME_DAEMON_ENV, so a remote command that needs a daemon stops with an error naming the
  // home when the home is missing, unreadable or names no daemon, instead of falling back to the default address
  // (selected-home.ts; an older remote CLI ignores it). The address goes without its one root slash, so the remote probe has one slash. A CLI alone
  // changes only the program. Any other command (doctor's shell probes) and an entry without them keep the line
  // byte-unchanged.
  const rigCommand = argv[0] === "rig";
  const program = rigCommand && sshHost.remote_cli !== undefined ? [sshHost.remote_cli, ...argv.slice(1)] : argv;
  const quotedArgv = program.map(shellQuote).join(" ");
  const selectsHome = rigCommand && sshHost.remote_home !== undefined;
  const selectsDaemon = selectsHome || (rigCommand && sshHost.remote_url !== undefined);
  const unsetNames = [...(selectsDaemon ? INHERITED_DAEMON_ADDRESS_ENV : []), ...(selectsHome ? INHERITED_HOME_STATE_ENV : [])];
  const innerCommand = [
    ...(unsetNames.length > 0 ? [`unset ${unsetNames.join(" ")};`] : []),
    ...(rigCommand && sshHost.remote_home !== undefined ? [`OPENRIG_HOME=${shellQuote(sshHost.remote_home)}`] : []),
    ...(rigCommand && sshHost.remote_url !== undefined ? [`OPENRIG_URL=${shellQuote(sshHost.remote_url.replace(/\/$/, ""))}`] : []),
    ...(selectsDaemon ? [`${HOST_SELECTED_ENV}=local`] : []),
    ...(selectsHome && sshHost.remote_url === undefined ? [`${REQUIRE_HOME_DAEMON_ENV}=1`] : []),
    ...(opts.originTriple ? [`OPENRIG_SESSION_NAME=${shellQuote(opts.originTriple)}`] : []),
    ...(opts.fromAnotherHost ? [`${SEND_FROM_ANOTHER_HOST_ENV}=1`] : []),
    ...(opts.viaHost ? [`${VIA_HOST_ENV}=${shellQuote(opts.viaHost)}`] : []),
    quotedArgv,
  ].join(" ");
  const remoteCommandLine = `sh -lc ${shellQuote(innerCommand)}`;
  // SEP-1: `--` ends ssh's own option parsing, so a target that begins with `-` reaches ssh as the
  // destination instead of being read as one more option. That misreading is the harm: `-V`, for
  // instance, is ssh's own version flag, parsed and exited 0 before any connection, which this
  // executor would count as a success with no remote command run. With the separator, ssh rejects
  // the name itself.
  const fullArgs = [...sshOpts, "--", sshHost.target, remoteCommandLine];

  const spawn = opts.spawn ?? (nodeSpawn as unknown as SpawnFn);
  const child = spawn("ssh", fullArgs);

  let stdout = "";
  let stderr = "";
  // #3269: ssh that exits before reading stdin (a refused login) closes the pipe; the write's EPIPE is recorded with the
  // rest of stderr, never thrown as an unhandled error. (Test doubles may give a stdin without `on`.)
  if (child.stdin && typeof child.stdin.on === "function") {
    child.stdin.on("error", (err: Error) => { stderr += `\n[stdin error] ${err.message}`; });
  }
  if (opts.stdin !== undefined && child.stdin) {
    child.stdin.write(opts.stdin);
    child.stdin.end();
  } else if (child.stdin) {
    child.stdin.end();
  }

  const stdoutDecoder = new StringDecoder("utf8");
  const stderrDecoder = new StringDecoder("utf8");
  if (child.stdout) {
    child.stdout.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk);
      stdout += text;
      if (text) opts.onStdout?.(text);
    });
  }
  if (child.stderr) {
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr += typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
    });
  }

  let timedOut = false;
  let stoppedByCaller = false;
  let ended = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  // The first of close, error or the end of the grace period settles; later events are ignored.
  let settle: (code: number) => void = () => {};
  const settled = new Promise<number>((resolve) => {
    settle = (code) => {
      if (ended) return;
      ended = true;
      resolve(code);
    };
  });
  child.on("close", (code: number | null) => settle(code ?? -1));
  child.on("error", (err: Error) => {
    if (!ended) stderr += `\n[spawn error] ${err.message}`;
    // After the limit or the caller asked the child to stop, an error (a failed signal, say) doesn't settle the call: the
    // grace timer still forces SIGKILL and stream cleanup unless the child closes first.
    if (!timedOut && !stoppedByCaller) settle(-1);
  });
  // SIGTERM first; an ssh that hasn't closed KILL_GRACE_MS later gets SIGKILL, so the limit really ends it. The call
  // settles then without waiting for close: a helper holding a stdio stream open could delay close for ever.
  const stopChild = () => {
    child.kill("SIGTERM");
    killTimer = setTimeout(() => {
      if (ended) return;
      child.kill("SIGKILL");
      settle(-1);
      // Release the pipes and the handle so they can't keep this process alive.
      for (const stream of [child.stdin, child.stdout, child.stderr]) {
        if (stream && typeof stream.destroy === "function") stream.destroy();
      }
      if (typeof child.unref === "function") child.unref();
    }, KILL_GRACE_MS);
  };
  const timer = opts.timeoutMs !== undefined
    ? setTimeout(() => {
      if (stoppedByCaller) return;
      timedOut = true;
      stopChild();
    }, opts.timeoutMs)
    : undefined;
  const onAbort = () => {
    if (ended || timedOut) return;
    stoppedByCaller = true;
    stopChild();
  };
  if (opts.signal?.aborted) onAbort();
  else opts.signal?.addEventListener("abort", onAbort, { once: true });
  const exitCode = await settled;
  opts.signal?.removeEventListener("abort", onAbort);
  if (timer) clearTimeout(timer);
  if (killTimer) clearTimeout(killTimer);

  stdout += stdoutDecoder.end();
  stderr += stderrDecoder.end();
  if (timedOut) {
    return { ok: false, failedStep: "ssh-unreachable", sshStderr: `timed out after ${opts.timeoutMs} ms; the remote command may still have run${stderr.trim() ? `\n${stderr.trim()}` : ""}` };
  }
  if (stoppedByCaller) {
    return { ok: false, failedStep: "ssh-unreachable", sshStderr: `stopped here; the remote command may still be running${stderr.trim() ? `\n${stderr.trim()}` : ""}` };
  }
  return classifyResult(exitCode, stdout, stderr);
}

/**
 * Map the spawned ssh exit code + stderr signature to a structured result.
 *
 * - Exit 0 → success.
 * - Exit 255 → ssh-layer failure. If stderr matches a known permission/auth
 *   gate (Permission denied, Keychain, host key verification), classify as
 *   `permission-gate` with inline guidance for the reported SSH failure.
 *   Otherwise classify as `ssh-unreachable`.
 * - Any other non-zero → ssh succeeded but the remote rig command failed.
 *   If the remote stderr matches the daemon-not-running signature, classify
 *   as `remote-daemon-unreachable`; otherwise `remote-command-failed`.
 */
export function classifyResult(exitCode: number, stdout: string, stderr: string): CrossHostResult {
  if (exitCode === 0) {
    return { ok: true, failedStep: "none", stdout, stderr, remoteExitCode: 0 };
  }
  if (exitCode === 255 || exitCode === -1) {
    if (looksLikePermissionGate(stderr)) {
      return {
        ok: false,
        failedStep: "permission-gate",
        sshStderr: stderr,
        hint: "Check the registered host/user and the SSH error. For authentication errors, inspect availability of the intended key, agent or Keychain in this process. For host-key or signature-algorithm errors, confirm the expected fingerprint or supported key type with the host owner; keep host verification enabled.",
      };
    }
    return { ok: false, failedStep: "ssh-unreachable", sshStderr: stderr };
  }
  // D13 — resolution failure is its own loud class (127 or the not-found signature).
  if (exitCode === 127 || /command not found/i.test(stderr)) {
    return {
      ok: false,
      failedStep: "remote-command-not-found",
      stdout,
      stderr,
      remoteExitCode: exitCode,
      hint: "The remote login PATH does not resolve `rig`, or the entry's remote_cli isn't there. Check the remote install (nvm/npm-global in the login profile), or name the CLI on the entry: rig host edit <id> --remote-cli <absolute path>.",
    };
  }
  if (looksLikeDaemonUnreachable(stderr) || looksLikeDaemonUnreachable(stdout)) {
    return {
      ok: false,
      failedStep: "remote-daemon-unreachable",
      stdout,
      stderr,
      remoteExitCode: exitCode,
    };
  }
  return {
    ok: false,
    failedStep: "remote-command-failed",
    stdout,
    stderr,
    remoteExitCode: exitCode,
  };
}

const PERMISSION_GATE_PATTERNS = [
  /Permission denied/i,
  /Host key verification failed/i,
  /Keychain/i,
  /Could not request authentication agent/i,
  /no mutual signature algorithm/i,
];

// OPR.0.4.4.18: exported so `rig file` classifies rsync stderr with the SAME
// signature (single-source classification per arch ruling — never a second
// pattern copy). Behavior unchanged.
export function looksLikePermissionGate(stderr: string): boolean {
  return PERMISSION_GATE_PATTERNS.some((re) => re.test(stderr));
}

const DAEMON_UNREACHABLE_PATTERNS = [
  /Daemon not running/i,
  /Failed to fetch .* from daemon/i,
  /ECONNREFUSED.*localhost/i,
];

function looksLikeDaemonUnreachable(text: string): boolean {
  return DAEMON_UNREACHABLE_PATTERNS.some((re) => re.test(text));
}

/**
 * Single-quote shell escaping. Wraps the input in single quotes, escaping
 * any embedded single quotes via `'\''`. Safe for passing as a single arg
 * to a remote POSIX shell.
 */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** A word the shell reads as itself is left as it is; anything else is quoted with shellQuote. A name that needed no
 *  quoting prints exactly as before. */
export function shellWord(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : shellQuote(s);
}
