import fs from "node:fs";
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
 * say) counts as "can't tell" with the reason "timeout", so daemon start and the cached answer never wait on it. The
 * next read is a fresh call, so a mount that recovers or a removed file is seen at the next pass, whatever became of
 * the old one; at most MAX_STALLED calls may be out past their bound (more would take the I/O threads), and beyond
 * that a read answers "timeout" at once. A late answer is dropped.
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
export const MAX_STALLED = 2;
export const MAX_CONTENT_BYTES = 4096;

/** Where the hold comes from and how to lift it, said after every hold's words. */
export const liftWords = (path: string) => `(Held by ${HOST_HOLD_FILE_ENV} at ${path}; removing that file lifts it.)`;

export class HostHoldFile {
  private cached: { at: number; hold: HostHold | null } | null = null;
  private pending: Promise<HostHold | null> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** File system calls still out after their time bound: a new one starts only while fewer than MAX_STALLED are. */
  private stalled = 0;
  constructor(readonly path: string | null, private readonly now: () => number = () => Date.now(),
    private readonly readEveryMs = READ_EVERY_MS, private readonly readTimeoutMs = READ_TIMEOUT_MS,
    private readonly readFile: (path: string) => Promise<HostHold | null> = readHold) {}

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

  /** One read, answered within readTimeoutMs: "can't tell (timeout)" when the file system doesn't answer in time, or
   *  at once while MAX_STALLED calls are still out. A late answer never reaches the cache. Never rejects. */
  private boundedRead(path: string): Promise<HostHold | null> {
    if (this.stalled >= MAX_STALLED) return Promise.resolve(cannotTell(path, "timeout"));
    const io = this.readFile(path).catch((): HostHold => cannotTell(path, "unknown"));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), this.readTimeoutMs);
      timer.unref?.();
    });
    return Promise.race([io, timeout]).then((answer) => {
      clearTimeout(timer);
      if (answer !== "timeout") return answer;
      this.stalled++;
      void io.finally(() => { this.stalled--; });
      return cannotTell(path, "timeout");
    });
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

async function readHold(path: string): Promise<HostHold | null> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    if (code === "ENOENT") return null;
    return cannotTell(path, code);
  }
  const since = stat.mtime.toISOString();
  let reason = "host";
  let message = DEFAULT_MESSAGE;
  if (stat.isFile() && stat.size <= MAX_CONTENT_BYTES) {
    try {
      const text = await readAtMost(path, MAX_CONTENT_BYTES);
      if (text !== null) {
        const parsed = JSON.parse(text) as { reason?: unknown; message?: unknown };
        if (typeof parsed?.reason === "string" && parsed.reason.trim()) reason = parsed.reason.trim().slice(0, 40);
        if (typeof parsed?.message === "string" && parsed.message.trim()) message = parsed.message.trim().slice(0, 500);
      }
    } catch { /* an empty, partial or vanished file keeps the default words; it existed, so the machine asked */ }
  }
  return { reason, message: `${message} ${liftWords(path)}`, since };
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
