import { execFileSync } from "node:child_process";
import { exactSessionTarget } from "./tmux-attachment.js";
import Database from "better-sqlite3";
import { join, relative } from "node:path";
import { shellWord } from "./cross-host-executor.js";

export const DESTROY_CONFIRM_TOKEN = "destroy-openrig-state";

export type DestroyScope = "state" | "all";

export interface DestroyRuntimeConfig {
  stateRoot: string;
  dbPath: string;
  transcriptsPath: string;
  daemonHost: string;
  daemonPort: number;
}

export interface DestroyTarget {
  path: string;
  kind: "state_root" | "db_file" | "db_shm" | "db_wal" | "transcripts_dir";
  backupPath?: string;
}

export interface DestroyPlan {
  scope: DestroyScope;
  backup: boolean;
  stateRoot: string;
  daemonHost: string;
  daemonPort: number;
  managedTmuxSessions: string[];
  targets: DestroyTarget[];
  warnings: string[];
}

export interface DestroyResult {
  scope: DestroyScope;
  backup: boolean;
  stateRoot: string;
  backupPaths: string[];
  daemonStopped: boolean;
  portCleared: boolean;
  stateRecreated: boolean;
  tmuxKilled: number;
  tmuxMissing: number;
  warnings: string[];
  /** What happened to this home's start-at-login registration (`rig daemon startup on`), when there was one to retire: what
   *  was done, and the exact commands that finish what couldn't be. */
  startup?: { lines: string[]; remaining: string[]; left?: string[] };
}

export interface ListenerInspection {
  kind: "openrig" | "other_http" | "unreachable";
  healthy?: boolean;
  detail?: string;
}

export interface DestroyDeps {
  /** Resolves with a warning the stop's report carried (it was signalled although an OS manager runs it, or may). */
  stopDaemon: () => Promise<string | void>;
  /** Unregisters this home's daemon from the OS manager and removes its private environment file, so nothing starts a
   *  daemon for the destroyed home at the next login (the unit or agent lives outside the state root, which destroy
   *  recreates). Undefined when the state root isn't the home a registration is for. Absent: nothing to retire. */
  retireStartup?: (stateRoot: string) => Promise<{ lines: string[]; remaining: string[]; left?: string[] } | undefined>;
  inspectListener: (host: string, port: number) => Promise<ListenerInspection>;
  findListeningPid: (port: number) => number | null;
  killProcess: (pid: number) => void;
  exists: (path: string) => boolean;
  renamePath: (from: string, to: string) => void;
  removePath: (path: string) => void;
  mkdirp: (path: string) => void;
  listManagedTmuxSessions: (dbPath: string) => string[];
  resolveTmuxServerArgs?: (stateRoot: string) => string[];
  killTmuxSession: (sessionName: string, serverArgs?: readonly string[]) => boolean;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
}

function normalizePathForPrefix(path: string): string {
  return path.endsWith("/") ? path : `${path}/`;
}

export function isWithinPath(candidate: string, root: string): boolean {
  if (candidate === root) return true;
  return candidate.startsWith(normalizePathForPrefix(root));
}

function formatTimestamp(date: Date): string {
  const yyyy = String(date.getFullYear());
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const min = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${yyyy}${mm}${dd}-${hh}${min}${ss}`;
}

export function buildBackupPath(targetPath: string, exists: (path: string) => boolean, now = new Date()): string {
  const stamp = formatTimestamp(now);
  const base = `${targetPath}.backup-${stamp}`;
  if (!exists(base)) return base;
  let suffix = 2;
  while (exists(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

export function listManagedTmuxSessionsFromDb(dbPath: string): string[] {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const rows = db.prepare(`
      SELECT DISTINCT
        COALESCE(
          b.tmux_session,
          (
            SELECT s2.session_name
            FROM sessions s2
            WHERE s2.node_id = n.id
            ORDER BY datetime(s2.created_at) DESC, s2.rowid DESC
            LIMIT 1
          )
        ) AS session_name
      FROM nodes n
      LEFT JOIN bindings b ON b.node_id = n.id
      WHERE COALESCE(b.attachment_type, 'tmux') = 'tmux'
    `).all() as Array<{ session_name: string | null }>;

    return rows
      .map((row) => row.session_name?.trim() ?? "")
      .filter((name): name is string => Boolean(name))
      .sort();
  } finally {
    db.close();
  }
}

export function buildDestroyPlan(
  scope: DestroyScope,
  backup: boolean,
  config: DestroyRuntimeConfig,
  deps: Pick<DestroyDeps, "exists" | "listManagedTmuxSessions" | "now">
): DestroyPlan {
  const warnings: string[] = [];
  const targets: DestroyTarget[] = [];

  const stateRootExists = deps.exists(config.stateRoot);
  targets.push({
    path: config.stateRoot,
    kind: "state_root",
    ...(backup && stateRootExists ? { backupPath: buildBackupPath(config.stateRoot, deps.exists, deps.now()) } : {}),
  });

  const addExternalTarget = (path: string, kind: DestroyTarget["kind"]) => {
    if (!deps.exists(path)) return;
    if (isWithinPath(path, config.stateRoot)) return;
    targets.push({
      path,
      kind,
      ...(backup ? { backupPath: buildBackupPath(path, deps.exists, deps.now()) } : {}),
    });
    warnings.push(`${kind} is outside state root and will be ${backup ? "backed up separately" : "deleted separately"}: ${path}`);
  };

  addExternalTarget(config.dbPath, "db_file");
  addExternalTarget(`${config.dbPath}-shm`, "db_shm");
  addExternalTarget(`${config.dbPath}-wal`, "db_wal");
  addExternalTarget(config.transcriptsPath, "transcripts_dir");

  let managedTmuxSessions: string[] = [];
  if (scope === "all" && deps.exists(config.dbPath)) {
    try {
      managedTmuxSessions = deps.listManagedTmuxSessions(config.dbPath);
    } catch (err) {
      warnings.push(`Failed to enumerate managed tmux sessions from ${config.dbPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    scope,
    backup,
    stateRoot: config.stateRoot,
    daemonHost: config.daemonHost,
    daemonPort: config.daemonPort,
    managedTmuxSessions,
    targets,
    warnings,
  };
}

function isLocalHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "0.0.0.0";
}

export async function executeDestroy(plan: DestroyPlan, deps: DestroyDeps): Promise<DestroyResult> {
  // Resolve before stopping the daemon or moving its state. An unreadable record
  // must not turn a managed-session cleanup into a kill on the caller's server.
  const serverArgs = plan.scope === "all" ? deps.resolveTmuxServerArgs?.(plan.stateRoot) : undefined;
  const warnings = [...plan.warnings];
  const backupPaths: string[] = [];
  let stateRecreated = false;

  try {
    const warning = await deps.stopDaemon();
    if (warning) warnings.push(warning);
  } catch (err) {
    warnings.push(`stopDaemon failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  let daemonStopped = false;
  let portCleared = false;

  if (isLocalHost(plan.daemonHost)) {
    const before = await deps.inspectListener(plan.daemonHost, plan.daemonPort);
    if (before.kind === "openrig") {
      const listenerPid = deps.findListeningPid(plan.daemonPort);
      if (listenerPid !== null) {
        try {
          deps.killProcess(listenerPid);
        } catch (err) {
          warnings.push(`Failed to terminate listener pid ${listenerPid}: ${err instanceof Error ? err.message : String(err)}`);
        }
        for (let attempt = 0; attempt < 20; attempt += 1) {
          if ((await deps.inspectListener(plan.daemonHost, plan.daemonPort)).kind === "unreachable") break;
          await deps.sleep(100);
        }
      } else {
        warnings.push(`OpenRig responded on port ${plan.daemonPort}, but no listener pid was found.`);
      }
    } else if (before.kind === "other_http") {
      warnings.push(`Port ${plan.daemonPort} is occupied by a live non-OpenRig HTTP listener. State was left untouched.`);
    }

    const after = await deps.inspectListener(plan.daemonHost, plan.daemonPort);
    portCleared = after.kind === "unreachable";
    daemonStopped = portCleared;
  } else {
    warnings.push(`Daemon host ${plan.daemonHost} is not local. rig destroy only operates on local daemon targets; state was left untouched.`);
  }

  if (!portCleared) {
    return {
      scope: plan.scope,
      backup: plan.backup,
      stateRoot: plan.stateRoot,
      backupPaths,
      daemonStopped,
      portCleared,
      stateRecreated,
      tmuxKilled: 0,
      tmuxMissing: 0,
      warnings,
    };
  }

  // Before the state goes: a registration left behind would start a daemon for this home at the next login, in the state
  // root recreated below. Its retirement never stops the destroy; what's left is named.
  let startup: DestroyResult["startup"];
  if (deps.retireStartup) {
    try {
      startup = await deps.retireStartup(plan.stateRoot);
    } catch (err) {
      startup = { lines: [`This home's start-at-login registration couldn't be checked or removed: ${err instanceof Error ? err.message : String(err)}`], remaining: ["rig daemon startup off"] };
    }
  }

  let tmuxKilled = 0;
  let tmuxMissing = 0;
  if (plan.scope === "all") {
    for (const sessionName of plan.managedTmuxSessions) {
      if (deps.killTmuxSession(sessionName, serverArgs)) tmuxKilled += 1;
      else tmuxMissing += 1;
    }
  }

  const moved: Array<{ from: string; to?: string }> = [];
  for (const target of plan.targets) {
    if (!deps.exists(target.path)) continue;
    if (plan.backup && target.backupPath) {
      deps.renamePath(target.path, target.backupPath);
      backupPaths.push(target.backupPath);
      moved.push({ from: target.path, to: target.backupPath });
    } else {
      deps.removePath(target.path);
      moved.push({ from: target.path });
    }
  }
  // A file retirement couldn't remove (the private environment file) that was in what moved: in the backup now, so the
  // command that removes it names it there; or gone with what was removed.
  for (const file of startup?.left ?? []) {
    const went = moved.find((target) => file !== target.from && isWithinPath(file, target.from));
    if (!went || !startup) continue;
    const command = `rm -f ${shellWord(file)}`;
    if (went.to) {
      const now = join(went.to, relative(went.from, file));
      startup.remaining = startup.remaining.map((line) => (line === command ? `rm -f ${shellWord(now)}` : line));
      startup.lines.push(`${file} went into the backup with the rest, at ${now}: it can hold secrets, so remove it there.`);
    } else {
      startup.remaining = startup.remaining.filter((line) => line !== command);
      startup.lines.push(`${file} was removed with the rest.`);
    }
  }

  deps.mkdirp(plan.stateRoot);
  stateRecreated = true;

  return {
    scope: plan.scope,
    backup: plan.backup,
    stateRoot: plan.stateRoot,
    backupPaths,
    daemonStopped,
    portCleared,
    stateRecreated,
    tmuxKilled,
    tmuxMissing,
    warnings,
    ...(startup && (startup.lines.length || startup.remaining.length) ? { startup: { lines: startup.lines, remaining: startup.remaining } } : {}),
  };
}

export function findListeningPidWithLsof(port: number): number | null {
  try {
    const output = execFileSync("lsof", ["-ti", `tcp:${port}`, "-sTCP:LISTEN"], { encoding: "utf-8" }).trim();
    if (!output) return null;
    const first = output.split(/\s+/)[0]?.trim();
    if (!first) return null;
    const pid = parseInt(first, 10);
    return Number.isNaN(pid) ? null : pid;
  } catch {
    return null;
  }
}

export function killTmuxSessionWithCli(sessionName: string, serverArgs: readonly string[] = []): boolean {
  try {
    execFileSync("tmux", [...serverArgs, "kill-session", "-t", exactSessionTarget(sessionName)], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
