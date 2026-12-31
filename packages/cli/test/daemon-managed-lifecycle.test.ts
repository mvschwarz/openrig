// Once `rig daemon startup on` registered this home's daemon, the OS manager is its one owner: a start goes through it, and a
// stop or restart goes through whichever manager runs the daemon now, so it isn't started again behind a stop and no second
// daemon races it for the port. Without a registration (or one that isn't on and matching), everything is as before.
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import {
  LOG_FILE,
  ManagedStartError,
  STATE_FILE,
  restartDaemon,
  startDaemon,
  stopDaemon,
  type DaemonManager,
  type DaemonManagerLookup,
  type LifecycleDeps,
  type StopReport,
} from "../src/daemon-lifecycle.js";
import { daemonCommand, flagsTheManagerCantCarry } from "../src/commands/daemon.js";

afterEach(() => { vi.restoreAllMocks(); process.exitCode = undefined; });

const RECEIPT = path.join(path.dirname(STATE_FILE), "daemon-shutdown.json");

const TAILNET = "100.64.0.9";

/** Daemon processes, their files and a fake manager: a process listens and answers /healthz with its PID while it runs.
 *  `anyPort`: the manager's daemon was given port 0, so it binds a free port of its own (and, with the default bind, its
 *  tailnet listener on another), while an unrelated daemon answers on the default port 7433. */
function world(over: { lookup?: (manager: DaemonManager) => DaemonManagerLookup; handRunning?: number; managerRunning?: boolean; startEnds?: string; anyPort?: "explicit" | "default" } = {}) {
  const files = new Map<string, string>();
  const alive = new Set<number>();
  let listening: number | undefined;
  let main: number | null = null;
  let next = 7000;
  let port = 7433;
  let tailnetPort = 7433;
  let nextPort = 46000;
  const record = (pid: number) => JSON.stringify({ pid, port, host: "127.0.0.1", db: "/home/you/.openrig/openrig.sqlite", startedAt: new Date(Date.now() - 1000).toISOString() });
  const run = (pid: number) => { alive.add(pid); listening = pid; };
  const end = (pid: number) => {
    alive.delete(pid);
    if (listening === pid) listening = undefined;
    if (main === pid) main = null;
    const now = new Date().toISOString();
    files.set(RECEIPT, JSON.stringify({ schema: "openrig.daemon-shutdown/v1", pid, startedAt: now, completedAt: now, outcome: "clean", phase: "complete", failures: [] }));
    if (files.get(STATE_FILE)?.includes(`"pid":${pid},`)) files.delete(STATE_FILE);
  };
  const managedStart = () => {
    const pid = next++;
    if (over.startEnds) { files.set(LOG_FILE, `${files.get(LOG_FILE) ?? ""}${over.startEnds}\n`); return; }
    if (over.anyPort) { port = nextPort++; tailnetPort = over.anyPort === "default" ? nextPort++ : port; }
    main = pid; run(pid); files.set(STATE_FILE, record(pid));
  };
  const manager: DaemonManager & { calls: string[] } = {
    kind: "systemd", describe: "systemd user unit openrig-daemon-abc.service", afterStop: "it starts again at the next login, or now with rig daemon start",
    calls: [],
    mainPid: vi.fn(async () => main),
    start: vi.fn(async () => { manager.calls.push("start"); managedStart(); }),
    stop: vi.fn(async () => { manager.calls.push("stop"); if (main !== null) end(main); }),
    restart: vi.fn(async () => { manager.calls.push("restart"); if (main !== null) end(main); managedStart(); }),
  };
  if (over.handRunning) { run(over.handRunning); files.set(STATE_FILE, record(over.handRunning)); }
  if (over.managerRunning) managedStart();
  const spawn = vi.fn(() => { const pid = next++; run(pid); return Object.assign(new EventEmitter(), { pid, exitCode: null, signalCode: null, unref: vi.fn() }) as unknown as ChildProcess; });
  const kill = vi.fn((pid: number) => { if (alive.has(pid)) end(pid); return true; });
  const lookup = vi.fn(async () => (over.lookup ? over.lookup(manager) : { state: "on", manager } as DaemonManagerLookup));
  const fetched: string[] = [];
  const refused = () => Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  const deps: LifecycleDeps = {
    acquireStartLock: () => ({ recordChild: vi.fn(), release: vi.fn() }),
    spawn: spawn as unknown as LifecycleDeps["spawn"],
    fetch: async (url: string) => {
      fetched.push(url);
      if (over.anyPort) {
        const { hostname, port: asked } = new URL(url);
        // Another daemon, not this home's, on the default port.
        if (Number(asked) === 7433) return { ok: true, status: 200, json: async () => ({ pid: 9999, bind: { mode: "explicit", hosts: ["127.0.0.1"], tailscaleDetected: false } }) };
        const at = hostname === TAILNET ? tailnetPort : port;
        if (listening === undefined || Number(asked) !== at) throw refused();
        const pid = listening;
        const bind = over.anyPort === "default" ? { mode: "default", hosts: ["127.0.0.1", TAILNET], tailscaleDetected: true } : { mode: "explicit", hosts: ["127.0.0.1"], tailscaleDetected: false };
        const listeners = over.anyPort === "default" ? [{ address: "127.0.0.1", port }, { address: TAILNET, port: tailnetPort }] : [{ address: "127.0.0.1", port }];
        return { ok: true, status: 200, json: async () => ({ pid, bind, listeners }) };
      }
      if (listening === undefined) throw refused();
      const pid = listening;
      return { ok: true, status: 200, json: async () => ({ pid, bind: { mode: "explicit", hosts: ["127.0.0.1"], tailscaleDetected: false } }) };
    },
    isPortOccupied: async () => listening !== undefined,
    kill,
    readFile: (file) => files.get(file) ?? null,
    writeFile: (file, content) => { files.set(file, content); },
    removeFile: (file) => { files.delete(file); },
    exists: (file) => files.has(file),
    mkdirp: () => {},
    openForAppend: () => 3,
    closeFile: () => {},
    isProcessAlive: (pid) => alive.has(pid),
    processLiveness: (pid) => (alive.has(pid) ? "alive" : "dead"),
    sleep: async () => {},
    daemonManager: lookup,
  };
  return { deps, manager, spawn, kill, lookup, alive, files, fetched, main: () => main, port: () => port, tailnetPort: () => tailnetPort };
}

describe("rig daemon start, once the OS manager has this home's daemon", () => {
  it("on and matching: the manager starts it, and the start waits for that daemon and its own record; nothing is spawned", async () => {
    const w = world();
    const started = await startDaemon({ port: 7433 }, w.deps);
    expect(w.manager.calls).toEqual(["start"]);
    expect(w.spawn).not.toHaveBeenCalled();
    expect(started).toMatchObject({ pid: w.main(), port: 7433, managedBy: "systemd user unit openrig-daemon-abc.service" });
  });

  it("already running under it: already running, as before, and the manager isn't asked to start anything", async () => {
    const w = world({ managerRunning: true });
    await expect(startDaemon({ port: 7433 }, w.deps)).rejects.toThrow(/^Daemon already running \(pid \d+ on port 7433\)$/);
    expect(w.manager.calls).toEqual([]);
  });

  it("a daemon the manager started that ends at once (the port is held): the daemon's own line, never a hand start in its place", async () => {
    const w = world({ startEnds: "OPENRIG_LISTEN_FAILED EADDRINUSE 127.0.0.1:7433 Address already in use (EADDRINUSE) on port 7433." });
    // The wait for the manager to name a PID is bounded by the clock: let it run a second per look.
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => (clock += 1_000));
    const error = await startDaemon({ port: 7433 }, w.deps).catch((e: unknown) => e as ManagedStartError);
    expect(error).toBeInstanceOf(ManagedStartError);
    expect(error.stage).toBe("daemon");
    expect(error.message).toBe("systemd user unit openrig-daemon-abc.service started the daemon, but it ended at once. OPENRIG_LISTEN_FAILED EADDRINUSE 127.0.0.1:7433 Address already in use (EADDRINUSE) on port 7433.");
    expect(w.spawn).not.toHaveBeenCalled();
  });

  it("a manager whose PID can't be read after the start: says so, never 'ended at once', and nothing is spawned", async () => {
    const w = world();
    (w.manager.mainPid as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null).mockResolvedValue({ unknown: "systemctl --user show exited 1: Failed to connect to bus" });
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => (clock += 1_000));
    const error = await startDaemon({ port: 7433 }, w.deps).catch((e: unknown) => e as ManagedStartError);
    expect(error).toBeInstanceOf(ManagedStartError);
    expect(error.stage).toBe("daemon");
    expect(error.message).toBe("systemd user unit openrig-daemon-abc.service was asked to start the daemon, but which PID it runs couldn't be read (systemctl --user show exited 1: Failed to connect to bus). Check it with rig daemon status.");
    expect(w.manager.calls).toEqual(["start"]);
    expect(w.spawn).not.toHaveBeenCalled();
  });

  it("a manager whose PID can't be read before anything was asked of it: one ordinary start by hand, with the same options, said as it is", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const w = world();
    (w.manager.mainPid as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ unknown: "systemctl --user show timed out after 5 s" });
    const started = await startDaemon({ port: 7433, host: "127.0.0.1" }, w.deps);
    expect(w.manager.calls).toEqual([]);                                   // nothing was asked of the manager
    expect(w.spawn).toHaveBeenCalledOnce();                                // the ordinary start, once
    expect(started).toMatchObject({ port: 7433 });
    expect(started.managedBy).toBeUndefined();
    // The same start a deliberate one by hand makes: the same command, arguments and environment.
    const byHand = world();
    await startDaemon({ port: 7433, host: "127.0.0.1", byHand: true }, byHand.deps);
    expect(w.spawn.mock.calls[0]).toEqual(byHand.spawn.mock.calls[0]);
    const lines = error.mock.calls.map((call) => String(call[0]));
    expect(lines).toContain("systemd user unit openrig-daemon-abc.service couldn't be asked whether it runs the daemon (systemctl --user show timed out after 5 s), so this start ran the daemon by hand. Startup through it is still set up, not turned off; this daemon doesn't run under it, so it won't come back after a crash. If systemd user unit openrig-daemon-abc.service starts one too, that start finds port 7433 held and ends without restarting it. rig daemon status shows what it says once it answers.");
    expect(lines.join("\n")).not.toMatch(/--port|--no-kernel|startup is off|turned it off/);
    // daemon.port 0: this start picks a free port, and the manager's own start would pick one of its own, so it never finds this held.
    const any = world();
    any.deps.pickFreePort = async () => 46123;
    (any.manager.mainPid as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ unknown: "systemctl --user show timed out after 5 s" });
    error.mockClear();
    expect(await startDaemon({ port: 0, host: "127.0.0.1" }, any.deps)).toMatchObject({ port: 46123 });
    const anyLines = error.mock.calls.map((call) => String(call[0])).join("\n");
    expect(anyLines).toContain("If systemd user unit openrig-daemon-abc.service starts one too, that start picks its own free port (daemon.port is 0), so it doesn't find this daemon's port held.");
    expect(anyLines).not.toContain("held and ends");
  });

  it("a daemon already running, with the manager's PID unreadable: already running, as before, and nothing is spawned", async () => {
    const w = world({ managerRunning: true });
    (w.manager.mainPid as ReturnType<typeof vi.fn>).mockResolvedValue({ unknown: "systemctl --user show timed out after 5 s" });
    await expect(startDaemon({ port: 7433 }, w.deps)).rejects.toThrow(/^Daemon already running \(pid \d+ on port 7433\)$/);
    expect(w.spawn).not.toHaveBeenCalled();
    expect(w.manager.calls).toEqual([]);
  });

  it("a manager that can't be asked: a ManagedStartError at the manager stage, nothing spawned", async () => {
    const w = world();
    (w.manager.start as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("systemctl --user start openrig-daemon-abc.service exited 1: Job failed"));
    const error = await startDaemon({ port: 7433 }, w.deps).catch((e: unknown) => e as ManagedStartError);
    expect(error).toMatchObject({ stage: "manager", message: "systemctl --user start openrig-daemon-abc.service exited 1: Job failed" });
    expect(w.spawn).not.toHaveBeenCalled();
  });

  it("registered but not matching, turned off or unreadable: started by hand as before, and says why", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const [lookup, words] of [
      [(manager: DaemonManager) => ({ state: "mismatch", manager, differences: ["port: it uses 7500; this home's daemon.port is 7433"] }), "doesn't match this install (port: it uses 7500; this home's daemon.port is 7433), so this start ran the daemon by hand, as before"],
      [(manager: DaemonManager) => ({ state: "off", manager, reason: "it is disabled" }), "is there but it is disabled, so this start ran the daemon by hand, as before. To turn it on: rig daemon startup on"],
      [() => ({ state: "unknown", reason: "no bus" }), "Whether an OS manager starts this home's daemon couldn't be read (no bus), so this start ran it by hand, as before."],
    ] as Array<[(manager: DaemonManager) => DaemonManagerLookup, string]>) {
      const w = world({ lookup });
      const started = await startDaemon({ port: 7433 }, w.deps);
      expect(w.spawn).toHaveBeenCalledOnce();
      expect(w.manager.calls).toEqual([]);
      expect(started.managedBy).toBeUndefined();
      expect(error.mock.calls.map((call) => String(call[0])).some((line) => line.includes(words)), words).toBe(true);
    }
  });

  it("a start by hand on purpose (a flag the manager can't carry, or startup off) doesn't read the registration at all", async () => {
    const w = world();
    await startDaemon({ port: 7433, byHand: true }, w.deps);
    expect(w.lookup).not.toHaveBeenCalled();
    expect(w.spawn).toHaveBeenCalledOnce();
  });

  it("no registration read (tests, Windows, older doubles): today's start, unchanged", async () => {
    const w = world();
    const { daemonManager: _none, ...deps } = w.deps;
    await startDaemon({ port: 7433 }, deps);
    expect(w.spawn).toHaveBeenCalledOnce();
  });
});

describe("rig daemon stop goes through the manager that runs the daemon", () => {
  it("the manager's daemon: stopped through it, never signalled here, with the shutdown receipt checked as before", async () => {
    const w = world({ managerRunning: true });
    const pid = w.main()!;
    const report: StopReport = {};
    await expect(stopDaemon(w.deps, report)).resolves.toBe("stopped");
    expect(w.manager.calls).toEqual(["stop"]);
    expect(w.kill).not.toHaveBeenCalled();
    expect(w.alive.has(pid)).toBe(false);
    expect(report).toEqual({ through: "systemd user unit openrig-daemon-abc.service", afterStop: "it starts again at the next login, or now with rig daemon start" });
  });

  it("a daemon started by hand beside the registration: signalled here, as before; the manager isn't asked", async () => {
    const w = world({ handRunning: 5000 });
    const report: StopReport = {};
    await expect(stopDaemon(w.deps, report)).resolves.toBe("stopped");
    expect(w.kill).toHaveBeenCalledWith(5000, "SIGTERM");
    expect(w.manager.calls).toEqual([]);
    expect(report).toEqual({});
  });

  it("a manager that can't be asked to stop: SIGTERM instead, which ends cleanly with exit 0, which it doesn't restart; the report says so", async () => {
    const w = world({ managerRunning: true });
    const pid = w.main()!;
    (w.manager.stop as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("bus gone"));
    const report: StopReport = {};
    await expect(stopDaemon(w.deps, report)).resolves.toBe("stopped");
    expect(w.kill).toHaveBeenCalledWith(pid, "SIGTERM");
    expect(report).toEqual({ warning: "The systemd user unit openrig-daemon-abc.service runs this daemon, but asking it to stop the daemon failed (bus gone), so it was sent SIGTERM instead. A clean stop exits 0, which the manager doesn't restart; it still starts the daemon at the next login." });
  });

  it("whether a manager runs it couldn't be read: SIGTERM, as before, and the report says what that means", async () => {
    const w = world({ handRunning: 5000, lookup: () => ({ state: "unknown", reason: "no bus" }) });
    const report: StopReport = {};
    await expect(stopDaemon(w.deps, report)).resolves.toBe("stopped");
    expect(w.kill).toHaveBeenCalledWith(5000, "SIGTERM");
    expect(report.warning).toBe("Whether an OS manager runs this daemon couldn't be read (no bus), so it was sent SIGTERM here. If one does, it starts the daemon again unless the stop is clean, and at the next login.");
  });
});

describe("rig daemon restart", () => {
  it("the manager's daemon: restarted through it, the new one waited for, and the old one's clean shutdown checked", async () => {
    const w = world({ managerRunning: true });
    const old = w.main()!;
    const restarted = await restartDaemon({ port: 7433 }, w.deps);
    expect(w.manager.calls).toEqual(["restart"]);
    expect(restarted).toMatchObject({ how: "manager", previousPid: old, drain: { clean: true }, started: { pid: w.main(), managedBy: "systemd user unit openrig-daemon-abc.service" } });
    expect(w.main()).not.toBe(old);
    expect(w.kill).not.toHaveBeenCalled();
  });

  it("a daemon started by hand: stopped here, then started through the manager, which has it from then on", async () => {
    const w = world({ handRunning: 5000 });
    const restarted = await restartDaemon({ port: 7433 }, w.deps);
    expect(w.kill).toHaveBeenCalledWith(5000, "SIGTERM");
    expect(restarted).toMatchObject({ how: "stop-start", previousPid: 5000, started: { managedBy: "systemd user unit openrig-daemon-abc.service" } });
    expect(w.manager.calls).toEqual(["start"]);
  });

  it("no registration: stop then start, as rig daemon stop && rig daemon start did", async () => {
    const w = world({ handRunning: 5000, lookup: () => ({ state: "none" }) });
    const restarted = await restartDaemon({ port: 7433 }, w.deps);
    expect(restarted.how).toBe("stop-start");
    expect(w.spawn).toHaveBeenCalledOnce();
  });

  it("a daemon that isn't running is started", async () => {
    const w = world();
    expect((await restartDaemon({ port: 7433 }, w.deps)).how).toBe("start");
    expect(w.manager.calls).toEqual(["start"]);
  });

  it("a manager whose PID can't be read after the restart: says so, never 'names no new one'", async () => {
    const w = world({ managerRunning: true });
    const old = w.main()!;
    const mainPid = w.manager.mainPid as ReturnType<typeof vi.fn>;
    (w.manager.restart as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      w.manager.calls.push("restart");
      mainPid.mockResolvedValue({ unknown: "systemctl --user show exited 1: Failed to connect to bus" });
    });
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => (clock += 1_000));
    const error = await restartDaemon({ port: 7433 }, w.deps).catch((e: unknown) => e as ManagedStartError);
    expect(error).toBeInstanceOf(ManagedStartError);
    expect(error.message).toBe(`systemd user unit openrig-daemon-abc.service was asked to restart the daemon (pid ${old}), but which PID it runs now couldn't be read (systemctl --user show exited 1: Failed to connect to bus). Check it with rig daemon status.`);
    expect(w.spawn).not.toHaveBeenCalled();
  });
});

describe("the commands' words", () => {
  const lines = (spy: ReturnType<typeof vi.spyOn>) => spy.mock.calls.map((call) => String(call[0]));

  it("rig daemon stop says it went through the manager and when the daemon comes back", async () => {
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    const w = world({ managerRunning: true });
    await daemonCommand(w.deps).parseAsync(["stop"], { from: "user" });
    expect(lines(out)).toEqual(["Daemon stopped through the systemd user unit openrig-daemon-abc.service; it starts again at the next login, or now with rig daemon start."]);
  });

  it("rig daemon stop that fell back to SIGTERM says so, though the daemon stopped", async () => {
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const w = world({ managerRunning: true });
    (w.manager.stop as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("bus gone"));
    await daemonCommand(w.deps).parseAsync(["stop"], { from: "user" });
    expect(process.exitCode).toBeUndefined();
    expect(lines(out)).toEqual(["Daemon stopped"]);
    expect(lines(error)).toEqual(["Warning: The systemd user unit openrig-daemon-abc.service runs this daemon, but asking it to stop the daemon failed (bus gone), so it was sent SIGTERM instead. A clean stop exits 0, which the manager doesn't restart; it still starts the daemon at the next login."]);
  });

  it("rig daemon restart names both PIDs and that the seats keep running", async () => {
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    const w = world({ managerRunning: true });
    const old = w.main();
    await daemonCommand(w.deps).parseAsync(["restart"], { from: "user" });
    expect(process.exitCode).toBeUndefined();
    expect(lines(out)[0]).toBe(`Daemon restarted by the systemd user unit openrig-daemon-abc.service: pid ${old} stopped, pid ${w.main()} now runs on port 7433; the seats keep running.`);
  });
});

describe("which rig daemon start flags run the daemon by hand once the manager has it", () => {
  const config = { port: 7433, host: undefined, db: "/home/you/.openrig/openrig.sqlite" };
  it("the same port, host and database as this home's config go through the manager (the TUI's start names its port)", () => {
    expect(flagsTheManagerCantCarry({ port: 7433 }, config)).toEqual([]);
    expect(flagsTheManagerCantCarry({ port: 7433, db: "/home/you/.openrig/openrig.sqlite" }, config)).toEqual([]);
    expect(flagsTheManagerCantCarry({}, config)).toEqual([]);
  });
  it("another port, host or database, or --allow-db-conflict, asks for another daemon: by hand", () => {
    expect(flagsTheManagerCantCarry({ port: 7500, host: "127.0.0.2", db: "/elsewhere.sqlite", allowDbConflict: true }, config))
      .toEqual(["--port", "--host", "--db", "--allow-db-conflict"]);
    expect(flagsTheManagerCantCarry({ host: "100.64.0.9" }, { ...config, host: "100.64.0.9" })).toEqual([]);
  });
  it("--no-kernel asks for another daemon than the manager's, which boots its kernel: by hand", () => {
    expect(flagsTheManagerCantCarry({ noKernel: true }, config)).toEqual(["--no-kernel"]);
    expect(flagsTheManagerCantCarry({ port: 7433, noKernel: false }, config)).toEqual([]);
  });
});

describe("daemon.port 0 under the manager: readiness is checked where its daemon listens, never on the default port", () => {
  it("start, explicit loopback: the port its daemon.json names, and no probe of 7433, where another daemon answers", async () => {
    const w = world({ anyPort: "explicit" });
    const started = await startDaemon({ port: 0, host: "127.0.0.1" }, w.deps);
    expect(w.manager.calls).toEqual(["start"]);
    expect(started).toMatchObject({ pid: w.main(), port: 46000, managedBy: "systemd user unit openrig-daemon-abc.service" });
    expect(w.fetched).toContain("http://127.0.0.1:46000/healthz");
    expect(w.fetched.filter((url) => /:(7433|0)\//.test(url))).toEqual([]);
  });

  it("restart, explicit loopback: the new daemon's own port", async () => {
    const w = world({ anyPort: "explicit", managerRunning: true });
    const old = w.main()!;
    const restarted = await restartDaemon({ port: 0, host: "127.0.0.1" }, w.deps);
    expect(restarted).toMatchObject({ how: "manager", previousPid: old, drain: { clean: true }, started: { pid: w.main(), port: w.port() } });
    expect(w.port()).not.toBe(46000);
    expect(w.fetched.filter((url) => /:(7433|0)\//.test(url))).toEqual([]);
  });

  it("start, the default bind with Tailscale: each listener is checked on the port it reports, the tailnet's its own", async () => {
    const w = world({ anyPort: "default" });
    const started = await startDaemon({ port: 0 }, w.deps);
    expect(started).toMatchObject({ pid: w.main(), port: 46000 });
    expect(w.tailnetPort()).toBe(46001);
    expect(w.fetched).toContain(`http://${TAILNET}:46001/healthz`);
    expect(w.fetched.filter((url) => /:(7433|0)\//.test(url) || url === `http://${TAILNET}:46000/healthz`)).toEqual([]);
  });

  it("a daemon that never names its port: a ManagedStartError that says so, and it keeps running under the manager", async () => {
    const w = world({ anyPort: "explicit" });
    (w.manager.start as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      w.manager.calls.push("start");
      // Runs, but writes no daemon.json.
      const pid = 7500;
      w.alive.add(pid);
      (w.manager.mainPid as ReturnType<typeof vi.fn>).mockImplementation(async () => pid);
    });
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => (clock += 10_000));
    const error = await startDaemon({ port: 0, host: "127.0.0.1", readinessWaitSeconds: 30 }, w.deps).catch((e: unknown) => e as ManagedStartError);
    expect(error).toBeInstanceOf(ManagedStartError);
    expect(error.message).toBe(`The daemon systemd user unit openrig-daemon-abc.service started (pid 7500) was given port 0 (any free port), and its daemon.json doesn't name its port after 30s; it keeps running under it. Check it with rig daemon status, and see ${LOG_FILE}.`);
    expect(w.fetched.filter((url) => /:7433\//.test(url))).toEqual([]);
  });
});

describe("a daemon launchd starts can't be signalled from this user for a moment: launchd's spawn gives it the user's identity only as it execs", () => {
  const refusedHere = () => Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  /** launchd names the job's PID at once. For its first 0.3 s kill(pid, 0) from this user answers EPERM (the boolean check
   *  reads it as dead, the three-state one as unknown), and /healthz first answers 1.3 s in, as on the Mac. `replaced`: the
   *  first PID goes at 0.2 s and the job runs on under another. `gone`: the first PID goes at 0.1 s and launchd runs none. */
  function spawning(kind: "same" | "replaced" | "gone") {
    const w = world();
    const first = 7700, second = 7701;
    let startedAt = 0;
    let started = false;
    const elapsed = () => Date.now() - startedAt;
    const running = (): number | null => !started ? null : kind === "same" ? first : kind === "replaced" ? (elapsed() < 200 ? first : second) : (elapsed() < 100 ? first : null);
    (w.manager.start as ReturnType<typeof vi.fn>).mockImplementation(async () => { w.manager.calls.push("start"); started = true; startedAt = Date.now(); });
    (w.manager.mainPid as ReturnType<typeof vi.fn>).mockImplementation(async () => running());
    w.deps.isProcessAlive = (pid) => pid === running() && elapsed() >= 300;
    w.deps.processLiveness = (pid) => (pid !== running() ? "dead" : elapsed() < 300 ? "unknown" : "alive");
    w.deps.fetch = async () => {
      const pid = running();
      if (pid === null || elapsed() < 1300) throw refusedHere();
      w.files.set(STATE_FILE, JSON.stringify({ pid, port: 7433, host: "127.0.0.1", db: "/home/you/.openrig/openrig.sqlite", startedAt: new Date().toISOString() }));
      return { ok: true, status: 200, json: async () => ({ pid, bind: { mode: "explicit", hosts: ["127.0.0.1"], tailscaleDetected: false } }) };
    };
    return { w, first, second };
  }

  it("the same PID through the exec: the start waits for it within its budget and succeeds, never 'ended before it was ready'", async () => {
    const { w, first } = spawning("same");
    const started = await startDaemon({ port: 7433, readinessWaitSeconds: 10 }, w.deps);
    expect(started).toMatchObject({ pid: first, port: 7433, managedBy: "systemd user unit openrig-daemon-abc.service" });
    expect(w.spawn).not.toHaveBeenCalled();
  });

  it("the first PID replaced while the job runs on: the start follows the PID the manager names now", async () => {
    const { w, second } = spawning("replaced");
    const started = await startDaemon({ port: 7433, readinessWaitSeconds: 10 }, w.deps);
    expect(started).toMatchObject({ pid: second, managedBy: "systemd user unit openrig-daemon-abc.service" });
  });

  it("a PID that is really gone, with nothing running under the manager: still 'ended before it was ready'", async () => {
    const { w, first } = spawning("gone");
    const error = await startDaemon({ port: 7433, readinessWaitSeconds: 10 }, w.deps).catch((e: unknown) => e as ManagedStartError);
    expect(error).toBeInstanceOf(ManagedStartError);
    expect(error.message).toBe(`The daemon systemd user unit openrig-daemon-abc.service started (pid ${first}) ended before it was ready. See ${LOG_FILE}.`);
  });
});

describe("the wait for the manager's daemon stays inside its budget, and follows a replacement through the manager's gap", () => {
  const refusedNow = () => Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  type Fn = ReturnType<typeof vi.fn>;

  it("port 0, a record that names its port late: the readiness wait gets what's left of the budget, not all of it again", async () => {
    const w = world({ anyPort: "explicit" });
    const original = (w.manager.start as Fn).getMockImplementation()!;
    let record: string | undefined;
    (w.manager.start as Fn).mockImplementation(async () => { await original(); record = w.files.get(STATE_FILE); w.files.delete(STATE_FILE); });
    const t0 = Date.now();
    let clock = t0;
    vi.spyOn(Date, "now").mockImplementation(() => (clock += 500));
    // daemon.json names the port only 29 s into a 30 s budget, and /healthz never answers.
    const late = () => record !== undefined && clock - t0 >= 29_000;
    const { exists, readFile } = w.deps;
    w.deps.exists = (file) => (file === STATE_FILE ? late() : exists(file));
    w.deps.readFile = (file) => (file === STATE_FILE ? (late() ? record! : null) : readFile(file));
    w.deps.fetch = async () => { throw refusedNow(); };
    const error = await startDaemon({ port: 0, host: "127.0.0.1", readinessWaitSeconds: 30 }, w.deps).catch((e: unknown) => e as ManagedStartError);
    expect(error).toBeInstanceOf(ManagedStartError);
    expect(error.message).toMatch(/isn't ready after 30s/);
    // The budget and the reads around it, never the budget twice over.
    expect(clock - t0).toBeLessThan(40_000);
  });

  it("the manager runs none for a moment before it starts the daemon again (launchd's throttle): the start waits through that gap and follows the new one", async () => {
    const w = world();
    const first = 7800, second = 7801;
    let startedAt = 0;
    let started = false;
    const elapsed = () => Date.now() - startedAt;
    // The first PID ends at 0.1 s, before it answers; the manager runs none until 0.7 s, then runs the second.
    const running = (): number | null => (!started ? null : elapsed() < 100 ? first : elapsed() < 700 ? null : second);
    (w.manager.start as Fn).mockImplementation(async () => { w.manager.calls.push("start"); started = true; startedAt = Date.now(); });
    (w.manager.mainPid as Fn).mockImplementation(async () => running());
    w.deps.isProcessAlive = (pid) => pid === running();
    w.deps.processLiveness = (pid) => (pid === running() ? "alive" : "dead");
    w.deps.sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    w.deps.fetch = async () => {
      const pid = running();
      if (pid !== second) throw refusedNow();
      w.files.set(STATE_FILE, JSON.stringify({ pid, port: 7433, host: "127.0.0.1", db: "/home/you/.openrig/openrig.sqlite", startedAt: new Date().toISOString() }));
      return { ok: true, status: 200, json: async () => ({ pid, bind: { mode: "explicit", hosts: ["127.0.0.1"], tailscaleDetected: false } }) };
    };
    const started2 = await startDaemon({ port: 7433, readinessWaitSeconds: 10 }, w.deps);
    expect(started2).toMatchObject({ pid: second, managedBy: "systemd user unit openrig-daemon-abc.service" });
    expect(w.spawn).not.toHaveBeenCalled();
  });

  it("a daemon that answers, then ends while its record is awaited, with nothing after it: ended before it was ready, never a start that answers", async () => {
    const w = world();
    const original = (w.manager.start as Fn).getMockImplementation()!;
    (w.manager.start as Fn).mockImplementation(async () => { await original(); w.files.delete(STATE_FILE); });
    const fetch = w.deps.fetch;
    let answered = false;
    w.deps.fetch = async (url) => { const res = await fetch(url); answered = true; return res; };
    w.deps.sleep = async () => { const pid = w.main(); if (answered && pid !== null) w.deps.kill(pid, "SIGKILL"); };
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => (clock += 1_000));
    const error = await startDaemon({ port: 7433 }, w.deps).catch((e: unknown) => e as ManagedStartError);
    expect(error).toBeInstanceOf(ManagedStartError);
    expect(error.message).toMatch(/^The daemon systemd user unit openrig-daemon-abc\.service started \(pid \d+\) ended before it was ready\./);
  });

  it("restart, with OPENRIG_URL addressing another daemon than this home's record: nothing is restarted, as rig daemon stop refuses it", async () => {
    const w = world({ managerRunning: true });
    vi.stubEnv("OPENRIG_URL", "http://10.0.0.9:7433");
    try {
      const error = await restartDaemon({ port: 7433 }, w.deps).catch((e: unknown) => e as Error);
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toMatch(/^Not restarted: addressed http:\/\/10\.0\.0\.9:7433\/healthz does not match local PID \d+ at http:\/\/127\.0\.0\.1:7433\/healthz; nothing was restarted\.$/);
      expect(w.manager.calls).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
