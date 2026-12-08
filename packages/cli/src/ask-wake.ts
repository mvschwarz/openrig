import { readPlatformEnv } from "./lib/codex-auth.js";
import { execFile } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { resolveWindowsProviderCommand } from "@openrig/daemon/windows-launch";

export interface WakeRunResult {
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
}

/** Runs a headless one-shot command with a bounded timeout. Injectable for tests. */
export type WakeRunner = (cmd: string, args: string[], opts: { timeoutMs: number }) => Promise<WakeRunResult>;

export interface WakeDeps {
  runner: WakeRunner;
  /** Locate the session file for a size advisory (pin 5). Optional. */
  fileLocator?: (token: string) => { path: string; sizeBytes: number } | null;
}

export interface WakeArgs {
  question: string;
  token: string;
  runtime: "claude" | "codex";
  timeoutMs?: number;
}

export interface WakeOutcome {
  ran: boolean;
  answer?: string;
  timedOut?: boolean;
  /** true when the wake process exited non-zero (bad token / missing binary /
   *  auth fail) — an honest failure, NOT a successful empty answer. */
  failed?: boolean;
  code?: number;
  message?: string;
  advisory?: string;
}

/** Default bounded wake timeout — long enough for a real recall, short enough
 *  that a hang surfaces instead of blocking forever (founder datapoint: ~minutes
 *  on a 635 MB session file). */
export const DEFAULT_WAKE_TIMEOUT_MS = 180_000;
const WAKE_LARGE_FILE_BYTES = 200 * 1024 * 1024; // 200 MB
/** The wake prompt is no-preamble by default — raw answers, not essays (pin 5). */
const NO_PREAMBLE = "Answer directly and concisely, with no preamble. Question: ";

/**
 * Build the HEADLESS one-shot resume command. `claude -p --resume <token>`
 * prints the answer and EXITS — the wake target is the session FILE, so the
 * process goes back to cold with no lingering process (pin 2/3, mini-PRD A).
 * codex uses `codex exec resume` (adapter-honest; session-file size lags the host).
 */
export function buildWakeCommand(runtime: "claude" | "codex", token: string, question: string): { cmd: string; args: string[] } {
  const prompt = `${NO_PREAMBLE}${question}`;
  if (runtime === "codex") {
    return { cmd: "codex", args: ["exec", "resume", token, prompt] };
  }
  return { cmd: "claude", args: ["-p", "--resume", token, prompt] };
}

/** Default runner: execFile with a hard timeout. Resolving means the child
 *  exited (back-to-cold) — we never retain a handle. */
export const defaultWakeRunner: WakeRunner = (cmd, args, opts) =>
  new Promise((resolve) => {
    let launch = { command: cmd, prefix: [] as string[] };
    try {
      if (cmd === "codex" || cmd === "claude") launch = resolveWindowsProviderCommand(cmd, process.env);
    } catch (error) {
      resolve({ stdout: "", stderr: (error as Error).message, code: null, timedOut: false });
      return;
    }
    // A bounded native resume does not act as the calling managed runner.
    // Scrub a copy so the parent retains its authority and legacy hooks still work.
    const env = { ...process.env };
    if (env.OPENRIG_RUN_ID !== undefined) {
      delete env.OPENRIG_RUN_ID;
      delete env.OPENRIG_ACTIVITY_HOOK_TOKEN;
    }
    const child = execFile(launch.command, [...launch.prefix, ...args], { env, timeout: opts.timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { killed?: boolean; signal?: string }) | null;
      // Node marks the child killed when it stopped it: at this timeout, or when output passed maxBuffer. A child that
      // catches the stop can exit with any code (Claude Code exits 143), and one that exits 0 gives no error at all, so
      // the handle's own mark decides. The output-size stop always comes with its error code, and stays a failure.
      const timedOut = !!((e?.killed || child.killed) && e?.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
      resolve({
        stdout: stdout ?? "",
        stderr: stderr || (e?.syscall?.startsWith("spawn ") && e.code ? `${cmd}: ${e.code}` : ""),
        code: e ? (typeof e.code === "number" ? e.code : null) : 0,
        timedOut,
      });
    });
    // The question goes in as an argument and nothing is written to stdin. Left open, the pipe costs Claude Code a
    // 3 s wait ("no stdin data received in 3s") before it answers.
    child.stdin?.end();
  });

/** Default file locator for the size advisory: scan <Claude home>/projects/<cwd>/<token>.jsonl, where the Claude home is
 *  CLAUDE_CONFIG_DIR when this shell sets it, as it is for the wake's own `claude`, else ~/.claude. */
export function defaultWakeFileLocator(token: string): { path: string; sizeBytes: number } | null {
  const root = join(readPlatformEnv(process.env, "CLAUDE_CONFIG_DIR") || join(homedir(), ".claude"), "projects");
  if (!existsSync(root)) return null;
  try {
    for (const d of readdirSync(root, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const p = join(root, d.name, `${token}.jsonl`);
      if (existsSync(p)) return { path: p, sizeBytes: statSync(p).size };
    }
  } catch {
    /* best-effort advisory only */
  }
  return null;
}

/**
 * L3 — wake a session by its resume token, ask one (possibly batched) question,
 * capture the snapshot answer, and let the process go back to cold. EXECUTES —
 * the only level with runtime cost/side effects; it runs ONLY when explicitly
 * invoked (never an implicit escalation from a failed L1/L2 search). Bounded
 * timeout + large-file advisory — never a silent hang.
 */
export async function runWake(deps: WakeDeps, args: WakeArgs): Promise<WakeOutcome> {
  const timeoutMs = args.timeoutMs ?? DEFAULT_WAKE_TIMEOUT_MS;

  let advisory: string | undefined;
  const located = deps.fileLocator?.(args.token);
  if (located && located.sizeBytes > WAKE_LARGE_FILE_BYTES) {
    advisory = `Session file is large (${(located.sizeBytes / 1024 / 1024).toFixed(0)} MB); waking may take minutes — a large session file lags the host. If it hangs, retry with a longer timeout or a background wake.`;
  }

  const { cmd, args: cmdArgs } = buildWakeCommand(args.runtime, args.token, args.question);
  const res = await deps.runner(cmd, cmdArgs, { timeoutMs });

  if (res.timedOut) {
    const size = located ? ` The session file is ${formatSessionSize(located.sizeBytes)}.` : "";
    return {
      ran: true,
      timedOut: true,
      advisory,
      message: `Wake did not return within ${Math.round(timeoutMs / 1000)}s.${size} The session may be large or slow — retry with a longer --wake-timeout or a background wake. This is a bounded timeout, not a silent hang.`,
    };
  }

  // A non-zero exit is a FAILURE, not a successful empty answer — surface it
  // honestly (same doctrine as L1/L2 honest-degraded). Only exit 0 is an answer.
  if (res.code !== 0) {
    const detail = res.stderr.trim();
    return {
      ran: true,
      failed: true,
      code: res.code ?? undefined,
      advisory,
      message: `Wake failed (exit ${res.code ?? "unknown"})${detail ? `: ${detail}` : ""}. The token may be invalid/expired, the runtime binary missing, or auth required.`,
    };
  }

  return { ran: true, answer: res.stdout.trim(), advisory };
}

/** A session file's size as a person reads it: KB below a megabyte, else MB to one decimal. */
export function formatSessionSize(bytes: number): string {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** For a Claude wake that failed or timed out: when the seat declares a Claude home other than the one this wake ran
 *  with, say so, since a session kept in the seat's home isn't found from another one. The homes are compared as the
 *  paths `claude` uses: an unset caller is the default ~/.claude, and a trailing separator is the same place. Null when
 *  they match or the seat declares none. */
export function seatClaudeHomeNote(seat: { home: string | null; source: string } | null, callerHome: string | undefined): string | null {
  if (!seat?.home || resolvePath(seat.home) === resolvePath(callerHome || join(homedir(), ".claude"))) return null;
  return `This seat runs Claude with CLAUDE_CONFIG_DIR=${seat.home} (from ${seat.source}), and this wake ran with `
    + `${callerHome ? `CLAUDE_CONFIG_DIR=${callerHome}` : "the default Claude home"}, so a session kept in the seat's home isn't found `
    + `from here. To wake it there, run the same command with CLAUDE_CONFIG_DIR=${seat.home} set.`;
}
