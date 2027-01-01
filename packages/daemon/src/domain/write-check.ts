import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

// The optional write check (`queue.write_check`): an operator's own program that the daemon runs before a covered queue or
// transport write takes effect. The setting is an argv (a JSON array string: an absolute executable, then its own
// arguments), never a shell string. Off by default; with it unset nothing here runs.
//
// The checker gets the write as one JSON document on stdin (WriteCheckInput, version 1) and answers with its exit code:
// 0 allows the write, 75 (EX_TEMPFAIL, the seat pool dispatch guard's veto code) refuses it with the first line of its
// stdout as the reason, and anything else (another exit code, a signal, the 2 s timeout, a spawn error) fails open: the
// write goes ahead and its answer carries an advisory naming the failure. The input's size never fails open: an input over
// the limit is cut and flagged (see buildWriteCheckInput), and one whose fixed part can't fit is refused before the write.

/** The setting's key, its env twin being OPENRIG_QUEUE_WRITE_CHECK. */
export const WRITE_CHECK_SETTING_KEY = "queue.write_check";
/** How long the checker may run before its process group is killed and the write fails open. */
export const WRITE_CHECK_TIMEOUT_MS = 2_000;
/** The exit code that refuses the write (sysexits EX_TEMPFAIL), as the seat pool dispatch guard reads it. */
export const WRITE_CHECK_REFUSE_EXIT = 75;
/** The most of the checker's stdout or stderr kept. */
const OUTPUT_CAP = 4_096;
/** The longest diagnostic or reason shown anywhere (a refusal, an advisory, a log line). */
export const WRITE_CHECK_DIAGNOSTIC_CAP = 200;
/** How long the checker's output is still read after it exited while something it started holds the pipes. */
const EXIT_GRACE_MS = 100;
/** The largest serialized (UTF-8 JSON) input the checker is given. */
export const WRITE_CHECK_MAX_INPUT_BYTES = 262_144;
/** The deepest nesting of checks: a computed depth above this is refused, never skipped. */
export const WRITE_CHECK_DEPTH_LIMIT = 3;
/** The request header a nested CLI write carries the active-run marker in. */
export const WRITE_CHECK_RUN_HEADER = "X-OpenRig-Write-Check-Run";
/** The checker's env variable holding the active-run marker, `<hostId>:<token>:<depth>`. */
export const WRITE_CHECK_RUN_ENV = "OPENRIG_WRITE_CHECK_RUN";
/** The longest marker read; a longer one is malformed. */
const MARKER_MAX_LENGTH = 256;

/**
 * The only variables the checker's environment holds (besides the run marker): enough to run programs and a nested `rig`
 * that reaches this daemon. Nothing else from the daemon's environment passes: no tmux credentials, no tokens and no seat
 * identity (OPENRIG_SESSION_NAME, RIGGED_SESSION_NAME, TMUX_PANE), so a nested write carries no sender header and is
 * accepted only where its route takes a body-named actor.
 */
export const WRITE_CHECK_ENV_ALLOWLIST: readonly string[] = [
  "PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TZ", "TMPDIR",
  // What the CLI reads to find this daemon: its home (recorded endpoint, config) and the direct address and port.
  "OPENRIG_HOME", "OPENRIG_URL", "OPENRIG_PORT", "OPENRIG_HOST",
];

export type WriteCheckOp =
  | "queue.create" | "queue.update" | "queue.claim" | "queue.unclaim" | "queue.handoff" | "queue.handoff_and_complete"
  | "queue.pull_accept" | "transport.send" | "transport.broadcast";

/** The argv the setting names, or null when it is unset or not a usable argv (an invalid value is off, never run). */
export function parseWriteCheckArgv(raw: unknown): string[] | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    const value: unknown = JSON.parse(raw);
    return writeCheckArgvProblemOf(value) === null ? value as string[] : null;
  } catch {
    return null;
  }
}

function writeCheckArgvProblemOf(value: unknown): string | null {
  if (!Array.isArray(value) || value.length === 0 || !value.every((arg) => typeof arg === "string" && arg.length > 0)) {
    return "must be a JSON array of non-empty strings: the command, then its arguments";
  }
  if (!(value[0] as string).startsWith("/")) return "the command must be an absolute path";
  return null;
}

/** The setting's validator: "" (off) or a JSON array of non-empty strings whose first item is an absolute path. */
export function writeCheckArgvProblem(raw: string): string | null {
  if (raw.trim() === "") return null;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return "must be a JSON array of strings, such as [\"/usr/local/bin/check-write\"]"; }
  return writeCheckArgvProblemOf(value);
}

/** A checker's text as it may be shown: its first non-empty line, with ANSI escapes and control characters removed,
 *  capped at WRITE_CHECK_DIAGNOSTIC_CAP characters. */
export function sanitizeWriteCheckText(text: string): string {
  // eslint-disable-next-line no-control-regex
  const stripped = text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\u001b\][^\u0007\u001b]*(\u0007|\u001b\\)?/g, "").replace(/\u001b./g, "");
  const line = stripped.split(/\r?\n|\r/).map((l) => l.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim()).find((l) => l.length > 0) ?? "";
  return line.length > WRITE_CHECK_DIAGNOSTIC_CAP ? line.slice(0, WRITE_CHECK_DIAGNOSTIC_CAP) : line;
}

// ---------------------------------------------------------------------------------------------------------------------
// Input JSON (v1)

export interface WriteCheckActor { session: string | null; signed: boolean; provenance: string | null }
export interface WriteCheckEnvelope {
  op: WriteCheckOp;
  host: string;
  route: string;
  actor: WriteCheckActor;
  target: Record<string, unknown>;
  fields: Record<string, unknown>;
  nested: null | { by: string; depth: number };
  forwardedFrom: null | string | { entry: string; senderHostId: string | null; hostIdMatches: boolean };
}
export interface WriteCheckTruncation { limitBytes: number; fields: Record<string, { originalBytes: number; keptBytes: number }> }

/** The text fields cut when the input is too large, in the order they are cut. A send's `exactText` (the message alone, which
 *  its `text` envelope already holds) goes before `text`, so the text the daemon will type is the last of the two cut. */
export const WRITE_CHECK_TRUNCATABLE_FIELDS = ["body", "exactText", "text", "transitionNote", "summary", "resolution"] as const;

const utf8Bytes = (text: string) => Buffer.byteLength(text, "utf8");

/** The first `n` UTF-16 units of `text`, moved back off a surrogate pair's first half so a code point is never split. */
function codePointPrefix(text: string, n: number): string {
  let end = Math.max(0, Math.min(n, text.length));
  if (end > 0 && end < text.length) {
    const unit = text.charCodeAt(end - 1);
    if (unit >= 0xd800 && unit <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

/**
 * The serialized input, at most `limitBytes` long. When the whole input is larger, the text fields are cut, the largest
 * first in WRITE_CHECK_TRUNCATABLE_FIELDS order (body, a send's exactText then text, then transitionNote, summary and
 * resolution), each at a code-point boundary, until the total (the truncation object included) fits; `truncation` names
 * each cut field with both sizes. When
 * even every such field cut to nothing leaves the input over the limit (the actor, target or other fields alone are too
 * large), the answer is `{ok: false}`: the caller refuses the write, since an oversize input never fails open.
 */
export function buildWriteCheckInput(envelope: WriteCheckEnvelope, limitBytes = WRITE_CHECK_MAX_INPUT_BYTES):
  | { ok: true; json: string; truncation: WriteCheckTruncation | null }
  | { ok: false; bytes: number } {
  const serialize = (fields: Record<string, unknown>, truncation: WriteCheckTruncation | null) =>
    JSON.stringify({ v: 1, op: envelope.op, host: envelope.host, route: envelope.route, actor: envelope.actor, target: envelope.target,
      fields, nested: envelope.nested, forwardedFrom: envelope.forwardedFrom, truncation });
  const whole = serialize(envelope.fields, null);
  if (utf8Bytes(whole) <= limitBytes) return { ok: true, json: whole, truncation: null };

  const fields: Record<string, unknown> = { ...envelope.fields };
  const truncation: WriteCheckTruncation = { limitBytes, fields: {} };
  const order = WRITE_CHECK_TRUNCATABLE_FIELDS.filter((name) => typeof fields[name] === "string");
  for (const name of order) {
    const original = envelope.fields[name] as string;
    const originalBytes = utf8Bytes(original);
    const fits = (kept: string) => {
      const trial = { ...fields, [name]: kept };
      const meta = { limitBytes, fields: { ...truncation.fields, [name]: { originalBytes, keptBytes: utf8Bytes(kept) } } };
      return utf8Bytes(serialize(trial, meta)) <= limitBytes;
    };
    // The longest prefix that fits, by halving: every step serializes the whole input, so the sizes are exact.
    let lo = 0;
    let hi = original.length;
    if (!fits("")) { lo = 0; hi = 0; }
    else {
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (fits(codePointPrefix(original, mid))) lo = mid; else hi = mid - 1;
      }
    }
    const kept = codePointPrefix(original, lo);
    fields[name] = kept;
    truncation.fields[name] = { originalBytes, keptBytes: utf8Bytes(kept) };
    const json = serialize(fields, truncation);
    if (utf8Bytes(json) <= limitBytes) return { ok: true, json, truncation };
  }
  const json = serialize(fields, order.length ? truncation : null);
  return { ok: false, bytes: utf8Bytes(json) };
}

// ---------------------------------------------------------------------------------------------------------------------
// The active-run marker and its ledger

/** A parsed marker. `token` is "-" when the token was stripped (a remote request, or a daemon's forward). */
export interface WriteCheckMarker { hostId: string; token: string; depth: number }

/** The marker in a header or env value, or null when absent or malformed (wrong field count, an empty host, a token that
 *  isn't hex or "-", a depth that isn't a non-negative integer, or too long). A malformed marker is read as absent. */
export function parseWriteCheckMarker(raw: string | null | undefined): WriteCheckMarker | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value || value.length > MARKER_MAX_LENGTH) return null;
  const parts = value.split(":");
  if (parts.length !== 3) return null;
  const [hostId, token, depthText] = parts as [string, string, string];
  if (!hostId || /\s/.test(hostId)) return null;
  if (token !== "-" && !/^[0-9a-f]{16,128}$/.test(token)) return null;
  if (!/^\d{1,6}$/.test(depthText)) return null;
  const depth = Number(depthText);
  if (!Number.isSafeInteger(depth) || depth < 0) return null;
  return { hostId, token, depth };
}

/** The marker a daemon forward carries: the inbound marker's host and depth, the token always stripped. */
export function forwardedWriteCheckMarker(inbound: string | null | undefined): string | undefined {
  const marker = parseWriteCheckMarker(inbound);
  return marker ? `${marker.hostId}:-:${marker.depth}` : undefined;
}

/** One transition a verified nested write committed on the outer write's row, and whether it only appended a note. */
export interface WriteCheckLedgerEntry { transitionId: number; noteOnly: boolean }

/** One live (or just finished) checker run: its token while it runs, and the ledger the outer write compares against. */
export interface WriteCheckRun {
  readonly token: string;
  readonly hostId: string;
  readonly depth: number;
  /** The row the outer write targets, or null when it targets none (a create, a send). */
  readonly outerRow: string | null;
  /** The same-row transitions this run's verified nested writes committed. Kept after the token expires, until the outer
   *  write's comparison has finished. */
  readonly ledger: WriteCheckLedgerEntry[];
}

const liveRuns = new Map<string, WriteCheckRun & { expiry: NodeJS.Timeout }>();

/** Starts a run: a fresh random token, live until endWriteCheckRun or TIMEOUT_MS + 100 ms, whichever comes first. */
export function startWriteCheckRun(hostId: string, depth: number, outerRow: string | null, timeoutMs = WRITE_CHECK_TIMEOUT_MS): WriteCheckRun {
  const token = randomBytes(24).toString("hex");
  const run = { token, hostId, depth, outerRow, ledger: [] as WriteCheckLedgerEntry[] };
  const expiry = setTimeout(() => { liveRuns.delete(token); }, timeoutMs + EXIT_GRACE_MS);
  expiry.unref?.();
  liveRuns.set(token, { ...run, expiry, ledger: run.ledger });
  return liveRuns.get(token)!;
}

/** Ends a run's token (its checker exited or was killed). Its ledger stays with whoever holds the run. */
export function endWriteCheckRun(run: WriteCheckRun): void {
  const live = liveRuns.get(run.token);
  if (live) { clearTimeout(live.expiry); liveRuns.delete(run.token); }
}

/** The live run a marker names, only when it names this daemon's host and a token in this daemon's live set. */
export function verifiedWriteCheckRun(marker: WriteCheckMarker | null, selfHostId: string): WriteCheckRun | null {
  if (!marker || marker.token === "-" || marker.hostId !== selfHostId) return null;
  const run = liveRuns.get(marker.token);
  return run && run.hostId === selfHostId ? run : null;
}

/** Records the transitions a verified nested write committed, when they are on the outer write's row. Another row's are
 *  not recorded. */
export function recordNestedWrite(run: WriteCheckRun, qitemId: string, entries: WriteCheckLedgerEntry[]): void {
  if (run.outerRow === null || run.outerRow !== qitemId) return;
  run.ledger.push(...entries);
}

/** Whether the transitions newer than a snapshot are all this run's own verified note-only appends: every newer
 *  transition is in the ledger as a note-only append, and every ledger entry is one. Without a run, any newer one fails. */
export function newerTransitionsAllowed(newer: readonly number[], run: WriteCheckRun | null): boolean {
  if (run && run.ledger.some((entry) => !entry.noteOnly)) return false;
  if (newer.length === 0) return true;
  if (!run) return false;
  const own = new Set(run.ledger.filter((entry) => entry.noteOnly).map((entry) => entry.transitionId));
  return newer.every((id) => own.has(id));
}

// ---------------------------------------------------------------------------------------------------------------------
// The runner

export type WriteCheckVerdict =
  | { verdict: "allow" }
  | { verdict: "refuse"; reason: string }
  | { verdict: "fail-open"; message: string };

export interface WriteCheckOutcome {
  verdict: WriteCheckVerdict;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  ms: number;
}

export interface WriteCheckRunOptions {
  /** The checker's whole environment (the allow-list plus the run marker). */
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Called once when the checker has exited, been killed or failed to start. */
  onExit?: () => void;
}

/** Runs a checker. Never rejects. */
export type WriteCheckRunner = (argv: readonly string[], input: string, opts: WriteCheckRunOptions) => Promise<WriteCheckOutcome>;

/** The checker's environment: the allow-listed variables from `from`, plus the run marker. */
export function writeCheckEnvironment(marker: string, from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of WRITE_CHECK_ENV_ALLOWLIST) {
    const value = from[key];
    if (typeof value === "string") env[key] = value;
  }
  env[WRITE_CHECK_RUN_ENV] = marker;
  return env;
}

/** The daemon's runner: the argv by `spawn`, no shell, its own process group (killed whole at the timeout), the input on
 *  stdin, output capped. Modelled on the seat pool dispatch guard's runner. */
export const runWriteCheck: WriteCheckRunner = (argv, input, opts) => {
  const timeoutMs = opts.timeoutMs ?? WRITE_CHECK_TIMEOUT_MS;
  const started = Date.now();
  return new Promise((resolve) => {
    let done = false;
    let exitedNotified = false;
    let timer: NodeJS.Timeout | undefined;
    let grace: NodeJS.Timeout | undefined;
    const notifyExit = () => { if (!exitedNotified) { exitedNotified = true; try { opts.onExit?.(); } catch { /* the caller's own */ } } };
    const finish = (verdict: WriteCheckVerdict, exitCode: number | null = null, signal: NodeJS.Signals | null = null) => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      if (grace !== undefined) clearTimeout(grace);
      notifyExit();
      resolve({ verdict, exitCode, signal, ms: Date.now() - started });
    };
    const [file, ...own] = argv;
    if (!file) { finish({ verdict: "fail-open", message: "no command" }); return; }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, own, { shell: false, detached: true, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: opts.env });
    } catch (error) {
      finish({ verdict: "fail-open", message: `could not start: ${sanitizeWriteCheckText(error instanceof Error ? error.message : String(error))}` });
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { if (stdout.length < OUTPUT_CAP) stdout += chunk.slice(0, OUTPUT_CAP - stdout.length); });
    child.stderr?.on("data", (chunk: string) => { if (stderr.length < OUTPUT_CAP) stderr += chunk.slice(0, OUTPUT_CAP - stderr.length); });
    // A checker that exits without reading its input closes the pipe under the write: its exit code still decides.
    child.stdin?.on("error", () => { /* EPIPE, ECONNRESET: judged by the exit code */ });
    try { child.stdin?.end(input); } catch { /* as above */ }
    let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    const killGroup = () => {
      try { if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.stdin?.destroy();
    };
    const settle = (code: number | null, signal: NodeJS.Signals | null) => {
      if (code === 0) return finish({ verdict: "allow" }, code, signal);
      if (code === WRITE_CHECK_REFUSE_EXIT) {
        return finish({ verdict: "refuse", reason: sanitizeWriteCheckText(stdout) }, code, signal);
      }
      const why = sanitizeWriteCheckText(stderr);
      const how = code === null ? `killed by ${signal ?? "a signal"}` : `exited ${code}`;
      return finish({ verdict: "fail-open", message: why ? `${how}: ${why}` : how }, code, signal);
    };
    timer = setTimeout(() => {
      killGroup();
      if (exited) settle(exited.code, exited.signal);
      else finish({ verdict: "fail-open", message: `timed out after ${timeoutMs} ms` }, null, "SIGKILL");
    }, Math.max(1, Math.floor(timeoutMs)));
    child.on("error", (error) => finish({ verdict: "fail-open", message: `could not start: ${sanitizeWriteCheckText(error.message)}` }));
    child.on("close", (code, signal) => {
      killGroup();
      settle(code, signal);
    });
    child.on("exit", (code, signal) => {
      exited = { code, signal };
      // The token ends with the checker itself, whatever still holds its pipes.
      notifyExit();
      if (done) return;
      grace = setTimeout(() => {
        killGroup();
        settle(code, signal);
      }, EXIT_GRACE_MS);
    });
  });
};
