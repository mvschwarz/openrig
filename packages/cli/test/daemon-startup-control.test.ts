// rig daemon startup on|off: the OS manager becomes the one owner of this home's daemon, and hands it back. The managers'
// commands are the documented systemctl --user and launchctl ones; the flows run the real lifecycle (stop with its shutdown
// receipt, start, readiness) against a fake user manager, file system and daemon processes. Nothing here starts a process.
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import {
  launchdManager,
  lookupDaemonManager,
  managerLookup,
  retireStartupRegistration,
  systemdManager,
  turnStartupOff,
  turnStartupOn,
  type StartupControlDeps,
  type StartupFiles,
} from "../src/daemon-startup-control.js";
import {
  LAUNCHD_ENVIRONMENT_WRAPPER,
  renderEnvironmentFile,
  startupEnvironmentFile,
  startupInstall,
  startupNames,
  type ProbeRun,
  type StartupProbeDeps,
  type StartupRegistration,
} from "../src/daemon-startup.js";
import { buildDaemonEnv, restartDaemon, startDaemon, STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import * as lifecycleModule from "../src/daemon-lifecycle.js";
import { DAEMON_STOP_WAIT_MS, DAEMON_SUPERVISOR_ENV } from "@openrig/daemon/daemon-shutdown";

afterEach(() => vi.restoreAllMocks());

const ok = (stdout = "", code = 0, stderr = ""): ProbeRun => ({ code, stdout, stderr });

function recording(answer: (key: string) => ProbeRun) {
  const calls: Array<{ key: string; timeoutMs?: number }> = [];
  const exec: StartupProbeDeps["exec"] = async (file, args, opts) => {
    const key = [file, ...args].join(" ");
    calls.push({ key, ...(opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) });
    return answer(key);
  };
  return { exec, calls, keys: () => calls.map((call) => call.key) };
}

// ── The managers ─────────────────────────────────────────────────────────────────────────────────────────────────────

describe("the systemd user unit as the daemon's manager", () => {
  it("reads the PID it runs (none is null; an unreachable manager is unknown, never none)", async () => {
    for (const [answer, expected] of [
      [ok("MainPID=4242\nActiveState=active\n"), 4242],
      [ok("MainPID=0\nActiveState=inactive\n"), null],
      [ok("", 1, "Failed to connect to bus: No medium found\n"), { unknown: "systemctl --user show exited 1: Failed to connect to bus: No medium found" }],
      [ok("ActiveState=active\n"), { unknown: "systemctl --user show named no MainPID" }],
    ] as Array<[ProbeRun, unknown]>) {
      const { exec } = recording(() => answer);
      expect(await systemdManager(exec, "openrig-daemon-abc.service").mainPid()).toEqual(expected);
    }
  });

  it("starts with systemctl --user start; stops and restarts without waiting on systemd's job; says how to look when it fails", async () => {
    const { exec, calls } = recording(() => ok());
    const manager = systemdManager(exec, "openrig-daemon-abc.service");
    await manager.start();
    await manager.stop();
    await manager.restart();
    expect(calls).toEqual([
      { key: "systemctl --user start openrig-daemon-abc.service", timeoutMs: 60_000 },
      { key: "systemctl --user stop --no-block openrig-daemon-abc.service" },
      { key: "systemctl --user restart --no-block openrig-daemon-abc.service" },
    ]);
    expect(manager.describe).toBe("systemd user unit openrig-daemon-abc.service");
    const failing = systemdManager(recording(() => ok("", 1, "Job for openrig-daemon-abc.service failed.\n")).exec, "openrig-daemon-abc.service");
    await expect(failing.start()).rejects.toThrow("systemctl --user start openrig-daemon-abc.service exited 1: Job for openrig-daemon-abc.service failed.. See: systemctl --user status openrig-daemon-abc.service");
  });
});

const LABEL = "dev.openrig.daemon.abc";
const PLIST = `/Users/you/Library/LaunchAgents/${LABEL}.plist`;
const TARGET = `gui/501/${LABEL}`;
const printed = (state: "running" | "not running") => ok([`${TARGET} = {`, `\tpath = ${PLIST}`, `\tstate = ${state}`, ...(state === "running" ? ["\tpid = 4242"] : []), "}", ""].join("\n"));
const NOT_LOADED = ok("", 113, `Bad request.\nCould not find service "${LABEL}" in domain for user gui: 501\n`);

describe("the launchd agent as the daemon's manager", () => {
  const noWait = async () => {};
  // A clock that the waits, and a slow print below, move: a budget measured in the test's own time.
  const ticking = () => { let t = 0; return { wait: async (ms: number) => { t += ms; }, clock: () => t, pass: (ms: number) => { t += ms; } }; };

  it("reads the PID it runs: running, loaded but not running, not loaded, unreadable", async () => {
    for (const [answer, expected] of [[printed("running"), 4242], [printed("not running"), null], [NOT_LOADED, null], [ok("", 1, "Operation not permitted\n"), { unknown: "launchctl print exited 1: Operation not permitted" }]] as Array<[ProbeRun, unknown]>) {
      expect(await launchdManager(recording(() => answer).exec, 501, LABEL, PLIST, noWait).mainPid()).toEqual(expected);
    }
  });

  it("start: an agent that isn't loaded is enabled and bootstrapped, and a bootstrap that's still in progress is tried again", async () => {
    const bootstraps = [ok("", 37, "Bootstrap failed: 37: Operation already in progress\n"), ok()];
    const { exec, keys } = recording((key) => key.startsWith("launchctl print") ? NOT_LOADED : key.startsWith("launchctl bootstrap") ? bootstraps.shift()! : ok());
    await launchdManager(exec, 501, LABEL, PLIST, noWait).start();
    expect(keys()).toEqual([`launchctl print ${TARGET}`, `launchctl enable ${TARGET}`, `launchctl bootstrap gui/501 ${PLIST}`,
      `launchctl print ${TARGET}`, `launchctl enable ${TARGET}`, `launchctl bootstrap gui/501 ${PLIST}`]);
  });

  it("start: a loaded agent that isn't running is kickstarted; a running one is left alone", async () => {
    const loaded = recording((key) => key.startsWith("launchctl print") ? printed("not running") : ok());
    await launchdManager(loaded.exec, 501, LABEL, PLIST, noWait).start();
    expect(loaded.keys()).toEqual([`launchctl print ${TARGET}`, `launchctl kickstart ${TARGET}`]);
    const running = recording(() => printed("running"));
    await launchdManager(running.exec, 501, LABEL, PLIST, noWait).start();
    expect(running.keys()).toEqual([`launchctl print ${TARGET}`]);
  });

  it("stop is bootout (it stays in LaunchAgents for the next login); an agent that isn't loaded is already stopped", async () => {
    for (const answer of [ok(), ok("", 3, "Boot-out failed: 3: No such process\n"), ok("", 113, "Could not find service\n")]) {
      const { exec, keys } = recording(() => answer);
      await launchdManager(exec, 501, LABEL, PLIST, noWait).stop();
      expect(keys()).toEqual([`launchctl bootout ${TARGET}`]);
    }
    await expect(launchdManager(recording(() => ok("", 5, "Boot-out failed: 5: Input/output error\n")).exec, 501, LABEL, PLIST, noWait).stop())
      .rejects.toThrow(`launchctl bootout ${TARGET} exited 5: Boot-out failed: 5: Input/output error`);
  });

  it("restart sends the running daemon SIGTERM, so its own shutdown runs, and starts the agent once it's gone; a start on one that isn't loaded", async () => {
    const prints = [printed("running"), printed("not running"), printed("not running")];
    const loaded = recording((key) => key.startsWith("launchctl print") ? prints.shift()! : ok());
    await launchdManager(loaded.exec, 501, LABEL, PLIST, noWait).restart();
    expect(loaded.keys()).toEqual([`launchctl print ${TARGET}`, `launchctl kill SIGTERM ${TARGET}`, `launchctl print ${TARGET}`, `launchctl print ${TARGET}`, `launchctl kickstart ${TARGET}`]);
    const unloaded = recording((key) => key.startsWith("launchctl print") ? NOT_LOADED : ok());
    await launchdManager(unloaded.exec, 501, LABEL, PLIST, noWait).restart();
    expect(unloaded.keys()).toContain(`launchctl bootstrap gui/501 ${PLIST}`);
  });

  it("restart: a daemon launchd already started again is left running; one still there after its shutdown budget is killed with kickstart -k", async () => {
    const runningAs = (pid: number) => ok([`${TARGET} = {`, `\tpath = ${PLIST}`, "\tstate = running", `\tpid = ${pid}`, "}", ""].join("\n"));
    const prints = [printed("running"), runningAs(4343), runningAs(4343)];
    const replaced = recording((key) => key.startsWith("launchctl print") ? prints.shift()! : ok());
    await launchdManager(replaced.exec, 501, LABEL, PLIST, noWait).restart();
    expect(replaced.keys()).toEqual([`launchctl print ${TARGET}`, `launchctl kill SIGTERM ${TARGET}`, `launchctl print ${TARGET}`, `launchctl print ${TARGET}`]);
    const stuck = recording((key) => key.startsWith("launchctl print") ? printed("running") : ok());
    const t1 = ticking();
    await launchdManager(stuck.exec, 501, LABEL, PLIST, t1.wait, t1.clock).restart();
    expect(stuck.keys()[1]).toBe(`launchctl kill SIGTERM ${TARGET}`);
    expect(stuck.keys().at(-1)).toBe(`launchctl kickstart -k ${TARGET}`);
    await expect(launchdManager(recording((key) => key.startsWith("launchctl print") ? printed("running") : ok("", 1, "Operation not permitted\n")).exec, 501, LABEL, PLIST, noWait).restart())
      .rejects.toThrow(`launchctl kill SIGTERM ${TARGET} exited 1: Operation not permitted`);
  });

  it("restart: an answer launchctl print can't give after the SIGTERM counts as still there, so the daemon is started either way", async () => {
    const unreadable = ok("", 1, "Operation not permitted\n");
    // One answer that can't be read, then the daemon has gone: the restart goes on and starts the agent.
    const prints = [printed("running"), unreadable, printed("not running"), printed("not running")];
    const once = recording((key) => key.startsWith("launchctl print") ? prints.shift()! : ok());
    await launchdManager(once.exec, 501, LABEL, PLIST, noWait).restart();
    expect(once.keys()).toEqual([`launchctl print ${TARGET}`, `launchctl kill SIGTERM ${TARGET}`, `launchctl print ${TARGET}`, `launchctl print ${TARGET}`, `launchctl print ${TARGET}`, `launchctl kickstart ${TARGET}`]);
    // None can be read until the budget: kickstart -k starts it, whether it exited or is still there.
    let first = true;
    const never = recording((key) => key.startsWith("launchctl print") ? (first ? (first = false, printed("running")) : unreadable) : ok());
    const t2 = ticking();
    await launchdManager(never.exec, 501, LABEL, PLIST, t2.wait, t2.clock).restart();
    expect(never.keys()[1]).toBe(`launchctl kill SIGTERM ${TARGET}`);
    expect(never.keys().at(-1)).toBe(`launchctl kickstart -k ${TARGET}`);
  });

  it("restart: when that kickstart -k fails too, it says the daemon may have stopped and how to start it", async () => {
    let first = true;
    const broken = recording((key) => key.startsWith("launchctl print") ? (first ? (first = false, printed("running")) : ok("", 1, "Operation not permitted\n"))
      : key.startsWith("launchctl kickstart") ? ok("", 1, "Operation not permitted\n") : ok());
    const t3 = ticking();
    await expect(launchdManager(broken.exec, 501, LABEL, PLIST, t3.wait, t3.clock).restart()).rejects.toThrow(
      `launchctl kickstart -k ${TARGET} exited 1: Operation not permitted. After SIGTERM, launchctl print ${TARGET} couldn't be read (launchctl print exited 1: Operation not permitted), so the daemon may have stopped: start it with rig daemon start. See: launchctl print ${TARGET}`);
  });

  it("restart: the budget counts the looks too, so a slow print, or one that times out, reaches kickstart -k within the budget and one look", async () => {
    // A print that answers in 4 s, and one that never answers before its limit; the SIGTERM is sent at the test's time 0. A look
    // with no limit of its own gets the probes' usual 5 s.
    const PROBE_MS = 5_000;
    for (const slow of [4_000, Infinity]) {
      const t = ticking();
      const keys: string[] = [];
      const looks: Array<{ timeoutMs: number | undefined; left: number }> = [];
      let termed = false;
      const exec: StartupProbeDeps["exec"] = async (file, args, opts) => {
        const key = [file, ...args].join(" ");
        keys.push(key);
        if (key === `launchctl kill SIGTERM ${TARGET}`) { termed = true; return ok(); }
        if (!key.startsWith("launchctl print") || !termed) return key.startsWith("launchctl print") ? printed("running") : ok();
        looks.push({ timeoutMs: opts?.timeoutMs, left: DAEMON_STOP_WAIT_MS - t.clock() });
        const limit = opts?.timeoutMs ?? PROBE_MS;
        if (slow <= limit) { t.pass(slow); return printed("running"); }
        t.pass(limit);
        return { code: null, stdout: "", stderr: "", failure: `launchctl timed out after ${limit / 1000} s` };
      };
      await launchdManager(exec, 501, LABEL, PLIST, t.wait, t.clock).restart();
      expect(keys.at(-1), String(slow)).toBe(`launchctl kickstart -k ${TARGET}`);
      expect(t.clock(), String(slow)).toBeGreaterThanOrEqual(DAEMON_STOP_WAIT_MS);
      expect(t.clock(), String(slow)).toBeLessThanOrEqual(DAEMON_STOP_WAIT_MS + PROBE_MS);
      for (const look of looks) expect(look.timeoutMs, String(slow)).toBeLessThanOrEqual(Math.max(1, look.left));
    }
  });

  // The wall clock jumps an hour ahead mid-wait. The manager's own clock is monotonic, so neither wait ends early.
  const wallClockJumps = () => {
    const realNow = Date.now.bind(Date);
    let step = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + step);
    return () => { step += 3_600_000; };
  };

  it("a step in the wall clock doesn't end the restart's wait for the SIGTERM: a daemon still shutting down isn't killed", async () => {
    const jump = wallClockJumps();
    // The jump comes while the first look after the SIGTERM runs; the daemon is gone at the next look.
    let looks = 0;
    const restarted = recording((key) => !key.startsWith("launchctl print") ? ok()
      : ++looks === 1 ? printed("running") : looks === 2 ? (jump(), printed("running")) : printed("not running"));
    await launchdManager(restarted.exec, 501, LABEL, PLIST, noWait).restart();
    expect(restarted.keys()).toEqual([`launchctl print ${TARGET}`, `launchctl kill SIGTERM ${TARGET}`, `launchctl print ${TARGET}`,
      `launchctl print ${TARGET}`, `launchctl print ${TARGET}`, `launchctl kickstart ${TARGET}`]);
  });

  it("a step in the wall clock doesn't end start's retries: a bootstrap still in progress is tried again", async () => {
    const jump = wallClockJumps();
    const bootstraps = [ok("", 37, "Bootstrap failed: 37: Operation already in progress\n"), ok()];
    const started = recording((key) => key.startsWith("launchctl print") ? NOT_LOADED
      : key.startsWith("launchctl bootstrap") ? (jump(), bootstraps.shift()!) : ok());
    await expect(launchdManager(started.exec, 501, LABEL, PLIST, noWait).start()).resolves.toBeUndefined();
    expect(started.keys()).toEqual([`launchctl print ${TARGET}`, `launchctl enable ${TARGET}`, `launchctl bootstrap gui/501 ${PLIST}`,
      `launchctl print ${TARGET}`, `launchctl enable ${TARGET}`, `launchctl bootstrap gui/501 ${PLIST}`]);
  });
});

describe("who starts this home's daemon, from the registration status reads", () => {
  const probe = { exec: recording(() => ok()).exec, uid: 501, userHome: "/home/you" };
  const base: StartupRegistration = { manager: "systemd", registered: true, name: "openrig-daemon-abc.service", startsAtLogin: "yes", matches: { verdict: "yes", differences: [] } };

  it("on only when it starts at login and matches this install; otherwise why, with the manager for stop and restart", () => {
    expect(managerLookup(base, probe)).toMatchObject({ state: "on", manager: { kind: "systemd", describe: "systemd user unit openrig-daemon-abc.service" } });
    expect(managerLookup({ ...base, matches: { verdict: "no", differences: ["port: it uses 7500; this home's daemon.port is 7433"] } }, probe))
      .toMatchObject({ state: "mismatch", differences: ["port: it uses 7500; this home's daemon.port is 7433"] });
    expect(managerLookup({ ...base, startsAtLogin: "no", reason: "it is disabled" }, probe)).toMatchObject({ state: "off", reason: "it is disabled" });
    expect(managerLookup({ ...base, startsAtLogin: "unknown", reason: "no bus" }, probe)).toMatchObject({ state: "unknown", reason: "no bus" });
    expect(managerLookup({ ...base, matches: { verdict: "unknown", differences: [], reason: "OPENRIG_HOME couldn't be read" } }, probe))
      .toMatchObject({ state: "unknown", reason: "whether it matches this install couldn't be read (OPENRIG_HOME couldn't be read)" });
    expect(managerLookup({ manager: "systemd", registered: false, startsAtLogin: "no" }, probe)).toEqual({ state: "none" });
    expect(managerLookup({ ...base, manager: "launchd", name: LABEL, file: PLIST }, probe)).toMatchObject({ state: "on", manager: { kind: "launchd" } });
  });
});

// ── on and off, end to end, on a fake systemd user manager ───────────────────────────────────────────────────────────

const HOME = "/home/you/.openrig";
const SECRET = "sk-drill-secret-value";

/** A /healthz probe this shell is kept from making (a sandbox's EPERM): the daemon's state is unverified, not down. */
const blocked = () => Object.assign(new Error("fetch failed"), { cause: { code: "EPERM" } });

/** What `on` and `rig destroy` say about `linuxWorld({ earlierUnknownHome })`'s unit under the earlier samples' name. */
const EARLIER_UNKNOWN_WORDS = "The systemd user unit openrig-daemon.service (the name the earlier samples used) is there, and whether it runs this home's daemon couldn't be read (its EnvironmentFile= may set OPENRIG_HOME), so it was left as it is: it may run another home's daemon. To see which home's daemon it runs: systemctl --user cat openrig-daemon.service";

/** `anyPort`: this home's daemon.port is 0 with an explicit loopback bind, so the daemon the manager starts picks its own
 *  port; nothing answers on the default one. `userManager: false`: this shell reaches no systemd user manager, so
 *  systemctl --user answers nothing. `earlierUnknownHome`: a unit under the earlier samples' name runs a daemon, and an
 *  EnvironmentFile= of its own keeps its home from being read. */
function linuxWorld(over: { userManager?: boolean; startFails?: boolean; handDaemon?: boolean; anyPort?: boolean; systemd252?: boolean; earlierUnknownHome?: boolean } = {}) {
  const install = startupInstall({
    daemonEnv: buildDaemonEnv({ PATH: "/usr/bin:/bin", HOME: "/home/you", TZ: "UTC", OPENAI_API_KEY: SECRET, TMUX: "/tmp/tmux-1000/default,1,0", SSH_AUTH_SOCK: "/tmp/agent.1" },
      { port: over.anyPort ? 0 : 7433, ...(over.anyPort ? { host: "127.0.0.1" } : {}), db: `${HOME}/openrig.sqlite` }),
    node: "/usr/bin/node", entry: "/usr/lib/node_modules/@openrig/cli/daemon/dist/index.js", home: HOME, platform: "linux",
  });
  const unit = startupNames(HOME).unit;
  const unitPath = `/home/you/.config/systemd/user/${unit}`;
  const envFile = startupEnvironmentFile(HOME);
  const files = new Map<string, { content: string; mode: number }>();
  const lifecycleFiles = new Map<string, string>();
  const receiptPath = path.join(path.dirname(STATE_FILE), "daemon-shutdown.json");
  const alive = new Set<number>();
  let listening: number | undefined;
  let unitPid = 0;
  let enabled = false;
  let nextPid = 6000;
  let boundPort = 7433;
  let nextPort = 45000;
  // A sandbox around this shell: it can neither probe the managed daemon (EPERM) nor see its PID. Commands can be given
  // other answers for a while.
  let wedged: number | undefined;
  const answers = new Map<string, Array<ProbeRun | undefined>>();
  const refuseRemove = new Set<string>();
  const record = (pid: number) => JSON.stringify({ pid, port: boundPort, host: "127.0.0.1", db: `${HOME}/openrig.sqlite`, startedAt: new Date(Date.now() - 1000).toISOString() });
  const run = (pid: number) => { alive.add(pid); listening = pid; };
  const end = (pid: number) => {
    alive.delete(pid);
    if (listening === pid) listening = undefined;
    // systemd sees its main process exit cleanly (0), which Restart=on-failure doesn't restart.
    if (unitPid === pid) unitPid = 0;
    const now = new Date().toISOString();
    lifecycleFiles.set(receiptPath, JSON.stringify({ schema: "openrig.daemon-shutdown/v1", pid, startedAt: now, completedAt: now, outcome: "clean", phase: "complete", failures: [] }));
    // A supervised entry removes its own record at a clean exit.
    if (lifecycleFiles.get(STATE_FILE)?.includes(`"pid":${pid},`)) lifecycleFiles.delete(STATE_FILE);
  };
  if (over.handDaemon) { run(5000); lifecycleFiles.set(STATE_FILE, record(5000)); }

  const unitText = () => files.get(unitPath)?.content;
  // `systemd252`: a missing unit as systemd 252 and earlier answer it (nothing printed, exit 1, the reason on stderr), where
  // 253 and later print not-found and exit 4.
  const missingUnit = (name: string) => over.systemd252
    ? ok("", 1, `Failed to get unit file state for ${name}: No such file or directory\n`) : ok("not-found\n", 4);
  const showUnit = () => {
    const text = unitText()!;
    const [node, entry] = text.match(/^ExecStart=(.*)$/m)![1]!.split(" ");
    const env = [...text.matchAll(/^Environment="([^"]*)"$/gm)].map((found) => found[1]).join(" ");
    const envFiles = text.match(/^EnvironmentFile=-(.*)$/m)?.[1];
    return ok([`LoadState=loaded`, `ActiveState=${unitPid ? "active" : "inactive"}`, `SubState=${unitPid ? "running" : "dead"}`, `MainPID=${unitPid}`,
      `FragmentPath=${unitPath}`, "NeedDaemonReload=no",
      `ExecStart={ path=${node} ; argv[]=${node} ${entry} ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }`,
      `Environment=${env}`, `EnvironmentFiles=${envFiles ? `${envFiles} (ignore_errors=yes)` : ""}`, ""].join("\n"));
  };
  const manager = recording((key) => {
    // An answer queued for this command (undefined: its usual one), used up in order.
    const queued = answers.get(key);
    if (queued?.length) {
      const next = queued.shift();
      if (next) return next;
    }
    if (key === "systemctl --user show -p Version") return over.userManager === false ? ok("", 1, "Failed to connect to bus: No medium found\n") : ok("Version=259 (259-1)\n");
    if (over.userManager === false && key.startsWith("systemctl --user is-enabled ")) return ok("", 1, "Failed to connect to bus: No medium found\n");
    if (key === `systemctl --user is-enabled ${unit}`) return unitText() === undefined ? missingUnit(unit) : ok(enabled ? "enabled\n" : "disabled\n", enabled ? 0 : 1);
    if (key === "systemctl --user is-enabled openrig-daemon.service") return over.earlierUnknownHome ? ok("enabled\n") : missingUnit("openrig-daemon.service");
    if (over.earlierUnknownHome && key.startsWith("systemctl --user show openrig-daemon.service -p LoadState")) {
      return ok(["LoadState=loaded", "ActiveState=active", "SubState=running", "MainPID=4100", "FragmentPath=/home/you/.config/systemd/user/openrig-daemon.service",
        "NeedDaemonReload=no", "ExecStart={ path=/usr/bin/node ; argv[]=/usr/bin/node /usr/lib/node_modules/@openrig/cli/daemon/dist/index.js ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=4100 ; code=(null) ; status=0/0 }",
        "Environment=PATH=/usr/bin:/bin", "EnvironmentFiles=/home/you/other-home.env (ignore_errors=no)", ""].join("\n"));
    }
    if (key.startsWith(`systemctl --user show ${unit} -p LoadState`)) return showUnit();
    if (key === `systemctl --user show ${unit} -p MainPID -p ActiveState`) return ok(`MainPID=${unitPid}\nActiveState=${unitPid ? "active" : "inactive"}\n`);
    if (key === "systemctl --user daemon-reload" || key === `systemctl --user reset-failed ${unit}`) return ok();
    if (key === `systemctl --user enable ${unit}`) { enabled = true; return ok(); }
    if (key === `systemctl --user disable ${unit}`) { enabled = false; return ok(); }
    if (key === `systemctl --user disable --now ${unit}`) { enabled = false; if (unitPid) end(unitPid); unitPid = 0; return ok(); }
    if (key === `systemctl --user start ${unit}`) {
      if (over.startFails) return ok("", 1, `Job for ${unit} failed because the control process exited with error code.\n`);
      if (over.anyPort) boundPort = nextPort++;
      unitPid = nextPid++; run(unitPid); lifecycleFiles.set(STATE_FILE, record(unitPid)); return ok();
    }
    if (key === `systemctl --user stop --no-block ${unit}`) { if (unitPid) end(unitPid); unitPid = 0; return ok(); }
    if (key.startsWith("loginctl show-user")) return ok("Linger=no\n");
    throw new Error(`unexpected command: ${key}`);
  });
  const probe: StartupProbeDeps = {
    platform: "linux", exec: manager.exec, fileState: (file) => (files.has(file) ? "present" : "missing"), realpath: (file) => file,
    readText: (file) => files.get(file)?.content ?? null, userHome: "/home/you", uid: 501, user: "you", install,
  };
  const refused = () => Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  const spawn = vi.fn(() => {
    const pid = nextPid++;
    run(pid);
    return Object.assign(new EventEmitter(), { pid, exitCode: null, signalCode: null, unref: vi.fn() }) as unknown as ChildProcess;
  });
  const kill = vi.fn((pid: number) => { if (alive.has(pid)) end(pid); return true; });
  const lifecycle: LifecycleDeps = {
    acquireStartLock: () => ({ recordChild: vi.fn(), release: vi.fn() }),
    spawn: spawn as unknown as LifecycleDeps["spawn"],
    fetch: async (url: string) => {
      if (listening === undefined) throw refused();
      if (listening === wedged) throw blocked();
      if (over.anyPort && Number(new URL(url).port) !== boundPort) throw refused();
      const pid = listening;
      return { ok: true, status: 200, json: async () => ({ pid, bind: { mode: "explicit", hosts: ["127.0.0.1"], tailscaleDetected: false } }) };
    },
    isPortOccupied: async () => listening !== undefined,
    kill,
    readFile: (file) => lifecycleFiles.get(file) ?? null,
    writeFile: (file, content) => { lifecycleFiles.set(file, content); },
    removeFile: (file) => { lifecycleFiles.delete(file); },
    exists: (file) => lifecycleFiles.has(file),
    mkdirp: () => {},
    openForAppend: () => 3,
    closeFile: () => {},
    isProcessAlive: (pid) => alive.has(pid),
    processLiveness: (pid) => (pid === wedged ? "unknown" : alive.has(pid) ? "alive" : "dead"),
    sleep: async () => {},
    daemonManager: () => lookupDaemonManager(probe),
  };
  const startupFiles: StartupFiles = {
    read: (file) => files.get(file)?.content ?? null,
    write: (file, content, mode) => { files.set(file, { content, mode }); },
    remove: (file) => {
      if (refuseRemove.has(file)) throw Object.assign(new Error(`EACCES: permission denied, unlink '${file}'`), { code: "EACCES" });
      files.delete(file);
    },
    mkdirp: () => {},
  };
  const out: string[] = [];
  const err: string[] = [];
  const ctx: StartupControlDeps = {
    probe, lifecycle, files: startupFiles, xdgConfigHome: undefined,
    startOptions: over.anyPort ? { port: 0, host: "127.0.0.1", db: `${HOME}/openrig.sqlite`, readinessWaitSeconds: 2 } : { port: 7433, db: `${HOME}/openrig.sqlite` },
    now: () => new Date("2026-12-20T06:00:00.000Z"), out: (line) => out.push(line), err: (line) => err.push(line),
  };
  return {
    ctx, files, manager, spawn, kill, out, err, unit, unitPath, envFile, alive, pid: () => unitPid, port: () => boundPort, refuseRemove,
    wedge: () => { wedged = unitPid; },
    answer: (key: string, ...next: Array<ProbeRun | undefined>) => { answers.set(key, next); },
  };
}

describe("rig daemon startup on, on Linux", () => {
  it("a daemon started by hand: stopped with its receipt, the unit and private file written, enabled, and started through systemd", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld({ handDaemon: true });
    expect(await turnStartupOn(world.ctx)).toBe(true);
    expect(world.kill).toHaveBeenCalledWith(5000, "SIGTERM");
    expect(world.spawn).not.toHaveBeenCalled();
    const keys = world.manager.keys();
    expect(keys[0]).toBe("systemctl --user show -p Version");
    const order = ["systemctl --user daemon-reload", `systemctl --user enable ${world.unit}`, `systemctl --user start ${world.unit}`].map((key) => keys.indexOf(key));
    expect(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1]!))).toBe(true);
    const env = world.files.get(world.envFile)!;
    const unit = world.files.get(world.unitPath)!;
    expect(env.mode).toBe(0o600);
    expect(env.content).toContain(`OPENAI_API_KEY="${SECRET}"`);
    expect(env.content).toContain('TZ="UTC"');
    expect(env.content).toContain('TMUX="/tmp/tmux-1000/default"\n');
    expect(env.content).not.toMatch(/^SSH_AUTH_SOCK=/m);
    expect(unit.mode).toBe(0o644);
    expect(unit.content).toContain(`EnvironmentFile=-${world.envFile}`);
    expect(unit.content).not.toContain(SECRET);
    expect(world.out).toContain("Stopped the daemon (pid 5000), which was started by hand; the seats keep running.");
    expect(world.out).toContain(`On: the systemd user unit ${world.unit} starts this home's daemon at login, starts it again after a crash, and runs it now (pid ${world.pid()}). rig daemon start, stop and restart go through it.`);
    expect(world.out).toContain(`  Recorded this shell's environment for it: 4 more variables in ${world.envFile} (private, 0600), among them OPENAI_API_KEY. To change it later, run rig daemon startup on again from the shell it should have.`);
    expect(world.out).toContain("  Left out (this login): SSH_AUTH_SOCK");
    expect(world.out.some((line) => line.startsWith(`Starts at login: yes (systemd user unit ${world.unit}); matches this install: yes`))).toBe(true);
    expect(world.out).toContain("  At boot, with no login: no (linger is off: it starts when you log in and stops when you log out). Turn it on with: loginctl enable-linger you");
    expect([...world.out, ...world.err].join("\n")).not.toContain(SECRET);
  });

  it("run again with nothing changed: says it's already on, and stops or writes nothing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld();
    expect(await turnStartupOn(world.ctx)).toBe(true);
    const before = world.manager.keys().length;
    world.out.length = 0;
    expect(await turnStartupOn(world.ctx)).toBe(true);
    expect(world.out[0]).toBe(`Already on: the systemd user unit ${world.unit} starts this home's daemon at login and runs it now (pid ${world.pid()}), with this install and this shell's environment. Nothing changed.`);
    const after = world.manager.keys().slice(before);
    // Only reads: no start, stop, enable or reload (is-enabled and show are reads).
    expect(after.filter((key) => /^systemctl --user (start|stop|restart|enable|disable|daemon-reload)\b/.test(key))).toEqual([]);
  });

  it("run again from a shell whose environment changed: the daemon is stopped through systemd and started with the new one", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld();
    await turnStartupOn(world.ctx);
    const first = world.pid();
    world.ctx.probe.install.privateEnv.push(["NEW_ONE", "1"]);
    world.out.length = 0;
    expect(await turnStartupOn(world.ctx)).toBe(true);
    expect(world.manager.keys()).toContain(`systemctl --user stop --no-block ${world.unit}`);
    expect(world.out).toContain(`Stopped the daemon (pid ${first}) through the systemd user unit ${world.unit}; the seats keep running.`);
    expect(world.files.get(world.envFile)!.content).toContain('NEW_ONE="1"');
    expect(world.pid()).not.toBe(first);
  });

  it("a user manager this shell can't reach: nothing is stopped or written", async () => {
    const world = linuxWorld({ handDaemon: true, userManager: false });
    expect(await turnStartupOn(world.ctx)).toBe(false);
    expect(world.err[0]).toMatch(/^Nothing changed: the systemd user manager can't be reached from this shell \(systemctl --user show exited 1: Failed to connect to bus: No medium found\)/);
    expect(world.kill).not.toHaveBeenCalled();
    expect(world.files.size).toBe(0);
    expect(world.alive.has(5000)).toBe(true);
  });

  it("only the manager's PID read unknown when it's asked to start: the daemon runs by hand, said as partly on, never as on, and exits 1", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld({ handDaemon: true });
    world.answer(`systemctl --user show ${world.unit} -p MainPID -p ActiveState`, ok("", 1, "Failed to connect to bus: Connection timed out\n"));
    expect(await turnStartupOn(world.ctx)).toBe(false);
    expect(world.manager.keys()).not.toContain(`systemctl --user start ${world.unit}`);   // nothing was asked of the manager
    expect(world.spawn).toHaveBeenCalledOnce();                                             // the ordinary start, by hand
    const pid = (world.spawn.mock.results[0]!.value as { pid: number }).pid;
    expect(world.out.some((line) => line.startsWith("On:"))).toBe(false);
    expect(world.err).toContain(`Partly on: the systemd user unit ${world.unit} is written and turned on, so it starts this home's daemon at login, but the daemon running now (pid ${pid}) was started by hand, not by it, so it won't come back after a crash. rig daemon restart hands it to the systemd user unit once rig daemon status shows the manager answering.`);
  });

  it("systemd that won't start it: the person still has a daemon, started by hand again, and is told", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld({ handDaemon: true, startFails: true });
    expect(await turnStartupOn(world.ctx)).toBe(false);
    expect(world.spawn).toHaveBeenCalledOnce();
    expect(world.err[0]).toMatch(new RegExp(`^Couldn't turn it on: the systemd user unit ${world.unit} is written and turned on, but the manager didn't start it: systemctl --user start ${world.unit} exited 1`));
    expect(world.err[1]).toMatch(/^Started the daemon by hand again, as rig daemon start does \(pid \d+\)\.$/);
  });

  it("an earlier-named unit whose home can't be read: left as it is, and on names it with how to see whose it is", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld({ earlierUnknownHome: true });
    expect(await turnStartupOn(world.ctx)).toBe(true);
    expect(world.manager.keys().filter((key) => key.includes("openrig-daemon.service") && /\b(disable|stop|mask)\b/.test(key))).toEqual([]);
    expect(world.out).toContain(EARLIER_UNKNOWN_WORDS);
  });
});

describe("rig daemon startup off, on Linux", () => {
  it("the daemon systemd runs: stopped through it, unregistered with its files removed, and started again by hand", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld();
    await turnStartupOn(world.ctx);
    const managed = world.pid();
    world.out.length = 0;
    expect(await turnStartupOff(world.ctx)).toBe(true);
    const keys = world.manager.keys();
    expect(keys).toContain(`systemctl --user stop --no-block ${world.unit}`);
    expect(keys).toContain(`systemctl --user disable ${world.unit}`);
    expect(world.files.has(world.unitPath)).toBe(false);
    expect(world.files.has(world.envFile)).toBe(false);
    expect(world.alive.has(managed)).toBe(false);
    expect(world.spawn).toHaveBeenCalledOnce();
    expect(world.out[0]).toBe(`Stopped the daemon (pid ${managed}) through the systemd user unit ${world.unit}; the seats keep running.`);
    expect(world.out[1]).toBe(`Off: no systemd user unit starts this home's daemon now; removed ${world.unitPath} and ${world.envFile}.`);
    expect(world.out[2]).toMatch(/^Started the daemon by hand, as rig daemon start does \(pid \d+\)\. It gets this shell's environment, and no longer comes back after a crash or at login\.$/);
    expect(world.out).toContain("Starts at login: no (no systemd user unit for this home). Turn it on with: rig daemon startup on");
    world.out.length = 0;
    expect(await turnStartupOff(world.ctx)).toBe(true);
    expect(world.out).toEqual(["Already off: no systemd user unit starts this home's daemon. Nothing changed."]);
  });

  it("whether a unit starts this home's daemon can't be read: nothing is turned off, and it says what was kept and where to look", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld();
    await turnStartupOn(world.ctx);
    const managed = world.pid();
    const before = world.manager.keys().length;
    world.answer(`systemctl --user is-enabled ${world.unit}`, ok("", 1, "Failed to connect to bus: Connection timed out\n"));
    world.out.length = 0;
    world.err.length = 0;
    expect(await turnStartupOff(world.ctx)).toBe(false);
    expect(world.err).toHaveLength(1);
    const unit = world.unit.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    expect(world.err[0]).toMatch(new RegExp(`^Nothing changed: whether a systemd user unit starts this home's daemon couldn't be read \\(.+\\)\\. `
      + `Startup wasn't turned off: the systemd user unit ${unit} and any daemon running now are as they were\\. `
      + `rig daemon status shows the same read; systemctl --user show ${unit} shows what the manager has for it\\. `
      + `Once that answers, run rig daemon startup off again\\.$`));
    expect(world.out).toEqual([]);
    expect(world.files.has(world.unitPath)).toBe(true);
    expect(world.files.has(world.envFile)).toBe(true);
    expect(world.alive.has(managed)).toBe(true);
    expect(world.manager.keys().slice(before).filter((key) => /^systemctl --user (disable|stop|daemon-reload)\b/.test(key))).toEqual([]);
    expect(world.spawn).not.toHaveBeenCalled();
  });

  it("whether systemd runs a daemon now can't be read: nothing is stopped or removed, and it says why, never 'started by hand'", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld();
    await turnStartupOn(world.ctx);
    const managed = world.pid();
    const before = world.manager.keys().length;
    world.answer(`systemctl --user show ${world.unit} -p LoadState -p ActiveState -p SubState -p MainPID -p FragmentPath -p NeedDaemonReload -p ExecStart -p Environment -p EnvironmentFiles`,
      ok("", 1, "Failed to connect to bus: Connection timed out\n"));
    world.out.length = 0;
    world.err.length = 0;
    expect(await turnStartupOff(world.ctx)).toBe(false);
    expect(world.err).toEqual([`Nothing was removed: whether the systemd user unit ${world.unit} runs a daemon now couldn't be read (systemctl --user show exited 1: Failed to connect to bus: Connection timed out). Check it with rig daemon status, then run rig daemon startup off again.`]);
    expect(world.out).toEqual([]);
    expect(world.files.has(world.unitPath)).toBe(true);
    expect(world.files.has(world.envFile)).toBe(true);
    expect(world.alive.has(managed)).toBe(true);
    expect(world.manager.keys().slice(before).filter((key) => /^systemctl --user (disable|stop|daemon-reload)\b/.test(key))).toEqual([]);
    expect(world.spawn).not.toHaveBeenCalled();
  });
});

// ── A fake launchd user domain, for the macOS flows ─────────────────────────────────────────────────────────────────

const MAC_OPENRIG_HOME = "/Users/you/.openrig";
const LEGACY = "local.openrig.daemon";

/** launchd for this user: loaded jobs and their PIDs, the agents' files, and the same daemon processes as linuxWorld.
 *  `legacyStuck`: the agent under the earlier samples' name stays loaded through a bootout. `spawnWindow`: as on the Mac, a
 *  job's process can't be signalled from this user for its first 0.3 s (EPERM: launchd's spawn gives it the user's
 *  identity only as it execs), and /healthz first answers 1.3 s in. */
function macWorld(over: { legacyStuck?: boolean; spawnWindow?: boolean } = {}) {
  const install = startupInstall({
    daemonEnv: buildDaemonEnv({ PATH: "/opt/homebrew/bin:/usr/bin:/bin", HOME: "/Users/you" }, { port: 7433, db: `${MAC_OPENRIG_HOME}/openrig.sqlite` }),
    node: "/opt/homebrew/bin/node", entry: "/opt/homebrew/lib/node_modules/@openrig/cli/daemon/dist/index.js", home: MAC_OPENRIG_HOME, platform: "darwin",
  });
  const label = startupNames(MAC_OPENRIG_HOME).label;
  const agentsDir = "/Users/you/Library/LaunchAgents";
  const plistPath = `${agentsDir}/${label}.plist`;
  const legacyPath = `${agentsDir}/${LEGACY}.plist`;
  const envFile = startupEnvironmentFile(MAC_OPENRIG_HOME);
  const files = new Map<string, { content: string; mode: number }>();
  const lifecycleFiles = new Map<string, string>();
  const receiptPath = path.join(path.dirname(STATE_FILE), "daemon-shutdown.json");
  const alive = new Set<number>();
  const jobs = new Map<string, number>();
  const disabled = new Set<string>();
  // Time launchd takes while a stuck agent stays loaded: each look at it after its bootout moves the clock 5 s.
  let skew = 0;
  let stuckBootedOut = false;
  let listening: number | undefined;
  let wedged: number | undefined;
  let nextPid = 8000;
  const record = (pid: number) => JSON.stringify({ pid, port: 7433, host: "127.0.0.1", db: `${MAC_OPENRIG_HOME}/openrig.sqlite`, startedAt: new Date(Date.now() - 1000).toISOString() });
  const run = (pid: number) => { alive.add(pid); listening = pid; };
  const end = (pid: number) => {
    alive.delete(pid);
    if (listening === pid) listening = undefined;
    const now = new Date().toISOString();
    lifecycleFiles.set(receiptPath, JSON.stringify({ schema: "openrig.daemon-shutdown/v1", pid, startedAt: now, completedAt: now, outcome: "clean", phase: "complete", failures: [] }));
    if (lifecycleFiles.get(STATE_FILE)?.includes(`"pid":${pid},`)) lifecycleFiles.delete(STATE_FILE);
  };
  // What plutil reads from each agent's file: ours runs node through the environment wrapper; the earlier samples' runs node.
  const plistJson = (file: string) => file === plistPath
    ? { Label: label, ProgramArguments: ["/bin/sh", "-c", LAUNCHD_ENVIRONMENT_WRAPPER, envFile, install.node, install.entry],
      EnvironmentVariables: Object.fromEntries([[DAEMON_SUPERVISOR_ENV, "launchd"], ...install.env]), RunAtLoad: true, KeepAlive: { SuccessfulExit: false, Crashed: true } }
    : { Label: LEGACY, ProgramArguments: [install.node, install.entry], EnvironmentVariables: Object.fromEntries(install.env), RunAtLoad: true, KeepAlive: true };
  const target = (name: string) => `gui/501/${name}`;
  const printJob = (name: string) => {
    if (name === LEGACY && stuckBootedOut) skew += 5_000;
    if (!jobs.has(name)) return ok("", 113, `Bad request.\nCould not find service "${name}" in domain for user gui: 501\n`);
    const pid = jobs.get(name)!;
    return ok([`${target(name)} = {`, `\tpath = ${agentsDir}/${name}.plist`, `\tstate = ${pid ? "running" : "not running"}`, ...(pid ? [`\tpid = ${pid}`] : []), "}", ""].join("\n"));
  };
  const launchedAt = new Map<number, number>();
  const sinceLaunch = (pid: number) => (launchedAt.has(pid) ? Date.now() - launchedAt.get(pid)! : Infinity);
  const launch = (name: string) => {
    const pid = nextPid++;
    if (over.spawnWindow) launchedAt.set(pid, Date.now());
    jobs.set(name, pid); run(pid); lifecycleFiles.set(STATE_FILE, record(pid));
    return pid;
  };
  const manager = recording((key) => {
    if (key === "launchctl print gui/501") return ok("gui/501 = {\n}\n");
    if (key === "launchctl print-disabled gui/501") return ok(["\tdisabled services = {", ...[...disabled].map((name) => `\t\t"${name}" => disabled`), "\t}", ""].join("\n"));
    for (const name of [label, LEGACY]) {
      if (key === `launchctl print ${target(name)}`) return printJob(name);
      if (key === `launchctl bootout ${target(name)}`) {
        if (!jobs.has(name)) return ok("", 3, "Boot-out failed: 3: No such process\n");
        if (over.legacyStuck && name === LEGACY) { stuckBootedOut = true; return ok(); }
        const pid = jobs.get(name)!;
        if (pid) end(pid);
        jobs.delete(name);
        return ok();
      }
      if (key === `launchctl disable ${target(name)}`) { disabled.add(name); return ok(); }
      if (key === `launchctl enable ${target(name)}`) { disabled.delete(name); return ok(); }
      if (key === `launchctl kickstart ${target(name)}`) { launch(name); return ok(); }
      // SIGTERM: the daemon's own shutdown records its receipt and exits 0, which KeepAlive's SuccessfulExit false doesn't restart.
      if (key === `launchctl kill SIGTERM ${target(name)}`) { const pid = jobs.get(name); if (pid) { end(pid); jobs.set(name, 0); } return ok(); }
      // kickstart -k kills the running instance (no shutdown runs, so no receipt), then starts it.
      if (key === `launchctl kickstart -k ${target(name)}`) {
        const pid = jobs.get(name);
        if (pid) { alive.delete(pid); if (listening === pid) listening = undefined; }
        launch(name);
        return ok();
      }
    }
    if (key === `launchctl bootstrap gui/501 ${plistPath}`) { launch(label); return ok(); }
    const converted = key.match(/^plutil -convert json -o - (.*)$/);
    if (converted && files.has(converted[1]!)) return ok(JSON.stringify(plistJson(converted[1]!)));
    throw new Error(`unexpected command: ${key}`);
  });
  const probe: StartupProbeDeps = {
    platform: "darwin", exec: manager.exec, fileState: (file) => (files.has(file) ? "present" : "missing"), realpath: (file) => file,
    readText: (file) => files.get(file)?.content ?? null, userHome: "/Users/you", uid: 501, user: "you", install,
  };
  const spawn = vi.fn(() => {
    const pid = nextPid++;
    run(pid);
    return Object.assign(new EventEmitter(), { pid, exitCode: null, signalCode: null, unref: vi.fn() }) as unknown as ChildProcess;
  });
  const kill = vi.fn((pid: number) => { if (alive.has(pid)) end(pid); return true; });
  const lifecycle: LifecycleDeps = {
    acquireStartLock: () => ({ recordChild: vi.fn(), release: vi.fn() }),
    spawn: spawn as unknown as LifecycleDeps["spawn"],
    fetch: async () => {
      if (listening === undefined || sinceLaunch(listening) < 1300) throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
      if (listening === wedged) throw blocked();
      const pid = listening;
      return { ok: true, status: 200, json: async () => ({ pid, bind: { mode: "explicit", hosts: ["127.0.0.1"], tailscaleDetected: false } }) };
    },
    isPortOccupied: async () => listening !== undefined,
    kill,
    readFile: (file) => lifecycleFiles.get(file) ?? null,
    writeFile: (file, content) => { lifecycleFiles.set(file, content); },
    removeFile: (file) => { lifecycleFiles.delete(file); },
    exists: (file) => lifecycleFiles.has(file),
    mkdirp: () => {},
    openForAppend: () => 3,
    closeFile: () => {},
    isProcessAlive: (pid) => alive.has(pid) && sinceLaunch(pid) >= 300,
    processLiveness: (pid) => (pid === wedged || (alive.has(pid) && sinceLaunch(pid) < 300) ? "unknown" : alive.has(pid) ? "alive" : "dead"),
    sleep: async () => {},
    daemonManager: () => lookupDaemonManager(probe),
  };
  const startupFiles: StartupFiles = {
    read: (file) => files.get(file)?.content ?? null,
    write: (file, content, mode) => { files.set(file, { content, mode }); },
    remove: (file) => { files.delete(file); },
    mkdirp: () => {},
  };
  const out: string[] = [];
  const err: string[] = [];
  const ctx: StartupControlDeps = {
    probe, lifecycle, startOptions: { port: 7433, db: `${MAC_OPENRIG_HOME}/openrig.sqlite` }, files: startupFiles, xdgConfigHome: undefined,
    now: () => new Date("2026-12-20T06:00:00.000Z"), out: (line) => out.push(line), err: (line) => err.push(line),
  };
  /** As if rig daemon startup on had run: this home's agent and private file, loaded, running the daemon. */
  const registered = () => {
    files.set(plistPath, { content: "<plist/>", mode: 0o644 });
    files.set(envFile, { content: renderEnvironmentFile(install.privateEnv, "2026-12-20T05:00:00.000Z"), mode: 0o600 });
    return launch(label);
  };
  /** The earlier samples' agent for this home, loaded (its daemon isn't running). */
  const legacyRegistered = () => {
    files.set(legacyPath, { content: "<plist/>", mode: 0o644 });
    jobs.set(LEGACY, 0);
  };
  return { ctx, files, manager, spawn, out, err, label, plistPath, legacyPath, envFile, alive, jobs, registered, legacyRegistered, wedge: (pid: number) => { wedged = pid; }, skew: () => skew };
}

// ── controls: each case fails before its fix ────────────────────────────────────────────────────────────────────────

describe("rig daemon restart through launchd: the daemon it replaces shuts down on its own first", () => {
  it("SIGTERM runs its shutdown, which records its receipt, and the agent starts the new one: the restart reads as a clean drain", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = macWorld();
    const first = world.registered();
    const restarted = await restartDaemon({ port: 7433 }, world.ctx.lifecycle);
    expect(restarted).toMatchObject({ how: "manager", previousPid: first, drain: { clean: true } });
    expect(restarted.started.pid).not.toBe(first);
    expect(world.manager.keys()).toContain(`launchctl kill SIGTERM gui/501/${world.label}`);
    expect(world.manager.keys()).not.toContain(`launchctl kickstart -k gui/501/${world.label}`);
  });
});

describe("rig daemon startup on with daemon.port 0: readiness is checked where the manager's daemon listens", () => {
  it("the daemon picks its own port; on waits for it there, never on the default port", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld({ anyPort: true });
    expect(await turnStartupOn(world.ctx)).toBe(true);
    expect(world.port()).toBe(45000);
    expect(world.out).toContain(`On: the systemd user unit ${world.unit} starts this home's daemon at login, starts it again after a crash, and runs it now (pid ${world.pid()}). rig daemon start, stop and restart go through it.`);
    expect(world.err).toEqual([]);
  });
});

describe("rig daemon startup on, macOS: launchd's job can't be signalled for a moment after it's spawned", () => {
  it("on waits for the job launchd runs, within its readiness budget, and says it's on (exit 0), never 'ended before it was ready'", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = macWorld({ spawnWindow: true });
    expect(await turnStartupOn(world.ctx)).toBe(true);
    const pid = world.jobs.get(world.label)!;
    expect(world.out).toContain(`On: the launchd agent ${world.label} starts this home's daemon at login, starts it again after a crash, and runs it now (pid ${pid}). rig daemon start, stop and restart go through it.`);
    expect(world.err.join("\n")).not.toContain("ended before it was ready");
  });
});

describe("rig daemon startup off when this shell can't confirm the manager's daemon answers", () => {
  it("Linux: the daemon systemd runs is stopped through it, judged by its PID, and handed back; never 'isn't running'", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld();
    await turnStartupOn(world.ctx);
    const managed = world.pid();
    world.wedge();
    world.out.length = 0;
    expect(await turnStartupOff(world.ctx)).toBe(true);
    expect(world.manager.keys()).toContain(`systemctl --user stop --no-block ${world.unit}`);
    expect(world.alive.has(managed)).toBe(false);
    expect(world.spawn).toHaveBeenCalledOnce();
    expect(world.out[0]).toBe(`Stopped the daemon the systemd user unit ${world.unit} ran (pid ${managed}) through it; this shell couldn't confirm it answers (Daemon could not be checked: the health probe was blocked (EPERM).), so its shutdown wasn't checked. The seats keep running.`);
    expect(world.out[1]).toBe(`Off: no systemd user unit starts this home's daemon now; removed ${world.unitPath} and ${world.envFile}.`);
    expect(world.out[2]).toMatch(/^Started the daemon by hand, as rig daemon start does \(pid \d+\)\. It gets this shell's environment, and no longer comes back after a crash or at login\.$/);
    expect(world.out.join("\n")).not.toContain("isn't running");
  });

  it("Linux: a stop through systemd that doesn't end that PID removes nothing and says it isn't known", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld();
    await turnStartupOn(world.ctx);
    const managed = world.pid();
    world.wedge();
    world.answer(`systemctl --user stop --no-block ${world.unit}`, ok());
    world.out.length = 0;
    world.err.length = 0;
    expect(await turnStartupOff(world.ctx)).toBe(false);
    expect(world.alive.has(managed)).toBe(true);
    expect(world.files.has(world.unitPath)).toBe(true);
    expect(world.manager.keys()).not.toContain(`systemctl --user disable ${world.unit}`);
    expect(world.spawn).not.toHaveBeenCalled();
    expect(world.err).toEqual([`Nothing was removed: the systemd user unit ${world.unit} runs a daemon (pid ${managed}) and this shell couldn't confirm it answers (Daemon could not be checked: the health probe was blocked (EPERM).); whether it stopped isn't known (pid ${managed} was still there 12s after the systemd user unit ${world.unit} was asked to stop it). Check it with rig daemon status, then run rig daemon startup off again.`]);
  });

  it("macOS: the agent's daemon is booted out through launchd and handed back, so the person isn't left with none", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = macWorld();
    const managed = world.registered();
    world.wedge(managed);
    expect(await turnStartupOff(world.ctx)).toBe(true);
    expect(world.manager.keys()).toContain(`launchctl bootout gui/501/${world.label}`);
    expect(world.alive.has(managed)).toBe(false);
    expect(world.spawn).toHaveBeenCalledOnce();
    expect(world.files.has(world.plistPath)).toBe(false);
    expect(world.files.has(world.envFile)).toBe(false);
    expect(world.out[0]).toBe(`Stopped the daemon the launchd agent ${world.label} ran (pid ${managed}) through it; this shell couldn't confirm it answers (Daemon could not be checked: the health probe was blocked (EPERM).), so its shutdown wasn't checked. The seats keep running.`);
    expect(world.out[2]).toMatch(/^Started the daemon by hand, as rig daemon start does \(pid \d+\)\./);
    expect(world.out.join("\n")).not.toContain("isn't running");
  });
});

describe("partial registration and rollback results are reported as they are", () => {
  it("on: a failed enable whose rollback can't remove the unit file says so, still puts back the private file, and names what's left", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld({ handDaemon: true });
    world.answer(`systemctl --user enable ${world.unit}`, ok("", 1, "Failed to enable unit: Access denied\n"));
    world.answer("systemctl --user daemon-reload", undefined, ok("", 1, "Failed to reload daemon: Access denied\n"));
    world.refuseRemove.add(world.unitPath);
    expect(await turnStartupOn(world.ctx)).toBe(false);
    // The private file is put back (here: removed, as it wasn't there) although the unit file's restore failed first.
    expect(world.files.has(world.envFile)).toBe(false);
    expect(world.err[0]).toBe(`Couldn't turn it on: systemctl --user enable ${world.unit} exited 1: Failed to enable unit: Access denied. Not everything was put back: ${world.unitPath} couldn't be put back (EACCES: permission denied, unlink '${world.unitPath}'); systemctl --user daemon-reload exited 1: Failed to reload daemon: Access denied. The systemd user unit ${world.unit} is still there, but doesn't start at login (it is disabled).`);
    expect(world.err.join("\n")).not.toContain("put back as they were");
    expect(world.err[1]).toMatch(/^Started the daemon by hand again, as rig daemon start does \(pid \d+\)\.$/);
  });

  it("on: a rollback that worked says so only after reading the files and the registration back", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld({ handDaemon: true });
    world.answer(`systemctl --user enable ${world.unit}`, ok("", 1, "Failed to enable unit: Access denied\n"));
    expect(await turnStartupOn(world.ctx)).toBe(false);
    expect(world.files.size).toBe(0);
    expect(world.err[0]).toBe(`Couldn't turn it on: systemctl --user enable ${world.unit} exited 1: Failed to enable unit: Access denied. The files were put back as they were, and the registration reads as it did before.`);
  });

  it("off: a disable that fails after the stop hands the daemon back without saying it no longer starts at login", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld();
    await turnStartupOn(world.ctx);
    world.answer(`systemctl --user disable ${world.unit}`, ok("", 1, "Failed to disable unit: Access denied\n"));
    world.out.length = 0;
    world.err.length = 0;
    expect(await turnStartupOff(world.ctx)).toBe(false);
    expect(world.err).toEqual([
      `Couldn't remove the registration: systemctl --user disable ${world.unit} exited 1: Failed to disable unit: Access denied`,
      `The systemd user unit ${world.unit} is still there and starts this home's daemon at login.`,
    ]);
    expect(world.out[1]).toMatch(/^Started it by hand, as rig daemon start does \(pid \d+\)\. It gets this shell's environment, and doesn't come back after a crash; the registration above wasn't removed, so it can start one at the next login\. Run rig daemon startup off again\.$/);
    expect(world.out.join("\n")).not.toContain("no longer comes back");
  });

  it("off: disabled, but its file can't be removed: the read-back and the hand start agree it doesn't start at login", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld();
    await turnStartupOn(world.ctx);
    world.refuseRemove.add(world.unitPath);
    world.out.length = 0;
    world.err.length = 0;
    expect(await turnStartupOff(world.ctx)).toBe(false);
    expect(world.manager.keys()).toContain(`systemctl --user disable ${world.unit}`);
    expect(world.files.has(world.unitPath)).toBe(true);
    expect(world.spawn).toHaveBeenCalledOnce();
    expect(world.err).toEqual([
      `Couldn't remove the registration: EACCES: permission denied, unlink '${world.unitPath}'`,
      `The systemd user unit ${world.unit} is still there, but doesn't start at login (it is disabled).`,
    ]);
    expect(world.out[1]).toMatch(/^Started it by hand, as rig daemon start does \(pid \d+\)\. It gets this shell's environment, and no longer comes back after a crash or at login; the registration above is turned off, but its file is still there: run rig daemon startup off again to remove it\.$/);
    expect(world.out.join("\n")).not.toContain("can start one at the next login");
  });

  it("off: its file can't be removed and the read-back can't tell whether it starts at login: the hand start says so", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld();
    await turnStartupOn(world.ctx);
    world.refuseRemove.add(world.unitPath);
    // From the refused removal on, the user manager stops answering is-enabled.
    const exec = world.ctx.probe.exec;
    const remove = world.ctx.files.remove;
    let refused = false;
    world.ctx.files.remove = (file) => { try { remove(file); } catch (error) { refused = true; throw error; } };
    world.ctx.probe.exec = async (file, args, opts) => (refused && args.includes("is-enabled") ? ok("", 1, "Failed to connect to bus: No medium found\n") : exec(file, args, opts));
    world.out.length = 0;
    world.err.length = 0;
    expect(await turnStartupOff(world.ctx)).toBe(false);
    expect(world.err[1]).toMatch(new RegExp(`^Whether a systemd user unit starts this home's daemon at login couldn't be read \\(`));
    expect(world.out[1]).toMatch(/^Started it by hand, as rig daemon start does \(pid \d+\)\. It gets this shell's environment, and doesn't come back after a crash; whether the registration above starts one at the next login couldn't be read\. Check it with rig daemon status, then run rig daemon startup off again\.$/);
    expect(world.out.join("\n")).not.toContain("wasn't removed");
  });

  it("on, macOS: the earlier samples' agent still loaded after bootout isn't reported as turned off, and nothing is written", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = macWorld({ legacyStuck: true });
    world.legacyRegistered();
    // launchd is given its 15 s to unload it: the clock moves only while it's looked at, so the daemon's own status check
    // (with deadlines of its own) reads as it would.
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + world.skew());
    expect(await turnStartupOn(world.ctx)).toBe(false);
    expect(world.out.join("\n")).not.toContain("Turned off the launchd agent");
    expect(world.files.has(world.plistPath)).toBe(false);
    expect(world.files.has(world.envFile)).toBe(false);
    expect(world.manager.keys()).toContain(`launchctl disable gui/501/${LEGACY}`);
    expect(world.err).toContain(`Couldn't turn it on: the registration under the earlier samples' name couldn't be turned off (the launchd agent ${LEGACY} (the name the earlier samples used) isn't fully turned off: launchd still has it loaded after launchctl bootout. It's disabled, so it doesn't load at the next login. To finish: launchctl bootout gui/501/${LEGACY}). Nothing was written.`);
  });
});

describe("an earlier-named linked unit that's already stopped, where disable --now removes it and then exits 5", () => {
  const EARLIER = "openrig-daemon.service";
  const NOT_LOADED_AFTER_DISABLE = ok("", 5, `Removed "/home/you/.config/systemd/user/default.target.wants/${EARLIER}".\nRemoved "/home/you/.config/systemd/user/${EARLIER}".\nFailed to stop ${EARLIER}: Unit ${EARLIER} not loaded.\n`);

  /** A linked unit for this home: disable --now takes both links, then finds no unit to stop. `after`: what the
   *  manager reads once that has run. */
  function withLinkedEarlier(over: { disable?: ProbeRun; after?: { enabled?: ProbeRun; show?: ProbeRun } } = {}) {
    const world = linuxWorld();
    const exec = world.ctx.probe.exec;
    let removed = false;
    const ran: string[] = [];
    world.ctx.probe.exec = async (file, args, opts) => {
      const key = [file, ...args].join(" ");
      if (!key.includes(EARLIER)) return exec(file, args, opts);
      ran.push(key);
      if (key === `systemctl --user disable --now ${EARLIER}`) { removed = true; return over.disable ?? NOT_LOADED_AFTER_DISABLE; }
      if (key === `systemctl --user is-enabled ${EARLIER}`) return removed ? over.after?.enabled ?? ok("not-found\n", 4) : ok("enabled\n");
      if (key === `systemctl --user show ${EARLIER} -p ActiveState -p MainPID`) return over.after?.show ?? ok("MainPID=0\nActiveState=inactive\n");
      return ok(["LoadState=loaded", "ActiveState=inactive", "SubState=dead", "MainPID=0", `FragmentPath=/home/you/.config/systemd/user/${EARLIER}`,
        "NeedDaemonReload=no", "ExecStart={ path=/usr/bin/node ; argv[]=/usr/bin/node /usr/lib/node_modules/@openrig/cli/daemon/dist/index.js ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }",
        `Environment=OPENRIG_HOME=${HOME}`, "EnvironmentFiles=", ""].join("\n"));
    };
    return { ...world, ran };
  }
  const turnedOff = `Turned off the systemd user unit ${EARLIER} (the name the earlier samples used)`;

  it("on: it's turned off, and this home's unit is written and started", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = withLinkedEarlier();
    expect(await turnStartupOn(world.ctx)).toBe(true);
    expect(world.ran).toContain(`systemctl --user disable --now ${EARLIER}`);
    expect(world.out.join("\n")).toContain(turnedOff);
    expect(world.files.has(world.unitPath)).toBe(true);
    expect(world.pid()).not.toBe(0);
  });

  it("off: it's turned off, and startup reads as off", async () => {
    const world = withLinkedEarlier();
    expect(await turnStartupOff(world.ctx)).toBe(true);
    expect(world.out.join("\n")).toContain(turnedOff);
    expect(world.err).toEqual([]);
  });

  it.each<[string, Parameters<typeof withLinkedEarlier>[0]]>([
    ["it still runs", { after: { show: ok("MainPID=4100\nActiveState=active\n") } }],
    ["it's still stopping", { after: { show: ok("MainPID=4100\nActiveState=deactivating\n") } }],
    ["whether it runs can't be read", { after: { show: ok("", 1, "Failed to connect to bus: No medium found\n") } }],
    ["it's still enabled", { after: { enabled: ok("enabled\n") } }],
    ["whether it's registered can't be read", { after: { enabled: ok("", 1, "Failed to connect to bus: No medium found\n") } }],
    ["the failure is another one", { disable: ok("", 1, "Failed to disable unit: Access denied\n") }],
    ["systemctl timed out", { disable: { code: null, stdout: "", stderr: `Unit ${EARLIER} not loaded.\n`, failure: "systemctl timed out after 30 s" } }],
  ])("on: still fails, writing nothing, when %s", async (_why, over) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = withLinkedEarlier(over);
    expect(await turnStartupOn(world.ctx)).toBe(false);
    expect(world.out.join("\n")).not.toContain(turnedOff);
    expect(world.files.size).toBe(0);
    expect(world.err[0]).toContain("the registration under the earlier samples' name couldn't be turned off");
  });
});

describe("a stop that fell back to SIGTERM says so on success too", () => {
  it("on again: the manager's stop fails, SIGTERM stops it cleanly, and on says so, never 'started by hand'", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld();
    await turnStartupOn(world.ctx);
    const first = world.pid();
    world.ctx.probe.install.privateEnv.push(["NEW_ONE", "1"]);
    world.answer(`systemctl --user stop --no-block ${world.unit}`, ok("", 1, "Failed to stop unit: Transport endpoint is not connected\n"));
    world.out.length = 0;
    expect(await turnStartupOn(world.ctx)).toBe(true);
    expect(world.kill).toHaveBeenCalledWith(first, "SIGTERM");
    expect(world.out[0]).toBe(`Stopped the daemon (pid ${first}); the seats keep running.`);
    expect(world.err).toContain(`Warning: The systemd user unit ${world.unit} runs this daemon, but asking it to stop the daemon failed (systemctl --user stop --no-block ${world.unit} exited 1: Failed to stop unit: Transport endpoint is not connected. See: systemctl --user status ${world.unit}), so it was sent SIGTERM instead. A clean stop exits 0, which the manager doesn't restart; it still starts the daemon at the next login.`);
  });
});

describe("rig destroy retires this home's registration with off's own steps, and never starts a daemon", () => {
  it("Linux: disabled, the unit and the private file removed; no daemon started, nothing left to do", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld();
    await turnStartupOn(world.ctx);
    await stopForDestroy(world);
    const spawned = world.spawn.mock.calls.length;
    const before = world.manager.keys().length;
    const retired = await retireStartupRegistration({ probe: world.ctx.probe, files: world.ctx.files, xdgConfigHome: undefined });
    const ran = world.manager.keys().slice(before);
    expect(ran).toContain(`systemctl --user disable --now ${world.unit}`);
    expect(ran).toContain("systemctl --user daemon-reload");
    expect(ran.filter((key) => /^systemctl --user (start|restart)\b/.test(key))).toEqual([]);
    expect(world.spawn.mock.calls.length).toBe(spawned);
    expect(world.files.has(world.unitPath)).toBe(false);
    expect(world.files.has(world.envFile)).toBe(false);
    expect(retired).toEqual({ lines: [`Removed the systemd user unit ${world.unit} that started this home's daemon at login, and its private environment file.`], remaining: [] });
  });

  it("Linux, no user manager from this shell: the files go (nothing starts at the next login), and the manager's commands are named", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld();
    await turnStartupOn(world.ctx);
    await stopForDestroy(world);
    world.answer("systemctl --user show -p Version", ok("", 1, "Failed to connect to bus: No medium found\n"));
    const retired = await retireStartupRegistration({ probe: world.ctx.probe, files: world.ctx.files, xdgConfigHome: undefined });
    expect(world.files.has(world.unitPath)).toBe(false);
    expect(world.files.has(world.envFile)).toBe(false);
    expect(retired.lines).toEqual([`The systemd user unit ${world.unit} that starts this home's daemon couldn't be unregistered: the systemd user manager can't be reached from this shell (systemctl --user show exited 1: Failed to connect to bus: No medium found). Run it from a login shell of this user, where XDG_RUNTIME_DIR is set. Removed ${world.unitPath} and ${world.envFile}, so it doesn't start a daemon at the next login. Finish from a login of this user with the commands below.`]);
    expect(retired.remaining).toEqual([`systemctl --user disable --now ${world.unit}`, "systemctl --user daemon-reload"]);
  });

  it("Linux, no user manager from this shell and the unit's file can't be removed: removing only the private file never claims nothing starts at the next login", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld();
    await turnStartupOn(world.ctx);
    await stopForDestroy(world);
    world.answer("systemctl --user show -p Version", ok("", 1, "Failed to connect to bus: No medium found\n"));
    world.refuseRemove.add(world.unitPath);
    const retired = await retireStartupRegistration({ probe: world.ctx.probe, files: world.ctx.files, xdgConfigHome: undefined });
    expect(world.files.has(world.unitPath)).toBe(true);
    expect(world.files.has(world.envFile)).toBe(false);
    expect(retired.lines.join("\n")).not.toContain("doesn't start a daemon at the next login");
    expect(retired.lines.at(-1)).toContain(`Removed ${world.envFile}. Finish from a login of this user with the commands below.`);
    expect(retired.remaining).toContain(`rm -f ${world.unitPath}`);
  });

  it("Linux, systemd starting the daemon again after destroy's stop: the unit is stopped with its retirement, so no daemon outlives the state", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld();
    await turnStartupOn(world.ctx);
    await stopForDestroy(world);
    // Restart=on-failure brings up a replacement after destroy's stop, which found none running.
    await world.ctx.probe.exec("systemctl", ["--user", "start", world.unit]);
    const replacement = world.pid();
    expect(replacement).not.toBe(0);
    const retired = await retireStartupRegistration({ probe: world.ctx.probe, files: world.ctx.files, xdgConfigHome: undefined });
    expect(world.manager.keys()).toContain(`systemctl --user disable --now ${world.unit}`);
    expect(world.pid()).toBe(0);
    expect(world.alive.has(replacement)).toBe(false);
    expect(retired.remaining).toEqual([]);
  });

  it("macOS: booted out, the agent's file and the private file removed", async () => {
    const world = macWorld();
    world.registered();
    world.jobs.set(world.label, 0);
    const retired = await retireStartupRegistration({ probe: world.ctx.probe, files: world.ctx.files, xdgConfigHome: undefined });
    expect(world.manager.keys()).toContain(`launchctl bootout gui/501/${world.label}`);
    expect(world.jobs.has(world.label)).toBe(false);
    expect(world.files.size).toBe(0);
    expect(world.spawn).not.toHaveBeenCalled();
    expect(retired).toEqual({ lines: [`Removed the launchd agent ${world.label} that started this home's daemon at login, and its private environment file.`], remaining: [] });
  });

  it("macOS, only the earlier samples' agent for this home: turned off (its file stays), and nothing claimed about this home's own", async () => {
    const world = macWorld();
    world.legacyRegistered();
    const retired = await retireStartupRegistration({ probe: world.ctx.probe, files: world.ctx.files, xdgConfigHome: undefined });
    expect(world.manager.keys()).toContain(`launchctl disable gui/501/${LEGACY}`);
    expect(world.jobs.has(LEGACY)).toBe(false);
    expect(world.files.has(world.legacyPath)).toBe(true);
    expect(retired).toEqual({
      lines: [`Turned off the launchd agent ${LEGACY} (the name the earlier samples used), so it doesn't also start this home's daemon at login. Its file stays at ${world.legacyPath}; you can delete it.`],
      remaining: [],
    });
  });

  it("nothing registered: only a private file left behind is removed, and nothing is said otherwise", async () => {
    const world = linuxWorld();
    expect(await retireStartupRegistration({ probe: world.ctx.probe, files: world.ctx.files, xdgConfigHome: undefined })).toEqual({ lines: [], remaining: [] });
    world.files.set(world.envFile, { content: "# left\n", mode: 0o600 });
    expect(await retireStartupRegistration({ probe: world.ctx.probe, files: world.ctx.files, xdgConfigHome: undefined })).toEqual({ lines: [`Removed ${world.envFile}.`], remaining: [] });
    expect(world.files.size).toBe(0);
  });

  it("nothing registered, on systemd 252 or earlier: nothing is said about a login unit, as on 253", async () => {
    const world = linuxWorld({ systemd252: true });
    expect(await retireStartupRegistration({ probe: world.ctx.probe, files: world.ctx.files, xdgConfigHome: undefined })).toEqual({ lines: [], remaining: [] });
    expect(world.manager.keys().filter((key) => /^systemctl --user (disable|daemon-reload)\b/.test(key))).toEqual([]);
  });

  it("nothing registered, and no user manager from this shell (a container, a sudo -u shell): nothing is said about a login unit", async () => {
    const world = linuxWorld({ userManager: false });
    expect(await retireStartupRegistration({ probe: world.ctx.probe, files: world.ctx.files, xdgConfigHome: undefined })).toEqual({ lines: [], remaining: [] });
  });

  it("Linux, beside an earlier-named unit whose home can't be read: this home's unit goes, and the other is named with how to look, never told to be disabled", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld({ earlierUnknownHome: true });
    await turnStartupOn(world.ctx);
    await stopForDestroy(world);
    const before = world.manager.keys().length;
    const retired = await retireStartupRegistration({ probe: world.ctx.probe, files: world.ctx.files, xdgConfigHome: undefined });
    const ran = world.manager.keys().slice(before);
    expect(ran).toContain(`systemctl --user disable --now ${world.unit}`);
    expect(ran.filter((key) => key.includes("openrig-daemon.service") && /\b(disable|stop|mask)\b/.test(key))).toEqual([]);
    expect(retired).toEqual({ lines: [`Removed the systemd user unit ${world.unit} that started this home's daemon at login, and its private environment file.`, EARLIER_UNKNOWN_WORDS], remaining: [] });
  });

  it("Linux, only an earlier-named unit whose home can't be read: nothing of this home's is there, so nothing runs; it's named with how to look", async () => {
    const world = linuxWorld({ earlierUnknownHome: true });
    expect(await retireStartupRegistration({ probe: world.ctx.probe, files: world.ctx.files, xdgConfigHome: undefined })).toEqual({ lines: [EARLIER_UNKNOWN_WORDS], remaining: [] });
    expect(world.manager.keys().filter((key) => /^systemctl --user (disable|daemon-reload|stop|reset-failed)\b/.test(key))).toEqual([]);
  });
});

describe("rig daemon start on a home with no login registration, on systemd 252 or earlier", () => {
  it("starts the daemon by hand and says nothing about an OS manager, as on 253", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld({ systemd252: true });
    await startDaemon(world.ctx.startOptions, world.ctx.lifecycle);
    expect(world.spawn).toHaveBeenCalledTimes(1);
    expect(said.mock.calls.flat().join("\n")).not.toContain("OS manager");
  });

  it("no user manager from this shell and no unit file for this home: starts the daemon by hand and says nothing about an OS manager", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld({ userManager: false });
    await startDaemon(world.ctx.startOptions, world.ctx.lifecycle);
    expect(world.spawn).toHaveBeenCalledTimes(1);
    expect(said.mock.calls.flat().join("\n")).not.toContain("OS manager");
  });
});

/** What rig destroy does before it retires the registration: stops the daemon (here through systemd). */
async function stopForDestroy(world: ReturnType<typeof linuxWorld>): Promise<void> {
  await world.ctx.lifecycle.daemonManager!().then(async (lookup) => { if ("manager" in lookup && lookup.manager) await lookup.manager.stop(); });
}

describe("a stop that fails while the manager may already run another daemon: the manager's own read decides, not a stale record", () => {
  /** The stop fails after the daemon it stopped (the unit's) is gone, leaving its daemon.json, as an unclean stop does; the
   *  manager's next MainPID read gives `after` (0: none). */
  const failedStop = (world: ReturnType<typeof linuxWorld>, after: number) => vi.spyOn(lifecycleModule, "stopDaemon").mockImplementation(async (deps) => {
    const record = deps.readFile(STATE_FILE);
    deps.kill(world.pid(), "SIGTERM");
    if (record) deps.writeFile(STATE_FILE, record);
    world.answer(`systemctl --user show ${world.unit} -p MainPID -p ActiveState`, ok(`MainPID=${after}\nActiveState=${after ? "active" : "inactive"}\n`));
    throw new Error("its shutdown receipt names no clean stop");
  });

  it("off: the manager runs another daemon after the failed stop: nothing is removed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld();
    await turnStartupOn(world.ctx);
    world.out.length = 0;
    world.err.length = 0;
    failedStop(world, 6100);
    expect(await turnStartupOff(world.ctx)).toBe(false);
    expect(world.err).toEqual([`Nothing changed: the daemon the manager runs didn't stop (the systemd user unit ${world.unit} runs pid 6100 now). its shutdown receipt names no clean stop`]);
    expect(world.files.has(world.unitPath)).toBe(true);
    expect(world.files.has(world.envFile)).toBe(true);
  });

  it("off: the manager runs none after the failed stop: it goes on, as before", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld();
    await turnStartupOn(world.ctx);
    world.out.length = 0;
    world.err.length = 0;
    failedStop(world, 0);
    await turnStartupOff(world.ctx);
    expect(world.err[0]).toBe("The daemon stopped, but its stop isn't confirmed clean: its shutdown receipt names no clean stop");
    expect(world.out.some((line) => line.startsWith("Off: "))).toBe(true);
    expect(world.files.has(world.unitPath)).toBe(false);
  });

  it("on again, with the manager running another daemon after the failed stop: nothing is written", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const world = linuxWorld();
    await turnStartupOn(world.ctx);
    // The private file is gone, so on writes the files again and restarts the daemon through the manager.
    world.files.delete(world.envFile);
    world.out.length = 0;
    world.err.length = 0;
    failedStop(world, 6100);
    expect(await turnStartupOn(world.ctx)).toBe(false);
    expect(world.err).toEqual([`Nothing changed: the daemon that runs now didn't stop (the systemd user unit ${world.unit} runs pid 6100 now). its shutdown receipt names no clean stop`]);
    expect(world.files.has(world.envFile)).toBe(false);
  });
});
