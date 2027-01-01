// Slice 15 (OPR.0.4.7.15) — the ONE shared CLI error/exit path.
//
// Commander's default is to print a plain-text usage/validation error to stderr
// and exit — so a `--json` (or `-o json`) consumer parsing stdout gets nothing
// parseable and cannot tell success from failure. This wraps parse so that:
//   - validation/usage errors (missing required option, unknown option, an
//     InvalidArgumentError from a custom option parser — e.g. bad --limit / -o)
//     become a machine-readable JSON error object on stdout WITH a nonzero exit
//     when the invocation asked for JSON; otherwise the normal plain-text
//     stderr behavior is preserved;
//   - `--help`/`--version` (Commander "clean" exits, exitCode 0) pass through.
// One class-fix at the entry, not per-command patches.
import type { Command } from "commander";
import { InvalidArgumentError } from "commander";
import { DaemonHttpRefusalError, DaemonConnectionError, DaemonResponseError, DaemonTimeoutError, requestMayHaveArrived } from "./client.js";
import { blockedConnectionGuidance, isBlockedConnectionCode } from "./daemon-reachability.js";
import { resetSenderSession } from "./sender-identity.js";
import { checkSelectedHome, SelectedHomeStop, stopUnlessNoDaemonNeeded } from "./selected-home.js";
import { DaemonGuardError } from "./daemon-reachability.js";

/**
 * Commander option parser — a positive integer (>= 1). Rejects negative, zero,
 * and non-numeric values (finding 4). Throws InvalidArgumentError, which the
 * shared error path (below) renders as a JSON error under `--json`.
 */
export function positiveIntArg(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new InvalidArgumentError(`must be a positive integer (>= 1); got '${value}'`);
  }
  return n;
}

// Commander option parser. InvalidArgumentError (like positiveIntArg/enumArg) is what Commander
// renders as its usual "option ... argument ... is invalid" error; a plain Error would escape parse.
const WAKE_DURATION_FORMAT = "must be a positive integer with an optional s, m or h suffix (for example 90s, 15m, 168h)";
export function wakeDurationSeconds(value: string): number {
  const match = /^(\d+)(s|m|h)?$/i.exec(value.trim());
  if (!match) throw new InvalidArgumentError(`${WAKE_DURATION_FORMAT}; got '${value}'`);
  const amount = Number.parseInt(match[1]!, 10);
  const factor = match[2]?.toLowerCase() === "h" ? 3600 : match[2]?.toLowerCase() === "m" ? 60 : 1;
  const seconds = amount * factor;
  if (!Number.isSafeInteger(seconds) || seconds <= 0) throw new InvalidArgumentError(`${WAKE_DURATION_FORMAT}; got '${value}'`);
  return seconds;
}

/** Commander option parser factory — the value must be one of `allowed` (finding 3). */
export function enumArg(allowed: readonly string[]): (value: string) => string {
  return (value: string): string => {
    if (!allowed.includes(value)) {
      throw new InvalidArgumentError(`must be one of: ${allowed.join(", ")}; got '${value}'`);
    }
    return value;
  };
}

/** True when the invocation requested machine output (`--json` or `-o/--output/--format json`). */
export function wantsJsonOutput(argv: readonly string[]): boolean {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") break;
    if (a === "--json") return true;
    if ((a === "-o" || a === "--output" || a === "--format") && argv[i + 1] === "json") return true;
    if (a === "-ojson" || /^(?:-o|--output|--format)=json$/.test(a)) return true;
  }
  return false;
}

interface CommanderLikeError {
  code?: string;
  exitCode?: number;
  message?: string;
}

/** Commander's non-error terminations (help/version) — exit cleanly, no error object. */
export function isCleanCommanderExit(err: unknown): boolean {
  const e = err as CommanderLikeError;
  return (
    e?.code === "commander.helpDisplayed" ||
    e?.code === "commander.version" ||
    e?.code === "commander.help" ||
    (typeof e?.exitCode === "number" && e.exitCode === 0)
  );
}

export function formatCliError(err: unknown): { ok: false; error: { code: string; message: string } } {
  const e = err as CommanderLikeError;
  const message = (e?.message ?? String(err)).replace(/^error:\s*/i, "").trim();
  return { ok: false, error: { code: e?.code ?? "cli_error", message } };
}

/** A command's own error, the way runProgram renders an error that reaches it: under --json one
 *  `{ ok: false, error: { code, message } }` object on stdout, so a script reading stdout gets JSON; otherwise the message
 *  on stderr, as before. A caller that says nothing about json follows the command line. Sets the exit code. */
export function printCommandError(message: string, code: string, json?: boolean, exitCode = 1): void {
  if (json ?? wantsJsonOutput(process.argv.slice(2))) console.log(JSON.stringify({ ok: false, error: { code, message } }));
  else console.error(message);
  process.exitCode = exitCode;
}

/** A DaemonGuardError, printed as the shared daemon guard prints its refusal: under --json (the caller's, else the command
 *  line's) one `{ ok: false, error: { code, outcome: "not_delivered", message, fact, consequence, action } }` object on
 *  stdout; otherwise its three lines on stderr. Returns false for any other error, which the caller reports as before. */
export function renderDaemonGuardError(e: unknown, json?: boolean, io?: { out: (l: string) => void; err: (l: string) => void }): boolean {
  if (!(e instanceof DaemonGuardError)) return false;
  const out = io?.out ?? ((l: string) => console.log(l)); const err = io?.err ?? ((l: string) => console.error(l));
  if (json ?? wantsJsonOutput(process.argv.slice(2))) out(JSON.stringify({ ok: false, error: { code: e.code, outcome: "not_delivered", message: e.guard.fact, ...e.guard } }));
  else { err(`Error: ${e.guard.fact}`); err(`  ${e.guard.consequence}`); err(`  ${e.guard.action}`); }
  return true;
}

/** Recursively give every command exitOverride so parse errors throw instead of exiting. */
export function applyExitOverride(program: Command): void {
  const walk = (cmd: Command) => {
    cmd.exitOverride();
    for (const sub of cmd.commands) walk(sub);
  };
  walk(program);
}

export interface RunProgramIo {
  out?: (line: string) => void; // stdout (JSON error object)
  err?: (line: string) => void; // stderr (plain-text error)
  exit?: (code: number) => void; // process exit
}

/**
 * Response-integrity render: a daemon transport failure (bad-response /
 * slow-response / no-connect) becomes the repo's 3-part fact/consequence/action
 * error in BOTH json and human modes (Commander's writeErr does NOT fire for an
 * error thrown inside an action, so a human run would otherwise be SILENT).
 * Returns true when it handled `e`. A bad/slow response is NEVER rendered with
 * daemon-not-running language — the request was delivered; the outcome is unknown.
 * JSON also carries a stable `code` and the `outcome` (#4101), so a script can tell a daemon that didn't answer in
 * time from one it couldn't reach, and neither from an empty result; the prose and the exit status are unchanged.
 */
export function renderDaemonTransportError(
  e: unknown,
  io: { out: (l: string) => void; err: (l: string) => void; json: boolean; check?: string },
): boolean {
  if (e instanceof DaemonGuardError) return renderDaemonGuardError(e, io.json || undefined, io);
  let parts: { code: string; outcome: "unknown" | "not_delivered"; fact: string; consequence: string; action: string; causeCode?: string } | undefined;
  // DaemonTimeoutError is a subclass of DaemonConnectionError — check it FIRST.
  if (e instanceof DaemonHttpRefusalError) {
    parts = {
      code: "daemon_http_refused",
      outcome: "not_delivered",
      fact: e.message,
      consequence: "The sign-in door refused the request before it reached the daemon.",
      action: "Renew the pass in OPENRIG_HEADERS_FILE and retry the command.",
    };
  } else if (e instanceof DaemonResponseError) {
    parts = {
      code: "daemon_bad_response",
      outcome: "unknown",
      fact: e.message,
      consequence: "The command's outcome is UNKNOWN — it may or may not have been applied.",
      action:
        "Re-check current state (e.g. 'rig queue show <id>'); if it repeats, inspect daemon health with 'rig daemon status' and the daemon logs. This is a bad response, not a stopped daemon.",
    };
  } else if (e instanceof DaemonTimeoutError) {
    parts = {
      code: "daemon_timeout",
      outcome: "unknown",
      fact: e.message,
      consequence: "The command's outcome is UNKNOWN — the daemon did not answer in time.",
      action:
        "Check the command's effect before any retry, then inspect daemon load with 'rig status' and the daemon logs if it remains slow. This is a slow response, not a stopped daemon.",
    };
  } else if (e instanceof DaemonConnectionError) {
    // A lost response does not prove nondelivery, even when a command did not annotate its write.
    const write = e.writeOutcome === "unknown";
    const unknownOutcome = write || requestMayHaveArrived(e);
    // Only a write that annotated its outcome has a recovery ID to reconcile; any other request is checked by its effect.
    const reconcile = write
      ? "Reconcile using the recovery ID before any retry. A lost connection does not prove the write failed."
      : "Then check the command's effect before repeating it; a read is safe to repeat.";
    const delivery = write
      ? "The command's outcome is UNKNOWN — no usable response confirmed whether the write was applied."
      : unknownOutcome
        ? "The command's outcome is UNKNOWN — the connection was lost before a usable response, so the request may have reached the daemon."
        : "The command was not delivered.";
    // #275: a connection this machine blocked (EPERM/EACCES) is not a stopped daemon.
    const blocked = isBlockedConnectionCode(e.causeCode) ? blockedConnectionGuidance(e.causeCode) : undefined;
    parts = {
      code: blocked ? "daemon_connection_blocked" : unknownOutcome ? "daemon_connection_lost" : "daemon_unreachable",
      outcome: unknownOutcome ? "unknown" : "not_delivered",
      fact: e.message,
      consequence: blocked ? `${delivery} ${blocked.consequence}` : delivery,
      action: blocked
        ? (unknownOutcome ? `${blocked.action} ${reconcile}` : blocked.action)
        : unknownOutcome
          ? `Check 'rig daemon status' on the affected host; if it is down, start it with 'rig daemon start'. ${reconcile}`
          : "Confirm the daemon is reachable with 'rig daemon status'; if it is down, start it with 'rig up' or 'rig daemon start'.",
      ...(e.causeCode ? { causeCode: e.causeCode } : {}),
    };
  }
  if (!parts) return false;
  // A command that only reads has no effect to check, whatever happened to its response.
  if (parts.outcome === "unknown" && (e as { readOnly?: boolean }).readOnly) {
    // A blocked connection keeps its explanation and step: repeating into the same block wouldn't help.
    const code = e instanceof DaemonConnectionError ? e.causeCode : undefined;
    const blocked = isBlockedConnectionCode(code) ? blockedConnectionGuidance(code) : undefined;
    parts.consequence = ["This command only reads, so nothing was changed.", blocked?.consequence].filter(Boolean).join(" ");
    parts.action = blocked?.action ?? "It is safe to repeat. If it keeps failing, check 'rig daemon status' and the daemon logs.";
  }
  // How this command's own effect can be checked, when the outcome is unknown: said after the shared action, and as `check` in JSON.
  const check = parts.outcome === "unknown" && io.check ? io.check : undefined;
  if (io.json) {
    // `message`, as in every other CLI error ({ ok, error: { code, message } }), so one reader covers them all.
    const { code, outcome, ...rest } = parts;
    io.out(JSON.stringify({ ok: false, error: { code, outcome, message: parts.fact, ...rest, ...(check ? { check } : {}) } }));
  } else {
    io.err(parts.fact);
    io.err(`  ${parts.consequence}`);
    io.err(`  ${parts.action}`);
    if (check) io.err(`  To check: ${check}`);
  }
  return true;
}

/** For a command's own catch around a daemon request: renders a daemon transport error as the shared
 *  path does (a timeout says the outcome is unknown and to check its effect before any retry) and returns
 *  true; returns false for any other error, which the caller reports as before. `check`, when the outcome is unknown, says how
 *  to check this command's own effect. */
export function renderCaughtTransportError(e: unknown, json = false, check?: string): boolean {
  return renderDaemonTransportError(e, { out: (l) => console.log(l), err: (l) => console.error(l), json, ...(check ? { check } : {}) });
}

const CLOSED_READER_CODES = new Set(["EPIPE", "ENOTCONN"]);
const endOnClosedReader = (e: NodeJS.ErrnoException) => { if (!CLOSED_READER_CODES.has(e.code ?? "")) throw e; };

/** Write exact text to stdout. A short reader (such as `head`) can close during an asynchronous write, causing
 *  EPIPE or ENOTCONN. End quietly in that case and raise any other stdout error. */
export function writeStdout(text: string): void {
  if (!process.stdout.listeners("error").includes(endOnClosedReader)) process.stdout.on("error", endOnClosedReader);
  process.stdout.write(text);
}

/**
 * Parse+run the program through the shared error path. Injectable IO for tests.
 * Returns the process exit code (0 on success / clean help/version).
 */
export async function runProgram(program: Command, argv: string[], io: RunProgramIo = {}): Promise<number> {
  const out = io.out ?? ((l: string) => process.stdout.write(l + "\n"));
  const err = io.err ?? ((l: string) => process.stderr.write(l + "\n"));
  const exit = io.exit ?? ((c: number) => process.exit(c));
  const json = wantsJsonOutput(argv.slice(2));

  applyExitOverride(program);
  // Suppress Commander's own plain-text stderr write when JSON was requested, so a
  // `--json` failure emits ONLY the JSON error object (below). Non-JSON keeps the
  // familiar stderr text. Applied to the whole command tree. `commanderWrote` records whether
  // Commander itself wrote an error, so the catch below can tell what is still unprinted.
  let commanderWrote = false;
  const suppressErr = (cmd: Command) => {
    cmd.configureOutput({ writeOut: writeStdout, writeErr: (str: string) => { commanderWrote = true; if (!json) err(str.replace(/\n$/, "")); } });
    for (const sub of cmd.commands) suppressErr(sub);
  };
  suppressErr(program);

  // Each run starts clean: an earlier in-process run's failure isn't this run's status, and its sender isn't this run's.
  process.exitCode = undefined;
  resetSenderSession();
  // #5755: a command run for an ssh entry's selected home warns first about a daemon.json there that can't be used. When
  // that home names no daemon of its own, a command that talks to a daemon stops before its action, so before any
  // request, and never falls back to another installation's daemon; one that needs no daemon (rig auth) runs.
  const home = checkSelectedHome(argv.slice(2));
  if (home.warning) err(`warning: ${home.warning}`);
  stopUnlessNoDaemonNeeded(program, home.problem);
  try {
    await program.parseAsync(argv);
    // An action's own failure sets process.exitCode. It's returned, not passed to process.exit(), which can drop output
    // still being written to a pipe; the process ends with process.exitCode.
    return typeof process.exitCode === "number" ? process.exitCode : 0;
  } catch (e) {
    if (isCleanCommanderExit(e)) return 0;
    if (e instanceof SelectedHomeStop) {
      if (json) out(JSON.stringify({ error: { code: "selected_home_unavailable", message: e.message } }));
      else err(`error: ${e.message}`);
      exit(1);
      return 1;
    }
    // Response-integrity: render daemon transport failures honestly (3-part, both
    // modes, honest nonzero exit) before the generic path — otherwise a thrown
    // bad-response/timeout is cryptic under --json and SILENT for a human run.
    if (renderDaemonTransportError(e, { out, err, json })) {
      exit(1);
      return 1;
    }
    const code = (e as CommanderLikeError)?.exitCode ?? 1;
    if (json) {
      out(JSON.stringify(formatCliError(e)));
    } else if (!commanderWrote) {
      // Commander writes the errors it raises through configureOutput.writeErr above. Anything it
      // did not write (a plain Error from an option parser, or any error an action throws, even a
      // CommanderError such as InvalidArgumentError) reaches here unprinted; say it, so a human run
      // never fails silently.
      err(`error: ${formatCliError(e).error.message}`);
    }
    exit(code || 1);
    return code || 1;
  }
}
