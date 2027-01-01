import fs from "node:fs";
import { spawn } from "node:child_process";
import { sessionRigOf } from "./session-name.js";

/**
 * A hold the machine itself asks for, when it is running out of room: while the file named by
 * OPENRIG_HOST_HOLD_FILE exists, new agents don't start and no new work is delivered to agents, so nothing new this
 * daemon starts takes the last of the room. The kernel (the Advisor and the Operator) keeps starting and receiving
 * work, a person's own messages still go through, and agents already running keep going; nothing is stopped or
 * deleted.
 *
 * Whatever manages the machine writes the file and removes it once there is room again. Its content is optional JSON:
 * { "reason": "disk", "message": "…" }; the message is what a refused launch says, followed by where the hold comes
 * from and how to lift it. Unset, the hold never applies.
 *
 * The file is read off the event loop, every ten seconds once started (and when `current()` finds the last read
 * older than that): `current()` answers from the last read and never waits. Only a regular file of at most MAX_CONTENT_BYTES is read for its words; any
 * other file that exists (too large, a folder, a pipe) still holds, with the default words. When the daemon can't tell
 * whether the file exists (the folder can't be searched, or a part of the path isn't a folder), it holds and says
 * exactly that, and how to lift it.
 *
 * Every read has a time bound (READ_TIMEOUT_MS): a stat or read that doesn't answer in time (a stalled network mount,
 * say) counts as "can't tell" with the reason "timeout", so daemon start and the cached answer never wait on it. A late
 * answer is dropped. While such a call is still out, no second one is made in the daemon (each would pin one of its
 * few I/O threads): the file is read instead by a short-lived child process, killed at the same bound, so a removed or
 * readable file is seen at the next pass whatever became of the stuck call. Probes that keep failing are spaced further
 * apart (doubling from the read interval to MAX_PROBE_DELAY_MS). A child is counted until it has exited, not only until
 * it's killed: SIGKILL ends it at once unless the kernel holds it in a file system call, and then it exits when that call
 * returns. No new child starts while MAX_LIVE_PROBES are still alive, so they can't pile up. Once the stuck call settles,
 * reads are made in the daemon again.
 * The words are read from the open file, at most MAX_CONTENT_BYTES of it, so a file that grows or is replaced after
 * its stat is never read whole.
 */
export interface HostHold {
  reason: string;
  message: string;
  since: string | null;
}

export const HOST_HOLD_FILE_ENV = "OPENRIG_HOST_HOLD_FILE";
const DEFAULT_MESSAGE = "This machine is nearly out of room, so new agents and new work wait until there is room again. "
  + "The Advisor and Needs you still work.";
const READ_EVERY_MS = 10_000;
export const READ_TIMEOUT_MS = 2_000;
export const MAX_PROBE_DELAY_MS = 5 * 60_000;
export const MAX_LIVE_PROBES = 2;
/** Probe children spawned and not yet exited, across the process. */
let liveProbes = 0;
export const liveProbeCount = () => liveProbes;

/** What one look at the file found: absent, an error, or what exists (its words only from a small regular file). */
export type HoldFacts = { missing: true } | { error: string } | { file: boolean; mtimeMs: number; text: string | null };
/** A look made outside the daemon, answered within its bound. */
export type HoldProbe = (path: string, timeoutMs: number) => Promise<{ hold: HostHold | null; timedOut: boolean }>;
export const MAX_CONTENT_BYTES = 4096;

/** Where the hold comes from and how to lift it, said after every hold's words. */
export const liftWords = (path: string) => `(Held by ${HOST_HOLD_FILE_ENV} at ${path}; removing that file lifts it.)`;

export class HostHoldFile {
  private cached: { at: number; hold: HostHold | null } | null = null;
  private pending: Promise<HostHold | null> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** The daemon's own file system call still out after its bound, if any (at most one: no second is made meanwhile). */
  private stalled = false;
  private probeDelay: number;
  private nextProbeAt = 0;
  constructor(readonly path: string | null, private readonly now: () => number = () => Date.now(),
    private readonly readEveryMs = READ_EVERY_MS, private readonly readTimeoutMs = READ_TIMEOUT_MS,
    private readonly readFile: (path: string) => Promise<HostHold | null> = readHold,
    private readonly probe: HoldProbe = childProbe) {
    this.probeDelay = readEveryMs;
  }

  /** Keeps the answer fresh in the background: a read every interval, on a timer that never keeps the process alive, so
   *  `current()` is at most one interval old. The daemon starts it after its first read. */
  start(): void {
    if (!this.path || this.timer) return;
    this.timer = setInterval(() => { void this.read(); }, this.readEveryMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** The hold as last read, or null (none yet read, or none). Starts the next read when one is due; never waits. */
  current(): HostHold | null {
    if (!this.path) return null;
    if (!this.cached || this.now() - this.cached.at >= this.readEveryMs) void this.read();
    return this.cached?.hold ?? null;
  }

  /** Reads the file now and keeps the answer: a read already under way (begun before this call, so possibly before a
   *  change it should see) is waited for, then a new one made. Never rejects. */
  refresh(): Promise<HostHold | null> {
    if (!this.path) return Promise.resolve(null);
    if (this.pending) return this.pending.then(() => this.refresh());
    return this.read();
  }

  private read(): Promise<HostHold | null> {
    if (!this.path) return Promise.resolve(null);
    if (this.pending) return this.pending;
    const path = this.path;
    this.pending = this.boundedRead(path)
      .then((hold) => { this.cached = { at: this.now(), hold }; return hold; })
      .finally(() => { this.pending = null; });
    return this.pending;
  }

  /** One read, answered within readTimeoutMs: "can't tell (timeout)" when it doesn't answer in time. In the daemon while
   *  none of its own calls is stuck; otherwise by a child process (probe), spaced out while those keep failing. A late
   *  answer never reaches the cache. Never rejects. */
  private async boundedRead(path: string): Promise<HostHold | null> {
    if (this.stalled) {
      if (this.now() < this.nextProbeAt) return cannotTell(path, "timeout");
      const { hold, timedOut } = await this.probe(path, this.readTimeoutMs)
        .catch(() => ({ hold: cannotTell(path, "unknown"), timedOut: false }));
      this.probeDelay = timedOut ? Math.min(this.probeDelay * 2, MAX_PROBE_DELAY_MS) : this.readEveryMs;
      this.nextProbeAt = timedOut ? this.now() + this.probeDelay : 0;
      return hold;
    }
    const io = this.readFile(path).catch((): HostHold => cannotTell(path, "unknown"));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), this.readTimeoutMs);
      timer.unref?.();
    });
    const answer = await Promise.race([io, timeout]);
    clearTimeout(timer);
    if (answer !== "timeout") return answer;
    this.stalled = true;
    void io.finally(() => { this.stalled = false; this.probeDelay = this.readEveryMs; this.nextProbeAt = 0; });
    return cannotTell(path, "timeout");
  }

  /** Whether automatic delivery to this session waits. The kernel's seats, and addresses that aren't a rig's seat
   *  (people), are never held. */
  holdsSession(session: string): boolean {
    const rig = sessionRigOf(session);
    return !!rig && rig !== "kernel" && this.current() !== null;
  }
}

function cannotTell(path: string, code: string): HostHold {
  return { reason: "unknown", since: null,
    message: `This daemon can't tell whether the machine's hold is set (${HOST_HOLD_FILE_ENV} at ${path}: ${code}), so new agents and `
      + `new work wait. Let the daemon read that folder, or remove the setting and restart the daemon, to lift it.` };
}

/** The hold that facts describe: none when the file is absent; "can't tell" on an error; else its words, or the default. */
export function holdOf(path: string, facts: HoldFacts): HostHold | null {
  if ("missing" in facts) return null;
  if ("error" in facts) return cannotTell(path, facts.error);
  let reason = "host";
  let message = DEFAULT_MESSAGE;
  if (facts.file && facts.text !== null) {
    try {
      const parsed = JSON.parse(facts.text) as { reason?: unknown; message?: unknown };
      if (typeof parsed?.reason === "string" && parsed.reason.trim()) reason = parsed.reason.trim().slice(0, 40);
      if (typeof parsed?.message === "string" && parsed.message.trim()) message = parsed.message.trim().slice(0, 500);
    } catch { /* an empty or partial file keeps the default words; it existed, so the machine asked */ }
  }
  const since = Number.isFinite(facts.mtimeMs) ? new Date(facts.mtimeMs).toISOString() : null;
  return { reason, message: `${message} ${liftWords(path)}`, since };
}

async function readFacts(path: string): Promise<HoldFacts> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    return code === "ENOENT" ? { missing: true } : { error: code };
  }
  let text: string | null = null;
  if (stat.isFile() && stat.size <= MAX_CONTENT_BYTES) {
    try { text = await readAtMost(path, MAX_CONTENT_BYTES); } catch { /* vanished or unreadable since its stat: the default words */ }
  }
  return { file: stat.isFile(), mtimeMs: stat.mtimeMs, text };
}

async function readHold(path: string): Promise<HostHold | null> {
  return holdOf(path, await readFacts(path));
}

/** The same look as readFacts, synchronously, in a child process: it prints the facts as JSON. Its file system calls are
 *  the child's own, so a stuck one never pins the daemon's threads, and the child is killed at its bound. */
const PROBE_SCRIPT = `(() => {
  const fs = require("fs"), p = process.argv[process.argv.length - 1], max = ${MAX_CONTENT_BYTES};
  const out = (o) => process.stdout.write(JSON.stringify(o));
  let st;
  try { st = fs.statSync(p); } catch (e) { return out(e.code === "ENOENT" ? { missing: true } : { error: String(e.code || "unknown") }); }
  let text = null;
  if (st.isFile() && st.size <= max) {
    try {
      const fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
      try {
        if (fs.fstatSync(fd).isFile()) {
          const b = Buffer.alloc(max + 1); let n = 0, r = 0;
          while (n < b.length && (r = fs.readSync(fd, b, n, b.length - n, n)) > 0) n += r;
          if (n <= max) text = b.subarray(0, n).toString("utf8");
        }
      } finally { fs.closeSync(fd); }
    } catch {}
  }
  out({ file: st.isFile(), mtimeMs: st.mtimeMs, text });
})();`;

/** Looks at the file from a child process, killed (SIGKILL) if it hasn't answered within timeoutMs; none is started while
 *  MAX_LIVE_PROBES children are still alive ("can't tell (timeout)" then). `command` and `killSignal` are for tests. */
export function childProbe(path: string, timeoutMs: number,
  command: string[] = [process.execPath, "-e", PROBE_SCRIPT, "--", path],
  killSignal: NodeJS.Signals = "SIGKILL"): Promise<{ hold: HostHold | null; timedOut: boolean }> {
  if (liveProbes >= MAX_LIVE_PROBES) return Promise.resolve({ hold: cannotTell(path, "timeout"), timedOut: true });
  return new Promise((resolve) => {
    let done = false, out = "";
    const finish = (r: { hold: HostHold | null; timedOut: boolean }) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command[0]!, command.slice(1), { stdio: ["ignore", "pipe", "ignore"], env: {} });
    } catch {
      return resolve({ hold: cannotTell(path, "unknown"), timedOut: false });
    }
    liveProbes++;
    let exited = false;
    const gone = () => { if (!exited) { exited = true; liveProbes--; } };
    child.on("exit", gone);
    const timer = setTimeout(() => { child.kill(killSignal); finish({ hold: cannotTell(path, "timeout"), timedOut: true }); }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => { if (out.length < 64 * 1024) out += chunk.toString("utf8"); });
    child.on("error", () => { gone(); finish({ hold: cannotTell(path, "unknown"), timedOut: false }); });
    child.on("close", () => {
      let facts: HoldFacts | null = null;
      try { facts = JSON.parse(out) as HoldFacts; } catch { facts = null; }
      finish({ hold: facts && typeof facts === "object" ? holdOf(path, facts) : cannotTell(path, "unknown"), timedOut: false });
    });
  });
}

/** The open file's text when it is still a regular file of at most `max` bytes, else null. Opened without blocking (a
 *  file replaced by a pipe since its stat never waits for a writer), and never more than max + 1 bytes read. */
async function readAtMost(path: string, max: number): Promise<string | null> {
  const handle = await fs.promises.open(path, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    if (!(await handle.stat()).isFile()) return null;
    const buffer = Buffer.alloc(max + 1);
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return filled > max ? null : buffer.subarray(0, filled).toString("utf8");
  } finally {
    await handle.close();
  }
}

export function hostHoldFromEnv(env: NodeJS.ProcessEnv = process.env): HostHoldFile {
  const value = env[HOST_HOLD_FILE_ENV]?.trim();
  return new HostHoldFile(value ? value : null);
}
