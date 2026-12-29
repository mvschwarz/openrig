import os from "node:os";
import nodePath from "node:path";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { runAsyncSite } from "./sync-site-wrap.js";
import { readWindowsProcessFacts } from "./windows-process-facts.js";

const execFileAsync = promisify(execFile);

export type CodexCaptureDiagnostic = {
  reason: "no_log_row" | "no_cli_thread" | "ambiguous_threads" | "sqlite_unreadable";
  count?: number;
};
export type CodexCaptureReporter = (diagnostic: CodexCaptureDiagnostic) => void;

/** A read's thread with whether it met no detected incompleteness: every versioned database found (discovery), and every
 *  one opened and queried. `incomplete` names which part fell short. Not an atomic snapshot: databases can change during
 *  the read, and rows inside the process's start second stay excluded by the reuse gate. */
export interface CodexThreadEvidence {
  thread?: string;
  reason?: CodexCaptureDiagnostic["reason"];
  fullyReadable: boolean;
  incomplete?: "unreadable" | "discovery";
}

/** F1 (B12's completion): may return a plain value (test stubs stay sync) or a Promise — every
 *  caller awaits it, and the DEFAULT is async so the per-PID `ps eww` spawn no longer blocks the
 *  event loop (measured live: 28.9s/15min of burst blocking inside the 8-attempt capture loops). */
export type ResolveHomeDirByPid = (pid: number) => Promise<string | undefined> | string | undefined;

export async function defaultResolveHomeDirByPid(pid: number): Promise<string | undefined> {
  try {
    if (process.platform === "win32") {
      const facts = await readWindowsProcessFacts(pid);
      return facts?.env.HOME || facts?.env.USERPROFILE || undefined;
    }
    // BSD/macOS `ps` supports `eww` to expose the full process environment.
    // If OpenRig grows a Linux daemon target, this likely needs a /proc-based path.
    const output = (await runAsyncSite("codex_thread_id.resolve_home", async () => {
      const { stdout } = await execFileAsync("ps", ["eww", "-p", String(pid), "-o", "command="], { encoding: "utf-8" });
      return stdout;
    })).trim();
    if (!output) return undefined;
    // ps prints unquoted environment values; whitespace can belong to HOME.
    // Stop at the next environment assignment rather than the first space.
    const match = output.match(/(?:^|\s)HOME=(.*?)(?=\s[A-Za-z_][A-Za-z0-9_]*=|$)/);
    return match?.[1] || undefined;
  } catch {
    return undefined;
  }
}

const CODEX_DATABASE = /\/(?:logs|state)_\d+\.sqlite$/;

/** How the Linux reader lists a process's fd links; tests inject one. */
export interface ProcFdReader {
  readdir(dir: string): Promise<string[]>;
  readlink(link: string): Promise<string>;
}
const procFds: ProcFdReader = { readdir: dir => fs.promises.readdir(dir), readlink: link => fs.promises.readlink(link) };

/** The one directory whose Codex logs or state databases `pid` holds open: Linux's /proc fd links, else lsof. Codex 0.162.1
 *  opens both in its sqlite_home. Undefined when there's none or several; throws when the OS can't say. */
export async function defaultOpenCodexDatabaseHomeByPid(pid: number,
  fds: ProcFdReader | undefined = process.platform === "linux" ? procFds : undefined): Promise<string | undefined> {
  let files: string[];
  if (fds) {
    const fdDir = `/proc/${pid}/fd`;
    files = [];
    for (const fd of await fds.readdir(fdDir)) {
      // An fd closed since the listing reads ENOENT. Any other failure leaves the list incomplete, so it isn't one home.
      try { files.push(await fds.readlink(nodePath.join(fdDir, fd))); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
  } else {
    const { stdout } = await execFileAsync("lsof", ["-a", "-p", String(pid), "-Fn"], { timeout: 1000, maxBuffer: 1024 * 1024 });
    files = stdout.split("\n").filter(line => line.startsWith("n")).map(line => line.slice(1));
  }
  const homes = new Set(files.filter(file => CODEX_DATABASE.test(file)).map(file => nodePath.dirname(file)));
  return homes.size === 1 ? [...homes][0] : undefined;
}

/** {@link CodexThreadIdResolver.openDatabaseHome}'s answers, module-wide because the generation-record read builds a
 *  resolver per call and is polled: without it every poll runs lsof again (macOS). Keyed by pid and start time, so a
 *  reused pid misses. One home is kept; no answer (none, several, failed, timed out), or one read inside the start
 *  second, only until the retry delay passes. */
const openHomes = new Map<string, { home: Promise<string | undefined>; until: number }>();
const MAX_OPEN_HOMES = 256;
const OPEN_HOME_RETRY_MS = 30_000;

function sameDirectory(a: string, b: string): boolean {
  try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return nodePath.resolve(a) === nodePath.resolve(b); }
}

export function readCodexThreadIdFromCandidateHomes(
  pid: number,
  candidateHomes: Array<string | undefined>,
  exists?: (path: string) => boolean,
  codexHome?: string,
): string | undefined {
  if (codexHome) return readCodexThreadIdFromLogs(pid, "", exists, undefined, codexHome);
  for (const homeDir of uniqueHomes(candidateHomes)) {
    const threadId = readCodexThreadIdFromLogs(pid, homeDir, exists);
    if (threadId) return threadId;
  }
  return undefined;
}

/**
 * OPR.0.5.3.10 (addendum) — thread-id resolution WITHOUT the per-call PID-home
 * subprocess. The measured amplifier: 298 `codex_thread_id.resolve_home` spans
 * in the last 500 slow spans (mean 8.24s, max 36.72s) — a `ps eww` per pid,
 * per attempt, per tick, when nearly every codex seat's logs live under the
 * DEFAULT home.
 *
 * Order of costs:
 *   1. DEFAULT home first — a pure file/sqlite read, ZERO subprocess. Hit = done.
 *   2. Bounded PID-keyed cache of previously RESOLVED non-default homes — a
 *      pid's HOME does not change for the life of the process. Hit = file read.
 *   3. Only then the subprocess resolver — and its SUCCESS is cached (bounded,
 *      FIFO eviction). A FAILED resolution is never cached: the next call may
 *      retry (a dying `ps` under load must not poison the pid).
 */
export class CodexThreadIdResolver {
  /** Bounded (pid,identity)→home cache of SUCCESSFUL resolutions — INCLUDING
   *  the default home (a stable default-home pid with no thread log must not
   *  re-run `ps eww` every poll). KEYED BY IDENTITY (r2 round-3): a reused
   *  pid carries a different startedAt, so it structurally MISSES the retired
   *  occupant's entry — no read-time mismatch check to get wrong, and a late
   *  stale-probe completion writes only its own key, never clobbering the
   *  newer occupant's.
   *
   *  SETTLED entries never time-expire (e91d7a94 — the expiry-herd fix): a
   *  probe that STARTED strictly after the identity's lstart second closed
   *  observed the FINAL occupant of this (pid, lstart) key — same-pid
   *  same-second reuse is impossible once the second passes, and a live
   *  process's HOME cannot change — so the answer is valid for the key's
   *  lifetime and is removed only by identity mismatch (a new key) or FIFO
   *  size eviction. Probe START time is the predicate, NOT completion time
   *  (orch-lead 22:39Z): a probe started inside the second can observe the
   *  retired occupant and complete after it. UNSETTLED entries — probe
   *  started inside the ambiguous second, unparseable identity, or
   *  identity-less callers — expire after homeTtlMs (r2-B1/W-5.3-1): the
   *  TTL is their staleness bound and the finite recovery path for the
   *  same-second collision. */
  private readonly homeByKey = new Map<string, { home: string; at: number; settled: boolean }>();
  /** In-flight home resolution, keyed by pid+IDENTITY (r2 round-3): a known
   *  identity must never join a probe belonging to a different or
   *  identity-less occupant — under the measured 8-36s probes a pid can be
   *  reused MID-PROBE, and pid-only coalescing handed the new occupant the
   *  retired occupant's answer before the completed-cache check could run.
   *  Same (pid, identity) still coalesces onto ONE subprocess; a failure
   *  rejects all waiters of that key and caches nothing. */
  private readonly inFlightByKey = new Map<string, Promise<string | undefined>>();

  constructor(
    private readonly opts: {
      defaultHome?: string;
      /** Explicit provider root; never search another home's logs on a miss. */
      codexHome?: string;
      resolveHomeDirByPid?: ResolveHomeDirByPid;
      /** The directory of the Codex databases a process holds open (tests); default: the OS's open-file list. */
      openDatabaseHomeByPid?: (pid: number) => Promise<string | undefined> | string | undefined;
      readFromLogs?: (pid: number, homeDir: string, report?: CodexCaptureReporter, startSecond?: StartSecondRows) => string | undefined;
      /** Bounded cache size; oldest-inserted evicts first. Default 256. */
      maxCachedPids?: number;
      /** Freshness bound for UNSETTLED cache entries — identity-less
       *  callers, unparseable identities, and probes that started inside
       *  the identity's ambiguous lstart second. Past it the pid re-probes;
       *  this is the finite recovery path for the same-second collision
       *  (W-5.3-1). Settled entries never consult it. Default 60s.
       *  (The former identityHomeTtlMs tier is gone — e91d7a94: ANY
       *  periodic expiry of settled entries synchronizes an unnecessary
       *  probe herd, measured live as resolve_home +20 in 1.5s.) */
      homeTtlMs?: number;
      /** Injectable clock (tests). */
      now?: () => number;
    } = {},
  ) {}

  /** The home of the positive PID/start-time log read, carried with its thread. With `followOpenDatabases` (a verified
   *  native process), once the explicit home is shown to hold none of this process's rows, it reads the one home whose
   *  Codex databases this process holds open, as the OS reports it, with the same gate: a process relaunched under another
   *  CODEX_HOME, or with its own sqlite_home, logs there; that read too must find and read every logs and state database.
   *  Ambiguous, unjoined or unreadable proof, an incomplete discovery, or no explicit home (whose search doesn't record
   *  discovery) stays unknown. Never a search of other homes. */
  async resolveWithHome(pid: number, identity: string, followOpenDatabases = false): Promise<{ thread?: string; codexHome?: string }> {
    let codexHome: string | undefined;
    const misses: CodexCaptureDiagnostic[] = [];
    const thread = await this.resolveWithDiagnostics(pid, identity, miss => misses.push(miss), "exclude", home => { codexHome = home; });
    if (thread) return { thread, codexHome };
    if (!followOpenDatabases || !this.opts.codexHome || misses[0]?.reason !== "no_log_row") return {};
    // Absence is established by the same home read again with discovery and readability recorded (the first may be incremental).
    const declared = await this.resolveWithReadability(pid, identity);
    if (declared.thread || declared.reason !== "no_log_row" || !declared.fullyReadable) return {};
    const open = await this.openDatabaseHome(pid, identity);
    if (!open || sameDirectory(open, this.opts.codexHome)) return {};
    // A lone joined conversation isn't the one when a database there went unread or unfound: it could hold another.
    const readability: Readability = { complete: true, unreadable: false };
    const opened = readCodexThreadIdFromLogs(pid, "", undefined, lstartToMinTs(identity), open, undefined, "exclude", readability);
    return opened && readability.complete ? { thread: opened, codexHome: open } : {};
  }

  /** The one directory whose Codex logs or state databases `pid` holds open, or undefined when there's none, several,
   *  or the OS can't say. With the process's `identity`, the OS's answer is cached ({@link openHomes}); an injected
   *  reader is asked every time. */
  async openDatabaseHome(pid: number, identity?: string): Promise<string | undefined> {
    const read = async () => {
      try { return await (this.opts.openDatabaseHomeByPid ?? defaultOpenCodexDatabaseHomeByPid)(pid); } catch { return undefined; }
    };
    if (!identity || this.opts.openDatabaseHomeByPid) return read();
    const now = this.opts.now ?? Date.now;
    const key = `${pid}|${identity}`;
    const cached = openHomes.get(key);
    if (cached && now() < cached.until) return cached.home;
    const minTs = lstartToMinTs(identity);
    const settled = minTs !== undefined && now() >= (minTs + 1) * 1000;
    // Stored before it answers, so reads made meanwhile share the one scan.
    const entry = { home: read(), until: Infinity };
    openHomes.delete(key);
    if (openHomes.size >= MAX_OPEN_HOMES) openHomes.delete(openHomes.keys().next().value!);
    openHomes.set(key, entry);
    const home = await entry.home;
    if (!home || !settled) entry.until = now() + OPEN_HOME_RETRY_MS;
    return home;
  }

  /**
   * Resolve a codex thread id for `pid`. IDENTITY IS REQUIRED (S10 follow-on, r1 owed item 3): the
   * identity's start time gates every log read, so a retired occupant's rows never resolve for a
   * reused pid. The ungated read — the pre-round-4 class S10 eliminated, safe today only by
   * call-graph discipline — is reachable ONLY via resolveUngatedLegacy, so a NEW identity-less
   * call site is a COMPILE error (the review-visible pin; see the codex-thread-id test).
   */
  async resolve(pid: number, identity: string, report?: CodexCaptureReporter): Promise<string | undefined> {
    return this.resolveWithDiagnostics(pid, identity, report);
  }

  /** {@link resolve} for a just-launched fork child: rows inside its start second count when they come from the one
   *  process instance that logged nothing earlier ({@link StartSecondRows} "by-process"). Every other caller keeps
   *  the strict gate. */
  async resolveForkChild(pid: number, identity: string, report?: CodexCaptureReporter): Promise<string | undefined> {
    return this.resolveWithDiagnostics(pid, identity, report, "by-process");
  }

  /**
   * EXPLICIT ungated escape hatch — reads WITHOUT the identity start-time gate (a reused pid can
   * match a retired occupant's rows). Use ONLY for genuinely identity-less callers (tests, adoption
   * paths that carry no census identity). Every new identity-less read must NAME this method; do
   * not re-open resolve() to an optional identity. By construction its cache entries can never be
   * SETTLED: it delegates with identity=undefined, so minTs is undefined, the settled predicate is
   * false, and every entry it writes stays bounded by homeTtlMs (60s) — see the settled-permanence
   * rule (e91d7a94) on the cache above.
   */
  async resolveUngatedLegacy(pid: number, report?: CodexCaptureReporter): Promise<string | undefined> {
    return this.resolveWithDiagnostics(pid, undefined, report);
  }

  /**
   * {@link resolve} for the explicit `codexHome` read, with whether that read met no detected incompleteness. The thread
   * and diagnostic are what `resolve` gives for the same home; only the readability is new. For a caller that must tell
   * a complete read from a partial one (the in-place restart), never a cache or another home.
   */
  async resolveWithReadability(pid: number, identity: string): Promise<CodexThreadEvidence> {
    const diagnostics: CodexCaptureDiagnostic[] = [];
    const readability: Readability = { complete: true, unreadable: false };
    const thread = this.opts.codexHome
      ? readCodexThreadIdFromLogs(pid, "", undefined, lstartToMinTs(identity), this.opts.codexHome,
        (diagnostic) => diagnostics.push(diagnostic), "exclude", readability)
      : undefined;
    if (!this.opts.codexHome) return { reason: "no_log_row", fullyReadable: false, incomplete: "discovery" };
    const fullyReadable = readability.complete;
    const incomplete = fullyReadable ? undefined : readability.unreadable ? "unreadable" as const : "discovery" as const;
    return { ...(thread ? { thread } : { reason: diagnostics[0]?.reason ?? "no_log_row" }), fullyReadable, ...(incomplete ? { incomplete } : {}) };
  }

  private async resolveWithDiagnostics(pid: number, identity: string | undefined, report?: CodexCaptureReporter,
    startSecond: StartSecondRows = "exclude", resolvedHome?: (codexHome: string) => void): Promise<string | undefined> {
    const diagnostics: CodexCaptureDiagnostic[] = [];
    const token = await this.resolveInternal(pid, identity, diagnostic => diagnostics.push(diagnostic), startSecond, resolvedHome);
    if (!token) {
      // A default-home miss followed by a successful alternate-home read is not a failure.
      const priority = { no_log_row: 0, no_cli_thread: 1, ambiguous_threads: 2, sqlite_unreadable: 3 };
      const diagnostic = diagnostics.sort((a, b) => priority[b.reason] - priority[a.reason])[0];
      report?.(diagnostic ?? { reason: "no_log_row" });
    }
    return token;
  }

  private async resolveInternal(pid: number, identity: string | undefined, report: CodexCaptureReporter,
    startSecond: StartSecondRows, resolvedHome?: (codexHome: string) => void): Promise<string | undefined> {
    // r2 round-4: the identity's start time gates EVERY log read — a retired
    // occupant's rows predate the current occupant's start and never match.
    const minTs = lstartToMinTs(identity);
    if (this.opts.codexHome) {
      const thread = readCodexThreadIdFromLogs(pid, "", undefined, minTs, this.opts.codexHome, report, startSecond);
      if (thread) resolvedHome?.(this.opts.codexHome);
      return thread;
    }
    const injected = this.opts.readFromLogs;
    const readFromLogs = injected
      ? (p: number, home: string, report?: CodexCaptureReporter) => injected(p, home, report, startSecond)
      : (p: number, home: string, report?: CodexCaptureReporter) => readCodexThreadIdFromLogs(p, home, undefined, minTs, undefined, report, startSecond);
    const defaultHome = this.opts.defaultHome ?? os.homedir();
    const now = this.opts.now ?? Date.now;
    const ttl = this.opts.homeTtlMs ?? 60_000;

    const readAtHome = (home: string) => {
      const thread = readFromLogs(pid, home, report);
      if (thread) resolvedHome?.(nodePath.join(home, ".codex"));
      return thread;
    };
    // 1. Default home: no subprocess.
    const fromDefault = readAtHome(defaultHome);
    if (fromDefault) return fromDefault;

    // 2. FRESH cached home for this (pid, identity): no subprocess. A reused
    //    pid carries a new identity and structurally MISSES here (r1's
    //    remedy); identity-less callers get their own TTL-bounded slot. A
    //    cached DEFAULT means the subprocess already answered "default" once
    //    — step 1 covered it.
    const key = `${pid}|${identity ?? ""}`;
    const cached = this.homeByKey.get(key);
    if (cached) {
      if (cached.settled || now() - cached.at <= ttl) {
        return cached.home === defaultHome ? undefined : readAtHome(cached.home);
      }
      this.homeByKey.delete(key);
    }

    // 3. Subprocess resolution, coalesced by the SAME (pid, identity) key:
    //    only callers holding the same identity share a probe (r2 round-3 —
    //    under the measured 8-36s probes a pid can be reused MID-PROBE, and
    //    pid-only coalescing handed the new occupant the retired occupant's
    //    answer). A completion writes only its own key, so a late stale
    //    probe never clobbers the newer occupant's entry.
    const inFlight = this.inFlightByKey.get(key);
    const homePromise = inFlight ?? (() => {
      const resolver = this.opts.resolveHomeDirByPid ?? defaultResolveHomeDirByPid;
      // Settledness is decided by the probe's START time (orch-lead 22:39Z):
      // only a probe started strictly AFTER the identity's lstart second
      // closed is guaranteed to observe the final occupant of this key. A
      // deferred probe that started inside the second may describe the
      // retired occupant even if it completes later, so its entry keeps the
      // short TTL. Coalesced waiters inherit the ORIGINAL probe's verdict.
      const settled = minTs !== undefined && now() >= (minTs + 1) * 1000;
      const p = Promise.resolve(resolver(pid)).then(
        (home) => {
          this.inFlightByKey.delete(key);
          if (home) this.cacheHome(key, home, settled);
          return home;
        },
        (err) => {
          // Honest failure: nothing cached, next call retries.
          this.inFlightByKey.delete(key);
          throw err;
        },
      );
      this.inFlightByKey.set(key, p);
      return p;
    })();
    const home = await homePromise;
    if (!home || home === defaultHome) return undefined;
    return readAtHome(home);
  }

  private cacheHome(key: string, home: string, settled: boolean): void {
    const max = this.opts.maxCachedPids ?? 256;
    if (!this.homeByKey.has(key) && this.homeByKey.size >= max) {
      const oldest = this.homeByKey.keys().next().value;
      if (oldest !== undefined) this.homeByKey.delete(oldest);
    }
    this.homeByKey.set(key, { home, at: (this.opts.now ?? Date.now)(), settled });
  }
}

// S10 follow-on item 3 — the REVIEW-VISIBLE pin, placed in src/ so the daemon typecheck gate
// (packages/daemon/tsconfig.json excludes "test") ACTUALLY evaluates it. r1 finding 2026-08-23: the
// earlier @ts-expect-error lived in an untypechecked test file and never fired. resolve()'s identity
// must stay REQUIRED: if anyone re-opens it to an optional identity — reintroducing the pre-round-4
// ungated class — its Parameters gain an optional slot, `ResolveRequiresIdentity` resolves to `never`,
// `true` is no longer assignable, and `tsc --noEmit` on packages/daemon FAILS. resolveUngatedLegacy is
// the ONLY identity-less read path. Acceptance (r1): re-open resolve() to optional identity -> tsc fails.
type ResolveRequiresIdentity =
  Parameters<CodexThreadIdResolver["resolve"]> extends [pid: number, identity: string, report?: CodexCaptureReporter] ? true : never;
const _resolveRequiresIdentityPin: ResolveRequiresIdentity = true;
void _resolveRequiresIdentityPin;

function uniqueHomes(candidateHomes: Array<string | undefined>): string[] {
  const homes = candidateHomes.filter((home): home is string => Boolean(home));
  // os.homedir() honors the platform home selector (HOME on POSIX, USERPROFILE on Windows).
  // The passwd home must not bypass an explicit provider/test home.
  homes.push(os.homedir());
  return [...new Set(homes)];
}

/** How a gated read treats rows logged inside the identity's own start second (see {@link lstartToMinTs}). */
export type StartSecondRows =
  /** Exclude them: the default, for every caller that can wait for a later row. */
  | "exclude"
  /** Attribute them by process instance: rows whose `process_uuid` logged nothing before the start second, when exactly
   *  one such instance exists. A retired occupant that logged before the second, the reuse the gate exists for, stays
   *  excluded, and two candidates stay ambiguous. For a just-launched fork child, whose only row can fall in its start
   *  second and which writes nothing more until it has work. */
  | "by-process";

/** Whether a read met no detected incompleteness: every database it opened was read, and both discoveries were complete. */
interface Readability { complete: boolean; unreadable: boolean }

/** The thread ids a process logged after its start second: Codex's `logs` table has no index this can use, so it reads
 *  every row that names a thread, in every process. */
const FULL_LOGGED_THREADS = "SELECT DISTINCT thread_id FROM logs WHERE process_uuid LIKE ? AND thread_id IS NOT NULL AND ts > ?";

/** The logs migrations whose writers were read before trusting an incremental read. Codex 0.153.4 and 0.162.1 both ship
 *  logs migrations 1 and 2, and outside tests their only writes to `logs` are inserts (AUTOINCREMENT ids, so a new row
 *  always has a higher id) and deletes (10-day retention, per-thread and per-process size limits, a deleted thread).
 *  No supported writer changes an existing row's thread_id, ts or process_uuid. A database with any other migration
 *  set, or none, reads in full. */
const INCREMENTAL_LOGS_MIGRATIONS = "1,2";
const MAX_INCREMENTAL_READS = 512;
/** Codex bounds rows per thread, not threads per process, so an entry keeps at most this many; past it the read's own
 *  answer is returned and nothing is remembered. */
const MAX_REMEMBERED_THREADS = 64;

/** A file's identity as stat reports it, or null when it can't be read. */
function fileIdentity(file: string): string | null {
  try { const st = fs.statSync(file); return [st.dev, st.ino, st.birthtimeMs].join(":"); } catch { return null; }
}

/** One database's earlier read for one process: the highest id it covered, that row's content (rows don't change in
 *  place, so a different row there means a different database), and the threads it found. */
type IncrementalRead = { highWater: number; highWaterRow: string; threads: Set<string> };
const incrementalReads = new Map<string, IncrementalRead>();

/** How often the default read was answered cold, warm or in full. For tests and measurement. */
export const incrementalLogReadCounts = { cold: 0, warm: 0, full: 0 };
/** Forget every earlier read, so the next read of each database is cold. */
export function clearIncrementalLogReads(): void { incrementalReads.clear(); }

/**
 * {@link FULL_LOGGED_THREADS} for one database, answered from the rows added since this process's last read there.
 * Each read runs in one read transaction: it takes the current highest id, keeps each earlier thread only while a
 * qualifying row still names it (Codex deletes rows), and adds the threads in rows past the earlier high-water id. The
 * set is the full query's. A cold read (no earlier read, a replaced file, or a high-water row that changed or went) is
 * the full query itself. Returns null when this database isn't a verified schema, when the read throws, or when the
 * file's identity after the read isn't the one taken before the open (it was replaced meanwhile), so the caller runs
 * the full query on the same handle and reports what it reports today. Such a read is never remembered, nor is one that
 * found more than {@link MAX_REMEMBERED_THREADS} threads, whose answer is still returned whole.
 */
function readLoggedThreadsIncrementally(db: Database.Database, dbPath: string, opened: string, pid: number, minTs: number | undefined): string[] | null {
  let applied: string | null | undefined;
  try {
    applied = (db.prepare("SELECT group_concat(version) AS applied FROM (SELECT version FROM _sqlx_migrations WHERE success = 1 ORDER BY version)")
      .get() as { applied: string | null } | undefined)?.applied;
  } catch { applied = null; }
  if (applied !== INCREMENTAL_LOGS_MIGRATIONS) { incrementalLogReadCounts.full++; return null; }
  const pattern = `pid:${pid}:%`, since = minTs ?? 0;
  let key: string, read: { warm: boolean; entry: IncrementalRead };
  try {
    key = [dbPath, opened, pid, minTs ?? 0].join("|");
    const rowAt = db.prepare("SELECT ts, ts_nanos, process_uuid, thread_id FROM logs WHERE id = ?");
    const content = (id: number) => { const row = rowAt.get(id); return row ? JSON.stringify(row) : null; };
    read = db.transaction(() => {
      const highWater = (db.prepare("SELECT max(id) AS hi FROM logs").get() as { hi: number | null }).hi ?? 0;
      const earlier = incrementalReads.get(key);
      const warm = earlier !== undefined && highWater >= earlier.highWater
        && (earlier.highWater === 0 || content(earlier.highWater) === earlier.highWaterRow);
      const threads = new Set<string>();
      if (warm) {
        const stillLogged = db.prepare("SELECT 1 FROM logs WHERE thread_id = ? AND ts > ? AND process_uuid LIKE ? LIMIT 1");
        for (const thread of earlier.threads) if (stillLogged.get(thread, since, pattern)) threads.add(thread);
        const added = db.prepare("SELECT DISTINCT thread_id FROM logs WHERE id > ? AND id <= ? AND process_uuid LIKE ? AND thread_id IS NOT NULL AND ts > ?")
          .all(earlier.highWater, highWater, pattern, since) as Array<{ thread_id: string }>;
        for (const row of added) threads.add(row.thread_id);
      } else {
        for (const row of db.prepare(FULL_LOGGED_THREADS).all(pattern, since) as Array<{ thread_id: string }>) threads.add(row.thread_id);
      }
      return { warm, entry: { highWater, highWaterRow: highWater === 0 ? "" : content(highWater) ?? "", threads } };
    })();
  } catch { incrementalLogReadCounts.full++; return null; }
  if (fileIdentity(dbPath) !== opened) { incrementalReads.delete(key); incrementalLogReadCounts.full++; return null; }
  if (read.warm) incrementalLogReadCounts.warm++; else incrementalLogReadCounts.cold++;
  incrementalReads.delete(key);
  if (read.entry.threads.size > MAX_REMEMBERED_THREADS) return [...read.entry.threads];
  if (incrementalReads.size >= MAX_INCREMENTAL_READS) incrementalReads.delete(incrementalReads.keys().next().value!);
  incrementalReads.set(key, read.entry);
  return [...read.entry.threads];
}

function readCodexThreadIdFromLogs(
  pid: number,
  homeDir: string,
  exists?: (path: string) => boolean,
  minTs?: number,
  codexHome?: string,
  report?: CodexCaptureReporter,
  startSecond: StartSecondRows = "exclude",
  readability?: Readability,
): string | undefined {
  let unreadable = false;
  // Discovery completeness is tracked only when the caller asked for readability; every other caller is unchanged.
  const logsDiscovery = readability ? { complete: true } : undefined;
  const stateDiscovery = readability ? { complete: true } : undefined;
  const settle = () => {
    if (!readability) return;
    readability.unreadable = unreadable;
    readability.complete = !unreadable && logsDiscovery!.complete && stateDiscovery!.complete;
  };
  const loggedIds = new Set<string>();
  const sameSecond = new Map<string, Set<string>>(); // process_uuid -> thread ids logged in the start second
  const loggedBefore = new Set<string>(); // process_uuids with a row before the start second
  for (const dbPath of resolveCodexDbPaths(homeDir, "logs", exists, codexHome, logsDiscovery)) {
    try {
      // The default read can be incremental; a readability or by-process read always reads in full. The file's identity
      // is taken before the open, so the read it labels is the opened handle's.
      const opened = startSecond === "exclude" && !readability ? fileIdentity(dbPath) : null;
      const db = new Database(dbPath, { readonly: true });
      try {
        const incremental = opened ? readLoggedThreadsIncrementally(db, dbPath, opened, pid, minTs) : null;
        // Strict start-second gate preserves the existing PID reuse boundary.
        const rows = incremental ? [] : db.prepare(FULL_LOGGED_THREADS).all(`pid:${pid}:%`, minTs ?? 0) as Array<{ thread_id: string }>;
        for (const id of incremental ?? []) loggedIds.add(id);
        for (const row of rows) loggedIds.add(row.thread_id);
        if (startSecond === "by-process" && minTs !== undefined) {
          const inSecond = db.prepare(
            "SELECT DISTINCT process_uuid, thread_id FROM logs WHERE process_uuid LIKE ? AND thread_id IS NOT NULL AND ts = ?"
          ).all(`pid:${pid}:%`, minTs) as Array<{ process_uuid: string; thread_id: string }>;
          for (const row of inSecond) {
            const ids = sameSecond.get(row.process_uuid) ?? new Set<string>();
            ids.add(row.thread_id);
            sameSecond.set(row.process_uuid, ids);
          }
          const before = db.prepare(
            "SELECT DISTINCT process_uuid FROM logs WHERE process_uuid LIKE ? AND ts < ?"
          ).all(`pid:${pid}:%`, minTs) as Array<{ process_uuid: string }>;
          for (const row of before) loggedBefore.add(row.process_uuid);
        }
      } finally {
        db.close();
      }
    } catch { unreadable = true; }
  }
  // An unreadable log database could hold an earlier row for a candidate or a second candidate: stay unresolved.
  const startedInSecond = [...sameSecond.keys()].filter((uuid) => !loggedBefore.has(uuid));
  if (!unreadable && startedInSecond.length === 1) for (const id of sameSecond.get(startedInSecond[0]!)!) loggedIds.add(id);
  if (!loggedIds.size) {
    report?.({ reason: unreadable ? "sqlite_unreadable" : "no_log_row" });
    settle();
    return undefined;
  }
  // Native title generation logs another thread in the same process. Join only
  // PID-owned IDs to retained CLI conversations; recency cannot identify the TUI.
  const conversations = new Set<string>();
  for (const dbPath of resolveCodexDbPaths(homeDir, "state", exists, codexHome, stateDiscovery)) {
    try {
      const db = new Database(dbPath, { readonly: true });
      try {
        const select = db.prepare("SELECT id FROM threads WHERE id = ? AND source = 'cli' AND rollout_path IS NOT NULL AND rollout_path != ''");
        for (const id of loggedIds) if (select.get(id)) conversations.add(id);
      } finally {
        db.close();
      }
    } catch { unreadable = true; }
  }
  // Multiple retained conversations in one process need a stronger native signal.
  settle();
  if (conversations.size === 1) return [...conversations][0];
  report?.(unreadable ? { reason: "sqlite_unreadable" }
    : conversations.size > 1 ? { reason: "ambiguous_threads", count: conversations.size }
    : { reason: "no_cli_thread" });
  return undefined;
}

/** Parse native Windows ISO creation time or `ps lstart` ("Sun Aug 23 19:30:00 2026", local time) to epoch
 *  SECONDS. The reader gates STRICTLY (`ts > startTs`, r2 round-6): lstart
 *  carries no subsecond component, so ownership of a row INSIDE the start
 *  second is undecidable — retired A can log at ts == B.startTs in the same
 *  second B reuses the pid. The ambiguous second fails CLOSED (honest
 *  INDETERMINATE; a genuinely-current same-second row resolves one poll
 *  later), rows after it resolve. Unparseable → undefined (the caller falls
 *  back to the ungated read rather than inventing a gate). */
export function lstartToMinTs(identity: string | undefined): number | undefined {
  if (!identity) return undefined;
  // CIM creation identity carries a timezone. Keep the same conservative
  // whole-second exclusion as lstart; never turn a Windows read into ungated PID reuse.
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(identity)) {
    const parsed = Date.parse(identity);
    return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : undefined;
  }
  const m = identity.match(/^\w{3}\s+(\w{3})\s+(\d+)\s+(\d{2}:\d{2}:\d{2})\s+(\d{4})$/);
  if (!m) return undefined;
  const parsed = Date.parse(`${m[1]} ${m[2]}, ${m[4]} ${m[3]}`);
  if (Number.isNaN(parsed)) return undefined;
  return Math.floor(parsed / 1000);
}

/**
 * The versioned Codex databases of `kind`, newest first. `discovery`, when passed, is set false when the search may have
 * missed one: the listing failed, or a listed database was dropped by (or threw in) the existence check. The returned
 * paths are the same whether or not it's passed, the historical fallback included.
 */
export function resolveCodexDbPaths(homeDir: string, kind: "logs" | "state", exists?: (path: string) => boolean, codexHome?: string,
  discovery?: { complete: boolean }): string[] {
  const codexDir = codexHome || nodePath.join(homeDir, ".codex");
  const discovered: Array<{ version: number; path: string }> = [];

  try {
    for (const entry of fs.readdirSync(codexDir)) {
      const match = entry.match(new RegExp(`^${kind}_(\\d+)\\.sqlite$`));
      if (!match) continue;
      discovered.push({
        version: Number(match[1]),
        path: nodePath.join(codexDir, entry),
      });
    }
  } catch {
    // Best effort only; fall back to the historical filename below.
    if (discovery) discovery.complete = false;
  }

  const listed = new Set(discovered.map((entry) => entry.path));
  if (discovered.length === 0) {
    discovered.push({ version: kind === "logs" ? 1 : 5, path: nodePath.join(codexDir, kind === "logs" ? "logs_1.sqlite" : "state_5.sqlite") });
  }

  return discovered
    .sort((a, b) => b.version - a.version)
    .map((entry) => entry.path)
    .filter((path, index, paths) => paths.indexOf(path) === index)
    .filter((path) => {
      let found: boolean;
      try { found = (exists ?? fs.existsSync)(path); }
      catch (error) { if (discovery && listed.has(path)) discovery.complete = false; throw error; }
      // A database the listing named but the existence check dropped may hold rows: the search is incomplete.
      if (!found && discovery && listed.has(path)) discovery.complete = false;
      return found;
    });
}
