import fs from "node:fs";
import { spawn } from "node:child_process";
import { isHumanSeatSessionRef, sessionRigOf } from "./session-name.js";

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
 * few I/O threads), and the file is looked at by short-lived child processes instead, each killed at the same bound:
 * - on the timer, spaced further apart while they keep failing (doubling from the read interval to MAX_PROBE_DELAY_MS),
 *   with at most MAX_LIVE_PROBES alive: a child counts until it has exited, not only until it's killed (SIGKILL ends it
 *   at once unless the kernel holds it in a file system call, and then only when that call returns, if ever);
 * - when the hold file's folder reports a change, a look for that change, whatever the timed children are doing. A look
 *   still out for an EARLIER change doesn't block it (it's looking at what was there before); only one for the same change
 *   does, or MAX_CHANGE_LOOKS change looks alive at once (a backstop: each for a later change than the one before, all held
 *   in the kernel). An unanswered change look is tried again on the next pass. While the daemon's call is stuck (and only
 *   then), a long-lived watcher child (fs.watch on the folder) reports the changes, so nothing on the daemon's event loop
 *   touches the path: one at a time (a watcher asked to end, when the daemon's call settles or the watch isn't set within
 *   the read bound, counts until its process exits), its restarts spaced out like failed looks. Its watch being set counts
 *   as a change: the folder answered.
 * A pass that makes no look changes nothing: the last look's answer stands while the watch is set and no change has been
 * reported since, for at most MAX_PROBE_DELAY_MS (then its age counts as a change, so a fresh look is tried); with no watch
 * set (a gap in the watch voids it), a change not yet looked at, or no answered look, it's "can't tell", which holds.
 * A look's answer counts only for the changes reported before it: one that lands after a newer change was reported isn't
 * given as the answer (that change gets its own look, or it's "can't tell"). So a change made on this machine can be looked at afresh
 * once it's reported, even while the daemon's call, both timed children and earlier change looks are stuck, while a change
 * slot is free.
 * No fresh look is made while the daemon's call is stuck, both timed children are alive, and either no change is reported
 * (a change from another machine on a network mount; a folder that can't be watched) and no standing answer has aged out,
 * or MAX_CHANGE_LOOKS change looks are alive, or one for the latest change is. Then a removed file keeps holding, even if its
 * path is readable again, until a look answers; the words say to remove the setting and restart the daemon if it doesn't lift.
 * Once the daemon's call settles, reads are made in the daemon again.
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
/** Which bound a probe child counts against: the timer's (MAX_LIVE_PROBES) or a reported change's (one). */
export type ProbeSlot = "timer" | `change:${number}`;
/** Change looks alive at once, across every change: a backstop, reached only when that many looks, each for a later change
 *  than the one before, are all held in the kernel. */
export const MAX_CHANGE_LOOKS = 4;
/** Probe children spawned and not yet exited, across the process, by pid, with the slot each holds. */
const liveProbes = new Map<number, ProbeSlot>();
export const liveProbeCount = (slot?: ProbeSlot | "change") => (slot
  ? [...liveProbes.values()].filter((s) => (slot === "change" ? s.startsWith("change:") : s === slot)).length : liveProbes.size);

/** What one look at the file found: absent, an error, or what exists (its words only from a small regular file). */
export type HoldFacts = { missing: true } | { error: string } | { file: boolean; mtimeMs: number; text: string | null };
/** A look made outside the daemon, answered within its bound. */
export type HoldProbe = (path: string, timeoutMs: number, slot?: ProbeSlot) => Promise<{ hold: HostHold | null; timedOut: boolean; refused?: boolean }>;
/** Watches the hold file's folder; onChange on each change that may concern the file, and once when the watch is set. */
export type HoldWatch = (path: string, onChange: () => void, readyWithinMs: number) => Watcher;
/** alive: its process hasn't exited. watching: its watch is set (it said so) and it hasn't exited. */
export interface Watcher { alive(): boolean; watching(): boolean; stop(): void }
export const MAX_CONTENT_BYTES = 4096;

/** Where the hold comes from and how to lift it, said after every hold's words. The removal is seen by a bounded read; when no
 *  read can be made (every one still stuck), the way out is the setting itself. */
export const liftWords = (path: string) => `(Held by ${HOST_HOLD_FILE_ENV} at ${path}. Removing that file lifts it once the daemon sees it's gone; if it doesn't, remove the setting and restart the daemon.)`;

export class HostHoldFile {
  private cached: { at: number; hold: HostHold | null } | null = null;
  private pending: Promise<HostHold | null> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** The daemon's own file system call still out after its bound, if any (at most one: no second is made meanwhile). */
  private stalled = false;
  private probeDelay: number;
  private nextProbeAt = 0;
  /** Changes reported so far (the watcher's start counts as one), and the latest one a look has answered for. */
  private changeGen = 0;
  private answeredGen = 0;
  /** While the daemon's call is stuck: the last answer a child's look gave, and when, if no later look failed to answer and
   *  the watch has covered the folder since. */
  private seen: HostHold | null | undefined = undefined;
  private seenAt = 0;
  /** The latest change that answer covers: a change reported after it, with no look yet, means it no longer stands. */
  private seenGen = 0;
  private watcher: Watcher | null = null;
  /** Watchers stopped (the daemon's call settled, or the daemon stopping) whose process hasn't exited yet: each still counts
   *  against one at a time, until its exit. */
  private stopping: Watcher[] = [];
  private readonly clearListeners: Array<() => void> = [];
  private nextWatchAt = 0;
  private watchDelay: number;
  constructor(readonly path: string | null, private readonly now: () => number = () => Date.now(),
    private readonly readEveryMs = READ_EVERY_MS, private readonly readTimeoutMs = READ_TIMEOUT_MS,
    private readonly readFile: (path: string) => Promise<HostHold | null> = readHold,
    private readonly probe: HoldProbe = childProbe, private readonly watch: HoldWatch | null = childWatch) {
    this.probeDelay = readEveryMs;
    this.watchDelay = readEveryMs;
  }

  /** Keeps the answer fresh in the background: a read every interval, on a timer that never keeps the process alive, so
   *  `current()` is at most one interval old. The daemon starts it after its first read. */
  start(): void {
    if (!this.path || this.timer) return;
    this.timer = setInterval(() => { void this.read(); }, this.readEveryMs);
    this.timer.unref?.();
    this.arm();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.retire();
  }

  /** Stops the watcher and keeps it counted until its process exits. */
  private retire(): void {
    if (this.watcher) { this.watcher.stop(); this.stopping.push(this.watcher); }
    this.watcher = null;
  }

  /** Whether any watcher's process is still alive: the current one, or one stopped that hasn't exited. */
  private watcherAlive(): boolean {
    this.stopping = this.stopping.filter((w) => w.alive());
    return !!this.watcher?.alive() || this.stopping.length > 0;
  }

  /** The watcher, started once the timer runs and again after it exits: one at a time (a watcher that doesn't set its watch
   *  within the read bound is killed, and counts until it exits), with restarts spaced out, doubling from the read interval to
   *  MAX_PROBE_DELAY_MS, until one sets its watch. */
  private arm(): void {
    if (!this.path || !this.watch || !this.timer || !this.stalled || this.watcherAlive() || this.now() < this.nextWatchAt) return;
    this.seen = undefined;   // a gap in the watch: what was seen before it needs a fresh look (the new watch's start is a change)
    this.nextWatchAt = this.now() + this.watchDelay;
    this.watchDelay = Math.min(this.watchDelay * 2, MAX_PROBE_DELAY_MS);
    const onChange = () => { this.changeGen++; this.watchDelay = this.readEveryMs; };
    try { this.watcher = this.watch(this.path, onChange, this.readTimeoutMs); } catch { this.watcher = null; }
  }

  /** The daemon's stuck call settled: reads are made in the daemon again, and the watcher (only needed meanwhile) ends. */
  private settled(): void {
    this.stalled = false; this.probeDelay = this.readEveryMs; this.nextProbeAt = 0;
    this.retire(); this.watchDelay = this.readEveryMs; this.nextWatchAt = 0; this.seen = undefined;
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
      .then((hold) => {
        const was = this.cached?.hold ?? null;
        this.cached = { at: this.now(), hold };
        if (was !== null && hold === null) {
          for (const listener of this.clearListeners) { try { listener(); } catch { /* one listener never stops another */ } }
        }
        return hold;
      })
      .finally(() => { this.pending = null; });
    return this.pending;
  }

  /** One read, answered within readTimeoutMs: "can't tell (timeout)" when it doesn't answer in time. In the daemon while
   *  none of its own calls is stuck; otherwise by a child process (probe), spaced out while those keep failing. A late
   *  answer never reaches the cache. Never rejects. */
  private async boundedRead(path: string): Promise<HostHold | null> {
    this.arm();
    // A standing answer lasts at most MAX_PROBE_DELAY_MS: then it's can't tell, and its age counts as a change, so a fresh look
    // is tried in this same pass.
    if (this.stalled && this.seen !== undefined && this.now() - this.seenAt >= MAX_PROBE_DELAY_MS) { this.seen = undefined; this.changeGen++; }
    // A reported change no look has answered for yet: a look for the LATEST change, whatever the timed children are doing. A
    // look still out for an earlier change doesn't block it (it looks at what was there before), only one for this same
    // change does, or MAX_CHANGE_LOOKS of them alive at once. Unanswered, it's tried again on the next pass. An answer is
    // published only when it covers the latest change reported: one that lands after a newer change was reported gets that
    // change its own look, once in this pass (then it's owed to the next).
    for (let tries = 0; this.stalled && this.changeGen > this.answeredGen && tries < 2; tries++) {
      const gen = this.changeGen;
      const r = await this.probe(path, this.readTimeoutMs, `change:${gen}`)
        .catch(() => ({ hold: cannotTell(path, "unknown"), timedOut: false, refused: false }));
      if (r.timedOut && !r.refused) this.seen = undefined;   // a look made after the last answer didn't answer: can't tell
      if (r.refused || r.timedOut) break;
      this.answeredGen = Math.max(this.answeredGen, gen);
      this.probeDelay = this.readEveryMs; this.nextProbeAt = 0; this.seen = r.hold; this.seenAt = this.now(); this.seenGen = gen;
      if (gen >= this.changeGen) return r.hold;
    }
    if (this.stalled) {
      // A pass that makes no look (spaced out, or the timer's children all still alive) changes nothing: the last look's answer
      // stands while the watcher is there to report a change; otherwise, or with no answered look yet, can't tell.
      // A change reported after that answer, with no look for it yet, means it no longer stands.
      const standing = () => (this.seen !== undefined && this.seenGen >= this.changeGen && this.watcher?.watching() ? this.seen : cannotTell(path, "timeout"));
      if (this.now() < this.nextProbeAt) return standing();
      const before = this.changeGen;   // the timed look covers the changes reported before it starts, not those during it
      const r = await this.probe(path, this.readTimeoutMs, "timer")
        .catch(() => ({ hold: cannotTell(path, "unknown"), timedOut: false, refused: false }));
      this.probeDelay = r.timedOut ? Math.min(this.probeDelay * 2, MAX_PROBE_DELAY_MS) : this.readEveryMs;
      this.nextProbeAt = r.timedOut ? this.now() + this.probeDelay : 0;
      if (r.refused) return standing();
      this.seen = r.timedOut ? undefined : r.hold; this.seenAt = this.now(); this.seenGen = before;
      // A change reported while this look was out: its answer doesn't cover it, so can't tell until that change is looked at.
      return before >= this.changeGen ? r.hold : cannotTell(path, "timeout");
    }
    this.answeredGen = this.changeGen; this.seen = undefined;   // a read in the daemon is fresh anyway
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
    void io.finally(() => this.settled());
    this.arm();
    return cannotTell(path, "timeout");
  }

  /** Whether automatic delivery to this session waits. The kernel's seats, and addresses that aren't a rig's seat
   *  (people), are never held. `rigOf` names the session's rig: the daemon passes its own resolver, so a current local
   *  seat under a legacy or adopted name is found too; without one, only a member@rig name is. */
  holdsSession(session: string, rigOf: (session: string) => string | null | undefined = sessionRigOf): boolean {
    if (isHumanSeatSessionRef(session)) return false;
    const rig = rigOf(session);
    return !!rig && rig !== "kernel" && this.current() !== null;
  }

  /** Runs `listener` each time the hold lifts (a held answer, "can't tell" included, followed by none), so work that
   *  waited is offered again then, not at some later pass. */
  onClear(listener: () => void): void {
    this.clearListeners.push(listener);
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

/** Looks at the file from a child process, killed (SIGKILL) if it hasn't answered within timeoutMs. A child counts against
 *  its slot until it exits; none is started while its slot is full (MAX_LIVE_PROBES for the timer; one per change, and
 *  MAX_CHANGE_LOOKS across changes): "can't tell (timeout)", refused, then. `command` and `killSignal` are for tests. */
export function childProbe(path: string, timeoutMs: number, slot: ProbeSlot = "timer",
  command: string[] = [process.execPath, "-e", PROBE_SCRIPT, "--", path],
  killSignal: NodeJS.Signals = "SIGKILL"): Promise<{ hold: HostHold | null; timedOut: boolean; refused?: boolean }> {
  const full = slot === "timer" ? liveProbeCount("timer") >= MAX_LIVE_PROBES : liveProbeCount(slot) >= 1 || liveProbeCount("change") >= MAX_CHANGE_LOOKS;
  if (full) return Promise.resolve({ hold: cannotTell(path, "timeout"), timedOut: true, refused: true });
  return new Promise((resolve) => {
    let done = false, out = "";
    const finish = (r: { hold: HostHold | null; timedOut: boolean }) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command[0]!, command.slice(1), { stdio: ["ignore", "pipe", "ignore"], env: {} });
    } catch {
      return resolve({ hold: cannotTell(path, "unknown"), timedOut: false });
    }
    // Counted from spawn to exit. A child that never started (no pid: the spawn failed) is never counted.
    const pid = child.pid;
    if (pid !== undefined) liveProbes.set(pid, slot);
    const gone = () => { if (pid !== undefined) liveProbes.delete(pid); };
    child.on("exit", gone);
    const timer = setTimeout(() => { child.kill(killSignal); finish({ hold: cannotTell(path, "timeout"), timedOut: true }); }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => { if (out.length < 64 * 1024) out += chunk.toString("utf8"); });
    // An error with a pid (a failed kill, say) leaves the child alive: it stays counted until its exit.
    child.on("error", () => { if (pid === undefined) gone(); finish({ hold: cannotTell(path, "unknown"), timedOut: false }); });
    child.on("close", () => {
      let facts: HoldFacts | null = null;
      try { facts = JSON.parse(out) as HoldFacts; } catch { facts = null; }
      finish({ hold: facts && typeof facts === "object" ? holdOf(path, facts) : cannotTell(path, "unknown"), timedOut: false });
    });
  });
}

const WATCH_SCRIPT = `(() => {
  const fs = require("fs"), path = require("path"), p = process.argv[process.argv.length - 1], base = path.basename(p);
  const w = fs.watch(path.dirname(p), { persistent: true }, (_event, name) => { if (!name || String(name) === base) process.stdout.write("change\\n"); });
  w.on("error", () => process.exit(1));
  w.on("close", () => process.exit(1));
  process.stdout.write("ready\\n");
  process.stdin.resume();
  process.stdin.on("end", () => process.exit(0));   // the daemon went: so does its watcher
})();`;

/** Watches the hold file's folder from a long-lived child (fs.watch there), so a watch set on a stalled folder never holds
 *  the daemon's event loop: onChange once the watch is set (the folder answered) and on each change naming the file (or
 *  naming none). watching() is true only once the child says its watch is set; a child that hasn't within readyWithinMs is
 *  killed (it stays alive() until it exits). The child never keeps the daemon running and ends with it. `command` is for
 *  tests. */
export function childWatch(path: string, onChange: () => void, readyWithinMs: number,
  command: string[] = [process.execPath, "-e", WATCH_SCRIPT, "--", path]): Watcher {
  let alive = true, watching = false, buf = "";
  const child = spawn(command[0]!, command.slice(1), { stdio: ["pipe", "pipe", "ignore"], env: {} });
  const unready = setTimeout(() => { if (!watching) { try { child.kill("SIGKILL"); } catch { /* gone */ } } }, readyWithinMs);
  unready.unref?.();
  child.on("exit", () => { alive = false; watching = false; clearTimeout(unready); });
  child.on("error", () => { if (child.pid === undefined) { alive = false; watching = false; } });
  child.stdout?.on("data", (chunk: Buffer) => {
    buf = (buf + chunk.toString("utf8")).slice(-4096);
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (line === "ready") { watching = true; clearTimeout(unready); onChange(); } else if (line === "change" && watching) onChange();
    }
  });
  child.unref();
  (child.stdout as unknown as { unref?: () => void } | null)?.unref?.();
  (child.stdin as unknown as { unref?: () => void } | null)?.unref?.();
  return { alive: () => alive, watching: () => watching && alive,
    stop: () => { watching = false; try { child.stdin?.end(); child.kill("SIGKILL"); } catch { /* gone */ } } };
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
