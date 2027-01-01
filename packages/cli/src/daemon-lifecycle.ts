import { CLI_VERSION } from "./version.js";
import path from "node:path";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import type { ChildProcess } from "node:child_process";
import { DaemonClient, ForeignLocalDaemonError, connectionErrorCode, formatDaemonHostForUrl, openRigUrlEntranceProblem, readOpenRigUrlRefusalBody, openRigUrlHeaders, openRigUrlRefusalProblem, terminalAuthHeaders } from "./client.js";
import { daemonFetch, SandboxProxyError } from "./daemon-transport.js";
import { readHostHeaders, redirectWithHeaders } from "@openrig/daemon/host-headers";
import { blockedConnectionGuidance, daemonMayAnswer, isBlockedConnectionCode } from "./daemon-reachability.js";
export { daemonMayAnswer } from "./daemon-reachability.js";
import { observeStartReservation, type DaemonStartLock, type ReservationMark } from "./daemon-start-lock.js";
import { DAEMON_START_READINESS_WAIT_MS as STARTUP_READINESS_DEADLINE_MS, DAEMON_START_PROBE_TIMEOUT_MS as STARTUP_PROBE_TIMEOUT_MS, DAEMON_STOP_WAIT_MS, DAEMON_SHUTDOWN_RECEIPT, DAEMON_STATE_BY_LAUNCHER_ENV, occupiedPortGuidance, type DaemonShutdownReceipt } from "@openrig/daemon/daemon-shutdown";
import { ConfigStore } from "./config-store.js";
import { OPENRIG_HOME, LEGACY_RIGGED_HOME, readOpenRigEnv, readOpenRigUrl } from "./openrig-compat.js";
import { REQUIRE_HOME_DAEMON_ENV } from "./cross-host-executor.js";
import { assertSelectedEndpoint, SelectedEndpointError, selectedRecordUnusable } from "./selected-endpoint.js";
import { wantsJsonOutput } from "./cli-error.js";
// Types only: the module itself (with the daemon's yaml-reading system world) is imported where an
// instance is initialized, so a command that only talks to the daemon never loads it.
import type {
  InitializationFsOps,
  InitWorkspaceResult,
  ManagedPathKind,
} from "@openrig/daemon/instance-initialization";
import { resolveBearerChecks, resolveBindPlan, type BearerChecks } from "@openrig/daemon/bind-plan";
import { readDaemonListenerEvidence, type DaemonListenerEvidence } from "./daemon-listener-diagnostics.js";
import type { StartupRegistration } from "./daemon-startup.js";

export interface DaemonState {
  pid: number;
  port: number;
  host?: string;
  db: string;
  startedAt: string;
  /** The pid namespace (Linux `/proc/self/ns/pid`) of the shell that started the daemon. A shell
   *  in another namespace cannot tell a missing pid from an invisible one, nor map the number.
   *  Absent on older records. */
  pidNamespace?: string;
  /** #4181: what each bearer check had in the environment the daemon started with, never a token. Absent on older
   *  records. */
  bearerChecks?: BearerChecks;
}

/** #4181: a daemon's bearer checks as status reports them: `unknown` where no record of them describes that daemon. */
export interface DaemonBearerChecks {
  operator: BearerChecks["operator"] | "unknown";
  terminal: BearerChecks["terminal"] | "unknown";
}

const UNKNOWN_BEARER_CHECKS: DaemonBearerChecks = { operator: "unknown", terminal: "unknown" };

/** The recorded bearer checks, when a record (daemon.json or a start reservation) holds a well-formed pair. */
function readBearerChecks(value: unknown): BearerChecks | undefined {
  const checks = value as Partial<Record<keyof BearerChecks, unknown>> | null | undefined;
  if (!checks || typeof checks !== "object") return undefined;
  const { operator, terminal } = checks;
  if (operator !== "configured" && operator !== "empty" && operator !== "absent") return undefined;
  if (terminal !== "configured" && terminal !== "operator" && terminal !== "absent") return undefined;
  return { operator, terminal };
}

/** A record's bearer checks describe the daemon status shows only when its /healthz named the record's PID. */
function describedBearerChecks(state: DaemonState, healthPid: number | undefined): Pick<DaemonStatus, "bearerChecks"> {
  const recorded = readBearerChecks(state.bearerChecks);
  return recorded && healthPid === state.pid ? { bearerChecks: recorded } : {};
}

/** What a renderer shows: `unknown` wherever status has no record of them for the daemon it describes. */
export function statusBearerChecks(status: DaemonStatus): DaemonBearerChecks {
  return status.bearerChecks ?? UNKNOWN_BEARER_CHECKS;
}

/** One phrase for `rig daemon start` and `rig daemon status`, such as "operator configured, terminal not configured". */
export function bearerChecksPhrase(checks: DaemonBearerChecks | undefined): string {
  const { operator, terminal } = checks ?? UNKNOWN_BEARER_CHECKS;
  if (operator === "unknown" || terminal === "unknown") return "unknown (no daemon.json record of them is confirmed for this daemon)";
  const word = (state: DaemonBearerChecks["operator"] | DaemonBearerChecks["terminal"]): string =>
    state === "absent" ? "not configured" : state === "operator" ? "uses the operator token"
      : state === "empty" ? "set to an empty value" : state;
  const open = operator === "absent" || terminal === "absent" ? " (a check with no token lets its routes' requests through this check)" : "";
  return `operator ${word(operator)}, terminal ${word(terminal)}${open}`;
}

/** What a start that finished an earlier, pending start did, each part on its own (none of them is a health verdict). */
export interface FinishedStart {
  /** daemon.json: written for the reserved child, or already describing it in full and kept as it was. */
  publication: "written" | "already-correct";
  /** The PID a leftover daemon.json named, when the one written replaced it: an earlier daemon that is no longer running. */
  replacedPid?: number;
  /** That launch's reservation: archived here, or kept (why). */
  reservation: { retired: string } | { kept: string };
  /** The startup readiness this start confirmed: every required listener named the child's PID, or which listeners
   *  other than the launch endpoint stayed uncertain. */
  readiness: { verified: string[] } | { unverified: string[] };
}

/** What startDaemon returns: the published daemon, and `finished` when it finished an earlier start, not a new one. */
export interface StartedDaemon extends DaemonState {
  finished?: FinishedStart;
  /** The OS manager that started it ("systemd user unit …"), when the start went through one (`rig daemon startup on`). */
  managedBy?: string;
}

/** The OS manager (a launchd agent or a systemd user unit) that `rig daemon startup on` registered for this home's daemon
 *  (daemon-startup-control.ts). While it runs the daemon, start, stop and restart go through it: nothing starts the daemon
 *  again behind a stop, and no second daemon races it for the port. */
export interface DaemonManager {
  kind: "launchd" | "systemd";
  /** "systemd user unit openrig-daemon-<id>.service", for messages. */
  describe: string;
  /** The PID it runs now; null when it runs none; or why that couldn't be read. */
  mainPid(): Promise<number | null | { unknown: string }>;
  /** systemctl --user start; launchctl kickstart, or bootstrap when the agent isn't loaded. Throws with words. */
  start(): Promise<void>;
  /** A stop it won't undo: systemctl --user stop, not waiting; launchctl bootout. Throws with words. */
  stop(): Promise<void>;
  /** systemctl --user restart, not waiting; launchctl kill SIGTERM, then a start once that daemon has gone (kickstart -k
   *  if it outlives its shutdown budget). Throws with words. */
  restart(): Promise<void>;
  /** When a daemon stopped through it comes back, in words. */
  afterStop: string;
}

/** What this home's registration says about who starts its daemon. `on`: registered, starting at login and matching this
 *  install, so a start goes through it. Otherwise a start runs the daemon by hand, as before, and says why. Stop and
 *  restart go through whichever manager runs the daemon now, whatever the state. */
export type DaemonManagerLookup =
  | { state: "none" }
  | { state: "on"; manager: DaemonManager }
  | { state: "off"; manager: DaemonManager; reason: string }
  | { state: "mismatch"; manager: DaemonManager; differences: string[] }
  | { state: "unknown"; reason: string; manager?: DaemonManager };

/** A start through the OS manager that didn't end with its daemon ready: `manager` when asking the manager failed (nothing
 *  of this start runs), `daemon` when the daemon it started ended or isn't ready. */
export class ManagedStartError extends Error {
  constructor(readonly stage: "manager" | "daemon", message: string) {
    super(message);
    this.name = "ManagedStartError";
  }
}

/** Linux' initial pid namespace: where an older record, which names no namespace, is read. */
const INITIAL_PID_NAMESPACE = "pid:[4026531836]";

/**
 * OPR.0.4.3.21 — event-loop wedge evidence read from the enriched `/healthz`
 * body. Present only when the daemon actually answered healthz with a monitor
 * wired; absent when healthz timed out (a wedged loop can't respond — the
 * evidence in that case is `reason: "unresponsive"`).
 */
export interface DaemonEventLoopEvidence {
  lagMeanMs: number;
  lagP99Ms: number;
  utilization: number;
  lastTickAgeMs: number;
  healthy: boolean;
}

/** #3315 — whether the daemon reaches its tmux server(s), from the healthz `terminals` field. A separate axis from
 *  `healthy`: the daemon can be up while its terminals cannot be reached. */
export interface DaemonTerminalServerEvidence {
  socket: string;
  /** `unknown`: the daemon's last reading of it couldn't be made; delivery is not held then. */
  state: "reachable" | "unreachable" | "unknown";
  since: string;
  cause?: string;
}
export interface DaemonTerminalsEvidence {
  state: "ok" | "degraded" | "unknown";
  servers: DaemonTerminalServerEvidence[];
}

/** The build a daemon's /healthz names: a stamped daemon (every packaged one since 0.4.4) reports its semver, commit and
 *  whether it was built from a dirty tree. */
export interface DaemonBuild {
  semver: string;
  commit?: string;
  dirty?: boolean;
}

/** A semantic version as semver.org's grammar defines it: `x.y.z`, an optional pre-release and build metadata. Groups 1 to
 *  3 are the numbers and 4 the pre-release. */
export const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export interface DaemonStatus {
  backgroundWork?: Array<{ nodeId: string; rigId: string; sessionName: string; state: "unknown"; reason: string; observedAt: string; processes: Array<{ pid: number; startedAt: string; command: string }> }>;
  /** The selected OPENRIG_URL names a non-loopback endpoint. */
  explicitRemote?: boolean;
  /** An https OPENRIG_URL's own origin (scheme, host and port), which getDaemonUrl returns as it is: rebuilding http://host:port
   *  from it would lose the scheme (an HTTPS entrance in front of the daemon). Plain http keeps the host-and-port rebuild. */
  origin?: string;
  /** OPENRIG_HEADERS_FILE couldn't be read (its reader's words): the daemon wasn't probed without its headers, so it's unverified. */
  headersFileProblem?: string;
  /** OPENRIG_URL's entrance answered the probe with this redirect, not followed: its pass may need renewal. Unverified, not down. */
  entranceRedirect?: number;
  /** OPENRIG_URL's entrance refused the probe (HTTP 401), in words that say by whom when that's known. Unverified, not down. */
  entranceRefusal?: string;
  databaseWarnings?: string[];
  /** RULING 1ae863d2 — C3 3-state semantics (canonical: daemon crash-cart-detect.ts, kept in
   *  lockstep): "stopped" requires POSITIVE evidence (connection refused); a probe TIMEOUT or
   *  other non-refusal failure is "unverified" — never a down assertion. */
  state: "running" | "stopped" | "stale" | "unverified";
  /** A running daemon that `rig daemon restart` may refuse to stop, sending no signal: this home has no record of it (only
   *  its address answered), or this shell can't see its recorded process. A service manager that runs it, or a responder
   *  shown to be this home's, still lets the restart go through. */
  restartMayRefuse?: "no-record" | "pid-unseen";
  /** Home-resolution honesty: set when the resolved home lacks daemon state but a live sibling
   *  home (or a HOME-MOVED marker) exists — callers name BOTH paths, never assert down. */
  siblingHint?: { resolvedHome: string; siblingHome: string; /** an explicit HOME-MOVED marker, not just a live adjacent home */ moved?: true };
  /** This home has no daemon record, and the daemon answering at its configured address is another home's: its /healthz
   *  host id differs from this home's own (the comparison DaemonClient.localInstanceId makes). Commands still use it, and
   *  the first that checks the daemon through its status says whose it is. `home` is the one home beside this one whose
   *  own database holds the id that daemon reported, when exactly one does. */
  otherHome?: { resolvedHome: string; hostId: string; ownHostId: string; pid?: number; home?: string };
  /** This home has no daemon record, and whose daemon answers at its configured address couldn't be checked: it reported
   *  no host id ("daemon"), or this home's own couldn't be read ("home"). It's used as before, with a warning. */
  ownerUnread?: "daemon" | "home";
  port?: number;
  host?: string;
  pid?: number;
  healthy?: boolean;
  /**
   * OPR.0.4.3.21 — why an alive+listening daemon is unhealthy. "unresponsive"
   * = the process is up but `/healthz` timed out (the honest wedged-loop
   * signal); "event-loop-starved" = healthz answered but the loop-lag /
   * last-tick evidence crossed the threshold. Absent when healthy.
   */
  reason?: "unresponsive" | "event-loop-starved";
  /** OPR.0.4.3.21 — event-loop evidence when healthz answered with a monitor. */
  eventLoop?: DaemonEventLoopEvidence;
  /** #3315 — the daemon's terminal servers as healthz reported them; never part of `healthy`. Absent when the daemon
   *  predates the field or healthz did not answer. */
  terminals?: DaemonTerminalsEvidence;
  /** The daemon HTTP sockets and bind plan reported by /healthz, never a client routing target. */
  listeners?: DaemonListenerEvidence;
  /** The running daemon's build, as its /healthz reported it. Absent when it reported none (an unstamped or pre-0.4.4
   *  daemon) or didn't answer: unknown, never the installed CLI's. */
  version?: DaemonBuild;
  /** #275 — the OS code behind a failed health probe (e.g. EPERM when a sandbox blocked it). */
  probeErrorCode?: string;
  /** The recorded pid looks missing and the connection was refused, but this shell is not in the
   *  daemon's pid namespace and no clean-shutdown receipt matches: nothing here shows the daemon is
   *  down (#2860). */
  pidUnseen?: true;
  /** T2 — a refused listener under a live start reservation (daemon-start.lock): a launch is in
   *  progress and not listening yet. `pid` is the live launcher (else child) PID; `since` its start. */
  startPending?: { pid: number; since?: string };
  /** #4181: what each bearer check had when this daemon started, from its daemon.json, present only when /healthz named
   *  that record's PID. Absent is unknown (`statusBearerChecks`), never "not configured". */
  bearerChecks?: BearerChecks;
}

/** "unknown": the process may exist but this shell can neither signal nor inspect it. */
export type ProcessLiveness = "alive" | "dead" | "unknown";

export interface GetDaemonStatusOptions {
  /** Observers may disable cleanup; only a matching clean shutdown permits removal. */
  cleanupStaleState?: boolean;
}

/** True for `http://host:port` with an explicit, non-default port and no path, query or
 *  fragment: the only OPENRIG_URL shape getDaemonUrl's host-and-port rebuild reaches unchanged
 *  (without a port, or with :80, which URL reports as no port, status falls back to 7433). */
function isPlainHttpOrigin(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "http:" && u.port !== "" && u.pathname === "/" && !u.search && !u.hash && !url.endsWith("/");
  } catch {
    return false;
  }
}

let daemonOwnerSaid = false;

/** Build the daemon HTTP URL from status. Uses persisted host or defaults to 127.0.0.1. A command reaches the daemon at
 *  this URL, so a daemon this home has no record of is said here when it's another home's (status.otherHome) or whose it
 *  is couldn't be checked (status.ownerUnread): once per process, on stderr. The command goes on either way. */
export function getDaemonUrl(status: DaemonStatus): string {
  if (status.origin) return status.origin;
  if ((status.otherHome || status.ownerUnread) && !daemonOwnerSaid) {
    daemonOwnerSaid = true;
    const whose = status.otherHome ? statusGuardMessage(status) : undefined;
    console.error(`Warning: ${whose ? `${whose.fact} ${whose.consequence} ${whose.action}` : ownerUnreadWords(status)}`);
  }
  return `http://${formatDaemonHostForUrl(status.host ?? DEFAULT_HOST)}:${status.port}`;
}

/** The daemon's address as a person reads it: host and port. */
function daemonAddress(status: Pick<DaemonStatus, "host" | "port">): string {
  return `${formatDaemonHostForUrl(status.host ?? DEFAULT_HOST)}:${status.port ?? DEFAULT_PORT}`;
}

/** How to run this home's own daemon beside one that holds its port: another port (the next one, or the one below at the top
 *  of the range), then a start. This shell's OPENRIG_PORT (or RIGGED_PORT) wins over daemon.port, so when one is set, it's
 *  the one to change. */
function ownPortStep(port: number | undefined): string {
  const current = port ?? DEFAULT_PORT;
  const next = current < 65535 ? current + 1 : current - 1;
  const variable = ["OPENRIG_PORT", "RIGGED_PORT"].find((name) => readOpenRigEnv(name) !== undefined);
  return variable ? `change ${variable} to ${next} (it overrides daemon.port), then rig daemon start`
    : `rig config set daemon.port ${next}, then rig daemon start`;
}

/** What `rig daemon status` and the first command to use the daemon say when whose daemon it is couldn't be checked. */
export function ownerUnreadWords(status: DaemonStatus): string {
  const why = status.ownerUnread === "home"
    ? "this home's own identity couldn't be read (it has no database yet, or the database couldn't be opened)"
    : "the daemon didn't report which OpenRig home it belongs to";
  return `This OpenRig home has no daemon record, and OpenRig couldn't tell whether the daemon at ${daemonAddress(status)} is this home's: `
    + `${why}. Commands from this home use it as this home's. If it belongs to another OpenRig home, set OPENRIG_HOME to that home's `
    + `folder, or run this home's own daemon on another port: ${ownPortStep(status.port)}.`;
}

/**
 * OPR.0.3.3.04.2 (AC-4): the ONE shared honest daemon-not-running error for the
 * daemon-dependent journey verbs (bootstrap / discover / workspace / workflow).
 * Mirrors the repo's 3-part fact / consequence / action convention
 * (commands/archive.ts, commands/queue.ts) so the daemon-dependency UX is
 * consistent across the new-operator journey instead of four divergent bare
 * dead-ends. Bounded to the daemon-not-running path - NOT a general
 * error-framework (that would be its own slice).
 */
export interface DaemonNotRunningError {
  fact: string;
  consequence: string;
  action: string;
  /** The OS code behind the failed probe, when known. */
  causeCode?: string;
}

export function daemonNotRunningError(): DaemonNotRunningError {
  return {
    fact: "Daemon not running.",
    consequence: "This command needs a running daemon.",
    // Names the daemon a start runs: this install's. While OpenRig is being upgraded, the install a command runs from may be
    // the one being replaced, and starting it leaves the older daemon running under the new CLI.
    action: `Run 'rig up' (it auto-starts the daemon), or 'rig daemon start': either starts this install's daemon, ${CLI_VERSION}. `
      + "If OpenRig is being upgraded right now, let the upgrade start its daemon instead.",
  };
}

/**
 * Print the shared daemon-not-running error and set a failing exit code. Pass
 * `{ json: true }` for the agent-facing `{ error: { fact, consequence, action } }`
 * envelope (matching commands/queue.ts JSON output).
 */

/** B8-1b (shape 73ee4b25) — the epistemic-matched guard message: language derives from
 *  what the probe KNOWS. UNVERIFIED/unhealthy = "did not respond" (down ≠ busy);
 *  stopped/stale = the plain not-running truth. Pure so every surface shares it. */
export function statusGuardMessage(status: DaemonStatus): DaemonNotRunningError {
  if (status.state === "stopped" || status.state === "stale") {
    return daemonNotRunningError();
  }
  // Another home's daemon holds this home's address, and this home has no record of its own. Only rig daemon status and
  // rig status say it this way, and the first command to use that daemon warns with it: commands still use it.
  if (status.otherHome) {
    const other = status.otherHome;
    return {
      fact: `The daemon at ${daemonAddress(status)}${other.pid !== undefined ? ` (pid ${other.pid})` : ""} belongs to another OpenRig home`
        + `${other.home ? `, ${other.home}` : ""}, not this one (${other.resolvedHome}).`,
      consequence: `Its identity is ${other.hostId} and this home's is ${other.ownHostId}, and this home has no daemon record. Commands from this home use it.`,
      action: `To work in that home, ${other.home ? `set OPENRIG_HOME=${other.home}` : "set OPENRIG_HOME to its folder"}. `
        + `To run this home's own daemon beside it on another port: ${ownPortStep(status.port)}.`,
    };
  }
  const causeCode = status.probeErrorCode ? { causeCode: status.probeErrorCode } : {};
  if (isBlockedConnectionCode(status.probeErrorCode)) {
    const blocked = blockedConnectionGuidance(status.probeErrorCode);
    return {
      fact: `Daemon could not be checked: the health probe was blocked (${status.probeErrorCode}).`,
      consequence: `This command needs a responsive daemon. ${blocked.consequence}`,
      action: blocked.action,
      ...causeCode,
    };
  }
  // A refused probe under a live start reservation: a launch is in progress and nothing is listening yet.
  if (status.startPending) {
    const since = status.startPending.since ? ` since ${status.startPending.since}` : "";
    return {
      fact: `Daemon is starting (launch reserved by pid ${status.startPending.pid}${since}); it isn't listening yet.`,
      consequence: "This command needs a responsive daemon.",
      action: "Wait, then re-check with 'rig daemon status'.",
      ...causeCode,
    };
  }
  // #2860: a refused probe and a missing pid, seen from outside the daemon's pid namespace.
  if (status.pidUnseen) {
    return {
      fact: "Couldn't connect to the daemon from this shell; it may still be running.",
      consequence: "This shell can't see the daemon's process (a sandbox or another namespace) and no clean shutdown was recorded, so a refused connection here doesn't show it is down.",
      action: "Don't start another daemon from here. Check from a normal terminal with 'rig daemon status'.",
      ...causeCode,
    };
  }
  // unverified, or running-but-unhealthy: we do NOT know it is down.
  return {
    fact: "Daemon did not respond — it may be busy or stopped (state not confirmed).",
    consequence: "This command needs a responsive daemon; the outcome of proceeding would be indeterminate.",
    action: "Re-check with 'rig daemon status'. If it is confirmed stopped, run 'rig up' or 'rig daemon start'.",
    ...causeCode,
  };
}

/** B8-1b — THE precheck chokepoint: returns true when the command should make its real request
 *  ({@link daemonMayAnswer}); otherwise prints the epistemic-matched 3-part (+ the wrong-home sibling
 *  hint when present), sets exit 1, returns false. Replaces the ~55 hand-rolled verbatim guards. */
export function daemonStatusGuard(status: DaemonStatus, opts?: { json?: boolean; retry?: string }): boolean {
  if (daemonMayAnswer(status)) return true;
  printStatusGuard(status, opts);
  process.exitCode = 1;
  return false;
}

/** #4101: the guard's stable code for a `--json` caller, one per case of {@link statusGuardMessage}. The guard stops
 *  before the command makes its request, so its outcome is always `not_delivered`. */
export function statusGuardCode(status: DaemonStatus): "daemon_not_running" | "daemon_connection_blocked" | "daemon_starting" | "daemon_unreachable" {
  if (status.state === "stopped" || status.state === "stale") return "daemon_not_running";
  if (isBlockedConnectionCode(status.probeErrorCode)) return "daemon_connection_blocked";
  if (status.startPending) return "daemon_starting";
  return "daemon_unreachable";
}

/** The guard's words for a daemon that can't answer, without failing the command: for one that goes on anyway, as
 *  `rig mcp serve` over stdio does when an app starts it before the daemon. */
export function printStatusGuard(status: DaemonStatus, opts?: { json?: boolean; retry?: string }): void {
  const base = statusGuardMessage(status);
  // retry: the command a person runs again once the daemon is up ("rig ui open"): the plain next step for a stopped daemon, rather
  // than the general one (a person who just set up by hand has nothing for rig up to start yet).
  const err = opts?.retry && (status.state === "stopped" || status.state === "stale")
    ? { ...base, action: `Start it with 'rig daemon start', then run '${opts.retry}' again.` } : base;
  // A caller that says nothing follows the command line: many reach this through a shared getClient() that never sees
  // the command's --json, and printed plain text where a script expected JSON.
  if (opts?.json ?? wantsJsonOutput(process.argv.slice(2))) {
    // The transport errors' shape (#4101), with `message` as in every other CLI error: a script branches on `code`.
    console.log(JSON.stringify({ ok: false, error: { code: statusGuardCode(status), outcome: "not_delivered", message: err.fact, ...err } }));
  } else {
    console.error(`Error: ${err.fact}`);
    console.error(`  ${err.consequence}`);
    console.error(`  ${err.action}`);
  }
  if (status.siblingHint) {
    console.error(`  note: OPENRIG_HOME may be wrong — resolved ${status.siblingHint.resolvedHome}, live sibling ${status.siblingHint.siblingHome}`);
  }
}

export function printDaemonNotRunning(opts?: { json?: boolean }): void {
  const err = daemonNotRunningError();
  if (opts?.json) {
    console.log(JSON.stringify({ error: err }));
  } else {
    console.error(`Error: ${err.fact}`);
    console.error(`  ${err.consequence}`);
    console.error(`  ${err.action}`);
  }
  process.exitCode = 1;
}

export interface StartOptions {
  port?: number;
  host?: string;
  db?: string;
  transcriptsEnabled?: boolean;
  transcriptsPath?: string;
  /** When set, daemon startup idempotently ensures the default workspace exists. */
  workspaceRoot?: string;
  contextRoot?: string;
  skillsRoot?: string;
  topologyRoot?: string;
  // V1 pre-release CLI/daemon Item 1 — capture-pane rotation tunables.
  // Threaded through to the daemon process env so the rotation hook
  // picks up file-stored ConfigStore values, not just shell env.
  transcriptsLines?: number;
  transcriptsPollIntervalSeconds?: number;
  // V0.3.1 slice 05 kernel-rig-as-default — when true, daemon startup
  // skips the kernel auto-boot path (kernel rig is not materialized).
  // Exposed at the CLI as `rig daemon start --no-kernel`; projected
  // into the daemon process env as OPENRIG_NO_KERNEL.
  skipKernelBoot?: boolean;
  allowDbConflict?: boolean;
  /** #3637: how long this start waits for its child's readiness (daemon.start_readiness_wait_seconds); 180 s when unset. */
  readinessWaitSeconds?: number;
  /** Start the daemon as `rig daemon start` always has, even where an OS manager has this home's daemon: a flag the
   *  manager can't carry (--port, --no-kernel…), or `rig daemon startup off` handing the daemon back. */
  byHand?: boolean;
  /** Start through this manager, without reading the registration again: `rig daemon startup on`, which just wrote it. */
  through?: DaemonManager;
}

export interface LifecycleDeps {
  requestStop?: (state: DaemonState) => Promise<void | { requestId: string }>;
  /** Required by startDaemon; read-only lifecycle consumers need no launch capability. */
  acquireStartLock?: () => DaemonStartLock;
  spawn: (cmd: string, args: string[], opts: {
    env: Record<string, string>;
    stdio: unknown;
    detached: boolean;
  }) => ChildProcess;
  // OPR.0.4.3.21 — optional `json` lets getDaemonStatus read the enriched
  // /healthz body (event-loop evidence). Optional so existing mocks that
  // return `{ ok }` are unchanged; production (realDeps) supplies it.
  fetch: (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string>; redirect?: "manual" | "error" | "follow" }) => Promise<{ ok: boolean; status?: number; frontDoor?: boolean; json?: () => Promise<unknown> }>;
  /** Exclusive bind check of the launch address: after a no-state health probe times out, and before spawning
   *  over a daemon.json whose PID is dead or not an OpenRig daemon. */
  isPortOccupied?: (host: string, port: number) => Promise<boolean>;
  /** A port that is free on this host now, for a start asked for port 0. Absent = listen on port 0 and read the port. */
  pickFreePort?: (host: string) => Promise<number>;
  kill: (pid: number, signal: string) => boolean;
  readFile: (path: string) => string | null;
  fileSize?: (path: string) => number;
  readFileFrom?: (path: string, offset: number) => string | null;
  writeFile: (path: string, content: string) => void;
  removeFile: (path: string) => void;
  exists: (path: string) => boolean;
  mkdirp: (path: string) => void;
  /** Exact production path typing for additive initialization. Tests that do
   * not exercise collisions may omit it and use the legacy exists seam. */
  pathKind?: (path: string) => ManagedPathKind;
  openForAppend: (path: string) => number;
  closeFile?: (fd: number) => void;
  isProcessAlive: (pid: number) => boolean;
  /** #275 — three-state liveness for status reads (production: realDeps). Optional so existing
   *  mocks keep the boolean rule; absent = derived from isProcessAlive. */
  processLiveness?: (pid: number) => ProcessLiveness;
  /** This shell's pid namespace ("host" where the OS has none, undefined when unreadable).
   *  Production: realDeps. Absent = no namespace evidence, a missing pid counts as dead. */
  pidNamespace?: () => string | undefined;
  /** #3315 — this boot's ID (production: currentBootId). Absent = stop never acts on a start reservation. */
  bootId?: () => string | undefined;
  /** #3315 — a token naming one live process (production: processStartToken); a later process with its PID matches
   *  only within the OS start-time resolution. */
  processStartToken?: (pid: number) => string | undefined;
  /** #3315 — release a spent start reservation still holding exactly `raw` (production: archiveSpentReservation);
   *  returns where it went, or undefined when it was left in place. Absent = stop never releases one. */
  releaseStartReservation?: (file: string, raw: string) => string | undefined;
  /** #3637: records on the reservation that stop is stopping or retained it (`markReservationRetained`): its new text,
   *  that it changed, or that the mark couldn't be written (and the claim it still holds, if it took one). */
  retainStartReservation?: (file: string, raw: string, reason: string) => ReservationMark;
  /** A later start finishes a start that ended pending (production: finishStartReservation): under the reservation's
   *  claim, while it still holds exactly `raw`, `publish` runs and then the reservation is archived; returns where it
   *  went, or undefined when it stayed. Absent = start never finishes one. */
  finishStartReservation?: (file: string, raw: string, publish: () => void) => string | undefined;
  /** Whether a process holds this file open (production: its /proc fd links, else lsof), or why that couldn't be read.
   *  Absent = no such evidence, so start never finishes an older CLI's reservation, which records no database. */
  databaseHeldBy?: (pid: number, file: string) => boolean | { failure: string };
  /** #3953 — whether a process's stdout or stderr is this file (production: lsof), or why that couldn't be read.
   *  Absent = stop never identifies a daemon without its record. */
  writesOutputTo?: (pid: number, file: string) => boolean | { failure: string };
  // OPR.0.4.2.1 — optional injectable delay for the status-probe bounded settle/retry.
  // Defaults to a real setTimeout in production; tests pass a no-op to stay fast. Optional so
  // existing deps / mocks / callers are untouched.
  sleep?: (ms: number) => Promise<void>;
  // RULING 1ae863d2 — optional home-resolution honesty deps (optional so existing
  // mocks/callers are untouched): homeDir overrides the module-load OPENRIG_DIR for
  // the sibling-home scan; listDir lists a directory (production: fs.readdirSync).
  homeDir?: string;
  listDir?: (path: string) => string[];
  /** What `rig daemon status` says about starting at login (production: the launchd or systemd read in daemon-startup.ts).
   *  Absent = status prints no such line. */
  startupRegistration?: () => Promise<StartupRegistration>;
  /** This home's OS manager, from that same read (production: lookupDaemonManager in daemon-startup-control.ts). Absent =
   *  start, stop and restart never go through one, as before `rig daemon startup on`. */
  daemonManager?: () => Promise<DaemonManagerLookup>;
}

export const OPENRIG_DIR = OPENRIG_HOME;
export const RIGGED_DIR = OPENRIG_DIR;
export const STATE_FILE = path.join(OPENRIG_DIR, "daemon.json");
export const LOG_FILE = path.join(OPENRIG_DIR, "daemon.log");
export const LEGACY_STATE_FILE = path.join(LEGACY_RIGGED_HOME, "daemon.json");
export const LEGACY_LOG_FILE = path.join(LEGACY_RIGGED_HOME, "daemon.log");

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 7433;
const DEFAULT_DB = "openrig.sqlite";
// Fresh Linux hosts can take longer than a warmed dev machine to load native
// modules, run startup reconciliation, and bind healthz. Keep the retry loop
// bounded, but do not kill a healthy daemon during first-boot slack.
// #1786: one elapsed deadline, started when the readiness loop begins (after the
// child is spawned and its handlers are attached), covers every primary probe,
// listener check and backoff in one owned-child wait of daemon.start_readiness_wait_seconds (default 180 s). Each probe
// may take up to STARTUP_PROBE_TIMEOUT_MS, so a busy child that answers correctly
// in a second is accepted, but no probe timer outlives the deadline (a 2s startup
// ceiling, not a universal header wait). The deadline only stops new probes and
// backoff: timers cannot preempt synchronous work in this process, so a verified
// answer already in hand when the clock passes it is still used, with the usual
// liveness and publication rechecks. A failed start may add up to
// DAEMON_STOP_WAIT_MS of owned-child cleanup.
const STARTUP_PROGRESS_INTERVAL_MS = 20_000;
const HEALTHZ_DELAY_MS = 250;
/** How long a listener other than the one this start probes first may stay uncertain, while that one answers with the
 *  child's own PID, before the start goes ahead with #1743's warning. A Mac's connection to its own Tailscale address times
 *  out instead of being refused, so waiting longer gets no answer; the readiness budget is for a slow first listener. */
const STARTUP_SECONDARY_GRACE_MS = 5_000;
// OPR.0.4.7 slice-05 item-4: the WHOLE status health probe stays within ONE normal
// CLI request window (~5s, matching DaemonClient's timeoutMs) — immediate connection
// errors may retry INSIDE this deadline, but it is NEVER re-allocated per retry. So a
// slow-but-answering /healthz (e.g. 400ms) is OBSERVED rather than falsely reported
// stopped; a genuine connection refusal still fails within the window -> stopped.
const STATUS_PROBE_DEADLINE_MS = 5000;
// OPR.0.4.2.1 — status-probe bounded settle: a single /healthz fetch loses to the post-restart
// listener bind window (process up, not yet accepting). getDaemonStatus retries a HARD-BOUNDED
// number of attempts with a short backoff so the status reflects the ACTUAL /healthz answer. This
// is status-probe-LOCAL (does NOT change start/stop/checkPid timing). Worst-case added latency for
// a genuine-down status check is bounded ((ATTEMPTS-1)*DELAY + per-attempt timeout) — never a hang.
const STATUS_PROBE_MAX_ATTEMPTS = 5;
const STATUS_PROBE_RETRY_DELAY_MS = 200;
// Per-probe /healthz timeout for the SINGLE-SHOT callers that are NOT the status
// settle path — checkPid classification and the start/stop recovery guards, plus
// startDaemon's pre-spawn checks (its readiness probes use STARTUP_PROBE_TIMEOUT_MS). These keep their
// prior fixed-bound timing (the settle deadline above is status-probe-LOCAL); this
// restores the timeout the removed HEALTHZ_PROBE_TIMEOUT_MS supplied to them.
const HEALTHZ_PROBE_TIMEOUT_MS = 250;

export type WorkspaceScaffoldResult = InitWorkspaceResult;

const INITIALIZATION_FILE_NAMES = new Set(["config.json", "SPEC.md", "project.yaml", "workspace.yaml", ".gitignore"]);

function lifecycleInitializationFs(deps: LifecycleDeps): InitializationFsOps {
  return {
    pathKind: deps.pathKind ?? ((candidate) => {
      if (!deps.exists(candidate)) return "missing";
      return INITIALIZATION_FILE_NAMES.has(path.basename(candidate)) ? "file" : "directory";
    }),
    mkdirp: deps.mkdirp,
    writeFile: deps.writeFile,
    readFile: (candidate) => deps.readFile(candidate),
  };
}

export async function ensureWorkspaceScaffold(root: string, deps: LifecycleDeps): Promise<WorkspaceScaffoldResult> {
  const { ensureDefaultWorkspace } = await import("@openrig/daemon/instance-initialization");
  return ensureDefaultWorkspace({ root, fs: lifecycleInitializationFs(deps) });
}

class HealthProbeTimeoutError extends Error {
  constructor(url: string) {
    super(`healthz probe timed out for ${url}`);
    this.name = "HealthProbeTimeoutError";
  }
}

/** The recent lines of a daemon log, trimmed and without blanks: what the start-failure messages read. */
function recentDaemonLogLines(logContent: string | null): string[] {
  return (logContent ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-20);
}

/** A daemon whose native module couldn't load, the commonest reason a daemon won't start after a Node upgrade or a broken
 *  install: the cause and its fix, or null when the recent log doesn't show one. Only the log's own ABI words (a module
 *  compiled for another NODE_MODULE_VERSION) say it was built for another Node; ERR_DLOPEN_FAILED alone is any failure to
 *  load the binary, such as a damaged file or one built for another system. */
function nativeModuleFailure(recentLines: string[]): string | null {
  const otherNode = /NODE_MODULE_VERSION|compiled against a different Node\.js version/i;
  const dlopen = /ERR_DLOPEN_FAILED/i;
  const recentBlock = recentLines.join("\n");
  const builtForOtherNode = otherNode.test(recentBlock);
  if (!builtForOtherNode && !dlopen.test(recentBlock)) return null;
  const moduleName = /better[-_]?sqlite3/i.test(recentBlock) ? "better-sqlite3" : "the daemon's native module";
  const last = recentLines[recentLines.length - 1]!;
  if (builtForOtherNode) {
    return [
      `Daemon failed to start under Node ${process.version} (${process.execPath}).`,
      `${moduleName} could not load because its native binary does not match the active Node runtime.`,
      `Recent daemon log: ${recentLines.find((line) => otherNode.test(line)) ?? last}`,
      "Fix: switch back to the Node version used when @openrig/cli was installed, or reinstall @openrig/cli under the current node, then retry `rig daemon start`.",
    ].join(" ");
  }
  // The error's own line says why the binary couldn't load: it names the binary ("…/linux-x64.node: file too short",
  // "invalid ELF header") or a library the binary needs ("libfoo.so.1: cannot open shared object file"). Stack frames
  // ("at Module._extensions..node (…)") name the loader, not the reason, so they're skipped; the newest line is this start's.
  const reasons = recentLines.filter((line) => !/^at\s/.test(line)).reverse();
  const detail = reasons.find((line) => /\bError:/.test(line))
    ?? reasons.find((line) => /\.node\b/.test(line))
    ?? recentLines.find((line) => dlopen.test(line))
    ?? last;
  return [
    `Daemon failed to start under Node ${process.version} (${process.execPath}).`,
    `${moduleName} could not load its native binary (damaged, or built for another system).`,
    `Recent daemon log: ${detail}`,
    "Fix: reinstall @openrig/cli with the tool you installed it with, under the current node, then retry `rig daemon start`.",
  ].join(" ");
}

function summarizeDaemonStartFailure(healthzUrl: string, logContent: string | null): string {
  const generic = `Daemon failed to start: healthz at ${healthzUrl} not responding`;
  const recentLines = recentDaemonLogLines(logContent);
  if (recentLines.length === 0) return generic;

  const native = nativeModuleFailure(recentLines);
  if (native) return native;

  const detail = [...recentLines].reverse().find((line) => /error|ERR_|failed|exception|cannot|disk full/i.test(line))
    ?? recentLines[recentLines.length - 1]!;
  return `${generic}. Recent daemon log: ${detail}`;
}

export function resolveCliBaseDir(baseDir: string): string {
  return path.basename(baseDir) === "commands" ? path.resolve(baseDir, "..") : baseDir;
}

/**
 * Pure resolver: prefers monorepo source when present (dev checkout
 * where `packages/daemon/dist` is the source of truth), falls back to
 * the bundled/vendored copy at `packages/cli/daemon` (the npm-install
 * layout).
 *
 * Why this order: in a monorepo dev checkout BOTH paths exist:
 *   - packages/daemon/dist                ← refreshed by
 *                                            `npm run build --workspace
 *                                            @openrig/daemon` (frequent;
 *                                            source of truth)
 *   - packages/cli/daemon/dist            ← refreshed only by
 *                                            `scripts/build-package.sh`
 *                                            (rare; for npm publish)
 *
 * Picking the vendored copy first (the prior order) means devs run a
 * stale daemon through `rig daemon start` whenever they've rebuilt
 * `@openrig/daemon` but haven't rerun `build-package.sh`. That hid the
 * fact that QA on local main 55e01f2e was getting a daemon WITHOUT the
 * shipped slice-09 `/api/rig-mode/*` routes.
 *
 * In an npm-install layout `packages/daemon/dist` does not exist
 * (only the bundled `packages/cli/daemon` lives next to the cli);
 * the fallback handles that case unchanged.
 */
export function resolveDaemonPath(baseDir: string, exists: (p: string) => boolean): string {
  const cliBaseDir = resolveCliBaseDir(baseDir);
  const monorepo = path.resolve(cliBaseDir, "../../daemon");
  if (exists(path.join(monorepo, "dist/index.js"))) return monorepo;
  const bundled = path.resolve(cliBaseDir, "../daemon");
  if (exists(path.join(bundled, "dist/index.js"))) return bundled;
  // Last-resort: return the monorepo path so callers get a meaningful
  // error rather than crashing on undefined. The caller validates
  // existence elsewhere (doctor / start) and surfaces "daemon dist not
  // found at <path>".
  return monorepo;
}

export function getDaemonPath(): string {
  return resolveDaemonPath(import.meta.dirname, existsSync);
}

function readState(deps: LifecycleDeps): DaemonState | null {
  // #5755: a selected home's command whose daemon.json is there but can't be used runs on that home's config endpoint
  // (selected-home.ts). The record isn't read again, so it can't crash a step, name an invalid port or block on a FIFO.
  if (selectedRecordUnusable()) return null;
  const stateFile = resolveLifecycleFile(deps, "daemon.json");
  if (!deps.exists(stateFile)) return null;
  const raw = deps.readFile(stateFile);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as DaemonState;
  } catch {
    // Malformed daemon.json — treat as no state
    console.error("Warning: malformed daemon.json; target identity unavailable");
    return null;
  }
}

function resolveLifecycleFile(deps: LifecycleDeps, filename: "daemon.json" | "daemon.log"): string {
  const primary = filename === "daemon.json" ? STATE_FILE : LOG_FILE;
  if (deps.exists(primary)) return primary;

  // #5755: a command an ssh entry ran for its selected home uses that home's own files only. The login user's legacy
  // ~/.rigged record belongs to another installation, so it is never read for such a command (selected-home.ts).
  if (process.env[REQUIRE_HOME_DAEMON_ENV] === "1") return primary;

  const legacy = filename === "daemon.json" ? LEGACY_STATE_FILE : LEGACY_LOG_FILE;
  if (deps.exists(legacy)) return legacy;

  return primary;
}

/** Check if a PID is an OpenRig daemon. Returns:
 *  - "openrig" — healthz responded (ok or not) → this is our daemon
 *  - "not_openrig" — connection refused → PID is alive but not listening on our port
 *  - "unresponsive" — pid is alive but healthz probe timed out
 *  - "dead" — PID not alive
 *  - { blocked } — the OS refused the probe; identity is unknown */
async function checkPid(state: DaemonState, deps: LifecycleDeps, knownLiveness?: ProcessLiveness): Promise<"openrig" | "not_openrig" | "unresponsive" | "dead" | { blocked: string }> {
  const liveness = knownLiveness ?? (deps.processLiveness
    ? deps.processLiveness(state.pid)
    : deps.isProcessAlive(state.pid) ? "alive" : "dead");
  if (liveness === "dead") return "dead";
  const host = state.host ?? DEFAULT_HOST;
  try {
    await fetchDaemonProbe(deps, `http://${formatDaemonHostForUrl(host)}:${state.port}/healthz`, HEALTHZ_PROBE_TIMEOUT_MS);
    // Any response (ok or not) means something is listening on our port → OpenRig
    return "openrig";
  } catch (err) {
    if (err instanceof SelectedEndpointError) throw err;
    if (err instanceof HealthProbeTimeoutError) return "unresponsive";
    const code = connectionErrorCode(err);
    if (isBlockedConnectionCode(code)) return { blocked: code };
    // Connection refused → PID alive but not our daemon
    return "not_openrig";
  }
}

/** This home's configured daemon endpoint (daemon.host and daemon.port), which getDaemonStatus probes when the home has no
 *  daemon record and a plain `rig daemon start` takes its port from. */
export function resolveConfiguredDaemonTarget(): { host: string; port: number } {
  try {
    const config = new ConfigStore().resolve();
    return {
      host: config.daemon.host,
      port: config.daemon.port,
    };
  } catch {
    return {
      host: DEFAULT_HOST,
      port: DEFAULT_PORT,
    };
  }
}

/**
 * Scrub list: environment variable prefixes and exact names that should NOT
 * be forwarded from the operator shell into the daemon process. These are
 * terminal-emulator, GUI-session, and cmux-session variables that can break
 * adapter initialization when the daemon runs detached.
 */
const ENV_SCRUB_PREFIXES = ["CODEX_", "GHOSTTY_", "XPC_", "__CF"];
// S20 (OPR.0.5.5.20) — the ROUTING-OVERLOADED vars: client/endpoint state a managed
// environment may inject, byte-indistinguishable from operator opt-in. They are ALWAYS
// scrubbed from the daemon env; bind intent crosses ONLY via the dedicated
// OPENRIG_BIND_HOST (exported below when opts.host declares it). THE RULE FOR FUTURE
// PASSTHROUGH EDITS: any env var that doubles as client routing state must join this
// set — routing state silently becoming bind policy is the incident class
// (an incident where a host lost its Tailscale listener).
const ROUTING_ENV_SCRUB = new Set(["OPENRIG_HOST", "RIGGED_HOST"]);

const ENV_SCRUB_EXACT = new Set([
  "CMUX_SOCKET_PATH",
  "CMUX_SURFACE_ID",
  "CMUX_WORKSPACE",
  "COLORTERM",
  "COMMAND_MODE",
  "TERM_PROGRAM",
  "TERM_PROGRAM_VERSION",
  "TERMINFO",
  // The herdr-core terminal this command runs in (HERDR_CORE_TERMINAL_ENV_KEYS in the daemon's
  // parent-session-env.ts). Core ends every process started with that terminal's HC_SCOPE when the
  // terminal closes, and it reads the environment the process was started with, so the daemon must
  // never be started with it: closing the terminal would end the daemon, its tmux server and every seat.
  "HC_SCOPE",
  "HC_TERMINAL_ID",
  "HC_TERMINAL_SOCKET",
]);

/** The variables buildDaemonEnv sets from its options (this home's config and the start's flags), over whatever the shell
 *  has. The daemon entry reads these from its environment, not the config file, so a login registration carries them
 *  (daemon-startup.ts). buildDaemonEnv sets them only through this list, so a new one can't be missed there. */
export const DAEMON_ENV_FROM_OPTIONS = [
  "OPENRIG_PORT", "OPENRIG_DB", "OPENRIG_BIND_HOST", "OPENRIG_HOST", "OPENRIG_TRANSCRIPTS_ENABLED", "OPENRIG_TRANSCRIPTS_PATH",
  "OPENRIG_TRANSCRIPTS_LINES", "OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS", "OPENRIG_ALLOW_DB_CONFLICT", "OPENRIG_NO_KERNEL",
] as const;

export function buildDaemonEnv(
  baseEnv: Record<string, string>,
  opts: {
    port: number;
    /**
     * Operator-explicit bind host. When undefined the CLI is signaling
     * "no operator opt-in" so the daemon's index.ts can fall through to
     * the default loopback+tailscale-auto multi-bind path (bug-fix slice
     * auth-bearer-tailscale-trust). When defined, the daemon takes the
     * explicit-host branch and applies the bearer invariant to it.
     * S20: when undefined, NO env fallback exists — inherited
     * OPENRIG_HOST/RIGGED_HOST are ROUTING state and are scrubbed by
     * ROUTING_ENV_SCRUB (the shell-level-opt-in premise died: injected
     * routing env is byte-indistinguishable from opt-in). The dedicated
     * OPENRIG_BIND_HOST is the only env opt-in and passes through.
     */
    host?: string;
    db: string;
    transcriptsEnabled?: boolean;
    transcriptsPath?: string;
    // V1 pre-release CLI/daemon Item 1 — projected from ConfigStore so
    // the rotation hook honors file-stored values, not just inherited
    // shell env.
    transcriptsLines?: number;
    transcriptsPollIntervalSeconds?: number;
    // V0.3.1 slice 05 — projected via OPENRIG_NO_KERNEL env var so
    // the daemon's startup.ts kernel-boot path honors the flag.
    skipKernelBoot?: boolean;
    allowDbConflict?: boolean;
  },
): Record<string, string> {
  const env: Record<string, string> = {};

  for (const [key, value] of Object.entries(baseEnv)) {
    if (ENV_SCRUB_EXACT.has(key)) continue;
    if (ROUTING_ENV_SCRUB.has(key)) continue; // S20: routing env never crosses (see the set's contract)
    // CODEX_HOME is daemon topology/config-root state. Every other CODEX_*
    // value remains transient runtime/auth/session state and stays scrubbed.
    if (key !== "CODEX_HOME" && ENV_SCRUB_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
    env[key] = value;
  }

  // Explicit OPENRIG_* overrides — always win over inherited values. Only names in DAEMON_ENV_FROM_OPTIONS.
  const set = (key: (typeof DAEMON_ENV_FROM_OPTIONS)[number], value: string): void => { env[key] = value; };
  set("OPENRIG_PORT", String(opts.port));
  // This launcher publishes daemon.json once it has verified the child ready, so the child doesn't publish its own (#4101).
  env[DAEMON_STATE_BY_LAUNCHER_ENV] = "1";
  if (opts.host !== undefined) {
    // S20 — DECLARED intent exports the dedicated bind surface plus a COHERENT routing
    // value (seats/consumers route where the daemon actually binds).
    set("OPENRIG_BIND_HOST", opts.host);
    set("OPENRIG_HOST", opts.host);
  }
  set("OPENRIG_DB", opts.db);
  if (opts.allowDbConflict) set("OPENRIG_ALLOW_DB_CONFLICT", "1");
  if (opts.transcriptsEnabled !== undefined) {
    set("OPENRIG_TRANSCRIPTS_ENABLED", String(opts.transcriptsEnabled));
  }
  if (opts.transcriptsPath) {
    set("OPENRIG_TRANSCRIPTS_PATH", opts.transcriptsPath);
  }
  if (opts.transcriptsLines !== undefined) {
    set("OPENRIG_TRANSCRIPTS_LINES", String(opts.transcriptsLines));
  }
  if (opts.transcriptsPollIntervalSeconds !== undefined) {
    set("OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS", String(opts.transcriptsPollIntervalSeconds));
  }
  if (opts.skipKernelBoot) {
    set("OPENRIG_NO_KERNEL", "1");
  }

  return env;
}

/** #4181: what each bearer check of a daemon started with `env` has, by the derivation the daemon itself applies to it:
 *  its bind host from OPENRIG_BIND_HOST, as the daemon's bind plan reads it. */
export async function daemonBearerChecks(env: Record<string, string>): Promise<BearerChecks> {
  const plan = resolveBindPlan({ bindHostEnv: env["OPENRIG_BIND_HOST"], routingHostEnv: undefined, tailscaleIp: null });
  return (await resolveBearerChecks(env, plan.mode === "explicit" ? plan.hosts[0] : undefined)).checks;
}

// ── OPR.0.5.5.20 — bind-intent provenance + the listener adoption gate (S20 RED: unwired) ──

/** Resolve OPERATOR BIND INTENT from the dedicated surfaces ONLY: the --host flag, the
 *  daemon.host config key read from the FILE, or the dedicated OPENRIG_BIND_HOST env.
 *  Read the file layer directly so an injected OPENRIG_HOST cannot hide a declaration
 *  (#5009). Env-only daemon.host is the overloaded routing channel
 *  (ENV_MAP maps daemon.host ← OPENRIG_HOST) and NEVER creates intent. */
export function resolveBindIntent(input: {
  flagHost: string | undefined;
  envBindHost: string | undefined;
  fileConfigHost: string | undefined;
}): { explicit: boolean; host: string | undefined } {
  if (input.flagHost !== undefined) return { explicit: true, host: input.flagHost };
  const envBind = input.envBindHost?.trim() || undefined;
  if (envBind) return { explicit: true, host: envBind };
  const fileHost = typeof input.fileConfigHost === "string" ? input.fileConfigHost.trim() || undefined : undefined;
  if (fileHost) return { explicit: true, host: fileHost };
  return { explicit: false, host: undefined };
}

/** The restored adoption/upgrade gate: derive the REQUIRED listener set from the
 *  daemon's reported effective bind mode (default ⇒ loopback AND
 *  tailscale-when-detected; explicit ⇒ exactly the declared host) and prove each by
 *  probing its own /healthz — binding evidence, never config echo. A silently dropped
 *  listener (the 0.5.3-receipt regression shape) fails LOUDLY. */
export async function verifyRequiredListeners(input: {
  bind: { mode: "explicit" | "default"; hosts: string[]; tailscaleDetected: boolean };
  port: number;
  /** The port a listener's host is probed on, when it isn't `port`: a daemon given port 0 binds each listener on a free
   *  port of its own and reports them in /healthz. */
  portOf?: (host: string) => number;
  /** TRI-STATE probe (r2 repair): "healthy" | "unhealthy" | "indeterminate".
   *  Refused/explicitly-unhealthy is POSITIVE bad-bind evidence; a transient probe
   *  exception is INDETERMINATE and never becomes missing-listener evidence. */
  probe: (url: string) => Promise<"healthy" | "unhealthy" | "indeterminate">;
}): Promise<
  | { ok: true; verified: string[] }
  | { ok: false; missing: string[]; reason: string }
  | { ok: "indeterminate"; hosts: string[]; reason: string }
> {
  const required = new Set(input.bind.hosts);
  required.add("127.0.0.1"); // loopback is required in EVERY mode's floor... except explicit
  if (input.bind.mode === "explicit") {
    required.clear();
    for (const h of input.bind.hosts) required.add(h);
  } else if (input.bind.tailscaleDetected && input.bind.hosts.length < 2) {
    // The 0.5.3-receipt regression shape: default mode, tailscale present, but the
    // daemon reports only one listener — the tailscale listener was silently dropped.
    return {
      ok: false,
      missing: ["<tailscale interface>"],
      reason:
        `required listener missing: default bind mode with a tailscale interface detected must bind loopback AND tailscale, but the daemon reports only [${input.bind.hosts.join(", ")}] — a silently dropped listener (the 0.5.3 receipt regression shape).`,
    };
  }
  const missing: string[] = [];
  const verified: string[] = [];
  const indeterminate: string[] = [];
  for (const host of required) {
    // NO catch-collapse here (r2 finding): the probe classifies its own errors; an
    // exception reaching this point is a wiring bug and should surface, not convert.
    const outcome = await input.probe(`http://${formatDaemonHostForUrl(host)}:${input.portOf?.(host) ?? input.port}/healthz`);
    if (outcome === "healthy") verified.push(host);
    else if (outcome === "unhealthy") missing.push(host);
    else indeterminate.push(host);
  }
  if (missing.length > 0) {
    // A refused or unhealthy listener is positive evidence, whatever else could not be checked.
    return {
      ok: false,
      missing,
      reason: `required listener(s) not answering /healthz: ${missing.join(", ")} — binding evidence beats config echo; a reported host must prove itself.`,
    };
  }
  if (indeterminate.length > 0) {
    return {
      ok: "indeterminate",
      hosts: indeterminate,
      reason: `listener state could not be checked for ${indeterminate.join(", ")} (transient probe failure) — the gate acts only on positive evidence and takes no action.`,
    };
  }
  return { ok: true, verified };
}

class StartupIdentityError extends Error {}
class StartupChildPendingError extends Error {}

/** A port the OS reports free on `host` now: listen on port 0, read the port it gave, close. */
function pickFreePort(host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen({ host, port: 0, exclusive: true }, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => port > 0 ? resolve(port) : reject(new Error(`Could not find a free port on ${host}`)));
    });
  });
}

type StartHealth = { databaseWarnings?: unknown; pid?: unknown; bind?: { mode: "explicit" | "default"; hosts: string[]; tailscaleDetected: boolean } };

/** #1786, #1743 — the readiness a start requires of the child it owns, within one elapsed budget: the health endpoint at
 *  the launch address names the child's PID, and so does every required listener its bind reports
 *  (verifyRequiredListeners); only listeners other than the launch endpoint may stay uncertain, for
 *  STARTUP_SECONDARY_GRACE_MS. `assertChild` throws once the child is gone or is no longer that process, `failed`
 *  rejects when it fails, and `childFailed` says it already has. The start that spawned the child and a later start
 *  that finishes it both wait for this. Throws StartupIdentityError when another process answers or the listener gate
 *  fails. */
async function awaitOwnedReadiness(input: {
  deps: LifecycleDeps; pid: number; port: number; probeHost: string; waitMs: number;
  assertChild: () => void; failed?: Promise<never>; childFailed?: () => boolean;
  progress: (elapsedSeconds: number) => string;
  /** A daemon that chose its own ports (port 0): each listener is probed on the port /healthz reports it bound. */
  reportedPorts?: boolean;
}): Promise<{ healthy: boolean; verified: string[]; unverified: string[] | null; lastProbe: string; databaseWarnings: string[] }> {
  const { deps, pid, port, probeHost, assertChild } = input;
  const failed = input.failed ?? new Promise<never>(() => {});
  const healthzUrl = `http://${formatDaemonHostForUrl(probeHost)}:${port}/healthz`;
  const readinessStartedAt = Date.now();
  const deadline = readinessStartedAt + input.waitMs;
  const remaining = (): number => Math.max(0, deadline - Date.now());
  const readOwnedHealth = async (url: string): Promise<StartHealth | null> => {
    assertChild();
    // No new primary or listener fetch once the deadline has passed: a 0ms timer would still start one.
    if (remaining() <= 0) throw new HealthProbeTimeoutError(url);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        failed,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new HealthProbeTimeoutError(url)), Math.min(STARTUP_PROBE_TIMEOUT_MS, remaining()));
        }),
        (async () => {
          const res = await deps.fetch(url);
          if (!res.ok) return null;
          let body: StartHealth | null;
          try { body = res.json ? await res.json() as StartHealth : null; }
          catch { throw new StartupIdentityError(`Daemon startup identity unavailable at ${url}: expected child PID ${pid}; invalid health response`); }
          if (body?.pid !== pid) {
            throw new StartupIdentityError(`Daemon startup identity mismatch at ${url}: expected child PID ${pid}, observed ${typeof body?.pid === "number" ? body.pid : "unknown"}; state not published`);
          }
          assertChild();
          return body;
        })(),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  let healthy = false;
  let verified: string[] = [];
  let databaseWarnings: string[] = [];
  let lastProbe = "health endpoint not responding";
  let unverified: string[] | null = null;
  let nextProgressAt = readinessStartedAt + STARTUP_PROGRESS_INTERVAL_MS;
  // Since when only listeners other than the probed one have been uncertain, round after round.
  let secondaryOnlySince: number | null = null;
  while (remaining() > 0) {
    unverified = null;
    try {
      const body = await readOwnedHealth(healthzUrl);
      if (body) {
        databaseWarnings = readDatabaseWarnings(body.databaseWarnings);
        const bind = body.bind;
        if (!bind || !["explicit", "default"].includes(bind.mode) || !Array.isArray(bind.hosts)
          || bind.hosts.length === 0 || !bind.hosts.every((host) => typeof host === "string" && host.length > 0)
          || typeof bind.tailscaleDetected !== "boolean") {
          throw new StartupIdentityError(`Daemon startup listener identity unavailable for child PID ${pid}; state not published`);
        }
        const bound = input.reportedPorts ? readDaemonListenerEvidence(body)?.bound : undefined;
        const portOf = bound ? (host: string) => bound.find((listener) => listener.address === host)?.port ?? port : undefined;
        const gate = await verifyRequiredListeners({ bind, port, ...(portOf ? { portOf } : {}), probe: async (url) => {
          try { return await readOwnedHealth(url) ? "healthy" : "unhealthy"; }
          catch (error) {
            if (error instanceof StartupIdentityError || input.childFailed?.()) throw error;
            const code = (error as { code?: string; cause?: { code?: string } }).code
              ?? (error as { cause?: { code?: string } }).cause?.code;
            return code === "ECONNREFUSED" ? "unhealthy" : "indeterminate";
          }
        } });
        if (gate.ok === false) throw new StartupIdentityError(`Daemon child ${pid} FAILED the listener adoption gate: ${gate.reason}`);
        if (gate.ok === true) { healthy = true; verified = gate.verified; break; }
        unverified = gate.hosts;
        lastProbe = gate.reason;
      }
    } catch (error) {
      assertChild();
      if (error instanceof StartupIdentityError) throw error;
      lastProbe = error instanceof Error ? error.message : String(error);
    }
    // A clear answer may still come in the next few rounds; past the grace, start and say which is unverified.
    if (unverified === null || unverified.some((host) => formatDaemonHostForUrl(host) === formatDaemonHostForUrl(probeHost))) secondaryOnlySince = null;
    else if (Date.now() - (secondaryOnlySince ??= Date.now()) >= STARTUP_SECONDARY_GRACE_MS) break;
    if (remaining() > 0 && Date.now() >= nextProgressAt) {
      console.error(input.progress(Math.floor((Date.now() - readinessStartedAt) / 1000)));
      nextProgressAt = Date.now() + STARTUP_PROGRESS_INTERVAL_MS;
    }
    await Promise.race([new Promise((resolve) => setTimeout(resolve, Math.min(HEALTHZ_DELAY_MS, remaining()))), failed]);
  }
  return { healthy, verified, unverified, lastProbe, databaseWarnings };
}

/** A start found this home's daemon already running: its daemon.json names a live process that answers on its port. */
export class DaemonAlreadyRunningError extends Error {
  constructor(readonly running: DaemonState) {
    super(`Daemon already running (pid ${running.pid} on port ${running.port})`);
  }
}

/** What asking a running daemon to start its team did: the boot's answer (whether it ran again, and the kernel's state
 *  after, null when the answer gave none), `busy` when another start or setup of its kernel held the request off (the
 *  daemon's 409), or `failed` when the request itself didn't get an answer (`status` 0 when nothing came back). */
export type RunningDaemonKernelStart =
  | { kind: "answered"; started: boolean; kernelState: string | null; detail: string | null }
  | { kind: "busy" }
  | { kind: "failed"; status: number; message: string | null };

/** For `rig daemon start` against a running daemon: when its kernel reads auth_blocked (no coding agent was signed in when
 *  it started), ask it to run the kernel boot again (POST /api/kernel/boot), which starts the team once one is. null when
 *  the kernel reads anything else, or its status can't be read: nothing was asked. While another start or setup holds it
 *  off, `busyWaitMs` asks again every `pollMs` until it answers or that time is up. */
export async function startKernelOnRunningDaemon(baseUrl: string, opts: { busyWaitMs?: number; pollMs?: number } = {}): Promise<RunningDaemonKernelStart | null> {
  const client = new DaemonClient(baseUrl);
  try {
    const status = await client.get<{ kernel_state?: unknown }>("/api/kernel/status");
    if (status.status !== 200 || status.data?.kernel_state !== "auth_blocked") return null;
  } catch {
    return null;
  }
  const deadline = Date.now() + (opts.busyWaitMs ?? 0);
  const text = (value: unknown) => typeof value === "string" && value ? value : null;
  for (;;) {
    try {
      // The boot probes each provider's sign-in (up to 5 s each) before it answers.
      const res = await client.post<{ started?: unknown; kernel_state?: unknown; detail?: unknown; message?: unknown; error?: unknown }>(
        "/api/kernel/boot", {}, { headers: terminalAuthHeaders(), timeoutMs: 30_000 });
      if (res.status === 200) {
        return { kind: "answered", started: res.data?.started === true, kernelState: text(res.data?.kernel_state), detail: text(res.data?.detail) };
      }
      if (res.status !== 409) return { kind: "failed", status: res.status, message: text(res.data?.message) ?? text(res.data?.error) };
    } catch (error) {
      return { kind: "failed", status: 0, message: error instanceof Error ? error.message : String(error) };
    }
    const pollMs = opts.pollMs ?? 500;
    if (Date.now() + pollMs > deadline) return { kind: "busy" };
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/** This home's registration, read for a start, stop or restart. A read that throws is unknown, never "none". */
async function lookupDaemonManager(deps: LifecycleDeps): Promise<DaemonManagerLookup | undefined> {
  if (!deps.daemonManager) return undefined;
  try { return await deps.daemonManager(); }
  catch (error) { return { state: "unknown", reason: error instanceof Error ? error.message : String(error) }; }
}

/** The manager that runs this PID now, when one does; `unknown` when whether one does couldn't be read. */
async function managerRunning(deps: LifecycleDeps, pid: number): Promise<{ manager: DaemonManager } | { unknown: string } | undefined> {
  const lookup = await lookupDaemonManager(deps);
  if (!lookup || lookup.state === "none") return undefined;
  if (!lookup.manager) return lookup.state === "unknown" ? { unknown: lookup.reason } : undefined;
  let main: Awaited<ReturnType<DaemonManager["mainPid"]>>;
  try { main = await lookup.manager.mainPid(); }
  catch (error) { return { unknown: error instanceof Error ? error.message : String(error) }; }
  if (main !== null && typeof main === "object") return { unknown: `${lookup.manager.describe}: ${main.unknown}` };
  return main === pid ? { manager: lookup.manager } : undefined;
}

/** What the manager's own start does beside a daemon started by hand on `port`: with a fixed port it finds that port held and ends
 *  without restarting it; with daemon.port 0 it picks a free port of its own (startManagedDaemon's anyPort), so it doesn't. */
function besideByHand(subject: string, anyPort: boolean, port: number): string {
  return anyPort ? `${subject} picks its own free port (daemon.port is 0), so it doesn't find this daemon's port held.`
    : `${subject} finds port ${port} held and ends without restarting it.`;
}

/** Why a start ran the daemon by hand although this home has a registration, in words. */
function byHandBecause(lookup: Exclude<DaemonManagerLookup, { state: "none" } | { state: "on" }>, anyPort: boolean, port: number): string {
  if (lookup.state === "mismatch") {
    return `This home's ${lookup.manager.describe} doesn't match this install (${lookup.differences.join("; ")}), so this start ran the daemon by hand, as before: it won't come back after a crash. To update it to this install: rig daemon startup on`;
  }
  if (lookup.state === "off") {
    return `This home's ${lookup.manager.describe} is there but ${lookup.reason}, so this start ran the daemon by hand, as before. To turn it on: rig daemon startup on`;
  }
  return `Whether an OS manager starts this home's daemon couldn't be read (${lookup.reason}), so this start ran it by hand, as before. If one does, ${besideByHand("its own start", anyPort, port)}`;
}

/** The OS manager couldn't say whether it runs the daemon before this start asked it for anything: startDaemon then runs the
 *  daemon by hand, through the ordinary start, instead of stopping there. Only this first read: once the manager was asked to
 *  start it, that start is followed through (ManagedStartError), never repeated by hand. */
class ManagerUnreadBeforeStart extends Error {
  constructor(readonly manager: DaemonManager, readonly reason: string) { super(reason); }
}

/** Why a start ran the daemon by hand although the manager has this home's daemon: the manager couldn't be read. */
function managerUnreadWords({ manager, reason }: ManagerUnreadBeforeStart, anyPort: boolean, port: number): string {
  return `${manager.describe} couldn't be asked whether it runs the daemon (${reason}), so this start ran the daemon by hand. Startup through it is still set up, not turned off; this daemon doesn't run under it, so it won't come back after a crash. If ${manager.describe} starts one too, ${besideByHand("that start", anyPort, port)} rig daemon status shows what it says once it answers.`;
}

export async function startDaemon(opts: StartOptions, deps: LifecycleDeps): Promise<StartedDaemon> {
  if (!deps.acquireStartLock) throw new Error("Daemon startup requires a local launch reservation");
  // A start that ended pending left its child running and its reservation naming it: finish that start first.
  const finish = await finishPendingStart(opts, deps);
  if (typeof finish === "object") return finish;
  // Once `rig daemon startup on` registered this home's daemon with the OS manager, the manager starts it.
  const lookup: DaemonManagerLookup | undefined = opts.through ? { state: "on", manager: opts.through }
    : opts.byHand ? undefined : await lookupDaemonManager(deps);
  let lock: DaemonStartLock;
  try {
    lock = deps.acquireStartLock();
  } catch (error) {
    // Its reservation still refuses this start; say why this start didn't finish it.
    if (finish && error instanceof Error) throw new Error(`${error.message} ${finish}`, { cause: error });
    throw error;
  }
  let preserve = false;
  try {
    if (lookup?.state === "on") {
      try { return await startManagedDaemon(opts, deps, lookup.manager); }
      catch (error) {
        if (!(error instanceof ManagerUnreadBeforeStart)) throw error;
        // Nothing was asked of the manager: the ordinary start, with the same options, reservation and checks.
        const started = await startOwnedDaemon(opts, deps, lock);
        console.error(managerUnreadWords(error, opts.port === 0, started.port));
        return started;
      }
    }
    const started = await startOwnedDaemon(opts, deps, lock);
    if (lookup && lookup.state !== "none") console.error(byHandBecause(lookup, opts.port === 0, started.port));
    return started;
  } catch (error) {
    preserve = error instanceof StartupChildPendingError;
    throw error;
  } finally {
    lock.release(preserve);
  }
}

/** How long a start through the manager waits for it to name the daemon's PID: a systemd unit of Type=exec names it once
 *  the process runs; a launchd job once it's spawned. */
const MANAGER_PID_WAIT_MS = 15_000;
const MANAGER_POLL_MS = 250;

/** The PID the manager runs, once it names one (other than `notPid`, for a restart); undefined when it named none in time;
 *  `unread` when its last answer couldn't be read, so the daemon isn't said to have ended. */
async function waitForManagedPid(manager: DaemonManager, deps: LifecycleDeps, opts: { notPid?: number; waitMs?: number } = {}): Promise<number | undefined | { unread: string }> {
  const deadline = Date.now() + (opts.waitMs ?? MANAGER_PID_WAIT_MS);
  const sleep = deps.sleep ?? defaultSleep;
  for (;;) {
    const main = await manager.mainPid();
    if (typeof main === "number" && main !== opts.notPid) return main;
    if (Date.now() >= deadline) return main !== null && typeof main === "object" ? { unread: main.unknown } : undefined;
    await sleep(MANAGER_POLL_MS);
  }
}

/** What a managed start's failure says about the daemon it waited for: only a process seen alive "keeps running". */
function stillRuns(liveness: ProcessLiveness): string {
  return liveness === "alive" ? "it keeps running under it" : "whether it still runs couldn't be read from this shell";
}

/** The daemon.json the daemon running as `pid` published for itself, once it does (within `waitMs`); undefined when it
 *  didn't. `assertChild` throws once that process is gone. */
async function waitForOwnRecord(deps: LifecycleDeps, pid: number, waitMs: number, assertChild: () => void): Promise<DaemonState | undefined> {
  const sleep = deps.sleep ?? defaultSleep;
  for (const deadline = Date.now() + waitMs; ;) {
    const state = readState(deps);
    if (state?.pid === pid && Number.isInteger(state.port) && state.port > 0) return state;
    assertChild();
    if (Date.now() >= deadline) return undefined;
    await sleep(MANAGER_POLL_MS);
  }
}

/** What the daemon's log says since `offset` about why it ended: its own listen-failure or database-conflict line. */
function logSince(deps: LifecycleDeps, offset: number): string {
  return deps.readFileFrom ? deps.readFileFrom(LOG_FILE, offset) ?? "" : Buffer.from(deps.readFile(LOG_FILE) ?? "").subarray(offset).toString();
}

function endedBecause(deps: LifecycleDeps, offset: number): string {
  const log = logSince(deps, offset);
  const line = log.match(/^(?:Error: )?(OPENRIG_DB_CONFLICT:[^\r\n]*)/m)?.[1] ?? log.match(/^(OPENRIG_LISTEN_FAILED [^\r\n]*)/m)?.[1];
  return line ? ` ${line}` : ` See ${LOG_FILE}.`;
}

/** A start through the OS manager: the manager starts the daemon entry with the environment `rig daemon startup on`
 *  recorded, and this start waits for it as `rig daemon start` waits for its own child (awaitOwnedReadiness). The entry
 *  publishes its own daemon.json once every listener is up. */
async function startManagedDaemon(opts: StartOptions, deps: LifecycleDeps, manager: DaemonManager): Promise<StartedDaemon> {
  const existing = readState(deps);
  if (existing) {
    const pidState = await checkPid(existing, deps);
    if (typeof pidState === "object") {
      const guidance = blockedConnectionGuidance(pidState.blocked);
      throw new Error(`${guidance.consequence} ${guidance.action}`);
    }
    if (pidState === "openrig") throw new DaemonAlreadyRunningError(existing);
    if (pidState === "unresponsive") {
      throw new Error(`Existing daemon process (pid ${existing.pid} on port ${existing.port}) is unresponsive — recover it before starting a new daemon.`);
    }
  }
  const logOffset = deps.fileSize?.(LOG_FILE) ?? Buffer.byteLength(deps.readFile(LOG_FILE) ?? "");
  const before = await manager.mainPid();
  // Nothing has been asked of the manager yet: startDaemon starts the daemon by hand instead (ManagerUnreadBeforeStart).
  if (before !== null && typeof before === "object") throw new ManagerUnreadBeforeStart(manager, before.unknown);
  if (before === null) {
    try { await manager.start(); }
    catch (error) { throw new ManagedStartError("manager", error instanceof Error ? error.message : String(error)); }
  }
  const pid = before ?? await waitForManagedPid(manager, deps);
  if (typeof pid === "object") {
    throw new ManagedStartError("daemon", `${manager.describe} was asked to start the daemon, but which PID it runs couldn't be read (${pid.unread}). Check it with rig daemon status.`);
  }
  if (pid === undefined) {
    throw new ManagedStartError("daemon", `${manager.describe} started the daemon, but it ended at once.${endedBecause(deps, logOffset)}`);
  }
  return awaitManagedDaemon(opts, deps, manager, pid, logOffset);
}

/** After the daemon the manager ran as `pid` ended before it was ready: the PID the manager runs next, read until `endsAt`
 *  (and no more reads than that leaves room for), or undefined. The manager can take a while to start it again (launchd's
 *  ThrottleInterval, 10 s by default) and reads no PID in between. A listener that couldn't bind isn't started again by
 *  either manager (RestartPreventExitStatus=69; exit 0 under launchd), so then nothing is waited for. */
async function waitForReplacement(deps: LifecycleDeps, manager: DaemonManager, pid: number, endsAt: number, logOffset: number): Promise<number | undefined> {
  const sleep = deps.sleep ?? defaultSleep;
  for (let reads = Math.ceil(Math.max(0, endsAt - Date.now()) / MANAGER_POLL_MS) + 1; reads > 0; reads--) {
    const now = await manager.mainPid().catch(() => null);
    if (typeof now === "number" && now !== pid) return now;
    if (/^OPENRIG_LISTEN_FAILED /m.test(logSince(deps, logOffset)) || Date.now() >= endsAt) return undefined;
    await sleep(MANAGER_POLL_MS);
  }
  return undefined;
}

/** Waits for the daemon the manager runs as PID `pid` to be ready, and for its own daemon.json. `followed`: the wait already
 *  moved to the PID the manager named after the first one was gone, and ends when the first wait would have. */
async function awaitManagedDaemon(opts: StartOptions, deps: LifecycleDeps, manager: DaemonManager, pid: number, logOffset: number,
  followed?: { endsAt: number }): Promise<StartedDaemon> {
  const probeHost = opts.host ?? DEFAULT_HOST;
  const budgetMs = opts.readinessWaitSeconds !== undefined ? opts.readinessWaitSeconds * 1000 : STARTUP_READINESS_DEADLINE_MS;
  const endsAt = followed?.endsAt ?? Date.now() + budgetMs;
  const waitMs = followed ? Math.max(0, endsAt - Date.now()) : budgetMs;
  const ended = () => new ManagedStartError("daemon", `The daemon ${manager.describe} started (pid ${pid}) ended before it was ready.${endedBecause(deps, logOffset)}`);
  // The PID the manager named is the job's, through every exec, and only positive evidence ends the wait for it: no such
  // process, or a zombie. A process this shell can't signal or read yet isn't gone: launchd names the job's PID as soon as
  // it spawns it, and that process takes on this user's identity only in launchd's trampoline, as it execs into /bin/sh
  // and then node under the same PID. Until then kill(pid, 0) from this user answers EPERM, which the boolean check reads
  // as dead.
  const liveness = (): ProcessLiveness => deps.processLiveness ? deps.processLiveness(pid) : deps.isProcessAlive(pid) ? "alive" : "dead";
  const assertChild = (): void => { if (liveness() === "dead") throw ended(); };
  // Port 0 (any free port): the manager's daemon picks its own and names it in its daemon.json once every listener is up,
  // so that record says where to check it. Another daemon on the default port is never taken for it.
  const anyPort = opts.port === 0;
  let port = opts.port || DEFAULT_PORT;
  let readiness: Awaited<ReturnType<typeof awaitOwnedReadiness>>;
  let unverifiedSecondary: boolean;
  const sleep = deps.sleep ?? defaultSleep;
  let state = readState(deps);
  try {
    if (anyPort) {
      const published = await waitForOwnRecord(deps, pid, waitMs, assertChild);
      if (!published) {
        throw new ManagedStartError("daemon", `The daemon ${manager.describe} started (pid ${pid}) was given port 0 (any free port), and its daemon.json doesn't name its port after ${waitMs / 1000}s; ${stillRuns(liveness())}. Check it with rig daemon status, and see ${LOG_FILE}.`);
      }
      port = published.port;
    }
    // What's left of the budget once the record named the port: the readiness wait doesn't start it again.
    readiness = await awaitOwnedReadiness({
      deps, pid, port, probeHost, waitMs: Math.max(0, endsAt - Date.now()), assertChild, reportedPorts: anyPort,
      progress: (elapsed) => `Waiting for the daemon ${manager.describe} started (pid ${pid}) to be ready (${elapsed}s elapsed; ${waitMs / 1000}s limit).`,
    });
    unverifiedSecondary = readiness.unverified !== null
      && !readiness.unverified.some((host) => formatDaemonHostForUrl(host) === formatDaemonHostForUrl(probeHost));
    if (!readiness.healthy && !unverifiedSecondary) {
      assertChild();
      throw new ManagedStartError("daemon", `The daemon ${manager.describe} started (pid ${pid}) isn't ready after ${waitMs / 1000}s; ${stillRuns(liveness())}. Last probe: ${readiness.lastProbe}. Check it with rig daemon status, and see ${LOG_FILE}.`);
    }
    // The entry writes daemon.json once every listener is up, a moment after /healthz first answers. It can still end (or
    // the manager replace it) meanwhile, so its PID is checked each round and before it's taken without its record.
    state = readState(deps);
    for (const deadline = Date.now() + 5_000; state?.pid !== pid && Date.now() < deadline;) {
      await sleep(MANAGER_POLL_MS);
      assertChild();
      state = readState(deps);
    }
    if (state?.pid !== pid) assertChild();
  } catch (error) {
    // The PID it named is gone: the manager may start the daemon again, so the job is the PID it runs next. Wait for it,
    // once, within the same budget.
    if (!followed && liveness() === "dead") {
      const now = await waitForReplacement(deps, manager, pid, endsAt, logOffset);
      if (now !== undefined) return awaitManagedDaemon(opts, deps, manager, now, logOffset, { endsAt });
    }
    throw error;
  }
  const { databaseWarnings, unverified } = readiness;
  for (const warning of databaseWarnings) console.error(`Warning: ${warning}`);
  if (unverifiedSecondary) {
    console.error(`Warning: daemon started (pid ${pid}), but its listener on ${unverified!.join(", ")} could not be verified: the check got no clear answer, not a refusal. Check /healthz on that address before relying on it.`);
  }
  if (state?.pid !== pid) {
    console.error(`Warning: the daemon ${manager.describe} started (pid ${pid}) answers, but hasn't written daemon.json yet; its log says why: ${LOG_FILE}.`);
    return { pid, port, host: probeHost, db: opts.db ?? DEFAULT_DB, startedAt: new Date().toISOString(), managedBy: manager.describe };
  }
  return { ...state, managedBy: manager.describe };
}

async function startOwnedDaemon(opts: StartOptions, deps: LifecycleDeps, lock: DaemonStartLock): Promise<DaemonState> {
  const db = opts.db ?? DEFAULT_DB;
  // bug-fix slice auth-bearer-tailscale-trust: preserve the
  // user-explicit-vs-default distinction. `opts.host` is undefined when
  // the operator never opted in; in that case healthz probes still use
  // the loopback default, but buildDaemonEnv must NOT export
  // OPENRIG_HOST so the daemon falls through to the multi-bind default
  // (loopback + tailscale auto-detect).
  const explicitHost = opts.host;
  const probeHost = explicitHost ?? DEFAULT_HOST;
  // Port 0 (--port 0 or daemon.port 0) means any free port. Choose it here, so the child, the readiness probes and
  // daemon.json all name the port the daemon listens on; a child given 0 would pick one this launcher can't see.
  const port = opts.port === 0 ? await (deps.pickFreePort ?? pickFreePort)(probeHost) : opts.port ?? DEFAULT_PORT;
  const readinessWaitMs = opts.readinessWaitSeconds !== undefined ? opts.readinessWaitSeconds * 1000 : STARTUP_READINESS_DEADLINE_MS;

  // Check if already running
  const existing = readState(deps);
  if (existing) {
    const pidState = await checkPid(existing, deps);
    if (typeof pidState === "object") {
      const guidance = blockedConnectionGuidance(pidState.blocked);
      throw new Error(`${guidance.consequence} ${guidance.action}`);
    }
    if (pidState === "openrig") {
      // Our daemon is running (possibly unhealthy, but alive on our port)
      throw new DaemonAlreadyRunningError(existing);
    }
    if (pidState === "unresponsive") {
      throw new Error(`Existing daemon process (pid ${existing.pid} on port ${existing.port}) is unresponsive — recover it before starting a new daemon.`);
    }
    // "dead" or "not_openrig": the recorded PID is not a live OpenRig daemon, but another listener may still hold the
    // launch port: a pending start's child (it never writes daemon.json) whose reservation was archived by hand, a
    // daemon started outside this launcher, or a foreign process. Don't spawn a child onto it: its initialization
    // would run before the bind fails.
    if (await deps.isPortOccupied?.(probeHost, port)) throw new Error(occupiedPortGuidance(port));
  } else {
    let recoveredRunning: Awaited<ReturnType<typeof fetchDaemonProbe>> | undefined;
    try {
      recoveredRunning = await fetchDaemonProbe(deps, `http://${formatDaemonHostForUrl(probeHost)}:${port}/healthz`, HEALTHZ_PROBE_TIMEOUT_MS);
    } catch (error) {
      const code = connectionErrorCode(error);
      if (isBlockedConnectionCode(code)) {
        console.warn(`Warning: daemon health probe was blocked (${code}); the port could not be checked and a daemon may already be running.`);
      }
      // WSL2 can silently drop probes to an unused port. A slow live daemon can
      // also time out: do not run a second child's initialization against its DB.
      // Only a refusal says nothing listens. Any other failure (a timeout, a listener that resets the connection, a
      // blocked probe) gets the bind check, so a positively occupied endpoint never reaches a spawn: not even after a
      // start reservation whose child died was reclaimed, once start's preflight let that child's port through.
      if (!isRefusedError(error) && await deps.isPortOccupied?.(probeHost, port)) {
        throw new Error(occupiedPortGuidance(port));
      }
    }
    if (recoveredRunning) {
      // Another home's daemon on this home's port is said as status says it, with how to start this home's own beside it.
      const { otherHome } = await noRecordOwner(deps, await readHealthEvidence(recoveredRunning));
      const whose = otherHome ? statusGuardMessage({ state: "unverified", host: probeHost, port, otherHome }) : undefined;
      throw new Error(`Daemon already running on port ${port}, but daemon state is missing${whose ? `: ${whose.fact} ${whose.action}` : ""}`);
    }
  }
  const daemonEntry = path.join(getDaemonPath(), "dist/index.js");

  const { ensureOpenRigInstance, formatInstanceInitializationConflicts } = await import("@openrig/daemon/instance-initialization");
  const initialization = ensureOpenRigInstance({
    home: OPENRIG_DIR,
    workspaceRoot: opts.workspaceRoot,
    contextRoot: opts.contextRoot,
    skillsRoot: opts.skillsRoot,
    topologyRoot: opts.topologyRoot,
    fs: lifecycleInitializationFs(deps),
  });
  if (!initialization.ok) {
    throw new Error(`OpenRig instance initialization blocked: ${formatInstanceInitializationConflicts(initialization)}`);
  }

  const daemonEnv = buildDaemonEnv(process.env as Record<string, string>, {
    port,
    host: explicitHost,
    db,
    transcriptsEnabled: opts.transcriptsEnabled,
    transcriptsPath: opts.transcriptsPath,
    transcriptsLines: opts.transcriptsLines,
    transcriptsPollIntervalSeconds: opts.transcriptsPollIntervalSeconds,
    skipKernelBoot: opts.skipKernelBoot,
    allowDbConflict: opts.allowDbConflict,
  });
  // #4181: from the environment the child gets, so the record says what this daemon has, whatever a later command's is.
  const bearerChecks = await daemonBearerChecks(daemonEnv);

  const logOffset = deps.fileSize?.(LOG_FILE) ?? Buffer.byteLength(deps.readFile(LOG_FILE) ?? "");
  const logFd = deps.openForAppend(LOG_FILE);

  let child: ChildProcess;
  try {
    child = deps.spawn(process.execPath, [daemonEntry], {
    env: daemonEnv,
    stdio: ["ignore", logFd, logFd],
    detached: true,
    });
  } finally { deps.closeFile?.(logFd); }

  let childFailure: Error | undefined;
  let rejectExit!: (error: Error) => void;
  let resolveExit!: () => void;
  const exited = new Promise<void>((resolve) => { resolveExit = resolve; });
  const failed = new Promise<never>((_, reject) => { rejectExit = reject; });
  // An error can arrive during synchronous publication/cleanup, between awaits.
  void failed.catch(() => {});
  const onError = (error: Error): void => {
    childFailure = new Error(`Daemon child failed to spawn: ${error.message}`);
    rejectExit(childFailure);
  };
  const onExit = (code: number | null, signal: string | null): void => {
    const startupLog = deps.readFileFrom
      ? deps.readFileFrom(LOG_FILE, logOffset) ?? ""
      : Buffer.from(deps.readFile(LOG_FILE) ?? "").subarray(logOffset).toString();
    const dbConflict = startupLog.match(/^(?:Error: )?(OPENRIG_DB_CONFLICT:[^\r\n]*)/m)?.[1];
    // The daemon's own listen-failure line already carries the port guidance for EADDRINUSE.
    const listenFailed = startupLog.match(/^(OPENRIG_LISTEN_FAILED [^\r\n]*)/m)?.[1];
    // The timeout path's reading of the log names a native module that couldn't load, and its fix; say it here too.
    const native = nativeModuleFailure(recentDaemonLogLines(startupLog));
    const guidance = dbConflict ? ` ${dbConflict}` : listenFailed ? ` ${listenFailed}` : /\bEADDRINUSE\b/.test(startupLog)
      ? ` ${occupiedPortGuidance(port)}`
      : native ? ` ${native}`
      : ` See ${LOG_FILE} for details.`;
    childFailure = new Error(`Daemon child ${child.pid ?? "unknown"} exited before startup completed (code ${code}, signal ${signal ?? "none"}).${guidance}`);
    rejectExit(childFailure);
    resolveExit();
  };
  child.once("error", onError);
  child.once("exit", onExit);
  child.unref();
  const pid = child.pid;
  const hasExited = (): boolean => child.exitCode != null || child.signalCode != null;
  const assertChild = (): void => {
    if (childFailure) throw childFailure;
    if (!Number.isSafeInteger(pid) || pid! <= 0) throw new Error("Daemon spawn returned no valid child PID");
    if (hasExited()) throw new Error(`Daemon child ${pid} exited before startup completed`);
  };
  const healthzUrl = `http://${formatDaemonHostForUrl(probeHost)}:${port}/healthz`;

  try {
    assertChild();
    lock.recordChild(pid!, { startToken: deps.processStartToken?.(pid!), pidNamespace: deps.pidNamespace?.(), host: probeHost, port, db, bearerChecks });
    const { healthy, databaseWarnings, lastProbe, unverified } = await awaitOwnedReadiness({
      deps, pid: pid!, port, probeHost, waitMs: readinessWaitMs, assertChild, failed,
      childFailed: () => childFailure !== undefined,
      progress: (elapsed) => `Waiting for daemon child ${pid} readiness (${elapsed}s elapsed; ${readinessWaitMs / 1000}s limit). This start has not published readiness.`,
    });
    // In the last round the child's own endpoint named its PID, and only another listener's check stayed
    // uncertain: start, and say which listener is unverified.
    const unverifiedSecondary = unverified !== null
      && !unverified.some((host) => formatDaemonHostForUrl(host) === formatDaemonHostForUrl(probeHost));
    if (!healthy && !unverifiedSecondary) {
      if (unverified) {
        throw new StartupChildPendingError(`Daemon child ${pid} responds at ${healthzUrl}, but listener verification is incomplete: ${lastProbe} Child left running; startup reservation retained. Inspect 'rig daemon status', daemon-start.lock and daemon.log before recovery.`);
      }
      // Expiring the readiness budget is not evidence that this owned child failed.
      // Keep launch exclusion until an operator can inspect a slow pre-bind startup.
      assertChild();
      if (deps.isProcessAlive(pid!)) {
        assertChild();
        throw new StartupChildPendingError(`Daemon startup is pending after the readiness deadline (child PID ${pid}). Readiness is not confirmed; child left running and startup reservation retained. Last probe: ${lastProbe}. Launch endpoint: ${healthzUrl}. Inspect that URL and ${LOG_FILE}; this check does not publish readiness, adopt the child or release the reservation. To restart manually, stop child PID ${pid} and wait for exit; inspect ${path.join(OPENRIG_DIR, "daemon-start.lock")}, and only after both recorded launcher and child PIDs are absent, archive it and run 'rig daemon start'. Once child PID ${pid} is ready, run 'rig daemon start' again to finish this start: it checks this child against this reservation, publishes daemon.json for it and retires the reservation, without starting another daemon. Once this launcher has exited, 'rig daemon stop' can check this child against this reservation (when its start token and pid namespace were recorded) and, if it is confirmed, stop it and release the reservation; until one of them does, another start remains blocked by it.`);
      }
      throw new Error(`${summarizeDaemonStartFailure(healthzUrl, deps.readFile(resolveLifecycleFile(deps, "daemon.log")))}. Last probe: ${lastProbe}`);
    }
    assertChild();
    if (!deps.isProcessAlive(pid!)) throw new Error(`Daemon child ${pid} liveness could not be confirmed; state not published`);
    const namespace = deps.pidNamespace?.();
    const state: DaemonState = { pid: pid!, port, host: probeHost, db, startedAt: new Date().toISOString(), ...(namespace && namespace !== "host" ? { pidNamespace: namespace } : {}), bearerChecks };
    try {
      deps.writeFile(STATE_FILE, JSON.stringify(state, null, 2));
      assertChild();
      // A synchronous writer can outlast the process while exit events remain
      // undelivered. Recheck physical evidence on the other side of publication.
      if (!deps.isProcessAlive(pid!)) throw new Error(`Daemon child ${pid} liveness could not be confirmed at state publication; startup not accepted`);
    } catch (error) {
      removeMatchingState(deps, STATE_FILE, state);
      throw error;
    }
    for (const warning of databaseWarnings) console.error(`Warning: ${warning}`);
    if (unverifiedSecondary) {
      console.error(`Warning: daemon started (pid ${pid}), but its listener on ${unverified!.join(", ")} could not be verified: the check got no clear answer, not a refusal. Check /healthz on that address before relying on it.`);
    }
    return state;
  } catch (error) {
    if (error instanceof StartupChildPendingError) throw error;
    // Only this launch's child may be cleaned up. A retained child also retains
    // the reservation so a retry cannot run another pre-bind initialization.
    // A failed ps is not exit evidence. This is our unreaped child: signal only
    // that PID, then release exclusion only after its own exit is observed.
    if (Number.isSafeInteger(pid) && pid! > 0 && !hasExited()) {
      try { deps.kill(pid!, "SIGTERM"); } catch { /* confirm exit below */ }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const gone = await Promise.race([
          exited.then(() => true),
          new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), DAEMON_STOP_WAIT_MS); }),
        ]);
        if (!gone) throw new StartupChildPendingError(`${error instanceof Error ? error.message : error}. Child PID ${pid} exit is unconfirmed; startup reservation retained. Inspect daemon-start.lock and daemon.log before recovery.`);
      } finally { if (timer) clearTimeout(timer); }
    }
    throw error;
  } finally {
    // A native spawn failure with no PID emits its error on the next turn.
    if (pid !== undefined || childFailure) child.off("error", onError);
    child.off("exit", onExit);
  }
}

function readShutdownReceipt(deps: LifecycleDeps, stateFile: string) {
  const receiptPath = path.join(path.dirname(stateFile), DAEMON_SHUTDOWN_RECEIPT);
  const raw = deps.readFile(receiptPath);
  let receipt: DaemonShutdownReceipt | undefined;
  try { receipt = JSON.parse(raw ?? "null") ?? undefined; } catch { /* unavailable */ }
  if (receipt?.schema !== "openrig.daemon-shutdown/v1" || !Number.isSafeInteger(receipt.pid) || receipt.pid <= 0
    || !Number.isFinite(Date.parse(receipt.startedAt)) || !(Date.parse(receipt.completedAt) >= Date.parse(receipt.startedAt))
    || !(Date.parse(receipt.completedAt) <= Date.now()) || typeof receipt.phase !== "string"
    || !Array.isArray(receipt.failures) || !["clean", "failed", "timed-out"].includes(receipt.outcome)) receipt = undefined;
  return { receipt, present: raw !== null || deps.exists(receiptPath), receiptPath };
}

function receiptMatchesState(receipt: DaemonShutdownReceipt | undefined, state: DaemonState, notBefore = Date.parse(state.startedAt)): boolean {
  return receipt?.pid === state.pid && Date.parse(receipt.startedAt) >= notBefore;
}

function isCleanShutdown(receipt: DaemonShutdownReceipt | undefined): boolean {
  return receipt?.outcome === "clean" && receipt.phase === "complete" && receipt.failures.length === 0;
}

/** Whether the recorded pid number means the same process in this shell. A recorded namespace must
 *  be this shell's own: another namespace (even the host's) numbers processes differently, so its
 *  missing number says nothing. Only an older record, which names none, is read as the host's. */
function sharesPidNamespace(state: DaemonState, deps: LifecycleDeps): boolean {
  if (!deps.pidNamespace) return true;
  const own = deps.pidNamespace();
  if (own === undefined) return false;
  if (state.pidNamespace) return own === state.pidNamespace;
  return own === "host" || own === INITIAL_PID_NAMESPACE;
}

/** Removes daemon.json while it still names exactly `state`, or, given `restore`, writes those bytes back in its place. */
function removeMatchingState(deps: LifecycleDeps, stateFile: string, state: DaemonState, restore?: string): void {
  // A concurrent start/rebind must not have its state removed by an old stop/status.
  const current = readState(deps);
  if (current?.pid === state.pid && current.startedAt === state.startedAt && current.port === state.port
    && current.host === state.host && current.db === state.db) {
    if (restore === undefined) deps.removeFile(stateFile);
    else deps.writeFile(stateFile, restore);
  }
}

interface StartReservation {
  raw: string; launcherPid: number; bootId?: string; childPid: number;
  startToken?: string; pidNamespace?: string; endpoint?: string;
  host?: string; port?: number; db?: string;
  /** #4181: the child's bearer checks, as its launcher recorded them. Absent on reservations an older CLI wrote. */
  bearerChecks?: BearerChecks;
  /** #3637: a stop recorded on it that it was stopping the child, or kept the reservation after that stop. */
  retained: boolean;
}

/** #3315 — the strict read stop acts on: exactly the launcher record and the one child record startDaemon writes,
 *  then only the retention records an earlier stop appended (#3637). */
function readStartReservation(deps: LifecycleDeps, file: string): StartReservation | "absent" | "malformed" {
  const raw = deps.exists(file) ? deps.readFile(file) : null;
  if (raw === null) return "absent";
  const lines = raw.split("\n").filter((line) => line.trim());
  if (lines.length < 2) return "malformed";
  let head: Record<string, unknown>;
  let child: Record<string, unknown>;
  try {
    head = JSON.parse(lines[0]!) ?? {};
    child = JSON.parse(lines[1]!) ?? {};
    // #3637: after them, only the records of an earlier stop that retained it.
    for (const line of lines.slice(2)) if ((JSON.parse(line) as { retainedBy?: unknown } | null)?.retainedBy !== "stop") return "malformed";
  } catch {
    return "malformed";
  }
  const isPid = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
  const text = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
  if (!isPid(head.launcherPid) || typeof head.startedAt !== "string" || !Number.isFinite(Date.parse(head.startedAt))
    || "childPid" in head || !isPid(child.childPid) || "launcherPid" in child) return "malformed";
  const host = text(child.host);
  const port = Number.isSafeInteger(child.port) && (child.port as number) > 0 && (child.port as number) <= 65535
    ? child.port as number : undefined;
  const bearerChecks = readBearerChecks(child.bearerChecks);
  let endpoint: string | undefined;
  try {
    endpoint = host && port ? new URL(`http://${formatDaemonHostForUrl(host)}:${port}`).origin : undefined;
  } catch {
    return "malformed";
  }
  return {
    raw, launcherPid: head.launcherPid, bootId: text(head.bootId), childPid: child.childPid,
    startToken: text(child.startToken), pidNamespace: text(child.pidNamespace), endpoint,
    host, port, db: text(child.db), ...(bearerChecks ? { bearerChecks } : {}), retained: lines.length > 2,
  };
}

/** #3315 — whether a start reservation still names its child, as stop and a finishing start both check it: the same
 *  boot, the child's pid namespace (this shell's), the launcher gone (that start can no longer publish), and the child
 *  alive with its recorded start token (a reused PID matches only within the OS start-time resolution). Returns why
 *  not, or `recheck`, which reads liveness and the token again right before acting. Userspace checks, not atomic with
 *  what follows them. */
function reservedChildIdentity(deps: LifecycleDeps, r: StartReservation, liveness: (pid: number) => ProcessLiveness):
  { refusal: string } | { recheck: (when: string) => string | undefined } {
  const ownBoot = deps.bootId?.();
  if (!r.bootId || !ownBoot || r.bootId !== ownBoot) return { refusal: "its boot ID is not this boot's" };
  // An unknown namespace is no evidence of the host's: the record must name one, and this shell must read the same.
  if (!r.pidNamespace) return { refusal: "it records no pid namespace for its child" };
  const ownNamespace = deps.pidNamespace?.();
  if (!ownNamespace) return { refusal: "this shell's pid namespace is unknown" };
  if (ownNamespace !== r.pidNamespace) return { refusal: "its PIDs are numbered in another pid namespace than this shell's" };
  const launcher = liveness(r.launcherPid);
  if (launcher !== "dead") {
    return { refusal: `launcher PID ${r.launcherPid} is ${launcher === "alive" ? "alive; startup may still be in progress" : "of unknown liveness"}` };
  }
  const recheck = (when: string): string | undefined => {
    const child = liveness(r.childPid);
    if (child !== "alive") return `child PID ${r.childPid} is ${child === "dead" ? "absent" : "of unknown liveness"}${when}`;
    const token = deps.processStartToken?.(r.childPid);
    if (token === r.startToken) return undefined;
    return token === undefined
      ? `child PID ${r.childPid} start identity is unavailable${when}`
      : `PID ${r.childPid} is now another process than the reserved child (start ${token}, reserved ${r.startToken})${when}`;
  };
  const before = recheck("");
  return before ? { refusal: before } : { recheck };
}

/** Where a daemon.json already present fails to describe the reserved launch in full, apart from its database. */
function descriptorMismatch(state: DaemonState, r: StartReservation): string | undefined {
  if (state.pid !== r.childPid) return `daemon.json names PID ${state.pid}, not child PID ${r.childPid}`;
  if (state.port !== r.port) return `daemon.json names port ${state.port}, not the launch's port ${r.port}`;
  if ((state.host ?? DEFAULT_HOST) !== r.host) return `daemon.json names host ${state.host}, not the launch's host ${r.host}`;
  // A start records the namespace only when it isn't "host" (an OS without pid namespaces).
  if ((state.pidNamespace ?? "host") !== r.pidNamespace) {
    return `daemon.json names pid namespace ${state.pidNamespace ?? "host"}, not the launch's ${r.pidNamespace}`;
  }
  if (typeof state.db !== "string" || !state.db) return "daemon.json names no database";
  if (typeof state.startedAt !== "string" || !Number.isFinite(Date.parse(state.startedAt))) return "daemon.json has no valid start time";
  return undefined;
}

/** A start that ended pending (StartupChildPendingError) left its child running and its reservation naming it, and only
 *  that start could have published daemon.json. A later start finishes it: once the reservation still names that child
 *  (reservedChildIdentity, as stop checks it) and the child passes this start's own readiness, it publishes daemon.json
 *  for exactly that child, or keeps a daemon.json that already describes it in full, and then retires that launch's
 *  reservation, under the claim every remover takes. The database is the one the launch recorded; an older CLI's
 *  reservation records none, so then it is the one daemon.json names (or this start's), only while the child holds that
 *  file open. It never spawns or signals a process, and the only file it replaces is a daemon.json whose PID is
 *  positively gone (an earlier daemon's leftover), while its bytes are unchanged. Returns undefined when there is no such start, why it
 *  didn't finish one (that reservation then refuses this start, as before), or what it finished. */
async function finishPendingStart(opts: StartOptions, deps: LifecycleDeps): Promise<StartedDaemon | string | undefined> {
  if (!deps.finishStartReservation) return undefined;
  const file = path.join(deps.homeDir ?? OPENRIG_DIR, "daemon-start.lock");
  const r = readStartReservation(deps, file);
  if (r === "absent" || r === "malformed") return undefined;
  const not = (why: string) => `This start did not finish the earlier start of child PID ${r.childPid}: ${why}. Nothing was published or retired.`;
  if (r.retained) return not("a 'rig daemon stop' kept it after a shutdown it couldn't verify");
  if (!r.startToken || !r.host || !r.port) return not("its reservation records no child identity (an older CLI's, or one whose start couldn't identify its child)");
  const liveness = (pid: number): ProcessLiveness => deps.processLiveness
    ? deps.processLiveness(pid)
    : deps.isProcessAlive(pid) ? "alive" : "dead";
  const identity = reservedChildIdentity(deps, r, liveness);
  if ("refusal" in identity) return not(identity.refusal);

  // A daemon.json already present must describe this launch in full: someone may have published it by hand.
  const stateFile = resolveLifecycleFile(deps, "daemon.json");
  const existingRaw = deps.exists(stateFile) ? deps.readFile(stateFile) : null;
  if (existingRaw === null && deps.exists(stateFile)) return not("daemon.json is present but unreadable");
  let existing: DaemonState | undefined;
  // A daemon.json naming another process that is positively gone, numbered in this shell's pid namespace, is an earlier
  // daemon's leftover (a crash, a kill, a power loss), not a step this launch completed: as an ordinary start does, the
  // finish publishes over it, and only while its bytes are still the ones read here. A live or uninspectable PID, or
  // one from another namespace, still declines.
  let leftover: DaemonState | undefined;
  if (existingRaw !== null) {
    try { existing = JSON.parse(existingRaw) as DaemonState; } catch { return not("daemon.json is present but unreadable"); }
    if (existing && typeof existing === "object" && existing.pid !== r.childPid && Number.isSafeInteger(existing.pid)
      && existing.pid > 0 && liveness(existing.pid) === "dead" && sharesPidNamespace(existing, deps)) {
      leftover = existing;
      existing = undefined;
    } else {
      const mismatch = existing && typeof existing === "object" ? descriptorMismatch(existing, r) : "daemon.json is present but unreadable";
      if (mismatch) return not(mismatch);
    }
  }
  let db = r.db;
  if (!db) {
    const candidate = existing?.db ?? opts.db ?? DEFAULT_DB;
    const held = deps.databaseHeldBy?.(r.childPid, candidate) ?? { failure: "which files a process holds open can't be read here" };
    if (held !== true) {
      return not(`its reservation records no database (an older CLI's), and ${held === false
        ? `child PID ${r.childPid} does not hold ${candidate} open`
        : `whether child PID ${r.childPid} holds ${candidate} open couldn't be read: ${held.failure}`}`);
    }
    db = candidate;
  }
  if (existing && existing.db !== db) return not(`daemon.json names database ${existing.db}, not the launch's ${db}`);

  const waitMs = opts.readinessWaitSeconds !== undefined ? opts.readinessWaitSeconds * 1000 : STARTUP_READINESS_DEADLINE_MS;
  const endpoint = `http://${formatDaemonHostForUrl(r.host)}:${r.port}/healthz`;
  console.error(`An earlier start's child PID ${r.childPid} is reserved: waiting up to ${waitMs / 1000}s for its readiness at ${endpoint} to finish that start, not starting another daemon.`);
  let readiness: Awaited<ReturnType<typeof awaitOwnedReadiness>>;
  try {
    readiness = await awaitOwnedReadiness({
      deps, pid: r.childPid, port: r.port, probeHost: r.host, waitMs,
      assertChild: () => { const why = identity.recheck(" during the readiness check"); if (why) throw new Error(why); },
      progress: (elapsed) => `Waiting for daemon child ${r.childPid} of an earlier start to become ready (${elapsed}s elapsed; ${waitMs / 1000}s limit). Nothing is published yet.`,
    });
  } catch (error) {
    return not(error instanceof Error ? error.message : String(error));
  }
  const unverifiedSecondary = readiness.unverified !== null
    && !readiness.unverified.some((host) => formatDaemonHostForUrl(host) === formatDaemonHostForUrl(r.host!));
  if (!readiness.healthy && !unverifiedSecondary) {
    return not(`its readiness is not confirmed at ${endpoint} within ${waitMs / 1000}s (last probe: ${readiness.lastProbe}); child PID ${r.childPid} was left running`);
  }

  let published: { state: DaemonState; publication: FinishedStart["publication"] } | undefined;
  const publish = (): void => {
    const why = identity.recheck(" at publication");
    if (why) throw new Error(why);
    if (existing) {
      if ((deps.exists(stateFile) ? deps.readFile(stateFile) : null) !== existingRaw) throw new Error("daemon.json changed while this start checked the child");
      published = { state: existing, publication: "already-correct" };
      return;
    }
    const now = deps.exists(stateFile) ? deps.readFile(stateFile) : undefined;
    if (leftover ? now !== existingRaw : now !== undefined) {
      throw new Error(leftover ? "daemon.json changed while this start checked the child" : "a daemon.json appeared while this start checked the child");
    }
    const state: DaemonState = {
      pid: r.childPid, port: r.port!, host: r.host!, db: db!, startedAt: new Date().toISOString(),
      ...(r.pidNamespace !== "host" ? { pidNamespace: r.pidNamespace } : {}),
      // #4181: the checks that launch recorded for its child, never this start's own environment.
      ...(r.bearerChecks ? { bearerChecks: r.bearerChecks } : {}),
    };
    try {
      deps.writeFile(STATE_FILE, JSON.stringify(state, null, 2));
      // As a start does: check the child on the other side of publication.
      const after = identity.recheck(" at publication");
      if (after) throw new Error(`${after}; startup not accepted`);
    } catch (error) {
      // Take back only what this attempt wrote: a leftover it replaced in this path goes back as it was, so nothing has
      // changed. One read from the legacy home was never touched, so only the attempted daemon.json is removed.
      removeMatchingState(deps, STATE_FILE, state, leftover && stateFile === STATE_FILE ? existingRaw! : undefined);
      throw error;
    }
    published = { state, publication: "written" };
  };
  let retired: string | undefined;
  try {
    retired = deps.finishStartReservation(file, r.raw, publish);
  } catch (error) {
    return not(`its publication failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!published) return not("its reservation is held by another operation, or it changed while this start checked it");
  for (const warning of readiness.databaseWarnings) console.error(`Warning: ${warning}`);
  return {
    ...published.state,
    finished: {
      publication: published.publication,
      ...(leftover && published.publication === "written" ? { replacedPid: leftover.pid } : {}),
      reservation: retired ? { retired } : { kept: `it couldn't be moved; inspect ${file}, and run 'rig daemon start' again to retire it` },
      readiness: readiness.healthy ? { verified: readiness.verified } : { unverified: readiness.unverified! },
    },
  };
}

/** #3315 — with no recorded state, a start that ended pending (StartupChildPendingError) leaves its child running and
 *  its reservation naming it. Stop acts on that child only after confirming the reservation still names it: the same
 *  boot, the child's pid namespace, the launcher gone (startup can no longer publish), the endpoint stop checks being
 *  the child's own, the child's start token unchanged (a reused PID matches only within the OS start-time resolution)
 *  and a listener that either answers with the child's PID or does not answer in time (the wedge); liveness and the
 *  token are read again right before the signal. These are userspace checks, not atomic with kill(2). Then the normal stop: one SIGTERM, the bounded wait, a
 *  refused listener and a matching clean receipt. Returns undefined without a reservation, a refusal (no signal sent)
 *  or "stopped"; failures after the signal throw. */
async function stopReservedChild(deps: LifecycleDeps, ctx: {
  target: string; check: string; listener: () => Promise<"responding" | "refused" | "unavailable">;
}): Promise<"stopped" | { refusal: string; olderLock?: true } | undefined> {
  const home = deps.homeDir ?? OPENRIG_DIR;
  const file = path.join(home, "daemon-start.lock");
  const r = readStartReservation(deps, file);
  if (r === "absent") return undefined;
  const refuse = (why: string) => ({ refusal: `Start reservation ${file} not used: ${why}; no signal sent.` });
  if (r === "malformed") return refuse("it is not a launcher record followed by one child record (and any stop retention records)");
  if (deps.exists(resolveLifecycleFile(deps, "daemon.json"))) {
    return refuse("a daemon.json is present but unreadable, and nothing ties it to the reserved child");
  }
  const liveness = (pid: number): ProcessLiveness => deps.processLiveness
    ? deps.processLiveness(pid)
    : deps.isProcessAlive(pid) ? "alive" : "dead";
  if (!r.startToken || !r.endpoint) {
    // #3953: with its launcher gone, no start is in progress, so stop may still identify the daemon another way.
    const launcherLiveness = liveness(r.launcherPid);
    const starting = launcherLiveness === "dead" ? ""
      : `; launcher PID ${r.launcherPid} is ${launcherLiveness === "alive" ? "alive" : "of unknown liveness"}, so a start may be in progress`;
    return { ...refuse(`it records no child identity (an older CLI's reservation, or one whose start could not identify the child)${starting}`),
      ...(launcherLiveness === "dead" ? { olderLock: true as const } : {}) };
  }
  if (new URL(ctx.target).origin !== r.endpoint) {
    return refuse(`its child was launched to listen at ${r.endpoint}, not at the checked ${ctx.check} (set OPENRIG_URL=${r.endpoint} to check it)`);
  }
  const identity = reservedChildIdentity(deps, r, liveness);
  if ("refusal" in identity) return refuse(identity.refusal);
  const childIdentity = identity.recheck;
  // The whole identity read is bounded, the body included: an answer with no readable PID in time is no identity.
  // At the deadline this check's own request and body are aborted, so nothing it opened outlives the decision.
  const probe = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const pid = await Promise.race([
      (async () => {
        const res = await deps.fetch(ctx.check, { signal: probe.signal });
        try { return ((await res.json?.()) as { pid?: unknown } | undefined)?.pid; } catch { return undefined; }
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          probe.abort(new HealthProbeTimeoutError(ctx.check));
          reject(new HealthProbeTimeoutError(ctx.check));
        }, HEALTHZ_PROBE_TIMEOUT_MS);
      }),
    ]);
    if (pid !== r.childPid) {
      return refuse(`the listener at ${ctx.check} names ${typeof pid === "number" ? `PID ${pid}` : "no PID"}, not child PID ${r.childPid}`);
    }
  } catch (error) {
    if (!(error instanceof HealthProbeTimeoutError)) {
      return refuse(`the listener at ${ctx.check} ${isRefusedError(error) ? "now refuses" : `failed (${error instanceof Error ? error.message : String(error)})`}`);
    }
    // No answer in time: the wedge. The child's identity rests on the checks above and the re-check below.
  } finally {
    if (timer) clearTimeout(timer);
    if (!probe.signal.aborted) probe.abort();
  }
  // The listener read may have waited: read liveness and the token again right before the signal.
  const after = childIdentity(" after the listener check");
  if (after) return refuse(after);

  // #3637: mark it before the signal, so no start archives it while this stop verifies the shutdown. A reservation
  // that changed refuses, as before; a mark that just couldn't be written doesn't: the stop checks the child again,
  // goes on and says so. If the mark call took the removers' claim, the stop holds it until the shutdown is verified
  // and writes any retention under it, so no start archives the reservation meanwhile.
  let current = r.raw;
  let holding: Extract<ReservationMark, { unwritten: string }> | undefined;
  if (deps.retainStartReservation) {
    const mark = deps.retainStartReservation(file, current, "stopping");
    if ("changed" in mark) return refuse(`the reservation changed while stop was checking it: ${mark.changed}`);
    if ("written" in mark) current = mark.written;
    else {
      // A claim that is not this stop's may be a removal in progress, which only follows a dead child, or a start finishing
      // this launch, whose child is alive and which holds it for its publication only. Either way the stop checks the
      // child again and goes on: a person asked for it, and a claim an interrupted operation left must not block every stop.
      const again = childIdentity(" after the stopping mark");
      if (again) { mark.release?.(); return refuse(again); }
      if (mark.release) holding = mark;
      console.warn(`Start reservation ${file}: the "stopping" mark was not written: ${mark.unwritten}; stop checked the child again and goes on.`);
    }
  }
  const verified = (): void => { holding?.release?.(); holding = undefined; };
  try {
    const notBefore = Date.now();
    deps.kill(r.childPid, "SIGTERM");
    const deadline = Date.now() + DAEMON_STOP_WAIT_MS;
    while (deps.isProcessAlive(r.childPid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const present = deps.isProcessAlive(r.childPid);
    const effect = await ctx.listener();
    const observation = `targeted ${ctx.target}; checked ${ctx.check}; start-reservation child PID ${r.childPid} ${present ? "present" : "absent"}; listener ${effect}; SIGTERM requested at ${new Date(notBefore).toISOString()}`;
    // #3637: each retention below is recorded on the reservation, so a later start keeps refusing it; the error says
    // when the record couldn't be written, and why.
    const retained = (reason: string): string => {
      if (!deps.retainStartReservation) return "start reservation retained";
      // Under the claim this stop still holds, if it holds one; then that claim goes.
      const mark = holding?.retry ? holding.retry(reason) : deps.retainStartReservation(file, current, reason);
      verified();
      if ("changed" in mark) return `start reservation changed while stop was verifying: ${mark.changed} (inspect ${file})`;
      if ("unwritten" in mark) {
        mark.release?.();
        const unmarked = current === r.raw ? "; a later start may take it for abandoned" : "";
        return `start reservation kept, but its retention record was not written: ${mark.unwritten}${unmarked} (inspect ${file})`;
      }
      current = mark.written;
      return "start reservation retained";
    };
    if (present) {
      const kept = retained("not-exited");
      throw new Error(`Daemon did not exit after SIGTERM within ${DAEMON_STOP_WAIT_MS}ms; ${observation}` +
        (effect === "responding" ? " (still listening)" : "") + `; ${kept}.`);
    }
    if (effect !== "refused") {
      const kept = retained("listener-unverified");
      throw new Error(`Daemon stop verification is unverified: ${observation}; ${kept}.`);
    }
    const { receipt, receiptPath } = readShutdownReceipt(deps, path.join(home, "daemon.json"));
    if (!(receipt?.pid === r.childPid && Date.parse(receipt.startedAt) >= notBefore)) {
      const kept = retained("no-receipt");
      throw new Error(`Daemon process stopped; ${observation}; drain completion unverified (no matching shutdown receipt); ${kept}. Inspect ${path.join(home, "daemon.log")}.`);
    }
    if (!isCleanShutdown(receipt)) {
      const kept = retained("incomplete-shutdown");
      throw new Error(`Daemon stopped with incomplete shutdown: ${receipt.outcome}; phase=${receipt.phase}; ${observation}. Pending effects are unverified; ${kept}; inspect ${receiptPath}.`);
    }
    // Both PIDs it names are gone: release the reservation, unless it changed meanwhile.
    verified();
    const released = liveness(r.launcherPid) === "dead" ? deps.releaseStartReservation?.(file, current) : undefined;
    if (!released) console.warn(`Start reservation ${file} was not released; inspect it before 'rig daemon start'.`);
    return "stopped";
  } finally {
    verified();
  }
}

/** #3953 — with no daemon record and no start reservation stop can act on, the daemon this home started, identified as
 *  the daemon identifies a database's holder (daemon-db-path.ts): the listener at the checked endpoint names its PID, and
 *  that PID's stdout and stderr are this home's daemon.log, as every start launches its daemon. A process that only owns
 *  the port, or only appears in a lock, is never chosen. */
async function identifyLoggingDaemon(deps: LifecycleDeps, check: string): Promise<{ pid: number; log: string } | { why: string }> {
  const log = resolveLifecycleFile(deps, "daemon.log");
  if (!deps.writesOutputTo) return { why: "this CLI can't read which file a process writes" };
  let pid: unknown;
  // The whole identity read is bounded, the body included, as stopReservedChild's is: a listener that sends its headers
  // and then stalls is no identity. At the deadline the request is aborted, so nothing it opened outlives the decision.
  const probe = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    pid = await Promise.race([
      (async () => {
        const res = await deps.fetch(check, { signal: probe.signal });
        return ((await res.json?.()) as { pid?: unknown } | undefined)?.pid;
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          probe.abort(new HealthProbeTimeoutError(check));
          reject(new HealthProbeTimeoutError(check));
        }, HEALTHZ_PROBE_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    return { why: `the listener at ${check} gave no readable answer (${error instanceof Error ? error.message : String(error)})` };
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!Number.isSafeInteger(pid) || (pid as number) <= 0) return { why: `the listener at ${check} names no PID` };
  const writes = deps.writesOutputTo(pid as number, log);
  if (typeof writes === "object") return { why: `whether PID ${pid} writes ${log} couldn't be read (${writes.failure})` };
  if (!writes) return { why: `the listener at ${check} is PID ${pid}, which doesn't write ${log}, so it isn't shown to be this home's daemon` };
  return { pid: pid as number, log };
}

/** What a stop went through, filled in by stopDaemon for the command that prints it: the OS manager that ran the daemon,
 *  and when it comes back; `warning` when it was signalled here although a manager runs it, or may (a stop that succeeds
 *  says it too). */
export interface StopReport { through?: string; afterStop?: string; warning?: string }

/** OPENRIG_URL naming another daemon than this home's record: what it addresses and the record's own URL, or undefined. */
function addressedElsewhere(state: DaemonState | null): { explicitUrl: string; stateUrl: string } | undefined {
  const explicitUrl = readOpenRigUrl();
  const stateUrl = state ? `http://${formatDaemonHostForUrl(state.host ?? DEFAULT_HOST)}:${state.port}` : undefined;
  return stateUrl && explicitUrl && new URL(explicitUrl).origin !== new URL(stateUrl).origin ? { explicitUrl, stateUrl } : undefined;
}

/** Whether `rig daemon restart` (and stop) would refuse here because OPENRIG_URL names another daemon than this home's
 *  record, as their own check above decides it. An address that can't be compared counts as another. */
export function addressesAnotherDaemon(deps: LifecycleDeps): boolean {
  if (readOpenRigUrl() === undefined) return false;
  try { return addressedElsewhere(readState(deps)) !== undefined; } catch { return true; }
}

export async function stopDaemon(deps: LifecycleDeps, report: StopReport = {}): Promise<"stopped" | "no-target"> {
  let state = readState(deps);
  const configured = resolveConfiguredDaemonTarget();
  const explicitUrl = readOpenRigUrl();
  const stateUrl = state ? `http://${formatDaemonHostForUrl(state.host ?? DEFAULT_HOST)}:${state.port}` : undefined;
  const target = stateUrl ?? explicitUrl?.replace(/\/+$/, "") ?? `http://${formatDaemonHostForUrl(configured.host)}:${configured.port}`;
  if (addressedElsewhere(state)) {
    throw new Error(`Cannot stop safely: addressed ${explicitUrl}/healthz does not match local PID ${state!.pid} at ${stateUrl}/healthz; no signal sent.`);
  }
  const check = `${target}/healthz`;
  const listener = async (): Promise<"responding" | "refused" | "unavailable"> => {
    try {
      await fetchDaemonProbe(deps, check, HEALTHZ_PROBE_TIMEOUT_MS);
      return "responding";
    } catch (error) {
      return isRefusedError(error) ? "refused" : "unavailable";
    }
  };
  // Set when the daemon was identified without its record (#3953): there is no state to preserve or remove.
  let identified: { pid: number; log: string } | undefined;
  if (!state) {
    const effect = await listener();
    const sibling = findSiblingHome(deps);
    if (effect !== "refused" || sibling) {
      const reserved = sibling ? undefined : await stopReservedChild(deps, { target, check, listener });
      if (reserved === "stopped") return reserved;
      // #3953: no record (not an unreadable one), and no reservation stop can act on or a start in progress.
      const found = !sibling && effect === "responding" && !deps.exists(resolveLifecycleFile(deps, "daemon.json"))
        && (!reserved || reserved.olderLock) ? await identifyLoggingDaemon(deps, check) : undefined;
      if (!found || "why" in found) {
        throw new Error(`Daemon state is missing — cannot stop safely. Checked ${check}; listener ${effect}.` +
          (sibling ? ` Resolved home ${sibling.resolvedHome}; live sibling ${sibling.siblingHome}.` : "") +
          (reserved ? ` ${reserved.refusal}` : "") + (found ? ` Not identified as this home's daemon: ${found.why}; no signal sent.` : ""));
      }
      identified = found;
      const { hostname, port } = new URL(target);
      // Not a record: what this stop identified, now; the checks below run on it as on a recorded daemon.
      state = { pid: found.pid, port: Number(port) || 80, host: hostname.replace(/^\[|\]$/g, ""), db: "", startedAt: new Date().toISOString() };
    }
  }
  if (!state) {
    const stateFile = resolveLifecycleFile(deps, "daemon.json");
    if (deps.exists(stateFile)) {
      throw new Error(`Daemon target state is unreadable; drain completion unverified. Checked ${check}; listener refused; no signal sent. Inspect ${stateFile}.`);
    }
    const prior = readShutdownReceipt(deps, stateFile);
    if (prior.present && !isCleanShutdown(prior.receipt)) {
      throw new Error(`Drain completion unverified: local shutdown evidence exists but no target state is recorded; cannot attribute it to ${target}. Checked ${check}; listener refused. Inspect ${prior.receiptPath}.`);
    }
    // No target is not a clean-drain verdict, including after an earlier clean stop.
    return "no-target";
  }
  const stateFile = resolveLifecycleFile(deps, "daemon.json");
  const preserved = identified ? "no daemon.json was recorded" : "state preserved";

  const liveness = deps.processLiveness
    ? deps.processLiveness(state.pid)
    : deps.isProcessAlive(state.pid) ? "alive" : "dead";
  if (liveness === "unknown") {
    throw new Error(`Cannot stop safely: PID ${state.pid} liveness is unknown; no signal sent, ${preserved}.`);
  }
  const pidState = await checkPid(state, deps, liveness);
  if (typeof pidState === "object") {
    throw new Error(`Cannot stop safely: the identity probe was blocked (${pidState.blocked}); no signal sent, ${preserved}.`);
  }
  if (pidState === "not_openrig") {
    throw new Error(`Cannot stop safely: PID ${state.pid} is present but identity is not confirmed at ${check}; no signal sent, ${preserved}.`);
  }

  let notBefore = Date.parse(state.startedAt);
  // Only a signalling stop names a request time: this process's clock just before kill, not delivery.
  let requested = "";
  let requestId: string | undefined;
  let signal = pidState !== "dead";
  // Set when the check below couldn't read: the stop goes ahead as identified, and its report says so.
  let unread = "";
  // A daemon an OS manager runs is stopped through it, so the manager doesn't start it again (a stop that runs past its
  // budget exits 1, which Restart=on-failure and KeepAlive restart). Read before the identity recheck, right before the signal.
  const owner = signal ? await managerRunning(deps, state.pid) : undefined;
  if (signal && identified) {
    // A daemon identified without its record is checked again just before the signal: its PID came from an answer a
    // moment ago, and a process given that PID since wouldn't write this home's log. That narrows the gap without
    // closing it, since nothing binds a PID to one process atomically. Only a live PID shown to write elsewhere is
    // refused: one that's gone has stopped (the judgment below reads it), and an unreadable check is no evidence of
    // another process.
    const writes = deps.writesOutputTo?.(state.pid, identified.log);
    if (writes !== true) {
      if (!deps.isProcessAlive(state.pid)) signal = false;
      else if (writes === false) {
        throw new Error(`Cannot stop safely: PID ${state.pid} no longer shows as writing ${identified.log}; no signal sent, ${preserved}.`);
      } else {
        unread = `; whether it still writes ${identified.log} couldn't be read again just before the signal (${writes?.failure ?? "no probe"}), so it was signalled as identified`;
      }
    }
  }
  if (signal) {
    notBefore = Date.now();
    const manager = owner && "manager" in owner ? owner.manager : undefined;
    let through = "";
    if (manager) {
      try {
        await manager.stop();
        through = ` through the ${manager.describe}`;
        report.through = manager.describe;
        report.afterStop = manager.afterStop;
      } catch (error) {
        // The manager couldn't be asked: SIGTERM instead. A clean stop exits 0, which neither manager restarts.
        const why = error instanceof Error ? error.message : String(error);
        through = ` (asking the ${manager.describe} failed: ${why}; SIGTERM sent instead)`;
        report.warning = `The ${manager.describe} runs this daemon, but asking it to stop the daemon failed (${why}), so it was sent SIGTERM instead. A clean stop exits 0, which the manager doesn't restart; it still starts the daemon at the next login.`;
        deps.kill(state.pid, "SIGTERM");
      }
    }
    const unknownOwner = owner && "unknown" in owner ? `; whether an OS manager runs it couldn't be read (${owner.unknown}), and one would start again a daemon whose stop isn't clean` : "";
    if (owner && "unknown" in owner) {
      report.warning = `Whether an OS manager runs this daemon couldn't be read (${owner.unknown}), so it was sent SIGTERM here. If one does, it starts the daemon again unless the stop is clean, and at the next login.`;
    }
    requested = manager
      ? `; stop requested${through} at ${new Date(notBefore).toISOString()}${unread}`
      : `; ${deps.requestStop ? "graceful stop" : "SIGTERM"} requested at ${new Date(notBefore).toISOString()}${unread}${unknownOwner}`;
    if (manager) { /* asked above */ }
    else if (deps.requestStop) requestId = (await deps.requestStop(state))?.requestId;
    else deps.kill(state.pid, "SIGTERM");
    // One signal. An already-exited target goes straight to the same judgment.
    const deadline = Date.now() + DAEMON_STOP_WAIT_MS;
    while (deps.isProcessAlive(state.pid) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  const present = deps.isProcessAlive(state.pid);
  const effect = await listener();
  const observation = `targeted ${target}; checked ${check}; PID ${state.pid} ${present ? "present" : "absent"}; listener ${effect}${requested}`;
  if (present) {
    throw new Error(`Daemon did not exit after SIGTERM within ${DAEMON_STOP_WAIT_MS}ms; ${observation}` +
      (effect === "responding" ? " (still listening)" : "") + `; ${identified ? preserved : "state file preserved"}.`);
  }
  if (effect !== "refused") throw new Error(`Daemon stop verification is unverified: ${observation}; ${preserved}.`);

  const { receipt, receiptPath } = readShutdownReceipt(deps, stateFile);
  if (requestId ? receipt?.pid !== state.pid || receipt.requestId !== requestId : !receiptMatchesState(receipt, state, notBefore)) {
    throw new Error(`Daemon process stopped; ${observation}; drain completion unverified (no matching shutdown receipt); ${preserved}. Inspect ${path.join(path.dirname(stateFile), "daemon.log")}.`);
  }
  if (!isCleanShutdown(receipt)) {
    throw new Error(`Daemon stopped with incomplete shutdown: ${receipt!.outcome}; phase=${receipt!.phase}; ${observation}. Pending effects are unverified; ${preserved}; inspect ${receiptPath}.`);
  }
  removeMatchingState(deps, stateFile, state);
  if (identified) {
    console.warn(`daemon.json was missing, so this stop identified the daemon: PID ${identified.pid} answered ${check} with its PID and writes ${identified.log}${unread}. It stopped cleanly; 'rig daemon start' records a new daemon.json.`);
  }
  return "stopped";
}

/** What `rig daemon restart` did: `manager` through the OS manager that ran the daemon; `stop-start` this CLI's stop and then
 *  a start (which goes through the manager when one is on); `start` when no daemon ran. `drain`: whether the daemon it
 *  replaced recorded a clean shutdown, for a restart through the manager (the stop path checks its own). */
export interface RestartedDaemon {
  started: StartedDaemon;
  how: "manager" | "stop-start" | "start";
  previousPid?: number;
  drain?: { clean: true } | { clean: false; why: string };
  stop?: StopReport;
}

/** `rig daemon restart`: through the OS manager when it runs the daemon (systemctl --user restart; under launchd SIGTERM,
 *  then a start), else `rig daemon stop` then `rig daemon start`. The tmux server and its seats keep running either way. */
export async function restartDaemon(opts: StartOptions, deps: LifecycleDeps): Promise<RestartedDaemon> {
  const status = await getDaemonStatus(deps);
  if (status.state === "stopped" || status.state === "stale") return { started: await startDaemon(opts, deps), how: "start" };
  if (status.state === "unverified") {
    const guard = statusGuardMessage(status);
    throw new Error(`Not restarted: ${guard.fact} ${guard.action}`);
  }
  const state = readState(deps);
  // OPENRIG_URL addresses another daemon than this home's record: neither is restarted, as the stop below refuses it.
  const elsewhere = addressedElsewhere(state);
  if (elsewhere) {
    throw new Error(`Not restarted: addressed ${elsewhere.explicitUrl}/healthz does not match local PID ${state!.pid} at ${elsewhere.stateUrl}/healthz; nothing was restarted.`);
  }
  const owner = state ? await managerRunning(deps, state.pid) : undefined;
  if (state && owner && "manager" in owner) {
    const { manager } = owner;
    const logOffset = deps.fileSize?.(LOG_FILE) ?? Buffer.byteLength(deps.readFile(LOG_FILE) ?? "");
    const requestedAt = Date.now();
    try { await manager.restart(); }
    catch (error) { throw new ManagedStartError("manager", error instanceof Error ? error.message : String(error)); }
    // The old daemon's own shutdown runs first (up to its 10 s budget), then the manager starts the new one.
    const pid = await waitForManagedPid(manager, deps, { notPid: state.pid, waitMs: DAEMON_STOP_WAIT_MS + MANAGER_PID_WAIT_MS });
    if (typeof pid === "object") {
      throw new ManagedStartError("daemon", `${manager.describe} was asked to restart the daemon (pid ${state.pid}), but which PID it runs now couldn't be read (${pid.unread}). Check it with rig daemon status.`);
    }
    if (pid === undefined) {
      throw new ManagedStartError("daemon", `${manager.describe} was asked to restart the daemon (pid ${state.pid}), but names no new one.${endedBecause(deps, logOffset)} Check it with rig daemon status.`);
    }
    const started = await awaitManagedDaemon(opts, deps, manager, pid, logOffset);
    const { receipt, receiptPath } = readShutdownReceipt(deps, resolveLifecycleFile(deps, "daemon.json"));
    const drain = receiptMatchesState(receipt, state, requestedAt) && isCleanShutdown(receipt) ? { clean: true as const }
      : { clean: false as const, why: receiptMatchesState(receipt, state, requestedAt)
        ? `it recorded ${receipt!.outcome} at phase ${receipt!.phase}; inspect ${receiptPath}`
        : `no shutdown receipt names pid ${state.pid} since the restart; inspect ${receiptPath} and ${LOG_FILE}` };
    return { started, how: "manager", previousPid: state.pid, drain };
  }
  const stop: StopReport = {};
  await stopDaemon(deps, stop);
  return { started: await startDaemon(opts, deps), how: "stop-start", ...(state ? { previousPid: state.pid } : {}), stop };
}

/** RULING 1ae863d2 — positive-down evidence classifier (lockstep with the daemon's
 *  crash-cart-detect semantics): ONLY a connection refusal is strong down evidence;
 *  a timeout / abort / anything else never proves the daemon dead. */
function isRefusedError(err: unknown): boolean {
  if (err instanceof SandboxProxyError) return false;
  if (!(err instanceof Error)) return false;
  const cause = (err as Error & { cause?: { code?: string } }).cause;
  const code = (err as Error & { code?: string }).code;
  return cause?.code === "ECONNREFUSED" || code === "ECONNREFUSED" || /refused/i.test(err.message);
}

/** RULING 1ae863d2 — best-effort wrong-home detection: a HOME-MOVED marker in the resolved
 *  home, else a live sibling `.openrig*` home (daemon.json with an alive pid) beside it.
 *  Never throws — a failed scan just yields no hint. */
function findSiblingHome(deps: LifecycleDeps): DaemonStatus["siblingHint"] {
  try {
    const home = deps.homeDir ?? OPENRIG_DIR;
    const marker = path.join(home, "HOME-MOVED");
    if (deps.exists(marker)) {
      const target = deps.readFile(marker)?.trim();
      if (target) return { resolvedHome: home, siblingHome: target, moved: true };
    }
    if (!deps.listDir) return undefined;
    const parent = path.dirname(home);
    const self = path.basename(home);
    for (const entry of deps.listDir(parent)) {
      if (!entry.startsWith(".openrig") || entry === self) continue;
      const sibling = path.join(parent, entry);
      const stateFile = path.join(sibling, "daemon.json");
      if (!deps.exists(stateFile)) continue;
      const raw = deps.readFile(stateFile);
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as { pid?: number };
        if (typeof parsed.pid === "number" && deps.isProcessAlive(parsed.pid)) {
          return { resolvedHome: home, siblingHome: sibling };
        }
      } catch {
        continue;
      }
    }
  } catch {
    // best-effort only
  }
  return undefined;
}

/** T2 — read-only: the live launcher (else child) PID named by a start reservation, or undefined
 *  when there is no reservation, it is unreadable, or every PID it names is dead. */
function liveStartReservation(deps: LifecycleDeps): DaemonStatus["startPending"] {
  const reservation = pendingStartEndpoint(deps);
  return reservation && { pid: reservation.pid, ...(reservation.since ? { since: reservation.since } : {}) };
}

/** The same read, with the endpoint the reservation's child was launched at: start's preflight lets that child hold
 *  that port, since the start then checks it against the reservation before anything else. */
export function pendingStartEndpoint(deps: LifecycleDeps): { pid: number; since?: string; host?: string; port?: number } | undefined {
  const reservation = observeStartReservation({
    home: deps.homeDir ?? OPENRIG_DIR,
    bootId: deps.bootId?.(),
    readFile: (file) => deps.exists(file) ? deps.readFile(file) : null,
    processLiveness: (pid) => deps.processLiveness
      ? deps.processLiveness(pid) : deps.isProcessAlive(pid) ? "alive" : "dead",
  });
  if (!reservation || reservation.liveness === "dead" || reservation.pid === undefined) return undefined;
  return { pid: reservation.pid, ...(reservation.since ? { since: reservation.since } : {}),
    ...(reservation.host ? { host: reservation.host } : {}), ...(reservation.port ? { port: reservation.port } : {}) };
}

/** Whose daemon answered at this home's address when this home has no record of one: the /healthz host id against this
 *  home's own, the comparison DaemonClient.localInstanceId makes. The same id is this home's daemon (nothing to add);
 *  another id is another home's (named when one home beside this one holds that id in its own database); an id missing
 *  on either side can't be told. This home's database is read only when the daemon reported an id. */
async function noRecordOwner(deps: LifecycleDeps, ev: { selfHostId?: string; pid?: number }): Promise<Pick<DaemonStatus, "otherHome" | "ownerUnread">> {
  if (!ev.selfHostId) return { ownerUnread: "daemon" };
  const own = await resolveOriginSelfHostId(deps).catch(() => undefined);
  if (!own) return { ownerUnread: "home" };
  if (own === ev.selfHostId) return {};
  const home = await siblingHomeWithId(deps, ev.selfHostId);
  return { otherHome: { resolvedHome: deps.homeDir ?? OPENRIG_DIR, hostId: ev.selfHostId, ownHostId: own,
    ...(ev.pid !== undefined ? { pid: ev.pid } : {}), ...(home ? { home } : {}) } };
}

/** The one home beside this one whose own database holds `hostId`, the id the answering daemon reported: that daemon's
 *  home, shown by the same identity read as this home's own, and not by a PID that a stale daemon.json may still name.
 *  Each home's database is the one it chooses for itself (resolveHomeDb: its configured db.path, else its last launch's
 *  --db, else its default), opened at the path as written. None is named when two or more homes hold the id (a copied
 *  home, or a shared host.name), or when a home's database can't be told from here or is there but can't be read, since
 *  that home might be the one. Never throws: a failed read just names none. */
async function siblingHomeWithId(deps: LifecycleDeps, hostId: string): Promise<string | undefined> {
  if (!deps.listDir) return undefined;
  try {
    const { readOriginAt } = await import("./local-origin.js");
    const { resolveHomeDb } = await import("./local-db.js");
    const home = deps.homeDir ?? OPENRIG_DIR;
    const parent = path.dirname(home);
    const homes = deps.listDir(parent).filter((entry) => entry.startsWith(".openrig") && entry !== path.basename(home))
      .map((entry) => ({ home: path.join(parent, entry), db: resolveHomeDb(path.join(parent, entry)) }));
    if (homes.some(({ db }) => db === undefined)) return undefined;
    const ids = homes.map(({ db }) => readOriginAt(db!));
    if (ids.includes(null)) return undefined;
    const holders = homes.filter((_, i) => ids[i] === hostId);
    return holders.length === 1 ? holders[0]!.home : undefined;
  } catch {
    return undefined;
  }
}

export async function getDaemonStatus(
  deps: LifecycleDeps,
  options: GetDaemonStatusOptions = {},
): Promise<DaemonStatus> {
  // If OPENRIG_URL is set, probe that URL rather than targeting daemon.json. Commands reach
  // it through getDaemonUrl's http://host:port rebuild, so only a plain http origin uses
  // the normalized form; any other URL is probed as written, exactly as before.
  const rawOpenrigUrl = readOpenRigEnv("OPENRIG_URL", "RIGGED_URL");
  const normalizedOpenrigUrl = readOpenRigUrl();
  const openrigUrl = normalizedOpenrigUrl !== undefined && isPlainHttpOrigin(normalizedOpenrigUrl)
    ? normalizedOpenrigUrl
    : rawOpenrigUrl;
  if (openrigUrl) {
    // An unverified daemon keeps the endpoint it was probed at, so a command can still make its request.
    const endpoint = (() => {
      try {
        const url = new URL(openrigUrl);
        const host = url.hostname || DEFAULT_HOST;
        const loopback = host.toLowerCase() === "localhost" || host === "[::1]" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
        return { port: Number(url.port) || DEFAULT_PORT, host, ...(!loopback ? { explicitRemote: true } : {}), ...(url.protocol === "https:" ? { origin: url.origin } : {}) };
      } catch {
        return {};
      }
    })();
    // OPENRIG_HEADERS_FILE's headers go on the probe too (an entrance in front of the daemon may need them for /healthz as well).
    // A file that can't be read leaves the daemon unverified, never probed without them.
    const headersFile = readOpenRigEnv("OPENRIG_HEADERS_FILE");
    let probeHeaders: Record<string, string> | undefined;
    if (headersFile) {
      const read = readHostHeaders({ id: "OPENRIG_URL", headers_file: headersFile });
      if (!read.ok) return { state: "unverified", ...endpoint, headersFileProblem: read.detail };
      probeHeaders = read.headers;
    }
    try {
      const res = await probeHealthzWithSettle(deps, `${openrigUrl}/healthz`, probeHeaders);
      // A redirect that wasn't followed came from the entrance (a sign-in door; an expired pass, say), not the daemon behind it:
      // that daemon wasn't checked, so it's unverified, never unhealthy. The daemon's own non-OK answers stay unhealthy.
      if (probeHeaders && res.status !== undefined && res.status >= 300 && res.status < 400) {
        return { state: "unverified", ...endpoint, entranceRedirect: res.status };
      }
      // A 401, or the door's distinctive 403 body, leaves the daemon behind it unchecked. The health probe already
      // consumed its finite body inside its deadline; a failed JSON read keeps the original HTTP status meaning.
      let refusalBody: string | undefined;
      if (probeHeaders && Object.keys(probeHeaders).length > 0 && res.status === 403) {
        try { refusalBody = JSON.stringify(await res.json?.()); } catch { /* Not an identifiable door response. */ }
      }
      const refused = probeHeaders && res.status !== undefined ? openRigUrlRefusalProblem(probeHeaders, res.status, { frontDoor: res.frontDoor, body: refusalBody }) : undefined;
      if (refused) return { state: "unverified", ...endpoint, entranceRefusal: refused };
      const ev = await readHealthEvidence(res);
      const url = new URL(openrigUrl);
      // Match the port actually probed, not status's fallback when the URL omits a port.
      const probedPort = url.port ? Number(url.port) : url.protocol === "http:" ? 80 : url.protocol === "https:" ? 443 : undefined;
      const recorded = !("explicitRemote" in endpoint) && probedPort !== undefined && ev.pid !== undefined ? readState(deps) : null;
      const noRecord = !("explicitRemote" in endpoint) && !readState(deps);
      return {
        state: "running", port: Number(url.port) || DEFAULT_PORT, host: url.hostname || DEFAULT_HOST, ...(url.protocol === "https:" ? { origin: url.origin } : {}),
        ...(noRecord ? { restartMayRefuse: "no-record" as const } : {}),
        healthy: ev.healthy, reason: ev.reason, eventLoop: ev.eventLoop,
        ...(ev.databaseWarnings ? { databaseWarnings: ev.databaseWarnings } : {}), ...(ev.terminals ? { terminals: ev.terminals } : {}),
        ...(ev.backgroundWork ? { backgroundWork: ev.backgroundWork } : {}), ...(ev.listeners ? { listeners: ev.listeners } : {}),
        ...(ev.version ? { version: ev.version } : {}),
        ...(recorded && recorded.port === probedPort && ev.pid === recorded.pid ? { pid: recorded.pid } : {}),
        ...(recorded && recorded.port === probedPort ? describedBearerChecks(recorded, ev.pid) : {}),
      };
    } catch (err) {
      if (err instanceof SelectedEndpointError) throw err;
      // 1ae863d2: refusal = positive down; anything else (timeout/wedged/blocked) = unverified.
      if (!isRefusedError(err)) return { state: "unverified", ...endpoint, ...probeErrorCodeOf(err) };
      // #2860: a loopback URL that is this home's recorded daemon is judged like the record: a refusal
      // alone proves nothing from a shell that can't see the pid. No record for it keeps the plain rule.
      const recorded = "explicitRemote" in endpoint ? null : readState(deps);
      if (!recorded || recorded.port !== ("port" in endpoint ? endpoint.port : undefined)) return { state: "stopped" };
      const recordedHost = recorded.host ?? DEFAULT_HOST;
      const recordedLiveness: ProcessLiveness = deps.processLiveness
        ? deps.processLiveness(recorded.pid)
        : deps.isProcessAlive(recorded.pid) ? "alive" : "dead";
      const { receipt } = readShutdownReceipt(deps, resolveLifecycleFile(deps, "daemon.json"));
      if ((receiptMatchesState(receipt, recorded) && isCleanShutdown(receipt))
        || (recordedLiveness === "dead" && sharesPidNamespace(recorded, deps))) return { state: "stopped" };
      const startPending = liveStartReservation(deps);
      return {
        state: "unverified", pid: recorded.pid, port: recorded.port, host: recordedHost, ...(startPending ? { startPending } : {}),
        ...(recordedLiveness !== "alive" && !startPending ? { pidUnseen: true as const } : {}), ...probeErrorCodeOf(err),
      };
    }
  }

  const state = readState(deps);
  if (!state) {
    const configured = resolveConfiguredDaemonTarget();
    try {
      const res = await probeHealthzWithSettle(deps, `http://${formatDaemonHostForUrl(configured.host)}:${configured.port}/healthz`);
      const ev = await readHealthEvidence(res);
      const health = {
        healthy: ev.healthy,
        reason: ev.reason,
        eventLoop: ev.eventLoop,
        ...(ev.databaseWarnings ? { databaseWarnings: ev.databaseWarnings } : {}), ...(ev.terminals ? { terminals: ev.terminals } : {}), ...(ev.backgroundWork ? { backgroundWork: ev.backgroundWork } : {}), ...(ev.listeners ? { listeners: ev.listeners } : {}),
        ...(ev.version ? { version: ev.version } : {}),
      };
      // Only an address answered: whose daemon is it? Another home's is said (status reads unverified); commands use it either
      // way, so what it reported about itself (its terminals, background work, version) is kept for them, as for this home's.
      const owner = await noRecordOwner(deps, ev);
      if (owner.otherHome) return { state: "unverified", port: configured.port, host: configured.host, otherHome: owner.otherHome, ...health };
      return {
        state: "running",
        restartMayRefuse: "no-record",
        ...owner,
        port: configured.port,
        host: configured.host,
        ...health,
      };
    } catch (err) {
      // #5755: a selected home's command whose record went away stops here, never probing the configured or default daemon.
      if (err instanceof SelectedEndpointError) throw err;
      // 1ae863d2: the resolved home has NO daemon state — before asserting anything,
      // look for a live sibling home / HOME-MOVED marker (the wrong-home class).
      const siblingHint = findSiblingHome(deps);
      // T2: a refused listener under a live start reservation is a launch in progress, not down.
      const refused = isRefusedError(err);
      const startPending = refused ? liveStartReservation(deps) : undefined;
      if (siblingHint) return { state: "unverified", siblingHint, ...probeErrorCodeOf(err), ...(startPending ? { startPending } : {}) };
      if (refused && !startPending) return { state: "stopped" };
      return refused
        ? { state: "unverified", port: configured.port, host: configured.host, startPending, ...probeErrorCodeOf(err) }
        : { state: "unverified", port: configured.port, host: configured.host, ...probeErrorCodeOf(err) };
    }
  }

  let liveness: ProcessLiveness = deps.processLiveness
    ? deps.processLiveness(state.pid)
    : deps.isProcessAlive(state.pid) ? "alive" : "dead";
  // #2860: down needs positive evidence: the daemon's clean-shutdown receipt, or a missing pid seen
  // from the daemon's own pid namespace. Elsewhere a missing pid may just be invisible.
  const stateFile = resolveLifecycleFile(deps, "daemon.json");
  const { receipt } = readShutdownReceipt(deps, stateFile);
  const cleanShutdown = receiptMatchesState(receipt, state) && isCleanShutdown(receipt);
  if (liveness === "dead") {
    if (cleanShutdown && options.cleanupStaleState !== false) {
      // A status read must not erase the identity needed to judge a failed stop.
      removeMatchingState(deps, stateFile, state);
    }
    if (cleanShutdown || sharesPidNamespace(state, deps)) return { state: "stale" };
    liveness = "unknown";
  }

  const host = state.host ?? DEFAULT_HOST;
  if (liveness === "unknown") {
    // #275: this shell can neither signal nor inspect the recorded PID (a sandbox, or another
    // user's process). Never call that stale; let the daemon answer, and touch no state file.
    try {
      const res = await probeHealthzWithSettle(deps, `http://${formatDaemonHostForUrl(host)}:${state.port}/healthz`);
      const ev = await readHealthEvidence(res);
      return { state: "running", restartMayRefuse: "pid-unseen", port: state.port, host, pid: state.pid, healthy: ev.healthy, reason: ev.reason, eventLoop: ev.eventLoop, ...(ev.databaseWarnings ? { databaseWarnings: ev.databaseWarnings } : {}), ...(ev.terminals ? { terminals: ev.terminals } : {}), ...(ev.backgroundWork ? { backgroundWork: ev.backgroundWork } : {}),
        ...(ev.listeners && (ev.pid === undefined || ev.pid === state.pid) ? { listeners: ev.listeners } : {}),
        ...(ev.version ? { version: ev.version } : {}), ...describedBearerChecks(state, ev.pid) };
    } catch (err) {
      if (err instanceof SelectedEndpointError) throw err;
      // 1ae863d2: refusal = positive down; anything else (timeout/wedged/blocked) = unverified.
      // T2: unless a live start reservation says a launch is in progress.
      if (isRefusedError(err)) {
        const startPending = liveStartReservation(deps);
        if (startPending) return { state: "unverified", pid: state.pid, port: state.port, host, startPending, ...probeErrorCodeOf(err) };
        // #2860: a refusal from a shell that can't see the pid proves nothing without a clean shutdown.
        return cleanShutdown ? { state: "stopped" } : { state: "unverified", pid: state.pid, port: state.port, host, pidUnseen: true, ...probeErrorCodeOf(err) };
      }
      return { state: "unverified", pid: state.pid, port: state.port, host, ...probeErrorCodeOf(err) };
    }
  }

  // Process alive — check healthz
  let healthy = false;
  let reason: DaemonStatus["reason"];
  let eventLoop: DaemonEventLoopEvidence | undefined;
  let databaseWarnings: string[] | undefined;
  let terminals: DaemonTerminalsEvidence | undefined;
  let backgroundWork: DaemonStatus["backgroundWork"];
  let listeners: DaemonStatus["listeners"];
  let version: DaemonBuild | undefined;
  let probeFailure: Pick<DaemonStatus, "probeErrorCode"> = {};
  let bearerChecks: Pick<DaemonStatus, "bearerChecks"> = {};
  try {
    const res = await probeHealthzWithSettle(deps, `http://${formatDaemonHostForUrl(host)}:${state.port}/healthz`);
    const ev = await readHealthEvidence(res);
    healthy = ev.healthy;
    reason = ev.reason;
    eventLoop = ev.eventLoop;
    databaseWarnings = ev.databaseWarnings;
    terminals = ev.terminals;
    backgroundWork = ev.backgroundWork;
    if (ev.pid === undefined || ev.pid === state.pid) listeners = ev.listeners;
    version = ev.version;
    bearerChecks = describedBearerChecks(state, ev.pid);
  } catch (err) {
    if (err instanceof SelectedEndpointError) throw err;
    if (err instanceof SandboxProxyError) {
      return { state: "unverified", port: state.port, host, pid: state.pid, ...probeErrorCodeOf(err) };
    }
    // OPR.0.4.3.21 — pid alive but healthz timed out: the honest wedged-loop
    // signal. Report process-present/unhealthy (NOT "stopped") with the
    // "unresponsive" reason so the operator knows it's the control plane.
    reason = "unresponsive";
    probeFailure = probeErrorCodeOf(err);
  }

  // pid alive = running (state file preserved either way)
  return { state: "running", port: state.port, host, pid: state.pid, healthy, reason, eventLoop, ...(databaseWarnings ? { databaseWarnings } : {}),
    ...(terminals ? { terminals } : {}), ...(backgroundWork ? { backgroundWork } : {}), ...(listeners ? { listeners } : {}),
    ...(version ? { version } : {}), ...probeFailure, ...bearerChecks };
}

/** #275 — keep the OS code of a failed health probe (absent for a timeout). */
function probeErrorCodeOf(err: unknown): Pick<DaemonStatus, "probeErrorCode"> {
  const code = connectionErrorCode(err);
  return code ? { probeErrorCode: code } : {};
}

export function readLogs(deps: LifecycleDeps): string | null {
  const logFile = resolveLifecycleFile(deps, "daemon.log");
  if (!deps.exists(logFile)) return null;
  return deps.readFile(logFile);
}

export function tailLogs(deps: LifecycleDeps, opts: { follow: boolean }): void {
  const logFile = resolveLifecycleFile(deps, "daemon.log");
  if (!deps.exists(logFile)) return;

  const args = [fileURLToPath(new URL("./log-tail.js", import.meta.url)), logFile, ...(opts.follow ? ["--follow"] : [])];
  deps.spawn(process.execPath, args, {
    env: process.env as Record<string, string>,
    stdio: "inherit" as unknown,
    detached: false,
  });
}

function readDatabaseWarnings(value: unknown): string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string") ? value : [];
}

/**
 * OPR.0.4.3.21 — read event-loop wedge evidence from a healthz probe result.
 * A plain `{ ok: true }` (mocks, or a monitor-less daemon) → healthy with no
 * evidence. When the enriched body carries an `eventLoop` block, its `healthy`
 * verdict is honored (a starved loop that still answers healthz reports
 * process-present/unhealthy with the loop-lag evidence attached).
 */
async function readHealthEvidence(
  res: { ok: boolean; json?: () => Promise<unknown> },
): Promise<{ healthy: boolean; reason?: DaemonStatus["reason"]; eventLoop?: DaemonEventLoopEvidence; databaseWarnings?: string[];
  terminals?: DaemonTerminalsEvidence; backgroundWork?: DaemonStatus["backgroundWork"]; listeners?: DaemonListenerEvidence; pid?: number; version?: DaemonBuild;
  selfHostId?: string }> {
  if (!res.ok) return { healthy: false };
  if (!res.json) return { healthy: true };
  try {
    const body = (await res.json()) as { eventLoop?: Partial<DaemonEventLoopEvidence>; databaseWarnings?: unknown; terminals?: unknown; backgroundWork?: unknown; pid?: unknown; selfHostId?: unknown } | null;
    const version = readDaemonBuild(body);
    const warnings = readDatabaseWarnings(body?.databaseWarnings);
    const terminals = readTerminalsEvidence(body?.terminals);
    // #3315: the terminals ride along and never change `healthy`: the daemon up and its terminals reachable are two facts.
    const backgroundWork = readBackgroundWork(body?.backgroundWork);
    // #4181: the PID that answered, which a record's bearer checks must name to describe this daemon.
    const pid = typeof body?.pid === "number" ? body.pid : undefined;
    const listeners = readDaemonListenerEvidence(body);
    // Which home's daemon this is (the id it minted in its database), as the words may print it.
    const selfHostId = typeof body?.selfHostId === "string" && body.selfHostId.length > 0 && body.selfHostId.length <= 256
      && !/[\x00-\x1f\x7f]/.test(body.selfHostId) ? body.selfHostId : undefined;
    const context = { ...(warnings.length ? { databaseWarnings: warnings } : {}), ...(terminals ? { terminals } : {}), ...(backgroundWork ? { backgroundWork } : {}),
      ...(pid !== undefined ? { pid } : {}), ...(listeners ? { listeners } : {}), ...(version ? { version } : {}), ...(selfHostId ? { selfHostId } : {}) };
    const el = body?.eventLoop;
    if (el && typeof el.healthy === "boolean" && typeof el.lagMeanMs === "number") {
      const eventLoop: DaemonEventLoopEvidence = {
        lagMeanMs: el.lagMeanMs,
        lagP99Ms: typeof el.lagP99Ms === "number" ? el.lagP99Ms : 0,
        utilization: typeof el.utilization === "number" ? el.utilization : 0,
        lastTickAgeMs: typeof el.lastTickAgeMs === "number" ? el.lastTickAgeMs : 0,
        healthy: el.healthy,
      };
      return el.healthy
        ? { healthy: true, eventLoop, ...context }
        : { healthy: false, reason: "event-loop-starved", eventLoop, ...context };
    }
    return { healthy: true, ...context };
  } catch {
    // Body absent / not JSON — treat as plain healthy (res.ok already true).
  }
  return { healthy: true };
}

/** The build one recorded daemon reports, read from its own /healthz (its record's host and port), never the daemon an
 *  OPENRIG_URL names: what blocked a start is described, whatever this shell's environment points at. One bounded read:
 *  the build, or why there's none (it didn't answer or couldn't be read, or it answered with no version stamp). */
export async function readRecordedDaemonBuild(deps: LifecycleDeps, state: Pick<DaemonState, "host" | "port">): Promise<
  { build: DaemonBuild } | { unread: "unreachable" | "no_stamp" }> {
  try {
    const res = await fetchDaemonProbe(deps, `http://${formatDaemonHostForUrl(state.host ?? DEFAULT_HOST)}:${state.port}/healthz`, STATUS_PROBE_DEADLINE_MS);
    if (!res.ok || !res.json) return { unread: "unreachable" };
    const build = readDaemonBuild(await res.json());
    // It answered, with no version stamp the CLI can read (an unstamped or older daemon, or one it doesn't recognize).
    return build ? { build } : { unread: "no_stamp" };
  } catch { return { unread: "unreachable" }; }
}

/** The /healthz build stamp, kept only when its semver and commit look like the daemon writes them (they're printed). */
function readDaemonBuild(body: unknown): DaemonBuild | undefined {
  const { semver, commit, dirty } = (body ?? {}) as { semver?: unknown; commit?: unknown; dirty?: unknown };
  if (typeof semver !== "string" || semver.length > 64 || !SEMVER.test(semver)) return undefined;
  return { semver, ...(typeof commit === "string" && /^[0-9a-f]{4,64}$/i.test(commit) ? { commit } : {}),
    ...(typeof dirty === "boolean" ? { dirty } : {}) };
}

/** Read only the documented fields from the unauthenticated health response. */
function readBackgroundWork(value: unknown): DaemonStatus["backgroundWork"] {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((raw): NonNullable<DaemonStatus["backgroundWork"]> => {
    if (!raw || typeof raw !== "object") return [];
    const item = raw as Record<string, unknown>;
    if (typeof item.nodeId !== "string" || typeof item.rigId !== "string" || typeof item.sessionName !== "string" || item.state !== "unknown" || typeof item.reason !== "string"
      || typeof item.observedAt !== "string" || !Number.isFinite(Date.parse(item.observedAt))
      || /[\x00-\x1f\x7f]/.test(item.observedAt) || !Array.isArray(item.processes)) return [];
    if ([item.nodeId, item.rigId, item.sessionName].some(text => text.length > 256 || /[\x00-\x1f\x7f]/.test(text))) return [];
    const processes = item.processes.flatMap((entry: unknown) => {
      if (!entry || typeof entry !== "object") return [];
      const process = entry as Record<string, unknown>;
      return Number.isSafeInteger(process.pid) && Number(process.pid) > 0
        && typeof process.startedAt === "string" && Number.isFinite(Date.parse(process.startedAt))
        && !/[\x00-\x1f\x7f]/.test(process.startedAt) && typeof process.command === "string"
        && /^[a-zA-Z0-9._+-]{1,128}$/.test(process.command)
        ? [{ pid: Number(process.pid), startedAt: process.startedAt, command: process.command }] : [];
    });
    return [{ nodeId: item.nodeId, rigId: item.rigId, sessionName: item.sessionName, state: "unknown", reason: item.reason, observedAt: item.observedAt, processes }];
  });
}

/** #3315 — the healthz `terminals` field, kept only when its shape is the one the daemon writes. */
export function readTerminalsEvidence(value: unknown): DaemonTerminalsEvidence | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { state, servers } = value as { state?: unknown; servers?: unknown };
  if (state !== "ok" && state !== "degraded" && state !== "unknown") return undefined;
  if (!Array.isArray(servers)) return undefined;
  const read: DaemonTerminalServerEvidence[] = [];
  for (const server of servers) {
    if (!server || typeof server !== "object") continue;
    const s = server as Record<string, unknown>;
    if (typeof s.socket !== "string" || (s.state !== "reachable" && s.state !== "unreachable" && s.state !== "unknown") || typeof s.since !== "string") continue;
    read.push({ socket: s.socket, state: s.state, since: s.since, ...(typeof s.cause === "string" ? { cause: s.cause } : {}) });
  }
  return { state, servers: read };
}

/** #3315 — the one line `rig status` and `rig ps` print when the daemon cannot reach a terminal server. */
export function terminalsDegradedLine(terminals: DaemonTerminalsEvidence | undefined): string | null {
  const gone = terminals?.servers.filter(server => server.state === "unreachable") ?? [];
  if (!gone.length) return null;
  return gone.map(server => `Terminals: the tmux server on ${server.socket} has not answered since ${server.since}`
    + `${server.cause ? ` (${server.cause})` : ""}. The daemon is up; automatic delivery through this tmux server is currently `
    + "held, and the daemon does not restart it.").join("\n");
}

async function fetchDaemonProbe(deps: LifecycleDeps, url: string, timeoutMs: number, headers?: Record<string, string>): Promise<{ ok: boolean; status?: number; frontDoor?: boolean; json?: () => Promise<unknown> }> {
  // #5755: a selected home's command probes no other daemon, such as the configured or default one after its record is gone.
  assertSelectedEndpoint(url);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      headers ? deps.fetch(url, { headers, redirect: "manual" }) : deps.fetch(url),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new HealthProbeTimeoutError(url)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 51-09 increment 3 — best-effort read of the daemon's boot-reconciled self-host
 * id from `/healthz`, for the CLI-direct send edge (the `From:` triple + the
 * reply-hint self-strip). ONE identity source (rider b): the same `/healthz`
 * field the daemon exposes, fetched on the SAME resolved local-daemon `url` the
 * send already uses — no second resolution path. Bounded by the existing
 * `HEALTHZ_PROBE_TIMEOUT_MS` (one timeout convention, not a new knob). C1
 * fail-open: returns `undefined` on ANY error / timeout / missing field — never
 * throws, never a hard daemon dependency, no new failure mode on the plain send
 * path (the envelope simply renders today's two-part form).
 */
export async function fetchSelfHostId(deps: LifecycleDeps, url: string): Promise<string | undefined> {
  try {
    const base = url.replace(/\/+$/, "");
    const res = await fetchDaemonProbe(deps, `${base}/healthz`, HEALTHZ_PROBE_TIMEOUT_MS);
    if (!res.ok || !res.json) return undefined;
    const body = (await res.json()) as { selfHostId?: unknown } | null;
    const id = body?.selfHostId;
    return typeof id === "string" && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * This host's own identity AND where it came from, for the surfaces that must make the state legible
 * before a cross-machine message fails. Same fail-open contract as `fetchSelfHostId`: unreachable
 * daemon yields undefined rather than a new failure mode.
 */
export async function fetchSelfHostIdentity(
  deps: LifecycleDeps,
  url: string,
): Promise<{ selfHostId: string; selfHostIdSource?: string } | undefined> {
  try {
    const base = url.replace(/\/+$/, "");
    const res = await fetchDaemonProbe(deps, `${base}/healthz`, HEALTHZ_PROBE_TIMEOUT_MS);
    if (!res.ok || !res.json) return undefined;
    const body = (await res.json()) as { selfHostId?: unknown; selfHostIdSource?: unknown } | null;
    const id = body?.selfHostId;
    if (typeof id !== "string" || id.length === 0) return undefined;
    const source = body?.selfHostIdSource;
    return {
      selfHostId: id,
      ...(typeof source === "string" && source.length > 0 ? { selfHostIdSource: source } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Resolve this instance's persisted identity even during an outage; never read it from the target. */
export async function resolveOriginSelfHostId(_deps: LifecycleDeps): Promise<string | undefined> {
  // Imported here, not at the top: it loads better-sqlite3 and yaml, which most commands never reach.
  return (await import("./local-origin.js")).readLocalOrigin();
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * OPR.0.4.2.1 — status-probe-LOCAL bounded settle/retry around fetchDaemonProbe. A single /healthz
 * fetch loses to the post-restart listener bind window (process up but not yet accepting), yielding
 * a false 'down'/'unhealthy'. Retry a HARD-BOUNDED number of attempts with a short backoff so the
 * status probe reflects the ACTUAL /healthz answer. Bounded by construction: a genuine-down answers
 * nothing, every attempt fails, the final error is rethrown (reported as stopped/unhealthy) — never
 * masked, never an unbounded wait. Used ONLY by getDaemonStatus; start/stop/checkPid keep their own
 * timing (start already has its own poll loop).
 */
async function probeHealthzWithSettle(deps: LifecycleDeps, url: string, headers?: Record<string, string>): Promise<{ ok: boolean; status?: number; frontDoor?: boolean; json?: () => Promise<unknown> }> {
  const sleep = deps.sleep ?? defaultSleep;
  // ONE ~5s deadline for the whole status probe. Each attempt gets the REMAINING
  // budget (never a fresh 5s), so a slow-but-answering /healthz is observed within
  // the window. A probe TIMEOUT means the deadline is spent -> stop (no re-allocation);
  // only IMMEDIATE connection errors (the post-restart bind window) retry, bounded by
  // BOTH the attempt cap and the deadline. Genuine connection-refusal exhausts the
  // bounded retries and is rethrown (reported stopped/unhealthy) — never masked.
  const deadline = Date.now() + STATUS_PROBE_DEADLINE_MS;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= STATUS_PROBE_MAX_ATTEMPTS; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      return await fetchDaemonProbe(deps, url, remaining, headers);
    } catch (err) {
      lastErr = err;
      if (err instanceof SandboxProxyError) throw err; // no daemon-down evidence, and no retry of a proxy refusal
      if (err instanceof SelectedEndpointError) throw err; // no request was made, so nothing to retry or judge
      if (err instanceof HealthProbeTimeoutError) break; // deadline spent — do not re-allocate a new window
      if (attempt < STATUS_PROBE_MAX_ATTEMPTS && Date.now() + STATUS_PROBE_RETRY_DELAY_MS < deadline) {
        await sleep(STATUS_PROBE_RETRY_DELAY_MS);
      }
    }
  }
  throw lastErr;
}

// V0.3.1 slice 05 kernel-rig-as-default — forward-fix #3 architectural.
// Poll GET /api/kernel/status until kernel_state reaches ready or
// partial_ready (the two "operator can use the kernel" states) or the
// timeout elapses. Used by `rig daemon start --wait-for-kernel`.
//
// Returns { ok: true, ... } on success; { ok: false, ... } with the
// last observed kernelState + detail for the CLI's 3-part error.
export interface KernelReadyResult {
  ok: boolean;
  kernelState: string | null;
  variant: string | null;
  detail: string | null;
  /** The daemon is restoring an existing kernel a reboot left down, not booting a first one:
   *  whether that restore is still running or has returned. */
  existingRestore?: "in_progress" | "finished";
  /** The kernel started a runtime whose sign-in check couldn't decide: why it wasn't confirmed. */
  signInUnconfirmed?: string;
  /** OPENRIG_URL's entrance stopped the wait before the deadline: its headers file couldn't be read, or it redirected (an expired
   *  pass, say). The wait says nothing about the kernel behind it; the same words are in `detail`. */
  entrance?: string;
}

/** What to tell a person when daemon start skipped the kernel on purpose (kernel_state `skipped`).
 *  The daemon also skips when a kernel rig already exists (kernel-boot.ts); that rig need not be running.
 *  Preserve the daemon's detailed reason when the kernel stayed down or an interrupted restore could not continue. */
/** What a kernel wait stopped by OPENRIG_URL's entrance says: the entrance, not a timeout, and how to get past it. */
export function kernelEntranceMessage(entrance: string): string {
  return `Error: couldn't read the kernel's state through OPENRIG_URL's entrance: ${entrance}.\n`
    + "Fix: renew the pass in OPENRIG_HEADERS_FILE (or make the file readable), then run rig daemon status.";
}

export function skippedKernelMessage(detail: string | null): string {
  const d = detail ?? "";
  return d === "kernel rig already managed"
    ? "Kernel auto-boot skipped (kernel rig already managed). If its seats are not running, for example after a reboot, bring it back with: rig up kernel --existing"
    : d.startsWith("kernel rig already managed") || d.startsWith("Interrupted kernel restore ")
      ? `Kernel auto-boot skipped: ${d}`
      : "Kernel auto-boot skipped (--no-kernel or test mode), including the operator that helps you start a team. To start it later, run rig, set up or select kernel, then start its operator seat.";
}

export type StudioReadiness = {
  state: "not-configured" | "starting" | "ready" | "failed" | "stopping" | "unknown"; url?: string;
  /** What Core changed to get Studio ready; on failure, the real reason and the command that fixes it. */
  notice?: string; reason?: string; command?: string;
};

/** Core stays available while Studio starts; the command waits for the UI's actual readiness. */
export async function waitForStudioReady(
  baseUrl: string,
  deps: Pick<LifecycleDeps, "fetch">,
  timeoutMs = 120_000,
  pollIntervalMs = 250,
): Promise<StudioReadiness> {
  const deadline = Date.now() + timeoutMs;
  let last: StudioReadiness = { state: "unknown" };
  while (Date.now() < deadline) {
    try {
      const response = await deps.fetch(`${baseUrl}/healthz`, {
        signal: AbortSignal.timeout(Math.max(1, Math.min(1_500, deadline - Date.now()))),
      });
      if (response.ok) {
        const body = await response.json?.() as { studio?: Record<string, unknown> } | undefined;
        // Legacy/disabled daemons have no Studio projection; their startup behavior is unchanged.
        if (!body?.studio) return { state: "not-configured" };
        const studio = body.studio, { state, url } = studio;
        const said: Pick<StudioReadiness, "notice" | "reason" | "command"> = Object.fromEntries(["notice", "reason", "command"]
          .filter(key => typeof studio[key] === "string" && studio[key]).map(key => [key, studio[key]]));
        if (state === "ready" && typeof url === "string" && url) return { state, url, ...said };
        if (state === "failed" || state === "stopping") return { state, ...said };
        // A Studio still starting after a rollback says so, as failed and ready do.
        last = state === "starting" ? { state, ...said } : { state: "unknown" };
      }
    } catch { last = { state: "unknown" }; }
    const remaining = deadline - Date.now();
    if (remaining > 0) await new Promise(resolve => setTimeout(resolve, Math.min(pollIntervalMs, remaining)));
  }
  return last;
}

export function kernelStartupFailed(state: string | null | undefined): boolean {
  return state === "auth_blocked" || state === "spec_missing" || state === "bootstrap_failed";
}

export async function waitForKernelReady(
  baseUrl: string,
  timeoutMs: number,
  pollIntervalMs = 500,
): Promise<KernelReadyResult> {
  const ownerClient = new DaemonClient(baseUrl);
  // Resolve the opt-in before starting the wait. Disabled polls retain main's request/deadline flow.
  const checkOwner = ownerClient.localOwnerCheckEnabled();
  const deadline = Date.now() + timeoutMs;
  let last: KernelReadyResult = { ok: false, kernelState: null, variant: null, detail: null };
  while (Date.now() < deadline) {
    // OPENRIG_URL's entrance (a sign-in door) wants its headers on every poll, read for each one as DaemonClient reads them for each
    // request, so a pass renewed during the wait is the one sent; a redirect isn't followed, so they go nowhere else. A file that
    // can't be read ends the wait with its reason, never polls without them.
    let door: Record<string, string>;
    try { door = openRigUrlHeaders(baseUrl); } catch (error) { return { ...last, detail: (error as Error).message, entrance: (error as Error).message }; }
    const redirect = redirectWithHeaders(door, undefined);
    try {
      if (checkOwner) await ownerClient.assertLocalOwner(Math.min(1000, Math.max(1, deadline - Date.now())));
      // Once admitted, keep the final request even if an unknown owner check consumed the remainder.
      const remainingMs = Math.max(1, deadline - Date.now());
      const res = await daemonFetch(baseUrl)(`${baseUrl}/api/kernel/status`, {
        signal: AbortSignal.timeout(remainingMs),
        ...(Object.keys(door).length > 0 ? { headers: door } : {}), ...(redirect ? { redirect } : {}),
      });
      // The entrance redirected or refused (an expired pass, say): no poll will get past it, so say so now rather than at the deadline.
      const redirected = openRigUrlEntranceProblem(door, res.status, { frontDoor: res.headers?.has("x-openrig-front-door") === true, body: await readOpenRigUrlRefusalBody(door, res) });
      if (redirected) return { ...last, detail: `kernel status ${redirected}`, entrance: `kernel status ${redirected}` };
      if (res.ok) {
        const body = (await res.json()) as {
          kernel_state?: string;
          variant?: string | null;
          detail?: string | null;
          existing_restore?: string;
          sign_in_unconfirmed?: string;
        };
        last = {
          ok: body.kernel_state === "ready" || body.kernel_state === "partial_ready",
          kernelState: body.kernel_state ?? null,
          variant: body.variant ?? null,
          detail: body.detail ?? null,
          ...(body.existing_restore === "in_progress" || body.existing_restore === "finished"
            ? { existingRestore: body.existing_restore } : {}),
          ...(typeof body.sign_in_unconfirmed === "string" && body.sign_in_unconfirmed ? { signInUnconfirmed: body.sign_in_unconfirmed } : {}),
        };
        if (last.ok) return last;
        // A restore of an existing kernel that has returned without a ready kernel won't change.
        if (last.existingRestore === "finished") return last;
        // Terminal non-ready states: don't keep polling.
        if (kernelStartupFailed(body.kernel_state) || body.kernel_state === "degraded" || body.kernel_state === "skipped") {
          return last;
        }
      }
    } catch (error) {
      if (error instanceof ForeignLocalDaemonError) return { ...last, detail: error.message };
      // Transient fetch failure; keep polling until the deadline.
    }
    const sleepMs = Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()));
    if (sleepMs <= 0) break;
    await new Promise((r) => setTimeout(r, sleepMs));
  }
  return last;
}
