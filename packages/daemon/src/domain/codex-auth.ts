// OPR.0.4.1.29 — rig auth secret-safe core.
//
// This module operates directly on the operator's Codex auth files in a Codex home. The `rig auth` CLI command uses
// it, and the daemon uses its list, save and switch for `rig provider switch --seat`, on the home the seat runs on.
// A token never reaches a returned value (below), so none can enter the daemon queue / SSE stream / SQLite / event log.
//
// SECRET INVARIANTS (non-negotiable): no auth/refresh/access token value is ever returned in, or used
// to build, any human-facing string. Functions return STRUCTURED, non-secret result objects
// (presence / mode / parseability / login-state / names / counts); the auth FILE is snapshotted as a
// file (mode-guarded byte copy), never read into a printed value. CODEX_HOME defaults to $HOME/.codex
// and is env-overridable (tests point it at a fixture); no personal/operator path is baked in.
import path from "node:path";
import { parseTomlRoot } from "./toml-tables.js";
import { userInfo } from "node:os";

/** The account's home from the OS account database. Unlike os.homedir() this does not echo
 *  an empty $HOME back, so a HOME="" process still lands under the real home. Empty string
 *  when the OS reports no home at all: the caller keeps the historical cwd-relative
 *  ".codex" rather than erroring. */
function accountHome(): string {
  try { return userInfo().homedir ?? ""; } catch { return ""; }
}
import fs from "node:fs";
import { windowsAuthFile } from "./windows-owned-text.js";
import { createPrivateTextFile } from "./private-text-file.js";
import { resolveCodexCommand } from "./windows-provider-command.js";
import { readPlatformEnv } from "./platform-env.js";
import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { prepareWindowsJobProcess } from "./windows-job-process.js";
import { MANAGED_AUTH_LINK_MARKER, isOpenRigAuthLink } from "./codex-managed-home.js";
import { operatorShellWord } from "../adapters/shell-quote.js";

/** Strict profile-name whitelist: alnum-led, then [A-Za-z0-9._-], 1..64 chars. Excludes /, \, ~,
 *  leading dot, whitespace, control, and shell metacharacters. Fail closed. */
const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function validateProfileName(name: unknown): name is string {
  return typeof name === "string" && name.length > 0 && name.length <= 64 && PROFILE_NAME_RE.test(name);
}

export interface CodexAuthPaths {
  /** Codex state dir — CODEX_HOME or $HOME/.codex. */
  codexHome: string;
  /** Saved-profile dir (0700). */
  profileDir: string;
  /** Active auth file the Codex CLI reads (0600). */
  activeAuth: string;
  /** Product-native seat->profile metadata registry (0600). */
  registryPath: string;
}

/** Resolve the Codex paths from an env map (default process.env). CODEX_HOME wins; else $HOME/.codex. */
export function resolveCodexHome(env: NodeJS.ProcessEnv = process.env): CodexAuthPaths {
  const selectedHome = readPlatformEnv(env, "HOME");
  const selectedCodexHome = readPlatformEnv(env, "CODEX_HOME");
  const home = selectedHome || accountHome();
  const codexHome =
    selectedCodexHome
      ? selectedCodexHome
      // HOME unset/empty (cron, systemd, some CI/container shells) must not yield a
      // cwd-relative ".codex" — auth files stay under the account's home.
      : path.join(home, ".codex");
  return {
    codexHome,
    profileDir: path.join(codexHome, "auth-profiles"),
    activeAuth: path.join(codexHome, "auth.json"),
    registryPath: path.join(codexHome, "auth-seat-registry.tsv"),
  };
}

// --- secret-safe fs helpers (no contents ever read into a returned/printed value) ---

function lstatSafe(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function sourceStat(p: string): fs.Stats | fs.BigIntStats | null {
  if (process.platform !== "win32") return lstatSafe(p);
  try { return fs.lstatSync(p, { bigint: true }); } catch { return null; }
}

function isDir(p: string): boolean {
  const st = lstatSafe(p);
  return st !== null && st.isDirectory();
}

function isFile(p: string): boolean {
  const st = lstatSafe(p);
  return st !== null && st.isFile();
}

/** Octal permission string (e.g. "600") or null when the path is absent/unstatable. */
export function codexAuthFileMode(p: string): string | null {
  const st = lstatSafe(p);
  if (st === null) return null;
  // Keep the existing safety token in the API; on Windows it represents an
  // owner-only protected DACL verified on the opened file, never POSIX mode bits.
  if (process.platform === "win32") {
    try { return windowsAuthFile("auth-mode", p).trim(); } catch { return "unsafe"; }
  }
  return (st.mode & 0o777).toString(8).padStart(3, "0");
}

/** A profile file is safe iff it exists, is a regular file (not a symlink — which could redirect us
 *  out of the profile dir), has link count 1 (a hardlink shares an inode that may live outside the
 *  profile dir), and lives directly in profileDir. */
function isSafeProfileFile(p: string, profileDir: string): boolean {
  const st = lstatSafe(p);
  if (st === null || st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) return false;
  return path.dirname(p) === profileDir;
}

/** True iff `dir` really resolves INSIDE realpath(codexHome). realpath follows every symlink in the
 *  chain, so a symlinked parent (e.g. an auth-profiles dir pointing outside) resolves out and is
 *  rejected — a lexical startsWith would be fooled. Returns false if either path can't be resolved. */
function realDirContained(dir: string, codexHome: string): boolean {
  try {
    const root = fs.realpathSync(codexHome);
    const resolved = fs.realpathSync(dir);
    const relative = path.relative(root, resolved);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  } catch {
    return false;
  }
}

/** A destination we are about to write SECRET bytes onto is safe to replace iff it is absent, or a
 *  regular file (not a symlink) with link count 1. A symlink redirects the write; a hardlink (nlink>1)
 *  shares an inode that may live outside CODEX_HOME — writing through either leaks secret bytes out. */
function destReplaceable(p: string): boolean {
  const st = lstatSafe(p);
  if (st === null) return true;
  return !st.isSymbolicLink() && st.isFile() && st.nlink === 1;
}

/** fd-first copy of `source` onto `dest` (OPR.0.4.3.23 secret-boundary B1 hardening). Closes the
 *  check-then-use gap that a path-based copy leaves open: an earlier lstat guard, then a copy that
 *  re-resolves the SOURCE PATH, can be redirected by an inode swap in the window (a crash, or a
 *  concurrent legitimate rig on the same auth home) — reading the wrong inode, a torn file, or briefly
 *  leaving a wider-than-0600 temp (CERT FIO45-C). Path-based pre-checks cannot close that race, so the
 *  authoritative check moves onto the OPENED fd:
 *   (1) SOURCE: openSync with O_NOFOLLOW (a final-component symlink swap fails closed), then fstat ON
 *       THE FD and validate the opened inode (regular file, nlink === 1 — a hardlink shares an inode
 *       that may live outside the boundary), and — when the caller passes its earlier lstat — confirm
 *       dev/ino still match (the inode was not swapped in the window). Read bytes FROM the fd; the
 *       source path is never re-resolved after the open.
 *   (2) DEST: openSync the temp with O_CREAT|O_EXCL (fresh inode; never a pre-existing hardlink/symlink)
 *       at 0600 AT creation (removes the create-then-chmod window), fchmod on the fd to pin 0600
 *       regardless of umask, write the source bytes, fsync, then renameSync as the SOLE atomic publish
 *       (a crash BEFORE the rename leaves the prior dest byte-intact — a strength we preserve).
 *  The temp stays co-located in dest's dir so the rename never crosses devices. The transient byte
 *  buffer is the only time secret bytes touch JS memory; it is never printed and is scrubbed in
 *  `finally`. Caller must still have verified dest's parent containment and that dest is replaceable
 *  (the lstat pre-checks stay as cheap fail-fast; this fd validation is the authoritative layer).
 *  Exported for the fd-first / crash-safety leak-hunt tests. */
export function copyOntoFresh(
  source: string,
  dest: string,
  expectSrc?: { dev: number | bigint; ino: number | bigint },
): boolean {
  if (process.platform === "win32") {
    if (expectSrc && [expectSrc.dev, expectSrc.ino].some(value => typeof value === "number" && !Number.isSafeInteger(value))) return false;
    try { windowsAuthFile("auth-copy", source, dest, expectSrc); return true; } catch { return false; }
  }
  const tmp = `${dest}.tmp-${process.pid}`;
  // O_NOFOLLOW fails the open closed if a final-component symlink was swapped in. (O_CLOEXEC is omitted:
  // it is undefined on macOS Node and absent from @types/node, and no child process is spawned during
  // this fd's synchronous lifetime, so close-on-exec would be a no-op here.)
  const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
  let srcFd = -1;
  let destFd = -1;
  let data: Buffer | null = null;
  try {
    try {
      fs.rmSync(tmp, { force: true }); // clear any stale temp so the O_EXCL create below succeeds
    } catch {
      /* ignore */
    }
    // (1) fd-first source read: open, then validate ON THE FD — never re-resolve the source path.
    srcFd = fs.openSync(source, fs.constants.O_RDONLY | NOFOLLOW);
    const st = fs.fstatSync(srcFd);
    if (!st.isFile() || st.nlink !== 1) return false; // authoritative: regular file, single link
    if (expectSrc && (st.dev !== expectSrc.dev || st.ino !== expectSrc.ino)) return false; // swapped in the window
    const size = st.size;
    data = Buffer.allocUnsafe(size);
    let read = 0;
    while (read < size) {
      const n = fs.readSync(srcFd, data, read, size - read, read);
      if (n === 0) break;
      read += n;
    }
    if (read !== size) return false; // torn/truncated read (the source changed under us) → fail safe
    // (2) fd-first dest temp: fresh inode (O_EXCL), 0600 AT creation, byte-copy, fsync, atomic rename.
    destFd = fs.openSync(tmp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | NOFOLLOW, 0o600);
    fs.fchmodSync(destFd, 0o600); // pin 0600 on the fd regardless of umask (no path chmod window)
    let written = 0;
    while (written < size) {
      written += fs.writeSync(destFd, data, written, size - written);
    }
    fs.fsyncSync(destFd); // durability before the sole atomic publish
    fs.closeSync(destFd);
    destFd = -1;
    fs.renameSync(tmp, dest); // atomic dir-entry swap; any old dest inode is unlinked, never written
    return true;
  } catch {
    return false;
  } finally {
    if (srcFd >= 0) {
      try {
        fs.closeSync(srcFd);
      } catch {
        /* ignore */
      }
    }
    if (destFd >= 0) {
      try {
        fs.closeSync(destFd);
      } catch {
        /* ignore */
      }
    }
    if (data) data.fill(0); // scrub the secret bytes out of the transient JS buffer
    try {
      fs.rmSync(tmp, { force: true }); // remove any orphan temp (no-op after a successful rename)
    } catch {
      /* ignore */
    }
  }
}

function countProfiles(profileDir: string): number {
  try {
    return fs.readdirSync(profileDir).filter((n) => n.endsWith(".json") && isFile(path.join(profileDir, n))).length;
  } catch {
    return 0;
  }
}

/** True iff the string contains a control character (<=0x1f or 0x7f), incl. tab/newline/CR which would
 *  corrupt a TSV row. Printable chars (spaces, hyphens, '@', '/') are allowed. Regex-free on purpose. */
function hasControlChar(v: string): boolean {
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
}

export interface CodexAuthDeps {
  /** Resolve the Codex login state using EXIT CODE ONLY — never the external command's stdout/stderr
   *  (any future codex version could print a token there). Default: spawn `codex login status` with
   *  stdio ignored and map the exit code. Injectable for hermetic tests. */
  loginStatus?: (codexHome: string) => "logged_in" | "not_logged_in" | "unavailable";
}

/** Default login-state probe: exit code only, output never captured (stdio: ignore = no leak path). */
function defaultLoginStatus(codexHome: string): "logged_in" | "not_logged_in" | "unavailable" {
  const env = { ...process.env, CODEX_HOME: codexHome };
  let launch: ReturnType<typeof resolveCodexCommand>;
  try { launch = resolveCodexCommand(env); } catch { return "unavailable"; }
  let probe: ReturnType<typeof prepareWindowsJobProcess> | undefined;
  try {
    const args = [...launch.prefix, "login", "status"];
    if (process.platform === "win32") probe = prepareWindowsJobProcess(launch.command, args, { env });
    const r = spawnSync(probe?.file ?? launch.command, probe?.args ?? args, {
      ...probe?.options, stdio: "ignore", env: probe?.options.env ?? env, windowsHide: true,
      ...(probe ? { timeout: 5000, killSignal: "SIGKILL" as const } : {}),
    });
    // 125 also names a native helper failure; it cannot prove a signed-out CLI.
    if (r.error || (probe && r.status === 125)) return "unavailable";
    return r.status === 0 ? "logged_in" : "not_logged_in";
  } catch { return "unavailable"; }
  finally { probe?.dispose(); }
}

export interface AuthStatusResult {
  codexHome: string;
  codexHomePresent: boolean;
  profileDirPresent: boolean;
  activeAuthPresent: boolean;
  activeAuthMode: string | null;
  activeAuthModeSafe: boolean | "unknown";
  profileCount: number;
  loginStatus: "logged_in" | "not_logged_in" | "unavailable";
}

/** Report auth-file presence/mode/safety + profile count + login-state. NEVER reads token contents. */
export function authStatus(paths: CodexAuthPaths, deps: CodexAuthDeps = {}): AuthStatusResult {
  const activeAuthPresent = isFile(paths.activeAuth);
  const activeAuthMode = activeAuthPresent ? codexAuthFileMode(paths.activeAuth) : null;
  return {
    codexHome: paths.codexHome,
    codexHomePresent: isDir(paths.codexHome),
    profileDirPresent: isDir(paths.profileDir),
    activeAuthPresent,
    activeAuthMode,
    activeAuthModeSafe: activeAuthMode === null ? "unknown" : activeAuthMode === "600",
    profileCount: countProfiles(paths.profileDir),
    loginStatus: (deps.loginStatus ?? defaultLoginStatus)(paths.codexHome),
  };
}

export type AuthValidateResult =
  | { ok: true; name: string; path: string; mode: string }
  | {
      ok: false;
      reason: "invalid_profile" | "missing_profile" | "unsafe_path" | "unsafe_permissions" | "malformed_json" | "parse_check_unavailable";
    };

/** Validate a saved profile: name whitelist -> safe regular file -> 0600 -> JSON parseable. The
 *  parse is in-memory and the result is discarded; on failure we return a FIXED reason and never the
 *  JSON.parse error (its message can include a snippet of the file = a secret). */
export function authValidate(paths: CodexAuthPaths, name: string): AuthValidateResult {
  if (!validateProfileName(name)) return { ok: false, reason: "invalid_profile" };
  const target = path.join(paths.profileDir, `${name}.json`);
  if (lstatSafe(target) === null) return { ok: false, reason: "missing_profile" };
  // Safe regular file (no symlink/hardlink) AND a profile dir that really resolves inside CODEX_HOME.
  if (!isSafeProfileFile(target, paths.profileDir) || !realDirContained(paths.profileDir, paths.codexHome)) {
    return { ok: false, reason: "unsafe_path" };
  }
  if (codexAuthFileMode(target) !== "600") return { ok: false, reason: "unsafe_permissions" };
  let content: string;
  try {
    if (process.platform === "win32") {
      const bytes = Buffer.from(windowsAuthFile("auth-read", target), "base64");
      try { content = bytes.toString("utf8"); } finally { bytes.fill(0); }
    } else content = fs.readFileSync(target, "utf8");
  } catch {
    return { ok: false, reason: "parse_check_unavailable" };
  }
  try {
    JSON.parse(content);
  } catch {
    // Intentionally ignore the error object — its message can echo file content (a secret).
    return { ok: false, reason: "malformed_json" };
  }
  return { ok: true, name, path: target, mode: "600" };
}

/** `cli_auth_credentials_store` from a Codex home's config.toml (top-level keys only): the value, null when the file or
 *  key is absent, undefined when the file can't be read or parsed. Codex keeps the login in auth.json only for the file store. */
export function codexCredentialStore(codexHome: string): string | null | undefined {
  let text: string;
  try { text = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8"); } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
  }
  const root = parseTomlRoot(text.split("\n"));
  if (root === null) return undefined;
  const store = root.cli_auth_credentials_store;
  return typeof store === "string" ? store : null;
}

// Two commands saving the same profile take turns through a lock folder beside it (`<name>.json.lock`, so nothing that
// lists profiles sees it), as host-bindings.ts does. The lock is advisory: a save that can't get it goes ahead.
// The wait blocks the daemon, whose provider switch saves on its only thread, so it's short: a whole save took about 4 ms,
// and 128 ms at worst in 1,000 beside four processes writing to disk. A lock older than the stale time counts as left by
// a crash, so a save that really runs that long can lose its lock to another. It then leaves that one's lock alone.
// What stays: a save held up just between checking a lock folder's time and removing it can remove a newer lock.
const PROFILE_LOCK_RETRY_MS = 5;
const PROFILE_LOCK_WAIT_MS = 300;
const PROFILE_LOCK_STALE_MS = 2_000;
const profileLockSleep = new Int32Array(new SharedArrayBuffer(4));

/** The lock's time once this save holds it, null when it can't be had. A lock taken over from it is at least the stale
 *  time younger, so the time tells the two apart (an inode number can be used again at once). */
function acquireProfileLock(lockDir: string): number | null {
  const deadline = Date.now() + PROFILE_LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.mkdirSync(lockDir);
      return fs.statSync(lockDir).mtimeMs;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return null;
      try {
        if (Date.now() - fs.statSync(lockDir).mtimeMs > PROFILE_LOCK_STALE_MS) fs.rmdirSync(lockDir);
      } catch {
        /* released or taken over meanwhile: try again */
      }
      if (Date.now() >= deadline) return null;
      Atomics.wait(profileLockSleep, 0, 0, PROFILE_LOCK_RETRY_MS);
    }
  }
}

/** Runs `write` holding the lock of the profile at `target`, or without it when it can't be had (`locked` false). */
function withProfileLock<T>(target: string, write: (locked: boolean) => T): T {
  const lockDir = `${target}.lock`;
  const held = acquireProfileLock(lockDir);
  try {
    return write(held !== null);
  } finally {
    if (held !== null) try {
      if (fs.statSync(lockDir).mtimeMs === held) fs.rmdirSync(lockDir);
    } catch { /* best-effort: a lock left behind goes stale */ }
  }
}

/** The saved-profile dir, made 0700 inside the Codex home. A symlinked one is refused BEFORE mkdir/chmod, so OpenRig never
 *  follows it out of CODEX_HOME or changes the outside target's mode, and the dir must REALLY resolve inside CODEX_HOME
 *  (defeats a symlinked auth-profiles parent). */
function prepareProfileDir(paths: CodexAuthPaths): { ok: true } | { ok: false; reason: "unsafe_path" | "io_error" } {
  const pdStat = lstatSafe(paths.profileDir);
  if (pdStat !== null && pdStat.isSymbolicLink()) return { ok: false, reason: "unsafe_path" };
  try {
    if (process.platform === "win32") {
      fs.mkdirSync(paths.codexHome, { recursive: true });
      windowsAuthFile("auth-directory", paths.profileDir);
    } else {
      fs.mkdirSync(paths.profileDir, { recursive: true });
      fs.chmodSync(paths.profileDir, 0o700);
    }
  } catch {
    return { ok: false, reason: "io_error" };
  }
  if (!realDirContained(paths.profileDir, paths.codexHome)) return { ok: false, reason: "unsafe_path" };
  return { ok: true };
}

export type AuthSaveResult =
  /** `replaced`: a profile of that name was there before, and this save replaced it. `withoutLock`: it went ahead without
   *  the profile's lock, so another command saving the same profile may have been writing it too. */
  | { ok: true; name: string; path: string; mode: string; replaced: boolean; withoutLock?: true }
  /** `store`: with no active auth.json, the home's cli_auth_credentials_store when it names another store than the file. */
  | { ok: false; reason: "invalid_profile" | "not_configured" | "unsafe_path" | "io_error"; store?: string };

/** Snapshot the active auth file into a named profile (0600 file in the 0700 profile dir). Byte-copy
 *  via copyFileSync — contents never enter JS memory; result reports name/path/mode only. This is the one write path for
 *  saved profiles, and it holds the profile's lock from its checks through the rename. A caller that needs the profile to
 *  be in some state says so with `expected`, which is checked under that lock: "absent" refuses a name that is taken. */
export function authSave(paths: CodexAuthPaths, name: string): AuthSaveResult;
export function authSave(paths: CodexAuthPaths, name: string, expected: "absent"): AuthSaveResult | { ok: false; reason: "name_taken" };
export function authSave(paths: CodexAuthPaths, name: string, expected?: "absent"): AuthSaveResult | { ok: false; reason: "name_taken" } {
  if (!validateProfileName(name)) return { ok: false, reason: "invalid_profile" };
  const target = path.join(paths.profileDir, `${name}.json`);
  const refused = (): { ok: false; reason: "name_taken" | "io_error" } | null => {
    if (expected !== "absent") return null;
    try {
      return fs.lstatSync(target, { throwIfNoEntry: false }) ? { ok: false, reason: "name_taken" } : null;
    } catch {
      return { ok: false, reason: "io_error" };
    }
  };
  // A taken name is refused even with no login to save. The check that decides is the one under the lock.
  const early = refused();
  if (early) return early;
  const activeStat = sourceStat(paths.activeAuth);
  if (activeStat === null || !activeStat.isFile()) {
    const store = codexCredentialStore(paths.codexHome);
    return { ok: false, reason: "not_configured", ...(store && store !== "file" ? { store } : {}) };
  }
  const dir = prepareProfileDir(paths);
  if (!dir.ok) return dir;
  return withProfileLock(target, (locked) => {
    const taken = refused();
    if (taken) return taken;
    // The existing target must not be a symlink/hardlink/non-regular file (defeats writing secret bytes through an
    // inode that lives outside CODEX_HOME).
    if (!destReplaceable(target)) return { ok: false, reason: "unsafe_path" };
    const replaced = lstatSafe(target) !== null;
    // Thread this lstat so copyOntoFresh can confirm the opened fd is still the same inode (dev/ino) it was checked as:
    // a swap of the active auth in the check-then-use window fails safe. It's read here, since a switch may have
    // replaced the active auth during the wait for the lock. There was a login above, so not finding it now is a failed
    // save, never "not_configured": a provider switch goes ahead on that one, without a copy to undo with.
    const srcStat = sourceStat(paths.activeAuth);
    if (srcStat === null || !srcStat.isFile()) return { ok: false, reason: "io_error" };
    if (!copyOntoFresh(paths.activeAuth, target, { dev: srcStat.dev, ino: srcStat.ino })) return { ok: false, reason: "io_error" };
    return { ok: true, name, path: target, mode: "600", replaced, ...(locked ? {} : { withoutLock: true as const }) };
  });
}

export type AuthSwitchResult =
  | { ok: true; name: string; activePath: string; mode: string; note: string;
      /** The home's auth.json was OpenRig's link to the person's own sign-in: the switch kept that link first, under this
       *  name, and switching to the name puts the link back. */
      keptLink?: string;
      /** `name` was such a kept link: OpenRig's link to `target` is back, and the login that was active in the home is
       *  kept as the saved login `savedBefore` (null when there was none). */
      restoredLink?: { target: string; savedBefore: string | null } }
  | { ok: false; reason: "invalid_profile" | "missing_profile" | "unsafe_path" | "unsafe_permissions" | "io_error" };

/** Beside the saved logins: OpenRig's link from a Codex home's auth.json to the person's own sign-in, kept when a switch
 *  replaced it, so `rig auth switch <name>` can put the same link back. It holds what the link's marker holds, the file
 *  the link points at, and nothing of the sign-in. It isn't a saved login: rig auth list and sign-out read only *.json. */
const KEPT_LINK_SUFFIX = ".openrig-link";

const RESTART_NOTE = "live Codex sessions do not switch accounts in place; restart the affected seats to pick up the new profile.";

/** `before-switch-<UTC time>`, the name a switch keeps what it replaced under, as the provider switch names its copy. */
function beforeSwitchName(now: () => Date): string {
  return `before-switch-${now().toISOString().replace(/[-:]/g, "")}`;
}

/** `base`, else `base-2` … `base-9`: the first name no saved login or kept link has. Null when all are taken. */
function freeKeptName(paths: CodexAuthPaths, base: string): string | null {
  for (let n = 1; n <= 9; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    if (lstatSafe(path.join(paths.profileDir, `${name}.json`)) === null
      && lstatSafe(path.join(paths.profileDir, `${name}${KEPT_LINK_SUFFIX}`)) === null) return name;
  }
  return null;
}

/** Keep OpenRig's link at the active auth.json under `name`: the file it points at (readlink; the sign-in is never opened
 *  or copied), written once at 0600 in the 0700 saved-profile dir. A name a saved login or kept link has is refused. */
function keepOpenRigLink(paths: CodexAuthPaths, name: string):
  { ok: true; record: string; target: string } | { ok: false; reason: "unsafe_path" | "io_error" } {
  const dir = prepareProfileDir(paths);
  if (!dir.ok) return dir;
  if (lstatSafe(path.join(paths.profileDir, `${name}.json`)) !== null) return { ok: false, reason: "io_error" };
  const record = path.join(paths.profileDir, `${name}${KEPT_LINK_SUFFIX}`);
  try {
    const target = fs.readlinkSync(paths.activeAuth);
    fs.writeFileSync(record, `${target}\n`, { flag: "wx", mode: 0o600 });
    return { ok: true, record, target };
  } catch {
    return { ok: false, reason: "io_error" };
  }
}

/** Put OpenRig's link back from a kept link: the marker first, then the link, renamed over auth.json in one step (the Pi
 *  pattern prepareManagedCodexHome uses). A plain login file there is kept first, as a saved login through authSave, and
 *  named in the result; another link, a folder or a hard link is refused, as a switch refuses them. The person's file the
 *  link points at is never opened or written. */
function restoreOpenRigLink(paths: CodexAuthPaths, name: string, record: string, now: () => Date): AuthSwitchResult {
  if (!isSafeProfileFile(record, paths.profileDir) || !realDirContained(paths.profileDir, paths.codexHome)) return { ok: false, reason: "unsafe_path" };
  let target: string;
  try { target = fs.readFileSync(record, "utf8").trim(); } catch { return { ok: false, reason: "io_error" }; }
  if (!path.isAbsolute(target) || hasControlChar(target)) return { ok: false, reason: "unsafe_path" };
  const marker = path.join(paths.codexHome, MANAGED_AUTH_LINK_MARKER);
  const home = operatorShellWord(paths.codexHome);
  const linked = { ok: true as const, name, activePath: paths.activeAuth, mode: "link" };
  if (isOpenRigAuthLink(paths.activeAuth) && fs.readlinkSync(paths.activeAuth) === target) {
    return { ...linked, restoredLink: { target, savedBefore: null },
      note: `This Codex home already uses your own sign-in through OpenRig's link to ${target}; nothing changed.` };
  }
  let savedBefore: string | null = null;
  if (lstatSafe(paths.activeAuth) !== null) {
    if (!destReplaceable(paths.activeAuth)) return { ok: false, reason: "unsafe_path" };
    const before = freeKeptName(paths, beforeSwitchName(now));
    if (before === null) return { ok: false, reason: "io_error" };
    const saved = authSave(paths, before, "absent");
    if (!saved.ok) return { ok: false, reason: saved.reason === "unsafe_path" ? "unsafe_path" : "io_error" };
    savedBefore = saved.name;
  }
  const temporary = `${paths.activeAuth}.openrig-link-${process.pid}`;
  try {
    fs.writeFileSync(marker, `${target}\n`, { mode: 0o600 });
    fs.rmSync(temporary, { force: true });
    fs.symlinkSync(target, temporary);
    fs.renameSync(temporary, paths.activeAuth);
  } catch {
    try { fs.rmSync(temporary, { force: true }); } catch { /* nothing left to remove */ }
    if (!isOpenRigAuthLink(paths.activeAuth)) try { fs.rmSync(marker, { force: true }); } catch { /* a stale marker is never read alone */ }
    return { ok: false, reason: "io_error" };
  }
  return { ...linked, restoredLink: { target, savedBefore },
    note: `${RESTART_NOTE} This Codex home uses your own sign-in again, through OpenRig's link to ${target}, which wasn't opened or changed.`
      + (savedBefore ? ` The login that was active here is kept as "${savedBefore}" (rig auth switch --codex-home ${home} ${operatorShellWord(savedBefore)} switches back to it).` : "") };
}

/** Activate a saved profile (copy it onto the active auth at 0600). Refuses to widen perms over an
 *  existing unsafe active file. Byte-copy; no content echoed. When the active auth is OpenRig's marked link to the
 *  person's sign-in (OpenRig's own Codex home), that link is kept first, under `keepLinkAs` or a before-switch name, so
 *  the switch can be undone; switching to that name puts the link back (restoreOpenRigLink). */
export function authSwitch(paths: CodexAuthPaths, name: string, opts: { keepLinkAs?: string; now?: () => Date } = {}): AuthSwitchResult {
  if (!validateProfileName(name)) return { ok: false, reason: "invalid_profile" };
  const now = opts.now ?? (() => new Date());
  const source = path.join(paths.profileDir, `${name}.json`);
  const srcStat = sourceStat(source);
  if (srcStat === null) {
    const kept = path.join(paths.profileDir, `${name}${KEPT_LINK_SUFFIX}`);
    return lstatSafe(kept) === null ? { ok: false, reason: "missing_profile" } : restoreOpenRigLink(paths, name, kept, now);
  }
  if (!isSafeProfileFile(source, paths.profileDir)) return { ok: false, reason: "unsafe_path" };
  // Destination guard: a symlink/non-regular OR hardlinked (nlink>1) active auth would let the copy
  // write the selected profile's SECRET bytes THROUGH an inode living outside CODEX_HOME. Refuse it
  // (isFile() is false for a symlink, so the old isFile-gated check silently missed both cases).
  // OpenRig's own Codex home links its auth.json to the person's sign-in, with a marker naming the target: that link is
  // OpenRig's to replace. The copy below renames over the link itself, so the person's file is never written.
  const ownLink = isOpenRigAuthLink(paths.activeAuth);
  if (!ownLink && !destReplaceable(paths.activeAuth)) return { ok: false, reason: "unsafe_path" };
  if (isFile(paths.activeAuth)) {
    const m = codexAuthFileMode(paths.activeAuth);
    if (m !== null && m !== "600") return { ok: false, reason: "unsafe_permissions" };
  }
  try {
    fs.mkdirSync(paths.codexHome, { recursive: true });
  } catch {
    return { ok: false, reason: "io_error" };
  }
  if (!realDirContained(paths.codexHome, paths.codexHome)) return { ok: false, reason: "unsafe_path" };
  // OpenRig's link is kept before it's replaced: the way back to the person's own sign-in in this home.
  let kept: { name: string; record: string; target: string } | undefined;
  if (ownLink) {
    const keptName = opts.keepLinkAs ?? freeKeptName(paths, beforeSwitchName(now));
    if (keptName === null) return { ok: false, reason: "io_error" };
    if (!validateProfileName(keptName)) return { ok: false, reason: "invalid_profile" };
    const record = keepOpenRigLink(paths, keptName);
    if (!record.ok) return record;
    kept = { name: keptName, record: record.record, target: record.target };
  }
  // dev/ino continuity: the opened profile fd must still be the inode we checked (swap in the window fails safe).
  if (!copyOntoFresh(source, paths.activeAuth, { dev: srcStat.dev, ino: srcStat.ino })) {
    if (kept) try { fs.rmSync(kept.record, { force: true }); } catch { /* the link is still in place */ }
    return { ok: false, reason: "io_error" };
  }
  if (ownLink) {
    try { fs.rmSync(path.join(paths.codexHome, MANAGED_AUTH_LINK_MARKER), { force: true }); } catch { /* the link is gone either way */ }
  }
  return {
    ok: true,
    name,
    activePath: paths.activeAuth,
    mode: "600",
    note: kept
      ? `${RESTART_NOTE} This Codex home used your own sign-in through OpenRig's link to ${kept.target}, which this switch replaced; ${kept.target} is unchanged. `
        + `OpenRig kept that link as "${kept.name}": rig auth switch --codex-home ${operatorShellWord(paths.codexHome)} ${operatorShellWord(kept.name)} puts it back, keeping the login active then as a saved login first.`
      : RESTART_NOTE,
    ...(kept ? { keptLink: kept.name } : {}),
  };
}

/** List saved profile names (safe regular *.json files in the profile dir), sorted. No contents read.
 *  Refuses to list through a symlinked / out-of-tree profile dir (returns []), so a redirected parent
 *  never exposes file names from outside CODEX_HOME. */
export function authList(paths: CodexAuthPaths): string[] {
  if (!realDirContained(paths.profileDir, paths.codexHome)) return [];
  try {
    return fs
      .readdirSync(paths.profileDir)
      .filter((n) => n.endsWith(".json") && isSafeProfileFile(path.join(paths.profileDir, n), paths.profileDir))
      .map((n) => n.slice(0, -".json".length))
      .sort();
  } catch {
    return [];
  }
}

export type AuthSignOutResult =
  | {
      ok: true;
      /** "absent" when the selected file is gone; "unchecked" when its login could not be identified, so nothing was changed. */
      target: "profile" | "active" | "absent" | "unchecked";
      /** "incomplete" when anything was left unchecked or not removed; "absent" when the selected file is gone. */
      outcome: "signed_out" | "incomplete" | "absent";
      removedActive: boolean;
      removedProfiles: string[];
      /** Copies of the login removed from sign-in folders that rig auth login left behind; absent when there were none. */
      removedStagedLogins?: number;
      /** Copies of the login that couldn't be removed (named by their place in the home). */
      notRemoved: string[];
      /** Saved profiles kept because they hold another login (another person, workspace or API key). */
      keptProfiles: number;
      /** Absent target only: saved profiles left in the home, not checked, since there was no login to compare them with. */
      savedProfiles?: number;
      /** Entries kept because whose login they hold couldn't be checked: not a plain file, unreadable, not a login, or a
       *  login without the person or workspace needed to tell it apart. */
      unchecked: string[];
      note: string;
    }
  | { ok: false; reason: "invalid_profile" };

export const SIGN_OUT_NOTE = "Checked locations: auth.json, auth-profiles/*.json and auth-login/*/auth.json in this Codex home. Other locations are not scanned. "
  + "This local cleanup doesn't revoke the login at OpenAI. "
  + "Native Codex logout, this local cleanup and revocation at the provider are separate operations.";

/** A candidate login file's bytes, read through one descriptor opened without following a link and checked to be a plain,
 *  single-link file, with the inode it was read from; null otherwise. The caller scrubs the buffer. */
function readLoginFile(p: string): { bytes: Buffer; dev: number; ino: number } | null {
  let fd = -1;
  try {
    const before = lstatSafe(p);
    if (!before?.isFile() || before.nlink !== 1) return null;
    // A non-regular entry must not wait for a writer, including one replacing the file after this check.
    fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    return st.isFile() && st.nlink === 1 ? { bytes: fs.readFileSync(fd), dev: st.dev, ino: st.ino } : null;
  } catch { return null; } finally { if (fd >= 0) try { fs.closeSync(fd); } catch { /* ignore */ } }
}

/** Whose login a Codex auth file holds: the ChatGPT workspace (tokens.account_id, else the id_token's chatgpt_account_id;
 *  null when neither) and the person in it, read from the id_token's auth claims as Codex reads them (chatgpt_user_id,
 *  else user_id; null when the record has none or the token doesn't decode). null for an API-key login, undefined when it
 *  cannot identify a login. In memory only; never returned or printed. */
function loginIdentity(bytes: Buffer): { workspace: string | null; person: string | null } | null | undefined {
  try {
    const login = JSON.parse(bytes.toString("utf8")) as {
      tokens?: { account_id?: unknown; id_token?: unknown; access_token?: unknown; refresh_token?: unknown }; OPENAI_API_KEY?: unknown } | null;
    const tokens = login?.tokens;
    const claims = tokenAuthClaims(tokens?.id_token);
    // Codex fills account_id from the id_token's chatgpt_account_id at login, and may store it as null.
    const workspace = nonEmpty(tokens?.account_id) ?? nonEmpty(claims?.chatgpt_account_id);
    const person = nonEmpty(typeof claims?.chatgpt_user_id === "string" ? claims.chatgpt_user_id : claims?.user_id);
    if (workspace !== null || [tokens?.id_token, tokens?.access_token, tokens?.refresh_token].some((t) => nonEmpty(t) !== null)) return { workspace, person };
    return nonEmpty(login?.OPENAI_API_KEY) !== null ? null : undefined;
  } catch { return undefined; }
}

function nonEmpty(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** The id_token payload's "https://api.openai.com/auth" claims; null when it doesn't decode as Codex decodes it. */
function tokenAuthClaims(idToken: unknown): { chatgpt_user_id?: unknown; user_id?: unknown; chatgpt_account_id?: unknown } | null {
  const parts = typeof idToken === "string" ? idToken.split(".") : [];
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) return null;
  try {
    const payload = Buffer.from(parts[1]!, "base64url");
    // Buffer's decoder is forgiving; Codex requires canonical URL_SAFE_NO_PAD.
    if (payload.toString("base64url") !== parts[1]) return null;
    const auth = (JSON.parse(payload.toString("utf8")) as Record<string, unknown> | null)?.["https://api.openai.com/auth"];
    return auth && typeof auth === "object" ? auth as { chatgpt_user_id?: unknown; user_id?: unknown; chatgpt_account_id?: unknown } : null;
  } catch { return null; }
}

/** Sign out one login from one Codex home: remove the active auth.json and every saved profile holding the same login,
 *  whatever saved it (rig auth save, a provider switch's before-switch copy, or a sign-in page's account pool), and every
 *  copy a rig auth login left in its own folder, which the next one would save as a profile again. The login
 *  is the named profile's, or the active auth.json's when none is named. Same login means the same person in the same
 *  ChatGPT workspace (tokens.account_id, else the id_token's chatgpt_account_id, as Codex fills it), so a refreshed copy
 *  counts and a colleague's login in that workspace stays. When a person or workspace needed to tell two logins apart is
 *  missing, only the selected file and byte-identical copies go, and the logins it can't tell apart stay as unchecked. An
 *  API-key login matches only byte-identical copies. Other logins, other homes and
 *  anything not read as a login stay. Anything unchecked or not removed makes the outcome incomplete. Nothing is
 *  revoked at the provider (SIGN_OUT_NOTE). A sign-in page keeping its own account pool in this store should match by
 *  the same rule; change them together. */
export function authSignOut(paths: CodexAuthPaths, profile?: string): AuthSignOutResult {
  if (profile !== undefined && !validateProfileName(profile)) return { ok: false, reason: "invalid_profile" };
  const targetPath = profile === undefined ? paths.activeAuth : path.join(paths.profileDir, `${profile}.json`);
  const result = { ok: true as const, target: (profile === undefined ? "active" : "profile") as "profile" | "active",
    outcome: "signed_out" as "signed_out" | "incomplete", removedActive: false, removedProfiles: [] as string[],
    removedStagedLogins: undefined as number | undefined, notRemoved: [] as string[],
    keptProfiles: 0, unchecked: [] as string[], note: SIGN_OUT_NOTE };
  const targetLabel = profile === undefined ? "auth.json" : `auth-profiles/${profile}.json`;
  const uncheckedTarget = (label = targetLabel): AuthSignOutResult => ({ ...result, target: "unchecked", outcome: "incomplete",
    unchecked: [...new Set([...result.unchecked, label])] });
  // A profile folder that is a link, or resolves outside the home, is never listed or read through: it is named unchecked.
  // Recheck at each use: the folder can change after the selected or a candidate file was read.
  // Once observed unchecked, leave it alone for the rest of this operation and name it only once.
  let uncheckedProfiles = false;
  const profileDirUnchecked = (): boolean => {
    if (!uncheckedProfiles) {
      const dir = lstatSafe(paths.profileDir);
      if (dir !== null && (dir.isSymbolicLink() || !realDirContained(paths.profileDir, paths.codexHome))) {
        uncheckedProfiles = true;
        result.unchecked.push("auth-profiles/");
      }
    }
    return uncheckedProfiles;
  };
  if (profileDirUnchecked() && profile !== undefined) return uncheckedTarget("auth-profiles/");
  try { fs.lstatSync(targetPath); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR"
      ? { ...result, target: "absent", outcome: "absent", ...(profileDirUnchecked() ? {} : { savedProfiles: authList(paths).length }) } : uncheckedTarget();
  }
  const read = readLoginFile(targetPath);
  if (read === null) return uncheckedTarget();
  const target = read.bytes, id = loginIdentity(target);
  if (id === undefined) { target.fill(0); return uncheckedTarget(); }
  const candidates: Array<{ file: string; name: string | null; label: string; attemptDir?: string }> = [];
  if (lstatSafe(paths.activeAuth) !== null) candidates.push({ file: paths.activeAuth, name: null, label: "auth.json" });
  if (!profileDirUnchecked()) try {
    for (const n of fs.readdirSync(paths.profileDir).filter((f) => f.endsWith(".json")).sort()) {
      candidates.push({ file: path.join(paths.profileDir, n), name: n.slice(0, -".json".length), label: `auth-profiles/${n}` });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") result.unchecked.push("auth-profiles/");
  }
  const loginRoot = path.join(paths.codexHome, LOGIN_DIR);
  // As for the profile folder: a sign-in folder that is a link, or resolves outside the home, is never read through.
  const attemptSafe = (dir: string): boolean => [loginRoot, dir].every((d) => isDir(d)) && realDirContained(dir, paths.codexHome);
  if (lstatSafe(loginRoot) !== null) try {
    if (!attemptSafe(loginRoot)) throw new Error("not a folder in this home");
    for (const id of fs.readdirSync(loginRoot).sort()) {
      const attemptDir = path.join(loginRoot, id), file = path.join(attemptDir, "auth.json");
      if (!isDir(attemptDir)) continue;
      try { fs.lstatSync(file); } catch (error) {
        // Any other error may hide a login: it stays a candidate, can't be read, and so is named unchecked.
        if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
      }
      candidates.push({ file, name: null, label: `${LOGIN_DIR}/${id}/auth.json`, attemptDir });
    }
  } catch { result.unchecked.push(`${LOGIN_DIR}/`); }
  // The selected file was already read. Use the listed name that is that same file (another spelling of it on a
  // case-insensitive volume), or keep its identity even if it disappeared from the listing.
  const selected = candidates.find((c) => c.file === targetPath)
    ?? candidates.find((c) => {
      if (c.name !== null && profileDirUnchecked()) return false;
      const st = lstatSafe(c.file); return st !== null && st.dev === read.dev && st.ino === read.ino;
    });
  if (!selected) candidates.push({ file: targetPath, name: profile ?? null, label: targetLabel });
  const selectedFile = selected?.file ?? targetPath;
  try {
    for (const c of candidates) {
      if (c.name !== null && profileDirUnchecked()) continue;
      const copy: ReturnType<typeof readLoginFile> = c.file === selectedFile ? read
        : c.attemptDir !== undefined && !attemptSafe(c.attemptDir) ? null : readLoginFile(c.file);
      if (copy === null) { result.unchecked.push(c.label); continue; }
      if (c.name !== null && profileDirUnchecked()) {
        if (copy !== read) copy.bytes.fill(0);
        continue;
      }
      const held = loginIdentity(copy.bytes);
      let same: boolean, unclassified = held === undefined;
      if (id === null) same = copy.bytes.equals(target);
      else if (!held) same = false;
      // Another login: a known workspace or a known person differs.
      else if ((id.workspace !== null && held.workspace !== null && held.workspace !== id.workspace)
        || (id.person !== null && held.person !== null && held.person !== id.person)) same = false;
      // The same login: the same known workspace and the same known person.
      else if (id.workspace !== null && held.workspace !== null && id.person !== null && held.person !== null) same = true;
      else { same = copy.bytes.equals(target); unclassified = !same; }   // not enough to tell: identical copies only
      if (copy !== read) copy.bytes.fill(0);
      if (!same) {
        if (unclassified) result.unchecked.push(c.label);
        else if (c.name !== null) result.keptProfiles++;
        continue;
      }
      // Remove the file that was read: one swapped in since (another inode) is left alone and named.
      const now = lstatSafe(c.file);
      if (now === null || !now.isFile() || now.nlink !== 1 || now.dev !== copy.dev || now.ino !== copy.ino
        || (c.attemptDir !== undefined && !attemptSafe(c.attemptDir))) { result.notRemoved.push(c.label); continue; }
      if (c.name !== null && profileDirUnchecked()) continue;
      try { fs.unlinkSync(c.file); } catch { result.notRemoved.push(c.label); continue; }
      if (c.attemptDir !== undefined) {
        result.removedStagedLogins = (result.removedStagedLogins ?? 0) + 1;
        // The rest of the folder holds no login. It stays while its sign-in may still be running.
        const record = readAttemptRecord(c.attemptDir);
        if (!pidAlive(record?.pid) && !pidAlive(record?.codexPid)) removeAttemptHome(c.attemptDir);
      } else if (c.name === null) result.removedActive = true; else result.removedProfiles.push(c.name);
    }
  } finally { target.fill(0); }
  if (result.unchecked.length || result.notRemoved.length) result.outcome = "incomplete";
  return result;
}

// --- rig auth login: sign in inside one attempt's own home, then import only that attempt's login ---
//
// Each sign-in runs `codex login --device-auth` with CODEX_HOME set to a fresh, empty attempt home at
// <codexHome>/auth-login/<attemptId>/, so codex never sees the target home (its device login first signs out of the
// home it is given). What happened is always read from the attempt's files after codex has stopped, never from the exit
// code alone. Nothing is activated: the target's auth.json and config.toml are never written.

const LOGIN_DIR = "auth-login";
const ATTEMPT_FILE = "attempt.json";
const STAGING_SUFFIX = ".new";
const STAGING_STALE_MS = 60 * 60 * 1000;
const ATTEMPT_CONFIG = 'cli_auth_credentials_store = "file"\n';
const DEFAULT_LOGIN_TIMEOUT_MS = 16 * 60_000;
const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_KILL_GRACE_MS = 3_000;
/** How long to wait for codex's output to close after it exits; a child it left behind can hold the pipe open. */
const OUTPUT_CLOSE_GRACE_MS = 500;
/** Output read while looking for the device prompt; past this the prompt is not looked for any more. */
const PROMPT_SCAN_LIMIT = 64 * 1024;

export type AuthLoginEvent =
  | { state: "starting" }
  | { state: "replaces"; profile: string; note: string }
  | { state: "waiting"; verificationUrl: string; userCode: string }
  | { state: "heartbeat" }
  | { state: "signed_in" }
  /** An attempt an earlier run left, reconciled before this one signs in, so it's said before the code. */
  | { state: "earlier_attempt"; name: string | null; outcome: AuthLoginOutcome; attemptDir?: string };

export type AuthLoginOutcome =
  | "saved"
  | "signed_in_not_saved"
  | "not_saved_profile_changed"
  | "failed"
  | "timed_out"
  | "cancelled"
  | "unknown"
  | "refused";

export interface AuthLoginResult {
  outcome: AuthLoginOutcome;
  name: string;
  /** Saved: a profile of that name was there before, and the login replaced it. */
  replaced?: boolean;
  profilePath?: string;
  /** The attempt home, kept for the person to decide about when the login was not saved but may hold a sign-in. */
  attemptDir?: string;
  /** The command that would activate the profile. Nothing is activated by the login. */
  switchCommand: string;
  /** Saved into a home whose store is keyring or auto: why the switch command may not select this login. */
  storeNote?: string;
  /** The returned outcome is an earlier attempt's, reconciled before a new sign-in would have started. */
  fromEarlierAttempt?: boolean;
  /** Refused: the name or a path was unsafe. Failed: codex could not be started. */
  reason?: "invalid_profile" | "unsafe_path" | "codex_unavailable";
  /** Earlier attempts reconciled first, other than the one returned. */
  earlierAttempts?: Array<{ name: string | null; outcome: AuthLoginOutcome; attemptDir?: string }>;
}

export interface AuthLoginOptions {
  onProgress?: (event: AuthLoginEvent) => void;
  /** Default 16 minutes; codex gives up by itself after 15. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Default 15 seconds. */
  heartbeatMs?: number;
  /** Time codex has to stop after SIGTERM before SIGKILL. */
  killGraceMs?: number;
  /** The environment codex runs with, with CODEX_HOME set to the attempt home. Default process.env. */
  env?: NodeJS.ProcessEnv;
  /** Starts codex. Default node's spawn. */
  spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
}

/** A profile file's state when a login started, to tell at import time whether something else changed it. */
type ProfileState = { absent: true } | { dev: number; ino: number; size: number; mtimeMs: number; sha256: string };

/** attempt.json: what a later run needs to reconcile an attempt it finds left over. Holds no secret. */
interface AttemptRecord {
  name: string;
  startedAt: string;
  deadline: string;
  pid: number;
  codexPid?: number;
  profileStart: ProfileState;
}

interface CodexExit {
  code: number | null;
  timedOut: boolean;
  aborted: boolean;
  started: boolean;
}

type Reconciled = Pick<AuthLoginResult, "outcome" | "replaced" | "profilePath" | "attemptDir">;

function replacesNote(name: string): string {
  return `This replaces the existing profile ${name}. Any provider account that refers to this profile by name will use the replacement when it next reads it.`;
}

function storeNote(name: string, store: string | null | undefined): string | undefined {
  const note = `rig auth switch ${name} writes auth.json, which won't select this login while Codex uses this home's keyring entry`;
  if (store === "keyring") return `${note}.`;
  if (store === "auto") return `${note} (with the auto store, that depends on whether the keyring entry is available).`;
  return undefined;
}

/** The profile file's state; null when it is not a plain single-link file or can't be read. */
function profileState(p: string): ProfileState | null {
  let st: fs.Stats;
  try { st = fs.lstatSync(p); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? { absent: true } : null;
  }
  const read = readLoginFile(p);
  if (read === null || read.dev !== st.dev || read.ino !== st.ino) return null;
  try {
    return { dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, sha256: createHash("sha256").update(read.bytes).digest("hex") };
  } finally { read.bytes.fill(0); }
}

function sameProfileState(a: ProfileState, b: ProfileState): boolean {
  if ("absent" in a || "absent" in b) return "absent" in a && "absent" in b;
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.sha256 === b.sha256;
}

/** <codexHome>/auth-login as a 0700 folder inside the home (on Windows, one with the owner-only ACL of the profile folder,
 *  which every attempt home made in it inherits); null when it is a link, not a folder, or can't be made. */
function prepareLoginRoot(codexHome: string): string | null {
  const dir = path.join(codexHome, LOGIN_DIR);
  const st = lstatSafe(dir);
  if (st !== null && (st.isSymbolicLink() || !st.isDirectory())) return null;
  try {
    if (process.platform === "win32") {
      fs.mkdirSync(codexHome, { recursive: true });
      windowsAuthFile("auth-directory", dir);
    } else {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700);
    }
  } catch { return null; }
  const now = lstatSafe(dir);
  return now !== null && now.isDirectory() && realDirContained(dir, codexHome) ? dir : null;
}

function writeAttemptRecord(attemptDir: string, record: AttemptRecord): void {
  const tmp = path.join(attemptDir, `${ATTEMPT_FILE}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, path.join(attemptDir, ATTEMPT_FILE));
}

function readAttemptRecord(attemptDir: string): Partial<AttemptRecord> | null {
  const file = path.join(attemptDir, ATTEMPT_FILE);
  if (!isFile(file)) return null;
  try {
    const record = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return record && typeof record === "object" ? record as Partial<AttemptRecord> : null;
  } catch { return null; }
}

/** A fresh 0700 attempt home with its record and its own file-store config; null when it can't be made safely. */
function createAttemptHome(loginRoot: string, record: AttemptRecord): string | null {
  const id = `${Date.now()}-${randomBytes(4).toString("hex")}`;
  // Made under a dot name that reconciling skips, then renamed into place whole, so a run reconciling at the same time
  // never finds it half made.
  const staging = path.join(loginRoot, `.${id}${STAGING_SUFFIX}`);
  const dir = path.join(loginRoot, id);
  try {
    fs.mkdirSync(staging, { mode: 0o700 }); // not recursive: fails if anything is already there
  } catch { return null; }
  try {
    const st = fs.lstatSync(staging);
    if (!st.isDirectory()) throw new Error("not a folder");
    fs.chmodSync(staging, 0o700);
    writeAttemptRecord(staging, record);
    fs.writeFileSync(path.join(staging, "config.toml"), ATTEMPT_CONFIG, { mode: 0o600, flag: "wx" });
    fs.renameSync(staging, dir);
    return dir;
  } catch {
    removeAttemptHome(staging);
    return null;
  }
}

/** Removed directly: running codex logout or login here could revoke the sign-in a saved profile shares. False when any
 *  of it is still there, left for a later run to reconcile. */
function removeAttemptHome(attemptDir: string): boolean {
  try { fs.rmSync(attemptDir, { recursive: true, force: true }); } catch { /* reported by the check below */ }
  return lstatSafe(attemptDir) === null;
}

/** The attempt's login and the profile hold the same bytes: authSave copies them unchanged, so that save happened. Only
 *  the hashes are compared; the copy is a new file, so its inode and times differ. */
function alreadySaved(paths: CodexAuthPaths, attemptDir: string, name: string): boolean {
  const staged = profileState(path.join(attemptDir, "auth.json"));
  const saved = profileState(path.join(paths.profileDir, `${name}.json`));
  return staged !== null && saved !== null && !("absent" in staged) && !("absent" in saved) && staged.sha256 === saved.sha256;
}

function dirIsEmpty(dir: string): boolean {
  try { return fs.readdirSync(dir).length === 0; } catch { return false; }
}

function pastDeadline(record: Partial<AttemptRecord>): boolean {
  const deadline = typeof record.deadline === "string" ? Date.parse(record.deadline) : NaN;
  return Number.isFinite(deadline) && Date.now() > deadline + DEFAULT_KILL_GRACE_MS;
}

function pidAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** An earlier attempt may still be signing in while its run or its codex is alive and its deadline has not passed. */
function attemptMayBeRunning(record: Partial<AttemptRecord> | null): boolean {
  if (record === null || pastDeadline(record)) return false;
  return pidAlive(record.pid) || pidAlive(record.codexPid);
}

/** What an attempt came to, read from its files after codex has stopped. `start` undefined: no start state was recorded,
 *  so the profile-changed check is skipped. `exit` undefined: an earlier run's attempt, whose exit is not known. */
function reconcileAttempt(
  paths: CodexAuthPaths, attemptDir: string, name: string | null, start: ProfileState | undefined, exit: CodexExit | undefined,
): Reconciled {
  const login = path.join(attemptDir, "auth.json");
  try { fs.lstatSync(login); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { outcome: "unknown", attemptDir };
    removeAttemptHome(attemptDir);
    if (exit === undefined) return { outcome: "failed" };
    if (exit.timedOut) return { outcome: "timed_out" };
    if (exit.aborted) return { outcome: "cancelled" };
    return { outcome: exit.code === 0 ? "signed_in_not_saved" : "failed" };
  }
  if (name === null) return { outcome: "unknown", attemptDir };
  if (start !== undefined) {
    const now = profileState(path.join(paths.profileDir, `${name}.json`));
    if (now === null || !sameProfileState(now, start)) return { outcome: "not_saved_profile_changed", attemptDir };
  }
  const saved = authSave({ ...paths, activeAuth: login }, name);
  if (!saved.ok) return { outcome: "unknown", attemptDir };
  const done = { outcome: "saved" as const, replaced: saved.replaced, profilePath: saved.path };
  return removeAttemptHome(attemptDir) ? done : { ...done, attemptDir };
}

/** Attempts left by earlier runs, reconciled by the same rules. One that may still be signing in is left alone. */
function reconcileLeftovers(paths: CodexAuthPaths, loginRoot: string): Array<Reconciled & { name: string | null }> {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(loginRoot, { withFileTypes: true }); } catch { return []; }
  const results: Array<Reconciled & { name: string | null }> = [];
  for (const entry of entries.filter((e) => e.isDirectory() && e.name.startsWith("."))) {
    // A half-made attempt home holds no login (codex never ran in it); one older than STAGING_STALE_MS was abandoned.
    const staging = path.join(loginRoot, entry.name);
    const st = entry.name.endsWith(STAGING_SUFFIX) ? lstatSafe(staging) : null;
    if (st !== null && Date.now() - st.mtimeMs > STAGING_STALE_MS) removeAttemptHome(staging);
  }
  for (const entry of entries.filter((e) => e.isDirectory() && !e.name.startsWith(".")).sort((a, b) => a.name.localeCompare(b.name))) {
    const attemptDir = path.join(loginRoot, entry.name);
    const record = readAttemptRecord(attemptDir);
    const name = validateProfileName(record?.name) ? record.name : null;
    // An earlier save whose folder couldn't be removed (its login is already the profile, byte for byte), or that
    // removal's empty remains: nothing left to report.
    if ((name !== null && alreadySaved(paths, attemptDir, name)) || (record === null && dirIsEmpty(attemptDir))) {
      removeAttemptHome(attemptDir);
      continue;
    }
    if (attemptMayBeRunning(record)) continue;
    // No login yet and still time to sign in: its PIDs read as gone here also when it runs on another host or in another
    // container that shares this home. There's nothing to save, so a run after the deadline clears it up.
    if (record !== null && !pastDeadline(record) && lstatSafe(path.join(attemptDir, "auth.json")) === null) continue;
    // Its run is gone but its codex is alive past the deadline: an orphan that may still write a login. Kept, not read.
    if (record !== null && pastDeadline(record) && pidAlive(record.codexPid)) {
      results.push({ outcome: "unknown", attemptDir, name });
      continue;
    }
    const start = record?.profileStart && typeof record.profileStart === "object" ? record.profileStart : undefined;
    results.push({ ...reconcileAttempt(paths, attemptDir, name, start, undefined), name });
  }
  return results;
}

const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;
const PROMPT_URL_RE = /^https:\/\/[\x21-\x7e]+$/;
const PROMPT_CODE_RE = /^[A-Za-z0-9-]{4,32}$/;

/** The link and one-time code from codex's device prompt, once both lines are complete; null until then. Only these two
 *  values are taken from codex's output, and only when they look like a link and a code. */
function parseDevicePrompt(text: string): { url: string; code: string } | null {
  const lines = text.replace(ANSI_RE, "").split(/\r?\n/);
  lines.pop(); // the last piece may be an unfinished line
  const linkLabel = lines.findIndex((l) => l.includes("Open this link"));
  if (linkLabel < 0) return null;
  const url = lines.find((l, i) => i > linkLabel && l.trim().startsWith("https://"))?.trim();
  const codeLabel = lines.findIndex((l, i) => i > linkLabel && l.includes("one-time code"));
  const code = codeLabel < 0 ? undefined : lines[codeLabel + 1]?.trim();
  if (url === undefined || code === undefined || !PROMPT_URL_RE.test(url) || !PROMPT_CODE_RE.test(code)) return null;
  return { url, code };
}

/** Feeds codex's output to the prompt parser and reports the prompt once. The output is never kept or passed on. */
function devicePromptReader(onPrompt: (url: string, code: string) => void): (chunk: Buffer) => void {
  let text = "";
  let done = false;
  return (chunk) => {
    if (done) return;
    text += chunk.toString("utf8");
    const prompt = parseDevicePrompt(text);
    if (prompt !== null || text.length > PROMPT_SCAN_LIMIT) {
      done = true;
      text = "";
      if (prompt !== null) onPrompt(prompt.url, prompt.code);
    }
  };
}

/** Runs `codex login --device-auth` in the attempt home until it exits, the timeout passes or the signal aborts; on
 *  timeout or abort codex gets SIGTERM, then SIGKILL after the grace. Resolves once codex has stopped. */
function runDeviceLogin(
  attemptDir: string, options: AuthLoginOptions, emit: (event: AuthLoginEvent) => void, onStart: (pid: number) => void,
): Promise<CodexExit> {
  const env = { ...(options.env ?? process.env), CODEX_HOME: attemptDir };
  const exit: CodexExit = { code: null, timedOut: false, aborted: false, started: false };
  if (options.signal?.aborted) return Promise.resolve({ ...exit, aborted: true });
  return new Promise((resolve) => {
    let child: ChildProcess;
    // On Windows an npm-installed codex is a Node launcher whose own child signs in, and killing the launcher doesn't
    // reach that child: a job object that ends every descendant does, as for this module's other codex runs.
    let job: ReturnType<typeof prepareWindowsJobProcess> | undefined;
    try {
      const launch = resolveCodexCommand(env);
      const args = [...launch.prefix, "login", "--device-auth"];
      const spawnOptions: SpawnOptions = { env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true };
      if (process.platform === "win32") job = prepareWindowsJobProcess(launch.command, args, spawnOptions);
      child = (options.spawn ?? spawn)(job?.file ?? launch.command, job?.args ?? args, job?.options ?? spawnOptions);
    } catch { job?.dispose(); resolve(exit); return; }
    const timers: NodeJS.Timeout[] = [];
    const stop = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      timers.push(setTimeout(() => child.kill("SIGKILL"), options.killGraceMs ?? DEFAULT_KILL_GRACE_MS));
    };
    const onAbort = () => { exit.aborted = true; stop(); };
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      child.stdout?.destroy();
      job?.dispose();
      if (exit.code === 0) emit({ state: "signed_in" });
      resolve(exit);
    };
    child.stdout?.on("data", devicePromptReader((verificationUrl, userCode) => emit({ state: "waiting", verificationUrl, userCode })));
    child.on("error", () => { if (child.pid === undefined) finish(); });
    child.on("exit", (code) => {
      exit.code = code;
      timers.push(setTimeout(finish, OUTPUT_CLOSE_GRACE_MS));
    });
    child.on("close", finish);
    if (child.pid === undefined) return;
    exit.started = true;
    onStart(child.pid);
    timers.push(setInterval(() => emit({ state: "heartbeat" }), options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS));
    timers.push(setTimeout(() => { exit.timedOut = true; stop(); }, options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS));
    options.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Sign in to Codex in a fresh attempt home inside the target home and import only that attempt's login into the named
 *  profile, through authSave's guards. Leftover attempts from earlier runs are reconciled first; one for this name that
 *  saved a profile is returned instead of starting a new sign-in. Only the link and code from codex's prompt reach a
 *  progress event, and no event or result carries a token. */
export async function authLogin(paths: CodexAuthPaths, name: string, options: AuthLoginOptions = {}): Promise<AuthLoginResult> {
  const emit = (event: AuthLoginEvent) => options.onProgress?.(event);
  if (!validateProfileName(name)) return { outcome: "refused", reason: "invalid_profile", name, switchCommand: "rig auth switch <name>" };
  const result = (r: Reconciled, extra: Partial<AuthLoginResult> = {}): AuthLoginResult => {
    const note = r.outcome === "saved" ? storeNote(name, codexCredentialStore(paths.codexHome)) : undefined;
    return { ...r, name, switchCommand: `rig auth switch ${name}`, ...(note ? { storeNote: note } : {}), ...extra };
  };
  emit({ state: "starting" });
  const loginRoot = prepareLoginRoot(paths.codexHome);
  if (loginRoot === null) return result({ outcome: "refused" }, { reason: "unsafe_path" });
  const earlier = reconcileLeftovers(paths, loginRoot);
  const same = earlier.find((r) => r.name === name && r.outcome === "saved");
  const others = earlier.filter((r) => r !== same).map(({ name: n, outcome, attemptDir }) => ({ name: n, outcome, ...(attemptDir ? { attemptDir } : {}) }));
  const earlierAttempts = others.length > 0 ? { earlierAttempts: others } : {};
  for (const other of others) emit({ state: "earlier_attempt", ...other });
  if (same) {
    const { name: _name, ...reconciled } = same;
    return result(reconciled, { fromEarlierAttempt: true, ...earlierAttempts });
  }
  const start = profileState(path.join(paths.profileDir, `${name}.json`));
  if (start === null) return result({ outcome: "refused" }, { reason: "unsafe_path", ...earlierAttempts });
  if (!("absent" in start)) emit({ state: "replaces", profile: name, note: replacesNote(name) });
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
  const startedAt = new Date();
  const record: AttemptRecord = {
    name, startedAt: startedAt.toISOString(), deadline: new Date(startedAt.getTime() + timeoutMs).toISOString(), pid: process.pid, profileStart: start,
  };
  const attemptDir = createAttemptHome(loginRoot, record);
  if (attemptDir === null) return result({ outcome: "refused" }, { reason: "unsafe_path", ...earlierAttempts });
  const exit = await runDeviceLogin(attemptDir, options, emit, (codexPid) => {
    try { writeAttemptRecord(attemptDir, { ...record, codexPid }); } catch { /* the run's own pid still marks it as running */ }
  });
  const reconciled = reconcileAttempt(paths, attemptDir, name, start, exit);
  const unavailable = !exit.started && !exit.aborted && reconciled.outcome === "failed" ? { reason: "codex_unavailable" as const } : {};
  return result(reconciled, { ...unavailable, ...earlierAttempts });
}

// --- Auth-B: seat -> profile METADATA registry (product-native; NO resume_token per orch D2) ---

/** Stated in command output + docs: a seat label is metadata, never proof of a live account. */
export const SEAT_REGISTRY_DISCLAIMER =
  "Seat labels are metadata only; they do NOT prove a running session is actually using that account/profile.";

// 6 columns; NO resume_token (a print surface is the worst place to hold a secret-class token).
const SEAT_COLUMNS = ["seat", "rig", "runtime", "cwd", "auth_profile", "updated_ts"] as const;
const SEAT_HEADER = SEAT_COLUMNS.join("\t");
const SEAT_TAB_COUNT = SEAT_COLUMNS.length - 1;

export interface SeatRow {
  seat: string;
  rig: string;
  runtime: string;
  cwd: string;
  authProfile: string;
  updatedTs: string;
}

export interface SeatSetFields {
  seat: string;
  rig: string;
  runtime: string;
  cwd?: string;
  authProfile?: string;
}

function isSafeRegistryFile(p: string): boolean {
  const st = lstatSafe(p);
  return st !== null && !st.isSymbolicLink() && st.isFile();
}

/** Reject empty + any control character (covers tab/newline/CR, which would corrupt the TSV). */
function validRegistryField(v: string): boolean {
  return v.length > 0 && !hasControlChar(v);
}

function rawRegistryLines(registryPath: string): string[] {
  let text: string;
  try {
    text = fs.readFileSync(registryPath, "utf8");
  } catch {
    return [];
  }
  const out: string[] = [];
  let first = true;
  for (const line of text.split(/\r?\n/)) {
    if (line === "" || line.startsWith("#")) continue;
    if (first) {
      first = false; // skip header
      continue;
    }
    out.push(line);
  }
  return out;
}

function rowMalformed(line: string): boolean {
  const tabs = (line.match(/\t/g) ?? []).length;
  if (tabs !== SEAT_TAB_COUNT) return true;
  return line.split("\t")[0] === "";
}

function parseRow(line: string): SeatRow {
  // Callers pre-filter via rowMalformed (guaranteed 6 fields); ?? "" satisfies strict indexing.
  const f = line.split("\t");
  return {
    seat: f[0] ?? "",
    rig: f[1] ?? "",
    runtime: f[2] ?? "",
    cwd: f[3] ?? "",
    authProfile: f[4] ?? "",
    updatedTs: f[5] ?? "",
  };
}

export type SeatSetResult =
  | { ok: true; seat: string; registryPath: string; mode: string; disclaimer: string }
  | { ok: false; reason: "invalid_seat" | "invalid_rig" | "invalid_runtime" | "invalid_cwd" | "invalid_profile" | "unsafe_path" | "io_error" };

/** Atomic upsert of a seat metadata row (tmp + rename). Drops pre-existing malformed rows rather than
 *  re-emitting fabricated metadata. `now` is injectable for deterministic tests. */
export function authSeatSet(
  paths: CodexAuthPaths,
  fields: SeatSetFields,
  now: () => string = () => new Date().toISOString(),
): SeatSetResult {
  if (!validRegistryField(fields.seat)) return { ok: false, reason: "invalid_seat" };
  if (!validRegistryField(fields.rig)) return { ok: false, reason: "invalid_rig" };
  if (fields.runtime !== "codex") return { ok: false, reason: "invalid_runtime" }; // v0 whitelist
  const cwd = fields.cwd && fields.cwd.length > 0 ? fields.cwd : "unknown";
  if (!validRegistryField(cwd)) return { ok: false, reason: "invalid_cwd" };
  const profile = fields.authProfile && fields.authProfile.length > 0 ? fields.authProfile : "unknown";
  if (profile !== "unknown" && !validateProfileName(profile)) return { ok: false, reason: "invalid_profile" };

  if (lstatSafe(paths.registryPath) !== null && !isSafeRegistryFile(paths.registryPath)) {
    return { ok: false, reason: "unsafe_path" };
  }
  const kept = rawRegistryLines(paths.registryPath)
    .filter((l) => !rowMalformed(l))
    .filter((l) => l.split("\t")[0] !== fields.seat);
  const newRow = [fields.seat, fields.rig, "codex", cwd, profile, now()].join("\t");
  const body = [SEAT_HEADER, ...kept, newRow].join("\n") + "\n";

  const tmp = `${paths.registryPath}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(paths.registryPath), { recursive: true });
    if (process.platform === "win32") createPrivateTextFile(tmp, body);
    else {
      fs.writeFileSync(tmp, body, { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
    }
    fs.renameSync(tmp, paths.registryPath);
    if (process.platform !== "win32") fs.chmodSync(paths.registryPath, 0o600);
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    return { ok: false, reason: "io_error" };
  }
  return { ok: true, seat: fields.seat, registryPath: paths.registryPath, mode: "600", disclaimer: SEAT_REGISTRY_DISCLAIMER };
}

/** List well-formed seat rows (malformed rows skipped). */
export function authSeatsList(paths: CodexAuthPaths): SeatRow[] {
  return rawRegistryLines(paths.registryPath)
    .filter((l) => !rowMalformed(l))
    .map(parseRow);
}

export type SeatShowResult = { ok: true; row: SeatRow } | { ok: false; reason: "invalid_seat" | "missing_seat" | "unsafe_path" };

export function authSeatShow(paths: CodexAuthPaths, seat: string): SeatShowResult {
  if (!validRegistryField(seat)) return { ok: false, reason: "invalid_seat" };
  if (lstatSafe(paths.registryPath) !== null && !isSafeRegistryFile(paths.registryPath)) {
    return { ok: false, reason: "unsafe_path" };
  }
  const row = authSeatsList(paths).find((r) => r.seat === seat);
  return row ? { ok: true, row } : { ok: false, reason: "missing_seat" };
}

export interface SeatsReport {
  registryPresent: boolean;
  registryMode: string | null;
  registryModeSafe: boolean | "unknown";
  total: number;
  known: number;
  unknown: number;
  malformed: number;
}

export function authSeatsReport(paths: CodexAuthPaths): SeatsReport {
  const present = isFile(paths.registryPath);
  const mode = present ? codexAuthFileMode(paths.registryPath) : null;
  let total = 0;
  let known = 0;
  let unknown = 0;
  let malformed = 0;
  for (const line of rawRegistryLines(paths.registryPath)) {
    if (rowMalformed(line)) {
      malformed += 1;
      continue;
    }
    total += 1;
    const profile = line.split("\t")[4];
    if (!profile || profile === "unknown") unknown += 1;
    else known += 1;
  }
  return {
    registryPresent: present,
    registryMode: mode,
    registryModeSafe: mode === null ? "unknown" : mode === "600",
    total,
    known,
    unknown,
    malformed,
  };
}
