/**
 * Slice 51-02 (L2 test-system) — the forced-local scenario daemon lifecycle.
 *
 * The hermetic helper SPAWNS a real scenario-local daemon via the shipped `rig`
 * bin under the scrubbed scratch env, and the runner drives it with real
 * `rig … --json` subprocesses. This proves the env-discipline at a real process
 * boundary (a direct in-process method call would not be a transport proof) and
 * makes the assertions read exactly what a user/agent observes (product-is-truth).
 *
 * The `rig` bin is a SINGLE injectable seam (`rigBin`) so 51-04 container-mode can
 * point it at the container's installed `rig` without touching this host-mode
 * contract.
 */

import { execFile, execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, readlinkSync } from "node:fs";
import net from "node:net";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { processStartToken } from "../../../cli/src/daemon-start-lock.js";
import { DAEMON_START_COMMAND_TIMEOUT_MS, DAEMON_STOP_WAIT_MS } from "../../src/daemon-shutdown.js";
import { assertNoForeignDaemon, type HermeticScaffold } from "./hermetic-env.js";

export interface RigResult {
  stdout: string;
  stderr: string;
  code: number;
}

/** A running scenario-local daemon + how to read it + how to tear it down. */
export interface ScenarioDaemon {
  /** The ephemeral port the daemon is listening on. */
  port: number;
  /** http://127.0.0.1:<port> */
  baseUrl: string;
  /**
   * Environment for shipped read/write subprocesses: the scaffold's scrubbed
   * scratch env with OPENRIG_URL pointed at THIS daemon (the helper's own — not a
   * foreign target).
   */
  readEnv: Record<string, string | undefined>;
  /**
   * SIGTERM the scenario-local daemon (the `daemon: {op: sigterm}` verb) — kills
   * it via the shipped `rig daemon stop`; the scaffold is KEPT so a restart can
   * re-spawn through the same guarantees. Idempotent.
   */
  sigterm: () => Promise<void>;
  /**
   * Restart the scenario-local daemon (the `daemon: {op: restart}` verb) — ensures
   * it is down, then RE-SPAWNS on the same port/db/scratch env, i.e. through the
   * SAME forced-local/scratch/fail-closed guarantees (single owner, no second
   * lifecycle path). Distinct from a seat-level restart, which never touches it.
   */
  restart: () => Promise<void>;
  /** Stop the daemon (via the shipped `rig daemon stop`) and remove the scaffold. */
  stop: () => Promise<void>;
  /**
   * L6 STEP-0 — translate a HOST topology path to a path the daemon can read. Host-mode omits this
   * (identity: the daemon reads the host path directly). CONTAINER-mode implements it by staging the
   * topology's directory INTO the container and returning the in-container path, so `rig up` is never
   * handed a host-absolute path a container daemon cannot resolve ("Source not found").
   */
  stageTopology?: (hostTopologyPath: string) => Promise<string>;
}

export interface SpawnScenarioDaemonOptions {
  /** Path to the shipped `rig` bin (the single injectable invocation seam). */
  rigBin: string;
  /** Override the port (default: an ephemeral free port). */
  port?: number;
  /** Per-invocation timeout for `rig` subprocesses (ms). The start itself gets the product's own start budget. */
  timeoutMs?: number;
}

/**
 * Stop the daemon child a failed start left, when `rig daemon stop` couldn't: it acts only on a listener that answers
 * or times out, so a child that never listened stays. Signals only the child this scaffold's own start reservation
 * names, and only while its start token and pid namespace still read as the recorded ones. The child is gone only on
 * positive evidence: no such PID, or the PID now has another start token. A token that can't be read proves neither.
 * Returns why the child isn't confirmed gone, or undefined once it is.
 */
async function stopReservedChild(scaffold: HermeticScaffold): Promise<string | undefined> {
  const reservation = readFileSync(join(scaffold.openrigHome, "daemon-start.lock"), "utf8").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line)).find((record) => record.childPid !== undefined);
  const { childPid: pid, startToken, pidNamespace } = reservation ?? {};
  if (!Number.isSafeInteger(pid) || pid <= 1 || !startToken) return "no start reservation identifies its process; no signal sent";
  const ownNamespace = process.platform === "linux" ? readlinkSync("/proc/self/ns/pid") : "host";
  if (pidNamespace !== ownNamespace) return `PID ${pid} is numbered in another pid namespace; no signal sent`;
  const absent = () => {
    try { process.kill(pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  };
  const isChild = () => processStartToken(pid) === startToken;
  if (!isChild()) return absent() ? undefined : `PID ${pid} isn't shown to be the reserved child; no signal sent`;
  const gone = () => {
    if (absent()) return true;
    const token = processStartToken(pid);
    return token !== undefined && token !== startToken;
  };
  for (const [signal, waitMs] of [["SIGTERM", DAEMON_STOP_WAIT_MS], ["SIGKILL", 5_000]] as const) {
    if (gone()) return undefined;
    if (!isChild()) break; // unreadable now: nothing to signal on
    try { process.kill(pid, signal); } catch { /* confirmed below */ }
    for (const deadline = Date.now() + waitMs; !gone() && Date.now() < deadline;) await new Promise((r) => setTimeout(r, 50));
  }
  return gone() ? undefined : `child PID ${pid} is not confirmed to have exited`;
}

/** What this process knows is its own run's: the start command while it runs, and the daemon it brought up. */
export interface OwnedProcesses {
  launcher?: ChildProcess;
  daemon?: { pid: number; startToken: string };
}

const send = (pid: number, signal: NodeJS.Signals) => { try { process.kill(pid, signal); } catch { /* already gone */ } };

/**
 * Ends a start command that's still running, with what it has spawned. A daemon it hasn't recorded yet is found by
 * parentage, so each process is frozen before its children are listed: nothing is spawned behind the list. Each process
 * is identified when it's listed and signalled only while it still reads as that process: a child can exit between
 * the listing and the signal, and its PID can then belong to another process.
 * Returns one line for each process left frozen: stopped here, then unreadable, so neither killed nor shown to have ended.
 */
export function endStart(
  launcher: ChildProcess | undefined,
  identify: (pid: number) => string | undefined = processStartToken,
  signal: (pid: number, signal: NodeJS.Signals) => void = send,
): string[] {
  const left: string[] = [];
  if (!launcher?.pid || launcher.exitCode !== null || launcher.signalCode !== null) return left;
  // The launcher is this process's own child object, so it's trusted; every other process must read as it was listed.
  const tree: Array<{ pid: number; token: string | undefined; own?: boolean }> = [
    { pid: launcher.pid, token: identify(launcher.pid), own: true },
  ];
  const still = ({ pid, token, own }: { pid: number; token: string | undefined; own?: boolean }) =>
    own || (token !== undefined && identify(pid) === token);
  const confirmed: typeof tree = [];
  try {
    for (let i = 0; i < tree.length; i++) {
      // A process that no longer reads as listed is dropped with its whole branch: what's under it isn't this run's.
      if (!still(tree[i]!)) continue;
      confirmed.push(tree[i]!);
      signal(tree[i]!.pid, "SIGSTOP");
      for (const line of execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", timeout: 2_000 }).split("\n")) {
        const [pid, parent] = line.trim().split(/\s+/).map(Number);
        if (parent === tree[i]!.pid && pid) tree.push({ pid, token: identify(pid) });
      }
    }
  } catch { /* no ps: the start command itself is still ended */ }
  for (const each of confirmed.reverse()) {
    if (each.own) { signal(each.pid, "SIGKILL"); continue; }
    const state = identity(each.pid, each.token!, identify);
    if (state === "same") signal(each.pid, "SIGKILL");
    else if (state === "unknown") left.push(`PID ${each.pid}: stopped but not confirmed ended (its identity can't be read), so it wasn't killed`);
  }
  return left;
}

/** The child a start's reservation names, when it was recorded in this pid namespace. The CLI recorded its start token
 *  right after it spawned the child, so it names that instance, not whichever process holds the PID later. */
export interface Reservation { pid: number; startToken: string }
export function readReservation(openrigHome: string): Reservation | undefined {
  try {
    const { childPid: pid, startToken, pidNamespace } = readFileSync(join(openrigHome, "daemon-start.lock"), "utf8")
      .split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((record) => record.childPid !== undefined) ?? {};
    const ownNamespace = process.platform === "linux" ? readlinkSync("/proc/self/ns/pid") : "host";
    return Number.isSafeInteger(pid) && pid > 1 && startToken && pidNamespace === ownNamespace ? { pid, startToken } : undefined;
  } catch { return undefined; } // not there, or half written
}

/** Keeps the latest reservation the start command records, until the returned function is called. The reservation is
 *  gone once the start has finished, so what it names has to be taken while the start runs. */
export function watchReservation(openrigHome: string, into: { reservation?: Reservation }): () => void {
  const timer = setInterval(() => { into.reservation = readReservation(openrigHome) ?? into.reservation; }, 25);
  timer.unref();
  return () => clearInterval(timer);
}

/** Whether a process was started with `name=value` in its environment (`/proc` on Linux, `ps eww` elsewhere). A process
 *  that has only taken a recycled PID, or a port, can't carry the value a run put in its own start's environment. */
export function startedWith(pid: number, name: string, value: string): boolean {
  try {
    const entry = `${name}=${value}`;
    if (process.platform === "linux") return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(entry);
    return execFileSync("ps", ["eww", "-ww", "-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 3_000, stdio: ["ignore", "pipe", "ignore"] })
      .split(/\s+/).includes(entry);
  } catch { return false; }
}

/** The environment entry a run puts in its start command, which the daemon it starts inherits. */
export const RUN_MARKER = "OPENRIG_SCENARIO_RUN";

/** The daemon this start published. The reservation identified it while the start ran, so the token is the one the CLI
 *  recorded for it, never one read from whichever process holds the PID now. If the poll never caught the reservation
 *  (the CLI removes it when the start returns), the daemon is taken only if daemon.json's pid carries the marker this
 *  run put in its start's environment: provenance from the launch itself. The token is read then, while it's up. */
export function publishedDaemon(
  openrigHome: string,
  reserved: Reservation | undefined,
  marker?: string,
  carries: (pid: number, name: string, value: string) => boolean = startedWith,
  tokenOf: (pid: number) => string | undefined = processStartToken,
): OwnedProcesses["daemon"] {
  try {
    const { pid } = JSON.parse(readFileSync(join(openrigHome, "daemon.json"), "utf8"));
    if (reserved) return pid === reserved.pid ? { pid, startToken: reserved.startToken } : undefined;
    if (!marker || !Number.isSafeInteger(pid) || pid <= 1) return undefined;
    // The token is read before the marker is checked and must read the same after it: a token read only afterwards
    // could belong to a different process that took the PID while the marker was being read.
    const startToken = tokenOf(pid);
    if (!startToken || !carries(pid, RUN_MARKER, marker)) return undefined;
    return tokenOf(pid) === startToken ? { pid, startToken } : undefined;
  } catch { return undefined; }
}

/** Whether a `tmux kill-server` left no server on the socket: it ran and succeeded, or found no server to end. */
function serverEnded(result: ReturnType<typeof spawnSync>): boolean {
  if (result.error || result.signal) return false; // didn't start, timed out or was cut off: the server may still be up
  return result.status === 0 || /no server running|\(No such file or directory\)/i.test(String(result.stderr ?? ""));
}

/** What a recorded process's start token says about it now: it's still the recorded one, it's known to be gone or
 *  replaced (no such PID, or the PID has another token), or it can't be told because the token can't be read. */
function identity(pid: number, expected: string, identify: (pid: number) => string | undefined = processStartToken): "same" | "gone" | "unknown" {
  const token = identify(pid);
  if (token === expected) return "same";
  if (token !== undefined) return "gone";
  try { process.kill(pid, 0); return "unknown"; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? "gone" : "unknown"; }
}

/**
 * End a scenario daemon and its tmux server, with every agent in it, for a worker that's going away: a stopped run skips
 * afterAll, and both are detached, so nothing else ends them. Only processes shown to be this run's are signalled: a
 * recorded PID alone may belong to another process by now. The daemon is signalled first. The tmux kill is waited for,
 * briefly: the test setup removes the temp home, and the tmux socket in it, as soon as this returns.
 * Returns what isn't confirmed ended, one line each, empty once everything is. A process whose start token can't be
 * read is neither signalled nor taken as gone (an unreadable identity proves neither), and a launch whose daemon this
 * run never identified is named too. Removing the temp home then would delete the only record of a process that may
 * still run, so the caller keeps it. A process known to be gone, or replaced by another, needs nothing.
 */
export function reapScenarioDaemonReport(
  { openrigHome, tmuxSocketPath }: Pick<HermeticScaffold, "openrigHome" | "tmuxSocketPath">,
  { launcher, daemon }: OwnedProcesses,
  identify?: (pid: number) => string | undefined,
): string[] {
  const left = endStart(launcher, identify);
  if (daemon) {
    const state = identity(daemon.pid, daemon.startToken);
    if (state === "same") send(daemon.pid, "SIGTERM");
    else if (state === "unknown") left.push(`daemon PID ${daemon.pid}: its identity can't be read, so it wasn't signalled`);
  } else {
    // A launch whose daemon wasn't identified (the reservation poll missed it and no marker matched): daemon.json's pid
    // may still be this run's daemon. Only a missing file, or a pid confirmed absent, means nothing is left; a file that
    // can't be read or makes no sense, or a probe that fails any other way (EPERM means the process exists), can't tell.
    const file = join(openrigHome, "daemon.json");
    let raw: string | undefined;
    try { raw = readFileSync(file, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") left.push(`daemon.json: it can't be read (${(error as NodeJS.ErrnoException).code ?? "unreadable"}), so a daemon this run started may remain`);
    }
    if (raw !== undefined) {
      let pid: unknown;
      try { pid = JSON.parse(raw)?.pid; } catch { pid = undefined; }
      if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 1) {
        left.push("daemon.json: it names no usable pid, so a daemon this run started may remain");
      } else {
        try {
          process.kill(pid, 0);
          left.push(`daemon PID ${pid}: the start wasn't resolved to a process this run identified, so it wasn't signalled`);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") left.push(`daemon PID ${pid}: whether it runs can't be told (${(error as NodeJS.ErrnoException).code ?? "probe failed"}), so it wasn't signalled`);
        }
      }
    }
  }
  const reserved = readReservation(openrigHome);
  if (reserved) {
    const state = identity(reserved.pid, reserved.startToken);
    if (state === "same") send(reserved.pid, "SIGTERM");
    else if (state === "unknown") left.push(`reserved child PID ${reserved.pid}: its identity can't be read, so it wasn't signalled`);
  }
  if (existsSync(tmuxSocketPath) &&
    !serverEnded(spawnSync("tmux", ["-S", tmuxSocketPath, "kill-server"], { encoding: "utf8", stdio: ["ignore", "ignore", "pipe"], timeout: 2_000 }))) {
    left.push(`tmux server on ${tmuxSocketPath} isn't confirmed ended`);
  }
  return left;
}

/** Whether `reapScenarioDaemonReport` found everything ended. */
export const reapScenarioDaemon = (...args: Parameters<typeof reapScenarioDaemonReport>): boolean =>
  reapScenarioDaemonReport(...args).length === 0;

/** Reaps the daemon if this worker ends before stop(). Returns what stop() calls to let go. */
function reapOnWorkerEnd(scaffold: HermeticScaffold, owned: OwnedProcesses): () => void {
  // Where the tmux server isn't confirmed ended, the temp home stays: the test setup's remover keeps a retained root.
  const reap = () => {
    const left = reapScenarioDaemonReport(scaffold, owned);
    if (left.length) scaffold.retain(new Error(`not confirmed ended: ${left.join("; ")}; scratch evidence retained`));
  };
  const signals = (["SIGTERM", "SIGINT", "SIGHUP"] as const).map((signal) => {
    // Ahead of the test setup's handlers, which delete the temp home these read.
    const onSignal = () => { reap(); process.kill(process.pid, signal); };
    process.prependOnceListener(signal, onSignal);
    return () => process.removeListener(signal, onSignal);
  });
  process.prependOnceListener("exit", reap);
  return () => { process.removeListener("exit", reap); for (const remove of signals) remove(); };
}

/** Reserve an ephemeral free port on 127.0.0.1 (closed immediately; best-effort). */
export function findFreePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = net.createServer();
    srv.once("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => (port ? res(port) : rej(new Error("could not reserve a free port"))));
    });
  });
}

/** Invoke `node <rigBin> <args...>` with the given env. Never rejects — returns the exit code. */
export function runRig(
  args: string[],
  env: Record<string, string | undefined>,
  rigBin: string,
  timeoutMs = 30_000,
  onSpawn?: (child: ChildProcess) => void,
): Promise<RigResult> {
  // execFile replaces the environment wholesale — drop undefined values so a
  // scrubbed (deleted) var never leaks back in as the literal string "undefined".
  const cleanEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) cleanEnv[k] = v;
  return new Promise((resolve) => {
    const child = execFile(
      "node",
      [rigBin, ...args],
      { env: cleanEnv, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code =
          err && typeof (err as NodeJS.ErrnoException & { code?: number }).code === "number"
            ? ((err as unknown as { code: number }).code)
            : err
              ? 1
              : 0;
        resolve({ stdout: stdout ?? "", stderr: stderr ?? "", code });
      },
    );
    onSpawn?.(child);
  });
}

/**
 * Spawn a real forced-local scenario daemon under the hermetic scaffold. The
 * shipped `rig daemon start` waits for its own /healthz before returning, so a
 * zero exit means the daemon is accepting requests. Throws (fail-closed) if the
 * scaffold env still carries a foreign daemon target, or if start fails.
 *
 * A failure returns no handle, so the scaffold is released here. After a failed
 * start that means first stopping what it left running: `rig daemon stop`, then the
 * reserved child itself (stopReservedChild). If a daemon can't be confirmed gone,
 * the scaffold is retained: nothing removes it through cleanup() and the error says so.
 */
export async function spawnScenarioDaemon(
  scaffold: HermeticScaffold,
  opts: SpawnScenarioDaemonOptions,
): Promise<ScenarioDaemon> {
  const { rigBin, timeoutMs } = opts;
  // Release the scaffold and rethrow the failure that got us here, with anything left over noted on it.
  const abandon = (error: unknown, unconfirmed?: string): never => {
    let left: string | undefined;
    let retain = unconfirmed !== undefined;
    let cause = error;
    if (unconfirmed) {
      left = `the daemon is not confirmed stopped (${unconfirmed}). Its records are kept under ${scaffold.root}; ` +
        "remove that folder once the process is gone";
    } else {
      try { scaffold.cleanup(); }
      catch (cleanupError) {
        retain = true;
        cause = cleanupError;
        left = `scaffold cleanup failed: ${(cleanupError as Error).message}`;
      }
    }
    if (left && error instanceof Error) error.message += `\nAfter the failed start, ${left}.`;
    // After the note, so the marker in a retained scaffold carries it. A caller that cleans up whenever it got no
    // handle gets this same failure back, and nothing is removed.
    if (retain) scaffold.retain(cause);
    throw error;
  };

  let port: number;
  try {
    // Defense in depth: the scaffold env is already scrubbed, but never spawn
    // against a foreign target.
    assertNoForeignDaemon(scaffold.env);
    // The default seam is this checkout's built CLI. `npm test` and `npm run build -w packages/daemon`
    // build only the daemon, so name the missing build instead of surfacing a Node MODULE_NOT_FOUND.
    if (!existsSync(rigBin)) {
      throw new Error(
        `scenario-local daemon cannot start: the rig CLI is not built at ${rigBin}. ` +
          "Run `npm run build` at the repository root first (it builds every workspace).",
      );
    }
    port = opts.port ?? (await findFreePort());
  } catch (error) {
    return abandon(error); // nothing was started
  }
  const db = join(scaffold.stateDir, "scenario.db");

  // The single start path — reused by initial spawn AND by restart, so a restart
  // re-spawns through EXACTLY the same forced-local/scratch/fail-closed guarantees.
  // `rig daemon start` waits for its daemon's readiness for up to its own budget (DAEMON_START_COMMAND_TIMEOUT_MS, as the
  // TUI's start uses). Cutting it off at the per-invocation timeout reported a slow but healthy start as a failure, and
  // left its daemon child running.
  const owned: OwnedProcesses = {};
  const startProc = async () => {
    const seen: { reservation?: Reservation } = {};
    const marker = randomUUID();
    let unwatch = () => {};
    try {
      const start = await runRig(
        ["daemon", "start", "--port", String(port), "--db", db, "--no-kernel"],
        { ...scaffold.env, [RUN_MARKER]: marker },
        rigBin,
        DAEMON_START_COMMAND_TIMEOUT_MS,
        (child) => { owned.launcher = child; unwatch = watchReservation(scaffold.openrigHome, seen); },
      );
      if (start.code !== 0) {
        throw new Error(
          `scenario-local daemon failed to start (exit ${start.code}) on port ${port}: ${start.stderr || start.stdout}`,
        );
      }
    } finally { unwatch(); }
    owned.daemon = publishedDaemon(scaffold.openrigHome, seen.reservation, marker);
  };
  const baseUrl = `http://127.0.0.1:${port}`;
  const killProc = async () => {
    // `rig daemon stop` reads daemon.json under the scratch OPENRIG_HOME and
    // SIGTERMs the daemon. Best-effort (already-down is fine). Addressed to this
    // daemon's own URL: once a stop has removed daemon.json, the scrubbed env
    // would otherwise check the configured default, 127.0.0.1:7433, which can be
    // the machine's own daemon (#3631).
    await runRig(["daemon", "stop"], { ...scaffold.env, OPENRIG_URL: baseUrl }, rigBin, timeoutMs).catch(() => {});
  };

  const letGo = reapOnWorkerEnd(scaffold, owned);
  try {
    await startProc();
  } catch (error) {
    // A pending start exits nonzero and leaves its child running, recorded in daemon-start.lock. The CLI removes that
    // record, or daemon.json, only once it has seen the process gone.
    await killProc();
    const recorded = (name: string) => existsSync(join(scaffold.openrigHome, name));
    let unconfirmed: string | undefined;
    if (recorded("daemon.json")) unconfirmed = "daemon.json still records it";
    else if (recorded("daemon-start.lock")) {
      unconfirmed = await stopReservedChild(scaffold).catch((cause: Error) => `its identity couldn't be read: ${cause.message}`);
    }
    letGo();
    return abandon(error, unconfirmed);
  }

  const readEnv: Record<string, string | undefined> = { ...scaffold.env, OPENRIG_URL: baseUrl };

  return {
    port,
    baseUrl,
    readEnv,
    sigterm: killProc,
    restart: async () => {
      await killProc();
      await startProc();
    },
    stop: async () => {
      await killProc();
      scaffold.cleanup();
      letGo();
    },
  };
}
