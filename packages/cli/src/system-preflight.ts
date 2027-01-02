import net from "node:net";
import { execSync } from "node:child_process";
import { accessSync, mkdirSync, constants, openSync, closeSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { ConfigStore, RiggedConfig } from "./config-store.js";
import type { DaemonStatus } from "./daemon-lifecycle.js";
import { buildTmuxControlFailure, buildTmuxVersionCheckFailure, probeTmuxControlAsync, tmuxInstallGuidance } from "./tmux-health.js";
import { classifyNodeVersion } from "./node-support.js";
import { isBlockedConnectionCode } from "./daemon-reachability.js";

export interface PreflightCheck {
  name: string;
  ok: boolean;
  error?: string;
  reason?: string;
  fix?: string;
  /** Set on a passing check that carries a qualification (e.g. untested Node major). */
  warning?: string;
}

export interface PreflightResult {
  ready: boolean;
  checks: PreflightCheck[];
}

/** Run a preflight probe with its stderr captured, not echoed. Without `stdio`, `execSync` also copies the child's
 *  stderr to the terminal, so a first `rig daemon start` printed tmux's "error connecting to … (No such file or
 *  directory)" for the ordinary no-server case. The text still reaches the probe in the thrown error, so a real tmux
 *  failure is still classified and reported. */
export async function quietPreflightExec(cmd: string): Promise<string> {
  return execSync(cmd, { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] });
}

interface PreflightDeps {
  exec: (cmd: string) => Promise<string>;
  configStore: ConfigStore;
  getDaemonStatus: () => Promise<DaemonStatus>;
  /** A start reservation whose process isn't positively gone, with the endpoint its child was launched at (a start that
   *  ended pending leaves that child listening there). Absent = an occupied port always refuses, as before. */
  pendingStart?: () => { pid?: number; host?: string; port?: number } | undefined;
  openrigHome?: string;
  riggedHome?: string;
}

interface RunOverrides {
  port?: number;
  host?: string;
}


interface WritableHomeCheckDeps {
  mkdirp?: (path: string) => void;
  checkWritable?: (path: string) => void;
  platform?: NodeJS.Platform;
}

function checkPort(host: string, port: number): Promise<"available" | "occupied" | { blocked: string }> {
  if (port <= 0) return Promise.resolve("available"); // port 0 is always available
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(1000);
    socket.on("connect", () => {
      socket.destroy();
      resolve("occupied"); // port is in use
    });
    socket.on("error", (error) => {
      socket.destroy();
      const code = (error as NodeJS.ErrnoException).code;
      resolve(isBlockedConnectionCode(code) ? { blocked: code } : "available");
    });
    socket.on("timeout", () => {
      socket.destroy();
      resolve("available"); // timeout = nothing listening
    });
    socket.connect(port, host);
  });
}

export function buildWritableHomeCheck(
  config: RiggedConfig,
  openrigHome: string,
  deps: WritableHomeCheckDeps = {},
): PreflightCheck {
  const platform = deps.platform ?? process.platform;
  const mkdirp = deps.mkdirp ?? ((dirPath: string) => mkdirSync(dirPath, { recursive: true }));
  const checkWritable = deps.checkWritable ?? ((dirPath: string) => {
    if (platform !== "win32") { accessSync(dirPath, constants.W_OK); return; }
    // Windows access(W_OK) does not assess directory ACLs. Exercise the actual
    // file-creation permission without overwriting any existing path or bytes.
    const probe = join(dirPath, `.openrig-write-check-${randomUUID()}`);
    const fd = openSync(probe, "wx", 0o600);
    try { closeSync(fd); } finally { unlinkSync(probe); }
  });

  const pathsToCheck = [
    { path: openrigHome, label: "OpenRig home" },
  ];
  // On Windows a writable home says nothing about a child folder's ACLs, so a database or transcript folder inside it is
  // checked too. On macOS and Linux the home's own check covers a folder inside it, as before.
  const coveredByHome = (dirPath: string) => platform !== "win32" && (dirPath === openrigHome || dirPath.startsWith(openrigHome + "/"));
  const dbDir = dirname(config.db.path);
  if (dbDir && !coveredByHome(dbDir)) {
    pathsToCheck.push({ path: dbDir, label: "Database directory" });
  }
  const transcriptPath = config.transcripts.path;
  if (config.transcripts.enabled && transcriptPath && !coveredByHome(transcriptPath)) {
    pathsToCheck.push({ path: transcriptPath, label: "Transcript directory" });
  }

  const writableErrors: string[] = [];
  const checked = new Set<string>();
  for (const { path: dirPath, label } of pathsToCheck) {
    // Each folder is checked once, however it was named.
    const normalized = resolve(dirPath);
    if (checked.has(normalized)) continue;
    checked.add(normalized);
    try {
      mkdirp(dirPath);
      checkWritable(dirPath);
    } catch {
      writableErrors.push(`Cannot write to ${dirPath} (${label}).`);
    }
  }

  if (writableErrors.length === 0) {
    return { name: "writable_home", ok: true };
  }

  return {
    name: "writable_home",
    ok: false,
    error: writableErrors.join(" "),
    reason: "OpenRig stores database, config, and transcripts in these directories.",
    fix: "Fix directory permissions, or change paths with rig config set db.path / transcripts.path.",
  };
}

export class SystemPreflight {
  private deps: PreflightDeps;

  constructor(deps: PreflightDeps) {
    this.deps = deps;
  }

  async run(overrides?: RunOverrides): Promise<PreflightResult> {
    const checks: PreflightCheck[] = [];
    const config = this.deps.configStore.resolve();
    const effectivePort = overrides?.port ?? config.daemon.port;
    const effectiveHost = overrides?.host ?? config.daemon.host;
    const openrigHome = this.deps.openrigHome ?? this.deps.riggedHome ?? "";

    // 1. Node version
    const nodeSupport = classifyNodeVersion(process.version);
    if (nodeSupport.kind === "supported") {
      checks.push({ name: "node_version", ok: true });
    } else if (nodeSupport.kind === "untested") {
      checks.push({ name: "node_version", ok: true, warning: nodeSupport.message });
    } else {
      checks.push({
        name: "node_version",
        ok: false,
        error: nodeSupport.message,
        reason: nodeSupport.reason,
        fix: nodeSupport.fix,
      });
    }

    // 2. tmux availability
    const tmuxProbe = await probeTmuxControlAsync(this.deps.exec);
    if (tmuxProbe.code === "not_installed") {
      checks.push({
        name: "tmux",
        ok: false,
        error: "tmux was not found in PATH.",
        reason: "OpenRig uses tmux to create and control agent sessions.",
        fix: tmuxInstallGuidance(),
      });
    } else if (tmuxProbe.code === "not_runnable" || tmuxProbe.code === "check_failed") {
      const failure = buildTmuxVersionCheckFailure(tmuxProbe.code, tmuxProbe.detail ?? "no detail");
      checks.push({ name: "tmux", ok: false, error: failure.message, reason: failure.reason, fix: failure.fix });
    } else if (tmuxProbe.available) {
      checks.push({ name: "tmux", ok: true });
    } else {
      const failure = buildTmuxControlFailure(tmuxProbe.detail ?? "unknown tmux control failure");
      checks.push({
        name: "tmux",
        ok: false,
        error: failure.message,
        reason: failure.reason,
        fix: failure.fix,
      });
    }

    // 3. Writable OpenRig home + transcript path
    checks.push(buildWritableHomeCheck(config, openrigHome));

    // 4. Daemon port availability
    const status = await this.deps.getDaemonStatus();
    const sameEndpoint = (status.host ?? "127.0.0.1") === effectiveHost && status.port === effectivePort;
    const daemonOnSameEndpoint = status.state === "running" && sameEndpoint;

    if (daemonOnSameEndpoint && isBlockedConnectionCode(status.probeErrorCode)) {
      checks.push({ name: "port_available", ok: true, warning: `Port availability could not be checked: the connection was blocked (${status.probeErrorCode}). A daemon may still be running.` });
    } else if (daemonOnSameEndpoint) {
      // Our daemon is already running on this exact endpoint — skip
      checks.push({ name: "port_available", ok: true });
    } else {
      const available = await checkPort(effectiveHost, effectivePort);
      if (typeof available === "object") {
        checks.push({ name: "port_available", ok: true, warning: `Port availability could not be checked: the connection was blocked (${available.blocked}). A daemon may still be running.` });
      } else if (available === "available") {
        checks.push({ name: "port_available", ok: true });
      } else {
        // A start that ended pending leaves its child listening, and the next start finishes that start at the launch's own
        // endpoint: it checks the child against the reservation first, and while the reservation stands it starts no other
        // daemon, so the port a new launch would take can't block that finish. The finish says what it is waiting for, so
        // this check adds no text of its own.
        checks.push(this.pendingStartStands()
          ? { name: "port_available", ok: true }
          : {
            name: "port_available",
            ok: false,
            // A daemon this home has no record of, shown to be another home's at this same host and port, is named as whose it is.
            error: `Port ${effectivePort} is already in use on ${effectiveHost}${status.otherHome && sameEndpoint
              ? `, by another OpenRig home's daemon (${status.otherHome.pid !== undefined ? `pid ${status.otherHome.pid}, ` : ""}`
                + `${status.otherHome.home ?? "a home this one doesn't know"})` : ""}.`,
            reason: "The daemon cannot bind to a port that is already occupied.",
            fix: `Run rig config set daemon.port ${effectivePort + 1} and retry, or find the existing process with ${process.platform === "win32" ? `Get-NetTCPConnection -LocalPort ${effectivePort} -State Listen | Select-Object OwningProcess` : `lsof -nP -iTCP:${effectivePort} -sTCP:LISTEN`}.`,
          });
      }
    }

    return {
      ready: checks.every((c) => c.ok),
      checks,
    };
  }

  /** Whether a start reservation naming a process that isn't positively gone stands, as the start reads it. */
  private pendingStartStands(): boolean {
    try { return this.deps.pendingStart?.()?.pid !== undefined; } catch { return false; }
  }
}
