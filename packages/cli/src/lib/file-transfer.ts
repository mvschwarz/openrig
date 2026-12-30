// OPR.0.4.4.18 — `rig file copy` core: path grammar, the FR-4 security wall,
// the closed rsync argv builder, and result classification.
//
// SECURITY CELL (plan §3 + §7a/§7a-2, guard-cleared over three rounds):
// five independent layers, every rejection BEFORE any spawn —
//   1. GRAMMAR (fail-closed): a path is remote iff it carries an explicit
//      `<hostId>:` qualifier; no inference from cwd/env/session (FR-2).
//      Local-prefix escapes (`/ ./ ../ ~`); an id-shaped colon prefix MUST
//      resolve or fail loudly (N18-1); leading-dash operands are refused
//      outright with the ./ escape taught (G18-P1 belt).
//   2. NORMALIZATION: local paths are ~-expanded + path.resolve'd and the
//      RESOLVED form is what is checked and transported; remote paths
//      reject ANY raw '..' SEGMENT BEFORE normalization (G18-C1: normalize
//      COLLAPSES '..' in absolute paths, so a post-normalize check is dead
//      code), then '.'/'//' are collapsed for the shipped form.
//   3. THE REMOTE CHARSET WALL (G18-P3 — supersedes a --protect-args pin:
//      this platform's rsync is OPENRSYNC, which rejects -s; never assume
//      GNU parity on macOS): remote paths must be ABSOLUTE (arch Q5) and
//      match ^[A-Za-z0-9._/-]+$ — every allowed character is POSIX-shell-
//      inert, so the ssh-invoked remote shell has NOTHING to interpret:
//      no word-split (space excluded), no glob (*?[] excluded), no
//      expansion (~ $ excluded), no metacharacters. Rejections TEACH
//      (offending char named + workaround; arch note, N18-2-revisitable).
//   4. THE `--` OPERAND PIN (G18-P1 suspenders): the builder ALWAYS places
//      `--` before the two path operands — a flag-shaped path can never
//      parse as an option even if a future caller bypasses the refusal.
//   5. NO SHELL locally: spawn("rsync", argv) with argv arrays; the -e ssh
//      string is built ONLY from registry fields (user shape-checked).
//   Deletion-class flags are UNREACHABLE (property-tested, incl. the
//   `-s`/--protect-args ABSENCE uniformity pin).
// Native Windows uses binary SFTP instead of rsync. Its separate path check
// permits Unicode, spaces and /C:/ drive roots without a remote shell. The
// rsync builder independently enforces the original shell-inert grammar.
//
// DENY WALL (FR-4, arch-endorsed SHORT CLOSED NAMED list — extension = a
// ruling, never a growing blocklist): local side denies resolved paths under
// ~/.openrig (live rig state — crash-safety class), ~/.ssh, ~/.codex,
// ~/.claude (credential/shared-singleton classes); remote side denies any
// path CONTAINING one of those dot-directory segments (conservative-over-
// broad: /srv/backup/.ssh/x is still a credentials dir; false positives are
// loud + revisitable, false negatives are the corruption class).

import os from "node:os";
import { isIPv6 } from "node:net";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { spawn as nodeSpawn } from "node:child_process";
import { loadHostRegistry, resolveHost, type SshHostEntry } from "./../host-registry.js";
import { looksLikePermissionGate } from "./../cross-host-executor.js";
import { getDefaultOpenRigPath, getOpenRigHome } from "./../openrig-compat.js";
import { runNativeLocalCopy } from "./native-local-copy.js";
import { parseCopyRate, type CopyRateLimit } from "./copy-rate.js";
import { lstatSync, readdirSync, statSync } from "node:fs";
import { runNativeSftpCopy } from "./native-sftp-copy.js";

// ── grammar ────────────────────────────────────────────────────────────────

export type ParsedFileArg =
  | { kind: "local"; path: string }
  | { kind: "remote"; hostId: string; path: string };

export type FileArgParse = { ok: true; arg: ParsedFileArg } | { ok: false; error: string };

const HOST_ID_SHAPE = /^[A-Za-z0-9_-]+$/;
const DOTTED_HOST_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SSH_USER_SHAPE = /^[A-Za-z0-9._-]+$/;
export const REMOTE_PATH_CHARSET = /^[A-Za-z0-9._/-]+$/;

/** The FR-4 short closed named deny list (dot-directory segments). */
export const DENIED_SEGMENTS = [".openrig", ".ssh", ".codex", ".claude"] as const;

export function parseFilePathArg(raw: string, isRegisteredHost: (id: string) => boolean = () => false): FileArgParse {
  if (raw === "") return { ok: false, error: "empty path operand" };
  if (raw.startsWith("-")) {
    // G18-P1 belt: a flag-shaped operand is refused outright; the ./ escape
    // is the honest way to address such a file.
    return {
      ok: false,
      error: `path operand '${raw}' begins with '-' and could be mistaken for an option. If this is a real local file, address it with the ./ prefix (./${raw}).`,
    };
  }
  // Windows drive paths take precedence over host qualifiers on Windows.
  // Include drive-relative paths (C:notes), UNC and backslash local escapes.
  if (process.platform === "win32" && (/^[A-Za-z]:/.test(raw) || raw.startsWith("\\") || raw.startsWith(".\\") || raw.startsWith("..\\"))) {
    return { ok: true, arg: { kind: "local", path: raw } };
  }
  // Local-prefix escapes: these are ALWAYS local, colon or not (N18-1).
  if (raw.startsWith("/") || raw.startsWith("./") || raw.startsWith("../") || raw.startsWith("~")) {
    return { ok: true, arg: { kind: "local", path: raw } };
  }
  const colon = raw.indexOf(":");
  if (colon >= 0) {
    const prefix = raw.slice(0, colon);
    const rest = raw.slice(colon + 1);
    // Dotted prefixes have always been valid local filenames. Only a positive
    // registry match selects their remote meaning; undotted grammar stays lexical.
    const registeredDottedHost = prefix.includes(".") && DOTTED_HOST_ID_SHAPE.test(prefix) && isRegisteredHost(prefix);
    if (HOST_ID_SHAPE.test(prefix) || registeredDottedHost) {
      // Id-shaped prefix: this IS a host qualifier — it must resolve or the
      // command fails loudly (fail-closed; never a silent local fallback).
      if (rest === "") return { ok: false, error: `remote path missing after '${prefix}:' — expected ${prefix}:<absolute-path>` };
      return { ok: true, arg: { kind: "remote", hostId: prefix, path: rest } };
    }
    // Non-id-shaped prefix (contains '/', empty, etc.): scp's lived
    // behavior — the whole operand is a local path.
    return { ok: true, arg: { kind: "local", path: raw } };
  }
  return { ok: true, arg: { kind: "local", path: raw } };
}

// ── the deny wall + normalization ──────────────────────────────────────────

function expandLocalTilde(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || (process.platform === "win32" && p.startsWith("~\\"))) return path.join(os.homedir(), p.slice(2));
  return p;
}

export type PathCheck = { ok: true; normalizedPath: string } | { ok: false; error: string };

/** Local side: ~-expand, resolve (traversal collapses here), then deny-check
 *  the RESOLVED form. The resolved form is what rsync receives. */
export function checkLocalPath(raw: string): PathCheck {
  const resolved = path.resolve(expandLocalTilde(raw));
  const home = os.homedir();
  const activeOpenRigHome = path.resolve(getOpenRigHome());
  const activeHostsRegistry = path.resolve(getDefaultOpenRigPath("hosts.yaml"));
  // Windows paths are case-insensitive; spelling changes must not bypass the wall.
  const comparable = (p: string) => {
    if (process.platform !== "win32") return p;
    // Extended-length spelling names the same filesystem location. Keep the
    // original path for I/O, but compare the ordinary drive/UNC spelling.
    const ordinary = /^\\\\\?\\UNC\\/i.test(p) ? "\\\\" + p.slice(8)
      : /^\\\\\?\\[A-Za-z]:\\/.test(p) ? p.slice(4) : p;
    return ordinary.toLowerCase();
  };
  const within = (candidate: string, root: string) => comparable(candidate) === comparable(root)
    || comparable(candidate).startsWith(comparable(root.endsWith(path.sep) ? root : root + path.sep));
  if (comparable(resolved) === comparable(activeHostsRegistry)) {
    return {
      ok: false,
      error: `refused: '${raw}' resolves to the active hosts registry (${activeHostsRegistry}) — the registry itself is not a copy source/target in v0. This is the FR-4 default-deny wall (live OpenRig state; extension requires a ruling).`,
    };
  }
  for (const segment of DENIED_SEGMENTS) {
    const deniedRoot = path.join(home, segment);
    if (within(resolved, deniedRoot)) {
      return {
        ok: false,
        error: `refused: '${raw}' resolves into ${deniedRoot} — ${segment === ".openrig" ? "live OpenRig state (incl. the hosts registry) is not a copy source/target in v0 (crash-safety)" : "credential/agent-home directories are not copy sources/targets"}. This is the FR-4 default-deny wall (a short closed list; extension requires a ruling).`,
      };
    }
  }
  if (
    comparable(activeOpenRigHome) !== comparable(path.join(home, ".openrig")) &&
    within(resolved, activeOpenRigHome)
  ) {
    return {
      ok: false,
      error: `refused: '${raw}' resolves into the active OPENRIG_HOME (${activeOpenRigHome}) — live OpenRig state is not a copy source/target in v0 (crash-safety). This is the FR-4 default-deny wall (a short closed list; extension requires a ruling).`,
    };
  }
  // Both dir/ and dir/. ask rsync to copy the contents of the directory.
  const contentsOnly = raw.endsWith(path.sep) || raw.endsWith("/") || path.basename(raw) === ".";
  const normalizedPath = contentsOnly && !resolved.endsWith(path.sep)
    ? resolved + path.sep : resolved;
  return { ok: true, normalizedPath };
}

/** Remote side: posix-normalize, then the wall — absolute-only (arch Q5),
 *  no surviving traversal, the shell-inert charset (G18-P3), and the
 *  denied-segment list. Errors TEACH (offending char + workaround). */
export function checkRemotePath(raw: string, hostId: string): PathCheck {
  const charsetViolation = [...raw].find((ch) => !REMOTE_PATH_CHARSET.test(ch));
  if (charsetViolation !== undefined) {
    const shown = charsetViolation === " " ? "a space" : `'${charsetViolation}'`;
    return {
      ok: false,
      error: `refused: remote path for '${hostId}' contains ${shown}, which is outside the v0 remote-path character set [A-Za-z0-9._/-]. v0 keeps remote paths shell-inert by construction${charsetViolation === " " ? " — use a space-free staging path and rename on the far side" : ""}. (v0-conservative; widening is a ruling.)`,
    };
  }
  if (!raw.startsWith("/")) {
    return { ok: false, error: `refused: remote paths are ABSOLUTE-only in v0 (got '${raw}' for host '${hostId}') — remote ~/relative resolution would smuggle in remote-side semantics. Use the full path.` };
  }
  // G18-C1 (guard code-review): the RAW path is checked for '..' BEFORE
  // normalization — posix.normalize fully COLLAPSES '..' in absolute paths
  // (/srv/../../etc/passwd → /etc/passwd), so a post-normalize "surviving
  // .." check is dead code and the climb escapes silently. In an
  // absolute-only grammar a '..' segment is never necessary; ANY '..'
  // rejects outright (no benign/escaping distinction — remote symlinks
  // make that unreasonable to judge from here).
  if (raw.split("/").includes("..")) {
    return { ok: false, error: `refused: remote path '${raw}' contains a '..' traversal segment (FR-4). Remote paths are absolute-only — write the final path without '..'.` };
  }
  const normalized = path.posix.normalize(raw.endsWith("/.") ? raw + "/" : raw);
  for (const part of normalized.split("/")) {
    if ((DENIED_SEGMENTS as readonly string[]).includes(part)) {
      return {
        ok: false,
        error: `refused: remote path '${raw}' contains the denied directory segment '${part}' (credential/rig-state class; conservative-over-broad by design — FR-4's short closed list).`,
      };
    }
  }
  return { ok: true, normalizedPath: normalized };
}

/** Binary SFTP paths are never interpolated into a remote shell command. */
export function checkRemoteSftpPath(raw: string, hostId: string): PathCheck {
  if (!raw.startsWith("/") || /[\x00-\x1f\x7f\\]/.test(raw)) {
    return { ok: false, error: `refused: SFTP path for '${hostId}' must be absolute, slash-separated and contain no control characters` };
  }
  // OpenSSH on Windows uses /C:/...; no alternate data streams or drive-relative operands.
  const withoutDrive = raw.replace(/^\/[A-Za-z]:\//, "/");
  if (withoutDrive.includes(":")) return { ok: false, error: "refused: colons are allowed only in an absolute /C:/ SFTP drive prefix" };
  if (raw.split("/").includes("..")) return { ok: false, error: "refused: SFTP path contains a '..' traversal segment" };
  const normalized = path.posix.normalize(raw.endsWith("/.") ? raw.slice(0, -1) : raw);
  // Literal '~' is ordinary in binary SFTP. Windows short-name aliases are
  // refused by the SFTP copy once the server's path style is known.
  for (const part of normalized.split("/")) {
    // Also refuse Windows case/Win32 trailing-dot aliases of protected directories.
    if ((DENIED_SEGMENTS as readonly string[]).includes(part.replace(/[ .]+$/, "").toLowerCase())) {
      return { ok: false, error: `refused: SFTP path contains denied directory segment '${part}'` };
    }
  }
  return { ok: true, normalizedPath: normalized };
}

// ── planning ────────────────────────────────────────────────────────────────

export interface CopySide {
  kind: "local" | "remote";
  /** Normalized path (resolved local / posix-normalized remote). */
  path: string;
  /** Present on remote sides. */
  host?: SshHostEntry;
}

export interface CopyPlan {
  src: CopySide;
  dst: CopySide;
  dryRun: boolean;
  /** The rate this copy runs at, and where it came from: the copy's --rate-limit, the remote host's copy_rate_limit, or
   *  neither (unlimited). Absent on plans built by hand, which read as unset. */
  rate?: CopyRate;
  /** Before a paced transfer only: the local source's size, and how long it takes at the rate. Unknown reads null. An
   *  unpaced copy doesn't walk its source, so it has none. */
  expected?: { bytes: number | null; seconds: number | null };
  /** A rate this copy can't apply (a local copy, or native Windows SFTP): why, in words the person reads before the
   *  transfer. The copy runs unpaced, exactly as one with no rate. */
  rateNotApplied?: string;
}

export type CopyRate = { limit: CopyRateLimit; origin: "flag" | "unset" } | { limit: CopyRateLimit; origin: "host"; hostId: string };

/** The folder name rsync keeps an interrupted file in, beside the file it was writing (--partial-dir). Relative, so rsync
 *  creates it where it's needed, excludes it on the sending side, and removes it once the file is complete. */
export const PARTIAL_DIR = ".rig-partial";

/** A paced copy: one with a rate limit in effect that this copy applies. Only these change rsync's argv; unset and
 *  unlimited copies, and ones whose rate can't be applied, run as before. */
export function pacedKib(plan: CopyPlan): number | null {
  const limit = plan.rate?.limit;
  return limit && limit !== "unlimited" && plan.rateNotApplied === undefined ? limit.kibPerSecond : null;
}

export type PlanResult = { ok: true; plan: CopyPlan } | { ok: false; error: string; code: string };

export interface PlanDeps {
  registryLoader?: typeof loadHostRegistry;
}

function resolveRemoteSide(hostId: string, rawPath: string, deps: PlanDeps): { ok: true; side: CopySide } | { ok: false; error: string; code: string } {
  const loader = deps.registryLoader ?? loadHostRegistry;
  const reg = loader();
  if (!reg.ok) return { ok: false, error: reg.error, code: "registry_error" };
  const resolved = resolveHost(reg.registry, hostId);
  if (!resolved.ok) return { ok: false, error: resolved.error, code: "unknown_host" };
  if (resolved.host.transport !== "ssh") {
    return {
      ok: false,
      error: `host '${hostId}' uses transport '${resolved.host.transport}' — v0 file movement is ssh/rsync only. Register an ssh entry for this host or move the file another way.`,
      code: "unsupported_transport",
    };
  }
  if (resolved.host.user !== undefined && !SSH_USER_SHAPE.test(resolved.host.user)) {
    return { ok: false, error: `registry entry '${hostId}' has a user field outside [A-Za-z0-9._-] — refusing to place it on an ssh command line`, code: "invalid_registry_user" };
  }
  const pathCheck = process.platform === "win32" ? checkRemoteSftpPath(rawPath, hostId) : checkRemotePath(rawPath, hostId);
  if (!pathCheck.ok) return { ok: false, error: pathCheck.error, code: "denied_path" };
  return { ok: true, side: { kind: "remote", path: pathCheck.normalizedPath, host: resolved.host } };
}

/** Validate the whole invocation — EVERY rejection here happens before any
 *  spawn (the fail-closed set; spawn-spy-asserted in tests). */
export function planFileCopy(rawSrc: string, rawDst: string, opts: { dryRun?: boolean; rateLimit?: string } & PlanDeps = {}): PlanResult {
  // Use one registry snapshot for both classification and validation. A remote
  // choice must never turn into a local copy after a later resolution error.
  let registry: ReturnType<typeof loadHostRegistry> | undefined;
  const registryLoader = () => registry ??= (opts.registryLoader ?? loadHostRegistry)();
  const isRegisteredHost = (id: string) => {
    const loaded = registryLoader();
    return loaded.ok && resolveHost(loaded.registry, id).ok;
  };
  const srcParse = parseFilePathArg(rawSrc, isRegisteredHost);
  if (!srcParse.ok) return { ok: false, error: srcParse.error, code: "bad_operand" };
  const dstParse = parseFilePathArg(rawDst, isRegisteredHost);
  if (!dstParse.ok) return { ok: false, error: dstParse.error, code: "bad_operand" };

  if (srcParse.arg.kind === "remote" && dstParse.arg.kind === "remote") {
    return { ok: false, error: "remote-to-remote is not in v0; pull then push (two explicit transfers — never a silent relay through this host)", code: "remote_to_remote" };
  }

  const sides: CopySide[] = [];
  for (const parsed of [srcParse.arg, dstParse.arg]) {
    if (parsed.kind === "remote") {
      const side = resolveRemoteSide(parsed.hostId, parsed.path, { registryLoader });
      if (!side.ok) return { ok: false, error: side.error, code: side.code };
      sides.push(side.side);
    } else {
      const check = checkLocalPath(parsed.path);
      if (!check.ok) return { ok: false, error: check.error, code: "denied_path" };
      sides.push({ kind: "local", path: check.normalizedPath });
    }
  }
  const [src, dst] = [sides[0]!, sides[1]!];
  const rate = effectiveRate(src, dst, opts.rateLimit);
  if (!rate.ok) return rate;
  const limited = rate.rate.limit !== "unlimited";
  // A rate this copy can't apply isn't refused: the copy runs unpaced, as it would with no rate, and says so before it
  // starts. Local copies and native Windows SFTP don't take one.
  const notApplied = !limited ? undefined
    : src.kind === "local" && dst.kind === "local"
      ? "a rate limit applies to copies over ssh; this local copy runs unpaced."
      : process.platform === "win32"
        ? `native Windows copies over SFTP can't be paced yet, so this copy runs unpaced. To copy without a limit on purpose, give --rate-limit unlimited${rate.rate.origin === "host" ? ` (or clear copy_rate_limit on host '${rate.rate.hostId}')` : ""}; to keep the limit, copy from a POSIX shell with rsync instead.`
        : undefined;
  const planned: CopyPlan = { src, dst, dryRun: opts.dryRun === true, rate: rate.rate, ...(notApplied ? { rateNotApplied: notApplied } : {}) };
  // Only a paced copy walks its source, for the expected duration it prints: an unpaced one starts as it always did.
  const kib = pacedKib(planned);
  if (kib !== null) {
    const bytes = src.kind === "local" ? localSize(src.path) : null;
    planned.expected = { bytes, seconds: bytes !== null ? Math.ceil(bytes / (kib * 1024)) : null };
  }
  return { ok: true, plan: planned };
}

/** The copy's own --rate-limit wins (unlimited included); else the remote side's host entry; else unlimited. */
function effectiveRate(src: CopySide, dst: CopySide, flag: string | undefined): { ok: true; rate: CopyRate } | { ok: false; error: string; code: string } {
  if (flag !== undefined) {
    const parsed = parseCopyRate(flag, { allowUnlimited: true });
    if (!parsed.ok) return { ok: false, code: "bad_rate", error: `--rate-limit: ${parsed.error}` };
    return { ok: true, rate: { limit: parsed.limit, origin: "flag" } };
  }
  const remote = src.kind === "remote" ? src : dst.kind === "remote" ? dst : null;
  const configured = remote?.host?.copy_rate_limit;
  if (remote && configured !== undefined) {
    const parsed = parseCopyRate(configured);
    if (!parsed.ok) return { ok: false, code: "bad_rate", error: `host '${remote.host!.id}' copy_rate_limit: ${parsed.error}` };
    return { ok: true, rate: { limit: parsed.limit, origin: "host", hostId: remote.host!.id } };
  }
  return { ok: true, rate: { limit: "unlimited", origin: "unset" } };
}

/** The bytes of a local file, or of the regular files under a folder (links not followed). Unknown (null) when it can't
 *  be read, or past a bound on the entries it walks. */
function localSize(root: string, limit = 100_000): number | null {
  let total = 0, seen = 0;
  const walk = (p: string): boolean => {
    if (++seen > limit) return false;
    let st;
    try { st = lstatSync(p); } catch { return false; }
    if (st.isFile()) { total += st.size; return true; }
    if (!st.isDirectory()) return true;
    let names: string[];
    try { names = readdirSync(p); } catch { return false; }
    return names.every(name => walk(path.join(p, name)));
  };
  return walk(root) ? total : null;
}

/** A local source's folders named like a paced copy's partial folder, relative to the source: a relative `--partial-dir`
 *  makes rsync leave them out of the copy. Null when the walk can't finish (unreadable, or past its bound). */
export function partialNamedSourceFolders(root: string, limit = 100_000): string[] | null {
  const found: string[] = [];
  let seen = 0;
  const walk = (p: string): boolean => {
    if (++seen > limit) return false;
    let st;
    try { st = lstatSync(p); } catch { return false; }
    if (!st.isDirectory()) return true;
    if (p !== root && path.basename(p) === PARTIAL_DIR) { found.push(path.relative(root, p)); return true; }
    let names: string[];
    try { names = readdirSync(p); } catch { return false; }
    return names.every(name => walk(path.join(p, name)));
  };
  return walk(root) ? found : null;
}

// ── the CLOSED argv builder ─────────────────────────────────────────────────

function sideOperand(side: CopySide): string {
  if (side.kind === "local") return side.path;
  const target = side.host!.target;
  const hostStart = target.lastIndexOf("@") + 1;
  const host = target.slice(hostStart);
  // rsync needs brackets to distinguish IPv6 colons from its host:path and host::module syntax.
  const operandHost = isIPv6(host) ? `${target.slice(0, hostStart)}[${host}]` : target;
  return `${operandHost}:${side.path}`;
}

/** The ONLY place rsync arguments are assembled. Properties (test-asserted):
 *  no deletion-class flag ever present; NO -s/--protect-args (uniform argv
 *  across GNU rsync and openrsync — the G18-P3 absence pin); `--` ALWAYS
 *  precedes the two path operands; option positions are fixed. */
export function buildRsyncArgv(plan: CopyPlan): string[] {
  // SFTP's wider binary path grammar must never leak into rsync's remote shell.
  for (const side of [plan.src, plan.dst]) {
    if (side.kind === "remote") {
      const checked = checkRemotePath(side.path, side.host?.id ?? "remote");
      if (!checked.ok) throw new Error(checked.error);
    }
  }
  const argv = ["--archive", "--itemize-changes", "--stats"];
  if (plan.dryRun) argv.push("--dry-run");
  const remote = plan.src.kind === "remote" ? plan.src : plan.dst.kind === "remote" ? plan.dst : null;
  // A paced copy (local-to-local and Windows plans never apply a rate; see planFileCopy): rsync's own rate limit, in
  // KiB/s with no suffix, which GNU rsync and macOS openrsync both read as 1024-byte units; an interrupted file kept aside
  // for a retry, never written over the destination (no --partial, --append or --inplace); and its progress.
  const kib = remote ? pacedKib(plan) : null;
  if (kib !== null) {
    argv.push(`--bwlimit=${kib}`, `--partial-dir=${PARTIAL_DIR}`);
    if (!plan.dryRun) argv.push("--progress");
  }
  if (remote) {
    const sshParts = ["ssh", "-o", "ConnectTimeout=10"];
    if (remote.host!.user) sshParts.push("-l", remote.host!.user);
    // A slow copy is a long one: ssh's keepalive fails a dead link (no answer for about a minute) without a wall-clock
    // limit, and a healthy link answers it however slowly the data goes.
    const keepalive = kib !== null ? ["-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4"] : [];
    argv.push("-e", [...sshParts, ...keepalive].join(" "));
  }
  argv.push("--", sideOperand(plan.src), sideOperand(plan.dst));
  return argv;
}

// ── execution + classification ──────────────────────────────────────────────

export type FileCopyFailedStep = "none" | "rsync-missing" | "ssh-missing" | "permission-gate" | "ssh-unreachable" | "remote-command-failed" | "local-copy-failed" | "cancelled";

export interface FileCopyResult {
  transport?: "rsync" | "native-local" | "sftp";
  ok: boolean;
  failedStep: FileCopyFailedStep;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** Parsed from rsync --stats when available. */
  bytesTransferred?: number;
  filesTransferred?: number;
  hint?: string;
  warnings?: string[];
  /** A paced copy that didn't finish: the folder where rsync keeps data from an interrupted file, if any arrived
   *  (`<host>:<folder>/.rig-partial`, or a local folder), for the same copy run again to finish from. Set only when that
   *  folder is certain: a single local file, into a known destination. A folder copy keeps one beside each file. */
  partialFolder?: string;
}

type SpawnFn = typeof nodeSpawn;

/** Where a paced copy's interrupted file waits: the .rig-partial folder in the folder rsync receives into. That's the
 *  destination when it's a folder (a trailing slash says so; a local one is checked), else the destination's folder. A
 *  remote destination without a trailing slash may be either, so both are given, the destination's folder first. A copy
 *  into a folder's subfolders keeps one in each. Null when the copy isn't paced. */
export function partialFolders(plan: CopyPlan): string[] | null {
  if (pacedKib(plan) === null || plan.dryRun) return null;
  const dst = plan.dst;
  const trimmed = dst.path.replace(/\/+$/, "") || "/";
  const inside = path.posix.join(trimmed, PARTIAL_DIR), beside = path.posix.join(path.posix.dirname(trimmed), PARTIAL_DIR);
  // A local folder source makes rsync receive into the destination as a folder, there already or not (it creates it).
  let srcFolder = false;
  if (plan.src.kind === "local") { try { srcFolder = lstatSync(plan.src.path).isDirectory(); } catch { /* unknown: by the destination */ } }
  let folders: string[];
  if (dst.path.endsWith("/") || srcFolder) folders = [inside];
  else if (dst.kind === "local") {
    let isFolder = false;
    // Followed: a link to a folder is received into, as rsync does, so its partial folder is inside the linked folder.
    try { isFolder = statSync(dst.path).isDirectory(); } catch { /* not there yet: rsync creates the file beside */ }
    folders = [isFolder ? inside : beside];
  } else folders = [beside, inside];
  return dst.kind === "remote" ? folders.map((folder) => `${dst.host!.id}:${folder}`) : folders;
}

const CANCEL_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

const CONNECTION_FAILURE_PATTERNS = [
  /connection refused/i,
  /connection timed out/i,
  /connection unexpectedly closed/i,
  /could not resolve hostname/i,
  /no route to host/i,
  /operation timed out/i,
  // ssh's keepalive giving up on a link that stopped answering (a paced copy's ServerAliveInterval).
  /server \S+ not responding/i,
];

function parseStats(stdout: string): { bytesTransferred?: number; filesTransferred?: number } {
  const bytes = stdout.match(/(?:^|\n)Total transferred file size:\s*([\d,.]+)\s*(?:bytes|B)\b/i);
  const files = stdout.match(/(?:^|\n)Number of (?:regular )?files transferred:\s*([\d,.]+)/i);
  const num = (m: RegExpMatchArray | null) => (m ? Number(m[1]!.replace(/[,.](?=\d{3})/g, "").replace(/,/g, "")) : undefined);
  return { bytesTransferred: num(bytes), filesTransferred: num(files) };
}

/** rsync's classes are the executor taxonomy MINUS remote-daemon-unreachable
 *  (rsync needs no daemon — arch ruling 2). */
export function classifyRsyncResult(exitCode: number | null, stdout: string, stderr: string): FileCopyResult {
  if (exitCode === 0) {
    return { ok: true, failedStep: "none", exitCode, stdout, stderr, ...parseStats(stdout) };
  }
  if (looksLikePermissionGate(stderr)) {
    return {
      ok: false,
      failedStep: "permission-gate",
      exitCode,
      stdout,
      stderr,
      hint: "Check the registered host/user and the SSH error. For authentication errors, inspect availability of the intended key, agent or Keychain in this process. For host-key or signature-algorithm errors, confirm the expected fingerprint or supported key type with the host owner; keep host verification enabled.",
    };
  }
  if (exitCode === 255 || CONNECTION_FAILURE_PATTERNS.some((re) => re.test(stderr))) {
    return { ok: false, failedStep: "ssh-unreachable", exitCode, stdout, stderr };
  }
  return { ok: false, failedStep: "remote-command-failed", exitCode, stdout, stderr };
}

export async function runFileCopy(plan: CopyPlan, deps: { spawn?: SpawnFn; signals?: NodeJS.EventEmitter; onProgress?: (line: string) => void } = {}): Promise<FileCopyResult> {
  if (process.platform === "win32" && !deps.spawn && (plan.src.kind === "remote" || plan.dst.kind === "remote")) {
    return runNativeSftpCopy(plan);
  }
  if (process.platform === "win32" && !deps.spawn && plan.src.kind === "local" && plan.dst.kind === "local") {
    return runNativeLocalCopy(plan);
  }
  const argv = buildRsyncArgv(plan);
  const spawn = deps.spawn ?? nodeSpawn;
  const child = spawn("rsync", argv, { stdio: ["ignore", "pipe", "pipe"] });

  let stdout = "";
  let stderr = "";
  const stdoutDecoder = new StringDecoder("utf8");
  const stderrDecoder = new StringDecoder("utf8");
  let spawnFailed: NodeJS.ErrnoException | null = null;
  // Stopping this command (SIGINT, SIGTERM or SIGHUP) stops its copy: the signal goes on to rsync as SIGTERM, which ends
  // its ssh, so no transfer runs on without it. Without this, a caller that ends only this process leaves rsync sending.
  // A second such signal, while rsync hasn't ended, sends SIGKILL, so a hung rsync can still be stopped from the keyboard.
  let cancelled: string | null = null;
  let killedHard = false;
  const signals = deps.signals ?? process;
  const onSignal = (signal: string) => () => {
    if (cancelled === null) { cancelled = signal; child.kill?.("SIGTERM"); } else { killedHard = true; child.kill?.("SIGKILL"); }
  };
  const handlers = CANCEL_SIGNALS.map(signal => [signal, onSignal(signal)] as const);
  for (const [signal, handler] of handlers) signals.on(signal, handler);
  // rsync --progress rewrites one line with carriage returns; each complete reading goes to the caller.
  let progressTail = "";
  child.stdout?.on("data", (chunk: Buffer | string) => {
    const text = typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk);
    stdout += text;
    if (deps.onProgress) {
      const parts = (progressTail + text).split(/[\r\n]/);
      progressTail = parts.pop() ?? "";
      for (const part of parts) if (/^\s*[\d,]+\s+\d+%/.test(part)) deps.onProgress(part.trim());
    }
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderr += typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
  });

  const exitCode: number | null = await new Promise((resolve) => {
    child.on("error", (err: NodeJS.ErrnoException) => {
      spawnFailed = err;
      resolve(null);
    });
    child.on("close", (code: number | null) => resolve(code));
  });
  for (const [signal, handler] of handlers) signals.removeListener(signal, handler);

  stdout += stdoutDecoder.end();
  stderr += stderrDecoder.end();
  const folders = partialFolders(plan);
  // A folder copy keeps each interrupted file's partial beside that file, in its own folder's .rig-partial: only a single
  // local file's is one known folder. A remote source may be a folder too.
  let singleFile = false;
  let srcFolder: boolean | null = plan.src.kind === "local" ? false : null;
  if (plan.src.kind === "local") {
    try { const st = lstatSync(plan.src.path); singleFile = st.isFile(); srcFolder = st.isDirectory(); } catch { srcFolder = null; }
  }
  // A folder copied without a trailing slash arrives under its own name, so a file at its top keeps its partial there; with
  // the slash, its contents arrive directly. A remote source without one may be either, so no concrete folder is named.
  const nested = srcFolder === true && !plan.src.path.endsWith("/") ? path.posix.basename(plan.src.path.replace(/\/+$/, "")) : null;
  const layoutKnown = plan.src.kind === "local" || plan.src.path.endsWith("/");
  // Whether any data arrived isn't known here, and a killed rsync (a second stop) may not have kept what it had.
  const killed = cancelled !== null && killedHard;
  // A paced copy's relative partial folder makes rsync leave out any source folder of that name: said, with each one, never
  // silently. (A local source only; a remote one can't be read here.)
  const named = folders !== null && plan.src.kind === "local" && srcFolder ? partialNamedSourceFolders(plan.src.path) : null;
  const leftOut = (result: FileCopyResult): FileCopyResult => !named?.length ? result : { ...result, warnings: [...(result.warnings ?? []),
    `A paced copy leaves out source folders named ${PARTIAL_DIR} (rsync keeps interrupted files in folders of that name), so these weren't copied: ${named.join(", ")}. Copy them without a rate, or rename them, if they're your data.`] };
  const keep = (result: FileCopyResult): FileCopyResult => {
    if (result.ok || folders === null || folders.length === 0) return result;
    const atTop = nested ? folders.map((folder) => folder.replace(/\/\.rig-partial$/, `/${nested}/${PARTIAL_DIR}`)) : folders;
    const top = atTop.length === 1 ? atTop[0]! : `${atTop[0]} (or ${atTop[1]}, if the destination is a folder)`;
    const where = singleFile ? top : layoutKnown
      ? `a .rig-partial folder in that file's own destination folder (for a file at the top, ${top})`
      : "a .rig-partial folder in that file's own destination folder";
    const said = killed
      ? `rsync was killed, so data from an interrupted file may not have been kept; any that was is in ${where}, never over the destination.`
      : `If any of an interrupted file arrived, it's kept in ${where} (once the receiving rsync has ended), never over the destination; run the same copy again to finish from it.`;
    return { ...result, ...(folders.length === 1 && singleFile && !killed ? { partialFolder: folders[0] } : {}), hint: [result.hint, said].filter(Boolean).join(" ") };
  };
  if (cancelled !== null) {
    return keep({ ok: false, failedStep: "cancelled", exitCode, stdout, stderr: stderr || `stopped by ${cancelled}; the rsync copy was stopped with it` });
  }
  if (spawnFailed !== null && (spawnFailed as NodeJS.ErrnoException).code === "ENOENT") {
    return {
      ok: false,
      failedStep: "rsync-missing",
      exitCode: null,
      stdout,
      stderr,
      hint: "rsync is not installed locally. macOS: `brew install rsync` (or use the system openrsync ≥ the one shipped with your OS); Linux: install the rsync package.",
    };
  }
  return leftOut(keep(classifyRsyncResult(exitCode, stdout, stderr)));
}
