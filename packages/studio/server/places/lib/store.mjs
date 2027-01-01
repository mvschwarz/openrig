// Studio's own small records for Home, Needs you and Work.
//
// Core is the only authority for an item (identity, state, assignee, answers, tags, history). This store keeps only what Core has no
// field for: a person's attention layer (Later / Withdrawn), the workstream registry (name, code, coordinator) and the interim
// reference map. Three JSON files under the Studio folder's customer-owned data/studio-ui/; no database.
//
// One writer per folder, across processes: the host takes writer.lock by exclusive create at start and keeps it for its life, touching
// it every minute. A lock held by a live process makes this host read-only (it says so; it never writes). A lock left by a dead
// process on this machine (known by its hostname, or by the machine's own id when its hostname has changed since), or one nobody has
// touched for STALE_MS (another machine's that stopped, or an older Studio's lock with no machine id), is renamed aside (kept for
// diagnosis) and taken. A read-only store tries again at most once a minute,
// and a writer checks the lock is still its own before each write. Inside the holder, writes go through one queue: write to a temp file, fsync, rename,
// fsync the folder. Unknown keys are kept on every write.
import fs from "node:fs";
import os from "node:os";
import crypto from "node:crypto";
import path from "node:path";
import { execFileSync } from "node:child_process";

// owner: the owner's time zone as a person's browser reported it ({ timeZone, recordedAt, recordedFrom: "browser" }), kept when
// studio-ui.json names none (owner-zone.mjs); the config's owner.timeZone always wins, and Studio never rewrites its config. The digests
// skill reads the same file (its OWNER_RECORD), so its day folders and duties follow the same zone.
export const FILES = Object.freeze({ attention: "attention.json", workstreams: "workstreams.json", references: "references.json", sent: "sent.json", notify: "notify.json", mirror: "mirror.json", owner: "owner.json" });   // sent: Needs you's replies; notify: who was emailed about which card
const SCHEMA = { attention: "openrig.studio-attention.v1", workstreams: "openrig.studio-workstreams.v1", references: "openrig.studio-references.v1", sent: "openrig.studio-sent.v1", notify: "openrig.studio-notify.v1", mirror: "openrig.studio-mirror.v1", owner: "openrig.studio-owner.v1" };
const EMPTY = { attention: { byPerson: {} }, workstreams: { streams: [] }, references: { counters: {}, byItem: {} }, sent: { byPerson: {} }, notify: { cards: {} }, mirror: { cards: {} }, owner: {} };

export const STALE_MS = 10 * 60_000, BEAT_MS = 60_000;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
/** When a process started (ms): on Linux from /proc (boot time + its start in clock ticks), elsewhere (macOS) from `ps -o lstart=`
 *  (to the second); null where neither can be read. The lock compares a holder's start with ITSELF read the same way, so the clock-tick
 *  rate and the second's rounding cancel out. */
export function processStartedAt(pid, { read = (f) => fs.readFileSync(f, "utf8"), hz = 100, ps = psStart } = {}) {
  try {
    const btime = Number(/^btime (\d+)$/m.exec(read("/proc/stat"))?.[1]);
    const stat = read(`/proc/${pid}/stat`), fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const ticks = Number(fields[19]);   // field 22, starttime, counted after the ")" that ends the command name
    return Number.isFinite(btime) && Number.isFinite(ticks) ? (btime + ticks / hz) * 1000 : null;
  } catch { return ps(pid); }
}
/** `ps -o lstart= -p <pid>` ("Sun Dec 14 02:30:01 2026"), as ms; null when ps can't say (no such pid, no ps). */
function psStart(/** @type {number} */ pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).trim();
    const t = Date.parse(out); return Number.isFinite(t) ? t : null;
  } catch { return null; }
}
/** The lock's own process is still running: alive, and the SAME process. A lock records its holder's own start (procStart, read the same
 *  way); a live pid whose start differs by more than START_SLACK_MS is another program that was given the pid (a crash and a quick
 *  restart, a container restart), not the holder, however soon after the lock it started (a reused pid 5 s later kept every save refused).
 *  A lock written before procStart was recorded (an older Studio's, met on upgrade) has only its write time: a holder always writes its
 *  lock AFTER its own process started, so a live pid that started more than START_SLACK_MS after that time isn't the holder (an
 *  old lock stayed stuck on upgrade under the earlier one-minute rule). /proc's start is in USER_HZ (fixed at 100) and ps truncates to
 *  the second, so a real holder never reads as starting after its own lock. Where no start time can be read at all, alive is enough.
 *  A stepped clock (an NTP step, a VM resume) can move Linux's computed start (its boot time is wall clock minus uptime) by more than the
 *  slack, so a live holder may read as "not the holder" and another Studio take the lock: a handoff, never two writers, since a writer
 *  checks the lock is still its own (owns) before every write and goes read-only when it isn't. */
export const START_SLACK_MS = 1500;
/** This machine's own id, hashed so the raw id never goes into a lock: Linux's /etc/machine-id (or dbus's copy), else macOS's
 *  IOPlatformUUID; null when neither can be read. A hostname can change under a running machine (macOS renames itself when another device
 *  on the network has its name, or it moves between .local and a router's name); this id doesn't, so a lock this machine wrote under an
 *  old name is still known as its own, and a dead holder's lock is taken at once instead of after STALE_MS. */
export function machineId({ read = (/** @type {string} */ f) => fs.readFileSync(f, "utf8"), ioreg = ioregUuid } = {}) {
  let raw = null;
  for (const f of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) { try { const v = read(f).trim(); if (/^[0-9a-f]{32}$/i.test(v)) { raw = v; break; } } catch { /* the next */ } }
  raw ??= ioreg();
  return raw ? crypto.createHash("sha256").update(`openrig studio machine v1\n${String(raw).toLowerCase()}`).digest("hex").slice(0, 32) : null;
}
/** macOS's IOPlatformUUID, or null (not macOS, or ioreg can't say). */
function ioregUuid() {
  if (process.platform !== "darwin") return null;
  try {
    const out = execFileSync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 });
    return /"IOPlatformUUID"\s*=\s*"([0-9A-Fa-f-]{36})"/.exec(out)?.[1] ?? null;
  } catch { return null; }
}
/** This machine's id, once: { v: string | null }. */
let selfMachine = /** @type {{ v: string | null } | null} */ (null);
/** This process's own start time, once: { v: ms | null }. */
let selfStart = /** @type {{ v: number | null } | null} */ (null);
export function holderAlive(held, { isAlive = alive, startedOf = processStartedAt } = {}) {
  if (!isAlive(held.pid)) return false;
  const procAt = startedOf(held.pid);
  if (procAt === null) return true;
  if (typeof held.procStart === "number" && Number.isFinite(held.procStart)) return Math.abs(procAt - held.procStart) <= START_SLACK_MS;
  const lockAt = Date.parse(String(held.startedAt ?? ""));
  return !(Number.isFinite(lockAt) && procAt > lockAt + START_SLACK_MS);
}

/**
 * Take the writer lease for `dir`. Returns { writer: true, release } or { writer: false, why }.
 * `who` is injectable for tests: { pid, host, machine, startedAt, alive(pid) }. A test that names its host and no machine has none.
 */
export function takeWriterLease(dir, who = {}) {
  const startedOf = who.startedOf ?? processStartedAt;
  // This process's own start, read once per process (the read-only retry calls this every minute); a test's pid or reader reads its own.
  const procStart = who.procStart !== undefined ? who.procStart
    : who.pid === undefined && who.startedOf === undefined ? (selfStart ??= { v: processStartedAt(process.pid) }).v : startedOf(who.pid ?? process.pid);
  const machine = who.machine !== undefined ? who.machine : who.host === undefined ? (selfMachine ??= { v: machineId() }).v : null;
  const me = { pid: who.pid ?? process.pid, host: who.host ?? os.hostname(), startedAt: who.startedAt ?? new Date().toISOString(),
    ...(typeof procStart === "number" && Number.isFinite(procStart) ? { procStart } : {}), ...(machine ? { machine } : {}) };
  // This machine's own lock: the same hostname, or the same machine id under a hostname it has since changed. By id alone only once the
  // lock has missed two heartbeats: a live holder touches it every minute, so two machines cloned with one machine-id that share a records
  // folder (isAlive sees only local processes) can never take each other's live lock; they wait for the 10 quiet minutes instead.
  const beatsMissed = (/** @type {string} */ f) => { try { return now() - fs.statSync(f).mtimeMs > 2 * BEAT_MS; } catch { return false; } };
  const mine = (/** @type {any} */ h) => h.host === me.host || (!!me.machine && h.machine === me.machine && beatsMissed(lock));
  const isAlive = who.alive ?? ((pid) => holderAlive({ pid, startedAt: heldAt, ...(typeof heldProc === "number" ? { procStart: heldProc } : {}) }, { startedOf }));
  const now = who.now ?? Date.now, beatMs = who.beatMs ?? BEAT_MS;
  let heldAt = null, heldProc = null;   // the lock being judged: its startedAt and its holder's own start, for holderAlive
  // Quiet: the lock AND every record file untouched for STALE_MS (an older Studio never touches its lock, but it does write records).
  const quiet = (f) => [f, ...Object.values(FILES).map((n) => path.join(dir, n))].every((g, i) => {
    try { return now() - fs.statSync(g).mtimeMs > STALE_MS; } catch (e) { return i > 0 && e.code === "ENOENT"; }
  });
  const lock = path.join(dir, "writer.lock");
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch (e) { return { writer: false, why: `Studio's records folder can't be made (${e.code ?? e.message}).` }; }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lock, "wx", 0o600);
      fs.writeSync(fd, JSON.stringify(me)); fs.fsyncSync(fd); fs.closeSync(fd);
      let released = false;
      const owns = () => { try { const cur = JSON.parse(fs.readFileSync(lock, "utf8")); return cur.pid === me.pid && cur.startedAt === me.startedAt && cur.host === me.host; } catch { return false; } };
      // The heartbeat: a lock nobody touches for STALE_MS is taken by the next Studio that starts, on any machine.
      const beat = beatMs > 0 ? setInterval(() => { if (owns()) { const t = new Date(now()); try { fs.utimesSync(lock, t, t); } catch { /* next beat */ } } }, beatMs) : null;
      beat?.unref?.();
      return { writer: true, owns, release: () => { if (released) return; released = true; if (beat) clearInterval(beat); try { if (owns()) fs.rmSync(lock); } catch { /* gone already */ } } };
    } catch (e) {
      if (e.code !== "EEXIST") return { writer: false, why: `Studio's records can't be locked (${e.code ?? e.message}).` };
    }
    let raw = null, held = null;
    try { raw = fs.readFileSync(lock, "utf8"); held = JSON.parse(raw); } catch { held = null; }
    heldAt = held?.startedAt ?? null; heldProc = typeof held?.procStart === "number" ? held.procStart : null;
    // Unreadable, another machine's, or a live process: never take it.
    if (!held || typeof held.pid !== "number") return { writer: false, why: "Another Studio may be saving here (its lock can't be read), so this one can't change Later, Withdrawn or references." };
    const stale = quiet(lock);
    // Another host's lock: taken only once quiet, and never while its process is alive here and started before the lock (this machine's
    // own holder under a hostname it has since lost; an older Studio never touches its lock or checks it's still its own). On a different
    // machine sharing the folder, a pid that happens to be alive here only keeps it read-only. (mtimes are read against this clock, so a
    // shared network folder with 10 minutes of clock skew isn't supported.)
    const on = String(held.host).slice(0, 60);
    if (!mine(held) && isAlive(held.pid)) return { writer: false, why: `Another Studio (on ${on}) is saving here, so this one can't change Later, Withdrawn or references.` };
    // Not known as running: it may have stopped, or be another machine sharing this folder, so it's taken only once quiet. Say that.
    if (!mine(held) && !stale) return { writer: false, why: `Another Studio (on ${on}) saved here in the last 10 minutes, so this one can't change Later, Withdrawn or references yet. If that Studio has stopped, this one takes over once it's been quiet for 10 minutes.` };
    if (mine(held) && isAlive(held.pid)) return { writer: false, why: "Another Studio on this machine is saving these, so this one can't change Later, Withdrawn or references right now." };
    // A dead process's lock. Takeovers are serialized by their own exclusive lock, so one starter can't move aside a lock another starter
    // has just taken: under the takeover lock, the lock is re-read and moved only if it's still the same dead one. A takeover lock left
    // by a crash stops automatic takeover (fail closed: read-only, and the reason names the file).
    const tk = `${lock}.takeover`;
    let tfd;
    try { tfd = fs.openSync(tk, "wx", 0o600); } catch { return { writer: false, why: `Studio's records are being taken over by another Studio (if none is starting, remove ${tk}).` }; }
    try {
      let again = null;
      try { again = fs.readFileSync(lock, "utf8"); } catch { again = null; }
      if (again !== null && again === raw) fs.renameSync(lock, `${lock}.stale-${new Date().toISOString().replace(/[:.]/g, "")}-${me.pid}`);
      else if (again !== null) { try { const h2 = JSON.parse(again); heldAt = h2.startedAt ?? null; heldProc = typeof h2.procStart === "number" ? h2.procStart : null; if (mine(h2) ? !isAlive(h2.pid) : quiet(lock) && !isAlive(h2.pid)) continue; } catch { /* fall through */ } return { writer: false, why: "Another Studio on this machine is saving these, so this one can't change Later, Withdrawn or references right now." }; }
    } finally { fs.closeSync(tfd); fs.rmSync(tk, { force: true }); }
  }
  return { writer: false, why: "Studio's records are being taken over by another Studio; try again in a moment." };
}

/** Read one record file: { ok: true, data } (missing = empty) or { ok: false, why } (unreadable: callers treat it as unknown). */
export function readRecord(dir, kind) {
  const f = path.join(dir, FILES[kind]);
  let text;
  try { text = fs.readFileSync(f, "utf8"); } catch (e) { return e.code === "ENOENT" ? { ok: true, data: structuredClone(EMPTY[kind]) } : { ok: false, why: `${FILES[kind]} can't be read (${e.code})` }; }
  try {
    const j = JSON.parse(text);
    if (!j || typeof j !== "object" || Array.isArray(j) || (j.schema !== undefined && j.schema !== SCHEMA[kind])) return { ok: false, why: `${FILES[kind]} isn't in the expected form` };
    return { ok: true, data: { ...structuredClone(EMPTY[kind]), ...j } };
  } catch { return { ok: false, why: `${FILES[kind]} isn't valid JSON` }; }
}

function writeAtomic(dir, kind, data) {
  const f = path.join(dir, FILES[kind]), tmp = `${f}.tmp-${process.pid}-${Date.now()}`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try { fs.writeSync(fd, JSON.stringify({ ...data, schema: SCHEMA[kind] }, null, 1)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, f);
  try { const d = fs.openSync(dir, "r"); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } } catch { /* some filesystems can't fsync a folder */ }
}

/**
 * The store for one folder. dir null (no Studio folder configured) = every record unknown and nothing writable.
 * update(kind, fn): fn(data) returns { data, result } (data null = no change); runs in order, one at a time. A record that can't be read
 * is never overwritten: the update refuses with its reason.
 */
export function createStore(dir, { lease = takeWriterLease, now = Date.now, log = (m) => console.error(m) } = {}) {
  if (!dir) return { writable: false, why: "This machine has no folder for its own records.", read: () => ({ ok: false, why: "This machine has no folder for its own records." }), update: async () => ({ ok: false, why: "This machine has no folder for its own records." }), close() {} };
  let l = lease(dir), triedAt = now(), checkedAt = now(), told = null;
  // Said once per reason in the log, since a Studio that can't save has no Later, Withdrawn, references or owner emails.
  const tell = () => { if (!l.writer && told !== l.why) { told = l.why; log(`studio-ui: this Studio can't save its records (${l.why}) Later, Withdrawn, references and owner emails wait until it can.`); } };
  tell();
  // Read-only: try for the lease again at most once a minute (another Studio may have stopped, or its lock gone quiet). A writer
  // whose lock is no longer its own (another Studio took a lock it judged stale) becomes read-only and says so.
  const current = (strict = false) => {
    // A save tries again at once (strict): the person is waiting on it, and a holder that just stopped shouldn't cost them a minute.
    if (!l.writer && (strict || now() - triedAt >= BEAT_MS)) { triedAt = now(); l = lease(dir); if (l.writer) told = null; }
    else if (l.writer && l.owns && (strict || now() - checkedAt >= 5_000) && (checkedAt = now(), !l.owns())) { l.release?.(); l = { writer: false, why: "Another Studio has taken over saving these, so this one can't change Later, Withdrawn or references." }; }
    tell();
    return l;
  };
  let chain = Promise.resolve();
  const read = (kind) => readRecord(dir, kind);
  const update = (kind, fn) => {
    const run = chain.then(() => {
      const w = current(true);   // every write checks the lock is still its own
      if (!w.writer) return { ok: false, why: w.why };
      const cur = read(kind);
      if (!cur.ok) return { ok: false, why: `${cur.why}; nothing was changed` };
      const out = fn(cur.data);
      if (out?.error) return { ok: false, why: out.error };
      if (out?.data) writeAtomic(dir, kind, out.data);
      return { ok: true, result: out?.result };
    }).catch((e) => ({ ok: false, why: `Studio couldn't save that (${e.code ?? e.message}); nothing was changed` }));
    chain = run.then(() => {}, () => {});
    return run;
  };
  // writableNow: the lock checked now (strict), for a write about to happen.
  return { get writable() { return current().writer; }, get writableNow() { return current(true).writer; }, get why() { const w = current(); return w.writer ? null : w.why; }, dir, read, update, close: () => l.release?.() };
}
