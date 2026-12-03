/**
 * Slice 51-02 (L2 test-system) — the SHARED hermetic env-discipline helper.
 *
 * The safety keystone of the scenario runner: it makes it impossible for a test
 * to silently run against a live or shared daemon. Built ONCE here, imported by
 * two consumers — the scenario runner and the D-class hermetic-harness hardening
 * intake.
 *
 * This module currently provides the FAIL-CLOSED guard (proof item 4). The
 * scratch HOME/OPENRIG_HOME scaffold + forced-local daemon spawn + injected-clock
 * plumb-through layer on top of this guard (added as subsequent units).
 *
 * Doctrine: a helper that silently falls back to an ambient daemon reproduces the
 * exact D-class hazard this slice exists to kill. Detection is pure, synchronous
 * env inspection — it sends ZERO traffic — and on a foreign target it REFUSES with
 * a hard error NAMING the target. Never a degrade, never a fabrication.
 */

import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { writeWindowsNodeFixture } from "../../../../scripts/windows-node-fixture.mjs";
import { writeRuntimeStubs } from "../../../../test/stub-runtimes.js";
import { shellQuote } from "../../src/adapters/shell-quote.js";

/**
 * Inherited environment variables that redirect the CLI/daemon client at a
 * daemon TARGET the helper did not create. Presence of any of these in the
 * ambient environment is a foreign-daemon signal → hard refuse.
 *
 * Order is the detection order (first match wins), kept deterministic so the
 * refusal message is stable across runs.
 *
 * Provenance (verified at source, base 13e26355):
 * - OPENRIG_URL / RIGGED_URL   — client base URL (cli/src/client.ts:86, default http://127.0.0.1:7433)
 * - OPENRIG_HOST / RIGGED_HOST — client host override (cli/src/index.test.ts:24-31)
 * - OPENRIG_HOST_SELECTED      — host-selection env half; resolution order
 *     env OPENRIG_HOST_SELECTED > ~/.openrig/config.json (disk) > "local"
 *     (cli/src/host-selection.ts:7). The scratch-HOME layer covers the DISK half;
 *     this guard covers the ENV half — without it a persisted/env selection
 *     silently retargets a remote daemon BEFORE the scratch layer applies
 *     (the documented D-class third leak vector).
 * - OPENRIG_PORT / RIGGED_PORT — client port (cli/src/config-store.ts:343)
 */
export const DAEMON_TARGET_ENV_VARS = [
  "OPENRIG_URL",
  "RIGGED_URL",
  "OPENRIG_HOST",
  "RIGGED_HOST",
  "OPENRIG_HOST_SELECTED",
  "OPENRIG_PORT",
  "RIGGED_PORT",
] as const;

export type DaemonTargetEnvVar = (typeof DAEMON_TARGET_ENV_VARS)[number];

/** A detected foreign daemon target: the offending var name and its value. */
export interface ForeignDaemonTarget {
  name: DaemonTargetEnvVar;
  value: string;
}

/** Hard-refusal error thrown when the ambient env points at a foreign daemon. */
export class HermeticEnvError extends Error {
  readonly foreignTarget: ForeignDaemonTarget;
  constructor(target: ForeignDaemonTarget) {
    super(
      `hermetic env refused: ambient daemon target ${target.name}=${target.value} ` +
        `is present — the scenario runner will NOT run against a daemon it did not ` +
        `create (fail-closed; zero traffic sent). Unset ${target.name} or run under ` +
        `the hermetic scaffold, which spawns its own scenario-local daemon.`,
    );
    this.name = "HermeticEnvError";
    this.foreignTarget = target;
  }
}

type EnvLike = Record<string, string | undefined>;

/**
 * Inspect an environment for an inherited daemon-target var. Returns the FIRST
 * (in DAEMON_TARGET_ENV_VARS order) non-empty match, or null when clean.
 *
 * An exported-but-empty var (e.g. `OPENRIG_URL=`) does not point at a daemon and
 * is treated as absent. Pure and synchronous — no network, no side effects.
 */
export function detectForeignDaemonTarget(
  env: EnvLike = process.env,
): ForeignDaemonTarget | null {
  for (const name of DAEMON_TARGET_ENV_VARS) {
    const value = env[name];
    if (typeof value === "string" && value.length > 0) {
      return { name, value };
    }
  }
  return null;
}

/**
 * FAIL-CLOSED assertion: throw a named HermeticEnvError if the environment points
 * at a foreign daemon target. Call this BEFORE constructing/dialing any daemon —
 * it is the boundary the D-class census exists to enforce. Sends ZERO traffic.
 */
export function assertNoForeignDaemon(env: EnvLike = process.env): void {
  const foreign = detectForeignDaemonTarget(env);
  if (foreign) {
    throw new HermeticEnvError(foreign);
  }
}

/**
 * The A3-R3 injected-clock env var (OPR.0.5.1.1 items 6-8). The compaction-restore
 * bridge — a GENERAL production hook (real seats, real compactions) — reads it for a
 * deterministic timestamp, falling back to `new Date()` when ABSENT (absence = the
 * production state). A PRESENT clock var in a REAL seat silently FREEZES production
 * compaction-asset stamps: the temporal edition of the silent-retarget class this
 * slice's env-discipline exists to kill. So the hermetic guard hard-refuses an
 * ambient clock var it did NOT set itself (belt); the scaffold sets it ONLY via
 * `injectClockNow`. Named with TEST semantics on purpose — a `TEST` var visible in
 * production reads as obviously wrong.
 */
export const TEST_CLOCK_ENV_VARS = ["OPENRIG_TEST_CLOCK_NOW"] as const;

export type TestClockEnvVar = (typeof TEST_CLOCK_ENV_VARS)[number];

/** A detected ambient injected-clock var: the offending var name and its value. */
export interface AmbientClockHazard {
  name: TestClockEnvVar;
  value: string;
}

/** Hard-refusal error thrown when the ambient env carries an injected-clock var. */
export class AmbientClockHazardError extends Error {
  readonly hazard: AmbientClockHazard;
  constructor(hazard: AmbientClockHazard) {
    super(
      `hermetic env refused: ambient injected-clock ${hazard.name}=${hazard.value} is present — ` +
        `this var freezes compaction-asset timestamps and must NEVER leak into a real seat ` +
        `(temporal silent-retarget). The scaffold sets it only via injectClockNow; a pre-existing ` +
        `value is a leak. Fail-closed; zero traffic sent. Unset ${hazard.name}.`,
    );
    this.name = "AmbientClockHazardError";
    this.hazard = hazard;
  }
}

/**
 * Inspect an environment for an inherited injected-clock var. Returns the first
 * non-empty match, or null when clean. Empty (`OPENRIG_TEST_CLOCK_NOW=`) is absent.
 * Pure and synchronous — no network, no side effects.
 */
export function detectAmbientClockHazard(env: EnvLike = process.env): AmbientClockHazard | null {
  for (const name of TEST_CLOCK_ENV_VARS) {
    const value = env[name];
    if (typeof value === "string" && value.length > 0) {
      return { name, value };
    }
  }
  return null;
}

/**
 * FAIL-CLOSED assertion: throw AmbientClockHazardError if the environment already
 * carries an injected-clock var. The scaffold sets the clock ONLY via injectClockNow,
 * so a pre-existing value is a leak that would freeze production stamps. Sends ZERO
 * traffic.
 */
export function assertNoAmbientClock(env: EnvLike = process.env): void {
  const hazard = detectAmbientClockHazard(env);
  if (hazard) {
    throw new AmbientClockHazardError(hazard);
  }
}

/**
 * The tmux ATTACHMENT var (D5). A scenario `up` stands up REAL tmux seats; if the
 * scaffold does not own the server dir, those seats land on the OPERATOR's tmux
 * server — a live fleet-safety hazard (a kill-server from a seat reaps the whole
 * fleet, and a stray seat pollutes the operator's session list). `TMUX` present
 * means this process is INSIDE a tmux client: spawned children would inherit that
 * attachment and act on a server the helper did not create, which is the tmux
 * edition of the silent-retarget class. Its own hazard category so the refusal
 * message is accurate — distinct from a daemon target and from a clock leak.
 *
 * TMUX_TMPDIR is deliberately NOT a refusal trigger: it names a compatibility
 * directory rather than an active attachment. The scaffold replaces it and uses
 * an explicit private socket as the server identity.
 */
export const TMUX_ATTACHMENT_ENV_VARS = ["TMUX"] as const;

export type TmuxAttachmentEnvVar = (typeof TMUX_ATTACHMENT_ENV_VARS)[number];

/** A detected ambient tmux attachment: the offending var name and its value. */
export interface AmbientTmuxHazard {
  name: TmuxAttachmentEnvVar;
  value: string;
}

/** Hard-refusal error thrown when the ambient env is attached to a tmux server. */
export class AmbientTmuxHazardError extends Error {
  readonly hazard: AmbientTmuxHazard;
  constructor(hazard: AmbientTmuxHazard) {
    super(
      `hermetic env refused: ambient tmux attachment ${hazard.name}=${hazard.value} is present — ` +
        `scenario seats would land on a tmux SERVER the helper did not create (the operator's/fleet ` +
        `server), where a stray kill-server reaps live seats. The scaffold uses its own explicit ` +
        `private socket; an inherited attachment is a leak. Fail-closed; zero traffic sent, no ` +
        `scaffold created. Unset ${hazard.name} (run outside tmux, or via env -u ${hazard.name}).`,
    );
    this.name = "AmbientTmuxHazardError";
    this.hazard = hazard;
  }
}

/**
 * Inspect an environment for an inherited tmux attachment. Returns the first
 * non-empty match, or null when clean. Empty (`TMUX=`) is absent. Pure and
 * synchronous — no network, no side effects.
 */
export function detectAmbientTmuxHazard(env: EnvLike = process.env): AmbientTmuxHazard | null {
  for (const name of TMUX_ATTACHMENT_ENV_VARS) {
    const value = env[name];
    if (typeof value === "string" && value.length > 0) {
      return { name, value };
    }
  }
  return null;
}

/**
 * FAIL-CLOSED assertion: throw AmbientTmuxHazardError if the environment carries a
 * tmux attachment. Call before any scaffold/process side effect — scenario seats
 * must only ever reach a server the scaffold owns. Sends ZERO traffic.
 */
export function assertNoAmbientTmux(env: EnvLike = process.env): void {
  const hazard = detectAmbientTmuxHazard(env);
  if (hazard) {
    throw new AmbientTmuxHazardError(hazard);
  }
}

/**
 * Credential vars scrubbed from the child env alongside the daemon-target vars.
 * Not fail-closed triggers on their own (they carry no target address), but they
 * must never bleed into a scenario-local daemon's environment.
 */
const CREDENTIAL_ENV_VARS = ["OPENRIG_AUTH_BEARER_TOKEN", "RIGGED_AUTH_BEARER_TOKEN"] as const;

/** A per-run hermetic scaffold: scratch dirs + a clean child-process env + teardown. */
export interface HermeticScaffold {
  /** The scaffold root (a fresh temp dir); everything lives INSIDE it. */
  root: string;
  /** Scratch HOME (no real settings/policy/trust bleed in or out). */
  home: string;
  /** Scratch OPENRIG_HOME (operator state, incl. the host-selection config.json disk half). */
  openrigHome: string;
  /** Scratch state dir (the scenario-local daemon's db lives here). */
  stateDir: string;
  /**
   * A scaffold-owned compatibility directory exported as TMUX_TMPDIR. The
   * explicit tmuxSocketPath below is the server identity; this directory is not.
   */
  tmuxTmpDir: string;
  /** Explicit private tmux socket used by every scaffold child invocation. */
  tmuxSocketPath: string;
  /**
   * A CLEAN environment for child processes (the scenario-local daemon + `rig`
   * CLI invocations): the caller's env with daemon-target + credential vars
   * scrubbed and the scratch paths set. A distinct object — never the caller's
   * env nor `process.env`.
   */
  env: Record<string, string | undefined>;
  /** Remove the scaffold root. Idempotent. */
  cleanup(): void;
  /** A process may still be using the scaffold: every later cleanup() removes nothing and throws `cause`, and the
   *  test setup leaves it in place when the worker exits. */
  retain(cause: unknown): void;
}

export interface PrepareHermeticEnvOptions {
  /** Base environment to derive the clean child env from. Explicit provider roots are preserved; defaults to process.env. */
  baseEnv?: EnvLike;
  /** Owned inert terminal fixture only. Real Windows terminal servers require their own lifecycle harness. */
  nativeTmuxFixture?: string;
  /**
   * The A3-R3 injected clock. When set, the scaffold's child env carries
   * OPENRIG_TEST_CLOCK_NOW = this value (an ISO timestamp) so the compaction bridge
   * stamps deterministically; when omitted, the var stays UNSET and the bridge falls
   * back to real-time `new Date()` (production behavior). This is the ONLY sanctioned
   * way the var is set — a pre-existing one in baseEnv is refused as a leak.
   */
  injectClockNow?: string;
}

/**
 * Build a per-run hermetic scaffold. FAILS CLOSED FIRST: if the base env points at
 * a foreign daemon target, throws HermeticEnvError before creating any scaffold
 * (zero traffic, zero filesystem side effects). Otherwise creates scratch
 * HOME/OPENRIG_HOME/state dirs and returns a CLEAN child-process env with the
 * daemon-target + credential vars scrubbed and the scratch paths set.
 *
 * Does NOT mutate the caller's env object or process.env — the runner process
 * stays as it is; only spawned children receive the scrubbed scratch env. State
 * lives INSIDE the scaffold (the hermeticity lesson).
 *
 * The scratch OPENRIG_HOME covers the DISK half of the host-selection leak vector
 * (~/.openrig/config.json); the fail-closed guard covers the ENV half
 * (OPENRIG_HOST_SELECTED). Together the scaffold cannot silently retarget.
 */
export function prepareHermeticEnv(opts: PrepareHermeticEnvOptions = {}): HermeticScaffold {
  const baseEnv = opts.baseEnv ?? process.env;

  // Fail-closed BEFORE any filesystem side effect: a foreign daemon target OR a
  // leaked injected-clock var (temporal silent-retarget) both hard-refuse here.
  assertNoForeignDaemon(baseEnv);
  assertNoAmbientClock(baseEnv);
  // D5: an inherited tmux ATTACHMENT would put real scenario seats on the
  // operator's server. Refuse before any filesystem effect, like the others.
  assertNoAmbientTmux(baseEnv);

  if (process.platform === "win32" && opts.nativeTmuxFixture
    && (!isAbsolute(opts.nativeTmuxFixture) || !/\.exe$/i.test(opts.nativeTmuxFixture) || !lstatSync(opts.nativeTmuxFixture).isFile())) {
    throw new Error("Native terminal fixture must be an explicit regular .exe");
  }
  // Leave room for the per-home socket, including macOS's /private prefix.
  const root = mkdtempSync(join(tmpdir(), "o"));
  const home = join(root, "home");
  const openrigHome = join(root, "openrig-home");
  const stateDir = join(root, "state");
  // Keep both compatibility and explicit socket paths below sun_path's cap.
  const tmuxTmpDir = root;
  // Match native default resolution as well as the wrapper. The daemon now
  // passes its selected -S explicitly, which takes precedence over the wrapper.
  const tmuxServerDir = join(tmuxTmpDir, `tmux-${process.getuid?.() ?? 0}`);
  const tmuxSocketPath = join(tmuxServerDir, "default");
  const tmuxWrapperDir = join(root, "bin");
  const tmuxWrapperPath = join(tmuxWrapperDir, "tmux");
  for (const dir of [home, openrigHome, stateDir, tmuxTmpDir, tmuxServerDir, tmuxWrapperDir]) {
    mkdirSync(dir, { recursive: true });
  }
  // codex and claude resolve to stubs inside the scaffold, so a scenario daemon never runs the host's
  // real binaries (they can hang under a scratch HOME). Native Codex e2e tests use their own harness.
  const runtimeStubDir = writeRuntimeStubs(root);

  // Test-only command seam: every child `tmux` call gets one explicit private
  // socket. TMUX_TMPDIR remains for compatibility, but is never the selector.
  // POSIX execs directly; the native fixture adapter below pins its Node bridge.
  const originalPath = baseEnv.PATH ?? process.env.PATH ?? "";
  if (process.platform === "win32") {
    const fixture = opts.nativeTmuxFixture;
    writeWindowsNodeFixture(tmuxWrapperDir, "tmux", `import {spawnSync} from 'node:child_process';
const fixture=${JSON.stringify(fixture ?? null)};
if(!fixture){console.error('Native real-terminal scaffold unavailable; supply an owned inert terminal fixture');process.exit(1);}
const result=spawnSync(fixture,['-S',${JSON.stringify(tmuxSocketPath)},...process.argv.slice(2)],{env:{...process.env,PATH:${JSON.stringify(originalPath)}},stdio:'inherit',windowsHide:true});
if(result.error)throw result.error;process.exitCode=result.status??1;`);
  }
  writeFileSync(
    tmuxWrapperPath,
    `#!/bin/sh
PATH=${shellQuote(originalPath)}
export PATH
exec tmux -S ${shellQuote(tmuxSocketPath)} "$@"
`,
    { mode: 0o755 },
  );

  // Clean child env: copy, scrub every redirect/credential var, then set scratch paths.
  const env: Record<string, string | undefined> = { ...baseEnv };
  for (const name of DAEMON_TARGET_ENV_VARS) delete env[name];
  for (const name of CREDENTIAL_ENV_VARS) delete env[name];
  // The fixture owns one explicit socket; an ambient mode must not select an
  // additional server that ordinary scaffold cleanup would leave running.
  delete env.OPENRIG_TMUX_SERVER;
  delete env.RIGGED_TMUX_SERVER;
  // Inherited provider roots belong to the runner; explicit ones are test inputs.
  if (opts.baseEnv === undefined) {
    for (const name of ["CODEX_HOME", "CLAUDE_CONFIG_DIR"]) delete env[name];
  }
  delete env.OPENRIG_E2E_REAL_CODEX;
  // Scrub any injected-clock var (defense in depth behind the fail-closed guard) so
  // only an explicit injectClockNow can set it below — never an inherited value.
  for (const name of TEST_CLOCK_ENV_VARS) delete env[name];
  env.HOME = home;
  if (process.platform === "win32") {
    env.USERPROFILE = home;
    env.SystemRoot = baseEnv.SystemRoot ?? process.env.SystemRoot ?? "C:\\Windows";
    const temp = join(root, "tmp"); mkdirSync(temp);
    env.TMPDIR = temp; env.TEMP = temp; env.TMP = temp;
  }
  env.XDG_CONFIG_HOME = join(home, ".config");
  env.XDG_STATE_HOME = join(home, ".local", "state");
  env.XDG_DATA_HOME = join(home, ".local", "share");
  env.XDG_CACHE_HOME = join(home, ".cache");
  env.OPENRIG_HOME = openrigHome;
  // D5 compatibility half: replace inherited TMUX_TMPDIR. The wrapper's explicit
  // -S socket is the identity-bearing half, so a missing directory cannot make a
  // later invocation fall back to the operator's default server.
  env.TMUX_TMPDIR = tmuxTmpDir;
  env.PATH = [tmuxWrapperDir, runtimeStubDir, originalPath].filter(Boolean).join(delimiter);
  // Forced-local: never resolve/attach the shared fleet kernel.
  env.OPENRIG_NO_KERNEL = "1";
  // A3-R3 injected clock: the ONLY sanctioned way OPENRIG_TEST_CLOCK_NOW is set —
  // the scaffold's own value, never an inherited one. Omitted => unset => the bridge
  // stamps real-time (production behavior).
  if (opts.injectClockNow !== undefined) {
    env.OPENRIG_TEST_CLOCK_NOW = opts.injectClockNow;
  }

  const cleanup = () => {
    if (!existsSync(root)) return;
    if (existsSync(tmuxSocketPath)) {
      if (process.platform === "win32") throw new Error("Native terminal fixture left a socket marker; scratch evidence retained");
      const runPrivateTmux = (...args: string[]) => {
        try {
          return execFileSync("tmux", ["-S", tmuxSocketPath, ...args], {
            env: { ...env, PATH: originalPath } as NodeJS.ProcessEnv,
            stdio: ["ignore", "pipe", "ignore"],
            encoding: "utf8",
            timeout: 2_000,
          }).trim();
        } catch (error) {
          if (typeof (error as { status?: unknown }).status !== "number") throw error;
          return "";
        }
      };
      // An empty server may still answer display-message after list-panes fails.
      const privateProcesses = runPrivateTmux("list-panes", "-a", "-F", "#{pid} #{pane_pid}")
        || runPrivateTmux("display-message", "-p", "#{pid}");
      // Capture only this private server's process tree before signalling it.
      const owned = new Set(privateProcesses.split(/\s+/).filter(Boolean).map(Number));
      if (![...owned].every(pid => Number.isInteger(pid) && pid > 1)) {
        throw new Error("Private scenario process identity unavailable; scratch evidence retained");
      }
      if (owned.size > 0) {
        const tree = execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8", timeout: 2_000 })
          .trim().split("\n").map(line => line.trim().split(/\s+/).map(Number) as [number, number]);
        let added: boolean;
        do {
          added = false;
          for (const [pid, parent] of tree) {
            if (owned.has(parent) && !owned.has(pid)) { owned.add(pid); added = true; }
          }
        } while (added);
      }
      // The server can exit before this call, or acknowledge it before its
      // processes have exited. Wait for the captured PIDs in either case.
      runPrivateTmux("kill-server");
      const deadline = Date.now() + 2_000;
      const pause = new Int32Array(new SharedArrayBuffer(4));
      while ([...owned].some(pid => {
        try { process.kill(pid, 0); return true; }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
          throw error;
        }
      })) {
        if (Date.now() >= deadline) throw new Error("Private scenario processes did not exit; scratch evidence retained");
        Atomics.wait(pause, 0, 0, 10);
      }
    }
    rmSync(root, { recursive: true, force: true });
  };

  let cleanupFailure: { cause: unknown } | undefined;
  return {
    root,
    home,
    openrigHome,
    stateDir,
    tmuxTmpDir,
    tmuxSocketPath,
    env,
    retain(cause) {
      cleanupFailure ??= { cause };
      // The shared test setup's exit cleanup keeps a root registered here or carrying the marker. The registration
      // holds when nothing can be written (a full or read-only disk); the marker records why, for whoever finds it.
      const registry = process as unknown as Record<symbol, Set<string> | undefined>;
      (registry[Symbol.for("openrig.test.retained-roots")] ??= new Set()).add(root);
      try { writeFileSync(join(root, ".openrig-retained"), `${cause instanceof Error ? cause.message : cause}\n`); }
      catch (error) {
        const note = `Retention marker not written in ${root}: ${(error as Error).message}. ` +
          "This worker's cleanup still keeps the folder.";
        if (cause instanceof Error) cause.message += `\n${note}`;
        console.warn(note);
      }
    },
    cleanup() {
      // A later call cannot bypass failed process settlement just because the socket is gone.
      if (cleanupFailure) throw cleanupFailure.cause;
      try { cleanup(); }
      catch (cause) { cleanupFailure = { cause }; throw cause; }
    },
  };
}
