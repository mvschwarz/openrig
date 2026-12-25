import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { processStartToken } from "../../cli/src/daemon-start-lock.js";
import type { HermeticScaffold } from "./helpers/hermetic-env.js";
import { endStart, publishedDaemon, RUN_MARKER, startedWith, readReservation, reapScenarioDaemon, reapScenarioDaemonReport, spawnScenarioDaemon, watchReservation } from "./helpers/scenario-daemon.js";

// A run that's stopped skips afterAll. The scenario daemon and its tmux server are detached, so unless the helper ends
// them they outlive the run, with every agent started in them.
const hasTmux = spawnSync("tmux", ["-V"]).status === 0;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const goes = async (pid: number) => { for (let i = 0; i < 50 && alive(pid); i++) await sleep(100); return !alive(pid); };
const idle = () => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
const signalled = (child: ChildProcess) => new Promise((resolve) => child.once("exit", (_code, signal) => resolve(signal)));
const pidNamespace = () => process.platform === "linux" ? readlinkSync("/proc/self/ns/pid") : "host";
type Record_ = (pid: number, startToken: string) => string;

describe.skipIf(!hasTmux || process.platform === "win32")("scenario daemon teardown", () => {
  it.each<[string, "daemon.json" | "daemon-start.lock", Record_]>([
    ["a started daemon", "daemon.json", (pid) => JSON.stringify({ pid }, null, 2)],
    ["a daemon left starting", "daemon-start.lock",
      (pid, startToken) => `{}\n${JSON.stringify({ childPid: pid, startToken, pidNamespace: pidNamespace() })}\n`],
  ])("ends %s and the tmux server with what runs in it", async (_name, file, record) => {
    const root = mkdtempSync(join(tmpdir(), "sd-"));
    const socket = join(root, "s");
    const daemon = idle();
    const exited = signalled(daemon);
    try {
      expect(spawnSync("tmux", ["-S", socket, "new-session", "-d", "sleep 60"]).status).toBe(0);
      const pane = Number(spawnSync("tmux", ["-S", socket, "list-panes", "-F", "#{pane_pid}"], { encoding: "utf8" }).stdout);
      const startToken = processStartToken(daemon.pid!)!;
      writeFileSync(join(root, file), record(daemon.pid!, startToken));
      reapScenarioDaemon({ openrigHome: root, tmuxSocketPath: socket },
        file === "daemon.json" ? { daemon: { pid: daemon.pid!, startToken } } : {});
      // The test setup deletes the temp home, socket and all, as soon as this returns.
      rmSync(socket, { force: true });
      expect(await Promise.race([exited, sleep(5_000).then(() => "still running")])).toBe("SIGTERM");
      expect(await goes(pane)).toBe(true);
    } finally {
      daemon.kill("SIGKILL");
      spawnSync("tmux", ["-S", socket, "kill-server"]);
      rmSync(root, { recursive: true, force: true });
    }
  });

  // A recorded PID can belong to another process by the time the run stops.
  it.each<[string, "daemon.json" | "daemon-start.lock", Record_]>([
    ["only daemon.json names", "daemon.json", (pid) => JSON.stringify({ pid }, null, 2)],
    ["a reservation names with another start token", "daemon-start.lock",
      (pid) => `${JSON.stringify({ childPid: pid, startToken: "lstart:another", pidNamespace: pidNamespace() })}\n`],
    ["a reservation names from another pid namespace", "daemon-start.lock",
      (pid, startToken) => `${JSON.stringify({ childPid: pid, startToken, pidNamespace: "pid:[1]" })}\n`],
  ])("leaves alone a process %s", async (_name, file, record) => {
    const root = mkdtempSync(join(tmpdir(), "sd-"));
    const other = idle();
    try {
      writeFileSync(join(root, file), record(other.pid!, processStartToken(other.pid!)!));
      reapScenarioDaemon({ openrigHome: root, tmuxSocketPath: join(root, "s") },
        { daemon: { pid: other.pid!, startToken: "lstart:another" } });
      await sleep(200);
      expect(alive(other.pid!)).toBe(true);
    } finally {
      other.kill("SIGKILL");
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ends the tmux server on exit, ahead of a remover registered before it", async () => {
    const root = mkdtempSync(join(tmpdir(), "sd-"));
    const socket = join(root, "s");
    const rigBin = join(root, "rig.cjs");
    writeFileSync(rigBin, `if (process.argv[3] !== "stop") setInterval(() => {}, 1000);`);
    const scaffold = {
      root, openrigHome: root, stateDir: root, tmuxSocketPath: socket, env: { PATH: process.env.PATH },
      cleanup: () => {}, retain: () => {},
    } as unknown as HermeticScaffold;
    const before = process.listeners("exit");
    // Stands in for the test setup, which registers its remover before any scenario starts.
    const remover = () => rmSync(socket, { force: true });
    let failed: Promise<unknown> | undefined;
    let pane = 0;
    process.once("exit", remover);
    try {
      expect(spawnSync("tmux", ["-S", socket, "new-session", "-d", "sleep 60"]).status).toBe(0);
      pane = Number(spawnSync("tmux", ["-S", socket, "list-panes", "-F", "#{pane_pid}"], { encoding: "utf8" }).stdout);
      failed = spawnScenarioDaemon(scaffold, { rigBin, port: 1, timeoutMs: 5_000 }).then(() => "started", () => "failed");
      await sleep(500);
      for (const listener of process.listeners("exit").filter((each) => !before.includes(each))) (listener as () => void)();
      expect(await goes(pane)).toBe(true);
    } finally {
      process.removeListener("exit", remover);
      if (pane && alive(pane)) process.kill(pane, "SIGKILL");
      await failed;
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  // The start command can be stopped before it has recorded anything about the daemon.
  it.each([
    ["has spawned its daemon and not recorded it", 0],
    ["has not spawned its daemon yet", 1_500],
  ])("ends a start that %s", async (_name, delayMs) => {
    const root = mkdtempSync(join(tmpdir(), "sd-"));
    const rigBin = join(root, "rig.cjs");
    const launcherFile = join(root, "launcher");
    const childFile = join(root, "child");
    writeFileSync(rigBin, `
      const { spawn } = require("node:child_process");
      const fs = require("node:fs");
      if (process.argv[3] === "stop") process.exit(0);
      fs.writeFileSync(${JSON.stringify(launcherFile)}, String(process.pid));
      setTimeout(() => {
        const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
        fs.writeFileSync(${JSON.stringify(childFile)}, String(child.pid));
      }, ${delayMs});
      setInterval(() => {}, 1000);
    `);
    const scaffold = {
      root, openrigHome: root, stateDir: root, tmuxSocketPath: join(root, "s"), env: { PATH: process.env.PATH },
      cleanup: () => {}, retain: () => {},
    } as unknown as HermeticScaffold;
    const written = (file: string) => existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
    const before = process.listeners("exit");
    let failed: Promise<unknown> | undefined;
    try {
      failed = spawnScenarioDaemon(scaffold, { rigBin, port: 1 }).then(() => "started", () => "failed");
      for (let i = 0; i < 100 && !written(delayMs ? launcherFile : childFile); i++) await sleep(50);
      // What the worker runs when it ends.
      const hooks = process.listeners("exit").filter((listener) => !before.includes(listener));
      expect(hooks).toHaveLength(1);
      (hooks[0] as () => void)();
      expect(await goes(written(launcherFile))).toBe(true);
      if (delayMs) await sleep(delayMs + 500);
      else expect(await goes(written(childFile))).toBe(true);
      if (delayMs) expect(written(childFile)).toBe(0);
    } finally {
      for (const file of [launcherFile, childFile]) if (written(file)) try { process.kill(written(file), "SIGKILL"); } catch { /* gone */ }
      await failed;
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  // A listed process can exit, and its PID go to another process, before the signal is sent.
  it("signals a listed child only while it still reads as the process that was listed", async () => {
    const launcher = spawn("sh", ["-c", "sleep 60 & wait"], { stdio: "ignore" });
    const sent: Array<[number, string]> = [];
    let sleeper = 0;
    try {
      await sleep(500);
      sleeper = Number(spawnSync("pgrep", ["-P", String(launcher.pid)], { encoding: "utf8" }).stdout.split("\n")[0]);
      const reads = new Map<number, number>();
      // A process other than the launcher reads differently each time it's identified: it has changed since it was listed.
      const identify = (pid: number) => {
        const count = (reads.get(pid) ?? 0) + 1;
        reads.set(pid, count);
        return pid === launcher.pid ? "launcher" : `token-${count}`;
      };
      endStart(launcher, identify, (pid, name) => { sent.push([pid, name]); });
      expect(sent.filter(([pid]) => pid === launcher.pid).map(([, name]) => name)).toEqual(["SIGSTOP", "SIGKILL"]);
      expect(sent.filter(([pid]) => pid !== launcher.pid)).toEqual([]);
      expect(sleeper).toBeGreaterThan(0);
      expect(reads.size).toBeGreaterThan(1); // the child was listed, so it was the identity that kept it from being signalled
    } finally {
      if (sleeper) try { process.kill(sleeper, "SIGKILL"); } catch { /* gone */ } // left alone on purpose, so ended here
      launcher.kill("SIGKILL");
    }
  });

  // A changed process takes its branch with it: what runs under it isn't known to be this run's, whatever its own identity.
  it("does not signal what runs under a listed process that has changed", async () => {
    const launcher = spawn("sh", ["-c", "sh -c 'sleep 60 & wait' & wait"], { stdio: "ignore" });
    const sent: number[] = [];
    const found: number[] = [];
    try {
      await sleep(500);
      const middle = Number(spawnSync("pgrep", ["-P", String(launcher.pid)], { encoding: "utf8" }).stdout.split("\n")[0]);
      found.push(middle, Number(spawnSync("pgrep", ["-P", String(middle)], { encoding: "utf8" }).stdout.split("\n")[0]));
      let reads = 0;
      // Only the middle process changes. Its child keeps a stable identity.
      const identify = (pid: number) => pid === middle ? `token-${++reads}` : `stable-${pid}`;
      endStart(launcher, identify, (pid) => { sent.push(pid); });
      expect(found.every((pid) => pid > 0)).toBe(true);
      expect(sent).toEqual([launcher.pid, launcher.pid]);
    } finally {
      for (const pid of found) if (pid) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
      launcher.kill("SIGKILL");
    }
  });

  // A frozen process whose identity then can't be read is neither killed nor known to have ended.
  it("reports a process it stopped but can't confirm ended, and doesn't signal it again", async () => {
    const launcher = spawn("sh", ["-c", "sleep 60 & wait"], { stdio: "ignore" });
    let sleeper = 0;
    try {
      await sleep(500);
      sleeper = Number(spawnSync("pgrep", ["-P", String(launcher.pid)], { encoding: "utf8" }).stdout.split("\n")[0]);
      expect(sleeper).toBeGreaterThan(0);
      let reads = 0;
      // The child reads when it's listed and when it's frozen, and not after that.
      const identify = (pid: number) => pid === sleeper ? (++reads <= 2 ? "sleeper" : undefined) : `stable-${pid}`;
      const root = mkdtempSync(join(tmpdir(), "sd-"));
      try {
        const left = reapScenarioDaemonReport({ openrigHome: root, tmuxSocketPath: join(root, "s") }, { launcher }, identify);
        expect(left).toEqual([expect.stringMatching(new RegExp(`PID ${sleeper}: stopped but not confirmed ended`))]);
        expect(spawnSync("ps", ["-o", "stat=", "-p", String(sleeper)], { encoding: "utf8" }).stdout.trim()).toMatch(/^T/);
      } finally { rmSync(root, { recursive: true, force: true }); }
    } finally {
      if (sleeper) try { process.kill(sleeper, "SIGKILL"); } catch { /* gone */ }
      launcher.kill("SIGKILL");
    }
  });

  // The tmux cleanup client can fail or run out of time. The socket path then stays, for what it still names.
  describe.each([
    ["a client that fails", "echo 'tmux: unexpected failure' >&2\nexit 3"],
    ["a delayed client", "sleep 6"],
    ["a client refused the socket", "echo 'error connecting to /x/s (Permission denied)' >&2\nexit 1"],
  ])("with %s", (_name, script) => {
    it("does not report the tmux server ended", () => {
      const root = mkdtempSync(join(tmpdir(), "sd-"));
      const stubDir = join(root, "bin");
      const socket = join(root, "s");
      const path = process.env.PATH;
      try {
        mkdirSync(stubDir);
        writeFileSync(join(stubDir, "tmux"), `#!/bin/sh\n${script}\n`);
        chmodSync(join(stubDir, "tmux"), 0o755);
        writeFileSync(socket, "");
        process.env.PATH = `${stubDir}:${path}`;
        expect(reapScenarioDaemon({ openrigHome: root, tmuxSocketPath: socket }, {})).toBe(false);
      } finally {
        process.env.PATH = path;
        rmSync(root, { recursive: true, force: true });
      }
    }, 15_000);
  });

  it("reports the tmux server ended when none was running", () => {
    const root = mkdtempSync(join(tmpdir(), "sd-"));
    const stubDir = join(root, "bin");
    const socket = join(root, "s");
    const path = process.env.PATH;
    try {
      mkdirSync(stubDir);
      writeFileSync(join(stubDir, "tmux"), "#!/bin/sh\necho 'no server running on x' >&2\nexit 1\n");
      chmodSync(join(stubDir, "tmux"), 0o755);
      writeFileSync(socket, "");
      process.env.PATH = `${stubDir}:${path}`;
      expect(reapScenarioDaemon({ openrigHome: root, tmuxSocketPath: socket }, {})).toBe(true);
    } finally {
      process.env.PATH = path;
      rmSync(root, { recursive: true, force: true });
    }
  });

  // The reservation is the CLI's own word for the child it spawned. daemon.json is read after the start, when a
  // process that has taken the PID since reads as itself.
  describe("the daemon a start published", () => {
    const withHome = <T>(run: (root: string) => T): T => {
      const root = mkdtempSync(join(tmpdir(), "sd-"));
      try { return run(root); } finally { rmSync(root, { recursive: true, force: true }); }
    };
    const lock = (pid: number, startToken: string) => `{}\n${JSON.stringify({ childPid: pid, startToken, pidNamespace: pidNamespace() })}\n`;

    it("is enrolled with the start token the reservation recorded", () => withHome((root) => {
      writeFileSync(join(root, "daemon-start.lock"), lock(4242, "lstart:recorded"));
      writeFileSync(join(root, "daemon.json"), JSON.stringify({ pid: 4242 }));
      expect(publishedDaemon(root, readReservation(root))).toEqual({ pid: 4242, startToken: "lstart:recorded" });
    }));

    it.each([
      ["daemon.json names another process than the reserved child", JSON.stringify({ pid: 4243 })],
      ["daemon.json isn't readable", "{"],
    ])("is not enrolled when %s", (_name, daemonJson) => withHome((root) => {
      writeFileSync(join(root, "daemon-start.lock"), lock(4242, "lstart:recorded"));
      writeFileSync(join(root, "daemon.json"), daemonJson);
      expect(publishedDaemon(root, readReservation(root))).toBeUndefined();
    }));

    it("is not enrolled when no reservation was seen", () => withHome((root) => {
      writeFileSync(join(root, "daemon.json"), JSON.stringify({ pid: 4242 }));
      expect(publishedDaemon(root, undefined)).toBeUndefined();
    }));

    describe("when the poll missed the reservation", () => {
      const missed = (daemonPid: number, carries: boolean, marker = "run-1") => withHome((root) => {
        writeFileSync(join(root, "daemon.json"), JSON.stringify({ pid: daemonPid }));
        return publishedDaemon(root, undefined, marker, () => carries);
      });

      it("enrols the process that carries the run's marker, with a token read now", () => {
        const daemon = idle();
        try {
          expect(missed(daemon.pid!, true)).toEqual({ pid: daemon.pid, startToken: processStartToken(daemon.pid!) });
        } finally { daemon.kill("SIGKILL"); }
      });

      it("doesn't enrol a pid without the marker, whatever it listens on", () => {
        const bystander = idle();
        try { expect(missed(bystander.pid!, false)).toBeUndefined(); } finally { bystander.kill("SIGKILL"); }
      });

      it("enrols nothing when the process changes while its marker is read", () => withHome((root) => {
        writeFileSync(join(root, "daemon.json"), JSON.stringify({ pid: 4242 }));
        const tokens = ["lstart:first", "lstart:second"];
        // The PID is taken by another process between the two token reads, as the marker is being read.
        expect(publishedDaemon(root, undefined, "run-1", () => true, () => tokens.shift())).toBeUndefined();
      }));

      it("enrols nothing when the token can't be read before the marker check", () => withHome((root) => {
        writeFileSync(join(root, "daemon.json"), JSON.stringify({ pid: 4242 }));
        let checked = false;
        expect(publishedDaemon(root, undefined, "run-1", () => { checked = true; return true; }, () => undefined)).toBeUndefined();
        expect(checked).toBe(false);
      }));

      it("enrols the process whose token reads the same before and after the marker check", () => withHome((root) => {
        writeFileSync(join(root, "daemon.json"), JSON.stringify({ pid: 4242 }));
        expect(publishedDaemon(root, undefined, "run-1", () => true, () => "lstart:same")).toEqual({ pid: 4242, startToken: "lstart:same" });
      }));

      it("enrols nothing without a marker", () => {
        const daemon = idle();
        try { expect(missed(daemon.pid!, true, "")).toBeUndefined(); } finally { daemon.kill("SIGKILL"); }
      });

      it("reads the marker from a real process's environment, and only that process's", () => {
        const marked = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", env: { ...process.env, [RUN_MARKER]: "run-1" } });
        const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", env: { ...process.env, [RUN_MARKER]: "run-2" } });
        const plain = idle();
        try {
          expect(startedWith(marked.pid!, RUN_MARKER, "run-1")).toBe(true);
          expect(startedWith(other.pid!, RUN_MARKER, "run-1")).toBe(false);
          expect(startedWith(plain.pid!, RUN_MARKER, "run-1")).toBe(false);
        } finally { marked.kill("SIGKILL"); other.kill("SIGKILL"); plain.kill("SIGKILL"); }
      });
    });

    it("is read from the reservation while the start runs, though it's gone when the start ends", async () => {
      const root = mkdtempSync(join(tmpdir(), "sd-"));
      const seen: { reservation?: ReturnType<typeof readReservation> } = {};
      const unwatch = watchReservation(root, seen);
      try {
        writeFileSync(join(root, "daemon-start.lock"), lock(4242, "lstart:recorded"));
        for (let i = 0; i < 100 && !seen.reservation; i++) await sleep(25);
        rmSync(join(root, "daemon-start.lock"));
        await sleep(100);
        expect(seen.reservation).toEqual({ pid: 4242, startToken: "lstart:recorded" });
      } finally { unwatch(); rmSync(root, { recursive: true, force: true }); }
    });
  });

  // A token that can't be read proves neither that a process is this run's nor that it's gone.
  describe("when a recorded process's identity can't be read", () => {
    // `ps` fails for every start token read; tmux is whatever is first on the PATH.
    const withBrokenPs = async (run: () => Promise<void> | void) => {
      const bin = mkdtempSync(join(tmpdir(), "sd-bin-"));
      writeFileSync(join(bin, "ps"), "#!/bin/sh\nexit 2\n");
      chmodSync(join(bin, "ps"), 0o755);
      const path = process.env.PATH;
      process.env.PATH = `${bin}:${path}`;
      try { await run(); } finally { process.env.PATH = path; rmSync(bin, { recursive: true, force: true }); }
    };
    const unreadable = process.platform === "linux" ? it.skip : it;

    unreadable("keeps the scaffold, names the daemon, and signals nothing", () => withBrokenPs(async () => {
      const root = mkdtempSync(join(tmpdir(), "sd-"));
      const daemon = idle();
      try {
        const left = reapScenarioDaemonReport({ openrigHome: root, tmuxSocketPath: join(root, "s") },
          { daemon: { pid: daemon.pid!, startToken: "lstart:recorded" } });
        expect(left).toEqual([expect.stringContaining(`daemon PID ${daemon.pid}`)]);
        await sleep(200);
        expect(alive(daemon.pid!)).toBe(true);
        expect(reapScenarioDaemon({ openrigHome: root, tmuxSocketPath: join(root, "s") },
          { daemon: { pid: daemon.pid!, startToken: "lstart:recorded" } })).toBe(false);
      } finally { daemon.kill("SIGKILL"); rmSync(root, { recursive: true, force: true }); }
    }));

    unreadable("still keeps it when the tmux cleanup succeeds, and names the reserved child", () => withBrokenPs(async () => {
      const root = mkdtempSync(join(tmpdir(), "sd-"));
      const socket = join(root, "s");
      const child = idle();
      try {
        expect(spawnSync("tmux", ["-S", socket, "new-session", "-d", "sleep 60"]).status).toBe(0);
        writeFileSync(join(root, "daemon-start.lock"), `${JSON.stringify({ childPid: child.pid, startToken: "lstart:recorded", pidNamespace: pidNamespace() })}\n`);
        const left = reapScenarioDaemonReport({ openrigHome: root, tmuxSocketPath: socket }, {});
        expect(left).toEqual([expect.stringContaining(`reserved child PID ${child.pid}`)]);
        expect(alive(child.pid!)).toBe(true);
      } finally {
        child.kill("SIGKILL");
        spawnSync("tmux", ["-S", socket, "kill-server"]);
        rmSync(root, { recursive: true, force: true });
      }
    }));

    it("counts a daemon known to be gone as gone", () => {
      const root = mkdtempSync(join(tmpdir(), "sd-"));
      try {
        const gone = idle();
        const pid = gone.pid!;
        const token = processStartToken(pid)!;
        gone.kill("SIGKILL");
        return goes(pid).then((ended) => {
          expect(ended).toBe(true);
          expect(reapScenarioDaemonReport({ openrigHome: root, tmuxSocketPath: join(root, "s") }, { daemon: { pid, startToken: token } })).toEqual([]);
        }).finally(() => rmSync(root, { recursive: true, force: true }));
      } catch (error) { rmSync(root, { recursive: true, force: true }); throw error; }
    });

    it("names a launch whose daemon was never identified, if daemon.json's process runs", () => {
      const root = mkdtempSync(join(tmpdir(), "sd-"));
      const daemon = idle();
      try {
        writeFileSync(join(root, "daemon.json"), JSON.stringify({ pid: daemon.pid }));
        const left = reapScenarioDaemonReport({ openrigHome: root, tmuxSocketPath: join(root, "s") }, {});
        expect(left).toEqual([expect.stringContaining(`daemon PID ${daemon.pid}`)]);
        expect(alive(daemon.pid!)).toBe(true);
      } finally { daemon.kill("SIGKILL"); rmSync(root, { recursive: true, force: true }); }
    });

    // Only a missing daemon.json, or a pid confirmed absent, means nothing is left; anything that can't be told is named, so
    // the temp home that holds the only record isn't removed.
    describe("daemon.json for a launch whose daemon was never identified", () => {
      const report = (setup: (root: string) => void) => {
        const root = mkdtempSync(join(tmpdir(), "sd-"));
        try { setup(root); return reapScenarioDaemonReport({ openrigHome: root, tmuxSocketPath: join(root, "s") }, {}); }
        finally { rmSync(root, { recursive: true, force: true }); }
      };
      it("names nothing when there is no daemon.json", () => { expect(report(() => {})).toEqual([]); });
      it("names nothing when its pid is confirmed absent", () => {
        const gone = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
        expect(report((root) => writeFileSync(join(root, "daemon.json"), JSON.stringify({ pid: Number(gone.stdout) })))).toEqual([]);
      });
      it("names a daemon.json that isn't valid JSON", () => {
        expect(report((root) => writeFileSync(join(root, "daemon.json"), "{"))).toEqual([expect.stringContaining("daemon.json")]);
      });
      it("names a daemon.json that names no usable pid", () => {
        expect(report((root) => writeFileSync(join(root, "daemon.json"), JSON.stringify({ port: 1 })))).toEqual([expect.stringContaining("no usable pid")]);
      });
      it("names a daemon.json that can't be read", () => {
        expect(report((root) => mkdirSync(join(root, "daemon.json")))).toEqual([expect.stringContaining("can't be read")]);
      });
      it("names a pid whose existence probe fails with EPERM, which means it runs", () => {
        const probe = vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("not permitted"), { code: "EPERM" }); });
        try {
          expect(report((root) => writeFileSync(join(root, "daemon.json"), JSON.stringify({ pid: 4242 })))).toEqual([expect.stringContaining("daemon PID 4242")]);
        } finally { probe.mockRestore(); }
      });
    });
  });
});
