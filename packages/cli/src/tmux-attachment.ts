import { spawn } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { hostname, networkInterfaces } from "node:os";
import path from "node:path";
import type { DaemonClient } from "./client.js";
import { tmuxServerStartCommand } from "@openrig/daemon/tmux-server-start";
import { bindNativeSessionName, resolveNativeSessionName, NATIVE_LOGICAL_SESSION_OPTION } from "@openrig/daemon/windows-launch";

export interface TmuxAttachment {
  session: string;
  serverArgs: string[];
  readOnly?: boolean;
  command?: string[];
  physicalSession?: string;
}

export function readTmuxAttachCommand(value: unknown): string[] {
  if (value === undefined) return ["tmux"];
  if (!Array.isArray(value) || !value.length || typeof value[0] !== "string" || !value[0]
    || value.some(word => typeof word !== "string" || word.includes("\0"))) {
    throw new Error("The daemon returned invalid tmux executable metadata.");
  }
  return [...value] as string[];
}

/** An exact tmux target for a session name: `=name:`, as the daemon's exactTarget writes it. The `=` stops a prefix
 *  match; the final `:` stops tmux splitting the name at a `.` (tmux 3.7a and later keep one in a session name), so
 *  `=a.b` would look up session `a`. A name with a `:` can't be written as a target at all; only its `$N` id reaches it. */
export function exactSessionTarget(session: string): string {
  return `=${session}:`;
}

/** The daemon supplies server options as data; clients never parse a shell command. */
export function readTmuxServerArgs(value: unknown): string[] {
  if (value === undefined) return []; // Compatibility with a daemon predating server metadata.
  if (!Array.isArray(value) || (value.length !== 0 && (value.length !== 2
    || (value[0] !== "-S" && value[0] !== "-L")
    || typeof value[1] !== "string" || !value[1] || value[1].includes("\0")))) {
    throw new Error("The daemon returned invalid tmux server options.");
  }
  return [...value] as string[];
}

/** Offline cleanup pins only active isolation/migration; ordinary inherit uses tmux's environment. */
export function readRecordedTmuxServerArgs(home: string): string[] {
  let record: { version?: unknown; home?: unknown; mode?: unknown; socketPath?: unknown; isolatedSocketPath?: unknown; pinned?: unknown } | null = null;
  let readError: unknown;
  try { record = JSON.parse(readFileSync(path.join(home, "tmux-server.json"), "utf8")); }
  catch (error) { readError = error; }
  const pinned = record?.mode === "isolated" || record?.pinned === true;
  let matchesHome = false;
  try {
    matchesHome = typeof record?.home === "string" && path.isAbsolute(record.home)
      && (process.platform === "win32"
        ? realpathSync.native(record.home) === realpathSync.native(home)
        : record.home === realpathSync(home));
  } catch { /* A missing/unreadable home is not a valid record. */ }
  const valid = record?.version === 1 && matchesHome
    && (record.mode === "inherit" || record.mode === "isolated")
    && (record.pinned === undefined || typeof record.pinned === "boolean")
    && !(record.mode === "isolated" && record.pinned === false)
    && typeof record.socketPath === "string" && path.isAbsolute(record.socketPath) && !record.socketPath.includes("\0")
    && (record.isolatedSocketPath === undefined || (typeof record.isolatedSocketPath === "string"
      && path.isAbsolute(record.isolatedSocketPath) && !record.isolatedSocketPath.includes("\0")));
  if (valid) {
    // An explicit opt-out record is committed before the marker is removed.
    // Older inherit records are advisory too, never a remembered cleanup socket.
    return pinned ? readTmuxServerArgs(["-S", record!.socketPath]) : [];
  }

  let marked = false;
  if (!pinned) {
    try { marked = readFileSync(path.join(home, "tmux-server.initialized"), "utf8").trim() === "openrig-tmux-pinned-v1"; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(`Cannot read the tmux server pin marker: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!marked) return []; // No active pin: missing/bad advisory records cannot change inheritance.
  }
  if (readError) {
    if ((readError as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("Missing tmux server record after pinned server selection; restore it before destroying this instance's sessions.");
    }
    throw new Error(`Cannot read the tmux server record: ${readError instanceof Error ? readError.message : String(readError)}`);
  }
  throw new Error("Invalid tmux server record; inspect it before destroying this instance's sessions.");
}

/** Host locality keeps the existing window-launcher behaviour in inherit mode. */
export function isLocalTmuxHost(url: string): boolean {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  return ["localhost", "::1", "::", "0.0.0.0", hostname()].includes(host)
    || /^127\./.test(host)
    || Object.values(networkInterfaces()).flat().some(iface => iface?.address === host);
}

/** Only an effective isolated server needs proof beyond the legacy host check. */
export async function assertLocalTmux(
  client: Pick<DaemonClient, "isLocalInstance">,
  mode: "inherit" | "isolated" | undefined,
  message = "Terminal attachment uses local tmux. The selected daemon's instance identity could not be confirmed locally; run this command on that daemon's machine.",
): Promise<void> {
  if (mode === "isolated" && !await client.isLocalInstance()) throw new Error(message);
}

/** The attach client's argv for one session; the caller runs it in a terminal. */
export function tmuxAttachArgv(target: TmuxAttachment, platform: NodeJS.Platform = process.platform): string[] {
  const server = readTmuxServerArgs(target.serverArgs);
  const command = readTmuxAttachCommand(target.command);
  // psmux holds a session whose name Windows can't use under its bound physical name (native-session-name.ts).
  const session = platform === "win32" ? target.physicalSession ?? bindNativeSessionName(target.session).physical : target.session;
  return [...command, ...server, "attach-session", ...(target.readOnly ? ["-r"] : []), "-t", exactSessionTarget(session)];
}

/** Use the same marker and legacy checks as the daemon before attaching to a mapped name. */
export async function resolveNativeAttachment(target: TmuxAttachment, exec: (file: string, args: string[]) => Promise<string>): Promise<TmuxAttachment> {
  const command = readTmuxAttachCommand(target.command);
  const server = readTmuxServerArgs(target.serverArgs);
  const run = (args: string[]) => exec(command[0]!, [...command.slice(1), ...server, ...args]);
  const physicalSession = await resolveNativeSessionName(target.session, {
    exists: async name => {
      try { await run(["has-session", "-t", `=${name}`]); return true; }
      catch (error) {
        const e = error as { code?: unknown; stdout?: unknown; stderr?: unknown; signal?: unknown; killed?: boolean };
        if (e.code === 1 && e.stdout === "" && e.stderr === "" && !e.signal && !e.killed) return false;
        throw error;
      }
    },
    marker: async name => (await run(["show-options", "-qv", "-t", `=${name}:`, NATIVE_LOGICAL_SESSION_OPTION])).trim(),
  });
  return { ...target, physicalSession };
}

/** Attach only; creating or retargeting somebody else's tmux client is not part of this operation. */
export async function attachTmux(target: TmuxAttachment): Promise<number> {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (["TMUX", "TMUX_PANE"].includes(process.platform === "win32" ? key.toUpperCase() : key)) delete env[key];
    }
    if (process.platform === "win32") {
      const { execFile } = await import("node:child_process");
      const { promisify } = await import("node:util");
      target = await resolveNativeAttachment(target, async (file, args) => (await promisify(execFile)(file, args, { env, encoding: "utf8", timeout: 10000 })).stdout);
    }
    const argv = tmuxAttachArgv(target);
    return new Promise((resolve, reject) => {
    const start = process.platform === "win32" ? { file: argv[0]!, args: argv.slice(1) } : tmuxServerStartCommand(argv[0]!, argv.slice(1));
    const child = spawn(start.file, start.args,
      { stdio: "inherit", env, windowsHide: true });
    child.once("error", reject);
    child.once("exit", code => resolve(code ?? 1));
  });
}
