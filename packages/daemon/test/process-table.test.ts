import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readProcChildren, readProcessChildrenNow, readProcessTable, readProcessTableCensusNow, readProcTable, readProcessTableCensus, readProcCensus } from "../src/domain/process-table.js";
import * as processTable from "../src/domain/process-table.js";
import { ProcessCensus } from "../src/domain/process-census.js";
import { claudeCommandSessionToken, listNativeProcessesOrThrow, observeCodexPaneProcess, listNativeProcesses, processArgv, verifyClaudePaneProcess, observeClaudeDelivery, verifyCodexPaneProcess, verifyPaneIdleShell } from "../src/domain/native-process-lineage.js";
import { defaultListProcessesStrict } from "../src/domain/resume-metadata-refresher.js";
import { restoreProc, serveProcRoot, writeFakeProc, readPermissionHiddenProc } from "./helpers/fake-proc.js";

let scratch: string | undefined;
afterEach(() => {
  restoreProc();
  vi.unstubAllEnvs();
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});

/** A /proc of its own: `btime`, then each pid's stat line and cmdline bytes. */
function fakeProc(btime: number, processes: Record<number, { stat: string | Buffer; cmdline: string }>): string {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "process-table-"));
  fs.writeFileSync(path.join(scratch, "stat"), `cpu  1 2 3\nintr 0\nbtime ${btime}\nprocesses 9\n`);
  fs.mkdirSync(path.join(scratch, "self"));
  for (const [pid, { stat, cmdline }] of Object.entries(processes)) {
    fs.mkdirSync(path.join(scratch, pid));
    fs.writeFileSync(path.join(scratch, pid, "stat"), stat);
    fs.writeFileSync(path.join(scratch, pid, "cmdline"), cmdline);
  }
  return scratch;
}

/** A stat line: the fields after comm, from state to the start time (field 22, in ticks). */
const stat = (pid: number, comm: string, state: string, ppid: number, pgrp: number, tpgid: number, ticks: number) =>
  `${pid} (${comm}) ${state} ${ppid} ${pgrp} ${pgrp} 34816 ${tpgid} 4194560 1 0 0 0 0 0 0 0 20 0 1 0 ${ticks} 1000 200 18446744073709551615\n`;

describe("readProcTable", () => {
  it("carries Claude's prompt boundaries from the same /proc sample into both identity readers", async () => {
    const token = "00000000-0000-7000-8000-000000000001";
    const argv = ["claude", "--resume", token, "Read --session-id other and --fork-session as text."];
    const root = fakeProc(0, { 41: { stat: stat(41, "claude", "S", 1, 41, 41, 0), cmdline: argv.join("\0") + "\0" } });
    serveProcRoot(root);
    expect((await listNativeProcesses())[0]?.argv).toEqual(argv);
    const actual = { target: "%1", tmux: { getPanePid: async () => 41 }, expectedToken: token };
    expect((await verifyClaudePaneProcess(actual))?.process.pid).toBe(41);
    expect((await observeClaudeDelivery(actual)).state).toBe("verified");
  });

  it("carries exact Codex argv from the same fake /proc sample, including a spaced value and empty arg", async () => {
    const token = "00000000-0000-7000-8000-000000000001";
    const root = fakeProc(0, {
      41: { stat: stat(41, "codex", "S", 1, 41, 41, 0),
        cmdline: `codex\0-p\0managed work\0resume\0${token}\0\0` },
    });
    serveProcRoot(root);
    const [row] = await listNativeProcesses();
    expect(row?.argv).toEqual(["codex", "-p", "managed work", "resume", token, ""]);
    expect((await verifyCodexPaneProcess({ target: "%1", tmux: { getPanePid: async () => 41 },
      expectedToken: token, requireResume: true }))?.process.pid).toBe(41);
    fs.writeFileSync(path.join(root, "41", "cmdline"), `codex resume ${token}\0`);
    expect((await listNativeProcesses())[0]?.argv).toEqual([`codex resume ${token}`]);
    expect(await verifyCodexPaneProcess({ target: "%1", tmux: { getPanePid: async () => 41 },
      expectedToken: token, requireResume: true })).toBeNull();
  });
  it("gives the rows ps prints: brackets for a process without a command line, ps's escapes, lstart in local time", async () => {
    vi.stubEnv("TZ", "UTC");
    const btime = Date.UTC(2026, 9, 6, 9, 0, 0) / 1000;
    const root = fakeProc(btime, {
      1: { stat: stat(1, "systemd", "S", 0, 1, -1, 1234), cmdline: "/sbin/init\0splash\0" },
      2: { stat: stat(2, "kworker/u32:4-events_unbound", "I", 0, 0, -1, 0), cmdline: "" },
      40: { stat: stat(40, "tmux: server (x)", "S", 1, 40, -1, 30_150), cmdline: "tmux\0new-session\0-d\0" },
      41: { stat: stat(41, "claude", "S", 40, 41, 41, 360_000), cmdline: "claude\0--resume\0tok-1\0a\tb\0x\ny\0é\0\0" },
      42: { stat: stat(42, "sh", "Z", 40, 41, 41, 360_099), cmdline: "" },
    });
    expect((await readProcTable(root)).sort((a, b) => a.pid - b.pid)).toEqual([
      { pid: 1, ppid: 0, pgid: 1, tpgid: -1, executableName: "systemd", state: "S", startedAt: "Tue Oct  6 09:00:12 2026", command: "/sbin/init splash" },
      { pid: 2, ppid: 0, pgid: 0, tpgid: -1, executableName: "kworker/u32:4-e", state: "I", startedAt: "Tue Oct  6 09:00:00 2026", command: "[kworker/u32:4-events_unbound]" },
      { pid: 40, ppid: 1, pgid: 40, tpgid: -1, executableName: "tmux: server (x", state: "S", startedAt: "Tue Oct  6 09:05:01 2026", command: "tmux new-session -d" },
      { pid: 41, ppid: 40, pgid: 41, tpgid: 41, executableName: "claude", state: "S", startedAt: "Tue Oct  6 10:00:00 2026", command: "claude --resume tok-1 a.b x y ??", argv: ["claude", "--resume", "tok-1", "a\tb", "x\ny", "é", ""] },
      { pid: 42, ppid: 40, pgid: 41, tpgid: 41, executableName: "sh", state: "Z", startedAt: "Tue Oct  6 10:00:00 2026", command: "[sh] <defunct>", argv: null },
    ]);
  });

  it("keeps a process's start time when the boot time /proc reports moves; a new process is dated by the boot time read with it", async () => {
    // A VM's guest clock can run slow and be stepped forward (WSL2: about every 35 s), so /proc/stat's btime, the wall
    // clock less the uptime, moves while nothing rebooted. A process's start time is half its identity: it must not
    // move with it, or a running process reads as gone (#3766's restart would resume a second Claude beside it).
    vi.stubEnv("TZ", "UTC");
    const btime = Date.UTC(2026, 9, 6, 9, 0, 0) / 1000;
    const root = fakeProc(btime, { 41: { stat: stat(41, "claude", "S", 1, 41, 41, 360_000), cmdline: "claude\0" } });
    expect((await readProcTable(root))[0]!.startedAt).toBe("Tue Oct  6 10:00:00 2026");

    fs.writeFileSync(path.join(root, "stat"), `cpu  1 2 3\nintr 0\nbtime ${btime + 3}\nprocesses 9\n`);
    fs.mkdirSync(path.join(root, "42"));
    fs.writeFileSync(path.join(root, "42", "stat"), stat(42, "sh", "S", 41, 41, 41, 360_500));
    fs.writeFileSync(path.join(root, "42", "cmdline"), "sh\0");
    const byPid = async () => new Map((await readProcTable(root)).map((row) => [row.pid, row.startedAt]));
    let rows = await byPid();
    expect(rows.get(41), "the running process keeps its start time").toBe("Tue Oct  6 10:00:00 2026");
    expect(rows.get(42), "a process first seen now is dated by the boot time read now").toBe("Tue Oct  6 10:00:08 2026");

    // The same pid with another start (a reused pid) is another process: dated afresh.
    fs.writeFileSync(path.join(root, "41", "stat"), stat(41, "claude", "S", 1, 41, 41, 361_000));
    rows = await byPid();
    expect(rows.get(41)).toBe("Tue Oct  6 10:00:13 2026");
    expect(rows.get(42)).toBe("Tue Oct  6 10:00:08 2026");

    // A whole read without a process forgets its start time, so the record holds only processes that still run.
    fs.rmSync(path.join(root, "42"), { recursive: true });
    expect((await byPid()).has(42)).toBe(false);
    fs.writeFileSync(path.join(root, "stat"), `cpu  1 2 3\nintr 0\nbtime ${btime + 5}\nprocesses 9\n`);
    fs.mkdirSync(path.join(root, "42"));
    fs.writeFileSync(path.join(root, "42", "stat"), stat(42, "sh", "S", 41, 41, 41, 360_500));
    fs.writeFileSync(path.join(root, "42", "cmdline"), "sh\0");
    rows = await byPid();
    expect(rows.get(42), "read again after it was forgotten: dated by the btime read now").toBe("Tue Oct  6 10:00:10 2026");
    expect(rows.get(41), "still running: unchanged").toBe("Tue Oct  6 10:00:13 2026");
  });

  it.skipIf(process.getuid?.() === 0)("keeps a process's start time across a read that was denied its stat", async () => {
    vi.stubEnv("TZ", "UTC");
    const btime = Date.UTC(2026, 9, 6, 9, 0, 0) / 1000;
    const root = fakeProc(btime, { 41: { stat: stat(41, "claude", "S", 1, 41, 41, 360_000), cmdline: "claude\0" } });
    expect((await readProcTable(root))[0]!.startedAt).toBe("Tue Oct  6 10:00:00 2026");

    // Denied for one read: the process still runs, so the census names it and its start time is kept.
    fs.chmodSync(path.join(root, "41", "stat"), 0);
    const denied = await readProcCensus(root);
    expect(denied.permissionHiddenPids).toEqual([41]);
    expect(denied.rows).toEqual([]);

    fs.chmodSync(path.join(root, "41", "stat"), 0o644);
    fs.writeFileSync(path.join(root, "stat"), `cpu  1 2 3\nintr 0\nbtime ${btime + 3}\nprocesses 9\n`);
    expect((await readProcTable(root))[0]!.startedAt).toBe("Tue Oct  6 10:00:00 2026");
  });

  it("cuts a long name at 15 bytes, as the kernel cuts it, whatever bytes it holds", async () => {
    // A worker's name with a byte that is no UTF-8 at the 4th place, then a two-byte é across the 15th byte.
    const comm = Buffer.concat([Buffer.from("abc"), Buffer.from([0xff]), Buffer.from("defghijklméxyz")]);
    const root = fakeProc(0, {
      7: { stat: Buffer.concat([Buffer.from("7 ("), comm, Buffer.from(stat(7, "", "S", 2, 0, -1, 0).slice("7 (".length))]), cmdline: "" },
    });
    const [row] = await readProcTable(root);
    expect(row!.executableName).toBe("abc?defghijklm?");
    expect(row!.command).toBe("[abc?defghijklm??xyz]");
  });

  it("prints each byte of a non-ASCII character as ps does in the C locale, so it never splits an argument", async () => {
    // One argument holding a no-break space (U+00A0, bytes C2 A0) between an option and its value.
    const root = fakeProc(0, { 41: { stat: stat(41, "claude", "S", 1, 41, 41, 0), cmdline: "claude\0--resume tok-1\0" } });
    const [row] = await readProcTable(root);
    expect(row!.command).toBe("claude --resume??tok-1");
    expect(processArgv(row!.command)).toEqual(["claude", "--resume??tok-1"]);
    expect(claudeCommandSessionToken(row!.command)).toBeNull();
  });

  it("reads off the event loop: a command line that waits holds no timer, and its row comes once it is read", async () => {
    const root = fakeProc(0, {
      7: { stat: stat(7, "sleep", "S", 1, 7, -1, 0), cmdline: "sleep\0" },
      8: { stat: stat(8, "node", "S", 1, 8, -1, 0), cmdline: "" },
    });
    // A FIFO's read waits until it is written, as a cmdline's waits on its process's memory lock.
    fs.rmSync(path.join(root, "8", "cmdline"));
    execFileSync("mkfifo", [path.join(root, "8", "cmdline")]);
    let settled = false;
    const pending = readProcTable(root).finally(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(settled).toBe(false);
    const fifo = await fs.promises.open(path.join(root, "8", "cmdline"), "w");
    await fifo.write("node\0server.js\0");
    await fifo.close();
    expect((await pending).map((row) => row.command).sort()).toEqual(["node server.js", "sleep"]);
  });

  it("keeps a process whose command line cannot be read by its name in brackets, and drops one that is gone", async () => {
    const root = fakeProc(0, {
      7: { stat: stat(7, "node", "S", 1, 7, 7, 0), cmdline: "" },
      8: { stat: stat(8, "node", "S", 1, 8, 8, 0), cmdline: "" },
    });
    // A command line that cannot be read, short of the process being gone (EISDIR here, as root reads past a permission).
    fs.rmSync(path.join(root, "7", "cmdline"));
    fs.mkdirSync(path.join(root, "7", "cmdline"));
    // A process that exited between its stat and its command line.
    fs.rmSync(path.join(root, "8", "cmdline"));
    expect(await readProcTable(root)).toEqual([
      { pid: 7, ppid: 1, pgid: 7, tpgid: 7, executableName: "node", state: "S", startedAt: expect.any(String), command: "[node]", argv: null },
    ]);
  });

  it("keeps a pane's shell from reading idle when its foreground child's command line cannot be read", async () => {
    const started = "Sat Jan  1 12:00:00 2000";
    const root = writeFakeProc([
      { pid: 101, ppid: 1, pgid: 101, tpgid: 101, name: "zsh", startedAt: started, command: "-zsh" },
      { pid: 102, ppid: 101, pgid: 101, tpgid: 101, name: "vim", startedAt: started, command: "vim notes" },
    ]);
    serveProcRoot(root);
    const tmux = { getPanePid: async () => 101 };
    fs.rmSync(path.join(root, "102", "cmdline"));
    fs.mkdirSync(path.join(root, "102", "cmdline"));
    expect(await verifyPaneIdleShell({ target: "s:0.0", tmux })).toBe(false);
    // Gone, the child no longer holds the foreground.
    fs.rmSync(path.join(root, "102"), { recursive: true });
    expect(await verifyPaneIdleShell({ target: "s:0.0", tmux })).toBe(true);
  });

  it("leaves out a process whose stat is gone, and fails the whole read when a stat cannot be read for another reason", async () => {
    const root = fakeProc(0, {
      7: { stat: stat(7, "node", "S", 1, 7, 7, 0), cmdline: "node\0" },
      8: { stat: stat(8, "node", "S", 1, 8, 8, 0), cmdline: "node\0" },
    });
    // Exited between the listing and its stat.
    fs.rmSync(path.join(root, "8", "stat"));
    expect((await readProcTable(root)).map((row) => row.pid)).toEqual([7]);
    // A stat that cannot be read while its process runs (EISDIR here, as EMFILE would be): a shorter table would look whole.
    fs.mkdirSync(path.join(root, "8", "stat"));
    await expect(readProcTable(root)).rejects.toThrow(/8\/stat: EISDIR/);
  });

  it("reports permission-hidden stats without changing the row-only listing", async () => {
    const root = fakeProc(0, {
      7: { stat: stat(7, "bash", "S", 1, 7, 7, 0), cmdline: "bash\0" },
      8: { stat: stat(8, "node", "S", 7, 7, 7, 0), cmdline: "node\0" },
    });
    fs.chmodSync(path.join(root, "8", "stat"), 0);
    const census = await readPermissionHiddenProc(root, 8);
    expect(census.permissionHiddenPids).toEqual([8]);
    expect(census.rows.map((row: { pid: number }) => row.pid)).toEqual([7]);
    if (process.getuid?.() !== 0) expect((await readProcTable(root)).map(row => row.pid)).toEqual([7]);
    fs.rmSync(path.join(root, "8", "stat"));
    expect((await readProcCensus(root)).permissionHiddenPids).toEqual([]);
  });

  it("reads each process's state, so a zombie codex under the live Codex isn't taken for the seat", async () => {
    const token = "00000000-0000-7000-8000-000000000002";
    const started = "Sat Jan  1 12:00:00 2000";
    const root = writeFakeProc([
      { pid: 40, ppid: 1, pgid: 40, tpgid: 41, name: "sh", startedAt: started, command: "sh" },
      { pid: 41, ppid: 40, pgid: 41, tpgid: 41, name: "codex", startedAt: started, command: "", argv: ["codex", "resume", token] },
      { pid: 42, ppid: 41, pgid: 41, tpgid: 41, name: "codex", startedAt: started, command: "", state: "Z" },
    ]);
    serveProcRoot(root);
    const zombie = (await readProcTable(root)).find(row => row.pid === 42);
    expect(zombie).toMatchObject({ state: "Z", command: "[codex] <defunct>" });
    expect((await verifyCodexPaneProcess({ target: "%1", tmux: { getPanePid: async () => 40 },
      expectedToken: token, requireResume: true }))?.process.pid).toBe(41);
  });

  it("rejects when there is no process table to read", async () => {
    await expect(readProcTable(path.join(os.tmpdir(), "openrig-no-proc-here"))).rejects.toThrow();
  });

  it.runIf(process.platform === "linux")("reads this process as ps does, start time included", async () => {
    const rows = await readProcTable();
    const self = rows.find((row) => row.pid === process.pid)!;
    const ps = (columns: string) => execFileSync("ps", ["-o", columns, "-p", String(process.pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).trim();
    expect(self).toMatchObject({ ppid: Number(ps("ppid=")), pgid: Number(ps("pgid=")), tpgid: Number(ps("tpgid=")), executableName: ps("ucomm="), command: ps("args=") });
    expect(self.startedAt).toBe(ps("lstart="));
  });
});

describe("readProcChildren", () => {
  /** A thread's children file under the fake process 7, or (null) the thread's directory alone. */
  const thread = (root: string, tid: number, children: string | null) => {
    fs.mkdirSync(path.join(root, "7", "task", String(tid)), { recursive: true });
    if (children !== null) fs.writeFileSync(path.join(root, "7", "task", String(tid), "children"), children);
  };

  it("lists the children every thread started, as the kernel writes them, skipping a thread with no file", async () => {
    const root = fakeProc(0, { 7: { stat: stat(7, "bash", "S", 1, 7, 7, 0), cmdline: "bash\0" } });
    thread(root, 7, "8 9 ");
    thread(root, 70, "10 ");
    thread(root, 71, null);
    expect((await readProcChildren(7, root))?.sort((a, b) => a - b)).toEqual([8, 9, 10]);
    thread(root, 7, "");
    thread(root, 70, "");
    expect(await readProcChildren(7, root)).toEqual([]);
  });

  it("is null where no thread has the file, and rejects when the threads or a file can't be read", async () => {
    const root = fakeProc(0, { 7: { stat: stat(7, "bash", "S", 1, 7, 7, 0), cmdline: "bash\0" } });
    // The process is gone, or its threads can't be listed.
    await expect(readProcChildren(7, root)).rejects.toThrow(/ENOENT/);
    // A kernel without CONFIG_PROC_CHILDREN.
    thread(root, 7, null);
    expect(await readProcChildren(7, root)).toBeNull();
    // A file that exists but can't be read (EISDIR here, as root reads past a permission).
    fs.mkdirSync(path.join(root, "7", "task", "7", "children"));
    await expect(readProcChildren(7, root)).rejects.toThrow(/EISDIR/);
  });

  it("names a child this process started, on Linux, and nothing elsewhere", async () => {
    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      const children = await readProcessChildrenNow(process.pid);
      if (process.platform === "linux") expect(children).toContain(child.pid);
      else expect(children).toBeNull();
    } finally {
      child.kill();
    }
  });
});

describe("readProcessTable", () => {
  it("shares one read among the callers that ask while it runs, and reads again after", async () => {
    const first = readProcessTable();
    expect(readProcessTable()).toBe(first);
    const census = readProcessTableCensus();
    expect(readProcessTableCensus()).toBe(census);
    expect((await census).rows).toBe(await first);
    const second = readProcessTable();
    expect(second).not.toBe(first);
    await second;
  });

  it("a census for evidence begins its own read, joining none in flight, and keeps its hidden pids", async () => {
    const shared = readProcessTableCensus();
    const now = readProcessTableCensusNow(), again = readProcessTableCensusNow();
    expect(now).not.toBe(shared);
    expect(again).not.toBe(now);
    expect(readProcessTableCensus()).toBe(shared);
    const [sharedCensus, nowCensus] = await Promise.all([shared, now, again]);
    expect(nowCensus.rows).not.toBe(sharedCensus.rows);
    expect(nowCensus.rows.some((row) => row.pid === process.pid)).toBe(true);
    expect(Array.isArray(nowCensus.permissionHiddenPids)).toBe(true);
  });

  // Linux's hidepid=2 leaves another user's process out of /proc's listing altogether, with no EPERM to mark it. For the
  // pids a caller will read absence of, the kernel decides (kill(pid, 0)): only ESRCH means no process holds the pid.
  it("lists a named pid the census doesn't show as hidden while a process holds it (hidepid=2), and only then", async () => {
    const unlisted = 4_194_305; // above any pid_max, so no listing has it
    const answer = { code: "EPERM" };
    const real = process.kill.bind(process);
    const kill = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
      if (pid !== unlisted) return real(pid, signal);
      if (answer.code) throw Object.assign(new Error(`kill ${answer.code}`), { code: answer.code });
      return true;
    }) as typeof process.kill);
    try {
      // Another user's process: EPERM.
      expect((await readProcessTableCensusNow([unlisted, process.pid])).permissionHiddenPids).toContain(unlisted);
      // One this daemon may signal.
      answer.code = "";
      expect((await readProcessTableCensusNow([unlisted])).permissionHiddenPids).toContain(unlisted);
      // None holds it.
      answer.code = "ESRCH";
      expect((await readProcessTableCensusNow([unlisted])).permissionHiddenPids).not.toContain(unlisted);
      expect((await readProcessTableCensusNow()).permissionHiddenPids).not.toContain(unlisted);
      expect(kill.mock.calls.filter(([pid]) => pid === unlisted)).toEqual([[unlisted, 0], [unlisted, 0], [unlisted, 0]]);
    } finally {
      kill.mockRestore();
    }
  });

  it("clears both shared accessors after a failed census so a later read can recover", async () => {
    const root = fakeProc(0, { 7: { stat: stat(7, "bash", "S", 1, 7, 7, 0), cmdline: "bash\0" } });
    serveProcRoot(path.join(root, "missing"));
    const rows = readProcessTable(), census = readProcessTableCensus();
    expect(readProcessTable()).toBe(rows);
    expect(readProcessTableCensus()).toBe(census);
    const failures = await Promise.allSettled([rows, census]);
    expect(failures.map(result => result.status)).toEqual(["rejected", "rejected"]);
    serveProcRoot(root);
    const recoveredRows = readProcessTable(), recoveredCensus = readProcessTableCensus();
    expect(recoveredRows).not.toBe(rows);
    expect(recoveredCensus).not.toBe(census);
    expect((await recoveredCensus).rows).toBe(await recoveredRows);
    expect((await recoveredRows).map(row => row.pid)).toEqual([7]);
  });

  it.runIf(process.platform === "linux")("spawns no ps for either lister on Linux", async () => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "process-table-ps-"));
    const marker = path.join(scratch, "ps-ran");
    fs.writeFileSync(path.join(scratch, "ps"), `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 });
    vi.stubEnv("PATH", scratch);
    expect((await listNativeProcesses()).some((row) => row.pid === process.pid)).toBe(true);
    expect((await defaultListProcessesStrict()).some((row) => row.pid === process.pid)).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
  });
});


it.runIf(process.platform === "linux")("a fresh native census preserves foreground identity and detects PID reuse after a home read", async () => {
  const root = fakeProc(1700000000, {
    51: { stat: stat(51, "sh", "S", 1, 51, 52, 100), cmdline: "sh\0" },
    52: { stat: stat(52, "codex", "S", 51, 52, 52, 200), cmdline: "codex\0" },
  });
  serveProcRoot(root);
  const census = new ProcessCensus({ list: opts => listNativeProcessesOrThrow(opts) });
  const tmux = { getPanePid: async () => 51 };
  const first = await observeCodexPaneProcess({ target: "%1", tmux, listProcesses: () => census.list() });
  expect(first?.process.pid).toBe(52);
  fs.writeFileSync(path.join(root, "52", "stat"), stat(52, "codex", "S", 51, 52, 52, 300));
  const last = await observeCodexPaneProcess({ target: "%1", tmux, listProcesses: () => census.listFresh() });
  expect(last?.process.pid).toBe(52);
  expect(last?.fingerprint).not.toBe(first?.fingerprint);
});


it.skipIf(process.platform === "win32")("a fresh native observation cannot join an older census still in flight", async () => {
  let finish!: (rows: Awaited<ReturnType<typeof readProcessTable>>) => void;
  const older = new Promise<Awaited<ReturnType<typeof readProcessTable>>>(resolve => { finish = resolve; });
  const row = (pid: number) => ({ pid, ppid: 1, executableName: "sh", command: "sh", startedAt: "start" });
  const shared = vi.spyOn(processTable, "readProcessTable").mockReturnValue(older);
  const fresh = vi.spyOn(processTable, "readProcessTableCensusNow").mockResolvedValue({ rows: [row(2)], permissionHiddenPids: [] });
  try {
    const result = listNativeProcessesOrThrow({ fresh: true });
    await new Promise<void>(resolve => setImmediate(resolve));
    finish([row(1)]);
    expect((await result).map(process => process.pid)).toEqual([2]);
  } finally { finish([]); shared.mockRestore(); fresh.mockRestore(); }
});
