import { fork, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { sha256, type StudioTeamListener } from "./studio-team-terminal.js";
import { containWindowsHelper, type WindowsHelperJob } from "./windows-studio-job.js";

/** Internal launch contract. Packaging/configuration supplies pinned entry files and instance data. */
export interface StudioRuntimeOptions {
  uiEntry: string;
  uiConfig: string;
  uiPort: number;
  sdkEntry: string;
  sdkPort: number;
  studioDir: string;
  environment: NodeJS.ProcessEnv;
  /** Per-helper configuration, overlaid on the shared environment. Undefined values unset keys. */
  sdkEnvironment?: NodeJS.ProcessEnv;
  uiEnvironment?: NodeJS.ProcessEnv;
  /** Herdr in the browser (studio-team-terminal.ts): an optional helper. It never holds up Studio's start, its exit never closes
   *  Studio, and it is started while Herdr's own server socket is there, at most one at a time. */
  team?: StudioTeamListener;
  /** How often the team listener's start is looked at again (default 15 s). */
  teamCheckMs?: number;
  signal?: AbortSignal;
  onError: (error: Error) => void;
}

export interface StudioRuntime {
  uiUrl: string;
  sdkUrl: string;
  close(): Promise<void>;
  restartUi(): Promise<void>;
  /** Herdr for "Herdr in Studio": whether this computer has it (the team plan found it) and it's running (its socket is there), and
   *  start(): Herdr's own server, only when a person asks for Herdr in Studio and none runs. Core never starts Herdr by itself. */
  herdr: { state(): StudioHerdrState; start(): Promise<StudioHerdrStart> };
}
export interface StudioHerdrState { available: boolean; running: boolean }
export type StudioHerdrStart = { ok: true; started: boolean } | { ok: false; code: "herdr_unavailable" | "herdr_changed" | "herdr_not_started"; why: string };
/** After Herdr's server is started, how often and how long the listener's start is looked at (its own timer is every 15 s). */
const HERDR_START_CHECK_MS = 1000, HERDR_START_CHECKS = 20;
/** What Herdr's own server runs with when Studio starts it: the person's ordinary environment, as if they had run `herdr` themselves, so
 *  every pane it opens (an agent's terminal, the person's own shell) has its PATH and HOME; never the rest of Studio's environment
 *  (provider or session credentials). The same allowlist as the SDK's team client. */
const HERDR_SERVER_ENV = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "COLORTERM", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR",
  "HERDR_CONFIG_PATH", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR"];
function herdrServerEnv(shared: NodeJS.ProcessEnv, herdrSocket: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = Object.fromEntries(HERDR_SERVER_ENV.filter(key => typeof shared[key] === "string").map(key => [key, shared[key]]));
  env.HERDR_SOCKET_PATH = herdrSocket;
  return env;
}

/** Startup failed before a runtime could be returned; retain its owned cleanup for the lifecycle owner. */
export class StudioCleanupPending extends Error {
  readonly cleanup: () => Promise<void>;
  constructor(cleanup: () => Promise<void>, cause: unknown) {
    super("Studio startup failed with owned-helper cleanup still incomplete", { cause });
    this.cleanup = cleanup;
  }
}

interface Helper {
  name: string;
  child: ChildProcess;
  exited: Promise<void>;
  failure: Error | null;
  retiring?: boolean;
  stopRequested?: boolean;
  stopped?: boolean;
  /** An optional helper (the team listener): its exit is reported, never Studio's end, and never a startup failure. */
  optional?: boolean;
  /** How long an optional helper ran before it ended. */
  ranMs?: number;
  /** An optional helper that ended, and whose process group (its ttyd, say) is gone too: another may start in its place. */
  settled?: boolean;
  listeningPorts: Set<number>;
  job?: WindowsHelperJob;
  /** True on assignment, false only if Core lets the helper run outside a job. */
  contained?: boolean;
}

const STARTUP_MS = 30_000;
const STOP_MS = 5_000;
// A team listener that ran at least this long before it ended had been working: it may be started again for the same Herdr.
const TEAM_STEADY_MS = 60_000;
// Node's --import treats a Windows drive letter as a URL scheme.
const lifecycle = new URL("../../assets/studio-child-lifecycle.mjs", import.meta.url).href;

/** Starts only the supplied local Studio composition; it neither changes user config nor enrolls accounts. */
export async function startStudioRuntime(options: StudioRuntimeOptions): Promise<StudioRuntime> {
  const uiUrl = `http://127.0.0.1:${options.uiPort}`;
  const sdkUrl = `http://127.0.0.1:${options.sdkPort}`;
  const helpers: Helper[] = [];
  let closing: Promise<void> | null = null;
  let closeRequested = false;
  let starting = true;
  const report = (error: Error) => {
    try { options.onError(error); } catch { /* Reporting cannot interrupt owned cleanup. */ }
  };

  let uiRefresh: Promise<void> = Promise.resolve();
  const stop = async (targets: Helper[]): Promise<void> => {
    for (const helper of targets) helper.retiring = true;
      const deadline = Date.now() + STOP_MS;
      for (const helper of targets) {
        // A retry observes retained custody; it never re-signals a possibly reused group id.
        if (helper.stopRequested) {
          // After both exits, kill-on-close has run and the keeper cannot answer a retry. Its last report still counts: a job it
          // said processes outlived stays unconfirmed.
          if (helper.contained && helper.job!.keeperExited && !helper.job!.processesRemained
            && (helper.child.exitCode !== null || helper.child.signalCode !== null)) {
            // Kill-on-close ends the job's processes asynchronously, so one may still be ending: keep this case visible, once.
            if (!helper.stopped && !helper.job!.reportedEmpty) console.warn(`[studio] ${helper.name} (helper ${helper.child.pid}) counted stopped without its Windows job's `
              + "empty report; its keeper ended without one, so a process in the job may still be ending");
            helper.stopped = true;
          }
          continue;
        }
        helper.stopRequested = true;
        if (process.platform !== "win32" && helper.child.pid) {
          // The group can still hold descendants after its helper root exits.
          // EPERM: the group is still there, with a member this process can't signal. On macOS that's what a group whose members
          // have all exited but aren't reaped yet answers. The poll below waits for it like a live one.
          try { process.kill(-helper.child.pid, "SIGTERM"); }
          catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== "ESRCH" && code !== "EPERM") throw error;
          }
          continue;
        }
        // The job can still hold descendants after the Windows helper exits.
        if (helper.contained) { void helper.job!.stop(); continue; }
        if (helper.child.exitCode !== null || helper.child.signalCode !== null) continue;
        if (helper.child.connected) {
          helper.child.send({ type: "openrig-studio-stop" }, (error) => {
            if (error && helper.child.exitCode === null && helper.child.signalCode === null) {
              helper.child.kill("SIGTERM");
            }
          });
        } else helper.child.kill("SIGTERM");
      }
      const rootsStopped = await Promise.race([
        Promise.all(targets.map((helper) => helper.exited)).then(() => true),
        delay(STOP_MS, false, { ref: false }),
      ]);
      const groups = targets.filter(helper => !helper.stopped).flatMap((helper) => helper.child.pid ? [helper.child.pid] : []);
      if (rootsStopped && process.platform === "win32" && groups.length) {
        const jobs = targets.filter(helper => !helper.stopped && helper.contained);
        await Promise.race([
          Promise.all(jobs.map(async (helper) => { if (await helper.job!.stop()) helper.stopped = true; })),
          delay(Math.max(0, deadline - Date.now()), undefined, { ref: false }),
        ]);
        const left = jobs.filter(helper => !helper.stopped);
        const outside = targets.filter(helper => helper.contained === false).map(helper => helper.child.pid);
        const errors = [];
        if (outside.length) errors.push(`Studio helper shutdown is unconfirmed; helpers ${outside.join(", ")} run outside a Windows job, so their descendants can't be confirmed ended`);
        const why = left.map(helper => helper.job!.failure()).filter(Boolean).join("; ");
        if (left.length) errors.push(`Studio helper shutdown is incomplete; the Windows jobs of helpers ${left.map(helper => helper.child.pid).join(", ")} did not report empty within 5s${why ? ` (${why})` : ""}`);
        if (errors.length) throw new Error(errors.join("; "));
        return;
      }
      while (rootsStopped && Date.now() < deadline) {
        const remaining = groups.filter((group) => {
          try { process.kill(-group, 0); return true; }
          catch (error) {
            // EPERM: the group is still there, with a member this process can't signal. On macOS that includes members that have
            // exited but aren't reaped yet, so it is waited for like a live one, up to the deadline.
            if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
            if ((error as NodeJS.ErrnoException).code === "ESRCH") {
              for (const helper of targets) if (helper.child.pid === group) helper.stopped = true;
              return false;
            }
            throw new Error(`Studio helper shutdown is unconfirmed for owned process group ${group}`, { cause: error });
          }
        });
        if (!remaining.length) return;
        await delay(Math.max(1, Math.min(50, deadline - Date.now())));
      }
      throw new Error(`Studio helper shutdown is incomplete; owned process groups ${groups.join(", ")} did not disappear within 5s`);
  };
  let teamTimer: NodeJS.Timeout | null = null;
  const close = (): Promise<void> => {
    if (closing) return closing;
    closeRequested = true;
    if (teamTimer) { clearInterval(teamTimer); teamTimer = null; }
    closing = (async () => { await uiRefresh.catch(() => {}); await stop(helpers); })().catch(error => {
      closing = null; // Keep the helpers, but reconcile their current exit/group evidence on the next close.
      throw error;
    });
    return closing;
  };

  const launch = (name: string, entry: string, args: string[], overrides: NodeJS.ProcessEnv = {}, optional = false): Helper => {
    options.signal?.throwIfAborted();
    const environment = { ...options.environment, ...overrides };
    const windows = process.platform === "win32";
    if (windows) {
      // Node preloads would run before the helper waits for job assignment.
      for (const key of Object.keys(environment)) if (key.toUpperCase() === "NODE_OPTIONS") delete environment[key];
      environment.OPENRIG_STUDIO_WINDOWS_JOB = "1";
    }
    // Inheriting either output lets the helper share a foreground Core's console and Ctrl+C even with windowsHide.
    const output = windows ? "pipe" : "inherit";
    const child = fork(entry, args, {
      cwd: options.studioDir,
      env: {
        ...environment,
        OPENRIG_STUDIO_DIR: options.studioDir,
        STUDIO_PROFILE: environment.STUDIO_PROFILE ?? "",
      },
      execArgv: ["--import", lifecycle],
      ...(windows ? { windowsHide: true } : { detached: true }),
      stdio: ["ignore", output, output, "ipc"],
    });
    if (windows) for (const name of ["stdout", "stderr"] as const) {
      const source = child[name], target = process[name];
      if (!source) continue;
      // On Windows a write to a console, a pipe or a device runs on Core's thread until the other end takes it (libuv
      // src/win/tty.c, uv__tty_write; Node, "A note on process I/O"), so one that stops taking it would freeze Core. Helper
      // output goes only to a regular file, as `rig daemon start` opens Core's output on daemon.log; anywhere else it is
      // read and dropped.
      let file = false;
      try { file = fs.fstatSync(target.fd).isFile(); } catch { /* not a file Core can see */ }
      if (!target.writable || !file) { source.resume(); continue; }
      // A write error breaks the pipe and pauses the source. Keep draining the helper.
      const drain = () => source.resume();
      target.once("error", drain);
      source.once("close", () => target.off("error", drain));
      source.pipe(target, { end: false });
    }
    let markExited!: () => void;
    const launchedAt = Date.now();
    const helper: Helper = {
      name, child, failure: null, listeningPorts: new Set(), ...(optional ? { optional: true } : {}),
      exited: new Promise<void>((resolve) => { markExited = resolve; }),
    };
    child.once("error", (error) => {
      helper.failure = error;
      markExited();
      if (helper.optional && !child.pid) helper.settled = true; // never started: no processes of its own
    });
    let markWaiting!: () => void;
    const waiting = new Promise<void>((resolve) => { markWaiting = resolve; });
    child.on("message", (message) => {
      if (!message || typeof message !== "object") return;
      const data = message as { type?: unknown; port?: unknown };
      if (data.type === "openrig-studio-listening" && typeof data.port === "number") {
        helper.listeningPorts.add(data.port);
      }
      if (data.type === "openrig-studio-waiting") markWaiting();
    });
    child.once("exit", (code, signal) => {
      helper.failure = new Error(`Studio ${name} exited (${signal ?? code})`);
      markExited();
      if (helper.contained === undefined) void helper.job?.stop(); // Cancel assignment before the PID can be reused.
      // An optional helper ends alone: Studio keeps running, and its start is looked at again (startTeam).
      if (helper.optional) {
        helper.ranMs = Date.now() - launchedAt;
        if (!closing && !helper.retiring) console.warn(`[studio] ${name} ended (${signal ?? code}); Studio keeps running`);
        // What it started (its ttyd) can outlive it in its process group: stop the group before another may start. If the group
        // doesn't end, Studio keeps it in its custody and starts no other in its place.
        void stop([helper]).then(() => { helper.settled = true; }, (error: Error) => {
          console.warn(`[studio] ${name}'s processes didn't all end (${error.message}); Herdr in the browser stays off until Studio restarts`);
        });
        return;
      }
      if (!starting && !closing && !helper.retiring) {
        report(helper.failure);
        void close().catch(report);
      }
    });
    helpers.push(helper);
    if (windows && child.pid) {
      let job: WindowsHelperJob;
      try { job = helper.job = containWindowsHelper(child.pid); }
      catch (error) { void stop([helper]).catch(report); throw error; }
      void job.contained.then(async (contained) => {
        if (contained) {
          helper.contained = true;
          if (helper.stopRequested) return void job.stop();
        }
        await waiting;
        if (child.exitCode !== null || child.signalCode !== null || helper.stopRequested || options.signal?.aborted) return;
        if (!contained) {
          helper.contained = false;
          console.warn(`[studio] ${name} runs outside a Windows job (${job.failure() || "its keeper ended"}); its shutdown can't be confirmed`);
        }
        child.send({ type: "openrig-studio-run" }, () => {});
      });
    }
    return helper;
  };

  const ready = async (helper: Helper, url: string, port: number, deadline: number, allowForbidden = false): Promise<void> => {
    while (Date.now() < deadline) {
      options.signal?.throwIfAborted();
      for (const current of helpers) if (current.failure && !current.optional) throw current.failure;
      if (!helper.listeningPorts.has(port)) {
        await delay(Math.min(100, deadline - Date.now()));
        continue;
      }
      try {
        const response = await fetch(url, {
          signal: AbortSignal.timeout(Math.max(1, Math.min(1_000, deadline - Date.now()))),
        });
        const ok = response.ok || (allowForbidden && response.status === 403);
        await response.body?.cancel();
        if (ok) return;
      } catch { /* The owned helper is still starting; exit evidence is checked above. */ }
      await delay(Math.max(0, Math.min(100, deadline - Date.now())));
    }
    throw new Error(`Studio ${helper.name} did not become ready within the shared startup deadline`);
  };

  // Herdr in the browser: the team listener runs while Herdr's own server is there, one at a time. A listener that ended is
  // started again only for a new Herdr server (its socket's identity changed), so one that can't attach isn't restarted in a
  // loop, and only once its process group (its ttyd) is gone. Before a start, a socket left at its path by a crashed listener
  // (its connection is refused) is cleared. Herdr's socket, or any listener Studio didn't start that may be live, is never
  // removed: then no listener starts, and the log says why once.
  let teamTriedFor: string | null = null;
  let teamChecking = false;
  let teamSaid = "";
  const teamSay = (text: string) => { if (text !== teamSaid) { teamSaid = text; console.warn(`[studio] Herdr in the browser: ${text}`); } };
  // Whether a socket path is a leftover: only a refused connection shows nothing listens there. Anything else (it answers, no
  // answer within a second, no permission, any other error) counts as live: unknown is never stale.
  const leftover = (file: string) => new Promise<boolean>((resolve) => {
    const c = net.connect(file);
    const done = (value: boolean) => { c.destroy(); resolve(value); };
    c.setTimeout(1_000, () => done(false));
    c.once("connect", () => done(false));
    c.once("error", (error: NodeJS.ErrnoException) => done(error.code === "ECONNREFUSED"));
  });
  const startTeam = async (): Promise<void> => {
    const team = options.team;
    if (!team || closeRequested || options.signal?.aborted || teamChecking) return;
    teamChecking = true;
    try {
      const earlier = helpers.filter(helper => helper.name === "team");
      // One at a time: a listener that runs, or one that ended whose processes are still being stopped, holds the place.
      if (earlier.some(helper => !helper.settled)) return;
      // One that ran a while and then ended (its ttyd stopped, say) is started again for the same Herdr server, once.
      const last = earlier.at(-1);
      if (last?.ranMs !== undefined && last.ranMs >= TEAM_STEADY_MS) { teamTriedFor = null; last.ranMs = undefined; }
      let herdr: fs.Stats;
      try { herdr = fs.lstatSync(team.herdrSocket); } catch { return; }
      if (!herdr.isSocket()) return;
      const identity = `${herdr.dev}:${herdr.ino}:${herdr.ctimeMs}`;
      if (identity === teamTriedFor) return;
      let own: fs.Stats | null = null;
      try { own = fs.lstatSync(team.socket); } catch { /* nothing there */ }
      if (path.resolve(team.socket) === path.resolve(team.herdrSocket) || (own && own.dev === herdr.dev && own.ino === herdr.ino)) {
        return teamSay("its listener's socket is Herdr's own socket, so the listener isn't started.");
      }
      if (own) {
        if (!own.isSocket() || !(await leftover(team.socket))) {
          return teamSay(`something else is at ${team.socket}, so the listener isn't started.`);
        }
        if (closeRequested) return;
        fs.unlinkSync(team.socket); // a crashed listener's: its connection is refused
      }
      teamTriedFor = identity;
      teamSaid = "";
      launch("team", team.entry, ["team"], team.environment, true);
    } catch (error) {
      console.warn(`[studio] team terminal not started: ${(error as Error).message}`);
    } finally {
      teamChecking = false;
    }
  };

  try {
    const deadline = Date.now() + STARTUP_MS;
    // SDK routing lives on the supervisor's P, not the runtime's dynamically allocated P+1.
    await ready(launch("SDK", options.sdkEntry, ["--port", String(options.sdkPort)], options.sdkEnvironment), `${sdkUrl}/healthz`, options.sdkPort, deadline);
    // Probe the UI liveness route: its root is protected by the selected sign-in mode.
    await ready(launch("UI", options.uiEntry, ["--config", options.uiConfig], options.uiEnvironment), `${uiUrl}/healthz`, options.uiPort, deadline, true);
    for (const helper of helpers) if (helper.failure && !helper.optional) throw helper.failure;
    starting = false;
    if (options.team) {
      void startTeam();
      teamTimer = setInterval(() => void startTeam(), options.teamCheckMs ?? 15_000);
      teamTimer.unref();
    }
    const herdrRunning = (team: StudioTeamListener): boolean => { try { return fs.lstatSync(team.herdrSocket).isSocket(); } catch { return false; } };
    // One start at a time: while a started server is coming up (until its socket appears or the checks end), another ask (the page's
    // retry, a second viewer) starts nothing more.
    let herdrPending = false;
    const herdr = {
      state: (): StudioHerdrState => ({ available: !!options.team, running: !!options.team && herdrRunning(options.team) }),
      start: async (): Promise<StudioHerdrStart> => {
        const team = options.team;
        if (!team) return { ok: false, code: "herdr_unavailable", why: "Herdr isn't set up for Studio on this computer." };
        if (herdrRunning(team)) { void startTeam(); return { ok: true, started: false }; }
        if (herdrPending) return { ok: true, started: false };
        herdrPending = true;
        const bin = team.environment.STUDIO_HERDR_BIN, digest = team.environment.STUDIO_HERDR_SHA256;
        // The same Herdr the team plan found and checked: one that changed since, or can't be read, isn't run (Root's words for it).
        if (!bin || !digest || (await sha256(bin).catch(() => "")) !== digest) { herdrPending = false; return { ok: false, code: "herdr_changed", why: "Studio could not use the Herdr binary it found when it started. Check your Herdr installation, then restart Studio." }; }
        try {
          // Herdr's own server, on its own: it outlives Studio and Core, as if the person had started it.
          const child = spawn(bin, ["server"], { env: herdrServerEnv(options.environment, team.herdrSocket), cwd: options.environment.HOME || undefined, detached: true, stdio: "ignore" });
          child.on("error", () => { /* said by the checks below: no socket comes */ });
          child.unref();
        } catch (error) {
          herdrPending = false;
          return { ok: false, code: "herdr_not_started", why: `Herdr didn't start: ${(error as Error).message}` };
        }
        // The listener starts as soon as Herdr's socket is there, not at the next 15 s check; the pending start ends either way.
        void (async () => {
          try { for (let i = 0; i < HERDR_START_CHECKS && !closeRequested; i++) { await delay(HERDR_START_CHECK_MS); if (herdrRunning(team)) { await startTeam(); return; } } }
          finally { herdrPending = false; }
        })();
        return { ok: true, started: true };
      },
    };
    return { uiUrl, sdkUrl, close, herdr, restartUi: () => {
      uiRefresh = uiRefresh.then(async () => {
        if (closeRequested || options.signal?.aborted) return;
        const previous = helpers.filter(helper => helper.name === "UI" && !helper.retiring);
        await stop(previous);
        for (const helper of previous) helpers.splice(helpers.indexOf(helper), 1);
        const next = launch("UI", options.uiEntry, ["--config", options.uiConfig], options.uiEnvironment);
        await ready(next, `${uiUrl}/healthz`, options.uiPort, Date.now() + STARTUP_MS, true);
      });
      return uiRefresh;
    } };
  } catch (error) {
    try { await close(); } catch (cleanupError) {
      report(cleanupError as Error);
      throw new StudioCleanupPending(close, error);
    }
    throw error;
  }
}
