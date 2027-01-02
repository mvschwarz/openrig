import { Command } from "commander";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import net from "node:net";
import { execSync } from "node:child_process";
import { readTerminalsEvidence, resolveDaemonPath } from "../daemon-lifecycle.js";
import { daemonExposure, daemonListenerLines, interfacesWhenLocal, readDaemonListenerEvidence } from "../daemon-listener-diagnostics.js";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { DaemonClient, ForeignLocalDaemonError, formatDaemonHostForUrl } from "../client.js";
import { ConfigStore } from "../config-store.js";
import { fetchWithTimeout } from "../fetch-with-timeout.js";
import { buildWritableHomeCheck } from "../system-preflight.js";
import {
  CMUX_SETTINGS_DISCLOSURE_PATH,
  isCmuxSocketControlCompatible,
  readCmuxSocketControlModeFromText,
  resolveCmuxSettingsPath,
} from "../cmux-config.js";
import { buildTmuxCaptureFailure, buildTmuxControlFailure, buildTmuxVersionCheckFailure, probeTmuxCapture, probeTmuxControl, tmuxInstallGuidance } from "../tmux-health.js";
import { parse as parseYaml } from "yaml";
import { compareSpecToLive, topologyFromRigSpec, topologyFromLiveLogicalIds } from "@openrig/daemon/spec-conformance";
import { findRig, loginShellPath, recordedRig } from "@openrig/daemon/rig-lookup";
import { shellQuote, shellWord } from "../cross-host-executor.js";
import { classifyNodeVersion } from "../node-support.js";
import { checkProviderReadiness } from "../provider-auth.js";
import { getOpenRigHome, readOpenRigUrl } from "../openrig-compat.js";
import { ROUTING_REPORT_MAX_BYTES, readRoutingReport, routingReportLines, RoutingReportNotOffered, type RoutingFinding } from "../routing-report.js";
import { readBoundedJson } from "../bounded-body.js";
import { isSeatRigState, seatRigLine, seatRigUnknownSummary, type SeatRigState } from "../lib/seat-rig-cli.js";

interface DoctorCheck {
  name: string;
  status: "pass" | "warn" | "fail" | "skipped";
  message: string;
  reason?: string;
  fix?: string;
  /** routing_dependencies only: the report's lines, each with its own possible action. */
  findings?: RoutingFinding[];
  /** seat_rig_cli only: every running agent seat's rig command against the daemon's, as the daemon read it. */
  seats?: SeatRigCliSeat[];
}

/** One running agent seat in the daemon's rig command report (GET /api/seat/rig-cli): how it was read (its launch record,
 *  its processes now, or neither) and its state. */
export type SeatRigCliSeat = { seat: string; runtime?: string | null; read?: "launch_record" | "live" | "none" } & SeatRigState;

export interface DoctorDeps {
  exists: (p: string) => boolean;
  baseDir: string;
  readFile: (path: string) => string | null;
  /** `timeoutMs` bounds one command; without it a command runs to completion, as before. */
  exec: (cmd: string, opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv }) => string;
  checkPort: (port: number, host: string) => Promise<boolean>;
  /** This machine's network interfaces (os.networkInterfaces), read only when the daemon checked runs here. */
  networkInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
  configStore: Pick<ConfigStore, "resolve">;
  platform?: NodeJS.Platform;
  /** Same CODEX_HOME and credential environment used by setup. */
  env?: NodeJS.ProcessEnv;
  mkdirp?: (path: string) => void;
  checkWritable?: (path: string) => void;
  fetch?: (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; json?: () => Promise<unknown> }>;
  /** The caller's effective user id, compared with the one the port's daemon reports. Absent: this process's own;
   *  null: this platform has none. */
  callerUid?: number | null;
  /** How long each part of /healthz and the cmux status response may take (default 2000 ms). */
  ownerReportTimeoutMs?: number;
  /**
   * Build B — path to a rig spec to check against the RUNNING rig of the same name (`--spec`).
   *
   * Supplied explicitly because it cannot be discovered. Nothing persists a running rig's spec
   * path: the `rigs` table has no spec/rigRoot column, `rig_services.rig_root` is empty, and
   * `projection_manifest.source_spec` is empty. The daemon does not remember which file described
   * the rig it is running. Absent, the check SKIPS with that reason rather than passing.
   */
  specPath?: string;
  /** Live seat ids (`<pod>.<member>`) for the spec's rig; null when the topology cannot be read. */
  fetchLiveSpecNodes?: (rigName: string) => Promise<LiveSpecNode[] | null>;
  /** Where `rig` resolves, read with the openrig plugin's own lookup (#4064). Default: that lookup, with the login shell
   *  run through `exec`, and the real file system's realpath. */
  rigLookup?: RigLookup;
}

export interface RigLookup {
  /** OPENRIG_RIG_BIN when it names an executable `rig`, else the first executable `rig` on PATH; null when there's none. */
  findRig: (opts: { env: NodeJS.ProcessEnv }) => string | null;
  /** The PATH a login shell of this user gets; null when none answers. */
  loginShellPath: (opts: { env: NodeJS.ProcessEnv }) => string | null;
  realpath: (file: string) => string;
  /** Starts `file --version` with that PATH, as the plugin starts a login shell's `rig`; what failed when it doesn't.
   *  Default: through doctor's `exec`, bounded at 10 s. */
  starts?: (file: string, opts: { PATH: string }) => { ok: true } | { ok: false; detail: string };
  /** The `node` this doctor runs on, named in the repair when a login PATH lacks one (default: process.execPath). */
  nodeBin?: () => string;
  /** The rig command OpenRig's home records (its node, then the file to run), the plugin's last place to look; null when
   *  there's none. Default: the plugin's own reader. */
  recordedRig?: (opts: { env: NodeJS.ProcessEnv }) => string[] | null;
}

const RIG_START_TIMEOUT_MS = 10_000;

/** Starts `rig --version` with a login shell's PATH through doctor's runner: the npm `rig` runs on the `node` that PATH
 *  gives it, so a `rig` the lookup finds can still fail to start. The first line it printed says why. */
function startsThroughExec(deps: DoctorDeps): NonNullable<RigLookup["starts"]> {
  return (file, { PATH }) => {
    try {
      deps.exec(["env", `PATH=${PATH}`, file, "--version"].map(shellQuote).join(" "), { timeoutMs: RIG_START_TIMEOUT_MS });
      return { ok: true };
    } catch (error) {
      const e = error as { stderr?: unknown; stdout?: unknown; code?: unknown; signal?: unknown };
      if (e.code === "ETIMEDOUT" || (e.signal && !String(e.stderr ?? "").trim())) return { ok: false, detail: `it didn't answer within ${RIG_START_TIMEOUT_MS / 1000} s` };
      // What it printed on stderr, else on stdout: a rig can say why it won't start on either.
      const first = (out: unknown) => String(out ?? "").split("\n").map((row) => row.trim()).find(Boolean);
      const line = first(e.stderr) ?? first(e.stdout);
      return { ok: false, detail: (line ?? "it exited with an error").slice(0, 200) };
    }
  };
}

const DEFAULT_PORT = 7433;
const DOCTOR_HTTP_TIMEOUT_MS = 2000;
const CMUX_SOCKET_CONTROL_FIX = 'In cmux Settings > Automation, select "Automation mode" for Socket Control Mode, or set automation.socketControlMode to "automation" in ~/.config/cmux/cmux.json (older versions use ~/.config/cmux/settings.json; current cmux reads that legacy file only for keys absent from cmux.json). cmux reloads saved settings automatically; rerun `rig doctor` to re-probe without restarting the daemon.';

/** The port's OpenRig daemon, judged by the OS user it reports. /healthz's pid and euid are the daemon's own report,
 *  not authentication, and every line says so. Another user's daemon warns, since a share set up through config alone
 *  looks the same and must keep working; it passes when OPENRIG_URL selects this endpoint on purpose. An owner that can't
 *  be compared, or a body that doesn't arrive in time, warns too. Nothing is stopped or refused here. */
async function listenerOwnerCheck(where: string, base: string, res: { json?: () => Promise<unknown> }, release: () => void,
  deps: DoctorDeps, onBody: (body: unknown) => void = () => {}): Promise<DoctorCheck> {
  const env = deps.env ?? process.env;
  const at = `Port ${where} (${base}, OpenRig home ${getOpenRigHome(env)})`;
  const callerUid = deps.callerUid === undefined ? process.geteuid?.() : deps.callerUid ?? undefined;
  const boundMs = deps.ownerReportTimeoutMs ?? 2000;
  let reported: { pid?: unknown; euid?: unknown } = {};
  let late = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const read = res.json ? res.json() : Promise.resolve(null);
    // Releasing the request after the bound rejects the abandoned read; that's expected, not an error.
    read.catch(() => {});
    const body: unknown = await Promise.race([
      read,
      new Promise<null>(resolve => { timer = setTimeout(() => { late = true; resolve(null); }, boundMs); }),
    ]);
    if (body && typeof body === "object") reported = body as { pid?: unknown; euid?: unknown };
    onBody(body);
  } catch { /* no readable body: the owner stays unknown */ }
  finally { clearTimeout(timer); release(); }
  const pid = Number.isSafeInteger(reported.pid) && (reported.pid as number) > 0 ? `, pid ${reported.pid as number}` : "";
  const euid = Number.isSafeInteger(reported.euid) && (reported.euid as number) >= 0 ? reported.euid as number : undefined;
  const ownDaemon = "To run your own, give this OpenRig home a free port and start its daemon there: rig config set daemon.port <free-port>, then rig daemon start.";
  if (euid === undefined || callerUid === undefined) {
    return {
      name: "port", status: "warn",
      message: `${at} is in use by an OpenRig daemon whose OS user is unknown.`,
      reason: late
        ? `Its /healthz report didn't finish within ${boundMs / 1000} s, so doctor can't tell whether it's yours or another user's on this machine.`
        : euid === undefined
          ? "It doesn't report an effective user id, so doctor can't tell whether it's yours or another user's on this machine."
          : "This platform has no effective user id to compare, so doctor can't tell whether it's yours.",
      fix: `Check that it's yours with rig daemon status. ${ownDaemon}`,
    };
  }
  const reports = `the endpoint reports euid ${euid}${pid}`;
  if (euid === callerUid) return { name: "port", status: "pass", message: `${at} is in use by your OpenRig daemon: ${reports}, the same as yours.` };
  const users = `another OS user: ${reports}; your euid is ${callerUid}`;
  if (sameEndpoint(readOpenRigUrl(env), base)) {
    return { name: "port", status: "pass", message: `${at} is the endpoint OPENRIG_URL selects, served by an OpenRig daemon of ${users}.` };
  }
  return {
    name: "port", status: "warn",
    message: `${at} is in use by an OpenRig daemon of ${users}.`,
    reason: `It isn't this OpenRig home's daemon, unless that user shares it with you: a command that reaches ${base} acts in that user's OpenRig. The pid and euid are the daemon's own report on /healthz, a self-report rather than authentication.`,
    fix: `${ownDaemon} To use a shared daemon on purpose, set OPENRIG_URL to its address.`,
  };
}

/** Whether OPENRIG_URL names this endpoint: the same scheme, host and port, with localhost read as 127.0.0.1. */
function sameEndpoint(url: string | undefined, base: string): boolean {
  if (!url) return false;
  try {
    const [a, b] = [new URL(url), new URL(base)];
    const host = (u: URL) => u.hostname === "localhost" ? "127.0.0.1" : u.hostname;
    return a.protocol === b.protocol && a.port === b.port && host(a) === host(b);
  } catch {
    return url === base;
  }
}

function defaultCheckPort(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(1000);
    socket.on("connect", () => { socket.destroy(); resolve(false); });
    socket.on("error", () => { socket.destroy(); resolve(true); });
    socket.on("timeout", () => { socket.destroy(); resolve(true); });
    socket.connect(port, host);
  });
}

export function runDoctorChecks(deps: DoctorDeps, providerChecks: DoctorCheck[] = checkProviderReadiness(deps, deps.configStore.resolve().provider?.selected)): { checks: DoctorCheck[]; portCheck: Promise<DoctorCheck>; asyncChecks: Promise<DoctorCheck>[] } {
  const checks: DoctorCheck[] = [...providerChecks];
  const platform = deps.platform ?? process.platform;

  // 1. Daemon dist
  const daemonPath = resolveDaemonPath(deps.baseDir, deps.exists);
  const daemonEntry = path.join(daemonPath, "dist/index.js");
  if (deps.exists(daemonEntry)) {
    checks.push({ name: "daemon_dist", status: "pass", message: `Daemon dist found at ${daemonPath}` });
  } else {
    checks.push({
      name: "daemon_dist",
      status: "fail",
      message: "Daemon dist not found.",
      reason: "The daemon compiled output is required to start the OpenRig daemon process.",
      fix: "Run 'npm run build:package' from the repo root, or reinstall with 'npm install -g @openrig/cli'.",
    });
  }

  // 2. UI dist
  const uiDistPath = path.resolve(daemonPath, "..", "ui", "dist", "index.html");
  if (deps.exists(uiDistPath)) {
    checks.push({ name: "ui_dist", status: "pass", message: "UI dist found." });
  } else {
    checks.push({
      name: "ui_dist",
      status: "fail",
      message: "UI dist not found.",
      reason: "The pre-built UI assets are required for the dashboard to render.",
      fix: "Run 'npm run build:package' from the repo root, or reinstall with 'npm install -g @openrig/cli'.",
    });
  }

  // 3. Node version
  const nodeSupport = classifyNodeVersion(process.version);
  if (nodeSupport.kind === "supported") {
    checks.push({ name: "node_version", status: "pass", message: `Node ${process.version}` });
  } else if (nodeSupport.kind === "untested") {
    checks.push({ name: "node_version", status: "warn", message: nodeSupport.message! });
  } else {
    checks.push({
      name: "node_version",
      status: "fail",
      message: nodeSupport.message!,
      reason: nodeSupport.reason,
      fix: nodeSupport.fix,
    });
  }

  // 4. tmux
  const tmuxProbe = probeTmuxControl((cmd) => deps.exec(cmd));
  if (tmuxProbe.code === "not_installed") {
    checks.push({
      name: "tmux",
      status: "fail",
      message: "tmux not found.",
      reason: "OpenRig uses tmux to manage agent sessions.",
      fix: tmuxInstallGuidance(deps.platform),
    });
  } else if (tmuxProbe.code === "not_runnable" || tmuxProbe.code === "check_failed") {
    const failure = buildTmuxVersionCheckFailure(tmuxProbe.code, tmuxProbe.detail ?? "no detail", platform);
    checks.push({ name: "tmux", status: "fail", message: failure.message, reason: failure.reason, fix: failure.fix });
  } else if (tmuxProbe.available && tmuxProbe.version) {
    checks.push({ name: "tmux", status: "pass", message: tmuxProbe.version });
    // #980: a tmux whose server exits on `capture-pane -p` fails every seat at launch.
    const capture = probeTmuxCapture((cmd, opts) => deps.exec(cmd, opts), undefined, platform);
    if (capture.cleanupWarning) checks.push({ name: "tmux_capture_cleanup", status: "skipped", message: capture.cleanupWarning });
    if (capture.status === "fail") {
      const failure = buildTmuxCaptureFailure(tmuxProbe.version, capture.detail, deps.platform);
      checks.push({ name: "tmux_capture", status: "fail", message: failure.message, reason: failure.reason, fix: failure.fix });
    } else {
      checks.push(capture.status === "pass"
        ? { name: "tmux_capture", status: "pass", message: "tmux can capture a pane (checked on a throwaway server)." }
        : { name: "tmux_capture", status: "skipped", message: `Couldn't start a throwaway tmux server to check capture-pane: ${capture.detail}` });
    }
    if (platform === "darwin") {
      const mouseMode = readTmuxMouseMode(deps);
      if (mouseMode === "on") {
        checks.push({
          name: "tmux_mouse",
          status: "pass",
          message: "tmux mouse mode enabled.",
        });
      } else if (mouseMode === "off") {
        checks.push({
          name: "tmux_mouse",
          status: "warn",
          message: "tmux mouse mode appears disabled.",
          reason: "On macOS, scrolling and text selection inside tmux panes is much smoother with mouse mode enabled.",
          fix: "Run `tmux set -g mouse on` for the current tmux server. To keep it enabled, add `set -g mouse on` to `~/.tmux.conf` and reload with `tmux source-file ~/.tmux.conf`.",
        });
      }
    }
  } else {
    const failure = buildTmuxControlFailure(tmuxProbe.detail ?? "unknown tmux control failure");
    checks.push({
      name: "tmux",
      status: "fail",
      message: failure.message,
      reason: failure.reason,
      fix: failure.fix,
    });
  }

  // 5. cmux shell check (optional but recommended for Open CMUX workflows)
  let shellCmuxPassed = false;
  try {
    deps.exec("cmux capabilities --json");
    shellCmuxPassed = true;
    checks.push({
      name: "cmux_shell",
      status: "pass",
      message: "cmux shell control available.",
    });
  } catch (err) {
    try {
      deps.exec("cmux --help");
      const socketMode = platform === "darwin" ? readCmuxSocketControlMode(deps) : null;
      const modeHint = socketMode?.error
        ? ` Likely cause on macOS: ${CMUX_SETTINGS_DISCLOSURE_PATH} is unreadable (${socketMode.error}).`
        : socketMode && !isCmuxSocketControlCompatible(socketMode.mode) && socketMode.source === "default"
        ? ` ${CMUX_SETTINGS_DISCLOSURE_PATH} doesn't set automation.socketControlMode, so this check assumes cmux's default '${socketMode.mode}' (it doesn't read ~/.config/cmux/cmux.json). ${CMUX_SOCKET_CONTROL_FIX}`
        : socketMode && !isCmuxSocketControlCompatible(socketMode.mode)
        ? ` Likely cause on macOS: automation.socketControlMode is '${socketMode.mode}' in ${CMUX_SETTINGS_DISCLOSURE_PATH}. ${CMUX_SOCKET_CONTROL_FIX}`
        : "";
      checks.push({
        name: "cmux_shell",
        status: "warn",
        message: "cmux installed, but control unavailable right now.",
        reason: "OpenRig can run without cmux, but Open CMUX actions and cmux-aware node control will be unavailable until cmux control works.",
        fix: `Open the cmux app, verify control access/socket sharing is enabled for OpenRig, then rerun 'rig doctor'. If you are running this for someone else, tell the user that cmux is optional but required for Open CMUX. If you do not need cmux features, you can ignore this warning.${modeHint}`,
      });
    } catch {
      checks.push({
        name: "cmux_shell",
        status: "warn",
        message: "cmux not found.",
        reason: "OpenRig can run without cmux, but Open CMUX actions and surface control will be unavailable.",
        fix: "Install and launch cmux if you want Open CMUX support. If you are running this for someone else, tell the user that cmux is optional and only needed for Open CMUX workflows.",
      });
    }
    void err;
  }

  // 6. Writable state paths (shared with preflight)
  const config = deps.configStore.resolve();
  const writableCheck = buildWritableHomeCheck(config, getOpenRigHome(deps.env ?? process.env), {
    mkdirp: deps.mkdirp,
    checkWritable: deps.checkWritable,
  });
  checks.push({
    name: writableCheck.name,
    status: writableCheck.ok ? "pass" : "fail",
    message: writableCheck.ok ? "Writable state paths verified." : writableCheck.error ?? "State paths are not writable.",
    reason: writableCheck.reason,
    fix: writableCheck.fix,
  });

  // `rig` where an app started outside a terminal looks it up: a warning at most.
  checks.push(buildRigLoginShellCheck(deps));

  // 7. Port availability (async) — daemon already running on that port counts as OK.
  // OPR.0.4.7 slice-05 item-4b: resolve the daemon host+port ONCE from config and use
  // BOTH for checkPort, healthz, the cmux URL, and messages (a daemon on a non-default
  // configured host/port must not be reported missing). Defaults stay 127.0.0.1:7433.
  const daemonHost = config.daemon.host ?? "127.0.0.1";
  const daemonPort = config.daemon.port ?? DEFAULT_PORT;
  const daemonBase = `http://${formatDaemonHostForUrl(daemonHost)}:${daemonPort}`;
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const healthHeaders = async (controller: AbortController) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        fetchFn(`${daemonBase}/healthz`, { signal: controller.signal }),
        new Promise<null>(resolve => { timer = setTimeout(() => { resolve(null); controller.abort(); }, deps.ownerReportTimeoutMs ?? 2000); }),
      ]);
    } finally { clearTimeout(timer); }
  };
  // Reuse the port check's /healthz body for listener and tmux-server diagnostics.
  let healthBody: unknown = null;
  const portCheck = deps.checkPort(daemonPort, daemonHost).then(async (available): Promise<DoctorCheck> => {
    if (available) {
      return { name: "port", status: "pass", message: `Port ${daemonHost}:${daemonPort} available.` };
    }
    // Port in use — check if it's an OpenRig daemon via healthz, and whose.
    const owner = new AbortController();
    try {
      const res = await healthHeaders(owner);
      if (!res) return {
        name: "port", status: "warn",
        message: `Port ${daemonHost}:${daemonPort} is in use by an unknown listener.`,
        reason: "Its /healthz response headers did not arrive in time, so doctor cannot identify it.",
        fix: `Check the listener on port ${daemonPort} or configure a free port for the daemon.`,
      };
      if (res.ok) return await listenerOwnerCheck(`${daemonHost}:${daemonPort}`, daemonBase, res, () => owner.abort(), deps,
        body => { healthBody = body; });
    } catch { /* not our daemon */ }
    finally { owner.abort(); }
    return {
      name: "port",
      status: "fail",
      message: `Port ${daemonHost}:${daemonPort} is in use by another process.`,
      reason: "The daemon needs this port to serve the API and UI.",
      fix: `Stop the process using port ${daemonPort}, or start the daemon on a different port with: rig daemon start --port <port>`,
    };
  });

  // 8. Daemon cmux control (async, only when shell cmux passed)
  const asyncChecks: Promise<DoctorCheck>[] = [portCheck];
  if (shellCmuxPassed) {
    const daemonCmuxCheck = (async (): Promise<DoctorCheck> => {
      const health = new AbortController();
      try {
        const healthRes = await healthHeaders(health);
        if (!healthRes?.ok) {
          return { name: "cmux_daemon", status: "skipped", message: "Daemon healthz not ok. Skipping daemon cmux check." };
        }
      } catch {
        return { name: "cmux_daemon", status: "skipped", message: "Daemon not reachable. Skipping daemon cmux check." };
      } finally { health.abort(); }

      try {
        let data: { available?: boolean } = {};
        const cmuxRes = await fetchWithTimeout(fetchFn as typeof fetch, `${daemonBase}/api/adapters/cmux/status`, {}, {
          timeoutMs: deps.ownerReportTimeoutMs ?? DOCTOR_HTTP_TIMEOUT_MS,
          timeoutMessage: "Doctor's cmux status read timed out.",
          consumeResponse: async res => {
            if (res.ok && res.json) data = (await res.json()) as { available?: boolean };
            else await res.body?.cancel();
          },
        });
        if (cmuxRes.ok) {
          if (data.available) {
            return { name: "cmux_daemon", status: "pass", message: "Daemon cmux control available." };
          }
          return buildCmuxDaemonWarning(deps, platform);
        }
      } catch { /* fetch failed */ }

      return buildCmuxDaemonWarning(deps, platform);
    })();
    asyncChecks.push(daemonCmuxCheck);
  }

  asyncChecks.push(buildTmuxControlModeCheck(deps, daemonBase));
  asyncChecks.push(portCheck.then((): DoctorCheck => {
    const evidence = readDaemonListenerEvidence(healthBody);
    const lines = daemonListenerLines(evidence);
    if (evidence) lines.push("For bearer checks, run rig daemon status on the daemon's host using its OpenRig home.");
    return { name: "daemon_listeners", status: evidence?.bound ? "pass" : "skipped", message: lines.join(" ") };
  }));
  asyncChecks.push(portCheck.then((): DoctorCheck => {
    // This machine's interfaces say which addresses a wildcard listener opens, so they count only when the daemon
    // checked is this machine's.
    const interfaces = interfacesWhenLocal(daemonHost, (deps.networkInterfaces ?? networkInterfaces)());
    const exposure = daemonExposure(readDaemonListenerEvidence(healthBody), interfaces);
    return { name: "daemon_exposure", status: exposure.status, message: exposure.message, ...(exposure.fix ? { fix: exposure.fix } : {}) };
  }));
  asyncChecks.push(portCheck.then(() => terminalServerCheck(healthBody)));
  asyncChecks.push(buildSpecConformanceCheck(deps));

  return { checks, portCheck, asyncChecks };
}

type TmuxControlReport = { requested?: boolean; state?: "on" | "allowed" | "off" | "undecided"; serverVersion?: string };

/**
 * #161 — does the daemon drive tmux through one control-mode client (OPENRIG_TMUX_CONTROL=1)? Asked for on a server
 * older than tmux 3.7c, it uses a spawned client for every command, and nothing else says so.
 */
async function buildTmuxControlModeCheck(deps: DoctorDeps, daemonBase: string): Promise<DoctorCheck> {
  const name = "tmux_control_mode";
  let control = null as TmuxControlReport | null;
  try {
    await fetchWithTimeout((deps.fetch ?? globalThis.fetch) as typeof fetch, `${daemonBase}/api/adapters/tmux/control`, {}, {
      timeoutMs: deps.ownerReportTimeoutMs ?? DOCTOR_HTTP_TIMEOUT_MS,
      timeoutMessage: "Doctor's tmux control mode read timed out.",
      consumeResponse: async res => {
        if (res.ok && res.json) control = (await res.json()) as TmuxControlReport;
        else await res.body?.cancel();
      },
    });
  } catch { /* no daemon, or one from before this route */ }
  if (!control) {
    return { name, status: "skipped", message: "The daemon didn't say whether it uses tmux control mode (it isn't running, or it's older than this check)." };
  }
  if (!control.requested) {
    if ((deps.env ?? process.env)["OPENRIG_TMUX_CONTROL"] !== "1") {
      return { name, status: "skipped", message: "tmux control mode isn't asked for (OPENRIG_TMUX_CONTROL=1 in the daemon's environment)." };
    }
    return {
      name, status: "warn",
      message: "OPENRIG_TMUX_CONTROL=1 is set in this shell, but the running daemon wasn't started with it, so it spawns a tmux client for every command.",
      fix: "Set OPENRIG_TMUX_CONTROL=1 in the daemon's own environment (the shell or service that starts it), then restart the daemon.",
    };
  }
  const version = control.serverVersion;
  if (control.state === "on") {
    return { name, status: "pass", message: `tmux control mode is on: the daemon's tmux server runs tmux ${version}.` };
  }
  if (control.state === "undecided") {
    return { name, status: "skipped", message: "tmux control mode is asked for, and the daemon hasn't read its tmux server's version yet. It does at its first tmux command while a session runs." };
  }
  if (control.state === "allowed") {
    return {
      name, status: "warn",
      message: `tmux control mode is asked for and the server's tmux ${version} allows it, but no control client is connected right now, so tmux commands use a spawned client.`,
      reason: "The daemon starts a control client at a tmux command while another session runs on the server. One that can't start or attach is tried again after a while, and commands are spawned meanwhile.",
    };
  }
  if (!version) {
    return { name, status: "warn", message: "tmux control mode is asked for but this daemon doesn't use a control client: it runs on Windows (psmux) or with OPENRIG_TMUX_SHELL=1." };
  }
  const known = /^\d+\.\d+[a-z]?$/.test(version);
  return {
    name, status: "warn",
    message: known
      ? `tmux control mode is asked for but off: the daemon's tmux server runs tmux ${version}, and control mode needs tmux 3.7c or later.`
      : `tmux control mode is asked for but off: the daemon's tmux server runs tmux ${version}, which isn't a tmux release known to be 3.7c or later.`,
    reason: "Starting a control client can crash a tmux server older than 3.7c, so the daemon spawns a tmux client for every command instead. The running server's version decides this, not the tmux binary on PATH.",
    fix: "Run the daemon's sessions on a tmux 3.7c or later server: rig context get reference/tmux-servers.md#moving-an-existing-team-onto-tmux-control-mode",
  };
}

/**
 * #3315 — does the RUNNING daemon reach its own tmux server? The `tmux` check above runs this shell's tmux, on this
 * shell's default socket, where "no server running" is a pass (nothing has started one yet). The daemon may use
 * another socket, and once its seats run there, that server not answering means no seat can be reached. The daemon
 * reports it on healthz (`terminals`), from what it observed, apart from being up itself; this reads the body the port
 * check already fetched, so doctor makes no second request.
 */
function terminalServerCheck(healthBody: unknown): DoctorCheck {
  const name = "terminal_server";
  const terminals = readTerminalsEvidence((healthBody as { terminals?: unknown } | null)?.terminals);
  if (!terminals) {
    return { name, status: "skipped", message: "The daemon didn't say whether it reaches its tmux server: no daemon answered on its port, its report didn't arrive in time, or it's older than this check." };
  }
  const gone = terminals.servers.filter(server => server.state === "unreachable");
  if (gone.length) {
    return {
      name, status: "fail",
      message: gone.map(server => `The daemon is up but its tmux server on ${server.socket} has not answered since ${server.since}`
        + `${server.cause ? ` (${server.cause})` : ""}.`).join(" "),
      reason: "The seats on it can't currently be reached through tmux. Automatic wakes, reminders and retries through this server are currently held, without spending retries or escalating. The daemon does not restart the server.",
      fix: "Find out why the tmux server stopped, then bring the seats back (rig up <rig>). Held work goes out once the server answers and the seats run again.",
    };
  }
  const unread = terminals.servers.filter(server => server.state === "unknown");
  if (unread.length) {
    return { name, status: "skipped", message: unread.map(server => `The daemon couldn't read whether its tmux server on ${server.socket} answers`
      + ` (since ${server.since}${server.cause ? `: ${server.cause}` : ""}); automatic delivery to its seats is not held.`).join(" ") };
  }
  if (terminals.state === "ok") {
    return { name, status: "pass", message: `The daemon reaches its tmux server${terminals.servers.length === 1 ? ` on ${terminals.servers[0]!.socket}` : "s"}.` };
  }
  return { name, status: "skipped", message: "The daemon hasn't observed its tmux server yet: it does while a seat runs on it." };
}

/**
 * Build B — does the rig spec still describe the rig that is running?
 *
 * Nothing writes a spec back after `rig expand`, and the spec is what a bundle export copies
 * verbatim, so a rig can outgrow its own description silently. This is the check that says so —
 * and, once a spec is reconciled by hand, the check that VERIFIES the write-back landed instead of
 * someone eyeballing YAML.
 *
 * SKIPS rather than passes when it has no input. A check that cannot find its subject and stays
 * quiet is indistinguishable from one that looked and found nothing wrong.
 */
async function buildSpecConformanceCheck(deps: DoctorDeps): Promise<DoctorCheck> {
  const name = "spec_live_conformance";
  if (!deps.specPath) {
    return {
      name,
      status: "skipped",
      message: "No --spec given; spec-vs-live topology not checked.",
      reason:
        "A running rig's spec path is not persisted anywhere (the rigs table has no spec/rigRoot column), so this check cannot discover it.",
      fix: "rig doctor --spec <path/to/rig.yaml>",
    };
  }

  const raw = deps.readFile(deps.specPath);
  if (raw === null) {
    return { name, status: "fail", message: `Rig spec could not be read at ${deps.specPath}.` };
  }

  let spec: { name?: unknown } & Partial<Parameters<typeof topologyFromRigSpec>[0]>;
  try {
    spec = parseYaml(raw) as typeof spec;
  } catch (err) {
    return { name, status: "fail", message: `Rig spec at ${deps.specPath} is not valid YAML: ${(err as Error).message}` };
  }
  const rigName = typeof spec?.name === "string" ? spec.name : "";
  if (!rigName || !Array.isArray(spec?.pods)) {
    return { name, status: "fail", message: `Rig spec at ${deps.specPath} declares no name or no pods.` };
  }

  let liveNodes: LiveSpecNode[] | null;
  try { liveNodes = deps.fetchLiveSpecNodes ? await deps.fetchLiveSpecNodes(rigName) : null; }
  catch (error) {
    if (error instanceof AmbiguousLiveRigError) return {
      name, status: "skipped",
      message: `Multiple live rigs match '${rigName}': ${error.ids.join(", ")}; conformance unknown.`,
      reason: "The spec name does not identify one live rig, so no topology was compared.",
      fix: "Inspect the matching rig IDs with rig ps --json; use rig ps --nodes -A --json to inspect nodes.",
    };
    if (error instanceof ForeignLocalDaemonError) return { name, status: "fail", message: error.message };
    throw error;
  }
  if (liveNodes === null) {
    return {
      name,
      status: "skipped",
      message: `Live topology for '${rigName}' could not be read; conformance unknown.`,
      reason: "Absence of live data is not evidence of conformance, so this is reported as unknown rather than passing.",
    };
  }

  const result = compareSpecToLive(
    topologyFromRigSpec({ pods: spec.pods }),
    topologyFromLiveLogicalIds(liveNodes.map(node => node.logicalId)),
  );
  const runtimeBySeat = new Map(liveNodes.map(node => [node.logicalId?.trim(), node.runtime]));
  const runtimeDrift: string[] = [];
  for (const pod of spec.pods) {
    if (!pod?.id) continue;
    for (const member of pod.members ?? []) {
      if (!member?.id || typeof member.runtime !== "string") continue;
      const seat = `${pod.id}.${member.id}`;
      const live = runtimeBySeat.get(seat);
      if (live !== undefined && live !== member.runtime) {
        runtimeDrift.push(`${seat}: spec ${member.runtime}, live ${live ?? "(unset)"}`);
      }
    }
  }
  if (result.conforms && runtimeDrift.length === 0) {
    return {
      name,
      status: "pass",
      message: `Spec matches the running rig '${rigName}' (${result.spec.pods} pods/${result.spec.seats} seats).`,
    };
  }
  const differences = result.message ? [result.message] : [];
  if (runtimeDrift.length) differences.push(`seat runtime differs: ${runtimeDrift.join(", ")}`);
  return {
    name,
    status: "warn",
    message: `Rig '${rigName}': ${differences.join("; ")}`,
    reason: "A bundle export copies the spec verbatim, including its declared seats and runtimes.",
    fix: "Reconcile the spec with the running rig, then re-run this check.",
  };
}

function readCmuxSocketControlMode(deps: DoctorDeps) {
  return readCmuxSocketControlModeFromText(deps.readFile(resolveCmuxSettingsPath()));
}

function buildCmuxDaemonWarning(deps: DoctorDeps, platform: NodeJS.Platform): DoctorCheck {
  const socketMode = platform === "darwin" ? readCmuxSocketControlMode(deps) : null;

  if (platform === "darwin" && socketMode?.error) {
    return {
      name: "cmux_daemon",
      status: "warn",
      message: "Shell cmux works, but the daemon cannot control cmux.",
      reason: `${CMUX_SETTINGS_DISCLOSURE_PATH} is unreadable: ${socketMode.error}`,
      fix: `Repair JSON in ${CMUX_SETTINGS_DISCLOSURE_PATH}; on current cmux, also check ~/.config/cmux/cmux.json (the primary settings file). Save and rerun \`rig doctor\`; cmux reloads saved settings automatically and this check re-probes without a daemon restart.`,
    };
  }

  if (platform === "darwin" && socketMode && !isCmuxSocketControlCompatible(socketMode.mode)) {
    const reason = socketMode.source === "default"
      ? `${CMUX_SETTINGS_DISCLOSURE_PATH} doesn't set automation.socketControlMode, so this check assumes cmux's default '${socketMode.mode}' (it doesn't read ~/.config/cmux/cmux.json).`
      : `automation.socketControlMode is '${socketMode.mode}' in ${CMUX_SETTINGS_DISCLOSURE_PATH}, so the daemon cannot attach as an external cmux client yet.`;
    return {
      name: "cmux_daemon",
      status: "warn",
      message: "Shell cmux works, but the daemon cannot control cmux.",
      reason,
      fix: CMUX_SOCKET_CONTROL_FIX,
    };
  }

  return {
    name: "cmux_daemon",
    status: "warn",
    message: "Shell cmux works, but the daemon cannot control cmux.",
    reason: "The cmux control probe failed in the daemon, although it succeeded in this shell.",
    fix: "Check that cmux is running and allows this user to control it, then rerun `rig doctor` to re-probe. If it still fails, inspect the daemon log with `rig daemon logs`.",
  };
}

/** The plugin's lookup (#4064), with its login shell run through doctor's `exec`, so a test's runner stays in charge. */
function defaultRigLookup(deps: DoctorDeps): RigLookup {
  // `exec` runs with this process's environment, so the PATH the login shell starts from goes on the command line.
  const spawnSync = (file: string, args: string[], options: { env?: NodeJS.ProcessEnv; timeout: number }) => {
    const argv = [...(options.env?.PATH !== undefined ? ["env", `PATH=${options.env.PATH}`] : []), file, ...args];
    try {
      return { status: 0, stdout: deps.exec(argv.map(shellQuote).join(" "), { timeoutMs: options.timeout }) };
    } catch (error) {
      return { status: 1, stdout: "", error };
    }
  };
  return {
    findRig: ({ env }) => findRig({ env }),
    loginShellPath: ({ env }) => loginShellPath({ env, spawnSync }),
    realpath: (file) => realpathSync(file),
    recordedRig: ({ env }) => recordedRig({ env }),
  };
}

/** The PATH an app started outside a terminal begins with, before its login shell's profile: launchd's default for a Mac's
 *  apps, and the usual system default elsewhere. */
function appStartPath(platform: NodeJS.Platform): string {
  return platform === "darwin" ? "/usr/bin:/bin:/usr/sbin:/sbin" : "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
}

/** The line that puts `dir` on a login shell's PATH: zsh reads ~/.zprofile in a login shell and ~/.zshrc only in an
 *  interactive one; a login bash reads the first of ~/.bash_profile, ~/.bash_login and ~/.profile, never ~/.bashrc; fish
 *  reads config.fish in every shell. */
function loginPathLine(shell: string, dir: string): string {
  const literalDir = dir.replace(/[\\$`\"]/g, "\\$&");
  if (shell === "zsh") return `in ~/.zprofile: export PATH="${literalDir}:$PATH"`;
  if (shell === "bash") return `in ~/.bash_profile (or ~/.profile when there's no ~/.bash_profile or ~/.bash_login): export PATH="${literalDir}:$PATH"`;
  // Apply to each shell's PATH even when config.fish resets it and fish_user_paths already contains the directory, and
  // move a directory PATH already holds to the front: without --move, fish_add_path leaves it where it is.
  if (shell === "fish") return `in ~/.config/fish/config.fish: fish_add_path --path --move ${shellWord(dir)}`;
  return `in ~/.profile: export PATH="${literalDir}:$PATH"`;
}

/** The @openrig/cli package a file belongs to, found by walking up from it; null when there's none to read. */
export function openrigCliPackage(start: string, readFile: DoctorDeps["readFile"]): string | null {
  let dir = start;
  for (let i = 0; i < 8; i++) {
    try {
      if ((JSON.parse(readFile(path.join(dir, "package.json")) ?? "null") as { name?: unknown } | null)?.name === "@openrig/cli") return dir;
    } catch { /* not a package here */ }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

/** `rig` where an app started outside a terminal looks it up. Claude Desktop's Code tab, or any app that runs the openrig
 *  plugin, finds `rig` the way the plugin does (#4064): OPENRIG_RIG_BIN or PATH in the app's own environment, then a
 *  login shell's PATH. This terminal can find `rig` while a login shell doesn't, so the check reads the login shell, with
 *  the plugin's own lookup. A warning at most: it reads, never rewrites a profile, and never fails doctor or setup. It
 *  checks the lookup, not an app itself. */
function buildRigLoginShellCheck(deps: DoctorDeps): DoctorCheck {
  const name = "rig_login_shell";
  const env = deps.env ?? process.env;
  const lookup = deps.rigLookup ?? defaultRigLookup(deps);
  const shell = path.basename(String(env.SHELL || "/bin/sh"));
  // The plugin uses an explicit executable before either PATH lookup. A login probe need not answer for it to work.
  const configured = env.OPENRIG_RIG_BIN ? lookup.findRig({ env: { OPENRIG_RIG_BIN: env.OPENRIG_RIG_BIN, PATH: "" } }) : null;
  if (configured) {
    return { name, status: "pass",
      message: `OPENRIG_RIG_BIN names an executable rig (${configured}), selected before PATH or a login shell: an app finds it when it starts with OPENRIG_RIG_BIN in its own environment, not only in this shell. This checks the lookup, not an app itself.` };
  }
  // The plugin's last place to look, after any login shell: the rig OpenRig's daemon recorded in this home when it started.
  const recordedPass = (before: string): DoctorCheck | null => {
    const recorded = lookup.recordedRig?.({ env }) ?? null;
    return recorded ? { name, status: "pass",
      message: `${before}, but OpenRig's home records the rig its daemon last started with (${recorded.slice(1).join(" ")}, run on ${recorded[0]}), and the openrig plugin runs that one when an app such as Claude Desktop's Code tab finds rig on no PATH. This checks the lookup, not an app itself.` } : null;
  };
  // Windows has no login shell to ask: the plugin runs one only when its own environment sets SHELL, which an app started
  // from the Start menu or Explorer doesn't, and this terminal's SHELL (Git Bash) isn't what that app gets.
  if ((deps.platform ?? process.platform) === "win32") {
    const noLogin = "Windows has no login shell for an app to ask";
    return recordedPass(noLogin)
      ?? { name, status: "skipped", message: `${noLogin}: the openrig plugin looks rig up on OPENRIG_RIG_BIN, then PATH, in the app's own environment, and this check doesn't read that environment.` };
  }
  // An app's login shell starts from the app's own PATH, not this terminal's; a login profile usually adds to the PATH it
  // starts with, so starting from this terminal's would find whatever this terminal finds.
  const loginPath = lookup.loginShellPath({ env: { ...env, PATH: appStartPath(deps.platform ?? process.platform) } });
  if (loginPath === null) {
    return recordedPass(`Couldn't read a login shell's PATH (${shell} -l)`)
      ?? { name, status: "skipped", message: `Couldn't read a login shell's PATH (${shell} -l), so where apps find rig wasn't checked.` };
  }
  const atLogin = lookup.findRig({ env: { PATH: loginPath } });
  const here = lookup.findRig({ env: { PATH: String(env.PATH ?? "") } });
  // This terminal's rig, only when it's the install running now: `/opt/new/bin/rig doctor` run by its path, with an old
  // install on this terminal's PATH, would otherwise have the old one named, started or given to the app.
  const own = openrigCliPackage(deps.baseDir, deps.readFile);
  const running = (): string | null => {
    try { return own && here && openrigCliPackage(path.dirname(lookup.realpath(here)), deps.readFile) === own ? here : null; } catch { return null; }
  };
  const nodeDir = path.dirname((lookup.nodeBin ?? (() => process.execPath))());
  // A login shell run from this terminal inherits this terminal's PATH and can find rig before any repair; doctor starts
  // the login shell from the app's PATH, so the check is this row itself, run by the rig the person ran: plain `rig` only
  // when this terminal's rig is that one. An OPENRIG_RIG_BIN set only for the app isn't in this terminal's environment.
  const verify = (sameRig: boolean) => `Check with: ${sameRig ? "rig" : "<the full path of the rig you just ran>"} doctor (after the PATH change this row reads OK; an OPENRIG_RIG_BIN set only for the app isn't visible here).`;
  if (atLogin) {
    // Found is not started: the npm `rig` runs on the `node` the login PATH gives it, as the plugin runs it.
    const started = (lookup.starts ?? startsThroughExec(deps))(atLogin, { PATH: loginPath });
    if (!started.ok) {
      return { name, status: "warn",
        message: `A login shell (${shell} -l) finds rig at ${atLogin}, but it doesn't start with that shell's PATH (${started.detail}). Apps that look rig up through a login shell, such as Claude Desktop's Code tab, can't start it, so the team's questions won't come into those conversations by themselves.`,
        fix: `rig runs on node, so the login PATH needs node too: put node's folder (this shell's node is in ${nodeDir}) on PATH ${loginPathLine(shell, nodeDir)}, then restart the app (Claude Desktop: quit it and open it again, since it reads PATH only when it starts). ${verify(running() !== null)}` };
    }
    let theirs: string | null = null;
    try { theirs = openrigCliPackage(path.dirname(lookup.realpath(atLogin)), deps.readFile); } catch { /* can't tell */ }
    if (own && theirs && own !== theirs) {
      const ran = running();
      return { name, status: "warn",
        message: `A login shell (${shell} -l) finds a different rig, ${atLogin} (from ${theirs}), from the one running now (${own}). Apps that look rig up through a login shell, such as Claude Desktop's Code tab, run that one.`,
        fix: `Put the folder that holds this rig first on PATH ${loginPathLine(shell, ran ? path.dirname(ran) : "<the folder that holds the rig you just ran>")}, or set OPENRIG_RIG_BIN to ${ran ? shellWord(ran) : "the full path of the rig you just ran"} in the environment the app starts with; then restart the app (Claude Desktop: quit it and open it again, since it reads PATH only when it starts). ${verify(ran !== null)}` };
    }
    return { name, status: "pass",
      message: `A login shell (${shell} -l) finds rig at ${atLogin}, and it starts with that shell's PATH, so apps that look rig up the way the openrig plugin does, such as Claude Desktop's Code tab, can start it too. This checks the lookup, not an app itself.` };
  }
  const fromRecord = recordedPass(`A login shell (${shell} -l) doesn't find rig`);
  if (fromRecord) return fromRecord;
  const ran = running();
  const dir = ran ? path.dirname(ran) : "<the folder that holds the rig you just ran>";
  return { name, status: "warn",
    message: `${here ? `rig runs in this shell (${here}), but a login shell (${shell} -l) doesn't find it` : `Neither this shell's PATH nor a login shell's (${shell} -l) has rig`}, and OpenRig's home records no rig. Apps that look rig up the way the openrig plugin does, such as Claude Desktop's Code tab, won't find it, so the team's questions won't come into those conversations by themselves.`,
    fix: `Start OpenRig's daemon with this rig (${ran ? "rig" : "<the full path of the rig you just ran>"} daemon start; if one is already running, stop it first with daemon stop, and the team's agents keep running): it records its rig in OpenRig's home, and the plugin runs that one. Or put rig's folder on PATH ${loginPathLine(shell, dir)}${nodeDir !== dir ? `, and node's folder too if the login PATH lacks it (this shell's node is in ${nodeDir}), since rig runs on node` : ""}, or set OPENRIG_RIG_BIN to ${ran ? shellWord(ran) : "the full path of the rig you just ran"} in the environment the app starts with. Claude Desktop also starts the openrig plugin's server and hooks with a bare node, so its login PATH needs node's folder too${nodeDir !== dir ? ` (${nodeDir})` : ""}, whichever way rig is found. Claude Desktop reads PATH only when it starts: once PATH is set, quit it and open it again. Then reconnect the plugin's server where the app has /mcp (openrig, Reconnect): Claude Code doesn't retry one that failed to start for about 15 minutes, even after a restart. ${verify(ran !== null)}` };
}

/** The standalone doctor's command runner. A command with `timeoutMs` is bounded (the tmux capture probe passes one); others
 *  run to completion, as before. */
export function doctorExec(c: string, opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv }): string {
  return execSync(c, { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"], ...(opts?.env ? { env: opts.env } : {}), ...(opts?.timeoutMs ? { timeout: opts.timeoutMs } : {}) });
}

function readTmuxMouseMode(deps: DoctorDeps): "on" | "off" | null {
  try {
    const mode = deps.exec("tmux show-options -gqv mouse").trim().toLowerCase();
    if (mode === "on" || mode === "off") return mode;
    return null;
  } catch {
    return null;
  }
}

class AmbiguousLiveRigError extends Error {
  constructor(readonly ids: string[]) { super("Multiple live rigs share the spec name"); }
}

/**
 * #5017 — what still depends on a stopped seat here: open rows routed or addressed to it, the receiving agent, rows
 * handed on within the hand-on window, and escalations that go to it or have no single owner. Report-only: it reads the
 * daemon's routing report and changes nothing. It never fails doctor; a report that can't be read skips.
 */
export async function buildRoutingDependenciesCheck(deps: DoctorDeps): Promise<DoctorCheck> {
  const name = "routing_dependencies";
  const config = deps.configStore.resolve();
  const base = `http://${formatDaemonHostForUrl(config.daemon.host ?? "127.0.0.1")}:${config.daemon.port ?? DEFAULT_PORT}`;
  const timeoutMs = deps.ownerReportTimeoutMs ?? DOCTOR_HTTP_TIMEOUT_MS;
  const result = await readRoutingReport(async () => {
    let body: unknown;
    let answer: { ok: boolean; status?: number } = { ok: false };
    await fetchWithTimeout((deps.fetch ?? globalThis.fetch) as typeof fetch, `${base}/api/routing-dependencies`, {}, {
      timeoutMs,
      timeoutMessage: "the routing report didn't arrive in time",
      consumeResponse: async res => {
        answer = res;
        // Capped while it arrives, before parsing: a report is never read whole past ROUTING_REPORT_MAX_BYTES.
        if (res.ok) body = await readBoundedJson(res, ROUTING_REPORT_MAX_BYTES);
        else await res.body?.cancel();
      },
    });
    if (answer.status === 404) throw new RoutingReportNotOffered();
    if (!answer.ok) throw new Error(answer.status ? `HTTP ${answer.status}` : "the daemon didn't answer");
    return body;
  }, timeoutMs + 500, { scope: "host" });
  if (!result.ok) {
    return { name, status: "skipped", message: result.notOffered
      ? "The daemon doesn't offer the routing report (it's older than this check)."
      : `The daemon's routing report couldn't be read (${result.why}): no daemon is running, or it didn't answer.` };
  }
  const { findings, unavailable } = result.report;
  const dependencies = findings.filter(f => f.kind === "dependency").length;
  const incomplete = unavailable.length ? ` Not checked: ${unavailable.join(", ")}.` : "";
  return {
    name,
    status: dependencies || unavailable.length ? "warn" : "pass",
    message: (dependencies
      ? `${dependencies} routing ${dependencies === 1 ? "dependency" : "dependencies"} on stopped seats, or escalations with no single owner (report only; nothing was changed).`
      : unavailable.length
        ? "No routing dependencies were found in the sections that could be read; the sections named below were not checked."
        : "Nothing here depends on a stopped seat, and every seat's escalation has an owner or is top-level.") + incomplete,
    ...(dependencies ? {
      reason: "Rows, the receiving agent and escalations that name a stopped seat wait for it. Intentionally stopped seats are reported too when something still depends on them.",
      fix: "Each line below names a possible action; which one fits is your call.",
    } : {}),
    ...(findings.length ? { findings } : {}),
  };
}

const SEAT_RIG_CLI_TIMEOUT_MS = 10_000;
const SEAT_RIG_CLI_MAX_BYTES = 1_048_576;

/** The daemon's rig command report, when the answer is one: every seat named, each with a state this CLI renders. */
function parseSeatRigCliReport(body: unknown): { daemon: { cli: string | null; version: string | null }; seats: SeatRigCliSeat[] } | null {
  const value = body as { daemon?: { cli?: unknown; version?: unknown } | null; seats?: unknown } | null;
  if (!value || typeof value !== "object" || !Array.isArray(value.seats)) return null;
  if (!value.seats.every((seat) => isSeatRigState(seat) && typeof (seat as { seat?: unknown }).seat === "string")) return null;
  const cli = value.daemon?.cli;
  const version = value.daemon?.version;
  return {
    daemon: { cli: typeof cli === "string" ? cli : null, version: typeof version === "string" ? version : null },
    seats: value.seats as SeatRigCliSeat[],
  };
}

/**
 * Whether each running agent seat's `rig` command is the daemon's own. A seat's agent runs the first `rig` on its PATH: a
 * seat link its launch made to the daemon's CLI, or for a managed launch (a seat with a permission mode) started without
 * one, whatever the daemon's PATH found. A seat started before OpenRig was upgraded to an install in another folder keeps
 * that rig, so it runs the old CLI against this daemon (stale), and once the old folder is removed its seat link points
 * nowhere (broken). The daemon reads each seat's launch record, or the seat's own processes when there's none or its
 * launch found its rig as the first on its PATH; a seat it can't read is unknown, never current. Report only: it warns at
 * most, never fails doctor, and changes nothing; a report it can't read skips.
 */
export async function buildSeatRigCliCheck(deps: DoctorDeps): Promise<DoctorCheck> {
  const name = "seat_rig_cli";
  const config = deps.configStore.resolve();
  const base = `http://${formatDaemonHostForUrl(config.daemon.host ?? "127.0.0.1")}:${config.daemon.port ?? DEFAULT_PORT}`;
  let body: unknown = null;
  let answer: { ok: boolean; status?: number } = { ok: false };
  try {
    await fetchWithTimeout((deps.fetch ?? globalThis.fetch) as typeof fetch, `${base}/api/seat/rig-cli`, {}, {
      timeoutMs: deps.ownerReportTimeoutMs ?? SEAT_RIG_CLI_TIMEOUT_MS,
      timeoutMessage: "it didn't arrive in time",
      consumeResponse: async res => {
        answer = res;
        if (res.ok) body = await readBoundedJson(res, SEAT_RIG_CLI_MAX_BYTES);
        else await res.body?.cancel();
      },
    });
  } catch (error) {
    const why = (error instanceof Error ? error.message : String(error)).split("\n")[0];
    return { name, status: "skipped", message: `The daemon's report of each seat's rig command couldn't be read (${why}): no daemon is running, or it didn't answer.` };
  }
  if (answer.status === 404) return { name, status: "skipped", message: "The daemon doesn't report seats' rig commands (it's older than this check)." };
  if (!answer.ok) {
    return { name, status: "skipped", message: `The daemon's report of each seat's rig command couldn't be read (${answer.status ? `HTTP ${answer.status}` : "the daemon didn't answer"}).` };
  }
  const report = parseSeatRigCliReport(body);
  if (!report) return { name, status: "skipped", message: "The daemon's answer wasn't a report of seats' rig commands." };
  const { seats } = report;
  const daemonRig = report.daemon.cli ? `${report.daemon.version ? `rig ${report.daemon.version}` : "rig (version unknown)"} at ${report.daemon.cli}` : null;
  if (seats.length === 0) return { name, status: "pass", message: "No agent seats are running, so there's no seat rig command to compare.", seats };
  const count = (state: SeatRigState["state"]) => seats.filter((seat) => seat.state === state).length;
  const stale = count("stale"), broken = count("broken"), unknown = count("unknown");
  if (!stale && !broken && !unknown) {
    return { name, status: "pass", message: `Every running agent seat (${seats.length}) uses the daemon's rig command${daemonRig ? `, ${daemonRig}` : ""}.`, seats };
  }
  const parts = [
    stale ? `${stale} ${stale === 1 ? "runs" : "run"} another rig command than the daemon's (stale)` : "",
    broken ? `${broken} ${broken === 1 ? "has" : "have"} a rig link that points nowhere (broken)` : "",
    unknown ? `${unknown} couldn't be checked (unknown)` : "",
  ].filter(Boolean);
  const listed = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0];
  const reasons = [
    ...(stale || broken ? ["A seat's agent runs the first rig on its PATH, which its launch set: a seat link to the daemon's CLI, or for a seat with a permission mode started by an earlier OpenRig or whose seat link couldn't be made, whatever the daemon's PATH found. A seat started before OpenRig was upgraded to an install in another folder keeps that rig, so it runs the old rig command against this daemon, and its seat link breaks once the old folder is removed."] : []),
    ...(unknown ? [`Unknown: ${seatRigUnknownSummary(seats).join("; ")}.`] : []),
  ];
  return {
    name,
    status: "warn",
    message: `Of ${seats.length} running agent seat${seats.length === 1 ? "" : "s"}, ${listed}${daemonRig ? `; the daemon's is ${daemonRig}` : ""}. Report only; nothing was changed.`,
    reason: reasons.join(" "),
    ...(stale || broken ? { fix: "Run the next step on each stale or broken seat's line: it restarts the seat's agent on its own conversation, with the launch the daemon gives it now." } : {}),
    seats,
  };
}

/** Raw topology reads retain their existing headers; the owner policy is shared with the client. */
type LiveSpecNode = { logicalId?: string | null; runtime?: string | null };

export async function readLiveSpecNodes(base: string, rigName: string, ownerClient = new DaemonClient(base)): Promise<LiveSpecNode[] | null> {
  try {
    await ownerClient.assertLocalOwner();
    let rigs: Array<{ id?: string; name?: string }> = [];
    const rigsRes = await fetchWithTimeout(fetch, `${base}/api/rigs`, {}, {
      timeoutMs: DOCTOR_HTTP_TIMEOUT_MS,
      timeoutMessage: "Doctor's live rig read timed out.",
      consumeResponse: async res => {
        if (res.ok) rigs = (await res.json()) as typeof rigs;
        else await res.body?.cancel();
      },
    });
    if (!rigsRes.ok) return null;
    const matches = rigs.filter((r) => r.name === rigName);
    if (matches.length > 1) throw new AmbiguousLiveRigError(matches.map(r => r.id ?? "(missing id)"));
    if (matches.length === 0) return null;
    const rig = matches[0];
    if (!rig?.id) return null;
    await ownerClient.assertLocalOwner();
    let nodes: LiveSpecNode[] = [];
    const nodesRes = await fetchWithTimeout(fetch, `${base}/api/rigs/${rig.id}/nodes`, {}, {
      timeoutMs: DOCTOR_HTTP_TIMEOUT_MS,
      timeoutMessage: "Doctor's live node read timed out.",
      consumeResponse: async res => {
        if (res.ok) nodes = (await res.json()) as typeof nodes;
        else await res.body?.cancel();
      },
    });
    if (!nodesRes.ok) return null;
    return nodes;
  } catch (error) {
    if (error instanceof ForeignLocalDaemonError || error instanceof AmbiguousLiveRigError) throw error;
    return null;
  }
}

export function doctorCommand(depsOverride?: DoctorDeps): Command {
  const cmd = new Command("doctor")
    .description("Check installation, provider authentication, writable paths, port/daemon and conditional cmux control")
    .addHelpText("after", "\nWith --spec, compares declared and live topology. This is not an end-to-end readiness check.\nReports authentication for the providers selected at setup, or the available runtimes when no choice is recorded, including configured Codex credential variables. No agent task or provider request is tested.\nAlso checks the lookup that apps started outside a terminal, such as a desktop app, use to find rig (rig_login_shell): OPENRIG_RIG_BIN if this shell sets it, else a login shell's PATH. It checks that lookup, not the app or its environment; a warning gives the line for your shell profile and never fails doctor.\nrouting_dependencies reports what still depends on a stopped seat (open rows, the receiving agent, recent handoffs, escalations) and seats whose escalation has no single owner, each with a possible action. It changes nothing and never fails doctor.\nseat_rig_cli reports running agent seats whose rig command isn't the daemon's (stale, or a broken link, after an upgrade to another install folder) or couldn't be read, with the restart that fixes each. It changes nothing and never fails doctor.\nInspect your team with rig ps --nodes --rig <rig> and rig capture <seat> --lines 30.");

  cmd
    .option("--json", "JSON output for agents")
    .option("--community-harnesses", "Check installed community harness presets on the daemon")
    .option("--spec <path>", "Compare the spec's topology and declared seat runtimes with the running rig of the same name")
    .action(async (opts: { json?: boolean; spec?: string; communityHarnesses?: boolean }) => {
      if (opts.communityHarnesses) {
        const config = (depsOverride?.configStore ?? new ConfigStore()).resolve();
        const base = `http://${formatDaemonHostForUrl(config.daemon.host ?? "127.0.0.1")}:${config.daemon.port ?? DEFAULT_PORT}`;
        const { data } = await new DaemonClient(base).get<{
          dir: string;
          harnesses: Array<{ name: string; path: string; usable: boolean; problem?: string; command?: string; executable?: string; limits?: string[] }>;
        }>("/api/community-harnesses?preflight=true");
        const healthy = data.harnesses.every((preset) => preset.usable);
        if (opts.json) console.log(JSON.stringify({ healthy, ...data }, null, 2));
        else {
          console.log(`Community harness presets in ${data.dir}`);
          for (const preset of data.harnesses) {
            console.log(`  [${preset.usable ? "OK" : "FAIL"}] ${preset.name} (${preset.path}): ${preset.problem ?? preset.command}`);
            if (preset.executable) console.log(`    Windows executable: ${preset.executable}`);
            for (const limit of preset.limits ?? []) console.log(`    Limit: ${limit}`);
          }
          console.log("Preset validation reads the daemon's configuration. It does not launch the command.");
        }
        if (!healthy) process.exitCode = 1;
        return;
      }
      const deps: DoctorDeps = depsOverride ?? {
        exists: existsSync,
        baseDir: import.meta.dirname,
        readFile: (p: string) => { try { return readFileSync(p, "utf-8"); } catch { return null; } },
        exec: doctorExec,
        checkPort: defaultCheckPort,
        configStore: new ConfigStore(),
        mkdirp: (dirPath: string) => mkdirSync(dirPath, { recursive: true }),
        specPath: opts.spec ? path.resolve(opts.spec) : undefined,
        // Returns null when the live side is unavailable; a known foreign owner is reported. The conformance check treats null as
        // "unknown" and skips — an unreachable daemon must never read as a matching topology.
        fetchLiveSpecNodes: async (rigName: string): Promise<LiveSpecNode[] | null> => {
          try {
            const cfg = new ConfigStore().resolve();
            const base = `http://${formatDaemonHostForUrl(cfg.daemon.host ?? "127.0.0.1")}:${cfg.daemon.port ?? DEFAULT_PORT}`;
            return await readLiveSpecNodes(base, rigName);
          } catch (error) {
            if (error instanceof ForeignLocalDaemonError || error instanceof AmbiguousLiveRigError) throw error;
            return null;
          }
        },
      };

      // Only the newly added provider probes inherit setup's timeout.
      const providerChecks = checkProviderReadiness(depsOverride ?? {
        ...deps,
        // The provider checks' own bound when they ask one (the new terminal's 15 s), else 30 s.
        exec: (c: string, o?: { timeoutMs?: number; forceKill?: boolean }) => execSync(c, { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"], timeout: o?.timeoutMs ?? 30_000,
          ...(o?.forceKill ? { killSignal: "SIGKILL" as const } : {}) }),
      }, deps.configStore.resolve().provider?.selected);
      const { checks, asyncChecks } = runDoctorChecks(deps, providerChecks);
      // `rig doctor` only, after the other checks; setup's verification reuses runDoctorChecks and is unchanged.
      const routing = buildRoutingDependenciesCheck(deps);
      const seatRig = buildSeatRigCliCheck(deps);
      const resolvedAsync = await Promise.all(asyncChecks);
      const allChecks = [...checks, ...resolvedAsync, await routing, await seatRig];
      const healthy = allChecks.every((c) => c.status !== "fail");

      if (opts.json) {
        console.log(JSON.stringify({ healthy, checks: allChecks }, null, 2));
        if (!healthy) process.exitCode = 1;
        return;
      }

      for (const check of allChecks) {
        const icon = check.status === "pass" ? "OK" : check.status === "warn" ? "WARN" : check.status === "skipped" ? "SKIP" : "FAIL";
        console.log(`  [${icon}] ${check.name}: ${check.message}`);
        if (check.reason) console.log(`       Why: ${check.reason}`);
        if (check.fix) console.log(`       Fix: ${check.fix}`);
        if (check.findings) for (const line of routingReportLines({ scope: "host", findings: check.findings, unavailable: [] }, "       ")) console.log(line);
        for (const seat of check.seats ?? []) {
          const line = seatRigLine(seat.seat, seat);
          if (line) console.log(`       ${line}`);
        }
      }

      console.log("");
      console.log(healthy ? "No failures in the checks above. Review any WARN or SKIP rows." : "Some checks failed. Review the FAIL rows and their fixes above.");
      console.log("Authentication checks report local provider facts; no agent task or provider request was tested.");
      console.log("A harness needs a login only when a seat you start runs on it. A built-in team can use one you didn't select: starter runs its reviewer on Codex. `rig specs preview <team> --kind rig --json` lists each seat's runtime.");
      console.log("A credential variable being set does not prove the provider accepts it or that managed seats receive it.");
      console.log("Inspect your team with `rig ps --nodes --rig <rig>` and `rig capture <seat> --lines 30`.");
      if (!healthy) process.exitCode = 1;
    });

  return cmd;
}
