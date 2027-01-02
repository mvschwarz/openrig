import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DAEMON_STOP_WAIT_MS } from "@openrig/daemon/daemon-shutdown";
import { shellWord } from "./cross-host-executor.js";
import {
  getDaemonStatus,
  ManagedStartError,
  startDaemon,
  statusGuardMessage,
  stopDaemon,
  type DaemonManager,
  type DaemonManagerLookup,
  type LifecycleDeps,
  type StartOptions,
  type StopReport,
} from "./daemon-lifecycle.js";
import {
  environmentFileHolds,
  PROBE_TIMEOUT_MS,
  ranWith,
  readEarlierHomeUnknown,
  readEarlierRegistration,
  readIsEnabled,
  SECRET_NAME,
  readLaunchctlPrint,
  readStartupRegistration,
  readSystemctlShow,
  renderEnvironmentFile,
  renderLaunchdPlist,
  renderStartupFile,
  renderSystemdUnit,
  startupEnvironmentFile,
  startupStatusLines,
  type ProbeRun,
  type StartupProbeDeps,
  type StartupRegistration,
} from "./daemon-startup.js";

// `rig daemon startup on|off`: make the OS manager (a systemd user unit on Linux, a launchd agent on macOS) the one owner
// of this home's daemon, and hand it back. The files are daemon-startup.ts's (the same unit or agent `--print` prints, plus
// the private environment file); the stop, start and readiness are daemon-lifecycle.ts's own. Seats keep running
// throughout: a daemon's stop leaves the tmux server up, and under systemd that server lives in a user scope of its own.

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const kindOf = (manager: "launchd" | "systemd") => (manager === "launchd" ? "launchd agent" : "systemd user unit");

// ── The managers ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** A systemd user unit as this home's daemon manager. Stop and restart don't wait for systemd's job: the caller waits for
 *  the daemon itself, within the daemon's own stop budget, as `rig daemon stop` does. */
export function systemdManager(exec: StartupProbeDeps["exec"], unit: string): DaemonManager {
  const run = async (args: string[], timeoutMs?: number): Promise<void> => {
    const result = await exec("systemctl", ["--user", ...args], timeoutMs ? { timeoutMs } : undefined);
    if (result.failure || result.code !== 0) throw new Error(`${ranWith(result, `systemctl --user ${args.join(" ")}`)}. See: systemctl --user status ${unit}`);
  };
  return {
    kind: "systemd",
    describe: `systemd user unit ${unit}`,
    afterStop: "it starts again at the next login (at boot, with linger), or now with rig daemon start",
    async mainPid() {
      const shown = await exec("systemctl", ["--user", "show", unit, "-p", "MainPID", "-p", "ActiveState"]);
      if (shown.failure || shown.code !== 0) return { unknown: ranWith(shown, "systemctl --user show") };
      const main = readSystemctlShow(shown.stdout).get("MainPID") ?? "";
      if (!/^\d+$/.test(main)) return { unknown: "systemctl --user show named no MainPID" };
      return Number(main) > 0 ? Number(main) : null;
    },
    start: () => run(["start", unit], 60_000),
    stop: () => run(["stop", "--no-block", unit]),
    restart: () => run(["restart", "--no-block", unit]),
  };
}

/** Whether `launchctl bootout` left the job unloaded: it did, or it wasn't loaded (3: No such process; 113: Could not find
 *  service). */
function bootedOut(run: ProbeRun): boolean {
  return !run.failure && (run.code === 0 || run.code === 3 || run.code === 113 || /No such process|Could not find service/i.test(`${run.stdout}\n${run.stderr}`));
}

/** A launchd agent in this user's GUI domain as this home's daemon manager. Stop is `bootout`, not a kill: under KeepAlive a
 *  stop whose shutdown runs past its budget exits 1, which launchd restarts; a booted-out agent stays in LaunchAgents and
 *  loads again at the next login. A job being booted out stays in the domain until its process exits, and bootstrap
 *  meanwhile answers "in progress" (or 5), so start retries for a few seconds. Its waits count elapsed time on a monotonic
 *  clock, so a step in the wall clock doesn't move them; tests pass their own. */
export function launchdManager(exec: StartupProbeDeps["exec"], uid: number, label: string, plist: string, wait: (ms: number) => Promise<void> = sleep,
  clock: () => number = () => performance.now()): DaemonManager {
  const domain = `gui/${uid}`;
  const target = `${domain}/${label}`;
  const print = async (timeoutMs?: number) => readLaunchctlPrint(await exec("launchctl", ["print", target], timeoutMs === undefined ? undefined : { timeoutMs }), target);
  const said = (run: ProbeRun) => `${run.stdout}\n${run.stderr}`;
  const start = async (): Promise<void> => {
    const deadline = clock() + 10_000;
    for (;;) {
      const loaded = await print();
      if (loaded.loaded === "unknown") throw new Error(`launchctl print ${target} couldn't be read (${loaded.reason})`);
      if (loaded.loaded === "yes" && loaded.pid) return;
      let result: ProbeRun;
      if (loaded.loaded === "yes") result = await exec("launchctl", ["kickstart", target], { timeoutMs: 30_000 });
      else {
        // A disabled label isn't loaded at all; `on` asked for it, so turn it on.
        await exec("launchctl", ["enable", target]);
        result = await exec("launchctl", ["bootstrap", domain, plist], { timeoutMs: 30_000 });
      }
      if (!result.failure && result.code === 0) return;
      const busy = result.code === 37 || /in progress/i.test(said(result)) || (result.code === 5 && loaded.loaded === "no");
      if (!busy || clock() >= deadline) {
        throw new Error(`${ranWith(result, loaded.loaded === "yes" ? `launchctl kickstart ${target}` : `launchctl bootstrap ${domain} ${plist}`)}. See: launchctl print ${target}`);
      }
      await wait(250);
    }
  };
  return {
    kind: "launchd",
    describe: `launchd agent ${label}`,
    afterStop: "it stays registered and starts again at the next login, or now with rig daemon start",
    async mainPid() {
      const loaded = await print();
      if (loaded.loaded === "unknown") return { unknown: loaded.reason ?? "launchctl print couldn't be read" };
      return loaded.loaded === "yes" && loaded.pid && /^\d+$/.test(loaded.pid) ? Number(loaded.pid) : null;
    },
    start,
    async stop() {
      const result = await exec("launchctl", ["bootout", target], { timeoutMs: 30_000 });
      if (bootedOut(result)) return;
      throw new Error(ranWith(result, `launchctl bootout ${target}`));
    },
    async restart() {
      const loaded = await print();
      if (loaded.loaded !== "yes") return start();
      // SIGTERM first, so the daemon runs its own shutdown and records its receipt (`kickstart -k` kills it without that). A
      // clean exit (0) isn't restarted under KeepAlive's SuccessfulExit false, so the start below brings up the new one; one
      // launchd restarted itself (an exit 1 past the shutdown budget) is left running. One still there after the budget is
      // killed and restarted with `kickstart -k`, as before.
      const old = loaded.pid;
      if (old) {
        const term = await exec("launchctl", ["kill", "SIGTERM", target], { timeoutMs: 30_000 });
        if (term.failure || term.code !== 0) throw new Error(`${ranWith(term, `launchctl kill SIGTERM ${target}`)}. See: launchctl print ${target}`);
        // The budget is time since the SIGTERM, the looks included: each look is bounded by what's left of it, so a print that's
        // slow or times out can't stretch the wait past the budget and one look.
        const deadline = clock() + DAEMON_STOP_WAIT_MS;
        for (;;) {
          const now = await print(Math.max(1, Math.min(PROBE_TIMEOUT_MS, deadline - clock())));
          // An answer that can't be read proves nothing either way: the daemon may have exited 0, which launchd doesn't
          // start again, or still be shutting down. So it counts as still there, and kickstart -k at the budget starts it.
          const unread = now.loaded === "unknown" ? now.reason ?? "launchctl print couldn't be read" : undefined;
          if (!unread && (now.loaded === "no" || now.pid !== old)) break;
          if (clock() >= deadline) {
            const killed = await exec("launchctl", ["kickstart", "-k", target], { timeoutMs: 30_000 });
            if (killed.failure || killed.code !== 0) {
              const down = unread ? ` After SIGTERM, launchctl print ${target} couldn't be read (${unread}), so the daemon may have stopped: start it with rig daemon start.` : "";
              throw new Error(`${ranWith(killed, `launchctl kickstart -k ${target}`)}.${down} See: launchctl print ${target}`);
            }
            return;
          }
          await wait(Math.min(250, deadline - clock()));
        }
      }
      return start();
    },
  };
}

function managerFor(registration: StartupRegistration, probe: Pick<StartupProbeDeps, "exec" | "uid" | "userHome">): DaemonManager | undefined {
  if (!registration.registered || !registration.name || !registration.manager) return undefined;
  if (registration.manager === "systemd") return systemdManager(probe.exec, registration.name);
  if (probe.uid === undefined) return undefined;
  const plist = registration.file?.endsWith(".plist") ? registration.file : path.join(probe.userHome, "Library", "LaunchAgents", `${registration.name}.plist`);
  return launchdManager(probe.exec, probe.uid, registration.name, plist);
}

/** Who starts this home's daemon, from the same read `rig daemon status` makes. Only a registration that starts at login
 *  and matches this install is `on`: a start goes through it. */
export function managerLookup(registration: StartupRegistration, probe: Pick<StartupProbeDeps, "exec" | "uid" | "userHome">): DaemonManagerLookup {
  if (!registration.manager || !registration.registered) return { state: "none" };
  const manager = managerFor(registration, probe);
  if (registration.startsAtLogin === "unknown") return { state: "unknown", reason: registration.reason ?? "it couldn't be read", ...(manager ? { manager } : {}) };
  if (!manager) return { state: "unknown", reason: "this shell has no user id to ask launchd with" };
  if (registration.matches?.verdict === "no") return { state: "mismatch", manager, differences: registration.matches.differences };
  if (registration.startsAtLogin === "no") return { state: "off", manager, reason: registration.reason ?? "it doesn't start at login" };
  if (registration.matches?.verdict !== "yes") {
    return { state: "unknown", reason: `whether it matches this install couldn't be read (${registration.matches?.reason ?? "its file wasn't read"})`, manager };
  }
  return { state: "on", manager };
}

export async function lookupDaemonManager(probe: StartupProbeDeps): Promise<DaemonManagerLookup> {
  return managerLookup(await readStartupRegistration(probe), probe);
}

/** Why the manager can't take this home's daemon from this shell, or undefined when it can: asked before anything stops. */
async function managerUnreachable(probe: StartupProbeDeps): Promise<string | undefined> {
  if (probe.platform === "linux") {
    const run = await probe.exec("systemctl", ["--user", "show", "-p", "Version"]);
    if (!run.failure && run.code === 0 && /^Version=/m.test(run.stdout)) return undefined;
    return `the systemd user manager can't be reached from this shell (${ranWith(run, "systemctl --user show")}). Run it from a login shell of this user, where XDG_RUNTIME_DIR is set`;
  }
  if (probe.uid === undefined) return "this shell has no user id to ask launchd with";
  const run = await probe.exec("launchctl", ["print", `gui/${probe.uid}`]);
  if (!run.failure && run.code === 0) return undefined;
  return `launchd has no desktop session for this user (gui/${probe.uid}): ${ranWith(run, "launchctl print")}. Log in to this Mac's desktop, then run it again`;
}

// ── Files ────────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface StartupFiles {
  /** Whole-file text, or null when it isn't there. */
  read(file: string): string | null;
  /** Writes the whole file with this mode, replacing any earlier one in one step. */
  write(file: string, content: string, mode: number): void;
  remove(file: string): void;
  mkdirp(dir: string): void;
}

export function realStartupFiles(): StartupFiles {
  return {
    read: (file) => { try { return fs.readFileSync(file, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; } },
    write: (file, content, mode) => {
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        fs.writeFileSync(temporary, content, { encoding: "utf8", flag: "wx", mode });
        fs.chmodSync(temporary, mode); // the umask can only narrow the create mode; this makes it exact
        fs.renameSync(temporary, file);
      } finally {
        try { fs.unlinkSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
    },
    remove: (file) => { try { fs.unlinkSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } },
    mkdirp: (dir) => { fs.mkdirSync(dir, { recursive: true }); },
  };
}

// ── on and off ───────────────────────────────────────────────────────────────────────────────────────────────────────

export interface StartupControlDeps {
  /** The registration reads and the manager's commands, with this install (and its private environment). */
  probe: StartupProbeDeps;
  /** The daemon's own stop, start and status, with `daemonManager` reading the same registration. */
  lifecycle: LifecycleDeps;
  /** What a `rig daemon start` with no flags would start with (this home's config). */
  startOptions: StartOptions;
  files: StartupFiles;
  xdgConfigHome: string | undefined;
  now: () => Date;
  out: (line: string) => void;
  err: (line: string) => void;
}

function words(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** After a stop that failed and a status that doesn't read running: whether the manager behind `registration` runs no
 *  daemon now, by its own read (true), or what it runs. A stale daemon.json names the daemon that was stopped, and the
 *  manager may already run another (a restart after a failure), so that record alone doesn't confirm the stop. */
async function managerRunsNone(registration: StartupRegistration | undefined, probe: Pick<StartupProbeDeps, "exec" | "uid" | "userHome">): Promise<true | string> {
  if (!registration?.registered) return true;
  const manager = managerFor(registration, probe);
  if (!manager) return `whether the ${kindOf(registration.manager ?? "launchd")} ${registration.name} runs a daemon now couldn't be read (this shell has no user id to ask launchd with)`;
  const now = await manager.mainPid().catch((error: unknown) => ({ unknown: words(error) }));
  if (now === null) return true;
  return typeof now === "number" ? `the ${manager.describe} runs pid ${now} now` : `whether the ${manager.describe} runs a daemon now couldn't be read (${now.unknown})`;
}

/** The names left out of the recorded environment, by why. */
function leftOutLines(leftOut: Array<{ name: string; why: string }>): string[] {
  const byWhy = new Map<string, string[]>();
  for (const { name, why } of leftOut) byWhy.set(why, [...(byWhy.get(why) ?? []), name]);
  return [...byWhy].map(([why, names]) => `  Left out (${why}): ${names.join(", ")}`);
}

async function runOrThrow(exec: StartupProbeDeps["exec"], file: string, args: string[]): Promise<void> {
  const run = await exec(file, args, { timeoutMs: 30_000 });
  if (run.failure || run.code !== 0) throw new Error(ranWith(run, `${file} ${args.join(" ")}`));
}

/** Waits until launchd no longer has the label loaded (a booted-out job stays until its process exits). */
async function launchdUnloaded(exec: StartupProbeDeps["exec"], target: string, waitMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const loaded = readLaunchctlPrint(await exec("launchctl", ["print", target]), target);
    if (loaded.loaded === "no") return true;
    if (Date.now() >= deadline) return false;
    await sleep(250);
  }
}

/** Whether a failed `disable --now` still left the unit gone and stopped. For a linked unit that's already stopped,
 *  systemd removes its links, reloads, then has no unit to stop (exit 5, "not loaded"). Only the manager's own reads
 *  settle it: nothing enabled under the name, and no process running. */
async function removedWhileStopped(exec: StartupProbeDeps["exec"], unit: string, disabled: ProbeRun): Promise<boolean> {
  if (disabled.failure || disabled.code !== 5 || !disabled.stderr.includes(`Unit ${unit} not loaded`)) return false;
  if (readIsEnabled(await exec("systemctl", ["--user", "is-enabled", unit])).state !== "not-found") return false;
  const shown = await exec("systemctl", ["--user", "show", unit, "-p", "ActiveState", "-p", "MainPID"]);
  if (shown.failure || shown.code !== 0) return false;
  const properties = readSystemctlShow(shown.stdout);
  return /^(inactive|failed)$/.test(properties.get("ActiveState") ?? "") && properties.get("MainPID") === "0";
}

/** Turns off a registration under the fixed name the earlier samples used, for this home, so it doesn't also start the
 *  daemon at login. Its file is the person's: it stays. Throws with what's left when launchd still has it loaded or a step
 *  failed: disabling future loads doesn't unload a job that's loaded now. */
async function turnOffEarlier(ctx: Pick<StartupControlDeps, "probe" | "out">, earlier: StartupRegistration): Promise<void> {
  const { exec } = ctx.probe;
  if (earlier.manager === "systemd") {
    const args = ["--user", "disable", "--now", earlier.name!];
    const disabled = await exec("systemctl", args, { timeoutMs: 30_000 });
    if ((disabled.failure || disabled.code !== 0) && !(await removedWhileStopped(exec, earlier.name!, disabled))) {
      throw new Error(ranWith(disabled, `systemctl ${args.join(" ")}`));
    }
  } else {
    const target = `gui/${ctx.probe.uid}/${earlier.name}`;
    const bootout = await exec("launchctl", ["bootout", target], { timeoutMs: 30_000 });
    const unloaded = await launchdUnloaded(exec, target);
    // Disabled even when it's still loaded, so it doesn't load again at the next login.
    const disable = await exec("launchctl", ["disable", target], { timeoutMs: 30_000 });
    const disabled = !disable.failure && disable.code === 0;
    if (!unloaded || !disabled) {
      const what = [
        ...(unloaded ? [] : [`launchd still has it loaded after ${bootedOut(bootout) ? "launchctl bootout" : ranWith(bootout, `launchctl bootout ${target}`)}`]),
        ...(disabled ? [] : [ranWith(disable, `launchctl disable ${target}`)]),
      ];
      throw new Error(`the launchd agent ${earlier.name} (the name the earlier samples used) isn't fully turned off: ${what.join("; ")}${disabled ? ". It's disabled, so it doesn't load at the next login" : ""}. To finish: ${[...(unloaded ? [] : [`launchctl bootout ${target}`]), ...(disabled ? [] : [`launchctl disable ${target}`])].join(", then ")}`);
    }
  }
  ctx.out(`Turned off the ${kindOf(earlier.manager!)} ${earlier.name} (the name the earlier samples used), so it doesn't also start this home's daemon at login. Its file stays${earlier.file ? ` at ${earlier.file}` : ""}; you can delete it.`);
}

/** `rig daemon startup on`: register this home's daemon with the OS manager and hand the running daemon to it. Returns
 *  whether it's on and the daemon runs under it. */
export async function turnStartupOn(ctx: StartupControlDeps): Promise<boolean> {
  const { probe, files } = ctx;
  const install = probe.install;
  if (probe.platform !== "linux" && probe.platform !== "darwin") {
    ctx.err(`rig daemon startup on registers a systemd user unit (Linux) or a launchd agent (macOS); this system is ${probe.platform}. Start the daemon with rig daemon start.`);
    return false;
  }
  const placed = renderStartupFile(install, { platform: probe.platform, userHome: probe.userHome, uid: probe.uid, user: probe.user, xdgConfigHome: ctx.xdgConfigHome, homeExists: true });
  const kind = kindOf(placed.manager);
  const envFile = startupEnvironmentFile(install.home);
  let content: string;
  try {
    content = placed.manager === "systemd"
      ? renderSystemdUnit(install, placed.name, { environmentFile: envFile })
      : renderLaunchdPlist(install, placed.name, probe.userHome, { environmentFile: envFile });
  } catch (error) {
    ctx.err(`Nothing changed: ${words(error)}`);
    return false;
  }
  const unreachable = await managerUnreachable(probe);
  if (unreachable) {
    ctx.err(`Nothing changed: ${unreachable}.`);
    return false;
  }

  // What's there now: the registration, and the daemon that runs.
  const before = await readStartupRegistration(probe);
  const status = await getDaemonStatus(ctx.lifecycle);
  if (status.state === "unverified") {
    const guard = statusGuardMessage(status);
    ctx.err(`Nothing changed: ${guard.fact} ${guard.action}`);
    return false;
  }
  const ours = before.registered && !before.earlierName && before.name === placed.name;
  const runningPid = status.state === "running" ? status.pid : undefined;
  const runsUnderIt = ours && runningPid !== undefined && before.nowPid === runningPid;
  const previous = { unit: files.read(placed.path), env: files.read(envFile) };
  const unchanged = ours && before.startsAtLogin === "yes" && previous.unit === content && previous.env !== null && environmentFileHolds(previous.env, install.privateEnv);
  if (unchanged && runsUnderIt) {
    ctx.out(`Already on: the ${kind} ${placed.name} starts this home's daemon at login and runs it now (pid ${runningPid}), with this install and this shell's environment. Nothing changed.`);
    for (const line of startupStatusLines(await readStartupRegistration(probe), probe.user, { pid: runningPid })) ctx.out(line);
    const unknownHome = await readEarlierHomeUnknown(probe);
    if (unknownHome) ctx.out(homeUnknownWords(unknownHome, probe));
    return true;
  }

  // Stop the daemon that runs now, through whoever runs it, with its shutdown receipt. Its seats keep running.
  let wasRunning = false;
  if (status.state === "running") {
    const report: StopReport = {};
    try {
      await stopDaemon(ctx.lifecycle, report);
      ctx.out(`Stopped the daemon${runningPid ? ` (pid ${runningPid})` : ""}${report.through ? ` through the ${report.through}` : report.warning ? "" : ", which was started by hand"}; the seats keep running.`);
      if (report.warning) ctx.err(`Warning: ${report.warning}`);
    } catch (error) {
      const after = await getDaemonStatus(ctx.lifecycle);
      const managerNow = after.state === "running" || after.state === "unverified" ? undefined : await managerRunsNone(before, probe);
      if (managerNow !== true) {
        ctx.err(`Nothing changed: the daemon that runs now didn't stop${managerNow ? ` (${managerNow})` : ""}. ${words(error)}`);
        return false;
      }
      ctx.err(`The daemon stopped, but its stop isn't confirmed clean: ${words(error)}`);
    }
    wasRunning = true;
  }

  // Back to `rig daemon start`'s own start when the registration can't be made, so the person still has a daemon.
  // `left`: the registration read back, when one that starts at login (or may) is still there beside that daemon.
  const startByHand = async (why: string, left?: StartupRegistration): Promise<false> => {
    ctx.err(`Couldn't turn it on: ${why}`);
    if (!wasRunning) return false;
    try {
      const started = await startDaemon({ ...ctx.startOptions, byHand: true }, ctx.lifecycle);
      ctx.err(`Started the daemon by hand again, as rig daemon start does (pid ${started.pid}).`);
      if (left && (left.startsAtLogin === "yes" || left.startsAtLogin === "unknown")) {
        ctx.err(`${registrationWords(left)}, beside this daemon: ${left.startsAtLogin === "yes" ? "it" : "if one does, it"} starts a daemon at the next login. rig daemon startup off removes it.`);
      }
    } catch (error) {
      ctx.err(`Starting it by hand failed too: ${words(error)}`);
    }
    return false;
  };

  try {
    const earlier = await readEarlierRegistration(probe);
    if (earlier) await turnOffEarlier(ctx, earlier);
  } catch (error) {
    return startByHand(`the registration under the earlier samples' name couldn't be turned off (${words(error)}). Nothing was written.`);
  }

  // The private environment first (0600), then the unit or agent (0644), then the manager reads them.
  const recordedAt = ctx.now().toISOString();
  try {
    files.mkdirp(path.dirname(envFile));
    files.write(envFile, renderEnvironmentFile(install.privateEnv, recordedAt), 0o600);
    files.mkdirp(path.dirname(placed.path));
    files.write(placed.path, content, 0o644);
    if (placed.manager === "systemd") {
      await runOrThrow(probe.exec, "systemctl", ["--user", "daemon-reload"]);
      await runOrThrow(probe.exec, "systemctl", ["--user", "enable", placed.name]);
    } else {
      // launchd keeps the plist it loaded: unload the old definition so the start loads this one.
      const target = `gui/${probe.uid}/${placed.name}`;
      if (readLaunchctlPrint(await probe.exec("launchctl", ["print", target]), target).loaded === "yes") {
        await probe.exec("launchctl", ["bootout", target], { timeoutMs: 30_000 });
        if (!(await launchdUnloaded(probe.exec, target))) throw new Error(`launchd still has ${placed.name} loaded after bootout`);
      }
      await runOrThrow(probe.exec, "launchctl", ["enable", target]);
    }
  } catch (error) {
    // Put back what was there, so a half-written registration doesn't start anything at login.
    const back = await putBack(ctx, placed, envFile, previous, before);
    return startByHand(`${words(error)}. ${back.words}`, back.after);
  }

  const manager = placed.manager === "systemd" ? systemdManager(probe.exec, placed.name) : launchdManager(probe.exec, probe.uid!, placed.name, placed.path);
  let started: Awaited<ReturnType<typeof startDaemon>>;
  try {
    started = await startDaemon({ ...ctx.startOptions, through: manager }, ctx.lifecycle);
  } catch (error) {
    if (error instanceof ManagedStartError && error.stage === "manager") {
      return startByHand(`the ${kind} ${placed.name} is written and turned on, but the manager didn't start it: ${error.message}. It starts at the next login; rig daemon startup off removes it.`);
    }
    ctx.err(`The ${kind} ${placed.name} is on, but its daemon didn't start: ${words(error)}`);
    ctx.err(`Check it with rig daemon status. rig daemon startup off hands the daemon back to rig daemon start.`);
    return false;
  }

  const after = await readStartupRegistration(probe);
  const atBoot = after.linger?.verdict === "yes" ? " and at boot" : "";
  // startDaemon ran it by hand when the manager couldn't be asked whether it runs the daemon (it said why): the registration is on,
  // but the daemon running now isn't the manager's, so this is said as the partial outcome it is, never as "On".
  const managed = started.managedBy !== undefined;
  if (managed) ctx.out(`On: the ${kind} ${placed.name} starts this home's daemon at login${atBoot}, starts it again after a crash, and runs it now (pid ${started.pid}). rig daemon start, stop and restart go through it.`);
  else ctx.err(`Partly on: the ${kind} ${placed.name} is written and turned on, so it starts this home's daemon at login${atBoot}, but the daemon running now (pid ${started.pid}) was started by hand, not by it, so it won't come back after a crash. rig daemon restart hands it to the ${kind} once rig daemon status shows the manager answering.`);
  const secrets = install.privateEnv.map(([name]) => name).filter((name) => SECRET_NAME.test(name));
  ctx.out(`  Recorded this shell's environment for it: ${install.privateEnv.length} more variables in ${envFile} (private, 0600)${secrets.length ? `, among them ${secrets.join(", ")}` : ""}. To change it later, run rig daemon startup on again from the shell it should have.`);
  for (const line of leftOutLines(install.leftOut)) ctx.out(line);
  for (const line of startupStatusLines(after, probe.user, { pid: started.pid })) ctx.out(line);
  const unknownHome = await readEarlierHomeUnknown(probe);
  if (unknownHome) ctx.out(homeUnknownWords(unknownHome, probe));
  return managed;
}

/** `rig daemon startup off`: unload and remove this home's registration. A daemon the manager ran is stopped through it and
 *  started again as `rig daemon start` does, so it keeps running; one started by hand keeps running as it is. */
export async function turnStartupOff(ctx: StartupControlDeps): Promise<boolean> {
  const { probe, files } = ctx;
  const install = probe.install;
  if (probe.platform !== "linux" && probe.platform !== "darwin") {
    ctx.err(`rig daemon startup off removes a systemd user unit (Linux) or a launchd agent (macOS); this system is ${probe.platform}, where there's none.`);
    return false;
  }
  const placed = renderStartupFile(install, { platform: probe.platform, userHome: probe.userHome, uid: probe.uid, user: probe.user, xdgConfigHome: ctx.xdgConfigHome, homeExists: true });
  const kind = kindOf(placed.manager);
  const envFile = startupEnvironmentFile(install.home);
  const registration = await readStartupRegistration(probe);
  const ours = registration.registered && !registration.earlierName ? registration : undefined;
  if (registration.startsAtLogin === "unknown") {
    // Removing or unloading a registration whose effect can't be read could stop a running daemon or another home's setup, so it
    // stays; the person learns what was kept, where the same read shows, and the manager's own read to look at.
    const name = registration.name ?? placed.name;
    const look = placed.manager === "launchd" ? `launchctl print gui/${probe.uid ?? "$(id -u)"}/${name}` : `systemctl --user show ${name}`;
    ctx.err(`Nothing changed: whether a ${kind} starts this home's daemon couldn't be read (${registration.reason}). Startup wasn't turned off: the ${kind} ${name} and any daemon running now are as they were. rig daemon status shows the same read; ${look} shows what the manager has for it. Once that answers, run rig daemon startup off again.`);
    return false;
  }
  const earlier = await readEarlierRegistration(probe);
  const strayFiles = [placed.path, envFile].filter((file) => files.read(file) !== null);
  if (!ours && !earlier && strayFiles.length === 0) {
    ctx.out(`Already off: no ${kind} starts this home's daemon. Nothing changed.`);
    return true;
  }
  const unreachable = await managerUnreachable(probe);
  if (unreachable) {
    ctx.err(`Nothing changed: ${unreachable}.`);
    return false;
  }
  // Whether the manager runs a daemon now couldn't be read: removing the registration could stop that daemon untracked
  // (launchd's bootout) or leave it running with no unit (systemd), so nothing is removed, as when its stop can't be confirmed.
  const runUnread = [ours, earlier].find((found) => found?.now?.startsWith("unknown"));
  if (runUnread) {
    ctx.err(`Nothing was removed: whether the ${kind} ${runUnread.name} runs a daemon now couldn't be read (${runUnread.now!.replace(/^unknown \((.*)\)$/, "$1")}). Check it with rig daemon status, then run rig daemon startup off again.`);
    return false;
  }

  const status = await getDaemonStatus(ctx.lifecycle);
  const runningPid = status.state === "running" ? status.pid : undefined;
  // The daemon the manager runs now, by the manager's own read, whatever this shell's health read says: removing the
  // registration would stop it (bootout) or leave it running with no owner (disable), so it's stopped through the manager
  // first, and handed back once it's gone.
  const owning = ours?.nowPid !== undefined ? ours : earlier?.nowPid !== undefined ? earlier : undefined;
  const managedPid = owning?.nowPid;
  let handBack = false;
  if (managedPid !== undefined && runningPid === managedPid) {
    const report: StopReport = {};
    try {
      await stopDaemon(ctx.lifecycle, report);
      ctx.out(`Stopped the daemon (pid ${runningPid})${report.through ? ` through the ${report.through}` : ""}; the seats keep running.`);
      if (report.warning) ctx.err(`Warning: ${report.warning}`);
    } catch (error) {
      const after = await getDaemonStatus(ctx.lifecycle);
      const managerNow = after.state === "running" || after.state === "unverified" ? undefined : await managerRunsNone(owning, probe);
      if (managerNow !== true) {
        ctx.err(`Nothing changed: the daemon the manager runs didn't stop${managerNow ? ` (${managerNow})` : ""}. ${words(error)}`);
        return false;
      }
      ctx.err(`The daemon stopped, but its stop isn't confirmed clean: ${words(error)}`);
    }
    handBack = true;
  } else if (managedPid !== undefined) {
    // This shell couldn't confirm the manager's daemon answers (or another daemon, started by hand, does): its own
    // health checks can't judge this stop, so the manager's stop and the PID do.
    const manager = managerFor(owning!, probe);
    const seen = runningPid !== undefined ? `the daemon that answers is pid ${runningPid}, which it doesn't run`
      : `this shell couldn't confirm it answers (${statusGuardMessage(status).fact})`;
    const stopped = manager ? await stopThroughManager(ctx, manager, managedPid) : { unknown: "this shell has no user id to ask launchd with" };
    if (stopped !== "stopped") {
      ctx.err(`Nothing was removed: the ${kind} ${owning!.name} runs a daemon (pid ${managedPid}) and ${seen}; whether it stopped isn't known (${stopped.unknown}). Check it with rig daemon status, then run rig daemon startup off again.`);
      return false;
    }
    ctx.out(`Stopped the daemon the ${kind} ${owning!.name} ran (pid ${managedPid}) through it; ${seen}, so its shutdown wasn't checked. The seats keep running.`);
    // A daemon started by hand keeps running; otherwise the person gets one back.
    handBack = runningPid === undefined;
  }

  try {
    await unregister(ctx, placed, envFile, Boolean(ours), earlier);
  } catch (error) {
    ctx.err(`Couldn't remove the registration: ${words(error)}`);
    const left = await readStartupRegistration(probe);
    ctx.err(`${registrationWords(left)}.`);
    if (handBack) await startAgain(ctx, "it", left);
    return false;
  }
  const removed = strayFiles.length ? `; removed ${strayFiles.join(" and ")}` : "";
  ctx.out(`Off: no ${kind} starts this home's daemon now${removed}.`);
  if (handBack) {
    if (!(await startAgain(ctx, "the daemon"))) return false;
  } else if (runningPid !== undefined) {
    ctx.out(`The daemon that runs now (pid ${runningPid}) was started by hand, and keeps running.`);
  } else if (status.state === "unverified") {
    ctx.out(`Whether a daemon runs now couldn't be read (${statusGuardMessage(status).fact}). Check it with rig daemon status; if none runs, start it with rig daemon start.`);
  } else {
    ctx.out("The daemon isn't running; start it with rig daemon start.");
  }
  for (const line of startupStatusLines(await readStartupRegistration(probe), probe.user)) ctx.out(line);
  return true;
}

/** Stops the daemon the manager runs as `pid` through the manager, judged by that PID and the manager's own read, not by
 *  the daemon's health: for when this shell can't read that (a sandbox that can't see the PID either), or another daemon
 *  answers. "stopped" once the PID is gone, or the manager runs none; otherwise why that isn't known. */
async function stopThroughManager(ctx: StartupControlDeps, manager: DaemonManager, pid: number): Promise<"stopped" | { unknown: string }> {
  try { await manager.stop(); }
  catch (error) { return { unknown: `asking it to stop failed: ${words(error)}` }; }
  const wait = ctx.lifecycle.sleep ?? sleep;
  for (let waited = 0; ; waited += 250) {
    const liveness = ctx.lifecycle.processLiveness ? ctx.lifecycle.processLiveness(pid) : ctx.lifecycle.isProcessAlive(pid) ? "alive" : "dead";
    if (liveness === "dead") return "stopped";
    if (liveness === "unknown") {
      // This shell can't see the PID: the manager says whether it still runs it.
      const main = await manager.mainPid().catch((error: unknown) => ({ unknown: words(error) }));
      if (main === null) return "stopped";
      if (typeof main === "object") return { unknown: `this shell can't see pid ${pid}, and the ${manager.describe} couldn't be read (${main.unknown})` };
      if (main !== pid) return { unknown: `the ${manager.describe} runs pid ${main} now` };
    }
    if (waited >= DAEMON_STOP_WAIT_MS) return { unknown: `pid ${pid} was still there ${DAEMON_STOP_WAIT_MS / 1000}s after the ${manager.describe} was asked to stop it` };
    await wait(250);
  }
}

/** Unloads this home's registration and removes its file and the private environment file, then turns off one under the
 *  earlier samples' name: the part of `off` that leaves any daemon alone, which `rig destroy` uses too. `stopUnit` (destroy):
 *  systemd's disable also stops the unit, so a daemon it runs or is starting again doesn't outlive the state (launchd's
 *  bootout already stops its job). Throws at the first step that fails, with what it ran. */
async function unregister(ctx: Pick<StartupControlDeps, "probe" | "files" | "out">, placed: { manager: "launchd" | "systemd"; name: string; path: string },
  envFile: string, ours: boolean, earlier: StartupRegistration | undefined, stopUnit = false): Promise<void> {
  const { probe, files } = ctx;
  if (placed.manager === "systemd") {
    if (ours) {
      const args = ["--user", "disable", ...(stopUnit ? ["--now"] : []), placed.name];
      const disabled = await probe.exec("systemctl", args, { timeoutMs: 30_000 });
      if (disabled.failure || (disabled.code !== 0 && !/not loaded|does not exist|No such file/i.test(`${disabled.stdout}\n${disabled.stderr}`))) {
        throw new Error(ranWith(disabled, `systemctl ${args.join(" ")}`));
      }
    }
    files.remove(placed.path);
    files.remove(envFile);
    await runOrThrow(probe.exec, "systemctl", ["--user", "daemon-reload"]);
    await probe.exec("systemctl", ["--user", "reset-failed", placed.name]);
  } else {
    const target = `gui/${probe.uid}/${placed.name}`;
    const bootout = await probe.exec("launchctl", ["bootout", target], { timeoutMs: 30_000 });
    if (!(await launchdUnloaded(probe.exec, target))) {
      throw new Error(`launchd still has ${placed.name} loaded after ${bootedOut(bootout) ? "launchctl bootout" : ranWith(bootout, `launchctl bootout ${target}`)}`);
    }
    files.remove(placed.path);
    files.remove(envFile);
  }
  if (earlier) await turnOffEarlier(ctx, earlier);
}

/** This home's registration as status reads it, in one sentence: what a step that failed left behind. */
function registrationWords(registration: StartupRegistration): string {
  const kind = registration.manager ? kindOf(registration.manager) : "login registration";
  if (registration.startsAtLogin === "unknown") return `Whether a ${kind} starts this home's daemon at login couldn't be read (${registration.reason})`;
  if (!registration.registered) return `No ${kind} starts this home's daemon at login now`;
  if (registration.startsAtLogin === "yes") return `The ${kind} ${registration.name} is still there and starts this home's daemon at login`;
  return `The ${kind} ${registration.name} is still there, but doesn't start at login (${registration.reason})`;
}

/** A registration under the earlier samples' name whose home couldn't be read (homeUnknown), for `on` and `rig destroy`: it
 *  may run another home's daemon, so it's named with how to see whose, and never turned off here or said to be. */
function homeUnknownWords(registration: StartupRegistration, probe: Pick<StartupProbeDeps, "uid">): string {
  const look = registration.manager === "systemd" ? `systemctl --user cat ${registration.name}` : `launchctl print gui/${probe.uid ?? "$(id -u)"}/${registration.name}`;
  return `The ${kindOf(registration.manager!)} ${registration.name} (the name the earlier samples used) is there, and ${registration.reason}, so it was left as it is: it may run another home's daemon. To see which home's daemon it runs: ${look}`;
}

/** After `on` failed part way: puts back each file as it was (one that can't be put back doesn't stop the next), reloads
 *  systemd, then reads the files and the registration back. Words for the person, and the registration as read back. */
async function putBack(ctx: StartupControlDeps, placed: { manager: "launchd" | "systemd"; path: string }, envFile: string,
  previous: { unit: string | null; env: string | null }, before: StartupRegistration): Promise<{ words: string; after: StartupRegistration }> {
  const { files, probe } = ctx;
  const steps: Array<[string, string | null, number]> = [[placed.path, previous.unit, 0o644], [envFile, previous.env, 0o600]];
  const failed: string[] = [];
  for (const [file, content, mode] of steps) {
    try { if (content === null) files.remove(file); else files.write(file, content, mode); }
    catch (error) { failed.push(`${file} couldn't be put back (${words(error)})`); }
  }
  if (placed.manager === "systemd") {
    const reload = await probe.exec("systemctl", ["--user", "daemon-reload"], { timeoutMs: 30_000 });
    if (reload.failure || reload.code !== 0) failed.push(ranWith(reload, "systemctl --user daemon-reload"));
  }
  for (const [file, content] of steps) {
    let now: string | null;
    try { now = files.read(file); }
    catch (error) { failed.push(`${file} couldn't be read back (${words(error)})`); continue; }
    if (now !== content && !failed.some((line) => line.startsWith(`${file} `))) failed.push(content === null ? `${file} is still there` : `${file} doesn't hold what it held before`);
  }
  const after = await readStartupRegistration(probe);
  if (!failed.length && after.registered === before.registered && after.startsAtLogin === before.startsAtLogin) {
    return { words: "The files were put back as they were, and the registration reads as it did before.", after };
  }
  return { words: `Not everything was put back${failed.length ? `: ${failed.join("; ")}` : ""}. ${registrationWords(after)}.`, after };
}

/** Starts the daemon as `rig daemon start` does, once the manager no longer has it. `left`: the registration read back when
 *  removing it failed, so the words say what that read found about the next login: no (a file left turned off), yes, or
 *  unknown. */
async function startAgain(ctx: StartupControlDeps, what: string, left?: StartupRegistration): Promise<boolean> {
  try {
    const started = await startDaemon({ ...ctx.startOptions, byHand: true }, ctx.lifecycle);
    const login = !left || left.startsAtLogin === "no"
      ? `no longer comes back after a crash or at login${left?.registered ? "; the registration above is turned off, but its file is still there: run rig daemon startup off again to remove it" : ""}`
      : left.startsAtLogin === "yes"
        ? "doesn't come back after a crash; the registration above wasn't removed, so it can start one at the next login. Run rig daemon startup off again"
        : "doesn't come back after a crash; whether the registration above starts one at the next login couldn't be read. Check it with rig daemon status, then run rig daemon startup off again";
    ctx.out(`Started ${what} by hand, as rig daemon start does (pid ${started.pid}). It gets this shell's environment, and ${login}.`);
    return true;
  } catch (error) {
    ctx.err(`Starting the daemon by hand failed: ${words(error)} The seats keep running; start it with rig daemon start.`);
    return false;
  }
}

/** What `rig destroy` did about this home's login registration: lines to print, and the exact commands that finish what it
 *  couldn't. */
export interface StartupRetired { lines: string[]; remaining: string[]; /** Files it couldn't remove. */ left?: string[] }

/** For `rig destroy`, before it removes this home's state (and recreates its folder): unregisters this home's daemon from the
 *  OS manager with `off`'s own steps, starting nothing, and removes the private environment file, so no daemon starts for
 *  the destroyed home at the next login and no backup keeps that file. Never refuses: with the manager out of reach it
 *  removes the files it can and names the commands left. Never throws. */
export async function retireStartupRegistration(input: { probe: StartupProbeDeps; files: StartupFiles; xdgConfigHome: string | undefined }): Promise<StartupRetired> {
  const { probe, files } = input;
  const lines: string[] = [];
  const remaining: string[] = [];
  const left: string[] = [];
  if (probe.platform !== "linux" && probe.platform !== "darwin") return { lines, remaining };
  const placed = renderStartupFile(probe.install, { platform: probe.platform, userHome: probe.userHome, uid: probe.uid, user: probe.user, xdgConfigHome: input.xdgConfigHome, homeExists: true });
  const kind = kindOf(placed.manager);
  const envFile = startupEnvironmentFile(probe.install.home);
  const remove = (file: string): boolean => {
    try { if (files.read(file) === null) return false; files.remove(file); return true; }
    catch (error) { lines.push(`${file} couldn't be removed (${words(error)})`); remaining.push(`rm -f ${shellWord(file)}`); left.push(file); return false; }
  };
  const stepsFor = (name: string) => placed.manager === "systemd"
    ? [`systemctl --user disable --now ${name}`, "systemctl --user daemon-reload"]
    : [`launchctl bootout gui/${probe.uid ?? "$(id -u)"}/${name}`];
  const managerSteps = stepsFor(placed.name);
  try {
    const registration = await readStartupRegistration(probe);
    const ours = registration.registered && !registration.earlierName;
    const earlier = await readEarlierRegistration(probe);
    const fileThere = files.read(placed.path) !== null;
    // Nothing of this home's own: at most an earlier-named registration whose home couldn't be read, which is named and left.
    if (!ours && !earlier && !fileThere && (registration.startsAtLogin !== "unknown" || registration.homeUnknown)) {
      if (remove(envFile)) lines.push(`Removed ${envFile}.`);
      if (registration.homeUnknown) lines.push(homeUnknownWords(registration, probe));
      return { lines, remaining, ...(left.length ? { left } : {}) };
    }
    const unreachable = await managerUnreachable(probe);
    if (unreachable) {
      // Its file at least goes, so nothing loads it at the next login; unloading it is the manager's.
      const removedUnit = remove(placed.path);
      const removedEnv = remove(envFile);
      // Only its own file going stops a start at the next login; the private file alone leaves the job to start without it.
      lines.push(`The ${kind} ${placed.name} that starts this home's daemon couldn't be unregistered: ${unreachable}.${removedUnit || removedEnv ? ` Removed ${[removedUnit && placed.path, removedEnv && envFile].filter(Boolean).join(" and ")}${removedUnit ? ", so it doesn't start a daemon at the next login" : ""}.` : ""} Finish from a login of this user with the commands below.`);
      remaining.push(...managerSteps);
      if (earlier) remaining.push(earlier.manager === "systemd" ? `systemctl --user disable --now ${earlier.name}` : `launchctl bootout gui/${probe.uid ?? "$(id -u)"}/${earlier.name}`);
      return { lines, remaining, ...(left.length ? { left } : {}) };
    }
    try {
      // The unit is stopped too: systemd may be starting it again (Restart=on-failure) though destroy's stop found none running.
      await unregister({ probe, files, out: (line) => lines.push(line) }, placed, envFile, ours || registration.startsAtLogin === "unknown", earlier, true);
      if (ours || fileThere) lines.push(`Removed the ${kind} ${placed.name} that started this home's daemon at login, and its private environment file.`);
    } catch (error) {
      lines.push(`Couldn't unregister the ${kind} ${placed.name}: ${words(error)}`);
      if (remove(placed.path)) lines.push(`Removed ${placed.path}, so it doesn't start a daemon at the next login.`);
      remaining.push(...managerSteps);
    }
    remove(envFile);
    // Read back: anything that still starts (or may start) this home's daemon at login. A file left turned off doesn't.
    const after = await readStartupRegistration(probe);
    if (after.homeUnknown) lines.push(homeUnknownWords(after, probe));
    else if (after.startsAtLogin === "yes" || after.startsAtLogin === "unknown") {
      lines.push(`${registrationWords(after)}.`);
      if (!remaining.length) remaining.push(...stepsFor(after.name ?? placed.name));
    }
  } catch (error) {
    lines.push(`This home's ${kind} couldn't be read or unregistered (${words(error)}).`);
    remove(envFile);
    remaining.push(...managerSteps, `rm -f ${shellWord(placed.path)}`);
  }
  return { lines, remaining, ...(left.length ? { left } : {}) };
}
