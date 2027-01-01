// Resolve the CURRENT OCCUPANT's provider record through the registered pane and its verified
// process identity. Transcript metadata is consulted only after that physical/occupant join holds.
// A registry token is continuity metadata, not live identity, and transcript recency is never an
// identity tie-breaker: a deliberately retained predecessor may keep writing forever.

import { basename, dirname, join, relative, isAbsolute, sep } from "node:path";
import { statSync } from "node:fs";
import { parseSqliteUtcMs } from "../sqlite-time.js";
import { piPinReadings, piSeatPinReadings, readPiEffectiveModel } from "./effective-model-readers.js";
import { piRunnerInterpreter, piSeatPaths } from "../../adapters/pi-runner-protocol.js";
import { canonicalModelPin, modelsMatch } from "./model-divergence-monitor.js";
import { isShellForeground } from "../shell-classifier.js";
import { commandNamesClaude } from "../native-process-lineage.js";
import { parseWindowsCommandLine } from "../../adapters/windows-argv.js";
import { windowsManagedRunnerParent } from "../windows-cmd-bridge.js";
import { recognizedWindowsClaudeScript } from "../windows-provider-command.js";

export interface ProcessRow {
  platform?: "win32";
  identityReadable?: false;
  executableName?: string;
  executablePath?: string;
  pid: number;
  ppid: number;
  command: string;
  /** The process's exact argv, where the census read it (Linux /proc, for a foreground process). */
  argv?: string[] | null;
  /** OPR.0.5.3.10 — the process start time (`ps lstart`), the identity half
   *  of pid+start-time: pid reuse changes it, so consumers can invalidate
   *  cached per-pid answers without another spawn. Optional: injected legacy
   *  rows without it fall back to the resolver's TTL bound. */
  startedAt?: string;
}

export interface CurrentGenerationDeps {
  getPanePid: (sessionTarget: string) => Promise<number | null>;
  /** `fresh`: a census begun now, not a reused or in-flight one (ProcessCensus.list); a lister may ignore it. */
  listProcesses: (opts?: { fresh?: boolean }) => Promise<ProcessRow[]>;
  /** Codex: thread id for a live codex pid (the logs join; async post-F1).
   *  `identity` = the census row's startedAt (pid+start-time reuse guard). */
  readThreadIdByPid: (pid: number, identity?: string) => Promise<string | undefined> | string | undefined;
}

export type CurrentRecordResolution =
  | { ok: true; id: string }
  | { ok: false; reason: string };

export interface ClaudeOccupantRecordInput {
  sessionName: string;
  generation: string | null;
  occupantBootAt: string | null;
  binding: { tmuxSession: string | null; tmuxPane: string | null } | null;
  identity: {
    verdict: string;
    sessionName: string | null;
    observedAt: string;
    evidence: { registeredPane: string | null; observedPid: number | null; observedPanePid?: number | null };
  } | null;
  sidecar: {
    session_id?: string;
    session_name?: string;
    transcript_path?: string;
    sampled_at?: string;
    occupant_generation?: string;
  } | null;
}

export type ClaudeRecordSelection =
  | { ok: true; id: string; path: string; source: "generation-sidecar" | "verified-pane-argument" }
  | { ok: false; reason: string };

function tokenBasename(token: string): string {
  return basename(token.replace(/^['"]|['"]$/g, "").replace(/^-/, "")).toLowerCase().replace(/\.exe$/, "");
}

const JS_RUNTIME_VALUE_FLAGS = new Set([
  "-r", "--require", "--import", "--loader", "--experimental-loader",
  "-C", "--conditions", "--preload", "--env-file", "--env-file-if-exists",
  "-c", "--config", "--cwd", "--tsconfig-override", "--import-map",
  "--redirect-warnings", "--title", "--input-type", "--diagnostic-dir",
  "--icu-data-dir", "--openssl-config", "--max-http-header-size",
]);
const JS_RUNTIME_INLINE_FLAGS = new Set(["-e", "--eval", "-p", "--print"]);

function jsRuntimeScriptToken(argv0: string, args: string[]): string | undefined {
  let index = (argv0 === "deno" || argv0 === "bun") && args[0] === "run" ? 1 : 0;
  while (index < args.length) {
    const token = args[index]!;
    if (token === "--") return args[index + 1];
    if (JS_RUNTIME_INLINE_FLAGS.has(token) || /^--(?:eval|print)=/.test(token)) return undefined;
    if (JS_RUNTIME_VALUE_FLAGS.has(token)) { index += 2; continue; }
    if (token.startsWith("-")) { index += 1; continue; }
    return token;
  }
  return undefined;
}

function isRuntimeCommand(command: string, runtime: "claude-code" | "codex"): boolean {
  let parts = command.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return false;
  if (tokenBasename(parts[0]!) === "env") {
    let i = 1;
    while (i < parts.length) {
      const token = parts[i]!;
      if (token === "--") { i += 1; break; }
      if (token === "-u" || token === "--unset" || token === "-C" || token === "--chdir") { i += 2; continue; }
      if (token.startsWith("-") || token.includes("=")) { i += 1; continue; }
      break;
    }
    if (i >= parts.length) return false;
    parts = parts.slice(i);
  }
  const argv0 = tokenBasename(parts[0]!);
  if (isShellForeground(argv0)) return false;
  const matchesToken = runtime === "claude-code"
    ? (token: string) => commandNamesClaude(token.replace(/^['"]|['"]$/g, ""))
    : (token: string) => tokenBasename(token) === "codex";
  if (matchesToken(parts[0]!)) return true;
  if (argv0 === "node" || argv0 === "bun" || argv0 === "deno") {
    const scriptToken = jsRuntimeScriptToken(argv0, parts.slice(1));
    return scriptToken !== undefined && matchesToken(scriptToken);
  }
  return false;
}

const isCodexRuntimeCommand = (command: string): boolean => isRuntimeCommand(command, "codex");

function hasClaudeSessionArg(command: string): boolean {
  return /--(?:session-id|resume)[= ][0-9a-f-]{36}/.test(command);
}

function matchesRuntimeRoot(row: ProcessRow | undefined, matches: (command: string) => boolean): boolean {
  if (!row) return false;
  const argv0 = basename((row.command.trim().split(/\s+/)[0] ?? "").replace(/^-/, "").replace(/^['"]|['"]$/g, ""));
  return !isShellForeground(argv0) && matches(row.command);
}

/** `parentPid` itself and its descendants whose command matches `matches`, breadth-first: a runtime exec'd at launch
 *  IS the pane's process. A shell at the root isn't one, even when its arguments name the runtime: `bash -c` keeps its
 *  whole script in argv while a later command runs. (Deliberately local: the two existing walkers are module-private in
 *  the codex adapter and the refresher; a shared extraction is a cleanup for calmer water.) */
function findDescendants(processes: ProcessRow[], parentPid: number, matches: (command: string, row: ProcessRow) => boolean): number[] {
  const byParent = new Map<number, ProcessRow[]>();
  for (const p of processes) {
    const list = byParent.get(p.ppid) ?? [];
    list.push(p);
    byParent.set(p.ppid, list);
  }
  const root = processes.find((p) => p.pid === parentPid);
  const out: number[] = root && matchesRuntimeRoot(root, command => matches(command, root)) ? [root.pid] : [];
  // A reused Windows PID may close a cycle or name a parent younger than its child.
  const seen = new Set([parentPid]);
  const queue = [root ?? { pid: parentPid, startedAt: undefined }];
  for (const parent of queue) {
    for (const child of byParent.get(parent.pid) ?? []) {
      if (seen.has(child.pid) || ((child.platform ?? process.platform) === "win32"
        && Date.parse(parent.startedAt ?? "") > Date.parse(child.startedAt ?? ""))) continue;
      seen.add(child.pid);
      if (matches(child.command, child)) out.push(child.pid);
      queue.push(child);
    }
  }
  return out;
}

function sameWindowsPath(a: string, b: string): boolean {
  return a.replaceAll("/", "\\").toLowerCase() === b.replaceAll("/", "\\").toLowerCase();
}

function sameWindowsObject(a: string, b: string, kind: "file" | "directory"): boolean {
  if (sameWindowsPath(a, b)) return true;
  if (process.platform !== "win32") return false;
  try {
    const first = statSync(a, { bigint: true }), second = statSync(b, { bigint: true });
    const correctType = kind === "file" ? first.isFile() && second.isFile() : first.isDirectory() && second.isDirectory();
    return correctType && first.ino !== 0n && first.dev === second.dev && first.ino === second.ino;
  } catch { return false; }
}

function nativeExecutableIs(row: ProcessRow, name: string): boolean {
  const executable = parseWindowsCommandLine(row.command)[0];
  if (!executable || !row.executablePath || !sameWindowsPath(executable, row.executablePath)) return false;
  return basename(executable.replaceAll("\\", "/")).toLowerCase() === `${name}.exe`;
}

/** A Windows Claude process: its native `claude.exe`, or Node running the npm package's entry script. The script is
 *  recognised as native-process-lineage recognises it (the package's own manifest and entry), never as any Node script. */
function windowsClaudeProcess(row: ProcessRow): boolean {
  if (nativeExecutableIs(row, "claude")) return true;
  return nativeExecutableIs(row, "node") && recognizedWindowsClaudeScript(parseWindowsCommandLine(row.command)[1] ?? "") !== null;
}

function commandBasenameIs(name: string): (command: string, row: ProcessRow) => boolean {
  return (command, row) => row.platform === "win32" ? nativeExecutableIs(row, name) : command.trim().split(/\s+/).filter(Boolean).some((token) => {
    const unquoted = token.replace(/^['"]|['"]$/g, "");
    return unquoted.split("/").pop() === name;
  });
}

function claudeSessionId(row: ProcessRow): string | undefined {
  if (row.platform !== "win32") {
    return (row.command.match(/--session-id[= ]([0-9a-f-]{36})/) ?? row.command.match(/--resume[= ]([0-9a-f-]{36})/))?.[1];
  }
  const words = parseWindowsCommandLine(row.command);
  const ids: string[] = [];
  for (let i = 1; i < words.length && words[i] !== "--"; i++) {
    const word = words[i]!;
    const selection = word === "--session-id" || word === "--resume" || /^(?:--session-id|--resume)=/.test(word);
    const value = word === "--session-id" || word === "--resume" ? words[++i]
      : /^(?:--session-id|--resume)=/.test(word) ? word.slice(word.indexOf("=") + 1) : undefined;
    if (selection && value === undefined) return undefined;
    if (value !== undefined) {
      if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value)) return undefined;
      ids.push(value);
    }
  }
  return ids.length === 1 ? ids[0] : undefined;
}

/** The pane process's Claude session-id LAUNCH ARGUMENT. It is authoritative only after the caller
 *  verifies the canonical binding and current pane identity. A current-generation sidecar may
 *  supersede it after a provider-internal session rollover. */
export async function paneClaudeSessionIdArgument(
  sessionTarget: string,
  deps: Pick<CurrentGenerationDeps, "getPanePid" | "listProcesses">,
): Promise<CurrentRecordResolution> {
  const panePid = await deps.getPanePid(sessionTarget);
  if (!panePid) return { ok: false, reason: `no live pane pid for ${sessionTarget}` };
  const processes = await deps.listProcesses();
  const claudePids = findDescendants(processes, panePid, (command, row) => row.platform === "win32" ? windowsClaudeProcess(row) : commandNamesClaude(command));
  if (claudePids.length === 0) return { ok: false, reason: `no claude process under the live pane of ${sessionTarget}` };
  const ids = new Set<string>();
  for (const pid of claudePids) {
    const id = claudeSessionId(processes.find((p) => p.pid === pid)!);
    if (id) ids.add(id);
  }
  if (ids.size === 1) return { ok: true, id: [...ids][0]! };
  if (ids.size > 1) return { ok: false, reason: `multiple claude session ids under the live pane of ${sessionTarget}: ${[...ids].join(", ")}` };
  return { ok: false, reason: `live claude process under ${sessionTarget} carries no --session-id/--resume argument` };
}

/**
 * Resolve a Claude record only after the canonical seat's current occupant is joined to its
 * registered pane and the pane's root and matched process still match the durable identity verdict. The pane's launch
 * argument is the legacy identity anchor. A generation-stamped sidecar may supersede it after a
 * provider-internal session rollover; an unstamped sidecar may locate files but cannot override it.
 */
export async function resolveIdentityVerifiedClaudeRecord(
  input: ClaudeOccupantRecordInput,
  deps: Pick<CurrentGenerationDeps, "getPanePid" | "listProcesses">,
  isReadableRecord: (path: string) => boolean,
): Promise<ClaudeRecordSelection> {
  if (!input.generation) {
    return { ok: false, reason: `current occupant generation is unknown for ${input.sessionName}` };
  }
  // occupant_tenures.boot_at is a zone-less SQLite UTC stamp; a bare Date.parse would read it as local time.
  const bootAtMs = input.occupantBootAt ? parseSqliteUtcMs(input.occupantBootAt) : NaN;
  if (!Number.isFinite(bootAtMs)) {
    return { ok: false, reason: `current occupant boot time is unknown for ${input.sessionName}` };
  }
  const binding = input.binding;
  if (!binding?.tmuxPane || binding.tmuxSession !== input.sessionName) {
    return { ok: false, reason: `no canonical tmux pane binding for ${input.sessionName}` };
  }
  const identity = input.identity;
  if (!identity || identity.verdict !== "verified") {
    return { ok: false, reason: `no verified pane identity for ${input.sessionName}${identity ? ` (verdict ${identity.verdict})` : ""}` };
  }
  if (identity.sessionName !== input.sessionName) {
    return { ok: false, reason: `verified identity names ${identity.sessionName ?? "no session"}, not ${input.sessionName}` };
  }
  if (identity.evidence.registeredPane !== binding.tmuxPane) {
    return { ok: false, reason: `verified identity's registered pane does not match binding ${binding.tmuxPane}` };
  }
  const observedAt = Date.parse(identity.observedAt);
  if (!Number.isFinite(observedAt) || observedAt < bootAtMs) {
    return { ok: false, reason: `verified pane identity predates occupant generation ${input.generation}` };
  }
  if (identity.evidence.observedPid === null) {
    return { ok: false, reason: `verified pane identity carries no observed pid for ${input.sessionName}` };
  }
  const panePid = await deps.getPanePid(binding.tmuxPane);
  if (!panePid) return { ok: false, reason: `registered pane ${binding.tmuxPane} has no live pid` };
  // Legacy verdicts only recorded one PID; retain their old pane-root check until refreshed.
  const verifiedPanePid = identity.evidence.observedPanePid ?? identity.evidence.observedPid;
  if (panePid !== verifiedPanePid) {
    return {
      ok: false,
      reason: `registered pane pid changed since identity verification (${verifiedPanePid} -> ${panePid})`,
    };
  }

  const processes = await deps.listProcesses();
  const claudePids = findDescendants(processes, panePid, (command, row) => row.platform === "win32" ? windowsClaudeProcess(row) : commandNamesClaude(command));
  if (claudePids.length === 0) {
    return { ok: false, reason: `no claude process under verified pane ${binding.tmuxPane}` };
  }
  if (identity.evidence.observedPid !== panePid && !claudePids.includes(identity.evidence.observedPid)) {
    return { ok: false, reason: `verified claude process ${identity.evidence.observedPid} is no longer under pane ${binding.tmuxPane}` };
  }
  const paneIds = new Set<string>();
  for (const pid of claudePids) {
    const id = claudeSessionId(processes.find((process) => process.pid === pid)!);
    if (id) paneIds.add(id);
  }
  if (paneIds.size === 0) {
    return { ok: false, reason: `claude process under verified pane ${binding.tmuxPane} carries no session id` };
  }
  if (paneIds.size > 1) {
    return { ok: false, reason: `multiple claude session ids under verified pane ${binding.tmuxPane}: ${[...paneIds].join(", ")}` };
  }
  const paneId = [...paneIds][0]!;
  const sidecar = input.sidecar;
  const sidecarPath = cleanString(sidecar?.transcript_path);
  const sidecarId = cleanString(sidecar?.session_id);
  const sidecarGeneration = cleanString(sidecar?.occupant_generation);

  // A current-generation sidecar is the supported provider-rollover signal. Its generation stamp
  // comes from the managed occupant's launch environment, so a retained predecessor carries its
  // old generation even when its launch-time --name aliases the canonical seat.
  if (sidecarGeneration === input.generation && sidecarId && sidecarPath) {
    const sampledAt = Date.parse(cleanString(sidecar?.sampled_at) ?? "");
    if (
      sidecar?.session_name === input.sessionName
      && Number.isFinite(sampledAt)
      && sampledAt >= bootAtMs
      && isReadableRecord(sidecarPath)
    ) {
      return { ok: true, id: sidecarId, path: sidecarPath, source: "generation-sidecar" };
    }
  }

  // Legacy sidecars have no occupant-generation stamp. They may locate the project transcript
  // directory, but the verified pane's own launch id chooses the file. No registry token and no
  // mtime participate in this decision.
  if (sidecarPath) {
    const panePath = sidecarId === paneId ? sidecarPath : join(dirname(sidecarPath), `${paneId}.jsonl`);
    if (isReadableRecord(panePath)) {
      return { ok: true, id: paneId, path: panePath, source: "verified-pane-argument" };
    }
  }
  return {
    ok: false,
    reason: `verified occupant ${input.generation} resolves native session ${paneId}, but its transcript is unreadable`,
  };
}

function cleanString(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Positive evidence only: true when both the verdict and the live census row carry start times and they differ. */
export function processStartMismatchesVerdict(
  row: ProcessRow | undefined,
  recordedStartedAt: string | null | undefined,
): boolean {
  return Boolean(recordedStartedAt && row?.startedAt && row.startedAt !== recordedStartedAt);
}

/** Snapshot of every contributing runtime process chain up to `panePid` (PID, PPID, start time, command). */
export function verifiedPaneProcessChain(
  processes: ProcessRow[],
  panePid: number,
  runtime: "claude-code" | "codex",
  nativePid?: number,
): string {
  const byPid = new Map(processes.map((row) => [row.pid, row]));
  const pinnedNative = nativePid !== undefined
    && (nativePid !== panePid || matchesRuntimeRoot(byPid.get(panePid), (cmd) => isRuntimeCommand(cmd, runtime)));
  const leafMatcher = runtime === "claude-code"
    ? (command: string) => (pinnedNative
      ? commandNamesClaude(command) && hasClaudeSessionArg(command)
      : isRuntimeCommand(command, "claude-code") || (commandNamesClaude(command) && hasClaudeSessionArg(command)))
    : isCodexRuntimeCommand;
  // A dual-PID Codex verdict pins its native process, not any codex-named tool child it later starts.
  const leafSet = new Set<number>(runtime === "codex" && pinnedNative ? [nativePid!] : findDescendants(processes, panePid, leafMatcher));
  if (pinnedNative) leafSet.add(nativePid);
  const leaves = [...leafSet].sort((a, b) => a - b);
  return JSON.stringify(leaves.map((leaf) => {
    const chain: Array<[number, number, string | null, string]> = [];
    const seen = new Set<number>();
    for (let row = byPid.get(leaf); row && !seen.has(row.pid); row = row.pid === panePid ? undefined : byPid.get(row.ppid)) {
      seen.add(row.pid);
      chain.push([row.pid, row.ppid, row.startedAt ?? null, row.command]);
    }
    return chain;
  }));
}

/** The live codex occupant's thread id, via its own pid's log join — bypasses the stored resume
 *  token entirely (the stored token is exactly what went stale on the specimen class). */
export async function resolveLiveCodexThreadId(
  sessionTarget: string,
  deps: CurrentGenerationDeps,
): Promise<CurrentRecordResolution> {
  const panePid = await deps.getPanePid(sessionTarget);
  if (!panePid) return { ok: false, reason: `no live pane pid for ${sessionTarget}` };
  const processes = await deps.listProcesses();
  const codexPids = findDescendants(processes, panePid, isCodexRuntimeCommand);
  if (codexPids.length === 0) return { ok: false, reason: `no codex process under the live pane of ${sessionTarget}` };
  const ids = new Set<string>();
  const readStarts = new Map<number, string | undefined>();
  for (const pid of codexPids) {
    const startedAt = processes.find((p) => p.pid === pid)?.startedAt;
    const threadId = await deps.readThreadIdByPid(pid, startedAt);
    if (threadId) { ids.add(threadId); readStarts.set(pid, startedAt); }
  }
  // A process can end, and its PID be reused, while its read awaits (an OS open-file read is the longest). A census begun
  // after the reads must still give each PID that yielded a thread the start it was read with. Only a lister that honours
  // `fresh` (the record routes') takes a new census here; a cycle lister returns its one census for the pass. Starts
  // resolve to the second, so a replacement started in the same second still passes.
  if (readStarts.size) {
    const after = await deps.listProcesses({ fresh: true });
    for (const [pid, startedAt] of readStarts) {
      if (after.find((p) => p.pid === pid)?.startedAt !== startedAt) {
        return { ok: false, reason: `a codex process under the live pane of ${sessionTarget} changed while its thread was read` };
      }
    }
  }
  if (ids.size === 1) return { ok: true, id: [...ids][0]! };
  if (ids.size > 1) return { ok: false, reason: `multiple codex threads under the live pane of ${sessionTarget}` };
  return { ok: false, reason: `live codex process under ${sessionTarget} yielded no thread id from its logs` };
}

export interface PiOccupantRecordInput {
  runtime?: "pi" | "omp";
  sessionName: string;
  generation: string | null;
  occupantBootAt: string | null;
  binding: { tmuxSession: string | null; tmuxPane: string | null } | null;
  /** The seat's runner sidecar (null = absent or unparseable) and its sessions folder, with the
   *  runner entry path and state root the adapter itself launches with. */
  runner: {
    state: { ready?: boolean; launchId?: string; sessionFile?: string; exited?: unknown } | null;
    sessionsDir: string;
    entryPath: string;
    stateRoot: string;
  };
}

export type PiRecordSelection =
  /** `pid`, `startedAt` and `command` are the verified runner's own process row. */
  | { ok: true; path: string; launchId: string; notBeforeMs: number; pid: number; startedAt: string; command: string }
  | { ok: false; reason: string };

/** The value after `flag` in a whitespace-tokenized process command line, or null. */
function flagValue(tokens: string[], flag: string): string | null {
  const at = tokens.indexOf(flag);
  const value = at >= 0 ? tokens[at + 1] : undefined;
  return value ? value.replace(/^['"]|['"]$/g, "") : null;
}

/**
 * Resolve a Pi seat's session file only when the registered pane runs exactly one runner for this
 * seat, in the supported managed-launch shape, and that runner wrote the sidecar. Every managed
 * launch and resume types `node <runnerEntryPath> --session-name ... --state-root ... --cwd ...
 * --launch-id ...` into the pane's shell, directly or through a staged script or `/usr/bin/env` that
 * execs it, so the runner is a direct child of a pane process that is a shell, and its command
 * starts with exactly those arguments. A runner nested in another program, a copy at another path
 * or state root, a repeated identity flag, or any second process naming this seat with a launch id
 * leaves the seat unknown. This matches the managed-launch shape; it does not prove the daemon
 * started the runner (one typed by hand at the pane's prompt has the same shape). The runner's
 * `--launch-id` must equal the sidecar's, so a sidecar left by an earlier runner never answers. The
 * sidecar must say ready and not exited, and its session file must sit under the seat's own
 * sessions folder. `notBeforeMs` scopes the records to this runner's tenure: the later of the
 * occupant's boot and the runner process start, both second-resolution stamps, so the whole
 * starting second is excluded (a record in it could be the predecessor's). A resume keeps the same
 * session file, so this is what separates the previous occupant's records from this one's.
 */
export async function resolveIdentityVerifiedPiRecord(
  input: PiOccupantRecordInput,
  deps: Pick<CurrentGenerationDeps, "getPanePid" | "listProcesses">,
  realpath: (path: string) => string | null,
): Promise<PiRecordSelection> {
  if (!input.generation) {
    return { ok: false, reason: `current occupant generation is unknown for ${input.sessionName}` };
  }
  const bootAtMs = input.occupantBootAt ? parseSqliteUtcMs(input.occupantBootAt) : NaN;
  if (!Number.isFinite(bootAtMs)) {
    return { ok: false, reason: `current occupant boot time is unknown for ${input.sessionName}` };
  }
  const binding = input.binding;
  if (!binding?.tmuxPane || binding.tmuxSession !== input.sessionName) {
    return { ok: false, reason: `no canonical tmux pane binding for ${input.sessionName}` };
  }
  const state = input.runner.state;
  if (!state) return { ok: false, reason: `no readable Pi runner sidecar for ${input.sessionName}` };
  if (state.exited) return { ok: false, reason: `Pi runner sidecar for ${input.sessionName} says the runner exited` };
  if (state.ready !== true) return { ok: false, reason: `Pi runner sidecar for ${input.sessionName} is not ready` };
  const launchId = cleanString(state.launchId);
  if (!launchId) return { ok: false, reason: `Pi runner sidecar for ${input.sessionName} carries no launch id` };

  const panePid = await deps.getPanePid(binding.tmuxPane);
  if (!panePid) return { ok: false, reason: `registered pane ${binding.tmuxPane} has no live pid` };
  const processes = await deps.listProcesses();
  // The managed runner is typed into the pane's shell. A program that replaced that shell keeps
  // its pid, so the pane's own process must still read as a shell.
  const paneRow = processes.find((process) => process.pid === panePid);
  const native = paneRow?.platform === "win32";
  const paneCommand = paneRow?.command.trim().split(/\s+/)[0] ?? "";
  // This identifies the runner's parent, not an idle/blank shell. The runner's
  // exact direct-parent, launch-id and sidecar checks below still apply.
  const nativeParent = native ? windowsManagedRunnerParent(processes, panePid) : null;
  if (native ? nativeParent === null
    : !isShellForeground(basename(paneCommand.replace(/^-/, "")))) {
    return { ok: false, reason: `the process of registered pane ${binding.tmuxPane} is not a shell` };
  }
  // Candidates: every process under the pane naming this seat with a launch id, whatever its shape.
  const candidates = findDescendants(processes, panePid, (command, row) => {
    const tokens = row.platform === "win32" ? parseWindowsCommandLine(command) : command.trim().split(/\s+/);
    return flagValue(tokens, "--session-name") === input.sessionName && flagValue(tokens, "--launch-id") !== null;
  }).map((pid) => processes.find((process) => process.pid === pid)!);
  if (candidates.length === 0) {
    return { ok: false, reason: `no managed Pi runner under registered pane ${binding.tmuxPane}` };
  }
  if (candidates.length > 1) {
    return { ok: false, reason: `${candidates.length} processes under registered pane ${binding.tmuxPane} name ${input.sessionName} with a launch id` };
  }
  const runner = candidates[0]!;
  if (runner.ppid !== (native ? nativeParent : panePid)) {
    return { ok: false, reason: `the Pi runner under ${binding.tmuxPane} is not a direct child of the pane's shell` };
  }
  // ps joins argv with spaces, and the entry path and state root may contain spaces. Matching the
  // exact order buildPiRunnerCommand writes pins where each value ends: the next fixed flag must
  // follow it, so an extra word after the entry path or the state root does not match.
  const command = runner.command.trim();
  // The interpreter is node by an absolute path (#5222: the daemon's own when it started the runner, which may since have moved with a node
  // upgrade), or plain `node` for a runner started before that. The managed arguments after it are what identify the runner.
  // Where the census read the process's own argv, it decides: the interpreter is argv[0] (the daemon's own by its exact path,
  // node by an absolute path, a path with spaces included, or plain `node`) and the managed arguments follow it word for word. Without argv, the command line is read
  // as ps shows it, and an earlier interpreter is recognised only by an absolute path without spaces: from a flattened line a
  // spaced prefix can't be told from shell text.
  const argv = !native && Array.isArray(runner.argv) && runner.argv.length > 0 && runner.argv.every(word => typeof word === "string") ? runner.argv : null;
  const args = `${input.runner.entryPath} --session-name ${input.sessionName} --state-root ${input.runner.stateRoot} --cwd `;
  const at = command.indexOf(` ${args}`);
  const interpreter = argv ? argv[0]! : at > 0 ? command.slice(0, at) : "";
  const startsAsRunner = argv
    ? (interpreter === "node" || interpreter === piRunnerInterpreter() || (isAbsolute(interpreter) && basename(interpreter) === "node"))
      && argv[1] === input.runner.entryPath && argv[2] === "--session-name" && argv[3] === input.sessionName
      && argv[4] === "--state-root" && argv[5] === input.runner.stateRoot && argv[6] === "--cwd" && !!argv[7]
    : interpreter === "node" || interpreter === piRunnerInterpreter()
      || (/^\/\S+$/.test(interpreter) && basename(interpreter) === "node");
  const words = native ? parseWindowsCommandLine(command) : argv ?? command.split(/\s+/);
  const matchesHead = native ? runner.platform === "win32" && nativeExecutableIs(runner, "node")
    && sameWindowsObject(words[1] ?? "", input.runner.entryPath, "file")
    && words[2] === "--session-name" && words[3] === input.sessionName
    && words[4] === "--state-root" && sameWindowsObject(words[5] ?? "", input.runner.stateRoot, "directory")
    && words[6] === "--cwd" && !!words[7] : startsAsRunner;
  if (!matchesHead) {
    return { ok: false, reason: `the Pi runner under ${binding.tmuxPane} does not start with the managed runner arguments` };
  }
  // Pi omits --runtime. OMP RPC supplies it exactly once on the same managed runner.
  const repeated = ["--session-name", "--state-root", "--cwd", "--launch-id"].filter((flag) => words.filter((word) => word === flag).length !== 1);
  const runtimeFlags = words.filter(word => word === "--runtime").length;
  const matchesRuntime = input.runtime === "omp"
    ? runtimeFlags === 1 && flagValue(words, "--runtime") === "omp" : runtimeFlags === 0;
  if (repeated.length > 0 || !matchesRuntime) {
    return { ok: false, reason: `the Pi runner under ${binding.tmuxPane} has ambiguous identity arguments` };
  }
  const paneLaunchId = flagValue(words, "--launch-id")!;
  if (paneLaunchId !== launchId) {
    return { ok: false, reason: `Pi runner sidecar launch ${launchId} is not the pane's live runner launch ${paneLaunchId}` };
  }
  const startedMs = Date.parse(runner.startedAt ?? "");
  if (!Number.isFinite(startedMs)) {
    return { ok: false, reason: `the live Pi runner under ${binding.tmuxPane} has no readable start time` };
  }
  if (native && nativeParent !== panePid && startedMs < Date.parse(processes.find(row => row.pid === nativeParent)!.startedAt!)) {
    return { ok: false, reason: "the Pi runner predates its native launch bridge" };
  }

  const sessionFile = cleanString(state.sessionFile);
  if (!sessionFile) return { ok: false, reason: `Pi runner sidecar for ${input.sessionName} reports no session file` };
  const file = realpath(sessionFile);
  const folder = realpath(input.runner.sessionsDir);
  const inside = file !== null && folder !== null ? relative(folder, file) : null;
  if (inside === null || inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    return { ok: false, reason: `Pi session file ${sessionFile} is not under the seat's sessions folder` };
  }
  return {
    ok: true, path: file!, launchId, notBeforeMs: Math.max(bootAtMs, startedMs) + 999,
    pid: runner.pid, startedAt: runner.startedAt!, command,
  };
}

/** A Pi seat's effective-model read as the monitor wires it: the pin must resolve to a
 *  `provider/model` id (a Pi record names both, so any other pin could never match and would only
 *  proclaim falsely), then the live runner's own session file, then this occupant's newest record.
 *  Every gap is a named no-answer — pending, never a refusal. */
export async function readCurrentPiOccupantModel(
  input: PiOccupantRecordInput & { pinnedModel: string },
  deps: Pick<CurrentGenerationDeps, "getPanePid" | "listProcesses">,
  realpath: (path: string) => string | null,
): Promise<{ ok: true; model: string; pinReadings: string[] } | { ok: false; reason: string }> {
  if (!/^[^/\s]+\/\S+$/.test(canonicalModelPin(input.pinnedModel))) {
    return { ok: false, reason: `pin ${input.pinnedModel} does not resolve to a provider/model id a Pi record can match` };
  }
  const selection = await resolveIdentityVerifiedPiRecord(input, deps, realpath);
  if (!selection.ok) return selection;
  const read = readPiEffectiveModel(selection.path, { notBeforeMs: selection.notBeforeMs });
  if (!read.ok) return read;
  const pins = piSeatPinReadings(input.pinnedModel, piSeatPaths(input.runner.stateRoot, input.sessionName).agentDir);
  if (pins.ok) return { ...read, pinReadings: pins.readings };
  // An unreadable models.json only hides which reading Pi chose: a record that matches none of them diverges either way.
  const readings = piPinReadings(input.pinnedModel);
  return readings.some((pin) => modelsMatch(pin, read.model)) ? pins : { ...read, pinReadings: readings };
}
