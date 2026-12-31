import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { parseLinuxProcessArguments } from "./native-process-arguments.js";
import { readWindowsProcessesStrict } from "./windows-process-table.js";

const execFileAsync = promisify(execFile);

/** One OS process, as `ps -Ao pid,ppid,pgid,tpgid,ucomm,lstart,command` prints it in the C locale. */
export interface ProcessTableRow {
  pid: number;
  ppid: number;
  /** POSIX-only; absent on Windows. Never use a synthetic foreground group. */
  pgid?: number;
  tpgid?: number;
  platform?: "win32";
  /** An observed Windows PID/parent with unreadable runtime identity; not an omitted process. */
  identityReadable?: false;
  /** Such a Windows row whose process had exited right after the listing. */
  ended?: true;
  executablePath?: string;
  executableName: string;
  /** lstart, in local time: the identity half of pid + start time. */
  startedAt: string;
  command: string;
  /** Exact argv for Codex and foreground processes from this same /proc sample; null when unreadable or malformed. */
  argv?: string[] | null;
  /** The run state's letter from the same /proc stat line (`Z` is a zombie, proc_pid_stat(5) field 3). Absent where it
   *  wasn't read: `ps` on other platforms isn't asked for it. */
  state?: string;
}

/** Permission-hidden Linux processes make absence unprovable, without changing the rows a listing exposes. */
export interface ProcessTableCensus {
  rows: ProcessTableRow[];
  permissionHiddenPids: number[];
}

let inFlight: Promise<ProcessTableRow[]> | null = null;
let censusInFlight: Promise<ProcessTableCensus> | null = null;
let procRoot = "/proc";

/**
 * The OS process table, every observer's one source: read from /proc on Linux, where a `ps` would cost the daemon a
 * fork of its whole process, and from one `ps` elsewhere. Callers asking while a read is in flight share it; a later
 * call reads again, so two samples taken one after the other stay two observations. Rejects when the table cannot be
 * read.
 */
export function readProcessTable(): Promise<ProcessTableRow[]> {
  inFlight ??= readProcessTableCensus().then(census => census.rows);
  return inFlight;
}

/** The same shared read, with the omissions relevant to a caller using absence as evidence. */
export function readProcessTableCensus(): Promise<ProcessTableCensus> {
  censusInFlight ??= (process.platform === "win32" ? readWindowsProcessesStrict().then(rows => ({ rows, permissionHiddenPids: [] }))
    : process.platform === "linux" ? readProcCensus(procRoot)
    : readPsTable().then(rows => ({ rows, permissionHiddenPids: [] }))).finally(() => {
      censusInFlight = null;
      inFlight = null;
    });
  return censusInFlight;
}

/** A census of the table that begins now and is shared with no other caller, for evidence that must be newer than this
 *  moment: a shared read still in flight may have listed its processes before a process started. Its permission-hidden
 *  pids are kept, so a caller using absence as evidence can tell it couldn't see every process. `pids` are processes a
 *  caller will read absence of: Linux's hidepid=2 leaves another user's process out of /proc's listing altogether, with
 *  no EPERM to mark it, so each of them the census doesn't list while a process still holds its pid is hidden too. */
export function readProcessTableCensusNow(pids: readonly number[] = []): Promise<ProcessTableCensus> {
  const read: Promise<ProcessTableCensus> = process.platform === "win32" ? readWindowsProcessesStrict().then(rows => ({ rows, permissionHiddenPids: [] }))
    : process.platform === "linux" ? readProcCensus(procRoot)
    : readPsTable().then(rows => ({ rows, permissionHiddenPids: [] }));
  return read.then((census) => {
    const unlisted = pids.filter(pid => !census.rows.some(row => row.pid === pid) && !census.permissionHiddenPids.includes(pid) && pidHeld(pid));
    return unlisted.length ? { ...census, permissionHiddenPids: [...census.permissionHiddenPids, ...unlisted] } : census;
  });
}

/** Whether a process holds `pid` now. kill(pid, 0) asks the kernel, which no /proc mount option hides from: it fails with
 *  ESRCH only when no process does (EPERM is another user's process). A /proc of a test's own answers by its pid's
 *  directory. */
function pidHeld(pid: number): boolean {
  if (procRoot !== "/proc") return fs.existsSync(`${procRoot}/${pid}`);
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Whether /proc is mounted with hidepid, which can leave another user's processes out of a census altogether, so
 *  their absence proves nothing. False off Linux; true when the mount table can't be read. */
export async function procHidesProcesses(mountinfo = "/proc/self/mountinfo", platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (platform !== "linux") return false;
  let text: string;
  try { text = await fs.promises.readFile(mountinfo, "utf8"); } catch { return true; }
  return text.split("\n").some((line) => {
    const [mount = "", sb] = line.split(" - ");
    if (!sb || mount.split(" ")[4] !== "/proc") return false;
    const hidepid = /(?:^|,)hidepid=([^,]+)/.exec(sb.split(" ")[2] ?? "")?.[1];
    return hidepid !== undefined && hidepid !== "0" && hidepid !== "off";
  });
}

/** A census that begins now and can show every process: none hidden from this user and no hidepid on /proc. Null
 *  otherwise, for a caller that uses a process's absence as evidence. */
export async function readCompleteProcessCensusNow(): Promise<ProcessTableCensus | null> {
  if (await procHidesProcesses()) return null;
  const census = await readProcessTableCensusNow();
  return census.permissionHiddenPids.length === 0 ? census : null;
}

/** A process's children as Linux lists them, read now: every owner's, including those /proc's hidepid=2 leaves out of
 *  a census. Null where there's no such list (another platform, or a kernel without it). */
export function readProcessChildrenNow(pid: number): Promise<number[] | null> {
  return process.platform === "linux" ? readProcChildren(pid, procRoot) : Promise.resolve(null);
}

/** The pids in a process's `task/<tid>/children` files (`root` for tests). Each lists the children one thread started,
 *  so every thread's is read; a thread that exited meanwhile has none. The files are the process's own, readable under
 *  any hidepid. Null when no thread has one (a kernel without CONFIG_PROC_CHILDREN). Rejects when the threads can't be
 *  listed (the process is gone) or a file that exists can't be read. */
export async function readProcChildren(pid: number, root = "/proc"): Promise<number[] | null> {
  const task = `${root}/${pid}/task`;
  let listed = false;
  const children: number[] = [];
  for (const tid of await fs.promises.readdir(task)) {
    let text: string;
    try {
      text = await fs.promises.readFile(`${task}/${tid}/children`, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    listed = true;
    for (const child of text.split(/\s+/)) if (child) children.push(Number(child));
  }
  return listed ? children : null;
}

/** Points the Linux read at a /proc of a test's own, so a scenario's processes reach the observers through it; no
 *  argument puts the real /proc back. */
export function setProcRootForTest(root = "/proc"): void {
  procRoot = root;
}

const PS_ROW = /^(\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(.+?)\s+(\w{3}\s+\w{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/;

async function readPsTable(): Promise<ProcessTableRow[]> {
  // lstart is locale-formatted; the child-only C locale keeps the English date the parser expects.
  const { stdout } = await execFileAsync("ps", ["-Ao", "pid,ppid,pgid,tpgid,ucomm,lstart,command"], { encoding: "utf-8", maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } });
  return stdout.split("\n").slice(1).flatMap((line) => {
    // ucomm may contain spaces on every platform: macOS app helpers (`Slack Helper`), and on
    // Linux task names set by prctl(PR_SET_NAME) or process.title (`tmux: server`,
    // `node (vitest 1)`). lstart always begins with a weekday word and runs to the year, and
    // ucomm (16 bytes at most) is too short to contain such a date, so matching ucomm lazily
    // up to the first date is exact.
    const match = line.trim().match(PS_ROW);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), tpgid: Number(match[4]), executableName: match[5]!, startedAt: match[6]!, command: match[7]! }] : [];
  });
}

// USER_HZ (`getconf CLK_TCK`), the unit of /proc's start times. The kernel fixes it at 100 for user space on every
// architecture Node supports (x64, arm, arm64, ppc64, s390x, riscv64, loong64), whatever its own tick rate; only
// Alpha and IA-64 used another. A constant spares a sysconf call Node does not expose.
const TICKS_PER_SECOND = 100;
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** ps's lstart (ctime's layout, local time): `Fri Oct  6 09:05:01 2026`. */
function lstart(epochSeconds: number): string {
  const d = new Date(epochSeconds * 1000);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${String(d.getDate()).padStart(2, " ")} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())} ${d.getFullYear()}`;
}

/** Each process's start time as first read here, by /proc root and `pid:start ticks`, with the read that added it.
 *  /proc/stat's btime is the wall clock less the uptime, so it moves when a VM's slow guest clock is stepped forward
 *  (WSL2: a few seconds about every 35 s) though nothing rebooted. A start time is half a process's identity, so a
 *  process keeps the one it was first read with; one first seen now is dated by the btime read now. An entry goes once
 *  a whole read finishes without its process, unless a later read added it. A process whose stat that read was
 *  denied still runs, so its entry stays. */
const startTimes = new Map<string, Map<string, { startedAt: string; addedBy: number }>>();

function startedAtFor(root: string, read: number, pid: string, ticks: number, bootTime: number): string {
  let known = startTimes.get(root);
  if (!known) startTimes.set(root, known = new Map());
  const key = `${pid}:${ticks}`;
  const entry = known.get(key);
  if (entry) return entry.startedAt;
  const startedAt = lstart(bootTime + Math.floor(ticks / TICKS_PER_SECOND));
  known.set(key, { startedAt, addedBy: read });
  return startedAt;
}

function forgetExited(root: string, read: number, seen: Set<string>, hiddenPids: number[]): void {
  const known = startTimes.get(root);
  if (!known) return;
  const hidden = new Set(hiddenPids.map(String));
  for (const [key, entry] of known) {
    if (entry.addedBy < read && !seen.has(key) && !hidden.has(key.slice(0, key.indexOf(":")))) known.delete(key);
  }
}

/** What ps prints in the C locale of a name or command line read one character a byte (latin1): a control character
 *  is a `.`, each byte of a non-ASCII character a `?`. Identity reads the command line as ps prints it: a character
 *  such as a no-break space inside an argument is no separator there. */
function printable(bytes: string): string {
  return bytes.replace(/[\u0000-\u001f\u007f]/g, ".").replace(/[\u0080-\u00ff]/g, "?");
}

/** A file read under /proc: its bytes one character a byte (so names are cut and printed on bytes as ps does), or the
 *  code of the error that kept it from being read. */
type ProcFile = string | { code: string };

/** Part of a /proc's table, as the reader sends it: the boot time, then pids with their stat and cmdline (null once
 *  the stat could not be read, its process gone or hidden). The last part is `done`; a read that failed whole sends
 *  its error instead. */
type ProcPart =
  | { id: number; bootTime: number; files: Array<[pid: string, stat: ProcFile, cmdline: ProcFile | null]>; done: boolean }
  | { id: number; error: string };

// The reader's thread. It reads every file synchronously, the cheapest way: as many asynchronous reads cost ten times
// that in the thread pool, as much CPU as the `ps` they replace. A file is read as UTF-8, Node's one native call, and
// read again one character a byte only when it holds a byte that is no UTF-8 (rare). The table is sent in parts of
// PIDS_PER_PART pids, so the event loop parses it a part at a time. A pid whose stat cannot be read is left out only
// when ps leaves it out too: its process is gone (ENOENT, ESRCH), or hidden from this user by /proc's hidepid (EPERM,
// EACCES). Any other failure (out of file descriptors, say) fails the read whole, as a `ps` that cannot run does,
// rather than giving a shorter table that looks complete.
const READER_SOURCE = String.raw`
  const fs = require("node:fs");
  const { parentPort } = require("node:worker_threads");
  const PIDS_PER_PART = 100;
  const STAT_LEFT_OUT = new Set(["ENOENT", "ESRCH", "EPERM", "EACCES"]);

  function read(file) {
    try {
      const text = fs.readFileSync(file, "utf8");
      if (!/[^\x00-\x7f]/.test(text)) return text;
      return text.includes("�") ? fs.readFileSync(file, "latin1") : Buffer.from(text, "utf8").toString("latin1");
    } catch (error) {
      return { code: String(error.code) };
    }
  }

  parentPort.on("message", ({ id, root }) => {
    try {
      const bootTime = Number(/^btime (\d+)$/m.exec(fs.readFileSync(root + "/stat", "utf8"))?.[1]);
      if (!Number.isFinite(bootTime)) throw new Error(root + "/stat has no btime");
      const pids = fs.readdirSync(root).filter((entry) => /^\d+$/.test(entry));
      for (let start = 0; start === 0 || start < pids.length; start += PIDS_PER_PART) {
        const files = pids.slice(start, start + PIDS_PER_PART).map((pid) => {
          const stat = read(root + "/" + pid + "/stat");
          if (typeof stat === "string") return [pid, stat, read(root + "/" + pid + "/cmdline")];
          if (!STAT_LEFT_OUT.has(stat.code)) throw new Error("cannot read " + root + "/" + pid + "/stat: " + stat.code);
          return [pid, stat, null];
        });
        parentPort.postMessage({ id, bootTime, files, done: start + PIDS_PER_PART >= pids.length });
      }
    } catch (error) {
      parentPort.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
    }
  });
`;

let reader: Worker | null = null;
let lastAsk = 0;
const asked = new Map<number, { worker: Worker; root: string; seen: Set<string>; census: ProcessTableCensus;
  resolve: (census: ProcessTableCensus) => void; reject: (error: Error) => void }>();

/** The process table read from /proc (`root` for tests): the rows ps would print, without a process of its own. The
 *  files are read on the reader's thread: a read that waits (a cmdline waits on its process's memory lock) holds that
 *  thread, never the daemon's event loop, which only parses what it is sent. */
export function readProcTable(root = "/proc"): Promise<ProcessTableRow[]> {
  return readProcCensus(root).then(census => census.rows);
}

/** A /proc read whose permission omissions stay distinct from processes that have exited. */
export function readProcCensus(root = "/proc"): Promise<ProcessTableCensus> {
  const worker = reader ??= startReader();
  const id = ++lastAsk;
  // Idle, the reader keeps no process up; while an answer is owed it does.
  worker.ref();
  return new Promise((resolve, reject) => {
    asked.set(id, { worker, root, seen: new Set(), census: { rows: [], permissionHiddenPids: [] }, resolve, reject });
    worker.postMessage({ id, root });
  });
}

function startReader(): Worker {
  const worker = new Worker(READER_SOURCE, { eval: true, execArgv: [] });
  worker.unref();
  worker.on("message", (part: ProcPart) => {
    const ask = asked.get(part.id);
    if (!ask) return;
    if ("files" in part) {
      for (const [pid, stat, cmdline] of part.files) {
        const row = procRow(pid, stat, cmdline, (ticks) => {
          ask.seen.add(`${pid}:${ticks}`);
          return startedAtFor(ask.root, part.id, pid, ticks, part.bootTime);
        });
        if (row) ask.census.rows.push(row);
        if (typeof stat !== "string" && (stat.code === "EPERM" || stat.code === "EACCES")) {
          ask.census.permissionHiddenPids.push(Number(pid));
        }
      }
      if (!part.done) return;
    }
    asked.delete(part.id);
    if (asked.size === 0) worker.unref();
    if ("files" in part) {
      forgetExited(ask.root, part.id, ask.seen, ask.census.permissionHiddenPids);
      ask.resolve(ask.census);
    }
    else ask.reject(new Error(part.error));
  });
  // A reader lost fails what it owed, and only that: its `error` then its `exit` may come after the next read has
  // started another, whose reads are its own.
  const lost = (error: Error) => {
    if (reader === worker) reader = null;
    for (const [id, ask] of asked) {
      if (ask.worker !== worker) continue;
      asked.delete(id);
      ask.reject(error);
    }
  };
  worker.on("error", lost);
  worker.on("exit", (code) => lost(new Error(`the /proc reader exited with code ${code}`)));
  return worker;
}

/** The errors of a read under /proc/<pid> once the process has exited. */
const PROCESS_GONE = new Set(["ENOENT", "ESRCH"]);

function procRow(pid: string, stat: ProcFile, cmdlineFile: ProcFile | null, startedAt: (ticks: number) => string): ProcessTableRow | null {
  // Exited between the listing and the read, or hidden; without its stat ps lists nothing of it either.
  if (typeof stat !== "string" || cmdlineFile === null) return null;
  // Only a process that is gone is dropped. One whose command line cannot be read (denied, say) is still running, and
  // its foreground still counts: ps lists it by its name in brackets.
  if (typeof cmdlineFile !== "string" && PROCESS_GONE.has(cmdlineFile.code)) return null;
  const cmdline = typeof cmdlineFile === "string" ? cmdlineFile : "";
  // `pid (comm) state ppid pgrp session tty_nr tpgid …`: comm may hold spaces and parentheses, so fields count from
  // its last `)`; the start time is the 22nd field, in ticks since boot.
  const close = stat.lastIndexOf(")");
  const fields = stat.slice(close + 2).split(" ");
  if (close < 0 || fields.length < 20) return null;
  const comm = stat.slice(stat.indexOf("(") + 1, close);
  const name = printable(comm);
  // A kernel thread or a zombie has no command line, and an unreadable one shows none: ps shows its name in brackets.
  const command = printable(cmdline.replace(/[\0\n]/g, " ")).trim()
    || `[${name}]${fields[0] === "Z" ? " <defunct>" : ""}`;
  return {
    pid: Number(pid),
    ppid: Number(fields[1]),
    pgid: Number(fields[2]),
    tpgid: Number(fields[5]),
    // The kernel may give a worker thread a longer name; ucomm is the task name's 15 bytes.
    executableName: printable(comm.slice(0, 15)),
    state: fields[0],
    startedAt: startedAt(Number(fields[19])),
    command,
    ...(name === "codex" || (Number(fields[2]) > 0 && fields[2] === fields[5]) ? { argv: typeof cmdlineFile === "string"
      ? parseLinuxProcessArguments(Buffer.from(cmdlineFile, "latin1")) : null } : {}),
  };
}

